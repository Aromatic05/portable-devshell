import {
    spawn,
    type ChildProcess,
    type SpawnOptions,
} from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import {
    appendFile,
    mkdir,
    open,
    readFile,
    readlink,
    rm,
    stat,
    writeFile,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { Endpoint } from "../transport/endpoint/Endpoint.js";
import { LocalChannel } from "../transport/endpoint/channel/Local.js";
import { createServerTransport } from "../control/server/Transport.js";
import type {
    ControlInstanceLoadFailure,
    ControlServerMemorySnapshot,
} from "../control/server/Model.js";
import {
    ControlPathHome,
    ControlSocketFile,
    type ControlSocketFilePort,
} from "./Path.js";
import {
    isolateProcessInSystemdScope,
    SYSTEMD_SCOPE_ENV,
} from "./SystemdScope.js";

export interface ControlDaemonLaunchOptions {
    daemonModulePath: string;
    env?: NodeJS.ProcessEnv;
    homeDirectory?: string;
    isolateProcess?: (pid: number) => void;
    noSandbox?: boolean;
    spawnFunction?: (
        command: string,
        args: string[],
        options: SpawnOptions,
    ) => ChildProcess;
    startupLogPath?: string;
    xdgRuntimeDir?: string;
}

interface ControlLifecycleStatus {
    instanceCount: number;
    instanceLoadFailures?: ControlInstanceLoadFailure[];
    memory?: ControlServerMemorySnapshot;
    pid?: number;
    /**
     * True once Control finished `startHosts` + `state.reconcile`. `running`
     * only proves the RPC transport answers; `ready` proves MCP/Web listeners
     * are accepting connections. Older Control daemons do not send this field;
     * a missing value is treated as ready for backward compatibility.
     */
    ready: boolean;
    running: boolean;
    runtimeStale?: boolean;
    sandboxEnabled?: boolean;
}

export type ControlProcessIdentity = "control" | "other" | "unknown";

interface ControlLifecycleProbe {
    status: ControlLifecycleStatus;
    verifiedPid?: number;
}

export interface ControlLifecycleRpcClient {
    request(
        operation: "shutdown" | "status",
        options?: { includeMemory?: boolean },
    ): Promise<unknown>;
}

export interface ControlLoggerPort {
    readonly path: string;
    error(message: string): Promise<void>;
    info(message: string): Promise<void>;
    readAll(): Promise<string>;
}

export interface ControlPidFilePort {
    readonly path: string;
    read(): Promise<number | undefined>;
    remove(): Promise<void>;
    write(pid?: number): Promise<void>;
}

export interface ControlLifecycleManagerOptions extends Partial<ControlDaemonLaunchOptions> {
    logger?: ControlLoggerPort;
    pidFile?: ControlPidFilePort;
    processIdentity?: (pid: number) => Promise<ControlProcessIdentity>;
    processIsRunning?: (pid: number) => boolean;
    requestTimeoutMs?: number;
    rpcClient?: ControlLifecycleRpcClient;
    socketFile?: ControlSocketFilePort;
    signalProcess?: (pid: number, signal: NodeJS.Signals) => void;
    startWaitTimeoutMs?: number;
    waitTimeoutMs?: number;
}

export class ControlDaemonLauncher {
    static spawnDetached(options: ControlDaemonLaunchOptions): ChildProcess {
        const spawnFunction = options.spawnFunction ?? spawn;
        const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
        delete env.NODE_TEST_CONTEXT;
        if (options.homeDirectory !== undefined) {
            env.HOME = options.homeDirectory;
            if (process.platform === "win32") {
                env.USERPROFILE = options.homeDirectory;
            }
        }
        if (options.xdgRuntimeDir !== undefined) {
            env.XDG_RUNTIME_DIR = options.xdgRuntimeDir;
        }
        const startupLogPath =
            options.startupLogPath ??
            controlStartupLogPath(options.homeDirectory);
        mkdirSync(dirname(startupLogPath), { recursive: true });
        const startupLogFd = openSync(startupLogPath, "w", 0o600);
        let child: ChildProcess;
        try {
            child = spawnFunction(
                process.execPath,
                [
                    ...collectNodeLaunchArgs(process.execArgv, env.NODE_OPTIONS),
                    options.daemonModulePath,
                    ...(options.noSandbox === true ? ["--no-sandbox"] : []),
                ],
                {
                    detached: true,
                    env,
                    stdio: ["ignore", startupLogFd, startupLogFd],
                    windowsHide: true,
                },
            );
        } finally {
            closeSync(startupLogFd);
        }
        if (child.pid !== undefined) {
            if (options.isolateProcess !== undefined) {
                options.isolateProcess(child.pid);
            } else if (options.spawnFunction === undefined) {
                isolateProcessInSystemdScope(child.pid, {
                    description: "Portable DevShell Control daemon",
                    env: process.env,
                    optOutValue: env[SYSTEMD_SCOPE_ENV],
                    unitPrefix: "portable-devshell-control",
                });
            }
        }
        child.unref();
        return child;
    }
}

export class ControlLogger implements ControlLoggerPort {
    #dirReady = false;
    readonly #logsDir: string;
    readonly path: string;

    constructor(homeDirectory?: string) {
        this.#logsDir = join(
            new ControlPathHome(homeDirectory).controlHomeDir,
            "logs",
        );
        this.path = join(this.#logsDir, "control.log");
    }

    async info(message: string): Promise<void> {
        await this.write("INFO", message);
    }

    async infoBatch(messages: readonly string[]): Promise<void> {
        if (messages.length === 0) return;
        const timestamp = new Date().toISOString();
        const payload = `${messages.map((message) => `[${timestamp}] INFO ${message}`).join("\n")}\n`;
        await this.#appendRaw(payload);
    }

    async error(message: string): Promise<void> {
        await this.write("ERROR", message);
    }

    async readAll(): Promise<string> {
        try {
            return await readFile(this.path, "utf8");
        } catch (error) {
            if (isFileMissingError(error)) {
                return "";
            }
            throw error;
        }
    }

    async write(level: string, message: string): Promise<void> {
        await this.#appendRaw(`[${new Date().toISOString()}] ${level} ${message}\n`);
    }

    async #appendRaw(content: string): Promise<void> {
        if (!this.#dirReady) {
            await mkdir(this.#logsDir, { recursive: true });
            this.#dirReady = true;
        }
        try {
            await appendFile(this.path, content, "utf8");
        } catch (error) {
            if (!isFileMissingError(error)) throw error;
            await mkdir(this.#logsDir, { recursive: true });
            await appendFile(this.path, content, "utf8");
        }
    }
}

export class ControlPidFile implements ControlPidFilePort {
    readonly path: string;

    constructor(homeDirectory?: string) {
        this.path = join(
            new ControlPathHome(homeDirectory).controlHomeDir,
            "control.pid",
        );
    }

    async read(): Promise<number | undefined> {
        try {
            const source = (await readFile(this.path, "utf8")).trim();
            const pid = Number.parseInt(source, 10);
            return source.length > 0 && Number.isSafeInteger(pid) && pid > 0
                ? pid
                : undefined;
        } catch (error) {
            if (isFileMissingError(error)) {
                return undefined;
            }
            throw error;
        }
    }

    async write(pid = process.pid): Promise<void> {
        await mkdir(dirname(this.path), { recursive: true });
        await writeFile(this.path, `${pid}\n`, "utf8");
    }

    async remove(): Promise<void> {
        await rm(this.path, { force: true });
    }
}

export class ControlLifecycleManager {
    readonly #launchOptions: Partial<ControlDaemonLaunchOptions>;
    readonly #lifecycleLock: ControlLifecycleFileLock;
    readonly #logger: ControlLoggerPort;
    readonly #pidFile: ControlPidFilePort;
    readonly #processIdentity: (pid: number) => Promise<ControlProcessIdentity>;
    readonly #processIsRunning: (pid: number) => boolean;
    readonly #rpcClient: ControlLifecycleRpcClient;
    readonly #socketFile: ControlSocketFilePort;
    readonly #startupLogPath: string;
    readonly #startWaitTimeoutMs: number;
    readonly #signalProcess: (pid: number, signal: NodeJS.Signals) => void;
    readonly #waitTimeoutMs: number;

    constructor(options: ControlLifecycleManagerOptions = {}) {
        this.#logger =
            options.logger ?? new ControlLogger(options.homeDirectory);
        this.#pidFile =
            options.pidFile ?? new ControlPidFile(options.homeDirectory);
        this.#socketFile =
            options.socketFile ?? new ControlSocketFile(options.xdgRuntimeDir);
        this.#startupLogPath =
            options.startupLogPath ??
            controlStartupLogPath(options.homeDirectory);
        this.#waitTimeoutMs = options.waitTimeoutMs ?? 5_000;
        // Cold startup installs the builtin Extensions before advertising
        // readiness. Keep its deadline separate from the normal 5s RPC/stop
        // budget; nine bundled Extensions can exceed 15s on CI runners.
        this.#startWaitTimeoutMs =
            options.startWaitTimeoutMs ?? options.waitTimeoutMs ?? 45_000;
        this.#processIsRunning = options.processIsRunning ?? processIsRunning;
        this.#processIdentity =
            options.processIdentity ??
            ((pid) =>
                identifyControlProcess(pid, {
                    daemonModulePath: options.daemonModulePath,
                    homeDirectory: options.homeDirectory,
                    xdgRuntimeDir: options.xdgRuntimeDir,
                }));
        this.#signalProcess = options.signalProcess ?? sendSignal;
        this.#launchOptions = {
            daemonModulePath: options.daemonModulePath,
            env: options.env,
            homeDirectory: options.homeDirectory,
            noSandbox: options.noSandbox,
            spawnFunction: options.spawnFunction,
            startupLogPath: this.#startupLogPath,
            xdgRuntimeDir: options.xdgRuntimeDir,
        };
        this.#rpcClient =
            options.rpcClient ??
            createSocketControlLifecycleRpcClient(
                this.#socketFile.path,
                options.requestTimeoutMs ??
                    Math.min(this.#waitTimeoutMs, 1_000),
            );
        const lifecycleLockDirectory =
            this.#socketFile.runtimeDir ?? dirname(this.#pidFile.path);
        this.#lifecycleLock = new ControlLifecycleFileLock(
            join(lifecycleLockDirectory, "control.lifecycle.lock"),
            this.#processIsRunning,
            this.#waitTimeoutMs,
        );
    }

    async start(options: { noSandbox?: boolean } = {}): Promise<ControlLifecycleStatus> {
        return await this.#lifecycleLock.runExclusive(async () => {
            const current = (await this.#probeStatus()).status;
            const noSandbox = options.noSandbox ?? this.#launchOptions.noSandbox ?? false;
            if (current.running && noSandbox)
                throw new Error("Control is already running. Use devshell restart --no-sandbox to change its launch mode.");
            if (current.running && current.ready) {
                return current;
            }
            if (current.running) {
                return await this.#awaitReady(this.#startWaitTimeoutMs);
            }
            if (
                current.pid !== undefined &&
                this.#processIsRunning(current.pid)
            ) {
                const identity = await this.#processIdentity(current.pid);
                if (identity === "control") {
                    await this.#terminateProcess(current.pid);
                } else if (identity === "unknown") {
                    throw new Error(
                        `Control PID file points to live process ${current.pid}, but the control RPC endpoint is unavailable and the process identity could not be verified. Refusing to replace an unknown process.`,
                    );
                }
            }

            await this.#cleanupRuntimeFiles(current.pid);
            await this.#socketFile.ensureRuntimeDir();
            const daemonModulePath = this.#launchOptions.daemonModulePath;
            if (daemonModulePath === undefined) {
                throw new Error(
                    "Control lifecycle start requires daemonModulePath.",
                );
            }

            const child = ControlDaemonLauncher.spawnDetached({
                ...this.#launchOptions,
                daemonModulePath,
                noSandbox,
            });
            const pid = child.pid;
            if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) {
                throw new Error(
                    "Control daemon spawn did not return a process id.",
                );
            }

            try {
                await this.#pidFile.write(pid);
                return await this.#waitFor(
                    async () => {
                        const status = await this.status();
                        if (status.running && status.ready) {
                            return status;
                        }
                        if (!this.#processIsRunning(pid)) {
                            throw new Error(
                                `control server process ${pid} exited before becoming ready`,
                            );
                        }
                        return undefined;
                    },
                    "control server did not become ready",
                    this.#startWaitTimeoutMs,
                );
            } catch (error) {
                await this.#terminateProcess(pid).catch(() => undefined);
                await this.#cleanupRuntimeFiles(pid);
                throw new Error(await this.#renderStartFailure(error));
            }
        });
    }

    async stop(): Promise<ControlLifecycleStatus> {
        return await this.#lifecycleLock.runExclusive(async () => {
            const probe = await this.#probeStatus();
            const current = probe.status;
            const pid = current.pid;
            if (current.running) {
                try {
                    await this.#rpcClient.request("shutdown");
                } catch {
                    // The daemon may close the connection before the response reaches the client.
                }
            }

            if (pid !== undefined && this.#processIsRunning(pid)) {
                if (!current.running) {
                    const identity = await this.#processIdentity(pid);
                    if (identity === "control") {
                        await this.#terminateProcess(pid);
                    } else if (identity === "unknown") {
                        throw new Error(
                            `Control PID file points to live process ${pid}, but the control RPC endpoint is unavailable. Refusing to signal an unverified process.`,
                        );
                    }
                }
                if (current.running && probe.verifiedPid !== undefined) {
                    try {
                        await this.#waitForProcessExit(
                            pid,
                            "control server did not stop",
                        );
                    } catch {
                        await this.#terminateProcess(pid);
                    }
                } else if (current.running) {
                    await this.#waitForProcessExit(
                        pid,
                        `control server process ${pid} did not stop; its PID could not be verified over RPC`,
                    );
                }
            } else if (current.running) {
                await this.#waitFor(async () => {
                    const status = await this.status();
                    return status.running ? undefined : true;
                }, "control server did not stop");
            }

            await this.#cleanupRuntimeFiles(pid);
            return await this.status();
        });
    }

    async status(options?: { includeMemory?: boolean }): Promise<ControlLifecycleStatus> {
        return (await this.#probeStatus(options)).status;
    }

    async #probeStatus(
        options?: { includeMemory?: boolean },
    ): Promise<ControlLifecycleProbe> {
        const recordedPid = await this.#pidFile.read();
        try {
            const result = await this.#rpcClient.request("status", options);
            if (
                !isJsonRecord(result) ||
                typeof result.instanceCount !== "number"
            ) {
                throw new Error("Invalid core.status response.");
            }
            const reportedPid = isPositiveInteger(result.pid)
                ? result.pid
                : undefined;
            const memory = readMemorySnapshot(result.memory);
            const instanceLoadFailures = readInstanceLoadFailures(
                result.instanceLoadFailures,
            );
            return {
                status: {
                    instanceCount: result.instanceCount,
                    ...(instanceLoadFailures === undefined
                        ? {}
                        : { instanceLoadFailures }),
                    ...(memory === undefined ? {} : { memory }),
                    pid: reportedPid ?? recordedPid,
                    ready: readReady(result),
                    running: true,
                    ...(result.runtimeStale === true
                        ? { runtimeStale: true }
                        : {}),
                    ...(result.sandboxEnabled === false
                        ? { sandboxEnabled: false }
                        : {}),
                },
                verifiedPid: reportedPid,
            };
        } catch {
            return {
                status: {
                    instanceCount: 0,
                    pid: recordedPid,
                    ready: false,
                    running: false,
                },
            };
        }
    }

    async #awaitReady(timeoutMs: number): Promise<ControlLifecycleStatus> {
        return await this.#waitFor(
            async () => {
                const status = await this.status();
                return status.running && status.ready ? status : undefined;
            },
            "control server did not become ready",
            timeoutMs,
        );
    }

    async logs(): Promise<string> {
        return await this.#logger.readAll();
    }

    async #cleanupRuntimeFiles(expectedPid: number | undefined): Promise<void> {
        const currentPid = await this.#pidFile.read();
        if (
            expectedPid !== undefined &&
            currentPid !== undefined &&
            currentPid !== expectedPid
        ) {
            return;
        }
        await this.#pidFile.remove();
        await this.#socketFile.remove();
    }

    async #terminateProcess(pid: number): Promise<void> {
        if (!this.#processIsRunning(pid)) {
            return;
        }
        this.#signalProcess(pid, "SIGTERM");
        try {
            await this.#waitForProcessExit(
                pid,
                `control process ${pid} did not terminate`,
            );
            return;
        } catch {
            this.#signalProcess(pid, "SIGKILL");
        }
        await this.#waitForProcessExit(
            pid,
            `control process ${pid} did not terminate after SIGKILL`,
        );
    }

    async #waitFor<T>(
        factory: () => Promise<T | undefined>,
        timeoutMessage: string,
        timeoutMs = this.#waitTimeoutMs,
    ): Promise<T> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const value = await factory();
            if (value !== undefined) {
                return value;
            }
            const remaining = deadline - Date.now();
            if (remaining > 0) await sleep(Math.min(50, remaining));
        }
        const finalValue = await factory();
        if (finalValue !== undefined) {
            return finalValue;
        }
        throw new Error(timeoutMessage);
    }

    async #waitForProcessExit(
        pid: number,
        timeoutMessage: string,
    ): Promise<void> {
        await this.#waitFor(
            async () => (this.#processIsRunning(pid) ? undefined : true),
            timeoutMessage,
        );
    }

    async #renderStartFailure(error: unknown): Promise<string> {
        const message = error instanceof Error ? error.message : String(error);
        const tail = tailLines(
            await readOptionalFile(this.#startupLogPath),
            80,
        );
        return tail.length === 0
            ? `${message}\ncontrol startup log (${this.#startupLogPath}) is empty.`
            : `${message}\ncontrol startup log (${this.#startupLogPath}):\n${tail}`;
    }
}

class ControlLifecycleFileLock {
    readonly #path: string;
    readonly #processIsRunning: (pid: number) => boolean;
    readonly #waitTimeoutMs: number;

    constructor(
        path: string,
        processIsRunningFactory: (pid: number) => boolean,
        waitTimeoutMs: number,
    ) {
        this.#path = path;
        this.#processIsRunning = processIsRunningFactory;
        this.#waitTimeoutMs = waitTimeoutMs;
    }

    async runExclusive<T>(factory: () => Promise<T>): Promise<T> {
        const release = await this.#acquire();
        try {
            return await factory();
        } finally {
            await release();
        }
    }

    async #acquire(): Promise<() => Promise<void>> {
        await mkdir(dirname(this.#path), { recursive: true });
        const deadline = Date.now() + this.#waitTimeoutMs;
        while (Date.now() < deadline) {
            try {
                const handle = await open(this.#path, "wx", 0o600);
                try {
                    await handle.writeFile(`${process.pid}\n`, "utf8");
                } finally {
                    await handle.close();
                }
                return async () => {
                    if (
                        (await readPositiveInteger(this.#path)) === process.pid
                    ) {
                        await rm(this.#path, { force: true });
                    }
                };
            } catch (error) {
                if (!isFileExistsError(error)) {
                    throw error;
                }
            }

            const ownerPid = await readPositiveInteger(this.#path);
            if (ownerPid !== undefined && !this.#processIsRunning(ownerPid)) {
                await rm(this.#path, { force: true });
                continue;
            }
            if (
                ownerPid === undefined &&
                (await fileAgeMs(this.#path)) > this.#waitTimeoutMs
            ) {
                await rm(this.#path, { force: true });
                continue;
            }
            await sleep(50);
        }
        throw new Error(
            `Timed out waiting for control lifecycle lock ${this.#path}.`,
        );
    }
}

function createSocketControlLifecycleRpcClient(
    socketPath: string,
    requestTimeoutMs: number,
): ControlLifecycleRpcClient {
    return {
        request: async (operation, options) => {
            const endpoint = new Endpoint({
                connectChannel: async (signal) =>
                    await LocalChannel.connect(socketPath, {
                        signal,
                        socketFactory: (path) => {
                            const socket = createConnection(path);
                            socket.setTimeout(requestTimeoutMs, () => {
                                socket.destroy(
                                    new Error(
                                        `Control RPC request timed out after ${requestTimeoutMs}ms.`,
                                    ),
                                );
                            });
                            return socket;
                        },
                    }),
            });
            try {
                const server = createServerTransport(endpoint, {
                    clientKind: "cli",
                });
                await server.hello();
                return operation === "status"
                    ? await server.status(options)
                    : await server.shutdown();
            } finally {
                endpoint.close();
            }
        },
    };
}

// Bound the nursery rather than the live Old Generation. Control mostly
// handles short-lived RPC, JSON and audit allocations; a workstation-sized
// default nursery delays their collection and retains native backing stores.
const DEFAULT_CONTROL_SEMI_SPACE_SIZE_MIB = 8;

function collectNodeLaunchArgs(
    execArgv: readonly string[],
    nodeOptions: string | undefined,
): string[] {
    const args: string[] = [];
    const heapSizeFlag = /^--(?:max[-_]semi[-_]space[-_]size|max[-_]heap[-_]size)(?:=|$)/u;
    for (let index = 0; index < execArgv.length; index += 1) {
        const current = execArgv[index]!;
        if (
            (current === "--import" || current === "--loader" ||
                (heapSizeFlag.test(current) && !current.includes("="))) &&
            execArgv[index + 1] !== undefined
        ) {
            args.push(current, execArgv[index + 1]!);
            index += 1;
        } else if (
            current.startsWith("--import=") ||
            current.startsWith("--loader=") ||
            heapSizeFlag.test(current)
        ) {
            args.push(current);
        } else if (current === "--experimental-transform-types") {
            args.push(current);
        }
    }
    // NODE_OPTIONS is inherited unchanged. Do not override an explicit
    // semispace or combined heap limit with a command-line default.
    const environmentHeapSize = /(?:^|[\s"'])--(?:max[-_]semi[-_]space[-_]size|max[-_]heap[-_]size)(?=$|[=\s"'])/u;
    if (!args.some((argument) => heapSizeFlag.test(argument)) &&
        !environmentHeapSize.test(nodeOptions ?? "")) {
        args.push(`--max-semi-space-size=${DEFAULT_CONTROL_SEMI_SPACE_SIZE_MIB}`);
    }
    return args;
}

function controlStartupLogPath(homeDirectory?: string): string {
    return join(
        new ControlPathHome(homeDirectory).controlHomeDir,
        "logs",
        "control.startup.log",
    );
}

async function readOptionalFile(path: string): Promise<string> {
    try {
        return await readFile(path, "utf8");
    } catch (error) {
        if (isFileMissingError(error)) return "";
        throw error;
    }
}

async function fileAgeMs(path: string): Promise<number> {
    try {
        return Date.now() - (await stat(path)).mtimeMs;
    } catch (error) {
        return isFileMissingError(error) ? 0 : Number.POSITIVE_INFINITY;
    }
}

function isFileExistsError(error: unknown): error is NodeJS.ErrnoException {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "EEXIST"
    );
}

function isFileMissingError(error: unknown): error is NodeJS.ErrnoException {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
    );
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
    return (
        typeof value === "number" && Number.isSafeInteger(value) && value > 0
    );
}

function readReady(result: Record<string, unknown>): boolean {
    // Legacy Control daemons predate the readiness field; treat a missing or
    // non-boolean value as ready so a newer CLI can still start them.
    return typeof result.ready === "boolean" ? result.ready : true;
}

function readMemorySnapshot(
    value: unknown,
): ControlServerMemorySnapshot | undefined {
    if (!isJsonRecord(value)) return undefined;
    const fields = [
        "rssBytes",
        "heapUsedBytes",
        "heapTotalBytes",
        "externalBytes",
        "arrayBuffersBytes",
        "heapSizeLimitBytes",
        "mallocedMemoryBytes",
    ] as const;
    for (const field of fields) {
        if (typeof value[field] !== "number" || !Number.isFinite(value[field]))
            return undefined;
    }
    const activeExtensions =
        Array.isArray(value.activeExtensions) &&
        value.activeExtensions.every((entry) => typeof entry === "string")
            ? [...value.activeExtensions]
            : undefined;
    return {
        ...(activeExtensions === undefined ? {} : { activeExtensions }),
        arrayBuffersBytes: value.arrayBuffersBytes as number,
        externalBytes: value.externalBytes as number,
        heapSizeLimitBytes: value.heapSizeLimitBytes as number,
        heapTotalBytes: value.heapTotalBytes as number,
        heapUsedBytes: value.heapUsedBytes as number,
        mallocedMemoryBytes: value.mallocedMemoryBytes as number,
        rssBytes: value.rssBytes as number,
    };
}

function processIsRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return !(
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "ESRCH"
        );
    }
}

async function identifyControlProcess(
    pid: number,
    options: {
        daemonModulePath?: string;
        homeDirectory?: string;
        xdgRuntimeDir?: string;
    },
): Promise<ControlProcessIdentity> {
    if (
        process.platform !== "linux" ||
        options.daemonModulePath === undefined
    ) {
        return "unknown";
    }

    try {
        const [cmdline, executable, environment] = await Promise.all([
            readFile(`/proc/${pid}/cmdline`, "utf8"),
            readlink(`/proc/${pid}/exe`),
            readFile(`/proc/${pid}/environ`, "utf8"),
        ]);
        const argv = cmdline.split("\0").filter((value) => value.length > 0);
        if (argv.length === 0) return "unknown";
        if (!["node", "nodejs"].includes(basename(executable))) return "other";
        if (argv.includes("-e") || argv.includes("--eval")) return "other";

        const expectedModule = resolve(options.daemonModulePath);
        const ownsModule = argv
            .slice(1)
            .some(
                (argument) =>
                    argument === options.daemonModulePath ||
                    (argument.startsWith("/") &&
                        resolve(argument) === expectedModule),
            );
        if (!ownsModule) return "other";

        const values = new Map(
            environment
                .split("\0")
                .filter((entry) => entry.length > 0)
                .map((entry) => {
                    const separator = entry.indexOf("=");
                    return separator === -1
                        ? ([entry, ""] as const)
                        : ([
                              entry.slice(0, separator),
                              entry.slice(separator + 1),
                          ] as const);
                }),
        );
        const expectedHome = options.homeDirectory ?? process.env.HOME;
        if (expectedHome !== undefined && values.get("HOME") !== expectedHome)
            return "other";
        const expectedRuntime =
            options.xdgRuntimeDir ?? process.env.XDG_RUNTIME_DIR;
        if (
            expectedRuntime !== undefined &&
            values.get("XDG_RUNTIME_DIR") !== expectedRuntime
        )
            return "other";
        return "control";
    } catch (error) {
        if (isFileMissingError(error)) return "other";
        return "unknown";
    }
}

async function readPositiveInteger(path: string): Promise<number | undefined> {
    try {
        const source = (await readFile(path, "utf8")).trim();
        const value = Number.parseInt(source, 10);
        return source.length > 0 && Number.isSafeInteger(value) && value > 0
            ? value
            : undefined;
    } catch (error) {
        if (isFileMissingError(error)) {
            return undefined;
        }
        throw error;
    }
}

function sendSignal(pid: number, signal: NodeJS.Signals): void {
    try {
        process.kill(pid, signal);
    } catch (error) {
        if (!(
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "ESRCH"
        )) {
            throw error;
        }
    }
}

function readInstanceLoadFailures(
    value: unknown,
): ControlInstanceLoadFailure[] | undefined {
    if (!Array.isArray(value) || value.length === 0) return undefined;
    const failures: ControlInstanceLoadFailure[] = [];
    for (const entry of value) {
        if (
            typeof entry === "object" &&
            entry !== null &&
            !Array.isArray(entry) &&
            typeof (entry as Record<string, unknown>).instance === "string" &&
            typeof (entry as Record<string, unknown>).message === "string"
        ) {
            failures.push({
                instance: (entry as Record<string, unknown>).instance as string,
                message: (entry as Record<string, unknown>).message as string,
            });
        }
    }
    return failures.length === 0 ? undefined : failures;
}

function tailLines(source: string, limit: number): string {
    const lines = source
        .trim()
        .split("\n")
        .filter((line) => line.length > 0);
    return lines.length === 0 ? "" : lines.slice(-limit).join("\n");
}
