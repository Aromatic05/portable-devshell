import { randomBytes, randomUUID } from "node:crypto";

import * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";
import { resolveAuthorizedChannelSend } from "../bridge/PolicyGuard.js";
import type * as T from "../bridge/ToolCatalog.js";
import type {
    InboundChannelMessageInput,
    InboundChannelMessageRouteResult,
} from "../channels/WebhookAdapter.js";
import { computeTriggerInitialNextFireAt } from "../kernel/ScheduleMath.js";
import { orderDriverConfigs } from "../storage/Schema.js";
import { getEffectivePermissionPolicy } from "./PermissionPolicy.js";
import * as Q from "./Queues.js";
import { fail } from "./Queues.js";
import type { ThreadLifecycleService } from "./ThreadLifecycleService.js";
import type { TurnExecutor } from "./TurnExecutor.js";
import type { WorkspaceAccessService } from "./WorkspaceAccessService.js";
const { maybeScope, upsertStamp } = Q;
const canAccessMemory = (scope: T.BridgeScopeGrant, m: C.MemoryRecord): boolean =>
    m.scope === "global" ||
    (m.scope === "project" ? m.projectId === scope.projectId : m.threadId === scope.threadId);
export class BridgeCallbacks {
    readonly #rt: Q.OrchestratorRuntime;
    readonly #ws: WorkspaceAccessService;
    readonly #threads: ThreadLifecycleService;
    #turns!: TurnExecutor;
    constructor(
        rt: Q.OrchestratorRuntime,
        ws: WorkspaceAccessService,
        threads: ThreadLifecycleService,
    ) {
        this.#rt = rt;
        this.#ws = ws;
        this.#threads = threads;
    }
    bindTurnExecutor(turns: TurnExecutor): void {
        this.#turns = turns;
    }
    emitTriggersUpdated = (id: string) =>
        this.#rt.emit(
            {
                type: "triggers.updated",
                threadId: id,
                triggers: this.#rt.store.listTriggers({ threadId: id }),
            },
            maybeScope(this.#rt.store.getThread(id), id),
        );
    emitBindingsUpdated = (id: string) =>
        this.#rt.emit(
            {
                type: "channel_bindings.updated",
                threadId: id,
                bindings: this.#rt.store.listChannelBindings({ threadId: id }),
            },
            maybeScope(this.#rt.store.getThread(id), id),
        );
    maybeWakeParent(
        tid: string,
        pid: string | undefined,
        path: string,
        epoch: number,
        kind: "completed" | "failed",
        summary: string,
    ): void {
        if (
            pid &&
            this.#rt.getAbortEpoch(tid) === epoch &&
            this.#rt.store.getThread(tid)?.lifecycle === "alive"
        )
            this.scheduleParentWakeup(pid, path, kind, summary);
    }
    scheduleParentWakeup(
        parentId: string,
        childPath: string,
        eventKind: "completed" | "failed" | "message",
        summary: string,
        preConsumedHandoff?: Q.TurnHandoffBootstrap,
    ): void {
        const rt = this.#rt;
        const parent = rt.store.getThread(parentId);
        if (!parent || parent.lifecycle !== "alive") return;
        rt.emitItem(parent, {
            kind: "agent_event",
            id: `agent-event:${randomUUID()}`,
            turnId: parent.lastTurnId ?? "wakeup",
            targetPath: childPath,
            eventKind,
            summary,
        });
        const maxW =
            getEffectivePermissionPolicy(rt, parent).boundary.maxAutoWakeups ?? rt.maxAutoWakeups;
        const count = rt.autoWakeupCounts.get(parentId) ?? 0;
        if (count >= maxW) {
            rt.emitItem(parent, {
                kind: "system_notice",
                id: `notice:wakeup-limit:${randomUUID()}`,
                level: "warning",
                text: `Auto-wakeup limit (${maxW}) reached for ${parent.path}; manual intervention required.`,
            });
            return;
        }
        rt.autoWakeupCounts.set(parentId, count + 1);
        const message = `[Reactive Wakeup from ${childPath} (${eventKind})]\n${summary}`;
        void rt.effects
            .enqueue("wakeup", parentId, async () => {
                const cur = rt.store.getThread(parentId);
                if (!cur || cur.lifecycle !== "alive") return;
                const mode: C.InteractMode =
                    rt.activeTurnControllers.has(parentId) &&
                    rt.registry.get(cur.driverKind)?.capabilities.steer
                        ? "steer"
                        : "followUp";
                await this.#turns.handleThreadSend(
                    { type: "thread.send", threadId: parentId, message, mode },
                    true,
                    true,
                    undefined,
                    preConsumedHandoff,
                );
            })
            .catch(() => undefined);
    }
    upsertMemoryRecord(input: {
        id?: string;
        scope: C.MemoryRecord["scope"];
        projectId?: string;
        threadId?: string;
        key: string;
        title: string;
        content: string;
        tags?: readonly string[];
        sourceThreadPath?: string;
    }): C.MemoryRecord {
        const { store } = this.#rt;
        const ex =
            (input.id ? store.getMemory(input.id) : undefined) ??
            store.findMemoryByKey(input.scope, input.key, input.projectId, input.threadId);
        const memory: C.MemoryRecord = compactObj({
            ...upsertStamp(ex, input.id),
            scope: input.scope,
            key: input.key,
            title: input.title,
            content: input.content,
            tags: input.tags ? [...input.tags] : (ex?.tags ?? []),
            projectId: input.projectId,
            threadId: input.threadId,
            sourceThreadPath: input.sourceThreadPath ?? ex?.sourceThreadPath,
        });
        this.#rt.emit(
            { type: "memory.upserted", memory },
            { projectId: memory.projectId, threadId: memory.threadId },
        );
        return memory;
    }
    upsertTriggerRecord(
        input: T.BridgeTriggerUpsertInput & { readonly threadId: string },
    ): T.BridgeTriggerUpsertResult {
        const { store, eventKernel } = this.#rt;
        const thread = this.#rt.requireThread(input.threadId);
        const ex = input.id ? store.getTrigger(input.id) : undefined;
        const hasCb = input.matchers.some((m) => m.kind === "callback");
        const existingCb = input.matchers.find(
            (m): m is Extract<C.EventMatcher, { kind: "callback" }> =>
                m.kind === "callback" && Boolean(m.callbackId.trim()),
        );
        const callbackId =
            input.callbackId?.trim() ||
            existingCb?.callbackId.trim() ||
            ex?.callbackId ||
            (hasCb ? `cb_${randomBytes(12).toString("hex")}` : undefined);
        const rawSec =
            input.callbackSecret !== undefined
                ? input.callbackSecret.trim() || undefined
                : ex?.callbackSecret;
        const callbackSecret =
            rawSec ?? (hasCb ? randomBytes(18).toString("base64url") : undefined);
        const matchers: C.EventMatcher[] = input.matchers.map((m) =>
            m.kind === "callback" && callbackId
                ? { kind: "callback", callbackId: m.callbackId.trim() || callbackId }
                : m,
        );
        const enabled = input.enabled ?? ex?.enabled ?? true;
        const record: C.TriggerRecord = compactObj({
            ...upsertStamp(ex, input.id),
            threadId: thread.id,
            label: input.label.trim(),
            enabled,
            once: input.once ?? ex?.once ?? false,
            match: input.match ?? ex?.match ?? "any",
            matchers,
            deliveryMode: input.deliveryMode ?? ex?.deliveryMode ?? "followUp",
            contextMode: input.contextMode ?? ex?.contextMode ?? "shared",
            triggerCount: ex?.triggerCount ?? 0,
            prompt: input.prompt ?? ex?.prompt,
            callbackId,
            callbackSecret,
            nextFireAt: enabled ? computeTriggerInitialNextFireAt(matchers, Date.now()) : undefined,
            lastTriggeredAt: ex?.lastTriggeredAt,
            lastError: ex?.lastError,
        });
        store.upsertTrigger(record);
        this.emitTriggersUpdated(thread.id);
        eventKernel.syncTriggers();
        return compactObj({
            trigger: record,
            callbackId,
            callbackSecret,
            callbackPath: callbackId
                ? `/api/callbacks/${encodeURIComponent(callbackId)}`
                : undefined,
        }) as T.BridgeTriggerUpsertResult;
    }
    handleTriggerDelete(triggerId: string): C.JsonValue {
        const { store, eventKernel } = this.#rt;
        const ex = store.getTrigger(triggerId);
        const deleted = store.deleteTrigger(triggerId);
        if (ex) this.emitTriggersUpdated(ex.threadId);
        eventKernel.syncTriggers();
        return { triggerId, deleted };
    }
    handleChannelBindingUpsert(
        cmd: Extract<C.HarnessCommand, { type: "channel_binding.upsert" }>,
    ): C.JsonValue {
        const { store } = this.#rt;
        const thread = this.#rt.requireThread(cmd.threadId);
        const ex = cmd.id ? store.getChannelBinding(cmd.id) : undefined;
        const record: C.SessionChannelBinding = compactObj({
            ...upsertStamp(ex, cmd.id),
            threadId: thread.id,
            channelId: cmd.channelId.trim(),
            inboundEnabled: cmd.inboundEnabled ?? ex?.inboundEnabled ?? true,
            outboundEnabled: cmd.outboundEnabled ?? ex?.outboundEnabled ?? true,
            replyMode: cmd.replyMode ?? ex?.replyMode ?? "fallback",
            label: cmd.label ?? ex?.label,
            targetChatId:
                cmd.targetChatId !== undefined
                    ? cmd.targetChatId.trim() || undefined
                    : ex?.targetChatId,
            allowedChatIds: cmd.allowedChatIds
                ? [...cmd.allowedChatIds]
                : ex?.allowedChatIds
                  ? [...ex.allowedChatIds]
                  : undefined,
        });
        store.upsertChannelBinding(record);
        this.emitBindingsUpdated(thread.id);
        return { bindingId: record.id, binding: record } as unknown as C.JsonValue;
    }
    async handleInboundChannelMessage(
        input: InboundChannelMessageInput,
    ): Promise<InboundChannelMessageRouteResult> {
        const { store, eventKernel } = this.#rt;
        const candidates = store.listChannelBindings({ channelId: input.channelId }).filter((b) => {
            if (!b.inboundEnabled || store.getThread(b.threadId)?.lifecycle !== "alive")
                return false;
            if (b.allowedChatIds?.length)
                return Boolean(
                    input.chatId &&
                    (b.allowedChatIds.includes(input.chatId) || b.targetChatId === input.chatId),
                );
            return (
                !b.targetChatId?.trim() ||
                Boolean(input.chatId && b.targetChatId.trim() === input.chatId)
            );
        });
        if (!candidates.length) return { handled: false };
        const matched =
            candidates.find(
                (b) =>
                    input.chatId !== undefined &&
                    (b.targetChatId === input.chatId || b.allowedChatIds?.includes(input.chatId)),
            ) ?? candidates[0]!;
        eventKernel.publishChannelEvent(
            compactObj({
                channelId: input.channelId,
                bindingId: matched.id,
                threadId: matched.threadId,
                text: input.text,
                chatId: input.chatId,
                from: input.sender,
                payload: input.rawPayload,
            }),
        );
        const label = matched.label ?? store.getBotConfig(input.channelId)?.name ?? input.channelId;
        const tag = [
            label,
            ...(input.chatId ? [`chat=${input.chatId}`] : []),
            ...(input.sender && input.sender !== input.chatId ? [`from=${input.sender}`] : []),
        ].join(" | ");
        const result = await this.#turns.handleThreadSend(
            {
                type: "thread.send",
                threadId: matched.threadId,
                message: `[Channel: ${tag}]\n${input.text}`,
                mode: input.mode ?? "followUp",
            },
            false,
            false,
            compactObj({
                channelId: input.channelId,
                bindingId: matched.id,
                replyMode: matched.replyMode,
                chatId: input.chatId,
            }),
        );
        return { handled: true, threadId: matched.threadId, bindingId: matched.id, result };
    }
    async deliverTriggerEvent(
        trigger: C.TriggerRecord,
        matches: readonly C.HarnessEventMatch[],
    ): Promise<void> {
        const thread = this.#rt.store.getThread(trigger.threadId);
        if (!thread || thread.lifecycle !== "alive") return;
        const msg = [
            `[Async Trigger Fired: ${trigger.label} (id=${trigger.id})]`,
            ...(trigger.prompt?.trim() ? [`Instruction: ${trigger.prompt.trim()}`] : []),
            "Matched events:",
            ...matches.map(
                (m) =>
                    `- [${m.kind}] ${m.summary}${m.payload !== undefined ? `\n  payload: ${JSON.stringify(m.payload).slice(0, 1000)}` : ""}`,
            ),
        ].join("\n");
        if (trigger.contextMode === "isolated") {
            const created = (await this.#threads.handleThreadCreate(
                compactObj({
                    type: "thread.create" as const,
                    projectId: thread.projectId,
                    parentThreadId: thread.id,
                    name: `trigger-${trigger.id.slice(0, 6)}-${randomUUID().slice(0, 4)}`,
                    title: `[Trigger] ${trigger.label}`,
                    origin: "schedule" as const,
                    driverInstanceId: thread.driverInstanceId,
                    executionMode: thread.executionMode,
                    model: thread.model,
                    approvalProfile: thread.approvalProfile,
                    reasoningEffort: thread.reasoningEffort,
                }),
            )) as { threadId: string };
            await this.#turns.handleThreadSend(
                { type: "thread.send", threadId: created.threadId, message: msg, mode: "followUp" },
                true,
            );
            return;
        }
        await this.#turns.handleThreadSend(
            { type: "thread.send", threadId: thread.id, message: msg, mode: trigger.deliveryMode },
            true,
        );
    }
    resolveAgentThreadForKernel(callerId: string, ref: string): C.ThreadRecord | undefined {
        const caller = this.#rt.store.getThread(callerId);
        if (!caller) return undefined;
        try {
            const resolved = C.resolveAgentReference(ref, caller.path);
            return C.parseAgentPath(resolved).sid === caller.sid
                ? this.#rt.store.resolveActiveThreadByPath(resolved)
                : undefined;
        } catch {
            return undefined;
        }
    }
    createBridgeHost(): T.ScopedBridgeHost {
        const rt = this.#rt;
        const { store } = rt;
        return {
            store,
            spawnAgent: (s, i) => this.#bridgeSpawnAgent(s, i),
            interactAgent: (s, t, i) => this.#bridgeInteractAgent(s, t, i),
            manageAgent: (s, t, i) => this.#bridgeManageAgent(s, t, i),
            upsertMemory: async (s, i) => this.#bridgeUpsertMemory(s, i),
            deleteMemory: async (s, id) => this.#bridgeDeleteMemory(s, id),
            listDriverStatuses: () => rt.providerStatus.getStatuses(),
            postBoard: async (s, title, content) => this.#bridgePostBoard(s, title, content),
            waitForEvents: (s, i, signal, onProgress) =>
                rt.eventKernel.waitForEvents(
                    compactObj({
                        threadId: s.threadId,
                        sid: s.sid,
                        selfPath: s.selfPath,
                        events: i.events,
                        signal,
                        match: i.match,
                        timeoutMs: i.timeoutMs,
                        onProgress,
                    }),
                ),
            upsertTrigger: async (s, i) => this.upsertTriggerRecord({ ...i, threadId: s.threadId }),
            listTriggers: (s) => store.listTriggers({ threadId: s.threadId }),
            deleteTrigger: async (s, id) => {
                if (store.getTrigger(id)?.threadId !== s.threadId)
                    return { triggerId: id, deleted: false };
                this.handleTriggerDelete(id);
                return { triggerId: id, deleted: true };
            },
            listBoundChannels: (s) => this.#bridgeListBoundChannels(s),
            sendChannelMessage: (s, i) => this.#bridgeSendChannelMessage(s, i),
            isLocalInstance: async (name) =>
                (await this.#ws.resolveInstanceLocality(name)).isLocalHost,
            getEffectivePolicy: (s) => {
                const th = store.getThread(s.threadId);
                return th ? getEffectivePermissionPolicy(rt, th) : undefined;
            },
            emitUiRender: (s, spec, plainText) => {
                const th = store.getThread(s.threadId);
                const itemId = `ui:${randomUUID()}`;
                if (th)
                    rt.emitItem(
                        th,
                        compactObj({
                            kind: "ui_render",
                            id: itemId,
                            turnId: rt.activeTurnIds.get(s.threadId) ?? th.lastTurnId ?? "ui",
                            spec,
                            plainText: plainText || undefined,
                        }),
                    );
                return { itemId };
            },
            requestBridgeApproval: async (s, req) => {
                const ac = rt.activeTurnControllers.get(s.threadId);
                const th = store.getThread(s.threadId);
                return await rt.approvals.requestApproval(
                    compactObj({
                        threadId: s.threadId,
                        threadPath: s.selfPath,
                        source: "bridge" as const,
                        toolName: req.toolName,
                        summary: req.summary,
                        input: req.input,
                        turnId: ac && th?.lastTurnId ? th.lastTurnId : undefined,
                        suggestedRule: req.suggestedRule,
                    }),
                    ac?.signal,
                );
            },
        };
    }
    async #bridgeSpawnAgent(
        scope: T.BridgeScopeGrant,
        input: C.AgentSpawnInput,
    ): Promise<C.AgentSpawnResult> {
        const rt = this.#rt;
        const { store } = rt;
        const parent = rt.requireThread(scope.threadId);
        const parentPolicy = getEffectivePermissionPolicy(rt, parent);
        if (!parentPolicy.boundary.canSpawn || parentPolicy.boundary.maxDepth <= 0)
            fail("agent.spawn_forbidden", "Agent spawning is disabled or maxDepth reached.");
        let resolvedDrv: C.DriverInstanceConfig;
        if (input.driverInstanceId) {
            resolvedDrv = this.#threads.resolveDriverConfig(input.driverInstanceId);
            if (input.driver && resolvedDrv.driver !== input.driver)
                fail(
                    "driver.mismatch",
                    `Driver instance "${resolvedDrv.id}" uses driver "${resolvedDrv.driver}", not "${input.driver}".`,
                );
        } else if (input.driver) {
            resolvedDrv =
                this.#threads.pickBestDriver(
                    orderDriverConfigs(store.listDriverConfigs()).filter(
                        (c) => c.driver === input.driver && c.enabled,
                    ),
                ) ??
                fail(
                    "driver.unavailable",
                    `No enabled "${input.driver}" driver instance is configured. Call agent_inspect(view="drivers") to inspect available drivers.`,
                );
        } else resolvedDrv = this.#threads.resolveDriverConfig(parent.driverInstanceId);
        const drvStatus = rt.providerStatus
            .getStatuses()
            .find((e) => e.config.id === resolvedDrv.id);
        if (
            !rt.registry.get(resolvedDrv.driver) ||
            (drvStatus?.checkedAt !== undefined && !drvStatus.available)
        )
            fail(
                "driver.unavailable",
                `Driver instance "${resolvedDrv.id}" (${resolvedDrv.driver}) is unavailable${drvStatus?.detail ? `: ${drvStatus.detail}` : ""}. Call agent_inspect(view="drivers") to inspect available drivers.`,
            );
        if (
            parentPolicy.boundary.allowedDrivers &&
            !parentPolicy.boundary.allowedDrivers.includes(resolvedDrv.driver)
        )
            fail(
                "agent.driver_forbidden",
                `Driver "${resolvedDrv.driver}" is not permitted by parent capability boundary.`,
            );
        const childPolicy = C.attenuatePermissionPolicy(parentPolicy, {
            ...compactObj({ approvalProfile: input.approvalProfile }),
            boundary: compactObj({ executionMode: input.executionMode }),
        });
        const created = (await this.#threads.handleThreadCreate(
            compactObj({
                type: "thread.create" as const,
                projectId: scope.projectId,
                parentThreadId: scope.threadId,
                name: input.name,
                title: input.name,
                origin: "agent" as const,
                driverInstanceId: resolvedDrv.id,
                executionMode: childPolicy.boundary.executionMode,
                approvalProfile: childPolicy.approvalProfile,
                capabilityBoundary: childPolicy.boundary,
                model: input.model,
                worktree: input.worktree,
                reasoningEffort: input.reasoningEffort,
            }),
        )) as { threadId: string; path: string };
        try {
            const child = rt.requireThread(created.threadId);
            if (input.fork) {
                const now = new Date().toISOString();
                for (const pItem of store.listItems(scope.threadId).slice(-20))
                    if (pItem.kind === "user_message" || pItem.kind === "assistant_message")
                        rt.emitItem(child, { ...pItem, id: `fork:${randomUUID()}` }, now);
            }
            const caller = store.getThread(scope.threadId);
            if (caller)
                rt.emitItem(caller, {
                    kind: "agent_event",
                    id: `agent-spawn:${randomUUID()}`,
                    turnId: caller.lastTurnId ?? "spawn",
                    targetPath: child.path,
                    eventKind: "spawned",
                    summary: `Spawned ${child.path} (${child.driverKind})`,
                });
            await this.#turns.handleThreadSend(
                { type: "thread.send", threadId: child.id, message: input.task, mode: "followUp" },
                true,
            );
            return {
                agent: child.path,
                threadId: child.id,
                self: scope.selfPath,
                status: "starting",
                driver: child.driverKind,
            };
        } catch (err) {
            await this.#threads.handleThreadDelete(created.threadId).catch(() => undefined);
            throw err;
        }
    }
    async #bridgeInteractAgent(
        scope: T.BridgeScopeGrant,
        target: C.ThreadRecord,
        input: C.AgentInteractInput,
    ): Promise<C.AgentInteractResult> {
        const rt = this.#rt;
        const mode: C.InteractMode = input.mode ?? "followUp";
        const latest = rt.store.getThread(target.id) ?? target;
        const isParentTarget = Boolean(scope.parentThreadId && latest.id === scope.parentThreadId);
        const parentWakeupAllowed =
            !isParentTarget ||
            (latest.lifecycle === "alive" &&
                (rt.autoWakeupCounts.get(latest.id) ?? 0) <
                    (getEffectivePermissionPolicy(rt, latest).boundary.maxAutoWakeups ??
                        rt.maxAutoWakeups));
        let preConsumedHandoff: Q.TurnHandoffBootstrap | undefined;
        let handoffApplied = false;
        if (parentWakeupAllowed && !rt.isThreadActive(latest)) {
            const consumed = this.#threads.consumePendingHandoff(
                latest,
                this.#threads.resolveDriverConfig(latest.driverInstanceId),
                latest.model,
            );
            preConsumedHandoff = consumed.bootstrap;
            handoffApplied = Boolean(preConsumedHandoff);
        }
        if (isParentTarget) {
            this.scheduleParentWakeup(
                latest.id,
                scope.selfPath,
                "message",
                input.message,
                preConsumedHandoff,
            );
            return compactObj({
                agent: latest.path,
                threadId: latest.id,
                acceptedMode: mode,
                status: (rt.store.getThread(latest.id) ?? latest).runState,
                handoffApplied: handoffApplied ? true : undefined,
            }) as C.AgentInteractResult;
        }
        const res = (await this.#turns.handleThreadSend(
            {
                type: "thread.send",
                threadId: latest.id,
                message: `[Message from ${scope.selfPath}]\n${input.message}`,
                mode,
            },
            true,
            false,
            undefined,
            preConsumedHandoff,
        )) as { turnId?: string; acceptedMode: C.InteractMode; status: C.RunState };
        return compactObj({
            agent: latest.path,
            threadId: latest.id,
            acceptedMode: res.acceptedMode,
            status: res.status,
            turnId: res.turnId,
            handoffApplied: handoffApplied ? true : undefined,
        }) as C.AgentInteractResult;
    }
    async #bridgeManageAgent(
        _scope: T.BridgeScopeGrant,
        target: C.ThreadRecord,
        input: C.AgentManageInput,
    ): Promise<C.AgentManageResult> {
        if (input.action === "interrupt") await this.#threads.handleThreadAbort(target.id);
        else await this.#threads.handleThreadTerminate(target.id, input.reason);
        const r = this.#rt.store.getThread(target.id) ?? target;
        return {
            agent: r.path,
            threadId: r.id,
            action: input.action,
            lifecycle: r.lifecycle,
            runState: r.runState,
        };
    }
    #bridgeUpsertMemory(
        scope: T.BridgeScopeGrant,
        input: T.BridgeMemoryUpsertInput,
    ): C.MemoryRecord {
        if (input.id) {
            const ex = this.#rt.store.getMemory(input.id);
            if (ex && !canAccessMemory(scope, ex)) fail("memory.forbidden", "Memory not found.");
        }
        return this.upsertMemoryRecord({
            id: input.id,
            scope: input.scope,
            projectId: input.scope === "project" ? scope.projectId : undefined,
            threadId: input.scope === "thread" ? scope.threadId : undefined,
            key: input.key,
            title: input.title,
            content: input.content,
            tags: input.tags,
            sourceThreadPath: scope.selfPath,
        });
    }
    #bridgeDeleteMemory(
        scope: T.BridgeScopeGrant,
        memoryId: string,
    ): { readonly memoryId: string; readonly deleted: boolean } {
        const ex = this.#rt.store.getMemory(memoryId);
        if (!ex || !canAccessMemory(scope, ex)) fail("memory.forbidden", "Memory not found.");
        this.#rt.emit(
            { type: "memory.deleted", memoryId: ex.id },
            { projectId: ex.projectId, threadId: ex.threadId },
        );
        return { memoryId: ex.id, deleted: true };
    }
    #bridgePostBoard(scope: T.BridgeScopeGrant, title: string, content: string): C.BoardPostRecord {
        const post: C.BoardPostRecord = {
            id: randomUUID(),
            sid: scope.sid,
            authorPath: scope.selfPath,
            title,
            content,
            createdAt: new Date().toISOString(),
        };
        this.#rt.emit(
            { type: "board.posted", post },
            { projectId: scope.projectId, sid: scope.sid, threadId: scope.threadId },
        );
        return post;
    }
    #bridgeListBoundChannels(scope: T.BridgeScopeGrant): readonly T.BridgeBoundChannelInfo[] {
        const { store, channels } = this.#rt;
        const statuses = new Map(channels.listStatuses().map((s) => [s.id, s]));
        return store.listChannelBindings({ threadId: scope.threadId }).map((binding) => {
            const bot = store.getBotConfig(binding.channelId);
            const st = statuses.get(binding.channelId);
            return {
                binding,
                channelName: bot?.name ?? st?.name ?? binding.channelId,
                channelKind: bot?.kind ?? st?.kind ?? "custom",
                connected: st?.connected ?? false,
            };
        });
    }
    async #bridgeSendChannelMessage(
        scope: T.BridgeScopeGrant,
        input: C.ChannelSendInput & { readonly isReply?: boolean },
    ): Promise<C.ChannelSendResult> {
        const rt = this.#rt;
        const activeTurnId = rt.activeTurnIds.get(scope.threadId);
        const inboundCtx = activeTurnId
            ? rt.turnInboundChannelContext.get(activeTurnId)
            : undefined;
        const resolved = resolveAuthorizedChannelSend(rt.store, scope.threadId, input, inboundCtx);
        if (!resolved.ok)
            return compactObj({
                ok: false,
                channelId: resolved.channelId,
                bindingId: resolved.bindingId,
                detail: resolved.detail,
            }) as C.ChannelSendResult;
        const { binding, chatId } = resolved;
        const result = await rt.channels.sendOutboundMessage(
            binding.channelId,
            chatId,
            input.text,
            input.parseMode,
        );
        if (result.ok && activeTurnId) {
            const set =
                rt.turnOutboundSends.get(activeTurnId) ??
                rt.turnOutboundSends.set(activeTurnId, new Set()).get(activeTurnId)!;
            set.add(binding.channelId);
            set.add(`${binding.channelId}:${result.targetChatId ?? chatId ?? ""}`);
        }
        return { ...result, bindingId: binding.id };
    }
}
