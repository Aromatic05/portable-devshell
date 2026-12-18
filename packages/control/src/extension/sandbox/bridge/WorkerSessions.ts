import type {
    ExtensionWorkerCapability,
    ExtensionWorkerSession,
} from "@portable-devshell/extension/worker";

import { SandboxHandlePool } from "./HandlePool.js";
import type {
    ExtensionHostToSandboxMessage,
    ExtensionSandboxWorkerSessionDescriptor,
    SandboxWorkerCallInput,
    SandboxWorkerOpenInput,
} from "./Protocol.js";

export class ExtensionSandboxWorkerSessions {
    readonly #delegate: ExtensionWorkerCapability;
    readonly #execute: ExtensionWorkerCapability;
    readonly #pool: SandboxHandlePool<ExtensionWorkerSession>;
    readonly #send: (message: ExtensionHostToSandboxMessage) => void;

    get closing(): boolean {
        return this.#pool.closing;
    }

    constructor(options: {
        acceptanceError: () => Error | undefined;
        delegate: ExtensionWorkerCapability;
        execute: ExtensionWorkerCapability;
        send: (message: ExtensionHostToSandboxMessage) => void;
    }) {
        this.#delegate = options.delegate;
        this.#execute = options.execute;
        this.#send = options.send;
        this.#pool = new SandboxHandlePool({
            acceptanceError: options.acceptanceError,
            closeErrorMessage: "Extension sandbox Worker sessions failed to close.",
            closeItem: (session) => session.close(),
            label: "Extension sandbox Worker session",
            stoppedErrorMessage: "Extension sandbox stopped accepting Worker sessions.",
        });
    }

    async open(
        kind: "delegate" | "execute",
        input: SandboxWorkerOpenInput,
    ): Promise<ExtensionSandboxWorkerSessionDescriptor> {
        const opened = await (kind === "delegate" ? this.#delegate : this.#execute).openSession(
            input,
        );
        const acceptanceError = this.#pool.checkAcceptance();
        if (acceptanceError !== undefined) {
            await opened.close();
            throw acceptanceError;
        }
        const sessionId = this.#pool.add(opened);
        void opened.closed
            .then(() => {
                this.#pool.delete(sessionId);
                this.#send({ sessionId, type: "workerSessionClosed" });
            })
            .catch(() => undefined);
        return {
            environment: opened.environment,
            instance: opened.instance,
            ...(opened.modelExtensions === undefined
                ? {}
                : { modelExtensions: [...opened.modelExtensions] }),
            ...(opened.remoteAccess === undefined ? {} : { remoteAccess: opened.remoteAccess }),
            sessionId,
            tools: opened.listTools(),
            workspace: opened.workspace,
        };
    }

    async callTool(
        requestId: string,
        input: SandboxWorkerCallInput,
        signal: AbortSignal,
    ): Promise<unknown> {
        return await this.#pool.require(input.sessionId).callTool(input.toolName, input.input, {
            ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
            onProgress: (progress) =>
                this.#send({ id: requestId, type: "capabilityProgress", value: progress }),
            signal,
        });
    }

    close(sessionId: string): Promise<void> {
        return this.#pool.close(sessionId);
    }

    closeAll(): Promise<void> {
        return this.#pool.closeAll();
    }
}
