#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { render } from "ink";
import { HarnessClient } from "@portable-devshell/harness-client-runtime";
import { HarnessTuiApp } from "./App.js";
import { createNodeWebSocketFactory } from "./NodeSocketAdapter.js";
import { DiffStdoutStream, TerminalScreenSession } from "./TerminalScreen.js";

export const DEFAULT_HARNESS_URL = "http://127.0.0.1:17920";
export const NO_RUNNING_DAEMON_MESSAGE =
    "No running harness-daemon found. Start one with: pnpm harness:demo";

export interface HarnessTuiCliOptions {
    readonly url: string;
    readonly token?: string;
    readonly thread?: string;
    readonly inline?: boolean;
    readonly help: boolean;
}

const nonEmpty = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;
const isProcessAlive = (pid: number): boolean => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e: unknown) {
        return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "EPERM";
    }
};
const deriveWsUrl = (httpUrl: string) => {
    const t = httpUrl.replace(/\/+$/u, "");
    if (t.startsWith("https://")) return `wss://${t.slice(8)}/ws`;
    if (t.startsWith("http://")) return `ws://${t.slice(7)}/ws`;
    return (t.startsWith("ws://") || t.startsWith("wss://")) && t.endsWith("/ws") ? t : `${t}/ws`;
};

export function resolveDefaultDataDirs(env: NodeJS.ProcessEnv = process.env): string[] {
    const configured =
        nonEmpty(env.DEVSHELL_HARNESS_DATA_DIR) ?? nonEmpty(env.DEVSHELL_HARNESS_HOME);
    if (configured) return [resolve(configured)];
    const portableHome = nonEmpty(env.PORTABLE_DEVSHELL_HOME);
    const controlHome = portableHome
        ? join(resolve(portableHome), "control")
        : join(homedir(), ".devshell", "control");
    const xdgDataHome = nonEmpty(env.XDG_DATA_HOME) ?? join(homedir(), ".local", "share");
    return [
        join(controlHome, "extensions", "state", "harness"),
        join(homedir(), ".devshell", "extensions", "harness"),
        join(xdgDataHome, "portable-devshell", "extension-data", "harness"),
    ];
}

export function discoverLocalRuntime(dataDir?: string, env: NodeJS.ProcessEnv = process.env) {
    const dirs = nonEmpty(dataDir) ? [resolve(dataDir!.trim())] : resolveDefaultDataDirs(env);
    for (const dir of dirs) {
        try {
            const parsed: unknown = JSON.parse(readFileSync(join(dir, "runtime.json"), "utf8"));
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
            const rec = parsed as Record<string, unknown>;
            const url =
                typeof rec.pid === "number" && isProcessAlive(rec.pid)
                    ? nonEmpty(rec.url)
                    : undefined;
            if (!url) continue;
            return {
                url,
                wsUrl: nonEmpty(rec.wsUrl) ?? deriveWsUrl(url),
                token: nonEmpty(rec.token) ?? nonEmpty(rec.gatewayToken),
            };
        } catch {
            continue;
        }
    }
    return undefined;
}

function readOpt(argv: readonly string[], i: number, flag: string) {
    const eq = argv[i].indexOf("=");
    if (eq !== -1) return { value: argv[i].slice(eq + 1), next: i };
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("-"))
        throw new Error(`Option ${flag} requires a value.`);
    return { value: next, next: i + 1 };
}

function parseCliWithMeta(argv: readonly string[], env: NodeJS.ProcessEnv = process.env) {
    let url = nonEmpty(env.DEVSHELL_HARNESS_URL) ?? DEFAULT_HARNESS_URL;
    let token = nonEmpty(env.DEVSHELL_HARNESS_TOKEN) ?? nonEmpty(env.DEVSHELL_GATEWAY_TOKEN);
    let hasExplicitUrl = nonEmpty(env.DEVSHELL_HARNESS_URL) !== undefined;
    let hasExplicitToken = token !== undefined;
    let thread: string | undefined;
    let [inline, help] = [false, false];
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "--help" || arg === "-h") help = true;
        else if (arg === "--inline") inline = true;
        else {
            const flag = ["--url", "--token", "--thread"].find(
                (f) => arg === f || arg.startsWith(`${f}=`),
            );
            if (!flag) throw new Error(`Unknown argument: ${arg}`);
            const p = readOpt(argv, i, flag);
            i = p.next;
            if (flag === "--url") [url, hasExplicitUrl] = [p.value, true];
            else if (flag === "--token") [token, hasExplicitToken] = [p.value, true];
            else thread = p.value;
        }
    }
    return {
        options: { url, token, thread, ...(inline ? { inline: true } : {}), help },
        hasExplicitUrl,
        hasExplicitToken,
    };
}

export const parseCliArgs = (argv: readonly string[], env: NodeJS.ProcessEnv = process.env) =>
    parseCliWithMeta(argv, env).options;

export function resolveCliConnection(
    argv: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
    dataDir?: string,
) {
    const { options, hasExplicitUrl, hasExplicitToken } = parseCliWithMeta(argv, env);
    if (options.help || hasExplicitUrl) return { ok: true as const, options, discovered: false };
    const discovered = discoverLocalRuntime(dataDir, env);
    if (!discovered)
        return hasExplicitToken
            ? { ok: true as const, options, discovered: false }
            : { ok: false as const, error: NO_RUNNING_DAEMON_MESSAGE };
    const tokenOpt = hasExplicitToken ? {} : { token: discovered.token };
    return {
        ok: true as const,
        options: { ...options, url: discovered.url, ...tokenOpt },
        discovered: true,
    };
}

export const formatCliUsage = (): string =>
    [
        "Usage: devshell-harness-tui [options]",
        "",
        "Options:",
        `  --url <url>        Harness daemon base URL (default: auto-discover runtime.json, $DEVSHELL_HARNESS_URL, or ${DEFAULT_HARNESS_URL})`,
        "  --token <token>    Loopback/gateway bearer token (default: auto-discover runtime.json or $DEVSHELL_HARNESS_TOKEN)",
        "  --thread <target>  Initial thread ID or canonical /<sid>/... path",
        "  --inline           Stay in inline terminal mode without alternate screen",
        "  -h, --help         Show this help message",
        "",
        "Environment:",
        "  DEVSHELL_HARNESS_DATA_DIR  Directory containing runtime.json (default: ~/.devshell/extensions/harness)",
    ].join("\n");
export const formatCliHelp = formatCliUsage;

export const createDynamicTokenResolver = (
    options: HarnessTuiCliOptions,
    discovered: boolean,
    dataDir?: string,
    env: NodeJS.ProcessEnv = process.env,
) => (discovered ? () => discoverLocalRuntime(dataDir, env)?.token ?? options.token : undefined);

export async function runHarnessTuiCli(
    argv: readonly string[] = process.argv.slice(2),
    env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
    const resolved = resolveCliConnection(argv, env);
    if (!resolved.ok) {
        process.stderr.write(`${resolved.error}\n`);
        process.exitCode = 1;
        return;
    }
    const { options, discovered } = resolved;
    if (options.help) return void process.stdout.write(`${formatCliUsage()}\n`);
    if (!process.stdin.isTTY) {
        process.stderr.write(
            "devshell-harness-tui requires an interactive TTY (stdin is not a TTY).\n",
        );
        process.exitCode = 1;
        return;
    }
    const hasExplicitToken = parseCliWithMeta(argv, env).hasExplicitToken;
    const getBaseUrl = discovered
        ? () => discoverLocalRuntime(undefined, env)?.url ?? options.url
        : undefined;
    const getToken = createDynamicTokenResolver(
        options,
        discovered && !hasExplicitToken,
        undefined,
        env,
    );
    const wsFactory = (wsUrl: string) =>
        createNodeWebSocketFactory({ token: getToken ? getToken() : options.token })(wsUrl);
    const client = new HarnessClient({
        baseUrl: options.url,
        ...(getBaseUrl ? { getBaseUrl } : {}),
        token: options.token,
        ...(getToken ? { getToken } : {}),
        clientKind: "tui",
        webSocketFactory: wsFactory,
    });
    const inlineMode = Boolean(options.inline);
    const mode = inlineMode ? "inline" : "alt-screen";
    const diffStdout = new DiffStdoutStream(process.stdout, { mode });
    const screenSession = new TerminalScreenSession({
        stdout: process.stdout,
        stdin: process.stdin,
        diffStream: diffStdout,
    });
    client.connect();
    screenSession.enter({
        altScreen: !inlineMode,
        bracketedPaste: true,
        kittyKeyboard: !inlineMode,
        mouse: false,
    });

    let cleanedUp = false;
    let instance: ReturnType<typeof render> | undefined;
    const safe = (fn: () => void) => {
        try {
            fn();
        } catch {
            // ignore teardown errors
        }
    };
    const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        safe(() => instance?.unmount());
        safe(() => screenSession.leave());
        safe(() => (diffStdout.end(), diffStdout.dispose()));
        safe(() => {
            if (process.stdin.isTTY && process.stdin.isRaw) process.stdin.setRawMode?.(false);
            process.stdin.pause?.();
            process.stdin.unref?.();
        });
        client.disconnect();
    };
    const onFatal = (error: unknown) => {
        cleanup();
        const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
        process.stderr.write(`devshell-harness-tui fatal error: ${detail}\n`);
        process.exitCode = 1;
    };
    const signals: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
    const bind = (m: "on" | "off") => {
        for (const s of signals) process[m](s, cleanup);
        process[m]("uncaughtException", onFatal);
        process[m]("unhandledRejection", onFatal);
    };
    bind("on");
    try {
        const el = React.createElement(HarnessTuiApp, {
            client,
            initialThreadId: options.thread,
            screenSession,
            diffStdout,
            inlineMode,
            stdin: process.stdin,
            onQuit: cleanup,
        });
        const stdout = diffStdout as unknown as NodeJS.WriteStream;
        instance = render(el, {
            stdout,
            stdin: process.stdin,
            exitOnCtrlC: false,
            patchConsole: false,
        });
        await instance.waitUntilExit();
    } finally {
        bind("off");
        cleanup();
    }
}

const isExecutedDirectly = (): boolean => {
    const entry = process.argv[1];
    if (!entry) return false;
    try {
        return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry));
    } catch {
        return false;
    }
};
if (isExecutedDirectly()) {
    void runHarnessTuiCli().catch((error: unknown) => {
        process.stderr.write(
            `devshell-harness-tui: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        process.exitCode = 1;
    });
}
