import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { request } from "node:http";
import type { TestContext } from "node:test";

import { Instance, ReverseConnections } from "@portable-devshell/core";
import { HttpHost } from "@portable-devshell/mcp/testing";
import {
    Endpoint,
    Rpc,
    WORKER_PROTOCOL_VERSION,
    normalizeConfigInstanceDraft,
    type Channel,
} from "@portable-devshell/shared";
import WebSocket from "ws";

import { InstanceRegistry } from "../../src/instance/Registry.ts";
import { ReverseCredentials } from "../../src/instance/reverse/Credentials.ts";
import { ReverseCredentialStore } from "../../src/instance/reverse/credential/Store.ts";
import { ReverseIngress } from "../../src/server/reverse/Ingress.ts";
import { barrier, waitUntil } from "../support/Async.ts";
import { CallbackChannel } from "../support/MemoryChannel.ts";
import { createTestObjectRegistry } from "../support/ObjectRegistry.ts";
import { createTestTempDirectory } from "../../../../test/TestTempDirectory.ts";

export { barrier };

export async function until(
    predicate: () => boolean | Promise<boolean>,
    timeout = 10_000,
    message: string | (() => string) = "Round6 lifecycle boundary timed out",
) {
    await waitUntil(predicate, { intervalMs: 5, message, timeoutMs: timeout });
}

export function withIsolatedHomeEnv(t: TestContext, home: string): void {
    const env = {
        HOME: home,
        USERPROFILE: home,
        PORTABLE_DEVSHELL_HOME: `${home}/.devshell`,
        XDG_RUNTIME_DIR: home,
    };
    const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    t.after(() => {
        for (const k of Object.keys(env)) {
            if (prev[k] === undefined) delete process.env[k];
            else process.env[k] = prev[k];
        }
    });
}

export function headers(token: string, generation: number, name = "r6-alpha") {
    return {
        Authorization: `Bearer ${token}`,
        "X-Devshell-Generation": String(generation),
        "X-Devshell-Instance": name,
        "content-type": "application/json",
    };
}

export interface WorkerOptions {
    fragment?: boolean;
    duplicate?: boolean;
    firstSequence?: number;
    handshake?: () => Promise<void>;
    failHandshake?: boolean;
    protocol?: "v1" | "v2";
    session?: Buffer;
    splitFrames?: boolean;
}

// Real admission and disk commits; only an explicitly requested commit pause is injected.
export class CommitBarrierStore extends ReverseCredentialStore {
    blockedToken?: string;
    readonly entered = barrier();
    readonly release = barrier();
    override async withAuthenticatedToken(
        instance: string,
        token: string,
        operation: (replacement: boolean) => Promise<void>,
    ) {
        return await super.withAuthenticatedToken(instance, token, async (replacement) => {
            await operation(replacement);
            if (token === this.blockedToken) {
                this.entered.resolve();
                await this.release.promise;
            }
        });
    }
}

export function pausedHandshake(t: TestContext, failHandshake = false) {
    const entered = barrier();
    const release = barrier();
    t.after(() => release.resolve());
    return {
        entered,
        release,
        options: {
            failHandshake,
            handshake: async () => {
                entered.resolve();
                await release.promise;
            },
        } satisfies WorkerOptions,
    };
}

const streamCleanups = new WeakMap<TestContext, Array<() => Promise<void>>>();

export async function fixture(t: TestContext, names: readonly string[] = ["r6-alpha", "r6-beta"]) {
    const defaultName = names[0]!;
    const home = await createTestTempDirectory("reverse-network-round6");
    // Instance.create resolves os.homedir() synchronously for its audit storage.
    withIsolatedHomeEnv(t, home);
    const instances = names.map((name) =>
        Instance.create(normalizeConfigInstanceDraft({ enabled: true, name, provider: "reverse" })),
    );
    const registry = new InstanceRegistry(instances);
    const database = join(home, "control.sqlite3");
    const objectRegistry = createTestObjectRegistry(t, database);
    const store = new CommitBarrierStore(objectRegistry);
    const connections = new ReverseConnections({ instances: registry });
    const publicBaseUrl = "http://127.0.0.1/base";
    const credentials = new ReverseCredentials({
        credentialStore: store,
        instanceRegistry: registry,
        objectRegistry,
        publicBaseUrl,
    });
    credentials.setDisconnectHandler((name) => connections.disconnect(name));
    const host = new HttpHost({ listenHost: "127.0.0.1", listenPort: 0, publicBaseUrl });
    const ingress = new ReverseIngress({ connections, credentials, publicBaseUrl });
    const workers: ReturnType<typeof worker>[] = [];
    const cleanups: Array<() => Promise<void>> = [];
    streamCleanups.set(t, cleanups);
    t.after(async () => {
        store.release.resolve();
        for (const cleanup of cleanups) await cleanup();
        streamCleanups.delete(t);
        connections.stop();
        for (const w of workers) w.socket.terminate();
        await Promise.all(workers.map((w) => w.closed));
        await Promise.all(workers.map((w) => w.serving));
        ingress.stop();
        await host.stop();
        await Promise.all(instances.map((instance) => instance.close()));
    });
    ingress.install(host);
    await host.start();
    assert.ok(host.address && typeof host.address === "object");
    const port = host.address.port;
    const base = `http://127.0.0.1:${port}/base/reverse/v1`;
    const enroll = async (name = defaultName) => {
        const code = await store.createDeviceCode(name);
        const response = await fetch(`${base}/enroll`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                deviceCode: code.deviceCode,
                arch: "x64",
                os: "test",
                workerVersion: "round6",
            }),
        });
        assert.equal(response.status, 200);
        return ((await response.json()) as { deviceToken: string }).deviceToken;
    };
    const connect = (
        token: string,
        generation: number,
        options: WorkerOptions = {},
        name = defaultName,
    ) => {
        const result = worker(base, token, generation, name, options);
        workers.push(result);
        return result;
    };
    return {
        database,
        store,
        credentials,
        connections,
        port,
        base,
        enroll,
        connect,
        alpha: instances[0]!,
        beta: instances[1]!,
    };
}

export async function ping(instance: Instance) {
    const signal = AbortSignal.timeout(2_000);
    const rpc = new Rpc(
        await instance.supervision.endpoint.connect(
            `${instance.config.name}-worker`,
            "core",
            signal,
        ),
    );
    try {
        return await rpc.request("worker.ping", undefined, signal);
    } finally {
        rpc.close();
    }
}

function envelope(session: Buffer, sequence: number, payload: Uint8Array) {
    const header = Buffer.alloc(28);
    header.write("DSR2", 0, "ascii");
    session.copy(header, 4);
    header.writeBigUInt64BE(BigInt(sequence), 20);
    return Buffer.concat([header, payload]);
}

async function send(socket: WebSocket, data: Uint8Array, fragment = false) {
    const parts = fragment
        ? [data.subarray(0, 3), data.subarray(3, 25), data.subarray(25)]
        : [data];
    for (const [index, part] of parts.entries()) {
        await new Promise<void>((resolve, reject) => {
            const closed = () => reject(new Error("Round6 socket closed during write"));
            socket.once("close", closed);
            socket.send(part, { binary: true, fin: index === parts.length - 1 }, (error) => {
                socket.off("close", closed);
                if (error == null) resolve();
                else reject(error);
            });
        });
    }
}

function worker(
    base: string,
    token: string,
    generation: number,
    name: string,
    options: WorkerOptions,
) {
    const protocol = options.protocol ?? "v2";
    const socket = new WebSocket(
        `${base.replace("http:", "ws:")}/connect`,
        `devshell-worker-transport.${protocol}`,
        { headers: headers(token, generation, name) },
    );
    return workerSession(socket, name, options);
}

export function workerSession(socket: WebSocket, name: string, options: WorkerOptions = {}) {
    const protocol = options.protocol ?? "v2";
    const ready = barrier();
    const waitReconciled = barrier();
    const methods: string[] = [];
    const errors: string[] = [];
    const acks: string[] = [];
    const session = options.session ?? randomBytes(16);
    let sequence = (options.firstSequence ?? 1) - 1;
    let reconcileTarget: number | undefined;
    const frames: Buffer[] = [];
    const channel = new CallbackChannel(
        async (data) => {
            const frame =
                protocol === "v2" ? envelope(session, ++sequence, data) : Buffer.from(data);
            frames.push(frame);
            await send(socket, frame, options.fragment);
            if (options.duplicate) await send(socket, frame, options.fragment);
            if (reconcileTarget !== undefined && frames.length >= reconcileTarget)
                waitReconciled.resolve();
        },
        () => socket.close(1000, "worker closed"),
    );
    const serving = serve(channel, methods, name, options, () => {
        reconcileTarget = frames.length + 1;
    }).catch((error: unknown) => {
        errors.push(error instanceof Error ? error.message : String(error));
    });
    socket.on("error", (error) => {
        errors.push(error.message);
        channel.finish(error);
    });
    socket.on("message", (data, binary) => {
        if (!binary && protocol === "v2") {
            acks.push(data.toString());
            if (data.toString() === "DSR2:ready") ready.resolve();
            return;
        }
        assert.equal(binary, true);
        channel.emit(Buffer.from(data as Buffer));
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
        socket.once("close", (code, reason) => {
            channel.finish();
            resolve({ code, reason: reason.toString() });
        }),
    );
    const opened =
        socket.readyState === WebSocket.OPEN
            ? Promise.resolve()
            : new Promise<void>((resolve, reject) => {
                  socket.once("open", () => resolve());
                  socket.once("error", reject);
              });
    void opened.catch(() => undefined);
    return {
        socket,
        opened,
        ready: ready.promise,
        waitReconciled: waitReconciled.promise,
        closed,
        serving,
        methods,
        errors,
        acks,
        frames,
        replay: async (index: number) => {
            await send(socket, frames[index]!);
        },
        // Invalid input deliberately causes immediate server termination.
        inject: (seq: number) => {
            socket.send(envelope(session, seq, new Uint8Array([0])), { binary: true });
        },
    };
}

async function serve(
    channel: Channel,
    methods: string[],
    name: string,
    options: WorkerOptions = {},
    onWaitReconcile?: () => void,
) {
    const endpoint = new Endpoint({ host: `${name}-worker` });
    const core = new Rpc(endpoint.bind("core"), {
        "process.wait.reconcile": () => {
            onWaitReconcile?.();
            return { reconciled: true };
        },
        "worker.ping": () => {
            methods.push("worker.ping");
            return { pong: true };
        },
        "worker.stop": () => {
            methods.push("worker.stop");
            return { stopping: true };
        },
        "worker.handshake": async () => {
            methods.push("worker.handshake");
            await options.handshake?.();
            if (options.failHandshake) throw new Error("Round6 rejected worker handshake");
            return {
                capabilities: { cancel: true, streaming: false, tools: true },
                instance: name,
                platform: { arch: "x64", os: "test" },
                protocolVersion: WORKER_PROTOCOL_VERSION,
                workerVersion: "round6",
                workspace: "/workspace",
            };
        },
    });
    const tool = new Rpc(endpoint.bind("tool"), {
        "tools.list": () => {
            methods.push("tools.list");
            return { tools: [] };
        },
    });
    const closed = new Promise<void>((resolve) => channel.onClose(() => resolve()));
    try {
        const detach = await endpoint.accept(channel);
        try {
            await closed;
        } finally {
            detach();
        }
    } finally {
        core.close();
        tool.close();
        endpoint.close();
    }
}

export interface UpstreamFrame {
    seq: number;
    frame: string;
}

export async function post(
    base: string,
    token: string,
    generation: number,
    frames: UpstreamFrame[],
    name = "r6-alpha",
    headerGeneration = generation,
) {
    return await fetch(`${base}/frames`, {
        method: "POST",
        headers: headers(token, headerGeneration, name),
        body: JSON.stringify({ generation, frames }),
    });
}

// Chunked HTTP is real; writes deliberately split JSON tokens and base64 text.
export async function chunkedPost(
    base: string,
    token: string,
    generation: number,
    frames: UpstreamFrame[],
    name = "r6-alpha",
) {
    const body = JSON.stringify({ generation, frames });
    return await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
        const req = request(
            `${base}/frames`,
            { method: "POST", headers: headers(token, generation, name) },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (bytes: Buffer) => chunks.push(bytes));
                res.on("end", () =>
                    resolve({
                        status: res.statusCode!,
                        body: JSON.parse(Buffer.concat(chunks).toString()) as unknown,
                    }),
                );
                res.on("error", reject);
            },
        );
        req.on("error", reject);
        void (async () => {
            for (let offset = 0; offset < body.length; offset += 7) {
                req.write(body.slice(offset, offset + 7));
                await new Promise((done) => setImmediate(done));
            }
            req.end();
        })();
    });
}

export async function sse(
    t: TestContext,
    base: string,
    token: string,
    generation: number,
    upload?: (frames: UpstreamFrame[]) => Promise<void>,
    lastEventId = 0,
    options: WorkerOptions = {},
    name = "r6-alpha",
) {
    const response = await fetch(`${base}/events`, {
        headers: { ...headers(token, generation, name), "Last-Event-ID": String(lastEventId) },
    });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.getReader();
    const methods: string[] = [];
    const ids: number[] = [];
    const errors: unknown[] = [];
    let sequence = 0;
    const splitFrames = options.splitFrames ?? true;
    const channel = new CallbackChannel(async (bytes) => {
        const cuts = splitFrames
            ? [bytes.subarray(0, 1), bytes.subarray(1, 7), bytes.subarray(7)].filter(
                  (part) => part.length > 0,
              )
            : [bytes];
        const frames = cuts.map((part) => ({
            seq: ++sequence,
            frame: Buffer.from(part).toString("base64"),
        }));
        if (upload) await upload(frames);
        else {
            const result = await chunkedPost(base, token, generation, frames, name);
            assert.equal(result.status, 200);
            assert.deepEqual(result.body, { acceptedThrough: sequence, generation });
        }
    });
    const waitReconciled = barrier();
    const serving = serve(channel, methods, name, options, waitReconciled.resolve).catch(
        (error: unknown) => {
            errors.push(error);
        },
    );
    const pumping = (async () => {
        let buffered = "";
        const decoder = new TextDecoder();
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done) return;
            buffered += decoder.decode(chunk.value, { stream: true });
            let boundary = buffered.indexOf("\n\n");
            while (boundary >= 0) {
                const event = buffered.slice(0, boundary);
                buffered = buffered.slice(boundary + 2);
                const lines = event.split("\n");
                const kind = lines
                    .find((line) => line.startsWith("event:"))
                    ?.slice(6)
                    .trim();
                if (kind === "frame") {
                    const id = lines.find((line) => line.startsWith("id:"));
                    const data = lines.find((line) => line.startsWith("data:"));
                    assert.ok(id);
                    assert.ok(data);
                    ids.push(Number(id.slice(3).trim()));
                    channel.emit(Buffer.from(data.slice(5).trim(), "base64"));
                }
                boundary = buffered.indexOf("\n\n");
            }
        }
    })();
    const cleanups = streamCleanups.get(t);
    assert.ok(cleanups, "SSE worker must belong to an isolated Round6 fixture");
    cleanups.push(async () => {
        await reader.cancel();
        channel.finish();
        await pumping;
        await serving;
    });
    return {
        methods,
        ids,
        errors,
        pumping,
        sequence: () => sequence,
        waitReconciled: waitReconciled.promise,
        drain: () => channel.drain(),
        cancel: () => reader.cancel(),
        finish: () => channel.finish(),
    };
}
