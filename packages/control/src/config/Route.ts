import {
    CONTROL_CONFIG_CORE_JSON_SCHEMA,
    controlErrorCodes,
    createRemoteError,
    getControlConfigCoreJsonSchema,
    requirePort,
    type ControlConfigJsonSchemaSection,
    type JsonValue,
    type MessageStream,
} from "@portable-devshell/shared";
import { defineControlObject, ownerRead, ownerWrite, type ControlObjectSpec } from "../util/ControlObject.js";
import { isRecord, readRevisionFromPayload } from "../util/Input.js";

const CORE_SCHEMA_SECTIONS = new Set<ControlConfigJsonSchemaSection>(["control", "mcp", "network", "web", "instance"]);

export interface ConfigDomainSchemaProvider {
    get(id: string): { readonly exports?: Readonly<Record<string, unknown>>; readonly id: string; readonly owner: unknown; readonly schema?: unknown } | undefined;
    list(): readonly { readonly exports?: Readonly<Record<string, unknown>>; readonly id: string; readonly owner: unknown; readonly schema?: unknown }[];
}

export interface ConfigChangeStream {
    readonly revision: number;
    subscribe(stream: MessageStream, fromRevision: number): void;
}

export interface ConfigEditorPort {
    getConfigView(): JsonValue;
    reload?(): Promise<JsonValue>;
    updateConfig(params?: JsonValue): Promise<JsonValue>;
    updateMcpConfig(params?: JsonValue): Promise<JsonValue>;
    updateWebConfig(params?: JsonValue): Promise<JsonValue>;
    validateConfigDraft(params?: JsonValue): JsonValue;
}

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
    changes: ConfigChangeStream,
    schemaRegistry?: ConfigDomainSchemaProvider,
): ControlObjectSpec {
    const config = () => requirePort(service, "Config editing is not available.");
    return defineControlObject({
        objectId: "/config",
        methods: {
            get: ownerRead(() => config().getConfigView()),
            ...(service?.reload ? { reload: ownerWrite(async () => await config().reload!()) } : {}),
            schema: ownerRead((input) => resolveControlConfigSchema(input, schemaRegistry)),
            snapshot: ownerRead(() => ({ revision: changes.revision, view: config().getConfigView() }) as unknown as JsonValue),
            update: ownerWrite(async (input) => await config().updateConfig(input)),
            updateMcpEndpoint: ownerWrite(async (input) => await config().updateMcpConfig(input)),
            updateWeb: ownerWrite(async (input) => await config().updateWebConfig(input)),
            validate: ownerRead((input) => config().validateConfigDraft(input)),
        },
        subscribe: (stream, request) => {
            changes.subscribe(stream, readRevisionFromPayload(request.payload, "config.subscribe"));
        },
    });
}

export function createConfigSectionControlObjects(
    service: ConfigEditorPort | undefined,
    schemaRegistry?: ConfigDomainSchemaProvider,
): readonly ControlObjectSpec[] {
    if (!service) return [];
    const section = (name: "control" | "mcp" | "web" | "network") => defineControlObject({
        objectId: `/config/${name}`,
        nodeKind: "state",
        methods: {
            get: ownerRead(() => {
                const view = service.getConfigView();
                return (isRecord(view) ? (view[name] ?? null) : null) as JsonValue;
            }),
            schema: ownerRead(() => resolveControlConfigSchema({ domain: name }, schemaRegistry)),
            ...(name === "mcp"
                ? { update: ownerWrite(async (input) => await service.updateMcpConfig(input)) }
                : name === "web"
                  ? { update: ownerWrite(async (input) => await service.updateWebConfig(input)) }
                  : name === "control"
                    ? { update: ownerWrite(async (input) => await service.updateConfig({ control: input ?? {} })) }
                    : {}),
        },
    });
    return [section("control"), section("mcp"), section("web"), section("network")];
}
