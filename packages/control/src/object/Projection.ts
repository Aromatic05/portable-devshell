import {
    isRemoteInstanceAllowed,
    isValidInstanceUuid,
} from "@portable-devshell/shared";

import type { ObjectRegistry, ObjectRegistryChangeEvent } from "./Registry.js";
import {
    ObjectError,
    intersectCapabilityPermissions,
    type BundlePermission,
    type CapabilityPermission,
    type ContextObjectRecord,
    type DevObject,
    type EffectiveSpace,
    type InstanceObjectRecord,
    type ObjectRef,
} from "./Types.js";

const VALID_ALIAS_PATTERN = /^[a-zA-Z0-9._-]+$/u;

export interface ProjectedCapabilityMount {
    readonly capability: DevObject;
    readonly capabilityRefId?: string;
    readonly disabledMaintenanceFacet: boolean;
    readonly path: string;
    readonly permission?: CapabilityPermission;
}

export interface ProjectedInstanceMount {
    readonly aliases: readonly string[];
    readonly bundleDisabledMaintenanceFacet: boolean;
    readonly bundleMountable: boolean;
    readonly bundlePermission?: BundlePermission;
    readonly bundleRefId?: string;
    readonly capabilities: ReadonlyMap<string, ProjectedCapabilityMount>;
    readonly instance: InstanceObjectRecord;
    readonly path: string;
    readonly workspace?: string;
}

export interface ProjectedControlMount {
    readonly controlRefId?: string;
    readonly object: DevObject;
    readonly permission?: CapabilityPermission;
}

export interface ProjectedContextMount {
    readonly context: ContextObjectRecord;
    readonly disabledMaintenanceFacet: boolean;
    readonly path: string;
}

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

interface StoredBundleRef {
    readonly ref: Extract<ObjectRef, { kind: "bind-bundle" }>;
    readonly refId: string;
}

interface StoredCapabilityRef {
    readonly ref: Extract<ObjectRef, { kind: "bind-capability" }>;
    readonly refId: string;
}

interface StoredControlRef {
    readonly ref: Extract<ObjectRef, { kind: "bind-control" }>;
    readonly refId: string;
}

interface ContextRefState {
    readonly bindBundles: Map<string, StoredBundleRef>;
    readonly bindCapabilities: Map<string, StoredCapabilityRef>;
    readonly bindControls: Map<string, StoredControlRef>;
    readonly masks: Set<string>;
}

/**
 * Combines rule-based projection (entry instance `security.remote` ACL +
 * instance/capability/context status) with dynamic Context `ObjectRef` state
 * (`bind-bundle`, `bind-capability`, monotonic `mask`).
 *
 * Maintains forward space caches invalidated accurately via registry events
 * and a reverse direct-reference index (`targetInstanceId -> referencing ctxIds`).
 */
export class SpaceProjection {
    readonly #registry: ObjectRegistry;
    readonly #refsByContext = new Map<string, ContextRefState>();
    readonly #reverseInstanceIndex = new Map<string, Set<string>>();
    readonly #cache = new Map<string, ProjectedSpaceView>();
    readonly #unsubscribe: () => void;
    #refSeq = 0;

    constructor(registry: ObjectRegistry) {
        this.#registry = registry;
        this.#unsubscribe = this.#registry.onChange((event) => {
            this.#handleRegistryChange(event);
        });
    }

    dispose(): void {
        this.#unsubscribe();
        this.#cache.clear();
    }

    /** Return all Context ids holding explicit refs or masks targeting `instanceId`. */
    referencingContexts(instanceId: string): readonly string[] {
        const set = this.#reverseInstanceIndex.get(instanceId.trim().toLowerCase());
        return set === undefined ? [] : [...set].sort();
    }

    listRefs(ctxId: string): readonly ObjectRef[] {
        const state = this.#refsByContext.get(ctxId);
        if (state === undefined) return [];
        const refs: ObjectRef[] = [];
        for (const targetInstanceId of state.masks) {
            refs.push({ kind: "mask", targetInstanceId });
        }
        for (const stored of state.bindBundles.values()) {
            refs.push(stored.ref);
        }
        for (const stored of state.bindCapabilities.values()) {
            refs.push(stored.ref);
        }
        for (const stored of state.bindControls.values()) {
            refs.push(stored.ref);
        }
        return refs;
    }

    isMasked(ctxId: string, targetInstanceId: string): boolean {
        return (
            this.#refsByContext
                .get(ctxId)
                ?.masks.has(targetInstanceId.trim().toLowerCase()) === true
        );
    }

    /** Look up the target instance UUID of an explicit alias ref, even if currently hidden by ACL. */
    resolveBoundAlias(ctxId: string, alias: string): string | undefined {
        const state = this.#refsByContext.get(ctxId);
        if (state === undefined) return undefined;
        for (const stored of state.bindBundles.values()) {
            if (stored.ref.alias === alias) {
                return stored.ref.targetInstanceId;
            }
        }
        return undefined;
    }

    /**
     * Attach or update an explicit reference inside a Context space.
     * - Unregistered, inactive, or frozen stateless contexts fail closed.
     * - `targetInstanceId` must be a valid RFC 4122 UUID.
     * - Masked instances cannot be rebound (monotonic mask invariant).
     * - Permissions are deep-frozen so external mutations cannot bypass epochs.
     */
    setRef(
        ctxId: string,
        ref: ObjectRef,
        options?: { readonly expectedEntryInstanceId?: string },
    ): string | undefined {
        this.#assertMutableContext(ctxId, options?.expectedEntryInstanceId);
        const state = this.#ensureContextState(ctxId);

        if (ref.kind === "bind-control") {
            assertValidCapabilitySegment(ref.objectId);
            if (ref.objectId === "contexts") {
                throw new ObjectError({
                    code: "object.invalidTarget",
                    details: { ctxId, objectId: ref.objectId },
                    layer: "space",
                    message:
                        'Control object "contexts" cannot be mounted into a Context space.',
                });
            }
            const refId = `ref-${++this.#refSeq}`;
            const frozenRef: Extract<ObjectRef, { kind: "bind-control" }> =
                Object.freeze({
                    ...(ref.createdAt === undefined
                        ? {}
                        : { createdAt: ref.createdAt }),
                    kind: "bind-control",
                    objectId: ref.objectId,
                    permission: freezeCapabilityPermission(ref.permission),
                });
            state.bindControls.set(
                ref.objectId,
                Object.freeze({ ref: frozenRef, refId }),
            );
            this.#invalidateContextCache(ctxId);
            this.#registry.bumpPolicyEpoch({ ctxId, kind: "policy" });
            return refId;
        }

        const targetId = assertValidTargetUuid(ref.targetInstanceId);

        if (ref.kind === "mask") {
            state.masks.add(targetId);
            state.bindBundles.delete(targetId);
            for (const key of [...state.bindCapabilities.keys()]) {
                if (key.startsWith(`${targetId}:`)) {
                    state.bindCapabilities.delete(key);
                }
            }
            this.#addReverseIndex(targetId, ctxId);
            this.#invalidateContextCache(ctxId);
            this.#registry.bumpPolicyEpoch({
                ctxId,
                instanceId: targetId,
                kind: "policy",
            });
            return undefined;
        }

        if (state.masks.has(targetId)) {
            throw new ObjectError({
                code: "object.permissionDenied",
                details: { ctxId, targetInstanceId: targetId },
                layer: "mask",
                message: `Instance ${targetId} is permanently masked in context ${ctxId}.`,
            });
        }

        const refId = `ref-${++this.#refSeq}`;
        if (ref.kind === "bind-bundle") {
            if (ref.alias !== undefined) {
                this.#assertValidAlias(ctxId, targetId, ref.alias, state);
            }
            const frozenRef: Extract<ObjectRef, { kind: "bind-bundle" }> =
                Object.freeze({
                    ...(ref.alias === undefined ? {} : { alias: ref.alias }),
                    ...(ref.createdAt === undefined
                        ? {}
                        : { createdAt: ref.createdAt }),
                    kind: "bind-bundle",
                    ...(ref.permission === undefined
                        ? {}
                        : { permission: freezeBundlePermission(ref.permission) }),
                    targetInstanceId: targetId,
                    ...(ref.workspace === undefined
                        ? {}
                        : { workspace: ref.workspace }),
                });
            state.bindBundles.set(targetId, Object.freeze({ ref: frozenRef, refId }));
        } else {
            assertValidCapabilitySegment(ref.capabilityId);
            const frozenRef: Extract<ObjectRef, { kind: "bind-capability" }> =
                Object.freeze({
                    capabilityId: ref.capabilityId,
                    ...(ref.createdAt === undefined
                        ? {}
                        : { createdAt: ref.createdAt }),
                    kind: "bind-capability",
                    ...(ref.permission === undefined
                        ? {}
                        : {
                              permission: freezeCapabilityPermission(
                                  ref.permission,
                              ),
                          }),
                    targetInstanceId: targetId,
                });
            state.bindCapabilities.set(
                `${targetId}:${ref.capabilityId}`,
                Object.freeze({ ref: frozenRef, refId }),
            );
        }

        this.#addReverseIndex(targetId, ctxId);
        this.#invalidateContextCache(ctxId);
        this.#registry.bumpPolicyEpoch({
            ctxId,
            instanceId: targetId,
            kind: "policy",
        });
        return refId;
    }

    /** Permanently mask `targetInstanceId` (UUID) inside `ctxId`. */
    maskInstance(
        ctxId: string,
        targetInstanceId: string,
        options?: { readonly expectedEntryInstanceId?: string },
    ): void {
        this.setRef(
            ctxId,
            {
                kind: "mask",
                targetInstanceId,
            },
            options,
        );
    }

    /**
     * Remove a non-mask binding ref from a Context space.
     * Unmasking is not permitted through this method.
     */
    removeBinding(
        ctxId: string,
        targetInstanceId: string,
        capabilityId?: string,
        options?: { readonly expectedEntryInstanceId?: string },
    ): boolean {
        this.#assertMutableContext(ctxId, options?.expectedEntryInstanceId);
        const targetId = assertValidTargetUuid(targetInstanceId);
        const state = this.#refsByContext.get(ctxId);
        if (state === undefined) return false;
        let removed = false;
        if (capabilityId === undefined) {
            removed = state.bindBundles.delete(targetId);
        } else {
            removed = state.bindCapabilities.delete(`${targetId}:${capabilityId}`);
        }
        if (removed) {
            this.#syncReverseIndex(targetId, ctxId, state);
            this.#invalidateContextCache(ctxId);
            this.#registry.bumpPolicyEpoch({
                ctxId,
                instanceId: targetId,
                kind: "policy",
            });
        }
        return removed;
    }

    /** Remove an explicit `bind-control` ref from a Context space. */
    removeControlBinding(
        ctxId: string,
        objectId: string,
        options?: { readonly expectedEntryInstanceId?: string },
    ): boolean {
        this.#assertMutableContext(ctxId, options?.expectedEntryInstanceId);
        assertValidCapabilitySegment(objectId);
        const state = this.#refsByContext.get(ctxId);
        if (state === undefined) return false;
        const removed = state.bindControls.delete(objectId);
        if (removed) {
            this.#invalidateContextCache(ctxId);
            this.#registry.bumpPolicyEpoch({ ctxId, kind: "policy" });
        }
        return removed;
    }

    /** Drop all refs, reverse index entries, and cache entries when a Context is discarded. */
    clearContext(ctxId: string): void {
        const hadState = this.#clearContextInternal(ctxId);
        this.#invalidateContextCache(ctxId);
        if (hadState) {
            this.#registry.bumpPolicyEpoch({ ctxId, kind: "context" });
        }
    }

    /** Project the authoritative mounted namespace view for `space`. */
    project(space: EffectiveSpace): ProjectedSpaceView {
        if (space.kind === "root") {
            const cached = this.#cache.get("root");
            if (cached !== undefined) return cached;
            const computed = this.#projectRoot(space);
            this.#cache.set("root", computed);
            return computed;
        }

        const cacheKey = contextCacheKey(space);
        const cached = this.#cache.get(cacheKey);
        if (cached !== undefined) return cached;
        const computed = this.#projectContext(space);
        // Only cache views bound to an authoritative active context record.
        if (computed.contextActive) {
            this.#cache.set(cacheKey, computed);
        }
        return computed;
    }

    #projectRoot(
        space: Extract<EffectiveSpace, { kind: "root" }>,
    ): ProjectedSpaceView {
        const controlObjects = new Map<string, ProjectedControlMount>();
        for (const obj of this.#registry.listControlObjects()) {
            if (obj.status === "active") {
                controlObjects.set(obj.objectId, { object: obj });
            }
        }

        const contextDefinition = this.#registry.getDefinition("context");
        const contextHasMaintenance = hasMaintenanceMethod(contextDefinition);
        const contexts = new Map<string, ProjectedContextMount>();
        for (const ctx of this.#registry.listContexts()) {
            if (ctx.status === "removed" || ctx.status === "stopped") continue;
            if (ctx.status === "disabled") {
                if (!contextHasMaintenance) continue;
                contexts.set(ctx.ctxId, {
                    context: ctx,
                    disabledMaintenanceFacet: true,
                    path: `/contexts/${ctx.ctxId}`,
                });
                continue;
            }
            contexts.set(ctx.ctxId, {
                context: ctx,
                disabledMaintenanceFacet: false,
                path: `/contexts/${ctx.ctxId}`,
            });
        }

        const instancesById = new Map<string, ProjectedInstanceMount>();
        const instancesByName = new Map<string, ProjectedInstanceMount>();
        const instancesByAlias = new Map<string, ProjectedInstanceMount>();

        const bundleDefinition = this.#registry.getDefinition("instance-bundle");
        const bundleHasMaintenance = hasMaintenanceMethod(bundleDefinition);

        for (const instance of this.#registry.listInstances()) {
            if (instance.status === "removed") continue;
            const instanceInactive =
                !instance.enabled || instance.status !== "active";
            const capabilities = new Map<string, ProjectedCapabilityMount>();
            for (const cap of this.#registry.listCapabilities(instance.id)) {
                if (cap.status === "removed") continue;
                const definition = this.#registry.getDefinition(cap.definitionId);
                const capInactive = instanceInactive || cap.status !== "active";
                if (capInactive) {
                    // RFC §13.7 #1: owner root space retains a disabled maintenance
                    // Facet ONLY when the definition declares maintenance methods.
                    if (!hasMaintenanceMethod(definition)) continue;
                    capabilities.set(cap.objectId, {
                        capability: cap,
                        disabledMaintenanceFacet: true,
                        path: `/instances/${instance.name}/${cap.objectId}`,
                    });
                    continue;
                }
                capabilities.set(cap.objectId, {
                    capability: cap,
                    disabledMaintenanceFacet: false,
                    path: `/instances/${instance.name}/${cap.objectId}`,
                });
            }
            const mount: ProjectedInstanceMount = {
                aliases: [],
                bundleDisabledMaintenanceFacet:
                    instanceInactive && bundleHasMaintenance,
                bundleMountable: !instanceInactive || bundleHasMaintenance,
                capabilities,
                instance,
                path: `/instances/${instance.name}`,
            };
            instancesById.set(instance.id, mount);
            instancesByName.set(instance.name, mount);
        }

        return {
            authoritativeStateless: false,
            contextActive: true,
            controlObjects,
            contexts,
            epoch: this.#registry.policyEpoch,
            instancesByAlias,
            instancesById,
            instancesByName,
            maskedInstanceIds: new Set(),
            space,
            spaceKey: "root",
        };
    }

    #projectContext(
        space: Extract<EffectiveSpace, { kind: "context" }>,
    ): ProjectedSpaceView {
        const contextRecord = this.#registry.getContext(space.ctxId);
        const refState = this.#refsByContext.get(space.ctxId);
        const maskedInstanceIds = new Set<string>(refState?.masks ?? []);
        const normalizedEntryId = space.entryInstanceId.trim().toLowerCase();

        // Fail closed: Context MUST exist in ObjectRegistry, be active, match
        // the caller's declared entryInstanceId, AND have an active entry instance.
        const entryInstance =
            contextRecord !== undefined &&
            contextRecord.status === "active" &&
            contextRecord.entryInstanceId === normalizedEntryId
                ? this.#registry.getInstanceById(contextRecord.entryInstanceId)
                : undefined;
        const entryActive =
            entryInstance !== undefined &&
            entryInstance.enabled &&
            entryInstance.status === "active";
        const contextActive = entryActive;
        const authoritativeStateless =
            contextRecord?.stateless === true || space.stateless === true;

        const instancesById = new Map<string, ProjectedInstanceMount>();
        const instancesByName = new Map<string, ProjectedInstanceMount>();
        const instancesByAlias = new Map<string, ProjectedInstanceMount>();

        if (contextActive && entryInstance !== undefined) {
            const allInstanceNames = new Set(
                this.#registry.listInstances().map((entry) => entry.name),
            );
            for (const candidate of this.#registry.listInstances()) {
                if (!candidate.enabled || candidate.status !== "active") continue;
                if (maskedInstanceIds.has(candidate.id)) continue;

                // Entry instance's CURRENT security.remote ACL is the hard
                // non-transitive ceiling; target's own remoteAcl never transmits.
                const isSelf = candidate.id === entryInstance.id;
                if (
                    !isSelf &&
                    !isRemoteInstanceAllowed(
                        entryInstance.name,
                        candidate.name,
                        entryInstance.remoteAcl,
                    )
                ) {
                    continue;
                }

                const storedBundle = refState?.bindBundles.get(candidate.id);
                const bundlePermission = storedBundle?.ref.permission;
                const capabilities = new Map<string, ProjectedCapabilityMount>();

                for (const cap of this.#registry.listCapabilities(candidate.id)) {
                    // Non-owner context spaces completely unmount disabled/stopped/removed capabilities.
                    if (cap.status !== "active") continue;
                    if (!isCapabilityAllowedByBundle(cap.objectId, bundlePermission)) {
                        continue;
                    }
                    const storedCap = refState?.bindCapabilities.get(
                        `${candidate.id}:${cap.objectId}`,
                    );
                    capabilities.set(cap.objectId, {
                        capability: cap,
                        ...(storedCap === undefined
                            ? {}
                            : { capabilityRefId: storedCap.refId }),
                        disabledMaintenanceFacet: false,
                        path: `/instances/${candidate.name}/${cap.objectId}`,
                        ...(storedCap?.ref.permission === undefined
                            ? {}
                            : { permission: storedCap.ref.permission }),
                    });
                }

                const aliases: string[] = [];
                if (isSelf && !allInstanceNames.has("current")) {
                    aliases.push("current");
                }
                const userAlias = storedBundle?.ref.alias;
                if (
                    userAlias !== undefined &&
                    userAlias.length > 0 &&
                    userAlias !== "current" &&
                    userAlias !== candidate.name &&
                    !allInstanceNames.has(userAlias)
                ) {
                    aliases.push(userAlias);
                }

                const mount: ProjectedInstanceMount = {
                    aliases,
                    bundleDisabledMaintenanceFacet: false,
                    bundleMountable: true,
                    ...(bundlePermission === undefined ? {} : { bundlePermission }),
                    ...(storedBundle === undefined
                        ? {}
                        : { bundleRefId: storedBundle.refId }),
                    capabilities,
                    instance: candidate,
                    path: `/instances/${candidate.name}`,
                    // Stateless contexts keep workspace undefined (request-scoped only).
                    ...(!authoritativeStateless &&
                    storedBundle?.ref.workspace !== undefined
                        ? { workspace: storedBundle.ref.workspace }
                        : {}),
                };
                instancesById.set(candidate.id, mount);
                instancesByName.set(candidate.name, mount);
                for (const alias of aliases) {
                    if (alias === "current" && !isSelf) continue;
                    instancesByAlias.set(alias, mount);
                }
            }
        }

        const controlObjects = new Map<string, ProjectedControlMount>();
        if (contextActive && entryInstance !== undefined) {
            const candidateControlIds = new Set<string>();
            if (entryInstance.controlMounts !== undefined) {
                for (const objectId of Object.keys(entryInstance.controlMounts)) {
                    candidateControlIds.add(objectId);
                }
            }
            for (const objectId of candidateControlIds) {
                if (objectId === "contexts") continue;
                const live = this.#registry.getControlObject(objectId);
                if (live === undefined || live.status !== "active") continue;
                const ruleMethods =
                    entryInstance.controlMounts !== undefined &&
                    Object.hasOwn(entryInstance.controlMounts, objectId)
                        ? entryInstance.controlMounts[objectId]
                        : undefined;
                // Entry controlMounts is the hard upper bound for Context-space
                // /control/* mounting; clearing or omitting controlMounts MUST
                // immediately unmount even when a bind-control ref remains.
                if (ruleMethods === undefined) {
                    continue;
                }
                const rulePerm: CapabilityPermission = Object.freeze({
                    allowedMethods: Object.freeze([...ruleMethods]),
                });
                const storedControl = refState?.bindControls.get(objectId);
                const explicitPerm = storedControl?.ref.permission;
                const effectivePerm =
                    explicitPerm !== undefined
                        ? intersectCapabilityPermissions(rulePerm, explicitPerm)
                        : rulePerm;
                if (
                    effectivePerm === undefined ||
                    (effectivePerm.allowedMethods !== undefined &&
                        effectivePerm.allowedMethods.length === 0)
                ) {
                    continue;
                }
                controlObjects.set(objectId, {
                    ...(storedControl === undefined
                        ? {}
                        : { controlRefId: storedControl.refId }),
                    object: live,
                    permission: effectivePerm,
                });
            }
        }

        return {
            authoritativeStateless,
            contextActive,
            controlObjects,
            contexts: new Map(),
            epoch: this.#registry.policyEpoch,
            instancesByAlias,
            instancesById,
            instancesByName,
            maskedInstanceIds,
            // Stateless contexts do not mount a mutable `/context` object.
            ...(!authoritativeStateless && contextActive
                ? { selfContext: contextRecord }
                : {}),
            space,
            spaceKey: `context:${space.ctxId}:${normalizedEntryId}`,
        };
    }

    #assertMutableContext(
        ctxId: string,
        expectedEntryInstanceId?: string,
    ): void {
        const record = this.#registry.getContext(ctxId);
        if (record === undefined || record.status !== "active") {
            throw new ObjectError({
                code: "object.permissionDenied",
                details: { ctxId },
                layer: "space",
                message: `Context ${ctxId} is not active and cannot be modified.`,
            });
        }
        if (
            expectedEntryInstanceId !== undefined &&
            record.entryInstanceId !== expectedEntryInstanceId.trim().toLowerCase()
        ) {
            throw new ObjectError({
                code: "object.permissionDenied",
                details: { ctxId },
                layer: "space",
                message: `Context ${ctxId} does not belong to entry instance ${expectedEntryInstanceId}.`,
            });
        }
        const entryInstance = this.#registry.getInstanceById(
            record.entryInstanceId,
        );
        if (
            entryInstance === undefined ||
            !entryInstance.enabled ||
            entryInstance.status !== "active"
        ) {
            throw new ObjectError({
                code: "object.permissionDenied",
                details: { ctxId },
                layer: "space",
                message: `Entry instance for context ${ctxId} is inactive.`,
            });
        }
        if (record.stateless === true) {
            throw new ObjectError({
                code: "object.permissionDenied",
                details: { ctxId },
                layer: "space",
                message: `Stateless context ${ctxId} is frozen and cannot be modified.`,
            });
        }
    }

    #assertValidAlias(
        ctxId: string,
        targetId: string,
        alias: string,
        state: ContextRefState,
    ): void {
        if (
            alias.length === 0 ||
            alias === "." ||
            alias === ".." ||
            !VALID_ALIAS_PATTERN.test(alias)
        ) {
            throw new ObjectError({
                code: "object.invalidTarget",
                details: { alias, ctxId },
                layer: "path",
                message: `Invalid instance alias "${alias}".`,
            });
        }
        if (alias === "current") {
            throw new ObjectError({
                code: "object.invalidTarget",
                details: { alias, ctxId },
                layer: "path",
                message: `Alias "current" is reserved for the entry instance.`,
            });
        }
        const existingInstance = this.#registry.getInstanceByName(alias);
        if (existingInstance !== undefined) {
            throw new ObjectError({
                code: "object.invalidTarget",
                details: { alias, ctxId },
                layer: "path",
                message: `Alias "${alias}" conflicts with an existing instance name.`,
            });
        }
        for (const [otherTarget, otherStored] of state.bindBundles.entries()) {
            if (otherTarget !== targetId && otherStored.ref.alias === alias) {
                throw new ObjectError({
                    code: "object.invalidTarget",
                    details: { alias, ctxId },
                    layer: "path",
                    message: `Alias "${alias}" is already bound to another instance in context ${ctxId}.`,
                });
            }
        }
    }

    #ensureContextState(ctxId: string): ContextRefState {
        let state = this.#refsByContext.get(ctxId);
        if (state === undefined) {
            state = {
                bindBundles: new Map(),
                bindCapabilities: new Map(),
                bindControls: new Map(),
                masks: new Set(),
            };
            this.#refsByContext.set(ctxId, state);
        }
        return state;
    }

    #addReverseIndex(targetInstanceId: string, ctxId: string): void {
        let set = this.#reverseInstanceIndex.get(targetInstanceId);
        if (set === undefined) {
            set = new Set();
            this.#reverseInstanceIndex.set(targetInstanceId, set);
        }
        set.add(ctxId);
    }

    #removeReverseIndex(targetInstanceId: string, ctxId: string): void {
        const set = this.#reverseInstanceIndex.get(targetInstanceId);
        if (set === undefined) return;
        set.delete(ctxId);
        if (set.size === 0) {
            this.#reverseInstanceIndex.delete(targetInstanceId);
        }
    }

    #syncReverseIndex(
        targetInstanceId: string,
        ctxId: string,
        state: ContextRefState,
    ): void {
        const stillReferenced =
            state.masks.has(targetInstanceId) ||
            state.bindBundles.has(targetInstanceId) ||
            [...state.bindCapabilities.values()].some(
                (stored) => stored.ref.targetInstanceId === targetInstanceId,
            );
        if (!stillReferenced) {
            this.#removeReverseIndex(targetInstanceId, ctxId);
        }
    }

    #clearContextInternal(ctxId: string): boolean {
        const state = this.#refsByContext.get(ctxId);
        if (state === undefined) return false;
        for (const targetId of state.masks) {
            this.#removeReverseIndex(targetId, ctxId);
        }
        for (const targetId of state.bindBundles.keys()) {
            this.#removeReverseIndex(targetId, ctxId);
        }
        for (const stored of state.bindCapabilities.values()) {
            this.#removeReverseIndex(stored.ref.targetInstanceId, ctxId);
        }
        this.#refsByContext.delete(ctxId);
        return true;
    }

    #purgeRemovedInstanceRefs(instanceId: string): void {
        const targetId = instanceId.toLowerCase();
        const referencing = this.#reverseInstanceIndex.get(targetId);
        if (referencing === undefined) return;
        for (const ctxId of [...referencing]) {
            const state = this.#refsByContext.get(ctxId);
            if (state === undefined) continue;
            state.bindBundles.delete(targetId);
            for (const key of [...state.bindCapabilities.keys()]) {
                if (key.startsWith(`${targetId}:`)) {
                    state.bindCapabilities.delete(key);
                }
            }
            // Deleted UUIDs can never be reused for a new instance; clear mask
            // entry too to avoid unbounded reverse-index growth.
            state.masks.delete(targetId);
            if (
                state.bindBundles.size === 0 &&
                state.bindCapabilities.size === 0 &&
                state.bindControls.size === 0 &&
                state.masks.size === 0
            ) {
                this.#refsByContext.delete(ctxId);
            }
            this.#invalidateContextCache(ctxId);
        }
        this.#reverseInstanceIndex.delete(targetId);
    }

    #invalidateContextCache(ctxId: string): void {
        const prefix = `context:${ctxId}:`;
        for (const key of [...this.#cache.keys()]) {
            if (key.startsWith(prefix)) {
                this.#cache.delete(key);
            }
        }
    }

    #handleRegistryChange(event: ObjectRegistryChangeEvent): void {
        if (event.kind === "definition") {
            // Root disabled maintenance Facets depend on definition.methods.
            this.#cache.delete("root");
            return;
        }
        if (event.kind === "control") {
            // Delegated control objects can be mounted into Context spaces as well as root.
            this.#cache.clear();
            return;
        }
        if (event.kind === "context") {
            this.#cache.delete("root");
            if (event.ctxId !== undefined) {
                if (event.removed === true) {
                    this.#clearContextInternal(event.ctxId);
                }
                this.#invalidateContextCache(event.ctxId);
            } else {
                for (const key of [...this.#cache.keys()]) {
                    if (key !== "root") {
                        this.#cache.delete(key);
                    }
                }
            }
            return;
        }
        if (event.kind === "instance" && event.instanceId !== undefined) {
            this.#cache.delete("root");
            if (event.removed === true) {
                this.#purgeRemovedInstanceRefs(event.instanceId);
            }
            // Instance additions, renames, enables, disables, or remoteAcl updates
            // can change rule-projected reachability for any context space.
            for (const key of [...this.#cache.keys()]) {
                if (key !== "root") {
                    this.#cache.delete(key);
                }
            }
            return;
        }
        if (event.kind === "capability" && event.instanceId !== undefined) {
            const targetId = event.instanceId.toLowerCase();
            this.#cache.delete("root");
            const refs = this.#reverseInstanceIndex.get(targetId);
            if (refs !== undefined) {
                for (const ctxId of refs) {
                    this.#invalidateContextCache(ctxId);
                }
            }
            for (const [key, view] of [...this.#cache.entries()]) {
                if (
                    view.space.kind === "context" &&
                    (view.space.entryInstanceId.trim().toLowerCase() === targetId ||
                        view.instancesById.has(targetId))
                ) {
                    this.#cache.delete(key);
                }
            }
            return;
        }
        if (event.ctxId !== undefined) {
            this.#invalidateContextCache(event.ctxId);
            return;
        }
        this.#cache.clear();
    }
}

function contextCacheKey(
    space: Extract<EffectiveSpace, { kind: "context" }>,
): string {
    return `context:${space.ctxId}:${space.entryInstanceId.trim().toLowerCase()}:${space.stateless === true ? "stateless" : "stateful"}`;
}

function assertValidTargetUuid(value: string): string {
    const trimmed = value.trim().toLowerCase();
    if (!isValidInstanceUuid(trimmed)) {
        throw new ObjectError({
            code: "object.invalidTarget",
            details: { targetInstanceId: value },
            layer: "path",
            message: `Invalid target instance UUID "${value}".`,
        });
    }
    return trimmed;
}

function hasMaintenanceMethod(
    definition: { readonly methods: readonly { readonly maintenanceWhenDisabled?: boolean }[] } | undefined,
): boolean {
    return (
        definition?.methods.some(
            (method) => method.maintenanceWhenDisabled === true,
        ) === true
    );
}

function isCapabilityAllowedByBundle(
    capabilityId: string,
    permission: BundlePermission | undefined,
): boolean {
    if (permission === undefined) return true;
    if (permission.denyCapabilities?.includes(capabilityId)) return false;
    if (
        permission.allowCapabilities !== undefined &&
        !permission.allowCapabilities.includes(capabilityId)
    ) {
        return false;
    }
    return true;
}

function assertValidCapabilitySegment(capabilityId: string): void {
    if (
        capabilityId.length === 0 ||
        capabilityId.trim() !== capabilityId ||
        capabilityId === "." ||
        capabilityId === ".." ||
        capabilityId.includes("/") ||
        capabilityId.includes("\\") ||
        capabilityId.includes("\0")
    ) {
        throw new ObjectError({
            code: "object.invalidTarget",
            details: { capabilityId },
            layer: "path",
            message: `Invalid capability id "${capabilityId}".`,
        });
    }
}

function freezeBundlePermission(permission: BundlePermission): BundlePermission {
    let allowMethods: Readonly<Record<string, readonly string[]>> | undefined;
    if (permission.allowMethods !== undefined) {
        const copy = Object.create(null) as Record<string, readonly string[]>;
        for (const [key, methods] of Object.entries(permission.allowMethods)) {
            Object.defineProperty(copy, key, {
                configurable: false,
                enumerable: true,
                value: Object.freeze([...methods]),
                writable: false,
            });
        }
        allowMethods = Object.freeze(copy);
    }
    return Object.freeze({
        ...(permission.allowCapabilities === undefined
            ? {}
            : { allowCapabilities: Object.freeze([...permission.allowCapabilities]) }),
        ...(allowMethods === undefined ? {} : { allowMethods }),
        ...(permission.denyCapabilities === undefined
            ? {}
            : { denyCapabilities: Object.freeze([...permission.denyCapabilities]) }),
        ...(permission.readOnly === undefined
            ? {}
            : { readOnly: permission.readOnly }),
        ...(permission.requireWorkspace === undefined
            ? {}
            : { requireWorkspace: permission.requireWorkspace }),
    });
}

function freezeCapabilityPermission(
    permission: CapabilityPermission,
): CapabilityPermission {
    return Object.freeze({
        ...(permission.allowedMethods === undefined
            ? {}
            : { allowedMethods: Object.freeze([...permission.allowedMethods]) }),
        ...(permission.deniedMethods === undefined
            ? {}
            : { deniedMethods: Object.freeze([...permission.deniedMethods]) }),
        ...(permission.readOnly === undefined
            ? {}
            : { readOnly: permission.readOnly }),
    });
}
