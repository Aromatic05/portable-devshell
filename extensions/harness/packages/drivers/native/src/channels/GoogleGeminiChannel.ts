import { randomUUID } from "node:crypto";

import {
    FinishReason,
    GoogleGenAI,
    type Content,
    type FunctionDeclaration,
    type GenerateContentResponseUsageMetadata,
    type Part,
} from "@google/genai";
import { compactObject } from "@portable-devshell/harness-contracts";
import { DriverError, isRecord, toJsonValue } from "@portable-devshell/harness-driver-core";

import {
    makeUsageChunk,
    posNum,
    type ModelChannel,
    type ModelStreamChunk,
    type ModelStreamRequest,
} from "../Types.js";

const INCOMPLETE_FINISH_REASONS = new Set<FinishReason>([
    FinishReason.MAX_TOKENS,
    FinishReason.SAFETY,
    FinishReason.RECITATION,
]);

export interface GoogleGeminiChannelOptions {
    readonly baseUrl?: string;
    readonly apiKey?: string;
}

export class GoogleGeminiChannel implements ModelChannel {
    private readonly ai: GoogleGenAI;

    constructor(options: GoogleGeminiChannelOptions = {}) {
        const cleanBase = options.baseUrl?.trim().replace(/\/+$/u, "");
        this.ai = new GoogleGenAI({
            apiKey: options.apiKey || "no-key",
            ...(cleanBase ? { httpOptions: { baseUrl: cleanBase } } : {}),
        });
    }

    async *stream(request: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        const systemParts: string[] = [];
        const contents: Content[] = [];
        const callNames = new Map<string, string>();

        const pushContent = (role: "user" | "model", parts: Part[]): void => {
            if (parts.length === 0) return;
            const last = contents[contents.length - 1];
            if (last && last.role === role && Array.isArray(last.parts)) {
                last.parts.push(...parts);
            } else {
                contents.push({ role, parts: [...parts] });
            }
        };

        for (const msg of request.messages) {
            if (msg.role === "system") {
                if (msg.content) systemParts.push(msg.content);
            } else if (msg.role === "user") {
                const parts: Part[] = msg.contentParts?.length
                    ? msg.contentParts.map((p): Part =>
                          p.type === "image"
                              ? { inlineData: { mimeType: p.mimeType, data: p.base64Data } }
                              : { text: p.text },
                      )
                    : [{ text: msg.content }];
                pushContent("user", parts);
            } else if (msg.role === "assistant") {
                const parts: Part[] = [];
                const callSigs = new Map<string, string>();
                let textSig: string | undefined;
                for (const tb of msg.thinkingBlocks ?? []) {
                    if (tb.type !== "thinking" || tb.providerData?.provider !== "google-gemini") {
                        continue;
                    }
                    const kind = tb.providerData.kind;
                    if (kind === "thought") {
                        parts.push({
                            thought: true,
                            ...(tb.thinking ? { text: tb.thinking } : {}),
                            ...(tb.signature ? { thoughtSignature: tb.signature } : {}),
                        });
                    } else if (
                        kind === "functionCall" &&
                        typeof tb.providerData.callId === "string" &&
                        tb.signature
                    ) {
                        callSigs.set(tb.providerData.callId, tb.signature);
                    } else if (kind === "text" && tb.signature) {
                        textSig = tb.signature;
                    }
                }
                if (msg.content || textSig) {
                    parts.push({
                        ...(msg.content ? { text: msg.content } : {}),
                        ...(textSig ? { thoughtSignature: textSig } : {}),
                    });
                }
                for (const call of msg.toolCalls ?? []) {
                    callNames.set(call.id, call.name);
                    const sig = callSigs.get(call.id);
                    parts.push({
                        functionCall: {
                            id: call.id,
                            name: call.name,
                            args: isRecord(call.arguments)
                                ? call.arguments
                                : { value: call.arguments },
                        },
                        ...(sig ? { thoughtSignature: sig } : {}),
                    });
                }
                pushContent("model", parts);
            } else {
                // Merge consecutive tool responses into a single `user` turn
                const toolName =
                    msg.toolName ?? callNames.get(msg.toolCallId ?? "") ?? "tool_response";
                pushContent("user", [
                    {
                        functionResponse: {
                            ...(msg.toolCallId ? { id: msg.toolCallId } : {}),
                            name: toolName,
                            response: msg.isError
                                ? { error: msg.content }
                                : { output: msg.content },
                        },
                    },
                ]);
            }
        }

        const functionDeclarations: FunctionDeclaration[] = request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parametersJsonSchema: tool.inputSchema,
        }));

        const stream = await this.ai.models.generateContentStream({
            model: request.model,
            contents,
            config: {
                ...(systemParts.length > 0 ? { systemInstruction: systemParts.join("\n\n") } : {}),
                ...(functionDeclarations.length > 0 ? { tools: [{ functionDeclarations }] } : {}),
                ...(posNum(request.maxTokens) ? { maxOutputTokens: request.maxTokens } : {}),
                abortSignal: request.signal,
            },
        });

        let thoughtText = "";
        let thoughtSig = "";
        let callSeq = 0;
        let sawTerminal = false;
        let lastUsage: GenerateContentResponseUsageMetadata | undefined;

        const flushThought = (): ModelStreamChunk | undefined => {
            if (!thoughtText && !thoughtSig) return undefined;
            const chunk: ModelStreamChunk = {
                type: "thinking_block",
                block: {
                    type: "thinking",
                    thinking: thoughtText,
                    ...compactObject({ signature: thoughtSig || undefined }),
                    providerData: { provider: "google-gemini", kind: "thought" },
                },
            };
            thoughtText = "";
            thoughtSig = "";
            return chunk;
        };

        for await (const resp of stream) {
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
                        yield { type: "thinking_delta", delta: part.text };
                    }
                    if (part.thoughtSignature) thoughtSig = part.thoughtSignature;
                } else if (part.functionCall) {
                    const tb = flushThought();
                    if (tb) yield tb;
                    const callId =
                        part.functionCall.id ||
                        `gemini_call_${randomUUID().slice(0, 8)}_${++callSeq}`;
                    if (part.thoughtSignature) {
                        yield {
                            type: "thinking_block",
                            block: {
                                type: "thinking",
                                thinking: "",
                                signature: part.thoughtSignature,
                                providerData: {
                                    provider: "google-gemini",
                                    kind: "functionCall",
                                    callId,
                                },
                            },
                        };
                    }
                    yield {
                        type: "tool_call",
                        id: callId,
                        name: part.functionCall.name ?? "",
                        arguments: toJsonValue(part.functionCall.args ?? {}) ?? {},
                    };
                } else if (part.text !== undefined || part.thoughtSignature) {
                    const tb = flushThought();
                    if (tb) yield tb;
                    if (part.text) yield { type: "text_delta", delta: part.text };
                    if (part.thoughtSignature) {
                        yield {
                            type: "thinking_block",
                            block: {
                                type: "thinking",
                                thinking: "",
                                signature: part.thoughtSignature,
                                providerData: { provider: "google-gemini", kind: "text" },
                            },
                        };
                    }
                }
            }
            const finish = cand?.finishReason;
            if (finish) {
                sawTerminal = true;
                if (finish === FinishReason.MAX_TOKENS) {
                    yield { type: "incomplete", reason: "max_tokens" };
                } else if (INCOMPLETE_FINISH_REASONS.has(finish)) {
                    yield { type: "incomplete", reason: String(finish).toLowerCase() };
                }
            }
        }

        const rem = flushThought();
        if (rem) yield rem;
        if (!sawTerminal) {
            throw new DriverError(
                "driver.stream_interrupted",
                "Google Gemini stream ended before finishReason",
                true,
            );
        }
        if (lastUsage) {
            yield makeUsageChunk(
                lastUsage.promptTokenCount ?? 0,
                (lastUsage.candidatesTokenCount ?? 0) + (lastUsage.thoughtsTokenCount ?? 0),
                posNum(lastUsage.cachedContentTokenCount),
            );
        }
        yield { type: "done" };
    }
}
