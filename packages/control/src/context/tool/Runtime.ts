import type { ToolCallRegistration } from "@portable-devshell/shared";
import {
    contextErrorCodes, controlErrorCodes, createRemoteError, resolveWorkspaceEnvPeers, runtimeErrorCodes, toRemoteErrorBody, type EnvironmentTransport, type JsonValue, type ProcessTransport, type ContextRecord, type ToolCallContext, type ToolCallExternalBinding, type WorkspaceEnvRecord, } from "@portable-devshell/shared";
import type { ContextApi } from "../Api.js";
import {
    contextToolDefinitions,
    environmentInfoToolName,
    remoteEnvironmentToolName,
} from "./Definition.js";
import {
    readEnvironmentInfoInput,
    readRemoteEnvironmentInput,
} from "./Input.js";

type CurrentMemory = {
    name: string;
    directory: string;
    mailbox: string;
};

export interface ContextWorkspaceEnvLoader {
    isRemoteAllowed(entryInstance: string, targetInstance: string): boolean;
    resolve(
        instance: string,
        workspace: string,
    ): Promise<WorkspaceEnvRecord | undefined>;
}

export function installContextTools(
    contexts: ContextApi,
    hooks: ToolCallRegistration,
    options: {
        environment(instance: string): EnvironmentTransport;
        leaseInstance(instance: string): { release(): void };
        memory?(ctxId: string, instance: string, workspace: string, signal?: AbortSignal): Promise<CurrentMemory | undefined>;
        modelCommands?(instance: string): readonly string[];
        process(instance: string): ProcessTransport;
        workspaceEnv?: ContextWorkspaceEnvLoader;
    },
): () => void {
    const runtime = new ContextToolRuntime(contexts, options);
    const unregisterDefinitions = contextToolDefinitions().map((definition) =>
        hooks.registerToolName(definition.name, () => definition),
    );
    const unregisterInfo = hooks.registerExecute(
        environmentInfoToolName,
        async (_callId, input, value, signal) =>
            await runtime.environmentInfo(input, value.context, signal),
    );
    const unregisterRemote = hooks.registerExecute(
        remoteEnvironmentToolName,
        async (_callId, input, value, signal) =>
            await runtime.remoteEnvironment(input, value.context, signal),
    );
    return () => {
        unregisterRemote();
        unregisterInfo();
        for (const unregister of unregisterDefinitions.reverse()) unregister();
    };
}

class ContextToolRuntime {
    readonly #contexts: ContextApi;
    readonly #environment: (instance: string) => EnvironmentTransport;
    readonly #leaseInstance: (instance: string) => { release(): void };
    readonly #memory?: (ctxId: string, instance: string, workspace: string, signal?: AbortSignal) => Promise<CurrentMemory | undefined>;
    readonly #modelCommands: (instance: string) => readonly string[];
    readonly #process: (instance: string) => ProcessTransport;
    readonly #workspaceEnv?: ContextWorkspaceEnvLoader;

    constructor(
        contexts: ContextApi,
        options: {
            environment(instance: string): EnvironmentTransport;
            leaseInstance(instance: string): { release(): void };
            memory?(ctxId: string, instance: string, workspace: string, signal?: AbortSignal): Promise<CurrentMemory | undefined>;
            modelCommands?(instance: string): readonly string[];
            process(instance: string): ProcessTransport;
            workspaceEnv?: ContextWorkspaceEnvLoader;
        },
    ) {
        this.#contexts = contexts;
        this.#environment = options.environment;
        this.#leaseInstance = options.leaseInstance;
        this.#memory = options.memory;
        this.#modelCommands = options.modelCommands ?? (() => []);
        this.#process = options.process;
        this.#workspaceEnv = options.workspaceEnv;
    }

    async environmentInfo(
        input: JsonValue,
        context: ToolCallContext & { instance: string },
        signal?: AbortSignal,
    ): Promise<JsonValue> {
        const allowContextId = context.contextMode === undefined || context.contextMode === "explicit";
        const { ctxId: requestedContextId, workspace } = readEnvironmentInfoInput(input, allowContextId);
        const ctxId = requestedContextId ?? context.ctxId;
        const resolution = await this.#resolveContext(
            { ...(ctxId === undefined ? {} : { ctxId }), workspace },
            context,
            false,
        );
        let record = resolution.record;

        let committed = false;
        let alertCleanupWorkspace: string | undefined;
        try {
            if (!resolution.created)
                record = await this.#touchContext(record, context);
            await this.#contexts.cleanup.reconcile(record.ctxId);

            const generation = this.#requireGeneration(context.instance);
            try {
                const process = await this.#process(context.instance).snapshot();
                const worker = process.worker;
                if (worker === undefined)
                    throw createRemoteError({
                        code: runtimeErrorCodes.workerHandshakeFailed,
                        details: { instance: context.instance },
                        message: `Worker handshake is unavailable for ${context.instance}. Inform the user that the instance is unavailable and needs to be restored before continuing.`,
                        retryable: true,
                    });

                let alerts: Array<{ code: string; text: string }> = [];
                let workspaceEnvComments: string[] = [];
                const environment = this.#environment(context.instance);
                const prepared = await this.#contexts.environment.prepareLocal(
                    record.ctxId,
                    context.instance,
                    workspace,
                    {
                        ...(resolution.bindings.length === 0
                            ? {}
                            : {
                                  external: {
                                      bindings: resolution.bindings,
                                      principal: this.#principal(context),
                                  },
                              }),
                        beforeCommit: async (facts) => {
                            alertCleanupWorkspace = facts.workspace;
                            alerts = (await environment.readAlerts(facts.workspace))
                                .advice;
                        },
                        loadWorkspaceEnv: async (facts, attach) => {
                            committed = true;
                            const result = await this.#loadWorkspaceEnv(
                                record.ctxId,
                                context.instance,
                                facts.workspace,
                                attach,
                            );
                            workspaceEnvComments = result.comments;
                            return result.loaded;
                        },
                        signal,
                    },
                );
                committed = true;
                const memoryLookup = await readOptionalMemory(
                    this.#memory,
                    record.ctxId,
                    context.instance,
                    prepared.workspace,
                    signal,
                );
                const memoryUnavailable = memoryLookup === "unavailable";
                const memory = memoryUnavailable ? undefined : memoryLookup;
                return {
                    ...this.#expose(record, context),
                    comment: [
                        ...(memoryUnavailable
                            ? ["Memory: unavailable"]
                            : memory !== undefined
                                ? [`Memory: ${memory.directory}`]
                                : this.#modelCommands(context.instance).includes("memory")
                                    ? ["Memory 未初始化。尽快使用 devshell memory init <name> 或 devshell memory inherit <name>。若直接开始工作，将自动分配 Memory。复杂任务请主动使用 devshell memory init <name> 创建记忆。"]
                                    : []),
                        ...workspaceEnvComments,
                        ...alerts.map((advice) => advice.text),
                    ],
                };
            } finally {
                generation.release();
            }
        } catch (error) {
            const failures: unknown[] = [];
            if (resolution.created) {
                await this.#contexts.environment
                    .rollbackUndisclosed(
                        record.ctxId,
                        context.instance,
                        committed ? alertCleanupWorkspace : undefined,
                    )
                    .catch((cleanupError) => failures.push(cleanupError));
            } else if (committed) {
                throw error;
            }
            if (failures.length > 0)
                throw new AggregateError(
                    [error, ...failures],
                    `Environment preparation failed and cleanup was incomplete for ${record.ctxId}.`,
                );
            throw error;
        }
    }

    async remoteEnvironment(
        input: JsonValue,
        context: ToolCallContext & { instance: string },
        signal?: AbortSignal,
    ): Promise<JsonValue> {
        const allowContextId = context.contextMode === undefined || context.contextMode === "explicit";
        const parsed = readRemoteEnvironmentInput(input, allowContextId);
        if (parsed.command === "help") {
            assertRemoteArguments(parsed, { handle: false, workspace: false });
            return {
                command: "help",
                details: { commands: remoteEnvironmentCommandCatalog() },
                message: "Current environ_remote command catalog.",
            };
        }
        if (parsed.command === "attach")
            assertRemoteArguments(parsed, { handle: true, workspace: "optional" });
        else if (parsed.command === "mask")
            assertRemoteArguments(parsed, { handle: true, workspace: false });
        else
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: `Unknown environ_remote command ${JSON.stringify(parsed.command)}. Use command='help' for the current command catalog.`,
                retryable: false,
            });
        const boundContextId = parsed.ctxId ?? context.ctxId;
        const byHandle = boundContextId === undefined && context.contextMode === "explicit"
            ? await this.#contexts.registry.lookupContextByRemoteHandle(
                parsed.handle!, { principal: this.#principal(context) }, context.instance,
            )
            : undefined;
        if (boundContextId === undefined && context.contextMode === "explicit" && byHandle === undefined)
            throw createRemoteError({
                code: contextErrorCodes.invalid,
                message: "Remote instance handle is invalid for this Context. Obtain a current handle with devshell instance list or status.",
                retryable: false,
            });
        let resolution = await this.#resolveContext(
            (boundContextId ?? byHandle?.ctxId) === undefined
                ? {}
                : { ctxId: boundContextId ?? byHandle?.ctxId },
            context,
            false,
        );
        let record = resolution.record;
        if (!resolution.created) {
            record = await this.#touchContext(record, context);
            resolution = { ...resolution, record };
        }
        const base = this.#expose(record, context);
        switch (parsed.command) {
            case "attach": {
                let details: JsonValue;
                try {
                    details = await this.#contexts.environment.attachRemote(
                        record.ctxId,
                        parsed.handle!,
                        parsed.workspace,
                        signal,
                        context.instance,
                    );
                } catch (error) {
                    const body = toRemoteErrorBody(error);
                    if (body?.code !== runtimeErrorCodes.reverseSelfManagedOffline) throw error;
                    throw createRemoteError({
                        code: runtimeErrorCodes.reverseSelfManagedOffline,
                        details: body.details,
                        message: "Reverse instance is offline. Inform the user that the remote device is unavailable and ask them to restore it before continuing.",
                        retryable: true,
                    });
                }
                return {
                    ...base,
                    command: "attach",
                    details: isJsonRecord(details)
                        ? details
                        : { result: details },
                    message:
                        "Remote environment attached to the current Context.",
                };
            }
            case "mask": {
                return {
                    ...base,
                    command: "mask",
                    details: await this.#contexts.environment.maskRemote(
                        record.ctxId,
                        parsed.handle!,
                    ),
                    message:
                        "Remote instance is permanently masked for the lifetime of the current Context.",
                };
            }
            default:
                throw createRemoteError({
                    code: controlErrorCodes.invalidTarget,
                    message: `Unknown environ_remote command ${JSON.stringify(parsed.command)}. Use command='help' for the current command catalog.`,
                    retryable: false,
                });
        }
    }

    async #resolveContext(
        input: { ctxId?: string; workspace?: string },
        context: ToolCallContext & { instance: string },
        touch = true,
    ): Promise<{
        bindings: readonly ToolCallExternalBinding[];
        created: boolean;
        record: ContextRecord;
    }> {
        const principal = this.#principal(context);
        const automatic = context.contextMode !== undefined && context.contextMode !== "explicit";
        if (input.ctxId !== undefined) {
            if (automatic)
                throw createRemoteError({
                    code: contextErrorCodes.invalid,
                    message:
                        "ctxId is internal when Context authority is externally bound.",
                    retryable: false,
                });
            const record = await this.#contexts.registry.lookup(input.ctxId, {
                principal,
            });
            if (record.status === "disabled")
                await this.#contexts.registry.validate(record.ctxId, {
                    principal,
                });
            return {
                bindings: [],
                created: false,
                record: touch
                    ? await this.#touchContext(record, context)
                    : record,
            };
        }

        const bindings = context.externalBindings ?? [];
        if (automatic && bindings.length === 0)
            throw createRemoteError({
                code: contextErrorCodes.invalid,
                message: "Client session binding is required on this MCP endpoint.",
                retryable: false,
            });
        let bound: ContextRecord | undefined;
        for (const binding of bindings) {
            const candidate = await this.#contexts.registry.lookupExternal(
                binding,
                { principal },
            );
            if (candidate === undefined) continue;
            if (bound !== undefined && bound.ctxId !== candidate.ctxId)
                throw conflictingExternalBindings();
            bound = candidate;
        }
        if (bound !== undefined && bound.status !== "disabled") {
            return {
                bindings,
                created: false,
                record: touch
                    ? await this.#touchContext(bound, context)
                    : bound,
            };
        }
        if (input.workspace === undefined) {
            if (bound?.status === "disabled")
                await this.#contexts.registry.validate(bound.ctxId, { principal });
            throw unboundContext(!automatic);
        }
        // Bootstrap may establish a new Context for the same external Session.
        // The binding moves only when the new environment is committed.
        return {
            bindings,
            created: true,
            record: await this.#contexts.registry.create({
                environments: [{ instance: context.instance }],
                principal,
            }),
        };
    }

    async #touchContext(
        record: ContextRecord,
        context: ToolCallContext & { instance: string },
    ): Promise<ContextRecord> {
        return await this.#contexts.resolve({
            ctxId: record.ctxId,
            principal: this.#principal(context),
            touch: true,
        });
    }

    #expose(
        record: ContextRecord,
        context: ToolCallContext,
    ): Record<string, JsonValue> {
        return context.contextMode === undefined || context.contextMode === "explicit"
            ? { ctxId: record.ctxId }
            : {};
    }

    #principal(context: ToolCallContext): string {
        return context.principal ?? "local";
    }

    async #loadWorkspaceEnv(
        ctxId: string,
        entryInstance: string,
        workspace: string,
        attach: (handle: string, workspace: string) => Promise<boolean>,
    ): Promise<{ comments: string[]; loaded: boolean }> {
        if (this.#workspaceEnv === undefined) return { comments: [], loaded: false };
        let envRecord: WorkspaceEnvRecord | undefined;
        try {
            envRecord = await this.#workspaceEnv.resolve(entryInstance, workspace);
        } catch {
            return { comments: ["Workspace env unavailable: declaration could not be read."], loaded: false };
        }
        if (envRecord === undefined) return { comments: [], loaded: true };
        // `resolve()` may canonicalize symlinked local workspace paths (e.g. macOS `/var` -> `/private/var`),
        // so project peers using the canonical workspace stored on the matched record entry.
        const matchedEntryWorkspace =
            envRecord.instance === entryInstance
                ? envRecord.workspace
                : envRecord.environments.find((entry) => entry.instance === entryInstance)?.workspace;
        const peers = resolveWorkspaceEnvPeers(
            envRecord,
            entryInstance,
            matchedEntryWorkspace ?? workspace,
        );

        const comments: string[] = [];
        for (const peer of peers) {
            if (!this.#workspaceEnv.isRemoteAllowed(entryInstance, peer.instance)) {
                continue;
            }
            const reference = await this.#contexts.registry.referenceInstance(
                ctxId,
                peer.instance,
            );
            if (reference === undefined || reference.handle === undefined) {
                continue;
            }
            const descSuffix =
                peer.description === undefined ? "" : ` - ${peer.description}`;
            try {
                if (!await attach(reference.handle, peer.workspace)) continue;
                comments.push(
                    `Workspace env available: ${peer.instance} (${peer.workspace}${descSuffix}, handle=${reference.handle})`,
                );
            } catch (error) {
                const rootError =
                    error instanceof AggregateError && error.errors.length > 0
                        ? error.errors[0]
                        : error;
                const body = toRemoteErrorBody(rootError);
                const reason =
                    body?.code === runtimeErrorCodes.reverseSelfManagedOffline
                        ? "offline"
                        : body?.message ??
                          (rootError instanceof Error
                              ? rootError.message
                              : String(rootError));
                comments.push(
                    `Workspace env unavailable: ${peer.instance} (${peer.workspace}${descSuffix}; ${reason})`,
                );
            }
        }
        return { comments, loaded: true };
    }

    #requireGeneration(instance: string): { release(): void } {
        try {
            return this.#leaseInstance(instance);
        } catch {
            throw createRemoteError({
                code: runtimeErrorCodes.instanceNotReady,
                details: { instance },
                message: `Instance ${instance} is unavailable. Inform the user that the instance must be restored before continuing.`,
                retryable: false,
            });
        }
    }
}

/**
 * Memory status is supplementary metadata, not a precondition for the
 * Context/Worker environment already committed by environ_info.
 */
async function readOptionalMemory(
    lookup: ((ctxId: string, instance: string, workspace: string, signal?: AbortSignal) =>
        Promise<CurrentMemory | undefined>) | undefined,
    ctxId: string,
    instance: string,
    workspace: string,
    parentSignal?: AbortSignal,
): Promise<CurrentMemory | "unavailable" | undefined> {
    if (lookup === undefined) return undefined;
    const deadline = AbortSignal.timeout(3_000);
    const signal = parentSignal === undefined
        ? deadline : AbortSignal.any([parentSignal, deadline]);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(
            signal.reason instanceof Error
                ? signal.reason
                : new Error("Context Memory lookup was cancelled."),
        );
        signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
        signal.throwIfAborted();
        return await Promise.race([
            lookup(ctxId, instance, workspace, signal),
            aborted,
        ]);
    } catch (error) {
        // Caller cancellation is authoritative and must not be suppressed.
        if (parentSignal?.aborted) throw error;
        // Do not record the exception text or the returned Memory metadata;
        // either may contain private directory paths or extension secrets.
        console.warn("Optional Context Memory status unavailable", {
            extensionId: "comment",
            instance,
            reason: deadline.aborted ? "timeout" : "lookupFailed",
        });
        return "unavailable";
    } finally {
        if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    }
}

function conflictingExternalBindings() {
    return createRemoteError({
        code: contextErrorCodes.invalid,
        message:
            "Stable external identities on this request resolve to different Contexts.",
        retryable: false,
    });
}

function unboundContext(requireExplicitContextId: boolean) {
    return createRemoteError({
        code: contextErrorCodes.invalid,
        message: requireExplicitContextId
            ? "No Context is bound to this request. Call environ_info with workspace or provide ctxId."
            : "No Context is bound to this request. Call environ_info with workspace.",
        retryable: false,
    });
}

function remoteEnvironmentCommandCatalog(): JsonValue[] {
    return [
        {
            command: "help",
            summary:
                "Return the authoritative current environ_remote command catalog.",
            usage: "help",
        },
        {
            command: "attach",
            summary:
                "Attach a remote managed instance to the current Context. Pass an absolute workspace path before invoking Worker tools on that remote instance.",
            usage: "attach handle <absolute-workspace>",
        },
        {
            command: "mask",
            summary:
                "Permanently hide a remote instance from this Context and revoke any existing attachment.",
            usage: "mask handle",
        },
    ];
}

function assertRemoteArguments(
    input: { handle?: string; workspace?: string },
    expected: { handle: boolean; workspace: boolean | "optional" },
): void {
    if (expected.handle && input.handle === undefined)
        throw invalidRemoteArguments(
            "This environ_remote command requires handle.",
        );
    if (!expected.handle && input.handle !== undefined)
        throw invalidRemoteArguments(
            "handle is not valid for this environ_remote command.",
        );
    if (expected.workspace === false && input.workspace !== undefined)
        throw invalidRemoteArguments(
            "workspace is not valid for this environ_remote command.",
        );
}

function invalidRemoteArguments(message: string) {
    return createRemoteError({
        code: controlErrorCodes.invalidTarget,
        message: `${message} Use command='help' for the current command catalog.`,
        retryable: false,
    });
}

function isJsonRecord(value: JsonValue): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
