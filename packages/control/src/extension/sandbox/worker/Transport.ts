import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { MessagePort } from "node:worker_threads";

import type {
    ExtensionConfigChange,
    ExtensionJsonValue,
} from "@portable-devshell/extension";
import type { ExtensionProcessExit } from "@portable-devshell/extension/process";

import {
    assertExtensionSandboxMessage,
    deserializeSandboxError,
    serializeSandboxError,
    type ExtensionHostToSandboxMessage,
    type ExtensionSandboxInterfaceOperation,
    type ExtensionSandboxInvokeOperation,
    type ExtensionSandboxToHostMessage,
    type SandboxCapabilityInput,
    type SandboxCapabilityOp,
    type SandboxCapabilityOutput,
    type SandboxCapabilityRequestOptions,
    type SandboxCapabilityRequester,
} from "../bridge/Protocol.js";

interface PendingCapabilityRequest {
    invocationToken?: string;
    onProgress?: (progress: ExtensionJsonValue) => void;
    reject(error: Error): void;
    resolve(value: unknown): void;
}

interface PendingInterfaceRequest {
    invocationId: string;
    reject(error: Error): void;
    resolve(value: ExtensionJsonValue | undefined): void;
}

export interface SandboxWorkerMessageHandlers {
    onConfigChange(change: ExtensionConfigChange): void;
    onConfigCoreChange(change: ExtensionConfigChange): void;
    onInvoke(
        id: string,
        operation: ExtensionSandboxInvokeOperation,
    ): Promise<void>;
    onProcessClosed(processId: string, exit: ExtensionProcessExit): void;
    onProcessMessage(processId: string, message: ExtensionJsonValue): void;
    onProcessStderr(processId: string, chunk: string): void;
    onProcessStdout(processId: string, chunk: string): void;
    onWorkerSessionClosed(sessionId: string): void;
}

export class SandboxWorkerTransport {
    readonly #capabilityRequests = new Map<string, PendingCapabilityRequest>();
    readonly #interfaceRequests = new Map<string, PendingInterfaceRequest>();
    readonly #invocationControllers = new Map<string, AbortController>();
    readonly #invocationTokens = new AsyncLocalStorage<string>();
    #postToHost?: (message: ExtensionSandboxToHostMessage) => void;

    attach(
        port: MessagePort,
        handlers: SandboxWorkerMessageHandlers,
        onFatal: (error: unknown) => void,
    ): void {
        this.#postToHost = port.postMessage.bind(port);
        port.on("message", (message: ExtensionHostToSandboxMessage) => {
            void this.#acceptHostMessage(message, handlers).catch(
                (error: unknown) => onFatal(error),
            );
        });
        port.start();
    }

    send(message: ExtensionSandboxToHostMessage): void {
        assertExtensionSandboxMessage(
            message,
            "Extension sandbox outbound message",
        );
        if (this.#postToHost === undefined) {
            throw new Error("Extension sandbox private channel is unavailable.");
        }
        this.#postToHost(message);
    }

    sendRuntimeFault(failure: Error): void {
        if (this.#postToHost === undefined) return;
        try {
            this.send({
                error: serializeSandboxError(failure),
                type: "runtimeFault",
            });
        } catch {
            // Worker error/exit remains the bootstrap fallback when the private channel is unavailable.
        }
    }

    readonly requestCapability: SandboxCapabilityRequester = async <
        Op extends SandboxCapabilityOp,
    >(
        operation: Op,
        ...args: undefined extends SandboxCapabilityInput<Op>
            ? [
                  input?: SandboxCapabilityInput<Op>,
                  options?: SandboxCapabilityRequestOptions,
              ]
            : [
                  input: SandboxCapabilityInput<Op>,
                  options?: SandboxCapabilityRequestOptions,
              ]
    ): Promise<SandboxCapabilityOutput<Op>> => {
        const [input, options = {}] = args;
        options.signal?.throwIfAborted();
        const id = randomUUID();
        const value = await new Promise<unknown>((resolve, reject) => {
            const cleanup = () =>
                options.signal?.removeEventListener("abort", abort);
            const abort = () => {
                if (!this.#capabilityRequests.delete(id)) return;
                cleanup();
                const error = abortError(options.signal);
                this.send({
                    error: serializeSandboxError(error),
                    id,
                    type: "capabilityCancel",
                });
                reject(error);
            };
            const invocationToken = this.#invocationTokens.getStore();
            this.#capabilityRequests.set(id, {
                ...(invocationToken === undefined ? {} : { invocationToken }),
                ...(options.onProgress === undefined
                    ? {}
                    : { onProgress: options.onProgress }),
                reject: (error) => {
                    cleanup();
                    reject(error);
                },
                resolve: (result) => {
                    cleanup();
                    resolve(result);
                },
            });
            options.signal?.addEventListener("abort", abort, { once: true });
            try {
                this.send({
                    id,
                    ...(input === undefined ? {} : { input }),
                    ...(invocationToken === undefined ? {} : { invocationToken }),
                    operation,
                    type: "capabilityRequest",
                });
            } catch (error) {
                this.#capabilityRequests.delete(id);
                options.signal?.removeEventListener("abort", abort);
                reject(
                    error instanceof Error ? error : new Error(String(error)),
                );
            }
        });
        return value as SandboxCapabilityOutput<Op>;
    };

    async requestInterface(
        invocationId: string,
        operation: ExtensionSandboxInterfaceOperation,
        input: ExtensionJsonValue | undefined,
        signal: AbortSignal,
    ): Promise<ExtensionJsonValue | undefined> {
        signal.throwIfAborted();
        const id = randomUUID();
        return await new Promise<ExtensionJsonValue | undefined>(
            (resolve, reject) => {
                const cleanup = () =>
                    signal.removeEventListener("abort", abort);
                const abort = () => {
                    if (!this.#interfaceRequests.delete(id)) return;
                    cleanup();
                    reject(abortError(signal));
                };
                this.#interfaceRequests.set(id, {
                    invocationId,
                    reject: (error) => {
                        cleanup();
                        reject(error);
                    },
                    resolve: (value) => {
                        cleanup();
                        resolve(value);
                    },
                });
                signal.addEventListener("abort", abort, { once: true });
                try {
                    this.send({
                        id,
                        ...(input === undefined ? {} : { input }),
                        invocationId,
                        operation,
                        type: "interfaceRequest",
                    });
                } catch (error) {
                    this.#interfaceRequests.delete(id);
                    cleanup();
                    reject(
                        error instanceof Error
                            ? error
                            : new Error(String(error)),
                    );
                }
            },
        );
    }

    async runInvocation(
        id: string,
        task: (signal: AbortSignal) => Promise<unknown>,
    ): Promise<void> {
        const controller = new AbortController();
        this.#invocationControllers.set(id, controller);
        try {
            const value = await task(controller.signal);
            this.send({
                id,
                type: "invokeResult",
                ...(value === undefined ? {} : { value }),
            });
        } catch (error) {
            this.send({
                error: serializeSandboxError(error),
                id,
                type: "invokeError",
            });
        } finally {
            this.#invocationControllers.delete(id);
            this.#rejectInvocationInterfaceRequests(
                id,
                new Error("Extension sandbox invocation ended."),
            );
        }
    }

    async #acceptHostMessage(
        message: ExtensionHostToSandboxMessage,
        handlers: SandboxWorkerMessageHandlers,
    ): Promise<void> {
        switch (message.type) {
            case "healthPing":
                this.send({ id: message.id, type: "healthPong" });
                return;
            case "invoke": {
                const run = () => handlers.onInvoke(message.id, message.operation);
                if (message.invocationToken !== undefined) {
                    await this.#invocationTokens.run(message.invocationToken, run);
                } else {
                    await run();
                }
                return;
            }
            case "invokeCancel":
                this.#invocationControllers
                    .get(message.id)
                    ?.abort(deserializeSandboxError(message.error));
                return;
            case "capabilityResult": {
                const pending = this.#capabilityRequests.get(message.id);
                if (pending === undefined) return;
                this.#capabilityRequests.delete(message.id);
                pending.resolve(message.value);
                return;
            }
            case "capabilityError": {
                const pending = this.#capabilityRequests.get(message.id);
                if (pending === undefined) return;
                this.#capabilityRequests.delete(message.id);
                pending.reject(deserializeSandboxError(message.error));
                return;
            }
            case "capabilityProgress": {
                const pending = this.#capabilityRequests.get(message.id);
                if (pending?.onProgress === undefined) return;
                if (pending.invocationToken !== undefined) {
                    this.#invocationTokens.run(pending.invocationToken, () => {
                        pending.onProgress?.(message.value);
                    });
                } else {
                    pending.onProgress(message.value);
                }
                return;
            }
            case "interfaceResult": {
                const pending = this.#interfaceRequests.get(message.id);
                if (pending === undefined) return;
                this.#interfaceRequests.delete(message.id);
                pending.resolve(message.value);
                return;
            }
            case "interfaceError": {
                const pending = this.#interfaceRequests.get(message.id);
                if (pending === undefined) return;
                this.#interfaceRequests.delete(message.id);
                pending.reject(deserializeSandboxError(message.error));
                return;
            }
            case "configChange":
                handlers.onConfigChange(message.change);
                return;
            case "configCoreChange":
                handlers.onConfigCoreChange(message.change);
                return;
            case "workerSessionClosed":
                handlers.onWorkerSessionClosed(message.sessionId);
                return;
            case "processMessage":
                handlers.onProcessMessage(message.processId, message.message);
                return;
            case "processStderr":
                handlers.onProcessStderr(message.processId, message.chunk);
                return;
            case "processStdout":
                handlers.onProcessStdout(message.processId, message.chunk);
                return;
            case "processClosed":
                handlers.onProcessClosed(message.processId, message.exit);
                return;
        }
    }

    #rejectInvocationInterfaceRequests(
        invocationId: string,
        error: Error,
    ): void {
        for (const [id, pending] of this.#interfaceRequests) {
            if (pending.invocationId !== invocationId) continue;
            this.#interfaceRequests.delete(id);
            pending.reject(error);
        }
    }
}

function abortError(signal: AbortSignal | undefined): Error {
    return signal?.reason instanceof Error
        ? signal.reason
        : new Error("Extension sandbox request was aborted.");
}
