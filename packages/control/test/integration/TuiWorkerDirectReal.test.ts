import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { Instance } from "@portable-devshell/core/instance";
import { ReverseConnections } from "@portable-devshell/core";
import { HttpHost } from "@portable-devshell/mcp/testing";
import {
    CONTROL_PROTOCOL_VERSION,
    ChannelBase,
    Endpoint,
    PEER_CONTROL_PORT,
    PeerLinkManager,
    Rpc,
    bindObjectPath,
    createServerTransport,
    createTerminalTransport,
    normalizeConfigInstanceDraft,
    routeModule,
    type ControlHostDefinition,
    type PeerOfferExchangeResult,
    type SignedPeerCredential,
} from "@portable-devshell/shared";

import { TuiControlTerminalPtyFactory } from "../../../tui/src/terminal/control/Pty.ts";
import { createWorkerBridgePeerDialer } from "../../../tui/src/terminal/control/WebRtcDialer.ts";
import { PeerCoordinator, createPeerControlObject } from "../../src/server/peer/index.ts";
import {
    createObjectCore,
    createObjectRouteModule,
    registerControlObjects,
} from "../../src/object/Public.ts";
import { InstanceRegistry } from "../../src/instance/Registry.ts";
import { ReverseCredentials } from "../../src/instance/reverse/Credentials.ts";
import { ReverseCredentialStore } from "../../src/instance/reverse/credential/Store.ts";
import { ReverseIngress } from "../../src/server/reverse/Ingress.ts";
import { ControlTransportServer } from "../../src/server/transport/endpoint/Server.ts";
import { createTestTempDirectory } from "../../../../test/TestTempDirectory.ts";
import { createTestObjectRegistry } from "../support/ObjectRegistry.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const WORKER_BIN = join(
    REPO_ROOT,
    "target",
    "debug",
    process.platform === "win32" ? "devshell-worker.exe" : "devshell-worker",
);

async function hasWorkerBinary(): Promise<boolean> {
    try {
        await access(WORKER_BIN);
        return true;
    } catch {
        return false;
    }
}

class MemoryChannel extends ChannelBase {
    peer?: MemoryChannel;

    async write(data: Uint8Array): Promise<void> {
        if (this.closed) throw this.closeError("Channel closed.");
        const copy = Uint8Array.from(data);
        queueMicrotask(() => {
            if (this.peer && !this.peer.closed) {
                this.peer.emitData(copy);
            }
        });
    }

    close(error?: Error): void {
        if (this.closed) return;
        this.finish(error);
        const peer = this.peer;
        this.peer = undefined;
        if (peer && !peer.closed) {
            peer.finish(error);
        }
    }
}

function createChannelPair(): [MemoryChannel, MemoryChannel] {
    const a = new MemoryChannel();
    const b = new MemoryChannel();
    a.peer = b;
    b.peer = a;
    return [a, b];
}

async function waitUntil(
    predicate: () => boolean,
    timeoutMs: number,
    describe: () => string,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Timed out after ${timeoutMs}ms: ${describe()}`);
}

test(
    "Real TUI -> Control terminal.directOffer -> Rust devshell-worker Process Host PTY direct WebRTC E2E",
    { timeout: 35_000 },
    async (t) => {
        if (!(await hasWorkerBinary())) {
            t.skip(`devshell-worker binary not built at ${WORKER_BIN}`);
            return;
        }

        const controlHome = await createTestTempDirectory("devshell-tui-direct-control");
        const workerHome = await createTestTempDirectory("devshell-tui-direct-worker");
        const workspace = join(workerHome, "workspace");
        const xdgRuntime = join(workerHome, "xdg");
        await mkdir(workspace, { recursive: true });
        await mkdir(xdgRuntime, { mode: 0o700, recursive: true });
        const workerEnv = {
            ...process.env,
            HOME: workerHome,
            USERPROFILE: workerHome,
            XDG_RUNTIME_DIR: xdgRuntime,
        };

        const instanceName = "tui-direct-real";
        const instance = Instance.create(
            normalizeConfigInstanceDraft({
                enabled: true,
                name: instanceName,
                provider: "reverse",
            }),
        );
        const registry = new InstanceRegistry([instance]);
        const objectRegistry = createTestObjectRegistry(t);
        const credentialStore = new ReverseCredentialStore(objectRegistry);
        const publicHost = new HttpHost({
            listenHost: "127.0.0.1",
            listenPort: 0,
            publicBaseUrl: "http://127.0.0.1/base",
        });
        const connections = new ReverseConnections({ instances: registry });
        const credentials = new ReverseCredentials({
            credentialStore,
            instanceRegistry: registry,
            objectRegistry,
            publicBaseUrl: "http://127.0.0.1/base",
        });
        const ingress = new ReverseIngress({
            connections,
            credentials,
            publicBaseUrl: "http://127.0.0.1/base",
        });
        ingress.install(publicHost);
        await publicHost.start();

        t.after(async () => {
            await execFileAsync(WORKER_BIN, ["stop", "--instance", instanceName], {
                env: workerEnv,
            }).catch(() => undefined);
            await execFileAsync(WORKER_BIN, ["retire", "--instance", instanceName], {
                env: workerEnv,
            }).catch(() => undefined);
            ingress.stop();
            await publicHost.stop();
            connections.stop();
            await instance.close();
            await rm(controlHome, { force: true, recursive: true });
            await rm(workerHome, { force: true, recursive: true });
        });

        const peerCoordinator = new PeerCoordinator();
        const objectCore = createObjectCore();
        const registered = registerControlObjects(objectCore, [
            createPeerControlObject(peerCoordinator),
        ]);
        const objectPort = createObjectRouteModule({ objectCore });
        t.after(() => {
            registered.dispose();
            objectCore.dispose();
        });
        const [serverChannel, tuiChannel] = createChannelPair();
        let acceptServerChannel:
            | ((connection: {
                  admission: {
                      allowedPeers: readonly "tui"[];
                      subject: { id: string; kind: "local-owner" };
                  };
                  channel: MemoryChannel;
              }) => void)
            | undefined;
        const server = new ControlTransportServer({
            listeners: [
                {
                    start: async (onChannel) => {
                        acceptServerChannel = onChannel as typeof acceptServerChannel;
                    },
                    close: async () => undefined,
                },
            ],
            onSessionNegotiated: ({ connectionId, host, peer }) => {
                peerCoordinator.registerNode({
                    host,
                    kind: peer === "tui" ? "tui" : "cli",
                    ownerToken: connectionId,
                    capabilities: ["peer_direct"],
                });
            },
            routes: {
                hosts: (): ControlHostDefinition[] => [
                    {
                        host: "@control",
                        ports: [
                            routeModule("server", {
                                hello: () => ({
                                    capabilities: ["request", "stream"],
                                    protocolVersion: CONTROL_PROTOCOL_VERSION,
                                }),
                            }),
                            objectPort,
                        ],
                    },
                    instance.host(),
                ],
                onChange: () => () => undefined,
            },
        });
        await server.start();
        acceptServerChannel?.({
            admission: {
                allowedPeers: ["tui"],
                subject: { id: "tui-e2e", kind: "local-owner" },
            },
            channel: serverChannel,
        });
        const tuiEndpoint = new Endpoint({
            connectChannel: async () => tuiChannel,
        });

        t.after(async () => {
            tuiEndpoint.close();
            serverChannel.close();
            await server.close();
        });

        await createServerTransport(tuiEndpoint, {
            clientKind: "tui",
        }).hello();

        const publicPort = (publicHost.address as { port: number }).port;
        const publicBaseUrl = `http://127.0.0.1:${publicPort}/base`;
        credentials.setPublicBaseUrl(publicBaseUrl);
        ingress.setPublicBaseUrl(publicBaseUrl);

        const code = await credentialStore.createDeviceCode(instanceName);
        await execFileAsync(
            WORKER_BIN,
            ["enroll", "--controller", publicBaseUrl, "--device-code", code.deviceCode],
            { env: workerEnv },
        );

        await waitUntil(
            () => instance.supervision.snapshot().ready === true,
            15_000,
            () => JSON.stringify(instance.supervision.snapshot()),
        );

        const terminalTransport = createTerminalTransport(tuiEndpoint, instanceName);
        const factory = new TuiControlTerminalPtyFactory({
            client: () => terminalTransport,
            direct: {
                connectTimeoutMs: 10_000,
                enabled: true,
                workerExecutable: WORKER_BIN,
            },
            workspaceForInstance: () => workspace,
        });

        const pty = factory.create(instanceName)(instanceName, [], {
            columns: 80,
            environment: {},
            rows: 24,
        });
        t.after(() => pty.kill());

        let output = "";
        pty.onData((chunk) => {
            output += chunk;
        });

        // Wait for real Make-Before-Break upgrade to direct WebRTC into Rust devshell-worker.
        await waitUntil(
            () => factory.linkMode(instanceName) === "direct",
            10_000,
            () => `linkMode=${factory.linkMode(instanceName)} output=${JSON.stringify(output)}`,
        );

        // Send a real shell command directly over the WebRTC DataChannel to the Process Host PTY.
        pty.write("echo TUI_WORKER_DIRECT_E2E_OK\r");
        await waitUntil(
            () => output.includes("TUI_WORKER_DIRECT_E2E_OK"),
            10_000,
            () => `waiting for direct PTY echo, got=${JSON.stringify(output)}`,
        );

        // Verify P1-04 (resize returns updated version) + subsequent input + P1-05 (UTF-8 multi-byte).
        pty.resize(100, 30);
        pty.write("echo RESIZE_UTF8_你好🚀_OK\r");
        await waitUntil(
            () => output.includes("RESIZE_UTF8_你好🚀_OK"),
            10_000,
            () => `waiting for resize+utf8 echo, got=${JSON.stringify(output)}`,
        );

        assert.equal(factory.linkMode(instanceName), "direct");
        assert.ok(output.includes("TUI_WORKER_DIRECT_E2E_OK"));
        assert.ok(output.includes("RESIZE_UTF8_你好🚀_OK"));

        // 2. Verify Unified Peer Route (`PeerLinkManager` -> `@control:peer` `offer` ->
        //    Rust Worker `peer.acceptOffer` -> real str0m UDP/DTLS -> `TerminalStreamFactory`
        //    `terminal:attach`) with legacy `directOffer` explicitly omitted so fallback is impossible.
        const { endpoint: workerEndpoint, workerHost } = instance.workerTransport;
        const trustRequest = async (method: string, payload: Record<string, unknown>) => {
            const rpc = new Rpc(await workerEndpoint.connect(workerHost, PEER_CONTROL_PORT));
            try {
                return await rpc.request(method, payload);
            } finally {
                rpc.close();
            }
        };
        peerCoordinator.registerNode({
            host: workerHost,
            kind: "worker",
            instance: instanceName,
            capabilities: ["peer_direct"],
            isOnline: () => workerEndpoint.connected,
            configureTrust: async (authorityKey) => {
                const result = (await trustRequest("peer.trust", { authorityKey })) as {
                    publicKey: string;
                };
                return result.publicKey;
            },
            installCredential: async (credential) => {
                await trustRequest("peer.installCredential", { credential });
            },
            revokeCredential: async (grantId) => {
                await trustRequest("peer.revokeCredential", { grantId });
            },
            resolveTerminalScope: ({ terminalId, generation, takeover }) => {
                const scope = instance.terminalDirectScope(terminalId);
                if (scope.generation === undefined || scope.generation !== generation)
                    throw new Error("Terminal generation changed.");
                return {
                    terminalId,
                    generation: scope.generation,
                    allowTakeover: scope.pty !== false && takeover !== false,
                    seqOffset: scope.seqOffset,
                };
            },
            acceptOffer: async (grant, offerSdp, signal) => {
                const conn = await workerEndpoint.connect(workerHost, PEER_CONTROL_PORT, signal);
                const rpc = new Rpc(conn);
                try {
                    return (await rpc.request("peer.acceptOffer", { grant, offerSdp }, signal)) as {
                        answerSdp: string;
                    };
                } finally {
                    rpc.close();
                }
            },
            revokeGrant: async (grantId, reason) => {
                const conn = await workerEndpoint.connect(workerHost, PEER_CONTROL_PORT);
                const rpc = new Rpc(conn);
                try {
                    await rpc.request("peer.revoke", { grantId, reason });
                } finally {
                    rpc.close();
                }
            },
        });

        const peerControlPort = bindObjectPath(tuiEndpoint, "/network/peers");
        const tuiPeerManager = new PeerLinkManager({
            endpoint: tuiEndpoint,
            dialer: createWorkerBridgePeerDialer({
                workerExecutable: WORKER_BIN,
            }),
            signaler: {
                exchangeOffer: async (input, signal) =>
                    (await peerControlPort.invoke(
                        "offer",
                        {
                            targetHost: input.targetHost,
                            offerSdp: input.offerSdp,
                        },
                        { signal },
                    )) as unknown as PeerOfferExchangeResult,
            },
        });
        t.after(() => tuiPeerManager.close());

        const unifiedOnlyClient = {
            attach: terminalTransport.attach,
            kill: terminalTransport.kill,
            list: terminalTransport.list,
            open: terminalTransport.open,
        };
        const unifiedFactory = new TuiControlTerminalPtyFactory({
            client: () => unifiedOnlyClient,
            direct: {
                connectTimeoutMs: 10_000,
                enabled: true,
                endpoint: tuiEndpoint,
                peerManager: tuiPeerManager,
                targetHostForInstance: () => workerHost,
                resolveTerminalScope: async (input, signal) => {
                    const issued = await peerControlPort.invoke<
                        SignedPeerCredential & {
                            terminalScope: {
                                terminalId: string;
                                generation: number;
                                allowTakeover: boolean;
                                seqOffset: number;
                            };
                        }
                    >(
                        "authorize",
                        {
                            targetHost: input.targetHost,
                            allowedPorts: ["terminal"],
                            publicKey: await tuiEndpoint.securePublicKey(),
                            metadata: {
                                terminalId: input.terminalId,
                                generation: input.generation,
                                ...(input.takeover === undefined
                                    ? {}
                                    : { takeover: input.takeover }),
                            },
                        },
                        { signal },
                    );
                    await tuiEndpoint.installPeerCredential(issued);
                    return issued.terminalScope;
                },
                workerExecutable: WORKER_BIN,
            },
            workspaceForInstance: () => workspace,
        });

        const unifiedPty = unifiedFactory.create(instanceName)(instanceName, [], {
            columns: 80,
            environment: {},
            rows: 24,
        });
        t.after(() => unifiedPty.kill());

        let unifiedOutput = "";
        unifiedPty.onData((chunk) => {
            unifiedOutput += chunk;
        });

        await waitUntil(
            () =>
                unifiedFactory.linkMode(instanceName) === "direct" &&
                tuiEndpoint.hasPeer(workerHost),
            10_000,
            () =>
                `unified linkMode=${unifiedFactory.linkMode(instanceName)} hasPeer=${tuiEndpoint.hasPeer(workerHost)} output=${JSON.stringify(unifiedOutput)}`,
        );

        unifiedPty.write("echo UNIFIED_PEER_TERMINAL_ATTACH_OK\r");
        await waitUntil(
            () => unifiedOutput.includes("UNIFIED_PEER_TERMINAL_ATTACH_OK"),
            10_000,
            () => `waiting for unified direct PTY echo, got=${JSON.stringify(unifiedOutput)}`,
        );

        unifiedPty.resize(100, 30);
        unifiedPty.write("echo UNIFIED_UTF8_你好🚀_OK\r");
        await waitUntil(
            () => unifiedOutput.includes("UNIFIED_UTF8_你好🚀_OK"),
            10_000,
            () => `waiting for unified resize+utf8 echo, got=${JSON.stringify(unifiedOutput)}`,
        );

        assert.equal(unifiedFactory.linkMode(instanceName), "direct");
        assert.equal(tuiEndpoint.hasPeer(workerHost), true);
    },
);
