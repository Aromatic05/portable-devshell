import type {
    ContextRecordSourcePort,
} from "./Api.js";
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
import { isRecord } from "../util/Input.js";
import { attachRevisionChangeStream, readRevisionFromPayload } from "../util/RevisionStream.js";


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
                attachRevisionChangeStream(
                    stream,
                    admin().registry.changes,
                    readContextSubscriptionFromRevision(request.payload),
                    (change) => ({ ctxIds: [...change.ctxIds], revision: change.revision }),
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
    return readRevisionFromPayload(payload, "context.subscribe");
}
