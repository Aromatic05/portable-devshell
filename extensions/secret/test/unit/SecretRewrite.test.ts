import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    ToolCallRewriteContext,
    ToolCallRewriteInvocation,
} from "@portable-devshell/extension/toolcall";

import {
    createSecretMasker,
    createSecretRewrite,
} from "../../src/builtin/rewrite/SecretRewrite.ts";

const signal = new AbortController().signal;

function invocation(
    direction: "inbound" | "outbound",
    payload: ExtensionJsonValue,
): ToolCallRewriteInvocation {
    return {
        callId: "call-secret",
        direction,
        value: {
            context: {
                ctxId: "ctx-secret",
                instance: "demo",
                source: "mcp",
            },
            kind: direction === "inbound" ? "call" : "result",
            payload,
            toolName: "bash_run",
        },
    };
}

function createPayloadRewrite() {
    const rewrite = createSecretRewrite();
    return async (
        input: ToolCallRewriteInvocation,
        context: ToolCallRewriteContext,
    ): Promise<ExtensionJsonValue> => (await rewrite(input, context)).payload;
}

function rewriteContext(environment: Record<string, string>) {
    const calls: unknown[] = [];
    const used = new Set<string>();
    return {
        calls,
        context: {
            signal,
            async requestInterface(operation: string, input?: unknown) {
                calls.push({ input, operation });
                if (input !== undefined) {
                    const names = (input as { names: string[] }).names;
                    const selected: Record<string, string> = {};
                    for (const name of names) {
                        const value = environment[name];
                        if (value === undefined) continue;
                        selected[name] = value;
                        used.add(name);
                    }
                    return selected;
                }
                return Object.fromEntries(
                    [...used]
                        .filter((name) => environment[name] !== undefined)
                        .map((name) => [name, environment[name]!]),
                );
            },
        },
    };
}

test("Secret rewrite preserves the ToolCall value while rewriting payload", async () => {
    const rewrite = createSecretRewrite();
    const host = rewriteContext({ TOKEN: "real-token" });
    const reference = "$" + "{SECRET:TOKEN}";
    const input = invocation("inbound", `echo ${reference}`);
    const result = await rewrite(input, host.context);

    assert.equal(result.payload, "echo real-token");
    assert.deepEqual(result.context, input.value.context);
    assert.equal(result.toolName, input.value.toolName);
});

test("Secret rewrite requests and expands only references present in inbound text", async () => {
    const rewrite = createPayloadRewrite();
    const host = rewriteContext({
        GITHUB_TOKEN: "real-github-token",
        OPENAI_API_KEY: "real-openai-key",
        NO_COLOR: "1",
    });

    assert.equal(
        await rewrite(
            invocation(
                "inbound",
                "curl -H 'Token: ${SECRET:GITHUB_TOKEN}' --key ${SECRET:OPENAI_API_KEY}",
            ),
            host.context,
        ),
        "curl -H 'Token: real-github-token' --key real-openai-key",
    );
    assert.deepEqual(host.calls, [
        {
            input: { names: ["GITHUB_TOKEN", "OPENAI_API_KEY"] },
            operation: "secret.environment",
        },
    ]);
});

test("Secret rewrite masks only secrets resolved inbound and leaves ordinary env values untouched", async () => {
    const rewrite = createPayloadRewrite();
    const host = rewriteContext({
        LONG: "token-value",
        SHORT: "token",
        NO_COLOR: "1",
        LANG: "C",
    });

    assert.equal(
        await rewrite(invocation("inbound", "echo ${SECRET:LONG} ${SECRET:SHORT}"), host.context),
        "echo token-value token",
    );
    assert.equal(
        await rewrite(
            invocation("outbound", "1 C token-value token ${SECRET:SHORT} token-value"),
            host.context,
        ),
        "1 C ${SECRET:LONG} ${SECRET:SHORT} ${SECRET:SHORT} ${SECRET:LONG}",
    );
});

test("Secret rewrite picks a deterministic canonical key when referenced env names share one value", async () => {
    const rewrite = createPayloadRewrite();
    const host = rewriteContext({
        Z_TOKEN: "same-value",
        A_TOKEN: "same-value",
    });

    await rewrite(invocation("inbound", "${SECRET:Z_TOKEN} ${SECRET:A_TOKEN}"), host.context);
    assert.equal(
        await rewrite(invocation("outbound", "same-value"), host.context),
        "${SECRET:A_TOKEN}",
    );
});

test("Secret rewrite does not let an unknown placeholder shield a resolved raw secret", async () => {
    const rewrite = createPayloadRewrite();
    const host = rewriteContext({ TOKEN: "real-token" });

    await rewrite(invocation("inbound", "echo ${SECRET:TOKEN}"), host.context);
    const result = await rewrite(
        invocation("outbound", "${SECRET:real-token} real-token"),
        host.context,
    );
    assert.equal(typeof result, "string");
    assert.equal((result as string).includes("real-token"), false);
});

test("Secret rewrite rejects an inbound reference missing from the current instance env", async () => {
    const rewrite = createPayloadRewrite();
    const host = rewriteContext({ GITHUB_TOKEN: "real-github-token" });

    await assert.rejects(
        async () => await rewrite(invocation("inbound", "echo ${SECRET:MISSING}"), host.context),
        /Secret MISSING is not configured in instance demo env/u,
    );
});

test(
    "Secret rewrite isolates concurrent calls across contexts while one lookup is stalled",
    { timeout: 5_000 },
    async () => {
        const rewrite = createSecretRewrite();
        const first = rewriteContext({ TOKEN: "fixture-alpha" });
        const second = rewriteContext({ TOKEN: "fixture-beta" });
        const entered = deferred();
        const release = deferred();
        const pendingContext = {
            ...first.context,
            async requestInterface(operation: string, input?: unknown) {
                entered.resolve();
                await release.promise;
                return await first.context.requestInterface(operation, input);
            },
        };
        const a = invocation("inbound", {
            command: "${SECRET:TOKEN}",
            nested: ["${SECRET:TOKEN}", 7],
        });
        const b = invocation("inbound", { command: "${SECRET:TOKEN}" });
        const inputA = {
            ...a,
            callId: "call-alpha",
            value: { ...a.value, context: { ...a.value.context, ctxId: "ctx-alpha" } },
        };
        const inputB = {
            ...b,
            callId: "call-beta",
            value: {
                ...b.value,
                context: { ...b.value.context, ctxId: "ctx-beta", instance: "other-instance" },
            },
        };
        const pending = rewrite(inputA, pendingContext);
        await entered.promise;
        const expandedB = await rewrite(inputB, second.context);
        assert.deepEqual(expandedB.payload, { command: "fixture-beta" });
        release.resolve();
        const expandedA = await pending;
        assert.deepEqual(expandedA.payload, {
            command: "fixture-alpha",
            nested: ["fixture-alpha", 7],
        });
        const [maskedA, maskedB] = await Promise.all([
            rewrite(
                {
                    ...inputA,
                    direction: "outbound",
                    value: {
                        ...inputA.value,
                        kind: "result",
                        payload: "fixture-alpha fixture-beta",
                    },
                },
                first.context,
            ),
            rewrite(
                {
                    ...inputB,
                    direction: "outbound",
                    value: {
                        ...inputB.value,
                        kind: "result",
                        payload: "fixture-alpha fixture-beta",
                    },
                },
                second.context,
            ),
        ]);
        assert.equal(maskedA.payload, "${SECRET:TOKEN} fixture-beta");
        assert.equal(maskedB.payload, "fixture-alpha ${SECRET:TOKEN}");
        assert.deepEqual(expandedA.context, inputA.value.context);
        assert.deepEqual(expandedB.context, inputB.value.context);
        assert.deepEqual(inputA.value.payload, {
            command: "${SECRET:TOKEN}",
            nested: ["${SECRET:TOKEN}", 7],
        });
    },
);

function deferred(): { promise: Promise<void>; resolve(): void } {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

test("Secret rewrite masks trailing-newline trimmed secrets and object keys in outbound payloads", async () => {
    const rewrite = createPayloadRewrite();
    const host = rewriteContext({
        FILE_KEY: "file-secret-token\n",
        CRLF_KEY: "crlf-secret-token\r\n",
        TINY_KEY: "abc\n",
    });

    await rewrite(
        invocation("inbound", "${SECRET:FILE_KEY} ${SECRET:CRLF_KEY} ${SECRET:TINY_KEY}"),
        host.context,
    );
    const masked = await rewrite(
        invocation("outbound", {
            "key-file-secret-token": "trimmed file-secret-token and crlf-secret-token",
            nested: {
                "crlf-secret-token": ["file-secret-token\n", "abc", "abc\n"],
            },
        }),
        host.context,
    );
    assert.deepEqual(masked, {
        "key-${SECRET:FILE_KEY}": "trimmed ${SECRET:FILE_KEY} and ${SECRET:CRLF_KEY}",
        nested: {
            "${SECRET:CRLF_KEY}": ["${SECRET:FILE_KEY}", "abc", "${SECRET:TINY_KEY}"],
        },
    });
    const masker = createSecretMasker({ A: "alpha-secret", B: "beta-secret" });
    assert.equal(masker("alpha-secret and beta-secret"), "${SECRET:A} and ${SECRET:B}");
    assert.equal(masker("${SECRET:A} alpha-secret"), "${SECRET:A} ${SECRET:A}");
});
