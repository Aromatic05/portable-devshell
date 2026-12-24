import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Instance } from "../../../src/instance/model/Instance.ts";
import { ContainerAdoptionStore } from "../../../src/instance/runtime/provision/container/Adoption.ts";
import { WorkerInstanceConnection } from "../../../src/instance/runtime/supervision/Connection.ts";
import { WorkerInstanceSupervision } from "../../../src/instance/runtime/supervision/Recovery.ts";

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
    assert.equal(connection.snapshotReverse()?.lastErrorMessage, "connection failed");
    connection.markReverseOffline();
    assert.equal(connection.snapshotReverse()?.lastSeenAt, undefined);
    assert.equal(connection.snapshotReverse()?.lastErrorMessage, "connection failed");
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
    assert.equal(connection.snapshotReverse()?.lastErrorMessage, saved.lastErrorMessage);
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

function deferred<T = void>(): {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
} {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function createManagedConnectionHarness(overrides?: {
    initialDaemonState?: string;
    appendEvent?: (type: string, data?: unknown) => Promise<void>;
    checkDaemonLiveness?: (isCurrent: () => boolean) => Promise<boolean>;
    reconnect?: () => Promise<void>;
    reconnectBackoffMs?: readonly number[];
    ping?: () => Promise<void>;
    handshake?: () => Promise<{ workerVersion: string }>;
}) {
    let transportCloseListener: ((error?: unknown) => void) | undefined;
    let disconnectCalls = 0;
    let reconnectCalls = 0;
    let state: Record<string, unknown> = {
        connectionState: "disconnected",
        daemonState: overrides?.initialDaemonState ?? "running",
        pid: 123,
    };
    const events: Array<{ type: string; data?: unknown }> = [];
    const endpoint = {
        connected: false,
        connectionIdentity: undefined as object | undefined,
        onTransportClose(listener: (error?: unknown) => void) {
            transportCloseListener = listener;
        },
        async reconnect() {
            reconnectCalls += 1;
            if (overrides?.reconnect !== undefined) {
                await overrides.reconnect();
            }
            endpoint.connected = true;
            endpoint.connectionIdentity = {};
        },
        disconnect() {
            disconnectCalls += 1;
            endpoint.connected = false;
            endpoint.connectionIdentity = undefined;
        },
    };
    const connection = new WorkerInstanceConnection({
        config: { managementMode: "managed", name: "worker-a", handshake: {} },
        endpoint,
        transportConnection: {
            close() {},
            onAttach: () => () => {},
            onTelemetry: () => () => {},
        },
        protocolClient: {
            async ping() {
                if (overrides?.ping !== undefined) await overrides.ping();
            },
            async handshake() {
                if (overrides?.handshake !== undefined) return await overrides.handshake();
                return { workerVersion: "1.5.0" };
            },
        },
        appendEvent: async (type: string, data?: unknown) => {
            events.push({ type, data });
            if (overrides?.appendEvent !== undefined) await overrides.appendEvent(type, data);
        },
        applyStateUpdate: async (patch: Record<string, unknown>, guard?: () => boolean) => {
            if (guard !== undefined && !guard()) return state;
            state = { ...state, ...patch };
            return state;
        },
        checkDaemonLiveness: overrides?.checkDaemonLiveness,
        metadataChanged: () => {},
        reconnectBackoffMs: overrides?.reconnectBackoffMs,
        snapshot: () => state,
    } as never);
    return {
        connection,
        endpoint,
        events,
        get disconnectCalls() {
            return disconnectCalls;
        },
        get reconnectCalls() {
            return reconnectCalls;
        },
        get state() {
            return state;
        },
        triggerDisconnect(error?: unknown) {
            endpoint.connected = false;
            endpoint.connectionIdentity = undefined;
            transportCloseListener?.(error);
        },
    };
}

test("connectStarted bails out cleanly when superseded mid-handshake or mid-event", async () => {
    const firstEventGate = deferred<void>();
    const harness = createManagedConnectionHarness({
        appendEvent: async (type) => {
            if (type === "worker.transportConnected") await firstEventGate.promise;
        },
    });

    const first = harness.connection.connectStarted();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.connection.handshake?.workerVersion, "1.5.0");

    // Supersede while worker.transportConnected is pending and clear handshake.
    harness.connection.closeTransport();
    harness.connection.clearHandshake();
    firstEventGate.resolve();

    await first;
    assert.equal(harness.state.connectionState, "disconnected");
    assert.equal(
        harness.events.some((event) => event.type === "instance.started"),
        false,
    );
});

test("stale connectStarted failure does not close or overwrite a newer connection", async () => {
    const firstHandshakeGate = deferred<{ workerVersion: string }>();
    let attempt = 0;
    const harness = createManagedConnectionHarness({
        handshake: async () => {
            attempt += 1;
            if (attempt === 1) return await firstHandshakeGate.promise;
            return { workerVersion: "1.5.0" };
        },
    });

    const first = harness.connection.connectStarted();
    await new Promise((resolve) => setImmediate(resolve));

    const second = await harness.connection.connectStarted();
    assert.equal(second.connectionState, "connected");
    assert.equal(harness.endpoint.connected, true);
    const disconnectsBefore = harness.disconnectCalls;

    firstHandshakeGate.reject(new Error("stale handshake failure"));
    await first;

    assert.equal(harness.disconnectCalls, disconnectsBefore);
    assert.equal(harness.endpoint.connected, true);
    assert.equal(harness.state.connectionState, "connected");
    assert.equal(harness.connection.handshake?.workerVersion, "1.5.0");
});

test("disconnect reconnect loop stops when superseded during backoff delay", async () => {
    let attempts = 0;
    const firstAttemptFailed = deferred<void>();
    const harness = createManagedConnectionHarness({
        reconnect: async () => {
            attempts += 1;
            if (attempts === 1) {
                queueMicrotask(() => firstAttemptFailed.resolve());
                throw new Error("temporary failure");
            }
        },
    });

    harness.triggerDisconnect(new Error("link dropped"));
    await firstAttemptFailed.promise;
    // Wait a tick for catch -> delay(reconnectRetryDelayMs) to begin.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.reconnectCalls, 1);

    // A newer connectStarted takes ownership while the disconnect loop is sleeping.
    await harness.connection.connectStarted();
    assert.equal(harness.state.connectionState, "connected");
    assert.equal(harness.reconnectCalls, 2);

    // Wait past reconnectRetryDelayMs (250ms) and verify the stale loop does not run again.
    await new Promise((resolve) => setTimeout(resolve, 320));
    assert.equal(harness.reconnectCalls, 2);
    assert.equal(harness.state.connectionState, "connected");
});

test("disconnect reconnect loop retries after transient failure when still current", async () => {
    let attempts = 0;
    const harness = createManagedConnectionHarness({
        reconnect: async () => {
            attempts += 1;
            if (attempts === 1) {
                throw new Error("transient failure");
            }
        },
    });

    harness.triggerDisconnect(new Error("link dropped"));
    const deadline = Date.now() + 2000;
    while (harness.state.connectionState !== "connected" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(harness.reconnectCalls, 2);
    assert.equal(harness.state.connectionState, "connected");
});

test("connectStarted rejects when transport drops during ping or handshake while starting", async () => {
    const pingGate = deferred<void>();
    const harness = createManagedConnectionHarness({
        initialDaemonState: "starting",
        ping: async () => await pingGate.promise,
    });

    const starting = harness.connection.connectStarted();
    await new Promise((resolve) => setImmediate(resolve));

    const dropError = new Error("Worker transport closed during startup.");
    harness.triggerDisconnect(dropError);
    pingGate.reject(dropError);

    await assert.rejects(() => starting, {
        code: "core.workerHandshakeFailed",
    });
    assert.equal(harness.state.connectionState, "disconnected");
    assert.equal(harness.state.lastErrorCode, "core.workerHandshakeFailed");
});

test("disconnect reconnect loop keeps retrying after concurrent refreshRunningStatus fails during backoff", async () => {
    let attempts = 0;
    const firstAttemptFailed = deferred<void>();
    const harness = createManagedConnectionHarness({
        reconnect: async () => {
            attempts += 1;
            if (attempts <= 2) {
                if (attempts === 1) queueMicrotask(() => firstAttemptFailed.resolve());
                throw new Error(`transient failure ${attempts}`);
            }
        },
    });

    harness.triggerDisconnect(new Error("link dropped"));
    await firstAttemptFailed.promise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(harness.reconnectCalls, 1);

    // Concurrent external refresh/reconnect fails transiently while disconnect loop is in backoff.
    await assert.rejects(() => harness.connection.reconnectTransport(), {
        code: "core.workerHandshakeFailed",
    });
    assert.equal(harness.reconnectCalls, 2);

    // The disconnect reconnect loop must survive that transient failure and succeed on the next tick.
    const deadline = Date.now() + 2000;
    while (harness.state.connectionState !== "connected" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(harness.reconnectCalls, 3);
    assert.equal(harness.state.connectionState, "connected");
});

test("disconnect reconnect loop does not exit early on a superseded reconnect promise", async () => {
    const firstPingGate = deferred<void>();
    let pingCalls = 0;
    const harness = createManagedConnectionHarness({
        ping: async () => {
            pingCalls += 1;
            if (pingCalls === 1) {
                await firstPingGate.promise;
            }
        },
    });

    // Start an external reconnectTransport under the initial owner; pause inside ping().
    const staleReconnect = harness.connection.reconnectTransport();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.reconnectCalls, 1);
    assert.equal(pingCalls, 1);

    // Transport drops while staleReconnect is still pending in ping().
    harness.triggerDisconnect(new Error("link dropped"));
    await new Promise((resolve) => setImmediate(resolve));
    firstPingGate.resolve();
    await staleReconnect;

    const deadline = Date.now() + 2000;
    while (harness.state.connectionState !== "connected" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(harness.reconnectCalls, 2);
    assert.equal(harness.state.connectionState, "connected");
    assert.equal(harness.endpoint.connected, true);
});

test("disconnect reconnect loop applies bounded exponential backoff across transient failures", async () => {
    const attemptTimes: number[] = [];
    const harness = createManagedConnectionHarness({
        reconnectBackoffMs: [20, 50, 90],
        reconnect: async () => {
            attemptTimes.push(Date.now());
            if (attemptTimes.length <= 4) {
                throw new Error(`transient failure ${attemptTimes.length}`);
            }
        },
    });

    harness.triggerDisconnect(new Error("link dropped"));
    const deadline = Date.now() + 2000;
    while (harness.state.connectionState !== "connected" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(harness.state.connectionState, "connected");
    assert.equal(attemptTimes.length, 5);
    const gap1 = attemptTimes[1]! - attemptTimes[0]!;
    const gap2 = attemptTimes[2]! - attemptTimes[1]!;
    const gap3 = attemptTimes[3]! - attemptTimes[2]!;
    const gap4 = attemptTimes[4]! - attemptTimes[3]!;
    assert.ok(gap1 >= 12, `expected first backoff >= 12ms, got ${gap1}ms`);
    assert.ok(gap2 >= 35, `expected second backoff >= 35ms, got ${gap2}ms`);
    assert.ok(gap3 >= 70, `expected third backoff >= 70ms, got ${gap3}ms`);
    assert.ok(gap4 >= 70, `expected capped fourth backoff >= 70ms, got ${gap4}ms`);
});

test("disconnect reconnect loop stops immediately when managed daemon is dead", async () => {
    let statusCalls = 0;
    let state: Record<string, unknown> = {
        connectionState: "connected",
        daemonState: "running",
        pid: 456,
    };
    let transportCloseListener: ((error?: unknown) => void) | undefined;
    let reconnectCalls = 0;
    const endpoint = {
        connected: true,
        connectionIdentity: {} as object | undefined,
        onTransportClose(listener: (error?: unknown) => void) {
            transportCloseListener = listener;
        },
        async reconnect() {
            reconnectCalls += 1;
            throw new Error("ECONNREFUSED");
        },
        disconnect() {
            endpoint.connected = false;
            endpoint.connectionIdentity = undefined;
        },
    };
    const applyStateUpdate = async (patch: Record<string, unknown>, guard?: () => boolean) => {
        if (guard !== undefined && !guard()) return state;
        state = { ...state, ...patch };
        return state;
    };
    const connection = new WorkerInstanceConnection({
        config: { managementMode: "controllerManaged", name: "worker-crashed", handshake: {} },
        endpoint,
        transportConnection: {
            close() {},
            onAttach: () => () => {},
            onTelemetry: () => () => {},
        },
        protocolClient: {
            async ping() {},
            async handshake() {
                return { workerVersion: "1.5.0" };
            },
        },
        appendEvent: async () => {},
        applyStateUpdate,
        checkDaemonLiveness: (isCurrent: () => boolean) =>
            supervision.checkDaemonLiveness(isCurrent),
        metadataChanged: () => {},
        reconnectBackoffMs: [15, 30],
        snapshot: () => state,
    } as never);
    const supervision = new WorkerInstanceSupervision({
        applyStateUpdate: applyStateUpdate as never,
        commandClient: {
            async status() {
                statusCalls += 1;
                return {
                    exitCode: 0,
                    stdout: JSON.stringify({ state: "stopped" }),
                    stderr: "",
                    details: {},
                };
            },
        } as never,
        config: { managementMode: "controllerManaged", name: "worker-crashed" } as never,
        connection,
    });

    endpoint.connected = false;
    endpoint.connectionIdentity = undefined;
    transportCloseListener?.(new Error("socket closed"));

    const deadline = Date.now() + 1000;
    while (state.daemonState === "running" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Wait past multiple backoff windows to confirm no infinite reconnect loop occurs.
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.equal(reconnectCalls, 1);
    assert.equal(statusCalls, 1);
    assert.equal(state.daemonState, "stopped");
    assert.equal(state.connectionState, "disconnected");
});

test("disconnect reconnect loop continues with backoff when liveness check confirms daemon is running", async () => {
    let livenessChecks = 0;
    let attempts = 0;
    const harness = createManagedConnectionHarness({
        reconnectBackoffMs: [15, 30],
        checkDaemonLiveness: async () => {
            livenessChecks += 1;
            return true;
        },
        reconnect: async () => {
            attempts += 1;
            if (attempts <= 2) {
                throw new Error(`temporary network error ${attempts}`);
            }
        },
    });

    harness.triggerDisconnect(new Error("transient drop"));
    const deadline = Date.now() + 1000;
    while (harness.state.connectionState !== "connected" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(harness.state.connectionState, "connected");
    assert.equal(harness.reconnectCalls, 3);
    assert.equal(livenessChecks, 2);
});

test("ContainerAdoptionStore waits on busy SQLite lock via configured busy_timeout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "devshell-adoption-timeout-"));
    const dbFile = join(dir, "adoption.sqlite3");
    try {
        const store = new ContainerAdoptionStore(dbFile);
        // Initialize schema first.
        await store.transaction(async (tx) => {
            tx.write({
                owner: "owner-1",
                generation: "gen-1",
                containerId: "a".repeat(64),
                startedAt: "2026-01-01T00:00:00.000Z",
            });
        });

        // Hold an external IMMEDIATE write lock briefly from a separate process so
        // synchronous DatabaseSync in this thread must rely on SQLite busy_timeout.
        const blockerScript = [
            'import { DatabaseSync } from "node:sqlite";',
            "const db = new DatabaseSync(process.argv[1]);",
            'db.exec("BEGIN IMMEDIATE");',
            'process.stdout.write("LOCKED\\n");',
            "setTimeout(() => {",
            '  db.exec("ROLLBACK");',
            "  db.close();",
            "}, 150);",
        ].join("\n");
        const blocker = spawn(
            process.execPath,
            ["--input-type=module", "-e", blockerScript, dbFile],
            { stdio: ["ignore", "pipe", "pipe"] },
        );
        try {
            await new Promise<void>((resolveReady, rejectReady) => {
                let output = "";
                let stderr = "";
                blocker.stderr.on("data", (chunk: Buffer) => {
                    stderr += chunk.toString("utf8");
                });
                blocker.stdout.on("data", (chunk: Buffer) => {
                    output += chunk.toString("utf8");
                    if (output.includes("LOCKED")) resolveReady();
                });
                blocker.once("error", rejectReady);
                blocker.once("exit", (code) => {
                    if (!output.includes("LOCKED")) {
                        rejectReady(new Error(`blocker exited early (${String(code)}): ${stderr}`));
                    }
                });
            });

            const record = await store.transaction(async (tx) => tx.read());
            assert.equal(record?.owner, "owner-1");
        } finally {
            if (blocker.exitCode === null) {
                await new Promise<void>((resolveExit) => {
                    blocker.once("exit", () => resolveExit());
                    blocker.kill("SIGTERM");
                });
            }
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
