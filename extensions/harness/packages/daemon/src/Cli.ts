#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { ControlIpcConnector } from "@portable-devshell/harness-bridge-devshell";
import type { DriverStatusEntry } from "@portable-devshell/harness-contracts";

import { seedDemoWorkspace } from "./DemoSeed.js";
import { EventStore } from "./EventStore.js";
import { HarnessOrchestrator } from "./Orchestrator.js";
import {
    isProcessAlive,
    readRuntimeState,
    removeRuntimeState,
    writeRuntimeState,
    type HarnessRuntimeState,
} from "./RuntimeState.js";
import { HarnessDaemonServer, type StartedHarnessDaemonServer } from "./Server.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_HARNESS_PORT = 17920;
const AUTO_PORT_SCAN_LIMIT = 20;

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
    readonly seedDemo: boolean;
    readonly openBrowser: boolean;
    readonly watchStdin: boolean;
    readonly jsonReady: boolean;
}

function resolveDefaultWebDistDir(): string | undefined {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidate = resolve(here, "../../web/dist");
    return existsSync(candidate) ? candidate : undefined;
}

export function parseDaemonCliArgs(
    argv: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
): DaemonCliOptions {
    let command: DaemonCliSubcommand = "up";
    let startIndex = 0;

    const firstArg = argv[0];
    if (firstArg !== undefined && !firstArg.startsWith("-")) {
        if (
            firstArg === "up" ||
            firstArg === "status" ||
            firstArg === "open" ||
            firstArg === "stop" ||
            firstArg === "doctor" ||
            firstArg === "help"
        ) {
            command = firstArg;
            startIndex = 1;
        }
    }

    let host = env.DEVSHELL_HARNESS_HOST ?? "127.0.0.1";
    let port = env.DEVSHELL_HARNESS_PORT
        ? Number.parseInt(env.DEVSHELL_HARNESS_PORT, 10)
        : DEFAULT_HARNESS_PORT;
    let portExplicit = Boolean(env.DEVSHELL_HARNESS_PORT);
    const envDataDir = env.DEVSHELL_HARNESS_DATA_DIR?.trim() || env.DEVSHELL_HARNESS_HOME?.trim();
    let dataDir = envDataDir || join(homedir(), ".devshell", "extensions", "harness");
    let dataDirExplicit = Boolean(envDataDir && envDataDir.length > 0);
    let webDistDir = env.DEVSHELL_HARNESS_WEB_DIST ?? resolveDefaultWebDistDir();
    let gatewayToken = env.DEVSHELL_HARNESS_GATEWAY_TOKEN;
    let tokenFromEnv =
        env.DEVSHELL_HARNESS_GATEWAY_TOKEN !== undefined &&
        env.DEVSHELL_HARNESS_GATEWAY_TOKEN.length > 0;
    let controlUrl = env.DEVSHELL_CONTROL_URL;
    let controlToken = env.DEVSHELL_CONTROL_TOKEN;
    let seedDemo = false;
    let openBrowser = false;
    let watchStdin = false;
    let jsonReady = false;

    for (let i = startIndex; i < argv.length; i += 1) {
        const arg = argv[i];
        const next = argv[i + 1];
        switch (arg) {
            case "-h":
            case "--help":
                command = "help";
                break;
            case "--host":
                if (next !== undefined) {
                    host = next;
                    i += 1;
                }
                break;
            case "--port":
                if (next !== undefined) {
                    port = Number.parseInt(next, 10);
                    portExplicit = true;
                    i += 1;
                }
                break;
            case "--data-dir":
                if (next !== undefined) {
                    dataDir = next;
                    dataDirExplicit = true;
                    i += 1;
                }
                break;
            case "--web-dist":
                if (next !== undefined) {
                    webDistDir = next;
                    i += 1;
                }
                break;
            case "--gateway-token":
                if (next !== undefined) {
                    gatewayToken = next;
                    tokenFromEnv = false;
                    i += 1;
                }
                break;
            case "--control-url":
                if (next !== undefined) {
                    controlUrl = next;
                    i += 1;
                }
                break;
            case "--control-token":
                if (next !== undefined) {
                    controlToken = next;
                    i += 1;
                }
                break;
            case "--seed-demo":
            case "--demo":
                seedDemo = true;
                break;
            case "--open":
                openBrowser = true;
                break;
            case "--watch-stdin":
                watchStdin = true;
                break;
            case "--json":
                jsonReady = true;
                break;
            default:
                break;
        }
    }

    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid --port value: ${String(port)}`);
    }

    return {
        command,
        host,
        port,
        portExplicit,
        dataDir: resolve(dataDir),
        dataDirExplicit,
        ...(webDistDir ? { webDistDir: resolve(webDistDir) } : {}),
        ...(gatewayToken !== undefined ? { gatewayToken } : {}),
        tokenFromEnv,
        ...(controlUrl !== undefined ? { controlUrl } : {}),
        ...(controlToken !== undefined ? { controlToken } : {}),
        seedDemo,
        openBrowser,
        watchStdin,
        jsonReady,
    };
}

export interface RunningHarnessDaemon {
    readonly store: EventStore;
    readonly orchestrator: HarnessOrchestrator;
    readonly server: StartedHarnessDaemonServer;
    readonly controlConnector?: ControlIpcConnector;
    close(): Promise<void>;
}

async function startServerWithPortFallback(
    options: DaemonCliOptions,
    orchestrator: HarnessOrchestrator,
    gatewayToken: string,
): Promise<StartedHarnessDaemonServer> {
    const maxAttempts = options.portExplicit ? 1 : AUTO_PORT_SCAN_LIMIT;
    let lastError: unknown;
    for (let offset = 0; offset < maxAttempts; offset += 1) {
        const candidatePort = options.port === 0 ? 0 : options.port + offset;
        const daemonServer = new HarnessDaemonServer({
            orchestrator,
            host: options.host,
            port: candidatePort,
            dataDir: options.dataDir,
            ...(gatewayToken.length > 0 ? { gatewayToken } : {}),
            ...(options.webDistDir !== undefined ? { webDistDir: options.webDistDir } : {}),
        });
        try {
            return await daemonServer.start();
        } catch (error: unknown) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            lastError = error;
            if (code === "EADDRINUSE" && offset + 1 < maxAttempts) {
                continue;
            }
            throw error;
        }
    }
    throw lastError ?? new Error("Failed to bind Harness daemon HTTP server.");
}

export async function startHarnessDaemon(options: DaemonCliOptions): Promise<RunningHarnessDaemon> {
    const dbPath = join(options.dataDir, "harness.db");
    const store = new EventStore({ dbPath });

    const controlConnector = new ControlIpcConnector({
        ...(options.controlUrl !== undefined ? { controlUrl: options.controlUrl } : {}),
        ...(options.controlToken !== undefined ? { controlToken: options.controlToken } : {}),
    });
    // Non-fatal probe: daemon runs cleanly in standalone mode if Control is offline
    await controlConnector.probe().catch(() => false);

    const orchestrator = new HarnessOrchestrator({
        store,
        controlClient: controlConnector,
        dataDir: options.dataDir,
        autoStartSchedules: true,
    });
    await orchestrator.start();

    if (options.seedDemo && store.listProjects().length === 0) {
        await seedDemoWorkspace(orchestrator, store);
    }

    const gatewayToken =
        options.gatewayToken !== undefined
            ? options.gatewayToken
            : randomBytes(18).toString("base64url");

    const started = await startServerWithPortFallback(options, orchestrator, gatewayToken);

    await writeRuntimeState(options.dataDir, {
        pid: process.pid,
        host: started.host,
        port: started.port,
        url: started.url,
        wsUrl: started.wsUrl,
        rpcUrl: started.rpcUrl,
        ...(started.gatewayToken !== undefined ? { token: started.gatewayToken } : {}),
        dataDir: options.dataDir,
        startedAt: new Date().toISOString(),
    });

    let closed = false;
    const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        await removeRuntimeState(options.dataDir, process.pid).catch(() => undefined);
        await started.close();
        await orchestrator.close();
        await controlConnector.close().catch(() => undefined);
        store.close();
    };

    return {
        store,
        orchestrator,
        server: started,
        controlConnector,
        close,
    };
}

function buildAuthenticatedUrl(baseUrl: string, token?: string): string {
    if (!token || token.length === 0) {
        return `${baseUrl}/`;
    }
    return `${baseUrl}/?token=${encodeURIComponent(token)}`;
}

function openExternalUrl(targetUrl: string): void {
    const command =
        process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", targetUrl] : [targetUrl];
    try {
        const child = spawn(command, args, {
            detached: true,
            stdio: "ignore",
        });
        child.unref();
    } catch {
        // Best-effort browser launch
    }
}

function formatDriverLine(entry: DriverStatusEntry): string {
    const status = entry.available ? "ready" : "unavailable";
    const version = entry.version
        ? /^\d/u.test(entry.version)
            ? ` v${entry.version}`
            : ` ${entry.version}`
        : "";
    const detail = !entry.available && entry.detail ? ` (${entry.detail})` : "";
    return `    ${entry.config.id.padEnd(16)} ${status}${version}${detail}`;
}

export function resolveRuntimeStateDiscoveryDirs(
    options: Pick<DaemonCliOptions, "dataDir" | "dataDirExplicit">,
    env: NodeJS.ProcessEnv = process.env,
): string[] {
    if (options.dataDirExplicit) {
        return [resolve(options.dataDir)];
    }
    const portableHome =
        env.PORTABLE_DEVSHELL_HOME && env.PORTABLE_DEVSHELL_HOME.trim().length > 0
            ? env.PORTABLE_DEVSHELL_HOME.trim()
            : join(homedir(), ".devshell");
    const controlExtStateDir = resolve(portableHome, "control", "extensions", "state", "harness");
    const defaultDataDir = resolve(options.dataDir);
    if (controlExtStateDir === defaultDataDir) {
        return [controlExtStateDir];
    }
    return [controlExtStateDir, defaultDataDir];
}

export async function discoverRunningRuntimeState(
    options: Pick<DaemonCliOptions, "dataDir" | "dataDirExplicit">,
    env: NodeJS.ProcessEnv = process.env,
): Promise<{ state: HarnessRuntimeState; dataDir: string } | undefined> {
    for (const dir of resolveRuntimeStateDiscoveryDirs(options, env)) {
        const state = await readRuntimeState(dir);
        if (state) {
            return { state, dataDir: dir };
        }
    }
    return undefined;
}

async function runStatusSubcommand(options: DaemonCliOptions): Promise<void> {
    const found = await discoverRunningRuntimeState(options);
    const state = found?.state;
    if (!state) {
        if (options.jsonReady) {
            process.stdout.write(
                `${JSON.stringify({ running: false, dataDir: options.dataDir })}\n`,
            );
        } else {
            process.stdout.write(
                `DevShell Harness is not running (dataDir: ${options.dataDir}).\n`,
            );
        }
        return;
    }

    let health: Record<string, unknown> | undefined;
    try {
        const res = await fetch(`${state.url}/api/health`, {
            signal: AbortSignal.timeout(3_000),
        });
        if (res.ok) {
            health = (await res.json()) as Record<string, unknown>;
        }
    } catch {
        health = undefined;
    }

    const webUrl = buildAuthenticatedUrl(state.url, state.token);
    if (options.jsonReady) {
        process.stdout.write(
            `${JSON.stringify({ running: true, pid: state.pid, url: state.url, webUrl, port: state.port, dataDir: state.dataDir, startedAt: state.startedAt, health })}\n`,
        );
        return;
    }

    process.stdout.write(
        [
            "DevShell Harness Daemon (running)",
            `  Web UI:   ${webUrl}`,
            `  PID:      ${state.pid}`,
            `  Control:  ${health?.controlConnected === true ? "connected" : "standalone"}`,
            `  Data Dir: ${state.dataDir}`,
            `  Started:  ${state.startedAt}`,
        ].join("\n") + "\n",
    );
}

async function runOpenSubcommand(options: DaemonCliOptions): Promise<void> {
    const found = await discoverRunningRuntimeState(options);
    const state = found?.state;
    if (!state) {
        process.stderr.write(`DevShell Harness is not running. Start it with: pnpm harness up\n`);
        process.exitCode = 1;
        return;
    }
    const webUrl = buildAuthenticatedUrl(state.url, state.token);
    if (options.jsonReady) {
        process.stdout.write(`${JSON.stringify({ url: webUrl })}\n`);
    } else {
        process.stdout.write(`${webUrl}\n`);
        openExternalUrl(webUrl);
    }
}

async function runStopSubcommand(options: DaemonCliOptions): Promise<void> {
    const found = await discoverRunningRuntimeState(options);
    const state = found?.state;
    if (!state) {
        if (options.jsonReady) {
            process.stdout.write(`${JSON.stringify({ stopped: false, reason: "not_running" })}\n`);
        } else {
            process.stdout.write("DevShell Harness is not running.\n");
        }
        return;
    }

    try {
        process.kill(state.pid, "SIGTERM");
    } catch {
        // Process already exited
    }

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && isProcessAlive(state.pid)) {
        await new Promise((r) => setTimeout(r, 100));
    }

    const stopped = !isProcessAlive(state.pid);
    if (stopped) {
        await removeRuntimeState(found.dataDir, state.pid).catch(() => undefined);
    }

    if (options.jsonReady) {
        process.stdout.write(`${JSON.stringify({ stopped, pid: state.pid })}\n`);
    } else if (stopped) {
        process.stdout.write(`Stopped DevShell Harness daemon (pid ${state.pid}).\n`);
    } else {
        process.stderr.write(
            `Timed out waiting for DevShell Harness daemon (pid ${state.pid}) to stop.\n`,
        );
        process.exitCode = 1;
    }
}

async function probeBinaryVersion(
    command: string,
    args: readonly string[] = ["--version"],
): Promise<{ available: boolean; version?: string; detail?: string }> {
    try {
        const { stdout, stderr } = await execFileAsync(command, [...args], {
            timeout: 4_000,
            maxBuffer: 128 * 1024,
        });
        const firstLine = `${stdout}\n${stderr}`
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .find((line) => line.length > 0);
        return {
            available: true,
            ...(firstLine !== undefined ? { version: firstLine } : {}),
        };
    } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        return {
            available: false,
            detail:
                code === "ENOENT"
                    ? "not installed"
                    : error instanceof Error
                      ? error.message
                      : String(error),
        };
    }
}

async function runDoctorSubcommand(options: DaemonCliOptions): Promise<void> {
    let sqliteAvailable = false;
    try {
        await import("node:sqlite");
        sqliteAvailable = true;
    } catch {
        sqliteAvailable = false;
    }

    const controlConnector = new ControlIpcConnector({
        ...(options.controlUrl !== undefined ? { controlUrl: options.controlUrl } : {}),
        ...(options.controlToken !== undefined ? { controlToken: options.controlToken } : {}),
    });
    const controlConnected = await controlConnector.probe().catch(() => false);
    await controlConnector.close().catch(() => undefined);

    const cliTargets = ["claude", "codex", "agy", "opencode"] as const;
    const cliChecks = await Promise.all(
        cliTargets.map(async (cmd) => ({
            name: cmd,
            ...(await probeBinaryVersion(cmd)),
        })),
    );

    const report = {
        nodeVersion: process.version,
        sqliteAvailable,
        controlConnected,
        dataDir: options.dataDir,
        webDistAvailable: options.webDistDir !== undefined && existsSync(options.webDistDir),
        clis: cliChecks,
    };

    if (options.jsonReady) {
        process.stdout.write(`${JSON.stringify(report)}\n`);
        return;
    }

    process.stdout.write(
        [
            "DevShell Harness Doctor",
            `  Node.js:      ${report.nodeVersion}`,
            `  node:sqlite:  ${report.sqliteAvailable ? "ok" : "MISSING (Node >=24 required)"}`,
            `  Control IPC:  ${report.controlConnected ? "connected" : "offline (standalone mode available)"}`,
            `  WebUI dist:   ${report.webDistAvailable ? options.webDistDir : "not built"}`,
            `  Data Dir:     ${report.dataDir}`,
            "  Agent CLIs:",
            ...cliChecks.map(
                (cli) =>
                    `    ${cli.name.padEnd(10)} ${cli.available ? `ok (${cli.version ?? "installed"})` : `missing (${cli.detail ?? "not found"})`}`,
            ),
        ].join("\n") + "\n",
    );
}

function printHelp(): void {
    process.stdout.write(
        [
            "Usage: devshell-harness [up|status|open|stop|doctor] [options]",
            "",
            "Commands:",
            "  up (default)   Start the DevShell Harness daemon & WebUI",
            "  status         Show running daemon status and WebUI URL",
            "  open           Open the authenticated WebUI URL in your browser",
            "  stop           Stop the running daemon cleanly",
            "  doctor         Check Node.js, node:sqlite, Control IPC, and installed CLIs",
            "",
            "Options:",
            "  --host <host>           Bind host (default: 127.0.0.1)",
            `  --port <port>           Bind port (default: ${DEFAULT_HARNESS_PORT}, auto-increments if busy)`,
            "  --data-dir <dir>        Data directory (default: ~/.devshell/extensions/harness)",
            "  --web-dist <dir>        WebUI static bundle directory",
            "  --demo, --seed-demo     Seed demo workspace when empty",
            "  --open                  Open WebUI in default browser on startup",
            "  --watch-stdin           Exit when stdin closes (supervisor lifecycle mode)",
            "  --json                  Machine-readable single-line JSON output",
        ].join("\n") + "\n",
    );
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
    const options = parseDaemonCliArgs(argv);

    switch (options.command) {
        case "help":
            printHelp();
            return;
        case "status":
            await runStatusSubcommand(options);
            return;
        case "open":
            await runOpenSubcommand(options);
            return;
        case "stop":
            await runStopSubcommand(options);
            return;
        case "doctor":
            await runDoctorSubcommand(options);
            return;
        case "up":
            break;
    }

    const daemon = await startHarnessDaemon(options);
    const controlConnected = daemon.controlConnector?.isConnected() ?? false;

    // B-3: Omit gatewayToken from stdout JSON when provided via DEVSHELL_HARNESS_GATEWAY_TOKEN env
    const includeTokenInJson = !options.tokenFromEnv && daemon.server.gatewayToken !== undefined;

    const readiness = {
        ready: true,
        pid: process.pid,
        url: daemon.server.url,
        wsUrl: daemon.server.wsUrl,
        rpcUrl: daemon.server.rpcUrl,
        mcpBridgeUrl: daemon.server.mcpBridgeUrl,
        port: daemon.server.port,
        host: daemon.server.host,
        dataDir: options.dataDir,
        controlConnected,
        ...(includeTokenInJson ? { gatewayToken: daemon.server.gatewayToken } : {}),
    };

    if (options.jsonReady) {
        process.stdout.write(`${JSON.stringify(readiness)}\n`);
    } else {
        const drivers = await daemon.orchestrator.getDriverStatuses().catch(() => []);
        const webUrl = buildAuthenticatedUrl(daemon.server.url, daemon.server.gatewayToken);
        const lines = [
            "DevShell Harness ready",
            `  Web UI:   ${webUrl}`,
            `  Control:  ${controlConnected ? "connected" : "standalone"}`,
            `  Data Dir: ${options.dataDir}`,
            ...(drivers.length > 0
                ? ["  Drivers:", ...drivers.map((entry) => formatDriverLine(entry))]
                : []),
            "",
            "  Tip: Run 'pnpm harness:tui' or 'devshell-harness tui' in another terminal.",
        ];
        process.stdout.write(`${lines.join("\n")}\n`);

        if (options.openBrowser) {
            openExternalUrl(webUrl);
        }
    }

    let shuttingDown = false;
    const shutdown = (reason: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        if (!options.jsonReady) {
            process.stderr.write(`[devshell-harness] received ${reason}, shutting down...\n`);
        }
        void daemon.close().finally(() => {
            process.exit(0);
        });
    };

    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));

    if (options.watchStdin) {
        process.stdin.resume();
        process.stdin.once("end", () => shutdown("stdin-end"));
        process.stdin.once("close", () => shutdown("stdin-close"));
    }
}

function isDirectEntry(): boolean {
    const entry = process.argv[1];
    if (entry === undefined) {
        return false;
    }
    try {
        return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return resolve(entry) === resolve(fileURLToPath(import.meta.url));
    }
}

if (isDirectEntry()) {
    void runCli().catch((error: unknown) => {
        const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
        process.stderr.write(`[devshell-harness-daemon] fatal: ${message}\n`);
        process.exit(1);
    });
}
