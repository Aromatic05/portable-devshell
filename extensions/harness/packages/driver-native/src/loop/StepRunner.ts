import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import * as E from "../ModelErrors.js";
import type {
    CompiledMessage,
    CompiledReasoningBlock,
    ModelChannel,
    ModelStreamChunk,
} from "../channel/Types.js";
import {
    serializeReplayMetadata,
    type AssistantStepReplayMetadata,
} from "../context/ContextCompiler.js";
import { ASK_USER_TOOL_NAME, runAskUser } from "./AskUserTool.js";
import { validateAndCoerceToolArgs } from "./SchemaValidator.js";
import { stripStrictNullOptionals } from "./StrictSchema.js";
const PARALLEL_SAFE_LIST =
    "tool_search ds_file_read ds_file_glob ds_file_grep ds_task_inspect ds_environ_info ds_instance_list agent_inspect".split(
        " ",
    );
export const READ_ONLY_TOOL_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
    memory: new Set(["search", "get"]),
    board: new Set(["read"]),
    trigger_manage: new Set(["list"]),
    channel: new Set(["list"]),
};
export const PARALLEL_SAFE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(PARALLEL_SAFE_LIST);
export const PLAN_MODE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
    ...PARALLEL_SAFE_LIST,
    "agent_poll",
    ASK_USER_TOOL_NAME,
]);
export const WORKSPACE_AUTO_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
    ...PLAN_MODE_READ_ONLY_TOOLS,
    "ds_file_edit",
]);
const REFRESH_TRIGGERS = new Set(["agent_spawn", "agent_manage"]);
const DOOM_EXEMPT = new Set(["agent_poll", "ds_task_input"]);
const SKIPPED_DUE_TO_STEER = "Skipped because the user sent a new steering message.";
const MAX_DOOM_GUARD_TRIGGERS = 3;
export type PendingCall = Omit<Extract<ModelStreamChunk, { type: "tool_call" }>, "type">;
interface ToolOutcome {
    call: PendingCall;
    source: C.ToolCallStepItem["source"];
    output?: string;
    errorText?: string;
    status: C.ToolCallStepItem["status"];
    durationMs: number;
    aborted?: boolean;
}
export interface StepRunnerOptions {
    maxRetries?: number;
    retryBaseDelayMs?: number;
    requireApprovalForTools?: readonly string[] | ((tool: Core.DriverToolDescriptor) => boolean);
}
export interface TurnState {
    opts: StepRunnerOptions;
    ctx: Core.DriverTurnContext;
    channel: ModelChannel;
    isAnthropic: boolean;
    steerQueue: string[];
    signal: AbortSignal;
    model: string;
    profile: C.ApprovalProfile;
    effort?: C.ReasoningEffort;
    history: C.StepItem[];
    nextSeq: number;
    tools: readonly Core.DriverToolDescriptor[];
    toolMap: Map<string, Core.DriverToolDescriptor>;
    meta: Map<string, AssistantStepReplayMetadata>;
    usage: {
        has: boolean;
        inTok: number;
        totalInTok: number;
        cached?: number;
        cacheCreate?: number;
        cacheExp?: string;
        outTok: number;
    };
    doom: {
        callSig: string;
        calls: number;
        errSig: string;
        errs: number;
        recentSigs: string[];
        guardTriggers: number;
    };
}
export const emitWarn = (ctx: Core.DriverTurnContext, text: string) =>
    ctx.emit({ type: "notice", level: "warning", text });
export const snapUsage = (u: TurnState["usage"]): C.TokenUsage | undefined =>
    u.has
        ? {
              inputTokens: u.inTok,
              outputTokens: u.outTok,
              totalTokens: u.totalInTok + u.outTok,
              ...Core.compactObj({
                  cachedTokens: u.cached,
                  cacheCreationTokens: u.cacheCreate,
                  promptCacheExpiresAt: u.cacheExp,
              }),
          }
        : undefined;
export const addStep = (t: TurnState, item: Record<string, unknown>) =>
    t.history.push({
        threadId: t.ctx.thread.id,
        turnId: t.ctx.turnId,
        seq: t.nextSeq++,
        createdAt: new Date().toISOString(),
        ...item,
    } as C.StepItem);
const proxiedName = (name: string, input?: C.JsonValue) =>
    name === "tool_call" && Core.isRecord(input) ? Core.asOptionalString(input.name) : undefined;
const unwrapToolCall = (
    name: string,
    input?: C.JsonValue,
): { readonly name: string; readonly input?: C.JsonValue } | undefined => {
    if (name !== "tool_call") return { name, input };
    if (!Core.isRecord(input)) return undefined;
    const inner = Core.asOptionalString(input.name);
    if (!inner || inner === "tool_call") return undefined;
    return { name: inner, input: input.arguments as C.JsonValue | undefined };
};
const inToolSet = (allowed: ReadonlySet<string>, name: string, input?: C.JsonValue): boolean => {
    const resolved = unwrapToolCall(name, input);
    if (!resolved) return false;
    const roActions = READ_ONLY_TOOL_ACTIONS[resolved.name];
    if (roActions) {
        const action = Core.isRecord(resolved.input)
            ? Core.asOptionalString(resolved.input.action)
            : undefined;
        return action !== undefined && roActions.has(action);
    }
    return allowed.has(resolved.name);
};
function stableJson(v: C.JsonValue): string {
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
    return `{${Object.keys(v)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`)
        .join(",")}}`;
}
function updateDoomLoop(
    s: TurnState["doom"],
    o: ToolOutcome,
): { readonly message: string; readonly fatal: boolean } | undefined {
    const eff = proxiedName(o.call.name, o.call.arguments) ?? o.call.name;
    let triggerMsg: string | undefined;
    if (DOOM_EXEMPT.has(eff)) {
        [s.callSig, s.calls] = ["", 0];
        s.recentSigs.length = 0;
    } else {
        const sig = `${o.call.name}:${stableJson(o.call.arguments)}`;
        [s.calls, s.callSig] = [sig === s.callSig ? s.calls + 1 : 1, sig];
        s.recentSigs.push(sig);
        if (s.recentSigs.length > 4) s.recentSigs.shift();
    }
    if (o.errorText && o.status === "failed") {
        const sig = `${o.call.name}:${o.errorText.slice(0, 200)}`;
        [s.errs, s.errSig] = [sig === s.errSig ? s.errs + 1 : 1, sig];
    } else [s.errSig, s.errs] = ["", 0];
    if (s.calls >= 3) {
        const n = s.calls;
        s.calls = 0;
        s.recentSigs.length = 0;
        triggerMsg = `You repeated the exact same tool call "${o.call.name}" ${n} times in a row. Stop repeating it; analyze why it is not progressing, try a different approach, or explain the blocker to the user.`;
    } else if (
        s.recentSigs.length === 4 &&
        s.recentSigs[0] === s.recentSigs[2] &&
        s.recentSigs[1] === s.recentSigs[3] &&
        s.recentSigs[0] !== s.recentSigs[1]
    ) {
        const toolA = s.recentSigs[0]!.slice(0, s.recentSigs[0]!.indexOf(":"));
        const toolB = s.recentSigs[1]!.slice(0, s.recentSigs[1]!.indexOf(":"));
        s.calls = 0;
        s.recentSigs.length = 0;
        triggerMsg = `You are oscillating between the same two tool calls in a loop (${toolA} <-> ${toolB}). Stop repeating this cycle; analyze why it is not progressing, try a different approach, or explain the blocker to the user.`;
    } else if (s.errs >= 3) {
        const n = s.errs;
        s.errs = 0;
        triggerMsg = `Tool "${o.call.name}" failed with the same error ${n} consecutive times. Stop retrying the identical action; inspect the root cause, adjust your inputs/strategy, or report the blocker.`;
    }
    if (!triggerMsg) return undefined;
    s.guardTriggers += 1;
    if (s.guardTriggers >= MAX_DOOM_GUARD_TRIGGERS) {
        return {
            message: `Stopped turn after ${s.guardTriggers} repeated tool-loop guard triggers: ${triggerMsg}`,
            fatal: true,
        };
    }
    return {
        message:
            s.guardTriggers === MAX_DOOM_GUARD_TRIGGERS - 1
                ? `FINAL WARNING: ${triggerMsg}`
                : triggerMsg,
        fatal: false,
    };
}
function needsApproval(
    t: TurnState,
    name: string,
    desc: Core.DriverToolDescriptor | undefined,
    input?: C.JsonValue,
): boolean {
    if (t.profile === "full-auto") return false;
    const rule = t.opts.requireApprovalForTools;
    if (desc && rule) {
        const p = proxiedName(name, input);
        if (
            typeof rule === "function"
                ? rule(desc)
                : rule.includes(desc.name) || (p !== undefined && rule.includes(p))
        )
            return true;
    }
    if (t.profile === "plan" || (t.ctx.toolExecutor && (desc?.source ?? "bridge") === "bridge"))
        return false;
    return !inToolSet(
        t.profile === "workspace-auto" ? WORKSPACE_AUTO_ALLOWED_TOOLS : PLAN_MODE_READ_ONLY_TOOLS,
        name,
        input,
    );
}
export function upsertCurrentUserMessage(t: TurnState): void {
    const { turnId, inputText, attachments } = t.ctx;
    let idx = -1;
    for (let i = t.history.length - 1; i >= 0; i -= 1)
        if (t.history[i].kind === "user_message" && t.history[i].turnId === turnId) {
            idx = i;
            break;
        }
    const hasAtt = Boolean(attachments?.length);
    if (idx === -1) {
        if (inputText || hasAtt)
            addStep(t, {
                kind: "user_message",
                id: `${turnId}:user:0`,
                text: inputText,
                ...Core.compactObj({ attachments: hasAtt ? attachments : undefined }),
            });
        return;
    }
    const cur = t.history[idx];
    if (cur.kind !== "user_message") return;
    const patch = Core.compactObj({
        text: inputText && cur.text !== inputText ? inputText : undefined,
        attachments: hasAtt && !cur.attachments?.length ? attachments : undefined,
    });
    if (Object.keys(patch).length) t.history[idx] = { ...cur, ...patch };
}
export async function streamStep(
    t: TurnState,
    messages: readonly CompiledMessage[],
    step: number,
    canOverflow: boolean,
) {
    const { emit, turnId, thread } = t.ctx;
    const maxRetries = Math.max(0, t.opts.maxRetries ?? E.DEFAULT_MAX_RETRIES);
    let thinkRetry = 0;
    let asstRetry = 0;
    for (let attempt = 0; ; attempt += 1) {
        const out = {
            aborted: false,
            overflowError: false,
            thinkId:
                thinkRetry === 0
                    ? `${turnId}:thinking:${step}`
                    : `${turnId}:thinking:${step}:r${thinkRetry}`,
            asstId:
                asstRetry === 0
                    ? `${turnId}:assistant:${step}`
                    : `${turnId}:assistant:${step}:r${asstRetry}`,
            asstText: "",
            thinkText: "",
            thinkBlocks: [] as CompiledReasoningBlock[],
            incomplete: undefined as string | undefined,
            calls: [] as PendingCall[],
        };
        try {
            const req = {
                model: t.model,
                messages,
                tools: t.tools,
                ...Core.compactObj({ reasoningEffort: t.effort }),
                approvalProfile: t.profile,
                threadId: thread.id,
                signal: t.signal,
            };
            for await (const c of t.channel.stream(req)) {
                if (t.signal.aborted) return { ...out, aborted: true };
                if (c.type === "thinking_delta") {
                    out.thinkText += c.delta;
                    emit({ type: "thinking_delta", itemId: out.thinkId, delta: c.delta });
                } else if (c.type === "thinking_block") out.thinkBlocks.push(c.block);
                else if (c.type === "text_delta") {
                    out.asstText += c.delta;
                    emit({ type: "assistant_delta", itemId: out.asstId, delta: c.delta });
                } else if (c.type === "tool_call") {
                    const { type: _t, ...call } = c;
                    out.calls.push(call);
                } else if (c.type === "usage") {
                    const promptCacheTtlMs =
                        t.channel.promptCacheTtl === "5m"
                            ? 5 * 60_000
                            : t.channel.promptCacheTtl === "1h"
                              ? 60 * 60_000
                              : Core.DEFAULT_PROMPT_CACHE_TTL_MS;
                    const promptCacheExpiresAt = t.isAnthropic
                        ? Core.computePromptCacheExpiry(
                              c,
                              promptCacheTtlMs,
                              t.ctx.refreshPromptCacheTtlOnRead,
                          )
                        : undefined;
                    Object.assign(t.usage, {
                        has: true,
                        inTok: c.inputTokens,
                        totalInTok: t.usage.totalInTok + c.inputTokens,
                        cached: c.cachedTokens,
                        cacheCreate: c.cacheCreationTokens,
                        outTok: t.usage.outTok + c.outputTokens,
                        ...(promptCacheExpiresAt ? { cacheExp: promptCacheExpiresAt } : {}),
                    });
                    emit({
                        type: "token_usage",
                        inputTokens: c.inputTokens,
                        outputTokens: c.outputTokens,
                        ...Core.compactObj({
                            cachedTokens: c.cachedTokens,
                            cacheCreationTokens: c.cacheCreationTokens,
                            promptCacheExpiresAt,
                        }),
                    });
                } else if (c.type === "incomplete") out.incomplete = c.reason;
            }
            return out;
        } catch (err: unknown) {
            if (t.signal.aborted || E.isAbortError(err)) return { ...out, aborted: true };
            if (E.isContextOverflowError(err) && canOverflow)
                return { ...out, overflowError: true };
            const exhausted = err instanceof E.ModelProviderError && err.retriesExhausted === true;
            if (!exhausted && attempt < maxRetries && E.isRetryableModelError(err)) {
                if (out.thinkText.length > 0) thinkRetry += 1;
                if (out.asstText.length > 0) asstRetry += 1;
                if (out.thinkText.length > 0 || out.asstText.length > 0) {
                    emitWarn(t.ctx, "Stream interrupted mid-response; retrying step cleanly.");
                }
                await E.sleepWithAbort(
                    E.computeRetryDelayMs(err, attempt, {
                        baseDelayMs: t.opts.retryBaseDelayMs ?? E.DEFAULT_RETRY_BASE_DELAY_MS,
                    }),
                    t.signal,
                    "Native turn aborted",
                );
                continue;
            }
            throw err;
        }
    }
}
async function runTool(t: TurnState, call: PendingCall): Promise<ToolOutcome> {
    const desc = t.toolMap.get(call.name);
    const source = desc?.source ?? "bridge";
    const t0 = Date.now();
    const done = (
        status: C.ToolCallStepItem["status"],
        extra: { output?: string; errorText?: string; aborted?: boolean } = {},
    ): ToolOutcome => ({
        call,
        source,
        status,
        durationMs: Date.now() - t0,
        ...Core.compactObj(extra),
    });
    const aborted = () => done("cancelled", { errorText: "Aborted", aborted: true });
    if (call.parseError) {
        const raw = call.rawArguments ? ` (raw: ${call.rawArguments.slice(0, 200)})` : "";
        return done("failed", {
            errorText: `Malformed arguments for tool "${call.name}": ${call.parseError}${raw}. Please fix the JSON arguments and retry.`,
        });
    }
    if (t.profile === "plan" && !inToolSet(PLAN_MODE_READ_ONLY_TOOLS, call.name, call.arguments)) {
        const p = proxiedName(call.name, call.arguments);
        return done("failed", {
            errorText: p
                ? `Tool "${p}" (via "${call.name}") is blocked in plan mode (read-only)`
                : `Tool "${call.name}" is blocked in plan mode (read-only)`,
        });
    }
    if (desc?.inputSchema) {
        call.arguments = stripStrictNullOptionals(call.arguments, desc.inputSchema);
        const validated = validateAndCoerceToolArgs(desc.inputSchema, call.arguments);
        if (!validated.ok) {
            return done("failed", {
                errorText: `Invalid arguments for tool "${call.name}": ${validated.errors.join("; ")}. Fix the arguments and retry.`,
            });
        }
        call.arguments = validated.value;
    }
    if (needsApproval(t, call.name, desc, call.arguments)) {
        let allowed = false;
        try {
            allowed = Core.isApprovalAllowed(
                await t.ctx.requestApproval({
                    source: source === "builtin" ? "driver" : "bridge",
                    toolName: call.name,
                    summary: `Execute tool "${call.name}"`,
                    input: call.arguments,
                    signal: t.signal,
                }),
            );
        } catch (err: unknown) {
            if (t.signal.aborted || E.isAbortError(err)) return aborted();
        }
        if (t.signal.aborted) return aborted();
        if (!allowed) return done("failed", { errorText: `Tool "${call.name}" execution denied` });
    }
    if (call.name === ASK_USER_TOOL_NAME) {
        const res = await runAskUser(call.arguments, t.ctx, t.signal);
        return res.aborted ? aborted() : done(res.errorText ? "failed" : "completed", res);
    }
    if (!t.ctx.toolExecutor)
        return done("failed", { errorText: `No tool executor available for "${call.name}"` });
    try {
        const res = await t.ctx.toolExecutor.callTool(
            call.name,
            call.arguments,
            t.signal,
            (chunk) => {
                if (chunk && !t.signal.aborted)
                    t.ctx.emit({ type: "tool_progress", callId: call.id, chunk });
            },
        );
        if (t.signal.aborted) return aborted();
        return res.isError
            ? done("failed", { errorText: res.output || `Tool "${call.name}" failed` })
            : done("completed", { output: res.output });
    } catch (err: unknown) {
        return t.signal.aborted || E.isAbortError(err)
            ? aborted()
            : done("failed", { errorText: Core.formatErrorMessage(err) });
    }
}
export async function runStepTools(
    t: TurnState,
    calls: readonly PendingCall[],
    groupKey: string,
    stepThinkingBlocks?: readonly CompiledReasoningBlock[],
    stepReasoningContent?: string,
) {
    const { emit, turnId } = t.ctx;
    let shouldRefresh = false;
    let doomMsg: string | undefined;
    let doomFatal = false;
    const emitStart = (c: PendingCall): C.ToolCallStepItem["source"] => {
        const source = t.toolMap.get(c.name)?.source ?? "bridge";
        const p = proxiedName(c.name, c.arguments);
        emit({
            type: "tool_start",
            callId: c.id,
            toolName: p ? `tool_call -> ${p}` : c.name,
            source,
            input: c.arguments,
        });
        return source;
    };
    const record = (o: ToolOutcome) => {
        const payload = Core.compactObj({ output: o.output, error: o.errorText });
        emit({ type: "tool_end", callId: o.call.id, ...payload, durationMs: o.durationMs });
        const steps =
            o.status === "completed"
                ? Core.parsePlanStepsFromToolInput(o.call.name, o.call.arguments)
                : undefined;
        if (steps !== undefined) emit({ type: "plan_updated", steps });
        const id = `${turnId}:tool:${o.call.id}`;
        const callBlocks = stepThinkingBlocks?.filter(
            (b) =>
                !(
                    b.type === "thinking" &&
                    b.providerData?.provider === "google-gemini" &&
                    b.providerData?.kind === "functionCall" &&
                    b.providerData?.callId !== o.call.id
                ),
        );
        const meta: AssistantStepReplayMetadata = {
            groupKey,
            ...Core.compactObj({
                toolCallItemId: o.call.itemId,
                thinkingBlocks: callBlocks?.length ? callBlocks : undefined,
                reasoningContent: stepReasoningContent || undefined,
            }),
        };
        const replayMeta = serializeReplayMetadata(meta);
        addStep(t, {
            kind: "tool_call",
            id,
            callId: o.call.id,
            toolName: o.call.name,
            source: o.source,
            input: o.call.arguments,
            status: o.status,
            ...payload,
            durationMs: o.durationMs,
            ...Core.compactObj({ replayMeta }),
        });
        t.meta.set(id, meta);
    };
    const canParallel = (c: PendingCall) =>
        !c.parseError &&
        inToolSet(PARALLEL_SAFE_READ_ONLY_TOOLS, c.name, c.arguments) &&
        (t.profile !== "plan" || inToolSet(PLAN_MODE_READ_ONLY_TOOLS, c.name, c.arguments)) &&
        !needsApproval(t, c.name, t.toolMap.get(c.name), c.arguments);
    for (let idx = 0; idx < calls.length;) {
        if (t.signal.aborted) return { aborted: true, shouldRefresh, doomMsg, doomFatal };
        if (t.steerQueue.length) {
            calls.slice(idx).forEach((call) =>
                record({
                    call,
                    source: emitStart(call),
                    errorText: SKIPPED_DUE_TO_STEER,
                    status: "cancelled",
                    durationMs: 0,
                }),
            );
            break;
        }
        let end = idx + 1;
        if (canParallel(calls[idx])) while (end < calls.length && canParallel(calls[end])) end += 1;
        const batch = calls.slice(idx, end);
        batch.forEach(emitStart);
        const outcomes =
            batch.length > 1
                ? await Promise.all(batch.map((c) => runTool(t, c)))
                : [await runTool(t, batch[0])];
        for (const o of outcomes) {
            if (o.aborted) {
                emit({
                    type: "tool_end",
                    callId: o.call.id,
                    error: "Aborted",
                    durationMs: o.durationMs,
                });
                return { aborted: true, shouldRefresh, doomMsg, doomFatal };
            }
            record(o);
            if (o.status === "completed" && REFRESH_TRIGGERS.has(o.call.name)) shouldRefresh = true;
            const doom = updateDoomLoop(t.doom, o);
            if (doom) {
                doomMsg = doom.message;
                if (doom.fatal) doomFatal = true;
            }
        }
        if (doomFatal) break;
        idx = end;
    }
    return { aborted: false, shouldRefresh, doomMsg, doomFatal };
}
