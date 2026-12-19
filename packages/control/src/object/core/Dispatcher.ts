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
import type { CodeMethodInvocationContext } from "../Api.js";
import type { ObjectRegistry } from "./Registry.js";
import {
    ObjectError,
    containsExtensionActor,
    freezeCompact,
    intersectBundlePermissions,
    intersectCapabilityPermissions,
    own,
    spaceKeyOf,
    type Actor,
    type AuthDecision,
    type AuthDecisionLayer,
    type BundlePermission,
    type CapabilityPermission,
    type ContextObjectRecord,
    type DelegationCeiling,
    type InstanceObjectRecord,
    type ObjectAuthAuditEvent,
    type ObjectErrorCode,
    type ObjectHandle,
    type ObjectMethodDescriptor,
    type ObjectMethodHandler,
    type ObjectStreamHandler,
    type Principal,
    type VisibleMethodEntry,
    type VisibleObjectEntry,
} from "../Types.js";

export interface ObjectInvokeOptions {
    readonly portContext?: ControlPortContext;
    readonly signal?: AbortSignal;
    readonly workspace?: string;
}
export interface ObjectDispatcherOptions {
    readonly onAuthAudit?: (event: ObjectAuthAuditEvent) => void;
    readonly projection: SpaceProjection;
    readonly registry: ObjectRegistry;
}
export type CapabilityMethodAccessResult =
    | { readonly allowed: true }
    | { readonly allowed: false; readonly layer: "status" | "visibility"; readonly reason: string };

export function evaluateCapabilityMethodAccess(input: {
    readonly enabled: boolean;
    readonly isOwner: boolean;
    readonly method?: {
        readonly maintenanceWhenDisabled?: boolean;
        readonly name?: string;
        readonly visibility?: string;
    };
}): CapabilityMethodAccessResult {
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
const notFound = (
    layer: AuthDecisionLayer,
    reason: string,
    extra: DecisionExtra = {},
    code: ObjectErrorCode = "object.notFound",
): AuthDecision => Input.compact<AuthDecision>({ allowed: false, code, layer, reason, ...extra });

export interface ObjectHandleOps {
    close?(handleId: string): Promise<void>;
    invoke(
        handleId: string,
        method: string,
        input: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue | undefined>;
    open(target: JsonValue, context: CodeMethodInvocationContext): Promise<string>;
}

export class ObjectDispatcher {
    readonly #registry: ObjectRegistry;
    readonly #projection: SpaceProjection;
    readonly #onAuthAudit?: (event: ObjectAuthAuditEvent) => void;
    readonly #handlers = new Map<string, ObjectMethodHandler>();
    readonly #streamHandlers = new Map<string, ObjectStreamHandler>();
    readonly #handleOps = new Map<string, ObjectHandleOps>();

    constructor(options: ObjectDispatcherOptions) {
        this.#registry = options.registry;
        this.#projection = options.projection;
        this.#onAuthAudit = options.onAuthAudit;
    }

    registerHandleOps(definitionId: string, ops: ObjectHandleOps): () => void {
        this.#handleOps.set(definitionId, ops);
        return () => {
            if (this.#handleOps.get(definitionId) === ops) this.#handleOps.delete(definitionId);
        };
    }

    getHandleOps(definitionId: string): ObjectHandleOps | undefined {
        return this.#handleOps.get(definitionId);
    }

    registerHandler(definitionId: string, handler: ObjectMethodHandler): () => void {
        this.#handlers.set(definitionId, handler);
        return () => {
            if (this.#handlers.get(definitionId) === handler) this.#handlers.delete(definitionId);
        };
    }
    registerStreamHandler(definitionId: string, handler: ObjectStreamHandler): () => void {
        this.#streamHandlers.set(definitionId, handler);
        return () => {
            if (this.#streamHandlers.get(definitionId) === handler)
                this.#streamHandlers.delete(definitionId);
        };
    }
    hasStreamHandler(definitionId: string): boolean {
        return this.#streamHandlers.has(definitionId);
    }
    resolve(principal: Principal, rawPath: string): ObjectHandle {
        const result = this.#resolveTarget(principal, rawPath);
        if (!result.ok) throw this.#toObjectError(principal, result.decision, rawPath);
        return result.handle;
    }
    describeObject(
        principal: Principal,
        target: string | ObjectHandle,
    ): VisibleObjectEntry | undefined {
        const resolved = this.#resolveTarget(principal, target);
        if (!resolved.ok)
            throw this.#toObjectError(
                principal,
                resolved.decision,
                typeof target === "string" ? target : (target.resolvedPath ?? target.path),
            );
        return this.#buildVisibleEntry(principal, resolved.handle);
    }
    explain(
        principal: Principal,
        target: string | ObjectHandle,
        method: string,
        trace?: string[],
    ): AuthDecision {
        const resolved = this.#resolveTarget(principal, target);
        if (!resolved.ok) return { ...resolved.decision, method };
        trace?.push("space", "path");
        return this.#evaluateMethod(principal, resolved.handle, method, trace);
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
        const { decision, displayPath, handle, reject } = this.#authorizeCall(
            principal,
            target,
            method,
        );
        const handler = this.#handlers.get(handle.definitionId);
        if (handler === undefined)
            throw reject(
                notFound(
                    "path",
                    `No handler registered for object definition "${handle.definitionId}".`,
                    { method, path: displayPath, targetUuid: handle.uuid },
                ),
                displayPath,
                handle.uuid,
            );
        this.#audit(principal, decision, displayPath, method, handle.uuid);
        const targetHandle =
            principal.actor.kind === "owner" &&
            principal.effectiveSpace.kind === "root" &&
            options.workspace
                ? Object.freeze({ ...handle, workspace: options.workspace })
                : handle;
        return await handler(targetHandle, method, input, {
            decision,
            ...(options.portContext === undefined ? {} : { portContext: options.portContext }),
            principal,
            signal: options.signal ?? options.portContext?.signal ?? new AbortController().signal,
        });
    }

    async subscribe(
        principal: Principal,
        target: string | ObjectHandle,
        stream: MessageStream,
        input: JsonValue,
        options: ObjectInvokeOptions = {},
    ): Promise<void> {
        const { decision, displayPath, handle, reject } = this.#authorizeCall(
            principal,
            target,
            "subscribe",
            { name: "subscribe", visibility: "owner" },
        );
        const handler = this.#streamHandlers.get(handle.definitionId);
        if (handler === undefined)
            throw reject(
                notFound(
                    "path",
                    `No stream handler registered for object definition "${handle.definitionId}".`,
                    { method: "subscribe", path: displayPath, targetUuid: handle.uuid },
                ),
                displayPath,
                handle.uuid,
            );
        this.#audit(principal, decision, displayPath, "subscribe", handle.uuid);
        await handler(handle, stream, input, {
            decision,
            ...(options.portContext === undefined ? {} : { portContext: options.portContext }),
            principal,
            signal: options.signal ?? options.portContext?.signal ?? new AbortController().signal,
        });
    }

    #authorizeCall(
        principal: Principal,
        target: string | ObjectHandle,
        method: string,
        fallbackMethod?: ObjectMethodDescriptor,
    ) {
        const reject = (d: AuthDecision, p: string, uuid?: string): ObjectError => {
            this.#audit(principal, d, p, method, uuid);
            return this.#toObjectError(principal, d, p);
        };
        const fallbackPath =
            typeof target === "string" ? target : (target.resolvedPath ?? target.path);
        const resolved = this.#resolveTarget(principal, target);
        if (!resolved.ok) throw reject({ ...resolved.decision, method }, fallbackPath);
        const handle = resolved.handle;
        const displayPath = handle.resolvedPath ?? handle.path;
        const decision = this.#evaluateMethod(principal, handle, method, undefined, fallbackMethod);
        if (!decision.allowed) throw reject(decision, displayPath, handle.uuid);
        return { decision, displayPath, handle, reject };
    }

    #buildVisibleEntry(principal: Principal, handle: ObjectHandle): VisibleObjectEntry | undefined {
        if (
            principal.delegationCeiling &&
            checkDelegation(handle, principal.delegationCeiling) !== undefined
        )
            return undefined;
        const definition = this.#registry.getDefinition(handle.definitionId);
        if (definition === undefined) return undefined;
        const methods: VisibleMethodEntry[] = [];
        const allowedDescriptors: ObjectMethodDescriptor[] = [];
        for (const descriptor of definition.methods) {
            const decision = this.#evaluateMethod(principal, handle, descriptor.name);
            if (decision.allowed) {
                methods.push({ allowed: true, descriptor });
                allowedDescriptors.push(descriptor);
            } else if (principal.audience === "human")
                methods.push({ allowed: false, deniedReason: decision.reason, descriptor });
        }
        if (principal.audience === "model" && methods.length === 0) return undefined;
        const exposedDef =
            principal.audience === "model"
                ? Object.freeze({ ...definition, methods: Object.freeze(allowedDescriptors) })
                : definition;
        return Input.compact<VisibleObjectEntry>({
            definition: exposedDef,
            disabledMaintenanceFacet: handle.disabledMaintenanceFacet || undefined,
            handle,
            methods,
        });
    }

    visibleObjects(principal: Principal): readonly VisibleObjectEntry[] {
        return this.#visibleHandles(principal).flatMap(
            (handle) => this.#buildVisibleEntry(principal, handle) ?? [],
        );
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
            return node ? [{ definitionId, kind, path, revision, status: node.status, uuid }] : [];
        });
    }

    #visibleHandles(principal: Principal): ObjectHandle[] {
        if (this.#validatePrincipal(principal) !== undefined) return [];
        const view = this.#projection.project(principal.effectiveSpace);
        if (!view.contextActive) return [];
        const results: ObjectHandle[] = [];
        for (const m of view.controlObjects.values()) {
            results.push(mkControlHandle(view, m, m.object.objectId, m.object.objectId));
        }
        if (this.#registry.getDefinition("context") !== undefined) {
            if (principal.effectiveSpace.kind === "root") {
                for (const m of view.contexts.values()) {
                    results.push(
                        mkContextHandle(
                            view,
                            m.context,
                            m.path,
                            m.path,
                            m.context.ctxId,
                            m.disabledMaintenanceFacet,
                        ),
                    );
                }
            } else if (view.selfContext !== undefined) {
                results.push(
                    mkContextHandle(view, view.selfContext, "/context", "/context", "context"),
                );
            }
        }
        const hasBundleDef = this.#registry.getDefinition("instance-bundle") !== undefined;
        for (const mount of view.instancesByName.values()) {
            if (hasBundleDef && mount.bundleMountable)
                results.push(mkInstanceHandle(view, mount, mount.path));
            for (const capMount of mount.capabilities.values())
                results.push(mkInstanceHandle(view, mount, capMount.path, { capMount }));
        }
        return results;
    }

    #resolveTarget(principal: Principal, target: string | ObjectHandle): ResolveResult {
        const isPath = typeof target === "string";
        const displayPath = isPath ? target : (target.resolvedPath ?? target.path);
        const parsed =
            isPath && this.#registry.getControlObject(target)?.path === target
                ? { kind: "control" as const, objectId: target }
                : isPath
                  ? parseObjectPath(target)
                  : undefined;
        if (isPath && parsed === undefined)
            return fail(
                notFound(
                    "path",
                    `Invalid object path "${target}".`,
                    { path: target },
                    "object.invalidPath",
                ),
            );
        const pf = this.#validatePrincipal(
            principal,
            displayPath,
            isPath ? undefined : target.uuid,
        );
        if (pf !== undefined) return fail(pf);
        const currentSpaceKey = spaceKeyOf(principal.effectiveSpace);
        if (!isPath && target.spaceKey !== currentSpaceKey) {
            return fail(
                this.#deny(
                    principal,
                    "handle",
                    `Handle resolved in space "${target.spaceKey}" cannot be used in space "${currentSpaceKey}".`,
                    { path: displayPath, targetUuid: target.uuid },
                ),
            );
        }
        const view = this.#projection.project(principal.effectiveSpace);
        if (!view.contextActive) {
            return fail(
                this.#deny(
                    principal,
                    "space",
                    isPath
                        ? `Context space "${currentSpaceKey}" is inactive, removed, or mismatched with its entry instance.`
                        : `Context space "${currentSpaceKey}" is no longer active.`,
                    { path: displayPath, targetUuid: isPath ? undefined : target.uuid },
                ),
            );
        }
        const res = isPath
            ? this.#resolveInView(principal, view, parsed!, target)
            : this.#revalidateInView(principal, view, target, displayPath);
        if (!res.ok) return res;
        const delReason = principal.delegationCeiling
            ? checkDelegation(res.handle, principal.delegationCeiling)
            : undefined;
        return delReason
            ? fail(
                  this.#deny(principal, "delegation", delReason, {
                      path: displayPath,
                      targetUuid: res.handle.uuid,
                  }),
              )
            : res;
    }

    #resolveInView(
        principal: Principal,
        view: ProjectedSpaceView,
        parsed: ParsedObjectPath,
        rawPath: string,
    ): ResolveResult {
        if (parsed.kind === "control") {
            const mount = view.controlObjects.get(parsed.objectId);
            if (!mount || (mount.object.status !== "active" && mount.object.status !== "error")) {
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
            return ok(mkControlHandle(view, mount, mount.object.objectId, rawPath));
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
                    ? ok(mkControlHandle(view, mount, "/contexts", rawPath))
                    : fail(
                          notFound("path", "Contexts collection object is not mounted.", {
                              path: rawPath,
                          }),
                      );
            }
            const ctxMount = view.contexts.get(parsed.ctxId);
            return ctxMount
                ? ok(
                      mkContextHandle(
                          view,
                          ctxMount.context,
                          ctxMount.path,
                          rawPath,
                          ctxMount.context.ctxId,
                          ctxMount.disabledMaintenanceFacet,
                      ),
                  )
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
                ? ok(mkContextHandle(view, view.selfContext, "/context", rawPath, "context"))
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
        return this.#resolveInstanceMount(
            principal,
            view,
            mount,
            rawPath,
            parsed.capabilityId,
            byName === undefined ? parsed.instanceKey : undefined,
        );
    }

    #revalidateInView(
        principal: Principal,
        view: ProjectedSpaceView,
        handle: ObjectHandle,
        displayPath: string,
    ): ResolveResult {
        const stale = (reason: string): ResolveResult =>
            fail(notFound("handle", reason, { path: displayPath, targetUuid: handle.uuid }));
        if (handle.kind === "control") {
            const mount = view.controlObjects.get(handle.objectId);
            const live = mount?.object;
            if (
                !mount ||
                !live ||
                live.kind !== "control" ||
                live.uuid !== handle.uuid ||
                (live.status !== "active" && live.status !== "error")
            )
                return stale(`Control object "${handle.objectId}" is no longer available.`);
            if (handle.controlRefId !== undefined && mount.controlRefId !== handle.controlRefId)
                return stale(
                    `Explicit control mount for handle "${displayPath}" was revoked or replaced.`,
                );
            return ok(
                mkControlHandle(
                    view,
                    mount,
                    live.objectId,
                    displayPath,
                    intersectCapabilityPermissions(handle.capabilityPermission, mount.permission),
                ),
            );
        }
        if (handle.kind === "context") {
            if (principal.effectiveSpace.kind === "root") {
                const ctxMount = handle.ctxId ? view.contexts.get(handle.ctxId) : undefined;
                return ctxMount && ctxMount.context.uuid === handle.uuid
                    ? ok(
                          mkContextHandle(
                              view,
                              ctxMount.context,
                              ctxMount.path,
                              displayPath,
                              ctxMount.context.ctxId,
                              ctxMount.disabledMaintenanceFacet,
                          ),
                      )
                    : stale(`Context handle "${displayPath}" is no longer available.`);
            }
            return view.selfContext &&
                view.selfContext.uuid === handle.uuid &&
                view.selfContext.status === "active"
                ? ok(mkContextHandle(view, view.selfContext, "/context", "/context", "context"))
                : stale(`Context handle "${displayPath}" is no longer active.`);
        }
        if (handle.instanceId === undefined)
            return stale(`Handle "${displayPath}" is missing its instance UUID.`);
        const mount = view.instancesById.get(handle.instanceId);
        if (mount === undefined) {
            const liveById = this.#registry.getInstanceById(handle.instanceId);
            return liveById
                ? fail(
                      this.#explainMissingInstance(
                          principal,
                          liveById,
                          displayPath,
                          view.maskedInstanceIds,
                      ),
                  )
                : stale(
                      `Instance ${handle.instanceName ?? handle.instanceId} (uuid ${handle.instanceId}) no longer exists.`,
                  );
        }
        if (handle.bundleRefId !== undefined && mount.bundleRefId !== handle.bundleRefId)
            return stale(
                `Explicit bundle mount for handle "${displayPath}" was revoked or replaced.`,
            );
        if (handle.resolvedAlias !== undefined && !mount.aliases.includes(handle.resolvedAlias))
            return stale(
                `Alias "${handle.resolvedAlias}" for handle "${displayPath}" is no longer mounted.`,
            );
        return this.#resolveInstanceMount(
            principal,
            view,
            mount,
            displayPath,
            handle.kind === "instance-bundle"
                ? undefined
                : (handle.capabilityId ?? handle.objectId),
            handle.resolvedAlias,
            handle,
            stale,
        );
    }

    #resolveInstanceMount(
        principal: Principal,
        view: ProjectedSpaceView,
        mount: ProjectedInstanceMount,
        path: string,
        capId: string | undefined,
        resolvedAlias: string | undefined,
        handle?: ObjectHandle,
        stale?: (reason: string) => ResolveResult,
    ): ResolveResult {
        const bundlePermission = handle
            ? intersectBundlePermissions(handle.bundlePermission, mount.bundlePermission)
            : mount.bundlePermission;
        if (capId === undefined) {
            if (handle && mount.instance.id !== handle.uuid)
                return stale!(`Instance bundle UUID mismatch for "${path}".`);
            return mount.bundleMountable
                ? ok(mkInstanceHandle(view, mount, path, { bundlePermission, resolvedAlias }))
                : fail(
                      notFound(
                          "status",
                          `Instance bundle "${mount.instance.name}" is disabled or stopped.`,
                          { path, targetUuid: mount.instance.id },
                      ),
                  );
        }
        const capMount = mount.capabilities.get(capId);
        if (!capMount || (handle && capMount.capability.uuid !== handle.uuid))
            return fail(this.#explainMissingCapability(principal, mount, capId, path));
        if (
            handle?.capabilityRefId !== undefined &&
            capMount.capabilityRefId !== handle.capabilityRefId
        )
            return stale!(
                `Explicit capability mount for handle "${path}" was revoked or replaced.`,
            );
        const capabilityPermission = handle
            ? intersectCapabilityPermissions(handle.capabilityPermission, capMount.permission)
            : capMount.permission;
        return ok(
            mkInstanceHandle(view, mount, path, {
                bundlePermission,
                capabilityPermission,
                capMount,
                resolvedAlias,
            }),
        );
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
        const checks: ReadonlyArray<readonly [AuthDecisionLayer, string | undefined]> = [
            ...(baseAccess.allowed
                ? []
                : [
                      [
                          baseAccess.layer,
                          baseAccess.layer === "status"
                              ? `Object "${displayPath}" is disabled or stopped; only maintenance methods are permitted while inactive.`
                              : baseAccess.reason,
                      ] as const,
                  ]),
            ["visibility", this.#checkContextVisibility(principal, handle, method)],
            [
                "bundle-permission",
                checkBundlePermission(handle, method, handle.bundlePermission, handle.workspace),
            ],
            [
                "capability-permission",
                checkCapabilityPermission(method, handle.capabilityPermission),
            ],
            [
                "delegation",
                principal.delegationCeiling
                    ? checkDelegation(handle, principal.delegationCeiling, methodName)
                    : undefined,
            ],
        ];
        if (baseAccess.allowed) trace?.push("status");
        for (const [layer, reason] of checks) {
            if (reason !== undefined) return this.#deny(principal, layer, reason, extra);
            trace?.push(layer);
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

    #checkContextVisibility(
        principal: Principal,
        handle: ObjectHandle,
        method: ObjectMethodDescriptor,
    ): string | undefined {
        const isRootOwner =
            principal.actor.kind === "owner" && principal.effectiveSpace.kind === "root";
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
        if (containsExtensionActor(principal.actor) && principal.delegationCeiling === undefined)
            return this.#deny(
                principal,
                "delegation",
                "Extension principal must carry an explicit delegationCeiling.",
                extra,
            );
        return undefined;
    }

    #explainMissingInstance(
        principal: Principal,
        keyOrRecord: string | InstanceObjectRecord,
        rawPath: string,
        maskedIds: ReadonlySet<string>,
    ): AuthDecision {
        let live: InstanceObjectRecord | undefined;
        if (typeof keyOrRecord === "string") {
            live = this.#registry.getInstanceByName(keyOrRecord);
            if (!live && principal.effectiveSpace.kind === "context") {
                const boundId = this.#projection.resolveBoundAlias(
                    principal.effectiveSpace.ctxId,
                    keyOrRecord,
                );
                if (boundId !== undefined) live = this.#registry.getInstanceById(boundId);
            }
            if (!live)
                return notFound("path", `Instance "${keyOrRecord}" was not found.`, {
                    path: rawPath,
                });
        } else live = keyOrRecord;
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
        principal: Principal,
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
        const extra = { path: rawPath, targetUuid: liveCap.uuid };
        if (
            liveCap.status !== "active" ||
            !mount.instance.enabled ||
            mount.instance.status !== "active"
        )
            return notFound(
                "status",
                `Capability "${capabilityId}" is disabled or stopped on instance "${mount.instance.name}".`,
                extra,
            );
        const perm = mount.bundlePermission;
        if (
            perm &&
            (perm.denyCapabilities?.includes(capabilityId) ||
                (perm.allowCapabilities && !perm.allowCapabilities.includes(capabilityId)))
        ) {
            return this.#deny(
                principal,
                "bundle-permission",
                `Capability "${capabilityId}" is excluded by bundle permission on ${mount.path}.`,
                extra,
            );
        }
        return notFound(
            "status",
            `Capability "${capabilityId}" is unavailable on instance "${mount.instance.name}".`,
            extra,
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
    view: ProjectedSpaceView,
    mount: ProjectedControlMount,
    path: string,
    resolvedPath: string,
    permission = mount.permission,
): ObjectHandle =>
    freezeCompact<ObjectHandle>({
        capabilityPermission: permission,
        controlRefId: mount.controlRefId,
        definitionId: mount.object.definitionId,
        disabledMaintenanceFacet: mount.object.status === "error" || undefined,
        kind: "control",
        objectId: mount.object.objectId,
        path,
        resolvedEpoch: view.epoch,
        resolvedPath,
        resolvedRevision: mount.object.revision,
        spaceKey: view.spaceKey,
        uuid: mount.object.uuid,
    });

const mkContextHandle = (
    view: ProjectedSpaceView,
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
        resolvedEpoch: view.epoch,
        resolvedPath,
        resolvedRevision: ctx.revision,
        spaceKey: view.spaceKey,
        uuid: ctx.uuid,
    });

const mkInstanceHandle = (
    view: ProjectedSpaceView,
    mount: ProjectedInstanceMount,
    resolvedPath: string,
    opts: {
        readonly bundlePermission?: BundlePermission;
        readonly capabilityPermission?: CapabilityPermission;
        readonly capMount?: ProjectedCapabilityMount;
        readonly resolvedAlias?: string;
    } = {},
): ObjectHandle => {
    const cap = opts.capMount;
    return freezeCompact<ObjectHandle>({
        bundlePermission: opts.bundlePermission ?? mount.bundlePermission,
        bundleRefId: mount.bundleRefId,
        capabilityId: cap?.capability.objectId,
        capabilityPermission: cap ? (opts.capabilityPermission ?? cap.permission) : undefined,
        capabilityRefId: cap?.capabilityRefId,
        definitionId: cap ? cap.capability.definitionId : "instance-bundle",
        disabledMaintenanceFacet:
            (cap ? cap.disabledMaintenanceFacet : mount.bundleDisabledMaintenanceFacet) ||
            undefined,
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
};

const hasOwnerRootAuthority = (actor: Actor): boolean =>
    actor.kind === "owner" ||
    actor.kind === "system" ||
    (actor.kind === "extension" && hasOwnerRootAuthority(actor.parentActor));
const extractActorEntryInstanceId = (actor: Actor): string | undefined =>
    actor.kind === "mcp-client"
        ? actor.entryInstanceId.trim().toLowerCase()
        : actor.kind === "extension"
          ? extractActorEntryInstanceId(actor.parentActor)
          : undefined;

function checkBundlePermission(
    handle: ObjectHandle,
    method: ObjectMethodDescriptor,
    perm: BundlePermission | undefined,
    workspace: string | undefined,
): string | undefined {
    if (perm === undefined) return undefined;
    if (perm.readOnly && method.mutating)
        return `Method "${method.name}" is mutating and blocked by read-only bundle permission.`;
    if (perm.requireWorkspace && method.requiresWorkspace && workspace === undefined)
        return `Method "${method.name}" requires an attached workspace.`;
    if (handle.kind !== "capability") return undefined;
    const capId = handle.capabilityId ?? handle.objectId;
    if (perm.denyCapabilities?.includes(capId))
        return `Capability "${capId}" is excluded by bundle denyCapabilities.`;
    if (perm.allowCapabilities && !perm.allowCapabilities.includes(capId))
        return `Capability "${capId}" is not in bundle allowCapabilities.`;
    const allowedForCap = own(perm.allowMethods, capId);
    return allowedForCap && !allowedForCap.includes(method.name)
        ? `Method "${method.name}" is not in bundle allowMethods for capability "${capId}".`
        : undefined;
}

function checkCapabilityPermission(
    method: ObjectMethodDescriptor,
    perm: CapabilityPermission | undefined,
): string | undefined {
    if (perm === undefined) return undefined;
    if (perm.readOnly && method.mutating)
        return `Method "${method.name}" is mutating and blocked by read-only capability permission.`;
    if (perm.deniedMethods?.includes(method.name))
        return `Method "${method.name}" is explicitly denied by capability permission.`;
    return perm.allowedMethods && !perm.allowedMethods.includes(method.name)
        ? `Method "${method.name}" is not in capability allowedMethods.`
        : undefined;
}

function checkDelegation(
    handle: ObjectHandle,
    ceiling: DelegationCeiling,
    methodName?: string,
): string | undefined {
    if (handle.kind === "control") {
        const isCtx = handle.path === "/contexts";
        return (isCtx ? ceiling.allowContexts : ceiling.allowControl) === true
            ? undefined
            : `Delegated plugin is not permitted to access ${isCtx ? "contexts collection" : "control object"} "${handle.path}".`;
    }
    if (handle.kind === "context")
        return ceiling.allowContexts === true
            ? undefined
            : `Delegated plugin is not permitted to access context object "${handle.path}".`;
    const key =
        handle.kind === "instance-bundle"
            ? "instance-bundle"
            : (handle.capabilityId ?? handle.objectId);
    if (!Object.hasOwn(ceiling.allowedCapabilities, key)) {
        return handle.kind === "instance-bundle"
            ? `Delegated plugin is not permitted to access instance bundle "${handle.path}".`
            : `Delegated plugin does not have permission for capability "${key}".`;
    }
    const allowed = ceiling.allowedCapabilities[key];
    if (Array.isArray(allowed) && allowed.length === 0)
        return `Delegated plugin has an empty method allowlist for "${key}".`;
    return methodName !== undefined &&
        (allowed === undefined || (allowed !== "*" && !allowed.includes(methodName)))
        ? `Delegated plugin is not permitted to invoke "${key}.${methodName}".`
        : undefined;
}

function parseObjectPath(rawPath: string): ParsedObjectPath | undefined {
    if (!rawPath.startsWith("/") || rawPath.includes("\0") || rawPath.includes("\\"))
        return undefined;
    const segments = (rawPath.length > 1 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath)
        .slice(1)
        .split("/");
    if (segments.length === 0 || segments.some((s) => s.length === 0 || s === "." || s === ".."))
        return undefined;
    const [head, second, third] = segments;
    if (head === "control" && segments.length === 2)
        return { kind: "control", objectId: `/control/${second!}` };
    if (head === "contexts" && segments.length <= 2)
        return second ? { ctxId: second, kind: "contexts" } : { kind: "contexts" };
    if (head === "context" && segments.length === 1) return { kind: "context" };
    if (
        (head === "instances" ||
            head === "config" ||
            head === "extensions" ||
            head === "artifacts") &&
        segments.length === 1
    )
        return { kind: "control", objectId: `/${head}` };
    if (head === "instances" && (segments.length === 2 || segments.length === 3))
        return third
            ? { capabilityId: third, instanceKey: second!, kind: "instance" }
            : { instanceKey: second!, kind: "instance" };
    return undefined;
}
