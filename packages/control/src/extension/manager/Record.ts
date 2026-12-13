import {
    controlErrorCodes,
    createRemoteError,
    type ExtensionRuntimeRecord,
} from "@portable-devshell/shared";

import type { ExtensionControlPort } from "../Api.js";

export async function requireRecord(
    port: ExtensionControlPort,
    id: string,
): Promise<ExtensionRuntimeRecord> {
    const record = (await port.list()).find((candidate) => candidate.id === id);
    if (record !== undefined) return record;
    throw createRemoteError({
        code: controlErrorCodes.extensionNotFound,
        details: { extensionId: id },
        message: `Extension ${id} is not installed.`,
        retryable: false,
    });
}
