import { bindObjectPath } from "../../client/Object.js";
import { type EventStreamPort, EventStreamReader, readStreamGapPayload } from "../../client/Stream.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type { JsonValue } from "../../types/Json.js";
import type { ConfigBatchUpdateRequest, ConfigDraft, ConfigUpdateMcpRequest, ConfigUpdateWebRequest, ConfigView } from "./Model.js";

export interface ConfigSnapshot { revision: number; view: ConfigView; }
export interface ConfigChangeEvent { paths: string[]; revision: number; }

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

function readConfigSnapshot(value: JsonValue | undefined): ConfigSnapshot {
    const r = typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
    if (typeof r?.view !== "object" || r.view === null || Array.isArray(r.view) || typeof r.revision !== "number" || !Number.isSafeInteger(r.revision)) {
        throw new Error("Invalid Config snapshot.");
    }
    return { revision: r.revision, view: r.view as unknown as ConfigView };
}

function readConfigChangeEvent(value: JsonValue | undefined): ConfigChangeEvent {
    const r = typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
    if (!Array.isArray(r?.paths) || !r.paths.every((p) => typeof p === "string") || typeof r.revision !== "number" || !Number.isSafeInteger(r.revision)) {
        throw new Error("Invalid Config change event.");
    }
    return { paths: r.paths as string[], revision: r.revision };
}
