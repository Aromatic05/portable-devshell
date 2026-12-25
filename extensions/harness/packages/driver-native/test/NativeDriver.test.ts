import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
    DriverInstanceConfig,
    JsonObject,
    MemoryRecord,
    StepItem,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import type { DriverToolDescriptor, DriverTurnEvent } from "@portable-devshell/harness-driver-core";

import {
    AnthropicMessagesChannel,
    compileContext,
    NativeDriver,
    OpenAiResponsesChannel,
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

    it("falls back to Chat Completions SSE when /responses returns 404", async () => {
        const urls: string[] = [];
        const mockFetch: FetchLike = async (input) => {
            const url = String(input);
            urls.push(url);
            if (url.endsWith("/responses")) {
                return new Response("Not Found", { status: 404 });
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
});
