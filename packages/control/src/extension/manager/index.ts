import {
    createRemoteError,
    controlErrorCodes,
    type ExtensionRemoveResult,
    type ExtensionRuntimeRecord,
} from "@portable-devshell/shared";

import type {
    ExtensionControlPort,
} from "../Api.js";
import type { ExtensionHost } from "../host/index.js";
import {
    REQUIRED_BUILTIN_EXTENSION_IDS,
    type ExtensionInstallService,
} from "../install/index.js";

export class ExtensionControlService implements ExtensionControlPort {
    readonly #host: Pick<
        ExtensionHost,
        "disable" | "enable" | "list" | "reload" | "resolveDisableTargets"
    >;
    readonly #installer: ExtensionInstallService;

    constructor(options: {
        host: Pick<
            ExtensionHost,
            "disable" | "enable" | "list" | "reload" | "resolveDisableTargets"
        >;
        installer: ExtensionInstallService;
    }) {
        this.#host = options.host;
        this.#installer = options.installer;
    }

    async disable(id: string, options?: { cascade?: boolean }): Promise<void> {
        if (REQUIRED_BUILTIN_EXTENSION_IDS.has(id))
            throw requiredBuiltinDisableError(id);
        if (options?.cascade === true) {
            for (const targetId of this.#host.resolveDisableTargets(id, options)) {
                if (REQUIRED_BUILTIN_EXTENSION_IDS.has(targetId)) {
                    throw requiredBuiltinDisableError(targetId);
                }
            }
        }
        await this.#host.disable(id, options);
    }

    async enable(id: string): Promise<void> {
        await this.#host.enable(id);
    }

    async install(
        sourcePath: string,
        options?: { expectedExtensionId?: string },
    ): Promise<ExtensionRuntimeRecord> {
        return await this.#installer.install(sourcePath, options);
    }

    async installBuiltin(
        id: string,
        sourcePath: string,
    ): Promise<ExtensionRuntimeRecord> {
        return await this.#installer.installBuiltin(id, sourcePath);
    }

    async list(): Promise<ExtensionRuntimeRecord[]> {
        return await this.#host.list();
    }

    async reload(id: string): Promise<void> {
        await this.#host.reload(id);
    }

    async remove(id: string, purge: boolean): Promise<ExtensionRemoveResult> {
        return await this.#installer.remove(id, purge);
    }
}

function requiredBuiltinDisableError(id: string): Error {
    return createRemoteError({
        code: controlErrorCodes.extensionAccessDenied,
        details: { extensionId: id, operation: "disable" },
        message: `Extension ${id} is a required builtin and cannot be disabled.`,
        retryable: false,
    });
}
