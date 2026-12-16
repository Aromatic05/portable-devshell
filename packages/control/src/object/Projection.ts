import { isRemoteInstanceAllowed, isValidInstanceUuid, type JsonValue } from "@portable-devshell/shared";

import type { ObjectRegistry, ObjectRegistryChangeEvent } from "./Registry.js";
import {
    ObjectError, compact, defineOwn, freezeCompact, intersectCapabilityPermissions, isValidSegment,
    type AuthDecisionLayer, type BundlePermission, type CapabilityPermission, type ContextObjectRecord,
    type DevObject, type EffectiveSpace, type InstanceObjectRecord, type ObjectErrorCode, type ObjectRef,
} from "./Types.js";

const VALID_ALIAS_PATTERN = /^[a-zA-Z0-9._-]+$/u;

export interface ProjectedCapabilityMount { readonly capability: DevObject; readonly capabilityRefId?: string; readonly disabledMaintenanceFacet: boolean; readonly path: string; readonly permission?: CapabilityPermission; }
export interface ProjectedInstanceMount { readonly aliases: readonly string[]; readonly bundleDisabledMaintenanceFacet: boolean; readonly bundleMountable: boolean; readonly bundlePermission?: BundlePermission; readonly bundleRefId?: string; readonly capabilities: ReadonlyMap<string, ProjectedCapabilityMount>; readonly instance: InstanceObjectRecord; readonly path: string; readonly workspace?: string; }
export interface ProjectedControlMount { readonly controlRefId?: string; readonly object: DevObject; readonly permission?: CapabilityPermission; }
export interface ProjectedContextMount { readonly context: ContextObjectRecord; readonly disabledMaintenanceFacet: boolean; readonly path: string; }
export interface ProjectedSpaceView {
    readonly authoritativeStateless: boolean;
    readonly contextActive: boolean;
    readonly controlObjects: ReadonlyMap<string, ProjectedControlMount>;
    readonly contexts: ReadonlyMap<string, ProjectedContextMount>;
    readonly epoch: number;
    readonly instancesByAlias: ReadonlyMap<string, ProjectedInstanceMount>;
    readonly instancesById: ReadonlyMap<string, ProjectedInstanceMount>;
    readonly instancesByName: ReadonlyMap<string, ProjectedInstanceMount>;
    readonly maskedInstanceIds: ReadonlySet<string>;
    readonly selfContext?: ContextObjectRecord;
    readonly space: EffectiveSpace;
    readonly spaceKey: string;
}

type StoredRef<K extends ObjectRef["kind"]> = { readonly ref: Extract<ObjectRef, { kind: K }>; readonly refId: string };
interface ContextRefState { readonly bindBundles: Map<string, StoredRef<"bind-bundle">>; readonly bindCapabilities: Map<string, StoredRef<"bind-capability">>; readonly bindControls: Map<string, StoredRef<"bind-control">>; readonly masks: Set<string>; }

export class SpaceProjection {
    readonly #registry: ObjectRegistry;
    readonly #refsByContext = new Map<string, ContextRefState>();
    readonly #reverseInstanceIndex = new Map<string, Set<string>>();
    readonly #cache = new Map<string, ProjectedSpaceView>();
    readonly #unsubscribe: () => void;
    #refSeq = 0;

    constructor(registry: ObjectRegistry) {
        this.#registry = registry;
        this.#unsubscribe = this.#registry.onChange((event) => this.#handleRegistryChange(event));
    }

    dispose(): void { this.#unsubscribe(); this.#cache.clear(); }

    referencingContexts(instanceId: string): readonly string[] {
        const set = this.#reverseInstanceIndex.get(instanceId.trim().toLowerCase());
        return set === undefined ? [] : [...set].sort();
    }

    listRefs(ctxId: string): readonly ObjectRef[] {
        const s = this.#refsByContext.get(ctxId);
        if (s === undefined) return [];
        return [
            ...[...s.masks].map((targetInstanceId): ObjectRef => ({ kind: "mask", targetInstanceId })),
            ...[...s.bindBundles.values(), ...s.bindCapabilities.values(), ...s.bindControls.values()].map((e) => e.ref),
        ];
    }

    isMasked(ctxId: string, targetInstanceId: string): boolean {
        return this.#refsByContext.get(ctxId)?.masks.has(targetInstanceId.trim().toLowerCase()) === true;
    }

    resolveBoundAlias(ctxId: string, alias: string): string | undefined {
        for (const stored of this.#refsByContext.get(ctxId)?.bindBundles.values() ?? []) {
            if (stored.ref.alias === alias) return stored.ref.targetInstanceId;
        }
        return undefined;
    }

    setRef(ctxId: string, ref: ObjectRef, options?: { readonly expectedEntryInstanceId?: string }): string | undefined {
        this.#assertMutableContext(ctxId, options?.expectedEntryInstanceId);
        const state = this.#ensureContextState(ctxId);

        if (ref.kind === "bind-control") {
            assertValidSegmentOrThrow(ref.objectId);
            if (ref.objectId === "contexts") throw objErr("object.invalidTarget", "space", 'Control object "contexts" cannot be mounted into a Context space.', { ctxId, objectId: ref.objectId });
            const refId = `ref-${++this.#refSeq}`;
            const frozenRef = freezeCompact<Extract<ObjectRef, { kind: "bind-control" }>>({
                createdAt: ref.createdAt, kind: "bind-control", objectId: ref.objectId, permission: freezeCapabilityPermission(ref.permission),
            });
            state.bindControls.set(ref.objectId, Object.freeze({ ref: frozenRef, refId }));
            this.#commitPolicyChange(ctxId);
            return refId;
        }

        const targetId = assertValidTargetUuid(ref.targetInstanceId);
        if (ref.kind === "mask") {
            const alreadyMasked = state.masks.has(targetId);
            const removedBundle = state.bindBundles.delete(targetId);
            const removedCaps = deleteInstanceCapabilities(state, targetId);
            state.masks.add(targetId);
            this.#addReverseIndex(targetId, ctxId);
            if (!alreadyMasked || removedBundle || removedCaps) {
                this.#commitPolicyChange(ctxId, targetId);
            }
            return undefined;
        }
        if (state.masks.has(targetId)) {
            throw objErr("object.permissionDenied", "mask", `Instance ${targetId} is permanently masked in context ${ctxId}.`, { ctxId, targetInstanceId: targetId });
        }

        const refId = `ref-${++this.#refSeq}`;
        if (ref.kind === "bind-bundle") {
            if (ref.alias !== undefined) this.#assertValidAlias(ctxId, targetId, ref.alias, state);
            const frozenRef = freezeCompact<Extract<ObjectRef, { kind: "bind-bundle" }>>({
                alias: ref.alias, createdAt: ref.createdAt, kind: "bind-bundle",
                permission: ref.permission ? freezeBundlePermission(ref.permission) : undefined, targetInstanceId: targetId, workspace: ref.workspace,
            });
            state.bindBundles.set(targetId, Object.freeze({ ref: frozenRef, refId }));
        } else {
            assertValidSegmentOrThrow(ref.capabilityId);
            const frozenRef = freezeCompact<Extract<ObjectRef, { kind: "bind-capability" }>>({
                capabilityId: ref.capabilityId, createdAt: ref.createdAt, kind: "bind-capability",
                permission: ref.permission ? freezeCapabilityPermission(ref.permission) : undefined, targetInstanceId: targetId,
            });
            state.bindCapabilities.set(`${targetId}:${ref.capabilityId}`, Object.freeze({ ref: frozenRef, refId }));
        }
        this.#addReverseIndex(targetId, ctxId);
        this.#commitPolicyChange(ctxId, targetId);
        return refId;
    }

    maskInstance(ctxId: string, targetInstanceId: string, options?: { readonly expectedEntryInstanceId?: string }): void {
        this.setRef(ctxId, { kind: "mask", targetInstanceId }, options);
    }

    removeBinding(ctxId: string, targetInstanceId: string, capabilityId?: string, options?: { readonly expectedEntryInstanceId?: string }): boolean {
        this.#assertMutableContext(ctxId, options?.expectedEntryInstanceId);
        const targetId = assertValidTargetUuid(targetInstanceId);
        const state = this.#refsByContext.get(ctxId);
        if (state === undefined) return false;
        const removed = capabilityId === undefined ? state.bindBundles.delete(targetId) : state.bindCapabilities.delete(`${targetId}:${capabilityId}`);
        if (removed) {
            const stillRef = state.masks.has(targetId) || state.bindBundles.has(targetId) || [...state.bindCapabilities.values()].some((s) => s.ref.targetInstanceId === targetId);
            if (!stillRef) this.#removeReverseIndex(targetId, ctxId);
            this.#commitPolicyChange(ctxId, targetId);
        }
        return removed;
    }

    removeControlBinding(ctxId: string, objectId: string, options?: { readonly expectedEntryInstanceId?: string }): boolean {
        this.#assertMutableContext(ctxId, options?.expectedEntryInstanceId);
        assertValidSegmentOrThrow(objectId);
        const removed = this.#refsByContext.get(ctxId)?.bindControls.delete(objectId) === true;
        if (removed) this.#commitPolicyChange(ctxId);
        return removed;
    }

    clearContext(ctxId: string): void {
        const hadState = this.#clearContextInternal(ctxId);
        this.#invalidateContextCache(ctxId);
        if (hadState) this.#registry.bumpPolicyEpoch({ ctxId, kind: "context" });
    }

    project(space: EffectiveSpace): ProjectedSpaceView {
        const key = space.kind === "root" ? "root" : contextCacheKey(space);
        const cached = this.#cache.get(key);
        if (cached !== undefined) return cached;
        const computed = space.kind === "root" ? this.#projectRoot(space) : this.#projectContext(space);
        if (space.kind === "root" || computed.contextActive) this.#cache.set(key, computed);
        return computed;
    }

    #projectRoot(space: Extract<EffectiveSpace, { kind: "root" }>): ProjectedSpaceView {
        const controlObjects = new Map<string, ProjectedControlMount>();
        for (const obj of this.#registry.listControlObjects()) if (obj.status === "active") controlObjects.set(obj.objectId, { object: obj });
        const ctxMaint = hasMaintenanceMethod(this.#registry.getDefinition("context"));
        const contexts = new Map<string, ProjectedContextMount>();
        for (const ctx of this.#registry.listContexts()) {
            if (ctx.status === "removed" || ctx.status === "stopped") continue;
            const disabled = ctx.status === "disabled";
            if (!disabled || ctxMaint) contexts.set(ctx.ctxId, { context: ctx, disabledMaintenanceFacet: disabled, path: `/contexts/${ctx.ctxId}` });
        }
        const instancesById = new Map<string, ProjectedInstanceMount>();
        const instancesByName = new Map<string, ProjectedInstanceMount>();
        const bundleMaint = hasMaintenanceMethod(this.#registry.getDefinition("instance-bundle"));
        for (const instance of this.#registry.listInstances()) {
            if (instance.status === "removed") continue;
            const inactive = !instance.enabled || instance.status !== "active";
            const capabilities = new Map<string, ProjectedCapabilityMount>();
            for (const cap of this.#registry.listCapabilities(instance.id)) {
                if (cap.status === "removed") continue;
                const capInactive = inactive || cap.status !== "active";
                if (capInactive && !hasMaintenanceMethod(this.#registry.getDefinition(cap.definitionId))) continue;
                capabilities.set(cap.objectId, { capability: cap, disabledMaintenanceFacet: capInactive, path: `/instances/${instance.name}/${cap.objectId}` });
            }
            const mount: ProjectedInstanceMount = {
                aliases: [], bundleDisabledMaintenanceFacet: inactive && bundleMaint,
                bundleMountable: !inactive || bundleMaint, capabilities, instance, path: `/instances/${instance.name}`,
            };
            instancesById.set(instance.id, mount);
            instancesByName.set(instance.name, mount);
        }
        return {
            authoritativeStateless: false, contextActive: true, controlObjects, contexts, epoch: this.#registry.policyEpoch,
            instancesByAlias: new Map(), instancesById, instancesByName, maskedInstanceIds: new Set(), space, spaceKey: "root",
        };
    }

    #projectContext(space: Extract<EffectiveSpace, { kind: "context" }>): ProjectedSpaceView {
        const contextRecord = this.#registry.getContext(space.ctxId);
        const refState = this.#refsByContext.get(space.ctxId);
        const maskedInstanceIds = new Set<string>(refState?.masks ?? []);
        const normalizedEntryId = space.entryInstanceId.trim().toLowerCase();
        const synthesizedStateless =
            contextRecord === undefined &&
            space.stateless === true &&
            space.ctxId === `stateless-${normalizedEntryId}`;
        const entryInstance =
            (contextRecord?.status === "active" && contextRecord.entryInstanceId === normalizedEntryId) ||
            synthesizedStateless
                ? this.#registry.getInstanceById(normalizedEntryId)
                : undefined;
        const contextActive = entryInstance !== undefined && entryInstance.enabled && entryInstance.status === "active";
        const authoritativeStateless = contextRecord?.stateless === true || space.stateless === true;

        const instancesById = new Map<string, ProjectedInstanceMount>();
        const instancesByName = new Map<string, ProjectedInstanceMount>();
        const instancesByAlias = new Map<string, ProjectedInstanceMount>();
        const controlObjects = new Map<string, ProjectedControlMount>();

        if (contextActive && entryInstance !== undefined) {
            const allInstances = this.#registry.listInstances();
            const allNames = new Set(allInstances.map((e) => e.name));
            for (const candidate of allInstances) {
                if (!candidate.enabled || candidate.status !== "active" || maskedInstanceIds.has(candidate.id)) continue;
                const isSelf = candidate.id === entryInstance.id;
                if (!isSelf && !isRemoteInstanceAllowed(entryInstance.name, candidate.name, entryInstance.remoteAcl)) continue;
                const storedBundle = refState?.bindBundles.get(candidate.id);
                const bundlePermission = storedBundle?.ref.permission;
                const capabilities = new Map<string, ProjectedCapabilityMount>();
                for (const cap of this.#registry.listCapabilities(candidate.id)) {
                    if (cap.status !== "active" || !isCapabilityAllowedByBundle(cap.objectId, bundlePermission)) continue;
                    const storedCap = refState?.bindCapabilities.get(`${candidate.id}:${cap.objectId}`);
                    capabilities.set(cap.objectId, compact<ProjectedCapabilityMount>({
                        capability: cap, capabilityRefId: storedCap?.refId, disabledMaintenanceFacet: false,
                        path: `/instances/${candidate.name}/${cap.objectId}`, permission: storedCap?.ref.permission,
                    }));
                }
                const aliases: string[] = [];
                if (isSelf && !allNames.has("current")) aliases.push("current");
                const userAlias = storedBundle?.ref.alias;
                if (userAlias && userAlias !== "current" && userAlias !== candidate.name && !allNames.has(userAlias)) aliases.push(userAlias);
                const mount = compact<ProjectedInstanceMount>({
                    aliases, bundleDisabledMaintenanceFacet: false, bundleMountable: true, bundlePermission,
                    bundleRefId: storedBundle?.refId, capabilities, instance: candidate, path: `/instances/${candidate.name}`,
                    workspace: !authoritativeStateless ? storedBundle?.ref.workspace : undefined,
                });
                instancesById.set(candidate.id, mount);
                instancesByName.set(candidate.name, mount);
                for (const alias of aliases) if (alias !== "current" || isSelf) instancesByAlias.set(alias, mount);
            }
            for (const objectId of Object.keys(entryInstance.controlMounts ?? {})) {
                if (objectId === "contexts") continue;
                const live = this.#registry.getControlObject(objectId);
                const ruleMethods = entryInstance.controlMounts && Object.hasOwn(entryInstance.controlMounts, objectId)
                    ? entryInstance.controlMounts[objectId] : undefined;
                if (live?.status !== "active" || ruleMethods === undefined) continue;
                const rulePerm: CapabilityPermission = Object.freeze({ allowedMethods: Object.freeze([...ruleMethods]) });
                const storedControl = refState?.bindControls.get(objectId);
                const effectivePerm = storedControl ? intersectCapabilityPermissions(rulePerm, storedControl.ref.permission) : rulePerm;
                if (!effectivePerm || effectivePerm.allowedMethods?.length === 0) continue;
                controlObjects.set(objectId, compact<ProjectedControlMount>({ controlRefId: storedControl?.refId, object: live, permission: effectivePerm }));
            }
        }
        return compact<ProjectedSpaceView>({
            authoritativeStateless, contextActive, controlObjects, contexts: new Map(), epoch: this.#registry.policyEpoch,
            instancesByAlias, instancesById, instancesByName, maskedInstanceIds,
            selfContext: !authoritativeStateless && contextActive ? contextRecord : undefined,
            space, spaceKey: `context:${space.ctxId}:${normalizedEntryId}`,
        });
    }

    #assertMutableContext(ctxId: string, expectedEntryInstanceId?: string): void {
        const deny = (msg: string): never => { throw objErr("object.permissionDenied", "space", msg, { ctxId }); };
        const record = this.#registry.getContext(ctxId);
        if (record?.status !== "active") deny(`Context ${ctxId} is not active and cannot be modified.`);
        if (expectedEntryInstanceId !== undefined && record!.entryInstanceId !== expectedEntryInstanceId.trim().toLowerCase()) {
            deny(`Context ${ctxId} does not belong to entry instance ${expectedEntryInstanceId}.`);
        }
        const entry = this.#registry.getInstanceById(record!.entryInstanceId);
        if (!entry || !entry.enabled || entry.status !== "active") deny(`Entry instance for context ${ctxId} is inactive.`);
        if (record!.stateless) deny(`Stateless context ${ctxId} is frozen and cannot be modified.`);
    }

    #assertValidAlias(ctxId: string, targetId: string, alias: string, state: ContextRefState): void {
        const bad = (msg: string): never => { throw objErr("object.invalidTarget", "path", msg, { alias, ctxId }); };
        if (alias.length === 0 || alias === "." || alias === ".." || !VALID_ALIAS_PATTERN.test(alias)) bad(`Invalid instance alias "${alias}".`);
        if (alias === "current") bad('Alias "current" is reserved for the entry instance.');
        if (this.#registry.getInstanceByName(alias) !== undefined) bad(`Alias "${alias}" conflicts with an existing instance name.`);
        for (const [otherTarget, otherStored] of state.bindBundles.entries()) {
            if (otherTarget !== targetId && otherStored.ref.alias === alias) bad(`Alias "${alias}" is already bound to another instance in context ${ctxId}.`);
        }
    }

    #commitPolicyChange(ctxId: string, instanceId?: string): void {
        this.#invalidateContextCache(ctxId);
        this.#registry.bumpPolicyEpoch({ ctxId, instanceId, kind: "policy" });
    }

    #ensureContextState(ctxId: string): ContextRefState {
        let state = this.#refsByContext.get(ctxId);
        if (state === undefined) this.#refsByContext.set(ctxId, (state = { bindBundles: new Map(), bindCapabilities: new Map(), bindControls: new Map(), masks: new Set() }));
        return state;
    }

    #addReverseIndex(targetId: string, ctxId: string): void {
        let set = this.#reverseInstanceIndex.get(targetId);
        if (set === undefined) this.#reverseInstanceIndex.set(targetId, (set = new Set()));
        set.add(ctxId);
    }

    #removeReverseIndex(targetId: string, ctxId: string): void {
        const set = this.#reverseInstanceIndex.get(targetId);
        if (!set) return;
        set.delete(ctxId);
        if (set.size === 0) this.#reverseInstanceIndex.delete(targetId);
    }

    #clearContextInternal(ctxId: string): boolean {
        const state = this.#refsByContext.get(ctxId);
        if (state === undefined) return false;
        for (const id of [...state.masks, ...state.bindBundles.keys(), ...[...state.bindCapabilities.values()].map((s) => s.ref.targetInstanceId)]) {
            this.#removeReverseIndex(id, ctxId);
        }
        this.#refsByContext.delete(ctxId);
        return true;
    }

    #purgeRemovedInstanceRefs(instanceId: string): void {
        const targetId = instanceId.toLowerCase();
        for (const ctxId of [...(this.#reverseInstanceIndex.get(targetId) ?? [])]) {
            const state = this.#refsByContext.get(ctxId);
            if (!state) continue;
            state.bindBundles.delete(targetId);
            deleteInstanceCapabilities(state, targetId);
            state.masks.delete(targetId);
            if (!state.bindBundles.size && !state.bindCapabilities.size && !state.bindControls.size && !state.masks.size) this.#refsByContext.delete(ctxId);
            this.#invalidateContextCache(ctxId);
        }
        this.#reverseInstanceIndex.delete(targetId);
    }

    #invalidateContextCache(ctxId: string): void { for (const k of [...this.#cache.keys()]) if (k.startsWith(`context:${ctxId}:`)) this.#cache.delete(k); }
    #invalidateAllContextCaches(): void { for (const k of [...this.#cache.keys()]) if (k !== "root") this.#cache.delete(k); }

    #handleRegistryChange(event: ObjectRegistryChangeEvent): void {
        if (event.kind === "definition") { this.#cache.delete("root"); return; }
        if (event.kind === "control") { this.#cache.clear(); return; }
        if (event.kind === "context") {
            this.#cache.delete("root");
            if (event.ctxId !== undefined) {
                if (event.removed) this.#clearContextInternal(event.ctxId);
                this.#invalidateContextCache(event.ctxId);
            } else this.#invalidateAllContextCaches();
            return;
        }
        if (event.kind === "instance" && event.instanceId !== undefined) {
            this.#cache.delete("root");
            if (event.removed) this.#purgeRemovedInstanceRefs(event.instanceId);
            this.#invalidateAllContextCaches();
            return;
        }
        if (event.kind === "capability" && event.instanceId !== undefined) {
            const targetId = event.instanceId.toLowerCase();
            this.#cache.delete("root");
            for (const ctxId of this.#reverseInstanceIndex.get(targetId) ?? []) this.#invalidateContextCache(ctxId);
            for (const [key, view] of [...this.#cache.entries()]) {
                if (view.space.kind === "context" && (view.space.entryInstanceId.trim().toLowerCase() === targetId || view.instancesById.has(targetId))) this.#cache.delete(key);
            }
            return;
        }
        if (event.ctxId !== undefined) this.#invalidateContextCache(event.ctxId);
        else this.#cache.clear();
    }
}

const objErr = (code: ObjectErrorCode, layer: AuthDecisionLayer, message: string, details?: Readonly<Record<string, JsonValue>>): ObjectError => new ObjectError({ code, details, layer, message });
const contextCacheKey = (space: Extract<EffectiveSpace, { kind: "context" }>): string => `context:${space.ctxId}:${space.entryInstanceId.trim().toLowerCase()}:${space.stateless === true ? "stateless" : "stateful"}`;
const deleteInstanceCapabilities = (state: ContextRefState, targetId: string): boolean => {
    let removed = false;
    for (const k of [...state.bindCapabilities.keys()]) {
        if (k.startsWith(`${targetId}:`)) {
            state.bindCapabilities.delete(k);
            removed = true;
        }
    }
    return removed;
};
const assertValidTargetUuid = (value: string): string => {
    const trimmed = value.trim().toLowerCase();
    if (!isValidInstanceUuid(trimmed)) throw objErr("object.invalidTarget", "path", `Invalid target instance UUID "${value}".`, { targetInstanceId: value });
    return trimmed;
};
const assertValidSegmentOrThrow = (capabilityId: string): void => { if (!isValidSegment(capabilityId)) throw objErr("object.invalidTarget", "path", `Invalid capability id "${capabilityId}".`, { capabilityId }); };
const hasMaintenanceMethod = (def: { readonly methods: readonly { readonly maintenanceWhenDisabled?: boolean }[] } | undefined): boolean => def?.methods.some((m) => m.maintenanceWhenDisabled === true) === true;
const isCapabilityAllowedByBundle = (capabilityId: string, permission: BundlePermission | undefined): boolean =>
    permission === undefined || (!permission.denyCapabilities?.includes(capabilityId) && (permission.allowCapabilities === undefined || permission.allowCapabilities.includes(capabilityId)));

function freezeBundlePermission(permission: BundlePermission): BundlePermission {
    let allowMethods: Readonly<Record<string, readonly string[]>> | undefined;
    if (permission.allowMethods !== undefined) {
        const copy = Object.create(null) as Record<string, readonly string[]>;
        for (const [key, methods] of Object.entries(permission.allowMethods)) defineOwn(copy, key, Object.freeze([...methods]));
        allowMethods = Object.freeze(copy);
    }
    return freezeCompact<BundlePermission>({
        allowCapabilities: permission.allowCapabilities ? Object.freeze([...permission.allowCapabilities]) : undefined, allowMethods,
        denyCapabilities: permission.denyCapabilities ? Object.freeze([...permission.denyCapabilities]) : undefined,
        readOnly: permission.readOnly, requireWorkspace: permission.requireWorkspace,
    });
}

const freezeCapabilityPermission = (p: CapabilityPermission): CapabilityPermission =>
    freezeCompact<CapabilityPermission>({
        allowedMethods: p.allowedMethods ? Object.freeze([...p.allowedMethods]) : undefined,
        deniedMethods: p.deniedMethods ? Object.freeze([...p.deniedMethods]) : undefined,
        readOnly: p.readOnly,
    });
