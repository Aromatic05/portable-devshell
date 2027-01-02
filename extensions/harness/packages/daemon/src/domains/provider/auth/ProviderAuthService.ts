import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";

import {
    compactObject,
    type DriverInstanceConfig,
    type ProviderAuthConnectionsResult,
    type ProviderAuthFlowSnapshot,
    type ProviderAuthMethod,
} from "@portable-devshell/harness-contracts";
import {
    killProcessGroup,
    runCliCapture,
    spawnProcessGroup,
} from "@portable-devshell/harness-driver-core";
import { buildOpenCodeCliArgs } from "@portable-devshell/harness-driver-opencode";
import type { TerminalTransport } from "@portable-devshell/shared";

import { AuthTerminalSession } from "./AuthTerminalSession.js";
import {
    importOpenCodeApiKey,
    listOpenCodeConnections,
    logoutOpenCodeConnection,
    OPENCODE_UPSTREAM_PROVIDERS,
    switchOpenCodeConnection,
} from "./OpenCodeAuthStore.js";
import {
    listPiConnections,
    PI_UPSTREAM_PROVIDERS,
    removePiCredential,
    savePiApiKey,
} from "./PiAuthStore.js";

const AUTH_FLOW_TIMEOUT_MS = 5 * 60_000;
const TERMINAL_FLOW_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_TAIL = 2_000;
const MAX_RETAINED_FLOWS = 32;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/gu;
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gu;
const DEVICE_CODE_RE = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/u;

interface ActiveAuthFlow {
    snapshot: ProviderAuthFlowSnapshot;
    child?: ChildProcessWithoutNullStreams;
    terminal?: AuthTerminalSession;
    timer?: NodeJS.Timeout;
    output: string;
    onCompleted?: () => Promise<void> | void;
}

export interface StartAuthInput {
    readonly instance: DriverInstanceConfig;
    readonly runtimeEnv: Record<string, string | undefined>;
    readonly homeDir?: string;
    readonly method?: ProviderAuthMethod;
    readonly apiKey?: string;
    readonly targetProvider?: string;
    readonly label?: string;
    readonly onCompleted?: () => Promise<void> | void;
}

export interface LogoutAuthOptions {
    readonly targetProvider?: string;
    readonly credentialId?: string;
    readonly homeDir?: string;
}

export interface ProviderAuthServiceOptions {
    readonly onFlowUpdated?: (snapshot: ProviderAuthFlowSnapshot) => void;
    readonly timeoutMs?: number;
    readonly openTerminalTransport?: (
        instance: string,
        signal?: AbortSignal,
    ) => Promise<TerminalTransport>;
}

function stripAnsi(text: string): string {
    return text.replace(ANSI_RE, "");
}

function appendTail(current: string, chunk: string): string {
    const next = current + stripAnsi(chunk);
    return next.length > MAX_OUTPUT_TAIL ? next.slice(-MAX_OUTPUT_TAIL) : next;
}

function resolveCliCommand(instance: DriverInstanceConfig): string {
    if (instance.command?.trim()) return instance.command.trim();
    if (instance.kind === "codex") return "codex";
    if (instance.kind === "claude") return "claude";
    if (instance.kind === "opencode") return "opencode";
    if (instance.kind === "pi") return "pi";
    return "agy";
}

function buildHeadlessAuthEnv(
    runtimeEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
    return {
        ...runtimeEnv,
        DISPLAY: undefined,
        WAYLAND_DISPLAY: undefined,
        XDG_SESSION_TYPE: undefined,
        BROWSER: "true",
        NO_COLOR: "1",
        CI: undefined,
    };
}

function extractFirstAuthUrl(text: string): string | undefined {
    const matches = text.match(URL_RE);
    if (!matches) return undefined;
    for (const raw of matches) {
        const cleaned = raw.replace(/[.,;:]+$/u, "");
        if (/^https:\/\//iu.test(cleaned)) return cleaned;
    }
    return matches[0]?.replace(/[.,;:]+$/u, "");
}

function extractExpectedRedirectUri(authUrl?: string): URL | undefined {
    if (!authUrl) return undefined;
    try {
        const parsed = new URL(authUrl);
        const raw = parsed.searchParams.get("redirect_uri")?.trim();
        if (!raw) return undefined;
        const target = new URL(raw);
        if (target.protocol !== "http:") return undefined;
        if (target.hostname !== "127.0.0.1" && target.hostname !== "localhost") return undefined;
        return target;
    } catch {
        return undefined;
    }
}

function parseLoopbackCallbackUrl(input: string, authUrl?: string): URL | undefined {
    try {
        const parsed = new URL(input.trim());
        if (parsed.protocol !== "http:") return undefined;
        if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return undefined;
        const expected = extractExpectedRedirectUri(authUrl);
        if (expected) {
            if (parsed.port !== expected.port || parsed.pathname !== expected.pathname) {
                return undefined;
            }
            return parsed;
        }
        if (
            !/(?:callback|oauth|auth)/iu.test(parsed.pathname) &&
            !parsed.searchParams.has("code")
        ) {
            return undefined;
        }
        return parsed;
    } catch {
        return undefined;
    }
}

export class ProviderAuthService {
    private readonly flows = new Map<string, ActiveAuthFlow>();
    private readonly onFlowUpdated?: (snapshot: ProviderAuthFlowSnapshot) => void;
    private readonly timeoutMs: number;
    private readonly openTerminalTransport?: (
        instance: string,
        signal?: AbortSignal,
    ) => Promise<TerminalTransport>;

    constructor(options: ProviderAuthServiceOptions = {}) {
        this.onFlowUpdated = options.onFlowUpdated;
        this.timeoutMs = Math.max(5_000, options.timeoutMs ?? AUTH_FLOW_TIMEOUT_MS);
        this.openTerminalTransport = options.openTerminalTransport;
    }

    getStatus(flowId: string): ProviderAuthFlowSnapshot | undefined {
        return this.flows.get(flowId)?.snapshot;
    }

    getTerminalSession(flowId: string): AuthTerminalSession | undefined {
        return this.flows.get(flowId)?.terminal;
    }

    async listConnections(
        instance: DriverInstanceConfig,
        runtimeEnv: Record<string, string | undefined>,
        homeDir = homedir(),
    ): Promise<ProviderAuthConnectionsResult> {
        if (instance.kind === "opencode") {
            const command = resolveCliCommand(instance);
            const connections = await listOpenCodeConnections(command, runtimeEnv);
            return {
                connections,
                supportedProviders: OPENCODE_UPSTREAM_PROVIDERS,
                supportsSwitch: true,
                supportsTerminalLogin: true,
            };
        }
        if (instance.kind === "pi") {
            const connections = listPiConnections(runtimeEnv, homeDir);
            return {
                connections,
                supportedProviders: PI_UPSTREAM_PROVIDERS,
                supportsSwitch: false,
                supportsTerminalLogin: true,
            };
        }
        return {
            connections: [],
            supportedProviders: [],
            supportsSwitch: false,
            supportsTerminalLogin: instance.kind !== "native",
        };
    }

    async start(input: StartAuthInput): Promise<ProviderAuthFlowSnapshot> {
        const { instance, runtimeEnv, apiKey, targetProvider, label, onCompleted } = input;
        const homeDir = input.homeDir ?? homedir();
        await this.cancelForDriver(instance.id);

        const now = new Date().toISOString();
        const flowId = `auth_${randomUUID().slice(0, 12)}`;

        if (instance.kind === "native") {
            throw new Error("Native providers authenticate via API key updates.");
        }

        const command = resolveCliCommand(instance);
        const method: ProviderAuthMethod =
            input.method ??
            (instance.kind === "opencode" || instance.kind === "pi" ? "terminal" : "oauth_browser");

        // 1. Structured API key flows (Codex / OpenCode / Pi)
        if (method === "api_key") {
            if (instance.kind === "codex") {
                const trimmedKey = apiKey?.trim();
                if (!trimmedKey) throw new Error("API key is required for Codex API key login.");
                const cap = await runCliCapture(command, ["login", "--with-api-key"], {
                    env: runtimeEnv,
                    stdinText: `${trimmedKey}\n`,
                    timeoutMs: 30_000,
                });
                return this.completeInstantFlow(
                    flowId,
                    instance.id,
                    method,
                    cap.ok,
                    cap.stdout || cap.stderr,
                    cap.ok
                        ? undefined
                        : (cap.stderr || cap.stdout).trim().slice(0, 300) ||
                              `codex login exited with ${cap.code ?? "error"}`,
                    onCompleted,
                );
            }
            if (instance.kind === "opencode") {
                const res = await importOpenCodeApiKey(
                    command,
                    targetProvider ?? "",
                    apiKey ?? "",
                    label,
                    runtimeEnv,
                );
                return this.completeInstantFlow(
                    flowId,
                    instance.id,
                    method,
                    res.ok,
                    res.detail,
                    res.ok ? undefined : res.detail,
                    onCompleted,
                );
            }
            if (instance.kind === "pi") {
                const saved = savePiApiKey(targetProvider ?? "", apiKey ?? "", runtimeEnv, homeDir);
                return this.completeInstantFlow(
                    flowId,
                    instance.id,
                    method,
                    true,
                    `Saved API key for "${saved.providerId}" in ${saved.authPath}.`,
                    undefined,
                    onCompleted,
                );
            }
        }

        // 2. Interactive PTY terminal login flow (OpenCode / Pi / any CLI)
        if (method === "terminal") {
            return await this.startTerminalFlow(
                flowId,
                instance,
                command,
                runtimeEnv,
                homeDir,
                targetProvider,
                onCompleted,
            );
        }

        // 3. Headless OAuth / Device-Code flow (Codex / Claude / Antigravity)
        const args =
            instance.kind === "codex"
                ? method === "device_code"
                    ? ["login", "--device-auth"]
                    : ["login"]
                : instance.kind === "claude"
                  ? ["auth", "login"]
                  : instance.kind === "agy"
                    ? ["login", "--no-browser"]
                    : buildOpenCodeCliArgs(["auth", "login"], undefined, runtimeEnv);

        const isDeviceCode = instance.kind === "codex" && method === "device_code";
        const instructions = isDeviceCode
            ? "Open the verification link in your browser and enter the device code."
            : "Open the sign-in link in your browser, then paste the returned code or localhost redirect URL below.";

        const initial: ProviderAuthFlowSnapshot = compactObject({
            flowId,
            driverInstanceId: instance.id,
            method,
            status: "starting",
            instructions,
            needsCodeInput: !isDeviceCode,
            supportsRedirectPaste: !isDeviceCode,
            startedAt: now,
            updatedAt: now,
        }) as ProviderAuthFlowSnapshot;

        const child = spawnProcessGroup({
            command,
            args,
            env: buildHeadlessAuthEnv(runtimeEnv),
        });

        const flow: ActiveAuthFlow = {
            snapshot: initial,
            child,
            output: "",
            onCompleted,
        };
        this.flows.set(flowId, flow);
        this.pruneTerminalFlows();
        this.emit(initial);

        const timer = setTimeout(() => {
            if (this.isTerminal(flow.snapshot.status)) return;
            this.updateFlow(flow, {
                status: "failed",
                error: "Authentication timed out before completion.",
            });
            if (flow.child) void killProcessGroup(flow.child);
        }, this.timeoutMs);
        timer.unref?.();
        flow.timer = timer;

        const handleChunk = (chunk: Buffer | string) => {
            if (this.isTerminal(flow.snapshot.status)) return;
            flow.output = appendTail(flow.output, chunk.toString());
            const url = flow.snapshot.authUrl ?? extractFirstAuthUrl(flow.output);
            const codeMatch =
                instance.kind === "codex"
                    ? (flow.snapshot.userCode ?? flow.output.match(DEVICE_CODE_RE)?.[1])
                    : undefined;
            const nextStatus =
                url || codeMatch
                    ? flow.snapshot.status === "starting"
                        ? "awaiting_user"
                        : flow.snapshot.status
                    : flow.snapshot.status;
            this.updateFlow(flow, {
                status: nextStatus,
                ...(url ? { authUrl: url } : {}),
                ...(instance.kind === "codex" && url ? { verificationUri: url } : {}),
                ...(codeMatch ? { userCode: codeMatch } : {}),
                outputTail: flow.output,
            });
        };

        child.stdout.on("data", handleChunk);
        child.stderr.on("data", handleChunk);

        child.once("error", (err) => {
            this.clearTimer(flow);
            if (this.isTerminal(flow.snapshot.status)) return;
            this.updateFlow(flow, {
                status: "failed",
                error: err.message || `Failed to launch "${command}"`,
                outputTail: flow.output,
            });
        });

        child.once("close", (code) => {
            this.clearTimer(flow);
            flow.child = undefined;
            if (this.isTerminal(flow.snapshot.status)) return;
            if (code === 0) {
                this.updateFlow(flow, { status: "completed", outputTail: flow.output });
                if (flow.onCompleted) {
                    void Promise.resolve(flow.onCompleted()).catch(() => {});
                }
            } else {
                const detail =
                    flow.output
                        .trim()
                        .split(/\r?\n/u)
                        .filter(Boolean)
                        .slice(-2)
                        .join(" ")
                        .slice(0, 260) || `Login process exited with code ${code ?? "error"}`;
                this.updateFlow(flow, {
                    status: "failed",
                    error: detail,
                    outputTail: flow.output,
                });
            }
        });

        return flow.snapshot;
    }

    private async completeInstantFlow(
        flowId: string,
        driverInstanceId: string,
        method: ProviderAuthMethod,
        ok: boolean,
        output: string,
        error: string | undefined,
        onCompleted?: () => Promise<void> | void,
    ): Promise<ProviderAuthFlowSnapshot> {
        const now = new Date().toISOString();
        const snapshot: ProviderAuthFlowSnapshot = compactObject({
            flowId,
            driverInstanceId,
            method,
            status: ok ? "completed" : "failed",
            outputTail: appendTail("", output),
            error,
            startedAt: now,
            updatedAt: now,
        }) as ProviderAuthFlowSnapshot;
        this.flows.set(flowId, { snapshot, output: snapshot.outputTail ?? "" });
        this.pruneTerminalFlows();
        this.emit(snapshot);
        if (ok && onCompleted) {
            await Promise.resolve(onCompleted()).catch(() => {});
        }
        return snapshot;
    }

    private async startTerminalFlow(
        flowId: string,
        instance: DriverInstanceConfig,
        command: string,
        runtimeEnv: Record<string, string | undefined>,
        homeDir: string,
        targetProvider: string | undefined,
        onCompleted?: () => Promise<void> | void,
    ): Promise<ProviderAuthFlowSnapshot> {
        const now = new Date().toISOString();
        const argv: string[] =
            instance.kind === "opencode"
                ? [
                      command,
                      ...buildOpenCodeCliArgs(
                          targetProvider?.trim()
                              ? ["auth", "login", targetProvider.trim()]
                              : ["auth", "login"],
                          undefined,
                          runtimeEnv,
                      ),
                  ]
                : instance.kind === "pi"
                  ? [command]
                  : instance.kind === "claude"
                    ? [command, "auth", "login"]
                    : instance.kind === "codex"
                      ? [command, "login"]
                      : [command, "login", "--no-browser"];

        const instructions =
            instance.kind === "pi"
                ? "Run /login inside Pi to sign in to a subscription or provider, then exit (/exit or Ctrl+C) to refresh."
                : "Complete the interactive sign-in inside the terminal below. Credentials will refresh automatically when it exits.";

        const initial: ProviderAuthFlowSnapshot = compactObject({
            flowId,
            driverInstanceId: instance.id,
            method: "terminal",
            status: "awaiting_user",
            instructions,
            terminalAvailable: true,
            startedAt: now,
            updatedAt: now,
        }) as ProviderAuthFlowSnapshot;

        const flow: ActiveAuthFlow = {
            snapshot: initial,
            output: "",
            onCompleted,
        };

        const onTerminalExit = (code: number | null, errMsg?: string) => {
            this.clearTimer(flow);
            flow.terminal = undefined;
            if (this.isTerminal(flow.snapshot.status)) return;
            // Pi interactive TUI often exits with 0 or 130 (Ctrl+C) after /login; still refresh!
            const ok = code === 0 || (instance.kind === "pi" && (code === 130 || code === null));
            this.updateFlow(flow, {
                status: ok ? "completed" : "failed",
                terminalAvailable: false,
                ...(ok
                    ? {}
                    : { error: errMsg || `Terminal sign-in exited with code ${code ?? "error"}` }),
            });
            if (flow.onCompleted) {
                void Promise.resolve(flow.onCompleted()).catch(() => {});
            }
        };
        let terminal: AuthTerminalSession;
        if (this.openTerminalTransport !== undefined) {
            try {
                const transport = await this.openTerminalTransport("local");
                terminal = await AuthTerminalSession.openWithWorker(
                    transport,
                    argv,
                    runtimeEnv,
                    homeDir,
                    onTerminalExit,
                );
            } catch {
                terminal = new AuthTerminalSession(argv, runtimeEnv, onTerminalExit);
            }
        } else {
            terminal = new AuthTerminalSession(argv, runtimeEnv, onTerminalExit);
        }
        flow.terminal = terminal;

        const timer = setTimeout(
            () => {
                if (this.isTerminal(flow.snapshot.status)) return;
                this.updateFlow(flow, {
                    status: "failed",
                    terminalAvailable: false,
                    error: "Interactive terminal sign-in timed out.",
                });
                flow.terminal?.kill();
                flow.terminal = undefined;
            },
            Math.max(this.timeoutMs, TERMINAL_FLOW_TIMEOUT_MS),
        );
        timer.unref?.();
        flow.timer = timer;

        this.flows.set(flowId, flow);
        this.pruneTerminalFlows();
        this.emit(initial);
        return flow.snapshot;
    }

    async submit(flowId: string, rawInput: string): Promise<ProviderAuthFlowSnapshot> {
        const flow = this.flows.get(flowId);
        if (!flow) throw new Error(`Auth flow "${flowId}" not found`);
        if (this.isTerminal(flow.snapshot.status)) return flow.snapshot;

        const input = rawInput.trim();
        if (!input) throw new Error("Authentication code or redirect URL must not be empty.");

        if (flow.terminal) {
            flow.terminal.write(`${input}\n`);
            return flow.snapshot;
        }

        this.updateFlow(flow, { status: "completing" });

        const loopbackUrl = parseLoopbackCallbackUrl(input, flow.snapshot.authUrl);
        if (loopbackUrl) {
            try {
                await fetch(loopbackUrl, {
                    redirect: "manual",
                    signal: AbortSignal.timeout(10_000),
                });
                return flow.snapshot;
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                this.updateFlow(flow, {
                    status: "awaiting_user",
                    error: `Failed to deliver loopback callback: ${msg}`,
                });
                return flow.snapshot;
            }
        }

        if (flow.child && !flow.child.stdin.destroyed) {
            flow.child.stdin.write(`${input}\n`);
        }
        return flow.snapshot;
    }

    async cancel(flowId: string): Promise<boolean> {
        const flow = this.flows.get(flowId);
        if (!flow) return false;
        this.clearTimer(flow);
        const hadTerminal = Boolean(flow.terminal);
        if (!this.isTerminal(flow.snapshot.status)) {
            this.updateFlow(flow, { status: "cancelled", terminalAvailable: false });
        }
        if (flow.terminal) {
            flow.terminal.kill();
            flow.terminal = undefined;
        }
        if (flow.child) {
            const child = flow.child;
            flow.child = undefined;
            await killProcessGroup(child);
        }
        // If user closed a terminal sign-in session early after finishing /login, still refresh!
        if (hadTerminal && flow.onCompleted) {
            void Promise.resolve(flow.onCompleted()).catch(() => {});
        }
        return true;
    }

    async logout(
        instance: DriverInstanceConfig,
        runtimeEnv: Record<string, string | undefined>,
        opts: LogoutAuthOptions = {},
    ): Promise<{ readonly ok: boolean; readonly detail?: string }> {
        await this.cancelForDriver(instance.id);
        if (instance.kind === "native") {
            return { ok: true, detail: "Cleared native API key." };
        }
        if (instance.kind === "pi") {
            return removePiCredential(opts.targetProvider ?? "", runtimeEnv, opts.homeDir);
        }
        const command = resolveCliCommand(instance);
        if (instance.kind === "opencode") {
            return logoutOpenCodeConnection(
                command,
                opts.targetProvider,
                opts.credentialId,
                runtimeEnv,
            );
        }
        const args =
            instance.kind === "codex" || instance.kind === "agy" ? ["logout"] : ["auth", "logout"];
        const cap = await runCliCapture(command, args, {
            env: runtimeEnv,
            timeoutMs: 20_000,
        });
        const detail = (cap.stdout || cap.stderr).trim().slice(0, 240) || undefined;
        return compactObject({ ok: cap.ok, detail }) as {
            readonly ok: boolean;
            readonly detail?: string;
        };
    }

    async switchCredential(
        instance: DriverInstanceConfig,
        runtimeEnv: Record<string, string | undefined>,
        targetProvider: string,
        credentialId?: string,
    ): Promise<{ readonly ok: boolean; readonly detail?: string }> {
        if (instance.kind !== "opencode") {
            return { ok: false, detail: "Account switching is only supported for OpenCode." };
        }
        const command = resolveCliCommand(instance);
        return switchOpenCodeConnection(command, targetProvider, credentialId, runtimeEnv);
    }

    async dispose(): Promise<void> {
        await Promise.all(Array.from(this.flows.keys()).map((id) => this.cancel(id)));
        this.flows.clear();
    }

    async cancelForDriver(driverInstanceId: string): Promise<void> {
        const activeIds = Array.from(this.flows.values())
            .filter(
                (f) =>
                    f.snapshot.driverInstanceId === driverInstanceId &&
                    !this.isTerminal(f.snapshot.status),
            )
            .map((f) => f.snapshot.flowId);
        await Promise.all(activeIds.map((id) => this.cancel(id)));
    }

    private isTerminal(status: ProviderAuthFlowSnapshot["status"]): boolean {
        return status === "completed" || status === "failed" || status === "cancelled";
    }

    private clearTimer(flow: ActiveAuthFlow): void {
        if (flow.timer) {
            clearTimeout(flow.timer);
            flow.timer = undefined;
        }
    }

    private updateFlow(
        flow: ActiveAuthFlow,
        patch: Partial<Omit<ProviderAuthFlowSnapshot, "flowId" | "driverInstanceId" | "startedAt">>,
    ): void {
        flow.snapshot = compactObject({
            ...flow.snapshot,
            ...patch,
            updatedAt: new Date().toISOString(),
        }) as ProviderAuthFlowSnapshot;
        this.emit(flow.snapshot);
    }

    private emit(snapshot: ProviderAuthFlowSnapshot): void {
        try {
            this.onFlowUpdated?.(snapshot);
        } catch {
            // Never let listener errors crash auth subprocesses
        }
    }

    private pruneTerminalFlows(): void {
        if (this.flows.size <= MAX_RETAINED_FLOWS) return;
        for (const [id, flow] of this.flows) {
            if (this.flows.size <= MAX_RETAINED_FLOWS) break;
            if (this.isTerminal(flow.snapshot.status)) {
                this.flows.delete(id);
            }
        }
    }
}
