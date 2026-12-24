import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
    CONTROL_PROTOCOL_RANGE,
    Endpoint,
    Rpc,
    Stream,
    createProcessTransport,
    createToolTransport,
    routeModule,
    type ControlPortContext,
    type ControlPortDefinition,
    type MessageStream,
} from "@portable-devshell/shared";
import {
    ToolCallCallbackServer,
    receiveToolCallResult,
} from "../../../../../../packages/shared/src/execution/toolcall/TargetTransport.ts";
import { WorkerToolCatalog } from "../../../../../../packages/core/src/toolcall/worker/Catalog.ts";
import { WorkerToolInvoker } from "../../../../../../packages/core/src/toolcall/worker/Invoker.ts";
import type { ControlAcceptedChannel } from "../../../../src/server/transport/channel/Listener.ts";
import { ControlTransportServer } from "../../../../src/server/transport/endpoint/Server.ts";
import { deferred, drainMicrotasks as drain } from "../../../support/Async.ts";
import { MemoryChannel, createMemoryChannelPair as pair } from "../../../support/MemoryChannel.ts";

async function attach(server: Endpoint, host: string, t?: TestContext) {
    const [local, remote] = pair();
    const accepting = server.accept(remote);
    const endpoint = new Endpoint({ host, connectChannel: async () => local });
    const connection = await endpoint.connect(server.host, "probe");
    await accepting;
    t?.after(() => endpoint.close());
    return { endpoint, connection, local, remote };
}

async function setupSharedHostRpc(t: TestContext, handlers: ConstructorParameters<typeof Rpc>[1]) {
    const server = new Endpoint({ host: "server" });
    const rpc = new Rpc(server.bind("probe"), handlers);
    const a = await attach(server, "shared-host", t);
    const b = await attach(server, "shared-host", t);
    t.after(() => {
        rpc.close();
        server.close();
    });
    return { a, b, rpc, server };
}

async function setupStreamEndpoint(
    t: TestContext,
    host: string,
    portName: string,
    onOpen: (stream: MessageStream, name: string, message?: unknown) => void | Promise<void>,
) {
    const server = new Endpoint({ host });
    const streams = new Stream(server.bind(portName));
    streams.onOpen(onOpen);
    const client = await attach(server, "audit-client", t);
    t.after(() => {
        streams.close();
        server.close();
    });
    return { client, server, streams };
}

function trackPortSubscriptions(endpoint: Endpoint, portName: string) {
    const port = endpoint.bind(portName);
    const original = port.onPacket.bind(port);
    const active = new Set<symbol>();
    port.onPacket = (listener) => {
        const key = Symbol("observed real subscription");
        active.add(key);
        const off = original(listener);
        return () => {
            active.delete(key);
            off();
        };
    };
    return active;
}

async function controlFixture(t: TestContext, extraPorts: ControlPortDefinition[] = []) {
    let accept!: (input: ControlAcceptedChannel) => void;
    const disconnected: string[] = [];
    const held = deferred();
    let signal!: AbortSignal;
    const signals: AbortSignal[] = [];
    const server = new ControlTransportServer({
        listeners: [{ start: async (cb) => void (accept = cb), close: async () => {} }],
        routes: {
            onChange: () => () => {},
            hosts: () => [
                {
                    host: "@control",
                    ports: [
                        routeModule("server", { hello: () => ({}) }),
                        routeModule("probe", {
                            wait: async (_req, ctx) => {
                                signal = ctx.signal;
                                signals.push(signal);
                                await held.promise;
                                return {};
                            },
                        }),
                        ...extraPorts,
                    ],
                },
            ],
        },
        onConnectionDetached: (id) => void disconnected.push(id),
    });
    await server.start();
    const connectAuthed = async (host: string) => {
        const [local, remote] = pair();
        accept({
            channel: remote,
            admission: {
                allowedPeers: ["cli"],
                subject: { kind: "local-owner", id: "audit-fixture" },
            },
        });
        const endpoint = new Endpoint({ host, connectChannel: async () => local });
        t.after(() => endpoint.close());
        const hello = new Rpc(await endpoint.connect("@control", "server"));
        await hello.request("hello", { clientKind: "cli", protocolRange: CONTROL_PROTOCOL_RANGE });
        hello.close();
        return { endpoint, remote };
    };
    const { endpoint, remote } = await connectAuthed("audit-caller");
    const rpc = new Rpc(await endpoint.connect("@control", "probe"));
    t.after(async () => {
        held.resolve();
        rpc.close();
        await server.close();
        await drain();
    });
    return {
        server,
        endpoint,
        rpc,
        remote,
        disconnected,
        held,
        signals,
        connectAuthed,
        signal: () => signal,
    };
}

async function extensionFixture(t: TestContext) {
    const finish = deferred();
    let signal!: AbortSignal;
    let leases = 0;
    const auditModule = routeModule("audit", {
        async wait(_request, context: ControlPortContext) {
            leases++;
            signal = context.signal;
            try {
                await Promise.race([
                    finish.promise,
                    new Promise<void>((r) =>
                        signal.addEventListener("abort", () => r(), { once: true }),
                    ),
                ]);
                return {};
            } finally {
                leases--;
            }
        },
    });
    const f = await controlFixture(t, [auditModule]);
    const rpc = new Rpc(await f.endpoint.connect("@control", "audit"));
    t.after(async () => {
        finish.resolve();
        rpc.close();
        await drain();
    });
    return { ...f, rpc, leases: () => leases, extensionSignal: () => signal };
}

test("BUG-A1: same Host/id RPC cancellation must stay on original Channel", async (t) => {
    const held = deferred();
    const signals: AbortSignal[] = [];
    t.after(() => held.resolve());
    const { a, b } = await setupSharedHostRpc(t, {
        wait: async (_msg, ctx) => {
            signals.push(ctx.signal);
            await held.promise;
            return {};
        },
    });
    await a.connection.send({ protocol: "rpc", type: "request", id: "collision", method: "wait" });
    await drain();
    await b.connection.send({ protocol: "rpc", type: "request", id: "collision", method: "wait" });
    await drain();
    await a.connection.send({ protocol: "rpc", type: "cancel", id: "collision" });
    await drain();
    assert.deepEqual(
        signals.map((s) => s.aborted),
        [true, false],
    );
});

test("CONTROL: different RPC ids cancel A only, and replies retain Channel", async (t) => {
    const held = deferred();
    const signals: AbortSignal[] = [];
    t.after(() => held.resolve());
    const { a, b } = await setupSharedHostRpc(t, {
        wait: async (msg, ctx) => {
            signals.push(ctx.signal);
            await held.promise;
            return msg;
        },
    });
    const packetsA: unknown[] = [];
    const packetsB: unknown[] = [];
    a.connection.onPacket((p) => void packetsA.push(p));
    b.connection.onPacket((p) => void packetsB.push(p));
    await a.connection.send({
        protocol: "rpc",
        type: "request",
        id: "A",
        method: "wait",
        message: "A",
    });
    await drain();
    await b.connection.send({
        protocol: "rpc",
        type: "request",
        id: "B",
        method: "wait",
        message: "B",
    });
    await drain();
    await a.connection.send({ protocol: "rpc", type: "cancel", id: "A" });
    await drain();
    assert.deepEqual(
        signals.map((s) => s.aborted),
        [true, false],
    );
    held.resolve();
    await drain();
    assert.deepEqual(packetsA, [{ protocol: "rpc", type: "reply", id: "A", message: "A" }]);
    assert.deepEqual(packetsB, [{ protocol: "rpc", type: "reply", id: "B", message: "B" }]);
});

test("BUG-A2: physical caller close must abort Control RPC context", async (t) => {
    const f = await controlFixture(t);
    const outcome = f.rpc.request("wait").then(
        () => "reply",
        (e: { code?: string }) => e.code,
    );
    await drain();
    f.remote.close(new Error("caller departed"));
    await drain();
    assert.equal(await outcome, "rpc.resultUncertain");
    assert.equal(f.disconnected.length, 1);
    assert.equal(f.signal().aborted, true);
});

test("CONTROL: explicit RPC cancellation reaches Control RPC context", async (t) => {
    const f = await controlFixture(t);
    const controller = new AbortController();
    const outcome = f.rpc.request("wait", undefined, controller.signal).then(
        () => "reply",
        (e) => e.message,
    );
    await drain();
    controller.abort(new Error("cancelled"));
    await drain();
    assert.equal(await outcome, "cancelled");
    assert.equal(f.signal().aborted, true);
});

test("BUG-A3: successful gateway replacement must release old outgoing RPC and Stream", async (t) => {
    const server = new Endpoint({
        host: "worker",
        preserveAcceptedPeers: true,
        authorizePeerPromotion: () => true,
    });
    const held = deferred();
    const rpcServer = new Rpc(server.bind("probe"), {
        ping: () => ({}),
        wait: async () => (await held.promise, "old-result"),
    });
    const streamServer = new Stream(server.bind("stream"));
    streamServer.onOpen(() => {});
    const channels: MemoryChannel[] = [];
    const client = new Endpoint({
        host: "control",
        connectChannel: async () => {
            const [a, b] = pair();
            channels.push(a);
            void server.accept(b);
            return a;
        },
    });
    const rpc = new Rpc(await client.connect("worker", "probe"));
    const streams = new Stream(await client.connect("worker", "stream"));
    t.after(() => {
        held.resolve();
        rpc.close();
        streams.close();
        client.close();
        rpcServer.close();
        streamServer.close();
        server.close();
    });
    let rpcResult = "pending";
    let streamResult = "pending";
    const result = rpc.request("wait").then(
        () => void (rpcResult = "reply"),
        () => void (rpcResult = "rejected"),
    );
    const stream = await streams.open("wait");
    void stream.readMessage().then(
        () => void (streamResult = "terminal"),
        () => void (streamResult = "rejected"),
    );
    await drain();
    await client.reconnect({
        preserveExisting: true,
        verify: async (connect) => {
            const check = new Rpc(connect("worker", "probe"));
            try {
                await check.request("ping");
            } finally {
                check.close();
            }
        },
    });
    held.resolve();
    await drain();
    assert.equal(channels[0]!.closed, true);
    assert.deepEqual(
        { rpcResult, streamResult },
        { rpcResult: "rejected", streamResult: "rejected" },
    );
    await result;
});

test("BUG-A5: published ToolTransport streaming cancellation must settle caller", async (t) => {
    let cancelled = false;
    const { client } = await setupStreamEndpoint(t, "instance-a", "tool", (stream) => {
        stream.onCancel(() => void (cancelled = true));
    });
    const controller = new AbortController();
    let outcome = "pending";
    void createToolTransport(client.endpoint, "instance-a")
        .callStreaming("bash", { command: "long-running" }, "/virtual/workspace", {
            signal: controller.signal,
        })
        .then(
            () => void (outcome = "resolved"),
            () => void (outcome = "rejected"),
        );
    await drain();
    controller.abort(new Error("user cancelled"));
    await drain();
    assert.deepEqual([cancelled, outcome], [true, "rejected"]);
});

test("CONTROL: published ToolTransport rejects remote cancel", async (t) => {
    const { client } = await setupStreamEndpoint(
        t,
        "instance-a",
        "tool",
        async (stream, _n, msg) => {
            assert.equal((msg as { workspace: string }).workspace, "/virtual/workspace");
            await stream.cancel({ message: "remote cancellation" });
        },
    );
    await assert.rejects(
        createToolTransport(client.endpoint, "instance-a").callStreaming(
            "bash",
            {},
            "/virtual/workspace",
        ),
        /remote cancellation/,
    );
});

test("BUG-A1-Control: authenticated Control sessions with reused Host/id isolate cancellation", async (t) => {
    const f = await controlFixture(t);
    const { endpoint: b } = await f.connectAuthed(f.endpoint.host);
    const aConnection = await f.endpoint.connect("@control", "probe");
    const bConnection = await b.connect("@control", "probe");
    await aConnection.send({ protocol: "rpc", type: "request", id: "collision", method: "wait" });
    await drain();
    await bConnection.send({ protocol: "rpc", type: "request", id: "collision", method: "wait" });
    await drain();
    assert.equal(f.signals.length, 2);
    await aConnection.send({ protocol: "rpc", type: "cancel", id: "collision" });
    await drain();
    assert.deepEqual(
        f.signals.map((s) => s.aborted),
        [true, false],
    );
});

test("BUG-A1-cleanup: completion of A must not erase active cancellation entry B", async (t) => {
    const [first, second] = [deferred(), deferred()];
    const signals: AbortSignal[] = [];
    t.after(() => {
        first.resolve();
        second.resolve();
    });
    const { a, b } = await setupSharedHostRpc(t, {
        A: async (_v, ctx) => (signals.push(ctx.signal), await first.promise, {}),
        B: async (_v, ctx) => (signals.push(ctx.signal), await second.promise, {}),
    });
    await a.connection.send({ protocol: "rpc", type: "request", id: "collision", method: "A" });
    await drain();
    await b.connection.send({ protocol: "rpc", type: "request", id: "collision", method: "B" });
    await drain();
    first.resolve();
    await drain();
    await b.connection.send({ protocol: "rpc", type: "cancel", id: "collision" });
    await drain();
    assert.equal(signals[1]!.aborted, true);
});

test("CONTROL: physical disconnect without replacement releases outgoing RPC and Stream", async (t) => {
    const server = new Endpoint({ host: "server" });
    const held = deferred();
    const rpcServer = new Rpc(server.bind("probe"), { wait: async () => (await held.promise, {}) });
    const streamServer = new Stream(server.bind("stream"));
    const a = await attach(server, "caller", t);
    const rpc = new Rpc(a.connection);
    const streams = new Stream(await a.endpoint.connect("server", "stream"));
    t.after(() => {
        held.resolve();
        rpc.close();
        streams.close();
        rpcServer.close();
        streamServer.close();
        server.close();
    });
    const result = assert.rejects(rpc.request("wait"), {
        code: "rpc.resultUncertain",
        retryable: false,
    });
    const stream = await streams.open("wait");
    const read = assert.rejects(stream.readMessage(), /ordinary disconnect/);
    await drain();
    a.remote.close(new Error("ordinary disconnect"));
    await drain();
    await Promise.all([result, read]);
});

test("CONTROL: candidate validation failure keeps accepted outgoing calls usable", async (t) => {
    const server = new Endpoint({ host: "worker" });
    const held = deferred();
    const rpcServer = new Rpc(server.bind("probe"), {
        wait: async () => (await held.promise, "kept"),
    });
    const channels: MemoryChannel[] = [];
    const client = new Endpoint({
        host: "control",
        connectChannel: async () => {
            const [a, b] = pair();
            channels.push(a);
            void server.accept(b);
            return a;
        },
    });
    const rpc = new Rpc(await client.connect("worker", "probe"));
    t.after(() => {
        held.resolve();
        rpc.close();
        client.close();
        rpcServer.close();
        server.close();
    });
    const result = rpc.request("wait");
    await drain();
    await assert.rejects(
        client.reconnect({
            preserveExisting: true,
            verify: async () => {
                throw new Error("candidate invalid");
            },
        }),
        /candidate invalid/,
    );
    assert.equal(channels[0]!.closed, false);
    held.resolve();
    assert.equal(await result, "kept");
});

test("BUG-A3-Invoker: real WorkerToolInvoker must settle after successful handoff", async (t) => {
    const worker = new Endpoint({
        host: "worker",
        preserveAcceptedPeers: true,
        authorizePeerPromotion: () => true,
    });
    const held = deferred();
    const core = new Rpc(worker.bind("core"), { ping: () => ({}) });
    const tools = new Rpc(worker.bind("tool"), {
        audit_probe: async () => (await held.promise, { ok: true }),
    });
    const controller = new Endpoint({
        host: "control",
        connectChannel: async () => {
            const [a, b] = pair();
            void worker.accept(b);
            return a;
        },
    });
    const catalog = new WorkerToolCatalog();
    catalog.refresh([
        {
            name: "audit_probe",
            group: "audit",
            description: "Virtual audit tool",
            inputSchema: { type: "object", properties: {} },
            outputSchema: { type: "object" },
            requiredCapabilities: [],
        },
    ]);
    const invoker = new WorkerToolInvoker(controller, "worker", catalog);
    t.after(() => {
        held.resolve();
        controller.close();
        core.close();
        tools.close();
        worker.close();
    });
    let outcome = "pending";
    void invoker.invoke("audit_probe", {}).then(
        () => void (outcome = "resolved"),
        () => void (outcome = "rejected"),
    );
    await drain();
    await controller.reconnect({
        preserveExisting: true,
        verify: async (connect) => {
            const check = new Rpc(connect("worker", "core"));
            try {
                await check.request("ping");
            } finally {
                check.close();
            }
        },
    });
    held.resolve();
    await drain();
    assert.equal(outcome, "rejected");
});

test("BUG-A5-Process: published ProcessTransport cancellation must settle snapshot", async (t) => {
    let cancelled = false;
    const { client } = await setupStreamEndpoint(t, "instance-a", "process", (stream) => {
        stream.onCancel(() => void (cancelled = true));
    });
    const handle = await createProcessTransport(client.endpoint, "instance-a").start();
    let outcome = "pending";
    void handle.snapshot.then(
        () => void (outcome = "resolved"),
        () => void (outcome = "rejected"),
    );
    await drain();
    handle.cancel();
    await drain();
    assert.deepEqual([cancelled, outcome], [true, "rejected"]);
});

test("CONTROL: ToolCall callback abort message keeps stream until Instance terminal", async (t) => {
    let aborted = false;
    const { client } = await setupStreamEndpoint(t, "instance-a", "tool", async (stream) => {
        const callbacks = new ToolCallCallbackServer(stream);
        await new Promise<void>((resolve) =>
            callbacks.signal.addEventListener("abort", () => ((aborted = true), resolve()), {
                once: true,
            }),
        );
        await stream.close({ ok: true, result: { cancelled: true } });
        callbacks.close();
    });
    const outgoing = new Stream(await client.endpoint.connect("instance-a", "tool"));
    t.after(() => outgoing.close());
    const stream = await outgoing.open("ingress");
    const controller = new AbortController();
    const result = receiveToolCallResult(stream, { signal: controller.signal });
    await drain();
    controller.abort(new Error("cancel tool"));
    await drain();
    assert.equal(aborted, true);
    assert.deepEqual(await result, { cancelled: true });
});

test("CONTROL: malformed Frame header physically closes Channel", async (t) => {
    const server = new Endpoint({ host: "server" });
    const rpc = new Rpc(server.bind("probe"));
    const client = await attach(server, "caller", t);
    t.after(() => {
        rpc.close();
        server.close();
    });
    await client.local.write(new Uint8Array(32));
    await drain();
    assert.deepEqual([client.remote.closed, client.local.closed], [true, true]);
});

test("BUG-A2-Extension: disconnect must release signal-aware real Extension route lease", async (t) => {
    const f = await extensionFixture(t);
    const outcome = f.rpc.request("wait").then(
        () => "reply",
        (e: { code?: string }) => e.code,
    );
    await drain();
    assert.equal(f.leases(), 1);
    f.remote.close(new Error("caller disconnect"));
    await drain();
    assert.equal(await outcome, "rpc.resultUncertain");
    assert.equal(f.leases(), 0);
});

test("CONTROL: explicit cancel releases signal-aware real Extension route lease", async (t) => {
    const f = await extensionFixture(t);
    const controller = new AbortController();
    const result = f.rpc.request("wait", undefined, controller.signal).then(
        () => "reply",
        (e) => e.message,
    );
    await drain();
    assert.equal(f.leases(), 1);
    controller.abort(new Error("explicit cancel"));
    await drain();
    assert.equal(await result, "explicit cancel");
    assert.equal(f.leases(), 0);
});

test("CONTROL: closing obsolete peer preserves newer same-Host route", async (t) => {
    const server = new Endpoint({ host: "server" });
    const port = server.bind("probe");
    const a = await attach(server, "shared-host", t);
    const b = await attach(server, "shared-host", t);
    t.after(() => server.close());
    await a.connection.send({ protocol: "event", name: "announce-A" });
    await drain();
    await b.connection.send({ protocol: "event", name: "announce-B" });
    await drain();
    a.remote.close();
    await drain();
    const messages: unknown[] = [];
    b.connection.onPacket((p) => void messages.push(p));
    await port.connect("shared-host", "probe").send({ protocol: "event", name: "new-owner" });
    await drain();
    assert.deepEqual(messages, [{ protocol: "event", name: "new-owner" }]);
});

test("BUG-A5-resources: repeated local cancel must unsubscribe each real Port protocol", async (t) => {
    const { client } = await setupStreamEndpoint(t, "instance-a", "tool", () => {});
    const active = trackPortSubscriptions(client.endpoint, "tool");
    const tool = createToolTransport(client.endpoint, "instance-a");
    for (let i = 0; i < 16; i++) {
        const controller = new AbortController();
        void tool
            .callStreaming("audit_probe", {}, "/virtual/workspace", { signal: controller.signal })
            .then(
                () => {},
                () => {},
            );
        await drain();
        controller.abort();
        await drain();
    }
    assert.equal(active.size, 0);
});

test("CONTROL: remote terminal unsubscribes real client Port protocol", async (t) => {
    const { client } = await setupStreamEndpoint(t, "instance-a", "tool", async (stream) => {
        await stream.close({ result: "complete" });
    });
    const active = trackPortSubscriptions(client.endpoint, "tool");
    assert.deepEqual(
        await createToolTransport(client.endpoint, "instance-a").callStreaming(
            "audit_probe",
            {},
            "/virtual/workspace",
        ),
        { result: "complete" },
    );
    assert.equal(active.size, 0);
});

for (const terminal of ["close", "cancel"] as const) {
    test(`A5 local ${terminal} settles readers and reentrant callbacks exactly once`, async (t) => {
        const { client } = await setupStreamEndpoint(t, "server", "probe", () => {});
        const streams = new Stream(client.connection);
        t.after(() => streams.close());
        const stream = await streams.open("wait");
        const read = stream.readMessage();
        const result = terminal === "cancel" ? assert.rejects(read, /local terminal/) : read;
        let notifications = 0;
        const callback = () => {
            notifications++;
            void stream.close();
            void stream.cancel();
            streams.close();
        };
        stream.onClose(callback);
        stream.onCancel(callback);
        await (terminal === "close"
            ? stream.close("done")
            : stream.cancel({ message: "local terminal" }));
        assert.equal(notifications, 1);
        assert.deepEqual(
            await result,
            terminal === "close" ? { type: "close", message: "done" } : undefined,
        );
        let late = 0;
        (terminal === "close" ? stream.onClose.bind(stream) : stream.onCancel.bind(stream))(
            () => void late++,
        );
        await drain();
        assert.deepEqual([late, notifications], [1, 1]);
    });
}

test("A3 retained outgoing RPC and Stream reject other Channel input and keep original traffic", async (t) => {
    const caller = new Endpoint({ host: "caller" });
    caller.bind("probe");
    const a = await attach(caller, "shared-host", t);
    await a.connection.send({ protocol: "event", name: "announce" });
    await drain();
    const peerPort = a.endpoint.bind("peer");
    const serverRpc = new Rpc(peerPort);
    const serverStreams = new Stream(peerPort);
    const held = deferred();
    let requestId = "";
    serverRpc.handle("wait", async (_msg, ctx) => {
        requestId = ctx.requestId;
        await held.promise;
        return "original";
    });
    const cancellationSignals: AbortSignal[] = [];
    serverRpc.handle("cancel-me", async (_msg, ctx) => {
        cancellationSignals.push(ctx.signal);
        await held.promise;
        return {};
    });
    const received: string[] = [];
    serverStreams.onOpen((stream) => {
        stream.onData((m) => void received.push(String(m)));
    });
    const connection = caller.bind("outgoing").connect("shared-host", "peer");
    const rpc = new Rpc(connection);
    const streams = new Stream(connection);
    t.after(() => {
        held.resolve();
        rpc.close();
        streams.close();
        serverRpc.close();
        serverStreams.close();
        caller.close();
    });
    let outcome = "pending";
    const result = rpc.request("wait").then((v) => void (outcome = String(v)));
    const stream = await streams.open("held");
    const incomingData: unknown[] = [];
    stream.onData((m) => void incomingData.push(m));
    const cancellation = new AbortController();
    const cancelled = assert.rejects(
        rpc.request("cancel-me", undefined, cancellation.signal),
        /cancel original/,
    );
    await drain();
    const b = await attach(caller, "shared-host", t);
    await b.connection.send({ protocol: "event", name: "announce" });
    await drain();
    const replacement = await b.endpoint.connect("caller", connection.local.port);
    const packets: unknown[] = [];
    replacement.onPacket((p) => void packets.push(p));
    await replacement.send({
        protocol: "rpc",
        type: "reply",
        id: requestId,
        message: "wrong-channel",
    });
    await replacement.send({
        protocol: "stream",
        type: "data",
        id: stream.id,
        seq: 1,
        message: "wrong-channel",
    });
    await drain();
    assert.equal(outcome, "pending");
    assert.deepEqual(incomingData, []);
    cancellation.abort(new Error("cancel original"));
    await cancelled;
    await drain();
    assert.equal(cancellationSignals[0]!.aborted, true);
    await stream.send("original-channel");
    await stream.close();
    await drain();
    assert.deepEqual(received, ["original-channel"]);
    assert.deepEqual(packets, []);
    held.resolve();
    await result;
    assert.equal(outcome, "original");
    await b.connection.send({ protocol: "event", name: "announce" });
    await drain();
    const freshServer = new Rpc(b.endpoint.bind("peer"), { fresh: () => "replacement" });
    t.after(() => freshServer.close());
    assert.equal(await rpc.request("fresh"), "replacement");
});

test("A1/A2 disconnect removes only original Channel request and preserves same-id cancellation", async (t) => {
    const held = deferred();
    const signals: AbortSignal[] = [];
    t.after(() => held.resolve());
    const { a, b } = await setupSharedHostRpc(t, {
        wait: async (_msg, ctx) => (signals.push(ctx.signal), await held.promise, {}),
    });
    await a.connection.send({ protocol: "rpc", type: "request", id: "same", method: "wait" });
    await drain();
    await b.connection.send({ protocol: "rpc", type: "request", id: "same", method: "wait" });
    await drain();
    a.remote.close(new Error("A disconnect"));
    await drain();
    assert.deepEqual(
        signals.map((s) => s.aborted),
        [true, false],
    );
    await b.connection.send({ protocol: "rpc", type: "cancel", id: "same" });
    await drain();
    assert.deepEqual(
        signals.map((s) => s.aborted),
        [true, true],
    );
});
