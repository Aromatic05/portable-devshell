import type { InstanceRegistry } from "../../Registry.js";
import {
    createRemoteError,
    controlErrorCodes,
    type ControlConfig,
    type ControlInstanceConfig,
    type InstanceCreateResult,
    type InstanceCreateSchema,
    type InstanceCreateSummary,
    type JsonValue,
} from "@portable-devshell/shared";

import type { Instance } from "@portable-devshell/core";
import {
    discoverSshConfigHosts,
    normalizeInstanceCreateDraft,
    resolveInstanceCreateSchema,
    summarizeInstanceCreate,
} from "./Config.js";
import type { InstanceMcpRuntimePort } from "../../Api.js";
import type { ObjectRegistry } from "../../../object/Api.js";
import type { ConfigEngine } from "../../../config/engine/index.js";

export interface InstanceCreateCoordinatorOptions {
    assertCleanupSettled?: (instance: string, reconcile?: boolean) => Promise<void>;
    createRuntimeInstance(config: ControlConfig["instances"][number]): Instance;
    engine: ConfigEngine;
    finalizeRuntimeInstance(descriptor: Instance): Promise<void>;
    objectRegistry: ObjectRegistry;
    instanceRegistry: InstanceRegistry;
    platform?: NodeJS.Platform;
    mcp?: InstanceMcpRuntimePort;
    sshHosts?: () => readonly string[];
}

export class InstanceCreateCoordinator {
    readonly #options: InstanceCreateCoordinatorOptions;

    constructor(options: InstanceCreateCoordinatorOptions) {
        this.#options = options;
    }

    getSchema(): InstanceCreateSchema {
        const hasLocal = this.#options.engine.current.instances.some(
            (instance) => instance.provider === "local",
        );
        return resolveInstanceCreateSchema({
            hasLocal,
            platform: this.#options.platform ?? process.platform,
            sshHosts: (this.#options.sshHosts ?? discoverSshConfigHosts)(),
        });
    }

    validateDraft(params: JsonValue | undefined): InstanceCreateSummary {
        // Assign an ephemeral UUIDv4 for semantic validation (never persisted or
        // returned in summary) so pre-validation matches createInstance semantics
        // instead of deriving a legacy:<name> fallback UUID.
        const normalized = normalizeInstanceCreateDraft(
            params,
            this.#options.platform ?? process.platform,
            { assignId: true },
        );
        this.#validateMergedConfig(normalized);
        return summarizeInstanceCreate(normalized);
    }

    async createInstance(
        params: JsonValue | undefined,
        inviteReservation?: string,
    ): Promise<InstanceCreateResult> {
        const normalized = normalizeInstanceCreateDraft(
            params,
            this.#options.platform ?? process.platform,
            { assignId: true },
        );
        if (inviteReservation !== undefined) {
            if (normalized.provider !== "reverse")
                throw new Error("Invite enrollment requires a Reverse Instance.");
            normalized.reverseInviteReservation = inviteReservation;
        }
        // Historical cleanup may need an unavailable remote Worker. Resolve
        // it before acquiring the global config mutation lock.
        await this.#options.assertCleanupSettled?.(normalized.name);
        return await this.#options.engine.runExclusive(
            async () => await this.#createNormalized(normalized),
        );
    }
    async #createNormalized(normalized: ControlInstanceConfig): Promise<InstanceCreateResult> {
        const { engine, instanceRegistry, mcp, objectRegistry } = this.#options;
        // Revalidate under the lock without retrying remote cleanup there.
        await this.#options.assertCleanupSettled?.(normalized.name, false);
        const previousConfig = engine.current;
        const nextConfig = this.#validateMergedConfig(normalized);
        const descriptor = normalized.enabled
            ? this.#options.createRuntimeInstance(normalized)
            : undefined;
        let persisted = false;

        try {
            await engine.persist(nextConfig);
            persisted = true;

            if (!normalized.enabled || descriptor === undefined) {
                engine.publishCommittedChange(previousConfig, nextConfig);
                return {
                    enabled: false,
                    mcpPath: normalized.mcp.enabled ? normalized.mcp.path : undefined,
                    name: normalized.name,
                };
            }

            instanceRegistry.add(descriptor);
            objectRegistry.notify("instance", "registry");
            if (nextConfig.mcp.enabled && normalized.mcp.enabled) {
                mcp?.registerInstance(normalized.name, normalized.mcp.auth);
            }
            engine.publishCommittedChange(previousConfig, nextConfig);

            return {
                enabled: true,
                mcpPath: normalized.mcp.enabled ? normalized.mcp.path : undefined,
                name: normalized.name,
            };
        } catch (error) {
            const failures: unknown[] = [error];
            try {
                mcp?.unregisterInstance(normalized.name);
            } catch (cleanupError) {
                failures.push(cleanupError);
            }
            const current = instanceRegistry.get(normalized.name);
            if (descriptor !== undefined) {
                if (current === descriptor) {
                    await instanceRegistry
                        .remove(normalized.name, descriptor)
                        .catch((cleanupError) => failures.push(cleanupError));
                } else {
                    await descriptor.retire().catch((cleanupError) => failures.push(cleanupError));
                }
                await this.#options
                    .finalizeRuntimeInstance(descriptor)
                    .catch((cleanupError) => failures.push(cleanupError));
            } else if (current !== undefined) {
                await instanceRegistry
                    .remove(normalized.name, current)
                    .catch((cleanupError) => failures.push(cleanupError));
            }
            if (persisted) {
                await engine
                    .persist(previousConfig)
                    .catch((rollbackError) => failures.push(rollbackError));
            }
            if (current === descriptor && descriptor !== undefined) {
                objectRegistry.notify("instance", "registry");
            }
            if (failures.length === 1) throw error;
            throw new AggregateError(
                failures,
                `Instance ${normalized.name} creation failed and rollback was incomplete.`,
            );
        }
    }

    #validateMergedConfig(instance: ControlInstanceConfig): ControlConfig {
        const currentConfig = this.#options.engine.current;
        if (currentConfig.instances.some((entry) => entry.name === instance.name)) {
            throw createRemoteError({
                code: controlErrorCodes.instanceAlreadyExists,
                details: { instance: instance.name },
                message: `Instance ${instance.name} already exists.`,
                retryable: false,
            });
        }

        try {
            return this.#options.engine.validateConfig({
                ...currentConfig,
                instances: [...currentConfig.instances, instance],
            });
        } catch (error) {
            throw toConfigInvalidError(error);
        }
    }
}

function toConfigInvalidError(error: unknown): Error {
    const structured =
        typeof error === "object" &&
        error !== null &&
        typeof (error as { message?: unknown }).message === "string"
            ? (error as { details?: JsonValue; message: string })
            : undefined;
    return createRemoteError({
        code: controlErrorCodes.configInvalid,
        cause: error,
        ...(structured?.details === undefined ? {} : { details: structured.details }),
        message: structured?.message ?? (error instanceof Error ? error.message : String(error)),
        retryable: false,
    });
}
