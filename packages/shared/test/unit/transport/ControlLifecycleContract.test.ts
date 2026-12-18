import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";

import { ControlLifecycleManager, ControlLogger, ControlPidFile } from "@portable-devshell/shared";
import {
    ControlDaemonLauncher,
    formatSystemdScopeUnitName,
    isolateProcessInSystemdScope,
    isSystemdScopeDisabled,
    SYSTEMD_SCOPE_ENV,
    type ControlLifecycleRpcClient,
    type ControlPidFilePort,
    type ControlSocketFilePort,
} from "@portable-devshell/shared/testing";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

test("control logger and pid file persist below the selected home and tolerate missing files", async () => {
    const home = await createTestTempDirectory("shared-lifecycle");
    try {
        const logger = new ControlLogger(home);
        assert.equal(await logger.readAll(), "");
        await logger.info("started");
        await logger.error("failed");
        const logs = await logger.readAll();
        assert.match(logs, /INFO started/u);
        assert.match(logs, /ERROR failed/u);

        const pidFile = new ControlPidFile(home);
        assert.equal(await pidFile.read(), undefined);
        await pidFile.write(1234);
        assert.equal(await pidFile.read(), 1234);
        await writeFile(pidFile.path, "invalid\n", "utf8");
        assert.equal(await pidFile.read(), undefined);
        await pidFile.remove();
        assert.equal(await pidFile.read(), undefined);
    } finally {
        await rm(home, { force: true, recursive: true });
    }
});

test("control daemon launcher preserves bootstrap loaders and captures this startup attempt", async () => {
    const root = await createTestTempDirectory("shared-launcher");
    const startupLogPath = resolve(root, "control.startup.log");
    let recorded:
        | {
              args: string[];
              command: string;
              options: {
                  detached?: boolean;
                  env?: NodeJS.ProcessEnv;
                  stdio?: unknown;
              };
          }
        | undefined;
    let unrefCount = 0;
    try {
        await writeFile(startupLogPath, "stale startup output\n", "utf8");
        const child = ControlDaemonLauncher.spawnDetached({
            daemonModulePath: "/app/ControlDaemon.js",
            env: {
                NODE_OPTIONS: undefined,
                NODE_TEST_CONTEXT: "child-v8",
                PORTABLE_DEVSHELL_TEST: "yes",
            },
            homeDirectory: "/home/tester",
            spawnFunction(command, args, options) {
                recorded = { args, command, options };
                return Object.assign(new EventEmitter(), {
                    unref() {
                        unrefCount += 1;
                    },
                }) as never;
            },
            startupLogPath,
            xdgRuntimeDir: "/run/tester",
        });

        assert.notEqual(child, undefined);
        assert.equal(recorded?.command, process.execPath);
        assert.equal(recorded?.args.at(-1), "/app/ControlDaemon.js");
        assert.equal(recorded?.options.detached, true);
        assert.equal(Array.isArray(recorded?.options.stdio), true);
        assert.equal(recorded?.options.env?.HOME, "/home/tester");
        assert.equal(recorded?.options.env?.XDG_RUNTIME_DIR, "/run/tester");
        assert.equal(recorded?.options.env?.PORTABLE_DEVSHELL_TEST, "yes");
        assert.equal(recorded?.options.env?.NODE_TEST_CONTEXT, undefined);
        assert.equal(unrefCount, 1);
        assert.equal(await readFile(startupLogPath, "utf8"), "");

        const bootstrap = recorded?.args.slice(0, -1) ?? [];
        assert.ok(bootstrap.includes("--max-semi-space-size=8"));
        assert.equal(
            bootstrap.includes("--experimental-transform-types"),
            process.execArgv.includes("--experimental-transform-types"),
        );
        for (const argument of bootstrap) {
            assert.match(
                argument,
                /^(--experimental-transform-types|--import|--loader|--max-semi-space-size)(=|$)|^\.\/?|^file:|^[A-Za-z@][A-Za-z0-9@/._+-]*$/u,
            );
        }
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("control daemon launcher preserves explicit heap sizing in NODE_OPTIONS", async () => {
    const root = await createTestTempDirectory("shared-control-heap-launcher");
    try {
        for (const nodeOptions of [
            "--max-semi-space-size=32",
            '"--max_semi_space_size=16"',
            "--max-heap-size=512",
            "--enable-source-maps",
        ]) {
            let args: string[] = [];
            let environment: NodeJS.ProcessEnv | undefined;
            ControlDaemonLauncher.spawnDetached({
                daemonModulePath: "/app/ControlDaemon.js",
                env: { NODE_OPTIONS: nodeOptions },
                startupLogPath: resolve(root, "control.startup.log"),
                spawnFunction(_command, launchArgs, options) {
                    args = launchArgs;
                    environment = options.env;
                    return Object.assign(new EventEmitter(), { unref() {} }) as never;
                },
            });
            assert.equal(environment?.NODE_OPTIONS, nodeOptions);
            assert.equal(
                args.includes("--max-semi-space-size=8"),
                nodeOptions === "--enable-source-maps",
            );
            assert.equal(args.at(-1), "/app/ControlDaemon.js");
        }
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("control daemon launcher forwards the explicit no-sandbox option after the module path", async () => {
    const root = await createTestTempDirectory("shared-no-sandbox-launcher");
    try {
        let args: string[] = [];
        ControlDaemonLauncher.spawnDetached({
            daemonModulePath: "/app/ControlDaemon.js",
            noSandbox: true,
            startupLogPath: resolve(root, "control.startup.log"),
            spawnFunction(_command, launchArgs) {
                args = launchArgs;
                return Object.assign(new EventEmitter(), { unref() {} }) as never;
            },
        });
        assert.deepEqual(args.slice(-2), ["/app/ControlDaemon.js", "--no-sandbox"]);
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("control lifecycle start is idempotent and stop tolerates the shutdown socket race", async () => {
    let running = false;
    let spawnCount = 0;
    let shutdownCount = 0;
    const pidActions: string[] = [];
    const socketActions: string[] = [];

    const rpcClient: ControlLifecycleRpcClient = {
        async request(operation) {
            if (operation === "shutdown") {
                shutdownCount += 1;
                running = false;
                throw new Error("socket closed before shutdown reply");
            }
            if (!running) {
                throw new Error("control unavailable");
            }
            return { instanceCount: 3 };
        },
    };
    const pidFile: ControlPidFilePort = {
        path: "/tmp/control.pid",
        async read() {
            return running ? 4321 : undefined;
        },
        async remove() {
            pidActions.push("remove");
        },
        async write(pid) {
            pidActions.push(`write:${pid ?? "default"}`);
        },
    };
    const socketFile: ControlSocketFilePort = {
        path: "/tmp/control.sock",
        runtimeDir: "/tmp",
        async ensureRuntimeDir() {
            socketActions.push("ensure");
        },
        async remove() {
            socketActions.push("remove");
        },
    };

    const lifecycle = new ControlLifecycleManager({
        daemonModulePath: "/app/ControlDaemon.js",
        logger: {
            path: "/tmp/control.log",
            async error() {},
            async info() {},
            async readAll() {
                return "";
            },
        },
        pidFile,
        processIsRunning: (pid) => pid === 4321 && running,
        rpcClient,
        socketFile,
        spawnFunction() {
            spawnCount += 1;
            running = true;
            return Object.assign(new EventEmitter(), {
                pid: 4321,
                unref() {},
            }) as never;
        },
        waitTimeoutMs: 100,
    });

    assert.deepEqual(await lifecycle.start(), {
        instanceCount: 3,
        pid: 4321,
        ready: true,
        running: true,
    });
    assert.deepEqual(await lifecycle.start(), {
        instanceCount: 3,
        pid: 4321,
        ready: true,
        running: true,
    });
    assert.equal(spawnCount, 1);
    assert.deepEqual(pidActions, ["remove", "write:4321"]);
    assert.deepEqual(socketActions, ["remove", "ensure"]);

    assert.deepEqual(await lifecycle.stop(), {
        instanceCount: 0,
        pid: undefined,
        ready: false,
        running: false,
    });
    assert.equal(shutdownCount, 1);
    assert.deepEqual(pidActions, ["remove", "write:4321", "remove"]);
    assert.deepEqual(socketActions, ["remove", "ensure", "remove"]);
});

test("control lifecycle performs one final readiness probe at the wait deadline", async () => {
    const root = await createTestTempDirectory("shared-lifecycle-deadline");
    let statusCalls = 0;
    let childRunning = false;
    let recordedPid: number | undefined;
    try {
        const lifecycle = new ControlLifecycleManager({
            daemonModulePath: "/app/ControlDaemon.js",
            pidFile: {
                path: resolve(root, "control.pid"),
                async read() {
                    return recordedPid;
                },
                async remove() {
                    recordedPid = undefined;
                },
                async write(pid) {
                    recordedPid = pid;
                },
            },
            processIsRunning: (pid) => pid === 4321 && childRunning,
            rpcClient: {
                async request(operation) {
                    if (operation !== "status") throw new Error("unexpected operation");
                    statusCalls += 1;
                    if (statusCalls < 3) throw new Error("not ready yet");
                    return { instanceCount: 1, pid: 4321 };
                },
            },
            signalProcess() {
                childRunning = false;
            },
            socketFile: {
                path: resolve(root, "control.sock"),
                runtimeDir: root,
                async ensureRuntimeDir() {},
                async remove() {},
            },
            spawnFunction() {
                childRunning = true;
                return Object.assign(new EventEmitter(), {
                    pid: 4321,
                    unref() {},
                }) as never;
            },
            startupLogPath: resolve(root, "control.startup.log"),
            waitTimeoutMs: 1,
        });

        assert.deepEqual(await lifecycle.start(), {
            instanceCount: 1,
            pid: 4321,
            ready: true,
            running: true,
        });
        assert.equal(statusCalls, 3);
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("control lifecycle start waits for ready, not just a reachable transport", async () => {
    const root = await createTestTempDirectory("shared-lifecycle-ready");
    let ready = false;
    let statusCalls = 0;
    let recordedPid: number | undefined;
    try {
        const lifecycle = new ControlLifecycleManager({
            daemonModulePath: "/app/ControlDaemon.js",
            pidFile: {
                path: resolve(root, "control.pid"),
                async read() {
                    return recordedPid;
                },
                async remove() {
                    recordedPid = undefined;
                },
                async write(pid) {
                    recordedPid = pid;
                },
            },
            processIsRunning: (pid) => pid === 4321,
            rpcClient: {
                async request(operation) {
                    if (operation !== "status") throw new Error("unexpected operation");
                    statusCalls += 1;
                    return { instanceCount: 0, pid: 4321, ready };
                },
            },
            socketFile: {
                path: resolve(root, "control.sock"),
                runtimeDir: root,
                async ensureRuntimeDir() {},
                async remove() {},
            },
            spawnFunction() {
                return Object.assign(new EventEmitter(), {
                    pid: 4321,
                    unref() {},
                }) as never;
            },
            startupLogPath: resolve(root, "control.startup.log"),
            waitTimeoutMs: 5_000,
        });

        const starting = lifecycle.start();
        await waitForCondition(() => statusCalls >= 3);
        assert.equal(
            await Promise.race([
                starting.then(() => "resolved" as const),
                new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 0)),
            ]),
            "pending",
            "start returned before Control reported ready",
        );

        ready = true;
        const status = await starting;
        assert.equal(status.running, true);
        assert.equal(status.ready, true);
        assert.equal(statusCalls >= 3, true);
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("control lifecycle start failure includes only this startup attempt", async () => {
    const root = await createTestTempDirectory("shared-start-failure");
    const pidPath = resolve(root, "control.pid");
    const socketPath = resolve(root, "control.sock");
    const startupLogPath = resolve(root, "control.startup.log");
    await mkdir(dirname(pidPath), { recursive: true });

    try {
        const lifecycle = new ControlLifecycleManager({
            daemonModulePath: "/app/ControlDaemon.js",
            logger: {
                path: resolve(root, "control.log"),
                async error() {},
                async info() {},
                async readAll() {
                    return "stale historical diagnostic\n";
                },
            },
            pidFile: {
                path: pidPath,
                async read() {
                    return undefined;
                },
                async remove() {},
                async write() {},
            },
            rpcClient: {
                async request() {
                    throw new Error("offline");
                },
            },
            socketFile: {
                path: socketPath,
                runtimeDir: root,
                async ensureRuntimeDir() {},
                async remove() {},
            },
            processIsRunning: () => true,
            spawnFunction(_command, _args, options) {
                const stdio = options.stdio as [unknown, number, number];
                writeSync(stdio[1], "current attempt failed before ready\n");
                return Object.assign(new EventEmitter(), {
                    pid: 999_999_999,
                    unref() {},
                }) as never;
            },
            startupLogPath,
            waitTimeoutMs: 100,
        });

        await assert.rejects(lifecycle.start(), (error: unknown) => {
            assert.match(String(error), /control server did not become ready/u);
            assert.match(String(error), /control startup log/u);
            assert.match(String(error), /current attempt failed before ready/u);
            assert.doesNotMatch(String(error), /stale historical diagnostic/u);
            return true;
        });
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("systemd scope helper isolates Linux daemon pids via StartTransientUnit and falls back cleanly", () => {
    assert.equal(
        formatSystemdScopeUnitName("portable-devshell/control", 4242, "abcd1234"),
        "portable-devshell-control-4242-abcd1234.scope",
    );
    assert.equal(isSystemdScopeDisabled("0"), true);
    assert.equal(isSystemdScopeDisabled("false"), true);
    assert.equal(isSystemdScopeDisabled("OFF"), true);
    assert.equal(isSystemdScopeDisabled("1"), false);
    assert.equal(isSystemdScopeDisabled(undefined), false);

    // Non-Linux skips immediately.
    let spawnCount = 0;
    assert.equal(
        isolateProcessInSystemdScope(4242, {
            description: "Portable DevShell Control daemon",
            platform: "darwin",
            spawnSync() {
                spawnCount += 1;
                return { status: 0 };
            },
            unitPrefix: "portable-devshell-control",
        }),
        false,
    );
    assert.equal(spawnCount, 0);

    // Explicit opt-out skips immediately.
    assert.equal(
        isolateProcessInSystemdScope(4242, {
            description: "Portable DevShell Control daemon",
            env: {
                DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
                [SYSTEMD_SCOPE_ENV]: "0",
            },
            hasUserBus: () => true,
            platform: "linux",
            spawnSync() {
                spawnCount += 1;
                return { status: 0 };
            },
            systemdBooted: () => true,
            unitPrefix: "portable-devshell-control",
        }),
        false,
    );
    assert.equal(spawnCount, 0);

    // Missing systemd or user bus skips gracefully.
    assert.equal(
        isolateProcessInSystemdScope(4242, {
            description: "Portable DevShell Control daemon",
            hasUserBus: () => true,
            platform: "linux",
            spawnSync() {
                spawnCount += 1;
                return { status: 0 };
            },
            systemdBooted: () => false,
            unitPrefix: "portable-devshell-control",
        }),
        false,
    );
    assert.equal(
        isolateProcessInSystemdScope(4242, {
            description: "Portable DevShell Control daemon",
            hasUserBus: () => false,
            platform: "linux",
            spawnSync() {
                spawnCount += 1;
                return { status: 0 };
            },
            systemdBooted: () => true,
            unitPrefix: "portable-devshell-control",
        }),
        false,
    );
    assert.equal(spawnCount, 0);

    // busctl failure returns false without throwing.
    assert.equal(
        isolateProcessInSystemdScope(4242, {
            description: "Portable DevShell Control daemon",
            hasUserBus: () => true,
            platform: "linux",
            spawnSync() {
                return { error: new Error("ENOENT"), status: null };
            },
            systemdBooted: () => true,
            unitPrefix: "portable-devshell-control",
        }),
        false,
    );

    // Happy path issues StartTransientUnit and polls /proc/<pid>/cgroup until settled.
    let recordedCommand = "";
    let recordedArgs: readonly string[] = [];
    let cgroupReads = 0;
    let sleptMs = 0;
    const isolated = isolateProcessInSystemdScope(4242, {
        description: "Portable DevShell Control daemon",
        env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
        hasUserBus: () => true,
        platform: "linux",
        readCgroup() {
            cgroupReads += 1;
            return cgroupReads < 2
                ? "0::/user.slice/user-1000.slice/user@1000.service/app.slice/caller.scope\n"
                : "0::/user.slice/user-1000.slice/user@1000.service/background.slice/portable-devshell-control-4242-feedbeef.scope\n";
        },
        sleepMs(ms) {
            sleptMs += ms;
        },
        spawnSync(command, args) {
            recordedCommand = command;
            recordedArgs = args;
            return { status: 0 };
        },
        systemdBooted: () => true,
        unitPrefix: "portable-devshell-control",
        unitSuffix: "feedbeef",
    });

    assert.equal(isolated, true);
    assert.equal(recordedCommand, "busctl");
    assert.deepEqual(recordedArgs, [
        "--user",
        "call",
        "org.freedesktop.systemd1",
        "/org/freedesktop/systemd1",
        "org.freedesktop.systemd1.Manager",
        "StartTransientUnit",
        "ssa(sv)a(sa(sv))",
        "portable-devshell-control-4242-feedbeef.scope",
        "fail",
        "4",
        "Description",
        "s",
        "Portable DevShell Control daemon",
        "PIDs",
        "au",
        "1",
        "4242",
        "CollectMode",
        "s",
        "inactive-or-failed",
        "Slice",
        "s",
        "background.slice",
        "0",
    ]);
    assert.equal(cgroupReads, 2);
    assert.equal(sleptMs > 0, true);
});

test("control daemon launcher passes the spawned pid to its scope isolator hook", async () => {
    const root = await createTestTempDirectory("shared-launcher-isolate");
    try {
        const isolatedPids: number[] = [];
        ControlDaemonLauncher.spawnDetached({
            daemonModulePath: "/app/ControlDaemon.js",
            isolateProcess(pid) {
                isolatedPids.push(pid);
            },
            spawnFunction() {
                return Object.assign(new EventEmitter(), {
                    pid: 5150,
                    unref() {},
                }) as never;
            },
            startupLogPath: resolve(root, "control.startup.log"),
        });
        assert.deepEqual(isolatedPids, [5150]);
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

async function waitForCondition(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("Timed out waiting for condition.");
}

test("systemd scope helper reports failure when migration is not confirmed", () => {
    for (const cgroup of [
        undefined,
        "0::/user.slice/caller.scope\n",
        "0::/user.slice/portable-devshell-control-4242-feedbeef.scope-other\n",
    ]) {
        let now = 0;
        assert.equal(
            isolateProcessInSystemdScope(4242, {
                description: "Portable DevShell Control daemon",
                env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
                hasUserBus: () => true,
                platform: "linux",
                systemdBooted: () => true,
                unitPrefix: "portable-devshell-control",
                unitSuffix: "feedbeef",
                spawnSync: () => ({ status: 0 }),
                readCgroup: () => cgroup,
                now: () => now,
                sleepMs: (ms) => {
                    now += ms;
                },
                settleTimeoutMs: 20,
            }),
            false,
        );
    }
});
