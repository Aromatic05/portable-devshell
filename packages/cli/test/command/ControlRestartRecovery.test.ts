import assert from "node:assert/strict";
import test from "node:test";
import { CONTROL_PROTOCOL_VERSION } from "@portable-devshell/shared";
import { CliRenderError } from "../../src/app/Failure.js";
import { CliMain } from "../../src/app/Main.js";
import {
    executeControlLifecycle,
    renderControlStatus,
} from "../../src/command/control/server/Lifecycle.js";

test("restart of incompatible running Control offers recovery without stopping services", async () => {
    const calls: string[] = [];
    await assert.rejects(executeControlLifecycle({ kind: "control.restart" }, {
        controlNegotiated: false,
        async lifecycle() { return {
            async status() { calls.push("status"); return { running: true }; },
            async stop() { calls.push("stop"); },
            async start() { calls.push("start"); },
        }; },
        async negotiate() { throw new CliRenderError("control.protocolVersionMismatch", "Incompatible control protocol version: 0."); },
    } as never), (error: unknown) => {
        assert.ok(error instanceof CliRenderError);
        assert.equal(error.code, "control.protocolVersionMismatch");
        assert.match(error.message, /devshell stop/u);
        assert.match(error.message, /devshell start --no-instances/u);
        assert.match(error.message, /devshell instance start <name>/u);
        assert.match(error.message, /Manual stop interrupts running Instances/u);
        return true;
    });
    assert.deepEqual(calls, ["status"]);
});

test("explicit no-sandbox is passed to the Control launch for start and restart", async () => {
    for (const kind of ["control.start", "control.restart"] as const) {
        const launches: unknown[] = [];
        const status = { running: false, instanceCount: 0 };
        await executeControlLifecycle({ kind, noSandbox: true }, {
            async lifecycle() { return {
                async status() { return status; },
                async stop() { return status; },
                async start(options: unknown) {
                    launches.push(options);
                    return { ...status, running: true };
                },
            }; },
            writeValue() {},
        } as never);
        assert.deepEqual(launches, [{ noSandbox: true }]);
    }
});

test("renderControlStatus shows sandbox disabled only when Control runs without sandbox", () => {
    assert.equal(
        renderControlStatus({ instanceCount: 1, pid: 42, running: true }),
        "control: running\npid: 42\ninstances: 1\n",
    );
    assert.equal(
        renderControlStatus({
            instanceCount: 1,
            pid: 42,
            running: true,
            sandboxEnabled: false,
        }),
        "control: running\npid: 42\ninstances: 1\nsandbox: disabled\n",
    );
    const rendered = renderControlStatus({
        instanceCount: 2,
        memory: {
            activeExtensions: ["comment"],
            arrayBuffersBytes: 2 * 1024 * 1024,
            externalBytes: 6 * 1024 * 1024,
            heapSizeLimitBytes: 4096 * 1024 * 1024,
            heapTotalBytes: 64 * 1024 * 1024,
            heapUsedBytes: 32 * 1024 * 1024,
            mallocedMemoryBytes: 4 * 1024 * 1024,
            rssBytes: 128 * 1024 * 1024,
        },
        pid: 42,
        running: true,
    });
    assert.match(rendered, /memory\.rss: 128\.0 MiB/u);
    assert.match(rendered, /memory\.heap: 32\.0 MiB \/ 64\.0 MiB/u);
    assert.match(rendered, /extensions\.active: comment/u);
});

test("restart preserves unrelated negotiation failures", async () => {
    const failure = new Error("socket unavailable");
    await assert.rejects(executeControlLifecycle({ kind: "control.restart" }, {
        controlNegotiated: false,
        async lifecycle() { return { async status() { return { running: true }; } }; },
        async negotiate() { throw failure; },
    } as never), (error) => error === failure);
});

test("start auto-starts enabled local instances concurrently, retries unready running instances, isolates timeouts and failures, and surfaces broken configs", async () => {
    const started: string[] = [];
    const stderrChunks: string[] = [];
    const rendered: Array<{ text: string; value: unknown }> = [];

    await executeControlLifecycle({ kind: "control.start" }, {
        clients: {
            instance: {
                async listInstances() {
                    return [
                        { enabled: true, mcpEnabled: true, name: "local-broken", provider: "local", snapshot: { daemonState: "stopped", ready: false } },
                        { enabled: true, mcpEnabled: true, name: "local-ready", provider: "local", snapshot: { daemonState: "stopped", ready: false } },
                        { enabled: true, mcpEnabled: true, name: "local-unready-running", provider: "local", snapshot: { daemonState: "stopped", ready: false } },
                        { enabled: true, mcpEnabled: true, name: "local-hanging", provider: "local", snapshot: { daemonState: "stopped", ready: false } },
                        { enabled: true, mcpEnabled: true, name: "local-good", provider: "local", snapshot: { daemonState: "stopped", ready: false } },
                        { enabled: false, mcpEnabled: true, name: "local-disabled", provider: "local", snapshot: { daemonState: "stopped", ready: false } },
                        { enabled: true, mcpEnabled: true, name: "remote-ssh", provider: "ssh", snapshot: { daemonState: "stopped", ready: false } },
                    ];
                },
            },
            async reconnect() {},
            runtime(name: string) {
                return {
                    async snapshot() {
                        if (name === "local-ready") {
                            return { snapshot: { daemonState: "running", ready: true } };
                        }
                        if (name === "local-unready-running") {
                            return { snapshot: { daemonState: "running", ready: false } };
                        }
                        return { snapshot: { daemonState: "stopped", ready: false } };
                    },
                    async start(_relay: unknown, options?: { signal?: AbortSignal }) {
                        if (name === "local-broken") {
                            throw new Error("worker binary missing");
                        }
                        if (name === "local-hanging") {
                            await new Promise((_resolve, reject) => {
                                options?.signal?.addEventListener(
                                    "abort",
                                    () => reject(new Error("timed out")),
                                    { once: true },
                                );
                            });
                        }
                        started.push(name);
                    },
                };
            },
        },
        controlNegotiated: false,
        instanceStartTimeoutMs: 40,
        async lifecycle() {
            return {
                async start() {
                    return {
                        instanceCount: 7,
                        instanceLoadFailures: [
                            { instance: "corrupt-local", message: "invalid TOML syntax" },
                        ],
                        pid: 101,
                        running: true,
                    };
                },
            };
        },
        async negotiate() {},
        stderr: { write(chunk: string) { stderrChunks.push(chunk); } },
        writeValue(value: unknown, text: string) {
            rendered.push({ text, value });
        },
    } as never);

    assert.deepEqual(started.sort(), ["local-good", "local-unready-running"]);
    assert.equal(rendered.length, 1);
    const value = rendered[0]?.value as {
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
    assert.match(rendered[0]!.text, /instances\.failed:.*corrupt-local/u);
    assert.match(stderrChunks.join(""), /failed to load instance config corrupt-local/u);
    assert.match(stderrChunks.join(""), /failed to start local instance local-broken/u);
    assert.match(stderrChunks.join(""), /failed to start local instance local-hanging/u);
});

test("start surfaces broken instance configs even when instanceCount is 0 and records structured discovery failures", async () => {
    const stderrChunks: string[] = [];
    const written: Array<{ text: string; value: unknown }> = [];

    await executeControlLifecycle({ kind: "control.start" }, {
        clients: {
            instance: { async listInstances() { return []; } },
            async reconnect() {},
        },
        async lifecycle() {
            return {
                async start() {
                    return {
                        instanceCount: 0,
                        instanceLoadFailures: [{ instance: "only-local", message: "bad toml" }],
                        pid: 102,
                        running: true,
                    };
                },
            };
        },
        async negotiate() {},
        stderr: { write(chunk: string) { stderrChunks.push(chunk); } },
        writeValue(value: unknown, text: string) { written.push({ text, value }); },
    } as never);

    assert.deepEqual((written[0]?.value as { failedInstances?: unknown }).failedInstances, [
        { instance: "only-local", message: "bad toml" },
    ]);
    assert.match(stderrChunks.join(""), /only-local: bad toml/u);

    // Missing provider metadata from an older Control surfaces structured instanceDiscoveryError instead of silent success.
    written.length = 0;
    await executeControlLifecycle({ kind: "control.start" }, {
        clients: {
            instance: {
                async listInstances() {
                    return [{ enabled: true, mcpEnabled: true, name: "legacy-local", snapshot: { daemonState: "stopped" } }];
                },
            },
            async reconnect() {},
        },
        async lifecycle() {
            return { async start() { return { instanceCount: 1, pid: 103, running: true }; } };
        },
        async negotiate() {},
        stderr: { write() {} },
        writeValue(value: unknown, text: string) { written.push({ text, value }); },
    } as never);
    assert.match(
        String((written[0]?.value as { instanceDiscoveryError?: string }).instanceDiscoveryError),
        /provider metadata/u,
    );
    assert.match(written[0]!.text, /instances\.discoveryError:/u);
});

test("start --no-instances starts only Control without touching local instances", async () => {
    let listCalled = false;
    const written: unknown[] = [];

    await executeControlLifecycle({ kind: "control.start", noInstances: true }, {
        clients: {
            instance: {
                async listInstances() {
                    listCalled = true;
                    return [];
                },
            },
            async reconnect() { listCalled = true; },
        },
        async lifecycle() {
            return {
                async start() {
                    return { instanceCount: 2, pid: 202, running: true };
                },
            };
        },
        async negotiate() { listCalled = true; },
        writeValue(value: unknown) { written.push(value); },
    } as never);

    assert.equal(listCalled, false);
    assert.deepEqual(written, [{ instanceCount: 2, pid: 202, running: true }]);
});

test("restart restores only previously running instances and isolates a single restore failure", async () => {
    const attempted: string[] = [];
    const written: Array<{ value: unknown }> = [];

    await executeControlLifecycle({ kind: "control.restart" }, {
        clients: {
            instance: {
                async listInstances() {
                    return [
                        { enabled: true, mcpEnabled: true, name: "local-flaky", provider: "local", snapshot: { daemonState: "stopped" } },
                        { enabled: true, mcpEnabled: true, name: "local-healthy", provider: "local", snapshot: { daemonState: "stopped" } },
                        { enabled: true, mcpEnabled: true, name: "local-stopped", provider: "local", snapshot: { daemonState: "stopped" } },
                    ];
                },
            },
            async reconnect() {},
            runtime(name: string) {
                return {
                    async snapshot() {
                        return {
                            snapshot: {
                                daemonState: name === "local-stopped" ? "stopped" : "running",
                            },
                        };
                    },
                    async start() {
                        attempted.push(name);
                        if (name === "local-flaky") {
                            throw new Error("restore error");
                        }
                    },
                };
            },
        },
        controlNegotiated: true,
        async lifecycle() {
            return {
                async start() { return { instanceCount: 3, pid: 303, running: true }; },
                async status() { return { instanceCount: 3, pid: 300, running: true }; },
                async stop() { return { instanceCount: 3, running: false }; },
            };
        },
        async negotiate() {},
        stderr: { write() {} },
        writeValue(value: unknown) { written.push({ value }); },
    } as never);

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

    await executeControlLifecycle({ kind: "control.restart" }, {
        clients: {
            instance: {
                async listInstances() {
                    return Object.keys(states).map((name) => ({
                        enabled: true,
                        mcpEnabled: true,
                        name,
                        provider: name.startsWith("rev-") ? "reverse" : "local",
                        snapshot: states[name],
                    }));
                },
            },
            async reconnect() {},
            runtime(name: string) {
                return {
                    async snapshot() {
                        return { snapshot: states[name] };
                    },
                    async start() {
                        attempted.push(name);
                    },
                };
            },
        },
        controlNegotiated: true,
        async lifecycle() {
            return {
                async start() { return { instanceCount: 6, pid: 404, running: true }; },
                async status() { return { instanceCount: 6, pid: 400, running: true }; },
                async stop() { return { instanceCount: 6, running: false }; },
            };
        },
        async negotiate() {},
        stderr: { write() {} },
        writeValue() {},
    } as never);

    assert.deepEqual(attempted.sort(), ["local-running", "local-starting"]);
});

test("restart skips restore when restarted Control is not running and status renders instanceLoadFailures", async () => {
    let reconnectCalled = false;
    const written: Array<{ text: string; value: unknown }> = [];

    await executeControlLifecycle({ kind: "control.restart" }, {
        clients: {
            instance: {
                async listInstances() {
                    return [
                        { enabled: true, mcpEnabled: true, name: "local-a", provider: "local" },
                    ];
                },
            },
            async reconnect() { reconnectCalled = true; },
            runtime() {
                return {
                    async snapshot() { return { snapshot: { daemonState: "running" } }; },
                    async start() { reconnectCalled = true; },
                };
            },
        },
        controlNegotiated: true,
        async lifecycle() {
            return {
                async start() { return { instanceCount: 1, running: false }; },
                async status() { return { instanceCount: 1, pid: 500, running: true }; },
                async stop() { return { instanceCount: 1, running: false }; },
            };
        },
        async negotiate() {},
        stderr: { write() {} },
        writeValue(value: unknown, text: string) { written.push({ text, value }); },
    } as never);

    assert.equal(reconnectCalled, false);
    assert.equal(written[0]?.text, "control: stopped\n");

    const statusText = renderControlStatus({
        instanceCount: 1,
        instanceLoadFailures: [
            { instance: "broken-a", message: "TOML syntax error at line 3, column 1" },
        ],
        pid: 501,
        running: true,
    });
    assert.match(
        statusText,
        /instances\.loadFailures: broken-a \(TOML syntax error at line 3, column 1\)/u,
    );
});

test("devshell start and restart isolate local Control lifecycle from a configured remote controlUrl", async () => {
    const remoteCalls: string[] = [];
    const localStarted: string[] = [];
    const remoteClients = {
        close() {},
        instance: {
            async listInstances() {
                remoteCalls.push("listInstances");
                return [{ enabled: true, mcpEnabled: true, name: "remote-local", provider: "local" }];
            },
        },
        async reconnect() { remoteCalls.push("reconnect"); },
        runtime(name: string) {
            return {
                async snapshot() {
                    remoteCalls.push(`snapshot:${name}`);
                    return { snapshot: { daemonState: "running", ready: true } };
                },
                async start() {
                    remoteCalls.push(`start:${name}`);
                },
            };
        },
        server: {
            async hello() {
                remoteCalls.push("hello");
                return { protocolVersion: CONTROL_PROTOCOL_VERSION };
            },
        },
    };
    const localClients = {
        close() {},
        instance: {
            async listInstances() {
                return [{ enabled: true, mcpEnabled: true, name: "host-local", provider: "local" }];
            },
        },
        async reconnect() {},
        runtime(name: string) {
            return {
                async snapshot() {
                    return { snapshot: { daemonState: "running", ready: false } };
                },
                async start() {
                    localStarted.push(name);
                },
            };
        },
        server: {
            async hello() {
                return { protocolVersion: CONTROL_PROTOCOL_VERSION };
            },
        },
    };

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const makeMain = (controlUrl?: string) =>
        new CliMain({
            ...(controlUrl === undefined ? {} : { controlUrl }),
            createCliClients: () => remoteClients as never,
            createLifecycleManager: async () => ({
                async logs() { return ""; },
                async start() { return { instanceCount: 1, pid: 601, running: true }; },
                async status() { return { instanceCount: 1, pid: 600, running: true }; },
                async stop() { return { instanceCount: 1, running: false }; },
            }),
            createLocalLifecycleClients: () => localClients as never,
            stderr: { write: (chunk) => { stderrChunks.push(chunk); } },
            stdout: { write: (chunk) => { stdoutChunks.push(chunk); } },
        });

    assert.equal(await makeMain("https://remote-control.example").run(["start"]), 0);
    assert.deepEqual(remoteCalls, []);
    assert.deepEqual(localStarted, ["host-local"]);

    localStarted.length = 0;
    const previousEnv = process.env.PORTABLE_DEVSHELL_CONTROL_URL;
    process.env.PORTABLE_DEVSHELL_CONTROL_URL = "https://env-remote.example";
    try {
        assert.equal(await makeMain().run(["restart"]), 0);
    } finally {
        if (previousEnv === undefined) {
            delete process.env.PORTABLE_DEVSHELL_CONTROL_URL;
        } else {
            process.env.PORTABLE_DEVSHELL_CONTROL_URL = previousEnv;
        }
    }
    assert.deepEqual(remoteCalls, []);
    assert.deepEqual(localStarted, ["host-local"]);
    assert.equal(stderrChunks.join(""), "");

    // Even without an injected local lifecycle client, remote createCliClients must never be used.
    const fallbackStderr: string[] = [];
    const fallbackMain = new CliMain({
        controlUrl: "https://remote-control.example",
        createCliClients: () => remoteClients as never,
        createLifecycleManager: async () => ({
            async logs() { return ""; },
            async start() { return { instanceCount: 1, pid: 602, running: true }; },
            async status() { return { instanceCount: 1, pid: 602, running: true }; },
            async stop() { return { instanceCount: 1, running: false }; },
        }),
        stderr: { write: (chunk) => { fallbackStderr.push(chunk); } },
        stdout: { write() {} },
        xdgRuntimeDir: "/tmp/nonexistent-devshell-dual-control-isolation",
    });
    assert.equal(await fallbackMain.run(["start"]), 0);
    assert.deepEqual(remoteCalls, []);
    assert.match(fallbackStderr.join(""), /could not auto-start local instances/u);
});
