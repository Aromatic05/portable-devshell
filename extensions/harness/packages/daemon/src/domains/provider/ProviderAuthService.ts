import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";

import {
    compactObject,
    type DriverInstanceConfig,
    type ProviderAuthFlowSnapshot,
    type ProviderAuthMethod,
} from "@portable-devshell/harness-contracts";
import {
    killProcessGroup,
    runCliCapture,
    spawnProcessGroup,
} from "@portable-devshell/harness-driver-core";
import { buildOpenCodeCliArgs } from "@portable-devshell/harness-driver-opencode";

const AUTH_FLOW_TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT_TAIL = 2_000;
const MAX_RETAINED_FLOWS = 32;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/gu;
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gu;
const DEVICE_CODE_RE = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/u;

interface ActiveAuthFlow {
    snapshot: ProviderAuthFlowSnapshot;
    child?: ChildProcessWithoutNullStreams;
    timer?: NodeJS.Timeout;
    output: string;
    onCompleted?: () => Promise<void> | void;
}

export interface StartAuthInput {
    readonly instance: DriverInstanceConfig;
    readonly runtimeEnv: Record<string, string>;
    readonly method?: ProviderAuthMethod;
    readonly apiKey?: string;
    readonly onCompleted?: () => Promise<void> | void;
}

export interface ProviderAuthServiceOptions {
    readonly onFlowUpdated?: (snapshot: ProviderAuthFlowSnapshot) => void;
    readonly timeoutMs?: number;
}

function stripAnsi(text: string): string {
    return text.replace(ANSI_RE, "");
}

function appendTail(current: string, chunk: string): string {
    const next = current + stripAnsi(chunk);
    return next.length > MAX_OUTPUT_TAIL ? next.slice(-MAX_OUTPUT_TAIL) : next;
}

function buildHeadlessAuthEnv(
    runtimeEnv: Record<string, string>,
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

    constructor(options: ProviderAuthServiceOptions = {}) {
        this.onFlowUpdated = options.onFlowUpdated;
        this.timeoutMs = Math.max(5_000, options.timeoutMs ?? AUTH_FLOW_TIMEOUT_MS);
    }

    getStatus(flowId: string): ProviderAuthFlowSnapshot | undefined {
        return this.flows.get(flowId)?.snapshot;
    }

    async start(input: StartAuthInput): Promise<ProviderAuthFlowSnapshot> {
        const { instance, runtimeEnv, apiKey, onCompleted } = input;
        await this.cancelForDriver(instance.id);

        const now = new Date().toISOString();
        const flowId = `auth_${randomUUID().slice(0, 12)}`;

        if (instance.kind === "native") {
            throw new Error("Native providers authenticate via API key updates.");
        }
        if (instance.kind === "pi") {
            throw new Error(
                "Pi supports multiple upstream providers. Configure provider API keys in Environment Variables or run `pi auth login <provider>` in a terminal.",
            );
        }

        const command =
            instance.command?.trim() ||
            (instance.kind === "codex"
                ? "codex"
                : instance.kind === "claude"
                  ? "claude"
                  : instance.kind === "opencode"
                    ? "opencode"
                    : "agy");

        const method: ProviderAuthMethod = input.method ?? "oauth_browser";

        if (instance.kind === "codex" && method === "api_key") {
            const trimmedKey = apiKey?.trim();
            if (!trimmedKey) throw new Error("API key is required for Codex API key login.");
            const cap = await runCliCapture(command, ["login", "--with-api-key"], {
                env: runtimeEnv,
                stdinText: `${trimmedKey}\n`,
                timeoutMs: 30_000,
            });
            const snapshot: ProviderAuthFlowSnapshot = compactObject({
                flowId,
                driverInstanceId: instance.id,
                method,
                status: cap.ok ? "completed" : "failed",
                outputTail: appendTail("", cap.stdout || cap.stderr),
                error: cap.ok
                    ? undefined
                    : (cap.stderr || cap.stdout).trim().slice(0, 300) ||
                      `codex login exited with ${cap.code ?? "error"}`,
                startedAt: now,
                updatedAt: new Date().toISOString(),
            }) as ProviderAuthFlowSnapshot;
            this.flows.set(flowId, { snapshot, output: snapshot.outputTail ?? "" });
            this.emit(snapshot);
            if (cap.ok && onCompleted) await Promise.resolve(onCompleted()).catch(() => {});
            return snapshot;
        }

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

    async submit(flowId: string, rawInput: string): Promise<ProviderAuthFlowSnapshot> {
        const flow = this.flows.get(flowId);
        if (!flow) throw new Error(`Auth flow "${flowId}" not found`);
        if (this.isTerminal(flow.snapshot.status)) return flow.snapshot;

        const input = rawInput.trim();
        if (!input) throw new Error("Authentication code or redirect URL must not be empty.");

        this.updateFlow(flow, { status: "completing" });

        const loopbackUrl = parseLoopbackCallbackUrl(input, flow.snapshot.authUrl);
        if (loopbackUrl) {
            try {
                await fetch(loopbackUrl, { redirect: "manual" });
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
        if (!this.isTerminal(flow.snapshot.status)) {
            this.updateFlow(flow, { status: "cancelled" });
        }
        if (flow.child) {
            const child = flow.child;
            flow.child = undefined;
            await killProcessGroup(child);
        }
        return true;
    }

    async logout(
        instance: DriverInstanceConfig,
        runtimeEnv: Record<string, string>,
    ): Promise<{ readonly ok: boolean; readonly detail?: string }> {
        await this.cancelForDriver(instance.id);
        if (instance.kind === "native") {
            return { ok: true, detail: "Cleared native API key." };
        }
        if (instance.kind === "pi") {
            return {
                ok: false,
                detail: "Run `pi auth logout <provider>` in a terminal or clear provider API keys from Environment Variables.",
            };
        }
        const command =
            instance.command?.trim() ||
            (instance.kind === "codex"
                ? "codex"
                : instance.kind === "claude"
                  ? "claude"
                  : instance.kind === "opencode"
                    ? "opencode"
                    : "agy");
        const args =
            instance.kind === "codex" || instance.kind === "agy"
                ? ["logout"]
                : instance.kind === "opencode"
                  ? buildOpenCodeCliArgs(["auth", "logout"], undefined, runtimeEnv)
                  : ["auth", "logout"];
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

    private pruneTerminalFlows(): void {
        if (this.flows.size <= MAX_RETAINED_FLOWS) return;
        for (const [id, flow] of this.flows.entries()) {
            if (this.flows.size <= MAX_RETAINED_FLOWS) break;
            if (this.isTerminal(flow.snapshot.status)) this.flows.delete(id);
        }
    }

    private clearTimer(flow: ActiveAuthFlow): void {
        if (flow.timer) {
            clearTimeout(flow.timer);
            flow.timer = undefined;
        }
    }

    private isTerminal(status: ProviderAuthFlowSnapshot["status"]): boolean {
        return status === "completed" || status === "failed" || status === "cancelled";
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
            // never break auth flow on listener error
        }
    }
}
