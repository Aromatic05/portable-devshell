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

const scopeStorage = new AsyncLocalStorage<InstanceManageScope>();
export const runWithInstanceManageScope = <T>(s: InstanceManageScope | undefined, fn: () => T) =>
    s === undefined ? fn() : scopeStorage.run(s, fn);
export const currentInstanceManageScope = () => scopeStorage.getStore();

export const readInstanceRemoteAcl = (instances: RemoteInstanceAclLookup, entry: string) => {
    const rt = instances.get(entry);
    return rt === undefined ? [] : resolveRemoteInstanceAcl(rt.config.remoteAcl);
};
export const isEntryInstanceRemoteEnabled = (instances: RemoteInstanceAclLookup, entry: string) =>
    hasRemoteInstanceAccess(readInstanceRemoteAcl(instances, entry));
export const isEntryInstanceAllowedTarget = (
    instances: RemoteInstanceAclLookup,
    entry: string,
    target: string,
) => isRemoteInstanceAllowed(entry, target, readInstanceRemoteAcl(instances, entry));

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

export const filterAllowedRemoteInstances = <T extends { readonly name: string }>(
    instances: RemoteInstanceAclLookup,
    entry: string,
    candidates: readonly T[],
) => {
    const acl = readInstanceRemoteAcl(instances, entry);
    return candidates.filter((c) => isRemoteInstanceAllowed(entry, c.name, acl));
};

export function createInstanceAccessors(
    instances: RemoteInstanceAclLookup,
    config?: () => ControlConfig,
) {
    const findConfigured = (name: string) => config?.().instances.find((i) => i.name === name);
    return {
        findConfigured,
        isExtensionEnabled: config
            ? (name: string, extId: string) => {
                  const cfg = findConfigured(name);
                  return cfg ? isInstanceExtensionEnabled(cfg.extensions, extId) : true;
              }
            : undefined,
        resolveInstanceId: (name: string) => {
            const rt = instances.get(name);
            if (rt?.config?.id !== undefined) return rt.config.id;
            const cfg = findConfigured(name);
            return cfg ? resolveEffectiveInstanceId(cfg) : undefined;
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
    if (input.configured) {
        return input.configured.enabled
            ? resolveInstanceControlPermissions(input.configured.security)
            : [];
    }
    if (input.runtime) {
        return (
            input.runtime.config.controlInstances ??
            resolveInstanceControlPermissions({ remote: input.runtime.config.remoteAcl })
        );
    }
    if (input.fallbackMounts)
        return input.fallbackMounts as readonly ControlInstanceAdminOperation[];
    return input.remoteAcl ? resolveInstanceControlPermissions({ remote: input.remoteAcl }) : [];
}

export function buildDelegatedInstancePolicy(input: {
    readonly controlInstances: readonly ControlInstanceAdminOperation[];
    readonly entryConfig?: Pick<ControlInstanceConfig, "extensions" | "mcp" | "security">;
    readonly remoteAcl?: readonly string[];
    readonly runtimeDisabledExtensions?: readonly string[];
}): DelegatedInstancePolicy {
    const disabled = [
        ...listDisabledInstanceExtensions(input.entryConfig?.extensions),
        ...(input.runtimeDisabledExtensions ?? []),
    ];
    const scopes =
        input.entryConfig?.mcp.auth.mode === "oauth2"
            ? input.entryConfig.mcp.auth.oauth2.requiredScopes
            : undefined;
    return {
        controlInstances: input.controlInstances,
        ...(disabled.length ? { disabledExtensions: disabled } : {}),
        ...(input.entryConfig?.mcp.auth.mode
            ? { mcpAuthMode: input.entryConfig.mcp.auth.mode }
            : {}),
        ...(scopes?.length ? { mcpOAuthRequiredScopes: scopes } : {}),
        ...(input.remoteAcl ? { remoteAcl: input.remoteAcl } : {}),
        ...(input.entryConfig?.security.mode
            ? { securityMode: input.entryConfig.security.mode }
            : {}),
    };
}

const MCP_AUTH_RANK: Readonly<Record<InstanceMcpAuthMode, number>> = {
    none: 0,
    oauth2: 2,
    token: 1,
};
const setOf = (...items: readonly string[]) => new Set<string>(items);
const KEYS = {
    container: setOf("containerName", "image", "mode", "preset"),
    containerModes: setOf("existingImage", "preset"),
    create: setOf(
        "container",
        "description",
        "enabled",
        "extensions",
        "mcp",
        "name",
        "provider",
        "security",
        "tags",
    ),
    mcpCreate: setOf("auth", "enabled", "oauth2"),
    mcpOAuth2: setOf("documentationUrl", "requiredScopes", "resourceName"),
    mcpUpdate: setOf("auth"),
    providers: setOf("docker", "local", "podman"),
    security: setOf("control", "mode", "remote"),
    securityModes: new Set<InstanceSecurityMode>(["disabled", "workspace"]),
    update: setOf("description", "enabled", "extensions", "mcp", "security", "tags"),
} as const;

type Violation = DelegatedValidationViolation;
const fail = (code: Violation["code"], field: string, message: string): Violation => ({
    code,
    field,
    message,
});
const deny = (field: string, msg: string) => fail("ownerAccessDenied", field, msg);
const bad = (field: string, msg: string) => fail("invalidTarget", field, msg);
const trimList = (list?: readonly string[]) => (list ?? []).map((s) => s.trim()).filter(Boolean);
const trimmed = (v: unknown) => (typeof v === "string" ? v.trim() : "");

function checkKeys(
    rec: Record<string, unknown>,
    allowed: ReadonlySet<string>,
    prefix: string,
    op: string,
    code: Violation["code"] = "ownerAccessDenied",
): Violation | undefined {
    for (const k of Object.keys(rec)) {
        if (rec[k] === undefined || allowed.has(k)) continue;
        const field = prefix ? `${prefix}.${k}` : k;
        const msg =
            code === "ownerAccessDenied"
                ? `Delegated ${op} cannot set privileged field "${field}".`
                : `Unknown delegated ${op} field "${field}".`;
        return fail(code, field, msg);
    }
    return undefined;
}

export function validateDelegatedInstanceSecurity(
    security: unknown,
    entryInstance: string | undefined,
    policy: Pick<DelegatedInstancePolicy, "controlInstances" | "remoteAcl">,
): Violation | undefined {
    let parsed: ReturnType<typeof parseDelegatedInstanceSecurity>;
    try {
        parsed = parseDelegatedInstanceSecurity(security);
    } catch (err) {
        return bad(
            "security",
            err instanceof Error
                ? err.message
                : "Invalid delegated instance security configuration.",
        );
    }
    const label = entryInstance ?? "entry";
    if (!isRemoteAclSubsetOf(parsed.remote, policy.remoteAcl)) {
        return deny(
            "security.remote",
            `Created instance security.remote cannot exceed ${label}'s remote ACL.`,
        );
    }
    const child = {
        ...(parsed.controlInstances !== undefined
            ? { control: { instances: parsed.controlInstances } }
            : {}),
        ...(parsed.remote !== undefined ? { remote: parsed.remote } : {}),
    };
    const parent = {
        control: { instances: policy.controlInstances },
        ...(policy.remoteAcl !== undefined ? { remote: policy.remoteAcl } : {}),
    };
    return isInstanceControlPermissionsSubsetOf(child, parent)
        ? undefined
        : deny(
              "security.control.instances",
              `Created instance security.control.instances cannot exceed ${label}'s mounted instance administration permissions.`,
          );
}

function validateMcp(
    mcp: unknown,
    allowed: ReadonlySet<string>,
    minAuth: InstanceMcpAuthMode,
    op: string,
    minScopes?: readonly string[],
): Violation | undefined {
    if (!Input.isRecord(mcp)) return bad("mcp", `Instance ${op} mcp must be an object.`);
    const keyErr = checkKeys(mcp, allowed, "mcp", op);
    if (keyErr) return keyErr;
    if (mcp.auth !== undefined) {
        const raw = trimmed(mcp.auth);
        if (!Object.hasOwn(MCP_AUTH_RANK, raw)) {
            return bad("mcp.auth", 'mcp.auth must be "none", "token", or "oauth2".');
        }
        const next = raw as InstanceMcpAuthMode;
        if (MCP_AUTH_RANK[next] < MCP_AUTH_RANK[minAuth]) {
            return deny(
                "mcp.auth",
                `Delegated ${op} cannot weaken mcp.auth from "${minAuth}" to "${next}".`,
            );
        }
    }
    if (mcp.oauth2 === undefined) return undefined;
    if (!Input.isRecord(mcp.oauth2))
        return bad("mcp.oauth2", `Instance ${op} mcp.oauth2 must be an object.`);
    const oauthErr = checkKeys(mcp.oauth2, KEYS.mcpOAuth2, "mcp.oauth2", op);
    if (oauthErr || mcp.oauth2.requiredScopes === undefined) return oauthErr;
    const reqScopes = mcp.oauth2.requiredScopes;
    if (
        !Array.isArray(reqScopes) ||
        !reqScopes.every((s) => typeof s === "string" && s.trim().length > 0)
    ) {
        return bad(
            "mcp.oauth2.requiredScopes",
            "mcp.oauth2.requiredScopes must be an array of non-empty strings.",
        );
    }
    const childScopes = new Set((reqScopes as string[]).map((s) => s.trim()));
    const missing = trimList(minScopes).find((req) => !childScopes.has(req));
    return missing
        ? deny(
              "mcp.oauth2.requiredScopes",
              `Delegated ${op} cannot omit entry-required OAuth scope "${missing}".`,
          )
        : undefined;
}

function validateExtensions(
    ext: unknown,
    restricted: ReadonlySet<string>,
    allowNull: boolean,
    op: string,
): Violation | undefined {
    const orNull = allowNull ? " or null" : "";
    if (ext === null) {
        return !allowNull
            ? bad("extensions", `Instance ${op} extensions must be an object.`)
            : restricted.size > 0
              ? deny("extensions", `Delegated ${op} cannot clear disabled extensions.`)
              : undefined;
    }
    if (!Input.isRecord(ext))
        return bad("extensions", `Instance ${op} extensions must be an object${orNull}.`);
    for (const [id, toggle] of Object.entries(ext)) {
        if (toggle === undefined) continue;
        const locked = restricted.has(id);
        if (toggle === null) {
            if (!allowNull) return bad(`extensions.${id}`, `extensions.${id} must be an object.`);
            if (locked)
                return deny(
                    `extensions.${id}`,
                    `Delegated ${op} cannot clear disabled extension "${id}".`,
                );
            continue;
        }
        if (!Input.isRecord(toggle)) {
            return bad(
                `extensions.${id}`,
                `Instance ${op} extensions.${id} must be an object${orNull}.`,
            );
        }
        const extraKey = Object.keys(toggle).find(
            (k) => toggle[k] !== undefined && k !== "enabled",
        );
        if (extraKey) {
            return bad(
                `extensions.${id}.${extraKey}`,
                `Unknown delegated extension toggle field "${extraKey}".`,
            );
        }
        if (toggle.enabled === true && locked) {
            return deny(
                `extensions.${id}`,
                `Delegated ${op} cannot enable disabled extension "${id}".`,
            );
        }
    }
    return undefined;
}

function parseSecurity(
    raw: unknown,
    op: string,
    noun: string,
): { mode?: InstanceSecurityMode; rec: Record<string, unknown> } | Violation {
    if (!Input.isRecord(raw))
        return bad("security", `Instance ${noun} security must be an object.`);
    const err = checkKeys(raw, KEYS.security, "security", op, "invalidTarget");
    if (err) return err;
    if (raw.mode === undefined) return { rec: raw };
    const mode = trimmed(raw.mode) as InstanceSecurityMode;
    return KEYS.securityModes.has(mode)
        ? { mode, rec: raw }
        : bad("security.mode", 'security.mode must be "disabled" or "workspace".');
}

export function validateDelegatedInstanceCreate(
    draft: unknown,
    entryInstance: string | undefined,
    policy: DelegatedInstancePolicy,
): Violation | undefined {
    if (!Input.isRecord(draft)) return bad("draft", "Instance create draft must be an object.");
    const keyErr = checkKeys(draft, KEYS.create, "", "create");
    if (keyErr) return keyErr;
    const label = entryInstance ?? "entry";
    if (draft.provider !== undefined && !KEYS.providers.has(trimmed(draft.provider))) {
        return deny(
            "provider",
            'Delegated create only permits providers "local", "docker", or "podman".',
        );
    }
    if (draft.container !== undefined) {
        if (!Input.isRecord(draft.container))
            return bad("container", "Instance create container must be an object.");
        const cErr = checkKeys(draft.container, KEYS.container, "container", "create");
        if (cErr) return cErr;
        if (!KEYS.containerModes.has(trimmed(draft.container.mode))) {
            return deny(
                "container.mode",
                'Delegated create only permits container modes "preset" or "existingImage".',
            );
        }
    }
    let reqMode: InstanceSecurityMode | undefined;
    if (draft.security !== undefined) {
        const sec = parseSecurity(draft.security, "create", "create");
        if ("code" in sec) return sec;
        reqMode = sec.mode;
    }
    const secErr = validateDelegatedInstanceSecurity(draft.security, label, policy);
    if (secErr) return secErr;
    if (policy.securityMode === "workspace" && reqMode !== "workspace") {
        return deny(
            "security.mode",
            `Delegated create from "${label}" cannot widen security.mode beyond "workspace".`,
        );
    }
    if (draft.mcp !== undefined) {
        const err = validateMcp(
            draft.mcp,
            KEYS.mcpCreate,
            policy.mcpAuthMode ?? "none",
            "create",
            policy.mcpOAuthRequiredScopes,
        );
        if (err) return err;
    }
    if (draft.extensions !== undefined) {
        return validateExtensions(
            draft.extensions,
            new Set(policy.disabledExtensions ?? []),
            false,
            "create",
        );
    }
    return undefined;
}

export function applyDelegatedCreateDefaults<T>(draft: T, policy: DelegatedInstancePolicy): T {
    if (!Input.isRecord(draft)) return draft;
    let next: Record<string, unknown> | undefined;
    if (policy.disabledExtensions?.length) {
        const ext: Record<string, unknown> = {
            ...(Input.isRecord(draft.extensions) ? draft.extensions : {}),
        };
        for (const id of policy.disabledExtensions) ext[id] = { enabled: false };
        next = { ...draft, extensions: ext };
    }
    const scopes = trimList(policy.mcpOAuthRequiredScopes);
    const cur = next ?? draft;
    if (
        scopes.length &&
        Input.isRecord(cur.mcp) &&
        Input.isRecord(cur.mcp.oauth2) &&
        cur.mcp.oauth2.requiredScopes === undefined
    ) {
        next = {
            ...cur,
            mcp: { ...cur.mcp, oauth2: { ...cur.mcp.oauth2, requiredScopes: [...scopes] } },
        };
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
): Violation | undefined {
    if (!Input.isRecord(patch)) return bad("patch", "Instance update patch must be an object.");
    const keyErr = checkKeys(patch, KEYS.update, "", "update");
    if (keyErr) return keyErr;
    const { policy, targetConfig } = options;
    const label = options.entryInstance ?? "entry";

    if (patch.enabled !== undefined) {
        if (typeof patch.enabled !== "boolean")
            return bad("enabled", "Instance patch enabled must be a boolean.");
        const reqOp: ControlInstanceAdminOperation = patch.enabled ? "enable" : "disable";
        if (
            !policy.controlInstances.includes(reqOp) &&
            !(policy.controlInstances as readonly string[]).includes("*")
        ) {
            return deny(
                "enabled",
                `Delegated update cannot set enabled=${String(patch.enabled)} without "${reqOp}" permission on ${label}.`,
            );
        }
    }
    if (patch.security !== undefined) {
        const sec = parseSecurity(patch.security, "update", "patch");
        if ("code" in sec) return sec;
        const curMode: InstanceSecurityMode = targetConfig?.security.mode ?? "workspace";
        if (
            sec.mode === "disabled" &&
            (curMode !== "disabled" || policy.securityMode === "workspace")
        ) {
            return deny(
                "security.mode",
                `Delegated update cannot widen security.mode from "${curMode}" to "disabled".`,
            );
        }
        const rawCtrl = sec.rec.control;
        const onlyInst =
            Input.isRecord(rawCtrl) && Object.keys(rawCtrl).every((k) => k === "instances");
        const control =
            !("control" in sec.rec) ||
            rawCtrl === undefined ||
            (onlyInst && rawCtrl.instances === undefined)
                ? targetConfig?.security.control
                : rawCtrl === null || (onlyInst && rawCtrl.instances === null)
                  ? undefined
                  : rawCtrl;
        const remote =
            sec.rec.remote !== undefined ? sec.rec.remote : targetConfig?.security.remote;
        const secErr = validateDelegatedInstanceSecurity(
            {
                ...(control !== undefined ? { control } : {}),
                ...(remote !== undefined ? { remote } : {}),
            },
            label,
            policy,
        );
        if (secErr) return secErr;
    }
    if (patch.mcp !== undefined) {
        const mcpErr = validateMcp(
            patch.mcp,
            KEYS.mcpUpdate,
            targetConfig?.mcp.auth.mode ?? policy.mcpAuthMode ?? "oauth2",
            "update",
            policy.mcpOAuthRequiredScopes,
        );
        if (mcpErr) return mcpErr;
    }
    if (patch.extensions !== undefined) {
        const restricted = new Set<string>([
            ...listDisabledInstanceExtensions(targetConfig?.extensions),
            ...(options.targetDisabledExtensions ?? []),
            ...(options.entryDisabledExtensions ?? []),
            ...(policy.disabledExtensions ?? []),
        ]);
        return validateExtensions(patch.extensions, restricted, true, "update");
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
    if (!scope) throw new Error(`instanceManage.${op} requires an active authorized invocation.`);
    if (scope.localOwner) return;
    const entry = scope.entryInstance ?? scope.instance;
    const policy = entry ? resolveInstancePolicy?.(entry) : undefined;
    if (!entry || !policy) throw new Error(`instanceManage.${op} is not authorized in this space.`);
    if (op === "create" || op === "createSchema" || op === "validateCreate") {
        if (!policy.controlInstances.includes("create")) {
            throw new Error(`Instance administration (create) is not mounted on ${entry}.`);
        }
        if (arg?.draft !== undefined) {
            const v = validateDelegatedInstanceCreate(arg.draft, entry, policy);
            if (v) throw new Error(v.message);
        }
        return;
    }
    const reqOp: ControlInstanceAdminOperation =
        op === "start" ? "enable" : op === "stop" ? "disable" : op;
    if (!policy.controlInstances.includes(reqOp)) {
        throw new Error(`Instance administration (${op}) is not mounted on ${entry}.`);
    }
    const target = arg?.targetName;
    if (target !== undefined) {
        if (!isRemoteInstanceAllowed(entry, target, policy.remoteAcl)) {
            throw new Error(`Target instance ${target} is not accessible from ${entry}.`);
        }
        if (scope.ctxId !== undefined && isInstanceMasked?.(scope.ctxId, target) === true) {
            throw new Error(`Instance ${target} is masked in this Context.`);
        }
    }
}
