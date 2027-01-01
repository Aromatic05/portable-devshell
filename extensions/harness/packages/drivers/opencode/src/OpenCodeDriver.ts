import type {
    DriverInstanceConfig,
    DriverModelInfo,
    DriverQuotaSnapshot,
} from "@portable-devshell/harness-contracts";
import {
    runCliCapture,
    type DriverOpenOptions,
    type HarnessDriver,
    type HarnessHandle,
} from "@portable-devshell/harness-driver-core";

import { openOpenCodeHandle } from "./OpenCodeHandle.js";
import { buildOpenCodeCliArgs, parseOpenCodeModelsOutput } from "./OpenCodeProtocol.js";

export class OpenCodeDriver implements HarnessDriver {
    readonly kind = "opencode" as const;

    async open(options: DriverOpenOptions): Promise<HarnessHandle> {
        return openOpenCodeHandle(options);
    }

    async listModels(
        config: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly DriverModelInfo[]> {
        if (signal?.aborted) return [];
        const command = config.command?.trim() || "opencode";
        const env = { ...config.env };
        const args = buildOpenCodeCliArgs(["models"], undefined, env);
        const cap = await runCliCapture(command, args, {
            env,
            timeoutMs: 30_000,
            signal,
        });
        return cap.ok ? parseOpenCodeModelsOutput(cap.stdout) : [];
    }

    async readQuota(
        _config: DriverInstanceConfig,
        _signal?: AbortSignal,
    ): Promise<DriverQuotaSnapshot | undefined> {
        return undefined;
    }
}
