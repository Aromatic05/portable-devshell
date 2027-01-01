import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import * as DS from "@portable-devshell/shared";

import { WorkerManagedProcess, normalizeWorkerEnv } from "../src/WorkerProcess.js";

function createStreamPair(): {
    readonly clientEndpoint: DS.Endpoint;
    readonly serverEndpoint: DS.Endpoint;
    openPair: () => Promise<{
        readonly client: DS.MessageStream;
        readonly server: DS.MessageStream;
    }>;
} {
    const c2s = new PassThrough();
    const s2c = new PassThrough();
    const clientChannel = new DS.StreamChannel(s2c, c2s);
    const serverChannel = new DS.StreamChannel(c2s, s2c);
    const clientEndpoint = new DS.Endpoint({
        host: "client",
        connectChannel: async () => clientChannel,
    });
    const serverEndpoint = new DS.Endpoint({ host: "server" });
    serverEndpoint.accept(serverChannel);
    const serverStreamProtocol = new DS.Stream(serverEndpoint.bind("process"));
    let resolveServer!: (s: DS.MessageStream) => void;
    const serverReady = new Promise<DS.MessageStream>((resolve) => {
        resolveServer = resolve;
    });
    serverStreamProtocol.onOpen((stream) => {
        resolveServer(stream);
    });
    return {
        clientEndpoint,
        serverEndpoint,
        async openPair() {
            const conn = await clientEndpoint.connect("server", "process");
            const clientProtocol = new DS.Stream(conn);
            const client = await clientProtocol.open("exec", { executable: "echo" });
            const server = await serverReady;
            return { client, server };
        },
    };
}

describe("WorkerManagedProcess", () => {
    it("streams stdin to worker and stdout back, exiting cleanly on close", async () => {
        const pair = createStreamPair();
        try {
            const { client, server } = await pair.openPair();
            const proc = new WorkerManagedProcess(client);

            const received: string[] = [];
            proc.stdout.setEncoding("utf8");
            proc.stdout.on("data", (chunk: string) => received.push(chunk));

            const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
                (resolve) => {
                    proc.once("exit", (code, signal) => resolve({ code, signal }));
                },
            );

            // Echo server over the raw MessageStream
            const serverLoop = (async () => {
                while (true) {
                    const msg = await server.readMessage();
                    if (msg.type === "data" && msg.bytes) {
                        const text = Buffer.from(msg.bytes).toString("utf8");
                        await server.write(Buffer.from(`echo:${text}`, "utf8"));
                    } else if (msg.type === "fin") {
                        await server.close();
                        return;
                    }
                }
            })();

            proc.stdin.write('{"jsonrpc":"2.0","id":1}\n');
            proc.stdin.end();

            const exit = await exitPromise;
            await serverLoop;
            assert.equal(exit.code, 0);
            assert.equal(exit.signal, null);
            assert.equal(received.join(""), 'echo:{"jsonrpc":"2.0","id":1}\n');
        } finally {
            pair.clientEndpoint.close();
            pair.serverEndpoint.close();
        }
    });

    it("propagates non-zero exit code and stderr summary on worker cancel", async () => {
        const pair = createStreamPair();
        try {
            const { client, server } = await pair.openPair();
            const proc = new WorkerManagedProcess(client);

            const stderrChunks: string[] = [];
            proc.stderr.setEncoding("utf8");
            proc.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));

            const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
                (resolve) => {
                    proc.once("exit", (code, signal) => resolve({ code, signal }));
                },
            );

            await server.cancel({
                message: "process.exec exited with status exit status: 42: boom on stderr",
            });

            const exit = await exitPromise;
            assert.equal(exit.code, 42);
            assert.equal(exit.signal, null);
            assert.match(stderrChunks.join(""), /boom on stderr/);
        } finally {
            pair.clientEndpoint.close();
            pair.serverEndpoint.close();
        }
    });

    it("terminates cleanly on dispose() without polluting stderr", async () => {
        const pair = createStreamPair();
        try {
            const { client } = await pair.openPair();
            const proc = new WorkerManagedProcess(client);

            const stderrChunks: string[] = [];
            proc.stderr.setEncoding("utf8");
            proc.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));

            await proc.dispose(1000);
            assert.equal(proc.exitCode, null);
            assert.equal(proc.signalCode, "SIGTERM");
            assert.equal(stderrChunks.join(""), "");
        } finally {
            pair.clientEndpoint.close();
            pair.serverEndpoint.close();
        }
    });

    it("normalizes env by mapping undefined entries to null removals", () => {
        assert.equal(normalizeWorkerEnv(undefined), undefined);
        assert.equal(normalizeWorkerEnv({}), undefined);
        assert.deepEqual(normalizeWorkerEnv({ A: undefined }), { A: null });
        assert.deepEqual(normalizeWorkerEnv({ A: "1", B: undefined, C: "" }), {
            A: "1",
            B: null,
            C: "",
        });
    });
});
