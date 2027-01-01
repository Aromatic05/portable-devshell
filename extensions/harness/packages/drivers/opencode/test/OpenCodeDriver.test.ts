import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    buildOpenCodeCliArgs,
    isOpenCodeIsolatedEnv,
    OpenCodeDriver,
    parseOpenCodeAuthListOutput,
    parseOpenCodeModelsOutput,
} from "../src/index.js";

describe("driver-opencode", () => {
    it("exposes dedicated opencode driver kind", () => {
        const driver = new OpenCodeDriver();
        assert.equal(driver.kind, "opencode");
    });

    it("injects --standalone when XDG isolation env vars are present", () => {
        assert.equal(isOpenCodeIsolatedEnv({}), false);
        assert.equal(isOpenCodeIsolatedEnv({ XDG_CONFIG_HOME: "/tmp/oc/config" }), true);
        assert.deepEqual(buildOpenCodeCliArgs(["acp"], ["acp"], {}), ["acp"]);
        assert.deepEqual(
            buildOpenCodeCliArgs(["acp"], ["acp"], { XDG_CONFIG_HOME: "/tmp/oc/config" }),
            ["acp"],
        );
        assert.deepEqual(
            buildOpenCodeCliArgs(["models"], undefined, { XDG_DATA_HOME: "/tmp/oc/data" }),
            ["models", "--standalone"],
        );
    });

    it("parses opencode models output into provider/model entries", () => {
        const stdout = [
            "deepseek/deepseek-v4-pro",
            "openai/gpt-6.2-sol",
            "opencode-go/claude-haiku-5-5",
            "openai/gpt-6.2-sol",
        ].join("\n");
        const models = parseOpenCodeModelsOutput(stdout);
        assert.equal(models.length, 3);
        assert.equal(models[0]?.id, "deepseek/deepseek-v4-pro");
        assert.equal(models[0]?.name, "deepseek-v4-pro (deepseek)");
        assert.equal(models[2]?.id, "opencode-go/claude-haiku-5-5");
    });

    it("parses opencode auth list output", () => {
        const stdout = [
            "OpenCode Go           API key                     stored",
            "DeepSeek              DEEPSEEK_API_KEY            environment",
            "OpenAI                OAuth                       stored",
        ].join("\n");
        const entries = parseOpenCodeAuthListOutput(stdout);
        assert.equal(entries.length, 3);
        assert.deepEqual(entries[0], {
            provider: "OpenCode Go",
            method: "API key",
            source: "stored",
        });
    });
});
