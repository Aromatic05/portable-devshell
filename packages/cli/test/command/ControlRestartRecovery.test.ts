import assert from "node:assert/strict";
import test from "node:test";
import { CONTROL_PROTOCOL_VERSION } from "@portable-devshell/shared";
import { CliRenderError } from "../../src/app/Failure.js";
import { CliMain } from "../../src/app/Main.js";
import {
    executeControlLifecycle,
    renderControlStatus,
} from "../../src/command/control/server/Lifecycle.js";

type Rec = Record<string, unknown>;
interface LifecycleOpts {
    controlNegotiated?: boolean;
    instanceStartTimeoutMs?: number;
    instances?: Rec[];
    listInstances?: () => Promise<Rec[]>;
    negotiate?: () => Promise<void>;
    onReconnect?: () => void;
    onStart?: (opts: unknown) => Rec;
    onStatus?: () => Rec;
    onStop?: () => Rec | void;
    snapshot?: (name: string) => Rec;
    startRuntime?: (name: string, opts?: { signal?: AbortSignal }) => Promise<void> | void;
}

function makeLifecycleContext(o: LifecycleOpts = {}) {
    const stderrChunks: string[] = [];
    const written: Array<{ text: string; value: unknown }> = [];
    const context = {
        clients: {
            instance: {
                listInstances: async () =>
                    o.listInstances ? o.listInstances() : (o.instances ?? []),
            },
            reconnect: async () => {
                o.onReconnect?.();
            },
            runtime: (name: string) => ({
                snapshot: async () =>
                    o.snapshot
                        ? o.snapshot(name)
                        : { snapshot: { daemonState: "stopped", ready: false } },
                start: async (_relay: unknown, opts?: { signal?: AbortSignal }) => {
                    await o.startRuntime?.(name, opts);
                },
            }),
        },
        ...(o.controlNegotiated !== undefined ? { controlNegotiated: o.controlNegotiated } : {}),
        ...(o.instanceStartTimeoutMs !== undefined
            ? { instanceStartTimeoutMs: o.instanceStartTimeoutMs }
            : {}),
        lifecycle: async () => ({
            start: async (opts: unknown) =>
                o.onStart ? o.onStart(opts) : { instanceCount: 0, running: true },
            status: async () => (o.onStatus ? o.onStatus() : { instanceCount: 0, running: true }),
            stop: async () => (o.onStop ? o.onStop() : { instanceCount: 0, running: false }),
        }),
        negotiate: async () => {
            await o.negotiate?.();
        },
        stderr: { write: (chunk: string) => void stderrChunks.push(chunk) },
        writeValue: (value: unknown, text: string) => void written.push({ text, value }),
    } as never;
    return { context, stderr: () => stderrChunks.join(""), written };
}

const localInst = (name: string, extra: Rec = {}): Rec => ({
    enabled: true,
    mcpEnabled: true,
    name,
    provider: "local",
    snapshot: { daemonState: "stopped", ready: false },
    ...extra,
});

test("restart of incompatible running Control offers recovery without stopping services", async () => {
    const calls: string[] = [];
    const { context } = makeLifecycleContext({
        controlNegotiated: false,
        negotiate: async () => {
            throw new CliRenderError(
                "control.protocolVersionMismatch",
                "Incompatible control protocol version: 0.",
            );
        },
        onStart: () => {
            calls.push("start");
            return { running: true };
        },
        onStatus: () => {
            calls.push("status");
            return { running: true };
        },
        onStop: () => {
            calls.push("stop");
        },
    });
    await assert.rejects(
        executeControlLifecycle({ kind: "control.restart" }, context),
        (error: unknown) => {
            assert.ok(
                error instanceof CliRenderError && error.code === "control.protocolVersionMismatch",
            );
            for (const re of [
                /devshell stop/u,
                /devshell start --no-instances/u,
                /devshell instance start <name>/u,
                /Manual stop interrupts running Instances/u,
            ])
                assert.match(error.message, re);
            return true;
        },
    );
    assert.deepEqual(calls, ["status"]);
});

test("explicit no-sandbox is passed to the Control launch for start and restart", async () => {
    for (const kind of ["control.start", "control.restart"] as const) {
        const launches: unknown[] = [];
        const status = { instanceCount: 0, running: false };
        const { context } = makeLifecycleContext({
            onStart: (opts) => {
                launches.push(opts);
                return { ...status, running: true };
            },
            onStatus: () => status,
            onStop: () => status,
        });
        await executeControlLifecycle({ kind, noSandbox: true }, context);
        assert.deepEqual(launches, [{ noSandbox: true }]);
    }
});

test("renderControlStatus shows sandbox disabled only when Control runs without sandbox", () => {
    assert.equal(
        renderControlStatus({ instanceCount: 1, pid: 42, running: true }),
        "control: running\npid: 42\ninstances: 1\n",
    );
    assert.equal(
        renderControlStatus({ instanceCount: 1, pid: 42, running: true, sandboxEnabled: false }),
        "control: running\npid: 42\ninstances: 1\nsandbox: disabled\n",
    );
    const m = 1024 * 1024;
    const rendered = renderControlStatus({
        instanceCount: 2,
        pid: 42,
        running: true,
        memory: {
            activeExtensions: ["comment"],
            arrayBuffersBytes: 2 * m,
            externalBytes: 6 * m,
            heapSizeLimitBytes: 4096 * m,
            heapTotalBytes: 64 * m,
            heapUsedBytes: 32 * m,
            mallocedMemoryBytes: 4 * m,
            rssBytes: 128 * m,
        },
    });
    for (const re of [
        /memory\.rss: 128\.0 MiB/u,
        /memory\.heap: 32\.0 MiB \/ 64\.0 MiB/u,
        /extensions\.active: comment/u,
    ])
        assert.match(rendered, re);
});

test("restart preserves unrelated negotiation failures", async () => {
    const failure = new Error("socket unavailable");
    const { context } = makeLifecycleContext({
        controlNegotiated: false,
        negotiate: async () => {
            throw failure;
        },
    });
    await assert.rejects(
        executeControlLifecycle({ kind: "control.restart" }, context),
        (error) => error === failure,
    );
});

test("start auto-starts enabled local instances concurrently, retries unready running instances, isolates timeouts and failures, and surfaces broken configs", async () => {
    const started: string[] = [];
    const { context, stderr, written } = makeLifecycleContext({
        controlNegotiated: false,
        instanceStartTimeoutMs: 40,
        instances: [
            localInst("local-broken"),
            localInst("local-ready"),
            localInst("local-unready-running"),
            localInst("local-hanging"),
            localInst("local-good"),
            localInst("local-disabled", { enabled: false }),
            localInst("remote-ssh", { provider: "ssh" }),
        ],
        onStart: () => ({
            instanceCount: 7,
            instanceLoadFailures: [{ instance: "corrupt-local", message: "invalid TOML syntax" }],
            pid: 101,
            running: true,
        }),
        snapshot: (name) => ({
            snapshot:
                name === "local-ready"
                    ? { daemonState: "running", ready: true }
                    : name === "local-unready-running"
                      ? { daemonState: "running", ready: false }
                      : { daemonState: "stopped", ready: false },
        }),
        startRuntime: async (name, opts) => {
            if (name === "local-broken") throw new Error("worker binary missing");
            if (name === "local-hanging")
                await new Promise((_r, rej) =>
                    opts?.signal?.addEventListener("abort", () => rej(new Error("timed out")), {
                        once: true,
                    }),
                );
            started.push(name);
        },
    });
    await executeControlLifecycle({ kind: "control.start" }, context);

    assert.deepEqual(started.sort(), ["local-good", "local-unready-running"]);
    assert.equal(written.length, 1);
    const value = written[0]?.value as {
        failedInstances?: Array<{ instance: string; message: string }>;
        running: boolean;
        startedInstances?: string[];
    };
    assert.equal(value.running, true);
    assert.deepEqual(value.startedInstances, ["local-good", "local-unready-running"]);
    assert.deepEqual(value.failedInstances, [
        { instance: "corrupt-local", message: "invalid TOML syntax" },
        { instance: "local-broken", message: "worker binary missing" },
        { instance: "local-hanging", message: "timed out" },
    ]);
    assert.match(written[0]!.text, /instances\.failed:.*corrupt-local/u);
    for (const re of [
        /failed to load instance config corrupt-local/u,
        /failed to start local instance local-broken/u,
        /failed to start local instance local-hanging/u,
    ])
        assert.match(stderr(), re);
});

test("start surfaces broken instance configs even when instanceCount is 0 and records structured discovery failures", async () => {
    const first = makeLifecycleContext({
        onStart: () => ({
            instanceCount: 0,
            instanceLoadFailures: [{ instance: "only-local", message: "bad toml" }],
            pid: 102,
            running: true,
        }),
    });
    await executeControlLifecycle({ kind: "control.start" }, first.context);
    assert.deepEqual((first.written[0]?.value as { failedInstances?: unknown }).failedInstances, [
        { instance: "only-local", message: "bad toml" },
    ]);
    assert.match(first.stderr(), /only-local: bad toml/u);

    const legacy = makeLifecycleContext({
        instances: [
            {
                enabled: true,
                mcpEnabled: true,
                name: "legacy-local",
                snapshot: { daemonState: "stopped" },
            },
        ],
        onStart: () => ({ instanceCount: 1, pid: 103, running: true }),
    });
    await executeControlLifecycle({ kind: "control.start" }, legacy.context);
    assert.match(
        String(
            (legacy.written[0]?.value as { instanceDiscoveryError?: string })
                .instanceDiscoveryError,
        ),
        /provider metadata/u,
    );
    assert.match(legacy.written[0]!.text, /instances\.discoveryError:/u);
});

test("start --no-instances starts only Control without touching local instances", async () => {
    let listCalled = false;
    const { context, written } = makeLifecycleContext({
        listInstances: async () => {
            listCalled = true;
            return [];
        },
        negotiate: async () => {
            listCalled = true;
        },
        onReconnect: () => {
            listCalled = true;
        },
        onStart: () => ({ instanceCount: 2, pid: 202, running: true }),
    });
    await executeControlLifecycle({ kind: "control.start", noInstances: true }, context);
    assert.equal(listCalled, false);
    assert.deepEqual(
        written.map((w) => w.value),
        [{ instanceCount: 2, pid: 202, running: true }],
    );
});

test("restart restores only previously running instances and isolates a single restore failure", async () => {
    const attempted: string[] = [];
    const { context, written } = makeLifecycleContext({
        controlNegotiated: true,
        instances: [
            localInst("local-flaky"),
            localInst("local-healthy"),
            localInst("local-stopped"),
        ],
        onStart: () => ({ instanceCount: 3, pid: 303, running: true }),
        onStatus: () => ({ instanceCount: 3, pid: 300, running: true }),
        onStop: () => ({ instanceCount: 3, running: false }),
        snapshot: (name) => ({
            snapshot: { daemonState: name === "local-stopped" ? "stopped" : "running" },
        }),
        startRuntime: (name) => {
            attempted.push(name);
            if (name === "local-flaky") throw new Error("restore error");
        },
    });
    await executeControlLifecycle({ kind: "control.restart" }, context);
    assert.deepEqual(attempted.sort(), ["local-flaky", "local-healthy"]);
    assert.deepEqual((written[0]?.value as { startedInstances?: string[] }).startedInstances, [
        "local-healthy",
    ]);
    assert.deepEqual((written[0]?.value as { failedInstances?: unknown }).failedInstances, [
        { instance: "local-flaky", message: "restore error" },
    ]);
});

test("restart restores only running and starting non-reverse instances, excluding stale, stopped, failed, and reverse", async () => {
    const attempted: string[] = [];
    const states: Record<string, { daemonState: string; reverse?: { connected: boolean } }> = {
        "local-failed": { daemonState: "failed" },
        "local-running": { daemonState: "running" },
        "local-stale": { daemonState: "stale" },
        "local-starting": { daemonState: "starting" },
        "local-stopped": { daemonState: "stopped" },
        "rev-running": { daemonState: "running", reverse: { connected: true } },
    };
    const { context } = makeLifecycleContext({
        controlNegotiated: true,
        instances: Object.keys(states).map((name) =>
            localInst(name, {
                provider: name.startsWith("rev-") ? "reverse" : "local",
                snapshot: states[name],
            }),
        ),
        onStart: () => ({ instanceCount: 6, pid: 404, running: true }),
        onStatus: () => ({ instanceCount: 6, pid: 400, running: true }),
        onStop: () => ({ instanceCount: 6, running: false }),
        snapshot: (name) => ({ snapshot: states[name] }),
        startRuntime: (name) => {
            attempted.push(name);
        },
    });
    await executeControlLifecycle({ kind: "control.restart" }, context);
    assert.deepEqual(attempted.sort(), ["local-running", "local-starting"]);
});

test("restart skips restore when restarted Control is not running and status renders instanceLoadFailures", async () => {
    let reconnectCalled = false;
    const { context, written } = makeLifecycleContext({
        controlNegotiated: true,
        instances: [localInst("local-a")],
        onReconnect: () => {
            reconnectCalled = true;
        },
        onStart: () => ({ instanceCount: 1, running: false }),
        onStatus: () => ({ instanceCount: 1, pid: 500, running: true }),
        onStop: () => ({ instanceCount: 1, running: false }),
        snapshot: () => ({ snapshot: { daemonState: "running" } }),
        startRuntime: () => {
            reconnectCalled = true;
        },
    });
    await executeControlLifecycle({ kind: "control.restart" }, context);
    assert.equal(reconnectCalled, false);
    assert.equal(written[0]?.text, "control: stopped\n");
    assert.match(
        renderControlStatus({
            instanceCount: 1,
            instanceLoadFailures: [
                { instance: "broken-a", message: "TOML syntax error at line 3, column 1" },
            ],
            pid: 501,
            running: true,
        }),
        /instances\.loadFailures: broken-a \(TOML syntax error at line 3, column 1\)/u,
    );
});

test("devshell start and restart isolate local Control lifecycle from a configured remote controlUrl", async () => {
    const remoteCalls: string[] = [];
    const localStarted: string[] = [];
    const makeStub = (inst: string, onCall: (l: string) => void, ready: boolean) => ({
        close() {},
        instance: {
            listInstances: async () => {
                onCall("listInstances");
                return [localInst(inst)];
            },
        },
        reconnect: async () => {
            onCall("reconnect");
        },
        runtime: (name: string) => ({
            snapshot: async () => {
                onCall(`snapshot:${name}`);
                return { snapshot: { daemonState: "running", ready } };
            },
            start: async () => {
                onCall(`start:${name}`);
            },
        }),
        server: {
            hello: async () => {
                onCall("hello");
                return { protocolVersion: CONTROL_PROTOCOL_VERSION };
            },
        },
    });
    const remoteClients = makeStub("remote-local", (l) => remoteCalls.push(l), true);
    const localClients = makeStub(
        "host-local",
        (l) => {
            if (l.startsWith("start:")) localStarted.push(l.slice(6));
        },
        false,
    );
    const stderrChunks: string[] = [];
    const mgr = (pid: number) => async () => ({
        logs: async () => "",
        start: async () => ({ instanceCount: 1, pid, running: true }),
        status: async () => ({ instanceCount: 1, pid: pid - 1, running: true }),
        stop: async () => ({ instanceCount: 1, running: false }),
    });
    const makeMain = (controlUrl?: string) =>
        new CliMain({
            ...(controlUrl !== undefined ? { controlUrl } : {}),
            createCliClients: () => remoteClients as never,
            createLifecycleManager: mgr(601),
            createLocalLifecycleClients: () => localClients as never,
            stderr: { write: (c) => void stderrChunks.push(c) },
            stdout: { write() {} },
        });

    assert.equal(await makeMain("https://remote-control.example").run(["start"]), 0);
    assert.deepEqual(remoteCalls, []);
    assert.deepEqual(localStarted, ["host-local"]);

    localStarted.length = 0;
    const prevEnv = process.env.PORTABLE_DEVSHELL_CONTROL_URL;
    process.env.PORTABLE_DEVSHELL_CONTROL_URL = "https://env-remote.example";
    try {
        assert.equal(await makeMain().run(["restart"]), 0);
    } finally {
        if (prevEnv === undefined) delete process.env.PORTABLE_DEVSHELL_CONTROL_URL;
        else process.env.PORTABLE_DEVSHELL_CONTROL_URL = prevEnv;
    }
    assert.deepEqual(remoteCalls, []);
    assert.deepEqual(localStarted, ["host-local"]);
    assert.equal(stderrChunks.join(""), "");

    const fallbackStderr: string[] = [];
    const fallbackMain = new CliMain({
        controlUrl: "https://remote-control.example",
        createCliClients: () => remoteClients as never,
        createLifecycleManager: mgr(603),
        stderr: { write: (c) => void fallbackStderr.push(c) },
        stdout: { write() {} },
        xdgRuntimeDir: "/tmp/nonexistent-devshell-dual-control-isolation",
    });
    assert.equal(await fallbackMain.run(["start"]), 0);
    assert.deepEqual(remoteCalls, []);
    assert.match(fallbackStderr.join(""), /could not auto-start local instances/u);
});
