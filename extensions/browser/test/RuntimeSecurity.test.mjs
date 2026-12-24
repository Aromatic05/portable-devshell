import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { attachBrowser } from "../runtime/Attached.mjs";
import { Browser } from "../runtime/Browser.mjs";
import { assertSafeUrl, isPrivateOrReservedIp } from "../runtime/UrlGuard.mjs";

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
    });

    it("isolates renderExtract in an ephemeral context, intercepts private redirects, and cleans up", async () => {
        const profile = await mkdtemp(join(tmpdir(), "devshell-browser-rt-"));
        tempDirs.push(profile);

        let persistentNewPageCalls = 0;
        let ephemeralNewContextOpts;
        let ephemeralContextClosed = false;
        let ephemeralBrowserClosed = false;
        let routeHandler;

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
                                    await routeHandler({
                                        abort: async () => {
                                            aborted = true;
                                        },
                                        continue: async () => {},
                                        request: () => ({
                                            isNavigationRequest: () => true,
                                            url: () => "http://169.254.169.254/latest/meta-data/",
                                        }),
                                    });
                                    assert.equal(aborted, true);
                                    throw new Error("net::ERR_BLOCKED_BY_CLIENT");
                                }
                                if (routeHandler) {
                                    let continued = false;
                                    await routeHandler({
                                        abort: async () => {},
                                        continue: async () => {
                                            continued = true;
                                        },
                                        request: () => ({
                                            isNavigationRequest: () => true,
                                            url: () => url,
                                        }),
                                    });
                                    assert.equal(continued, true);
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

        // 1. Successful isolated renderExtract
        const extracted = await browser.renderExtract({
            url: "https://example.com/",
            waitMs: 0,
        });
        assert.equal(extracted.title, "Safe Page");
        assert.equal(persistentNewPageCalls, 0);
        assert.deepEqual(ephemeralNewContextOpts, {
            acceptDownloads: false,
            viewport: { width: 1280, height: 800 },
        });
        assert.equal(ephemeralContextClosed, true);
        assert.equal(ephemeralBrowserClosed, true);

        // 2. Redirect to private IP inside renderExtract is aborted and throws SSRF error
        nextGotoBehavior = "redirect-private";
        ephemeralContextClosed = false;
        ephemeralBrowserClosed = false;
        await assert.rejects(
            () => browser.renderExtract({ url: "https://example.com/redir", waitMs: 0 }),
            /Blocked private or reserved IP address: 169\.254\.169\.254/u,
        );
        assert.equal(ephemeralContextClosed, true);
        assert.equal(ephemeralBrowserClosed, true);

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
