import {
    DriverError,
    StdioSessionHandle,
    type DriverOpenOptions,
    type HarnessHandle,
} from "@portable-devshell/harness-driver-core";

import { buildOpenCodeCliArgs } from "./OpenCodeProtocol.js";

export async function openOpenCodeHandle(options: DriverOpenOptions): Promise<HarnessHandle> {
    if (options.executionMode === "devshell-strict") {
        throw new DriverError(
            "driver.unsupported_mode",
            'OpenCode driver does not support "devshell-strict" mode; use "local-hybrid" or "local-only".',
        );
    }
    const command = options.instanceConfig.command?.trim() || "opencode";
    const env: Record<string, string | undefined> = {
        ...options.instanceConfig.env,
        ...options.env,
    };
    const args = buildOpenCodeCliArgs(["acp"], options.instanceConfig.args, env);

    return StdioSessionHandle.open({
        driverKind: "opencode",
        command,
        args,
        env,
        openOptions: options,
    });
}
