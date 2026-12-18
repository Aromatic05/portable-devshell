import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    ExtensionInstanceCreateResult,
    ExtensionInstanceEvent,
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceEventWatch,
    ExtensionInstanceLogEntry,
    ExtensionInstanceLogQuery,
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
    ExtensionInstanceRecord,
    ExtensionInstanceSnapshot,
    ExtensionWorkspaceEnvRecord,
} from "@portable-devshell/extension/instance";
import {
    createRemoteError,
    Input,
    STREAM_GAP_CODE,
    type InstanceCreateResult,
    type InstanceCreateSchema,
    type InstanceCreateSummary,
    type InstanceLogEntry,
    type InstanceRuntimeTransport,
    type JsonValue,
    type ProcessTransport,
} from "@portable-devshell/shared";

export interface ExtensionInstanceCreatePort {
    createInstance(params?: JsonValue): Promise<InstanceCreateResult>;
    getSchema(): InstanceCreateSchema;
    validateDraft(params?: JsonValue): InstanceCreateSummary;
}

export interface ExtensionInstanceEditorPort {
    deleteInstance(params?: JsonValue): Promise<JsonValue>;
    disableInstance(params?: JsonValue): Promise<JsonValue>;
    enableInstance(params?: JsonValue): Promise<JsonValue>;
}

export interface ExtensionConfiguredInstance {
    description?: string;
    enabled: boolean;
    mcpEnabled: boolean;
    name: string;
    provider: ExtensionInstanceRecord["provider"];
    tags?: readonly string[];
}

export interface ExtensionInstanceObserveCapabilityControlOptions {
    allowed: boolean;
    extensionId: string;
    listEnvs?(): Promise<readonly ExtensionWorkspaceEnvRecord[]>;
    listConfigured(): readonly ExtensionConfiguredInstance[];
    process(name: string): ProcessTransport;
    resolveEnv?(
        instance: string,
        workspace: string,
    ): Promise<ExtensionWorkspaceEnvRecord | undefined>;
    runtime(name: string): InstanceRuntimeTransport;
}

/** Read-only Instance observation backed by Control's authoritative registry. */
export class ExtensionInstanceObserveCapabilityControl implements ExtensionInstanceObserveCapability {
    readonly #options: ExtensionInstanceObserveCapabilityControlOptions;

    constructor(options: ExtensionInstanceObserveCapabilityControlOptions) {
        this.#options = options;
    }

    async listEnvs(): Promise<readonly ExtensionWorkspaceEnvRecord[]> {
        this.#assertAllowed();
        return this.#options.listEnvs === undefined ? [] : await this.#options.listEnvs();
    }

    async resolveEnv(
        instance: string,
        workspace: string,
    ): Promise<ExtensionWorkspaceEnvRecord | undefined> {
        this.#assertAllowed();
        return this.#options.resolveEnv === undefined
            ? undefined
            : await this.#options.resolveEnv(requireName(instance), workspace);
    }

    async snapshot(name: string): Promise<ExtensionInstanceSnapshot> {
        this.#assertAllowed();
        return toSnapshot((await this.#options.process(name).snapshot()).snapshot);
    }

    async refresh(name: string): Promise<ExtensionInstanceSnapshot> {
        this.#assertAllowed();
        return toSnapshot((await this.#options.process(name).refresh()).snapshot);
    }

    async readLogs(
        name: string,
        query?: ExtensionInstanceLogQuery,
    ): Promise<readonly ExtensionInstanceLogEntry[]> {
        this.#assertAllowed();
        return (await this.#options.process(name).readLogs(query)).map(toLogEntry);
    }

    async list(): Promise<readonly ExtensionInstanceRecord[]> {
        this.#assertAllowed();
        return await Promise.all(
            this.#options.listConfigured().map(async (configured) => {
                const snapshot = configured.enabled
                    ? await this.#options
                          .process(configured.name)
                          .snapshot()
                          .then((v) => toSnapshot(v.snapshot))
                          .catch(() => undefined)
                    : undefined;
                return {
                    ...Input.compact({
                        description: configured.description,
                        snapshot,
                        tags: configured.tags?.length ? [...configured.tags] : undefined,
                    }),
                    enabled: configured.enabled,
                    mcpEnabled: configured.mcpEnabled,
                    name: configured.name,
                    provider: configured.provider,
                };
            }),
        );
    }

    async watchEvents(name: string, watch: ExtensionInstanceEventWatch): Promise<void> {
        this.#assertAllowed();
        watch.signal.throwIfAborted();
        if (!Number.isSafeInteger(watch.fromSeq) || watch.fromSeq < 0) {
            throw new TypeError("Instance event watch fromSeq must be a non-negative integer.");
        }
        const runtime = this.#options.runtime(requireName(name));
        const types = watch.eventTypes === undefined ? undefined : new Set(watch.eventTypes);
        let fromSeq = watch.fromSeq;
        if (watch.onSeed !== undefined) {
            const seed = await runtime.readEvents(fromSeq);
            if (seed.kind === "gap") {
                throw createRemoteError({
                    code: STREAM_GAP_CODE,
                    details: {
                        instance: name,
                        latestSeq: seed.lastSeq,
                        oldestAvailableSeq: seed.nextSeq,
                        requestedFromSeq: fromSeq,
                    },
                    message:
                        "Requested event sequence is no longer available. Pull a fresh snapshot.",
                    retryable: true,
                });
            }
            await watch.onSeed({
                events: seed.events
                    .filter((e) => types === undefined || types.has(e.type))
                    .map(toEvent),
                lastSeq: seed.lastSeq,
            });
            fromSeq = seed.lastSeq + 1;
        }
        if (watch.signal.aborted) return;
        const stream = await runtime.subscribeEvents(fromSeq, watch.signal);
        const abort = () => stream.close();
        watch.signal.addEventListener("abort", abort, { once: true });
        try {
            if (watch.signal.aborted) return;
            for (;;) {
                const message = await stream.next();
                if (message.kind === "closed") {
                    if (message.error !== undefined) throw message.error;
                    return;
                }
                if (message.kind === "gap") {
                    await watch.onGap?.({
                        lastSeq: message.gap.lastSeq,
                        nextSeq: message.gap.nextSeq,
                    });
                    continue;
                }
                if (types === undefined || types.has(message.event.type))
                    await watch.onEvent(toEvent(message.event));
            }
        } finally {
            watch.signal.removeEventListener("abort", abort);
            stream.close();
        }
    }

    #assertAllowed(): void {
        if (!this.#options.allowed)
            throw new Error(
                `Extension ${this.#options.extensionId} did not declare the instance.observe capability.`,
            );
    }
}

export interface ExtensionInstanceManageCapabilityControlOptions {
    allowed: boolean;
    create: ExtensionInstanceCreatePort;
    editor: ExtensionInstanceEditorPort;
    extensionId: string;
    process(name: string): ProcessTransport;
}

/** Instance lifecycle/configuration authority, intentionally separate from observation. */
export class ExtensionInstanceManageCapabilityControl implements ExtensionInstanceManageCapability {
    readonly #options: ExtensionInstanceManageCapabilityControlOptions;

    constructor(options: ExtensionInstanceManageCapabilityControlOptions) {
        this.#options = options;
    }

    async createSchema(): Promise<ExtensionJsonValue> {
        this.#assertAllowed();
        return toExtensionJson(this.#options.create.getSchema());
    }

    async validateCreate(draft: ExtensionJsonValue): Promise<ExtensionJsonValue> {
        this.#assertAllowed();
        return toExtensionJson(this.#options.create.validateDraft(draft as JsonValue));
    }

    async create(draft: ExtensionJsonValue): Promise<ExtensionInstanceCreateResult> {
        this.#assertAllowed();
        const v = await this.#options.create.createInstance(draft as JsonValue);
        return {
            ...Input.compact({
                mcpPath: v.mcpPath,
                snapshot: v.snapshot === undefined ? undefined : toSnapshot(v.snapshot),
            }),
            enabled: v.enabled,
            name: v.name,
        };
    }

    async enable(name: string): Promise<void> {
        this.#assertAllowed();
        await this.#options.editor.enableInstance({ instanceName: requireName(name) });
    }

    async start(name: string): Promise<ExtensionInstanceSnapshot> {
        this.#assertAllowed();
        return toSnapshot(await (await this.#options.process(name).start()).snapshot);
    }

    async stop(name: string): Promise<ExtensionInstanceSnapshot> {
        this.#assertAllowed();
        return toSnapshot(await this.#options.process(name).stop());
    }

    async disable(name: string): Promise<void> {
        this.#assertAllowed();
        await this.#options.editor.disableInstance({ instanceName: requireName(name) });
    }

    async delete(name: string): Promise<void> {
        this.#assertAllowed();
        await this.#options.editor.deleteInstance({ instanceName: requireName(name) });
    }

    #assertAllowed(): void {
        if (!this.#options.allowed)
            throw new Error(
                `Extension ${this.#options.extensionId} did not declare the instance.manage capability.`,
            );
    }
}

export class ExtensionInstanceEventPublishCapabilityControl implements ExtensionInstanceEventPublishCapability {
    constructor(
        private readonly options: {
            allowed: boolean;
            extensionId: string;
            runtime(name: string): InstanceRuntimeTransport;
        },
    ) {}

    async appendEvent(name: string, type: string, data?: ExtensionJsonValue): Promise<void> {
        if (!this.options.allowed) {
            throw new Error(
                `Extension ${this.options.extensionId} did not declare the instance.events.publish capability.`,
            );
        }
        await this.options
            .runtime(requireName(name))
            .appendEvent(requireEventType(type), data as JsonValue | undefined);
    }
}

function toSnapshot(v: {
    connectionState: ExtensionInstanceSnapshot["connectionState"];
    daemonState: ExtensionInstanceSnapshot["daemonState"];
    effectiveSecurityMode?: ExtensionInstanceSnapshot["effectiveSecurityMode"];
    lastErrorCode?: string;
    lastErrorMessage?: string;
    lastSeq: number;
    name: string;
    pid?: number;
    ready: boolean;
    status: ExtensionInstanceSnapshot["status"];
}): ExtensionInstanceSnapshot {
    return {
        ...Input.compact({
            effectiveSecurityMode: v.effectiveSecurityMode,
            lastErrorCode: v.lastErrorCode,
            lastErrorMessage: v.lastErrorMessage,
            pid: v.pid,
        }),
        connectionState: v.connectionState,
        daemonState: v.daemonState,
        lastSeq: v.lastSeq,
        name: v.name,
        ready: v.ready,
        status: v.status,
    };
}

function toLogEntry(v: InstanceLogEntry): ExtensionInstanceLogEntry {
    return {
        ...Input.compact({
            callId: v.callId,
            ctxId: v.ctxId,
            requestId: v.requestId,
            source: v.source,
            toolName: v.toolName,
        }),
        at: v.at,
        instanceName: v.instanceName,
        message: v.message,
        seq: v.seq,
        stream: v.stream,
    };
}

function toEvent(v: {
    at: string;
    data?: JsonValue;
    instanceName: string;
    seq: number;
    type: string;
}): ExtensionInstanceEvent {
    return {
        ...Input.compact({ data: v.data as ExtensionJsonValue | undefined }),
        at: v.at,
        instanceName: v.instanceName,
        seq: v.seq,
        type: v.type,
    };
}

function requireEventType(value: string): string {
    if (/^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)+$/u.test(value)) return value;
    throw new TypeError(`Extension instance event type is invalid: ${value}.`);
}

function requireName(value: string): string {
    if (value.trim().length > 0) return value;
    throw new TypeError("Extension instance name must be a non-empty string.");
}

function toExtensionJson(value: unknown): ExtensionJsonValue {
    return JSON.parse(JSON.stringify(value)) as ExtensionJsonValue;
}
