import {
    configInputError,
    parseConfigGlobalDraft,
    type ConfigGlobalDraft,
    type ControlGlobalConfig,
} from "@portable-devshell/shared";

import {
    ConfigRegistry,
    createCoreConfigRegistry,
} from "../../domain/Registry.js";
import type { ConfigTomlDocument } from "../TomlCodec.js";

export class ControlGlobalTomlDocument {
    readonly #registry: ConfigRegistry;

    constructor(registry: ConfigRegistry = createCoreConfigRegistry()) {
        this.#registry = registry;
    }

    decode(document: ConfigTomlDocument): ConfigGlobalDraft {
        const record = asRecord(document);
        const version = readDocumentVersion(record.version);
        if (version !== 2) {
            throw configInputError(
                "parse",
                ["version"],
                "config.document.versionUnsupported",
                "must be 2",
            );
        }
        if (record.instances !== undefined) {
            throw configInputError(
                "parse",
                ["instances"],
                "config.document.legacyInstances",
                "is not supported; move instances into ~/.devshell/control/instances/*.toml",
            );
        }
        const { version: _version, ...config } = record;
        assertRegisteredGlobalDomains(config, this.#registry);
        return parseConfigGlobalDraft(config);
    }

    encode(config: ControlGlobalConfig): ConfigTomlDocument {
        return compact({
            version: 2,
            control: {
                artifactDirectTransfer: config.control.artifactDirectTransfer,
                defaultInstance: config.control.defaultInstance,
                logLevel: config.control.logLevel,
            },
            mcp: {
                additionalBaseUrls: config.mcp.additionalBaseUrls,
                enabled: config.mcp.enabled,
                listenHost: config.mcp.listenHost,
                listenPort: config.mcp.listenPort,
                modelOutput: config.mcp.modelOutput,
                oauth2:
                    config.mcp.oauth2.approval === "token"
                        ? compact({
                              approval: config.mcp.oauth2.approval,
                              token: config.mcp.oauth2.token,
                          })
                        : { approval: config.mcp.oauth2.approval },
                publicBaseUrl: config.mcp.publicBaseUrl,
            },
            network:
                config.network === undefined
                    ? undefined
                    : {
                          advertisePorts: config.network.advertisePorts,
                          direct: config.network.direct,
                          excludeInterfaces: config.network.excludeInterfaces,
                          iceCandidates: config.network.iceCandidates ?? [],
                          includeInterfaces: config.network.includeInterfaces,
                          listenHost: config.network.listenHost,
                          listenPort: config.network.listenPort,
                          mode: config.network.mode,
                          publicBaseUrl: config.network.publicBaseUrl,
                          stunServers: config.network.stunServers,
                          udpPortMax: config.network.udpPortMax,
                          udpPortMin: config.network.udpPortMin,
                      },
            web: {
                auth: config.web.auth.mode,
                enabled: config.web.enabled,
                listenHost: config.web.listenHost,
                listenPort: config.web.listenPort,
                oauth2:
                    config.web.auth.mode === "oauth2"
                        ? compact(config.web.auth.oauth2)
                        : undefined,
                publicBaseUrl: config.web.publicBaseUrl,
                token:
                    config.web.auth.mode === "token"
                        ? config.web.auth.token
                        : undefined,
            },
        });
    }
}

function assertRegisteredGlobalDomains(
    config: Record<string, unknown>,
    registry: ConfigRegistry,
): void {
    const unknown = Object.keys(config).find((key) => !registry.has(key));
    if (unknown === undefined) return;
    throw configInputError(
        "parse",
        [unknown],
        "config.field.unknown",
        "is not supported",
    );
}

function readDocumentVersion(value: unknown): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        throw configInputError(
            "parse",
            ["version"],
            "config.document.versionType",
            "must be an integer",
        );
    }
    return value;
}

function asRecord(value: unknown): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw configInputError(
            "parse",
            [],
            "config.document.object",
            "must be an object",
        );
    }
    return value as Record<string, unknown>;
}

function compact(value: unknown): ConfigTomlDocument {
    return compactValue(value) as ConfigTomlDocument;
}

function compactValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(compactValue);
    if (typeof value !== "object" || value === null || value instanceof Date)
        return value;
    return Object.fromEntries(
        Object.entries(value)
            .filter(([, entry]) => entry !== undefined)
            .map(([key, entry]) => [key, compactValue(entry)]),
    );
}
