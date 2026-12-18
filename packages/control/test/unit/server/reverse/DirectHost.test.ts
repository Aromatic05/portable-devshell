import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TLSSocket } from "node:tls";

import {
    normalizeConfigDraft,
    parseConfigDraft,
    validateConfigSemantics,
} from "@portable-devshell/shared";

import { Control } from "../../../../src/Control.ts";
import { ControlFactory } from "../../../../src/Factory.ts";
import { ControlConfigStore } from "../../../../src/config/store/index.ts";
import { ControlHttpServer } from "../../../../src/server/http/index.ts";
import { collectDirectCandidates } from "../../../../src/server/reverse/Candidates.ts";
import {
    computeSpkiSha256FromPem,
    loadOrCreateReverseDirectCertificate,
} from "../../../../src/server/reverse/Certificate.ts";
import { ReverseDirectHost } from "../../../../src/server/reverse/DirectHost.ts";

test("Certificate generates, persists, and reloads ECDSA P-256 cert with stable SPKI SHA-256", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-direct-cert-"));
    try {
        const first = await loadOrCreateReverseDirectCertificate(home);
        assert.ok(first.certPem.includes("BEGIN CERTIFICATE"));
        assert.ok(first.keyPem.includes("BEGIN PRIVATE KEY"));
        assert.equal(first.spkiSha256, computeSpkiSha256FromPem(first.certPem));

        const keyStats = await stat(join(home, ".devshell", "control", "reverse-direct-key.pem"));
        if (process.platform !== "win32") {
            assert.equal(keyStats.mode & 0o777, 0o600);
        }

        const second = await loadOrCreateReverseDirectCertificate(home);
        assert.equal(second.spkiSha256, first.spkiSha256);
        assert.equal(second.certPem, first.certPem);
    } finally {
        await rm(home, { force: true, recursive: true });
    }
});

test("Candidates filters virtual interfaces, prioritizes advertisePorts (IPv4/IPv6/custom port) > LAN > mesh, and caps at 6", () => {
    const candidates = collectDirectCandidates({
        advertisePorts: [
            "10.10.20.100:17890",
            "[2001:db8::1]:19443",
            "https://10.10.20.101/ignored",
        ],
        interfaces: {
            "br-123456": [
                {
                    address: "172.18.0.1",
                    cidr: "172.18.0.1/16",
                    family: "IPv4",
                    internal: false,
                    mac: "00:00:00:00:00:00",
                    netmask: "255.255.0.0",
                },
            ],
            docker0: [
                {
                    address: "172.17.0.1",
                    cidr: "172.17.0.1/16",
                    family: "IPv4",
                    internal: false,
                    mac: "00:00:00:00:00:00",
                    netmask: "255.255.0.0",
                },
            ],
            eth0: [
                {
                    address: "192.168.10.20",
                    cidr: "192.168.10.20/24",
                    family: "IPv4",
                    internal: false,
                    mac: "00:00:00:00:00:00",
                    netmask: "255.255.255.0",
                },
                {
                    address: "169.254.1.2",
                    cidr: "169.254.1.2/16",
                    family: "IPv4",
                    internal: false,
                    mac: "00:00:00:00:00:00",
                    netmask: "255.255.0.0",
                },
            ],
            lo: [
                {
                    address: "127.0.0.1",
                    cidr: "127.0.0.1/8",
                    family: "IPv4",
                    internal: true,
                    mac: "00:00:00:00:00:00",
                    netmask: "255.0.0.0",
                },
            ],
            tailscale0: [
                {
                    address: "100.88.12.5",
                    cidr: "100.88.12.5/32",
                    family: "IPv4",
                    internal: false,
                    mac: "00:00:00:00:00:00",
                    netmask: "255.255.255.255",
                },
            ],
            wlan0: [
                {
                    address: "192.168.10.21",
                    cidr: "192.168.10.21/24",
                    family: "IPv4",
                    internal: false,
                    mac: "00:00:00:00:00:00",
                    netmask: "255.255.255.0",
                },
                {
                    address: "10.0.0.2",
                    cidr: "10.0.0.2/24",
                    family: "IPv4",
                    internal: false,
                    mac: "00:00:00:00:00:00",
                    netmask: "255.255.255.0",
                },
                {
                    address: "10.0.0.3",
                    cidr: "10.0.0.3/24",
                    family: "IPv4",
                    internal: false,
                    mac: "00:00:00:00:00:00",
                    netmask: "255.255.255.0",
                },
            ],
        },
        listenPort: 18443,
    });

    assert.equal(candidates.length, 6);
    assert.equal(candidates[0]?.url, "wss://10.10.20.100:17890/reverse/v1/connect");
    assert.equal(candidates[0]?.scope, "campus");
    assert.equal(candidates[0]?.priority, 120);
    assert.equal(candidates[1]?.url, "wss://[2001:db8::1]:19443/reverse/v1/connect");
    assert.equal(candidates[2]?.url, "wss://10.10.20.101:18443/reverse/v1/connect");
    assert.ok(
        candidates.every(
            (entry) =>
                !entry.url.includes("172.17.") &&
                !entry.url.includes("172.18.") &&
                !entry.url.includes("169.254.") &&
                !entry.url.includes("127.0.0.1"),
        ),
    );
});

test("ReverseDirectHost serves SPKI-verified TLS /reverse/v1/probe and isolates other routes", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-direct-host-"));
    const host = new ReverseDirectHost({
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
        onUpgrade: (_req, socket) => {
            socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        },
    });
    try {
        await host.start();
        const port = host.listeningPort;
        assert.ok(port !== undefined && port > 0);
        const endpoints = host.createEndpointsMessage();
        assert.ok(endpoints !== undefined);
        assert.equal(endpoints.type, "endpoints");
        assert.equal(endpoints.spkiSha256, host.spkiSha256);

        const unauthStatus = await httpsGetStatus(port, "/reverse/v1/probe", {});
        assert.equal(unauthStatus.status, 403);

        const okResult = await httpsGetStatus(port, "/reverse/v1/probe", {
            "x-devshell-probe-token": endpoints.probeToken,
        });
        assert.equal(okResult.status, 204);
        assert.equal(okResult.peerSpkiSha256, endpoints.spkiSha256);

        const notFound = await httpsGetStatus(port, "/reverse/v1/enroll", {});
        assert.equal(notFound.status, 404);
    } finally {
        await host.stop();
        await rm(home, { force: true, recursive: true });
    }
});

test("Control config preserves legacy defaults and enforces unified [network] constraints", () => {
    // 1. Legacy config (no [network] section) keeps split web/mcp ports and auth = none.
    const legacy = normalizeConfigDraft(
        parseConfigDraft({
            mcp: { enabled: true, listenHost: "0.0.0.0", listenPort: 17890 },
            web: { auth: "none", enabled: true, listenHost: "0.0.0.0", listenPort: 17891 },
        }),
    );
    validateConfigSemantics(legacy);
    assert.equal(legacy.network, undefined);

    // 2. Unified config inherits listenHost/listenPort/publicBaseUrl and parses advertisePorts + stunServers.
    const draft = parseConfigDraft({
        mcp: { enabled: true },
        network: {
            advertisePorts: ["10.10.20.100:17890", "[2001:db8::1]:17890"],
            direct: true,
            listenHost: "0.0.0.0",
            listenPort: 17890,
            mode: "unified",
            publicBaseUrl: "https://devshell.example.com",
            stunServers: ["stun:stun.cloudflare.com:3478"],
        },
        web: {
            auth: "oauth2",
            enabled: true,
            oauth2: { requiredScopes: [], resourceName: "devshell" },
        },
    });
    const normalized = normalizeConfigDraft(draft);
    validateConfigSemantics(normalized);
    assert.equal(normalized.network?.mode, "unified");
    assert.equal(normalized.network?.direct, true);
    assert.equal(normalized.mcp.listenHost, "0.0.0.0");
    assert.equal(normalized.mcp.listenPort, 17890);
    assert.equal(normalized.web.listenHost, "0.0.0.0");
    assert.equal(normalized.web.listenPort, 17890);
    assert.equal(normalized.web.publicBaseUrl, "https://devshell.example.com");
    assert.deepEqual(normalized.network?.advertisePorts, [
        "10.10.20.100:17890",
        "[2001:db8::1]:17890",
    ]);

    // 3. Unified mode rejects split web port.
    const splitWeb = normalizeConfigDraft(
        parseConfigDraft({
            mcp: { enabled: true },
            network: { direct: true, listenHost: "0.0.0.0", listenPort: 17890, mode: "unified" },
            web: {
                auth: "oauth2",
                enabled: true,
                listenPort: 17891,
                oauth2: { requiredScopes: [], resourceName: "devshell" },
            },
        }),
    );
    assert.throws(() => validateConfigSemantics(splitWeb), /same|share/iu);

    // 4. Unified mode rejects web.auth = "none".
    const unauthWeb = normalizeConfigDraft(
        parseConfigDraft({
            mcp: { enabled: true },
            network: { direct: true, listenHost: "0.0.0.0", listenPort: 17890, mode: "unified" },
            web: { auth: "none", enabled: true },
        }),
    );
    assert.throws(() => validateConfigSemantics(unauthWeb), /web\.auth/iu);

    // 5. Legacy mode rejects direct listener port colliding with mcp.listenPort.
    const legacyConflict = normalizeConfigDraft(
        parseConfigDraft({
            mcp: { enabled: true, listenHost: "0.0.0.0", listenPort: 17890 },
            network: { direct: true, listenHost: "0.0.0.0", listenPort: 17890, mode: "legacy" },
        }),
    );
    assert.throws(
        () => validateConfigSemantics(legacyConflict),
        /conflicts with mcp\.listenPort/iu,
    );
});

test("Candidates respects specific listenHost instead of advertising unrelated NICs", () => {
    const candidates = collectDirectCandidates({
        interfaces: {
            eth0: [
                {
                    address: "192.168.10.20",
                    cidr: "192.168.10.20/24",
                    family: "IPv4",
                    internal: false,
                    mac: "00:00:00:00:00:00",
                    netmask: "255.255.255.0",
                },
            ],
            wlan0: [
                {
                    address: "10.0.0.5",
                    cidr: "10.0.0.5/24",
                    family: "IPv4",
                    internal: false,
                    mac: "00:00:00:00:00:00",
                    netmask: "255.255.255.0",
                },
            ],
        },
        listenHost: "192.168.10.20",
        listenPort: 18443,
    });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.url, "wss://192.168.10.20:18443/reverse/v1/connect");
});

test("Control.start() activates single-port TLS-peek mux before MCP starts in unified mode", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-control-unified-"));
    const port = await new Promise<number>((resolvePort, rejectPort) => {
        const probe = http.createServer();
        probe.once("error", rejectPort);
        probe.listen(0, "127.0.0.1", () => {
            const addr = probe.address();
            const chosen = typeof addr === "object" && addr !== null ? addr.port : 0;
            probe.close(() => resolvePort(chosen));
        });
    });
    const config = normalizeConfigDraft(
        parseConfigDraft({
            mcp: { enabled: true },
            network: {
                advertisePorts: [`127.0.0.1:${port}`],
                direct: true,
                listenHost: "127.0.0.1",
                listenPort: port,
                mode: "unified",
                publicBaseUrl: `http://127.0.0.1:${port}`,
            },
            web: { enabled: false },
        }),
    );
    const store = new ControlConfigStore();
    await store.write(config, home);
    const control = new Control({
        configStore: store,
        factory: new ControlFactory({ builtinExtensionSources: [] }),
        homeDirectory: home,
        xdgRuntimeDir: home,
    });
    t.after(async () => {
        await control.stop();
        await rm(home, { force: true, recursive: true });
    });

    await control.start();

    // Loopback plaintext HTTP works on the unified port (Reverse enroll returns 400 on empty body).
    const enrollRes = await fetch(`http://127.0.0.1:${port}/reverse/v1/enroll`, {
        body: "{}",
        headers: { "content-type": "application/json" },
        method: "POST",
    });
    assert.equal(enrollRes.status, 400);

    // TLS ClientHello (0x16) on the EXACT SAME port is routed to ReverseDirectHost!
    // Unauthenticated /reverse/v1/probe returns 403 over valid pinned TLS (not plain HTTP parse error).
    const tlsRes = await httpsGetStatus(port, "/reverse/v1/probe", {});
    assert.equal(tlsRes.status, 403);
    assert.ok(tlsRes.peerSpkiSha256 !== undefined && tlsRes.peerSpkiSha256.length > 0);
});

test("Unified single-port TLS-peek mux serves loopback HTTP, blocks non-loopback plaintext with 403, and routes TLS to DirectHost", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-unified-mux-"));
    const httpServer = new ControlHttpServer();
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
        homeDirectory: home,
        onUpgrade: (_req, socket) => {
            socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        },
    });
    let treatAsLoopback = true;
    try {
        await directHost.prepareShared(0);
        httpServer.setTlsMux(
            { listenHost: "127.0.0.1", listenPort: 0 },
            {
                handleTlsSocket: (socket) => directHost.handleTlsSocket(socket),
                isLoopback: () => treatAsLoopback,
                loopbackOnlyPlaintext: true,
            },
        );
        const lease = httpServer.acquire({ listenHost: "127.0.0.1", listenPort: 0 });
        lease.registerRawRoute("get", "/health", (_req, res) => {
            res.statusCode = 200;
            res.end("ok");
        });
        await lease.start();
        const bound = lease.address;
        assert.ok(bound !== null && typeof bound === "object");
        directHost.setSharedPort(bound.port);
        const endpoints = directHost.createEndpointsMessage();
        assert.ok(endpoints !== undefined);

        // Loopback plaintext HTTP works (for local cloudflared tunnel).
        const loopbackStatus = await httpGetStatus(bound.port, "/health");
        assert.equal(loopbackStatus, 200);

        // Same port TLS 0x16 routes to ReverseDirectHost with pinned SPKI.
        const tlsRes = await httpsGetStatus(bound.port, "/reverse/v1/probe", {
            "x-devshell-probe-token": endpoints.probeToken,
        });
        assert.equal(tlsRes.status, 204);
        assert.equal(tlsRes.peerSpkiSha256, endpoints.spkiSha256);

        // Non-loopback plaintext HTTP is rejected with 403, while TLS still succeeds.
        treatAsLoopback = false;
        const externalPlainStatus = await httpGetStatus(bound.port, "/health");
        assert.equal(externalPlainStatus, 403);

        const externalTlsRes = await httpsGetStatus(bound.port, "/reverse/v1/probe", {
            "x-devshell-probe-token": endpoints.probeToken,
        });
        assert.equal(externalTlsRes.status, 204);
    } finally {
        await directHost.stop();
        await httpServer.close();
        await rm(home, { force: true, recursive: true });
    }
});

function httpGetStatus(port: number, path: string): Promise<number> {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { agent: false, host: "127.0.0.1", method: "GET", path, port },
            (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode ?? 0));
            },
        );
        req.on("error", reject);
        req.end();
    });
}

function httpsGetStatus(
    port: number,
    path: string,
    headers: Record<string, string>,
): Promise<{ peerSpkiSha256?: string; status: number }> {
    return new Promise((resolve, reject) => {
        const req = https.request(
            {
                headers,
                host: "127.0.0.1",
                method: "GET",
                path,
                port,
                rejectUnauthorized: false,
            },
            (res) => {
                const tlsSocket = res.socket as TLSSocket;
                let peerSpkiSha256: string | undefined;
                const peerCert = tlsSocket.getPeerCertificate(true);
                if (peerCert.raw !== undefined) {
                    const x509 = new X509Certificate(peerCert.raw);
                    const der = x509.publicKey.export({ format: "der", type: "spki" });
                    peerSpkiSha256 = createHash("sha256").update(der).digest("base64url");
                }
                res.resume();
                res.on("end", () => {
                    resolve({ peerSpkiSha256, status: res.statusCode ?? 0 });
                });
            },
        );
        req.on("error", reject);
        req.end();
    });
}
