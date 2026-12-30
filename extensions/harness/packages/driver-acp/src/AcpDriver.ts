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

import { AcpHandle } from "./AcpHandle.js";
import {
    isAgyCommand,
    parseAgyModelsOutput,
    parseAgyUsageJsonOutput,
    parseAgyUsageTextOutput,
} from "./AcpProtocol.js";

export class AcpDriver implements HarnessDriver {
    readonly kind = "acp" as const;

    async open(options: DriverOpenOptions): Promise<HarnessHandle> {
        return AcpHandle.open(options);
    }

    async listModels(
        config: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly DriverModelInfo[]> {
        // P2-4: default command to "agy" matching AcpHandle.open()
        const command = config.command?.trim() || "agy";
        if (!isAgyCommand(command) || signal?.aborted) return [];
        const cap = await runCliCapture(command, ["models"], {
            env: { ...config.env },
            timeoutMs: 30_000,
            signal,
        });
        return cap.ok ? parseAgyModelsOutput(cap.stdout) : [];
    }

    async readQuota(
        config: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<DriverQuotaSnapshot | undefined> {
        const command = config.command?.trim() || "agy";
        const updatedAt = new Date().toISOString();
        if (!isAgyCommand(command)) return undefined;
        const env = { ...config.env };
        let cap = await runCliCapture(command, ["usage", "--json"], {
            env,
            timeoutMs: 15_000,
            signal,
        });
        if (cap.ok) {
            return (
                parseAgyUsageJsonOutput(cap.stdout, config.id, updatedAt) ??
                parseAgyUsageTextOutput(cap.stdout, config.id, updatedAt)
            );
        }
        if (
            /unknown flag[^\n]*--json|unexpected argument[^\n]*--json|unrecognized option[^\n]*--json/iu.test(
                cap.stderr,
            )
        ) {
            cap = await runCliCapture(command, ["usage"], { env, timeoutMs: 15_000, signal });
            if (cap.ok) return parseAgyUsageTextOutput(cap.stdout, config.id, updatedAt);
        }
        return {
            driverInstanceId: config.id,
            accountKey: "unauthenticated",
            authenticated: false,
            windows: [],
            updatedAt,
        };
    }
}
