#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { ControlIpcConnector } from "@portable-devshell/harness-bridge-devshell";
import type { DriverStatusEntry } from "@portable-devshell/harness-contracts";
import { compactObj, formatErrorMessage, isRecord } from "@portable-devshell/harness-driver-core";

import { HarnessOrchestrator } from "./orchestrator/Orchestrator.js";
import {
    isProcessAlive,
    readRuntimeState,
    removeRuntimeState,
    writeRuntimeState,
    type HarnessRuntimeState,
} from "./RuntimeState.js";
import { HarnessDaemonServer, type StartedHarnessDaemonServer } from "./server/Server.js";
import { isValidWebDistDir, readWebDistPointer } from "./server/StaticAssets.js";
import { EventStore } from "./storage/EventStore.js";
const execFileAsync = promisify(execFile);
export const DEFAULT_HARNESS_PORT = 17920;
const SUBCOMMANDS = new Set<DaemonCliSubcommand>([
    "up",
    "status",
    "open",
    "stop",
    "doctor",
    "help",
]);
export type DaemonCliSubcommand = "up" | "status" | "open" | "stop" | "doctor" | "help";
export interface DaemonCliOptions {
    readonly command: DaemonCliSubcommand;
    readonly host: string;
    readonly port: number;
    readonly portExplicit: boolean;
    readonly dataDir: string;
    readonly dataDirExplicit: boolean;
    readonly webDistDir?: string;
    readonly gatewayToken?: string;
    readonly tokenFromEnv: boolean;
    readonly controlUrl?: string;
    readonly controlToken?: string;
    readonly openBrowser: boolean;
    readonly watchStdin: boolean;
    readonly jsonReady: boolean;
}
export interface RunningHarnessDaemon {
    readonly store: EventStore;
    readonly orchestrator: HarnessOrchestrator;
    readonly server: StartedHarnessDaemonServer;
    readonly controlConnector?: ControlIpcConnector;
    close(): Promise<void>;
}
const defaultWebDist = () => {
    const dir = resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist");
    return existsSync(dir) ? dir : undefined;
};
export function parseDaemonCliArgs(
    argv: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
): DaemonCliOptions {
    const envDir = env.DEVSHELL_HARNESS_DATA_DIR?.trim() || env.DEVSHELL_HARNESS_HOME?.trim();
    const hasSub = Boolean(argv[0] && SUBCOMMANDS.has(argv[0] as DaemonCliSubcommand));
    const s = {
        command: (hasSub ? argv[0] : "up") as DaemonCliSubcommand,
        host: env.DEVSHELL_HARNESS_HOST ?? "127.0.0.1",
        port: env.DEVSHELL_HARNESS_PORT
            ? Number.parseInt(env.DEVSHELL_HARNESS_PORT, 10)
            : DEFAULT_HARNESS_PORT,
        portExplicit: Boolean(env.DEVSHELL_HARNESS_PORT),
        dataDir: envDir || join(homedir(), ".devshell", "extensions", "harness"),
        dataDirExplicit: Boolean(envDir),
        webDistDir: env.DEVSHELL_HARNESS_WEB_DIST ?? defaultWebDist(),
        gatewayToken: env.DEVSHELL_HARNESS_GATEWAY_TOKEN,
        tokenFromEnv: Boolean(env.DEVSHELL_HARNESS_GATEWAY_TOKEN),
        controlUrl: env.DEVSHELL_CONTROL_URL,
        controlToken: env.DEVSHELL_CONTROL_TOKEN,
        openBrowser: false,
        watchStdin: false,
        jsonReady: false,
    };
    const vals: Record<string, (v: string) => void> = {
        "--host": (v) => (s.host = v),
        "--port": (v) => ((s.port = Number.parseInt(v, 10)), (s.portExplicit = true)),
        "--data-dir": (v) => ((s.dataDir = v), (s.dataDirExplicit = true)),
        "--web-dist": (v) => (s.webDistDir = v),
        "--gateway-token": (v) => ((s.gatewayToken = v), (s.tokenFromEnv = false)),
        "--control-url": (v) => (s.controlUrl = v),
        "--control-token": (v) => (s.controlToken = v),
    };
    for (let i = hasSub ? 1 : 0; i < argv.length; i += 1) {
        const arg = argv[i]!;
        if (arg === "-h" || arg === "--help") s.command = "help";
        else if (arg === "--open") s.openBrowser = true;
        else if (arg === "--watch-stdin") s.watchStdin = true;
        else if (arg === "--json") s.jsonReady = true;
        else if (vals[arg] && argv[i + 1] !== undefined) vals[arg]!(argv[++i]!);
    }
    if (!Number.isInteger(s.port) || s.port < 0 || s.port > 65535)
        throw new Error(`Invalid --port value: ${String(s.port)}`);
    return {
        ...s,
        dataDir: resolve(s.dataDir),
        ...compactObj({
            webDistDir: s.webDistDir ? resolve(s.webDistDir) : undefined,
            gatewayToken: s.gatewayToken,
            controlUrl: s.controlUrl,
            controlToken: s.controlToken,
        }),
    };
}
export interface DaemonLockHandle {
    readonly lockPath: string;
    release(): Promise<void>;
    releaseSync(): void;
}
export const getDaemonLockPath = (dataDir: string): string => join(resolve(dataDir), "daemon.lock");
interface DaemonLockRecord {
    readonly pid: number;
    readonly startedAt: string;
}
function parseDaemonLockRecord(raw: string): DaemonLockRecord | undefined {
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (
            isRecord(parsed) &&
            typeof parsed.pid === "number" &&
            Number.isInteger(parsed.pid) &&
            parsed.pid > 0 &&
            typeof parsed.startedAt === "string"
        ) {
            return { pid: parsed.pid, startedAt: parsed.startedAt };
        }
    } catch {
        // corrupt or partially written lockfile
    }
    return undefined;
}
export async function acquireDaemonLock(dataDir: string): Promise<DaemonLockHandle> {
    const resolvedDir = resolve(dataDir);
    const lockPath = getDaemonLockPath(resolvedDir);
    await mkdir(resolvedDir, { recursive: true });
    const record: DaemonLockRecord = { pid: process.pid, startedAt: new Date().toISOString() };
    const payload = `${JSON.stringify(record)}\n`;
    const maxAttempts = 4;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            const fh = await open(lockPath, "wx", 0o600);
            try {
                await fh.writeFile(payload, "utf8");
            } finally {
                await fh.close();
            }
            let released = false;
            const releaseSync = () => {
                if (released) return;
                released = true;
                try {
                    const current = parseDaemonLockRecord(readFileSync(lockPath, "utf8"));
                    if (current && current.pid !== record.pid) return;
                    unlinkSync(lockPath);
                } catch {
                    // already removed or inaccessible
                }
            };
            const release = async () => {
                if (released) return;
                released = true;
                try {
                    const current = parseDaemonLockRecord(await readFile(lockPath, "utf8"));
                    if (current && current.pid !== record.pid) return;
                } catch {
                    // missing or corrupt
                }
                await unlink(lockPath).catch(() => undefined);
            };
            return { lockPath, release, releaseSync };
        } catch (err) {
            if ((err as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") throw err;
            let raw: string | undefined;
            try {
                raw = await readFile(lockPath, "utf8");
            } catch (readErr) {
                if ((readErr as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
                throw readErr;
            }
            let existing = parseDaemonLockRecord(raw);
            if (!existing) {
                // Brief pause in case a concurrent process is between open("wx") and writeFile().
                const fileStat = await stat(lockPath).catch(() => undefined);
                if (fileStat && Date.now() - fileStat.mtimeMs < 1_000) {
                    await new Promise((r) => setTimeout(r, 50));
                    const retried = await readFile(lockPath, "utf8").catch(() => undefined);
                    if (retried === undefined) continue;
                    existing = parseDaemonLockRecord(retried);
                }
            }
            if (existing && isProcessAlive(existing.pid)) {
                throw new Error(
                    `Another Harness daemon is already running for ${resolvedDir} (pid ${existing.pid}, started ${existing.startedAt}).`,
                );
            }
            await unlink(lockPath).catch(() => undefined);
        }
    }
    throw new Error(`Failed to acquire Harness daemon lock at ${lockPath}.`);
}
export async function startHarnessDaemon(options: DaemonCliOptions): Promise<RunningHarnessDaemon> {
    const lock = await acquireDaemonLock(options.dataDir);
    let store: EventStore | undefined;
    let controlConnector: ControlIpcConnector | undefined;
    let orchestrator: HarnessOrchestrator | undefined;
    let server: StartedHarnessDaemonServer | undefined;
    try {
        const pointerWebDist = await readWebDistPointer(options.dataDir).catch(() => undefined);
        const effectiveWebDistDir =
            pointerWebDist && isValidWebDistDir(pointerWebDist)
                ? pointerWebDist
                : options.webDistDir;
        store = new EventStore({ dbPath: join(options.dataDir, "harness.db") });
        controlConnector = new ControlIpcConnector(
            compactObj({ controlUrl: options.controlUrl, controlToken: options.controlToken }),
        );
        await controlConnector.probe().catch(() => false);
        orchestrator = new HarnessOrchestrator({
            store,
            controlClient: controlConnector,
            dataDir: options.dataDir,
        });
        await orchestrator.start();
        const gatewayToken = options.gatewayToken ?? randomBytes(18).toString("base64url");
        const maxAttempts = options.portExplicit ? 1 : 20;
        let lastError: unknown;
        for (let offset = 0; offset < maxAttempts; offset += 1) {
            try {
                server = await new HarnessDaemonServer({
                    orchestrator,
                    host: options.host,
                    port: options.port === 0 ? 0 : options.port + offset,
                    dataDir: options.dataDir,
                    ...compactObj({
                        gatewayToken: gatewayToken || undefined,
                        webDistDir: effectiveWebDistDir,
                    }),
                }).start();
                break;
            } catch (err) {
                lastError = err;
                if (
                    (err as NodeJS.ErrnoException | undefined)?.code !== "EADDRINUSE" ||
                    offset + 1 >= maxAttempts
                )
                    throw err;
            }
        }
        if (!server) throw lastError ?? new Error("Failed to bind Harness daemon HTTP server.");
        await writeRuntimeState(options.dataDir, {
            pid: process.pid,
            host: server.host,
            port: server.port,
            url: server.url,
            wsUrl: server.wsUrl,
            rpcUrl: server.rpcUrl,
            dataDir: options.dataDir,
            startedAt: new Date().toISOString(),
            ...compactObj({ token: server.gatewayToken }),
        });
    } catch (err) {
        await server?.close().catch(() => undefined);
        await orchestrator?.close().catch(() => undefined);
        await controlConnector?.close().catch(() => undefined);
        store?.close();
        await lock.release().catch(() => undefined);
        throw err;
    }
    const onProcessExit = () => lock.releaseSync();
    process.once("exit", onProcessExit);
    let closed = false;
    return {
        store,
        orchestrator,
        server,
        controlConnector,
        close: async () => {
            if (closed) return;
            closed = true;
            process.off("exit", onProcessExit);
            await removeRuntimeState(options.dataDir, process.pid).catch(() => undefined);
            await server.close();
            await orchestrator.close();
            await controlConnector.close().catch(() => undefined);
            store.close();
            await lock.release().catch(() => undefined);
        },
    };
}
const authUrl = (base: string, token?: string) =>
    token ? `${base}/?token=${encodeURIComponent(token)}` : `${base}/`;
const formatDriver = (e: DriverStatusEntry) =>
    `    ${e.config.id.padEnd(16)} ${e.available ? "ready" : "unavailable"}${e.version ? (/^\d/u.test(e.version) ? ` v${e.version}` : ` ${e.version}`) : ""}${!e.available && e.detail ? ` (${e.detail})` : ""}`;
function openExternalUrl(targetUrl: string): void {
    const cmd =
        process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    try {
        spawn(cmd, process.platform === "win32" ? ["/c", "start", "", targetUrl] : [targetUrl], {
            detached: true,
            stdio: "ignore",
        }).unref();
    } catch {
        /* best-effort */
    }
}
export function resolveRuntimeStateDiscoveryDirs(
    options: Pick<DaemonCliOptions, "dataDir" | "dataDirExplicit">,
    env: NodeJS.ProcessEnv = process.env,
): string[] {
    if (options.dataDirExplicit) return [resolve(options.dataDir)];
    const extDir = resolve(
        env.PORTABLE_DEVSHELL_HOME?.trim() || join(homedir(), ".devshell"),
        "control",
        "extensions",
        "state",
        "harness",
    );
    const defDir = resolve(options.dataDir);
    return extDir === defDir ? [extDir] : [extDir, defDir];
}
export async function discoverRunningRuntimeState(
    options: Pick<DaemonCliOptions, "dataDir" | "dataDirExplicit">,
    env: NodeJS.ProcessEnv = process.env,
): Promise<{ state: HarnessRuntimeState; dataDir: string } | undefined> {
    for (const dir of resolveRuntimeStateDiscoveryDirs(options, env)) {
        const state = await readRuntimeState(dir);
        if (state) return { state, dataDir: dir };
    }
    return undefined;
}
async function runSubcommand(options: DaemonCliOptions): Promise<void> {
    const out = (json: unknown, text: string) =>
        void process.stdout.write(options.jsonReady ? `${JSON.stringify(json)}\n` : text);
    if (options.command === "help")
        return void process.stdout.write(
            `Usage: devshell-harness [up|status|open|stop|doctor] [options]\n\nCommands:\n  up (default)   Start the DevShell Harness daemon & WebUI\n  status         Show running daemon status and WebUI URL\n  open           Open the authenticated WebUI URL in your browser\n  stop           Stop the running daemon cleanly\n  doctor         Check Node.js, node:sqlite, Control IPC, and installed CLIs\n\nOptions:\n  --host <host>           Bind host (default: 127.0.0.1)\n  --port <port>           Bind port (default: ${DEFAULT_HARNESS_PORT}, auto-increments if busy)\n  --data-dir <dir>        Data directory (default: ~/.devshell/extensions/harness)\n  --web-dist <dir>        WebUI static bundle directory\n  --open                  Open WebUI in default browser on startup\n  --watch-stdin           Exit when stdin closes\n  --json                  Machine-readable single-line JSON output\n`,
        );
    if (options.command === "doctor") {
        const sqliteAvailable = await import("node:sqlite").then(
            () => true,
            () => false,
        );
        const conn = new ControlIpcConnector(
            compactObj({ controlUrl: options.controlUrl, controlToken: options.controlToken }),
        );
        const controlConnected = await conn.probe().catch(() => false);
        await conn.close().catch(() => undefined);
        const clis = await Promise.all(
            (["claude", "codex", "agy", "opencode"] as const).map(async (name) => {
                try {
                    const { stdout, stderr } = await execFileAsync(name, ["--version"], {
                        timeout: 4_000,
                        maxBuffer: 128 * 1024,
                    });
                    const version = `${stdout}\n${stderr}`
                        .split(/\r?\n/u)
                        .map((l) => l.trim())
                        .find(Boolean);
                    return { name, available: true as const, ...compactObj({ version }) };
                } catch (err) {
                    return {
                        name,
                        available: false as const,
                        detail:
                            (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
                                ? "not installed"
                                : formatErrorMessage(err),
                    };
                }
            }),
        );
        const report = {
            nodeVersion: process.version,
            sqliteAvailable,
            controlConnected,
            dataDir: options.dataDir,
            webDistAvailable: Boolean(options.webDistDir && existsSync(options.webDistDir)),
            clis,
        };
        return out(
            report,
            [
                "DevShell Harness Doctor",
                `  Node.js:      ${report.nodeVersion}`,
                `  node:sqlite:  ${sqliteAvailable ? "ok" : "MISSING (Node >=24 required)"}`,
                `  Control IPC:  ${controlConnected ? "connected" : "offline (standalone mode available)"}`,
                `  WebUI dist:   ${report.webDistAvailable ? options.webDistDir : "not built"}`,
                `  Data Dir:     ${report.dataDir}`,
                "  Agent CLIs:",
                ...clis.map(
                    (c) =>
                        `    ${c.name.padEnd(10)} ${c.available ? `ok (${c.version ?? "installed"})` : `missing (${c.detail ?? "not found"})`}`,
                ),
            ].join("\n") + "\n",
        );
    }
    const found = await discoverRunningRuntimeState(options);
    const state = found?.state;
    if (options.command === "status") {
        if (!state)
            return out(
                { running: false, dataDir: options.dataDir },
                `DevShell Harness is not running (dataDir: ${options.dataDir}).\n`,
            );
        const health = await fetch(`${state.url}/api/health`, {
            signal: AbortSignal.timeout(3_000),
        })
            .then((r) => (r.ok ? (r.json() as Promise<Record<string, unknown>>) : undefined))
            .catch(() => undefined);
        const webUrl = authUrl(state.url, state.token);
        return out(
            {
                running: true,
                pid: state.pid,
                url: state.url,
                webUrl,
                port: state.port,
                dataDir: state.dataDir,
                startedAt: state.startedAt,
                health,
            },
            `DevShell Harness Daemon (running)\n  Web UI:   ${webUrl}\n  PID:      ${state.pid}\n  Control:  ${health?.controlConnected === true ? "connected" : "standalone"}\n  Data Dir: ${state.dataDir}\n  Started:  ${state.startedAt}\n`,
        );
    }
    if (options.command === "open") {
        if (!state) {
            process.stderr.write(
                "DevShell Harness is not running. Start it with: pnpm harness up\n",
            );
            process.exitCode = 1;
            return;
        }
        const webUrl = authUrl(state.url, state.token);
        out({ url: webUrl }, `${webUrl}\n`);
        if (!options.jsonReady) openExternalUrl(webUrl);
        return;
    }
    if (options.command === "stop") {
        if (!state)
            return out(
                { stopped: false, reason: "not_running" },
                "DevShell Harness is not running.\n",
            );
        try {
            process.kill(state.pid, "SIGTERM");
        } catch {
            /* already exited */
        }
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && isProcessAlive(state.pid))
            await new Promise((r) => setTimeout(r, 100));
        const stopped = !isProcessAlive(state.pid);
        if (stopped) await removeRuntimeState(found.dataDir, state.pid).catch(() => undefined);
        if (options.jsonReady || stopped)
            out(
                { stopped, pid: state.pid },
                `Stopped DevShell Harness daemon (pid ${state.pid}).\n`,
            );
        else {
            process.stderr.write(
                `Timed out waiting for DevShell Harness daemon (pid ${state.pid}) to stop.\n`,
            );
            process.exitCode = 1;
        }
    }
}
export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
    const options = parseDaemonCliArgs(argv);
    if (options.command !== "up") return await runSubcommand(options);
    const daemon = await startHarnessDaemon(options);
    const controlConnected = daemon.controlConnector?.isConnected() ?? false;
    const includeToken = !options.tokenFromEnv && daemon.server.gatewayToken !== undefined;
    if (options.jsonReady) {
        process.stdout.write(
            `${JSON.stringify({ ready: true, pid: process.pid, url: daemon.server.url, wsUrl: daemon.server.wsUrl, rpcUrl: daemon.server.rpcUrl, mcpBridgeUrl: daemon.server.mcpBridgeUrl, port: daemon.server.port, host: daemon.server.host, dataDir: options.dataDir, controlConnected, ...(includeToken ? { gatewayToken: daemon.server.gatewayToken } : {}) })}\n`,
        );
    } else {
        const drivers = await daemon.orchestrator.getDriverStatuses().catch(() => []);
        const webUrl = authUrl(daemon.server.url, daemon.server.gatewayToken);
        process.stdout.write(
            [
                "DevShell Harness ready",
                `  Web UI:   ${webUrl}`,
                `  Control:  ${controlConnected ? "connected" : "standalone"}`,
                `  Data Dir: ${options.dataDir}`,
                ...(drivers.length ? ["  Drivers:", ...drivers.map(formatDriver)] : []),
                "",
                "  Tip: Run 'pnpm harness:tui' or 'devshell-harness tui' in another terminal.",
            ].join("\n") + "\n",
        );
        if (options.openBrowser) openExternalUrl(webUrl);
    }
    let shuttingDown = false;
    const onSighup = () => {
        if (shuttingDown) return;
        void daemon.server
            .reloadWebDist()
            .then((reloadedDir) => {
                if (!options.jsonReady) {
                    process.stderr.write(
                        `[devshell-harness] received SIGHUP, reloaded WebUI assets (${reloadedDir ?? "disabled"}).\n`,
                    );
                }
            })
            .catch((err) => {
                process.stderr.write(
                    `[devshell-harness] SIGHUP WebUI reload failed: ${formatErrorMessage(err)}\n`,
                );
            });
    };
    const shutdown = (reason: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        if (process.platform !== "win32") process.off("SIGHUP", onSighup);
        if (!options.jsonReady)
            process.stderr.write(`[devshell-harness] received ${reason}, shutting down...\n`);
        void daemon.close().finally(() => process.exit(0));
    };
    if (process.platform !== "win32") process.on("SIGHUP", onSighup);
    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    if (options.watchStdin) {
        process.stdin.resume();
        process.stdin.once("end", () => shutdown("stdin-end"));
        process.stdin.once("close", () => shutdown("stdin-close"));
    }
}
const isDirectEntry = () => {
    const entry = process.argv[1];
    if (!entry) return false;
    try {
        return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return resolve(entry) === resolve(fileURLToPath(import.meta.url));
    }
};
if (isDirectEntry()) {
    void runCli().catch((err: unknown) => {
        process.stderr.write(
            `[devshell-harness-daemon] fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
        );
        process.exit(1);
    });
}
