import {
    configInputError,
    parseConfigGlobalDraft,
    type ConfigGlobalDraft,
    type ControlGlobalConfig,
    Input,
} from "@portable-devshell/shared";

import { ConfigRegistry, createCoreConfigRegistry } from "../../domain/Registry.js";
import type { ConfigTomlDocument } from "../TomlCodec.js";

export class ControlGlobalTomlDocument {
    readonly #registry: ConfigRegistry;

    constructor(registry: ConfigRegistry = createCoreConfigRegistry()) {
        this.#registry = registry;
    }

    decode(document: ConfigTomlDocument): ConfigGlobalDraft {
        const config = readVersionedTomlRecord(document, 2);
        const unknown = Object.keys(config).find((key) => !this.#registry.has(key));
        if (unknown !== undefined)
            throw configInputError("parse", [unknown], "config.field.unknown", "is not supported");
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
                token: config.web.auth.mode === "token" ? config.web.auth.token : undefined,
            },
        });
    }
}

export function readVersionedTomlRecord(
    document: ConfigTomlDocument,
    expectedVersion: number,
): Record<string, unknown> {
    const record = Input.record(document, "config", () =>
        configInputError("parse", [], "config.document.object", "must be an object"),
    );
    if (typeof record.version !== "number" || !Number.isSafeInteger(record.version)) {
        throw configInputError(
            "parse",
            ["version"],
            "config.document.versionType",
            "must be an integer",
        );
    }
    if (record.version !== expectedVersion) {
        throw configInputError(
            "parse",
            ["version"],
            "config.document.versionUnsupported",
            `must be ${expectedVersion}`,
        );
    }
    const { version: _version, ...rest } = record;
    return rest;
}
