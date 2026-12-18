import {
    applyConfigMcpPatch,
    applyConfigWebPatch,
    normalizeConfigGlobalDraft,
    parseConfigUpdateMcpRequest,
    parseConfigUpdateWebRequest,
    type ControlConfig,
    type JsonValue,
} from "@portable-devshell/shared";
import { diffConfigPaths, parseConfigPath, setConfigPathValue } from "../Path.js";
import { coupledRuntimeChanges } from "../engine/RuntimeChanges.js";
import type { ConfigRuntimeChangeSet } from "../engine/Api.js";
import type { ConfigApplyChange } from "../engine/Result.js";
import type { ConfigEngine } from "../engine/index.js";
import { ConfigDraftValidator } from "./Draft.js";
import { ConfigBatchEditor, type ConfigBatchInstancePort } from "./Batch.js";

export interface ConfigEditorCoordinatorOptions {
    engine: ConfigEngine;
    instances?: ConfigBatchInstancePort;
}

export class ConfigEditorCoordinator {
    readonly #engine: ConfigEngine;
    readonly #drafts: ConfigDraftValidator;
    readonly #batch: ConfigBatchEditor;

    constructor(options: ConfigEditorCoordinatorOptions) {
        this.#engine = options.engine;
        this.#batch = new ConfigBatchEditor(this.#engine, options.instances);
        this.#drafts = new ConfigDraftValidator(this.#engine);
    }

    getConfigView(): JsonValue {
        return this.#engine.getConfigView();
    }

    validateConfigDraft(params: JsonValue | undefined): JsonValue {
        return this.#drafts.validate(params);
    }

    async updateConfig(params: JsonValue | undefined): Promise<JsonValue> {
        return await this.#batch.updateConfig(params);
    }

    async updateCorePaths(patch: Readonly<Record<string, JsonValue>>): Promise<void> {
        await this.#engine.runExclusive(async () => {
            const previous = this.#engine.current;
            const next = structuredClone(previous);
            const root = next as unknown as Record<string, JsonValue>;
            for (const [path, value] of Object.entries(patch)) {
                const parsed = parseConfigPath(path);
                if (this.#engine.requireDomain(parsed.domain).owner.kind !== "core") {
                    throw new TypeError(`Config path ${path} is not owned by Core.`);
                }
                if (parsed.domain === "network" && root.network === undefined) root.network = {};
                const domain = root[parsed.domain];
                if (typeof domain !== "object" || domain === null || Array.isArray(domain)) {
                    throw new TypeError(`Core Config domain ${parsed.domain} is not an object.`);
                }
                setConfigPathValue(domain as Record<string, JsonValue>, parsed.segments, value);
            }
            const validated = this.#engine.validateConfig(next);
            const mcpChanged = diffConfigPaths(previous.mcp, validated.mcp, "mcp").length > 0;
            const webChanged = diffConfigPaths(previous.web, validated.web, "web").length > 0;
            const controlChanged =
                diffConfigPaths(previous.control, validated.control, "control").length > 0;
            const networkChanged =
                JSON.stringify(previous.network) !== JSON.stringify(validated.network);
            if (!mcpChanged && !webChanged && !controlChanged && !networkChanged) return;
            const changes: ConfigApplyChange[] = [
                ...(mcpChanged ? [{ kind: "mcp.endpoint.updated" as const, target: "mcp" }] : []),
                ...(webChanged ? [{ kind: "web.updated" as const, target: "web" }] : []),
                ...(networkChanged
                    ? [{ kind: "network.updated" as const, target: "network" }]
                    : []),
            ];
            await this.#commitGlobal(
                previous,
                validated,
                changes,
                { instanceAuth: false, mcp: mcpChanged, network: networkChanged, web: webChanged },
                mcpChanged || webChanged || networkChanged,
            );
        });
    }

    async updateMcpConfig(params: JsonValue | undefined): Promise<JsonValue> {
        return await this.#engine.runExclusive(async () => {
            this.#engine.requireDomain("mcp");
            const request = this.#engine.readInput(() => parseConfigUpdateMcpRequest(params));
            const current = this.#engine.current;
            const global = this.#engine.readInput(() =>
                normalizeConfigGlobalDraft({
                    control: current.control,
                    mcp: applyConfigMcpPatch(current.mcp, request.patch),
                    ...(current.network === undefined ? {} : { network: current.network }),
                }),
            );
            return await this.#commitGlobal(
                current,
                { ...current, mcp: global.mcp },
                [{ kind: "mcp.endpoint.updated", target: "mcp" }],
                { instanceAuth: false, mcp: true, web: false },
            );
        });
    }

    async updateWebConfig(params: JsonValue | undefined): Promise<JsonValue> {
        return await this.#engine.runExclusive(async () => {
            this.#engine.requireDomain("web");
            const request = this.#engine.readInput(() => parseConfigUpdateWebRequest(params));
            const current = this.#engine.current;
            const global = this.#engine.readInput(() =>
                normalizeConfigGlobalDraft({
                    control: current.control,
                    mcp: current.mcp,
                    ...(current.network === undefined ? {} : { network: current.network }),
                    web: applyConfigWebPatch(current.web, request.patch),
                }),
            );
            return await this.#commitGlobal(
                current,
                { ...current, web: global.web },
                [{ kind: "web.updated", target: "web" }],
                { instanceAuth: false, mcp: false, web: true },
            );
        });
    }

    async #commitGlobal(
        previous: ControlConfig,
        next: ControlConfig,
        changes: readonly ConfigApplyChange[],
        runtimeChanges: ConfigRuntimeChangeSet,
        preflight = true,
    ): Promise<JsonValue> {
        return await this.#engine.commit(
            previous,
            next,
            changes,
            coupledRuntimeChanges(previous, next, runtimeChanges),
            preflight,
        );
    }
}
