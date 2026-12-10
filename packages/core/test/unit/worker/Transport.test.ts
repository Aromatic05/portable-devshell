import assert from "node:assert/strict";
import {
    spawn as nodeSpawn,
    type ChildProcess,
    type SpawnOptions,
} from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { createContainerWorkerEnvironment } from "../../../src/instance/transport/endpoint/channel/worker/Container.ts";
import { resolveStableWorkerProcessWorkingDirectory } from "../../../src/instance/transport/endpoint/channel/worker/Process.ts";
import { LocalExecution } from "../../../src/instance/runtime/execution/provider/Local.ts";
import { SshExecution } from "../../../src/instance/runtime/execution/provider/Ssh.ts";
import { ContainerExecution } from "../../../src/instance/runtime/execution/provider/Container.ts";
import { ContainerInstall, type ContainerInstallOptions } from "../../../src/instance/runtime/provision/install/provider/Container.ts";
import { WorkerInstallerRemote } from "../../../src/instance/runtime/provision/install/Remote.ts";
import { WorkerBinary } from "../../../src/instance/runtime/Binary.ts";
import { TransportConnection } from "../../../src/instance/transport/endpoint/Connection.ts";
import { createWorkerArtifact } from "../../../src/instance/runtime/execution/capability/artifact/Artifact.ts";
import { WorkerTunnel } from "../../../src/instance/runtime/execution/capability/tunnel/Tunnel.ts";
import { probeLocalWorkerTarget } from "../../../src/instance/runtime/provision/Target.ts";
import {
    Endpoint,
    Rpc,
    createRemoteError,
    runtimeErrorCodes,
} from "@portable-devshell/shared";
import {
    realWorkerTestOptions,
    resolveTestWorkerBinary,
} from "../../../../../test/TestPlatformSupport.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";
import { existingId, existingInspect } from "./provision/ExistingHarness.ts";

function createContainerRuntime(provider: "docker" | "podman", options: Omit<ContainerInstallOptions, "binary" | "provider"> & { binary?: string }) {
    return new ContainerExecution(new ContainerInstall({
        ...options, binary: options.binary ?? provider, provider,
        keepIdUserNamespace: provider === "podman",
    }));
}

const workerBinaryPath = resolveTestWorkerBinary();

const shellEscape = (value: string): string =>
    `'${value.replaceAll("'", `'\\''`)}'`;

function sanitizedWorkerEnv(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    delete env.DEVSHELL_WORKER_INTERNAL_INSTANCE;
    delete env.DEVSHELL_WORKER_INTERNAL_WORKSPACE;
    delete env.DEVSHELL_WORKER_INTERNAL_SECURITY_MODE;
    return env;
}

test("local transport builds start command and transport channel", async () => {
    const recorder = createSpawnRecorder();
    const transport = new LocalExecution({
        workerBinary: new WorkerBinary("/worker/bin"),
        spawnFunction: recorder.spawn,
    });

    const startResult = await transport.runWorkerCommand("start", {
        instanceName: "task-3-local",
    });

    const expectedCwd = resolveStableWorkerProcessWorkingDirectory(
        "task-3-local",
        sanitizedWorkerEnv(),
    );
    assert.equal(startResult.exitCode, 0);
    assert.equal(recorder.calls[0]?.command, "/worker/bin");
    assert.deepEqual(recorder.calls[0]?.args, [
        "start",
        "--instance",
        "task-3-local",
    ]);
    assert.equal(recorder.calls[0]?.options.cwd, expectedCwd);
    assert.deepEqual(recorder.calls[0]?.options.env, sanitizedWorkerEnv());
    assert.deepEqual(recorder.calls[0]?.options.stdio, [
        "ignore",
        "pipe",
        "pipe",
    ]);

    const channel = await transport.connectChannel({
        instanceName: "task-3-local",
    });
    assert.equal(recorder.calls[1]?.command, "/worker/bin");
    assert.deepEqual(recorder.calls[1]?.args, [
        "transport",
        "--instance",
        "task-3-local",
    ]);
    assert.equal(recorder.calls[1]?.options.cwd, expectedCwd);
    assert.deepEqual(recorder.calls[1]?.options.env, sanitizedWorkerEnv());
    assert.deepEqual(recorder.calls[1]?.options.stdio, [
        "pipe",
        "pipe",
        "pipe",
    ]);
    channel.close();
});

test("local transport uses an explicit stable cwd instead of inheriting an ephemeral cwd", async (t) => {
    const ephemeralCwd = await createTestTempDirectory("transport-ephemeral-cwd");
    const homeWithInstance = await createTestTempDirectory("transport-stable-home");
    const bareHome = await createTestTempDirectory("transport-bare-home");
    const devshellHome = join(homeWithInstance, ".devshell");
    const instanceDir = join(devshellHome, "stable-inst");
    await mkdir(instanceDir, { recursive: true });
    const originalCwd = process.cwd();
    t.after(async () => {
        try {
            process.chdir(originalCwd);
        } catch {
            // Best-effort restore.
        }
        await rm(ephemeralCwd, { force: true, recursive: true });
        await rm(homeWithInstance, { force: true, recursive: true });
        await rm(bareHome, { force: true, recursive: true });
    });

    process.chdir(ephemeralCwd);
    const recorder = createSpawnRecorder();
    const transport = new LocalExecution({
        workerBinary: new WorkerBinary("/worker/bin"),
        spawnFunction: recorder.spawn,
    });

    const envWithInstance = {
        HOME: homeWithInstance,
        PORTABLE_DEVSHELL_HOME: devshellHome,
        USERPROFILE: homeWithInstance,
    };
    const existingChannel = await transport.connectChannel({
        env: envWithInstance,
        instanceName: "stable-inst",
    });
    assert.equal(recorder.calls[0]?.options.cwd, instanceDir);
    existingChannel.close();

    const missingInstanceChannel = await transport.connectChannel({
        env: envWithInstance,
        instanceName: "not-created-yet",
    });
    assert.equal(recorder.calls[1]?.options.cwd, devshellHome);
    missingInstanceChannel.close();

    const bareChannel = await transport.connectChannel({
        env: {
            HOME: bareHome,
            PORTABLE_DEVSHELL_HOME: join(bareHome, ".devshell"),
            USERPROFILE: bareHome,
        },
        instanceName: "not-created-yet",
    });
    assert.equal(recorder.calls[2]?.options.cwd, bareHome);
    bareChannel.close();
});

test(
    "local transport carries tcp and process streams over the Worker Endpoint",
    realWorkerTestOptions(workerBinaryPath),
    async (t) => {
        assert.ok(workerBinaryPath);
        const homeDirectory = await createTestTempDirectory(
            "transport-frame-home",
        );
        const runtimeDirectory = await createTestTempDirectory(
            "transport-frame-runtime",
        );
        const instanceName = `transport-frame-local-${process.pid}`;
        const env = {
            ...process.env,
            HOME: homeDirectory,
            USERPROFILE: homeDirectory,
            XDG_RUNTIME_DIR: runtimeDirectory,
        };
        const server = createServer((socket) => {
            const chunks: Buffer[] = [];
            socket.on("data", (chunk: Buffer) => chunks.push(chunk));
            socket.on("end", () => {
                assert.equal(Buffer.concat(chunks).toString(), "ping");
                socket.end("pong");
            });
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        t.after(() => server.close());
        const address = server.address();
        assert.ok(address !== null && typeof address !== "string");

        const transport = new LocalExecution({
            workerBinary: new WorkerBinary(workerBinaryPath),
        });
        assert.equal(
            (await transport.runWorkerCommand("start", { env, instanceName }))
                .exitCode,
            0,
        );
        const connection = new TransportConnection(() => transport.connectChannel({ env, instanceName }));
        const endpoint = new Endpoint({
            host: instanceName,
            connectChannel: (signal) => connection.connect(signal),
        });
        const services = new WorkerTunnel(
            endpoint,
            `${instanceName}-worker`,
        );
        const artifact = createWorkerArtifact(endpoint, `${instanceName}-worker`);
        t.after(async () => {
            endpoint.close();
            connection.close();
            await transport.runWorkerCommand("stop", { env, instanceName });
            await rm(homeDirectory, { force: true, recursive: true });
            await rm(runtimeDirectory, { force: true, recursive: true });
        });

        const tcp = await services.connectTcp({
            host: "127.0.0.1",
            port: address.port,
        });
        await tcp.write(Buffer.from("ping"));
        await tcp.finish();
        assert.equal(Buffer.from((await tcp.read()) ?? []).toString(), "pong");
        assert.equal(await tcp.read(), undefined);

        const processStream = await services.execProcess({
            executable: process.execPath,
            args: ["-e", "process.stdin.pipe(process.stdout)"],
        });
        await processStream.write(Buffer.from("frame-process\n"));
        await processStream.finish();
        assert.equal(
            Buffer.from((await processStream.read()) ?? []).toString(),
            "frame-process\n",
        );
        assert.equal(await processStream.read(), undefined);

        const artifactBytes = Buffer.alloc(256 * 1024, 0x5a);
        await writeFile(
            join(homeDirectory, "artifact-source.bin"),
            artifactBytes,
        );
        const payload = await artifact.openArtifactPayload({
            expiresAtMs: Date.now() + 60_000,
            path: "./artifact-source.bin",
            workspace: homeDirectory,
        });
        const chunk = await artifact.readArtifactPayload({
            maxBytes: artifactBytes.byteLength,
            offsetBytes: 0,
            payloadId: payload.payloadId,
        });
        assert.deepEqual(Buffer.from(chunk.bytes), artifactBytes);
        assert.equal(chunk.eof, true);
        const receive = await artifact.beginArtifactReceive({
            descriptor: payload.descriptor,
            overwrite: false,
            targetPath: "./artifact-copy.bin",
            workspace: homeDirectory,
        });
        const written = await artifact.writeArtifactReceive({
            bytes: chunk.bytes,
            offsetBytes: receive.nextOffsetBytes,
            receiveId: receive.receiveId,
        });
        assert.equal(written.nextOffsetBytes, artifactBytes.byteLength);
        const finished = await artifact.finishArtifactReceive(
            receive.receiveId,
        );
        assert.equal(finished.bytes, artifactBytes.byteLength);
        assert.deepEqual(
            await readFile(join(homeDirectory, "artifact-copy.bin")),
            artifactBytes,
        );
        await artifact.closeArtifactPayload(payload.payloadId);

        const stalled = await services.execProcess({
            executable: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000)"],
        });
        await stalled.write(Buffer.alloc(2 * 1024 * 1024, 0x61));
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));

        const responsive = await services.execProcess({
            executable: process.execPath,
            args: ["-e", "process.stdin.pipe(process.stdout)"],
        });
        await responsive.write(Buffer.from("still-responsive\n"));
        await responsive.finish();
        assert.equal(
            Buffer.from((await responsive.read()) ?? []).toString(),
            "still-responsive\n",
        );
        assert.equal(await responsive.read(), undefined);

        await stalled.cancel({ message: "test complete" });
    },
);

test("local transport runs installWorker probe", async () => {
    const recorder = createSpawnRecorder();
    const transport = new LocalExecution({
        workerBinary: new WorkerBinary("/worker/bin"),
        spawnFunction: recorder.spawn,
    });

    await transport.installWorker();

    assert.deepEqual(recorder.calls[0], {
        command: "/worker/bin",
        args: ["--version"],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(
                undefined,
                sanitizedWorkerEnv(),
            ),
            env: sanitizedWorkerEnv(),
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
});

test("local transport honors command PORTABLE_DEVSHELL_HOME for worker lookup and installation", async (t) => {
    const root = await createTestTempDirectory("custom-home");
    const devshellHome = join(root, "custom-devshell-home");
    const worker = await createDummyWorkerBinary("custom-home");
    t.after(async () => {
        await worker.cleanup();
        await rm(root, { recursive: true, force: true });
    });

    const target = probeLocalWorkerTarget();
    const workerPathEnvironmentName = `PORTABLE_DEVSHELL_WORKER_${target.key.replaceAll("-", "_").toUpperCase()}_PATH`;
    const recorder = createSpawnRecorder();
    const transport = new LocalExecution({
        spawnFunction: recorder.spawn,
    });
    const result = await transport.runWorkerCommand("status", {
        env: {
            PORTABLE_DEVSHELL_HOME: devshellHome,
            [workerPathEnvironmentName]: worker.path,
        },
        instanceName: "custom-home-local",
    });

    assert.equal(result.exitCode, 0);
    const workerSha = createHash("sha256")
        .update(worker.contents)
        .digest("hex");
    const targetAlias = join(
        devshellHome,
        "bin",
        `devshell-worker-${target.key}${target.os === "windows" ? ".exe" : ""}`,
    );
    const executedWorker = recorder.calls[0]?.command;
    assert.equal(typeof executedWorker, "string");
    assert.equal(
        createHash("sha256")
            .update(await readFile(executedWorker!))
            .digest("hex"),
        workerSha,
    );
    assert.equal(await installedWorkerSha(targetAlias), workerSha);
});

test("local start upgrades a changed worker while status keeps the active worker stable", async (t) => {
    const root = await createTestTempDirectory("local-upgrade");
    const devshellHome = join(root, "devshell-home");
    const oldWorker = await createDummyWorkerBinary("old");
    const newWorker = await createDummyWorkerBinary("new");
    t.after(async () => {
        await oldWorker.cleanup();
        await newWorker.cleanup();
        await rm(root, { recursive: true, force: true });
    });

    const target = probeLocalWorkerTarget();
    const workerPathEnvironmentName = `PORTABLE_DEVSHELL_WORKER_${target.key.replaceAll("-", "_").toUpperCase()}_PATH`;
    const oldSha = createHash("sha256")
        .update(oldWorker.contents)
        .digest("hex");
    const newSha = createHash("sha256")
        .update(newWorker.contents)
        .digest("hex");
    let daemonSha = oldSha;
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] !== "status") {
            return false;
        }
        closeRecordedChild(child, {
            stdout: JSON.stringify({
                state: "running",
                workerSha256: daemonSha,
                workspace: "/tmp/workspace",
            }),
        });
        return true;
    });
    const transport = new LocalExecution({
        spawnFunction: recorder.spawn,
    });
    const baseOptions = {
        instanceName: "local-upgrade",
    };
    const oldEnv = {
        PORTABLE_DEVSHELL_HOME: devshellHome,
        [workerPathEnvironmentName]: oldWorker.path,
    };
    const newEnv = {
        PORTABLE_DEVSHELL_HOME: devshellHome,
        [workerPathEnvironmentName]: newWorker.path,
    };

    await transport.runWorkerCommand("status", { ...baseOptions, env: oldEnv });
    const targetAlias = join(
        devshellHome,
        "bin",
        `devshell-worker-${target.key}${target.os === "windows" ? ".exe" : ""}`,
    );
    assert.equal(await installedWorkerSha(targetAlias), oldSha);

    recorder.calls.length = 0;
    await transport.runWorkerCommand("status", { ...baseOptions, env: newEnv });
    assert.deepEqual(
        recorder.calls.map((call) => call.args[0]),
        ["status"],
    );
    assert.equal(await installedWorkerSha(targetAlias), oldSha);

    recorder.calls.length = 0;
    await transport.runWorkerCommand("start", { ...baseOptions, env: newEnv });
    assert.deepEqual(
        recorder.calls.map((call) => call.args[0]),
        ["status", "stop", "start"],
    );
    assert.equal(await installedWorkerSha(targetAlias), newSha);

    recorder.calls.length = 0;
    await transport.runWorkerCommand("start", { ...baseOptions, env: newEnv });
    assert.deepEqual(
        recorder.calls.map((call) => call.args[0]),
        ["status", "stop", "start"],
    );

    daemonSha = newSha;
    recorder.calls.length = 0;
    await transport.runWorkerCommand("start", { ...baseOptions, env: newEnv });
    assert.deepEqual(
        recorder.calls.map((call) => call.args[0]),
        ["status", "start"],
    );
});

test("provider installWorker failures keep diagnostic details across local ssh docker and podman", async () => {
    const cases = [
        {
            build: (spawnFunction: SpawnFunctionLike) =>
                new LocalExecution({
                    workerBinary: new WorkerBinary("/worker/bin"),
                    spawnFunction,
                }),
            expectedCommandPart: "/worker/bin",
            provider: "local",
        },
        {
            build: (spawnFunction: SpawnFunctionLike) =>
                new SshExecution({
                    command: "ssh-bin devbox",
                    workerBinary: new WorkerBinary(
                        "/usr/local/bin/devshell-worker",
                    ),
                    spawnFunction,
                }),
            expectedCommandPart: "ssh-bin",
            provider: "ssh",
        },
        {
            build: (spawnFunction: SpawnFunctionLike) =>
                createContainerRuntime("docker", {
                    container: createManagedContainerConfig(),
                    binary: "docker-bin",
                    workerBinary: new WorkerBinary(
                        "/usr/local/bin/devshell-worker",
                    ),
                    spawnFunction,
                }),
            expectedCommandPart: "/usr/local/bin/devshell-worker",
            provider: "docker",
        },
        {
            build: (spawnFunction: SpawnFunctionLike) =>
                createContainerRuntime("podman", {
                    container: createManagedContainerConfig(),
                    binary: "podman-bin",
                    workerBinary: new WorkerBinary(
                        "/usr/local/bin/devshell-worker",
                    ),
                    spawnFunction,
                }),
            expectedCommandPart: "/usr/local/bin/devshell-worker",
            provider: "podman",
        },
    ] as const;

    for (const testCase of cases) {
        const recorder = createSpawnRecorder((_call, child, callIndex) => {
            if (
                (testCase.provider === "docker" ||
                    testCase.provider === "podman") &&
                callIndex === 0
            ) {
                closeRecordedChild(child, { stdout: "running\n" });
                return true;
            }

            closeRecordedChild(child, {
                code: 23,
                stderr: "fatal stderr\n",
                stdout: "fatal stdout\n",
            });
            return true;
        });
        const transport = testCase.build(recorder.spawn);

        await assert.rejects(transport.installWorker(), (error: unknown) => {
            assert.ok(typeof error === "object" && error !== null);
            assert.equal(
                (error as { code?: string }).code,
                "core.workerProvisionFailed",
            );

            const details = (error as { details?: Record<string, unknown> })
                .details;
            assert.equal(details?.provider, testCase.provider);
            assert.equal(details?.operation, "installWorker");
            assert.equal(details?.exitCode, 23);
            assert.equal(details?.stderrTail, "fatal stderr\n");
            assert.equal(details?.stdoutTail, "fatal stdout\n");
            assert.equal(details?.causeMessage, "fatal stderr\n");
            assert.match(
                String(details?.commandDisplay ?? ""),
                new RegExp(
                    testCase.expectedCommandPart.replace(
                        /[.*+?^${}()|[\]\\]/gu,
                        "\\$&",
                    ),
                    "u",
                ),
            );
            return true;
        });
    }
});

test("local transport preserves base process env when instance env is provided", async () => {
    const recorder = createSpawnRecorder();
    const transport = new LocalExecution({
        workerBinary: new WorkerBinary("/worker/bin"),
        spawnFunction: recorder.spawn,
    });
    const previousPath = process.env.PATH;
    const previousHome = process.env.HOME;
    const previousXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;

    process.env.PATH = "/base/path";
    process.env.HOME = "/base/home";
    process.env.XDG_RUNTIME_DIR = "/base/runtime";
    const expectedEnv = {
        ...sanitizedWorkerEnv(),
        FOO: "bar",
    };

    let expectedCwd: string;
    try {
        expectedCwd = resolveStableWorkerProcessWorkingDirectory(
            "task-3-local",
            expectedEnv,
        );
        await transport.runWorkerCommand("start", {
            env: { FOO: "bar" },
            instanceName: "task-3-local",
        });
    } finally {
        restoreEnv("PATH", previousPath);
        restoreEnv("HOME", previousHome);
        restoreEnv("XDG_RUNTIME_DIR", previousXdgRuntimeDir);
    }

    assert.deepEqual(recorder.calls[0], {
        command: "/worker/bin",
        args: ["start", "--instance", "task-3-local"],
        options: {
            cwd: expectedCwd,
            env: expectedEnv,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
});

test("ssh transport starts the worker without a workspace cwd", async () => {
    const recorder = createSpawnRecorder();
    const transport = new SshExecution({
        command: "ssh-bin devbox",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    const result = await transport.runWorkerCommand("start", {
        instanceName: "task-3-ssh",
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(recorder.calls[0], {
        command: "ssh-bin",
        args: [
            "-oBatchMode=yes",
            "-oNumberOfPasswordPrompts=0",
            "-oKbdInteractiveAuthentication=no",
            "-oPasswordAuthentication=no",
            "devbox",
            "--",
            "sh",
            "-lc",
            shellEscape(
                "'/usr/local/bin/devshell-worker' 'start' '--instance' 'task-3-ssh'",
            ),
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(result.details, {
        command: [
            "ssh-bin",
            "-oBatchMode=yes",
            "-oNumberOfPasswordPrompts=0",
            "-oKbdInteractiveAuthentication=no",
            "-oPasswordAuthentication=no",
            "devbox",
            "--",
            "sh",
            "-lc",
            shellEscape(
                "'/usr/local/bin/devshell-worker' 'start' '--instance' 'task-3-ssh'",
            ),
        ],
        commandDisplay:
            `ssh-bin -oBatchMode=yes -oNumberOfPasswordPrompts=0 -oKbdInteractiveAuthentication=no -oPasswordAuthentication=no devbox -- sh -lc ` +
            shellEscape(
                "'/usr/local/bin/devshell-worker' 'start' '--instance' 'task-3-ssh'",
            ),
        exitCode: 0,
        instance: "task-3-ssh",
        operation: "start",
        provider: "ssh",
    });
});

test("ssh transport preserves provider routing options from ssh.command", async () => {
    const recorder = createSpawnRecorder();
    const transport = new SshExecution({
        command:
            "ssh-bin -J bastion -o 'ProxyCommand=nc -x 127.0.0.1:1080 %h %p' devbox",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    await transport.runWorkerCommand("status", {
        instanceName: "routed-ssh",
    });

    assert.deepEqual(recorder.calls[0]?.args.slice(0, 9), [
        "-oBatchMode=yes",
        "-oNumberOfPasswordPrompts=0",
        "-oKbdInteractiveAuthentication=no",
        "-oPasswordAuthentication=no",
        "-J",
        "bastion",
        "-o",
        "ProxyCommand=nc -x 127.0.0.1:1080 %h %p",
        "devbox",
    ]);
});

test("ssh transport uploads instance environment without replacing the local ssh environment", async () => {
    const recorder = createSpawnRecorder((call, child, callIndex) => {
        if (callIndex === 0) {
            child.stdin.once("finish", () => closeRecordedChild(child));
            return true;
        }
        return false;
    });
    const transport = new SshExecution({
        command: "ssh-bin devbox",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    const result = await transport.runWorkerCommand("start", {
        env: {
            API_TOKEN: "remote-secret",
            DEVSHELL_WORKER_INTERNAL_SECURITY_MODE: "workspace",
            DEVSHELL_WORKER_SECURITY_MODE: "workspace",
            HOME: "/remote/home",
            PATH: "/remote/bin",
        },
        instanceName: "task-3-ssh",
    });

    assert.equal(result.exitCode, 0);
    assert.equal(recorder.calls.length, 2);
    const upload = recorder.calls[0];
    const start = recorder.calls[1];
    assert.ok(upload);
    assert.ok(start);
    assert.equal(upload.command, "ssh-bin");
    assert.equal(upload.options.env, undefined);
    assert.deepEqual(upload.options.stdio, ["pipe", "pipe", "pipe"]);
    assert.match(
        upload.args.at(-1) ?? "",
        /umask 077; cat > .*portable-devshell-env-/u,
    );
    const uploaded = Buffer.concat(
        recorder.children[0]?.stdinChunks ?? [],
    ).toString("utf8");
    assert.match(uploaded, /API_TOKEN='remote-secret'/u);
    assert.match(uploaded, /DEVSHELL_WORKER_SECURITY_MODE='workspace'/u);
    assert.match(uploaded, /HOME='\/remote\/home'/u);
    assert.match(uploaded, /PATH='\/remote\/bin'/u);
    assert.doesNotMatch(uploaded, /DEVSHELL_WORKER_INTERNAL_SECURITY_MODE/u);

    assert.equal(start.options.env, undefined);
    assert.deepEqual(start.options.stdio, ["ignore", "pipe", "pipe"]);
    assert.match(start.args.at(-1) ?? "", /env_file=.*portable-devshell-env-/u);
    assert.match(start.args.at(-1) ?? "", /exec .*devshell-worker/u);
    assert.doesNotMatch(
        JSON.stringify(start.args),
        /remote-secret|\/remote\/home|\/remote\/bin/u,
    );
    assert.doesNotMatch(
        JSON.stringify(result.details),
        /remote-secret|\/remote\/home|\/remote\/bin/u,
    );
});

test("ssh transport channel exit cleans an uploaded environment file after an early local termination", async () => {
    const recorder = createSpawnRecorder((_call, child, callIndex) => {
        if (callIndex === 0) {
            child.stdin.once("finish", () => closeRecordedChild(child));
            return true;
        }
        if (callIndex === 1) {
            return true;
        }
        return false;
    });
    const transport = new SshExecution({
        command: "ssh-bin devbox",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    const channel = await transport.connectChannel({
        env: { API_TOKEN: "remote-secret" },
        instanceName: "task-3-ssh",
    });
    assert.equal(recorder.calls.length, 2);
    channel.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(recorder.calls.length, 3);
    const cleanup = recorder.calls[2];
    assert.ok(cleanup);
    assert.equal(cleanup.command, "ssh-bin");
    assert.match(cleanup.args.at(-1) ?? "", /rm -f .*portable-devshell-env-/u);
    assert.doesNotMatch(JSON.stringify(cleanup.args), /remote-secret/u);
});

test("ssh transport rejects environment keys that cannot be represented safely", async () => {
    const recorder = createSpawnRecorder();
    const transport = new SshExecution({
        command: "ssh-bin devbox",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    await assert.rejects(
        transport.runWorkerCommand("start", {
            env: { "INVALID-KEY": "value" },
            instanceName: "task-3-ssh",
        }),
        (error: unknown) => {
            assert.equal(
                (error as { code?: string }).code,
                "core.providerFailed",
            );
            assert.match(String((error as Error).message), /INVALID-KEY/u);
            return true;
        },
    );
    assert.equal(recorder.calls.length, 0);
});

test("ssh transport runs installWorker probe via remote shell", async () => {
    const recorder = createSpawnRecorder();
    const transport = new SshExecution({
        command: "ssh-bin devbox",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    await transport.installWorker();

    assert.deepEqual(recorder.calls[0], {
        command: "ssh-bin",
        args: [
            "-oBatchMode=yes",
            "-oNumberOfPasswordPrompts=0",
            "-oKbdInteractiveAuthentication=no",
            "-oPasswordAuthentication=no",
            "devbox",
            "--",
            "sh",
            "-lc",
            shellEscape("'/usr/local/bin/devshell-worker' '--version'"),
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
});

test("ssh transport probes remote target before installing default worker", async (t) => {
    const worker = await createDummyWorkerBinary();
    t.after(worker.cleanup);
    const previousWorkerPath =
        process.env.PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH;
    process.env.PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH = worker.path;
    t.after(() => {
        restoreEnv(
            "PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH",
            previousWorkerPath,
        );
    });

    const recorder = createSpawnRecorder((call, child, callIndex) => {
        if (callIndex === 0) {
            closeRecordedChild(child, { stdout: "Darwin\narm64\n" });
            return true;
        }

        if (callIndex === 1) {
            closeRecordedChild(child, { stdout: "/home/dev" });
            return true;
        }

        if (callIndex === 2) {
            closeRecordedChild(child, { stdout: "missing" });
            return true;
        }

        if (callIndex === 3) {
            child.stdin.once("finish", () => {
                closeRecordedChild(child);
            });
            return true;
        }

        if (callIndex === 4) {
            closeRecordedChild(child, { stdout: "running\n" });
            return true;
        }

        return false;
    });
    const transport = new SshExecution({
        command: "ssh-bin devbox",
        spawnFunction: recorder.spawn,
    });

    await transport.installWorker();

    assert.deepEqual(recorder.calls[0], {
        command: "ssh-bin",
        args: [
            "-oBatchMode=yes",
            "-oNumberOfPasswordPrompts=0",
            "-oKbdInteractiveAuthentication=no",
            "-oPasswordAuthentication=no",
            "devbox",
            "--",
            "sh",
            "-lc",
            shellEscape("'sh' '-lc' 'uname -s && uname -m'"),
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(recorder.calls[1], {
        command: "ssh-bin",
        args: [
            "-oBatchMode=yes",
            "-oNumberOfPasswordPrompts=0",
            "-oKbdInteractiveAuthentication=no",
            "-oPasswordAuthentication=no",
            "devbox",
            "--",
            "sh",
            "-lc",
            shellEscape(
                "'sh' '-lc' " + shellEscape('printf %s "${HOME:?HOME is required to install the worker}"'),
            ),
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.equal(recorder.calls[2]?.command, "ssh-bin");
    assert.equal(
        recorder.calls[2]?.args[8]?.includes(
            "/home/dev/.devshell/workers/darwin-arm64/",
        ),
        true,
    );
    assert.equal(recorder.calls[2]?.args[8]?.includes("missing"), true);
    assert.deepEqual(recorder.calls[2]?.options.stdio, [
        "ignore",
        "pipe",
        "pipe",
    ]);
    assert.equal(recorder.calls[3]?.command, "ssh-bin");
    assert.equal(recorder.calls[3]?.args[8]?.includes("tmp_binary_path"), true);
    assert.deepEqual(recorder.calls[3]?.options.stdio, [
        "pipe",
        "pipe",
        "pipe",
    ]);
    assert.deepEqual(recorder.calls[4], {
        command: "ssh-bin",
        args: [
            "-oBatchMode=yes",
            "-oNumberOfPasswordPrompts=0",
            "-oKbdInteractiveAuthentication=no",
            "-oPasswordAuthentication=no",
            "devbox",
            "--",
            "sh",
            "-lc",
            shellEscape(
                "'/home/dev/.devshell/bin/devshell-worker' '--version'",
            ),
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(
        Buffer.concat(recorder.children[3]?.stdinChunks ?? []),
        worker.contents,
    );
});

test("ssh transport reuses a matching remote worker without uploading the binary", async (t) => {
    const worker = await createDummyWorkerBinary();
    t.after(worker.cleanup);
    const previousWorkerPath =
        process.env.PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH;
    process.env.PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH = worker.path;
    t.after(() => {
        restoreEnv(
            "PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH",
            previousWorkerPath,
        );
    });

    const recorder = createSpawnRecorder((_call, child, callIndex) => {
        if (callIndex === 0) {
            closeRecordedChild(child, { stdout: "Darwin\narm64\n" });
            return true;
        }
        if (callIndex === 1) {
            closeRecordedChild(child, { stdout: "/home/dev" });
            return true;
        }
        if (callIndex === 2) {
            closeRecordedChild(child, { stdout: "ready" });
            return true;
        }

        closeRecordedChild(child, { stdout: "running\n" });
        return true;
    });
    const transport = new SshExecution({
        command: "ssh-bin devbox",
        spawnFunction: recorder.spawn,
    });

    await transport.installWorker();

    assert.equal(recorder.calls.length, 4);
    assert.deepEqual(recorder.calls[2]?.options.stdio, [
        "ignore",
        "pipe",
        "pipe",
    ]);
    assert.equal(recorder.calls[2]?.args[8]?.includes("ready"), true);
    assert.equal(
        Buffer.concat(recorder.children[2]?.stdinChunks ?? []).length,
        0,
    );
    assert.equal(
        recorder.calls.some((call) =>
            call.args.some((arg) => arg.includes("tmp_binary_path")),
        ),
        false,
    );
});

test("remote installer surfaces missing target-specific asset as structured error", async () => {
    const installer = new WorkerInstallerRemote({
        provider: "ssh",
        connection: {
            async runCommand(operation) {
                assert.equal(operation, "probeTarget");
                return { exitCode: 0, stdout: "Darwin\narm64\n", stderr: "" };
            },
            async openChannel() { throw new Error("must not open channel when asset resolution fails"); },
        },
        resolver: {
            async resolve() {
                throw createRemoteError({
                    code: runtimeErrorCodes.workerAssetUnavailable,
                    details: {
                        searchedPaths: [],
                        targetKey: "darwin-arm64",
                    },
                    message:
                        "Worker asset is unavailable for target darwin-arm64.",
                    retryable: false,
                });
            },
        } as never,

    });

    await assert.rejects(
        installer.ensure("devshell-worker"),
        (error: unknown) => {
            assert.ok(typeof error === "object" && error !== null);
            assert.equal(
                (error as { code?: string }).code,
                "core.workerAssetUnavailable",
            );
            assert.equal(
                (error as { details?: Record<string, unknown> }).details
                    ?.targetKey,
                "darwin-arm64",
            );
            return true;
        },
    );
});

test("ssh transport reinstalls default worker when target asset changes", async (t) => {
    const firstWorker = await createDummyWorkerBinary("first");
    const secondWorker = await createDummyWorkerBinary("second");
    t.after(firstWorker.cleanup);
    t.after(secondWorker.cleanup);

    const previousWorkerPath =
        process.env.PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH;
    process.env.PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH = firstWorker.path;
    t.after(() => {
        restoreEnv(
            "PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH",
            previousWorkerPath,
        );
    });

    const recorder = createSpawnRecorder((_call, child, callIndex) => {
        if (callIndex === 0 || callIndex === 5) {
            closeRecordedChild(child, { stdout: "Darwin\narm64\n" });
            return true;
        }

        if (callIndex === 1) {
            closeRecordedChild(child, { stdout: "/home/dev" });
            return true;
        }

        if (callIndex === 2 || callIndex === 6) {
            closeRecordedChild(child, { stdout: "missing" });
            return true;
        }

        if (callIndex === 3 || callIndex === 7) {
            child.stdin.once("finish", () => {
                closeRecordedChild(child);
            });
            return true;
        }

        closeRecordedChild(child);
        return true;
    });
    const transport = new SshExecution({
        command: "ssh-bin devbox",
        spawnFunction: recorder.spawn,
    });

    await transport.installWorker();
    process.env.PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH = secondWorker.path;
    await transport.installWorker();

    assert.equal(
        Buffer.concat(recorder.children[3]?.stdinChunks ?? []).equals(
            firstWorker.contents,
        ),
        true,
    );
    assert.equal(
        Buffer.concat(recorder.children[7]?.stdinChunks ?? []).equals(
            secondWorker.contents,
        ),
        true,
    );
    assert.notEqual(recorder.calls[3]?.args[8], recorder.calls[7]?.args[8]);
});

test("ssh transport appends interactive-auth hint when batch mode authentication fails", async () => {
    const recorder = createSpawnRecorder((_call, child) => {
        closeRecordedChild(child, {
            code: 255,
            stderr: "Permission denied (publickey,password).\n",
        });
        return true;
    });
    const transport = new SshExecution({
        command: "ssh demo",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    const result = await transport.runWorkerCommand("status", {
        instanceName: "demo-ssh",
    });

    assert.equal(result.exitCode, 255);
    assert.match(
        result.stderr,
        /requires interactive authentication or host confirmation/u,
    );
    assert.equal(
        result.details?.stderrTail?.includes(
            "requires interactive authentication or host confirmation",
        ),
        true,
    );
});

test("ssh transport interactive start establishes a reusable control socket", async () => {
    const outputs: string[] = [];
    const recorder = createSpawnRecorder((_call, child, callIndex) => {
        if (callIndex === 0) {
            closeRecordedChild(child, { stdout: "Password: " });
            return true;
        }

        closeRecordedChild(child);
        return true;
    });
    const transport = new SshExecution({
        command: "ssh-bin devbox",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    const startResult = await transport.runWorkerCommand(
        "start",
        { instanceName: "demo-ssh" },
        {
            async readInput() {
                return undefined;
            },
            async writeOutput(chunk: string) {
                outputs.push(chunk);
            },
        },
    );
    const channel = await transport.connectChannel({
        instanceName: "demo-ssh",
    });
    channel.close();

    assert.equal(startResult.exitCode, 0);
    assert.equal(outputs.join(""), "Password: ");
    assert.equal(recorder.calls[0]?.command, "script");
    assert.equal(recorder.calls[0]?.args[0], "-qefc");
    assert.match(
        String(recorder.calls[0]?.args[1] ?? ""),
        /-oControlMaster=auto/u,
    );
    assert.match(
        String(recorder.calls[0]?.args[1] ?? ""),
        /-oControlPersist=600/u,
    );

    const controlPath = String(
        recorder.calls[1]?.args.find((arg) =>
            arg.startsWith("-oControlPath="),
        ) ?? "",
    ).slice("-oControlPath=".length);
    assert.match(controlPath, /pds-ssh-/u);
    assert.deepEqual(recorder.calls[1], {
        command: "ssh-bin",
        args: [
            "-oBatchMode=yes",
            "-oNumberOfPasswordPrompts=0",
            "-oKbdInteractiveAuthentication=no",
            "-oPasswordAuthentication=no",
            `-oControlPath=${controlPath}`,
            "-oControlMaster=auto",
            "-oControlPersist=600",
            "devbox",
            "--",
            "sh",
            "-lc",
            shellEscape(
                "'/usr/local/bin/devshell-worker' 'start' '--instance' 'demo-ssh'",
            ),
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(recorder.calls[2], {
        command: "ssh-bin",
        args: [
            "-oBatchMode=yes",
            "-oNumberOfPasswordPrompts=0",
            "-oKbdInteractiveAuthentication=no",
            "-oPasswordAuthentication=no",
            `-oControlPath=${controlPath}`,
            "-oControlMaster=auto",
            "-oControlPersist=600",
            "devbox",
            "--",
            "sh",
            "-lc",
            shellEscape(
                "'/usr/local/bin/devshell-worker' 'transport' '--instance' 'demo-ssh'",
            ),
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["pipe", "pipe", "pipe"],
        },
    });
});

test("docker transport builds exec command", async () => {
    const recorder = createSpawnRecorder((call, child, callIndex) => {
        if (callIndex === 0) {
            closeRecordedChild(child, { stdout: "running\n" });
            return true;
        }

        return false;
    });
    const transport = createContainerRuntime("docker", {
        container: createManagedContainerConfig(),
        binary: "docker-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    const result = await transport.runWorkerCommand("logs", {
        instanceName: "task-3-docker",
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(recorder.calls[0], {
        command: "docker-bin",
        args: [
            "inspect",
            "--type",
            "container",
            "--format",
            "{{.State.Status}}",
            "worker-container",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(recorder.calls[1], {
        command: "docker-bin",
        args: [
            "exec",
            "-i",
            "worker-container",
            "/usr/local/bin/devshell-worker",
            "logs",
            "--instance",
            "task-3-docker",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
});

test("docker transport runs installWorker probe via exec", async () => {
    const recorder = createSpawnRecorder((call, child, callIndex) => {
        if (callIndex === 0) {
            closeRecordedChild(child, { stdout: "running\n" });
            return true;
        }

        return false;
    });
    const transport = createContainerRuntime("docker", {
        container: createManagedContainerConfig(),
        binary: "docker-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    await transport.installWorker();

    assert.deepEqual(recorder.calls[0], {
        command: "docker-bin",
        args: [
            "inspect",
            "--type",
            "container",
            "--format",
            "{{.State.Status}}",
            "worker-container",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(recorder.calls[1], {
        command: "docker-bin",
        args: [
            "exec",
            "-i",
            "worker-container",
            "/usr/local/bin/devshell-worker",
            "--version",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
});

test("docker transport installs default worker before exec command", async (t) => {
    const worker = await createDummyWorkerBinary();
    t.after(worker.cleanup);
    const previousWorkerPath =
        process.env.PORTABLE_DEVSHELL_WORKER_LINUX_ARM64_PATH;
    process.env.PORTABLE_DEVSHELL_WORKER_LINUX_ARM64_PATH = worker.path;
    t.after(() => {
        restoreEnv(
            "PORTABLE_DEVSHELL_WORKER_LINUX_ARM64_PATH",
            previousWorkerPath,
        );
    });

    const recorder = createSpawnRecorder((_call, child, callIndex) => {
        if (callIndex === 0) {
            closeRecordedChild(child, { stdout: "running\n" });
            return true;
        }

        if (callIndex === 1) {
            closeRecordedChild(child, { stdout: "Linux\naarch64\n" });
            return true;
        }

        if (callIndex === 2) {
            closeRecordedChild(child, { stdout: "/home/dev" });
            return true;
        }

        if (callIndex === 3) {
            closeRecordedChild(child, { stdout: "missing" });
            return true;
        }

        if (callIndex === 4) {
            child.stdin.once("finish", () => {
                closeRecordedChild(child);
            });
            return true;
        }

        return false;
    });
    const transport = createContainerRuntime("docker", {
        container: createManagedContainerConfig(),
        binary: "docker-bin",
        spawnFunction: recorder.spawn,
    });

    const result = await transport.runWorkerCommand("logs", {
        instanceName: "task-3-docker",
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(recorder.calls[0], {
        command: "docker-bin",
        args: [
            "inspect",
            "--type",
            "container",
            "--format",
            "{{.State.Status}}",
            "worker-container",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(recorder.calls[1], {
        command: "docker-bin",
        args: [
            "exec",
            "-i",
            "worker-container",
            "sh",
            "-lc",
            "uname -s && uname -m",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(recorder.calls[2], {
        command: "docker-bin",
        args: [
            "exec",
            "-i",
            "worker-container",
            "sh",
            "-lc",
            'printf %s "${HOME:?HOME is required to install the worker}"',
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.equal(
        recorder.calls[3]?.args[5]?.includes(
            "/home/dev/.devshell/workers/linux-arm64/",
        ),
        true,
    );
    assert.deepEqual(recorder.calls[3]?.options.stdio, [
        "ignore",
        "pipe",
        "pipe",
    ]);
    assert.equal(
        recorder.calls[4]?.args[5]?.includes('cat > "$tmp_binary_path"'),
        true,
    );
    assert.deepEqual(recorder.calls[4]?.options.stdio, [
        "pipe",
        "pipe",
        "pipe",
    ]);
    assert.deepEqual(recorder.calls[5], {
        command: "docker-bin",
        args: [
            "exec",
            "-i",
            "worker-container",
            "/home/dev/.devshell/bin/devshell-worker",
            "logs",
            "--instance",
            "task-3-docker",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(
        Buffer.concat(recorder.children[4]?.stdinChunks ?? []),
        worker.contents,
    );
});

test("podman transport builds exec command", async () => {
    const recorder = createSpawnRecorder((call, child, callIndex) => {
        if (callIndex === 0) {
            closeRecordedChild(child, { stdout: "running\n" });
            return true;
        }

        return false;
    });
    const transport = createContainerRuntime("podman", {
        container: createManagedContainerConfig(),
        binary: "podman-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    const result = await transport.runWorkerCommand("stop", {
        instanceName: "task-3-podman",
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(recorder.calls[0], {
        command: "podman-bin",
        args: [
            "inspect",
            "--type",
            "container",
            "--format",
            "{{.State.Status}}",
            "worker-container",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(recorder.calls[1], {
        command: "podman-bin",
        args: [
            "exec",
            "-i",
            "worker-container",
            "/usr/local/bin/devshell-worker",
            "stop",
            "--instance",
            "task-3-podman",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(recorder.calls[2], {
        command: "podman-bin",
        args: ["stop", "worker-container"],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
});

test("podman transport preserves provider storage environment and forwards worker environment", async () => {
    const recorder = createSpawnRecorder((call, child, callIndex) => {
        if (callIndex === 0) {
            closeRecordedChild(child, { stdout: "running\n" });
            return true;
        }
        return false;
    });
    const transport = createContainerRuntime("podman", {
        container: createManagedContainerConfig(),
        binary: "podman-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });
    const previousHome = process.env.HOME;
    const previousPath = process.env.PATH;
    const previousRuntime = process.env.XDG_RUNTIME_DIR;
    process.env.HOME = "/control/home";
    process.env.PATH = "/provider/bin";
    process.env.XDG_RUNTIME_DIR = "/control/runtime";

    try {
        await transport.runWorkerCommand("stop", {
            env: {
                DEVSHELL_WORKER_INTERNAL_SECURITY_MODE: "workspace",
                DEVSHELL_WORKER_SECURITY_MODE: "workspace",
                FOO: "bar",
            },
            instanceName: "task-3-podman",
        });
    } finally {
        restoreEnv("HOME", previousHome);
        restoreEnv("PATH", previousPath);
        restoreEnv("XDG_RUNTIME_DIR", previousRuntime);
    }

    const exec = recorder.calls[1];
    assert.ok(exec);
    assert.deepEqual(exec.args.slice(0, 7), [
        "exec",
        "-i",
        "-e",
        "DEVSHELL_WORKER_SECURITY_MODE",
        "-e",
        "FOO",
        "worker-container",
    ]);
    assert.equal(
        exec.args.includes("DEVSHELL_WORKER_INTERNAL_SECURITY_MODE"),
        false,
    );
    assert.equal(exec.options.env?.HOME, "/control/home");
    assert.equal(exec.options.env?.PATH, "/provider/bin");
    assert.equal(exec.options.env?.XDG_RUNTIME_DIR, "/control/runtime");
    assert.equal(exec.options.env?.FOO, "bar");
    assert.equal(exec.options.env?.DEVSHELL_WORKER_SECURITY_MODE, "workspace");
});

test("Windows container provider environment canonicalizes reserved keys case-insensitively", () => {
    const environment = createContainerWorkerEnvironment({
        env: { FOO: "bar" },
        platform: "win32",
        processEnvironment: {
            HOME: "C:\\Users\\runner",
            Path: "C:\\provider\\bin",
            Xdg_Runtime_Dir: "C:\\runtime",
        },
        provider: "podman",
    });

    assert.equal(environment.processEnv?.PATH, "C:\\provider\\bin");
    assert.equal(environment.processEnv?.XDG_RUNTIME_DIR, "C:\\runtime");
    assert.equal(environment.processEnv?.Path, undefined);
    assert.equal(environment.processEnv?.Xdg_Runtime_Dir, undefined);
    assert.equal(environment.processEnv?.FOO, "bar");
    assert.throws(
        () =>
            createContainerWorkerEnvironment({
                env: { path: "C:\\override" },
                platform: "win32",
                processEnvironment: {},
                provider: "podman",
            }),
        /cannot override provider-reserved variables: PATH/u,
    );
});

test("podman transport rejects provider-reserved instance environment before provisioning", async () => {
    const recorder = createSpawnRecorder();
    const transport = createContainerRuntime("podman", {
        container: createManagedContainerConfig(),
        binary: "podman-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    await assert.rejects(
        transport.runWorkerCommand("start", {
            env: { HOME: "/worker/home", PATH: "/worker/bin" },
            instanceName: "task-3-podman",
        }),
        (error: unknown) => {
            assert.equal(
                (error as { code?: string }).code,
                "core.providerFailed",
            );
            assert.match(String((error as Error).message), /HOME, PATH/u);
            return true;
        },
    );
    assert.equal(recorder.calls.length, 0);
    await assert.rejects(
        transport.connectChannel({ env: { HOME: "/worker/home" }, instanceName: "task-3-podman" }),
        { code: runtimeErrorCodes.providerFailed },
    );
    assert.equal(recorder.calls.length, 0);
});

test("podman transport runs installWorker probe via exec", async () => {
    const recorder = createSpawnRecorder((call, child, callIndex) => {
        if (callIndex === 0) {
            closeRecordedChild(child, { stdout: "running\n" });
            return true;
        }

        return false;
    });
    const transport = createContainerRuntime("podman", {
        container: createManagedContainerConfig(),
        binary: "podman-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    await transport.installWorker();

    assert.deepEqual(recorder.calls[0], {
        command: "podman-bin",
        args: [
            "inspect",
            "--type",
            "container",
            "--format",
            "{{.State.Status}}",
            "worker-container",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(recorder.calls[1], {
        command: "podman-bin",
        args: [
            "exec",
            "-i",
            "worker-container",
            "/usr/local/bin/devshell-worker",
            "--version",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
});

test("podman transport installs default worker before spawning rpc", async (t) => {
    const worker = await createDummyWorkerBinary();
    t.after(worker.cleanup);
    const previousWorkerPath =
        process.env.PORTABLE_DEVSHELL_WORKER_LINUX_ARM64_PATH;
    process.env.PORTABLE_DEVSHELL_WORKER_LINUX_ARM64_PATH = worker.path;
    t.after(() => {
        restoreEnv(
            "PORTABLE_DEVSHELL_WORKER_LINUX_ARM64_PATH",
            previousWorkerPath,
        );
    });

    const recorder = createSpawnRecorder((_call, child, callIndex) => {
        if (callIndex === 0) {
            closeRecordedChild(child, { stdout: "running\n" });
            return true;
        }

        if (callIndex === 1) {
            closeRecordedChild(child, { stdout: "Linux\naarch64\n" });
            return true;
        }

        if (callIndex === 2) {
            closeRecordedChild(child, { stdout: "/home/dev" });
            return true;
        }

        if (callIndex === 3) {
            closeRecordedChild(child, { stdout: "missing" });
            return true;
        }

        if (callIndex === 4) {
            child.stdin.once("finish", () => {
                closeRecordedChild(child);
            });
            return true;
        }

        return false;
    });
    const transport = createContainerRuntime("podman", {
        container: createManagedContainerConfig(),
        binary: "podman-bin",
        spawnFunction: recorder.spawn,
    });

    const channel = await transport.connectChannel({
        instanceName: "task-3-podman",
    });
    t.after(() => channel.close());
    assert.deepEqual(recorder.calls[0], {
        command: "podman-bin",
        args: [
            "inspect",
            "--type",
            "container",
            "--format",
            "{{.State.Status}}",
            "worker-container",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(recorder.calls[1], {
        command: "podman-bin",
        args: [
            "exec",
            "-i",
            "worker-container",
            "sh",
            "-lc",
            "uname -s && uname -m",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.deepEqual(recorder.calls[2], {
        command: "podman-bin",
        args: [
            "exec",
            "-i",
            "worker-container",
            "sh",
            "-lc",
            'printf %s "${HOME:?HOME is required to install the worker}"',
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["ignore", "pipe", "pipe"],
        },
    });
    assert.equal(
        recorder.calls[3]?.args[5]?.includes(
            "/home/dev/.devshell/workers/linux-arm64/",
        ),
        true,
    );
    assert.deepEqual(recorder.calls[3]?.options.stdio, [
        "ignore",
        "pipe",
        "pipe",
    ]);
    assert.equal(
        recorder.calls[4]?.args[5]?.includes('cat > "$tmp_binary_path"'),
        true,
    );
    assert.deepEqual(recorder.calls[4]?.options.stdio, [
        "pipe",
        "pipe",
        "pipe",
    ]);
    assert.deepEqual(recorder.calls[5], {
        command: "podman-bin",
        args: [
            "exec",
            "-i",
            "worker-container",
            "/home/dev/.devshell/bin/devshell-worker",
            "transport",
            "--instance",
            "task-3-podman",
        ],
        options: {
            cwd: resolveStableWorkerProcessWorkingDirectory(),
            env: undefined,
            stdio: ["pipe", "pipe", "pipe"],
        },
    });
    assert.deepEqual(
        Buffer.concat(recorder.children[4]?.stdinChunks ?? []),
        worker.contents,
    );
    channel.close();
});

test("docker transport creates and starts managed containers before starting the worker", async () => {
    const recorder = createSpawnRecorder((call, child, callIndex) => {
        if (callIndex === 0) {
            closeRecordedChild(child, {
                stderr: "No such container\n",
                code: 1,
            });
            return true;
        }

        return false;
    });
    const transport = createContainerRuntime("docker", {
        container: {
            containerName: "worker-container",
            image: "archlinux:latest",
            mode: "preset",
            preset: "arch",
        },
        binary: "docker-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    const result = await transport.runWorkerCommand("start", {
        instanceName: "task-3-docker",
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(recorder.calls[0]?.args, [
        "inspect",
        "--type",
        "container",
        "--format",
        "{{.State.Status}}",
        "worker-container",
    ]);
    assert.deepEqual(recorder.calls[1]?.args.slice(0, 3), [
        "create",
        "--name",
        "worker-container",
    ]);
    assert.equal(
        recorder.calls[1]?.args.includes("/workspace:/workspace:rw"),
        false,
    );
    assert.equal(recorder.calls[1]?.args.includes("archlinux:latest"), true);
    assert.deepEqual(recorder.calls[2]?.args, ["start", "worker-container"]);
    assert.deepEqual(recorder.calls[3]?.args, [
        "exec",
        "-i",
        "worker-container",
        "/usr/local/bin/devshell-worker",
        "start",
        "--instance",
        "task-3-docker",
    ]);
});

test("managed container retirement removes the devshell-owned container", async () => {
    const recorder = createSpawnRecorder();
    const transport = createContainerRuntime("docker", {
        container: createManagedContainerConfig(),
        binary: "docker-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    await transport.retireProviderResources();

    assert.deepEqual(
        recorder.calls.map((call) => call.args),
        [
            [
                "inspect",
                "--type",
                "container",
                "--format",
                "{{.State.Status}}",
                "worker-container",
            ],
            ["rm", "-f", "worker-container"],
        ],
    );
});

test("dockerfile container mode builds the image before creating the managed container", async () => {
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] === "image" && call.args[1] === "inspect") {
            closeRecordedChild(child, { stderr: "image missing\n", code: 1 });
            return true;
        }

        if (call.args[0] === "inspect" && call.args[1] === "--type") {
            closeRecordedChild(child, {
                stderr: "No such container\n",
                code: 1,
            });
            return true;
        }

        return false;
    });
    const transport = createContainerRuntime("docker", {
        container: {
            build: {
                context: "/project",
                dockerfile: "/project/Containerfile",
                tag: "devshell-test:latest",
            },
            containerName: "dockerfile-container",
            mode: "dockerfile",
        },
        binary: "docker-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    await transport.runWorkerCommand("start", {
        instanceName: "task-3-dockerfile",
    });

    assert.deepEqual(
        recorder.calls.map((call) => call.args),
        [
            ["image", "inspect", "devshell-test:latest"],
            [
                "build",
                "-t",
                "devshell-test:latest",
                "-f",
                "/project/Containerfile",
                "/project",
            ],
            [
                "inspect",
                "--type",
                "container",
                "--format",
                "{{.State.Status}}",
                "dockerfile-container",
            ],
            [
                "create",
                "--name",
                "dockerfile-container",
                "devshell-test:latest",
                "sh",
                "-lc",
                "trap 'exit 0' TERM INT; while :; do sleep 2147483647; done",
            ],
            ["start", "dockerfile-container"],
            [
                "exec",
                "-i",
                "dockerfile-container",
                "/usr/local/bin/devshell-worker",
                "start",
                "--instance",
                "task-3-dockerfile",
            ],
        ],
    );
});

test("compose container mode starts the configured service and executes the worker through compose", async () => {
    const recorder = createSpawnRecorder();
    const transport = createContainerRuntime("docker", {
        container: {
            compose: {
                file: "/project/compose.yaml",
                projectName: "devshell-test",
                service: "workspace",
            },
            mode: "compose",
        },
        binary: "docker-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    await transport.runWorkerCommand("start", {
        instanceName: "task-3-compose",
    });

    assert.deepEqual(
        recorder.calls.map((call) => call.args),
        [
            [
                "compose",
                "-f",
                "/project/compose.yaml",
                "-p",
                "devshell-test",
                "ps",
                "-q",
                "workspace",
            ],
            [
                "compose",
                "-f",
                "/project/compose.yaml",
                "-p",
                "devshell-test",
                "up",
                "-d",
                "workspace",
            ],
            [
                "compose",
                "-f",
                "/project/compose.yaml",
                "-p",
                "devshell-test",
                "exec",
                "-T",
                "workspace",
                "/usr/local/bin/devshell-worker",
                "start",
                "--instance",
                "task-3-compose",
            ],
        ],
    );
});

test("container retirement leaves compose and user-owned stopped containers intact", async () => {
    const composeRecorder = createSpawnRecorder();
    const compose = createContainerRuntime("docker", {
        container: {
            compose: {
                file: "/project/compose.yaml",
                projectName: "devshell-test",
                service: "workspace",
            },
            mode: "compose",
        },
        binary: "docker-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: composeRecorder.spawn,
    });
    const adoptedRecorder = createSpawnRecorder();
    const adopted = createContainerRuntime("podman", {
        container: {
            adoptLifecycle: true,
            containerName: "user-container",
            mode: "existingStoppedContainer",
        },
        binary: "podman-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: adoptedRecorder.spawn,
    });

    await compose.retireProviderResources();
    await adopted.retireProviderResources();

    assert.deepEqual(composeRecorder.calls, []);
    assert.deepEqual(adoptedRecorder.calls, []);
});

test("runtime retirement temporarily starts and restores an adopted stopped container", async () => {
    let status = "stopped";
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] === "inspect") {
            closeRecordedChild(child, { stdout: existingInspect(status) });
            return true;
        }
        if (call.args[0] === "start") status = "running";
        if (call.args[0] === "stop") status = "stopped";
        return false;
    });
    const transport = createContainerRuntime("podman", {
        container: { adoptLifecycle: true, containerName: "user-container", mode: "existingStoppedContainer" },
        binary: "podman-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });
    assert.equal((await transport.runWorkerCommand("retire", { instanceName: "task-3-adopted" })).exitCode, 0);
    assert.equal(status, "stopped");
    assert.deepEqual(recorder.calls.map((call) => call.args), [
        ["inspect", "--type", "container", "user-container"],
        ["start", existingId],
        ["inspect", "--type", "container", existingId],
        ["exec", "-i", existingId, "/usr/local/bin/devshell-worker", "retire", "--instance", "task-3-adopted"],
        ["inspect", "--type", "container", "user-container"],
        ["stop", existingId],
        ["inspect", "--type", "container", existingId],
    ]);
});

test("runtime retirement temporarily starts and restores a stopped compose service", async () => {
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args.includes("-a") && call.args.includes("ps")) {
            closeRecordedChild(child, { stdout: "compose-container-id\n" });
            return true;
        }
        return false;
    });
    const transport = createContainerRuntime("docker", {
        container: {
            compose: {
                file: "/project/compose.yaml",
                projectName: "devshell-test",
                service: "workspace",
            },
            mode: "compose",
        },
        binary: "docker-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    const result = await transport.runWorkerCommand("retire", {
        instanceName: "task-3-compose",
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(
        recorder.calls.map((call) => call.args),
        [
            [
                "compose",
                "-f",
                "/project/compose.yaml",
                "-p",
                "devshell-test",
                "ps",
                "-q",
                "workspace",
            ],
            [
                "compose",
                "-f",
                "/project/compose.yaml",
                "-p",
                "devshell-test",
                "ps",
                "-a",
                "-q",
                "workspace",
            ],
            [
                "compose",
                "-f",
                "/project/compose.yaml",
                "-p",
                "devshell-test",
                "start",
                "workspace",
            ],
            [
                "compose",
                "-f",
                "/project/compose.yaml",
                "-p",
                "devshell-test",
                "exec",
                "-T",
                "workspace",
                "/usr/local/bin/devshell-worker",
                "retire",
                "--instance",
                "task-3-compose",
            ],
            [
                "compose",
                "-f",
                "/project/compose.yaml",
                "-p",
                "devshell-test",
                "stop",
                "workspace",
            ],
        ],
    );
});

test("existing image container mode creates a dedicated managed container", async () => {
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] === "inspect") {
            closeRecordedChild(child, {
                stderr: "No such container\n",
                code: 1,
            });
            return true;
        }

        return false;
    });
    const transport = createContainerRuntime("podman", {
        container: {
            containerName: "existing-image-container",
            image: "registry.example/devshell:latest",
            mode: "existingImage",
        },
        binary: "podman-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    await transport.runWorkerCommand("start", {
        instanceName: "task-3-existing-image",
    });

    assert.deepEqual(recorder.calls[1]?.args.slice(0, 4), [
        "create",
        "--name",
        "existing-image-container",
        "--userns=keep-id",
    ]);
    assert.equal(
        recorder.calls[1]?.args.includes("registry.example/devshell:latest"),
        true,
    );
    assert.equal(
        recorder.calls[1]?.args.includes("/workspace:/workspace:rw"),
        false,
    );
    assert.deepEqual(recorder.calls[2]?.args, [
        "start",
        "existing-image-container",
    ]);
    assert.deepEqual(recorder.calls[3]?.args.slice(0, 3), [
        "exec",
        "-i",
        "existing-image-container",
    ]);
});

test("managed container uses an explicit workspace mount without adding a duplicate", async () => {
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] === "inspect") {
            closeRecordedChild(child, {
                stderr: "No such container\n",
                code: 1,
            });
            return true;
        }
        return false;
    });
    const transport = createContainerRuntime("podman", {
        container: {
            containerName: "mounted-container",
            image: "registry.example/devshell:latest",
            mode: "existingImage",
            mounts: [
                { mode: "ro", source: "/host/project", target: "/workspace" },
            ],
        },
        binary: "podman-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    await transport.runWorkerCommand("start", {
        instanceName: "task-3-mounted-image",
    });

    assert.equal(
        recorder.calls[1]?.args.filter((arg) => arg.endsWith(":/workspace:rw"))
            .length,
        0,
    );
    assert.equal(
        recorder.calls[1]?.args.filter(
            (arg) => arg === "/host/project:/workspace:ro",
        ).length,
        1,
    );
});

test("existing stopped container mode adopts and restores the configured lifecycle", async () => {
    let status = "stopped";
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] === "inspect") {
            closeRecordedChild(child, { stdout: existingInspect(status) });
            return true;
        }
        if (call.args[0] === "start") status = "running";
        if (call.args[0] === "stop") status = "stopped";
        return false;
    });
    const transport = createContainerRuntime("podman", {
        container: { adoptLifecycle: true, containerName: "adopted-container", mode: "existingStoppedContainer" },
        binary: "podman-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });
    await transport.runWorkerCommand("start", { instanceName: "task-3-adopted" });
    await transport.runWorkerCommand("stop", { instanceName: "task-3-adopted" });
    assert.equal(status, "stopped");
    assert.deepEqual(recorder.calls.map((call) => call.args), [
        ["inspect", "--type", "container", "adopted-container"],
        ["start", existingId],
        ["inspect", "--type", "container", existingId],
        ["exec", "-i", existingId, "/usr/local/bin/devshell-worker", "start", "--instance", "task-3-adopted"],
        ["inspect", "--type", "container", "adopted-container"],
        ["exec", "-i", existingId, "/usr/local/bin/devshell-worker", "stop", "--instance", "task-3-adopted"],
        ["inspect", "--type", "container", "adopted-container"],
        ["stop", existingId],
        ["inspect", "--type", "container", existingId],
    ]);
});

test("podman transport rejects already running existing stopped containers", async () => {
    const recorder = createSpawnRecorder((call, child, callIndex) => {
        if (callIndex === 0) {
            closeRecordedChild(child, { stdout: existingInspect("running") });
            return true;
        }

        return false;
    });
    const transport = createContainerRuntime("podman", {
        container: {
            adoptLifecycle: true,
            containerName: "worker-container",
            mode: "existingStoppedContainer",
        },
        binary: "podman-bin",
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    await assert.rejects(
        transport.runWorkerCommand("start", { instanceName: "task-3-podman" }),
        /Running container attach is not a supported instance mode/u,
    );
});

test("dockerfile transport reuses an existing image without building or recreating its container", async () => {
    const recorder = createSpawnRecorder((call, child) => {
        closeRecordedChild(child, { stdout: call.args[0] === "inspect" ? "running\n" : "" });
        return true;
    });
    const transport = createContainerRuntime("docker", {
        container: {
            mode: "dockerfile",
            containerName: "cached-container",
            build: { context: "/project" },
        },
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    const result = await transport.runWorkerCommand("start", { instanceName: "cached" });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(recorder.calls.map(call => call.args), [
        ["image", "inspect", "cached-container:latest"],
        ["inspect", "--type", "container", "--format", "{{.State.Status}}", "cached-container"],
        ["exec", "-i", "cached-container", "/usr/local/bin/devshell-worker", "start", "--instance", "cached"],
    ]);
});

test("dockerfile transport isolates a failed build and retries provisioning on the same runtime", async () => {
    let buildAttempts = 0;
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] === "image") {
            closeRecordedChild(child, { code: 1, stderr: "image missing" });
            return true;
        }
        if (call.args[0] === "build") {
            buildAttempts += 1;
            closeRecordedChild(child, buildAttempts === 1
                ? { code: 17, stderr: "registry temporarily unavailable" }
                : {});
            return true;
        }
        if (call.args[0] === "inspect") {
            closeRecordedChild(child, { code: 1, stderr: "No such container" });
            return true;
        }
        return false;
    });
    const transport = createContainerRuntime("docker", {
        container: {
            mode: "dockerfile",
            containerName: "retry-container",
            build: { context: "/project" },
        },
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    await assert.rejects(transport.runWorkerCommand("start", { instanceName: "retry" }), (error: unknown) => {
        const failure = error as { code: string; details: { operation: string; exitCode: number; stderrTail: string } };
        assert.equal(failure.code, runtimeErrorCodes.providerFailed);
        assert.equal(failure.details.operation, "buildImage");
        assert.equal(failure.details.exitCode, 17);
        assert.equal(failure.details.stderrTail, "registry temporarily unavailable");
        return true;
    });
    assert.deepEqual(recorder.calls.map(call => call.args[0]), ["image", "build"]);

    assert.equal((await transport.runWorkerCommand("start", { instanceName: "retry" })).exitCode, 0);
    assert.deepEqual(recorder.calls.map(call => call.args[0]), [
        "image", "build", "image", "build", "inspect", "create", "start", "exec",
    ]);
});

test("compose transport restores a temporarily started service after a failed worker retirement", async () => {
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args.includes("ps")) {
            closeRecordedChild(child, { stdout: call.args.includes("-a") ? "stopped-service\n" : "" });
            return true;
        }
        if (call.args.includes("exec")) {
            closeRecordedChild(child, { code: 19, stderr: "worker retirement failed" });
            return true;
        }
        return false;
    });
    const transport = createContainerRuntime("docker", {
        container: { mode: "compose", compose: { file: "/project/compose.yaml", service: "workspace" } },
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    const result = await transport.runWorkerCommand("retire", { instanceName: "compose-retry" });
    assert.equal(result.exitCode, 19);
    assert.equal(result.stderr, "worker retirement failed");
    assert.deepEqual(recorder.calls.map(call => call.args.slice(3)), [
        ["ps", "-q", "workspace"],
        ["ps", "-a", "-q", "workspace"],
        ["start", "workspace"],
        ["exec", "-T", "workspace", "/usr/local/bin/devshell-worker", "retire", "--instance", "compose-retry"],
        ["stop", "workspace"],
    ]);
});

test("compose transport does not create a missing service during runtime retirement", async () => {
    const recorder = createSpawnRecorder();
    const transport = createContainerRuntime("docker", {
        container: { mode: "compose", compose: { file: "/project/compose.yaml", service: "workspace" } },
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });

    const result = await transport.runWorkerCommand("retire", { instanceName: "missing" });
    assert.deepEqual(JSON.parse(result.stdout), { retired: false });
    assert.deepEqual(recorder.calls.map(call => call.args.slice(3)), [
        ["ps", "-q", "workspace"], ["ps", "-a", "-q", "workspace"],
    ]);
});

test("adopted container retirement after runtime reconstruction preserves an already running container", async () => {
    let status = "exited";
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] === "inspect") {
            closeRecordedChild(child, { stdout: existingInspect(status) });
            return true;
        }
        if (call.args[0] === "start") status = "running";
        return false;
    });
    const root = await createTestTempDirectory("adopted-reconstruction");
    const options = {
        adoption: { databaseFile: join(root, "adoption.sqlite3"), owner: "adopted/config-1" },
        container: { mode: "existingStoppedContainer" as const, containerName: "user-container", adoptLifecycle: true },
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    };
    await createContainerRuntime("podman", options).runWorkerCommand("start", { instanceName: "adopted" });
    recorder.calls.length = 0;

    const restarted = createContainerRuntime("podman", options);
    assert.equal((await restarted.runWorkerCommand("retire", { instanceName: "adopted" })).exitCode, 0);
    await restarted.retireProviderResources();
    assert.deepEqual(recorder.calls.map(call => call.args), [
        ["inspect", "--type", "container", "user-container"],
        ["exec", "-i", existingId, "/usr/local/bin/devshell-worker", "retire", "--instance", "adopted"],
    ]);
});

test("container transport replaces a worker channel after its provider process exits", async () => {
    const recorder = createSpawnRecorder();
    const transport = new ContainerExecution(new ContainerInstall({
        container: createManagedContainerConfig(),
        workerBinary: new WorkerBinary("/worker/bin"),
        binary: "docker",
        provider: "docker",
        spawnFunction: recorder.spawn,
    }));

    const first = await transport.connectChannel({ instanceName: "channel-restart" });
    recorder.children.at(-1)?.emit("exit", 9, null);
    assert.equal(first.closed, true);
    const second = await transport.connectChannel({ instanceName: "channel-restart" });

    assert.notEqual(second, first);
    assert.ok(recorder.calls.at(-1)?.args.includes("transport"));
    second.close();
});

test("container channel closes its child when the caller closes the channel", async () => {
    const recorder = createSpawnRecorder();
    const transport = new ContainerExecution(new ContainerInstall({
        container: createManagedContainerConfig(),
        workerBinary: new WorkerBinary("/worker/bin"),
        binary: "podman",
        provider: "podman",
        spawnFunction: recorder.spawn,
    }));

    const channel = await transport.connectChannel({ instanceName: "channel-cancel" });
    channel.close();
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(channel.closed, true);
    assert.equal(recorder.children.at(-1)?.signalCode, "SIGTERM");
});

test("adopted container can be started and stopped repeatedly within one runtime", async () => {
    let status = "exited";
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] === "inspect") {
            closeRecordedChild(child, { stdout: existingInspect(status) });
            return true;
        }
        if (call.args[0] === "start") status = "running";
        if (call.args[0] === "stop") status = "exited";
        return false;
    });
    const runtime = createContainerRuntime("docker", {
        container: { mode: "existingStoppedContainer", containerName: "cycle", adoptLifecycle: true },
        workerBinary: new WorkerBinary("/worker/bin"),
        spawnFunction: recorder.spawn,
    });

    await runtime.runWorkerCommand("start", { instanceName: "cycle" });
    await runtime.runWorkerCommand("stop", { instanceName: "cycle" });
    await runtime.runWorkerCommand("start", { instanceName: "cycle" });

    assert.deepEqual(recorder.calls.filter((call) => call.args[0] === "start").map((call) => call.args), [
        ["start", existingId], ["start", existingId],
    ]);
    assert.equal(recorder.calls.filter((call) => call.args[0] === "stop").length, 1);
});

test("missing adopted container fails before worker execution", async () => {
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] === "inspect") {
            closeRecordedChild(child, { code: 1, stderr: "No such container" });
            return true;
        }
        return false;
    });
    const runtime = createContainerRuntime("podman", {
        container: { mode: "existingStoppedContainer", containerName: "gone", adoptLifecycle: true },
        workerBinary: new WorkerBinary("/worker/bin"),
        spawnFunction: recorder.spawn,
    });

    await assert.rejects(runtime.runWorkerCommand("start", { instanceName: "missing" }));
    assert.deepEqual(recorder.calls.map((call) => call.args[0]), ["inspect"]);
});

test("rootless podman environment rejects storage and socket overrides before any provider command", async () => {
    const recorder = createSpawnRecorder();
    const transport = createContainerRuntime("podman", {
        container: createManagedContainerConfig(),
        workerBinary: new WorkerBinary("/usr/local/bin/devshell-worker"),
        spawnFunction: recorder.spawn,
    });
    await assert.rejects(transport.runWorkerCommand("start", {
        instanceName: "rootless",
        env: { CONTAINERS_STORAGE_CONF: "/other/storage.conf", CONTAINER_HOST: "unix:///other/podman.sock", XDG_RUNTIME_DIR: "/other/run" },
    }), {
        code: runtimeErrorCodes.providerFailed,
        details: { provider: "podman", environmentKeys: ["CONTAINERS_STORAGE_CONF", "CONTAINER_HOST", "XDG_RUNTIME_DIR"] },
    });
    assert.deepEqual(recorder.calls, []);
});

test(
    "local transport executes frozen devshell-worker lifecycle and Endpoint RPC",
    realWorkerTestOptions(workerBinaryPath),
    async (t) => {
        const homeDirectory = await createTestTempDirectory("core-home");
        const runtimeDirectory = await createTestTempDirectory("core-runtime");
        const instanceName = `task-3-${process.pid}`;
        const env = {
            ...process.env,
            HOME: homeDirectory,
            USERPROFILE: homeDirectory,
            XDG_RUNTIME_DIR: runtimeDirectory,
        };
        const transport = new LocalExecution({
            workerBinary: new WorkerBinary(workerBinaryPath!),
            spawnFunction: nodeSpawn,
        });

        t.after(async () => {
            await transport.runWorkerCommand("stop", { env, instanceName });
            await rm(homeDirectory, { recursive: true, force: true });
            await rm(runtimeDirectory, { recursive: true, force: true });
        });

        await transport.installWorker();

        const startResult = await transport.runWorkerCommand("start", {
            env,
            instanceName,
        });
        assert.equal(startResult.exitCode, 0);
        assert.equal("workspace" in JSON.parse(startResult.stdout), false);

        const statusResult = await transport.runWorkerCommand("status", {
            env,
            instanceName,
        });
        assert.equal(statusResult.exitCode, 0);
        assert.equal(JSON.parse(statusResult.stdout).running, true);

        const logsResult = await transport.runWorkerCommand("logs", {
            env,
            instanceName,
        });
        assert.equal(logsResult.exitCode, 0);

        const connection = new TransportConnection(() => transport.connectChannel({ env, instanceName }));
        const endpoint = new Endpoint({
            host: instanceName,
            connectChannel: (signal) => connection.connect(signal),
        });
        const rpc = new Rpc(
            await endpoint.connect(`${instanceName}-worker`, "core"),
        );
        assert.deepEqual(await rpc.request("worker.ping", {}), { pong: true });
        rpc.close();
        const promotion = new Rpc(await endpoint.connect(`${instanceName}-worker`, "transport"));
        assert.deepEqual(await promotion.request("transport.peer.promote"), { promoted: true });
        promotion.close();
        endpoint.close();
        connection.close();

        const stopResult = await transport.runWorkerCommand("stop", {
            env,
            instanceName,
        });
        assert.equal(stopResult.exitCode, 0);
        assert.equal(JSON.parse(stopResult.stdout).stopped, true);
    },
);

interface RecordedCall {
    command: string;
    args: string[];
    options: {
        cwd?: string;
        env?: NodeJS.ProcessEnv;
        stdio: readonly string[];
    };
}

type SpawnFunctionLike = (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
) => ChildProcess;

interface RecordedChild extends ChildProcess {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    stdinChunks: Buffer[];
}

function restoreEnv(
    name: keyof NodeJS.ProcessEnv,
    value: string | undefined,
): void {
    if (value === undefined) {
        delete process.env[name];
        return;
    }

    process.env[name] = value;
}

function createManagedContainerConfig() {
    return {
        containerName: "worker-container",
        image: "worker-image:latest",
        mode: "existingImage" as const,
    };
}

function createSpawnRecorder(
    onSpawn?: (
        call: RecordedCall,
        child: RecordedChild,
        callIndex: number,
    ) => boolean,
): {
    calls: RecordedCall[];
    children: RecordedChild[];
    spawn: (
        command: string,
        args: readonly string[],
        options: SpawnOptions,
    ) => ChildProcess;
} {
    const calls: RecordedCall[] = [];
    const children: RecordedChild[] = [];

    return {
        calls,
        children,
        spawn(command, args, options) {
            const stdin = new PassThrough();
            const stdout = new PassThrough();
            const stderr = new PassThrough();
            const stdinChunks: Buffer[] = [];
            const originalEnd = stdin.end.bind(stdin);
            const child = new EventEmitter() as RecordedChild;
            let exitCode: number | null = null;
            let signalCode: NodeJS.Signals | null = null;

            child.stdin = stdin;
            child.stdout = stdout;
            child.stderr = stderr;
            Object.defineProperties(child, {
                exitCode: { get: () => exitCode },
                signalCode: { get: () => signalCode },
            });
            child.stdinChunks = stdinChunks;
            stdin.end = ((...args: Parameters<PassThrough["end"]>) => {
                const result = originalEnd(...args);
                setImmediate(() => {
                    stdin.emit("finish");
                });
                return result;
            }) as PassThrough["end"];
            child.kill = (signal?: NodeJS.Signals | number) => {
                setImmediate(() => {
                    signalCode =
                        typeof signal === "string" ? signal : "SIGTERM";
                    stdin.end();
                    stdout.end();
                    stderr.end();
                    child.emit("exit", null, signalCode);
                    child.emit("close", null, signalCode);
                });
                return true;
            };

            calls.push({
                command,
                args: [...args],
                options: {
                    cwd: options.cwd?.toString(),
                    env: options.env,
                    stdio: Array.isArray(options.stdio)
                        ? options.stdio.map((item) => String(item))
                        : [],
                },
            });
            stdin.on("data", (chunk) => {
                stdinChunks.push(
                    Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
                );
            });
            children.push(child);

            const handled =
                onSpawn?.(calls[calls.length - 1]!, child, calls.length - 1) ??
                false;

            if (!handled && options.stdio?.[0] === "ignore") {
                setImmediate(() => {
                    exitCode = 0;
                    stdin.end();
                    stdout.end();
                    stderr.end();
                    child.emit("exit", 0, null);
                    child.emit("close", 0, null);
                });
            }

            return child;
        },
    };
}

async function createDummyWorkerBinary(tag: string = "remote"): Promise<{
    path: string;
    contents: Buffer;
    cleanup: () => Promise<void>;
}> {
    const directory = await createTestTempDirectory("core-worker");
    const path = join(directory, "devshell-worker");
    const contents = Buffer.from(
        `#!/bin/sh\necho remote worker ${tag}\n`,
        "utf8",
    );

    await writeFile(path, contents, { mode: 0o755 });

    return {
        path,
        contents,
        cleanup: async () => {
            await rm(directory, { recursive: true, force: true });
        },
    };
}

async function installedWorkerSha(path: string): Promise<string> {
    if (process.platform === "win32") {
        return createHash("sha256")
            .update(await readFile(path))
            .digest("hex");
    }
    const target = await readlink(path);
    const match = target.match(/[a-f0-9]{64}/u);
    assert.notEqual(
        match,
        null,
        `installed worker symlink does not contain a sha256: ${target}`,
    );
    return match![0];
}

function closeRecordedChild(
    child: RecordedChild,
    options: {
        stdout?: string;
        stderr?: string;
        code?: number;
        signal?: NodeJS.Signals | null;
    } = {},
): void {
    const code = options.code ?? 0;
    const signal = options.signal ?? null;

    setImmediate(() => {
        if (options.stdout !== undefined) {
            child.stdout.write(options.stdout);
        }
        if (options.stderr !== undefined) {
            child.stderr.write(options.stderr);
        }
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", code, signal);
        child.emit("close", code, signal);
    });
}
