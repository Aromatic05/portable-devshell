import {
    CONTROL_CONFIG_CORE_JSON_SCHEMA,
    controlErrorCodes,
    createRemoteError,
    getControlConfigCoreJsonSchema,
    routeModule,
    type ControlConfigJsonSchemaSection,
    type ControlPortContext,
    type ControlPortDefinition,
    type ControlPortHandler,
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
    type ObjectMethodHandler,
    type Principal,
    type VisibleObjectEntry,
} from "./Types.js";

const CORE_SCHEMA_SECTIONS = new Set<ControlConfigJsonSchemaSection>(["control", "mcp", "network", "web", "instance"]);

export interface ConfigDomainSchemaProvider {
    get(id: string): { readonly exports?: Readonly<Record<string, unknown>>; readonly id: string; readonly owner: unknown; readonly schema?: unknown } | undefined;
    list(): readonly { readonly exports?: Readonly<Record<string, unknown>>; readonly id: string; readonly owner: unknown; readonly schema?: unknown }[];
}

export interface ObjectRouteModuleOptions {
    readonly configSchemaRegistry?: ConfigDomainSchemaProvider;
    readonly objectCore: ObjectCoreRuntime;
    readonly resolveDowngradeSpace?: (asSpace: string) => { readonly space: Extract<EffectiveSpace, { kind: "context" }> };
    readonly subscriptions?: Readonly<Record<string, ControlPortStreamHandler>>;
    readonly syncObjectCore?: () => void;
}

const activePortContexts = new WeakMap<AbortSignal, ControlPortContext>();
const isRecord = (v: unknown): v is Record<string, JsonValue> => typeof v === "object" && v !== null && !Array.isArray(v);
function invalidObjectRequest(message: string): never {
    throw createRemoteError({ code: controlErrorCodes.invalidTarget, message, retryable: false });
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

export function resolveControlConfigSchema(input: JsonValue | undefined, registry?: ConfigDomainSchemaProvider): JsonValue {
    let domain: string | undefined;
    if (input !== undefined && input !== null) {
        if (!isRecord(input)) invalidObjectRequest("config.schema input must be an object.");
        if (input.domain !== undefined && input.domain !== null) {
            if (typeof input.domain !== "string" || !input.domain.trim()) invalidObjectRequest("config.schema domain must be a non-empty string.");
            domain = input.domain.trim();
        }
    }
    if (domain === undefined) {
        const domains: Record<string, unknown> = {};
        for (const def of registry?.list() ?? []) domains[def.id] = { exports: def.exports, owner: def.owner, schema: def.schema };
        return { core: CONTROL_CONFIG_CORE_JSON_SCHEMA, domains } as unknown as JsonValue;
    }
    if (domain === "core") return { core: CONTROL_CONFIG_CORE_JSON_SCHEMA } as unknown as JsonValue;
    if (CORE_SCHEMA_SECTIONS.has(domain as ControlConfigJsonSchemaSection)) {
        return { domain, schema: getControlConfigCoreJsonSchema(domain as ControlConfigJsonSchemaSection) } as unknown as JsonValue;
    }
    const found = registry?.get(domain);
    if (!found) invalidObjectRequest(`Unknown config domain "${domain}".`);
    return { domain: found.id, exports: found.exports, owner: found.owner, schema: found.schema } as unknown as JsonValue;
}

const fallbackPortContext = (signal: AbortSignal, owner: boolean): ControlPortContext => ({
    afterReply: () => {},
    connectionId: "object-internal",
    host: "@control",
    peer: "cli",
    requestId: "object-internal",
    signal,
    sourceHost: "@control",
    subject: owner ? { id: "local-owner", kind: "local-owner" } : { id: "context", kind: "context" },
});

export function bindControlPortHandlersToObjectCore(
    core: ObjectCoreRuntime,
    bindings: {
        readonly configSchemaRegistry?: ConfigDomainSchemaProvider;
        readonly ports: Readonly<Record<string, ControlPortDefinition | undefined>>;
    },
): () => void {
    const cleanups: Array<() => void> = [];
    const registerPort = (
        definitionId: string,
        port: ControlPortDefinition | undefined,
        extra?: Readonly<Record<string, (input: JsonValue, context: ControlPortContext) => Promise<JsonValue | undefined> | JsonValue | undefined>>,
        mapInput?: (handle: Parameters<ObjectMethodHandler>[0], method: string, input: JsonValue) => JsonValue,
    ): void => {
        if (!port && !extra) return;
        const opMap = new Map<string, ControlPortHandler>((port?.operations ?? []).map((op) => [op.name, op.handle]));
        cleanups.push(core.dispatcher.registerHandler(definitionId, async (handle, method, input, context) => {
            const portContext = activePortContexts.get(context.signal) ?? fallbackPortContext(context.signal, isOwnerPrincipal(context.principal));
            const extraFn = extra?.[method];
            if (extraFn) return await extraFn(input, portContext);
            const rpc = opMap.get(method);
            if (!rpc) invalidObjectRequest(`Method "${method}" is not available on "${handle.path}".`);
            const payload = mapInput ? mapInput(handle, method, input) : input;
            return await rpc({ id: portContext.requestId, name: method, payload }, portContext);
        }));
    };

    registerPort("control.config", bindings.ports.config, {
        schema: (input) => resolveControlConfigSchema(input, bindings.configSchemaRegistry),
    });
    for (const [defId, portKey] of [
        ["control.instances", "instance"],
        ["control.contexts", "context"],
        ["control.server", "server"],
        ["control.auth", "auth"],
        ["control.overview", "overview"],
        ["control.extensions", "extension"],
        ["control.debug", "debug"],
        ["control.secret", "secret"],
    ] as const) {
        registerPort(defId, bindings.ports[portKey]);
    }
    if (bindings.ports.context) {
        registerPort("context", bindings.ports.context, undefined, (handle, method, input) => {
            const ctxId = handle.ctxId ?? handle.objectId;
            return method === "disable" || method === "renew" || !isRecord(input) ? { ctxId } : { ...input, ctxId };
        });
    }

    return () => { for (const dispose of cleanups.splice(0)) dispose(); };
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
                const controller = new AbortController();
                const onAbort = () => controller.abort(context.signal.reason);
                if (context.signal.aborted) controller.abort(context.signal.reason);
                else context.signal.addEventListener("abort", onAbort, { once: true });
                activePortContexts.set(controller.signal, {
                    ...context,
                    signal: controller.signal,
                    ...(isOwnerPrincipal(principal) ? {} : { subject: { id: "downgraded", kind: "context" } }),
                });
                try {
                    const result = await options.objectCore.dispatcher.invoke(principal, path, method, payload.input ?? {}, { signal: controller.signal });
                    return (result === undefined ? null : result) as JsonValue;
                } catch (error) { mapObjectError(error); } finally {
                    activePortContexts.delete(controller.signal);
                    context.signal.removeEventListener("abort", onAbort);
                }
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
