#!/usr/bin/env node
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { HARNESS_PROTOCOL_VERSION } from "@portable-devshell/harness-contracts";

import { HarnessDaemon } from "./Daemon.js";

async function writeRuntimeFile(dataDir: string, state: Record<string, unknown>): Promise<void> {
    await mkdir(dataDir, { recursive: true });
    const target = join(dataDir, "runtime.json");
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
        await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, {
            encoding: "utf8",
            mode: 0o600,
        });
        await chmod(tmp, 0o600).catch(() => {});
        await rename(tmp, target);
    } catch (err) {
        await unlink(tmp).catch(() => {});
        throw err;
    }
}

async function removeRuntimeFileIfOwned(dataDir: string, expectedPid: number): Promise<void> {
    const target = join(dataDir, "runtime.json");
    const parsed = await readFile(target, "utf8").then(
        (raw) => JSON.parse(raw) as { pid?: unknown },
        () => undefined,
    );
    if (parsed && (typeof parsed.pid !== "number" || parsed.pid === expectedPid))
        await unlink(target).catch(() => {});
}

export interface ParsedDaemonCliArgs {
    readonly host: string;
    readonly port: number;
    readonly dataDir: string;
    readonly webDistDir?: string;
    readonly token?: string;
    readonly controlUrl?: string;
    readonly controlToken?: string;
    readonly parentPid?: number;
    readonly json: boolean;
    readonly help: boolean;
}

const HELP_TEXT = `Usage: devshell-harness-daemon [options]
  --host <addr>           Bind host (env: HARNESS_HOST, default: 127.0.0.1)
  --port <num>            Bind port, 0 for ephemeral (env: HARNESS_PORT, default: 4190)
  --data-dir <dir>        Data directory (env: HARNESS_DATA_DIR, default: ~/.devshell-harness)
  --web-dist <dir>        Static Web UI dist directory (env: HARNESS_WEB_DIST)
  --token <secret>        Gateway token (env: HARNESS_TOKEN)
  --control-url <url>     DevShell Control URL (env: DEVSHELL_CONTROL_URL)
  --control-token <tok>   DevShell Control token (env: DEVSHELL_CONTROL_TOKEN)
  --parent-pid <pid>      Exit automatically if parent process disappears
  --json                  Emit readiness JSON line to stdout
  -h, --help              Show help
`;

export function parseDaemonCliArgs(
    argv: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
): ParsedDaemonCliArgs {
    let host = env.HARNESS_HOST?.trim() || "127.0.0.1";
    let portRaw = env.HARNESS_PORT?.trim() || "4190";
    let dataDir = env.HARNESS_DATA_DIR?.trim() || join(homedir(), ".devshell-harness");
    let webDistDir =
        env.HARNESS_WEB_DIST?.trim() || env.DEVSHELL_HARNESS_WEB_DIST?.trim() || undefined;
    let token =
        env.HARNESS_TOKEN?.trim() || env.DEVSHELL_HARNESS_GATEWAY_TOKEN?.trim() || undefined;
    let controlUrl =
        env.PORTABLE_DEVSHELL_CONTROL_URL?.trim() || env.DEVSHELL_CONTROL_URL?.trim() || undefined;
    let controlToken =
        env.PORTABLE_DEVSHELL_CONTROL_TOKEN?.trim() ||
        env.DEVSHELL_CONTROL_TOKEN?.trim() ||
        undefined;
    let parentPid: number | undefined;
    let json = false;
    let help = false;

    const take = (flag: string, i: number): [string, number] => {
        const next = argv[i + 1];
        if (next === undefined) throw new Error(`Missing value for ${flag}`);
        return [next, i + 1];
    };

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i]!;
        if (arg === "-h" || arg === "--help") help = true;
        else if (arg === "--json") json = true;
        else if (arg === "--no-open") continue;
        else if (arg === "--host") [host, i] = take(arg, i);
        else if (arg === "--port") [portRaw, i] = take(arg, i);
        else if (arg === "--data-dir") [dataDir, i] = take(arg, i);
        else if (arg === "--web-dist") [webDistDir, i] = take(arg, i);
        else if (arg === "--token") [token, i] = take(arg, i);
        else if (arg === "--control-url") [controlUrl, i] = take(arg, i);
        else if (arg === "--control-token") [controlToken, i] = take(arg, i);
        else if (arg === "--parent-pid") {
            let raw: string;
            [raw, i] = take(arg, i);
            const pid = Number(raw);
            if (!Number.isInteger(pid) || pid <= 0) throw new Error(`Invalid --parent-pid: ${raw}`);
            parentPid = pid;
        } else {
            throw new Error(`Unknown CLI argument: ${arg}`);
        }
    }

    if (!webDistDir) {
        const candidate = resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist");
        if (existsSync(join(candidate, "index.html"))) {
            webDistDir = candidate;
        }
    }
    const port = Number(portRaw);
    if (!Number.isInteger(port) || port < 0 || port > 65535)
        throw new Error(`Invalid port: ${portRaw}`);
    return {
        host,
        port,
        dataDir: resolve(dataDir),
        ...(webDistDir ? { webDistDir: resolve(webDistDir) } : {}),
        ...(token ? { token } : {}),
        ...(controlUrl ? { controlUrl } : {}),
        ...(controlToken ? { controlToken } : {}),
        ...(parentPid !== undefined ? { parentPid } : {}),
        json,
        help,
    };
}

export async function runDaemonCli(
    argv: readonly string[] = process.argv.slice(2),
    env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
    const args = parseDaemonCliArgs(argv, env);
    if (args.help) {
        process.stdout.write(HELP_TEXT);
        return;
    }

    const daemon = new HarnessDaemon({
        host: args.host,
        port: args.port,
        dataDir: args.dataDir,
        ...(args.webDistDir ? { webDistDir: args.webDistDir } : {}),
        ...(args.token ? { token: args.token } : {}),
        ...(args.controlUrl ? { controlUrl: args.controlUrl } : {}),
        ...(args.controlToken ? { controlToken: args.controlToken } : {}),
        env,
        onError: (err, ctx) => {
            process.stderr.write(
                `[harness-daemon] ${ctx}: ${err instanceof Error ? err.message : String(err)}\n`,
            );
        },
    });
    const started = await daemon.start();
    await writeRuntimeFile(daemon.dataDir, {
        pid: process.pid,
        host: started.host,
        port: started.port,
        url: started.url,
        ...(args.token ? { token: args.token } : {}),
        dataDir: daemon.dataDir,
        protocolVersion: HARNESS_PROTOCOL_VERSION,
    });

    let shuttingDown = false;
    let parentTimer: NodeJS.Timeout | undefined;
    const shutdown = async (code = 0) => {
        if (shuttingDown) return;
        shuttingDown = true;
        if (parentTimer) clearInterval(parentTimer);
        try {
            await removeRuntimeFileIfOwned(daemon.dataDir, process.pid).catch(() => {});
            await daemon.stop();
        } finally {
            process.exit(code);
        }
    };
    process.once("SIGINT", () => void shutdown(0));
    process.once("SIGTERM", () => void shutdown(0));

    if (args.parentPid !== undefined) {
        const pid = args.parentPid;
        parentTimer = setInterval(() => {
            try {
                process.kill(pid, 0);
            } catch {
                void shutdown(0);
            }
        }, 2_000);
        parentTimer.unref();
    }

    if (args.json) {
        process.stdout.write(
            `${JSON.stringify({
                ready: true,
                ok: true,
                host: started.host,
                port: started.port,
                url: started.url,
                dataDir: daemon.dataDir,
                protocolVersion: HARNESS_PROTOCOL_VERSION,
            })}\n`,
        );
    } else {
        process.stdout.write(
            `Harness daemon listening on ${started.url} (dataDir=${daemon.dataDir})\n`,
        );
    }
}

if (
    typeof process.argv[1] === "string" &&
    import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
    runDaemonCli().catch((err) => {
        process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
    });
}
