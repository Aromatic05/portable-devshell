import {
    objects as capabilityObjects,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectDeclaration,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import {
    controlErrorCodes,
    createRemoteError,
} from "@portable-devshell/shared";

export type InstanceExtensionEnableCheck = (
    instance: string,
    extensionId: string,
) => boolean;

export type InstanceIdResolver = (instanceName: string) => string | undefined;

export function isCanonicalCapabilityRegistration(registration: {
    readonly declaration?: unknown;
    readonly pointId?: string;
}): registration is {
    readonly declaration: CanonicalCapabilityObjectDescriptor;
    readonly pointId?: string;
} {
    if (
        registration.pointId !== undefined &&
        registration.pointId !== capabilityObjects.id
    ) {
        return false;
    }
    const decl =
        registration.declaration as
            | Partial<CanonicalCapabilityObjectDescriptor>
            | undefined;
    return decl?.irVersion === 1 && Array.isArray(decl.methods);
}

export function assertCapabilityMethodAccess(params: {
    readonly audience: "model" | "native";
    readonly decl: Pick<CodeObjectDeclaration, "id" | "methods" | "scopeLevel">;
    readonly extensionId: string;
    readonly instance?: string;
    readonly isExtensionEnabled?: InstanceExtensionEnableCheck;
    readonly localOwner?: boolean;
    readonly methodName: string;
    readonly surfaceLabel: "Command" | "Namespace";
}): void {
    const isOwner = params.audience === "native" && params.localOwner === true;
    const methodDecl = params.decl.methods.find(
        (entry) => entry.name === params.methodName,
    );
    if (methodDecl?.visibility === "owner" && !isOwner) {
        throw createRemoteError({
            code: controlErrorCodes.ownerAccessDenied,
            details: { method: params.methodName, objectId: params.decl.id },
            message: `Method "${params.decl.id}.${params.methodName}" requires Owner authority.`,
            retryable: false,
        });
    }
    if (
        params.decl.scopeLevel !== "instance" ||
        params.instance === undefined ||
        params.isExtensionEnabled === undefined ||
        params.isExtensionEnabled(params.instance, params.extensionId)
    ) {
        return;
    }
    if (isOwner) {
        if (methodDecl?.maintenanceWhenDisabled === true) return;
        const unit =
            params.surfaceLabel === "Command" ? "commands" : "methods";
        throw createRemoteError({
            code: controlErrorCodes.ownerAccessDenied,
            details: {
                extensionId: params.extensionId,
                instance: params.instance,
                method: params.methodName,
                objectId: params.decl.id,
            },
            message: `Extension "${params.extensionId}" is disabled on instance "${params.instance}"; only maintenance ${unit} are available.`,
            retryable: false,
        });
    }
    const unavailablePhrase =
        params.surfaceLabel === "Command" ? "is unavailable" : "is not available";
    throw createRemoteError({
        code: controlErrorCodes.invalidTarget,
        details: {
            instance: params.instance,
            objectId: params.decl.id,
        },
        message: `${params.surfaceLabel} "${params.decl.id}" ${unavailablePhrase} on instance "${params.instance}".`,
        retryable: false,
    });
}

export function assertInstanceExtensionEnabled(params: {
    readonly detailKey: "objectId" | "toolName";
    readonly extensionId: string;
    readonly instance?: string;
    readonly isExtensionEnabled?: InstanceExtensionEnableCheck;
    readonly isOwner?: boolean;
    readonly scopeLevel?: CodeObjectDeclaration["scopeLevel"];
    readonly subjectId: string;
    readonly surfaceLabel: "Command" | "Namespace" | "Tool";
}): void {
    if (
        (params.scopeLevel !== undefined && params.scopeLevel !== "instance") ||
        params.instance === undefined ||
        params.isExtensionEnabled === undefined ||
        params.isExtensionEnabled(params.instance, params.extensionId)
    ) {
        return;
    }
    if (params.isOwner === true) {
        throw createRemoteError({
            code: controlErrorCodes.ownerAccessDenied,
            details: {
                extensionId: params.extensionId,
                instance: params.instance,
                [params.detailKey]: params.subjectId,
            },
            message: `Extension "${params.extensionId}" is disabled on instance "${params.instance}".`,
            retryable: false,
        });
    }
    const unavailablePhrase =
        params.surfaceLabel === "Namespace"
            ? "is not available"
            : "is unavailable";
    throw createRemoteError({
        code: controlErrorCodes.invalidTarget,
        details: {
            instance: params.instance,
            [params.detailKey]: params.subjectId,
        },
        message: `${params.surfaceLabel} "${params.subjectId}" ${unavailablePhrase} on instance "${params.instance}".`,
        retryable: false,
    });
}

export function withResolvedInstanceId<
    T extends Pick<CodeObjectInvocationContext, "instance" | "instanceId">,
>(
    context: T,
    resolveInstanceId?: InstanceIdResolver,
    fallbackInstance?: string,
): T {
    const targetInstance = context.instance ?? fallbackInstance;
    const resolvedInstanceId =
        context.instanceId ??
        (targetInstance === undefined
            ? undefined
            : resolveInstanceId?.(targetInstance));
    if (resolvedInstanceId === context.instanceId) return context;
    return Object.freeze({
        ...context,
        ...(resolvedInstanceId === undefined
            ? {}
            : { instanceId: resolvedInstanceId }),
    });
}
