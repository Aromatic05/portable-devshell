import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
    deriveCapabilityUuid,
    isValidInstanceUuid,
    uuidv5,
    type JsonValue,
    type TreeNodeKind,
    KeyedMutex,
} from "@portable-devshell/shared";
import {
    ObjectStorage,
    StreamNode,
    type StoredStateRecord,
    type StreamRetention,
} from "./Storage.js";
import {
    CONTROL_ROOT_UUID,
    DEVSHELL_CONTEXT_NAMESPACE,
    defineOwn,
    freezeCompact,
    isValidSegment,
    type ContextObjectRecord,
    type DevObject,
    type DevObjectStatus,
    type InstanceObjectRecord,
    type ObjectDefinition,
} from "../Types.js";

export type ObjectRegistryChangeKind =
    | "capability"
    | "config"
    | "context"
    | "control"
    | "definition"
    | "extension"
    | "instance"
    | "policy";
export interface ObjectRegistryChangeEvent {
    readonly ctxId?: string;
    readonly detail?: JsonValue;
    readonly epoch: number;
    readonly instanceId?: string;
    readonly kind: ObjectRegistryChangeKind;
    readonly path?: string;
    readonly removed?: boolean;
    readonly revision: number;
    readonly targetUuid?: string;
}
export interface ObjectRegistryChangeSlice {
    readonly changes: readonly ObjectRegistryChangeEvent[];
    readonly kind: "events" | "gap";
    readonly latestRevision: number;
    readonly oldestAvailableRevision: number;
}
export interface UpsertInstanceObjectInput {
    readonly controlMounts?: Readonly<Record<string, readonly string[]>>;
    readonly enabled: boolean;
    readonly id: string;
    readonly name: string;
    readonly provider: InstanceObjectRecord["provider"];
    readonly remoteAcl: readonly string[];
    readonly status?: DevObjectStatus;
}
export interface UpsertCapabilityObjectInput {
    readonly capabilityId: string;
    readonly definitionId: string;
    readonly instanceId: string;
    readonly status?: DevObjectStatus;
}
export interface UpsertContextObjectInput {
    readonly ctxId: string;
    readonly entryInstanceId: string;
    readonly maskedInstanceIds?: readonly string[];
    readonly stateless?: boolean;
    readonly status?: DevObjectStatus;
    readonly uuid?: string;
}
export type StateBacking = "ephemeral" | "secret-ephemeral" | "sqlite";
export interface StateNodeOptions {
    readonly identity?: string;
    readonly onDispose?: () => void;
    readonly ownerCtxId?: string;
    readonly status?: DevObjectStatus;
}
export interface StateNode<T> {
    readonly path: string;
    readonly revision: number;
    readonly status: DevObjectStatus;
    readonly uuid: string;
    cas(
        expectedRevision: number | undefined,
        change: (value: T) => T,
        status?: DevObjectStatus,
    ): Promise<number>;
    get(): T;
    subscribe(listener: (revision: number) => void): () => void;
    update(change: (value: T) => T, status?: DevObjectStatus): Promise<number>;
}
export interface ObjectRegistryOptions {
    readonly historyLimit?: number;
}

export class ObjectRegistry {
    readonly #definitions = new Map<string, ObjectDefinition>();
    readonly #controlObjects = new Map<string, DevObject>();
    readonly #instancesById = new Map<string, InstanceObjectRecord>();
    readonly #instanceIdByName = new Map<string, string>();
    readonly #capabilitiesByUuid = new Map<string, DevObject>();
    readonly #capabilitiesByInstance = new Map<string, Map<string, string>>();
    readonly #contextsById = new Map<string, ContextObjectRecord>();
    readonly #listeners = new Set<(event: ObjectRegistryChangeEvent) => void>();
    readonly #history: ObjectRegistryChangeEvent[] = [];
    readonly #historyLimit: number;
    readonly #locks = new KeyedMutex();
    readonly #retired = new Set<string>();
    readonly #secretNodesByContext = new Map<string, Set<string>>();
    readonly #secretPaths = new Set<string>();
    readonly #stateDisposers = new Map<string, () => void>();
    readonly #stateWatchers = new Map<string, Set<(revision: number) => void>>();
    readonly #states = new Map<string, StateNode<unknown>>();
    readonly #storage: ObjectStorage;
    readonly #streams = new Map<string, StreamNode>();
    #definitionRevision = 0;
    #policyEpoch = 1;
    #revision = 0;

    constructor(database = ":memory:", options: ObjectRegistryOptions = {}) {
        const limit = options.historyLimit ?? 256;
        if (!Number.isSafeInteger(limit) || limit < 1)
            throw new TypeError("ObjectRegistry historyLimit must be a positive integer.");
        this.#historyLimit = limit;
        this.#storage = new ObjectStorage(database);
    }

    get definitionRevision(): number {
        return this.#definitionRevision;
    }
    get policyEpoch(): number {
        return this.#policyEpoch;
    }
    get revision(): number {
        return this.#revision;
    }

    dispose(): void {
        for (const dispose of [...this.#stateDisposers.values()])
            try {
                dispose();
            } catch {
                /* best effort */
            }
        this.#stateDisposers.clear();
        for (const stream of this.#streams.values()) stream.close();
        this.#streams.clear();
        this.#states.clear();
        this.#secretPaths.clear();
        this.#secretNodesByContext.clear();
        this.#stateWatchers.clear();
        this.#controlObjects.clear();
        this.#contextsById.clear();
        this.#instancesById.clear();
        this.#instanceIdByName.clear();
        this.#capabilitiesByUuid.clear();
        this.#capabilitiesByInstance.clear();
        this.#storage.close();
    }

    sweep(now?: number): void {
        this.#storage.sweep(now);
    }
    withResourceLock<T>(resource: string, operation: () => Promise<T>): Promise<T> {
        return this.#locks.run(resource, operation);
    }
    onChange(listener: (event: ObjectRegistryChangeEvent) => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    readChangesSince(fromRevision: number): ObjectRegistryChangeSlice {
        const requested = Math.max(1, Math.trunc(fromRevision));
        const oldestAvailableRevision = this.#history[0]?.revision ?? this.#revision + 1;
        const isGap = requested < oldestAvailableRevision || requested > this.#revision + 1;
        return Object.freeze({
            changes: Object.freeze(
                isGap ? [] : this.#history.filter((entry) => entry.revision >= requested),
            ),
            kind: isGap ? "gap" : "events",
            latestRevision: this.#revision,
            oldestAvailableRevision,
        });
    }

    notify(kind: ObjectRegistryChangeKind, detail?: JsonValue, path?: string): number {
        this.#emit({
            ...(detail === undefined ? {} : { detail }),
            kind,
            ...(path === undefined ? {} : { path }),
        });
        return this.#revision;
    }

    getDefinition(definitionId: string): ObjectDefinition | undefined {
        return this.#definitions.get(definitionId);
    }
    listDefinitions(): readonly ObjectDefinition[] {
        return sorted(this.#definitions.values(), (d) => d.id);
    }
    getControlObject(objectId: string): DevObject | undefined {
        return this.#controlObjects.get(objectId);
    }
    listControlObjects(): readonly DevObject[] {
        return sorted(this.#controlObjects.values(), (o) => o.objectId);
    }
    listChildren(prefix: string): readonly DevObject[] {
        const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`;
        return this.listControlObjects().filter(
            (node) => node.path !== undefined && node.path.startsWith(normalized),
        );
    }
    errorCount(prefix: string): number {
        return this.listChildren(prefix).filter((node) => node.status === "error").length;
    }
    hasStored(path: string): boolean {
        return this.#storage.get(path) !== undefined;
    }
    listStoredByPrefix(prefix: string): readonly StoredStateRecord[] {
        return this.#storage.listByPrefix(prefix);
    }
    getState<T = JsonValue>(path: string): StateNode<T> | undefined {
        return this.#secretPaths.has(path)
            ? undefined
            : (this.#states.get(path) as StateNode<T> | undefined);
    }

    ensureState<T>(
        path: string,
        definitionId: string,
        initial: T,
        backing: StateBacking,
        options?: StateNodeOptions,
    ): StateNode<T> {
        return (
            this.getState<T>(path) ?? this.state<T>(path, definitionId, initial, backing, options)
        );
    }

    state<T>(
        path: string,
        definitionId: string,
        initial: T,
        backing: StateBacking,
        options: StateNodeOptions = {},
    ): StateNode<T> {
        if (!path.startsWith("/")) throw new Error(`StateNode path must be canonical: ${path}`);
        for (const segment of path.slice(1).split("/")) assertSegment(segment, "object path");
        if (this.#controlObjects.has(path)) throw new Error(`Duplicate object: ${path}`);

        const isSqlite = backing === "sqlite";
        const isSecret = backing === "secret-ephemeral";
        let stored = isSqlite ? this.#storage.get(path) : undefined;
        const initialValue = structuredClone(initial);
        const initialStatus: DevObjectStatus = options.status ?? "active";
        const uuid = stored?.uuid ?? options.identity ?? randomUUID();
        if (isSqlite && stored === undefined) {
            stored = {
                path,
                revision: 1,
                status: initialStatus,
                uuid,
                value: initialValue as JsonValue,
            };
            this.#storage.save(stored);
        }

        let committed: T = stored ? structuredClone(stored.value as T) : initialValue;
        const watchers = new Set<(revision: number) => void>();
        this.#stateWatchers.set(path, watchers);

        const publish = (value: T, revision: number, status: DevObjectStatus): DevObject => {
            const node: DevObject = Object.freeze({
                definitionId,
                kind: "control" as const,
                nodeKind: "state" as const,
                objectId: path,
                path,
                revision,
                status,
                uuid,
            });
            committed = value;
            const result = this.#commit(this.#controlObjects, path, node, {
                kind: "control",
                path,
                targetUuid: uuid,
            });
            for (const listener of [...watchers]) {
                try {
                    listener(revision);
                } catch {
                    /* isolate listener failures */
                }
            }
            return result;
        };
        const requireLive = (): DevObject => {
            const node = this.#controlObjects.get(path);
            if (node?.uuid !== uuid) throw new Error(`Removed object: ${path}`);
            return node;
        };
        const readLiveState = (): { revision: number; status: DevObjectStatus; value: T } => {
            const current = requireLive();
            if (isSqlite) {
                const fresh = this.#storage.get(path);
                if (fresh !== undefined)
                    return {
                        revision: fresh.revision,
                        status: fresh.status,
                        value: fresh.value as T,
                    };
            }
            return {
                revision: current.revision,
                status: current.status,
                value: structuredClone(committed),
            };
        };
        const cas = (
            expectedRevision: number | undefined,
            change: (value: T) => T,
            nextStatus?: DevObjectStatus,
        ): Promise<number> =>
            this.#locks.run(path, async () => {
                const current = requireLive();
                const live = readLiveState();
                if (expectedRevision !== undefined && expectedRevision !== live.revision)
                    throw new Error(`Stale revision for ${path}`);
                const nextValue = structuredClone(change(structuredClone(live.value)));
                const revision = live.revision + 1;
                const status = nextStatus ?? live.status;
                if (isSqlite)
                    this.#storage.save({
                        path,
                        revision,
                        status,
                        uuid,
                        value: nextValue as JsonValue,
                    });
                if (requireLive() !== current) throw new Error(`Replaced object: ${path}`);
                publish(nextValue, revision, status);
                return revision;
            });

        const handle: StateNode<T> = {
            cas,
            get: () => readLiveState().value,
            get path() {
                return path;
            },
            get revision() {
                return readLiveState().revision;
            },
            get status() {
                return readLiveState().status;
            },
            subscribe: (listener) => {
                watchers.add(listener);
                return () => watchers.delete(listener);
            },
            update: (change, status) => cas(undefined, change, status),
            uuid,
        };
        if (isSecret) {
            this.#secretPaths.add(path);
            if (options.ownerCtxId !== undefined) {
                const owned =
                    this.#secretNodesByContext.get(options.ownerCtxId) ??
                    this.#secretNodesByContext
                        .set(options.ownerCtxId, new Set())
                        .get(options.ownerCtxId)!;
                owned.add(path);
            }
        }
        if (options.onDispose) this.#stateDisposers.set(path, options.onDispose);
        this.#states.set(path, handle as StateNode<unknown>);
        publish(committed, stored?.revision ?? 1, stored?.status ?? initialStatus);
        return handle;
    }

    stream(path: string, definitionId: string, uuid: string, quota: StreamRetention): StreamNode {
        const existing = this.#streams.get(uuid);
        if (existing && this.getControlObject(path)?.uuid === uuid) return existing;
        const stream = existing ?? new StreamNode(this.#storage, path, uuid, quota);
        if (existing) this.#storage.registerStream(path, uuid, quota);
        for (const [key, node] of this.#controlObjects)
            if (node.uuid === uuid) this.#controlObjects.delete(key);
        this.#streams.set(uuid, stream);
        this.upsertControlObject(path, definitionId, "active", "stream", uuid);
        return stream;
    }

    getStream(uuid: string): StreamNode | undefined {
        return this.#streams.get(uuid);
    }
    getInstanceById(id: string): InstanceObjectRecord | undefined {
        return this.#instancesById.get(id.toLowerCase());
    }
    getInstanceByName(name: string): InstanceObjectRecord | undefined {
        const id = this.#instanceIdByName.get(name);
        return id === undefined ? undefined : this.#instancesById.get(id);
    }
    listInstances(): readonly InstanceObjectRecord[] {
        return sorted(this.#instancesById.values(), (i) => i.name);
    }
    getStatelessContext(entryInstanceId: string): ContextObjectRecord | undefined {
        return this.#contextsById.get(
            statelessContextIdForInstance(normalizeUuid(entryInstanceId)),
        );
    }
    getContext(ctxId: string): ContextObjectRecord | undefined {
        return this.#contextsById.get(ctxId);
    }
    listContexts(): readonly ContextObjectRecord[] {
        return sorted(this.#contextsById.values(), (c) => c.ctxId);
    }

    bumpPolicyEpoch(event?: Omit<ObjectRegistryChangeEvent, "epoch" | "revision">): number {
        this.#policyEpoch += 1;
        this.#emit(event ?? { kind: "policy" });
        return this.#policyEpoch;
    }

    registerDefinition(definition: ObjectDefinition): void {
        assertSegment(definition.id, "definition id");
        this.#definitions.set(
            definition.id,
            Object.freeze({
                ...definition,
                methods: Object.freeze(definition.methods.map((m) => Object.freeze({ ...m }))),
            }),
        );
        this.#definitionRevision += 1;
        this.#emit({ kind: "definition" });
    }

    unregisterDefinition(definitionId: string): boolean {
        if (!this.#definitions.delete(definitionId)) return false;
        this.#definitionRevision += 1;
        this.#emit({ kind: "definition", removed: true });
        return true;
    }

    upsertControlObject(
        objectId: string,
        definitionId: string,
        status: DevObjectStatus = "active",
        nodeKind: TreeNodeKind = "capability",
        identity?: string,
    ): DevObject {
        if (!objectId.startsWith("/"))
            throw new Error(`Control object path must be canonical: ${objectId}`);
        for (const segment of objectId.slice(1).split("/")) assertSegment(segment, "object path");
        const current = this.#controlObjects.get(objectId);
        const initial = deriveCapabilityUuid(CONTROL_ROOT_UUID, `control:${objectId}`);
        const uuid =
            identity ?? current?.uuid ?? (this.#retired.has(initial) ? randomUUID() : initial);
        const next: DevObject = Object.freeze({
            definitionId,
            kind: "control" as const,
            nodeKind,
            objectId,
            path: objectId,
            revision: (current?.revision ?? 0) + 1,
            status,
            uuid,
        });
        return this.#commit(this.#controlObjects, objectId, next, {
            kind: "control",
            path: objectId,
            targetUuid: uuid,
        });
    }

    removeControlObject(objectId: string): boolean {
        const existing = this.#controlObjects.get(objectId);
        if (existing === undefined) return false;
        const wasSecret = this.#secretPaths.delete(objectId);
        const disposer = this.#stateDisposers.get(objectId);
        this.#stateDisposers.delete(objectId);
        if (disposer)
            try {
                disposer();
            } catch {
                /* best effort */
            }
        this.#states.delete(objectId);
        this.#stateWatchers.get(objectId)?.clear();
        this.#stateWatchers.delete(objectId);
        if (!wasSecret && (existing.nodeKind === "state" || existing.nodeKind === "stream"))
            this.#storage.remove(existing.uuid);
        if (existing.nodeKind === "capability")
            this.#retired.add(deriveCapabilityUuid(CONTROL_ROOT_UUID, `control:${objectId}`));
        this.#streams.get(existing.uuid)?.close();
        this.#streams.delete(existing.uuid);
        this.#controlObjects.delete(objectId);
        this.bumpPolicyEpoch({
            kind: "control",
            path: existing.path ?? existing.objectId,
            removed: true,
            targetUuid: existing.uuid,
        });
        return true;
    }

    upsertInstance(input: UpsertInstanceObjectInput): InstanceObjectRecord {
        const id = normalizeUuid(input.id);
        assertSegment(input.name, "instance name");
        if (input.name === "current") throw new Error('Instance name "current" is reserved.');
        const existing = this.#instancesById.get(id);
        const ownerByName = this.#instanceIdByName.get(input.name);
        if (ownerByName !== undefined && ownerByName !== id)
            throw new Error(`Instance name ${input.name} is already owned by ${ownerByName}.`);
        const renamed = existing !== undefined && existing.name !== input.name;
        if (renamed && this.#instanceIdByName.get(existing.name) === id)
            this.#instanceIdByName.delete(existing.name);
        const mountEntries = input.controlMounts ? Object.entries(input.controlMounts) : [];
        let controlMounts: Readonly<Record<string, readonly string[]>> | undefined;
        if (mountEntries.length > 0) {
            const out = Object.create(null) as Record<string, readonly string[]>;
            for (const [objectId, methods] of mountEntries) {
                if (objectId === "contexts")
                    throw new Error(
                        'Control mount "contexts" cannot be delegated into Context spaces.',
                    );
                assertSegment(objectId, "control mount objectId");
                defineOwn(out, objectId, Object.freeze([...new Set(methods)]));
            }
            controlMounts = Object.freeze(out);
        }
        const next = freezeCompact<InstanceObjectRecord>({
            controlMounts,
            enabled: input.enabled,
            id,
            name: input.name,
            provider: input.provider,
            remoteAcl: Object.freeze([...input.remoteAcl]),
            revision: (existing?.revision ?? 0) + 1,
            status: input.status ?? (input.enabled ? "active" : "disabled"),
        });
        if (existing && isDeepStrictEqual(existing, { ...next, revision: existing.revision }))
            return existing;
        this.#instanceIdByName.set(input.name, id);
        if (renamed) {
            for (const capUuid of this.#capabilitiesByInstance.get(id)?.values() ?? []) {
                const cap = this.#capabilitiesByUuid.get(capUuid);
                if (cap)
                    this.#capabilitiesByUuid.set(
                        capUuid,
                        Object.freeze({
                            ...cap,
                            instanceName: input.name,
                            revision: cap.revision + 1,
                        }),
                    );
            }
        }
        return this.#commit(this.#instancesById, id, next, {
            instanceId: id,
            kind: "instance",
            path: `/instances/${input.name}`,
            targetUuid: id,
        });
    }

    renameInstance(id: string, newName: string): InstanceObjectRecord {
        const normalizedId = normalizeUuid(id);
        const existing = this.#instancesById.get(normalizedId);
        if (existing === undefined) throw new Error(`Instance ${normalizedId} does not exist.`);
        return this.upsertInstance({ ...existing, name: newName });
    }

    removeInstance(id: string): boolean {
        const normalizedId = normalizeUuid(id);
        const existing = this.#instancesById.get(normalizedId);
        if (existing === undefined) return false;
        this.#instancesById.delete(normalizedId);
        if (this.#instanceIdByName.get(existing.name) === normalizedId)
            this.#instanceIdByName.delete(existing.name);
        for (const [key, uuid] of this.#capabilitiesByInstance.get(normalizedId) ?? []) {
            this.#retired.add(deriveCapabilityUuid(normalizedId, key));
            this.#capabilitiesByUuid.delete(uuid);
        }
        this.#capabilitiesByInstance.delete(normalizedId);
        const statelessCtxId = statelessContextIdForInstance(normalizedId);
        if (this.#contextsById.has(statelessCtxId)) this.removeContext(statelessCtxId);
        this.bumpPolicyEpoch({
            instanceId: normalizedId,
            kind: "instance",
            path: `/instances/${existing.name}`,
            removed: true,
            targetUuid: normalizedId,
        });
        return true;
    }

    upsertCapability(input: UpsertCapabilityObjectInput): DevObject {
        const instanceId = normalizeUuid(input.instanceId);
        assertSegment(input.capabilityId, "capabilityId");
        const instance = this.#instancesById.get(instanceId);
        if (instance === undefined)
            throw new Error(
                `Cannot register capability ${input.capabilityId} on unknown instance ${instanceId}.`,
            );
        const initial = deriveCapabilityUuid(instanceId, input.capabilityId);
        const current = this.getCapability(instanceId, input.capabilityId);
        const uuid =
            current?.definitionId === input.definitionId
                ? current.uuid
                : current || this.#retired.has(initial)
                  ? randomUUID()
                  : initial;
        if (current && current.uuid !== uuid) this.#capabilitiesByUuid.delete(current.uuid);
        const capMap =
            this.#capabilitiesByInstance.get(instanceId) ??
            this.#capabilitiesByInstance.set(instanceId, new Map()).get(instanceId)!;
        capMap.set(input.capabilityId, uuid);
        return this.#commit(
            this.#capabilitiesByUuid,
            uuid,
            Object.freeze({
                definitionId: input.definitionId,
                instanceId,
                instanceName: instance.name,
                kind: "capability" as const,
                nodeKind: "capability" as const,
                objectId: input.capabilityId,
                path: `/instances/${instance.name}/${input.capabilityId}`,
                revision: (this.#capabilitiesByUuid.get(uuid)?.revision ?? 0) + 1,
                status: input.status ?? "active",
                uuid,
            }),
            {
                instanceId,
                kind: "capability",
                path: `/instances/${instance.name}/${input.capabilityId}`,
                targetUuid: uuid,
            },
        );
    }

    setCapabilityStatus(
        instanceId: string,
        capabilityId: string,
        status: DevObjectStatus,
    ): DevObject | undefined {
        const normalizedId = normalizeUuid(instanceId);
        const existing = this.getCapability(normalizedId, capabilityId);
        if (!existing || existing.status === status) return existing;
        return this.#commit(
            this.#capabilitiesByUuid,
            existing.uuid,
            Object.freeze({ ...existing, revision: existing.revision + 1, status }),
            {
                instanceId: normalizedId,
                kind: "capability",
                path: existing.path,
                targetUuid: existing.uuid,
            },
        );
    }

    removeCapability(instanceId: string, capabilityId: string): boolean {
        const normalizedId = normalizeUuid(instanceId);
        const capMap = this.#capabilitiesByInstance.get(normalizedId);
        const uuid = capMap?.get(capabilityId);
        if (uuid === undefined) return false;
        const existing = this.#capabilitiesByUuid.get(uuid);
        this.#retired.add(deriveCapabilityUuid(normalizedId, capabilityId));
        capMap!.delete(capabilityId);
        this.#capabilitiesByUuid.delete(uuid);
        this.bumpPolicyEpoch({
            instanceId: normalizedId,
            kind: "capability",
            path: existing?.path,
            removed: true,
            targetUuid: uuid,
        });
        return true;
    }

    getCapability(instanceId: string, capabilityId: string): DevObject | undefined {
        const uuid = this.#capabilitiesByInstance.get(instanceId.toLowerCase())?.get(capabilityId);
        return uuid === undefined ? undefined : this.#capabilitiesByUuid.get(uuid);
    }
    listCapabilities(instanceId: string): readonly DevObject[] {
        const capMap = this.#capabilitiesByInstance.get(instanceId.toLowerCase());
        return capMap
            ? sorted(
                  [...capMap.values()]
                      .map((u) => this.#capabilitiesByUuid.get(u))
                      .filter((e): e is DevObject => e !== undefined),
                  (c) => c.objectId,
              )
            : [];
    }

    upsertContext(input: UpsertContextObjectInput): ContextObjectRecord {
        assertSegment(input.ctxId, "ctxId");
        const entryInstanceId = normalizeUuid(input.entryInstanceId);
        const existing = this.#contextsById.get(input.ctxId);
        const stateless = input.stateless === true;
        if (existing !== undefined) {
            if (existing.entryInstanceId !== entryInstanceId)
                throw new Error(
                    `Cannot change immutable entryInstanceId for context "${input.ctxId}" from ${existing.entryInstanceId} to ${entryInstanceId}.`,
                );
            if (existing.stateless !== stateless)
                throw new Error(
                    `Cannot change immutable stateless mode for context "${input.ctxId}".`,
                );
        }
        const uuid =
            existing?.uuid ??
            input.uuid ??
            (stateless ? uuidv5(DEVSHELL_CONTEXT_NAMESPACE, input.ctxId) : randomUUID());
        const maskedInstanceIds = input.maskedInstanceIds?.length
            ? Object.freeze([...new Set(input.maskedInstanceIds.map(normalizeUuid))].sort())
            : undefined;
        const next = freezeCompact<ContextObjectRecord>({
            ctxId: input.ctxId,
            entryInstanceId,
            ...(maskedInstanceIds ? { maskedInstanceIds } : {}),
            revision: (existing?.revision ?? 0) + 1,
            stateless,
            status: input.status ?? "active",
            uuid,
        });
        if (existing && isDeepStrictEqual(existing, { ...next, revision: existing.revision }))
            return existing;
        return this.#commit(this.#contextsById, input.ctxId, next, {
            ctxId: input.ctxId,
            instanceId: entryInstanceId,
            kind: "context",
            path: `/contexts/${input.ctxId}`,
            targetUuid: uuid,
        });
    }

    removeContext(ctxId: string): boolean {
        const ownedSecrets = this.#secretNodesByContext.get(ctxId);
        if (ownedSecrets !== undefined) {
            this.#secretNodesByContext.delete(ctxId);
            for (const secretPath of ownedSecrets) this.removeControlObject(secretPath);
        }
        const existing = this.#contextsById.get(ctxId);
        if (existing === undefined) return false;
        this.#contextsById.delete(ctxId);
        this.bumpPolicyEpoch({
            ctxId,
            instanceId: existing.entryInstanceId,
            kind: "context",
            path: `/contexts/${ctxId}`,
            removed: true,
            targetUuid: existing.uuid,
        });
        return true;
    }

    ensureStatelessContext(entryInstanceId: string): ContextObjectRecord {
        const normalizedId = normalizeUuid(entryInstanceId);
        if (!this.#instancesById.has(normalizedId))
            throw new Error(
                `Cannot materialize stateless context for unknown instance ${normalizedId}.`,
            );
        const ctxId = statelessContextIdForInstance(normalizedId);
        return (
            this.#contextsById.get(ctxId) ??
            this.upsertContext({
                ctxId,
                entryInstanceId: normalizedId,
                stateless: true,
                status: "active",
            })
        );
    }

    #commit<K, V>(
        map: Map<K, V>,
        key: K,
        value: V,
        event: Omit<ObjectRegistryChangeEvent, "epoch" | "revision">,
    ): V {
        map.set(key, value);
        if (event.kind === "control") {
            const node = this.#controlObjects.get(String(key))!;
            const path = node.path ?? node.objectId;
            if (node.nodeKind === "state") this.#emit({ ...event, path });
            else this.bumpPolicyEpoch({ ...event, path });
        } else {
            this.bumpPolicyEpoch(event);
        }
        return value;
    }

    #emit(event: Omit<ObjectRegistryChangeEvent, "epoch" | "revision">): void {
        this.#revision += 1;
        const payload = freezeCompact<ObjectRegistryChangeEvent>({
            ...event,
            epoch: this.#policyEpoch,
            revision: this.#revision,
        });
        this.#history.push(payload);
        if (this.#history.length > this.#historyLimit) this.#history.shift();
        for (const listener of [...this.#listeners])
            try {
                listener(payload);
            } catch {
                /* isolate listener failures */
            }
    }
}

export const statelessContextIdForInstance = (instanceId: string): string =>
    `stateless-${normalizeUuid(instanceId)}`;
const sorted = <T>(values: Iterable<T>, key: (v: T) => string): readonly T[] =>
    [...values].sort((a, b) => key(a).localeCompare(key(b)));
const assertSegment = (value: string, label: string): void => {
    if (!isValidSegment(value)) throw new Error(`Invalid ${label}: "${value}".`);
};
const normalizeUuid = (value: string): string => {
    const t = value.trim().toLowerCase();
    if (!isValidInstanceUuid(t)) throw new Error(`Invalid object UUID: ${value}`);
    return t;
};
