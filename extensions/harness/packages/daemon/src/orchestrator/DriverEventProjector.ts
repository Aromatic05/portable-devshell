import { randomUUID } from "node:crypto";

import type * as C from "@portable-devshell/harness-contracts";
import { compactObj, type DriverTurnEvent } from "@portable-devshell/harness-driver-core";

import type { EventScope } from "../storage/EventLog.js";

import { isDefaultThreadTitle, type OrchestratorRuntime } from "./Queues.js";

const TOOL_PROGRESS_THROTTLE_MS = 100;
export interface TurnStreamState {
    readonly thread: C.ThreadRecord;
    readonly turnId: string;
    readonly drvCfg: C.DriverInstanceConfig;
    readonly scope: EventScope;
    readonly created: Set<string>;
    readonly toolItemIds: Map<string, string>;
    readonly streamedToolOut: Map<string, string>;
    readonly progBufs: Map<string, { chunk: string; timer?: ReturnType<typeof setTimeout> }>;
    readonly streamingIds: Set<string>;
    readonly pendingMeta: Promise<void>[];
    lastStepUsage?: {
        inputTokens: number;
        outputTokens: number;
        cachedTokens?: number;
        promptCacheExpiresAt?: string;
        contextWindow?: number;
    };
    nativeTitleUpdated?: boolean;
    readonly flushToolProg: (callId: string) => void;
    readonly flushAllProgress: () => void;
}
export function resolveModelContextWindow(
    rt: OrchestratorRuntime,
    thread: C.ThreadRecord,
): number | undefined {
    if (thread.contextWindow !== undefined) return thread.contextWindow;
    const models = rt.providerStatus.getStatus(thread.driverInstanceId)?.models;
    return models?.length
        ? (
              (thread.model ? models.find((m) => m.id === thread.model) : undefined) ??
              models.find((m) => m.isDefault) ??
              models[0]
          )?.contextWindow
        : undefined;
}
export function emitUsageUpdated(
    rt: OrchestratorRuntime,
    threadId: string,
    scope: EventScope,
    usage?: {
        inputTokens?: number;
        outputTokens?: number;
        cachedTokens?: number;
        promptCacheExpiresAt?: string;
    },
    contextWindow?: number,
): void {
    rt.emit(
        compactObj({
            type: "thread.usage_updated" as const,
            threadId,
            latestInputTokens: usage?.inputTokens,
            latestOutputTokens: usage?.outputTokens,
            latestCachedTokens: usage?.cachedTokens,
            promptCacheExpiresAt: usage?.promptCacheExpiresAt,
            contextWindow,
        }),
        scope,
    );
}
export function createTurnStreamState(
    rt: OrchestratorRuntime,
    thread: C.ThreadRecord,
    turnId: string,
    drvCfg: C.DriverInstanceConfig,
    scope: EventScope,
): TurnStreamState {
    const st: TurnStreamState = {
        thread,
        turnId,
        drvCfg,
        scope,
        created: new Set(),
        toolItemIds: new Map(),
        streamedToolOut: new Map(),
        progBufs: new Map(),
        streamingIds: new Set(),
        pendingMeta: [],
        flushToolProg: (callId: string) => {
            const e = st.progBufs.get(callId);
            if (!e) return;
            if (e.timer) clearTimeout(e.timer);
            st.progBufs.delete(callId);
            const itemId = st.toolItemIds.get(callId);
            if (!e.chunk || !itemId) return;
            st.streamedToolOut.set(callId, `${st.streamedToolOut.get(callId) ?? ""}${e.chunk}`);
            rt.emit(
                {
                    type: "item.delta",
                    threadId: thread.id,
                    turnId,
                    itemId,
                    field: "output",
                    delta: e.chunk,
                },
                scope,
            );
        },
        flushAllProgress: () => {
            for (const id of [...st.progBufs.keys()]) st.flushToolProg(id);
        },
    };
    return st;
}
export function projectDriverEvent(
    rt: OrchestratorRuntime,
    st: TurnStreamState,
    ev: DriverTurnEvent,
): void {
    const { thread, turnId, drvCfg, scope } = st;
    const threadId = thread.id;
    const now = new Date().toISOString();
    const closeStreaming = (exceptId?: string): void => {
        for (const prevId of [...st.streamingIds]) {
            if (prevId === exceptId) continue;
            rt.emit(
                {
                    type: "item.delta",
                    threadId,
                    turnId,
                    itemId: prevId,
                    field: "status",
                    streaming: false,
                },
                scope,
            );
            st.streamingIds.delete(prevId);
        }
    };
    switch (ev.type) {
        case "startup_phase":
            return;
        case "available_commands": {
            const next = [...ev.commands];
            if (
                JSON.stringify(
                    rt.threadAvailableCommands.get(threadId) ??
                        rt.store.getThreadAvailableCommands(threadId),
                ) !== JSON.stringify(next)
            ) {
                rt.threadAvailableCommands.set(threadId, next);
                rt.emit({ type: "thread.commands_updated", threadId, commands: next }, scope);
            }
            return;
        }
        case "thinking_delta":
        case "assistant_delta":
            closeStreaming(ev.itemId);
            st.streamingIds.add(ev.itemId);
            if (!st.created.has(ev.itemId)) {
                st.created.add(ev.itemId);
                rt.emitItem(
                    thread,
                    {
                        kind: ev.type === "thinking_delta" ? "thinking" : "assistant_message",
                        id: ev.itemId,
                        turnId,
                        text: ev.delta,
                        streaming: true,
                    },
                    now,
                );
            } else
                rt.emit(
                    {
                        type: "item.delta",
                        threadId,
                        turnId,
                        itemId: ev.itemId,
                        field: "text",
                        delta: ev.delta,
                        streaming: true,
                    },
                    scope,
                );
            return;
        case "tool_start": {
            closeStreaming();
            const itemId = `tool:${turnId}:${ev.callId}`;
            st.toolItemIds.set(ev.callId, itemId);
            st.created.add(itemId);
            rt.emitItem(
                thread,
                {
                    kind: "tool_call",
                    id: itemId,
                    turnId,
                    callId: ev.callId,
                    toolName: ev.toolName,
                    source: ev.source,
                    input: ev.input,
                    status: "running",
                },
                now,
            );
            return;
        }
        case "tool_progress": {
            if (!st.toolItemIds.has(ev.callId) || !ev.chunk) return;
            let e = st.progBufs.get(ev.callId);
            if (!e) st.progBufs.set(ev.callId, (e = { chunk: ev.chunk }));
            else e.chunk += ev.chunk;
            if (!e.timer) {
                const cid = ev.callId;
                e.timer = setTimeout(() => st.flushToolProg(cid), TOOL_PROGRESS_THROTTLE_MS);
                e.timer.unref?.();
            }
            return;
        }
        case "tool_end": {
            st.flushToolProg(ev.callId);
            const itemId = st.toolItemIds.get(ev.callId);
            if (!itemId) return;
            const prior = st.streamedToolOut.get(ev.callId) ?? "";
            st.streamedToolOut.delete(ev.callId);
            let delta = ev.output;
            let replace = false;
            if (delta !== undefined && prior) {
                if (delta === prior) delta = undefined;
                else if (delta.startsWith(prior)) delta = delta.slice(prior.length) || undefined;
                else replace = true;
            }
            rt.emit(
                compactObj({
                    type: "item.delta" as const,
                    threadId,
                    turnId,
                    itemId,
                    field: ev.error ? ("error" as const) : ("output" as const),
                    status: ev.error ? ("failed" as const) : ("completed" as const),
                    delta,
                    replace: replace ? (true as const) : undefined,
                    error: ev.error,
                    durationMs: ev.durationMs,
                }),
                scope,
            );
            return;
        }
        case "external_session": {
            const latest = rt.store.getThread(threadId);
            if (latest && latest.externalSessionId !== ev.externalSessionId)
                rt.emitThread({
                    ...latest,
                    externalSessionId: ev.externalSessionId,
                    updatedAt: now,
                });
            return;
        }
        case "token_usage": {
            const latest = rt.store.getThread(threadId) ?? thread;
            const contextWindow =
                ("contextWindow" in ev && typeof ev.contextWindow === "number"
                    ? ev.contextWindow
                    : undefined) ?? resolveModelContextWindow(rt, latest);
            st.lastStepUsage = compactObj({
                inputTokens: ev.inputTokens,
                outputTokens: ev.outputTokens,
                cachedTokens: ev.cachedTokens,
                promptCacheExpiresAt: ev.promptCacheExpiresAt,
                contextWindow,
            });
            emitUsageUpdated(rt, threadId, scope, ev, contextWindow);
            return;
        }
        case "notice":
            rt.emitItem(
                thread,
                {
                    kind: "system_notice",
                    id: `notice:${randomUUID()}`,
                    turnId,
                    level: ev.level,
                    text: ev.text,
                },
                now,
            );
            return;
        case "rate_limit_update":
            st.pendingMeta.push(
                rt.usageQuota
                    .recordPassiveUpdate(drvCfg, ev.limits)
                    .then((r) =>
                        r.changed
                            ? rt.providerStatus.applyUsageLimits(drvCfg, r.limits, r.quotaSummary)
                            : undefined,
                    )
                    .catch(() => undefined),
            );
            return;
        case "driver_metadata_discovered": {
            const latest = rt.store.getThread(threadId) ?? thread;
            if (ev.contextWindow !== undefined && latest.contextWindow !== ev.contextWindow)
                emitUsageUpdated(rt, threadId, scope, undefined, ev.contextWindow);
            st.pendingMeta.push(
                rt.providerStatus
                    .mergeDiscoveredMetadata(
                        drvCfg.id,
                        compactObj({
                            models: ev.models,
                            modes: ev.modes,
                            commands: ev.commands,
                            contextWindow: ev.contextWindow,
                            activeModelId: latest.model,
                        }),
                    )
                    .then(() => undefined)
                    .catch(() => undefined),
            );
            return;
        }
        case "compaction_applied": {
            const latest = rt.store.getThread(threadId);
            if (latest)
                rt.emitThread(
                    compactObj({
                        ...latest,
                        compactionSummary: ev.summary,
                        updatedAt: now,
                        compactedUpToSeq: ev.compactedUpToSeq ?? latest.compactedUpToSeq,
                    }) as C.ThreadRecord,
                );
            return;
        }
        case "plan_updated":
            rt.emit(
                { type: "thread.plan_updated", threadId, steps: ev.steps.map((s) => ({ ...s })) },
                scope,
            );
            return;
        case "thread_title_updated": {
            if (!rt.store.getGlobalSettings().autoTitleEnabled) return;
            const title =
                ev.title
                    .split(/\r?\n/u)
                    .map((l) => l.trim())
                    .find(Boolean)
                    ?.replace(/\s+/gu, " ")
                    .slice(0, 80)
                    .trim() ?? "";
            if (!title) return;
            const latest = rt.store.getThread(threadId);
            if (!latest || (!isDefaultThreadTitle(latest) && !rt.autoTitledThreads.has(threadId)))
                return;
            if (latest.title !== title) rt.patchThread(latest, { title });
            rt.autoTitledThreads.add(threadId);
            st.nativeTitleUpdated = true;
            return;
        }
    }
}
