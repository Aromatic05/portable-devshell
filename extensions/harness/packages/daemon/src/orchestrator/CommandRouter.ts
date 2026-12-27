import { randomUUID } from "node:crypto";

import type * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";

import { computeTriggerInitialNextFireAt } from "../kernel/ScheduleMath.js";
import { usageRefreshResultToJson } from "../services/UsageQuotaManager.js";

import type { BridgeCallbacks } from "./BridgeCallbacks.js";
import { validateHarnessCommand } from "./CommandValidation.js";
import { emitPermissionsForRule } from "./PermissionPolicy.js";
import * as Q from "./Queues.js";
import { fail } from "./Queues.js";
import type { ThreadLifecycleService } from "./ThreadLifecycleService.js";
import type { TurnExecutor } from "./TurnExecutor.js";
import type { WorkspaceAccessService } from "./WorkspaceAccessService.js";
const { normalizeAttachments, threadScope, upsertStamp } = Q;
export interface CommandRouterDeps {
    readonly rt: Q.OrchestratorRuntime;
    readonly ws: WorkspaceAccessService;
    readonly threads: ThreadLifecycleService;
    readonly turns: TurnExecutor;
    readonly callbacks: BridgeCallbacks;
    readonly getThreadDiff?: (id: string) => Promise<C.DiffFileRecord[]>;
}
type CommandHandlers = {
    [K in C.HarnessCommand["type"]]: (
        cmd: Extract<C.HarnessCommand, { type: K }>,
    ) => C.JsonValue | Promise<C.JsonValue>;
};
export async function dispatchHarnessCommand(
    deps: CommandRouterDeps,
    rawCommand: C.HarnessCommand,
): Promise<C.JsonValue> {
    const { rt, ws, threads, turns, callbacks } = deps;
    const cmd = validateHarnessCommand(rawCommand);
    const editOrCancelQueued = (
        c: Extract<
            C.HarnessCommand,
            { type: "thread.cancel_queued_turn" | "thread.edit_queued_turn" }
        >,
    ): C.JsonValue => {
        const th = rt.requireThread(c.threadId);
        const queue = rt.queuedTurnsByThread.get(c.threadId);
        const idx = queue?.findIndex((e) => e.turn.id === c.turnId) ?? -1;
        if (!queue || idx === -1)
            fail(
                "turn.not_found",
                `Queued turn "${c.turnId}" not found on thread "${c.threadId}".`,
            );
        const isCancel = c.type === "thread.cancel_queued_turn";
        if (isCancel) {
            queue.splice(idx, 1);
            if (!queue.length) rt.queuedTurnsByThread.delete(c.threadId);
        } else queue[idx]!.turn = { ...queue[idx]!.turn, inputText: c.message };
        rt.emit(
            {
                type: "turn.dequeued",
                threadId: c.threadId,
                turnId: c.turnId,
                reason: isCancel ? "cancelled" : "edited",
                ...(isCancel ? {} : { newInputText: c.message }),
            },
            threadScope(th),
        );
        return {
            threadId: c.threadId,
            turnId: c.turnId,
            ...(isCancel ? { cancelled: true } : { edited: true }),
        };
    };
    const mutateDiffComment = (
        c: Extract<
            C.HarnessCommand,
            { type: "diff.resolve_comment" | "diff.edit_comment" | "diff.delete_comment" }
        >,
    ): C.JsonValue => {
        const th = rt.requireThread(c.threadId);
        const base = { threadId: th.id, commentId: c.commentId };
        const [ev, extra]: [C.HarnessEvent, Record<string, unknown>] =
            c.type === "diff.resolve_comment"
                ? [
                      { type: "diff.comment_resolved", ...base, resolved: c.resolved },
                      { resolved: c.resolved },
                  ]
                : c.type === "diff.edit_comment"
                  ? [{ type: "diff.comment_updated", ...base, body: c.body }, { body: c.body }]
                  : [{ type: "diff.comment_deleted", ...base }, { deleted: true }];
        rt.emit(ev, threadScope(th));
        return { ...base, ...extra } as C.JsonValue;
    };
    const requireDriver = (id: string) =>
        rt.store.getDriverConfig(id) ??
        fail("driver.not_found", `Driver instance "${id}" not found.`);
    const requireBot = (id: string) =>
        rt.store.getBotConfig(id) ?? fail("bot.not_found", `Bot "${id}" not found.`);
    const requireTrigger = (id: string) =>
        rt.store.getTrigger(id) ?? fail("trigger.not_found", `Trigger "${id}" not found.`);
    const emitBots = () => rt.emit({ type: "bots.updated", bots: rt.channels.listBotStatuses() });
    const updateSettings = (settings: C.GlobalSettings): C.JsonValue => {
        rt.keepAwake.setEnabled(settings.keepAwakeWhileRunning);
        rt.threadToolSurfaceStats.clear();
        rt.emit({ type: "settings.updated", settings });
        return { settings } as unknown as C.JsonValue;
    };
    const handlers: CommandHandlers = {
        "project.create": (c) => threads.handleProjectUpsert(c),
        "project.update": (c) => threads.handleProjectUpsert(c),
        "project.delete": async (c) => {
            for (const t of rt.store.listThreads({ projectId: c.projectId }))
                await threads.cleanupThreadResources(t);
            rt.emit(
                { type: "project.deleted", projectId: c.projectId },
                { projectId: c.projectId },
            );
            rt.skillScanner.invalidateCache();
            return { projectId: c.projectId, deleted: true };
        },
        "project.open_scratch": (c) => threads.handleProjectOpenScratch(c.instance),
        "project.init_git": (c) => threads.createGitProject(c.name, c.instance, c.parentDir),
        "project.clone_git": (c) =>
            threads.createGitProject(c.name, c.instance, c.parentDir, c.url),
        "thread.create": (c) => threads.handleThreadCreate(c),
        "thread.update": (c) => threads.handleThreadUpdate(c),
        "thread.delete": (c) => threads.handleThreadDelete(c.threadId),
        "thread.send": (c) => turns.handleThreadSend(c, false),
        "thread.cancel_queued_turn": editOrCancelQueued,
        "thread.edit_queued_turn": editOrCancelQueued,
        "thread.compact": (c) => threads.handleThreadCompact(c.threadId),
        "thread.abort": (c) => threads.handleThreadAbort(c.threadId),
        "thread.terminate": (c) => threads.handleThreadTerminate(c.threadId, c.reason),
        "thread.rollback": (c) =>
            threads.handleThreadRollback(c.threadId, c.turnId, c.restoreFiles),
        "thread.edit_and_resend": async (c) => {
            const th = rt.requireThread(c.threadId);
            const turnList = rt.store.listTurns(c.threadId);
            const idx = turnList.findIndex((t) => t.id === c.turnId);
            if (idx === -1)
                fail("turn.not_found", `Turn "${c.turnId}" not found on thread "${c.threadId}".`);
            if (idx === 0) {
                if (c.restoreFiles === true && !(await ws.isCheckpointRestoreIsolated(th)))
                    fail(
                        "vcs.rollback_not_isolated",
                        "File restore requires an isolated worktree. Use conversation-only rewind instead.",
                    );
                await threads.handleThreadClear(c.threadId);
            } else {
                await threads.handleThreadRollback(
                    c.threadId,
                    turnList[idx - 1]!.id,
                    c.restoreFiles ?? false,
                );
            }
            return turns.handleThreadSend(
                compactObj({
                    type: "thread.send" as const,
                    threadId: c.threadId,
                    message: c.message,
                    attachments: c.attachments,
                    mode: "followUp" as const,
                }),
                false,
            );
        },
        "thread.switch_driver": (c) => threads.handleThreadSwitchDriver(c),
        "thread.handoff": (c) => threads.handleThreadHandoff(c),
        "thread.move_project": (c) => {
            const th = rt.requireThread(c.threadId);
            const proj = rt.requireProject(c.projectId);
            if (th.projectId !== proj.id)
                rt.emitThread({
                    ...th,
                    projectId: proj.id,
                    target: { ...proj.target },
                    updatedAt: new Date().toISOString(),
                });
            return { threadId: th.id, projectId: proj.id };
        },
        "thread.fork": (c) => threads.handleThreadFork(c),
        "thread.settle": (c) => threads.handleThreadSettle(c.threadId, c.unsettle === true),
        "thread.regenerate_title": (c) => threads.handleRegenerateTitle(c.threadId),
        "thread.clear": (c) => threads.handleThreadClear(c.threadId),
        "vcs.switch_branch": (c) => ws.handleVcsSwitchBranch(c),
        "approval.resolve": (c) => {
            const r = rt.approvals.resolveApproval(
                c.approvalId,
                c.decision,
                c.reason,
                compactObj({ rulePattern: c.rulePattern, ruleLabel: c.ruleLabel }),
            );
            return { approvalId: r.id, status: r.status };
        },
        "question.answer": (c) => {
            const r = rt.questions.answerQuestion(
                compactObj({
                    questionId: c.questionId,
                    selectedOptionIds: c.selectedOptionIds,
                    answer: c.answer,
                    attachments: normalizeAttachments(c.attachments),
                    cancelled: c.cancelled,
                }),
            );
            return { questionId: r.id, status: r.status };
        },
        "memory.upsert": (c) => {
            const m = callbacks.upsertMemoryRecord(c);
            return { memoryId: m.id, key: m.key, scope: m.scope };
        },
        "memory.delete": (c) => {
            rt.emit({ type: "memory.deleted", memoryId: c.memoryId });
            return { memoryId: c.memoryId, deleted: true };
        },
        "diff.refresh": async (c) => {
            const th = rt.requireThread(c.threadId);
            const files = await (
                deps.getThreadDiff ? deps.getThreadDiff(th.id) : ws.getThreadDiff(th.id)
            ).catch(() => []);
            rt.emitDiff(th, files);
            return { threadId: th.id, fileCount: files.length };
        },
        "diff.add_comment": async (c) => {
            const th = rt.requireThread(c.threadId);
            const comment: C.DiffCommentRecord = {
                id: randomUUID(),
                threadId: th.id,
                filePath: c.filePath,
                line: c.line,
                body: c.body,
                resolved: false,
                createdAt: new Date().toISOString(),
            };
            rt.emit({ type: "diff.comment_added", comment }, threadScope(th));
            if (c.sendToAgent)
                await turns.handleThreadSend(
                    {
                        type: "thread.send",
                        threadId: th.id,
                        message: `[Diff Review Comment on ${c.filePath}:${c.line}]\n${c.body}`,
                        mode: "followUp",
                    },
                    false,
                );
            return { commentId: comment.id };
        },
        "diff.resolve_comment": mutateDiffComment,
        "diff.edit_comment": mutateDiffComment,
        "diff.delete_comment": mutateDiffComment,
        "driver.upsert": async (c) => {
            const saved = rt.store.upsertDriverConfig(c.config);
            await rt.providerStatus.probeInstance(saved.id);
            return { driverInstanceId: saved.id };
        },
        "driver.delete": async (c) => {
            const deleted = rt.store.deleteDriverConfig(c.driverInstanceId);
            await rt.providerStatus.deleteInstance(c.driverInstanceId);
            return { driverInstanceId: c.driverInstanceId, deleted };
        },
        "driver.probe": async (c) => {
            if (c.driverInstanceId) {
                requireDriver(c.driverInstanceId);
                return {
                    probed: 1,
                    available: (await rt.providerStatus.probeInstance(c.driverInstanceId)).available
                        ? 1
                        : 0,
                };
            }
            const list = await rt.providerStatus.probeAllEnabled();
            return {
                probed: list.filter((d) => d.config.enabled).length,
                available: list.filter((d) => d.available).length,
            };
        },
        "driver.refresh_usage": async (c) => {
            const cfg = requireDriver(c.driverInstanceId);
            const res = await rt.usageQuota.refreshUsage(cfg, rt.registry.get(cfg.driver));
            if (!res.skipped)
                await rt.providerStatus.applyUsageLimits(cfg, res.limits, res.quotaSummary);
            return usageRefreshResultToJson(c.driverInstanceId, res);
        },
        "driver.refresh_models": async (c) => {
            requireDriver(c.driverInstanceId);
            return {
                driverInstanceId: c.driverInstanceId,
                modelCount:
                    (await rt.providerStatus.refreshModels(c.driverInstanceId)).models?.length ?? 0,
            };
        },
        "favorites.toggle": (c) => {
            const r = rt.store.toggleFavoriteModel(c.driverInstanceId, c.model);
            rt.emit({ type: "favorites.updated", favoriteModels: r.favoriteModels });
            return { added: r.added, driverInstanceId: c.driverInstanceId, model: c.model };
        },
        "permission.upsert_rule": (c) => {
            const ex = c.rule.id ? rt.store.getPermissionRule(c.rule.id) : undefined;
            const rule = compactObj({
                ...c.rule,
                id: ex?.id ?? c.rule.id ?? randomUUID(),
                createdAt: ex?.createdAt ?? new Date().toISOString(),
            }) as C.PermissionRule;
            rt.store.upsertPermissionRule(rule);
            emitPermissionsForRule(rt, rule.projectId, rule.threadId);
            return { ruleId: rule.id };
        },
        "permission.delete_rule": (c) => {
            const ex = rt.store.getPermissionRule(c.ruleId);
            const deleted = rt.store.deletePermissionRule(c.ruleId);
            emitPermissionsForRule(rt, c.projectId ?? ex?.projectId, c.threadId ?? ex?.threadId);
            return { ruleId: c.ruleId, deleted };
        },
        "settings.update": (c) => updateSettings(rt.store.updateGlobalSettings(c.patch)),
        "settings.reset": () => updateSettings(rt.store.resetGlobalSettings()),
        "bot.upsert": async (c) => {
            const bot = c.bot;
            const ex = bot.id ? rt.store.getBotConfig(bot.id) : undefined;
            const record: C.BotConfigRecord = compactObj({
                ...bot,
                ...upsertStamp(ex, bot.id),
                name: bot.name.trim(),
                eventSubscriptions: [...bot.eventSubscriptions],
                allowedChatIds: bot.allowedChatIds ? [...bot.allowedChatIds] : undefined,
                config: bot.config ? { ...bot.config } : undefined,
            });
            rt.store.upsertBotConfig(record);
            await rt.channels.syncBot(record);
            const bots = rt.channels.listBotStatuses();
            rt.emit({ type: "bots.updated", bots });
            return { botId: record.id, bots } as unknown as C.JsonValue;
        },
        "bot.delete": async (c) => {
            await rt.channels.removeBot(c.botId);
            const deleted = rt.store.deleteBotConfig(c.botId);
            if (rt.store.deleteChannelBindingsByChannel(c.botId) > 0)
                rt.emit({
                    type: "channel_bindings.updated",
                    bindings: rt.store.listChannelBindings(),
                });
            emitBots();
            return { botId: c.botId, deleted };
        },
        "bot.set_enabled": async (c) => {
            const updated: C.BotConfigRecord = {
                ...requireBot(c.botId),
                enabled: c.enabled,
                updatedAt: new Date().toISOString(),
            };
            rt.store.upsertBotConfig(updated);
            await rt.channels.syncBot(updated);
            emitBots();
            return { botId: c.botId, enabled: c.enabled };
        },
        "bot.test": async (c) => {
            requireBot(c.botId);
            const res = await rt.channels.testBot(c.botId);
            emitBots();
            return { botId: c.botId, ...res } as unknown as C.JsonValue;
        },
        "trigger.upsert": (c) => {
            const res = callbacks.upsertTriggerRecord(c);
            return compactObj({
                triggerId: res.trigger.id,
                trigger: res.trigger,
                callbackId: res.callbackId,
                callbackSecret: res.callbackSecret,
                callbackPath: res.callbackPath,
            }) as unknown as C.JsonValue;
        },
        "trigger.delete": (c) => callbacks.handleTriggerDelete(c.triggerId),
        "trigger.set_enabled": (c) => {
            const { nextFireAt: _prev, ...rest } = requireTrigger(c.triggerId);
            const updated = compactObj({
                ...rest,
                enabled: c.enabled,
                updatedAt: new Date().toISOString(),
                nextFireAt: c.enabled
                    ? (_prev ?? computeTriggerInitialNextFireAt(rest.matchers, Date.now()))
                    : undefined,
            }) as C.TriggerRecord;
            rt.store.upsertTrigger(updated);
            callbacks.emitTriggersUpdated(updated.threadId);
            rt.eventKernel.syncTriggers();
            return { triggerId: updated.id, enabled: updated.enabled };
        },
        "trigger.fire": async (c) => {
            requireTrigger(c.triggerId);
            const res = await rt.eventKernel.fireTriggerNow(c.triggerId, c.payload);
            return {
                triggerId: res.trigger.id,
                fired: res.fired,
                triggerCount: res.trigger.triggerCount,
            };
        },
        "channel_binding.upsert": (c) => callbacks.handleChannelBindingUpsert(c),
        "channel_binding.delete": (c) => {
            const ex = rt.store.getChannelBinding(c.bindingId);
            const deleted = rt.store.deleteChannelBinding(c.bindingId);
            if (ex) callbacks.emitBindingsUpdated(ex.threadId);
            return { bindingId: c.bindingId, deleted };
        },
    };
    return (handlers[cmd.type] as (c: C.HarnessCommand) => C.JsonValue | Promise<C.JsonValue>)(cmd);
}
