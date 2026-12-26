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
    MemoryRecord,
    ReasoningEffort,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import type {
    DriverApprovalRequest,
    DriverMcpInjection,
    DriverTurnContext,
    DriverTurnEvent,
    DriverUserInputRequest,
    ManagedChildProcess,
    ProcessSpawner,
} from "@portable-devshell/harness-driver-core";

import {
    buildClaudeStrictToolsWhitelist,
    CLAUDE_DRIVER_CAPABILITIES,
    ClaudeCodeDriver,
    formatClaudeControlResponse,
    parseClaudeStreamLine,
    parseModelUsageContextWindow,
    parseUsage,
} from "../src/index.js";

class FakeProcess extends EventEmitter implements ManagedChildProcess {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly pid = 4242;
    killed = false;
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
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
        this.signalCode = signal;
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

test("ClaudeCodeDriver probe and refreshModels use real stdio control_request initialize with zero user prompts and no usage calls", async () => {
    let capturedCommand = "";
    let capturedArgs: readonly string[] = [];
    let capturedEnv: Record<string, string | undefined> | undefined;
    const receivedMessages: Record<string, unknown>[] = [];

    const spawner: ProcessSpawner = (command, args, options) => {
        capturedCommand = command;
        capturedArgs = args;
        capturedEnv = options.env;
        const proc = new FakeProcess({
            onStdinLine: (line, p) => {
                const msg = JSON.parse(line) as {
                    type?: string;
                    request_id?: string;
                    request?: { subtype?: string };
                };
                receivedMessages.push(msg as Record<string, unknown>);
                if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
                    p.pushStdoutJson({
                        type: "control_response",
                        response: {
                            subtype: "success",
                            request_id: msg.request_id,
                            response: {
                                claude_code_version: "2.1.357",
                                account: {
                                    email: "dev@example.com",
                                    subscriptionType: "pro",
                                    tokenSource: "oauth",
                                    apiProvider: "firstParty",
                                },
                                models: [
                                    {
                                        value: "default",
                                        resolvedModel: "claude-sonnet-4-6[1m]",
                                        displayName: "Default",
                                    },
                                    {
                                        value: "claude-sonnet-4-6[1m]",
                                        resolvedModel: "claude-sonnet-4-6[1m]",
                                        displayName: "Claude Sonnet 4.6 (1M)",
                                        description: "Fast 1M context model",
                                        supportedEffortLevels: [
                                            "low",
                                            "medium",
                                            "high",
                                            "xhigh",
                                            "max",
                                        ],
                                    },
                                    {
                                        value: "claude-kimi-262k",
                                        displayName: "Kimi Pro",
                                        description: "Kimi · 262K",
                                        supportedEffortLevels: ["low", "high", "xhigh"],
                                    },
                                ],
                                commands: [
                                    {
                                        name: "compact",
                                        description: "Compact context",
                                        argumentHint: "<instructions>",
                                    },
                                    {
                                        name: "mem:backup",
                                        description: "Backup memory",
                                        argumentHint: ["setup|restore"],
                                    },
                                ],
                            },
                        },
                    });
                }
            },
            onKill: (_sig, p) => p.finish(0),
        });
        return proc;
    };

    const driver = new ClaudeCodeDriver({
        spawner,
        hasManagedMcpConfig: async () => false,
        baseEnv: {
            PATH: "/usr/bin",
            ANTHROPIC_API_KEY: "ambient-secret",
            OPENAI_API_KEY: "ambient-openai",
            CLAUDECODE: "1",
            CLAUDE_CODE_SESSION_ID: "outer-sess",
        },
    });

    const health = await driver.probe(
        createInstance({
            envKeys: [],
            models: ["extra-configured-model"],
            extraEnv: {
                CLAUDE_CONFIG_DIR: "/tmp/claude-alt-profile",
            },
        }),
    );

    assert.equal(capturedCommand, "claude");
    assert.ok(capturedArgs.includes("--print"));
    assert.ok(capturedArgs.includes("--verbose"));
    assert.ok(capturedArgs.includes("--strict-mcp-config"));
    assert.equal(capturedArgs[capturedArgs.indexOf("--settings") + 1], '{"disableAllHooks":true}');
    assert.equal(capturedArgs[capturedArgs.indexOf("--mcp-config") + 1], '{"mcpServers":{}}');
    assert.equal(capturedEnv?.ANTHROPIC_API_KEY, undefined);
    assert.equal(capturedEnv?.OPENAI_API_KEY, undefined);
    assert.equal(capturedEnv?.CLAUDECODE, undefined);
    assert.equal(capturedEnv?.CLAUDE_CODE_SESSION_ID, undefined);
    assert.equal(capturedEnv?.CLAUDE_CONFIG_DIR, "/tmp/claude-alt-profile");
    assert.equal(capturedEnv?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
    assert.equal(capturedEnv?.CLAUDE_CODE_AUTO_CONNECT_IDE, "0");
    assert.equal(capturedEnv?.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL, "1");

    // Zero user prompt and zero get_usage sent during probe!
    assert.equal(receivedMessages.length, 1);
    assert.equal(receivedMessages[0]?.type, "control_request");
    assert.equal(
        (receivedMessages[0]?.request as { subtype?: string } | undefined)?.subtype,
        "initialize",
    );

    assert.equal(health.available, true);
    assert.equal(health.installed, true);
    assert.equal(health.status, "ready");
    assert.equal(health.version, "2.1.357");
    assert.deepEqual(health.auth, {
        status: "authenticated",
        label: "Claude Pro Subscription",
        email: "dev@example.com",
    });
    assert.deepEqual(health.reasoningLevels, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(
        (health.modelDescriptors ?? []).map((m) => m.id),
        ["claude-sonnet-4-6[1m]", "claude-kimi-262k", "extra-configured-model"],
    );
    assert.equal(health.modelDescriptors?.[0]?.isDefault, true);
    assert.equal(health.modelDescriptors?.[0]?.contextWindow, 1_000_000);
    assert.equal(health.modelDescriptors?.[1]?.contextWindow, 262_144);
    assert.deepEqual(health.commands, [
        {
            name: "compact",
            description: "Compact context",
            source: "provider",
            argumentHint: "<instructions>",
        },
        {
            name: "mem:backup",
            description: "Backup memory",
            source: "provider",
            argumentHint: "setup|restore",
        },
    ]);

    // refreshModels also uses initialize probe
    const refreshed = await driver.refreshModels(createInstance({ models: [] }));
    assert.deepEqual(
        refreshed.map((m) => m.id),
        ["claude-sonnet-4-6[1m]", "claude-kimi-262k"],
    );

    // Managed MCP config omits --strict-mcp-config
    const managedDriver = new ClaudeCodeDriver({
        spawner,
        hasManagedMcpConfig: async () => true,
        baseEnv: { PATH: "/usr/bin" },
    });
    await managedDriver.probe(createInstance());
    assert.equal(capturedArgs.includes("--strict-mcp-config"), false);
});

test("ClaudeCodeDriver probe detects unauthenticated state when tokenSource is none without API key", async () => {
    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onStdinLine: (line, p) => {
                const msg = JSON.parse(line) as { request_id?: string };
                p.pushStdoutJson({
                    type: "control_response",
                    response: {
                        subtype: "success",
                        request_id: msg.request_id,
                        response: {
                            claude_code_version: "2.1.357",
                            account: {
                                tokenSource: "none",
                                apiKeySource: "none",
                                apiProvider: "firstParty",
                            },
                            models: [],
                            commands: [],
                        },
                    },
                });
            },
            onKill: (_sig, p) => p.finish(0),
        });

    const driver = new ClaudeCodeDriver({
        spawner,
        hasManagedMcpConfig: async () => false,
        baseEnv: { PATH: "/usr/bin" },
    });

    const health = await driver.probe(createInstance());
    assert.equal(health.available, false);
    assert.equal(health.installed, true);
    assert.equal(health.status, "error");
    assert.equal(health.auth?.status, "unauthenticated");
    assert.match(health.detail ?? "", /not signed in/i);
});

test("ClaudeCodeDriver probeUsage uses get_usage, parses windows, short-circuits custom endpoint, and preserves 429 rate-limit errors", async () => {
    let spawnCount = 0;
    let mode: "success" | "rate_limit_429" | "unsupported_error" = "success";

    const spawner: ProcessSpawner = () => {
        spawnCount += 1;
        return new FakeProcess({
            onStdinLine: (line, p) => {
                const msg = JSON.parse(line) as {
                    request_id?: string;
                    request?: { subtype?: string };
                };
                if (msg.request?.subtype === "initialize") {
                    p.pushStdoutJson({
                        type: "control_response",
                        response: {
                            subtype: "success",
                            request_id: msg.request_id,
                            response: {
                                account: { email: "quota@example.com", tokenSource: "oauth" },
                                models: [],
                                commands: [],
                            },
                        },
                    });
                } else if (msg.request?.subtype === "get_usage") {
                    if (mode === "rate_limit_429") {
                        p.pushStdoutJson({
                            type: "control_response",
                            response: {
                                subtype: "error",
                                request_id: msg.request_id,
                                error: "HTTP 429 Too Many Requests: rate limit exceeded",
                            },
                        });
                    } else if (mode === "unsupported_error") {
                        p.pushStdoutJson({
                            type: "control_response",
                            response: {
                                subtype: "error",
                                request_id: msg.request_id,
                                error: "Unsupported control request subtype: get_usage",
                            },
                        });
                    } else {
                        p.pushStdoutJson({
                            type: "control_response",
                            response: {
                                subtype: "success",
                                request_id: msg.request_id,
                                response: {
                                    rate_limits_available: true,
                                    rate_limits: {
                                        five_hour: {
                                            utilization: 42.5,
                                            resets_at: "2026-12-25T21:00:00Z",
                                        },
                                        seven_day: {
                                            utilization: 18,
                                            resets_at: "2026-12-30T00:00:00Z",
                                        },
                                    },
                                },
                            },
                        });
                    }
                }
            },
            onKill: (_sig, p) => p.finish(0),
        });
    };

    const driver = new ClaudeCodeDriver({
        spawner,
        hasManagedMcpConfig: async () => false,
        baseEnv: { PATH: "/usr/bin" },
    });

    // 1) Custom endpoint short-circuits without spawning
    const customUsage = await driver.probeUsage(
        createInstance({ extraEnv: { ANTHROPIC_BASE_URL: "http://127.0.0.1:15721" } }),
    );
    assert.equal(spawnCount, 0);
    assert.equal(customUsage.unsupported, true);

    // 2) Active get_usage success
    const okUsage = await driver.probeUsage(createInstance());
    assert.equal(spawnCount, 1);
    assert.equal(okUsage.unsupported, undefined);
    assert.equal(okUsage.accountEmail, "quota@example.com");
    assert.equal(okUsage.windows.length, 2);
    assert.equal(okUsage.windows[0]?.usedPercent, 42.5);
    assert.equal(okUsage.windows[0]?.remainingPercent, 57.5);
    assert.equal(okUsage.windows[1]?.usedPercent, 18);

    // 3) 429 rate-limit error is NOT masked as unsupported
    mode = "rate_limit_429";
    const rlUsage = await driver.probeUsage(createInstance());
    assert.equal(rlUsage.unsupported, undefined);
    assert.match(rlUsage.message ?? "", /429/);

    // 4) Unsupported error returns unsupported: true
    mode = "unsupported_error";
    const unsupUsage = await driver.probeUsage(createInstance());
    assert.equal(unsupUsage.unsupported, true);
});

test("ClaudeCodeDriver uses selective --tools whitelist in devshell-strict, respects managed-mcp.json, passes --append-system-prompt, x-harness-tool-exposure, and cleans up temp MCP dir", async () => {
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
    let observedManagedArgs: readonly string[] = [];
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
        return new FakeProcess({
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
    };

    const memories: readonly MemoryRecord[] = [
        {
            id: "mem-1",
            scope: "project",
            key: "style.indent",
            title: "Indentation",
            content: "Always use 4-space indentation",
            tags: [],
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
        },
    ];

    const strictCtx = createContext({
        thread: createThread({
            executionMode: "devshell-strict",
            externalSessionId: "prev-sess-99",
        }),
        projectInstructions: "Follow strict TypeScript rules.",
        memorySnippets: memories,
        mcpBridge,
    });
    const strictDriver = new ClaudeCodeDriver({
        spawner: (cmd, args, opts) => {
            observedStrictArgs = args;
            return spawner(cmd, args, opts);
        },
        hasManagedMcpConfig: async () => false,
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

    // Uses selective --tools whitelist instead of --disallowedTools!
    assert.equal(observedStrictArgs.includes("--disallowedTools"), false);
    assert.equal(
        observedStrictArgs[observedStrictArgs.indexOf("--tools") + 1],
        "AskUserQuestion,TodoWrite,Skill,ToolSearch,WebSearch,WebFetch",
    );
    assert.ok(observedStrictArgs.includes("--strict-mcp-config"));
    assert.equal(observedStrictArgs[observedStrictArgs.indexOf("--resume") + 1], "prev-sess-99");
    assert.equal(
        observedStrictArgs[observedStrictArgs.indexOf("--model") + 1],
        "claude-sonnet-4-5",
    );

    const appendPromptIdx = observedStrictArgs.indexOf("--append-system-prompt");
    assert.ok(appendPromptIdx !== -1);
    const appendPrompt = observedStrictArgs[appendPromptIdx + 1] ?? "";
    assert.match(appendPrompt, /Follow strict TypeScript rules\./);
    assert.match(appendPrompt, /Always use 4-space indentation/);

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
                    "x-harness-tool-exposure": "deferred",
                    Authorization: "Bearer scoped-secret-token",
                },
            },
        },
    });
    await assert.rejects(access(observedMcpConfigPath));

    // When managed-mcp.json exists, omit --strict-mcp-config even in devshell-strict
    const managedStrictDriver = new ClaudeCodeDriver({
        spawner: (cmd, args, opts) => {
            observedManagedArgs = args;
            return spawner(cmd, args, opts);
        },
        hasManagedMcpConfig: async () => true,
        baseEnv: { PATH: "/usr/bin" },
    });
    await managedStrictDriver.runTurn(createInstance(), strictCtx.context);
    assert.equal(observedManagedArgs.includes("--strict-mcp-config"), false);
    assert.equal(
        observedManagedArgs[observedManagedArgs.indexOf("--tools") + 1],
        "AskUserQuestion,TodoWrite,Skill,ToolSearch,WebSearch,WebFetch",
    );

    // local-hybrid omits --tools and --mcp-config
    const hybridCtx = createContext({
        thread: createThread({ executionMode: "local-hybrid" }),
    });
    const hybridDriver = new ClaudeCodeDriver({
        spawner: (cmd, args, opts) => {
            observedHybridArgs = args;
            return spawner(cmd, args, opts);
        },
        hasManagedMcpConfig: async () => false,
        baseEnv: { PATH: "/usr/bin" },
    });
    const hybridResult = await hybridDriver.runTurn(createInstance(), hybridCtx.context);
    assert.equal(hybridResult.status, "completed");
    assert.equal(observedHybridArgs.includes("--tools"), false);
    assert.equal(observedHybridArgs.includes("--mcp-config"), false);
});

test("ClaudeCodeDriver handles steer across multiple result frames, multi-step text separation, approvals, and total inputTokens", async () => {
    const receivedStdin: Record<string, unknown>[] = [];
    let stdinEndedBeforeSecondResult = false;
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
                        model: "claude-sonnet-4-6",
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
                            delta: { type: "text_delta", text: "Step one." },
                        },
                    });
                    p.pushStdoutJson({
                        type: "assistant",
                        message: {
                            content: [
                                { type: "text", text: "Step one." },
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
                    // First result arrives while steered message is pending — stdin must remain open!
                    p.pushStdoutJson({
                        type: "result",
                        subtype: "success",
                        session_id: "claude-sess-42",
                        usage: { input_tokens: 10, output_tokens: 5 },
                    });
                    queueMicrotask(() => {
                        stdinEndedBeforeSecondResult = p.stdin.writableEnded;
                        p.pushStdoutJson({
                            type: "stream_event",
                            event: {
                                type: "content_block_delta",
                                index: 0,
                                delta: { type: "text_delta", text: "Step two." },
                            },
                        });
                        p.pushStdoutJson({
                            type: "assistant",
                            message: { content: [{ type: "text", text: "Step two." }] },
                        });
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
                    });
                }
            },
        });
        activeProc = proc;
        return proc;
    };

    const driver = new ClaudeCodeDriver({
        spawner,
        hasManagedMcpConfig: async () => false,
        baseEnv: { PATH: "/usr/bin" },
    });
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

    await new Promise((r) => setTimeout(r, 20));
    const steered = await driver.steer(context.thread.id, "Also check tests");
    assert.equal(steered, true);

    const result = await turnPromise;
    assert.ok(activeProc);
    assert.equal(stdinEndedBeforeSecondResult, false);
    assert.equal(result.status, "completed");
    assert.equal(result.externalSessionId, "claude-sess-42");
    assert.equal(result.assistantText, "Step one.\n\nStep two.");
    // inputTokens = 120 + 30 = 150!
    assert.deepEqual(result.tokenUsage, {
        inputTokens: 150,
        outputTokens: 45,
        cachedTokens: 30,
    });
    assert.equal(approvals.length, 1);
    assert.ok(
        events.some(
            (e) => e.type === "tool_start" && e.callId === "tool-1" && e.source === "bridge",
        ),
    );
});

test("ClaudeCodeDriver abort sends control_request interrupt first before falling back to signals", async () => {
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
        hasManagedMcpConfig: async () => false,
        baseEnv: { PATH: "/usr/bin" },
        abortGraceMs: 20,
    });
    const { context } = createContext();

    const turnPromise = driver.runTurn(createInstance(), context);
    await new Promise((r) => setTimeout(r, 10));
    await driver.abort(context.thread.id);

    const result = await turnPromise;
    assert.equal(result.status, "aborted");
    const interruptLine = procRef?.stdinLines
        .map((line) => JSON.parse(line) as { type?: string; request?: { subtype?: string } })
        .find((msg) => msg.type === "control_request" && msg.request?.subtype === "interrupt");
    assert.ok(interruptLine, "Expected control_request interrupt on stdin");
    assert.deepEqual(procRef?.signals, ["SIGINT", "SIGTERM"]);
});

test("ClaudeCodeDriver maps approvalProfile, executionMode, and reasoningEffort without passing invalid --permission-mode default or downgrading xhigh", async () => {
    const cases: Array<{
        approvalProfile?: ApprovalProfile;
        threadProfile?: ApprovalProfile;
        instanceProfile?: ApprovalProfile;
        executionMode: ExecutionMode;
        expectedPermissionMode?: string;
        expectAllowDangerous?: boolean;
        reasoningEffort?: ReasoningEffort;
        expectedEffort?: string;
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
            expectedPermissionMode: undefined,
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
            expectAllowDangerous: true,
            reasoningEffort: "xhigh",
            expectedEffort: "xhigh",
        },
        {
            approvalProfile: "full-auto",
            executionMode: "local-hybrid",
            expectedPermissionMode: "bypassPermissions",
            expectAllowDangerous: true,
            reasoningEffort: "max",
            expectedEffort: "max",
        },
        {
            approvalProfile: "full-auto",
            executionMode: "devshell-strict",
            expectedPermissionMode: "acceptEdits",
            expectAllowDangerous: false,
            reasoningEffort: "none",
            expectedEffort: undefined,
        },
    ];

    for (const tc of cases) {
        let observedArgs: readonly string[] = [];

        const spawner: ProcessSpawner = (_cmd, args) => {
            observedArgs = args;
            return new FakeProcess({
                onStdinLine: (_line, p) => {
                    p.pushStdoutJson({ type: "result", subtype: "success", result: "ok" });
                    p.finish(0);
                },
            });
        };

        const driver = new ClaudeCodeDriver({
            spawner,
            hasManagedMcpConfig: async () => false,
            baseEnv: { PATH: "/usr/bin" },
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
            createInstance({ defaultApprovalProfile: tc.instanceProfile }),
            context,
        );
        assert.equal(result.status, "completed");

        const modeIdx = observedArgs.indexOf("--permission-mode");
        if (tc.expectedPermissionMode) {
            assert.ok(modeIdx !== -1);
            assert.equal(observedArgs[modeIdx + 1], tc.expectedPermissionMode);
        } else {
            assert.equal(modeIdx, -1, "supervised must omit --permission-mode");
        }

        assert.equal(
            observedArgs.includes("--allow-dangerously-skip-permissions"),
            tc.expectAllowDangerous === true,
        );

        const effortIdx = observedArgs.indexOf("--effort");
        if (tc.expectedEffort) {
            assert.ok(effortIdx !== -1);
            assert.equal(observedArgs[effortIdx + 1], tc.expectedEffort);
        } else {
            assert.equal(effortIdx, -1);
        }
    }
});

test("StreamJson parseUsage sums cached tokens into inputTokens, keeps cachedTokens strictly cache_read_input_tokens, and parses message_start/message_delta stream usage", () => {
    assert.deepEqual(
        parseUsage({
            input_tokens: 1200,
            output_tokens: 340,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 250,
        }),
        {
            inputTokens: 1950,
            outputTokens: 340,
            cachedTokens: 500,
        },
    );

    assert.deepEqual(
        parseUsage({
            input_tokens: 1000,
            output_tokens: 20,
            cache_creation_input_tokens: 400,
        }),
        {
            inputTokens: 1400,
            outputTokens: 20,
        },
    );

    const startEvt = parseClaudeStreamLine(
        JSON.stringify({
            type: "stream_event",
            event: {
                type: "message_start",
                message: {
                    id: "msg-1",
                    role: "assistant",
                    usage: {
                        input_tokens: 100,
                        cache_read_input_tokens: 800,
                        cache_creation_input_tokens: 200,
                        output_tokens: 1,
                    },
                },
            },
        }),
    );
    assert.deepEqual(startEvt, {
        kind: "stream_usage",
        phase: "message_start",
        usage: {
            inputTokens: 1100,
            outputTokens: 1,
            cachedTokens: 800,
        },
        hasInputTokens: true,
    });

    const deltaEvt = parseClaudeStreamLine(
        JSON.stringify({
            type: "stream_event",
            event: {
                type: "message_delta",
                delta: { stop_reason: "end_turn" },
                usage: {
                    output_tokens: 95,
                },
            },
        }),
    );
    assert.deepEqual(deltaEvt, {
        kind: "stream_usage",
        phase: "message_delta",
        usage: {
            inputTokens: 0,
            outputTokens: 95,
        },
        hasInputTokens: false,
    });

    const modelUsage = {
        "claude-haiku-4-5": { contextWindow: 200_000 },
        "claude-opus-4-6": { contextWindow: 1_000_000 },
    };
    assert.equal(parseModelUsageContextWindow(modelUsage, "claude-opus-4-6"), 1_000_000);
    assert.equal(parseModelUsageContextWindow(modelUsage, "claude-opus-4-6[1m]"), 1_000_000);
    assert.equal(parseModelUsageContextWindow(modelUsage), 200_000);
});

test("ClaudeCodeDriver formats control_response cleanly and handles attachments + rate_limit_event", async () => {
    const allowSession = JSON.parse(
        formatClaudeControlResponse("req-1", "approve_session", "non-object", [
            { type: "addRules", rules: [{ toolName: "Bash" }] },
        ]),
    ) as {
        response: {
            response: {
                behavior: string;
                updatedInput: Record<string, unknown>;
                updatedPermissions?: unknown[];
            };
        };
    };
    assert.equal(allowSession.response.response.behavior, "allow");
    assert.deepEqual(allowSession.response.response.updatedInput, {});
    assert.equal(allowSession.response.response.updatedPermissions?.length, 1);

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
                            type: "system",
                            subtype: "init",
                            session_id: "sess-rl-1",
                            model: "claude-sonnet-4-6",
                        });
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
                                "claude-haiku-4-5": { contextWindow: 200_000 },
                                "claude-sonnet-4-6": { contextWindow: 1_000_000 },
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
                name: "diagram.png",
                mimeType: "image/png",
                size: pngBytes.length,
                path: pngPath,
            },
        ];

        const driver = new ClaudeCodeDriver({
            spawner,
            hasManagedMcpConfig: async () => false,
            baseEnv: { PATH: "/usr/bin" },
        });
        const { context, events } = createContext({
            inputText: "Inspect attached files",
            attachments,
        });

        const result = await driver.runTurn(createInstance(), context);
        assert.equal(result.status, "completed");
        assert.deepEqual(result.tokenUsage, {
            inputTokens: 1950,
            outputTokens: 340,
            cachedTokens: 500,
        });

        const metaEvent = events.find(
            (e): e is Extract<DriverTurnEvent, { type: "driver_metadata_discovered" }> =>
                e.type === "driver_metadata_discovered",
        );
        assert.equal(metaEvent?.contextWindow, 1_000_000);

        const rateLimitEvent = events.find(
            (e): e is Extract<DriverTurnEvent, { type: "rate_limit_update" }> =>
                e.type === "rate_limit_update",
        );
        assert.equal(rateLimitEvent?.limits.windows[0]?.usedPercent, 35);
    } finally {
        await rm(imgDir, { recursive: true, force: true });
    }
});

test("ClaudeCodeDriver supports strictKeepWebSearch toggle, custom exposureMode, devshell-disabled, attachedEnvironments, and native Agent/Task subagent tracking", async () => {
    assert.equal(
        buildClaudeStrictToolsWhitelist(true),
        "AskUserQuestion,TodoWrite,Skill,ToolSearch,WebSearch,WebFetch",
    );
    assert.equal(
        buildClaudeStrictToolsWhitelist(false),
        "AskUserQuestion,TodoWrite,Skill,ToolSearch",
    );

    let observedArgs: readonly string[] = [];
    let observedMcpJson = "";

    const spawner: ProcessSpawner = (_cmd, args) => {
        observedArgs = args;
        const mcpIdx = args.indexOf("--mcp-config");
        const mcpPath = mcpIdx !== -1 ? (args[mcpIdx + 1] ?? "") : "";
        return new FakeProcess({
            onStdinLine: (_line, p) => {
                void (async () => {
                    observedMcpJson = mcpPath ? await readFile(mcpPath, "utf8") : "";
                    p.pushStdoutJson({
                        type: "assistant",
                        message: {
                            content: [
                                {
                                    type: "tool_use",
                                    id: "subagent-1",
                                    name: "Agent",
                                    input: {
                                        subagent_type: "Explore",
                                        description: "Inspect MCP bridge headers",
                                        prompt: "Check how headers are built",
                                    },
                                },
                                {
                                    type: "tool_use",
                                    id: "subagent-2",
                                    name: "Task",
                                    input: {
                                        subagent_type: "general-purpose",
                                        prompt: "Verify test fixtures across driver packages",
                                    },
                                },
                            ],
                        },
                    });
                    p.pushStdoutJson({
                        type: "user",
                        message: {
                            content: [
                                {
                                    type: "tool_result",
                                    tool_use_id: "subagent-1",
                                    content: "Headers verified",
                                    is_error: false,
                                },
                                {
                                    type: "tool_result",
                                    tool_use_id: "subagent-2",
                                    content: "Fixtures verified",
                                    is_error: false,
                                },
                            ],
                        },
                    });
                    p.pushStdoutJson({
                        type: "result",
                        subtype: "success",
                        result: "All done",
                    });
                    p.finish(0);
                })();
            },
        });
    };

    const driver = new ClaudeCodeDriver({
        spawner,
        hasManagedMcpConfig: async () => false,
        baseEnv: { PATH: "/usr/bin" },
    });

    // 1) devshell-strict with strictKeepWebSearch: false, eager exposureMode, remote attachedEnvironments
    const strictNoWebCtx = createContext({
        strictKeepWebSearch: false,
        thread: createThread({
            executionMode: "devshell-strict",
            target: { instance: "local", path: "/tmp/workspace" },
        }),
        attachedEnvironments: [
            { instance: "local", workspace: "/tmp/workspace" },
            { instance: "build-vm", workspace: "/srv/build", label: "Builder" },
        ],
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:5000/mcp",
            bearerToken: "tok-eager",
            serverName: "devshell",
            exposureMode: "eager",
        },
    });
    const res1 = await driver.runTurn(createInstance(), strictNoWebCtx.context);
    assert.equal(res1.status, "completed");
    assert.equal(
        observedArgs[observedArgs.indexOf("--tools") + 1],
        "AskUserQuestion,TodoWrite,Skill,ToolSearch",
    );
    const parsedMcp1 = JSON.parse(observedMcpJson) as {
        mcpServers: { devshell: { headers: Record<string, string> } };
    };
    assert.equal(parsedMcp1.mcpServers.devshell.headers["x-harness-tool-exposure"], "eager");
    const appendIdx = observedArgs.indexOf("--append-system-prompt");
    assert.ok(appendIdx !== -1);
    const appendPrompt = observedArgs[appendIdx + 1] ?? "";
    assert.match(appendPrompt, /<devshell_context>/);
    assert.match(appendPrompt, /mcp__devshell-harness__ds_file_read/);
    assert.match(appendPrompt, /ToolSearch/);
    assert.match(appendPrompt, /## Attached Environments/);
    assert.match(appendPrompt, /- `build-vm` \(Builder\): workspace=\/srv\/build/);

    // Native Agent and Task tool_use blocks carry clear subagent_type and description metadata
    const agentStart = strictNoWebCtx.events.find(
        (e): e is Extract<DriverTurnEvent, { type: "tool_start" }> =>
            e.type === "tool_start" && e.callId === "subagent-1",
    );
    assert.ok(agentStart);
    assert.equal(agentStart.toolName, "Agent (Explore)");
    assert.equal(agentStart.source, "builtin");
    assert.equal((agentStart.input as Record<string, unknown>).subagent_type, "Explore");
    assert.equal(
        (agentStart.input as Record<string, unknown>).description,
        "Inspect MCP bridge headers",
    );
    assert.equal(
        (agentStart.input as Record<string, unknown>).summary,
        "[Explore] Inspect MCP bridge headers",
    );

    const taskStart = strictNoWebCtx.events.find(
        (e): e is Extract<DriverTurnEvent, { type: "tool_start" }> =>
            e.type === "tool_start" && e.callId === "subagent-2",
    );
    assert.ok(taskStart);
    assert.equal(taskStart.toolName, "Task (general-purpose)");
    assert.equal(
        (taskStart.input as Record<string, unknown>).description,
        "Verify test fixtures across driver packages",
    );

    // 2) devshell-disabled cleanly omits --mcp-config, --tools, --strict-mcp-config, and DevShell context text
    const disabledCtx = createContext({
        thread: createThread({ executionMode: "devshell-disabled" }),
        projectInstructions: "Only keep plain project rules.",
        attachedEnvironments: [{ instance: "build-vm", workspace: "/srv/build" }],
        enableProgrammaticToolCalling: true,
        mcpBridge: undefined,
    });
    const res2 = await driver.runTurn(createInstance(), disabledCtx.context);
    assert.equal(res2.status, "completed");
    assert.equal(observedArgs.includes("--mcp-config"), false);
    assert.equal(observedArgs.includes("--tools"), false);
    assert.equal(observedArgs.includes("--strict-mcp-config"), false);
    const disabledAppendIdx = observedArgs.indexOf("--append-system-prompt");
    assert.ok(disabledAppendIdx !== -1);
    const disabledPrompt = observedArgs[disabledAppendIdx + 1] ?? "";
    assert.match(disabledPrompt, /Only keep plain project rules\./);
    assert.equal(disabledPrompt.includes("<devshell_context>"), false);
    assert.equal(disabledPrompt.includes("mcp__devshell-harness__"), false);
    assert.equal(disabledPrompt.includes("build-vm"), false);
});

test("ClaudeCodeDriver devshell-strict + full-auto auto-allows devshell-harness MCP and strict helpers without prompting while denying native Bash/Write", async () => {
    const controlResponses: Array<{
        requestId: string;
        behavior: string;
        message?: string;
        updatedInput?: Record<string, unknown>;
    }> = [];

    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onStdinLine: (line, p) => {
                const msg = JSON.parse(line) as {
                    type?: string;
                    response?: {
                        request_id?: string;
                        response?: {
                            behavior?: string;
                            message?: string;
                            updatedInput?: Record<string, unknown>;
                        };
                    };
                };
                if (msg.type === "user") {
                    const requests = [
                        {
                            request_id: "req-mcp-1",
                            tool_name: "mcp__devshell-harness__ds_bash_run",
                            input: { command: "ls" },
                        },
                        {
                            request_id: "req-skill-1",
                            tool_name: "Skill",
                            input: { skill: "review" },
                        },
                        {
                            request_id: "req-toolsearch-1",
                            tool_name: "ToolSearch",
                            input: { query: "select:mcp__devshell-harness__ds_file_read" },
                        },
                        {
                            request_id: "req-bash-1",
                            tool_name: "Bash",
                            input: { command: "whoami" },
                        },
                        {
                            request_id: "req-write-1",
                            tool_name: "Write",
                            input: { file_path: "/tmp/a.txt", content: "hi" },
                        },
                    ];
                    for (const req of requests) {
                        p.pushStdoutJson({
                            type: "control_request",
                            request_id: req.request_id,
                            request: {
                                subtype: "can_use_tool",
                                tool_name: req.tool_name,
                                input: req.input,
                            },
                        });
                    }
                } else if (msg.type === "control_response" && msg.response?.request_id) {
                    controlResponses.push({
                        requestId: msg.response.request_id,
                        behavior: msg.response.response?.behavior ?? "",
                        message: msg.response.response?.message,
                        updatedInput: msg.response.response?.updatedInput,
                    });
                    if (controlResponses.length === 5) {
                        p.pushStdoutJson({
                            type: "result",
                            subtype: "success",
                            session_id: "sess-strict-auto",
                            result: "All checks handled",
                        });
                        p.finish(0);
                    }
                }
            },
        });

    const driver = new ClaudeCodeDriver({
        spawner,
        hasManagedMcpConfig: async () => false,
        baseEnv: { PATH: "/usr/bin" },
    });

    const { context, approvals } = createContext({
        approvalProfile: "full-auto",
        thread: createThread({
            executionMode: "devshell-strict",
            approvalProfile: "full-auto",
        }),
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:4312/mcp",
            bearerToken: "tok",
            serverName: "devshell-harness",
            exposureMode: "eager",
        },
    });

    const result = await driver.runTurn(createInstance(), context);
    assert.equal(result.status, "completed");
    assert.equal(approvals.length, 0, "Should never trigger Harness approval spam");

    const byId = new Map(controlResponses.map((r) => [r.requestId, r]));
    assert.equal(byId.get("req-mcp-1")?.behavior, "allow");
    assert.deepEqual(byId.get("req-mcp-1")?.updatedInput, { command: "ls" });
    assert.equal(byId.get("req-skill-1")?.behavior, "allow");
    assert.equal(byId.get("req-toolsearch-1")?.behavior, "allow");

    assert.equal(byId.get("req-bash-1")?.behavior, "deny");
    assert.match(byId.get("req-bash-1")?.message ?? "", /mcp__devshell-harness__ds_\*/);
    assert.equal(byId.get("req-write-1")?.behavior, "deny");
    assert.match(byId.get("req-write-1")?.message ?? "", /Full DevShell mode/);
});

test("ClaudeCodeDriver routes AskUserQuestion through requestUserInput and denies when cancelled or unavailable", async () => {
    const receivedInputs: DriverUserInputRequest[] = [];
    const controlResponses: Array<{
        requestId: string;
        behavior: string;
        message?: string;
        updatedInput?: Record<string, unknown>;
    }> = [];

    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onStdinLine: (line, p) => {
                const msg = JSON.parse(line) as {
                    type?: string;
                    response?: {
                        request_id?: string;
                        response?: {
                            behavior?: string;
                            message?: string;
                            updatedInput?: Record<string, unknown>;
                        };
                    };
                };
                if (msg.type === "user") {
                    p.pushStdoutJson({
                        type: "control_request",
                        request_id: "req-ask-1",
                        request: {
                            subtype: "can_use_tool",
                            tool_name: "AskUserQuestion",
                            input: {
                                questions: [
                                    {
                                        question: "Which database should we use?",
                                        header: "Database",
                                        multiSelect: false,
                                        options: [
                                            { label: "PostgreSQL", description: "Relational SQL" },
                                            { label: "SQLite", description: "Embedded DB" },
                                        ],
                                    },
                                    {
                                        question: "Enable caching?",
                                        header: "Cache",
                                        multiSelect: true,
                                        options: [
                                            { label: "Redis", description: "In-memory store" },
                                            { label: "Memory", description: "Process LRU" },
                                        ],
                                    },
                                ],
                            },
                        },
                    });
                } else if (msg.type === "control_response" && msg.response?.request_id) {
                    controlResponses.push({
                        requestId: msg.response.request_id,
                        behavior: msg.response.response?.behavior ?? "",
                        message: msg.response.response?.message,
                        updatedInput: msg.response.response?.updatedInput,
                    });
                    p.pushStdoutJson({
                        type: "result",
                        subtype: "success",
                        result: "Done",
                    });
                    p.finish(0);
                }
            },
        });

    const driver = new ClaudeCodeDriver({
        spawner,
        hasManagedMcpConfig: async () => false,
        baseEnv: { PATH: "/usr/bin" },
    });

    // 1) Answered interactively
    const answeredCtx = createContext({
        requestUserInput: async (req) => {
            receivedInputs.push(req);
            if (req.header === "Database") {
                return { cancelled: false, selectedOptionIds: ["PostgreSQL"] };
            }
            return { cancelled: false, selectedOptionIds: ["Redis", "Memory"] };
        },
    });
    const res1 = await driver.runTurn(createInstance(), answeredCtx.context);
    assert.equal(res1.status, "completed");
    assert.equal(answeredCtx.approvals.length, 0);
    assert.equal(receivedInputs.length, 2);
    assert.equal(receivedInputs[0]?.source, "driver");
    assert.equal(receivedInputs[0]?.allowFreeText, true);
    assert.equal(receivedInputs[0]?.options?.[0]?.label, "PostgreSQL");
    assert.equal(controlResponses[0]?.behavior, "allow");
    assert.deepEqual(controlResponses[0]?.updatedInput?.answers, {
        "Which database should we use?": "PostgreSQL",
        "Enable caching?": "Redis, Memory",
    });

    // 2) Cancelled by user
    controlResponses.length = 0;
    const cancelledCtx = createContext({
        thread: createThread({ id: "thread-ask-cancel" }),
        requestUserInput: async () => ({ cancelled: true }),
    });
    const res2 = await driver.runTurn(createInstance(), cancelledCtx.context);
    assert.equal(res2.status, "completed");
    assert.equal(controlResponses[0]?.behavior, "deny");
    assert.equal(controlResponses[0]?.message, "User cancelled interactive question.");

    // 3) requestUserInput unavailable
    controlResponses.length = 0;
    const missingCtx = createContext({
        thread: createThread({ id: "thread-ask-missing" }),
        requestUserInput: undefined,
    });
    const res3 = await driver.runTurn(createInstance(), missingCtx.context);
    assert.equal(res3.status, "completed");
    assert.equal(controlResponses[0]?.behavior, "deny");
    assert.equal(controlResponses[0]?.message, "User cancelled interactive question.");
});

test("ClaudeCodeDriver reuses a warm persistent claude process across consecutive turns and cleans up temp MCP dir on dispose", async () => {
    let spawnCount = 0;
    let mcpConfigPath = "";
    let procRef: FakeProcess | undefined;
    let turnCounter = 0;

    const spawner: ProcessSpawner = (_cmd, args) => {
        spawnCount += 1;
        const mcpIdx = args.indexOf("--mcp-config");
        if (mcpIdx !== -1) {
            mcpConfigPath = args[mcpIdx + 1] ?? "";
        }
        const proc = new FakeProcess({
            onStdinLine: (line, p) => {
                const msg = JSON.parse(line) as { type?: string };
                if (msg.type === "user") {
                    turnCounter += 1;
                    if (turnCounter === 1) {
                        p.pushStdoutJson({
                            type: "system",
                            subtype: "init",
                            session_id: "warm-sess-1",
                            model: "claude-sonnet-4-6",
                        });
                    }
                    p.pushStdoutJson({
                        type: "stream_event",
                        event: {
                            type: "message_start",
                            message: {
                                usage: {
                                    input_tokens: 100 * turnCounter,
                                    cache_read_input_tokens: 500 * turnCounter,
                                    cache_creation_input_tokens: 50,
                                    output_tokens: 1,
                                },
                            },
                        },
                    });
                    p.pushStdoutJson({
                        type: "stream_event",
                        event: {
                            type: "content_block_delta",
                            index: 0,
                            delta: { type: "text_delta", text: `Reply ${turnCounter}` },
                        },
                    });
                    p.pushStdoutJson({
                        type: "stream_event",
                        event: {
                            type: "message_delta",
                            usage: { output_tokens: 20 * turnCounter },
                        },
                    });
                    p.pushStdoutJson({
                        type: "result",
                        subtype: "success",
                        session_id: "warm-sess-1",
                        result: `Reply ${turnCounter}`,
                        usage: {
                            input_tokens: 100 * turnCounter,
                            cache_read_input_tokens: 500 * turnCounter,
                            cache_creation_input_tokens: 50,
                            output_tokens: 20 * turnCounter,
                        },
                    });
                    // Intentionally do NOT call p.finish(0) so the persistent stream-json process stays warm!
                }
            },
            onKill: (_sig, p) => {
                p.finish(0);
            },
        });
        procRef = proc;
        return proc;
    };

    const driver = new ClaudeCodeDriver({
        spawner,
        hasManagedMcpConfig: async () => false,
        baseEnv: { PATH: "/usr/bin" },
        warmProcessIdleTtlMs: 60_000,
    });

    const mcpBridge: DriverMcpInjection = {
        endpointUrl: "http://127.0.0.1:4312/mcp",
        bearerToken: "warm-token",
        serverName: "devshell-harness",
        exposureMode: "eager",
    };

    // Turn 1: cold spawn
    const turn1Ctx = createContext({
        turnId: "turn-warm-1",
        inputText: "Hello turn 1",
        approvalProfile: "full-auto",
        thread: createThread({
            id: "thread-warm-1",
            executionMode: "devshell-strict",
            approvalProfile: "full-auto",
        }),
        mcpBridge,
    });
    const res1 = await driver.runTurn(createInstance(), turn1Ctx.context);
    assert.equal(res1.status, "completed");
    assert.equal(res1.assistantText, "Reply 1");
    assert.equal(res1.externalSessionId, "warm-sess-1");
    assert.equal(spawnCount, 1);
    assert.equal(procRef?.stdin.writableEnded, false);
    assert.ok(mcpConfigPath);
    // Temp MCP config must remain accessible while process is warm in pool
    await access(mcpConfigPath);

    // Mid-turn token_usage events emitted for message_start and message_delta (preserving input/cached tokens!)
    const turn1UsageEvents = turn1Ctx.events.filter(
        (e): e is Extract<DriverTurnEvent, { type: "token_usage" }> => e.type === "token_usage",
    );
    assert.equal(turn1UsageEvents.length, 3);
    assert.deepEqual(turn1UsageEvents[0], {
        type: "token_usage",
        inputTokens: 650,
        outputTokens: 1,
        cachedTokens: 500,
    });
    assert.deepEqual(turn1UsageEvents[1], {
        type: "token_usage",
        inputTokens: 650,
        outputTokens: 20,
        cachedTokens: 500,
    });

    // Turn 2: warm hit on same threadId & matching externalSessionId (1 spawn total!)
    const turn2Ctx = createContext({
        turnId: "turn-warm-2",
        inputText: "Follow-up turn 2",
        approvalProfile: "full-auto",
        thread: createThread({
            id: "thread-warm-1",
            executionMode: "devshell-strict",
            approvalProfile: "full-auto",
            externalSessionId: "warm-sess-1",
        }),
        mcpBridge,
    });
    const res2 = await driver.runTurn(createInstance(), turn2Ctx.context);
    assert.equal(res2.status, "completed");
    assert.equal(res2.assistantText, "Reply 2");
    assert.equal(res2.externalSessionId, "warm-sess-1");
    assert.equal(spawnCount, 1, "Expected WarmProcessPool to reuse existing claude process");
    assert.equal(procRef?.stdinLines.length, 2);

    // Dispose terminates warm child and cleans up temp MCP config directory
    await driver.dispose();
    assert.equal(procRef?.killed, true);
    await assert.rejects(access(mcpConfigPath));
});

test("ClaudeCodeDriver emits plan_updated from TodoWrite, TaskCreate, TaskUpdate and streams deduplicated tool_progress", async () => {
    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onStdinLine: (line, p) => {
                const msg = JSON.parse(line) as { type?: string };
                if (msg.type !== "user") return;

                p.pushStdoutJson({
                    type: "system",
                    subtype: "init",
                    session_id: "plan-prog-claude-1",
                });

                // 1. TodoWrite tool_use -> replaces plan list
                p.pushStdoutJson({
                    type: "assistant",
                    message: {
                        content: [
                            {
                                type: "tool_use",
                                id: "tu-todo-1",
                                name: "TodoWrite",
                                input: {
                                    todos: [
                                        {
                                            id: "t1",
                                            content: "Inspect ClaudeDriver",
                                            status: "completed",
                                        },
                                        {
                                            id: "t2",
                                            content: "Implement streaming progress",
                                            status: "in_progress",
                                            activeForm: "Implementing streaming progress",
                                        },
                                    ],
                                },
                            },
                        ],
                    },
                });
                p.pushStdoutJson({
                    type: "user",
                    message: {
                        content: [
                            {
                                type: "tool_result",
                                tool_use_id: "tu-todo-1",
                                content: "Todos updated",
                            },
                        ],
                    },
                });

                // 2. Bash tool_use + progress events (incremental output, cumulative fullOutput, MCP tool_progress)
                p.pushStdoutJson({
                    type: "assistant",
                    message: {
                        content: [
                            {
                                type: "tool_use",
                                id: "tu-bash-1",
                                name: "Bash",
                                input: { command: "pnpm test" },
                            },
                        ],
                    },
                });
                p.pushStdoutJson({
                    type: "progress",
                    toolUseID: "tu-bash-1",
                    data: {
                        type: "bash_progress",
                        output: "line 1\n",
                    },
                });
                // Cumulative fullOutput containing already-emitted "line 1\n" plus new "line 2\n"
                p.pushStdoutJson({
                    type: "progress",
                    toolUseID: "tu-bash-1",
                    data: {
                        type: "bash_progress",
                        fullOutput: "line 1\nline 2\n",
                    },
                });
                // Duplicate cumulative snapshot -> must be ignored
                p.pushStdoutJson({
                    type: "progress",
                    toolUseID: "tu-bash-1",
                    data: {
                        type: "bash_progress",
                        fullOutput: "line 1\nline 2\n",
                    },
                });
                // Direct tool_progress event (e.g. MCP progress message)
                p.pushStdoutJson({
                    type: "tool_progress",
                    tool_use_id: "tu-bash-1",
                    message: "line 3\n",
                });
                p.pushStdoutJson({
                    type: "user",
                    message: {
                        content: [
                            {
                                type: "tool_result",
                                tool_use_id: "tu-bash-1",
                                content: "line 1\nline 2\nline 3\n",
                            },
                        ],
                    },
                });

                // 3. TaskCreate + canonical ID reconciliation + TaskUpdate + deletion
                p.pushStdoutJson({
                    type: "assistant",
                    message: {
                        content: [
                            {
                                type: "tool_use",
                                id: "tu-tc-1",
                                name: "TaskCreate",
                                input: {
                                    subject: "Add unit tests",
                                    description: "Cover TodoWrite and tool_progress",
                                },
                            },
                        ],
                    },
                });
                p.pushStdoutJson({
                    type: "user",
                    message: {
                        content: [
                            {
                                type: "tool_result",
                                tool_use_id: "tu-tc-1",
                                content: "Task #10 created successfully",
                            },
                        ],
                    },
                });
                p.pushStdoutJson({
                    type: "assistant",
                    message: {
                        content: [
                            {
                                type: "tool_use",
                                id: "tu-tu-1",
                                name: "TaskUpdate",
                                input: {
                                    taskId: "10",
                                    status: "completed",
                                },
                            },
                            {
                                type: "tool_use",
                                id: "tu-tu-2",
                                name: "TaskUpdate",
                                input: {
                                    taskId: "t1",
                                    status: "deleted",
                                },
                            },
                        ],
                    },
                });
                p.pushStdoutJson({
                    type: "user",
                    message: {
                        content: [
                            { type: "tool_result", tool_use_id: "tu-tu-1", content: "ok" },
                            { type: "tool_result", tool_use_id: "tu-tu-2", content: "deleted" },
                        ],
                    },
                });

                p.pushStdoutJson({
                    type: "result",
                    subtype: "success",
                    session_id: "plan-prog-claude-1",
                    result: "All done",
                });
                p.finish(0);
            },
        });

    const driver = new ClaudeCodeDriver({
        spawner,
        hasManagedMcpConfig: async () => false,
        baseEnv: { PATH: "/usr/bin" },
    });
    const { context, events } = createContext({
        approvalProfile: "full-auto",
        thread: createThread({ id: "thread-plan-prog-claude", approvalProfile: "full-auto" }),
    });
    const res = await driver.runTurn(createInstance(), context);
    assert.equal(res.status, "completed");

    const progressEvents = events.filter(
        (e): e is Extract<DriverTurnEvent, { type: "tool_progress" }> => e.type === "tool_progress",
    );
    assert.deepEqual(progressEvents, [
        { type: "tool_progress", callId: "tu-bash-1", chunk: "line 1\n" },
        { type: "tool_progress", callId: "tu-bash-1", chunk: "line 2\n" },
        { type: "tool_progress", callId: "tu-bash-1", chunk: "line 3\n" },
    ]);

    const planEvents = events.filter(
        (e): e is Extract<DriverTurnEvent, { type: "plan_updated" }> => e.type === "plan_updated",
    );
    assert.equal(planEvents.length, 5);
    assert.deepEqual(planEvents[0]?.steps, [
        { id: "t1", title: "Inspect ClaudeDriver", status: "done" },
        {
            id: "t2",
            title: "Implement streaming progress",
            status: "in_progress",
            detail: "Implementing streaming progress",
        },
    ]);
    // After TaskCreate (provisional id "1") -> reconciled to "10" from tool_result -> updated to done -> t1 deleted
    assert.deepEqual(planEvents[2]?.steps[2], {
        id: "10",
        title: "Add unit tests",
        status: "pending",
        detail: "Cover TodoWrite and tool_progress",
    });
    assert.deepEqual(planEvents[4]?.steps, [
        {
            id: "t2",
            title: "Implement streaming progress",
            status: "in_progress",
            detail: "Implementing streaming progress",
        },
        {
            id: "10",
            title: "Add unit tests",
            status: "done",
            detail: "Cover TodoWrite and tool_progress",
        },
    ]);

    await driver.dispose();
});
