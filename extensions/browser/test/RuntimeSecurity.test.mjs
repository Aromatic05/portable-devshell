import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { attachBrowser } from "../runtime/Attached.mjs";
import { Browser } from "../runtime/Browser.mjs";
import {
    assertSafeUrl,
    assertSafeWebSocketUrl,
    isPrivateOrReservedIp,
} from "../runtime/UrlGuard.mjs";

const tempDirs = [];
afterEach(async () => {
    while (tempDirs.length > 0) {
        await rm(tempDirs.pop(), { force: true, recursive: true }).catch(() => undefined);
    }
});

async function runRoute(handler, { url, method = "GET", reqHeaders = {}, responses }) {
    let aborted = false,
        fulfilled = false,
        disposed = 0;
    const hops = [];
    await handler({
        abort: async () => {
            aborted = true;
        },
        continue: async () => {},
        fetch: async (opts) => {
            hops.push(opts);
            const r = responses[Math.min(hops.length - 1, responses.length - 1)];
            return {
                dispose: async () => {
                    disposed += 1;
                },
                headers: () => r.headers,
                status: () => r.status,
            };
        },
        fulfill: async () => {
            fulfilled = true;
        },
        request: () => ({
            headers: () => reqHeaders,
            isNavigationRequest: () => true,
            method: () => method,
            url: () => url,
        }),
    });
    return { aborted, disposed, fulfilled, hops };
}

describe("Browser runtime UrlGuard and isolation", () => {
    it("blocks private IPv4/IPv6 transition ranges, metadata hostnames, and non-http schemes", async () => {
        for (const ip of [
            "127.0.0.1",
            "10.0.0.1",
            "169.254.169.254",
            "::",
            "::1",
            "::127.0.0.1",
            "::ffff:127.0.0.1",
            "::ffff:0:127.0.0.1",
            "64:ff9b::127.0.0.1",
            "64:ff9b:1::1",
            "2002:7f00:1::1",
            "2001::1",
            "2001:db8::1",
            "fec0::1",
            "100::1",
            "fe80::1",
            "fc00::1",
        ]) {
            assert.equal(isPrivateOrReservedIp(ip), true, `expected ${ip} blocked`);
        }
        assert.equal(isPrivateOrReservedIp("93.184.216.34"), false);
        assert.equal(isPrivateOrReservedIp("2606:2800:220:1:248:1893:25c8:1946"), false);

        for (const [fn, url, re] of [
            [assertSafeUrl, "file:///etc/passwd", /http\(s\) URL/u],
            [assertSafeUrl, "chrome://version", /http\(s\) URL/u],
            [assertSafeUrl, "javascript:alert(1)", /http\(s\) URL/u],
            [assertSafeUrl, "http://metadata.google.internal/", /metadata/u],
            [assertSafeUrl, "http://metadata.google.internal./", /metadata/u],
            [assertSafeUrl, "http://localhost./", /localhost/u],
            [assertSafeUrl, "http://sub.localhost./", /localhost/u],
            [assertSafeWebSocketUrl, "ws://127.0.0.1:9222/", /private or reserved/u],
            [assertSafeWebSocketUrl, "ws://metadata.google.internal./", /metadata/u],
            [assertSafeWebSocketUrl, "ws://localhost./", /localhost/u],
        ]) {
            await assert.rejects(() => fn(url), re);
        }
    });

    it("isolates renderExtract in an ephemeral context, intercepts private redirects, and cleans up", async () => {
        const profile = await mkdtemp(join(tmpdir(), "devshell-browser-rt-"));
        tempDirs.push(profile);

        let persistentNewPageCalls = 0,
            persistentRouteHandler,
            persistentWsHandler,
            ephemeralNewContextOpts,
            ephemeralContextClosed = false,
            ephemeralBrowserClosed = false,
            routeHandler,
            ephemeralWsHandler,
            nextGotoBehavior = "ok";

        const persistentContext = {
            browser: () => ({ bind: async () => ({ endpoint: "ws://127.0.0.1:9999" }), on() {} }),
            close: async () => {},
            newPage: async () => {
                persistentNewPageCalls += 1;
                throw new Error("renderExtract must never call persistentContext.newPage()");
            },
            on() {},
            pages: () => [
                {
                    isClosed: () => false,
                    on() {},
                    title: async () => "User Tab",
                    url: () => "https://user-logged-in.example/",
                },
            ],
            route: async (_p, h) => {
                persistentRouteHandler = h;
            },
            routeWebSocket: async (_p, h) => {
                persistentWsHandler = h;
            },
        };

        const chromium = {
            launch: async () => ({
                close: async () => {
                    ephemeralBrowserClosed = true;
                },
                newContext: async (opts) => {
                    ephemeralNewContextOpts = opts;
                    return {
                        close: async () => {
                            ephemeralContextClosed = true;
                        },
                        newPage: async () => ({
                            close: async () => {},
                            content: async () => "<html><body>Safe</body></html>",
                            evaluate: async () => "Safe",
                            goto: async (url) => {
                                if (nextGotoBehavior === "redirect-private" && routeHandler) {
                                    const r = await runRoute(routeHandler, {
                                        responses: [
                                            {
                                                headers: {
                                                    location:
                                                        "http://169.254.169.254/latest/meta-data/",
                                                },
                                                status: 302,
                                            },
                                        ],
                                        url,
                                    });
                                    assert.deepEqual(
                                        [r.hops[0], r.aborted, r.fulfilled],
                                        [{ maxRedirects: 0 }, true, false],
                                    );
                                    throw new Error("net::ERR_BLOCKED_BY_CLIENT");
                                }
                                if (nextGotoBehavior === "multi-hop-private" && routeHandler) {
                                    const r = await runRoute(routeHandler, {
                                        method: "POST",
                                        reqHeaders: {
                                            authorization: "Bearer top-secret",
                                            "x-keep": "yes",
                                        },
                                        responses: [
                                            {
                                                headers: {
                                                    location: "https://hop2.example.org/next",
                                                },
                                                status: 302,
                                            },
                                            {
                                                headers: {
                                                    location:
                                                        "http://169.254.169.254/latest/meta-data/",
                                                },
                                                status: 302,
                                            },
                                        ],
                                        url,
                                    });
                                    assert.deepEqual(
                                        [
                                            r.hops.length,
                                            r.hops[1].url,
                                            r.hops[1].method,
                                            r.hops[1].headers.authorization,
                                            r.hops[1].headers["x-keep"],
                                            r.disposed,
                                            r.aborted,
                                            r.fulfilled,
                                        ],
                                        [
                                            2,
                                            "https://hop2.example.org/next",
                                            "GET",
                                            undefined,
                                            "yes",
                                            2,
                                            true,
                                            false,
                                        ],
                                    );
                                    throw new Error("net::ERR_BLOCKED_BY_CLIENT");
                                }
                                if (nextGotoBehavior === "multi-hop-public" && routeHandler) {
                                    const r = await runRoute(routeHandler, {
                                        responses: [
                                            {
                                                headers: {
                                                    location: "https://final.example.org/article",
                                                },
                                                status: 302,
                                            },
                                            {
                                                headers: { "content-type": "text/html" },
                                                status: 200,
                                            },
                                        ],
                                        url,
                                    });
                                    assert.deepEqual([r.hops.length, r.fulfilled], [2, true]);
                                    return { status: () => 200 };
                                }
                                if (routeHandler) {
                                    const r = await runRoute(routeHandler, {
                                        responses: [
                                            {
                                                headers: { "content-type": "text/html" },
                                                status: 200,
                                            },
                                        ],
                                        url,
                                    });
                                    assert.equal(r.fulfilled, true);
                                }
                                return { status: () => 200 };
                            },
                            title: async () => "Safe Page",
                            url: () => "https://example.com/",
                            waitForLoadState: async () => {},
                        }),
                        route: async (_p, h) => {
                            routeHandler = h;
                        },
                        routeWebSocket: async (_p, h) => {
                            ephemeralWsHandler = h;
                        },
                    };
                },
            }),
            launchPersistentContext: async () => persistentContext,
        };

        const killedChildren = [];
        let holdChild = false;
        const browser = new Browser(
            profile,
            profile,
            { disconnected() {}, frame() {}, message() {} },
            {
                execFile: (_file, args, _opts, cb) => {
                    const child = Object.assign(new EventEmitter(), {
                        kill(sig) {
                            killedChildren.push(sig);
                            cb(new Error("killed"));
                            return true;
                        },
                    });
                    if (holdChild && args.includes("snapshot")) return child;
                    setImmediate(() => cb(null, "", ""));
                    return child;
                },
                loadChromium: async () => chromium,
                lookup: async () => [{ address: "93.184.216.34", family: 4 }],
            },
        );
        await browser.open({});

        // 0. Managed persistentContext installs HTTP 3xx and WebSocket SSRF guards
        assert.deepEqual(
            [typeof persistentRouteHandler, typeof persistentWsHandler],
            ["function", "function"],
        );
        const pRoute = await runRoute(persistentRouteHandler, {
            responses: [
                {
                    headers: { location: "http://metadata.google.internal./computeMetadata" },
                    status: 302,
                },
            ],
            url: "https://example.com/bounce",
        });
        assert.deepEqual([pRoute.aborted, pRoute.fulfilled], [true, false]);

        const checkWs = async (url) => {
            let closed = false,
                connected = false;
            persistentWsHandler({
                close: async () => {
                    closed = true;
                },
                connectToServer: () => {
                    connected = true;
                },
                url: () => url,
            });
            await new Promise((r) => setImmediate(r));
            return [closed, connected];
        };
        assert.deepEqual(await checkWs("ws://127.0.0.1:9222/devtools/browser"), [true, false]);
        assert.deepEqual(await checkWs("wss://example.com/socket"), [false, true]);

        // 1. Successful isolated renderExtract
        const extracted = await browser.renderExtract({ url: "https://example.com/", waitMs: 0 });
        assert.deepEqual(
            [
                typeof ephemeralWsHandler,
                extracted.title,
                persistentNewPageCalls,
                ephemeralContextClosed,
                ephemeralBrowserClosed,
            ],
            ["function", "Safe Page", 0, true, true],
        );
        assert.deepEqual(ephemeralNewContextOpts, {
            acceptDownloads: false,
            viewport: { height: 800, width: 1280 },
        });

        // 2. Redirect SSRF blocking & multi-hop public finalUrl
        for (const [mode, url] of [
            ["redirect-private", "https://example.com/redir"],
            ["multi-hop-private", "https://example.com/hop1"],
        ]) {
            nextGotoBehavior = mode;
            ephemeralContextClosed = ephemeralBrowserClosed = false;
            await assert.rejects(
                () => browser.renderExtract({ url, waitMs: 0 }),
                /Blocked private or reserved IP address: 169\.254\.169\.254/u,
            );
            assert.deepEqual([ephemeralContextClosed, ephemeralBrowserClosed], [true, true]);
        }
        nextGotoBehavior = "multi-hop-public";
        const redirected = await browser.renderExtract({
            url: "https://example.com/start",
            waitMs: 0,
        });
        assert.equal(redirected.finalUrl, "https://final.example.org/article");

        // 2c & 3. CLI arg validation and invalid tab indices
        for (const [args, re] of [
            [["screenshot", "--config=/tmp/evil.json"], /not permitted/u],
            [["screenshot", "-f", "/tmp/evil.png"], /safe file name/u],
            [["screenshot", "-f=../evil.png"], /safe file name/u],
        ]) {
            await assert.rejects(() => browser.cli(args), re);
        }
        for (const ev of [
            { index: -1, type: "tab" },
            { index: 1.5, type: "closeTab" },
        ]) {
            await assert.rejects(() => browser.input(ev), /non-negative integer/u);
        }

        // 4. Active in-flight CLI child is killed on close()
        holdChild = true;
        const rejection = assert.rejects(browser.cli(["snapshot"]), /Playwright CLI failed/u);
        await browser.close();
        await rejection;
        assert.deepEqual(killedChildren, ["SIGTERM"]);
    });

    it("detaches Playwright CLI daemon when attachBrowser fails after attach", async () => {
        const calls = [];
        await assert.rejects(
            () =>
                attachBrowser(
                    {
                        connect: async () => {
                            throw new Error("connect failed");
                        },
                    },
                    { channel: "chrome", kind: "extension" },
                    "sess-1",
                    async (argv) => {
                        calls.push(argv);
                        return {
                            stdout:
                                argv[0] === "list"
                                    ? JSON.stringify({
                                          servers: [
                                              { endpoint: "ws://127.0.0.1:1234", title: "sess-1" },
                                          ],
                                      })
                                    : "",
                        };
                    },
                    {},
                ),
            /connect failed/u,
        );
        assert.deepEqual(
            calls.map((c) => c[0]),
            ["attach", "list", "detach"],
        );
    });
});
