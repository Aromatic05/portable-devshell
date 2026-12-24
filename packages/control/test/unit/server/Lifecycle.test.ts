import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readlinkSync, realpathSync, writeSync } from "node:fs";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import {
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    LocalChannel,
    Rpc,
    asInstanceName,
    ControlLifecycleManager,
    ControlPathHome,
    ControlPathRuntime,
    createInstanceTransport,
    createProcessTransport,
    createServerTransport,
    createToolTransport,
    type JsonValue,
} from "@portable-devshell/shared";

import { controlDaemonModulePath } from "../../../src/server/Daemon.ts";
import { CONTROL_BUILTIN_EXTENSION_SOURCES_ENV } from "../../../src/extension/install/BuiltinSource.ts";
import {
    createTestIpcPath,
    installUniqueWindowsTestIdentity,
    resolveTestWorkerBinary,
    retireTestWorkerInstance,
    workerPathEnvironmentName,
} from "../../../../../test/TestPlatformSupport.ts";
import { encodeGlobalConfig, encodeInstanceConfig } from "../control/config/persistence/Support.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

const isolatedControlEnvironment = { [CONTROL_BUILTIN_EXTENSION_SOURCES_ENV]: "[]" };

function createMockManager(
    overrides: Partial<ConstructorParameters<typeof ControlLifecycleManager>[0]> & {
        initialPid?: number;
        root?: string;
    } = {},
) {
    let recordedPid: number | undefined = overrides.initialPid;
    const root = overrides.root ?? "/tmp";
    const manager = new ControlLifecycleManager({
        daemonModulePath: controlDaemonModulePath(),
        pidFile: {
            path: join(root, "control.pid"),
            read: async () => recordedPid,
            remove: async () => {
                recordedPid = undefined;
            },
            write: async (pid) => {
                recordedPid = pid;
            },
        },
        rpcClient: {
            async request() {
                throw new Error("offline");
            },
        },
        socketFile: {
            ensureRuntimeDir: async () => undefined,
            path: join(root, "control.sock"),
            remove: async () => undefined,
            runtimeDir: root,
        },
        waitTimeoutMs: 100,
        ...overrides,
    });
    return {
        get recordedPid() {
            return recordedPid;
        },
        manager,
    };
}

async function withControlEndpoint<T>(
    socketPath: string,
    fn: (endpoint: Endpoint) => Promise<T>,
): Promise<T> {
    const endpoint = new Endpoint({
        connectChannel: (signal) => LocalChannel.connect(socketPath, { signal }),
    });
    try {
        return await fn(endpoint);
    } finally {
        endpoint.close();
    }
}

const listInstances = (socketPath: string) =>
    withControlEndpoint(socketPath, async (ep) => {
        await createServerTransport(ep, { clientKind: "cli" }).hello();
        return await createInstanceTransport(ep).list();
    });

const readControlStatus = (socketPath: string) =>
    withControlEndpoint(socketPath, async (ep) => {
        const transport = createServerTransport(ep, { clientKind: "cli" });
        await transport.hello();
        return (await transport.status()) as { instanceCount: number; ready?: boolean };
    });

async function startTempUnixServer(
    t: TestContext,
    prefix: string,
    onConn: (socket: import("node:net").Socket) => void,
) {
    const runtimeRoot = await createTestTempDirectory(prefix);
    const socketPath = createTestIpcPath(prefix, runtimeRoot);
    const sockets = new Set<import("node:net").Socket>();
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        onConn(socket);
    });
    await mkdir(runtimeRoot, { recursive: true });
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
    });
    t.after(async () => {
        for (const s of sockets) s.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(runtimeRoot, { force: true, recursive: true });
    });
    return { runtimeRoot, socketPath };
}

test("start creates control directory, socket, pid and status uses rpc", async (t) => {
    const harness = await createHarness(t);
    const status = await harness.manager.start();
    assert.deepEqual([status.running, status.instanceCount], [true, 0]);
    assert.notEqual(status.pid, undefined);
    await assertPathExists(harness.paths.controlHomeDir);
    if (process.platform !== "win32") await assertPathExists(harness.paths.socketFile);
    await assertPathExists(join(harness.paths.controlHomeDir, "control.pid"));

    const expectedMarkers = [
        /STARTUP control config load started/u,
        /STARTUP control composition started/u,
        /STARTUP control start completed/u,
        /STARTUP control daemon start completed/u,
    ];
    const startupLog = await waitFor(async () => {
        const log = await readFile(
            join(harness.paths.controlHomeDir, "logs/control.startup.log"),
            "utf8",
        );
        return expectedMarkers.every((re) => re.test(log)) ? log : undefined;
    });
    for (const re of expectedMarkers) assert.match(startupLog, re);

    assert.equal((await readControlStatus(harness.paths.socketFile)).ready, true);
    const refreshed = await harness.manager.status();
    assert.deepEqual([refreshed.running, refreshed.instanceCount], [true, 0]);
});

test("logs reads control.log", async (t) => {
    const harness = await createHarness(t);
    await harness.manager.start();
    const logs = await waitFor(async () => {
        const out = await harness.manager.logs();
        return out.includes("control server started") ? out : undefined;
    });
    assert.match(logs, /control server started/u);
});

test("repeat start does not create another control server", async (t) => {
    const harness = await createHarness(t);
    const started = await harness.manager.start();
    const repeated = await harness.manager.start();
    assert.deepEqual([started.running, repeated.running, repeated.pid], [true, true, started.pid]);
});

test("concurrent lifecycle managers create only one control daemon", async (t) => {
    const harness = await createHarness(t);
    const second = new ControlLifecycleManager({
        daemonModulePath: controlDaemonModulePath(),
        env: isolatedControlEnvironment,
        homeDirectory: harness.homeDirectory,
        waitTimeoutMs: 10_000,
        xdgRuntimeDir: harness.xdgRuntimeDir,
    });
    const [firstStatus, secondStatus] = await Promise.all([
        harness.manager.start(),
        second.start(),
    ]);
    assert.equal(firstStatus.pid, secondStatus.pid);
    assert.equal((await harness.manager.logs()).match(/control server started/gu)?.length, 1);
});

test("stale pid does not mark control as running and start replaces it", async (t) => {
    const harness = await createHarness(t);
    await mkdir(harness.paths.controlHomeDir, { recursive: true });
    await writeFile(join(harness.paths.controlHomeDir, "control.pid"), "999999\n", "utf8");
    const before = await harness.manager.status();
    assert.deepEqual([before.running, before.pid], [false, 999999]);
    const started = await harness.manager.start();
    assert.equal(started.running, true);
    assert.notEqual(started.pid, 999999);
});

test("start terminates a verified stale Control process before replacing it", async () => {
    let staleRunning = true;
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const mock = createMockManager({
        initialPid: 123,
        processIdentity: async (pid) => (pid === 123 ? "control" : "unknown"),
        processIsRunning: (pid) => (pid === 123 ? staleRunning : pid === 456),
        rpcClient: {
            async request() {
                if (mock.recordedPid === 456) return { instanceCount: 0, pid: 456 };
                throw new Error("offline");
            },
        },
        signalProcess(pid, signal) {
            signals.push({ pid, signal });
            if (pid === 123) staleRunning = false;
        },
        spawnFunction: () => ({ pid: 456, unref() {} }) as never,
    });
    const started = await mock.manager.start();
    assert.deepEqual(
        [started.running, started.pid, signals],
        [true, 456, [{ pid: 123, signal: "SIGTERM" }]],
    );
});

test("start replaces stale metadata without signalling a verified unrelated process", async () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const mock = createMockManager({
        initialPid: 123,
        processIdentity: async (pid) => (pid === 123 ? "other" : "unknown"),
        processIsRunning: (pid) => pid === 123 || pid === 456,
        rpcClient: {
            async request() {
                if (mock.recordedPid === 456) return { instanceCount: 0, pid: 456 };
                throw new Error("offline");
            },
        },
        signalProcess(pid, signal) {
            signals.push({ pid, signal });
        },
        spawnFunction: () => ({ pid: 456, unref() {} }) as never,
    });
    const started = await mock.manager.start();
    assert.deepEqual([started.running, started.pid, signals], [true, 456, []]);
});

test("start still refuses a live pid whose process identity is unknown", async () => {
    const { manager } = createMockManager({
        initialPid: 123,
        processIdentity: async () => "unknown",
        processIsRunning: () => true,
        waitTimeoutMs: 50,
    });
    await assert.rejects(manager.start(), /process identity could not be verified/u);
});

test(
    "Linux process identity recognizes and stops a matching detached Control command",
    { skip: process.platform === "linux" ? false : "requires Linux /proc process identity" },
    async (t) => {
        const root = await createTestTempDirectory("control-process-identity");
        const homeDirectory = join(root, "home");
        const xdgRuntimeDir = join(root, "runtime");
        const daemonModulePath = join(root, "ControlDaemon.mjs");
        await mkdir(homeDirectory, { recursive: true });
        await mkdir(xdgRuntimeDir, { recursive: true });
        await writeFile(daemonModulePath, "setInterval(() => {}, 1000);\n", "utf8");
        const child = spawn(process.execPath, [daemonModulePath], {
            detached: true,
            env: { ...process.env, HOME: homeDirectory, XDG_RUNTIME_DIR: xdgRuntimeDir },
            stdio: "ignore",
        });
        const pid = child.pid;
        assert.notEqual(pid, undefined);
        child.unref();
        t.after(async () => {
            if (pid !== undefined && isProcessRunning(pid)) process.kill(pid, "SIGKILL");
            await rm(root, { force: true, recursive: true });
        });

        const mock = createMockManager({
            daemonModulePath,
            homeDirectory,
            initialPid: pid,
            root: homeDirectory,
            socketFile: {
                ensureRuntimeDir: async () => undefined,
                path: join(xdgRuntimeDir, "control.sock"),
                remove: async () => undefined,
                runtimeDir: xdgRuntimeDir,
            },
            waitTimeoutMs: 1_000,
            xdgRuntimeDir,
        });
        const stopped = await mock.manager.stop();
        assert.deepEqual([stopped.running, mock.recordedPid], [false, undefined]);
        await waitFor(async () => (isProcessRunning(pid!) ? undefined : true), 3_000);
    },
);

test("start failure reports only the current startup attempt", async (t) => {
    const root = await createTestTempDirectory("control-startup-attempt");
    t.after(() => rm(root, { force: true, recursive: true }));
    const { manager } = createMockManager({
        logger: {
            error: async () => undefined,
            info: async () => undefined,
            path: join(root, "control.log"),
            readAll: async () => "stale historical failure",
        },
        processIsRunning: (pid) => pid === 424_242,
        root,
        spawnFunction(_cmd, _args, options) {
            writeSync((options.stdio as [unknown, number, number])[2], "current startup failure\n");
            return { pid: 424_242, unref() {} } as never;
        },
        startupLogPath: join(root, "control.startup.log"),
        waitTimeoutMs: 25,
    });
    await assert.rejects(manager.start(), (err: unknown) => {
        const text = String(err);
        assert.match(text, /control server did not become ready/u);
        assert.match(text, /current startup failure/u);
        assert.doesNotMatch(text, /stale historical failure/u);
        return true;
    });
});

test("default lifecycle start accepts a control that becomes ready after five seconds", async () => {
    let spawnedAt: number | undefined;
    let alive = true;
    const pid = 424_243;
    const { manager } = createMockManager({
        logger: {
            error: async () => undefined,
            info: async () => undefined,
            path: "/tmp/control-delayed-ready.log",
            readAll: async () => "",
        },
        processIsRunning: (c) => c === pid && alive,
        rpcClient: {
            async request() {
                if (spawnedAt === undefined || Date.now() - spawnedAt < 5_200)
                    throw new Error("offline");
                return { instanceCount: 0, pid };
            },
        },
        signalProcess: () => {
            alive = false;
        },
        spawnFunction() {
            spawnedAt = Date.now();
            return { pid, unref() {} } as never;
        },
        startupLogPath: "/tmp/control-delayed-ready.startup.log",
        waitTimeoutMs: undefined,
    });
    const started = await manager.start();
    assert.deepEqual([started.running, started.pid], [true, pid]);
});

test("pid publication failure terminates the spawned control process", async (t) => {
    const root = await createTestTempDirectory("control-pid-failure");
    let childPid: number | undefined;
    t.after(async () => {
        if (childPid !== undefined && isProcessRunning(childPid)) process.kill(childPid, "SIGKILL");
        await rm(root, { force: true, recursive: true });
    });
    const { manager } = createMockManager({
        logger: {
            error: async () => undefined,
            info: async () => undefined,
            path: join(root, "control.log"),
            readAll: async () => "",
        },
        pidFile: {
            path: join(root, "control.pid"),
            read: async () => undefined,
            remove: async () => undefined,
            async write() {
                throw new Error("pid write failed");
            },
        },
        root,
        spawnFunction() {
            const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
                detached: true,
                stdio: "ignore",
            });
            childPid = child.pid;
            return child;
        },
        waitTimeoutMs: 500,
    });
    await assert.rejects(manager.start(), /pid write failed/u);
    assert.notEqual(childPid, undefined);
    await waitFor(async () => (isProcessRunning(childPid!) ? undefined : true), 3_000);
});

test("stop sends control.shutdown over rpc", async () => {
    const methods: string[] = [];
    let running = true;
    const { manager } = createMockManager({
        initialPid: 123,
        processIsRunning: () => false,
        rpcClient: {
            async request(method: "status" | "shutdown"): Promise<JsonValue> {
                methods.push(method);
                if (method === "status") {
                    if (!running) throw new Error("offline");
                    return { instanceCount: 1 };
                }
                running = false;
                return { accepted: true };
            },
        },
    });
    const stopped = await manager.stop();
    assert.deepEqual(methods, ["status", "shutdown", "status", "status"]);
    assert.equal(stopped.running, false);
});

test("stop waits for the daemon process after the control socket closes", async () => {
    let rpcRunning = true,
        shutdownRequested = false,
        checks = 0;
    const { manager } = createMockManager({
        initialPid: 123,
        processIsRunning: () => (!shutdownRequested ? true : ++checks < 2),
        rpcClient: {
            async request(method: "status" | "shutdown"): Promise<JsonValue> {
                if (method === "shutdown") {
                    shutdownRequested = true;
                    rpcRunning = false;
                    return { accepted: true };
                }
                if (!rpcRunning) throw new Error("offline");
                return { instanceCount: 1 };
            },
        },
        waitTimeoutMs: 500,
    });
    const stopped = await manager.stop();
    assert.deepEqual([shutdownRequested, checks >= 2, stopped.running], [true, true, false]);
});

test("stop refuses to signal a live pid that cannot be verified over rpc", async () => {
    const { manager } = createMockManager({
        initialPid: 123,
        processIdentity: async () => "unknown",
        processIsRunning: () => true,
        waitTimeoutMs: 50,
    });
    await assert.rejects(manager.stop(), /Refusing to signal an unverified process/u);
});

test("status times out when a control endpoint accepts but never replies", async (t) => {
    const { runtimeRoot, socketPath } = await startTempUnixServer(
        t,
        "control-status-timeout",
        () => {},
    );
    const { manager } = createMockManager({
        requestTimeoutMs: 50,
        rpcClient: undefined,
        socketFile: {
            ensureRuntimeDir: async () => undefined,
            path: socketPath,
            remove: async () => undefined,
            runtimeDir: runtimeRoot,
        },
    });
    assert.equal((await manager.status()).running, false);
});

test("stop tolerates shutdown socket races in the real lifecycle rpc client", async (t) => {
    let shutdownRequested = false;
    const { runtimeRoot, socketPath } = await startTempUnixServer(
        t,
        "control-stop-race",
        (socket) => {
            if (shutdownRequested) {
                socket.destroy();
                return;
            }
            const ep = new Endpoint();
            const rpc = new Rpc(ep.bind("server", "@control"), {
                hello: () => ({
                    capabilities: ["request", "stream", "streamResume"],
                    protocolVersion: CONTROL_PROTOCOL_VERSION,
                }),
            });
            const objRpc = new Rpc(ep.bind("object", "@control"), {
                invoke: (payload) => {
                    const { method } = payload as { method: string };
                    if (method === "status") return { instanceCount: 1 };
                    if (method === "shutdown") {
                        shutdownRequested = true;
                        socket.destroy();
                        return { stopping: true };
                    }
                    return {};
                },
            });
            socket.once("close", () => {
                objRpc.close();
                rpc.close();
                ep.close();
            });
            void ep.accept(LocalChannel.accept(socket)).catch(() => undefined);
        },
    );
    const { manager } = createMockManager({
        initialPid: 123,
        processIsRunning: () => false,
        rpcClient: undefined,
        socketFile: {
            ensureRuntimeDir: async () => undefined,
            path: socketPath,
            remove: async () => undefined,
            runtimeDir: runtimeRoot,
        },
        waitTimeoutMs: 500,
    });
    const stopped = await manager.stop();
    assert.deepEqual([shutdownRequested, stopped.running], [true, false]);
});

test("start keeps real worker config registered and does not auto-start worker", async (t) => {
    const homeDirectory = await createTestTempDirectory("control-real-home");
    const xdgRuntimeDir = await createTestTempDirectory("control-real-runtime");
    const restoreWin = installUniqueWindowsTestIdentity("control-registered-config");
    const homePaths = new ControlPathHome(homeDirectory);
    const runtimePaths = new ControlPathRuntime(xdgRuntimeDir);
    const manager = new ControlLifecycleManager({
        daemonModulePath: controlDaemonModulePath(),
        env: isolatedControlEnvironment,
        homeDirectory,
        waitTimeoutMs: 10_000,
        xdgRuntimeDir,
    });
    t.after(async () => {
        await manager.stop().catch(() => undefined);
        restoreWin();
        await rm(homeDirectory, { force: true, recursive: true });
        await rm(xdgRuntimeDir, { force: true, recursive: true });
    });

    const fixturePath = fileURLToPath(new URL("../../fixtures/config-valid.toml", import.meta.url));
    await mkdir(homePaths.controlHomeDir, { recursive: true });
    await writeFile(
        homePaths.configFile,
        (await readFile(fixturePath, "utf8")).replace("listenPort = 17890", "listenPort = 0"),
        "utf8",
    );
    await mkdir(homePaths.instancesDir, { recursive: true });
    await writeFile(
        homePaths.instanceConfigFile("demo-local"),
        encodeInstanceConfig({
            enabled: true,
            mcp: { enabled: true },
            name: "demo-local",
            provider: "local",
        }),
        "utf8",
    );

    const started = await manager.start();
    assert.deepEqual([started.running, started.instanceCount], [true, 1]);
    const listed = await listInstances(runtimePaths.socketFile);
    assert.deepEqual(
        [
            Array.isArray(listed),
            listed[0]?.name,
            listed[0]?.snapshot.ready,
            listed[0]?.snapshot.daemonState,
        ],
        [true, "demo-local", false, "stopped"],
    );
});

test("Control daemon started from a deleted ephemeral directory keeps a valid cwd and runs local bash_run", async (t) => {
    const ephemeralCwd = await createTestTempDirectory("control-ephemeral-cwd");
    const homeDirectory = await createTestTempDirectory("control-ephemeral-home");
    const xdgRuntimeDir = await createTestTempDirectory("control-ephemeral-runtime");
    const workspacePath = await createTestTempDirectory("control-ephemeral-workspace");
    const restoreWin = installUniqueWindowsTestIdentity("control-ephemeral-cwd");
    const workerBinaryPath = resolveTestWorkerBinary();
    const homePaths = new ControlPathHome(homeDirectory);
    const runtimePaths = new ControlPathRuntime(xdgRuntimeDir);
    const distDaemon = fileURLToPath(new URL("../../../dist/server/Daemon.js", import.meta.url));
    const manager = new ControlLifecycleManager({
        daemonModulePath: distDaemon,
        env: {
            ...isolatedControlEnvironment,
            ...(workerBinaryPath ? { [workerPathEnvironmentName()]: workerBinaryPath } : {}),
        },
        homeDirectory,
        spawnFunction: (cmd, _args, opts) =>
            spawn(cmd, [distDaemon], { ...opts, cwd: ephemeralCwd }),
        waitTimeoutMs: 10_000,
        xdgRuntimeDir,
    });
    t.after(async () => {
        await manager.stop().catch(() => undefined);
        retireTestWorkerInstance(workerBinaryPath, "ephemeral-local", {
            homeDirectory,
            xdgRuntimeDir,
        });
        restoreWin();
        for (const d of [ephemeralCwd, homeDirectory, xdgRuntimeDir, workspacePath]) {
            await rm(d, { force: true, recursive: true });
        }
    });

    await mkdir(homePaths.controlHomeDir, { recursive: true });
    await mkdir(homePaths.instancesDir, { recursive: true });
    await writeFile(
        homePaths.configFile,
        encodeGlobalConfig({
            control: { logLevel: "info" },
            mcp: { enabled: false, listenHost: "127.0.0.1", listenPort: 0 },
        }),
        "utf8",
    );
    if (workerBinaryPath) {
        await writeFile(
            homePaths.instanceConfigFile("ephemeral-local"),
            encodeInstanceConfig({
                enabled: true,
                env: {},
                name: "ephemeral-local",
                provider: "local",
                security: { mode: "disabled" },
            }),
            "utf8",
        );
    }

    const started = await manager.start();
    await rm(ephemeralCwd, { force: true, recursive: true });
    assert.equal(started.running, true);
    assert.ok(started.pid !== undefined);
    if (process.platform === "linux") {
        const cwd = readlinkSync(`/proc/${started.pid}/cwd`);
        assert.equal(cwd, realpathSync(homePaths.controlHomeDir));
        assert.equal(cwd.endsWith("(deleted)"), false);
    }
    assert.equal((await readControlStatus(runtimePaths.socketFile)).ready, true);

    if (workerBinaryPath) {
        await withControlEndpoint(runtimePaths.socketFile, async (ep) => {
            await createServerTransport(ep, { clientKind: "cli" }).hello();
            const inst = asInstanceName("ephemeral-local");
            const processes = createProcessTransport(ep, inst);
            assert.equal((await (await processes.start()).snapshot).ready, true);
            const res = (await createToolTransport(ep, inst).call(
                "bash_run",
                {
                    command:
                        process.platform === "win32"
                            ? "Write-Output 'ephemeral-cwd-ok'"
                            : "printf 'ephemeral-cwd-ok\\n'",
                    waitMs: 15_000,
                },
                workspacePath,
            )) as { exitCode: number; stdout: string };
            assert.equal(res.exitCode, 0);
            assert.match(res.stdout, /ephemeral-cwd-ok/u);
            await processes.stop();
        });
    }
});

async function createHarness(t: TestContext) {
    const homeDirectory = await createTestTempDirectory("control-home");
    const xdgRuntimeDir = await createTestTempDirectory("control-runtime");
    const restoreWin = installUniqueWindowsTestIdentity("control-lifecycle-harness");
    const manager = new ControlLifecycleManager({
        daemonModulePath: controlDaemonModulePath(),
        env: isolatedControlEnvironment,
        homeDirectory,
        waitTimeoutMs: 10_000,
        xdgRuntimeDir,
    });
    const homePaths = new ControlPathHome(homeDirectory);
    const runtimePaths = new ControlPathRuntime(xdgRuntimeDir);
    t.after(async () => {
        await manager.stop().catch(() => undefined);
        restoreWin();
        await rm(homeDirectory, { force: true, recursive: true });
        await rm(xdgRuntimeDir, { force: true, recursive: true });
    });
    await mkdir(homePaths.controlHomeDir, { recursive: true });
    await writeFile(
        homePaths.configFile,
        encodeGlobalConfig({
            control: { logLevel: "info" },
            mcp: { enabled: false, listenHost: "127.0.0.1", listenPort: 0 },
        }),
        "utf8",
    );
    return { homeDirectory, manager, paths: { ...homePaths, ...runtimePaths }, xdgRuntimeDir };
}

async function assertPathExists(path: string): Promise<void> {
    await waitFor(async () => {
        try {
            await access(path);
            return true;
        } catch {
            return undefined;
        }
    });
}

async function waitFor<T>(factory: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = await factory();
        if (value !== undefined) return value;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("Timed out waiting for condition.");
}

function isProcessRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return !(
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "ESRCH"
        );
    }
}
