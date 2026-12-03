import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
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
        advertisePorts: ["10.10.20.100:17890", "[2001:db8::1]:19443", "https://10.10.20.101/ignored"],
        interfaces: {
            "br-123456": [
                { address: "172.18.0.1", cidr: "172.18.0.1/16", family: "IPv4", internal: false, mac: "00:00:00:00:00:00", netmask: "255.255.0.0" },
            ],
            docker0: [
                { address: "172.17.0.1", cidr: "172.17.0.1/16", family: "IPv4", internal: false, mac: "00:00:00:00:00:00", netmask: "255.255.0.0" },
            ],
            eth0: [
                { address: "192.168.10.20", cidr: "192.168.10.20/24", family: "IPv4", internal: false, mac: "00:00:00:00:00:00", netmask: "255.255.255.0" },
                { address: "169.254.1.2", cidr: "169.254.1.2/16", family: "IPv4", internal: false, mac: "00:00:00:00:00:00", netmask: "255.255.0.0" },
            ],
            lo: [
                { address: "127.0.0.1", cidr: "127.0.0.1/8", family: "IPv4", internal: true, mac: "00:00:00:00:00:00", netmask: "255.0.0.0" },
            ],
            tailscale0: [
                { address: "100.88.12.5", cidr: "100.88.12.5/32", family: "IPv4", internal: false, mac: "00:00:00:00:00:00", netmask: "255.255.255.255" },
            ],
            wlan0: [
                { address: "192.168.10.21", cidr: "192.168.10.21/24", family: "IPv4", internal: false, mac: "00:00:00:00:00:00", netmask: "255.255.255.0" },
                { address: "10.0.0.2", cidr: "10.0.0.2/24", family: "IPv4", internal: false, mac: "00:00:00:00:00:00", netmask: "255.255.255.0" },
                { address: "10.0.0.3", cidr: "10.0.0.3/24", family: "IPv4", internal: false, mac: "00:00:00:00:00:00", netmask: "255.255.255.0" },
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
    assert.ok(candidates.every((entry) => !entry.url.includes("172.17.") && !entry.url.includes("172.18.") && !entry.url.includes("169.254.") && !entry.url.includes("127.0.0.1")));
});

test("ReverseDirectHost serves SPKI-verified TLS /reverse/v1/probe and isolates other routes", async () => {
    const home = await mkdtemp(join(tmpdir(), "devshell-direct-host-"));
    const host = new ReverseDirectHost({
        config: {
            advertisePorts: ["127.0.0.1"],
            enabled: true,
            excludeInterfaces: [],
            includeInterfaces: [],
            listenHost: "127.0.0.1",
            listenPort: 0,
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

test("Control config parses, normalizes, and validates [reverse.direct]", () => {
    const draft = parseConfigDraft({
        reverse: {
            direct: {
                advertisePorts: ["10.10.20.100:17890", "[2001:db8::1]:18443"],
                enabled: true,
                listenHost: "0.0.0.0",
                listenPort: 18443,
            },
        },
    });
    const normalized = normalizeConfigDraft(draft);
    validateConfigSemantics(normalized);
    assert.equal(normalized.reverse?.direct.enabled, true);
    assert.equal(normalized.reverse?.direct.listenPort, 18443);
    assert.deepEqual(normalized.reverse?.direct.advertisePorts, ["10.10.20.100:17890", "[2001:db8::1]:18443"]);
});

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
