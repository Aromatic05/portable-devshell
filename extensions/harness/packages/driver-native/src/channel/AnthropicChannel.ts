import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import * as E from "../ModelErrors.js";
import { iterSseJson, runHttpSse } from "./SseTransport.js";
import {
    asObj,
    blkChunk,
    buildEndpoint,
    DONE_CHUNK,
    incChunk,
    makeHeaders,
    makeToolCallChunk,
    mapParts,
    posNum,
    streamErrMsg,
    thkChunk,
    txtChunk,
    usageChunk,
    type HttpChannelConfig,
    type ModelChannel,
    type ModelStreamChunk,
    type ModelStreamRequest,
} from "./Types.js";

export const DEFAULT_ANTHROPIC_MAX_TOKENS = 16_384;

const { asNumber, asString, compactObj, isRecord, toJsonValue } = Core;
const EPHEMERAL = { type: "ephemeral" } as const;
const ANTHROPIC_BUDGET: Readonly<Record<Exclude<C.ReasoningEffort, "none">, number>> = {
    low: 2048,
    medium: 6144,
    high: 12288,
    xhigh: 20480,
    max: 32768,
};

const isAnthropicAdaptiveThinkingModel = (model: string) =>
    /claude-(?:(?:opus|sonnet|haiku)-)?4[.-](?:[6-9]|\d{2,})\b/u.test(
        model.trim().toLowerCase().split("/").pop() ?? "",
    );

export interface AnthropicMessagesChannelOptions extends HttpChannelConfig {
    anthropicVersion?: string;
    maxTokens?: number;
    thinkingBudgetTokens?: number;
    promptCacheTtl?: "5m" | "1h";
}

type AnthropicBlock =
    | {
          kind: "tool_use";
          id: string;
          name: string;
          partialJson: string;
          fallbackInput?: C.JsonValue;
      }
    | { kind: "thinking"; thinking: string; signature: string }
    | { kind: "redacted_thinking"; data: string };

function buildAnthropicPayload(
    req: ModelStreamRequest,
    defaultMax: number,
    defaultBudget?: number,
    defaultCacheTtl?: "5m" | "1h",
): C.JsonObject {
    const sys: C.JsonObject[] = [];
    const messages: Array<{ role: "user" | "assistant"; content: C.JsonObject[] }> = [];
    const push = (role: "user" | "assistant", blocks: C.JsonObject[]) => {
        if (!blocks.length) return;
        const prev = messages[messages.length - 1];
        if (prev?.role === role) prev.content.push(...blocks);
        else messages.push({ role, content: [...blocks] });
    };

    for (const m of req.messages) {
        if (m.role === "system") {
            if (m.content) sys.push({ type: "text", text: m.content });
        } else if (m.role === "user") {
            push(
                "user",
                m.contentParts?.length
                    ? mapParts(
                          m.contentParts,
                          (p) => ({
                              type: "image",
                              source: {
                                  type: "base64",
                                  media_type: p.mimeType,
                                  data: p.base64Data,
                              },
                          }),
                          (text) => ({ type: "text", text }),
                      )
                    : [{ type: "text", text: m.content }],
            );
        } else if (m.role === "assistant") {
            const blocks: C.JsonObject[] = [];
            for (const b of m.thinkingBlocks ?? []) {
                if (b.type === "redacted_thinking")
                    blocks.push({ type: "redacted_thinking", data: b.data });
                else if (b.signature?.trim())
                    blocks.push({ type: "thinking", thinking: b.thinking, signature: b.signature });
            }
            if (m.content) blocks.push({ type: "text", text: m.content });
            for (const c of m.toolCalls ?? [])
                blocks.push({
                    type: "tool_use",
                    id: c.id,
                    name: c.name,
                    input: isRecord(c.arguments) ? c.arguments : { value: c.arguments },
                });
            push("assistant", blocks);
        } else
            push("user", [
                {
                    type: "tool_result",
                    tool_use_id: m.toolCallId ?? "unknown",
                    content: m.content,
                    ...compactObj({ is_error: m.isError ? true : undefined }),
                },
            ]);
    }

    const ttl = req.promptCacheTtl ?? defaultCacheTtl;
    const cc: C.JsonObject = ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : EPHEMERAL;
    if (sys.length) {
        sys[0].cache_control = cc;
        if (sys.length > 1) sys[sys.length - 1].cache_control = cc;
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].role !== "user" || !messages[i].content.length) continue;
        const last = messages[i].content[messages[i].content.length - 1];
        if (["text", "image", "tool_result"].includes(asString(last.type) ?? ""))
            last.cache_control = cc;
        break;
    }

    const baseMax = posNum(req.maxTokens) ?? defaultMax;
    let thinking: C.JsonObject | undefined;
    let outputConfig: C.JsonObject | undefined;
    let maxTokens = baseMax;

    if (req.reasoningEffort !== "none") {
        if (isAnthropicAdaptiveThinkingModel(req.model)) {
            if (req.reasoningEffort) {
                thinking = { type: "adaptive" };
                outputConfig = {
                    effort: req.reasoningEffort === "xhigh" ? "max" : req.reasoningEffort,
                };
            } else if (posNum(defaultBudget)) thinking = { type: "adaptive" };
        } else {
            let budget = req.reasoningEffort
                ? ANTHROPIC_BUDGET[req.reasoningEffort]
                : posNum(defaultBudget);
            if (budget) {
                maxTokens = Math.min(64_000, Math.max(baseMax, budget + 4096));
                budget = Math.min(budget, Math.max(1024, maxTokens - 1024));
                thinking = { type: "enabled", budget_tokens: budget };
            }
        }
    }

    const tools: C.JsonObject[] | undefined = req.tools.length
        ? req.tools.map((t, i) => ({
              name: t.name,
              description: t.description,
              input_schema: t.inputSchema,
              ...(i === req.tools.length - 1 ? { cache_control: cc } : {}),
          }))
        : undefined;

    return {
        model: req.model,
        max_tokens: maxTokens,
        stream: true,
        ...compactObj({
            thinking,
            output_config: outputConfig,
            system: sys.length ? sys : undefined,
            tools,
        }),
        messages,
    };
}

async function* parseAnthropicSse(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    idleMs?: number,
): AsyncIterable<ModelStreamChunk> {
    const blocks = new Map<number, AnthropicBlock>();
    let rawIn = 0;
    let outTok = 0;
    let cacheRead: number | undefined;
    let cacheCreate: number | undefined;
    let usageEmitted = false;
    let sawStop = false;

    const updUsage = (u: Record<string, unknown>) => {
        rawIn = asNumber(u.input_tokens) ?? rawIn;
        outTok = asNumber(u.output_tokens) ?? outTok;
        cacheRead = asNumber(u.cache_read_input_tokens) ?? cacheRead;
        cacheCreate = asNumber(u.cache_creation_input_tokens) ?? cacheCreate;
    };
    const emitUsage = () =>
        usageChunk(rawIn + (cacheRead ?? 0) + (cacheCreate ?? 0), outTok, cacheRead, cacheCreate);

    for await (const f of iterSseJson(body, signal, idleMs)) {
        if (f.done) continue;
        const { ev, p } = f;
        const idx = asNumber(p.index) ?? 0;
        if (ev === "message_start") {
            const u = asObj(asObj(p.message)?.usage);
            if (u) updUsage(u);
        } else if (ev === "content_block_start") {
            const blk = asObj(p.content_block);
            const t = asString(blk?.type);
            if (blk && t === "tool_use")
                blocks.set(idx, {
                    kind: "tool_use",
                    id: asString(blk.id) ?? `tool_${idx}`,
                    name: asString(blk.name) ?? "",
                    partialJson: "",
                    fallbackInput: blk.input !== undefined ? toJsonValue(blk.input) : undefined,
                });
            else if (blk && t === "thinking") {
                const thinking = asString(blk.thinking) ?? "";
                blocks.set(idx, {
                    kind: "thinking",
                    thinking,
                    signature: asString(blk.signature) ?? "",
                });
                if (thinking) yield thkChunk(thinking);
            } else if (blk && t === "redacted_thinking")
                blocks.set(idx, { kind: "redacted_thinking", data: asString(blk.data) ?? "" });
        } else if (ev === "content_block_delta") {
            const d = asObj(p.delta);
            const active = blocks.get(idx);
            const dt = asString(d?.type);
            if (dt === "text_delta" && asString(d?.text)) yield txtChunk(asString(d?.text)!);
            else if (dt === "thinking_delta" && asString(d?.thinking)) {
                const th = asString(d?.thinking)!;
                if (active?.kind === "thinking") active.thinking += th;
                yield thkChunk(th);
            } else if (dt === "signature_delta" && active?.kind === "thinking")
                active.signature += asString(d?.signature) ?? "";
            else if (dt === "input_json_delta" && active?.kind === "tool_use")
                active.partialJson += asString(d?.partial_json) ?? "";
        } else if (ev === "content_block_stop") {
            const active = blocks.get(idx);
            if (!active) continue;
            blocks.delete(idx);
            if (active.kind === "tool_use")
                yield makeToolCallChunk(active.id, active.name, active.partialJson, {
                    fallbackInput: active.fallbackInput ?? {},
                });
            else if (active.kind === "thinking")
                yield blkChunk({
                    type: "thinking",
                    thinking: active.thinking,
                    ...compactObj({ signature: active.signature || undefined }),
                });
            else yield blkChunk({ type: "redacted_thinking", data: active.data });
        } else if (ev === "message_delta") {
            if (asString(asObj(p.delta)?.stop_reason) === "max_tokens")
                yield incChunk("max_tokens");
            const u = asObj(p.usage);
            if (u) {
                updUsage(u);
                usageEmitted = true;
                yield emitUsage();
            }
        } else if (ev === "message_stop") {
            sawStop = true;
            if (!usageEmitted && rawIn + outTok + (cacheRead ?? 0) + (cacheCreate ?? 0) > 0) {
                usageEmitted = true;
                yield emitUsage();
            }
            yield DONE_CHUNK;
        } else if (ev === "error")
            throw E.classifyStreamError(streamErrMsg(p, "Anthropic Messages stream error", true));
    }
    if (!sawStop)
        throw new E.StreamInterruptedError("Anthropic Messages stream ended before message_stop");
}

export class AnthropicMessagesChannel implements ModelChannel {
    private readonly baseUrl: string;
    private readonly cfg: AnthropicMessagesChannelOptions;

    constructor(options: AnthropicMessagesChannelOptions = {}) {
        this.baseUrl = options.baseUrl ?? "https://api.anthropic.com";
        this.cfg = options;
    }

    stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        const headers: Record<string, string> = makeHeaders(this.cfg, {
            "anthropic-version": this.cfg.anthropicVersion ?? "2023-06-01",
        });
        if (this.cfg.apiKey && !headers["x-api-key"]) headers["x-api-key"] = this.cfg.apiKey;
        return runHttpSse(this.cfg, {
            url: buildEndpoint(this.baseUrl, "anthropic"),
            headers,
            body: buildAnthropicPayload(
                req,
                this.cfg.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
                this.cfg.thinkingBudgetTokens,
                this.cfg.promptCacheTtl,
            ),
            label: "Anthropic Messages API",
            signal: req.signal,
            parse: parseAnthropicSse,
        });
    }
}
