import assert from "node:assert/strict";
import test from "node:test";
import { controlErrorCodes, type JsonValue } from "@portable-devshell/shared";
import type {
    CodeExecutionPrincipal,
    CodeObjectDescriptor,
    CodeObjectProvider,
} from "../../../src/object/Api.ts";
import { validateMethodCallInput } from "../../../src/object/core/Projection.ts";
import { CodeService } from "../../../src/object/sandbox/Eval.ts";
import { QuickJsModuleCache } from "../../../src/object/sandbox/ModuleCache.ts";
import {
    emitCodeModeLarkGrammar,
    emitObjectDts,
    emitOverviewDts,
} from "../../../src/object/schema/Emit.ts";

const NATIVE: CodeExecutionPrincipal = {
    audience: "native",
    instance: "box-a",
    localOwner: true,
    requestId: "req-native",
    workspace: "/repo",
};

function makeEchoProvider(events: string[] = []): CodeObjectProvider {
    const desc: CodeObjectDescriptor = {
        callable: true,
        handleMethods: [
            {
                audiences: ["native", "model"],
                inputSchema: {
                    additionalProperties: false,
                    properties: { text: { type: "string" } },
                    required: ["text"],
                    type: "object",
                },
                name: "say",
                summary: "Echo text through handle.",
            },
        ],
        id: "echo",
        methods: [
            {
                audiences: ["native", "model"],
                inputSchema: {
                    additionalProperties: false,
                    properties: {
                        count: { type: "integer" },
                        text: { type: "string" },
                    },
                    required: ["text"],
                    type: "object",
                },
                name: "ping",
                outputSchema: {
                    properties: { reply: { type: "string" } },
                    required: ["reply"],
                    type: "object",
                },
                summary: "Echo a string.",
            },
            {
                audiences: ["native"],
                inputSchema: { additionalProperties: false, properties: {}, type: "object" },
                name: "adminOnly",
                summary: "Native-only method.",
            },
        ],
        requiresWorkspace: true,
        scopeLevel: "instance",
        summary: "Echo test namespace.",
    };
    let seq = 0;
    return {
        describe: () => [desc],
        describeGlobal: () => [desc],
        invoke: async (_obj, method, input): Promise<JsonValue> => {
            events.push(`invoke:${method}`);
            if (method === "ping") {
                const rec = input as { count?: number; text: string };
                return { reply: rec.text.repeat(rec.count ?? 1) };
            }
            return { ok: true };
        },
        openHandle: async (_obj, target) => {
            const id = `h-${++seq}`;
            events.push(`open:${id}:${JSON.stringify(target)}`);
            return {
                close: async () => {
                    events.push(`close:${id}`);
                },
                invoke: async (method, input) => {
                    events.push(`handle:${id}:${method}`);
                    return { id, text: (input as { text: string }).text };
                },
            };
        },
    };
}

test("code_eval.describe and devshell.help resolve qualified methods and handle methods", async () => {
    const code = new CodeService({ providers: [makeEchoProvider()] });
    const describe = (target: string) => code.describe({ target }, NATIVE).dts;
    const ping = describe("echo.ping");
    assert.match(ping, /function ping\(/u);
    assert.equal(describe("devshell.echo.ping"), ping);
    assert.equal(describe("devshell.echo"), describe("echo"));
    const say = describe("devshell.echo.say");
    assert.match(say, /^interface EchoHandle \{.*say\(/su);
    assert.equal(describe("echo.say"), say);
    const help = await code.eval(
        { source: 'devshell.help("devshell.echo.say")' },
        { principal: NATIVE },
    );
    assert.equal(help.value, say);
});

test("QuickJS sandbox evaluates sync, top-level await, object literals, logs, and rejects non-JSON", async () => {
    const code = new CodeService({ providers: [makeEchoProvider()] });
    const streamed: string[] = [];

    const objRes = await code.eval({ source: '{ a: 1, b: "ok" };' }, { principal: NATIVE });
    assert.deepEqual(objRes.value, { a: 1, b: "ok" });
    assert.equal(objRes.hasValue, true);

    const asyncRes = await code.eval(
        {
            source: `
                console.log("step", 1);
                const r = await devshell.echo.ping({ text: "hi", count: 2 });
                return { got: r.reply, ws: devshell.workspace };
            `,
        },
        { onLog: (e: { text: string }) => streamed.push(e.text), principal: NATIVE },
    );
    assert.deepEqual(asyncRes.value, { got: "hihi", ws: "/repo" });
    assert.equal(asyncRes.meta.toolCalls, 1);
    assert.deepEqual(streamed, ["step 1"]);

    await assert.rejects(
        code.eval({ source: "() => 1" }, { principal: NATIVE }),
        /non-JSON value/u,
    );
});

test("QuickJS sandbox enforces sync CPU timeout, sleep cancellation, and handle auto-cleanup", async () => {
    const events: string[] = [];
    const code = new CodeService({
        limits: { maxSyncCpuMs: 60 },
        providers: [makeEchoProvider(events)],
    });

    await assert.rejects(
        code.eval({ source: "while (true) {}", timeoutMs: 200 }, { principal: NATIVE }),
        (err: unknown) => (err as { code?: string }).code === controlErrorCodes.codeEvalTimeout,
    );

    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 30);
    await assert.rejects(
        code.eval(
            { source: "await sleep(5000);", timeoutMs: 5000 },
            { principal: NATIVE, signal: ctrl.signal },
        ),
        (err: unknown) => (err as { code?: string }).code === controlErrorCodes.codeEvalCancelled,
    );

    const handleRes = await code.eval(
        { source: 'const h = devshell.echo({ tag: "x" }); return await h.say({ text: "yo" });' },
        { principal: NATIVE },
    );
    assert.deepEqual(handleRes.value, { id: "h-1", text: "yo" });
    assert.deepEqual(events, ['open:h-1:{"tag":"x"}', "handle:h-1:say", "close:h-1"]);
});

test("QuickJsModuleCache shares warm generation and evicts after high-water growth or discard", async () => {
    let created = 0;
    let bytes = 4 * 1024 * 1024;
    const cache = new QuickJsModuleCache(async () => {
        created += 1;
        return {
            getWasmMemory: () => ({ buffer: { byteLength: bytes } }),
        } as never;
    });

    const a = await cache.acquire();
    const b = await cache.acquire();
    assert.equal(created, 1);
    assert.equal(a.module, b.module);
    a.release();
    b.release();

    const c = await cache.acquire();
    assert.equal(created, 1);
    c.release(true);

    const d = await cache.acquire();
    assert.equal(created, 2);
    bytes = 64 * 1024 * 1024;
    d.release();

    const e = await cache.acquire();
    assert.equal(created, 3);
    e.release();
});

test("DTS emitter, Lark CFG emitter, and schema validation enforce method contracts", () => {
    const desc = makeEchoProvider().describeGlobal()[0]!;
    const overview = emitOverviewDts([desc]);
    assert.match(overview, /readonly echo:/u);
    assert.match(overview, /interface EchoHandle/u);

    const objectDts = emitObjectDts(desc, "ping");
    assert.match(objectDts, /function ping\(input: \{ count\?: number; text: string \}\)/u);
    assert.doesNotMatch(objectDts, /adminOnly/u);

    const lark = emitCodeModeLarkGrammar([desc]);
    assert.match(lark, /"echo"/u);
    assert.match(lark, /"ping"/u);
    assert.match(lark, /"say"/u);

    assert.deepEqual(
        validateMethodCallInput(
            "echo",
            desc.methods[0]!,
            { count: 2, text: "ok" } as JsonValue,
            {},
        ),
        { count: 2, text: "ok" },
    );
    assert.throws(
        () =>
            validateMethodCallInput(
                "echo",
                desc.methods[0]!,
                { text: 123 } as unknown as JsonValue,
                {},
            ),
        /Invalid arguments for devshell\.echo\.ping/u,
    );
    assert.throws(
        () =>
            validateMethodCallInput(
                "echo",
                desc.methods[0]!,
                { extra: 1, text: "ok" } as JsonValue,
                {},
            ),
        /unexpected key "extra"/u,
    );
});

test("emitObjectDts preserves deeply nested primitive types instead of Record<string, unknown>", () => {
    const desc: CodeObjectDescriptor = {
        callable: false,
        id: "deep",
        methods: [
            {
                audiences: ["native", "model"],
                inputSchema: { type: "object" },
                name: "read",
                outputSchema: {
                    properties: {
                        files: {
                            items: {
                                properties: {
                                    images: {
                                        anyOf: [
                                            {
                                                items: {
                                                    properties: {
                                                        blake3: {
                                                            anyOf: [
                                                                { type: "string" },
                                                                { type: "null" },
                                                            ],
                                                        },
                                                        bytes: { type: "integer" },
                                                    },
                                                    required: ["bytes"],
                                                    type: "object",
                                                },
                                                type: "array",
                                            },
                                            { type: "null" },
                                        ],
                                    },
                                    metadata: {
                                        anyOf: [
                                            {
                                                properties: {
                                                    height: { type: ["integer", "null"] },
                                                    retryable: {
                                                        anyOf: [
                                                            { type: "boolean" },
                                                            { type: "null" },
                                                        ],
                                                    },
                                                },
                                                type: "object",
                                            },
                                            { type: "null" },
                                        ],
                                    },
                                },
                                type: "object",
                            },
                            type: "array",
                        },
                    },
                    required: ["files"],
                    type: "object",
                },
                summary: "Read deeply nested response.",
            },
        ],
        scopeLevel: "instance",
        summary: "Deep schema fixture.",
    };
    const dts = emitObjectDts(desc);
    const returnType = dts.slice(dts.indexOf("Promise<"));
    assert.ok(!returnType.includes("Record<string, unknown>"), dts);
    assert.match(dts, /blake3\?: string \| null/u);
    assert.match(dts, /bytes: number/u);
    assert.match(dts, /height\?: number \| null/u);
    assert.match(dts, /retryable\?: boolean \| null/u);
});
