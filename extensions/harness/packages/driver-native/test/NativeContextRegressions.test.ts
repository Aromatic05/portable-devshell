import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { DriverEventSink, DriverToolExecutor } from "@portable-devshell/harness-driver-core";

import {
    NativeSession,
    type ModelChannel,
    type ModelStreamChunk,
    type ModelStreamRequest,
    type NativeMessage,
} from "../src/index.js";

function makeSink(): DriverEventSink {
    return {
        onTextDelta() {},
        onToolCall() {},
        onToolResult() {},
    };
}

describe("driver-native real incident regressions (R14)", () => {
    it("R14a: aborted partial stream never leaks half-sentence into next turn context", async () => {
        const seenRequests: (readonly NativeMessage[])[] = [];
        let callCount = 0;

        const channel: ModelChannel = {
            async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
                callCount += 1;
                seenRequests.push(req.messages.map((m) => ({ ...m })));
                if (callCount === 1) {
                    yield { type: "text_delta", delta: "Half-written broken answer" };
                    // Wait until aborted mid-stream without emitting "done"
                    await new Promise<void>((resolve) => {
                        if (req.signal.aborted) return resolve();
                        req.signal.addEventListener("abort", () => resolve(), { once: true });
                    });
                    return;
                }
                yield { type: "text_delta", delta: "Clean second reply" };
                yield { type: "done" };
            },
        };

        const session = new NativeSession({
            threadId: "thr_r14a",
            channel,
            model: "test-model",
            approvalProfile: "auto",
        });

        const ac1 = new AbortController();
        const turn1 = session.send(
            { turnId: "trn_1", prompt: "First prompt that gets aborted" },
            {
                ...makeSink(),
                onTextDelta() {
                    ac1.abort();
                },
            },
            ac1.signal,
        );
        const out1 = await turn1;
        assert.equal(out1.status, "aborted");

        const out2 = await session.send(
            { turnId: "trn_2", prompt: "Second prompt" },
            makeSink(),
            new AbortController().signal,
        );
        assert.equal(out2.status, "completed");
        assert.equal(seenRequests.length, 2);

        const req2Messages = seenRequests[1]!;
        const serialized = JSON.stringify(req2Messages);
        assert.equal(
            serialized.includes("Half-written broken answer"),
            false,
            "aborted partial text must not appear in next turn messages",
        );
        assert.equal(
            req2Messages.some((m) => m.role === "assistant"),
            false,
            "aborted turn must not persist a partial assistant message",
        );
    });

    it("R14b: sequential tool calls remain separate 1:1 assistant->tool pairs across snapshot restore", async () => {
        const seenRequests: (readonly NativeMessage[])[] = [];
        let step = 0;

        const channel: ModelChannel = {
            async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
                step += 1;
                seenRequests.push(req.messages.map((m) => ({ ...m })));
                if (step === 1) {
                    yield {
                        type: "tool_call",
                        id: "call_1",
                        name: "read_file",
                        arguments: { path: "package.json" },
                    };
                    yield { type: "done" };
                    return;
                }
                if (step === 2) {
                    yield {
                        type: "tool_call",
                        id: "call_2",
                        name: "read_file",
                        arguments: { path: "README.md" },
                    };
                    yield { type: "done" };
                    return;
                }
                yield { type: "text_delta", delta: "Done reading both files." };
                yield { type: "done" };
            },
        };

        const toolExecutor: DriverToolExecutor = {
            listTools() {
                return [
                    {
                        name: "read_file",
                        description: "Read file",
                        inputSchema: {
                            type: "object",
                            properties: { path: { type: "string" } },
                            required: ["path"],
                        },
                    },
                ];
            },
            async callTool(name, input) {
                return { output: `content of ${JSON.stringify(input)} via ${name}` };
            },
        };

        const session1 = new NativeSession({
            threadId: "thr_r14b",
            channel,
            model: "test-model",
            approvalProfile: "auto",
            toolExecutor,
        });

        const out1 = await session1.send(
            { turnId: "trn_1", prompt: "Read package.json then README.md" },
            makeSink(),
            new AbortController().signal,
        );
        assert.equal(out1.status, "completed");

        // Simulate restart: snapshot context and restore into a brand new NativeSession
        const snap = session1.getContextSnapshot();
        const restored = new NativeSession({
            threadId: "thr_r14b",
            channel,
            model: "test-model",
            approvalProfile: "auto",
            toolExecutor,
            initialContext: snap,
        });

        const out2 = await restored.send(
            { turnId: "trn_2", prompt: "Now summarize" },
            makeSink(),
            new AbortController().signal,
        );
        assert.equal(out2.status, "completed");

        const restoredHistory = seenRequests.at(-1)!;
        const assistantToolMsgs = restoredHistory.filter(
            (m) => m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0,
        );
        assert.equal(
            assistantToolMsgs.length,
            2,
            "sequential tool calls must remain two distinct assistant messages after restart",
        );
        assert.deepEqual(
            assistantToolMsgs.map((m) => m.toolCalls!.map((tc) => tc.id)),
            [["call_1"], ["call_2"]],
        );
    });
});
