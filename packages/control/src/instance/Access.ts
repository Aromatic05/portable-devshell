import {
    controlErrorCodes,
    createRemoteError,
    hasRemoteInstanceAccess,
    isInstanceControlPermissionsSubsetOf,
    isInstanceExtensionEnabled,
    isRemoteAclSubsetOf,
    isRemoteInstanceAllowed,
    parseDelegatedInstanceSecurity,
    resolveEffectiveInstanceId,
    resolveInstanceControlPermissions,
    resolveRemoteInstanceAcl,
    type ControlConfig,
    type ControlInstanceAdminOperation,
    type ControlInstanceConfig,
} from "@portable-devshell/shared";

import type { InstanceRegistry } from "./Registry.js";

type RemoteInstanceAclLookup = Pick<InstanceRegistry, "get">;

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
    const findConfigured = (name: string) =>
        config?.().instances.find((item) => item.name === name);
    return {
        findConfigured,
        isExtensionEnabled:
            config === undefined
                ? undefined
                : (instanceName: string, extensionId: string): boolean => {
                      const configured = findConfigured(instanceName);
                      return configured === undefined
                          ? true
                          : isInstanceExtensionEnabled(configured.extensions, extensionId);
                  },
        resolveInstanceId: (instanceName: string): string | undefined => {
            const runtime = instances.get(instanceName);
            if (runtime?.config?.id !== undefined) return runtime.config.id;
            const configured = findConfigured(instanceName);
            return configured === undefined ? undefined : resolveEffectiveInstanceId(configured);
        },
    };
}

export function resolveEntryInstanceControlPermissions(input: {
    readonly configured?: Pick<ControlInstanceConfig, "enabled" | "security">;
    readonly fallbackMounts?: readonly string[];
    readonly remoteAcl?: readonly string[];
    readonly runtime?: {
        readonly config: {
            readonly controlInstances?: readonly ControlInstanceAdminOperation[];
            readonly remoteAcl?: readonly string[];
        };
    };
}): readonly ControlInstanceAdminOperation[] {
    if (input.configured !== undefined) {
        return input.configured.enabled
            ? resolveInstanceControlPermissions(input.configured.security)
            : [];
    }
    if (input.runtime !== undefined) {
        return (
            input.runtime.config.controlInstances ??
            resolveInstanceControlPermissions({ remote: input.runtime.config.remoteAcl })
        );
    }
    if (input.fallbackMounts !== undefined) {
        return input.fallbackMounts as readonly ControlInstanceAdminOperation[];
    }
    return input.remoteAcl !== undefined
        ? resolveInstanceControlPermissions({ remote: input.remoteAcl })
        : [];
}

export function validateDelegatedInstanceSecurity(
    security: unknown,
    entryInstance: string | undefined,
    policy: {
        readonly controlInstances: readonly ControlInstanceAdminOperation[];
        readonly remoteAcl?: readonly string[];
    },
) {
    let parsed: ReturnType<typeof parseDelegatedInstanceSecurity>;
    try {
        parsed = parseDelegatedInstanceSecurity(security);
    } catch (err) {
        return {
            code: "invalidTarget",
            field: "security",
            message:
                err instanceof Error
                    ? err.message
                    : "Invalid delegated instance security configuration.",
        };
    }
    const label = entryInstance ?? "entry";
    if (!isRemoteAclSubsetOf(parsed.remote, policy.remoteAcl)) {
        return {
            code: "ownerAccessDenied",
            field: "security.remote",
            message: `Created instance security.remote cannot exceed ${label}'s remote ACL.`,
        };
    }
    const child = {
        ...(parsed.controlInstances === undefined
            ? {}
            : { control: { instances: parsed.controlInstances } }),
        ...(parsed.remote === undefined ? {} : { remote: parsed.remote }),
    };
    const parent = {
        control: { instances: policy.controlInstances },
        ...(policy.remoteAcl === undefined ? {} : { remote: policy.remoteAcl }),
    };
    if (!isInstanceControlPermissionsSubsetOf(child, parent)) {
        return {
            code: "ownerAccessDenied",
            field: "security.control.instances",
            message: `Created instance security.control.instances cannot exceed ${label}'s mounted instance administration permissions.`,
        };
    }
    return undefined;
}
