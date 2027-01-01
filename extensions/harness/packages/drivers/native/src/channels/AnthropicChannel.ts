import { randomUUID } from "node:crypto";

import Anthropic from "@anthropic-ai/sdk";
import {
    compactObject,
    type JsonValue,
    type ReasoningEffort,
} from "@portable-devshell/harness-contracts";
import {
    DriverError,
    asNumber,
    asString,
    isRecord,
    toJsonValue,
} from "@portable-devshell/harness-driver-core";

import {
    makeToolCallChunk,
    makeUsageChunk,
    normalizeBaseUrl,
    type ChannelOptions,
    type ModelChannel,
    type ModelStreamChunk,
    type ModelStreamRequest,
    type NativeContentPart,
} from "../Types.js";

const DEFAULT_MAX_TOKENS = 8_192;

function thinkingBudgetForEffort(effort?: ReasoningEffort): number | undefined {
    switch (effort) {
        case "low":
            return 2_048;
        case "medium":
            return 8_192;
        case "high":
            return 16_384;
        case "xhigh":
            return 24_576;
        case "max":
            return 32_768;
        default:
            return undefined;
    }
}

function mapUserParts(parts: readonly NativeContentPart[]): Anthropic.ContentBlockParam[] {
    return parts.map((p): Anthropic.ContentBlockParam =>
        p.type === "image"
            ? {
                  type: "image",
                  source: {
                      type: "base64",
                      media_type: p.mimeType as Anthropic.Base64ImageSource["media_type"],
                      data: p.base64Data,
                  },
              }
            : { type: "text", text: p.text },
    );
}

function buildAnthropicPayload(req: ModelStreamRequest): Anthropic.MessageCreateParamsStreaming {
    const systemBlocks: Anthropic.TextBlockParam[] = [];
    const messages: { role: "user" | "assistant"; content: Anthropic.ContentBlockParam[] }[] = [];

    const pushBlocks = (
        role: "user" | "assistant",
        blocks: Anthropic.ContentBlockParam[],
    ): void => {
        if (blocks.length === 0) return;
        const last = messages[messages.length - 1];
        if (last && last.role === role) last.content.push(...blocks);
        else messages.push({ role, content: [...blocks] });
    };

    for (const msg of req.messages) {
        if (msg.role === "system") {
            if (msg.content) {
                systemBlocks.push({
                    type: "text",
                    text: msg.content,
                    cache_control: { type: "ephemeral" },
                });
            }
        } else if (msg.role === "user") {
            const blocks: Anthropic.ContentBlockParam[] = msg.contentParts?.length
                ? mapUserParts(msg.contentParts)
                : [{ type: "text", text: msg.content || " " }];
            pushBlocks("user", blocks);
        } else if (msg.role === "tool") {
            pushBlocks("user", [
                {
                    type: "tool_result",
                    tool_use_id: msg.toolCallId ?? "unknown",
                    content: msg.content,
                    ...(msg.isError ? { is_error: true } : {}),
                },
            ]);
        } else {
            const blocks: Anthropic.ContentBlockParam[] = [];
            for (const tb of msg.thinkingBlocks ?? []) {
                if (tb.type === "thinking" && tb.signature) {
                    blocks.push({
                        type: "thinking",
                        thinking: tb.thinking,
                        signature: tb.signature,
                    });
                } else if (tb.type === "redacted_thinking") {
                    blocks.push({ type: "redacted_thinking", data: tb.data });
                }
            }
            if (msg.content) blocks.push({ type: "text", text: msg.content });
            for (const call of msg.toolCalls ?? []) {
                const inputObj = isRecord(call.arguments)
                    ? call.arguments
                    : { value: call.arguments };
                blocks.push({
                    type: "tool_use",
                    id: call.id,
                    name: call.name,
                    input: inputObj,
                });
            }
            pushBlocks("assistant", blocks);
        }
    }

    const tools: Anthropic.Tool[] = req.tools.map((tool, idx) => {
        const rawSchema = toJsonValue(tool.inputSchema);
        const schemaObj = isRecord(rawSchema) ? rawSchema : {};
        return {
            name: tool.name,
            description: tool.description,
            input_schema: {
                ...schemaObj,
                type: "object" as const,
            },
            ...(idx === req.tools.length - 1
                ? { cache_control: { type: "ephemeral" as const } }
                : {}),
        };
    });

    const budget = thinkingBudgetForEffort(req.reasoningEffort);
    const requestedMax = req.maxTokens && req.maxTokens > 0 ? req.maxTokens : DEFAULT_MAX_TOKENS;
    const maxTokens = budget ? Math.max(requestedMax, budget + 4_096) : requestedMax;

    return {
        model: req.model,
        max_tokens: maxTokens,
        stream: true,
        ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}),
        ...(budget ? { thinking: { type: "enabled" as const, budget_tokens: budget } } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        messages,
    };
}

export class AnthropicChannel implements ModelChannel {
    private readonly client: Anthropic;

    constructor(options: ChannelOptions = {}) {
        this.client = new Anthropic({
            apiKey: options.apiKey || "no-key",
            baseURL: normalizeBaseUrl(options.baseUrl, "https://api.anthropic.com"),
            ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
            maxRetries: 2,
        });
    }

    async *stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        const stream = await this.client.messages.create(buildAnthropicPayload(request), {
            signal: request.signal,
        });

        type ActiveBlock =
            | {
                  kind: "tool_use";
                  id: string;
                  name: string;
                  partialJson: string;
                  fallbackInput?: JsonValue;
              }
            | { kind: "thinking"; thinking: string; signature: string }
            | { kind: "redacted_thinking"; data: string };

        const blocks = new Map<number, ActiveBlock>();
        const callNonce = randomUUID().slice(0, 8);
        let rawInput = 0;
        let outputTokens = 0;
        let cacheRead = 0;
        let cacheCreate = 0;
        let usageEmitted = false;
        let sawStop = false;

        const updateUsage = (usage: Record<string, unknown>): void => {
            if (asNumber(usage.input_tokens) !== undefined)
                rawInput = asNumber(usage.input_tokens)!;
            if (asNumber(usage.output_tokens) !== undefined) {
                outputTokens = asNumber(usage.output_tokens)!;
            }
            if (asNumber(usage.cache_read_input_tokens) !== undefined) {
                cacheRead = asNumber(usage.cache_read_input_tokens)!;
            }
            if (asNumber(usage.cache_creation_input_tokens) !== undefined) {
                cacheCreate = asNumber(usage.cache_creation_input_tokens)!;
            }
        };

        const emitUsage = () =>
            makeUsageChunk(
                rawInput + cacheRead + cacheCreate,
                outputTokens,
                cacheRead > 0 ? cacheRead : undefined,
            );

        for await (const rawEv of stream) {
            const ev: Record<string, unknown> = isRecord(rawEv) ? rawEv : {};
            const evType = asString(ev.type) ?? "";
            const idx = asNumber(ev.index) ?? 0;

            if (evType === "message_start") {
                const msg = isRecord(ev.message) ? ev.message : undefined;
                const usage = msg && isRecord(msg.usage) ? msg.usage : undefined;
                if (usage) updateUsage(usage);
            } else if (evType === "content_block_start") {
                const blk = isRecord(ev.content_block) ? ev.content_block : undefined;
                const blkType = blk ? asString(blk.type) : undefined;
                if (blk && blkType === "tool_use") {
                    blocks.set(idx, {
                        kind: "tool_use",
                        id: asString(blk.id) ?? `tool_${callNonce}_${idx}`,
                        name: asString(blk.name) ?? "",
                        partialJson: "",
                        fallbackInput: toJsonValue(blk.input),
                    });
                } else if (blk && blkType === "thinking") {
                    const thinking = asString(blk.thinking) ?? "";
                    blocks.set(idx, {
                        kind: "thinking",
                        thinking,
                        signature: asString(blk.signature) ?? "",
                    });
                    if (thinking) yield { type: "thinking_delta", delta: thinking };
                } else if (blk && blkType === "redacted_thinking") {
                    blocks.set(idx, {
                        kind: "redacted_thinking",
                        data: asString(blk.data) ?? "",
                    });
                }
            } else if (evType === "content_block_delta") {
                const delta = isRecord(ev.delta) ? ev.delta : undefined;
                const dt = delta ? asString(delta.type) : undefined;
                const active = blocks.get(idx);
                if (dt === "text_delta" && delta && asString(delta.text)) {
                    yield { type: "text_delta", delta: asString(delta.text)! };
                } else if (dt === "thinking_delta" && delta && asString(delta.thinking)) {
                    const th = asString(delta.thinking)!;
                    if (active?.kind === "thinking") active.thinking += th;
                    yield { type: "thinking_delta", delta: th };
                } else if (dt === "signature_delta" && active?.kind === "thinking" && delta) {
                    active.signature += asString(delta.signature) ?? "";
                } else if (dt === "input_json_delta" && active?.kind === "tool_use" && delta) {
                    active.partialJson +=
                        typeof delta.partial_json === "string" ? delta.partial_json : "";
                }
            } else if (evType === "content_block_stop") {
                const active = blocks.get(idx);
                if (!active) continue;
                blocks.delete(idx);
                if (active.kind === "tool_use") {
                    yield makeToolCallChunk(active.id, active.name, active.partialJson, {
                        fallbackInput: active.fallbackInput ?? {},
                    });
                } else if (active.kind === "thinking") {
                    yield {
                        type: "thinking_block",
                        block: {
                            type: "thinking",
                            thinking: active.thinking,
                            ...compactObject({ signature: active.signature || undefined }),
                            providerData: { kind: "anthropic_thinking" },
                        },
                    };
                } else {
                    yield {
                        type: "thinking_block",
                        block: { type: "redacted_thinking", data: active.data },
                    };
                }
            } else if (evType === "message_delta") {
                const delta = isRecord(ev.delta) ? ev.delta : undefined;
                if (delta && asString(delta.stop_reason) === "max_tokens") {
                    yield { type: "incomplete", reason: "max_tokens" };
                }
                const usage = isRecord(ev.usage) ? ev.usage : undefined;
                if (usage) {
                    updateUsage(usage);
                    usageEmitted = true;
                    yield emitUsage();
                }
            } else if (evType === "message_stop") {
                sawStop = true;
                if (!usageEmitted && rawInput + outputTokens + cacheRead + cacheCreate > 0) {
                    usageEmitted = true;
                    yield emitUsage();
                }
                yield { type: "done" };
            }
        }

        if (!sawStop) {
            throw new DriverError(
                "driver.stream_interrupted",
                "Anthropic Messages stream ended before message_stop",
                true,
            );
        }
    }
}
