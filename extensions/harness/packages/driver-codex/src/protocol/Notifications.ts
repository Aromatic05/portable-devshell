import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import { extractNestedId } from "../process/WarmHandle.js";
import {
    computeTokenUsageDelta,
    emitUsage,
    extractItemOutput,
    extractToolInfoFromItem,
    isTodoList,
    parseCodexRateLimits,
    parseCodexTokenUsagePayload,
} from "./ItemParsers.js";
const { asOptionalString, asRecord, asString, compactObj, isRecord, pickString } = Core;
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
export function recordCodexTokenUsage(st: CodexNotifState, payload: unknown): void {
    const parsed = parseCodexTokenUsagePayload(payload);
    if (!parsed) return;
    if (parsed.modelContextWindow && parsed.modelContextWindow !== st.emittedContextWindow) {
        st.emittedContextWindow = parsed.modelContextWindow;
        st.context.emit({
            type: "driver_metadata_discovered",
            contextWindow: parsed.modelContextWindow,
        });
    }
    const delta = parsed.total
        ? computeTokenUsageDelta(st.baselineTotalUsage, parsed.total, parsed.last)
        : parsed.last;
    if (parsed.total) st.baselineTotalUsage = parsed.total;
    if (delta) {
        const b = st.tokenUsage;
        const cached =
            b?.cachedTokens !== undefined || delta.cachedTokens !== undefined
                ? (b?.cachedTokens ?? 0) + (delta.cachedTokens ?? 0)
                : undefined;
        st.tokenUsage = b
            ? {
                  inputTokens: b.inputTokens + delta.inputTokens,
                  outputTokens: b.outputTokens + delta.outputTokens,
                  ...compactObj({ cachedTokens: cached }),
              }
            : { ...delta };
    }
    const latest =
        parsed.last ??
        (delta && (delta.inputTokens > 0 || delta.outputTokens > 0) ? delta : undefined);
    if (latest) {
        const exp = Core.computePromptCacheExpiry(
            latest,
            Core.DEFAULT_PROMPT_CACHE_TTL_MS,
            st.context.refreshPromptCacheTtlOnRead,
            true,
        );
        if (exp && st.tokenUsage) st.tokenUsage = { ...st.tokenUsage, promptCacheExpiresAt: exp };
        emitUsage(st.context.emit, latest, exp);
    }
}
export function handleCodexNotification(
    st: CodexNotifState,
    method: string,
    params: unknown,
): void {
    const p = isRecord(params) ? params : {};
    const { context: ctx } = st;
    const emitPlan = (raw: unknown) => {
        const steps = Core.parsePlanStepsFromPayload(raw);
        if (steps !== undefined) ctx.emit({ type: "plan_updated", steps });
    };
    const emitAsst = (itemId: string, delta: string) => {
        st.streamedItems.add(itemId);
        st.assistantText += delta;
        ctx.emit({ type: "assistant_delta", itemId, delta });
    };
    if (method === "turn/started") {
        st.activeCodexTurnId ??= extractNestedId(p, "turn", "turnId");
    } else if (
        /^item\/(?:agentMessage\/delta|reasoning\/(?:summaryTextDelta|textDelta))$/u.test(method)
    ) {
        const delta = asString(p.delta) ?? asString(p.text);
        if (!delta) return;
        const isMsg = method === "item/agentMessage/delta";
        const itemId =
            asString(p.itemId) ??
            asString(p.id) ??
            `${ctx.turnId}:${isMsg ? "assistant" : "thinking"}`;
        if (isMsg) emitAsst(itemId, delta);
        else ctx.emit({ type: "thinking_delta", itemId, delta });
    } else if (TOOL_PROGRESS_RE.test(method)) {
        const tgt = method.startsWith("codex/event/") && isRecord(p.msg) ? p.msg : p;
        const idKeys = ["itemId", "item_id", "callId", "call_id"];
        const callId = pickString(tgt, ...idKeys) ?? pickString(p, ...idKeys);
        const rawChunk = ["delta", "chunk", "output", "text", "message"]
            .map((k) => asString(tgt[k]))
            .find(Boolean);
        const bytes =
            !rawChunk && Array.isArray(tgt.chunk) && tgt.chunk.every((b) => typeof b === "number")
                ? tgt.chunk
                : undefined;
        const chunk =
            rawChunk ?? (bytes ? Buffer.from(bytes).toString("utf8") || undefined : undefined);
        if (callId && chunk) ctx.emit({ type: "tool_progress", callId, chunk });
    } else if (PLAN_NOTIFY_RE.test(method)) {
        emitPlan(p);
    } else if (method === "item/started" || method === "item/completed") {
        const item = asRecord(p.item);
        if (!item) return;
        if (isTodoList(item)) return emitPlan(item);
        if (item.type === "userMessage" || item.type === "user_message") {
            const key = asString(item.id) ? `user:${asString(item.id)}` : undefined;
            if ((key && st.streamedItems.has(key)) || !st.pendingSteers.length) return;
            if (key) st.streamedItems.add(key);
            const parts = Array.isArray(item.content)
                ? item.content.map((c) => asString(asRecord(c)?.text) ?? "").join("")
                : "";
            const txt = (asString(item.text) ?? parts).trim();
            const idx = txt ? st.pendingSteers.indexOf(txt) : -1;
            if (idx >= 0 || !txt || txt !== ctx.inputText.trim())
                st.pendingSteers.splice(idx >= 0 ? idx : 0, 1);
            return;
        }
        const isDone = method === "item/completed";
        if (isDone && (item.type === "agentMessage" || item.type === "agent_message")) {
            const itemId = asString(item.id) ?? `${ctx.turnId}:assistant`;
            const text = asString(item.text);
            if (text && !st.streamedItems.has(itemId)) emitAsst(itemId, text);
            return;
        }
        const info = extractToolInfoFromItem(item, st.mcpBridge);
        if (!info) return;
        const { callId } = info;
        if (!st.startedTools.has(callId)) {
            st.startedTools.add(callId);
            if (!isDone) st.toolStartTimes.set(callId, Date.now());
            ctx.emit({ type: "tool_start", ...info });
        }
        const steps = Core.parsePlanStepsFromToolInput(info.toolName, info.input);
        if (steps !== undefined) {
            const sig = JSON.stringify(steps);
            if (st.emittedPlanSigs.get(callId) !== sig) {
                st.emittedPlanSigs.set(callId, sig);
                ctx.emit({ type: "plan_updated", steps });
            }
        }
        if (isDone) {
            st.emittedPlanSigs.delete(callId);
            const t0 = st.toolStartTimes.get(callId);
            st.toolStartTimes.delete(callId);
            const out = extractItemOutput(item);
            const durationMs =
                out.durationMs ?? (t0 !== undefined ? Math.max(0, Date.now() - t0) : undefined);
            ctx.emit({ type: "tool_end", callId, ...compactObj({ ...out, durationMs }) });
        }
    } else if (method === "account/rateLimits/updated") {
        const limits = parseCodexRateLimits(p, "passive_stream");
        if (!limits) return;
        ctx.emit({ type: "rate_limit_update", limits });
        st.lastRateLimitResetAt =
            limits.windows.find((w) => w.resetsAt)?.resetsAt ?? st.lastRateLimitResetAt;
        const hit = limits.windows.find(
            (w) => w.resetsAt && (w.usedPercent >= 100 || w.remainingPercent <= 0),
        );
        if (hit?.resetsAt) st.rateLimitResetAt = hit.resetsAt;
    } else if (method === "thread/name/updated" || method === "thread/title/updated") {
        const keys = ["threadName", "thread_name", "name", "title"];
        const title = pickString(p, ...keys) ?? pickString(p.thread, ...keys);
        if (title) ctx.emit({ type: "thread_title_updated", title });
    } else if (method === "thread/tokenUsage/updated" || method === "turn/tokenUsage") {
        recordCodexTokenUsage(st, p);
    } else if (method === "turn/completed") {
        const t = asRecord(p.turn) ?? p;
        recordCodexTokenUsage(st, parseCodexTokenUsagePayload(t) ? t : p);
        const status = asString(t.status) ?? "completed";
        if (status === "interrupted" || status === "cancelled" || st.aborted)
            st.resolveTurn("aborted");
        else if (status === "failed") {
            const errRec = asRecord(t.error);
            const msg =
                (errRec ? asString(errRec.message) : asString(t.error)) ?? "Codex turn failed";
            const raw = errRec?.resetsAt ?? errRec?.resets_at;
            if (
                raw !== undefined ||
                RATE_LIMIT_ERR_RE.test(msg) ||
                /usageLimit|rateLimit/iu.test(String(errRec?.codexErrorInfo ?? ""))
            ) {
                const n = typeof raw === "number" && raw > 0 ? raw : 0;
                st.rateLimitResetAt =
                    asOptionalString(raw) ??
                    (n ? new Date(n < 1e12 ? n * 1000 : n).toISOString() : undefined) ??
                    ISO_TS_RE.exec(msg)?.[0] ??
                    st.lastRateLimitResetAt;
            }
            st.resolveTurn("failed", msg);
        } else st.resolveTurn("completed");
    }
}
const execToolState = new WeakMap<
    object,
    {
        readonly startedTools: Set<string>;
        readonly toolStartTimes: Map<string, number>;
        readonly emittedPlanSigs: Map<string, string>;
    }
>();
function getExecToolState(st: object) {
    let entry = execToolState.get(st);
    if (!entry) {
        entry = {
            startedTools: new Set(),
            toolStartTimes: new Map(),
            emittedPlanSigs: new Map(),
        };
        execToolState.set(st, entry);
    }
    return entry;
}
export function applyExecJsonLine(
    line: string,
    ctx: Core.DriverTurnContext,
    st: {
        externalSessionId?: string;
        assistantText: string;
        tokenUsage?: C.TokenUsage;
        turnError?: string;
        mcpBridge?: Core.DriverMcpInjection;
    },
): void {
    let parsed: unknown;
    try {
        parsed = line.trim() ? JSON.parse(line) : undefined;
    } catch {
        return;
    }
    if (!isRecord(parsed)) return;
    const type = asString(parsed.type);
    if (type === "thread.started") {
        const tid = asString(parsed.thread_id);
        if (tid)
            ctx.emit({ type: "external_session", externalSessionId: (st.externalSessionId = tid) });
    } else if (/^item\.(?:started|updated|completed)$/u.test(type ?? "") && isRecord(parsed.item)) {
        const item = parsed.item;
        if (isTodoList(item)) {
            const steps = Core.parsePlanStepsFromPayload(item);
            if (steps !== undefined) ctx.emit({ type: "plan_updated", steps });
            return;
        }
        const isDone = type === "item.completed";
        const isMsg = item.type === "agent_message" || item.type === "agentMessage";
        if (isMsg || item.type === "reasoning") {
            if (isDone) {
                const text = asString(item.text);
                if (text) {
                    if (isMsg) st.assistantText += text;
                    ctx.emit({
                        type: isMsg ? "assistant_delta" : "thinking_delta",
                        itemId:
                            asString(item.id) ??
                            `${ctx.turnId}:${isMsg ? "assistant" : "thinking"}`,
                        delta: text,
                    });
                }
            }
            return;
        }
        const info = extractToolInfoFromItem(item, st.mcpBridge);
        if (!info) return;
        const ts = getExecToolState(st);
        const { callId } = info;
        if (!ts.startedTools.has(callId)) {
            ts.startedTools.add(callId);
            if (!isDone) ts.toolStartTimes.set(callId, Date.now());
            ctx.emit({ type: "tool_start", ...info });
        }
        const steps = Core.parsePlanStepsFromToolInput(info.toolName, info.input);
        if (steps !== undefined) {
            const sig = JSON.stringify(steps);
            if (ts.emittedPlanSigs.get(callId) !== sig) {
                ts.emittedPlanSigs.set(callId, sig);
                ctx.emit({ type: "plan_updated", steps });
            }
        }
        if (isDone) {
            ts.emittedPlanSigs.delete(callId);
            const t0 = ts.toolStartTimes.get(callId);
            ts.toolStartTimes.delete(callId);
            const out = extractItemOutput(item);
            const durationMs =
                out.durationMs ?? (t0 !== undefined ? Math.max(0, Date.now() - t0) : undefined);
            ctx.emit({ type: "tool_end", callId, ...compactObj({ ...out, durationMs }) });
        }
    } else if (type === "turn.completed") {
        const u = parseCodexTokenUsagePayload(parsed);
        const usage = u?.last ?? u?.total;
        if (usage) {
            const exp = Core.computePromptCacheExpiry(
                usage,
                Core.DEFAULT_PROMPT_CACHE_TTL_MS,
                ctx.refreshPromptCacheTtlOnRead,
                true,
            );
            st.tokenUsage = { ...usage, ...compactObj({ promptCacheExpiresAt: exp }) };
            emitUsage(ctx.emit, usage, exp);
        }
    } else if (type === "turn.failed" || type === "error") {
        const e = parsed.error;
        st.turnError = isRecord(e)
            ? (asString(e.message) ?? "Codex exec failed")
            : (asString(parsed.message) ?? "Codex exec failed");
    }
}
