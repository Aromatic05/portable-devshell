import {
    toConfigView,
    type ControlConfig,
    type JsonValue,
    KeyedMutex,
} from "@portable-devshell/shared";

import { ControlConfigValidator, readConfigInput } from "./Validator.js";
import { buildApplyResult, type ConfigApplyChange } from "./Result.js";
import {
    ConfigRegistry,
    createCoreConfigRegistry,
    type ConfigDomainDefinition,
} from "../domain/Registry.js";
import { diffConfigPaths } from "../Path.js";
import {
    ControlConfigCommitUncertainError,
    ControlConfigCommittedCleanupError,
    ControlConfigCommittedDurabilityError,
} from "../store/index.js";
import type {
    ConfigEngineOptions,
    ConfigRuntimeChangeSet,
    ControlConfigMutationRunner,
} from "./Api.js";

export function coupledRuntimeChanges(
    previous: ControlConfig,
    next: ControlConfig,
    changes: ConfigRuntimeChangeSet,
): ConfigRuntimeChangeSet {
    if (!changes.mcp || changes.web) return changes;
    const oauth2Changed =
        diffConfigPaths(previous.mcp.oauth2, next.mcp.oauth2, "mcp.oauth2").length > 0;
    const webUsesOAuth2 = [previous, next].some(
        (config) => config.web.enabled && config.web.auth.mode === "oauth2",
    );
    return oauth2Changed && webUsesOAuth2 ? { ...changes, web: true } : changes;
}

export class ConfigEngine {
    readonly #options: ConfigEngineOptions;
    readonly #mutationRunner: ControlConfigMutationRunner;
    readonly #registry: ConfigRegistry;
    readonly #validator: ControlConfigValidator;
    #pendingReconciliation?: ControlConfigCommitUncertainError;
    #reconciling?: Promise<void>;
    #reconciliationTimer?: ReturnType<typeof setTimeout>;

    constructor(options: ConfigEngineOptions) {
        this.#options = options;
        const fallbackLock = options.mutationRunner ? undefined : new KeyedMutex();
        this.#mutationRunner = options.mutationRunner ?? {
            runExclusive: (operation) => fallbackLock!.run("config.toml", operation),
        };
        this.#registry = options.registry ?? createCoreConfigRegistry();
        this.#validator = options.validator ?? new ControlConfigValidator();
    }

    get current(): ControlConfig {
        return this.#options.getConfig();
    }

    get restartControlRequired(): boolean {
        return this.#options.getRestartControlRequired?.() ?? false;
    }

    get domains(): readonly ConfigDomainDefinition[] {
        return this.#registry.list();
    }

    requireDomain(id: string): ConfigDomainDefinition {
        return this.#registry.require(id);
    }

    getConfigView(): JsonValue {
        return toConfigView(
            this.#options.getConfig(),
            this.restartControlRequired,
        ) as unknown as JsonValue;
    }

    validateConfig(config: ControlConfig): ControlConfig {
        return this.#validator.validate(config);
    }

    async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
        return await this.#mutationRunner.runExclusive(async () => {
            await this.#reconcilePending();
            return await operation();
        });
    }

    async preflight(previous: ControlConfig, next: ControlConfig): Promise<void> {
        await this.#options.runtimePreflight?.assertAvailable(previous, next);
    }

    async persist(config: ControlConfig): Promise<void> {
        await this.#reconcilePending();
        try {
            await this.#options.configStore.write(config, this.#options.homeDirectory);
        } catch (error) {
            if (error instanceof ControlConfigCommittedDurabilityError) {
                // Marker removal already made this generation visible. Keep
                // memory and runtime consistent without claiming durability.
                console.warn(
                    "Control configuration committed; crash durability unconfirmed:",
                    error,
                );
            } else if (error instanceof ControlConfigCommittedCleanupError) {
                console.warn("Control configuration committed; backup cleanup deferred:", error);
            } else {
                if (error instanceof ControlConfigCommitUncertainError) {
                    this.#pendingReconciliation = error;
                    this.#scheduleReconciliation();
                }
                throw error;
            }
        }
        this.#options.setConfig(config);
    }

    #scheduleReconciliation(): void {
        if (this.#pendingReconciliation === undefined || this.#reconciliationTimer !== undefined)
            return;
        this.#reconciliationTimer = setTimeout(() => {
            this.#reconciliationTimer = undefined;
            void this.runExclusive(async () => undefined).catch((error) => {
                console.warn("Control configuration commit reconciliation deferred:", error);
                this.#scheduleReconciliation();
            });
        }, 1000);
        this.#reconciliationTimer.unref();
    }

    async #reconcilePending(): Promise<void> {
        if (this.#pendingReconciliation === undefined) return;
        if (this.#reconciling !== undefined) return await this.#reconciling;
        const pending = this.#pendingReconciliation;
        this.#reconciling = (async () => {
            // Recovery may roll back a live marker or load an already committed
            // generation. Neither outcome may leave later edits based on old memory.
            const next = await pending.reconcile();
            const previous = this.#options.getConfig();
            this.#pendingReconciliation = undefined;
            clearTimeout(this.#reconciliationTimer);
            this.#reconciliationTimer = undefined;
            if (JSON.stringify(previous) === JSON.stringify(next)) return;
            this.#options.setConfig(next);
            const hotApplied = await this.applyRuntimeOrRestore(
                previous,
                next,
                coupledRuntimeChanges(previous, next, {
                    instanceAuth:
                        JSON.stringify(previous.instances) !== JSON.stringify(next.instances),
                    mcp: JSON.stringify(previous.mcp) !== JSON.stringify(next.mcp),
                    web: JSON.stringify(previous.web) !== JSON.stringify(next.web),
                }),
            );
            // Instance lifecycle plans already unwound when the original
            // request failed. Listener/auth apply cannot rebuild those workers.
            if (JSON.stringify(previous.instances) !== JSON.stringify(next.instances))
                this.#options.markRestartControlRequired?.();
            this.finalizeApplyResult(previous, next, [], hotApplied);
        })();
        try {
            await this.#reconciling;
        } finally {
            this.#reconciling = undefined;
        }
    }

    async commit(
        previous: ControlConfig,
        next: ControlConfig,
        changes: readonly ConfigApplyChange[],
        runtimeChanges: ConfigRuntimeChangeSet,
        preflight = true,
    ): Promise<JsonValue> {
        const validated = this.validateConfig(next);
        if (preflight) await this.preflight(previous, validated);
        await this.persist(validated);
        const hotApplied = await this.applyRuntimeOrRestore(previous, validated, runtimeChanges);
        return this.finalizeApplyResult(previous, validated, changes, hotApplied);
    }

    async applyRuntimeOrRestore(
        previous: ControlConfig,
        next: ControlConfig,
        changes: ConfigRuntimeChangeSet,
    ): Promise<boolean> {
        if (this.#options.runtimeApply === undefined) return false;
        try {
            return await this.#options.runtimeApply.apply(previous, next, changes);
        } catch (error) {
            try {
                await this.persist(previous);
            } catch (restoreError) {
                throw new AggregateError(
                    [error, restoreError],
                    "Configuration runtime apply failed and configuration restore was incomplete.",
                );
            }
            throw error;
        }
    }

    async rollbackRuntime(
        previous: ControlConfig,
        next: ControlConfig,
        changes: ConfigRuntimeChangeSet,
    ): Promise<void> {
        await this.#options.runtimeApply?.apply(previous, next, changes);
    }

    finalizeApplyResult(
        previous: ControlConfig,
        next: ControlConfig,
        changes: readonly ConfigApplyChange[],
        hotApplied = false,
    ): JsonValue {
        const result = buildApplyResult(previous, next, [...changes], hotApplied);
        if (result.restartControlRequired) this.#options.markRestartControlRequired?.();
        this.publishCommittedChange(previous, next);
        return result as unknown as JsonValue;
    }

    publishCommittedChange(previous: ControlConfig, next: ControlConfig): void {
        const unique = [
            ...new Set([
                ...diffConfigPaths(previous.control, next.control, "control"),
                ...diffConfigPaths(previous.instances, next.instances, "instances"),
                ...diffConfigPaths(previous.mcp, next.mcp, "mcp"),
                ...diffConfigPaths(previous.web, next.web, "web"),
            ]),
        ].sort();
        if (unique.length > 0) this.#options.onConfigChange?.(unique);
    }

    readInput<T>(read: () => T): T {
        return readConfigInput(read);
    }
}
