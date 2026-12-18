import assert from "node:assert/strict";
import test from "node:test";
import type { ControlConfig } from "@portable-devshell/shared";
import { ToolCallSecretRewrite } from "../../../src/extension/api/interface/secret/index.ts";
import { ContextSecretStore } from "../../../src/secret/Public.ts";

const SEC = `$` + `{SECRET:`;
const SECB64 = `$` + `{SECRET_B64:`;

test("ContextSecretStore isolates by ctxId, validates limits, wipes on delete/clear, and expires by TTL", () => {
    let now = 1_000;
    const store = new ContextSecretStore({
        maxEntriesPerContext: 2,
        maxEntryBytes: 16,
        maxTotalBytes: 24,
        now: () => now,
    });

    assert.throws(
        () => store.set({ bytes: Buffer.from("abc"), ctxId: "", key: "A", source: "cli" }),
        {
            code: "secret.contextRequired",
        },
    );
    assert.throws(
        () =>
            store.set({ bytes: Buffer.from("abc"), ctxId: "ctx-1", key: "bad key", source: "cli" }),
        {
            code: "secret.invalidKey",
        },
    );
    assert.throws(
        () => store.set({ bytes: new Uint8Array(17), ctxId: "ctx-1", key: "BIG", source: "cli" }),
        {
            code: "secret.tooLarge",
        },
    );

    const summary = store.set({
        bytes: Buffer.from("top-secret-1"),
        ctxId: "ctx-1",
        key: "TOKEN",
        source: "stdin",
        ttlSec: 10,
    });
    assert.equal(summary.key, "TOKEN");
    assert.equal(summary.bytes, 12);
    assert.equal(summary.expiresAtMs, 11_000);

    assert.deepEqual(store.list("ctx-2"), []);
    assert.equal(store.resolveForRewrite("ctx-2", "TOKEN", "inst-a"), undefined);

    store.set({ bytes: Buffer.from("123456"), ctxId: "ctx-1", key: "SECOND", source: "cli" });
    assert.throws(
        () => store.set({ bytes: Buffer.from("x"), ctxId: "ctx-1", key: "THIRD", source: "cli" }),
        { code: "secret.contextLimitExceeded" },
    );

    now = 11_000;
    assert.equal(store.resolveForRewrite("ctx-1", "TOKEN", "inst-a"), undefined);
    assert.deepEqual(
        store.list("ctx-1").map((e) => e.key),
        ["SECOND"],
    );

    store.clearContext("ctx-1");
    assert.deepEqual(store.list("ctx-1"), []);
});

test("ContextSecretStore respects instance restriction and --once consumption", () => {
    const store = new ContextSecretStore();
    store.set({
        bytes: Buffer.from("one-shot-secret"),
        ctxId: "ctx-1",
        instance: "inst-a",
        key: "ONCE_KEY",
        once: true,
        source: "webui",
    });

    assert.equal(store.resolveForRewrite("ctx-1", "ONCE_KEY", "inst-b"), undefined);
    const resolved = store.resolveForRewrite("ctx-1", "ONCE_KEY", "inst-a");
    assert.equal(resolved?.utf8, "one-shot-secret");
    assert.equal(resolved?.once, true);

    store.consumeOnce("ctx-1", "ONCE_KEY");
    assert.equal(store.resolveForRewrite("ctx-1", "ONCE_KEY", "inst-a"), undefined);
});

test("ToolCallSecretRewrite prefers ctxId over instance env, consumes --once while masking outbound, and includes active ctxId secrets", async () => {
    const store = new ContextSecretStore();
    store.set({
        bytes: Buffer.from("ctx-override-secret"),
        ctxId: "ctx-1",
        key: "API_KEY",
        once: true,
        source: "cli",
    });
    store.set({
        bytes: Buffer.from("passive-active-secret"),
        ctxId: "ctx-1",
        key: "PASSIVE_KEY",
        source: "cli",
    });

    const config = () =>
        ({
            instances: [
                {
                    env: { API_KEY: "static-env-value", STATIC_ONLY: "static-secret" },
                    name: "inst-a",
                },
            ],
        }) as unknown as ControlConfig;

    const rewrite = new ToolCallSecretRewrite(config, store);
    const scope = rewrite.scope("secret");
    const signal = new AbortController().signal;

    const inboundContext = scope.context(
        {
            callId: "call-1",
            direction: "inbound",
            value: {
                context: { ctxId: "ctx-1", instance: "inst-a", source: "mcp" },
                kind: "call",
                payload: { command: `echo ${SEC}API_KEY} ${SECB64}STATIC_ONLY}` },
                toolName: "bash_run",
            },
        },
        signal,
    );

    const inbound = (await inboundContext.requestInterface("secret.environment", {
        format: "v2",
        names: ["API_KEY", "STATIC_ONLY"],
    })) as Record<string, { base64: string; utf8?: string }>;

    assert.equal(inbound.API_KEY?.utf8, "ctx-override-secret");
    assert.equal(inbound.STATIC_ONLY?.utf8, "static-secret");
    assert.equal(store.resolveForRewrite("ctx-1", "API_KEY", "inst-a"), undefined);

    const outboundContext = scope.context(
        {
            callId: "call-1",
            direction: "outbound",
            value: {
                context: { ctxId: "ctx-1", instance: "inst-a", source: "mcp" },
                kind: "result",
                payload: { stdout: "ctx-override-secret passive-active-secret" },
                toolName: "bash_run",
            },
        },
        signal,
    );
    const outbound = (await outboundContext.requestInterface("secret.environment", {
        format: "v2",
    })) as Record<string, { base64: string; utf8?: string }>;

    assert.equal(outbound.API_KEY?.utf8, "ctx-override-secret");
    assert.equal(outbound.PASSIVE_KEY?.utf8, "passive-active-secret");
    assert.equal(outbound.STATIC_ONLY?.utf8, "static-secret");
});
