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

const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred: () => boolean, timeoutMs = 2_000, stepMs = 15) {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < deadline) await sleep(stepMs);
}

function deferred<T = void>() {
    let resolve!: (v: T | PromiseLike<T>) => void;
    let reject!: (e?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, reject, resolve };
}

function createReverseConn(extra: Record<string, unknown> = {}) {
    return new WorkerInstanceConnection({
        config: { managementMode: "selfManaged", name: "worker-a" },
        endpoint: { onTransportClose() {} },
        transportConnection: { onAttach: () => () => {}, onTelemetry: () => () => {} },
        ...extra,
    } as never);
}

function createManagedConnectionHarness(overrides?: {
    appendEvent?: (type: string, data?: unknown) => Promise<void>;
    checkDaemonLiveness?: (isCurrent: () => boolean) => Promise<boolean>;
    handshake?: () => Promise<{ workerVersion: string }>;
    initialConnectionState?: string;
    initialDaemonState?: string;
    managementMode?: string;
    name?: string;
    ping?: () => Promise<void>;
    reconnect?: () => Promise<void>;
    reconnectBackoffMs?: readonly number[];
}) {
    let transportCloseListener: ((error?: unknown) => void) | undefined;
    let disconnectCalls = 0,
        reconnectCalls = 0;
    let state: Record<string, unknown> = {
        connectionState: overrides?.initialConnectionState ?? "disconnected",
        daemonState: overrides?.initialDaemonState ?? "running",
        pid: 123,
    };
    const events: Array<{ data?: unknown; type: string }> = [];
    const endpoint = {
        connected: overrides?.initialConnectionState === "connected",
        connectionIdentity: (overrides?.initialConnectionState === "connected" ? {} : undefined) as
            object | undefined,
        disconnect() {
            disconnectCalls += 1;
            endpoint.connected = false;
            endpoint.connectionIdentity = undefined;
        },
        onTransportClose(listener: (error?: unknown) => void) {
            transportCloseListener = listener;
        },
        async reconnect() {
            reconnectCalls += 1;
            if (overrides?.reconnect) await overrides.reconnect();
            endpoint.connected = true;
            endpoint.connectionIdentity = {};
        },
    };
    const applyStateUpdate = async (patch: Record<string, unknown>, guard?: () => boolean) => {
        if (guard && !guard()) return state;
        state = { ...state, ...patch };
        return state;
    };
    const connection = new WorkerInstanceConnection({
        appendEvent: async (type: string, data?: unknown) => {
            events.push({ data, type });
            if (overrides?.appendEvent) await overrides.appendEvent(type, data);
        },
        applyStateUpdate,
        checkDaemonLiveness: overrides?.checkDaemonLiveness,
        config: {
            handshake: {},
            managementMode: overrides?.managementMode ?? "managed",
            name: overrides?.name ?? "worker-a",
        },
        endpoint,
        metadataChanged: () => {},
        protocolClient: {
            async handshake() {
                return overrides?.handshake
                    ? await overrides.handshake()
                    : { workerVersion: "1.5.0" };
            },
            async ping() {
                if (overrides?.ping) await overrides.ping();
            },
        },
        reconnectBackoffMs: overrides?.reconnectBackoffMs,
        snapshot: () => state,
        transportConnection: { close() {}, onAttach: () => () => {}, onTelemetry: () => () => {} },
    } as never);
    return {
        applyStateUpdate,
        connection,
        get disconnectCalls() {
            return disconnectCalls;
        },
        endpoint,
        events,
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

test("marking a never-connected Reverse instance offline does not invent a last-seen time", () => {
    const conn = createReverseConn();
    conn.markReverseOffline(new Error("connection failed"));
    assert.deepEqual(
        [
            conn.snapshotReverse()?.availability,
            conn.snapshotReverse()?.lastSeenAt,
            conn.snapshotReverse()?.lastErrorMessage,
        ],
        ["offline", undefined, "connection failed"],
    );
    conn.markReverseOffline();
    assert.deepEqual(
        [conn.snapshotReverse()?.lastSeenAt, conn.snapshotReverse()?.lastErrorMessage],
        [undefined, "connection failed"],
    );
});

test("Reverse offline history is restored only for the authenticated credential, never as a live connection", async () => {
    const saved = {
        credentialId: "credential-a",
        lastErrorCode: "core.workerTransportDisconnected",
        lastErrorMessage: "connection lost",
        lastSeenAt: "2026-01-01T00:00:00.000Z",
    };
    const conn = createReverseConn({
        appendEvent: async () => {},
        metadataChanged: () => {},
        reverseHistory: { get: async () => saved, put: async () => {} },
        snapshot: () => ({}),
    });
    await conn.setReverseEnrollmentState("enrolled", "credential-a");
    const snap = conn.snapshotReverse();
    assert.deepEqual(
        [
            snap?.availability,
            snap?.enrollmentState,
            snap?.lastSeenAt,
            snap?.lastErrorMessage,
            snap?.generation,
        ],
        ["offline", "enrolled", saved.lastSeenAt, saved.lastErrorMessage, undefined],
    );
    conn.markReverseOffline();
    assert.equal(conn.snapshotReverse()?.lastSeenAt, saved.lastSeenAt);
    await conn.setReverseEnrollmentState("enrolled", "credential-b");
    assert.deepEqual(
        [conn.snapshotReverse()?.lastSeenAt, conn.snapshotReverse()?.lastErrorMessage],
        [undefined, undefined],
    );
});

test("instance retirement drains each lease before retiring its generation", async () => {
    const events: string[] = [];
    const current = new Instance({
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
    const mcp = current.lifecycle.acquireLease();
    const agent = current.lifecycle.acquireLease();
    assert.deepEqual([mcp.instance, agent.instance], [current, current]);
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

test("connectStarted bails out cleanly when superseded mid-handshake or mid-event", async () => {
    const gate = deferred();
    const h = createManagedConnectionHarness({
        appendEvent: async (type) => {
            if (type === "worker.transportConnected") await gate.promise;
        },
    });
    const first = h.connection.connectStarted();
    await tick();
    assert.equal(h.connection.handshake?.workerVersion, "1.5.0");
    h.connection.closeTransport();
    h.connection.clearHandshake();
    gate.resolve();
    await first;
    assert.equal(h.state.connectionState, "disconnected");
    assert.equal(
        h.events.some((e) => e.type === "instance.started"),
        false,
    );
});

test("stale connectStarted failure does not close or overwrite a newer connection", async () => {
    const gate = deferred<{ workerVersion: string }>();
    let attempt = 0;
    const h = createManagedConnectionHarness({
        handshake: async () => (++attempt === 1 ? await gate.promise : { workerVersion: "1.5.0" }),
    });
    const first = h.connection.connectStarted();
    await tick();
    const second = await h.connection.connectStarted();
    assert.deepEqual([second.connectionState, h.endpoint.connected], ["connected", true]);
    const disconnectsBefore = h.disconnectCalls;
    gate.reject(new Error("stale handshake failure"));
    await first;
    assert.deepEqual(
        [
            h.disconnectCalls,
            h.endpoint.connected,
            h.state.connectionState,
            h.connection.handshake?.workerVersion,
        ],
        [disconnectsBefore, true, "connected", "1.5.0"],
    );
});

test("disconnect reconnect loop stops when superseded during backoff delay", async () => {
    let attempts = 0;
    const firstFailed = deferred();
    const h = createManagedConnectionHarness({
        reconnect: async () => {
            if (++attempts === 1) {
                queueMicrotask(() => firstFailed.resolve());
                throw new Error("temporary failure");
            }
        },
    });
    h.triggerDisconnect(new Error("link dropped"));
    await firstFailed.promise;
    await sleep(20);
    assert.equal(h.reconnectCalls, 1);

    await h.connection.connectStarted();
    assert.deepEqual([h.state.connectionState, h.reconnectCalls], ["connected", 2]);
    await sleep(320);
    assert.deepEqual([h.reconnectCalls, h.state.connectionState], [2, "connected"]);
});

test("disconnect reconnect loop retries after transient failure when still current", async () => {
    let attempts = 0;
    const h = createManagedConnectionHarness({
        reconnect: async () => {
            if (++attempts === 1) throw new Error("transient failure");
        },
    });
    h.triggerDisconnect(new Error("link dropped"));
    await waitUntil(() => h.state.connectionState === "connected");
    assert.deepEqual([h.reconnectCalls, h.state.connectionState], [2, "connected"]);
});

test("connectStarted rejects when transport drops during ping or handshake while starting", async () => {
    const pingGate = deferred();
    const h = createManagedConnectionHarness({
        initialDaemonState: "starting",
        ping: async () => await pingGate.promise,
    });
    const starting = h.connection.connectStarted();
    await tick();
    const dropError = new Error("Worker transport closed during startup.");
    h.triggerDisconnect(dropError);
    pingGate.reject(dropError);
    await assert.rejects(() => starting, { code: "core.workerHandshakeFailed" });
    assert.deepEqual(
        [h.state.connectionState, h.state.lastErrorCode],
        ["disconnected", "core.workerHandshakeFailed"],
    );
});

test("disconnect reconnect loop keeps retrying after concurrent refreshRunningStatus fails during backoff", async () => {
    let attempts = 0;
    const firstFailed = deferred();
    const h = createManagedConnectionHarness({
        reconnect: async () => {
            if (++attempts <= 2) {
                if (attempts === 1) queueMicrotask(() => firstFailed.resolve());
                throw new Error(`transient failure ${attempts}`);
            }
        },
    });
    h.triggerDisconnect(new Error("link dropped"));
    await firstFailed.promise;
    await sleep(20);
    assert.equal(h.reconnectCalls, 1);
    await assert.rejects(() => h.connection.reconnectTransport(), {
        code: "core.workerHandshakeFailed",
    });
    assert.equal(h.reconnectCalls, 2);
    await waitUntil(() => h.state.connectionState === "connected");
    assert.deepEqual([h.reconnectCalls, h.state.connectionState], [3, "connected"]);
});

test("disconnect reconnect loop does not exit early on a superseded reconnect promise", async () => {
    const pingGate = deferred();
    let pingCalls = 0;
    const h = createManagedConnectionHarness({
        ping: async () => {
            if (++pingCalls === 1) await pingGate.promise;
        },
    });
    const stale = h.connection.reconnectTransport();
    await tick();
    assert.deepEqual([h.reconnectCalls, pingCalls], [1, 1]);
    h.triggerDisconnect(new Error("link dropped"));
    await tick();
    pingGate.resolve();
    await stale;
    await waitUntil(() => h.state.connectionState === "connected");
    assert.deepEqual(
        [h.reconnectCalls, h.state.connectionState, h.endpoint.connected],
        [2, "connected", true],
    );
});

test("disconnect reconnect loop applies bounded exponential backoff across transient failures", async () => {
    const times: number[] = [];
    const h = createManagedConnectionHarness({
        reconnect: async () => {
            times.push(Date.now());
            if (times.length <= 4) throw new Error(`transient failure ${times.length}`);
        },
        reconnectBackoffMs: [20, 50, 90],
    });
    h.triggerDisconnect(new Error("link dropped"));
    await waitUntil(() => h.state.connectionState === "connected", 2_000, 10);
    assert.deepEqual([h.state.connectionState, times.length], ["connected", 5]);
    for (const [i, minMs] of [
        [1, 12],
        [2, 35],
        [3, 70],
        [4, 70],
    ] as const) {
        const gap = times[i]! - times[i - 1]!;
        assert.ok(gap >= minMs, `expected backoff #${i} >= ${minMs}ms, got ${gap}ms`);
    }
});

test("disconnect reconnect loop stops immediately when managed daemon is dead", async () => {
    let statusCalls = 0;
    const supRef: { current?: WorkerInstanceSupervision } = {};
    const h = createManagedConnectionHarness({
        checkDaemonLiveness: (isCurrent) => supRef.current!.checkDaemonLiveness(isCurrent),
        initialConnectionState: "connected",
        managementMode: "controllerManaged",
        name: "worker-crashed",
        reconnect: async () => {
            throw new Error("ECONNREFUSED");
        },
        reconnectBackoffMs: [15, 30],
    });
    supRef.current = new WorkerInstanceSupervision({
        applyStateUpdate: h.applyStateUpdate as never,
        commandClient: {
            async status() {
                statusCalls += 1;
                return {
                    details: {},
                    exitCode: 0,
                    stderr: "",
                    stdout: JSON.stringify({ state: "stopped" }),
                };
            },
        } as never,
        config: { managementMode: "controllerManaged", name: "worker-crashed" } as never,
        connection: h.connection,
    });
    h.triggerDisconnect(new Error("socket closed"));
    await waitUntil(() => h.state.daemonState !== "running", 1_000, 10);
    await sleep(100);
    assert.deepEqual(
        [h.reconnectCalls, statusCalls, h.state.daemonState, h.state.connectionState],
        [1, 1, "stopped", "disconnected"],
    );
});

test("disconnect reconnect loop continues with backoff when liveness check confirms daemon is running", async () => {
    let livenessChecks = 0,
        attempts = 0;
    const h = createManagedConnectionHarness({
        checkDaemonLiveness: async () => {
            livenessChecks += 1;
            return true;
        },
        reconnect: async () => {
            if (++attempts <= 2) throw new Error(`temporary network error ${attempts}`);
        },
        reconnectBackoffMs: [15, 30],
    });
    h.triggerDisconnect(new Error("transient drop"));
    await waitUntil(() => h.state.connectionState === "connected", 1_000, 10);
    assert.deepEqual(
        [h.state.connectionState, h.reconnectCalls, livenessChecks],
        ["connected", 3, 2],
    );
});

test("ContainerAdoptionStore waits on busy SQLite lock via configured busy_timeout", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "devshell-adoption-timeout-"));
    t.after(() => rm(dir, { force: true, recursive: true }));
    const dbFile = join(dir, "adoption.sqlite3");
    const store = new ContainerAdoptionStore(dbFile);
    await store.transaction(async (tx) => {
        tx.write({
            containerId: "a".repeat(64),
            generation: "gen-1",
            owner: "owner-1",
            startedAt: "2026-01-01T00:00:00.000Z",
        });
    });
    const blockerScript =
        'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1]); db.exec("BEGIN IMMEDIATE"); process.stdout.write("LOCKED\\n"); setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, 150);';
    const blocker = spawn(process.execPath, ["--input-type=module", "-e", blockerScript, dbFile], {
        stdio: ["ignore", "pipe", "pipe"],
    });
    try {
        await new Promise<void>((resolve, reject) => {
            let out = "",
                err = "";
            blocker.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
            blocker.stdout.on("data", (c: Buffer) => {
                out += c.toString("utf8");
                if (out.includes("LOCKED")) resolve();
            });
            blocker.once("error", reject);
            blocker.once("exit", (code) => {
                if (!out.includes("LOCKED"))
                    reject(new Error(`blocker exited (${String(code)}): ${err}`));
            });
        });
        const record = await store.transaction(async (tx) => tx.read());
        assert.equal(record?.owner, "owner-1");
    } finally {
        if (blocker.exitCode === null) {
            await new Promise<void>((r) => {
                blocker.once("exit", () => r());
                blocker.kill("SIGTERM");
            });
        }
    }
});
