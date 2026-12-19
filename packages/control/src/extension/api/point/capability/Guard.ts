import { randomUUID } from "node:crypto";
import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    compileCapabilityToCodeObject,
    objects as capabilityObjects,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectDeclaration,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import { controlErrorCodes, createRemoteError, type JsonValue } from "@portable-devshell/shared";
import { evaluateCapabilityMethodAccess, isOwnerPrincipal } from "../../../../object/Public.js";
import type { ObjectDispatcher, ObjectMethodHandler } from "../../../../object/Api.js";
import type { SecretServiceApi } from "../../../../secret/Api.js";
import { dispatchSecretStoreRequest } from "../../../../secret/Public.js";
import type { ExtensionHost } from "../../../host/index.js";
import type { ExtensionGenerationLease } from "../../../registration/Generation.js";

type CapabilityHostInterface = "secret.store";
type CapabilityHostInterfaceGrants = Readonly<Record<string, readonly CapabilityHostInterface[]>>;
const DEFAULT_CAPABILITY_HOST_INTERFACE_GRANTS: CapabilityHostInterfaceGrants = Object.freeze({
    secret: Object.freeze(["secret.store"] as const),
});

export function hasCapabilityHostInterface(
    extensionId: string | undefined,
    hostInterface: CapabilityHostInterface,
    grants: CapabilityHostInterfaceGrants = DEFAULT_CAPABILITY_HOST_INTERFACE_GRANTS,
): boolean {
    return extensionId !== undefined && (grants[extensionId]?.includes(hostInterface) ?? false);
}

export type InstanceExtensionEnableCheck = (instance: string, extensionId: string) => boolean;
export type InstanceIdResolver = (instanceName: string) => string | undefined;

export function isCanonicalCapabilityRegistration(registration: {
    readonly declaration?: unknown;
    readonly pointId?: string;
}): registration is {
    readonly declaration: CanonicalCapabilityObjectDescriptor;
    readonly pointId?: string;
} {
    if (registration.pointId !== undefined && registration.pointId !== capabilityObjects.id)
        return false;
    const decl = registration.declaration as
        Partial<CanonicalCapabilityObjectDescriptor> | undefined;
    return decl?.irVersion === 1 && Array.isArray(decl.methods);
}

export function assertCapabilityAccess(params: {
    readonly audience?: "model" | "native" | undefined;
    readonly decl?: Pick<CodeObjectDeclaration, "id" | "methods" | "scopeLevel"> | undefined;
    readonly detailKey?: "objectId" | "toolName" | undefined;
    readonly extensionId: string;
    readonly instance?: string | undefined;
    readonly isExtensionEnabled?: InstanceExtensionEnableCheck | undefined;
    readonly localOwner?: boolean | undefined;
    readonly methodName?: string | undefined;
    readonly scopeLevel?: CodeObjectDeclaration["scopeLevel"] | undefined;
    readonly subjectId?: string | undefined;
    readonly surfaceLabel: "Command" | "Namespace" | "Tool";
}): void {
    const isOwner = params.audience === "native" && params.localOwner === true;
    const subjectId = params.subjectId ?? params.decl?.id ?? "";
    const detailKey = params.detailKey ?? "objectId";
    const methodDecl =
        params.methodName === undefined
            ? undefined
            : params.decl?.methods.find((entry) => entry.name === params.methodName);
    const scopeLevel = params.decl?.scopeLevel ?? params.scopeLevel ?? "instance";
    const enabled =
        scopeLevel !== "instance" ||
        params.instance === undefined ||
        params.isExtensionEnabled === undefined ||
        params.isExtensionEnabled(params.instance, params.extensionId);
    const decision = evaluateCapabilityMethodAccess({
        enabled,
        isOwner,
        ...(methodDecl === undefined ? {} : { method: methodDecl }),
    });
    if (decision.allowed) return;
    if (decision.layer === "visibility") {
        throw createRemoteError({
            code: controlErrorCodes.ownerAccessDenied,
            details: { method: params.methodName!, objectId: subjectId },
            message: `Method "${subjectId}.${params.methodName}" requires Owner authority.`,
            retryable: false,
        });
    }
    if (isOwner) {
        const suffix =
            params.methodName === undefined
                ? "."
                : `; only maintenance ${params.surfaceLabel === "Command" ? "commands" : "methods"} are available.`;
        throw createRemoteError({
            code: controlErrorCodes.ownerAccessDenied,
            details: {
                extensionId: params.extensionId,
                instance: params.instance!,
                ...(params.methodName === undefined ? {} : { method: params.methodName }),
                [detailKey]: subjectId,
            },
            message: `Extension "${params.extensionId}" is disabled on instance "${params.instance}"${suffix}`,
            retryable: false,
        });
    }
    const phrase = params.surfaceLabel === "Namespace" ? "is not available" : "is unavailable";
    throw createRemoteError({
        code: controlErrorCodes.invalidTarget,
        details: { instance: params.instance!, [detailKey]: subjectId },
        message: `${params.surfaceLabel} "${subjectId}" ${phrase} on instance "${params.instance}".`,
        retryable: false,
    });
}

export function withResolvedInstanceId<
    T extends Pick<CodeObjectInvocationContext, "instance" | "instanceId">,
>(context: T, resolveInstanceId?: InstanceIdResolver, fallbackInstance?: string): T {
    const targetInstance = context.instance ?? fallbackInstance;
    const resolvedInstanceId =
        context.instanceId ??
        (targetInstance === undefined ? undefined : resolveInstanceId?.(targetInstance));
    if (resolvedInstanceId === context.instanceId) return context;
    return Object.freeze({
        ...context,
        ...(resolvedInstanceId === undefined ? {} : { instanceId: resolvedInstanceId }),
    });
}

interface AcquireAndInvokeCapabilityOptions {
    readonly context: CodeObjectInvocationContext;
    readonly decl?: Pick<CodeObjectDeclaration, "id" | "methods" | "scopeLevel"> | undefined;
    readonly detailKey?: "objectId" | "toolName" | undefined;
    readonly extensionId?: string | undefined;
    readonly extensions: Pick<ExtensionHost, "acquireRegistration">;
    readonly input: ExtensionJsonValue;
    readonly hostInterfaceGrants?: CapabilityHostInterfaceGrants | undefined;
    readonly isExtensionEnabled?: InstanceExtensionEnableCheck | undefined;
    readonly method: string;
    readonly objectId: string;
    readonly onAcquireError?: ((error: unknown) => never) | undefined;
    readonly resolveInstanceId?: InstanceIdResolver | undefined;
    readonly secretService?: (() => SecretServiceApi | undefined) | undefined;
    readonly subjectId?: string | undefined;
    readonly surfaceLabel: "Command" | "Namespace" | "Tool";
}

export async function acquireAndInvokeCapability(
    options: AcquireAndInvokeCapabilityOptions,
): Promise<ExtensionJsonValue | undefined> {
    const {
        context,
        detailKey,
        isExtensionEnabled,
        method,
        objectId,
        resolveInstanceId,
        subjectId,
        surfaceLabel,
    } = options;
    const assertFor = (
        extensionId: string,
        decl?: Pick<CodeObjectDeclaration, "id" | "methods" | "scopeLevel">,
        methodName?: string,
    ): void =>
        assertCapabilityAccess({
            audience: context.audience,
            decl,
            detailKey,
            extensionId,
            instance: context.instance,
            isExtensionEnabled,
            localOwner: context.localOwner,
            methodName,
            subjectId: subjectId ?? objectId,
            surfaceLabel,
        });

    if (options.extensionId !== undefined) assertFor(options.extensionId, options.decl, method);
    let acquired;
    try {
        acquired = await options.extensions.acquireRegistration(capabilityObjects.id, objectId);
    } catch (error) {
        if (options.onAcquireError !== undefined) options.onAcquireError(error);
        throw error;
    }

    const { lease, registration } = acquired;
    try {
        context.signal.throwIfAborted();
        const resolvedDecl =
            options.decl ??
            (isCanonicalCapabilityRegistration(registration)
                ? compileCapabilityToCodeObject(registration.declaration)
                : undefined);
        const declaredExtensionId =
            (registration as { readonly extensionId?: string }).extensionId ?? options.extensionId;
        assertFor(
            declaredExtensionId ?? objectId,
            resolvedDecl,
            resolvedDecl === undefined ? undefined : method,
        );
        const withInstanceId = withResolvedInstanceId(context, resolveInstanceId);
        const secretService = hasCapabilityHostInterface(
            declaredExtensionId,
            "secret.store",
            options.hostInterfaceGrants ?? DEFAULT_CAPABILITY_HOST_INTERFACE_GRANTS,
        )
            ? options.secretService?.()
            : undefined;
        const invocationContext =
            secretService === undefined || withInstanceId.secretStore !== undefined
                ? withInstanceId
                : Object.freeze({
                      ...withInstanceId,
                      secretStore: async (request: ExtensionJsonValue) =>
                          (await dispatchSecretStoreRequest(
                              secretService,
                              request,
                              context.signal,
                              {
                                  localOwner:
                                      context.audience === "native" && context.localOwner === true,
                              },
                          )) as ExtensionJsonValue,
                  });
        return await (registration.binding as CodeObjectBinding).invoke(
            method,
            options.input,
            invocationContext,
        );
    } finally {
        lease.release();
    }
}

/** Shared lazy-activation binding wrapper used across CLI, MCP, and ObjectDispatcher surfaces. */
export function createLazyCapabilityBinding(
    options: Omit<
        AcquireAndInvokeCapabilityOptions,
        "context" | "decl" | "extensionId" | "input" | "method" | "objectId"
    > & {
        readonly authorizeMethod?: ((method: string) => void) | undefined;
        readonly decl: Pick<CodeObjectDeclaration, "id" | "methods" | "scopeLevel">;
        readonly extensionId: string;
    },
): CodeObjectBinding {
    return {
        invoke: async (method, input, invocation) => {
            options.authorizeMethod?.(method);
            return await acquireAndInvokeCapability({
                ...options,
                context: invocation,
                input,
                method,
                objectId: options.decl.id,
            });
        },
    };
}

/** Registers lazy ObjectDispatcher handlers for all declared `capability.objects` extensions and keeps them synced. */
export function syncCapabilityObjectHandlers(options: {
    readonly dispatcher: Pick<ObjectDispatcher, "registerHandler" | "registerStreamHandler"> &
        Partial<Pick<ObjectDispatcher, "registerHandleOps">>;
    readonly extensions: Pick<ExtensionHost, "acquireRegistration" | "listDeclarations">;
    readonly hostInterfaceGrants?: CapabilityHostInterfaceGrants | undefined;
    readonly isExtensionEnabled?: InstanceExtensionEnableCheck | undefined;
    readonly resolveInstanceId?: InstanceIdResolver | undefined;
    readonly secretService?: (() => SecretServiceApi | undefined) | undefined;
}): () => void {
    const cleanups = new Map<string, () => void>();
    const current = new Map<
        string,
        { readonly descriptor: CanonicalCapabilityObjectDescriptor; readonly extensionId: string }
    >();
    for (const registration of options.extensions.listDeclarations(capabilityObjects.id)) {
        if (!isCanonicalCapabilityRegistration(registration)) continue;
        current.set(registration.declaration.id, {
            descriptor: registration.declaration,
            extensionId: registration.extensionId,
        });
    }
    const buildInvocationContext = (
        handle: Parameters<ObjectMethodHandler>[0],
        method: string,
        context: Parameters<ObjectMethodHandler>[3],
        signal: AbortSignal = context.signal,
    ): CodeObjectInvocationContext => {
        const isOwner = isOwnerPrincipal(context.principal);
        const ctxId =
            context.principal.effectiveSpace.kind === "context"
                ? context.principal.effectiveSpace.ctxId
                : handle.ctxId;
        return Object.freeze({
            audience: isOwner ? "native" : "model",
            ...(ctxId === undefined ? {} : { ctxId }),
            ...(handle.instanceName === undefined ? {} : { instance: handle.instanceName }),
            ...(handle.instanceId === undefined ? {} : { instanceId: handle.instanceId }),
            localOwner: isOwner,
            parentCallId: `object:${handle.path}:${method}`,
            ...(context.portContext?.peer === undefined
                ? {}
                : { peer: context.portContext.peer as CodeObjectInvocationContext["peer"] }),
            requestId: `object:${handle.path}:${method}`,
            signal,
        });
    };
    for (const [objectId, entry] of current) {
        const checkAccess = (
            audience: "model" | "native",
            localOwner: boolean,
            instance?: string,
            methodName?: string,
        ) =>
            assertCapabilityAccess({
                audience,
                decl: entry.descriptor,
                extensionId: entry.extensionId,
                instance,
                isExtensionEnabled: options.isExtensionEnabled,
                localOwner,
                ...(methodName === undefined ? {} : { methodName }),
                subjectId: objectId,
                surfaceLabel: "Namespace",
            });
        const handler: ObjectMethodHandler = async (handle, method, input, context) => {
            const result = await acquireAndInvokeCapability({
                context: buildInvocationContext(handle, method, context),
                decl: entry.descriptor,
                extensionId: entry.extensionId,
                extensions: options.extensions,
                hostInterfaceGrants: options.hostInterfaceGrants,
                input: (input ?? {}) as ExtensionJsonValue,
                isExtensionEnabled: options.isExtensionEnabled,
                method,
                objectId,
                resolveInstanceId: options.resolveInstanceId,
                secretService: options.secretService,
                surfaceLabel: "Namespace",
            });
            return result as unknown as import("@portable-devshell/shared").JsonValue;
        };
        cleanups.set(objectId, options.dispatcher.registerHandler(objectId, handler));
        if (entry.descriptor.callable === true && options.dispatcher.registerHandleOps) {
            const handles = new Map<
                string,
                {
                    readonly binding: CodeObjectBinding;
                    readonly extensionHandleId: string;
                    readonly instance?: string;
                    readonly lease: ExtensionGenerationLease;
                }
            >();
            cleanups.set(
                `${objectId}:handles`,
                options.dispatcher.registerHandleOps(objectId, {
                    open: async (target, ctx) => {
                        checkAccess(ctx.audience, ctx.localOwner, ctx.instance);
                        const { lease, registration } =
                            await options.extensions.acquireRegistration(
                                capabilityObjects.id,
                                objectId,
                            );
                        const binding = registration.binding as CodeObjectBinding;
                        if (typeof binding.openHandle !== "function") {
                            lease.release();
                            throw new TypeError(
                                `Code object ${objectId} does not support handles.`,
                            );
                        }
                        try {
                            ctx.signal.throwIfAborted();
                            checkAccess(ctx.audience, ctx.localOwner, ctx.instance);
                            const extensionHandleId = await binding.openHandle(
                                target as ExtensionJsonValue,
                                withResolvedInstanceId(ctx, options.resolveInstanceId),
                            );
                            const handleId = randomUUID();
                            handles.set(handleId, {
                                binding,
                                extensionHandleId,
                                ...(ctx.instance === undefined ? {} : { instance: ctx.instance }),
                                lease,
                            });
                            return handleId;
                        } catch (error) {
                            lease.release();
                            throw error;
                        }
                    },
                    invoke: async (handleId, method, input, ctx) => {
                        const h = handles.get(handleId);
                        if (h === undefined || typeof h.binding.invokeHandle !== "function")
                            throw new Error(
                                `Code object handle ${objectId}/${handleId} is not open.`,
                            );
                        checkAccess(ctx.audience, ctx.localOwner, ctx.instance ?? h.instance);
                        return (await h.binding.invokeHandle(
                            h.extensionHandleId,
                            method,
                            input as ExtensionJsonValue,
                            withResolvedInstanceId(ctx, options.resolveInstanceId, h.instance),
                        )) as JsonValue | undefined;
                    },
                    close: async (handleId) => {
                        const h = handles.get(handleId);
                        if (h === undefined) return;
                        handles.delete(handleId);
                        try {
                            await h.binding.closeHandle?.(h.extensionHandleId);
                        } finally {
                            h.lease.release();
                        }
                    },
                }),
            );
        }
        const hasSubscribeMethod = entry.descriptor.methods.some((m) => m.name === "subscribe");
        if (
            (entry.descriptor as { readonly supportsSubscribe?: boolean }).supportsSubscribe !==
                true &&
            !hasSubscribeMethod
        )
            continue;
        cleanups.set(
            `${objectId}:stream`,
            options.dispatcher.registerStreamHandler(
                objectId,
                async (handle, stream, input, context) => {
                    const isOwner = isOwnerPrincipal(context.principal);
                    checkAccess(
                        isOwner ? "native" : "model",
                        isOwner,
                        handle.instanceName,
                        hasSubscribeMethod ? "subscribe" : undefined,
                    );
                    const acquired = await options.extensions.acquireRegistration(
                        capabilityObjects.id,
                        objectId,
                    );
                    try {
                        const binding = acquired.registration.binding as CodeObjectBinding;
                        if (typeof binding.subscribe !== "function")
                            throw new Error(
                                `Capability object "${objectId}" does not support subscriptions.`,
                            );
                        const controller = new AbortController();
                        const abort = () => controller.abort();
                        const offCancel = stream.onCancel(abort);
                        const offClose = stream.onClose(abort);
                        context.signal.addEventListener("abort", abort, { once: true });
                        try {
                            await binding.subscribe(
                                {
                                    close: async (payload) => {
                                        await stream.close(
                                            payload as
                                                | import("@portable-devshell/shared").JsonValue
                                                | undefined,
                                        );
                                    },
                                    send: async (message) => {
                                        await stream.send(
                                            message as unknown as import("@portable-devshell/shared").ControlStreamMessage,
                                        );
                                    },
                                    write: async (bytes) => {
                                        await stream.write(bytes);
                                    },
                                },
                                (input ?? {}) as ExtensionJsonValue,
                                withResolvedInstanceId(
                                    buildInvocationContext(
                                        handle,
                                        "subscribe",
                                        context,
                                        controller.signal,
                                    ),
                                    options.resolveInstanceId,
                                ),
                            );
                        } finally {
                            offCancel();
                            offClose();
                            context.signal.removeEventListener("abort", abort);
                        }
                    } finally {
                        acquired.lease.release();
                    }
                },
            ),
        );
    }
    return () => {
        for (const dispose of cleanups.values()) dispose();
        cleanups.clear();
    };
}
