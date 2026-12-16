import type { ExtensionJsonValue } from "@portable-devshell/extension";
import { compileCapabilityToCodeObject, objects as capabilityObjects, type CanonicalCapabilityObjectDescriptor } from "@portable-devshell/extension/capability";
import type { CodeObjectBinding, CodeObjectDeclaration, CodeObjectInvocationContext } from "@portable-devshell/extension/code";
import { controlErrorCodes, createRemoteError } from "@portable-devshell/shared";
import { evaluateCapabilityMethodAccess } from "../../../../object/Public.js";
import type { SecretServiceApi } from "../../../../secret/Api.js";
import { dispatchSecretStoreRequest } from "../../../../secret/Public.js";
import type { ExtensionHost } from "../../../host/index.js";

export type InstanceExtensionEnableCheck = (instance: string, extensionId: string) => boolean;
export type InstanceIdResolver = (instanceName: string) => string | undefined;

export function isCanonicalCapabilityRegistration(registration: { readonly declaration?: unknown; readonly pointId?: string }): registration is { readonly declaration: CanonicalCapabilityObjectDescriptor; readonly pointId?: string } {
    if (registration.pointId !== undefined && registration.pointId !== capabilityObjects.id) return false;
    const decl = registration.declaration as Partial<CanonicalCapabilityObjectDescriptor> | undefined;
    return decl?.irVersion === 1 && Array.isArray(decl.methods);
}

export function assertCapabilityAccess(params: {
    readonly audience?: "model" | "native" | undefined; readonly decl?: Pick<CodeObjectDeclaration, "id" | "methods" | "scopeLevel"> | undefined;
    readonly detailKey?: "objectId" | "toolName" | undefined; readonly extensionId: string; readonly instance?: string | undefined;
    readonly isExtensionEnabled?: InstanceExtensionEnableCheck | undefined; readonly localOwner?: boolean | undefined;
    readonly methodName?: string | undefined; readonly scopeLevel?: CodeObjectDeclaration["scopeLevel"] | undefined;
    readonly subjectId?: string | undefined; readonly surfaceLabel: "Command" | "Namespace" | "Tool";
}): void {
    const isOwner = params.audience === "native" && params.localOwner === true;
    const subjectId = params.subjectId ?? params.decl?.id ?? "";
    const detailKey = params.detailKey ?? "objectId";
    const methodDecl = params.methodName === undefined ? undefined : params.decl?.methods.find((entry) => entry.name === params.methodName);
    const scopeLevel = params.decl?.scopeLevel ?? params.scopeLevel ?? "instance";
    const enabled = scopeLevel !== "instance" || params.instance === undefined || params.isExtensionEnabled === undefined || params.isExtensionEnabled(params.instance, params.extensionId);
    const decision = evaluateCapabilityMethodAccess({ enabled, isOwner, ...(methodDecl === undefined ? {} : { method: methodDecl }) });
    if (decision.allowed) return;
    if (decision.layer === "visibility") {
        throw createRemoteError({ code: controlErrorCodes.ownerAccessDenied, details: { method: params.methodName!, objectId: subjectId }, message: `Method "${subjectId}.${params.methodName}" requires Owner authority.`, retryable: false });
    }
    if (isOwner) {
        const suffix = params.methodName === undefined ? "." : `; only maintenance ${params.surfaceLabel === "Command" ? "commands" : "methods"} are available.`;
        throw createRemoteError({
            code: controlErrorCodes.ownerAccessDenied,
            details: { extensionId: params.extensionId, instance: params.instance!, ...(params.methodName === undefined ? {} : { method: params.methodName }), [detailKey]: subjectId },
            message: `Extension "${params.extensionId}" is disabled on instance "${params.instance}"${suffix}`, retryable: false,
        });
    }
    const phrase = params.surfaceLabel === "Namespace" ? "is not available" : "is unavailable";
    throw createRemoteError({ code: controlErrorCodes.invalidTarget, details: { instance: params.instance!, [detailKey]: subjectId }, message: `${params.surfaceLabel} "${subjectId}" ${phrase} on instance "${params.instance}".`, retryable: false });
}

export function withResolvedInstanceId<T extends Pick<CodeObjectInvocationContext, "instance" | "instanceId">>(
    context: T, resolveInstanceId?: InstanceIdResolver, fallbackInstance?: string,
): T {
    const targetInstance = context.instance ?? fallbackInstance;
    const resolvedInstanceId = context.instanceId ?? (targetInstance === undefined ? undefined : resolveInstanceId?.(targetInstance));
    if (resolvedInstanceId === context.instanceId) return context;
    return Object.freeze({ ...context, ...(resolvedInstanceId === undefined ? {} : { instanceId: resolvedInstanceId }) });
}

export interface AcquireAndInvokeCapabilityOptions {
    readonly context: CodeObjectInvocationContext; readonly decl?: Pick<CodeObjectDeclaration, "id" | "methods" | "scopeLevel"> | undefined;
    readonly detailKey?: "objectId" | "toolName" | undefined; readonly extensionId?: string | undefined;
    readonly extensions: Pick<ExtensionHost, "acquireRegistration">; readonly input: ExtensionJsonValue;
    readonly isExtensionEnabled?: InstanceExtensionEnableCheck | undefined; readonly method: string; readonly objectId: string;
    readonly onAcquireError?: ((error: unknown) => never) | undefined; readonly resolveInstanceId?: InstanceIdResolver | undefined;
    readonly secretService?: (() => SecretServiceApi | undefined) | undefined; readonly subjectId?: string | undefined;
    readonly surfaceLabel: "Command" | "Namespace" | "Tool";
}

export async function acquireAndInvokeCapability(options: AcquireAndInvokeCapabilityOptions): Promise<ExtensionJsonValue | undefined> {
    const { context, detailKey, isExtensionEnabled, method, objectId, resolveInstanceId, subjectId, surfaceLabel } = options;
    const assertFor = (extensionId: string, decl?: Pick<CodeObjectDeclaration, "id" | "methods" | "scopeLevel">, methodName?: string): void =>
        assertCapabilityAccess({ audience: context.audience, decl, detailKey, extensionId, instance: context.instance, isExtensionEnabled, localOwner: context.localOwner, methodName, subjectId: subjectId ?? objectId, surfaceLabel });

    if (options.extensionId !== undefined) assertFor(options.extensionId, options.decl, method);
    let acquired;
    try { acquired = await options.extensions.acquireRegistration(capabilityObjects.id, objectId); }
    catch (error) { if (options.onAcquireError !== undefined) options.onAcquireError(error); throw error; }

    const { lease, registration } = acquired;
    try {
        context.signal.throwIfAborted();
        const resolvedDecl = options.decl ?? (isCanonicalCapabilityRegistration(registration) ? compileCapabilityToCodeObject(registration.declaration) : undefined);
        const declaredExtensionId = (registration as { readonly extensionId?: string }).extensionId ?? options.extensionId;
        assertFor(declaredExtensionId ?? objectId, resolvedDecl, resolvedDecl === undefined ? undefined : method);
        const withInstanceId = withResolvedInstanceId(context, resolveInstanceId);
        const secretService = declaredExtensionId === "secret" ? options.secretService?.() : undefined;
        const invocationContext = secretService === undefined || withInstanceId.secretStore !== undefined ? withInstanceId : Object.freeze({
            ...withInstanceId,
            secretStore: async (request: ExtensionJsonValue) =>
                (await dispatchSecretStoreRequest(secretService, request, context.signal, { localOwner: context.audience === "native" && context.localOwner === true })) as ExtensionJsonValue,
        });
        return await (registration.binding as CodeObjectBinding).invoke(method, options.input, invocationContext);
    } finally {
        lease.release();
    }
}
