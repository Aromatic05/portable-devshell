import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";

import {
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    ServerSession,
    createPortClient,
    createServerTransport,
    routeModule,
    type Channel,
    type ControlHostDefinition,
} from "@portable-devshell/shared";

import { ControlHttpServer } from "../../src/server/http/index.ts";
import { ControlTransportServer } from "../../src/server/transport/endpoint/Server.ts";
import { resolveControlWebAssetsDirectory } from "../../src/server/web/Assets.ts";
import { ControlWebSessionService } from "../../src/server/web/auth/Session.ts";
import { ControlWebSocketListener } from "../../src/server/web/Socket.ts";
import { ControlWebRtcBridge } from "../../src/server/web/WebRtc.ts";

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
    "Whole-Web WebRTC DataChannel enforces auth/origin, completes real UDP RPC, and closes on session logout",
    { timeout: 25_000 },
    async (t) => {
        if (!(await hasWorkerBinary())) {
            t.skip(`devshell-worker binary not built at ${WORKER_BIN}`);
            return;
        }

        const http = new ControlHttpServer();
        const lease = http.acquire({ listenHost: "127.0.0.1", listenPort: 0 });
        const sessions = new ControlWebSessionService({
            auth: { mode: "token", token: "secret-web-token" },
            basePath: "/web",
            secureCookie: false,
        });
        const listener = new ControlWebSocketListener({
            assetDirectory: resolveControlWebAssetsDirectory(),
            basePath: "/web",
            http: lease,
            sessions,
            webrtc: {
                enabled: true,
                stunServers: [],
                workerExecutable: WORKER_BIN,
            },
        });
        const hosts: ControlHostDefinition[] = [
            {
                host: "@control",
                ports: [
                    routeModule("server", {
                        hello: () => ({
                            capabilities: ["request", "stream"],
                            protocolVersion: CONTROL_PROTOCOL_VERSION,
                        }),
                        status: () => ({ instanceCount: 2, ok: true }),
                    }),
                    routeModule("echo", {
                        bounce: (request) => request.payload ?? null,
                    }),
                ],
            },
        ];
        const transport = new ControlTransportServer({
            listeners: [listener],
            routes: {
                hosts: () => hosts,
                onChange: () => () => undefined,
            },
        });
        const clientBridge = new ControlWebRtcBridge({
            workerExecutable: WORKER_BIN,
        });

        try {
            await transport.start();
            await lease.start();
            const address = lease.address;
            assert.ok(address !== null && typeof address !== "string");
            const baseUrl = `http://127.0.0.1:${address.port}`;

            // 1. Unauthenticated requests must be rejected with 401.
            const unauthConfig = await fetch(`${baseUrl}/web/webrtc/config`);
            assert.equal(unauthConfig.status, 401);
            const unauthOffer = await fetch(`${baseUrl}/web/webrtc/offer`, {
                body: JSON.stringify({ sdp: "v=0" }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            });
            assert.equal(unauthOffer.status, 401);

            // 2. Establish authenticated web session cookie.
            const login = await fetch(`${baseUrl}/web/session`, {
                headers: { Authorization: "Bearer secret-web-token" },
                method: "POST",
            });
            assert.equal(login.status, 200);
            const rawCookie = login.headers.get("set-cookie");
            assert.ok(rawCookie !== null);
            const cookie = rawCookie.split(";")[0]!;

            // 3. Cross-origin requests must be rejected with 403 even with valid cookie.
            const crossOrigin = await fetch(`${baseUrl}/web/webrtc/config`, {
                headers: {
                    Cookie: cookie,
                    Origin: "https://evil.example",
                },
            });
            assert.equal(crossOrigin.status, 403);

            // 4. Same-origin authenticated config returns enabled=true.
            const cfgRes = await fetch(`${baseUrl}/web/webrtc/config`, {
                headers: { Cookie: cookie, Origin: baseUrl },
            });
            assert.equal(cfgRes.status, 200);
            const cfg = (await cfgRes.json()) as {
                enabled: boolean;
                stunServers: string[];
            };
            assert.equal(cfg.enabled, true);

            // 5. Complete real ICE/DTLS/SCTP WebRTC handshake over local UDP.
            let resolveClientChannel!: (channel: Channel) => void;
            const clientChannelPromise = new Promise<Channel>((resolve) => {
                resolveClientChannel = resolve;
            });
            const dial = await clientBridge.dial({
                onOpen: (channel) => resolveClientChannel(channel),
                stunServers: [],
            });
            const offerRes = await fetch(`${baseUrl}/web/webrtc/offer`, {
                body: JSON.stringify({ sdp: dial.sdp }),
                headers: {
                    "Content-Type": "application/json",
                    Cookie: cookie,
                    Origin: baseUrl,
                },
                method: "POST",
            });
            assert.equal(offerRes.status, 200);
            const answer = (await offerRes.json()) as {
                sdp: string;
                sessionId: string;
            };
            assert.ok(answer.sdp.includes("v=0"));
            await dial.acceptAnswer(answer.sdp);

            const webrtcChannel = await clientChannelPromise;

            // 6. Run real Endpoint + ServerSession + >64 KiB RPC over WebRTC DataChannel.
            const endpoint = new Endpoint({
                connectChannel: async () => webrtcChannel,
            });
            const serverSession = new ServerSession(
                endpoint,
                createServerTransport(endpoint, { clientKind: "web" }),
            );
            await serverSession.connect();
            assert.equal(serverSession.state.status, "online");
            assert.equal(serverSession.state.server?.instanceCount, 2);

            const echoPort = createPortClient(endpoint, "@control", "echo");
            const largeText = "W".repeat(80 * 1024);
            const echoed = await echoPort.request<{ data: string }>("bounce", {
                data: largeText,
            });
            assert.equal(echoed.data, largeText);

            // 7. Logout revokes the web session and immediately closes the WebRTC channel.
            const closed = new Promise<void>((resolve) => {
                webrtcChannel.onClose(() => resolve());
            });
            const logout = await fetch(`${baseUrl}/web/session`, {
                headers: { Cookie: cookie, Origin: baseUrl },
                method: "DELETE",
            });
            assert.equal(logout.status, 204);
            await closed;
            assert.equal(webrtcChannel.closed, true);

            serverSession.close();
        } finally {
            await clientBridge.close();
            await transport.close();
            await lease.dispose();
            await http.close();
        }
    },
);

test(
    "Control WebRTC bridge honors udpPortRange and explicit iceCandidates end-to-end",
    { timeout: 25_000 },
    async (t) => {
        if (!(await hasWorkerBinary())) {
            t.skip(`devshell-worker binary not built at ${WORKER_BIN}`);
            return;
        }
        const serverBridge = new ControlWebRtcBridge({
            workerExecutable: WORKER_BIN,
        });
        const clientBridge = new ControlWebRtcBridge({
            workerExecutable: WORKER_BIN,
        });
        try {
            // Reserve a free local UDP port range block.
            const minPort = 46_200 + Math.floor(Math.random() * 2_000);
            const maxPort = minPort + 20;

            let resolveServerChannel!: (channel: Channel) => void;
            const serverChannelPromise = new Promise<Channel>((resolve) => {
                resolveServerChannel = resolve;
            });
            let resolveClientChannel!: (channel: Channel) => void;
            const clientChannelPromise = new Promise<Channel>((resolve) => {
                resolveClientChannel = resolve;
            });

            const dial = await clientBridge.dial({
                onOpen: (ch) => resolveClientChannel(ch),
                stunServers: [],
            });
            const answer = await serverBridge.acceptOffer({
                iceCandidates: ["203.0.113.55", "198.51.100.77:46999"],
                onOpen: (ch) => resolveServerChannel(ch),
                sdp: dial.sdp,
                stunServers: [],
                udpPortRange: [minPort, maxPort],
            });

            // Verify explicit srflx candidates appear in the SDP answer.
            assert.ok(
                answer.sdp.includes("203.0.113.55"),
                "expected IP-only explicit ICE candidate in SDP answer",
            );
            assert.ok(
                answer.sdp.includes("198.51.100.77 46999"),
                "expected IP:port explicit ICE candidate in SDP answer",
            );
            // Verify all host UDP candidates bound strictly within [minPort, maxPort].
            const hostCandidates = [
                ...answer.sdp.matchAll(
                    /^a=candidate:\S+\s+\d+\s+udp\s+\d+\s+\S+\s+(\d+)\s+typ\s+host\b/gim,
                ),
            ];
            assert.ok(hostCandidates.length > 0, "expected host UDP candidates");
            for (const match of hostCandidates) {
                const port = Number(match[1]);
                assert.ok(
                    port >= minPort && port <= maxPort,
                    `host UDP port ${port} outside ${minPort}..=${maxPort}`,
                );
            }

            await dial.acceptAnswer(answer.sdp);
            const [clientCh, serverCh] = await Promise.all([
                clientChannelPromise,
                serverChannelPromise,
            ]);
            clientCh.close();
            serverCh.close();
        } finally {
            await clientBridge.close();
            await serverBridge.close();
        }
    },
);
