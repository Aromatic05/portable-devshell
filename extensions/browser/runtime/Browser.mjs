import { randomUUID } from "node:crypto";
import { execFile as nodeExecFile } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { listFiles } from "./Files.mjs";
import { attachBrowser } from "./Attached.mjs";
import { assertSafeUrl } from "./UrlGuard.mjs";

const BLOCKED_CLI_SUBCOMMANDS = new Set([
    "attach",
    "detach",
    "open",
    "close",
    "close-all",
    "kill-all",
    "show",
    "install",
    "delete-data",
    "run-code",
    "upload",
    "state-save",
    "state-load",
]);

function isSafeFilename(filename) {
    return (
        typeof filename === "string" &&
        filename.length > 0 &&
        !filename.includes("/") &&
        !filename.includes("\\") &&
        !filename.includes("\0") &&
        !filename.startsWith("-") &&
        filename !== "." &&
        filename !== ".." &&
        !filename.includes("..")
    );
}

function validateNonNegativeIntIndex(raw, label) {
    const num = typeof raw === "number" ? raw : /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(num) || num < 0) {
        throw new Error(`${label} index must be a non-negative integer.`);
    }
    return num;
}

function validateCliArgs(argv) {
    if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== "string") {
        throw new Error("Browser CLI command requires a subcommand.");
    }
    if (
        BLOCKED_CLI_SUBCOMMANDS.has(argv[0]) ||
        argv.some((arg) => /^(?:-s(?:=|$)|--session(?:=|$)|--all(?:=|$))/.test(arg))
    ) {
        throw new Error(`Browser command "${argv[0]}" is not permitted.`);
    }
    for (let i = 1; i < argv.length; i += 1) {
        const token = argv[i];
        if (token === "--") break;
        if (
            token === "-o" ||
            token.startsWith("-o") ||
            token === "--output" ||
            token.startsWith("--output=")
        ) {
            throw new Error(`Browser CLI flag "${token}" is not permitted.`);
        }
        if (token === "--filename") {
            const next = argv[i + 1];
            if (!isSafeFilename(next)) {
                throw new Error(
                    'Browser CLI option "--filename" must be a safe file name without path separators.',
                );
            }
            i += 1;
            continue;
        }
        if (token.startsWith("--filename=")) {
            const value = token.slice("--filename=".length);
            if (!isSafeFilename(value)) {
                throw new Error(
                    'Browser CLI option "--filename" must be a safe file name without path separators.',
                );
            }
        }
    }
    if ((argv[0] === "tab-select" || argv[0] === "tab-close") && argv[1] !== undefined) {
        validateNonNegativeIntIndex(argv[1], argv[0]);
    }
}

/** Shares a managed or user-owned Chromium browser with the official CLI. */
export class Browser {
    #browser;
    #context;
    #page;
    #casting = false;
    #castPage;
    #attached = false;
    #view = Promise.resolve();
    #name = "devshell-browser-" + randomUUID();
    #closing = false;
    #allowPrivateHosts = [];
    #activeChildren = new Set();
    #loadChromium;
    #execFile;
    #lookup;

    constructor(root, profile, output, options = {}) {
        this.root = root;
        this.profile = profile;
        this.output = output;
        this.cliDir = join(profile, "cli");
        this.#loadChromium =
            options.loadChromium ??
            (async () => {
                const { chromium } = await import("./node_modules/playwright/index.mjs");
                return chromium;
            });
        this.#execFile = options.execFile ?? nodeExecFile;
        this.#lookup = options.lookup;
    }

    async probe() {
        process.env.PLAYWRIGHT_BROWSERS_PATH = join(this.root, "browsers");
        const chromium = await this.#loadChromium();
        const browser = await chromium.launch({ headless: true });
        try {
            return { version: browser.version() };
        } finally {
            await browser.close();
        }
    }

    files() {
        return listFiles(this.cliDir);
    }

    async removeProfile() {
        if (this.#context) throw new Error("Close the browser before deleting its profile.");
        await rm(this.profile, { recursive: true, force: true });
        return null;
    }

    async open({ credentials = "", source = { kind: "managed" }, allowPrivateHosts = [] } = {}) {
        await mkdir(this.cliDir, { recursive: true });
        this.#attached = source.kind === "extension";
        this.#allowPrivateHosts = Array.isArray(allowPrivateHosts)
            ? allowPrivateHosts.filter((item) => typeof item === "string")
            : [];
        process.env.PLAYWRIGHT_BROWSERS_PATH = join(this.root, "browsers");
        // Keep CLI metadata in the DevShell profile where possible. On Windows,
        // Playwright also uses LOCALAPPDATA to find the user's actual browser.
        process.env.XDG_CACHE_HOME = join(this.profile, "cache");
        if (!this.#attached || process.platform !== "win32")
            process.env.LOCALAPPDATA = join(this.profile, "cache");
        const chromium = await this.#loadChromium();
        const secretFile = join(this.cliDir, ".credentials-" + randomUUID());
        let attachedCli = false;
        try {
            const env = { ...process.env };
            delete env.PLAYWRIGHT_MCP_SECRETS_FILE;
            if (credentials) {
                await writeFile(secretFile, credentials, { mode: 0o600, flag: "wx" });
                env.PLAYWRIGHT_MCP_SECRETS_FILE = secretFile;
            }
            if (this.#attached) {
                this.#browser = await attachBrowser(
                    chromium,
                    source,
                    this.#name,
                    this.#executeCli.bind(this),
                    env,
                );
                attachedCli = true;
                this.#context = this.#browser.contexts()[0];
                if (!this.#context)
                    throw new Error("The attached browser has no accessible context.");
            } else {
                this.#context = await chromium.launchPersistentContext(
                    join(this.profile, "chromium"),
                    { headless: true, viewport: { width: 1280, height: 800 } },
                );
                this.#browser = this.#context.browser();
                const bound = await this.#browser.bind(this.#name);
                await this.#cli(["attach", "--endpoint=" + bound.endpoint], env);
                attachedCli = true;
            }
            this.#page = this.#context.pages()[0] ?? (await this.#context.newPage());
        } catch (error) {
            if (this.#attached) await this.#browser?.close().catch(() => {});
            else await this.#context?.close().catch(() => {});
            if (attachedCli) await this.#cli(["detach"], process.env, 3000).catch(() => {});
            this.#page = undefined;
            this.#context = undefined;
            this.#browser = undefined;
            throw error;
        } finally {
            await rm(secretFile, { force: true });
        }
        this.#browser.on("disconnected", () => {
            if (!this.#closing) this.output.disconnected();
        });
        const observePage = (page) => {
            if (!this.#page)
                void this.#select(page).catch((error) =>
                    console.error("Browser tab: " + error.message),
                );
            page.on("close", () => {
                if (!this.#closing && this.#page === page)
                    void this.#select(
                        this.#context
                            .pages()
                            .find((candidate) => candidate !== page && !candidate.isClosed()),
                    ).catch((error) => console.error("Browser tab: " + error.message));
            });
            page.on("download", (download) => {
                void (async () => {
                    const dir = join(this.cliDir, "downloads");
                    await mkdir(dir, { recursive: true });
                    const name = download.suggestedFilename().split(/[\\/]/).pop() || "download";
                    await download.saveAs(join(dir, randomUUID() + "-" + name));
                })().catch((error) => console.error("Browser download: " + error.message));
            });
        };
        this.#context.pages().forEach(observePage);
        this.#context.on("page", observePage);
        this.#context.on("response", (response) => {
            this.output.message({
                event: "request",
                method: response.request().method(),
                url: response.url(),
                status: response.status(),
            });
        });
        return this.state();
    }

    #executeCli(argv, env = process.env, timeout = 120000) {
        return new Promise((resolve, reject) => {
            let child;
            const onDone = (error, stdout, stderr) => {
                if (child) this.#activeChildren.delete(child);
                if (error) {
                    reject(
                        new Error(
                            "Playwright CLI failed: " +
                                (stderr ||
                                    stdout ||
                                    String(error.code ?? error.message ?? "unknown error")),
                        ),
                    );
                    return;
                }
                resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
            };
            child = this.#execFile(
                process.execPath,
                [
                    join(this.root, "node_modules", "@playwright", "cli", "playwright-cli.js"),
                    "-s=" + this.#name,
                    ...argv,
                ],
                { cwd: this.cliDir, env, timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
                onDone,
            );
            if (child) this.#activeChildren.add(child);
        });
    }

    async #cli(argv, env = process.env, timeout = 120000) {
        const { stdout, stderr } = await this.#executeCli(argv, env, timeout);
        return stdout + stderr;
    }

    async cli(argv) {
        validateCliArgs(argv);
        if (argv[0] === "goto") {
            const urlArg = argv[1];
            if (typeof urlArg !== "string" || urlArg.length === 0) {
                throw new Error("goto requires an http(s) URL.");
            }
            await assertSafeUrl(urlArg, {
                allowPrivateHosts: this.#allowPrivateHosts,
                lookup: this.#lookup,
            });
        } else if (argv[0] === "tab-new") {
            const urlArg = argv.slice(1).find((token) => !token.startsWith("-"));
            if (urlArg !== undefined) {
                await assertSafeUrl(urlArg, {
                    allowPrivateHosts: this.#allowPrivateHosts,
                    lookup: this.#lookup,
                });
            }
        }
        const before = this.#context.pages().length;
        const result = await this.#cli(argv);
        if (before === this.#context.pages().length && !argv[0]?.startsWith("tab-")) return result;
        // The Playwright CLI owns tab selection; use the corresponding tab for the Viewer.
        const selected = await this.#cli(["tab-list"]);
        const match = selected.match(/^\s*-\s*(\d+):\s*\(current\)/m);
        const page = this.#context.pages()[Number(match?.[1] ?? 0)];
        if (page !== this.#page) await this.#select(page);
        return result;
    }

    async state() {
        const pages = this.#context.pages();
        return {
            tabs: await Promise.all(
                pages.map(async (page, index) => ({
                    index,
                    url: page.url(),
                    title: await page.title(),
                })),
            ),
            active: pages.indexOf(this.#page),
        };
    }

    async renderExtract(args) {
        if (!this.#context) throw new Error("Open the browser first.");
        const url = typeof args?.url === "string" ? args.url : "";
        const allowPrivateHosts = Array.isArray(args?.allowPrivateHosts)
            ? args.allowPrivateHosts.filter((item) => typeof item === "string")
            : this.#allowPrivateHosts;
        await assertSafeUrl(url, {
            allowPrivateHosts,
            lookup: this.#lookup,
        });
        const timeoutMs = Number.isSafeInteger(args?.timeoutMs)
            ? Math.max(1000, Math.min(60000, args.timeoutMs))
            : 20000;
        const waitMs = Number.isSafeInteger(args?.waitMs)
            ? Math.max(0, Math.min(30000, args.waitMs))
            : 1200;

        process.env.PLAYWRIGHT_BROWSERS_PATH = join(this.root, "browsers");
        const chromium = await this.#loadChromium();
        const ephemeralBrowser = await chromium.launch({ headless: true });
        let ephemeralContext;
        let page;
        let blockedNavError;
        try {
            ephemeralContext = await ephemeralBrowser.newContext({
                acceptDownloads: false,
                viewport: { width: 1280, height: 800 },
            });
            await ephemeralContext.route("**/*", async (route) => {
                const request = route.request();
                const reqUrl = request.url();
                if (reqUrl === "about:blank") {
                    await route.continue();
                    return;
                }
                try {
                    await assertSafeUrl(reqUrl, {
                        allowPrivateHosts,
                        lookup: this.#lookup,
                    });
                    await route.continue();
                } catch (error) {
                    if (
                        !blockedNavError &&
                        typeof request.isNavigationRequest === "function" &&
                        request.isNavigationRequest()
                    ) {
                        blockedNavError = error instanceof Error ? error : new Error(String(error));
                    }
                    await route.abort("blockedbyclient");
                }
            });
            page = await ephemeralContext.newPage();
            let response;
            try {
                response = await page.goto(url, {
                    waitUntil: "domcontentloaded",
                    timeout: timeoutMs,
                });
            } catch (error) {
                if (blockedNavError) throw blockedNavError;
                throw error;
            }
            if (blockedNavError) throw blockedNavError;

            await page
                .waitForLoadState("networkidle", { timeout: Math.min(waitMs + 1500, timeoutMs) })
                .catch(() => {});
            if (waitMs > 0) {
                await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, 5000)));
            }
            if (blockedNavError) throw blockedNavError;

            const finalUrl = page.url();
            await assertSafeUrl(finalUrl, {
                allowPrivateHosts,
                lookup: this.#lookup,
            });
            const [title, html, text] = await Promise.all([
                page.title().catch(() => ""),
                page.content(),
                page.evaluate(() => globalThis.document?.body?.innerText ?? "").catch(() => ""),
            ]);
            const status = response?.status() ?? 200;
            return { finalUrl, title, html, text, status };
        } finally {
            await page?.close().catch(() => {});
            await ephemeralContext?.close().catch(() => {});
            await ephemeralBrowser.close().catch(() => {});
        }
    }

    #changeView(operation) {
        const next = this.#view.then(operation);
        this.#view = next.catch(() => undefined);
        return next;
    }

    #select(page) {
        return this.#changeView(async () => {
            this.#page = page && !page.isClosed() ? page : undefined;
            await this.#setCast(this.#casting);
        });
    }

    cast(enabled) {
        return this.#changeView(() => this.#setCast(enabled));
    }

    async #setCast(enabled) {
        this.#casting = enabled;
        const page = enabled && this.#page && !this.#page.isClosed() ? this.#page : undefined;
        if (page === this.#castPage) return null;
        const previous = this.#castPage;
        this.#castPage = undefined;
        if (previous && !previous.isClosed()) await previous.screencast.stop();
        if (page) {
            await page.screencast.start({
                quality: 75,
                size: { width: 1280, height: 800 },
                onFrame: (frame) => this.output.frame(frame),
            });
            this.#castPage = page;
        }
        return null;
    }

    async input(args) {
        const page = this.#page;
        if (!["tab", "newTab", "closeTab"].includes(args.type) && (!page || page.isClosed()))
            throw new Error("Select a browser tab first.");
        switch (args.type) {
            case "move":
                await page.mouse.move(args.x, args.y);
                break;
            case "down":
                await page.mouse.move(args.x, args.y);
                await page.mouse.down({ button: args.button });
                break;
            case "up":
                await page.mouse.move(args.x, args.y);
                await page.mouse.up({ button: args.button });
                break;
            case "wheel":
                await page.mouse.wheel(args.dx, args.dy);
                break;
            case "keyDown":
                await page.keyboard.down(args.key);
                break;
            case "keyUp":
                await page.keyboard.up(args.key);
                break;
            case "text":
                await page.keyboard.insertText(args.text);
                break;
            case "tab": {
                const index = validateNonNegativeIntIndex(args.index, "tab-select");
                await this.#cli(["tab-select", String(index)]);
                await this.#select(this.#context.pages()[index]);
                break;
            }
            case "newTab":
                await this.cli(["tab-new"]);
                break;
            case "closeTab": {
                const index = validateNonNegativeIntIndex(args.index, "tab-close");
                await this.cli(["tab-close", String(index)]);
                break;
            }
            case "resize":
                if (this.#attached)
                    throw new Error("Resize the attached browser in its own window.");
                await page.setViewportSize({ width: args.width, height: args.height });
                break;
            default:
                throw new Error("Unknown browser input.");
        }
        return ["tab", "newTab", "closeTab"].includes(args.type) ? this.state() : null;
    }

    async close() {
        if (this.#closing) return;
        this.#closing = true;
        for (const child of [...this.#activeChildren]) {
            try {
                child.kill("SIGTERM");
            } catch {
                // Ignore already-exited child processes.
            }
        }
        this.#activeChildren.clear();
        try {
            await this.cast(false).catch(() => {});
            // Closing a connected Playwright client only disconnects that client.
            // The CLI owns the extension relay, never the user's browser context.
            if (this.#attached) await this.#browser?.close();
            else await this.#context?.close();
        } finally {
            try {
                if (this.#attached) await this.#cli(["detach"], process.env, 3000);
                else if (this.#context)
                    await this.#cli(["detach"], process.env, 3000).catch(() => {});
            } finally {
                this.#context = undefined;
                this.#browser = undefined;
            }
        }
    }
}
