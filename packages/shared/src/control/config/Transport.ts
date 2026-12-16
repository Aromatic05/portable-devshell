import { createObjectClient } from "../../client/Object.js";
import {
    type EventStreamPort,
    EventStreamReader,
    readStreamGapPayload,
} from "../../client/Stream.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type { JsonValue } from "../../types/Json.js";
import {
    type ConfigChangeEvent,
    type ConfigSnapshot,
    readConfigChangeEvent,
    readConfigSnapshot,
} from "./Revision.js";
import type {
    ConfigBatchUpdateRequest,
    ConfigDraft,
    ConfigUpdateMcpRequest,
    ConfigUpdateWebRequest,
    ConfigView,
} from "./Model.js";
export interface ConfigTransport {
    get(): Promise<ConfigView>;
    schema?(domain?: string): Promise<JsonValue>;
    snapshot(): Promise<ConfigSnapshot>;
    subscribe(fromRevision: number): Promise<EventStreamPort<ConfigChangeEvent>>;
    update(request: ConfigBatchUpdateRequest, signal?: AbortSignal): Promise<ConfigView>;
    updateMcpEndpoint(request: ConfigUpdateMcpRequest, signal?: AbortSignal): Promise<ConfigView>;
    updateWeb(request: ConfigUpdateWebRequest, signal?: AbortSignal): Promise<ConfigView>;
    validate(draft: ConfigDraft): Promise<ConfigView>;
}

export function createConfigTransport(endpoint: Endpoint): ConfigTransport {
    const objects = createObjectClient(endpoint);
    return {
        get: () => objects.invoke<ConfigView>("/control/config", "get"),
        schema: (domain) =>
            objects.invoke<JsonValue>(
                "/control/config",
                "schema",
                domain === undefined ? undefined : { domain },
            ),
        snapshot: async () =>
            readConfigSnapshot(
                await objects.invoke<JsonValue>("/control/config", "snapshot"),
            ),
        subscribe: async (fromRevision) =>
            new EventStreamReader<ConfigChangeEvent>(
                await objects.subscribe("/control/config", { fromRevision }),
                {
                    decodeEvent: readConfigChangeEvent,
                    readGap: readStreamGapPayload,
                },
            ),
        update: (request, signal) =>
            objects.invoke<ConfigView>("/control/config", "update", request, { signal }),
        updateMcpEndpoint: (request, signal) =>
            objects.invoke<ConfigView>(
                "/control/config",
                "updateMcpEndpoint",
                request,
                { signal },
            ),
        updateWeb: (request, signal) =>
            objects.invoke<ConfigView>("/control/config", "updateWeb", request, { signal }),
        validate: (draft) =>
            objects.invoke<ConfigView>("/control/config", "validate", draft),
    };
}
