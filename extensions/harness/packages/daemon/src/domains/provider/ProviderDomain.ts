import { randomUUID } from "node:crypto";

import {
    compactObject,
    type ApprovalProfile,
    type DriverInstanceConfig,
    type DriverKind,
    type DriverModelInfo,
    type DriverPromptConfig,
    type DriverQuotaSnapshot,
    type ExecutionMode,
    type FavoriteModel,
    type JsonValue,
    type ProviderProbeResult,
    type ReasoningEffort,
    type TextGenTaskKind,
} from "@portable-devshell/harness-contracts";
import {
    runCliCapture,
    type DriverOpenOptions,
    type HarnessDriver,
    type HarnessHandle,
} from "@portable-devshell/harness-driver-core";

import type { ChangeBus } from "../../base/ChangeBus.js";
import { parseJsonCol, pickNullable } from "../../base/DomainHelpers.js";
import type { Store } from "../../base/Store.js";
import { QuotaCache, type QuotaRefreshOptions } from "./QuotaCache.js";
import {
    TextGenService,
    type TextGenCompleteOptions,
    type TextGenDefaultSelection,
} from "./TextGenService.js";

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export interface ProviderDomainOptions {
    readonly store: Store;
    readonly bus: ChangeBus;
    readonly drivers?: readonly HarnessDriver[];
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly quotaMinRefreshIntervalMs?: number;
    readonly probeTimeoutMs?: number;
    readonly resolveTextGenDefaults?: () => TextGenDefaultSelection | undefined;
}

export interface CreateDriverInput {
    readonly id?: string;
    readonly name: string;
    readonly kind: DriverKind;
    readonly enabled?: boolean;
    readonly accountTag?: string;
    readonly command?: string;
    readonly args?: readonly string[];
    readonly env?: Record<string, string>;
    readonly apiBaseUrl?: string;
    readonly apiKey?: string;
    readonly protocol?: DriverInstanceConfig["protocol"];
    readonly defaultModel?: string;
    readonly defaultExecutionMode?: ExecutionMode;
    readonly defaultApprovalProfile?: ApprovalProfile;
    readonly defaultReasoningEffort?: ReasoningEffort;
    readonly promptConfig?: DriverPromptConfig;
    readonly models?: readonly DriverModelInfo[];
    readonly customModels?: readonly DriverModelInfo[];
    readonly version?: string;
    readonly available?: boolean;
    readonly authStatus?: string;
    readonly capabilities?: readonly string[];
}

export interface UpdateDriverInput {
    readonly name?: string;
    readonly enabled?: boolean;
    readonly accountTag?: string | null;
    readonly command?: string | null;
    readonly args?: readonly string[] | null;
    readonly env?: Record<string, string> | null;
    readonly apiBaseUrl?: string | null;
    readonly apiKey?: string | null;
    readonly protocol?: DriverInstanceConfig["protocol"] | null;
    readonly defaultModel?: string | null;
    readonly defaultExecutionMode?: ExecutionMode | null;
    readonly defaultApprovalProfile?: ApprovalProfile | null;
    readonly defaultReasoningEffort?: ReasoningEffort | null;
    readonly promptConfig?: DriverPromptConfig | null;
    readonly models?: readonly DriverModelInfo[];
    readonly customModels?: readonly DriverModelInfo[] | null;
    readonly version?: string | null;
    readonly available?: boolean | null;
    readonly authStatus?: string | null;
    readonly capabilities?: readonly string[] | null;
}

export interface RefreshModelsResult {
    readonly driverInstanceId: string;
    readonly models: readonly DriverModelInfo[];
    readonly prunedFavorites: readonly string[];
    readonly skipped?: boolean;
}

export type OpenProviderHandleOptions = Omit<DriverOpenOptions, "instanceConfig"> & {
    readonly driverInstanceId: string;
};

interface DriverMetadata {
    readonly accountTag?: string;
    readonly defaultModel?: string;
    readonly defaultExecutionMode?: ExecutionMode;
    readonly defaultApprovalProfile?: ApprovalProfile;
    readonly defaultReasoningEffort?: ReasoningEffort;
    readonly promptConfig?: DriverPromptConfig;
    readonly customModels?: readonly DriverModelInfo[];
    readonly version?: string;
    readonly available?: boolean;
    readonly authStatus?: string;
    readonly capabilities?: readonly string[];
}

function serializeMetadata(meta: DriverMetadata): string | null {
    const compacted = compactObject(meta as Record<string, unknown>);
    return Object.keys(compacted).length > 0 ? JSON.stringify(compacted) : null;
}

function extractMetadataFromInput(input: CreateDriverInput): DriverMetadata {
    return compactObject({
        accountTag: input.accountTag?.trim() || undefined,
        defaultModel: input.defaultModel?.trim() || undefined,
        defaultExecutionMode: input.defaultExecutionMode,
        defaultApprovalProfile: input.defaultApprovalProfile,
        defaultReasoningEffort: input.defaultReasoningEffort,
        promptConfig: input.promptConfig,
        customModels: input.customModels ? [...input.customModels] : undefined,
        version: input.version?.trim() || undefined,
        available: input.available,
        authStatus: input.authStatus?.trim() || undefined,
        capabilities: input.capabilities ? [...input.capabilities] : undefined,
    }) as DriverMetadata;
}

function mergeMetadata(existing: DriverInstanceConfig, patch: UpdateDriverInput): DriverMetadata {
    const cleanOptStr = (
        patchVal: string | null | undefined,
        curVal: string | undefined,
    ): string | undefined => {
        const picked = pickNullable(patchVal, curVal);
        return picked === null ? undefined : picked.trim() || undefined;
    };
    const pickOpt = <T>(patchVal: T | null | undefined, curVal: T | undefined): T | undefined => {
        const picked = pickNullable(patchVal, curVal);
        return picked === null ? undefined : picked;
    };
    return compactObject({
        accountTag: cleanOptStr(patch.accountTag, existing.accountTag),
        defaultModel: cleanOptStr(patch.defaultModel, existing.defaultModel),
        defaultExecutionMode: pickOpt(patch.defaultExecutionMode, existing.defaultExecutionMode),
        defaultApprovalProfile: pickOpt(
            patch.defaultApprovalProfile,
            existing.defaultApprovalProfile,
        ),
        defaultReasoningEffort: pickOpt(
            patch.defaultReasoningEffort,
            existing.defaultReasoningEffort,
        ),
        promptConfig: pickOpt(patch.promptConfig, existing.promptConfig),
        customModels: pickOpt(
            patch.customModels === null
                ? null
                : patch.customModels
                  ? [...patch.customModels]
                  : undefined,
            existing.customModels,
        ),
        version: cleanOptStr(patch.version, existing.version),
        available: pickOpt(patch.available, existing.available),
        authStatus: cleanOptStr(patch.authStatus, existing.authStatus),
        capabilities: pickOpt(
            patch.capabilities === null
                ? null
                : patch.capabilities
                  ? [...patch.capabilities]
                  : undefined,
            existing.capabilities,
        ),
    }) as DriverMetadata;
}

function rowToDriverConfig(row: Record<string, unknown>): DriverInstanceConfig {
    const meta = parseJsonCol<DriverMetadata>(row.metadata_json) ?? {};
    return compactObject({
        id: String(row.id),
        name: String(row.name),
        kind: row.kind as DriverKind,
        enabled: Boolean(row.enabled),
        accountTag: meta.accountTag,
        command: row.command ? String(row.command) : undefined,
        args: row.args_json ? (JSON.parse(String(row.args_json)) as string[]) : undefined,
        env: row.env_json
            ? (JSON.parse(String(row.env_json)) as Record<string, string>)
            : undefined,
        apiBaseUrl: row.api_base_url ? String(row.api_base_url) : undefined,
        apiKey: row.api_key ? String(row.api_key) : undefined,
        protocol: row.protocol ? (row.protocol as DriverInstanceConfig["protocol"]) : undefined,
        defaultModel: meta.defaultModel,
        defaultExecutionMode: meta.defaultExecutionMode,
        defaultApprovalProfile: meta.defaultApprovalProfile,
        defaultReasoningEffort: meta.defaultReasoningEffort,
        promptConfig: meta.promptConfig,
        models: row.models_json ? (JSON.parse(String(row.models_json)) as DriverModelInfo[]) : [],
        customModels: meta.customModels,
        modelsUpdatedAt: row.models_updated_at ? String(row.models_updated_at) : undefined,
        version: meta.version,
        available: meta.available,
        authStatus: meta.authStatus,
        capabilities: meta.capabilities,
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
    }) as DriverInstanceConfig;
}

function rowToFavoriteModel(row: Record<string, unknown>): FavoriteModel {
    return {
        driverInstanceId: String(row.driver_instance_id),
        modelId: String(row.model_id),
        createdAt: String(row.created_at),
    };
}

export function sanitizeDriver(driver: DriverInstanceConfig): DriverInstanceConfig {
    return compactObject({
        id: driver.id,
        name: driver.name,
        kind: driver.kind,
        enabled: driver.enabled,
        accountTag: driver.accountTag,
        command: driver.command,
        args: driver.args ? [...driver.args] : undefined,
        apiBaseUrl: driver.apiBaseUrl,
        protocol: driver.protocol,
        defaultModel: driver.defaultModel,
        defaultExecutionMode: driver.defaultExecutionMode,
        defaultApprovalProfile: driver.defaultApprovalProfile,
        defaultReasoningEffort: driver.defaultReasoningEffort,
        promptConfig: driver.promptConfig,
        models: driver.models,
        customModels: driver.customModels,
        modelsUpdatedAt: driver.modelsUpdatedAt,
        version: driver.version,
        available: driver.available,
        authStatus: driver.authStatus,
        capabilities: driver.capabilities ? [...driver.capabilities] : undefined,
        hasApiKey: driver.apiKey !== undefined ? true : undefined,
        createdAt: driver.createdAt,
        updatedAt: driver.updatedAt,
    }) as DriverInstanceConfig;
}

function defaultCliCommandForKind(kind: DriverKind): string {
    switch (kind) {
        case "claude":
            return "claude";
        case "codex":
            return "codex";
        case "acp":
            return "agy";
        default:
            return "";
    }
}

function resolveNativeProtocolForProbe(
    config: DriverInstanceConfig,
): NonNullable<DriverInstanceConfig["protocol"]> {
    const envProto = config.env?.NATIVE_PROTOCOL?.trim().toLowerCase();
    if (
        config.protocol === "google-gemini" ||
        envProto === "google-gemini" ||
        envProto === "gemini" ||
        (config.apiBaseUrl && /generativelanguage\.googleapis\.com/iu.test(config.apiBaseUrl))
    ) {
        return "google-gemini";
    }
    if (config.protocol === "anthropic") return "anthropic";
    if (config.protocol === "openai-chat") return "openai-chat";
    return "openai-responses";
}

function hasNativeApiKey(
    config: DriverInstanceConfig,
    env: Readonly<Record<string, string | undefined>>,
    protocol: NonNullable<DriverInstanceConfig["protocol"]>,
): boolean {
    if (config.apiKey?.trim()) return true;
    const get = (key: string): string | undefined =>
        config.env?.[key]?.trim() || env[key]?.trim() || undefined;
    if (protocol === "anthropic") return Boolean(get("ANTHROPIC_API_KEY"));
    if (protocol === "google-gemini")
        return Boolean(get("GEMINI_API_KEY") || get("GOOGLE_API_KEY"));
    return Boolean(get("OPENAI_API_KEY"));
}

class KeyedProbeTracker {
    private readonly controllers = new Map<string, AbortController>();
    private readonly generations = new Map<string, number>();

    begin(
        key: string,
        signal?: AbortSignal,
    ): {
        readonly gen: number;
        readonly controller: AbortController;
        readonly signal: AbortSignal;
    } {
        const prior = this.controllers.get(key);
        if (prior) {
            this.controllers.delete(key);
            prior.abort();
        }
        const gen = this.bump(key);
        const controller = new AbortController();
        this.controllers.set(key, controller);
        return {
            gen,
            controller,
            signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        };
    }

    isCurrent(key: string, gen: number): boolean {
        return this.generations.get(key) === gen;
    }

    finish(key: string, controller: AbortController): void {
        if (this.controllers.get(key) === controller) this.controllers.delete(key);
    }

    abort(key: string): void {
        this.bump(key);
        const active = this.controllers.get(key);
        if (active) {
            this.controllers.delete(key);
            active.abort();
        }
    }

    abortAll(): void {
        for (const [key, controller] of this.controllers.entries()) {
            this.bump(key);
            controller.abort();
        }
        this.controllers.clear();
    }

    private bump(key: string): number {
        const next = (this.generations.get(key) ?? 0) + 1;
        this.generations.set(key, next);
        return next;
    }
}

/**
 * Provider foundation domain:
 * - Owns `drivers` and `favorite_models` tables in Store
 * - Holds registry of HarnessDrivers (`acp`, `claude`, `codex`, `native`)
 * - Authoritative model refresh with favorite pruning (R16)
 * - Immediate abort of in-flight model, status, & quota probes on delete (R16)
 * - Owns QuotaCache (R22) and stateless TextGenService
 */
export class ProviderDomain {
    private readonly store: Store;
    private readonly bus: ChangeBus;
    private readonly env: Readonly<Record<string, string | undefined>>;
    private readonly probeTimeoutMs: number;
    private readonly quotaCache: QuotaCache;
    private readonly textGen: TextGenService;
    private readonly drivers = new Map<DriverKind, HarnessDriver>();
    private readonly modelProbes = new KeyedProbeTracker();
    private readonly statusProbes = new KeyedProbeTracker();

    constructor(options: ProviderDomainOptions) {
        this.store = options.store;
        this.bus = options.bus;
        this.env = options.env ?? process.env;
        this.probeTimeoutMs = Math.max(500, options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
        for (const driver of options.drivers ?? []) {
            this.drivers.set(driver.kind, driver);
        }
        this.quotaCache = new QuotaCache({
            ...(options.quotaMinRefreshIntervalMs !== undefined
                ? { minRefreshIntervalMs: options.quotaMinRefreshIntervalMs }
                : {}),
        });
        this.textGen = new TextGenService({
            providers: this,
            ...(options.resolveTextGenDefaults
                ? { resolveDefaults: options.resolveTextGenDefaults }
                : {}),
        });
    }

    registerDriver(driver: HarnessDriver): void {
        this.drivers.set(driver.kind, driver);
    }

    getDriver(kind: DriverKind): HarnessDriver | undefined {
        return this.drivers.get(kind);
    }

    listDrivers(): DriverInstanceConfig[] {
        const rows = this.store
            .stmt("SELECT * FROM drivers ORDER BY created_at ASC, id ASC")
            .all() as Record<string, unknown>[];
        return rows.map(rowToDriverConfig);
    }

    getDriverInstance(id: string): DriverInstanceConfig | undefined {
        const row = this.store.stmt("SELECT * FROM drivers WHERE id = ?").get(id) as
            Record<string, unknown> | undefined;
        return row ? rowToDriverConfig(row) : undefined;
    }

    createDriver(input: CreateDriverInput): DriverInstanceConfig {
        const id = input.id?.trim() || `drv_${randomUUID().slice(0, 12)}`;
        const models = input.models ? [...input.models] : [];
        const metadataJson = serializeMetadata(extractMetadataFromInput(input));
        return this.commitTx("driver.created", (now) => {
            this.store
                .stmt(
                    `INSERT INTO drivers (
                        id, name, kind, enabled, command, args_json, env_json,
                        api_base_url, api_key, protocol, metadata_json,
                        models_json, models_updated_at, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    id,
                    input.name.trim(),
                    input.kind,
                    input.enabled === false ? 0 : 1,
                    input.command ?? null,
                    input.args ? JSON.stringify(input.args) : null,
                    input.env ? JSON.stringify(input.env) : null,
                    input.apiBaseUrl ?? null,
                    input.apiKey ?? null,
                    input.protocol ?? null,
                    metadataJson,
                    JSON.stringify(models),
                    models.length > 0 ? now : null,
                    now,
                    now,
                );
            const driver = this.getDriverInstance(id)!;
            return { value: driver, payload: { driver: sanitizeDriver(driver) } };
        });
    }

    updateDriver(id: string, patch: UpdateDriverInput): DriverInstanceConfig {
        return this.commitTx("driver.updated", (now) => {
            const existing = this.getDriverInstance(id);
            if (!existing) throw new Error(`Driver instance "${id}" not found`);

            const models = patch.models !== undefined ? [...patch.models] : existing.models;
            const args = patch.args === null ? undefined : (patch.args ?? existing.args);
            const env = patch.env === null ? undefined : (patch.env ?? existing.env);
            const metadataJson = serializeMetadata(mergeMetadata(existing, patch));

            this.store
                .stmt(
                    `UPDATE drivers
                     SET name = ?, enabled = ?, command = ?, args_json = ?, env_json = ?,
                         api_base_url = ?, api_key = ?, protocol = ?, metadata_json = ?,
                         models_json = ?, models_updated_at = ?, updated_at = ?
                     WHERE id = ?`,
                )
                .run(
                    patch.name !== undefined ? patch.name.trim() : existing.name,
                    (patch.enabled ?? existing.enabled) ? 1 : 0,
                    patch.command === null ? null : (patch.command ?? existing.command ?? null),
                    args ? JSON.stringify(args) : null,
                    env ? JSON.stringify(env) : null,
                    patch.apiBaseUrl === null
                        ? null
                        : (patch.apiBaseUrl ?? existing.apiBaseUrl ?? null),
                    patch.apiKey === null ? null : (patch.apiKey ?? existing.apiKey ?? null),
                    patch.protocol === null ? null : (patch.protocol ?? existing.protocol ?? null),
                    metadataJson,
                    JSON.stringify(models),
                    patch.models !== undefined ? now : (existing.modelsUpdatedAt ?? null),
                    now,
                    id,
                );

            const prunedFavorites =
                patch.models !== undefined ? this.pruneInvalidFavoritesInTx(id, models) : [];
            const driver = this.getDriverInstance(id)!;
            return {
                value: driver,
                payload: {
                    driver: sanitizeDriver(driver),
                    ...(prunedFavorites.length > 0 ? { prunedFavorites } : {}),
                },
            };
        });
    }

    /**
     * Deletes a driver instance and IMMEDIATELY aborts any in-flight model, status, or quota probe
     * so a deleted provider can NEVER resurrect (R16).
     */
    deleteDriver(driverInstanceId: string): boolean {
        this.modelProbes.abort(driverInstanceId);
        this.statusProbes.abort(driverInstanceId);
        this.quotaCache.abortAndClear(driverInstanceId);

        return this.commitTx("driver.deleted", () => {
            const info = this.store.stmt("DELETE FROM drivers WHERE id = ?").run(driverInstanceId);
            if (info.changes === 0) return { value: false, skipPublish: true };
            return { value: true, payload: { driverInstanceId } };
        });
    }

    /**
     * Probes one driver instance (or all enabled drivers when omitted), persists
     * `available`, `version`, `authStatus`, `capabilities`, and publishes `driver.updated`.
     * Respects delete-abort AbortController & generation guards (R16).
     */
    async probe(
        driverInstanceId?: string,
        signal?: AbortSignal,
    ): Promise<readonly ProviderProbeResult[]> {
        const targets = driverInstanceId
            ? (() => {
                  const inst = this.getDriverInstance(driverInstanceId);
                  if (!inst) throw new Error(`Driver instance "${driverInstanceId}" not found`);
                  return [inst];
              })()
            : this.listDrivers().filter((d) => d.enabled);
        return Promise.all(targets.map((inst) => this.probeSingleDriver(inst, signal)));
    }

    /**
     * Authoritative model refresh for `driverInstanceId` (R16):
     * - Cancels prior in-flight probe via per-driver AbortController.
     * - If upstream returns `[]`, CLEARS old `models` AND prunes invalid `favorite_models`.
     * - If driver was deleted while probe was in flight, discards result without resurrecting.
     */
    async refreshModels(
        driverInstanceId: string,
        signal?: AbortSignal,
    ): Promise<RefreshModelsResult> {
        const instance = this.getDriverInstance(driverInstanceId);
        if (!instance) throw new Error(`Driver instance "${driverInstanceId}" not found`);
        const driver = this.drivers.get(instance.kind);
        if (!driver?.listModels) {
            return {
                driverInstanceId,
                models: instance.models,
                prunedFavorites: [],
                skipped: true,
            };
        }

        const {
            gen,
            controller,
            signal: combinedSignal,
        } = this.modelProbes.begin(driverInstanceId, signal);

        try {
            const freshModels = await driver.listModels(instance, combinedSignal);
            if (
                controller.signal.aborted ||
                combinedSignal.aborted ||
                !this.modelProbes.isCurrent(driverInstanceId, gen)
            ) {
                return { driverInstanceId, models: [], prunedFavorites: [], skipped: true };
            }

            return this.commitTx<RefreshModelsResult>("driver.models_refreshed", (now) => {
                // Re-check existence inside write tx to prevent resurrection (R16)
                const exists = this.store
                    .stmt("SELECT id FROM drivers WHERE id = ?")
                    .get(driverInstanceId);
                if (!exists || !this.modelProbes.isCurrent(driverInstanceId, gen)) {
                    return {
                        value: { driverInstanceId, models: [], prunedFavorites: [], skipped: true },
                        skipPublish: true,
                    };
                }

                this.store
                    .stmt(
                        `UPDATE drivers
                         SET models_json = ?, models_updated_at = ?, updated_at = ?
                         WHERE id = ?`,
                    )
                    .run(JSON.stringify(freshModels), now, now, driverInstanceId);
                const prunedFavorites = this.pruneInvalidFavoritesInTx(
                    driverInstanceId,
                    freshModels,
                );
                const updated = this.getDriverInstance(driverInstanceId)!;
                return {
                    value: { driverInstanceId, models: freshModels, prunedFavorites },
                    payload: {
                        driver: sanitizeDriver(updated),
                        prunedFavorites: [...prunedFavorites],
                    },
                };
            });
        } finally {
            this.modelProbes.finish(driverInstanceId, controller);
        }
    }

    listFavoriteModels(driverInstanceId?: string): FavoriteModel[] {
        const rows = (
            driverInstanceId
                ? this.store
                      .stmt(
                          `SELECT * FROM favorite_models
                           WHERE driver_instance_id = ?
                           ORDER BY created_at ASC, model_id ASC`,
                      )
                      .all(driverInstanceId)
                : this.store
                      .stmt(
                          `SELECT * FROM favorite_models
                           ORDER BY created_at ASC, driver_instance_id ASC, model_id ASC`,
                      )
                      .all()
        ) as Record<string, unknown>[];
        return rows.map(rowToFavoriteModel);
    }

    addFavoriteModel(driverInstanceId: string, modelId: string): FavoriteModel {
        const cleanModelId = modelId.trim();
        if (!cleanModelId) throw new Error("modelId must not be empty");
        return this.commitTx("favorite_model.added", (now) => {
            if (!this.store.stmt("SELECT id FROM drivers WHERE id = ?").get(driverInstanceId)) {
                throw new Error(`Driver instance "${driverInstanceId}" not found`);
            }
            const info = this.store
                .stmt(
                    `INSERT OR IGNORE INTO favorite_models (driver_instance_id, model_id, created_at)
                     VALUES (?, ?, ?)`,
                )
                .run(driverInstanceId, cleanModelId, now);
            const row = this.store
                .stmt(
                    `SELECT * FROM favorite_models
                     WHERE driver_instance_id = ? AND model_id = ?`,
                )
                .get(driverInstanceId, cleanModelId) as Record<string, unknown>;
            const favorite = rowToFavoriteModel(row);
            return info.changes === 0
                ? { value: favorite, skipPublish: true }
                : {
                      value: favorite,
                      payload: {
                          driverInstanceId: favorite.driverInstanceId,
                          modelId: favorite.modelId,
                          createdAt: favorite.createdAt,
                      },
                  };
        });
    }

    removeFavoriteModel(driverInstanceId: string, modelId: string): boolean {
        return this.commitTx("favorite_model.removed", () => {
            const info = this.store
                .stmt(
                    `DELETE FROM favorite_models
                     WHERE driver_instance_id = ? AND model_id = ?`,
                )
                .run(driverInstanceId, modelId);
            if (info.changes === 0) return { value: false, skipPublish: true };
            return { value: true, payload: { driverInstanceId, modelId } };
        });
    }

    toggleFavoriteModel(
        driverInstanceId: string,
        modelId: string,
    ): { readonly favorited: boolean } {
        if (this.removeFavoriteModel(driverInstanceId, modelId)) return { favorited: false };
        this.addFavoriteModel(driverInstanceId, modelId);
        return { favorited: true };
    }

    async openHandle(options: OpenProviderHandleOptions): Promise<HarnessHandle> {
        const { driverInstanceId, ...rest } = options;
        const instance = this.getDriverInstance(driverInstanceId);
        if (!instance) throw new Error(`Driver instance "${driverInstanceId}" not found`);
        if (!instance.enabled) throw new Error(`Driver instance "${driverInstanceId}" is disabled`);
        const driver = this.drivers.get(instance.kind);
        if (!driver) {
            throw new Error(`Driver implementation for kind "${instance.kind}" is not registered`);
        }
        return driver.open({ ...rest, instanceConfig: instance });
    }

    listQuotas(): DriverQuotaSnapshot[] {
        return this.quotaCache.listSnapshots();
    }

    getDriverQuotas(driverInstanceId: string): DriverQuotaSnapshot[] {
        return this.quotaCache.getByDriver(driverInstanceId);
    }

    async refreshQuota(
        driverInstanceId: string,
        opts: QuotaRefreshOptions = {},
    ): Promise<DriverQuotaSnapshot | undefined> {
        const instance = this.getDriverInstance(driverInstanceId);
        const driver = instance?.enabled ? this.drivers.get(instance.kind) : undefined;
        return instance && driver ? this.quotaCache.refresh(instance, driver, opts) : undefined;
    }

    scheduleQuotaRefresh(driverInstanceId: string, opts: QuotaRefreshOptions = {}): void {
        const instance = this.getDriverInstance(driverInstanceId);
        const driver = instance?.enabled ? this.drivers.get(instance.kind) : undefined;
        if (instance && driver) this.quotaCache.scheduleRefresh(instance, driver, opts);
    }

    completeText(taskKind: TextGenTaskKind, opts: TextGenCompleteOptions): Promise<string> {
        return this.textGen.completeText(taskKind, opts);
    }

    dispose(): void {
        this.modelProbes.abortAll();
        this.statusProbes.abortAll();
        this.quotaCache.dispose();
    }

    private async probeSingleDriver(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<ProviderProbeResult> {
        const {
            gen,
            controller,
            signal: combinedSignal,
        } = this.statusProbes.begin(instance.id, signal);

        const driver = this.drivers.get(instance.kind);
        const capabilities: string[] = [
            "streaming",
            "tools",
            ...(driver?.listModels ? ["models"] : []),
            ...(driver?.completeText ? ["text_gen"] : []),
            ...(driver?.readQuota ? ["quota"] : []),
        ];

        try {
            let available = false;
            let version: string | undefined;
            let authStatus: string | undefined;
            let detail: string | undefined;

            if (instance.kind === "native") {
                const protocol = resolveNativeProtocolForProbe(instance);
                const hasKey = hasNativeApiKey(instance, this.env, protocol);
                if (hasKey) {
                    available = true;
                    authStatus = "authenticated";
                    detail = `Configured (${protocol})`;
                } else if (instance.apiBaseUrl?.trim()) {
                    available = true;
                    authStatus = "custom_endpoint";
                    detail = `Custom endpoint (${instance.apiBaseUrl.trim()})`;
                } else {
                    available = false;
                    authStatus = "missing_api_key";
                    detail = `Missing API key for ${protocol}`;
                }
            } else {
                const cmd = instance.command?.trim() || defaultCliCommandForKind(instance.kind);
                if (!cmd) {
                    available = false;
                    authStatus = "missing_command";
                    detail = "No CLI command configured";
                } else {
                    const res = await runCliCapture(cmd, ["--version"], {
                        env: { ...this.env, ...(instance.env ?? {}) },
                        timeoutMs: this.probeTimeoutMs,
                        signal: combinedSignal,
                    });
                    if (res.ok) {
                        const firstLine = (res.stdout || res.stderr)
                            .split(/\r?\n/u)
                            .map((line) => line.trim())
                            .find((line) => line.length > 0);
                        version = firstLine ? firstLine.slice(0, 120) : undefined;
                        available = true;
                        const quotaAuth = this.quotaCache.getByDriver(instance.id)[0]
                            ?.authenticated;
                        authStatus = quotaAuth ? "authenticated" : "cli_ready";
                        detail = version ? `${cmd} ${version}` : `${cmd} available`;
                    } else {
                        available = false;
                        authStatus = "unavailable";
                        detail =
                            (res.stderr || res.stdout).trim().slice(0, 200) ||
                            `Command "${cmd}" unavailable (exit ${res.code ?? "error"})`;
                    }
                }
            }

            const result: ProviderProbeResult = compactObject({
                driverInstanceId: instance.id,
                available,
                version,
                authStatus,
                detail,
                capabilities,
            }) as ProviderProbeResult;

            if (
                controller.signal.aborted ||
                combinedSignal.aborted ||
                !this.statusProbes.isCurrent(instance.id, gen)
            ) {
                return result;
            }

            this.commitTx("driver.updated", (now) => {
                const current = this.getDriverInstance(instance.id);
                if (!current || !this.statusProbes.isCurrent(instance.id, gen)) {
                    return { value: undefined, skipPublish: true };
                }
                const nextMeta = mergeMetadata(current, {
                    available,
                    version: version ?? null,
                    authStatus: authStatus ?? null,
                    capabilities,
                });
                this.store
                    .stmt("UPDATE drivers SET metadata_json = ?, updated_at = ? WHERE id = ?")
                    .run(serializeMetadata(nextMeta), now, instance.id);
                const updated = this.getDriverInstance(instance.id)!;
                return { value: updated, payload: { driver: sanitizeDriver(updated) } };
            });

            return result;
        } finally {
            this.statusProbes.finish(instance.id, controller);
        }
    }

    private commitTx<T>(
        eventKind: string,
        fn: (now: string) => { value: T; payload?: JsonValue | object; skipPublish?: boolean },
    ): T {
        const now = new Date().toISOString();
        const result = this.store.transaction(() => {
            const out = fn(now);
            if (out.skipPublish) return { value: out.value };
            this.store.noteWrite();
            const revision = this.store.bumpRevision();
            return { value: out.value, revision, payload: out.payload ?? null };
        });
        if (result.revision !== undefined) {
            this.bus.publishCommitted(result.revision, "provider", eventKind, result.payload!, now);
        }
        return result.value;
    }

    private pruneInvalidFavoritesInTx(
        driverInstanceId: string,
        validModels: readonly DriverModelInfo[],
    ): string[] {
        const validIds = new Set(validModels.map((m) => m.id));
        const currentFavs = this.store
            .stmt("SELECT model_id FROM favorite_models WHERE driver_instance_id = ?")
            .all(driverInstanceId) as { model_id: string }[];

        const pruned: string[] = [];
        for (const row of currentFavs) {
            if (!validIds.has(row.model_id)) {
                this.store
                    .stmt(
                        `DELETE FROM favorite_models
                         WHERE driver_instance_id = ? AND model_id = ?`,
                    )
                    .run(driverInstanceId, row.model_id);
                pruned.push(row.model_id);
            }
        }
        return pruned;
    }
}
