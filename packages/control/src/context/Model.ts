import type {
    ContextEnvironment,
    ContextExternalBinding,
    ContextEnvironmentCleanup,
    ContextRecord,
} from "@portable-devshell/shared";
import {
    createRemoteError,
    Input,
    runtimeErrorCodes,
    toRemoteErrorBody,
} from "@portable-devshell/shared";

import type { ObjectRegistry } from "../object/Api.js";

export const defaultContextTtlMs = 24 * 60 * 60 * 1_000;
export const defaultContextTerminalHistory = 256;

export interface ContextRemoteInstanceHandle {
    handle: string;
    instance: string;
}

export interface ContextStoredRecord extends ContextRecord {
    cleanupPending?: boolean;
    /** Immutable entry instance name latched at Context creation (never promoted on detach). */
    entryInstance?: string;
    retiredEnvironmentInstances?: string[];
    externalBindings?: ContextExternalBinding[];
    maskedInstances?: string[];
    pendingEnvironmentCleanup?: ContextEnvironmentCleanup[];
    remoteInstanceHandles?: ContextRemoteInstanceHandle[];
}

export interface ContextRegistryOptions {
    filePath?: string;
    idFactory?: () => string;
    maxTerminalContexts?: number;
    now?: () => number;
    objectRegistry?: ObjectRegistry;
    remoteAcl?: (entryInstance: string) => readonly string[];
    ttlMs?: number;
}

export function parseContextEnvironments(value: unknown): ContextEnvironment[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const environments: ContextEnvironment[] = [];
    const instances = new Set<string>();
    for (const candidate of value) {
        if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate))
            return undefined;
        const env = candidate as Partial<ContextEnvironment>;
        if (
            typeof env.instance !== "string" ||
            env.instance.length === 0 ||
            (env.workspace !== undefined && typeof env.workspace !== "string") ||
            (env.workspaceEnvEntry !== undefined &&
                (typeof env.workspaceEnvEntry !== "string" ||
                    env.workspaceEnvEntry.length === 0)) ||
            (env.temporaryDirectory !== undefined && typeof env.temporaryDirectory !== "string") ||
            instances.has(env.instance)
        )
            return undefined;
        instances.add(env.instance);
        environments.push(
            Input.compact({
                instance: env.instance,
                temporaryDirectory: env.temporaryDirectory,
                workspace: env.workspace,
                workspaceEnvEntry: env.workspaceEnvEntry,
            }),
        );
    }
    return environments;
}

export function rethrowReverseOffline(error: unknown): never {
    const body = toRemoteErrorBody(error);
    if (body?.code !== runtimeErrorCodes.reverseSelfManagedOffline) throw error;
    throw createRemoteError({
        code: runtimeErrorCodes.reverseSelfManagedOffline,
        details: body.details,
        message:
            "Reverse instance is offline. Inform the user that the remote device is unavailable and ask them to restore it before continuing.",
        retryable: true,
    });
}

export function leaseInstanceOrThrow(
    leaseInstance: (instance: string) => { release(): void },
    instance: string,
    suffix = "",
): { release(): void } {
    try {
        return leaseInstance(instance);
    } catch {
        throw createRemoteError({
            code: runtimeErrorCodes.instanceNotReady,
            details: { instance },
            message: `Instance ${instance} is unavailable.${suffix}`,
            retryable: false,
        });
    }
}
