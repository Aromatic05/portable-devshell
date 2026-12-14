import {
    createProcessTransport,
    type JsonValue,
} from "@portable-devshell/shared";

import {
    defineMethod,
    defineNamespace,
    requirePort,
    requireString,
    type ControlNamespaceDeps,
} from "./Builder.js";

interface RawInstanceInfo {
    active: boolean;
    description?: string;
    enabled: boolean;
    mcpEnabled: boolean;
    name: string;
    provider: string;
    tags?: string[];
}

const NATIVE_LIST_OUTPUT_SCHEMA: JsonValue = {
    items: {
        properties: {
            active: { type: "boolean" },
            description: { type: "string" },
            enabled: { type: "boolean" },
            mcpEnabled: { type: "boolean" },
            name: { type: "string" },
            provider: { type: "string" },
            tags: { items: { type: "string" }, type: "array" },
        },
        required: ["active", "enabled", "mcpEnabled", "name", "provider"],
        type: "object",
    },
    type: "array",
};

const MODEL_AUTO_LIST_OUTPUT_SCHEMA: JsonValue = {
    items: {
        properties: {
            current: { type: "boolean" },
            description: { type: "string" },
            enabled: { type: "boolean" },
            name: { type: "string" },
            provider: { type: "string" },
            tags: { items: { type: "string" }, type: "array" },
        },
        required: ["current", "name", "provider", "enabled"],
        type: "object",
    },
    type: "array",
};

const MODEL_MANUAL_LIST_OUTPUT_SCHEMA: JsonValue = {
    items: {
        properties: {
            current: { type: "boolean" },
            description: { type: "string" },
            enabled: { type: "boolean" },
            handle: { type: "string" },
            provider: { type: "string" },
            tags: { items: { type: "string" }, type: "array" },
        },
        required: ["current", "provider", "enabled"],
        type: "object",
    },
    type: "array",
};

const NAME_REQUIRED_SCHEMA: JsonValue = {
    additionalProperties: false,
    properties: { name: { type: "string" } },
    required: ["name"],
    type: "object",
};

export const INSTANCE_NAMESPACE = defineNamespace({
    callable: true,
    describeCallable: (principal) => {
        if (principal.audience === "native") {
            return {
                callableExample:
                    'const peer = devshell.instance({ name: "demo-remote", workspace: "/srv/app" }); await peer.bash.run({ command: "uname -a" });',
                callableSignature:
                    "(target: { name?: string; workspace: string }): InstanceHandle",
            };
        }
        if (principal.autoRemote === true) {
            return {
                callableExample:
                    'const peer = devshell.instance("demo-remote"); await peer.bash.run({ command: "uname -a" });',
                callableSignature:
                    "(target: string | { name?: string; workspace?: string }): InstanceHandle",
            };
        }
        return {
            callableExample:
                'const peer = devshell.instance({ handle: "<ih-... from devshell.instance.list()>", workspace: "/srv/app" }); await peer.file.glob({ patterns: ["**/*"] });',
            callableSignature:
                "(target: { handle?: string; workspace?: string }): InstanceHandle",
        };
    },
    id: "instance",
    methods: [
        defineMethod({
            audiences: ["native", "model"],
            describe: (principal) => {
                if (principal.audience !== "model") return undefined;
                if (principal.autoRemote === true) {
                    return {
                        outputSchema: MODEL_AUTO_LIST_OUTPUT_SCHEMA,
                        summary:
                            "List ACL-allowed DevShell instances (optionally filtered by tag; current has current: true; peer instances can be targeted via devshell.instance({ name, workspace? })).",
                    };
                }
                return {
                    outputSchema: MODEL_MANUAL_LIST_OUTPUT_SCHEMA,
                    summary:
                        "List visible DevShell instances (current has current: true; peer instances expose opaque handle values for devshell.instance({ handle, workspace })).",
                };
            },
            example: 'await devshell.instance.list() // or { tag: "prod" }',
            handler: async (input, context, deps) => {
                const tagFilter =
                    typeof input.tag === "string" && input.tag.trim().length > 0
                        ? input.tag.trim()
                        : undefined;
                const rawAll = listRawInstances(deps);
                const raw =
                    tagFilter === undefined
                        ? rawAll
                        : rawAll.filter(
                              (item) => item.tags?.includes(tagFilter) === true,
                          );
                if (context.audience !== "model") {
                    return raw as unknown as JsonValue;
                }
                const allowed =
                    context.instance === undefined
                        ? raw
                        : raw.filter((item) =>
                              deps.targets.isRemoteAllowed(
                                  context.instance,
                                  item.name,
                              ),
                          );
                if (
                    context.ctxId === undefined ||
                    deps.options.contexts === undefined
                ) {
                    if (context.autoRemote === true) {
                        return allowed.map((item) => ({
                            current: item.name === context.instance,
                            ...metadataFields(item),
                            enabled: item.enabled,
                            name: item.name,
                            provider: item.provider,
                        }));
                    }
                    return allowed
                        .filter((item) => item.name === context.instance)
                        .map((item) => ({
                            current: true,
                            ...metadataFields(item),
                            enabled: item.enabled,
                            provider: item.provider,
                        }));
                }
                const projected: JsonValue[] = [];
                for (const item of allowed) {
                    if (item.name === context.instance) {
                        try {
                            await deps.options.contexts.registry.assertInstanceAvailable(
                                context.ctxId,
                                item.name,
                            );
                        } catch {
                            continue;
                        }
                        projected.push({
                            current: true,
                            ...metadataFields(item),
                            enabled: item.enabled,
                            ...(context.autoRemote === true
                                ? { name: item.name }
                                : {}),
                            provider: item.provider,
                        });
                        continue;
                    }
                    const reference =
                        await deps.options.contexts.registry.referenceInstance(
                            context.ctxId,
                            item.name,
                        );
                    if (reference === undefined) continue;
                    projected.push({
                        current: false,
                        ...metadataFields(item),
                        enabled: item.enabled,
                        ...(context.autoRemote === true
                            ? { name: item.name }
                            : reference.handle === undefined
                              ? {}
                              : { handle: reference.handle }),
                        provider: item.provider,
                    });
                }
                return projected;
            },
            inputSchema: {
                additionalProperties: false,
                properties: {
                    tag: { type: "string" },
                },
                type: "object",
            },
            name: "list",
            outputSchema: NATIVE_LIST_OUTPUT_SCHEMA,
            summary:
                "List configured and active DevShell instances (optionally filtered by tag).",
        }),
        defineMethod({
            audiences: ["native", "model"],
            describe: (principal) => {
                if (
                    principal.audience !== "model" ||
                    principal.autoRemote === true
                ) {
                    return undefined;
                }
                return {
                    example:
                        'await devshell.instance.status() // or { handle: "<ih-...>" }',
                    inputSchema: {
                        additionalProperties: false,
                        properties: { handle: { type: "string" } },
                        type: "object",
                    },
                    summary:
                        "Read runtime status for the current instance (omit handle) or a peer instance by opaque handle.",
                };
            },
            example: 'await devshell.instance.status({ name: "demo-local" })',
            handler: async (input, context, deps) => {
                const resolved = await deps.targets.resolveObservedInstance(
                    input,
                    context,
                );
                const process = createProcessTransport(
                    deps.options.endpoint,
                    resolved.name,
                );
                const envelope = await process.snapshot(context.signal);
                const snapshot = envelope.snapshot as unknown as JsonValue;
                return context.audience === "model"
                    ? redactModelInstanceIdentity(
                          snapshot,
                          resolved.name,
                          resolved.label,
                      )
                    : snapshot;
            },
            inputSchema: {
                additionalProperties: false,
                properties: {
                    handle: { type: "string" },
                    name: { type: "string" },
                },
                type: "object",
            },
            name: "status",
            summary:
                "Read runtime status for an instance (pass name in native mode, or handle/current name in model mode).",
        }),
        defineMethod({
            audiences: ["native"],
            example: 'await devshell.instance.start({ name: "demo-local" })',
            handler: async (input, context, deps) => {
                const name = requireString(input, "name");
                const process = createProcessTransport(
                    deps.options.endpoint,
                    name,
                );
                const handle = await process.start({ signal: context.signal });
                return (await handle.snapshot) as unknown as JsonValue;
            },
            inputSchema: NAME_REQUIRED_SCHEMA,
            name: "start",
            requireLocalOwner: true,
            summary: "Start the worker daemon for an instance.",
        }),
        defineMethod({
            audiences: ["native"],
            example: 'await devshell.instance.stop({ name: "demo-local" })',
            handler: async (input, context, deps) => {
                const name = requireString(input, "name");
                const process = createProcessTransport(
                    deps.options.endpoint,
                    name,
                );
                return (await process.stop(
                    context.signal,
                )) as unknown as JsonValue;
            },
            inputSchema: NAME_REQUIRED_SCHEMA,
            name: "stop",
            requireLocalOwner: true,
            summary: "Stop the worker daemon for an instance.",
        }),
        defineMethod({
            audiences: ["native", "model"],
            describe: (principal) => {
                if (
                    principal.audience !== "model" ||
                    principal.autoRemote === true
                ) {
                    return undefined;
                }
                return {
                    example:
                        'await devshell.instance.logs({ limit: 50 }) // or { handle: "<ih-...>", limit: 50 }',
                    inputSchema: {
                        additionalProperties: false,
                        properties: {
                            handle: { type: "string" },
                            limit: { type: "integer" },
                        },
                        type: "object",
                    },
                    summary:
                        "Read recent worker logs for the current instance (omit handle) or a peer instance by opaque handle.",
                };
            },
            example:
                'await devshell.instance.logs({ name: "demo-local", limit: 50 })',
            handler: async (input, context, deps) => {
                const resolved = await deps.targets.resolveObservedInstance(
                    input,
                    context,
                );
                const limit =
                    typeof input.limit === "number" ? input.limit : undefined;
                const process = createProcessTransport(
                    deps.options.endpoint,
                    resolved.name,
                );
                const logs = (await process.readLogs(
                    limit === undefined ? undefined : { limit },
                    context.signal,
                )) as unknown as JsonValue;
                return context.audience === "model"
                    ? redactModelInstanceIdentity(
                          logs,
                          resolved.name,
                          resolved.label,
                      )
                    : logs;
            },
            inputSchema: {
                additionalProperties: false,
                properties: {
                    handle: { type: "string" },
                    limit: { type: "integer" },
                    name: { type: "string" },
                },
                type: "object",
            },
            name: "logs",
            summary: "Read recent worker logs for an instance.",
        }),
        defineMethod({
            audiences: ["native"],
            handler: async (input, _context, deps) => {
                const editor = requirePort(
                    deps.options.instanceEditor,
                    "Instance editing",
                );
                return await editor.enableInstance({
                    instanceName: requireString(input, "name"),
                });
            },
            inputSchema: NAME_REQUIRED_SCHEMA,
            name: "enable",
            requireLocalOwner: true,
            summary: "Enable a disabled instance.",
        }),
        defineMethod({
            audiences: ["native"],
            handler: async (input, _context, deps) => {
                const editor = requirePort(
                    deps.options.instanceEditor,
                    "Instance editing",
                );
                return await editor.disableInstance({
                    instanceName: requireString(input, "name"),
                });
            },
            inputSchema: NAME_REQUIRED_SCHEMA,
            name: "disable",
            requireLocalOwner: true,
            summary: "Disable an enabled instance.",
        }),
        defineMethod({
            audiences: ["native"],
            handler: async (input, _context, deps) => {
                const editor = requirePort(
                    deps.options.instanceEditor,
                    "Instance editing",
                );
                return await editor.deleteInstance({
                    instanceName: requireString(input, "name"),
                });
            },
            inputSchema: NAME_REQUIRED_SCHEMA,
            name: "delete",
            requireLocalOwner: true,
            summary: "Delete an instance configuration.",
        }),
        defineMethod({
            audiences: ["native"],
            handler: async (input, _context, deps) => {
                const create = requirePort(
                    deps.options.instanceCreate,
                    "Instance creation",
                );
                return (await create.createInstance(
                    input,
                )) as unknown as JsonValue;
            },
            inputSchema: { additionalProperties: true, type: "object" },
            name: "create",
            requireLocalOwner: true,
            summary: "Create a new instance from a validated draft object.",
        }),
    ],
    scopeLevel: "control",
    summary: "Instance lifecycle management and InstanceHandle factory.",
});

function listRawInstances(deps: ControlNamespaceDeps): RawInstanceInfo[] {
    const configured = deps.options.config?.().instances;
    if (configured !== undefined) {
        return configured.map((item) => {
            const runtime = deps.options.instances.get(item.name);
            return {
                active: runtime !== undefined,
                ...(item.description === undefined
                    ? {}
                    : { description: item.description }),
                enabled: item.enabled,
                mcpEnabled: item.mcp.enabled,
                name: item.name,
                provider: item.provider,
                ...(item.tags === undefined || item.tags.length === 0
                    ? {}
                    : { tags: [...item.tags] }),
            };
        });
    }
    return deps.options.instances.list().map((item) => ({
        active: true,
        ...(item.config.description === undefined
            ? {}
            : { description: item.config.description }),
        enabled: true,
        mcpEnabled: item.config.mcpEnabled,
        name: item.config.name,
        provider: item.config.provider,
        ...(item.config.tags === undefined || item.config.tags.length === 0
            ? {}
            : { tags: [...item.config.tags] }),
    }));
}

function metadataFields(item: {
    description?: string;
    tags?: readonly string[];
}): Record<string, JsonValue> {
    return {
        ...(item.description === undefined
            ? {}
            : { description: item.description }),
        ...(item.tags === undefined || item.tags.length === 0
            ? {}
            : { tags: [...item.tags] }),
    };
}

function redactModelInstanceIdentity(
    value: JsonValue,
    rawName: string,
    label: string,
): JsonValue {
    if (Array.isArray(value)) {
        return value.map((entry) =>
            redactModelInstanceIdentity(entry, rawName, label),
        );
    }
    if (typeof value === "object" && value !== null) {
        const next: Record<string, JsonValue> = {};
        for (const [key, entry] of Object.entries(value)) {
            if (
                (key === "instance" ||
                    key === "instanceName" ||
                    key === "name") &&
                entry === rawName
            ) {
                next[key] = label;
            } else {
                next[key] = redactModelInstanceIdentity(entry, rawName, label);
            }
        }
        return next;
    }
    return value;
}
