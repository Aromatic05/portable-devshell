#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ControlIpcConnector } from "@portable-devshell/harness-bridge-devshell";

import { seedDemoWorkspace } from "./DemoSeed.js";
import { EventStore } from "./EventStore.js";
import { HarnessOrchestrator } from "./Orchestrator.js";
import { HarnessDaemonServer, type StartedHarnessDaemonServer } from "./Server.js";

export interface DaemonCliOptions {
    readonly host: string;
    readonly port: number;
    readonly dataDir: string;
    readonly webDistDir?: string;
    readonly gatewayToken?: string;
    readonly controlUrl?: string;
    readonly controlToken?: string;
    readonly seedDemo: boolean;
    readonly jsonReady: boolean;
}

export function parseDaemonCliArgs(
    argv: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
): DaemonCliOptions {
    let host = env.DEVSHELL_HARNESS_HOST ?? "127.0.0.1";
    let port = env.DEVSHELL_HARNESS_PORT ? Number.parseInt(env.DEVSHELL_HARNESS_PORT, 10) : 4588;
    let dataDir =
        env.DEVSHELL_HARNESS_HOME ?? join(homedir(), ".devshell", "extensions", "harness");
    let webDistDir = env.DEVSHELL_HARNESS_WEB_DIST;
    let gatewayToken = env.DEVSHELL_HARNESS_GATEWAY_TOKEN;
    let controlUrl = env.DEVSHELL_CONTROL_URL;
    let controlToken = env.DEVSHELL_CONTROL_TOKEN;
    let seedDemo = false;
    let jsonReady = false;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        const next = argv[i + 1];
        switch (arg) {
            case "--host":
                if (next !== undefined) {
                    host = next;
                    i += 1;
                }
                break;
            case "--port":
                if (next !== undefined) {
                    port = Number.parseInt(next, 10);
                    i += 1;
                }
                break;
            case "--data-dir":
                if (next !== undefined) {
                    dataDir = next;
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
                seedDemo = true;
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
        host,
        port,
        dataDir: resolve(dataDir),
        ...(webDistDir ? { webDistDir: resolve(webDistDir) } : {}),
        ...(gatewayToken !== undefined ? { gatewayToken } : {}),
        ...(controlUrl !== undefined ? { controlUrl } : {}),
        ...(controlToken !== undefined ? { controlToken } : {}),
        seedDemo,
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

    const daemonServer = new HarnessDaemonServer({
        orchestrator,
        host: options.host,
        port: options.port,
        ...(gatewayToken.length > 0 ? { gatewayToken } : {}),
        ...(options.webDistDir !== undefined ? { webDistDir: options.webDistDir } : {}),
    });
    const started = await daemonServer.start();

    let closed = false;
    const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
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

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
    const options = parseDaemonCliArgs(argv);
    const daemon = await startHarnessDaemon(options);

    const readiness = {
        ready: true,
        url: daemon.server.url,
        wsUrl: daemon.server.wsUrl,
        mcpBridgeUrl: daemon.server.mcpBridgeUrl,
        port: daemon.server.port,
        host: daemon.server.host,
        dataDir: options.dataDir,
        controlConnected: daemon.controlConnector?.isConnected() ?? false,
        ...(daemon.server.gatewayToken ? { gatewayToken: daemon.server.gatewayToken } : {}),
    };

    if (options.jsonReady) {
        process.stdout.write(`${JSON.stringify(readiness)}\n`);
    } else {
        process.stdout.write(
            [
                `[devshell-harness-daemon] listening on ${daemon.server.url}`,
                `  ws:      ${daemon.server.wsUrl}`,
                `  mcp:     ${daemon.server.mcpBridgeUrl}`,
                `  dataDir: ${options.dataDir}`,
                `  control: ${readiness.controlConnected ? "connected" : "standalone"}`,
                ...(options.webDistDir ? [`  webDist: ${options.webDistDir}`] : []),
                `${JSON.stringify(readiness)}`,
            ].join("\n") + "\n",
        );
    }

    const shutdown = (signal: string) => {
        process.stderr.write(`[devshell-harness-daemon] received ${signal}, shutting down...\n`);
        void daemon.close().finally(() => {
            process.exit(0);
        });
    };

    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));
}

const isDirectEntry =
    process.argv[1] !== undefined &&
    resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
    void runCli().catch((error: unknown) => {
        const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
        process.stderr.write(`[devshell-harness-daemon] fatal: ${message}\n`);
        process.exit(1);
    });
}
