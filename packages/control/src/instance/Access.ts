import {
    controlErrorCodes,
    createRemoteError,
    hasRemoteInstanceAccess,
    isInstanceExtensionEnabled,
    isRemoteInstanceAllowed,
    resolveEffectiveInstanceId,
    resolveRemoteInstanceAcl,
    type ControlConfig,
} from "@portable-devshell/shared";

import type { InstanceRegistry } from "./Registry.js";

export type RemoteInstanceAclLookup = Pick<InstanceRegistry, "get">;

export function readInstanceRemoteAcl(
    instances: RemoteInstanceAclLookup,
    entryInstance: string,
): readonly string[] {
    const runtime = instances.get(entryInstance);
    if (runtime === undefined) {
        return [];
    }
    return resolveRemoteInstanceAcl(runtime.config.remoteAcl);
}

export function isEntryInstanceRemoteEnabled(
    instances: RemoteInstanceAclLookup,
    entryInstance: string,
): boolean {
    return hasRemoteInstanceAccess(readInstanceRemoteAcl(instances, entryInstance));
}

export function isEntryInstanceAllowedTarget(
    instances: RemoteInstanceAclLookup,
    entryInstance: string,
    targetInstance: string,
): boolean {
    return isRemoteInstanceAllowed(
        entryInstance,
        targetInstance,
        readInstanceRemoteAcl(instances, entryInstance),
    );
}

export function assertEntryInstanceAllowedTarget(
    instances: RemoteInstanceAclLookup,
    entryInstance: string,
    targetInstance: string,
): void {
    if (isEntryInstanceAllowedTarget(instances, entryInstance, targetInstance)) {
        return;
    }
    throw createRemoteError({
        code: controlErrorCodes.invalidTarget,
        details: { entryInstance, instance: targetInstance },
        message: `Instance ${targetInstance} is not accessible from ${entryInstance}.`,
        retryable: false,
    });
}

export function filterAllowedRemoteInstances<T extends { readonly name: string }>(
    instances: RemoteInstanceAclLookup,
    entryInstance: string,
    candidates: readonly T[],
): T[] {
    const acl = readInstanceRemoteAcl(instances, entryInstance);
    return candidates.filter((candidate) =>
        isRemoteInstanceAllowed(entryInstance, candidate.name, acl),
    );
}

export function createInstanceAccessors(
    instances: RemoteInstanceAclLookup,
    config?: () => ControlConfig,
) {
    const findConfigured = (name: string) => config?.().instances.find((item) => item.name === name);
    return {
        findConfigured,
        isExtensionEnabled: config === undefined
            ? undefined
            : (instanceName: string, extensionId: string): boolean => {
                const configured = findConfigured(instanceName);
                return configured === undefined ? true : isInstanceExtensionEnabled(configured.extensions, extensionId);
            },
        resolveInstanceId: (instanceName: string): string | undefined => {
            const runtime = instances.get(instanceName);
            if (runtime?.config?.id !== undefined) return runtime.config.id;
            const configured = findConfigured(instanceName);
            return configured === undefined ? undefined : resolveEffectiveInstanceId(configured);
        },
    };
}
