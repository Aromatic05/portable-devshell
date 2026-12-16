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

function isRecord(value: unknown): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidObjectRequest(message: string): never {
    throw createRemoteError({ code: controlErrorCodes.invalidTarget, message, retryable: false });
}

function mapObjectError(error: unknown): never {
    if (error instanceof ObjectError) {
        const code = error.code === "object.permissionDenied"
            ? controlErrorCodes.ownerAccessDenied
            : controlErrorCodes.invalidTarget;
        throw createRemoteError({
            code,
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
        throw createRemoteError({
            code: controlErrorCodes.ownerAccessDenied,
            message: "Object RPC requires Owner authority.",
            retryable: false,
        });
    }
    if (asSpace === undefined || asSpace === null || asSpace === "" || asSpace === "root") return owner;
    if (typeof asSpace !== "string") invalidObjectRequest('Object "as" selector must be a string.');
    if (options.resolveDowngradeSpace === undefined) {
        invalidObjectRequest("Downgraded space selection is not available.");
    }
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
        methods: entry.methods.map((method) => ({
            allowed: method.allowed,
            ...(method.deniedReason === undefined ? {} : { deniedReason: method.deniedReason }),
            ...(method.descriptor.mutating === true ? { mutating: true } : {}),
            name: method.descriptor.name,
            visibility: method.descriptor.visibility,
        })),
    } as unknown as JsonValue;
}

export function resolveControlConfigSchema(
    input: JsonValue | undefined,
    registry?: ConfigDomainSchemaProvider,
): JsonValue {
    let domain: string | undefined;
    if (input !== undefined && input !== null) {
        if (!isRecord(input)) invalidObjectRequest("config.schema input must be an object.");
        if (input.domain !== undefined && input.domain !== null) {
            if (typeof input.domain !== "string" || input.domain.trim().length === 0) {
                invalidObjectRequest("config.schema domain must be a non-empty string.");
            }
            domain = input.domain.trim();
        }
    }
    if (domain === undefined) {
        const domains: Record<string, unknown> = {};
        for (const def of registry?.list() ?? []) {
            domains[def.id] = { exports: def.exports, owner: def.owner, schema: def.schema };
        }
        return {
            core: CONTROL_CONFIG_CORE_JSON_SCHEMA,
            domains,
        } as unknown as JsonValue;
    }
    if (domain === "core") {
        return { core: CONTROL_CONFIG_CORE_JSON_SCHEMA } as unknown as JsonValue;
    }
    if (CORE_SCHEMA_SECTIONS.has(domain as ControlConfigJsonSchemaSection)) {
        return {
            domain,
            schema: getControlConfigCoreJsonSchema(domain as ControlConfigJsonSchemaSection),
        } as unknown as JsonValue;
    }
    const found = registry?.get(domain);
    if (found === undefined) {
        invalidObjectRequest(`Unknown config domain "${domain}".`);
    }
    return {
        domain: found.id,
        exports: found.exports,
        owner: found.owner,
        schema: found.schema,
    } as unknown as JsonValue;
}

function resolveFallbackPortContext(signal: AbortSignal, owner: boolean): ControlPortContext {
    return {
        afterReply: () => {},
        connectionId: "object-internal",
        host: "@control",
        peer: "cli",
        requestId: "object-internal",
        signal,
        sourceHost: "@control",
        subject: owner ? { id: "local-owner", kind: "local-owner" } : { id: "context", kind: "context" },
    };
}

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
    ): void => {
        if (port === undefined && extra === undefined) return;
        const opMap = new Map<string, ControlPortHandler>(
            (port?.operations ?? []).map((operation) => [operation.name, operation.handle]),
        );
        const handler: ObjectMethodHandler = async (handle, method, input, context) => {
            const portContext: ControlPortContext =
                activePortContexts.get(context.signal) ??
                resolveFallbackPortContext(context.signal, isOwnerPrincipal(context.principal));
            const extraFn = extra?.[method];
            if (extraFn !== undefined) return await extraFn(input, portContext);
            const rpc = opMap.get(method);
            if (rpc === undefined) {
                invalidObjectRequest(`Method "${method}" is not available on "${handle.path}".`);
            }
            return await rpc({ id: portContext.requestId, name: method, payload: input }, portContext);
        };
        cleanups.push(core.dispatcher.registerHandler(definitionId, handler));
    };

    registerPort("control.config", bindings.ports.config, {
        schema: (input) => resolveControlConfigSchema(input, bindings.configSchemaRegistry),
    });
    registerPort("control.instances", bindings.ports.instance);
    registerPort("control.contexts", bindings.ports.context);
    registerPort("control.server", bindings.ports.server);
    registerPort("control.auth", bindings.ports.auth);
    registerPort("control.overview", bindings.ports.overview);
    registerPort("control.extensions", bindings.ports.extension);
    registerPort("control.debug", bindings.ports.debug);
    registerPort("control.secret", bindings.ports.secret);

    if (bindings.ports.context !== undefined) {
        const contextPort = bindings.ports.context;
        const contextOpMap = new Map<string, ControlPortHandler>(
            contextPort.operations.map((operation) => [operation.name, operation.handle]),
        );
        const ctxHandler: ObjectMethodHandler = async (handle, method, input, context) => {
            const portContext: ControlPortContext =
                activePortContexts.get(context.signal) ??
                resolveFallbackPortContext(context.signal, isOwnerPrincipal(context.principal));
            const ctxId = handle.ctxId ?? handle.objectId;
            if (method === "disable" || method === "renew") {
                const rpc = contextOpMap.get(method);
                if (rpc === undefined) invalidObjectRequest(`Method "${method}" is not available on "${handle.path}".`);
                return await rpc({ id: portContext.requestId, name: method, payload: { ctxId } }, portContext);
            }
            const rpc = contextOpMap.get(method);
            if (rpc === undefined) invalidObjectRequest(`Method "${method}" is not available on "${handle.path}".`);
            const merged = isRecord(input) ? { ...input, ctxId } : { ctxId };
            return await rpc({ id: portContext.requestId, name: method, payload: merged }, portContext);
        };
        cleanups.push(core.dispatcher.registerHandler("context", ctxHandler));
    }

    return () => {
        for (const dispose of cleanups.splice(0)) dispose();
    };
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
                    const filtered = prefix === undefined ? visible : visible.filter((entry) => entry.handle.path === prefix || entry.handle.path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`));
                    return {
                        objects: filtered.map(serializeVisibleObject),
                        revision: options.objectCore.registry.policyEpoch,
                    } as unknown as JsonValue;
                } catch (error) {
                    mapObjectError(error);
                }
            },
            describe: (request, context) => {
                options.syncObjectCore?.();
                const payload = isRecord(request.payload) ? request.payload : invalidObjectRequest("object.describe requires an object payload.");
                if (typeof payload.path !== "string" || payload.path.trim().length === 0) {
                    invalidObjectRequest("object.describe requires a non-empty path.");
                }
                const principal = resolvePrincipal(context, payload.as, options);
                try {
                    const handle = options.objectCore.dispatcher.resolve(principal, payload.path);
                    const match = options.objectCore.dispatcher.visibleObjects(principal).find((entry) => entry.handle.path === handle.path);
                    if (match === undefined) invalidObjectRequest(`Object "${payload.path}" was not found.`);
                    return serializeVisibleObject(match);
                } catch (error) {
                    mapObjectError(error);
                }
            },
            invoke: async (request, context) => {
                options.syncObjectCore?.();
                const payload = isRecord(request.payload) ? request.payload : invalidObjectRequest("object.invoke requires an object payload.");
                if (typeof payload.path !== "string" || payload.path.trim().length === 0) {
                    invalidObjectRequest("object.invoke requires a non-empty path.");
                }
                if (typeof payload.method !== "string" || payload.method.trim().length === 0) {
                    invalidObjectRequest("object.invoke requires a non-empty method.");
                }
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
                    const result = await options.objectCore.dispatcher.invoke(
                        principal,
                        payload.path,
                        payload.method,
                        payload.input ?? {},
                        { signal: controller.signal },
                    );
                    return (result === undefined ? null : result) as JsonValue;
                } catch (error) {
                    mapObjectError(error);
                } finally {
                    activePortContexts.delete(controller.signal);
                    context.signal.removeEventListener("abort", onAbort);
                }
            },
        },
        {
            subscribe: async (stream, request, context) => {
                const payload = isRecord(request.payload) ? request.payload : invalidObjectRequest("object.subscribe requires an object payload.");
                if (typeof payload.path !== "string" || payload.path.trim().length === 0) {
                    invalidObjectRequest("object.subscribe requires a non-empty path.");
                }
                resolvePrincipal(context, payload.as, options);
                const subscriber = options.subscriptions?.[payload.path];
                if (subscriber === undefined) {
                    invalidObjectRequest(`Object "${payload.path}" does not support subscriptions.`);
                }
                await subscriber(
                    stream,
                    {
                        id: request.id,
                        name: request.name,
                        payload: payload.fromRevision === undefined ? {} : { fromRevision: payload.fromRevision },
                    },
                    context,
                );
            },
        },
    );
}
