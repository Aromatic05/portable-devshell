import { isAbsolute, resolve } from "node:path";

import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

import { scanSecrets } from "./scan/SecretScan.js";

export function createSecretCodeObject(): CodeObjectBinding {
    return {
        invoke: async (
            method: string,
            input: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): Promise<ExtensionJsonValue> => {
            context.signal.throwIfAborted();
            if (method !== "scan") {
                throw new TypeError(`Unknown secret method: ${method}`);
            }
            if (!context.localOwner) {
                throw new Error(
                    "devshell.secret.scan requires local owner CLI authority.",
                );
            }
            const args = asRecord(input);
            const directory = optionalString(args, "directory") ?? ".";
            let cwd: string;
            if (isAbsolute(directory)) {
                cwd = resolve(directory);
            } else if (context.workingDirectory !== undefined) {
                cwd = resolve(context.workingDirectory, directory);
            } else if (context.workspace !== undefined) {
                cwd = resolve(context.workspace, directory);
            } else {
                throw new TypeError(
                    "devshell.secret.scan requires an absolute directory or a bound workingDirectory.",
                );
            }
            const glob = optionalString(args, "glob");
            const limit =
                typeof args.limit === "number" ? args.limit : undefined;
            return (await scanSecrets({
                cwd,
                ...(glob === undefined ? {} : { glob }),
                ...(limit === undefined ? {} : { limit }),
                signal: context.signal,
            })) as unknown as ExtensionJsonValue;
        },
    };
}

function asRecord(value: ExtensionJsonValue): Record<string, ExtensionJsonValue> {
    if (typeof value === "object" && value !== null && !Array.isArray(value))
        return value;
    throw new TypeError("Arguments must be a JSON object.");
}

function optionalString(
    record: Record<string, ExtensionJsonValue>,
    key: string,
): string | undefined {
    const value = record[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
}
