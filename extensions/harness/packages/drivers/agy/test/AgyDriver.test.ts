import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    AgyDriver,
    parseAgyModelsOutput,
    parseAgyUsageJsonOutput,
    parseAgyUsageTextOutput,
} from "../src/index.js";

describe("driver-agy", () => {
    it("exposes dedicated agy driver kind", () => {
        const driver = new AgyDriver();
        assert.equal(driver.kind, "agy");
    });

    it("parses and folds effort-suffixed models from agy models output", () => {
        const stdout = [
            "Fetching models...",
            "* gemini-3-pro-low   Gemini 3 Pro (low) (default)",
            "  gemini-3-pro-high  Gemini 3 Pro (high)",
            "  claude-sonnet-4-5  Claude Sonnet 4.5",
        ].join("\n");
        const models = parseAgyModelsOutput(stdout);
        assert.equal(models.length, 2);
        assert.equal(models[0]?.id, "gemini-3-pro");
        assert.deepEqual(models[0]?.reasoningLevels, ["low", "high"]);
        assert.equal(models[1]?.id, "claude-sonnet-4-5");
    });

    it("parses agy usage --json output", () => {
        const json = JSON.stringify({
            status: "SUCCESS",
            command: {
                name: "usage",
                data: {
                    email: "user@example.com",
                    groups: [
                        {
                            name: "Gemini models",
                            buckets: [
                                {
                                    id: "gemini-5h",
                                    window: "5h",
                                    remaining_fraction: 0.75,
                                    reset_time: "2027-01-01T00:00:00Z",
                                },
                            ],
                        },
                    ],
                },
            },
        });
        const snap = parseAgyUsageJsonOutput(json, "agy-acp", "2026-12-31T00:00:00Z");
        assert.ok(snap);
        assert.equal(snap.accountKey, "user@example.com");
        assert.equal(snap.authenticated, true);
        assert.equal(snap.windows.length, 1);
        assert.equal(snap.windows[0]?.usedPct, 25);
    });

    it("parses fallback text usage output", () => {
        const snap = parseAgyUsageTextOutput(
            "Gemini  5h  80%  2h",
            "agy-acp",
            "2026-12-31T00:00:00Z",
        );
        assert.equal(snap.authenticated, true);
        assert.equal(snap.windows[0]?.usedPct, 20);
    });
});
