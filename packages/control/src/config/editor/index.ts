import {
    MASKED_CONFIG_TOKEN,
    normalizeConfigDraft,
    normalizeConfigGlobalDraft,
    parseConfigBatchUpdateRequest,
    parseConfigDraft,
    parseConfigGlobalDraft,
    parseConfigUpdateMcpRequest,
    parseConfigUpdateWebRequest,
    toConfigView,
    type ConfigDraft,
    type ControlConfig,
    type JsonValue,
} from "@portable-devshell/shared";
import { diffConfigPaths, parseConfigPath, setConfigPathValue } from "../Path.js";
import type { ConfigApplyChange } from "../engine/Result.js";
import { coupledRuntimeChanges, type ConfigEngine } from "../engine/index.js";
import { ConfigBatchEditor, type ConfigBatchInstancePort } from "./Batch.js";

export class ConfigEditorCoordinator {
    readonly #engine: ConfigEngine;
    readonly #batch: ConfigBatchEditor;

    constructor(options: { engine: ConfigEngine; instances?: ConfigBatchInstancePort }) {
        this.#engine = options.engine;
        this.#batch = new ConfigBatchEditor(this.#engine, options.instances);
    }

    getConfigView(): JsonValue {
        return this.#engine.getConfigView();
    }

    validateConfigDraft(params: JsonValue | undefined): JsonValue {
        const stripped =
            typeof params === "object" && params !== null && !Array.isArray(params)
                ? (({ restartControlRequired: _r, ...rest }) => rest)(params)
                : params;
        const draft = this.#engine.readInput(() => parseConfigDraft(stripped));
        const config = this.#engine.readInput(() =>
            normalizeConfigDraft(resolveMaskedDraftTokens(draft, this.#engine.current)),
        );
        return toConfigView(
            this.#engine.validateConfig(config),
            this.#engine.restartControlRequired,
        ) as unknown as JsonValue;
    }

    async updateConfig(params: JsonValue | undefined): Promise<JsonValue> {
        const request = this.#engine.readInput(() => parseConfigBatchUpdateRequest(params));
        return this.#batch.updateConfig(request);
    }

    async updateMcpConfig(params: JsonValue | undefined): Promise<JsonValue> {
        const { patch } = this.#engine.readInput(() => parseConfigUpdateMcpRequest(params));
        return this.#batch.updateConfig({ mcp: patch });
    }

    async updateWebConfig(params: JsonValue | undefined): Promise<JsonValue> {
        const { patch } = this.#engine.readInput(() => parseConfigUpdateWebRequest(params));
        return this.#batch.updateConfig({ web: patch });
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
            if (next.network !== undefined) {
                next.network = this.#engine.readInput(() => {
                    const { network } = parseConfigGlobalDraft({ network: next.network });
                    return normalizeConfigGlobalDraft({ mcp: next.mcp, network }).network;
                });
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
            await this.#engine.commit(
                previous,
                validated,
                changes,
                coupledRuntimeChanges(previous, validated, {
                    instanceAuth: false, mcp: mcpChanged, network: networkChanged, web: webChanged,
                }),
                mcpChanged || webChanged || networkChanged,
            );
        });
    }
}

function resolveMaskedDraftTokens(draft: ConfigDraft, current: ControlConfig): ConfigDraft {
    const webAuth = current.web.auth;
    const web =
        draft.web?.token === MASKED_CONFIG_TOKEN && webAuth.mode === "token"
            ? { ...draft.web, token: webAuth.token }
            : draft.web;
    const mcp =
        draft.mcp?.oauth2?.token === MASKED_CONFIG_TOKEN && current.mcp.oauth2.approval === "token"
            ? {
                  ...draft.mcp,
                  oauth2: { ...draft.mcp.oauth2, token: current.mcp.oauth2.token },
              }
            : draft.mcp;
    const instances = draft.instances?.map((instance) => {
        if (instance.mcp?.token !== MASKED_CONFIG_TOKEN) return instance;
        const existing = current.instances.find((candidate) => candidate.name === instance.name);
        if (existing?.mcp.auth.mode !== "token") return instance;
        return { ...instance, mcp: { ...instance.mcp, token: existing.mcp.auth.token } };
    });
    return { ...draft, mcp, web, instances };
}
