import {
    deriveCapabilityUuid,
    isValidInstanceUuid,
    uuidv5,
} from "@portable-devshell/shared";

import {
    CONTROL_ROOT_UUID,
    DEVSHELL_CONTEXT_NAMESPACE,
    type ContextObjectRecord,
    type DevObject,
    type DevObjectStatus,
    type InstanceObjectRecord,
    type ObjectDefinition,
} from "./Types.js";

export type ObjectRegistryChangeKind =
    | "capability"
    | "context"
    | "control"
    | "definition"
    | "instance"
    | "policy";

export interface ObjectRegistryChangeEvent {
    readonly ctxId?: string;
    readonly epoch: number;
    readonly instanceId?: string;
    readonly kind: ObjectRegistryChangeKind;
    readonly removed?: boolean;
    readonly targetUuid?: string;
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
    readonly stateless?: boolean;
    readonly status?: DevObjectStatus;
}

/**
 * Authoritative registry of structural DevShell objects:
 * - global ObjectDefinitions (instance-independent, driving Lark CFG)
 * - Control singleton objects (`/control/*`)
 * - Instance bundles keyed by stable UUID (with name index supporting rename)
 * - Instance capabilities keyed by deterministic `uuidv5(instanceUuid, capabilityId)`
 * - Context objects (`/contexts/<ctxId>` and `/context`)
 */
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

    get definitionRevision(): number {
        return this.#definitionRevision;
    }

    get policyEpoch(): number {
        return this.#policyEpoch;
    }

    onChange(listener: (event: ObjectRegistryChangeEvent) => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    bumpPolicyEpoch(event?: Omit<ObjectRegistryChangeEvent, "epoch">): number {
        this.#policyEpoch += 1;
        this.#emit({
            kind: event?.kind ?? "policy",
            ...(event?.ctxId === undefined ? {} : { ctxId: event.ctxId }),
            ...(event?.instanceId === undefined
                ? {}
                : { instanceId: event.instanceId }),
            ...(event?.removed === true ? { removed: true } : {}),
            ...(event?.targetUuid === undefined
                ? {}
                : { targetUuid: event.targetUuid }),
        });
        return this.#policyEpoch;
    }

    // --- Global Object Definitions (instance- and policy-independent) ---

    registerDefinition(definition: ObjectDefinition): void {
        assertSegment(definition.id, "definition id");
        const frozen: ObjectDefinition = Object.freeze({
            ...definition,
            methods: Object.freeze(
                definition.methods.map((method) => Object.freeze({ ...method })),
            ),
        });
        this.#definitions.set(definition.id, frozen);
        this.#definitionRevision += 1;
        this.#emit({ kind: "definition" });
    }

    unregisterDefinition(definitionId: string): boolean {
        if (!this.#definitions.delete(definitionId)) return false;
        this.#definitionRevision += 1;
        this.#emit({ kind: "definition", removed: true });
        return true;
    }

    getDefinition(definitionId: string): ObjectDefinition | undefined {
        return this.#definitions.get(definitionId);
    }

    listDefinitions(): readonly ObjectDefinition[] {
        return [...this.#definitions.values()].sort((left, right) =>
            left.id.localeCompare(right.id),
        );
    }

    // --- Control Singleton Objects (`/control/*`) ---

    upsertControlObject(
        objectId: string,
        definitionId: string,
        status: DevObjectStatus = "active",
    ): DevObject {
        assertSegment(objectId, "control objectId");
        const existing = this.#controlObjects.get(objectId);
        const uuid = deriveCapabilityUuid(CONTROL_ROOT_UUID, `control:${objectId}`);
        const next: DevObject = Object.freeze({
            definitionId,
            kind: "control",
            objectId,
            revision: (existing?.revision ?? 0) + 1,
            status,
            uuid,
        });
        this.#controlObjects.set(objectId, next);
        this.#policyEpoch += 1;
        this.#emit({ kind: "control", targetUuid: uuid });
        return next;
    }

    getControlObject(objectId: string): DevObject | undefined {
        return this.#controlObjects.get(objectId);
    }

    listControlObjects(): readonly DevObject[] {
        return [...this.#controlObjects.values()].sort((left, right) =>
            left.objectId.localeCompare(right.objectId),
        );
    }

    // --- Instance Bundles (UUID-keyed, rename-safe) ---

    upsertInstance(input: UpsertInstanceObjectInput): InstanceObjectRecord {
        const id = normalizeUuid(input.id);
        assertSegment(input.name, "instance name");
        if (input.name === "current") {
            throw new Error('Instance name "current" is reserved.');
        }
        const existingById = this.#instancesById.get(id);
        const existingIdForName = this.#instanceIdByName.get(input.name);
        if (existingIdForName !== undefined && existingIdForName !== id) {
            throw new Error(
                `Instance name ${input.name} is already owned by ${existingIdForName}.`,
            );
        }

        if (existingById !== undefined && existingById.name !== input.name) {
            this.#instanceIdByName.delete(existingById.name);
        }

        const status: DevObjectStatus =
            input.status ?? (input.enabled ? "active" : "disabled");
        const controlMounts = freezeControlMounts(input.controlMounts);
        const next: InstanceObjectRecord = Object.freeze({
            ...(controlMounts === undefined ? {} : { controlMounts }),
            enabled: input.enabled,
            id,
            name: input.name,
            provider: input.provider,
            remoteAcl: Object.freeze([...input.remoteAcl]),
            revision: (existingById?.revision ?? 0) + 1,
            status,
        });
        this.#instancesById.set(id, next);
        this.#instanceIdByName.set(input.name, id);

        if (existingById !== undefined && existingById.name !== input.name) {
            const capMap = this.#capabilitiesByInstance.get(id);
            if (capMap !== undefined) {
                for (const capUuid of capMap.values()) {
                    const cap = this.#capabilitiesByUuid.get(capUuid);
                    if (cap === undefined) continue;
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
        }

        this.#policyEpoch += 1;
        this.#emit({ instanceId: id, kind: "instance", targetUuid: id });
        return next;
    }

    renameInstance(id: string, newName: string): InstanceObjectRecord {
        const normalizedId = normalizeUuid(id);
        const existing = this.#instancesById.get(normalizedId);
        if (existing === undefined) {
            throw new Error(`Instance ${normalizedId} does not exist.`);
        }
        return this.upsertInstance({
            ...(existing.controlMounts === undefined
                ? {}
                : { controlMounts: existing.controlMounts }),
            enabled: existing.enabled,
            id: existing.id,
            name: newName,
            provider: existing.provider,
            remoteAcl: existing.remoteAcl,
            status: existing.status,
        });
    }

    removeInstance(id: string): boolean {
        const normalizedId = normalizeUuid(id);
        const existing = this.#instancesById.get(normalizedId);
        if (existing === undefined) return false;
        this.#instancesById.delete(normalizedId);
        if (this.#instanceIdByName.get(existing.name) === normalizedId) {
            this.#instanceIdByName.delete(existing.name);
        }
        const capMap = this.#capabilitiesByInstance.get(normalizedId);
        if (capMap !== undefined) {
            for (const capUuid of capMap.values()) {
                this.#capabilitiesByUuid.delete(capUuid);
            }
            this.#capabilitiesByInstance.delete(normalizedId);
        }
        this.#policyEpoch += 1;
        this.#emit({
            instanceId: normalizedId,
            kind: "instance",
            removed: true,
            targetUuid: normalizedId,
        });
        return true;
    }

    getInstanceById(id: string): InstanceObjectRecord | undefined {
        return this.#instancesById.get(id.toLowerCase());
    }

    getInstanceByName(name: string): InstanceObjectRecord | undefined {
        const id = this.#instanceIdByName.get(name);
        return id === undefined ? undefined : this.#instancesById.get(id);
    }

    listInstances(): readonly InstanceObjectRecord[] {
        return [...this.#instancesById.values()].sort((left, right) =>
            left.name.localeCompare(right.name),
        );
    }

    // --- Instance Capability Objects (`uuidv5(instanceUuid, capabilityId)`) ---

    upsertCapability(input: UpsertCapabilityObjectInput): DevObject {
        const instanceId = normalizeUuid(input.instanceId);
        assertSegment(input.capabilityId, "capabilityId");
        const instance = this.#instancesById.get(instanceId);
        if (instance === undefined) {
            throw new Error(
                `Cannot register capability ${input.capabilityId} on unknown instance ${instanceId}.`,
            );
        }
        const uuid = deriveCapabilityUuid(instanceId, input.capabilityId);
        const existing = this.#capabilitiesByUuid.get(uuid);
        const next: DevObject = Object.freeze({
            definitionId: input.definitionId,
            instanceId,
            instanceName: instance.name,
            kind: "capability",
            objectId: input.capabilityId,
            revision: (existing?.revision ?? 0) + 1,
            status: input.status ?? "active",
            uuid,
        });
        this.#capabilitiesByUuid.set(uuid, next);
        let capMap = this.#capabilitiesByInstance.get(instanceId);
        if (capMap === undefined) {
            capMap = new Map();
            this.#capabilitiesByInstance.set(instanceId, capMap);
        }
        capMap.set(input.capabilityId, uuid);
        this.#policyEpoch += 1;
        this.#emit({ instanceId, kind: "capability", targetUuid: uuid });
        return next;
    }

    setCapabilityStatus(
        instanceId: string,
        capabilityId: string,
        status: DevObjectStatus,
    ): DevObject | undefined {
        const normalizedId = normalizeUuid(instanceId);
        const uuid = deriveCapabilityUuid(normalizedId, capabilityId);
        const existing = this.#capabilitiesByUuid.get(uuid);
        if (existing === undefined) return undefined;
        const next: DevObject = Object.freeze({
            ...existing,
            revision: existing.revision + 1,
            status,
        });
        this.#capabilitiesByUuid.set(uuid, next);
        this.#policyEpoch += 1;
        this.#emit({
            instanceId: normalizedId,
            kind: "capability",
            targetUuid: uuid,
        });
        return next;
    }

    removeCapability(instanceId: string, capabilityId: string): boolean {
        const normalizedId = normalizeUuid(instanceId);
        const capMap = this.#capabilitiesByInstance.get(normalizedId);
        const uuid = capMap?.get(capabilityId);
        if (uuid === undefined) return false;
        capMap!.delete(capabilityId);
        this.#capabilitiesByUuid.delete(uuid);
        this.#policyEpoch += 1;
        this.#emit({
            instanceId: normalizedId,
            kind: "capability",
            removed: true,
            targetUuid: uuid,
        });
        return true;
    }

    getCapability(
        instanceId: string,
        capabilityId: string,
    ): DevObject | undefined {
        const uuid = this.#capabilitiesByInstance
            .get(instanceId.toLowerCase())
            ?.get(capabilityId);
        return uuid === undefined ? undefined : this.#capabilitiesByUuid.get(uuid);
    }

    getCapabilityByUuid(uuid: string): DevObject | undefined {
        return this.#capabilitiesByUuid.get(uuid.toLowerCase());
    }

    listCapabilities(instanceId: string): readonly DevObject[] {
        const capMap = this.#capabilitiesByInstance.get(instanceId.toLowerCase());
        if (capMap === undefined) return [];
        const list: DevObject[] = [];
        for (const uuid of capMap.values()) {
            const entry = this.#capabilitiesByUuid.get(uuid);
            if (entry !== undefined) list.push(entry);
        }
        return list.sort((left, right) =>
            left.objectId.localeCompare(right.objectId),
        );
    }

    // --- Context Objects ---

    upsertContext(input: UpsertContextObjectInput): ContextObjectRecord {
        assertSegment(input.ctxId, "ctxId");
        const entryInstanceId = normalizeUuid(input.entryInstanceId);
        const existing = this.#contextsById.get(input.ctxId);
        const stateless = input.stateless === true;
        if (existing !== undefined) {
            if (existing.entryInstanceId !== entryInstanceId) {
                throw new Error(
                    `Cannot change immutable entryInstanceId for context "${input.ctxId}" from ${existing.entryInstanceId} to ${entryInstanceId}.`,
                );
            }
            if (existing.stateless !== stateless) {
                throw new Error(
                    `Cannot change immutable stateless mode for context "${input.ctxId}".`,
                );
            }
        }
        const uuid = uuidv5(DEVSHELL_CONTEXT_NAMESPACE, input.ctxId);
        const next: ContextObjectRecord = Object.freeze({
            ctxId: input.ctxId,
            entryInstanceId,
            revision: (existing?.revision ?? 0) + 1,
            stateless,
            status: input.status ?? "active",
            uuid,
        });
        this.#contextsById.set(input.ctxId, next);
        this.#policyEpoch += 1;
        this.#emit({
            ctxId: input.ctxId,
            instanceId: entryInstanceId,
            kind: "context",
            targetUuid: uuid,
        });
        return next;
    }

    removeContext(ctxId: string): boolean {
        const existing = this.#contextsById.get(ctxId);
        if (existing === undefined) return false;
        this.#contextsById.delete(ctxId);
        this.#policyEpoch += 1;
        this.#emit({
            ctxId,
            instanceId: existing.entryInstanceId,
            kind: "context",
            removed: true,
            targetUuid: existing.uuid,
        });
        return true;
    }

    getContext(ctxId: string): ContextObjectRecord | undefined {
        return this.#contextsById.get(ctxId);
    }

    listContexts(): readonly ContextObjectRecord[] {
        return [...this.#contextsById.values()].sort((left, right) =>
            left.ctxId.localeCompare(right.ctxId),
        );
    }

    /** Look up any registered object by its stable UUID. */
    getByUuid(
        uuid: string,
    ): DevObject | InstanceObjectRecord | ContextObjectRecord | undefined {
        const normalized = uuid.toLowerCase();
        const instance = this.#instancesById.get(normalized);
        if (instance !== undefined) return instance;
        const capability = this.#capabilitiesByUuid.get(normalized);
        if (capability !== undefined) return capability;
        for (const control of this.#controlObjects.values()) {
            if (control.uuid === normalized) return control;
        }
        for (const context of this.#contextsById.values()) {
            if (context.uuid === normalized) return context;
        }
        return undefined;
    }

    #emit(event: Omit<ObjectRegistryChangeEvent, "epoch">): void {
        const payload: ObjectRegistryChangeEvent = Object.freeze({
            ...event,
            epoch: this.#policyEpoch,
        });
        for (const listener of [...this.#listeners]) {
            try {
                listener(payload);
            } catch {
                // Keep registry mutations isolated from listener failures.
            }
        }
    }
}

function freezeControlMounts(
    source: Readonly<Record<string, readonly string[]>> | undefined,
): Readonly<Record<string, readonly string[]>> | undefined {
    if (source === undefined) return undefined;
    const out = Object.create(null) as Record<string, readonly string[]>;
    let count = 0;
    for (const [objectId, methods] of Object.entries(source)) {
        if (objectId === "contexts") {
            throw new Error(
                'Control mount "contexts" cannot be delegated into Context spaces.',
            );
        }
        assertSegment(objectId, "control mount objectId");
        Object.defineProperty(out, objectId, {
            configurable: false,
            enumerable: true,
            value: Object.freeze([...new Set(methods)]),
            writable: false,
        });
        count += 1;
    }
    return count === 0 ? undefined : Object.freeze(out);
}

function normalizeUuid(value: string): string {
    const trimmed = value.trim().toLowerCase();
    if (!isValidInstanceUuid(trimmed)) {
        throw new Error(`Invalid object UUID: ${value}`);
    }
    return trimmed;
}

function assertSegment(value: string, label: string): void {
    if (
        value.length === 0 ||
        value.trim() !== value ||
        value === "." ||
        value === ".." ||
        value.includes("/") ||
        value.includes("\\") ||
        value.includes("\0")
    ) {
        throw new Error(`Invalid ${label}: "${value}".`);
    }
}
