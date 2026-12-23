import {
    isRemoteInstanceAllowed,
    type ControlPortContext,
    type JsonValue,
    type MessageStream,
    type TreeObjectHeader,
    Input,
} from "@portable-devshell/shared";
import type {
    ProjectedCapabilityMount,
    ProjectedControlMount,
    ProjectedInstanceMount,
    ProjectedSpaceView,
    SpaceProjection,
} from "./Projection.js";
import type { CodeMethodInvocationContext, OpenedObjectHandle } from "../Api.js";
import type { ObjectRegistry } from "./Registry.js";
import {
    ObjectError,
    freezeCompact,
    isOwnerPrincipal,
    isValidSegment,
    type Actor,
    type AuthDecision,
    type AuthDecisionLayer,
    type ContextObjectRecord,
    type InstanceObjectRecord,
    type ObjectAuthAuditEvent,
    type ObjectErrorCode,
    type ObjectHandle,
    type ObjectInvocationMetadata,
    type ObjectMethodDescriptor,
    type ObjectMethodHandler,
    type ObjectStreamHandler,
    type Principal,
    type VisibleObjectEntry,
} from "../Types.js";

interface ObjectInvokeOptions {
    readonly invocation?: ObjectInvocationMetadata;
    readonly portContext?: ControlPortContext;
    /** Code Mode target already resolved by routing, not an RPC workspace override. */
    readonly resolvedWorkspace?: string;
    readonly signal?: AbortSignal;
    readonly workspace?: string;
}

export function evaluateCapabilityMethodAccess(input: {
    readonly enabled: boolean;
    readonly isOwner: boolean;
    readonly method?: {
        readonly maintenanceWhenDisabled?: boolean;
        readonly name?: string;
        readonly visibility?: string;
    };
}):
    | { readonly allowed: true }
    | {
          readonly allowed: false;
          readonly layer: "status" | "visibility";
          readonly reason: string;
      } {
    if (input.method?.visibility === "owner" && !input.isOwner)
        return {
            allowed: false,
            layer: "visibility",
            reason: `Method "${input.method.name ?? ""}" requires owner root authority.`,
        };
    if (!input.enabled && (!input.isOwner || input.method?.maintenanceWhenDisabled !== true)) {
        return {
            allowed: false,
            layer: "status",
            reason: input.isOwner
                ? "Object is disabled or stopped; only maintenance methods are permitted while inactive."
                : "Object is disabled or stopped.",
        };
    }
    return { allowed: true };
}

type ParsedObjectPath =
    | { readonly kind: "control"; readonly objectId: string }
    | { readonly kind: "contexts"; readonly ctxId?: string }
    | { readonly kind: "context" }
    | { readonly capabilityId?: string; readonly instanceKey: string; readonly kind: "instance" };
type DecisionExtra = {
    readonly method?: string;
    readonly path?: string;
    readonly targetUuid?: string;
};
type ResolveResult =
    | { readonly handle: ObjectHandle; readonly ok: true }
    | { readonly decision: AuthDecision; readonly ok: false };

const ok = (handle: ObjectHandle): ResolveResult => ({ handle, ok: true });
const fail = (decision: AuthDecision): ResolveResult => ({ decision, ok: false });
const registerIn = <T>(map: Map<string, T>, key: string, value: T): (() => void) => {
    map.set(key, value);
    return () => {
        if (map.get(key) === value) map.delete(key);
    };
};
const notFound = (
    layer: AuthDecisionLayer,
    reason: string,
    extra: DecisionExtra = {},
    code: ObjectErrorCode = "object.notFound",
): AuthDecision => Input.compact<AuthDecision>({ allowed: false, code, layer, reason, ...extra });

type ObjectHandleOpener = (
    target: JsonValue,
    context: CodeMethodInvocationContext,
) => Promise<OpenedObjectHandle>;

export class ObjectDispatcher {
    readonly #registry: ObjectRegistry;
    readonly #projection: SpaceProjection;
    readonly #onAuthAudit?: (event: ObjectAuthAuditEvent) => void;
    readonly #handlers = new Map<string, ObjectMethodHandler>();
    readonly #streamHandlers = new Map<string, ObjectStreamHandler>();
    readonly #handleOpeners = new Map<string, ObjectHandleOpener>();

    constructor(options: {
        readonly onAuthAudit?: (event: ObjectAuthAuditEvent) => void;
        readonly projection: SpaceProjection;
        readonly registry: ObjectRegistry;
    }) {
        this.#registry = options.registry;
        this.#projection = options.projection;
        this.#onAuthAudit = options.onAuthAudit;
    }

    registerHandleOpener(definitionId: string, open: ObjectHandleOpener): () => void {
        return registerIn(this.#handleOpeners, definitionId, open);
    }
    getHandleOpener(definitionId: string): ObjectHandleOpener | undefined {
        return this.#handleOpeners.get(definitionId);
    }
    registerHandler(definitionId: string, handler: ObjectMethodHandler): () => void {
        return registerIn(this.#handlers, definitionId, handler);
    }
    registerStreamHandler(definitionId: string, handler: ObjectStreamHandler): () => void {
        return registerIn(this.#streamHandlers, definitionId, handler);
    }
    hasStreamHandler(definitionId: string): boolean {
        return this.#streamHandlers.has(definitionId);
    }
    resolve(principal: Principal, rawPath: string): ObjectHandle {
        const result = this.#resolveTarget(principal, rawPath);
        if (!result.ok) throw this.#toObjectError(principal, result.decision, rawPath);
        return result.handle;
    }
    describeObject(principal: Principal, path: string): VisibleObjectEntry | undefined {
        const resolved = this.#resolveTarget(principal, path);
        if (!resolved.ok) throw this.#toObjectError(principal, resolved.decision, path);
        const handle = resolved.handle;
        const definition = this.#registry.getDefinition(handle.definitionId);
        if (definition === undefined) return undefined;
        const methods = definition.methods.filter(
            (m) => this.#evaluateMethod(principal, handle, m.name).allowed,
        );
        const isRootOwner =
            hasOwnerRootAuthority(principal.actor) && principal.effectiveSpace.kind === "root";
        const callableVisible =
            definition.callable === true &&
            !handle.disabledMaintenanceFacet &&
            (!definition.handleMethods ||
                definition.handleMethods.some(
                    (m) => !m.audiences || m.audiences.includes(isRootOwner ? "native" : "model"),
                ));
        if (principal.audience === "model" && methods.length === 0 && !callableVisible)
            return undefined;
        return Input.compact<VisibleObjectEntry>({
            definition,
            disabledMaintenanceFacet: handle.disabledMaintenanceFacet || undefined,
            handle,
            methods,
        });
    }
    explain(principal: Principal, path: string, method: string, trace?: string[]): AuthDecision {
        const resolved = this.#resolveTarget(principal, path);
        if (!resolved.ok) return { ...resolved.decision, method };
        trace?.push("space", "path");
        return this.#evaluateMethod(principal, resolved.handle, method, trace);
    }
    recordAudit(principal: Principal, path: string, method: string, decision: AuthDecision): void {
        this.#audit(principal, decision, path, method, decision.targetUuid);
    }

    async invoke(
        principal: Principal,
        path: string,
        method: string,
        input: JsonValue,
        options: ObjectInvokeOptions = {},
    ): Promise<JsonValue | undefined> {
        const { decision, handle, handler } = this.#authorizeWithHandler(
            principal,
            path,
            method,
            this.#handlers,
            "handler",
        );
        const workspace =
            options.resolvedWorkspace ??
            (isOwnerPrincipal(principal) ? options.workspace : undefined);
        const targetHandle = workspace ? Object.freeze({ ...handle, workspace }) : handle;
        return await handler(
            targetHandle,
            method,
            input,
            dispatchContext(principal, decision, options),
        );
    }

    async subscribe(
        principal: Principal,
        path: string,
        stream: MessageStream,
        input: JsonValue,
        options: ObjectInvokeOptions = {},
    ): Promise<void> {
        const { decision, handle, handler } = this.#authorizeWithHandler(
            principal,
            path,
            "subscribe",
            this.#streamHandlers,
            "stream handler",
            { name: "subscribe", visibility: "owner" },
        );
        await handler(handle, stream, input, dispatchContext(principal, decision, options));
    }

    #authorizeWithHandler<H>(
        principal: Principal,
        path: string,
        method: string,
        registry: ReadonlyMap<string, H>,
        label: string,
        fallbackMethod?: ObjectMethodDescriptor,
    ) {
        const reject = (d: AuthDecision, p: string, uuid?: string): ObjectError => {
            this.#audit(principal, d, p, method, uuid);
            return this.#toObjectError(principal, d, p);
        };
        const resolved = this.#resolveTarget(principal, path);
        if (!resolved.ok) throw reject({ ...resolved.decision, method }, path);
        const handle = resolved.handle;
        const displayPath = handle.resolvedPath ?? handle.path;
        const decision = this.#evaluateMethod(principal, handle, method, undefined, fallbackMethod);
        if (!decision.allowed) throw reject(decision, displayPath, handle.uuid);
        const handler = registry.get(handle.definitionId);
        if (handler === undefined) {
            throw reject(
                notFound(
                    "path",
                    `No ${label} registered for object definition "${handle.definitionId}".`,
                    { method, path: displayPath, targetUuid: handle.uuid },
                ),
                displayPath,
                handle.uuid,
            );
        }
        this.#audit(principal, decision, displayPath, method, handle.uuid);
        return { decision, handle, handler };
    }

    headers(
        principal: Principal,
        prefix?: string,
        access?: Map<string, string>,
    ): TreeObjectHeader[] {
        return this.#visibleHandles(principal).flatMap((handle) => {
            const { definitionId, path, resolvedRevision: revision, uuid } = handle;
            if (
                prefix &&
                path !== prefix &&
                !path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`)
            ) {
                return [];
            }
            const definition = this.#registry.getDefinition(definitionId);
            if (!definition) return [];
            const isAllowed = (method: ObjectMethodDescriptor) =>
                this.#evaluateMethod(principal, handle, method.name).allowed;
            if (access) {
                const methods = definition.methods.filter(isAllowed);
                if (methods.length === 0) return [];
                access.set(uuid, JSON.stringify(methods));
            } else if (!definition.methods.some(isAllowed)) {
                return [];
            }
            const control =
                handle.kind === "control"
                    ? this.#registry.getControlObject(handle.objectId)
                    : undefined;
            const node =
                control ??
                (handle.kind === "context"
                    ? this.#registry.getContext(handle.ctxId!)
                    : handle.kind === "instance-bundle"
                      ? this.#registry.getInstanceById(uuid)
                      : this.#registry.getCapability(handle.instanceId!, handle.objectId));
            const kind =
                control?.nodeKind ?? (handle.kind === "capability" ? "capability" : "state");
            return node
                ? [
                      {
                          definitionId,
                          ...(definition.extensionId
                              ? { extensionId: definition.extensionId }
                              : {}),
                          kind,
                          path,
                          revision,
                          status: node.status,
                          uuid,
                      },
                  ]
                : [];
        });
    }

    #visibleHandles(principal: Principal): ObjectHandle[] {
        if (this.#validatePrincipal(principal) !== undefined) return [];
        const view = this.#projection.project(principal.effectiveSpace);
        if (!view.contextActive) return [];
        const results: ObjectHandle[] = [];
        for (const m of view.controlObjects.values()) {
            results.push(mkControlHandle(m, m.object.objectId, m.object.objectId));
        }
        if (this.#registry.getDefinition("context") !== undefined) {
            if (principal.effectiveSpace.kind === "root") {
                for (const m of view.contexts.values()) {
                    results.push(mkMountedContext(m, m.path));
                }
            } else if (view.selfContext !== undefined) {
                results.push(mkContextHandle(view.selfContext, "/context", "/context", "context"));
            }
        }
        const hasBundleDef = this.#registry.getDefinition("instance-bundle") !== undefined;
        for (const mount of view.instancesByName.values()) {
            if (hasBundleDef && mount.bundleMountable)
                results.push(mkInstanceHandle(mount, mount.path));
            for (const capMount of mount.capabilities.values())
                results.push(mkInstanceHandle(mount, capMount.path, capMount));
        }
        return results;
    }

    #resolveTarget(principal: Principal, target: string): ResolveResult {
        const parsed = parseObjectPath(target);
        if (parsed === undefined)
            return fail(
                notFound(
                    "path",
                    `Invalid object path "${target}".`,
                    { path: target },
                    "object.invalidPath",
                ),
            );
        const pf = this.#validatePrincipal(principal, target);
        if (pf !== undefined) return fail(pf);
        const view = this.#projection.project(principal.effectiveSpace);
        if (!view.contextActive) {
            return fail(
                this.#deny(
                    principal,
                    "space",
                    `Context space "${principal.effectiveSpace.kind === "root" ? "root" : `context:${principal.effectiveSpace.ctxId}:${principal.effectiveSpace.entryInstanceId.trim().toLowerCase()}`}" is inactive, removed, or mismatched with its entry instance.`,
                    { path: target },
                ),
            );
        }
        const normalized = target.length > 1 && target.endsWith("/") ? target.slice(0, -1) : target;
        const mountedControl = view.controlObjects.get(normalized);
        if (mountedControl !== undefined)
            return ok(mkControlHandle(mountedControl, mountedControl.object.objectId, target));
        return this.#resolveInView(principal, view, parsed, target);
    }

    #resolveInView(
        principal: Principal,
        view: ProjectedSpaceView,
        parsed: ParsedObjectPath,
        rawPath: string,
    ): ResolveResult {
        if (parsed.kind === "control") {
            const mount = view.controlObjects.get(parsed.objectId);
            if (!mount) {
                return fail(
                    principal.effectiveSpace.kind !== "root"
                        ? this.#deny(
                              principal,
                              "space",
                              `Control path "${rawPath}" is not mounted in this space.`,
                              { path: rawPath },
                          )
                        : notFound("path", `Control object "${parsed.objectId}" was not found.`, {
                              path: rawPath,
                          }),
                );
            }
            return ok(mkControlHandle(mount, mount.object.objectId, rawPath));
        }
        if (parsed.kind === "contexts") {
            if (principal.effectiveSpace.kind !== "root")
                return fail(
                    this.#deny(
                        principal,
                        "space",
                        `Context administration path "${rawPath}" is only mounted in the owner root space.`,
                        { path: rawPath },
                    ),
                );
            if (parsed.ctxId === undefined) {
                const mount = view.controlObjects.get("/contexts");
                return mount?.object.status === "active"
                    ? ok(mkControlHandle(mount, "/contexts", rawPath))
                    : fail(
                          notFound("path", "Contexts collection object is not mounted.", {
                              path: rawPath,
                          }),
                      );
            }
            const ctxMount = view.contexts.get(parsed.ctxId);
            return ctxMount
                ? ok(mkMountedContext(ctxMount, rawPath))
                : fail(
                      notFound("path", `Context "${parsed.ctxId}" was not found.`, {
                          path: rawPath,
                      }),
                  );
        }
        if (parsed.kind === "context") {
            if (principal.effectiveSpace.kind !== "context")
                return fail(
                    notFound("space", "/context is only mounted inside a stateful Context space.", {
                        path: rawPath,
                    }),
                );
            return view.selfContext
                ? ok(mkContextHandle(view.selfContext, "/context", rawPath, "context"))
                : fail(
                      this.#deny(
                          principal,
                          "space",
                          `Stateless or inactive context "${principal.effectiveSpace.ctxId}" does not mount a mutable /context object.`,
                          { path: rawPath },
                      ),
                  );
        }
        const byName = view.instancesByName.get(parsed.instanceKey);
        const mount = byName ?? view.instancesByAlias.get(parsed.instanceKey);
        if (mount === undefined)
            return fail(
                this.#explainMissingInstance(
                    principal,
                    parsed.instanceKey,
                    rawPath,
                    view.maskedInstanceIds,
                ),
            );
        return this.#resolveInstanceMount(principal, mount, rawPath, parsed.capabilityId);
    }

    #resolveInstanceMount(
        principal: Principal,
        mount: ProjectedInstanceMount,
        path: string,
        capId: string | undefined,
    ): ResolveResult {
        if (capId === undefined) {
            return mount.bundleMountable
                ? ok(mkInstanceHandle(mount, path))
                : fail(
                      notFound(
                          "status",
                          `Instance bundle "${mount.instance.name}" is disabled or stopped.`,
                          { path, targetUuid: mount.instance.id },
                      ),
                  );
        }
        const capMount = mount.capabilities.get(capId);
        if (!capMount) return fail(this.#explainMissingCapability(mount, capId, path));
        return ok(mkInstanceHandle(mount, path, capMount));
    }

    #evaluateMethod(
        principal: Principal,
        handle: ObjectHandle,
        methodName: string,
        trace?: string[],
        fallbackMethod?: ObjectMethodDescriptor,
    ): AuthDecision {
        const displayPath = handle.resolvedPath ?? handle.path;
        const extra: DecisionExtra = {
            method: methodName,
            path: displayPath,
            targetUuid: handle.uuid,
        };
        const pf = this.#validatePrincipal(principal, displayPath, handle.uuid, methodName);
        if (pf !== undefined) return pf;
        const definition = this.#registry.getDefinition(handle.definitionId);
        if (definition === undefined)
            return notFound(
                "path",
                `Object definition "${handle.definitionId}" is not registered.`,
                extra,
            );
        const method =
            definition.methods.find((entry) => entry.name === methodName) ?? fallbackMethod;
        if (method === undefined)
            return notFound(
                "path",
                `Method "${methodName}" does not exist on ${displayPath}.`,
                extra,
            );

        const baseAccess = evaluateCapabilityMethodAccess({
            enabled: !handle.disabledMaintenanceFacet,
            isOwner:
                principal.effectiveSpace.kind === "root" && hasOwnerRootAuthority(principal.actor),
            method,
        });
        if (!baseAccess.allowed) {
            return this.#deny(
                principal,
                baseAccess.layer,
                baseAccess.layer === "status"
                    ? `Object "${displayPath}" is disabled or stopped; only maintenance methods are permitted while inactive.`
                    : baseAccess.reason,
                extra,
            );
        }
        trace?.push("status");
        const visReason = this.#checkContextVisibility(principal, handle, method);
        if (visReason !== undefined) return this.#deny(principal, "visibility", visReason, extra);
        trace?.push("visibility");
        if (handle.allowedMethods && !handle.allowedMethods.includes(method.name)) {
            return this.#deny(
                principal,
                "capability-permission",
                `Method "${method.name}" is not in capability allowedMethods.`,
                extra,
            );
        }
        trace?.push("capability-permission");
        return {
            allowed: true,
            layer: "allowed",
            method: methodName,
            path: displayPath,
            reason: "Authorized.",
            targetUuid: handle.uuid,
        };
    }

    #checkContextVisibility(
        principal: Principal,
        handle: ObjectHandle,
        method: ObjectMethodDescriptor,
    ): string | undefined {
        const isRootOwner =
            hasOwnerRootAuthority(principal.actor) && principal.effectiveSpace.kind === "root";
        if (method.audiences && !method.audiences.includes(isRootOwner ? "native" : "model")) {
            return `Method "${method.name}" is unavailable to this audience.`;
        }
        const callerIsStateless =
            principal.effectiveSpace.kind === "context" &&
            (principal.effectiveSpace.stateless === true ||
                this.#registry.getContext(principal.effectiveSpace.ctxId)?.stateless === true);
        if (method.visibility === "context" && callerIsStateless)
            return `Method "${method.name}" requires a stateful Context.`;
        if (
            handle.kind === "context" &&
            handle.ctxId &&
            this.#registry.getContext(handle.ctxId)?.stateless &&
            (method.mutating || method.visibility === "context")
        )
            return `Target context "${handle.ctxId}" is a frozen stateless Context.`;
        return undefined;
    }

    #validatePrincipal(
        principal: Principal,
        path?: string,
        targetUuid?: string,
        method?: string,
    ): AuthDecision | undefined {
        const extra = Input.compact<DecisionExtra>({ method, path, targetUuid });
        if (principal.effectiveSpace.kind === "root" && !hasOwnerRootAuthority(principal.actor))
            return this.#deny(
                principal,
                "space",
                `Actor "${principal.actor.kind}" cannot access root namespace.`,
                extra,
            );
        if (principal.effectiveSpace.kind === "context") {
            const actorEntry = extractActorEntryInstanceId(principal.actor);
            if (
                actorEntry !== undefined &&
                actorEntry !== principal.effectiveSpace.entryInstanceId.trim().toLowerCase()
            )
                return this.#deny(
                    principal,
                    "space",
                    `Actor entry instance "${actorEntry}" does not match effectiveSpace entry instance.`,
                    extra,
                );
        }
        return undefined;
    }

    #explainMissingInstance(
        principal: Principal,
        key: string,
        rawPath: string,
        maskedIds: ReadonlySet<string>,
    ): AuthDecision {
        const live: InstanceObjectRecord | undefined = this.#registry.getInstanceByName(key);
        if (!live) return notFound("path", `Instance "${key}" was not found.`, { path: rawPath });
        const extra = { path: rawPath, targetUuid: live.id };
        if (principal.effectiveSpace.kind === "context") {
            if (maskedIds.has(live.id))
                return this.#deny(
                    principal,
                    "mask",
                    `Instance "${live.name}" is masked in context "${principal.effectiveSpace.ctxId}".`,
                    extra,
                );
            const entryId =
                this.#registry.getContext(principal.effectiveSpace.ctxId)?.entryInstanceId ??
                (principal.effectiveSpace.stateless === true
                    ? principal.effectiveSpace.entryInstanceId
                    : undefined);
            const entry = entryId ? this.#registry.getInstanceById(entryId) : undefined;
            if (
                entry &&
                entry.id !== live.id &&
                !isRemoteInstanceAllowed(entry.name, live.name, entry.remoteAcl)
            ) {
                return this.#deny(
                    principal,
                    "remote-acl",
                    `Instance "${live.name}" is not permitted by security.remote on entry instance "${entry.name}".`,
                    extra,
                );
            }
        }
        return notFound("status", `Instance "${live.name}" is disabled or unavailable.`, extra);
    }

    #explainMissingCapability(
        mount: ProjectedInstanceMount,
        capabilityId: string,
        rawPath: string,
    ): AuthDecision {
        const liveCap = this.#registry.getCapability(mount.instance.id, capabilityId);
        if (!liveCap || liveCap.status === "removed")
            return notFound(
                "path",
                `Capability "${capabilityId}" is not mounted on instance "${mount.instance.name}".`,
                { path: rawPath },
            );
        const inactive =
            liveCap.status !== "active" ||
            !mount.instance.enabled ||
            mount.instance.status !== "active";
        return notFound(
            "status",
            `Capability "${capabilityId}" is ${inactive ? "disabled or stopped" : "unavailable"} on instance "${mount.instance.name}".`,
            { path: rawPath, targetUuid: liveCap.uuid },
        );
    }

    #audit(
        principal: Principal,
        decision: AuthDecision,
        fallbackPath: string,
        method: string,
        targetUuid?: string,
    ): void {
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
        try {
            this.#onAuthAudit(event);
        } catch {
            /* isolate audit sink failures */
        }
    }

    #deny(
        principal: Principal,
        layer: AuthDecisionLayer,
        reason: string,
        extra: DecisionExtra = {},
    ): AuthDecision {
        return Input.compact<AuthDecision>({
            allowed: false,
            code: principal.audience === "model" ? "object.notFound" : "object.permissionDenied",
            layer,
            reason,
            ...extra,
        });
    }

    #toObjectError(
        principal: Principal,
        decision: AuthDecision,
        fallbackPath: string,
    ): ObjectError {
        const code = decision.code ?? "object.notFound";
        const path = decision.path ?? fallbackPath;
        if (principal.audience === "model" && code === "object.notFound")
            return new ObjectError({
                code,
                details: { path },
                layer: "path",
                message: `Resource "${path}" was not found.`,
            });
        return new ObjectError({
            code,
            details: Input.compact({
                layer: decision.layer,
                method: decision.method,
                path,
                targetUuid: decision.targetUuid,
            }) as Record<string, JsonValue>,
            layer: decision.layer,
            message: decision.reason,
        });
    }
}

const mkControlHandle = (
    mount: ProjectedControlMount,
    path: string,
    resolvedPath: string,
): ObjectHandle =>
    freezeCompact<ObjectHandle>({
        allowedMethods: mount.allowedMethods,
        definitionId: mount.object.definitionId,
        disabledMaintenanceFacet: mount.object.status !== "active" || undefined,
        kind: "control",
        objectId: mount.object.objectId,
        path,
        resolvedPath,
        resolvedRevision: mount.object.revision,
        uuid: mount.object.uuid,
    });

const mkContextHandle = (
    ctx: ContextObjectRecord,
    path: string,
    resolvedPath: string,
    objectId: string,
    disabled?: boolean,
): ObjectHandle =>
    freezeCompact<ObjectHandle>({
        ctxId: ctx.ctxId,
        definitionId: "context",
        disabledMaintenanceFacet: disabled || undefined,
        kind: "context",
        objectId,
        path,
        resolvedPath,
        resolvedRevision: ctx.revision,
        uuid: ctx.uuid,
    });

const mkInstanceHandle = (
    mount: ProjectedInstanceMount,
    resolvedPath: string,
    cap?: ProjectedCapabilityMount,
): ObjectHandle => {
    return freezeCompact<ObjectHandle>({
        capabilityId: cap?.capability.objectId,
        definitionId: cap ? cap.capability.definitionId : "instance-bundle",
        disabledMaintenanceFacet:
            (cap ? cap.disabledMaintenanceFacet : mount.bundleDisabledMaintenanceFacet) ||
            undefined,
        instanceId: mount.instance.id,
        instanceName: mount.instance.name,
        kind: cap ? "capability" : "instance-bundle",
        objectId: cap ? cap.capability.objectId : mount.instance.name,
        path: cap ? cap.path : mount.path,
        resolvedPath,
        resolvedRevision: cap ? cap.capability.revision : mount.instance.revision,
        uuid: cap ? cap.capability.uuid : mount.instance.id,
    });
};

const hasOwnerRootAuthority = (actor: Actor): boolean =>
    actor.kind === "owner" ||
    actor.kind === "system" ||
    (actor.kind === "extension" && hasOwnerRootAuthority(actor.parentActor));
const dispatchContext = (
    principal: Principal,
    decision: AuthDecision,
    options: ObjectInvokeOptions,
) => ({
    decision,
    ...(options.invocation === undefined ? {} : { invocation: options.invocation }),
    ...(options.portContext === undefined ? {} : { portContext: options.portContext }),
    principal,
    signal: options.signal ?? options.portContext?.signal ?? new AbortController().signal,
});
const mkMountedContext = (
    m: { context: ContextObjectRecord; disabledMaintenanceFacet?: boolean; path: string },
    displayPath: string,
): ObjectHandle =>
    mkContextHandle(m.context, m.path, displayPath, m.context.ctxId, m.disabledMaintenanceFacet);
const extractActorEntryInstanceId = (actor: Actor): string | undefined =>
    actor.kind === "mcp-client"
        ? actor.entryInstanceId.trim().toLowerCase()
        : actor.kind === "extension"
          ? extractActorEntryInstanceId(actor.parentActor)
          : undefined;

function parseObjectPath(rawPath: string): ParsedObjectPath | undefined {
    if (!rawPath.startsWith("/") || rawPath.includes("\0") || rawPath.includes("\\"))
        return undefined;
    const segments = (rawPath.length > 1 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath)
        .slice(1)
        .split("/");
    if (segments.length === 0 || segments.some((s) => !isValidSegment(s))) return undefined;
    const [head, second, third] = segments;
    if (head === "contexts")
        return segments.length <= 2
            ? second
                ? { ctxId: second, kind: "contexts" }
                : { kind: "contexts" }
            : undefined;
    if (head === "context") return segments.length === 1 ? { kind: "context" } : undefined;
    if (head === "instances" && segments.length > 1)
        return segments.length <= 3
            ? third
                ? { capabilityId: third, instanceKey: second!, kind: "instance" }
                : { instanceKey: second!, kind: "instance" }
            : undefined;
    return { kind: "control", objectId: `/${segments.join("/")}` };
}
