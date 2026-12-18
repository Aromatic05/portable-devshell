import type {
    ExtensionWorkerProcess,
    ExtensionWorkerProcessCapability,
    ExtensionWorkerProcessStartInput,
} from "@portable-devshell/extension/worker";

import { SandboxHandlePool } from "./HandlePool.js";

export interface ExtensionSandboxWorkerProcessBridgeOptions {
    acceptanceError?: () => Error | undefined;
    capability: ExtensionWorkerProcessCapability;
}

/** Sandbox-local handles; the capability owns the physical process lifetime. */
export class ExtensionSandboxWorkerProcessBridge {
    readonly #capability: ExtensionWorkerProcessCapability;
    readonly #pool: SandboxHandlePool<ExtensionWorkerProcess>;

    get closing(): boolean {
        return this.#pool.closing;
    }

    constructor(
        optionsOrCapability:
            ExtensionSandboxWorkerProcessBridgeOptions | ExtensionWorkerProcessCapability,
    ) {
        const options =
            "capability" in optionsOrCapability
                ? optionsOrCapability
                : { capability: optionsOrCapability };
        this.#capability = options.capability;
        this.#pool = new SandboxHandlePool({
            acceptanceError: options.acceptanceError,
            closeErrorMessage: "Extension sandbox Worker processes failed to close.",
            closeItem: (process) => process.close(),
            label: "Worker process handle",
            stoppedErrorMessage: "Extension sandbox stopped accepting Worker processes.",
        });
    }

    async start(input: ExtensionWorkerProcessStartInput, signal: AbortSignal): Promise<string> {
        const preError = this.#pool.checkAcceptance();
        if (preError !== undefined) throw preError;
        const process = await this.#capability.start(input, signal);
        const acceptanceError = this.#pool.checkAcceptance();
        if (acceptanceError !== undefined) {
            await process.close();
            throw acceptanceError;
        }
        return this.#pool.add(process);
    }

    async read(id: string): Promise<string | undefined> {
        const process = this.#pool.require(id);
        try {
            const bytes = await process.read();
            if (bytes !== undefined) return Buffer.from(bytes).toString("base64");
            await this.close(id);
            return undefined;
        } catch (error) {
            await this.close(id).catch(() => undefined);
            throw error;
        }
    }

    write(id: string, data: string): Promise<void> {
        return this.#pool.require(id).write(Buffer.from(data, "base64"));
    }

    finish(id: string): Promise<void> {
        return this.#pool.require(id).finish();
    }

    close(id: string): Promise<void> {
        return this.#pool.close(id);
    }

    closeAll(): Promise<void> {
        return this.#pool.closeAll();
    }
}
