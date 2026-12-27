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
export async function dispatchHarnessCommand(
    deps: CommandRouterDeps,
    rawCommand: C.HarnessCommand,
): Promise<C.JsonValue> {
    const { rt, ws, threads, turns, callbacks } = deps;
    const cmd = validateHarnessCommand(rawCommand);
    switch (cmd.type) {
        case "project.create":
        case "project.update":
            return threads.handleProjectUpsert(cmd);
        case "project.delete": {
            for (const t of rt.store.listThreads({ projectId: cmd.projectId }))
                await threads.cleanupThreadResources(t);
            rt.emit(
                { type: "project.deleted", projectId: cmd.projectId },
                { projectId: cmd.projectId },
            );
            rt.skillScanner.invalidateCache();
            return { projectId: cmd.projectId, deleted: true };
        }
        case "project.open_scratch":
            return threads.handleProjectOpenScratch(cmd.instance);
        case "project.init_git":
            return threads.createGitProject(cmd.name, cmd.instance, cmd.parentDir);
        case "project.clone_git":
            return threads.createGitProject(cmd.name, cmd.instance, cmd.parentDir, cmd.url);
        case "thread.create":
            return threads.handleThreadCreate(cmd);
        case "thread.update":
            return threads.handleThreadUpdate(cmd);
        case "thread.delete":
            return threads.handleThreadDelete(cmd.threadId);
        case "thread.send":
            return turns.handleThreadSend(cmd, false);
        case "thread.cancel_queued_turn":
        case "thread.edit_queued_turn": {
            const th = rt.requireThread(cmd.threadId);
            const queue = rt.queuedTurnsByThread.get(cmd.threadId);
            const idx = queue?.findIndex((e) => e.turn.id === cmd.turnId) ?? -1;
            if (!queue || idx === -1)
                fail(
                    "turn.not_found",
                    `Queued turn "${cmd.turnId}" not found on thread "${cmd.threadId}".`,
                );
            const isCancel = cmd.type === "thread.cancel_queued_turn";
            if (isCancel) {
                queue.splice(idx, 1);
                if (!queue.length) rt.queuedTurnsByThread.delete(cmd.threadId);
            } else queue[idx]!.turn = { ...queue[idx]!.turn, inputText: cmd.message };
            rt.emit(
                {
                    type: "turn.dequeued",
                    threadId: cmd.threadId,
                    turnId: cmd.turnId,
                    reason: isCancel ? "cancelled" : "edited",
                    ...(isCancel ? {} : { newInputText: cmd.message }),
                },
                threadScope(th),
            );
            return {
                threadId: cmd.threadId,
                turnId: cmd.turnId,
                ...(isCancel ? { cancelled: true } : { edited: true }),
            };
        }
        case "thread.compact":
            return threads.handleThreadCompact(cmd.threadId);
        case "thread.abort":
            return threads.handleThreadAbort(cmd.threadId);
        case "thread.terminate":
            return threads.handleThreadTerminate(cmd.threadId, cmd.reason);
        case "thread.rollback":
            return threads.handleThreadRollback(cmd.threadId, cmd.turnId, cmd.restoreFiles);
        case "thread.edit_and_resend": {
            const th = rt.requireThread(cmd.threadId);
            const turnList = rt.store.listTurns(cmd.threadId);
            const idx = turnList.findIndex((t) => t.id === cmd.turnId);
            if (idx === -1)
                fail(
                    "turn.not_found",
                    `Turn "${cmd.turnId}" not found on thread "${cmd.threadId}".`,
                );
            if (idx === 0) {
                if (cmd.restoreFiles === true && !(await ws.isCheckpointRestoreIsolated(th)))
                    fail(
                        "vcs.rollback_not_isolated",
                        "File restore requires an isolated worktree. Use conversation-only rewind instead.",
                    );
                await threads.handleThreadClear(cmd.threadId);
            } else {
                await threads.handleThreadRollback(
                    cmd.threadId,
                    turnList[idx - 1]!.id,
                    cmd.restoreFiles ?? false,
                );
            }
            return await turns.handleThreadSend(
                compactObj({
                    type: "thread.send" as const,
                    threadId: cmd.threadId,
                    message: cmd.message,
                    attachments: cmd.attachments,
                    mode: "followUp" as const,
                }),
                false,
            );
        }
        case "thread.switch_driver":
            return threads.handleThreadSwitchDriver(cmd);
        case "thread.handoff":
            return threads.handleThreadHandoff(cmd);
        case "thread.move_project": {
            const th = rt.requireThread(cmd.threadId);
            const proj = rt.requireProject(cmd.projectId);
            if (th.projectId !== proj.id)
                rt.emitThread({
                    ...th,
                    projectId: proj.id,
                    target: { ...proj.target },
                    updatedAt: new Date().toISOString(),
                });
            return { threadId: th.id, projectId: proj.id };
        }
        case "thread.fork":
            return threads.handleThreadFork(cmd);
        case "thread.settle":
            return threads.handleThreadSettle(cmd.threadId, cmd.unsettle === true);
        case "thread.regenerate_title":
            return threads.handleRegenerateTitle(cmd.threadId);
        case "thread.clear":
            return threads.handleThreadClear(cmd.threadId);
        case "vcs.switch_branch":
            return ws.handleVcsSwitchBranch(cmd);
        case "approval.resolve": {
            const r = rt.approvals.resolveApproval(
                cmd.approvalId,
                cmd.decision,
                cmd.reason,
                compactObj({ rulePattern: cmd.rulePattern, ruleLabel: cmd.ruleLabel }),
            );
            return { approvalId: r.id, status: r.status };
        }
        case "question.answer": {
            const r = rt.questions.answerQuestion(
                compactObj({
                    questionId: cmd.questionId,
                    selectedOptionIds: cmd.selectedOptionIds,
                    answer: cmd.answer,
                    attachments: normalizeAttachments(cmd.attachments),
                    cancelled: cmd.cancelled,
                }),
            );
            return { questionId: r.id, status: r.status };
        }
        case "memory.upsert": {
            const m = callbacks.upsertMemoryRecord(cmd);
            return { memoryId: m.id, key: m.key, scope: m.scope };
        }
        case "memory.delete":
            rt.emit({ type: "memory.deleted", memoryId: cmd.memoryId });
            return { memoryId: cmd.memoryId, deleted: true };
        case "diff.refresh": {
            const th = rt.requireThread(cmd.threadId);
            const files = await (
                deps.getThreadDiff ? deps.getThreadDiff(th.id) : ws.getThreadDiff(th.id)
            ).catch(() => []);
            rt.emitDiff(th, files);
            return { threadId: th.id, fileCount: files.length };
        }
        case "diff.add_comment": {
            const th = rt.requireThread(cmd.threadId);
            const comment: C.DiffCommentRecord = {
                id: randomUUID(),
                threadId: th.id,
                filePath: cmd.filePath,
                line: cmd.line,
                body: cmd.body,
                resolved: false,
                createdAt: new Date().toISOString(),
            };
            rt.emit({ type: "diff.comment_added", comment }, threadScope(th));
            if (cmd.sendToAgent)
                await turns.handleThreadSend(
                    {
                        type: "thread.send",
                        threadId: th.id,
                        message: `[Diff Review Comment on ${cmd.filePath}:${cmd.line}]\n${cmd.body}`,
                        mode: "followUp",
                    },
                    false,
                );
            return { commentId: comment.id };
        }
        case "diff.resolve_comment":
        case "diff.edit_comment":
        case "diff.delete_comment": {
            const th = rt.requireThread(cmd.threadId);
            const base = { threadId: th.id, commentId: cmd.commentId };
            const ev: C.HarnessEvent =
                cmd.type === "diff.resolve_comment"
                    ? { type: "diff.comment_resolved", ...base, resolved: cmd.resolved }
                    : cmd.type === "diff.edit_comment"
                      ? { type: "diff.comment_updated", ...base, body: cmd.body }
                      : { type: "diff.comment_deleted", ...base };
            rt.emit(ev, threadScope(th));
            return {
                ...base,
                ...(cmd.type === "diff.resolve_comment"
                    ? { resolved: cmd.resolved }
                    : cmd.type === "diff.edit_comment"
                      ? { body: cmd.body }
                      : { deleted: true }),
            };
        }
        case "driver.upsert": {
            const saved = rt.store.upsertDriverConfig(cmd.config);
            await rt.providerStatus.probeInstance(saved.id);
            return { driverInstanceId: saved.id };
        }
        case "driver.delete": {
            const deleted = rt.store.deleteDriverConfig(cmd.driverInstanceId);
            await rt.providerStatus.deleteInstance(cmd.driverInstanceId);
            return { driverInstanceId: cmd.driverInstanceId, deleted };
        }
        case "driver.probe":
        case "driver.refresh_usage":
        case "driver.refresh_models": {
            const id = cmd.driverInstanceId;
            const cfg = id ? rt.store.getDriverConfig(id) : undefined;
            if (id && !cfg) fail("driver.not_found", `Driver instance "${id}" not found.`);
            if (cmd.type === "driver.probe") {
                if (id)
                    return {
                        probed: 1,
                        available: (await rt.providerStatus.probeInstance(id)).available ? 1 : 0,
                    };
                const list = await rt.providerStatus.probeAllEnabled();
                return {
                    probed: list.filter((d) => d.config.enabled).length,
                    available: list.filter((d) => d.available).length,
                };
            }
            if (cmd.type === "driver.refresh_usage") {
                const res = await rt.usageQuota.refreshUsage(cfg!, rt.registry.get(cfg!.driver));
                if (!res.skipped)
                    await rt.providerStatus.applyUsageLimits(cfg!, res.limits, res.quotaSummary);
                return usageRefreshResultToJson(id!, res);
            }
            return {
                driverInstanceId: id!,
                modelCount: (await rt.providerStatus.refreshModels(id!)).models?.length ?? 0,
            };
        }
        case "favorites.toggle": {
            const r = rt.store.toggleFavoriteModel(cmd.driverInstanceId, cmd.model);
            rt.emit({ type: "favorites.updated", favoriteModels: r.favoriteModels });
            return { added: r.added, driverInstanceId: cmd.driverInstanceId, model: cmd.model };
        }
        case "permission.upsert_rule": {
            const ex = cmd.rule.id ? rt.store.getPermissionRule(cmd.rule.id) : undefined;
            const rule = compactObj({
                id: ex?.id ?? cmd.rule.id ?? randomUUID(),
                scope: cmd.rule.scope,
                toolName: cmd.rule.toolName,
                action: cmd.rule.action,
                createdAt: ex?.createdAt ?? new Date().toISOString(),
                projectId: cmd.rule.projectId,
                threadId: cmd.rule.threadId,
                pattern: cmd.rule.pattern,
                label: cmd.rule.label,
            }) as C.PermissionRule;
            rt.store.upsertPermissionRule(rule);
            emitPermissionsForRule(rt, rule.projectId, rule.threadId);
            return { ruleId: rule.id };
        }
        case "permission.delete_rule": {
            const ex = rt.store.getPermissionRule(cmd.ruleId);
            const deleted = rt.store.deletePermissionRule(cmd.ruleId);
            emitPermissionsForRule(
                rt,
                cmd.projectId ?? ex?.projectId,
                cmd.threadId ?? ex?.threadId,
            );
            return { ruleId: cmd.ruleId, deleted };
        }
        case "settings.update":
        case "settings.reset": {
            const settings =
                cmd.type === "settings.update"
                    ? rt.store.updateGlobalSettings(cmd.patch)
                    : rt.store.resetGlobalSettings();
            rt.keepAwake.setEnabled(settings.keepAwakeWhileRunning);
            rt.threadToolSurfaceStats.clear();
            rt.emit({ type: "settings.updated", settings });
            return { settings } as unknown as C.JsonValue;
        }
        case "bot.upsert": {
            const bot = cmd.bot;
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
        }
        case "bot.delete":
        case "bot.set_enabled":
        case "bot.test": {
            const ex = rt.store.getBotConfig(cmd.botId);
            if (cmd.type !== "bot.delete" && !ex)
                fail("bot.not_found", `Bot "${cmd.botId}" not found.`);
            let extra: Record<string, unknown>;
            if (cmd.type === "bot.delete") {
                await rt.channels.removeBot(cmd.botId);
                const deleted = rt.store.deleteBotConfig(cmd.botId);
                if (rt.store.deleteChannelBindingsByChannel(cmd.botId) > 0)
                    rt.emit({
                        type: "channel_bindings.updated",
                        bindings: rt.store.listChannelBindings(),
                    });
                extra = { deleted };
            } else if (cmd.type === "bot.set_enabled") {
                const updated: C.BotConfigRecord = {
                    ...ex!,
                    enabled: cmd.enabled,
                    updatedAt: new Date().toISOString(),
                };
                rt.store.upsertBotConfig(updated);
                await rt.channels.syncBot(updated);
                extra = { enabled: cmd.enabled };
            } else {
                extra = { ...(await rt.channels.testBot(cmd.botId)) };
            }
            rt.emit({ type: "bots.updated", bots: rt.channels.listBotStatuses() });
            return { botId: cmd.botId, ...extra } as unknown as C.JsonValue;
        }
        case "trigger.upsert": {
            const res = callbacks.upsertTriggerRecord(cmd);
            return compactObj({
                triggerId: res.trigger.id,
                trigger: res.trigger,
                callbackId: res.callbackId,
                callbackSecret: res.callbackSecret,
                callbackPath: res.callbackPath,
            }) as unknown as C.JsonValue;
        }
        case "trigger.delete":
            return callbacks.handleTriggerDelete(cmd.triggerId);
        case "trigger.set_enabled":
        case "trigger.fire": {
            const ex =
                rt.store.getTrigger(cmd.triggerId) ??
                fail("trigger.not_found", `Trigger "${cmd.triggerId}" not found.`);
            if (cmd.type === "trigger.fire") {
                const res = await rt.eventKernel.fireTriggerNow(cmd.triggerId, cmd.payload);
                return {
                    triggerId: res.trigger.id,
                    fired: res.fired,
                    triggerCount: res.trigger.triggerCount,
                };
            }
            const { nextFireAt: _prev, ...rest } = ex;
            const updated = compactObj({
                ...rest,
                enabled: cmd.enabled,
                updatedAt: new Date().toISOString(),
                nextFireAt: cmd.enabled
                    ? (ex.nextFireAt ?? computeTriggerInitialNextFireAt(ex.matchers, Date.now()))
                    : undefined,
            }) as C.TriggerRecord;
            rt.store.upsertTrigger(updated);
            callbacks.emitTriggersUpdated(updated.threadId);
            rt.eventKernel.syncTriggers();
            return { triggerId: updated.id, enabled: updated.enabled };
        }
        case "channel_binding.upsert":
            return callbacks.handleChannelBindingUpsert(cmd);
        case "channel_binding.delete": {
            const ex = rt.store.getChannelBinding(cmd.bindingId);
            const deleted = rt.store.deleteChannelBinding(cmd.bindingId);
            if (ex) callbacks.emitBindingsUpdated(ex.threadId);
            return { bindingId: cmd.bindingId, deleted };
        }
    }
}
