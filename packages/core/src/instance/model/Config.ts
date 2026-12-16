import {
    listDisabledInstanceExtensions,
    resolveEffectiveInstanceId,
    resolveInstanceControlPermissions,
    resolveRemoteInstanceAcl,
    type ControlInstanceAdminOperation,
    type ControlInstanceConfig,
} from "@portable-devshell/shared";

export interface InstanceConfig {
    /** Mounted `/control/instances` operations delegated to Context spaces entering via this instance. */
    readonly controlInstances?: readonly ControlInstanceAdminOperation[];
    readonly createdAt?: string;
    readonly description?: string;
    /** Extensions explicitly disabled on this instance via `[extensions.<id>] enabled = false`. */
    readonly disabledExtensions?: readonly string[];
    readonly enabled: boolean;
    /** Stable persistent Instance UUID (or deterministic legacy fallback). */
    readonly id?: string;
    readonly mcpEnabled: boolean;
    readonly mcpPath: string;
    readonly inlineToolCalls?: boolean;
    readonly workspaceEnabled?: boolean;
    /** @deprecated Retired; installed and enabled extensions are trusted without per-instance allowlists. */
    readonly modelExtensions?: readonly string[];
    readonly name: string;
    readonly provider: ControlInstanceConfig["provider"];
    readonly remoteAcl?: readonly string[];
    readonly securityMode?: ControlInstanceConfig["security"]["mode"];
    readonly tags?: readonly string[];
}

export function toInstanceConfig(
    config: ControlInstanceConfig,
): InstanceConfig {
    const disabledExtensions = listDisabledInstanceExtensions(
        config.extensions,
    );
    return {
        controlInstances: [...resolveInstanceControlPermissions(config.security)],
        ...(config.createdAt === undefined
            ? {}
            : { createdAt: config.createdAt }),
        ...(config.description === undefined
            ? {}
            : { description: config.description }),
        ...(disabledExtensions.length === 0
            ? {}
            : { disabledExtensions }),
        enabled: config.enabled,
        id: resolveEffectiveInstanceId(config),
        mcpEnabled: config.mcp.enabled,
        mcpPath: config.mcp.path,
        inlineToolCalls: config.workspace.inlineToolCalls ?? false,
        workspaceEnabled: config.workspace.enabled,
        name: config.name,
        provider: config.provider,
        remoteAcl: [...resolveRemoteInstanceAcl(config.security.remote)],
        securityMode: config.security.mode,
        ...(config.tags === undefined || config.tags.length === 0
            ? {}
            : { tags: [...config.tags] }),
    };
}
