import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { HttpHost } from "@portable-devshell/mcp/testing";
import { TestMcpHost } from "../../../../../mcp/test/ContextRuntime.ts";
import {
    CONTROL_REMOTE_RPC_PATH,
    controlWebBasePath,
    type Channel,
    type JsonValue,
} from "@portable-devshell/shared";
import WebSocket from "ws";

import { ControlTransportServer } from "../../../../src/server/transport/endpoint/Server.ts";
import { ControlWebSessionService } from "../../../../src/server/web/auth/Session.ts";
import { ControlWebSocketAccessService } from "../../../../src/server/web/auth/Access.ts";
import { ControlWebSocketListener } from "../../../../src/server/web/Socket.ts";
import { waitUntil } from "../../../support/Async.ts";
import { NodeWebSocketChannel } from "../../../support/WebSocket.ts";
import { cleanupInOrder } from "../../../../../../test/TestCleanup.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";
import {
    createControlServerRouteHosts,
    createStubMcpWorker,
    createTestRpcClient,
    httpOrigin,
    loginSessionCookie,
    negotiatePeer,
    startWebSocketServer,
} from "./WebHarness.ts";

const WEB_TOKEN = "portable-devshell-web-token-value";
const OAUTH_CFG = { requiredScopes: ["control"], resourceName: "control" };

async function connectAndPing(
    t: TestContext,
    connect: () => Promise<Channel>,
    peer: "cli" | "tui" | "web" = "web",
) {
    const client = createTestRpcClient(connect);
    t.after(() => client.close());
    await negotiatePeer(client, peer);
    assert.deepEqual(await client.request<JsonValue>("@control", "server", "ping"), { pong: true });
    return client;
}

async function openRejected(
    url: string,
    options: { cookie?: string; origin?: string; protocol: string },
): Promise<string> {
    return await new Promise<string>((resolve) => {
        const headers: Record<string, string> = {};
        if (options.cookie !== undefined) headers.cookie = options.cookie;
        if (options.origin !== undefined) headers.origin = options.origin;
        const socket = new WebSocket(url, options.protocol, {
            headers: Object.keys(headers).length === 0 ? undefined : headers,
        });
        socket.once("unexpected-response", (_request, response) => {
            resolve(`${response.statusCode} ${response.statusMessage ?? ""}`);
            response.resume();
        });
        socket.once("error", (error) => resolve(error.message));
        socket.once("open", () => {
            socket.close();
            resolve("unexpected open");
        });
    });
}

test("web session cookie authenticates the shared control RPC over WebSocket", async (t) => {
    const closedConnections: string[] = [];
    const { origin, wsOrigin } = await startWebSocketServer(t, {
        http: { auth: { enabled: true, provider: "token", token: WEB_TOKEN } },
        onConnectionDetached: (id) => closedConnections.push(id),
    });

    assert.match(
        await openRejected(`${wsOrigin}/web/rpc`, { protocol: "devshell-control-rpc.v1" }),
        /401/iu,
    );
    const { cookie } = await loginSessionCookie(`${origin}/web/session`, {
        authorization: `Bearer ${WEB_TOKEN}`,
    });
    assert.match(
        await openRejected(`${wsOrigin}${CONTROL_REMOTE_RPC_PATH}`, {
            cookie,
            protocol: "devshell-control-rpc.v1",
        }),
        /404/iu,
    );
    assert.match(
        await openRejected(`${wsOrigin}/web/rpc`, {
            cookie,
            origin: "https://attacker.example",
            protocol: "devshell-control-rpc.v1",
        }),
        /403/iu,
    );

    const connection = await connectAndPing(t, () =>
        NodeWebSocketChannel.connect(`${wsOrigin}/web/rpc`, cookie),
    );
    const forgedNative = createTestRpcClient(() =>
        NodeWebSocketChannel.connect(`${wsOrigin}/web/rpc`, cookie),
    );
    t.after(() => forgedNative.close());
    await assert.rejects(
        negotiatePeer(forgedNative, "cli"),
        (error: unknown) => (error as { code?: string }).code === "control.clientIdentityInvalid",
    );
    forgedNative.close();
    await waitUntil(() => closedConnections.length === 1);
    closedConnections.length = 0;

    assert.equal((await fetch(`${origin}/web/session`, { headers: { cookie } })).status, 200);
    assert.equal(
        (await fetch(`${origin}/web/session`, { headers: { cookie }, method: "DELETE" })).status,
        204,
    );
    await waitUntil(() => closedConnections.length === 1);
    await assert.rejects(connection.request("@control", "server", "ping"), /closed|revoked/iu);
    assert.match(
        await openRejected(`${wsOrigin}/web/rpc`, { cookie, protocol: "devshell-control-rpc.v1" }),
        /401/iu,
    );
});

test("Web none auth stays independent when its shared MCP listener requires OAuth2", async (t) => {
    const storage = await createTestTempDirectory("web-mcp-oauth");
    const host = new TestMcpHost({
        instances: [
            {
                auth: {
                    enabled: true,
                    oauth2: { requiredScopes: ["mcp"], resourceName: "demo" },
                    provider: "oauth2",
                },
                name: "demo",
                worker: createStubMcpWorker(),
            },
        ],
        listenHost: "127.0.0.1",
        listenPort: 0,
        publicBaseUrl: "https://mcp.example.test",
        storageDir: storage,
    });
    const channels = new ControlTransportServer({
        listeners: [
            new ControlWebSocketListener({
                http: host.server as unknown as HttpHost,
                sessions: new ControlWebSessionService(),
            }),
        ],
        routes: { hosts: createControlServerRouteHosts, onChange: () => () => undefined },
    });
    await channels.start();
    await host.start();
    t.after(() =>
        cleanupInOrder(
            () => channels.close(),
            () => host.stop(),
            () => rm(storage, { force: true, recursive: true }),
        ),
    );

    const origin = httpOrigin(host.server);
    const wsOrigin = origin.replace("http", "ws");
    await assert.rejects(
        NodeWebSocketChannel.connectWithToken(
            `${wsOrigin}${CONTROL_REMOTE_RPC_PATH}`,
            "anonymous-native-is-not-enabled",
        ),
        /failed|rejected|Unauthorized|Unexpected server response/iu,
    );
    assert.equal((await fetch(`${origin}/demo/mcp`, { method: "POST" })).status, 401);
    const { cookie } = await loginSessionCookie(`${origin}/web/session`);
    await connectAndPing(t, () => NodeWebSocketChannel.connect(`${wsOrigin}/web/rpc`, cookie));
});

test("web token auth exchanges the configured web bearer token for a session cookie", async (t) => {
    const webToken = "a".repeat(48);
    const { origin, wsOrigin } = await startWebSocketServer(t, {
        sessions: new ControlWebSessionService({ auth: { mode: "token", token: webToken } }),
    });

    assert.equal((await fetch(`${origin}/web/session`, { method: "POST" })).status, 401);
    assert.equal(
        (
            await fetch(`${origin}/web/session`, {
                headers: { authorization: "Bearer wrong-token" },
                method: "POST",
            })
        ).status,
        401,
    );

    const { cookie, setCookie } = await loginSessionCookie(`${origin}/web/session`, {
        authorization: `Bearer ${webToken}`,
    });
    assert.match(setCookie, /HttpOnly/iu);
    assert.equal((await fetch(`${origin}/web/session`, { headers: { cookie } })).status, 200);
    await connectAndPing(t, () => NodeWebSocketChannel.connect(`${wsOrigin}/web/rpc`, cookie));
});

test("web token auth never accepts an MCP namespace bearer token", async (t) => {
    const mcpToken = "m".repeat(48);
    const webToken = "w".repeat(48);
    const { origin } = await startWebSocketServer(t, {
        http: { auth: { enabled: true, provider: "token", token: mcpToken } },
        sessions: new ControlWebSessionService({ auth: { mode: "token", token: webToken } }),
    });

    assert.equal(
        (
            await fetch(`${origin}/web/session`, {
                headers: { authorization: `Bearer ${mcpToken}` },
                method: "POST",
            })
        ).status,
        401,
    );
    assert.equal(
        (
            await fetch(`${origin}/web/session`, {
                headers: { authorization: `Bearer ${webToken}` },
                method: "POST",
            })
        ).status,
        200,
    );
});

test("web routes and cookies follow the public base URL path prefix", async (t) => {
    const basePath = controlWebBasePath("https://controller.example/devshell");
    const assetDirectory = await createTestTempDirectory("web-prefix");
    await writeFile(
        join(assetDirectory, "index.html"),
        '<script src="./assets/app.js"></script>',
        "utf8",
    );
    t.after(() => rm(assetDirectory, { force: true, recursive: true }));
    const { origin, wsOrigin } = await startWebSocketServer(t, {
        assetDirectory,
        basePath,
        http: { publicBaseUrl: "https://controller.example/devshell" },
        sessions: new ControlWebSessionService({ basePath }),
    });

    const index = await fetch(`${origin}${basePath}/`);
    assert.deepEqual(
        [index.status, await index.text()],
        [200, '<script src="./assets/app.js"></script>'],
    );
    assert.equal((await fetch(`${origin}/web/session`, { method: "POST" })).status, 404);
    const { cookie, setCookie } = await loginSessionCookie(`${origin}${basePath}/session`);
    assert.match(setCookie, /Path=\/devshell\/web(?:;|$)/u);
    assert.match(
        await openRejected(`${wsOrigin}/web/rpc`, { cookie, protocol: "devshell-control-rpc.v1" }),
        /404/iu,
    );
    await connectAndPing(t, () =>
        NodeWebSocketChannel.connect(`${wsOrigin}${basePath}/rpc`, cookie),
    );
});

test("web session expiry closes its active channel", async (t) => {
    const { origin, wsOrigin } = await startWebSocketServer(t, {
        sessions: new ControlWebSessionService({ sessionTtlMs: 30 }),
    });
    const { cookie } = await loginSessionCookie(`${origin}/web/session`);
    const channel = await NodeWebSocketChannel.connect(`${wsOrigin}/web/rpc`, cookie);
    t.after(() => channel.close());

    await waitUntil(() => channel.closed);
    const expired = await fetch(`${origin}/web/session`, { headers: { cookie } });
    assert.equal(expired.status, 200);
    assert.deepEqual(await expired.json(), { auth: "none", authenticated: false });
});

test("web RPC requires the canonical subprotocol", async (t) => {
    const { origin, wsOrigin } = await startWebSocketServer(t);
    const { cookie } = await loginSessionCookie(`${origin}/web/session`);
    assert.match(
        await openRejected(`${wsOrigin}/web/rpc`, { cookie, origin, protocol: "wrong-protocol" }),
        /426|400/iu,
    );
});

test("web session capacity evicts the oldest browser session and closes its channel", async (t) => {
    let next = 0;
    const { origin, wsOrigin } = await startWebSocketServer(t, {
        sessions: new ControlWebSessionService({
            maxSessions: 1,
            tokenFactory: () => `session-${++next}`,
        }),
    });
    const { cookie: firstCookie } = await loginSessionCookie(`${origin}/web/session`);
    const firstChannel = await NodeWebSocketChannel.connect(`${wsOrigin}/web/rpc`, firstCookie);
    t.after(() => firstChannel.close());

    const { cookie: secondCookie } = await loginSessionCookie(`${origin}/web/session`);
    await waitUntil(() => firstChannel.closed);

    const evicted = await fetch(`${origin}/web/session`, { headers: { cookie: firstCookie } });
    assert.equal(evicted.status, 200);
    assert.deepEqual(await evicted.json(), { auth: "none", authenticated: false });
    assert.equal(
        (await fetch(`${origin}/web/session`, { headers: { cookie: secondCookie } })).status,
        200,
    );
});

test("native TUI and CLI bearer clients use the shared remote Control WebSocket route", async (t) => {
    const remoteToken = "r".repeat(48);
    const { wsOrigin } = await startWebSocketServer(t, {
        access: (sessions) => new ControlWebSocketAccessService({ sessions }),
        sessions: new ControlWebSessionService({ auth: { mode: "token", token: remoteToken } }),
    });

    const url = `${wsOrigin}${CONTROL_REMOTE_RPC_PATH}`;
    await assert.rejects(
        NodeWebSocketChannel.connectWithToken(url, "wrong-token"),
        /failed|rejected|Unauthorized|Unexpected server response/iu,
    );
    await assert.rejects(
        NodeWebSocketChannel.connectWithToken(`${wsOrigin}/web/rpc`, remoteToken),
        /failed|rejected|Unauthorized|Unexpected server response/iu,
    );

    for (const peer of ["tui", "cli"] as const) {
        await connectAndPing(
            t,
            () => NodeWebSocketChannel.connectWithToken(url, remoteToken),
            peer,
        );
    }
    const forgedWeb = createTestRpcClient(() =>
        NodeWebSocketChannel.connectWithToken(url, remoteToken),
    );
    t.after(() => forgedWeb.close());
    await assert.rejects(
        negotiatePeer(forgedWeb, "web"),
        (error: unknown) => (error as { code?: string }).code === "control.clientIdentityInvalid",
    );
});

test("native OAuth bearer expiry closes an active Control WebSocket", async (t) => {
    const { wsOrigin } = await startWebSocketServer(t, {
        access: (sessions) =>
            new ControlWebSocketAccessService({
                sessions,
                verifyBearer: async () => ({
                    clientId: "expiry-client",
                    expiresAt: Date.now() / 1_000 + 0.05,
                    grantId: "expiry-grant",
                    scopes: ["control"],
                }),
            }),
        sessions: new ControlWebSessionService({ auth: { mode: "oauth2", oauth2: OAUTH_CFG } }),
    });

    const channel = await NodeWebSocketChannel.connectWithToken(
        `${wsOrigin}${CONTROL_REMOTE_RPC_PATH}`,
        "expiring-oauth-token",
    );
    t.after(() => channel.close());
    await waitUntil(() => channel.closed);
});

test("native OAuth grant revocation closes its active Control WebSocket", async (t) => {
    let revoke: ((input: { grantId: string }) => void) | undefined;
    const { wsOrigin } = await startWebSocketServer(t, {
        access: (sessions) =>
            new ControlWebSocketAccessService({
                onBearerRevoked: (listener) => {
                    revoke = listener;
                    return () => {
                        revoke = undefined;
                    };
                },
                sessions,
                verifyBearer: async () => ({
                    clientId: "revocation-client",
                    expiresAt: Date.now() / 1_000 + 60,
                    grantId: "revocation-grant",
                    scopes: ["control"],
                }),
            }),
        sessions: new ControlWebSessionService({ auth: { mode: "oauth2", oauth2: OAUTH_CFG } }),
    });

    const channel = await NodeWebSocketChannel.connectWithToken(
        `${wsOrigin}${CONTROL_REMOTE_RPC_PATH}`,
        "revocable-oauth-token",
    );
    t.after(() => channel.close());
    assert.equal(channel.closed, false);
    revoke?.({ grantId: "revocation-grant" });
    await waitUntil(() => channel.closed);
});
