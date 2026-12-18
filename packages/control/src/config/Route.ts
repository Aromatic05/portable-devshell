import {
    CONTROL_CONFIG_CORE_JSON_SCHEMA,
    controlErrorCodes,
    createRemoteError,
    getControlConfigCoreJsonSchema,
    requirePort,
    type ControlConfigJsonSchemaSection,
    type ControlInstanceLoadFailure,
    type JsonValue,
    type MessageStream,
    ControlObject,
    Errors,
    Input,
    type ControlObjectSpec,
} from "@portable-devshell/shared";

const CORE_SCHEMA_SECTIONS = new Set<ControlConfigJsonSchemaSection>([
    "control",
    "mcp",
    "network",
    "web",
    "instance",
]);

export interface ConfigDomainSchemaProvider {
    get(id: string):
        | {
              readonly exports?: Readonly<Record<string, unknown>>;
              readonly id: string;
              readonly owner: unknown;
              readonly schema?: unknown;
          }
        | undefined;
    list(): readonly {
        readonly exports?: Readonly<Record<string, unknown>>;
        readonly id: string;
        readonly owner: unknown;
        readonly schema?: unknown;
    }[];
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

export function resolveControlConfigSchema(
    input: JsonValue | undefined,
    registry?: ConfigDomainSchemaProvider,
): JsonValue {
    let domain: string | undefined;
    if (input !== undefined && input !== null) {
        if (!Input.isRecord(input))
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: "config.schema input must be an object.",
                retryable: false,
            });
        if (input.domain !== undefined && input.domain !== null) {
            if (typeof input.domain !== "string" || !input.domain.trim()) {
                throw createRemoteError({
                    code: controlErrorCodes.invalidTarget,
                    message: "config.schema domain must be a non-empty string.",
                    retryable: false,
                });
            }
            domain = input.domain.trim();
        }
    }
    if (domain === undefined) {
        const domains: Record<string, unknown> = {};
        for (const def of registry?.list() ?? [])
            domains[def.id] = { exports: def.exports, owner: def.owner, schema: def.schema };
        return { core: CONTROL_CONFIG_CORE_JSON_SCHEMA, domains } as unknown as JsonValue;
    }
    if (domain === "core") return { core: CONTROL_CONFIG_CORE_JSON_SCHEMA } as unknown as JsonValue;
    if (CORE_SCHEMA_SECTIONS.has(domain as ControlConfigJsonSchemaSection)) {
        return {
            domain,
            schema: getControlConfigCoreJsonSchema(domain as ControlConfigJsonSchemaSection),
        } as unknown as JsonValue;
    }
    const found = registry?.get(domain);
    if (!found)
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            message: `Unknown config domain "${domain}".`,
            retryable: false,
        });
    return {
        domain: found.id,
        exports: found.exports,
        owner: found.owner,
        schema: found.schema,
    } as unknown as JsonValue;
}

export function createConfigControlObject(
    service: ConfigEditorPort | undefined,
    changes: ConfigChangeStream,
    schemaRegistry?: ConfigDomainSchemaProvider,
): ControlObjectSpec {
    const config = () => requirePort(service, "Config editing is not available.");
    return ControlObject.define({
        objectId: "/config",
        methods: {
            get: ControlObject.ownerRead(() => config().getConfigView()),
            ...(service?.reload
                ? { reload: ControlObject.ownerWrite(async () => await config().reload!()) }
                : {}),
            schema: ControlObject.ownerRead((input) =>
                resolveControlConfigSchema(input, schemaRegistry),
            ),
            snapshot: ControlObject.ownerRead(
                () =>
                    ({
                        revision: changes.revision,
                        view: config().getConfigView(),
                    }) as unknown as JsonValue,
            ),
            update: ControlObject.ownerWrite(async (input) => await config().updateConfig(input)),
            updateMcpEndpoint: ControlObject.ownerWrite(
                async (input) => await config().updateMcpConfig(input),
            ),
            updateWeb: ControlObject.ownerWrite(
                async (input) => await config().updateWebConfig(input),
            ),
            validate: ControlObject.ownerRead((input) => config().validateConfigDraft(input)),
        },
        subscribe: (stream, request) => {
            changes.subscribe(stream, Input.revision(request.payload, "config.subscribe"));
        },
    });
}

export function createConfigSectionControlObjects(
    service: ConfigEditorPort | undefined,
    schemaRegistry?: ConfigDomainSchemaProvider,
    instanceLoadFailures?: () => readonly ControlInstanceLoadFailure[],
): readonly ControlObjectSpec[] {
    if (!service) return [];
    const section = (name: "control" | "mcp" | "web" | "network") =>
        ControlObject.define({
            objectId: `/config/${name}`,
            nodeKind: "state",
            methods: {
                get: ControlObject.ownerRead(() => {
                    const view = service.getConfigView();
                    return (Input.isRecord(view) ? (view[name] ?? null) : null) as JsonValue;
                }),
                schema: ControlObject.ownerRead(() =>
                    resolveControlConfigSchema({ domain: name }, schemaRegistry),
                ),
                ...(name === "mcp"
                    ? {
                          update: ControlObject.ownerWrite(
                              async (input) => await service.updateMcpConfig(input),
                          ),
                      }
                    : name === "web"
                      ? {
                            update: ControlObject.ownerWrite(
                                async (input) => await service.updateWebConfig(input),
                            ),
                        }
                      : name === "control"
                        ? {
                              update: ControlObject.ownerWrite(
                                  async (input) =>
                                      await service.updateConfig({ control: input ?? {} }),
                              ),
                          }
                        : {}),
            },
        });
    const instances = ControlObject.define({
        objectId: "/config/instances",
        nodeKind: "collection",
        methods: {
            list: ControlObject.ownerRead(() => {
                const view = service.getConfigView();
                const list =
                    Input.isRecord(view) && Array.isArray(view.instances) ? view.instances : [];
                const failures = (instanceLoadFailures?.() ?? []).map((f) => ({
                    error: f.message,
                    name: f.instance,
                    status: "error",
                }));
                return { failures, instances: list } as unknown as JsonValue;
            }),
        },
        extraDefinitions: [
            {
                definition: {
                    id: "config.instance",
                    kind: "control",
                    methods: [
                        { name: "get", visibility: "owner" },
                        { name: "update", visibility: "owner" },
                        { name: "schema", visibility: "owner" },
                    ],
                    scope: "control",
                },
                handler: async (handle, method, input) => {
                    const name = handle.path.slice("/config/instances/".length);
                    if (method === "schema")
                        return resolveControlConfigSchema({ domain: "instance" }, schemaRegistry);
                    if (method === "get") {
                        const failure = instanceLoadFailures?.().find((f) => f.instance === name);
                        if (failure)
                            return {
                                error: failure.message,
                                name,
                                status: "error",
                            } as unknown as JsonValue;
                        const view = service.getConfigView();
                        const list =
                            Input.isRecord(view) && Array.isArray(view.instances)
                                ? view.instances
                                : [];
                        const found = list.find(
                            (item) => Input.isRecord(item) && item.name === name,
                        );
                        if (!found)
                            throw createRemoteError({
                                code: controlErrorCodes.instanceNotFound,
                                message: `Configured instance not found: ${name}`,
                                retryable: false,
                            });
                        return found as JsonValue;
                    }
                    if (method === "update")
                        return await service.updateConfig({
                            instance: { name, patch: Input.isRecord(input) ? input : {} },
                        });
                    throw Errors.invalidTarget(`Unsupported config.instance method: ${method}`);
                },
            },
        ],
    });
    return [section("control"), section("mcp"), section("web"), section("network"), instances];
}
