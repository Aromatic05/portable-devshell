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
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "GEMINI_API_KEY",
] as const;

const POSIX_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const RESERVED_VAULT_SECRET_PREFIX_RE = /^(?:LD|DYLD)_/u;

const RESERVED_VAULT_SECRET_KEYS = new Set<string>([
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "NODE_EXTRA_CA_CERTS",
    "BASH_ENV",
    "ENV",
    "GIT_SSH_COMMAND",
    "DEVSHELL_CONTROL_URL",
    "DEVSHELL_CONTROL_TOKEN",
    "PORTABLE_DEVSHELL_HOME",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "TSX_TSCONFIG_PATH",
    DAEMON_ENTRY_ENV,
    WEB_DIST_ENV,
    GATEWAY_TOKEN_ENV,
]);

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
    ...VAULT_SECRET_KEYS,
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
    readonly #options: HarnessDaemonSupervisorOptions;
    readonly #env: Readonly<Record<string, string | undefined>>;
    readonly #startupTimeoutMs: number;
    readonly #stopGraceMs: number;

    #instance?: ManagedDaemonInstance;
    #lastError?: string;
    #lastExit?: HarnessProcessExit;
    #pendingStart?: Promise<URL>;
    #startAbort?: AbortController;
    #state: HarnessDaemonState = "stopped";
    #transition: Promise<void> = Promise.resolve();

    constructor(options: HarnessDaemonSupervisorOptions) {
        this.#options = options;
        this.#env = options.env ?? process.env;
        this.#startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
        this.#stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
    }

    get upstream(): URL | undefined {
        return this.#instance?.alive ? this.#instance.upstream : undefined;
    }

    status(): HarnessDaemonStatus {
        const active = this.#instance?.alive ? this.#instance : undefined;
        return {
            daemonEntrypoint: this.#resolveDaemonEntrypoint(),
            ...(this.#lastError !== undefined ? { lastError: this.#lastError } : {}),
            ...(this.#lastExit !== undefined ? { lastExit: this.#lastExit } : {}),
            ...(active
                ? {
                      port: active.port,
                      startedAt: active.startedAt,
                      upstream: `http://127.0.0.1:${active.port}/`,
                  }
                : {}),
            state: this.#state,
            stateDirectory: this.#options.stateDirectory,
            webDistDir: this.#resolveWebDistDir(),
        };
    }

    async ensureUpstream(): Promise<URL> {
        if (this.#instance?.alive && this.#pendingStart === undefined) {
            return this.#instance.upstream;
        }
        if (this.#pendingStart !== undefined) return await this.#pendingStart;
        const pending = this.#enqueue(async () =>
            this.#instance?.alive ? this.#instance.upstream : (await this.#startDaemon()).upstream,
        );
        this.#pendingStart = pending;
        try {
            return await pending;
        } finally {
            if (this.#pendingStart === pending) this.#pendingStart = undefined;
        }
    }

    async restart(): Promise<URL> {
        this.#startAbort?.abort(new Error("Harness daemon restart requested."));
        return await this.#enqueue(async () => {
            await this.#stopCurrent();
            return (await this.#startDaemon()).upstream;
        });
    }

    async stop(): Promise<void> {
        this.#startAbort?.abort(new Error("Harness daemon stop requested."));
        await this.#enqueue(async () => await this.#stopCurrent());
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
        const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
        const roots = [moduleRoot];
        if (this.#options.codeDirectory?.trim()) {
            const codeDir = resolve(this.#options.codeDirectory);
            roots.push(codeDir, resolve(codeDir, ".."));
        }
        return [...new Set(roots)];
    }

    #resolveDaemonEntrypoint(): string {
        const explicit =
            this.#options.daemonEntrypoint?.trim() || this.#env[DAEMON_ENTRY_ENV]?.trim();
        if (explicit) return resolve(explicit);
        const roots = this.#candidateRoots();
        for (const rel of [
            ["packages", "daemon", "dist", "Cli.js"],
            ["packages", "daemon", "src", "Cli.ts"],
        ] as const) {
            for (const root of roots) {
                const candidate = join(root, ...rel);
                if (existsSync(candidate)) return candidate;
            }
        }
        return join(roots[0]!, "packages", "daemon", "dist", "Cli.js");
    }

    #resolveWebDistDir(): string {
        const explicit = this.#options.webDistDir?.trim() || this.#env[WEB_DIST_ENV]?.trim();
        if (explicit) return resolve(explicit);
        const roots = this.#candidateRoots();
        for (const root of roots) {
            const candidate = join(root, "packages", "web", "dist");
            if (existsSync(candidate)) return candidate;
        }
        return join(roots[0]!, "packages", "web", "dist");
    }

    async #readVaultSecrets(): Promise<Record<string, string>> {
        if (!this.#options.secrets) return {};
        const candidateKeys = new Set<string>(VAULT_SECRET_KEYS);
        try {
            if (typeof this.#options.secrets.list === "function") {
                const listed = await this.#options.secrets.list();
                if (Array.isArray(listed)) {
                    for (const entry of listed) {
                        const rawKey =
                            typeof entry === "string"
                                ? entry
                                : typeof entry === "object" && entry !== null && "key" in entry
                                  ? (entry as { key?: unknown }).key
                                  : undefined;
                        if (typeof rawKey === "string") {
                            const trimmed = rawKey.trim();
                            if (trimmed) candidateKeys.add(trimmed);
                        }
                    }
                }
            }
        } catch {
            // Older or mock hosts may not support secrets.list()
        }
        const resolved: Record<string, string> = {};
        for (const key of candidateKeys) {
            if (!isSafeVaultSecretKey(key)) continue;
            try {
                const record = await this.#options.secrets.get(key);
                let value: string | undefined;
                if (typeof record === "string") {
                    value = record;
                } else if (typeof record === "object" && record !== null) {
                    const obj = record as { utf8?: unknown; base64?: unknown; value?: unknown };
                    if (typeof obj.utf8 === "string") value = obj.utf8;
                    else if (typeof obj.value === "string") value = obj.value;
                    else if (typeof obj.base64 === "string" && obj.base64.length > 0) {
                        value = Buffer.from(obj.base64, "base64").toString("utf8");
                    }
                }
                if (value?.trim()) resolved[key] = value.trim();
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
            if (value) environment[key] = value;
        }
        for (const [key, value] of Object.entries(vaultSecrets)) {
            if (value) environment[key] = value;
        }
        environment[GATEWAY_TOKEN_ENV] = gatewayToken;
        if (useTsx) {
            const explicitTsconfig = this.#env.TSX_TSCONFIG_PATH?.trim();
            if (explicitTsconfig) {
                environment.TSX_TSCONFIG_PATH = explicitTsconfig;
            } else {
                const defaultTsconfig = resolve(
                    this.#candidateRoots()[0]!,
                    "../../tsconfig.test.json",
                );
                if (existsSync(defaultTsconfig)) environment.TSX_TSCONFIG_PATH = defaultTsconfig;
            }
        }
        return environment;
    }

    async #startDaemon(): Promise<ManagedDaemonInstance> {
        const daemonEntrypoint = this.#resolveDaemonEntrypoint();
        const webDistDir = this.#resolveWebDistDir();
        const gatewayToken = randomBytes(32).toString("hex");
        const useTsx = /\.(?:mts|ts)$/u.test(daemonEntrypoint);
        const args = [
            ...(useTsx ? ["--import", "tsx"] : []),
            daemonEntrypoint,
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--data-dir",
            this.#options.stateDirectory,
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
            if (this.#startAbort === abortController) this.#startAbort = undefined;
            this.#state = abortController.signal.aborted ? "stopped" : "failed";
            this.#lastError = formatErrorMessage(error);
            throw error;
        }

        let proc: HarnessManagedProcess;
        try {
            proc = await this.#options.processes.start({
                args,
                command: process.execPath,
                cwd: dirname(daemonEntrypoint),
                environment: this.#buildChildEnvironment(useTsx, gatewayToken, vaultSecrets),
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
        const readyPortPromise = new Promise<number>((res) => {
            resolvePort = (boundPort) => {
                if (portResolved) return;
                portResolved = true;
                res(boundPort);
            };
        });

        const unsubscribeStdout = proc.onStdout((chunk) => {
            if (portResolved) return;
            stdoutBuffer += chunk;
            const lines = stdoutBuffer.split(/\r?\n/u);
            stdoutBuffer = lines.pop() ?? "";
            for (const line of [...lines, stdoutBuffer]) {
                const parsedPort = parseReadinessPort(line);
                if (parsedPort !== undefined) {
                    resolvePort(parsedPort);
                    return;
                }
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

            await waitForHealth({
                abortSignal: abortController.signal,
                closed,
                deadline,
                gatewayToken,
                getExit: () => exit,
                probeUrl: new URL(`http://127.0.0.1:${port}/api/health`),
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
        this.#options.logger?.info(`Harness daemon ready on 127.0.0.1:${port}.`);

        void closed.then((result) => {
            instance.alive = false;
            if (this.#instance !== instance) return;
            this.#instance = undefined;
            this.#lastExit = result;
            if (result.code === 0 || result.signal === "SIGTERM" || result.signal === "SIGINT") {
                this.#state = "stopped";
            } else {
                this.#state = "failed";
                this.#lastError = `Harness daemon exited unexpectedly (${formatExit(result)}).`;
                this.#options.logger?.warn(this.#lastError);
            }
        });

        return instance;
    }

    async #stopCurrent(): Promise<void> {
        const current = this.#instance;
        this.#instance = undefined;
        if (!current) {
            if (this.#state !== "failed") this.#state = "stopped";
            return;
        }
        try {
            if (current.alive)
                await terminateProcess(current.proc, current.closed, this.#stopGraceMs);
        } finally {
            current.alive = false;
            this.#state = "stopped";
        }
    }
}

function isSafeVaultSecretKey(key: string): boolean {
    if (!POSIX_ENV_KEY_RE.test(key)) return false;
    const upper = key.toUpperCase();
    if (RESERVED_VAULT_SECRET_PREFIX_RE.test(upper)) return false;
    if (RESERVED_VAULT_SECRET_KEYS.has(upper)) return false;
    return true;
}

function parseReadinessPort(line: string): number | undefined {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
    try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
            return undefined;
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

interface StartupWaitContext {
    abortSignal: AbortSignal;
    closed: Promise<HarnessProcessExit>;
    deadline: number;
    getExit: () => HarnessProcessExit | undefined;
    readStderr: () => string;
    timeoutMs: number;
}

function assertRunning(ctx: StartupWaitContext): void {
    if (ctx.abortSignal.aborted) throw new Error("Harness daemon startup cancelled.");
    const exited = ctx.getExit();
    if (exited !== undefined) throw new Error(formatEarlyExitError(exited, ctx.readStderr()));
}

function formatTimeoutError(ctx: StartupWaitContext, detail: string): Error {
    const exited = ctx.getExit();
    if (exited !== undefined) return new Error(formatEarlyExitError(exited, ctx.readStderr()));
    const stderr = ctx.readStderr().trim();
    return new Error(
        stderr
            ? `Harness daemon ${detail} within ${ctx.timeoutMs}ms: ${stderr}`
            : `Harness daemon ${detail} within ${ctx.timeoutMs}ms.`,
    );
}

async function raceWithDeadline<T>(
    candidates: readonly Promise<T>[],
    timeoutMs: number,
    abortSignal?: AbortSignal,
): Promise<{ kind: "value"; value: T } | { kind: "timeout" | "abort" }> {
    if (abortSignal?.aborted) return { kind: "abort" };
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
        return await Promise.race([
            ...candidates.map((p) => p.then((value) => ({ kind: "value" as const, value }))),
            new Promise<{ kind: "timeout" | "abort" }>((res) => {
                timer = setTimeout(() => res({ kind: "timeout" }), Math.max(1, timeoutMs));
                timer.unref();
                if (abortSignal) {
                    onAbort = () => res({ kind: "abort" });
                    abortSignal.addEventListener("abort", onAbort, { once: true });
                }
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (abortSignal && onAbort) abortSignal.removeEventListener("abort", onAbort);
    }
}

async function waitForReadyPort(
    options: StartupWaitContext & { readyPortPromise: Promise<number> },
): Promise<number> {
    assertRunning(options);
    type ReadyEvent = { port: number } | { exit: HarnessProcessExit };
    const outcome = await raceWithDeadline<ReadyEvent>(
        [
            options.readyPortPromise.then((port) => ({ port })),
            options.closed.then((exit) => ({ exit })),
        ],
        options.deadline - Date.now(),
        options.abortSignal,
    );
    if (outcome.kind === "abort") throw new Error("Harness daemon startup cancelled.");
    if (outcome.kind === "value") {
        if ("port" in outcome.value) return outcome.value.port;
        throw new Error(formatEarlyExitError(outcome.value.exit, options.readStderr()));
    }
    throw formatTimeoutError(options, "did not emit readiness JSON");
}

async function waitForHealth(
    options: StartupWaitContext & { gatewayToken: string; probeUrl: URL },
): Promise<void> {
    while (Date.now() < options.deadline) {
        assertRunning(options);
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
            if (options.abortSignal.aborted) throw new Error("Harness daemon startup cancelled.");
        }
        assertRunning(options);
        const delay = Math.min(PROBE_INTERVAL_MS, Math.max(0, options.deadline - Date.now()));
        if (delay > 0) await raceWithDeadline([options.closed], delay, options.abortSignal);
    }
    throw formatTimeoutError(options, "did not become ready");
}

async function terminateProcess(
    proc: HarnessManagedProcess,
    closed: Promise<HarnessProcessExit>,
    graceMs: number,
): Promise<void> {
    const termRequest = proc.terminate("SIGTERM").catch(() => undefined);
    if ((await raceWithDeadline([closed], graceMs)).kind === "value") {
        await raceWithDeadline([termRequest], 100);
        return;
    }
    const killRequest = proc.terminate("SIGKILL").catch(() => undefined);
    await raceWithDeadline([closed], graceMs);
    await raceWithDeadline([killRequest], 100);
}

const formatExit = (exit: HarnessProcessExit): string =>
    exit.code !== undefined
        ? `code ${exit.code}`
        : exit.signal !== undefined
          ? `signal ${exit.signal}`
          : "unknown";

function formatEarlyExitError(exit: HarnessProcessExit, stderr: string): string {
    const trimmed = stderr.trim();
    return trimmed
        ? `Harness daemon exited early (${formatExit(exit)}): ${trimmed}`
        : `Harness daemon exited early (${formatExit(exit)}).`;
}

const formatErrorMessage = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);
