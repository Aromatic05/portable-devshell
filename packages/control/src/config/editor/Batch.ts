import {
    applyConfigControlPatch,
    applyConfigMcpPatch,
    applyConfigWebPatch,
    normalizeConfigGlobalDraft,
    type ConfigBatchUpdateRequest,
    type ConfigUpdateInstanceRequest,
    type ControlConfig,
    type JsonValue,
} from "@portable-devshell/shared";
import type { ConfigEngine } from "../engine/index.js";
import type { ConfigRuntimeChangeSet } from "../engine/Api.js";
import type { ConfigApplyChange } from "../engine/Result.js";
import { coupledRuntimeChanges } from "../engine/index.js";

interface ConfigBatchCleanupStatus {
    cleanupPending: boolean;
    cleanupWarnings?: string[];
}

export interface ConfigBatchInstancePlan {
    readonly authChanged: boolean;
    readonly instance: ControlConfig["instances"][number];
    readonly target: string;
    apply(): Promise<void>;
    assertReady(): void;
    cleanup(): Promise<ConfigBatchCleanupStatus>;
    prepare(): void;
    reserve(): Promise<() => void>;
    rollback(): Promise<void>;
}

export interface ConfigBatchInstancePort {
    createPlan(
        request: ConfigUpdateInstanceRequest,
        currentConfig: ControlConfig,
    ): Promise<ConfigBatchInstancePlan>;
}

export class ConfigBatchEditor {
    readonly #engine: ConfigEngine;
    readonly #instances?: ConfigBatchInstancePort;

    constructor(engine: ConfigEngine, instances?: ConfigBatchInstancePort) {
        this.#engine = engine;
        this.#instances = instances;
    }

    async updateConfig(request: ConfigBatchUpdateRequest): Promise<JsonValue> {
        const committed = await this.#engine.runExclusive(() => this.#updateConfig(request));
        if (committed.cleanup === undefined) return committed.result;
        const cleanup = await committed.cleanup();
        return { ...(committed.result as Record<string, JsonValue>), ...cleanup };
    }

    async #updateConfig(request: ConfigBatchUpdateRequest): Promise<{
        result: JsonValue;
        cleanup?: () => Promise<ConfigBatchCleanupStatus>;
    }> {
        if (request.control !== undefined) this.#engine.requireDomain("control");
        if (request.mcp !== undefined) this.#engine.requireDomain("mcp");
        if (request.network !== undefined) this.#engine.requireDomain("network");
        if (request.web !== undefined) this.#engine.requireDomain("web");
        const currentConfig = this.#engine.current;
        const plan =
            request.instance === undefined
                ? undefined
                : await (() => {
                      if (this.#instances === undefined) {
                          throw new Error("Instance Config updates are not available.");
                      }
                      return this.#instances.createPlan(request.instance, currentConfig);
                  })();
        plan?.assertReady();

        const mergedNetwork =
            request.network === undefined
                ? currentConfig.network
                : { ...(currentConfig.network ?? {}), ...request.network };
        const global = this.#engine.readInput(() =>
            normalizeConfigGlobalDraft({
                control: applyConfigControlPatch(currentConfig.control, request.control ?? {}),
                mcp: applyConfigMcpPatch(currentConfig.mcp, request.mcp ?? {}),
                ...(mergedNetwork === undefined ? {} : { network: mergedNetwork }),
                web: applyConfigWebPatch(currentConfig.web, request.web ?? {}),
            }),
        );
        const nextConfig: ControlConfig = {
            ...currentConfig,
            control: global.control,
            instances:
                plan === undefined
                    ? currentConfig.instances
                    : currentConfig.instances.map((entry) =>
                          entry.name === plan.target ? plan.instance : entry,
                      ),
            mcp: global.mcp,
            ...(global.network === undefined ? {} : { network: global.network }),
            web: global.web,
        };
        const changes = [
            ...(request.control === undefined
                ? []
                : [{ kind: "control.updated" as const, target: "control" }]),
            ...(plan === undefined
                ? []
                : [{ kind: "instance.updated" as const, target: plan.target }]),
            ...(request.mcp === undefined
                ? []
                : [{ kind: "mcp.endpoint.updated" as const, target: "mcp" }]),
            ...(request.network === undefined
                ? []
                : [{ kind: "network.updated" as const, target: "network" }]),
            ...(request.web === undefined ? [] : [{ kind: "web.updated" as const, target: "web" }]),
        ];
        return await this.#commit(
            currentConfig,
            nextConfig,
            changes,
            {
                instanceAuth: plan?.authChanged ?? false,
                mcp: request.mcp !== undefined,
                network: request.network !== undefined,
                web: request.web !== undefined,
            },
            request.mcp !== undefined || request.network !== undefined || request.web !== undefined,
            plan,
        );
    }

    async #commit(
        previous: ControlConfig,
        next: ControlConfig,
        changes: readonly ConfigApplyChange[],
        requestedRuntimeChanges: ConfigRuntimeChangeSet,
        preflight = true,
        plan?: ConfigBatchInstancePlan,
    ): Promise<{
        result: JsonValue;
        cleanup?: () => Promise<ConfigBatchCleanupStatus>;
    }> {
        const runtimeChanges = coupledRuntimeChanges(previous, next, requestedRuntimeChanges);
        if (plan === undefined) {
            return {
                result: await this.#engine.commit(
                    previous,
                    next,
                    changes,
                    runtimeChanges,
                    preflight,
                ),
            };
        }
        const validated = this.#engine.validateConfig(next);
        if (preflight) await this.#engine.preflight(previous, validated);
        // The reservation covers the short commit and the following cleanup.
        // A failed preparation releases it via the rollback path below.
        const release = await plan.reserve();
        let hotApplied = false;
        try {
            plan.prepare();
            await this.#engine.persist(validated);
            hotApplied = await this.#engine.applyRuntimeOrRestore(
                previous,
                validated,
                runtimeChanges,
            );
            await plan.apply();
        } catch (error) {
            const failures: unknown[] = [error];
            if (hotApplied) {
                await this.#engine
                    .rollbackRuntime(validated, previous, runtimeChanges)
                    .catch((rollbackError) => failures.push(rollbackError));
            }
            if (this.#engine.current !== previous) {
                await this.#engine
                    .persist(previous)
                    .catch((rollbackError) => failures.push(rollbackError));
            }
            await plan.rollback().catch((rollbackError) => failures.push(rollbackError));
            release();
            if (failures.length === 1) throw error;
            throw new AggregateError(
                failures,
                "Configuration batch update failed and rollback was incomplete.",
            );
        }
        return {
            result: this.#engine.finalizeApplyResult(previous, validated, changes, hotApplied),
            cleanup: async () => {
                try {
                    return await plan.cleanup();
                } finally {
                    release();
                }
            },
        };
    }
}
