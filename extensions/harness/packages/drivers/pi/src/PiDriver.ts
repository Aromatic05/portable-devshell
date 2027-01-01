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

import { PiHandle } from "./PiHandle.js";
import { parsePiModelsOutput } from "./PiProtocol.js";

export class PiDriver implements HarnessDriver {
    readonly kind = "pi" as const;

    async open(options: DriverOpenOptions): Promise<HarnessHandle> {
        return PiHandle.open(options);
    }

    async listModels(
        config: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly DriverModelInfo[]> {
        if (signal?.aborted) return [];
        const command = config.command?.trim() || "pi";
        const cap = await runCliCapture(command, ["--list-models"], {
            env: { ...config.env },
            timeoutMs: 30_000,
            signal,
        });
        return cap.ok ? parsePiModelsOutput(cap.stdout) : [];
    }

    async readQuota(
        _config: DriverInstanceConfig,
        _signal?: AbortSignal,
    ): Promise<DriverQuotaSnapshot | undefined> {
        return undefined;
    }
}
