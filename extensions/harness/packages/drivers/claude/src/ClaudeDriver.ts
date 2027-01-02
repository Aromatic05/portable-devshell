import type {
    DriverInstanceConfig,
    DriverModelInfo,
    DriverQuotaSnapshot,
} from "@portable-devshell/harness-contracts";
import {
    DriverError,
    killProcessGroup,
    LineSplitter,
    runCliCapture,
    spawnProcessGroup,
    type CompleteTextOptions,
    type DriverOpenOptions,
    type HarnessDriver,
    type HarnessHandle,
} from "@portable-devshell/harness-driver-core";

import { ClaudeHandle } from "./ClaudeHandle.js";
import {
    buildProbeEnv,
    formatClaudeControlRequest,
    hasClaudeManagedMcpConfig,
    isCustomAnthropicBaseUrl,
    parseClaudeQuotaSnapshot,
    parseClaudeStreamLine,
    parseInitializeModels,
    PROBE_ARGS,
    resolveClaudeAuthInfo,
} from "./ClaudeProtocol.js";

interface ProbeResult {
    readonly ok: boolean;
    readonly timedOut?: boolean;
    readonly initPayload?: Record<string, unknown>;
    readonly usagePayload?: Record<string, unknown>;
}

async function runControlProbe(
    config: DriverInstanceConfig,
    includeUsage: boolean,
    signal?: AbortSignal,
): Promise<ProbeResult> {
    if (signal?.aborted) return { ok: false, timedOut: true };
    const command = config.command?.trim() || "claude";
    const managed = await hasClaudeManagedMcpConfig();
    const child = spawnProcessGroup({
        command,
        args: managed ? [...PROBE_ARGS] : [...PROBE_ARGS, "--strict-mcp-config"],
        env: buildProbeEnv({ ...config.env }),
    });

    return new Promise((resolve) => {
        let settled = false;
        let initPayload: Record<string, unknown> | undefined;
        const finish = (res: ProbeResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            void killProcessGroup(child);
            resolve(res);
        };
        const onAbort = () => finish({ ok: false, timedOut: true });
        const timer = setTimeout(() => finish({ ok: false, timedOut: true }), 15_000);
        timer.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });

        const splitter = new LineSplitter((line) => {
            if (settled) return;
            const ev = parseClaudeStreamLine(line);
            if (ev?.kind === "control_response") {
                if (ev.requestId === "probe-init-1") {
                    if (ev.subtype === "error") return finish({ ok: false });
                    initPayload = ev.response ?? {};
                    if (!includeUsage) return finish({ ok: true, initPayload });
                    try {
                        child.stdin.write(
                            formatClaudeControlRequest("probe-usage-1", {
                                subtype: "get_usage",
                                skipBehaviors: true,
                            }),
                        );
                    } catch {
                        return finish({ ok: true, initPayload });
                    }
                } else if (ev.requestId === "probe-usage-1") {
                    return finish({
                        ok: true,
                        initPayload,
                        ...(ev.subtype === "success" ? { usagePayload: ev.response ?? {} } : {}),
                    });
                }
            }
        });
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => splitter.push(chunk));
        child.stdout.on("end", () => splitter.flush());
        child.once("error", () => finish({ ok: false }));
        child.once("close", () => {
            splitter.flush();
            finish({ ok: false });
        });
        try {
            child.stdin.write(
                formatClaudeControlRequest("probe-init-1", { subtype: "initialize" }),
            );
        } catch {
            finish({ ok: false });
        }
    });
}

export class ClaudeDriver implements HarnessDriver {
    readonly kind = "claude" as const;

    async open(options: DriverOpenOptions): Promise<HarnessHandle> {
        return ClaudeHandle.open(options);
    }

    async listModels(
        config: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly DriverModelInfo[]> {
        if (signal?.aborted) return [];
        const probe = await runControlProbe(config, false, signal);
        return probe.ok && probe.initPayload ? parseInitializeModels(probe.initPayload) : [];
    }

    async readQuota(
        config: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<DriverQuotaSnapshot | undefined> {
        const updatedAt = new Date().toISOString();
        const baseUrl = config.env?.ANTHROPIC_BASE_URL ?? process.env.ANTHROPIC_BASE_URL;
        if (isCustomAnthropicBaseUrl(baseUrl)) {
            return {
                driverInstanceId: config.id,
                accountKey: baseUrl ?? "custom-api",
                authenticated: true,
                windows: [],
                updatedAt,
            };
        }
        if (signal?.aborted) return undefined;
        const probe = await runControlProbe(config, true, signal);
        if (probe.timedOut) return undefined;
        if (!probe.ok || !probe.initPayload) {
            return {
                driverInstanceId: config.id,
                accountKey: "unauthenticated",
                authenticated: false,
                windows: [],
                updatedAt,
            };
        }
        const auth = resolveClaudeAuthInfo(probe.initPayload, baseUrl);
        return parseClaudeQuotaSnapshot(probe.usagePayload ?? {}, config.id, auth, updatedAt);
    }

    async completeText(options: CompleteTextOptions): Promise<string> {
        if (options.signal?.aborted) throw new DriverError("driver.aborted", "Aborted");
        const command = options.instanceConfig.command?.trim() || "claude";
        const args = [
            "-p",
            "--output-format",
            "text",
            "--no-session-persistence",
            "--max-turns",
            "1",
            ...(options.model ? ["--model", options.model] : []),
            ...(options.system?.trim() ? ["--system-prompt", options.system.trim()] : []),
        ];
        const cap = await runCliCapture(command, args, {
            env: buildProbeEnv({ ...options.instanceConfig.env }),
            stdinText: options.prompt,
            timeoutMs: 30_000,
            signal: options.signal,
        });
        if (!cap.ok) {
            throw new DriverError(
                options.signal?.aborted ? "driver.aborted" : "driver.failed",
                cap.stderr.trim() || `Claude completeText failed (exit ${cap.code ?? "null"})`,
            );
        }
        return cap.stdout.trim();
    }
}
