import assert from "node:assert/strict";
import test from "node:test";

import { secretRewriteInterfaceOperation } from "@portable-devshell/extension/secret";
import type { ToolCallRewriteInvocation } from "@portable-devshell/extension/toolcall";
import type { ControlConfig } from "@portable-devshell/shared";

import { ToolCallSecretRewrite } from "../../../../../../../src/extension/api/interface/secret/index.ts";
import { ContextSecretStore } from "../../../../../../../src/secret/Public.ts";

const signal = new AbortController().signal;
const tokenReference = "$" + "{SECRET:TOKEN}";
const otherReference = "$" + "{SECRET:OTHER}";
const inbound: ToolCallRewriteInvocation = {
    callId: "call-secret",
    direction: "inbound",
    value: {
        context: {
            ctxId: "ctx-secret",
            instance: "demo",
            source: "mcp",
        },
        kind: "call",
        payload: "echo " + tokenReference,
        toolName: "bash_run",
    },
};
const outbound: ToolCallRewriteInvocation = {
    ...inbound,
    direction: "outbound",
    value: {
        ...inbound.value,
        kind: "result",
        payload: "result",
    },
};

function config(instances: Array<{ env?: Record<string, string>; name: string }>): ControlConfig {
    return { instances } as unknown as ControlConfig;
}

test("ToolCall Secret interface follows the current rewritten instance and exposes only names used by the scope", async () => {
    let current = config([
        { env: { TOKEN: "first" }, name: "demo" },
        { env: { TOKEN: "second", OTHER: "value" }, name: "other" },
    ]);
    const secret = new ToolCallSecretRewrite(() => current);
    const scope = secret.scope("secret");

    assert.deepEqual(
        await scope.context(inbound, signal).requestInterface(secretRewriteInterfaceOperation, {
            names: ["TOKEN"],
        }),
        { TOKEN: "first" },
    );

    current = config([
        { env: { TOKEN: "changed" }, name: "demo" },
        { env: { TOKEN: "second", OTHER: "value" }, name: "other" },
    ]);
    assert.deepEqual(
        await scope.context(outbound, signal).requestInterface(secretRewriteInterfaceOperation),
        { TOKEN: "first", REDACTED_0: "changed" },
    );

    const otherInbound: ToolCallRewriteInvocation = {
        ...inbound,
        value: {
            ...inbound.value,
            context: { ...inbound.value.context, instance: "other" },
            payload: "echo " + otherReference,
        },
    };
    assert.deepEqual(
        await scope
            .context(otherInbound, signal)
            .requestInterface(secretRewriteInterfaceOperation, {
                names: ["OTHER"],
            }),
        { OTHER: "value" },
    );
});

test("ToolCall Secret interface rejects unsupported requests and names absent from the current value", async () => {
    const secret = new ToolCallSecretRewrite(() =>
        config([{ env: { TOKEN: "value", OTHER: "other" }, name: "demo" }]),
    );

    await assert.rejects(
        secret
            .scope("other")
            .context(inbound, signal)
            .requestInterface(secretRewriteInterfaceOperation, {
                names: ["TOKEN"],
            }),
        /Unsupported ToolCall rewrite interface operation/u,
    );
    await assert.rejects(
        secret.scope("secret").context(inbound, signal).requestInterface("secret.other"),
        /Unsupported ToolCall rewrite interface operation/u,
    );
    await assert.rejects(
        secret
            .scope("secret")
            .context(inbound, signal)
            .requestInterface(secretRewriteInterfaceOperation),
        /requires referenced secret names/u,
    );
    await assert.rejects(
        secret
            .scope("secret")
            .context(inbound, signal)
            .requestInterface(secretRewriteInterfaceOperation, {
                names: ["OTHER"],
            }),
        /not present in the current ToolCall payload/u,
    );
    await assert.rejects(
        secret
            .scope("secret")
            .context(outbound, signal)
            .requestInterface(secretRewriteInterfaceOperation, {
                names: ["TOKEN"],
            }),
        /outbound Secret rewrite does not accept input/u,
    );
});

test("ToolCall Secret interface masks snapshotted secrets if env is deleted or instance disappears on outbound, avoids REDACTED_0 collision, and preserves once secrets when inbound is unresolved", async () => {
    let current = config([
        { env: { REDACTED_0: "real-redacted-zero", TOKEN: "snap-secret" }, name: "demo" },
    ]);
    const store = new ContextSecretStore();
    store.set({
        bytes: Buffer.from("one-time-val"),
        ctxId: "ctx-secret",
        key: "ONCE_TOK",
        once: true,
        source: "cli",
    });
    const secret = new ToolCallSecretRewrite(() => current, store);

    // Instance disappears before outbound -> still masks snapshotted secret without throwing instanceNotFound.
    const scope = secret.scope("secret");
    await scope.context(inbound, signal).requestInterface(secretRewriteInterfaceOperation, {
        names: ["TOKEN"],
    });
    current = config([]);
    assert.deepEqual(
        await scope.context(outbound, signal).requestInterface(secretRewriteInterfaceOperation),
        { ONCE_TOK: "one-time-val", TOKEN: "snap-secret" },
    );

    // Rotated env never overwrites a real secret named REDACTED_0.
    current = config([
        { env: { REDACTED_0: "real-redacted-zero", TOKEN: "snap-secret" }, name: "demo" },
    ]);
    const collisionScope = secret.scope("secret");
    await collisionScope
        .context(
            {
                ...inbound,
                value: {
                    ...inbound.value,
                    payload: `echo ${"$"}{SECRET:TOKEN} ${"$"}{SECRET:REDACTED_0}`,
                },
            },
            signal,
        )
        .requestInterface(secretRewriteInterfaceOperation, { names: ["TOKEN", "REDACTED_0"] });
    current = config([
        { env: { REDACTED_0: "real-redacted-zero", TOKEN: "rotated-secret" }, name: "demo" },
    ]);
    assert.deepEqual(
        await collisionScope
            .context(outbound, signal)
            .requestInterface(secretRewriteInterfaceOperation),
        {
            ONCE_TOK: "one-time-val",
            REDACTED_0: "real-redacted-zero",
            REDACTED_1: "rotated-secret",
            TOKEN: "snap-secret",
        },
    );

    // Missing sibling secret or binary-in-UTF8 does not consume once secret.
    const partialInbound: ToolCallRewriteInvocation = {
        ...inbound,
        value: {
            ...inbound.value,
            payload: `echo ${"$"}{SECRET:ONCE_TOK} ${"$"}{SECRET:MISSING}`,
        },
    };
    await secret
        .scope("secret")
        .context(partialInbound, signal)
        .requestInterface(secretRewriteInterfaceOperation, {
            format: "v2",
            names: ["ONCE_TOK", "MISSING"],
        });
    assert.notEqual(store.resolveForRewrite("ctx-secret", "ONCE_TOK", "demo"), undefined);

    store.set({
        bytes: new Uint8Array([0, 1, 2, 3]),
        ctxId: "ctx-secret",
        key: "BIN_TOK",
        source: "cli",
    });
    const binaryConflictInbound: ToolCallRewriteInvocation = {
        ...inbound,
        value: {
            ...inbound.value,
            payload: `echo ${"$"}{SECRET:ONCE_TOK} ${"$"}{SECRET:BIN_TOK}`,
        },
    };
    await secret
        .scope("secret")
        .context(binaryConflictInbound, signal)
        .requestInterface(secretRewriteInterfaceOperation, {
            format: "v2",
            names: ["ONCE_TOK", "BIN_TOK"],
        });
    assert.notEqual(store.resolveForRewrite("ctx-secret", "ONCE_TOK", "demo"), undefined);

    // Valid inbound consumes once secret synchronously and atomically.
    const onceInbound: ToolCallRewriteInvocation = {
        ...inbound,
        value: {
            ...inbound.value,
            payload: `echo ${"$"}{SECRET:ONCE_TOK}`,
        },
    };
    await secret
        .scope("secret")
        .context(onceInbound, signal)
        .requestInterface(secretRewriteInterfaceOperation, {
            format: "v2",
            names: ["ONCE_TOK"],
        });
    assert.equal(store.resolveForRewrite("ctx-secret", "ONCE_TOK", "demo"), undefined);
});
