import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { ExtensionContext } from "@portable-devshell/extension";
import {
    compileCapabilityToMcpTools,
    projectCapabilityObjectToMcp,
} from "@portable-devshell/extension/capability";

import {
    activate,
    createProgressCapabilityBinding,
    deactivate,
    memoryCapabilityDescriptor,
    progressCapabilityDescriptor,
} from "../../src/index.ts";

test("Comment Extension declares stable ToolCall hook priorities", () => {
    const manifest = JSON.parse(
        readFileSync(new URL("../../src/devshell-extension.json", import.meta.url), "utf8"),
    ) as {
        extensions?: Record<string, Array<{ hook?: string; id?: string }>>;
    };

    assert.deepEqual(manifest.extensions?.["capability.objects"], [
        { id: "memory" },
        { id: "progress" },
        { id: "message" },
    ]);
    assert.equal(manifest.extensions?.["cli.native-commands"], undefined);
    assert.equal(manifest.extensions?.["cli.model-commands"], undefined);
    assert.equal(manifest.extensions?.["mcp.tools"], undefined);
    assert.equal(memoryCapabilityDescriptor.id, "memory");
    assert.equal(progressCapabilityDescriptor.id, "progress");
    assert.deepEqual(
        compileCapabilityToMcpTools(progressCapabilityDescriptor).map((t) => ({
            activity: t.activity,
            destructiveHint: t.destructiveHint,
            id: t.id,
            idempotentHint: t.idempotentHint,
            openWorldHint: t.openWorldHint,
            readOnlyHint: t.readOnlyHint,
            title: t.title,
        })),
        [
            {
                activity: "observation",
                destructiveHint: false,
                id: "progress_report",
                idempotentHint: false,
                openWorldHint: false,
                readOnlyHint: false,
                title: "Message user",
            },
        ],
    );
    assert.deepEqual(manifest.extensions?.["toolcall.review"], [
        { hook: "500-toolcall-gate", id: "toolcall-gate" },
    ]);
    assert.deepEqual(manifest.extensions?.["toolcall.rewrite"], [
        { hook: "501-memory-auto", id: "memory-auto" },
        { hook: "502-tool-advice", id: "tool-advice" },
        { hook: "510-comment-delivery", id: "comment-delivery" },
        { hook: "515-comment-retention", id: "comment-retention" },
        { hook: "520-mailing-trigger", id: "mailing-trigger" },
    ]);
});

test("Comment Extension activates from observe and event-publish capabilities without a Comment host interface", async (t) => {
    const registrations: Array<{
        id: string;
        pointId: string;
        binding: unknown;
    }> = [];
    let lists = 0;
    const context = {
        capabilities: {
            artifacts: {
                async retainText() {
                    return { expiresAtMs: Date.now() + 60_000, path: "/tmp/c", sourceBytes: 1 };
                },
            },
            database: {
                async open() {
                    throw new Error("unused database");
                },
            },
            instanceObserve: {
                async list() {
                    lists += 1;
                    return [];
                },
                async readLogs() {
                    return [];
                },
                async refresh() {
                    throw new Error("unused");
                },
                async snapshot() {
                    throw new Error("unused");
                },
                async watchEvents() {},
            },
            instanceEventPublish: {
                async appendEvent() {},
            },
            contextObserve: {
                async list() {
                    return [];
                },
            },
            workerExecute: {
                async openSession() {
                    throw new Error("unused Worker");
                },
            },
        },
        paths: {
            codeDirectory: "/comment/code",
            dataDirectory: "/comment/data",
            runtimeDirectory: "/comment/runtime",
            stateDirectory: "/tmp/comment-control/extensions/state/comment",
        },
        logger: { error() {}, warn() {}, info() {}, debug() {} },
        register(point: { id: string }, id: string, binding: unknown) {
            registrations.push({ binding, id, pointId: point.id });
        },
    } as unknown as ExtensionContext;
    t.after(async () => await deactivate());

    await activate(context);
    assert.equal(registrations.length, 9);
    assert.deepEqual(
        registrations.map(({ id, pointId }) => ({ id, pointId })),
        [
            { id: "toolcall-gate", pointId: "toolcall.review" },
            { id: "comment-delivery", pointId: "toolcall.rewrite" },
            { id: "tool-advice", pointId: "toolcall.rewrite" },
            { id: "comment-retention", pointId: "toolcall.rewrite" },
            { id: "memory-auto", pointId: "toolcall.rewrite" },
            { id: "mailing-trigger", pointId: "toolcall.rewrite" },
            { id: "memory", pointId: "capability.objects" },
            { id: "message", pointId: "capability.objects" },
            { id: "progress", pointId: "capability.objects" },
        ],
    );
    assert.equal(typeof registrations[0]?.binding, "function");

    const binding = registrations[0]!.binding as (
        input: unknown,
        context: {
            signal: AbortSignal;
            requestInterface(operation: string): Promise<unknown>;
        },
    ) => Promise<unknown>;
    assert.deepEqual(
        await binding(
            {
                callId: "call-1",
                direction: "inbound",
                value: {
                    context: {
                        ctxId: "ctx-1",
                        instance: "demo",
                        source: "cli",
                    },
                    kind: "call",
                    payload: {},
                    toolName: "bash_run",
                },
            },
            {
                signal: new AbortController().signal,
                async requestInterface() {
                    throw new Error("Comment review must not request a host interface");
                },
            },
        ),
        { decision: "continue" },
    );
    assert.equal(lists, 2);

    const reported: Array<{ instance: string; ctxId: string; message: string; callId: string }> =
        [];
    const progressMcp = projectCapabilityObjectToMcp(
        progressCapabilityDescriptor,
        createProgressCapabilityBinding(
            { async refresh() {} },
            {
                async reportProgress(instance, ctxId, message, callId) {
                    reported.push({ callId, ctxId, instance, message });
                },
            },
        ),
    ).get("progress_report");
    assert.ok(progressMcp);
    const res = await progressMcp(
        { message: "  step done  " },
        {
            callId: "call-progress-1",
            ctxId: "ctx-1",
            instance: "demo",
            requestId: "req-1",
            signal: new AbortController().signal,
        },
    );
    assert.deepEqual(res.structuredContent, { reported: true });
    assert.deepEqual(reported, [
        { callId: "call-progress-1", ctxId: "ctx-1", instance: "demo", message: "step done" },
    ]);
});

test("Comment Extension rejects activation when artifacts capability is missing", async (t) => {
    t.after(async () => await deactivate());
    const context = {
        capabilities: {
            database: {
                async open() {
                    throw new Error("unused database");
                },
            },
            instanceObserve: {
                async list() {
                    return [];
                },
                async readLogs() {
                    return [];
                },
                async refresh() {},
                async snapshot() {
                    throw new Error("unused");
                },
                async watchEvents() {},
            },
            instanceEventPublish: {
                async appendEvent() {},
            },
        },
        paths: {
            codeDirectory: "/comment/code",
            dataDirectory: "/comment/data",
            runtimeDirectory: "/comment/runtime",
            stateDirectory: "/tmp/comment-control/extensions/state/comment",
        },
        logger: { error() {}, warn() {}, info() {}, debug() {} },
        register() {},
    } as unknown as ExtensionContext;

    await assert.rejects(() => activate(context), /requires the artifacts capability/u);
});

test("Comment Extension caches known instances across repeated ToolCalls and skips refresh in tool-advice", async (t) => {
    const registrations = new Map<string, unknown>();
    let lists = 0;
    const context = {
        capabilities: {
            artifacts: {
                async retainText() {
                    return { expiresAtMs: Date.now() + 60_000, path: "/tmp/c", sourceBytes: 1 };
                },
            },
            database: {
                async open() {
                    throw new Error("unused database");
                },
            },
            instanceObserve: {
                async list() {
                    lists += 1;
                    return [{ enabled: true, name: "demo" }];
                },
                async readLogs() {
                    return [];
                },
                async refresh() {},
                async snapshot() {
                    throw new Error("unused");
                },
                async watchEvents() {},
            },
            instanceEventPublish: {
                async appendEvent() {},
            },
            contextObserve: {
                async list() {
                    return [];
                },
            },
            workerExecute: {
                async openSession() {
                    throw new Error("unused Worker");
                },
            },
        },
        paths: {
            codeDirectory: "/comment/code",
            dataDirectory: "/tmp/comment-cache-test/data",
            runtimeDirectory: "/comment/runtime",
            stateDirectory: "/tmp/comment-cache-test/state",
        },
        logger: { error() {}, warn() {}, info() {}, debug() {} },
        register(_point: { id: string }, id: string, binding: unknown) {
            registrations.set(id, binding);
        },
    } as unknown as ExtensionContext;
    t.after(async () => await deactivate());

    await activate(context);
    assert.equal(lists, 1);

    const gate = registrations.get("toolcall-gate") as (i: unknown, c: unknown) => Promise<unknown>;
    const advice = registrations.get("tool-advice") as (i: unknown, c: unknown) => Promise<unknown>;
    const call = {
        callId: "call-1",
        direction: "inbound",
        value: {
            context: { ctxId: "ctx-1", instance: "demo", source: "cli" },
            kind: "call",
            payload: {},
            toolName: "bash_run",
        },
    };
    const inv = { signal: new AbortController().signal, async requestInterface() {} };
    for (let i = 0; i < 5; i += 1) {
        await gate(call, inv);
        await advice(call, inv);
    }
    assert.equal(lists, 1);
});
