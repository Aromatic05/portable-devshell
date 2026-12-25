import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import type {
    ApprovalDecision,
    ApprovalProfile,
    DriverInstanceConfig,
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
    CODEX_DRIVER_CAPABILITIES,
    CODEX_MCP_TOKEN_ENV_VAR,
    CodexDriver,
    mapApprovalDecisionToCodex,
} from "../src/index.js";

class FakeProcess extends EventEmitter implements ManagedChildProcess {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly pid = 5151;
    killed = false;
    exitCode: number | null = null;
    readonly signals: Array<NodeJS.Signals | number | undefined> = [];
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
        this.signals.push(signal);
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
        id: "thread-codex-1",
        sid: "xyz789",
        projectId: "proj-1",
        path: "/xyz789/main",
        origin: "user",
        lifecycle: "alive",
        runState: "running",
        driverInstanceId: "codex-default",
        driverKind: "codex",
        executionMode: "local-hybrid",
        target: { instance: "local", path: "/tmp/codex-repo" },
        title: "Codex thread",
        pendingApprovalCount: 0,
        createdAt: now,
        updatedAt: now,
        ...overrides,
    };
}

function createInstance(overrides: Partial<DriverInstanceConfig> = {}): DriverInstanceConfig {
    return {
        id: "codex-default",
        name: "Codex Default",
        driver: "codex",
        enabled: true,
        model: "gpt-5.3-codex",
        models: ["gpt-5.3-codex"],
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
        turnId: "turn-codex-1",
        inputText: "Review diff",
        mode: "followUp",
        history: [],
        requestApproval: async (req) => {
            approvals.push(req);
            return "approve_session";
        },
        emit: (event) => {
            events.push(event);
        },
        signal: controller.signal,
        ...overrides,
    };
    return { context, events, approvals, controller };
}

test("CodexDriver declares honest capabilities and enforces devshell-strict boundary", async () => {
    const driver = new CodexDriver();
    assert.equal(driver.kind, "codex");
    assert.deepEqual(driver.capabilities, CODEX_DRIVER_CAPABILITIES);
    assert.equal(driver.capabilities.steer, false);
    assert.equal(driver.capabilities.disableBuiltinTools, false);
    assert.equal(driver.capabilities.approvalInterception, true);
    assert.equal(driver.capabilities.mcpInjection, true);
    assert.equal(driver.capabilities.planMode, true);
    assert.equal(driver.capabilities.reasoningEffort, true);
    assert.equal(driver.capabilities.vision, true);

    const { context } = createContext({
        thread: createThread({ executionMode: "devshell-strict" }),
    });
    const strictResult = await driver.runTurn(createInstance(), context);
    assert.equal(strictResult.status, "failed");
    assert.match(strictResult.error ?? "", /devshell-strict/);
});

test("CodexDriver passive probe checks --version, forwards extraEnv, strips ambient credentials, and returns rich metadata", async () => {
    let capturedArgs: readonly string[] = [];
    let capturedEnv: Record<string, string | undefined> | undefined;

    const spawner: ProcessSpawner = (_cmd, args, options) => {
        capturedArgs = args;
        capturedEnv = options.env;
        const proc = new FakeProcess();
        queueMicrotask(() => {
            proc.stdout.write("codex-cli 0.180.0\n");
            proc.finish(0);
        });
        return proc;
    };

    const driver = new CodexDriver({
        spawner,
        baseEnv: {
            PATH: "/usr/bin",
            OPENAI_API_KEY: "ambient-openai-secret",
            ANTHROPIC_API_KEY: "ambient-anthropic",
        },
    });

    const status = await driver.probe(
        createInstance({
            models: ["gpt-5.3-codex", "gpt-5.2-mini"],
            extraEnv: {
                CODEX_HOME: "/tmp/codex-alt-home",
            },
        }),
    );
    assert.deepEqual(capturedArgs, ["--version"]);
    assert.equal(capturedEnv?.OPENAI_API_KEY, undefined);
    assert.equal(capturedEnv?.ANTHROPIC_API_KEY, undefined);
    assert.equal(capturedEnv?.CODEX_HOME, "/tmp/codex-alt-home");
    assert.equal(status.available, true);
    assert.equal(status.version, "codex-cli 0.180.0");
    assert.deepEqual(status.modes, ["plan", "supervised", "workspace-auto", "full-auto"]);
    assert.deepEqual(status.reasoningLevels, ["low", "medium", "high", "xhigh"]);
    const descriptorIds = (status.modelDescriptors ?? []).map((descriptor) => descriptor.id);
    assert.deepEqual(descriptorIds, ["gpt-5.4", "gpt-5.3-codex", "o3", "gpt-5.2-mini"]);
    const gpt54 = status.modelDescriptors?.find((d) => d.id === "gpt-5.4");
    assert.equal(gpt54?.contextWindow, 400_000);
    assert.deepEqual(gpt54?.reasoningLevels, ["low", "medium", "high", "xhigh"]);
    assert.equal(gpt54?.supportsVision, true);
    const o3 = status.modelDescriptors?.find((d) => d.id === "o3");
    assert.equal(o3?.contextWindow, 200_000);
});

test("CodexDriver runs JSON-RPC app-server lifecycle, streams deltas, handles approval, and hides bearer token in env", async () => {
    let capturedArgs: readonly string[] = [];
    let capturedEnv: Record<string, string | undefined> | undefined;
    const receivedMethods: string[] = [];
    let approvalReply: Record<string, unknown> | undefined;

    const mcpBridge: DriverMcpInjection = {
        endpointUrl: "http://127.0.0.1:4444/mcp",
        bearerToken: "ultra-secret-bearer-token",
        serverName: "devshell",
    };

    const spawner: ProcessSpawner = (_cmd, args, options) => {
        capturedArgs = args;
        capturedEnv = options.env;

        const proc = new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method === "string") {
                    receivedMethods.push(msg.method);
                    if (msg.method === "initialize") {
                        p.sendJson({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex" } });
                    } else if (msg.method === "thread/start") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { thread: { id: "codex-thr-100" } },
                        });
                    } else if (msg.method === "turn/start") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { turn: { id: "codex-turn-1" } },
                        });
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "item/reasoning/summaryTextDelta",
                            params: { itemId: "r-1", delta: "Analyzing repo... " },
                        });
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "item/started",
                            params: {
                                item: {
                                    id: "cmd-1",
                                    type: "commandExecution",
                                    command: "git status",
                                    cwd: "/tmp/codex-repo",
                                },
                            },
                        });
                        // Server-to-client approval request
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "srv-req-1",
                            method: "item/commandExecution/requestApproval",
                            params: {
                                itemId: "cmd-1",
                                command: "git status",
                                reason: "Inspect git working tree",
                            },
                        });
                    }
                } else if (msg.id === "srv-req-1") {
                    approvalReply = msg.result as Record<string, unknown>;
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/completed",
                        params: {
                            item: {
                                id: "cmd-1",
                                type: "commandExecution",
                                status: "completed",
                                aggregatedOutput: "nothing to commit",
                                durationMs: 12,
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/agentMessage/delta",
                        params: { itemId: "msg-1", delta: "All clean." },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "thread/tokenUsage/updated",
                        params: {
                            total: {
                                inputTokens: 200,
                                outputTokens: 50,
                                cachedInputTokens: 80,
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "turn/completed",
                        params: {
                            turn: { id: "codex-turn-1", status: "completed" },
                        },
                    });
                }
            },
        });
        return proc;
    };

    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context, events, approvals } = createContext({
        thread: createThread({ executionMode: "local-hybrid" }),
        mcpBridge,
        requestApproval: async (req): Promise<ApprovalDecision> => {
            approvals.push(req);
            return "approve_session";
        },
    });

    const result = await driver.runTurn(createInstance(), context);
    assert.equal(result.status, "completed");
    assert.equal(result.externalSessionId, "codex-thr-100");
    assert.equal(result.assistantText, "All clean.");
    assert.deepEqual(result.tokenUsage, {
        inputTokens: 200,
        outputTokens: 50,
        cachedTokens: 80,
    });

    // Verify bearer token is NEVER leaked in argv, only set via env var
    assert.equal(
        capturedArgs.some((arg) => arg.includes("ultra-secret-bearer-token")),
        false,
    );
    assert.equal(capturedEnv?.[CODEX_MCP_TOKEN_ENV_VAR], "ultra-secret-bearer-token");
    // Verify global -c flags precede the app-server subcommand
    const appServerIdx = capturedArgs.indexOf("app-server");
    const firstConfigIdx = capturedArgs.indexOf("-c");
    assert.ok(appServerIdx > 0);
    assert.ok(firstConfigIdx >= 0 && firstConfigIdx < appServerIdx);
    assert.ok(capturedArgs.includes('mcp_servers.devshell.url="http://127.0.0.1:4444/mcp"'));
    assert.ok(
        capturedArgs.includes(
            `mcp_servers.devshell.bearer_token_env_var="${CODEX_MCP_TOKEN_ENV_VAR}"`,
        ),
    );

    // Verify JSON-RPC handshake order & approval mapping
    assert.deepEqual(receivedMethods, ["initialize", "initialized", "thread/start", "turn/start"]);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.toolName, "commandExecution");
    assert.deepEqual(approvalReply, { decision: "acceptForSession" });

    assert.ok(
        events.some(
            (e) => e.type === "external_session" && e.externalSessionId === "codex-thr-100",
        ),
    );
    assert.ok(events.some((e) => e.type === "thinking_delta" && e.delta === "Analyzing repo... "));
    assert.ok(events.some((e) => e.type === "tool_start" && e.callId === "cmd-1"));
    assert.ok(
        events.some(
            (e) =>
                e.type === "tool_end" && e.callId === "cmd-1" && e.output === "nothing to commit",
        ),
    );
    assert.ok(events.some((e) => e.type === "assistant_delta" && e.delta === "All clean."));
});

test("CodexDriver resumes existing thread and aborts via turn/interrupt", async () => {
    const methods: string[] = [];
    let interruptParams: Record<string, unknown> | undefined;

    const spawner: ProcessSpawner = () => {
        return new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method !== "string") return;
                methods.push(msg.method);
                if (msg.method === "initialize") {
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "thread/resume") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { thread: { id: "existing-thr-77" } },
                    });
                } else if (msg.method === "turn/start") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { turn: { id: "turn-99" } },
                    });
                } else if (msg.method === "turn/interrupt") {
                    interruptParams = msg.params as Record<string, unknown>;
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "turn/completed",
                        params: { turn: { id: "turn-99", status: "interrupted" } },
                    });
                }
            },
        });
    };

    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context } = createContext({
        thread: createThread({ externalSessionId: "existing-thr-77" }),
    });

    const runPromise = driver.runTurn(createInstance(), context);
    await new Promise((r) => setTimeout(r, 20));
    await driver.abort(context.thread.id);

    const result = await runPromise;
    assert.equal(result.status, "aborted");
    assert.ok(methods.includes("thread/resume"));
    assert.ok(methods.includes("turn/interrupt"));
    assert.deepEqual(interruptParams, {
        threadId: "existing-thr-77",
        turnId: "turn-99",
    });
});

test("CodexDriver supports codex exec --json fallback when configured via instance.args", async () => {
    let capturedArgs: readonly string[] = [];

    const spawner: ProcessSpawner = (_cmd, args) => {
        capturedArgs = args;
        const proc = new FakeProcess();
        queueMicrotask(() => {
            proc.sendJson({ type: "thread.started", thread_id: "exec-thr-1" });
            proc.sendJson({
                type: "item.completed",
                item: { id: "m-1", type: "agent_message", text: "Exec done" },
            });
            proc.sendJson({
                type: "turn.completed",
                usage: { input_tokens: 10, output_tokens: 5 },
            });
            proc.finish(0);
        });
        return proc;
    };

    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context } = createContext({
        inputText: "--malicious-flag-prompt",
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:4444/mcp",
            bearerToken: "tok",
            serverName: "devshell",
        },
    });
    const result = await driver.runTurn(createInstance({ args: ["exec"] }), context);

    assert.equal(result.status, "completed");
    assert.equal(result.externalSessionId, "exec-thr-1");
    assert.equal(result.assistantText, "Exec done");
    assert.deepEqual(result.tokenUsage, { inputTokens: 10, outputTokens: 5 });
    const execIdx = capturedArgs.indexOf("exec");
    const firstConfigIdx = capturedArgs.indexOf("-c");
    assert.ok(firstConfigIdx >= 0 && firstConfigIdx < execIdx);
    assert.equal(capturedArgs[execIdx + 1], "--json");
    assert.equal(capturedArgs[capturedArgs.length - 2], "--");
    assert.equal(capturedArgs[capturedArgs.length - 1], "--malicious-flag-prompt");
});

test("CodexDriver passes sandbox on thread/resume, rejects unknown server RPC with -32601, and re-interrupts after turn/start resolves", async () => {
    let resumeParams: Record<string, unknown> | undefined;
    let unknownRpcError: { code: number; message: string } | undefined;
    const interruptCalls: Array<Record<string, unknown>> = [];
    let resolveTurnStart: (() => void) | undefined;

    const spawner: ProcessSpawner = () => {
        return new FakeProcess({
            onMessage: (msg, p) => {
                if (msg.id === "srv-unknown" && msg.error) {
                    unknownRpcError = msg.error as { code: number; message: string };
                    return;
                }
                if (typeof msg.method !== "string") return;
                if (msg.method === "initialize") {
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "thread/resume") {
                    resumeParams = msg.params as Record<string, unknown>;
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { thread: { id: "existing-thr-77" } },
                    });
                    // Send unknown server RPC method to verify -32601 error response
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: "srv-unknown",
                        method: "server/doesNotExist",
                        params: {},
                    });
                } else if (msg.method === "turn/start") {
                    const startId = msg.id;
                    resolveTurnStart = () => {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: startId,
                            result: { turn: { id: "late-turn-1" } },
                        });
                    };
                } else if (msg.method === "turn/interrupt") {
                    const params = msg.params as Record<string, unknown>;
                    interruptCalls.push(params);
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                    if (params.turnId === "late-turn-1") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "turn/completed",
                            params: { turn: { id: "late-turn-1", status: "interrupted" } },
                        });
                    }
                }
            },
        });
    };

    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" }, abortGraceMs: 200 });
    const { context } = createContext({
        thread: createThread({ externalSessionId: "existing-thr-77" }),
    });

    const runPromise = driver.runTurn(
        createInstance({ args: ["--sandbox", "read-only"] }),
        context,
    );
    await new Promise((r) => setTimeout(r, 20));
    // Abort while turn/start is still in flight (turnId not yet known).
    const abortPromise = driver.abort(context.thread.id);
    await new Promise((r) => setTimeout(r, 15));
    // Now turn/start resolves with turnId; driver must re-send turn/interrupt with turnId.
    resolveTurnStart?.();
    await abortPromise;

    const result = await runPromise;
    assert.equal(result.status, "aborted");
    assert.equal(resumeParams?.sandbox, "read-only");
    assert.equal(unknownRpcError?.code, -32601);
    assert.ok(
        interruptCalls.some(
            (call) => call.threadId === "existing-thr-77" && call.turnId === "late-turn-1",
        ),
    );
});

test("CodexDriver does not deadlock teardown when approval promise never settles on abort", async () => {
    let observedSignal: AbortSignal | undefined;
    const spawner: ProcessSpawner = () => {
        return new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method !== "string") return;
                if (msg.method === "initialize") {
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "thread/start") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { thread: { id: "codex-thr-hang" } },
                    });
                } else if (msg.method === "turn/start") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { turn: { id: "codex-turn-hang" } },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: "srv-approve-hang",
                        method: "item/commandExecution/requestApproval",
                        params: { command: "rm -rf tmp" },
                    });
                }
            },
        });
    };

    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" }, abortGraceMs: 25 });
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

test("CodexDriver maps approvalProfile, reasoningEffort, and extraEnv before subcommand", async () => {
    const cases: Array<{
        approvalProfile?: ApprovalProfile;
        threadProfile?: ApprovalProfile;
        instanceProfile?: ApprovalProfile;
        expectedSandbox: string;
        expectedApprovalPolicy: string;
        reasoningEffort?: ReasoningEffort;
        expectedReasoningEffort?: string;
        subcommand: "app-server" | "exec";
    }> = [
        {
            approvalProfile: "plan",
            expectedSandbox: 'sandbox_mode="read-only"',
            expectedApprovalPolicy: 'approval_policy="untrusted"',
            reasoningEffort: "low",
            expectedReasoningEffort: 'model_reasoning_effort="low"',
            subcommand: "app-server",
        },
        {
            approvalProfile: "supervised",
            expectedSandbox: 'sandbox_mode="workspace-write"',
            expectedApprovalPolicy: 'approval_policy="untrusted"',
            reasoningEffort: "medium",
            expectedReasoningEffort: 'model_reasoning_effort="medium"',
            subcommand: "app-server",
        },
        {
            approvalProfile: "workspace-auto",
            expectedSandbox: 'sandbox_mode="workspace-write"',
            expectedApprovalPolicy: 'approval_policy="on-request"',
            reasoningEffort: "high",
            expectedReasoningEffort: 'model_reasoning_effort="high"',
            subcommand: "app-server",
        },
        {
            approvalProfile: "full-auto",
            expectedSandbox: 'sandbox_mode="workspace-write"',
            expectedApprovalPolicy: 'approval_policy="never"',
            reasoningEffort: "xhigh",
            expectedReasoningEffort: 'model_reasoning_effort="xhigh"',
            subcommand: "app-server",
        },
        {
            threadProfile: "plan",
            instanceProfile: "full-auto",
            expectedSandbox: 'sandbox_mode="read-only"',
            expectedApprovalPolicy: 'approval_policy="untrusted"',
            reasoningEffort: "none",
            expectedReasoningEffort: undefined,
            subcommand: "exec",
        },
    ];

    for (const tc of cases) {
        let capturedArgs: readonly string[] = [];
        let capturedEnv: Record<string, string | undefined> | undefined;

        const spawner: ProcessSpawner = (_cmd, args, options) => {
            capturedArgs = args;
            capturedEnv = options.env;
            if (tc.subcommand === "exec") {
                const proc = new FakeProcess();
                queueMicrotask(() => {
                    proc.sendJson({ type: "thread.started", thread_id: "exec-prof-1" });
                    proc.sendJson({ type: "turn.completed" });
                    proc.finish(0);
                });
                return proc;
            }
            return new FakeProcess({
                onMessage: (msg, p) => {
                    if (typeof msg.method !== "string") return;
                    if (msg.method === "initialize") {
                        p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                    } else if (msg.method === "thread/start") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { thread: { id: "thr-prof-1" } },
                        });
                    } else if (msg.method === "turn/start") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { turn: { id: "turn-prof-1" } },
                        });
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "turn/completed",
                            params: { turn: { id: "turn-prof-1", status: "completed" } },
                        });
                    }
                },
            });
        };

        const driver = new CodexDriver({
            spawner,
            baseEnv: { PATH: "/usr/bin", OPENAI_API_KEY: "ambient-stripped" },
        });
        const { context } = createContext({
            approvalProfile: tc.approvalProfile,
            reasoningEffort: tc.reasoningEffort,
            thread: createThread({ approvalProfile: tc.threadProfile }),
        });

        const result = await driver.runTurn(
            createInstance({
                defaultApprovalProfile: tc.instanceProfile,
                args: tc.subcommand === "exec" ? ["exec"] : undefined,
                extraEnv: { CODEX_CUSTOM_PROFILE: "work" },
            }),
            context,
        );
        assert.equal(result.status, "completed");
        assert.equal(capturedEnv?.OPENAI_API_KEY, undefined);
        assert.equal(capturedEnv?.CODEX_CUSTOM_PROFILE, "work");

        const subcmdIdx = capturedArgs.indexOf(tc.subcommand);
        assert.ok(subcmdIdx > 0);
        const prefixArgs = capturedArgs.slice(0, subcmdIdx);

        assert.ok(prefixArgs.includes(tc.expectedSandbox));
        assert.ok(prefixArgs.includes(tc.expectedApprovalPolicy));
        assert.equal(
            prefixArgs.some((arg) => arg.includes("danger-full-access")),
            false,
        );

        if (tc.expectedReasoningEffort) {
            assert.ok(prefixArgs.includes(tc.expectedReasoningEffort));
        } else {
            assert.equal(
                prefixArgs.some((arg) => arg.startsWith("model_reasoning_effort=")),
                false,
            );
        }
    }
});

test("CodexDriver maps approve_rule and approve_project_rule decisions to acceptForSession", async () => {
    assert.equal(mapApprovalDecisionToCodex("approve"), "accept");
    assert.equal(mapApprovalDecisionToCodex("approve_session"), "acceptForSession");
    assert.equal(mapApprovalDecisionToCodex("approve_rule"), "acceptForSession");
    assert.equal(mapApprovalDecisionToCodex("approve_project_rule"), "acceptForSession");
    assert.equal(mapApprovalDecisionToCodex("deny"), "decline");

    for (const [decision, expected] of [
        ["approve_rule", "acceptForSession"],
        ["approve_project_rule", "acceptForSession"],
        ["approve", "accept"],
        ["deny", "decline"],
    ] as const) {
        let approvalReply: Record<string, unknown> | undefined;
        const spawner: ProcessSpawner = () => {
            return new FakeProcess({
                onMessage: (msg, p) => {
                    if (typeof msg.method === "string") {
                        if (msg.method === "initialize") {
                            p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                        } else if (msg.method === "thread/start") {
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: msg.id,
                                result: { thread: { id: "thr-rule-1" } },
                            });
                        } else if (msg.method === "turn/start") {
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: msg.id,
                                result: { turn: { id: "turn-rule-1" } },
                            });
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: "srv-rule-req",
                                method: "item/commandExecution/requestApproval",
                                params: { command: "npm test" },
                            });
                        }
                    } else if (msg.id === "srv-rule-req") {
                        approvalReply = msg.result as Record<string, unknown>;
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "turn/completed",
                            params: { turn: { id: "turn-rule-1", status: "completed" } },
                        });
                    }
                },
            });
        };

        const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
        const { context } = createContext({
            requestApproval: async () => decision,
        });
        const result = await driver.runTurn(createInstance(), context);
        assert.equal(result.status, "completed");
        assert.deepEqual(approvalReply, { decision: expected });
    }
});
