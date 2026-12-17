import {
    CONTROL_CONFIG_CORE_JSON_SCHEMA,
    controlErrorCodes,
    createRemoteError,
    getControlConfigCoreJsonSchema,
    requirePort,
    type ControlConfigJsonSchemaSection,
    type JsonValue,
} from "@portable-devshell/shared";
import { ConfigChangeHub } from "./change/Config.js";
import { defineControlObject, ownerRead, ownerWrite, type ControlObjectSpec } from "../util/ControlObject.js";
import { attachRevisionChangeStream, readRevisionFromPayload } from "../util/RevisionStream.js";

const CORE_SCHEMA_SECTIONS = new Set<ControlConfigJsonSchemaSection>(["control", "mcp", "network", "web", "instance"]);

export interface ConfigDomainSchemaProvider {
    get(id: string): { readonly exports?: Readonly<Record<string, unknown>>; readonly id: string; readonly owner: unknown; readonly schema?: unknown } | undefined;
    list(): readonly { readonly exports?: Readonly<Record<string, unknown>>; readonly id: string; readonly owner: unknown; readonly schema?: unknown }[];
}

export interface ConfigEditorPort {
    getConfigView(): JsonValue;
    updateConfig(params?: JsonValue): Promise<JsonValue>;
    updateMcpConfig(params?: JsonValue): Promise<JsonValue>;
    updateWebConfig(params?: JsonValue): Promise<JsonValue>;
    validateConfigDraft(params?: JsonValue): JsonValue;
}

const SNAPSHOT_RETRIES = 8;
const isRecord = (v: unknown): v is Record<string, JsonValue> => typeof v === "object" && v !== null && !Array.isArray(v);

export function resolveControlConfigSchema(input: JsonValue | undefined, registry?: ConfigDomainSchemaProvider): JsonValue {
    let domain: string | undefined;
    if (input !== undefined && input !== null) {
        if (!isRecord(input)) throw createRemoteError({ code: controlErrorCodes.invalidTarget, message: "config.schema input must be an object.", retryable: false });
        if (input.domain !== undefined && input.domain !== null) {
            if (typeof input.domain !== "string" || !input.domain.trim()) {
                throw createRemoteError({ code: controlErrorCodes.invalidTarget, message: "config.schema domain must be a non-empty string.", retryable: false });
            }
            domain = input.domain.trim();
        }
    }
    if (domain === undefined) {
        const domains: Record<string, unknown> = {};
        for (const def of registry?.list() ?? []) domains[def.id] = { exports: def.exports, owner: def.owner, schema: def.schema };
        return { core: CONTROL_CONFIG_CORE_JSON_SCHEMA, domains } as unknown as JsonValue;
    }
    if (domain === "core") return { core: CONTROL_CONFIG_CORE_JSON_SCHEMA } as unknown as JsonValue;
    if (CORE_SCHEMA_SECTIONS.has(domain as ControlConfigJsonSchemaSection)) {
        return { domain, schema: getControlConfigCoreJsonSchema(domain as ControlConfigJsonSchemaSection) } as unknown as JsonValue;
    }
    const found = registry?.get(domain);
    if (!found) throw createRemoteError({ code: controlErrorCodes.invalidTarget, message: `Unknown config domain "${domain}".`, retryable: false });
    return { domain: found.id, exports: found.exports, owner: found.owner, schema: found.schema } as unknown as JsonValue;
}

export function createConfigControlObject(
    service: ConfigEditorPort | undefined,
    changes: ConfigChangeHub,
    schemaRegistry?: ConfigDomainSchemaProvider,
): ControlObjectSpec {
    const config = () => requirePort(service, "Config editing is not available.");
    return defineControlObject({
        objectId: "config",
        methods: {
            get: ownerRead(() => config().getConfigView()),
            schema: ownerRead((input) => resolveControlConfigSchema(input, schemaRegistry)),
            snapshot: ownerRead(() => readConfigSnapshot(config(), changes)),
            update: ownerWrite(async (input) => await config().updateConfig(input)),
            updateMcpEndpoint: ownerWrite(async (input) => await config().updateMcpConfig(input)),
            updateWeb: ownerWrite(async (input) => await config().updateWebConfig(input)),
            validate: ownerRead((input) => config().validateConfigDraft(input)),
        },
        subscribe: (stream, request) => {
            attachRevisionChangeStream(
                stream,
                changes,
                readConfigSubscriptionFromRevision(request.payload),
                (change) => ({ paths: [...change.paths], revision: change.revision }),
            );
        },
    });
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
