import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { ExtensionConfig, ExtensionJsonValue } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import type { ExtensionArtifactCapability } from "@portable-devshell/extension/artifact";
import type { ExtensionAssetCapability } from "@portable-devshell/extension/asset";
import type { ExtensionCoreConfigCapability } from "@portable-devshell/extension/config";
import type { ExtensionContextObserveCapability } from "@portable-devshell/extension/context";
import type { CodeObjectBinding, CodeObjectStreamMessage } from "@portable-devshell/extension/code";
import type {
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
    ExtensionInstanceSnapshot,
} from "@portable-devshell/extension/instance";
import type {
    ExtensionManagedProcess,
    ExtensionProcessCapability,
    ExtensionProcessExit,
} from "@portable-devshell/extension/process";
import type { ToolCallHistoryCapability } from "@portable-devshell/extension/toolcall";
import type {
    ExtensionWorkerCapability,
    ExtensionWorkerProcessCapability,
    ExtensionWorkerSession,
} from "@portable-devshell/extension/worker";
import { toRemoteErrorBody } from "@portable-devshell/shared";

import { ExtensionDatabaseCapabilityControl } from "../../../../../src/extension/api/cap/database/index.ts";
import { createToolCallRewriteSandboxBinding } from "../../../../../src/extension/api/point/toolcall/Sandbox.ts";
import { createTuiPageSandboxBinding } from "../../../../../src/extension/api/point/tui/Sandbox.ts";
import {
    createWebApplicationSandboxBinding,
    createWebPageSandboxBinding,
} from "../../../../../src/extension/api/point/web/Sandbox.ts";
import { EXTENSION_SANDBOX_MAX_MESSAGE_BYTES } from "../../../../../src/extension/sandbox/bridge/Protocol.ts";
import { createTestTempDirectory } from "../../../../../../../test/TestTempDirectory.ts";
import {
    capBinding,
    capCtx,
    createTestSandboxHost,
    invokeCap,
    sandboxPointCtx,
    sandboxReg,
    setupTestSandbox,
    waitFor,
    type TestSandboxOptions,
} from "./SandboxHarness.ts";

const CAP_POINT = capabilityObjects.id;
const CAP_ID = "test";
const capExt = (body: string, preamble = "") =>
    `${preamble}\nexport function activate(context) { context.register({ id: "${CAP_POINT}" }, "${CAP_ID}", { async invoke(method, input, invocation) { ${body} } }); }\n`;
const setup = async (
    t: TestContext,
    name: string,
    source: string,
    options: TestSandboxOptions = {},
) => (await setupTestSandbox(t, name, source, options)).sandbox;

const fakeSnapshot = (): ExtensionInstanceSnapshot => ({
    connectionState: "connected",
    daemonState: "running",
    lastSeq: 4,
    name: "local-test",
    ready: true,
    status: "ready",
});
const fakeAssets = (): ExtensionAssetCapability => ({
    installBundle: async () => ({ directory: "/bundle", generation: "sha256-a" }),
    installDirectory: async () => ({ directory: "/bundle", generation: "sha256-a" }),
    listBundles: async () => [{ directory: "/bundle", generation: "sha256-a" }],
    projectBundle: async () => ({ transferId: "transfer", transferredBytes: 1 }),
    removeBundle: async () => {},
    resolveBundle: async () => ({ directory: "/bundle", generation: "sha256-a" }),
});
const fakeArtifacts = (calls: string[]): ExtensionArtifactCapability => ({
    cancelTransfer: async (id) => {
        calls.push(`artifacts.cancelTransfer:${id}`);
        throw new Error("unused");
    },
    commitDirectory: async (i) => {
        calls.push(`artifacts.commitDirectory:${i.instance}:${i.kind ?? ""}`);
        return {
            artifactId: "dir-test",
            blake3: "b3",
            bytes: 10,
            createdAtMs: 1,
            expiresAtMs: 12345,
            fileCount: i.entries?.length ?? 0,
            ...(i.kind ? { kind: i.kind } : {}),
            path: "/tmp/artifacts/bundles/dir-test",
        };
    },
    createShare: async () => {
        calls.push("artifacts.createShare");
        throw new Error("unused");
    },
    getTransfer: async (id) => {
        calls.push(`artifacts.getTransfer:${id}`);
        throw new Error("unused");
    },
    inspectDirectory: async (inst, id) => {
        calls.push(`artifacts.inspectDirectory:${inst}:${id}`);
        return undefined;
    },
    listDirectories: async (inst) => {
        calls.push(`artifacts.listDirectories:${inst}`);
        return [];
    },
    listShares: async () => {
        calls.push("artifacts.listShares");
        return [
            {
                blake3: "b3",
                bytes: 1,
                downloadName: "demo.txt",
                expiresAtMs: 1,
                mediaType: "text/plain",
                shareId: "share-1",
                source: { handle: "artifact-1", instance: "local-test" },
                state: "active",
                url: "http://example.invalid/share",
            },
        ];
    },
    listTransfers: async () => {
        calls.push("artifacts.listTransfers");
        return [];
    },
    retainText: async (inst, text) => {
        calls.push(`artifacts.retainText:${inst}:${text}`);
        return {
            expiresAtMs: 12345,
            path: "/.devshell/tool-results/test/stdout",
            sourceBytes: Buffer.byteLength(text),
        };
    },
    revokeShare: async (shareId) => {
        calls.push(`artifacts.revokeShare:${shareId}`);
        return { revoked: true, shareId };
    },
    startTransfer: async () => {
        calls.push("artifacts.startTransfer");
        throw new Error("unused");
    },
    waitForTransfer: async (id) => {
        calls.push(`artifacts.waitForTransfer:${id}`);
        throw new Error("unused");
    },
});
const fakeInstanceObserve = (calls: string[]): ExtensionInstanceObserveCapability => {
    const snap = fakeSnapshot();
    return {
        list: async () => {
            calls.push("instanceObserve.list");
            return [
                {
                    enabled: true,
                    mcpEnabled: true,
                    name: "local-test",
                    provider: "local" as const,
                    snapshot: snap,
                },
            ];
        },
        readLogs: async (n) => {
            calls.push(`instanceObserve.readLogs:${n}`);
            return [];
        },
        refresh: async (n) => {
            calls.push(`instanceObserve.refresh:${n}`);
            return snap;
        },
        snapshot: async (n) => {
            calls.push(`instanceObserve.snapshot:${n}`);
            return snap;
        },
        watchEvents: async () => {},
    };
};
const fakeInstanceManage = (calls: string[]): ExtensionInstanceManageCapability => {
    const snap = fakeSnapshot();
    return {
        create: async () => {
            throw new Error("unused");
        },
        createSchema: async () => ({}),
        delete: async (n) => {
            calls.push(`instanceManage.delete:${n}`);
        },
        disable: async (n) => {
            calls.push(`instanceManage.disable:${n}`);
        },
        enable: async (n) => {
            calls.push(`instanceManage.enable:${n}`);
        },
        start: async (n) => {
            calls.push(`instanceManage.start:${n}`);
            return snap;
        },
        stop: async (n) => {
            calls.push(`instanceManage.stop:${n}`);
            return snap;
        },
        validateCreate: async () => ({}),
    };
};
const fakeEventPublish = (calls: string[]): ExtensionInstanceEventPublishCapability => ({
    appendEvent: async (n, type) => {
        calls.push(`instanceEventPublish.appendEvent:${n}:${type}`);
    },
});
const fakeContextObserve = (calls: string[]): ExtensionContextObserveCapability => ({
    list: async (q) => {
        calls.push(`contextObserve.list:${JSON.stringify(q ?? {})}`);
        return [
            {
                createdAt: "2026-10-01T00:00:00.000Z",
                ctxId: "ctx-test",
                environments: [{ instance: "local-test", workspace: "/repo" }],
                expiresAt: "2026-10-03T00:00:00.000Z",
                instance: "local-test",
                lastAccessedAt: "2026-10-02T00:00:00.000Z",
                status: "active",
                workspace: "/repo",
            },
        ];
    },
});
const fakeToolCallHistory = (calls: string[]): ToolCallHistoryCapability => ({
    listInstances: async () => {
        calls.push("toolCallHistory.listInstances");
        return ["local-test"];
    },
    read: async (inst, q) => {
        calls.push(`toolCallHistory.read:${inst}:${JSON.stringify(q ?? {})}`);
        return [
            {
                callId: "call-1",
                inputSummary: "{}",
                instance: inst,
                source: "mcp",
                startedAt: "2026-10-02T00:00:00.000Z",
                status: "completed",
                toolName: "file_read",
                workspace: "/repo",
            },
        ];
    },
});
const fakeProcesses = (calls: string[]): ExtensionProcessCapability => ({
    async start(input): Promise<ExtensionManagedProcess> {
        calls.push(`start:${input.command}`);
        let resolveClosed!: (exit: ExtensionProcessExit) => void;
        const closed = new Promise<ExtensionProcessExit>((r) => {
            resolveClosed = r;
        });
        let terminated = false;
        return {
            closed,
            onMessage: () => () => undefined,
            onStderr: () => () => undefined,
            onStdout: () => () => undefined,
            async send() {},
            async terminate(signal = "SIGTERM") {
                if (terminated) return;
                terminated = true;
                calls.push(`terminate:${signal}`);
                resolveClosed({ signal });
            },
        };
    },
});
const fakeWorker = (calls: string[]): ExtensionWorkerCapability => ({
    async openSession(input): Promise<ExtensionWorkerSession> {
        calls.push(`open:${input.workspace}`);
        let resolveClosed!: () => void;
        const closed = new Promise<void>((r) => {
            resolveClosed = r;
        });
        let isClosed = false;
        return {
            closed,
            environment: { homeDirectory: "/home/test", platform: { arch: "x64", os: "linux" } },
            instance: input.instance ?? "local-test",
            workspace: input.workspace,
            async callTool(toolName, toolInput, options = {}): Promise<ExtensionJsonValue> {
                calls.push(`call:${toolName}:${options.operationId ?? ""}`);
                options.signal?.throwIfAborted();
                options.onProgress?.({ phase: "running" });
                return { echoed: (toolInput as { text: string }).text };
            },
            async close() {
                if (isClosed) return;
                isClosed = true;
                calls.push("close");
                resolveClosed();
            },
            listTools: () => [
                { description: "echo", inputSchema: { type: "object" }, name: "echo" },
            ],
        };
    },
});

test("Extension sandbox accepts a delayed health Pong after one missed deadline", async (t) => {
    const faults: Error[] = [];
    const sandbox = await setup(
        t,
        "sandbox-late-health",
        `
export function activate(context) {
    setTimeout(() => { const end = Date.now() + 130; while (Date.now() < end) {} }, 35);
    context.register({ id: "${CAP_POINT}" }, "${CAP_ID}", { invoke: async () => "healthy" });
}`,
        { healthCheckIntervalMs: 20, healthCheckTimeoutMs: 100, onFault: (e) => faults.push(e) },
    );
    await sandbox.start();
    await new Promise((r) => setTimeout(r, 280));
    assert.equal(sandbox.faultError, undefined);
    assert.equal(faults.length, 0);
    assert.equal(await invokeCap(sandbox, "run"), "healthy");
});

test("Extension sandbox still faults after two full unanswered health deadlines", async (t) => {
    const faults: Error[] = [];
    const sandbox = await setup(
        t,
        "sandbox-stuck-health",
        `
export function activate(context) {
    setTimeout(() => { const end = Date.now() + 400; while (Date.now() < end) {} }, 35);
    context.register({ id: "${CAP_POINT}" }, "${CAP_ID}", { invoke: async () => "unreachable" });
}`,
        { healthCheckIntervalMs: 20, healthCheckTimeoutMs: 100, onFault: (e) => faults.push(e) },
    );
    await sandbox.start();
    await waitFor(() => faults.length === 1);
    assert.match(faults[0]!.message, /idle health check within 200ms/u);
});

test("Extension sandbox runs in an isolated thread and bridges assets, Worker tools, and progress", async (t) => {
    const calls: string[] = [];
    const sandbox = await setup(
        t,
        "extension-sandbox",
        capExt(
            `
        if (method === "thread") return { id: context.id, threadId };
        if (method === "assets") return { bundles: (await context.capabilities.assets.listBundles()).length };
        if (method === "tool") {
            const session = await context.capabilities.workerExecute.openSession({ workspace: "/workspace" });
            const progress = [];
            const result = await session.callTool("echo", { text: "hello" }, { operationId: "sandbox-op", onProgress: (v) => progress.push(v) });
            const tools = session.listTools().map((tool) => tool.name);
            await session.close();
            return { progress, result, tools };
        }
        throw new Error("unknown operation");
    `,
            'import { threadId } from "node:worker_threads";',
        ),
        {
            assets: fakeAssets(),
            capabilities: ["assets", "worker.execute"],
            workerExecute: fakeWorker(calls),
        },
    );

    const descriptor = await sandbox.start();
    assert.deepEqual(descriptor.registrations, [
        {
            descriptor: { kind: "codeObject", supportsHandles: false },
            id: CAP_ID,
            pointId: CAP_POINT,
        },
    ]);
    const thread = await invokeCap<{ id: string; threadId: number }>(sandbox, "thread");
    assert.equal(thread.id, "example");
    assert.ok(thread.threadId > 0);
    assert.deepEqual(await invokeCap(sandbox, "assets"), { bundles: 1 });
    assert.deepEqual(await invokeCap(sandbox, "tool"), {
        progress: [{ phase: "running" }],
        result: { echoed: "hello" },
        tools: ["echo"],
    });
    assert.deepEqual(calls, ["open:/workspace", "call:echo:sandbox-op", "close"]);
});

test("Extension sandbox uses Host-owned SQLite and rolls back failed transactions under --permission", async (t) => {
    const root = await createTestTempDirectory("extension-sandbox-sqlite");
    const dataDirectory = join(root, "data");
    await mkdir(dataDirectory);
    const database = new ExtensionDatabaseCapabilityControl({
        allowed: true,
        dataDirectory,
        extensionId: "example",
    });
    t.after(async () => {
        database.closeAll();
        await rm(root, { force: true, recursive: true });
    });
    const sandbox = await setup(
        t,
        "extension-sandbox-database",
        capExt(`
        const connection = await context.capabilities.database.open("instances/test/messages");
        await connection.exec("CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, body TEXT)");
        await connection.transaction(async (tx) => { await tx.run("INSERT INTO messages(body) VALUES (?)", ["committed"]); });
        try {
            await connection.transaction(async (tx) => {
                await tx.run("INSERT INTO messages(body) VALUES (?)", ["rolled back"]);
                throw new Error("expected rollback");
            });
        } catch (error) { if (error.message !== "expected rollback") throw error; }
        const rows = await connection.all("SELECT body FROM messages ORDER BY id");
        await connection.close();
        return { rows };
    `),
        { capabilities: ["database"], database },
    );
    await sandbox.start();
    assert.deepEqual(await invokeCap(sandbox, "db"), { rows: [{ body: "committed" }] });
    const conn = await database.open("instances/test/messages");
    assert.deepEqual(await conn.get("SELECT COUNT(*) AS count FROM messages"), { count: 1 });
    await conn.close();
});

test("Extension sandbox message stream preserves observation seed and cancels its watch", async (t) => {
    const controller = new AbortController();
    let markDelivered!: () => void;
    const delivered = new Promise<void>((r) => {
        markDelivered = r;
    });
    let watched = false,
        cancelled = false;
    const sandbox = await setup(
        t,
        "extension-sandbox-message-stream",
        `
export function activate(context) {
    context.register({ id: "capability.objects" }, "messages", {
        async invoke() { return null; },
        async subscribe(stream, input, invocation) {
            await context.capabilities.instanceObserve.watchEvents(invocation.instance, {
                fromSeq: input.fromSeq,
                onSeed: async (seed) => await stream.send({ name: "seed", payload: seed }),
                onEvent: async (event) => await stream.send({ name: "event", payload: event, seq: event.seq }),
                signal: invocation.signal,
            });
        },
    });
}`,
        {
            capabilities: ["instance.observe"],
            instanceObserve: {
                ...fakeInstanceObserve([]),
                async watchEvents(name, watch) {
                    assert.equal(name, "dev");
                    assert.equal(watch.fromSeq, 1);
                    assert.equal(typeof watch.onSeed, "function");
                    watched = true;
                    const done = new Promise<void>((r) =>
                        watch.signal.addEventListener(
                            "abort",
                            () => {
                                cancelled = true;
                                r();
                            },
                            { once: true },
                        ),
                    );
                    await watch.onSeed!({
                        events: [
                            {
                                at: "now",
                                instanceName: "dev",
                                seq: 1,
                                type: "context.message.queued",
                            },
                        ],
                        lastSeq: 1,
                    });
                    await watch.onEvent({
                        at: "now",
                        instanceName: "dev",
                        seq: 2,
                        type: "context.message.delivered",
                    });
                    await done;
                },
            },
        },
    );
    const binding: CodeObjectBinding = await capBinding(sandbox, "messages");
    const messages: CodeObjectStreamMessage[] = [];
    const inv = binding.subscribe!(
        {
            send: async (m) => {
                messages.push(m);
                if (m.name === "event") markDelivered();
            },
            write: async () => {
                throw new Error("Unexpected binary stream write.");
            },
            close: async () => {},
        },
        { fromSeq: 1 },
        capCtx({ instance: "dev", peer: "cli", requestId: "messages", signal: controller.signal }),
    );
    const stopped = assert.rejects(async () => await inv, /stream stopped/u);
    await delivered;
    controller.abort(new Error("stream stopped"));
    await stopped;
    assert.equal(watched, true);
    assert.equal(cancelled, true);
    assert.deepEqual(messages, [
        {
            name: "seed",
            payload: {
                events: [
                    { at: "now", instanceName: "dev", seq: 1, type: "context.message.queued" },
                ],
                lastSeq: 1,
            },
        },
        {
            name: "event",
            payload: { at: "now", instanceName: "dev", seq: 2, type: "context.message.delivered" },
            seq: 2,
        },
    ]);
});

test("Extension sandbox delivers Instance and Context retirement to Extension-owned state", async (t) => {
    const sandbox = await setup(
        t,
        "extension-sandbox-retire",
        `
const inst = [], ctxs = [];
export function activate(context) {
    context.register({ id: "${CAP_POINT}" }, "${CAP_ID}", { invoke: async () => ({ inst: [...inst], ctxs: [...ctxs] }) });
}
export function instanceGenerationRetired(event) { inst.push(event.instance); }
export function contextEnvironmentRetired(input) { ctxs.push(input); }`,
    );
    await sandbox.start();
    await sandbox.instanceGenerationRetired({ instance: "local" });
    await sandbox.contextEnvironmentRetired({
        ctxId: "ctx-one",
        instance: "local",
        reason: "expired",
    });
    assert.deepEqual(await invokeCap(sandbox, "read"), {
        ctxs: [{ ctxId: "ctx-one", instance: "local", reason: "expired" }],
        inst: ["local"],
    });
});

test("Extension sandbox preserves public structured Extension errors", async (t) => {
    const sandbox = await setup(
        t,
        "extension-sandbox-structured-error",
        capExt(
            `
        throw new ExtensionError({ code: "example.rejected", details: { reason: "policy" }, message: "Rejected by Extension policy.", retryable: false });
    `,
            'import { ExtensionError } from "@portable-devshell/extension";',
        ),
    );
    await sandbox.start();
    await assert.rejects(invokeCap(sandbox, "fail"), (error) => {
        assert.deepEqual(toRemoteErrorBody(error), {
            code: "example.rejected",
            details: { reason: "policy" },
            message: "Rejected by Extension policy.",
            retryable: false,
        });
        return true;
    });
});

test("Extension sandbox bridges a Secret interface scoped to one toolcall.rewrite invocation", async (t) => {
    const sandbox = await setup(
        t,
        "extension-sandbox-secret-rewrite",
        `
export function activate(context) {
    context.register({ id: "toolcall.rewrite" }, "secret", async (input, invocation) => {
        const env = await invocation.requestInterface("secret.environment");
        return { ...input.value, payload: input.value.payload.replace("$" + "{SECRET:TOKEN}", env.TOKEN) };
    });
}`,
    );
    assert.deepEqual((await sandbox.start()).registrations, [
        { descriptor: { kind: "rewrite" }, id: "secret", pointId: "toolcall.rewrite" },
    ]);
    const binding = createToolCallRewriteSandboxBinding(
        { kind: "rewrite" },
        { codeDirectory: "/extension", extensionId: "secret", id: "secret" },
        sandbox,
    );
    const calls: unknown[] = [];
    const value = {
        context: { ctxId: "ctx-secret", instance: "demo", source: "mcp" as const },
        kind: "call" as const,
        payload: "echo " + "$" + "{SECRET:TOKEN}",
        toolName: "bash_run",
    };
    assert.deepEqual(
        await binding(
            { callId: "call-secret", direction: "inbound", value },
            {
                signal: new AbortController().signal,
                async requestInterface(operation, input) {
                    calls.push({ input, operation });
                    return { TOKEN: "real-token" };
                },
            },
        ),
        { ...value, payload: "echo real-token" },
    );
    assert.deepEqual(calls, [{ input: undefined, operation: "secret.environment" }]);
});

test("Extension sandbox bridges declared Config and scoped Core Config get, update, and change delivery", async (t) => {
    const makeCfg = (key: string, initial: number, calls: string[]) => {
        let val = initial;
        const listeners = new Set<(c: { paths: readonly string[] }) => void>();
        return {
            async get(path: string) {
                calls.push(`get:${path}`);
                return path === key ? val : undefined;
            },
            onChange(l: (c: { paths: readonly string[] }) => void) {
                listeners.add(l);
                return () => listeners.delete(l);
            },
            async update(patch: Record<string, ExtensionJsonValue>) {
                calls.push("update");
                if (typeof patch[key] !== "number") throw new TypeError(`${key} must be a number`);
                val = patch[key] as number;
                for (const l of [...listeners]) l({ paths: [key] });
            },
        };
    };
    const ownCalls: string[] = [];
    const ownSandbox = await setup(
        t,
        "extension-sandbox-config",
        `
export function activate(context) {
    if (!context.config) throw new Error("Config missing");
    let changed = false;
    context.config.onChange((c) => { if (c.paths.includes("example.count")) changed = true; });
    context.register({ id: "${CAP_POINT}" }, "${CAP_ID}", {
        async invoke() {
            const cur = await context.config.get("example.count");
            await context.config.update({ "example.count": cur + 1 });
            return { changed, count: await context.config.get("example.count") };
        },
    });
}`,
        { config: makeCfg("example.count", 1, ownCalls) as ExtensionConfig },
    );
    await ownSandbox.start();
    assert.deepEqual(await invokeCap(ownSandbox, "run"), { changed: true, count: 2 });
    assert.deepEqual(ownCalls, ["get:example.count", "update", "get:example.count"]);

    const coreCalls: string[] = [];
    const coreSandbox = await setup(
        t,
        "extension-sandbox-core-config",
        `
export function activate(context) {
    const cfg = context.capabilities.configCore;
    if (!cfg) throw new Error("Core Config missing");
    let changed = false;
    cfg.onChange((c) => { if (c.paths.includes("mcp.listenPort")) changed = true; });
    context.register({ id: "${CAP_POINT}" }, "${CAP_ID}", {
        async invoke() {
            const cur = await cfg.get("mcp.listenPort");
            await cfg.update({ "mcp.listenPort": cur + 1 });
            return { changed, port: await cfg.get("mcp.listenPort") };
        },
    });
}`,
        {
            capabilities: ["config.core"],
            configCore: makeCfg("mcp.listenPort", 8080, coreCalls) as ExtensionCoreConfigCapability,
        },
    );
    await coreSandbox.start();
    assert.deepEqual(await invokeCap(coreSandbox, "run"), { changed: true, port: 8081 });
    assert.deepEqual(coreCalls, ["get:mcp.listenPort", "update", "get:mcp.listenPort"]);
});

test("Extension sandbox bridges invocation-scoped CLI I/O and read-only model Context instanceReference without exposing ctxId", async (t) => {
    const sandbox = await setup(
        t,
        "extension-sandbox-io-and-ref",
        capExt(`
        if (method === "io") {
            if (!invocation.io) throw new Error("missing CLI I/O");
            await invocation.io.writeStdout("out");
            await invocation.io.writeStderr("err");
            await invocation.io.requestInput({ raw: true });
            const chunk = await invocation.io.readInput();
            return chunk === undefined ? "eof" : Buffer.from(chunk).toString("utf8");
        }
        return await invocation.instanceReference("remote-test");
    `),
    );
    await sandbox.start();
    const ioCalls: string[] = [];
    assert.equal(
        await invokeCap(
            sandbox,
            "io",
            {},
            {
                io: {
                    readInput: async () => {
                        ioCalls.push("read");
                        return Buffer.from("input");
                    },
                    requestInput: async (opts) => {
                        ioCalls.push(`request:${opts?.raw === true}`);
                    },
                    writeStderr: async (c) => {
                        ioCalls.push(`stderr:${c}`);
                    },
                    writeStdout: async (c) => {
                        ioCalls.push(`stdout:${c}`);
                    },
                },
            },
        ),
        "input",
    );
    assert.deepEqual(ioCalls, ["stdout:out", "stderr:err", "request:true", "read"]);

    const refCalls: string[] = [];
    assert.deepEqual(
        await invokeCap(
            sandbox,
            "ref",
            {},
            {
                audience: "model",
                instance: "local-test",
                localOwner: false,
                workspace: "/local/workspace",
                instanceReference: async (inst) => {
                    refCalls.push(inst);
                    return { current: false, handle: "ih-remote" };
                },
            },
        ),
        { current: false, handle: "ih-remote" },
    );
    assert.deepEqual(refCalls, ["remote-test"]);
});

test("Extension sandbox bridges Artifact, Instance, Context, and ToolCall capabilities independently and hides undeclared ones", async (t) => {
    const artifactCalls: string[] = [],
        observeCalls: string[] = [],
        manageCalls: string[] = [],
        eventCalls: string[] = [],
        ctxCalls: string[] = [],
        histCalls: string[] = [];
    const sandbox = await setup(
        t,
        "extension-sandbox-capabilities",
        capExt(`
        if (method === "all") {
            const instances = await context.capabilities.instanceObserve.list();
            const shares = await context.capabilities.artifacts.listShares();
            const retained = await context.capabilities.artifacts.retainText("local-test", "Comment to retain");
            const snapshot = await context.capabilities.instanceObserve.snapshot("local-test");
            await context.capabilities.instanceManage.enable("local-test");
            await context.capabilities.instanceManage.start("local-test");
            await context.capabilities.instanceEventPublish.appendEvent("local-test", "context.message.queued", { ctxId: "ctx-1" });
            const contexts = await context.capabilities.contextObserve.list({ instance: "local-test", workspace: "/repo" });
            const histInstances = await context.capabilities.toolCallHistory.listInstances();
            const records = await context.capabilities.toolCallHistory.read("local-test", { limit: 5, workspace: "/repo" });
            return {
                callIds: records.map((r) => r.callId),
                commentPath: retained.path,
                contexts: contexts.map((v) => ({ ctxId: v.ctxId, workspace: v.workspace })),
                histInstances,
                instanceNames: instances.map((v) => v.name),
                shareIds: shares.map((v) => v.shareId),
                status: snapshot.status,
            };
        }
    `),
        {
            artifacts: fakeArtifacts(artifactCalls),
            capabilities: [
                "artifacts",
                "context.observe",
                "instance.events.publish",
                "instance.manage",
                "instance.observe",
                "toolcall.history",
            ],
            contextObserve: fakeContextObserve(ctxCalls),
            instanceEventPublish: fakeEventPublish(eventCalls),
            instanceManage: fakeInstanceManage(manageCalls),
            instanceObserve: fakeInstanceObserve(observeCalls),
            toolCallHistory: fakeToolCallHistory(histCalls),
        },
    );
    await sandbox.start();
    assert.deepEqual(await invokeCap(sandbox, "all"), {
        callIds: ["call-1"],
        commentPath: "/.devshell/tool-results/test/stdout",
        contexts: [{ ctxId: "ctx-test", workspace: "/repo" }],
        histInstances: ["local-test"],
        instanceNames: ["local-test"],
        shareIds: ["share-1"],
        status: "ready",
    });
    assert.deepEqual(observeCalls, ["instanceObserve.list", "instanceObserve.snapshot:local-test"]);
    assert.deepEqual(manageCalls, [
        "instanceManage.enable:local-test",
        "instanceManage.start:local-test",
    ]);
    assert.deepEqual(eventCalls, [
        "instanceEventPublish.appendEvent:local-test:context.message.queued",
    ]);
    assert.deepEqual(artifactCalls, [
        "artifacts.listShares",
        "artifacts.retainText:local-test:Comment to retain",
    ]);
    assert.deepEqual(ctxCalls, [
        'contextObserve.list:{"instance":"local-test","workspace":"/repo"}',
    ]);
    assert.deepEqual(histCalls, [
        "toolCallHistory.listInstances",
        'toolCallHistory.read:local-test:{"limit":5,"workspace":"/repo"}',
    ]);

    const narrowCalls: string[] = [];
    const narrow = await setup(
        t,
        "extension-sandbox-undeclared",
        capExt(`
        const records = await context.capabilities.instanceObserve.list();
        return {
            hasEventPublish: context.capabilities.instanceEventPublish !== undefined,
            hasManage: context.capabilities.instanceManage !== undefined,
            names: records.map((v) => v.name),
        };
    `),
        { capabilities: ["instance.observe"], instanceObserve: fakeInstanceObserve(narrowCalls) },
    );
    await narrow.start();
    assert.deepEqual(await invokeCap(narrow, "check"), {
        hasEventPublish: false,
        hasManage: false,
        names: ["local-test"],
    });
    assert.deepEqual(narrowCalls, ["instanceObserve.list"]);
});

test("Extension sandbox loads public SDK leaves without exposing portable-devshell internals", async (t) => {
    const sandbox = await setup(
        t,
        "extension-sandbox-public-sdk",
        `
import { resolveCliInstance } from "@portable-devshell/extension/cli";
export function activate(context) {
    context.register({ id: "${CAP_POINT}" }, "${CAP_ID}", {
        invoke: async () => resolveCliInstance({ defaultInstance: "local" }),
    });
}`,
    );
    await sandbox.start();
    assert.equal(await invokeCap(sandbox, "sdk"), "local");
});

test("Extension code cannot forge sandbox protocol messages through parentPort or MessagePort.prototype.postMessage", async (t) => {
    const portSandbox = await setup(
        t,
        "extension-sandbox-private-port",
        `
import { parentPort } from "node:worker_threads";
parentPort?.postMessage({ descriptor: { registrations: [{ id: "forged", pointId: "${CAP_POINT}", descriptor: { kind: "codeObject", supportsHandles: false } }] }, type: "ready" });
export function activate(context) {
    context.register({ id: "${CAP_POINT}" }, "${CAP_ID}", { invoke: async () => "actual" });
}`,
    );
    assert.deepEqual((await portSandbox.start()).registrations, [
        {
            descriptor: { kind: "codeObject", supportsHandles: false },
            id: CAP_ID,
            pointId: CAP_POINT,
        },
    ]);
    assert.equal(await invokeCap(portSandbox, "run"), "actual");

    const protoSandbox = await setup(
        t,
        "extension-sandbox-messageport-prototype",
        `
import { MessagePort } from "node:worker_threads";
const original = MessagePort.prototype.postMessage;
export function activate(context) {
    MessagePort.prototype.postMessage = function () { throw new Error("forged postMessage"); };
    context.register({ id: "${CAP_POINT}" }, "${CAP_ID}", { invoke: async () => "actual" });
}
export function deactivate() { MessagePort.prototype.postMessage = original; }`,
    );
    await protoSandbox.start();
    assert.equal(await invokeCap(protoSandbox, "run"), "actual");
});

test("Extension sandbox blocks process signals that would terminate Control", async (t) => {
    const sandbox = await setup(
        t,
        "extension-sandbox-process-signal",
        capExt(
            `
        if (method === "probe") return process.kill(process.pid, 0);
        if (method === "named") return namedKill === process.kill;
        if (method === "self") return process.kill(process.pid, "SIGTERM");
        if (method === "group") return process.kill(0, "SIGTERM");
        return "alive";
    `,
            'import { kill as namedKill } from "node:process";',
        ),
    );
    await sandbox.start();
    assert.equal(await invokeCap(sandbox, "probe"), true);
    assert.equal(await invokeCap(sandbox, "named"), true);
    await assert.rejects(invokeCap(sandbox, "self"), /cannot signal the Control process/u);
    await assert.rejects(invokeCap(sandbox, "group"), /cannot signal the Control process/u);
    assert.equal(await invokeCap(sandbox, "alive"), "alive");
});

test("Extension sandbox denies raw child processes, nested Workers, and unaccounted shared-memory primitives", async (t) => {
    const processCalls: string[] = [];
    const sandbox = await setup(
        t,
        "extension-sandbox-isolation-boundaries",
        capExt(
            `
        if (method === "raw-child") {
            try {
                const res = spawnSync(process.execPath, ["-e", "process.stdout.write('child-ok')"], { encoding: "utf8" });
                if (res.error) throw res.error;
                return { allowed: true, stdout: res.stdout };
            } catch (e) { return { allowed: false, code: e?.code, message: e?.message }; }
        }
        if (method === "managed") {
            const managed = await context.capabilities.processes.start({ command: "managed-test" });
            await managed.terminate();
            return "managed";
        }
        if (method === "nested-worker") {
            try {
                const worker = new Worker("setInterval(() => {}, 1000)", { eval: true });
                await worker.terminate();
                return { allowed: true };
            } catch (e) { return { allowed: false, code: e?.code, message: e?.message }; }
        }
        if (method === "shared-memory") {
            let sharedWasm, vmImport, builtinVm;
            try { new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true }); sharedWasm = "allowed"; } catch (e) { sharedWasm = e.message; }
            try { await import("node:vm"); vmImport = "allowed"; } catch (e) { vmImport = e.message; }
            try { process.getBuiltinModule?.("node:vm"); builtinVm = "allowed"; } catch (e) { builtinVm = e.message; }
            const normalWasm = new WebAssembly.Memory({ initial: 1 });
            return { builtinVm, normalWasmBytes: normalWasm.buffer.byteLength, sharedArrayBuffer: typeof SharedArrayBuffer, sharedWasm, vmImport };
        }
    `,
            'import { spawnSync } from "node:child_process";\nimport { Worker } from "node:worker_threads";',
        ),
        { capabilities: ["processes"], processes: fakeProcesses(processCalls) },
    );
    await sandbox.start();

    const raw = await invokeCap<{ allowed: boolean; message?: string }>(sandbox, "raw-child");
    assert.equal(raw.allowed, false);
    assert.match(raw.message ?? "", /child process|permission|allow-child-process/i);
    assert.equal(await invokeCap(sandbox, "managed"), "managed");
    assert.deepEqual(processCalls, ["start:managed-test", "terminate:SIGTERM"]);

    const nested = await invokeCap<{ allowed: boolean; message?: string }>(
        sandbox,
        "nested-worker",
    );
    assert.equal(nested.allowed, false);
    assert.match(nested.message ?? "", /allow-worker/u);

    const mem = await invokeCap<Record<string, unknown>>(sandbox, "shared-memory");
    assert.equal(mem.sharedArrayBuffer, "undefined");
    assert.match(String(mem.sharedWasm), /does not allow shared WebAssembly memory/u);
    assert.match(
        String(mem.vmImport),
        /(restricted module|does not allow builtin module) node:vm/u,
    );
    assert.match(
        String(mem.builtinVm),
        /(restricted module|does not allow builtin module) node:vm/u,
    );
    assert.equal(mem.normalWasmBytes, 64 * 1024);
});

test("Extension sandbox preserves managed process early stdout, already-closed exit, and buffered fast-exit output", async (t) => {
    let resolveClosed!: (e: ExtensionProcessExit) => void;
    const earlyClosed = new Promise<ExtensionProcessExit>((r) => {
        resolveClosed = r;
    });
    const processes: ExtensionProcessCapability = {
        async start(input): Promise<ExtensionManagedProcess> {
            if (input.command === "early-stdout") {
                return {
                    closed: earlyClosed,
                    onMessage: () => () => undefined,
                    onStderr: () => () => undefined,
                    onStdout: (l) => {
                        l("early-stdout");
                        return () => undefined;
                    },
                    send: async () => {},
                    terminate: async () => {
                        resolveClosed({ code: 0 });
                    },
                };
            }
            if (input.command === "already-closed") {
                return {
                    closed: Promise.resolve({ code: 7 }),
                    onMessage: () => () => undefined,
                    onStderr: () => () => undefined,
                    onStdout: () => () => undefined,
                    send: async () => {},
                    terminate: async () => {},
                };
            }
            return {
                closed: Promise.resolve({ code: 0 }),
                onMessage: (l) => {
                    l({ step: "fast-msg" });
                    return () => undefined;
                },
                onStderr: (l) => {
                    l("fast-err");
                    return () => undefined;
                },
                onStdout: (l) => {
                    l("fast-out");
                    return () => undefined;
                },
                send: async () => {},
                terminate: async () => {},
            };
        },
    };
    const sandbox = await setup(
        t,
        "extension-sandbox-process-races",
        capExt(`
        if (method === "early") {
            const m = await context.capabilities.processes.start({ command: "early-stdout" });
            const out = await new Promise((r) => { const rm = m.onStdout((c) => { rm(); r(c); }); });
            await m.terminate();
            return out;
        }
        if (method === "closed") {
            const m = await context.capabilities.processes.start({ command: "already-closed" });
            return await m.closed;
        }
        const m = await context.capabilities.processes.start({ command: "fast-exit" });
        const stdout = [], stderr = [], messages = [];
        m.onStdout((c) => stdout.push(c)); m.onStderr((c) => stderr.push(c)); m.onMessage((x) => messages.push(x));
        return { exit: await m.closed, messages, stderr, stdout };
    `),
        { capabilities: ["processes"], processes },
    );
    await sandbox.start();
    assert.equal(await invokeCap(sandbox, "early"), "early-stdout");
    assert.deepEqual(await invokeCap(sandbox, "closed"), { code: 7 });
    assert.deepEqual(await invokeCap(sandbox, "fast"), {
        exit: { code: 0 },
        messages: [{ step: "fast-msg" }],
        stderr: ["fast-err"],
        stdout: ["fast-out"],
    });
});

test("Extension sandbox preserves structured error code without leaking private causes", async (t) => {
    const sandbox = await setup(
        t,
        "extension-sandbox-error-transport",
        capExt(`
        const error = new Error("sandbox operation failed");
        error.code = "instance_invalid";
        error.cause = new Error("private sandbox cause");
        throw error;
    `),
    );
    await sandbox.start();
    await assert.rejects(invokeCap(sandbox, "err"), (error: unknown) => {
        if (!(error instanceof Error)) return false;
        assert.equal((error as Error & { code?: string }).code, "instance_invalid");
        assert.equal(error.message, "sandbox operation failed");
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(error.stack ?? "", /private sandbox cause/u);
        return true;
    });
});

test("Extension sandbox reports runtime and progress callback faults even when uncaughtException is handled", async (t) => {
    for (const [label, msg] of [
        ["runtime-fault", "runtime fault escaped handler"],
        ["progress-fault", "progress exploded"],
    ] as const) {
        const faults: Error[] = [];
        const sandbox = await setup(
            t,
            `extension-sandbox-${label}`,
            `
process.on("uncaughtException", () => {});
export function activate(context) {
    context.register({ id: "${CAP_POINT}" }, "${CAP_ID}", {
        async invoke() {
            const session = await context.capabilities.workerExecute.openSession({ workspace: "/workspace" });
            await session.callTool("echo", { text: "hello" }, { onProgress: () => { throw new Error(${JSON.stringify(msg)}); } });
            return "unreachable";
        },
    });
}`,
            {
                capabilities: ["worker.execute"],
                onFault: (e) => faults.push(e),
                workerExecute: fakeWorker([]),
            },
        );
        await sandbox.start();
        await assert.rejects(
            Promise.race([
                invokeCap(sandbox, "run"),
                new Promise<never>((_, rej) =>
                    setTimeout(() => rej(new Error("sandbox runtime fault was not reported")), 500),
                ),
            ]),
            new RegExp(`${msg}|worker exited unexpectedly`, "u"),
        );
        await waitFor(() => faults.length === 1);
        assert.match(faults[0]!.message, new RegExp(msg, "u"));
    }
});

test("Extension sandbox rejects cyclic, binary, and oversized messages before structured clone", async (t) => {
    const sandbox = await setup(
        t,
        "extension-sandbox-message-budget",
        capExt(`
        if (method === "alive") return "alive";
        if (method === "binary") return Buffer.alloc(1024);
        if (method === "cycle") { const v = {}; v.self = v; return v; }
        if (method === "huge") return "x".repeat(${EXTENSION_SANDBOX_MAX_MESSAGE_BYTES + 1024});
        return input?.text ?? "";
    `),
    );
    await sandbox.start();
    for (const [method, input, pattern] of [
        ["cycle", {}, /cyclic object graph/u],
        ["binary", {}, /non-plain object/u],
        ["huge", {}, /sandbox message limit/u],
        [
            "echo",
            { text: "y".repeat(EXTENSION_SANDBOX_MAX_MESSAGE_BYTES + 1024) },
            /sandbox message limit/u,
        ],
    ] as const) {
        await assert.rejects(invokeCap(sandbox, method, input), pattern);
        assert.equal(await invokeCap(sandbox, "alive"), "alive");
    }
});

test(
    "Capability sandbox forwards host callbacks and cancellation, including a late handle",
    { timeout: 10000 },
    async (t) => {
        const sandbox = await setup(
            t,
            "code-sandbox",
            `
export function activate(context) {
    let opening;
    context.register({ id: "${CAP_POINT}" }, "example", {
        async invoke(_method, _input, ctx) { return ctx.resolveInstanceTarget(opening); },
        async openHandle(target, ctx) {
            const stopped = new Promise((r) => ctx.signal.addEventListener("abort", r, { once: true }));
            opening = target;
            await stopped;
            return "late";
        },
        async invokeHandle() { return null; },
    });
}`,
        );
        const binding = await capBinding(sandbox, "example");
        const controller = new AbortController();
        const ctx = capCtx({
            audience: "model",
            localOwner: false,
            signal: controller.signal,
            resolveInstanceTarget: async (instance) => ({ instance }),
        });
        const handle = binding.openHandle!("peer", ctx);
        assert.deepEqual(await binding.invoke("resolve", {}, ctx), { instance: "peer" });
        controller.abort();
        assert.equal(await handle, "late");
        assert.equal(sandbox.faultError, undefined);
    },
);

test("Extension sandbox escalates ignored cancellation to worker termination", async (t) => {
    const faults: Error[] = [];
    const sandbox = await setup(
        t,
        "extension-sandbox-cancel",
        capExt(`
        if (method === "cooperative") {
            await new Promise((_, rej) => invocation.signal.addEventListener("abort", () => rej(invocation.signal.reason), { once: true }));
            return "unreachable";
        }
        if (method === "late") { await new Promise((r) => setTimeout(r, 10)); return "late"; }
        await new Promise(() => {});
        return "unreachable";
    `),
        { invocationAbortGraceMs: 50, onFault: (e) => faults.push(e) },
    );
    await sandbox.start();

    const coopCtrl = new AbortController();
    const coop = invokeCap(sandbox, "cooperative", {}, { signal: coopCtrl.signal });
    await new Promise<void>((r) => setImmediate(r));
    coopCtrl.abort(new TypeError("caller cancelled"));
    await assert.rejects(
        coop,
        (e: unknown) => e instanceof TypeError && e.message === "caller cancelled",
    );
    assert.equal(faults.length, 0);

    const lateCtrl = new AbortController();
    const late = invokeCap(sandbox, "late", {}, { signal: lateCtrl.signal });
    await new Promise<void>((r) => setImmediate(r));
    lateCtrl.abort(new Error("late result cancelled"));
    await assert.rejects(late, /late result cancelled/u);
    assert.equal(faults.length, 0);

    const hangCtrl = new AbortController();
    const hang = invokeCap(sandbox, "hang", {}, { signal: hangCtrl.signal });
    await new Promise<void>((r) => setImmediate(r));
    hangCtrl.abort(new Error("cancel test"));
    await assert.rejects(hang, /did not stop after cancellation/u);
    assert.equal(faults.length, 1);
    await assert.rejects(invokeCap(sandbox, "hang"), /did not stop after cancellation/u);
});

test(
    "Extension sandbox memory limit terminates only the sandbox worker",
    { timeout: 15_000 },
    async (t) => {
        const faults: Error[] = [];
        const sandbox = await setup(
            t,
            "extension-sandbox-memory",
            capExt(`
        const retained = [];
        for (;;) retained.push(new Array(1_000_000).fill(Math.random()));
    `),
            {
                onFault: (e) => faults.push(e),
                resourceLimits: {
                    maxOldGenerationSizeMb: 64,
                    maxYoungGenerationSizeMb: 16,
                    stackSizeMb: 2,
                },
            },
        );
        await sandbox.start();
        await assert.rejects(
            invokeCap(sandbox, "oom"),
            /memory|heap|worker|allocation|terminated/i,
        );
        assert.equal(faults.length, 1);
        assert.equal(typeof process.pid, "number");
    },
);

test(
    "Extension sandbox watchdog terminates runaway Buffer external memory",
    { timeout: 15_000 },
    async (t) => {
        const faults: Error[] = [];
        const sandbox = await setup(
            t,
            "extension-sandbox-external-memory",
            capExt(`
        const retained = [];
        for (;;) { retained.push(Buffer.alloc(4 * 1024 * 1024, 1)); await new Promise((r) => setTimeout(r, 5)); }
    `),
            {
                externalMemoryLimitMb: 96,
                memoryWatchIntervalMs: 10,
                onFault: (e) => faults.push(e),
                resourceLimits: {
                    maxOldGenerationSizeMb: 64,
                    maxYoungGenerationSizeMb: 16,
                    stackSizeMb: 2,
                },
            },
        );
        await sandbox.start();
        assert.equal(faults.length, 0);
        await assert.rejects(invokeCap(sandbox, "extmem"), /external memory exceeded 96 MiB/u);
        assert.equal(faults.length, 1);
    },
);

test("Extension sandbox cancellation aborts an in-flight asset projection", async (t) => {
    let aborted = false;
    const assets: ExtensionAssetCapability = {
        ...fakeAssets(),
        async projectBundle(input) {
            return await new Promise((_, rej) => {
                const s = input.signal;
                if (!s) return rej(new Error("projection signal missing"));
                const onAbort = () => {
                    aborted = true;
                    rej(s.reason);
                };
                if (s.aborted) onAbort();
                else s.addEventListener("abort", onAbort, { once: true });
            });
        },
    };
    const sandbox = await setup(
        t,
        "extension-sandbox-asset-abort",
        capExt(`
        if (method === "alive") return "alive";
        await context.capabilities.assets.projectBundle({ generation: "sha256-a", signal: invocation.signal, target: { collection: "skills", instance: "local", key: "demo" } });
        return "projected";
    `),
        { assets, capabilities: ["assets"] },
    );
    await sandbox.start();
    const ctrl = new AbortController();
    const pending = invokeCap(sandbox, "project", {}, { signal: ctrl.signal });
    await new Promise<void>((r) => setImmediate(r));
    ctrl.abort(new Error("cancel projection"));
    await assert.rejects(pending, /cancel projection/u);
    await waitFor(() => aborted);
    assert.equal(await invokeCap(sandbox, "alive"), "alive");
});

test("Extension sandbox closes a Worker session that finishes opening after the sandbox faults", async (t) => {
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((r) => {
        releaseOpen = r;
    });
    let closed = 0;
    const workerExecute: ExtensionWorkerCapability = {
        async openSession(input): Promise<ExtensionWorkerSession> {
            await openGate;
            let resolveClosed!: () => void;
            const closedP = new Promise<void>((r) => {
                resolveClosed = r;
            });
            let isClosed = false;
            return {
                closed: closedP,
                environment: {
                    homeDirectory: "/home/test",
                    platform: { arch: "x64", os: "linux" },
                },
                instance: "local-test",
                workspace: input.workspace,
                callTool: async () => ({}),
                async close() {
                    if (isClosed) return;
                    isClosed = true;
                    closed += 1;
                    resolveClosed();
                },
                listTools: () => [],
            };
        },
    };
    const sandbox = await setup(
        t,
        "extension-sandbox-session-race",
        capExt(`
        await context.capabilities.workerExecute.openSession({ workspace: "/race" });
        return "opened";
    `),
        { capabilities: ["worker.execute"], invocationAbortGraceMs: 50, workerExecute },
    );
    t.after(() => releaseOpen());
    await sandbox.start();
    const ctrl = new AbortController();
    const pending = invokeCap(sandbox, "open", {}, { signal: ctrl.signal });
    await new Promise<void>((r) => setImmediate(r));
    ctrl.abort(new Error("cancel open"));
    await assert.rejects(pending, /did not stop after cancellation/u);
    releaseOpen();
    await waitFor(() => closed === 1);
    assert.equal(closed, 1);
});

test("Extension sandbox closes workerProcesses on dispose and on fault", async (t) => {
    const wpSrc = capExt(`
        if (method === "start") {
            await context.capabilities.workerProcesses.start({ instance: "dev", executable: { collection: "runtime", key: "bundle", path: "bin/node" } }, new AbortController().signal);
            return "started";
        }
        await new Promise(() => {});
    `);
    let closedOnDispose = 0;
    const mkWp = (onClose: () => void): ExtensionWorkerProcessCapability => ({
        start: async () => ({
            read: async () => undefined,
            write: async () => {},
            finish: async () => {},
            close: async () => {
                onClose();
            },
        }),
    });
    const disposeSandbox = await setup(t, "extension-sandbox-wp-dispose", wpSrc, {
        capabilities: ["worker.process"],
        workerProcesses: mkWp(() => {
            closedOnDispose += 1;
        }),
    });
    await disposeSandbox.start();
    assert.equal(await invokeCap(disposeSandbox, "start"), "started");
    assert.equal(closedOnDispose, 0);
    await disposeSandbox.dispose();
    assert.equal(closedOnDispose, 1);

    let closedOnFault = 0;
    let resolveFaultClose!: () => void;
    const faultClosed = new Promise<void>((r) => {
        resolveFaultClose = r;
    });
    const faultSandbox = await setup(t, "extension-sandbox-wp-fault", wpSrc, {
        capabilities: ["worker.process"],
        invocationAbortGraceMs: 40,
        workerProcesses: mkWp(() => {
            closedOnFault += 1;
            resolveFaultClose();
        }),
    });
    await faultSandbox.start();
    assert.equal(await invokeCap(faultSandbox, "start"), "started");
    const ctrl = new AbortController();
    const stuck = invokeCap(faultSandbox, "hang", {}, { signal: ctrl.signal });
    setTimeout(() => ctrl.abort(new Error("cancel hang")), 20);
    await assert.rejects(stuck, /did not stop after cancellation|cancel hang/u);
    await faultClosed;
    assert.equal(closedOnFault, 1);
});

test("Extension sandbox preserves Web files bindings, bounds Web endpoint resolution, and separates Web/TUI pages", async (t) => {
    const filesSandbox = await setup(
        t,
        "extension-sandbox-web-files",
        `
export function activate(context) { context.register({ id: "web.applications" }, "test", { source: { directory: "web", kind: "files" } }); }`,
    );
    assert.deepEqual((await filesSandbox.start()).registrations, [
        {
            descriptor: { directory: "web", kind: "files" },
            id: "test",
            pointId: "web.applications",
        },
    ]);
    const filesReg = await sandboxReg(filesSandbox, "web.applications", "test");
    assert.deepEqual(
        createWebApplicationSandboxBinding(
            filesReg.descriptor,
            sandboxPointCtx("test"),
            filesSandbox,
        ),
        { source: { directory: "web", kind: "files" } },
    );

    const timeoutSandbox = await setup(
        t,
        "extension-sandbox-web-timeout",
        `
export function activate(context) { context.register({ id: "web.applications" }, "test", { source: { kind: "endpoint", resolve: async () => await new Promise(() => {}) } }); }`,
        { hostCallbackTimeoutMs: 50 },
    );
    assert.deepEqual((await timeoutSandbox.start()).registrations, [
        { descriptor: { kind: "endpoint" }, id: "test", pointId: "web.applications" },
    ]);
    const epSource = createWebApplicationSandboxBinding(
        (await sandboxReg(timeoutSandbox, "web.applications", "test")).descriptor,
        sandboxPointCtx("test"),
        timeoutSandbox,
    ).source;
    assert.equal(epSource.kind, "endpoint");
    if (epSource.kind === "endpoint") {
        await assert.rejects(
            async () => await epSource.resolve(),
            /Web application endpoint resolution timed out/u,
        );
    }

    const uiSandbox = await setup(
        t,
        "extension-sandbox-ui-pages",
        `
export function activate(context) {
    context.register({ id: "web.pages" }, "web", async (req, inv) => ({
        tables: [{ columns: [{ id: "value", label: "Value" }], id: "table", rows: [{ cells: { value: { text: req.kind + ":" + inv.requestId } }, id: "row" }] }],
    }));
    context.register({ id: "tui.pages" }, "tui", async (req, inv) => ({
        items: [{ id: "row", summary: [{ text: req.kind }], title: inv.localOwner ? "owner" : "remote" }],
    }));
}`,
    );
    assert.deepEqual(
        [...(await uiSandbox.start()).registrations].sort((a, b) =>
            a.pointId.localeCompare(b.pointId),
        ),
        [
            { descriptor: { kind: "page" }, id: "tui", pointId: "tui.pages" },
            { descriptor: { kind: "page" }, id: "web", pointId: "web.pages" },
        ],
    );
    const web = createWebPageSandboxBinding(
        (await sandboxReg(uiSandbox, "web.pages", "web")).descriptor,
        sandboxPointCtx("web"),
        uiSandbox,
    );
    assert.deepEqual(
        await web({ kind: "read" }, { requestId: "web-1", signal: new AbortController().signal }),
        {
            tables: [
                {
                    columns: [{ id: "value", label: "Value" }],
                    id: "table",
                    rows: [{ cells: { value: { text: "read:web-1" } }, id: "row" }],
                },
            ],
        },
    );
    const tui = createTuiPageSandboxBinding(
        (await sandboxReg(uiSandbox, "tui.pages", "tui")).descriptor,
        sandboxPointCtx("tui"),
        uiSandbox,
    );
    assert.deepEqual(
        await tui(
            { kind: "read" },
            { localOwner: true, requestId: "tui-1", signal: new AbortController().signal },
        ),
        {
            items: [{ id: "row", summary: [{ text: "read" }], title: "owner" }],
        },
    );
});

for (const stage of ["subscription", "worker"] as const) {
    test(`sandbox partial ${stage} construction releases prior subscriptions`, () => {
        const failure = new Error("construction failed");
        let ownedUnsubscribes = 0,
            coreUnsubscribes = 0;
        assert.throws(
            () =>
                createTestSandboxHost("/unused", "/unused/extension.mjs", {
                    config: {
                        onChange() {
                            return () => {
                                ownedUnsubscribes++;
                            };
                        },
                    } as never,
                    configCore: {
                        onChange() {
                            if (stage === "subscription") throw failure;
                            return () => {
                                coreUnsubscribes++;
                            };
                        },
                    } as never,
                    workerFactory() {
                        throw failure;
                    },
                }),
            failure,
        );
        assert.equal(ownedUnsubscribes, 1);
        assert.equal(coreUnsubscribes, stage === "worker" ? 1 : 0);
    });
}

test("sandbox bootstrap send failure releases subscriptions and terminates the partial Worker", async () => {
    const failure = new Error("bootstrap send failed");
    let unsubscribes = 0,
        terminations = 0;
    const worker = Object.assign(new EventEmitter(), {
        postMessage() {
            throw failure;
        },
        async terminate() {
            terminations++;
            return 0;
        },
    });
    assert.throws(
        () =>
            createTestSandboxHost("/unused", "/unused/extension.mjs", {
                config: {
                    onChange() {
                        return () => {
                            unsubscribes++;
                        };
                    },
                } as never,
                workerFactory: () => worker as never,
            }),
        failure,
    );
    await Promise.resolve();
    assert.equal(unsubscribes, 1);
    assert.equal(terminations, 1);
});
