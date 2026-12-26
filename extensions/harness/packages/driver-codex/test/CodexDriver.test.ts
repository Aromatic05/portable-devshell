import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import type {
    ApprovalDecision,
    ApprovalProfile,
    AttachmentRecord,
    DriverInstanceConfig,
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
    CODEX_DRIVER_CAPABILITIES,
    CODEX_MCP_TOKEN_ENV_VAR,
    CODEX_MCP_TOOL_PREFIX,
    CODEX_STRICT_DISABLED_FEATURES,
    CodexDriver,
    mapApprovalDecisionToCodex,
    mapApprovalProfileToCodexPolicy,
    parseCodexRateLimits,
    parseCodexTokenUsagePayload,
} from "../src/index.js";

class FakeProcess extends EventEmitter implements ManagedChildProcess {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly pid = 5151;
    killed = false;
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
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

test("CodexDriver declares honest capabilities (including steer: true and disableBuiltinTools: true)", async () => {
    const driver = new CodexDriver();
    assert.equal(driver.kind, "codex");
    assert.deepEqual(driver.capabilities, CODEX_DRIVER_CAPABILITIES);
    assert.equal(driver.capabilities.steer, true);
    assert.equal(driver.capabilities.disableBuiltinTools, true);
    assert.equal(driver.capabilities.approvalInterception, true);
    assert.equal(driver.capabilities.mcpInjection, true);
    assert.equal(driver.capabilities.planMode, true);
    assert.equal(driver.capabilities.reasoningEffort, true);
    assert.equal(driver.capabilities.vision, true);
});

test("CodexDriver devshell-strict sets --disable flags before app-server, read-only sandbox, strictKeepWebSearch, x-harness-tool-exposure, attachedEnvironments, and devshell-disabled", async () => {
    const runStrictTurn = async (options: {
        executionMode?: "devshell-strict" | "devshell-disabled" | "local-hybrid";
        strictKeepWebSearch?: boolean;
        mcpBridge?: DriverMcpInjection;
        instanceArgs?: string[];
        attachedEnvironments?: DriverTurnContext["attachedEnvironments"];
    }) => {
        let capturedArgs: readonly string[] = [];
        let capturedEnv: Record<string, string | undefined> | undefined;
        let threadStartParams: Record<string, unknown> | undefined;
        let turnStartParams: Record<string, unknown> | undefined;

        const spawner: ProcessSpawner = (_cmd, args, spawnOptions) => {
            capturedArgs = args;
            capturedEnv = spawnOptions.env;
            return new FakeProcess({
                onMessage: (msg, p) => {
                    if (msg.method === "initialize") {
                        p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                    } else if (msg.method === "thread/start") {
                        threadStartParams = msg.params as Record<string, unknown>;
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { thread: { id: "codex-strict-1" } },
                        });
                    } else if (msg.method === "turn/start") {
                        turnStartParams = msg.params as Record<string, unknown>;
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { turn: { id: "turn-strict-1" } },
                        });
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "turn/completed",
                            params: { turn: { id: "turn-strict-1", status: "completed" } },
                        });
                    }
                },
            });
        };

        const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
        const { context } = createContext({
            approvalProfile: "full-auto",
            strictKeepWebSearch: options.strictKeepWebSearch,
            mcpBridge: options.mcpBridge,
            attachedEnvironments: options.attachedEnvironments,
            projectInstructions: "Follow AGENTS.md",
            thread: createThread({
                executionMode: options.executionMode ?? "devshell-strict",
                target: { instance: "local", path: "/tmp/codex-repo" },
            }),
        });
        const res = await driver.runTurn(createInstance({ args: options.instanceArgs }), context);
        return { res, capturedArgs, capturedEnv, threadStartParams, turnStartParams };
    };

    // 1) devshell-strict with default strictKeepWebSearch (true), deferred-proxy, and remote attached envs
    const strictDefault = await runStrictTurn({
        strictKeepWebSearch: true,
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:4444/mcp",
            bearerToken: "strict-secret",
            serverName: "devshell",
            exposureMode: "deferred-proxy",
        },
        attachedEnvironments: [
            { instance: "local", workspace: "/tmp/codex-repo" },
            { instance: "gpu-box", workspace: "/srv/ml", label: "GPU" },
        ],
    });
    assert.equal(strictDefault.res.status, "completed");

    const appServerIdx = strictDefault.capturedArgs.indexOf("app-server");
    assert.ok(appServerIdx > 0, "Expected config args before app-server");
    const preArgs = strictDefault.capturedArgs.slice(0, appServerIdx);
    for (const feature of CODEX_STRICT_DISABLED_FEATURES) {
        const idx = preArgs.findIndex(
            (arg, i) => arg === "--disable" && preArgs[i + 1] === feature,
        );
        assert.ok(idx !== -1, `Expected --disable ${feature} before app-server`);
    }
    assert.equal(
        preArgs.includes("view_image"),
        false,
        "view_image must stay enabled as lightweight read-only helper",
    );
    assert.equal(
        preArgs.some((arg) => arg.includes("web_search")),
        false,
        "strictKeepWebSearch: true must keep native web_search enabled",
    );
    assert.ok(preArgs.includes('sandbox_mode="read-only"'));
    assert.ok(preArgs.includes('approval_policy="on-request"'));
    assert.ok(
        preArgs.includes(
            'mcp_servers.devshell.http_headers.x-harness-tool-exposure="deferred-proxy"',
        ),
    );
    assert.equal(strictDefault.threadStartParams?.sandbox, "read-only");
    assert.equal(strictDefault.threadStartParams?.approvalPolicy, "on-request");
    assert.deepEqual(strictDefault.turnStartParams?.sandboxPolicy, { type: "readOnly" });
    assert.equal(strictDefault.turnStartParams?.approvalPolicy, "on-request");

    const devInstr = String(strictDefault.threadStartParams?.developerInstructions ?? "");
    assert.match(devInstr, /<devshell_context>/);
    assert.match(devInstr, /<\/devshell_context>/);
    assert.match(devInstr, /mcp__devshell_harness__ds_file_read/);
    assert.match(devInstr, /mcp__devshell_harness__ds_file_edit/);
    assert.match(devInstr, /mcp__devshell_harness__ds_bash_run/);
    assert.match(devInstr, /## Attached Environments/);
    assert.match(devInstr, /`gpu-box` \(GPU\): workspace=\/srv\/ml/);
    assert.match(devInstr, /mcp__devshell_harness__tool_search.*mcp__devshell_harness__tool_call/);

    // 2) strictKeepWebSearch: false disables web_search; avoids duplicate --disable flags; default exposureMode = deferred-proxy
    const strictNoWeb = await runStrictTurn({
        strictKeepWebSearch: false,
        instanceArgs: ["--disable", "shell_tool"],
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:4444/mcp",
            bearerToken: "strict-secret-2",
            serverName: "devshell",
        },
    });
    assert.equal(strictNoWeb.res.status, "completed");
    const noWebAppIdx = strictNoWeb.capturedArgs.indexOf("app-server");
    const noWebPreArgs = strictNoWeb.capturedArgs.slice(0, noWebAppIdx);
    assert.ok(noWebPreArgs.includes('web_search="disabled"'));
    assert.equal(
        noWebPreArgs.filter((arg, i) => arg === "--disable" && noWebPreArgs[i + 1] === "shell_tool")
            .length,
        0,
        "Should not duplicate --disable shell_tool when already present in instance.args",
    );
    assert.ok(
        noWebPreArgs.includes(
            'mcp_servers.devshell.http_headers.x-harness-tool-exposure="deferred-proxy"',
        ),
    );

    // 3) devshell-disabled cleanly omits MCP server config, token env var, and <devshell_context> / attached envs
    const disabledRun = await runStrictTurn({
        executionMode: "devshell-disabled",
        mcpBridge: undefined,
        attachedEnvironments: [
            { instance: "local", workspace: "/tmp/codex-repo" },
            { instance: "gpu-box", workspace: "/srv/ml", label: "GPU" },
        ],
    });
    assert.equal(disabledRun.res.status, "completed");
    assert.equal(
        disabledRun.capturedArgs.some((arg) => arg.includes("mcp_servers.")),
        false,
    );
    assert.equal(disabledRun.capturedEnv?.[CODEX_MCP_TOKEN_ENV_VAR], undefined);
    assert.equal(disabledRun.threadStartParams?.sandbox, "danger-full-access");
    const disabledDevInstr = String(disabledRun.threadStartParams?.developerInstructions ?? "");
    assert.match(disabledDevInstr, /Follow AGENTS\.md/);
    assert.equal(disabledDevInstr.includes("<devshell_context>"), false);
    assert.equal(disabledDevInstr.includes("gpu-box"), false);
    assert.equal(disabledDevInstr.includes(CODEX_MCP_TOOL_PREFIX), false);
});

test("CodexDriver observes collabAgentToolCall native subagent items in item/started and item/completed", async () => {
    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onMessage: (msg, p) => {
                if (msg.method === "initialize") {
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "thread/start") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { thread: { id: "codex-collab-thr" } },
                    });
                } else if (msg.method === "turn/start") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { turn: { id: "codex-collab-turn" } },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/started",
                        params: {
                            item: {
                                type: "collabAgentToolCall",
                                id: "collab-1",
                                tool: "spawnAgent",
                                role: "explorer",
                                prompt: "Audit auth token validation across routes",
                                model: "gpt-5.4-mini",
                                senderThreadId: "codex-collab-thr",
                                receiverThreadIds: ["sub-thr-1"],
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/completed",
                        params: {
                            item: {
                                type: "collabAgentToolCall",
                                id: "collab-1",
                                tool: "spawnAgent",
                                role: "explorer",
                                prompt: "Audit auth token validation across routes",
                                status: "completed",
                                agentsStates: {
                                    "sub-thr-1": {
                                        status: "completed",
                                        message: "Found 2 middleware handlers",
                                    },
                                },
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/completed",
                        params: {
                            item: {
                                type: "collabAgentToolCall",
                                id: "collab-2",
                                tool: "wait",
                                status: "completed",
                                receiverThreadIds: ["sub-thr-1"],
                                agentsStates: {
                                    "sub-thr-1": { status: "completed", message: "Done" },
                                },
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "turn/completed",
                        params: { turn: { id: "codex-collab-turn", status: "completed" } },
                    });
                }
            },
        });

    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context, events } = createContext();
    const result = await driver.runTurn(createInstance(), context);
    assert.equal(result.status, "completed");

    const spawnStart = events.find(
        (e): e is Extract<DriverTurnEvent, { type: "tool_start" }> =>
            e.type === "tool_start" && e.callId === "collab-1",
    );
    assert.ok(spawnStart);
    assert.equal(spawnStart.toolName, "subagent.spawn_agent (explorer)");
    assert.equal(spawnStart.source, "builtin");
    assert.equal(
        (spawnStart.input as Record<string, unknown>).summary,
        "[explorer] Audit auth token validation across routes",
    );
    assert.equal((spawnStart.input as Record<string, unknown>).role, "explorer");

    const spawnEnd = events.find(
        (e): e is Extract<DriverTurnEvent, { type: "tool_end" }> =>
            e.type === "tool_end" && e.callId === "collab-1",
    );
    assert.ok(spawnEnd);
    assert.match(spawnEnd.output ?? "", /sub-thr-1 \(completed\): Found 2 middleware handlers/);

    const waitStart = events.find(
        (e): e is Extract<DriverTurnEvent, { type: "tool_start" }> =>
            e.type === "tool_start" && e.callId === "collab-2",
    );
    assert.ok(waitStart);
    assert.equal(waitStart.toolName, "subagent.wait");
});

test("CodexDriver probe uses app-server protocol discovery with pagination, skills, configRequirements, and zero usage calls", async () => {
    let capturedArgs: readonly string[] = [];
    let capturedEnv: Record<string, string | undefined> | undefined;
    let initParams: Record<string, unknown> | undefined;
    const seenMethods: string[] = [];

    const spawner: ProcessSpawner = (_cmd, args, options) => {
        capturedArgs = args;
        capturedEnv = options.env;
        return new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method !== "string") return;
                seenMethods.push(msg.method);
                if (msg.method === "initialize") {
                    initParams = msg.params as Record<string, unknown>;
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            userAgent: "portable-devshell-harness/0.180.0 (Linux x86_64)",
                        },
                    });
                } else if (msg.method === "account/read") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            account: {
                                type: "chatgpt",
                                email: "codex@example.com",
                                planType: "pro",
                            },
                            requiresOpenaiAuth: true,
                        },
                    });
                } else if (msg.method === "model/list") {
                    const cursor = (msg.params as { cursor?: string } | undefined)?.cursor;
                    if (!cursor) {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                                data: [
                                    {
                                        model: "gpt-5.6-luna",
                                        displayName: "GPT-5.6 Luna",
                                        description: "Fast multimodal model",
                                        hidden: false,
                                        isDefault: true,
                                        defaultReasoningEffort: "high",
                                        supportedReasoningEfforts: [
                                            { reasoningEffort: "low" },
                                            { reasoningEffort: "medium" },
                                            { reasoningEffort: "high" },
                                            { reasoningEffort: "xhigh" },
                                            { reasoningEffort: "max" },
                                        ],
                                        inputModalities: ["text", "image"],
                                    },
                                    {
                                        model: "internal-hidden-model",
                                        displayName: "Hidden",
                                        hidden: true,
                                    },
                                ],
                                nextCursor: "page-2",
                            },
                        });
                    } else {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                                data: [
                                    {
                                        model: "gpt-5.4-mini",
                                        displayName: "GPT-5.4 Mini",
                                        hidden: false,
                                        defaultReasoningEffort: "medium",
                                        supportedReasoningEfforts: [
                                            { reasoningEffort: "low" },
                                            { reasoningEffort: "medium" },
                                        ],
                                        inputModalities: ["text"],
                                    },
                                ],
                                nextCursor: null,
                            },
                        });
                    }
                } else if (msg.method === "config/read") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            config: {
                                model: "gpt-5.6-luna",
                                model_provider: "openai",
                                openai_base_url: null,
                            },
                        },
                    });
                } else if (msg.method === "configRequirements/read") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            requirements: {
                                allowedSandboxModes: ["read-only", "workspace-write"],
                            },
                        },
                    });
                } else if (msg.method === "skills/list") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: {
                            data: [
                                {
                                    cwd: "/tmp/codex-repo",
                                    skills: [
                                        {
                                            name: "review-pr",
                                            description: "Review pull requests",
                                            path: "/tmp/codex-repo/.agents/skills/review-pr/SKILL.md",
                                            scope: "repo",
                                            enabled: true,
                                        },
                                        {
                                            name: "disabled-skill",
                                            description: "Ignored",
                                            enabled: false,
                                        },
                                    ],
                                },
                            ],
                        },
                    });
                }
            },
        });
    };

    const driver = new CodexDriver({
        spawner,
        workspaceCwd: "/tmp/codex-repo",
        baseEnv: {
            PATH: "/usr/bin",
            OPENAI_API_KEY: "ambient-openai-secret",
            ANTHROPIC_API_KEY: "ambient-anthropic",
        },
    });

    const status = await driver.probe(
        createInstance({
            models: [],
            extraEnv: { CODEX_HOME: "/tmp/codex-alt-home" },
        }),
    );

    assert.deepEqual(capturedArgs, ["app-server"]);
    assert.equal(capturedEnv?.OPENAI_API_KEY, undefined);
    assert.equal(capturedEnv?.ANTHROPIC_API_KEY, undefined);
    assert.equal(capturedEnv?.CODEX_HOME, "/tmp/codex-alt-home");
    assert.deepEqual(
        (initParams?.capabilities as { experimentalApi?: boolean } | undefined)?.experimentalApi,
        true,
    );

    // Must NEVER call account/rateLimits/read during probe!
    assert.equal(seenMethods.includes("account/rateLimits/read"), false);

    assert.equal(status.available, true);
    assert.equal(status.installed, true);
    assert.equal(status.status, "ready");
    assert.equal(status.version, "0.180.0");
    assert.deepEqual(status.auth, {
        status: "authenticated",
        label: "ChatGPT Pro 200 Subscription",
        email: "codex@example.com",
    });
    // Constrained by allowedSandboxModes (no danger-full-access => no full-auto)
    assert.deepEqual(status.modes, ["plan", "supervised", "workspace-auto"]);
    assert.deepEqual(status.reasoningLevels, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(
        (status.modelDescriptors ?? []).map((m) => m.id),
        ["gpt-5.6-luna", "gpt-5.4-mini"],
    );
    assert.equal(status.modelDescriptors?.[0]?.isDefault, true);
    assert.equal(status.modelDescriptors?.[0]?.supportsVision, true);
    assert.equal(status.modelDescriptors?.[1]?.supportsVision, false);
    assert.deepEqual(status.skills, [
        {
            name: "review-pr",
            description: "Review pull requests",
            source: "skill",
            scope: "repo",
            skillPath: "/tmp/codex-repo/.agents/skills/review-pr/SKILL.md",
        },
    ]);
});

test("CodexDriver probe reports unauthenticated when account is null and requiresOpenaiAuth is true", async () => {
    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onMessage: (msg, p) => {
                if (msg.method === "initialize") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { userAgent: "codex/0.180.0" },
                    });
                } else if (msg.method === "account/read") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { account: null, requiresOpenaiAuth: true },
                    });
                }
            },
        });

    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const status = await driver.probe(createInstance());
    assert.equal(status.available, false);
    assert.equal(status.installed, true);
    assert.equal(status.status, "error");
    assert.equal(status.auth?.status, "unauthenticated");
});

test("CodexDriver probeUsage gates custom endpoints via config/read and propagates 429 errors without masking as unsupported", async () => {
    let scenario: "custom_endpoint" | "rate_limit_429" | "native_success" = "custom_endpoint";
    let rateLimitsReadCalled = false;

    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onMessage: (msg, p) => {
                if (msg.method === "initialize") {
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "account/read") {
                    if (scenario === "custom_endpoint") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { account: null, requiresOpenaiAuth: false },
                        });
                    } else {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                                account: {
                                    type: "chatgpt",
                                    email: "user@example.com",
                                    planType: "plus",
                                },
                                requiresOpenaiAuth: true,
                            },
                        });
                    }
                } else if (msg.method === "config/read") {
                    if (scenario === "custom_endpoint") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                                config: {
                                    model_provider: "custom",
                                    model_providers: {
                                        custom: {
                                            name: "Proxy",
                                            base_url: "https://proxy.example.com",
                                        },
                                    },
                                },
                            },
                        });
                    } else {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                                config: {
                                    model_provider: "openai",
                                    openai_base_url: null,
                                },
                            },
                        });
                    }
                } else if (msg.method === "account/rateLimits/read") {
                    rateLimitsReadCalled = true;
                    if (scenario === "rate_limit_429") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            error: {
                                code: -32000,
                                message: "HTTP 429 Too Many Requests",
                            },
                        });
                    } else {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: {
                                rateLimits: {
                                    limitId: "gpt-5-spark",
                                    primary: { usedPercent: 99 },
                                },
                                rateLimitsByLimitId: {
                                    codex: {
                                        limitId: "codex",
                                        primary: { usedPercent: 25, windowDurationMins: 300 },
                                        secondary: { usedPercent: 10, windowDurationMins: 10080 },
                                    },
                                },
                            },
                        });
                    }
                }
            },
        });

    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });

    // 1) Custom endpoint gated via config/read (never calls account/rateLimits/read)
    const customUsage = await driver.probeUsage(createInstance());
    assert.equal(rateLimitsReadCalled, false);
    assert.equal(customUsage.unsupported, true);

    // 2) 429 error propagates cleanly without unsupported: true
    scenario = "rate_limit_429";
    const rlUsage = await driver.probeUsage(createInstance());
    assert.equal(rateLimitsReadCalled, true);
    assert.equal(rlUsage.unsupported, undefined);
    assert.match(rlUsage.message ?? "", /429/);

    // 3) Native success prefers rateLimitsByLimitId.codex over model-specific bucket
    scenario = "native_success";
    const okUsage = await driver.probeUsage(createInstance());
    assert.equal(okUsage.unsupported, undefined);
    assert.equal(okUsage.accountEmail, "user@example.com");
    assert.equal(okUsage.windows.length, 2);
    assert.equal(okUsage.windows[0]?.usedPercent, 25);
    assert.equal(okUsage.windows[1]?.usedPercent, 10);
});

test("CodexDriver runs app-server turn with developerInstructions, turn/start policies, turn/steer, nested tokenUsage delta, and rate_limit filtering", async () => {
    let threadStartParams: Record<string, unknown> | undefined;
    let turnStartParams: Record<string, unknown> | undefined;
    let steerParams: Record<string, unknown> | undefined;
    let approvalReply: Record<string, unknown> | undefined;
    let capturedArgs: readonly string[] = [];
    let capturedEnv: Record<string, string | undefined> | undefined;

    const mcpBridge: DriverMcpInjection = {
        endpointUrl: "http://127.0.0.1:4444/mcp",
        bearerToken: "ultra-secret-bearer-token",
        serverName: "devshell",
    };

    const spawner: ProcessSpawner = (_cmd, args, options) => {
        capturedArgs = args;
        capturedEnv = options.env;

        return new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method === "string") {
                    if (msg.method === "initialize") {
                        p.sendJson({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex" } });
                    } else if (msg.method === "thread/start") {
                        threadStartParams = msg.params as Record<string, unknown>;
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { thread: { id: "codex-thr-100" } },
                        });
                    } else if (msg.method === "turn/start") {
                        turnStartParams = msg.params as Record<string, unknown>;
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { turn: { id: "codex-turn-1" } },
                        });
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
                    } else if (msg.method === "turn/steer") {
                        steerParams = msg.params as Record<string, unknown>;
                        p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                        // Non-codex model-specific limit update must be ignored
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "account/rateLimits/updated",
                            params: {
                                rateLimits: {
                                    limitId: "gpt-5-spark",
                                    primary: { usedPercent: 99 },
                                },
                            },
                        });
                        // Main codex limit update
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "account/rateLimits/updated",
                            params: {
                                rateLimits: {
                                    limitId: "codex",
                                    primary: { usedPercent: 30, windowDurationMins: 300 },
                                },
                            },
                        });
                        // Step 1 token usage (resumed baseline + delta)
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "thread/tokenUsage/updated",
                            params: {
                                tokenUsage: {
                                    total: {
                                        inputTokens: 1200,
                                        outputTokens: 300,
                                        cachedInputTokens: 500,
                                    },
                                    last: {
                                        inputTokens: 200,
                                        outputTokens: 50,
                                        cachedInputTokens: 80,
                                    },
                                    modelContextWindow: 400_000,
                                },
                            },
                        });
                        // Step 2 token usage (delta computed from total - previous total)
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "thread/tokenUsage/updated",
                            params: {
                                tokenUsage: {
                                    total: {
                                        inputTokens: 1500,
                                        outputTokens: 380,
                                        cachedInputTokens: 600,
                                    },
                                    last: {
                                        inputTokens: 300,
                                        outputTokens: 80,
                                        cachedInputTokens: 100,
                                    },
                                    modelContextWindow: 400_000,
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
                            method: "turn/completed",
                            params: { turn: { id: "codex-turn-1", status: "completed" } },
                        });
                    }
                } else if (msg.id === "srv-req-1") {
                    approvalReply = msg.result as Record<string, unknown>;
                }
            },
        });
    };

    const memories: readonly MemoryRecord[] = [
        {
            id: "m1",
            scope: "project",
            key: "style.types",
            title: "Strict types",
            content: "Prefer strict types",
            tags: [],
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
        },
    ];

    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context, events } = createContext({
        approvalProfile: "plan",
        reasoningEffort: "xhigh",
        projectInstructions: "Follow AGENTS.md",
        memorySnippets: memories,
        mcpBridge,
        requestApproval: async (): Promise<ApprovalDecision> => "approve_session",
    });

    const turnPromise = driver.runTurn(createInstance(), context);
    await new Promise((r) => setTimeout(r, 20));
    const steered = await driver.steer(context.thread.id, "Focus on security");
    assert.equal(steered, true);

    const result = await turnPromise;
    assert.equal(result.status, "completed");
    assert.equal(result.externalSessionId, "codex-thr-100");
    assert.equal(result.assistantText, "All clean.");
    // Per-turn delta sum: step1(200, 50, 80) + step2(300, 80, 100) = (500, 130, 180)
    assert.deepEqual(result.tokenUsage, {
        inputTokens: 500,
        outputTokens: 130,
        cachedTokens: 180,
    });

    // Verify developerInstructions (NEVER baseInstructions!)
    assert.equal(threadStartParams?.baseInstructions, undefined);
    assert.match(String(threadStartParams?.developerInstructions ?? ""), /Follow AGENTS\.md/);
    assert.match(String(threadStartParams?.developerInstructions ?? ""), /Prefer strict types/);

    // Verify turn/start carries effort, approvalPolicy, sandboxPolicy, summary: "auto", collaborationMode
    assert.equal(turnStartParams?.summary, "auto");
    assert.equal(turnStartParams?.effort, "xhigh");
    assert.equal(turnStartParams?.approvalPolicy, "untrusted");
    assert.deepEqual(turnStartParams?.sandboxPolicy, { type: "readOnly" });
    assert.deepEqual(turnStartParams?.collaborationMode, {
        mode: "plan",
        settings: { model: "gpt-5.3-codex", reasoning_effort: "xhigh" },
    });

    // Verify turn/steer params
    assert.deepEqual(steerParams, {
        threadId: "codex-thr-100",
        expectedTurnId: "codex-turn-1",
        input: [{ type: "text", text: "Focus on security" }],
    });

    // Verify bearer token never leaked in argv
    assert.equal(
        capturedArgs.some((arg) => arg.includes("ultra-secret-bearer-token")),
        false,
    );
    assert.equal(capturedEnv?.[CODEX_MCP_TOKEN_ENV_VAR], "ultra-secret-bearer-token");
    assert.deepEqual(approvalReply, { decision: "acceptForSession" });

    // Verify modelContextWindow discovered
    assert.ok(
        events.some((e) => e.type === "driver_metadata_discovered" && e.contextWindow === 400_000),
    );
    // Verify token_usage events emit per-step parsed.last (NOT cumulative sum!)
    const tokenUsageEvents = events.filter(
        (e): e is Extract<DriverTurnEvent, { type: "token_usage" }> => e.type === "token_usage",
    );
    assert.deepEqual(tokenUsageEvents, [
        { type: "token_usage", inputTokens: 200, outputTokens: 50, cachedTokens: 80 },
        { type: "token_usage", inputTokens: 300, outputTokens: 80, cachedTokens: 100 },
    ]);
    // Verify only codex rate limit update emitted (non-codex ignored)
    const rlEvents = events.filter(
        (e): e is Extract<DriverTurnEvent, { type: "rate_limit_update" }> =>
            e.type === "rate_limit_update",
    );
    assert.equal(rlEvents.length, 1);
    assert.equal(rlEvents[0]?.limits.windows[0]?.usedPercent, 30);
});

test("CodexDriver passes developerInstructions on thread/resume and maps supervised vs full-auto policies accurately", async () => {
    const observedTurns: Array<{
        profile: ApprovalProfile;
        resumeParams?: Record<string, unknown>;
        turnParams?: Record<string, unknown>;
    }> = [];

    for (const profile of ["supervised", "workspace-auto", "full-auto"] as const) {
        let resumeParams: Record<string, unknown> | undefined;
        let turnParams: Record<string, unknown> | undefined;

        const spawner: ProcessSpawner = () =>
            new FakeProcess({
                onMessage: (msg, p) => {
                    if (msg.method === "initialize") {
                        p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                    } else if (msg.method === "thread/resume") {
                        resumeParams = msg.params as Record<string, unknown>;
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { thread: { id: "resumed-1" } },
                        });
                    } else if (msg.method === "turn/start") {
                        turnParams = msg.params as Record<string, unknown>;
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { turn: { id: "turn-1" } },
                        });
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "turn/completed",
                            params: { turn: { id: "turn-1", status: "completed" } },
                        });
                    }
                },
            });

        const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
        const { context } = createContext({
            approvalProfile: profile,
            projectInstructions: "Keep changes minimal",
            thread: createThread({
                executionMode: "local-hybrid",
                externalSessionId: "resumed-1",
            }),
        });
        const res = await driver.runTurn(createInstance(), context);
        assert.equal(res.status, "completed");
        observedTurns.push({ profile, resumeParams, turnParams });
    }

    // supervised: read-only / readOnly + untrusted
    const supervisedDevInstr = String(observedTurns[0]?.resumeParams?.developerInstructions ?? "");
    assert.match(supervisedDevInstr, /Keep changes minimal/);
    assert.match(supervisedDevInstr, /<devshell_context>/);
    assert.match(supervisedDevInstr, /mcp__devshell_harness__ds_\*/);
    assert.equal(observedTurns[0]?.resumeParams?.sandbox, "read-only");
    assert.deepEqual(observedTurns[0]?.turnParams?.sandboxPolicy, { type: "readOnly" });
    assert.equal(observedTurns[0]?.turnParams?.approvalPolicy, "untrusted");

    // workspace-auto: workspace-write / workspaceWrite + on-request
    assert.equal(observedTurns[1]?.resumeParams?.sandbox, "workspace-write");
    assert.deepEqual(observedTurns[1]?.turnParams?.sandboxPolicy, { type: "workspaceWrite" });
    assert.equal(observedTurns[1]?.turnParams?.approvalPolicy, "on-request");

    // full-auto (local-hybrid): danger-full-access / dangerFullAccess + never
    assert.equal(observedTurns[2]?.resumeParams?.sandbox, "danger-full-access");
    assert.deepEqual(observedTurns[2]?.turnParams?.sandboxPolicy, { type: "dangerFullAccess" });
    assert.equal(observedTurns[2]?.turnParams?.approvalPolicy, "never");
});

test("CodexDriver performAbort starts hard-kill timer concurrently with hung turn/interrupt", async () => {
    let procRef: FakeProcess | undefined;

    const spawner: ProcessSpawner = () => {
        const proc = new FakeProcess({
            onMessage: (msg, p) => {
                if (msg.method === "initialize") {
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "thread/start") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { thread: { id: "thr-abort-1" } },
                    });
                } else if (msg.method === "turn/start") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { turn: { id: "turn-abort-1" } },
                    });
                }
                // Intentionally NEVER reply to turn/interrupt to prove timer runs concurrently!
            },
        });
        procRef = proc;
        return proc;
    };

    const driver = new CodexDriver({
        spawner,
        baseEnv: { PATH: "/usr/bin" },
        abortGraceMs: 40,
    });
    const { context } = createContext();

    const runPromise = driver.runTurn(createInstance(), context);
    await new Promise((r) => setTimeout(r, 15));

    const startedAt = Date.now();
    await driver.abort(context.thread.id);
    const result = await runPromise;
    const elapsedMs = Date.now() - startedAt;

    assert.equal(result.status, "aborted");
    assert.equal(procRef?.killed, true);
    assert.ok(
        elapsedMs < 500,
        `Abort took too long (${elapsedMs}ms), killTimer was not concurrent`,
    );
});

test("CodexDriver supports codex exec --json fallback and parses rateLimits/tokenUsage helpers", async () => {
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

    const attachments: readonly AttachmentRecord[] = [
        { id: "a1", name: "spec.md", mimeType: "text/markdown", size: 10, path: "/tmp/spec.md" },
    ];
    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context } = createContext({
        inputText: "--malicious-flag-prompt",
        attachments,
    });
    const result = await driver.runTurn(createInstance({ args: ["exec"] }), context);
    assert.equal(result.status, "completed");
    assert.equal(result.assistantText, "Exec done");
    assert.deepEqual(result.tokenUsage, { inputTokens: 10, outputTokens: 5 });
    assert.equal(capturedArgs[capturedArgs.length - 2], "--");

    assert.equal(mapApprovalDecisionToCodex("approve"), "accept");
    assert.equal(mapApprovalDecisionToCodex("approve_rule"), "acceptForSession");
    assert.equal(mapApprovalDecisionToCodex("deny"), "decline");

    // Non-codex limitId ignored
    assert.equal(
        parseCodexRateLimits(
            { rateLimits: { limitId: "codex_other", primary: { usedPercent: 50 } } },
            "passive_stream",
        ),
        undefined,
    );

    // Nested tokenUsage parsed cleanly
    const nested = parseCodexTokenUsagePayload({
        tokenUsage: {
            total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 40 },
            last: { inputTokens: 30, outputTokens: 5, cachedInputTokens: 10 },
            modelContextWindow: 256_000,
        },
    });
    assert.deepEqual(nested, {
        total: { inputTokens: 100, outputTokens: 20, cachedTokens: 40 },
        last: { inputTokens: 30, outputTokens: 5, cachedTokens: 10 },
        modelContextWindow: 256_000,
    });
});

test("CodexDriver devshell-strict + full-auto maps to on-request, auto-accepts devshell-harness MCP approvals, and declines native writes", async () => {
    // Verify policy mapping never returns "never" in devshell-strict
    assert.equal(
        mapApprovalProfileToCodexPolicy("plan", "devshell-strict").approvalPolicy,
        "untrusted",
    );
    assert.equal(
        mapApprovalProfileToCodexPolicy("supervised", "devshell-strict").approvalPolicy,
        "untrusted",
    );
    assert.equal(
        mapApprovalProfileToCodexPolicy("workspace-auto", "devshell-strict").approvalPolicy,
        "on-request",
    );
    assert.equal(
        mapApprovalProfileToCodexPolicy("full-auto", "devshell-strict").approvalPolicy,
        "on-request",
    );
    assert.equal(
        mapApprovalProfileToCodexPolicy("full-auto", "local-hybrid").approvalPolicy,
        "never",
    );

    const replies = new Map<string, Record<string, unknown>>();
    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method === "string") {
                    if (msg.method === "initialize") {
                        p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                    } else if (msg.method === "thread/start") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { thread: { id: "strict-thr-1" } },
                        });
                    } else if (msg.method === "turn/start") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { turn: { id: "strict-turn-1" } },
                        });
                        // 1. Bridge MCP tool approval via item/tool/requestApproval
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "req-mcp-tool",
                            method: "item/tool/requestApproval",
                            params: {
                                server: "devshell-harness",
                                toolName: "mcp__devshell_harness__ds_file_edit",
                            },
                        });
                        // 2. Bridge MCP tool approval via mcpServer/elicitation/request
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "req-mcp-elicit",
                            method: "mcpServer/elicitation/request",
                            params: {
                                threadId: "strict-thr-1",
                                turnId: "strict-turn-1",
                                serverName: "devshell-harness",
                                environmentId: null,
                                mode: "form",
                                _meta: { codex_approval_kind: "mcp_tool_call" },
                                message: 'Allow devshell-harness to run "ds_bash_run"?',
                                requestedSchema: { type: "object", properties: {} },
                            },
                        });
                        // 3. Native fileChange approval -> MUST be auto-declined
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "req-native-file",
                            method: "item/fileChange/requestApproval",
                            params: { itemId: "fc-1", reason: "Write file directly" },
                        });
                        // 4. Native commandExecution approval -> MUST be auto-declined
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "req-native-cmd",
                            method: "item/commandExecution/requestApproval",
                            params: { itemId: "cmd-1", command: "rm -rf /tmp/foo" },
                        });
                        // 5. Legacy applyPatchApproval -> MUST be auto-declined
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "req-legacy-patch",
                            method: "applyPatchApproval",
                            params: { callId: "patch-1" },
                        });
                    }
                } else if (typeof msg.id === "string") {
                    replies.set(msg.id, msg.result as Record<string, unknown>);
                    if (replies.size === 5) {
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "turn/completed",
                            params: { turn: { id: "strict-turn-1", status: "completed" } },
                        });
                    }
                }
            },
        });

    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context, approvals } = createContext({
        approvalProfile: "full-auto",
        mcpBridge: {
            endpointUrl: "http://127.0.0.1:4444/mcp",
            bearerToken: "bridge-token",
            serverName: "devshell-harness",
            exposureMode: "eager",
        },
        thread: createThread({ executionMode: "devshell-strict" }),
    });

    const result = await driver.runTurn(createInstance(), context);
    assert.equal(result.status, "completed");
    // None of these should prompt the user at the Codex RPC layer (bridge handles MCP, strict declines native)
    assert.equal(approvals.length, 0);
    assert.deepEqual(replies.get("req-mcp-tool"), { decision: "accept" });
    assert.deepEqual(replies.get("req-mcp-elicit"), {
        action: "accept",
        content: {},
        _meta: null,
    });
    assert.deepEqual(replies.get("req-native-file"), { decision: "decline" });
    assert.deepEqual(replies.get("req-native-cmd"), { decision: "decline" });
    assert.ok(
        typeof (replies.get("req-legacy-patch")?.decision as { denied?: unknown } | undefined)
            ?.denied === "object",
    );

    await driver.dispose();
});

test("CodexDriver WarmProcessPool reuses a single codex app-server across consecutive turns and evicts on mode change or dispose", async () => {
    let spawnCount = 0;
    const spawnedProcs: FakeProcess[] = [];
    const seenMethodsByProc: string[][] = [];

    const spawner: ProcessSpawner = () => {
        const procIdx = spawnCount;
        spawnCount += 1;
        const methods: string[] = [];
        seenMethodsByProc.push(methods);
        let turnCounter = 0;

        const proc = new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method !== "string") return;
                methods.push(msg.method);
                if (msg.method === "initialize") {
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "thread/start") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { thread: { id: `warm-thr-${procIdx + 1}` } },
                    });
                } else if (msg.method === "thread/resume") {
                    const params = msg.params as { threadId?: string } | undefined;
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { thread: { id: params?.threadId ?? `warm-thr-${procIdx + 1}` } },
                    });
                } else if (msg.method === "turn/start") {
                    turnCounter += 1;
                    const tid = `warm-turn-${procIdx + 1}-${turnCounter}`;
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: tid } } });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/agentMessage/delta",
                        params: {
                            itemId: `msg-${tid}`,
                            delta: `reply-${procIdx + 1}-${turnCounter}`,
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "turn/completed",
                        params: { turn: { id: tid, status: "completed" } },
                    });
                }
            },
        });
        spawnedProcs.push(proc);
        return proc;
    };

    const driver = new CodexDriver({
        spawner,
        baseEnv: { PATH: "/usr/bin" },
        warmProcessIdleTtlMs: 60_000,
    });
    const instance = createInstance();

    // Turn 1: cold spawn -> initialize -> thread/start -> turn/start
    const turn1 = createContext({
        turnId: "t1",
        approvalProfile: "workspace-auto",
        thread: createThread({ id: "warm-thread", executionMode: "local-hybrid" }),
    });
    const res1 = await driver.runTurn(instance, turn1.context);
    assert.equal(res1.status, "completed");
    assert.equal(res1.externalSessionId, "warm-thr-1");
    assert.equal(res1.assistantText, "reply-1-1");
    assert.equal(spawnCount, 1);
    assert.equal(spawnedProcs[0]?.killed, false);

    // Turn 2: same threadId + same config -> warm reuse (1 spawn total, NO initialize / thread/resume!)
    const turn2 = createContext({
        turnId: "t2",
        approvalProfile: "workspace-auto",
        thread: createThread({
            id: "warm-thread",
            executionMode: "local-hybrid",
            externalSessionId: "warm-thr-1",
        }),
    });
    const res2 = await driver.runTurn(instance, turn2.context);
    assert.equal(res2.status, "completed");
    assert.equal(res2.externalSessionId, "warm-thr-1");
    assert.equal(res2.assistantText, "reply-1-2");
    assert.equal(spawnCount, 1);
    assert.deepEqual(seenMethodsByProc[0], [
        "initialize",
        "initialized",
        "thread/start",
        "turn/start",
        "turn/start",
    ]);

    // Turn 3: executionMode changes -> fingerprint mismatch evicts proc 0 and spawns proc 1
    const turn3 = createContext({
        turnId: "t3",
        approvalProfile: "workspace-auto",
        thread: createThread({
            id: "warm-thread",
            executionMode: "devshell-strict",
            externalSessionId: "warm-thr-1",
        }),
    });
    const res3 = await driver.runTurn(instance, turn3.context);
    assert.equal(res3.status, "completed");
    assert.equal(spawnCount, 2);
    assert.equal(spawnedProcs[0]?.killed, true);
    assert.equal(spawnedProcs[1]?.killed, false);
    assert.deepEqual(seenMethodsByProc[1], [
        "initialize",
        "initialized",
        "thread/resume",
        "turn/start",
    ]);

    // dispose() kills remaining warm process
    await driver.dispose();
    assert.equal(spawnedProcs[1]?.killed, true);
});

test("CodexDriver routes item/tool/requestUserInput and elicitation/create through context.requestUserInput", async () => {
    const replies = new Map<string, Record<string, unknown>>();
    const capturedInputs: DriverUserInputRequest[] = [];

    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onMessage: (msg, p) => {
                if (typeof msg.method === "string") {
                    if (msg.method === "initialize") {
                        p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                    } else if (msg.method === "thread/start") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { thread: { id: "input-thr-1" } },
                        });
                    } else if (msg.method === "turn/start") {
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: msg.id,
                            result: { turn: { id: "input-turn-1" } },
                        });
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "req-user-input-1",
                            method: "item/tool/requestUserInput",
                            params: {
                                threadId: "input-thr-1",
                                turnId: "input-turn-1",
                                itemId: "ask-1",
                                isBlocking: true,
                                autoResolutionMs: null,
                                questions: [
                                    {
                                        id: "q_env",
                                        header: "Target Env",
                                        question: "Which environment should I deploy to?",
                                        isOther: false,
                                        isSecret: false,
                                        options: [
                                            { label: "Staging", description: "Pre-prod cluster" },
                                            { label: "Production", description: "Live cluster" },
                                        ],
                                    },
                                    {
                                        id: "q_note",
                                        header: "Release Note",
                                        question: "Add an optional release note",
                                        isOther: true,
                                        isSecret: false,
                                        options: null,
                                    },
                                ],
                            },
                        });
                        p.sendJson({
                            jsonrpc: "2.0",
                            id: "req-elicit-1",
                            method: "elicitation/create",
                            params: {
                                message: "Confirm deployment tag",
                                requestedSchema: {
                                    type: "object",
                                    properties: {
                                        tag: {
                                            type: "string",
                                            title: "Version Tag",
                                            description: "Enter git tag",
                                        },
                                    },
                                },
                            },
                        });
                    }
                } else if (typeof msg.id === "string") {
                    replies.set(msg.id, msg.result as Record<string, unknown>);
                    if (replies.size === 2) {
                        p.sendJson({
                            jsonrpc: "2.0",
                            method: "turn/completed",
                            params: { turn: { id: "input-turn-1", status: "completed" } },
                        });
                    }
                }
            },
        });

    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context } = createContext({
        requestUserInput: async (req) => {
            capturedInputs.push(req);
            if (req.header === "Target Env") {
                return { cancelled: false, selectedOptionIds: ["Staging"] };
            }
            if (req.header === "Release Note") {
                return { cancelled: false, answer: "hotfix-42" };
            }
            return { cancelled: false, answer: "v1.2.3" };
        },
    });

    const result = await driver.runTurn(createInstance(), context);
    assert.equal(result.status, "completed");
    assert.equal(capturedInputs.length, 3);
    assert.deepEqual(capturedInputs[0]?.options, [
        { id: "Staging", label: "Staging", description: "Pre-prod cluster" },
        { id: "Production", label: "Production", description: "Live cluster" },
    ]);
    assert.deepEqual(replies.get("req-user-input-1"), {
        answers: {
            q_env: { answers: ["Staging"] },
            q_note: { answers: ["hotfix-42"] },
        },
    });
    assert.deepEqual(replies.get("req-elicit-1"), {
        action: "accept",
        content: { tag: "v1.2.3" },
    });

    // When requestUserInput is unavailable, returns empty/cancel gracefully without RPC error
    const fallbackReplies = new Map<string, Record<string, unknown>>();
    const fallbackDriver = new CodexDriver({
        spawner: () =>
            new FakeProcess({
                onMessage: (msg, p) => {
                    if (typeof msg.method === "string") {
                        if (msg.method === "initialize") {
                            p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                        } else if (msg.method === "thread/start") {
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: msg.id,
                                result: { thread: { id: "fallback-thr-1" } },
                            });
                        } else if (msg.method === "turn/start") {
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: msg.id,
                                result: { turn: { id: "fallback-turn-1" } },
                            });
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: "fb-1",
                                method: "item/tool/requestUserInput",
                                params: {
                                    questions: [{ id: "q1", header: "H", question: "Q?" }],
                                },
                            });
                            p.sendJson({
                                jsonrpc: "2.0",
                                id: "fb-2",
                                method: "elicitation/create",
                                params: { message: "Confirm?" },
                            });
                        }
                    } else if (typeof msg.id === "string") {
                        fallbackReplies.set(msg.id, msg.result as Record<string, unknown>);
                        if (fallbackReplies.size === 2) {
                            p.sendJson({
                                jsonrpc: "2.0",
                                method: "turn/completed",
                                params: { turn: { id: "fallback-turn-1", status: "completed" } },
                            });
                        }
                    }
                },
            }),
        baseEnv: { PATH: "/usr/bin" },
    });
    const { context: noInputCtx } = createContext({ requestUserInput: undefined });
    const fbRes = await fallbackDriver.runTurn(createInstance(), noInputCtx);
    assert.equal(fbRes.status, "completed");
    assert.deepEqual(fallbackReplies.get("fb-1"), { answers: {} });
    assert.deepEqual(fallbackReplies.get("fb-2"), { action: "cancel" });

    await driver.dispose();
    await fallbackDriver.dispose();
});

test("CodexDriver thread/tokenUsage/updated emits per-step parsed.last fill while returning cumulative turn tokenUsage", async () => {
    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onMessage: (msg, p) => {
                if (msg.method === "initialize") {
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "thread/start") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { thread: { id: "tok-thr-1" } },
                    });
                } else if (msg.method === "turn/start") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { turn: { id: "tok-turn-1" } },
                    });
                    // Step 1: 20k context window fill
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "thread/tokenUsage/updated",
                        params: {
                            tokenUsage: {
                                total: {
                                    inputTokens: 20_000,
                                    outputTokens: 400,
                                    cachedInputTokens: 5_000,
                                },
                                last: {
                                    inputTokens: 20_000,
                                    outputTokens: 400,
                                    cachedInputTokens: 5_000,
                                },
                                modelContextWindow: 200_000,
                            },
                        },
                    });
                    // Step 2: 24k context window fill (cumulative total is 44k)
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "thread/tokenUsage/updated",
                        params: {
                            tokenUsage: {
                                total: {
                                    inputTokens: 44_000,
                                    outputTokens: 900,
                                    cachedInputTokens: 23_000,
                                },
                                last: {
                                    inputTokens: 24_000,
                                    outputTokens: 500,
                                    cachedInputTokens: 18_000,
                                },
                                modelContextWindow: 200_000,
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "turn/completed",
                        params: { turn: { id: "tok-turn-1", status: "completed" } },
                    });
                }
            },
        });

    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context, events } = createContext();
    const res = await driver.runTurn(createInstance(), context);
    assert.equal(res.status, "completed");

    // Emitted events reflect TRUE single-step context fill (20k then 24k, NOT 20k then 44k!)
    const tokenEvents = events.filter(
        (e): e is Extract<DriverTurnEvent, { type: "token_usage" }> => e.type === "token_usage",
    );
    assert.deepEqual(tokenEvents, [
        { type: "token_usage", inputTokens: 20_000, outputTokens: 400, cachedTokens: 5_000 },
        { type: "token_usage", inputTokens: 24_000, outputTokens: 500, cachedTokens: 18_000 },
    ]);

    // Returned turn usage still accurately reflects cumulative turn usage
    assert.deepEqual(res.tokenUsage, {
        inputTokens: 44_000,
        outputTokens: 900,
        cachedTokens: 23_000,
    });

    await driver.dispose();
});

test("CodexDriver emits tool_progress deltas and plan_updated across notifications, tool calls, and exec todo_list", async () => {
    const spawner: ProcessSpawner = () =>
        new FakeProcess({
            onMessage: (msg, p) => {
                if (msg.method === "initialize") {
                    p.sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
                } else if (msg.method === "thread/start") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { thread: { id: "plan-prog-thr-1" } },
                    });
                } else if (msg.method === "turn/start") {
                    p.sendJson({
                        jsonrpc: "2.0",
                        id: msg.id,
                        result: { turn: { id: "plan-prog-turn-1" } },
                    });

                    // 1. Native turn/plan/updated notification
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "turn/plan/updated",
                        params: {
                            threadId: "plan-prog-thr-1",
                            turnId: "plan-prog-turn-1",
                            plan: [
                                { step: "Inspect CodexDriver", status: "completed" },
                                { step: "Stream command output", status: "inProgress" },
                                { step: "Verify build", status: "pending" },
                            ],
                        },
                    });

                    // 2. Command execution with live outputDelta + legacy exec_command_output_delta (byte array)
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/started",
                        params: {
                            item: {
                                id: "cmd-1",
                                type: "commandExecution",
                                command: "pnpm test",
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/commandExecution/outputDelta",
                        params: {
                            itemId: "cmd-1",
                            delta: "chunk-1\n",
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "codex/event/exec_command_output_delta",
                        params: {
                            msg: {
                                call_id: "cmd-1",
                                chunk: Array.from(Buffer.from("chunk-2\n", "utf8")),
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/completed",
                        params: {
                            item: {
                                id: "cmd-1",
                                type: "commandExecution",
                                status: "completed",
                                aggregatedOutput: "chunk-1\nchunk-2\n",
                            },
                        },
                    });

                    // 3. MCP tool call with item/mcpToolCall/progress
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/started",
                        params: {
                            item: {
                                id: "mcp-1",
                                type: "mcpToolCall",
                                server: "devshell-harness",
                                tool: "ds_bash_run",
                                arguments: { command: "echo hi" },
                            },
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/mcpToolCall/progress",
                        params: {
                            itemId: "mcp-1",
                            message: "hi\n",
                        },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/completed",
                        params: {
                            item: {
                                id: "mcp-1",
                                type: "mcpToolCall",
                                server: "devshell-harness",
                                tool: "ds_bash_run",
                                status: "completed",
                                result: "hi\n",
                            },
                        },
                    });

                    // 4. Legacy codex/event/plan_update notification
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "codex/event/plan_update",
                        params: {
                            msg: {
                                type: "plan_update",
                                plan: [
                                    { step: "Inspect CodexDriver", status: "completed" },
                                    { step: "Stream command output", status: "completed" },
                                    { step: "Verify build", status: "in_progress" },
                                ],
                            },
                        },
                    });

                    // 5. update_plan tool call (emitted once even though both started & completed carry same input)
                    const updatePlanItem = {
                        id: "plan-tool-1",
                        type: "toolCall",
                        name: "update_plan",
                        input: {
                            plan: [
                                { id: "p1", step: "Inspect CodexDriver", status: "done" },
                                { id: "p2", step: "Stream command output", status: "done" },
                                { id: "p3", step: "Verify build", status: "done" },
                            ],
                        },
                    };
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/started",
                        params: { item: updatePlanItem },
                    });
                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "item/completed",
                        params: { item: { ...updatePlanItem, status: "completed", output: "ok" } },
                    });

                    p.sendJson({
                        jsonrpc: "2.0",
                        method: "turn/completed",
                        params: { turn: { id: "plan-prog-turn-1", status: "completed" } },
                    });
                }
            },
        });

    const driver = new CodexDriver({ spawner, baseEnv: { PATH: "/usr/bin" } });
    const { context, events } = createContext();
    const res = await driver.runTurn(createInstance(), context);
    assert.equal(res.status, "completed");

    const progressEvents = events.filter(
        (e): e is Extract<DriverTurnEvent, { type: "tool_progress" }> => e.type === "tool_progress",
    );
    assert.deepEqual(progressEvents, [
        { type: "tool_progress", callId: "cmd-1", chunk: "chunk-1\n" },
        { type: "tool_progress", callId: "cmd-1", chunk: "chunk-2\n" },
        { type: "tool_progress", callId: "mcp-1", chunk: "hi\n" },
    ]);

    const planEvents = events.filter(
        (e): e is Extract<DriverTurnEvent, { type: "plan_updated" }> => e.type === "plan_updated",
    );
    assert.equal(planEvents.length, 3);
    assert.deepEqual(planEvents[0]?.steps, [
        { id: "step-1", title: "Inspect CodexDriver", status: "done" },
        { id: "step-2", title: "Stream command output", status: "in_progress" },
        { id: "step-3", title: "Verify build", status: "pending" },
    ]);
    assert.deepEqual(planEvents[1]?.steps, [
        { id: "step-1", title: "Inspect CodexDriver", status: "done" },
        { id: "step-2", title: "Stream command output", status: "done" },
        { id: "step-3", title: "Verify build", status: "in_progress" },
    ]);
    assert.deepEqual(planEvents[2]?.steps, [
        { id: "p1", title: "Inspect CodexDriver", status: "done" },
        { id: "p2", title: "Stream command output", status: "done" },
        { id: "p3", title: "Verify build", status: "done" },
    ]);

    // Exec fallback mode todo_list item emission
    const execSpawner: ProcessSpawner = () => {
        const p = new FakeProcess({});
        queueMicrotask(() => {
            p.stdout.write(
                `${JSON.stringify({
                    type: "item.updated",
                    item: {
                        id: "todo-1",
                        type: "todo_list",
                        items: [
                            { text: "Step A", completed: true },
                            { text: "Step B", completed: false },
                        ],
                    },
                })}\n`,
            );
            p.stdout.write(
                `${JSON.stringify({
                    type: "item.completed",
                    item: { id: "msg-1", type: "agent_message", text: "Done." },
                })}\n`,
            );
            p.finish(0);
        });
        return p;
    };
    const execDriver = new CodexDriver({ spawner: execSpawner, baseEnv: { PATH: "/usr/bin" } });
    const execCtx = createContext({ thread: createThread({ id: "exec-plan-thr" }) });
    const execRes = await execDriver.runTurn(createInstance({ args: ["exec"] }), execCtx.context);
    assert.equal(execRes.status, "completed");
    const execPlanEvents = execCtx.events.filter(
        (e): e is Extract<DriverTurnEvent, { type: "plan_updated" }> => e.type === "plan_updated",
    );
    assert.equal(execPlanEvents.length, 1);
    assert.deepEqual(execPlanEvents[0]?.steps, [
        { id: "step-1", title: "Step A", status: "done" },
        { id: "step-2", title: "Step B", status: "pending" },
    ]);

    await driver.dispose();
    await execDriver.dispose();
});
