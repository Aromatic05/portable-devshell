import { randomUUID } from "node:crypto";
import type {
    ExtensionWorkerProcess, ExtensionWorkerProcessCapability, ExtensionWorkerProcessStartInput,
} from "@portable-devshell/extension/worker";

export interface ExtensionSandboxWorkerProcessBridgeOptions {
    acceptanceError?: () => Error | undefined;
    capability: ExtensionWorkerProcessCapability;
}

/** Sandbox-local handles; the capability owns the physical process lifetime. */
export class ExtensionSandboxWorkerProcessBridge {
    readonly #acceptanceError: () => Error | undefined;
    readonly #capability: ExtensionWorkerProcessCapability;
    #cleanup?: Promise<void>;
    readonly #processes = new Map<string, ExtensionWorkerProcess>();

    get closing(): boolean {
        return this.#cleanup !== undefined;
    }

    constructor(
        optionsOrCapability:
            | ExtensionSandboxWorkerProcessBridgeOptions
            | ExtensionWorkerProcessCapability,
    ) {
        if ("capability" in optionsOrCapability) {
            this.#capability = optionsOrCapability.capability;
            this.#acceptanceError =
                optionsOrCapability.acceptanceError ?? (() => undefined);
        } else {
            this.#capability = optionsOrCapability;
            this.#acceptanceError = () => undefined;
        }
    }

    async start(input: ExtensionWorkerProcessStartInput, signal: AbortSignal): Promise<string> {
        const preError = this.#checkAcceptance();
        if (preError !== undefined) throw preError;
        const process = await this.#capability.start(input, signal);
        const acceptanceError = this.#checkAcceptance();
        if (acceptanceError !== undefined) {
            await process.close();
            throw acceptanceError;
        }
        const id = randomUUID();
        this.#processes.set(id, process);
        return id;
    }
    async read(id: string): Promise<string | undefined> {
        const process = this.#require(id);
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
        return this.#require(id).write(Buffer.from(data, "base64"));
    }
    finish(id: string): Promise<void> {
        return this.#require(id).finish();
    }
    async close(id: string): Promise<void> {
        const process = this.#processes.get(id);
        if (process === undefined) return;
        this.#processes.delete(id);
        await process.close();
    }
    async closeAll(): Promise<void> {
        this.#cleanup ??= this.#closeAllOnce();
        await this.#cleanup;
    }
    async #closeAllOnce(): Promise<void> {
        const processes = [...this.#processes.values()];
        this.#processes.clear();
        const settled = await Promise.allSettled(
            processes.map(async (process) => await process.close()),
        );
        const failures = settled.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
        );
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) {
            throw new AggregateError(
                failures,
                "Extension sandbox Worker processes failed to close.",
            );
        }
    }
    #checkAcceptance(): Error | undefined {
        return (
            this.#acceptanceError() ??
            (this.#cleanup === undefined
                ? undefined
                : new Error(
                      "Extension sandbox stopped accepting Worker processes.",
                  ))
        );
    }
    #require(id: string): ExtensionWorkerProcess {
        const process = this.#processes.get(id);
        if (process === undefined) throw new Error("Worker process handle is unavailable.");
        return process;
    }
}
