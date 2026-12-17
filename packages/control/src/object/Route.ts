import {
    controlErrorCodes,
    createRemoteError,
    deriveCapabilityUuid,
    routeModule,
    type ControlPortContext,
    type ControlPortDefinition,
    type ControlPortStreamHandler,
    type JsonValue,
    type MessageStream,
} from "@portable-devshell/shared";
import type { ControlObjectSpec } from "../util/ControlObject.js";
import { isRecord, readRecord } from "../util/Input.js";
import type { ObjectCoreRuntime } from "./Api.js";
import type { ObjectRegistry, ObjectRegistryChangeEvent } from "./Registry.js";
import type { StreamNode, StreamRetention } from "./Storage.js";
import {
    CONTROL_ROOT_UUID,
    ObjectError,
    downgradeOwnerPrincipal,
    isOwnerPrincipal,
    ownerPrincipalFromControlSubject,
    type EffectiveSpace,
    type ObjectHandle,
    type Principal,
    type VisibleObjectEntry,
} from "./Types.js";

export interface ObjectRouteModuleOptions {
    readonly objectCore: ObjectCoreRuntime;
    readonly resolveDowngradeSpace?: (asSpace: string) => { readonly space: Extract<EffectiveSpace, { kind: "context" }> };
    readonly subscriptions?: Readonly<Record<string, ControlPortStreamHandler>>;
    readonly syncObjectCore?: () => void;
}

const EMPTY_INPUT: JsonValue = Object.freeze({});
const DEFAULT_STREAM_RETENTION: StreamRetention = { maxAgeMs: 30 * 86_400_000, maxBytes: 16 * 1024 * 1024, maxEntries: 20_000 };

function invalidObjectRequest(message: string): never {
    throw createRemoteError({ code: controlErrorCodes.invalidTarget, message, retryable: false });
}

export function registerEventStreams(
    core: ObjectCoreRuntime,
): (path: string, parent?: string, key?: string, quota?: StreamRetention) => StreamNode {
    const id = "stream";
    if (!core.registry.getDefinition(id)) {
        core.registry.registerDefinition({
            id,
            kind: "control",
            methods: [{ name: "read", visibility: "owner" }, { name: "export", visibility: "owner" }],
            scope: "control",
        });
        core.dispatcher.registerHandler(id, (handle, _method, input) => {
            const query = readRecord(input, "stream.read");
            const stream = core.registry.getStream(handle.uuid);
            if (!stream) throw new Error(`Stream not found: ${handle.path}`);
            if ((query.fromSeq !== undefined || query.uuid !== undefined) && query.uuid !== handle.uuid) {
                throw new Error("Stream identity changed");
            }
            return stream.read(query) as unknown as JsonValue;
        });
    }
    return (path, parent = CONTROL_ROOT_UUID, key = path, quota = DEFAULT_STREAM_RETENTION) =>
        core.registry.stream(path, id, deriveCapabilityUuid(parent, key), quota);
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
        const object = core.registry.upsertControlObject(spec.objectId, spec.definition.id, "active", spec.nodeKind);
        cleanups.push(core.dispatcher.registerHandler(spec.definition.id, spec.handler));
        for (const extra of spec.extraDefinitions ?? []) {
            core.registry.registerDefinition(extra.definition);
            cleanups.push(core.dispatcher.registerHandler(extra.definition.id, extra.handler));
        }
        if (spec.subscribe !== undefined) {
            subscriptions[spec.subscribePath ?? object.path!] = spec.subscribe;
        }
    }
    return {
        dispose: () => { for (const dispose of cleanups.splice(0)) dispose(); },
        subscriptions,
    };
}

export function attachObjectChangeStream(
    stream: MessageStream,
    registry: ObjectRegistry,
    fromRevision: number,
    match: (change: ObjectRegistryChangeEvent) => boolean,
    formatPayload: (change: ObjectRegistryChangeEvent) => JsonValue,
): void {
    let closed = false;
    let tail: Promise<void> = Promise.resolve();
    const close = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        void stream.close().catch((error: unknown) => console.warn(error));
    };
    const enqueue = (send: () => Promise<void>) => { tail = tail.then(send).catch(close); };
    const sendChange = (change: ObjectRegistryChangeEvent) =>
        closed ? Promise.resolve() : stream.send({ name: "event", payload: formatPayload(change), seq: change.revision });

    const slice = registry.readChangesSince(fromRevision);
    const unsubscribe = registry.onChange((change) => {
        if (change.revision <= slice.latestRevision || !match(change)) return;
        enqueue(() => sendChange(change));
    });
    stream.onClose(close);
    stream.onCancel(close);

    if (slice.kind === "gap") {
        enqueue(() => closed ? Promise.resolve() : stream.send({
            name: "gap",
            payload: { latestSeq: slice.latestRevision, oldestAvailableSeq: slice.oldestAvailableRevision, requestedFromSeq: fromRevision },
        }));
        return;
    }
    for (const change of slice.changes) if (match(change)) enqueue(() => sendChange(change));
}

const requireObjectPayload = (raw: unknown, op: string): Record<string, JsonValue> =>
    isRecord(raw) ? (raw as Record<string, JsonValue>) : invalidObjectRequest(`object.${op} requires an object payload.`);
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
        methods: entry.methods.filter((m) => m.allowed).map(({ descriptor }) => ({ ...descriptor, allowed: true })),
    } as unknown as JsonValue;
}

function watchRoot(stream: MessageStream, { dispatcher, registry }: ObjectCoreRuntime, principal: Principal): void {
    const snapshot = (): string => {
        const access = new Map<string, string>();
        return JSON.stringify(dispatcher.headers(principal, undefined, access).map((node) => [node, access.get(node.uuid) ?? ""]));
    };
    let previous = snapshot();
    let pending = false;
    let closed = false;
    const close = () => { closed = true; unsubscribe(); };
    const unsubscribe = registry.onChange(() => {
        if (pending || closed) return;
        pending = true;
        queueMicrotask(() => {
            pending = false;
            if (closed) return;
            const current = snapshot();
            if (current === previous) return;
            previous = current;
            void stream.send({ name: "event", payload: { revision: registry.revision } }).catch(close);
        });
    });
    stream.onCancel(close);
    stream.onClose(close);
    void stream.send({ name: "seed", payload: { revision: registry.revision } }).catch(close);
}

function watchEvents(
    stream: MessageStream,
    core: ObjectCoreRuntime,
    source: StreamNode,
    principal: Principal,
    handle: ObjectHandle,
    payload: Record<string, JsonValue>,
): void {
    const isAuthorized = () => core.dispatcher.explain(principal, handle, "read").allowed;
    if (!isAuthorized()) invalidObjectRequest("Stream is not readable.");
    if (
        ((payload.uuid !== undefined || payload.fromSeq !== undefined) && payload.uuid !== source.uuid) ||
        (payload.fromSeq !== undefined && (!Number.isSafeInteger(payload.fromSeq) || Number(payload.fromSeq) < 1))
    ) {
        invalidObjectRequest("A stream cursor requires the matching UUID and sequence.");
    }
    let cursor = payload.fromSeq as number | undefined;
    let seeded = false;
    let closed = false;
    let sending = false;
    let pending = true;
    const close = () => {
        if (closed) return;
        closed = true;
        offStream();
        offRegistry();
        void stream.close().catch((error: unknown) => console.warn(error));
    };
    async function drain(): Promise<void> {
        if (sending) return;
        sending = true;
        try {
            while (pending && !closed) {
                pending = false;
                if (!isAuthorized()) { close(); return; }
                const page = source.read({ fromSeq: cursor });
                const isSingleLiveEvent = seeded && page.events.length === 1 && page.events[0]!.seq === page.headSeq;
                cursor = page.gap ? page.oldestSeq : (page.events.at(-1)?.seq ?? page.headSeq) + 1;
                seeded = !page.gap;
                pending = cursor <= page.headSeq;
                await stream.send({
                    name: page.gap ? "gap" : isSingleLiveEvent ? "event" : "seed",
                    payload: (isSingleLiveEvent ? page.events[0] : page) as unknown as JsonValue,
                });
            }
        } finally {
            sending = false;
        }
    }
    const offStream = source.subscribe(() => { pending = true; void drain().catch(close); });
    const offRegistry = core.registry.onChange(() => { if (!isAuthorized()) close(); });
    stream.onCancel(close);
    stream.onClose(close);
    void drain().catch(close);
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
                    const { dispatcher, registry } = options.objectCore;
                    const objects = dispatcher.headers(principal, prefix);
                    const versions = isOwnerPrincipal(principal)
                        ? { definitionRevision: registry.definitionRevision, policyEpoch: registry.policyEpoch, revision: registry.revision }
                        : {};
                    return { objects, ...versions } as unknown as JsonValue;
                } catch (error) { mapObjectError(error); }
            },
            describe: (request, context) => {
                options.syncObjectCore?.();
                const payload = requireObjectPayload(request.payload, "describe");
                const path = requireNonEmptyField(payload, "path", "describe");
                const principal = resolvePrincipal(context, payload.as, options);
                try {
                    const match = options.objectCore.dispatcher.describeObject(principal, path);
                    if (!match?.methods.some((m) => m.allowed)) invalidObjectRequest(`Object "${path}" was not found.`);
                    return serializeVisibleObject(match);
                } catch (error) { mapObjectError(error); }
            },
            invoke: async (request, context) => {
                options.syncObjectCore?.();
                const payload = requireObjectPayload(request.payload, "invoke");
                const path = requireNonEmptyField(payload, "path", "invoke");
                const method = requireNonEmptyField(payload, "method", "invoke");
                const principal = resolvePrincipal(context, payload.as, options);
                const workspace = payload.workspace === undefined ? undefined : requireNonEmptyField(payload, "workspace", "invoke");
                if (workspace && !isOwnerPrincipal(principal)) invalidObjectRequest("A downgraded space cannot override its bound workspace.");
                const effectiveContext = isOwnerPrincipal(principal)
                    ? context
                    : { ...context, subject: { id: "downgraded", kind: "context" as const } };
                try {
                    const result = await options.objectCore.dispatcher.invoke(
                        principal, path, method, payload.input ?? EMPTY_INPUT,
                        { portContext: effectiveContext, signal: context.signal, workspace },
                    );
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
                    if (path === "/") { watchRoot(stream, options.objectCore, principal); return; }
                    const handle = options.objectCore.dispatcher.resolve(principal, path);
                    const source = options.objectCore.registry.getStream(handle.uuid);
                    if (source) { watchEvents(stream, options.objectCore, source, principal, handle, payload); return; }
                    if (!isOwnerPrincipal(principal)) invalidObjectRequest("Management subscriptions require owner authority.");
                } catch (error) { mapObjectError(error); }
                const subscriber = options.subscriptions?.[path];
                if (!subscriber) invalidObjectRequest(`Object "${path}" does not support subscriptions.`);
                await subscriber(
                    stream,
                    {
                        id: request.id,
                        name: request.name,
                        payload: {
                            ...(payload.fromRevision === undefined ? {} : { fromRevision: payload.fromRevision }),
                            ...(payload.fromSeq === undefined ? {} : { fromSeq: payload.fromSeq }),
                        },
                    },
                    context,
                );
            },
        },
    );
}
