import { isRemoteInstanceAllowed, type JsonValue } from "@portable-devshell/shared";

import type {
    ProjectedCapabilityMount,
    ProjectedControlMount,
    ProjectedInstanceMount,
    ProjectedSpaceView,
    SpaceProjection,
} from "./Projection.js";
import type { ObjectRegistry } from "./Registry.js";
import {
    ObjectError,
    compact,
    containsExtensionActor,
    freezeCompact,
    intersectBundlePermissions,
    intersectCapabilityPermissions,
    spaceKeyOf,
    type Actor,
    type AuthDecision,
    type AuthDecisionLayer,
    type BundlePermission,
    type CapabilityPermission,
    type ContextObjectRecord,
    type DelegationCeiling,
    type ObjectAuthAuditEvent,
    type ObjectDefinition,
    type ObjectErrorCode,
    type ObjectHandle,
    type ObjectMethodDescriptor,
    type ObjectMethodHandler,
    type Principal,
    type VisibleMethodEntry,
    type VisibleObjectEntry,
} from "./Types.js";

export interface ObjectInvokeOptions { readonly signal?: AbortSignal; }
export interface ObjectDispatcherOptions {
    readonly onAuthAudit?: (event: ObjectAuthAuditEvent) => void;
    readonly projection: SpaceProjection;
    readonly registry: ObjectRegistry;
}

type ParsedObjectPath =
    | { readonly kind: "control"; readonly objectId: string }
    | { readonly kind: "contexts"; readonly ctxId?: string }
    | { readonly kind: "context" }
    | { readonly capabilityId?: string; readonly instanceKey: string; readonly kind: "instance" };

type DecisionExtra = { readonly method?: string; readonly path?: string; readonly targetUuid?: string };
type ResolveResult = { readonly handle: ObjectHandle; readonly ok: true } | { readonly decision: AuthDecision; readonly ok: false };

const ok = (handle: ObjectHandle): ResolveResult => ({ handle, ok: true });
const fail = (decision: AuthDecision): ResolveResult => ({ decision, ok: false });
const notFound = (
    layer: AuthDecisionLayer,
    reason: string,
    extra: DecisionExtra = {},
    code: ObjectErrorCode = "object.notFound",
): AuthDecision => compact<AuthDecision>({ allowed: false, code, layer, reason, ...extra });

export class ObjectDispatcher {
    readonly #registry: ObjectRegistry;
    readonly #projection: SpaceProjection;
    readonly #onAuthAudit?: (event: ObjectAuthAuditEvent) => void;
    readonly #handlers = new Map<string, ObjectMethodHandler>();

    constructor(options: ObjectDispatcherOptions) {
        this.#registry = options.registry;
        this.#projection = options.projection;
        this.#onAuthAudit = options.onAuthAudit;
    }

    registerHandler(definitionId: string, handler: ObjectMethodHandler): () => void {
        this.#handlers.set(definitionId, handler);
        return () => { if (this.#handlers.get(definitionId) === handler) this.#handlers.delete(definitionId); };
    }

    resolve(principal: Principal, rawPath: string): ObjectHandle {
        const result = this.#resolveTarget(principal, rawPath);
        if (!result.ok) throw this.#toObjectError(principal, result.decision, rawPath);
        return result.handle;
    }

    explain(principal: Principal, target: string | ObjectHandle, method: string): AuthDecision {
        const resolved = this.#resolveTarget(principal, target);
        return resolved.ok ? this.#evaluateMethod(principal, resolved.handle, method) : { ...resolved.decision, method };
    }

    recordAudit(principal: Principal, path: string, method: string, decision: AuthDecision): void {
        this.#audit(principal, decision, path, method, decision.targetUuid);
    }

    async invoke(
        principal: Principal,
        target: string | ObjectHandle,
        method: string,
        input: JsonValue,
        options: ObjectInvokeOptions = {},
    ): Promise<JsonValue | undefined> {
        const fallbackPath = typeof target === "string" ? target : (target.resolvedPath ?? target.path);
        const resolved = this.#resolveTarget(principal, target);
        if (!resolved.ok) {
            const denied = { ...resolved.decision, method };
            this.#audit(principal, denied, fallbackPath, method);
            throw this.#toObjectError(principal, denied, fallbackPath);
        }
        const handle = resolved.handle;
        const displayPath = handle.resolvedPath ?? handle.path;
        const decision = this.#evaluateMethod(principal, handle, method);
        if (!decision.allowed) {
            this.#audit(principal, decision, displayPath, method, handle.uuid);
            throw this.#toObjectError(principal, decision, displayPath);
        }

        const handler = this.#handlers.get(handle.definitionId);
        if (handler === undefined) {
            const missing = notFound("path", `No handler registered for object definition "${handle.definitionId}".`, { method, path: displayPath, targetUuid: handle.uuid });
            this.#audit(principal, missing, displayPath, method, handle.uuid);
            throw this.#toObjectError(principal, missing, displayPath);
        }
        this.#audit(principal, decision, displayPath, method, handle.uuid);
        return await handler(handle, method, input, { decision, principal, signal: options.signal ?? new AbortController().signal });
    }

    visibleObjects(principal: Principal): readonly VisibleObjectEntry[] {
        if (this.#validatePrincipal(principal) !== undefined) return [];
        const view = this.#projection.project(principal.effectiveSpace);
        if (!view.contextActive) return [];
        const results: VisibleObjectEntry[] = [];

        const pushIfVisible = (handle: ObjectHandle): void => {
            if (principal.delegationCeiling && checkDelegation(handle, principal.delegationCeiling) !== undefined) return;
            const definition = this.#registry.getDefinition(handle.definitionId);
            if (definition === undefined) return;
            const methods: VisibleMethodEntry[] = [];
            const allowedDescriptors: ObjectMethodDescriptor[] = [];
            for (const descriptor of definition.methods) {
                const decision = this.#evaluateMethod(principal, handle, descriptor.name);
                if (decision.allowed) {
                    methods.push({ allowed: true, descriptor });
                    allowedDescriptors.push(descriptor);
                } else if (principal.audience === "human") {
                    methods.push({ allowed: false, deniedReason: decision.reason, descriptor });
                }
            }
            if (principal.audience === "model" && methods.length === 0) return;
            const exposedDef: ObjectDefinition = principal.audience === "model"
                ? Object.freeze({ ...definition, methods: Object.freeze(allowedDescriptors) })
                : definition;
            results.push(compact<VisibleObjectEntry>({
                definition: exposedDef, disabledMaintenanceFacet: handle.disabledMaintenanceFacet || undefined, handle, methods,
            }));
        };

        for (const m of view.controlObjects.values()) {
            const p = `/control/${m.object.objectId}`;
            pushIfVisible(mkControlHandle(view, m, p, p));
        }
        const hasContextDef = this.#registry.getDefinition("context") !== undefined;
        if (principal.effectiveSpace.kind === "root" && hasContextDef) {
            for (const m of view.contexts.values()) {
                pushIfVisible(mkContextHandle(view, m.context, m.path, m.path, m.context.ctxId, m.disabledMaintenanceFacet));
            }
        } else if (view.selfContext !== undefined && hasContextDef) {
            pushIfVisible(mkContextHandle(view, view.selfContext, "/context", "/context", "context"));
        }
        const hasBundleDef = this.#registry.getDefinition("instance-bundle") !== undefined;
        for (const mount of view.instancesByName.values()) {
            if (hasBundleDef && mount.bundleMountable) pushIfVisible(mkInstanceHandle(view, mount, mount.path));
            for (const capMount of mount.capabilities.values()) pushIfVisible(mkInstanceHandle(view, mount, capMount.path, { capMount }));
        }
        return results;
    }

    #resolveTarget(principal: Principal, target: string | ObjectHandle): ResolveResult {
        const isPath = typeof target === "string";
        const displayPath = isPath ? target : (target.resolvedPath ?? target.path);
        const parsed = isPath ? parseObjectPath(target) : undefined;
        if (isPath && parsed === undefined) {
            return fail(notFound("path", `Invalid object path "${target}".`, { path: target }, "object.invalidPath"));
        }
        const pf = this.#validatePrincipal(principal, displayPath, isPath ? undefined : target.uuid);
        if (pf !== undefined) return fail(pf);

        const currentSpaceKey = spaceKeyOf(principal.effectiveSpace);
        if (!isPath && target.spaceKey !== currentSpaceKey) {
            return fail(this.#deny(principal, "handle", `Handle resolved in space "${target.spaceKey}" cannot be used in space "${currentSpaceKey}".`, { path: displayPath, targetUuid: target.uuid }));
        }

        const view = this.#projection.project(principal.effectiveSpace);
        if (!view.contextActive) {
            const msg = isPath
                ? `Context space "${currentSpaceKey}" is inactive, removed, or mismatched with its entry instance.`
                : `Context space "${currentSpaceKey}" is no longer active.`;
            return fail(this.#deny(principal, "space", msg, { path: displayPath, targetUuid: isPath ? undefined : target.uuid }));
        }

        const res = isPath
            ? this.#resolveInView(principal, view, parsed!, target)
            : this.#revalidateInView(principal, view, target, displayPath);
        if (!res.ok) return res;

        if (principal.delegationCeiling !== undefined) {
            const reason = checkDelegation(res.handle, principal.delegationCeiling);
            if (reason !== undefined) {
                return fail(this.#deny(principal, "delegation", reason, { path: displayPath, targetUuid: res.handle.uuid }));
            }
        }
        return res;
    }

    #resolveInView(principal: Principal, view: ProjectedSpaceView, parsed: ParsedObjectPath, rawPath: string): ResolveResult {
        if (parsed.kind === "control") {
            const mount = view.controlObjects.get(parsed.objectId);
            if (mount?.object.status !== "active") {
                return fail(principal.effectiveSpace.kind !== "root"
                    ? this.#deny(principal, "space", `Control path "${rawPath}" is not mounted in this space.`, { path: rawPath })
                    : notFound("path", `Control object "${parsed.objectId}" was not found.`, { path: rawPath }));
            }
            return ok(mkControlHandle(view, mount, `/control/${mount.object.objectId}`, rawPath));
        }

        if (parsed.kind === "contexts") {
            if (principal.effectiveSpace.kind !== "root") {
                return fail(this.#deny(principal, "space", `Context administration path "${rawPath}" is only mounted in the owner root space.`, { path: rawPath }));
            }
            if (parsed.ctxId === undefined) {
                const mount = view.controlObjects.get("contexts");
                return mount?.object.status === "active"
                    ? ok(mkControlHandle(view, mount, "/contexts", rawPath))
                    : fail(notFound("path", "Contexts collection object is not mounted.", { path: rawPath }));
            }
            const ctxMount = view.contexts.get(parsed.ctxId);
            return ctxMount
                ? ok(mkContextHandle(view, ctxMount.context, ctxMount.path, rawPath, ctxMount.context.ctxId, ctxMount.disabledMaintenanceFacet))
                : fail(notFound("path", `Context "${parsed.ctxId}" was not found.`, { path: rawPath }));
        }

        if (parsed.kind === "context") {
            if (principal.effectiveSpace.kind !== "context") {
                return fail(notFound("space", "/context is only mounted inside a stateful Context space.", { path: rawPath }));
            }
            return view.selfContext
                ? ok(mkContextHandle(view, view.selfContext, "/context", rawPath, "context"))
                : fail(this.#deny(principal, "space", `Stateless or inactive context "${principal.effectiveSpace.ctxId}" does not mount a mutable /context object.`, { path: rawPath }));
        }

        const byName = view.instancesByName.get(parsed.instanceKey);
        const mount = byName ?? view.instancesByAlias.get(parsed.instanceKey);
        const resolvedAlias = byName === undefined && mount !== undefined ? parsed.instanceKey : undefined;
        if (mount === undefined) {
            return fail(this.#explainMissingInstance(principal, parsed.instanceKey, rawPath, view.maskedInstanceIds));
        }
        if (parsed.capabilityId === undefined) {
            return mount.bundleMountable
                ? ok(mkInstanceHandle(view, mount, rawPath, { resolvedAlias }))
                : fail(notFound("status", `Instance bundle "${mount.instance.name}" is disabled or stopped.`, { path: rawPath, targetUuid: mount.instance.id }));
        }
        const capMount = mount.capabilities.get(parsed.capabilityId);
        return capMount
            ? ok(mkInstanceHandle(view, mount, rawPath, { capMount, resolvedAlias }))
            : fail(this.#explainMissingCapability(principal, mount, parsed.capabilityId, rawPath));
    }

    #revalidateInView(principal: Principal, view: ProjectedSpaceView, handle: ObjectHandle, displayPath: string): ResolveResult {
        const stale = (reason: string): ResolveResult => fail(notFound("handle", reason, { path: displayPath, targetUuid: handle.uuid }));

        if (handle.kind === "control") {
            const mount = view.controlObjects.get(handle.objectId);
            const live = mount?.object;
            if (!mount || !live || live.kind !== "control" || live.uuid !== handle.uuid || live.status !== "active") {
                return stale(`Control object "${handle.objectId}" is no longer available.`);
            }
            if (handle.controlRefId !== undefined && mount.controlRefId !== handle.controlRefId) {
                return stale(`Explicit control mount for handle "${displayPath}" was revoked or replaced.`);
            }
            const canonical = handle.path === "/contexts" && live.objectId === "contexts" ? "/contexts" : `/control/${live.objectId}`;
            return ok(mkControlHandle(view, mount, canonical, displayPath, intersectCapabilityPermissions(handle.capabilityPermission, mount.permission)));
        }

        if (handle.kind === "context") {
            if (principal.effectiveSpace.kind === "root") {
                const ctxMount = handle.ctxId ? view.contexts.get(handle.ctxId) : undefined;
                if (!ctxMount || ctxMount.context.uuid !== handle.uuid) return stale(`Context handle "${displayPath}" is no longer available.`);
                return ok(mkContextHandle(view, ctxMount.context, ctxMount.path, displayPath, ctxMount.context.ctxId, ctxMount.disabledMaintenanceFacet));
            }
            const liveSelf = view.selfContext;
            if (!liveSelf || liveSelf.uuid !== handle.uuid || liveSelf.status !== "active") return stale(`Context handle "${displayPath}" is no longer active.`);
            return ok(mkContextHandle(view, liveSelf, "/context", "/context", "context"));
        }

        if (handle.instanceId === undefined) return stale(`Handle "${displayPath}" is missing its instance UUID.`);
        const mount = view.instancesById.get(handle.instanceId);
        if (mount === undefined) {
            const liveById = this.#registry.getInstanceById(handle.instanceId);
            return liveById
                ? fail(this.#explainMissingInstanceById(principal, liveById.id, liveById.name, displayPath, view.maskedInstanceIds))
                : stale(`Instance ${handle.instanceName ?? handle.instanceId} (uuid ${handle.instanceId}) no longer exists.`);
        }
        if (handle.bundleRefId !== undefined && mount.bundleRefId !== handle.bundleRefId) {
            return stale(`Explicit bundle mount for handle "${displayPath}" was revoked or replaced.`);
        }
        if (handle.resolvedAlias !== undefined && !mount.aliases.includes(handle.resolvedAlias)) {
            return stale(`Alias "${handle.resolvedAlias}" for handle "${displayPath}" is no longer mounted.`);
        }

        const bundlePermission = intersectBundlePermissions(handle.bundlePermission, mount.bundlePermission);
        if (handle.kind === "instance-bundle") {
            if (mount.instance.id !== handle.uuid) return stale(`Instance bundle UUID mismatch for "${displayPath}".`);
            if (!mount.bundleMountable) {
                return fail(notFound("status", `Instance bundle "${mount.instance.name}" is disabled or stopped.`, { path: displayPath, targetUuid: mount.instance.id }));
            }
            return ok(mkInstanceHandle(view, mount, displayPath, { bundlePermission, resolvedAlias: handle.resolvedAlias }));
        }

        const capId = handle.capabilityId ?? handle.objectId;
        const capMount = mount.capabilities.get(capId);
        if (!capMount || capMount.capability.uuid !== handle.uuid) {
            return fail(this.#explainMissingCapability(principal, mount, capId, displayPath));
        }
        if (handle.capabilityRefId !== undefined && capMount.capabilityRefId !== handle.capabilityRefId) {
            return stale(`Explicit capability mount for handle "${displayPath}" was revoked or replaced.`);
        }
        const capabilityPermission = intersectCapabilityPermissions(handle.capabilityPermission, capMount.permission);
        return ok(mkInstanceHandle(view, mount, displayPath, { bundlePermission, capabilityPermission, capMount, resolvedAlias: handle.resolvedAlias }));
    }

    #evaluateMethod(principal: Principal, handle: ObjectHandle, methodName: string): AuthDecision {
        const displayPath = handle.resolvedPath ?? handle.path;
        const extra: DecisionExtra = { method: methodName, path: displayPath, targetUuid: handle.uuid };
        const pf = this.#validatePrincipal(principal, displayPath, handle.uuid, methodName);
        if (pf !== undefined) return pf;

        const definition = this.#registry.getDefinition(handle.definitionId);
        if (definition === undefined) return notFound("path", `Object definition "${handle.definitionId}" is not registered.`, extra);
        const method = definition.methods.find((entry) => entry.name === methodName);
        if (method === undefined) return notFound("path", `Method "${methodName}" does not exist on ${displayPath}.`, extra);

        const checks: ReadonlyArray<readonly [AuthDecisionLayer, string | undefined]> = [
            ["status", handle.disabledMaintenanceFacet && !method.maintenanceWhenDisabled
                ? `Object "${displayPath}" is disabled or stopped; only maintenance methods are permitted while inactive.` : undefined],
            ["visibility", this.#checkVisibility(principal, handle, method)],
            ["bundle-permission", checkBundlePermission(handle, method, handle.bundlePermission, handle.workspace)],
            ["capability-permission", checkCapabilityPermission(method, handle.capabilityPermission)],
            ["delegation", principal.delegationCeiling ? checkDelegation(handle, principal.delegationCeiling, methodName) : undefined],
        ];
        for (const [layer, reason] of checks) if (reason !== undefined) return this.#deny(principal, layer, reason, extra);
        return { allowed: true, layer: "allowed", method: methodName, path: displayPath, reason: "Authorized.", targetUuid: handle.uuid };
    }

    #checkVisibility(principal: Principal, handle: ObjectHandle, method: ObjectMethodDescriptor): string | undefined {
        if (method.visibility === "owner" && (principal.effectiveSpace.kind !== "root" || !hasOwnerRootAuthority(principal.actor))) {
            return `Method "${method.name}" requires owner root authority.`;
        }
        const callerIsStateless = principal.effectiveSpace.kind === "context" &&
            (principal.effectiveSpace.stateless === true || this.#registry.getContext(principal.effectiveSpace.ctxId)?.stateless === true);
        if (method.visibility === "context" && callerIsStateless) return `Method "${method.name}" requires a stateful Context.`;
        if (handle.kind === "context" && handle.ctxId && this.#registry.getContext(handle.ctxId)?.stateless && (method.mutating || method.visibility === "context")) {
            return `Target context "${handle.ctxId}" is a frozen stateless Context.`;
        }
        return undefined;
    }

    #validatePrincipal(principal: Principal, path?: string, targetUuid?: string, method?: string): AuthDecision | undefined {
        const extra = compact<DecisionExtra>({ method, path, targetUuid });
        if (principal.effectiveSpace.kind === "root" && !hasOwnerRootAuthority(principal.actor)) {
            return this.#deny(principal, "space", `Actor "${principal.actor.kind}" cannot access root namespace.`, extra);
        }
        if (principal.effectiveSpace.kind === "context") {
            const actorEntry = extractActorEntryInstanceId(principal.actor);
            if (actorEntry !== undefined && actorEntry !== principal.effectiveSpace.entryInstanceId.trim().toLowerCase()) {
                return this.#deny(principal, "space", `Actor entry instance "${actorEntry}" does not match effectiveSpace entry instance.`, extra);
            }
        }
        if (containsExtensionActor(principal.actor) && principal.delegationCeiling === undefined) {
            return this.#deny(principal, "delegation", "Extension principal must carry an explicit delegationCeiling.", extra);
        }
        return undefined;
    }

    #explainMissingInstance(principal: Principal, instanceKey: string, rawPath: string, maskedIds: ReadonlySet<string>): AuthDecision {
        let live = this.#registry.getInstanceByName(instanceKey);
        if (live === undefined && principal.effectiveSpace.kind === "context") {
            const boundId = this.#projection.resolveBoundAlias(principal.effectiveSpace.ctxId, instanceKey);
            if (boundId !== undefined) live = this.#registry.getInstanceById(boundId);
        }
        return live
            ? this.#explainMissingInstanceById(principal, live.id, live.name, rawPath, maskedIds)
            : notFound("path", `Instance "${instanceKey}" was not found.`, { path: rawPath });
    }

    #explainMissingInstanceById(principal: Principal, instanceId: string, instanceName: string, rawPath: string, maskedIds: ReadonlySet<string>): AuthDecision {
        const extra = { path: rawPath, targetUuid: instanceId };
        if (principal.effectiveSpace.kind === "context") {
            if (maskedIds.has(instanceId)) {
                return this.#deny(principal, "mask", `Instance "${instanceName}" is masked in context "${principal.effectiveSpace.ctxId}".`, extra);
            }
            const ctx = this.#registry.getContext(principal.effectiveSpace.ctxId);
            const entryId =
                ctx?.entryInstanceId ??
                (principal.effectiveSpace.stateless === true
                    ? principal.effectiveSpace.entryInstanceId
                    : undefined);
            const entry = entryId ? this.#registry.getInstanceById(entryId) : undefined;
            if (entry && entry.id !== instanceId && !isRemoteInstanceAllowed(entry.name, instanceName, entry.remoteAcl)) {
                return this.#deny(principal, "remote-acl", `Instance "${instanceName}" is not permitted by security.remote on entry instance "${entry.name}".`, extra);
            }
        }
        return notFound("status", `Instance "${instanceName}" is disabled or unavailable.`, extra);
    }

    #explainMissingCapability(principal: Principal, mount: ProjectedInstanceMount, capabilityId: string, rawPath: string): AuthDecision {
        const liveCap = this.#registry.getCapability(mount.instance.id, capabilityId);
        if (!liveCap || liveCap.status === "removed") {
            return notFound("path", `Capability "${capabilityId}" is not mounted on instance "${mount.instance.name}".`, { path: rawPath });
        }
        const extra = { path: rawPath, targetUuid: liveCap.uuid };
        if (liveCap.status !== "active" || !mount.instance.enabled || mount.instance.status !== "active") {
            return notFound("status", `Capability "${capabilityId}" is disabled or stopped on instance "${mount.instance.name}".`, extra);
        }
        const perm = mount.bundlePermission;
        if (perm && (perm.denyCapabilities?.includes(capabilityId) || (perm.allowCapabilities && !perm.allowCapabilities.includes(capabilityId)))) {
            return this.#deny(principal, "bundle-permission", `Capability "${capabilityId}" is excluded by bundle permission on ${mount.path}.`, extra);
        }
        return notFound("status", `Capability "${capabilityId}" is unavailable on instance "${mount.instance.name}".`, extra);
    }

    #audit(principal: Principal, decision: AuthDecision, fallbackPath: string, method: string, targetUuid?: string): void {
        if (this.#onAuthAudit === undefined) return;
        const event = freezeCompact<ObjectAuthAuditEvent>({
            actor: principal.actor,
            decision: decision.allowed ? "allow" : "deny",
            effectiveSpace: principal.effectiveSpace,
            layer: decision.layer,
            method: decision.method ?? method,
            path: decision.path ?? fallbackPath,
            reason: decision.reason,
            targetUuid: decision.targetUuid ?? targetUuid,
            timestamp: new Date().toISOString(),
        });
        try { this.#onAuthAudit(event); } catch { /* isolate audit sink failures */ }
    }

    #deny(principal: Principal, layer: AuthDecisionLayer, reason: string, extra: DecisionExtra = {}): AuthDecision {
        return compact<AuthDecision>({ allowed: false, code: principal.audience === "model" ? "object.notFound" : "object.permissionDenied", layer, reason, ...extra });
    }

    #toObjectError(principal: Principal, decision: AuthDecision, fallbackPath: string): ObjectError {
        const code = decision.code ?? "object.notFound";
        const path = decision.path ?? fallbackPath;
        if (principal.audience === "model" && code === "object.notFound") {
            return new ObjectError({ code, details: { path }, layer: "path", message: `Resource "${path}" was not found.` });
        }
        return new ObjectError({
            code,
            details: compact({ layer: decision.layer, method: decision.method, path, targetUuid: decision.targetUuid }) as Record<string, JsonValue>,
            layer: decision.layer,
            message: decision.reason,
        });
    }
}

const mkControlHandle = (view: ProjectedSpaceView, mount: ProjectedControlMount, path: string, resolvedPath: string, permission = mount.permission): ObjectHandle =>
    freezeCompact<ObjectHandle>({
        capabilityPermission: permission, controlRefId: mount.controlRefId, definitionId: mount.object.definitionId,
        kind: "control", objectId: mount.object.objectId, path, resolvedEpoch: view.epoch, resolvedPath,
        resolvedRevision: mount.object.revision, spaceKey: view.spaceKey, uuid: mount.object.uuid,
    });

const mkContextHandle = (view: ProjectedSpaceView, ctx: ContextObjectRecord, path: string, resolvedPath: string, objectId: string, disabled?: boolean): ObjectHandle =>
    freezeCompact<ObjectHandle>({
        ctxId: ctx.ctxId, definitionId: "context", disabledMaintenanceFacet: disabled || undefined, kind: "context",
        objectId, path, resolvedEpoch: view.epoch, resolvedPath, resolvedRevision: ctx.revision, spaceKey: view.spaceKey, uuid: ctx.uuid,
    });

function mkInstanceHandle(
    view: ProjectedSpaceView,
    mount: ProjectedInstanceMount,
    resolvedPath: string,
    opts: {
        readonly bundlePermission?: BundlePermission;
        readonly capabilityPermission?: CapabilityPermission;
        readonly capMount?: ProjectedCapabilityMount;
        readonly resolvedAlias?: string;
    } = {},
): ObjectHandle {
    const cap = opts.capMount;
    return freezeCompact<ObjectHandle>({
        bundlePermission: opts.bundlePermission ?? mount.bundlePermission,
        bundleRefId: mount.bundleRefId,
        capabilityId: cap?.capability.objectId,
        capabilityPermission: cap ? (opts.capabilityPermission ?? cap.permission) : undefined,
        capabilityRefId: cap?.capabilityRefId,
        definitionId: cap ? cap.capability.definitionId : "instance-bundle",
        disabledMaintenanceFacet: (cap ? cap.disabledMaintenanceFacet : mount.bundleDisabledMaintenanceFacet) || undefined,
        instanceId: mount.instance.id,
        instanceName: mount.instance.name,
        kind: cap ? "capability" : "instance-bundle",
        objectId: cap ? cap.capability.objectId : mount.instance.name,
        path: cap ? cap.path : mount.path,
        resolvedAlias: opts.resolvedAlias,
        resolvedEpoch: view.epoch,
        resolvedPath,
        resolvedRevision: cap ? cap.capability.revision : mount.instance.revision,
        spaceKey: view.spaceKey,
        uuid: cap ? cap.capability.uuid : mount.instance.id,
        workspace: mount.workspace,
    });
}

const hasOwnerRootAuthority = (actor: Actor): boolean =>
    actor.kind === "owner" || actor.kind === "system" || (actor.kind === "extension" && hasOwnerRootAuthority(actor.parentActor));

const extractActorEntryInstanceId = (actor: Actor): string | undefined =>
    actor.kind === "mcp-client" ? actor.entryInstanceId.trim().toLowerCase()
        : actor.kind === "extension" ? extractActorEntryInstanceId(actor.parentActor) : undefined;

function checkBundlePermission(handle: ObjectHandle, method: ObjectMethodDescriptor, permission: BundlePermission | undefined, workspace: string | undefined): string | undefined {
    if (permission === undefined) return undefined;
    if (permission.readOnly && method.mutating) return `Method "${method.name}" is mutating and blocked by read-only bundle permission.`;
    if (permission.requireWorkspace && method.requiresWorkspace && workspace === undefined) return `Method "${method.name}" requires an attached workspace.`;
    if (handle.kind === "capability") {
        const capId = handle.capabilityId ?? handle.objectId;
        if (permission.denyCapabilities?.includes(capId)) return `Capability "${capId}" is excluded by bundle denyCapabilities.`;
        if (permission.allowCapabilities && !permission.allowCapabilities.includes(capId)) return `Capability "${capId}" is not in bundle allowCapabilities.`;
        if (permission.allowMethods && Object.hasOwn(permission.allowMethods, capId)) {
            const allowedForCap = permission.allowMethods[capId];
            if (allowedForCap && !allowedForCap.includes(method.name)) {
                return `Method "${method.name}" is not in bundle allowMethods for capability "${capId}".`;
            }
        }
    }
    return undefined;
}

function checkCapabilityPermission(method: ObjectMethodDescriptor, permission: CapabilityPermission | undefined): string | undefined {
    if (permission === undefined) return undefined;
    if (permission.readOnly && method.mutating) return `Method "${method.name}" is mutating and blocked by read-only capability permission.`;
    if (permission.deniedMethods?.includes(method.name)) return `Method "${method.name}" is explicitly denied by capability permission.`;
    if (permission.allowedMethods && !permission.allowedMethods.includes(method.name)) return `Method "${method.name}" is not in capability allowedMethods.`;
    return undefined;
}

function checkDelegation(handle: ObjectHandle, ceiling: DelegationCeiling, methodName?: string): string | undefined {
    if (handle.kind === "control") {
        if (handle.path === "/contexts" || handle.objectId === "contexts") {
            return ceiling.allowContexts === true ? undefined : `Delegated plugin is not permitted to access contexts collection "${handle.path}".`;
        }
        return ceiling.allowControl === true ? undefined : `Delegated plugin is not permitted to access control object "${handle.path}".`;
    }
    if (handle.kind === "context") {
        return ceiling.allowContexts === true ? undefined : `Delegated plugin is not permitted to access context object "${handle.path}".`;
    }
    const key = handle.kind === "instance-bundle" ? "instance-bundle" : (handle.capabilityId ?? handle.objectId);
    if (!Object.hasOwn(ceiling.allowedCapabilities, key)) {
        return handle.kind === "instance-bundle"
            ? `Delegated plugin is not permitted to access instance bundle "${handle.path}".`
            : `Delegated plugin does not have permission for capability "${key}".`;
    }
    const allowed = ceiling.allowedCapabilities[key];
    if (Array.isArray(allowed) && allowed.length === 0) return `Delegated plugin has an empty method allowlist for "${key}".`;
    if (methodName !== undefined && (allowed === undefined || (allowed !== "*" && !allowed.includes(methodName)))) {
        return `Delegated plugin is not permitted to invoke "${key}.${methodName}".`;
    }
    return undefined;
}

function parseObjectPath(rawPath: string): ParsedObjectPath | undefined {
    if (!rawPath.startsWith("/") || rawPath.includes("\0") || rawPath.includes("\\")) return undefined;
    const trimmed = rawPath.length > 1 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
    const segments = trimmed.slice(1).split("/");
    if (segments.length === 0 || segments.some((s) => s.length === 0 || s === "." || s === "..")) return undefined;
    const [head, second, third] = segments;
    if (head === "control" && segments.length === 2) return { kind: "control", objectId: second! };
    if (head === "contexts" && segments.length <= 2) return second ? { ctxId: second, kind: "contexts" } : { kind: "contexts" };
    if (head === "context" && segments.length === 1) return { kind: "context" };
    if (head === "instances" && (segments.length === 2 || segments.length === 3)) {
        return third ? { capabilityId: third, instanceKey: second!, kind: "instance" } : { instanceKey: second!, kind: "instance" };
    }
    return undefined;
}
