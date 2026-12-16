import type {
    ContextChangeSource,
    ContextCommittedChange,
    ContextRecordSourcePort,
} from "./Api.js";
import type { MessageStream } from "@portable-devshell/shared";
import type {
    ContextAutoSessionInput,
    ContextAutoSessionResult,
    ContextResolveInput,
    ContextRecord,
    ContextQuery,
    JsonValue,
    ControlPortDefinition,
} from "@portable-devshell/shared";
import {
    requireOwnerControlSubject,
    requirePort,
    routeModule,
    createRemoteError,
    controlErrorCodes,
} from "@portable-devshell/shared";


type ContextAdminRegistryPort = Pick<
    ContextRecordSourcePort,
    | "changes"
    | "list"
    | "referenceInstance"
    | "snapshot"
    | "validateForInstance"
>;

export interface ContextAdminPort {
    readonly registry: ContextAdminRegistryPort;
    disable(ctxId: string): Promise<ContextRecord>;
    ensureAutoSession?(
        input: ContextAutoSessionInput,
        signal?: AbortSignal,
    ): Promise<ContextAutoSessionResult>;
    detachInstance(instance: string): Promise<ContextRecord[]>;
    reconcileInstance(instance: string): Promise<void>;
    renew(ctxId: string): Promise<ContextRecord>;
    resolve(input: ContextResolveInput): Promise<ContextRecord>;
}

export function createContextRouteModule(
    port: ContextAdminPort | (() => ContextAdminPort | undefined) | undefined,
): ControlPortDefinition {
    const admin = () =>
        requirePort(
            typeof port === "function" ? port() : port,
            "Contexts are not available.",
        );
    return routeModule(
        "context",
        {
            snapshot: async (_request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Managing /contexts requires Owner authority.",
                );
                return (await admin().registry.snapshot()) as unknown as JsonValue;
            },
            list: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Managing /contexts requires Owner authority.",
                );
                return (await admin().registry.list(
                    readContextQuery(request.payload),
                )) as unknown as JsonValue;
            },
            disable: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Disabling contexts under /contexts requires Owner authority.",
                );
                return (await admin().disable(
                    readCtxId(request.payload),
                )) as unknown as JsonValue;
            },
            ensureAutoSession: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Managing /contexts requires Owner authority.",
                );
                const port = admin();
                if (port.ensureAutoSession === undefined) {
                    throw invalidContextRequest(
                        "context.ensureAutoSession is not available.",
                    );
                }
                return (await port.ensureAutoSession(
                    readAutoSessionInput(request.payload),
                    context.signal,
                )) as unknown as JsonValue;
            },
            renew: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Renewing contexts under /contexts requires Owner authority.",
                );
                return (await admin().renew(
                    readCtxId(request.payload),
                )) as unknown as JsonValue;
            },
            resolve: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Resolving contexts under /contexts requires Owner authority.",
                );
                return (await admin().resolve(
                    readContextResolveInput(request.payload),
                )) as unknown as JsonValue;
            },
            referenceInstance: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Managing /contexts requires Owner authority.",
                );
                const { ctxId, instance } = readContextInstanceTarget(
                    request.payload,
                );
                return (await admin().registry.referenceInstance(
                    ctxId,
                    instance,
                )) as unknown as JsonValue;
            },
            validateForInstance: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Managing /contexts requires Owner authority.",
                );
                const { ctxId, instance } = readContextInstanceTarget(
                    request.payload,
                );
                return (await admin().registry.validateForInstance(
                    ctxId,
                    instance,
                )) as unknown as JsonValue;
            },
            detachInstance: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Detaching instances from /contexts requires Owner authority.",
                );
                return (await admin().detachInstance(
                    readInstance(request.payload),
                )) as unknown as JsonValue;
            },
            reconcileInstance: async (request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Reconciling /contexts requires Owner authority.",
                );
                await admin().reconcileInstance(readInstance(request.payload));
                return {};
            },
        },
        {
            subscribe: (stream, request, context) => {
                requireOwnerControlSubject(
                    context,
                    "Subscribing to /contexts requires Owner authority.",
                );
                new ContextChangeStream(
                    stream,
                    admin().registry.changes,
                    readContextSubscriptionFromRevision(request.payload),
                );
            },
        },
    );
}

function readCtxId(value: JsonValue | undefined): string {
    const ctxId = isRecord(value) ? value.ctxId : undefined;
    if (typeof ctxId !== "string" || ctxId.trim().length === 0) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: "context operation requires a ctxId string.",
            retryable: false,
        });
    }
    return ctxId;
}

function readInstance(value: JsonValue | undefined): string {
    const instance = isRecord(value) ? value.instance : undefined;
    if (typeof instance !== "string" || instance.trim().length === 0)
        throw invalidContextRequest(
            "context operation requires an instance string.",
        );
    return instance;
}

function readContextInstanceTarget(value: JsonValue | undefined): {
    ctxId: string;
    instance: string;
} {
    return {
        ctxId: readCtxId(value),
        instance: readInstance(value),
    };
}

function readContextQuery(value: JsonValue | undefined): ContextQuery {
    if (value === undefined) return {};
    return readObject(value, "context.list") as unknown as ContextQuery;
}

function readContextResolveInput(
    value: JsonValue | undefined,
): ContextResolveInput {
    return readObject(
        value,
        "context.resolve",
    ) as unknown as ContextResolveInput;
}

function readAutoSessionInput(
    value: JsonValue | undefined,
): ContextAutoSessionInput {
    const record = readObject(value, "context.ensureAutoSession");
    const instance = readInstance(record);
    const workspace = record.workspace;
    if (typeof workspace !== "string" || workspace.trim().length === 0) {
        throw invalidContextRequest(
            "context.ensureAutoSession requires a workspace string.",
        );
    }
    if (
        record.autoRemote !== undefined &&
        typeof record.autoRemote !== "boolean"
    ) {
        throw invalidContextRequest(
            "context.ensureAutoSession autoRemote must be a boolean.",
        );
    }
    const principal =
        typeof record.principal === "string" && record.principal.trim().length > 0
            ? record.principal.trim()
            : undefined;
    return {
        ...(record.autoRemote === undefined
            ? {}
            : { autoRemote: record.autoRemote }),
        instance,
        ...(principal === undefined ? {} : { principal }),
        workspace: workspace.trim(),
    };
}

function readObject(
    value: JsonValue | undefined,
    operation: string,
): Record<string, JsonValue> {
    if (isRecord(value)) return value;
    throw invalidContextRequest(`${operation} requires an object.`);
}

function invalidContextRequest(message: string) {
    return createRemoteError({
        code: controlErrorCodes.invalidTarget,
        message,
        retryable: false,
    });
}

export function readContextSubscriptionFromRevision(
    payload?: JsonValue,
): number {
    if (
        !isRecord(payload) ||
        typeof payload.fromRevision !== "number" ||
        !Number.isSafeInteger(payload.fromRevision) ||
        payload.fromRevision < 0
    ) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message:
                "context.subscribe requires a non-negative integer fromRevision.",
            retryable: false,
        });
    }
    return payload.fromRevision;
}

interface ContextStreamGapPayload {
    readonly latestSeq: number;
    readonly oldestAvailableSeq: number;
    readonly requestedFromSeq: number;
}

class ContextChangeStream {
    #closed = false;
    readonly #stream: MessageStream;
    #tail: Promise<void> = Promise.resolve();
    #unsubscribe: () => void;

    constructor(
        stream: MessageStream,
        hub: ContextChangeSource,
        fromRevision: number,
    ) {
        this.#stream = stream;
        const slice = hub.readSince(fromRevision);
        this.#unsubscribe = hub.onChange((change) =>
            this.#enqueue(() => this.#sendChange(change)),
        );
        const close = () => this.#close();
        stream.onClose(close);
        stream.onCancel(close);
        if (slice.kind === "gap") {
            this.#enqueue(() =>
                this.#sendGap({
                    latestSeq: slice.latestRevision,
                    oldestAvailableSeq: slice.oldestAvailableRevision,
                    requestedFromSeq: fromRevision,
                }),
            );
            return;
        }
        for (const change of slice.changes) {
            this.#enqueue(() => this.#sendChange(change));
        }
    }

    #enqueue(send: () => Promise<void>): void {
        this.#tail = this.#tail.then(send).catch(() => this.#close());
    }

    #sendChange(change: ContextCommittedChange): Promise<void> {
        if (this.#closed) return Promise.resolve();
        return this.#stream.send({
            name: "event",
            payload: { ctxIds: [...change.ctxIds], revision: change.revision },
            seq: change.revision,
        });
    }

    #sendGap(gap: ContextStreamGapPayload): Promise<void> {
        if (this.#closed) return Promise.resolve();
        return this.#stream.send({ name: "gap", payload: { ...gap } });
    }

    #close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#unsubscribe();
        void this.#stream.close().catch((error: unknown) => console.warn(error));
    }
}

function isRecord(
    value: JsonValue | undefined,
): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
