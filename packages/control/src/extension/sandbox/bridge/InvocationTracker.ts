import { randomBytes, randomUUID } from "node:crypto";

import type {
    ExtensionPointSandboxInterfacePort,
    ExtensionPointSandboxInvocationScope,
    ExtensionPointSandboxInvokeOptions,
} from "../../registration/PointRegistry.js";
import {
    serializeSandboxError,
    type ExtensionHostToSandboxMessage,
    type ExtensionSandboxInvokeOperation,
} from "./Protocol.js";

interface PendingInvocation {
    abort?: () => void;
    abortError?: Error;
    acceptLateResult: boolean;
    cleanup?: () => void;
    graceTimer?: NodeJS.Timeout;
    invocationToken: string;
    reject(error: Error): void;
    resolve(value: unknown): void;
}

export interface ResolvedSandboxInvocationToken {
    readonly aborted: boolean;
    readonly scope: ExtensionPointSandboxInvocationScope;
}

interface StoredInvocationToken {
    aborted: boolean;
    readonly scope: ExtensionPointSandboxInvocationScope;
}

export interface SandboxInvocationTrackerOptions {
    invocationAbortGraceMs: number;
    onActivity: () => void;
    onFault: (error: Error) => void;
    send: (message: ExtensionHostToSandboxMessage) => void;
}

export class SandboxInvocationTracker {
    readonly #interfaces = new Map<
        string,
        ExtensionPointSandboxInterfacePort
    >();
    readonly #invocationAbortGraceMs: number;
    readonly #onActivity: () => void;
    readonly #onFault: (error: Error) => void;
    readonly #pending = new Map<string, PendingInvocation>();
    readonly #send: (message: ExtensionHostToSandboxMessage) => void;
    readonly #tokens = new Map<string, StoredInvocationToken>();

    get size(): number {
        return this.#pending.size;
    }

    constructor(options: SandboxInvocationTrackerOptions) {
        this.#invocationAbortGraceMs = options.invocationAbortGraceMs;
        this.#onActivity = options.onActivity;
        this.#onFault = options.onFault;
        this.#send = options.send;
    }

    invoke(
        operation: ExtensionSandboxInvokeOperation,
        options: ExtensionPointSandboxInvokeOptions = {},
    ): Promise<unknown> {
        const signal = options.signal;
        signal?.throwIfAborted();
        const id = randomUUID();
        const invocationToken = `invtok_${randomBytes(24).toString("base64url")}`;
        const scope = freezeScope(options.scope);
        return new Promise<unknown>((resolve, reject) => {
            const pending: PendingInvocation = {
                acceptLateResult: options.acceptLateResult === true,
                invocationToken,
                reject,
                resolve,
            };
            const abort = () => {
                if (!this.#pending.has(id)) return;
                // Mark token aborted immediately so cancelled invocations cannot
                // exercise privileged callbacks during the cooperative abort grace window,
                // while keeping the token entry alive until the invocation settles so
                // in-flight transport/session cancellations complete cleanly.
                const storedToken = this.#tokens.get(invocationToken);
                if (storedToken !== undefined) {
                    storedToken.aborted = true;
                }
                pending.abortError = abortError(signal);
                this.#send({
                    error: serializeSandboxError(pending.abortError),
                    id,
                    type: "invokeCancel",
                });
                pending.graceTimer = setTimeout(() => {
                    if (!this.#pending.has(id)) return;
                    this.#onFault(
                        new Error(
                            `Extension sandbox invocation ${id} did not stop after cancellation.`,
                        ),
                    );
                }, this.#invocationAbortGraceMs);
            };
            if (signal !== undefined) {
                pending.abort = abort;
                pending.cleanup = () =>
                    signal.removeEventListener("abort", abort);
                signal.addEventListener("abort", abort, { once: true });
            }
            this.#pending.set(id, pending);
            this.#tokens.set(invocationToken, { aborted: false, scope });
            this.#onActivity();
            if (options.interfacePort !== undefined) {
                this.#interfaces.set(id, options.interfacePort);
            }
            try {
                this.#send({ id, invocationToken, operation, type: "invoke" });
            } catch (error) {
                this.#takePending(id);
                reject(
                    error instanceof Error ? error : new Error(String(error)),
                );
            }
        });
    }

    resolve(id: string, value: unknown): void {
        const pending = this.#takePending(id);
        if (pending === undefined) return;
        if (pending.abortError !== undefined && !pending.acceptLateResult) {
            pending.reject(pending.abortError);
        } else {
            pending.resolve(value);
        }
    }

    reject(id: string, error: Error): void {
        const pending = this.#takePending(id);
        if (pending === undefined) return;
        if (pending.abortError !== undefined) {
            pending.reject(pending.abortError);
        } else {
            pending.reject(error);
        }
    }

    interfacePort(
        invocationId: string,
    ): ExtensionPointSandboxInterfacePort | undefined {
        return this.#interfaces.get(invocationId);
    }

    resolveToken(
        token: string,
    ): ResolvedSandboxInvocationToken | undefined {
        const stored = this.#tokens.get(token);
        if (stored === undefined) return undefined;
        return {
            aborted: stored.aborted,
            scope: stored.scope,
        };
    }

    failAll(error: Error): void {
        for (const [id, pending] of this.#pending) {
            this.#pending.delete(id);
            this.#tokens.delete(pending.invocationToken);
            if (pending.graceTimer !== undefined) {
                clearTimeout(pending.graceTimer);
            }
            pending.cleanup?.();
            pending.reject(error);
        }
        this.#interfaces.clear();
        this.#tokens.clear();
    }

    #takePending(id: string): PendingInvocation | undefined {
        const pending = this.#pending.get(id);
        if (pending === undefined) return undefined;
        this.#pending.delete(id);
        this.#tokens.delete(pending.invocationToken);
        this.#interfaces.delete(id);
        if (pending.graceTimer !== undefined) clearTimeout(pending.graceTimer);
        pending.cleanup?.();
        return pending;
    }
}

function freezeScope(
    scope: ExtensionPointSandboxInvocationScope | undefined,
): ExtensionPointSandboxInvocationScope {
    if (scope === undefined) {
        return Object.freeze({ localOwner: false });
    }
    return Object.freeze({
        ...(scope.allowedExtensions === undefined
            ? {}
            : { allowedExtensions: Object.freeze([...scope.allowedExtensions]) }),
        ...(scope.ctxId === undefined ? {} : { ctxId: scope.ctxId }),
        ...(scope.entryInstance === undefined
            ? {}
            : { entryInstance: scope.entryInstance }),
        ...(scope.instance === undefined ? {} : { instance: scope.instance }),
        localOwner: scope.localOwner === true,
        ...(scope.requestId === undefined ? {} : { requestId: scope.requestId }),
        ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
    });
}

function abortError(signal: AbortSignal | undefined): Error {
    return signal?.reason instanceof Error
        ? signal.reason
        : new Error("Extension sandbox invocation was aborted.");
}
