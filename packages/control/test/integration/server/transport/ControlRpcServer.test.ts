import assert from "node:assert/strict";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { WorkerCommandInteractiveSession } from "../../../../../core/src/instance/Api.ts";
import type { WorkerInstance } from "../../../../../core/src/instance/runtime/index.ts";
import type { TerminalProcess, TerminalProcessExit } from "../../../../../core/src/terminal/Api.ts";
import {
    CONTROL_PROTOCOL_RANGE,
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    LocalChannel,
    MASKED_CONFIG_TOKEN,
    Rpc,
    Stream,
    asInstanceName,
    controlErrorCodes,
    createDefaultControlConfig,
    toRemoteErrorBody,
    type ControlStreamMessage,
    type JsonValue,
    type MessageStream,
    type RemoteErrorBody,
    type ToolCallProvenanceApi,
    type ToolCallQuery,
    type ToolCallRecord,
} from "@portable-devshell/shared";

import { ConfigEditorCoordinator } from "../../../../src/config/editor/index.ts";
import { ConfigEngine } from "../../../../src/config/engine/index.ts";
import { ControlConfigStore } from "../../../../src/config/store/index.ts";
import { DebugPatchManager } from "../../../../src/debug/Patch.ts";
import { InstanceRegistry } from "../../../../src/instance/Registry.ts";
import { createObjectCore } from "../../../../src/object/Public.ts";
import type { OperationalOverviewApi } from "../../../../src/overview/Api.ts";
import { ControlRouteRegistry } from "../../../../src/server/Route.ts";
import { ControlSocketServer } from "../../../../src/server/transport/endpoint/Socket.ts";
import { cleanupInOrder } from "../../../../../../test/TestCleanup.ts";
import { createTestIpcPath } from "../../../../../../test/TestPlatformSupport.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";
import { waitUntil } from "../../../support/Async.ts";
import { createTestInstanceDescriptor } from "../../../support/ControlFixtures.ts";

const CONTROL_OBJECT_PATHS: Readonly<Record<string, string>> = {
    artifact: "/extensions/artifact",
    auth: "/control/auth",
    config: "/config",
    connection: "/network/reverse",
    context: "/contexts",
    debug: "/debug/patches",
    extension: "/extensions",
    instance: "/instances",
    overview: "/control/overview",
    peer: "/network/peers",
    secret: "/control/secret",
    server: "/control/server",
};

interface TestClient {
    close(): void;
    open(host: string, port: string, name: string, payload?: JsonValue): Promise<MessageStream>;
    request<T = JsonValue>(
        host: string,
        port: string,
        operation: string,
        payload?: JsonValue,
    ): Promise<T>;
}

const createDescriptor = (worker: FakeWorker, terminalProcess?: TerminalProcess) =>
    createTestInstanceDescriptor(worker as unknown as WorkerInstance, {
        name: "alpha",
        ...(terminalProcess ? { terminalProcess } : {}),
    });

function createTestOverview(): OperationalOverviewApi {
    return {
        read: async () => ({
            activity: [],
            alerts: [],
            controller: { pid: process.pid, uptimeSeconds: 0 },
            counts: {
                activeTodos: 0,
                failedCalls24h: 0,
                instancesAttention: 0,
                instancesCritical: 0,
                instancesReady: 0,
                instancesTotal: 1,
                pendingApprovals: 0,
            },
            generatedAt: new Date().toISOString(),
            health: "healthy" as const,
            instances: [
                {
                    mcpEnabled: false,
                    name: asInstanceName("alpha"),
                    pendingApprovals: 0,
                    provider: "local" as const,
                    snapshot: {
                        connectionState: "disconnected" as const,
                        daemonState: "stopped" as const,
                        lastSeq: 0,
                        name: asInstanceName("alpha"),
                        ready: false,
                        status: "stopped" as const,
                    },
                },
            ],
            todos: [],
        }),
    };
}

async function startSocketServer(
    t: TestContext,
    prefix: string,
    opts: {
        config?: ConfigEditorCoordinator;
        debug?: DebugPatchManager;
        instances?: InstanceRegistry;
        objectCore?: ReturnType<typeof createObjectCore>;
        provenance?: ToolCallProvenanceApi;
        shutdown?: () => void;
        socketPrefix?: string;
        terminalProcess?: TerminalProcess;
    } = {},
) {
    const directory = await createTestTempDirectory(prefix);
    const socketPath = createTestIpcPath(opts.socketPrefix ?? "control-rpc", directory);
    const worker = new FakeWorker("alpha");
    const registry =
        opts.instances ?? new InstanceRegistry([createDescriptor(worker, opts.terminalProcess)]);
    const routes = new ControlRouteRegistry({
        ...(opts.config ? { config: opts.config } : {}),
        ...(opts.debug ? { debug: opts.debug } : {}),
        instances: registry,
        ...(opts.objectCore ? { objectCore: opts.objectCore } : {}),
        overview: createTestOverview(),
        shutdown: opts.shutdown ?? (() => {}),
        ...(opts.provenance ? { toolCallProvenance: opts.provenance } : {}),
    });
    const server = new ControlSocketServer({ routes, socketPath });
    await server.start();
    t.after(() =>
        cleanupInOrder(
            () => server.stop(),
            () => opts.debug?.dispose(),
            () => routes.dispose(),
            () => opts.objectCore?.dispose(),
            () => rm(directory, { force: true, recursive: true }),
        ),
    );
    return { directory, registry, routes, server, socketPath, worker };
}

function createClient(socketPath: string): TestClient {
    const endpoint = new Endpoint({
        connectChannel: (signal) => LocalChannel.connect(socketPath, { signal }),
    });
    const protocols: Array<Rpc | Stream> = [];
    const rpcs = new Map<string, Rpc>();
    return {
        close() {
            for (const p of protocols) p.close();
            endpoint.close();
        },
        async open(host, port, name, payload) {
            const protocol = new Stream(await endpoint.connect(host, port));
            protocols.push(protocol);
            return await protocol.open(name, payload);
        },
        async request<T = JsonValue>(host: string, port: string, op: string, payload?: JsonValue) {
            const key = `${host}\u0000${port}`;
            let rpc = rpcs.get(key);
            if (!rpc) {
                rpc = new Rpc(await endpoint.connect(host, port));
                rpcs.set(key, rpc);
                protocols.push(rpc);
            }
            return (await rpc.request(op, payload)) as T;
        },
    };
}

const negotiateClient = (connection: TestClient, peer: "cli" | "tui" | "web") =>
    connection.request("@control", "server", "hello", {
        clientKind: peer,
        protocolRange: CONTROL_PROTOCOL_RANGE,
    });

async function request(
    socketPath: string,
    destination: string,
    name: string,
    payload?: JsonValue,
    peer: "cli" | "tui" | "web" = "cli",
): Promise<{ error?: RemoteErrorBody; payload?: JsonValue }> {
    const [port, operation] = name.split(".");
    const connection = createClient(socketPath);
    try {
        if (name !== "server.hello") await negotiateClient(connection, peer);
        const objectPath =
            destination === "@control" && name !== "server.hello"
                ? CONTROL_OBJECT_PATHS[port!]
                : undefined;
        if (objectPath !== undefined) {
            return {
                payload: (await connection.request(destination, "object", "invoke", {
                    ...(payload === undefined ? {} : { input: payload }),
                    method: operation!,
                    path: objectPath,
                })) as JsonValue,
            };
        }
        return {
            payload: (await connection.request(
                destination,
                port!,
                operation!,
                payload,
            )) as JsonValue,
        };
    } catch (error) {
        const body = toRemoteErrorBody(error);
        if (body === undefined || body.code === "error.unknown") throw error;
        return { error: body };
    } finally {
        connection.close();
    }
}

async function readStreamData(stream: MessageStream): Promise<ControlStreamMessage> {
    const next = await stream.readMessage();
    assert.equal(next.type, "data");
    return next.message as ControlStreamMessage;
}

async function openTerminalSession(t: TestContext, prefix: string) {
    const process = new FakeTerminalProcess();
    const { socketPath } = await startSocketServer(t, prefix, {
        socketPrefix: prefix,
        terminalProcess: process,
    });
    const client = createClient(socketPath);
    t.after(() => client.close());
    await negotiateClient(client, "tui");
    const opened = await client.request<{ generation: number; terminalId: string }>(
        asInstanceName("alpha"),
        "terminal",
        "open",
        { cols: 80, rows: 24, workspace: "/tmp/ws" },
    );
    return {
        client,
        opened: { generation: opened.generation, terminalId: opened.terminalId },
        process,
    };
}

test("ControlSocketServer routes canonical control and instance operations over dedicated connections", async (t) => {
    const harness = await startSocketServer(t, "control-socket");
    if (process.platform !== "win32")
        assert.equal((await stat(harness.socketPath)).mode & 0o777, 0o600);

    const req = (
        dest: string,
        op: string,
        payload?: JsonValue,
        peer: "cli" | "tui" | "web" = "cli",
    ) => request(harness.socketPath, dest, op, payload, peer);

    assert.deepEqual((await req("@control", "server.ping")).payload, { pong: true });
    assert.deepEqual((await req("@control", "server.status")).payload, {
        degraded: false,
        degradedServices: [],
        instanceCount: 1,
        ok: true,
        pid: process.pid,
        ready: true,
    });
    assert.deepEqual(
        (
            await req(
                "@control",
                "server.hello",
                { clientKind: "tui", protocolRange: CONTROL_PROTOCOL_RANGE },
                "tui",
            )
        ).payload,
        {
            capabilities: ["request", "stream", "streamResume"],
            protocolVersion: CONTROL_PROTOCOL_VERSION,
        },
    );
    assert.equal(
        (
            await req(
                "@control",
                "server.hello",
                { clientKind: "tui", protocolRange: { max: "3.0.0", min: "3.0.0" } },
                "tui",
            )
        ).error?.code,
        "protocol.versionUnsupported",
    );
    assert.equal(
        (
            await req(
                "@control",
                "server.hello",
                { clientKind: "web", protocolRange: CONTROL_PROTOCOL_RANGE },
                "web",
            )
        ).error?.code,
        "control.clientIdentityInvalid",
    );

    assert.equal(
        ((await req("@control", "instance.list")).payload as Array<{ name: string }>)[0]?.name,
        "alpha",
    );
    const overview = (await req("@control", "overview.get")).payload as {
        counts: { instancesAttention: number; instancesTotal: number };
    };
    assert.deepEqual([overview.counts.instancesTotal, overview.counts.instancesAttention], [1, 0]);
    assert.equal(
        ((await req(asInstanceName("alpha"), "process.snapshot")).payload as { lastSeq: number })
            .lastSeq,
        0,
    );
    assert.deepEqual((await req(asInstanceName("alpha"), "task.getGoals")).payload, {
        goals: [],
        lastSeq: 0,
    });

    await req(asInstanceName("alpha"), "process.readLogs", { limit: 1_000 });
    assert.deepEqual(harness.worker.lastReadLogsQuery, {
        limit: 100,
        maxDecodedBytes: 1024 * 1024,
    });

    // The real route must bound a large log before encoding an Envelope.
    harness.worker.logMessage = "\u0000".repeat(17 * 1024 * 1024);
    const hugeLogs = await req(asInstanceName("alpha"), "process.readLogs", undefined, "tui");
    assert.equal(hugeLogs.error, undefined);
    assert.deepEqual(harness.worker.lastReadLogsQuery, {
        limit: 100,
        maxDecodedBytes: 1024 * 1024,
    });
    const projectedLog = (hugeLogs.payload as Array<{ message: string; truncated?: boolean }>)[0]!;
    assert.equal(projectedLog.truncated, true);
    assert.match(projectedLog.message, /log entry truncated for transport/u);
    assert.ok(Buffer.byteLength(projectedLog.message, "utf8") <= 1024 * 1024);
    harness.worker.logMessage = "ready\n";

    await req(asInstanceName("alpha"), "process.readLogs", {
        fromSeq: 42,
        limit: 1_000,
        maxDecodedBytes: 2048,
    });
    assert.deepEqual(harness.worker.lastReadLogsQuery, {
        fromSeq: 42,
        limit: 100,
        maxDecodedBytes: 2048,
    });

    harness.worker.toolCalls = [1, 2, 3].map((i): ToolCallRecord => ({
        callId: `large-call-${i}`,
        inputSummary: `large-call-${i}`,
        instance: asInstanceName("alpha"),
        output: { text: "x".repeat(3 * 1024 * 1024) },
        source: "cli",
        startedAt: `2026-09-01T00:00:0${i}.000Z`,
        status: "completed",
        toolName: "bash_run",
    }));
    const bounded = await req(asInstanceName("alpha"), "tool.listCalls");
    assert.deepEqual(harness.worker.lastReadToolCallsQuery, { limit: 200 });
    assert.equal(Array.isArray(bounded.payload), true);
    assert.deepEqual(
        (bounded.payload as Array<{ callId: string }>).map((r) => r.callId),
        ["large-call-2", "large-call-3"],
    );
    assert.equal(
        Buffer.byteLength(JSON.stringify(bounded.payload), "utf8") <= 8 * 1024 * 1024,
        true,
    );

    harness.worker.toolCalls = [
        {
            ...harness.worker.toolCalls[0]!,
            callId: "oversized-call",
            output: { text: "x".repeat(9 * 1024 * 1024) },
        },
    ];
    const oversized = await req(asInstanceName("alpha"), "tool.listCalls", {
        callIds: ["oversized-call"],
        limit: 1,
    });
    assert.equal(oversized.error?.code, controlErrorCodes.invalidTarget);
    assert.match(oversized.error?.message ?? "", /safe response size/u);

    const toolCallPayload = {
        input: { command: "pwd" },
        toolName: "bash_run",
        workspace: "/tmp/ws",
    };
    const toolReply = await req(asInstanceName("alpha"), "tool.call", toolCallPayload, "tui");
    assert.equal((toolReply.payload as { exitCode: number }).exitCode, 0);
    assert.equal(harness.worker.lastToolCall?.source, "tui");
    assert.equal(typeof harness.worker.lastToolCall?.requestId, "string");
    assert.equal(typeof harness.worker.lastToolCall?.ctxId, "string");

    const rejectedWeb = await req(asInstanceName("alpha"), "tool.call", toolCallPayload, "web");
    assert.equal(rejectedWeb.error?.code, "control.clientIdentityInvalid");
    assert.equal(harness.worker.lastToolCall?.source, "tui");

    const missingRoute = await req(asInstanceName("missing"), "process.snapshot");
    assert.equal(missingRoute.error?.code, "route_not_found");
    assert.match(missingRoute.error?.message ?? "", /No route for missing:process/u);

    const missingOp = await req(asInstanceName("alpha"), "process.missing");
    assert.equal(missingOp.error?.code, "method_not_found");
});

test("shared Control ToolCall history restores MCP purpose and explanation over RPC", async (t) => {
    const provenance: ToolCallProvenanceApi = {
        async decorate(instance, records) {
            assert.equal(instance, "alpha");
            return records.map((r) => ({
                ...r,
                purpose: "Diagnose process logs",
                explanation: "Check transport message sizes without changing runtime state",
            }));
        },
        flush: async () => {},
        record: async () => {},
        warmup: async () => {},
    };
    const harness = await startSocketServer(t, "control-socket", { provenance });
    harness.worker.toolCalls = [
        {
            callId: "audit-provenance",
            inputSummary: "Inspect logs",
            instance: asInstanceName("alpha"),
            source: "mcp",
            startedAt: "2026-10-15T08:00:00.000Z",
            status: "completed",
            toolName: "bash_run",
        },
    ];
    for (const peer of ["tui", "cli"] as const) {
        const result = await request(
            harness.socketPath,
            asInstanceName("alpha"),
            "tool.listCalls",
            { includeInput: false, includeOutput: false },
            peer,
        );
        assert.equal(result.error, undefined);
        const [record] = result.payload as unknown as ToolCallRecord[];
        assert.equal(record?.purpose, "Diagnose process logs");
        assert.equal(
            record?.explanation,
            "Check transport message sizes without changing runtime state",
        );
    }
});

test("local Control socket loads and rolls back a protected debug patch on a live worker object", async (t) => {
    const debug = new DebugPatchManager();
    const { socketPath, worker } = await startSocketServer(t, "control-debug-rpc", {
        debug,
        socketPrefix: "control-debug-rpc",
    });
    debug.registerTarget("worker:alpha", worker, {
        callTool: {
            project: (args) => ({ toolName: String(args[0]), input: args[1] as JsonValue }),
            scope: (args) => ({
                ctxId: (args[2] as { ctxId?: string })?.ctxId ?? "",
                toolName: String(args[0]),
            }),
        },
    });
    assert.deepEqual((await request(socketPath, "@control", "debug.targets")).payload, [
        { methods: ["callTool"], target: "worker:alpha" },
    ]);
    const loaded = (
        await request(socketPath, "@control", "debug.load", {
            scope: { ctxId: "ctx-own", toolName: "file_read" },
            source: `() => ({ action: "return", value: { patched: true } })`,
            target: "worker:alpha",
        })
    ).payload as { patchId: string; state: string };
    assert.equal(loaded.state, "active");
    assert.deepEqual(await worker.callTool("file_read", {}, { ctxId: "ctx-own", source: "mcp" }), {
        patched: true,
    });
    assert.deepEqual(
        await worker.callTool("file_read", {}, { ctxId: "ctx-other", source: "mcp" }),
        {
            exitCode: 0,
        },
    );
    assert.equal(worker.lastToolCall?.ctxId, "ctx-other");

    const listed = (await request(socketPath, "@control", "debug.list")).payload as Array<{
        patchId: string;
        state: string;
    }>;
    assert.deepEqual([listed[0]?.patchId, listed[0]?.state], [loaded.patchId, "active"]);
    const unloaded = (
        await request(socketPath, "@control", "debug.unload", { patchId: loaded.patchId })
    ).payload as { state: string };
    assert.equal(unloaded.state, "unloaded");
    assert.deepEqual(await worker.callTool("file_read", {}, { ctxId: "ctx-own", source: "mcp" }), {
        exitCode: 0,
    });
    assert.equal(worker.lastToolCall?.ctxId, "ctx-own");
});

test("config RPC masks the Web token across get, validate, and update responses", async (t) => {
    const homeDirectory = await createTestTempDirectory("config-rpc-home");
    t.after(() => rm(homeDirectory, { force: true, recursive: true }));
    const strongToken = "a".repeat(48);
    const configStore = new ControlConfigStore();
    let config = createDefaultControlConfig();
    config.web.auth = { mode: "token", token: strongToken };
    await configStore.write(config, homeDirectory);
    const engine = new ConfigEngine({
        configStore,
        getConfig: () => config,
        homeDirectory,
        runtimePreflight: { async assertAvailable() {} },
        setConfig: (next) => void (config = next),
    });
    const { socketPath } = await startSocketServer(t, "config-rpc-secret", {
        config: new ConfigEditorCoordinator({ engine }),
        instances: new InstanceRegistry([]),
        socketPrefix: "control-config-rpc",
    });

    const getReply = await request(socketPath, "@control", "config.get");
    assert.equal(getReply.error, undefined);
    const getPayload = getReply.payload as Record<string, JsonValue>;
    assert.equal((getPayload.web as Record<string, JsonValue>).token, MASKED_CONFIG_TOKEN);
    assert.equal(JSON.stringify(getPayload).includes(strongToken), false);

    const instances = (getPayload.instances as Array<Record<string, JsonValue>>).map((i) => ({
        ...i,
        security: { mode: (i.security as Record<string, JsonValue>).mode },
    }));
    const validateReply = await request(socketPath, "@control", "config.validate", {
        ...getPayload,
        instances,
    });
    assert.equal(validateReply.error, undefined);
    assert.equal(
        ((validateReply.payload as Record<string, JsonValue>).web as Record<string, JsonValue>)
            .token,
        MASKED_CONFIG_TOKEN,
    );
    assert.equal(JSON.stringify(validateReply.payload).includes(strongToken), false);

    const updateReply = await request(socketPath, "@control", "config.update", {
        web: { auth: "token", token: MASKED_CONFIG_TOKEN },
    });
    assert.equal(updateReply.error, undefined);
    assert.equal(JSON.stringify(updateReply.payload).includes(strongToken), false);
    assert.deepEqual(config.web.auth, { mode: "token", token: strongToken });
    assert.deepEqual((await configStore.readOrCreate(homeDirectory)).web.auth, {
        mode: "token",
        token: strongToken,
    });
});

test("ControlSocketServer rebuilds route bindings after registry changes", async (t) => {
    const objectCore = createObjectCore();
    const { registry, socketPath } = await startSocketServer(t, "route-snapshot", {
        instances: new InstanceRegistry([]),
        objectCore,
    });
    const missing = await request(socketPath, asInstanceName("alpha"), "process.snapshot");
    assert.equal(missing.error?.code, "route_not_found");
    assert.match(missing.error?.message ?? "", /No route for alpha:process/u);

    registry.add(createDescriptor(new FakeWorker("alpha")));
    objectCore.registry.notify("instance", "registry");
    const after = await request(socketPath, asInstanceName("alpha"), "process.snapshot");
    assert.equal(after.error, undefined);
    assert.equal((after.payload as { snapshot: { name: string } }).snapshot.name, "alpha");
});

test("interactive runtime receives stream input while the root handler is still running", async (t) => {
    const harness = await startSocketServer(t, "control-socket");
    const client = createClient(harness.socketPath);
    t.after(() => client.close());
    await negotiateClient(client, "cli");
    const stream = await client.open(asInstanceName("alpha"), "process", "start", {});
    t.after(() => void stream.close());

    await stream.send({
        name: "input",
        payload: { data: Buffer.from("hello").toString("base64") },
    });
    const output = await readStreamData(stream);
    assert.equal(output.name, "output");
    assert.deepEqual(output.payload, { chunk: "echo:hello" });

    const completed = await stream.readMessage();
    assert.equal(completed.type, "close");
    assert.deepEqual(
        [
            (completed.message as { ready: boolean }).ready,
            (completed.message as { daemonState: string }).daemonState,
        ],
        [true, "running"],
    );
    const stopped = await request(harness.socketPath, asInstanceName("alpha"), "process.stop");
    assert.deepEqual(
        [
            (stopped.payload as { ready: boolean }).ready,
            (stopped.payload as { daemonState: string }).daemonState,
        ],
        [false, "stopped"],
    );
});

test("terminal RPC streams real session input, resize, detach, and sequence resume", async (t) => {
    const { client, opened, process } = await openTerminalSession(t, "terminal-rpc");
    process.emit("before-attach");
    const attached = await client.open(asInstanceName("alpha"), "terminal", "attach", {
        fromSeq: 0,
        ...opened,
    });
    t.after(() => void attached.close());
    const seed = await readStreamData(attached);
    assert.equal(seed.name, "seed");
    assert.equal(
        (seed.payload as { session: { terminalId: string } }).session.terminalId,
        opened.terminalId,
    );
    const replay = await readStreamData(attached);
    assert.equal(replay.name, "output");
    assert.deepEqual(replay.payload, { data: "before-attach", seq: 1 });

    await attached.send({
        name: "input",
        payload: { clientSeq: 1, data: "printf ok\r", ...opened, version: 1 },
    });
    const inputAccepted = await readStreamData(attached);
    assert.equal(inputAccepted.name, "inputAccepted");
    assert.deepEqual(inputAccepted.payload, {
        clientSeq: 1,
        ...opened,
        requestId: (inputAccepted.payload as { requestId: string }).requestId,
        version: 1,
    });

    await attached.send({
        name: "resize",
        payload: { clientSeq: 2, cols: 120, rows: 40, ...opened, version: 1 },
    });
    const resized = await readStreamData(attached);
    assert.equal(resized.name, "resized");
    assert.deepEqual(resized.payload, {
        clientSeq: 2,
        ...opened,
        requestId: (resized.payload as { requestId: string }).requestId,
        version: 2,
    });
    assert.deepEqual(process.inputs, ["printf ok\r"]);
    assert.deepEqual(process.resizes, [{ cols: 120, rows: 40 }]);

    process.emit("live");
    assert.deepEqual((await readStreamData(attached)).payload, { data: "live", seq: 2 });
    await attached.send({ name: "ack", payload: { ...opened, throughSeq: 2, version: 2 } });
    await attached.close();
    process.emit("detached");
    assert.equal(process.killed, false);

    const resumed = await client.open(asInstanceName("alpha"), "terminal", "attach", {
        fromSeq: 2,
        ...opened,
    });
    t.after(() => void resumed.close());
    assert.equal((await readStreamData(resumed)).name, "seed");
    assert.deepEqual((await readStreamData(resumed)).payload, { data: "detached", seq: 3 });

    await client.request(asInstanceName("alpha"), "terminal", "kill", { ...opened, version: 2 });
    assert.equal(process.killed, true);
});

test("terminal stream cancels a slow attachment at the unacknowledged window without killing the PTY", async (t) => {
    const { client, opened, process } = await openTerminalSession(t, "terminal-window");
    const attached = await client.open(asInstanceName("alpha"), "terminal", "attach", {
        fromSeq: 0,
        ...opened,
    });
    assert.equal((await readStreamData(attached)).name, "seed");
    const firstBurst = "12345".repeat(123_000);
    process.emit(firstBurst);
    process.emit("67890".repeat(123_000));

    await assert.rejects(
        async () => {
            while (true) await attached.readMessage();
        },
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "stream.gap");
            return true;
        },
    );
    assert.equal(process.killed, false);

    const resumed = await client.open(asInstanceName("alpha"), "terminal", "attach", {
        fromSeq: 0,
        ...opened,
    });
    assert.equal((await readStreamData(resumed)).name, "seed");
    assert.deepEqual((await readStreamData(resumed)).payload, { data: firstBurst, seq: 1 });
    await resumed.close();
});

test(
    "a lost tool RPC reply reports uncertainty and reconnect does not repeat its completed side effect",
    { timeout: 5_000 },
    async (t) => {
        const harness = await startSocketServer(t, "control-socket");
        const directory = await createTestTempDirectory("lost-tool-reply");
        t.after(() => rm(directory, { force: true, recursive: true }));
        const marker = join(directory, "completed.json");
        const endpoint = new Endpoint({
            connectChannel: (signal) => LocalChannel.connect(harness.socketPath, { signal }),
        });
        t.after(() => endpoint.close());
        const service = new Rpc(await endpoint.connect("@control", "server"));
        t.after(() => service.close());
        await service.request("hello", {
            clientKind: "cli",
            protocolRange: CONTROL_PROTOCOL_RANGE,
        });
        const tool = new Rpc(await endpoint.connect("alpha", "tool"));
        t.after(() => tool.close());
        let executions = 0;
        harness.worker.callTool = async () => {
            executions += 1;
            await writeFile(marker, JSON.stringify({ executions, status: "completed" }));
            // Disconnect after durable effect before success reply.
            endpoint.close();
            return { exitCode: 0 };
        };
        await assert.rejects(
            tool.request("call", {
                toolName: "bash_run",
                input: { command: "fixture-side-effect" },
                workspace: directory,
            }),
            { code: "rpc.resultUncertain", retryable: false },
        );
        assert.deepEqual(JSON.parse(await readFile(marker, "utf8")), {
            executions: 1,
            status: "completed",
        });

        const reconnected = createClient(harness.socketPath);
        t.after(() => reconnected.close());
        await negotiateClient(reconnected, "cli");
        await reconnected.request("alpha", "tool", "listCalls", {});
        await new Promise<void>((r) => setImmediate(r));
        assert.equal(executions, 1);
        assert.deepEqual(JSON.parse(await readFile(marker, "utf8")), {
            executions: 1,
            status: "completed",
        });
    },
);

test("server.shutdown replies before invoking the shutdown action", async (t) => {
    let shutdownRequested = false;
    const { socketPath } = await startSocketServer(t, "shutdown-reply", {
        instances: new InstanceRegistry([]),
        shutdown: () => void (shutdownRequested = true),
    });
    const reply = await request(socketPath, "@control", "server.shutdown");
    assert.deepEqual(reply.payload, { accepted: true });
    await waitUntil(() => shutdownRequested, { timeoutMs: 1_000 });
});

class FakeTerminalProcess implements TerminalProcess {
    readonly inputs: string[] = [];
    readonly resizes: Array<{ cols: number; rows: number }> = [];
    killed = false;
    readonly #data = new Set<(data: string) => void>();
    readonly #exit = new Set<(exit: TerminalProcessExit) => void>();

    emit = (data: string) => {
        for (const l of [...this.#data]) l(data);
    };
    exit = (exit: TerminalProcessExit) => {
        for (const l of [...this.#exit]) l(exit);
    };
    kill = () => void (this.killed = true);
    onData = (l: (data: string) => void) => (this.#data.add(l), () => this.#data.delete(l));
    onExit = (l: (exit: TerminalProcessExit) => void) => (
        this.#exit.add(l),
        () => this.#exit.delete(l)
    );
    resize = (cols: number, rows: number) => void this.resizes.push({ cols, rows });
    write = (data: string) => void this.inputs.push(data);
}

class FakeWorker {
    readonly #name: string;
    readonly #events: Array<{
        at: string;
        data?: JsonValue;
        instanceName: string;
        seq: number;
        type: string;
    }> = [];
    #lastSeq = 0;
    #ready = false;
    lastReadLogsQuery?: { fromSeq?: number; limit?: number; maxDecodedBytes?: number };
    logMessage = "ready\n";
    lastReadToolCallsQuery?: ToolCallQuery;
    lastToolCall?: { ctxId?: string; requestId?: string; source?: string };
    toolCalls: ToolCallRecord[] = [];

    constructor(name: string) {
        this.#name = name;
    }

    snapshot() {
        return {
            connectionState: this.#ready ? "connected" : "disconnected",
            daemonState: this.#ready ? "running" : "stopped",
            lastSeq: this.#lastSeq,
            name: asInstanceName(this.#name),
            ready: this.#ready,
            status: this.#ready ? "ready" : "stopped",
        };
    }
    refreshStatus = async () => this.snapshot();
    async startInteractive(session: WorkerCommandInteractiveSession) {
        const input = await session.readInput();
        await session.writeOutput(`echo:${input?.toString("utf8") ?? ""}`);
        this.#ready = true;
        return this.snapshot();
    }
    stop = async () => ((this.#ready = false), this.snapshot());
    async readLogs(query: { fromSeq?: number; limit?: number; maxDecodedBytes?: number }) {
        this.lastReadLogsQuery = query;
        return [
            {
                at: new Date(0).toISOString(),
                instanceName: asInstanceName(this.#name),
                message: this.logMessage,
                seq: 1,
                stream: "stdout" as const,
            },
        ];
    }
    async callTool(
        _toolName: string,
        _input: JsonValue,
        options: { ctxId?: string; requestId?: string; source?: string },
    ) {
        this.lastToolCall = options;
        return { exitCode: 0 };
    }
    readToolCalls(query: ToolCallQuery = {}) {
        this.lastReadToolCallsQuery = query;
        return this.toolCalls;
    }
    listApprovals = () => [];
    getApproval = () => {
        throw new Error("unused");
    };
    decideApproval = () => {
        throw new Error("unused");
    };
    subscribe(fromSeq = 1) {
        const nextSeq = this.#events[0]?.seq ?? this.#lastSeq + 1;
        if (fromSeq < nextSeq) return { kind: "gap" as const, lastSeq: this.#lastSeq, nextSeq };
        return {
            events: this.#events.filter((e) => e.seq >= fromSeq),
            kind: "events" as const,
            lastSeq: this.#lastSeq,
        };
    }
}
