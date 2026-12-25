import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
    DriverCapabilities,
    DriverInstanceConfig,
} from "@portable-devshell/harness-contracts";

import {
    AMBIENT_CREDENTIAL_ENV_KEYS,
    assertCapabilities,
    DriverCapabilityError,
    DriverRegistry,
    stripAmbientCredentials,
    type DriverHealthStatus,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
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
            OPENAI_API_KEY: "sk-openai-secret",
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
