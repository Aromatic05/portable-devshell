import { bindObjectPath } from "../../client/Object.js";
import { type EventStreamPort, EventStreamReader, readStreamGapPayload } from "../../client/Stream.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type { JsonValue } from "../../types/Json.js";
import { type ConfigChangeEvent, type ConfigSnapshot, readConfigChangeEvent, readConfigSnapshot } from "./Revision.js";
import type { ConfigBatchUpdateRequest, ConfigDraft, ConfigUpdateMcpRequest, ConfigUpdateWebRequest, ConfigView } from "./Model.js";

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
    const obj = bindObjectPath(endpoint, "/control/config");
    return {
        get: () => obj.invoke("get"),
        schema: (domain) => obj.invoke("schema", domain === undefined ? undefined : { domain }),
        snapshot: async () => readConfigSnapshot(await obj.invoke("snapshot")),
        subscribe: async (fromRevision) => new EventStreamReader<ConfigChangeEvent>(
            await obj.subscribe({ fromRevision }),
            { decodeEvent: readConfigChangeEvent, readGap: readStreamGapPayload },
        ),
        update: (request, signal) => obj.invoke("update", request, { signal }),
        updateMcpEndpoint: (request, signal) => obj.invoke("updateMcpEndpoint", request, { signal }),
        updateWeb: (request, signal) => obj.invoke("updateWeb", request, { signal }),
        validate: (draft) => obj.invoke("validate", draft),
    };
}
