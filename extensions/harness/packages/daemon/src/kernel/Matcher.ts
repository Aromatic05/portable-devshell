import type * as C from "@portable-devshell/harness-contracts";
import { compactObj, isRecord } from "@portable-devshell/harness-driver-core";

export const IDLE_STATES = new Set(["idle", "completed", "failed", "aborted", "interrupted"]);

export interface KernelEventInput {
    readonly id?: string;
    readonly kind: C.EventMatcherKind;
    readonly timestamp?: string;
    readonly summary: string;
    readonly sourceId?: string;
    readonly threadId?: string;
    readonly sid?: string;
    readonly payload?: C.JsonValue;
    readonly taskId?: string;
    readonly instance?: string;
    readonly taskStatus?: "exited" | "completed" | "failed" | "pattern";
    readonly taskOutput?: string;
    readonly agentPath?: string;
    readonly agentThreadId?: string;
    readonly agentEvent?: "idle" | "completed" | "failed" | "message" | "approval_needed";
    readonly callbackId?: string;
    readonly channelId?: string;
    readonly bindingId?: string;
    readonly from?: string;
    readonly boardTopic?: string;
}

export interface KernelEvent extends KernelEventInput {
    readonly id: string;
    readonly timestamp: string;
}

export interface CallbackPublishResult {
    readonly ok: boolean;
    readonly unauthorized?: boolean;
    readonly callbackId: string;
    readonly matchedTriggers: number;
    readonly matchedWaiters: number;
}

export interface EventWaitRequest {
    readonly threadId: string;
    readonly sid: string;
    readonly selfPath: string;
    readonly events: readonly C.EventMatcher[];
    readonly match?: C.EventWaitMatchMode;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly onProgress?: (chunk: string) => void;
}

export const toKernelMatch = (e: KernelEvent): C.HarnessEventMatch => ({
    id: e.id,
    kind: e.kind,
    timestamp: e.timestamp,
    summary: e.summary,
    ...compactObj({ sourceId: e.sourceId, payload: e.payload }),
});

export function formatWaitLabel(matchers: readonly C.EventMatcher[]): string {
    return (
        matchers
            .slice(0, 2)
            .map((m) =>
                m.kind === "task"
                    ? `task ${m.taskId}`
                    : m.kind === "agent"
                      ? `agent ${m.agent ?? m.threadId ?? ""}`.trim()
                      : m.kind === "timer"
                        ? m.cron
                            ? `cron ${m.cron}`
                            : m.afterMs !== undefined
                              ? `timer ${Math.round(m.afterMs / 1000)}s`
                              : "timer"
                        : m.kind,
            )
            .join(", ") + (matchers.length > 2 ? ` +${matchers.length - 2}` : "") || "event_wait"
    );
}

export function matchesEventMatcher(
    m: C.EventMatcher,
    e: KernelEvent,
    ctx: {
        readonly ownerId: string;
        readonly threadId: string;
        readonly sid: string;
        readonly matcherIndex: number;
        readonly resolveAgent: (
            callerThreadId: string,
            matcher: C.AgentEventMatcher,
        ) => C.ThreadRecord | undefined;
    },
): boolean {
    if (m.kind !== e.kind) return false;
    switch (m.kind) {
        case "task": {
            if (
                e.taskId !== m.taskId ||
                (m.instance?.trim() && e.instance && e.instance !== m.instance)
            )
                return false;
            if ((m.on ?? "exit") === "exit")
                return (
                    e.taskStatus === "exited" ||
                    e.taskStatus === "completed" ||
                    e.taskStatus === "failed"
                );
            if (!m.pattern || !e.taskOutput) return false;
            try {
                return new RegExp(m.pattern, "u").test(e.taskOutput);
            } catch {
                return e.taskOutput.includes(m.pattern);
            }
        }
        case "agent": {
            if (m.threadId) {
                if (e.agentThreadId !== m.threadId) return false;
            } else if (m.agent) {
                const target = ctx.resolveAgent(ctx.threadId, m);
                const pathHit = Boolean(
                    e.agentPath && (e.agentPath === m.agent || e.agentPath.endsWith(`/${m.agent}`)),
                );
                if (!(target && e.agentThreadId === target.id) && !pathHit) return false;
            } else if (
                (e.sid && e.sid !== ctx.sid) ||
                (e.agentThreadId === ctx.threadId && e.agentEvent !== "message")
            )
                return false;
            if (!m.on)
                return (
                    e.agentEvent === "completed" ||
                    e.agentEvent === "failed" ||
                    e.agentEvent === "message" ||
                    e.agentEvent === "approval_needed"
                );
            return m.on === "idle"
                ? e.agentEvent === "idle" ||
                      e.agentEvent === "completed" ||
                      e.agentEvent === "failed"
                : e.agentEvent === m.on;
        }
        case "timer":
            return (
                e.sourceId === ctx.ownerId &&
                (!isRecord(e.payload) ||
                    typeof e.payload.matcherIndex !== "number" ||
                    e.payload.matcherIndex === ctx.matcherIndex)
            );
        case "callback":
            return e.callbackId === m.callbackId;
        case "channel":
            return (
                (!m.channelId || e.channelId === m.channelId) &&
                (!m.bindingId || e.bindingId === m.bindingId) &&
                (!m.from || e.from === m.from) &&
                (e.threadId === undefined || e.threadId === ctx.threadId)
            );
        case "board":
            return (
                (!e.sid || e.sid === ctx.sid) &&
                (!m.topic?.trim() ||
                    `${e.boardTopic ?? ""} ${e.summary}`
                        .toLowerCase()
                        .includes(m.topic.trim().toLowerCase()))
            );
    }
}
