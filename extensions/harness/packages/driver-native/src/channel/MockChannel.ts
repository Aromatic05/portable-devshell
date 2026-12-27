import * as Core from "@portable-devshell/harness-driver-core";

import * as E from "../ModelErrors.js";
import {
    ABORT_MSG,
    DONE_CHUNK,
    makeToolCallChunk,
    thkChunk,
    txtChunk,
    usageChunk,
    type ModelChannel,
    type ModelStreamChunk,
    type ModelStreamRequest,
} from "./Types.js";

export interface MockModelChannelOptions {
    turns?: readonly (readonly ModelStreamChunk[])[];
    chunkDelayMs?: number;
}

export class MockModelChannel implements ModelChannel {
    private readonly scriptedTurns?: readonly (readonly ModelStreamChunk[])[];
    private readonly chunkDelayMs: number;
    private turnIndex = 0;
    readonly recordedRequests: ModelStreamRequest[] = [];

    constructor(options: MockModelChannelOptions = {}) {
        this.scriptedTurns = options.turns;
        this.chunkDelayMs = options.chunkDelayMs ?? 0;
    }

    async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        this.recordedRequests.push({
            ...req,
            messages: req.messages.map((m) => ({
                ...m,
                ...Core.compactObj({
                    contentParts: m.contentParts && [...m.contentParts],
                    thinkingBlocks: m.thinkingBlocks && [...m.thinkingBlocks],
                    toolCalls: m.toolCalls?.map((tc) => ({ ...tc })),
                }),
            })),
            tools: [...req.tools],
        });
        const chunks = this.scriptedTurns
            ? (this.scriptedTurns[this.turnIndex++] ?? [DONE_CHUNK])
            : this.generateInteractiveChunks(req);
        for (const chunk of chunks) {
            if (req.signal.aborted) throw E.createAbortError(req.signal, ABORT_MSG);
            if (this.chunkDelayMs > 0)
                await E.sleepWithAbort(this.chunkDelayMs, req.signal, ABORT_MSG);
            if (req.signal.aborted) throw E.createAbortError(req.signal, ABORT_MSG);
            yield chunk;
        }
    }

    private generateInteractiveChunks(req: ModelStreamRequest): ModelStreamChunk[] {
        const last = req.messages[req.messages.length - 1];
        const prompt =
            [...req.messages]
                .reverse()
                .find((m) => m.role === "user")
                ?.content.trim() ?? "";
        const meta = [
            req.approvalProfile && `mode=${req.approvalProfile}`,
            req.reasoningEffort && `effort=${req.reasoningEffort}`,
        ].filter(Boolean);
        const tag = meta.length ? ` [${meta.join(", ")}]` : "";
        const tok = (min: number, len: number) => Math.max(min, Math.ceil(len / 4));
        const turn = (th: string, main: ModelStreamChunk, i: number, o: number) => [
            thkChunk(th),
            main,
            usageChunk(i, o),
            DONE_CHUNK,
        ];
        if (last?.role === "tool") {
            const summary = `Tool result (${last.toolCallId ?? "call"}): ${last.content}`;
            return turn(
                `Reviewing tool output before responding${tag}.`,
                txtChunk(summary),
                tok(16, prompt.length),
                tok(8, summary.length),
            );
        }
        const dir = /^\/tool\s+([A-Za-z0-9._-]+)(?:\s+([\s\S]+))?$/u.exec(prompt);
        const matched = dir ? req.tools.find((t) => t.name === dir[1]) : undefined;
        if (dir && matched)
            return turn(
                `Invoking requested tool "${matched.name}" in mock mode${tag}.`,
                makeToolCallChunk(
                    `mock_call_${this.recordedRequests.length}`,
                    matched.name,
                    dir[2] ?? "{}",
                ),
                tok(12, prompt.length),
                16,
            );
        const reply = `[mock:${req.model}]${tag}${req.tools.length ? ` (${req.tools.length} tools available)` : ""} ${prompt || "Ready."}`;
        return turn(
            `Generating deterministic mock response${tag}.`,
            txtChunk(reply),
            tok(10, prompt.length),
            tok(6, reply.length),
        );
    }
}
