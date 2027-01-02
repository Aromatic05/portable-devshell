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
const POSIX_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const VAULT_SECRET_KEYS =
    "OPENAI_API_KEY OPENAI_BASE_URL ANTHROPIC_API_KEY ANTHROPIC_BASE_URL GEMINI_API_KEY".split(" ");
const RESERVED_SECRET_KEYS = new Set([
    ..."PATH HOME USER LOGNAME SHELL NODE_OPTIONS NODE_PATH NODE_TLS_REJECT_UNAUTHORIZED NODE_EXTRA_CA_CERTS BASH_ENV ENV GIT_SSH_COMMAND DEVSHELL_CONTROL_URL DEVSHELL_CONTROL_TOKEN PORTABLE_DEVSHELL_CONTROL_URL PORTABLE_DEVSHELL_CONTROL_TOKEN PORTABLE_DEVSHELL_HOME TSX_TSCONFIG_PATH HARNESS_TOKEN".split(
        " ",
    ),
    DAEMON_ENTRY_ENV,
    WEB_DIST_ENV,
    GATEWAY_TOKEN_ENV,
]);
const INHERITED_ENV_KEYS = [
    ..."PORTABLE_DEVSHELL_HOME PORTABLE_DEVSHELL_CONTROL_URL PORTABLE_DEVSHELL_CONTROL_TOKEN DEVSHELL_CONTROL_URL DEVSHELL_CONTROL_TOKEN XDG_RUNTIME_DIR XDG_CONFIG_HOME XDG_DATA_HOME TMPDIR HTTP_PROXY HTTPS_PROXY NO_PROXY SSH_AUTH_SOCK CLAUDE_CONFIG_DIR CODEX_HOME GEMINI_HOME GH_TOKEN GITHUB_TOKEN GIT_SSH_COMMAND SHELL USER LOGNAME TERM LANG LC_ALL LC_CTYPE PATH HOME".split(
        " ",
    ),
    ...VAULT_SECRET_KEYS,
];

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

interface StartupProbeState {
    readonly abortSignal: AbortSignal;
    readonly closed: Promise<HarnessProcessExit>;
    readonly deadline: number;
    readonly getExit: () => HarnessProcessExit | undefined;
    readonly readStderr: () => string;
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
        if (this.#instance?.alive && this.#pendingStart === undefined)
            return this.#instance.upstream;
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

    async reloadWebDist(): Promise<boolean> {
        const active = this.#instance?.alive ? this.#instance : undefined;
        if (!active) return false;
        const res = await fetch(`http://127.0.0.1:${active.port}/api/admin/reload-web-dist`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-devshell-gateway-token": active.gatewayToken,
            },
            body: "{}",
            signal: AbortSignal.timeout(5_000),
        });
        return res.ok;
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
        await this.#enqueue(() => this.#stopCurrent());
    }

    #enqueue<T>(op: () => Promise<T>): Promise<T> {
        const next = this.#transition.then(op, op);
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

    #resolveCandidatePath(
        explicit: string | undefined,
        candidates: readonly (readonly string[])[],
    ): string {
        if (explicit?.trim()) return resolve(explicit.trim());
        const roots = this.#candidateRoots();
        for (const rel of candidates) {
            for (const root of roots) {
                const full = join(root, ...rel);
                if (existsSync(full)) return full;
            }
        }
        return join(roots[0]!, ...candidates[0]!);
    }

    #resolveDaemonEntrypoint = (): string =>
        this.#resolveCandidatePath(this.#options.daemonEntrypoint || this.#env[DAEMON_ENTRY_ENV], [
            ["packages", "daemon", "dist", "Cli.js"],
            ["packages", "daemon", "src", "Cli.ts"],
        ]);

    #resolveWebDistDir = (): string =>
        this.#resolveCandidatePath(
            this.#options.webDistDir || this.#env[WEB_DIST_ENV] || this.#env.HARNESS_WEB_DIST,
            [["packages", "web", "dist"]],
        );

    async #readVaultSecrets(): Promise<Record<string, string>> {
        if (!this.#options.secrets) return {};
        const keys = new Set<string>(VAULT_SECRET_KEYS);
        try {
            const listed = await this.#options.secrets.list?.();
            if (Array.isArray(listed)) {
                for (const entry of listed) {
                    const k = typeof entry === "string" ? entry : (entry as { key?: unknown })?.key;
                    if (typeof k === "string" && k.trim()) keys.add(k.trim());
                }
            }
        } catch {
            // Optional host support
        }
        const resolved: Record<string, string> = {};
        for (const key of keys) {
            if (
                !POSIX_ENV_KEY_RE.test(key) ||
                /^(?:LD|DYLD)_/u.test(key) ||
                RESERVED_SECRET_KEYS.has(key)
            ) {
                continue;
            }
            try {
                const rec = await this.#options.secrets.get(key);
                const val =
                    typeof rec === "string"
                        ? rec
                        : typeof rec === "object" && rec !== null
                          ? readSecretRecord(
                                rec as { utf8?: unknown; base64?: unknown; value?: unknown },
                            )
                          : undefined;
                if (val?.trim()) resolved[key] = val.trim();
            } catch {
                // Optional secret not configured
            }
        }
        return resolved;
    }

    #buildChildEnv(
        useTsx: boolean,
        token: string,
        secrets: Readonly<Record<string, string>>,
    ): Record<string, string> {
        const env: Record<string, string> = {};
        for (const k of INHERITED_ENV_KEYS) {
            if (this.#env[k]) env[k] = this.#env[k]!;
        }
        for (const [k, v] of Object.entries(secrets)) {
            if (v) env[k] = v;
        }
        env[GATEWAY_TOKEN_ENV] = token;
        env.HARNESS_TOKEN = token;
        if (useTsx) {
            const cfg =
                this.#env.TSX_TSCONFIG_PATH?.trim() ||
                resolve(this.#candidateRoots()[0]!, "../../tsconfig.test.json");
            if (existsSync(cfg)) env.TSX_TSCONFIG_PATH = cfg;
        }
        return env;
    }

    async #startDaemon(): Promise<ManagedDaemonInstance> {
        const entry = this.#resolveDaemonEntrypoint();
        const webDistDir = this.#resolveWebDistDir();
        const gatewayToken = randomBytes(32).toString("hex");
        const useTsx = /\.(?:mts|ts)$/u.test(entry);
        const args = [
            ...(useTsx ? ["--import", "tsx"] : []),
            entry,
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--data-dir",
            this.#options.stateDirectory,
            "--web-dist",
            webDistDir,
            "--parent-pid",
            String(process.pid),
            "--json",
        ];

        const abort = new AbortController();
        this.#startAbort = abort;
        this.#state = "starting";
        this.#lastError = undefined;

        let proc: HarnessManagedProcess;
        try {
            const secrets = await this.#readVaultSecrets();
            if (abort.signal.aborted) throw new Error("Harness daemon startup cancelled.");
            proc = await this.#options.processes.start({
                args,
                command: process.execPath,
                cwd: dirname(entry),
                environment: this.#buildChildEnv(useTsx, gatewayToken, secrets),
            });
        } catch (error) {
            if (this.#startAbort === abort) this.#startAbort = undefined;
            this.#state = abort.signal.aborted ? "stopped" : "failed";
            this.#lastError = formatError(error);
            throw error;
        }

        let stderrTail = "";
        let stdoutBuf = "";
        let exit: HarnessProcessExit | undefined;
        let resolvePort!: (port: number) => void;
        let portResolved = false;
        const readyPort = new Promise<number>((r) => {
            resolvePort = (p) => {
                if (!portResolved) {
                    portResolved = true;
                    r(p);
                }
            };
        });
        const unsubErr = proc.onStderr((c) => {
            stderrTail = (stderrTail + c).slice(-STDERR_TAIL_LIMIT);
        });
        const unsubOut = proc.onStdout((c) => {
            if (portResolved) return;
            stdoutBuf += c;
            const lines = stdoutBuf.split(/\r?\n/u);
            stdoutBuf = lines.pop() ?? "";
            for (const line of [...lines, stdoutBuf]) {
                const p = parseReadinessPort(line);
                if (p !== undefined) return resolvePort(p);
            }
        });
        const closed = proc.closed.then(
            (r) => {
                exit = r;
                unsubErr();
                unsubOut();
                return r;
            },
            () => {
                exit = {};
                unsubErr();
                unsubOut();
                return {} as HarnessProcessExit;
            },
        );

        const probe: StartupProbeState = {
            abortSignal: abort.signal,
            closed,
            deadline: Date.now() + this.#startupTimeoutMs,
            getExit: () => exit,
            readStderr: () => stderrTail,
        };
        let port: number;
        try {
            port = await this.#waitForReadyPort(probe, readyPort);
            unsubOut();
            await this.#waitForHealth(
                probe,
                new URL(`http://127.0.0.1:${port}/api/health`),
                gatewayToken,
            );
            this.#assertStartupRunning(probe);
        } catch (error) {
            await terminateProcess(proc, closed, this.#stopGraceMs).catch(() => undefined);
            unsubErr();
            unsubOut();
            this.#startAbort = undefined;
            this.#lastExit = exit;
            this.#lastError = formatError(error);
            this.#state = abort.signal.aborted ? "stopped" : "failed";
            throw error;
        }

        const instance: ManagedDaemonInstance = {
            alive: exit === undefined,
            closed,
            gatewayToken,
            port,
            proc,
            startedAt: new Date().toISOString(),
            upstream: new URL(`http://devshell:${gatewayToken}@127.0.0.1:${port}/`),
        };
        this.#startAbort = undefined;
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

    async #waitForReadyPort(probe: StartupProbeState, readyPort: Promise<number>): Promise<number> {
        this.#assertStartupRunning(probe);
        const res = await raceDeadline<{ port: number } | { exit: HarnessProcessExit }>(
            [readyPort.then((port) => ({ port })), probe.closed.then((exit) => ({ exit }))],
            probe.deadline - Date.now(),
            probe.abortSignal,
        );
        if (res.kind === "abort") throw new Error("Harness daemon startup cancelled.");
        if (res.kind === "value") {
            if ("port" in res.value) return res.value.port;
            throw new Error(formatEarlyExit(res.value.exit, probe.readStderr()));
        }
        throw this.#startupTimeoutError(probe, "did not emit readiness JSON");
    }

    async #waitForHealth(probe: StartupProbeState, probeUrl: URL, token: string): Promise<void> {
        while (Date.now() < probe.deadline) {
            this.#assertStartupRunning(probe);
            try {
                const res = await fetch(probeUrl, {
                    headers: { "x-devshell-gateway-token": token },
                    signal: AbortSignal.any([
                        probe.abortSignal,
                        AbortSignal.timeout(
                            Math.min(2_000, Math.max(1, probe.deadline - Date.now())),
                        ),
                    ]),
                });
                if (res.ok) return;
            } catch {
                if (probe.abortSignal.aborted) throw new Error("Harness daemon startup cancelled.");
            }
            const delay = Math.min(PROBE_INTERVAL_MS, Math.max(0, probe.deadline - Date.now()));
            if (delay > 0) await raceDeadline([probe.closed], delay, probe.abortSignal);
        }
        throw this.#startupTimeoutError(probe, "did not become ready");
    }

    #assertStartupRunning(probe: StartupProbeState): void {
        if (probe.abortSignal.aborted) throw new Error("Harness daemon startup cancelled.");
        const exit = probe.getExit();
        if (exit !== undefined) throw new Error(formatEarlyExit(exit, probe.readStderr()));
    }

    #startupTimeoutError(probe: StartupProbeState, detail: string): Error {
        const err = probe.readStderr().trim();
        return new Error(
            `Harness daemon ${detail} within ${this.#startupTimeoutMs}ms${err ? `: ${err}` : "."}`,
        );
    }

    async #stopCurrent(): Promise<void> {
        const instance = this.#instance;
        this.#instance = undefined;
        if (!instance) {
            this.#state = "stopped";
            return;
        }
        if (instance.alive) {
            const drainMs = Math.min(2_500, this.#stopGraceMs);
            await fetch(`http://127.0.0.1:${instance.port}/api/admin/drain`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-devshell-gateway-token": instance.gatewayToken,
                },
                body: JSON.stringify({ timeoutMs: drainMs }),
                signal: AbortSignal.timeout(drainMs + 500),
            }).catch(() => undefined);
        }
        instance.alive = false;
        await terminateProcess(instance.proc, instance.closed, this.#stopGraceMs);
        this.#state = "stopped";
    }
}

function readSecretRecord(o: {
    utf8?: unknown;
    base64?: unknown;
    value?: unknown;
}): string | undefined {
    if (typeof o.utf8 === "string") return o.utf8;
    if (typeof o.value === "string") return o.value;
    if (typeof o.base64 === "string" && o.base64) {
        return Buffer.from(o.base64, "base64").toString("utf8");
    }
    return undefined;
}

function parseReadinessPort(line: string): number | undefined {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
        const p = JSON.parse(trimmed) as { ok?: unknown; port?: unknown };
        return p.ok === true && typeof p.port === "number" && Number.isInteger(p.port) && p.port > 0
            ? p.port
            : undefined;
    } catch {
        return undefined;
    }
}

async function raceDeadline<T>(
    candidates: readonly Promise<T>[],
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<{ kind: "value"; value: T } | { kind: "timeout" | "abort" }> {
    if (signal?.aborted) return { kind: "abort" };
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
        return await Promise.race([
            ...candidates.map((p) => p.then((value) => ({ kind: "value" as const, value }))),
            new Promise<{ kind: "timeout" | "abort" }>((res) => {
                timer = setTimeout(() => res({ kind: "timeout" }), Math.max(1, timeoutMs));
                timer.unref();
                if (signal) {
                    onAbort = () => res({ kind: "abort" });
                    signal.addEventListener("abort", onAbort, { once: true });
                }
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
}

async function terminateProcess(
    proc: HarnessManagedProcess,
    closed: Promise<HarnessProcessExit>,
    graceMs: number,
): Promise<void> {
    const term = proc.terminate("SIGTERM").catch(() => undefined);
    if ((await raceDeadline([closed], graceMs)).kind === "value") {
        await raceDeadline([term], 100);
        return;
    }
    const kill = proc.terminate("SIGKILL").catch(() => undefined);
    await raceDeadline([closed], graceMs);
    await raceDeadline([kill], 100);
}

const formatExit = (e: HarnessProcessExit): string =>
    e.code !== undefined && e.code !== null
        ? `code ${e.code}`
        : e.signal !== undefined && e.signal !== null
          ? `signal ${e.signal}`
          : "unknown";
const formatEarlyExit = (e: HarnessProcessExit, stderr: string): string =>
    `Harness daemon exited early (${formatExit(e)})${stderr.trim() ? `: ${stderr.trim()}` : "."}`;
const formatError = (e: unknown): string => (e instanceof Error ? e.message : String(e));
