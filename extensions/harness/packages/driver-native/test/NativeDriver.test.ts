import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type {
    AttachmentRecord,
    DriverInstanceConfig,
    JsonObject,
    MemoryRecord,
    ReasoningEffort,
    StepItem,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import type { DriverToolDescriptor, DriverTurnEvent } from "@portable-devshell/harness-driver-core";

import {
    AnthropicMessagesChannel,
    compileContext,
    NATIVE_DRIVER_CAPABILITIES,
    NativeDriver,
    OpenAiResponsesChannel,
    parseSseStream,
    runReplayScenario,
    summarizeForCompaction,
    type FetchLike,
    type ModelStreamChunk,
} from "../src/index.js";

function createSseResponse(chunks: readonly string[], status = 200): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) {
                controller.enqueue(encoder.encode(chunk));
            }
            controller.close();
        },
    });
    return new Response(stream, {
        status,
        headers: { "content-type": "text/event-stream" },
    });
}

function makeThread(id = "thread-test-1"): ThreadRecord {
    const now = "2026-01-01T00:00:00.000Z";
    return {
        id,
        sid: "tst001",
        projectId: "proj-1",
        path: "/tst001/main",
        origin: "user",
        lifecycle: "alive",
        runState: "running",
        driverInstanceId: "native-1",
        driverKind: "native",
        model: "mock-native-1",
        executionMode: "devshell-strict",
        target: { instance: "local", path: "/repo" },
        title: "Test Thread",
        pendingApprovalCount: 0,
        createdAt: now,
        updatedAt: now,
    };
}

describe("ContextCompiler", () => {
    const memories: readonly MemoryRecord[] = [
        {
            id: "mem-1",
            scope: "project",
            projectId: "proj-1",
            key: "coding-style",
            title: "Strict TypeScript",
            content: "Never use any. Always use .js extensions on relative imports.",
            tags: ["typescript", "esm"],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        },
    ];

    it("maintains stable prefix ordering across turns for prompt caching", () => {
        const turn1History: readonly StepItem[] = [
            {
                kind: "user_message",
                id: "u1",
                threadId: "t1",
                turnId: "turn-1",
                seq: 1,
                text: "Inspect the repository",
                createdAt: "2026-01-01T00:00:00.000Z",
            },
        ];

        const turn2History: readonly StepItem[] = [
            ...turn1History,
            {
                kind: "assistant_message",
                id: "a1",
                threadId: "t1",
                turnId: "turn-1",
                seq: 2,
                text: "Repository inspected.",
                createdAt: "2026-01-01T00:00:01.000Z",
            },
            {
                kind: "user_message",
                id: "u2",
                threadId: "t1",
                turnId: "turn-2",
                seq: 3,
                text: "Run unit tests next.",
                createdAt: "2026-01-01T00:00:02.000Z",
            },
        ];

        const compiled1 = compileContext(turn1History, {
            projectInstructions: "Follow INV-7 strictly.",
            memorySnippets: memories,
            compactionSummary: "Earlier setup completed.",
        });
        const compiled2 = compileContext(turn2History, {
            projectInstructions: "Follow INV-7 strictly.",
            memorySnippets: memories,
            compactionSummary: "Earlier setup completed.",
        });

        // Slots [1. System & instructions], [2. Memory], [3. Compaction summary] must match verbatim.
        assert.deepEqual(compiled1.messages.slice(0, 3), compiled2.messages.slice(0, 3));
        assert.equal(compiled1.messages[0].role, "system");
        assert.match(compiled1.messages[0].content, /Follow INV-7 strictly\./);
        assert.equal(compiled1.messages[1].role, "system");
        assert.match(compiled1.messages[1].content, /\[project\/coding-style\] Strict TypeScript/);
        assert.equal(compiled1.messages[2].role, "system");
        assert.equal(compiled1.messages[2].content, "Earlier setup completed.");
        assert.equal(compiled2.messages[3].role, "user");
        assert.equal(compiled2.messages[4].role, "assistant");
        assert.equal(compiled2.messages[5].role, "user");
    });

    it("compacts older history when exceeding maxCharBudget without mutating source items", () => {
        const items: StepItem[] = [
            {
                kind: "user_message",
                id: "u1",
                threadId: "t1",
                turnId: "turn-1",
                seq: 1,
                text: `First large user prompt: ${"A".repeat(300)}`,
                createdAt: "2026-01-01T00:00:00.000Z",
            },
            {
                kind: "tool_call",
                id: "tc1",
                threadId: "t1",
                turnId: "turn-1",
                seq: 2,
                callId: "call-1",
                toolName: "ds_bash_run",
                source: "bridge",
                input: { command: "ls -la" },
                status: "completed",
                output: `Big stdout: ${"B".repeat(300)}`,
                createdAt: "2026-01-01T00:00:01.000Z",
            },
            {
                kind: "assistant_message",
                id: "a1",
                threadId: "t1",
                turnId: "turn-1",
                seq: 3,
                text: `Detailed analysis: ${"C".repeat(300)}`,
                createdAt: "2026-01-01T00:00:02.000Z",
            },
            {
                kind: "user_message",
                id: "u2",
                threadId: "t1",
                turnId: "turn-2",
                seq: 4,
                text: "Latest concise question",
                createdAt: "2026-01-01T00:00:03.000Z",
            },
        ];

        // Freeze every object and the array to prove INV-7 immutability.
        const frozenHistory = Object.freeze(items.map((item) => Object.freeze({ ...item })));
        const snapshotBefore = JSON.stringify(frozenHistory);

        const result = compileContext(frozenHistory, {
            maxCharBudget: 450,
            memorySnippets: memories,
        });

        assert.equal(JSON.stringify(frozenHistory), snapshotBefore);
        assert.ok(result.compactedCount > 0, "expected older items to be compacted");
        assert.ok(result.compactionSummary);
        assert.match(result.compactionSummary, /\[Compacted History Summary:/);

        // Compaction summary appears in slot 3 (after system & memory, before recent verbatim).
        assert.equal(result.messages[0].role, "system");
        assert.equal(result.messages[1].role, "system");
        assert.equal(result.messages[2].role, "system");
        assert.equal(result.messages[2].content, result.compactionSummary);

        // Most recent item remains verbatim at the end.
        const lastMessage = result.messages[result.messages.length - 1];
        assert.equal(lastMessage.role, "user");
        assert.equal(lastMessage.content, "Latest concise question");
    });

    it("produces deterministic structured compaction summaries", () => {
        const summary = summarizeForCompaction([
            {
                kind: "user_message",
                id: "u1",
                threadId: "t1",
                turnId: "turn-1",
                seq: 1,
                text: "Fix login bug",
                createdAt: "2026-01-01T00:00:00.000Z",
            },
            {
                kind: "tool_call",
                id: "tc1",
                threadId: "t1",
                turnId: "turn-1",
                seq: 2,
                callId: "c1",
                toolName: "ds_file_read",
                source: "bridge",
                input: { path: "src/auth.ts" },
                status: "completed",
                output: "export function login() {}",
                createdAt: "2026-01-01T00:00:01.000Z",
            },
        ]);

        assert.match(summary, /\[Compacted History Summary: 2 earlier items\]/);
        assert.match(summary, /- User: Fix login bug/);
        assert.match(summary, /- Tool ds_file_read \(completed\): output=export function login/);
    });

    it("respects keepRecentItems, caps compaction summary length, avoids leading assistant/tool role, and checks last user_message in turn", () => {
        const items: StepItem[] = [
            {
                kind: "user_message",
                id: "u1",
                threadId: "t1",
                turnId: "turn-1",
                seq: 1,
                text: `Prompt 1 ${"X".repeat(220)}`,
                createdAt: "2026-01-01T00:00:00.000Z",
            },
            {
                kind: "assistant_message",
                id: "a1",
                threadId: "t1",
                turnId: "turn-1",
                seq: 2,
                text: `Answer 1 ${"Y".repeat(220)}`,
                createdAt: "2026-01-01T00:00:01.000Z",
            },
            {
                kind: "user_message",
                id: "u2",
                threadId: "t1",
                turnId: "turn-2",
                seq: 3,
                text: "Prompt 2",
                createdAt: "2026-01-01T00:00:02.000Z",
            },
            {
                kind: "tool_call",
                id: "tc2",
                threadId: "t1",
                turnId: "turn-2",
                seq: 4,
                callId: "c2",
                toolName: "ds_bash_run",
                source: "bridge",
                input: { command: "pwd" },
                status: "completed",
                output: "/repo",
                createdAt: "2026-01-01T00:00:03.000Z",
            },
            {
                kind: "assistant_message",
                id: "a2",
                threadId: "t1",
                turnId: "turn-2",
                seq: 5,
                text: "Answer 2",
                createdAt: "2026-01-01T00:00:04.000Z",
            },
            {
                kind: "user_message",
                id: "u3",
                threadId: "t1",
                turnId: "turn-3",
                seq: 6,
                text: "Current turn question",
                createdAt: "2026-01-01T00:00:05.000Z",
            },
            {
                kind: "system_notice",
                id: "n3",
                threadId: "t1",
                turnId: "turn-3",
                seq: 7,
                level: "info",
                text: "Tool ready",
                createdAt: "2026-01-01T00:00:06.000Z",
            },
        ];

        // 1) Respect keepRecentItems=5 (keeps items 2..6 starting at u2, compacts 0..1)
        const keptFive = compileContext(items, {
            maxCharBudget: 420,
            keepRecentItems: 5,
            maxSummaryChars: 140,
            currentInput: "Current turn question",
            currentTurnId: "turn-3",
        });
        assert.equal(keptFive.compactedCount, 2);
        assert.ok(keptFive.compactionSummary);
        assert.ok(keptFive.compactionSummary.length <= 140);
        const firstNonSystemFive = keptFive.messages.find((m) => m.role !== "system");
        assert.equal(firstNonSystemFive?.role, "user");
        assert.equal(firstNonSystemFive?.content, "Prompt 2");
        // Current turn user_message was already in turn-3 before system_notice -> must NOT duplicate
        const currentInputMatches = keptFive.messages.filter(
            (m) => m.role === "user" && m.content === "Current turn question",
        );
        assert.equal(currentInputMatches.length, 1);

        // 2) Post-compaction messages never start with assistant or tool role
        const avoidLeadingAssistant = compileContext(items, {
            maxCharBudget: 400,
            keepRecentItems: 3, // lands on assistant_message a2 -> must advance past a2 to u3
            maxSummaryChars: 120,
        });
        const firstNonSystem = avoidLeadingAssistant.messages.find((m) => m.role !== "system");
        assert.equal(firstNonSystem?.role, "user");
        assert.equal(firstNonSystem?.content, "Current turn question");

        // 3) summarizeForCompaction strictly respects maxSummaryChars
        const capped = summarizeForCompaction(items, 90);
        assert.ok(capped.length <= 90);
    });

    it("injects plan-mode read-only instruction and formats user attachments cleanly", () => {
        const attachments: readonly AttachmentRecord[] = [
            {
                id: "att-1",
                name: "diagram.png",
                mimeType: "image/png",
                size: 4096,
                path: "/tmp/diagram.png",
            },
            {
                id: "att-2",
                name: "spec.md",
                mimeType: "text/markdown",
                size: 1024,
            },
        ];

        const compiled = compileContext([], {
            approvalProfile: "plan",
            currentInput: "Review the architecture",
            currentTurnId: "turn-plan-1",
            attachments,
        });

        assert.equal(compiled.messages[0].role, "system");
        assert.match(compiled.messages[0].content, /Plan Mode \(Read-Only\)/);
        assert.match(compiled.messages[0].content, /read-only planning mode/i);

        const userMsg = compiled.messages[compiled.messages.length - 1];
        assert.equal(userMsg.role, "user");
        assert.match(userMsg.content, /^Review the architecture/);
        assert.match(
            userMsg.content,
            /\[Attachments: diagram\.png \(image\/png, 4096 bytes, path=\/tmp\/diagram\.png\); spec\.md \(text\/markdown, 1024 bytes\)\]/,
        );
    });
});

describe("NativeDriver & Replay", () => {
    const readTool: DriverToolDescriptor = {
        name: "ds_file_read",
        description: "Read a file",
        inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
        },
        source: "bridge",
    };

    it("executes a multi-step tool loop deterministically via Replay", async () => {
        const replay = await runReplayScenario({
            name: "multi-step-tool",
            inputText: "Check version in package.json",
            scriptedTurns: [
                [
                    { type: "thinking_delta", delta: "Need to read package.json first." },
                    {
                        type: "tool_call",
                        id: "call_read_1",
                        name: "ds_file_read",
                        arguments: { path: "package.json" },
                    },
                    { type: "usage", inputTokens: 120, outputTokens: 25, cachedTokens: 60 },
                    { type: "done" },
                ],
                [
                    { type: "thinking_delta", delta: "Found version 1.4.2." },
                    { type: "text_delta", delta: "The package version is " },
                    { type: "text_delta", delta: "1.4.2." },
                    { type: "usage", inputTokens: 180, outputTokens: 15, cachedTokens: 100 },
                    { type: "done" },
                ],
            ],
            tools: [
                {
                    descriptor: readTool,
                    handler: (input) => {
                        const obj = input as JsonObject;
                        return {
                            output: `{"name":"portable-devshell","version":"1.4.2","path":${JSON.stringify(obj.path)}}`,
                        };
                    },
                },
            ],
        });

        assert.equal(replay.result.status, "completed");
        assert.equal(replay.result.assistantText, "The package version is 1.4.2.");
        assert.deepEqual(replay.result.tokenUsage, {
            inputTokens: 300,
            outputTokens: 40,
            cachedTokens: 160,
        });

        assert.equal(replay.toolInvocations.length, 1);
        assert.equal(replay.toolInvocations[0].name, "ds_file_read");
        assert.deepEqual(replay.toolInvocations[0].input, { path: "package.json" });

        assert.equal(replay.modelRequests.length, 2);
        const secondReqRoles = replay.modelRequests[1].messages.map((msg) => msg.role);
        assert.ok(secondReqRoles.includes("tool"));

        const eventTypes = replay.events.map((event) => event.type);
        assert.ok(eventTypes.includes("thinking_delta"));
        assert.ok(eventTypes.includes("tool_start"));
        assert.ok(eventTypes.includes("tool_end"));
        assert.ok(eventTypes.includes("assistant_delta"));
        assert.ok(eventTypes.includes("token_usage"));
    });

    it("injects live mid-run steer guidance between tool steps", async () => {
        const replay = await runReplayScenario({
            name: "mid-run-steer",
            inputText: "Inspect config and summarize",
            scriptedTurns: [
                [
                    {
                        type: "tool_call",
                        id: "call_1",
                        name: "ds_file_read",
                        arguments: { path: "config.json" },
                    },
                    { type: "done" },
                ],
                [
                    {
                        type: "text_delta",
                        delta: "Short JSON summary as steered.",
                    },
                    { type: "done" },
                ],
            ],
            tools: [
                {
                    descriptor: readTool,
                    handler: () => ({ output: '{"port":3000}' }),
                },
            ],
            steers: [
                {
                    afterToolCall: 1,
                    message: "Keep the final answer to one short sentence.",
                },
            ],
        });

        assert.equal(replay.result.status, "completed");
        assert.equal(replay.result.assistantText, "Short JSON summary as steered.");
        assert.equal(replay.modelRequests.length, 2);

        const secondMessages = replay.modelRequests[1].messages;
        const steerMessage = secondMessages.find(
            (msg) =>
                msg.role === "user" &&
                msg.content.includes("Keep the final answer to one short sentence."),
        );
        assert.ok(steerMessage, "expected steered guidance to be injected before step 2");
    });

    it("aborts cleanly mid-stream", async () => {
        const controller = new AbortController();

        const replayPromise = runReplayScenario({
            name: "abort-mid-stream",
            inputText: "Write a long answer",
            chunkDelayMs: 25,
            signal: controller.signal,
            scriptedTurns: [
                [
                    { type: "text_delta", delta: "Part 1... " },
                    { type: "text_delta", delta: "Part 2... " },
                    { type: "text_delta", delta: "Part 3... " },
                    { type: "text_delta", delta: "Part 4... " },
                    { type: "done" },
                ],
            ],
        });

        setTimeout(() => controller.abort(), 40);
        const replay = await replayPromise;

        assert.equal(replay.result.status, "aborted");
        const emittedText = replay.events
            .filter(
                (event): event is Extract<DriverTurnEvent, { type: "assistant_delta" }> =>
                    event.type === "assistant_delta",
            )
            .map((event) => event.delta)
            .join("");
        assert.ok(emittedText.length < "Part 1... Part 2... Part 3... Part 4... ".length);
    });

    it("enforces tool approval interception when denied", async () => {
        const replay = await runReplayScenario({
            name: "approval-deny",
            inputText: "Delete file",
            requireApprovalForTools: ["ds_file_read"],
            approvalDecision: "deny",
            scriptedTurns: [
                [
                    {
                        type: "tool_call",
                        id: "call_denied",
                        name: "ds_file_read",
                        arguments: { path: "secret.txt" },
                    },
                    { type: "done" },
                ],
                [
                    { type: "text_delta", delta: "Understood, skipping denied tool." },
                    { type: "done" },
                ],
            ],
            tools: [
                {
                    descriptor: readTool,
                    handler: () => ({ output: "SHOULD_NOT_RUN" }),
                },
            ],
        });

        assert.equal(replay.result.status, "completed");
        assert.equal(replay.toolInvocations.length, 0);
        const toolEnd = replay.events.find(
            (event): event is Extract<DriverTurnEvent, { type: "tool_end" }> =>
                event.type === "tool_end",
        );
        assert.ok(toolEnd?.error);
        assert.match(toolEnd.error, /denied/i);
    });

    it("supports built-in mock protocol interactive echo, tool simulation, probe, and rollback", async () => {
        const driver = new NativeDriver();
        const instance: DriverInstanceConfig = {
            id: "native-mock",
            name: "Offline Mock",
            driver: "native",
            enabled: true,
            model: "mock-native-1",
            apiProtocol: "mock",
        };

        const health = await driver.probe(instance);
        assert.equal(health.available, true);

        const thread = makeThread("thread-mock-1");
        assert.equal(await driver.rollbackConversation(instance, thread, "turn-0"), true);

        const events: DriverTurnEvent[] = [];
        const result = await driver.runTurn(instance, {
            thread,
            turnId: "turn-mock-1",
            inputText: '/tool ds_file_read {"path":"README.md"}',
            mode: "followUp",
            history: [],
            toolExecutor: {
                listTools: async () => [readTool],
                callTool: async (_name, input) => ({
                    output: `contents of ${JSON.stringify(input)}`,
                }),
            },
            requestApproval: async () => "approve",
            emit: (event) => events.push(event),
            signal: new AbortController().signal,
        });

        assert.equal(result.status, "completed");
        assert.match(result.assistantText ?? "", /Tool result/);
        assert.match(result.assistantText ?? "", /README\.md/);
        assert.ok(events.some((event) => event.type === "tool_start"));
        assert.ok(events.some((event) => event.type === "tool_end"));
    });

    it("does not fall back to ambient API keys when instance.envKeys is explicitly provided", async () => {
        const driver = new NativeDriver({
            env: {
                OPENAI_API_KEY: "ambient-openai-secret",
                ANTHROPIC_API_KEY: "ambient-anthropic-secret",
            },
        });

        const probeOpenAi = await driver.probe({
            id: "native-explicit-env",
            name: "Explicit Env",
            driver: "native",
            enabled: true,
            apiProtocol: "openai-responses",
            envKeys: ["CUSTOM_OPENAI_KEY"],
        });
        assert.equal(probeOpenAi.available, false);

        const probeAnthropic = await driver.probe({
            id: "native-explicit-ant",
            name: "Explicit Ant",
            driver: "native",
            enabled: true,
            apiProtocol: "anthropic-messages",
            envKeys: ["CUSTOM_ANTHROPIC_KEY"],
        });
        assert.equal(probeAnthropic.available, false);
    });

    it("passes abort signal to approval, re-checks abort before tool execution, and always emits tool_end on mid-tool abort", async () => {
        let approvalSignal: AbortSignal | undefined;
        let toolExecuted = false;
        const controller = new AbortController();

        const driver = new NativeDriver({
            requireApprovalForTools: ["ds_file_read"],
            channelFactory: () => ({
                async *stream() {
                    yield {
                        type: "tool_call",
                        id: "call_abort_approval",
                        name: "ds_file_read",
                        arguments: { path: "a.ts" },
                    };
                    yield { type: "done" };
                },
            }),
        });

        const events: DriverTurnEvent[] = [];
        const result = await driver.runTurn(
            {
                id: "native-1",
                name: "Native",
                driver: "native",
                enabled: true,
                apiProtocol: "mock",
            },
            {
                thread: makeThread("thread-abort-approval"),
                turnId: "turn-abort-1",
                inputText: "read",
                mode: "followUp",
                history: [],
                toolExecutor: {
                    listTools: async () => [readTool],
                    callTool: async () => {
                        toolExecuted = true;
                        return { output: "should not run" };
                    },
                },
                requestApproval: async (req) => {
                    approvalSignal = req.signal;
                    controller.abort();
                    return "approve";
                },
                emit: (event) => events.push(event),
                signal: controller.signal,
            },
        );

        assert.equal(result.status, "aborted");
        assert.ok(approvalSignal);
        assert.equal(approvalSignal.aborted, true);
        assert.equal(toolExecuted, false);
        assert.ok(
            events.some(
                (e) =>
                    e.type === "tool_end" &&
                    e.callId === "call_abort_approval" &&
                    e.error === "Aborted",
            ),
        );
    });

    it("emits tool_end with Aborted if aborted mid-tool and aborts pre-existing active run on same thread", async () => {
        const thread = makeThread("thread-overlap");
        let firstToolAborted = false;
        let releaseFirstRun!: () => void;
        const firstRunStarted = new Promise<void>((resolve) => {
            releaseFirstRun = resolve;
        });

        let callCount = 0;
        const driver = new NativeDriver({
            channelFactory: () => ({
                async *stream() {
                    callCount += 1;
                    if (callCount === 1) {
                        yield {
                            type: "tool_call",
                            id: "call_slow_1",
                            name: "ds_file_read",
                            arguments: { path: "slow.ts" },
                        };
                        yield { type: "done" };
                    } else {
                        yield { type: "text_delta", delta: "Second run completed" };
                        yield { type: "done" };
                    }
                },
            }),
        });

        const firstEvents: DriverTurnEvent[] = [];
        const firstPromise = driver.runTurn(
            {
                id: "native-1",
                name: "Native",
                driver: "native",
                enabled: true,
                apiProtocol: "mock",
            },
            {
                thread,
                turnId: "turn-1",
                inputText: "run 1",
                mode: "followUp",
                history: [],
                toolExecutor: {
                    listTools: async () => [readTool],
                    callTool: async (_name, _input, signal) => {
                        releaseFirstRun();
                        await new Promise<void>((_resolve, reject) => {
                            signal.addEventListener(
                                "abort",
                                () => {
                                    firstToolAborted = true;
                                    const err = new Error("Aborted");
                                    err.name = "AbortError";
                                    reject(err);
                                },
                                { once: true },
                            );
                        });
                        return { output: "never" };
                    },
                },
                requestApproval: async () => "approve",
                emit: (event) => firstEvents.push(event),
                signal: new AbortController().signal,
            },
        );

        await firstRunStarted;

        // Starting a second run on the same thread defensively aborts the first active run.
        const secondResult = await driver.runTurn(
            {
                id: "native-1",
                name: "Native",
                driver: "native",
                enabled: true,
                apiProtocol: "mock",
            },
            {
                thread,
                turnId: "turn-2",
                inputText: "run 2",
                mode: "followUp",
                history: [],
                requestApproval: async () => "approve",
                emit: () => {},
                signal: new AbortController().signal,
            },
        );

        const firstResult = await firstPromise;
        assert.equal(firstToolAborted, true);
        assert.equal(firstResult.status, "aborted");
        assert.ok(
            firstEvents.some(
                (e) => e.type === "tool_end" && e.callId === "call_slow_1" && e.error === "Aborted",
            ),
        );
        assert.equal(secondResult.status, "completed");
        assert.equal(secondResult.assistantText, "Second run completed");
    });

    it("probe() declares honest capabilities, modes, reasoningLevels, and modelDescriptors including custom models", async () => {
        assert.equal(NATIVE_DRIVER_CAPABILITIES.planMode, true);
        assert.equal(NATIVE_DRIVER_CAPABILITIES.reasoningEffort, true);
        assert.equal(NATIVE_DRIVER_CAPABILITIES.availableCommands, true);
        assert.equal(NATIVE_DRIVER_CAPABILITIES.vision, true);

        const driver = new NativeDriver();
        const health = await driver.probe({
            id: "native-rich",
            name: "Native Rich",
            driver: "native",
            enabled: true,
            apiProtocol: "mock",
            models: ["gpt-5.4", "my-local-qwen"],
        });

        assert.equal(health.available, true);
        assert.deepEqual(health.modes, ["plan", "supervised", "workspace-auto", "full-auto"]);
        assert.deepEqual(health.reasoningLevels, ["none", "low", "medium", "high", "xhigh", "max"]);
        assert.ok(health.modelDescriptors);

        const byId = new Map(health.modelDescriptors.map((d) => [d.id, d]));
        assert.equal(byId.get("native-mock")?.contextWindow, 128_000);
        assert.deepEqual(byId.get("native-mock")?.reasoningLevels, ["low", "medium", "high"]);
        assert.equal(byId.get("native-mock")?.defaultEffort, "medium");

        assert.equal(byId.get("gpt-5.4")?.contextWindow, 400_000);
        assert.deepEqual(byId.get("gpt-5.4")?.reasoningLevels, ["low", "medium", "high", "xhigh"]);
        assert.equal(byId.get("gpt-5.4")?.defaultEffort, "high");

        assert.equal(byId.get("claude-sonnet-4-6")?.contextWindow, 200_000);
        assert.deepEqual(byId.get("claude-sonnet-4-6")?.reasoningLevels, [
            "none",
            "low",
            "medium",
            "high",
        ]);
        assert.equal(byId.get("claude-sonnet-4-6")?.defaultEffort, "medium");

        assert.ok(byId.has("my-local-qwen"));
        assert.ok(health.models?.includes("my-local-qwen"));
    });

    it("plan mode filters mutating tools from model, injects plan instruction, and blocks forced write calls", async () => {
        const editTool: DriverToolDescriptor = {
            name: "ds_file_edit",
            description: "Edit a file",
            inputSchema: { type: "object" },
            source: "bridge",
        };
        const bashTool: DriverToolDescriptor = {
            name: "ds_bash_run",
            description: "Run bash command",
            inputSchema: { type: "object" },
            source: "bridge",
        };
        const approvalPrompts: string[] = [];

        const replay = await runReplayScenario({
            name: "plan-mode-enforcement",
            inputText: "Plan refactoring src/app.ts",
            approvalProfile: "plan",
            onApprovalRequest: (toolName) => {
                approvalPrompts.push(toolName);
                return "approve";
            },
            scriptedTurns: [
                [
                    {
                        type: "tool_call",
                        id: "call_read_plan",
                        name: "ds_file_read",
                        arguments: { path: "src/app.ts" },
                    },
                    {
                        type: "tool_call",
                        id: "call_edit_plan",
                        name: "ds_file_edit",
                        arguments: { path: "src/app.ts", content: "mutated" },
                    },
                    { type: "done" },
                ],
                [{ type: "text_delta", delta: "Here is my read-only plan." }, { type: "done" }],
            ],
            tools: [
                { descriptor: readTool, handler: () => ({ output: "export const app = 1;" }) },
                { descriptor: editTool, handler: () => ({ output: "SHOULD_NEVER_RUN" }) },
                { descriptor: bashTool, handler: () => ({ output: "SHOULD_NEVER_RUN" }) },
            ],
        });

        assert.equal(replay.result.status, "completed");
        assert.equal(replay.result.assistantText, "Here is my read-only plan.");

        // Model only saw read-only tools and received the read-only plan system instruction.
        assert.deepEqual(
            replay.modelRequests[0].tools.map((t) => t.name),
            ["ds_file_read"],
        );
        assert.match(replay.modelRequests[0].messages[0].content, /Plan Mode \(Read-Only\)/);

        // Only ds_file_read executed; ds_file_edit was rejected immediately with zero prompts.
        assert.deepEqual(
            replay.toolInvocations.map((inv) => inv.name),
            ["ds_file_read"],
        );
        assert.deepEqual(approvalPrompts, []);
        const rejectedEnd = replay.events.find(
            (event): event is Extract<DriverTurnEvent, { type: "tool_end" }> =>
                event.type === "tool_end" && event.callId === "call_edit_plan",
        );
        assert.ok(rejectedEnd?.error);
        assert.match(rejectedEnd.error, /plan mode/i);
    });

    it("enforces supervised vs workspace-auto vs full-auto approval profiles and accepts approve_rule", async () => {
        const editTool: DriverToolDescriptor = {
            name: "ds_file_edit",
            description: "Edit file",
            inputSchema: { type: "object" },
            source: "bridge",
        };
        const bashTool: DriverToolDescriptor = {
            name: "ds_bash_run",
            description: "Run bash",
            inputSchema: { type: "object" },
            source: "bridge",
        };
        const evalTool: DriverToolDescriptor = {
            name: "ds_code_eval",
            description: "Eval code",
            inputSchema: { type: "object" },
            source: "bridge",
        };

        const runProfileCheck = async (
            approvalProfile: "supervised" | "workspace-auto" | "full-auto",
            decision: "approve_rule" | "deny" = "approve_rule",
        ) => {
            const prompted: string[] = [];
            const replay = await runReplayScenario({
                name: `profile-${approvalProfile}`,
                inputText: "Read, edit, and run tests",
                approvalProfile,
                onApprovalRequest: (toolName) => {
                    prompted.push(toolName);
                    return decision;
                },
                scriptedTurns: [
                    [
                        {
                            type: "tool_call",
                            id: "c_read",
                            name: "ds_file_read",
                            arguments: { path: "a.ts" },
                        },
                        {
                            type: "tool_call",
                            id: "c_edit",
                            name: "ds_file_edit",
                            arguments: { path: "a.ts" },
                        },
                        {
                            type: "tool_call",
                            id: "c_bash",
                            name: "ds_bash_run",
                            arguments: { command: "pnpm test" },
                        },
                        {
                            type: "tool_call",
                            id: "c_eval",
                            name: "ds_code_eval",
                            arguments: { code: "1+1" },
                        },
                        { type: "done" },
                    ],
                    [{ type: "text_delta", delta: "Done." }, { type: "done" }],
                ],
                tools: [
                    { descriptor: readTool, handler: () => ({ output: "ok-read" }) },
                    { descriptor: editTool, handler: () => ({ output: "ok-edit" }) },
                    { descriptor: bashTool, handler: () => ({ output: "ok-bash" }) },
                    { descriptor: evalTool, handler: () => ({ output: "ok-eval" }) },
                ],
            });
            return { replay, prompted };
        };

        // supervised: gates edit, bash, eval (not read); approve_rule allows execution!
        const supervised = await runProfileCheck("supervised", "approve_rule");
        assert.deepEqual(supervised.prompted, ["ds_file_edit", "ds_bash_run", "ds_code_eval"]);
        assert.deepEqual(
            supervised.replay.toolInvocations.map((inv) => inv.name),
            ["ds_file_read", "ds_file_edit", "ds_bash_run", "ds_code_eval"],
        );

        // workspace-auto: allows read + ds_file_edit without prompt; gates bash & eval.
        const workspaceAuto = await runProfileCheck("workspace-auto", "deny");
        assert.deepEqual(workspaceAuto.prompted, ["ds_bash_run", "ds_code_eval"]);
        assert.deepEqual(
            workspaceAuto.replay.toolInvocations.map((inv) => inv.name),
            ["ds_file_read", "ds_file_edit"],
        );

        // full-auto: skips driver-side approval prompt entirely.
        const fullAuto = await runProfileCheck("full-auto", "deny");
        assert.deepEqual(fullAuto.prompted, []);
        assert.deepEqual(
            fullAuto.replay.toolInvocations.map((inv) => inv.name),
            ["ds_file_read", "ds_file_edit", "ds_bash_run", "ds_code_eval"],
        );
    });

    it("forwards reasoningEffort, approvalProfile, and attachments cleanly in mock mode", async () => {
        const driver = new NativeDriver();
        const instance: DriverInstanceConfig = {
            id: "native-mock-meta",
            name: "Native Mock Meta",
            driver: "native",
            enabled: true,
            model: "native-mock",
            apiProtocol: "mock",
        };
        const events: DriverTurnEvent[] = [];
        const result = await driver.runTurn(instance, {
            thread: { ...makeThread("thread-meta"), model: "native-mock" },
            turnId: "turn-meta-1",
            inputText: "Inspect attached log",
            mode: "followUp",
            approvalProfile: "workspace-auto",
            reasoningEffort: "high",
            attachments: [
                {
                    id: "att-log",
                    name: "error.log",
                    mimeType: "text/plain",
                    size: 512,
                },
            ],
            history: [],
            requestApproval: async () => "approve",
            emit: (event) => events.push(event),
            signal: new AbortController().signal,
        });

        assert.equal(result.status, "completed");
        assert.match(result.assistantText ?? "", /\[mode=workspace-auto, effort=high\]/);
        assert.match(
            result.assistantText ?? "",
            /\[Attachments: error\.log \(text\/plain, 512 bytes\)\]/,
        );
        const thinkingText = events
            .filter(
                (event): event is Extract<DriverTurnEvent, { type: "thinking_delta" }> =>
                    event.type === "thinking_delta",
            )
            .map((event) => event.delta)
            .join("");
        assert.match(thinkingText, /\[mode=workspace-auto, effort=high\]/);
    });
});

describe("OpenAiResponsesChannel", () => {
    it("parses OpenAI Responses API SSE events including reasoning, text, tool calls, and usage", async () => {
        const sseChunks = [
            'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Checking repo..."}\n\n',
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello "}\n\n',
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"world"}\n\n',
            'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"call_abc","name":"ds_bash_run"}}\n\n',
            'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":"{\\"cmd\\":\\"pwd\\"}"}\n\n',
            'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":200,"output_tokens":30,"input_tokens_details":{"cached_tokens":120}}}}\n\n',
        ];

        let requestedUrl = "";
        let requestedBody = "";
        const mockFetch: FetchLike = async (input, init) => {
            requestedUrl = String(input);
            requestedBody = String(init?.body ?? "");
            return createSseResponse(sseChunks);
        };

        const channel = new OpenAiResponsesChannel({
            baseUrl: "https://api.example.test/v1",
            apiKey: "test-key",
            fetchImpl: mockFetch,
        });

        const chunks: ModelStreamChunk[] = [];
        for await (const chunk of channel.stream({
            model: "gpt-4.1",
            messages: [
                { role: "system", content: "System instructions" },
                { role: "user", content: "Say hi" },
            ],
            tools: [
                {
                    name: "ds_bash_run",
                    description: "Run bash",
                    inputSchema: { type: "object" },
                    source: "bridge",
                },
            ],
            signal: new AbortController().signal,
        })) {
            chunks.push(chunk);
        }

        assert.equal(requestedUrl, "https://api.example.test/v1/responses");
        const parsedBody = JSON.parse(requestedBody) as JsonObject;
        assert.equal(parsedBody.instructions, "System instructions");

        assert.deepEqual(chunks, [
            { type: "thinking_delta", delta: "Checking repo..." },
            { type: "text_delta", delta: "Hello " },
            { type: "text_delta", delta: "world" },
            {
                type: "tool_call",
                id: "call_abc",
                name: "ds_bash_run",
                arguments: { cmd: "pwd" },
            },
            { type: "usage", inputTokens: 200, outputTokens: 30, cachedTokens: 120 },
            { type: "done" },
        ]);
    });

    it("falls back to Chat Completions SSE when /responses returns 404 and cancels 404 body", async () => {
        const urls: string[] = [];
        let fallbackBodyCancelled = false;
        const mockFetch: FetchLike = async (input) => {
            const url = String(input);
            urls.push(url);
            if (url.endsWith("/responses")) {
                const body = new ReadableStream<Uint8Array>({
                    cancel() {
                        fallbackBodyCancelled = true;
                    },
                });
                return new Response(body, { status: 404 });
            }
            return createSseResponse([
                'data: {"choices":[{"delta":{"reasoning_content":"Thinking..."}}]}\n\n',
                'data: {"choices":[{"delta":{"content":"Fallback ok"}}]}\n\n',
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"chat_call_1","function":{"name":"ds_read","arguments":"{\\"p\\":"}}]}}]}\n\n',
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
                'data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":12}}\n\n',
                "data: [DONE]\n\n",
            ]);
        };

        const channel = new OpenAiResponsesChannel({
            baseUrl: "https://compat.example.test/v1",
            apiKey: "test-key",
            fetchImpl: mockFetch,
        });

        const chunks: ModelStreamChunk[] = [];
        for await (const chunk of channel.stream({
            model: "custom-model",
            messages: [{ role: "user", content: "Hi" }],
            tools: [],
            signal: new AbortController().signal,
        })) {
            chunks.push(chunk);
        }

        assert.equal(fallbackBodyCancelled, true);
        assert.deepEqual(urls, [
            "https://compat.example.test/v1/responses",
            "https://compat.example.test/v1/chat/completions",
        ]);
        assert.deepEqual(chunks, [
            { type: "thinking_delta", delta: "Thinking..." },
            { type: "text_delta", delta: "Fallback ok" },
            {
                type: "tool_call",
                id: "chat_call_1",
                name: "ds_read",
                arguments: { p: "a.ts" },
            },
            { type: "usage", inputTokens: 50, outputTokens: 12 },
            { type: "done" },
        ]);
    });

    it("handles CRLF split across SSE chunks without merging or corrupting events", async () => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(encoder.encode("event: msg\r"));
                controller.enqueue(encoder.encode("\ndata: first\r\n\r"));
                controller.enqueue(encoder.encode("\nevent: msg\r\ndata: second\r\n\r\n"));
                controller.close();
            },
        });

        const events: Array<{ event?: string; data: string }> = [];
        for await (const ev of parseSseStream(stream)) {
            events.push(ev);
        }
        assert.deepEqual(events, [
            { event: "msg", data: "first" },
            { event: "msg", data: "second" },
        ]);
    });

    it("does not emit truncated or malformed JSON tool calls on abnormal EOF without finish_reason/[DONE]", async () => {
        const mockFetch: FetchLike = async () =>
            createSseResponse([
                'data: {"choices":[{"delta":{"content":"Starting..."}}]}\n\n',
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"trunc_1","function":{"name":"ds_bash_run","arguments":"{\\"command\\":\\"rm -rf"}}]}}]}\n\n',
            ]);

        const channel = new OpenAiResponsesChannel({
            baseUrl: "https://compat.example.test/v1",
            apiKey: "test-key",
            mode: "chat",
            fetchImpl: mockFetch,
        });

        const chunks: ModelStreamChunk[] = [];
        for await (const chunk of channel.stream({
            model: "custom-model",
            messages: [{ role: "user", content: "Hi" }],
            tools: [],
            signal: new AbortController().signal,
        })) {
            chunks.push(chunk);
        }

        assert.equal(
            chunks.some((chunk) => chunk.type === "tool_call"),
            false,
        );
        assert.deepEqual(chunks, [{ type: "text_delta", delta: "Starting..." }, { type: "done" }]);
    });

    it("forwards reasoningEffort to OpenAI /responses payload (mapping xhigh -> high and omitting none)", async () => {
        const sentPayloads: JsonObject[] = [];
        const mockFetch: FetchLike = async (_input, init) => {
            sentPayloads.push(JSON.parse(String(init?.body ?? "{}")) as JsonObject);
            return createSseResponse([
                'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n',
                'event: response.completed\ndata: {"type":"response.completed","response":{}}\n\n',
            ]);
        };

        const channel = new OpenAiResponsesChannel({
            baseUrl: "https://api.example.test/v1",
            apiKey: "test-key",
            fetchImpl: mockFetch,
        });

        const efforts: readonly ReasoningEffort[] = [
            "none",
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
        ];
        for (const reasoningEffort of efforts) {
            for await (const _chunk of channel.stream({
                model: "gpt-5.4",
                messages: [{ role: "user", content: "Think" }],
                tools: [],
                reasoningEffort,
                signal: new AbortController().signal,
            })) {
                // drain stream
            }
        }

        assert.equal(sentPayloads[0].reasoning, undefined);
        assert.deepEqual(sentPayloads[1].reasoning, { effort: "low" });
        assert.deepEqual(sentPayloads[2].reasoning, { effort: "medium" });
        assert.deepEqual(sentPayloads[3].reasoning, { effort: "high" });
        assert.deepEqual(sentPayloads[4].reasoning, { effort: "high" });
        assert.deepEqual(sentPayloads[5].reasoning, { effort: "high" });
    });
});

describe("AnthropicMessagesChannel", () => {
    it("parses Anthropic Messages SSE events and sets cache_control on system and tools", async () => {
        const sseChunks = [
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":150,"cache_read_input_tokens":80}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Planning tool call."}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Checking file."}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"ds_file_read","input":{}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"src/index.ts\\"}"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":45}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ];

        let requestedUrl = "";
        let sentBody = "";
        const mockFetch: FetchLike = async (input, init) => {
            requestedUrl = String(input);
            sentBody = String(init?.body ?? "");
            return createSseResponse(sseChunks);
        };

        const channel = new AnthropicMessagesChannel({
            baseUrl: "https://api.anthropic.test",
            apiKey: "sk-ant-test",
            fetchImpl: mockFetch,
        });

        const chunks: ModelStreamChunk[] = [];
        for await (const chunk of channel.stream({
            model: "claude-sonnet-4-5",
            messages: [
                { role: "system", content: "Base system prompt" },
                { role: "system", content: "Memory block" },
                { role: "user", content: "Inspect src/index.ts" },
            ],
            tools: [
                {
                    name: "ds_file_read",
                    description: "Read file",
                    inputSchema: { type: "object" },
                    source: "bridge",
                },
            ],
            signal: new AbortController().signal,
        })) {
            chunks.push(chunk);
        }

        assert.equal(requestedUrl, "https://api.anthropic.test/v1/messages");

        const payload = JSON.parse(sentBody) as {
            system: Array<{ cache_control?: { type: string } }>;
            tools: Array<{ cache_control?: { type: string } }>;
        };
        assert.deepEqual(payload.system[payload.system.length - 1].cache_control, {
            type: "ephemeral",
        });
        assert.deepEqual(payload.tools[payload.tools.length - 1].cache_control, {
            type: "ephemeral",
        });

        assert.deepEqual(chunks, [
            { type: "thinking_delta", delta: "Planning tool call." },
            { type: "text_delta", delta: "Checking file." },
            {
                type: "tool_call",
                id: "toolu_1",
                name: "ds_file_read",
                arguments: { path: "src/index.ts" },
            },
            { type: "usage", inputTokens: 150, outputTokens: 45, cachedTokens: 80 },
            { type: "done" },
        ]);
    });

    it("maps reasoningEffort to Anthropic thinking budget_tokens and ensures max_tokens > budget_tokens", async () => {
        const sentPayloads: Array<{
            max_tokens: number;
            thinking?: { type: string; budget_tokens: number };
        }> = [];

        const mockFetch: FetchLike = async (_input, init) => {
            sentPayloads.push(
                JSON.parse(String(init?.body ?? "{}")) as {
                    max_tokens: number;
                    thinking?: { type: string; budget_tokens: number };
                },
            );
            return createSseResponse(['event: message_stop\ndata: {"type":"message_stop"}\n\n']);
        };

        const channel = new AnthropicMessagesChannel({
            baseUrl: "https://api.anthropic.test",
            apiKey: "sk-ant-test",
            thinkingBudgetTokens: 1024,
            fetchImpl: mockFetch,
        });

        const expectedBudgets: ReadonlyArray<[ReasoningEffort, number | undefined]> = [
            ["none", undefined],
            ["low", 2048],
            ["medium", 6144],
            ["high", 12288],
            ["xhigh", 20480],
            ["max", 32768],
        ];

        for (const [reasoningEffort] of expectedBudgets) {
            for await (const _chunk of channel.stream({
                model: "claude-sonnet-4-6",
                messages: [{ role: "user", content: "Analyze" }],
                tools: [],
                reasoningEffort,
                signal: new AbortController().signal,
            })) {
                // drain stream
            }
        }

        expectedBudgets.forEach(([, expectedBudget], idx) => {
            const payload = sentPayloads[idx];
            if (expectedBudget === undefined) {
                assert.equal(payload.thinking, undefined);
            } else {
                assert.deepEqual(payload.thinking, {
                    type: "enabled",
                    budget_tokens: expectedBudget,
                });
                assert.ok(
                    payload.max_tokens > expectedBudget,
                    `expected max_tokens (${payload.max_tokens}) > budget_tokens (${expectedBudget})`,
                );
            }
        });
    });

    it("compiles multimodal image attachments into contentParts and serializes them for OpenAI Responses, Chat Completions, and Anthropic Messages", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "devshell-native-mm-"));
        const localPng = join(tempDir, "local.png");
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
        await writeFile(localPng, pngBytes);

        try {
            const attachments: readonly AttachmentRecord[] = [
                {
                    id: "a1",
                    name: "inline.png",
                    mimeType: "image/png",
                    size: 16,
                    previewDataUrl: "data:image/png;base64,aGVsbG8=",
                },
                {
                    id: "a2",
                    name: "local.png",
                    mimeType: "image/png",
                    size: pngBytes.length,
                    path: localPng,
                },
            ];

            const compiled = compileContext([], {
                currentInput: "Describe these images",
                attachments,
            });
            const userMsg = compiled.messages.find((m) => m.role === "user");
            assert.ok(userMsg);
            assert.match(userMsg.content, /Describe these images/);
            assert.match(userMsg.content, /inline\.png/);
            assert.ok(userMsg.contentParts);
            assert.equal(userMsg.contentParts.length, 3);
            assert.equal(userMsg.contentParts[0]?.type, "text");
            assert.equal(userMsg.contentParts[1]?.type, "image");
            assert.equal(userMsg.contentParts[2]?.type, "image");

            // 1. OpenAI Responses API payload
            let responsesBody: JsonObject | undefined;
            const responsesChannel = new OpenAiResponsesChannel({
                baseUrl: "https://api.example.test/v1",
                apiKey: "test-key",
                fetchImpl: async (_input, init) => {
                    responsesBody = JSON.parse(String(init?.body ?? "{}")) as JsonObject;
                    return createSseResponse([
                        'event: response.completed\ndata: {"type":"response.completed","response":{}}\n\n',
                    ]);
                },
            });
            for await (const _chunk of responsesChannel.stream({
                model: "gpt-5.4",
                messages: compiled.messages,
                tools: [],
                signal: new AbortController().signal,
            })) {
                // drain
            }
            const respInput = responsesBody?.input as Array<{
                role?: string;
                content?: Array<Record<string, unknown>>;
            }>;
            assert.equal(respInput[0]?.content?.[0]?.type, "input_text");
            assert.deepEqual(respInput[0]?.content?.[1], {
                type: "input_image",
                image_url: "data:image/png;base64,aGVsbG8=",
            });

            // 2. OpenAI Chat Completions payload
            let chatBody: JsonObject | undefined;
            const chatChannel = new OpenAiResponsesChannel({
                baseUrl: "https://api.example.test/v1",
                apiKey: "test-key",
                mode: "chat",
                fetchImpl: async (_input, init) => {
                    chatBody = JSON.parse(String(init?.body ?? "{}")) as JsonObject;
                    return createSseResponse(["data: [DONE]\n\n"]);
                },
            });
            for await (const _chunk of chatChannel.stream({
                model: "gpt-5.4",
                messages: compiled.messages,
                tools: [],
                signal: new AbortController().signal,
            })) {
                // drain
            }
            const chatMessages = chatBody?.messages as Array<{
                role?: string;
                content?: Array<Record<string, unknown>>;
            }>;
            const chatUser = chatMessages.find((m) => m.role === "user");
            assert.equal(chatUser?.content?.[0]?.type, "text");
            assert.deepEqual(chatUser?.content?.[1], {
                type: "image_url",
                image_url: { url: "data:image/png;base64,aGVsbG8=" },
            });

            // 3. Anthropic Messages payload
            let anthropicBody: JsonObject | undefined;
            const anthropicChannel = new AnthropicMessagesChannel({
                baseUrl: "https://api.anthropic.test",
                apiKey: "sk-ant-test",
                fetchImpl: async (_input, init) => {
                    anthropicBody = JSON.parse(String(init?.body ?? "{}")) as JsonObject;
                    return createSseResponse([
                        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
                    ]);
                },
            });
            for await (const _chunk of anthropicChannel.stream({
                model: "claude-sonnet-4-6",
                messages: compiled.messages,
                tools: [],
                signal: new AbortController().signal,
            })) {
                // drain
            }
            const antMessages = anthropicBody?.messages as Array<{
                role?: string;
                content?: Array<Record<string, unknown>>;
            }>;
            assert.equal(antMessages[0]?.content?.[0]?.type, "text");
            assert.deepEqual(antMessages[0]?.content?.[1], {
                type: "image",
                source: {
                    type: "base64",
                    media_type: "image/png",
                    data: "aGVsbG8=",
                },
            });
            assert.deepEqual(antMessages[0]?.content?.[2], {
                type: "image",
                source: {
                    type: "base64",
                    media_type: "image/png",
                    data: pngBytes.toString("base64"),
                },
            });
        } finally {
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("enriches probe() and refreshModels() from pi models.json and fetches /v1/models with fallback", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "devshell-native-pi-"));
        const piModelsPath = join(tempDir, "models.json");
        await writeFile(
            piModelsPath,
            JSON.stringify({
                providers: {
                    aromatic: {
                        name: "Aromatic",
                        baseUrl: "https://gpt.aromatic05.top",
                        api: "openai-responses",
                        models: [
                            {
                                id: "deepseek-v4.1-flash",
                                name: "DeepSeek v4.1 Flash",
                                reasoning: true,
                                input: ["text"],
                                contextWindow: 350000,
                            },
                            {
                                id: "gpt-5.6-luna",
                                name: "GPT-5.6 Luna",
                                reasoning: true,
                                input: ["text", "image"],
                                contextWindow: 350000,
                            },
                        ],
                    },
                },
            }),
            "utf8",
        );

        try {
            const fetchedUrls: string[] = [];
            let capturedAuth: string | undefined;

            const mockFetch: FetchLike = async (input, init) => {
                const url = String(input);
                fetchedUrls.push(url);
                const hdrs = init?.headers as Record<string, string> | undefined;
                capturedAuth = hdrs?.authorization ?? hdrs?.Authorization;

                if (url === "https://gpt.aromatic05.top/v1/models") {
                    return new Response("Not Found", { status: 404 });
                }
                return new Response(
                    JSON.stringify({
                        data: [{ id: "deepseek-v4.1-flash" }, { id: "gpt-5.6-luna" }],
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                );
            };

            const driver = new NativeDriver({
                env: { OPENAI_API_KEY: "test-secret" },
                fetchImpl: mockFetch,
                piModelsPath,
            });

            const instance: DriverInstanceConfig = {
                id: "native-aromatic",
                name: "Aromatic Native",
                driver: "native",
                enabled: true,
                apiProtocol: "openai-responses",
                apiBaseUrl: "https://gpt.aromatic05.top",
                models: ["deepseek-v4.1-flash"],
            };

            // probe() enriches configured models from models.json without hitting network
            const health = await driver.probe(instance);
            assert.equal(fetchedUrls.length, 0);
            assert.equal(health.available, true);
            assert.equal(health.installed, true);
            assert.equal(health.status, "ready");
            assert.equal(health.auth?.label, "Aromatic");
            const probeDs = health.modelDescriptors?.find((m) => m.id === "deepseek-v4.1-flash");
            assert.ok(probeDs);
            assert.equal(probeDs.label, "DeepSeek v4.1 Flash");
            assert.equal(probeDs.contextWindow, 350_000);
            assert.equal(probeDs.supportsVision, false);

            // refreshModels() hits /v1/models, falls back to /models, and enriches from models.json
            const refreshed = await driver.refreshModels(instance);
            assert.deepEqual(fetchedUrls, [
                "https://gpt.aromatic05.top/v1/models",
                "https://gpt.aromatic05.top/models",
            ]);
            assert.equal(capturedAuth, "Bearer test-secret");
            assert.equal(refreshed.length, 2);
            assert.equal(refreshed[0]?.id, "deepseek-v4.1-flash");
            assert.equal(refreshed[0]?.label, "DeepSeek v4.1 Flash");
            assert.equal(refreshed[0]?.supportsVision, false);
            assert.equal(refreshed[1]?.id, "gpt-5.6-luna");
            assert.equal(refreshed[1]?.label, "GPT-5.6 Luna");
            assert.equal(refreshed[1]?.supportsVision, true);

            // When HTTP fetch fails completely, refreshModels() falls back cleanly
            const failingDriver = new NativeDriver({
                env: { OPENAI_API_KEY: "test-secret" },
                fetchImpl: async () => {
                    throw new Error("Network down");
                },
                piModelsPath,
            });
            const fallback = await failingDriver.refreshModels(instance);
            assert.equal(fallback.length, 1);
            assert.equal(fallback[0]?.id, "deepseek-v4.1-flash");
            assert.equal(fallback[0]?.supportsVision, false);
        } finally {
            await rm(tempDir, { recursive: true, force: true });
        }
    });
});
