import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import test, { type TestContext } from "node:test";

import { HttpHost } from "@portable-devshell/mcp/testing";
import { McpOAuthProtectedResource, type McpOAuthApprovalService } from "@portable-devshell/mcp";
import { TestMcpHost } from "../../../../../mcp/test/ContextRuntime.ts";
import { createMcpOAuthOidcAdapterFactory } from "../../../../../mcp/src/oauth/provider/Adapter.ts";
import {
    CONTROL_PROTOCOL_RANGE,
    Endpoint,
    Rpc,
    controlWebBasePath,
    type JsonValue,
} from "@portable-devshell/shared";

import { ControlTransportServer } from "../../../../src/server/transport/endpoint/Server.ts";
import { ControlWebOAuthFlow } from "../../../../src/server/web/auth/OAuth.ts";
import { ControlWebSessionService } from "../../../../src/server/web/auth/Session.ts";
import { ControlWebSocketListener } from "../../../../src/server/web/Socket.ts";
import { NodeWebSocketChannel } from "../../../support/WebSocket.ts";
import { cleanupInOrder } from "../../../../../../test/TestCleanup.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";
import { requireTcpPort, startLoopbackHttpProxy } from "../../../../../../test/TestHttpSupport.ts";
import { createControlServerRouteHosts, createStubMcpWorker } from "./WebHarness.ts";

const WEB_RESOURCE_NAME = "demo-web";
const WEB_SCOPES = ["web"];
const WEB_OAUTH_CFG = { requiredScopes: WEB_SCOPES, resourceName: WEB_RESOURCE_NAME };

const makeWebOAuthFlow = (
    protectedResource: McpOAuthProtectedResource,
    publicBaseUrl: string,
    opts: { basePath?: string; ownsProvider?: boolean } = {},
) => {
    const basePath = opts.basePath ?? "/web";
    const sessions = new ControlWebSessionService({
        auth: { mode: "oauth2", oauth2: WEB_OAUTH_CFG },
        basePath,
    });
    const flow = new ControlWebOAuthFlow({
        basePath,
        config: WEB_OAUTH_CFG,
        ownsProvider: opts.ownsProvider ?? true,
        protectedResource,
        publicBaseUrl,
        sessions,
    });
    return { flow, sessions };
};

async function startOAuthFixture(
    t: TestContext,
    prefix: string,
    opts: { installOAuth?: boolean; pathPrefix?: string; withChannels?: boolean } = {},
) {
    const storage = await createTestTempDirectory(prefix);
    const http = new HttpHost({ listenHost: "127.0.0.1", listenPort: 0 });
    await http.start();
    const origin = `http://127.0.0.1:${requireTcpPort(http.address)}`;
    const publicBaseUrl = opts.pathPrefix ? `${origin}${opts.pathPrefix}` : origin;
    const basePath = opts.pathPrefix ? controlWebBasePath(publicBaseUrl) : "/web";
    const protectedResource = new McpOAuthProtectedResource(WEB_OAUTH_CFG, origin, storage, {
        trustProxy: true,
    });
    const { flow, sessions } = makeWebOAuthFlow(protectedResource, publicBaseUrl, { basePath });
    const uninstall = flow.install(http);
    const uninstallSession = opts.withChannels ? undefined : sessions.install(http);
    const channels = opts.withChannels
        ? new ControlTransportServer({
              listeners: [new ControlWebSocketListener({ http, sessions })],
              routes: { hosts: createControlServerRouteHosts, onChange: () => () => undefined },
          })
        : undefined;
    if (opts.installOAuth !== false) http.installOAuth(protectedResource);
    await flow.warmup();
    if (channels) await channels.start();
    t.after(() =>
        cleanupInOrder(
            () => channels?.close(),
            () => uninstall(),
            () => uninstallSession?.(),
            () => http.stop(),
            () => rm(storage, { force: true, recursive: true }),
        ),
    );
    return { basePath, origin, protectedResource, publicBaseUrl };
}

test("Web OAuth registration is idempotent and released when its Flow retires", async () => {
    let registrations = 0,
        releases = 0;
    const protectedResource = {
        registerResource() {
            registrations += 1;
            return () => {
                releases += 1;
            };
        },
        registerFirstPartyWebClient: async () => "test-first-party",
    } as unknown as McpOAuthProtectedResource;
    const { flow } = makeWebOAuthFlow(protectedResource, "http://127.0.0.1", {
        ownsProvider: false,
    });

    await flow.warmup();
    await flow.warmup();
    assert.equal(registrations, 1);
    flow.close();
    flow.close();
    assert.equal(releases, 1);
    await flow.warmup();
    assert.equal(registrations, 2);
    flow.close();
    assert.equal(releases, 2);
});

test("web oauth2 completes browser PKCE and authenticates the real control WebSocket", async (t) => {
    const { protectedResource, publicBaseUrl } = await startOAuthFixture(t, "web-oauth", {
        withChannels: true,
    });
    const metadata = await fetch(`${publicBaseUrl}/.well-known/oauth-protected-resource/web`);
    assert.equal(metadata.status, 200);
    const body = (await metadata.json()) as {
        authorization_servers: string[];
        resource: string;
        resource_name: string;
    };
    assert.deepEqual(
        [body.resource, body.resource_name, body.authorization_servers],
        [`${publicBaseUrl}/web`, WEB_RESOURCE_NAME, [publicBaseUrl]],
    );
    assert.equal((await fetch(`${publicBaseUrl}/web/session`, { method: "POST" })).status, 401);

    const sessionCookie = await walkBrowserFlow(publicBaseUrl, protectedResource.approvals);
    assert.notEqual(sessionCookie, undefined);
    assert.deepEqual((await protectedResource.approvals.list()).map((a) => a.kind).sort(), [
        "authorization",
        "registration",
    ]);
    assert.match(sessionCookie!, /devshell_web_session=/u);
    assert.equal(
        (await fetch(`${publicBaseUrl}/web/session`, { headers: { cookie: sessionCookie! } }))
            .status,
        200,
    );

    const endpoint = new Endpoint({
        connectChannel: () =>
            NodeWebSocketChannel.connect(
                `${publicBaseUrl.replace("http", "ws")}/web/rpc`,
                sessionCookie!,
            ),
    });
    t.after(() => endpoint.close());
    const service = new Rpc(await endpoint.connect("@control", "server"));
    t.after(() => service.close());
    await service.request("hello", { clientKind: "web", protocolRange: CONTROL_PROTOCOL_RANGE });
    assert.deepEqual(await service.request<JsonValue>("ping"), { pong: true });
});

test("web oauth2 rejects a callback whose state cookie does not match", async (t) => {
    const { publicBaseUrl } = await startOAuthFixture(t, "web-oauth-csrf");
    const forged = await fetch(`${publicBaseUrl}/web/oauth/callback?code=abc&state=forged`, {
        redirect: "manual",
    });
    assert.equal(forged.status, 400);
    assert.match(forged.headers.get("content-type")!, /^text\/html/u);
    const html = await forged.text();
    assert.match(html, /<h1>Sign-in incomplete<\/h1>/u);
    assert.match(html, /href="\/web\/oauth\/start"/u);
    assert.doesNotMatch(html, /OAuth state|"error"|forged/u);
});

test("browser OAuth failures return safe retry HTML while API metadata stays JSON", async (t) => {
    for (const scenario of [
        "discovery",
        "state-invalid",
        "token-rejected",
        "token-missing",
        "token-invalid",
        "token-malformed",
    ] as const) {
        await t.test(scenario, async (t) => {
            const origin = "https://web.test";
            const routes = new Map<
                string,
                (request: IncomingMessage, response: ServerResponse) => void | Promise<void>
            >();
            const http = {
                registerRawRoute(
                    _method: string,
                    path: string,
                    handler: (
                        request: IncomingMessage,
                        response: ServerResponse,
                    ) => void | Promise<void>,
                ) {
                    routes.set(path, handler);
                    return () => routes.delete(path);
                },
                registerMiddleware: () => () => undefined,
            };
            const navigate = (path: string, cookie?: string): Promise<Response> =>
                new Promise((resolve) => {
                    const headers = new Headers();
                    const response = {
                        statusCode: 200,
                        headersSent: false,
                        setHeader: (name: string, value: string) => headers.set(name, value),
                        end(body?: string) {
                            resolve(
                                new Response(body ?? null, { status: this.statusCode, headers }),
                            );
                        },
                    };
                    routes.get(new URL(path, origin).pathname)!(
                        { url: path, headers: { cookie } } as IncomingMessage,
                        response as unknown as ServerResponse,
                    );
                });
            const resource = {
                issuerUrl: new URL("https://issuer.test"),
                registerResource: () => () => undefined,
                registerFirstPartyWebClient: async () => "web-client",
                protectedResourceMetadata: () => ({ resource: `${origin}/prefix/web` }),
                verifyAccessToken: async () => {
                    throw new Error("secret provider diagnostic");
                },
            } as unknown as McpOAuthProtectedResource;
            const { flow } = makeWebOAuthFlow(resource, origin, {
                basePath: "/prefix/web",
                ownsProvider: false,
            });
            const uninstall = flow.install(http);
            await flow.warmup();
            const originalFetch = globalThis.fetch;
            globalThis.fetch = async (input) => {
                const url = new URL(String(input));
                assert.equal(url.hostname, "issuer.test");
                if (url.pathname === "/.well-known/openid-configuration")
                    return scenario === "discovery"
                        ? new Response("unavailable", { status: 503 })
                        : Response.json({
                              authorization_endpoint: "https://issuer.test/authorize",
                              token_endpoint: "https://issuer.test/token",
                          });
                if (scenario === "token-rejected") return new Response("secret", { status: 401 });
                if (scenario === "token-malformed") return new Response("not-json");
                return Response.json(
                    scenario === "token-missing" ? {} : { access_token: "private-token" },
                );
            };
            t.after(() => {
                globalThis.fetch = originalFetch;
                uninstall();
                flow.close();
            });

            const metadata = await navigate("/.well-known/oauth-protected-resource/prefix/web");
            assert.match(metadata.headers.get("content-type")!, /^application\/json/u);
            assert.deepEqual(await metadata.json(), { resource: `${origin}/prefix/web` });
            const start = await navigate(
                "/prefix/web/oauth/start?returnTo=https://evil.test/%3Cscript%3E",
            );
            let failure = start;
            if (scenario !== "discovery") {
                assert.equal(start.status, 302);
                const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
                failure = await navigate(
                    `/prefix/web/oauth/callback?code=secret&state=${state}`,
                    `devshell_web_oauth_state=${scenario === "state-invalid" ? "forged" : state}`,
                );
            }
            assert.equal(
                failure.status,
                scenario === "state-invalid"
                    ? 400
                    : scenario === "discovery" || scenario === "token-malformed"
                      ? 500
                      : 401,
            );
            assert.match(failure.headers.get("content-type")!, /^text\/html; charset=utf-8$/u);
            assert.equal(failure.headers.get("cache-control"), "no-store");
            const html = await failure.text();
            assert.match(html, /<h1>Sign-in incomplete<\/h1>/u);
            assert.match(html, /href="\/prefix\/web\/oauth\/start"/u);
            assert.doesNotMatch(html, /"error"|secret|private-token|evil.test|<script/u);
        });
    }
});

test("web oauth2 persists its first-party PKCE client without public registration", async (t) => {
    const proxy = await startLoopbackHttpProxy();
    const publicBaseUrl = proxy.origin;
    const storage = await createTestTempDirectory("web-oauth-client-state");
    const adapterDir = join(storage, "adapter");
    await mkdir(adapterDir, { recursive: true });
    const installedClient = {
        client_id: "installed-beta-client",
        client_secret: "installed-beta-secret",
        grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: ["https://installed.example.test/callback"],
        response_types: ["code"],
        scope: "openid offline_access",
        token_endpoint_auth_method: "client_secret_post",
    };
    const priorGeneration = JSON.stringify({
        [installedClient.client_id]: { payload: installedClient },
    });
    await writeFile(join(adapterDir, "Client.json"), priorGeneration, { mode: 0o600 });
    const runtimes: HttpHost[] = [];
    t.after(() =>
        cleanupInOrder(
            ...runtimes.map((http) => () => http.stop()),
            () => proxy.close(),
            () => rm(storage, { force: true, recursive: true }),
        ),
    );

    const startRuntime = async () => {
        const protectedResource = new McpOAuthProtectedResource(
            WEB_OAUTH_CFG,
            publicBaseUrl,
            storage,
            { trustProxy: true },
        );
        const http = new HttpHost({ listenHost: "127.0.0.1", listenPort: 0 });
        const { flow } = makeWebOAuthFlow(protectedResource, publicBaseUrl);
        http.installOAuth(protectedResource);
        flow.install(http);
        await flow.warmup();
        await http.start();
        runtimes.push(http);
        proxy.setTarget(`http://127.0.0.1:${requireTcpPort(http.address)}`);
        return { http, protectedResource };
    };

    const first = await startRuntime();
    const firstStart = await fetch(`${publicBaseUrl}/web/oauth/start`, { redirect: "manual" });
    assert.equal(firstStart.status, 302);
    const firstClientId = new URL(firstStart.headers.get("location")!).searchParams.get(
        "client_id",
    );
    assert.match(firstClientId ?? "", /^devshell-web-[a-f0-9]{64}$/u);
    const clients = createMcpOAuthOidcAdapterFactory(adapterDir)("Client");
    assert.deepEqual((await clients.find(firstClientId!))?.redirect_uris, [
        `${publicBaseUrl}/web/oauth/callback`,
    ]);
    assert.deepEqual(await clients.find(installedClient.client_id), installedClient);
    assert.equal(await readFile(join(adapterDir, "Client.json"), "utf8"), priorGeneration);
    assert.deepEqual(await first.protectedResource.approvals.list(), []);
    await first.http.stop();

    const originalFetch = globalThis.fetch;
    const secondRuntimePosts: string[] = [];
    globalThis.fetch = async (input, init) => {
        if ((init?.method ?? "GET").toUpperCase() === "POST")
            secondRuntimePosts.push(String(input));
        return await originalFetch(input, init);
    };
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    const second = await startRuntime();
    const secondStart = await fetch(`${publicBaseUrl}/web/oauth/start`, { redirect: "manual" });
    assert.equal(secondStart.status, 302);
    assert.equal(
        new URL(secondStart.headers.get("location")!).searchParams.get("client_id"),
        firstClientId,
    );
    assert.deepEqual(secondRuntimePosts, []);
    assert.deepEqual(await second.protectedResource.approvals.list(), []);
});

test("web oauth2 shares one provider with MCP on a shared listener without route conflicts", async (t) => {
    const proxy = await startLoopbackHttpProxy();
    const publicBaseUrl = proxy.origin;
    const storage = await createTestTempDirectory("web-oauth-shared");
    const host = new TestMcpHost({
        instances: [
            {
                auth: {
                    enabled: true,
                    oauth2: { requiredScopes: ["mcp"], resourceName: "demo-mcp" },
                    provider: "oauth2",
                },
                name: "demo",
                worker: createStubMcpWorker(),
            },
        ],
        listenHost: "127.0.0.1",
        listenPort: 0,
        publicBaseUrl,
        storageDir: storage,
    });
    const protectedResource = host.oauthProtectedResource;
    assert.notEqual(protectedResource, undefined);
    const { flow, sessions } = makeWebOAuthFlow(protectedResource!, publicBaseUrl, {
        ownsProvider: false,
    });
    const uninstall = flow.install(host.server);
    const uninstallSession = sessions.install(host.server);
    await flow.warmup();
    await host.start();
    proxy.setTarget(`http://127.0.0.1:${requireTcpPort(host.server.address)}`);
    t.after(() =>
        cleanupInOrder(
            () => uninstall(),
            () => uninstallSession(),
            () => host.stop(),
            () => proxy.close(),
            () => rm(storage, { force: true, recursive: true }),
        ),
    );

    const webMeta = (await (
        await fetch(`${publicBaseUrl}/.well-known/oauth-protected-resource/web`)
    ).json()) as { resource: string };
    assert.equal(webMeta.resource, `${publicBaseUrl}/web`);
    const mcpMeta = (await (
        await fetch(`${publicBaseUrl}/.well-known/oauth-protected-resource/demo/mcp`)
    ).json()) as { resource: string };
    assert.equal(mcpMeta.resource, `${publicBaseUrl}/demo/mcp`);

    const sessionCookie = await walkBrowserFlow(publicBaseUrl, protectedResource!.approvals);
    assert.notEqual(sessionCookie, undefined);
    assert.equal(
        (await fetch(`${publicBaseUrl}/web/session`, { headers: { cookie: sessionCookie! } }))
            .status,
        200,
    );
    assert.equal((await fetch(`${publicBaseUrl}/demo/mcp`, { method: "POST" })).status, 401);
});

test("web oauth2 preserves a public URL path prefix across discovery, PKCE, and redirect", async (t) => {
    const { basePath, origin, protectedResource } = await startOAuthFixture(t, "web-oauth-prefix", {
        installOAuth: false,
        pathPrefix: "/devshell",
    });
    const metadata = await fetch(`${origin}/.well-known/oauth-protected-resource${basePath}`);
    assert.equal(metadata.status, 200);
    const body = (await metadata.json()) as { authorization_servers: string[]; resource: string };
    assert.deepEqual(
        [body.resource, body.authorization_servers],
        [`${origin}${basePath}`, [origin]],
    );

    const returnTo = `${basePath}/agent/?session=ag-1`;
    const sessionCookie = await walkBrowserFlow(
        origin,
        protectedResource.approvals,
        basePath,
        returnTo,
    );
    assert.notEqual(sessionCookie, undefined);
    assert.equal(
        (await fetch(`${origin}${basePath}/session`, { headers: { cookie: sessionCookie! } }))
            .status,
        200,
    );
});

test("ControlWebSocketListener redirects root GET / and HEAD / to /web/ with 302", async (t) => {
    const assetDirectory = await createTestTempDirectory("web-root-redirect");
    await writeFile(join(assetDirectory, "index.html"), "<!doctype html><h1>ok</h1>", "utf8");
    const http = new HttpHost({ listenHost: "127.0.0.1", listenPort: 0 });
    await http.start();
    const origin = `http://127.0.0.1:${requireTcpPort(http.address)}`;
    const listener = new ControlWebSocketListener({
        assetDirectory,
        basePath: "/web",
        http,
        sessions: new ControlWebSessionService({ auth: { mode: "none" }, basePath: "/web" }),
    });
    await listener.start(() => {});
    t.after(() =>
        cleanupInOrder(
            () => listener.close(),
            () => http.stop(),
            () => rm(assetDirectory, { force: true, recursive: true }),
        ),
    );

    for (const [path, method, expected] of [
        ["/", "GET", "/web/"],
        ["/?foo=bar", "GET", "/web/?foo=bar"],
        ["/", "HEAD", "/web/"],
    ] as const) {
        const res = await fetch(`${origin}${path}`, { method, redirect: "manual" });
        assert.deepEqual([res.status, res.headers.get("location")], [302, expected]);
    }
});

test("McpHost honors explicit trustProxy on 0.0.0.0 and expired interactions return 400 HTML", async (t) => {
    const storage = await createTestTempDirectory("web-oauth-unified-trust-proxy");
    const publicBaseUrl = "https://dev.example.test";
    const mcpHost = new TestMcpHost({
        instances: [
            {
                auth: {
                    enabled: true,
                    oauth2: { requiredScopes: ["mcp"], resourceName: "demo-mcp" },
                    provider: "oauth2",
                },
                name: "demo",
                worker: createStubMcpWorker(),
            },
        ],
        listenHost: "0.0.0.0",
        listenPort: 0,
        publicBaseUrl,
        storageDir: storage,
        trustProxy: true,
    });
    t.after(() =>
        cleanupInOrder(
            () => mcpHost.stop(),
            () => rm(storage, { force: true, recursive: true }),
        ),
    );
    await mcpHost.start();
    const origin = `http://127.0.0.1:${requireTcpPort(mcpHost.server.address)}`;

    const discovery = await fetch(`${origin}/.well-known/openid-configuration`, {
        headers: {
            host: "dev.example.test",
            "x-forwarded-host": "dev.example.test",
            "x-forwarded-proto": "https",
        },
    });
    assert.equal(discovery.status, 200);
    const meta = (await discovery.json()) as {
        authorization_endpoint: string;
        token_endpoint: string;
    };
    assert.deepEqual(
        [meta.authorization_endpoint, meta.token_endpoint],
        [`${publicBaseUrl}/authorize`, `${publicBaseUrl}/token`],
    );

    const missing = await fetch(`${origin}/interaction/nonexistent-uid`, {
        headers: { host: "dev.example.test", "x-forwarded-proto": "https" },
    });
    assert.equal(missing.status, 400);
    assert.match(missing.headers.get("content-type") ?? "", /text\/html/u);
    assert.match(await missing.text(), /Sign-in session expired/u);
});

async function walkBrowserFlow(
    origin: string,
    approvals: McpOAuthApprovalService,
    basePath = "/web",
    returnTo?: string,
): Promise<string | undefined> {
    let cookieHeader = "";
    const startUrl = new URL(`${origin}${basePath}/oauth/start`);
    if (returnTo !== undefined) startUrl.searchParams.set("returnTo", returnTo);
    const start = await fetch(startUrl, { redirect: "manual" });
    assert.equal(start.status, 302);
    cookieHeader = mergeCookieHeader(cookieHeader, start);
    assert.match(start.headers.get("set-cookie") ?? "", /devshell_web_oauth_state=/u);

    let currentUrl = new URL(start.headers.get("location")!, origin).href;
    let method: "GET" | "POST" = "GET";
    let approvalKind: "authorization" | "registration" = "registration";

    for (let step = 0; step < 12; step += 1) {
        const response = await fetch(currentUrl, {
            body: method === "POST" ? new URLSearchParams({ submit: "1" }).toString() : undefined,
            headers: {
                ...(cookieHeader ? { cookie: cookieHeader } : {}),
                ...(method === "POST"
                    ? { "content-type": "application/x-www-form-urlencoded" }
                    : {}),
            },
            method,
            redirect: "manual",
        });
        cookieHeader = mergeCookieHeader(cookieHeader, response);

        if (response.status === 200) {
            const html = await response.text();
            if (html.includes("window.location.reload()")) {
                await approvePending(approvals, approvalKind);
                if (approvalKind === "registration") approvalKind = "authorization";
                method = "GET";
                continue;
            }
            if (!html.includes("Approved. Continuing…"))
                await approvePending(approvals, approvalKind);
            method = "POST";
            continue;
        }

        const location = response.headers.get("location");
        assert.notEqual(location, null);
        const nextUrl = new URL(location!, currentUrl);
        if (nextUrl.pathname === `${basePath}/oauth/callback`) {
            const callback = await fetch(nextUrl.href, {
                headers: { cookie: cookieHeader },
                redirect: "manual",
            });
            cookieHeader = mergeCookieHeader(cookieHeader, callback);
            const callbackBody = await callback.text();
            assert.equal(callback.status, 302, callbackBody);
            const loc = new URL(callback.headers.get("location")!, origin);
            assert.equal(`${loc.pathname}${loc.search}`, returnTo ?? `${basePath}/`);
            return extractCookie(cookieHeader, "devshell_web_session");
        }
        currentUrl = nextUrl.href;
        method = "GET";
    }
    throw new Error("web oauth2 browser flow did not complete");
}

async function approvePending(
    approvals: McpOAuthApprovalService,
    kind: "authorization" | "registration",
): Promise<void> {
    const approval = (await approvals.list()).find(
        (c) => c.kind === kind && c.status === "pending",
    );
    assert.notEqual(approval, undefined, `pending ${kind} approval was not created`);
    await approvals.decide(approval!.approvalId, "approve", "tui");
}

function extractCookie(header: string, name: string): string | undefined {
    for (const part of header.split(/;\s*/u)) {
        const [key, value] = part.split("=", 2);
        if (key === name && value !== undefined) return `${name}=${value}`;
    }
    return undefined;
}

function mergeCookieHeader(existing: string, response: Response): string {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    const nextEntries =
        typeof headers.getSetCookie === "function"
            ? headers.getSetCookie()
            : response.headers.get("set-cookie")
              ? [response.headers.get("set-cookie")!]
              : [];
    if (nextEntries.length === 0) return existing;
    const cookies = new Map<string, string>();
    for (const entry of existing.split(/;\s*/u).filter(Boolean)) {
        const [name, value] = entry.split("=", 2);
        if (name && value !== undefined) cookies.set(name, value);
    }
    for (const header of nextEntries) {
        const [name, value] = header.split(";", 1)[0]!.split("=", 2);
        if (name && value !== undefined) cookies.set(name, value);
    }
    return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}
