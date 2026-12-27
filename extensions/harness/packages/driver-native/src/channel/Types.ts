import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

export interface CompiledThinkingBlock {
    readonly type: "thinking";
    readonly thinking: string;
    readonly signature?: string;
    readonly providerData?: C.JsonObject;
}
export interface CompiledRedactedThinkingBlock {
    readonly type: "redacted_thinking";
    readonly data: string;
}
export type CompiledReasoningBlock = CompiledThinkingBlock | CompiledRedactedThinkingBlock;

export interface CompiledToolCall {
    id: string;
    itemId?: string;
    name: string;
    arguments: C.JsonValue;
}
export interface CompiledTextPart {
    readonly type: "text";
    readonly text: string;
}
export interface CompiledImagePart {
    readonly type: "image";
    readonly mimeType: string;
    readonly dataUrl: string;
    readonly base64Data: string;
    readonly name?: string;
}
export type CompiledContentPart = CompiledTextPart | CompiledImagePart;

export interface CompiledMessage {
    role: "system" | "user" | "assistant" | "tool";
    content: string;
    contentParts?: readonly CompiledContentPart[];
    thinkingBlocks?: readonly CompiledReasoningBlock[];
    reasoningContent?: string;
    toolCallId?: string;
    isError?: boolean;
    toolCalls?: CompiledToolCall[];
}

export type ModelStreamChunk =
    | { type: "thinking_delta"; delta: string }
    | { type: "thinking_block"; block: CompiledReasoningBlock }
    | { type: "text_delta"; delta: string }
    | {
          type: "tool_call";
          id: string;
          itemId?: string;
          name: string;
          arguments: C.JsonValue;
          parseError?: string;
          rawArguments?: string;
      }
    | {
          type: "usage";
          inputTokens: number;
          outputTokens: number;
          cachedTokens?: number;
          cacheCreationTokens?: number;
      }
    | { type: "incomplete"; reason: string }
    | { type: "done" };

export interface ModelStreamRequest {
    model: string;
    messages: readonly CompiledMessage[];
    tools: readonly Core.DriverToolDescriptor[];
    reasoningEffort?: C.ReasoningEffort;
    approvalProfile?: C.ApprovalProfile;
    threadId?: string;
    maxTokens?: number;
    promptCacheTtl?: "5m" | "1h";
    signal: AbortSignal;
}

export interface ModelChannel {
    stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk>;
}

export type FetchLike = typeof fetch;

export interface HttpChannelConfig {
    baseUrl?: string;
    apiKey?: string;
    headers?: Record<string, string>;
    fetchImpl?: FetchLike;
    maxRetries?: number;
    retryBaseDelayMs?: number;
    maxRetryDelayMs?: number;
    idleTimeoutMs?: number;
}

export const ABORT_MSG = "Model stream aborted";
export const DONE_CHUNK: ModelStreamChunk = { type: "done" };

export const asObj = (v: unknown) => (Core.isRecord(v) ? v : undefined);
export const posNum = (n?: number) => (n && n > 0 ? n : undefined);
export const txtChunk = (delta: string): ModelStreamChunk => ({ type: "text_delta", delta });
export const thkChunk = (delta: string): ModelStreamChunk => ({ type: "thinking_delta", delta });
export const blkChunk = (block: CompiledReasoningBlock): ModelStreamChunk => ({
    type: "thinking_block",
    block,
});
export const incChunk = (reason: string): ModelStreamChunk => ({ type: "incomplete", reason });
export const makeHeaders = (cfg: HttpChannelConfig, extra: Record<string, string>) => ({
    "content-type": "application/json",
    ...extra,
    ...cfg.headers,
});
export const usageChunk = (
    inputTokens: number,
    outputTokens: number,
    cachedTokens?: number,
    cacheCreationTokens?: number,
): ModelStreamChunk => ({
    type: "usage",
    inputTokens,
    outputTokens,
    ...Core.compactObj({ cachedTokens, cacheCreationTokens }),
});
export const mapParts = (
    parts: readonly CompiledContentPart[],
    onImg: (p: CompiledImagePart) => C.JsonObject,
    onTxt: (t: string) => C.JsonObject,
): C.JsonObject[] => parts.map((p) => (p.type === "image" ? onImg(p) : onTxt(p.text)));

export function streamErrMsg(
    p: Record<string, unknown>,
    fallback: string,
    withType = false,
): string {
    const err = asObj(p.error) ?? asObj(asObj(p.response)?.error);
    const msg = Core.asString(err?.message) ?? Core.asString(p.message) ?? fallback;
    const t = withType ? Core.asString(err?.type) : undefined;
    return t ? `${t}: ${msg}` : msg;
}

export function makeToolCallChunk(
    id: string,
    name: string,
    rawArgs: string,
    opts?: { itemId?: string; parseError?: string; fallbackInput?: C.JsonValue },
): Extract<ModelStreamChunk, { type: "tool_call" }> {
    const base = {
        type: "tool_call" as const,
        id,
        ...(opts?.itemId?.startsWith("fc_") ? { itemId: opts.itemId } : {}),
        name,
    };
    if (opts?.parseError)
        return { ...base, arguments: {}, parseError: opts.parseError, rawArguments: rawArgs };
    const trimmed = rawArgs.trim();
    if (!trimmed) return { ...base, arguments: opts?.fallbackInput ?? {} };
    try {
        return { ...base, arguments: Core.toJsonValue(JSON.parse(trimmed)) };
    } catch (err: unknown) {
        return {
            ...base,
            arguments: {},
            parseError: `Invalid JSON arguments: ${Core.formatErrorMessage(err)}`,
            rawArguments: trimmed,
        };
    }
}

export function buildEndpoint(baseUrl: string, kind: "responses" | "chat" | "anthropic"): string {
    const clean = baseUrl.replace(/\/+$/u, "");
    if (kind === "responses") return clean.endsWith("/responses") ? clean : `${clean}/responses`;
    if (kind === "chat")
        return clean.endsWith("/chat/completions")
            ? clean
            : `${clean.replace(/\/responses$/u, "")}/chat/completions`;
    return clean.endsWith("/messages")
        ? clean
        : clean.endsWith("/v1")
          ? `${clean}/messages`
          : `${clean}/v1/messages`;
}
