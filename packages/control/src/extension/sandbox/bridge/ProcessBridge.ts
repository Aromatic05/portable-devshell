import type {
    ExtensionManagedProcess,
    ExtensionProcessCapability,
} from "@portable-devshell/extension/process";

import { SandboxHandlePool } from "./HandlePool.js";
import type {
    ExtensionHostToSandboxMessage,
    ExtensionSandboxProcessDescriptor,
    SandboxProcessSendInput,
    SandboxProcessStartInput,
    SandboxProcessTerminateInput,
} from "./Protocol.js";

interface SandboxManagedProcess {
    process: ExtensionManagedProcess;
    unsubscribes: readonly (() => void)[];
}

export class ExtensionSandboxProcessBridge {
    readonly #capability: ExtensionProcessCapability;
    readonly #pool: SandboxHandlePool<SandboxManagedProcess>;
    readonly #send: (message: ExtensionHostToSandboxMessage) => void;

    constructor(options: {
        acceptanceError: () => Error | undefined;
        capability: ExtensionProcessCapability;
        send: (message: ExtensionHostToSandboxMessage) => void;
    }) {
        this.#capability = options.capability;
        this.#send = options.send;
        this.#pool = new SandboxHandlePool({
            acceptanceError: options.acceptanceError,
            closeErrorMessage: "Extension sandbox managed processes failed to close.",
            label: "Extension sandbox managed process",
            stoppedErrorMessage: "Extension sandbox stopped accepting managed processes.",
        });
    }

    async start(input: SandboxProcessStartInput): Promise<ExtensionSandboxProcessDescriptor> {
        const started = await this.#capability.start(input);
        const acceptanceError = this.#pool.checkAcceptance();
        if (acceptanceError !== undefined) {
            await started.terminate();
            throw acceptanceError;
        }
        const registration: SandboxManagedProcess = { process: started, unsubscribes: [] };
        const processId = this.#pool.add(registration);
        registration.unsubscribes = [
            started.onMessage((message) =>
                this.#send({ message, processId, type: "processMessage" }),
            ),
            started.onStderr((chunk) => this.#send({ chunk, processId, type: "processStderr" })),
            started.onStdout((chunk) => this.#send({ chunk, processId, type: "processStdout" })),
        ];
        void started.closed
            .then((exit) => {
                if (!this.#pool.deleteIfMatch(processId, registration)) return;
                for (const off of registration.unsubscribes) off();
                this.#send({ exit, processId, type: "processClosed" });
            })
            .catch(() => undefined);
        return { processId };
    }

    async send(input: SandboxProcessSendInput): Promise<void> {
        await this.#pool.require(input.processId).process.send(input.message);
    }

    async terminate(input: SandboxProcessTerminateInput): Promise<void> {
        await this.#pool.require(input.processId).process.terminate(input.signal);
    }

    releaseSubscriptions(): void {
        this.#pool.clearWith((registration) => {
            for (const off of registration.unsubscribes) off();
        });
    }
}
