import assert from "node:assert/strict";
import {
    createServer,
    request as httpRequest,
    type IncomingMessage,
    type ServerResponse,
} from "node:http";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { HttpHost } from "@portable-devshell/mcp/testing";
import { WebSocket, WebSocketServer } from "ws";

import { ExtensionPathLayout } from "../../../../../src/extension/state/Layout.ts";
import { ControlHttpServer } from "../../../../../src/server/http/index.ts";
import { ControlWebSessionService } from "../../../../../src/server/web/auth/Session.ts";
import { hasSameOrigin } from "../../../../../src/server/web/Socket.ts";
import { ExtensionWebGateway } from "../../../../../src/server/web/extension/application/Gateway.ts";
import { createTestTempDirectory } from "../../../../../../../test/TestTempDirectory.ts";

const pickHeaders = (req: IncomingMessage) => ({
    ...(typeof req.headers.authorization === "string"
        ? { authorization: req.headers.authorization }
        : {}),
    ...(typeof req.headers.cookie === "string" ? { cookie: req.headers.cookie } : {}),
    path: req.url,
    ...(typeof req.headers["x-forwarded-prefix"] === "string"
        ? { prefix: req.headers["x-forwarded-prefix"] }
        : {}),
});

const sessionCookie = (setCookie: string | null): string => {
    assert.ok(setCookie !== null);
    return setCookie.split(";", 1)[0]!;
};

async function startUpstream(
    t: TestContext,
    onHttp?: (req: IncomingMessage, res: ServerResponse) => void,
    onWs?: (socket: WebSocket, req: IncomingMessage) => void,
) {
    const server = createServer(onHttp);
    const wss = onWs ? new WebSocketServer({ server }) : undefined;
    if (wss && onWs) wss.on("connection", onWs);
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    assert.ok(typeof addr === "object" && addr !== null);
    t.after(async () => {
        wss?.close();
        await new Promise<void>((resolve, reject) =>
            server.close((err) => (err ? reject(err) : resolve())),
        );
    });
    return { port: addr.port, server, url: new URL(`http://127.0.0.1:${addr.port}/`), wss };
}

function makeEndpointExtensions(id: string, resolveUrl: () => URL) {
    let leases = 0,
        releases = 0;
    const extensions = {
        acquireRegistration(pointId: string, reqId: string) {
            assert.equal(pointId, "web.applications");
            assert.equal(reqId, id);
            leases += 1;
            let released = false;
            return {
                extensionId: id,
                lease: {
                    generation: "g1",
                    release() {
                        if (released) return;
                        released = true;
                        leases -= 1;
                        releases += 1;
                    },
                },
                registration: {
                    binding: { source: { kind: "endpoint" as const, resolve: resolveUrl } },
                    declaration: { id, title: id },
                    id,
                    pointId: "web.applications",
                },
            };
        },
        listDeclarations(pointId: string) {
            assert.equal(pointId, "web.applications");
            return [{ extensionId: id, generation: "g1", id }];
        },
    };
    return { extensions, getLeases: () => leases, getReleases: () => releases };
}

async function startGateway(
    t: TestContext,
    extensions: unknown,
    opts?: {
        maxSessions?: number;
        publicBaseUrl?: string;
        sessionTtlMs?: number;
        trustProxy?: boolean;
    },
) {
    const http = new HttpHost({ listenHost: "127.0.0.1", listenPort: 0 });
    const sessions = new ControlWebSessionService({
        auth: { mode: "none" },
        basePath: "/web",
        ...(opts?.maxSessions ? { maxSessions: opts.maxSessions } : {}),
        ...(opts?.sessionTtlMs ? { sessionTtlMs: opts.sessionTtlMs } : {}),
    });
    const removeSessions = sessions.install(http);
    const removeGateway = new ExtensionWebGateway({
        basePath: "/web/extensions",
        extensions: extensions as never,
        loginPath: "/web/",
        ...(opts?.publicBaseUrl ? { publicBaseUrl: opts.publicBaseUrl } : {}),
        ...(opts?.trustProxy !== undefined ? { trustProxy: opts.trustProxy } : {}),
    }).install(http, sessions);
    await http.start();
    t.after(async () => {
        sessions.clear();
        removeGateway();
        removeSessions();
        await http.stop();
    });
    const addr = http.address;
    assert.ok(typeof addr === "object" && addr !== null);
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const createSession = async () => {
        const res = await fetch(`${baseUrl}/web/session`, { method: "POST" });
        assert.equal(res.status, 200);
        return sessionCookie(res.headers.get("set-cookie"));
    };
    return { baseUrl, createSession, port: addr.port, sessions };
}

async function openWs(url: string, headers: Record<string, string>): Promise<WebSocket> {
    const ws = new WebSocket(url, { headers });
    await new Promise<void>((resolve, reject) => {
        ws.once("error", reject);
        ws.once("open", resolve);
    });
    return ws;
}

const echoMessage = (socket: WebSocket, value: string) =>
    new Promise<string>((resolve, reject) => {
        socket.once("error", reject);
        socket.once("message", (m) => resolve(m.toString()));
        socket.send(value);
    });

async function waitFor(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("Timed out waiting for Extension Web lease release.");
}

test("Extension Web proxy authenticates one generic namespace, strips credentials, and holds the generation lease through WebSocket close", async (t) => {
    const observed: Array<Record<string, unknown>> = [];
    let resolveHangingClosed!: () => void;
    const hangingClosed = new Promise<void>((r) => {
        resolveHangingClosed = r;
    });
    let observedUpgrade: Record<string, unknown> | undefined;
    let wsCount = 0;
    let resolveAbruptClosed!: () => void;
    const abruptClosed = new Promise<void>((r) => {
        resolveAbruptClosed = r;
    });

    const upstream = await startUpstream(
        t,
        (req, res) => {
            observed.push(pickHeaders(req));
            if (req.url === "/api/hang") {
                res.statusCode = 200;
                res.setHeader("content-type", "text/plain");
                res.once("close", resolveHangingClosed);
                res.write("open\n");
                return;
            }
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.setHeader("set-cookie", "extension_secret=must-not-escape");
            res.end(JSON.stringify({ ok: true, path: req.url }));
        },
        (socket, req) => {
            if (++wsCount === 2) socket.once("close", resolveAbruptClosed);
            observedUpgrade = pickHeaders(req);
            socket.on("message", (m) => socket.send(`echo:${m.toString()}`));
        },
    );
    const { extensions, getLeases, getReleases } = makeEndpointExtensions(
        "example",
        () => upstream.url,
    );
    const gw = await startGateway(t, extensions);

    const entry = await fetch(`${gw.baseUrl}/web/extensions/example/?view=one`, {
        redirect: "manual",
    });
    assert.equal(entry.status, 302);
    const login = new URL(entry.headers.get("location")!, gw.baseUrl);
    assert.deepEqual(
        [login.pathname, login.searchParams.get("returnTo"), getLeases()],
        ["/web/", "/web/extensions/example/?view=one", 0],
    );

    assert.equal((await fetch(`${gw.baseUrl}/web/extensions/example/api/sessions`)).status, 401);
    assert.equal(getLeases(), 0);

    const cookie = await gw.createSession();
    const proxied = await fetch(`${gw.baseUrl}/web/extensions/example/api/sessions?view=full`, {
        headers: { authorization: "Bearer must-not-reach-extension", cookie },
    });
    assert.deepEqual([proxied.status, proxied.headers.get("set-cookie")], [200, null]);
    assert.deepEqual(await proxied.json(), { ok: true, path: "/api/sessions?view=full" });
    assert.deepEqual(observed.at(-1), {
        path: "/api/sessions?view=full",
        prefix: "/web/extensions/example",
    });
    assert.deepEqual([getLeases(), getReleases()], [0, 1]);

    const hanging = await openStreamingResponse(
        `${gw.baseUrl}/web/extensions/example/api/hang`,
        cookie,
    );
    assert.equal(getLeases(), 1);
    hanging.destroy();
    await hangingClosed;
    await waitFor(() => getLeases() === 0);
    assert.equal(getReleases(), 2);

    const socket = await openWs(
        `ws://127.0.0.1:${gw.port}/web/extensions/example/socket?mode=live`,
        {
            authorization: "Bearer must-not-reach-extension",
            cookie,
            origin: gw.baseUrl,
        },
    );
    assert.equal(getLeases(), 1);
    assert.equal(await echoMessage(socket, "hello"), "echo:hello");
    assert.deepEqual(observedUpgrade, {
        path: "/socket?mode=live",
        prefix: "/web/extensions/example",
    });
    const closed = new Promise<void>((r) => socket.once("close", () => r()));
    socket.close();
    await closed;
    await waitFor(() => getLeases() === 0);
    assert.equal(getReleases(), 3);

    const abrupt = await openWs(
        `ws://127.0.0.1:${gw.port}/web/extensions/example/socket?mode=abrupt`,
        { cookie, origin: gw.baseUrl },
    );
    assert.equal(getLeases(), 1);
    abrupt.terminate();
    await abruptClosed;
    await waitFor(() => getLeases() === 0);
    assert.equal(getReleases(), 4);
});

for (const revocation of [
    "DELETE",
    "expiry",
    "eviction",
    "acquire",
    "resolve",
    "upstream",
] as const) {
    test(`Extension WebSocket ${revocation} closes only the revoked session and releases its generation`, async (t) => {
        const racing =
            revocation === "acquire" || revocation === "resolve" || revocation === "upstream";
        let unblock!: () => void;
        const blocked = new Promise<void>((r) => {
            unblock = r;
        });
        let reached = false,
            firstAcq = true,
            firstUpgrade = true,
            pendingEnded = false,
            pendingClosed = false,
            leases = 0,
            releases = 0;
        const upstreamServer = createServer();
        const upstreamWss = new WebSocketServer({ noServer: true });
        upstreamServer.on("upgrade", async (req, socket, head) => {
            if (firstUpgrade && revocation === "upstream") {
                firstUpgrade = false;
                socket.on("error", () => undefined);
                socket.once("end", () => {
                    pendingEnded = true;
                });
                socket.once("close", () => {
                    pendingClosed = true;
                });
                reached = true;
                socket.resume();
                await blocked;
            }
            upstreamWss.handleUpgrade(req, socket, head, (ws) =>
                upstreamWss.emit("connection", ws, req),
            );
        });
        const received: string[] = [];
        const upstreamSockets: WebSocket[] = [];
        upstreamWss.on("connection", (ws) => {
            upstreamSockets.push(ws);
            ws.on("message", (m) => {
                received.push(m.toString());
                ws.send(`echo:${m.toString()}`);
            });
        });
        await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", r));
        const upAddr = upstreamServer.address();
        assert.ok(typeof upAddr === "object" && upAddr !== null);

        const extensions = {
            acquireRegistration: async () => {
                const first = firstAcq;
                firstAcq = false;
                if (first && revocation === "acquire") {
                    reached = true;
                    await blocked;
                }
                leases += 1;
                return {
                    lease: {
                        generation: "g1",
                        release() {
                            leases -= 1;
                            releases += 1;
                        },
                    },
                    registration: {
                        binding: {
                            source: {
                                kind: "endpoint",
                                resolve: async () => {
                                    if (first && revocation === "resolve") {
                                        reached = true;
                                        await blocked;
                                    }
                                    return new URL(`http://127.0.0.1:${upAddr.port}/`);
                                },
                            },
                        },
                    },
                };
            },
            listDeclarations: () => [{ id: "example" }],
        };
        const gw = await startGateway(t, extensions, {
            maxSessions: 2,
            sessionTtlMs: revocation === "expiry" ? 1_500 : 60_000,
        });
        const clients: WebSocket[] = [];
        let removeRevoked = () => {};
        t.after(async () => {
            removeRevoked();
            unblock();
            for (const s of [...clients, ...upstreamSockets]) s.terminate();
            upstreamWss.close();
            await new Promise<void>((r) => upstreamServer.close(() => r()));
        });

        const connect = async (cookie: string) => {
            const ws = new WebSocket(
                `${gw.baseUrl.replace("http:", "ws:")}/web/extensions/example/socket`,
                { headers: { cookie, origin: gw.baseUrl } },
            );
            clients.push(ws);
            await new Promise<void>((resolve, reject) => {
                ws.once("error", reject);
                ws.once("open", resolve);
            });
            return ws;
        };

        const cookieA = await gw.createSession();
        if (racing) {
            const admission = connect(cookieA).then(
                () => "opened",
                () => "rejected",
            );
            await waitFor(() => reached);
            const b = await connect(await gw.createSession());
            assert.equal(await echoMessage(b, "before-B"), "echo:before-B");
            assert.equal(
                (
                    await fetch(`${gw.baseUrl}/web/session`, {
                        headers: { cookie: cookieA },
                        method: "DELETE",
                    })
                ).status,
                204,
            );
            await waitFor(() => clients[0]?.readyState === WebSocket.CLOSED);
            if (revocation === "resolve" || revocation === "upstream") {
                await waitFor(() => leases === 1);
                assert.equal(releases, 1);
            }
            if (revocation === "upstream") {
                await waitFor(() => pendingEnded);
                await new Promise<void>((r) => clients[0]!.send("NEW-after-upstream", () => r()));
            }
            unblock();
            assert.equal(await admission, "rejected");
            await waitFor(() => releases === 1 && leases === 1);
            if (revocation === "upstream") {
                await waitFor(() => pendingClosed);
                assert.equal(
                    (
                        await requestUpgradeFailure(
                            `${gw.baseUrl}/web/extensions/example/socket`,
                            cookieA,
                        )
                    ).statusCode,
                    401,
                );
            }
            assert.equal(await echoMessage(b, "NEW-independent-B"), "echo:NEW-independent-B");
            assert.equal(upstreamSockets.length, 1);
            if (revocation === "upstream") {
                assert.equal(received.includes("NEW-after-upstream"), false);
            }
            b.terminate();
            await waitFor(() => releases === 2 && leases === 0);
            return;
        }

        const a = await connect(cookieA);
        assert.equal(await echoMessage(a, "before-A"), "echo:before-A");
        if (revocation === "expiry") await new Promise((r) => setTimeout(r, 900));
        const b = await connect(await gw.createSession());
        assert.equal(await echoMessage(b, "before-B"), "echo:before-B");
        assert.equal(leases, 2);
        const revoked = new Promise<void>((r) => {
            removeRevoked = gw.sessions.onRevoked((token) => {
                if (cookieA === `devshell_web_session=${token}`) r();
            });
        });
        if (revocation === "DELETE") {
            assert.equal(
                (
                    await fetch(`${gw.baseUrl}/web/session`, {
                        headers: { cookie: cookieA },
                        method: "DELETE",
                    })
                ).status,
                204,
            );
        } else if (revocation === "eviction") {
            await gw.createSession();
        }
        await revoked;
        const nonce = `NEW-after-${revocation}`;
        await new Promise<void>((r) => a.send(nonce, () => r()));
        assert.equal(await echoMessage(b, `${nonce}-B`), `echo:${nonce}-B`);
        assert.equal(received.includes(nonce), false);
        await waitFor(() => a.readyState === WebSocket.CLOSED);
        await waitFor(() => upstreamSockets[0]?.readyState === WebSocket.CLOSED && leases === 1);
        assert.deepEqual([releases, upstreamSockets[1]?.readyState], [1, WebSocket.OPEN]);
        assert.equal(
            (await requestUpgradeFailure(`${gw.baseUrl}/web/extensions/example/socket`, cookieA))
                .statusCode,
            401,
        );
        b.terminate();
        await waitFor(() => leases === 0);
        assert.equal(releases, 2);
    });
}

test("Extension Web proxy follows a mounted upstream's trailing-slash redirect once", async (t) => {
    const mountPath = "/web/extensions/agent";
    const upSrv = new ControlHttpServer();
    t.after(() => upSrv.close());
    const upstream = upSrv.acquire({ listenHost: "127.0.0.1", listenPort: 0 });
    upstream.registerRawPrefix(mountPath, (req, res) => {
        const { pathname, search } = new URL(req.url!, "http://localhost");
        if (pathname === `${mountPath}/`) {
            res.writeHead(308, { Location: `${mountPath}${search}` });
            res.end();
            return;
        }
        res.end(`${pathname}${search}`);
    });
    await upstream.start();
    const upAddr = upstream.address;
    assert.ok(upAddr && typeof upAddr !== "string");
    const upUrl = new URL(`http://127.0.0.1:${upAddr.port}${mountPath}/`);

    const gw = await startGateway(t, makeEndpointExtensions("agent", () => upUrl).extensions);
    const cookie = await gw.createSession();
    const opts = { headers: { cookie }, redirect: "manual" } as const;

    const redirect = await fetch(`${gw.baseUrl}${mountPath}/?view=one`, opts);
    assert.deepEqual(
        [redirect.status, redirect.headers.get("location")],
        [308, `${mountPath}?view=one`],
    );
    const canonical = await fetch(`${gw.baseUrl}${mountPath}?view=one`, opts);
    assert.deepEqual([canonical.status, await canonical.text()], [200, `${mountPath}?view=one`]);
});

test("Extension static Web contribution serves only files contained by the immutable generation", async (t) => {
    const root = await createTestTempDirectory("extension-web-static");
    t.after(() => rm(root, { force: true, recursive: true }));
    const paths = new ExtensionPathLayout({
        dataHome: join(root, "data"),
        homeDirectory: join(root, "home"),
        runtimeRoot: join(root, "runtime"),
    });
    const codeDir = paths.generationDirectory("example", "g1");
    await mkdir(join(codeDir, "web/assets"), { recursive: true });
    await writeFile(join(codeDir, "web/index.html"), "<main>extension</main>\n", "utf8");
    await writeFile(join(codeDir, "web/assets/app.js"), "console.log('extension');\n", "utf8");
    await writeFile(join(codeDir, "outside.txt"), "not web\n", "utf8");

    let leases = 0;
    const gw = await startGateway(t, {
        acquireRegistration() {
            leases += 1;
            let released = false;
            return {
                extensionId: "example",
                lease: {
                    generation: "g1",
                    release() {
                        if (!released) {
                            released = true;
                            leases -= 1;
                        }
                    },
                },
                registration: {
                    binding: { source: { directory: "web", kind: "files" as const } },
                    declaration: { id: "example", title: "Example" },
                    id: "example",
                    pointId: "web.applications",
                },
            };
        },
        generationDirectory: (id: string, g: string) => paths.generationDirectory(id, g),
        listDeclarations: () => [{ extensionId: "example", generation: "g1", id: "example" }],
    });
    const cookie = await gw.createSession();

    const index = await fetch(`${gw.baseUrl}/web/extensions/example/`, { headers: { cookie } });
    assert.deepEqual(
        [index.status, await index.text(), index.headers.get("cache-control")],
        [200, "<main>extension</main>\n", "no-cache"],
    );
    assert.match(index.headers.get("content-security-policy") ?? "", /default-src 'self'/u);

    const asset = await fetch(`${gw.baseUrl}/web/extensions/example/assets/app.js`, {
        headers: { cookie },
    });
    assert.deepEqual(
        [asset.status, asset.headers.get("cache-control")],
        [200, "public, max-age=31536000, immutable"],
    );

    const escape = await fetch(`${gw.baseUrl}/web/extensions/example/%2e%2e/outside.txt`, {
        headers: { cookie },
    });
    assert.deepEqual([escape.status, leases], [404, 0]);
});

test("Extension Web gateway owns 404/502/503 semantics without leaking host or upstream failures", async (t) => {
    const warnings = t.mock.method(console, "warn", () => undefined);
    const unavailableUpstream = await unusedLoopbackUrl();
    let leases = 0,
        releases = 0;
    const published = ["activation-fails", "source-fails", "upstream-fails"] as const;
    const gw = await startGateway(t, {
        acquireRegistration(_pt: string, id: string) {
            if (id === "activation-fails")
                throw new Error("ACTIVATION_SECRET /private/generation/path");
            leases += 1;
            let released = false;
            return {
                extensionId: id,
                lease: {
                    generation: "g1",
                    release() {
                        if (!released) {
                            released = true;
                            leases -= 1;
                            releases += 1;
                        }
                    },
                },
                registration: {
                    binding: {
                        source: {
                            kind: "endpoint" as const,
                            resolve:
                                id === "source-fails"
                                    ? () => {
                                          throw new Error(
                                              "SOURCE_SECRET http://devshell:URL_CRED_SECRET@127.0.0.1:9999/?token=QUERY_TOKEN_SECRET /private/provider/socket",
                                          );
                                      }
                                    : () => unavailableUpstream,
                        },
                    },
                    declaration: { id, title: id },
                    id,
                    pointId: "web.applications",
                },
            };
        },
        listDeclarations: () => published.map((id) => ({ extensionId: id, generation: "g1", id })),
    });
    const cookie = await gw.createSession();

    for (const [id, status, error, forbid] of [
        ["missing", 404, "Extension WebUI not found", undefined],
        [
            "activation-fails",
            503,
            "Extension WebUI unavailable",
            /ACTIVATION_SECRET|private\/generation/u,
        ],
        ["source-fails", 503, "Extension WebUI unavailable", /SOURCE_SECRET|private\/provider/u],
        [
            "upstream-fails",
            502,
            "Extension WebUI upstream failed",
            /ECONNREFUSED|127\.0\.0\.1:\d+/u,
        ],
    ] as const) {
        const res = await fetch(`${gw.baseUrl}/web/extensions/${id}/api`, { headers: { cookie } });
        const body = await res.text();
        assert.deepEqual([res.status, body], [status, JSON.stringify({ error })]);
        if (forbid) assert.doesNotMatch(body, forbid);
    }
    for (const [id, status, body, forbid] of [
        [
            "source-fails",
            503,
            "Extension WebSocket unavailable\n",
            /SOURCE_SECRET|private\/provider/u,
        ],
        [
            "upstream-fails",
            502,
            "Extension WebSocket upstream failed\n",
            /ECONNREFUSED|127\.0\.0\.1:\d+/u,
        ],
    ] as const) {
        const up = await requestUpgradeFailure(`${gw.baseUrl}/web/extensions/${id}/socket`, cookie);
        assert.deepEqual([up.statusCode, up.body], [status, body]);
        assert.doesNotMatch(up.body, forbid);
    }
    assert.deepEqual([leases, releases], [0, 4]);
    assert.ok(
        warnings.mock.calls.some((call) =>
            JSON.stringify(call.arguments).includes("ACTIVATION_SECRET"),
        ),
    );
    const sourceLog = warnings.mock.calls
        .map((call) => JSON.stringify(call.arguments))
        .find((entry) => entry.includes("SOURCE_SECRET"));
    assert.ok(sourceLog !== undefined);
    assert.match(sourceLog, /http:\/\/\*\*\*@127\.0\.0\.1:9999\/\?token=\*\*\*/u);
    assert.equal(sourceLog.includes("URL_CRED_SECRET"), false);
    assert.equal(sourceLog.includes("QUERY_TOKEN_SECRET"), false);
});

test("Extension Web gateway enforces same-origin verification on HTTP and WebSocket proxy", async (t) => {
    let upstreamRequests = 0;
    const upstream = await startUpstream(
        t,
        (req, res) => {
            upstreamRequests += 1;
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ method: req.method, ok: true }));
        },
        (ws) => ws.on("message", (m) => ws.send(`echo:${m.toString()}`)),
    );
    const gw = await startGateway(
        t,
        makeEndpointExtensions("example", () => upstream.url).extensions,
    );
    const cookie = await gw.createSession();

    const blockedHttp: Array<[string, string, Record<string, string>]> = [
        ["POST", "/api/new", { origin: "http://127.0.0.1:3000", "sec-fetch-site": "same-site" }],
        [
            "POST",
            "/api/new",
            {
                host: "control.example.com",
                origin: "https://evil.example.com",
                "sec-fetch-site": "same-site",
            },
        ],
        ["POST", "/api/new", { "sec-fetch-site": "cross-site" }],
        ["POST", "/api/new", {}],
        ["GET", "/api/info", { origin: "http://127.0.0.1:3000" }],
        ["GET", "/api/info", { "sec-fetch-site": "cross-site" }],
        ["GET", "/page", { "sec-fetch-mode": "cors", "sec-fetch-site": "cross-site" }],
        ["GET", "/page", { origin: gw.baseUrl.replace(/^http:/u, "https:") }],
    ];
    for (const [method, path, headers] of blockedHttp) {
        const res = await fetch(`${gw.baseUrl}/web/extensions/example${path}`, {
            headers: { cookie, ...headers },
            method,
        });
        assert.equal(res.status, 403, `${method} ${path}`);
    }
    assert.equal(upstreamRequests, 0);

    // Top-level cross-site navigate/document GET still allowed
    const navStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
            `${gw.baseUrl}/web/extensions/example/page`,
            {
                headers: {
                    cookie,
                    "sec-fetch-dest": "document",
                    "sec-fetch-mode": "navigate",
                    "sec-fetch-site": "cross-site",
                },
            },
            (res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
            },
        );
        req.once("error", reject);
        req.end();
    });
    assert.equal(navStatus, 200);

    const sameOriginPost = await fetch(`${gw.baseUrl}/web/extensions/example/api/new`, {
        headers: { cookie, origin: gw.baseUrl, "sec-fetch-site": "same-origin" },
        method: "POST",
    });
    assert.equal(sameOriginPost.status, 200);
    assert.deepEqual(await sameOriginPost.json(), { method: "POST", ok: true });

    for (const [hdrs, expectedBody] of [
        [{ origin: undefined }, undefined],
        [{ origin: "http://127.0.0.1:3000" }, "Forbidden\n"],
        [{ host: "control.example.com", origin: "https://evil.example.com" }, undefined],
    ] as const) {
        const res = await requestUpgradeFailure(
            `${gw.baseUrl}/web/extensions/example/socket`,
            cookie,
            hdrs as Record<string, string | undefined>,
        );
        assert.equal(res.statusCode, 403);
        if (expectedBody) assert.equal(res.body, expectedBody);
    }

    const ws = await openWs(`ws://127.0.0.1:${gw.port}/web/extensions/example/socket`, {
        cookie,
        origin: gw.baseUrl,
    });
    assert.equal(await echoMessage(ws, "ok"), "echo:ok");
    ws.terminate();
});

test("Extension Web gateway strips upstream userinfo and injects x-devshell-gateway-token on HTTP and WS", async (t) => {
    const seenHttp: Array<{ authorization?: string; token?: string }> = [];
    const seenWs: Array<{ authorization?: string; token?: string }> = [];
    const capture = (req: IncomingMessage) => ({
        ...(typeof req.headers.authorization === "string"
            ? { authorization: req.headers.authorization }
            : {}),
        ...(typeof req.headers["x-devshell-gateway-token"] === "string"
            ? { token: req.headers["x-devshell-gateway-token"] }
            : {}),
    });
    const upstream = await startUpstream(
        t,
        (req, res) => {
            seenHttp.push(capture(req));
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ ok: true }));
        },
        (ws, req) => {
            seenWs.push(capture(req));
            ws.on("message", (m) => ws.send(`gw:${m.toString()}`));
        },
    );
    const rawToken = "secret/gw+token=42";
    const upstreamUrl = new URL(
        `http://devshell:${encodeURIComponent(rawToken)}@127.0.0.1:${upstream.port}/`,
    );
    const gw = await startGateway(
        t,
        makeEndpointExtensions("agent", () => upstreamUrl).extensions,
        { publicBaseUrl: "https://public.example.test/web", trustProxy: true },
    );
    const cookie = await gw.createSession();

    const httpRes = await fetch(`${gw.baseUrl}/web/extensions/agent/api/ping`, {
        headers: {
            cookie,
            origin: "https://public.example.test",
            "x-devshell-gateway-token": "spoofed-token",
        },
    });
    assert.equal(httpRes.status, 200);
    assert.deepEqual(seenHttp, [{ token: rawToken }]);

    const spoofed = await fetch(`${gw.baseUrl}/web/extensions/agent/api/ping`, {
        headers: {
            cookie,
            origin: "https://evil.example.test",
            "x-forwarded-host": "evil.example.test",
            "x-forwarded-proto": "https",
        },
    });
    assert.equal(spoofed.status, 403);

    const ws = await openWs(`ws://127.0.0.1:${gw.port}/web/extensions/agent/ws`, {
        cookie,
        origin: "https://public.example.test",
        "x-devshell-gateway-token": "spoofed-ws-token",
    });
    assert.equal(await echoMessage(ws, "hi"), "gw:hi");
    ws.terminate();
    assert.deepEqual(seenWs, [{ token: rawToken }]);
});

test("Extension WebSocket upgrade proxy handles downstream FIN / EPIPE writes without crashing the Control process", async (t) => {
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    t.after(() => {
        process.off("uncaughtException", onUncaught);
    });

    let upstreamBurstTimer: ReturnType<typeof setInterval> | undefined;
    const upstream = await startUpstream(
        t,
        (_req, res) => {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("ok");
        },
        (ws) => {
            ws.on("error", () => undefined);
            // Continuously push frames to trigger writeAfterFIN / EPIPE when the client half-closes.
            upstreamBurstTimer = setInterval(() => {
                if (ws.readyState === WebSocket.OPEN) {
                    ws.send("x".repeat(16 * 1024));
                }
            }, 2);
            ws.once("close", () => {
                if (upstreamBurstTimer !== undefined) {
                    clearInterval(upstreamBurstTimer);
                    upstreamBurstTimer = undefined;
                }
            });
        },
    );
    t.after(() => {
        if (upstreamBurstTimer !== undefined) {
            clearInterval(upstreamBurstTimer);
        }
    });

    const { extensions, getLeases } = makeEndpointExtensions("harness", () => upstream.url);
    const gw = await startGateway(t, extensions);
    const cookie = await gw.createSession();

    const ws = await openWs(`ws://127.0.0.1:${gw.port}/web/extensions/harness/ws`, {
        cookie,
        origin: gw.baseUrl,
    });
    ws.on("error", () => undefined);

    // Wait for at least one upstream frame, then send an abrupt TCP FIN while upstream keeps writing.
    await new Promise<void>((resolve) => {
        ws.once("message", () => resolve());
    });
    const rawSocket = (ws as unknown as { _socket?: import("node:net").Socket })._socket;
    assert.ok(rawSocket !== undefined);
    rawSocket.end();

    await waitFor(() => getLeases() === 0);
    await new Promise((r) => setTimeout(r, 40));

    assert.deepEqual(uncaught, []);
    // Confirm gateway remains healthy after the abrupt half-close.
    const health = await fetch(`${gw.baseUrl}/web/extensions/harness/`, {
        headers: { cookie },
    });
    assert.equal(health.status, 200);
    assert.equal(await health.text(), "ok");
});

test("Extension WebSocket proxy closes with 1001 and releases generation lease when retirementSignal aborts", async (t) => {
    const upstreamSockets: WebSocket[] = [];
    const upstream = await startUpstream(
        t,
        (_req, res) => res.end("ok"),
        (ws) => {
            upstreamSockets.push(ws);
            ws.on("message", (m) => ws.send(`echo:${m.toString()}`));
        },
    );
    t.after(() => {
        for (const ws of upstreamSockets) ws.terminate();
    });

    const retirement = new AbortController();
    let addCalls = 0;
    let removeCalls = 0;
    const trackedSignal = new Proxy(retirement.signal, {
        get(target, prop, receiver) {
            if (prop === "addEventListener") {
                return (...args: Parameters<AbortSignal["addEventListener"]>) => {
                    addCalls += 1;
                    return target.addEventListener(...args);
                };
            }
            if (prop === "removeEventListener") {
                return (...args: Parameters<AbortSignal["removeEventListener"]>) => {
                    removeCalls += 1;
                    return target.removeEventListener(...args);
                };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });

    let leases = 0;
    let releases = 0;
    let resolveCount = 0;
    const gw = await startGateway(t, {
        acquireRegistration() {
            leases += 1;
            let released = false;
            return {
                extensionId: "harness",
                lease: {
                    generation: "g1",
                    retirementSignal: trackedSignal,
                    release() {
                        if (released) return;
                        released = true;
                        leases -= 1;
                        releases += 1;
                    },
                },
                registration: {
                    binding: {
                        source: {
                            kind: "endpoint" as const,
                            resolve: () => {
                                resolveCount += 1;
                                return upstream.url;
                            },
                        },
                    },
                    declaration: { id: "harness", title: "Harness" },
                    id: "harness",
                    pointId: "web.applications",
                },
            };
        },
        listDeclarations: () => [{ extensionId: "harness", generation: "g1", id: "harness" }],
    });
    const cookie = await gw.createSession();

    // 1. Normal socket close cleans up retirement abort listener without leaks.
    const normalWs = await openWs(`ws://127.0.0.1:${gw.port}/web/extensions/harness/ws`, {
        cookie,
        origin: gw.baseUrl,
    });
    assert.equal(await echoMessage(normalWs, "ping"), "echo:ping");
    const normalClosed = new Promise<void>((r) => normalWs.once("close", () => r()));
    normalWs.close();
    await normalClosed;
    await waitFor(() => leases === 0 && releases === 1);
    assert.ok(addCalls > 0);
    assert.equal(removeCalls, addCalls);

    // 2. Open WebSocket is closed with 1001 and lease is released when generation retires.
    const retiringWs = await openWs(`ws://127.0.0.1:${gw.port}/web/extensions/harness/ws`, {
        cookie,
        origin: gw.baseUrl,
    });
    assert.equal(await echoMessage(retiringWs, "before-retire"), "echo:before-retire");
    assert.equal(leases, 1);
    const closeCodePromise = new Promise<number>((resolve) => {
        retiringWs.once("close", (code) => resolve(code));
    });
    retirement.abort(new Error("generation retired"));
    const closeCode = await closeCodePromise;
    assert.equal(closeCode, 1001);
    await waitFor(() => leases === 0 && releases === 2);
    await waitFor(() => upstreamSockets[1]?.readyState === WebSocket.CLOSED);

    // 3. Already-aborted retirementSignal rejects immediately without calling source.resolve().
    const prevResolves = resolveCount;
    const failed = await requestUpgradeFailure(`${gw.baseUrl}/web/extensions/harness/ws`, cookie);
    assert.equal(failed.statusCode, 503);
    assert.equal(resolveCount, prevResolves);
    await waitFor(() => leases === 0 && releases === 3);
});

test("Extension WebSocket upgrade rejects at most once when retirementSignal aborts during source.resolve()", async (t) => {
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    t.after(() => {
        process.off("uncaughtException", onUncaught);
    });

    const upstream = await startUpstream(
        t,
        (_req, res) => res.end("ok"),
        (ws) => ws.on("message", (m) => ws.send(`echo:${m.toString()}`)),
    );

    for (const mode of ["resolve", "reject"] as const) {
        const retirement = new AbortController();
        let leases = 0;
        let resolveEntered!: () => void;
        const resolveStarted = new Promise<void>((r) => {
            resolveEntered = r;
        });
        let finishResolve!: (value: URL) => void;
        let failResolve!: (error: Error) => void;
        const gw = await startGateway(t, {
            acquireRegistration() {
                leases += 1;
                let released = false;
                return {
                    extensionId: "harness",
                    lease: {
                        generation: "g1",
                        retirementSignal: retirement.signal,
                        release() {
                            if (released) return;
                            released = true;
                            leases -= 1;
                        },
                    },
                    registration: {
                        binding: {
                            source: {
                                kind: "endpoint" as const,
                                resolve: async () => {
                                    resolveEntered();
                                    return await new Promise<URL>((res, rej) => {
                                        finishResolve = res;
                                        failResolve = rej;
                                    });
                                },
                            },
                        },
                        declaration: { id: "harness", title: "Harness" },
                        id: "harness",
                        pointId: "web.applications",
                    },
                };
            },
            listDeclarations: () => [{ extensionId: "harness", generation: "g1", id: "harness" }],
        });
        const cookie = await gw.createSession();

        const upgradePromise = requestUpgradeFailure(
            `${gw.baseUrl}/web/extensions/harness/ws`,
            cookie,
        );
        await resolveStarted;
        // Abort retirement while source.resolve() is still pending, then settle source.resolve().
        retirement.abort(new Error("generation retired mid-resolve"));
        if (mode === "resolve") finishResolve(upstream.url);
        else failResolve(new Error("upstream start failed"));

        const res = await upgradePromise;
        assert.equal(res.statusCode, 503);
        assert.equal(res.body, "Extension WebSocket unavailable\n");
        await waitFor(() => leases === 0);
        await new Promise((r) => setTimeout(r, 20));
    }

    assert.deepEqual(uncaught, []);
});

test("hasSameOrigin rejects spoofed X-Forwarded-Host when trustProxy is false, peer is non-loopback, or non-loopback publicBaseUrl is set", () => {
    const spoofHeaders = {
        host: "127.0.0.1:8080",
        origin: "https://evil.example.test",
        "x-forwarded-host": "evil.example.test",
        "x-forwarded-proto": "https",
    };
    const makeReq = (remoteAddress: string) =>
        ({
            headers: spoofHeaders,
            socket: { encrypted: false, remoteAddress },
        }) as unknown as IncomingMessage;

    for (const [remote, opts, expected] of [
        ["127.0.0.1", { trustProxy: false }, false],
        ["203.0.113.10", { trustProxy: true }, false],
        ["127.0.0.1", { publicBaseUrl: "https://public.example.test", trustProxy: true }, false],
        ["127.0.0.1", { trustProxy: true }, true],
        ["::ffff:127.0.0.1", { trustProxy: true }, true],
    ] as const) {
        assert.equal(hasSameOrigin(makeReq(remote), opts), expected);
    }
});

async function openStreamingResponse(url: string, cookie: string): Promise<IncomingMessage> {
    return await new Promise<IncomingMessage>((resolve, reject) => {
        const req = httpRequest(url, { headers: { cookie } }, (res) => {
            res.once("error", reject);
            res.once("data", () => {
                res.pause();
                resolve(res);
            });
        });
        req.once("error", reject);
        req.end();
    });
}

async function unusedLoopbackUrl(): Promise<URL> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    assert.ok(typeof addr === "object" && addr !== null);
    const url = new URL(`http://127.0.0.1:${addr.port}/`);
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    return url;
}

async function requestUpgradeFailure(
    url: string,
    cookie: string,
    extraHeaders: Record<string, string | undefined> = {},
): Promise<{ body: string; statusCode: number }> {
    return await new Promise((resolve, reject) => {
        const headers: Record<string, string> = {
            connection: "Upgrade",
            cookie,
            origin: new URL(url).origin,
            upgrade: "websocket",
        };
        for (const [k, v] of Object.entries(extraHeaders)) {
            if (v === undefined) delete headers[k];
            else headers[k] = v;
        }
        const req = httpRequest(url, { headers });
        req.once("upgrade", (_res, socket) => {
            socket.destroy();
            reject(new Error("Expected Extension WebSocket upgrade to fail."));
        });
        req.once("response", (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.once("error", reject);
            res.once("end", () =>
                resolve({
                    body: Buffer.concat(chunks).toString("utf8"),
                    statusCode: res.statusCode ?? 0,
                }),
            );
        });
        req.once("error", reject);
        req.end();
    });
}
