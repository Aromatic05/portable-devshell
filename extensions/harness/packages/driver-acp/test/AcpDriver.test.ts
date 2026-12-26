import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { accessSync, constants as fsConstants } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import type {
    ApprovalDecision,
    ApprovalProfile,
    AttachmentRecord,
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
    type DriverUserInputRequest,
    type ManagedChildProcess,
    type ProcessSpawner,
} from "@portable-devshell/harness-driver-core";

import {
    ACP_DRIVER_CAPABILITIES,
    ACP_PROTOCOL_VERSION,
    AcpDriver,
    buildAcpMcpServers,
    cleanupManagedAgyStrictAgents,
    ensureManagedAgyStrictAgent,
    extractAcpToolIdentity,
    inferAgyModelContextWindow,
    parseAgyModelsOutput,
    parseAgyUsageJsonOutput,
    parseAgyUsageOutput,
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

test("AcpDriver declares honest capabilities and enforces devshell-strict boundary on non-agy agents", async () => {
    const driver = new AcpDriver();
    assert.equal(driver.kind, "acp");
    assert.deepEqual(driver.capabilities, ACP_DRIVER_CAPABILITIES);
    assert.equal(driver.capabilities.disableBuiltinTools, true);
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
                    { name: "x-harness-tool-exposure", value: "deferred-proxy" },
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
                            result: {
                                protocolVersion: 1,
                                agentCapabilities: {
                                    promptCapabilities: { image: true },
                                },
                            },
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
    assert.match(capturedPrompts[0] ?? "", /## Relevant Memory/);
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

test("AcpDriver passive probe is fast (--version only, never calls agy models/usage) while refreshModels groups effort-suffixed models and probeUsage parses TSV", async () => {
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
                        "gemini-4-neon-low\tGemini Neon (Low)",
                        "gemini-4-neon-medium\tGemini Neon (Medium)",
                        "gemini-4-neon-high\tGemini Neon (High)",
                        "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
                        "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
                        "claude-opus-5-5-max\tClaude Opus 5.5 (Max)",
                        "orchestrator-neon\tOrchestrator (Neon)",
                    ].join("\n") + "\n",
                );
                proc.finish(0);
            } else if (args[0] === "usage" && args[1] === "--json") {
                proc.stderr.write("error: unknown flag --json\n");
                proc.finish(2);
            } else if (args[0] === "usage") {
                proc.stdout.write(
                    [
                        "Gemini Models\tWeekly Limit Remaining\t75%\t2026-12-26T21:47:31Z",
                        "Gemini Models\tFive Hour Limit Remaining\t65%\t2026-12-25T16:54:32Z",
                        "Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-25T15:43:49Z",
                        "Disabled Pool\tWeekly Limit Remaining\tdisabled\t-",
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

    const agyInstance = createInstance({
        command: "/usr/bin/agy",
        args: ["acp"],
        models: ["custom-fallback-low"],
        extraEnv: { AGY_ACCOUNT: "personal" },
    });

    const health = await driver.probe(agyInstance);
    assert.equal(health.available, true);
    assert.equal(health.installed, true);
    assert.equal(health.status, "ready");
    assert.equal(health.version, "1.6.3");
    assert.deepEqual(health.modes, ["default", "plan", "auto_edit", "auto"]);
    assert.deepEqual(health.reasoningLevels, ["none", "low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(health.models, ["custom-fallback-low"]);
    assert.deepEqual(health.modelDescriptors, [
        { id: "custom-fallback-low", defaultEffort: "low" },
    ]);

    // CRITICAL: probe() must ONLY run --version, never models or usage!
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.args, ["--version"]);
    assert.equal(calls[0]?.env?.GEMINI_API_KEY, undefined);
    assert.equal(calls[0]?.env?.AGY_ACCOUNT, "personal");

    // refreshModels() runs `agy models` and groups effort-suffixed variants
    const refreshed = await driver.refreshModels(agyInstance);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1]?.args, ["models"]);
    assert.deepEqual(refreshed, [
        {
            id: "gemini-4-neon",
            label: "Gemini Neon",
            reasoningLevels: ["low", "medium", "high", "xhigh"],
            defaultEffort: "high",
            contextWindow: 1_000_000,
            supportsVision: true,
            isDefault: true,
        },
        {
            id: "claude-opus-5-5",
            label: "Claude Opus 5.5",
            reasoningLevels: ["high", "max"],
            defaultEffort: "high",
            contextWindow: 200_000,
            supportsVision: true,
        },
        {
            id: "orchestrator-neon",
            label: "Orchestrator (Neon)",
            contextWindow: 200_000,
            supportsVision: true,
        },
        {
            id: "custom-fallback-low",
            defaultEffort: "low",
        },
    ]);

    // probeUsage() tries `agy usage --json` first and falls back to `agy usage` TSV when --json is unsupported
    const usage = await driver.probeUsage(agyInstance);
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[2]?.args, ["usage", "--json"]);
    assert.deepEqual(calls[3]?.args, ["usage"]);
    assert.equal(usage.source, "active_probe");
    assert.equal(usage.windows.length, 3);
    assert.equal(usage.windows[0]?.kind, "weekly");
    assert.equal(usage.windows[0]?.usedPercent, 25);
    assert.equal(usage.windows[0]?.remainingPercent, 75);
    assert.equal(usage.windows[0]?.resetsAt, "2026-12-26T21:47:31Z");
    assert.equal(usage.windows[1]?.kind, "session");
    assert.equal(usage.windows[1]?.usedPercent, 35);
    assert.equal(usage.windows[1]?.remainingPercent, 65);
    assert.equal(usage.windows[1]?.resetsAt, "2026-12-25T16:54:32Z");
    assert.equal(usage.windows[2]?.kind, "weekly");
    assert.equal(usage.windows[2]?.usedPercent, 100);
    assert.equal(usage.windows[2]?.remainingPercent, 0);

    // Non-agy ACP driver returns unsupported with zero extra spawns
    const genericUsage = await driver.probeUsage(createInstance({ command: "opencode" }));
    assert.equal(calls.length, 4);
    assert.equal(genericUsage.unsupported, true);

    // Verify parseAgyModelsOutput tolerates spinner carriage returns and space padding
    const parsedTty = parseAgyModelsOutput(
        "\rFetching available models...\rgemini-4-carbon-low   Gemini Carbon (Low)\n",
    );
    assert.deepEqual(parsedTty, [
        {
            id: "gemini-4-carbon-low",
            label: "Gemini Carbon (Low)",
            defaultEffort: "low",
            reasoningLevels: ["low"],
            contextWindow: 1_000_000,
            supportsVision: true,
            isDefault: true,
        },
    ]);

    // Verify parseAgyUsageOutput helper directly
    const parsedUsage = parseAgyUsageOutput(
        "Gemini Models\tFive Hour Limit Remaining\t80%\t2026-12-25T18:00:00Z\n",
        "2026-12-25T15:00:00Z",
    );
    assert.equal(parsedUsage.checkedAt, "2026-12-25T15:00:00Z");
    assert.equal(parsedUsage.windows[0]?.usedPercent, 20);
    assert.equal(parsedUsage.windows[0]?.remainingPercent, 80);
});

test("AcpDriver emits driver_metadata_discovered on session/new, config_option_update, available_commands_update and wires attachments into session/prompt", async () => {
    const imgDir = await mkdtemp(join(tmpdir(), "devshell-acp-attach-"));
    const imgPath = join(imgDir, "shot.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await writeFile(imgPath, pngBytes);

    try {
        let capturedPromptBlocks: unknown;
        let capturedSetModelId: string | undefined;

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
                                agentCapabilities: {
                                    promptCapabilities: { image: true },
                                },
                            },
                        });
                    } else if (msg.method === "session/new") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                                sessionId: "acp-meta-sess",
                                models: {
                                    currentModelId: "gemini-4-neon-medium",
                                    availableModels: [
                                        {
                                            modelId: "gemini-4-neon-medium",
                                            name: "Gemini Neon (Medium)",
                                        },
                                        {
                                            modelId: "gemini-4-neon-xhigh",
                                            name: "Gemini Neon (XHigh)",
                                        },
                                    ],
                                },
                                modes: {
                                    currentModeId: "plan",
                                    availableModes: [
                                        { id: "plan" },
                                        { id: "accept-edits" },
                                        { id: "auto" },
                                    ],
                                },
                            },
                        });
                    } else if (msg.method === "session/set_model") {
                        capturedSetModelId = (msg.params as { modelId?: string })?.modelId;
                        p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                    } else if (msg.method === "session/prompt") {
                        capturedPromptBlocks = (msg.params as { prompt?: unknown })?.prompt;
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: "acp-meta-sess",
                                update: {
                                    sessionUpdate: "config_option_update",
                                    configOptions: [
                                        {
                                            id: "model",
                                            category: "model",
                                            options: [
                                                { value: "model-alpha-high", name: "Alpha (High)" },
                                                { value: "model-alpha-max", name: "Alpha (Max)" },
                                            ],
                                        },
                                    ],
                                },
                            },
                        });
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: "acp-meta-sess",
                                update: {
                                    sessionUpdate: "available_commands_update",
                                    availableCommands: [
                                        { name: "/review", description: "Review code" },
                                    ],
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

        const attachments: readonly AttachmentRecord[] = [
            {
                id: "att-1",
                name: "readme.md",
                mimeType: "text/markdown",
                size: 50,
                path: "/tmp/readme.md",
            },
            {
                id: "att-2",
                name: "inline.png",
                mimeType: "image/png",
                size: 16,
                previewDataUrl: "data:image/png;base64,aGVsbG8=",
            },
            {
                id: "att-3",
                name: "shot.png",
                mimeType: "image/png",
                size: pngBytes.length,
                path: imgPath,
            },
        ];

        const driver = new AcpDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
        const { context, events } = createContext({
            thread: createThread({ model: "gemini-4-neon" }),
            reasoningEffort: "xhigh",
            attachments,
        });

        const result = await driver.runTurn(createInstance(), context);
        assert.equal(result.status, "completed");

        // Grouped model ID + effort resolved to concrete variant on session/set_model
        assert.equal(capturedSetModelId, "gemini-4-neon-xhigh");

        const discoveredEvents = events.filter(
            (e): e is Extract<DriverTurnEvent, { type: "driver_metadata_discovered" }> =>
                e.type === "driver_metadata_discovered",
        );
        assert.equal(discoveredEvents.length, 3);
        assert.deepEqual(discoveredEvents[0]?.models, [
            {
                id: "gemini-4-neon",
                label: "Gemini Neon",
                reasoningLevels: ["medium", "xhigh"],
                defaultEffort: "medium",
                contextWindow: 1_000_000,
                supportsVision: true,
                isDefault: true,
            },
        ]);
        assert.deepEqual(discoveredEvents[0]?.modes, ["plan", "workspace-auto", "full-auto"]);
        assert.deepEqual(discoveredEvents[1]?.models, [
            {
                id: "model-alpha",
                label: "Alpha",
                reasoningLevels: ["high", "max"],
                defaultEffort: "high",
                contextWindow: 200_000,
                supportsVision: true,
                isDefault: true,
            },
        ]);
        assert.deepEqual(discoveredEvents[2]?.commands, [
            { name: "review", description: "Review code", source: "provider" },
        ]);

        assert.ok(Array.isArray(capturedPromptBlocks));
        const blocks = capturedPromptBlocks as Array<Record<string, unknown>>;
        assert.equal(blocks.length, 4);
        assert.equal(blocks[0]?.type, "text");
        assert.equal(blocks[1]?.type, "text");
        assert.match(String(blocks[1]?.text ?? ""), /readme\.md/);
        assert.deepEqual(blocks[2], {
            type: "image",
            data: "aGVsbG8=",
            mimeType: "image/png",
        });
        assert.deepEqual(blocks[3], {
            type: "image",
            data: pngBytes.toString("base64"),
            mimeType: "image/png",
        });
    } finally {
        await rm(imgDir, { recursive: true, force: true });
    }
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
    assert.deepEqual(health.modes, ["default", "plan", "auto_edit", "auto"]);
    assert.deepEqual(health.reasoningLevels, ["none", "low", "medium", "high", "xhigh", "max"]);
    assert.ok(health.modelDescriptors && health.modelDescriptors.length > 0);
});

test("AcpDriver auto-prepends acp arg for agy, sends unadvertised HTTP MCP + _meta.antigravity on session/new and session/resume, and enforces capabilityBoundary devshell-strict", async () => {
    const spawnedArgs: Array<readonly string[]> = [];
    const sessionCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const promptTexts: string[] = [];

    const spawner: ProcessSpawner = (_cmd, args) => {
        spawnedArgs.push([...args]);
        return new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method !== "string") return;
                if (msg.method === "initialize") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            protocolVersion: 1,
                            agentInfo: { name: "antigravity", version: "1.5.30" },
                            agentCapabilities: {
                                loadSession: true,
                                sessionCapabilities: { resume: {} },
                                // Intentionally NO mcpCapabilities.http: true (agy 1.5.22+ behavior)
                                _meta: {
                                    antigravity: {
                                        systemPrompt: { append: true },
                                    },
                                },
                            },
                        },
                    });
                } else if (msg.method === "session/new" || msg.method === "session/resume") {
                    sessionCalls.push({
                        method: msg.method,
                        params: msg.params as Record<string, unknown>,
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            sessionId: "agy-sess-1",
                            configOptions: [
                                {
                                    id: "model",
                                    category: "model",
                                    currentValue: "gemini-4-neon",
                                    options: [
                                        { value: "gemini-4-neon", name: "Gemini Neon" },
                                        {
                                            value: "gemini-4-neon-xhigh",
                                            name: "Gemini Neon (XHigh)",
                                        },
                                    ],
                                },
                            ],
                        },
                    });
                } else if (msg.method === "session/set_config_option") {
                    sessionCalls.push({
                        method: msg.method,
                        params: msg.params as Record<string, unknown>,
                    });
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "session/prompt") {
                    const params = msg.params as { prompt?: Array<{ text?: string }> };
                    promptTexts.push(params.prompt?.[0]?.text ?? "");
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { stopReason: "end_turn" },
                    });
                }
            },
        });
    };

    const driver = new AcpDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const agyInstance = createInstance({
        command: "/usr/local/bin/agy",
        args: ["--log-file", "/tmp/agy.log"], // missing "acp"!
    });

    // capabilityBoundary.executionMode === "devshell-strict" must be rejected on non-agy agents even if thread.executionMode is local-hybrid
    const strictCtx = createContext({
        thread: createThread({ executionMode: "local-hybrid" }),
        capabilityBoundary: {
            executionMode: "devshell-strict",
            workspaceScope: "project-root",
            canSpawn: false,
            maxDepth: 0,
        },
    });
    const strictResult = await driver.runTurn(
        createInstance({ command: "opencode" }),
        strictCtx.context,
    );
    assert.equal(strictResult.status, "failed");
    assert.match(strictResult.error ?? "", /devshell-strict/u);
    assert.equal(spawnedArgs.length, 0);

    const mcpBridgeEager: DriverMcpInjection = {
        endpointUrl: "http://127.0.0.1:4555/mcp",
        bearerToken: "agy-tok",
        serverName: "devshell",
        exposureMode: "eager",
    };

    // Turn 1: session/new with base model + desiredEffort ("xhigh") where both base & suffixed exist (eager mode)
    const turn1 = createContext({
        thread: createThread({ model: "gemini-4-neon" }),
        reasoningEffort: "xhigh",
        projectInstructions: "Use strict types.",
        mcpBridge: mcpBridgeEager,
    });
    const r1 = await driver.runTurn(agyInstance, turn1.context);
    assert.equal(r1.status, "completed");
    assert.deepEqual(spawnedArgs[0], ["acp", "--log-file", "/tmp/agy.log"]);
    assert.equal(
        turn1.events.some((e) => e.type === "notice" && e.text.includes("mcpCapabilities.http")),
        false,
    );
    assert.equal(sessionCalls[0]?.method, "session/new");
    assert.equal((sessionCalls[0]?.params.mcpServers as unknown[])?.length, 1);
    const meta1 = sessionCalls[0]?.params._meta as {
        antigravity?: { eagerMcpServers?: string[]; systemPrompt?: { append?: string } };
    };
    assert.deepEqual(meta1?.antigravity?.eagerMcpServers, ["devshell"]);
    assert.match(meta1?.antigravity?.systemPrompt?.append ?? "", /Use strict types\./u);
    // Because agent advertised systemPrompt.append === true, context must NOT be duplicated in prompt text
    assert.equal(promptTexts[0], "Inspect project files");
    // resolveConcreteAcpModelId must prefer "gemini-4-neon-xhigh" over base "gemini-4-neon"
    assert.equal(sessionCalls[1]?.method, "session/set_config_option");
    assert.deepEqual(sessionCalls[1]?.params, {
        sessionId: "agy-sess-1",
        configId: "model",
        value: "gemini-4-neon-xhigh",
    });

    // Turn 2: session/resume in deferred-proxy mode ALSO sends eagerMcpServers (eliminates double-lazy) while still resending set_config_option
    const mcpBridgeDeferred: DriverMcpInjection = {
        endpointUrl: "http://127.0.0.1:4555/mcp",
        bearerToken: "agy-tok",
        serverName: "devshell",
        exposureMode: "deferred-proxy",
    };
    const turn2 = createContext({
        thread: createThread({
            externalSessionId: "agy-sess-1",
            model: "gemini-4-neon",
        }),
        projectInstructions: "Use strict types.",
        mcpBridge: mcpBridgeDeferred,
    });
    const r2 = await driver.runTurn(agyInstance, turn2.context);
    assert.equal(r2.status, "completed");
    assert.equal(sessionCalls[2]?.method, "session/resume");
    assert.equal((sessionCalls[2]?.params.mcpServers as unknown[])?.length, 1);
    const meta2 = sessionCalls[2]?.params._meta as {
        antigravity?: { eagerMcpServers?: string[]; systemPrompt?: { append?: string } };
    };
    assert.deepEqual(meta2?.antigravity?.eagerMcpServers, ["devshell"]);
    assert.match(meta2?.antigravity?.systemPrompt?.append ?? "", /Use strict types\./u);
    assert.match(meta2?.antigravity?.systemPrompt?.append ?? "", /tool_search/u);
    // resendCurrentValue: true behavior even when currentValue already matches "gemini-4-neon"
    assert.equal(sessionCalls[3]?.method, "session/set_config_option");
    assert.deepEqual(sessionCalls[3]?.params, {
        sessionId: "agy-sess-1",
        configId: "model",
        value: "gemini-4-neon",
    });
});

test("AcpDriver enforces agy client-side permission policy (default mode, Harness MCP auto-allow, workspace-auto containment) and handles authenticate, steer, interaction_*, elicitation/create, item rotation, and unknown-kind options", async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "devshell-agy-policy-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "devshell-agy-outside-"));
    try {
        const rpcMethods: string[] = [];
        const permOutcomes = new Map<string, Record<string, unknown>>();
        let elicitationOutcome: Record<string, unknown> | undefined;
        let primaryPromptId: string | number | undefined;
        let steerPromptReceived = false;

        const spawner: ProcessSpawner = () =>
            new FakeProcess({
                onMessage: (msg, p) => {
                    if (typeof msg.method === "string") {
                        rpcMethods.push(msg.method);
                        if (msg.method === "initialize") {
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: msg.id,
                                result: {
                                    protocolVersion: 1,
                                    agentInfo: { name: "antigravity", version: "1.5.30" },
                                    authMethods: [{ id: "oauth-personal", type: "agent" }],
                                    agentCapabilities: { loadSession: true },
                                },
                            });
                        } else if (msg.method === "authenticate") {
                            p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                        } else if (msg.method === "session/new") {
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: msg.id,
                                result: {
                                    sessionId: "agy-pol-1",
                                    modes: {
                                        currentModeId: "default",
                                        availableModes: [
                                            { id: "default" },
                                            { id: "plan" },
                                            { id: "auto" },
                                        ],
                                    },
                                },
                            });
                        } else if (msg.method === "session/prompt") {
                            if (primaryPromptId === undefined) {
                                primaryPromptId = msg.id as string | number;
                                // Pre-tool text
                                p.sendJson({
                                    jsonrpc: "2.0",
                                    method: "session/update",
                                    params: {
                                        sessionId: "agy-pol-1",
                                        update: {
                                            sessionUpdate: "agent_message_chunk",
                                            content: { type: "text", text: "Before tool. " },
                                        },
                                    },
                                });
                                // Real agy MCP tool call title -> must preserve machine tool name & source="bridge"
                                p.sendJson({
                                    jsonrpc: "2.0",
                                    method: "session/update",
                                    params: {
                                        sessionId: "agy-pol-1",
                                        update: {
                                            sessionUpdate: "tool_call",
                                            toolCallId: "tc-mcp-1",
                                            title: "Run mcp_devshell_ds_bash_run?",
                                            kind: "other",
                                            rawInput: { command: "ls" },
                                        },
                                    },
                                });
                                // 1. Harness MCP permission -> auto-allowed under workspace-auto!
                                p.sendJson({
                                    jsonrpc: "2.0",
                                    id: "perm-mcp",
                                    method: "session/request_permission",
                                    params: {
                                        sessionId: "agy-pol-1",
                                        toolCall: {
                                            toolCallId: "tc-mcp-1",
                                            title: "Run mcp_devshell_ds_bash_run?",
                                            kind: "other",
                                            rawInput: { command: "ls" },
                                        },
                                        options: [
                                            { optionId: "allow-mcp", kind: "allow_once" },
                                            { optionId: "deny-mcp", kind: "reject_once" },
                                        ],
                                    },
                                });
                            } else {
                                // Steer follow-up prompt!
                                steerPromptReceived = true;
                                p.sendJson({
                                    jsonrpc: "2.0",
                                    method: "session/update",
                                    params: {
                                        sessionId: "agy-pol-1",
                                        update: {
                                            sessionUpdate: "agent_message_chunk",
                                            content: { type: "text", text: "After steer." },
                                        },
                                    },
                                });
                                p.sendJson({
                                    jsonrpc: "2.0",
                                    id: msg.id,
                                    result: { stopReason: "end_turn" },
                                });
                                p.sendJson({
                                    jsonrpc: "2.0",
                                    id: primaryPromptId,
                                    result: { stopReason: "end_turn" },
                                });
                            }
                        }
                    } else if (msg.id === "perm-mcp") {
                        permOutcomes.set("perm-mcp", msg.result as Record<string, unknown>);
                        // 2. In-workspace edit -> auto-allowed under workspace-auto!
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "perm-edit-in",
                            method: "session/request_permission",
                            params: {
                                sessionId: "agy-pol-1",
                                toolCall: {
                                    toolCallId: "tc-edit-in",
                                    title: "Run edit_file?",
                                    kind: "edit",
                                    rawInput: { path: join(workspaceDir, "a.ts") },
                                },
                                options: [{ optionId: "allow-edit-in", kind: "allow_once" }],
                            },
                        });
                    } else if (msg.id === "perm-edit-in") {
                        permOutcomes.set("perm-edit-in", msg.result as Record<string, unknown>);
                        // 3. Out-of-workspace edit -> MUST ask requestApproval!
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "perm-edit-out",
                            method: "session/request_permission",
                            params: {
                                sessionId: "agy-pol-1",
                                toolCall: {
                                    toolCallId: "tc-edit-out",
                                    title: "Run edit_file?",
                                    kind: "edit",
                                    rawInput: { path: join(outsideDir, "secret.txt") },
                                },
                                options: [
                                    { optionId: "allow-edit-out", kind: "allow_once" },
                                    { optionId: "deny-edit-out", kind: "reject_once" },
                                ],
                            },
                        });
                    } else if (msg.id === "perm-edit-out") {
                        permOutcomes.set("perm-edit-out", msg.result as Record<string, unknown>);
                        // 4. Unknown-kind-only option on approve -> MUST cancel, NOT select unknown option!
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "perm-unknown-kind",
                            method: "session/request_permission",
                            params: {
                                sessionId: "agy-pol-1",
                                toolCall: {
                                    toolCallId: "tc-exec",
                                    title: "Running run_command",
                                    kind: "execute",
                                    rawInput: { CommandLine: "echo hi" },
                                },
                                options: [{ optionId: "mystery-deny", name: "Deny" }],
                            },
                        });
                    } else if (msg.id === "perm-unknown-kind") {
                        permOutcomes.set(
                            "perm-unknown-kind",
                            msg.result as Record<string, unknown>,
                        );
                        // 5. interaction_* user question -> cancel cleanly, NOT requestApproval!
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "perm-interaction",
                            method: "session/request_permission",
                            params: {
                                sessionId: "agy-pol-1",
                                toolCall: {
                                    toolCallId: "interaction_42",
                                    title: "Which framework?",
                                },
                                options: [
                                    { optionId: "opt-1", name: "React" },
                                    { optionId: "opt-2", name: "Vue" },
                                ],
                            },
                        });
                    } else if (msg.id === "perm-interaction") {
                        permOutcomes.set("perm-interaction", msg.result as Record<string, unknown>);
                        // 6. elicitation/create (ask_question) -> return { action: "cancel" } cleanly
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "elicit-1",
                            method: "elicitation/create",
                            params: {
                                mode: "form",
                                message: "Answer 1 question",
                                requestedSchema: {
                                    properties: {
                                        q1: { title: "Target environment?" },
                                    },
                                },
                            },
                        });
                    } else if (msg.id === "elicit-1") {
                        elicitationOutcome = msg.result as Record<string, unknown>;
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: "agy-pol-1",
                                update: {
                                    sessionUpdate: "tool_call_update",
                                    toolCallId: "tc-mcp-1",
                                    status: "completed",
                                    rawOutput: "ok",
                                },
                            },
                        });
                    }
                },
            });

        const driver = new AcpDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
        const { context, events, approvals } = createContext({
            thread: createThread({
                target: { instance: "local", path: workspaceDir },
            }),
            approvalProfile: "workspace-auto",
            mcpBridge: {
                endpointUrl: "http://127.0.0.1:4555/mcp",
                bearerToken: "tok",
                serverName: "devshell",
            },
            requestApproval: async (req) => {
                approvals.push(req);
                return "approve";
            },
        });

        const runPromise = driver.runTurn(
            createInstance({ command: "agy", args: ["acp"] }),
            context,
        );

        // Wait until elicitation finishes, then steer the active agy >= 1.5.0 turn!
        for (let i = 0; i < 40 && elicitationOutcome === undefined; i += 1) {
            await new Promise((r) => setTimeout(r, 10));
        }
        assert.deepEqual(elicitationOutcome, { action: "cancel" });
        const steered = await driver.steer(context.thread.id, "Please also summarize.");
        assert.equal(steered, true);

        const result = await runPromise;
        assert.equal(result.status, "completed");
        assert.equal(steerPromptReceived, true);

        // Must have called authenticate eagerly, and must NEVER send session/set_mode auto_edit to agy!
        assert.ok(rpcMethods.includes("authenticate"));
        assert.equal(rpcMethods.includes("session/set_mode"), false);

        // Harness MCP + in-workspace edit were auto-allowed without prompting
        assert.deepEqual(permOutcomes.get("perm-mcp"), {
            outcome: { outcome: "selected", optionId: "allow-mcp" },
        });
        assert.deepEqual(permOutcomes.get("perm-edit-in"), {
            outcome: { outcome: "selected", optionId: "allow-edit-in" },
        });
        // Out-of-workspace edit + execute prompted with preserved machine tool names!
        assert.deepEqual(
            approvals.map((a) => a.toolName),
            ["edit_file", "run_command"],
        );
        // Unknown-kind option was NOT picked as fallback on approve
        assert.deepEqual(permOutcomes.get("perm-unknown-kind"), {
            outcome: { outcome: "cancelled" },
        });
        // interaction_* cancelled cleanly without prompting
        assert.deepEqual(permOutcomes.get("perm-interaction"), {
            outcome: { outcome: "cancelled" },
        });

        // Tool start preserved machine tool name and source="bridge"
        const toolStart = events.find((e) => e.type === "tool_start" && e.callId === "tc-mcp-1");
        assert.ok(toolStart && toolStart.type === "tool_start");
        assert.equal(toolStart.toolName, "mcp__devshell__ds_bash_run");
        assert.equal(toolStart.source, "bridge");

        // Pre-tool and post-tool assistant deltas have rotated itemIds!
        const assistantDeltas = events.filter(
            (e): e is Extract<DriverTurnEvent, { type: "assistant_delta" }> =>
                e.type === "assistant_delta",
        );
        assert.equal(assistantDeltas.length, 2);
        assert.equal(assistantDeltas[0]?.itemId, "turn-acp-1:assistant");
        assert.equal(assistantDeltas[1]?.itemId, "turn-acp-1:assistant:1");
    } finally {
        await rm(workspaceDir, { recursive: true, force: true });
        await rm(outsideDir, { recursive: true, force: true });
    }
});

test("AcpDriver probeUsage parses agy usage --json (filters epoch-0, detects managed account, extracts email, surfaces HTTP 429 backoff)", async () => {
    const checkedAt = "2026-12-25T18:00:00.000Z";

    // 1. Direct JSON parsing: active window kept, epoch-0 untouched window filtered out, email extracted
    const parsed = parseAgyUsageJsonOutput(
        JSON.stringify({
            status: "SUCCESS",
            command: {
                name: "usage",
                data: {
                    email: "dev@example.com",
                    groups: [
                        {
                            name: "Gemini Models",
                            buckets: [
                                {
                                    id: "gemini-5h",
                                    window: "5h",
                                    remaining_fraction: 0.6,
                                    reset_time: "2026-12-25T22:00:00Z",
                                },
                                {
                                    id: "gemini-weekly-untouched",
                                    window: "weekly",
                                    remaining_fraction: 1.0,
                                    reset_time: "1970-01-01T00:00:00Z",
                                },
                            ],
                        },
                        {
                            name: "Claude and GPT models",
                            buckets: [
                                {
                                    id: "3p-weekly",
                                    window: "weekly",
                                    remaining_fraction: 0.25,
                                    reset_time: "2026-12-30T00:00:00Z",
                                },
                            ],
                        },
                    ],
                },
            },
        }),
        checkedAt,
    );
    assert.ok(parsed);
    assert.equal(parsed.accountEmail, "dev@example.com");
    assert.equal(parsed.windows.length, 2);
    assert.equal(parsed.windows[0]?.id, "gemini-5h");
    assert.equal(parsed.windows[0]?.kind, "session");
    assert.equal(parsed.windows[0]?.usedPercent, 40);
    assert.equal(parsed.windows[0]?.remainingPercent, 60);
    assert.equal(parsed.windows[1]?.id, "3p-weekly");
    assert.equal(parsed.windows[1]?.kind, "weekly");
    assert.equal(parsed.windows[1]?.usedPercent, 75);

    // 2. Managed account "contact your administrator" -> unsupported: true
    const managed = parseAgyUsageJsonOutput(
        JSON.stringify({
            status: "SUCCESS",
            command: {
                name: "usage",
                data: {
                    groups: [
                        {
                            name: "Workspace",
                            description: "Please contact your administrator for usage details.",
                            buckets: [],
                        },
                    ],
                },
            },
        }),
        checkedAt,
    );
    assert.ok(managed);
    assert.equal(managed.unsupported, true);
    assert.equal(managed.windows.length, 0);

    // 3. HTTP 429 rate-limit stderr surfaced cleanly with backoffUntil and NOT swallowed or retried as TSV
    const calls: Array<readonly string[]> = [];
    const driver = new AcpDriver({
        spawner: (_cmd, args) => {
            calls.push([...args]);
            const proc = new FakeProcess();
            queueMicrotask(() => {
                proc.stderr.write("HTTP 429 Too Many Requests; Retry-After: 120\n");
                proc.finish(1);
            });
            return proc;
        },
        baseEnv: { PATH: "/usr/bin" },
    });
    const rateLimited = await driver.probeUsage(createInstance({ command: "agy" }));
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ["usage", "--json"]);
    assert.equal(rateLimited.unsupported, undefined);
    assert.match(rateLimited.message ?? "", /429/u);
    assert.ok(rateLimited.backoffUntil);
    const backoffDeltaMs = Date.parse(rateLimited.backoffUntil) - Date.parse(rateLimited.checkedAt);
    assert.equal(backoffDeltaMs, 120_000);
});

test("AcpDriver falls back to text attachment refs when promptCapabilities.image is false and enforces resetting prompt idle timeout", async () => {
    let capturedPromptBlocks: unknown;
    const spawnerNoImage: ProcessSpawner = () =>
        new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method !== "string") return;
                if (msg.method === "initialize") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            protocolVersion: 1,
                            agentCapabilities: { promptCapabilities: { image: false } },
                        },
                    });
                } else if (msg.method === "session/new") {
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "no-img-1" } });
                } else if (msg.method === "session/prompt") {
                    capturedPromptBlocks = (msg.params as { prompt?: unknown })?.prompt;
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
                }
            },
        });

    const driverNoImage = new AcpDriver({ spawner: spawnerNoImage, baseEnv: { PATH: "/usr/bin" } });
    const noImgCtx = createContext({
        attachments: [
            {
                id: "img-1",
                name: "diagram.png",
                mimeType: "image/png",
                size: 16,
                path: "/tmp/diagram.png",
                previewDataUrl: "data:image/png;base64,aGVsbG8=",
            },
        ],
    });
    const noImgRes = await driverNoImage.runTurn(createInstance(), noImgCtx.context);
    assert.equal(noImgRes.status, "completed");
    const blocks = capturedPromptBlocks as Array<Record<string, unknown>>;
    assert.equal(blocks[1]?.type, "text");
    assert.match(String(blocks[1]?.text ?? ""), /path=\/tmp\/diagram\.png/u);

    // Idle timeout resets on active notifications, then fails if truly idle
    const spawnerSlow: ProcessSpawner = () =>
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
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "slow-1" } });
                } else if (msg.method === "session/prompt") {
                    // Emit 2 active chunks 30ms apart (exceeding 50ms total), then stall forever
                    setTimeout(() => {
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: "slow-1",
                                update: {
                                    sessionUpdate: "agent_message_chunk",
                                    content: { type: "text", text: "tick1" },
                                },
                            },
                        });
                    }, 30);
                    setTimeout(() => {
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: "slow-1",
                                update: {
                                    sessionUpdate: "agent_message_chunk",
                                    content: { type: "text", text: "tick2" },
                                },
                            },
                        });
                    }, 60);
                }
            },
        });

    const driverTimeout = new AcpDriver({
        spawner: spawnerSlow,
        baseEnv: { PATH: "/usr/bin" },
        promptIdleTimeoutMs: 55,
        abortGraceMs: 15,
    });
    const slowCtx = createContext();
    const slowRes = await driverTimeout.runTurn(createInstance(), slowCtx.context);
    assert.equal(slowRes.status, "failed");
    assert.match(slowRes.error ?? "", /idle timed out/u);
    // Proves the idle timer actually reset on notifications before timing out!
    assert.equal(slowRes.assistantText, "tick1tick2");
});

test("parseAgyModelsOutput assigns contextWindow, supportsVision, and isDefault (honoring default markers without hardcoded model names)", () => {
    assert.equal(inferAgyModelContextWindow("gemini-4-neon"), 1_000_000);
    assert.equal(inferAgyModelContextWindow("claude-opus-5-5"), 200_000);
    assert.equal(inferAgyModelContextWindow("gpt-5.4"), 400_000);
    assert.equal(inferAgyModelContextWindow("orchestrator-neon"), 200_000);

    // Honors explicit (default) marker from `agy models` regardless of model name or position
    const withExplicitDefault = parseAgyModelsOutput(
        [
            "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
            "claude-opus-5-5-max\tClaude Opus 5.5 (Max)",
            "gpt-5.4-medium\tGPT-5.4 (Medium)",
            "gpt-5.4-high\tGPT-5.4 (High) (default)",
            "gemini-4-neon-medium\tGemini Neon (Medium)",
            "gemini-4-neon-high\tGemini Neon (High)",
        ].join("\n"),
    );
    assert.equal(withExplicitDefault.length, 3);
    assert.equal(withExplicitDefault[0]?.id, "claude-opus-5-5");
    assert.equal(withExplicitDefault[0]?.contextWindow, 200_000);
    assert.equal(withExplicitDefault[0]?.supportsVision, true);
    assert.equal(withExplicitDefault[0]?.isDefault, undefined);
    assert.equal(withExplicitDefault[1]?.id, "gpt-5.4");
    assert.equal(withExplicitDefault[1]?.label, "GPT-5.4");
    assert.equal(withExplicitDefault[1]?.contextWindow, 400_000);
    assert.equal(withExplicitDefault[1]?.supportsVision, true);
    assert.equal(withExplicitDefault[1]?.isDefault, true);
    assert.equal(withExplicitDefault[2]?.id, "gemini-4-neon");
    assert.equal(withExplicitDefault[2]?.contextWindow, 1_000_000);
    assert.equal(withExplicitDefault[2]?.supportsVision, true);
    assert.equal(withExplicitDefault[2]?.isDefault, undefined);

    // Without an explicit default marker, falls back to index 0 (never hardcoded to gemini-4-neon)
    const withoutMarker = parseAgyModelsOutput(
        [
            "claude-sonnet-4-5\tClaude Sonnet 4.5",
            "gpt-5.4\tGPT-5.4",
            "gemini-4-neon-high\tGemini Neon (High)",
        ].join("\n"),
    );
    assert.equal(withoutMarker[0]?.id, "claude-sonnet-4-5");
    assert.equal(withoutMarker[0]?.isDefault, true);
    assert.equal(withoutMarker[0]?.contextWindow, 200_000);
    assert.equal(withoutMarker[1]?.isDefault, undefined);
    assert.equal(withoutMarker[1]?.contextWindow, 400_000);
    assert.equal(withoutMarker[2]?.isDefault, undefined);
});

test("agy devshell-strict writes managed agent file (with/without search_web), passes --agent, and denies non-bridge/non-helper permissions", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "devshell-agy-strict-home-"));
    try {
        // Direct helper check for both variants + mode 0o600
        const withWebName = await ensureManagedAgyStrictAgent(true, tempHome);
        assert.equal(withWebName, "devshell-strict");
        const withWebPath = join(tempHome, ".gemini", "config", "agents", "devshell-strict.md");
        const withWebContent = await readFile(withWebPath, "utf8");
        assert.match(withWebContent, /name: devshell-strict/u);
        assert.match(withWebContent, /excludeDefaultComponents: true/u);
        assert.match(withWebContent, / {2}- search_web/u);
        assert.match(withWebContent, /ds_file_read/u);
        assert.match(withWebContent, /ds_bash_run/u);
        assert.match(withWebContent, /devshell-harness/u);
        const withWebStat = await stat(withWebPath);
        assert.equal(withWebStat.mode & 0o777, 0o600);

        const noWebName = await ensureManagedAgyStrictAgent(false, tempHome);
        assert.equal(noWebName, "devshell-strict-noweb");
        const noWebPath = join(tempHome, ".gemini", "config", "agents", "devshell-strict-noweb.md");
        const noWebContent = await readFile(noWebPath, "utf8");
        assert.match(noWebContent, /name: devshell-strict-noweb/u);
        assert.doesNotMatch(noWebContent, /search_web/u);
        const noWebStat = await stat(noWebPath);
        assert.equal(noWebStat.mode & 0o777, 0o600);

        // Full runTurn check: passes --agent devshell-strict-noweb, sends eagerMcpServers, and denies local/search_web tools without prompting
        const spawnedArgs: Array<readonly string[]> = [];
        const permOutcomes = new Map<string, Record<string, unknown>>();
        let capturedStrictNewParams: Record<string, unknown> | undefined;
        let promptId: string | number | undefined;

        const spawner: ProcessSpawner = (_cmd, args) => {
            spawnedArgs.push([...args]);
            return new FakeProcess({
                onMessage: (msg, p) => {
                    if (typeof msg.method === "string") {
                        if (msg.method === "initialize") {
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: msg.id,
                                result: {
                                    protocolVersion: 1,
                                    agentInfo: { name: "antigravity", version: "1.6.3" },
                                    agentCapabilities: {},
                                },
                            });
                        } else if (msg.method === "session/new") {
                            capturedStrictNewParams = msg.params as Record<string, unknown>;
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: msg.id,
                                result: { sessionId: "agy-strict-sess-1" },
                            });
                        } else if (msg.method === "session/prompt") {
                            promptId = msg.id as string | number;
                            // 1. Non-bridge builtin run_command -> auto-denied without prompting
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: "perm-builtin",
                                method: "session/request_permission",
                                params: {
                                    sessionId: "agy-strict-sess-1",
                                    toolCall: {
                                        toolCallId: "tc-shell",
                                        title: "Running run_command",
                                        kind: "execute",
                                        rawInput: { CommandLine: "rm -rf /tmp/x" },
                                    },
                                    options: [
                                        { optionId: "allow-sh", kind: "allow_once" },
                                        { optionId: "deny-sh", kind: "reject_once" },
                                    ],
                                },
                            });
                        }
                    } else if (msg.id === "perm-builtin") {
                        permOutcomes.set("perm-builtin", msg.result as Record<string, unknown>);
                        // 2. search_web when strictKeepWebSearch === false -> auto-denied without prompting
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "perm-web",
                            method: "session/request_permission",
                            params: {
                                sessionId: "agy-strict-sess-1",
                                toolCall: {
                                    toolCallId: "tc-web",
                                    title: "Run search_web?",
                                    rawInput: { query: "test" },
                                },
                                options: [
                                    { optionId: "allow-web", kind: "allow_once" },
                                    { optionId: "deny-web", kind: "reject_once" },
                                ],
                            },
                        });
                    } else if (msg.id === "perm-web") {
                        permOutcomes.set("perm-web", msg.result as Record<string, unknown>);
                        // 3. Allowed helper (update_focus) -> NOT blocked by strict gate (auto-allowed in full-auto)
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "perm-helper",
                            method: "session/request_permission",
                            params: {
                                sessionId: "agy-strict-sess-1",
                                toolCall: {
                                    toolCallId: "tc-focus",
                                    title: "Run update_focus?",
                                    rawInput: { focus: "Testing" },
                                },
                                options: [
                                    { optionId: "allow-focus", kind: "allow_once" },
                                    { optionId: "deny-focus", kind: "reject_once" },
                                ],
                            },
                        });
                    } else if (msg.id === "perm-helper") {
                        permOutcomes.set("perm-helper", msg.result as Record<string, unknown>);
                        // 4. DevShell MCP bridge tool -> allowed (auto-allowed under full-auto)
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "perm-bridge",
                            method: "session/request_permission",
                            params: {
                                sessionId: "agy-strict-sess-1",
                                toolCall: {
                                    toolCallId: "tc-ds",
                                    title: "Run mcp_devshell_tool_search?",
                                    rawInput: { query: "bash" },
                                },
                                options: [
                                    { optionId: "allow-ds", kind: "allow_once" },
                                    { optionId: "deny-ds", kind: "reject_once" },
                                ],
                            },
                        });
                    } else if (msg.id === "perm-bridge") {
                        permOutcomes.set("perm-bridge", msg.result as Record<string, unknown>);
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: promptId,
                            result: { stopReason: "end_turn" },
                        });
                    }
                },
            });
        };

        const driver = new AcpDriver({
            spawner,
            baseEnv: { PATH: "/usr/bin", HOME: tempHome },
        });
        const { context, approvals } = createContext({
            thread: createThread({ executionMode: "devshell-strict" }),
            approvalProfile: "full-auto",
            strictKeepWebSearch: false,
            mcpBridge: {
                endpointUrl: "http://127.0.0.1:4555/mcp",
                bearerToken: "strict-tok",
                serverName: "devshell",
                exposureMode: "deferred-proxy",
            },
        });

        const res = await driver.runTurn(
            createInstance({ command: "agy", args: ["acp"] }),
            context,
        );
        assert.equal(res.status, "completed");
        assert.deepEqual(spawnedArgs[0], ["acp", "--agent", "devshell-strict-noweb"]);
        const strictMeta = capturedStrictNewParams?._meta as {
            antigravity?: { eagerMcpServers?: string[]; systemPrompt?: { append?: string } };
        };
        assert.deepEqual(strictMeta?.antigravity?.eagerMcpServers, ["devshell"]);
        assert.match(
            strictMeta?.antigravity?.systemPrompt?.append ?? "",
            /Local filesystem and shell built-in tools are intentionally disabled/u,
        );
        assert.equal(approvals.length, 0);
        assert.deepEqual(permOutcomes.get("perm-builtin"), {
            outcome: { outcome: "selected", optionId: "deny-sh" },
        });
        assert.deepEqual(permOutcomes.get("perm-web"), {
            outcome: { outcome: "selected", optionId: "deny-web" },
        });
        assert.deepEqual(permOutcomes.get("perm-helper"), {
            outcome: { outcome: "selected", optionId: "allow-focus" },
        });
        assert.deepEqual(permOutcomes.get("perm-bridge"), {
            outcome: { outcome: "selected", optionId: "allow-ds" },
        });

        // Respects explicit --agent in instance.args without duplicating
        const explicitCtx = createContext({
            thread: createThread({ executionMode: "devshell-strict" }),
        });
        const spawnerSimple: ProcessSpawner = (_cmd, args) => {
            spawnedArgs.push([...args]);
            return new FakeProcess({
                onMessage: (msg, p) => {
                    if (msg.method === "initialize") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                                protocolVersion: 1,
                                agentInfo: { name: "antigravity", version: "1.6.3" },
                                agentCapabilities: {},
                            },
                        });
                    } else if (msg.method === "session/new") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { sessionId: "agy-strict-sess-2" },
                        });
                    } else if (msg.method === "session/prompt") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { stopReason: "end_turn" },
                        });
                    }
                },
            });
        };
        const driverExplicit = new AcpDriver({
            spawner: spawnerSimple,
            baseEnv: { PATH: "/usr/bin", HOME: tempHome },
        });
        const resExplicit = await driverExplicit.runTurn(
            createInstance({ command: "agy", args: ["acp", "--agent", "custom-agent"] }),
            explicitCtx.context,
        );
        assert.equal(resExplicit.status, "completed");
        assert.deepEqual(spawnedArgs[1], ["acp", "--agent", "custom-agent"]);

        // cleanupManagedAgyStrictAgents removes both managed files cleanly and is idempotent
        await cleanupManagedAgyStrictAgents(tempHome);
        await assert.rejects(() => stat(withWebPath), /ENOENT/u);
        await assert.rejects(() => stat(noWebPath), /ENOENT/u);
        await cleanupManagedAgyStrictAgents(tempHome);
    } finally {
        await rm(tempHome, { recursive: true, force: true });
    }
});

test("buildAcpMcpServers includes x-harness-tool-exposure header, unified devshell_context omits Attached Environments in devshell-disabled, and includes strict/hybrid/remote/PTC guidance", async () => {
    const defaultServers = buildAcpMcpServers({
        endpointUrl: "http://127.0.0.1:4555/mcp",
        bearerToken: "tok-1",
        serverName: "devshell",
    });
    assert.deepEqual(defaultServers[0]?.headers, [
        { name: "x-harness-tool-exposure", value: "deferred-proxy" },
        { name: "Authorization", value: "Bearer tok-1" },
    ]);

    const eagerServers = buildAcpMcpServers({
        endpointUrl: "http://127.0.0.1:4555/mcp",
        bearerToken: "tok-2",
        serverName: "devshell",
        exposureMode: "eager",
    });
    assert.deepEqual(eagerServers[0]?.headers, [
        { name: "x-harness-tool-exposure", value: "eager" },
        { name: "Authorization", value: "Bearer tok-2" },
    ]);

    const customHeaderServers = buildAcpMcpServers({
        endpointUrl: "http://127.0.0.1:4555/mcp",
        bearerToken: "tok-3",
        serverName: "devshell",
        exposureMode: "eager",
        headers: { "X-Harness-Tool-Exposure": "deferred" },
    });
    assert.deepEqual(customHeaderServers[0]?.headers, [
        { name: "X-Harness-Tool-Exposure", value: "deferred" },
        { name: "Authorization", value: "Bearer tok-3" },
    ]);

    const capturedSessionNew: Array<Record<string, unknown>> = [];
    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onMessage: (msg, p) => {
                if (msg.method === "initialize") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            protocolVersion: 1,
                            agentInfo: { name: "antigravity", version: "1.6.3" },
                            agentCapabilities: {
                                mcpCapabilities: { http: true },
                                _meta: { antigravity: { systemPrompt: { append: true } } },
                            },
                        },
                    });
                } else if (msg.method === "session/new") {
                    capturedSessionNew.push(msg.params as Record<string, unknown>);
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { sessionId: `ctx-sess-${capturedSessionNew.length}` },
                    });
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

    // 1. devshell-disabled suppresses MCP servers AND omits Attached Environments / <devshell_context>
    const disabledCtx = createContext({
        thread: createThread({ id: "t-disabled", executionMode: "devshell-disabled" }),
        projectInstructions: "Plain project instructions only.",
        attachedEnvironments: [
            { instance: "gpu-box", workspace: "/work" },
            { instance: "staging" },
        ],
        enableProgrammaticToolCalling: true,
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:4555/mcp",
            bearerToken: "tok",
            serverName: "devshell",
            exposureMode: "eager",
        },
    });
    const resDisabled = await driver.runTurn(
        createInstance({ command: "agy", args: ["acp"] }),
        disabledCtx.context,
    );
    assert.equal(resDisabled.status, "completed");
    assert.deepEqual(capturedSessionNew[0]?.mcpServers, []);
    const disabledMeta = capturedSessionNew[0]?._meta as {
        antigravity?: { eagerMcpServers?: string[]; systemPrompt?: { append?: string } };
    };
    assert.equal(disabledMeta?.antigravity?.eagerMcpServers, undefined);
    assert.match(
        disabledMeta?.antigravity?.systemPrompt?.append ?? "",
        /Plain project instructions only\./u,
    );
    assert.doesNotMatch(
        disabledMeta?.antigravity?.systemPrompt?.append ?? "",
        /Attached Environments|<devshell_context>|ds_code_eval|tool_search/u,
    );

    // 2. devshell-disabled without projectInstructions/memory omits _meta completely
    const disabledEmptyCtx = createContext({
        thread: createThread({ id: "t-disabled-empty", executionMode: "devshell-disabled" }),
        attachedEnvironments: [{ instance: "gpu-box", workspace: "/work" }],
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:4555/mcp",
            bearerToken: "tok",
            serverName: "devshell",
            exposureMode: "eager",
        },
    });
    const resDisabledEmpty = await driver.runTurn(
        createInstance({ command: "agy", args: ["acp"] }),
        disabledEmptyCtx.context,
    );
    assert.equal(resDisabledEmpty.status, "completed");
    assert.equal(capturedSessionNew[1]?._meta, undefined);

    // 3. local-hybrid renders local-vs-remote guidance, Attached Environments, deferred-proxy, PTC, AND eagerMcpServers
    const hybridCtx = createContext({
        thread: createThread({ id: "t-hybrid", executionMode: "local-hybrid" }),
        projectInstructions: "Be concise.",
        attachedEnvironments: [
            { instance: "gpu-box", workspace: "/work" },
            { instance: "staging" },
        ],
        enableProgrammaticToolCalling: true,
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:4555/mcp",
            bearerToken: "tok",
            serverName: "devshell-harness",
            exposureMode: "deferred-proxy",
        },
    });
    const resHybrid = await driver.runTurn(
        createInstance({ command: "agy", args: ["acp"] }),
        hybridCtx.context,
    );
    assert.equal(resHybrid.status, "completed");
    const hybridMeta = capturedSessionNew[2]?._meta as {
        antigravity?: { eagerMcpServers?: string[]; systemPrompt?: { append?: string } };
    };
    assert.deepEqual(hybridMeta?.antigravity?.eagerMcpServers, ["devshell-harness"]);
    const hybridPrompt = hybridMeta?.antigravity?.systemPrompt?.append ?? "";
    assert.match(hybridPrompt, /Prefer native built-in tools/u);
    assert.match(hybridPrompt, /## Attached Environments/u);
    assert.match(hybridPrompt, /`gpu-box`: workspace=\/work/u);
    assert.match(hybridPrompt, /`staging`/u);
    assert.match(hybridPrompt, /tool_search/u);
    assert.match(hybridPrompt, /ds_code_eval/u);

    // 4. non-strict deferred mode omits eagerMcpServers
    const deferredOnlyCtx = createContext({
        thread: createThread({ id: "t-deferred", executionMode: "local-hybrid" }),
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:4555/mcp",
            bearerToken: "tok",
            serverName: "devshell-harness",
            exposureMode: "deferred",
        },
    });
    const resDeferred = await driver.runTurn(
        createInstance({ command: "agy", args: ["acp"] }),
        deferredOnlyCtx.context,
    );
    assert.equal(resDeferred.status, "completed");
    const deferredMeta = capturedSessionNew[3]?._meta as {
        antigravity?: { eagerMcpServers?: string[] };
    };
    assert.equal(deferredMeta?.antigravity?.eagerMcpServers, undefined);

    await driver.dispose();
});

test("extractAcpToolIdentity and session/update enrich invoke_subagent and swarm summaries", async () => {
    const subagentIdentity = extractAcpToolIdentity({
        title: "Running invoke_subagent",
        rawInput: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Scan files" },
    });
    assert.equal(subagentIdentity.toolName, "invoke_subagent");
    assert.equal(subagentIdentity.summary, "Subagent: Codebase Researcher");

    const subagentFallback = extractAcpToolIdentity({
        toolName: "invoke_subagent",
        rawInput: { TypeName: "browser" },
    });
    assert.equal(subagentFallback.summary, "Subagent: browser");

    const swarmAddIdentity = extractAcpToolIdentity({
        title: "Run swarm?",
        rawInput: { action: "add", name: "worker-1", brief: "Fix tests" },
    });
    assert.equal(swarmAddIdentity.toolName, "swarm");
    assert.equal(swarmAddIdentity.summary, "Swarm add: worker-1");

    const swarmStatusIdentity = extractAcpToolIdentity({
        toolName: "swarm",
        rawInput: { action: "status" },
    });
    assert.equal(swarmStatusIdentity.summary, "Swarm status");

    // End-to-end session/update + session/request_permission check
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
                            result: { sessionId: "subagent-sess-1" },
                        });
                    } else if (msg.method === "session/prompt") {
                        promptId = msg.id as string | number;
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: "subagent-sess-1",
                                update: {
                                    sessionUpdate: "tool_call",
                                    toolCallId: "tc-sub-1",
                                    title: "Running invoke_subagent",
                                    rawInput: { Role: "Security Auditor", TypeName: "research" },
                                },
                            },
                        });
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "perm-swarm",
                            method: "session/request_permission",
                            params: {
                                sessionId: "subagent-sess-1",
                                toolCall: {
                                    toolCallId: "tc-swarm-1",
                                    title: "Run swarm?",
                                    rawInput: { action: "add", name: "reviewer" },
                                },
                                options: [{ optionId: "allow-1", kind: "allow_once" }],
                            },
                        });
                    }
                } else if (msg.id === "perm-swarm") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: promptId,
                        result: { stopReason: "end_turn" },
                    });
                }
            },
        });

    const driver = new AcpDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context, events, approvals } = createContext();
    const res = await driver.runTurn(createInstance({ command: "agy", args: ["acp"] }), context);
    assert.equal(res.status, "completed");

    const subToolStart = events.find((e) => e.type === "tool_start" && e.callId === "tc-sub-1");
    assert.ok(subToolStart && subToolStart.type === "tool_start");
    assert.equal(subToolStart.toolName, "invoke_subagent");
    assert.equal(
        isRecord(subToolStart.input) ? subToolStart.input.agent : undefined,
        "Subagent: Security Auditor",
    );

    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.toolName, "swarm");
    assert.equal(approvals[0]?.summary, "Swarm add: reviewer");
});

test("AcpDriver WarmProcessPool reuses a live process across consecutive turns on the same thread, evicts on executionMode change, and closes on dispose", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "devshell-acp-warm-home-"));
    try {
        let spawnCount = 0;
        const spawnedProcs: FakeProcess[] = [];
        const methodsByProc: Array<string[]> = [];

        const spawner: ProcessSpawner = () => {
            spawnCount += 1;
            const procIndex = spawnCount - 1;
            const methods: string[] = [];
            methodsByProc.push(methods);
            const proc = new FakeProcess({
                onMessage: (msg, p) => {
                    if (typeof msg.method !== "string") return;
                    methods.push(msg.method);
                    if (msg.method === "initialize") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                                protocolVersion: 1,
                                agentInfo: { name: "antigravity", version: "1.6.3" },
                                agentCapabilities: {
                                    loadSession: true,
                                    sessionCapabilities: { resume: {} },
                                },
                            },
                        });
                    } else if (msg.method === "session/new") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { sessionId: `warm-sess-${procIndex + 1}` },
                        });
                    } else if (msg.method === "session/resume") {
                        const params = msg.params as { sessionId?: string };
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { sessionId: params.sessionId ?? `warm-sess-${procIndex + 1}` },
                        });
                    } else if (msg.method === "session/prompt") {
                        const params = msg.params as { prompt?: Array<{ text?: string }> };
                        const text = params.prompt?.[0]?.text ?? "";
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: `warm-sess-${procIndex + 1}`,
                                update: {
                                    sessionUpdate: "agent_message_chunk",
                                    content: { type: "text", text: `reply:${text}` },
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
            spawnedProcs.push(proc);
            return proc;
        };

        const driver = new AcpDriver({
            spawner,
            baseEnv: { PATH: "/usr/bin", HOME: tempHome },
            warmProcessIdleTtlMs: 60_000,
        });
        const instance = createInstance({ command: "agy", args: ["acp"] });

        // Turn 1: cold start spawns process #1
        const t1 = createContext({
            thread: createThread({ id: "thread-warm-1", executionMode: "local-hybrid" }),
            turnId: "turn-1",
            inputText: "first",
        });
        const r1 = await driver.runTurn(instance, t1.context);
        assert.equal(r1.status, "completed");
        assert.equal(r1.externalSessionId, "warm-sess-1");
        assert.equal(spawnCount, 1);
        assert.equal(spawnedProcs[0]?.killed, false);

        // Turn 2: same threadId + same fingerprint reuses process #1 (spawnCount stays 1!)
        const t2 = createContext({
            thread: createThread({
                id: "thread-warm-1",
                executionMode: "local-hybrid",
                externalSessionId: "warm-sess-1",
            }),
            turnId: "turn-2",
            inputText: "second",
        });
        const r2 = await driver.runTurn(instance, t2.context);
        assert.equal(r2.status, "completed");
        assert.equal(r2.assistantText, "reply:second");
        assert.equal(spawnCount, 1);
        assert.deepEqual(methodsByProc[0], [
            "initialize",
            "session/new",
            "session/prompt",
            "session/prompt",
        ]);
        assert.ok(
            t2.events.some((e) => e.type === "startup_phase" && e.phase === "reusing_acp"),
            "Warm turn should emit reusing_acp startup phase",
        );

        // Turn 3: changing executionMode evicts process #1 and spawns process #2
        const t3 = createContext({
            thread: createThread({
                id: "thread-warm-1",
                executionMode: "devshell-strict",
                externalSessionId: "warm-sess-1",
            }),
            turnId: "turn-3",
            inputText: "third",
        });
        const r3 = await driver.runTurn(instance, t3.context);
        assert.equal(r3.status, "completed");
        assert.equal(spawnCount, 2);
        assert.equal(spawnedProcs[0]?.killed, true);
        assert.equal(spawnedProcs[1]?.killed, false);

        // dispose() terminates any remaining warm process cleanly
        await driver.dispose();
        assert.equal(spawnedProcs[1]?.killed, true);
    } finally {
        await rm(tempHome, { recursive: true, force: true });
    }
});

test("AcpDriver routes ask_question (interaction_*) and elicitation/create through context.requestUserInput and handles mid-turn token_usage updates", async () => {
    let interactionOutcome: Record<string, unknown> | undefined;
    let askQuestionOutcome: Record<string, unknown> | undefined;
    let elicitationOutcome: Record<string, unknown> | undefined;
    let elicitationCancelOutcome: Record<string, unknown> | undefined;
    let promptId: string | number | undefined;

    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method === "string") {
                    if (msg.method === "initialize") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                                protocolVersion: 1,
                                agentInfo: { name: "antigravity", version: "1.6.3" },
                                agentCapabilities: {},
                            },
                        });
                    } else if (msg.method === "session/new") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { sessionId: "ui-sess-1" },
                        });
                    } else if (msg.method === "session/prompt") {
                        promptId = msg.id as string | number;
                        // Mid-turn tokenUsage update in session/update
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: "ui-sess-1",
                                update: {
                                    sessionUpdate: "usage_update",
                                    tokenUsage: {
                                        inputTokens: 420,
                                        outputTokens: 85,
                                        cachedTokens: 120,
                                    },
                                },
                            },
                        });
                        // 1. interaction_* request -> routed to requestUserInput (source: "driver")
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "q-interaction",
                            method: "session/request_permission",
                            params: {
                                sessionId: "ui-sess-1",
                                toolCall: {
                                    toolCallId: "interaction_99",
                                    title: "Pick a test runner",
                                },
                                options: [
                                    { optionId: "opt-node", name: "node:test" },
                                    { optionId: "opt-vitest", name: "Vitest" },
                                ],
                            },
                        });
                    }
                } else if (msg.id === "q-interaction") {
                    interactionOutcome = msg.result as Record<string, unknown>;
                    // 2. ask_question toolName with free-text answer matching option name
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: "q-ask",
                        method: "session/request_permission",
                        params: {
                            sessionId: "ui-sess-1",
                            toolCall: {
                                toolCallId: "tc-ask-1",
                                toolName: "ask_question",
                                title: "Deploy now?",
                            },
                            options: [
                                { optionId: "opt-yes", name: "Yes" },
                                { optionId: "opt-no", name: "No" },
                            ],
                        },
                    });
                } else if (msg.id === "q-ask") {
                    askQuestionOutcome = msg.result as Record<string, unknown>;
                    // 3. elicitation/create accepted with schema enum options
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: "elicit-accept",
                        method: "elicitation/create",
                        params: {
                            mode: "form",
                            message: "Select target environment",
                            requestedSchema: {
                                properties: {
                                    env: {
                                        title: "Target environment?",
                                        enum: ["staging", "prod"],
                                        enumNames: ["Staging", "Production"],
                                    },
                                },
                            },
                        },
                    });
                } else if (msg.id === "elicit-accept") {
                    elicitationOutcome = msg.result as Record<string, unknown>;
                    // 4. elicitation/create cancelled by user
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: "elicit-cancel",
                        method: "elicitation/create",
                        params: {
                            mode: "form",
                            message: "Optional notes?",
                        },
                    });
                } else if (msg.id === "elicit-cancel") {
                    elicitationCancelOutcome = msg.result as Record<string, unknown>;
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: promptId,
                        result: { stopReason: "end_turn" },
                    });
                }
            },
        });

    const receivedRequests: DriverUserInputRequest[] = [];
    const driver = new AcpDriver({
        spawner,
        baseEnv: { PATH: "/usr/bin" },
        warmProcessIdleTtlMs: 0,
    });

    const { context, events, approvals } = createContext({
        requestUserInput: async (req) => {
            receivedRequests.push(req);
            if (receivedRequests.length === 1) {
                return { cancelled: false, selectedOptionIds: ["opt-vitest"] };
            }
            if (receivedRequests.length === 2) {
                return { cancelled: false, answer: "No" };
            }
            if (receivedRequests.length === 3) {
                return { cancelled: false, selectedOptionIds: ["prod"] };
            }
            return { cancelled: true };
        },
    });

    const res = await driver.runTurn(createInstance({ command: "agy", args: ["acp"] }), context);
    assert.equal(res.status, "completed");
    assert.equal(approvals.length, 0);

    // 4 interactive prompts received via requestUserInput
    assert.equal(receivedRequests.length, 4);
    assert.equal(receivedRequests[0]?.source, "driver");
    assert.equal(receivedRequests[0]?.prompt, "Pick a test runner");
    assert.deepEqual(receivedRequests[0]?.options, [
        { id: "opt-node", label: "node:test" },
        { id: "opt-vitest", label: "Vitest" },
    ]);
    assert.deepEqual(interactionOutcome, {
        outcome: { outcome: "selected", optionId: "opt-vitest" },
    });

    assert.equal(receivedRequests[1]?.source, "driver");
    assert.deepEqual(askQuestionOutcome, {
        outcome: { outcome: "selected", optionId: "opt-no" },
    });

    assert.equal(receivedRequests[2]?.source, "driver");
    assert.equal(receivedRequests[2]?.prompt, "Target environment?");
    assert.equal(receivedRequests[2]?.header, "Select target environment");
    assert.deepEqual(receivedRequests[2]?.options, [
        { id: "staging", label: "Staging" },
        { id: "prod", label: "Production" },
    ]);
    assert.deepEqual(elicitationOutcome, {
        action: "accept",
        content: { answer: "prod" },
    });

    assert.deepEqual(elicitationCancelOutcome, { action: "cancel" });

    // Mid-turn token_usage emitted and returned on turn result
    const usageEvents = events.filter(
        (e): e is Extract<DriverTurnEvent, { type: "token_usage" }> => e.type === "token_usage",
    );
    assert.equal(usageEvents.length, 1);
    assert.deepEqual(usageEvents[0], {
        type: "token_usage",
        inputTokens: 420,
        outputTokens: 85,
        cachedTokens: 120,
    });
    assert.deepEqual(res.tokenUsage, {
        inputTokens: 420,
        outputTokens: 85,
        cachedTokens: 120,
    });
});

test("AcpDriver streams deduplicated incremental tool_progress deltas and emits plan_updated from plan updates and update_steps", async () => {
    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onMessage: (msg, p) => {
                if (msg.method === "initialize") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            protocolVersion: 1,
                            agentInfo: { name: "antigravity", version: "1.6.3" },
                            agentCapabilities: {},
                        },
                    });
                } else if (msg.method === "session/new") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { sessionId: "acp-plan-prog-1" },
                    });
                } else if (msg.method === "session/prompt") {
                    // 1. Native ACP sessionUpdate === "plan"
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-plan-prog-1",
                            update: {
                                sessionUpdate: "plan",
                                entries: [
                                    {
                                        content: "Read AcpDriver.ts",
                                        status: "completed",
                                        priority: "high",
                                    },
                                    {
                                        content: "Track emitted progress length",
                                        status: "in_progress",
                                    },
                                    { content: "Run tests", status: "pending" },
                                ],
                            },
                        },
                    });

                    // 2. Tool call with cumulative tool_call_update content snapshots
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-plan-prog-1",
                            update: {
                                sessionUpdate: "tool_call",
                                toolCallId: "tc-stream-1",
                                title: "Run ds_bash_run",
                                toolName: "mcp__devshell__ds_bash_run",
                                rawInput: { command: "pnpm test" },
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-plan-prog-1",
                            update: {
                                sessionUpdate: "tool_call_update",
                                toolCallId: "tc-stream-1",
                                status: "in_progress",
                                content: [
                                    {
                                        type: "content",
                                        content: { type: "text", text: "line 1\n" },
                                    },
                                ],
                            },
                        },
                    });
                    // Cumulative update with line 1 + line 2 -> should ONLY emit "line 2\n"
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-plan-prog-1",
                            update: {
                                sessionUpdate: "tool_call_update",
                                toolCallId: "tc-stream-1",
                                status: "in_progress",
                                content: [
                                    {
                                        type: "content",
                                        content: { type: "text", text: "line 1\nline 2\n" },
                                    },
                                ],
                            },
                        },
                    });
                    // Unchanged cumulative snapshot -> must NOT emit duplicate chunk
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-plan-prog-1",
                            update: {
                                sessionUpdate: "tool_call_update",
                                toolCallId: "tc-stream-1",
                                status: "in_progress",
                                content: [
                                    {
                                        type: "content",
                                        content: { type: "text", text: "line 1\nline 2\n" },
                                    },
                                ],
                            },
                        },
                    });
                    // Multi-item content array cumulative update -> should ONLY emit "\nline 3"
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-plan-prog-1",
                            update: {
                                sessionUpdate: "tool_call_update",
                                toolCallId: "tc-stream-1",
                                status: "in_progress",
                                content: [
                                    {
                                        type: "content",
                                        content: { type: "text", text: "line 1\nline 2\n" },
                                    },
                                    { type: "text", text: "line 3" },
                                ],
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-plan-prog-1",
                            update: {
                                sessionUpdate: "tool_call_update",
                                toolCallId: "tc-stream-1",
                                status: "completed",
                                rawOutput: "line 1\nline 2\n\nline 3",
                            },
                        },
                    });

                    // 3. Orphan in_progress tool_call_update synthesizes tool_start before tool_progress
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-plan-prog-1",
                            update: {
                                sessionUpdate: "tool_call_update",
                                toolCallId: "tc-orphan-prog",
                                title: "Run build",
                                status: "in_progress",
                                content: [{ type: "text", text: "building...\n" }],
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-plan-prog-1",
                            update: {
                                sessionUpdate: "tool_call_update",
                                toolCallId: "tc-orphan-prog",
                                status: "completed",
                                rawOutput: "building...\ndone\n",
                            },
                        },
                    });

                    // 4. update_steps tool call (emits plan_updated once even if repeated in tool_call_update)
                    const stepsInput = {
                        steps: [
                            { id: "a", title: "Read AcpDriver.ts", status: "done" },
                            { id: "b", title: "Track emitted progress length", status: "done" },
                            { id: "c", title: "Run tests", status: "inProgress" },
                        ],
                    };
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-plan-prog-1",
                            update: {
                                sessionUpdate: "tool_call",
                                toolCallId: "tc-steps-1",
                                title: "Running update_steps",
                                rawInput: stepsInput,
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                            sessionId: "acp-plan-prog-1",
                            update: {
                                sessionUpdate: "tool_call_update",
                                toolCallId: "tc-steps-1",
                                status: "completed",
                                rawInput: stepsInput,
                                rawOutput: "Steps updated",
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

    const driver = new AcpDriver({
        spawner,
        baseEnv: { PATH: "/usr/bin" },
        warmProcessIdleTtlMs: 0,
    });
    const { context, events } = createContext();
    const res = await driver.runTurn(createInstance({ command: "agy", args: ["acp"] }), context);
    assert.equal(res.status, "completed");

    const streamProgress = events.filter(
        (e): e is Extract<DriverTurnEvent, { type: "tool_progress" }> =>
            e.type === "tool_progress" && e.callId === "tc-stream-1",
    );
    assert.deepEqual(streamProgress, [
        { type: "tool_progress", callId: "tc-stream-1", chunk: "line 1\n" },
        { type: "tool_progress", callId: "tc-stream-1", chunk: "line 2\n" },
        { type: "tool_progress", callId: "tc-stream-1", chunk: "\nline 3" },
    ]);

    const orphanStartIdx = events.findIndex(
        (e) => e.type === "tool_start" && e.callId === "tc-orphan-prog",
    );
    const orphanProgIdx = events.findIndex(
        (e) => e.type === "tool_progress" && e.callId === "tc-orphan-prog",
    );
    const orphanEndIdx = events.findIndex(
        (e) => e.type === "tool_end" && e.callId === "tc-orphan-prog",
    );
    assert.ok(
        orphanStartIdx >= 0 && orphanProgIdx > orphanStartIdx && orphanEndIdx > orphanProgIdx,
    );

    const planEvents = events.filter(
        (e): e is Extract<DriverTurnEvent, { type: "plan_updated" }> => e.type === "plan_updated",
    );
    assert.equal(planEvents.length, 2);
    assert.deepEqual(planEvents[0]?.steps, [
        { id: "step-1", title: "Read AcpDriver.ts", status: "done" },
        { id: "step-2", title: "Track emitted progress length", status: "in_progress" },
        { id: "step-3", title: "Run tests", status: "pending" },
    ]);
    assert.deepEqual(planEvents[1]?.steps, [
        { id: "a", title: "Read AcpDriver.ts", status: "done" },
        { id: "b", title: "Track emitted progress length", status: "done" },
        { id: "c", title: "Run tests", status: "in_progress" },
    ]);

    await driver.dispose();
});
