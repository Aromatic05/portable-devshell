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

const { asNumber, asString, compactObj, isRecord, pickString, toJsonValue } = Core;

const mapOpenAiEffort = (e?: C.ReasoningEffort) =>
    !e || e === "none" ? undefined : e === "max" ? "xhigh" : e;

function extractReasoningSummary(item: Record<string, unknown>): string {
    for (const list of [item.summary, item.content]) {
        if (!Array.isArray(list)) continue;
        const parts = list.map((e) => asString(asObj(e)?.text)).filter(Boolean);
        if (parts.length) return parts.join("\n\n");
    }
    return "";
}

function buildResponsesPayload(
    req: ModelStreamRequest,
    opts: {
        stripEncryptedContent?: boolean;
        promptCacheRetention?: "in_memory" | "24h" | false;
    } = {},
): C.JsonObject {
    const sys: string[] = [];
    const input: C.JsonValue[] = [];
    for (const m of req.messages) {
        if (m.role === "system") {
            if (m.content) sys.push(m.content);
        } else if (m.role === "user") {
            const content = m.contentParts?.length
                ? mapParts(
                      m.contentParts,
                      (p) => ({ type: "input_image", image_url: p.dataUrl }),
                      (text) => ({ type: "input_text", text }),
                  )
                : m.content;
            input.push({ type: "message", role: "user", content });
        } else if (m.role === "assistant") {
            for (const b of m.thinkingBlocks ?? [])
                if (
                    b.type === "thinking" &&
                    b.providerData?.type === "reasoning" &&
                    !(
                        opts.stripEncryptedContent &&
                        typeof b.providerData.encrypted_content === "string"
                    )
                )
                    input.push(b.providerData);
            if (m.content) input.push({ type: "message", role: "assistant", content: m.content });
            for (const c of m.toolCalls ?? [])
                input.push({
                    type: "function_call",
                    ...(c.itemId?.startsWith("fc_") ? { id: c.itemId } : {}),
                    call_id: c.id,
                    name: c.name,
                    status: "completed",
                    arguments: JSON.stringify(c.arguments),
                });
        } else
            input.push({
                type: "function_call_output",
                call_id: m.toolCallId ?? "unknown",
                output: m.content,
            });
    }
    const effort = mapOpenAiEffort(req.reasoningEffort);
    const tools = req.tools.length
        ? req.tools.map((t) => ({
              type: "function",
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
          }))
        : undefined;
    const retention =
        opts.promptCacheRetention === false
            ? undefined
            : req.threadId
              ? (opts.promptCacheRetention ?? "24h")
              : undefined;
    return {
        model: req.model,
        store: false,
        stream: true,
        include: ["reasoning.encrypted_content"],
        ...compactObj({
            prompt_cache_key: req.threadId || undefined,
            prompt_cache_retention: retention,
            reasoning: effort ? { effort } : undefined,
            max_output_tokens: posNum(req.maxTokens),
            instructions: sys.length ? sys.join("\n\n") : undefined,
            tools,
        }),
        input,
    };
}

function buildChatPayload(req: ModelStreamRequest): C.JsonObject {
    const messages: C.JsonValue[] = req.messages.map((m): C.JsonObject => {
        if (m.role === "assistant") {
            const calls = m.toolCalls?.length
                ? m.toolCalls.map((c) => ({
                      id: c.id,
                      type: "function",
                      function: { name: c.name, arguments: JSON.stringify(c.arguments) },
                  }))
                : undefined;
            return {
                role: "assistant",
                content: calls ? m.content || null : m.content,
                ...compactObj({ reasoning_content: m.reasoningContent, tool_calls: calls }),
            };
        }
        if (m.role === "tool")
            return { role: "tool", tool_call_id: m.toolCallId ?? "unknown", content: m.content };
        if (m.role === "user" && m.contentParts?.length)
            return {
                role: "user",
                content: mapParts(
                    m.contentParts,
                    (p) => ({ type: "image_url", image_url: { url: p.dataUrl } }),
                    (text) => ({ type: "text", text }),
                ),
            };
        return { role: m.role, content: m.content };
    });
    const tools = req.tools.length
        ? req.tools.map((t) => ({
              type: "function",
              function: { name: t.name, description: t.description, parameters: t.inputSchema },
          }))
        : undefined;
    return {
        model: req.model,
        stream: true,
        stream_options: { include_usage: true },
        ...compactObj({
            reasoning_effort: mapOpenAiEffort(req.reasoningEffort),
            max_tokens: posNum(req.maxTokens),
            tools,
        }),
        messages,
    };
}

async function* parseOpenAiResponsesSse(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    idleMs?: number,
): AsyncIterable<ModelStreamChunk> {
    const pending = new Map<
        string,
        { itemId: string; callId: string; name: string; args: string }
    >();
    const emittedCalls = new Set<string>();
    const emittedReasoning = new Set<string>();
    const summaries = new Map<string, string>();
    let sawTerminal = false;
    let doneEmitted = false;

    const emitCall = (obj: Record<string, unknown>, itemId: string) => {
        const p = pending.get(itemId);
        const callId = asString(obj.call_id) ?? p?.callId ?? itemId;
        const name = asString(obj.name) ?? p?.name ?? "";
        if (!callId || !name || emittedCalls.has(callId)) return undefined;
        emittedCalls.add(callId);
        return makeToolCallChunk(callId, name, asString(obj.arguments) ?? p?.args ?? "{}", {
            itemId: p?.itemId ?? itemId,
        });
    };
    const emitReasoning = (item: Record<string, unknown>) => {
        const id = asString(item.id);
        if ((id && emittedReasoning.has(id)) || !asString(item.encrypted_content)) return undefined;
        if (id) emittedReasoning.add(id);
        return blkChunk({
            type: "thinking",
            thinking: extractReasoningSummary(item) || (id ? (summaries.get(id) ?? "") : ""),
            providerData: toJsonValue(item) as C.JsonObject,
        });
    };

    for await (const f of iterSseJson(body, signal, idleMs)) {
        if (f.done) break;
        const { ev, p } = f;
        const delta = asString(p.delta);
        if (ev === "response.output_text.delta" && delta) yield txtChunk(delta);
        else if (
            delta &&
            (ev === "response.reasoning_summary_text.delta" ||
                ev === "response.reasoning_text.delta")
        )
            yield thkChunk(delta);
        else if (ev === "response.output_item.added") {
            const it = asObj(p.item);
            const itemId =
                it && asString(it.type) === "function_call"
                    ? (asString(it.id) ?? asString(it.call_id) ?? "")
                    : "";
            if (it && itemId)
                pending.set(itemId, {
                    itemId,
                    callId: asString(it.call_id) ?? itemId,
                    name: asString(it.name) ?? "",
                    args: "",
                });
        } else if (ev === "response.function_call_arguments.delta") {
            const e = pending.get(asString(p.item_id) ?? "");
            if (e && delta) e.args += delta;
        } else if (ev === "response.function_call_arguments.done") {
            const c = emitCall(p, asString(p.item_id) ?? "");
            if (c) yield c;
        } else if (ev === "response.output_item.done") {
            const it = asObj(p.item);
            const t = asString(it?.type);
            if (it && t === "function_call") {
                const c = emitCall(it, asString(it.id) ?? "");
                if (c) yield c;
            } else if (it && t === "reasoning") {
                const id = asString(it.id);
                if (id) summaries.set(id, extractReasoningSummary(it));
                const c = emitReasoning(it);
                if (c) yield c;
            }
        } else if (ev === "response.completed" || ev === "response.incomplete") {
            sawTerminal = true;
            const resp = asObj(p.response);
            for (const raw of Array.isArray(resp?.output) ? resp.output : []) {
                const it = asObj(raw);
                const c = it && asString(it.type) === "reasoning" ? emitReasoning(it) : undefined;
                if (c) yield c;
            }
            const u = asObj(resp?.usage);
            if (u)
                yield usageChunk(
                    asNumber(u.input_tokens) ?? 0,
                    asNumber(u.output_tokens) ?? 0,
                    asNumber(asObj(u.input_tokens_details)?.cached_tokens),
                );
            if (ev === "response.incomplete") {
                const reason =
                    asString(
                        (asObj(resp?.incomplete_details) ?? asObj(p.incomplete_details))?.reason,
                    ) ?? "incomplete";
                for (const e of pending.values()) {
                    if (!e.name || emittedCalls.has(e.callId)) continue;
                    emittedCalls.add(e.callId);
                    yield makeToolCallChunk(e.callId, e.name, e.args, {
                        itemId: e.itemId,
                        parseError: `Tool call truncated because response was incomplete (${reason})`,
                    });
                }
                yield incChunk(reason);
            }
            if (!doneEmitted) {
                doneEmitted = true;
                yield DONE_CHUNK;
            }
        } else if (ev === "response.failed" || ev === "error")
            throw E.classifyStreamError(streamErrMsg(p, "OpenAI Responses stream error"));
    }
    if (!sawTerminal)
        throw new E.StreamInterruptedError(
            "OpenAI Responses stream ended before response.completed",
        );
}

async function* parseOpenAiChatSse(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    idleMs?: number,
): AsyncIterable<ModelStreamChunk> {
    const pending = new Map<number, { id: string; name: string; args: string }>();
    const idxById = new Map<string, number>();
    const emitted = new Set<number>();
    let nextIdx = 0;
    let lastIdx = -1;
    let sawTerminal = false;
    let doneEmitted = false;
    let truncated = false;

    const flush = (): ModelStreamChunk[] =>
        [...pending.keys()]
            .sort((a, b) => a - b)
            .flatMap((idx) => {
                const e = pending.get(idx);
                if (emitted.has(idx) || !e?.name) return [];
                emitted.add(idx);
                const parseError = truncated
                    ? "Tool call truncated due to max output tokens (finish_reason=length)"
                    : undefined;
                return [makeToolCallChunk(e.id || `call_${idx}`, e.name, e.args, { parseError })];
            });

    for await (const f of iterSseJson(body, signal, idleMs)) {
        if (f.done) {
            sawTerminal = true;
            yield* flush();
            if (!doneEmitted) {
                doneEmitted = true;
                yield DONE_CHUNK;
            }
            break;
        }
        const { p } = f;
        if (asObj(p.error))
            throw E.classifyStreamError(streamErrMsg(p, "OpenAI Chat Completions stream error"));
        const choice = Array.isArray(p.choices) ? asObj(p.choices[0]) : undefined;
        const d = asObj(choice?.delta);
        if (d) {
            const reasoning = pickString(d, "reasoning_content", "reasoning");
            if (reasoning) yield thkChunk(reasoning);
            const content = asString(d.content);
            if (content) yield txtChunk(content);
            for (const raw of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
                const tc = asObj(raw);
                if (!tc) continue;
                const explicit = asNumber(tc.index);
                const id = asString(tc.id);
                const idx =
                    explicit ??
                    (id ? (idxById.get(id) ?? nextIdx++) : lastIdx >= 0 ? lastIdx : nextIdx++);
                if (explicit !== undefined && idx >= nextIdx) nextIdx = idx + 1;
                lastIdx = idx;
                const cur = pending.get(idx) ?? { id: "", name: "", args: "" };
                if (id) {
                    cur.id = id;
                    idxById.set(id, idx);
                }
                const fn = asObj(tc.function);
                const name = asString(fn?.name);
                if (name && name !== cur.name) cur.name = cur.name ? cur.name + name : name;
                const args = asString(fn?.arguments);
                if (args) cur.args += args;
                pending.set(idx, cur);
            }
        }
        const finish = asString(choice?.finish_reason);
        if (finish) {
            if (finish === "error")
                throw new E.ModelProviderError("Provider finish_reason: error", {
                    retryable: true,
                });
            sawTerminal = true;
            if (finish === "length") {
                truncated = true;
                yield* flush();
                yield incChunk("max_output_tokens");
            } else if (finish === "content_filter") yield incChunk("content_filter");
            else if (finish === "tool_calls" || finish === "stop") yield* flush();
        }
        const u = asObj(p.usage);
        if (u)
            yield usageChunk(
                asNumber(u.prompt_tokens) ?? 0,
                asNumber(u.completion_tokens) ?? 0,
                asNumber(asObj(u.prompt_tokens_details)?.cached_tokens),
            );
    }
    if (!sawTerminal)
        throw new E.StreamInterruptedError(
            "OpenAI Chat Completions stream ended before finish_reason or [DONE]",
        );
    if (!doneEmitted) yield DONE_CHUNK;
}

export interface OpenAiResponsesChannelOptions extends HttpChannelConfig {
    mode?: "responses" | "chat";
    fallbackToChatOnNotFound?: boolean;
    promptCacheRetention?: "in_memory" | "24h" | false;
}

export class OpenAiResponsesChannel implements ModelChannel {
    private readonly baseUrl: string;
    private readonly cfg: OpenAiResponsesChannelOptions;
    private disableCacheRetention = false;

    constructor(options: OpenAiResponsesChannelOptions = {}) {
        this.baseUrl = options.baseUrl ?? "https://api.openai.com/v1";
        this.cfg = options;
    }

    async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        const headers: Record<string, string> = makeHeaders(this.cfg, {});
        if (this.cfg.apiKey && !headers.authorization && !headers.Authorization)
            headers.authorization = `Bearer ${this.cfg.apiKey}`;
        const runChat = () =>
            runHttpSse(this.cfg, {
                url: buildEndpoint(this.baseUrl, "chat"),
                headers,
                body: buildChatPayload(req),
                label: "OpenAI Chat Completions API",
                signal: req.signal,
                parse: parseOpenAiChatSse,
            });
        if (this.cfg.mode === "chat") return yield* runChat();

        let fallback = false;
        let stripEncryptedContent = false;
        let disableRetention =
            this.disableCacheRetention || this.cfg.promptCacheRetention === false;

        for (let recovery = 0; recovery < 3; recovery += 1) {
            const body = buildResponsesPayload(req, {
                stripEncryptedContent,
                promptCacheRetention: disableRetention ? false : this.cfg.promptCacheRetention,
            });
            let yieldedAny = false;
            try {
                for await (const chunk of runHttpSse(this.cfg, {
                    url: buildEndpoint(this.baseUrl, "responses"),
                    headers,
                    body,
                    label: "OpenAI Responses API",
                    signal: req.signal,
                    parse: parseOpenAiResponsesSse,
                    onNotFound:
                        this.cfg.fallbackToChatOnNotFound !== false
                            ? () => (fallback = true)
                            : undefined,
                })) {
                    yieldedAny = true;
                    yield chunk;
                }
                break;
            } catch (err: unknown) {
                if (!yieldedAny && err instanceof E.ModelProviderError && err.status === 400) {
                    const hasEncrypted =
                        Array.isArray(body.input) &&
                        body.input.some(
                            (it) => isRecord(it) && typeof it.encrypted_content === "string",
                        );
                    if (
                        !stripEncryptedContent &&
                        hasEncrypted &&
                        /invalid_encrypted_content/iu.test(err.message)
                    ) {
                        stripEncryptedContent = true;
                        continue;
                    }
                    if (
                        !disableRetention &&
                        "prompt_cache_retention" in body &&
                        /prompt_cache_retention/iu.test(err.message)
                    ) {
                        disableRetention = true;
                        this.disableCacheRetention = true;
                        continue;
                    }
                }
                throw err;
            }
        }
        if (fallback) yield* runChat();
    }
}
