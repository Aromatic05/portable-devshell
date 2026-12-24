import { AsyncLocalStorage } from "node:async_hooks";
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
type InstanceMcpAuthMode = ControlInstanceConfig["mcp"]["auth"]["mode"];
type InstanceSecurityMode = ControlInstanceConfig["security"]["mode"];

export interface DelegatedInstancePolicy {
    readonly controlInstances: readonly ControlInstanceAdminOperation[];
    readonly disabledExtensions?: readonly string[];
    readonly mcpAuthMode?: InstanceMcpAuthMode;
    readonly mcpOAuthRequiredScopes?: readonly string[];
    readonly remoteAcl?: readonly string[];
    readonly securityMode?: InstanceSecurityMode;
}

export interface DelegatedValidationViolation {
    readonly code: "invalidTarget" | "ownerAccessDenied";
    readonly field: string;
    readonly message: string;
}

export interface InstanceManageScope {
    readonly ctxId?: string;
    readonly entryInstance?: string;
    readonly instance?: string;
    readonly localOwner: boolean;
}

export type InstanceManageOperation =
    | "create"
    | "createSchema"
    | "delete"
    | "disable"
    | "enable"
    | "start"
    | "stop"
    | "validateCreate";

const instanceManageScopeStorage = new AsyncLocalStorage<InstanceManageScope>();

export function runWithInstanceManageScope<T>(
    scope: InstanceManageScope | undefined,
    fn: () => T,
): T {
    return scope === undefined ? fn() : instanceManageScopeStorage.run(scope, fn);
}

export function currentInstanceManageScope(): InstanceManageScope | undefined {
    return instanceManageScopeStorage.getStore();
}

export function readInstanceRemoteAcl(
    instances: RemoteInstanceAclLookup,
    entryInstance: string,
): readonly string[] {
    const runtime = instances.get(entryInstance);
    return runtime === undefined ? [] : resolveRemoteInstanceAcl(runtime.config.remoteAcl);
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
    if (isEntryInstanceAllowedTarget(instances, entryInstance, targetInstance)) return;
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

const MCP_AUTH_STRENGTH: Readonly<Record<InstanceMcpAuthMode, number>> = {
    none: 0,
    oauth2: 2,
    token: 1,
};
const VALID_SECURITY_MODES = new Set<InstanceSecurityMode>(["disabled", "workspace"]);
const DELEGATED_CREATE_FIELDS = new Set([
    "container",
    "description",
    "enabled",
    "extensions",
    "mcp",
    "name",
    "provider",
    "security",
    "tags",
]);
const DELEGATED_CREATE_PROVIDERS = new Set(["docker", "local", "podman"]);
const DELEGATED_CREATE_CONTAINER_MODES = new Set(["existingImage", "preset"]);
const DELEGATED_CREATE_CONTAINER_FIELDS = new Set(["containerName", "image", "mode", "preset"]);
const DELEGATED_CREATE_MCP_FIELDS = new Set(["auth", "enabled", "oauth2"]);
const DELEGATED_CREATE_MCP_OAUTH2_FIELDS = new Set([
    "documentationUrl",
    "requiredScopes",
    "resourceName",
]);
const DELEGATED_UPDATE_FIELDS = new Set([
    "description",
    "enabled",
    "extensions",
    "mcp",
    "security",
    "tags",
]);
const DELEGATED_UPDATE_MCP_FIELDS = new Set(["auth"]);
const SECURITY_FIELDS = new Set(["control", "mode", "remote"]);

const denyField = (field: string, message: string): DelegatedValidationViolation => ({
    code: "ownerAccessDenied",
    field,
    message,
});
const invalidField = (field: string, message: string): DelegatedValidationViolation => ({
    code: "invalidTarget",
    field,
    message,
});

function checkAllowedKeys(
    record: Record<string, unknown>,
    allowed: ReadonlySet<string>,
    prefix: string,
    opLabel: string,
    code: "invalidTarget" | "ownerAccessDenied" = "ownerAccessDenied",
): DelegatedValidationViolation | undefined {
    for (const key of Object.keys(record)) {
        if (record[key] === undefined || allowed.has(key)) continue;
        const field = prefix ? `${prefix}.${key}` : key;
        return {
            code,
            field,
            message:
                code === "ownerAccessDenied"
                    ? `Delegated ${opLabel} cannot set privileged field "${field}".`
                    : `Unknown delegated ${opLabel} field "${field}".`,
        };
    }
    return undefined;
}

export function validateDelegatedInstanceSecurity(
    security: unknown,
    entryInstance: string | undefined,
    policy: Pick<DelegatedInstancePolicy, "controlInstances" | "remoteAcl">,
): DelegatedValidationViolation | undefined {
    let parsed: ReturnType<typeof parseDelegatedInstanceSecurity>;
    try {
        parsed = parseDelegatedInstanceSecurity(security);
    } catch (err) {
        return invalidField(
            "security",
            err instanceof Error
                ? err.message
                : "Invalid delegated instance security configuration.",
        );
    }
    const label = entryInstance ?? "entry";
    if (!isRemoteAclSubsetOf(parsed.remote, policy.remoteAcl)) {
        return denyField(
            "security.remote",
            `Created instance security.remote cannot exceed ${label}'s remote ACL.`,
        );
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
        return denyField(
            "security.control.instances",
            `Created instance security.control.instances cannot exceed ${label}'s mounted instance administration permissions.`,
        );
    }
    return undefined;
}

function validateSecurityModeValue(
    rawMode: unknown,
): InstanceSecurityMode | DelegatedValidationViolation {
    const mode = typeof rawMode === "string" ? rawMode.trim() : "";
    if (!VALID_SECURITY_MODES.has(mode as InstanceSecurityMode)) {
        return invalidField("security.mode", 'security.mode must be "disabled" or "workspace".');
    }
    return mode as InstanceSecurityMode;
}

function validateMcpSection(
    mcp: unknown,
    allowedKeys: ReadonlySet<string>,
    minAuth: InstanceMcpAuthMode,
    opLabel: string,
    minOAuthRequiredScopes?: readonly string[],
): DelegatedValidationViolation | undefined {
    if (!Input.isRecord(mcp))
        return invalidField("mcp", `Instance ${opLabel} mcp must be an object.`);
    const forbidden = checkAllowedKeys(mcp, allowedKeys, "mcp", opLabel);
    if (forbidden) return forbidden;
    if (mcp.auth !== undefined) {
        const rawAuth = typeof mcp.auth === "string" ? mcp.auth.trim() : "";
        if (!Object.hasOwn(MCP_AUTH_STRENGTH, rawAuth)) {
            return invalidField("mcp.auth", 'mcp.auth must be "none", "token", or "oauth2".');
        }
        const nextAuth = rawAuth as InstanceMcpAuthMode;
        if (MCP_AUTH_STRENGTH[nextAuth] < MCP_AUTH_STRENGTH[minAuth]) {
            return denyField(
                "mcp.auth",
                `Delegated ${opLabel} cannot weaken mcp.auth from "${minAuth}" to "${nextAuth}".`,
            );
        }
    }
    if (mcp.oauth2 !== undefined) {
        if (!Input.isRecord(mcp.oauth2)) {
            return invalidField("mcp.oauth2", `Instance ${opLabel} mcp.oauth2 must be an object.`);
        }
        const badOAuthKey = checkAllowedKeys(
            mcp.oauth2,
            DELEGATED_CREATE_MCP_OAUTH2_FIELDS,
            "mcp.oauth2",
            opLabel,
        );
        if (badOAuthKey) return badOAuthKey;
        const requiredEntryScopes = (minOAuthRequiredScopes ?? [])
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
        if (mcp.oauth2.requiredScopes !== undefined) {
            if (
                !Array.isArray(mcp.oauth2.requiredScopes) ||
                !mcp.oauth2.requiredScopes.every(
                    (scope) => typeof scope === "string" && scope.trim().length > 0,
                )
            ) {
                return invalidField(
                    "mcp.oauth2.requiredScopes",
                    "mcp.oauth2.requiredScopes must be an array of non-empty strings.",
                );
            }
            const childScopes = new Set(
                (mcp.oauth2.requiredScopes as string[]).map((scope) => scope.trim()),
            );
            if (requiredEntryScopes.length > 0) {
                for (const requiredScope of requiredEntryScopes) {
                    if (!childScopes.has(requiredScope)) {
                        return denyField(
                            "mcp.oauth2.requiredScopes",
                            `Delegated ${opLabel} cannot omit entry-required OAuth scope "${requiredScope}".`,
                        );
                    }
                }
            }
        }
    }
    return undefined;
}

function validateExtensionsSection(
    extensions: unknown,
    restricted: ReadonlySet<string>,
    allowNull: boolean,
    opLabel: string,
): DelegatedValidationViolation | undefined {
    if (extensions === null) {
        if (!allowNull)
            return invalidField("extensions", `Instance ${opLabel} extensions must be an object.`);
        return restricted.size > 0
            ? denyField("extensions", `Delegated ${opLabel} cannot clear disabled extensions.`)
            : undefined;
    }
    if (!Input.isRecord(extensions)) {
        return invalidField(
            "extensions",
            `Instance ${opLabel} extensions must be an object${allowNull ? " or null" : ""}.`,
        );
    }
    for (const [extId, toggle] of Object.entries(extensions)) {
        if (toggle === undefined) continue;
        const isRestricted = restricted.has(extId);
        if (toggle === null) {
            if (!allowNull)
                return invalidField(
                    `extensions.${extId}`,
                    `extensions.${extId} must be an object.`,
                );
            if (isRestricted)
                return denyField(
                    `extensions.${extId}`,
                    `Delegated ${opLabel} cannot clear disabled extension "${extId}".`,
                );
            continue;
        }
        if (!Input.isRecord(toggle)) {
            return invalidField(
                `extensions.${extId}`,
                `Instance ${opLabel} extensions.${extId} must be an object${allowNull ? " or null" : ""}.`,
            );
        }
        for (const key of Object.keys(toggle)) {
            if (toggle[key] !== undefined && key !== "enabled") {
                return invalidField(
                    `extensions.${extId}.${key}`,
                    `Unknown delegated extension toggle field "${key}".`,
                );
            }
        }
        if (toggle.enabled === true && isRestricted) {
            return denyField(
                `extensions.${extId}`,
                `Delegated ${opLabel} cannot enable disabled extension "${extId}".`,
            );
        }
    }
    return undefined;
}

export function validateDelegatedInstanceCreate(
    draft: unknown,
    entryInstance: string | undefined,
    policy: DelegatedInstancePolicy,
): DelegatedValidationViolation | undefined {
    if (!Input.isRecord(draft)) {
        return invalidField("draft", "Instance create draft must be an object.");
    }
    const forbidden = checkAllowedKeys(draft, DELEGATED_CREATE_FIELDS, "", "create");
    if (forbidden) return forbidden;
    const label = entryInstance ?? "entry";

    if (draft.provider !== undefined) {
        const provider = typeof draft.provider === "string" ? draft.provider.trim() : "";
        if (!DELEGATED_CREATE_PROVIDERS.has(provider)) {
            return denyField(
                "provider",
                `Delegated create only permits providers "local", "docker", or "podman".`,
            );
        }
    }
    if (draft.container !== undefined) {
        if (!Input.isRecord(draft.container)) {
            return invalidField("container", "Instance create container must be an object.");
        }
        const badContainerKey = checkAllowedKeys(
            draft.container,
            DELEGATED_CREATE_CONTAINER_FIELDS,
            "container",
            "create",
        );
        if (badContainerKey) return badContainerKey;
        const mode = typeof draft.container.mode === "string" ? draft.container.mode.trim() : "";
        if (!DELEGATED_CREATE_CONTAINER_MODES.has(mode)) {
            return denyField(
                "container.mode",
                `Delegated create only permits container modes "preset" or "existingImage".`,
            );
        }
    }

    let requestedMode: InstanceSecurityMode | undefined;
    if (draft.security !== undefined) {
        if (!Input.isRecord(draft.security)) {
            return invalidField("security", "Instance create security must be an object.");
        }
        const badSecKey = checkAllowedKeys(
            draft.security,
            SECURITY_FIELDS,
            "security",
            "create",
            "invalidTarget",
        );
        if (badSecKey) return badSecKey;
        if (draft.security.mode !== undefined) {
            const parsedMode = validateSecurityModeValue(draft.security.mode);
            if (typeof parsedMode !== "string") return parsedMode;
            requestedMode = parsedMode;
        }
    }
    const secViolation = validateDelegatedInstanceSecurity(draft.security, label, policy);
    if (secViolation) return secViolation;
    if (policy.securityMode === "workspace" && requestedMode !== "workspace") {
        return denyField(
            "security.mode",
            `Delegated create from "${label}" cannot widen security.mode beyond "workspace".`,
        );
    }

    if (draft.mcp !== undefined) {
        const mcpViolation = validateMcpSection(
            draft.mcp,
            DELEGATED_CREATE_MCP_FIELDS,
            policy.mcpAuthMode ?? "none",
            "create",
            policy.mcpOAuthRequiredScopes,
        );
        if (mcpViolation) return mcpViolation;
    }
    if (draft.extensions !== undefined) {
        const extViolation = validateExtensionsSection(
            draft.extensions,
            new Set(policy.disabledExtensions ?? []),
            false,
            "create",
        );
        if (extViolation) return extViolation;
    }
    return undefined;
}

export function applyDelegatedCreateDefaults<T>(draft: T, policy: DelegatedInstancePolicy): T {
    if (!Input.isRecord(draft)) return draft;
    const disabled = policy.disabledExtensions;
    const requiredScopes = (policy.mcpOAuthRequiredScopes ?? [])
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    let next: Record<string, unknown> | undefined;
    if (disabled !== undefined && disabled.length > 0) {
        const existing = Input.isRecord(draft.extensions) ? draft.extensions : {};
        const nextExtensions: Record<string, unknown> = { ...existing };
        for (const extId of disabled) {
            nextExtensions[extId] = { enabled: false };
        }
        next = { ...draft, extensions: nextExtensions };
    }
    if (requiredScopes.length > 0) {
        const current = next ?? draft;
        if (Input.isRecord(current.mcp) && Input.isRecord(current.mcp.oauth2)) {
            if (current.mcp.oauth2.requiredScopes === undefined) {
                next = {
                    ...current,
                    mcp: {
                        ...current.mcp,
                        oauth2: {
                            ...current.mcp.oauth2,
                            requiredScopes: [...requiredScopes],
                        },
                    },
                };
            }
        }
    }
    return (next ?? draft) as T;
}

export function validateDelegatedInstanceUpdate(
    patch: unknown,
    options: {
        readonly entryDisabledExtensions?: readonly string[];
        readonly entryInstance?: string;
        readonly policy: DelegatedInstancePolicy;
        readonly targetConfig?: Pick<ControlInstanceConfig, "extensions" | "mcp" | "security">;
        readonly targetDisabledExtensions?: readonly string[];
    },
): DelegatedValidationViolation | undefined {
    if (!Input.isRecord(patch)) {
        return invalidField("patch", "Instance update patch must be an object.");
    }
    const forbidden = checkAllowedKeys(patch, DELEGATED_UPDATE_FIELDS, "", "update");
    if (forbidden) return forbidden;

    const { policy, targetConfig } = options;
    const label = options.entryInstance ?? "entry";

    if (patch.enabled !== undefined) {
        if (typeof patch.enabled !== "boolean") {
            return invalidField("enabled", "Instance patch enabled must be a boolean.");
        }
        const requiredOp: ControlInstanceAdminOperation = patch.enabled ? "enable" : "disable";
        const allowed =
            policy.controlInstances.includes(requiredOp) ||
            (policy.controlInstances as readonly string[]).includes("*");
        if (!allowed) {
            return denyField(
                "enabled",
                `Delegated update cannot set enabled=${String(patch.enabled)} without "${requiredOp}" permission on ${label}.`,
            );
        }
    }

    if (patch.security !== undefined) {
        if (!Input.isRecord(patch.security)) {
            return invalidField("security", "Instance patch security must be an object.");
        }
        const badSecKey = checkAllowedKeys(
            patch.security,
            SECURITY_FIELDS,
            "security",
            "update",
            "invalidTarget",
        );
        if (badSecKey) return badSecKey;
        if (patch.security.mode !== undefined) {
            const parsedMode = validateSecurityModeValue(patch.security.mode);
            if (typeof parsedMode !== "string") return parsedMode;
            const currentMode: InstanceSecurityMode = targetConfig?.security.mode ?? "workspace";
            if (
                parsedMode === "disabled" &&
                (currentMode !== "disabled" || policy.securityMode === "workspace")
            ) {
                return denyField(
                    "security.mode",
                    `Delegated update cannot widen security.mode from "${currentMode}" to "disabled".`,
                );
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
        } else if (
            Input.isRecord(patch.security.control) &&
            Object.keys(patch.security.control).every((key) => key === "instances") &&
            patch.security.control.instances === null
        ) {
            mergedControl = undefined;
        } else if (
            Input.isRecord(patch.security.control) &&
            Object.keys(patch.security.control).every((key) => key === "instances") &&
            patch.security.control.instances === undefined
        ) {
            mergedControl = targetConfig?.security.control;
        } else {
            mergedControl = patch.security.control;
        }
        const securityViolation = validateDelegatedInstanceSecurity(
            {
                ...(mergedControl === undefined ? {} : { control: mergedControl }),
                ...(mergedRemote === undefined ? {} : { remote: mergedRemote }),
            },
            label,
            policy,
        );
        if (securityViolation) return securityViolation;
    }

    if (patch.mcp !== undefined) {
        const mcpViolation = validateMcpSection(
            patch.mcp,
            DELEGATED_UPDATE_MCP_FIELDS,
            targetConfig?.mcp.auth.mode ?? policy.mcpAuthMode ?? "oauth2",
            "update",
            policy.mcpOAuthRequiredScopes,
        );
        if (mcpViolation) return mcpViolation;
    }

    if (patch.extensions !== undefined) {
        const restricted = new Set<string>([
            ...listDisabledInstanceExtensions(targetConfig?.extensions),
            ...(options.targetDisabledExtensions ?? []),
            ...(options.entryDisabledExtensions ?? []),
            ...(policy.disabledExtensions ?? []),
        ]);
        const extViolation = validateExtensionsSection(
            patch.extensions,
            restricted,
            true,
            "update",
        );
        if (extViolation) return extViolation;
    }
    return undefined;
}

export function assertDelegatedInstanceManageAuthorized(input: {
    readonly arg?: { readonly draft?: unknown; readonly targetName?: string };
    readonly isInstanceMasked?: (ctxId: string, instance: string) => boolean;
    readonly op: InstanceManageOperation;
    readonly resolveInstancePolicy?: (entryInstance: string) => DelegatedInstancePolicy | undefined;
    readonly scope: InstanceManageScope | undefined;
}): void {
    const { arg, isInstanceMasked, op, resolveInstancePolicy, scope } = input;
    if (scope === undefined) {
        throw new Error(`instanceManage.${op} requires an active authorized invocation.`);
    }
    if (scope.localOwner) return;
    const entryInstance = scope.entryInstance ?? scope.instance;
    const entryPolicy =
        entryInstance === undefined ? undefined : resolveInstancePolicy?.(entryInstance);
    if (entryInstance === undefined || entryPolicy === undefined) {
        throw new Error(`instanceManage.${op} is not authorized in this space.`);
    }
    if (op === "create" || op === "createSchema" || op === "validateCreate") {
        if (!entryPolicy.controlInstances.includes("create")) {
            throw new Error(`Instance administration (create) is not mounted on ${entryInstance}.`);
        }
        if (arg?.draft !== undefined) {
            const violation = validateDelegatedInstanceCreate(
                arg.draft,
                entryInstance,
                entryPolicy,
            );
            if (violation !== undefined) throw new Error(violation.message);
        }
        return;
    }
    const requiredOp: ControlInstanceAdminOperation =
        op === "start" ? "enable" : op === "stop" ? "disable" : op;
    if (!entryPolicy.controlInstances.includes(requiredOp)) {
        throw new Error(`Instance administration (${op}) is not mounted on ${entryInstance}.`);
    }
    const target = arg?.targetName;
    if (target !== undefined) {
        if (!isRemoteInstanceAllowed(entryInstance, target, entryPolicy.remoteAcl)) {
            throw new Error(`Target instance ${target} is not accessible from ${entryInstance}.`);
        }
        if (scope.ctxId !== undefined && isInstanceMasked?.(scope.ctxId, target) === true) {
            throw new Error(`Instance ${target} is masked in this Context.`);
        }
    }
}
