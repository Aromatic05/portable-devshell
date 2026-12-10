import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_BASE_PATH = "/web/extensions/agent";
const STARTUP_TIMEOUT_MS = 45_000;

export interface PiWebServerOptions {
    adaptExtensionPath?: string;
    basePath?: string;
    piSdkEntrypoint?: string;
    webRoot?: string;
}

export class PiWebServer {
    readonly #basePath: string;
    readonly #child: ChildProcess;
    readonly upstream: URL;

    private constructor(options: {
        basePath: string;
        child: ChildProcess;
        upstream: URL;
    }) {
        this.#basePath = options.basePath;
        this.#child = options.child;
        this.upstream = options.upstream;
    }

    static resolveDefaultWebRoot(): string {
        const here = dirname(fileURLToPath(import.meta.url));
        const candidates = [
            resolve(here, "../../../../../web"),
            resolve(here, "../../../../web"),
        ];
        for (const candidate of candidates) {
            if (existsSync(join(candidate, "package.json"))) {
                return candidate;
            }
        }
        return candidates[0]!;
    }

    static resolveDefaultAdaptExtensionPath(): string | undefined {
        const here = dirname(fileURLToPath(import.meta.url));
        const jsPath = resolve(here, "../adapt/index.js");
        if (existsSync(jsPath)) return jsPath;
        const tsPath = resolve(here, "../adapt/index.ts");
        if (existsSync(tsPath)) return tsPath;
        return undefined;
    }

    static async start(options: PiWebServerOptions = {}): Promise<PiWebServer> {
        const basePath = normalizeBasePath(options.basePath ?? DEFAULT_BASE_PATH);
        const webRoot = options.webRoot ?? PiWebServer.resolveDefaultWebRoot();
        const standaloneServer = join(webRoot, ".next", "standalone", "server.js");
        const nextBin = join(webRoot, "node_modules", "next", "dist", "bin", "next");

        const port = await allocateLoopbackPort();
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            HOSTNAME: "127.0.0.1",
            PORT: String(port),
            PI_WEB_BASE_PATH: basePath,
            PI_WEB_TRUST_PROXY: "1",
            PI_WEB_NO_OPEN: "1",
            PI_WEB_SKIP_VERSION_CHECK: "1",
            ...(options.adaptExtensionPath
                ? { DEVSHELL_PI_ADAPT_EXTENSION: options.adaptExtensionPath }
                : {}),
            ...(options.piSdkEntrypoint
                ? { PORTABLE_DEVSHELL_PI_SDK_ENTRYPOINT: options.piSdkEntrypoint }
                : {}),
        };
        delete env.PI_WEB_PASSWORD;

        let command: string;
        let args: string[];
        let cwd: string;
        if (existsSync(standaloneServer)) {
            command = process.execPath;
            args = [standaloneServer];
            cwd = dirname(standaloneServer);
        } else if (existsSync(nextBin)) {
            command = process.execPath;
            args = [nextBin, "start", "-H", "127.0.0.1", "-p", String(port)];
            cwd = webRoot;
        } else {
            throw new Error(
                `Vendored Pi Web is not built at ${webRoot}. Run "npm install && PI_WEB_BASE_PATH=${basePath} npm run build" in ${webRoot}.`,
            );
        }

        const child = spawn(command, args, {
            cwd,
            env,
            stdio: ["ignore", "pipe", "pipe"],
        });

        let stderrTail = "";
        child.stderr?.on("data", (chunk: Buffer) => {
            stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
        });

        const upstream = new URL(
            `http://127.0.0.1:${port}${basePath === "/" ? "/" : `${basePath}/`}`,
        );
        const probeUrl = new URL(
            `http://127.0.0.1:${port}${basePath === "/" ? "" : basePath}/api/home`,
        );

        try {
            await waitForReady(child, probeUrl, () => stderrTail);
        } catch (error) {
            child.kill("SIGTERM");
            throw error;
        }

        return new PiWebServer({ basePath, child, upstream });
    }

    get basePath(): string {
        return this.#basePath;
    }

    isAlive(): boolean {
        return this.#child.exitCode === null && !this.#child.killed;
    }

    async stop(): Promise<void> {
        if (!this.isAlive()) return;
        await new Promise<void>((resolveStop) => {
            const timer = setTimeout(() => {
                this.#child.kill("SIGKILL");
                resolveStop();
            }, 5_000);
            timer.unref();
            this.#child.once("exit", () => {
                clearTimeout(timer);
                resolveStop();
            });
            this.#child.kill("SIGTERM");
        });
    }
}

function normalizeBasePath(value: string): string {
    const trimmed = value.trim();
    if (!trimmed || trimmed === "/") return "/";
    const leading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
    return leading.replace(/\/+$/u, "");
}

async function allocateLoopbackPort(): Promise<number> {
    return await new Promise<number>((resolvePort, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (typeof address !== "object" || address === null) {
                server.close();
                reject(new Error("Failed to allocate loopback port for Pi Web."));
                return;
            }
            const { port } = address;
            server.close((error) => {
                if (error) reject(error);
                else resolvePort(port);
            });
        });
    });
}

async function waitForReady(
    child: ChildProcess,
    probeUrl: URL,
    readStderr: () => string,
): Promise<void> {
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new Error(
                `Vendored Pi Web exited early (code ${child.exitCode}): ${readStderr().trim()}`,
            );
        }
        try {
            const response = await fetch(probeUrl, {
                signal: AbortSignal.timeout(2_000),
            });
            if (response.ok) return;
        } catch {
            // Still booting
        }
        await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(
        `Vendored Pi Web did not become ready within ${STARTUP_TIMEOUT_MS}ms: ${readStderr().trim()}`,
    );
}
