import { deriveCapabilityUuid, isValidInstanceUuid, uuidv5 } from "@portable-devshell/shared";
import {
    CONTROL_ROOT_UUID, DEVSHELL_CONTEXT_NAMESPACE, defineOwn, freezeCompact, isValidSegment,
    type ContextObjectRecord, type DevObject, type DevObjectStatus, type InstanceObjectRecord, type ObjectDefinition,
} from "./Types.js";

export type ObjectRegistryChangeKind = "capability" | "context" | "control" | "definition" | "instance" | "policy";
export interface ObjectRegistryChangeEvent { readonly ctxId?: string; readonly epoch: number; readonly instanceId?: string; readonly kind: ObjectRegistryChangeKind; readonly removed?: boolean; readonly targetUuid?: string; }
export interface UpsertInstanceObjectInput { readonly controlMounts?: Readonly<Record<string, readonly string[]>>; readonly enabled: boolean; readonly id: string; readonly name: string; readonly provider: InstanceObjectRecord["provider"]; readonly remoteAcl: readonly string[]; readonly status?: DevObjectStatus; }
export interface UpsertCapabilityObjectInput { readonly capabilityId: string; readonly definitionId: string; readonly instanceId: string; readonly status?: DevObjectStatus; }
export interface UpsertContextObjectInput { readonly ctxId: string; readonly entryInstanceId: string; readonly stateless?: boolean; readonly status?: DevObjectStatus; }

export class ObjectRegistry {
    readonly #definitions = new Map<string, ObjectDefinition>();
    readonly #controlObjects = new Map<string, DevObject>();
    readonly #instancesById = new Map<string, InstanceObjectRecord>();
    readonly #instanceIdByName = new Map<string, string>();
    readonly #capabilitiesByUuid = new Map<string, DevObject>();
    readonly #capabilitiesByInstance = new Map<string, Map<string, string>>();
    readonly #contextsById = new Map<string, ContextObjectRecord>();
    readonly #listeners = new Set<(event: ObjectRegistryChangeEvent) => void>();
    #definitionRevision = 0;
    #policyEpoch = 1;

    get definitionRevision(): number { return this.#definitionRevision; }
    get policyEpoch(): number { return this.#policyEpoch; }
    onChange(listener: (event: ObjectRegistryChangeEvent) => void): () => void { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
    getDefinition(definitionId: string): ObjectDefinition | undefined { return this.#definitions.get(definitionId); }
    getControlObject(objectId: string): DevObject | undefined { return this.#controlObjects.get(objectId); }
    listControlObjects(): readonly DevObject[] { return sorted(this.#controlObjects.values(), (o) => o.objectId); }
    getInstanceById(id: string): InstanceObjectRecord | undefined { return this.#instancesById.get(id.toLowerCase()); }
    getInstanceByName(name: string): InstanceObjectRecord | undefined { const id = this.#instanceIdByName.get(name); return id === undefined ? undefined : this.#instancesById.get(id); }
    listInstances(): readonly InstanceObjectRecord[] { return sorted(this.#instancesById.values(), (i) => i.name); }
    getStatelessContext(entryInstanceId: string): ContextObjectRecord | undefined { return this.#contextsById.get(statelessContextIdForInstance(normalizeUuid(entryInstanceId))); }
    getContext(ctxId: string): ContextObjectRecord | undefined { return this.#contextsById.get(ctxId); }
    listContexts(): readonly ContextObjectRecord[] { return sorted(this.#contextsById.values(), (c) => c.ctxId); }

    bumpPolicyEpoch(event?: Omit<ObjectRegistryChangeEvent, "epoch">): number {
        this.#policyEpoch += 1;
        this.#emit({ ctxId: event?.ctxId, instanceId: event?.instanceId, kind: event?.kind ?? "policy", removed: event?.removed || undefined, targetUuid: event?.targetUuid });
        return this.#policyEpoch;
    }

    registerDefinition(definition: ObjectDefinition): void {
        assertSegment(definition.id, "definition id");
        this.#definitions.set(definition.id, Object.freeze({ ...definition, methods: Object.freeze(definition.methods.map((m) => Object.freeze({ ...m }))) }));
        this.#definitionRevision += 1;
        this.#emit({ kind: "definition" });
    }

    unregisterDefinition(definitionId: string): boolean {
        if (!this.#definitions.delete(definitionId)) return false;
        this.#definitionRevision += 1;
        this.#emit({ kind: "definition", removed: true });
        return true;
    }

    upsertControlObject(objectId: string, definitionId: string, status: DevObjectStatus = "active"): DevObject {
        assertSegment(objectId, "control objectId");
        const uuid = deriveCapabilityUuid(CONTROL_ROOT_UUID, `control:${objectId}`);
        return this.#commit(this.#controlObjects, objectId, Object.freeze({ definitionId, kind: "control" as const, objectId, revision: (this.#controlObjects.get(objectId)?.revision ?? 0) + 1, status, uuid }), { kind: "control", targetUuid: uuid });
    }

    removeControlObject(objectId: string): boolean {
        const existing = this.#controlObjects.get(objectId);
        if (existing === undefined) return false;
        this.#controlObjects.delete(objectId);
        this.bumpPolicyEpoch({ kind: "control", removed: true, targetUuid: existing.uuid });
        return true;
    }

    upsertInstance(input: UpsertInstanceObjectInput): InstanceObjectRecord {
        const id = normalizeUuid(input.id);
        assertSegment(input.name, "instance name");
        if (input.name === "current") throw new Error('Instance name "current" is reserved.');
        const existing = this.#instancesById.get(id);
        const ownerByName = this.#instanceIdByName.get(input.name);
        if (ownerByName !== undefined && ownerByName !== id) throw new Error(`Instance name ${input.name} is already owned by ${ownerByName}.`);
        const renamed = existing !== undefined && existing.name !== input.name;
        if (renamed) this.#instanceIdByName.delete(existing.name);
        const next = freezeCompact<InstanceObjectRecord>({
            controlMounts: freezeControlMounts(input.controlMounts), enabled: input.enabled, id, name: input.name, provider: input.provider,
            remoteAcl: Object.freeze([...input.remoteAcl]), revision: (existing?.revision ?? 0) + 1, status: input.status ?? (input.enabled ? "active" : "disabled"),
        });
        this.#instanceIdByName.set(input.name, id);
        if (renamed) {
            for (const capUuid of this.#capabilitiesByInstance.get(id)?.values() ?? []) {
                const cap = this.#capabilitiesByUuid.get(capUuid);
                if (cap) this.#capabilitiesByUuid.set(capUuid, Object.freeze({ ...cap, instanceName: input.name, revision: cap.revision + 1 }));
            }
        }
        return this.#commit(this.#instancesById, id, next, { instanceId: id, kind: "instance", targetUuid: id });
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
        if (this.#instanceIdByName.get(existing.name) === normalizedId) this.#instanceIdByName.delete(existing.name);
        for (const capUuid of this.#capabilitiesByInstance.get(normalizedId)?.values() ?? []) this.#capabilitiesByUuid.delete(capUuid);
        this.#capabilitiesByInstance.delete(normalizedId);
        const statelessCtxId = statelessContextIdForInstance(normalizedId);
        if (this.#contextsById.has(statelessCtxId)) this.removeContext(statelessCtxId);
        this.bumpPolicyEpoch({ instanceId: normalizedId, kind: "instance", removed: true, targetUuid: normalizedId });
        return true;
    }

    upsertCapability(input: UpsertCapabilityObjectInput): DevObject {
        const instanceId = normalizeUuid(input.instanceId);
        assertSegment(input.capabilityId, "capabilityId");
        const instance = this.#instancesById.get(instanceId);
        if (instance === undefined) throw new Error(`Cannot register capability ${input.capabilityId} on unknown instance ${instanceId}.`);
        const uuid = deriveCapabilityUuid(instanceId, input.capabilityId);
        (this.#capabilitiesByInstance.get(instanceId) ?? this.#capabilitiesByInstance.set(instanceId, new Map()).get(instanceId)!).set(input.capabilityId, uuid);
        return this.#commit(
            this.#capabilitiesByUuid, uuid,
            Object.freeze({ definitionId: input.definitionId, instanceId, instanceName: instance.name, kind: "capability" as const, objectId: input.capabilityId, revision: (this.#capabilitiesByUuid.get(uuid)?.revision ?? 0) + 1, status: input.status ?? "active", uuid }),
            { instanceId, kind: "capability", targetUuid: uuid },
        );
    }

    setCapabilityStatus(instanceId: string, capabilityId: string, status: DevObjectStatus): DevObject | undefined {
        const normalizedId = normalizeUuid(instanceId);
        const uuid = deriveCapabilityUuid(normalizedId, capabilityId);
        const existing = this.#capabilitiesByUuid.get(uuid);
        return existing && this.#commit(this.#capabilitiesByUuid, uuid, Object.freeze({ ...existing, revision: existing.revision + 1, status }), { instanceId: normalizedId, kind: "capability", targetUuid: uuid });
    }

    removeCapability(instanceId: string, capabilityId: string): boolean {
        const normalizedId = normalizeUuid(instanceId);
        const capMap = this.#capabilitiesByInstance.get(normalizedId);
        const uuid = capMap?.get(capabilityId);
        if (uuid === undefined) return false;
        capMap!.delete(capabilityId);
        this.#capabilitiesByUuid.delete(uuid);
        this.bumpPolicyEpoch({ instanceId: normalizedId, kind: "capability", removed: true, targetUuid: uuid });
        return true;
    }

    getCapability(instanceId: string, capabilityId: string): DevObject | undefined {
        const uuid = this.#capabilitiesByInstance.get(instanceId.toLowerCase())?.get(capabilityId);
        return uuid === undefined ? undefined : this.#capabilitiesByUuid.get(uuid);
    }
    listCapabilities(instanceId: string): readonly DevObject[] {
        const capMap = this.#capabilitiesByInstance.get(instanceId.toLowerCase());
        return capMap ? sorted([...capMap.values()].map((u) => this.#capabilitiesByUuid.get(u)).filter((e): e is DevObject => e !== undefined), (c) => c.objectId) : [];
    }

    upsertContext(input: UpsertContextObjectInput): ContextObjectRecord {
        assertSegment(input.ctxId, "ctxId");
        const entryInstanceId = normalizeUuid(input.entryInstanceId);
        const existing = this.#contextsById.get(input.ctxId);
        const stateless = input.stateless === true;
        if (existing !== undefined) {
            if (existing.entryInstanceId !== entryInstanceId) throw new Error(`Cannot change immutable entryInstanceId for context "${input.ctxId}" from ${existing.entryInstanceId} to ${entryInstanceId}.`);
            if (existing.stateless !== stateless) throw new Error(`Cannot change immutable stateless mode for context "${input.ctxId}".`);
        }
        const uuid = uuidv5(DEVSHELL_CONTEXT_NAMESPACE, input.ctxId);
        return this.#commit(
            this.#contextsById, input.ctxId,
            Object.freeze({ ctxId: input.ctxId, entryInstanceId, revision: (existing?.revision ?? 0) + 1, stateless, status: input.status ?? "active", uuid }),
            { ctxId: input.ctxId, instanceId: entryInstanceId, kind: "context", targetUuid: uuid },
        );
    }

    removeContext(ctxId: string): boolean {
        const existing = this.#contextsById.get(ctxId);
        if (existing === undefined) return false;
        this.#contextsById.delete(ctxId);
        this.bumpPolicyEpoch({ ctxId, instanceId: existing.entryInstanceId, kind: "context", removed: true, targetUuid: existing.uuid });
        return true;
    }

    ensureStatelessContext(entryInstanceId: string): ContextObjectRecord {
        const normalizedId = normalizeUuid(entryInstanceId);
        if (!this.#instancesById.has(normalizedId)) throw new Error(`Cannot materialize stateless context for unknown instance ${normalizedId}.`);
        const ctxId = statelessContextIdForInstance(normalizedId);
        return this.#contextsById.get(ctxId) ?? this.upsertContext({ ctxId, entryInstanceId: normalizedId, stateless: true, status: "active" });
    }

    #commit<K, V>(map: Map<K, V>, key: K, value: V, event: Omit<ObjectRegistryChangeEvent, "epoch">): V { map.set(key, value); this.bumpPolicyEpoch(event); return value; }
    #emit(event: Omit<ObjectRegistryChangeEvent, "epoch">): void {
        const payload = freezeCompact<ObjectRegistryChangeEvent>({ ...event, epoch: this.#policyEpoch });
        for (const listener of [...this.#listeners]) try { listener(payload); } catch { /* isolate listener failures */ }
    }
}

export const statelessContextIdForInstance = (instanceId: string): string => `stateless-${normalizeUuid(instanceId)}`;
const sorted = <T>(values: Iterable<T>, key: (v: T) => string): readonly T[] => [...values].sort((a, b) => key(a).localeCompare(key(b)));
const assertSegment = (value: string, label: string): void => { if (!isValidSegment(value)) throw new Error(`Invalid ${label}: "${value}".`); };
const normalizeUuid = (value: string): string => { const t = value.trim().toLowerCase(); if (!isValidInstanceUuid(t)) throw new Error(`Invalid object UUID: ${value}`); return t; };

function freezeControlMounts(source?: Readonly<Record<string, readonly string[]>>): Readonly<Record<string, readonly string[]>> | undefined {
    const entries = source ? Object.entries(source) : [];
    if (entries.length === 0) return undefined;
    const out = Object.create(null) as Record<string, readonly string[]>;
    for (const [objectId, methods] of entries) {
        if (objectId === "contexts") throw new Error('Control mount "contexts" cannot be delegated into Context spaces.');
        assertSegment(objectId, "control mount objectId");
        defineOwn(out, objectId, Object.freeze([...new Set(methods)]));
    }
    return Object.freeze(out);
}
