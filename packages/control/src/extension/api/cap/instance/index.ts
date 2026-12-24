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
    controlErrorCodes,
    createRemoteError,
    Input,
    STREAM_GAP_CODE,
    type InstanceLogEntry,
    type InstanceRuntimeTransport,
    type JsonValue,
    type ProcessTransport,
} from "@portable-devshell/shared";
import type {
    DelegatedInstancePolicy,
    InstanceCreatePort,
    InstanceEditorPort,
    InstanceManageOperation,
} from "../../../../instance/Api.js";
import {
    applyDelegatedCreateDefaults,
    assertDelegatedInstanceManageAuthorized,
    currentInstanceManageScope,
} from "../../../../instance/Public.js";

interface ExtensionInstanceObserveCapabilityControlOptions {
    allowed: boolean;
    extensionId: string;
    listEnvs?(): Promise<readonly ExtensionWorkspaceEnvRecord[]>;
    listConfigured(): readonly Pick<
        ExtensionInstanceRecord,
        "description" | "enabled" | "mcpEnabled" | "name" | "provider" | "tags"
    >[];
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

interface ExtensionInstanceManageCapabilityControlOptions {
    allowed: boolean;
    create: InstanceCreatePort;
    editor: Pick<InstanceEditorPort, "deleteInstance" | "disableInstance" | "enableInstance">;
    extensionId: string;
    isInstanceMasked?: (ctxId: string, instance: string) => boolean;
    process(name: string): ProcessTransport;
    resolveInstancePolicy?: (entryInstance: string) => DelegatedInstancePolicy | undefined;
}

/** Instance lifecycle/configuration authority, intentionally separate from observation. */
export class ExtensionInstanceManageCapabilityControl implements ExtensionInstanceManageCapability {
    readonly #options: ExtensionInstanceManageCapabilityControlOptions;

    constructor(options: ExtensionInstanceManageCapabilityControlOptions) {
        this.#options = options;
    }

    async createSchema(): Promise<ExtensionJsonValue> {
        this.#assertAuthorized("createSchema");
        return toExtensionJson(this.#options.create.getSchema());
    }

    async validateCreate(draft: ExtensionJsonValue): Promise<ExtensionJsonValue> {
        const policy = this.#assertAuthorized("validateCreate", { draft });
        const effectiveDraft =
            policy === undefined ? draft : applyDelegatedCreateDefaults(draft, policy);
        return toExtensionJson(this.#options.create.validateDraft(effectiveDraft as JsonValue));
    }

    async create(draft: ExtensionJsonValue): Promise<ExtensionInstanceCreateResult> {
        const policy = this.#assertAuthorized("create", { draft });
        const effectiveDraft =
            policy === undefined ? draft : applyDelegatedCreateDefaults(draft, policy);
        const v = await this.#options.create.createInstance(effectiveDraft as JsonValue);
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
        const target = requireName(name);
        this.#assertAuthorized("enable", { targetName: target });
        await this.#options.editor.enableInstance({ instanceName: target });
    }

    async start(name: string): Promise<ExtensionInstanceSnapshot> {
        const target = requireName(name);
        this.#assertAuthorized("start", { targetName: target });
        return toSnapshot(await (await this.#options.process(target).start()).snapshot);
    }

    async stop(name: string): Promise<ExtensionInstanceSnapshot> {
        const target = requireName(name);
        this.#assertAuthorized("stop", { targetName: target });
        return toSnapshot(await this.#options.process(target).stop());
    }

    async disable(name: string): Promise<void> {
        const target = requireName(name);
        this.#assertAuthorized("disable", { targetName: target });
        await this.#options.editor.disableInstance({ instanceName: target });
    }

    async delete(name: string): Promise<void> {
        const target = requireName(name);
        this.#assertAuthorized("delete", { targetName: target });
        await this.#options.editor.deleteInstance({ instanceName: target });
    }

    #assertAuthorized(
        op: InstanceManageOperation,
        arg?: { readonly draft?: unknown; readonly targetName?: string },
    ): DelegatedInstancePolicy | undefined {
        if (!this.#options.allowed)
            throw new Error(
                `Extension ${this.#options.extensionId} did not declare the instance.manage capability.`,
            );
        const scope = currentInstanceManageScope();
        if (this.#options.resolveInstancePolicy === undefined) {
            if (scope?.localOwner === true) return undefined;
            throw createRemoteError({
                code: controlErrorCodes.ownerAccessDenied,
                details: { operation: `instance.${op}` },
                message: `instance.${op} requires Owner authority or an instance policy resolver.`,
                retryable: false,
            });
        }
        assertDelegatedInstanceManageAuthorized({
            ...(arg === undefined ? {} : { arg }),
            ...(this.#options.isInstanceMasked === undefined
                ? {}
                : { isInstanceMasked: this.#options.isInstanceMasked }),
            op,
            resolveInstancePolicy: this.#options.resolveInstancePolicy,
            scope,
        });
        if (scope === undefined || scope.localOwner) return undefined;
        const entryInstance = scope.entryInstance ?? scope.instance;
        return entryInstance === undefined
            ? undefined
            : this.#options.resolveInstancePolicy(entryInstance);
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
