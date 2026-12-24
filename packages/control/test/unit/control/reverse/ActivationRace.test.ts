import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { ReverseConnections } from "@portable-devshell/core";
import {
    Endpoint,
    Rpc,
    ReverseSseChannel,
    WebServerChannel,
    WORKER_PROTOCOL_VERSION,
    type Channel,
} from "@portable-devshell/shared";
import { ReverseCredentials } from "../../../../src/instance/reverse/Credentials.ts";
import { ReverseCredentialStore } from "../../../../src/instance/reverse/credential/Store.ts";
import { createTestObjectRegistry } from "../../../support/ObjectRegistry.ts";
import { CallbackChannel, createMockReverseInstance, deferred } from "./ReverseUnitHarness.ts";

for (const transport of ["wss", "sse"] as const) {
    for (const mutation of ["revoke", "rotate"] as const) {
        test(
            `${transport} activation cannot finish RPC after same-instance credential ${mutation}`,
            { timeout: 10_000 },
            async (t) => {
                let attached!: Channel;
                const controller = new Endpoint({ connectChannel: async () => attached });
                let probeCalls = 0;
                const controlProbe = new Rpc(controller.bind("probe"), {
                    probe: () => {
                        probeCalls += 1;
                        return { ok: true };
                    },
                });
                const { instance, lookup: registry } = createMockReverseInstance(
                    "reverse-race",
                    async (channel, _generation, signal) => {
                        attached = channel;
                        await controller.reconnect({
                            signal,
                            verify: async (connect) => {
                                const rpc = new Rpc(connect("race-worker", "core"));
                                try {
                                    await rpc.request("worker.ping", undefined, signal);
                                    await rpc.request("worker.handshake", undefined, signal);
                                } finally {
                                    rpc.close();
                                }
                            },
                        });
                    },
                );
                const connections = new ReverseConnections({ instances: registry });
                const objectRegistry = createTestObjectRegistry(t);
                const credentials = new ReverseCredentials({
                    credentialStore: new ReverseCredentialStore(objectRegistry),
                    objectRegistry,
                    instanceRegistry: registry,
                    publicBaseUrl: "https://controller.example.test",
                });
                credentials.setDisconnectHandler((name) => connections.disconnect(name));
                const identity = { descriptor: instance, generation: 1 };
                let upstreamSeq = 0;
                const channel = await transportChannel(transport, (data) => {
                    connections.acceptUpstream(identity, {
                        generation: 1,
                        frames: [
                            { seq: ++upstreamSeq, frame: Buffer.from(data).toString("base64") },
                        ],
                    });
                });
                const entered = deferred();
                const release = deferred();
                const methods: string[] = [];
                const endpoint = new Endpoint({ host: "race-worker" });
                const core = new Rpc(endpoint.bind("core"), {
                    "worker.ping": async () => {
                        methods.push("worker.ping");
                        entered.resolve();
                        await release.promise;
                        return { pong: true };
                    },
                    "worker.handshake": () => {
                        methods.push("worker.handshake");
                        return {
                            capabilities: { cancel: true, streaming: false, tools: true },
                            instance: "reverse-race",
                            platform: { arch: "x64", os: "test" },
                            protocolVersion: WORKER_PROTOCOL_VERSION,
                            workerVersion: "test",
                            workspace: "/workspace",
                        };
                    },
                });
                const workerProbe = new Rpc(
                    endpoint.bind("probe").connect(controller.host, "probe"),
                );
                t.after(async () => {
                    release.resolve();
                    connections.stop();
                    core.close();
                    workerProbe.close();
                    controlProbe.close();
                    endpoint.close();
                    controller.close();
                    await channel.dispose();
                });
                const accepted = endpoint.accept(channel.worker);
                const code = await credentials.createDeviceCode(instance.config.name);
                const { deviceToken } = await credentials.consumeDeviceCode(code.deviceCode);
                const activation = credentials.runAuthenticated(
                    instance.config.name,
                    deviceToken,
                    async () => {
                        await connections.activate(identity, transport, channel.control);
                    },
                );
                const rejected = assert.rejects(activation, /disconnected|closed|aborted/iu);
                await entered.promise;
                await accepted;
                assert.equal(channel.control.closed, false);
                assert.equal(channel.worker.closed, false);
                assert.deepEqual(await workerProbe.request("probe"), { ok: true });
                assert.equal(probeCalls, 1);
                await credentials[
                    mutation === "revoke" ? "revokeDeviceToken" : "rotateDeviceToken"
                ](instance.config.name);
                release.resolve();
                await rejected;
                await channel.closed;
                assert.equal(channel.control.closed, true);
                assert.equal(controller.connected, false);
                await assert.rejects(credentials.authenticate(instance.config.name, deviceToken), {
                    code: "reverse.deviceTokenInvalid",
                });
                // A previously working Worker RPC cannot reach Control after closure,
                // and the delayed ping reply cannot continue candidate verification.
                await assert.rejects(workerProbe.request("probe"));
                assert.equal(probeCalls, 1);
                assert.deepEqual(methods, ["worker.ping"]);
            },
        );
    }
}

async function transportChannel(
    transport: "wss" | "sse",
    upstream: (data: Uint8Array) => void,
): Promise<{
    control: Channel;
    worker: CallbackChannel;
    closed: Promise<unknown>;
    dispose(): Promise<void>;
}> {
    const closed = deferred();
    if (transport === "sse") {
        const response = Object.assign(new EventEmitter(), {
            writableEnded: false,
            write(value: string) {
                const frame = /^data: (.+)$/mu.exec(value);
                assert.ok(frame);
                worker.emit(Buffer.from(frame[1]!, "base64"));
                return true;
            },
            end() {
                this.writableEnded = true;
                worker.close();
                closed.resolve();
            },
        });
        const control = new ReverseSseChannel(response as never, 0, {
            heartbeatIntervalMs: 60_000,
        });
        const worker = new CallbackChannel(
            async (data) => upstream(data),
            () => control.close(),
        );
        return { control, worker, closed: closed.promise, dispose: async () => control.close() };
    }
    const socket = Object.assign(new EventEmitter(), {
        readyState: 1,
        send(data: Uint8Array, _options: { binary: true }, callback: (error?: Error) => void) {
            worker.emit(data);
            callback();
        },
        close() {
            this.readyState = 3;
            worker.close();
            socket.emit("close", 1000, Buffer.alloc(0));
            closed.resolve();
        },
        ping() {},
        terminate() {
            this.close();
        },
    });
    const control = new WebServerChannel(socket);
    const worker = new CallbackChannel(
        async (data) => {
            socket.emit("message", Buffer.from(data), true);
        },
        () => control.close(),
    );
    return { control, worker, closed: closed.promise, dispose: async () => control.close() };
}
