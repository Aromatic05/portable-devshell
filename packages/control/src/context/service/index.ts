import type { ContextLifecycleCleanupPort, ContextRecordSourcePort, } from "../Api.js";
import { contextErrorCodes, controlErrorCodes, createRemoteError, isRemoteInstanceAllowed, type ContextAutoSessionInput, type ContextAutoSessionResult, type ContextResolveInput, type ContextRecord, type EnvironmentTransport, type ProcessTransport } from "@portable-devshell/shared";
import type { ContextEnvironmentPort } from "../Api.js";

export class ContextService {
    readonly registry: ContextRecordSourcePort;
    readonly environment: ContextEnvironmentPort;
    readonly cleanup: ContextLifecycleCleanupPort;
    readonly #environment: (instance: string) => EnvironmentTransport;
    readonly #leaseInstance: (instance: string) => { release(): void };
    readonly #process: (instance: string) => ProcessTransport;
    readonly #remoteAcl?: (entryInstance: string) => readonly string[];

    constructor(options: {
        registry: ContextRecordSourcePort;
        environment: ContextEnvironmentPort;
        cleanup: ContextLifecycleCleanupPort;
        environmentTransport(instance: string): EnvironmentTransport;
        leaseInstance(instance: string): { release(): void };
        process(instance: string): ProcessTransport;
        remoteAcl?(entryInstance: string): readonly string[];
    }) {
        this.registry = options.registry;
        this.environment = options.environment;
        this.cleanup = options.cleanup;
        this.#environment = options.environmentTransport;
        this.#leaseInstance = options.leaseInstance;
        this.#process = options.process;
        this.#remoteAcl = options.remoteAcl;
    }

    async initialize(): Promise<void> {
        await this.registry.initialize();
    }

    async reconcile(): Promise<void> {
        await this.cleanup.reconcile();
    }

    async reconcileInstance(instance: string): Promise<void> {
        await this.cleanup.reconcileInstance(instance);
    }

    async resolve(input: ContextResolveInput): Promise<ContextRecord> {
        const principal = input.principal;
        let ctxId = input.ctxId;
        if (ctxId === undefined) {
            for (const binding of input.externalBindings ?? []) {
                const record = await this.registry.lookupExternal(binding, {
                    principal,
                });
                if (record === undefined) continue;
                if (ctxId !== undefined && ctxId !== record.ctxId)
                    throw createRemoteError({
                        code: contextErrorCodes.invalid,
                        message: "External Context bindings disagree on ctxId.",
                        retryable: false,
                    });
                ctxId = record.ctxId;
            }
        }
        if (ctxId === undefined)
            throw createRemoteError({
                code: contextErrorCodes.invalid,
                message:
                    "No Context is bound to this request. Call environ_info with workspace.",
                retryable: false,
            });

        let shouldReconcile = false;
        let pendingAutoAttach:
            | { entryInstance: string; targetInstance: string }
            | undefined;
        let resolvedRecord = await this.cleanup.withContext(ctxId, async () => {
            if (
                input.entryInstance !== undefined &&
                input.instance !== undefined &&
                !isRemoteInstanceAllowed(
                    input.entryInstance,
                    input.instance,
                    this.#remoteAcl?.(input.entryInstance),
                )
            ) {
                throw createRemoteError({
                    code: controlErrorCodes.invalidTarget,
                    details: {
                        entryInstance: input.entryInstance,
                        instance: input.instance,
                    },
                    message: `Instance ${input.instance} is not accessible from ${input.entryInstance}.`,
                    retryable: false,
                });
            }
            const previous = await this.registry.lookup(ctxId, { principal });
            if (previous.status === "disabled")
                return await this.registry.validate(ctxId, { principal });
            let mutated = false;
            if (input.instance !== undefined) {
                await this.registry.assertInstanceAvailable(ctxId, input.instance);
                const environment = previous.environments.find(
                    (attachment) => attachment.instance === input.instance,
                );
                if (
                    input.autoAttachRemote === true &&
                    input.entryInstance !== undefined &&
                    input.instance !== input.entryInstance &&
                    environment?.workspace === undefined
                ) {
                    if (this.environment.attachAutoRemote === undefined) {
                        throw createRemoteError({
                            code: controlErrorCodes.invalidTarget,
                            details: { instance: input.instance },
                            message: `Automatic remote attachment is unavailable for ${input.instance}.`,
                            retryable: false,
                        });
                    }
                    if (previous.status === "active") {
                        // Run slow remote attach outside the per-ctxId cleanup lock so
                        // parallel tool calls to distinct remote hosts attach concurrently.
                        pendingAutoAttach = {
                            entryInstance: input.entryInstance,
                            targetInstance: input.instance,
                        };
                        return previous;
                    }
                    await this.environment.attachAutoRemote(
                        ctxId,
                        input.entryInstance,
                        input.instance,
                        undefined,
                        { skipReconcile: true },
                    );
                    mutated = true;
                    shouldReconcile = true;
                } else if (input.touch !== false && (
                    previous.status === "expired" ||
                    (environment?.workspace !== undefined && environment.temporaryDirectory === undefined)
                )) {
                    try {
                        await this.environment.recover(ctxId, input.instance);
                        mutated = true;
                    } catch (error) {
                        await this.registry.park(ctxId);
                        throw error;
                    }
                }
            }
            if (input.touch === false) {
                return mutated
                    ? await this.registry.lookup(ctxId, { principal })
                    : previous;
            }
            return await this.registry.renewForPrincipal(ctxId, { principal });
        });
        if (pendingAutoAttach !== undefined) {
            await this.environment.attachAutoRemote!(
                ctxId,
                pendingAutoAttach.entryInstance,
                pendingAutoAttach.targetInstance,
                undefined,
                { skipReconcile: true },
            );
            shouldReconcile = true;
            resolvedRecord = await this.cleanup.withContext(ctxId, async () =>
                input.touch === false
                    ? await this.registry.lookup(ctxId, { principal })
                    : await this.registry.renewForPrincipal(ctxId, { principal }),
            );
        }
        if (shouldReconcile) {
            await this.cleanup.reconcile(ctxId);
        }
        return resolvedRecord;
    }

    async ensureAutoSession(
        input: ContextAutoSessionInput,
        signal?: AbortSignal,
    ): Promise<ContextAutoSessionResult> {
        const principal = input.principal ?? "local";
        const record = await this.registry.create({
            ...(input.autoRemote === false ? {} : { autoRemote: true }),
            environments: [{ instance: input.instance }],
            principal,
        });
        let committed = false;
        let preparedWorkspace: string | undefined;
        try {
            const prepared = await this.environment.prepareLocal(
                record.ctxId,
                input.instance,
                input.workspace,
                {
                    beforeCommit: async (facts) => {
                        preparedWorkspace = facts.workspace;
                    },
                    signal,
                },
            );
            committed = true;
            return {
                ctxId: record.ctxId,
                instance: input.instance,
                workspace: prepared.workspace,
            };
        } catch (error) {
            await this.environment
                .rollbackUndisclosed(
                    record.ctxId,
                    input.instance,
                    committed ? preparedWorkspace : undefined,
                )
                .catch(() => undefined);
            throw error;
        }
    }

    async disable(ctxId: string): Promise<ContextRecord> {
        const record = await this.registry.disable(ctxId);
        await this.cleanup.terminate(record);
        return record;
    }

    async renew(ctxId: string): Promise<ContextRecord> {
        const record = await this.registry.renew(ctxId);
        for (const environment of record.environments) {
            if (environment.workspace === undefined) continue;
            let lease: { release(): void };
            try {
                lease = this.#leaseInstance(environment.instance);
            } catch {
                continue;
            }
            try {
                if (
                    (await this.#process(environment.instance).snapshot()).snapshot
                        .ready === true
                )
                    await this.#environment(environment.instance).touchAlerts(
                        environment.workspace,
                    );
            } finally {
                lease.release();
            }
        }
        return record;
    }

    async detachInstance(instance: string): Promise<ContextRecord[]> {
        return await this.registry.detachInstance(instance);
    }
}
