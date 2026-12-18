import {
    configInputError,
    parseConfigGlobalDraft,
    type ConfigGlobalDraft,
    type ControlGlobalConfig,
    Input,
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
        const record = Input.record(document, "config", () =>
            configInputError("parse", [], "config.document.object", "must be an object"),
        );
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
        return Input.compactDeep<ConfigTomlDocument>({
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
                        ? Input.compact({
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
                        ? Input.compact(config.web.auth.oauth2)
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
