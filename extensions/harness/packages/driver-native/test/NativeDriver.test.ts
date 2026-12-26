import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
    ASK_USER_TOOL_NAME,
    buildNativeSystemPrompt,
    clearWorkspacePromptCache,
    compileContext,
    computeDynamicCharBudget,
    ContextOverflowError,
    DEFAULT_ANTHROPIC_MAX_TOKENS,
    DEFAULT_MAX_RETRIES,
    DEFAULT_NATIVE_SYSTEM_PROMPT,
    findKnownContextWindow,
    isRetryableModelError,
    MAX_INLINE_MEMORY_CHARS,
    NATIVE_DRIVER_CAPABILITIES,
    NativeDriver,
    OpenAiResponsesChannel,
    PARALLEL_SAFE_READ_ONLY_TOOLS,
    parseSseStream,
    PLAN_MODE_READ_ONLY_TOOLS,
    runReplayScenario,
    StreamInterruptedError,
    summarizeForCompaction,
    WORKSPACE_AUTO_ALLOWED_TOOLS,
    type FetchLike,
    type ModelChannel,
    type ModelStreamChunk,
    type ModelStreamRequest,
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

        // Slots [1. System & instructions] and [2. Memory] stay immutable in system;
        // compaction summary lives at the start of conversation messages (user role) so system KV cache never busts.
        assert.deepEqual(compiled1.messages.slice(0, 3), compiled2.messages.slice(0, 3));
        assert.equal(compiled1.messages[0].role, "system");
        assert.match(compiled1.messages[0].content, /Follow INV-7 strictly\./);
        assert.equal(compiled1.messages[1].role, "system");
        assert.match(compiled1.messages[1].content, /\[project\/coding-style\] Strict TypeScript/);
        assert.equal(compiled1.messages[2].role, "user");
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

        // Compaction summary appears at the start of messages (user role) without mutating system slots 0..1.
        assert.equal(result.messages[0].role, "system");
        assert.equal(result.messages[1].role, "system");
        assert.equal(result.messages[2].role, "user");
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
        const nonSystemFive = keptFive.messages.filter((m) => m.role !== "system");
        assert.equal(nonSystemFive[0]?.role, "user");
        assert.equal(nonSystemFive[0]?.content, keptFive.compactionSummary);
        assert.equal(nonSystemFive[1]?.role, "user");
        assert.equal(nonSystemFive[1]?.content, "Prompt 2");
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
        const nonSystemAvoid = avoidLeadingAssistant.messages.filter((m) => m.role !== "system");
        assert.equal(nonSystemAvoid[0]?.role, "user");
        assert.equal(nonSystemAvoid[0]?.content, avoidLeadingAssistant.compactionSummary);
        assert.equal(nonSystemAvoid[1]?.role, "user");
        assert.equal(nonSystemAvoid[1]?.content, "Current turn question");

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
        // Latest step's inputTokens/cachedTokens reflect prompt occupancy; outputTokens is cumulative.
        assert.deepEqual(replay.result.tokenUsage, {
            inputTokens: 180,
            outputTokens: 40,
            cachedTokens: 100,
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

    it("enforces supervised vs workspace-auto allowlist vs full-auto for non-bridge tools and avoids double approval for bridge tools", async () => {
        const readBuiltin: DriverToolDescriptor = {
            ...readTool,
            source: "builtin",
        };
        const editBuiltin: DriverToolDescriptor = {
            name: "ds_file_edit",
            description: "Edit file",
            inputSchema: { type: "object" },
            source: "builtin",
        };
        const bashBuiltin: DriverToolDescriptor = {
            name: "ds_bash_run",
            description: "Run bash",
            inputSchema: { type: "object" },
            source: "builtin",
        };
        const evalBuiltin: DriverToolDescriptor = {
            name: "ds_code_eval",
            description: "Eval code",
            inputSchema: { type: "object" },
            source: "builtin",
        };
        const unknownCustomTool: DriverToolDescriptor = {
            name: "custom_deploy_prod",
            description: "Unknown custom mutating tool",
            inputSchema: { type: "object" },
            source: "mcp",
        };
        const bridgeBashTool: DriverToolDescriptor = {
            name: "ds_bash_run",
            description: "Bridge bash tool enforced by ScopedMcpBridge",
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
                inputText: "Read, edit, run tests, and deploy",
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
                        {
                            type: "tool_call",
                            id: "c_custom",
                            name: "custom_deploy_prod",
                            arguments: {},
                        },
                        { type: "done" },
                    ],
                    [{ type: "text_delta", delta: "Done." }, { type: "done" }],
                ],
                tools: [
                    { descriptor: readBuiltin, handler: () => ({ output: "ok-read" }) },
                    { descriptor: editBuiltin, handler: () => ({ output: "ok-edit" }) },
                    { descriptor: bashBuiltin, handler: () => ({ output: "ok-bash" }) },
                    { descriptor: evalBuiltin, handler: () => ({ output: "ok-eval" }) },
                    { descriptor: unknownCustomTool, handler: () => ({ output: "ok-deploy" }) },
                ],
            });
            return { replay, prompted };
        };

        // supervised: gates edit, bash, eval, and unknown tools (not read); approve_rule allows execution!
        const supervised = await runProfileCheck("supervised", "approve_rule");
        assert.deepEqual(supervised.prompted, [
            "ds_file_edit",
            "ds_bash_run",
            "ds_code_eval",
            "custom_deploy_prod",
        ]);
        assert.deepEqual(
            supervised.replay.toolInvocations.map((inv) => inv.name),
            ["ds_file_read", "ds_file_edit", "ds_bash_run", "ds_code_eval", "custom_deploy_prod"],
        );

        // workspace-auto: explicit allowlist allows read + ds_file_edit; gates bash, eval, AND unknown tools!
        const workspaceAuto = await runProfileCheck("workspace-auto", "deny");
        assert.deepEqual(workspaceAuto.prompted, [
            "ds_bash_run",
            "ds_code_eval",
            "custom_deploy_prod",
        ]);
        assert.deepEqual(
            workspaceAuto.replay.toolInvocations.map((inv) => inv.name),
            ["ds_file_read", "ds_file_edit"],
        );

        // full-auto: skips driver-side approval prompt entirely.
        const fullAuto = await runProfileCheck("full-auto", "deny");
        assert.deepEqual(fullAuto.prompted, []);
        assert.deepEqual(
            fullAuto.replay.toolInvocations.map((inv) => inv.name),
            ["ds_file_read", "ds_file_edit", "ds_bash_run", "ds_code_eval", "custom_deploy_prod"],
        );

        // Bridge tools (source: "bridge") with direct toolExecutor present must NOT double-prompt at driver layer!
        const bridgePrompted: string[] = [];
        const bridgeReplay = await runReplayScenario({
            name: "no-double-approval-bridge",
            inputText: "Run shell via bridge",
            approvalProfile: "supervised",
            onApprovalRequest: (toolName) => {
                bridgePrompted.push(toolName);
                return "deny";
            },
            scriptedTurns: [
                [
                    {
                        type: "tool_call",
                        id: "c_bridge_bash",
                        name: "ds_bash_run",
                        arguments: { command: "echo ok" },
                    },
                    { type: "done" },
                ],
                [{ type: "text_delta", delta: "Bridge ran." }, { type: "done" }],
            ],
            tools: [{ descriptor: bridgeBashTool, handler: () => ({ output: "ok" }) }],
        });
        assert.deepEqual(bridgePrompted, []);
        assert.equal(bridgeReplay.toolInvocations.length, 1);

        // ds_task_inspect must be included in PLAN_MODE_READ_ONLY_TOOLS and WORKSPACE_AUTO_ALLOWED_TOOLS
        assert.ok(PLAN_MODE_READ_ONLY_TOOLS.has("ds_task_inspect"));
        assert.ok(WORKSPACE_AUTO_ALLOWED_TOOLS.has("ds_task_inspect"));
        assert.ok(WORKSPACE_AUTO_ALLOWED_TOOLS.has("ds_file_edit"));
        assert.ok(!WORKSPACE_AUTO_ALLOWED_TOOLS.has("ds_bash_run"));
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
        assert.equal(parsedBody.store, false);
        assert.deepEqual(parsedBody.include, ["reasoning.encrypted_content"]);

        assert.deepEqual(chunks, [
            { type: "thinking_delta", delta: "Checking repo..." },
            { type: "text_delta", delta: "Hello " },
            { type: "text_delta", delta: "world" },
            {
                type: "tool_call",
                id: "call_abc",
                itemId: "fc_1",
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

    it("throws retryable StreamInterruptedError on abnormal EOF without finish_reason/[DONE] instead of yielding done", async () => {
        const mockFetch: FetchLike = async () =>
            createSseResponse([
                'data: {"choices":[{"delta":{"content":"Starting..."}}]}\n\n',
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"trunc_1","function":{"name":"ds_bash_run","arguments":"{\\"command\\":\\"rm -rf"}}]}}]}\n\n',
            ]);

        const channel = new OpenAiResponsesChannel({
            baseUrl: "https://compat.example.test/v1",
            apiKey: "test-key",
            mode: "chat",
            maxRetries: 0,
            fetchImpl: mockFetch,
        });

        const chunks: ModelStreamChunk[] = [];
        await assert.rejects(
            async () => {
                for await (const chunk of channel.stream({
                    model: "custom-model",
                    messages: [{ role: "user", content: "Hi" }],
                    tools: [],
                    signal: new AbortController().signal,
                })) {
                    chunks.push(chunk);
                }
            },
            (err: unknown) => err instanceof StreamInterruptedError && err.retryable === true,
        );

        assert.equal(
            chunks.some((chunk) => chunk.type === "tool_call"),
            false,
        );
        assert.equal(
            chunks.some((chunk) => chunk.type === "done"),
            false,
        );
        assert.deepEqual(chunks, [{ type: "text_delta", delta: "Starting..." }]);
    });

    it("forwards reasoningEffort to OpenAI /responses payload (forwarding xhigh and max -> xhigh, omitting none)", async () => {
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
        assert.deepEqual(sentPayloads[4].reasoning, { effort: "xhigh" });
        assert.deepEqual(sentPayloads[5].reasoning, { effort: "xhigh" });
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
            max_tokens: number;
            system: Array<{ cache_control?: { type: string } }>;
            tools: Array<{ cache_control?: { type: string } }>;
            messages: Array<{ role: string; content: Array<{ cache_control?: { type: string } }> }>;
        };
        assert.equal(payload.max_tokens, DEFAULT_ANTHROPIC_MAX_TOKENS);
        assert.deepEqual(payload.system[payload.system.length - 1].cache_control, {
            type: "ephemeral",
        });
        assert.deepEqual(payload.tools[payload.tools.length - 1].cache_control, {
            type: "ephemeral",
        });
        const lastUserContent = payload.messages[payload.messages.length - 1].content;
        assert.deepEqual(lastUserContent[lastUserContent.length - 1].cache_control, {
            type: "ephemeral",
        });

        assert.deepEqual(chunks, [
            { type: "thinking_delta", delta: "Planning tool call." },
            {
                type: "thinking_block",
                block: { type: "thinking", thinking: "Planning tool call." },
            },
            { type: "text_delta", delta: "Checking file." },
            {
                type: "tool_call",
                id: "toolu_1",
                name: "ds_file_read",
                arguments: { path: "src/index.ts" },
            },
            { type: "usage", inputTokens: 230, outputTokens: 45, cachedTokens: 80 },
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
                cache_control: { type: "ephemeral" },
            });
        } finally {
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("discovers models cleanly via /v1/models without scraping ~/.pi/agent/models.json, supports extraEnv, Anthropic headers, and honest auth/metadata", async () => {
        const fetchedUrls: string[] = [];
        const capturedHeaders: Array<Record<string, string>> = [];

        const mockFetch: FetchLike = async (input, init) => {
            const url = String(input);
            fetchedUrls.push(url);
            capturedHeaders.push({ ...((init?.headers as Record<string, string>) ?? {}) });

            if (url === "https://gateway.example.test/v1/models") {
                return new Response("Not Found", { status: 404 });
            }
            if (url === "https://gateway.example.test/models") {
                return new Response(
                    JSON.stringify({
                        data: [
                            {
                                id: "custom-model-rich",
                                display_name: "Custom Rich Model",
                                context_length: 262_144,
                                supports_vision: false,
                            },
                            { id: "unknown-bare-model" },
                        ],
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                );
            }
            if (url === "https://api.anthropic.com/v1/models") {
                return new Response(
                    JSON.stringify({
                        data: [
                            {
                                id: "claude-sonnet-4-6",
                                display_name: "Claude Sonnet 4.6",
                            },
                        ],
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                );
            }
            return new Response("Not Found", { status: 404 });
        };

        const driver = new NativeDriver({
            env: {},
            fetchImpl: mockFetch,
        });

        // 1. extraEnv provides API key, probe() reports authenticated and NEVER advertises mock /tool command
        const openAiInstance: DriverInstanceConfig = {
            id: "native-gateway",
            name: "Gateway Native",
            driver: "native",
            enabled: true,
            apiProtocol: "openai-responses",
            apiBaseUrl: "https://gateway.example.test",
            extraEnv: { OPENAI_API_KEY: "extra-env-secret" },
            models: ["unknown-bare-model"],
        };
        const healthWithKey = await driver.probe(openAiInstance);
        assert.equal(healthWithKey.available, true);
        assert.equal(healthWithKey.status, "ready");
        assert.equal(healthWithKey.auth?.status, "authenticated");
        assert.deepEqual(healthWithKey.commands, []);
        // Unknown models must NOT be stamped with a fake 350_000 contextWindow!
        assert.equal(healthWithKey.modelDescriptors?.[0]?.contextWindow, undefined);

        // 2. Missing API key with custom remote baseUrl MUST NEVER report auth.status === "authenticated"
        const noKeyRemote = await driver.probe({
            id: "native-no-key",
            name: "No Key Remote",
            driver: "native",
            enabled: true,
            apiProtocol: "openai-responses",
            apiBaseUrl: "https://gateway.example.test",
        });
        assert.notEqual(noKeyRemote.auth?.status, "authenticated");
        assert.equal(noKeyRemote.auth?.status, "unauthenticated");

        // 3. Missing API key on localhost reports status "unknown" (not "authenticated")
        const noKeyLocal = await driver.probe({
            id: "native-ollama",
            name: "Local Ollama",
            driver: "native",
            enabled: true,
            apiProtocol: "openai-chat",
            apiBaseUrl: "http://127.0.0.1:11434/v1",
        });
        assert.equal(noKeyLocal.auth?.status, "unknown");
        assert.equal(noKeyLocal.status, "ready");

        // 4. refreshModels() hits /v1/models, falls back to /models, parses richer metadata, leaves unknown bare models honest
        const refreshed = await driver.refreshModels(openAiInstance);
        assert.deepEqual(fetchedUrls, [
            "https://gateway.example.test/v1/models",
            "https://gateway.example.test/models",
        ]);
        assert.equal(capturedHeaders[0]?.authorization, "Bearer extra-env-secret");
        assert.equal(refreshed.length, 2);
        assert.equal(refreshed[0]?.id, "custom-model-rich");
        assert.equal(refreshed[0]?.label, "Custom Rich Model");
        assert.equal(refreshed[0]?.contextWindow, 262_144);
        assert.equal(refreshed[0]?.supportsVision, false);
        assert.equal(refreshed[1]?.id, "unknown-bare-model");
        assert.equal(refreshed[1]?.contextWindow, undefined);

        // 5. Anthropic refreshModels() works with default base URL and sends x-api-key + anthropic-version
        const anthropicModels = await driver.refreshModels({
            id: "native-anthropic",
            name: "Anthropic",
            driver: "native",
            enabled: true,
            apiProtocol: "anthropic-messages",
            extraEnv: { ANTHROPIC_API_KEY: "sk-ant-extra" },
        });
        assert.equal(fetchedUrls[2], "https://api.anthropic.com/v1/models");
        assert.equal(capturedHeaders[2]?.["x-api-key"], "sk-ant-extra");
        assert.equal(capturedHeaders[2]?.["anthropic-version"], "2023-06-01");
        assert.equal(anthropicModels[0]?.id, "claude-sonnet-4-6");
        assert.equal(anthropicModels[0]?.contextWindow, 200_000);
    });
});

describe("Native Engine v2 Overhaul", () => {
    it("retries transient HTTP 429/529 honoring retry-after-ms and short-circuits auth/billing/overflow errors", async () => {
        let attempts = 0;
        const mockFetchRetry: FetchLike = async () => {
            attempts += 1;
            if (attempts === 1) {
                return new Response("Rate limited", {
                    status: 429,
                    headers: { "retry-after-ms": "5" },
                });
            }
            if (attempts === 2) {
                return new Response("Overloaded", { status: 529 });
            }
            return createSseResponse([
                'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_creation_input_tokens":40,"cache_read_input_tokens":50}}}\n\n',
                'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
                'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Recovered"}}\n\n',
                'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
                'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n',
                'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            ]);
        };

        const channel = new AnthropicMessagesChannel({
            baseUrl: "https://api.anthropic.test",
            apiKey: "sk-ant-test",
            fetchImpl: mockFetchRetry,
            maxRetries: 3,
            retryBaseDelayMs: 5,
        });

        const chunks: ModelStreamChunk[] = [];
        for await (const chunk of channel.stream({
            model: "claude-sonnet-4-6",
            messages: [{ role: "user", content: "hi" }],
            tools: [],
            signal: new AbortController().signal,
        })) {
            chunks.push(chunk);
        }
        assert.equal(attempts, 3);
        const usageChunk = chunks.find(
            (c): c is Extract<ModelStreamChunk, { type: "usage" }> => c.type === "usage",
        );
        assert.deepEqual(usageChunk, {
            type: "usage",
            inputTokens: 100, // 10 + 40 + 50
            outputTokens: 7,
            cachedTokens: 50,
            cacheCreationTokens: 40,
        });

        // Non-retryable 401 auth error must short-circuit after 1 attempt
        let authAttempts = 0;
        const authChannel = new OpenAiResponsesChannel({
            baseUrl: "https://api.example.test/v1",
            apiKey: "bad-key",
            maxRetries: 3,
            retryBaseDelayMs: 5,
            fetchImpl: async () => {
                authAttempts += 1;
                return new Response("invalid_api_key", { status: 401 });
            },
        });
        await assert.rejects(async () => {
            for await (const _chunk of authChannel.stream({
                model: "gpt-5.4",
                messages: [{ role: "user", content: "hi" }],
                tools: [],
                signal: new AbortController().signal,
            })) {
                // drain
            }
        });
        assert.equal(authAttempts, 1);

        // Non-retryable billing 429 must short-circuit after 1 attempt
        let billingAttempts = 0;
        const billingChannel = new OpenAiResponsesChannel({
            baseUrl: "https://api.example.test/v1",
            apiKey: "key",
            maxRetries: 3,
            retryBaseDelayMs: 5,
            fetchImpl: async () => {
                billingAttempts += 1;
                return new Response('{"error":{"code":"insufficient_quota"}}', { status: 429 });
            },
        });
        await assert.rejects(async () => {
            for await (const _chunk of billingChannel.stream({
                model: "gpt-5.4",
                messages: [{ role: "user", content: "hi" }],
                tools: [],
                signal: new AbortController().signal,
            })) {
                // drain
            }
        });
        assert.equal(billingAttempts, 1);

        // Context overflow raises typed ContextOverflowError immediately without blind retry
        let overflowAttempts = 0;
        const overflowChannel = new AnthropicMessagesChannel({
            baseUrl: "https://api.anthropic.test",
            apiKey: "key",
            maxRetries: 3,
            retryBaseDelayMs: 5,
            fetchImpl: async () => {
                overflowAttempts += 1;
                return new Response("prompt is too long: 210000 tokens > 200000 maximum", {
                    status: 400,
                });
            },
        });
        await assert.rejects(
            async () => {
                for await (const _chunk of overflowChannel.stream({
                    model: "claude-sonnet-4-6",
                    messages: [{ role: "user", content: "huge" }],
                    tools: [],
                    signal: new AbortController().signal,
                })) {
                    // drain
                }
            },
            (err: unknown) => err instanceof ContextOverflowError,
        );
        assert.equal(overflowAttempts, 1);
    });

    it("enforces per-chunk SSE idle timeout and throws StreamInterruptedError on premature EOF across protocols", async () => {
        // Stalled SSE stream triggers idleTimeoutMs
        const stalledStream = new ReadableStream<Uint8Array>({
            start(controller) {
                const encoder = new TextEncoder();
                controller.enqueue(encoder.encode("event: ping\ndata: first\n\n"));
                // Never closes or sends next chunk
            },
        });
        const events: Array<{ event?: string; data: string }> = [];
        await assert.rejects(
            async () => {
                for await (const ev of parseSseStream(stalledStream, undefined, 35)) {
                    events.push(ev);
                }
            },
            (err: unknown) => err instanceof StreamInterruptedError && err.retryable,
        );
        assert.equal(events.length, 1);

        // Premature EOF on OpenAI Responses (no response.completed) throws StreamInterruptedError
        const responsesChannel = new OpenAiResponsesChannel({
            baseUrl: "https://api.example.test/v1",
            apiKey: "k",
            maxRetries: 0,
            fetchImpl: async () =>
                createSseResponse([
                    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n',
                ]),
        });
        await assert.rejects(
            async () => {
                for await (const _c of responsesChannel.stream({
                    model: "gpt-5.4",
                    messages: [{ role: "user", content: "hi" }],
                    tools: [],
                    signal: new AbortController().signal,
                })) {
                    // drain
                }
            },
            (err: unknown) => err instanceof StreamInterruptedError,
        );

        // Premature EOF on Anthropic Messages (no message_stop) throws StreamInterruptedError
        const anthropicChannel = new AnthropicMessagesChannel({
            baseUrl: "https://api.anthropic.test",
            apiKey: "k",
            maxRetries: 0,
            fetchImpl: async () =>
                createSseResponse([
                    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
                ]),
        });
        await assert.rejects(
            async () => {
                for await (const _c of anthropicChannel.stream({
                    model: "claude-sonnet-4-6",
                    messages: [{ role: "user", content: "hi" }],
                    tools: [],
                    signal: new AbortController().signal,
                })) {
                    // drain
                }
            },
            (err: unknown) => err instanceof StreamInterruptedError,
        );
    });

    it("fixes Chat Completions duplicate fn.name, missing-index parallel tool calls, reasoning_effort, reasoning_content replay, and malformed JSON feedback", async () => {
        const sentPayloads: JsonObject[] = [];
        let callNo = 0;

        const mockFetch: FetchLike = async (_url, init) => {
            sentPayloads.push(JSON.parse(String(init?.body ?? "{}")) as JsonObject);
            callNo += 1;
            if (callNo === 1) {
                return createSseResponse([
                    'data: {"choices":[{"delta":{"reasoning_content":"Step 1 reasoning"}}]}\n\n',
                    // Two parallel calls with NO index + repeated fn.name on second delta!
                    'data: {"choices":[{"delta":{"tool_calls":[{"id":"tc_a","function":{"name":"ds_file_read","arguments":"{\\"path\\":"}}]}}]}\n\n',
                    'data: {"choices":[{"delta":{"tool_calls":[{"id":"tc_a","function":{"name":"ds_file_read","arguments":"\\"a.ts\\"}"}}]}}]}\n\n',
                    'data: {"choices":[{"delta":{"tool_calls":[{"id":"tc_b","function":{"name":"ds_file_read","arguments":"{bad json"}}]}}]}\n\n',
                    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
                    "data: [DONE]\n\n",
                ]);
            }
            return createSseResponse([
                'data: {"choices":[{"delta":{"content":"Recovered from bad JSON."},"finish_reason":"stop"}]}\n\n',
                "data: [DONE]\n\n",
            ]);
        };

        const driver = new NativeDriver({
            env: { OPENAI_API_KEY: "test-key" },
            fetchImpl: mockFetch,
        });

        const toolCallsExecuted: string[] = [];
        const result = await driver.runTurn(
            {
                id: "native-chat",
                name: "Chat",
                driver: "native",
                enabled: true,
                apiProtocol: "openai-chat",
                apiBaseUrl: "https://chat.example.test/v1",
                model: "deepseek-reasoner",
            },
            {
                thread: { ...makeThread("thread-chat-1"), model: "deepseek-reasoner" },
                turnId: "turn-chat-1",
                inputText: "Read files",
                mode: "followUp",
                reasoningEffort: "high",
                history: [],
                toolExecutor: {
                    listTools: async () => [
                        {
                            name: "ds_file_read",
                            description: "Read file",
                            inputSchema: { type: "object" },
                            source: "bridge",
                        },
                    ],
                    callTool: async (name, input) => {
                        toolCallsExecuted.push(`${name}:${JSON.stringify(input)}`);
                        return { output: "file contents" };
                    },
                },
                requestApproval: async () => "approve",
                emit: () => {},
                signal: new AbortController().signal,
            },
        );

        assert.equal(result.status, "completed");
        assert.equal(result.assistantText, "Recovered from bad JSON.");
        // Only the valid JSON call executed; the malformed one returned structured JSON parse error feedback!
        assert.deepEqual(toolCallsExecuted, ['ds_file_read:{"path":"a.ts"}']);
        assert.equal(sentPayloads[0]?.reasoning_effort, "high");

        // Second request must group both parallel tool calls into ONE assistant message with reasoning_content preserved
        const secondMsgs = sentPayloads[1]?.messages as Array<{
            role: string;
            reasoning_content?: string;
            tool_calls?: Array<{ id: string; function: { name: string } }>;
            content?: string;
            tool_call_id?: string;
        }>;
        const assistantMsgs = secondMsgs.filter((m) => m.role === "assistant");
        assert.equal(assistantMsgs.length, 1);
        assert.equal(assistantMsgs[0]?.reasoning_content, "Step 1 reasoning");
        assert.equal(assistantMsgs[0]?.tool_calls?.length, 2);
        assert.equal(assistantMsgs[0]?.tool_calls?.[0]?.function.name, "ds_file_read");
        assert.equal(assistantMsgs[0]?.tool_calls?.[1]?.function.name, "ds_file_read");

        const badToolResult = secondMsgs.find(
            (m) => m.role === "tool" && m.tool_call_id === "tc_b",
        );
        assert.ok(badToolResult);
        assert.match(badToolResult.content ?? "", /Invalid JSON arguments/i);
    });

    it("captures & replays Anthropic thinking signatures, redacted_thinking, is_error tool_results, and last-message cache_control", async () => {
        const sentPayloads: JsonObject[] = [];
        let step = 0;

        const mockFetch: FetchLike = async (_url, init) => {
            sentPayloads.push(JSON.parse(String(init?.body ?? "{}")) as JsonObject);
            step += 1;
            if (step === 1) {
                return createSseResponse([
                    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50,"cache_creation_input_tokens":100,"cache_read_input_tokens":0}}}\n\n',
                    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
                    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Deep thought"}}\n\n',
                    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_part_1"}}\n\n',
                    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"_part_2"}}\n\n',
                    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
                    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"opaque_redacted_blob"}}\n\n',
                    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
                    'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_fail","name":"ds_file_read","input":{}}}\n\n',
                    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"missing.ts\\"}"}}\n\n',
                    'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
                    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":30}}\n\n',
                    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
                ]);
            }
            return createSseResponse([
                'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":20,"cache_read_input_tokens":180}}}\n\n',
                'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
                'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"File was missing."}}\n\n',
                'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
                'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":10}}\n\n',
                'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            ]);
        };

        const driver = new NativeDriver({
            env: { ANTHROPIC_API_KEY: "sk-ant-key" },
            fetchImpl: mockFetch,
        });

        const result = await driver.runTurn(
            {
                id: "native-ant",
                name: "Anthropic",
                driver: "native",
                enabled: true,
                apiProtocol: "anthropic-messages",
                model: "claude-sonnet-4-6",
            },
            {
                thread: { ...makeThread("thread-ant-1"), model: "claude-sonnet-4-6" },
                turnId: "turn-ant-1",
                inputText: "Read missing.ts",
                mode: "followUp",
                reasoningEffort: "medium",
                history: [],
                toolExecutor: {
                    listTools: async () => [
                        {
                            name: "ds_file_read",
                            description: "Read file",
                            inputSchema: { type: "object" },
                            source: "bridge",
                        },
                    ],
                    callTool: async () => ({ output: "ENOENT: no such file", isError: true }),
                },
                requestApproval: async () => "approve",
                emit: () => {},
                signal: new AbortController().signal,
            },
        );

        assert.equal(result.status, "completed");
        assert.equal(result.assistantText, "File was missing.");

        const secondPayload = sentPayloads[1] as {
            messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
        };
        const assistantMsg = secondPayload.messages.find((m) => m.role === "assistant");
        assert.ok(assistantMsg);
        assert.deepEqual(assistantMsg.content[0], {
            type: "thinking",
            thinking: "Deep thought",
            signature: "sig_part_1_part_2",
        });
        assert.deepEqual(assistantMsg.content[1], {
            type: "redacted_thinking",
            data: "opaque_redacted_blob",
        });
        assert.equal(assistantMsg.content[2]?.type, "tool_use");

        const toolResultMsg = secondPayload.messages[secondPayload.messages.length - 1];
        assert.equal(toolResultMsg.role, "user");
        assert.equal(toolResultMsg.content[0]?.type, "tool_result");
        assert.equal(toolResultMsg.content[0]?.is_error, true);
        assert.deepEqual(toolResultMsg.content[0]?.cache_control, { type: "ephemeral" });
    });

    it("captures & replays OpenAI Responses reasoning encrypted_content, fc_* item IDs, prompt_cache_key, and handles response.incomplete", async () => {
        const sentPayloads: JsonObject[] = [];
        let step = 0;

        const mockFetch: FetchLike = async (_url, init) => {
            sentPayloads.push(JSON.parse(String(init?.body ?? "{}")) as JsonObject);
            step += 1;
            if (step === 1) {
                return createSseResponse([
                    'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"id":"rs_123","type":"reasoning","summary":[{"type":"summary_text","text":"Thinking..."}],"encrypted_content":"enc_abc_xyz"}}\n\n',
                    'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"fc_item_99","type":"function_call","call_id":"call_99","name":"ds_file_read"}}\n\n',
                    'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","item_id":"fc_item_99","arguments":"{\\"path\\":\\"x.ts\\"}"}\n\n',
                    'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":100,"output_tokens":20}}}\n\n',
                ]);
            }
            if (step === 2) {
                // Simulate response.incomplete truncating a tool call
                return createSseResponse([
                    'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"fc_trunc","type":"function_call","call_id":"call_trunc","name":"ds_file_read"}}\n\n',
                    'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_trunc","delta":"{\\"path\\":\\"cut"}\n\n',
                    'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
                ]);
            }
            return createSseResponse([
                'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Finished cleanly."}\n\n',
                'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":140,"output_tokens":12}}}\n\n',
            ]);
        };

        const driver = new NativeDriver({
            env: { OPENAI_API_KEY: "sk-test" },
            fetchImpl: mockFetch,
        });

        const events: DriverTurnEvent[] = [];
        const executedCalls: string[] = [];
        const result = await driver.runTurn(
            {
                id: "native-oai",
                name: "OpenAI",
                driver: "native",
                enabled: true,
                apiProtocol: "openai-responses",
                model: "gpt-5.4",
            },
            {
                thread: { ...makeThread("thread-oai-cache-key"), model: "gpt-5.4" },
                turnId: "turn-oai-1",
                inputText: "Inspect x.ts",
                mode: "followUp",
                reasoningEffort: "xhigh",
                history: [],
                toolExecutor: {
                    listTools: async () => [
                        {
                            name: "ds_file_read",
                            description: "Read",
                            inputSchema: { type: "object" },
                            source: "bridge",
                        },
                    ],
                    callTool: async (_name, input) => {
                        executedCalls.push(JSON.stringify(input));
                        return { output: "export const x = 1;" };
                    },
                },
                requestApproval: async () => "approve",
                emit: (ev) => events.push(ev),
                signal: new AbortController().signal,
            },
        );

        assert.equal(result.status, "completed");
        assert.equal(result.assistantText, "Finished cleanly.");
        // Truncated call from step 2 must NOT have executed!
        assert.deepEqual(executedCalls, ['{"path":"x.ts"}']);
        assert.ok(
            events.some(
                (ev) =>
                    ev.type === "notice" &&
                    ev.level === "warning" &&
                    /max_output_tokens/.test(ev.text),
            ),
        );

        assert.equal(sentPayloads[0]?.store, false);
        assert.deepEqual(sentPayloads[0]?.include, ["reasoning.encrypted_content"]);
        assert.equal(sentPayloads[0]?.prompt_cache_key, "thread-oai-cache-key");

        const step2Input = sentPayloads[1]?.input as Array<Record<string, unknown>>;
        const replayedReasoning = step2Input.find((item) => item.type === "reasoning");
        assert.ok(replayedReasoning);
        assert.equal(replayedReasoning.encrypted_content, "enc_abc_xyz");
        const replayedFnCall = step2Input.find((item) => item.type === "function_call");
        assert.ok(replayedFnCall);
        assert.equal(replayedFnCall.id, "fc_item_99");
        assert.equal(replayedFnCall.call_id, "call_99");
        assert.equal(replayedFnCall.status, "completed");
    });

    it("groups parallel tool calls, sorts memories deterministically by key, computes dynamic budget, and prunes stale tool outputs before evicting", () => {
        // Deterministic memory sorting by key (not updatedAt DESC)
        const unsortedMemories: readonly MemoryRecord[] = [
            {
                id: "m2",
                scope: "project",
                projectId: "p1",
                key: "z-last",
                title: "Z",
                content: "Last",
                tags: [],
                createdAt: "2026-01-02T00:00:00.000Z",
                updatedAt: "2026-01-05T00:00:00.000Z",
            },
            {
                id: "m1",
                scope: "project",
                projectId: "p1",
                key: "a-first",
                title: "A",
                content: "First",
                tags: [],
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            },
        ];

        const compiledA = compileContext([], { memorySnippets: unsortedMemories });
        const compiledB = compileContext([], { memorySnippets: [...unsortedMemories].reverse() });
        assert.equal(compiledA.messages[1]?.content, compiledB.messages[1]?.content);
        const memText = compiledA.messages[1]?.content ?? "";
        assert.ok(memText.indexOf("a-first") < memText.indexOf("z-last"));

        // Dynamic budget scales with contextWindow and subtracts tool schemas
        const budgetLarge = computeDynamicCharBudget({ contextWindow: 400_000 });
        const budgetSmall = computeDynamicCharBudget({ contextWindow: 32_000 });
        assert.ok(budgetLarge > budgetSmall * 5);

        // Parallel tool-call grouping + pre-compaction stale tool-result pruning
        const items: StepItem[] = [
            {
                kind: "user_message",
                id: "u1",
                threadId: "t1",
                turnId: "turn-1",
                seq: 1,
                text: "Read two files",
                createdAt: "2026-01-01T00:00:00.000Z",
            },
            {
                kind: "assistant_message",
                id: "a1",
                threadId: "t1",
                turnId: "turn-1",
                seq: 2,
                text: "Reading both in parallel.",
                createdAt: "2026-01-01T00:00:01.000Z",
            },
            {
                kind: "tool_call",
                id: "tc1",
                threadId: "t1",
                turnId: "turn-1",
                seq: 3,
                callId: "c1",
                toolName: "ds_file_read",
                source: "bridge",
                input: { path: "big.log" },
                status: "completed",
                output: `HEAD_${"X".repeat(3000)}_TAIL`,
                createdAt: "2026-01-01T00:00:02.000Z",
            },
            {
                kind: "tool_call",
                id: "tc2",
                threadId: "t1",
                turnId: "turn-1",
                seq: 4,
                callId: "c2",
                toolName: "ds_file_read",
                source: "bridge",
                input: { path: "small.ts" },
                status: "completed",
                output: "export const ok = true;",
                createdAt: "2026-01-01T00:00:02.000Z",
            },
            {
                kind: "user_message",
                id: "u2",
                threadId: "t1",
                turnId: "turn-2",
                seq: 5,
                text: "Now summarize.",
                createdAt: "2026-01-01T00:00:03.000Z",
            },
            {
                kind: "assistant_message",
                id: "a2",
                threadId: "t1",
                turnId: "turn-2",
                seq: 6,
                text: "Summary ready.",
                createdAt: "2026-01-01T00:00:04.000Z",
            },
        ];

        const prunedResult = compileContext(items, {
            maxCharBudget: 1_800,
            keepRecentItems: 2,
        });
        assert.equal(prunedResult.compactedCount, 0);
        assert.equal(prunedResult.prunedToolResultCount, 1);

        // Assistant text + BOTH parallel tool_calls grouped into ONE assistant message!
        const groupedAssistant = prunedResult.messages.find(
            (m) => m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0,
        );
        assert.ok(groupedAssistant);
        assert.equal(groupedAssistant.content, "Reading both in parallel.");
        assert.equal(groupedAssistant.toolCalls?.length, 2);

        // Stale big tool output was pruned head+tail without evicting messages!
        const bigToolMsg = prunedResult.messages.find(
            (m) => m.role === "tool" && m.toolCallId === "c1",
        );
        assert.ok(bigToolMsg);
        assert.match(bigToolMsg.content, /^HEAD_/);
        assert.match(bigToolMsg.content, /pruned \d+ chars of older tool output/);
        assert.match(bigToolMsg.content, /_TAIL$/);
    });

    it("executes read-only tools in parallel, skips remaining tools on immediate mid-turn steer, refreshes tools after agent_spawn, deduplicates $skill prompts, and triggers doom-loop guard", async () => {
        // 1. Parallel read-only execution concurrency + deterministic ordering
        let concurrentInFlight = 0;
        let maxConcurrent = 0;
        const parallelReplay = await runReplayScenario({
            name: "parallel-reads",
            inputText: "Read 3 files in parallel",
            scriptedTurns: [
                [
                    {
                        type: "tool_call",
                        id: "r1",
                        name: "ds_file_read",
                        arguments: { path: "1.ts" },
                    },
                    {
                        type: "tool_call",
                        id: "r2",
                        name: "ds_file_glob",
                        arguments: { pattern: "*.ts" },
                    },
                    {
                        type: "tool_call",
                        id: "r3",
                        name: "ds_file_grep",
                        arguments: { pattern: "foo" },
                    },
                    { type: "done" },
                ],
                [{ type: "text_delta", delta: "All read." }, { type: "done" }],
            ],
            tools: [
                {
                    descriptor: {
                        name: "ds_file_read",
                        description: "Read",
                        inputSchema: { type: "object" },
                        source: "bridge",
                    },
                    handler: async () => {
                        concurrentInFlight += 1;
                        maxConcurrent = Math.max(maxConcurrent, concurrentInFlight);
                        await new Promise((r) => setTimeout(r, 25));
                        concurrentInFlight -= 1;
                        return { output: "file-1" };
                    },
                },
                {
                    descriptor: {
                        name: "ds_file_glob",
                        description: "Glob",
                        inputSchema: { type: "object" },
                        source: "bridge",
                    },
                    handler: async () => {
                        concurrentInFlight += 1;
                        maxConcurrent = Math.max(maxConcurrent, concurrentInFlight);
                        await new Promise((r) => setTimeout(r, 25));
                        concurrentInFlight -= 1;
                        return { output: "1.ts" };
                    },
                },
                {
                    descriptor: {
                        name: "ds_file_grep",
                        description: "Grep",
                        inputSchema: { type: "object" },
                        source: "bridge",
                    },
                    handler: async () => {
                        concurrentInFlight += 1;
                        maxConcurrent = Math.max(maxConcurrent, concurrentInFlight);
                        await new Promise((r) => setTimeout(r, 25));
                        concurrentInFlight -= 1;
                        return { output: "foo:1" };
                    },
                },
            ],
        });
        assert.equal(parallelReplay.result.status, "completed");
        assert.ok(maxConcurrent >= 2, `expected parallel concurrency >= 2, got ${maxConcurrent}`);
        const toolEndIds = parallelReplay.events
            .filter(
                (e): e is Extract<DriverTurnEvent, { type: "tool_end" }> => e.type === "tool_end",
            )
            .map((e) => e.callId);
        assert.deepEqual(toolEndIds, ["r1", "r2", "r3"]);

        // 2. Immediate mid-turn steer between sequential tool calls skips remaining calls & uses plain text (no prefix mismatch)
        const steerReplay = await runReplayScenario({
            name: "immediate-steer-skip",
            inputText: "Run two shell commands",
            scriptedTurns: [
                [
                    {
                        type: "tool_call",
                        id: "b1",
                        name: "ds_bash_run",
                        arguments: { command: "echo 1" },
                    },
                    {
                        type: "tool_call",
                        id: "b2",
                        name: "ds_bash_run",
                        arguments: { command: "echo 2" },
                    },
                    { type: "done" },
                ],
                [{ type: "text_delta", delta: "Steered immediately." }, { type: "done" }],
            ],
            tools: [
                {
                    descriptor: {
                        name: "ds_bash_run",
                        description: "Bash",
                        inputSchema: { type: "object" },
                        source: "bridge",
                    },
                    handler: () => ({ output: "ok" }),
                },
            ],
            steers: [{ afterToolCall: 1, message: "Stop and pivot now." }],
        });
        assert.equal(steerReplay.toolInvocations.length, 1);
        const skippedToolEnd = steerReplay.events.find(
            (e): e is Extract<DriverTurnEvent, { type: "tool_end" }> =>
                e.type === "tool_end" && e.callId === "b2",
        );
        assert.match(skippedToolEnd?.error ?? "", /Skipped.*steering/i);
        const steerMsg = steerReplay.modelRequests[1]?.messages.find(
            (m) => m.role === "user" && m.content === "Stop and pivot now.",
        );
        assert.ok(steerMsg, "expected plain steer message matching persisted EventStore format");

        // 3. Dynamic tool refresh after agent_spawn + $skill deduplication + doom-loop guard
        let spawned = false;
        const recordedReqs: ModelStreamRequest[] = [];
        let turnStep = 0;
        const channel: ModelChannel = {
            async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
                recordedReqs.push({
                    ...req,
                    messages: [...req.messages],
                    tools: [...req.tools],
                });
                turnStep += 1;
                if (turnStep === 1) {
                    yield {
                        type: "tool_call",
                        id: "sp1",
                        name: "agent_spawn",
                        arguments: { task: "sub" },
                    };
                    yield { type: "done" };
                } else if (turnStep <= 4) {
                    // Repeat identical non-exempt tool call 3 times to trigger doom-loop guard!
                    yield {
                        type: "tool_call",
                        id: `loop_${turnStep}`,
                        name: "ds_file_read",
                        arguments: { path: "README.md" },
                    };
                    yield { type: "done" };
                } else {
                    yield { type: "text_delta", delta: "Broke out of loop." };
                    yield { type: "done" };
                }
            },
        };

        const driver = new NativeDriver({ channelFactory: () => channel });
        const events: DriverTurnEvent[] = [];
        const rawSkillHistory: readonly StepItem[] = [
            {
                kind: "user_message",
                id: "u-raw",
                threadId: "t-dyn",
                turnId: "turn-dyn-1",
                seq: 1,
                text: "$review check repo",
                createdAt: "2026-01-01T00:00:00.000Z",
            },
        ];

        const res = await driver.runTurn(
            {
                id: "native-dyn",
                name: "Dyn",
                driver: "native",
                enabled: true,
                apiProtocol: "mock",
            },
            {
                thread: makeThread("t-dyn"),
                turnId: "turn-dyn-1",
                inputText: '<skill name="review">Full instructions</skill>\ncheck repo',
                mode: "followUp",
                history: rawSkillHistory,
                toolExecutor: {
                    listTools: async () => [
                        {
                            name: "agent_spawn",
                            description: "Spawn",
                            inputSchema: { type: "object" },
                            source: "bridge",
                        },
                        {
                            name: "ds_file_read",
                            description: "Read file",
                            inputSchema: { type: "object" },
                            source: "bridge",
                        },
                        ...(spawned
                            ? [
                                  {
                                      name: "agent_poll",
                                      description: "Poll",
                                      inputSchema: { type: "object" },
                                      source: "bridge" as const,
                                  },
                              ]
                            : []),
                    ],
                    callTool: async (name) => {
                        if (name === "agent_spawn") {
                            spawned = true;
                            return { output: "spawned c1" };
                        }
                        return { output: "still running" };
                    },
                },
                requestApproval: async () => "approve",
                emit: (ev) => events.push(ev),
                signal: new AbortController().signal,
            },
        );

        assert.equal(res.status, "completed");
        assert.equal(res.assistantText, "Broke out of loop.");
        // $skill expansion replaced raw user message instead of duplicating it!
        const step1UserMsgs = recordedReqs[0].messages.filter((m) => m.role === "user");
        assert.equal(step1UserMsgs.length, 1);
        assert.match(step1UserMsgs[0].content, /Full instructions/);
        // Dynamic tool refresh exposed agent_poll on step 2 in the SAME turn!
        assert.deepEqual(
            recordedReqs[0].tools.map((t) => t.name),
            ["agent_spawn", "ds_file_read"],
        );
        assert.deepEqual(
            recordedReqs[1].tools.map((t) => t.name),
            ["agent_spawn", "ds_file_read", "agent_poll"],
        );
        // Doom-loop guard injected corrective guidance before step 5!
        assert.ok(
            recordedReqs[4].messages.some(
                (m) => m.role === "user" && m.content.includes("[System Guard]"),
            ),
        );
    });

    it("supports LLM compactConversation, auto-recovers from context overflow during runTurn, aborts active turn on rollbackConversation, and builds rich cached system prompt", async () => {
        // 1. Overflow auto-recovery during runTurn + LLM compactConversation
        let streamCalls = 0;
        const overflowChannel: ModelChannel = {
            async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
                streamCalls += 1;
                // Compaction call has empty tools and compaction system prompt
                if (
                    req.tools.length === 0 &&
                    req.messages[0]?.content.includes("context summarization assistant")
                ) {
                    yield {
                        type: "text_delta",
                        delta: "## User Goal & Constraints\nKeep strict TS.\n## Active Plan & Progress\nStep 1 done.",
                    };
                    yield { type: "usage", inputTokens: 80, outputTokens: 25 };
                    yield { type: "done" };
                    return;
                }
                if (streamCalls === 1) {
                    throw new ContextOverflowError("context_length_exceeded: too many tokens", 400);
                }
                yield { type: "text_delta", delta: "Succeeded after auto-compaction!" };
                yield { type: "usage", inputTokens: 120, outputTokens: 15 };
                yield { type: "done" };
            },
        };

        const driver = new NativeDriver({ channelFactory: () => overflowChannel });
        const longHistory: readonly StepItem[] = [
            {
                kind: "user_message",
                id: "h1",
                threadId: "t-ovf",
                turnId: "turn-0",
                seq: 1,
                text: "Initial huge task",
                createdAt: "2026-01-01T00:00:00.000Z",
            },
            {
                kind: "tool_call",
                id: "h2",
                threadId: "t-ovf",
                turnId: "turn-0",
                seq: 2,
                callId: "c-h2",
                toolName: "ds_file_read",
                source: "bridge",
                input: { path: "src/app.ts" },
                status: "completed",
                output: "export const app = 1;",
                createdAt: "2026-01-01T00:00:01.000Z",
            },
            {
                kind: "assistant_message",
                id: "h3",
                threadId: "t-ovf",
                turnId: "turn-0",
                seq: 3,
                text: "Read src/app.ts",
                createdAt: "2026-01-01T00:00:02.000Z",
            },
        ];

        const compactDirect = await driver.compactConversation(
            {
                id: "native-ovf",
                name: "Ovf",
                driver: "native",
                enabled: true,
                apiProtocol: "openai-responses",
            },
            { history: longHistory },
        );
        assert.equal(compactDirect.usedLlm, true);
        assert.match(compactDirect.summary, /User Goal & Constraints/);
        assert.match(compactDirect.summary, /src\/app\.ts/);

        // Reset counter for runTurn overflow auto-recovery test
        streamCalls = 0;
        const events: DriverTurnEvent[] = [];
        const recovered = await driver.runTurn(
            {
                id: "native-ovf",
                name: "Ovf",
                driver: "native",
                enabled: true,
                apiProtocol: "openai-responses",
            },
            {
                thread: makeThread("t-ovf"),
                turnId: "turn-ovf-1",
                inputText: "Continue work",
                mode: "followUp",
                history: longHistory,
                requestApproval: async () => "approve",
                emit: (ev) => events.push(ev),
                signal: new AbortController().signal,
            },
        );
        assert.equal(recovered.status, "completed");
        assert.equal(recovered.assistantText, "Succeeded after auto-compaction!");
        assert.ok(
            events.some((e) => e.type === "notice" && /Context window exceeded/i.test(e.text)),
        );

        // 2. rollbackConversation() aborts active turn on that thread
        let runStartedResolve!: () => void;
        const runStarted = new Promise<void>((r) => {
            runStartedResolve = r;
        });
        const blockingDriver = new NativeDriver({
            channelFactory: () => ({
                async *stream(req: ModelStreamRequest) {
                    runStartedResolve();
                    await new Promise<void>((_res, rej) => {
                        req.signal.addEventListener(
                            "abort",
                            () => {
                                const err = new Error("Aborted");
                                err.name = "AbortError";
                                rej(err);
                            },
                            { once: true },
                        );
                    });
                    yield { type: "done" };
                },
            }),
        });
        const rbThread = makeThread("t-rollback-active");
        const rbInstance: DriverInstanceConfig = {
            id: "native-rb",
            name: "RB",
            driver: "native",
            enabled: true,
            apiProtocol: "mock",
        };
        const activeTurnPromise = blockingDriver.runTurn(rbInstance, {
            thread: rbThread,
            turnId: "turn-rb-1",
            inputText: "Slow task",
            mode: "followUp",
            history: [],
            requestApproval: async () => "approve",
            emit: () => {},
            signal: new AbortController().signal,
        });
        await runStarted;
        assert.equal(
            await blockingDriver.rollbackConversation(rbInstance, rbThread, "turn-0"),
            true,
        );
        const rbResult = await activeTurnPromise;
        assert.equal(rbResult.status, "aborted");

        // 3. Rich structured system prompt discovers AGENTS.md, git branch, and skills
        const tempWorkspace = await mkdtemp(join(tmpdir(), "devshell-native-prompt-"));
        clearWorkspacePromptCache();
        try {
            await writeFile(
                join(tempWorkspace, "AGENTS.md"),
                "Always run timeout 20s tests.",
                "utf8",
            );
            await mkdir(join(tempWorkspace, ".git"), { recursive: true });
            await writeFile(
                join(tempWorkspace, ".git", "HEAD"),
                "ref: refs/heads/feat/native-v2\n",
                "utf8",
            );
            await mkdir(join(tempWorkspace, ".agents", "skills", "code-audit"), {
                recursive: true,
            });
            await writeFile(
                join(tempWorkspace, ".agents", "skills", "code-audit", "SKILL.md"),
                "---\nname: code-audit\ndescription: Audit code quality and security\n---\n# Body",
                "utf8",
            );

            const prompt = await buildNativeSystemPrompt({
                thread: {
                    ...makeThread("t-prompt"),
                    target: { instance: "local", path: tempWorkspace },
                },
                tools: [
                    {
                        name: "ds_file_edit",
                        description: "Edit",
                        inputSchema: { type: "object" },
                        source: "bridge",
                    },
                ],
            });
            assert.match(prompt, /Begin Patch/);
            assert.match(prompt, new RegExp(tempWorkspace.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
            assert.match(prompt, /feat\/native-v2/);
            assert.match(prompt, /Always run timeout 20s tests\./);
            assert.match(prompt, /\$code-audit/);
            assert.match(prompt, /Audit code quality and security/);
        } finally {
            clearWorkspacePromptCache();
            await rm(tempWorkspace, { recursive: true, force: true });
        }
    });

    it("recovers cleanly from mid-SSE TypeError('terminated') after partial text_delta and 429/503 faults with zero corrupted tool calls", async () => {
        const readFileTool: DriverToolDescriptor = {
            name: "ds_file_read",
            description: "Read a file",
            inputSchema: {
                type: "object",
                properties: { path: { type: "string" } },
                required: ["path"],
            },
            source: "bridge",
        };
        assert.equal(DEFAULT_MAX_RETRIES, 4);
        assert.equal(isRetryableModelError(new TypeError("terminated")), true);
        assert.equal(
            isRetryableModelError(
                new StreamInterruptedError("terminated", { cause: new TypeError("terminated") }),
            ),
            true,
        );

        // 1. Full chaos sequence via OpenAiResponsesChannel:
        //    Attempt 1: 429 -> Attempt 2: 503 -> Attempt 3: 200 + partial SSE text_delta + TCP reset (TypeError("terminated"))
        //    -> NativeDriver step-level retry resets buffers with fresh itemId -> Attempt 4: 200 OK tool_call -> Attempt 5: final text!
        let fetchCount = 0;
        const encoder = new TextEncoder();
        const chaosFetch: FetchLike = async () => {
            fetchCount += 1;
            if (fetchCount === 1) {
                return new Response("Too many requests", {
                    status: 429,
                    headers: { "retry-after-ms": "2" },
                });
            }
            if (fetchCount === 2) {
                return new Response("Service unavailable", { status: 503 });
            }
            if (fetchCount === 3) {
                const brokenStream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(
                            encoder.encode(
                                'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"CORRUPT_PARTIAL_"}\n\n',
                            ),
                        );
                        controller.error(new TypeError("terminated"));
                    },
                });
                return new Response(brokenStream, {
                    status: 200,
                    headers: { "content-type": "text/event-stream" },
                });
            }
            if (fetchCount === 4) {
                return createSseResponse([
                    'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_ok","call_id":"call_ok","name":"ds_file_read"}}\n\n',
                    'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","item_id":"fc_ok","call_id":"call_ok","name":"ds_file_read","arguments":"{\\"path\\":\\"ok.ts\\"}"}\n\n',
                    'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":50,"output_tokens":10}}}\n\n',
                ]);
            }
            return createSseResponse([
                'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Clean final answer."}\n\n',
                'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":60,"output_tokens":8}}}\n\n',
            ]);
        };

        const driver = new NativeDriver({
            env: { OPENAI_API_KEY: "test-key" },
            fetchImpl: chaosFetch,
            retryBaseDelayMs: 2,
        });
        const toolCalls: string[] = [];
        const events: DriverTurnEvent[] = [];
        const res = await driver.runTurn(
            {
                id: "native-chaos",
                name: "Chaos",
                driver: "native",
                enabled: true,
                apiProtocol: "openai-responses",
                apiBaseUrl: "https://api.example.test/v1",
                model: "gpt-5.4",
            },
            {
                thread: makeThread("t-chaos"),
                turnId: "turn-chaos-1",
                inputText: "Read ok.ts",
                mode: "followUp",
                history: [],
                toolExecutor: {
                    listTools: async () => [readFileTool],
                    callTool: async (name, input) => {
                        toolCalls.push(`${name}:${JSON.stringify(input)}`);
                        return { output: "export const ok = 1;" };
                    },
                },
                requestApproval: async () => "approve",
                emit: (ev) => events.push(ev),
                signal: new AbortController().signal,
            },
        );

        assert.equal(res.status, "completed");
        assert.equal(res.assistantText, "Clean final answer.");
        assert.equal(fetchCount, 5);
        assert.deepEqual(toolCalls, ['ds_file_read:{"path":"ok.ts"}']);
        assert.ok(!res.assistantText.includes("CORRUPT_PARTIAL_"));

        // 2. Direct raw TypeError("terminated") after partial text_delta on a custom channel
        //    retries with a fresh assistantItemId and drops partial text from finalAssistantText
        let customCalls = 0;
        const rawDriver = new NativeDriver({
            retryBaseDelayMs: 2,
            channelFactory: () => ({
                async *stream() {
                    customCalls += 1;
                    if (customCalls === 1) {
                        yield { type: "thinking_delta", delta: "partial-think" };
                        yield { type: "text_delta", delta: "partial-text" };
                        throw new TypeError("terminated");
                    }
                    yield { type: "thinking_delta", delta: "clean-think" };
                    yield { type: "text_delta", delta: "Recovered text." };
                    yield { type: "done" };
                },
            }),
        });
        const rawEvents: DriverTurnEvent[] = [];
        const rawRes = await rawDriver.runTurn(
            {
                id: "native-raw",
                name: "Raw",
                driver: "native",
                enabled: true,
                apiProtocol: "mock",
            },
            {
                thread: makeThread("t-raw-reset"),
                turnId: "turn-raw-1",
                inputText: "Say hello",
                mode: "followUp",
                history: [],
                requestApproval: async () => "approve",
                emit: (ev) => rawEvents.push(ev),
                signal: new AbortController().signal,
            },
        );
        assert.equal(rawRes.status, "completed");
        assert.equal(rawRes.assistantText, "Recovered text.");
        assert.equal(customCalls, 2);
        const assistantDeltas = rawEvents.filter(
            (e): e is Extract<DriverTurnEvent, { type: "assistant_delta" }> =>
                e.type === "assistant_delta",
        );
        assert.equal(assistantDeltas.length, 2);
        assert.notEqual(
            assistantDeltas[0]?.itemId,
            assistantDeltas[1]?.itemId,
            "retry after mid-stream interruption must use a fresh assistantItemId",
        );
    });

    it("returns { compacted: true, summary } from thread-based compactConversation and preserves it cleanly on subsequent turns", async () => {
        const capturedRequests: ModelStreamRequest[] = [];
        const driver = new NativeDriver({
            channelFactory: () => ({
                async *stream(req: ModelStreamRequest) {
                    capturedRequests.push({
                        ...req,
                        messages: [...req.messages],
                        tools: [...req.tools],
                    });
                    if (
                        req.tools.length === 0 &&
                        req.messages[0]?.content.includes("context summarization assistant")
                    ) {
                        yield {
                            type: "text_delta",
                            delta: "## User Goal & Constraints\n- Export `computeTokenHash`\n- Error code `ERR_TOKEN_EXPIRED`\n- Forbidden: `eval`",
                        };
                        yield { type: "done" };
                        return;
                    }
                    yield {
                        type: "text_delta",
                        delta: "Using computeTokenHash and ERR_TOKEN_EXPIRED.",
                    };
                    yield { type: "done" };
                },
            }),
        });

        const instance: DriverInstanceConfig = {
            id: "native-cmp",
            name: "Cmp",
            driver: "native",
            enabled: true,
            apiProtocol: "openai-responses",
        };
        const thread = makeThread("t-cmp-1");
        const history: readonly StepItem[] = [
            {
                kind: "user_message",
                id: "u1",
                threadId: thread.id,
                turnId: "turn-1",
                seq: 1,
                text: "Must export computeTokenHash, return ERR_TOKEN_EXPIRED, never use eval.",
                createdAt: "2026-01-01T00:00:00.000Z",
            },
            {
                kind: "assistant_message",
                id: "a1",
                threadId: thread.id,
                turnId: "turn-1",
                seq: 2,
                text: "Noted all constraints.",
                createdAt: "2026-01-01T00:00:01.000Z",
            },
        ];

        const compactOut = await driver.compactConversation(instance, thread, undefined, history);
        assert.equal(compactOut.compacted, true);
        assert.ok(compactOut.summary);
        assert.match(compactOut.summary, /computeTokenHash/);
        assert.match(compactOut.summary, /ERR_TOKEN_EXPIRED/);
        assert.match(compactOut.summary, /eval/);
        assert.match(capturedRequests[0]?.messages[0]?.content ?? "", /Turn 1 constraints/i);

        // Next turn passes Orchestrator-updated thread with compactionSummary + synthetic notice:
        // NativeDriver must include the summary ONCE (no duplication, no truncation).
        const compactedThread: ThreadRecord = {
            ...thread,
            compactionSummary: compactOut.summary,
            compactedUpToSeq: 3,
        };
        const nextHistory: readonly StepItem[] = [
            {
                kind: "system_notice",
                id: `compacted:${thread.id}:3`,
                threadId: thread.id,
                seq: 3,
                level: "info",
                text: `[Compacted Conversation Summary]\n${compactOut.summary}`,
                createdAt: "2026-01-01T00:00:02.000Z",
            },
            {
                kind: "user_message",
                id: "u2",
                threadId: thread.id,
                turnId: "turn-2",
                seq: 4,
                text: "Implement the function now.",
                createdAt: "2026-01-01T00:00:03.000Z",
            },
        ];
        const turn2 = await driver.runTurn(instance, {
            thread: compactedThread,
            turnId: "turn-2",
            inputText: "Implement the function now.",
            mode: "followUp",
            history: nextHistory,
            requestApproval: async () => "approve",
            emit: () => {},
            signal: new AbortController().signal,
        });
        assert.equal(turn2.status, "completed");
        const turn2Messages = capturedRequests[1]?.messages ?? [];
        const summaryOccurrences = turn2Messages.filter((m) =>
            m.content.includes("ERR_TOKEN_EXPIRED"),
        );
        assert.equal(summaryOccurrences.length, 1, "compaction summary must appear exactly once");
        assert.equal(summaryOccurrences[0]?.content, compactOut.summary);
    });

    it("serializes static fields (instructions/system + tools) before mutable input/messages across all protocols for KV prefix stability", async () => {
        const readFileTool: DriverToolDescriptor = {
            name: "ds_file_read",
            description: "Read a file",
            inputSchema: {
                type: "object",
                properties: { path: { type: "string" } },
                required: ["path"],
            },
            source: "bridge",
        };
        const rawBodies: string[] = [];

        // 1. OpenAI Responses
        const responsesChannel = new OpenAiResponsesChannel({
            baseUrl: "https://api.example.test/v1",
            apiKey: "test-key",
            mode: "responses",
            maxRetries: 0,
            fetchImpl: async (_url, init) => {
                rawBodies.push(String(init?.body ?? ""));
                return createSseResponse([
                    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n',
                    'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":2}}}\n\n',
                ]);
            },
        });
        for await (const _chunk of responsesChannel.stream({
            model: "gpt-5.4",
            threadId: "thread-prefix-1",
            reasoningEffort: "high",
            maxTokens: 1024,
            messages: [
                { role: "system", content: "Static system instructions" },
                { role: "user", content: "Growing conversation input" },
            ],
            tools: [readFileTool],
            signal: new AbortController().signal,
        })) {
            // drain
        }
        const responsesKeys = Object.keys(
            JSON.parse(rawBodies[0] ?? "{}") as Record<string, unknown>,
        );
        assert.deepEqual(responsesKeys, [
            "model",
            "store",
            "stream",
            "include",
            "prompt_cache_key",
            "reasoning",
            "max_output_tokens",
            "instructions",
            "tools",
            "input",
        ]);
        assert.ok(rawBodies[0]!.indexOf('"instructions":') < rawBodies[0]!.indexOf('"input":'));
        assert.ok(rawBodies[0]!.indexOf('"tools":') < rawBodies[0]!.indexOf('"input":'));

        // 2. OpenAI Chat Completions
        const chatChannel = new OpenAiResponsesChannel({
            baseUrl: "https://api.example.test/v1",
            apiKey: "test-key",
            mode: "chat",
            maxRetries: 0,
            fetchImpl: async (_url, init) => {
                rawBodies.push(String(init?.body ?? ""));
                return createSseResponse([
                    'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
                    "data: [DONE]\n\n",
                ]);
            },
        });
        for await (const _chunk of chatChannel.stream({
            model: "gpt-5.4",
            reasoningEffort: "medium",
            maxTokens: 1024,
            messages: [
                { role: "system", content: "Static system instructions" },
                { role: "user", content: "Growing chat messages" },
            ],
            tools: [readFileTool],
            signal: new AbortController().signal,
        })) {
            // drain
        }
        const chatKeys = Object.keys(JSON.parse(rawBodies[1] ?? "{}") as Record<string, unknown>);
        assert.deepEqual(chatKeys, [
            "model",
            "stream",
            "stream_options",
            "reasoning_effort",
            "max_tokens",
            "tools",
            "messages",
        ]);

        // 3. Anthropic Messages
        const anthropicChannel = new AnthropicMessagesChannel({
            baseUrl: "https://api.anthropic.test",
            apiKey: "test-key",
            maxRetries: 0,
            fetchImpl: async (_url, init) => {
                rawBodies.push(String(init?.body ?? ""));
                return createSseResponse([
                    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
                    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
                    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
                    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
                    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
                    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
                ]);
            },
        });
        for await (const _chunk of anthropicChannel.stream({
            model: "claude-sonnet-4-6",
            reasoningEffort: "low",
            maxTokens: 2048,
            messages: [
                { role: "system", content: "Static system instructions" },
                { role: "user", content: "Growing anthropic messages" },
            ],
            tools: [readFileTool],
            signal: new AbortController().signal,
        })) {
            // drain
        }
        const anthropicKeys = Object.keys(
            JSON.parse(rawBodies[2] ?? "{}") as Record<string, unknown>,
        );
        assert.deepEqual(anthropicKeys, [
            "model",
            "max_tokens",
            "stream",
            "thinking",
            "system",
            "tools",
            "messages",
        ]);
    });

    it("adapts buildNativeSystemPrompt dynamically across devshell-disabled vs devshell-strict/local-hybrid with tool_search/tool_call and attachedEnvironments", async () => {
        // 1. devshell-disabled: no ds_file_* tools, only plan_update/plan_read
        const disabledPrompt = await buildNativeSystemPrompt({
            thread: {
                ...makeThread("t-prompt-disabled"),
                executionMode: "devshell-disabled",
                target: { instance: "local", path: "/repo" },
            },
            tools: [
                {
                    name: "plan_update",
                    description: "Update plan",
                    inputSchema: { type: "object" },
                    source: "bridge",
                },
                {
                    name: "plan_read",
                    description: "Read plan",
                    inputSchema: { type: "object" },
                    source: "bridge",
                },
            ],
            attachedEnvironments: [{ instance: "local", workspace: "/repo" }],
            primaryInstance: "local",
            discoverWorkspaceFiles: false,
        });

        assert.doesNotMatch(disabledPrompt, /ds_file_read|ds_file_glob|ds_file_grep|ds_file_edit/);
        assert.doesNotMatch(disabledPrompt, /Begin Patch/);
        assert.doesNotMatch(disabledPrompt, /ds_environ_info|ds_environ_remote/);
        assert.doesNotMatch(disabledPrompt, /tool_search/);
        assert.doesNotMatch(disabledPrompt, /## Attached Environments/);
        assert.match(disabledPrompt, /plan_update/);
        assert.match(disabledPrompt, /plan_read/);

        // 2. devshell-strict / local-hybrid: full file tools + tool_search/tool_call + remote attached environments
        const hybridPrompt = await buildNativeSystemPrompt({
            thread: {
                ...makeThread("t-prompt-hybrid"),
                executionMode: "local-hybrid",
                target: { instance: "local", path: "/repo" },
            },
            tools: [
                {
                    name: "ds_file_read",
                    description: "Read",
                    inputSchema: { type: "object" },
                    source: "bridge",
                },
                {
                    name: "ds_file_glob",
                    description: "Glob",
                    inputSchema: { type: "object" },
                    source: "bridge",
                },
                {
                    name: "ds_file_grep",
                    description: "Grep",
                    inputSchema: { type: "object" },
                    source: "bridge",
                },
                {
                    name: "ds_file_edit",
                    description: "Edit",
                    inputSchema: { type: "object" },
                    source: "bridge",
                },
                {
                    name: "plan_update",
                    description: "Plan",
                    inputSchema: { type: "object" },
                    source: "bridge",
                },
                {
                    name: "tool_search",
                    description: "Search tools",
                    inputSchema: { type: "object" },
                    source: "bridge",
                },
                {
                    name: "tool_call",
                    description: "Call deferred tool",
                    inputSchema: { type: "object" },
                    source: "bridge",
                },
            ],
            attachedEnvironments: [
                { instance: "local", workspace: "/repo" },
                { instance: "gpu-box", workspace: "/srv/train" },
                { instance: "staging" },
            ],
            primaryInstance: "local",
            discoverWorkspaceFiles: false,
        });

        assert.match(hybridPrompt, /`ds_file_read`, `ds_file_glob`, `ds_file_grep`/);
        assert.match(hybridPrompt, /Begin Patch/);
        assert.match(hybridPrompt, /plan_update/);
        assert.doesNotMatch(hybridPrompt, /ds_environ_info|ds_environ_remote/);
        assert.match(
            hybridPrompt,
            /Additional tools \(background tasks `ds_task_\*`, `ds_code_eval`, remote\/extension tools, memory, board, and subagent management\) are discovered via `tool_search` and invoked via `tool_call`\./,
        );
        assert.match(hybridPrompt, /## Attached Environments/);
        assert.match(hybridPrompt, /local: \/repo \(primary\)/);
        assert.match(hybridPrompt, /gpu-box: \/srv\/train/);
        assert.match(hybridPrompt, /staging: home/);
        assert.match(hybridPrompt, /pass `instance` on supported `ds_\*` tools/);
    });

    it("preserves immutable tools[] prefix in deferred-proxy mode and enforces plan-mode / parallel-safe classification for tool_search and tool_call", async () => {
        assert.ok(PLAN_MODE_READ_ONLY_TOOLS.has("tool_search"));
        assert.ok(WORKSPACE_AUTO_ALLOWED_TOOLS.has("tool_search"));
        assert.ok(PARALLEL_SAFE_READ_ONLY_TOOLS.has("tool_search"));
        assert.ok(!PLAN_MODE_READ_ONLY_TOOLS.has("tool_call"));

        const toolSearchDesc: DriverToolDescriptor = {
            name: "tool_search",
            description: "Discover deferred tools",
            inputSchema: { type: "object" },
            source: "bridge",
        };
        const toolCallDesc: DriverToolDescriptor = {
            name: "tool_call",
            description: "Invoke deferred tool",
            inputSchema: { type: "object" },
            source: "bridge",
        };
        const agentSpawnDesc: DriverToolDescriptor = {
            name: "agent_spawn",
            description: "Spawn subagent",
            inputSchema: { type: "object" },
            source: "bridge",
        };

        // 1. Deferred-proxy KV cache stability: tools[] stays immutable after agent_spawn
        let spawned = false;
        let listCalls = 0;
        const deferredReqs: ModelStreamRequest[] = [];
        let deferredStep = 0;
        const deferredDriver = new NativeDriver({
            channelFactory: () => ({
                async *stream(req: ModelStreamRequest) {
                    deferredReqs.push({
                        ...req,
                        messages: [...req.messages],
                        tools: [...req.tools],
                    });
                    deferredStep += 1;
                    if (deferredStep === 1) {
                        yield {
                            type: "tool_call",
                            id: "call_spawn_1",
                            name: "agent_spawn",
                            arguments: { task: "subtask" },
                        };
                        yield { type: "done" };
                    } else {
                        yield { type: "text_delta", delta: "Done without mutating tools." };
                        yield { type: "done" };
                    }
                },
            }),
        });

        const deferredRes = await deferredDriver.runTurn(
            {
                id: "native-deferred",
                name: "Deferred",
                driver: "native",
                enabled: true,
                apiProtocol: "mock",
            },
            {
                thread: makeThread("t-deferred-kv"),
                turnId: "turn-deferred-1",
                inputText: "Spawn helper",
                mode: "followUp",
                history: [],
                attachedEnvironments: [{ instance: "gpu-1", workspace: "/work" }],
                toolExecutor: {
                    listTools: async () => {
                        listCalls += 1;
                        return [
                            toolSearchDesc,
                            toolCallDesc,
                            agentSpawnDesc,
                            ...(spawned
                                ? [
                                      {
                                          name: "agent_poll",
                                          description: "Poll",
                                          inputSchema: { type: "object" },
                                          source: "bridge" as const,
                                      },
                                  ]
                                : []),
                        ];
                    },
                    callTool: async (name) => {
                        if (name === "agent_spawn") {
                            spawned = true;
                            return { output: "spawned c1" };
                        }
                        return { output: "ok" };
                    },
                },
                requestApproval: async () => "approve",
                emit: () => {},
                signal: new AbortController().signal,
            },
        );

        assert.equal(deferredRes.status, "completed");
        assert.equal(listCalls, 1, "deferred-proxy mode must NOT re-list tools mid-turn");
        assert.deepEqual(
            deferredReqs[0].tools.map((t) => t.name),
            ["tool_search", "tool_call", "agent_spawn"],
        );
        assert.deepEqual(
            deferredReqs[1].tools.map((t) => t.name),
            ["tool_search", "tool_call", "agent_spawn"],
        );
        assert.match(deferredReqs[0].messages[0].content, /## Attached Environments/);
        assert.match(deferredReqs[0].messages[0].content, /gpu-1: \/work/);

        // 2. Plan mode: allows tool_search + read-only tool_call (and runs them in parallel),
        //    blocks mutating tool_call without invoking executor, and never double-prompts bridge tools.
        let planStep = 0;
        let inFlight = 0;
        let maxConcurrency = 0;
        const executedCalls: Array<{ name: string; input: unknown }> = [];
        let approvalRequests = 0;
        const planReqs: ModelStreamRequest[] = [];

        const planDriver = new NativeDriver({
            channelFactory: () => ({
                async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
                    planReqs.push({
                        ...req,
                        messages: [...req.messages],
                        tools: [...req.tools],
                    });
                    planStep += 1;
                    if (planStep === 1) {
                        yield {
                            type: "tool_call",
                            id: "call_ts_1",
                            name: "tool_search",
                            arguments: { query: "memory" },
                        };
                        yield {
                            type: "tool_call",
                            id: "call_tc_ro",
                            name: "tool_call",
                            arguments: { name: "memory_search", arguments: { query: "auth" } },
                        };
                        yield {
                            type: "tool_call",
                            id: "call_tc_mut",
                            name: "tool_call",
                            arguments: { name: "ds_bash_run", arguments: { command: "rm -rf /" } },
                        };
                        yield { type: "done" };
                    } else {
                        yield { type: "text_delta", delta: "Plan complete." };
                        yield { type: "done" };
                    }
                },
            }),
        });

        const planEvents: DriverTurnEvent[] = [];
        const planRes = await planDriver.runTurn(
            {
                id: "native-plan-proxy",
                name: "PlanProxy",
                driver: "native",
                enabled: true,
                apiProtocol: "mock",
            },
            {
                thread: makeThread("t-plan-proxy"),
                turnId: "turn-plan-proxy-1",
                inputText: "Research in plan mode",
                mode: "followUp",
                approvalProfile: "plan",
                history: [],
                toolExecutor: {
                    listTools: async () => [toolSearchDesc, toolCallDesc, agentSpawnDesc],
                    callTool: async (name, input) => {
                        inFlight += 1;
                        maxConcurrency = Math.max(maxConcurrency, inFlight);
                        executedCalls.push({ name, input });
                        await new Promise((resolve) => setTimeout(resolve, 15));
                        inFlight -= 1;
                        return { output: `ok:${name}` };
                    },
                },
                requestApproval: async () => {
                    approvalRequests += 1;
                    return "approve";
                },
                emit: (ev) => planEvents.push(ev),
                signal: new AbortController().signal,
            },
        );

        assert.equal(planRes.status, "completed");
        assert.equal(approvalRequests, 0);
        // tool_search and tool_call remain visible in plan mode; agent_spawn is filtered out
        assert.deepEqual(
            planReqs[0].tools.map((t) => t.name),
            ["tool_search", "tool_call"],
        );
        // tool_search and read-only tool_call(memory_search) ran in parallel; mutating tool_call(ds_bash_run) was blocked!
        assert.equal(maxConcurrency, 2);
        assert.equal(executedCalls.length, 2);
        assert.deepEqual(
            executedCalls.map((c) => c.name),
            ["tool_search", "tool_call"],
        );
        const blockedToolEnd = planEvents.find(
            (ev): ev is Extract<DriverTurnEvent, { type: "tool_end" }> =>
                ev.type === "tool_end" && ev.callId === "call_tc_mut",
        );
        assert.ok(blockedToolEnd?.error);
        assert.match(blockedToolEnd.error, /ds_bash_run.*blocked in plan mode/i);
    });

    it("recognizes context windows for gpt-6, deepseek, qwen, kimi/k3, and gemini models", async () => {
        assert.equal(findKnownContextWindow("gemini-2.5-pro"), 1_000_000);
        assert.equal(findKnownContextWindow("google/gemini-3-flash"), 1_000_000);
        assert.equal(findKnownContextWindow("gpt-6"), 400_000);
        assert.equal(findKnownContextWindow("gpt-6-mini"), 400_000);
        assert.equal(findKnownContextWindow("deepseek-chat"), 128_000);
        assert.equal(findKnownContextWindow("deepseek/deepseek-reasoner"), 128_000);
        assert.equal(findKnownContextWindow("qwen3-coder"), 128_000);
        assert.equal(findKnownContextWindow("qwen-2.5-72b"), 128_000);
        assert.equal(findKnownContextWindow("kimi-k2.5"), 262_144);
        assert.equal(findKnownContextWindow("k3-preview"), 262_144);
        assert.equal(findKnownContextWindow("unknown-custom-model"), undefined);

        const driver = new NativeDriver();
        const health = await driver.probe({
            id: "native-known-ctx",
            name: "Known Context",
            driver: "native",
            enabled: true,
            apiProtocol: "openai-responses",
            extraEnv: { OPENAI_API_KEY: "test-key" },
            models: ["gpt-6", "deepseek-r1", "qwen3-coder", "kimi-k2", "gemini-2.5-pro"],
        });
        const byId = new Map(health.modelDescriptors?.map((d) => [d.id, d.contextWindow]));
        assert.equal(byId.get("gpt-6"), 400_000);
        assert.equal(byId.get("deepseek-r1"), 128_000);
        assert.equal(byId.get("qwen3-coder"), 128_000);
        assert.equal(byId.get("kimi-k2"), 262_144);
        assert.equal(byId.get("gemini-2.5-pro"), 1_000_000);
    });

    it("caps ContextCompiler inline memorySnippets to MAX_INLINE_MEMORY_CHARS with a concise index and trailing truncation note", () => {
        const manyMemories: MemoryRecord[] = Array.from({ length: 30 }, (_, idx) => {
            const num = String(idx + 1).padStart(2, "0");
            return {
                id: `mem-${num}`,
                scope: "project",
                projectId: "proj-1",
                key: `rule-${num}`,
                title: `Rule ${num}`,
                content: `Detailed engineering convention ${num}: ${"x".repeat(400)}`,
                tags: ["policy"],
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            };
        });

        const compiled = compileContext([], {
            memorySnippets: manyMemories,
        });

        const memoryMsg = compiled.messages[1];
        assert.equal(memoryMsg.role, "system");
        assert.ok(
            memoryMsg.content.length <= MAX_INLINE_MEMORY_CHARS,
            `expected memory index <= ${MAX_INLINE_MEMORY_CHARS} chars, got ${memoryMsg.content.length}`,
        );
        assert.match(memoryMsg.content, /^- \[project\/rule-01\] Rule 01: /m);
        assert.match(
            memoryMsg.content,
            /\(\+\d+ more memories; use memory_search\/memory_get via tool_search\)$/,
        );

        // Verify omitted count matches exact remaining entries
        const renderedLines = memoryMsg.content
            .split("\n")
            .filter((line) => line.startsWith("- [project/rule-"));
        const match = /\(\+(\d+) more memories;/.exec(memoryMsg.content);
        assert.ok(match);
        assert.equal(renderedLines.length + Number(match[1]), manyMemories.length);
    });

    it("cleans plan_update from DEFAULT_NATIVE_SYSTEM_PROMPT, gates Attached Environments & PTC on devshell-disabled, and renders availableRemoteInstances", async () => {
        assert.doesNotMatch(DEFAULT_NATIVE_SYSTEM_PROMPT, /plan_update|plan_read/);

        // Even if attachedEnvironments, availableRemoteInstances, and PTC are provided,
        // devshell-disabled must NEVER mention Attached Environments or ds_*.
        const disabledPrompt = await buildNativeSystemPrompt({
            thread: {
                ...makeThread("t-disabled-gate"),
                executionMode: "devshell-disabled",
                target: { instance: "local", path: "/repo" },
            },
            tools: [],
            attachedEnvironments: [
                { instance: "local", workspace: "/repo" },
                { instance: "gpu-box", workspace: "/srv/train" },
            ],
            availableRemoteInstances: ["gpu-box", "staging"],
            enableProgrammaticToolCalling: true,
            primaryInstance: "local",
            discoverWorkspaceFiles: false,
        });
        assert.doesNotMatch(disabledPrompt, /Attached Environments/);
        assert.doesNotMatch(disabledPrompt, /ds_/);
        assert.doesNotMatch(disabledPrompt, /gpu-box|staging/);

        // When not disabled and no explicit attachedEnvironments, availableRemoteInstances is rendered.
        const remoteOnlyPrompt = await buildNativeSystemPrompt({
            thread: {
                ...makeThread("t-remote-avail"),
                executionMode: "local-hybrid",
                target: { instance: "local", path: "/repo" },
            },
            tools: [],
            availableRemoteInstances: ["gpu-box", "staging"],
            primaryInstance: "local",
            discoverWorkspaceFiles: false,
        });
        assert.match(remoteOnlyPrompt, /## Attached Environments/);
        assert.match(remoteOnlyPrompt, /local: \/repo \(primary\)/);
        assert.match(remoteOnlyPrompt, /gpu-box, staging/);
    });

    it("registers native ask_user tool when requestUserInput is provided, works in plan mode, and handles answers & cancellation", async () => {
        const recordedRequests: ModelStreamRequest[] = [];
        let step = 0;
        const driver = new NativeDriver({
            channelFactory: () => ({
                async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
                    recordedRequests.push({
                        ...req,
                        messages: [...req.messages],
                        tools: [...req.tools],
                    });
                    step += 1;
                    if (step === 1) {
                        yield {
                            type: "tool_call",
                            id: "ask-1",
                            name: ASK_USER_TOOL_NAME,
                            arguments: {
                                header: "Database",
                                prompt: "Which database should we target?",
                                options: [
                                    { id: "pg", label: "PostgreSQL" },
                                    { id: "sqlite", label: "SQLite" },
                                ],
                                allowFreeText: true,
                            },
                        };
                        yield { type: "done" };
                    } else if (step === 2) {
                        yield {
                            type: "tool_call",
                            id: "ask-2",
                            name: ASK_USER_TOOL_NAME,
                            arguments: {
                                prompt: "Confirm migration window?",
                            },
                        };
                        yield { type: "done" };
                    } else {
                        yield { type: "text_delta", delta: "Proceeding with PostgreSQL." };
                        yield { type: "done" };
                    }
                },
            }),
        });

        let questionCount = 0;
        let approvalCalls = 0;
        const res = await driver.runTurn(
            {
                id: "native-ask",
                name: "AskUser",
                driver: "native",
                enabled: true,
                apiProtocol: "mock",
            },
            {
                thread: makeThread("t-ask-user"),
                turnId: "turn-ask-1",
                inputText: "Set up DB",
                mode: "followUp",
                approvalProfile: "plan",
                history: [],
                requestApproval: async () => {
                    approvalCalls += 1;
                    return "approve";
                },
                requestUserInput: async (req) => {
                    questionCount += 1;
                    if (questionCount === 1) {
                        assert.equal(req.header, "Database");
                        assert.equal(req.options?.length, 2);
                        return {
                            cancelled: false,
                            selectedOptionIds: ["pg"],
                            answer: "Use version 16",
                        };
                    }
                    return { cancelled: true };
                },
                emit: () => {},
                signal: new AbortController().signal,
            },
        );

        assert.equal(res.status, "completed");
        assert.equal(res.assistantText, "Proceeding with PostgreSQL.");
        assert.equal(approvalCalls, 0, "ask_user must never trigger tool approval");
        assert.equal(questionCount, 2);
        assert.ok(recordedRequests[0].tools.some((t) => t.name === ASK_USER_TOOL_NAME));
        assert.match(recordedRequests[0].messages[0].content, /`ask_user`/);

        // Verify tool outputs fed back to the model
        const toolMsgs = recordedRequests[2].messages.filter((m) => m.role === "tool");
        assert.equal(toolMsgs.length, 2);
        assert.match(toolMsgs[0].content, /Selected options: pg \(PostgreSQL\)/);
        assert.match(toolMsgs[0].content, /Answer: Use version 16/);
        assert.match(toolMsgs[1].content, /cancelled/i);
    });

    it("exempts agent_poll and ds_task_input (direct and proxied) from identical-call doom-loop guard and emits tool_call -> innerName cleanly", async () => {
        const recordedRequests: ModelStreamRequest[] = [];
        let step = 0;
        const driver = new NativeDriver({
            channelFactory: () => ({
                async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
                    recordedRequests.push({
                        ...req,
                        messages: [...req.messages],
                        tools: [...req.tools],
                    });
                    step += 1;
                    if (step <= 4) {
                        // Poll agent_poll 4 identical times in a row — must NOT trigger doom-loop guard!
                        yield {
                            type: "tool_call",
                            id: `poll_${step}`,
                            name: "agent_poll",
                            arguments: { agents: ["worker-1"], cursor: 0 },
                        };
                        yield { type: "done" };
                    } else if (step <= 8) {
                        // Call ds_task_input via tool_call deferred proxy 4 times in a row — also exempt!
                        yield {
                            type: "tool_call",
                            id: `proxy_task_${step}`,
                            name: "tool_call",
                            arguments: {
                                name: "ds_task_input",
                                arguments: { taskId: "bg-1", input: "" },
                            },
                        };
                        yield { type: "done" };
                    } else {
                        yield { type: "text_delta", delta: "All polling finished cleanly." };
                        yield { type: "done" };
                    }
                },
            }),
        });

        const events: DriverTurnEvent[] = [];
        const res = await driver.runTurn(
            {
                id: "native-poll",
                name: "Poll",
                driver: "native",
                enabled: true,
                apiProtocol: "mock",
            },
            {
                thread: makeThread("t-poll-exempt"),
                turnId: "turn-poll-1",
                inputText: "Wait for child and task",
                mode: "followUp",
                approvalProfile: "full-auto",
                history: [],
                toolExecutor: {
                    listTools: async () => [
                        {
                            name: "agent_poll",
                            description: "Poll child agents",
                            inputSchema: { type: "object" },
                            source: "bridge",
                        },
                        {
                            name: "tool_call",
                            description: "Call deferred tool",
                            inputSchema: { type: "object" },
                            source: "bridge",
                        },
                    ],
                    callTool: async () => ({ output: "running" }),
                },
                requestApproval: async () => "approve",
                emit: (ev) => events.push(ev),
                signal: new AbortController().signal,
            },
        );

        assert.equal(res.status, "completed");
        assert.equal(res.assistantText, "All polling finished cleanly.");
        assert.ok(
            !events.some(
                (ev) => ev.type === "notice" && /repeated the exact same tool call/i.test(ev.text),
            ),
            "agent_poll and ds_task_input must not trigger identical-call doom-loop guard",
        );

        // Verify deferred-proxy tool_start displays `tool_call -> ds_task_input`
        const proxiedStarts = events.filter(
            (ev): ev is Extract<DriverTurnEvent, { type: "tool_start" }> =>
                ev.type === "tool_start" && ev.callId.startsWith("proxy_task_"),
        );
        assert.equal(proxiedStarts.length, 4);
        assert.equal(proxiedStarts[0].toolName, "tool_call -> ds_task_input");

        // Verify ContextCompiler normalizes persisted `tool_call -> ds_task_input` back to `tool_call` on replay
        const replayed = compileContext([
            {
                kind: "user_message",
                id: "u-replay",
                threadId: "t-poll-exempt",
                turnId: "turn-poll-1",
                seq: 1,
                text: "Check task",
                createdAt: "2026-01-01T00:00:00.000Z",
            },
            {
                kind: "tool_call",
                id: "tc-replay",
                threadId: "t-poll-exempt",
                turnId: "turn-poll-1",
                seq: 2,
                callId: "proxy_task_5",
                toolName: "tool_call -> ds_task_input",
                source: "bridge",
                input: { name: "ds_task_input", arguments: { taskId: "bg-1" } },
                status: "completed",
                output: "running",
                createdAt: "2026-01-01T00:00:01.000Z",
            },
        ]);
        const assistantWithCall = replayed.messages.find(
            (m) => m.toolCalls && m.toolCalls.length > 0,
        );
        assert.equal(assistantWithCall?.toolCalls?.[0]?.name, "tool_call");
    });

    it("emits compaction_applied on auto-overflow recovery and persists compaction state across subsequent turns", async () => {
        let streamCalls = 0;
        const recordedRequests: ModelStreamRequest[] = [];
        const driver = new NativeDriver({
            channelFactory: () => ({
                async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
                    streamCalls += 1;
                    if (
                        req.tools.length === 0 &&
                        req.messages[0]?.content.includes("context summarization assistant")
                    ) {
                        yield {
                            type: "text_delta",
                            delta: "## User Goal & Constraints\nPreserved auto-overflow summary.",
                        };
                        yield { type: "done" };
                        return;
                    }
                    recordedRequests.push({
                        ...req,
                        messages: [...req.messages],
                        tools: [...req.tools],
                    });
                    if (streamCalls === 1) {
                        throw new ContextOverflowError("context_length_exceeded", 400);
                    }
                    yield { type: "text_delta", delta: `Response #${recordedRequests.length}` };
                    yield { type: "done" };
                },
            }),
        });

        const history: readonly StepItem[] = [
            {
                kind: "user_message",
                id: "ovf-1",
                threadId: "t-ovf-persist",
                turnId: "turn-0",
                seq: 1,
                text: "Old requirement 1",
                createdAt: "2026-01-01T00:00:00.000Z",
            },
            {
                kind: "assistant_message",
                id: "ovf-2",
                threadId: "t-ovf-persist",
                turnId: "turn-0",
                seq: 2,
                text: "Old reply 1",
                createdAt: "2026-01-01T00:00:01.000Z",
            },
            {
                kind: "user_message",
                id: "ovf-3",
                threadId: "t-ovf-persist",
                turnId: "turn-1",
                seq: 3,
                text: "Old requirement 2",
                createdAt: "2026-01-01T00:00:02.000Z",
            },
        ];

        const events: DriverTurnEvent[] = [];
        const instance: DriverInstanceConfig = {
            id: "native-ovf-persist",
            name: "OvfPersist",
            driver: "native",
            enabled: true,
            apiProtocol: "openai-responses",
        };
        const res1 = await driver.runTurn(instance, {
            thread: makeThread("t-ovf-persist"),
            turnId: "turn-2",
            inputText: "Continue after overflow",
            mode: "followUp",
            history,
            requestApproval: async () => "approve",
            emit: (ev) => events.push(ev),
            signal: new AbortController().signal,
        });
        assert.equal(res1.status, "completed");

        const compactionEvent = events.find(
            (ev): ev is Extract<DriverTurnEvent, { type: "compaction_applied" }> =>
                ev.type === "compaction_applied",
        );
        assert.ok(compactionEvent, "expected compaction_applied event on auto-overflow recovery");
        assert.match(compactionEvent.summary, /Preserved auto-overflow summary/);
        assert.ok(
            compactionEvent.compactedUpToSeq !== undefined && compactionEvent.compactedUpToSeq >= 1,
        );

        // Next turn (even without thread.compactionSummary hydrated) uses persisted this.threadCompactions!
        const res2 = await driver.runTurn(instance, {
            thread: makeThread("t-ovf-persist"),
            turnId: "turn-3",
            inputText: "Next turn",
            mode: "followUp",
            history,
            requestApproval: async () => "approve",
            emit: () => {},
            signal: new AbortController().signal,
        });
        assert.equal(res2.status, "completed");
        const nextTurnReq = recordedRequests[recordedRequests.length - 1];
        assert.ok(
            nextTurnReq.messages.some((m) => m.content.includes("Preserved auto-overflow summary")),
            "next turn should reuse persisted auto-overflow compaction summary",
        );
    });

    it("streams tool_progress chunks live via DriverToolExecutor.callTool onProgress before tool_end", async () => {
        const replay = await runReplayScenario({
            name: "streaming-tool-progress",
            inputText: "Run tests",
            approvalProfile: "full-auto",
            scriptedTurns: [
                [
                    {
                        type: "tool_call",
                        id: "bash-stream-1",
                        name: "ds_bash_run",
                        arguments: { command: "pnpm test" },
                    },
                    { type: "done" },
                ],
                [{ type: "text_delta", delta: "All tests passed." }, { type: "done" }],
            ],
            tools: [
                {
                    descriptor: {
                        name: "ds_bash_run",
                        description: "Run shell command",
                        inputSchema: { type: "object" },
                        source: "bridge",
                    },
                    handler: async (_input, ctx) => {
                        assert.equal(typeof ctx.onProgress, "function");
                        ctx.onProgress?.("PASS test-1\n");
                        ctx.onProgress?.("");
                        ctx.onProgress?.("WARN stderr line\n");
                        ctx.onProgress?.("PASS test-2\n");
                        return { output: "PASS test-1\nWARN stderr line\nPASS test-2\n" };
                    },
                },
            ],
        });

        assert.equal(replay.result.status, "completed");
        const startIdx = replay.events.findIndex(
            (ev) => ev.type === "tool_start" && ev.callId === "bash-stream-1",
        );
        const endIdx = replay.events.findIndex(
            (ev) => ev.type === "tool_end" && ev.callId === "bash-stream-1",
        );
        assert.ok(startIdx >= 0 && endIdx > startIdx);

        const progressEvents = replay.events
            .map((ev, index) => ({ ev, index }))
            .filter(
                (
                    entry,
                ): entry is {
                    ev: Extract<DriverTurnEvent, { type: "tool_progress" }>;
                    index: number;
                } => entry.ev.type === "tool_progress",
            );

        assert.equal(progressEvents.length, 3);
        assert.deepEqual(
            progressEvents.map((entry) => entry.ev),
            [
                { type: "tool_progress", callId: "bash-stream-1", chunk: "PASS test-1\n" },
                { type: "tool_progress", callId: "bash-stream-1", chunk: "WARN stderr line\n" },
                { type: "tool_progress", callId: "bash-stream-1", chunk: "PASS test-2\n" },
            ],
        );
        for (const entry of progressEvents) {
            assert.ok(entry.index > startIdx && entry.index < endIdx);
        }
    });

    it("emits plan_updated when plan_update, todo_write, or proxied tool_call -> update_plan completes", async () => {
        const replay = await runReplayScenario({
            name: "plan-updated-tools",
            inputText: "Track plan steps",
            approvalProfile: "full-auto",
            scriptedTurns: [
                [
                    {
                        type: "tool_call",
                        id: "plan-1",
                        name: "plan_update",
                        arguments: {
                            steps: [
                                { id: "s1", title: "Inspect driver", status: "completed" },
                                {
                                    id: "s2",
                                    title: "Wire streaming progress",
                                    status: "inProgress",
                                    activeForm: "Wiring streaming progress",
                                },
                                { id: "s3", title: "Run tests", status: "pending" },
                            ],
                        },
                    },
                    {
                        type: "tool_call",
                        id: "plan-2",
                        name: "tool_call",
                        arguments: {
                            name: "todo_write",
                            arguments: {
                                todos: [
                                    { content: "Inspect driver", status: "done" },
                                    { content: "Wire streaming progress", status: "done" },
                                    {
                                        content: "Run tests",
                                        status: "blocked",
                                        detail: "Waiting on CI",
                                    },
                                ],
                            },
                        },
                    },
                    {
                        type: "tool_call",
                        id: "plan-fail",
                        name: "update_plan",
                        arguments: {
                            plan: [{ step: "Should not emit on error", status: "pending" }],
                        },
                    },
                    { type: "done" },
                ],
                [{ type: "text_delta", delta: "Plan updated." }, { type: "done" }],
            ],
            tools: [
                {
                    descriptor: {
                        name: "plan_update",
                        description: "Update plan",
                        inputSchema: { type: "object" },
                        source: "bridge",
                    },
                    handler: () => ({ output: "ok" }),
                },
                {
                    descriptor: {
                        name: "tool_call",
                        description: "Proxy tool call",
                        inputSchema: { type: "object" },
                        source: "bridge",
                    },
                    handler: () => ({ output: "ok" }),
                },
                {
                    descriptor: {
                        name: "update_plan",
                        description: "Update plan",
                        inputSchema: { type: "object" },
                        source: "bridge",
                    },
                    handler: () => ({ output: "invalid plan", isError: true }),
                },
            ],
        });

        assert.equal(replay.result.status, "completed");
        const planEvents = replay.events.filter(
            (ev): ev is Extract<DriverTurnEvent, { type: "plan_updated" }> =>
                ev.type === "plan_updated",
        );
        assert.equal(planEvents.length, 2);
        assert.deepEqual(planEvents[0]?.steps, [
            { id: "s1", title: "Inspect driver", status: "done" },
            {
                id: "s2",
                title: "Wire streaming progress",
                status: "in_progress",
                detail: "Wiring streaming progress",
            },
            { id: "s3", title: "Run tests", status: "pending" },
        ]);
        assert.deepEqual(planEvents[1]?.steps, [
            { id: "step-1", title: "Inspect driver", status: "done" },
            { id: "step-2", title: "Wire streaming progress", status: "done" },
            { id: "step-3", title: "Run tests", status: "blocked", detail: "Waiting on CI" },
        ]);
    });
});
