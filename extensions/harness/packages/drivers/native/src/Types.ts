import {
    compactObject,
    type DriverInstanceConfig,
    type JsonObject,
    type JsonValue,
    type ReasoningEffort,
} from "@portable-devshell/harness-contracts";
import { toJsonValue, type DriverToolDescriptor } from "@portable-devshell/harness-driver-core";

export type NativeProtocol = "openai-responses" | "openai-chat" | "anthropic" | "google-gemini";

export type FetchLike = typeof fetch;

export interface NativeThinkingBlock {
    readonly type: "thinking";
    readonly thinking: string;
    readonly signature?: string;
    readonly providerData?: JsonObject;
}

export interface NativeRedactedThinkingBlock {
    readonly type: "redacted_thinking";
    readonly data: string;
}

export type NativeReasoningBlock = NativeThinkingBlock | NativeRedactedThinkingBlock;

export interface NativeToolCall {
    readonly id: string;
    readonly itemId?: string;
    readonly name: string;
    readonly arguments: JsonValue;
}

export interface NativeTextPart {
    readonly type: "text";
    readonly text: string;
}

export interface NativeImagePart {
    readonly type: "image";
    readonly mimeType: string;
    readonly base64Data: string;
}

export type NativeContentPart = NativeTextPart | NativeImagePart;

export interface NativeMessage {
    readonly role: "system" | "user" | "assistant" | "tool";
    readonly content: string;
    readonly contentParts?: readonly NativeContentPart[];
    readonly thinkingBlocks?: readonly NativeReasoningBlock[];
    readonly reasoningContent?: string;
    readonly toolCallId?: string;
    readonly toolName?: string;
    readonly isError?: boolean;
    readonly toolCalls?: readonly NativeToolCall[];
}

export type ModelStreamChunk =
    | { readonly type: "thinking_delta"; readonly delta: string }
    | { readonly type: "thinking_block"; readonly block: NativeReasoningBlock }
    | { readonly type: "text_delta"; readonly delta: string }
    | {
          readonly type: "tool_call";
          readonly id: string;
          readonly itemId?: string;
          readonly name: string;
          readonly arguments: JsonValue;
          readonly parseError?: string;
          readonly rawArguments?: string;
      }
    | {
          readonly type: "usage";
          readonly inputTokens: number;
          readonly outputTokens: number;
          readonly cachedTokens?: number;
      }
    | { readonly type: "incomplete"; readonly reason: string }
    | { readonly type: "done" };

export interface ModelStreamRequest {
    readonly model: string;
    readonly messages: readonly NativeMessage[];
    readonly tools: readonly DriverToolDescriptor[];
    readonly reasoningEffort?: ReasoningEffort;
    readonly threadId?: string;
    readonly maxTokens?: number;
    readonly signal: AbortSignal;
}

export interface ModelChannel {
    stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk>;
}

export interface ChannelOptions {
    readonly baseUrl?: string;
    readonly apiKey?: string;
    readonly fetchImpl?: FetchLike;
}

export function posNum(value: number | undefined): number | undefined {
    return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function normalizeBaseUrl(raw: string | undefined, fallback: string): string {
    const trimmed = raw?.trim();
    return trimmed ? trimmed.replace(/\/+$/u, "") : fallback;
}

export function resolveNativeProtocol(config: DriverInstanceConfig): NativeProtocol {
    const envProto = config.env?.NATIVE_PROTOCOL?.trim().toLowerCase();
    if (
        envProto === "google-gemini" ||
        envProto === "gemini" ||
        (config.apiBaseUrl && /generativelanguage\.googleapis\.com/iu.test(config.apiBaseUrl))
    ) {
        return "google-gemini";
    }
    if (config.protocol === "anthropic") return "anthropic";
    if (config.protocol === "openai-chat") return "openai-chat";
    return "openai-responses";
}

export function resolveApiKey(
    config: DriverInstanceConfig,
    env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
    if (config.apiKey?.trim()) return config.apiKey.trim();
    const get = (key: string): string | undefined =>
        config.env?.[key]?.trim() || env[key]?.trim() || undefined;
    const protocol = resolveNativeProtocol(config);
    if (protocol === "anthropic") return get("ANTHROPIC_API_KEY");
    if (protocol === "google-gemini") return get("GEMINI_API_KEY") ?? get("GOOGLE_API_KEY");
    const openAiKey = get("OPENAI_API_KEY");
    if (openAiKey) return openAiKey;
    const base = config.apiBaseUrl?.trim().replace(/\/+$/u, "");
    const aromaticBase = env.AROMATIC_BASE_URL?.trim().replace(/\/+$/u, "");
    if (base && aromaticBase && base === aromaticBase) return get("AROMATIC_API_KEY");
    return undefined;
}

export function makeToolCallChunk(
    id: string,
    name: string,
    rawArgs: string,
    opts?: { itemId?: string; parseError?: string; fallbackInput?: JsonValue },
): Extract<ModelStreamChunk, { type: "tool_call" }> {
    const base = {
        type: "tool_call" as const,
        id,
        ...(opts?.itemId?.startsWith("fc_") ? { itemId: opts.itemId } : {}),
        name,
    };
    if (opts?.parseError) {
        return { ...base, arguments: {}, parseError: opts.parseError, rawArguments: rawArgs };
    }
    const trimmed = rawArgs.trim();
    if (!trimmed) return { ...base, arguments: opts?.fallbackInput ?? {} };
    try {
        return { ...base, arguments: toJsonValue(JSON.parse(trimmed)) ?? null };
    } catch (err: unknown) {
        return {
            ...base,
            arguments: {},
            parseError: `Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}`,
            rawArguments: rawArgs,
        };
    }
}

export function makeUsageChunk(
    inputTokens: number,
    outputTokens: number,
    cachedTokens?: number,
): Extract<ModelStreamChunk, { type: "usage" }> {
    return {
        type: "usage",
        inputTokens: Math.max(0, Math.trunc(inputTokens)),
        outputTokens: Math.max(0, Math.trunc(outputTokens)),
        ...compactObject({
            cachedTokens:
                cachedTokens !== undefined && cachedTokens > 0
                    ? Math.trunc(cachedTokens)
                    : undefined,
        }),
    };
}
