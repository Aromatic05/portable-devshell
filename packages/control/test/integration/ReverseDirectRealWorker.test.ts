import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, rm } from "node:fs/promises";
import https from "node:https";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { Instance } from "@portable-devshell/core/instance";
import { ReverseConnections } from "@portable-devshell/core";
import { HttpHost } from "@portable-devshell/mcp/testing";
import { normalizeConfigInstanceDraft } from "@portable-devshell/shared";

import { InstanceRegistry } from "../../src/instance/Registry.ts";
import { ReverseCredentials } from "../../src/instance/reverse/Credentials.ts";
import { ReverseCredentialStore } from "../../src/instance/reverse/credential/Store.ts";
import { generateReverseDirectCertificate } from "../../src/server/reverse/Certificate.ts";
import { ReverseDirectHost } from "../../src/server/reverse/DirectHost.ts";
import { ReverseIngress } from "../../src/server/reverse/Ingress.ts";
import { ControlHttpServer } from "../../src/server/http/index.ts";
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

test(
    "Real Rust devshell-worker upgrades Make-Before-Break over pinned TLS and falls back to relay when direct drops",
    { timeout: 30_000 },
    async (t) => {
        if (!(await hasWorkerBinary())) {
            t.skip(`devshell-worker binary not built at ${WORKER_BIN}`);
            return;
        }

        const controlHome = await createTestTempDirectory("devshell-real-direct-control");
        const workerHome = await createTestTempDirectory("devshell-real-direct-worker");
        const xdgRuntime = join(workerHome, "xdg");
        await mkdir(xdgRuntime, { mode: 0o700, recursive: true });
        const workerEnv = {
            ...process.env,
            HOME: workerHome,
            USERPROFILE: workerHome,
            XDG_RUNTIME_DIR: xdgRuntime,
        };

        const instanceName = "real-direct-test";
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
        const directHost = new ReverseDirectHost({
            config: {
                advertisePorts: ["127.0.0.1"],
                direct: true,
                excludeInterfaces: [],
                includeInterfaces: [],
                listenHost: "127.0.0.1",
                listenPort: 0,
                mode: "legacy",
                stunServers: [],
            },
            homeDirectory: controlHome,
            onUpgrade: (req, socket, head) =>
                ingress.handleDirectWebSocketUpgrade(req, socket, head),
        });
        ingress.setDirectEndpointsProvider(() => directHost.createEndpointsMessage());
        ingress.install(publicHost);
        await publicHost.start();
        await directHost.start();

        t.after(async () => {
            await execFileAsync(WORKER_BIN, ["stop", "--instance", instanceName], {
                env: workerEnv,
            }).catch(() => undefined);
            await directHost.stop();
            ingress.stop();
            await publicHost.stop();
            connections.stop();
            await instance.close();
            await rm(controlHome, { force: true, recursive: true });
            await rm(workerHome, { force: true, recursive: true });
        });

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

        // Real Rust worker starts on Relay, receives DSR2:ctrl endpoints, verifies SPKI,
        // and promotes Make-Before-Break to Direct TLS WSS.
        await waitUntil(
            () =>
                instance.supervision.snapshot().ready === true &&
                instance.supervision.snapshot().reverse?.linkMode === "direct",
            15_000,
            () => JSON.stringify(instance.supervision.snapshot()),
        );

        const directSnap = instance.supervision.snapshot();
        assert.equal(directSnap.reverse?.linkMode, "direct");
        assert.equal(directSnap.reverse?.endpointScope, "campus");
        const directGen = directSnap.reverse?.generation ?? 0;
        assert.ok(directGen >= 2, `expected promoted generation >= 2, got ${directGen}`);

        // Simulate leaving LAN/campus: stop DirectHost and verify fast fallback to Relay.
        await directHost.stop();
        await waitUntil(
            () =>
                instance.supervision.snapshot().ready === true &&
                instance.supervision.snapshot().reverse?.linkMode === "relay" &&
                (instance.supervision.snapshot().reverse?.generation ?? 0) > directGen,
            10_000,
            () => JSON.stringify(instance.supervision.snapshot()),
        );

        const relaySnap = instance.supervision.snapshot();
        assert.equal(relaySnap.reverse?.linkMode, "relay");
        assert.equal(relaySnap.reverse?.endpointScope, "public");
    },
);

test(
    "Real Rust devshell-worker rejects forged TLS cert during handshake with zero HTTP requests sent",
    { timeout: 25_000 },
    async (t) => {
        if (!(await hasWorkerBinary())) {
            t.skip(`devshell-worker binary not built at ${WORKER_BIN}`);
            return;
        }

        const controlHome = await createTestTempDirectory("devshell-real-hijack-control");
        const workerHome = await createTestTempDirectory("devshell-real-hijack-worker");
        const xdgRuntime = join(workerHome, "xdg");
        await mkdir(xdgRuntime, { mode: 0o700, recursive: true });
        const workerEnv = {
            ...process.env,
            HOME: workerHome,
            USERPROFILE: workerHome,
            XDG_RUNTIME_DIR: xdgRuntime,
        };

        const legitimateCert = generateReverseDirectCertificate("legit-control");
        const rogueCert = generateReverseDirectCertificate("rogue-attacker");
        let rogueHttpRequests = 0;
        let rogueUpgrades = 0;
        const rogueServer = https.createServer(
            { cert: rogueCert.certPem, key: rogueCert.keyPem },
            (_req, res) => {
                rogueHttpRequests += 1;
                res.statusCode = 204;
                res.end();
            },
        );
        rogueServer.on("upgrade", (_req, socket) => {
            rogueUpgrades += 1;
            socket.destroy();
        });
        await new Promise<void>((resolveListen) => {
            rogueServer.listen(0, "127.0.0.1", () => resolveListen());
        });
        const roguePort = (rogueServer.address() as { port: number }).port;

        const instanceName = "real-hijack-test";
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
            directEndpoints: () => ({
                candidates: [
                    {
                        priority: 120,
                        probeUrl: `https://127.0.0.1:${roguePort}/reverse/v1/probe`,
                        scope: "lan",
                        url: `wss://127.0.0.1:${roguePort}/reverse/v1/connect`,
                    },
                ],
                probeToken: "dummy.token",
                spkiSha256: legitimateCert.spkiSha256,
                ttlSec: 300,
                type: "endpoints",
                version: 1,
            }),
            publicBaseUrl: "http://127.0.0.1/base",
        });
        ingress.install(publicHost);
        await publicHost.start();

        t.after(async () => {
            await execFileAsync(WORKER_BIN, ["stop", "--instance", instanceName], {
                env: workerEnv,
            }).catch(() => undefined);
            await new Promise<void>((resolveClose) => rogueServer.close(() => resolveClose()));
            ingress.stop();
            await publicHost.stop();
            connections.stop();
            await instance.close();
            await rm(controlHome, { force: true, recursive: true });
            await rm(workerHome, { force: true, recursive: true });
        });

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
            10_000,
            () => JSON.stringify(instance.supervision.snapshot()),
        );

        // Give the background probe thread plenty of time to hit the rogue TLS server and abort.
        await new Promise((resolveWait) => setTimeout(resolveWait, 1500));

        assert.equal(
            rogueHttpRequests,
            0,
            "rogue server must receive zero HTTP requests before TLS pin fails",
        );
        assert.equal(rogueUpgrades, 0, "rogue server must receive zero WebSocket upgrades");
        assert.equal(instance.supervision.snapshot().ready, true);
        assert.equal(instance.supervision.snapshot().reverse?.linkMode, "relay");
    },
);

test(
    "Unified single-port TLS-peek mux upgrades real Rust devshell-worker from Relay to pinned TLS Direct on the same port",
    { timeout: 30_000 },
    async (t) => {
        if (!(await hasWorkerBinary())) {
            t.skip(`devshell-worker binary not built at ${WORKER_BIN}`);
            return;
        }

        const controlHome = await createTestTempDirectory("devshell-real-unified-control");
        const workerHome = await createTestTempDirectory("devshell-real-unified-worker");
        const xdgRuntime = join(workerHome, "xdg");
        await mkdir(xdgRuntime, { mode: 0o700, recursive: true });
        const workerEnv = {
            ...process.env,
            HOME: workerHome,
            USERPROFILE: workerHome,
            XDG_RUNTIME_DIR: xdgRuntime,
        };

        const instanceName = "real-unified-test";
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
        const directHost = new ReverseDirectHost({
            config: {
                advertisePorts: ["127.0.0.1"],
                direct: true,
                excludeInterfaces: [],
                includeInterfaces: [],
                listenHost: "127.0.0.1",
                listenPort: 0,
                mode: "unified",
                stunServers: [],
            },
            homeDirectory: controlHome,
            onUpgrade: (req, socket, head) =>
                ingress.handleDirectWebSocketUpgrade(req, socket, head),
        });
        const httpServer = new ControlHttpServer();
        await directHost.prepareShared(0);
        httpServer.setTlsMux(
            { listenHost: "127.0.0.1", listenPort: 0 },
            {
                handleTlsSocket: (socket) => directHost.handleTlsSocket(socket),
                loopbackOnlyPlaintext: true,
            },
        );
        const lease = httpServer.acquire({ listenHost: "127.0.0.1", listenPort: 0 });
        ingress.setDirectEndpointsProvider(() => directHost.createEndpointsMessage());
        ingress.install(lease);
        await lease.start();

        const bound = lease.address;
        assert.ok(bound !== null && typeof bound === "object");
        const sharedPort = bound.port;
        directHost.setSharedPort(sharedPort);

        t.after(async () => {
            await execFileAsync(WORKER_BIN, ["stop", "--instance", instanceName], {
                env: workerEnv,
            }).catch(() => undefined);
            await directHost.stop();
            ingress.stop();
            await httpServer.close();
            connections.stop();
            await instance.close();
            await rm(controlHome, { force: true, recursive: true });
            await rm(workerHome, { force: true, recursive: true });
        });

        const publicBaseUrl = `http://127.0.0.1:${sharedPort}/base`;
        credentials.setPublicBaseUrl(publicBaseUrl);
        ingress.setPublicBaseUrl(publicBaseUrl);

        const code = await credentialStore.createDeviceCode(instanceName);
        await execFileAsync(
            WORKER_BIN,
            ["enroll", "--controller", publicBaseUrl, "--device-code", code.deviceCode],
            { env: workerEnv },
        );

        // Real Rust worker enrolls via plaintext loopback HTTP, connects via Relay on sharedPort,
        // and upgrades Make-Before-Break over pinned TLS on the EXACT SAME sharedPort!
        await waitUntil(
            () =>
                instance.supervision.snapshot().ready === true &&
                instance.supervision.snapshot().reverse?.linkMode === "direct",
            15_000,
            () => JSON.stringify(instance.supervision.snapshot()),
        );

        const snap = instance.supervision.snapshot();
        assert.equal(snap.reverse?.linkMode, "direct");
        assert.equal(snap.reverse?.endpointScope, "campus");
        assert.ok(
            snap.reverse?.directEndpoint?.includes(String(sharedPort)),
            `expected directEndpoint to use sharedPort ${sharedPort}, got ${snap.reverse?.directEndpoint}`,
        );
    },
);

async function waitUntil(
    predicate: () => boolean,
    timeoutMs: number,
    describe: () => string,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    throw new Error(`Timed out after ${timeoutMs}ms: ${describe()}`);
}
