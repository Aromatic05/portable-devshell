#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
    BUILTIN_SLASH_COMMANDS,
    HarnessClient,
    selectGroupedSessions,
    selectThreadPath,
    type FetchLike,
    type WebSocketFactory,
    type WebSocketLike,
} from "@portable-devshell/harness-client-runtime";
import { render } from "ink";
import React from "react";
import WebSocket from "ws";

import { loadSessionTranscripts } from "./interaction/Commands.js";
import { TerminalScreen } from "./view/TerminalScreen.js";

export const DEFAULT_HARNESS_URL = "http://127.0.0.1:4190";

export interface TuiCliOptions {
    readonly url: string;
    readonly token?: string;
    readonly session?: string;
    readonly project?: string;
    readonly nonInteractive: boolean;
    readonly help: boolean;
}

const nonEmpty = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;

const isValidPort = (n: number): boolean => Number.isInteger(n) && n >= 1 && n <= 65535;

function parsePortUrl(rawPort: string, flagName: string): string {
    const port = Number(rawPort);
    if (!isValidPort(port)) throw new Error(`Invalid ${flagName}: ${rawPort}`);
    return `http://127.0.0.1:${port}`;
}

export interface DiscoveredRuntime {
    readonly url?: string;
    readonly token?: string;
}

export function discoverDaemonRuntime(env: NodeJS.ProcessEnv = process.env): DiscoveredRuntime {
    const dataDir =
        nonEmpty(env.HARNESS_DATA_DIR) ??
        join(nonEmpty(env.HOME) ?? homedir(), ".devshell-harness");
    try {
        const parsed = JSON.parse(readFileSync(join(dataDir, "runtime.json"), "utf8")) as Record<
            string,
            unknown
        >;
        if (!parsed || typeof parsed !== "object") return {};
        let url: string | undefined;
        const rawUrl = nonEmpty(parsed.url);
        if (rawUrl) {
            try {
                const { protocol } = new URL(rawUrl);
                if (protocol === "http:" || protocol === "https:") url = rawUrl;
            } catch {
                // Ignore invalid URL in runtime.json
            }
        } else if (typeof parsed.port === "number" && isValidPort(parsed.port)) {
            url = `http://${nonEmpty(parsed.host) ?? "127.0.0.1"}:${parsed.port}`;
        }
        const token = nonEmpty(parsed.token);
        return { ...(url ? { url } : {}), ...(token ? { token } : {}) };
    } catch {
        return {};
    }
}

export function parseCliArgs(
    argv: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
): TuiCliOptions {
    const envPort = nonEmpty(env.HARNESS_PORT);
    let url =
        nonEmpty(env.DEVSHELL_HARNESS_URL) ??
        nonEmpty(env.HARNESS_URL) ??
        (envPort ? parsePortUrl(envPort, "HARNESS_PORT") : undefined);
    let token =
        nonEmpty(env.DEVSHELL_HARNESS_TOKEN) ??
        nonEmpty(env.HARNESS_TOKEN) ??
        nonEmpty(env.DEVSHELL_GATEWAY_TOKEN);

    let session: string | undefined;
    let project: string | undefined;
    let nonInteractive = false;
    let help = false;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i]!;
        const eq = arg.indexOf("=");
        const flag = eq > 0 ? arg.slice(0, eq) : arg;
        const val = (): string => {
            const clean = nonEmpty(eq > 0 ? arg.slice(eq + 1) : argv[++i]);
            if (!clean) throw new Error(`Missing value for ${flag}`);
            return clean;
        };
        if (flag === "--help" || flag === "-h") help = true;
        else if (flag === "--non-interactive") nonInteractive = true;
        else if (flag === "--url" || flag === "-u") url = val();
        else if (flag === "--port") url = parsePortUrl(val(), "--port");
        else if (flag === "--token" || flag === "-t") token = val();
        else if (flag === "--session" || flag === "-s") session = val();
        else if (flag === "--project" || flag === "-p") project = val();
        else throw new Error(`Unknown CLI argument: ${arg}`);
    }

    if (!url) {
        const runtime = discoverDaemonRuntime(env);
        url = runtime.url;
        token ??= runtime.token;
    }
    return {
        url: url ?? DEFAULT_HARNESS_URL,
        ...(token ? { token } : {}),
        ...(session ? { session } : {}),
        ...(project ? { project } : {}),
        nonInteractive,
        help,
    };
}

export const formatCliHelp = (): string =>
    [
        "Usage: devshell-harness-tui [options]",
        "",
        "Options:",
        `  -u, --url <url>        Harness daemon URL (default: ~/.devshell-harness/runtime.json or ${DEFAULT_HARNESS_URL})`,
        "      --port <num>       Harness daemon local port (default: $HARNESS_PORT or 4190)",
        "  -t, --token <token>    Bearer auth token (default: $DEVSHELL_HARNESS_TOKEN or runtime.json)",
        "  -s, --session <id>     Initial session ID to open",
        "  -p, --project <id>     Initial project ID or name to select",
        "      --non-interactive  Connect, print status snapshot, and exit without TTY UI",
        "  -h, --help             Show this help message",
        "",
        "Slash commands inside TUI:",
        `  ${BUILTIN_SLASH_COMMANDS.filter((c) => c.surfaces !== "web")
            .map((c) => `/${c.name}`)
            .join(", ")}`,
    ].join("\n");

export const createNodeWebSocketFactory =
    (token?: string): WebSocketFactory =>
    (url, protocols) =>
        new WebSocket(
            url,
            [...protocols],
            token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
        ) as unknown as WebSocketLike;

export const createNodeFetchImpl =
    (token?: string): FetchLike =>
    (input, init) => {
        const headers: Record<string, string> = { ...(init?.headers ?? {}) };
        if (token && !headers.Authorization && !headers.authorization)
            headers.Authorization = `Bearer ${token}`;
        return globalThis.fetch(input, { ...init, headers }) as ReturnType<FetchLike>;
    };

function selectInitialSession(client: HarnessClient, options: TuiCliOptions): string | undefined {
    const state = client.store.getState();
    if (options.session && state.server.sessions[options.session]) return options.session;
    const grouped = selectGroupedSessions(state);
    if (options.project) {
        const q = options.project.toLowerCase();
        const match = grouped.find(
            (g) => g.project.id.toLowerCase() === q || g.project.name.toLowerCase() === q,
        );
        if (match?.sessions[0]) return match.sessions[0].session.id;
    }
    return grouped.find((g) => g.sessions.length > 0)?.sessions[0]?.session.id;
}

function waitForConnection(client: HarnessClient, timeoutMs: number): Promise<boolean> {
    const cur = client.store.getState().server.connectionState;
    if (cur === "connected" || cur === "disconnected") return Promise.resolve(cur === "connected");
    return new Promise((resolve) => {
        const done = (ok: boolean) => (clearTimeout(timer), unsub(), resolve(ok));
        const timer = setTimeout(() => done(false), timeoutMs);
        const unsub = client.store.subscribe(() => {
            const st = client.store.getState().server.connectionState;
            if (st === "connected" || st === "disconnected") done(st === "connected");
        });
    });
}

export async function runCli(
    argv: readonly string[] = process.argv.slice(2),
    env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
    let options: TuiCliOptions;
    try {
        options = parseCliArgs(argv, env);
    } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        console.error("Run with --help for usage.");
        return 2;
    }
    if (options.help) return (console.log(formatCliHelp()), 0);

    const client = new HarnessClient({
        baseUrl: options.url,
        ...(options.token ? { token: options.token } : {}),
        webSocketFactory: createNodeWebSocketFactory(options.token),
        fetchImpl: createNodeFetchImpl(options.token),
        autoReconnect: !options.nonInteractive,
    });

    let selected = false;
    const unsubAutoSelect = client.store.subscribe(() => {
        if (selected || client.store.getState().server.connectionState !== "connected") return;
        selected = true;
        const sid = selectInitialSession(client, options);
        const sess = sid ? client.store.getState().server.sessions[sid] : undefined;
        if (!sess) return;
        client.navigate({
            view: "chat",
            sessionId: sess.id,
            ...(sess.activeThreadId ? { threadId: sess.activeThreadId } : {}),
        });
        void loadSessionTranscripts(client, sess.id);
    });
    client.connect();

    if (options.nonInteractive) {
        const connected = await waitForConnection(client, 5000);
        unsubAutoSelect();
        const st = client.store.getState();
        const tid = st.ui.route.threadId;
        console.log(
            JSON.stringify(
                {
                    connected,
                    url: options.url,
                    revision: st.server.revision,
                    projects: Object.keys(st.server.projects).length,
                    sessions: Object.keys(st.server.sessions).length,
                    activeSessionId: st.ui.route.sessionId ?? null,
                    activeThreadPath: tid ? (selectThreadPath(st, tid) ?? null) : null,
                    ...(st.server.lastError ? { error: st.server.lastError } : {}),
                },
                null,
                2,
            ),
        );
        client.dispose();
        return connected ? 0 : 1;
    }

    return new Promise<number>((resolve) => {
        let finished = false;
        const lifecycle: { unmount?: () => void } = {};
        const shutdown = () => {
            if (finished) return;
            finished = true;
            process.off("SIGINT", shutdown);
            process.off("SIGTERM", shutdown);
            unsubAutoSelect();
            lifecycle.unmount?.();
            client.dispose();
            resolve(0);
        };
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
        const ink = render(React.createElement(TerminalScreen, { client, onQuit: shutdown }));
        lifecycle.unmount = () => ink.unmount();
        void ink.waitUntilExit().then(shutdown, shutdown);
    });
}

try {
    if (
        process.argv[1] &&
        realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
    ) {
        void runCli().then((code) => void (process.exitCode = code));
    }
} catch {
    // Ignore non-direct invocation errors
}
