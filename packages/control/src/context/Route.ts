import type { ContextEnvironmentPort, ContextRecordSourcePort } from "./Api.js";
import type {
    ContextAutoSessionInput,
    ContextAutoSessionResult,
    ContextQuery,
    ContextRecord,
    ContextResolveInput,
    JsonValue,
} from "@portable-devshell/shared";
import {
    ControlObject,
    Errors,
    Input,
    requirePort,
    type ControlObjectSpec,
} from "@portable-devshell/shared";
import type { Principal } from "../object/Api.js";
import {
    attachObjectChangeStream,
    BUILTIN_CONTEXT_DEFINITION,
    isOwnerPrincipal,
} from "../object/Public.js";

type ContextAdminRegistryPort = Pick<
    ContextRecordSourcePort,
    | "getEntryInstance"
    | "list"
    | "maskRemoteInstance"
    | "objectRegistry"
    | "referenceInstance"
    | "snapshot"
    | "validateForInstance"
>;

export interface ContextAdminPort {
    readonly environment?: Pick<
        ContextEnvironmentPort,
        "attachRemote" | "maskRemote" | "prepareLocal"
    >;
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
        requirePort(typeof port === "function" ? port() : port, "Contexts are not available.");
    const disable = async (ctxId: string): Promise<JsonValue> =>
        (await admin().disable(ctxId)) as unknown as JsonValue;
    const renew = async (ctxId: string): Promise<JsonValue> =>
        (await admin().renew(ctxId)) as unknown as JsonValue;
    return ControlObject.define({
        objectId: "/contexts",
        extraDefinitions: [
            {
                definition: BUILTIN_CONTEXT_DEFINITION as ControlObjectSpec["definition"],
                handler: async (handle, method, input, context) => {
                    const target = admin();
                    const ctxId = handle.ctxId ?? handle.objectId;
                    const principal = (context as { principal?: Principal }).principal;
                    const isOwner =
                        principal !== undefined
                            ? isOwnerPrincipal(principal)
                            : context.portContext?.subject?.kind === "local-owner" ||
                              context.portContext?.subject?.kind === "system";
                    if (method === "info") {
                        const found = (await target.registry.list()).find((r) => r.ctxId === ctxId);
                        if (!found) throw invalidContextRequest(`Context not found: ${ctxId}`);
                        return (isOwner
                            ? found
                            : {
                                  createdAt: found.createdAt,
                                  ctxId: found.ctxId,
                                  environments: found.environments.map(
                                      ({ instance, workspace }) => ({
                                          instance,
                                          ...(workspace === undefined ? {} : { workspace }),
                                      }),
                                  ),
                                  expiresAt: found.expiresAt,
                                  status: found.status,
                              }) as unknown as JsonValue;
                    }
                    if (method === "attach") {
                        if (!target.environment)
                            throw invalidContextRequest("context.attach is not available.");
                        const rec = Input.isRecord(input) ? input : {};
                        const workspace =
                            typeof rec.workspace === "string" && rec.workspace.trim().length > 0
                                ? rec.workspace
                                : undefined;
                        const handleId =
                            typeof rec.handle === "string" && rec.handle.trim().length > 0
                                ? rec.handle.trim()
                                : undefined;
                        const entryInstance = target.registry.getEntryInstance?.(ctxId);
                        if (handleId !== undefined)
                            return await target.environment.attachRemote(
                                ctxId,
                                handleId,
                                workspace,
                                context.signal,
                                entryInstance,
                            );
                        const instance = readInstance(rec);
                        if (entryInstance !== undefined && instance === entryInstance) {
                            if (workspace === undefined)
                                throw invalidContextRequest(
                                    "context.attach requires a workspace string for the entry instance.",
                                );
                            return (await target.environment.prepareLocal(
                                ctxId,
                                instance,
                                workspace,
                                { signal: context.signal },
                            )) as unknown as JsonValue;
                        }
                        const ref = await target.registry.referenceInstance(ctxId, instance);
                        if (!ref?.handle)
                            throw invalidContextRequest(
                                `Instance "${instance}" is not accessible in this Context.`,
                            );
                        return await target.environment.attachRemote(
                            ctxId,
                            ref.handle,
                            workspace,
                            context.signal,
                            entryInstance,
                        );
                    }
                    if (method === "mask") {
                        const handleId =
                            Input.isRecord(input) && typeof input.handle === "string"
                                ? input.handle
                                : "";
                        if (!handleId)
                            throw invalidContextRequest("context.mask requires a handle string.");
                        return (target.environment
                            ? await target.environment.maskRemote(ctxId, handleId)
                            : await target.registry.maskRemoteInstance(
                                  ctxId,
                                  handleId,
                              )) as unknown as JsonValue;
                    }
                    if (method === "disable") return await disable(ctxId);
                    if (method === "renew") return await renew(ctxId);
                    throw invalidContextRequest(
                        `Method "${method}" is not available on "${handle.path}".`,
                    );
                },
            },
        ],
        methods: {
            detachInstance: ControlObject.ownerWrite(
                async (input) =>
                    (await admin().detachInstance(readInstance(input))) as unknown as JsonValue,
            ),
            disable: ControlObject.ownerWrite(async (input) => await disable(readCtxId(input))),
            ensureAutoSession: ControlObject.ownerWrite(async (input, context) => {
                const target = admin();
                if (target.ensureAutoSession === undefined) {
                    throw invalidContextRequest("context.ensureAutoSession is not available.");
                }
                return (await target.ensureAutoSession(
                    readAutoSessionInput(input),
                    context.signal,
                )) as unknown as JsonValue;
            }),
            list: ControlObject.ownerRead(
                async (input) =>
                    (await admin().registry.list(readContextQuery(input))) as unknown as JsonValue,
            ),
            reconcileInstance: ControlObject.ownerWrite(async (input) => {
                await admin().reconcileInstance(readInstance(input));
                return {};
            }),
            referenceInstance: ControlObject.ownerRead(async (input) => {
                const { ctxId, instance } = readContextInstanceTarget(input);
                return (await admin().registry.referenceInstance(
                    ctxId,
                    instance,
                )) as unknown as JsonValue;
            }),
            renew: ControlObject.ownerWrite(async (input) => await renew(readCtxId(input))),
            resolve: ControlObject.ownerWrite(
                async (input) =>
                    (await admin().resolve(readContextResolveInput(input))) as unknown as JsonValue,
            ),
            snapshot: ControlObject.ownerRead(
                async () => (await admin().registry.snapshot()) as unknown as JsonValue,
            ),
            validateForInstance: ControlObject.ownerRead(async (input) => {
                const { ctxId, instance } = readContextInstanceTarget(input);
                return (await admin().registry.validateForInstance(
                    ctxId,
                    instance,
                )) as unknown as JsonValue;
            }),
        },
        subscribe: (stream, request) => {
            attachObjectChangeStream(
                stream,
                admin().registry.objectRegistry,
                Input.revision(request.payload, "context.subscribe"),
                (change) =>
                    change.kind === "context" &&
                    Input.isRecord(change.detail) &&
                    Array.isArray(change.detail.ctxIds),
                (change) => ({
                    ctxIds: (change.detail as { ctxIds: JsonValue[] }).ctxIds,
                    revision: change.revision,
                }),
            );
        },
    });
}

const readCtxId = (value: JsonValue | undefined): string =>
    Input.string(Input.isRecord(value) ? value.ctxId : undefined, "ctxId", { trim: true }, () =>
        Errors.invalidTarget("context operation requires a ctxId string."),
    );
const readInstance = (value: JsonValue | undefined): string =>
    Input.string(
        Input.isRecord(value) ? value.instance : undefined,
        "instance",
        { trim: true },
        () => Errors.invalidTarget("context operation requires an instance string."),
    );
const readContextInstanceTarget = (value: JsonValue | undefined) => ({
    ctxId: readCtxId(value),
    instance: readInstance(value),
});
const readContextQuery = (value: JsonValue | undefined): ContextQuery =>
    value === undefined
        ? {}
        : (Input.record(value, "context.list", Errors.invalidTarget) as unknown as ContextQuery);
const readContextResolveInput = (value: JsonValue | undefined): ContextResolveInput =>
    Input.record(value, "context.resolve", Errors.invalidTarget) as unknown as ContextResolveInput;

function readAutoSessionInput(value: JsonValue | undefined): ContextAutoSessionInput {
    const record = Input.record(value, "context.ensureAutoSession", Errors.invalidTarget);
    const instance = readInstance(record as JsonValue);
    const workspace = Input.string(record.workspace, "workspace", { trim: true }, () =>
        Errors.invalidTarget("context.ensureAutoSession requires a workspace string."),
    );
    if (record.autoRemote !== undefined && typeof record.autoRemote !== "boolean") {
        throw Errors.invalidTarget("context.ensureAutoSession autoRemote must be a boolean.");
    }
    const principal =
        Input.optionalString(
            record.principal,
            "principal",
            { nonEmpty: false, trim: true },
            Errors.invalidTarget,
        ) || undefined;
    return {
        ...(record.autoRemote === undefined ? {} : { autoRemote: record.autoRemote }),
        instance,
        ...(principal === undefined ? {} : { principal }),
        workspace,
    };
}

const invalidContextRequest = Errors.invalidTarget;
