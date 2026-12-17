import {
    controlErrorCodes,
    createRemoteError,
    routeModule,
    type ControlPortContext,
    type ControlPortDefinition,
    type ControlPortStreamHandler,
    type JsonValue,
} from "@portable-devshell/shared";
import type { ObjectCoreRuntime } from "./Api.js";
import {
    ObjectError,
    downgradeOwnerPrincipal,
    isOwnerPrincipal,
    ownerPrincipalFromControlSubject,
    type EffectiveSpace,
    type Principal,
    type VisibleObjectEntry,
} from "./Types.js";
import type { ControlObjectSpec } from "../util/ControlObject.js";

export {
    defineControlObject,
    ownerRead,
    ownerWrite,
    type ControlObjectExtraDefinition,
    type ControlObjectMethodHandler,
    type ControlObjectMethodSpec,
    type ControlObjectSpec,
} from "../util/ControlObject.js";

export interface ObjectRouteModuleOptions {
    readonly objectCore: ObjectCoreRuntime;
    readonly resolveDowngradeSpace?: (asSpace: string) => { readonly space: Extract<EffectiveSpace, { kind: "context" }> };
    readonly subscriptions?: Readonly<Record<string, ControlPortStreamHandler>>;
    readonly syncObjectCore?: () => void;
}

const isRecord = (v: unknown): v is Record<string, JsonValue> => typeof v === "object" && v !== null && !Array.isArray(v);
function invalidObjectRequest(message: string): never {
    throw createRemoteError({ code: controlErrorCodes.invalidTarget, message, retryable: false });
}

export function registerControlObjects(
    core: ObjectCoreRuntime,
    specs: readonly (ControlObjectSpec | undefined)[],
): { readonly dispose: () => void; readonly subscriptions: Readonly<Record<string, ControlPortStreamHandler>> } {
    const cleanups: Array<() => void> = [];
    const subscriptions: Record<string, ControlPortStreamHandler> = {};
    for (const spec of specs) {
        if (spec === undefined) continue;
        core.registry.registerDefinition(spec.definition);
        core.registry.upsertControlObject(spec.objectId, spec.definition.id);
        cleanups.push(core.dispatcher.registerHandler(spec.definition.id, spec.handler));
        for (const extra of spec.extraDefinitions ?? []) {
            core.registry.registerDefinition(extra.definition);
            cleanups.push(core.dispatcher.registerHandler(extra.definition.id, extra.handler));
        }
        if (spec.subscribe !== undefined) {
            subscriptions[spec.subscribePath ?? `/control/${spec.objectId}`] = spec.subscribe;
        }
    }
    return {
        dispose: () => { for (const dispose of cleanups.splice(0)) dispose(); },
        subscriptions,
    };
}
const requireObjectPayload = (raw: unknown, op: string): Record<string, JsonValue> =>
    isRecord(raw) ? raw : invalidObjectRequest(`object.${op} requires an object payload.`);
const requireNonEmptyField = (payload: Record<string, JsonValue>, field: string, op: string): string => {
    const v = payload[field];
    if (typeof v !== "string" || v.trim().length === 0) invalidObjectRequest(`object.${op} requires a non-empty ${field}.`);
    return v;
};

function mapObjectError(error: unknown): never {
    if (error instanceof ObjectError) {
        throw createRemoteError({
            code: error.code === "object.permissionDenied" ? controlErrorCodes.ownerAccessDenied : controlErrorCodes.invalidTarget,
            ...(error.details === undefined ? {} : { details: error.details as Record<string, JsonValue> }),
            message: error.message,
            retryable: false,
        });
    }
    throw error;
}

function resolvePrincipal(
    context: ControlPortContext,
    asSpace: unknown,
    options: Pick<ObjectRouteModuleOptions, "resolveDowngradeSpace">,
): Principal {
    const owner = ownerPrincipalFromControlSubject(context.subject);
    if (owner === undefined) {
        throw createRemoteError({ code: controlErrorCodes.ownerAccessDenied, message: "Object RPC requires Owner authority.", retryable: false });
    }
    if (asSpace === undefined || asSpace === null || asSpace === "" || asSpace === "root") return owner;
    if (typeof asSpace !== "string") invalidObjectRequest('Object "as" selector must be a string.');
    if (!options.resolveDowngradeSpace) invalidObjectRequest("Downgraded space selection is not available.");
    return downgradeOwnerPrincipal(owner, options.resolveDowngradeSpace(asSpace).space);
}

function serializeVisibleObject(entry: VisibleObjectEntry): JsonValue {
    return {
        definition: {
            id: entry.definition.id,
            kind: entry.definition.kind,
            scope: entry.definition.scope,
            ...(entry.definition.summary === undefined ? {} : { summary: entry.definition.summary }),
        },
        ...(entry.disabledMaintenanceFacet === true ? { disabledMaintenanceFacet: true } : {}),
        handle: {
            definitionId: entry.handle.definitionId,
            kind: entry.handle.kind,
            objectId: entry.handle.objectId,
            path: entry.handle.path,
            uuid: entry.handle.uuid,
            ...(entry.handle.ctxId === undefined ? {} : { ctxId: entry.handle.ctxId }),
            ...(entry.handle.instanceId === undefined ? {} : { instanceId: entry.handle.instanceId }),
            ...(entry.handle.instanceName === undefined ? {} : { instanceName: entry.handle.instanceName }),
        },
        methods: entry.methods.map((m) => ({
            allowed: m.allowed,
            ...(m.deniedReason === undefined ? {} : { deniedReason: m.deniedReason }),
            ...(m.descriptor.mutating === true ? { mutating: true } : {}),
            name: m.descriptor.name,
            visibility: m.descriptor.visibility,
        })),
    } as unknown as JsonValue;
}

export function createObjectRouteModule(options: ObjectRouteModuleOptions): ControlPortDefinition {
    return routeModule(
        "object",
        {
            list: (request, context) => {
                options.syncObjectCore?.();
                const payload = request.payload === undefined ? {} : isRecord(request.payload) ? request.payload : invalidObjectRequest("object.list payload must be an object.");
                const principal = resolvePrincipal(context, payload.as, options);
                const prefix = payload.prefix === undefined ? undefined : typeof payload.prefix === "string" ? payload.prefix : invalidObjectRequest("object.list prefix must be a string.");
                try {
                    const visible = options.objectCore.dispatcher.visibleObjects(principal);
                    const filtered = prefix === undefined ? visible : visible.filter((e) => e.handle.path === prefix || e.handle.path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`));
                    return { objects: filtered.map(serializeVisibleObject), revision: options.objectCore.registry.policyEpoch } as unknown as JsonValue;
                } catch (error) { mapObjectError(error); }
            },
            describe: (request, context) => {
                options.syncObjectCore?.();
                const payload = requireObjectPayload(request.payload, "describe");
                const path = requireNonEmptyField(payload, "path", "describe");
                const principal = resolvePrincipal(context, payload.as, options);
                try {
                    const handle = options.objectCore.dispatcher.resolve(principal, path);
                    const match = options.objectCore.dispatcher.visibleObjects(principal).find((e) => e.handle.path === handle.path);
                    if (!match) invalidObjectRequest(`Object "${path}" was not found.`);
                    return serializeVisibleObject(match);
                } catch (error) { mapObjectError(error); }
            },
            invoke: async (request, context) => {
                options.syncObjectCore?.();
                const payload = requireObjectPayload(request.payload, "invoke");
                const path = requireNonEmptyField(payload, "path", "invoke");
                const method = requireNonEmptyField(payload, "method", "invoke");
                const principal = resolvePrincipal(context, payload.as, options);
                const effectiveContext = isOwnerPrincipal(principal)
                    ? context
                    : { ...context, subject: { id: "downgraded", kind: "context" as const } };
                try {
                    const result = await options.objectCore.dispatcher.invoke(principal, path, method, payload.input ?? {}, { portContext: effectiveContext, signal: context.signal });
                    return (result === undefined ? null : result) as JsonValue;
                } catch (error) { mapObjectError(error); }
            },
        },
        {
            subscribe: async (stream, request, context) => {
                options.syncObjectCore?.();
                const payload = requireObjectPayload(request.payload, "subscribe");
                const path = requireNonEmptyField(payload, "path", "subscribe");
                const principal = resolvePrincipal(context, payload.as, options);
                try {
                    options.objectCore.dispatcher.resolve(principal, path);
                } catch (error) { mapObjectError(error); }
                const subscriber = options.subscriptions?.[path];
                if (!subscriber) invalidObjectRequest(`Object "${path}" does not support subscriptions.`);
                const effectiveContext = isOwnerPrincipal(principal)
                    ? context
                    : { ...context, subject: { id: "downgraded", kind: "context" as const } };
                await subscriber(
                    stream,
                    { id: request.id, name: request.name, payload: payload.fromRevision === undefined ? {} : { fromRevision: payload.fromRevision } },
                    effectiveContext,
                );
            },
        },
    );
}
