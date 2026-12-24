import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type {
    ExtensionManagedProcess,
    ExtensionProcessCapability,
    ExtensionProcessExit,
} from "@portable-devshell/extension/process";

import {
    AGENT_PROVIDER_HOST_MODULE_ROOT_ENV,
    AGENT_PROVIDER_MODULE_ROOT_ENV,
    resolveAgentHostModuleRoot,
} from "../../AgentProviderModuleResolver.js";
import { PI_SDK_ENTRYPOINT_ENV } from "../runtime/Provider.js";
import { ensureExtractedPiWebStandalone, PI_WEB_ARCHIVE_FILENAME } from "./PiWebArchive.js";

export { PI_WEB_ARCHIVE_FILENAME };

const DEFAULT_BASE_PATH = "/web/extensions/agent";
const STARTUP_TIMEOUT_MS = 45_000;
const STOP_GRACE_MS = 5_000;
const STDERR_TAIL_LIMIT = 4096;

export interface PiWebServerOptions {
    adaptExtensionPath?: string;
    basePath?: string;
    cacheDirectory?: string;
    hostModuleRoot?: string;
    piSdkEntrypoint?: string;
    processes: ExtensionProcessCapability;
    providerModuleRoot?: string;
    startupTimeoutMs?: number;
    stopGraceMs?: number;
    webRoot?: string;
}

export class PiWebServer {
    readonly #basePath: string;
    readonly #closed: Promise<ExtensionProcessExit>;
    readonly #gatewayToken: string;
    readonly #proc: ExtensionManagedProcess;
    readonly #stopGraceMs: number;
    #exited: boolean;
    #stopping?: Promise<void>;
    readonly upstream: URL;

    private constructor(options: {
        basePath: string;
        closed: Promise<ExtensionProcessExit>;
        gatewayToken: string;
        initialExit: ExtensionProcessExit | undefined;
        proc: ExtensionManagedProcess;
        stopGraceMs: number;
        upstream: URL;
    }) {
        this.#basePath = options.basePath;
        this.#closed = options.closed;
        this.#gatewayToken = options.gatewayToken;
        this.#proc = options.proc;
        this.#stopGraceMs = options.stopGraceMs;
        this.#exited = options.initialExit !== undefined;
        this.upstream = options.upstream;
        void this.#closed.then(() => {
            this.#exited = true;
        });
    }

    static resolveDefaultWebRoot(): string {
        const here = dirname(fileURLToPath(import.meta.url));
        const candidates = [resolve(here, "../../../../web"), resolve(here, "../../../../../web")];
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

    static resolveProviderModuleResolverPath(): string {
        const source = fileURLToPath(import.meta.url);
        return fileURLToPath(
            new URL(
                source.endsWith(".ts")
                    ? "../../AgentProviderModuleResolver.ts"
                    : "../../AgentProviderModuleResolver.js",
                import.meta.url,
            ),
        );
    }

    static async start(options: PiWebServerOptions): Promise<PiWebServer> {
        const basePath = normalizeBasePath(options.basePath ?? DEFAULT_BASE_PATH);
        const webRoot = options.webRoot ?? PiWebServer.resolveDefaultWebRoot();
        const defaultStandaloneDir = join(webRoot, ".next", "standalone");
        const defaultStandaloneServer = join(defaultStandaloneDir, "server.js");
        const archivePath = join(webRoot, PI_WEB_ARCHIVE_FILENAME);
        const nextBin = join(webRoot, "node_modules", "next", "dist", "bin", "next");

        let standaloneDir = defaultStandaloneDir;
        let standaloneServer = defaultStandaloneServer;
        let useStandalone = false;
        if (existsSync(defaultStandaloneServer)) {
            useStandalone = true;
        } else if (existsSync(archivePath)) {
            const cacheRoot = options.cacheDirectory ?? join(webRoot, ".next", "standalone-cache");
            standaloneDir = await ensureExtractedPiWebStandalone({
                archivePath,
                cacheRoot,
            });
            standaloneServer = join(standaloneDir, "server.js");
            useStandalone = true;
        }

        const port = await allocateLoopbackPort();
        const gatewayToken = randomBytes(32).toString("hex");
        const hostModuleRoot = options.hostModuleRoot ?? resolveAgentHostModuleRoot();
        const providerModuleRoot = resolveProviderModuleRoot(
            options.providerModuleRoot,
            webRoot,
            standaloneDir,
        );
        const piSdkEntrypoint = resolvePiSdkEntrypoint(
            options.piSdkEntrypoint,
            providerModuleRoot,
            webRoot,
            standaloneDir,
        );
        const devshellHome = process.env.PORTABLE_DEVSHELL_HOME?.trim();
        const devshellCliBin =
            process.env.DEVSHELL_CLI_BIN?.trim() || process.env.DEVSHELL_COMMAND?.trim();

        const environment: Record<string, string> = {
            HOSTNAME: "127.0.0.1",
            PORT: String(port),
            PI_WEB_BASE_PATH: basePath,
            PI_WEB_GATEWAY_TOKEN: gatewayToken,
            PI_WEB_TRUST_PROXY: "1",
            PI_WEB_NO_OPEN: "1",
            PI_WEB_SKIP_VERSION_CHECK: "1",
            // Override any inherited PI_WEB_PASSWORD from Control so embedded
            // Pi Web does not activate its standalone login wall.
            PI_WEB_PASSWORD: "",
            [AGENT_PROVIDER_MODULE_ROOT_ENV]: providerModuleRoot,
            ...(hostModuleRoot !== undefined && hostModuleRoot.length > 0
                ? { [AGENT_PROVIDER_HOST_MODULE_ROOT_ENV]: hostModuleRoot }
                : {}),
            ...(options.adaptExtensionPath
                ? { DEVSHELL_PI_ADAPT_EXTENSION: options.adaptExtensionPath }
                : {}),
            ...(piSdkEntrypoint ? { [PI_SDK_ENTRYPOINT_ENV]: piSdkEntrypoint } : {}),
            ...(devshellHome ? { PORTABLE_DEVSHELL_HOME: devshellHome } : {}),
            ...(devshellCliBin ? { DEVSHELL_CLI_BIN: devshellCliBin } : {}),
        };

        const resolverPath = PiWebServer.resolveProviderModuleResolverPath();
        const resolverArgs = existsSync(resolverPath)
            ? [`--import=${pathToFileURL(resolverPath).href}`]
            : [];

        let command: string;
        let args: string[];
        let cwd: string;
        if (useStandalone) {
            command = process.execPath;
            args = [...resolverArgs, standaloneServer];
            cwd = standaloneDir;
        } else if (existsSync(nextBin)) {
            command = process.execPath;
            args = [...resolverArgs, nextBin, "start", "-H", "127.0.0.1", "-p", String(port)];
            cwd = webRoot;
        } else {
            throw new Error(
                `Vendored Pi Web is not built at ${webRoot}. Run "npm install && PI_WEB_BASE_PATH=${basePath} npm run build" in ${webRoot}.`,
            );
        }

        const proc = await options.processes.start({
            args,
            command,
            cwd,
            environment,
        });

        let stderrTail = "";
        const unsubscribeStderr = proc.onStderr((chunk) => {
            stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
        });

        let exit: ExtensionProcessExit | undefined;
        const closed = proc.closed.then(
            (result) => {
                exit = result;
                unsubscribeStderr();
                return result;
            },
            () => {
                exit = {};
                unsubscribeStderr();
                return {} as ExtensionProcessExit;
            },
        );

        const upstream = new URL(
            `http://devshell:${gatewayToken}@127.0.0.1:${port}${basePath === "/" ? "/" : `${basePath}/`}`,
        );
        const probeUrl = new URL(
            `http://127.0.0.1:${port}${basePath === "/" ? "" : basePath}/api/home`,
        );

        const startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
        const stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;

        try {
            await waitForReady({
                closed,
                gatewayToken,
                getExit: () => exit,
                probeUrl,
                readStderr: () => stderrTail,
                timeoutMs: startupTimeoutMs,
            });
        } catch (error) {
            await terminateProcess(proc, closed, stopGraceMs).catch(() => undefined);
            unsubscribeStderr();
            throw error;
        }

        return new PiWebServer({
            basePath,
            closed,
            gatewayToken,
            initialExit: exit,
            proc,
            stopGraceMs,
            upstream,
        });
    }

    get basePath(): string {
        return this.#basePath;
    }

    get gatewayToken(): string {
        return this.#gatewayToken;
    }

    isAlive(): boolean {
        return !this.#exited;
    }

    async stop(): Promise<void> {
        if (this.#exited) return;
        this.#stopping ??= terminateProcess(this.#proc, this.#closed, this.#stopGraceMs).finally(
            () => {
                this.#exited = true;
            },
        );
        await this.#stopping;
    }
}

function normalizeBasePath(value: string): string {
    const trimmed = value.trim();
    if (!trimmed || trimmed === "/") return "/";
    const leading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
    return leading.replace(/\/+$/u, "");
}

function resolveProviderModuleRoot(
    explicit: string | undefined,
    webRoot: string,
    standaloneDir: string,
): string {
    if (explicit && explicit.trim().length > 0) return explicit.trim();
    if (existsSync(join(webRoot, "node_modules"))) return webRoot;
    if (existsSync(join(standaloneDir, "node_modules"))) return standaloneDir;
    return webRoot;
}

function resolvePiSdkEntrypoint(
    explicit: string | undefined,
    providerModuleRoot: string,
    webRoot: string,
    standaloneDir: string,
): string | undefined {
    if (explicit && explicit.trim().length > 0) return explicit.trim();
    const configured = process.env[PI_SDK_ENTRYPOINT_ENV]?.trim();
    if (configured && existsSync(configured)) return configured;
    const candidates = [
        join(
            providerModuleRoot,
            "node_modules",
            "@earendil-works",
            "pi-coding-agent",
            "dist",
            "index.js",
        ),
        join(webRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"),
        join(
            standaloneDir,
            "node_modules",
            "@earendil-works",
            "pi-coding-agent",
            "dist",
            "index.js",
        ),
    ];
    for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
    }
    return undefined;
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

async function waitForReady(options: {
    closed: Promise<ExtensionProcessExit>;
    gatewayToken: string;
    getExit: () => ExtensionProcessExit | undefined;
    probeUrl: URL;
    readStderr: () => string;
    timeoutMs: number;
}): Promise<void> {
    const deadline = Date.now() + options.timeoutMs;
    while (Date.now() < deadline) {
        const exited = options.getExit();
        if (exited !== undefined) {
            throw new Error(
                `Vendored Pi Web exited early (${formatExit(exited)}): ${options.readStderr().trim()}`,
            );
        }
        try {
            const remaining = Math.max(1, deadline - Date.now());
            const response = await fetch(options.probeUrl, {
                headers: { "x-devshell-gateway-token": options.gatewayToken },
                signal: AbortSignal.timeout(Math.min(2_000, remaining)),
            });
            if (response.ok) return;
        } catch {
            // Still booting
        }
        const exitedAfterProbe = options.getExit();
        if (exitedAfterProbe !== undefined) {
            throw new Error(
                `Vendored Pi Web exited early (${formatExit(exitedAfterProbe)}): ${options.readStderr().trim()}`,
            );
        }
        const delay = Math.min(250, Math.max(0, deadline - Date.now()));
        if (delay > 0) {
            await settlesWithin(options.closed, delay);
        }
    }
    const finalExit = options.getExit();
    if (finalExit !== undefined) {
        throw new Error(
            `Vendored Pi Web exited early (${formatExit(finalExit)}): ${options.readStderr().trim()}`,
        );
    }
    throw new Error(
        `Vendored Pi Web did not become ready within ${options.timeoutMs}ms: ${options.readStderr().trim()}`,
    );
}

async function terminateProcess(
    proc: ExtensionManagedProcess,
    closed: Promise<ExtensionProcessExit>,
    graceMs: number,
): Promise<void> {
    const termRequest = proc.terminate("SIGTERM").catch(() => undefined);
    if (await settlesWithin(closed, graceMs)) {
        await settlesWithin(termRequest, 100);
        return;
    }
    const killRequest = proc.terminate("SIGKILL").catch(() => undefined);
    await settlesWithin(closed, graceMs);
    await settlesWithin(killRequest, 100);
}

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            promise.then(() => true),
            new Promise<boolean>((resolveTimeout) => {
                timer = setTimeout(() => resolveTimeout(false), timeoutMs);
                timer.unref();
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

function formatExit(exit: ExtensionProcessExit): string {
    if (exit.code !== undefined) return `code ${exit.code}`;
    if (exit.signal !== undefined) return `signal ${exit.signal}`;
    return "unknown";
}
