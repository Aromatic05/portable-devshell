import type { ContextAutoSessionInput, ContextAutoSessionResult, ContextBinding, ContextEnvironment, ContextEnvironmentBinding, ContextEnvironmentCleanup, ContextExternalBinding, ContextInstanceReference, ContextMaskedInstance, ContextQuery, ContextRecord, ContextResolveInput, ContextSnapshot, ContextValidationBinding, EnvironmentTransport, InstanceRuntimeTransport, JsonValue, ProcessTransport, } from "@portable-devshell/shared";

export interface ContextEnvironmentRetiredEvent {
    ctxId: string;
    instance: string;
    reason: "disabled" | "expired";
}

export type ContextEnvironmentRetiredCallback = (event: ContextEnvironmentRetiredEvent) => Promise<void>;

export interface ContextCleanupLedgerPort {
    listRetiredEnvironmentInstances(ctxId: string): Promise<string[]>;
    settleEnvironmentRetirement(event: ContextEnvironmentRetiredEvent): Promise<void>;
    listCleanupPending(): Promise<ContextRecord[]>;
    listEnvironmentCleanup(
        ctxId?: string,
    ): Promise<Array<{ cleanup: ContextEnvironmentCleanup; ctxId: string }>>;
    recordEnvironmentCleanup(
        ctxId: string,
        cleanup: ContextEnvironmentCleanup,
    ): Promise<void>;
    settleCleanup(ctxId: string): Promise<void>;
    settleEnvironmentCleanup(
        ctxId: string,
        cleanup: ContextEnvironmentCleanup,
    ): Promise<void>;
}

export interface ContextRecordPort {
    initialize(): Promise<void>;
    create(binding: ContextBinding): Promise<ContextRecord>;
    lookupExternal(
        external: ContextExternalBinding,
        binding: ContextValidationBinding,
    ): Promise<ContextRecord | undefined>;
    lookupContextByRemoteHandle(
        handle: string,
        binding: ContextValidationBinding,
        instance: string,
    ): Promise<ContextRecord | undefined>;
    lookup(
        ctxId: string,
        binding: ContextValidationBinding,
    ): Promise<ContextRecord>;
    validateAndTouch(
        ctxId: string,
        binding: ContextValidationBinding,
    ): Promise<ContextRecord>;
    validate(
        ctxId: string,
        binding: ContextValidationBinding,
    ): Promise<ContextRecord>;
    validateForInstance(ctxId: string, instance: string): Promise<ContextRecord>;
    assertInstanceAvailable(ctxId: string, instance: string): Promise<void>;
    attachEnvironment(
        ctxId: string,
        binding: ContextEnvironmentBinding,
        external?: {
            bindings: readonly ContextExternalBinding[];
            principal: string;
        },
        workspaceSwitch?: { signal?: AbortSignal },
    ): Promise<ContextRecord>;
    resolveEnvironment(
        ctxId: string,
        instance: string,
    ): Promise<ContextEnvironment | undefined>;
    detachEnvironment(ctxId: string, instance: string): Promise<ContextRecord>;
    pruneWorkspaceEnv(ctxId: string, entryInstance: string, retained: ReadonlySet<string>): Promise<void>;
    detachInstance(instance: string): Promise<ContextRecord[]>;
    referenceInstance(
        ctxId: string,
        instance: string,
    ): Promise<ContextInstanceReference | undefined>;
    resolveRemoteInstanceHandle(ctxId: string, handle: string): Promise<string>;
    maskRemoteInstance(
        ctxId: string,
        handle: string,
    ): Promise<ContextMaskedInstance>;
    list(query?: ContextQuery): Promise<ContextRecord[]>;
    park(ctxId: string): Promise<void>;
    disable(ctxId: string): Promise<ContextRecord>;
    discard(ctxId: string): Promise<ContextRecord>;
    renewForPrincipal(
        ctxId: string,
        binding: ContextValidationBinding,
    ): Promise<ContextRecord>;
    renew(ctxId: string): Promise<ContextRecord>;
    updateWorkerState(
        ctxId: string,
        instance: string,
        binding: Pick<
            ContextEnvironmentBinding,
            "temporaryDirectory" | "workspace"
        >,
    ): Promise<ContextRecord>;
}

export interface ContextRegistryPort extends
    ContextRecordPort,
    ContextCleanupLedgerPort {
    visibleInstance(ctxId: string, target: { name: string } | { handle: string }): string;
    getEntryInstance?(ctxId: string): string | undefined;
    getMaskedInstances?(ctxId: string): readonly string[];
    isInstanceMasked?(ctxId: string, instance: string): boolean;
    snapshotObjectCoreContexts?(): readonly {
        readonly ctxId: string;
        readonly entryInstance: string;
        readonly maskedInstances?: readonly string[];
        readonly status: "active" | "disabled" | "expired";
    }[];
}

export interface ContextCleanupPort {
    reconcile(ctxId?: string): Promise<void>;
    reconcileInstance(
        instance: string,
        target?: ContextInstanceCleanupPort,
    ): Promise<void>;
}

export interface ContextInstanceCleanupPort {
    releaseAlerts(workspace: string): Promise<void>;
    releaseReference(reference: string): Promise<void>;
}

export interface PreparedEnvironmentFacts {
    projectMemoryAgentFile: string;
    projectMemoryDirectory: string;
    projectMemoryPresent?: boolean;
    temporaryDirectory: string;
    workspace: string;
}

export interface PrepareLocalOptions {
    external?: {
        bindings: readonly ContextExternalBinding[];
        principal: string;
    };
    beforeCommit?(prepared: PreparedEnvironmentFacts): Promise<void>;
    // True only when the declaration was successfully resolved (including no match).
    loadWorkspaceEnv?(
        prepared: PreparedEnvironmentFacts,
        attach: (handle: string, workspace: string) => Promise<boolean>,
    ): Promise<boolean>;
    signal?: AbortSignal;
}

export interface ContextEnvironmentPort {
    recover(ctxId: string, instance: string): Promise<void>;
    prepareLocal(
        ctxId: string,
        instance: string,
        workspace: string,
        options?: PrepareLocalOptions,
    ): Promise<PreparedEnvironmentFacts>;
    attachRemote(
        ctxId: string,
        handle: string,
        workspace?: string,
        signal?: AbortSignal,
        entryInstance?: string,
    ): Promise<JsonValue>;
    attachAutoRemote?(
        ctxId: string,
        entryInstance: string,
        targetInstance: string,
        signal?: AbortSignal,
        options?: { skipReconcile?: boolean },
    ): Promise<ContextEnvironment>;
    maskRemote(
        ctxId: string,
        handle: string,
    ): Promise<{ instance: string; masked: true }>;
    ensurePrepared(
        ctxId: string,
        instance: string,
        workspace?: string,
    ): Promise<ContextEnvironment>;
    rollbackUndisclosed(
        ctxId: string,
        instance: string,
        workspace?: string,
    ): Promise<void>;
}

export interface ContextLifecycleCleanupPort extends ContextCleanupPort {
    withContext<Result>(ctxId: string, operation: () => Promise<Result>): Promise<Result>;
    terminate(terminal: ContextRecord): Promise<void>;
}

export interface ContextCommittedChange {
    readonly ctxIds: readonly string[];
    readonly terminalCtxIds?: readonly string[];
    readonly revision: number;
}

export interface ContextChangeSlice {
    readonly changes: readonly ContextCommittedChange[];
    readonly kind: "events" | "gap";
    readonly latestRevision: number;
    readonly oldestAvailableRevision: number;
}

export interface ContextChangeSource {
    onChange(listener: (change: ContextCommittedChange) => void): () => void;
    readSince(fromRevision: number): ContextChangeSlice;
}

export interface ContextRecordSourcePort extends ContextRegistryPort {
    readonly changes: ContextChangeSource;
    snapshot(): Promise<ContextSnapshot>;
}

export interface ContextApi {
    readonly cleanup: ContextLifecycleCleanupPort;
    readonly environment: ContextEnvironmentPort;
    readonly registry: ContextRecordSourcePort;
    disable(ctxId: string): Promise<ContextRecord>;
    ensureAutoSession?(
        input: ContextAutoSessionInput,
        signal?: AbortSignal,
    ): Promise<ContextAutoSessionResult>;
    detachInstance(instance: string): Promise<ContextRecord[]>;
    reconcileInstance(instance: string): Promise<void>;
    renew(ctxId: string): Promise<ContextRecord>;
    resolve(input: ContextResolveInput): Promise<ContextRecord>;
}

export interface ContextRuntimeOptions {
    contextFile: string;
    environmentRetired?: ContextEnvironmentRetiredCallback;
    environment(instance: string): EnvironmentTransport;
    leaseInstance(instance: string): { release(): void };
    process(instance: string): ProcessTransport;
    remoteAcl?(entryInstance: string): readonly string[];
    runtime(instance: string): InstanceRuntimeTransport;
}

export interface ContextRuntime {
    readonly api: ContextApi;
    initialize(): Promise<void>;
    reconcile(): Promise<void>;
    close(): void;
}
export type { ContextAdminPort } from "./Route.js";
