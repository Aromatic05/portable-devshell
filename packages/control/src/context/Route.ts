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
} from "@portable-devshell/shared";
import {
    requirePort,
    createRemoteError,
    controlErrorCodes,
} from "@portable-devshell/shared";
import { attachObjectChangeStream, BUILTIN_CONTEXT_DEFINITION } from "../object/Public.js";
import { defineControlObject, ownerRead, ownerWrite, type ControlObjectSpec } from "../util/ControlObject.js";
import { isRecord, readRevisionFromPayload } from "../util/Input.js";


type ContextAdminRegistryPort = Pick<
    ContextRecordSourcePort,
    | "attachEnvironment"
    | "list"
    | "maskRemoteInstance"
    | "objectRegistry"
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

export function createContextControlObject(
    port: ContextAdminPort | (() => ContextAdminPort | undefined) | undefined,
): ControlObjectSpec {
    const admin = () =>
        requirePort(
            typeof port === "function" ? port() : port,
            "Contexts are not available.",
        );
    const disable = async (ctxId: string): Promise<JsonValue> => (await admin().disable(ctxId)) as unknown as JsonValue;
    const renew = async (ctxId: string): Promise<JsonValue> => (await admin().renew(ctxId)) as unknown as JsonValue;
    return defineControlObject({
        objectId: "contexts",
        subscribePath: "/contexts",
        extraDefinitions: [{
            definition: BUILTIN_CONTEXT_DEFINITION as ControlObjectSpec["definition"],
            handler: async (handle, method, input) => {
                const ctxId = handle.ctxId ?? handle.objectId;
                if (method === "info") {
                    const found = (await admin().registry.list()).find((r) => r.ctxId === ctxId);
                    if (!found) throw invalidContextRequest(`Context not found: ${ctxId}`);
                    return found as unknown as JsonValue;
                }
                if (method === "attach") {
                    const rec = isRecord(input) ? input : {};
                    const instance = readInstance(rec);
                    const workspace = typeof rec.workspace === "string" ? rec.workspace : undefined;
                    return (await admin().registry.attachEnvironment(ctxId, {
                        instance,
                        ...(workspace === undefined ? {} : { workspace }),
                    })) as unknown as JsonValue;
                }
                if (method === "mask") {
                    const handleId = isRecord(input) && typeof input.handle === "string" ? input.handle : "";
                    if (!handleId) throw invalidContextRequest("context.mask requires a handle string.");
                    return (await admin().registry.maskRemoteInstance(ctxId, handleId)) as unknown as JsonValue;
                }
                if (method === "disable") return await disable(ctxId);
                if (method === "renew") return await renew(ctxId);
                throw invalidContextRequest(`Method "${method}" is not available on "${handle.path}".`);
            },
        }],
        methods: {
            detachInstance: ownerWrite(async (input) => (await admin().detachInstance(readInstance(input))) as unknown as JsonValue),
            disable: ownerWrite(async (input) => await disable(readCtxId(input))),
            ensureAutoSession: ownerWrite(async (input, context) => {
                const target = admin();
                if (target.ensureAutoSession === undefined) {
                    throw invalidContextRequest("context.ensureAutoSession is not available.");
                }
                return (await target.ensureAutoSession(readAutoSessionInput(input), context.signal)) as unknown as JsonValue;
            }),
            list: ownerRead(async (input) => (await admin().registry.list(readContextQuery(input))) as unknown as JsonValue),
            reconcileInstance: ownerWrite(async (input) => {
                await admin().reconcileInstance(readInstance(input));
                return {};
            }),
            referenceInstance: ownerRead(async (input) => {
                const { ctxId, instance } = readContextInstanceTarget(input);
                return (await admin().registry.referenceInstance(ctxId, instance)) as unknown as JsonValue;
            }),
            renew: ownerWrite(async (input) => await renew(readCtxId(input))),
            resolve: ownerWrite(async (input) => (await admin().resolve(readContextResolveInput(input))) as unknown as JsonValue),
            snapshot: ownerRead(async () => (await admin().registry.snapshot()) as unknown as JsonValue),
            validateForInstance: ownerRead(async (input) => {
                const { ctxId, instance } = readContextInstanceTarget(input);
                return (await admin().registry.validateForInstance(ctxId, instance)) as unknown as JsonValue;
            }),
        },
        subscribe: (stream, request) => {
            attachObjectChangeStream(
                stream,
                admin().registry.objectRegistry,
                readRevisionFromPayload(request.payload, "context.subscribe"),
                (change) => change.kind === "context" && isRecord(change.detail) && Array.isArray(change.detail.ctxIds),
                (change) => ({ ctxIds: (change.detail as { ctxIds: JsonValue[] }).ctxIds, revision: change.revision }),
            );
        },
    });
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
