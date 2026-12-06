import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import {
    Endpoint,
    LocalChannel,
    PEER_CONTROL_PORT,
    Rpc,
    type SignedPeerCredential,
    createInstanceTransport,
    createPortClient,
    createProcessTransport,
    createServerTransport,
    createTerminalTransport,
} from "@portable-devshell/shared";

import { Control } from "../../src/Control.ts";
import { ControlFactory } from "../../src/Factory.ts";
import { ControlConfigStore } from "../../src/config/store/index.ts";
import {
    resolveTestWorkerBinary,
    workerPathEnvironmentName,
} from "../../../../test/TestPlatformSupport.ts";
import { createTestTempDirectory } from "../../../../test/TestTempDirectory.ts";

async function waitUntil(
    predicate: () => Promise<boolean> | boolean,
    timeoutMs: number,
    describe: () => string,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Timed out after ${timeoutMs}ms: ${describe()}`);
}

test(
    "Production ControlServer enforces host ownership, relays encrypted terminal streams, rejects plaintext forwarding and handles offline credential issuance",
    { timeout: 30_000 },
    async (t) => {
        const worker = resolveTestWorkerBinary();
        assert.ok(
            worker,
            "ControlServer peer routing integration requires a prepared Worker binary",
        );
        const workerEnv = workerPathEnvironmentName();
        const previousWorker = process.env[workerEnv];
        process.env[workerEnv] = worker;

        const root = await createTestTempDirectory("cs-peer");
        const workspace = join(root, "ws");
        await mkdir(workspace, { recursive: true });
        const store = new ControlConfigStore();
        const server = new Control({
            configStore: store,
            homeDirectory: root,
            factory: new ControlFactory({ builtinExtensionSources: [] }),
            xdgRuntimeDir: root,
        });

        const openClient = (host: string) =>
            new Endpoint({
                host,
                connectChannel: (signal) =>
                    LocalChannel.connect(server.socketPath, { signal }),
            });

        const ownerClient = openClient("tui-owner");
        t.after(async () => {
            ownerClient.close();
            try {
                await server.stop();
            } finally {
                if (previousWorker === undefined) delete process.env[workerEnv];
                else process.env[workerEnv] = previousWorker;
                await rm(root, { force: true, recursive: true });
            }
        });

        await server.start();
        await createServerTransport(ownerClient, { clientKind: "tui" }).hello();
        const instances = createInstanceTransport(ownerClient);
        await instances.createInstance({
            name: "alpha-local",
            provider: "local",
            mcp: { enabled: false },
        });
        await createProcessTransport(ownerClient, "alpha-local").start();

        const peerPort = createPortClient(
            ownerClient,
            "@control",
            PEER_CONTROL_PORT,
        );
        const workerHost = "alpha-local-worker";

        // Wait until Worker is online in PeerCoordinator.
        await waitUntil(
            async () => {
                const info = (await peerPort.request("discover", {
                    targetHost: workerHost,
                })) as { online?: boolean };
                return info.online === true;
            },
            10_000,
            () => `waiting for ${workerHost} to become online`,
        );

        // 1. P0-1: Duplicate client host and Worker-host spoofing are rejected at server.hello.
        const dupClient = openClient("tui-owner");
        t.after(() => dupClient.close());
        await assert.rejects(
            () => createServerTransport(dupClient, { clientKind: "tui" }).hello(),
            /already owned by another active session/i,
        );
        dupClient.close();

        const spoofWorkerClient = openClient(workerHost);
        t.after(() => spoofWorkerClient.close());
        await assert.rejects(
            () =>
                createServerTransport(spoofWorkerClient, {
                    clientKind: "cli",
                }).hello(),
            /reserved by Control/i,
        );
        spoofWorkerClient.close();

        const futureWorkerClient = openClient("unregistered-worker");
        t.after(() => futureWorkerClient.close());
        await assert.rejects(
            () =>
                createServerTransport(futureWorkerClient, {
                    clientKind: "cli",
                }).hello(),
            /reserved by Control/i,
        );
        futureWorkerClient.close();

        // A raw cross-node request is not a valid Gateway operation.
        const rawRpc = new Rpc(await ownerClient.connect(workerHost, "terminal"));
        await assert.rejects(() => rawRpc.request("terminal.list", {}), /denied/i);
        rawRpc.close();

        // Unauthorized port (`core`) over ControlServer Gateway is denied cleanly.
        const gwCoreRpc = new Rpc(await ownerClient.connect(workerHost, "core"));
        t.after(() => gwCoreRpc.close());
        await assert.rejects(
            () => gwCoreRpc.request("worker.handshake", {}),
            /denied/i,
        );

        // 3. P0-3 & P1-5: Open a real terminal via Control and query authoritative terminalScope.
        const termTransport = createTerminalTransport(ownerClient, "alpha-local");
        const opened = await termTransport.open({
            cols: 80,
            rows: 24,
            workspace,
        });
        const request = {
            targetHost: workerHost,
            publicKey: await ownerClient.securePublicKey(),
            allowedPorts: ["terminal"],
            metadata: { terminalId: opened.terminalId, generation: opened.generation, takeover: false },
        };
        const issued = await peerPort.request("authorize", request) as SignedPeerCredential & {
            terminalScope: { terminalId: string; generation: number; allowTakeover: boolean; seqOffset: number };
        };
        const scope = issued.terminalScope;
        assert.equal(scope.terminalId, opened.terminalId);
        assert.equal(scope.generation, opened.generation);
        assert.equal(scope.allowTakeover, false);
        await ownerClient.installPeerCredential(issued);
        const attached = await createTerminalTransport(ownerClient, workerHost).attach({
            terminalId: scope.terminalId, generation: scope.generation,
            seqOffset: scope.seqOffset, fromSeq: 0, takeover: false,
        });
        t.after(() => attached.close());
        assert.equal((await attached.next()).kind, "seed");
        attached.close();

        // 4. Local-admin CLI peer.grants and peer.revoke(host) contract works cleanly.
        const cliClient = openClient("local-cli-admin");
        t.after(() => cliClient.close());
        await createServerTransport(cliClient, { clientKind: "cli" }).hello();
        const cliPeerPort = createPortClient(
            cliClient,
            "@control",
            PEER_CONTROL_PORT,
        );
        const allGrants = (await cliPeerPort.request("grants", {})) as {
            grants: Array<{ kind: "link" | "credential"; grantId: string }>;
        };
        assert.ok(Array.isArray(allGrants.grants));
        assert.ok(allGrants.grants.some((g) => g.kind === "credential"));
        const hostRevoke = (await cliPeerPort.request("revoke", {
            host: workerHost,
            reason: "admin cleanup",
        })) as { revoked: boolean; count: number };
        assert.equal(hostRevoke.revoked, true);
        assert.equal(hostRevoke.count, 1);

        // 5. P0-2 + P1-1 (Offline Worker): Disable instance so Worker goes offline;
        //    Gateway RPC must fail immediately with route_not_found instead of looping or timing out.
        await instances.disableInstance("alpha-local");
        await waitUntil(
            async () => {
                const info = (await peerPort.request("discover", {
                    targetHost: workerHost,
                })) as { online?: boolean };
                return info.online === false;
            },
            10_000,
            () => `waiting for ${workerHost} to go offline`,
        );

        await assert.rejects(
            () => peerPort.request("authorize", request),
            /unavailable/i,
        );
    },
);
