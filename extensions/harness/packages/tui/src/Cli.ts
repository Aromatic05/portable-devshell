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

export interface DiscoveredLocalRuntime {
    readonly url: string;
    readonly wsUrl: string;
    readonly token?: string;
}

export type ResolvedCliConnection =
    | {
          readonly ok: true;
          readonly options: HarnessTuiCliOptions;
          readonly discovered: boolean;
      }
    | {
          readonly ok: false;
          readonly error: string;
      };

function asNonEmptyString(value: unknown): string | undefined {
    if (typeof value !== "string") {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error: unknown) {
        if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            (error as { readonly code?: unknown }).code === "EPERM"
        ) {
            return true;
        }
        return false;
    }
}

function deriveWsUrl(httpUrl: string): string {
    const trimmed = httpUrl.replace(/\/+$/u, "");
    if (trimmed.startsWith("https://")) {
        return `wss://${trimmed.slice("https://".length)}/ws`;
    }
    if (trimmed.startsWith("http://")) {
        return `ws://${trimmed.slice("http://".length)}/ws`;
    }
    if (trimmed.startsWith("ws://") || trimmed.startsWith("wss://")) {
        return trimmed.endsWith("/ws") ? trimmed : `${trimmed}/ws`;
    }
    return `${trimmed}/ws`;
}

export function resolveDefaultDataDirs(env: NodeJS.ProcessEnv = process.env): string[] {
    const configured =
        asNonEmptyString(env.DEVSHELL_HARNESS_DATA_DIR) ??
        asNonEmptyString(env.DEVSHELL_HARNESS_HOME);
    if (configured !== undefined) {
        return [resolve(configured)];
    }
    const portableHome = asNonEmptyString(env.PORTABLE_DEVSHELL_HOME);
    const controlHome =
        portableHome !== undefined
            ? join(resolve(portableHome), "control")
            : join(homedir(), ".devshell", "control");
    const xdgDataHome = asNonEmptyString(env.XDG_DATA_HOME) ?? join(homedir(), ".local", "share");
    return [
        join(controlHome, "extensions", "state", "harness"),
        join(homedir(), ".devshell", "extensions", "harness"),
        join(xdgDataHome, "portable-devshell", "extension-data", "harness"),
    ];
}

export function discoverLocalRuntime(
    dataDir?: string,
    env: NodeJS.ProcessEnv = process.env,
): DiscoveredLocalRuntime | undefined {
    const candidateDirs =
        dataDir !== undefined && dataDir.trim().length > 0
            ? [resolve(dataDir.trim())]
            : resolveDefaultDataDirs(env);

    for (const resolvedDir of candidateDirs) {
        const runtimeFilePath = join(resolvedDir, "runtime.json");

        let raw: string;
        try {
            raw = readFileSync(runtimeFilePath, "utf8");
        } catch {
            continue;
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            continue;
        }

        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            continue;
        }

        const record = parsed as Record<string, unknown>;
        const pid = record.pid;
        if (typeof pid !== "number" || !isProcessAlive(pid)) {
            continue;
        }

        const url = asNonEmptyString(record.url);
        if (url === undefined) {
            continue;
        }

        const wsUrl = asNonEmptyString(record.wsUrl) ?? deriveWsUrl(url);
        const token = asNonEmptyString(record.token) ?? asNonEmptyString(record.gatewayToken);

        return { url, wsUrl, token };
    }

    return undefined;
}

function readOptionValue(
    argv: readonly string[],
    index: number,
    flag: string,
): { readonly value: string; readonly nextIndex: number } {
    const raw = argv[index];
    const eqIndex = raw.indexOf("=");
    if (eqIndex !== -1) {
        return { value: raw.slice(eqIndex + 1), nextIndex: index };
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("-")) {
        throw new Error(`Option ${flag} requires a value.`);
    }
    return { value: next, nextIndex: index + 1 };
}

function detectExplicitConnectionArgs(
    argv: readonly string[],
    env: NodeJS.ProcessEnv,
): { readonly hasExplicitUrl: boolean; readonly hasExplicitToken: boolean } {
    let hasExplicitUrl = asNonEmptyString(env.DEVSHELL_HARNESS_URL) !== undefined;
    let hasExplicitToken =
        asNonEmptyString(env.DEVSHELL_HARNESS_TOKEN) !== undefined ||
        asNonEmptyString(env.DEVSHELL_GATEWAY_TOKEN) !== undefined;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "--url" || arg.startsWith("--url=")) {
            hasExplicitUrl = true;
            if (arg === "--url") {
                i += 1;
            }
            continue;
        }
        if (arg === "--token" || arg.startsWith("--token=")) {
            hasExplicitToken = true;
            if (arg === "--token") {
                i += 1;
            }
            continue;
        }
        if (arg === "--thread") {
            i += 1;
            continue;
        }
        if (arg === "--inline") {
            continue;
        }
    }

    return { hasExplicitUrl, hasExplicitToken };
}

export function parseCliArgs(
    argv: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
): HarnessTuiCliOptions {
    let url = env.DEVSHELL_HARNESS_URL?.trim() || DEFAULT_HARNESS_URL;
    let token =
        env.DEVSHELL_HARNESS_TOKEN?.trim() || env.DEVSHELL_GATEWAY_TOKEN?.trim() || undefined;
    let thread: string | undefined;
    let inline = false;
    let help = false;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "--help" || arg === "-h") {
            help = true;
            continue;
        }
        if (arg === "--inline") {
            inline = true;
            continue;
        }
        if (arg === "--url" || arg.startsWith("--url=")) {
            const parsed = readOptionValue(argv, i, "--url");
            url = parsed.value;
            i = parsed.nextIndex;
            continue;
        }
        if (arg === "--token" || arg.startsWith("--token=")) {
            const parsed = readOptionValue(argv, i, "--token");
            token = parsed.value;
            i = parsed.nextIndex;
            continue;
        }
        if (arg === "--thread" || arg.startsWith("--thread=")) {
            const parsed = readOptionValue(argv, i, "--thread");
            thread = parsed.value;
            i = parsed.nextIndex;
            continue;
        }
        throw new Error(`Unknown argument: ${arg}`);
    }

    return { url, token, thread, ...(inline ? { inline: true } : {}), help };
}

export function resolveCliConnection(
    argv: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
    dataDir?: string,
): ResolvedCliConnection {
    const options = parseCliArgs(argv, env);
    if (options.help) {
        return { ok: true, options, discovered: false };
    }

    const { hasExplicitUrl, hasExplicitToken } = detectExplicitConnectionArgs(argv, env);
    if (!hasExplicitUrl && !hasExplicitToken) {
        const discovered = discoverLocalRuntime(dataDir, env);
        if (discovered === undefined) {
            return { ok: false, error: NO_RUNNING_DAEMON_MESSAGE };
        }
        return {
            ok: true,
            options: {
                ...options,
                url: discovered.url,
                token: discovered.token,
            },
            discovered: true,
        };
    }

    if (!hasExplicitUrl && hasExplicitToken) {
        const discovered = discoverLocalRuntime(dataDir, env);
        if (discovered !== undefined) {
            return {
                ok: true,
                options: {
                    ...options,
                    url: discovered.url,
                },
                discovered: true,
            };
        }
    }

    return { ok: true, options, discovered: false };
}

export function formatCliUsage(): string {
    return [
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
}

export const formatCliHelp = formatCliUsage;

export function createDynamicTokenResolver(
    options: HarnessTuiCliOptions,
    discoveredToken: boolean,
    dataDir?: string,
    env: NodeJS.ProcessEnv = process.env,
): (() => string | undefined) | undefined {
    if (!discoveredToken) {
        return undefined;
    }
    return () => discoverLocalRuntime(dataDir, env)?.token ?? options.token;
}

export function createDynamicUrlResolver(
    options: HarnessTuiCliOptions,
    discoveredUrl: boolean,
    dataDir?: string,
    env: NodeJS.ProcessEnv = process.env,
): (() => string) | undefined {
    if (!discoveredUrl) {
        return undefined;
    }
    return () => discoverLocalRuntime(dataDir, env)?.url ?? options.url;
}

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

    const { options } = resolved;
    if (options.help) {
        process.stdout.write(`${formatCliUsage()}\n`);
        return;
    }

    if (!process.stdin.isTTY) {
        process.stderr.write(
            "devshell-harness-tui requires an interactive TTY (stdin is not a TTY).\n",
        );
        process.exitCode = 1;
        return;
    }

    const { hasExplicitToken } = detectExplicitConnectionArgs(argv, env);
    const getBaseUrl = createDynamicUrlResolver(options, resolved.discovered, undefined, env);
    const getToken = createDynamicTokenResolver(
        options,
        resolved.discovered && !hasExplicitToken,
        undefined,
        env,
    );
    const client = new HarnessClient({
        baseUrl: options.url,
        ...(getBaseUrl !== undefined ? { getBaseUrl } : {}),
        token: options.token,
        ...(getToken !== undefined ? { getToken } : {}),
        clientKind: "tui",
        webSocketFactory: (wsUrl: string) =>
            createNodeWebSocketFactory({
                token: getToken !== undefined ? getToken() : options.token,
            })(wsUrl),
    });

    const inlineMode = Boolean(options.inline);
    const diffStdout = new DiffStdoutStream(process.stdout, {
        mode: inlineMode ? "inline" : "alt-screen",
    });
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

    const cleanup = (): void => {
        if (cleanedUp) {
            return;
        }
        cleanedUp = true;
        try {
            instance?.unmount();
        } catch {
            // ignore unmount errors during forced teardown
        }
        try {
            screenSession.leave();
        } catch {
            // ignore terminal restore errors
        }
        try {
            diffStdout.end();
            diffStdout.dispose();
        } catch {
            // ignore stream cleanup errors
        }
        try {
            if (
                process.stdin.isTTY &&
                process.stdin.isRaw &&
                typeof process.stdin.setRawMode === "function"
            ) {
                process.stdin.setRawMode(false);
            }
            if (typeof process.stdin.pause === "function") {
                process.stdin.pause();
            }
            if (typeof process.stdin.unref === "function") {
                process.stdin.unref();
            }
        } catch {
            // ignore raw mode restore errors
        }
        client.disconnect();
    };

    const handleFatalError = (error: unknown): void => {
        cleanup();
        const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
        process.stderr.write(`devshell-harness-tui fatal error: ${message}\n`);
        process.exitCode = 1;
    };

    const signals: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
    for (const signal of signals) {
        process.on(signal, cleanup);
    }
    process.on("uncaughtException", handleFatalError);
    process.on("unhandledRejection", handleFatalError);

    try {
        instance = render(
            React.createElement(HarnessTuiApp, {
                client,
                initialThreadId: options.thread,
                screenSession,
                diffStdout,
                inlineMode,
                stdin: process.stdin,
                onQuit: () => {
                    cleanup();
                },
            }),
            {
                stdout: diffStdout as unknown as NodeJS.WriteStream,
                stdin: process.stdin,
                exitOnCtrlC: false,
                patchConsole: false,
            },
        );
        await instance.waitUntilExit();
    } finally {
        for (const signal of signals) {
            process.off(signal, cleanup);
        }
        process.off("uncaughtException", handleFatalError);
        process.off("unhandledRejection", handleFatalError);
        cleanup();
    }
}

function isExecutedDirectly(): boolean {
    const entry = process.argv[1];
    if (entry === undefined) {
        return false;
    }
    try {
        const currentFile = realpathSync(fileURLToPath(import.meta.url));
        const invokedFile = realpathSync(resolve(entry));
        return currentFile === invokedFile;
    } catch {
        return false;
    }
}

if (isExecutedDirectly()) {
    void runHarnessTuiCli().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`devshell-harness-tui: ${message}\n`);
        process.exitCode = 1;
    });
}
