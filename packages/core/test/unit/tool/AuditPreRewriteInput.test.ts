import assert from "node:assert/strict";
import test from "node:test";
import { round4Target } from "./Round4Harness.ts";
import { durableCalls } from "./Round6AuditFixture.ts";

const PLACEHOLDER = `$` + `{SECRET:API_TOKEN}`;
const SECRET_VALUE = "sk-super-secret-audit-regression-98765";

test(
    "audit persists pre-rewrite input so expanded secrets never reach audit storage",
    { timeout: 10_000 },
    async (t) => {
        const h = await round4Target();
        t.after(() => h.close());

        let observedInput: unknown;
        h.runtime.hooks.registerExecute("echo_secret", async (_id, input) => {
            observedInput = input;
            return { echoed: "ok" };
        });

        h.runtime.hooks.registerContributor(() => ({
            release() {},
            rewrites: [
                {
                    hook: "100-secret-mask",
                    id: "secret",
                    rewrite(input) {
                        if (input.direction === "inbound" && input.value.kind === "call") {
                            const payload = input.value.payload as Record<string, string>;
                            return {
                                ...input.value,
                                payload: {
                                    command: payload.command!.replace(PLACEHOLDER, SECRET_VALUE),
                                },
                            };
                        }
                        return input.value;
                    },
                },
            ],
        }));

        const result = await h.runtime.api.call(
            "round4",
            "echo_secret",
            { command: `curl -H "Authorization: Bearer ${PLACEHOLDER}" https://example.com` },
            { source: "cli", ctxId: "audit-pre-rewrite-ctx" },
        );

        assert.deepEqual(result, { echoed: "ok" });
        assert.deepEqual(observedInput, {
            command: `curl -H "Authorization: Bearer ${SECRET_VALUE}" https://example.com`,
        });

        const [record] = await durableCalls(h);
        assert.ok(record);
        assert.equal(record.status, "completed");
        assert.equal(JSON.stringify(record.input).includes(SECRET_VALUE), false);
        assert.equal(JSON.stringify(record.input).includes(PLACEHOLDER), true);
        assert.equal((record.inputSummary ?? "").includes(SECRET_VALUE), false);
    },
);
