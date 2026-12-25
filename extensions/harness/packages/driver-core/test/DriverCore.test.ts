import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import type {
    DriverCapabilities,
    DriverInstanceConfig,
    DriverUsageLimits,
    ModelDescriptor,
} from "@portable-devshell/harness-contracts";

import {
    AMBIENT_CREDENTIAL_ENV_KEYS,
    asBoolean,
    asNumber,
    assertCapabilities,
    asString,
    DriverCapabilityError,
    DriverRegistry,
    isRecord,
    JsonRpcError,
    probeCliBinary,
    StdioJsonRpcClient,
    stripAmbientCredentials,
    terminateChildProcess,
    toJsonValue,
    type DriverHealthStatus,
    type DriverTurnContext,
    type DriverTurnEvent,
    type DriverTurnResult,
    type EngineDriver,
    type ManagedChildProcess,
} from "../src/index.js";

function createFakeDriver(
    kind: EngineDriver["kind"],
    overrides: Partial<DriverCapabilities> = {},
    onDispose?: () => void,
): EngineDriver {
    const capabilities: DriverCapabilities = {
        streaming: true,
        thinking: false,
        resume: false,
        steer: false,
        followUp: true,
        fork: false,
        rollbackConversation: false,
        approvalInterception: false,
        mcpInjection: false,
        disableBuiltinTools: false,
        modelSelection: true,
        ...overrides,
    };

    return {
        kind,
        capabilities,
        async probe(_instance: DriverInstanceConfig): Promise<DriverHealthStatus> {
            return { available: true };
        },
        async runTurn(
            _instance: DriverInstanceConfig,
            _context: DriverTurnContext,
        ): Promise<DriverTurnResult> {
            return { status: "completed", assistantText: "ok" };
        },
        async dispose(): Promise<void> {
            onDispose?.();
        },
    };
}

describe("DriverRegistry", () => {
    it("registers, retrieves, lists, and disposes drivers", async () => {
        const registry = new DriverRegistry();
        let disposedCount = 0;

        const nativeDriver = createFakeDriver("native", { steer: true }, () => {
            disposedCount += 1;
        });
        const claudeDriver = createFakeDriver("claude", { mcpInjection: true }, () => {
            disposedCount += 1;
        });

        registry.register(nativeDriver).register(claudeDriver);

        assert.equal(registry.has("native"), true);
        assert.equal(registry.has("codex"), false);
        assert.equal(registry.get("native"), nativeDriver);
        assert.equal(registry.require("claude"), claudeDriver);
        assert.deepEqual(
            registry.list().map((driver) => driver.kind),
            ["native", "claude"],
        );

        assert.throws(() => registry.require("codex"), /No engine driver registered/);

        assert.equal(registry.unregister("claude"), true);
        assert.equal(registry.unregister("claude"), false);
        assert.equal(registry.list().length, 1);

        await registry.disposeAll();
        assert.equal(disposedCount, 1);
        assert.equal(registry.list().length, 0);
    });

    it("enforces required driver capabilities via array or partial object", () => {
        const driver = createFakeDriver("codex", {
            streaming: true,
            resume: true,
            rollbackConversation: false,
            disableBuiltinTools: false,
        });

        assert.doesNotThrow(() => assertCapabilities(driver, ["streaming", "resume"]));
        assert.doesNotThrow(() =>
            assertCapabilities(driver, { streaming: true, rollbackConversation: false }),
        );

        assert.throws(
            () => assertCapabilities(driver, ["streaming", "rollbackConversation", "steer"]),
            (error: unknown) => {
                assert.ok(error instanceof DriverCapabilityError);
                assert.equal(error.driverKind, "codex");
                assert.deepEqual(error.missingCapabilities, ["rollbackConversation", "steer"]);
                return true;
            },
        );

        assert.throws(
            () =>
                assertCapabilities(driver, {
                    disableBuiltinTools: true,
                    fork: true,
                }),
            (error: unknown) => {
                assert.ok(error instanceof DriverCapabilityError);
                assert.deepEqual(error.missingCapabilities, ["disableBuiltinTools", "fork"]);
                return true;
            },
        );
    });
});

describe("stripAmbientCredentials", () => {
    it("strips all ambient provider secrets by default without mutating source env", () => {
        const sourceEnv: Record<string, string | undefined> = {
            PATH: "/usr/bin:/bin",
            HOME: "/home/dev",
            ANTHROPIC_API_KEY: "sk-ant-secret",
            ANTHROPIC_AUTH_TOKEN: "ant-auth-secret",
            ANTHROPIC_BASE_URL: "https://proxy.anthropic.local",
            CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
            OPENAI_API_KEY: "sk-openai-secret",
            OPENAI_BASE_URL: "https://proxy.openai.local",
            CODEX_API_KEY: "codex-secret",
            GEMINI_API_KEY: "gemini-secret",
            GOOGLE_API_KEY: "google-secret",
            OPENROUTER_API_KEY: "or-secret",
            DEEPSEEK_API_KEY: "ds-secret",
            UNDEFINED_VAR: undefined,
        };

        const sanitized = stripAmbientCredentials(sourceEnv);

        assert.deepEqual(sanitized, {
            PATH: "/usr/bin:/bin",
            HOME: "/home/dev",
        });
        for (const key of AMBIENT_CREDENTIAL_ENV_KEYS) {
            assert.equal(key in sanitized, false);
        }
        assert.equal(sourceEnv.OPENAI_API_KEY, "sk-openai-secret");
    });

    it("preserves only explicitly allowed credential keys", () => {
        const sourceEnv: Record<string, string | undefined> = {
            PATH: "/usr/bin",
            ANTHROPIC_API_KEY: "sk-ant-secret",
            OPENAI_API_KEY: "sk-openai-secret",
            GEMINI_API_KEY: "gemini-secret",
        };

        const sanitized = stripAmbientCredentials(sourceEnv, ["OPENAI_API_KEY"]);

        assert.deepEqual(sanitized, {
            PATH: "/usr/bin",
            OPENAI_API_KEY: "sk-openai-secret",
        });
    });
});

class MockChildProcess extends EventEmitter implements ManagedChildProcess {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly pid = 9999;
    killed = false;
    exitCode: number | null = null;
    readonly signals: Array<NodeJS.Signals | number | undefined> = [];
    private readonly exitOnTerm: boolean;

    constructor(exitOnTerm = false) {
        super();
        this.exitOnTerm = exitOnTerm;
    }

    kill(signal?: NodeJS.Signals | number): boolean {
        this.killed = true;
        this.signals.push(signal);
        if (signal === "SIGKILL" || (this.exitOnTerm && signal === "SIGTERM")) {
            this.finish(null, typeof signal === "string" ? signal : "SIGTERM");
        }
        return true;
    }

    finish(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
        this.exitCode = code;
        this.stdout.end();
        this.stderr.end();
        this.emit("exit", code, signal);
        this.emit("close", code, signal);
    }
}

describe("Process utilities", () => {
    it("escalates SIGTERM to SIGKILL after graceMs when child stays alive", async () => {
        const stubborn = new MockChildProcess(false);
        terminateChildProcess(stubborn, 20);
        assert.deepEqual(stubborn.signals, ["SIGTERM"]);
        await new Promise((r) => setTimeout(r, 40));
        assert.deepEqual(stubborn.signals, ["SIGTERM", "SIGKILL"]);
    });

    it("does not send SIGKILL when child exits on SIGTERM", async () => {
        const cooperative = new MockChildProcess(true);
        terminateChildProcess(cooperative, 20);
        await new Promise((r) => setTimeout(r, 40));
        assert.deepEqual(cooperative.signals, ["SIGTERM"]);
    });

    it("decodes split multi-byte UTF-8 chunks in probeCliBinary", async () => {
        const versionBytes = Buffer.from("v1.0-你好\n", "utf8");
        const status = await probeCliBinary(
            () => {
                const proc = new MockChildProcess(true);
                queueMicrotask(() => {
                    proc.stdout.write(versionBytes.subarray(0, 6));
                    proc.stdout.write(versionBytes.subarray(6));
                    proc.finish(0);
                });
                return proc;
            },
            "fake-cli",
            {},
            { timeoutMs: 500 },
        );
        assert.equal(status.available, true);
        assert.equal(status.version, "v1.0-你好");
    });
});

describe("StdioJsonRpcClient & JsonUtils", () => {
    it("decodes split multi-byte UTF-8 JSON-RPC messages and rejects unknown server methods with -32601", async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const written: Record<string, unknown>[] = [];
        let stdinBuf = "";
        stdin.on("data", (chunk: Buffer | string) => {
            stdinBuf += chunk.toString("utf8");
            let idx = stdinBuf.indexOf("\n");
            while (idx !== -1) {
                const line = stdinBuf.slice(0, idx).trim();
                stdinBuf = stdinBuf.slice(idx + 1);
                if (line) {
                    written.push(JSON.parse(line) as Record<string, unknown>);
                }
                idx = stdinBuf.indexOf("\n");
            }
        });

        const rpc = new StdioJsonRpcClient(stdin, stdout, 1_000);
        const notifications: Array<{ method: string; params: unknown }> = [];
        rpc.setNotificationHandler((method, params) => {
            notifications.push({ method, params });
        });
        rpc.setRequestHandler(async (method) => {
            if (method === "known/ping") return { ok: true };
            throw new JsonRpcError(-32601, `Method not found: ${method}`);
        });

        const notifBytes = Buffer.from(
            `${JSON.stringify({ jsonrpc: "2.0", method: "msg/delta", params: { text: "你好世界🚀" } })}\n`,
            "utf8",
        );
        // Split right in the middle of a multi-byte UTF-8 sequence.
        const splitAt = notifBytes.indexOf(Buffer.from("你", "utf8")) + 1;
        stdout.write(notifBytes.subarray(0, splitAt));
        stdout.write(notifBytes.subarray(splitAt));

        stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: "srv-1", method: "unknown/method", params: {} })}\n`,
        );

        await new Promise((r) => setTimeout(r, 20));
        rpc.close();

        assert.deepEqual(notifications, [{ method: "msg/delta", params: { text: "你好世界🚀" } }]);
        const errReply = written.find((entry) => entry.id === "srv-1");
        assert.ok(errReply);
        const errObj = errReply.error as { code: number; message: string };
        assert.equal(errObj.code, -32601);
        assert.match(errObj.message, /unknown\/method/);
    });

    it("provides shared JSON type guards and conversion helpers", () => {
        assert.equal(isRecord({ a: 1 }), true);
        assert.equal(isRecord([]), false);
        assert.equal(isRecord(null), false);
        assert.equal(asString("ok"), "ok");
        assert.equal(asString(42), undefined);
        assert.equal(asNumber(3.14), 3.14);
        assert.equal(asNumber(Number.NaN), undefined);
        assert.equal(asBoolean(false), false);
        assert.equal(asBoolean("false"), undefined);
        assert.deepEqual(toJsonValue({ a: 1, b: undefined, c: [true, null] }), {
            a: 1,
            c: [true, null],
        });
    });

    it("supports extended driver health, usage, metadata discovery, and optional probe methods", async () => {
        const sampleLimits: DriverUsageLimits = {
            checkedAt: "2026-12-25T15:00:00.000Z",
            source: "active_probe",
            windows: [
                {
                    id: "weekly",
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 25,
                    remainingPercent: 75,
                },
            ],
        };
        const sampleModels: readonly ModelDescriptor[] = [
            { id: "model-x", contextWindow: 200_000, reasoningLevels: ["low", "high", "max"] },
        ];
        const extendedDriver: EngineDriver = {
            ...createFakeDriver("claude"),
            async probe(): Promise<DriverHealthStatus> {
                return {
                    available: true,
                    installed: true,
                    status: "ready",
                    auth: { status: "authenticated", label: "Claude CLI" },
                    skills: [{ name: "review", description: "Review code", source: "skill" }],
                    usageLimits: sampleLimits,
                };
            },
            async refreshModels(): Promise<readonly ModelDescriptor[]> {
                return sampleModels;
            },
            async probeUsage(): Promise<DriverUsageLimits> {
                return sampleLimits;
            },
        };

        const instance: DriverInstanceConfig = {
            id: "claude-1",
            name: "Claude",
            driver: "claude",
            enabled: true,
        };
        const health = await extendedDriver.probe(instance);
        assert.equal(health.installed, true);
        assert.equal(health.status, "ready");
        assert.equal(health.auth?.status, "authenticated");
        assert.equal(health.skills?.length, 1);
        assert.equal(health.usageLimits?.windows[0]?.remainingPercent, 75);

        const refreshed = await extendedDriver.refreshModels?.(instance);
        assert.deepEqual(refreshed, sampleModels);
        const usage = await extendedDriver.probeUsage?.(instance);
        assert.deepEqual(usage, sampleLimits);

        const events: DriverTurnEvent[] = [
            { type: "rate_limit_update", limits: sampleLimits },
            {
                type: "driver_metadata_discovered",
                models: sampleModels,
                modes: ["plan", "supervised"],
                commands: [{ name: "compact", description: "Compact", source: "provider" }],
                contextWindow: 1_000_000,
            },
        ];
        assert.equal(events[0]?.type, "rate_limit_update");
        assert.equal(events[1]?.type, "driver_metadata_discovered");
    });
});
