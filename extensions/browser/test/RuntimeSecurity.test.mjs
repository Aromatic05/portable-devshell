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

        await assert.rejects(() => assertSafeUrl("file:///etc/passwd"), /http\(s\) URL/u);
        await assert.rejects(() => assertSafeUrl("chrome://version"), /http\(s\) URL/u);
        await assert.rejects(() => assertSafeUrl("javascript:alert(1)"), /http\(s\) URL/u);
        await assert.rejects(() => assertSafeUrl("http://metadata.google.internal/"), /metadata/u);
        await assert.rejects(() => assertSafeUrl("http://metadata.google.internal./"), /metadata/u);
        await assert.rejects(() => assertSafeUrl("http://localhost./"), /localhost/u);
        await assert.rejects(() => assertSafeUrl("http://sub.localhost./"), /localhost/u);
        await assert.rejects(
            () => assertSafeWebSocketUrl("ws://127.0.0.1:9222/"),
            /private or reserved/u,
        );
        await assert.rejects(
            () => assertSafeWebSocketUrl("ws://metadata.google.internal./"),
            /metadata/u,
        );
        await assert.rejects(() => assertSafeWebSocketUrl("ws://localhost./"), /localhost/u);
    });

    it("isolates renderExtract in an ephemeral context, intercepts private redirects, and cleans up", async () => {
        const profile = await mkdtemp(join(tmpdir(), "devshell-browser-rt-"));
        tempDirs.push(profile);

        let persistentNewPageCalls = 0;
        let persistentRouteHandler;
        let persistentWsHandler;
        let ephemeralNewContextOpts;
        let ephemeralContextClosed = false;
        let ephemeralBrowserClosed = false;
        let routeHandler;
        let ephemeralWsHandler;

        const persistentPage = {
            isClosed: () => false,
            on() {},
            title: async () => "User Tab",
            url: () => "https://user-logged-in.example/",
        };
        const persistentContext = {
            browser: () => ({
                bind: async () => ({ endpoint: "ws://127.0.0.1:9999" }),
                on() {},
            }),
            close: async () => {},
            newPage: async () => {
                persistentNewPageCalls += 1;
                throw new Error("renderExtract must never call persistentContext.newPage()");
            },
            on() {},
            pages: () => [persistentPage],
            route: async (_pattern, handler) => {
                persistentRouteHandler = handler;
            },
            routeWebSocket: async (_pattern, handler) => {
                persistentWsHandler = handler;
            },
        };

        let nextGotoBehavior = "ok";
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
                                    let aborted = false;
                                    let fulfilled = false;
                                    let fetchOpts;
                                    await routeHandler({
                                        abort: async () => {
                                            aborted = true;
                                        },
                                        continue: async () => {},
                                        fetch: async (opts) => {
                                            fetchOpts = opts;
                                            return {
                                                dispose: async () => {},
                                                headers: () => ({
                                                    location:
                                                        "http://169.254.169.254/latest/meta-data/",
                                                }),
                                                status: () => 302,
                                            };
                                        },
                                        fulfill: async () => {
                                            fulfilled = true;
                                        },
                                        request: () => ({
                                            headers: () => ({}),
                                            isNavigationRequest: () => true,
                                            method: () => "GET",
                                            url: () => url,
                                        }),
                                    });
                                    assert.deepEqual(fetchOpts, { maxRedirects: 0 });
                                    assert.equal(aborted, true);
                                    assert.equal(fulfilled, false);
                                    throw new Error("net::ERR_BLOCKED_BY_CLIENT");
                                }
                                if (nextGotoBehavior === "multi-hop-private" && routeHandler) {
                                    let aborted = false;
                                    let fulfilled = false;
                                    let disposed = 0;
                                    const hops = [];
                                    await routeHandler({
                                        abort: async () => {
                                            aborted = true;
                                        },
                                        continue: async () => {},
                                        fetch: async (opts) => {
                                            hops.push(opts);
                                            if (hops.length === 1) {
                                                return {
                                                    dispose: async () => {
                                                        disposed += 1;
                                                    },
                                                    headers: () => ({
                                                        location: "https://hop2.example.org/next",
                                                    }),
                                                    status: () => 302,
                                                };
                                            }
                                            return {
                                                dispose: async () => {
                                                    disposed += 1;
                                                },
                                                headers: () => ({
                                                    location:
                                                        "http://169.254.169.254/latest/meta-data/",
                                                }),
                                                status: () => 302,
                                            };
                                        },
                                        fulfill: async () => {
                                            fulfilled = true;
                                        },
                                        request: () => ({
                                            headers: () => ({
                                                authorization: "Bearer top-secret",
                                                "x-keep": "yes",
                                            }),
                                            isNavigationRequest: () => true,
                                            method: () => "POST",
                                            url: () => url,
                                        }),
                                    });
                                    assert.equal(hops.length, 2);
                                    assert.equal(hops[1].url, "https://hop2.example.org/next");
                                    assert.equal(hops[1].method, "GET");
                                    assert.equal(hops[1].headers.authorization, undefined);
                                    assert.equal(hops[1].headers["x-keep"], "yes");
                                    assert.equal(disposed, 2);
                                    assert.equal(aborted, true);
                                    assert.equal(fulfilled, false);
                                    throw new Error("net::ERR_BLOCKED_BY_CLIENT");
                                }
                                if (nextGotoBehavior === "multi-hop-public" && routeHandler) {
                                    let fulfilled = false;
                                    const hops = [];
                                    await routeHandler({
                                        abort: async () => {},
                                        continue: async () => {},
                                        fetch: async (opts) => {
                                            hops.push(opts);
                                            if (hops.length === 1) {
                                                return {
                                                    dispose: async () => {},
                                                    headers: () => ({
                                                        location:
                                                            "https://final.example.org/article",
                                                    }),
                                                    status: () => 302,
                                                };
                                            }
                                            return {
                                                dispose: async () => {},
                                                headers: () => ({ "content-type": "text/html" }),
                                                status: () => 200,
                                            };
                                        },
                                        fulfill: async () => {
                                            fulfilled = true;
                                        },
                                        request: () => ({
                                            headers: () => ({}),
                                            isNavigationRequest: () => true,
                                            method: () => "GET",
                                            url: () => url,
                                        }),
                                    });
                                    assert.equal(hops.length, 2);
                                    assert.equal(fulfilled, true);
                                    return { status: () => 200 };
                                }
                                if (routeHandler) {
                                    let fulfilled = false;
                                    await routeHandler({
                                        abort: async () => {},
                                        continue: async () => {},
                                        fetch: async () => ({
                                            dispose: async () => {},
                                            headers: () => ({ "content-type": "text/html" }),
                                            status: () => 200,
                                        }),
                                        fulfill: async () => {
                                            fulfilled = true;
                                        },
                                        request: () => ({
                                            headers: () => ({}),
                                            isNavigationRequest: () => true,
                                            method: () => "GET",
                                            url: () => url,
                                        }),
                                    });
                                    assert.equal(fulfilled, true);
                                }
                                return { status: () => 200 };
                            },
                            title: async () => "Safe Page",
                            url: () => "https://example.com/",
                            waitForLoadState: async () => {},
                        }),
                        route: async (_pattern, handler) => {
                            routeHandler = handler;
                        },
                        routeWebSocket: async (_pattern, handler) => {
                            ephemeralWsHandler = handler;
                        },
                    };
                },
            }),
            launchPersistentContext: async () => persistentContext,
        };

        const killedChildren = [];
        let holdChild = false;
        const fakeExecFile = (_file, args, _opts, cb) => {
            const child = Object.assign(new EventEmitter(), {
                kill(sig) {
                    killedChildren.push(sig);
                    cb(new Error("killed"));
                    return true;
                },
            });
            if (holdChild && args.includes("snapshot")) {
                return child;
            }
            setImmediate(() => cb(null, "", ""));
            return child;
        };

        const browser = new Browser(
            profile,
            profile,
            { disconnected() {}, frame() {}, message() {} },
            {
                execFile: fakeExecFile,
                loadChromium: async () => chromium,
                lookup: async () => [{ address: "93.184.216.34", family: 4 }],
            },
        );

        await browser.open({});

        // 0. Managed persistentContext installs both HTTP 3xx and WebSocket SSRF guards
        assert.equal(typeof persistentRouteHandler, "function");
        assert.equal(typeof persistentWsHandler, "function");
        {
            let aborted = false;
            let fulfilled = false;
            await persistentRouteHandler({
                abort: async () => {
                    aborted = true;
                },
                continue: async () => {},
                fetch: async () => ({
                    headers: () => ({
                        location: "http://metadata.google.internal./computeMetadata",
                    }),
                    status: () => 302,
                }),
                fulfill: async () => {
                    fulfilled = true;
                },
                request: () => ({
                    isNavigationRequest: () => true,
                    url: () => "https://example.com/bounce",
                }),
            });
            assert.equal(aborted, true);
            assert.equal(fulfilled, false);

            let wsClosed = false;
            let wsConnected = false;
            persistentWsHandler({
                close: async () => {
                    wsClosed = true;
                },
                connectToServer: () => {
                    wsConnected = true;
                },
                url: () => "ws://127.0.0.1:9222/devtools/browser",
            });
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(wsClosed, true);
            assert.equal(wsConnected, false);

            let publicWsConnected = false;
            persistentWsHandler({
                close: async () => {},
                connectToServer: () => {
                    publicWsConnected = true;
                },
                url: () => "wss://example.com/socket",
            });
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(publicWsConnected, true);
        }

        // 1. Successful isolated renderExtract (with WebSocket route installed too)
        const extracted = await browser.renderExtract({
            url: "https://example.com/",
            waitMs: 0,
        });
        assert.equal(typeof ephemeralWsHandler, "function");
        assert.equal(extracted.title, "Safe Page");
        assert.equal(persistentNewPageCalls, 0);
        assert.deepEqual(ephemeralNewContextOpts, {
            acceptDownloads: false,
            viewport: { width: 1280, height: 800 },
        });
        assert.equal(ephemeralContextClosed, true);
        assert.equal(ephemeralBrowserClosed, true);

        // 2. 302 redirect to private IP inside renderExtract is aborted via route.fetch({ maxRedirects: 0 })
        nextGotoBehavior = "redirect-private";
        ephemeralContextClosed = false;
        ephemeralBrowserClosed = false;
        await assert.rejects(
            () => browser.renderExtract({ url: "https://example.com/redir", waitMs: 0 }),
            /Blocked private or reserved IP address: 169\.254\.169\.254/u,
        );
        assert.equal(ephemeralContextClosed, true);
        assert.equal(ephemeralBrowserClosed, true);

        // 2a. Multi-hop redirect (public -> public -> private) is blocked at hop 2, strips cross-origin auth, and disposes intermediate responses
        nextGotoBehavior = "multi-hop-private";
        await assert.rejects(
            () => browser.renderExtract({ url: "https://example.com/hop1", waitMs: 0 }),
            /Blocked private or reserved IP address: 169\.254\.169\.254/u,
        );

        // 2b. Multi-hop redirect (public -> public 200) updates renderExtract finalUrl to the resolved target
        nextGotoBehavior = "multi-hop-public";
        const redirected = await browser.renderExtract({
            url: "https://example.com/start",
            waitMs: 0,
        });
        assert.equal(redirected.finalUrl, "https://final.example.org/article");

        // 2c. CLI arg validation blocks --config and unsafe -f flags
        await assert.rejects(
            () => browser.cli(["screenshot", "--config=/tmp/evil.json"]),
            /not permitted/u,
        );
        await assert.rejects(
            () => browser.cli(["screenshot", "-f", "/tmp/evil.png"]),
            /safe file name/u,
        );
        await assert.rejects(
            () => browser.cli(["screenshot", "-f=../evil.png"]),
            /safe file name/u,
        );

        // 3. Invalid tab indices rejected in input()
        await assert.rejects(
            () => browser.input({ index: -1, type: "tab" }),
            /non-negative integer/u,
        );
        await assert.rejects(
            () => browser.input({ index: 1.5, type: "closeTab" }),
            /non-negative integer/u,
        );

        // 4. Active in-flight CLI child is killed on close()
        holdChild = true;
        const pendingCli = browser.cli(["snapshot"]);
        const rejection = assert.rejects(pendingCli, /Playwright CLI failed/u);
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
                        if (argv[0] === "list") {
                            return {
                                stdout: JSON.stringify({
                                    servers: [{ endpoint: "ws://127.0.0.1:1234", title: "sess-1" }],
                                }),
                            };
                        }
                        return { stdout: "" };
                    },
                    {},
                ),
            /connect failed/u,
        );
        assert.equal(calls[0]?.[0], "attach");
        assert.equal(calls[1]?.[0], "list");
        assert.equal(calls[2]?.[0], "detach");
    });
});
