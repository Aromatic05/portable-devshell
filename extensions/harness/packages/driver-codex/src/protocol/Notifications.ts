import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import { asRec, extractNestedId } from "../process/WarmHandle.js";
import {
    computeCodexCacheExpiry,
    computeTokenUsageDelta,
    emitUsage,
    extractItemOutput,
    extractToolInfoFromItem,
    isTodoList,
    parseCodexRateLimits,
    parseCodexTokenUsagePayload,
} from "./ItemParsers.js";

const TOOL_PROGRESS_RE =
    /^(?:item\/(?:(?:command_?execution|file_?change|tool_?call)\/outputDelta|mcp_?tool_?call\/progress)|codex\/event\/exec_command_output_delta)$/iu;
const PLAN_NOTIFY_RE = /^(?:turn\/plan\/updated?|codex\/event\/plan_updated?)$/u;
const RATE_LIMIT_ERR_RE =
    /\b429\b|rate[\s_-]?limit|usage[\s_-]?limit|too many requests|quota|limit reached/iu;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/u;

export type CodexNotifState = {
    readonly context: Core.DriverTurnContext;
    readonly mcpBridge?: Core.DriverMcpInjection;
    activeCodexTurnId?: string;
    assistantText: string;
    tokenUsage?: C.TokenUsage;
    baselineTotalUsage?: C.TokenUsage;
    emittedContextWindow?: number;
    rateLimitResetAt?: string;
    lastRateLimitResetAt?: string;
    aborted: boolean;
    readonly pendingSteers: string[];
    readonly streamedItems: Set<string>;
    readonly startedTools: Set<string>;
    readonly toolStartTimes: Map<string, number>;
    readonly emittedPlanSigs: Map<string, string>;
    readonly resolveTurn: (status: Core.DriverTurnResult["status"], error?: string) => void;
};

export function recordCodexTokenUsage(state: CodexNotifState, payload: unknown): void {
    const parsed = parseCodexTokenUsagePayload(payload);
    if (!parsed) return;
    if (parsed.modelContextWindow && parsed.modelContextWindow !== state.emittedContextWindow) {
        state.emittedContextWindow = parsed.modelContextWindow;
        state.context.emit({
            type: "driver_metadata_discovered",
            contextWindow: parsed.modelContextWindow,
        });
    }
    const delta = parsed.total
        ? computeTokenUsageDelta(state.baselineTotalUsage, parsed.total, parsed.last)
        : parsed.last;
    if (parsed.total) state.baselineTotalUsage = parsed.total;
    if (delta) {
        const b = state.tokenUsage;
        const cached =
            b?.cachedTokens !== undefined || delta.cachedTokens !== undefined
                ? (b?.cachedTokens ?? 0) + (delta.cachedTokens ?? 0)
                : undefined;
        state.tokenUsage = b
            ? {
                  inputTokens: b.inputTokens + delta.inputTokens,
                  outputTokens: b.outputTokens + delta.outputTokens,
                  ...Core.compactObj({ cachedTokens: cached }),
              }
            : { ...delta };
    }
    const latest =
        parsed.last ??
        (delta && (delta.inputTokens > 0 || delta.outputTokens > 0) ? delta : undefined);
    if (latest) {
        const promptCacheExpiresAt = computeCodexCacheExpiry(
            latest,
            state.context.refreshPromptCacheTtlOnRead,
        );
        if (promptCacheExpiresAt && state.tokenUsage)
            state.tokenUsage = { ...state.tokenUsage, promptCacheExpiresAt };
        emitUsage(state.context.emit, latest, promptCacheExpiresAt);
    }
}

export function handleCodexNotification(
    state: CodexNotifState,
    method: string,
    params: unknown,
): void {
    const payload = Core.isRecord(params) ? params : {};
    const { context } = state;
    const emitPlan = (raw: unknown) => {
        const steps = Core.parsePlanStepsFromPayload(raw);
        if (steps !== undefined) context.emit({ type: "plan_updated", steps });
    };
    const emitAssistant = (itemId: string, delta: string) => {
        state.streamedItems.add(itemId);
        state.assistantText += delta;
        context.emit({ type: "assistant_delta", itemId, delta });
    };

    if (method === "turn/started") {
        state.activeCodexTurnId ??= extractNestedId(payload, "turn", "turnId");
    } else if (
        /^item\/(?:agentMessage\/delta|reasoning\/(?:summaryTextDelta|textDelta))$/u.test(method)
    ) {
        const delta = Core.asString(payload.delta) ?? Core.asString(payload.text);
        if (!delta) return;
        const isMsg = method === "item/agentMessage/delta";
        const itemId =
            Core.asString(payload.itemId) ??
            Core.asString(payload.id) ??
            `${context.turnId}:${isMsg ? "assistant" : "thinking"}`;
        if (isMsg) emitAssistant(itemId, delta);
        else context.emit({ type: "thinking_delta", itemId, delta });
    } else if (TOOL_PROGRESS_RE.test(method)) {
        const tgt =
            method.startsWith("codex/event/") && Core.isRecord(payload.msg) ? payload.msg : payload;
        const idKeys = ["itemId", "item_id", "callId", "call_id"];
        const callId = Core.pickString(tgt, ...idKeys) ?? Core.pickString(payload, ...idKeys);
        const rawChunk = ["delta", "chunk", "output", "text", "message"]
            .map((k) => Core.asString(tgt[k]))
            .find(Boolean);
        const bytes =
            !rawChunk && Array.isArray(tgt.chunk) && tgt.chunk.every((b) => typeof b === "number")
                ? tgt.chunk
                : undefined;
        const chunk =
            rawChunk ?? (bytes ? Buffer.from(bytes).toString("utf8") || undefined : undefined);
        if (callId && chunk) context.emit({ type: "tool_progress", callId, chunk });
    } else if (PLAN_NOTIFY_RE.test(method)) {
        emitPlan(payload);
    } else if (method === "item/started" || method === "item/completed") {
        const item = asRec(payload.item);
        if (!item) return;
        if (isTodoList(item)) return emitPlan(item);
        if (item.type === "userMessage" || item.type === "user_message") {
            const seenKey = Core.asString(item.id) ? `user:${Core.asString(item.id)}` : undefined;
            if ((seenKey && state.streamedItems.has(seenKey)) || !state.pendingSteers.length)
                return;
            if (seenKey) state.streamedItems.add(seenKey);
            const parts = Array.isArray(item.content)
                ? item.content.map((c) => Core.asString(asRec(c)?.text) ?? "").join("")
                : "";
            const txt = (Core.asString(item.text) ?? parts).trim();
            const idx = txt ? state.pendingSteers.indexOf(txt) : -1;
            if (idx >= 0 || !txt || txt !== context.inputText.trim())
                state.pendingSteers.splice(idx >= 0 ? idx : 0, 1);
            return;
        }
        const isDone = method === "item/completed";
        if (isDone && (item.type === "agentMessage" || item.type === "agent_message")) {
            const itemId = Core.asString(item.id) ?? `${context.turnId}:assistant`;
            const text = Core.asString(item.text);
            if (text && !state.streamedItems.has(itemId)) emitAssistant(itemId, text);
            return;
        }
        const toolInfo = extractToolInfoFromItem(item, state.mcpBridge);
        if (!toolInfo) return;
        const { callId } = toolInfo;
        if (!state.startedTools.has(callId)) {
            state.startedTools.add(callId);
            if (!isDone) state.toolStartTimes.set(callId, Date.now());
            context.emit({ type: "tool_start", ...toolInfo });
        }
        const planSteps = Core.parsePlanStepsFromToolInput(toolInfo.toolName, toolInfo.input);
        if (planSteps !== undefined) {
            const sig = JSON.stringify(planSteps);
            if (state.emittedPlanSigs.get(callId) !== sig) {
                state.emittedPlanSigs.set(callId, sig);
                context.emit({ type: "plan_updated", steps: planSteps });
            }
        }
        if (isDone) {
            state.emittedPlanSigs.delete(callId);
            const startedAt = state.toolStartTimes.get(callId);
            state.toolStartTimes.delete(callId);
            const out = extractItemOutput(item);
            const durationMs =
                out.durationMs ??
                (startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined);
            context.emit({ type: "tool_end", callId, ...Core.compactObj({ ...out, durationMs }) });
        }
    } else if (method === "account/rateLimits/updated") {
        const limits = parseCodexRateLimits(payload, "passive_stream");
        if (!limits) return;
        context.emit({ type: "rate_limit_update", limits });
        state.lastRateLimitResetAt =
            limits.windows.find((w) => w.resetsAt)?.resetsAt ?? state.lastRateLimitResetAt;
        const hit = limits.windows.find(
            (w) => w.resetsAt && (w.usedPercent >= 100 || w.remainingPercent <= 0),
        );
        if (hit?.resetsAt) state.rateLimitResetAt = hit.resetsAt;
    } else if (method === "thread/name/updated" || method === "thread/title/updated") {
        const title =
            Core.pickString(payload, "threadName", "thread_name", "name", "title") ??
            Core.pickString(payload.thread, "threadName", "thread_name", "name", "title");
        if (title) context.emit({ type: "thread_title_updated", title });
    } else if (method === "thread/tokenUsage/updated" || method === "turn/tokenUsage") {
        recordCodexTokenUsage(state, payload);
    } else if (method === "turn/completed") {
        const turnObj = asRec(payload.turn) ?? payload;
        recordCodexTokenUsage(state, parseCodexTokenUsagePayload(turnObj) ? turnObj : payload);
        const status = Core.asString(turnObj.status) ?? "completed";
        if (status === "interrupted" || status === "cancelled" || state.aborted) {
            state.resolveTurn("aborted");
        } else if (status === "failed") {
            const errRec = asRec(turnObj.error);
            const msg =
                (errRec ? Core.asString(errRec.message) : Core.asString(turnObj.error)) ??
                "Codex turn failed";
            const raw = errRec?.resetsAt ?? errRec?.resets_at;
            if (
                raw !== undefined ||
                RATE_LIMIT_ERR_RE.test(msg) ||
                /usageLimit|rateLimit/iu.test(String(errRec?.codexErrorInfo ?? ""))
            ) {
                const n = typeof raw === "number" && raw > 0 ? raw : 0;
                state.rateLimitResetAt =
                    Core.asOptionalString(raw) ??
                    (n ? new Date(n < 1e12 ? n * 1000 : n).toISOString() : undefined) ??
                    ISO_TS_RE.exec(msg)?.[0] ??
                    state.lastRateLimitResetAt;
            }
            state.resolveTurn("failed", msg);
        } else state.resolveTurn("completed");
    }
}

export function applyExecJsonLine(
    line: string,
    context: Core.DriverTurnContext,
    st: {
        externalSessionId?: string;
        assistantText: string;
        tokenUsage?: C.TokenUsage;
        turnError?: string;
    },
): void {
    let parsed: unknown;
    try {
        parsed = line.trim() ? JSON.parse(line) : undefined;
    } catch {
        return;
    }
    if (!Core.isRecord(parsed)) return;
    const type = Core.asString(parsed.type);
    if (type === "thread.started") {
        const tid = Core.asString(parsed.thread_id);
        if (tid)
            context.emit({
                type: "external_session",
                externalSessionId: (st.externalSessionId = tid),
            });
    } else if (
        /^item\.(?:started|updated|completed)$/u.test(type ?? "") &&
        Core.isRecord(parsed.item)
    ) {
        const item = parsed.item;
        if (isTodoList(item)) {
            const steps = Core.parsePlanStepsFromPayload(item);
            if (steps !== undefined) context.emit({ type: "plan_updated", steps });
        } else if (type === "item.completed") {
            const text = Core.asString(item.text);
            const isMsg = item.type === "agent_message" || item.type === "agentMessage";
            if (text && (isMsg || item.type === "reasoning")) {
                if (isMsg) st.assistantText += text;
                context.emit({
                    type: isMsg ? "assistant_delta" : "thinking_delta",
                    itemId:
                        Core.asString(item.id) ??
                        `${context.turnId}:${isMsg ? "assistant" : "thinking"}`,
                    delta: text,
                });
            }
        }
    } else if (type === "turn.completed") {
        const u = parseCodexTokenUsagePayload(parsed);
        const usage = u?.last ?? u?.total;
        if (usage) {
            const promptCacheExpiresAt = computeCodexCacheExpiry(
                usage,
                context.refreshPromptCacheTtlOnRead,
            );
            st.tokenUsage = { ...usage, ...Core.compactObj({ promptCacheExpiresAt }) };
            emitUsage(context.emit, usage, promptCacheExpiresAt);
        }
    } else if (type === "turn.failed" || type === "error") {
        const e = parsed.error;
        st.turnError = Core.isRecord(e)
            ? (Core.asString(e.message) ?? "Codex exec failed")
            : (Core.asString(parsed.message) ?? "Codex exec failed");
    }
}
