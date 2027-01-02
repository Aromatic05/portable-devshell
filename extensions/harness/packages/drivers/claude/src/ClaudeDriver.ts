import type {
    DriverInstanceConfig,
    DriverModelInfo,
    DriverQuotaSnapshot,
} from "@portable-devshell/harness-contracts";
import {
    DriverError,
    runCliCapture,
    type CompleteTextOptions,
    type DriverOpenOptions,
    type HarnessDriver,
    type HarnessHandle,
} from "@portable-devshell/harness-driver-core";

import { ClaudeHandle } from "./ClaudeHandle.js";
import {
    buildProbeEnv,
    formatClaudeControlRequest,
    isCustomAnthropicBaseUrl,
    parseClaudeQuotaSnapshot,
    parseInitializeModels,
    resolveClaudeAuthInfo,
    runClaudeProbe,
} from "./ClaudeProtocol.js";

interface ProbeResult {
    readonly ok: boolean;
    readonly timedOut?: boolean;
    readonly initPayload?: Record<string, unknown>;
    readonly usagePayload?: Record<string, unknown>;
}

function runControlProbe(
    config: DriverInstanceConfig,
    includeUsage: boolean,
    signal?: AbortSignal,
): Promise<ProbeResult> {
    let initPayload: Record<string, unknown> | undefined;
    return runClaudeProbe<ProbeResult>({
        command: config.command?.trim() || "claude",
        env: { ...config.env },
        initRequestId: "probe-init-1",
        signal,
        fallback: { ok: false },
        onTimeout: () => ({ ok: false, timedOut: true }),
        onEvent: (ev, { child, finish }) => {
            if (ev.kind !== "control_response") return;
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
                finish({
                    ok: true,
                    initPayload,
                    ...(ev.subtype === "success" ? { usagePayload: ev.response ?? {} } : {}),
                });
            }
        },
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
