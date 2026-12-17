import {
    requireOwnerControlSubject,
    requirePort,
    routeModule,
    type ControlPortDefinition,
    type JsonValue,
} from "@portable-devshell/shared";
import { ConfigChangeHub } from "./change/Config.js";
import { attachRevisionChangeStream, readRevisionFromPayload } from "../util/RevisionStream.js";

export interface ConfigEditorPort {
    getConfigView(): JsonValue;
    updateConfig(params?: JsonValue): Promise<JsonValue>;
    updateMcpConfig(params?: JsonValue): Promise<JsonValue>;
    updateWebConfig(params?: JsonValue): Promise<JsonValue>;
    validateConfigDraft(params?: JsonValue): JsonValue;
}

const SNAPSHOT_RETRIES = 8;

export function createConfigRouteModule(
    service: ConfigEditorPort | undefined,
    changes: ConfigChangeHub,
): ControlPortDefinition {
    const config = () => requirePort(service, "Config editing is not available.");
    return routeModule(
        "config",
        {
            get: () => config().getConfigView(),
            snapshot: () => readConfigSnapshot(config(), changes),
            validate: (request, context) => {
                requireOwnerControlSubject(context, "Validating Control configuration requires Owner authority under /control.");
                return config().validateConfigDraft(request.payload);
            },
            update: async (request, context) => {
                requireOwnerControlSubject(context, "Updating Control configuration requires Owner authority under /control.");
                return await config().updateConfig(request.payload);
            },
            updateMcpEndpoint: async (request, context) => {
                requireOwnerControlSubject(context, "Updating MCP configuration requires Owner authority under /control.");
                return await config().updateMcpConfig(request.payload);
            },
            updateWeb: async (request, context) => {
                requireOwnerControlSubject(context, "Updating Web configuration requires Owner authority under /control.");
                return await config().updateWebConfig(request.payload);
            },
        },
        {
            subscribe: (stream, request) => {
                attachRevisionChangeStream(
                    stream,
                    changes,
                    readConfigSubscriptionFromRevision(request.payload),
                    (change) => ({ paths: [...change.paths], revision: change.revision }),
                );
            },
        },
    );
}

export function readConfigSnapshot(service: ConfigEditorPort, changes: ConfigChangeHub): JsonValue {
    for (let attempt = 0; attempt < SNAPSHOT_RETRIES; attempt += 1) {
        const before = changes.revision;
        const view = service.getConfigView();
        const after = changes.revision;
        if (before === after) return { revision: after, view } as unknown as JsonValue;
    }
    return { revision: changes.revision, view: service.getConfigView() } as unknown as JsonValue;
}

export function readConfigSubscriptionFromRevision(payload?: JsonValue): number {
    return readRevisionFromPayload(payload, "config.subscribe");
}
