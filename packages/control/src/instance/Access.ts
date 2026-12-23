import {
    controlErrorCodes,
    createRemoteError,
    hasRemoteInstanceAccess,
    Input,
    isInstanceControlPermissionsSubsetOf,
    isInstanceExtensionEnabled,
    isRemoteAclSubsetOf,
    isRemoteInstanceAllowed,
    listDisabledInstanceExtensions,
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

type InstanceMcpAuthMode = ControlInstanceConfig["mcp"]["auth"]["mode"];
type InstanceSecurityMode = ControlInstanceConfig["security"]["mode"];

const MCP_AUTH_STRENGTH: Readonly<Record<InstanceMcpAuthMode, number>> = {
    none: 0,
    oauth2: 2,
    token: 1,
};

const VALID_SECURITY_MODES = new Set<InstanceSecurityMode>(["disabled", "workspace"]);

export function validateDelegatedInstanceUpdate(
    patch: unknown,
    options: {
        readonly entryDisabledExtensions?: readonly string[];
        readonly entryInstance?: string;
        readonly policy: {
            readonly controlInstances: readonly ControlInstanceAdminOperation[];
            readonly remoteAcl?: readonly string[];
        };
        readonly targetConfig?: Pick<ControlInstanceConfig, "extensions" | "mcp" | "security">;
        readonly targetDisabledExtensions?: readonly string[];
    },
):
    | {
          readonly code: "invalidTarget" | "ownerAccessDenied";
          readonly field: string;
          readonly message: string;
      }
    | undefined {
    if (!Input.isRecord(patch)) {
        return {
            code: "invalidTarget",
            field: "patch",
            message: "Instance update patch must be an object.",
        };
    }
    const { policy, targetConfig } = options;
    const label = options.entryInstance ?? "entry";

    if (patch.enabled !== undefined) {
        if (typeof patch.enabled !== "boolean") {
            return {
                code: "invalidTarget",
                field: "enabled",
                message: "Instance patch enabled must be a boolean.",
            };
        }
        const requiredOp: ControlInstanceAdminOperation = patch.enabled ? "enable" : "disable";
        const allowed =
            policy.controlInstances.includes(requiredOp) ||
            (policy.controlInstances as readonly string[]).includes("*");
        if (!allowed) {
            return {
                code: "ownerAccessDenied",
                field: "enabled",
                message: `Delegated update cannot set enabled=${String(patch.enabled)} without "${requiredOp}" permission on ${label}.`,
            };
        }
    }

    if ("security" in patch && patch.security !== undefined) {
        if (!Input.isRecord(patch.security)) {
            return {
                code: "invalidTarget",
                field: "security",
                message: "Instance patch security must be an object.",
            };
        }
        for (const key of Object.keys(patch.security)) {
            if (key !== "control" && key !== "mode" && key !== "remote") {
                return {
                    code: "invalidTarget",
                    field: `security.${key}`,
                    message: `Unknown delegated security field "${key}".`,
                };
            }
        }
        if (patch.security.mode !== undefined) {
            const rawMode =
                typeof patch.security.mode === "string" ? patch.security.mode.trim() : "";
            if (!VALID_SECURITY_MODES.has(rawMode as InstanceSecurityMode)) {
                return {
                    code: "invalidTarget",
                    field: "security.mode",
                    message: 'security.mode must be "disabled" or "workspace".',
                };
            }
            const currentMode: InstanceSecurityMode = targetConfig?.security.mode ?? "workspace";
            if (rawMode === "disabled" && currentMode !== "disabled") {
                return {
                    code: "ownerAccessDenied",
                    field: "security.mode",
                    message: `Delegated update cannot widen security.mode from "${currentMode}" to "disabled".`,
                };
            }
        }
        const mergedRemote =
            patch.security.remote !== undefined
                ? patch.security.remote
                : targetConfig?.security.remote;
        let mergedControl: unknown;
        if (!("control" in patch.security) || patch.security.control === undefined) {
            mergedControl = targetConfig?.security.control;
        } else if (patch.security.control === null) {
            mergedControl = undefined;
        } else if (!Input.isRecord(patch.security.control)) {
            mergedControl = patch.security.control;
        } else if (
            Object.keys(patch.security.control).every((key) => key === "instances") &&
            patch.security.control.instances === null
        ) {
            mergedControl = undefined;
        } else if (
            Object.keys(patch.security.control).every((key) => key === "instances") &&
            patch.security.control.instances === undefined
        ) {
            mergedControl = targetConfig?.security.control;
        } else {
            mergedControl = patch.security.control;
        }
        const mergedSecurity = {
            ...(mergedControl === undefined ? {} : { control: mergedControl }),
            ...(mergedRemote === undefined ? {} : { remote: mergedRemote }),
        };
        const securityViolation = validateDelegatedInstanceSecurity(mergedSecurity, label, policy);
        if (securityViolation !== undefined) {
            return {
                code:
                    securityViolation.code === "invalidTarget"
                        ? "invalidTarget"
                        : "ownerAccessDenied",
                field: securityViolation.field,
                message: securityViolation.message,
            };
        }
    }

    if ("mcp" in patch && patch.mcp !== undefined) {
        if (!Input.isRecord(patch.mcp)) {
            return {
                code: "invalidTarget",
                field: "mcp",
                message: "Instance patch mcp must be an object.",
            };
        }
        if (patch.mcp.auth !== undefined) {
            const rawAuth = typeof patch.mcp.auth === "string" ? patch.mcp.auth.trim() : "";
            if (!Object.hasOwn(MCP_AUTH_STRENGTH, rawAuth)) {
                return {
                    code: "invalidTarget",
                    field: "mcp.auth",
                    message: 'mcp.auth must be "none", "token", or "oauth2".',
                };
            }
            const nextAuth = rawAuth as InstanceMcpAuthMode;
            const currentAuth: InstanceMcpAuthMode = targetConfig?.mcp.auth.mode ?? "token";
            if (MCP_AUTH_STRENGTH[nextAuth] < MCP_AUTH_STRENGTH[currentAuth]) {
                return {
                    code: "ownerAccessDenied",
                    field: "mcp.auth",
                    message: `Delegated update cannot weaken mcp.auth from "${currentAuth}" to "${nextAuth}".`,
                };
            }
        }
    }

    if ("extensions" in patch && patch.extensions !== undefined) {
        const disabledOnTarget = new Set<string>([
            ...listDisabledInstanceExtensions(targetConfig?.extensions),
            ...(options.targetDisabledExtensions ?? []),
        ]);
        const disabledOnEntry = new Set<string>(options.entryDisabledExtensions ?? []);
        if (patch.extensions === null) {
            if (disabledOnTarget.size > 0 || disabledOnEntry.size > 0) {
                return {
                    code: "ownerAccessDenied",
                    field: "extensions",
                    message: "Delegated update cannot clear disabled extensions.",
                };
            }
        } else if (!Input.isRecord(patch.extensions)) {
            return {
                code: "invalidTarget",
                field: "extensions",
                message: "Instance patch extensions must be an object or null.",
            };
        } else {
            for (const [extId, toggle] of Object.entries(patch.extensions)) {
                const restricted = disabledOnTarget.has(extId) || disabledOnEntry.has(extId);
                if (toggle === null) {
                    if (restricted) {
                        return {
                            code: "ownerAccessDenied",
                            field: `extensions.${extId}`,
                            message: `Delegated update cannot clear disabled extension "${extId}".`,
                        };
                    }
                    continue;
                }
                if (!Input.isRecord(toggle)) {
                    return {
                        code: "invalidTarget",
                        field: `extensions.${extId}`,
                        message: `Instance patch extensions.${extId} must be an object or null.`,
                    };
                }
                if (toggle.enabled === true && restricted) {
                    return {
                        code: "ownerAccessDenied",
                        field: `extensions.${extId}`,
                        message: `Delegated update cannot enable disabled extension "${extId}".`,
                    };
                }
            }
        }
    }

    return undefined;
}
