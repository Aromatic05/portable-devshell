import { isRemoteInstanceAllowed, type JsonValue } from "@portable-devshell/shared";

import type {
    ProjectedCapabilityMount,
    ProjectedInstanceMount,
    SpaceProjection,
} from "./Projection.js";
import type { ObjectRegistry } from "./Registry.js";
import {
    ObjectError,
    containsExtensionActor,
    intersectBundlePermissions,
    intersectCapabilityPermissions,
    spaceKeyOf,
    type Actor,
    type AuthDecision,
    type AuthDecisionLayer,
    type BundlePermission,
    type CapabilityPermission,
    type DelegationCeiling,
    type ObjectDefinition,
    type ObjectErrorCode,
    type ObjectHandle,
    type ObjectMethodDescriptor,
    type ObjectMethodHandler,
    type Principal,
    type VisibleMethodEntry,
    type VisibleObjectEntry,
} from "./Types.js";

export interface ObjectInvokeOptions {
    readonly signal?: AbortSignal;
}

export interface ObjectDispatcherOptions {
    readonly projection: SpaceProjection;
    readonly registry: ObjectRegistry;
}

type ParsedObjectPath =
    | { readonly kind: "control"; readonly objectId: string }
    | { readonly kind: "contexts"; readonly ctxId?: string }
    | { readonly kind: "context" }
    | {
          readonly capabilityId?: string;
          readonly instanceKey: string;
          readonly kind: "instance";
      };

/**
 * Unified path resolution, authorization evaluation (`explain`), discovery
 * projection (`visibleObjects`), and method dispatch (`invoke`) over
 * ObjectRegistry and SpaceProjection.
 */
export class ObjectDispatcher {
    readonly #registry: ObjectRegistry;
    readonly #projection: SpaceProjection;
    readonly #handlers = new Map<string, ObjectMethodHandler>();

    constructor(options: ObjectDispatcherOptions) {
        this.#registry = options.registry;
        this.#projection = options.projection;
    }

    registerHandler(
        definitionId: string,
        handler: ObjectMethodHandler,
    ): () => void {
        this.#handlers.set(definitionId, handler);
        return () => {
            if (this.#handlers.get(definitionId) === handler) {
                this.#handlers.delete(definitionId);
            }
        };
    }

    /**
     * Resolve `rawPath` within `principal.effectiveSpace` and return an
     * immutable `ObjectHandle`. Handles are never authorization credentials on
     * their own; every `invoke()` authoritatively re-verifies target UUID,
     * mount reference identity, space, policy, and delegation ceilings.
     */
    resolve(principal: Principal, rawPath: string): ObjectHandle {
        const result = this.#resolveInternal(principal, rawPath);
        if (!result.ok) {
            throw this.#toObjectError(principal, result.decision, rawPath);
        }
        return result.handle;
    }

    /**
     * Pure authorization evaluation for a path or existing `ObjectHandle` and
     * method name. Powers both `invoke()` and human CLI `auth explain`.
     */
    explain(
        principal: Principal,
        target: string | ObjectHandle,
        method: string,
    ): AuthDecision {
        const resolved =
            typeof target === "string"
                ? this.#resolveInternal(principal, target)
                : this.#revalidateHandle(principal, target);
        if (!resolved.ok) {
            return {
                ...resolved.decision,
                method,
            };
        }
        return this.#evaluateMethod(principal, resolved.handle, method);
    }

    async invoke(
        principal: Principal,
        target: string | ObjectHandle,
        method: string,
        input: JsonValue,
        options: ObjectInvokeOptions = {},
    ): Promise<JsonValue | undefined> {
        const resolved =
            typeof target === "string"
                ? this.#resolveInternal(principal, target)
                : this.#revalidateHandle(principal, target);
        if (!resolved.ok) {
            throw this.#toObjectError(
                principal,
                { ...resolved.decision, method },
                typeof target === "string"
                    ? target
                    : (target.resolvedPath ?? target.path),
            );
        }
        const handle = resolved.handle;
        const displayPath = handle.resolvedPath ?? handle.path;
        const decision = this.#evaluateMethod(principal, handle, method);
        if (!decision.allowed) {
            throw this.#toObjectError(principal, decision, displayPath);
        }

        const handler = this.#handlers.get(handle.definitionId);
        if (handler === undefined) {
            throw this.#toObjectError(
                principal,
                {
                    allowed: false,
                    code: "object.notFound",
                    layer: "path",
                    method,
                    path: displayPath,
                    reason: `No handler registered for object definition "${handle.definitionId}".`,
                    targetUuid: handle.uuid,
                },
                displayPath,
            );
        }
        const signal = options.signal ?? new AbortController().signal;
        return await handler(handle, method, input, {
            decision,
            principal,
            signal,
        });
    }

    /**
     * Audience-aware discovery view of objects visible to `principal`:
     * - `model`: strictly omits unauthorized objects/methods and returns a
     *   trimmed `definition` containing only allowed methods.
     * - `human`: includes mounted objects in the space and marks restricted
     *   methods with `allowed: false` + `deniedReason`.
     */
    visibleObjects(principal: Principal): readonly VisibleObjectEntry[] {
        if (!this.#isPrincipalStructuralAccessValid(principal)) {
            return [];
        }
        const view = this.#projection.project(principal.effectiveSpace);
        if (!view.contextActive) {
            return [];
        }
        const results: VisibleObjectEntry[] = [];

        const pushIfVisible = (handle: ObjectHandle): void => {
            if (
                principal.delegationCeiling !== undefined &&
                checkDelegationResolve(handle, principal.delegationCeiling) !==
                    undefined
            ) {
                return;
            }
            const definition = this.#registry.getDefinition(handle.definitionId);
            if (definition === undefined) return;
            const methods: VisibleMethodEntry[] = [];
            const allowedDescriptors: ObjectMethodDescriptor[] = [];
            for (const descriptor of definition.methods) {
                const decision = this.#evaluateMethod(
                    principal,
                    handle,
                    descriptor.name,
                );
                if (decision.allowed) {
                    methods.push({ allowed: true, descriptor });
                    allowedDescriptors.push(descriptor);
                } else if (principal.audience === "human") {
                    methods.push({
                        allowed: false,
                        deniedReason: decision.reason,
                        descriptor,
                    });
                }
            }
            if (principal.audience === "model" && methods.length === 0) {
                return;
            }
            const exposedDefinition: ObjectDefinition =
                principal.audience === "model"
                    ? Object.freeze({
                          ...definition,
                          methods: Object.freeze(allowedDescriptors),
                      })
                    : definition;
            results.push({
                definition: exposedDefinition,
                ...(handle.disabledMaintenanceFacet === true
                    ? { disabledMaintenanceFacet: true }
                    : {}),
                handle,
                methods,
            });
        };

        for (const controlMount of view.controlObjects.values()) {
            const controlObj = controlMount.object;
            pushIfVisible(
                Object.freeze({
                    ...(controlMount.permission === undefined
                        ? {}
                        : { capabilityPermission: controlMount.permission }),
                    ...(controlMount.controlRefId === undefined
                        ? {}
                        : { controlRefId: controlMount.controlRefId }),
                    definitionId: controlObj.definitionId,
                    kind: "control",
                    objectId: controlObj.objectId,
                    path: `/control/${controlObj.objectId}`,
                    resolvedEpoch: view.epoch,
                    resolvedPath: `/control/${controlObj.objectId}`,
                    resolvedRevision: controlObj.revision,
                    spaceKey: view.spaceKey,
                    uuid: controlObj.uuid,
                }),
            );
        }

        if (principal.effectiveSpace.kind === "root") {
            for (const ctxMount of view.contexts.values()) {
                if (this.#registry.getDefinition("context") === undefined) break;
                pushIfVisible(
                    Object.freeze({
                        ctxId: ctxMount.context.ctxId,
                        definitionId: "context",
                        ...(ctxMount.disabledMaintenanceFacet
                            ? { disabledMaintenanceFacet: true }
                            : {}),
                        kind: "context",
                        objectId: ctxMount.context.ctxId,
                        path: ctxMount.path,
                        resolvedEpoch: view.epoch,
                        resolvedPath: ctxMount.path,
                        resolvedRevision: ctxMount.context.revision,
                        spaceKey: view.spaceKey,
                        uuid: ctxMount.context.uuid,
                    }),
                );
            }
        } else if (
            view.selfContext !== undefined &&
            this.#registry.getDefinition("context") !== undefined
        ) {
            pushIfVisible(
                Object.freeze({
                    ctxId: view.selfContext.ctxId,
                    definitionId: "context",
                    kind: "context",
                    objectId: "context",
                    path: "/context",
                    resolvedEpoch: view.epoch,
                    resolvedPath: "/context",
                    resolvedRevision: view.selfContext.revision,
                    spaceKey: view.spaceKey,
                    uuid: view.selfContext.uuid,
                }),
            );
        }

        const hasBundleDefinition =
            this.#registry.getDefinition("instance-bundle") !== undefined;
        for (const mount of view.instancesByName.values()) {
            if (hasBundleDefinition && mount.bundleMountable) {
                pushIfVisible(
                    Object.freeze({
                        ...(mount.bundlePermission === undefined
                            ? {}
                            : { bundlePermission: mount.bundlePermission }),
                        ...(mount.bundleRefId === undefined
                            ? {}
                            : { bundleRefId: mount.bundleRefId }),
                        definitionId: "instance-bundle",
                        ...(mount.bundleDisabledMaintenanceFacet
                            ? { disabledMaintenanceFacet: true }
                            : {}),
                        instanceId: mount.instance.id,
                        instanceName: mount.instance.name,
                        kind: "instance-bundle",
                        objectId: mount.instance.name,
                        path: mount.path,
                        resolvedEpoch: view.epoch,
                        resolvedPath: mount.path,
                        resolvedRevision: mount.instance.revision,
                        spaceKey: view.spaceKey,
                        uuid: mount.instance.id,
                        ...(mount.workspace === undefined
                            ? {}
                            : { workspace: mount.workspace }),
                    }),
                );
            }
            for (const capMount of mount.capabilities.values()) {
                pushIfVisible(
                    this.#buildCapabilityHandle(
                        view.epoch,
                        view.spaceKey,
                        mount,
                        capMount,
                        capMount.path,
                    ),
                );
            }
        }

        return results;
    }

    #resolveInternal(
        principal: Principal,
        rawPath: string,
    ):
        | { readonly handle: ObjectHandle; readonly ok: true }
        | { readonly decision: AuthDecision; readonly ok: false } {
        const parsed = parseObjectPath(rawPath);
        if (parsed === undefined) {
            return {
                decision: {
                    allowed: false,
                    code: "object.invalidPath",
                    layer: "path",
                    path: rawPath,
                    reason: `Invalid object path "${rawPath}".`,
                },
                ok: false,
            };
        }

        const principalFailure = this.#validatePrincipal(principal, rawPath);
        if (principalFailure !== undefined) {
            return { decision: principalFailure, ok: false };
        }

        const view = this.#projection.project(principal.effectiveSpace);
        if (!view.contextActive) {
            return {
                decision: this.#deny(
                    principal,
                    "space",
                    `Context space "${spaceKeyOf(principal.effectiveSpace)}" is inactive, removed, or mismatched with its entry instance.`,
                    { path: rawPath },
                ),
                ok: false,
            };
        }

        let handle: ObjectHandle;
        if (parsed.kind === "control") {
            const controlMount = view.controlObjects.get(parsed.objectId);
            if (
                controlMount === undefined ||
                controlMount.object.status !== "active"
            ) {
                if (principal.effectiveSpace.kind !== "root") {
                    return {
                        decision: this.#deny(
                            principal,
                            "space",
                            `Control path "${rawPath}" is not mounted in this space.`,
                            { path: rawPath },
                        ),
                        ok: false,
                    };
                }
                return {
                    decision: {
                        allowed: false,
                        code: "object.notFound",
                        layer: "path",
                        path: rawPath,
                        reason: `Control object "${parsed.objectId}" was not found.`,
                    },
                    ok: false,
                };
            }
            const controlObj = controlMount.object;
            handle = Object.freeze({
                ...(controlMount.permission === undefined
                    ? {}
                    : { capabilityPermission: controlMount.permission }),
                ...(controlMount.controlRefId === undefined
                    ? {}
                    : { controlRefId: controlMount.controlRefId }),
                definitionId: controlObj.definitionId,
                kind: "control",
                objectId: controlObj.objectId,
                path: `/control/${controlObj.objectId}`,
                resolvedEpoch: view.epoch,
                resolvedPath: rawPath,
                resolvedRevision: controlObj.revision,
                spaceKey: view.spaceKey,
                uuid: controlObj.uuid,
            });
        } else if (parsed.kind === "contexts") {
            if (principal.effectiveSpace.kind !== "root") {
                return {
                    decision: this.#deny(
                        principal,
                        "space",
                        `Context administration path "${rawPath}" is only mounted in the owner root space.`,
                        { path: rawPath },
                    ),
                    ok: false,
                };
            }
            if (parsed.ctxId === undefined) {
                const controlMount = view.controlObjects.get("contexts");
                const controlObj = controlMount?.object;
                if (controlObj === undefined || controlObj.status !== "active") {
                    return {
                        decision: {
                            allowed: false,
                            code: "object.notFound",
                            layer: "path",
                            path: rawPath,
                            reason: `Contexts collection object is not mounted.`,
                        },
                        ok: false,
                    };
                }
                handle = Object.freeze({
                    definitionId: controlObj.definitionId,
                    kind: "control",
                    objectId: controlObj.objectId,
                    path: "/contexts",
                    resolvedEpoch: view.epoch,
                    resolvedPath: rawPath,
                    resolvedRevision: controlObj.revision,
                    spaceKey: view.spaceKey,
                    uuid: controlObj.uuid,
                });
            } else {
                const ctxMount = view.contexts.get(parsed.ctxId);
                if (ctxMount === undefined) {
                    return {
                        decision: {
                            allowed: false,
                            code: "object.notFound",
                            layer: "path",
                            path: rawPath,
                            reason: `Context "${parsed.ctxId}" was not found.`,
                        },
                        ok: false,
                    };
                }
                handle = Object.freeze({
                    ctxId: ctxMount.context.ctxId,
                    definitionId: "context",
                    ...(ctxMount.disabledMaintenanceFacet
                        ? { disabledMaintenanceFacet: true }
                        : {}),
                    kind: "context",
                    objectId: ctxMount.context.ctxId,
                    path: ctxMount.path,
                    resolvedEpoch: view.epoch,
                    resolvedPath: rawPath,
                    resolvedRevision: ctxMount.context.revision,
                    spaceKey: view.spaceKey,
                    uuid: ctxMount.context.uuid,
                });
            }
        } else if (parsed.kind === "context") {
            if (principal.effectiveSpace.kind !== "context") {
                return {
                    decision: {
                        allowed: false,
                        code: "object.notFound",
                        layer: "space",
                        path: rawPath,
                        reason: `/context is only mounted inside a stateful Context space.`,
                    },
                    ok: false,
                };
            }
            if (view.selfContext === undefined) {
                return {
                    decision: this.#deny(
                        principal,
                        "space",
                        `Stateless or inactive context "${principal.effectiveSpace.ctxId}" does not mount a mutable /context object.`,
                        { path: rawPath },
                    ),
                    ok: false,
                };
            }
            handle = Object.freeze({
                ctxId: view.selfContext.ctxId,
                definitionId: "context",
                kind: "context",
                objectId: "context",
                path: "/context",
                resolvedEpoch: view.epoch,
                resolvedPath: rawPath,
                resolvedRevision: view.selfContext.revision,
                spaceKey: view.spaceKey,
                uuid: view.selfContext.uuid,
            });
        } else {
            // `/instances/<instanceKey>` or `/instances/<instanceKey>/<capabilityId>`
            const byName = view.instancesByName.get(parsed.instanceKey);
            const mount = byName ?? view.instancesByAlias.get(parsed.instanceKey);
            const resolvedAlias =
                byName === undefined && mount !== undefined
                    ? parsed.instanceKey
                    : undefined;
            if (mount === undefined) {
                return {
                    decision: this.#explainMissingInstance(
                        principal,
                        parsed.instanceKey,
                        rawPath,
                        view.maskedInstanceIds,
                    ),
                    ok: false,
                };
            }

            if (parsed.capabilityId === undefined) {
                if (!mount.bundleMountable) {
                    return {
                        decision: {
                            allowed: false,
                            code: "object.notFound",
                            layer: "status",
                            path: rawPath,
                            reason: `Instance bundle "${mount.instance.name}" is disabled or stopped.`,
                            targetUuid: mount.instance.id,
                        },
                        ok: false,
                    };
                }
                handle = Object.freeze({
                    ...(mount.bundlePermission === undefined
                        ? {}
                        : { bundlePermission: mount.bundlePermission }),
                    ...(mount.bundleRefId === undefined
                        ? {}
                        : { bundleRefId: mount.bundleRefId }),
                    definitionId: "instance-bundle",
                    ...(mount.bundleDisabledMaintenanceFacet
                        ? { disabledMaintenanceFacet: true }
                        : {}),
                    instanceId: mount.instance.id,
                    instanceName: mount.instance.name,
                    kind: "instance-bundle",
                    objectId: mount.instance.name,
                    path: mount.path,
                    ...(resolvedAlias === undefined ? {} : { resolvedAlias }),
                    resolvedEpoch: view.epoch,
                    resolvedPath: rawPath,
                    resolvedRevision: mount.instance.revision,
                    spaceKey: view.spaceKey,
                    uuid: mount.instance.id,
                    ...(mount.workspace === undefined
                        ? {}
                        : { workspace: mount.workspace }),
                });
            } else {
                const capMount = mount.capabilities.get(parsed.capabilityId);
                if (capMount === undefined) {
                    return {
                        decision: this.#explainMissingCapability(
                            principal,
                            mount,
                            parsed.capabilityId,
                            rawPath,
                        ),
                        ok: false,
                    };
                }
                handle = this.#buildCapabilityHandle(
                    view.epoch,
                    view.spaceKey,
                    mount,
                    capMount,
                    rawPath,
                    resolvedAlias,
                );
            }
        }

        // Enforce delegation ceiling at resolve time as well so extensions
        // cannot resolve handles to objects outside their granted ceiling.
        if (principal.delegationCeiling !== undefined) {
            const delegationReason = checkDelegationResolve(
                handle,
                principal.delegationCeiling,
            );
            if (delegationReason !== undefined) {
                return {
                    decision: this.#deny(principal, "delegation", delegationReason, {
                        path: rawPath,
                        targetUuid: handle.uuid,
                    }),
                    ok: false,
                };
            }
        }

        return { handle, ok: true };
    }

    /**
     * Authoritatively reconstruct and re-verify an existing `ObjectHandle`
     * strictly from live Registry + Projection state by stable target UUID and
     * original explicit mount reference identity. Never spreads untrusted
     * fields from `handle` and never auto-reroutes or widens permissions.
     */
    #revalidateHandle(
        principal: Principal,
        handle: ObjectHandle,
    ):
        | { readonly handle: ObjectHandle; readonly ok: true }
        | { readonly decision: AuthDecision; readonly ok: false } {
        const displayPath = handle.resolvedPath ?? handle.path;
        const principalFailure = this.#validatePrincipal(
            principal,
            displayPath,
            handle.uuid,
        );
        if (principalFailure !== undefined) {
            return { decision: principalFailure, ok: false };
        }

        const currentSpaceKey = spaceKeyOf(principal.effectiveSpace);
        if (handle.spaceKey !== currentSpaceKey) {
            return {
                decision: this.#deny(
                    principal,
                    "handle",
                    `Handle resolved in space "${handle.spaceKey}" cannot be used in space "${currentSpaceKey}".`,
                    { path: displayPath, targetUuid: handle.uuid },
                ),
                ok: false,
            };
        }

        const view = this.#projection.project(principal.effectiveSpace);
        if (!view.contextActive) {
            return {
                decision: this.#deny(
                    principal,
                    "space",
                    `Context space "${currentSpaceKey}" is no longer active.`,
                    { path: displayPath, targetUuid: handle.uuid },
                ),
                ok: false,
            };
        }

        let rebuilt: ObjectHandle;

        if (handle.kind === "control") {
            const liveMount = view.controlObjects.get(handle.objectId);
            const live = liveMount?.object;
            if (
                liveMount === undefined ||
                live === undefined ||
                live.kind !== "control" ||
                live.uuid !== handle.uuid ||
                live.status !== "active"
            ) {
                return {
                    decision: {
                        allowed: false,
                        code: "object.notFound",
                        layer: "handle",
                        path: displayPath,
                        reason: `Control object "${handle.objectId}" is no longer available.`,
                        targetUuid: handle.uuid,
                    },
                    ok: false,
                };
            }
            if (
                handle.controlRefId !== undefined &&
                liveMount.controlRefId !== handle.controlRefId
            ) {
                return {
                    decision: {
                        allowed: false,
                        code: "object.notFound",
                        layer: "handle",
                        path: displayPath,
                        reason: `Explicit control mount for handle "${displayPath}" was revoked or replaced.`,
                        targetUuid: handle.uuid,
                    },
                    ok: false,
                };
            }
            const effectiveControlPerm = intersectCapabilityPermissions(
                handle.capabilityPermission,
                liveMount.permission,
            );
            const canonicalPath =
                handle.path === "/contexts" && live.objectId === "contexts"
                    ? "/contexts"
                    : `/control/${live.objectId}`;
            rebuilt = Object.freeze({
                ...(effectiveControlPerm === undefined
                    ? {}
                    : { capabilityPermission: effectiveControlPerm }),
                ...(liveMount.controlRefId === undefined
                    ? {}
                    : { controlRefId: liveMount.controlRefId }),
                definitionId: live.definitionId,
                kind: "control",
                objectId: live.objectId,
                path: canonicalPath,
                resolvedEpoch: view.epoch,
                resolvedPath: displayPath,
                resolvedRevision: live.revision,
                spaceKey: view.spaceKey,
                uuid: live.uuid,
            });
        } else if (handle.kind === "context") {
            if (principal.effectiveSpace.kind === "root") {
                const ctxMount =
                    handle.ctxId === undefined
                        ? undefined
                        : view.contexts.get(handle.ctxId);
                if (
                    ctxMount === undefined ||
                    ctxMount.context.uuid !== handle.uuid
                ) {
                    return {
                        decision: {
                            allowed: false,
                            code: "object.notFound",
                            layer: "handle",
                            path: displayPath,
                            reason: `Context handle "${displayPath}" is no longer available.`,
                            targetUuid: handle.uuid,
                        },
                        ok: false,
                    };
                }
                rebuilt = Object.freeze({
                    ctxId: ctxMount.context.ctxId,
                    definitionId: "context",
                    ...(ctxMount.disabledMaintenanceFacet
                        ? { disabledMaintenanceFacet: true }
                        : {}),
                    kind: "context",
                    objectId: ctxMount.context.ctxId,
                    path: ctxMount.path,
                    resolvedEpoch: view.epoch,
                    resolvedPath: displayPath,
                    resolvedRevision: ctxMount.context.revision,
                    spaceKey: view.spaceKey,
                    uuid: ctxMount.context.uuid,
                });
            } else {
                const liveSelf = view.selfContext;
                if (
                    liveSelf === undefined ||
                    liveSelf.uuid !== handle.uuid ||
                    liveSelf.status !== "active"
                ) {
                    return {
                        decision: {
                            allowed: false,
                            code: "object.notFound",
                            layer: "handle",
                            path: displayPath,
                            reason: `Context handle "${displayPath}" is no longer active.`,
                            targetUuid: handle.uuid,
                        },
                        ok: false,
                    };
                }
                rebuilt = Object.freeze({
                    ctxId: liveSelf.ctxId,
                    definitionId: "context",
                    kind: "context",
                    objectId: "context",
                    path: "/context",
                    resolvedEpoch: view.epoch,
                    resolvedPath: "/context",
                    resolvedRevision: liveSelf.revision,
                    spaceKey: view.spaceKey,
                    uuid: liveSelf.uuid,
                });
            }
        } else {
            // Instance bundle or instance capability: MUST match live target by stable UUID!
            if (handle.instanceId === undefined) {
                return {
                    decision: {
                        allowed: false,
                        code: "object.notFound",
                        layer: "handle",
                        path: displayPath,
                        reason: `Handle "${displayPath}" is missing its instance UUID.`,
                        targetUuid: handle.uuid,
                    },
                    ok: false,
                };
            }

            const mount = view.instancesById.get(handle.instanceId);
            if (mount === undefined) {
                const liveById = this.#registry.getInstanceById(handle.instanceId);
                if (liveById === undefined) {
                    return {
                        decision: {
                            allowed: false,
                            code: "object.notFound",
                            layer: "handle",
                            path: displayPath,
                            reason: `Instance ${handle.instanceName ?? handle.instanceId} (uuid ${handle.instanceId}) no longer exists.`,
                            targetUuid: handle.uuid,
                        },
                        ok: false,
                    };
                }
                return {
                    decision: this.#explainMissingInstanceById(
                        principal,
                        liveById.id,
                        liveById.name,
                        displayPath,
                        view.maskedInstanceIds,
                    ),
                    ok: false,
                };
            }

            // RFC §13.5 #1: if this handle was resolved through an explicit
            // bind-bundle ref or user alias, removing/replacing that mount OR
            // shadowing that alias MUST invalidate the handle rather than
            // silently rerouting to another path.
            if (
                handle.bundleRefId !== undefined &&
                mount.bundleRefId !== handle.bundleRefId
            ) {
                return {
                    decision: {
                        allowed: false,
                        code: "object.notFound",
                        layer: "handle",
                        path: displayPath,
                        reason: `Explicit bundle mount for handle "${displayPath}" was revoked or replaced.`,
                        targetUuid: handle.uuid,
                    },
                    ok: false,
                };
            }
            if (
                handle.resolvedAlias !== undefined &&
                !mount.aliases.includes(handle.resolvedAlias)
            ) {
                return {
                    decision: {
                        allowed: false,
                        code: "object.notFound",
                        layer: "handle",
                        path: displayPath,
                        reason: `Alias "${handle.resolvedAlias}" for handle "${displayPath}" is no longer mounted.`,
                        targetUuid: handle.uuid,
                    },
                    ok: false,
                };
            }

            const effectiveBundlePerm = intersectBundlePermissions(
                handle.bundlePermission,
                mount.bundlePermission,
            );

            if (handle.kind === "instance-bundle") {
                if (mount.instance.id !== handle.uuid) {
                    return {
                        decision: {
                            allowed: false,
                            code: "object.notFound",
                            layer: "handle",
                            path: displayPath,
                            reason: `Instance bundle UUID mismatch for "${displayPath}".`,
                            targetUuid: handle.uuid,
                        },
                        ok: false,
                    };
                }
                if (!mount.bundleMountable) {
                    return {
                        decision: {
                            allowed: false,
                            code: "object.notFound",
                            layer: "status",
                            path: displayPath,
                            reason: `Instance bundle "${mount.instance.name}" is disabled or stopped.`,
                            targetUuid: mount.instance.id,
                        },
                        ok: false,
                    };
                }
                rebuilt = Object.freeze({
                    ...(effectiveBundlePerm === undefined
                        ? {}
                        : { bundlePermission: effectiveBundlePerm }),
                    ...(mount.bundleRefId === undefined
                        ? {}
                        : { bundleRefId: mount.bundleRefId }),
                    definitionId: "instance-bundle",
                    ...(mount.bundleDisabledMaintenanceFacet
                        ? { disabledMaintenanceFacet: true }
                        : {}),
                    instanceId: mount.instance.id,
                    instanceName: mount.instance.name,
                    kind: "instance-bundle",
                    objectId: mount.instance.name,
                    path: mount.path,
                    ...(handle.resolvedAlias === undefined
                        ? {}
                        : { resolvedAlias: handle.resolvedAlias }),
                    resolvedEpoch: view.epoch,
                    resolvedPath: displayPath,
                    resolvedRevision: mount.instance.revision,
                    spaceKey: view.spaceKey,
                    uuid: mount.instance.id,
                    ...(mount.workspace === undefined
                        ? {}
                        : { workspace: mount.workspace }),
                });
            } else {
                const capId = handle.capabilityId ?? handle.objectId;
                const capMount = mount.capabilities.get(capId);
                if (
                    capMount === undefined ||
                    capMount.capability.uuid !== handle.uuid
                ) {
                    return {
                        decision: this.#explainMissingCapability(
                            principal,
                            mount,
                            capId,
                            displayPath,
                        ),
                        ok: false,
                    };
                }
                if (
                    handle.capabilityRefId !== undefined &&
                    capMount.capabilityRefId !== handle.capabilityRefId
                ) {
                    return {
                        decision: {
                            allowed: false,
                            code: "object.notFound",
                            layer: "handle",
                            path: displayPath,
                            reason: `Explicit capability mount for handle "${displayPath}" was revoked or replaced.`,
                            targetUuid: handle.uuid,
                        },
                        ok: false,
                    };
                }
                const effectiveCapPerm = intersectCapabilityPermissions(
                    handle.capabilityPermission,
                    capMount.permission,
                );
                rebuilt = Object.freeze({
                    ...(effectiveBundlePerm === undefined
                        ? {}
                        : { bundlePermission: effectiveBundlePerm }),
                    ...(mount.bundleRefId === undefined
                        ? {}
                        : { bundleRefId: mount.bundleRefId }),
                    capabilityId: capMount.capability.objectId,
                    ...(effectiveCapPerm === undefined
                        ? {}
                        : { capabilityPermission: effectiveCapPerm }),
                    ...(capMount.capabilityRefId === undefined
                        ? {}
                        : { capabilityRefId: capMount.capabilityRefId }),
                    definitionId: capMount.capability.definitionId,
                    ...(capMount.disabledMaintenanceFacet
                        ? { disabledMaintenanceFacet: true }
                        : {}),
                    instanceId: mount.instance.id,
                    instanceName: mount.instance.name,
                    kind: "capability",
                    objectId: capMount.capability.objectId,
                    path: capMount.path,
                    ...(handle.resolvedAlias === undefined
                        ? {}
                        : { resolvedAlias: handle.resolvedAlias }),
                    resolvedEpoch: view.epoch,
                    resolvedPath: displayPath,
                    resolvedRevision: capMount.capability.revision,
                    spaceKey: view.spaceKey,
                    uuid: capMount.capability.uuid,
                    ...(mount.workspace === undefined
                        ? {}
                        : { workspace: mount.workspace }),
                });
            }
        }

        if (principal.delegationCeiling !== undefined) {
            const delegationReason = checkDelegationResolve(
                rebuilt,
                principal.delegationCeiling,
            );
            if (delegationReason !== undefined) {
                return {
                    decision: this.#deny(principal, "delegation", delegationReason, {
                        path: displayPath,
                        targetUuid: rebuilt.uuid,
                    }),
                    ok: false,
                };
            }
        }

        return { handle: rebuilt, ok: true };
    }

    #evaluateMethod(
        principal: Principal,
        handle: ObjectHandle,
        methodName: string,
    ): AuthDecision {
        const displayPath = handle.resolvedPath ?? handle.path;
        const principalFailure = this.#validatePrincipal(
            principal,
            displayPath,
            handle.uuid,
            methodName,
        );
        if (principalFailure !== undefined) {
            return principalFailure;
        }

        const definition = this.#registry.getDefinition(handle.definitionId);
        if (definition === undefined) {
            return {
                allowed: false,
                code: "object.notFound",
                layer: "path",
                method: methodName,
                path: displayPath,
                reason: `Object definition "${handle.definitionId}" is not registered.`,
                targetUuid: handle.uuid,
            };
        }
        const method = definition.methods.find((entry) => entry.name === methodName);
        if (method === undefined) {
            return {
                allowed: false,
                code: "object.notFound",
                layer: "path",
                method: methodName,
                path: displayPath,
                reason: `Method "${methodName}" does not exist on ${displayPath}.`,
                targetUuid: handle.uuid,
            };
        }

        // Disabled/inactive maintenance Facet (Owner root space only): reject non-maintenance methods.
        if (
            handle.disabledMaintenanceFacet === true &&
            method.maintenanceWhenDisabled !== true
        ) {
            return {
                allowed: false,
                code:
                    principal.audience === "model"
                        ? "object.notFound"
                        : "object.permissionDenied",
                layer: "status",
                method: methodName,
                path: displayPath,
                reason: `Object "${displayPath}" is disabled or stopped; only maintenance methods are permitted while inactive.`,
                targetUuid: handle.uuid,
            };
        }

        // Method visibility layer (uses authoritative Context stateless state)
        const visibilityCheck = this.#checkVisibility(principal, handle, method);
        if (visibilityCheck !== undefined) {
            return this.#deny(principal, "visibility", visibilityCheck, {
                method: methodName,
                path: displayPath,
                targetUuid: handle.uuid,
            });
        }

        // Single-path BundlePermission layer
        const bundleCheck = checkBundlePermission(
            handle,
            method,
            handle.bundlePermission,
            handle.workspace,
        );
        if (bundleCheck !== undefined) {
            return this.#deny(principal, "bundle-permission", bundleCheck, {
                method: methodName,
                path: displayPath,
                targetUuid: handle.uuid,
            });
        }

        // Single-path CapabilityPermission layer
        const capCheck = checkCapabilityPermission(
            method,
            handle.capabilityPermission,
        );
        if (capCheck !== undefined) {
            return this.#deny(principal, "capability-permission", capCheck, {
                method: methodName,
                path: displayPath,
                targetUuid: handle.uuid,
            });
        }

        // Plugin / extension DelegationCeiling intersection layer (caps even Owner!)
        if (principal.delegationCeiling !== undefined) {
            const delegationCheck = checkDelegationMethod(
                handle,
                methodName,
                principal.delegationCeiling,
            );
            if (delegationCheck !== undefined) {
                return this.#deny(principal, "delegation", delegationCheck, {
                    method: methodName,
                    path: displayPath,
                    targetUuid: handle.uuid,
                });
            }
        }

        return {
            allowed: true,
            layer: "allowed",
            method: methodName,
            path: displayPath,
            reason: "Authorized.",
            targetUuid: handle.uuid,
        };
    }

    #checkVisibility(
        principal: Principal,
        handle: ObjectHandle,
        method: ObjectMethodDescriptor,
    ): string | undefined {
        if (method.visibility === "owner") {
            if (
                principal.effectiveSpace.kind !== "root" ||
                !hasOwnerRootAuthority(principal.actor)
            ) {
                return `Method "${method.name}" requires owner root authority.`;
            }
        }

        // Authoritative statelessness check for both Context spaces and target Context objects.
        const callerIsStateless =
            principal.effectiveSpace.kind === "context" &&
            (principal.effectiveSpace.stateless === true ||
                this.#registry.getContext(principal.effectiveSpace.ctxId)
                    ?.stateless === true);
        if (method.visibility === "context" && callerIsStateless) {
            return `Method "${method.name}" requires a stateful Context.`;
        }
        if (
            handle.kind === "context" &&
            handle.ctxId !== undefined &&
            this.#registry.getContext(handle.ctxId)?.stateless === true &&
            (method.mutating === true || method.visibility === "context")
        ) {
            return `Target context "${handle.ctxId}" is a frozen stateless Context.`;
        }
        return undefined;
    }

    #validatePrincipal(
        principal: Principal,
        path?: string,
        targetUuid?: string,
        method?: string,
    ): AuthDecision | undefined {
        if (
            principal.effectiveSpace.kind === "root" &&
            !hasOwnerRootAuthority(principal.actor)
        ) {
            return this.#deny(
                principal,
                "space",
                `Actor "${principal.actor.kind}" cannot access root namespace.`,
                {
                    ...(method === undefined ? {} : { method }),
                    ...(path === undefined ? {} : { path }),
                    ...(targetUuid === undefined ? {} : { targetUuid }),
                },
            );
        }
        if (principal.effectiveSpace.kind === "context") {
            const actorEntry = extractActorEntryInstanceId(principal.actor);
            if (
                actorEntry !== undefined &&
                actorEntry !==
                    principal.effectiveSpace.entryInstanceId.trim().toLowerCase()
            ) {
                return this.#deny(
                    principal,
                    "space",
                    `Actor entry instance "${actorEntry}" does not match effectiveSpace entry instance.`,
                    {
                        ...(method === undefined ? {} : { method }),
                        ...(path === undefined ? {} : { path }),
                        ...(targetUuid === undefined ? {} : { targetUuid }),
                    },
                );
            }
        }
        if (
            containsExtensionActor(principal.actor) &&
            principal.delegationCeiling === undefined
        ) {
            return this.#deny(
                principal,
                "delegation",
                "Extension principal must carry an explicit delegationCeiling.",
                {
                    ...(method === undefined ? {} : { method }),
                    ...(path === undefined ? {} : { path }),
                    ...(targetUuid === undefined ? {} : { targetUuid }),
                },
            );
        }
        return undefined;
    }

    #isPrincipalStructuralAccessValid(principal: Principal): boolean {
        return this.#validatePrincipal(principal) === undefined;
    }

    #buildCapabilityHandle(
        epoch: number,
        spaceKey: string,
        mount: ProjectedInstanceMount,
        capMount: ProjectedCapabilityMount,
        resolvedPath: string,
        resolvedAlias?: string,
    ): ObjectHandle {
        return Object.freeze({
            ...(mount.bundlePermission === undefined
                ? {}
                : { bundlePermission: mount.bundlePermission }),
            ...(mount.bundleRefId === undefined
                ? {}
                : { bundleRefId: mount.bundleRefId }),
            capabilityId: capMount.capability.objectId,
            ...(capMount.permission === undefined
                ? {}
                : { capabilityPermission: capMount.permission }),
            ...(capMount.capabilityRefId === undefined
                ? {}
                : { capabilityRefId: capMount.capabilityRefId }),
            definitionId: capMount.capability.definitionId,
            ...(capMount.disabledMaintenanceFacet
                ? { disabledMaintenanceFacet: true }
                : {}),
            instanceId: mount.instance.id,
            instanceName: mount.instance.name,
            kind: "capability",
            objectId: capMount.capability.objectId,
            path: capMount.path,
            ...(resolvedAlias === undefined ? {} : { resolvedAlias }),
            resolvedEpoch: epoch,
            resolvedPath,
            resolvedRevision: capMount.capability.revision,
            spaceKey,
            uuid: capMount.capability.uuid,
            ...(mount.workspace === undefined
                ? {}
                : { workspace: mount.workspace }),
        });
    }

    #explainMissingInstance(
        principal: Principal,
        instanceKey: string,
        rawPath: string,
        maskedIds: ReadonlySet<string>,
    ): AuthDecision {
        let live = this.#registry.getInstanceByName(instanceKey);
        if (live === undefined && principal.effectiveSpace.kind === "context") {
            const boundId = this.#projection.resolveBoundAlias(
                principal.effectiveSpace.ctxId,
                instanceKey,
            );
            if (boundId !== undefined) {
                live = this.#registry.getInstanceById(boundId);
            }
        }
        if (live === undefined) {
            return {
                allowed: false,
                code: "object.notFound",
                layer: "path",
                path: rawPath,
                reason: `Instance "${instanceKey}" was not found.`,
            };
        }
        return this.#explainMissingInstanceById(
            principal,
            live.id,
            live.name,
            rawPath,
            maskedIds,
        );
    }

    #explainMissingInstanceById(
        principal: Principal,
        instanceId: string,
        instanceName: string,
        rawPath: string,
        maskedIds: ReadonlySet<string>,
    ): AuthDecision {
        if (principal.effectiveSpace.kind === "context") {
            if (maskedIds.has(instanceId)) {
                return this.#deny(
                    principal,
                    "mask",
                    `Instance "${instanceName}" is masked in context "${principal.effectiveSpace.ctxId}".`,
                    { path: rawPath, targetUuid: instanceId },
                );
            }
            const contextRecord = this.#registry.getContext(
                principal.effectiveSpace.ctxId,
            );
            const entry =
                contextRecord === undefined
                    ? undefined
                    : this.#registry.getInstanceById(contextRecord.entryInstanceId);
            if (
                entry !== undefined &&
                entry.id !== instanceId &&
                !isRemoteInstanceAllowed(entry.name, instanceName, entry.remoteAcl)
            ) {
                return this.#deny(
                    principal,
                    "remote-acl",
                    `Instance "${instanceName}" is not permitted by security.remote on entry instance "${entry.name}".`,
                    { path: rawPath, targetUuid: instanceId },
                );
            }
        }
        return {
            allowed: false,
            code: "object.notFound",
            layer: "status",
            path: rawPath,
            reason: `Instance "${instanceName}" is disabled or unavailable.`,
            targetUuid: instanceId,
        };
    }

    #explainMissingCapability(
        principal: Principal,
        mount: ProjectedInstanceMount,
        capabilityId: string,
        rawPath: string,
    ): AuthDecision {
        const liveCap = this.#registry.getCapability(
            mount.instance.id,
            capabilityId,
        );
        if (liveCap === undefined || liveCap.status === "removed") {
            return {
                allowed: false,
                code: "object.notFound",
                layer: "path",
                path: rawPath,
                reason: `Capability "${capabilityId}" is not mounted on instance "${mount.instance.name}".`,
            };
        }
        if (liveCap.status !== "active" || !mount.instance.enabled || mount.instance.status !== "active") {
            return {
                allowed: false,
                code: "object.notFound",
                layer: "status",
                path: rawPath,
                reason: `Capability "${capabilityId}" is disabled or stopped on instance "${mount.instance.name}".`,
                targetUuid: liveCap.uuid,
            };
        }
        if (
            mount.bundlePermission !== undefined &&
            (mount.bundlePermission.denyCapabilities?.includes(capabilityId) ||
                (mount.bundlePermission.allowCapabilities !== undefined &&
                    !mount.bundlePermission.allowCapabilities.includes(capabilityId)))
        ) {
            return this.#deny(
                principal,
                "bundle-permission",
                `Capability "${capabilityId}" is excluded by bundle permission on ${mount.path}.`,
                { path: rawPath, targetUuid: liveCap.uuid },
            );
        }
        return {
            allowed: false,
            code: "object.notFound",
            layer: "status",
            path: rawPath,
            reason: `Capability "${capabilityId}" is unavailable on instance "${mount.instance.name}".`,
            targetUuid: liveCap.uuid,
        };
    }

    #deny(
        principal: Principal,
        layer: AuthDecisionLayer,
        reason: string,
        extra: {
            readonly method?: string;
            readonly path?: string;
            readonly targetUuid?: string;
        } = {},
    ): AuthDecision {
        const code: ObjectErrorCode =
            principal.audience === "model"
                ? "object.notFound"
                : "object.permissionDenied";
        return {
            allowed: false,
            code,
            layer,
            ...(extra.method === undefined ? {} : { method: extra.method }),
            ...(extra.path === undefined ? {} : { path: extra.path }),
            reason,
            ...(extra.targetUuid === undefined
                ? {}
                : { targetUuid: extra.targetUuid }),
        };
    }

    #toObjectError(
        principal: Principal,
        decision: AuthDecision,
        fallbackPath: string,
    ): ObjectError {
        const code = decision.code ?? "object.notFound";
        const path = decision.path ?? fallbackPath;
        if (principal.audience === "model" && code === "object.notFound") {
            return new ObjectError({
                code,
                details: { path },
                layer: "path",
                message: `Resource "${path}" was not found.`,
            });
        }
        return new ObjectError({
            code,
            details: {
                layer: decision.layer,
                path,
                ...(decision.method === undefined
                    ? {}
                    : { method: decision.method }),
                ...(decision.targetUuid === undefined
                    ? {}
                    : { targetUuid: decision.targetUuid }),
            },
            layer: decision.layer,
            message: decision.reason,
        });
    }
}

function hasOwnerRootAuthority(actor: Actor): boolean {
    if (actor.kind === "owner" || actor.kind === "system") return true;
    if (actor.kind === "extension") {
        return hasOwnerRootAuthority(actor.parentActor);
    }
    return false;
}

function extractActorEntryInstanceId(actor: Actor): string | undefined {
    if (actor.kind === "mcp-client") {
        return actor.entryInstanceId.trim().toLowerCase();
    }
    if (actor.kind === "extension") {
        return extractActorEntryInstanceId(actor.parentActor);
    }
    return undefined;
}

function checkBundlePermission(
    handle: ObjectHandle,
    method: ObjectMethodDescriptor,
    permission: BundlePermission | undefined,
    workspace: string | undefined,
): string | undefined {
    if (permission === undefined) return undefined;
    if (permission.readOnly === true && method.mutating === true) {
        return `Method "${method.name}" is mutating and blocked by read-only bundle permission.`;
    }
    if (
        permission.requireWorkspace === true &&
        method.requiresWorkspace === true &&
        workspace === undefined
    ) {
        return `Method "${method.name}" requires an attached workspace.`;
    }
    if (handle.kind === "capability") {
        const capabilityId = handle.capabilityId ?? handle.objectId;
        if (permission.denyCapabilities?.includes(capabilityId)) {
            return `Capability "${capabilityId}" is excluded by bundle denyCapabilities.`;
        }
        if (
            permission.allowCapabilities !== undefined &&
            !permission.allowCapabilities.includes(capabilityId)
        ) {
            return `Capability "${capabilityId}" is not in bundle allowCapabilities.`;
        }
        if (
            permission.allowMethods !== undefined &&
            Object.hasOwn(permission.allowMethods, capabilityId)
        ) {
            const allowedForCap = permission.allowMethods[capabilityId];
            if (
                allowedForCap !== undefined &&
                !allowedForCap.includes(method.name)
            ) {
                return `Method "${method.name}" is not in bundle allowMethods for capability "${capabilityId}".`;
            }
        }
    }
    return undefined;
}

function checkCapabilityPermission(
    method: ObjectMethodDescriptor,
    permission: CapabilityPermission | undefined,
): string | undefined {
    if (permission === undefined) return undefined;
    if (permission.readOnly === true && method.mutating === true) {
        return `Method "${method.name}" is mutating and blocked by read-only capability permission.`;
    }
    if (permission.deniedMethods?.includes(method.name)) {
        return `Method "${method.name}" is explicitly denied by capability permission.`;
    }
    if (
        permission.allowedMethods !== undefined &&
        !permission.allowedMethods.includes(method.name)
    ) {
        return `Method "${method.name}" is not in capability allowedMethods.`;
    }
    return undefined;
}

function checkDelegationResolve(
    handle: ObjectHandle,
    ceiling: DelegationCeiling,
): string | undefined {
    if (handle.kind === "control") {
        if (handle.path === "/contexts" || handle.objectId === "contexts") {
            return ceiling.allowContexts === true
                ? undefined
                : `Delegated plugin is not permitted to access contexts collection "${handle.path}".`;
        }
        return ceiling.allowControl === true
            ? undefined
            : `Delegated plugin is not permitted to access control object "${handle.path}".`;
    }
    if (handle.kind === "context") {
        return ceiling.allowContexts === true
            ? undefined
            : `Delegated plugin is not permitted to access context object "${handle.path}".`;
    }
    if (handle.kind === "instance-bundle") {
        if (!Object.hasOwn(ceiling.allowedCapabilities, "instance-bundle")) {
            return `Delegated plugin is not permitted to access instance bundle "${handle.path}".`;
        }
        const allowed = ceiling.allowedCapabilities["instance-bundle"];
        if (Array.isArray(allowed) && allowed.length === 0) {
            return `Delegated plugin has an empty method allowlist for instance bundle "${handle.path}".`;
        }
        return undefined;
    }
    const capId = handle.capabilityId ?? handle.objectId;
    if (!Object.hasOwn(ceiling.allowedCapabilities, capId)) {
        return `Delegated plugin does not have permission for capability "${capId}".`;
    }
    const allowed = ceiling.allowedCapabilities[capId];
    if (Array.isArray(allowed) && allowed.length === 0) {
        return `Delegated plugin has an empty method allowlist for capability "${capId}".`;
    }
    return undefined;
}

function checkDelegationMethod(
    handle: ObjectHandle,
    methodName: string,
    ceiling: DelegationCeiling,
): string | undefined {
    const resolveReason = checkDelegationResolve(handle, ceiling);
    if (resolveReason !== undefined) return resolveReason;
    if (handle.kind === "control" || handle.kind === "context") {
        return undefined;
    }
    if (handle.kind === "instance-bundle") {
        const allowed = ceiling.allowedCapabilities["instance-bundle"];
        if (
            allowed === undefined ||
            (allowed !== "*" && !allowed.includes(methodName))
        ) {
            return `Delegated plugin is not permitted to invoke "instance-bundle.${methodName}".`;
        }
        return undefined;
    }
    const capId = handle.capabilityId ?? handle.objectId;
    const allowed = Object.hasOwn(ceiling.allowedCapabilities, capId)
        ? ceiling.allowedCapabilities[capId]
        : undefined;
    if (
        allowed === undefined ||
        (allowed !== "*" && !allowed.includes(methodName))
    ) {
        return `Delegated plugin is not permitted to invoke "${capId}.${methodName}".`;
    }
    return undefined;
}

function parseObjectPath(rawPath: string): ParsedObjectPath | undefined {
    if (
        rawPath.length === 0 ||
        !rawPath.startsWith("/") ||
        rawPath.includes("\0") ||
        rawPath.includes("\\")
    ) {
        return undefined;
    }
    const trimmed =
        rawPath.length > 1 && rawPath.endsWith("/")
            ? rawPath.slice(0, -1)
            : rawPath;
    const segments = trimmed.slice(1).split("/");
    if (
        segments.length === 0 ||
        segments.some(
            (segment) =>
                segment.length === 0 || segment === "." || segment === "..",
        )
    ) {
        return undefined;
    }

    const head = segments[0]!;
    if (head === "control" && segments.length === 2) {
        return { kind: "control", objectId: segments[1]! };
    }
    if (head === "contexts") {
        if (segments.length === 1) return { kind: "contexts" };
        if (segments.length === 2) {
            return { ctxId: segments[1]!, kind: "contexts" };
        }
        return undefined;
    }
    if (head === "context" && segments.length === 1) {
        return { kind: "context" };
    }
    if (head === "instances") {
        if (segments.length === 2) {
            return { instanceKey: segments[1]!, kind: "instance" };
        }
        if (segments.length === 3) {
            return {
                capabilityId: segments[2]!,
                instanceKey: segments[1]!,
                kind: "instance",
            };
        }
        return undefined;
    }
    return undefined;
}
