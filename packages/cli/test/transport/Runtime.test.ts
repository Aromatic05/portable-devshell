import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { Endpoint, PROCESS_PORT, type ProcessTransport } from "@portable-devshell/shared";
import { type Packet } from "@portable-devshell/shared/testing";

import { createCliRuntimeAdapter } from "../../src/transport/Runtime.js";

test(
    "interactive start surfaces relay send failure and restores terminal state",
    { timeout: 10_000 },
    async () => {
        const rawModes: boolean[] = [];
        const input = new EventEmitter() as EventEmitter &
            NodeJS.ReadableStream & {
                isRaw?: boolean;
                isTTY?: boolean;
                setRawMode(mode: boolean): void;
            };
        input.isRaw = false;
        input.isTTY = true;
        input.setRawMode = (mode) => {
            input.isRaw = mode;
            rawModes.push(mode);
        };

        const endpoint = new Endpoint({ host: "alpha" });
        const connection = await endpoint.connect("alpha", PROCESS_PORT);
        // Stream.open retains a separate Connection for the stream's sends.
        // Inject the failure there rather than on the original Connection.
        const relayConnection = connection.retain();
        connection.retain = () => relayConnection;
        let sends = 0;
        const deliver = relayConnection.send.bind(relayConnection);
        relayConnection.send = async (packet: Packet) => {
            sends += 1;
            if (sends > 1) throw new Error("relay send failed");
            await deliver(packet);
        };
        endpoint.connect = async () => connection;
        const adapter = createCliRuntimeAdapter(
            endpoint,
            "alpha",
            {} as ProcessTransport,
        );

        const relayAttached = new Promise<void>((resolve) => {
            input.once("newListener", (event) => {
                if (event === "data") resolve();
            });
        });
        const started = adapter.start({
            input,
            output: { write() {} },
        });
        await relayAttached;
        input.emit("data", Buffer.from("input"));

        await assert.rejects(started, /relay send failed/u);
        assert.deepEqual(rawModes, [true, false]);
        assert.equal(input.listenerCount("data"), 0);
        assert.equal(input.listenerCount("end"), 0);
        endpoint.close();
    },
);

async function observedRuntime() {
    const endpoint = new Endpoint({ host: "alpha" });
    const connection = await endpoint.connect("alpha", PROCESS_PORT);
    const offPacket = connection.onPacket.bind(connection);
    const offClose = connection.onClose.bind(connection);
    const subscriptions = { packet: 0, close: 0 };
    connection.onPacket = (listener) => {
        subscriptions.packet += 1;
        const unsubscribe = offPacket(listener);
        return () => {
            subscriptions.packet -= 1;
            unsubscribe();
        };
    };
    connection.onClose = (listener) => {
        subscriptions.close += 1;
        const unsubscribe = offClose(listener);
        return () => {
            subscriptions.close -= 1;
            unsubscribe();
        };
    };
    endpoint.connect = async () => connection;
    return {
        adapter: createCliRuntimeAdapter(
            endpoint,
            "alpha",
            {} as ProcessTransport,
        ),
        connection,
        endpoint,
        subscriptions,
    };
}

test("interactive start detaches protocol listeners when opening the stream fails", async (t) => {
    const { adapter, connection, endpoint, subscriptions } =
        await observedRuntime();
    t.after(() => endpoint.close());
    const openError = new Error("could not open start stream");
    const relayConnection = connection.retain();
    relayConnection.send = async () => {
        throw openError;
    };
    connection.retain = () => relayConnection;

    await assert.rejects(adapter.start(), (error) => error === openError);
    assert.deepEqual(subscriptions, { packet: 0, close: 0 });
});

test("interactive start cleans up partial input setup and restores raw mode", async (t) => {
    const { adapter, endpoint, subscriptions } = await observedRuntime();
    t.after(() => endpoint.close());
    const input = Object.assign(new EventEmitter(), {
        isRaw: false,
        isTTY: true,
        setRawMode(mode: boolean) {
            this.isRaw = mode;
        },
    });
    const setupError = new Error("could not register end listener");
    input.on("newListener", (event) => {
        if (event === "end") throw setupError;
    });

    await assert.rejects(
        adapter.start({
            input: input as unknown as NodeJS.ReadableStream,
            output: { write() {} },
        }),
        (error) => error === setupError,
    );
    assert.equal(input.isRaw, false);
    assert.equal(input.listenerCount("data"), 0);
    assert.equal(input.listenerCount("end"), 0);
    assert.deepEqual(subscriptions, { packet: 0, close: 0 });
});
