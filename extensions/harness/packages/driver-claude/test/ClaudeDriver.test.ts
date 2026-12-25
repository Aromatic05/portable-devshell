import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import type {
    ApprovalDecision,
    ApprovalProfile,
    AttachmentRecord,
    DriverInstanceConfig,
    ExecutionMode,
    ReasoningEffort,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import type {
    DriverApprovalRequest,
    DriverMcpInjection,
    DriverTurnContext,
    DriverTurnEvent,
    ManagedChildProcess,
    ProcessSpawner,
} from "@portable-devshell/harness-driver-core";

import {
    CLAUDE_DRIVER_CAPABILITIES,
    CLAUDE_STRICT_DISALLOWED_TOOLS,
    ClaudeCodeDriver,
    formatClaudeControlResponse,
} from "../src/index.js";

class FakeProcess extends EventEmitter implements ManagedChildProcess {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly pid = 4242;
    killed = false;
    exitCode: number | null = null;
    readonly signals: Array<NodeJS.Signals | number | undefined> = [];
    readonly stdinLines: string[] = [];
    private stdinBuf = "";
    private readonly onStdinLine?: (line: string, proc: FakeProcess) => void;
    private readonly onKill?: (
        signal: NodeJS.Signals | number | undefined,
        proc: FakeProcess,
    ) => void;

    constructor(options?: {
        onStdinLine?: (line: string, proc: FakeProcess) => void;
        onKill?: (signal: NodeJS.Signals | number | undefined, proc: FakeProcess) => void;
    }) {
        super();
        this.onStdinLine = options?.onStdinLine;
        this.onKill = options?.onKill;
        this.stdin.on("data", (chunk: Buffer | string) => {
            this.stdinBuf += chunk.toString();
            let idx = this.stdinBuf.indexOf("\n");
            while (idx !== -1) {
                const line = this.stdinBuf.slice(0, idx);
                this.stdinBuf = this.stdinBuf.slice(idx + 1);
                this.stdinLines.push(line);
                this.onStdinLine?.(line, this);
                idx = this.stdinBuf.indexOf("\n");
            }
        });
    }

    kill(signal?: NodeJS.Signals | number): boolean {
        this.killed = true;
        this.signals.push(signal);
        this.onKill?.(signal, this);
        return true;
    }

    pushStdoutJson(payload: Record<string, unknown>): void {
        this.stdout.write(`${JSON.stringify(payload)}\n`);
    }

    finish(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
        this.exitCode = code;
        this.stdout.end();
        this.stderr.end();
        this.emit("exit", code, signal);
        this.emit("close", code, signal);
    }
}

function createThread(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
    const now = "2026-01-01T00:00:00.000Z";
    return {
        id: "thread-claude-1",
        sid: "abc123",
        projectId: "proj-1",
        path: "/abc123/main",
        origin: "user",
        lifecycle: "alive",
        runState: "running",
        driverInstanceId: "claude-default",
        driverKind: "claude",
        executionMode: "local-hybrid",
        target: { instance: "local", path: "/tmp/workspace" },
        title: "Test thread",
        pendingApprovalCount: 0,
        createdAt: now,
        updatedAt: now,
        ...overrides,
    };
}

function createInstance(overrides: Partial<DriverInstanceConfig> = {}): DriverInstanceConfig {
    return {
        id: "claude-default",
        name: "Claude Default",
        driver: "claude",
        enabled: true,
        model: "claude-sonnet-4-5",
        models: ["claude-sonnet-4-5"],
        ...overrides,
    };
}

function createContext(overrides: Partial<DriverTurnContext> = {}): {
    context: DriverTurnContext;
    events: DriverTurnEvent[];
    approvals: DriverApprovalRequest[];
    controller: AbortController;
} {
    const events: DriverTurnEvent[] = [];
    const approvals: DriverApprovalRequest[] = [];
    const controller = new AbortController();
    const context: DriverTurnContext = {
        thread: createThread(),
        turnId: "turn-1",
        inputText: "Fix the bug",
        mode: "followUp",
        history: [],
        requestApproval: async (req) => {
            approvals.push(req);
            return "approve";
        },
        emit: (event) => {
            events.push(event);
        },
        signal: controller.signal,
        ...overrides,
    };
    return { context, events, approvals, controller };
}

test("ClaudeCodeDriver declares honest capabilities", () => {
    const driver = new ClaudeCodeDriver();
    assert.equal(driver.kind, "claude");
    assert.deepEqual(driver.capabilities, CLAUDE_DRIVER_CAPABILITIES);
    assert.equal(driver.capabilities.streaming, true);
    assert.equal(driver.capabilities.thinking, true);
    assert.equal(driver.capabilities.resume, true);
    assert.equal(driver.capabilities.steer, true);
    assert.equal(driver.capabilities.fork, false);
    assert.equal(driver.capabilities.rollbackConversation, false);
    assert.equal(driver.capabilities.approvalInterception, true);
    assert.equal(driver.capabilities.mcpInjection, true);
    assert.equal(driver.capabilities.disableBuiltinTools, true);
    assert.equal(driver.capabilities.modelSelection, true);
    assert.equal(driver.capabilities.planMode, true);
    assert.equal(driver.capabilities.reasoningEffort, true);
    assert.equal(driver.capabilities.availableCommands, true);
    assert.equal(driver.capabilities.vision, true);
});

test("ClaudeCodeDriver passive probe checks --version, forwards extraEnv, strips ambient credentials, and returns rich metadata", async () => {
    let capturedCommand = "";
    let capturedArgs: readonly string[] = [];
    let capturedEnv: Record<string, string | undefined> | undefined;

    const spawner: ProcessSpawner = (command, args, options) => {
        capturedCommand = command;
        capturedArgs = args;
        capturedEnv = options.env;
        const proc = new FakeProcess();
        queueMicrotask(() => {
            proc.stdout.write("2.1.357 (Claude Code)\n");
            proc.finish(0);
        });
        return proc;
    };

    const driver = new ClaudeCodeDriver({
        spawner,
        baseEnv: {
            PATH: "/usr/bin",
            ANTHROPIC_API_KEY: "ambient-secret",
            OPENAI_API_KEY: "ambient-openai",
        },
    });

    const health = await driver.probe(
        createInstance({
            envKeys: [],
            models: ["claude-sonnet-4-6", "claude-sonnet-4-5"],
            extraEnv: {
                CLAUDE_CONFIG_DIR: "/tmp/claude-alt-profile",
            },
        }),
    );
    assert.equal(capturedCommand, "claude");
    assert.deepEqual(capturedArgs, ["--version"]);
    assert.equal(capturedEnv?.ANTHROPIC_API_KEY, undefined);
    assert.equal(capturedEnv?.OPENAI_API_KEY, undefined);
    assert.equal(capturedEnv?.CLAUDE_CONFIG_DIR, "/tmp/claude-alt-profile");
    assert.equal(health.available, true);
    assert.equal(health.version, "2.1.357 (Claude Code)");
    assert.deepEqual(health.models, ["claude-sonnet-4-6", "claude-sonnet-4-5"]);
    assert.deepEqual(health.modes, ["plan", "supervised", "workspace-auto", "full-auto"]);
    assert.deepEqual(health.reasoningLevels, ["low", "medium", "high", "max"]);
    const descriptorIds = (health.modelDescriptors ?? []).map((descriptor) => descriptor.id);
    assert.deepEqual(descriptorIds, [
        "claude-sonnet-4-6",
        "claude-opus-4-6",
        "claude-haiku-4-5",
        "claude-sonnet-4-5",
    ]);
    const sonnet = health.modelDescriptors?.find((d) => d.id === "claude-sonnet-4-6");
    assert.equal(sonnet?.contextWindow, 200_000);
    assert.deepEqual(sonnet?.reasoningLevels, ["low", "medium", "high", "max"]);
    assert.equal(sonnet?.supportsVision, true);
    assert.deepEqual(
        (health.commands ?? []).map((cmd) => cmd.name),
        ["compact", "clear", "review", "plan"],
    );
});

test("ClaudeCodeDriver builds local-hybrid vs devshell-strict args and cleans up temp --mcp-config", async () => {
    const mcpBridge: DriverMcpInjection = {
        endpointUrl: "http://127.0.0.1:4312/mcp",
        bearerToken: "scoped-secret-token",
        serverName: "devshell",
        headers: {
            "X-Thread-Id": "thread-claude-1",
            authorization: "Bearer stale-lower-case-token",
        },
    };

    let observedStrictArgs: readonly string[] = [];
    let observedHybridArgs: readonly string[] = [];
    let observedMcpConfigPath = "";
    let observedMcpConfigContent = "";
    let observedEnv: Record<string, string | undefined> | undefined;

    const spawner: ProcessSpawner = (_command, args, options) => {
        observedEnv = options.env;
        const mcpIdx = args.indexOf("--mcp-config");
        const mcpPath = mcpIdx !== -1 ? (args[mcpIdx + 1] ?? "") : "";
        if (mcpPath) {
            observedMcpConfigPath = mcpPath;
        }
        const proc = new FakeProcess({
            onStdinLine: (_line, p) => {
                void (async () => {
                    if (mcpPath) {
                        observedMcpConfigContent = await readFile(mcpPath, "utf8");
                    }
                    p.pushStdoutJson({ type: "system", subtype: "init", session_id: "sess-1" });
                    p.pushStdoutJson({
                        type: "result",
                        subtype: "success",
                        session_id: "sess-1",
                        result: "ok",
                    });
                    p.finish(0);
                })();
            },
        });
        return proc;
    };

    const driver = new ClaudeCodeDriver({
        spawner,
        baseEnv: {
            PATH: "/usr/bin",
            ANTHROPIC_API_KEY: "kept-key",
            OPENAI_API_KEY: "stripped-key",
        },
    });

    // 1) devshell-strict mode with MCP config and resume
    const strictCtx = createContext({
        thread: createThread({
            executionMode: "devshell-strict",
            externalSessionId: "prev-sess-99",
        }),
        mcpBridge,
    });
    const strictSpawner: ProcessSpawner = (cmd, args, opts) => {
        observedStrictArgs = args;
        return spawner(cmd, args, opts);
    };
    const strictDriver = new ClaudeCodeDriver({
        spawner: strictSpawner,
        baseEnv: {
            PATH: "/usr/bin",
            ANTHROPIC_API_KEY: "kept-key",
            OPENAI_API_KEY: "stripped-key",
        },
    });

    const strictResult = await strictDriver.runTurn(
        createInstance({ envKeys: ["ANTHROPIC_API_KEY"] }),
        strictCtx.context,
    );
    assert.equal(strictResult.status, "completed");
    assert.equal(observedEnv?.ANTHROPIC_API_KEY, "kept-key");
    assert.equal(observedEnv?.OPENAI_API_KEY, undefined);

    assert.ok(observedStrictArgs.includes("--print"));
    assert.ok(observedStrictArgs.includes("--verbose"));
    assert.ok(observedStrictArgs.includes("--include-partial-messages"));
    assert.equal(
        observedStrictArgs[observedStrictArgs.indexOf("--permission-prompt-tool") + 1],
        "stdio",
    );
    assert.ok(observedStrictArgs.includes("--strict-mcp-config"));
    assert.equal(observedStrictArgs[observedStrictArgs.indexOf("--resume") + 1], "prev-sess-99");
    assert.equal(
        observedStrictArgs[observedStrictArgs.indexOf("--model") + 1],
        "claude-sonnet-4-5",
    );
    assert.equal(
        observedStrictArgs[observedStrictArgs.indexOf("--disallowedTools") + 1],
        CLAUDE_STRICT_DISALLOWED_TOOLS,
    );
    assert.ok(CLAUDE_STRICT_DISALLOWED_TOOLS.includes("Read"));
    assert.ok(CLAUDE_STRICT_DISALLOWED_TOOLS.includes("WebFetch"));
    assert.ok(CLAUDE_STRICT_DISALLOWED_TOOLS.includes("Agent"));

    const parsedMcp = JSON.parse(observedMcpConfigContent) as {
        mcpServers: Record<string, { type: string; url: string; headers: Record<string, string> }>;
    };
    assert.deepEqual(parsedMcp, {
        mcpServers: {
            devshell: {
                type: "http",
                url: "http://127.0.0.1:4312/mcp",
                headers: {
                    "X-Thread-Id": "thread-claude-1",
                    Authorization: "Bearer scoped-secret-token",
                },
            },
        },
    });

    // Temp MCP config file must be cleaned up after turn finishes
    await assert.rejects(access(observedMcpConfigPath));

    // 2) local-hybrid mode keeps native tools intact (no --disallowedTools)
    const hybridCtx = createContext({
        thread: createThread({ executionMode: "local-hybrid" }),
    });
    const hybridDriver = new ClaudeCodeDriver({
        spawner: (cmd, args, opts) => {
            observedHybridArgs = args;
            return spawner(cmd, args, opts);
        },
        baseEnv: { PATH: "/usr/bin" },
    });
    const hybridResult = await hybridDriver.runTurn(createInstance(), hybridCtx.context);
    assert.equal(hybridResult.status, "completed");
    assert.equal(observedHybridArgs.includes("--disallowedTools"), false);
    assert.equal(observedHybridArgs.includes("--mcp-config"), false);
    void driver;
});

test("ClaudeCodeDriver parses stream-json events, handles approval roundtrip, steer, and usage", async () => {
    const receivedStdin: Record<string, unknown>[] = [];
    let activeProc: FakeProcess | undefined;

    const spawner: ProcessSpawner = () => {
        const proc = new FakeProcess({
            onStdinLine: (line, p) => {
                const parsed = JSON.parse(line) as Record<string, unknown>;
                receivedStdin.push(parsed);

                if (parsed.type === "user" && receivedStdin.length === 1) {
                    p.pushStdoutJson({
                        type: "system",
                        subtype: "init",
                        session_id: "claude-sess-42",
                    });
                    p.pushStdoutJson({
                        type: "stream_event",
                        event: {
                            type: "content_block_delta",
                            index: 0,
                            delta: { type: "thinking_delta", thinking: "Let me check... " },
                        },
                    });
                    p.pushStdoutJson({
                        type: "stream_event",
                        event: {
                            type: "content_block_delta",
                            index: 1,
                            delta: { type: "text_delta", text: "Hello " },
                        },
                    });
                    p.pushStdoutJson({
                        type: "stream_event",
                        event: {
                            type: "content_block_delta",
                            index: 1,
                            delta: { type: "text_delta", text: "world!" },
                        },
                    });
                    p.pushStdoutJson({
                        type: "assistant",
                        message: {
                            content: [
                                { type: "text", text: "Hello world!" },
                                {
                                    type: "tool_use",
                                    id: "tool-1",
                                    name: "mcp__devshell__ds_bash_run",
                                    input: { command: "ls -la" },
                                },
                            ],
                        },
                    });
                    p.pushStdoutJson({
                        type: "control_request",
                        request_id: "req-approve-1",
                        request: {
                            subtype: "can_use_tool",
                            tool_name: "Bash",
                            input: { command: "rm -rf tmp" },
                            description: "Run rm -rf tmp",
                        },
                    });
                } else if (parsed.type === "control_response") {
                    p.pushStdoutJson({
                        type: "user",
                        message: {
                            content: [
                                {
                                    type: "tool_result",
                                    tool_use_id: "tool-1",
                                    content: "file1.ts\nfile2.ts",
                                    is_error: false,
                                },
                            ],
                        },
                    });
                } else if (parsed.type === "user" && receivedStdin.length >= 3) {
                    p.pushStdoutJson({
                        type: "result",
                        subtype: "success",
                        session_id: "claude-sess-42",
                        usage: {
                            input_tokens: 120,
                            output_tokens: 45,
                            cache_read_input_tokens: 30,
                        },
                    });
                    p.finish(0);
                }
            },
        });
        activeProc = proc;
        return proc;
    };

    const driver = new ClaudeCodeDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context, events, approvals } = createContext({
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:9000/mcp",
            bearerToken: "tok",
            serverName: "devshell",
        },
        requestApproval: async (req): Promise<ApprovalDecision> => {
            approvals.push(req);
            return "approve";
        },
    });

    const turnPromise = driver.runTurn(createInstance(), context);

    // Wait briefly for control_request roundtrip then send live steer message
    await new Promise((r) => setTimeout(r, 20));
    const steered = await driver.steer(context.thread.id, "Also check tests");
    assert.equal(steered, true);

    const result = await turnPromise;
    assert.ok(activeProc);
    assert.equal(result.status, "completed");
    assert.equal(result.externalSessionId, "claude-sess-42");
    assert.equal(result.assistantText, "Hello world!");
    assert.deepEqual(result.tokenUsage, {
        inputTokens: 120,
        outputTokens: 45,
        cachedTokens: 30,
    });

    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.toolName, "Bash");
    assert.equal(approvals[0]?.summary, "Run rm -rf tmp");

    const controlResp = receivedStdin.find((m) => m.type === "control_response") as
        { response: { request_id: string; response: { behavior: string } } } | undefined;
    assert.ok(controlResp);
    assert.equal(controlResp.response.request_id, "req-approve-1");
    assert.equal(controlResp.response.response.behavior, "allow");

    // Verify events emitted without duplicate text fallback
    assert.ok(
        events.some(
            (e) => e.type === "external_session" && e.externalSessionId === "claude-sess-42",
        ),
    );
    assert.ok(events.some((e) => e.type === "thinking_delta" && e.delta === "Let me check... "));
    const textDeltas = events
        .filter(
            (e): e is Extract<DriverTurnEvent, { type: "assistant_delta" }> =>
                e.type === "assistant_delta",
        )
        .map((e) => e.delta)
        .join("");
    assert.equal(textDeltas, "Hello world!");
    assert.ok(
        events.some(
            (e) => e.type === "tool_start" && e.callId === "tool-1" && e.source === "bridge",
        ),
    );
    assert.ok(
        events.some(
            (e) =>
                e.type === "tool_end" && e.callId === "tool-1" && e.output === "file1.ts\nfile2.ts",
        ),
    );
    assert.ok(
        events.some(
            (e) =>
                e.type === "token_usage" &&
                e.inputTokens === 120 &&
                e.outputTokens === 45 &&
                e.cachedTokens === 30,
        ),
    );
});

test("ClaudeCodeDriver abort sends SIGINT then SIGTERM and returns aborted", async () => {
    let procRef: FakeProcess | undefined;

    const spawner: ProcessSpawner = () => {
        const proc = new FakeProcess({
            onKill: (signal, p) => {
                if (signal === "SIGTERM") {
                    p.finish(null, "SIGTERM");
                }
            },
        });
        procRef = proc;
        return proc;
    };

    const driver = new ClaudeCodeDriver({
        spawner,
        baseEnv: { PATH: "/usr/bin" },
        abortGraceMs: 25,
    });
    const { context } = createContext();

    const turnPromise = driver.runTurn(createInstance(), context);
    await new Promise((r) => setTimeout(r, 10));
    await driver.abort(context.thread.id);

    const result = await turnPromise;
    assert.equal(result.status, "aborted");
    assert.deepEqual(procRef?.signals, ["SIGINT", "SIGTERM"]);
});

test("ClaudeCodeDriver respects custom --permission-prompt-tool override and formats control_response cleanly", () => {
    const allowSessionWithSuggestions = JSON.parse(
        formatClaudeControlResponse("req-1", "approve_session", "non-object-input", [
            { type: "addRules", rules: [{ toolName: "Bash" }] },
        ]),
    ) as {
        response: {
            response: {
                behavior: string;
                updatedInput: Record<string, unknown>;
                updatedPermissions?: unknown[];
                scope?: string;
            };
        };
    };
    assert.equal(allowSessionWithSuggestions.response.response.behavior, "allow");
    assert.deepEqual(allowSessionWithSuggestions.response.response.updatedInput, {});
    assert.equal(allowSessionWithSuggestions.response.response.scope, undefined);
    assert.deepEqual(allowSessionWithSuggestions.response.response.updatedPermissions, [
        { type: "addRules", rules: [{ toolName: "Bash" }] },
    ]);
});

test("ClaudeCodeDriver terminates child cleanly on stdin write failure instead of hanging", async () => {
    let procRef: FakeProcess | undefined;
    const spawner: ProcessSpawner = () => {
        const proc = new FakeProcess();
        proc.stdin.destroy();
        procRef = proc;
        return proc;
    };

    const driver = new ClaudeCodeDriver({
        spawner,
        baseEnv: { PATH: "/usr/bin" },
        abortGraceMs: 25,
    });
    const { context } = createContext();

    const result = await driver.runTurn(createInstance(), context);
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /stdin is not writable/i);
    assert.equal(procRef?.killed, true);
});

test("ClaudeCodeDriver aborts pending approval signal on abort/exit without deadlocking teardown", async () => {
    let observedApprovalSignal: AbortSignal | undefined;
    let procRef: FakeProcess | undefined;

    const spawner: ProcessSpawner = () => {
        const proc = new FakeProcess({
            onStdinLine: (_line, p) => {
                p.pushStdoutJson({
                    type: "control_request",
                    request_id: "req-hang-1",
                    request: {
                        subtype: "can_use_tool",
                        tool_name: "Bash",
                        input: { command: "sleep 10" },
                    },
                });
            },
            onKill: (signal, p) => {
                if (signal === "SIGINT" || signal === "SIGTERM") {
                    p.finish(null, signal);
                }
            },
        });
        procRef = proc;
        return proc;
    };

    const driver = new ClaudeCodeDriver({
        spawner,
        baseEnv: { PATH: "/usr/bin" },
        abortGraceMs: 25,
    });
    const { context } = createContext({
        // Intentionally never resolves to prove teardown does not deadlock.
        requestApproval: (req) => {
            observedApprovalSignal = req.signal;
            return new Promise<ApprovalDecision>(() => {});
        },
    });

    const turnPromise = driver.runTurn(createInstance(), context);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(observedApprovalSignal);
    assert.equal(observedApprovalSignal.aborted, false);

    await driver.abort(context.thread.id);
    const result = await turnPromise;
    assert.equal(result.status, "aborted");
    assert.equal(observedApprovalSignal.aborted, true);
    assert.ok(procRef?.killed);
});

test("ClaudeCodeDriver decodes split multi-byte UTF-8 stdout chunks cleanly", async () => {
    const spawner: ProcessSpawner = () => {
        return new FakeProcess({
            onStdinLine: (_line, p) => {
                const deltaBytes = Buffer.from(
                    `${JSON.stringify({
                        type: "stream_event",
                        event: {
                            type: "content_block_delta",
                            index: 0,
                            delta: { type: "text_delta", text: "你好世界🚀" },
                        },
                    })}\n`,
                    "utf8",
                );
                const splitAt = deltaBytes.indexOf(Buffer.from("你", "utf8")) + 1;
                p.stdout.write(deltaBytes.subarray(0, splitAt));
                p.stdout.write(deltaBytes.subarray(splitAt));
                p.pushStdoutJson({ type: "result", subtype: "success" });
                p.finish(0);
            },
        });
    };

    const driver = new ClaudeCodeDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context } = createContext();
    const result = await driver.runTurn(createInstance(), context);
    assert.equal(result.status, "completed");
    assert.equal(result.assistantText, "你好世界🚀");
});

test("ClaudeCodeDriver maps approvalProfile, executionMode, reasoningEffort, and extraEnv without duplicating CLI flags", async () => {
    const cases: Array<{
        approvalProfile?: ApprovalProfile;
        threadProfile?: ApprovalProfile;
        instanceProfile?: ApprovalProfile;
        executionMode: ExecutionMode;
        expectedPermissionMode: string;
        reasoningEffort?: ReasoningEffort;
        expectedEffort?: string;
        instanceArgs?: string[];
    }> = [
        {
            approvalProfile: "plan",
            executionMode: "local-hybrid",
            expectedPermissionMode: "plan",
            reasoningEffort: "low",
            expectedEffort: "low",
        },
        {
            approvalProfile: "supervised",
            executionMode: "local-hybrid",
            expectedPermissionMode: "default",
            reasoningEffort: "medium",
            expectedEffort: "medium",
        },
        {
            approvalProfile: "workspace-auto",
            executionMode: "local-hybrid",
            expectedPermissionMode: "acceptEdits",
            reasoningEffort: "high",
            expectedEffort: "high",
        },
        {
            approvalProfile: "full-auto",
            executionMode: "local-hybrid",
            expectedPermissionMode: "bypassPermissions",
            reasoningEffort: "xhigh",
            expectedEffort: "high",
        },
        {
            approvalProfile: "full-auto",
            executionMode: "local-hybrid",
            expectedPermissionMode: "bypassPermissions",
            reasoningEffort: "max",
            expectedEffort: "max",
        },
        {
            approvalProfile: "full-auto",
            executionMode: "devshell-strict",
            expectedPermissionMode: "acceptEdits",
            reasoningEffort: "none",
            expectedEffort: undefined,
        },
        {
            threadProfile: "workspace-auto",
            instanceProfile: "plan",
            executionMode: "local-hybrid",
            expectedPermissionMode: "acceptEdits",
        },
        {
            instanceProfile: "plan",
            executionMode: "local-hybrid",
            expectedPermissionMode: "plan",
        },
    ];

    for (const tc of cases) {
        let observedArgs: readonly string[] = [];
        let observedEnv: Record<string, string | undefined> | undefined;

        const spawner: ProcessSpawner = (_cmd, args, options) => {
            observedArgs = args;
            observedEnv = options.env;
            return new FakeProcess({
                onStdinLine: (_line, p) => {
                    p.pushStdoutJson({ type: "result", subtype: "success", result: "ok" });
                    p.finish(0);
                },
            });
        };

        const driver = new ClaudeCodeDriver({
            spawner,
            baseEnv: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "ambient-stripped" },
        });
        const { context } = createContext({
            approvalProfile: tc.approvalProfile,
            reasoningEffort: tc.reasoningEffort,
            thread: createThread({
                executionMode: tc.executionMode,
                approvalProfile: tc.threadProfile,
            }),
        });

        const result = await driver.runTurn(
            createInstance({
                defaultApprovalProfile: tc.instanceProfile,
                args: tc.instanceArgs,
                extraEnv: { CLAUDE_CUSTOM_FLAG: "enabled" },
            }),
            context,
        );
        assert.equal(result.status, "completed");
        assert.equal(observedEnv?.ANTHROPIC_API_KEY, undefined);
        assert.equal(observedEnv?.CLAUDE_CUSTOM_FLAG, "enabled");

        const modeIdx = observedArgs.indexOf("--permission-mode");
        assert.ok(modeIdx !== -1);
        assert.equal(observedArgs[modeIdx + 1], tc.expectedPermissionMode);

        const effortIdx = observedArgs.indexOf("--effort");
        if (tc.expectedEffort) {
            assert.ok(effortIdx !== -1);
            assert.equal(observedArgs[effortIdx + 1], tc.expectedEffort);
        } else {
            assert.equal(effortIdx, -1);
        }
    }

    // Verify instance.args overrides prevent duplicate --permission-mode and --effort flags
    let overrideArgs: readonly string[] = [];
    const overrideDriver = new ClaudeCodeDriver({
        spawner: (_cmd, args) => {
            overrideArgs = args;
            return new FakeProcess({
                onStdinLine: (_line, p) => {
                    p.pushStdoutJson({ type: "result", subtype: "success", result: "ok" });
                    p.finish(0);
                },
            });
        },
        baseEnv: { PATH: "/usr/bin" },
    });
    const overrideCtx = createContext({
        approvalProfile: "full-auto",
        reasoningEffort: "high",
    });
    await overrideDriver.runTurn(
        createInstance({
            args: ["--permission-mode=plan", "--effort", "low"],
        }),
        overrideCtx.context,
    );
    assert.equal(
        overrideArgs.filter((a) => a === "--permission-mode" || a.startsWith("--permission-mode="))
            .length,
        1,
    );
    assert.equal(
        overrideArgs.filter((a) => a === "--effort" || a.startsWith("--effort=")).length,
        1,
    );
});

test("ClaudeCodeDriver handles approve_rule and approve_project_rule decisions and emits slash_commands", async () => {
    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash", pattern: "npm *" }] }];

    for (const decision of ["approve_rule", "approve_project_rule"] as const) {
        const parsed = JSON.parse(
            formatClaudeControlResponse("req-rule", decision, { command: "npm test" }, suggestions),
        ) as {
            response: {
                response: {
                    behavior: string;
                    updatedInput: Record<string, unknown>;
                    updatedPermissions?: unknown[];
                };
            };
        };
        assert.equal(parsed.response.response.behavior, "allow");
        assert.deepEqual(parsed.response.response.updatedInput, { command: "npm test" });
        assert.deepEqual(parsed.response.response.updatedPermissions, suggestions);
    }

    const denyParsed = JSON.parse(
        formatClaudeControlResponse("req-deny", "deny", { command: "rm -rf /" }, suggestions),
    ) as {
        response: {
            response: {
                behavior: string;
                updatedPermissions?: unknown[];
            };
        };
    };
    assert.equal(denyParsed.response.response.behavior, "deny");
    assert.equal(denyParsed.response.response.updatedPermissions, undefined);

    // End-to-end turn: verify slash_commands from system init event and approve_project_rule control_response
    const receivedStdin: Record<string, unknown>[] = [];
    const spawner: ProcessSpawner = () => {
        return new FakeProcess({
            onStdinLine: (line, p) => {
                const parsed = JSON.parse(line) as Record<string, unknown>;
                receivedStdin.push(parsed);
                if (parsed.type === "user") {
                    p.pushStdoutJson({
                        type: "system",
                        subtype: "init",
                        session_id: "sess-cmd-1",
                        slash_commands: [
                            "/compact",
                            "review",
                            "compact",
                            { name: "/cost", description: "Show session cost" },
                        ],
                    });
                    p.pushStdoutJson({
                        type: "control_request",
                        request_id: "req-proj-rule",
                        request: {
                            subtype: "can_use_tool",
                            tool_name: "Bash",
                            input: { command: "npm test" },
                            permission_suggestions: suggestions,
                        },
                    });
                } else if (parsed.type === "control_response") {
                    p.pushStdoutJson({
                        type: "result",
                        subtype: "success",
                        session_id: "sess-cmd-1",
                        result: "Done",
                    });
                    p.finish(0);
                }
            },
        });
    };

    const driver = new ClaudeCodeDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context, events } = createContext({
        requestApproval: async () => "approve_project_rule",
    });

    const result = await driver.runTurn(createInstance(), context);
    assert.equal(result.status, "completed");

    const cmdEvent = events.find(
        (e): e is Extract<DriverTurnEvent, { type: "available_commands" }> =>
            e.type === "available_commands",
    );
    assert.ok(cmdEvent);
    assert.deepEqual(cmdEvent.commands, [
        { name: "compact", description: "Claude Code /compact", source: "provider" },
        { name: "review", description: "Claude Code /review", source: "provider" },
        { name: "cost", description: "Show session cost", source: "provider" },
    ]);

    const controlResp = receivedStdin.find((m) => m.type === "control_response") as
        | {
              response: {
                  request_id: string;
                  response: { behavior: string; updatedPermissions?: unknown[] };
              };
          }
        | undefined;
    assert.ok(controlResp);
    assert.equal(controlResp.response.request_id, "req-proj-rule");
    assert.equal(controlResp.response.response.behavior, "allow");
    assert.deepEqual(controlResp.response.response.updatedPermissions, suggestions);
});

test("ClaudeCodeDriver probe parses settings.json modelPicker, env fallback models, auth endpoint, and short-circuits probeUsage for custom endpoints", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "devshell-claude-settings-"));
    try {
        await writeFile(
            join(configDir, "settings.json"),
            JSON.stringify({
                env: {
                    ANTHROPIC_BASE_URL: "http://127.0.0.1:15721",
                    ANTHROPIC_DEFAULT_SONNET_MODEL: "ccs-fallback-sonnet",
                },
                modelPicker: {
                    replaceBuiltInOptions: true,
                    options: [
                        {
                            model: "ccs-claude-qianwenai--deepseek-v4.1-flash[1m]",
                            label: "deepseek-v4.1-flash",
                            description: "Token Plan · deepseek-v4.1-flash · 1M",
                        },
                        {
                            model: "ccs-claude-kimi--k3.1-pro",
                            label: "k3.1-pro",
                            description: "Kimi For Coding · k3.1-pro · 262K",
                        },
                        {
                            model: "ccs-claude-my--opus",
                            label: "opus",
                            description: "Standard 200K model",
                        },
                    ],
                },
            }),
            "utf8",
        );

        let spawnCount = 0;
        const spawner: ProcessSpawner = () => {
            spawnCount += 1;
            const proc = new FakeProcess();
            queueMicrotask(() => {
                proc.stdout.write("2.1.400 (Claude Code)\n");
                proc.finish(0);
            });
            return proc;
        };

        const driver = new ClaudeCodeDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
        const instance = createInstance({
            models: ["extra-custom-256k"],
            extraEnv: { CLAUDE_CONFIG_DIR: configDir },
        });

        const health = await driver.probe(instance);
        assert.equal(spawnCount, 1);
        assert.equal(health.available, true);
        assert.equal(health.installed, true);
        assert.equal(health.status, "ready");
        assert.deepEqual(health.auth, {
            status: "authenticated",
            label: "Custom API endpoint",
            endpoint: "http://127.0.0.1:15721",
        });

        const ids = (health.modelDescriptors ?? []).map((m) => m.id);
        assert.deepEqual(ids, [
            "ccs-claude-qianwenai--deepseek-v4.1-flash[1m]",
            "ccs-claude-kimi--k3.1-pro",
            "ccs-claude-my--opus",
            "extra-custom-256k",
        ]);
        assert.equal(health.modelDescriptors?.[0]?.contextWindow, 1_000_000);
        assert.equal(health.modelDescriptors?.[1]?.contextWindow, 262_144);
        assert.equal(health.modelDescriptors?.[2]?.contextWindow, 200_000);
        assert.equal(health.modelDescriptors?.[3]?.contextWindow, 262_144);

        // probeUsage must short-circuit with ZERO subprocess calls on custom endpoint
        const usage = await driver.probeUsage(instance);
        assert.equal(spawnCount, 1);
        assert.equal(usage.source, "active_probe");
        assert.equal(usage.unsupported, true);
        assert.deepEqual(usage.windows, []);
        assert.match(usage.message ?? "", /Custom API endpoint/i);

        // Verify fallback to ANTHROPIC_DEFAULT_*_MODEL when modelPicker.options is empty
        await writeFile(
            join(configDir, "settings.json"),
            JSON.stringify({
                env: {
                    ANTHROPIC_BASE_URL: "https://api.anthropic.com",
                    ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-custom-sonnet[1m]",
                    ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: "Custom Sonnet 1M",
                    ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-custom-opus",
                    ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-custom-haiku",
                    ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-custom-fable",
                },
                modelPicker: {
                    replaceBuiltInOptions: false,
                    options: [],
                },
            }),
            "utf8",
        );

        const fallbackHealth = await driver.probe(
            createInstance({
                models: [],
                extraEnv: { CLAUDE_CONFIG_DIR: configDir },
            }),
        );
        assert.deepEqual(fallbackHealth.auth, {
            status: "authenticated",
            label: "Claude CLI",
            endpoint: "https://api.anthropic.com",
        });
        const fbSonnet = fallbackHealth.modelDescriptors?.find(
            (m) => m.id === "claude-custom-sonnet[1m]",
        );
        assert.ok(fbSonnet);
        assert.equal(fbSonnet.label, "Custom Sonnet 1M");
        assert.equal(fbSonnet.contextWindow, 1_000_000);
        assert.ok(fallbackHealth.modelDescriptors?.some((m) => m.id === "claude-custom-fable"));
    } finally {
        await rm(configDir, { recursive: true, force: true });
    }
});

test("ClaudeCodeDriver emits rate_limit_update, modelUsage contextWindow discovery, cached token totals, and wires attachments into user payload", async () => {
    const imgDir = await mkdtemp(join(tmpdir(), "devshell-claude-attach-"));
    const pngPath = join(imgDir, "diagram.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await writeFile(pngPath, pngBytes);

    try {
        const receivedStdin: Record<string, unknown>[] = [];
        const spawner: ProcessSpawner = () =>
            new FakeProcess({
                onStdinLine: (line, p) => {
                    const parsed = JSON.parse(line) as Record<string, unknown>;
                    receivedStdin.push(parsed);
                    if (parsed.type === "user") {
                        p.pushStdoutJson({
                            type: "rate_limit_event",
                            rate_limit_info: {
                                rateLimitType: "five_hour",
                                utilization: 0.35,
                                resetsAt: "2026-12-25T20:00:00Z",
                                status: "allowed",
                            },
                        });
                        p.pushStdoutJson({
                            type: "result",
                            subtype: "success",
                            session_id: "sess-rl-1",
                            result: "Analyzed images",
                            usage: {
                                input_tokens: 1200,
                                output_tokens: 340,
                                cache_read_input_tokens: 500,
                                cache_creation_input_tokens: 250,
                            },
                            modelUsage: {
                                "claude-sonnet-4-6": {
                                    inputTokens: 1200,
                                    outputTokens: 340,
                                    contextWindow: 1_000_000,
                                },
                            },
                        });
                        p.finish(0);
                    }
                },
            });

        const attachments: readonly AttachmentRecord[] = [
            {
                id: "att-1",
                name: "notes.txt",
                mimeType: "text/plain",
                size: 120,
                path: "/tmp/notes.txt",
            },
            {
                id: "att-2",
                name: "preview.png",
                mimeType: "image/png",
                size: 42,
                previewDataUrl: "data:image/png;base64,aGVsbG8=",
            },
            {
                id: "att-3",
                name: "diagram.png",
                mimeType: "image/png",
                size: pngBytes.length,
                path: pngPath,
            },
        ];

        const driver = new ClaudeCodeDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
        const { context, events } = createContext({
            inputText: "Inspect attached files",
            attachments,
        });

        const result = await driver.runTurn(createInstance(), context);
        assert.equal(result.status, "completed");
        assert.deepEqual(result.tokenUsage, {
            inputTokens: 1200,
            outputTokens: 340,
            cachedTokens: 750,
        });

        // Verify passive rate_limit_update event
        const rateLimitEvent = events.find(
            (e): e is Extract<DriverTurnEvent, { type: "rate_limit_update" }> =>
                e.type === "rate_limit_update",
        );
        assert.ok(rateLimitEvent);
        assert.equal(rateLimitEvent.limits.source, "passive_stream");
        assert.equal(rateLimitEvent.limits.windows.length, 1);
        assert.equal(rateLimitEvent.limits.windows[0]?.kind, "session");
        assert.equal(rateLimitEvent.limits.windows[0]?.usedPercent, 35);
        assert.equal(rateLimitEvent.limits.windows[0]?.remainingPercent, 65);
        assert.equal(rateLimitEvent.limits.windows[0]?.resetsAt, "2026-12-25T20:00:00Z");

        // Verify driver_metadata_discovered with contextWindow
        const metaEvent = events.find(
            (e): e is Extract<DriverTurnEvent, { type: "driver_metadata_discovered" }> =>
                e.type === "driver_metadata_discovered",
        );
        assert.ok(metaEvent);
        assert.equal(metaEvent.contextWindow, 1_000_000);

        // Verify attachments sent as text references + base64 image blocks
        const userMsg = receivedStdin[0] as {
            message: { content: Array<Record<string, unknown>> };
        };
        assert.ok(Array.isArray(userMsg.message.content));
        assert.equal(userMsg.message.content.length, 3);
        const textBlock = userMsg.message.content[0];
        assert.equal(textBlock?.type, "text");
        assert.match(String(textBlock?.text ?? ""), /notes\.txt/);
        assert.match(String(textBlock?.text ?? ""), /\/tmp\/notes\.txt/);

        const imgBlock1 = userMsg.message.content[1] as {
            type: string;
            source: { type: string; media_type: string; data: string };
        };
        assert.equal(imgBlock1.type, "image");
        assert.equal(imgBlock1.source.media_type, "image/png");
        assert.equal(imgBlock1.source.data, "aGVsbG8=");

        const imgBlock2 = userMsg.message.content[2] as {
            type: string;
            source: { type: string; media_type: string; data: string };
        };
        assert.equal(imgBlock2.type, "image");
        assert.equal(imgBlock2.source.data, pngBytes.toString("base64"));
    } finally {
        await rm(imgDir, { recursive: true, force: true });
    }
});
