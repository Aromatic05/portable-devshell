import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionCapabilities, ExtensionLogger } from "@portable-devshell/extension";

export type HarnessProcessCapability = NonNullable<ExtensionCapabilities["processes"]>;
export type HarnessSecretsCapability = NonNullable<ExtensionCapabilities["secrets"]>;
export type HarnessManagedProcess = Awaited<ReturnType<HarnessProcessCapability["start"]>>;
export type HarnessProcessExit = Awaited<HarnessManagedProcess["closed"]>;

export const DAEMON_ENTRY_ENV = "DEVSHELL_HARNESS_DAEMON_ENTRY";
export const WEB_DIST_ENV = "DEVSHELL_HARNESS_WEB_DIST";
export const GATEWAY_TOKEN_ENV = "DEVSHELL_HARNESS_GATEWAY_TOKEN";

const STARTUP_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 5_000;
const STDERR_TAIL_LIMIT = 4096;
const PROBE_INTERVAL_MS = 150;

const VAULT_SECRET_KEYS = [
    "AROMATIC_API_KEY",
    "AROMATIC_BASE_URL",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "GEMINI_API_KEY",
] as const;

const INHERITED_ENV_KEYS = [
    "PORTABLE_DEVSHELL_HOME",
    "XDG_RUNTIME_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "TMPDIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "SSH_AUTH_SOCK",
    "AROMATIC_API_KEY",
    "AROMATIC_BASE_URL",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "GEMINI_API_KEY",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GIT_SSH_COMMAND",
    "DEVSHELL_CONTROL_URL",
    "DEVSHELL_CONTROL_TOKEN",
    "SHELL",
    "USER",
    "LOGNAME",
    "TERM",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "PATH",
    "HOME",
] as const;

export type HarnessDaemonState = "stopped" | "starting" | "running" | "failed";

export interface HarnessDaemonStatus {
    readonly daemonEntrypoint: string;
    readonly lastError?: string;
    readonly lastExit?: HarnessProcessExit;
    readonly port?: number;
    readonly startedAt?: string;
    readonly state: HarnessDaemonState;
    readonly stateDirectory: string;
    readonly upstream?: string;
    readonly webDistDir: string;
}

export interface HarnessDaemonSupervisorOptions {
    readonly codeDirectory?: string;
    readonly daemonEntrypoint?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly logger?: ExtensionLogger;
    readonly processes: HarnessProcessCapability;
    readonly secrets?: HarnessSecretsCapability;
    readonly startupTimeoutMs?: number;
    readonly stateDirectory: string;
    readonly stopGraceMs?: number;
    readonly webDistDir?: string;
}

interface ManagedDaemonInstance {
    alive: boolean;
    readonly closed: Promise<HarnessProcessExit>;
    readonly gatewayToken: string;
    readonly port: number;
    readonly proc: HarnessManagedProcess;
    readonly startedAt: string;
    readonly upstream: URL;
}

export class HarnessDaemonSupervisor {
    readonly #codeDirectory?: string;
    readonly #daemonEntrypointOverride?: string;
    readonly #env: Readonly<Record<string, string | undefined>>;
    readonly #logger?: ExtensionLogger;
    readonly #processes: HarnessProcessCapability;
    readonly #secrets?: HarnessSecretsCapability;
    readonly #startupTimeoutMs: number;
    readonly #stateDirectory: string;
    readonly #stopGraceMs: number;
    readonly #webDistDirOverride?: string;

    #instance?: ManagedDaemonInstance;
    #lastError?: string;
    #lastExit?: HarnessProcessExit;
    #pendingStart?: Promise<URL>;
    #startAbort?: AbortController;
    #state: HarnessDaemonState = "stopped";
    #transition: Promise<void> = Promise.resolve();

    constructor(options: HarnessDaemonSupervisorOptions) {
        this.#codeDirectory = options.codeDirectory;
        this.#daemonEntrypointOverride = options.daemonEntrypoint;
        this.#env = options.env ?? process.env;
        this.#logger = options.logger;
        this.#processes = options.processes;
        this.#secrets = options.secrets;
        this.#startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
        this.#stateDirectory = options.stateDirectory;
        this.#stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
        this.#webDistDirOverride = options.webDistDir;
    }

    get upstream(): URL | undefined {
        return this.#instance?.alive ? this.#instance.upstream : undefined;
    }

    status(): HarnessDaemonStatus {
        const active = this.#instance?.alive ? this.#instance : undefined;
        return {
            daemonEntrypoint: this.#resolveDaemonEntrypoint(),
            ...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
            ...(this.#lastExit === undefined ? {} : { lastExit: this.#lastExit }),
            ...(active === undefined
                ? {}
                : {
                      port: active.port,
                      startedAt: active.startedAt,
                      upstream: `http://127.0.0.1:${active.port}/`,
                  }),
            state: this.#state,
            stateDirectory: this.#stateDirectory,
            webDistDir: this.#resolveWebDistDir(),
        };
    }

    async ensureUpstream(): Promise<URL> {
        if (this.#instance?.alive && this.#pendingStart === undefined) {
            return this.#instance.upstream;
        }
        if (this.#pendingStart !== undefined) {
            return await this.#pendingStart;
        }
        const pending = this.#enqueue(async () => {
            if (this.#instance?.alive) {
                return this.#instance.upstream;
            }
            const instance = await this.#startDaemon();
            return instance.upstream;
        });
        this.#pendingStart = pending;
        try {
            return await pending;
        } finally {
            if (this.#pendingStart === pending) {
                this.#pendingStart = undefined;
            }
        }
    }

    async restart(): Promise<URL> {
        this.#startAbort?.abort(new Error("Harness daemon restart requested."));
        return await this.#enqueue(async () => {
            await this.#stopCurrent();
            const instance = await this.#startDaemon();
            return instance.upstream;
        });
    }

    async stop(): Promise<void> {
        this.#startAbort?.abort(new Error("Harness daemon stop requested."));
        await this.#enqueue(async () => {
            await this.#stopCurrent();
        });
    }

    #enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const next = this.#transition.then(operation, operation);
        this.#transition = next.then(
            () => undefined,
            () => undefined,
        );
        return next;
    }

    #candidateRoots(): readonly string[] {
        const here = dirname(fileURLToPath(import.meta.url));
        const moduleRoot = resolve(here, "..");
        const roots = [moduleRoot];
        if (this.#codeDirectory !== undefined && this.#codeDirectory.trim().length > 0) {
            const codeDir = resolve(this.#codeDirectory);
            roots.push(codeDir, resolve(codeDir, ".."));
        }
        return Array.from(new Set(roots));
    }

    #resolveDaemonEntrypoint(): string {
        const explicit =
            this.#daemonEntrypointOverride?.trim() || this.#env[DAEMON_ENTRY_ENV]?.trim();
        if (explicit !== undefined && explicit.length > 0) {
            return resolve(explicit);
        }
        const roots = this.#candidateRoots();
        for (const root of roots) {
            const built = join(root, "packages", "daemon", "dist", "Cli.js");
            if (existsSync(built)) return built;
        }
        for (const root of roots) {
            const devSource = join(root, "packages", "daemon", "src", "Cli.ts");
            if (existsSync(devSource)) return devSource;
        }
        return join(roots[0]!, "packages", "daemon", "dist", "Cli.js");
    }

    #resolveWebDistDir(): string {
        const explicit = this.#webDistDirOverride?.trim() || this.#env[WEB_DIST_ENV]?.trim();
        if (explicit !== undefined && explicit.length > 0) {
            return resolve(explicit);
        }
        const roots = this.#candidateRoots();
        for (const root of roots) {
            const candidate = join(root, "packages", "web", "dist");
            if (existsSync(candidate)) return candidate;
        }
        return join(roots[0]!, "packages", "web", "dist");
    }

    async #readVaultSecrets(): Promise<Record<string, string>> {
        if (this.#secrets === undefined) return {};
        const resolved: Record<string, string> = {};
        for (const key of VAULT_SECRET_KEYS) {
            try {
                const record = await this.#secrets.get(key);
                let value: string | undefined;
                if (typeof record === "string") {
                    value = record;
                } else if (typeof record === "object" && record !== null) {
                    const obj = record as { utf8?: unknown; base64?: unknown; value?: unknown };
                    if (typeof obj.utf8 === "string") {
                        value = obj.utf8;
                    } else if (typeof obj.value === "string") {
                        value = obj.value;
                    } else if (typeof obj.base64 === "string" && obj.base64.length > 0) {
                        value = Buffer.from(obj.base64, "base64").toString("utf8");
                    }
                }
                if (value !== undefined && value.trim().length > 0) {
                    resolved[key] = value.trim();
                }
            } catch {
                // Optional secret slot not configured
            }
        }
        return resolved;
    }

    #buildChildEnvironment(
        useTsx: boolean,
        gatewayToken: string,
        vaultSecrets: Readonly<Record<string, string>>,
    ): Record<string, string> {
        const environment: Record<string, string> = {};
        for (const key of INHERITED_ENV_KEYS) {
            const value = this.#env[key];
            if (value !== undefined && value.length > 0) {
                environment[key] = value;
            }
        }
        for (const [key, value] of Object.entries(vaultSecrets)) {
            if (value.length > 0) {
                environment[key] = value;
            }
        }
        // B-3: Pass gatewayToken exclusively via environment (never in process argv!)
        environment[GATEWAY_TOKEN_ENV] = gatewayToken;
        if (useTsx) {
            const explicitTsconfig = this.#env.TSX_TSCONFIG_PATH?.trim();
            if (explicitTsconfig !== undefined && explicitTsconfig.length > 0) {
                environment.TSX_TSCONFIG_PATH = explicitTsconfig;
            } else {
                const defaultTsconfig = resolve(
                    this.#candidateRoots()[0]!,
                    "../../tsconfig.test.json",
                );
                if (existsSync(defaultTsconfig)) {
                    environment.TSX_TSCONFIG_PATH = defaultTsconfig;
                }
            }
        }
        return environment;
    }

    async #startDaemon(): Promise<ManagedDaemonInstance> {
        const daemonEntrypoint = this.#resolveDaemonEntrypoint();
        const webDistDir = this.#resolveWebDistDir();
        const gatewayToken = randomBytes(32).toString("hex");
        const useTsx = /\.(?:mts|ts)$/u.test(daemonEntrypoint);
        // Use --port 0 --json to eliminate port TOCTOU.
        // Do NOT pass --watch-stdin here: Control's ExtensionProcessCapability spawns with
        // stdio[0] = "ignore" (/dev/null immediate EOF) and already owns child lifecycle via closeAll().
        const args = [
            ...(useTsx ? ["--import", "tsx"] : []),
            daemonEntrypoint,
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--data-dir",
            this.#stateDirectory,
            "--web-dist",
            webDistDir,
            "--json",
        ];
        const abortController = new AbortController();
        this.#startAbort = abortController;
        this.#state = "starting";
        this.#lastError = undefined;

        let vaultSecrets: Record<string, string>;
        try {
            vaultSecrets = await this.#readVaultSecrets();
            if (abortController.signal.aborted) {
                throw new Error("Harness daemon startup cancelled.");
            }
        } catch (error) {
            if (this.#startAbort === abortController) {
                this.#startAbort = undefined;
            }
            this.#state = abortController.signal.aborted ? "stopped" : "failed";
            this.#lastError = formatErrorMessage(error);
            throw error;
        }
        const environment = this.#buildChildEnvironment(useTsx, gatewayToken, vaultSecrets);

        let proc: HarnessManagedProcess;
        try {
            proc = await this.#processes.start({
                args,
                command: process.execPath,
                cwd: dirname(daemonEntrypoint),
                environment,
            });
        } catch (error) {
            this.#startAbort = undefined;
            this.#state = "failed";
            this.#lastError = formatErrorMessage(error);
            throw error;
        }

        let stderrTail = "";
        const unsubscribeStderr = proc.onStderr((chunk) => {
            stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
        });

        let stdoutBuffer = "";
        let resolvePort!: (port: number) => void;
        let portResolved = false;
        const readyPortPromise = new Promise<number>((resolveReadyPort) => {
            resolvePort = (boundPort) => {
                if (portResolved) return;
                portResolved = true;
                resolveReadyPort(boundPort);
            };
        });

        const unsubscribeStdout = proc.onStdout((chunk) => {
            if (portResolved) return;
            stdoutBuffer += chunk;
            const lines = stdoutBuffer.split(/\r?\n/u);
            stdoutBuffer = lines.pop() ?? "";
            for (const line of lines) {
                const parsedPort = parseReadinessPort(line);
                if (parsedPort !== undefined) {
                    resolvePort(parsedPort);
                    return;
                }
            }
            // Also check single-line buffer in case the chunk didn't end with a newline yet
            const trailingPort = parseReadinessPort(stdoutBuffer);
            if (trailingPort !== undefined) {
                resolvePort(trailingPort);
            }
        });

        let exit: HarnessProcessExit | undefined;
        const closed = proc.closed.then(
            (result) => {
                exit = result;
                unsubscribeStderr();
                unsubscribeStdout();
                return result;
            },
            () => {
                exit = {};
                unsubscribeStderr();
                unsubscribeStdout();
                return {} as HarnessProcessExit;
            },
        );

        const deadline = Date.now() + this.#startupTimeoutMs;
        let port: number;
        try {
            port = await waitForReadyPort({
                abortSignal: abortController.signal,
                closed,
                deadline,
                getExit: () => exit,
                readStderr: () => stderrTail,
                readyPortPromise,
                timeoutMs: this.#startupTimeoutMs,
            });
            unsubscribeStdout();

            const probeUrl = new URL(`http://127.0.0.1:${port}/api/health`);
            await waitForHealth({
                abortSignal: abortController.signal,
                closed,
                deadline,
                gatewayToken,
                getExit: () => exit,
                probeUrl,
                readStderr: () => stderrTail,
                timeoutMs: this.#startupTimeoutMs,
            });
        } catch (error) {
            await terminateProcess(proc, closed, this.#stopGraceMs).catch(() => undefined);
            unsubscribeStderr();
            unsubscribeStdout();
            this.#startAbort = undefined;
            this.#lastExit = exit;
            this.#lastError = formatErrorMessage(error);
            this.#state = abortController.signal.aborted ? "stopped" : "failed";
            throw error;
        }

        const upstream = new URL(`http://devshell:${gatewayToken}@127.0.0.1:${port}/`);
        this.#startAbort = undefined;
        const instance: ManagedDaemonInstance = {
            alive: exit === undefined,
            closed,
            gatewayToken,
            port,
            proc,
            startedAt: new Date().toISOString(),
            upstream,
        };
        this.#instance = instance;
        this.#lastExit = undefined;
        this.#state = "running";
        this.#logger?.info(`Harness daemon ready on 127.0.0.1:${port}.`);

        void closed.then((result) => {
            instance.alive = false;
            if (this.#instance !== instance) return;
            this.#instance = undefined;
            this.#lastExit = result;
            if (isCleanExit(result)) {
                this.#state = "stopped";
            } else {
                this.#state = "failed";
                this.#lastError = `Harness daemon exited unexpectedly (${formatExit(result)}).`;
                this.#logger?.warn(this.#lastError);
            }
        });

        return instance;
    }

    async #stopCurrent(): Promise<void> {
        const current = this.#instance;
        this.#instance = undefined;
        if (current === undefined) {
            if (this.#state !== "failed") {
                this.#state = "stopped";
            }
            return;
        }
        try {
            if (current.alive) {
                await terminateProcess(current.proc, current.closed, this.#stopGraceMs);
            }
        } finally {
            current.alive = false;
            this.#state = "stopped";
        }
    }
}

function parseReadinessPort(line: string): number | undefined {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            return undefined;
        }
        const record = parsed as Record<string, unknown>;
        if (
            record.ready === true &&
            typeof record.port === "number" &&
            Number.isInteger(record.port) &&
            record.port > 0 &&
            record.port <= 65535
        ) {
            return record.port;
        }
    } catch {
        return undefined;
    }
    return undefined;
}

async function waitForReadyPort(options: {
    abortSignal: AbortSignal;
    closed: Promise<HarnessProcessExit>;
    deadline: number;
    getExit: () => HarnessProcessExit | undefined;
    readStderr: () => string;
    readyPortPromise: Promise<number>;
    timeoutMs: number;
}): Promise<number> {
    if (options.abortSignal.aborted) {
        throw new Error("Harness daemon startup cancelled.");
    }
    const existingExit = options.getExit();
    if (existingExit !== undefined) {
        throw new Error(formatEarlyExitError(existingExit, options.readStderr()));
    }

    const remaining = Math.max(1, options.deadline - Date.now());
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    type RaceOutcome =
        | { kind: "port"; port: number }
        | { kind: "exit"; exit: HarnessProcessExit }
        | { kind: "abort" }
        | { kind: "timeout" };

    try {
        const outcome = await Promise.race<RaceOutcome>([
            options.readyPortPromise.then((port) => ({ kind: "port" as const, port })),
            options.closed.then((exit) => ({ kind: "exit" as const, exit })),
            new Promise<RaceOutcome>((resolveRace) => {
                timer = setTimeout(() => resolveRace({ kind: "timeout" }), remaining);
                timer.unref();
                onAbort = () => resolveRace({ kind: "abort" });
                options.abortSignal.addEventListener("abort", onAbort, { once: true });
            }),
        ]);

        if (outcome.kind === "port") {
            return outcome.port;
        }
        if (outcome.kind === "abort") {
            throw new Error("Harness daemon startup cancelled.");
        }
        if (outcome.kind === "exit") {
            throw new Error(formatEarlyExitError(outcome.exit, options.readStderr()));
        }
        const finalExit = options.getExit();
        if (finalExit !== undefined) {
            throw new Error(formatEarlyExitError(finalExit, options.readStderr()));
        }
        const stderr = options.readStderr().trim();
        throw new Error(
            stderr.length > 0
                ? `Harness daemon did not emit readiness JSON within ${options.timeoutMs}ms: ${stderr}`
                : `Harness daemon did not emit readiness JSON within ${options.timeoutMs}ms.`,
        );
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (onAbort !== undefined) {
            options.abortSignal.removeEventListener("abort", onAbort);
        }
    }
}

async function waitForHealth(options: {
    abortSignal: AbortSignal;
    closed: Promise<HarnessProcessExit>;
    deadline: number;
    gatewayToken: string;
    getExit: () => HarnessProcessExit | undefined;
    probeUrl: URL;
    readStderr: () => string;
    timeoutMs: number;
}): Promise<void> {
    while (Date.now() < options.deadline) {
        if (options.abortSignal.aborted) {
            throw new Error("Harness daemon startup cancelled.");
        }
        const exited = options.getExit();
        if (exited !== undefined) {
            throw new Error(formatEarlyExitError(exited, options.readStderr()));
        }
        try {
            const remaining = Math.max(1, options.deadline - Date.now());
            const response = await fetch(options.probeUrl, {
                headers: { "x-devshell-gateway-token": options.gatewayToken },
                signal: AbortSignal.any([
                    options.abortSignal,
                    AbortSignal.timeout(Math.min(2_000, remaining)),
                ]),
            });
            if (response.ok) return;
        } catch {
            if (options.abortSignal.aborted) {
                throw new Error("Harness daemon startup cancelled.");
            }
        }
        const exitedAfterProbe = options.getExit();
        if (exitedAfterProbe !== undefined) {
            throw new Error(formatEarlyExitError(exitedAfterProbe, options.readStderr()));
        }
        const delay = Math.min(PROBE_INTERVAL_MS, Math.max(0, options.deadline - Date.now()));
        if (delay > 0) {
            await settlesWithin(options.closed, delay, options.abortSignal);
        }
    }
    const finalExit = options.getExit();
    if (finalExit !== undefined) {
        throw new Error(formatEarlyExitError(finalExit, options.readStderr()));
    }
    const stderr = options.readStderr().trim();
    throw new Error(
        stderr.length > 0
            ? `Harness daemon did not become ready within ${options.timeoutMs}ms: ${stderr}`
            : `Harness daemon did not become ready within ${options.timeoutMs}ms.`,
    );
}

async function terminateProcess(
    proc: HarnessManagedProcess,
    closed: Promise<HarnessProcessExit>,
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

async function settlesWithin(
    promise: Promise<unknown>,
    timeoutMs: number,
    abortSignal?: AbortSignal,
): Promise<boolean> {
    if (abortSignal?.aborted) return false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
        return await Promise.race([
            promise.then(() => true),
            new Promise<boolean>((resolveTimeout) => {
                timer = setTimeout(() => resolveTimeout(false), timeoutMs);
                timer.unref();
                if (abortSignal !== undefined) {
                    onAbort = () => resolveTimeout(false);
                    abortSignal.addEventListener("abort", onAbort, { once: true });
                }
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (abortSignal !== undefined && onAbort !== undefined) {
            abortSignal.removeEventListener("abort", onAbort);
        }
    }
}

function isCleanExit(exit: HarnessProcessExit): boolean {
    return exit.code === 0 || exit.signal === "SIGTERM" || exit.signal === "SIGINT";
}

function formatEarlyExitError(exit: HarnessProcessExit, stderr: string): string {
    const trimmed = stderr.trim();
    return trimmed.length > 0
        ? `Harness daemon exited early (${formatExit(exit)}): ${trimmed}`
        : `Harness daemon exited early (${formatExit(exit)}).`;
}

function formatExit(exit: HarnessProcessExit): string {
    if (exit.code !== undefined) return `code ${exit.code}`;
    if (exit.signal !== undefined) return `signal ${exit.signal}`;
    return "unknown";
}

function formatErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
