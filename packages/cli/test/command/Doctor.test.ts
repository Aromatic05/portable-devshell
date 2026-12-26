import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
    createRemoteError,
    type ConfigView,
    type DoctorReport,
    type ExtensionRuntimeRecord,
    type OperationalOverview,
    type SandboxProbeReport,
} from "@portable-devshell/shared";

import { CliMain, cliExitCodes } from "../../src/index.js";
import { checkNodeVersion, checkOrphanWorkerTmpDirs } from "../../src/command/doctor/ChecksHost.js";
import {
    evaluateHostSandboxProbe,
    runSandboxChecks,
} from "../../src/command/doctor/ChecksSandbox.js";
import { parseDoctorCommand } from "../../src/command/doctor/Parse.js";
import type { CliClients } from "../../src/transport/Client.js";

function createOutputBuffer() {
    let text = "";
    return {
        get text() {
            return text;
        },
        write(chunk: string) {
            text += chunk;
        },
    };
}

function createOfflineClients(): CliClients {
    const notRunning = () =>
        Promise.reject(
            createRemoteError({
                code: "control.notRunning",
                message: "Control is not running",
                retryable: false,
            }),
        );
    return {
        approval: () => {
            throw new Error("unused");
        },
        cli: { commands: notRunning, invoke: notRunning } as unknown as CliClients["cli"],
        config: { get: notRunning } as unknown as CliClients["config"],
        context: {} as CliClients["context"],
        contextMessage: {} as CliClients["contextMessage"],
        debug: {} as CliClients["debug"],
        extension: { list: notRunning } as unknown as CliClients["extension"],
        instance: {} as CliClients["instance"],
        mcp: { status: notRunning } as unknown as CliClients["mcp"],
        overview: { get: notRunning } as unknown as CliClients["overview"],
        reverse: {} as CliClients["reverse"],
        runtime: () => {
            throw new Error("unused");
        },
        server: {
            hello: notRunning,
            ping: notRunning,
            status: notRunning,
        } as unknown as CliClients["server"],
        tool: () => {
            throw new Error("unused");
        },
        close() {},
        reconnect: async () => {},
    };
}

test("parseDoctorCommand parses flags, section lists, and rejects unknown sections", () => {
    assert.deepEqual(parseDoctorCommand([]), {
        fix: false,
        kind: "doctor",
        quick: false,
        strict: false,
    });
    assert.deepEqual(
        parseDoctorCommand([
            "--quick",
            "--fix",
            "--strict",
            "--instance",
            "local-pc",
            "--section=host,config,sandbox",
        ]),
        {
            fix: true,
            instance: "local-pc",
            kind: "doctor",
            quick: true,
            sections: ["host", "config", "sandbox"],
            strict: true,
        },
    );
    assert.throws(
        () => parseDoctorCommand(["--section", "nonexistent"]),
        /Unknown doctor section/u,
    );
    assert.throws(() => parseDoctorCommand(["--unknown-flag"]), /Unexpected doctor option/u);
});

test("checkNodeVersion enforces >= 24.12.0", () => {
    assert.equal(checkNodeVersion("24.12.0").severity, "pass");
    assert.equal(checkNodeVersion("25.1.0").severity, "pass");
    assert.equal(checkNodeVersion("24.11.9").severity, "fail");
    assert.equal(checkNodeVersion("22.14.0").severity, "fail");
});

test("checkOrphanWorkerTmpDirs detects orphans and --fix removes only dirs without sockets", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-doctor-tmp-"));
    try {
        const orphanDir = join(root, "devshell-worker-0123456789abcdef");
        const activeDir = join(root, "devshell-worker-fedcba9876543210");
        const unrelatedDir = join(root, "other-dir");
        await mkdir(join(orphanDir, "model-cli"), { recursive: true });
        await mkdir(activeDir, { recursive: true });
        await mkdir(unrelatedDir, { recursive: true });
        await writeFile(join(activeDir, "worker.sock"), "");

        // Freshly created dirs (< 60s) should be ignored to avoid racing a starting worker.
        const tooFresh = await checkOrphanWorkerTmpDirs(root, false, 60_000);
        assert.equal(tooFresh.severity, "pass");
        assert.equal(tooFresh.detail?.orphanCount, 0);

        const dry = await checkOrphanWorkerTmpDirs(root, false, 0);
        assert.equal(dry.severity, "warn");
        assert.equal(dry.fixable, true);
        assert.equal(dry.detail?.orphanCount, 1);

        const fixed = await checkOrphanWorkerTmpDirs(root, true, 0);
        assert.equal(fixed.severity, "pass");
        assert.equal(fixed.fixed, true);
        assert.equal(fixed.detail?.removed, 1);

        await assert.rejects(() => stat(orphanDir));
        assert.equal((await stat(activeDir)).isDirectory(), true);
        assert.equal((await stat(unrelatedDir)).isDirectory(), true);
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("checkOrphanWorkerTmpDirs scans past buffered entries without deleting active workers", async () => {
    const root = await mkdtemp(join(tmpdir(), "devshell-doctor-many-"));
    try {
        const active = join(root, "devshell-worker-0000111122223333");
        const orphan = join(root, "devshell-worker-1111222233334444");
        await mkdir(active);
        await mkdir(orphan);
        for (let index = 0; index < 180; index += 1) {
            await writeFile(join(root, `unrelated-${index}`), "");
            await writeFile(join(active, `log-${index}`), "");
        }
        await writeFile(join(active, "worker.sock"), "");

        const fixed = await checkOrphanWorkerTmpDirs(root, true, 0);
        assert.deepEqual(fixed.detail, { orphanCount: 1, removed: 1, tmpRoot: root });
        assert.equal((await stat(join(active, "worker.sock"))).isFile(), true);
        assert.equal((await stat(join(root, "unrelated-179"))).isFile(), true);
        assert.equal(
            (await checkOrphanWorkerTmpDirs(join(root, "missing"), true, 0)).severity,
            "skip",
        );
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("evaluateHostSandboxProbe and runSandboxChecks report OS capabilities and detect incompatible instance configs", () => {
    const linuxProbe: SandboxProbeReport = {
        arch: "x86_64",
        bubblewrap: { available: true, executable: "/usr/bin/bwrap" },
        kernelRelease: "6.12.0",
        landlock: {
            abiVersion: 5,
            networkScope: "tcp-only",
            networkTcpSupported: true,
            supported: true,
        },
        os: "linux",
        recommendedDriver: "landlock",
        seatbelt: { supported: false },
    };
    const hostCheck = evaluateHostSandboxProbe(linuxProbe);
    assert.equal(hostCheck.severity, "pass");
    assert.match(hostCheck.summary, /Landlock ABI v5/u);
    assert.match(hostCheck.summary, /TCP-only/u);

    const winProbe: SandboxProbeReport = {
        arch: "x86_64",
        bubblewrap: { available: false },
        landlock: { networkTcpSupported: false, supported: false },
        os: "windows",
        seatbelt: { supported: false },
    };
    const winCheck = evaluateHostSandboxProbe(winProbe);
    assert.equal(winCheck.severity, "warn");
    assert.match(winCheck.hint ?? "", /WSL2/u);

    const fakeConfig = {
        instances: [
            {
                execution: {
                    environment: [],
                    sandbox: { content: {}, name: "seatbelt", phase: "process" },
                },
                name: "local-pc",
                provider: "local",
            },
        ],
    } as unknown as ConfigView;
    const checks = runSandboxChecks({
        config: fakeConfig,
        probeOverride: linuxProbe,
    });
    const instCheck = checks.find((c) => c.id === "sandbox.instance.local-pc");
    assert.equal(instCheck?.severity, "fail");
});

test("devshell doctor works offline when Control is stopped and flags broken config.toml", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "devshell-doctor-home-"));
    try {
        // 1. Fresh home with no config.toml -> warns, does not crash when Control is offline
        const stdout1 = createOutputBuffer();
        const stderr1 = createOutputBuffer();
        const cli1 = new CliMain({
            createCliClients: createOfflineClients,
            homeDirectory: tempHome,
            stdin: Readable.from([]),
            stderr: stderr1,
            stdout: stdout1,
            xdgRuntimeDir: tempHome,
        });
        const code1 = await cli1.run([
            "--output",
            "json",
            "doctor",
            "--section",
            "config,control,network",
        ]);
        assert.equal(code1, cliExitCodes.success);
        assert.equal(stderr1.text, "");
        const report1 = JSON.parse(stdout1.text) as DoctorReport;
        assert.equal(report1.controlOnline, false);
        assert.equal(
            report1.checks.find((c) => c.id === "config.disk_validation")?.severity,
            "warn",
        );
        assert.equal(report1.checks.find((c) => c.id === "control.daemon")?.severity, "warn");
        assert.equal(
            report1.checks.find((c) => c.id === "network.control_offline")?.severity,
            "skip",
        );

        // 2. Broken config.toml -> fails with exit code 1
        await mkdir(join(tempHome, ".devshell", "control"), {
            recursive: true,
        });
        await writeFile(
            join(tempHome, ".devshell", "control", "config.toml"),
            "version = 999\nnot valid = [\n",
            "utf8",
        );
        const stdout2 = createOutputBuffer();
        const stderr2 = createOutputBuffer();
        const cli2 = new CliMain({
            createCliClients: createOfflineClients,
            homeDirectory: tempHome,
            stdin: Readable.from([]),
            stderr: stderr2,
            stdout: stdout2,
            xdgRuntimeDir: tempHome,
        });
        const code2 = await cli2.run(["--output", "json", "doctor", "--section", "config"]);
        assert.equal(code2, cliExitCodes.failure);
        assert.equal(stderr2.text, "");
        const report2 = JSON.parse(stdout2.text) as DoctorReport;
        assert.equal(
            report2.checks.find((c) => c.id === "config.disk_validation")?.severity,
            "fail",
        );

        // 3. Valid global config.toml + broken instances/bad-inst.toml -> fails cleanly
        await writeFile(
            join(tempHome, ".devshell", "control", "config.toml"),
            "version = 2\n",
            "utf8",
        );
        await mkdir(join(tempHome, ".devshell", "control", "instances"), {
            recursive: true,
        });
        await writeFile(
            join(tempHome, ".devshell", "control", "instances", "bad-inst.toml"),
            'version = 4\nname = "bad-inst"\nprovider = "local"\n[execution.sandbox]\nname = "landlock"\n[execution.sandbox.content]\nunknownField = true\n',
            "utf8",
        );
        const stdout3 = createOutputBuffer();
        const stderr3 = createOutputBuffer();
        const cli3 = new CliMain({
            createCliClients: createOfflineClients,
            homeDirectory: tempHome,
            stdin: Readable.from([]),
            stderr: stderr3,
            stdout: stdout3,
            xdgRuntimeDir: tempHome,
        });
        const code3 = await cli3.run(["--output", "json", "doctor", "--section", "config"]);
        assert.equal(code3, cliExitCodes.failure);
        assert.equal(stderr3.text, "");
        const report3 = JSON.parse(stdout3.text) as DoctorReport;
        const cfgCheck3 = report3.checks.find((c) => c.id === "config.disk_validation");
        assert.equal(cfgCheck3?.severity, "fail");
        assert.match(cfgCheck3?.summary ?? "", /bad-inst\.toml/u);
    } finally {
        await rm(tempHome, { force: true, recursive: true });
    }
});

test("devshell doctor --strict turns warning-only reports into exit code 1", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "devshell-doctor-strict-"));
    try {
        const stdoutNormal = createOutputBuffer();
        const cliNormal = new CliMain({
            createCliClients: createOfflineClients,
            homeDirectory: tempHome,
            stdin: Readable.from([]),
            stderr: createOutputBuffer(),
            stdout: stdoutNormal,
            xdgRuntimeDir: tempHome,
        });
        const normalCode = await cliNormal.run([
            "--output",
            "json",
            "doctor",
            "--section",
            "config",
        ]);
        assert.equal(normalCode, cliExitCodes.success);
        const reportNormal = JSON.parse(stdoutNormal.text) as DoctorReport;
        assert.equal(reportNormal.summary.fail, 0);
        assert.equal(reportNormal.summary.warn, 1);

        const stdoutStrict = createOutputBuffer();
        const cliStrict = new CliMain({
            createCliClients: createOfflineClients,
            homeDirectory: tempHome,
            stdin: Readable.from([]),
            stderr: createOutputBuffer(),
            stdout: stdoutStrict,
            xdgRuntimeDir: tempHome,
        });
        const strictCode = await cliStrict.run([
            "--output",
            "json",
            "doctor",
            "--section",
            "config",
            "--strict",
        ]);
        assert.equal(strictCode, cliExitCodes.failure);
    } finally {
        await rm(tempHome, { force: true, recursive: true });
    }
});

test("devshell doctor aggregates live Control overview, extensions, and enforces --strict on warnings", async () => {
    const overview: OperationalOverview = {
        activity: [],
        alerts: [],
        controller: { pid: 4242, uptimeSeconds: 120 },
        counts: {
            failedCalls24h: 0,
            instancesAttention: 0,
            instancesCritical: 0,
            instancesReady: 1,
            instancesTotal: 1,
            pendingApprovals: 0,
        },
        generatedAt: "2026-12-07T00:00:00.000Z",
        health: "healthy",
        instances: [
            {
                mcpEnabled: true,
                name: "reverse-mac" as OperationalOverview["instances"][number]["name"],
                pendingApprovals: 0,
                provider: "reverse",
                snapshot: {
                    connectionState: "connected",
                    daemonState: "running",
                    ready: true,
                    reverse: {
                        directEndpoint: "https://192.168.1.10:17890",
                        enrollmentState: "enrolled",
                        linkMode: "direct",
                    },
                } as unknown as OperationalOverview["instances"][number]["snapshot"],
            },
        ],
    };
    const config = {
        instances: [
            {
                enabled: true,
                execution: { environment: [] },
                name: "reverse-mac",
                provider: "reverse",
            },
        ],
        mcp: {
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 17890,
            oauth2: { approval: "token" },
            publicBaseUrl: "http://public.example.com",
        },
        network: { mode: "unified" },
    } as unknown as ConfigView;
    const extensions: ExtensionRuntimeRecord[] = [
        { enabled: true, id: "secret", retired: [], state: "active" },
        {
            enabled: true,
            failure: { message: "missing dependency browser" },
            id: "web",
            retired: [],
            state: "failed",
        },
    ];

    const clients: CliClients = {
        ...createOfflineClients(),
        config: { get: async () => config } as unknown as CliClients["config"],
        extension: {
            list: async () => extensions,
        } as unknown as CliClients["extension"],
        mcp: {
            status: async () => ({ oauthReady: true, running: true }),
        } as unknown as CliClients["mcp"],
        overview: {
            get: async () => overview,
        } as unknown as CliClients["overview"],
        server: {
            hello: async () => ({
                controlVersion: "1.2.0",
                protocolVersion: "2.0.0",
                serverId: "test",
            }),
        } as unknown as CliClients["server"],
    };

    const stdout = createOutputBuffer();
    const cli = new CliMain({
        createCliClients: () => clients,
        stdin: Readable.from([]),
        stderr: createOutputBuffer(),
        stdout,
    });
    const code = await cli.run([
        "--output",
        "json",
        "doctor",
        "--section",
        "control,network,instances,extensions",
    ]);
    assert.equal(code, cliExitCodes.failure);
    const report = JSON.parse(stdout.text) as DoctorReport;
    assert.equal(report.controlOnline, true);
    assert.equal(report.checks.find((c) => c.id === "instances.reverse-mac")?.severity, "pass");
    assert.match(
        report.checks.find((c) => c.id === "instances.reverse-mac")?.summary ?? "",
        /link=direct/u,
    );
    assert.equal(report.checks.find((c) => c.id === "network.public_tls")?.severity, "warn");
    assert.equal(report.checks.find((c) => c.id === "extensions.failed.web")?.severity, "fail");
});

test("devshell doctor flags runtimeStale, cleanup debts (with --fix retry), --quick truncation, and offline stale Control socket", async () => {
    const makeOverview = (count: number): OperationalOverview => ({
        activity: [],
        alerts: [],
        controller: { pid: 100, uptimeSeconds: 60 },
        counts: {
            failedCalls24h: 0,
            instancesAttention: 0,
            instancesCritical: 0,
            instancesReady: count,
            instancesTotal: count,
            pendingApprovals: 0,
        },
        generatedAt: "2026-12-25T00:00:00.000Z",
        health: "healthy",
        instances: Array.from({ length: count }, (_, idx) => ({
            mcpEnabled: true,
            name: `inst-${idx + 1}` as OperationalOverview["instances"][number]["name"],
            pendingApprovals: 0,
            provider: "local",
            snapshot: {
                connectionState: "connected",
                daemonState: "running",
                ready: true,
            } as unknown as OperationalOverview["instances"][number]["snapshot"],
        })),
    });

    let debts: Array<Record<string, string>> = [{ instance: "inst-1", state: "pending" }];
    const retried: string[] = [];
    const clients: CliClients = {
        ...createOfflineClients(),
        config: {
            get: async () => ({
                instances: Array.from({ length: 4 }, (_, i) => ({
                    enabled: true,
                    name: `inst-${i + 1}`,
                    provider: "local",
                })),
                mcp: {
                    enabled: false,
                    listenHost: "127.0.0.1",
                    listenPort: 17890,
                    oauth2: { approval: "token" },
                },
            }),
        } as unknown as CliClients["config"],
        instance: {
            listCleanupDebts: async () => debts,
            retryCleanupDebt: async (name: string) => {
                retried.push(name);
                debts = debts.filter((d) => d.instance !== name);
                return debts;
            },
        } as unknown as CliClients["instance"],
        overview: { get: async () => makeOverview(4) } as unknown as CliClients["overview"],
        server: {
            hello: async () => ({ protocolVersion: "2.0.0" }),
            status: async () => ({ instanceCount: 4, ok: true, runtimeStale: true }),
        } as unknown as CliClients["server"],
    };

    const stdoutDry = createOutputBuffer();
    const cliDry = new CliMain({
        createCliClients: () => clients,
        stdin: Readable.from([]),
        stderr: createOutputBuffer(),
        stdout: stdoutDry,
    });
    assert.equal(
        await cliDry.run([
            "--output",
            "json",
            "doctor",
            "--quick",
            "--section",
            "control,instances",
        ]),
        cliExitCodes.success,
    );
    const reportDry = JSON.parse(stdoutDry.text) as DoctorReport;
    assert.equal(reportDry.checks.find((c) => c.id === "control.runtime_stale")?.severity, "warn");
    assert.equal(
        reportDry.checks.find((c) => c.id === "instances.cleanup_debts")?.severity,
        "warn",
    );
    const truncated = reportDry.checks.find((c) => c.id === "instances.quick_truncated");
    assert.equal(truncated?.severity, "skip");
    assert.match(truncated?.summary ?? "", /3 of 4 instances \(1 omitted\)/u);
    assert.deepEqual(retried, []);

    const stdoutFix = createOutputBuffer();
    const cliFix = new CliMain({
        createCliClients: () => clients,
        stdin: Readable.from([]),
        stderr: createOutputBuffer(),
        stdout: stdoutFix,
    });
    assert.equal(
        await cliFix.run(["--output", "json", "doctor", "--fix", "--section", "instances"]),
        cliExitCodes.success,
    );
    const reportFix = JSON.parse(stdoutFix.text) as DoctorReport;
    const fixedDebt = reportFix.checks.find((c) => c.id === "instances.cleanup_debts");
    assert.equal(fixedDebt?.severity, "pass");
    assert.equal(fixedDebt?.fixed, true);
    assert.deepEqual(retried, ["inst-1"]);

    // Partial retryCleanupDebt failure re-queries listCleanupDebts and surfaces retryErrors
    const partialDebts: Array<Record<string, string>> = [
        { instance: "inst-1", state: "pending" },
        { instance: "inst-2", state: "pending" },
    ];
    let listQueries = 0;
    const partialClients: CliClients = {
        ...clients,
        instance: {
            listCleanupDebts: async () => {
                listQueries += 1;
                return listQueries === 1
                    ? partialDebts
                    : partialDebts.filter((d) => d.instance === "inst-2");
            },
            retryCleanupDebt: async (name: string) => {
                if (name === "inst-2") throw new Error("docker busy");
                return partialDebts.filter((d) => d.instance === "inst-2");
            },
        } as unknown as CliClients["instance"],
    };
    const stdoutPartialFix = createOutputBuffer();
    const cliPartialFix = new CliMain({
        createCliClients: () => partialClients,
        stdin: Readable.from([]),
        stderr: createOutputBuffer(),
        stdout: stdoutPartialFix,
    });
    assert.equal(
        await cliPartialFix.run(["--output", "json", "doctor", "--fix", "--section", "instances"]),
        cliExitCodes.success,
    );
    const partialReport = JSON.parse(stdoutPartialFix.text) as DoctorReport;
    const partialCheck = partialReport.checks.find((c) => c.id === "instances.cleanup_debts");
    assert.equal(partialCheck?.severity, "warn");
    assert.ok(listQueries >= 2);
    assert.deepEqual(partialCheck?.detail?.retryErrors, [
        { instance: "inst-2", message: "docker busy" },
    ]);

    if (process.platform !== "win32") {
        const { spawnSync } = await import("node:child_process");
        const { createServer } = await import("node:net");
        const { ControlPathRuntime } = await import("@portable-devshell/shared");
        const runtimeDir = await mkdtemp(join(tmpdir(), "devshell-doctor-sock-"));
        const socketPath = new ControlPathRuntime(runtimeDir).socketFile;
        const socketDir = dirname(socketPath);
        try {
            await mkdir(socketDir, { recursive: true });

            // Live listening socket must NEVER be flagged or deleted even when controlOnline === false
            const liveServer = createServer();
            await new Promise<void>((resolve, reject) => {
                liveServer.once("error", reject);
                liveServer.listen(socketPath, () => resolve());
            });
            try {
                const outLive = createOutputBuffer();
                const cliLiveFix = new CliMain({
                    createCliClients: createOfflineClients,
                    stdin: Readable.from([]),
                    stderr: createOutputBuffer(),
                    stdout: outLive,
                    xdgRuntimeDir: runtimeDir,
                });
                assert.equal(
                    await cliLiveFix.run([
                        "--output",
                        "json",
                        "doctor",
                        "--fix",
                        "--section",
                        "control",
                    ]),
                    cliExitCodes.success,
                );
                const liveReport = JSON.parse(outLive.text) as DoctorReport;
                assert.equal(
                    liveReport.checks.find((c) => c.id === "control.stale_socket"),
                    undefined,
                );
                assert.equal((await stat(socketPath)).isSocket(), true);
            } finally {
                await new Promise<void>((resolve) => liveServer.close(() => resolve()));
            }

            const created = spawnSync(
                process.execPath,
                [
                    "-e",
                    `const net=require("node:net");const s=net.createServer();s.listen(${JSON.stringify(socketPath)},()=>process.exit(0));`,
                ],
                { encoding: "utf8", timeout: 5000 },
            );
            assert.equal(created.status, 0, created.stderr);

            const outWarn = createOutputBuffer();
            const cliOffline = new CliMain({
                createCliClients: createOfflineClients,
                stdin: Readable.from([]),
                stderr: createOutputBuffer(),
                stdout: outWarn,
                xdgRuntimeDir: runtimeDir,
            });
            assert.equal(
                await cliOffline.run(["--output", "json", "doctor", "--section", "control"]),
                cliExitCodes.success,
            );
            const offlineReport = JSON.parse(outWarn.text) as DoctorReport;
            assert.equal(
                offlineReport.checks.find((c) => c.id === "control.stale_socket")?.severity,
                "warn",
            );

            const outFixed = createOutputBuffer();
            const cliOfflineFix = new CliMain({
                createCliClients: createOfflineClients,
                stdin: Readable.from([]),
                stderr: createOutputBuffer(),
                stdout: outFixed,
                xdgRuntimeDir: runtimeDir,
            });
            assert.equal(
                await cliOfflineFix.run([
                    "--output",
                    "json",
                    "doctor",
                    "--fix",
                    "--section",
                    "control",
                ]),
                cliExitCodes.success,
            );
            const fixedReport = JSON.parse(outFixed.text) as DoctorReport;
            const staleFixed = fixedReport.checks.find((c) => c.id === "control.stale_socket");
            assert.equal(staleFixed?.severity, "pass");
            assert.equal(staleFixed?.fixed, true);
        } finally {
            await rm(socketDir, { force: true, recursive: true });
            await rm(runtimeDir, { force: true, recursive: true });
        }
    }
});
