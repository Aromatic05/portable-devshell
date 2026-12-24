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
import {
    evaluateCapabilityMethodAccess,
    hasOwnerRootAuthority,
} from "../../../../object/Public.js";
import type { ObjectDispatcher, ObjectMethodHandler } from "../../../../object/Api.js";
import type { SecretServiceApi } from "../../../../secret/Api.js";
import { dispatchSecretStoreRequest } from "../../../../secret/Public.js";
import { runWithInstanceManageScope } from "../../../../instance/Public.js";
import type { ExtensionHost } from "../../../host/index.js";
import { hasCapabilityHostInterface, type CapabilityHostInterfaceGrants } from "./index.js";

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

function withResolvedInstanceId<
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
    readonly callerExtensionId?: string | undefined;
    readonly context: CodeObjectInvocationContext;
    readonly decl?: Pick<CodeObjectDeclaration, "id" | "methods" | "scopeLevel"> | undefined;
    readonly detailKey?: "objectId" | "toolName" | undefined;
    readonly extensionId?: string | undefined;
    readonly extensions: Pick<ExtensionHost, "acquireRegistration"> &
        Partial<Pick<ExtensionHost, "acquireRegistrationForCaller">>;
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
        acquired =
            options.callerExtensionId !== undefined &&
            options.extensions.acquireRegistrationForCaller !== undefined
                ? await options.extensions.acquireRegistrationForCaller(
                      options.callerExtensionId,
                      capabilityObjects.id,
                      objectId,
                  )
                : await options.extensions.acquireRegistration(capabilityObjects.id, objectId);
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
            options.hostInterfaceGrants,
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
        const manageScope = {
            ...(invocationContext.ctxId === undefined ? {} : { ctxId: invocationContext.ctxId }),
            ...(invocationContext.entryInstance === undefined
                ? {}
                : { entryInstance: invocationContext.entryInstance }),
            ...(invocationContext.instance === undefined
                ? {}
                : { instance: invocationContext.instance }),
            localOwner:
                invocationContext.audience === "native" && invocationContext.localOwner === true,
        };
        return await runWithInstanceManageScope(
            manageScope,
            async () =>
                await (registration.binding as CodeObjectBinding).invoke(
                    method,
                    options.input,
                    invocationContext,
                ),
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
        Partial<Pick<ObjectDispatcher, "registerHandleOpener">>;
    readonly extensions: Pick<ExtensionHost, "acquireRegistration" | "listDeclarations"> &
        Partial<Pick<ExtensionHost, "acquireRegistrationForCaller">>;
    readonly hostInterfaceGrants?: CapabilityHostInterfaceGrants | undefined;
    readonly isExtensionEnabled?: InstanceExtensionEnableCheck | undefined;
    readonly resolveInstanceId?: InstanceIdResolver | undefined;
    readonly secretService?: (() => SecretServiceApi | undefined) | undefined;
}): () => void {
    const { dispatcher, ...services } = options;
    const cleanups: (() => void)[] = [];
    const buildInvocationContext = (
        handle: Parameters<ObjectMethodHandler>[0],
        method: string,
        context: Parameters<ObjectMethodHandler>[3],
        signal: AbortSignal = context.signal,
    ): CodeObjectInvocationContext => {
        const isOwner =
            context.principal.effectiveSpace.kind === "root" &&
            hasOwnerRootAuthority(context.principal.actor);
        const space = context.principal.effectiveSpace;
        const ctxId =
            space.kind === "context"
                ? space.stateless === true
                    ? undefined
                    : space.ctxId
                : handle.ctxId;
        const entryInstance = space.kind === "context" ? space.entryInstanceName : undefined;
        const meta = context.invocation;
        return Object.freeze({
            ...(meta?.allowedExtensions === undefined
                ? {}
                : { allowedExtensions: meta.allowedExtensions }),
            audience: isOwner ? "native" : "model",
            ...(meta?.autoRemote === undefined ? {} : { autoRemote: meta.autoRemote }),
            ...(ctxId === undefined ? {} : { ctxId }),
            ...(entryInstance === undefined ? {} : { entryInstance }),
            ...(handle.instanceName === undefined ? {} : { instance: handle.instanceName }),
            ...(handle.instanceId === undefined ? {} : { instanceId: handle.instanceId }),
            localOwner: isOwner,
            parentCallId:
                context.principal.actor.kind === "extension"
                    ? `ext:${context.principal.actor.extensionId}:${handle.objectId}:${method}`
                    : `object:${handle.path}:${method}`,
            ...(context.portContext?.peer === undefined
                ? {}
                : { peer: context.portContext.peer as CodeObjectInvocationContext["peer"] }),
            ...(meta?.remoteAccess === undefined ? {} : { remoteAccess: meta.remoteAccess }),
            requestId: context.principal.requestId ?? `object:${handle.path}:${method}`,
            ...(meta?.resolveInstanceTarget === undefined
                ? {}
                : { resolveInstanceTarget: meta.resolveInstanceTarget }),
            signal,
            ...(meta?.workingDirectory === undefined
                ? {}
                : { workingDirectory: meta.workingDirectory }),
            ...(handle.workspace === undefined ? {} : { workspace: handle.workspace }),
        });
    };
    for (const registration of services.extensions.listDeclarations(capabilityObjects.id)) {
        if (!isCanonicalCapabilityRegistration(registration)) continue;
        const { declaration: decl, extensionId } = registration;
        const objectId = decl.id;
        const checkAccess = (
            audience: "model" | "native",
            localOwner: boolean,
            instance?: string,
            methodName?: string,
        ) =>
            assertCapabilityAccess({
                audience,
                decl,
                extensionId,
                instance,
                isExtensionEnabled: services.isExtensionEnabled,
                localOwner,
                methodName,
                surfaceLabel: "Namespace",
            });
        const handler: ObjectMethodHandler = async (handle, method, input, context) => {
            const result = await acquireAndInvokeCapability({
                ...services,
                callerExtensionId:
                    context.principal.actor.kind === "extension"
                        ? context.principal.actor.extensionId
                        : undefined,
                context: buildInvocationContext(handle, method, context),
                decl,
                extensionId,
                input: (input ?? {}) as ExtensionJsonValue,
                method,
                objectId,
                surfaceLabel: "Namespace",
            });
            return result as unknown as JsonValue;
        };
        cleanups.push(dispatcher.registerHandler(objectId, handler));
        if (decl.callable === true && dispatcher.registerHandleOpener) {
            const checkHandleMethodAccess = (
                audience: "model" | "native",
                localOwner: boolean,
                methodName?: string,
            ): void => {
                if (!decl.handleMethods) return;
                const isOwner = audience === "native" && localOwner === true;
                if (methodName === undefined) {
                    const anyAllowed = decl.handleMethods.some(
                        (m) =>
                            (m.audiences ?? ["native", "model"]).includes(audience) &&
                            evaluateCapabilityMethodAccess({ enabled: true, isOwner, method: m })
                                .allowed,
                    );
                    if (!anyAllowed) {
                        throw createRemoteError({
                            code: controlErrorCodes.ownerAccessDenied,
                            details: { objectId },
                            message: `Handle "${objectId}()" is not available for audience "${audience}".`,
                            retryable: false,
                        });
                    }
                    return;
                }
                const hm = decl.handleMethods.find((m) => m.name === methodName);
                if (!hm) {
                    throw createRemoteError({
                        code: controlErrorCodes.invalidTarget,
                        details: { method: methodName, objectId },
                        message: `Unknown handle method "${objectId}().${methodName}".`,
                        retryable: false,
                    });
                }
                const audienceAllowed = (hm.audiences ?? ["native", "model"]).includes(audience);
                const decision = evaluateCapabilityMethodAccess({
                    enabled: true,
                    isOwner,
                    method: hm,
                });
                if (!audienceAllowed || !decision.allowed) {
                    throw createRemoteError({
                        code: controlErrorCodes.ownerAccessDenied,
                        details: { method: methodName, objectId },
                        message: `Method "${objectId}().${methodName}" is not available for audience "${audience}".`,
                        retryable: false,
                    });
                }
            };
            const toManageScope = (c: CodeObjectInvocationContext, fallbackInstance?: string) => ({
                ...(c.ctxId === undefined ? {} : { ctxId: c.ctxId }),
                ...(c.entryInstance === undefined ? {} : { entryInstance: c.entryInstance }),
                ...((c.instance ?? fallbackInstance) === undefined
                    ? {}
                    : { instance: c.instance ?? fallbackInstance }),
                localOwner: c.audience === "native" && c.localOwner === true,
            });
            cleanups.push(
                dispatcher.registerHandleOpener(objectId, async (target, ctx) => {
                    const { instance } = ctx;
                    checkAccess(ctx.audience, ctx.localOwner, instance);
                    checkHandleMethodAccess(ctx.audience, ctx.localOwner);
                    const { lease, registration } = await services.extensions.acquireRegistration(
                        capabilityObjects.id,
                        objectId,
                    );
                    const binding = registration.binding as CodeObjectBinding;
                    try {
                        ctx.signal.throwIfAborted();
                        checkAccess(ctx.audience, ctx.localOwner, instance);
                        checkHandleMethodAccess(ctx.audience, ctx.localOwner);
                        if (!binding.openHandle)
                            throw new TypeError(
                                `Code object ${objectId} does not support handles.`,
                            );
                        const id = await runWithInstanceManageScope(toManageScope(ctx), () =>
                            binding.openHandle!(
                                target as ExtensionJsonValue,
                                withResolvedInstanceId(ctx, services.resolveInstanceId),
                            ),
                        );
                        return {
                            invoke: async (method, input, context) => {
                                checkAccess(
                                    context.audience,
                                    context.localOwner,
                                    context.instance ?? instance,
                                );
                                checkHandleMethodAccess(
                                    context.audience,
                                    context.localOwner,
                                    method,
                                );
                                if (!binding.invokeHandle)
                                    throw new TypeError(
                                        `Code object ${objectId} does not support handle methods.`,
                                    );
                                return (await runWithInstanceManageScope(
                                    toManageScope(context, instance),
                                    () =>
                                        binding.invokeHandle!(
                                            id,
                                            method,
                                            input as ExtensionJsonValue,
                                            withResolvedInstanceId(
                                                context,
                                                services.resolveInstanceId,
                                                instance,
                                            ),
                                        ),
                                )) as JsonValue | undefined;
                            },
                            close: async () => {
                                try {
                                    await binding.closeHandle?.(id);
                                } finally {
                                    lease.release();
                                }
                            },
                        };
                    } catch (error) {
                        lease.release();
                        throw error;
                    }
                }),
            );
        }
        const hasSubscribeMethod = decl.methods.some((m) => m.name === "subscribe");
        if (
            (decl as { readonly supportsSubscribe?: boolean }).supportsSubscribe !== true &&
            !hasSubscribeMethod
        )
            continue;
        cleanups.push(
            dispatcher.registerStreamHandler(objectId, async (handle, stream, input, context) => {
                const isOwner =
                    context.principal.effectiveSpace.kind === "root" &&
                    hasOwnerRootAuthority(context.principal.actor);
                const controller = new AbortController();
                const invocationCtx = buildInvocationContext(
                    handle,
                    "subscribe",
                    context,
                    controller.signal,
                );
                checkAccess(
                    isOwner ? "native" : "model",
                    isOwner,
                    invocationCtx.instance,
                    hasSubscribeMethod ? "subscribe" : undefined,
                );
                const acquired = await services.extensions.acquireRegistration(
                    capabilityObjects.id,
                    objectId,
                );
                try {
                    const binding = acquired.registration.binding as CodeObjectBinding;
                    if (typeof binding.subscribe !== "function")
                        throw new Error(
                            `Capability object "${objectId}" does not support subscriptions.`,
                        );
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
                            withResolvedInstanceId(invocationCtx, services.resolveInstanceId),
                        );
                    } finally {
                        offCancel();
                        offClose();
                        context.signal.removeEventListener("abort", abort);
                    }
                } finally {
                    acquired.lease.release();
                }
            }),
        );
    }
    return () => {
        for (const dispose of cleanups.splice(0)) dispose();
    };
}
