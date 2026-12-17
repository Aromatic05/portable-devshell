import assert from "node:assert/strict";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import type { WorkerCommandInteractiveSession } from "../../../../../core/src/instance/Api.ts";
import type { WorkerInstance } from "../../../../../core/src/instance/runtime/index.ts";
import type { TerminalProcess, TerminalProcessExit } from "../../../../../core/src/terminal/Api.ts";
import {
    CONTROL_PROTOCOL_RANGE,
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    LocalChannel,
    Rpc,
    Stream,
    asInstanceName,
    MASKED_CONFIG_TOKEN,
    createDefaultControlConfig,
    controlErrorCodes,
    toRemoteErrorBody,
    type RemoteErrorBody,
    type ControlStreamMessage,
    type JsonValue,
    type MessageStream,
    type ToolCallQuery,
    type ToolCallProvenanceApi,
    type ToolCallRecord,
} from "@portable-devshell/shared";

import { ControlRouteRegistry } from "../../../../src/server/Route.ts";
import type { OperationalOverviewApi } from "../../../../src/overview/Api.ts";
import { ConfigEditorCoordinator } from "../../../../src/config/editor/index.ts";
import { ConfigEngine } from "../../../../src/config/engine/index.ts";
import { CommentExtension } from "@portable-devshell/comment-extension";
import { databaseCapability } from "../../../../../../extensions/comment/test/helpers/Database.ts";
import { ControlConfigStore } from "../../../../src/config/store/index.ts";
import { DebugPatchManager } from "../../../../src/debug/Patch.ts";
import { InstanceRegistry } from "../../../../src/instance/Registry.ts";
import { createObjectCore } from "../../../../src/object/Public.ts";
import { ControlSocketServer } from "../../../../src/server/transport/endpoint/Socket.ts";
import { createTestIpcPath } from "../../../../../../test/TestPlatformSupport.ts";
import { createTestInstanceDescriptor } from "../../../support/ControlFixtures.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";
import { cleanupInOrder } from "../../../../../../test/TestCleanup.ts";

interface Harness {
    cleanup(): Promise<void>;
    registry: InstanceRegistry;
    routes: ControlRouteRegistry;
    server: ControlSocketServer;
    socketPath: string;
    worker: FakeWorker;
}

test("ControlSocketServer routes canonical control and instance operations over dedicated connections", async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());

    if (process.platform !== "win32") {
        assert.equal((await stat(harness.socketPath)).mode & 0o777, 0o600);
    }

    assert.deepEqual(
        (await request(harness.socketPath, "@control", "server.ping")).payload,
        { pong: true },
    );
    assert.deepEqual(
        (await request(harness.socketPath, "@control", "server.status"))
            .payload,
        {
            degraded: false,
            degradedServices: [],
            instanceCount: 1,
            ok: true,
            pid: process.pid,
            ready: true,
        },
    );
    assert.deepEqual(
        (
            await request(
                harness.socketPath,
                "@control",
                "server.hello",
                {
                    clientKind: "tui",
                    protocolRange: CONTROL_PROTOCOL_RANGE,
                },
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
            await request(
                harness.socketPath,
                "@control",
                "server.hello",
                {
                    clientKind: "tui",
                    protocolRange: { max: "2.0.0", min: "2.0.0" },
                },
                "tui",
            )
        ).error?.code,
        "protocol.versionUnsupported",
    );
    assert.equal(
        (
            await request(
                harness.socketPath,
                "@control",
                "server.hello",
                {
                    clientKind: "web",
                    protocolRange: CONTROL_PROTOCOL_RANGE,
                },
                "web",
            )
        ).error?.code,
        "control.clientIdentityInvalid",
    );

    const listed = (
        await request(harness.socketPath, "@control", "instance.listInstances")
    ).payload as Array<{
        name: string;
    }>;
    assert.equal(listed[0]?.name, "alpha");

    const overview = (
        await request(harness.socketPath, "@control", "overview.get")
    ).payload as {
        counts: { instancesAttention: number; instancesTotal: number };
    };
    assert.equal(overview.counts.instancesTotal, 1);
    assert.equal(overview.counts.instancesAttention, 0);

    const snapshot = await request(
        harness.socketPath,
        asInstanceName("alpha"),
        "process.snapshot",
    );
    assert.equal((snapshot.payload as { lastSeq: number }).lastSeq, 0);

    const goals = await request(
        harness.socketPath,
        asInstanceName("alpha"),
        "task.getGoals",
    );
    assert.deepEqual(goals.payload, { goals: [], lastSeq: 0 });

    await request(
        harness.socketPath,
        asInstanceName("alpha"),
        "process.readLogs",
        { limit: 1_000 },
    );
    assert.deepEqual(harness.worker.lastReadLogsQuery, {
        limit: 100,
        maxDecodedBytes: 1024 * 1024,
    });

    // The real route must bound a large log before encoding an Envelope.
    // The fixture deliberately does not shorten the Worker response.
    harness.worker.logMessage = "\u0000".repeat(17 * 1024 * 1024);
    const hugeLogs = await request(
        harness.socketPath, asInstanceName("alpha"), "process.readLogs",
        undefined, "tui",
    );
    assert.equal(hugeLogs.error, undefined);
    assert.deepEqual(harness.worker.lastReadLogsQuery,
        { limit: 100, maxDecodedBytes: 1024 * 1024 });
    const projectedLog = (hugeLogs.payload as Array<{ message: string; truncated?: boolean }>)[0]!;
    assert.equal(projectedLog.truncated, true);
    assert.match(projectedLog.message, /log entry truncated for transport/u);
    assert.ok(Buffer.byteLength(projectedLog.message, "utf8") <= 1024 * 1024);
    harness.worker.logMessage = "ready\n";

    await request(harness.socketPath, asInstanceName("alpha"), "process.readLogs",
        { fromSeq: 42, limit: 1_000, maxDecodedBytes: 2048 });
    assert.deepEqual(harness.worker.lastReadLogsQuery,
        { fromSeq: 42, limit: 100, maxDecodedBytes: 2048 });

    harness.worker.toolCalls = [1, 2, 3].map((index): ToolCallRecord => ({
        callId: `large-call-${index}`,
        inputSummary: `large-call-${index}`,
        instance: asInstanceName("alpha"),
        output: { text: "x".repeat(3 * 1024 * 1024) },
        source: "cli",
        startedAt: `2026-09-01T00:00:0${index}.000Z`,
        status: "completed",
        toolName: "bash_run",
    }));
    const boundedToolCalls = await request(
        harness.socketPath,
        asInstanceName("alpha"),
        "tool.listCalls",
    );
    assert.deepEqual(harness.worker.lastReadToolCallsQuery, { limit: 200 });
    assert.equal(Array.isArray(boundedToolCalls.payload), true);
    const boundedToolCallIds = Array.isArray(boundedToolCalls.payload)
        ? boundedToolCalls.payload.map(readToolCallId)
        : [];
    assert.deepEqual(boundedToolCallIds, ["large-call-2", "large-call-3"]);
    assert.equal(
        Buffer.byteLength(JSON.stringify(boundedToolCalls.payload), "utf8") <=
            8 * 1024 * 1024,
        true,
    );

    harness.worker.toolCalls = [
        {
            ...harness.worker.toolCalls[0]!,
            callId: "oversized-call",
            output: { text: "x".repeat(9 * 1024 * 1024) },
        },
    ];
    const oversizedToolCall = await request(
        harness.socketPath,
        asInstanceName("alpha"),
        "tool.listCalls",
        { callIds: ["oversized-call"], limit: 1 },
    );
    assert.equal(
        oversizedToolCall.error?.code,
        controlErrorCodes.invalidTarget,
    );
    assert.match(oversizedToolCall.error?.message ?? "", /safe response size/u);

    const toolReply = await request(
        harness.socketPath,
        asInstanceName("alpha"),
        "tool.call",
        {
            input: { command: "pwd" },
            toolName: "bash_run",
            workspace: "/tmp/ws",
        },
        "tui",
    );
    assert.equal((toolReply.payload as { exitCode: number }).exitCode, 0);
    assert.equal(harness.worker.lastToolCall?.source, "tui");
    assert.equal(typeof harness.worker.lastToolCall?.requestId, "string");
    assert.equal(typeof harness.worker.lastToolCall?.ctxId, "string");

    const rejectedWeb = await request(
        harness.socketPath,
        asInstanceName("alpha"),
        "tool.call",
        {
            input: { command: "pwd" },
            toolName: "bash_run",
            workspace: "/tmp/ws",
        },
        "web",
    );
    assert.equal(rejectedWeb.error?.code, "control.clientIdentityInvalid");
    assert.equal(harness.worker.lastToolCall?.source, "tui");

    const missingRoute = await request(
        harness.socketPath,
        asInstanceName("missing"),
        "process.snapshot",
    );
    assert.equal(missingRoute.error?.code, "route_not_found");
    assert.match(missingRoute.error?.message ?? "", /No route for missing:process/u);

    const missingOperation = await request(
        harness.socketPath,
        asInstanceName("alpha"),
        "process.missing",
    );
    assert.equal(missingOperation.error?.code, "method_not_found");
});

test("shared Control ToolCall history restores MCP purpose and explanation over RPC", async (t) => {
    const provenance: ToolCallProvenanceApi = {
        async decorate(instance, records) {
            assert.equal(instance, "alpha");
            return records.map((record) => ({
                ...record,
                purpose: "Diagnose process logs",
                explanation: "Check transport message sizes without changing runtime state",
            }));
        },
        async flush() {},
        async record() {},
        async warmup() {},
    };
    const harness = await createHarness(provenance);
    t.after(() => harness.cleanup());
    harness.worker.toolCalls = [{
        callId: "audit-provenance",
        inputSummary: "Inspect logs",
        instance: asInstanceName("alpha"),
        source: "mcp",
        startedAt: "2026-10-15T08:00:00.000Z",
        status: "completed",
        toolName: "bash_run",
    }];
    for (const peer of ["tui", "cli"] as const) {
        const result = await request(harness.socketPath, asInstanceName("alpha"),
            "tool.listCalls", { includeInput: false, includeOutput: false }, peer);
        assert.equal(result.error, undefined);
        assert.ok(Array.isArray(result.payload));
        const [record] = result.payload as unknown as ToolCallRecord[];
        assert.equal(record?.purpose, "Diagnose process logs");
        assert.equal(record?.explanation,
            "Check transport message sizes without changing runtime state");
    }
});

test("local Control socket loads and rolls back a protected debug patch on a live worker object", async (t) => {
    const directory = await createTestTempDirectory("control-debug-rpc");
    const socketPath = createTestIpcPath("control-debug-rpc", directory);
    const worker = new FakeWorker("alpha");
    const registry = new InstanceRegistry([createDescriptor(worker)]);
    const debug = new DebugPatchManager();
    debug.registerTarget("worker:alpha", worker, {
        callTool: {
            project: (args) => ({ toolName: String(args[0]), input: args[1] as JsonValue }),
            scope: (args) => ({ ctxId: (args[2] as { ctxId?: string })?.ctxId ?? "", toolName: String(args[0]) }),
        },
    });
    const routes = new ControlRouteRegistry({
        debug,
        instances: registry,
        overview: createTestOverview(),
        shutdown() {},
    });
    const server = new ControlSocketServer({ routes, socketPath });
    await server.start();
    t.after(async () => {
        await cleanupInOrder(
            () => server.stop(),
            () => debug.dispose(),
            () => routes.dispose(),
            () => rm(directory, { force: true, recursive: true }),
        );
    });

    assert.deepEqual(
        (await request(socketPath, "@control", "debug.targets")).payload,
        [{ methods: ["callTool"], target: "worker:alpha" }],
    );
    const loaded = (
        await request(socketPath, "@control", "debug.load", {
            scope: { ctxId: "ctx-own", toolName: "file_read" },
            source: `() => ({ action: "return", value: { patched: true } })`,
            target: "worker:alpha",
        })
    ).payload as { patchId: string; state: string };
    assert.equal(loaded.state, "active");

    assert.deepEqual(
        await worker.callTool(
            "file_read",
            {},
            { ctxId: "ctx-own", source: "mcp" },
        ),
        { patched: true },
    );
    assert.deepEqual(
        await worker.callTool(
            "file_read",
            {},
            { ctxId: "ctx-other", source: "mcp" },
        ),
        { exitCode: 0 },
    );
    assert.equal(worker.lastToolCall?.ctxId, "ctx-other");

    const listed = (await request(socketPath, "@control", "debug.list"))
        .payload as Array<{
        patchId: string;
        state: string;
    }>;
    assert.equal(listed[0]?.patchId, loaded.patchId);
    assert.equal(listed[0]?.state, "active");

    const unloaded = (
        await request(socketPath, "@control", "debug.unload", {
            patchId: loaded.patchId,
        })
    ).payload as { state: string };
    assert.equal(unloaded.state, "unloaded");
    assert.deepEqual(
        await worker.callTool(
            "file_read",
            {},
            { ctxId: "ctx-own", source: "mcp" },
        ),
        { exitCode: 0 },
    );
    assert.equal(worker.lastToolCall?.ctxId, "ctx-own");
});

test("config RPC masks the Web token across get, validate, and update responses", async (t) => {
    const directory = await createTestTempDirectory("config-rpc-secret");
    const homeDirectory = join(directory, "home");
    const socketPath = createTestIpcPath("control-config-rpc", directory);
    const strongToken = "a".repeat(48);
    const configStore = new ControlConfigStore();
    let config = createDefaultControlConfig();
    config.web.auth = { mode: "token", token: strongToken };
    await configStore.write(config, homeDirectory);

    const registry = new InstanceRegistry([]);
    const engine = new ConfigEngine({
        configStore,
        getConfig: () => config,
        homeDirectory,
        runtimePreflight: { async assertAvailable() {} },
        setConfig: (next) => {
            config = next;
        },
    });
    const editor = new ConfigEditorCoordinator({ engine });
    const routes = new ControlRouteRegistry({
        config: editor,
        instances: registry,
        overview: createTestOverview(),
        shutdown() {},
    });
    const server = new ControlSocketServer({ routes, socketPath });
    await server.start();
    t.after(async () => {
        await cleanupInOrder(
            () => server.stop(),
            () => routes.dispose(),
            () => rm(directory, { force: true, recursive: true }),
        );
    });

    const getReply = await request(socketPath, "@control", "config.get");
    assert.equal(getReply.error, undefined);
    const getPayload = getReply.payload as Record<string, JsonValue>;
    assert.equal(
        (getPayload.web as Record<string, JsonValue>).token,
        MASKED_CONFIG_TOKEN,
    );
    assert.equal(JSON.stringify(getPayload).includes(strongToken), false);

    const instances = (
        getPayload.instances as Array<Record<string, JsonValue>>
    ).map((instance) => {
        const security = instance.security as Record<string, JsonValue>;
        return { ...instance, security: { mode: security.mode } };
    });
    const validateReply = await request(
        socketPath,
        "@control",
        "config.validate",
        {
            ...getPayload,
            instances,
        },
    );
    assert.equal(validateReply.error, undefined);
    assert.equal(
        (
            (validateReply.payload as Record<string, JsonValue>).web as Record<
                string,
                JsonValue
            >
        ).token,
        MASKED_CONFIG_TOKEN,
    );
    assert.equal(
        JSON.stringify(validateReply.payload).includes(strongToken),
        false,
    );

    const updateReply = await request(socketPath, "@control", "config.update", {
        web: { auth: "token", token: MASKED_CONFIG_TOKEN },
    });
    assert.equal(updateReply.error, undefined);
    assert.equal(
        JSON.stringify(updateReply.payload).includes(strongToken),
        false,
    );
    assert.deepEqual(config.web.auth, { mode: "token", token: strongToken });
    assert.deepEqual((await configStore.readOrCreate(homeDirectory)).web.auth, {
        mode: "token",
        token: strongToken,
    });
});

test("ControlSocketServer exposes server-backed Message preferences through the control route", async (t) => {
    const directory = await createTestTempDirectory("message-preference-rpc");
    const socketPath = createTestIpcPath("message-preference-rpc", directory);
    const comment = new CommentExtension({
        instances: {
            list: () => [],
            onChange: () => () => undefined,
        },
        preferencesFile: join(directory, "message-preferences.json"),
        database: databaseCapability(() =>
            join(directory, "message-preferences.sqlite3"),
        ),
    });
    const routes = new ControlRouteRegistry({
        extensionRoutes: {
            modules(scope) {
                return scope === "control" ? comment.routes.control() : [];
            },
            onChange() {
                return () => undefined;
            },
        },
        instances: new InstanceRegistry([]),
        overview: createTestOverview(),
        shutdown() {},
    });
    const server = new ControlSocketServer({ routes, socketPath });
    await server.start();
    t.after(async () => {
        await cleanupInOrder(
            () => server.stop(),
            () => routes.dispose(),
            () => comment.close(),
            () => rm(directory, { force: true, recursive: true }),
        );
    });

    const initialPreferences = await request(
        socketPath,
        "@control",
        "message.preferences",
        undefined,
        "tui",
    );
    assert.equal(
        initialPreferences.error,
        undefined,
        JSON.stringify(initialPreferences.error),
    );
    assert.deepEqual(initialPreferences.payload, {
        hiddenContexts: {},
        orderByWorkspace: {},
        titles: {},
        version: 1,
        workspaceOrder: [],
    });

    const updated = (
        await request(
            socketPath,
            "@control",
            "message.updatePreferences",
            {
                orderByWorkspace: {
                    "/work/portable-devshell": [
                        "alpha\u0000ctx-b",
                        "alpha\u0000ctx-a",
                    ],
                },
                titles: { "alpha\u0000ctx-a": "Audit regression" },
                workspaceOrder: ["/work/portable-devshell"],
            },
            "tui",
        )
    ).payload;
    assert.deepEqual(updated, {
        hiddenContexts: {},
        orderByWorkspace: {
            "/work/portable-devshell": ["alpha\u0000ctx-b", "alpha\u0000ctx-a"],
        },
        titles: { "alpha\u0000ctx-a": "Audit regression" },
        version: 1,
        workspaceOrder: ["/work/portable-devshell"],
    });
    assert.deepEqual(
        (
            await request(
                socketPath,
                "@control",
                "message.preferences",
                undefined,
                "tui",
            )
        ).payload,
        updated,
    );
    assert.equal(
        (
            await request(
                socketPath,
                "@control",
                "message.updatePreferences",
                { unknown: true },
                "tui",
            )
        ).error?.code,
        controlErrorCodes.invalidTarget,
    );
});

test("ControlSocketServer rebuilds route bindings after registry changes", async (t) => {
    const directory = await createTestTempDirectory("route-snapshot");
    const socketPath = createTestIpcPath("control-rpc", directory);
    const registry = new InstanceRegistry([]);
    const objectCore = createObjectCore();
    const routes = new ControlRouteRegistry({
        instances: registry,
        objectCore,
        overview: createTestOverview(),
        shutdown() {},
    });
    const server = new ControlSocketServer({ routes, socketPath });
    await server.start();
    t.after(async () => {
        await cleanupInOrder(
            () => server.stop(),
            () => routes.dispose(),
            () => objectCore.dispose(),
            () => rm(directory, { force: true, recursive: true }),
        );
    });

    const missingRoute = await request(
        socketPath,
        asInstanceName("alpha"),
        "process.snapshot",
    );
    assert.equal(missingRoute.error?.code, "route_not_found");
    assert.match(missingRoute.error?.message ?? "", /No route for alpha:process/u);

    registry.add(createDescriptor(new FakeWorker("alpha")));
    objectCore.registry.notify("instance", "registry");

    const after = await request(
        socketPath,
        asInstanceName("alpha"),
        "process.snapshot",
    );
    assert.equal(after.error, undefined);
    assert.equal(
        (after.payload as { snapshot: { name: string } }).snapshot.name,
        "alpha",
    );
});

test("interactive runtime receives stream input while the root handler is still running", async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());
    const client = createClient(harness.socketPath, "cli");
    await negotiateClient(client, "cli");
    const stream = await client.open(
        asInstanceName("alpha"),
        "process",
        "start",
        {},
    );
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
    assert.equal((completed.message as { ready: boolean }).ready, true);
    assert.equal((completed.message as { daemonState: string }).daemonState, "running");

    const stopped = await request(
        harness.socketPath,
        asInstanceName("alpha"),
        "process.stop",
    );
    assert.equal((stopped.payload as { ready: boolean }).ready, false);
    assert.equal((stopped.payload as { daemonState: string }).daemonState, "stopped");
});

test("terminal RPC streams real session input, resize, detach, and sequence resume", async (t) => {
    const directory = await createTestTempDirectory("terminal-rpc");
    const socketPath = createTestIpcPath("terminal-rpc", directory);
    const process = new FakeTerminalProcess();
    const descriptor = createTestInstanceDescriptor(
        new FakeWorker("alpha") as unknown as WorkerInstance,
        {
            name: "alpha",
            terminalProcess: process,
        },
    );
    const routes = new ControlRouteRegistry({
        instances: new InstanceRegistry([descriptor]),
        overview: createTestOverview(),
        shutdown() {},
    });
    const server = new ControlSocketServer({ routes, socketPath });
    await server.start();
    t.after(async () => {
        await cleanupInOrder(
            () => server.stop(),
            () => routes.dispose(),
            () => rm(directory, { force: true, recursive: true }),
        );
    });

    const client = createClient(socketPath, "tui");
    await negotiateClient(client, "tui");
    const opened = await client.request<{
        generation: number;
        terminalId: string;
    }>(asInstanceName("alpha"), "terminal", "open", {
        cols: 80,
        rows: 24,
        workspace: "/tmp/ws",
    });
    process.emit("before-attach");

    const attached = await client.open(
        asInstanceName("alpha"),
        "terminal",
        "attach",
        {
            fromSeq: 0,
            generation: opened.generation,
            terminalId: opened.terminalId,
        },
    );
    t.after(() => void attached.close());
    const seed = await readStreamData(attached);
    assert.equal(seed.name, "seed");
    assert.equal(
        (seed.payload as { session: { terminalId: string } }).session
            .terminalId,
        opened.terminalId,
    );
    const replay = await readStreamData(attached);
    assert.equal(replay.name, "output");
    assert.deepEqual(replay.payload, { data: "before-attach", seq: 1 });

    await attached.send({
        name: "input",
        payload: {
            clientSeq: 1,
            data: "printf ok\r",
            generation: opened.generation,
            terminalId: opened.terminalId,
            version: 1,
        },
    });
    const inputAccepted = await readStreamData(attached);
    assert.equal(inputAccepted.name, "inputAccepted");
    assert.deepEqual(inputAccepted.payload, {
        clientSeq: 1,
        generation: opened.generation,
        requestId: (inputAccepted.payload as { requestId: string }).requestId,
        terminalId: opened.terminalId,
        version: 1,
    });

    await attached.send({
        name: "resize",
        payload: {
            clientSeq: 2,
            cols: 120,
            generation: opened.generation,
            rows: 40,
            terminalId: opened.terminalId,
            version: 1,
        },
    });
    const resized = await readStreamData(attached);
    assert.equal(resized.name, "resized");
    assert.deepEqual(resized.payload, {
        clientSeq: 2,
        generation: opened.generation,
        requestId: (resized.payload as { requestId: string }).requestId,
        terminalId: opened.terminalId,
        version: 2,
    });
    assert.deepEqual(process.inputs, ["printf ok\r"]);
    assert.deepEqual(process.resizes, [{ cols: 120, rows: 40 }]);

    process.emit("live");
    assert.deepEqual((await readStreamData(attached)).payload, {
        data: "live",
        seq: 2,
    });
    await attached.send({
        name: "ack",
        payload: {
            generation: opened.generation,
            terminalId: opened.terminalId,
            throughSeq: 2,
            version: 2,
        },
    });
    await attached.close();
    process.emit("detached");
    assert.equal(process.killed, false);

    const resumed = await client.open(
        asInstanceName("alpha"),
        "terminal",
        "attach",
        {
            fromSeq: 2,
            generation: opened.generation,
            terminalId: opened.terminalId,
        },
    );
    t.after(() => void resumed.close());
    assert.equal((await readStreamData(resumed)).name, "seed");
    assert.deepEqual((await readStreamData(resumed)).payload, {
        data: "detached",
        seq: 3,
    });

    await client.request(asInstanceName("alpha"), "terminal", "kill", {
        generation: opened.generation,
        terminalId: opened.terminalId,
        version: 2,
    });
    assert.equal(process.killed, true);
});

test("terminal stream cancels a slow attachment at the unacknowledged window without killing the PTY", async (t) => {
    const directory = await createTestTempDirectory("terminal-window");
    const socketPath = createTestIpcPath("terminal-window", directory);
    const process = new FakeTerminalProcess();
    const descriptor = createTestInstanceDescriptor(
        new FakeWorker("alpha") as unknown as WorkerInstance,
        { name: "alpha", terminalProcess: process },
    );
    const routes = new ControlRouteRegistry({
        instances: new InstanceRegistry([descriptor]),
        overview: createTestOverview(),
        shutdown() {},
    });
    const server = new ControlSocketServer({ routes, socketPath });
    await server.start();
    t.after(async () => {
        await cleanupInOrder(
            () => server.stop(),
            () => routes.dispose(),
            () => rm(directory, { force: true, recursive: true }),
        );
    });

    const client = createClient(socketPath, "tui");
    await negotiateClient(client, "tui");
    const opened = await client.request<{
        generation: number;
        terminalId: string;
    }>(asInstanceName("alpha"), "terminal", "open", {
        cols: 80,
        rows: 24,
        workspace: "/tmp/ws",
    });
    const attached = await client.open(
        asInstanceName("alpha"),
        "terminal",
        "attach",
        {
            fromSeq: 0,
            generation: opened.generation,
            terminalId: opened.terminalId,
        },
    );
    assert.equal((await readStreamData(attached)).name, "seed");
    // The production terminal route has a 1 MiB unacknowledged-output window;
    // exercise cumulative backpressure rather than the retired tiny fixture.
    const firstBurst = "12345".repeat(123_000);
    const secondBurst = "67890".repeat(123_000);
    process.emit(firstBurst);
    process.emit(secondBurst);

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

    const resumed = await client.open(
        asInstanceName("alpha"),
        "terminal",
        "attach",
        {
            fromSeq: 0,
            generation: opened.generation,
            terminalId: opened.terminalId,
        },
    );
    assert.equal((await readStreamData(resumed)).name, "seed");
    assert.deepEqual((await readStreamData(resumed)).payload, {
        data: firstBurst,
        seq: 1,
    });
    await resumed.close();
});

test("a lost tool RPC reply reports uncertainty and reconnect does not repeat its completed side effect", { timeout: 5_000 }, async (t) => {
    const harness = await createHarness();
    t.after(() => harness.cleanup());
    const directory = await createTestTempDirectory("lost-tool-reply");
    t.after(() => rm(directory, { force: true, recursive: true }));
    const marker = join(directory, "completed.json");
    const endpoint = new Endpoint({
        connectChannel: (signal) => LocalChannel.connect(harness.socketPath, { signal }),
    });
    t.after(() => endpoint.close());
    const service = new Rpc(await endpoint.connect("@control", "server"));
    t.after(() => service.close());
    await service.request("hello", { clientKind: "cli", protocolRange: CONTROL_PROTOCOL_RANGE });
    const tool = new Rpc(await endpoint.connect("alpha", "tool"));
    t.after(() => tool.close());
    let executions = 0;
    harness.worker.callTool = async () => {
        executions += 1;
        await writeFile(marker, JSON.stringify({ executions, status: "completed" }));
        // Disconnect only after the durable effect, before the handler returns
        // and Control can send its success reply. Keep the Rpc open so this
        // exercises physical transport loss rather than Rpc.close().
        endpoint.close();
        return { exitCode: 0 };
    };
    await assert.rejects(tool.request("call", {
        toolName: "bash_run", input: { command: "fixture-side-effect" }, workspace: directory,
    }), { code: "rpc.resultUncertain", retryable: false });
    assert.deepEqual(JSON.parse(await readFile(marker, "utf8")), { executions: 1, status: "completed" });

    const reconnected = createClient(harness.socketPath, "cli");
    t.after(() => reconnected.close());
    await negotiateClient(reconnected, "cli");
    await reconnected.request("alpha", "tool", "listCalls", {});
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(executions, 1);
    assert.deepEqual(JSON.parse(await readFile(marker, "utf8")), { executions: 1, status: "completed" });
});

test("server.shutdown replies before invoking the shutdown action", async (t) => {
    const directory = await createTestTempDirectory("shutdown-reply");
    const socketPath = createTestIpcPath("control-rpc", directory);
    let shutdownRequested = false;
    const routes = new ControlRouteRegistry({
        instances: new InstanceRegistry([]),
        overview: createTestOverview(),
        shutdown() {
            shutdownRequested = true;
        },
    });
    const server = new ControlSocketServer({ routes, socketPath });
    await server.start();
    t.after(async () => {
        await cleanupInOrder(
            () => server.stop(),
            () => routes.dispose(),
            () => rm(directory, { force: true, recursive: true }),
        );
    });

    const reply = await request(socketPath, "@control", "server.shutdown");
    assert.deepEqual(reply.payload, { accepted: true });
    await waitFor(() => shutdownRequested);
});

async function createHarness(provenance?: ToolCallProvenanceApi): Promise<Harness> {
    const directory = await createTestTempDirectory("control-socket");
    const socketPath = createTestIpcPath("control-rpc", directory);
    const worker = new FakeWorker("alpha");
    const registry = new InstanceRegistry([createDescriptor(worker)]);
    const routes = new ControlRouteRegistry({
        instances: registry,
        overview: createTestOverview(),
        shutdown() {},
        ...(provenance === undefined ? {} : { toolCallProvenance: provenance }),
    });
    const server = new ControlSocketServer({ routes, socketPath });
    await server.start();
    return {
        async cleanup() {
            await cleanupInOrder(
                () => server.stop(),
                () => routes.dispose(),
                () => rm(directory, { force: true, recursive: true }),
            );
        },
        registry,
        routes,
        server,
        socketPath,
        worker,
    };
}

function createDescriptor(worker: FakeWorker) {
    return createTestInstanceDescriptor(worker as unknown as WorkerInstance, {
        name: "alpha",
    });
}

interface TestClient {
    close(): void;
    open(
        host: string,
        port: string,
        name: string,
        payload?: JsonValue,
    ): Promise<MessageStream>;
    request<T = JsonValue>(
        host: string,
        port: string,
        operation: string,
        payload?: JsonValue,
    ): Promise<T>;
}

function createTestOverview(): OperationalOverviewApi {
    return {
        async read() {
            return {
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
                instances: [{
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
                }],
                todos: [],
            };
        },
    };
}

function createClient(
    socketPath: string,
    _peer: "cli" | "tui" | "web",
): TestClient {
    const endpoint = new Endpoint({
        connectChannel: (signal) =>
            LocalChannel.connect(socketPath, { signal }),
    });
    const protocols: Array<Rpc | Stream> = [];
    const rpcs = new Map<string, Rpc>();
    return {
        close() {
            for (const protocol of protocols) protocol.close();
            endpoint.close();
        },
        async open(host, port, name, payload) {
            const protocol = new Stream(await endpoint.connect(host, port));
            protocols.push(protocol);
            return await protocol.open(name, payload);
        },
        async request<T = JsonValue>(
            host: string,
            port: string,
            operation: string,
            payload?: JsonValue,
        ) {
            const key = `${host}\u0000${port}`;
            let rpc = rpcs.get(key);
            if (rpc === undefined) {
                rpc = new Rpc(await endpoint.connect(host, port));
                rpcs.set(key, rpc);
                protocols.push(rpc);
            }
            return (await rpc.request(operation, payload)) as T;
        },
    };
}

async function negotiateClient(
    connection: TestClient,
    peer: "cli" | "tui" | "web",
): Promise<void> {
    await connection.request("@control", "server", "hello", {
        clientKind: peer,
        protocolRange: CONTROL_PROTOCOL_RANGE,
    });
}

function readToolCallId(value: JsonValue): string {
    if (value === null || Array.isArray(value) || typeof value !== "object")
        throw new Error("tool.listCalls returned a non-object record");
    if (typeof value.callId !== "string")
        throw new Error("tool.listCalls returned a record without callId");
    return value.callId;
}

interface RequestResult {
    error?: RemoteErrorBody;
    payload?: JsonValue;
}

const CONTROL_OBJECT_PATHS: Readonly<Record<string, string>> = {
    artifact: "/control/artifacts",
    auth: "/control/auth",
    config: "/control/config",
    connection: "/network/reverse",
    context: "/contexts",
    debug: "/debug/patches",
    extension: "/control/extensions",
    instance: "/control/instances",
    overview: "/control/overview",
    peer: "/network/peers",
    secret: "/control/secret",
    server: "/control/server",
};

async function request(
    socketPath: string,
    destination: string,
    name: string,
    payload?: JsonValue,
    peer: "cli" | "tui" | "web" = "cli",
): Promise<RequestResult> {
    const [port, operation] = name.split(".");
    const connection = createClient(socketPath, peer);
    try {
        if (name !== "server.hello") await negotiateClient(connection, peer);
        const objectPath =
            destination === "@control" && name !== "server.hello"
                ? CONTROL_OBJECT_PATHS[port!]
                : undefined;
        if (objectPath !== undefined) {
            return {
                payload: (await connection.request(
                    destination,
                    "object",
                    "invoke",
                    {
                        ...(payload === undefined ? {} : { input: payload }),
                        method: operation!,
                        path: objectPath,
                    },
                )) as JsonValue,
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

async function readStreamData(
    stream: MessageStream,
): Promise<ControlStreamMessage> {
    const next = await stream.readMessage();
    assert.equal(next.type, "data");
    return next.message as ControlStreamMessage;
}

class FakeTerminalProcess implements TerminalProcess {
    readonly inputs: string[] = [];
    readonly resizes: Array<{ cols: number; rows: number }> = [];
    killed = false;
    readonly #data = new Set<(data: string) => void>();
    readonly #exit = new Set<(exit: TerminalProcessExit) => void>();

    emit(data: string): void {
        for (const listener of [...this.#data]) listener(data);
    }

    exit(exit: TerminalProcessExit): void {
        for (const listener of [...this.#exit]) listener(exit);
    }

    kill(): void {
        this.killed = true;
    }

    onData(listener: (data: string) => void): () => void {
        this.#data.add(listener);
        return () => this.#data.delete(listener);
    }

    onExit(listener: (exit: TerminalProcessExit) => void): () => void {
        this.#exit.add(listener);
        return () => this.#exit.delete(listener);
    }

    resize(cols: number, rows: number): void {
        this.resizes.push({ cols, rows });
    }

    write(data: string): void {
        this.inputs.push(data);
    }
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

    async refreshStatus() {
        return this.snapshot();
    }

    async startInteractive(session: WorkerCommandInteractiveSession) {
        const input = await session.readInput();
        await session.writeOutput(`echo:${input?.toString("utf8") ?? ""}`);
        this.#ready = true;
        return this.snapshot();
    }

    async stop() {
        this.#ready = false;
        return this.snapshot();
    }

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

    listApprovals() {
        return [];
    }

    getApproval() {
        throw new Error("unused");
    }

    decideApproval() {
        throw new Error("unused");
    }

    subscribe(fromSeq = 1) {
        const nextSeq = this.#events[0]?.seq ?? this.#lastSeq + 1;
        if (fromSeq < nextSeq) {
            return { kind: "gap" as const, lastSeq: this.#lastSeq, nextSeq };
        }
        return {
            events: this.#events.filter((event) => event.seq >= fromSeq),
            kind: "events" as const,
            lastSeq: this.#lastSeq,
        };
    }
}

async function waitFor(
    predicate: () => boolean,
    timeoutMs = 1_000,
): Promise<void> {
    const startedAt = Date.now();
    while (!predicate()) {
        if (Date.now() - startedAt > timeoutMs) {
            throw new Error("condition was not met");
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}
