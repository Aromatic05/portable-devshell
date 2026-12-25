#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { render } from "ink";
import { HarnessClient } from "@portable-devshell/harness-client-runtime";
import { HarnessTuiApp } from "./App.js";
import { createNodeWebSocketFactory } from "./NodeSocketAdapter.js";

export const DEFAULT_HARNESS_URL = "http://127.0.0.1:17920";

export interface HarnessTuiCliOptions {
    readonly url: string;
    readonly token?: string;
    readonly thread?: string;
    readonly help: boolean;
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

export function parseCliArgs(
    argv: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
): HarnessTuiCliOptions {
    let url = env.DEVSHELL_HARNESS_URL?.trim() || DEFAULT_HARNESS_URL;
    let token =
        env.DEVSHELL_HARNESS_TOKEN?.trim() || env.DEVSHELL_GATEWAY_TOKEN?.trim() || undefined;
    let thread: string | undefined;
    let help = false;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "--help" || arg === "-h") {
            help = true;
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

    return { url, token, thread, help };
}

export function formatCliUsage(): string {
    return [
        "Usage: devshell-harness-tui [options]",
        "",
        "Options:",
        `  --url <url>        Harness daemon base URL (default: $DEVSHELL_HARNESS_URL or ${DEFAULT_HARNESS_URL})`,
        "  --token <token>    Loopback/gateway bearer token (default: $DEVSHELL_HARNESS_TOKEN)",
        "  --thread <target>  Initial thread ID or canonical /<sid>/... path",
        "  -h, --help         Show this help message",
    ].join("\n");
}

export async function runHarnessTuiCli(
    argv: readonly string[] = process.argv.slice(2),
    env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
    const options = parseCliArgs(argv, env);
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

    const client = new HarnessClient({
        baseUrl: options.url,
        token: options.token,
        clientKind: "tui",
        webSocketFactory: createNodeWebSocketFactory({
            token: options.token,
        }),
    });

    client.connect();

    let cleanedUp = false;
    const instance = render(
        React.createElement(HarnessTuiApp, {
            client,
            initialThreadId: options.thread,
            onQuit: () => {
                shutdown();
            },
        }),
    );

    const shutdown = (): void => {
        if (cleanedUp) {
            return;
        }
        cleanedUp = true;
        instance.unmount();
        client.disconnect();
    };

    const signals: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
    for (const signal of signals) {
        process.on(signal, shutdown);
    }

    try {
        await instance.waitUntilExit();
    } finally {
        for (const signal of signals) {
            process.off(signal, shutdown);
        }
        client.disconnect();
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
