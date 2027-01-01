import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
    parseCompactTokenCount,
    parsePiMessageUsage,
    parsePiModelsOutput,
    PiDriver,
    PiHandle,
    splitPiModelId,
} from "../src/index.js";

describe("driver-pi", () => {
    it("exposes dedicated pi driver kind", () => {
        const driver = new PiDriver();
        assert.equal(driver.kind, "pi");
    });

    it("parses pi --list-models table output", () => {
        const stdout = [
            "provider  model                context  max-out  thinking  images",
            "aromatic  deepseek-v4.1-flash  350K     128K     yes       no",
            "deepseek  deepseek-flash       1M       384K     yes       yes",
            "local     Qwen4-Heretic-v2     262.1K   16.4K    no        no",
        ].join("\n");
        const models = parsePiModelsOutput(stdout);
        assert.equal(models.length, 3);
        assert.equal(models[0]?.id, "aromatic/deepseek-v4.1-flash");
        assert.equal(models[0]?.contextWindow, 350_000);
        assert.ok((models[0]?.reasoningLevels?.length ?? 0) > 0);
        assert.equal(models[1]?.contextWindow, 1_000_000);
        assert.equal(models[2]?.contextWindow, 262_100);
        assert.equal(models[2]?.reasoningLevels, undefined);
    });

    it("splits provider/modelId and parses compact token counts & usage", () => {
        assert.deepEqual(splitPiModelId("openai/gpt-6"), {
            provider: "openai",
            modelId: "gpt-6",
        });
        assert.deepEqual(splitPiModelId("gpt-6"), { modelId: "gpt-6" });
        assert.equal(parseCompactTokenCount("1.5M"), 1_500_000);
        const usage = parsePiMessageUsage(
            { usage: { input: 100, output: 40, cacheRead: 25, totalTokens: 165 } },
            200_000,
        );
        assert.deepEqual(usage, {
            inputTokens: 125,
            outputTokens: 40,
            cachedTokens: 25,
            totalTokens: 165,
            contextWindow: 200_000,
        });
    });

    it("streams text, reasoning, tool calls, and usage over pi --mode rpc NDJSON", async () => {
        const dir = mkdtempSync(join(tmpdir(), "pi-driver-test-"));
        const mockScript = join(dir, "mock-pi.mjs");
        writeFileSync(
            mockScript,
            `#!${process.execPath}
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
    const cmd = JSON.parse(line);
    if (cmd.type === "get_state") {
        send({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionId: "pi-sess-1", model: { id: "m1", provider: "p1", contextWindow: 128000 } } });
    } else if (cmd.type === "prompt") {
        send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
        send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "plan..." } });
        send({ type: "tool_execution_start", toolCallId: "tc1", toolName: "read", args: { path: "a.ts" } });
        send({ type: "tool_execution_end", toolCallId: "tc1", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hello from Pi" } });
        send({ type: "message_end", message: { role: "assistant", usage: { input: 50, output: 12, totalTokens: 62 } } });
        send({ type: "agent_settled", aborted: false });
    } else if (cmd.type === "abort") {
        send({ id: cmd.id, type: "response", command: "abort", success: true });
    }
});
`,
            "utf8",
        );
        chmodSync(mockScript, 0o755);

        try {
            const handle = await PiHandle.open({
                sessionId: "sess-1",
                threadId: "thread-1",
                instanceConfig: {
                    id: "pi-test",
                    name: "Pi Test",
                    kind: "pi",
                    enabled: true,
                    command: mockScript,
                    args: [],
                    models: [],
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                },
                cwd: dir,
                executionMode: "local-hybrid",
                approvalProfile: "auto",
            });
            assert.equal(handle.externalSessionId, "pi-sess-1");

            let text = "";
            let reasoning = "";
            const tools: string[] = [];
            const outcome = await handle.send(
                { turnId: "t1", prompt: "hi" },
                {
                    onTextDelta: (d) => {
                        text += d;
                    },
                    onReasoningDelta: (d) => {
                        reasoning += d;
                    },
                    onToolCall: (c) => {
                        tools.push(`call:${c.toolName}`);
                    },
                    onToolResult: (r) => {
                        tools.push(`result:${r.toolName}:${r.output}`);
                    },
                },
                new AbortController().signal,
            );
            assert.equal(outcome.status, "completed");
            assert.equal(text, "Hello from Pi");
            assert.equal(reasoning, "plan...");
            assert.deepEqual(tools, ["call:read", "result:read:ok"]);
            assert.equal(outcome.usage?.inputTokens, 50);
            assert.equal(outcome.usage?.contextWindow, 128_000);
            await handle.close();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
