import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    execFile,
    spawn,
    spawnSync,
    type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { once } from "node:events";
import { createReadStream, readFileSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import {
    CONTROL_PROTOCOL_RANGE,
    ControlPathHome,
    Endpoint,
    LocalChannel,
    Rpc,
    Stream,
    asInstanceName,
    type ControlStreamMessage,
    type JsonValue,
    type MessageStream,
} from "@portable-devshell/shared";

import { Control } from "../../../src/Control.ts";
import { ControlFactory } from "../../../src/Factory.ts";
import type { InstanceRegistry } from "../../../src/instance/Registry.ts";
import { ReverseCredentialStore } from "../../../src/instance/reverse/credential/Store.ts";
import { ObjectRegistry } from "../../../src/object/Public.ts";
import {
    encodeGlobalConfig,
    encodeInstanceConfig,
} from "../../unit/control/config/persistence/Support.ts";
import { cleanupInOrder } from "../../../../../test/TestCleanup.ts";
import {
    startLoopbackHttpProxy,
    type LoopbackHttpProxy,
} from "../../../../../test/TestHttpSupport.ts";
import {
    installUniqueWindowsTestIdentity,
    readRelativeMarkerCommand,
    realWorkerTestOptions,
    resolveTestWorkerBinary,
    terminalExpectedSize,
    terminalInputGatedPrintCommand,
    terminalPrintCommand,
    terminalSizeProbeCommand,
} from "../../../../../test/TestPlatformSupport.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

const workerBinary = resolveTestWorkerBinary();
const execFileAsync = promisify(execFile);

class CapturingRuntimeFactory extends ControlFactory {
    registry?: InstanceRegistry;
    override async create(options: Parameters<ControlFactory["create"]>[0]) {
        this.registry = options.instances.registry;
        return await super.create(options);
    }
}

function makeWorkerEnv(home: string, runtime: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        PORTABLE_DEVSHELL_HOME: join(home, ".devshell"),
        USERPROFILE: home,
        XDG_RUNTIME_DIR: runtime,
    };
    delete env.DEVSHELL_WORKER_INTERNAL_INSTANCE;
    delete env.DEVSHELL_WORKER_INTERNAL_SECURITY_MODE;
    delete env.DEVSHELL_WORKER_INTERNAL_WORKSPACE;
    return env;
}

async function seedControlConfig(home: string, instanceName: string, publicBaseUrl: string) {
    const paths = new ControlPathHome(home);
    await mkdir(paths.controlHomeDir, { recursive: true });
    await mkdir(paths.instancesDir, { recursive: true });
    await writeFile(
        paths.configFile,
        encodeGlobalConfig({
            control: { logLevel: "info" },
            mcp: { enabled: true, listenHost: "127.0.0.1", listenPort: 0, publicBaseUrl },
        }),
        "utf8",
    );
    await writeFile(
        paths.instanceConfigFile(instanceName),
        encodeInstanceConfig({
            enabled: true,
            logs: { eventBufferSize: 50 },
            mcp: { enabled: true },
            name: instanceName,
            provider: "reverse",
        }),
        "utf8",
    );
    return paths;
}

async function preEnrollWorker(
    t: TestContext,
    controlHome: string,
    workerHomeRoot: string,
    instanceName: string,
    controllerUrl: string,
    proxyUrl?: string,
) {
    const objectRegistry = new ObjectRegistry(
        join(new ControlPathHome(controlHome).controlHomeDir, "control.sqlite3"),
    );
    t.after(() => objectRegistry.dispose());
    const store = new ReverseCredentialStore(objectRegistry);
    const code = await store.createDeviceCode(instanceName);
    const credential = await store.consumeDeviceCode(code.deviceCode);
    objectRegistry.dispose();
    const workerHome = join(workerHomeRoot, ".devshell", instanceName);
    for (const dir of ["state", "logs", "artifacts"])
        await mkdir(join(workerHome, dir), { recursive: true });
    await writeFile(
        join(workerHome, "config.toml"),
        [
            "version = 1",
            `instance = ${JSON.stringify(instanceName)}`,
            `createdAt = ${Math.floor(Date.now() / 1000)}`,
            "",
            "[reverse]",
            `controllerUrl = ${JSON.stringify(controllerUrl)}`,
            `deviceToken = ${JSON.stringify(credential.deviceToken)}`,
            "generation = 0",
            ...(proxyUrl ? [`proxyUrl = ${JSON.stringify(proxyUrl)}`] : []),
            "",
        ].join("\n"),
        { encoding: "utf8", mode: 0o600 },
    );
    return workerHome;
}

async function readServiceStream(stream: MessageStream): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for (;;) {
        const chunk = await stream.read();
        if (chunk === undefined) return Buffer.concat(chunks);
        chunks.push(Buffer.from(chunk));
    }
}

test(
    "worker enrollment reports pending instead of success when Reverse transport is unavailable",
    realWorkerTestOptions(workerBinary),
    async (t) => {
        const home = await createTestTempDirectory("reverse-enroll-pending");
        const runtime = await createTestTempDirectory("reverse-enroll-runtime");
        const environment = makeWorkerEnv(home, runtime);
        const gateway = createHttpServer((req, res) => {
            if (req.method === "POST" && req.url === "/reverse/v1/enroll") {
                req.resume();
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                    JSON.stringify({
                        controllerUrl: `http://127.0.0.1:${(gateway.address() as { port: number }).port}`,
                        deviceToken: "test-device-token",
                        instance: "reverse-pending",
                    }),
                );
                return;
            }
            res.writeHead(503);
            res.end("reverse transport unavailable");
        });
        gateway.listen(0, "127.0.0.1");
        await once(gateway, "listening");
        t.after(async () => {
            runWorkerCommand(["stop", "--instance", "reverse-pending"], environment, home, true);
            await new Promise<void>((r) => gateway.close(() => r()));
            await Promise.all([
                rm(home, { force: true, recursive: true }),
                rm(runtime, { force: true, recursive: true }),
            ]);
        });
        const controller = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
        const enrolled = await execFileAsync(
            workerBinary!,
            ["enroll", "--controller", controller, "--device-code", "ABCDE-FGHIJ"],
            { cwd: home, encoding: "utf8", env: environment, windowsHide: true },
        );
        const result = JSON.parse(enrolled.stdout) as {
            ok: boolean;
            started: boolean;
            connected: boolean;
            retrying: boolean;
        };
        assert.deepEqual(
            [result.ok, result.started, result.connected, result.retrying],
            [false, true, false, true],
        );
        assert.match(enrolled.stderr, /Reverse is reconnecting/u);
        const status = JSON.parse(
            runWorkerCommand(["status", "--instance", "reverse-pending"], environment, home).stdout,
        ) as { running: boolean; reverse?: { state: string } };
        assert.deepEqual([status.running, status.reverse?.state], [true, "reconnecting"]);
    },
);

test(
    "real Rust reverse worker connects to the TS gateway and executes a tool call",
    realWorkerTestOptions(workerBinary),
    async (t) => {
        const homeDirectory = await createTestTempDirectory("reverse-real-home");
        const xdgRuntimeDir = await createTestTempDirectory("reverse-real-runtime");
        const workspace = await createTestTempDirectory("reverse-real-workspace");
        const workspaceMarkerName = "reverse-real-workspace-marker.txt";
        const workspaceMarker = "portable-devshell-reverse-workspace";
        const artifactSourceName = "reverse-artifact-source.bin";
        const artifactTargetName = "reverse-artifact-copy.bin";
        const artifactSource = Buffer.alloc(700 * 1024);
        for (let i = 0; i < artifactSource.length; i += 1) artifactSource[i] = i % 251;
        await writeFile(join(workspace, workspaceMarkerName), workspaceMarker, "utf8");
        await writeFile(join(workspace, artifactSourceName), artifactSource);
        const proxy = await startLoopbackHttpProxy();
        const routeProxy = await startLoopbackHttpProxy();
        const restoreWindowsIdentity = installUniqueWindowsTestIdentity("reverse-real-worker");
        const factory = new CapturingRuntimeFactory({ builtinExtensionSources: [] });
        const server = new Control({ homeDirectory, factory, xdgRuntimeDir });
        const workerRef: { value?: ChildProcessWithoutNullStreams } = {};
        let workerStdout = "";
        let workerStderr = "";
        const diag = () => `worker stdout:\n${workerStdout}\nworker stderr:\n${workerStderr}`;
        const environment = makeWorkerEnv(homeDirectory, xdgRuntimeDir);

        t.after(async () => {
            await cleanupInOrder(
                async () => {
                    const w = workerRef.value;
                    if (w && w.exitCode === null && w.signalCode === null) {
                        w.kill("SIGTERM");
                        await waitForExit(w);
                    }
                },
                () =>
                    runWorkerCommand(
                        ["stop", "--instance", "reverse-test"],
                        environment,
                        workspace,
                    ),
                () =>
                    runWorkerCommand(
                        ["retire", "--instance", "reverse-test"],
                        environment,
                        workspace,
                    ),
                () => server.stop(),
                () => routeProxy.close(),
                () => proxy.close(),
                restoreWindowsIdentity,
                () => rm(homeDirectory, { force: true, recursive: true }),
                () => rm(xdgRuntimeDir, { force: true, recursive: true }),
                () => rm(workspace, { force: true, recursive: true }),
            );
        });

        await seedControlConfig(homeDirectory, "reverse-test", proxy.origin);
        const workerHome = await preEnrollWorker(
            t,
            homeDirectory,
            homeDirectory,
            "reverse-test",
            proxy.origin,
            routeProxy.origin,
        );
        await server.start();
        await pointProxyAtControlMcp(proxy, server.socketPath);
        const worker = (workerRef.value = spawn(workerBinary!, [], {
            env: {
                ...environment,
                DEVSHELL_WORKER_INTERNAL_INSTANCE: "reverse-test",
                DEVSHELL_WORKER_INTERNAL_SECURITY_MODE: "disabled",
            },
            stdio: ["pipe", "pipe", "pipe"],
        }));
        worker.stdout.setEncoding("utf8");
        worker.stderr.setEncoding("utf8");
        worker.stdout.on("data", (c: string) => void (workerStdout += c));
        worker.stderr.on("data", (c: string) => void (workerStderr += c));

        const waitWssReady = (diagnostic: () => string) =>
            waitUntil(async () => {
                const snap = await request(
                    server.socketPath,
                    "process.snapshot",
                    asInstanceName("reverse-test"),
                );
                return snap.snapshot.ready === true && snap.snapshot.reverse?.transport === "wss";
            }, diagnostic);
        await waitWssReady(() => {
            let log = "(Worker log not created)";
            try {
                log = readFileSync(join(workerHome, "logs", "worker.log"), "utf8").slice(-3500);
            } catch {
                // ignore
            }
            return `${diag()}\nworker log:\n${log}`;
        });

        await assertReverseMarker(
            server.socketPath,
            "reverse-test",
            workspace,
            workspaceMarkerName,
            workspaceMarker,
        );

        const workerInstance = factory.registry?.get("reverse-test");
        assert.ok(workerInstance);
        const workerHost = `${workerInstance.config.name}-worker`;
        const httpBody = "reverse-http-over-devshell";
        const httpServer = createHttpServer((req, res) => {
            assert.equal(req.url, "/reverse-probe");
            res.writeHead(200, {
                Connection: "close",
                "Content-Length": Buffer.byteLength(httpBody),
                "Content-Type": "text/plain",
            });
            res.end(httpBody);
        });
        httpServer.listen(0, "127.0.0.1");
        await once(httpServer, "listening");
        t.after(() => httpServer.close());
        const httpAddress = httpServer.address();
        assert.ok(httpAddress !== null && typeof httpAddress !== "string");

        const networkProtocol = new Stream(
            await workerInstance.supervision.endpoint.connect(workerHost, "network"),
        );
        t.after(() => networkProtocol.close());
        const tcp = await networkProtocol.open("tcp", {
            host: "127.0.0.1",
            port: httpAddress.port,
        });
        await tcp.write(
            Buffer.from(
                "GET /reverse-probe HTTP/1.1\r\nHost: devshell\r\nConnection: close\r\n\r\n",
            ),
        );
        await tcp.finish();
        const httpResponse = (await readServiceStream(tcp)).toString("utf8");
        assert.match(httpResponse, /^HTTP\/1\.1 200 OK\r\n/u);
        assert.match(httpResponse, /\r\n\r\nreverse-http-over-devshell$/u);

        const processProtocol = new Stream(
            await workerInstance.supervision.endpoint.connect(workerHost, "process"),
        );
        t.after(() => processProtocol.close());
        const processStream = await processProtocol.open("exec", {
            executable: process.execPath,
            args: [
                "-e",
                "let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>process.stdout.write(process.cwd()+'\\n'+input));",
            ],
            cwd: workspace,
        });
        await processStream.write(Buffer.from("reverse-process-over-devshell"));
        await processStream.finish();
        assert.equal(
            (await readServiceStream(processStream)).toString("utf8"),
            `${workspace}\nreverse-process-over-devshell`,
        );

        const transfer = await request(server.socketPath, "object.invoke", "@control", {
            input: {
                instance: "reverse-test",
                sourcePath: `./${artifactSourceName}`,
                sourceWorkspace: workspace,
                targetInstance: "reverse-test",
                targetPath: `./${artifactTargetName}`,
                targetWorkspace: workspace,
            },
            method: "transfer",
            path: "/extensions/artifact",
        });
        const transferId = transfer.transfer.transferId as string;
        await waitUntil(async () => {
            const status = await request(server.socketPath, "object.invoke", "@control", {
                input: { transferId },
                method: "transferStatus",
                path: "/extensions/artifact",
            });
            if (status.status === "failed")
                throw new Error(
                    `reverse artifact transfer failed: ${JSON.stringify(status.failure)}`,
                );
            return status.status === "completed";
        }, diag);
        assert.deepEqual(await readFile(join(workspace, artifactTargetName)), artifactSource);

        const terminalClient = createClient(server.socketPath);
        t.after(() => terminalClient.close());
        await negotiateClient(terminalClient, "tui");
        const opened = await terminalClient.request<{
            generation: number;
            terminalId: string;
            version: number;
        }>(asInstanceName("reverse-test"), "terminal", "open", { cols: 80, rows: 24, workspace });
        const termId = { generation: opened.generation, terminalId: opened.terminalId };
        const attached = await terminalClient.open(
            asInstanceName("reverse-test"),
            "terminal",
            "attach",
            {
                fromSeq: 0,
                ...termId,
            },
        );
        let outputSeq = 0;
        let terminalVersion = opened.version;
        let terminalClientSeq = 1;
        const sendAndWait = async (
            stream: MessageStream,
            data: string,
            expectedOutput: string,
            requireAccepted = true,
        ) => {
            const clientSeq = terminalClientSeq++;
            await stream.send({
                name: "input",
                payload: { clientSeq, data, ...termId, version: terminalVersion },
            });
            let accepted = !requireAccepted;
            const res = await waitForTerminal(
                stream,
                (event, output) => {
                    outputSeq = Math.max(outputSeq, terminalOutputSeq(event));
                    if (
                        event.name === "inputAccepted" &&
                        (event.payload as { clientSeq?: number } | undefined)?.clientSeq ===
                            clientSeq
                    )
                        accepted = true;
                    return accepted && output.includes(expectedOutput);
                },
                diag,
                10_000,
            );
            outputSeq = Math.max(outputSeq, res.lastOutputSeq);
        };
        if (process.platform === "win32")
            await waitForTerminal(attached, (_e, out) => /PS [\s\S]*>/u.test(out), diag);
        await sendAndWait(attached, terminalPrintCommand("reverse-pty-ready"), "reverse-pty-ready");

        const resizeClientSeq = terminalClientSeq++;
        await attached.send({
            name: "resize",
            payload: {
                clientSeq: resizeClientSeq,
                cols: 100,
                rows: 40,
                ...termId,
                version: terminalVersion,
            },
        });
        const resized = await waitForTerminal(
            attached,
            (e) =>
                e.name === "resized" &&
                (e.payload as { clientSeq?: number } | undefined)?.clientSeq === resizeClientSeq,
            diag,
        );
        terminalVersion = (resized.event.payload as { version: number }).version;
        await sendAndWait(
            attached,
            terminalSizeProbeCommand(),
            terminalExpectedSize(40, 100),
            false,
        );
        await attached.close();

        const resumed = await terminalClient.open(
            asInstanceName("reverse-test"),
            "terminal",
            "attach",
            {
                fromSeq: outputSeq,
                ...termId,
            },
        );
        await sendAndWait(
            resumed,
            terminalPrintCommand("reverse-pty-resumed"),
            "reverse-pty-resumed",
            false,
        );
        const restartStartedMarker = "reverse-control-restart-started";
        await sendAndWait(
            resumed,
            terminalInputGatedPrintCommand(restartStartedMarker, "reverse-after-control-restart"),
            restartStartedMarker,
        );
        await resumed.close();
        terminalClient.close();

        // T1: disconnected Reverse + live daemon. `start` waits for Control Ready without restarting daemon.
        const beforeRestart = JSON.parse(
            runWorkerCommand(["status", "--instance", "reverse-test"], environment, workspace)
                .stdout,
        ) as { pid: number };
        await server.stop();
        const startAttempt = spawn(workerBinary!, ["start", "--instance", "reverse-test"], {
            cwd: workspace,
            env: environment,
        });
        t.after(() => {
            if (startAttempt.exitCode === null) startAttempt.kill("SIGTERM");
        });
        await new Promise((r) => setTimeout(r, 350));
        assert.equal(startAttempt.exitCode, null, "start returned before Control became available");
        await server.start();
        await pointProxyAtControlMcp(proxy, server.socketPath);
        await waitWssReady(diag);
        await waitUntil(
            async () => startAttempt.exitCode !== null,
            () => "start did not finish",
        );
        assert.equal(startAttempt.exitCode, 0);
        const afterRestart = JSON.parse(
            runWorkerCommand(["status", "--instance", "reverse-test"], environment, workspace)
                .stdout,
        ) as { pid: number };
        assert.equal(afterRestart.pid, beforeRestart.pid, "reconnect restarted the daemon");

        const restartedClient = createClient(server.socketPath);
        t.after(() => restartedClient.close());
        await negotiateClient(restartedClient, "tui");
        const recovered = await restartedClient.open(
            asInstanceName("reverse-test"),
            "terminal",
            "attach",
            {
                fromSeq: outputSeq,
                ...termId,
            },
        );
        await sendAndWait(recovered, "release\r", "reverse-after-control-restart");
        await recovered.close();

        const killed = await restartedClient.request<{ state: string }>(
            asInstanceName("reverse-test"),
            "terminal",
            "kill",
            { ...termId, version: terminalVersion },
        );
        assert.equal(killed.state, "killed");

        worker.kill("SIGTERM");
        await waitForExit(worker);
        await waitUntil(async () => {
            const snap = await request(
                server.socketPath,
                "process.snapshot",
                asInstanceName("reverse-test"),
            );
            return (
                snap.snapshot.ready === false && snap.snapshot.reverse?.availability === "offline"
            );
        }, diag);
    },
);

test(
    "T2 old Reverse Worker upgrades before the new version becomes Ready",
    {
        skip:
            !process.env.PORTABLE_DEVSHELL_TEST_UPGRADE_OLD_WORKER ||
            !process.env.PORTABLE_DEVSHELL_TEST_UPGRADE_NEW_WORKER,
    },
    async (t) => {
        const oldBinary = process.env.PORTABLE_DEVSHELL_TEST_UPGRADE_OLD_WORKER!;
        const newBinary = process.env.PORTABLE_DEVSHELL_TEST_UPGRADE_NEW_WORKER!;
        const home = await createTestTempDirectory("reverse-upgrade-home");
        const runtime = await createTestTempDirectory("reverse-upgrade-runtime");
        const proxy = await startLoopbackHttpProxy();
        const sha = createHash("sha256")
            .update(await readFile(newBinary))
            .digest("hex");
        const release = createHttpServer((req, res) => {
            if (req.url?.endsWith(".sha256")) res.end(`${sha}  devshell-worker-linux-x64\n`);
            else if (req.url?.endsWith("devshell-worker-linux-x64"))
                createReadStream(newBinary).pipe(res);
            else {
                res.writeHead(404);
                res.end();
            }
        });
        release.listen(0, "127.0.0.1");
        await once(release, "listening");
        const address = release.address();
        assert.ok(address !== null && typeof address !== "string");
        const envKeys = [
            "PORTABLE_DEVSHELL_WORKER_RELEASE_BASE_URL",
            "PORTABLE_DEVSHELL_WORKER_RELEASE_TAG",
            "PORTABLE_DEVSHELL_WORKER_CACHE_DIR",
        ] as const;
        const previous = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
        process.env.PORTABLE_DEVSHELL_WORKER_RELEASE_BASE_URL = `http://127.0.0.1:${address.port}`;
        process.env.PORTABLE_DEVSHELL_WORKER_RELEASE_TAG = "v1.0.0-rc.2";
        process.env.PORTABLE_DEVSHELL_WORKER_CACHE_DIR = join(home, "cache");
        const server = new Control({
            homeDirectory: home,
            factory: new ControlFactory({ builtinExtensionSources: [] }),
            xdgRuntimeDir: runtime,
        });
        const workerEnvironment = {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            XDG_RUNTIME_DIR: runtime,
        };
        const oldWorkerRef: { current?: ChildProcessWithoutNullStreams } = {};
        t.after(async () => {
            const w = oldWorkerRef.current;
            if (w?.exitCode === null && w.signalCode === null) {
                w.kill("SIGTERM");
                await waitForExit(w);
            }
            spawnSync(newBinary, ["stop", "--instance", "reverse-upgrade"], {
                env: workerEnvironment,
                windowsHide: true,
            });
            await server.stop();
            await proxy.close();
            await new Promise<void>((r) => release.close(() => r()));
            for (const k of envKeys) {
                if (previous[k] === undefined) delete process.env[k];
                else process.env[k] = previous[k];
            }
            await rm(home, { recursive: true, force: true });
            await rm(runtime, { recursive: true, force: true });
        });

        await seedControlConfig(home, "reverse-upgrade", proxy.origin);
        await preEnrollWorker(t, home, home, "reverse-upgrade", proxy.origin);
        await mkdir(join(home, ".devshell", "bin"), { recursive: true });
        await symlink(oldBinary, join(home, ".devshell", "bin", "devshell-worker"));
        await server.start();
        await pointProxyAtControlMcp(proxy, server.socketPath);
        const oldWorker = (oldWorkerRef.current = spawn(oldBinary, [], {
            env: {
                ...workerEnvironment,
                DEVSHELL_WORKER_INTERNAL_INSTANCE: "reverse-upgrade",
                DEVSHELL_WORKER_INTERNAL_SECURITY_MODE: "disabled",
            },
        }));
        oldWorker.stdout.resume();
        oldWorker.stderr.resume();
        await waitUntil(
            async () => {
                const snap = await request(
                    server.socketPath,
                    "process.snapshot",
                    asInstanceName("reverse-upgrade"),
                );
                return snap.snapshot.ready === true && snap.worker?.version === "1.0.0-rc.2";
            },
            () => "old Worker did not upgrade and reconnect as v1.0.0-rc.2",
            90_000,
        );
        const status = JSON.parse(
            (
                await execFileAsync(newBinary, ["status", "--instance", "reverse-upgrade"], {
                    env: workerEnvironment,
                })
            ).stdout,
        ) as { running: boolean; pid: number; workerSha256: string };
        assert.equal(status.running, true);
        assert.equal(status.workerSha256, sha);
        assert.notEqual(status.pid, oldWorker.pid);
    },
);

test(
    "real Rust reverse worker re-enrolls the same persistent instance and reuses the stored credential",
    realWorkerTestOptions(workerBinary),
    async (t) => {
        const [controlHome, controlRuntime, workerHome, workerRuntime, workspace] =
            await Promise.all([
                createTestTempDirectory("reverse-reenroll-control"),
                createTestTempDirectory("reverse-reenroll-runtime"),
                createTestTempDirectory("reverse-reenroll-worker-home"),
                createTestTempDirectory("reverse-reenroll-worker-runtime"),
                createTestTempDirectory("reverse-reenroll-workspace"),
            ]);
        const markerName = "reverse-reenroll-marker.txt";
        const marker = "reverse-reenroll-ok";
        await writeFile(join(workspace, markerName), marker, "utf8");
        const proxy = await startLoopbackHttpProxy();
        const server = new Control({
            homeDirectory: controlHome,
            factory: new ControlFactory({ builtinExtensionSources: [] }),
            xdgRuntimeDir: controlRuntime,
        });
        const workerEnvironment = makeWorkerEnv(workerHome, workerRuntime);
        t.after(() =>
            cleanupInOrder(
                () =>
                    runWorkerCommand(
                        ["stop", "--instance", "reverse-reenroll"],
                        workerEnvironment,
                        workspace,
                    ),
                () =>
                    runWorkerCommand(
                        ["retire", "--instance", "reverse-reenroll"],
                        workerEnvironment,
                        workspace,
                    ),
                () => server.stop(),
                () => proxy.close(),
                () => rm(controlHome, { force: true, recursive: true }),
                () => rm(controlRuntime, { force: true, recursive: true }),
                () => rm(workerHome, { force: true, recursive: true }),
                () => rm(workerRuntime, { force: true, recursive: true }),
                () => rm(workspace, { force: true, recursive: true }),
            ),
        );

        const paths = await seedControlConfig(controlHome, "reverse-reenroll", proxy.origin);
        await server.start();
        await pointProxyAtControlMcp(proxy, server.socketPath);

        const enroll = async (replaceRunning = false) => {
            const objReg = new ObjectRegistry(join(paths.controlHomeDir, "control.sqlite3"));
            const code = await new ReverseCredentialStore(objReg).createDeviceCode(
                "reverse-reenroll",
            );
            objReg.dispose();
            const res = await execFileAsync(
                workerBinary!,
                [
                    "enroll",
                    "--controller",
                    proxy.origin,
                    "--device-code",
                    code.deviceCode,
                    ...(replaceRunning ? ["--replace-running"] : []),
                ],
                { cwd: workspace, encoding: "utf8", env: workerEnvironment, windowsHide: true },
            );
            const parsed = JSON.parse(res.stdout) as { instance: string; started: boolean };
            assert.deepEqual([parsed.instance, parsed.started], ["reverse-reenroll", true]);
        };
        const checkMarker = () =>
            assertReverseMarker(
                server.socketPath,
                "reverse-reenroll",
                workspace,
                markerName,
                marker,
            );

        await enroll();
        const firstGen = await waitForReverseGeneration(server.socketPath, "reverse-reenroll");
        await checkMarker();

        const retainedRoot = join(workerHome, ".devshell", "reverse-reenroll");
        const retainedLog = join(retainedRoot, "logs", "retained.log");
        const retainedArtifact = join(retainedRoot, "artifacts", "retained.bin");
        await writeFile(retainedLog, "saved log", "utf8");
        await writeFile(retainedArtifact, "saved artifact", "utf8");
        const retainedConfig = join(retainedRoot, "config.toml");
        const originalConfig = await readFile(retainedConfig, "utf8");
        const pidFile = join(retainedRoot, "state", "worker.pid");
        const originalPid = await readFile(pidFile, "utf8");

        await assert.rejects(enroll(), (error: unknown) => {
            assert.ok(error instanceof Error);
            const failure = error as Error & { code?: number; stderr?: string };
            assert.equal(failure.code, 1);
            assert.match(failure.stderr ?? "", /Worker reverse-reenroll is already running/u);
            assert.match(failure.stderr ?? "", /--replace-running/u);
            assert.match(failure.stderr ?? "", /generate a new Device Code/u);
            return true;
        });
        assert.equal(await readFile(retainedConfig, "utf8"), originalConfig);
        assert.equal(await readFile(pidFile, "utf8"), originalPid);
        await checkMarker();

        await enroll(true);
        assert.equal(await readFile(retainedLog, "utf8"), "saved log");
        assert.equal(await readFile(retainedArtifact, "utf8"), "saved artifact");
        const secondGen = await waitForReverseGeneration(
            server.socketPath,
            "reverse-reenroll",
            firstGen,
        );
        await checkMarker();

        runWorkerCommand(["stop", "--instance", "reverse-reenroll"], workerEnvironment, workspace);
        const restarted = await execFileAsync(
            workerBinary!,
            ["start", "--instance", "reverse-reenroll"],
            {
                cwd: workspace,
                encoding: "utf8",
                env: workerEnvironment,
                windowsHide: true,
            },
        );
        assert.equal((JSON.parse(restarted.stdout) as { ok: boolean }).ok, true);
        await waitForReverseGeneration(server.socketPath, "reverse-reenroll", secondGen);
        await checkMarker();
    },
);

async function pointProxyAtControlMcp(proxy: LoopbackHttpProxy, socketPath: string): Promise<void> {
    const status = (await request(socketPath, "object.invoke", "@control", {
        method: "status",
        path: "/control/auth",
    })) as { listenAddress?: string };
    assert.equal(typeof status.listenAddress, "string");
    proxy.setTarget(`http://${status.listenAddress}`);
}

function runWorkerCommand(
    args: string[],
    environment: NodeJS.ProcessEnv,
    cwd: string,
    allowFailure = false,
) {
    const result = spawnSync(workerBinary!, args, {
        cwd,
        encoding: "utf8",
        env: environment,
        timeout: 45_000,
        windowsHide: true,
    });
    if (result.error !== undefined) throw result.error;
    if (!allowFailure && result.status !== 0) {
        throw new Error(
            `worker ${args.join(" ")} failed (${result.status ?? "unknown"}): ${result.stderr || result.stdout}`,
        );
    }
    return result;
}

async function waitForReverseGeneration(
    socketPath: string,
    instance: string,
    greaterThan = 0,
): Promise<number> {
    let generation = 0;
    await waitUntil(
        async () => {
            const snap = await request(socketPath, "process.snapshot", asInstanceName(instance));
            generation = snap.snapshot.reverse?.generation ?? 0;
            return snap.snapshot.ready === true && generation > greaterThan;
        },
        () => `reverse instance ${instance} did not become ready`,
    );
    return generation;
}

async function assertReverseMarker(
    socketPath: string,
    instance: string,
    workspace: string,
    markerName: string,
    expected: string,
): Promise<void> {
    const result = await request(socketPath, "tool.call", asInstanceName(instance), {
        input: { command: readRelativeMarkerCommand(markerName), waitMs: 30_000 },
        toolName: "bash_run",
        workspace,
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.match(result.stdout, new RegExp(expected, "u"));
}

async function waitUntil(
    predicate: () => Promise<boolean>,
    diagnostic: () => string,
    timeoutMs = 15_000,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
        try {
            if (await predicate()) return;
        } catch (error) {
            lastError = error;
        }
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(
        `Condition was not reached.${lastError instanceof Error ? ` Last error: ${lastError.message}` : ""}\n${diagnostic()}`,
    );
}

async function waitForExit(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("reverse worker did not exit")), 5_000);
        child.once("exit", () => {
            clearTimeout(timeout);
            resolve();
        });
    });
}

interface TestClient {
    close(): void;
    open(host: string, port: string, name: string, payload?: JsonValue): Promise<MessageStream>;
    request<T = JsonValue>(host: string, port: string, op: string, payload?: JsonValue): Promise<T>;
}

async function request(
    socketPath: string,
    operation: string,
    destination: string,
    params?: JsonValue,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
    const [port, method] = operation.split(".");
    const client = createClient(socketPath);
    try {
        await negotiateClient(client, "cli");
        return await client.request(destination, port!, method!, params);
    } finally {
        client.close();
    }
}

function createClient(socketPath: string): TestClient {
    const endpoint = new Endpoint({
        connectChannel: (signal) => LocalChannel.connect(socketPath, { signal }),
    });
    const protocols: Array<Rpc | Stream> = [];
    const rpcs = new Map<string, Rpc>();
    return {
        close() {
            for (const p of protocols) p.close();
            endpoint.close();
        },
        async open(host, port, name, payload) {
            const protocol = new Stream(await endpoint.connect(host, port));
            protocols.push(protocol);
            return await protocol.open(name, payload);
        },
        async request<T = JsonValue>(host: string, port: string, op: string, payload?: JsonValue) {
            const key = `${host}\u0000${port}`;
            let rpc = rpcs.get(key);
            if (!rpc) {
                rpc = new Rpc(await endpoint.connect(host, port));
                rpcs.set(key, rpc);
                protocols.push(rpc);
            }
            return (await rpc.request(op, payload)) as T;
        },
    };
}

const negotiateClient = (client: TestClient, clientKind: "cli" | "tui") =>
    client.request("@control", "server", "hello", {
        clientKind,
        protocolRange: CONTROL_PROTOCOL_RANGE,
    });

async function waitForTerminal(
    stream: MessageStream,
    predicate: (event: ControlStreamMessage, output: string) => boolean,
    diagnostic: () => string,
    timeoutMs = 10_000,
): Promise<{ event: ControlStreamMessage; lastOutputSeq: number; output: string }> {
    const deadline = Date.now() + timeoutMs;
    let output = "";
    let lastOutputSeq = 0;
    let lastEvent: ControlStreamMessage | undefined;
    while (Date.now() < deadline) {
        const remaining = Math.max(1, deadline - Date.now());
        let event: ControlStreamMessage;
        try {
            const next = await Promise.race([
                stream.readMessage(),
                new Promise<never>((_, reject) =>
                    setTimeout(() => reject(new Error("terminal event timeout")), remaining),
                ),
            ]);
            assert.equal(next.type, "data");
            event = next.message as ControlStreamMessage;
        } catch (error) {
            throw new Error(
                [
                    `Terminal condition was not reached: ${error instanceof Error ? error.message : String(error)}`,
                    `Last event: ${lastEvent?.name ?? "none"}`,
                    `Output: ${JSON.stringify(output)}`,
                    diagnostic(),
                ].join("\n"),
            );
        }
        lastEvent = event;
        if (event.name === "output") {
            const payload = event.payload as { data?: string; seq?: number } | undefined;
            output += payload?.data ?? "";
            lastOutputSeq = Math.max(lastOutputSeq, payload?.seq ?? 0);
        }
        if (predicate(event, output)) return { event, lastOutputSeq, output };
    }
    throw new Error(
        `Terminal condition was not reached. Last event: ${lastEvent?.name ?? "none"}\n${diagnostic()}`,
    );
}

const terminalOutputSeq = (event: ControlStreamMessage): number =>
    event.name === "output" ? ((event.payload as { seq?: number } | undefined)?.seq ?? 0) : 0;
