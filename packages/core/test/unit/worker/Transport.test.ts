import assert from "node:assert/strict";
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";

import { createContainerWorkerEnvironment } from "../../../src/instance/transport/endpoint/channel/worker/Container.ts";
import { resolveStableWorkerProcessWorkingDirectory } from "../../../src/instance/transport/endpoint/channel/worker/Process.ts";
import { LocalExecution } from "../../../src/instance/runtime/execution/provider/Local.ts";
import { SshExecution } from "../../../src/instance/runtime/execution/provider/Ssh.ts";
import { ContainerExecution } from "../../../src/instance/runtime/execution/provider/Container.ts";
import {
    ContainerInstall,
    type ContainerInstallOptions,
} from "../../../src/instance/runtime/provision/install/provider/Container.ts";
import { WorkerInstallerRemote } from "../../../src/instance/runtime/provision/install/Remote.ts";
import { WorkerBinary } from "../../../src/instance/runtime/Binary.ts";
import { TransportConnection } from "../../../src/instance/transport/endpoint/Connection.ts";
import { createWorkerArtifact } from "../../../src/instance/runtime/execution/capability/artifact/Artifact.ts";
import { WorkerTunnel } from "../../../src/instance/runtime/execution/capability/tunnel/Tunnel.ts";
import { probeLocalWorkerTarget } from "../../../src/instance/runtime/provision/Target.ts";
import { Endpoint, Rpc, createRemoteError, runtimeErrorCodes } from "@portable-devshell/shared";
import {
    realWorkerTestOptions,
    resolveTestWorkerBinary,
} from "../../../../../test/TestPlatformSupport.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";
import { existingId, existingInspect } from "./provision/ExistingHarness.ts";

const DEFAULT_BIN = "/usr/local/bin/devshell-worker";
const WORKER_BIN = "/worker/bin";
const SSH_BATCH_FLAGS = [
    "-oBatchMode=yes",
    "-oNumberOfPasswordPrompts=0",
    "-oKbdInteractiveAuthentication=no",
    "-oPasswordAuthentication=no",
] as const;
const STDIO_CMD = ["ignore", "pipe", "pipe"] as const;
const STDIO_PIPE = ["pipe", "pipe", "pipe"] as const;
const workerBinaryPath = resolveTestWorkerBinary();
const shellEscape = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

const inspectStatusArgs = (name = "worker-container") => [
    "inspect",
    "--type",
    "container",
    "--format",
    "{{.State.Status}}",
    name,
];
const sshExecArgs = (script: string, extraFlags: string[] = []) => [
    ...SSH_BATCH_FLAGS,
    ...extraFlags,
    "devbox",
    "--",
    "sh",
    "-lc",
    shellEscape(script),
];
const expectedCall = (
    command: string,
    args: string[],
    opts?: { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: readonly string[] },
) => ({
    command,
    args,
    options: {
        cwd: opts?.cwd ?? resolveStableWorkerProcessWorkingDirectory(),
        env: opts?.env,
        stdio: opts?.stdio ? [...opts.stdio] : [...STDIO_CMD],
    },
});
const createContainerRuntime = (
    provider: "docker" | "podman",
    options: Omit<ContainerInstallOptions, "binary" | "provider"> & { binary?: string },
) =>
    new ContainerExecution(
        new ContainerInstall({
            ...options,
            binary: options.binary ?? provider,
            provider,
            keepIdUserNamespace: provider === "podman",
        }),
    );
const makeLocal = (spawnFunction: SpawnFunctionLike, worker: string | null = WORKER_BIN) =>
    new LocalExecution({
        ...(worker === null ? {} : { workerBinary: new WorkerBinary(worker) }),
        spawnFunction,
    });
const makeSsh = (
    spawnFunction: SpawnFunctionLike,
    opts: { command?: string; worker?: string | null } = {},
) =>
    new SshExecution({
        command: opts.command ?? "ssh-bin devbox",
        ...(opts.worker === null
            ? {}
            : { workerBinary: new WorkerBinary(opts.worker ?? DEFAULT_BIN) }),
        spawnFunction,
    });
const makeContainer = (
    provider: "docker" | "podman",
    spawnFunction: SpawnFunctionLike,
    opts: {
        adoption?: ContainerInstallOptions["adoption"];
        binary?: string;
        container?: ContainerInstallOptions["container"];
        worker?: string | null;
    } = {},
) =>
    createContainerRuntime(provider, {
        container: opts.container ?? createManagedContainerConfig(),
        ...(opts.binary ? { binary: opts.binary } : {}),
        ...(opts.adoption ? { adoption: opts.adoption } : {}),
        ...(opts.worker === null
            ? {}
            : { workerBinary: new WorkerBinary(opts.worker ?? DEFAULT_BIN) }),
        spawnFunction,
    });
const onRunningInspect = (_c: RecordedCall, child: RecordedChild, i: number) => {
    if (i !== 0) return false;
    closeRecordedChild(child, { stdout: "running\n" });
    return true;
};
const onMissingInspect = (call: RecordedCall, child: RecordedChild) => {
    if (call.args[0] !== "inspect") return false;
    closeRecordedChild(child, { code: 1, stderr: "No such container\n" });
    return true;
};
const makeScriptedRecorder = (
    steps: Record<number, { code?: number; onFinish?: true; stderr?: string; stdout?: string }>,
    fallback?: { stdout?: string },
) =>
    createSpawnRecorder((_call, child, i) => {
        const step = steps[i];
        if (!step) {
            if (!fallback) return false;
            closeRecordedChild(child, fallback);
            return true;
        }
        if (step.onFinish) {
            child.stdin.once("finish", () => closeRecordedChild(child));
        } else {
            closeRecordedChild(child, step);
        }
        return true;
    });
const withTempEnv = async (
    overrides: Record<string, string>,
    fn: () => Promise<void>,
): Promise<void> => {
    const prev = Object.fromEntries(Object.keys(overrides).map((k) => [k, process.env[k]]));
    Object.assign(process.env, overrides);
    try {
        await fn();
    } finally {
        for (const [k, v] of Object.entries(prev)) restoreEnv(k, v);
    }
};
const bindWorkerAssetEnv = async (t: TestContext, envKey: string, tag?: string) => {
    const worker = await createDummyWorkerBinary(tag);
    t.after(worker.cleanup);
    const prev = process.env[envKey];
    process.env[envKey] = worker.path;
    t.after(() => restoreEnv(envKey, prev));
    return worker;
};

function sanitizedWorkerEnv(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    delete env.DEVSHELL_WORKER_INTERNAL_INSTANCE;
    delete env.DEVSHELL_WORKER_INTERNAL_WORKSPACE;
    delete env.DEVSHELL_WORKER_INTERNAL_SECURITY_MODE;
    return env;
}

test("local transport builds start command and transport channel", async () => {
    const recorder = createSpawnRecorder();
    const transport = makeLocal(recorder.spawn);
    const startResult = await transport.runWorkerCommand("start", { instanceName: "task-3-local" });
    const env = sanitizedWorkerEnv();
    const cwd = resolveStableWorkerProcessWorkingDirectory("task-3-local", env);
    assert.equal(startResult.exitCode, 0);
    assert.deepEqual(
        recorder.calls[0],
        expectedCall(WORKER_BIN, ["start", "--instance", "task-3-local"], { cwd, env }),
    );
    const channel = await transport.connectChannel({ instanceName: "task-3-local" });
    assert.deepEqual(
        recorder.calls[1],
        expectedCall(WORKER_BIN, ["transport", "--instance", "task-3-local"], {
            cwd,
            env,
            stdio: STDIO_PIPE,
        }),
    );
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
        for (const dir of [ephemeralCwd, homeWithInstance, bareHome]) {
            await rm(dir, { force: true, recursive: true });
        }
    });

    process.chdir(ephemeralCwd);
    const recorder = createSpawnRecorder();
    const transport = makeLocal(recorder.spawn);
    const envWithInstance = {
        HOME: homeWithInstance,
        PORTABLE_DEVSHELL_HOME: devshellHome,
        USERPROFILE: homeWithInstance,
    };
    const cases = [
        { env: envWithInstance, expected: instanceDir, instanceName: "stable-inst" },
        { env: envWithInstance, expected: devshellHome, instanceName: "not-created-yet" },
        {
            env: {
                HOME: bareHome,
                PORTABLE_DEVSHELL_HOME: join(bareHome, ".devshell"),
                USERPROFILE: bareHome,
            },
            expected: bareHome,
            instanceName: "not-created-yet",
        },
    ];
    for (const [i, tc] of cases.entries()) {
        const ch = await transport.connectChannel({ env: tc.env, instanceName: tc.instanceName });
        assert.equal(recorder.calls[i]?.options.cwd, tc.expected);
        ch.close();
    }
});

test(
    "local transport carries tcp and process streams over the Worker Endpoint",
    realWorkerTestOptions(workerBinaryPath),
    async (t) => {
        assert.ok(workerBinaryPath);
        const homeDirectory = await createTestTempDirectory("transport-frame-home");
        const runtimeDirectory = await createTestTempDirectory("transport-frame-runtime");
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

        const transport = new LocalExecution({ workerBinary: new WorkerBinary(workerBinaryPath) });
        assert.equal(
            (await transport.runWorkerCommand("start", { env, instanceName })).exitCode,
            0,
        );
        const connection = new TransportConnection(() =>
            transport.connectChannel({ env, instanceName }),
        );
        const endpoint = new Endpoint({
            host: instanceName,
            connectChannel: (signal) => connection.connect(signal),
        });
        const services = new WorkerTunnel(endpoint, `${instanceName}-worker`);
        const artifact = createWorkerArtifact(endpoint, `${instanceName}-worker`);
        t.after(async () => {
            endpoint.close();
            connection.close();
            await transport.runWorkerCommand("stop", { env, instanceName });
            await rm(homeDirectory, { force: true, recursive: true });
            await rm(runtimeDirectory, { force: true, recursive: true });
        });

        const tcp = await services.connectTcp({ host: "127.0.0.1", port: address.port });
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
        assert.equal(Buffer.from((await processStream.read()) ?? []).toString(), "frame-process\n");
        assert.equal(await processStream.read(), undefined);

        const artifactBytes = Buffer.alloc(256 * 1024, 0x5a);
        await writeFile(join(homeDirectory, "artifact-source.bin"), artifactBytes);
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
        assert.equal(
            (await artifact.finishArtifactReceive(receive.receiveId)).bytes,
            artifactBytes.byteLength,
        );
        assert.deepEqual(await readFile(join(homeDirectory, "artifact-copy.bin")), artifactBytes);
        await artifact.closeArtifactPayload(payload.payloadId);

        const stalled = await services.execProcess({
            executable: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000)"],
        });
        await stalled.write(Buffer.alloc(2 * 1024 * 1024, 0x61));
        await new Promise((r) => setTimeout(r, 20));

        const responsive = await services.execProcess({
            executable: process.execPath,
            args: ["-e", "process.stdin.pipe(process.stdout)"],
        });
        await responsive.write(Buffer.from("still-responsive\n"));
        await responsive.finish();
        assert.equal(Buffer.from((await responsive.read()) ?? []).toString(), "still-responsive\n");
        assert.equal(await responsive.read(), undefined);
        await stalled.cancel({ message: "test complete" });
    },
);

test("local transport runs installWorker probe", async () => {
    const recorder = createSpawnRecorder();
    await makeLocal(recorder.spawn).installWorker();
    const env = sanitizedWorkerEnv();
    assert.deepEqual(
        recorder.calls[0],
        expectedCall(WORKER_BIN, ["--version"], {
            cwd: resolveStableWorkerProcessWorkingDirectory(undefined, env),
            env,
        }),
    );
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
    const envKey = `PORTABLE_DEVSHELL_WORKER_${target.key.replaceAll("-", "_").toUpperCase()}_PATH`;
    const recorder = createSpawnRecorder();
    const result = await makeLocal(recorder.spawn, null).runWorkerCommand("status", {
        env: { PORTABLE_DEVSHELL_HOME: devshellHome, [envKey]: worker.path },
        instanceName: "custom-home-local",
    });

    assert.equal(result.exitCode, 0);
    const workerSha = sha256(worker.contents);
    const targetAlias = join(
        devshellHome,
        "bin",
        `devshell-worker-${target.key}${target.os === "windows" ? ".exe" : ""}`,
    );
    const executedWorker = recorder.calls[0]?.command;
    assert.equal(typeof executedWorker, "string");
    assert.equal(sha256(await readFile(executedWorker!)), workerSha);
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
    const envKey = `PORTABLE_DEVSHELL_WORKER_${target.key.replaceAll("-", "_").toUpperCase()}_PATH`;
    const oldSha = sha256(oldWorker.contents);
    const newSha = sha256(newWorker.contents);
    let daemonSha = oldSha;
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] !== "status") return false;
        closeRecordedChild(child, {
            stdout: JSON.stringify({
                state: "running",
                workerSha256: daemonSha,
                workspace: "/tmp/workspace",
            }),
        });
        return true;
    });
    const transport = makeLocal(recorder.spawn, null);
    const envFor = (path: string) => ({ PORTABLE_DEVSHELL_HOME: devshellHome, [envKey]: path });
    const targetAlias = join(
        devshellHome,
        "bin",
        `devshell-worker-${target.key}${target.os === "windows" ? ".exe" : ""}`,
    );

    const steps: Array<{
        cmd: "start" | "status";
        daemon?: string;
        expectedArgs?: string[];
        expectedSha?: string;
        path: string;
    }> = [
        { cmd: "status", expectedSha: oldSha, path: oldWorker.path },
        { cmd: "status", expectedArgs: ["status"], expectedSha: oldSha, path: newWorker.path },
        {
            cmd: "start",
            expectedArgs: ["status", "stop", "start"],
            expectedSha: newSha,
            path: newWorker.path,
        },
        { cmd: "start", expectedArgs: ["status", "stop", "start"], path: newWorker.path },
        { cmd: "start", daemon: newSha, expectedArgs: ["status", "start"], path: newWorker.path },
    ];
    for (const step of steps) {
        if (step.daemon) daemonSha = step.daemon;
        recorder.calls.length = 0;
        await transport.runWorkerCommand(step.cmd, {
            instanceName: "local-upgrade",
            env: envFor(step.path),
        });
        if (step.expectedArgs)
            assert.deepEqual(
                recorder.calls.map((c) => c.args[0]),
                step.expectedArgs,
            );
        if (step.expectedSha) assert.equal(await installedWorkerSha(targetAlias), step.expectedSha);
    }
});

test("provider installWorker failures keep diagnostic details across local ssh docker and podman", async () => {
    const cases = [
        {
            build: (s: SpawnFunctionLike) => makeLocal(s),
            expectedCommandPart: WORKER_BIN,
            provider: "local",
        },
        {
            build: (s: SpawnFunctionLike) => makeSsh(s),
            expectedCommandPart: "ssh-bin",
            provider: "ssh",
        },
        {
            build: (s: SpawnFunctionLike) => makeContainer("docker", s, { binary: "docker-bin" }),
            expectedCommandPart: DEFAULT_BIN,
            provider: "docker",
        },
        {
            build: (s: SpawnFunctionLike) => makeContainer("podman", s, { binary: "podman-bin" }),
            expectedCommandPart: DEFAULT_BIN,
            provider: "podman",
        },
    ] as const;

    for (const tc of cases) {
        const recorder = createSpawnRecorder((_call, child, i) => {
            if ((tc.provider === "docker" || tc.provider === "podman") && i === 0) {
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
        await assert.rejects(tc.build(recorder.spawn).installWorker(), (error: unknown) => {
            assert.ok(typeof error === "object" && error !== null);
            assert.equal((error as { code?: string }).code, "core.workerProvisionFailed");
            const d = (error as { details?: Record<string, unknown> }).details;
            assert.deepEqual(
                [
                    d?.provider,
                    d?.operation,
                    d?.exitCode,
                    d?.stderrTail,
                    d?.stdoutTail,
                    d?.causeMessage,
                ],
                [
                    tc.provider,
                    "installWorker",
                    23,
                    "fatal stderr\n",
                    "fatal stdout\n",
                    "fatal stderr\n",
                ],
            );
            assert.match(
                String(d?.commandDisplay ?? ""),
                new RegExp(tc.expectedCommandPart.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
            );
            return true;
        });
    }
});

test("local transport preserves base process env when instance env is provided", async () => {
    const recorder = createSpawnRecorder();
    const transport = makeLocal(recorder.spawn);
    let expectedEnv!: NodeJS.ProcessEnv;
    let expectedCwd!: string;
    await withTempEnv(
        { PATH: "/base/path", HOME: "/base/home", XDG_RUNTIME_DIR: "/base/runtime" },
        async () => {
            expectedEnv = { ...sanitizedWorkerEnv(), FOO: "bar" };
            expectedCwd = resolveStableWorkerProcessWorkingDirectory("task-3-local", expectedEnv);
            await transport.runWorkerCommand("start", {
                env: { FOO: "bar" },
                instanceName: "task-3-local",
            });
        },
    );
    assert.deepEqual(
        recorder.calls[0],
        expectedCall(WORKER_BIN, ["start", "--instance", "task-3-local"], {
            cwd: expectedCwd,
            env: expectedEnv,
        }),
    );
});

test("ssh transport starts the worker without a workspace cwd", async () => {
    const recorder = createSpawnRecorder();
    const result = await makeSsh(recorder.spawn).runWorkerCommand("start", {
        instanceName: "task-3-ssh",
    });
    const args = sshExecArgs(`'${DEFAULT_BIN}' 'start' '--instance' 'task-3-ssh'`);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(recorder.calls[0], expectedCall("ssh-bin", args));
    assert.deepEqual(result.details, {
        command: ["ssh-bin", ...args],
        commandDisplay:
            `ssh-bin ${SSH_BATCH_FLAGS.join(" ")} devbox -- sh -lc ` +
            shellEscape(`'${DEFAULT_BIN}' 'start' '--instance' 'task-3-ssh'`),
        exitCode: 0,
        instance: "task-3-ssh",
        operation: "start",
        provider: "ssh",
    });
});

test("ssh transport preserves provider routing options from ssh.command", async () => {
    const recorder = createSpawnRecorder();
    await makeSsh(recorder.spawn, {
        command: "ssh-bin -J bastion -o 'ProxyCommand=nc -x 127.0.0.1:1080 %h %p' devbox",
    }).runWorkerCommand("status", { instanceName: "routed-ssh" });
    assert.deepEqual(recorder.calls[0]?.args.slice(0, 9), [
        ...SSH_BATCH_FLAGS,
        "-J",
        "bastion",
        "-o",
        "ProxyCommand=nc -x 127.0.0.1:1080 %h %p",
        "devbox",
    ]);
});

test("ssh transport uploads instance environment without replacing the local ssh environment", async () => {
    const recorder = makeScriptedRecorder({ 0: { onFinish: true } });
    const result = await makeSsh(recorder.spawn).runWorkerCommand("start", {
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
    const [upload, start] = recorder.calls;
    assert.ok(upload && start);
    assert.equal(upload.command, "ssh-bin");
    assert.equal(upload.options.env, undefined);
    assert.deepEqual(upload.options.stdio, [...STDIO_PIPE]);
    assert.match(upload.args.at(-1) ?? "", /umask 077; cat > .*portable-devshell-env-/u);
    const uploaded = Buffer.concat(recorder.children[0]?.stdinChunks ?? []).toString("utf8");
    for (const re of [
        /API_TOKEN='remote-secret'/u,
        /DEVSHELL_WORKER_SECURITY_MODE='workspace'/u,
        /HOME='\/remote\/home'/u,
        /PATH='\/remote\/bin'/u,
    ]) {
        assert.match(uploaded, re);
    }
    assert.doesNotMatch(uploaded, /DEVSHELL_WORKER_INTERNAL_SECURITY_MODE/u);

    assert.equal(start.options.env, undefined);
    assert.deepEqual(start.options.stdio, [...STDIO_CMD]);
    assert.match(start.args.at(-1) ?? "", /env_file=.*portable-devshell-env-/u);
    assert.match(start.args.at(-1) ?? "", /exec .*devshell-worker/u);
    assert.doesNotMatch(JSON.stringify(start.args), /remote-secret|\/remote\/home|\/remote\/bin/u);
    assert.doesNotMatch(
        JSON.stringify(result.details),
        /remote-secret|\/remote\/home|\/remote\/bin/u,
    );
});

test("ssh transport channel exit cleans an uploaded environment file after an early local termination", async () => {
    const recorder = createSpawnRecorder((_call, child, i) => {
        if (i === 0) {
            child.stdin.once("finish", () => closeRecordedChild(child));
            return true;
        }
        return i === 1;
    });
    const channel = await makeSsh(recorder.spawn).connectChannel({
        env: { API_TOKEN: "remote-secret" },
        instanceName: "task-3-ssh",
    });
    assert.equal(recorder.calls.length, 2);
    channel.close();
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(recorder.calls.length, 3);
    const cleanup = recorder.calls[2];
    assert.ok(cleanup);
    assert.equal(cleanup.command, "ssh-bin");
    assert.match(cleanup.args.at(-1) ?? "", /rm -f .*portable-devshell-env-/u);
    assert.doesNotMatch(JSON.stringify(cleanup.args), /remote-secret/u);
});

test("ssh transport rejects environment keys that cannot be represented safely", async () => {
    const recorder = createSpawnRecorder();
    await assert.rejects(
        makeSsh(recorder.spawn).runWorkerCommand("start", {
            env: { "INVALID-KEY": "value" },
            instanceName: "task-3-ssh",
        }),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "core.providerFailed");
            assert.match(String((error as Error).message), /INVALID-KEY/u);
            return true;
        },
    );
    assert.equal(recorder.calls.length, 0);
});

test("ssh transport runs installWorker probe via remote shell", async () => {
    const recorder = createSpawnRecorder();
    await makeSsh(recorder.spawn).installWorker();
    assert.deepEqual(
        recorder.calls[0],
        expectedCall("ssh-bin", sshExecArgs(`'${DEFAULT_BIN}' '--version'`)),
    );
});

test("ssh transport probes remote target before installing default worker", async (t) => {
    const worker = await bindWorkerAssetEnv(t, "PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH");
    const recorder = makeScriptedRecorder({
        0: { stdout: "Darwin\narm64\n" },
        1: { stdout: "/home/dev" },
        2: { stdout: "missing" },
        3: { onFinish: true },
        4: { stdout: "running\n" },
    });
    await makeSsh(recorder.spawn, { worker: null }).installWorker();

    assert.deepEqual(
        recorder.calls[0],
        expectedCall("ssh-bin", sshExecArgs("'sh' '-lc' 'uname -s && uname -m'")),
    );
    assert.deepEqual(
        recorder.calls[1],
        expectedCall(
            "ssh-bin",
            sshExecArgs(
                "'sh' '-lc' " +
                    shellEscape('printf %s "${HOME:?HOME is required to install the worker}"'),
            ),
        ),
    );
    assert.equal(recorder.calls[2]?.command, "ssh-bin");
    assert.equal(
        recorder.calls[2]?.args[8]?.includes("/home/dev/.devshell/workers/darwin-arm64/"),
        true,
    );
    assert.equal(recorder.calls[2]?.args[8]?.includes("missing"), true);
    assert.deepEqual(recorder.calls[2]?.options.stdio, [...STDIO_CMD]);
    assert.equal(recorder.calls[3]?.command, "ssh-bin");
    assert.equal(recorder.calls[3]?.args[8]?.includes("tmp_binary_path"), true);
    assert.deepEqual(recorder.calls[3]?.options.stdio, [...STDIO_PIPE]);
    assert.deepEqual(
        recorder.calls[4],
        expectedCall(
            "ssh-bin",
            sshExecArgs("'/home/dev/.devshell/bin/devshell-worker' '--version'"),
        ),
    );
    assert.deepEqual(Buffer.concat(recorder.children[3]?.stdinChunks ?? []), worker.contents);
});

test("ssh transport reuses a matching remote worker without uploading the binary", async (t) => {
    await bindWorkerAssetEnv(t, "PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH");
    const recorder = makeScriptedRecorder(
        { 0: { stdout: "Darwin\narm64\n" }, 1: { stdout: "/home/dev" }, 2: { stdout: "ready" } },
        { stdout: "running\n" },
    );
    await makeSsh(recorder.spawn, { worker: null }).installWorker();

    assert.equal(recorder.calls.length, 4);
    assert.deepEqual(recorder.calls[2]?.options.stdio, [...STDIO_CMD]);
    assert.equal(recorder.calls[2]?.args[8]?.includes("ready"), true);
    assert.equal(Buffer.concat(recorder.children[2]?.stdinChunks ?? []).length, 0);
    assert.equal(
        recorder.calls.some((c) => c.args.some((a) => a.includes("tmp_binary_path"))),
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
            async openChannel() {
                throw new Error("must not open channel when asset resolution fails");
            },
        },
        resolver: {
            async resolve() {
                throw createRemoteError({
                    code: runtimeErrorCodes.workerAssetUnavailable,
                    details: { searchedPaths: [], targetKey: "darwin-arm64" },
                    message: "Worker asset is unavailable for target darwin-arm64.",
                    retryable: false,
                });
            },
        } as never,
    });
    await assert.rejects(installer.ensure("devshell-worker"), (error: unknown) => {
        assert.ok(typeof error === "object" && error !== null);
        assert.equal((error as { code?: string }).code, "core.workerAssetUnavailable");
        assert.equal(
            (error as { details?: Record<string, unknown> }).details?.targetKey,
            "darwin-arm64",
        );
        return true;
    });
});

test("ssh transport reinstalls default worker when target asset changes", async (t) => {
    const firstWorker = await bindWorkerAssetEnv(
        t,
        "PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH",
        "first",
    );
    const secondWorker = await createDummyWorkerBinary("second");
    t.after(secondWorker.cleanup);

    const recorder = makeScriptedRecorder(
        {
            0: { stdout: "Darwin\narm64\n" },
            1: { stdout: "/home/dev" },
            2: { stdout: "missing" },
            3: { onFinish: true },
            5: { stdout: "Darwin\narm64\n" },
            6: { stdout: "missing" },
            7: { onFinish: true },
        },
        {},
    );
    const transport = makeSsh(recorder.spawn, { worker: null });
    await transport.installWorker();
    process.env.PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH = secondWorker.path;
    await transport.installWorker();

    assert.equal(
        Buffer.concat(recorder.children[3]?.stdinChunks ?? []).equals(firstWorker.contents),
        true,
    );
    assert.equal(
        Buffer.concat(recorder.children[7]?.stdinChunks ?? []).equals(secondWorker.contents),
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
    const result = await makeSsh(recorder.spawn, { command: "ssh demo" }).runWorkerCommand(
        "status",
        {
            instanceName: "demo-ssh",
        },
    );
    assert.equal(result.exitCode, 255);
    assert.match(result.stderr, /requires interactive authentication or host confirmation/u);
    assert.equal(
        result.details?.stderrTail?.includes(
            "requires interactive authentication or host confirmation",
        ),
        true,
    );
});

test("ssh transport interactive start establishes a reusable control socket", async () => {
    const outputs: string[] = [];
    const recorder = makeScriptedRecorder({ 0: { stdout: "Password: " } }, {});
    const transport = makeSsh(recorder.spawn);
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
    const channel = await transport.connectChannel({ instanceName: "demo-ssh" });
    channel.close();

    assert.equal(startResult.exitCode, 0);
    assert.equal(outputs.join(""), "Password: ");
    assert.equal(recorder.calls[0]?.command, "script");
    assert.equal(recorder.calls[0]?.args[0], "-qefc");
    assert.match(String(recorder.calls[0]?.args[1] ?? ""), /-oControlMaster=auto/u);
    assert.match(String(recorder.calls[0]?.args[1] ?? ""), /-oControlPersist=600/u);

    const controlPath = String(
        recorder.calls[1]?.args.find((a) => a.startsWith("-oControlPath=")) ?? "",
    ).slice("-oControlPath=".length);
    assert.match(controlPath, /pds-ssh-/u);
    const ctlFlags = [
        `-oControlPath=${controlPath}`,
        "-oControlMaster=auto",
        "-oControlPersist=600",
    ];
    assert.deepEqual(
        recorder.calls[1],
        expectedCall(
            "ssh-bin",
            sshExecArgs(`'${DEFAULT_BIN}' 'start' '--instance' 'demo-ssh'`, ctlFlags),
        ),
    );
    assert.deepEqual(
        recorder.calls[2],
        expectedCall(
            "ssh-bin",
            sshExecArgs(`'${DEFAULT_BIN}' 'transport' '--instance' 'demo-ssh'`, ctlFlags),
            { stdio: STDIO_PIPE },
        ),
    );
});

test("docker and podman transports build exec commands and installWorker probes", async () => {
    for (const tc of [
        {
            binary: "docker-bin",
            cmd: "logs" as const,
            extraCalls: [] as ReturnType<typeof expectedCall>[],
            instance: "task-3-docker",
            provider: "docker" as const,
        },
        {
            binary: "podman-bin",
            cmd: "stop" as const,
            extraCalls: [expectedCall("podman-bin", ["stop", "worker-container"])],
            instance: "task-3-podman",
            provider: "podman" as const,
        },
    ]) {
        const rec1 = createSpawnRecorder(onRunningInspect);
        const res = await makeContainer(tc.provider, rec1.spawn, {
            binary: tc.binary,
        }).runWorkerCommand(tc.cmd, { instanceName: tc.instance });
        assert.equal(res.exitCode, 0);
        assert.deepEqual(rec1.calls, [
            expectedCall(tc.binary, inspectStatusArgs()),
            expectedCall(tc.binary, [
                "exec",
                "-i",
                "worker-container",
                DEFAULT_BIN,
                tc.cmd,
                "--instance",
                tc.instance,
            ]),
            ...tc.extraCalls,
        ]);

        const rec2 = createSpawnRecorder(onRunningInspect);
        await makeContainer(tc.provider, rec2.spawn, { binary: tc.binary }).installWorker();
        assert.deepEqual(rec2.calls, [
            expectedCall(tc.binary, inspectStatusArgs()),
            expectedCall(tc.binary, ["exec", "-i", "worker-container", DEFAULT_BIN, "--version"]),
        ]);
    }
});

test("docker and podman transports install default worker before exec command or rpc", async (t) => {
    const worker = await bindWorkerAssetEnv(t, "PORTABLE_DEVSHELL_WORKER_LINUX_ARM64_PATH");
    for (const tc of [
        {
            binary: "docker-bin",
            finalArgs: [
                "exec",
                "-i",
                "worker-container",
                "/home/dev/.devshell/bin/devshell-worker",
                "logs",
                "--instance",
                "task-3-docker",
            ],
            finalStdio: STDIO_CMD,
            provider: "docker" as const,
            run: async (tr: ContainerExecution) => {
                assert.equal(
                    (await tr.runWorkerCommand("logs", { instanceName: "task-3-docker" })).exitCode,
                    0,
                );
            },
        },
        {
            binary: "podman-bin",
            finalArgs: [
                "exec",
                "-i",
                "worker-container",
                "/home/dev/.devshell/bin/devshell-worker",
                "transport",
                "--instance",
                "task-3-podman",
            ],
            finalStdio: STDIO_PIPE,
            provider: "podman" as const,
            run: async (tr: ContainerExecution) => {
                const ch = await tr.connectChannel({ instanceName: "task-3-podman" });
                t.after(() => ch.close());
                ch.close();
            },
        },
    ]) {
        const recorder = makeScriptedRecorder({
            0: { stdout: "running\n" },
            1: { stdout: "Linux\naarch64\n" },
            2: { stdout: "/home/dev" },
            3: { stdout: "missing" },
            4: { onFinish: true },
        });
        await tc.run(
            makeContainer(tc.provider, recorder.spawn, { binary: tc.binary, worker: null }),
        );

        assert.deepEqual(recorder.calls[0], expectedCall(tc.binary, inspectStatusArgs()));
        assert.deepEqual(
            recorder.calls[1],
            expectedCall(tc.binary, [
                "exec",
                "-i",
                "worker-container",
                "sh",
                "-lc",
                "uname -s && uname -m",
            ]),
        );
        assert.deepEqual(
            recorder.calls[2],
            expectedCall(tc.binary, [
                "exec",
                "-i",
                "worker-container",
                "sh",
                "-lc",
                'printf %s "${HOME:?HOME is required to install the worker}"',
            ]),
        );
        assert.equal(
            recorder.calls[3]?.args[5]?.includes("/home/dev/.devshell/workers/linux-arm64/"),
            true,
        );
        assert.deepEqual(recorder.calls[3]?.options.stdio, [...STDIO_CMD]);
        assert.equal(recorder.calls[4]?.args[5]?.includes('cat > "$tmp_binary_path"'), true);
        assert.deepEqual(recorder.calls[4]?.options.stdio, [...STDIO_PIPE]);
        assert.deepEqual(
            recorder.calls[5],
            expectedCall(tc.binary, tc.finalArgs, { stdio: tc.finalStdio }),
        );
        assert.deepEqual(Buffer.concat(recorder.children[4]?.stdinChunks ?? []), worker.contents);
    }
});

test("podman transport preserves provider storage environment and forwards worker environment", async () => {
    const recorder = createSpawnRecorder(onRunningInspect);
    const transport = makeContainer("podman", recorder.spawn, { binary: "podman-bin" });
    await withTempEnv(
        { HOME: "/control/home", PATH: "/provider/bin", XDG_RUNTIME_DIR: "/control/runtime" },
        async () => {
            await transport.runWorkerCommand("stop", {
                env: {
                    DEVSHELL_WORKER_INTERNAL_SECURITY_MODE: "workspace",
                    DEVSHELL_WORKER_SECURITY_MODE: "workspace",
                    FOO: "bar",
                },
                instanceName: "task-3-podman",
            });
        },
    );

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
    assert.equal(exec.args.includes("DEVSHELL_WORKER_INTERNAL_SECURITY_MODE"), false);
    assert.deepEqual(
        [
            exec.options.env?.HOME,
            exec.options.env?.PATH,
            exec.options.env?.XDG_RUNTIME_DIR,
            exec.options.env?.FOO,
            exec.options.env?.DEVSHELL_WORKER_SECURITY_MODE,
        ],
        ["/control/home", "/provider/bin", "/control/runtime", "bar", "workspace"],
    );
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
    assert.deepEqual(
        [
            environment.processEnv?.PATH,
            environment.processEnv?.XDG_RUNTIME_DIR,
            environment.processEnv?.Path,
            environment.processEnv?.Xdg_Runtime_Dir,
            environment.processEnv?.FOO,
        ],
        ["C:\\provider\\bin", "C:\\runtime", undefined, undefined, "bar"],
    );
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
    const transport = makeContainer("podman", recorder.spawn, { binary: "podman-bin" });
    await assert.rejects(
        transport.runWorkerCommand("start", {
            env: { HOME: "/worker/home", PATH: "/worker/bin" },
            instanceName: "task-3-podman",
        }),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "core.providerFailed");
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

test("docker transport creates and starts managed containers before starting the worker", async () => {
    const recorder = createSpawnRecorder(onMissingInspect);
    const result = await makeContainer("docker", recorder.spawn, {
        binary: "docker-bin",
        container: {
            containerName: "worker-container",
            image: "archlinux:latest",
            mode: "preset",
            preset: "arch",
        },
    }).runWorkerCommand("start", { instanceName: "task-3-docker" });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(recorder.calls[0]?.args, inspectStatusArgs());
    assert.deepEqual(recorder.calls[1]?.args.slice(0, 3), ["create", "--name", "worker-container"]);
    assert.equal(recorder.calls[1]?.args.includes("/workspace:/workspace:rw"), false);
    assert.equal(recorder.calls[1]?.args.includes("archlinux:latest"), true);
    assert.deepEqual(recorder.calls[2]?.args, ["start", "worker-container"]);
    assert.deepEqual(recorder.calls[3]?.args, [
        "exec",
        "-i",
        "worker-container",
        DEFAULT_BIN,
        "start",
        "--instance",
        "task-3-docker",
    ]);
});

test("managed container retirement removes the devshell-owned container", async () => {
    const recorder = createSpawnRecorder();
    await makeContainer("docker", recorder.spawn, {
        binary: "docker-bin",
    }).retireProviderResources();
    assert.deepEqual(
        recorder.calls.map((c) => c.args),
        [inspectStatusArgs(), ["rm", "-f", "worker-container"]],
    );
});

test("dockerfile container mode builds the image before creating the managed container", async () => {
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] === "image" && call.args[1] === "inspect") {
            closeRecordedChild(child, { code: 1, stderr: "image missing\n" });
            return true;
        }
        return onMissingInspect(call, child);
    });
    await makeContainer("docker", recorder.spawn, {
        binary: "docker-bin",
        container: {
            build: {
                context: "/project",
                dockerfile: "/project/Containerfile",
                tag: "devshell-test:latest",
            },
            containerName: "dockerfile-container",
            mode: "dockerfile",
        },
    }).runWorkerCommand("start", { instanceName: "task-3-dockerfile" });

    assert.deepEqual(
        recorder.calls.map((c) => c.args),
        [
            ["image", "inspect", "devshell-test:latest"],
            ["build", "-t", "devshell-test:latest", "-f", "/project/Containerfile", "/project"],
            inspectStatusArgs("dockerfile-container"),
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
                DEFAULT_BIN,
                "start",
                "--instance",
                "task-3-dockerfile",
            ],
        ],
    );
});

const composeCfg = (projectName?: string) => ({
    compose: {
        file: "/project/compose.yaml",
        ...(projectName ? { projectName } : {}),
        service: "workspace",
    },
    mode: "compose" as const,
});
const composePrefix = ["compose", "-f", "/project/compose.yaml", "-p", "devshell-test"];

test("compose container mode starts the configured service and executes the worker through compose", async () => {
    const recorder = createSpawnRecorder();
    await makeContainer("docker", recorder.spawn, {
        binary: "docker-bin",
        container: composeCfg("devshell-test"),
    }).runWorkerCommand("start", { instanceName: "task-3-compose" });
    assert.deepEqual(
        recorder.calls.map((c) => c.args),
        [
            [...composePrefix, "ps", "-q", "workspace"],
            [...composePrefix, "up", "-d", "workspace"],
            [
                ...composePrefix,
                "exec",
                "-T",
                "workspace",
                DEFAULT_BIN,
                "start",
                "--instance",
                "task-3-compose",
            ],
        ],
    );
});

test("container retirement leaves compose and user-owned stopped containers intact", async () => {
    const composeRecorder = createSpawnRecorder();
    await makeContainer("docker", composeRecorder.spawn, {
        binary: "docker-bin",
        container: composeCfg("devshell-test"),
    }).retireProviderResources();
    const adoptedRecorder = createSpawnRecorder();
    await makeContainer("podman", adoptedRecorder.spawn, {
        binary: "podman-bin",
        container: {
            adoptLifecycle: true,
            containerName: "user-container",
            mode: "existingStoppedContainer",
        },
    }).retireProviderResources();
    assert.deepEqual(composeRecorder.calls, []);
    assert.deepEqual(adoptedRecorder.calls, []);
});

const createAdoptedRecorder = (
    initialStatus: "stopped" | "exited",
    stoppedState = initialStatus,
) => {
    let status: string = initialStatus;
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] === "inspect") {
            closeRecordedChild(child, { stdout: existingInspect(status) });
            return true;
        }
        if (call.args[0] === "start") status = "running";
        if (call.args[0] === "stop") status = stoppedState;
        return false;
    });
    return { getStatus: () => status, recorder };
};

test("runtime retirement temporarily starts and restores an adopted stopped container", async () => {
    const { getStatus, recorder } = createAdoptedRecorder("stopped");
    const res = await makeContainer("podman", recorder.spawn, {
        binary: "podman-bin",
        container: {
            adoptLifecycle: true,
            containerName: "user-container",
            mode: "existingStoppedContainer",
        },
    }).runWorkerCommand("retire", { instanceName: "task-3-adopted" });
    assert.equal(res.exitCode, 0);
    assert.equal(getStatus(), "stopped");
    assert.deepEqual(
        recorder.calls.map((c) => c.args),
        [
            ["inspect", "--type", "container", "user-container"],
            ["start", existingId],
            ["inspect", "--type", "container", existingId],
            ["exec", "-i", existingId, DEFAULT_BIN, "retire", "--instance", "task-3-adopted"],
            ["inspect", "--type", "container", "user-container"],
            ["stop", existingId],
            ["inspect", "--type", "container", existingId],
        ],
    );
});

test("runtime retirement temporarily starts and restores a stopped compose service", async () => {
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args.includes("-a") && call.args.includes("ps")) {
            closeRecordedChild(child, { stdout: "compose-container-id\n" });
            return true;
        }
        return false;
    });
    const res = await makeContainer("docker", recorder.spawn, {
        binary: "docker-bin",
        container: composeCfg("devshell-test"),
    }).runWorkerCommand("retire", { instanceName: "task-3-compose" });
    assert.equal(res.exitCode, 0);
    assert.deepEqual(
        recorder.calls.map((c) => c.args),
        [
            [...composePrefix, "ps", "-q", "workspace"],
            [...composePrefix, "ps", "-a", "-q", "workspace"],
            [...composePrefix, "start", "workspace"],
            [
                ...composePrefix,
                "exec",
                "-T",
                "workspace",
                DEFAULT_BIN,
                "retire",
                "--instance",
                "task-3-compose",
            ],
            [...composePrefix, "stop", "workspace"],
        ],
    );
});

test("existing image container mode creates a dedicated managed container", async () => {
    const recorder = createSpawnRecorder(onMissingInspect);
    await makeContainer("podman", recorder.spawn, {
        binary: "podman-bin",
        container: {
            containerName: "existing-image-container",
            image: "registry.example/devshell:latest",
            mode: "existingImage",
        },
    }).runWorkerCommand("start", { instanceName: "task-3-existing-image" });
    assert.deepEqual(recorder.calls[1]?.args.slice(0, 4), [
        "create",
        "--name",
        "existing-image-container",
        "--userns=keep-id",
    ]);
    assert.equal(recorder.calls[1]?.args.includes("registry.example/devshell:latest"), true);
    assert.equal(recorder.calls[1]?.args.includes("/workspace:/workspace:rw"), false);
    assert.deepEqual(recorder.calls[2]?.args, ["start", "existing-image-container"]);
    assert.deepEqual(recorder.calls[3]?.args.slice(0, 3), [
        "exec",
        "-i",
        "existing-image-container",
    ]);
});

test("managed container uses an explicit workspace mount without adding a duplicate", async () => {
    const recorder = createSpawnRecorder(onMissingInspect);
    await makeContainer("podman", recorder.spawn, {
        binary: "podman-bin",
        container: {
            containerName: "mounted-container",
            image: "registry.example/devshell:latest",
            mode: "existingImage",
            mounts: [{ mode: "ro", source: "/host/project", target: "/workspace" }],
        },
    }).runWorkerCommand("start", { instanceName: "task-3-mounted-image" });
    assert.equal(recorder.calls[1]?.args.filter((a) => a.endsWith(":/workspace:rw")).length, 0);
    assert.equal(
        recorder.calls[1]?.args.filter((a) => a === "/host/project:/workspace:ro").length,
        1,
    );
});

test("existing stopped container mode adopts and restores the configured lifecycle", async () => {
    const { getStatus, recorder } = createAdoptedRecorder("stopped");
    const transport = makeContainer("podman", recorder.spawn, {
        binary: "podman-bin",
        container: {
            adoptLifecycle: true,
            containerName: "adopted-container",
            mode: "existingStoppedContainer",
        },
    });
    await transport.runWorkerCommand("start", { instanceName: "task-3-adopted" });
    await transport.runWorkerCommand("stop", { instanceName: "task-3-adopted" });
    assert.equal(getStatus(), "stopped");
    assert.deepEqual(
        recorder.calls.map((c) => c.args),
        [
            ["inspect", "--type", "container", "adopted-container"],
            ["start", existingId],
            ["inspect", "--type", "container", existingId],
            ["exec", "-i", existingId, DEFAULT_BIN, "start", "--instance", "task-3-adopted"],
            ["inspect", "--type", "container", "adopted-container"],
            ["exec", "-i", existingId, DEFAULT_BIN, "stop", "--instance", "task-3-adopted"],
            ["inspect", "--type", "container", "adopted-container"],
            ["stop", existingId],
            ["inspect", "--type", "container", existingId],
        ],
    );
});

test("podman transport rejects already running existing stopped containers", async () => {
    const recorder = makeScriptedRecorder({ 0: { stdout: existingInspect("running") } });
    await assert.rejects(
        makeContainer("podman", recorder.spawn, {
            binary: "podman-bin",
            container: {
                adoptLifecycle: true,
                containerName: "worker-container",
                mode: "existingStoppedContainer",
            },
        }).runWorkerCommand("start", { instanceName: "task-3-podman" }),
        /Running container attach is not a supported instance mode/u,
    );
});

test("dockerfile transport reuses an existing image without building or recreating its container", async () => {
    const recorder = createSpawnRecorder((call, child) => {
        closeRecordedChild(child, { stdout: call.args[0] === "inspect" ? "running\n" : "" });
        return true;
    });
    const result = await makeContainer("docker", recorder.spawn, {
        container: {
            mode: "dockerfile",
            containerName: "cached-container",
            build: { context: "/project" },
        },
    }).runWorkerCommand("start", { instanceName: "cached" });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(
        recorder.calls.map((c) => c.args),
        [
            ["image", "inspect", "cached-container:latest"],
            inspectStatusArgs("cached-container"),
            ["exec", "-i", "cached-container", DEFAULT_BIN, "start", "--instance", "cached"],
        ],
    );
});

test("dockerfile transport isolates a failed build and retries provisioning on the same runtime", async () => {
    let buildAttempts = 0;
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args[0] === "image") {
            closeRecordedChild(child, { code: 1, stderr: "image missing" });
            return true;
        }
        if (call.args[0] === "build") {
            closeRecordedChild(
                child,
                ++buildAttempts === 1
                    ? { code: 17, stderr: "registry temporarily unavailable" }
                    : {},
            );
            return true;
        }
        return onMissingInspect(call, child);
    });
    const transport = makeContainer("docker", recorder.spawn, {
        container: {
            mode: "dockerfile",
            containerName: "retry-container",
            build: { context: "/project" },
        },
    });
    await assert.rejects(
        transport.runWorkerCommand("start", { instanceName: "retry" }),
        (error: unknown) => {
            const f = error as {
                code: string;
                details: { operation: string; exitCode: number; stderrTail: string };
            };
            assert.deepEqual(
                [f.code, f.details.operation, f.details.exitCode, f.details.stderrTail],
                [
                    runtimeErrorCodes.providerFailed,
                    "buildImage",
                    17,
                    "registry temporarily unavailable",
                ],
            );
            return true;
        },
    );
    assert.deepEqual(
        recorder.calls.map((c) => c.args[0]),
        ["image", "build"],
    );
    assert.equal(
        (await transport.runWorkerCommand("start", { instanceName: "retry" })).exitCode,
        0,
    );
    assert.deepEqual(
        recorder.calls.map((c) => c.args[0]),
        ["image", "build", "image", "build", "inspect", "create", "start", "exec"],
    );
});

test("compose transport restores a temporarily started service after a failed worker retirement", async () => {
    const recorder = createSpawnRecorder((call, child) => {
        if (call.args.includes("ps")) {
            closeRecordedChild(child, {
                stdout: call.args.includes("-a") ? "stopped-service\n" : "",
            });
            return true;
        }
        if (call.args.includes("exec")) {
            closeRecordedChild(child, { code: 19, stderr: "worker retirement failed" });
            return true;
        }
        return false;
    });
    const res = await makeContainer("docker", recorder.spawn, {
        container: composeCfg(),
    }).runWorkerCommand("retire", { instanceName: "compose-retry" });
    assert.equal(res.exitCode, 19);
    assert.equal(res.stderr, "worker retirement failed");
    assert.deepEqual(
        recorder.calls.map((c) => c.args.slice(3)),
        [
            ["ps", "-q", "workspace"],
            ["ps", "-a", "-q", "workspace"],
            ["start", "workspace"],
            ["exec", "-T", "workspace", DEFAULT_BIN, "retire", "--instance", "compose-retry"],
            ["stop", "workspace"],
        ],
    );
});

test("compose transport does not create a missing service during runtime retirement", async () => {
    const recorder = createSpawnRecorder();
    const res = await makeContainer("docker", recorder.spawn, {
        container: composeCfg(),
    }).runWorkerCommand("retire", { instanceName: "missing" });
    assert.deepEqual(JSON.parse(res.stdout), { retired: false });
    assert.deepEqual(
        recorder.calls.map((c) => c.args.slice(3)),
        [
            ["ps", "-q", "workspace"],
            ["ps", "-a", "-q", "workspace"],
        ],
    );
});

test("adopted container retirement after runtime reconstruction preserves an already running container", async () => {
    const { recorder } = createAdoptedRecorder("exited");
    const root = await createTestTempDirectory("adopted-reconstruction");
    const opts = {
        adoption: { databaseFile: join(root, "adoption.sqlite3"), owner: "adopted/config-1" },
        container: {
            mode: "existingStoppedContainer" as const,
            containerName: "user-container",
            adoptLifecycle: true,
        },
    };
    await makeContainer("podman", recorder.spawn, opts).runWorkerCommand("start", {
        instanceName: "adopted",
    });
    recorder.calls.length = 0;

    const restarted = makeContainer("podman", recorder.spawn, opts);
    assert.equal(
        (await restarted.runWorkerCommand("retire", { instanceName: "adopted" })).exitCode,
        0,
    );
    await restarted.retireProviderResources();
    assert.deepEqual(
        recorder.calls.map((c) => c.args),
        [
            ["inspect", "--type", "container", "user-container"],
            ["exec", "-i", existingId, DEFAULT_BIN, "retire", "--instance", "adopted"],
        ],
    );
});

test("container transport replaces a worker channel after its provider process exits", async () => {
    const recorder = createSpawnRecorder();
    const transport = new ContainerExecution(
        new ContainerInstall({
            container: createManagedContainerConfig(),
            workerBinary: new WorkerBinary(WORKER_BIN),
            binary: "docker",
            provider: "docker",
            spawnFunction: recorder.spawn,
        }),
    );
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
    const transport = new ContainerExecution(
        new ContainerInstall({
            container: createManagedContainerConfig(),
            workerBinary: new WorkerBinary(WORKER_BIN),
            binary: "podman",
            provider: "podman",
            spawnFunction: recorder.spawn,
        }),
    );
    const channel = await transport.connectChannel({ instanceName: "channel-cancel" });
    channel.close();
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(channel.closed, true);
    assert.equal(recorder.children.at(-1)?.signalCode, "SIGTERM");
});

test("adopted container can be started and stopped repeatedly within one runtime", async () => {
    const { recorder } = createAdoptedRecorder("exited");
    const runtime = makeContainer("docker", recorder.spawn, {
        container: {
            mode: "existingStoppedContainer",
            containerName: "cycle",
            adoptLifecycle: true,
        },
        worker: WORKER_BIN,
    });
    for (const cmd of ["start", "stop", "start"] as const) {
        await runtime.runWorkerCommand(cmd, { instanceName: "cycle" });
    }
    assert.deepEqual(
        recorder.calls.filter((c) => c.args[0] === "start").map((c) => c.args),
        [
            ["start", existingId],
            ["start", existingId],
        ],
    );
    assert.equal(recorder.calls.filter((c) => c.args[0] === "stop").length, 1);
});

test("missing adopted container fails before worker execution", async () => {
    const recorder = createSpawnRecorder(onMissingInspect);
    const runtime = makeContainer("podman", recorder.spawn, {
        container: {
            mode: "existingStoppedContainer",
            containerName: "gone",
            adoptLifecycle: true,
        },
        worker: WORKER_BIN,
    });
    await assert.rejects(runtime.runWorkerCommand("start", { instanceName: "missing" }));
    assert.deepEqual(
        recorder.calls.map((c) => c.args[0]),
        ["inspect"],
    );
});

test("rootless podman environment rejects storage and socket overrides before any provider command", async () => {
    const recorder = createSpawnRecorder();
    await assert.rejects(
        makeContainer("podman", recorder.spawn).runWorkerCommand("start", {
            instanceName: "rootless",
            env: {
                CONTAINERS_STORAGE_CONF: "/other/storage.conf",
                CONTAINER_HOST: "unix:///other/podman.sock",
                XDG_RUNTIME_DIR: "/other/run",
            },
        }),
        {
            code: runtimeErrorCodes.providerFailed,
            details: {
                provider: "podman",
                environmentKeys: ["CONTAINERS_STORAGE_CONF", "CONTAINER_HOST", "XDG_RUNTIME_DIR"],
            },
        },
    );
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
        const startResult = await transport.runWorkerCommand("start", { env, instanceName });
        assert.equal(startResult.exitCode, 0);
        assert.equal("workspace" in JSON.parse(startResult.stdout), false);
        const statusResult = await transport.runWorkerCommand("status", { env, instanceName });
        assert.equal(statusResult.exitCode, 0);
        assert.equal(JSON.parse(statusResult.stdout).running, true);
        assert.equal((await transport.runWorkerCommand("logs", { env, instanceName })).exitCode, 0);

        const connection = new TransportConnection(() =>
            transport.connectChannel({ env, instanceName }),
        );
        const endpoint = new Endpoint({
            host: instanceName,
            connectChannel: (signal) => connection.connect(signal),
        });
        const rpc = new Rpc(await endpoint.connect(`${instanceName}-worker`, "core"));
        assert.deepEqual(await rpc.request("worker.ping", {}), { pong: true });
        rpc.close();
        const promotion = new Rpc(await endpoint.connect(`${instanceName}-worker`, "transport"));
        assert.deepEqual(await promotion.request("transport.peer.promote"), { promoted: true });
        promotion.close();
        endpoint.close();
        connection.close();

        const stopResult = await transport.runWorkerCommand("stop", { env, instanceName });
        assert.equal(stopResult.exitCode, 0);
        assert.equal(JSON.parse(stopResult.stdout).stopped, true);
    },
);

interface RecordedCall {
    command: string;
    args: string[];
    options: { cwd?: string; env?: NodeJS.ProcessEnv; stdio: readonly string[] };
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

function restoreEnv(name: keyof NodeJS.ProcessEnv, value: string | undefined): void {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
}

function createManagedContainerConfig() {
    return {
        containerName: "worker-container",
        image: "worker-image:latest",
        mode: "existingImage" as const,
    };
}

function createSpawnRecorder(
    onSpawn?: (call: RecordedCall, child: RecordedChild, callIndex: number) => boolean,
): {
    calls: RecordedCall[];
    children: RecordedChild[];
    spawn: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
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
            stdin.end = ((...endArgs: Parameters<PassThrough["end"]>) => {
                const result = originalEnd(...endArgs);
                setImmediate(() => stdin.emit("finish"));
                return result;
            }) as PassThrough["end"];
            child.kill = (signal?: NodeJS.Signals | number) => {
                setImmediate(() => {
                    signalCode = typeof signal === "string" ? signal : "SIGTERM";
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
                    stdio: Array.isArray(options.stdio) ? options.stdio.map(String) : [],
                },
            });
            stdin.on("data", (chunk) => {
                stdinChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            });
            children.push(child);

            const handled = onSpawn?.(calls[calls.length - 1]!, child, calls.length - 1) ?? false;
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

async function createDummyWorkerBinary(tag = "remote") {
    const directory = await createTestTempDirectory("core-worker");
    const path = join(directory, "devshell-worker");
    const contents = Buffer.from(`#!/bin/sh\necho remote worker ${tag}\n`, "utf8");
    await writeFile(path, contents, { mode: 0o755 });
    return {
        path,
        contents,
        cleanup: () => rm(directory, { recursive: true, force: true }),
    };
}

async function installedWorkerSha(path: string): Promise<string> {
    if (process.platform === "win32") return sha256(await readFile(path));
    const target = await readlink(path);
    const match = target.match(/[a-f0-9]{64}/u);
    assert.notEqual(match, null, `installed worker symlink does not contain a sha256: ${target}`);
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
        if (options.stdout !== undefined) child.stdout.write(options.stdout);
        if (options.stderr !== undefined) child.stderr.write(options.stderr);
        child.stdout.end();
        child.stderr.end();
        child.emit("exit", code, signal);
        child.emit("close", code, signal);
    });
}
