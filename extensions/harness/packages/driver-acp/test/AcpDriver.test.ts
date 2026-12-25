import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import type {
    ApprovalDecision,
    DriverInstanceConfig,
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

import { ACP_DRIVER_CAPABILITIES, AcpDriver } from "../src/index.js";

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
    assert.equal(driver.capabilities.modelSelection, false);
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
