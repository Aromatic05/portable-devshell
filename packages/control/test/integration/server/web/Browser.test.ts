import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";

import { chromium, type Browser, type Page } from "playwright";

import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";
import { cleanupInOrder } from "../../../../../../test/TestCleanup.ts";
import { requireTcpPort } from "../../../../../../test/TestHttpSupport.ts";
import { chromiumTestOptions } from "../../../../../../test/TestPlatformSupport.ts";

import { HttpHost } from "@portable-devshell/mcp/testing";
import { McpOAuthProtectedResource, type McpOAuthApprovalService } from "@portable-devshell/mcp";
import {
    CONTROL_PROTOCOL_VERSION,
    controlWebBasePath,
    type ControlHostDefinition,
    type JsonValue,
} from "@portable-devshell/shared";

import { ControlTransportServer } from "../../../../src/server/transport/endpoint/Server.ts";
import { ControlWebOAuthFlow } from "../../../../src/server/web/auth/OAuth.ts";
import { ControlWebSessionService } from "../../../../src/server/web/auth/Session.ts";
import { ControlWebSocketListener } from "../../../../src/server/web/Socket.ts";

const WEB_SCOPES = ["web"];
const WEB_RESOURCE_NAME = "browser-web";
const WEB_TOKEN = "browser-web-token-0123456789abcdef0123456789abcdef";
const CHROMIUM_EXECUTABLE = [
    process.env.PORTABLE_DEVSHELL_CHROMIUM,
    process.env.DEVSHELL_TEST_CHROMIUM,
    chromium.executablePath(),
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/opt/google/chrome/chrome",
]
    .filter((c): c is string => Boolean(c))
    .find((c) => existsSync(c));
const BROWSER_TEST_OPTIONS = chromiumTestOptions(CHROMIUM_EXECUTABLE);

async function openBrowserFixture(
    t: TestContext,
    options: { auth: "none" | "oauth2" | "token"; prefix: string },
) {
    const runtime = await startBrowserRuntime(options);
    if (!CHROMIUM_EXECUTABLE) {
        await runtime.close();
        throw new Error("A Chromium executable is required for this browser test.");
    }
    const browser = await chromium.launch({ executablePath: CHROMIUM_EXECUTABLE, headless: true });
    t.after(() =>
        cleanupInOrder(
            () => browser.close(),
            () => runtime.close(),
        ),
    );
    const page = await guardedPage(browser);
    return { browser, page, runtime };
}

test(
    "real Chromium opens auth=none WebUI, establishes a session, and boots through control WebSocket RPC",
    BROWSER_TEST_OPTIONS,
    async (t) => {
        const { page, runtime } = await openBrowserFixture(t, { auth: "none", prefix: "" });
        await page.goto(`${runtime.origin}${runtime.basePath}/`, { waitUntil: "domcontentloaded" });
        await assertOverview(page, runtime.calls);
        assert.equal(
            runtime.calls.hello > 0,
            true,
            "the SPA must complete the real control protocol handshake",
        );
        const deadline = Date.now() + 5_000;
        while (runtime.calls.preferences === 0 && Date.now() < deadline) {
            await page.waitForTimeout(25);
        }
        assert.equal(
            runtime.calls.preferences > 0,
            true,
            "the SPA must load server-backed Message preferences",
        );
        assert.equal(
            (await page.context().cookies()).some((c) => c.name === "devshell_web_session"),
            true,
            "auth=none still establishes the WebSocket session cookie",
        );
        assertPageHealthy(page);
    },
);

test(
    "real Chromium keeps the empty Messages prompt directly below its heading on mobile",
    BROWSER_TEST_OPTIONS,
    async (t) => {
        const { page, runtime } = await openBrowserFixture(t, { auth: "none", prefix: "" });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`${runtime.origin}${runtime.basePath}/#/messages`, {
            waitUntil: "domcontentloaded",
        });
        const heading = await page.locator(".messages-thread-heading").boundingBox();
        const prompt = await page.locator(".messages-placeholder h3").boundingBox();
        assert.notEqual(heading, null);
        assert.notEqual(prompt, null);
        assert.ok(
            prompt!.y - (heading!.y + heading!.height) < 80,
            "the empty Messages prompt must not be vertically centered behind a large blank region",
        );
        assertPageHealthy(page);
    },
);

test(
    "real Chromium rejects a wrong Web token, accepts the configured token, and logs out",
    BROWSER_TEST_OPTIONS,
    async (t) => {
        const { page, runtime } = await openBrowserFixture(t, { auth: "token", prefix: "" });
        await page.goto(`${runtime.origin}${runtime.basePath}/`, { waitUntil: "domcontentloaded" });
        const tokenInput = page.getByRole("textbox", { name: "Access token" });
        await tokenInput.waitFor({ state: "visible" });
        await tokenInput.fill("wrong-token");
        await page.getByRole("button", { name: "Sign in" }).click();
        await page
            .getByRole("alert")
            .filter({ hasText: "Sign-in was not accepted." })
            .waitFor({ state: "visible" });
        assert.equal(
            runtime.calls.hello,
            0,
            "a rejected token must not open the control WebSocket",
        );
        assert.equal(
            page.__browserFailures.every(
                (f) =>
                    f.includes("401 (Unauthorized)") && f.includes(`${runtime.basePath}/session`),
            ),
            true,
            page.__browserFailures.join("\n"),
        );
        page.__browserFailures.length = 0;

        await tokenInput.fill(WEB_TOKEN);
        await page.getByRole("button", { name: "Sign in" }).click();
        await assertOverview(page, runtime.calls);
        assert.equal(runtime.calls.hello > 0, true);
        assert.deepEqual(
            await page.evaluate(() => ({
                local: window.localStorage.getItem("token"),
                session: window.sessionStorage.getItem("token"),
            })),
            { local: null, session: null },
        );

        assertPageHealthy(page);
        page.__browserFailures.length = 0;
        const logoutResponse = page.waitForResponse(
            (r) =>
                r.request().method() === "DELETE" &&
                new URL(r.url()).pathname === `${runtime.basePath}/session`,
        );
        await page.getByRole("button", { name: "Log out" }).click();
        assert.equal((await logoutResponse).status(), 204);
        await page.getByRole("button", { name: "Sign in" }).waitFor({ state: "visible" });
        assert.equal(
            (await page.context().cookies()).some((c) => c.name === "devshell_web_session"),
            false,
        );
        assert.deepEqual(
            page.__browserFailures.filter(
                (f) =>
                    !f.includes(
                        `requestfailed: DELETE ${runtime.origin}${runtime.basePath}/session net::ERR_ABORTED`,
                    ),
            ),
            [],
            page.__browserResponses.join("\n"),
        );
    },
);

test(
    "real Chromium follows Web OAuth redirects, completes both approvals, and returns to the live SPA",
    BROWSER_TEST_OPTIONS,
    async (t) => {
        const { page, runtime } = await openBrowserFixture(t, { auth: "oauth2", prefix: "" });
        await page.goto(`${runtime.origin}${runtime.basePath}/`, { waitUntil: "domcontentloaded" });
        assert.notEqual(runtime.approvals, undefined);
        const approvedKinds = await approveBrowserFlow(
            page,
            runtime.approvals!,
            `${runtime.origin}${runtime.basePath}/`,
        );
        assert.deepEqual([...approvedKinds].sort(), ["authorization", "registration"]);
        await assertOverview(page, runtime.calls);
        assert.equal(
            runtime.calls.hello > 0,
            true,
            "the OAuth callback must boot the real control WebSocket client",
        );
        assert.equal(new URL(page.url()).pathname, `${runtime.basePath}/`);
        assertPageHealthy(page);
    },
);

test(
    "real Chromium preserves a public URL prefix through session bootstrap and WebSocket RPC",
    BROWSER_TEST_OPTIONS,
    async (t) => {
        const { page, runtime } = await openBrowserFixture(t, {
            auth: "none",
            prefix: "/devshell",
        });
        await page.goto(`${runtime.origin}${runtime.basePath}/`, { waitUntil: "domcontentloaded" });
        await assertOverview(page, runtime.calls);
        assert.equal(new URL(page.url()).pathname, `${runtime.basePath}/`);
        assert.equal(runtime.calls.hello > 0, true);
        assertPageHealthy(page);
    },
);

async function startBrowserRuntime(options: { auth: "none" | "oauth2" | "token"; prefix: string }) {
    const storage = await createTestTempDirectory("web-browser");
    const assetDirectory = join(storage, "web-assets");
    await buildBrowserAssets(assetDirectory);
    const http = new HttpHost({ listenHost: "127.0.0.1", listenPort: 0 });
    await http.start();
    const origin = `http://127.0.0.1:${requireTcpPort(http.address)}`;
    const publicBaseUrl = `${origin}${options.prefix}`;
    const basePath = controlWebBasePath(publicBaseUrl);
    const oauth2 = { requiredScopes: WEB_SCOPES, resourceName: WEB_RESOURCE_NAME };
    const sessions = new ControlWebSessionService({
        auth:
            options.auth === "none"
                ? { mode: "none" }
                : options.auth === "token"
                  ? { mode: "token", token: WEB_TOKEN }
                  : { mode: "oauth2", oauth2 },
        basePath,
    });
    const calls = { hello: 0, overview: 0, preferences: 0 };
    const channels = new ControlTransportServer({
        listeners: [new ControlWebSocketListener({ assetDirectory, basePath, http, sessions })],
        routes: { hosts: () => createRouteHosts(calls), onChange: () => () => undefined },
    });

    let protectedResource: McpOAuthProtectedResource | undefined;
    let uninstallFlow: (() => void) | undefined;
    if (options.auth === "oauth2") {
        protectedResource = new McpOAuthProtectedResource(oauth2, origin, storage, {
            trustProxy: true,
        });
        const flow = new ControlWebOAuthFlow({
            basePath,
            config: oauth2,
            ownsProvider: true,
            protectedResource,
            publicBaseUrl,
            sessions,
        });
        http.installOAuth(protectedResource);
        await flow.warmup();
        uninstallFlow = flow.install(http);
    }

    const close = () =>
        cleanupInOrder(
            () => channels.close(),
            () => uninstallFlow?.(),
            () => http.stop(),
            () => rm(storage, { force: true, recursive: true }),
        );
    try {
        await channels.start();
    } catch (error) {
        try {
            await close();
        } catch (cleanupError) {
            throw new AggregateError(
                [error, cleanupError],
                "Browser runtime startup and cleanup both failed.",
            );
        }
        throw error;
    }

    return { approvals: protectedResource?.approvals, basePath, calls, close, origin };
}

async function buildBrowserAssets(outputDirectory: string): Promise<void> {
    const require = createRequire(new URL("../../../../../web/package.json", import.meta.url));
    const viteModule = (await import(pathToFileURL(require.resolve("vite")).href)) as {
        build(options: {
            build: { emptyOutDir: boolean; outDir: string };
            logLevel: "silent";
            root: string;
        }): Promise<unknown>;
    };
    await viteModule.build({
        build: { emptyOutDir: true, outDir: outputDirectory },
        logLevel: "silent",
        root: fileURLToPath(new URL("../../../../../web/", import.meta.url)),
    });
}

function createRouteHosts(calls: {
    hello: number;
    overview: number;
    preferences: number;
}): readonly ControlHostDefinition[] {
    const emptyPrefs: JsonValue = {
        hiddenContexts: {},
        orderByWorkspace: {},
        titles: {},
        version: 1,
        workspaceOrder: [],
    };
    const staticResponses: Record<string, () => JsonValue> = {
        "/control/server:status": () => ({ instanceCount: 0, ok: true, pid: process.pid }),
        "/control/server:ping": () => ({ pong: true }),
        "/config:snapshot": () => ({ revision: 0, view: { restartControlRequired: false } }),
        "/instances:snapshot": () => ({ instances: [], revision: 0 }),
        "/contexts:snapshot": () => ({ contexts: [], revision: 0 }),
        "/control/auth:status": () => ({ authMode: "none", running: false }),
        "/extensions:snapshot": () => ({
            extensions: [],
            revision: 0,
            tuiPages: [],
            tuiSupported: true,
            webApplications: [],
            webPages: [],
            webSupported: true,
        }),
        "/extensions/artifact:snapshot": () => ({ lastSeq: 0, shares: [], transfers: [] }),
        "/extensions/comment/message:preferences": () => {
            calls.preferences += 1;
            return emptyPrefs;
        },
        "/extensions/comment/message:updatePreferences": () => emptyPrefs,
        "/control/overview:get": () => {
            calls.overview += 1;
            return {
                activity: [],
                alerts: [],
                controller: { pid: process.pid, uptimeSeconds: 1 },
                counts: {
                    activeTodos: 0,
                    failedCalls24h: 0,
                    instancesAttention: 0,
                    instancesCritical: 0,
                    instancesReady: 0,
                    instancesTotal: 0,
                    pendingApprovals: 0,
                },
                generatedAt: new Date().toISOString(),
                health: "healthy",
                instances: [],
                todos: [],
            };
        },
    };
    return [
        {
            host: "@control",
            ports: [
                {
                    name: "server",
                    operations: [
                        {
                            name: "hello",
                            handle: () => {
                                calls.hello += 1;
                                return {
                                    capabilities: ["request", "stream", "streamResume"],
                                    protocolVersion: CONTROL_PROTOCOL_VERSION,
                                };
                            },
                        },
                    ],
                },
                {
                    name: "mcp",
                    operations: [{ name: "status", handle: () => ({ running: false }) }],
                },
                {
                    name: "object",
                    operations: [
                        {
                            name: "invoke",
                            handle: (incoming) => {
                                const req = (incoming.payload ?? {}) as {
                                    method: string;
                                    path: string;
                                };
                                const key = `${req.path}:${req.method}`;
                                const handler = staticResponses[key];
                                if (!handler) throw new Error(`Unexpected object invoke: ${key}`);
                                return handler();
                            },
                        },
                    ],
                },
            ],
        },
    ];
}

interface GuardedPage extends Page {
    __browserFailures: string[];
    __browserResponses: string[];
}

async function guardedPage(browser: Browser): Promise<GuardedPage> {
    const page = (await (await browser.newContext()).newPage()) as GuardedPage;
    page.__browserFailures = [];
    page.__browserResponses = [];
    page.on("console", (m) => {
        if (m.type() === "error") {
            const loc = m.location();
            page.__browserFailures.push(
                `console: ${m.text()} ${loc.url}:${loc.lineNumber}:${loc.columnNumber}`,
            );
        }
    });
    page.on("pageerror", (e) => page.__browserFailures.push(`pageerror: ${e.message}`));
    page.on("requestfailed", (r) =>
        page.__browserFailures.push(
            `requestfailed: ${r.method()} ${r.url()} ${r.failure()?.errorText ?? ""}`,
        ),
    );
    page.on("response", (r) =>
        page.__browserResponses.push(`${r.request().method()} ${r.status()} ${r.url()}`),
    );
    return page;
}

const assertPageHealthy = (page: GuardedPage) =>
    assert.deepEqual(page.__browserFailures, [], page.__browserResponses.join("\n"));

async function assertOverview(page: Page, calls: { overview: number }): Promise<void> {
    try {
        await page.getByRole("heading", { name: "Overview" }).waitFor({
            state: "visible",
            timeout: 5_000,
        });
    } catch (error) {
        const failures = (page as GuardedPage).__browserFailures ?? [];
        const responses = (page as GuardedPage).__browserResponses ?? [];
        const body = await page
            .locator("body")
            .innerText()
            .catch(() => "<body unavailable>");
        throw new Error(
            `WebUI did not render Overview. url=${page.url()} body=${JSON.stringify(body)} failures=${JSON.stringify(failures)} responses=${JSON.stringify(responses)}`,
            { cause: error },
        );
    }
    await page
        .getByText("Checking session…")
        .waitFor({ state: "detached" })
        .catch(() => undefined);
    const deadline = Date.now() + 5_000;
    while (calls.overview === 0 && Date.now() < deadline) await page.waitForTimeout(25);
    assert.equal(calls.overview > 0, true, "the SPA must load the real Overview read model");
}

async function approveBrowserFlow(
    page: Page,
    approvals: McpOAuthApprovalService,
    expectedReturnUrl: string,
): Promise<Set<"authorization" | "registration">> {
    const approvedIds = new Set<string>();
    const kinds = new Set<"authorization" | "registration">();
    let sawInteraction = false;
    const deadline = Date.now() + 20_000;

    while (Date.now() < deadline) {
        if (page.url().includes("/interaction/")) sawInteraction = true;
        for (const approval of await approvals.list()) {
            if (approval.status !== "pending" || approvedIds.has(approval.approvalId)) continue;
            await approvals.decide(approval.approvalId, "approve", "web");
            approvedIds.add(approval.approvalId);
            kinds.add(approval.kind);
        }
        if (
            page.url() === expectedReturnUrl &&
            (await page
                .getByRole("heading", { name: "Overview" })
                .isVisible()
                .catch(() => false))
        ) {
            assert.equal(
                sawInteraction,
                true,
                "the SPA must actually navigate through the OAuth interaction page",
            );
            return kinds;
        }
        await page.waitForTimeout(100);
    }
    throw new Error(
        `Web OAuth browser flow did not return to ${expectedReturnUrl}; current URL is ${page.url()}`,
    );
}
