import assert from "node:assert/strict";
import test from "node:test";

import { Instance } from "../../../src/instance/model/Instance.ts";
import { WorkerInstanceConnection } from "../../../src/instance/runtime/supervision/Connection.ts";

test("marking a never-connected Reverse instance offline does not invent a last-seen time", () => {
    const connection = new WorkerInstanceConnection({
        config: { managementMode: "selfManaged", name: "worker-a" },
        endpoint: { onTransportClose() {} },
        transportConnection: {
            onAttach() {
                return () => {};
            },
            onTelemetry() {
                return () => {};
            },
        },
    } as never);
    connection.markReverseOffline(new Error("connection failed"));
    assert.equal(connection.snapshotReverse()?.availability, "offline");
    assert.equal(connection.snapshotReverse()?.lastSeenAt, undefined);
    assert.equal(
        connection.snapshotReverse()?.lastErrorMessage,
        "connection failed",
    );
    connection.markReverseOffline();
    assert.equal(connection.snapshotReverse()?.lastSeenAt, undefined);
    assert.equal(
        connection.snapshotReverse()?.lastErrorMessage,
        "connection failed",
    );
});

test("Reverse offline history is restored only for the authenticated credential, never as a live connection", async () => {
    const saved = {
        credentialId: "credential-a",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
        lastErrorCode: "core.workerTransportDisconnected",
        lastErrorMessage: "connection lost",
    };
    const connection = new WorkerInstanceConnection({
        config: { managementMode: "selfManaged", name: "worker-a" },
        endpoint: { onTransportClose() {} },
        transportConnection: {
            onAttach: () => () => {},
            onTelemetry: () => () => {},
        },
        reverseHistory: { get: async () => saved, put: async () => {} },
        appendEvent: async () => {},
        metadataChanged: () => {},
        snapshot: () => ({}),
    } as never);
    await connection.setReverseEnrollmentState("enrolled", "credential-a");
    assert.equal(connection.snapshotReverse()?.availability, "offline");
    assert.equal(connection.snapshotReverse()?.enrollmentState, "enrolled");
    assert.equal(connection.snapshotReverse()?.lastSeenAt, saved.lastSeenAt);
    assert.equal(
        connection.snapshotReverse()?.lastErrorMessage,
        saved.lastErrorMessage,
    );
    assert.equal(connection.snapshotReverse()?.generation, undefined);
    connection.markReverseOffline();
    assert.equal(connection.snapshotReverse()?.lastSeenAt, saved.lastSeenAt);
    await connection.setReverseEnrollmentState("enrolled", "credential-b");
    assert.equal(connection.snapshotReverse()?.lastSeenAt, undefined);
    assert.equal(connection.snapshotReverse()?.lastErrorMessage, undefined);
});

function createInstance(events: string[]): Instance {
    return new Instance({
        config: { name: "worker-a" } as never,
        eventLog: { async flush() {} } as never,
        state: {
            async close() {},
            async prepareRetirement() {
                events.push("prepare");
            },
            async retire() {
                events.push("retire");
            },
        } as never,
        subscriptions: { close() {} } as never,
        worker: {} as never,
    });
}

test("instance retirement drains each lease before retiring its generation", async () => {
    const events: string[] = [];
    const current = createInstance(events);
    const mcp = current.lifecycle.acquireLease();
    const agent = current.lifecycle.acquireLease();

    assert.equal(mcp.instance, current);
    assert.equal(agent.instance, current);
    const retirement = current.retire();
    await Promise.resolve();
    assert.deepEqual(events, ["prepare"]);

    mcp.release();
    mcp.release();
    await Promise.resolve();
    assert.deepEqual(events, ["prepare"]);

    agent.release();
    await retirement;
    assert.deepEqual(events, ["prepare", "retire"]);
    assert.equal(current.lifecycle.retired, true);
});
