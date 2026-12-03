import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import test from "node:test";
import type { TLSSocket } from "node:tls";

import { HttpHost } from "@portable-devshell/mcp/testing";
import {
    Endpoint,
    Rpc,
    WORKER_PROTOCOL_VERSION,
    asInstanceName,
    normalizeConfigInstanceDraft,
    type Channel,
    type JsonValue,
    type ReverseDirectEndpointsControlMessage,
} from "@portable-devshell/shared";
import WebSocket from "ws";

import { Instance } from "@portable-devshell/core/instance";
import { ReverseConnections } from "@portable-devshell/core";
import { InstanceRegistry } from "../../src/instance/Registry.ts";
import { ReverseCredentials } from "../../src/instance/reverse/Credentials.ts";
import { ReverseCredentialStore } from "../../src/instance/reverse/credential/Store.ts";
import { ReverseDirectHost } from "../../src/server/reverse/DirectHost.ts";
import { ReverseIngress } from "../../src/server/reverse/Ingress.ts";
import { createTestTempDirectory } from "../../../../test/TestTempDirectory.ts";

test("v3 stays backward-compatible while v4 receives direct endpoints and upgrades Make-Before-Break over pinned TLS", async () => {
    const home = await createTestTempDirectory("devshell-reverse-direct");
    const instance = Instance.create(
        normalizeConfigInstanceDraft({
            enabled: true,
            name: "reverse-direct-test",
            provider: "reverse",
        }),
    );
    const registry = new InstanceRegistry([instance]);
    const credentialStore = new ReverseCredentialStore(home);
    const server = new HttpHost({
        listenHost: "127.0.0.1",
        listenPort: 0,
        publicBaseUrl: "http://127.0.0.1/base",
    });
    const connections = new ReverseConnections({ instances: registry });
    const credentials = new ReverseCredentials({
        credentialStore,
        instanceRegistry: registry,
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
        homeDirectory: home,
        onUpgrade: (req, socket, head) =>
            ingress.handleDirectWebSocketUpgrade(req, socket, head),
    });
    ingress.setDirectEndpointsProvider(() => directHost.createEndpointsMessage());
    ingress.install(server);
    await server.start();
    await directHost.start();

    try {
        const publicPort = (server.address as { port: number }).port;
        const code = await credentialStore.createDeviceCode("reverse-direct-test");
        const enrollRes = await fetch(
            `http://127.0.0.1:${publicPort}/base/reverse/v1/enroll`,
            {
                body: JSON.stringify({
                    arch: "x64",
                    deviceCode: code.deviceCode,
                    os: "test",
                    workerVersion: "test",
                }),
                headers: { "content-type": "application/json" },
                method: "POST",
            },
        );
        assert.equal(enrollRes.status, 200);
        const { deviceToken } = (await enrollRes.json()) as { deviceToken: string };

        // 1. v3 client connects and must NOT receive DSR2:ctrl frames.
        const v3Client = connectMockWorker({
            generation: 1,
            protocol: "devshell-worker-transport.v3",
            token: deviceToken,
            url: `ws://127.0.0.1:${publicPort}/base/reverse/v1/connect`,
        });
        await v3Client.ready;
        assert.equal(v3Client.negotiatedProtocol, "devshell-worker-transport.v3");
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(v3Client.controlMessages.length, 0);

        // 2. v4 client replaces v3 on public relay and receives DSR2:ctrl endpoints.
        const v3Closed = v3Client.closed;
        const v4Relay = connectMockWorker({
            generation: 2,
            protocol: "devshell-worker-transport.v4",
            token: deviceToken,
            url: `ws://127.0.0.1:${publicPort}/base/reverse/v1/connect`,
        });
        await v4Relay.ready;
        await v3Closed;
        assert.equal(v4Relay.negotiatedProtocol, "devshell-worker-transport.v4");
        await waitUntil(() => v4Relay.controlMessages.length > 0);
        assert.equal(instance.supervision.snapshot().reverse?.linkMode, "relay");
        assert.equal(instance.supervision.snapshot().reverse?.endpointScope, "public");

        const endpoints = v4Relay.controlMessages[0] as ReverseDirectEndpointsControlMessage;
        assert.equal(endpoints.type, "endpoints");
        assert.equal(endpoints.spkiSha256, directHost.spkiSha256);
        assert.ok(endpoints.candidates.length >= 1);
        const target = endpoints.candidates[0]!;

        // 3. Make-Before-Break upgrade to Direct TLS WSS with SPKI pinning check.
        const relayClosed = v4Relay.closed;
        const v4Direct = connectMockWorker({
            extraHeaders: {
                "x-devshell-endpoint-scope": "campus",
                "x-devshell-link-mode": "direct",
            },
            generation: 3,
            pinnedSpkiSha256: endpoints.spkiSha256,
            protocol: "devshell-worker-transport.v4",
            token: deviceToken,
            url: target.url,
        });
        await v4Direct.ready;
        await relayClosed;

        const snap = instance.supervision.snapshot();
        assert.equal(snap.ready, true);
        assert.equal(snap.reverse?.generation, 3);
        assert.equal(snap.reverse?.linkMode, "direct");
        assert.equal(snap.reverse?.endpointScope, "campus");
        assert.ok(snap.reverse?.directEndpoint?.includes(String(directHost.listeningPort)));
        v4Direct.close();
    } finally {
        await directHost.stop();
        ingress.stop();
        await server.stop();
        connections.stop();
        await instance.close();
    }
});

function connectMockWorker(options: {
    extraHeaders?: Record<string, string>;
    generation: number;
    pinnedSpkiSha256?: string;
    protocol: string;
    token: string;
    url: string;
}) {
    const ws = new WebSocket(options.url, [options.protocol], {
        headers: {
            authorization: `Bearer ${options.token}`,
            "x-devshell-generation": String(options.generation),
            "x-devshell-instance": "reverse-direct-test",
            ...options.extraHeaders,
        },
        rejectUnauthorized: false,
    });
    const controlMessages: unknown[] = [];
    let negotiatedProtocol = "";
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
    });
    const closed = new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
    });

    const dataListeners = new Set<(chunk: Uint8Array) => void>();
    const closeListeners = new Set<(error?: Error) => void>();
    const sessionBytes = Buffer.alloc(16, options.generation);
    let seq = 0n;
    const channel: Channel = {
        get closed() {
            return ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING;
        },
        close() {
            ws.close();
        },
        onClose(listener) {
            closeListeners.add(listener);
            return () => closeListeners.delete(listener);
        },
        onData(listener) {
            dataListeners.add(listener);
            return () => dataListeners.delete(listener);
        },
        async write(data) {
            seq += 1n;
            const header = Buffer.alloc(28);
            header.write("DSR2", 0, "ascii");
            sessionBytes.copy(header, 4);
            header.writeBigUInt64BE(seq, 20);
            ws.send(Buffer.concat([header, Buffer.from(data)]), { binary: true });
        },
    };

    const endpoint = new Endpoint({ host: "reverse-direct-test-worker" });
    const core = new Rpc(endpoint.bind("core"));
    core.handle("worker.ping", () => ({ ok: true }));
    core.handle("worker.handshake", () => ({
        capabilities: [],
        instance: asInstanceName("reverse-direct-test"),
        platform: { arch: "x64", os: "linux" },
        protocolVersion: WORKER_PROTOCOL_VERSION,
        workerSha256: "test-sha256",
        workerVersion: "1.2.0",
    }));
    const tool = new Rpc(endpoint.bind("tool"));
    tool.handle("tools.list", () => ({ tools: [] as JsonValue[] }));

    ws.on("open", () => {
        negotiatedProtocol = ws.protocol;
        if (options.pinnedSpkiSha256 !== undefined) {
            const tlsSocket = (ws as unknown as { _socket?: TLSSocket })._socket;
            const peerCert = tlsSocket?.getPeerCertificate(true);
            assert.ok(peerCert?.raw !== undefined);
            const x509 = new X509Certificate(peerCert.raw);
            const der = x509.publicKey.export({ format: "der", type: "spki" });
            const actual = createHash("sha256").update(der).digest("base64url");
            assert.equal(actual, options.pinnedSpkiSha256);
        }
        endpoint.accept(channel);
    });
    let settled = false;
    ws.on("message", (payload, isBinary) => {
        if (isBinary) {
            const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload as ArrayBuffer);
            for (const listener of dataListeners) listener(bytes);
            return;
        }
        const text = String(payload);
        if (text === "DSR2:ready") {
            settled = true;
            resolveReady();
        } else if (text.startsWith("DSR2:ctrl:")) {
            controlMessages.push(JSON.parse(text.slice("DSR2:ctrl:".length)));
        }
    });
    ws.on("error", (error) => {
        if (!settled) {
            settled = true;
            rejectReady(error);
        }
    });
    ws.on("close", () => {
        if (!settled) {
            settled = true;
            rejectReady(new Error("WebSocket closed before DSR2:ready."));
        }
        for (const listener of closeListeners) listener();
        endpoint.close();
    });

    return {
        close: () => ws.close(),
        closed,
        controlMessages,
        get negotiatedProtocol() {
            return negotiatedProtocol;
        },
        ready,
    };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("Timed out waiting for condition.");
}
