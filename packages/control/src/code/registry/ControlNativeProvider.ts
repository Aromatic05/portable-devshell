import {
    controlErrorCodes,
    createProcessTransport,
    createRemoteError,
    isRemoteInstanceAllowed,
    toConfigView,
    type JsonValue,
} from "@portable-devshell/shared";

import type {
    CodeExecutionPrincipal,
    CodeMethodDescriptor,
    CodeMethodInvocationContext,
    CodeObjectDescriptor,
    CodeObjectProvider,
    ControlNativeCodeObjectProviderOptions,
} from "../Api.js";

const INSTANCE_OBJECT: CodeObjectDescriptor = {
    callable: true,
    id: "instance",
    methods: [
        {
            audiences: ["native", "model"],
            example: 'await devshell.instance.list() // or { tag: "prod" }',
            inputSchema: {
                additionalProperties: false,
                properties: {
                    tag: { type: "string" },
                },
                type: "object",
            },
            name: "list",
            outputSchema: {
                items: {
                    properties: {
                        description: { type: "string" },
                        enabled: { type: "boolean" },
                        mcpEnabled: { type: "boolean" },
                        name: { type: "string" },
                        provider: { type: "string" },
                        tags: { items: { type: "string" }, type: "array" },
                    },
                    required: ["name", "provider", "enabled"],
                    type: "object",
                },
                type: "array",
            },
            summary: "List configured and active DevShell instances (optionally filtered by tag).",
        },
        {
            audiences: ["native", "model"],
            example: 'await devshell.instance.status({ name: "demo-local" })',
            inputSchema: {
                additionalProperties: false,
                properties: {
                    handle: { type: "string" },
                    name: { type: "string" },
                },
                type: "object",
            },
            name: "status",
            summary: "Read runtime status for an instance (pass name in native mode, or handle/current name in model mode).",
        },
        {
            audiences: ["native"],
            example: 'await devshell.instance.start({ name: "demo-local" })',
            inputSchema: {
                additionalProperties: false,
                properties: { name: { type: "string" } },
                required: ["name"],
                type: "object",
            },
            name: "start",
            summary: "Start the worker daemon for an instance.",
        },
        {
            audiences: ["native"],
            example: 'await devshell.instance.stop({ name: "demo-local" })',
            inputSchema: {
                additionalProperties: false,
                properties: { name: { type: "string" } },
                required: ["name"],
                type: "object",
            },
            name: "stop",
            summary: "Stop the worker daemon for an instance.",
        },
        {
            audiences: ["native", "model"],
            example: 'await devshell.instance.logs({ name: "demo-local", limit: 50 })',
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
        },
        {
            audiences: ["native"],
            inputSchema: {
                additionalProperties: false,
                properties: { name: { type: "string" } },
                required: ["name"],
                type: "object",
            },
            name: "enable",
            summary: "Enable a disabled instance.",
        },
        {
            audiences: ["native"],
            inputSchema: {
                additionalProperties: false,
                properties: { name: { type: "string" } },
                required: ["name"],
                type: "object",
            },
            name: "disable",
            summary: "Disable an enabled instance.",
        },
        {
            audiences: ["native"],
            inputSchema: {
                additionalProperties: false,
                properties: { name: { type: "string" } },
                required: ["name"],
                type: "object",
            },
            name: "delete",
            summary: "Delete an instance configuration.",
        },
        {
            audiences: ["native"],
            inputSchema: { additionalProperties: true, type: "object" },
            name: "create",
            summary: "Create a new instance from a validated draft object.",
        },
    ],
    scopeLevel: "control",
    summary: "Instance lifecycle management and InstanceHandle factory.",
};

const CONFIG_OBJECT: CodeObjectDescriptor = {
    id: "config",
    methods: [
        {
            audiences: ["native"],
            example: "await devshell.config.get()",
            inputSchema: { additionalProperties: false, properties: {}, type: "object" },
            name: "get",
            summary: "Read the redacted Control configuration view.",
        },
    ],
    scopeLevel: "control",
    summary: "Control configuration inspection.",
};

const EXTENSION_OBJECT: CodeObjectDescriptor = {
    id: "extension",
    methods: [
        {
            audiences: ["native"],
            example: "await devshell.extension.list()",
            inputSchema: { additionalProperties: false, properties: {}, type: "object" },
            name: "list",
            summary: "List installed Control extensions and their runtime state.",
        },
        {
            audiences: ["native"],
            example: 'await devshell.extension.inspect({ id: "artifact" })',
            inputSchema: {
                additionalProperties: false,
                properties: { id: { type: "string" } },
                required: ["id"],
                type: "object",
            },
            name: "inspect",
            summary: "Inspect one installed extension by id.",
        },
        {
            audiences: ["native"],
            inputSchema: {
                additionalProperties: false,
                properties: { id: { type: "string" } },
                required: ["id"],
                type: "object",
            },
            name: "enable",
            summary: "Enable an installed extension.",
        },
        {
            audiences: ["native"],
            inputSchema: {
                additionalProperties: false,
                properties: { id: { type: "string" } },
                required: ["id"],
                type: "object",
            },
            name: "disable",
            summary: "Disable an installed extension.",
        },
        {
            audiences: ["native"],
            inputSchema: {
                additionalProperties: false,
                properties: { id: { type: "string" } },
                required: ["id"],
                type: "object",
            },
            name: "reload",
            summary: "Reload an active extension generation.",
        },
    ],
    scopeLevel: "control",
    summary: "Control extension lifecycle management.",
};

const CONTEXT_OBJECT: CodeObjectDescriptor = {
    id: "context",
    methods: [
        {
            audiences: ["native"],
            example: "await devshell.context.list()",
            inputSchema: {
                additionalProperties: false,
                properties: {
                    instance: { type: "string" },
                    status: { type: "string" },
                },
                type: "object",
            },
            name: "list",
            summary: "List active and recent Agent contexts.",
        },
    ],
    scopeLevel: "control",
    summary: "Control Context observation.",
};

export class ControlNativeCodeObjectProvider implements CodeObjectProvider {
    readonly #options: ControlNativeCodeObjectProviderOptions;

    constructor(options: ControlNativeCodeObjectProviderOptions) {
        this.#options = options;
    }

    describe(principal: CodeExecutionPrincipal): readonly CodeObjectDescriptor[] {
        const instanceDescriptor =
            principal.audience === "model"
                ? buildModelInstanceDescriptor(principal.autoRemote === true)
                : buildNativeInstanceDescriptor();
        const all: CodeObjectDescriptor[] = [instanceDescriptor];
        if (this.#options.config !== undefined) all.push(CONFIG_OBJECT);
        if (this.#options.extensionControl !== undefined) all.push(EXTENSION_OBJECT);
        if (this.#options.contexts !== undefined) all.push(CONTEXT_OBJECT);

        return all
            .map((descriptor) => ({
                ...descriptor,
                methods: descriptor.methods.filter((method) =>
                    method.audiences.includes(principal.audience),
                ),
            }))
            .filter((descriptor) => descriptor.methods.length > 0 || descriptor.callable === true);
    }

    owns(objectId: string, principal: CodeExecutionPrincipal): boolean {
        return this.describe(principal).some((descriptor) => descriptor.id === objectId);
    }

    async invoke(
        objectId: string,
        method: string,
        input: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue | undefined> {
        const record = asRecord(input);
        switch (objectId) {
            case "instance":
                return await this.#invokeInstance(method, record, context);
            case "config":
                return this.#invokeConfig(method, context);
            case "extension":
                return await this.#invokeExtension(method, record, context);
            case "context":
                return await this.#invokeContext(method, record, context);
            default:
                throw new Error(`Unknown Control object: ${objectId}`);
        }
    }

    async #invokeInstance(
        method: string,
        input: Record<string, JsonValue>,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue> {
        switch (method) {
            case "list": {
                const tagFilter =
                    typeof input.tag === "string" && input.tag.trim().length > 0
                        ? input.tag.trim()
                        : undefined;
                const rawAll = this.#listRawInstances();
                const raw =
                    tagFilter === undefined
                        ? rawAll
                        : rawAll.filter(
                              (item) => item.tags?.includes(tagFilter) === true,
                          );
                const metadataFields = (item: {
                    description?: string;
                    tags?: readonly string[];
                }) => ({
                    ...(item.description === undefined
                        ? {}
                        : { description: item.description }),
                    ...(item.tags === undefined || item.tags.length === 0
                        ? {}
                        : { tags: [...item.tags] }),
                });
                if (context.audience === "model") {
                    const entryAcl = this.#entryRemoteAcl(context.instance);
                    const allowed =
                        context.instance === undefined
                            ? raw
                            : raw.filter((item) =>
                                  isRemoteInstanceAllowed(
                                      context.instance!,
                                      item.name,
                                      entryAcl,
                                  ),
                              );
                    if (context.ctxId === undefined || this.#options.contexts === undefined) {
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
                                await this.#options.contexts.registry.assertInstanceAvailable(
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
                                ...(context.autoRemote === true ? { name: item.name } : {}),
                                provider: item.provider,
                            });
                            continue;
                        }
                        const reference =
                            await this.#options.contexts.registry.referenceInstance(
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
                }
                return raw;
            }
            case "status": {
                const resolved = await this.#resolveObservedInstance(input, context);
                const process = createProcessTransport(this.#options.endpoint, resolved.name);
                const envelope = await process.snapshot(context.signal);
                const snapshot = envelope.snapshot as unknown as JsonValue;
                return context.audience === "model"
                    ? redactModelInstanceIdentity(snapshot, resolved.name, resolved.label)
                    : snapshot;
            }
            case "start": {
                requireLocalOwner(context, "devshell.instance.start");
                const name = requireString(input, "name");
                const process = createProcessTransport(this.#options.endpoint, name);
                const handle = await process.start({ signal: context.signal });
                return (await handle.snapshot) as unknown as JsonValue;
            }
            case "stop": {
                requireLocalOwner(context, "devshell.instance.stop");
                const name = requireString(input, "name");
                const process = createProcessTransport(this.#options.endpoint, name);
                return (await process.stop(context.signal)) as unknown as JsonValue;
            }
            case "logs": {
                const resolved = await this.#resolveObservedInstance(input, context);
                const limit =
                    typeof input.limit === "number" ? input.limit : undefined;
                const process = createProcessTransport(this.#options.endpoint, resolved.name);
                const logs = (await process.readLogs(
                    limit === undefined ? undefined : { limit },
                    context.signal,
                )) as unknown as JsonValue;
                return context.audience === "model"
                    ? redactModelInstanceIdentity(logs, resolved.name, resolved.label)
                    : logs;
            }
            case "enable": {
                requireLocalOwner(context, "devshell.instance.enable");
                const editor = requirePort(this.#options.instanceEditor, "Instance editing");
                return await editor.enableInstance({ instanceName: requireString(input, "name") });
            }
            case "disable": {
                requireLocalOwner(context, "devshell.instance.disable");
                const editor = requirePort(this.#options.instanceEditor, "Instance editing");
                return await editor.disableInstance({ instanceName: requireString(input, "name") });
            }
            case "delete": {
                requireLocalOwner(context, "devshell.instance.delete");
                const editor = requirePort(this.#options.instanceEditor, "Instance editing");
                return await editor.deleteInstance({ instanceName: requireString(input, "name") });
            }
            case "create": {
                requireLocalOwner(context, "devshell.instance.create");
                const create = requirePort(this.#options.instanceCreate, "Instance creation");
                return (await create.createInstance(input)) as unknown as JsonValue;
            }
            default:
                throw new Error(`Unknown method devshell.instance.${method}`);
        }
    }

    #invokeConfig(
        method: string,
        context: CodeMethodInvocationContext,
    ): JsonValue {
        requireNative(context, `devshell.config.${method}`);
        if (method !== "get") {
            throw new Error(`Unknown method devshell.config.${method}`);
        }
        const read = requirePort(this.#options.config, "Control config");
        return toConfigView(read()) as unknown as JsonValue;
    }

    async #invokeExtension(
        method: string,
        input: Record<string, JsonValue>,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue> {
        requireNative(context, `devshell.extension.${method}`);
        const control = requirePort(this.#options.extensionControl, "Extension control");
        switch (method) {
            case "list":
                return (await control.list()) as unknown as JsonValue;
            case "inspect": {
                const id = requireString(input, "id");
                const listed = await control.list();
                const found = listed.find((entry) => entry.id === id);
                if (found === undefined) {
                    throw new Error(`Extension ${id} is not installed.`);
                }
                return found as unknown as JsonValue;
            }
            case "enable": {
                requireLocalOwner(context, "devshell.extension.enable");
                const id = requireString(input, "id");
                await control.enable(id);
                return { enabled: true, id };
            }
            case "disable": {
                requireLocalOwner(context, "devshell.extension.disable");
                const id = requireString(input, "id");
                await control.disable(id);
                return { enabled: false, id };
            }
            case "reload": {
                requireLocalOwner(context, "devshell.extension.reload");
                const id = requireString(input, "id");
                await control.reload(id);
                return { id, reloaded: true };
            }
            default:
                throw new Error(`Unknown method devshell.extension.${method}`);
        }
    }

    async #invokeContext(
        method: string,
        input: Record<string, JsonValue>,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue> {
        requireNative(context, `devshell.context.${method}`);
        const contexts = requirePort(this.#options.contexts, "Context registry");
        if (method !== "list") {
            throw new Error(`Unknown method devshell.context.${method}`);
        }
        const query = {
            ...(typeof input.instance === "string" ? { instance: input.instance } : {}),
            ...(typeof input.status === "string" ? { status: input.status as never } : {}),
        };
        return (await contexts.registry.list(query)) as unknown as JsonValue;
    }

    #listRawInstances(): Array<{
        active: boolean;
        description?: string;
        enabled: boolean;
        mcpEnabled: boolean;
        name: string;
        provider: string;
        tags?: string[];
    }> {
        const configured = this.#options.config?.().instances;
        if (configured !== undefined) {
            return configured.map((item) => {
                const runtime = this.#options.instances.get(item.name);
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
        return this.#options.instances.list().map((item) => ({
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

    async #resolveObservedInstance(
        input: Record<string, JsonValue>,
        context: CodeMethodInvocationContext,
    ): Promise<{ label: string; name: string }> {
        const handle =
            typeof input.handle === "string" && input.handle.length > 0
                ? input.handle
                : undefined;
        const name =
            typeof input.name === "string" && input.name.length > 0
                ? input.name
                : undefined;
        if (context.audience === "native") {
            if (name !== undefined) return { label: name, name };
            throw new TypeError('Missing required string field "name".');
        }
        if (handle !== undefined) {
            if (handle === "current" && context.instance !== undefined) {
                if (context.ctxId !== undefined && this.#options.contexts !== undefined) {
                    await this.#options.contexts.registry.assertInstanceAvailable(
                        context.ctxId,
                        context.instance,
                    );
                }
                return { label: "current", name: context.instance };
            }
            if (context.ctxId === undefined || this.#options.contexts === undefined) {
                throw new Error(
                    "Model Code Mode cannot resolve remote instance handles without an active Context.",
                );
            }
            const resolved =
                await this.#options.contexts.registry.resolveRemoteInstanceHandle(
                    context.ctxId,
                    handle,
                );
            this.#assertRemoteAllowed(context.instance, resolved);
            await this.#options.contexts.registry.assertInstanceAvailable(
                context.ctxId,
                resolved,
            );
            return { label: handle, name: resolved };
        }
        if (name !== undefined && (name === "current" || name === context.instance) && context.instance !== undefined) {
            if (context.ctxId !== undefined && this.#options.contexts !== undefined) {
                await this.#options.contexts.registry.assertInstanceAvailable(
                    context.ctxId,
                    context.instance,
                );
            }
            return {
                label: context.autoRemote === true ? context.instance : "current",
                name: context.instance,
            };
        }
        if (name !== undefined && context.autoRemote === true) {
            this.#assertRemoteAllowed(context.instance, name);
            if (context.ctxId !== undefined && this.#options.contexts !== undefined) {
                await this.#options.contexts.registry.assertInstanceAvailable(
                    context.ctxId,
                    name,
                );
            }
            return { label: name, name };
        }
        if (name === undefined && context.instance !== undefined) {
            if (context.ctxId !== undefined && this.#options.contexts !== undefined) {
                await this.#options.contexts.registry.assertInstanceAvailable(
                    context.ctxId,
                    context.instance,
                );
            }
            return {
                label: context.autoRemote === true ? context.instance : "current",
                name: context.instance,
            };
        }
        throw new Error(
            "In model Code Mode, non-current instances must be referenced by an opaque handle from devshell.instance.list().",
        );
    }

    #entryRemoteAcl(entryInstance: string | undefined): readonly string[] | undefined {
        if (entryInstance === undefined) return undefined;
        const fromRegistry = this.#options.instances?.get(entryInstance)?.config.remoteAcl;
        if (fromRegistry !== undefined) return fromRegistry;
        return this.#options.config?.().instances.find((item) => item.name === entryInstance)
            ?.security.remote;
    }

    #assertRemoteAllowed(entryInstance: string | undefined, targetInstance: string): void {
        if (entryInstance === undefined) return;
        if (
            isRemoteInstanceAllowed(
                entryInstance,
                targetInstance,
                this.#entryRemoteAcl(entryInstance),
            )
        ) {
            return;
        }
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            details: { entryInstance, instance: targetInstance },
            message: `Instance ${targetInstance} is not accessible from ${entryInstance}.`,
            retryable: false,
        });
    }
}

function buildNativeInstanceDescriptor(): CodeObjectDescriptor {
    return {
        ...INSTANCE_OBJECT,
        callableExample:
            'const peer = devshell.instance({ name: "demo-remote", workspace: "/srv/app" }); await peer.bash.run({ command: "uname -a" });',
        callableSignature:
            "(target: { name?: string; workspace: string }): InstanceHandle",
    };
}

function buildModelInstanceDescriptor(autoRemote = false): CodeObjectDescriptor {
    if (autoRemote) {
        return {
            ...INSTANCE_OBJECT,
            callableExample:
                'const peer = devshell.instance("demo-remote"); await peer.bash.run({ command: "uname -a" });',
            callableSignature:
                "(target: string | { name?: string; workspace?: string }): InstanceHandle",
            methods: INSTANCE_OBJECT.methods.map((method): CodeMethodDescriptor => {
                if (method.name === "list") {
                    return {
                        ...method,
                        outputSchema: {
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
                        },
                        summary:
                            "List ACL-allowed DevShell instances (optionally filtered by tag; current has current: true; peer instances can be targeted via devshell.instance({ name, workspace? })).",
                    };
                }
                return method;
            }),
        };
    }
    return {
        ...INSTANCE_OBJECT,
        callableExample:
            'const peer = devshell.instance({ handle: "<ih-... from devshell.instance.list()>", workspace: "/srv/app" }); await peer.file.glob({ patterns: ["**/*"] });',
        callableSignature:
            "(target: { handle?: string; workspace: string }): InstanceHandle",
        methods: INSTANCE_OBJECT.methods.map((method): CodeMethodDescriptor => {
            if (method.name === "list") {
                return {
                    ...method,
                    outputSchema: {
                        items: {
                            properties: {
                                current: { type: "boolean" },
                                enabled: { type: "boolean" },
                                handle: { type: "string" },
                                provider: { type: "string" },
                            },
                            required: ["current", "provider", "enabled"],
                            type: "object",
                        },
                        type: "array",
                    },
                    summary:
                        "List visible DevShell instances (current has current: true; peer instances expose opaque handle values for devshell.instance({ handle, workspace })).",
                };
            }
            if (method.name === "status") {
                return {
                    ...method,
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
            }
            if (method.name === "logs") {
                return {
                    ...method,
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
            }
            return method;
        }),
    };
}

function redactModelInstanceIdentity(
    value: JsonValue,
    rawName: string,
    label: string,
): JsonValue {
    if (Array.isArray(value)) {
        return value.map((entry) => redactModelInstanceIdentity(entry, rawName, label));
    }
    if (typeof value === "object" && value !== null) {
        const next: Record<string, JsonValue> = {};
        for (const [key, entry] of Object.entries(value)) {
            if (
                (key === "instance" || key === "instanceName" || key === "name") &&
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

function asRecord(value: JsonValue): Record<string, JsonValue> {
    if (typeof value === "object" && value !== null && !Array.isArray(value))
        return value;
    throw new TypeError("Arguments must be a JSON object.");
}

function requireString(input: Record<string, JsonValue>, key: string): string {
    const value = input[key];
    if (typeof value === "string" && value.length > 0) return value;
    throw new TypeError(`Missing required string field "${key}".`);
}

function requireNative(
    context: CodeMethodInvocationContext,
    operation: string,
): void {
    if (context.audience !== "native") {
        throw new Error(`${operation} is only available in native Code Mode.`);
    }
}

function requireLocalOwner(
    context: CodeMethodInvocationContext,
    operation: string,
): void {
    requireNative(context, operation);
    if (!context.localOwner) {
        throw new Error(`${operation} requires local owner CLI authority.`);
    }
}

function requirePort<T>(value: T | undefined, label: string): T {
    if (value === undefined) throw new Error(`${label} is unavailable.`);
    return value;
}
