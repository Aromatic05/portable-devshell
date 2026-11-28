#!/usr/bin/env node
import { pathToFileURL } from "node:url";

import {
    ExplicitMcpShim,
    startExplicitMcpShimHttp,
    startExplicitMcpShimStdio,
    type ExplicitMcpShimHandle,
} from "./ExplicitMcpShim.js";

export interface ParsedMcpBridgeCliArgs {
    readonly codeMode?: boolean;
    readonly controlToken?: string;
    readonly controlUrl?: string;
    readonly help: boolean;
    readonly host: string;
    readonly instance?: string;
    readonly path: string;
    readonly port: number;
    readonly remoteManagement?: boolean;
    readonly target?: string;
    readonly token?: string;
    readonly transport: "http" | "stdio";
    readonly url?: string;
    readonly workspace?: string;
}

const USAGE = [
    "Usage: devshell-agent-mcp [options]",
    "",
    "Pi-style ctxId-bridging MCP shim for DevShell tool replacement.",
    "Connects upstream to a local or remote Control /<instance>/mcp/explicit",
    "endpoint, silently initializes and manages ctxId for the workspace, and",
    "exposes only the concise workspace tools (8 core + optional code_eval +",
    "optional environ_remote).",
    "",
    "Options:",
    "  --transport <stdio|http>   Downstream MCP transport (default: stdio)",
    "  -u, --url <url>            Upstream /<instance>/mcp/explicit URL (or DEVSHELL_MCP_URL)",
    "  --token <token>            Bearer token for upstream MCP URL (or DEVSHELL_MCP_TOKEN)",
    "  -t, --target <inst:path>   Target <instance>:<workspace> (auto-discovers MCP URL)",
    "  -i, --instance <name>      Target DevShell instance (auto-discovers MCP URL)",
    "  -w, --workspace <path>     Workspace path (default: current directory)",
    "  --code-mode                Enable Code Mode (expose code_eval)",
    "  --no-code-mode             Disable Code Mode",
    "  --remote                   Enable remote management (expose environ_remote & instance)",
    "  --no-remote                Disable remote management (local workspace only)",
    "  --control-url <url>        Remote Control URL for MCP auto-discovery",
    "  --control-token <token>    Remote Control token for MCP auto-discovery",
    "  --host <host>              HTTP bind host (default: 127.0.0.1)",
    "  --port <port>              HTTP bind port (default: 0)",
    "  --path <path>              HTTP MCP route path (default: /mcp)",
    "  -h, --help                 Show this help",
].join("\n");

export function parseMcpBridgeCliArgs(
    argv: readonly string[],
): ParsedMcpBridgeCliArgs {
    let codeMode: boolean | undefined;
    let controlToken: string | undefined;
    let controlUrl: string | undefined;
    let help = false;
    let host = "127.0.0.1";
    let instance: string | undefined;
    let path = "/mcp";
    let port = 0;
    let remoteManagement: boolean | undefined;
    let target: string | undefined;
    let token: string | undefined;
    let transport: "http" | "stdio" = "stdio";
    let url: string | undefined;
    let workspace: string | undefined;

    const takeValue = (flag: string, index: number): string => {
        const value = argv[index + 1];
        if (value === undefined || value.startsWith("-")) {
            throw new TypeError(`${flag} requires a value.`);
        }
        return value;
    };

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]!;
        switch (arg) {
            case "-h":
            case "--help":
                help = true;
                break;
            case "--code-mode":
                codeMode = true;
                break;
            case "--no-code-mode":
                codeMode = false;
                break;
            case "--remote":
                remoteManagement = true;
                break;
            case "--no-remote":
                remoteManagement = false;
                break;
            case "--transport": {
                const value = takeValue(arg, index);
                index += 1;
                if (value !== "stdio" && value !== "http") {
                    throw new TypeError(
                        `Invalid --transport "${value}". Expected "stdio" or "http".`,
                    );
                }
                transport = value;
                break;
            }
            case "-u":
            case "--url":
                url = takeValue(arg, index);
                index += 1;
                break;
            case "--token":
                token = takeValue(arg, index);
                index += 1;
                break;
            case "-t":
            case "--target":
                target = takeValue(arg, index);
                index += 1;
                break;
            case "-i":
            case "--instance":
                instance = takeValue(arg, index);
                index += 1;
                break;
            case "-w":
            case "--workspace":
                workspace = takeValue(arg, index);
                index += 1;
                break;
            case "--control-url":
                controlUrl = takeValue(arg, index);
                index += 1;
                break;
            case "--control-token":
                controlToken = takeValue(arg, index);
                index += 1;
                break;
            case "--host":
                host = takeValue(arg, index);
                index += 1;
                break;
            case "--path":
                path = takeValue(arg, index);
                index += 1;
                break;
            case "--port": {
                const raw = takeValue(arg, index);
                index += 1;
                const parsed = Number.parseInt(raw, 10);
                if (!/^\d+$/u.test(raw) || parsed < 0 || parsed > 65_535) {
                    throw new TypeError(`Invalid --port "${raw}".`);
                }
                port = parsed;
                break;
            }
            default:
                throw new TypeError(`Unknown argument: ${arg}`);
        }
    }

    return {
        ...(codeMode === undefined ? {} : { codeMode }),
        ...(controlToken === undefined ? {} : { controlToken }),
        ...(controlUrl === undefined ? {} : { controlUrl }),
        help,
        host,
        ...(instance === undefined ? {} : { instance }),
        path,
        port,
        ...(remoteManagement === undefined ? {} : { remoteManagement }),
        ...(target === undefined ? {} : { target }),
        ...(token === undefined ? {} : { token }),
        transport,
        ...(url === undefined ? {} : { url }),
        ...(workspace === undefined ? {} : { workspace }),
    };
}

export async function runMcpBridgeCli(argv: readonly string[]): Promise<void> {
    const parsed = parseMcpBridgeCliArgs(argv);
    if (parsed.help) {
        process.stderr.write(`${USAGE}\n`);
        return;
    }

    const shim = await ExplicitMcpShim.create({
        ...(parsed.codeMode === undefined ? {} : { codeMode: parsed.codeMode }),
        ...(parsed.controlToken === undefined
            ? {}
            : { controlToken: parsed.controlToken }),
        ...(parsed.controlUrl === undefined
            ? {}
            : { controlUrl: parsed.controlUrl }),
        ...(parsed.instance === undefined ? {} : { instance: parsed.instance }),
        ...(parsed.remoteManagement === undefined
            ? {}
            : { remoteManagement: parsed.remoteManagement }),
        ...(parsed.target === undefined ? {} : { target: parsed.target }),
        ...(parsed.token === undefined ? {} : { token: parsed.token }),
        ...(parsed.url === undefined ? {} : { url: parsed.url }),
        ...(parsed.workspace === undefined
            ? {}
            : { workspace: parsed.workspace }),
    });

    let handle: ExplicitMcpShimHandle | undefined;
    let shuttingDown = false;
    const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        await handle?.close();
    };

    const onSignal = () => {
        void shutdown().finally(() => process.exit(0));
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    try {
        if (parsed.transport === "http") {
            const httpHandle = await startExplicitMcpShimHttp(shim, {
                host: parsed.host,
                path: parsed.path,
                port: parsed.port,
            });
            handle = httpHandle;
            const tools = await shim.listProjectedTools();
            process.stdout.write(
                `${JSON.stringify({
                    codeMode: shim.codeMode,
                    ctxId: shim.ctxId,
                    remoteManagement: shim.remoteManagement,
                    tools: tools.map((tool) => tool.name),
                    transport: "http",
                    upstreamUrl: shim.upstreamUrl,
                    url: httpHandle.url,
                    workspace: shim.workspace,
                })}\n`,
            );
            return;
        }

        handle = await startExplicitMcpShimStdio(shim);
        process.stdin.once("end", () => {
            void shutdown().finally(() => process.exit(0));
        });
    } catch (error) {
        await shutdown().catch(() => undefined);
        throw error;
    }
}

const isDirectEntry =
    process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
    void runMcpBridgeCli(process.argv.slice(2)).catch((error: unknown) => {
        process.stderr.write(
            `${error instanceof Error ? error.message : String(error)}\n`,
        );
        process.exit(1);
    });
}
