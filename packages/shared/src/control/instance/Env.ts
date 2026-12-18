import { createRemoteError } from "../../transport/Error.js";
import { controlErrorCodes } from "../../types/Error.js";
import { asInstanceName } from "../../types/Instance.js";
import { normalizeWorkspaceEnvKeyPath } from "../../client/Path.js";

export const WORKSPACE_ENV_VERSION = 1 as const;

export interface WorkspaceEnvTarget {
    readonly description?: string;
    readonly instance: string;
    readonly workspace: string;
}

export interface WorkspaceEnvDocument {
    readonly description?: string;
    readonly environments: readonly WorkspaceEnvTarget[];
    readonly instance: string;
    readonly version: typeof WORKSPACE_ENV_VERSION;
    readonly workspace: string;
}

export interface WorkspaceEnvRecord extends WorkspaceEnvDocument {
    readonly filePath: string;
    readonly key: string;
}

export interface WorkspaceEnvLookupInput {
    readonly instance: string;
    readonly workspace: string;
}

export interface WorkspaceEnvSetInput {
    readonly description?: string | null;
    readonly environments: readonly WorkspaceEnvTarget[];
    readonly instance: string;
    readonly workspace: string;
}

export interface WorkspaceEnvUnsetInput {
    readonly instance: string;
    readonly targetInstance: string;
    readonly workspace: string;
}

export interface WorkspaceEnvValidationIssue {
    readonly code: string;
    readonly instance?: string;
    readonly message: string;
}

export interface WorkspaceEnvValidationResult {
    readonly issues: readonly WorkspaceEnvValidationIssue[];
    readonly ok: boolean;
    readonly record?: WorkspaceEnvRecord;
}

export function isAbsoluteWorkspaceEnvPath(value: string): boolean {
    const trimmed = value.trim();
    if (trimmed.length === 0) return false;
    if (trimmed.startsWith("/")) return true;
    return /^[A-Za-z]:[\\/]/u.test(trimmed);
}

export function normalizeWorkspaceEnvPath(value: string, field = "workspace"): string {
    const trimmed = value.trim();
    if (!isAbsoluteWorkspaceEnvPath(trimmed)) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: `${field} must be an absolute path on the target Worker.`,
            retryable: false,
        });
    }
    return normalizeWorkspaceEnvKeyPath(trimmed);
}

export function normalizeWorkspaceEnvDescription(
    value: unknown,
    field = "description",
): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: `${field} must be a string.`,
            retryable: false,
        });
    }
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed;
}

export function parseWorkspaceEnvDocument(input: unknown): WorkspaceEnvDocument {
    const record = asObject(input, "Workspace environment document must be a table/object.");
    assertAllowedKeys(
        record,
        ["version", "instance", "workspace", "description", "environments"],
        "workspace environment",
    );
    if (record.version !== WORKSPACE_ENV_VERSION) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: `Workspace environment version must be ${WORKSPACE_ENV_VERSION}.`,
            retryable: false,
        });
    }
    const instance = parseInstanceField(record.instance, "instance");
    const workspace = parseWorkspaceField(record.workspace, "workspace");
    const description = normalizeWorkspaceEnvDescription(record.description, "description");
    const rawTargets = record.environments;
    if (!Array.isArray(rawTargets)) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message:
                "environments must be an array of { instance, workspace, description? } entries.",
            retryable: false,
        });
    }
    const seen = new Set<string>([instance]);
    const environments: WorkspaceEnvTarget[] = [];
    for (let index = 0; index < rawTargets.length; index += 1) {
        const entry = asObject(rawTargets[index], `environments[${index}] must be a table/object.`);
        assertAllowedKeys(
            entry,
            ["instance", "workspace", "description"],
            `environments[${index}]`,
        );
        const targetInstance = parseInstanceField(
            entry.instance,
            `environments[${index}].instance`,
        );
        if (targetInstance === instance) {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: `environments[${index}].instance cannot duplicate the entry instance ${instance}.`,
                retryable: false,
            });
        }
        if (seen.has(targetInstance)) {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: `Duplicate target instance ${targetInstance} in environments.`,
                retryable: false,
            });
        }
        seen.add(targetInstance);
        const targetWorkspace = parseWorkspaceField(
            entry.workspace,
            `environments[${index}].workspace`,
        );
        const targetDescription = normalizeWorkspaceEnvDescription(
            entry.description,
            `environments[${index}].description`,
        );
        environments.push({
            ...(targetDescription === undefined ? {} : { description: targetDescription }),
            instance: targetInstance,
            workspace: targetWorkspace,
        });
    }
    environments.sort((left, right) => left.instance.localeCompare(right.instance));
    return {
        ...(description === undefined ? {} : { description }),
        environments,
        instance,
        version: WORKSPACE_ENV_VERSION,
        workspace,
    };
}

/**
 * Projects all peer machine bindings relative to a given (currentInstance, currentWorkspace),
 * supporting both direct anchor lookup and reverse lookup from any member entry.
 */
export function resolveWorkspaceEnvPeers(
    document: WorkspaceEnvDocument,
    currentInstance: string,
    currentWorkspace: string,
): WorkspaceEnvTarget[] {
    const normalizedCurrent = normalizeWorkspaceEnvKeyPath(currentWorkspace);
    const members: WorkspaceEnvTarget[] = [
        {
            ...(document.description === undefined ? {} : { description: document.description }),
            instance: document.instance,
            workspace: document.workspace,
        },
        ...document.environments,
    ];
    const matched = members.some(
        (member) =>
            member.instance === currentInstance &&
            normalizeWorkspaceEnvKeyPath(member.workspace) === normalizedCurrent,
    );
    if (!matched) return [];
    return members
        .filter((member) => member.instance !== currentInstance)
        .sort((left, right) => left.instance.localeCompare(right.instance));
}

function asObject(value: unknown, message: string): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message,
            retryable: false,
        });
    }
    return value as Record<string, unknown>;
}

function assertAllowedKeys(
    record: Record<string, unknown>,
    allowed: readonly string[],
    scope: string,
): void {
    const allowedSet = new Set(allowed);
    for (const key of Object.keys(record)) {
        if (!allowedSet.has(key)) {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: `Unknown field ${JSON.stringify(key)} in ${scope}.`,
                retryable: false,
            });
        }
    }
}

function parseInstanceField(value: unknown, field: string): string {
    if (typeof value !== "string" || value.trim().length === 0) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: `${field} must be a non-empty instance name.`,
            retryable: false,
        });
    }
    try {
        return asInstanceName(value.trim());
    } catch (error) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: `${field}: ${error instanceof Error ? error.message : String(error)}`,
            retryable: false,
        });
    }
}

function parseWorkspaceField(value: unknown, field: string): string {
    if (typeof value !== "string") {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: `${field} must be an absolute path string.`,
            retryable: false,
        });
    }
    return normalizeWorkspaceEnvPath(value, field);
}
