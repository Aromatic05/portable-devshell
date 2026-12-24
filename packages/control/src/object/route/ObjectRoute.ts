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
    Input,
    type ControlObjectSpec,
} from "@portable-devshell/shared";
import type { ObjectCoreRuntime } from "../Api.js";
import type { ObjectRegistry, ObjectRegistryChangeEvent } from "../core/Registry.js";
import {
    isStreamPageSize,
    type StreamEvent,
    type StreamNode,
    type StreamReadResult,
    type StreamRetention,
} from "../core/Storage.js";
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
} from "../Types.js";

interface ObjectRouteModuleOptions {
    readonly objectCore: ObjectCoreRuntime;
    readonly resolveDowngradeSpace?: (asSpace: string) => {
        readonly space: Extract<EffectiveSpace, { kind: "context" }>;
    };
    readonly subscriptions?: Readonly<Record<string, ControlPortStreamHandler>>;
}

const EMPTY_INPUT: JsonValue = Object.freeze({});
const DEFAULT_STREAM_RETENTION: StreamRetention = {
    maxAgeMs: 30 * 86_400_000,
    maxBytes: 16 * 1024 * 1024,
    maxEntries: 20_000,
};

function invalidObjectRequest(message: string): never {
    throw createRemoteError({ code: controlErrorCodes.invalidTarget, message, retryable: false });
}

function streamFilters({ level, limit, type }: Record<string, JsonValue>) {
    if (limit !== undefined && !isStreamPageSize(limit))
        invalidObjectRequest("Invalid stream page size");
    if (level !== undefined && typeof level !== "string")
        invalidObjectRequest("Invalid stream level");
    if (type !== undefined && typeof type !== "string") invalidObjectRequest("Invalid stream type");
    return { level, limit, type };
}

export function registerEventStreams(
    core: ObjectCoreRuntime,
): (path: string, parent?: string, key?: string, quota?: StreamRetention) => StreamNode {
    const id = "stream";
    if (!core.registry.getDefinition(id)) {
        core.registry.registerDefinition({
            id,
            kind: "control",
            methods: [{ name: "read", visibility: "owner" }],
            scope: "control",
        });
        core.dispatcher.registerHandler(id, (handle, _method, input) => {
            const query = Input.record(input, "stream.read");
            const stream = core.registry.getStream(handle.uuid);
            if (!stream) throw new Error(`Stream not found: ${handle.path}`);
            if (
                (query.fromSeq !== undefined ||
                    query.beforeSeq !== undefined ||
                    query.uuid !== undefined) &&
                query.uuid !== handle.uuid
            ) {
                throw new Error("Stream identity changed");
            }
            return stream.read({ ...query, ...streamFilters(query) }) as unknown as JsonValue;
        });
    }
    return (path, parent = CONTROL_ROOT_UUID, key = path, quota = DEFAULT_STREAM_RETENTION) =>
        core.registry.stream(path, id, deriveCapabilityUuid(parent, key), quota);
}

export function registerControlObjects(
    core: ObjectCoreRuntime,
    specs: readonly (ControlObjectSpec | undefined)[],
): {
    readonly dispose: () => void;
    readonly subscriptions: Readonly<Record<string, ControlPortStreamHandler>>;
} {
    const cleanups: Array<() => void> = [];
    const subscriptions: Record<string, ControlPortStreamHandler> = {};
    for (const spec of specs) {
        if (spec === undefined) continue;
        core.registry.registerDefinition(spec.definition);
        const object = core.registry.upsertControlObject(
            spec.objectId,
            spec.definition.id,
            "active",
            spec.nodeKind,
        );
        cleanups.push(core.dispatcher.registerHandler(spec.definition.id, spec.handler));
        for (const extra of spec.extraDefinitions ?? []) {
            core.registry.registerDefinition(extra.definition);
            cleanups.push(core.dispatcher.registerHandler(extra.definition.id, extra.handler));
            if (extra.streamHandler !== undefined) {
                cleanups.push(
                    core.dispatcher.registerStreamHandler(extra.definition.id, extra.streamHandler),
                );
            }
        }
        if (spec.subscribe !== undefined) {
            subscriptions[spec.subscribePath ?? object.path!] = spec.subscribe;
        }
    }
    return {
        dispose: () => {
            for (const dispose of cleanups.splice(0)) dispose();
        },
        subscriptions,
    };
}

export function attachObjectChangeStream(
    stream: MessageStream,
    registry: ObjectRegistry,
    fromRevision: number,
    match: (change: ObjectRegistryChangeEvent) => boolean,
    formatPayload: (change: ObjectRegistryChangeEvent) => JsonValue,
    signal?: AbortSignal,
): Promise<void> {
    if (signal?.aborted) {
        void stream.close().catch((error: unknown) => console.warn(error));
        return Promise.resolve();
    }
    let closed = false;
    let tail: Promise<void> = Promise.resolve();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
    });
    const close = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        if (typeof offClose === "function") offClose();
        if (typeof offCancel === "function") offCancel();
        signal?.removeEventListener("abort", close);
        void stream.close().catch((error: unknown) => console.warn(error));
        resolveDone();
    };
    const enqueue = (send: () => Promise<void>) => {
        tail = tail.then(send).catch(close);
    };
    const sendChange = (change: ObjectRegistryChangeEvent) =>
        closed
            ? Promise.resolve()
            : stream.send({ name: "event", payload: formatPayload(change), seq: change.revision });

    const slice = registry.readChangesSince(fromRevision);
    const unsubscribe = registry.onChange((change) => {
        if (change.revision <= slice.latestRevision || !match(change)) return;
        enqueue(() => sendChange(change));
    });
    const offClose = stream.onClose(close);
    const offCancel = stream.onCancel(close);
    signal?.addEventListener("abort", close, { once: true });

    if (slice.kind === "gap") {
        enqueue(() =>
            closed
                ? Promise.resolve()
                : stream.send({
                      name: "gap",
                      payload: {
                          latestSeq: slice.latestRevision,
                          oldestAvailableSeq: slice.oldestAvailableRevision,
                          requestedFromSeq: fromRevision,
                      },
                  }),
        );
        return done;
    }
    for (const change of slice.changes) if (match(change)) enqueue(() => sendChange(change));
    return done;
}

const requireObjectPayload = (raw: unknown, op: string): Record<string, JsonValue> =>
    Input.isRecord(raw)
        ? (raw as Record<string, JsonValue>)
        : invalidObjectRequest(`object.${op} requires an object payload.`);
const requireNonEmptyField = (
    payload: Record<string, JsonValue>,
    field: string,
    op: string,
): string => {
    const v = payload[field];
    if (typeof v !== "string" || v.trim().length === 0)
        invalidObjectRequest(`object.${op} requires a non-empty ${field}.`);
    return v;
};

function mapObjectError(error: unknown): never {
    if (error instanceof ObjectError) {
        throw createRemoteError({
            code:
                error.code === "object.permissionDenied"
                    ? controlErrorCodes.ownerAccessDenied
                    : controlErrorCodes.invalidTarget,
            ...(error.details === undefined
                ? {}
                : { details: error.details as Record<string, JsonValue> }),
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
    if (asSpace === undefined || asSpace === null || asSpace === "" || asSpace === "root")
        return owner;
    if (typeof asSpace !== "string") invalidObjectRequest('Object "as" selector must be a string.');
    if (!options.resolveDowngradeSpace)
        invalidObjectRequest("Downgraded space selection is not available.");
    return downgradeOwnerPrincipal(owner, options.resolveDowngradeSpace(asSpace).space);
}

function serializeVisibleObject(entry: VisibleObjectEntry): JsonValue {
    return Input.compact({
        definition: Input.compact({
            extensionId: entry.definition.extensionId,
            id: entry.definition.id,
            kind: entry.definition.kind,
            scope: entry.definition.scope,
            summary: entry.definition.summary,
        }),
        disabledMaintenanceFacet: entry.disabledMaintenanceFacet === true ? true : undefined,
        handle: Input.compact({
            ctxId: entry.handle.ctxId,
            definitionId: entry.handle.definitionId,
            instanceId: entry.handle.instanceId,
            instanceName: entry.handle.instanceName,
            kind: entry.handle.kind,
            objectId: entry.handle.objectId,
            path: entry.handle.path,
            uuid: entry.handle.uuid,
        }),
        methods: entry.methods.map((descriptor) => ({ ...descriptor, allowed: true })),
    }) as unknown as JsonValue;
}

function watchRoot(
    stream: MessageStream,
    { dispatcher, registry }: ObjectCoreRuntime,
    principal: Principal,
    signal?: AbortSignal,
): Promise<void> {
    if (signal?.aborted) {
        void stream.close().catch((error: unknown) => console.warn(error));
        return Promise.resolve();
    }
    const snapshot = (): string => {
        const access = new Map<string, string>();
        return JSON.stringify(
            dispatcher
                .headers(principal, undefined, access)
                .map((node) => [node, access.get(node.uuid) ?? ""]),
        );
    };
    let previous = snapshot();
    let pending = false;
    let closed = false;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
    });
    const close = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        if (typeof offCancel === "function") offCancel();
        if (typeof offClose === "function") offClose();
        signal?.removeEventListener("abort", close);
        void stream.close().catch((error: unknown) => console.warn(error));
        resolveDone();
    };
    const unsubscribe = registry.onChange(() => {
        if (pending || closed) return;
        pending = true;
        queueMicrotask(() => {
            pending = false;
            if (closed) return;
            const current = snapshot();
            if (current === previous) return;
            previous = current;
            void stream
                .send({ name: "event", payload: { revision: registry.revision } })
                .catch(close);
        });
    });
    const offCancel = stream.onCancel(close);
    const offClose = stream.onClose(close);
    signal?.addEventListener("abort", close, { once: true });
    void stream.send({ name: "seed", payload: { revision: registry.revision } }).catch(close);
    return done;
}

interface AttachStreamNodeOptions {
    readonly authorize?: () => boolean;
    readonly filter?: (entry: StreamEvent) => boolean;
    readonly formatEvent?: (entry: StreamEvent) => {
        readonly payload: JsonValue;
        readonly seq?: number;
    };
    readonly formatGap?: (
        page: StreamReadResult,
        requestedFromSeq: number,
    ) => { readonly payload: JsonValue; readonly seq?: number };
    readonly formatSeed?: (page: StreamReadResult) => JsonValue;
    readonly fromSeq?: number;
    readonly level?: string;
    readonly limit?: number;
    readonly onExternalChange?: (closeIfDenied: () => void) => () => void;
    readonly perEventAfterSeed?: boolean;
    readonly signal?: AbortSignal;
    readonly type?: string;
}

export async function attachStreamNode(
    stream: MessageStream,
    source: StreamNode,
    options: AttachStreamNodeOptions = {},
): Promise<void> {
    let cursor = options.fromSeq;
    let seeded = false;
    let closed = false;
    let sending = false;
    let pending = true;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
    });
    const cleanups: (() => void)[] = [];
    const close = () => {
        if (closed) return;
        closed = true;
        for (const fn of cleanups.splice(0)) fn();
        options.signal?.removeEventListener("abort", close);
        void stream.close().catch((error: unknown) => console.warn(error));
        resolveDone();
    };
    async function drain(): Promise<void> {
        if (sending) return;
        sending = true;
        try {
            const sendEvent = async (entry: StreamEvent, includeSeq: boolean) => {
                const ev = options.formatEvent
                    ? options.formatEvent(entry)
                    : {
                          payload: entry as unknown as JsonValue,
                          ...(includeSeq ? { seq: entry.seq } : {}),
                      };
                await stream.send({
                    name: "event",
                    payload: ev.payload,
                    ...(ev.seq === undefined ? {} : { seq: ev.seq }),
                });
            };
            while (pending && !closed) {
                pending = false;
                if (options.authorize && !options.authorize()) {
                    close();
                    return;
                }
                const requested = cursor;
                const page = source.read({
                    fromSeq: cursor,
                    ...(options.level === undefined ? {} : { level: options.level }),
                    ...(options.limit === undefined ? {} : { limit: options.limit }),
                    ...(options.type === undefined ? {} : { type: options.type }),
                });
                if (page.gap) {
                    cursor = page.oldestSeq;
                    seeded = options.perEventAfterSeed === true;
                    pending = cursor <= page.headSeq;
                    const gapMsg = options.formatGap
                        ? options.formatGap(page, requested ?? page.oldestSeq)
                        : { payload: page as unknown as JsonValue };
                    await stream.send({
                        name: "gap",
                        payload: gapMsg.payload,
                        ...(gapMsg.seq === undefined ? {} : { seq: gapMsg.seq }),
                    });
                    continue;
                }
                const filteredEvents = options.filter
                    ? page.events.filter(options.filter)
                    : page.events;
                const filteredPage = options.filter ? { ...page, events: filteredEvents } : page;
                if (seeded && options.perEventAfterSeed) {
                    for (const entry of filteredEvents) {
                        if (closed) return;
                        await sendEvent(entry, true);
                    }
                    const nextCursor = page.events.at(-1)?.seq ?? page.headSeq;
                    if (nextCursor >= (cursor ?? 1)) cursor = nextCursor + 1;
                    pending ||= (cursor ?? 1) <= source.headSeq;
                    continue;
                }
                const isSingleLiveEvent =
                    seeded &&
                    filteredEvents.length === 1 &&
                    filteredEvents[0]!.seq === page.headSeq;
                const hadSeed = seeded;
                cursor =
                    (!hadSeed && requested === undefined
                        ? page.headSeq
                        : (page.events.at(-1)?.seq ?? page.headSeq)) + 1;
                seeded = true;
                pending = cursor <= page.headSeq;
                if (hadSeed && filteredEvents.length === 0) continue;
                if (isSingleLiveEvent) {
                    await sendEvent(filteredEvents[0]!, false);
                } else {
                    await stream.send({
                        name: "seed",
                        payload: options.formatSeed
                            ? options.formatSeed(filteredPage)
                            : (filteredPage as unknown as JsonValue),
                    });
                }
            }
        } finally {
            sending = false;
        }
    }
    if (options.signal?.aborted) {
        close();
        return;
    }
    for (const off of [
        stream.onCancel(close),
        stream.onClose(close),
        source.subscribe(() => {
            pending = true;
            void drain().catch(close);
        }),
    ]) {
        if (typeof off === "function") cleanups.push(off);
    }
    const offExternal = options.onExternalChange?.(() => {
        if (options.authorize && !options.authorize()) close();
    });
    if (offExternal) cleanups.push(offExternal);
    options.signal?.addEventListener("abort", close, { once: true });
    try {
        await drain();
    } catch {
        close();
        return;
    }
    if (!closed) await done;
}

function watchEvents(
    stream: MessageStream,
    core: ObjectCoreRuntime,
    source: StreamNode,
    principal: Principal,
    handle: ObjectHandle,
    payload: Record<string, JsonValue>,
    signal?: AbortSignal,
): Promise<void> {
    const authorize = () => {
        const decision = core.dispatcher.explain(principal, handle.path, "read");
        return decision.allowed && decision.targetUuid === handle.uuid;
    };
    if (!authorize()) invalidObjectRequest("Stream is not readable.");
    if (
        ((payload.uuid !== undefined || payload.fromSeq !== undefined) &&
            payload.uuid !== source.uuid) ||
        (payload.fromSeq !== undefined &&
            (!Number.isSafeInteger(payload.fromSeq) || Number(payload.fromSeq) < 1))
    ) {
        invalidObjectRequest("A stream cursor requires the matching UUID and sequence.");
    }
    return attachStreamNode(stream, source, {
        authorize,
        fromSeq: payload.fromSeq as number | undefined,
        ...streamFilters(payload),
        onExternalChange: (check) => core.registry.onChange(check),
        signal,
    });
}

export function createObjectRouteModule(options: ObjectRouteModuleOptions): ControlPortDefinition {
    return routeModule(
        "object",
        {
            list: (request, context) => {
                const payload =
                    request.payload === undefined
                        ? {}
                        : Input.isRecord(request.payload)
                          ? request.payload
                          : invalidObjectRequest("object.list payload must be an object.");
                const principal = resolvePrincipal(context, payload.as, options);
                const prefix =
                    payload.prefix === undefined
                        ? undefined
                        : typeof payload.prefix === "string"
                          ? payload.prefix
                          : invalidObjectRequest("object.list prefix must be a string.");
                try {
                    const { dispatcher, registry } = options.objectCore;
                    const objects = dispatcher.headers(principal, prefix);
                    const versions = isOwnerPrincipal(principal)
                        ? {
                              definitionRevision: registry.definitionRevision,
                              policyEpoch: registry.policyEpoch,
                              revision: registry.revision,
                          }
                        : {};
                    return { objects, ...versions } as unknown as JsonValue;
                } catch (error) {
                    mapObjectError(error);
                }
            },
            describe: (request, context) => {
                const payload = requireObjectPayload(request.payload, "describe");
                const path = requireNonEmptyField(payload, "path", "describe");
                const principal = resolvePrincipal(context, payload.as, options);
                try {
                    const match = options.objectCore.dispatcher.describeObject(principal, path);
                    if (!match?.methods.length)
                        invalidObjectRequest(`Object "${path}" was not found.`);
                    return serializeVisibleObject(match);
                } catch (error) {
                    mapObjectError(error);
                }
            },
            invoke: async (request, context) => {
                const payload = requireObjectPayload(request.payload, "invoke");
                const path = requireNonEmptyField(payload, "path", "invoke");
                const method = requireNonEmptyField(payload, "method", "invoke");
                const principal = resolvePrincipal(context, payload.as, options);
                const workspace =
                    payload.workspace === undefined
                        ? undefined
                        : requireNonEmptyField(payload, "workspace", "invoke");
                if (workspace && !isOwnerPrincipal(principal))
                    invalidObjectRequest("A downgraded space cannot override its bound workspace.");
                const effectiveContext = isOwnerPrincipal(principal)
                    ? context
                    : { ...context, subject: { id: "downgraded", kind: "context" as const } };
                try {
                    const result = await options.objectCore.dispatcher.invoke(
                        principal,
                        path,
                        method,
                        payload.input ?? EMPTY_INPUT,
                        { portContext: effectiveContext, signal: context.signal, workspace },
                    );
                    return (result === undefined ? null : result) as JsonValue;
                } catch (error) {
                    mapObjectError(error);
                }
            },
        },
        {
            subscribe: async (stream, request, context) => {
                const payload = requireObjectPayload(request.payload, "subscribe");
                const path = requireNonEmptyField(payload, "path", "subscribe");
                const principal = resolvePrincipal(context, payload.as, options);
                let subscriptionPath = path;
                try {
                    if (path === "/") {
                        await watchRoot(stream, options.objectCore, principal, context.signal);
                        return;
                    }
                    const handle = options.objectCore.dispatcher.resolve(principal, path);
                    subscriptionPath = handle.path;
                    const customSubscriber =
                        payload.uuid === undefined && isOwnerPrincipal(principal)
                            ? options.subscriptions?.[handle.path]
                            : undefined;
                    if (!customSubscriber) {
                        const source = options.objectCore.registry.getStream(handle.uuid);
                        if (source) {
                            await watchEvents(
                                stream,
                                options.objectCore,
                                source,
                                principal,
                                handle,
                                payload,
                                context.signal,
                            );
                            return;
                        }
                    }
                    if (!isOwnerPrincipal(principal))
                        invalidObjectRequest("Management subscriptions require owner authority.");
                    if (
                        !customSubscriber &&
                        options.objectCore.dispatcher.hasStreamHandler(handle.definitionId)
                    ) {
                        await options.objectCore.dispatcher.subscribe(
                            principal,
                            path,
                            stream,
                            payload.input ?? EMPTY_INPUT,
                            { portContext: context, signal: context.signal },
                        );
                        return;
                    }
                } catch (error) {
                    mapObjectError(error);
                }
                const subscriber = options.subscriptions?.[subscriptionPath];
                if (!subscriber)
                    invalidObjectRequest(`Object "${path}" does not support subscriptions.`);
                await subscriber(
                    stream,
                    {
                        id: request.id,
                        name: request.name,
                        payload: {
                            ...(payload.fromRevision === undefined
                                ? {}
                                : { fromRevision: payload.fromRevision }),
                            ...(payload.fromSeq === undefined ? {} : { fromSeq: payload.fromSeq }),
                        },
                    },
                    context,
                );
            },
        },
    );
}
