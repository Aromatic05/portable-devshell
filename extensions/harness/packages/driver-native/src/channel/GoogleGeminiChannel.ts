import { randomUUID } from "node:crypto";

import {
    FinishReason,
    GoogleGenAI,
    ThinkingLevel,
    type Content,
    type GenerateContentConfig,
    type GenerateContentResponseUsageMetadata,
    type HttpOptions,
    type Part,
} from "@google/genai";
import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import * as E from "../ModelErrors.js";
import { withStreamIdleTimeout } from "./StreamIdle.js";
import {
    ABORT_MSG,
    blkChunk,
    DONE_CHUNK,
    incChunk,
    posNum,
    thkChunk,
    txtChunk,
    usageChunk,
    type FetchLike,
    type HttpChannelConfig,
    type ModelChannel,
    type ModelStreamChunk,
    type ModelStreamRequest,
} from "./Types.js";

const { asString, compactObj, isRecord, toJsonValue } = Core;

const GEMINI_BUDGET: Readonly<Record<Exclude<C.ReasoningEffort, "none">, number>> = {
    low: 2048,
    medium: 8192,
    high: 16384,
    xhigh: 24576,
    max: 32768,
};

const isGemini3Model = (model: string) =>
    /gemini-3(?:[.-]|$)/u.test(model.trim().toLowerCase().split("/").pop() ?? "");

const mapGeminiThinkingLevel = (effort: C.ReasoningEffort): ThinkingLevel => {
    switch (effort) {
        case "none":
            return ThinkingLevel.MINIMAL;
        case "low":
            return ThinkingLevel.LOW;
        case "medium":
            return ThinkingLevel.MEDIUM;
        case "high":
            return ThinkingLevel.HIGH;
        case "xhigh":
        case "max":
            return ThinkingLevel.XHIGH;
    }
};

const INCOMPLETE_FINISH_REASONS = new Set<FinishReason>([
    FinishReason.SAFETY,
    FinishReason.RECITATION,
    FinishReason.LANGUAGE,
    FinishReason.BLOCKLIST,
    FinishReason.PROHIBITED_CONTENT,
    FinishReason.SPII,
    FinishReason.MALFORMED_FUNCTION_CALL,
    FinishReason.UNEXPECTED_TOOL_CALL,
    FinishReason.TOO_MANY_TOOL_CALLS,
    FinishReason.MISSING_THOUGHT_SIGNATURE,
    FinishReason.MALFORMED_RESPONSE,
    FinishReason.MODEL_ARMOR,
]);

export interface GoogleGeminiChannelOptions extends HttpChannelConfig {
    apiVersion?: string;
    thinkingBudgetTokens?: number;
}

function buildGeminiRequest(
    req: ModelStreamRequest,
    defaultThinkingBudget?: number,
): { contents: Content[]; config: GenerateContentConfig } {
    const sys: string[] = [];
    const contents: Content[] = [];
    const callIdToName = new Map<string, string>();
    const push = (role: "user" | "model", parts: Part[]) => {
        if (!parts.length) return;
        const prev = contents[contents.length - 1];
        if (prev?.role === role && prev.parts) prev.parts.push(...parts);
        else contents.push({ role, parts: [...parts] });
    };

    for (const m of req.messages) {
        if (m.role === "system") {
            if (m.content) sys.push(m.content);
        } else if (m.role === "user") {
            const parts: Part[] = m.contentParts?.length
                ? m.contentParts.map((p): Part =>
                      p.type === "image"
                          ? { inlineData: { mimeType: p.mimeType, data: p.base64Data } }
                          : { text: p.text },
                  )
                : [{ text: m.content }];
            push("user", parts);
        } else if (m.role === "assistant") {
            const parts: Part[] = [];
            const fnSigByCallId = new Map<string, string>();
            let textSig: string | undefined;
            for (const b of m.thinkingBlocks ?? []) {
                if (b.type !== "thinking") continue;
                const pd = b.providerData;
                const isGeminiMeta = pd?.provider === "google-gemini";
                const kind = isGeminiMeta ? asString(pd?.kind) : undefined;
                if (kind === "functionCall") {
                    const cid = asString(pd?.callId);
                    if (cid && b.signature) fnSigByCallId.set(cid, b.signature);
                } else if (kind === "text") {
                    if (b.signature) textSig = b.signature;
                } else if (isGeminiMeta) {
                    if (b.thinking || b.signature) {
                        parts.push({
                            text: b.thinking,
                            thought: true,
                            ...(b.signature ? { thoughtSignature: b.signature } : {}),
                        });
                    }
                }
            }
            if (m.content) {
                parts.push({
                    text: m.content,
                    ...(textSig ? { thoughtSignature: textSig } : {}),
                });
            } else if (textSig) {
                parts.push({ text: "", thoughtSignature: textSig });
            }
            for (const c of m.toolCalls ?? []) {
                callIdToName.set(c.id, c.name);
                const sig = fnSigByCallId.get(c.id);
                parts.push({
                    functionCall: {
                        id: c.id,
                        name: c.name,
                        args: isRecord(c.arguments)
                            ? (c.arguments as Record<string, unknown>)
                            : { value: c.arguments },
                    },
                    ...(sig ? { thoughtSignature: sig } : {}),
                });
            }
            push("model", parts);
        } else {
            const callId = m.toolCallId ?? "unknown";
            push("user", [
                {
                    functionResponse: {
                        id: callId,
                        name: callIdToName.get(callId) ?? "unknown",
                        response: m.isError ? { error: m.content } : { output: m.content },
                    },
                },
            ]);
        }
    }

    let thinkingConfig: GenerateContentConfig["thinkingConfig"];
    if (req.reasoningEffort === "none") {
        thinkingConfig = isGemini3Model(req.model)
            ? { thinkingLevel: ThinkingLevel.MINIMAL }
            : { thinkingBudget: 0 };
    } else if (req.reasoningEffort) {
        thinkingConfig = isGemini3Model(req.model)
            ? { includeThoughts: true, thinkingLevel: mapGeminiThinkingLevel(req.reasoningEffort) }
            : { includeThoughts: true, thinkingBudget: GEMINI_BUDGET[req.reasoningEffort] };
    } else if (posNum(defaultThinkingBudget)) {
        thinkingConfig = { includeThoughts: true, thinkingBudget: defaultThinkingBudget };
    }

    const config: GenerateContentConfig = {
        abortSignal: req.signal,
        ...(sys.length ? { systemInstruction: sys.join("\n\n") } : {}),
        ...(posNum(req.maxTokens) ? { maxOutputTokens: posNum(req.maxTokens) } : {}),
        ...(thinkingConfig ? { thinkingConfig } : {}),
        ...(req.tools.length
            ? {
                  tools: [
                      {
                          functionDeclarations: req.tools.map((t) => ({
                              name: t.name,
                              description: t.description,
                              parametersJsonSchema: t.inputSchema,
                          })),
                      },
                  ],
              }
            : {}),
    };

    return { contents, config };
}

export class GoogleGeminiChannel implements ModelChannel {
    private readonly cfg: GoogleGeminiChannelOptions;
    private readonly client: GoogleGenAI;
    private readonly baseFetch: FetchLike;
    private readonly maxRetries: number;

    constructor(options: GoogleGeminiChannelOptions = {}) {
        this.cfg = options;
        this.maxRetries = Math.max(0, options.maxRetries ?? E.DEFAULT_MAX_RETRIES);
        this.baseFetch = E.createChannelFetch(options.fetchImpl, {
            stripAuthIfDummy: !options.apiKey,
        });
        const httpOptions: HttpOptions = {
            ...(options.baseUrl ? { baseUrl: options.baseUrl.replace(/\/+$/u, "") } : {}),
            ...(options.apiVersion ? { apiVersion: options.apiVersion } : {}),
            ...(options.headers ? { headers: options.headers } : {}),
            fetch: this.baseFetch as HttpOptions["fetch"],
            retryOptions: { attempts: 1 },
        };
        this.client = new GoogleGenAI({
            apiKey: options.apiKey || "not-set",
            httpOptions,
        });
    }

    private async openStreamWithRetry(
        req: ModelStreamRequest,
        contents: Content[],
        config: GenerateContentConfig,
    ) {
        for (let attempt = 0; ; attempt += 1) {
            if (req.signal.aborted) throw E.createAbortError(req.signal, ABORT_MSG);
            let lastHeaders: Headers | undefined;
            const attemptFetch: FetchLike = async (input, init) => {
                const res = await this.baseFetch(input, init);
                if (!res.ok) lastHeaders = res.headers;
                return res;
            };
            try {
                return await this.client.models.generateContentStream({
                    model: req.model,
                    contents,
                    config: {
                        ...config,
                        httpOptions: { fetch: attemptFetch as HttpOptions["fetch"] },
                    },
                });
            } catch (err: unknown) {
                const classified = E.classifySdkError("Google Gemini API", err, {
                    signal: req.signal,
                    streamStarted: false,
                    retriesExhausted: this.maxRetries > 0 && attempt >= this.maxRetries,
                    headers: lastHeaders,
                });
                if (attempt >= this.maxRetries || !E.isRetryableModelError(classified)) {
                    throw classified;
                }
                const delayMs = E.computeRetryDelayMs(classified, attempt, {
                    baseDelayMs: this.cfg.retryBaseDelayMs,
                    maxRetryDelayMs: this.cfg.maxRetryDelayMs,
                });
                await E.sleepWithAbort(delayMs, req.signal, ABORT_MSG);
            }
        }
    }

    async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        if (req.signal.aborted) throw E.createAbortError(req.signal, ABORT_MSG);
        const { contents, config } = buildGeminiRequest(req, this.cfg.thinkingBudgetTokens);
        const idleCtrl = new AbortController();
        const streamSignal = AbortSignal.any([req.signal, idleCtrl.signal]);
        let streamStarted = false;
        try {
            const sdkStream = await this.openStreamWithRetry(req, contents, {
                ...config,
                abortSignal: streamSignal,
            });
            streamStarted = true;
            let thoughtText = "";
            let thoughtSig = "";
            let callSeq = 0;
            let sawTerminal = false;
            let lastUsage: GenerateContentResponseUsageMetadata | undefined;

            const flushThought = (): ModelStreamChunk | undefined => {
                if (!thoughtText && !thoughtSig) return undefined;
                const chunk = blkChunk({
                    type: "thinking",
                    thinking: thoughtText,
                    ...compactObj({ signature: thoughtSig || undefined }),
                    providerData: { provider: "google-gemini", kind: "thought" },
                });
                thoughtText = "";
                thoughtSig = "";
                return chunk;
            };

            const guardedStream = withStreamIdleTimeout(
                sdkStream,
                req.idleTimeoutMs ?? this.cfg.idleTimeoutMs,
                req.signal,
                idleCtrl,
            );
            for await (const resp of guardedStream) {
                if (req.signal.aborted) throw E.createAbortError(req.signal, ABORT_MSG);
                if (resp.usageMetadata) lastUsage = resp.usageMetadata;
                const cand = resp.candidates?.[0];
                for (const part of cand?.content?.parts ?? []) {
                    if (part.thought) {
                        if (thoughtSig && (part.text || part.thoughtSignature)) {
                            const tb = flushThought();
                            if (tb) yield tb;
                        }
                        if (part.text) {
                            thoughtText += part.text;
                            yield thkChunk(part.text);
                        }
                        if (part.thoughtSignature) thoughtSig = part.thoughtSignature;
                    } else if (part.functionCall) {
                        const tb = flushThought();
                        if (tb) yield tb;
                        const callId =
                            part.functionCall.id ||
                            `gemini_call_${randomUUID().slice(0, 8)}_${++callSeq}`;
                        if (part.thoughtSignature) {
                            yield blkChunk({
                                type: "thinking",
                                thinking: "",
                                signature: part.thoughtSignature,
                                providerData: {
                                    provider: "google-gemini",
                                    kind: "functionCall",
                                    callId,
                                },
                            });
                        }
                        yield {
                            type: "tool_call",
                            id: callId,
                            name: part.functionCall.name ?? "",
                            arguments: toJsonValue(part.functionCall.args ?? {}),
                        };
                    } else if (part.text !== undefined) {
                        const tb = flushThought();
                        if (tb) yield tb;
                        if (part.text) yield txtChunk(part.text);
                        if (part.thoughtSignature) {
                            yield blkChunk({
                                type: "thinking",
                                thinking: "",
                                signature: part.thoughtSignature,
                                providerData: { provider: "google-gemini", kind: "text" },
                            });
                        }
                    } else if (part.thoughtSignature) {
                        const tb = flushThought();
                        if (tb) yield tb;
                        yield blkChunk({
                            type: "thinking",
                            thinking: "",
                            signature: part.thoughtSignature,
                            providerData: { provider: "google-gemini", kind: "text" },
                        });
                    }
                }
                const finish = cand?.finishReason;
                if (finish) {
                    sawTerminal = true;
                    if (finish === FinishReason.MAX_TOKENS) yield incChunk("max_tokens");
                    else if (INCOMPLETE_FINISH_REASONS.has(finish))
                        yield incChunk(finish.toLowerCase());
                }
            }
            const remainingThought = flushThought();
            if (remainingThought) yield remainingThought;
            if (!sawTerminal)
                throw new E.StreamInterruptedError(
                    "Google Gemini stream ended before finishReason",
                );
            if (lastUsage) {
                yield usageChunk(
                    lastUsage.promptTokenCount ?? 0,
                    (lastUsage.candidatesTokenCount ?? 0) + (lastUsage.thoughtsTokenCount ?? 0),
                    posNum(lastUsage.cachedContentTokenCount),
                );
            }
            yield DONE_CHUNK;
        } catch (err: unknown) {
            if (
                idleCtrl.signal.aborted &&
                !req.signal.aborted &&
                idleCtrl.signal.reason instanceof E.ModelProviderError
            ) {
                throw idleCtrl.signal.reason;
            }
            throw E.classifySdkError("Google Gemini API", err, {
                signal: req.signal,
                streamStarted,
                retriesExhausted: this.maxRetries > 0,
            });
        }
    }
}
