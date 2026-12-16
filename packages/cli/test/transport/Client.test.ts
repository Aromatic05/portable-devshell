import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname } from "node:path";
import test from "node:test";

import { CONTROL_PROTOCOL_VERSION, Endpoint, LocalChannel, Rpc } from "@portable-devshell/shared";
import { resolveControlSocketPath } from "@portable-devshell/shared/testing";

import {
    createCliClients,
    negotiateCliControl,
} from "../../src/transport/Client.js";
import {
    createTestIpcPath,
    installUniqueWindowsTestIdentity,
} from "../../../../test/TestPlatformSupport.js";
import { CliMain } from "../../src/app/Main.js";
import { createTestTempDirectory } from "../../../../test/TestTempDirectory.js";

test("module CLI clients perform control rpc over unix socket", async (t) => {
    const runtimeRoot = await createTestTempDirectory("cli-control");
    const socketPath = createTestIpcPath("cli-control", runtimeRoot);
    const methods: string[] = [];
    const server = createServer((socket) => {
        const endpoint = new Endpoint();
        const protocols = [
            new Rpc(endpoint.bind("server", "@control"), {
                hello: () => {
                    methods.push("server.hello");
                    return {
                        capabilities: ["request", "stream", "streamResume"],
                        protocolVersion: CONTROL_PROTOCOL_VERSION,
                    };
                },
            }),
            new Rpc(endpoint.bind("object", "@control"), {
                invoke: (payload) => {
                    const { method, path } = payload as { method: string; path: string };
                    if (path === "/control/instances" && method === "listInstances") {
                        methods.push("instance.listInstances");
                        return [
                            {
                                mcpEnabled: true,
                                name: "demo-local",
                                snapshot: {
                                    connectionState: "disconnected",
                                    daemonState: "stopped",
                                    lastSeq: 0,
                                    name: "demo-local",
                                    ready: false,
                                    status: "stopped",
                                },
                            },
                        ];
                    }
                    return {};
                },
            }),
            new Rpc(endpoint.bind("process", "demo-local"), {
                readLogs: () => {
                    methods.push("process.readLogs");
                    return [
                        {
                            at: "2026-07-08T00:00:00.000Z",
                            message: "ready\n",
                            seq: 1,
                            stream: "stdout",
                        },
                    ];
                },
            }),
        ];
        socket.once("close", () => {
            for (const protocol of protocols) protocol.close();
            endpoint.close();
        });
        void endpoint.accept(LocalChannel.accept(socket)).catch(() => undefined);
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
    });

    const clients = createCliClients({ socketPath });
    t.after(async () => {
        clients.close?.();
        await new Promise<void>((resolve, reject) => {
            server.close((error) =>
                error === undefined ? resolve() : reject(error),
            );
        });
        await rm(runtimeRoot, { force: true, recursive: true });
    });
    await negotiateCliControl(clients);
    const instances = await clients.instance.listInstances();
    const logs = await clients.runtime("demo-local").readLogs({ limit: 1 });

    assert.equal(instances[0]?.name, "demo-local");
    assert.equal(instances[0]?.snapshot.status, "stopped");
    assert.equal(logs[0]?.message, "ready\n");
    assert.deepEqual(methods, [
        "server.hello",
        "instance.listInstances",
        "process.readLogs",
    ]);
});

test("CliMain negotiates Control before a control-plane business request", async (t) => {
    const runtimeRoot = await createTestTempDirectory("cli-control-main");
    const restoreWindowsIdentity =
        installUniqueWindowsTestIdentity("cli-control-main");
    t.after(restoreWindowsIdentity);
    const socketPath = resolveControlSocketPath(runtimeRoot);
    const methods: string[] = [];
    if (process.platform !== "win32") {
        await mkdir(dirname(socketPath), { recursive: true });
    }
    const server = createServer((socket) => {
        const endpoint = new Endpoint();
        const protocols = [
            new Rpc(endpoint.bind("server", "@control"), {
                hello: () => {
                    methods.push("server.hello");
                    return {
                        capabilities: ["request", "stream", "streamResume"],
                        protocolVersion: CONTROL_PROTOCOL_VERSION,
                    };
                },
            }),
            new Rpc(endpoint.bind("extension", "@control"), {
                cliCommands: () => {
                    methods.push("extension.cliCommands");
                    return [];
                },
            }),
            new Rpc(endpoint.bind("object", "@control"), {
                invoke: (payload) => {
                    const { method, path } = payload as { method: string; path: string };
                    if (path === "/control/overview" && method === "get") {
                        methods.push("overview.get");
                        return {};
                    }
                    return {};
                },
            }),
        ];
        socket.once("close", () => {
            for (const protocol of protocols) protocol.close();
            endpoint.close();
        });
        void endpoint.accept(LocalChannel.accept(socket)).catch(() => undefined);
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
    });

    const stdout = createBuffer();
    const stderr = createBuffer();
    const cli = new CliMain({ stderr, stdout, xdgRuntimeDir: runtimeRoot });
    t.after(async () => {
        await new Promise<void>((resolve, reject) => {
            server.close((error) =>
                error === undefined ? resolve() : reject(error),
            );
        });
        await rm(runtimeRoot, { force: true, recursive: true });
    });

    assert.equal(await cli.run(["overview"]), 0);
    assert.deepEqual(methods, [
        "server.hello",
        "extension.cliCommands",
        "overview.get",
    ]);
    assert.equal(stderr.flush(), "");
    assert.equal(stdout.flush(), "{}\n");
});

test("CliMain reports control not running without auto-starting it", async () => {
    const runtimeRoot = await createTestTempDirectory("cli-missing");
    const stdout = createBuffer();
    const stderr = createBuffer();
    const cli = new CliMain({
        stderr,
        stdout,
        xdgRuntimeDir: runtimeRoot,
    });

    try {
        const exitCode = await cli.run(["instance", "list"]);
        assert.equal(exitCode, 3);
        assert.equal(stdout.flush(), "");
        assert.match(stderr.flush(), /devshell start/u);
    } finally {
        await rm(runtimeRoot, { force: true, recursive: true });
    }
});

function createBuffer(): {
    flush: () => string;
    write: (chunk: string) => void;
} {
    const chunks: string[] = [];

    return {
        flush() {
            const value = chunks.join("");
            chunks.length = 0;
            return value;
        },
        write(chunk: string) {
            chunks.push(chunk);
        },
    };
}
