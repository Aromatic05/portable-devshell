import {
    isRemoteInstanceAllowed,
    isValidInstanceUuid,
    type JsonValue,
    Input,
} from "@portable-devshell/shared";
import traverse from "json-schema-traverse";
import { Errors, type XSchema } from "typebox/schema";
import { Pointer } from "typebox/value";
import type { CodeMethodDescriptor } from "../Api.js";
import type { ObjectRegistry, ObjectRegistryChangeEvent } from "./Registry.js";
import { formatMethodSignature } from "../schema/Emit.js";
import {
    ObjectError,
    defineOwn,
    freezeCompact,
    intersectCapabilityPermissions,
    isValidSegment,
    own,
    type AuthDecisionLayer,
    type BundlePermission,
    type CapabilityPermission,
    type ContextObjectRecord,
    type DevObject,
    type EffectiveSpace,
    type InstanceObjectRecord,
    type ObjectErrorCode,
    type ObjectRef,
} from "../Types.js";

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

type StoredRef<K extends ObjectRef["kind"]> = {
    readonly ref: Extract<ObjectRef, { kind: K }>;
    readonly refId: string;
};
interface ContextRefState {
    readonly bindBundles: Map<string, StoredRef<"bind-bundle">>;
    readonly bindCapabilities: Map<string, StoredRef<"bind-capability">>;
    readonly bindControls: Map<string, StoredRef<"bind-control">>;
    readonly masks: Set<string>;
}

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

    dispose(): void {
        this.#unsubscribe();
        this.#cache.clear();
    }
    referencingContexts(instanceId: string): readonly string[] {
        const set = this.#reverseInstanceIndex.get(instanceId.trim().toLowerCase());
        return set ? [...set].sort() : [];
    }
    isMasked(ctxId: string, targetInstanceId: string): boolean {
        return (
            this.#refsByContext.get(ctxId)?.masks.has(targetInstanceId.trim().toLowerCase()) ===
            true
        );
    }
    maskInstance(
        ctxId: string,
        targetInstanceId: string,
        options?: { readonly expectedEntryInstanceId?: string },
    ): void {
        this.setRef(ctxId, { kind: "mask", targetInstanceId }, options);
    }
    listRefs(ctxId: string): readonly ObjectRef[] {
        const s = this.#refsByContext.get(ctxId);
        return s
            ? [
                  ...[...s.masks].map((targetInstanceId): ObjectRef => ({
                      kind: "mask",
                      targetInstanceId,
                  })),
                  ...[
                      ...s.bindBundles.values(),
                      ...s.bindCapabilities.values(),
                      ...s.bindControls.values(),
                  ].map((e) => e.ref),
              ]
            : [];
    }
    resolveBoundAlias(ctxId: string, alias: string): string | undefined {
        for (const stored of this.#refsByContext.get(ctxId)?.bindBundles.values() ?? [])
            if (stored.ref.alias === alias) return stored.ref.targetInstanceId;
        return undefined;
    }

    setRef(
        ctxId: string,
        ref: ObjectRef,
        options?: { readonly expectedEntryInstanceId?: string },
    ): string | undefined {
        this.#assertMutableContext(ctxId, options?.expectedEntryInstanceId);
        const state =
            this.#refsByContext.get(ctxId) ??
            this.#refsByContext
                .set(ctxId, {
                    bindBundles: new Map(),
                    bindCapabilities: new Map(),
                    bindControls: new Map(),
                    masks: new Set(),
                })
                .get(ctxId)!;
        if (ref.kind === "bind-control") {
            assertValidSegmentOrThrow(ref.objectId);
            if (ref.objectId === "contexts")
                throw objErr(
                    "object.invalidTarget",
                    "space",
                    'Control object "contexts" cannot be mounted into a Context space.',
                    { ctxId, objectId: ref.objectId },
                );
            const refId = `ref-${++this.#refSeq}`;
            state.bindControls.set(
                ref.objectId,
                Object.freeze({
                    ref: freezeCompact<Extract<ObjectRef, { kind: "bind-control" }>>({
                        createdAt: ref.createdAt,
                        kind: "bind-control",
                        objectId: ref.objectId,
                        permission: freezeCapabilityPermission(ref.permission),
                    }),
                    refId,
                }),
            );
            this.#commitPolicyChange(ctxId);
            return refId;
        }
        const targetId = assertValidTargetUuid(ref.targetInstanceId);
        if (ref.kind === "mask") {
            const addedMask = !state.masks.has(targetId);
            const removedBundle = state.bindBundles.delete(targetId);
            const removedCaps = deleteInstanceCapabilities(state, targetId);
            state.masks.add(targetId);
            this.#setReverseIndex(targetId, ctxId, true);
            if (addedMask || removedBundle || removedCaps)
                this.#commitPolicyChange(ctxId, targetId);
            return undefined;
        }
        if (state.masks.has(targetId))
            throw objErr(
                "object.permissionDenied",
                "mask",
                `Instance ${targetId} is permanently masked in context ${ctxId}.`,
                { ctxId, targetInstanceId: targetId },
            );
        const refId = `ref-${++this.#refSeq}`;
        if (ref.kind === "bind-bundle") {
            if (ref.alias !== undefined) this.#assertValidAlias(ctxId, targetId, ref.alias, state);
            state.bindBundles.set(
                targetId,
                Object.freeze({
                    ref: freezeCompact<Extract<ObjectRef, { kind: "bind-bundle" }>>({
                        alias: ref.alias,
                        createdAt: ref.createdAt,
                        kind: "bind-bundle",
                        permission: ref.permission
                            ? freezeBundlePermission(ref.permission)
                            : undefined,
                        targetInstanceId: targetId,
                        workspace: ref.workspace,
                    }),
                    refId,
                }),
            );
        } else {
            assertValidSegmentOrThrow(ref.capabilityId);
            state.bindCapabilities.set(
                `${targetId}:${ref.capabilityId}`,
                Object.freeze({
                    ref: freezeCompact<Extract<ObjectRef, { kind: "bind-capability" }>>({
                        capabilityId: ref.capabilityId,
                        createdAt: ref.createdAt,
                        kind: "bind-capability",
                        permission: ref.permission
                            ? freezeCapabilityPermission(ref.permission)
                            : undefined,
                        targetInstanceId: targetId,
                    }),
                    refId,
                }),
            );
        }
        this.#setReverseIndex(targetId, ctxId, true);
        this.#commitPolicyChange(ctxId, targetId);
        return refId;
    }

    removeBinding(
        ctxId: string,
        targetInstanceId: string,
        capabilityId?: string,
        options?: { readonly expectedEntryInstanceId?: string },
    ): boolean {
        this.#assertMutableContext(ctxId, options?.expectedEntryInstanceId);
        const targetId = assertValidTargetUuid(targetInstanceId);
        const state = this.#refsByContext.get(ctxId);
        const removed =
            state !== undefined &&
            (capabilityId === undefined
                ? state.bindBundles.delete(targetId)
                : state.bindCapabilities.delete(`${targetId}:${capabilityId}`));
        if (removed) {
            this.#setReverseIndex(
                targetId,
                ctxId,
                state.masks.has(targetId) ||
                    state.bindBundles.has(targetId) ||
                    [...state.bindCapabilities.values()].some(
                        (s) => s.ref.targetInstanceId === targetId,
                    ),
            );
            this.#commitPolicyChange(ctxId, targetId);
        }
        return removed;
    }

    removeControlBinding(
        ctxId: string,
        objectId: string,
        options?: { readonly expectedEntryInstanceId?: string },
    ): boolean {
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
        const key =
            space.kind === "root"
                ? "root"
                : `context:${space.ctxId}:${space.entryInstanceId.trim().toLowerCase()}:${space.stateless === true ? "stateless" : "stateful"}`;
        const cached = this.#cache.get(key);
        if (cached !== undefined) return cached;
        const computed =
            space.kind === "root" ? this.#projectRoot(space) : this.#projectContext(space);
        if (space.kind === "root" || computed.contextActive) this.#cache.set(key, computed);
        return computed;
    }

    #projectRoot(space: Extract<EffectiveSpace, { kind: "root" }>): ProjectedSpaceView {
        const controlObjects = new Map<string, ProjectedControlMount>();
        for (const obj of this.#registry.listControlObjects()) {
            if (obj.status === "active" || obj.status === "error") {
                controlObjects.set(obj.objectId, { object: obj });
            }
        }
        const ctxMaint = hasMaintenanceMethod(this.#registry.getDefinition("context"));
        const contexts = new Map<string, ProjectedContextMount>();
        for (const ctx of this.#registry.listContexts()) {
            if (ctx.status === "removed" || ctx.status === "stopped") continue;
            const disabled = ctx.status === "disabled";
            if (!disabled || ctxMaint)
                contexts.set(ctx.ctxId, {
                    context: ctx,
                    disabledMaintenanceFacet: disabled,
                    path: `/contexts/${ctx.ctxId}`,
                });
        }
        return {
            authoritativeStateless: false,
            contextActive: true,
            controlObjects,
            contexts,
            epoch: this.#registry.policyEpoch,
            ...this.#projectInstances(),
            maskedInstanceIds: new Set(),
            space,
            spaceKey: "root",
        };
    }

    #projectContext(space: Extract<EffectiveSpace, { kind: "context" }>): ProjectedSpaceView {
        const contextRecord = this.#registry.getContext(space.ctxId);
        const refState = this.#refsByContext.get(space.ctxId);
        const maskedInstanceIds = new Set<string>([
            ...(refState?.masks ?? []),
            ...(contextRecord?.maskedInstanceIds ?? []),
        ]);
        const normalizedEntryId = space.entryInstanceId.trim().toLowerCase();
        const entryInstance =
            (contextRecord?.status === "active" &&
                contextRecord.entryInstanceId === normalizedEntryId) ||
            (contextRecord === undefined &&
                space.stateless === true &&
                space.ctxId === `stateless-${normalizedEntryId}`)
                ? this.#registry.getInstanceById(normalizedEntryId)
                : undefined;
        const contextActive =
            entryInstance !== undefined &&
            entryInstance.enabled &&
            entryInstance.status === "active";
        const authoritativeStateless =
            contextRecord?.stateless === true || space.stateless === true;
        const controlObjects = new Map<string, ProjectedControlMount>();
        const instances =
            contextActive && entryInstance !== undefined
                ? this.#projectInstances({
                      authoritativeStateless,
                      entry: entryInstance,
                      masked: maskedInstanceIds,
                      refState,
                  })
                : {
                      instancesByAlias: new Map(),
                      instancesById: new Map(),
                      instancesByName: new Map(),
                  };
        if (contextActive && entryInstance !== undefined) {
            for (const objectId of Object.keys(entryInstance.controlMounts ?? {})) {
                if (objectId === "contexts") continue;
                const live =
                    this.#registry.getControlObject(objectId) ??
                    this.#registry.getControlObject(`/${objectId}`);
                const ruleMethods = own(entryInstance.controlMounts, objectId);
                if (live?.status !== "active" || ruleMethods === undefined) continue;
                const rulePerm: CapabilityPermission = Object.freeze({
                    allowedMethods: Object.freeze([...ruleMethods]),
                });
                const storedControl =
                    refState?.bindControls.get(objectId) ??
                    refState?.bindControls.get(live.objectId);
                const effectivePerm = storedControl
                    ? intersectCapabilityPermissions(rulePerm, storedControl.ref.permission)
                    : rulePerm;
                if (effectivePerm && effectivePerm.allowedMethods?.length !== 0) {
                    controlObjects.set(
                        live.objectId,
                        Input.compact<ProjectedControlMount>({
                            controlRefId: storedControl?.refId,
                            object: live,
                            permission: effectivePerm,
                        }),
                    );
                }
            }
        }
        return Input.compact<ProjectedSpaceView>({
            authoritativeStateless,
            contextActive,
            controlObjects,
            contexts: new Map(),
            epoch: this.#registry.policyEpoch,
            ...instances,
            maskedInstanceIds,
            selfContext: !authoritativeStateless && contextActive ? contextRecord : undefined,
            space,
            spaceKey: `context:${space.ctxId}:${normalizedEntryId}`,
        });
    }

    #projectInstances(ctx?: {
        authoritativeStateless: boolean;
        entry: InstanceObjectRecord;
        masked: ReadonlySet<string>;
        refState?: ContextRefState;
    }) {
        const instancesById = new Map<string, ProjectedInstanceMount>();
        const instancesByName = new Map<string, ProjectedInstanceMount>();
        const instancesByAlias = new Map<string, ProjectedInstanceMount>();
        const allInstances = this.#registry.listInstances();
        const allNames = ctx ? new Set(allInstances.map((e) => e.name)) : undefined;
        const bundleMaint = ctx
            ? false
            : hasMaintenanceMethod(this.#registry.getDefinition("instance-bundle"));

        for (const instance of allInstances) {
            const isSelf = ctx !== undefined && instance.id === ctx.entry.id;
            if (
                ctx
                    ? !instance.enabled ||
                      instance.status !== "active" ||
                      ctx.masked.has(instance.id) ||
                      (!isSelf &&
                          !isRemoteInstanceAllowed(
                              ctx.entry.name,
                              instance.name,
                              ctx.entry.remoteAcl,
                          ))
                    : instance.status === "removed"
            )
                continue;
            const inactive = !ctx && (!instance.enabled || instance.status !== "active");
            const storedBundle = ctx?.refState?.bindBundles.get(instance.id);
            const bundlePermission = storedBundle?.ref.permission;
            const capabilities = new Map<string, ProjectedCapabilityMount>();
            for (const cap of this.#registry.listCapabilities(instance.id)) {
                const capInactive = !ctx && (inactive || cap.status !== "active");
                if (
                    ctx
                        ? cap.status !== "active" ||
                          !isCapabilityAllowedByBundle(cap.objectId, bundlePermission)
                        : cap.status === "removed" ||
                          (capInactive &&
                              !hasMaintenanceMethod(this.#registry.getDefinition(cap.definitionId)))
                )
                    continue;
                const storedCap = ctx?.refState?.bindCapabilities.get(
                    `${instance.id}:${cap.objectId}`,
                );
                capabilities.set(
                    cap.objectId,
                    Input.compact<ProjectedCapabilityMount>({
                        capability: cap,
                        capabilityRefId: storedCap?.refId,
                        disabledMaintenanceFacet: capInactive,
                        path: `/instances/${instance.name}/${cap.objectId}`,
                        permission: storedCap?.ref.permission,
                    }),
                );
            }
            const aliases: string[] = [];
            if (ctx) {
                if (isSelf && !allNames!.has("current")) aliases.push("current");
                const userAlias = storedBundle?.ref.alias;
                if (
                    userAlias &&
                    userAlias !== "current" &&
                    userAlias !== instance.name &&
                    !allNames!.has(userAlias)
                )
                    aliases.push(userAlias);
            }
            const mount = Input.compact<ProjectedInstanceMount>({
                aliases,
                bundleDisabledMaintenanceFacet: inactive && bundleMaint,
                bundleMountable: !inactive || bundleMaint,
                bundlePermission,
                bundleRefId: storedBundle?.refId,
                capabilities,
                instance,
                path: `/instances/${instance.name}`,
                workspace:
                    ctx && !ctx.authoritativeStateless ? storedBundle?.ref.workspace : undefined,
            });
            instancesById.set(instance.id, mount);
            instancesByName.set(instance.name, mount);
            if (ctx)
                for (const alias of aliases)
                    if (alias !== "current" || isSelf) instancesByAlias.set(alias, mount);
        }
        return { instancesByAlias, instancesById, instancesByName };
    }

    #assertMutableContext(ctxId: string, expectedEntryInstanceId?: string): void {
        const deny = (msg: string): never => {
            throw objErr("object.permissionDenied", "space", msg, { ctxId });
        };
        const record = this.#registry.getContext(ctxId);
        if (record?.status !== "active")
            deny(`Context ${ctxId} is not active and cannot be modified.`);
        if (
            expectedEntryInstanceId !== undefined &&
            record!.entryInstanceId !== expectedEntryInstanceId.trim().toLowerCase()
        )
            deny(`Context ${ctxId} does not belong to entry instance ${expectedEntryInstanceId}.`);
        const entry = this.#registry.getInstanceById(record!.entryInstanceId);
        if (!entry || !entry.enabled || entry.status !== "active")
            deny(`Entry instance for context ${ctxId} is inactive.`);
        if (record!.stateless) deny(`Stateless context ${ctxId} is frozen and cannot be modified.`);
    }

    #assertValidAlias(
        ctxId: string,
        targetId: string,
        alias: string,
        state: ContextRefState,
    ): void {
        const bad = (msg: string): never => {
            throw objErr("object.invalidTarget", "path", msg, { alias, ctxId });
        };
        if (
            alias.length === 0 ||
            alias === "." ||
            alias === ".." ||
            !VALID_ALIAS_PATTERN.test(alias)
        )
            bad(`Invalid instance alias "${alias}".`);
        if (alias === "current") bad('Alias "current" is reserved for the entry instance.');
        if (this.#registry.getInstanceByName(alias) !== undefined)
            bad(`Alias "${alias}" conflicts with an existing instance name.`);
        for (const [otherTarget, otherStored] of state.bindBundles.entries())
            if (otherTarget !== targetId && otherStored.ref.alias === alias)
                bad(`Alias "${alias}" is already bound to another instance in context ${ctxId}.`);
    }

    #commitPolicyChange(ctxId: string, instanceId?: string): void {
        this.#invalidateContextCache(ctxId);
        this.#registry.bumpPolicyEpoch({ ctxId, instanceId, kind: "policy" });
    }
    #invalidateContextCache(ctxId: string): void {
        for (const k of [...this.#cache.keys()])
            if (k.startsWith(`context:${ctxId}:`)) this.#cache.delete(k);
    }
    #invalidateAllContextCaches(): void {
        for (const k of [...this.#cache.keys()]) if (k !== "root") this.#cache.delete(k);
    }
    #setReverseIndex(targetId: string, ctxId: string, present: boolean): void {
        const set = this.#reverseInstanceIndex.get(targetId);
        if (present)
            (set ?? this.#reverseInstanceIndex.set(targetId, new Set()).get(targetId)!).add(ctxId);
        else if (set && (set.delete(ctxId), set.size === 0))
            this.#reverseInstanceIndex.delete(targetId);
    }

    #clearContextInternal(ctxId: string): boolean {
        const state = this.#refsByContext.get(ctxId);
        if (state === undefined) return false;
        for (const id of [
            ...state.masks,
            ...state.bindBundles.keys(),
            ...[...state.bindCapabilities.values()].map((s) => s.ref.targetInstanceId),
        ])
            this.#setReverseIndex(id, ctxId, false);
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
            if (
                !state.bindBundles.size &&
                !state.bindCapabilities.size &&
                !state.bindControls.size &&
                !state.masks.size
            )
                this.#refsByContext.delete(ctxId);
            this.#invalidateContextCache(ctxId);
        }
        this.#reverseInstanceIndex.delete(targetId);
    }

    #handleRegistryChange(event: ObjectRegistryChangeEvent): void {
        if (event.kind === "control" || (event.kind === "policy" && event.ctxId === undefined)) {
            this.#cache.clear();
            return;
        }
        if (event.kind === "policy") {
            this.#invalidateContextCache(event.ctxId!);
            return;
        }
        this.#cache.delete("root");
        if (event.kind === "definition") {
            this.#cache.clear();
            return;
        }
        if (event.kind === "context") {
            if (event.ctxId !== undefined) {
                if (event.removed) this.#clearContextInternal(event.ctxId);
                this.#invalidateContextCache(event.ctxId);
            } else this.#invalidateAllContextCaches();
            return;
        }
        if (event.instanceId === undefined) {
            this.#cache.clear();
            return;
        }
        if (event.kind === "instance") {
            if (event.removed) this.#purgeRemovedInstanceRefs(event.instanceId);
            this.#invalidateAllContextCaches();
            return;
        }
        const targetId = event.instanceId.toLowerCase();
        for (const ctxId of this.#reverseInstanceIndex.get(targetId) ?? [])
            this.#invalidateContextCache(ctxId);
        for (const [key, view] of [...this.#cache.entries()])
            if (
                view.space.kind === "context" &&
                (view.space.entryInstanceId.trim().toLowerCase() === targetId ||
                    view.instancesById.has(targetId))
            )
                this.#cache.delete(key);
    }
}

const objErr = (
    code: ObjectErrorCode,
    layer: AuthDecisionLayer,
    message: string,
    details?: Readonly<Record<string, JsonValue>>,
): ObjectError => new ObjectError({ code, details, layer, message });
const freezeList = (xs?: readonly string[]): readonly string[] | undefined =>
    xs ? Object.freeze([...xs]) : undefined;
const deleteInstanceCapabilities = (state: ContextRefState, targetId: string): boolean => {
    let removed = false;
    for (const k of [...state.bindCapabilities.keys()])
        if (k.startsWith(`${targetId}:`)) {
            state.bindCapabilities.delete(k);
            removed = true;
        }
    return removed;
};
const assertValidTargetUuid = (value: string): string => {
    const t = value.trim().toLowerCase();
    if (!isValidInstanceUuid(t))
        throw objErr("object.invalidTarget", "path", `Invalid target instance UUID "${value}".`, {
            targetInstanceId: value,
        });
    return t;
};
const assertValidSegmentOrThrow = (capabilityId: string): void => {
    if (!isValidSegment(capabilityId))
        throw objErr("object.invalidTarget", "path", `Invalid capability id "${capabilityId}".`, {
            capabilityId,
        });
};
const hasMaintenanceMethod = (
    def:
        { readonly methods: readonly { readonly maintenanceWhenDisabled?: boolean }[] } | undefined,
): boolean => def?.methods.some((m) => m.maintenanceWhenDisabled === true) === true;
const isCapabilityAllowedByBundle = (
    capabilityId: string,
    perm: BundlePermission | undefined,
): boolean =>
    perm === undefined ||
    (!perm.denyCapabilities?.includes(capabilityId) &&
        (perm.allowCapabilities === undefined || perm.allowCapabilities.includes(capabilityId)));
const freezeBundlePermission = (p: BundlePermission): BundlePermission => {
    let allowMethods: Readonly<Record<string, readonly string[]>> | undefined;
    if (p.allowMethods !== undefined) {
        const copy = Object.create(null) as Record<string, readonly string[]>;
        for (const [k, methods] of Object.entries(p.allowMethods))
            defineOwn(copy, k, Object.freeze([...methods]));
        allowMethods = Object.freeze(copy);
    }
    return freezeCompact<BundlePermission>({
        allowCapabilities: freezeList(p.allowCapabilities),
        allowMethods,
        denyCapabilities: freezeList(p.denyCapabilities),
        readOnly: p.readOnly,
        requireWorkspace: p.requireWorkspace,
    });
};
const freezeCapabilityPermission = (p: CapabilityPermission): CapabilityPermission =>
    freezeCompact<CapabilityPermission>({
        allowedMethods: freezeList(p.allowedMethods),
        deniedMethods: freezeList(p.deniedMethods),
        readOnly: p.readOnly,
    });

// TypeBox accepts any integral Number. Constrain integer schemas without
// changing number fields, enum values, or the provider's shared declaration.
function inputSchema(schema: XSchema): XSchema {
    if (typeof schema === "boolean") return schema;
    const copy = structuredClone(schema);
    traverse(copy, function constrain(node: traverse.SchemaObject) {
        // json-schema-traverse 1.0 stops at these newer schema keywords.
        const { prefixItems, dependentSchemas, unevaluatedItems, unevaluatedProperties } = node;
        const nested: unknown[] = [
            ...(Array.isArray(prefixItems) ? prefixItems : []),
            ...Object.values(dependentSchemas ?? {}),
            unevaluatedItems,
            unevaluatedProperties,
        ];
        for (const child of nested) {
            if (typeof child === "object" && child !== null) traverse(child, constrain);
        }
        const type: unknown = node.type;
        if (
            type !== "integer" &&
            !(Array.isArray(type) && type.includes("integer") && !type.includes("number"))
        )
            return;
        node.minimum = Math.max(node.minimum ?? Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER);
        node.maximum = Math.min(node.maximum ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    });
    return copy;
}

export function validateMethodInput(
    namespaceId: string,
    method: CodeMethodDescriptor,
    rawInput: JsonValue | undefined,
): JsonValue {
    const input = rawInput === undefined ? {} : rawInput;
    const [valid, errors] = Errors(inputSchema(method.inputSchema as XSchema), input);
    if (valid) return input;
    const issues: string[] = [];
    for (const error of errors) {
        const path =
            error.instancePath
                .replace(/\/(\d+)(?=\/|$)/gu, "[$1]")
                .replaceAll("/", ".")
                .replace(/^\./u, "") || "$";
        switch (error.keyword) {
            case "required":
                for (const key of error.params.requiredProperties)
                    issues.push(`${path} missing required "${key}"`);
                break;
            case "additionalProperties":
                for (const key of error.params.additionalProperties)
                    issues.push(`${path} unexpected key "${key}"`);
                break;
            case "oneOf":
                issues.unshift(
                    error.params.passingSchemas.length === 0
                        ? `${path} does not match any allowed schema variant`
                        : `${path} must match exactly one allowed schema variant`,
                );
                break;
            case "type": {
                const value = Pointer.Get(input, error.instancePath);
                const actual =
                    value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
                const expected = error.params.type;
                issues.push(
                    Array.isArray(expected)
                        ? `${path} must be of type ${expected.join(" | ")} (got ${actual})`
                        : `${path} must be ${/^[aeiou]/u.test(expected) ? "an" : "a"} ${expected} (got ${actual})`,
                );
                break;
            }
            default:
                issues.push(`${path} ${error.message}`);
        }
    }
    const signature = formatMethodSignature(method, `devshell.${namespaceId}`);
    throw new TypeError(
        `Invalid arguments for devshell.${namespaceId}.${method.name}: ${issues.slice(0, 4).join("; ")}\nSignature:\n  ${signature}`,
    );
}

export function validateMethodCallInput(
    namespaceId: string,
    method: CodeMethodDescriptor,
    rawInput: JsonValue | undefined,
    options: {
        readonly handle?: boolean;
        readonly objectRequiresWorkspace?: boolean;
        readonly workspace?: string;
    },
): JsonValue {
    const validated = validateMethodInput(namespaceId, method, rawInput);
    const requiresWorkspace = method.requiresWorkspace ?? options.objectRequiresWorkspace;
    if (
        requiresWorkspace === true &&
        options.workspace === undefined &&
        !(Input.isRecord(validated) && typeof validated.workspace === "string")
    ) {
        const prefix = options.handle
            ? `Handle method devshell.${namespaceId}(...).${method.name}`
            : `Method devshell.${namespaceId}.${method.name}`;
        throw new TypeError(`${prefix} requires an active workspace.`);
    }
    return validated;
}
