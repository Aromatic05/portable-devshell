import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { accessSync, constants as fsConstants } from "node:fs";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import type {
    ApprovalDecision,
    ApprovalProfile,
    DriverInstanceConfig,
    MemoryRecord,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import {
    isRecord,
    StdioJsonRpcClient,
    terminateChildProcess,
    type DriverApprovalRequest,
    type DriverMcpInjection,
    type DriverTurnContext,
    type DriverTurnEvent,
    type ManagedChildProcess,
    type ProcessSpawner,
} from "@portable-devshell/harness-driver-core";

import {
    ACP_DRIVER_CAPABILITIES,
    ACP_PROTOCOL_VERSION,
    AcpDriver,
    parseAgyModelsOutput,
} from "../src/AcpDriver.js";

class FakeProcess extends EventEmitter implements ManagedChildProcess {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly pid = 6262;
    killed = false;
    exitCode: number | null = null;
    private stdinBuf = "";
    private readonly onMessage?: (msg: Record<string, unknown>, proc: FakeProcess) => void;

    constructor(options?: {
        onMessage?: (msg: Record<string, unknown>, proc: FakeProcess) => void;
    }) {
        super();
        this.onMessage = options?.onMessage;
        this.stdin.on("data", (chunk: Buffer | string) => {
            this.stdinBuf += chunk.toString();
            let idx = this.stdinBuf.indexOf("\n");
            while (idx !== -1) {
                const line = this.stdinBuf.slice(0, idx).trim();
                this.stdinBuf = this.stdinBuf.slice(idx + 1);
                if (line) {
                    const parsed = JSON.parse(line) as Record<string, unknown>;
                    this.onMessage?.(parsed, this);
                }
                idx = this.stdinBuf.indexOf("\n");
            }
        });
    }

    kill(signal?: NodeJS.Signals | number): boolean {
        this.killed = true;
        this.finish(null, typeof signal === "string" ? signal : "SIGTERM");
        return true;
    }

    sendJson(payload: Record<string, unknown>): void {
        this.stdout.write(`${JSON.stringify(payload)}\n`);
    }

    finish(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
        if (this.exitCode !== null && code !== null) return;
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
        id: "thread-acp-1",
        sid: "acp001",
        projectId: "proj-1",
        path: "/acp001/main",
        origin: "user",
        lifecycle: "alive",
        runState: "running",
        driverInstanceId: "acp-default",
        driverKind: "acp",
        executionMode: "local-hybrid",
        target: { instance: "local", path: "/tmp/acp-workspace" },
        title: "ACP thread",
        pendingApprovalCount: 0,
        createdAt: now,
        updatedAt: now,
        ...overrides,
    };
}

function createInstance(overrides: Partial<DriverInstanceConfig> = {}): DriverInstanceConfig {
    return {
        id: "acp-default",
        name: "Generic ACP Agent",
        driver: "acp",
        enabled: true,
        command: "opencode",
        args: ["acp"],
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
        turnId: "turn-acp-1",
        inputText: "Inspect project files",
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

test("AcpDriver declares honest capabilities and enforces devshell-strict boundary", async () => {
    const driver = new AcpDriver();
    assert.equal(driver.kind, "acp");
    assert.deepEqual(driver.capabilities, ACP_DRIVER_CAPABILITIES);
    assert.equal(driver.capabilities.disableBuiltinTools, false);
    assert.equal(driver.capabilities.modelSelection, true);
    assert.equal(driver.capabilities.planMode, true);
    assert.equal(driver.capabilities.availableCommands, true);
    assert.equal(driver.capabilities.reasoningEffort, true);
    assert.equal(driver.capabilities.mcpInjection, true);

    const { context } = createContext({
        thread: createThread({ executionMode: "devshell-strict" }),
    });
    const result = await driver.runTurn(createInstance(), context);
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /devshell-strict/);
});

test("AcpDriver passive probe checks --version and strips ambient credentials", async () => {
    let capturedCommand = "";
    let capturedArgs: readonly string[] = [];
    let capturedEnv: Record<string, string | undefined> | undefined;

    const spawner: ProcessSpawner = (command, args, options) => {
        capturedCommand = command;
        capturedArgs = args;
        capturedEnv = options.env;
        const proc = new FakeProcess();
        queueMicrotask(() => {
            proc.stdout.write("opencode 1.2.3\n");
            proc.finish(0);
        });
        return proc;
    };

    const driver = new AcpDriver({
        spawner,
        baseEnv: {
            PATH: "/usr/bin",
            GEMINI_API_KEY: "ambient-gemini",
            OPENAI_API_KEY: "ambient-openai",
        },
    });

    const health = await driver.probe(createInstance());
    assert.equal(capturedCommand, "opencode");
    assert.deepEqual(capturedArgs, ["--version"]);
    assert.equal(capturedEnv?.GEMINI_API_KEY, undefined);
    assert.equal(capturedEnv?.OPENAI_API_KEY, undefined);
    assert.equal(health.available, true);
    assert.equal(health.version, "opencode 1.2.3");

    const missingCmd = await driver.probe(createInstance({ command: undefined }));
    assert.equal(missingCmd.available, false);
});

test("AcpDriver runs standard ACP handshake, injects mcpServers, streams updates, and handles permission roundtrip", async () => {
    const methods: string[] = [];
    let capturedNewParams: Record<string, unknown> | undefined;
    let permissionResponse: Record<string, unknown> | undefined;
    let promptRequestId: string | number | undefined;

    const mcpBridge: DriverMcpInjection = {
        endpointUrl: "http://127.0.0.1:4555/mcp",
        bearerToken: "acp-bridge-token",
        serverName: "devshell",
        headers: { "X-Scope": "thread-acp-1" },
    };

    const spawner: ProcessSpawner = () => {
        return new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method === "string") {
                    methods.push(msg.method);
                    if (msg.method === "initialize") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                                protocolVersion: 1,
                                agentCapabilities: {
                                    loadSession: true,
                                    mcpCapabilities: { http: true },
                                },
                            },
                        });
                    } else if (msg.method === "session/new") {
                        capturedNewParams = msg.params as Record<string, unknown>;
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { sessionId: "acp-sess-101" },
                        });
                    } else if (msg.method === "session/prompt") {
                        promptRequestId = msg.id as string | number;
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: "acp-sess-101",
                                update: {
                                    sessionUpdate: "agent_thought_chunk",
                                    content: { type: "text", text: "Planning steps..." },
                                },
                            },
                        });
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: "acp-sess-101",
                                update: {
                                    sessionUpdate: "tool_call",
                                    toolCallId: "tc-1",
                                    title: "Read README.md",
                                    kind: "read",
                                    rawInput: { path: "README.md" },
                                },
                            },
                        });
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "perm-1",
                            method: "session/request_permission",
                            params: {
                                sessionId: "acp-sess-101",
                                toolCall: {
                                    toolCallId: "tc-1",
                                    title: "Read README.md",
                                    kind: "read",
                                    rawInput: { path: "README.md" },
                                },
                                options: [
                                    {
                                        optionId: "opt-allow-once",
                                        name: "Allow",
                                        kind: "allow_once",
                                    },
                                    {
                                        optionId: "opt-allow-always",
                                        name: "Always Allow",
                                        kind: "allow_always",
                                    },
                                    { optionId: "opt-reject", name: "Reject", kind: "reject_once" },
                                ],
                            },
                        });
                    }
                } else if (msg.id === "perm-1") {
                    permissionResponse = msg.result as Record<string, unknown>;
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-sess-101",
                            update: {
                                sessionUpdate: "tool_call_update",
                                toolCallId: "tc-1",
                                status: "completed",
                                rawOutput: "# Project README",
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-sess-101",
                            update: {
                                sessionUpdate: "agent_message_chunk",
                                content: { type: "text", text: "README reviewed." },
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: promptRequestId,
                        result: {
                            stopReason: "end_turn",
                            usage: { inputTokens: 88, outputTokens: 22 },
                        },
                    });
                }
            },
        });
    };

    const driver = new AcpDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context, events, approvals } = createContext({
        mcpBridge,
        requestApproval: async (req): Promise<ApprovalDecision> => {
            approvals.push(req);
            return "approve";
        },
    });

    const result = await driver.runTurn(createInstance(), context);
    assert.equal(result.status, "completed");
    assert.equal(result.externalSessionId, "acp-sess-101");
    assert.equal(result.assistantText, "README reviewed.");
    assert.deepEqual(result.tokenUsage, { inputTokens: 88, outputTokens: 22 });

    assert.deepEqual(methods, ["initialize", "session/new", "session/prompt"]);
    assert.deepEqual(capturedNewParams, {
        cwd: "/tmp/acp-workspace",
        mcpServers: [
            {
                type: "http",
                name: "devshell",
                url: "http://127.0.0.1:4555/mcp",
                headers: [
                    { name: "X-Scope", value: "thread-acp-1" },
                    { name: "Authorization", value: "Bearer acp-bridge-token" },
                ],
            },
        ],
    });

    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.toolName, "Read README.md");
    assert.deepEqual(permissionResponse, {
        outcome: { outcome: "selected", optionId: "opt-allow-once" },
    });

    assert.ok(
        events.some((e) => e.type === "external_session" && e.externalSessionId === "acp-sess-101"),
    );
    assert.ok(events.some((e) => e.type === "thinking_delta" && e.delta === "Planning steps..."));
    assert.ok(events.some((e) => e.type === "tool_start" && e.callId === "tc-1"));
    assert.ok(
        events.some(
            (e) => e.type === "tool_end" && e.callId === "tc-1" && e.output === "# Project README",
        ),
    );
    assert.ok(events.some((e) => e.type === "assistant_delta" && e.delta === "README reviewed."));
});

test("AcpDriver uses session/load when supported and sends session/cancel on abort", async () => {
    const methods: string[] = [];
    let cancelParams: Record<string, unknown> | undefined;
    let promptId: string | number | undefined;

    const spawner: ProcessSpawner = () => {
        return new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method !== "string") return;
                methods.push(msg.method);
                if (msg.method === "initialize") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            protocolVersion: 1,
                            agentCapabilities: { loadSession: true },
                        },
                    });
                } else if (msg.method === "session/load") {
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "session/prompt") {
                    promptId = msg.id as string | number;
                } else if (msg.method === "session/cancel") {
                    cancelParams = msg.params as Record<string, unknown>;
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: promptId,
                        result: { stopReason: "cancelled" },
                    });
                }
            },
        });
    };

    const driver = new AcpDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context } = createContext({
        thread: createThread({ externalSessionId: "saved-acp-session" }),
    });

    const runPromise = driver.runTurn(createInstance(), context);
    await new Promise((r) => setTimeout(r, 20));
    await driver.abort(context.thread.id);

    const result = await runPromise;
    assert.equal(result.status, "aborted");
    assert.deepEqual(methods, ["initialize", "session/load", "session/prompt", "session/cancel"]);
    assert.deepEqual(cancelParams, { sessionId: "saved-acp-session" });
});

test("AcpDriver suppresses historical updates during session/load, warns when HTTP MCP is unsupported, guards orphan tool_call_update, and never falls back to reject_* on approve", async () => {
    let capturedLoadParams: Record<string, unknown> | undefined;
    let permissionOutcome: Record<string, unknown> | undefined;
    let promptId: string | number | undefined;

    const spawner: ProcessSpawner = () => {
        return new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method === "string") {
                    if (msg.method === "initialize") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                                protocolVersion: 1,
                                agentCapabilities: {
                                    loadSession: true,
                                    mcpCapabilities: { http: false },
                                },
                            },
                        });
                    } else if (msg.method === "session/load") {
                        capturedLoadParams = msg.params as Record<string, unknown>;
                        // Replayed historical notifications during session/load must be suppressed!
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: "saved-acp-session",
                                update: {
                                    sessionUpdate: "agent_message_chunk",
                                    content: { type: "text", text: "OLD REPLAYED TEXT" },
                                },
                            },
                        });
                        p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                    } else if (msg.method === "session/prompt") {
                        promptId = msg.id as string | number;
                        // Terminal tool_call_update without prior tool_call
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: "saved-acp-session",
                                update: {
                                    sessionUpdate: "tool_call_update",
                                    toolCallId: "orphan-tc-1",
                                    title: "Orphan Tool",
                                    status: "completed",
                                    rawOutput: "done",
                                },
                            },
                        });
                        // Permission request whose only options are reject_*
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "perm-reject-only",
                            method: "session/request_permission",
                            params: {
                                sessionId: "saved-acp-session",
                                toolCall: { title: "Edit file" },
                                options: [
                                    {
                                        optionId: "opt-reject-only",
                                        name: "Reject",
                                        kind: "reject_once",
                                    },
                                ],
                            },
                        });
                    }
                } else if (msg.id === "perm-reject-only") {
                    permissionOutcome = msg.result as Record<string, unknown>;
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "saved-acp-session",
                            update: {
                                sessionUpdate: "agent_message_chunk",
                                content: { type: "text", text: "Current turn text." },
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: promptId,
                        result: { stopReason: "end_turn" },
                    });
                }
            },
        });
    };

    const driver = new AcpDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context, events } = createContext({
        thread: createThread({ externalSessionId: "saved-acp-session" }),
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:4555/mcp",
            bearerToken: "tok",
            serverName: "devshell",
        },
        requestApproval: async () => "approve",
    });

    const result = await driver.runTurn(createInstance(), context);
    assert.equal(result.status, "completed");
    assert.equal(result.assistantText, "Current turn text.");
    assert.equal(
        events.some((e) => e.type === "assistant_delta" && e.delta.includes("OLD REPLAYED TEXT")),
        false,
    );
    assert.deepEqual(capturedLoadParams?.mcpServers, []);
    assert.ok(
        events.some(
            (e) =>
                e.type === "notice" &&
                e.level === "warning" &&
                e.text.includes("mcpCapabilities.http"),
        ),
    );
    // Approving when only reject_* options exist must cancel instead of selecting reject_*
    assert.deepEqual(permissionOutcome, { outcome: { outcome: "cancelled" } });
    // Orphan terminal tool_call_update synthesizes tool_start before tool_end
    const startIdx = events.findIndex((e) => e.type === "tool_start" && e.callId === "orphan-tc-1");
    const endIdx = events.findIndex((e) => e.type === "tool_end" && e.callId === "orphan-tc-1");
    assert.ok(startIdx >= 0 && endIdx > startIdx);
});

test("AcpDriver aborts pending permission signal on abort without deadlocking teardown", async () => {
    let observedSignal: AbortSignal | undefined;

    const spawner: ProcessSpawner = () => {
        return new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method !== "string") return;
                if (msg.method === "initialize") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { protocolVersion: 1, agentCapabilities: {} },
                    });
                } else if (msg.method === "session/new") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { sessionId: "acp-hang-1" },
                    });
                } else if (msg.method === "session/prompt") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: "perm-hang-1",
                        method: "session/request_permission",
                        params: {
                            sessionId: "acp-hang-1",
                            toolCall: { title: "Run shell" },
                            options: [{ optionId: "allow", kind: "allow_once" }],
                        },
                    });
                }
            },
        });
    };

    const driver = new AcpDriver({ spawner, baseEnv: { PATH: "/usr/bin" }, abortGraceMs: 25 });
    const { context } = createContext({
        requestApproval: (req) => {
            observedSignal = req.signal;
            return new Promise<ApprovalDecision>(() => {});
        },
    });

    const runPromise = driver.runTurn(createInstance(), context);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(observedSignal);
    assert.equal(observedSignal.aborted, false);

    await driver.abort(context.thread.id);
    const result = await runPromise;
    assert.equal(result.status, "aborted");
    assert.equal(observedSignal.aborted, true);
});

test("AcpDriver parses session/new models/modes/configOptions and switches model, mode, and reasoning effort", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    let capturedEnv: Record<string, string | undefined> | undefined;

    const spawner: ProcessSpawner = (_cmd, _args, options) => {
        capturedEnv = options.env;
        return new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method !== "string") return;
                calls.push({ method: msg.method, params: msg.params });

                if (msg.method === "initialize") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            protocolVersion: 1,
                            agentCapabilities: { loadSession: true },
                        },
                    });
                } else if (msg.method === "session/new") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            sessionId: "acp-sess-201",
                            models: {
                                currentModelId: "gemini-4-carbon-medium",
                                availableModels: [
                                    {
                                        modelId: "gemini-4-carbon-medium",
                                        name: "Gemini Carbon (Medium)",
                                    },
                                    {
                                        modelId: "gemini-4-neon-high",
                                        name: "Gemini Neon (High)",
                                    },
                                ],
                            },
                            modes: {
                                currentModeId: "default",
                                availableModes: [
                                    { id: "default", name: "Ask" },
                                    { id: "plan", name: "Plan" },
                                    { id: "accept-edits", name: "Accept Edits" },
                                    { id: "auto", name: "Auto" },
                                ],
                            },
                            configOptions: [
                                {
                                    id: "thought_level",
                                    category: "thought_level",
                                    currentValue: "medium",
                                    options: [
                                        { value: "low", name: "Low" },
                                        { value: "medium", name: "Medium" },
                                        { value: "high", name: "High" },
                                    ],
                                },
                            ],
                        },
                    });
                } else if (
                    msg.method === "session/set_model" ||
                    msg.method === "session/set_mode" ||
                    msg.method === "session/set_config_option"
                ) {
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "session/prompt") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-sess-201",
                            update: {
                                sessionUpdate: "agent_message_chunk",
                                content: { type: "text", text: "Configured session ready." },
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { stopReason: "end_turn" },
                    });
                }
            },
        });
    };

    const driver = new AcpDriver({
        spawner,
        baseEnv: { PATH: "/usr/bin", OPENAI_API_KEY: "should-strip" },
    });
    const { context } = createContext({
        thread: createThread({ model: "gemini-4-neon-high" }),
        approvalProfile: "plan",
        reasoningEffort: "high",
    });

    const result = await driver.runTurn(
        createInstance({
            command: "agy",
            args: ["acp"],
            extraEnv: { AGY_ACCOUNT: "work", CUSTOM_FLAG: "1" },
        }),
        context,
    );

    assert.equal(result.status, "completed");
    assert.equal(capturedEnv?.OPENAI_API_KEY, undefined);
    assert.equal(capturedEnv?.AGY_ACCOUNT, "work");
    assert.equal(capturedEnv?.CUSTOM_FLAG, "1");

    assert.deepEqual(
        calls.map((c) => c.method),
        [
            "initialize",
            "session/new",
            "session/set_model",
            "session/set_mode",
            "session/set_config_option",
            "session/prompt",
        ],
    );
    assert.deepEqual(calls[2]?.params, {
        sessionId: "acp-sess-201",
        modelId: "gemini-4-neon-high",
    });
    assert.deepEqual(calls[3]?.params, {
        sessionId: "acp-sess-201",
        modeId: "plan",
    });
    assert.deepEqual(calls[4]?.params, {
        sessionId: "acp-sess-201",
        configId: "thought_level",
        value: "high",
    });
});

test("AcpDriver maps approvalProfile to availableModes (workspace-auto, full-auto, supervised) and handles unsupported session/set_model gracefully", async () => {
    const cases: Array<{
        profile: ApprovalProfile;
        availableModes: string[];
        expectedModeId: string;
    }> = [
        {
            profile: "workspace-auto",
            availableModes: ["default", "accept-edits", "auto"],
            expectedModeId: "accept-edits",
        },
        {
            profile: "workspace-auto",
            availableModes: ["default", "acceptEdits", "auto"],
            expectedModeId: "acceptEdits",
        },
        {
            profile: "full-auto",
            availableModes: ["default", "plan", "auto"],
            expectedModeId: "auto",
        },
        {
            profile: "supervised",
            availableModes: ["ask", "plan", "auto"],
            expectedModeId: "ask",
        },
    ];

    for (const tc of cases) {
        let capturedModeParams: Record<string, unknown> | undefined;

        const spawner: ProcessSpawner = () =>
            new FakeProcess({
                onMessage: (msg, p) => {
                    if (typeof msg.method !== "string") return;
                    if (msg.method === "initialize") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { protocolVersion: 1, agentCapabilities: {} },
                        });
                    } else if (msg.method === "session/new") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                                sessionId: "acp-mode-sess",
                                models: {
                                    currentModelId: "model-a",
                                    availableModels: [{ modelId: "model-a" }],
                                },
                                modes: {
                                    currentModeId: "plan",
                                    availableModes: tc.availableModes.map((id) => ({ id })),
                                },
                            },
                        });
                    } else if (msg.method === "session/set_model") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            error: { code: -32601, message: "Method not found" },
                        });
                    } else if (msg.method === "session/set_mode") {
                        capturedModeParams = msg.params as Record<string, unknown>;
                        p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                    } else if (msg.method === "session/prompt") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { stopReason: "end_turn" },
                        });
                    }
                },
            });

        const driver = new AcpDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
        const { context, events } = createContext({
            thread: createThread({ model: "model-b" }),
            approvalProfile: tc.profile,
        });

        const result = await driver.runTurn(createInstance(), context);
        assert.equal(result.status, "completed");
        assert.deepEqual(capturedModeParams, {
            sessionId: "acp-mode-sess",
            modeId: tc.expectedModeId,
        });
        assert.ok(
            events.some(
                (e) =>
                    e.type === "notice" &&
                    e.level === "warning" &&
                    e.text.includes("session/set_model"),
            ),
        );
    }
});

test("AcpDriver emits available_commands on available_commands_update and handles current_mode_update", async () => {
    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method !== "string") return;
                if (msg.method === "initialize") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { protocolVersion: 1, agentCapabilities: {} },
                    });
                } else if (msg.method === "session/new") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { sessionId: "acp-cmd-sess" },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-cmd-sess",
                            update: {
                                sessionUpdate: "available_commands_update",
                                availableCommands: [
                                    {
                                        name: "/plan",
                                        description: "Create a plan",
                                        input: { hint: "<goal>" },
                                    },
                                    {
                                        name: "review",
                                        description: "Review staged diff",
                                    },
                                ],
                            },
                        },
                    });
                } else if (msg.method === "session/prompt") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-cmd-sess",
                            update: {
                                sessionUpdate: "current_mode_update",
                                currentModeId: "plan",
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { stopReason: "end_turn" },
                    });
                }
            },
        });

    const driver = new AcpDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context, events } = createContext();

    const result = await driver.runTurn(createInstance(), context);
    assert.equal(result.status, "completed");

    const cmdEvent = events.find((e) => e.type === "available_commands");
    assert.ok(cmdEvent && cmdEvent.type === "available_commands");
    assert.deepEqual(cmdEvent.commands, [
        {
            name: "plan",
            description: "Create a plan",
            source: "provider",
            argumentHint: "<goal>",
        },
        {
            name: "review",
            description: "Review staged diff",
            source: "provider",
        },
    ]);
    assert.ok(
        events.some(
            (e) =>
                e.type === "notice" &&
                e.level === "info" &&
                e.text.includes('mode switched to "plan"'),
        ),
    );
});

test("AcpDriver injects project instructions and shared memory on new session only (not duplicated on resumed session)", async () => {
    const capturedPrompts: string[] = [];

    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method !== "string") return;
                if (msg.method === "initialize") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            protocolVersion: 1,
                            agentCapabilities: { loadSession: true },
                        },
                    });
                } else if (msg.method === "session/new") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { sessionId: "acp-ctx-sess" },
                    });
                } else if (msg.method === "session/load") {
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "session/prompt") {
                    const params = msg.params as { prompt?: Array<{ text?: string }> };
                    capturedPrompts.push(params.prompt?.[0]?.text ?? "");
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { stopReason: "end_turn" },
                    });
                }
            },
        });

    const memories: MemoryRecord[] = [
        {
            id: "mem-1",
            scope: "project",
            projectId: "proj-1",
            key: "build-cmd",
            title: "Build Command",
            content: "Always run pnpm build before tests.",
            tags: ["workflow"],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        },
    ];

    const driver = new AcpDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });

    // Turn 1: fresh session -> should inject project instructions + shared memory
    const fresh = createContext({
        inputText: "Fix the bug",
        projectInstructions: "Follow strict TypeScript rules.",
        memorySnippets: memories,
    });
    const r1 = await driver.runTurn(createInstance(), fresh.context);
    assert.equal(r1.status, "completed");
    assert.equal(capturedPrompts.length, 1);
    assert.match(capturedPrompts[0] ?? "", /## Project Instructions/);
    assert.match(capturedPrompts[0] ?? "", /Follow strict TypeScript rules\./);
    assert.match(capturedPrompts[0] ?? "", /## Shared Memory/);
    assert.match(capturedPrompts[0] ?? "", /Always run pnpm build before tests\./);
    assert.match(capturedPrompts[0] ?? "", /Fix the bug$/);

    // Turn 2: resumed session -> should NOT duplicate context block
    const resumed = createContext({
        thread: createThread({ externalSessionId: "acp-ctx-sess" }),
        inputText: "Now run tests",
        projectInstructions: "Follow strict TypeScript rules.",
        memorySnippets: memories,
    });
    const r2 = await driver.runTurn(createInstance(), resumed.context);
    assert.equal(r2.status, "completed");
    assert.equal(capturedPrompts.length, 2);
    assert.equal(capturedPrompts[1], "Now run tests");
});

test("AcpDriver maps approve_rule and approve_project_rule to allow_always -> allow_once and never falls back to reject_*", async () => {
    const decisions: ApprovalDecision[] = ["approve_rule", "approve_project_rule"];

    for (const decision of decisions) {
        const outcomes: Record<string, unknown>[] = [];
        let promptId: string | number | undefined;

        const spawner: ProcessSpawner = () =>
            new FakeProcess({
                onMessage: (msg, p) => {
                    if (typeof msg.method === "string") {
                        if (msg.method === "initialize") {
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: msg.id,
                                result: { protocolVersion: 1, agentCapabilities: {} },
                            });
                        } else if (msg.method === "session/new") {
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: msg.id,
                                result: { sessionId: "acp-rule-sess" },
                            });
                        } else if (msg.method === "session/prompt") {
                            promptId = msg.id as string | number;
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: "perm-both",
                                method: "session/request_permission",
                                params: {
                                    sessionId: "acp-rule-sess",
                                    toolCall: { title: "Edit file" },
                                    options: [
                                        { optionId: "once", kind: "allow_once" },
                                        { optionId: "always", kind: "allow_always" },
                                        { optionId: "deny", kind: "reject_once" },
                                    ],
                                },
                            });
                        }
                    } else if (msg.id === "perm-both") {
                        outcomes.push(msg.result as Record<string, unknown>);
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "perm-once-only",
                            method: "session/request_permission",
                            params: {
                                sessionId: "acp-rule-sess",
                                toolCall: { title: "Run tests" },
                                options: [
                                    { optionId: "once-only", kind: "allow_once" },
                                    { optionId: "deny", kind: "reject_once" },
                                ],
                            },
                        });
                    } else if (msg.id === "perm-once-only") {
                        outcomes.push(msg.result as Record<string, unknown>);
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "perm-reject-only",
                            method: "session/request_permission",
                            params: {
                                sessionId: "acp-rule-sess",
                                toolCall: { title: "Dangerous op" },
                                options: [{ optionId: "deny-only", kind: "reject_once" }],
                            },
                        });
                    } else if (msg.id === "perm-reject-only") {
                        outcomes.push(msg.result as Record<string, unknown>);
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: promptId,
                            result: { stopReason: "end_turn" },
                        });
                    }
                },
            });

        const driver = new AcpDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
        const { context } = createContext({
            requestApproval: async () => decision,
        });

        const result = await driver.runTurn(createInstance(), context);
        assert.equal(result.status, "completed");
        assert.deepEqual(outcomes, [
            { outcome: { outcome: "selected", optionId: "always" } },
            { outcome: { outcome: "selected", optionId: "once-only" } },
            { outcome: { outcome: "cancelled" } },
        ]);
    }
});

test("AcpDriver passive probe discovers agy models, modes, and reasoningLevels and forwards extraEnv", async () => {
    const calls: Array<{ command: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];

    const spawner: ProcessSpawner = (command, args, options) => {
        calls.push({ command, args, env: options.env });
        const proc = new FakeProcess();
        queueMicrotask(() => {
            if (args[0] === "--version") {
                proc.stdout.write("1.6.3\n");
                proc.finish(0);
            } else if (args[0] === "models") {
                proc.stdout.write(
                    [
                        "gemini-4-neon-high\tGemini Neon (High)",
                        "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
                        "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
                    ].join("\n") + "\n",
                );
                proc.finish(0);
            } else {
                proc.finish(1);
            }
        });
        return proc;
    };

    const driver = new AcpDriver({
        spawner,
        baseEnv: { PATH: "/usr/bin", GEMINI_API_KEY: "ambient-secret" },
    });

    const health = await driver.probe(
        createInstance({
            command: "/usr/bin/agy",
            args: ["acp"],
            models: ["custom-fallback-low"],
            extraEnv: { AGY_ACCOUNT: "personal" },
        }),
    );

    assert.equal(health.available, true);
    assert.equal(health.version, "1.6.3");
    assert.deepEqual(health.modes, ["plan", "accept-edits", "auto"]);
    assert.deepEqual(health.reasoningLevels, ["none", "low", "medium", "high", "xhigh"]);
    assert.deepEqual(health.models, [
        "gemini-4-neon-high",
        "gemini-4-neon-xhigh",
        "claude-sonnet-5-5-medium",
        "custom-fallback-low",
    ]);
    assert.deepEqual(health.modelDescriptors, [
        { id: "gemini-4-neon-high", label: "Gemini Neon (High)", defaultEffort: "high" },
        { id: "gemini-4-neon-xhigh", label: "Gemini Neon (XHigh)", defaultEffort: "xhigh" },
        {
            id: "claude-sonnet-5-5-medium",
            label: "Claude Sonnet 5.5 (Medium)",
            defaultEffort: "medium",
        },
        { id: "custom-fallback-low", defaultEffort: "low" },
    ]);

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0]?.args, ["--version"]);
    assert.deepEqual(calls[1]?.args, ["models"]);
    assert.equal(calls[0]?.env?.GEMINI_API_KEY, undefined);
    assert.equal(calls[0]?.env?.AGY_ACCOUNT, "personal");

    // Verify parseAgyModelsOutput also tolerates spinner carriage returns and space padding
    const parsedTty = parseAgyModelsOutput(
        "\rFetching available models...\rgemini-4-carbon-low   Gemini Carbon (Low)\n",
    );
    assert.deepEqual(parsedTty, [
        { id: "gemini-4-carbon-low", label: "Gemini Carbon (Low)", defaultEffort: "low" },
    ]);
});

function findBinaryOnPath(binaryName: string): string | undefined {
    const pathValue = process.env.PATH ?? "";
    for (const dir of pathValue.split(delimiter)) {
        if (!dir) continue;
        const candidate = join(dir, binaryName);
        try {
            accessSync(candidate, fsConstants.X_OK);
            return candidate;
        } catch {
            // Continue searching PATH.
        }
    }
    return undefined;
}

test("Real agy acp initialize smoke test (skipped if agy is not on PATH)", async (t) => {
    const agyPath = findBinaryOnPath("agy");
    if (!agyPath) {
        t.skip("agy binary not found on PATH");
        return;
    }

    const child = spawn(agyPath, ["acp"], {
        stdio: ["pipe", "pipe", "pipe"],
    });
    assert.ok(child.stdin && child.stdout, "agy acp stdio streams should be available");

    const rpc = new StdioJsonRpcClient(child.stdin, child.stdout, 10_000);
    try {
        const initResponse = await rpc.request("initialize", {
            protocolVersion: ACP_PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: {
                name: "portable-devshell-harness",
                version: "0.1.0",
            },
        });

        assert.ok(isRecord(initResponse), "initialize response must be an object");
        assert.equal(initResponse.protocolVersion, ACP_PROTOCOL_VERSION);
        assert.ok(isRecord(initResponse.agentInfo), "agentInfo must be present");
        const agentName = initResponse.agentInfo.name;
        assert.equal(typeof agentName, "string");
        assert.ok(
            typeof agentName === "string" && agentName.length > 0,
            "agentInfo.name should be a non-empty string",
        );

        assert.ok(isRecord(initResponse.agentCapabilities), "agentCapabilities must be present");
        const caps = initResponse.agentCapabilities;
        assert.equal(caps.loadSession, true);
        assert.ok(isRecord(caps.mcpCapabilities), "mcpCapabilities must be present");
        assert.equal(caps.mcpCapabilities.http, true);
    } finally {
        rpc.close();
        terminateChildProcess(child, 1_000);
    }

    const driver = new AcpDriver({ probeTimeoutMs: 3_000, abortGraceMs: 1_000 });
    const health = await driver.probe(
        createInstance({
            id: "agy-smoke",
            name: "Antigravity CLI",
            command: agyPath,
            args: ["acp"],
            models: ["gemini-4-neon-high"],
        }),
    );
    assert.equal(health.available, true);
    assert.ok(health.version && health.version.length > 0);
    assert.deepEqual(health.modes, ["plan", "accept-edits", "auto"]);
    assert.deepEqual(health.reasoningLevels, ["none", "low", "medium", "high", "xhigh"]);
    assert.ok(health.modelDescriptors && health.modelDescriptors.length > 0);
});
