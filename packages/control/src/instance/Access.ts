import {
    canCreateRemoteInstance,
    controlErrorCodes,
    createRemoteError,
    hasRemoteInstanceAccess,
    isRemoteInstanceAllowed,
    resolveRemoteInstanceAcl,
} from "@portable-devshell/shared";

import type { InstanceRegistry } from "./Registry.js";

export type RemoteInstanceAclLookup = Pick<InstanceRegistry, "get">;

export function readInstanceRemoteAcl(
    instances: RemoteInstanceAclLookup,
    entryInstance: string,
): readonly string[] {
    return resolveRemoteInstanceAcl(instances.get(entryInstance)?.config.remoteAcl);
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

export function canEntryInstanceCreateInstance(
    instances: RemoteInstanceAclLookup,
    entryInstance: string,
): boolean {
    return canCreateRemoteInstance(readInstanceRemoteAcl(instances, entryInstance));
}

export function assertEntryInstanceCanCreateInstance(
    instances: RemoteInstanceAclLookup,
    entryInstance: string,
): void {
    if (canEntryInstanceCreateInstance(instances, entryInstance)) {
        return;
    }
    throw createRemoteError({
        code: controlErrorCodes.invalidTarget,
        details: { entryInstance },
        message: `Creating instances requires security.remote = ["*"] on ${entryInstance}.`,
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
