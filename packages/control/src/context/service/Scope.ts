import { contextErrorCodes, controlErrorCodes, createRemoteError, isRemoteInstanceAllowed, runtimeErrorCodes, toRemoteErrorBody, type EnvironmentTransport, type InstanceRuntimeTransport, type JsonValue, type ContextEnvironment, type ContextEnvironmentCleanup, type ContextExternalBinding, type ProcessTransport, } from "@portable-devshell/shared";
import type {
    ContextCleanupLedgerPort, ContextEnvironmentPort, ContextRecordPort, PreparedEnvironmentFacts, } from "../Api.js";
import { ContextCleanupService } from "./Cleanup.js";

const DEFAULT_AUTO_REMOTE_TOUCH_TTL_MS = 30_000;
const MAX_AUTO_REMOTE_TOUCH_CACHE_ENTRIES = 1_024;

interface ContextLockWaiter {
    readonly exclusive: boolean;
    readonly grant: () => void;
}

interface ContextLockState {
    activeShared: number;
    exclusiveActive: boolean;
    readonly queue: ContextLockWaiter[];
}

export class ContextEnvironmentService implements ContextEnvironmentPort {
    readonly #registry: ContextRecordPort & ContextCleanupLedgerPort;
    readonly #cleanup: ContextCleanupService;
    readonly #workerEnvironment: (instance: string) => EnvironmentTransport;
    readonly #leaseInstance: (instance: string) => { release(): void };
    readonly #process?: (instance: string) => ProcessTransport;
    readonly #remoteAcl?: (entryInstance: string) => readonly string[];
    readonly #runtime: (instance: string) => InstanceRuntimeTransport;
    readonly #autoRemoteTouchTtlMs: number;
    readonly #now: () => number;
    readonly #contextLocks = new Map<string, ContextLockState>();
    readonly #instanceTransactions = new Map<string, Promise<void>>();
    readonly #autoRemoteTouched = new Map<
        string,
        { at: number; temporaryDirectory: string }
    >();

    constructor(options: {
        autoRemoteTouchTtlMs?: number;
        contextRegistry: ContextRecordPort & ContextCleanupLedgerPort;
        cleanup: ContextCleanupService;
        environment(instance: string): EnvironmentTransport;
        leaseInstance(instance: string): { release(): void };
        now?: () => number;
        process?(instance: string): ProcessTransport;
        remoteAcl?(entryInstance: string): readonly string[];
        runtime(instance: string): InstanceRuntimeTransport;
    }) {
        this.#autoRemoteTouchTtlMs =
            options.autoRemoteTouchTtlMs ?? DEFAULT_AUTO_REMOTE_TOUCH_TTL_MS;
        this.#registry = options.contextRegistry;
        this.#cleanup = options.cleanup;
        this.#workerEnvironment = options.environment;
        this.#leaseInstance = options.leaseInstance;
        this.#now = options.now ?? Date.now;
        this.#process = options.process;
        this.#remoteAcl = options.remoteAcl;
        this.#runtime = options.runtime;
    }

    async recover(ctxId: string, instance: string): Promise<void> {
        const stored = await this.#registry.resolveEnvironment(ctxId, instance);
        if (stored === undefined) return;
        await this.#runtime(instance).acquireReference(ctxId);
        try {
            if (stored.workspace !== undefined) {
                await this.ensurePrepared(ctxId, instance, stored.workspace);
                await this.#workerEnvironment(instance).touchAlerts(stored.workspace);
            }
        } catch (error) {
            try {
                await this.#runtime(instance).releaseReference(ctxId);
            } catch (releaseError) {
                await this.#registry.recordEnvironmentCleanup(ctxId, {
                    instance,
                    kind: "instance_reference",
                });
                throw new AggregateError([error, releaseError],
                    `Context ${ctxId} recovery failed and its Worker reference could not be released.`);
            }
            throw error;
        }
    }

    async prepareLocal(
        ctxId: string,
        instance: string,
        workspace: string,
        options: {
            external?: {
                bindings: readonly ContextExternalBinding[];
                principal: string;
            };
            beforeCommit?: (
                prepared: PreparedEnvironmentFacts,
            ) => Promise<void>;
            signal?: AbortSignal;
        } = {},
    ): Promise<PreparedEnvironmentFacts> {
        const { external, beforeCommit, signal } = options;
        signal?.throwIfAborted();
        return await this.#run(ctxId, async () => {
            await this.#cleanup.reconcile(ctxId);
            const previous = await this.#environment(ctxId, instance);
            const generation = this.#requireGeneration(instance);
            const environment = this.#workerEnvironment(instance);
            let prepared: PreparedEnvironmentFacts | undefined;
            let attached = false;
            let committed = false;
            try {
                prepared = await environment.prepareWorkspace(
                    workspace,
                    previous?.workspace === workspace
                        ? previous.temporaryDirectory
                        : undefined,
                );
                await beforeCommit?.(prepared);
                signal?.throwIfAborted();
                await this.#registry.attachEnvironment(
                    ctxId,
                    {
                        instance,
                        workspace: prepared.workspace,
                        temporaryDirectory: prepared.temporaryDirectory,
                    },
                    external,
                );
                attached = true;
                signal?.throwIfAborted();
                committed = true;
                await this.#cleanup.reconcile(ctxId);
                return prepared;
            } catch (error) {
                if (committed) throw error;
                const failures: unknown[] = [];
                if (attached)
                    await this.#restoreEnvironment(
                        ctxId,
                        instance,
                        previous,
                    ).catch((failure) => failures.push(failure));
                if (prepared !== undefined)
                    await this.#releasePreparedWorkspace(
                        ctxId,
                        instance,
                        prepared.workspace,
                    ).catch((failure) => failures.push(failure));
                await this.#cleanup
                    .reconcile(ctxId)
                    .catch((failure) => failures.push(failure));
                if (failures.length > 0)
                    throw new AggregateError(
                        [error, ...failures],
                        `Local environment preparation failed and rollback was incomplete for ${instance}.`,
                    );
                throw error;
            } finally {
                generation.release();
            }
        });
    }

    async ensurePrepared(
        ctxId: string,
        instance: string,
        workspace?: string,
    ): Promise<ContextEnvironment> {
        return await this.#run(ctxId, async () => {
            const stored = await this.#environment(ctxId, instance);
            if (
                workspace !== undefined &&
                stored?.workspace !== undefined &&
                stored.workspace !== workspace
            )
                throw new Error(
                    `Workspace ${stored.workspace} is attached to ${ctxId}; switch workspace through environ_info first.`,
                );

            const selected = workspace ?? stored?.workspace;
            if (selected === undefined)
                throw createRemoteError({
                    code: contextErrorCodes.workspaceRequired,
                    details: { ctxId, instance },
                    message: `No workspace is attached to ${instance} for the current Context. Obtain its handle with devshell instance list/status, then use environ_remote command='attach' with an absolute workspace.`,
                    retryable: false,
                });

            const generation = this.#requireGeneration(instance);
            try {
                const environment = this.#workerEnvironment(instance);
                if (stored?.temporaryDirectory !== undefined) {
                    try {
                        await environment.touchTemporaryDirectory(
                            stored.temporaryDirectory,
                        );
                        return stored;
                    } catch (error) {
                        if (!isRecoverableTemporaryError(error)) throw error;
                    }
                }

                const prepared = await environment.prepareWorkspace(selected);
                const updated = await this.#registry.updateWorkerState(
                    ctxId,
                    instance,
                    {
                        workspace: prepared.workspace,
                        temporaryDirectory: prepared.temporaryDirectory,
                    },
                );
                return updated.environments.find(
                    (environment) => environment.instance === instance,
                )!;
            } finally {
                generation.release();
            }
        });
    }

    async attachRemote(
        ctxId: string,
        handle: string,
        workspace?: string,
        signal?: AbortSignal,
        entryInstance?: string,
    ): Promise<JsonValue> {
        signal?.throwIfAborted();
        const instance = await this.#registry.resolveRemoteInstanceHandle(
            ctxId,
            handle,
        );
        if (entryInstance !== undefined) {
            this.#assertRemoteAllowed(entryInstance, instance);
        }
        const operation = this.#run(ctxId, async () => {
            await this.#cleanup.reconcile(ctxId);
            const previous = await this.#environment(ctxId, instance);
            const referenceDebt: ContextEnvironmentCleanup | undefined =
                previous === undefined
                    ? { instance, kind: "instance_reference" }
                    : undefined;
            let attached = false;
            let committed = false;
            try {
                if (referenceDebt !== undefined)
                    await this.#registry.recordEnvironmentCleanup(
                        ctxId,
                        referenceDebt,
                    );
                const environment = this.#workerEnvironment(instance);
                const connection = await this.#runtime(instance).acquireReference(
                    ctxId,
                );
                signal?.throwIfAborted();

                if (workspace === undefined) {
                    await this.#registry.attachEnvironment(ctxId, { instance });
                    attached = true;
                    signal?.throwIfAborted();
                    committed = true;
                    return { ...connection, instance };
                }

                if (
                    previous?.workspace === workspace &&
                    previous.temporaryDirectory !== undefined
                ) {
                    try {
                        await environment.touchTemporaryDirectory(
                            previous.temporaryDirectory,
                        );
                        signal?.throwIfAborted();
                        const alerts = await environment.touchAlerts(workspace);
                        return {
                            ...connection,
                            instance,
                            temporaryDirectory: previous.temporaryDirectory,
                            workspace,
                            ...(alerts.advice.length > 0
                                ? {
                                      comment: alerts.advice.map(
                                          ({ text }) => text,
                                      ),
                                  }
                                : {}),
                        };
                    } catch (error) {
                        if (!isRecoverableTemporaryError(error)) throw error;
                    }
                }

                const prepared = await environment.prepareWorkspace(workspace);
                await this.#registry.recordEnvironmentCleanup(ctxId, {
                    instance,
                    kind: "alerts",
                    workspace: prepared.workspace,
                });
                signal?.throwIfAborted();
                const alerts = await environment.readAlerts(prepared.workspace);
                signal?.throwIfAborted();
                await this.#registry.attachEnvironment(ctxId, {
                    instance,
                    workspace: prepared.workspace,
                    temporaryDirectory: prepared.temporaryDirectory,
                });
                attached = true;
                signal?.throwIfAborted();
                committed = true;
                await this.#cleanup.reconcile(ctxId);
                return {
                    ...connection,
                    instance,
                    temporaryDirectory: prepared.temporaryDirectory,
                    workspace: prepared.workspace,
                    comment: alerts.advice.map(({ text }) => text),
                };
            } catch (error) {
                if (committed) throw error;
                const failures: unknown[] = [];
                if (attached)
                    await this.#restoreEnvironment(
                        ctxId,
                        instance,
                        previous,
                    ).catch((failure) => failures.push(failure));
                await this.#cleanup
                    .reconcile(ctxId)
                    .catch((failure) => failures.push(failure));
                if (failures.length > 0)
                    throw new AggregateError(
                        [error, ...failures],
                        `Remote environment attach failed and cleanup was incomplete for ${instance}.`,
                    );
                throw error;
            }
        });
        return await waitAbortable(operation, signal);
    }

    async attachAutoRemote(
        ctxId: string,
        entryInstance: string,
        targetInstance: string,
        signal?: AbortSignal,
        options?: { skipReconcile?: boolean },
    ): Promise<ContextEnvironment> {
        signal?.throwIfAborted();
        this.#assertRemoteAllowed(entryInstance, targetInstance);
        const cacheKey = this.#instanceKey(ctxId, targetInstance);
        const reconcile = async () => {
            if (options?.skipReconcile !== true) {
                await this.#cleanup.reconcile(ctxId);
            }
        };
        const operation = this.#runShared(ctxId, async () => {
            signal?.throwIfAborted();
            await this.#registry.assertInstanceAvailable(ctxId, targetInstance);
            const fastCached = this.#autoRemoteTouched.get(cacheKey);
            if (
                fastCached !== undefined &&
                this.#now() - fastCached.at < this.#autoRemoteTouchTtlMs
            ) {
                const existing = await this.#environment(ctxId, targetInstance);
                if (
                    existing?.workspace !== undefined &&
                    existing.temporaryDirectory !== undefined &&
                    existing.temporaryDirectory === fastCached.temporaryDirectory
                ) {
                    const generation = this.#requireGeneration(targetInstance);
                    generation.release();
                    return existing;
                }
                this.#autoRemoteTouched.delete(cacheKey);
            }
            return await this.#runForInstance(ctxId, targetInstance, async () => {
                signal?.throwIfAborted();
                const previous = await this.#environment(ctxId, targetInstance);
                if (previous?.workspace !== undefined) {
                    const generation = this.#requireGeneration(targetInstance);
                    try {
                        const environment = this.#workerEnvironment(targetInstance);
                        if (previous.temporaryDirectory !== undefined) {
                            const cached = this.#autoRemoteTouched.get(cacheKey);
                            if (
                                cached !== undefined &&
                                cached.temporaryDirectory === previous.temporaryDirectory &&
                                this.#now() - cached.at < this.#autoRemoteTouchTtlMs
                            ) {
                                return previous;
                            }
                            try {
                                await environment.touchTemporaryDirectory(
                                    previous.temporaryDirectory,
                                );
                                this.#recordAutoRemoteTouched(
                                    cacheKey,
                                    previous.temporaryDirectory,
                                );
                                return previous;
                            } catch (error) {
                                this.#autoRemoteTouched.delete(cacheKey);
                                if (!isRecoverableTemporaryError(error)) throw error;
                            }
                        }
                        const prepared = await environment.prepareWorkspace(
                            previous.workspace,
                        );
                        const updated = await this.#registry.updateWorkerState(
                            ctxId,
                            targetInstance,
                            {
                                workspace: prepared.workspace,
                                temporaryDirectory: prepared.temporaryDirectory,
                            },
                        );
                        this.#recordAutoRemoteTouched(
                            cacheKey,
                            prepared.temporaryDirectory,
                        );
                        return updated.environments.find(
                            (item) => item.instance === targetInstance,
                        )!;
                    } finally {
                        generation.release();
                    }
                }

                await reconcile();
                const referenceDebt: ContextEnvironmentCleanup | undefined =
                    previous === undefined
                        ? { instance: targetInstance, kind: "instance_reference" }
                        : undefined;
                let attached = false;
                let committed = false;
                try {
                    if (referenceDebt !== undefined) {
                        await this.#registry.recordEnvironmentCleanup(
                            ctxId,
                            referenceDebt,
                        );
                    }
                    try {
                        await this.#runtime(targetInstance).acquireReference(ctxId);
                    } catch (error) {
                        const body = toRemoteErrorBody(error);
                        if (body?.code !== runtimeErrorCodes.reverseSelfManagedOffline) {
                            throw error;
                        }
                        throw createRemoteError({
                            code: runtimeErrorCodes.reverseSelfManagedOffline,
                            details: body.details,
                            message:
                                "Reverse instance is offline. Inform the user that the remote device is unavailable and ask them to restore it before continuing.",
                            retryable: true,
                        });
                    }
                    signal?.throwIfAborted();
                    if (this.#process === undefined) {
                        throw createRemoteError({
                            code: runtimeErrorCodes.workerHandshakeFailed,
                            details: { instance: targetInstance },
                            message: `Worker process transport is unavailable for ${targetInstance}.`,
                            retryable: true,
                        });
                    }
                    const snapshot = await this.#process(targetInstance).snapshot(signal);
                    const homeDirectory = snapshot.worker?.homeDirectory;
                    if (
                        typeof homeDirectory !== "string" ||
                        homeDirectory.trim().length === 0
                    ) {
                        throw createRemoteError({
                            code: runtimeErrorCodes.workerHandshakeFailed,
                            details: { instance: targetInstance },
                            message: `Worker handshake homeDirectory is unavailable for ${targetInstance}.`,
                            retryable: true,
                        });
                    }
                    const environment = this.#workerEnvironment(targetInstance);
                    const prepared = await environment.prepareWorkspace(homeDirectory);
                    await this.#registry.recordEnvironmentCleanup(ctxId, {
                        instance: targetInstance,
                        kind: "alerts",
                        workspace: prepared.workspace,
                    });
                    signal?.throwIfAborted();
                    await environment.readAlerts(prepared.workspace);
                    signal?.throwIfAborted();
                    const updated = await this.#registry.attachEnvironment(ctxId, {
                        instance: targetInstance,
                        workspace: prepared.workspace,
                        temporaryDirectory: prepared.temporaryDirectory,
                    });
                    attached = true;
                    signal?.throwIfAborted();
                    committed = true;
                    this.#recordAutoRemoteTouched(
                        cacheKey,
                        prepared.temporaryDirectory,
                    );
                    await reconcile();
                    return updated.environments.find(
                        (item) => item.instance === targetInstance,
                    )!;
                } catch (error) {
                    if (committed) throw error;
                    this.#autoRemoteTouched.delete(cacheKey);
                    const failures: unknown[] = [];
                    if (attached) {
                        await this.#restoreEnvironment(
                            ctxId,
                            targetInstance,
                            previous,
                        ).catch((failure) => failures.push(failure));
                    }
                    await reconcile().catch((failure) => failures.push(failure));
                    if (failures.length > 0) {
                        throw new AggregateError(
                            [error, ...failures],
                            `Auto remote environment attach failed and cleanup was incomplete for ${targetInstance}.`,
                        );
                    }
                    throw error;
                }
            });
        });
        return await waitAbortable(operation, signal);
    }

    #assertRemoteAllowed(entryInstance: string, targetInstance: string): void {
        if (
            isRemoteInstanceAllowed(
                entryInstance,
                targetInstance,
                this.#remoteAcl?.(entryInstance),
            )
        ) {
            return;
        }
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            details: { entryInstance, instance: targetInstance },
            message: `Instance ${targetInstance} is not accessible from ${entryInstance}.`,
            retryable: false,
        });
    }

    async maskRemote(
        ctxId: string,
        handle: string,
    ): Promise<{ instance: string; masked: true }> {
        return await this.#run(ctxId, async () => {
            const masked = await this.#registry.maskRemoteInstance(
                ctxId,
                handle,
            );
            this.#clearTouchCache(ctxId, masked.instance);
            await this.#cleanup.reconcile(ctxId);
            return { instance: masked.instance, masked: true };
        });
    }

    async rollbackUndisclosed(
        ctxId: string,
        instance: string,
        workspace?: string,
    ): Promise<void> {
        await this.#run(ctxId, async () => {
            this.#clearTouchCache(ctxId);
            if (workspace === undefined) {
                const pending = await this.#registry.listEnvironmentCleanup(ctxId);
                if (pending.length === 0) {
                    await this.#registry.discard(ctxId);
                    return;
                }
                await this.#registry.disable(ctxId);
                await this.#cleanup.reconcile(ctxId);
                if (
                    (await this.#registry.listEnvironmentCleanup(ctxId)).length ===
                    0
                )
                    await this.#registry.discard(ctxId);
                return;
            }
            await this.#registry.disable(ctxId);
            await this.#registry.recordEnvironmentCleanup(ctxId, {
                instance,
                kind: "alerts",
                workspace,
            });
            await this.#cleanup.reconcile(ctxId);
            if ((await this.#registry.listEnvironmentCleanup(ctxId)).length === 0)
                await this.#registry.discard(ctxId);
        });
    }

    #requireGeneration(instance: string): { release(): void } {
        try {
            return this.#leaseInstance(instance);
        } catch {
            throw createRemoteError({
                code: runtimeErrorCodes.instanceNotReady,
                details: { instance },
                message: `Instance ${instance} is unavailable.`,
                retryable: false,
            });
        }
    }

    async #environment(ctxId: string, instance: string) {
        return await this.#registry.resolveEnvironment(ctxId, instance);
    }

    async #restoreEnvironment(
        ctxId: string,
        instance: string,
        previous?: ContextEnvironment,
    ): Promise<void> {
        if (previous === undefined) {
            await this.#registry.detachEnvironment(ctxId, instance);
            return;
        }
        await this.#registry.attachEnvironment(ctxId, previous);
    }

    async #releasePreparedWorkspace(
        ctxId: string,
        instance: string,
        workspace: string,
    ): Promise<void> {
        await this.#registry.recordEnvironmentCleanup(ctxId, {
            instance,
            kind: "alerts",
            workspace,
        });
    }

    async #run<T>(ctxId: string, operation: () => Promise<T>): Promise<T> {
        await this.#acquireContextLock(ctxId, true);
        try {
            return await operation();
        } finally {
            this.#releaseContextLock(ctxId, true);
        }
    }

    async #runShared<T>(ctxId: string, operation: () => Promise<T>): Promise<T> {
        await this.#acquireContextLock(ctxId, false);
        try {
            return await operation();
        } finally {
            this.#releaseContextLock(ctxId, false);
        }
    }

    #acquireContextLock(ctxId: string, exclusive: boolean): Promise<void> | void {
        let state = this.#contextLocks.get(ctxId);
        if (state === undefined) {
            state = { activeShared: 0, exclusiveActive: false, queue: [] };
            this.#contextLocks.set(ctxId, state);
        }
        if (exclusive) {
            if (!state.exclusiveActive && state.activeShared === 0 && state.queue.length === 0) {
                state.exclusiveActive = true;
                return;
            }
        } else if (!state.exclusiveActive && state.queue.length === 0) {
            state.activeShared += 1;
            return;
        }
        return new Promise<void>((resolve) => {
            state.queue.push({ exclusive, grant: resolve });
        });
    }

    #releaseContextLock(ctxId: string, exclusive: boolean): void {
        const state = this.#contextLocks.get(ctxId);
        if (state === undefined) return;
        if (exclusive) {
            state.exclusiveActive = false;
        } else {
            state.activeShared = Math.max(0, state.activeShared - 1);
        }
        this.#drainContextLock(ctxId, state);
    }

    #drainContextLock(ctxId: string, state: ContextLockState): void {
        if (state.exclusiveActive) return;
        if (state.queue.length === 0) {
            if (state.activeShared === 0) {
                this.#contextLocks.delete(ctxId);
            }
            return;
        }
        const head = state.queue[0]!;
        if (head.exclusive) {
            if (state.activeShared === 0) {
                state.queue.shift();
                state.exclusiveActive = true;
                head.grant();
            }
            return;
        }
        while (state.queue.length > 0 && !state.queue[0]!.exclusive) {
            const waiter = state.queue.shift()!;
            state.activeShared += 1;
            waiter.grant();
        }
    }

    #instanceKey(ctxId: string, instance: string): string {
        return `${ctxId}\0${instance}`;
    }

    #runForInstance<T>(
        ctxId: string,
        instance: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        const key = this.#instanceKey(ctxId, instance);
        const previous = this.#instanceTransactions.get(key) ?? Promise.resolve();
        const run = previous.then(operation, operation);
        const completion = run.then(
            () => undefined,
            () => undefined,
        );
        this.#instanceTransactions.set(key, completion);
        void completion.then(() => {
            if (this.#instanceTransactions.get(key) === completion) {
                this.#instanceTransactions.delete(key);
            }
        });
        return run;
    }

    #recordAutoRemoteTouched(key: string, temporaryDirectory: string): void {
        const now = this.#now();
        this.#autoRemoteTouched.set(key, { at: now, temporaryDirectory });
        if (this.#autoRemoteTouched.size <= MAX_AUTO_REMOTE_TOUCH_CACHE_ENTRIES) {
            return;
        }
        for (const [entryKey, entry] of this.#autoRemoteTouched) {
            if (now - entry.at >= this.#autoRemoteTouchTtlMs) {
                this.#autoRemoteTouched.delete(entryKey);
            }
        }
        while (this.#autoRemoteTouched.size > MAX_AUTO_REMOTE_TOUCH_CACHE_ENTRIES) {
            const oldestKey = this.#autoRemoteTouched.keys().next().value;
            if (oldestKey === undefined) break;
            this.#autoRemoteTouched.delete(oldestKey);
        }
    }

    #clearTouchCache(ctxId: string, instance?: string): void {
        if (instance !== undefined) {
            this.#autoRemoteTouched.delete(this.#instanceKey(ctxId, instance));
            return;
        }
        const prefix = `${ctxId}\0`;
        for (const key of this.#autoRemoteTouched.keys()) {
            if (key.startsWith(prefix)) {
                this.#autoRemoteTouched.delete(key);
            }
        }
    }
}

function isRecoverableTemporaryError(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        ((error as { code?: unknown }).code ===
            "workspace.temporaryUnavailable" ||
            (error as { code?: unknown }).code === "workspace.temporaryInvalid")
    );
}

async function waitAbortable<T>(
    operation: Promise<T>,
    signal?: AbortSignal,
): Promise<T> {
    if (signal === undefined) return await operation;
    signal.throwIfAborted();
    let abort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
        abort = () =>
            reject(
                signal.reason instanceof Error
                    ? signal.reason
                    : new Error("Remote environment operation was cancelled."),
            );
        signal.addEventListener("abort", abort, { once: true });
    });
    try {
        return await Promise.race([operation, aborted]);
    } finally {
        if (abort !== undefined) signal.removeEventListener("abort", abort);
    }
}
