import {
    controlErrorCodes,
    createProcessTransport,
    createRemoteError,
    isInstanceControlPermissionsSubsetOf,
    isRemoteAclSubsetOf,
    isRemoteInstanceAllowed,
    parseDelegatedInstanceSecurity,
    resolveInstanceControlPermissions,
    type ControlInstanceAdminOperation,
    type JsonValue,
} from "@portable-devshell/shared";

import type { Principal } from "../../../object/Api.js";
import type {
    CodeExecutionPrincipal,
    CodeMethodInvocationContext,
} from "../../Api.js";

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
                const entryName = resolveEntryInstanceName(context);
                const allowed =
                    entryName === undefined
                        ? raw
                        : raw.filter((item) =>
                              deps.targets.isRemoteAllowed(
                                  entryName,
                                  item.name,
                              ),
                          );
                if (
                    context.ctxId === undefined ||
                    deps.options.contexts === undefined
                ) {
                    if (context.autoRemote === true) {
                        return allowed.map((item) => ({
                            current: item.name === entryName,
                            ...metadataFields(item),
                            enabled: item.enabled,
                            name: item.name,
                            provider: item.provider,
                        }));
                    }
                    return allowed
                        .filter((item) => item.name === entryName)
                        .map((item) => ({
                            current: true,
                            ...metadataFields(item),
                            enabled: item.enabled,
                            provider: item.provider,
                        }));
                }
                const projected: JsonValue[] = [];
                for (const item of allowed) {
                    if (item.name === entryName) {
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
            audiences: ["native", "model"],
            describe: (principal) =>
                principal.audience === "model" && principal.autoRemote !== true
                    ? {
                          inputSchema: {
                              additionalProperties: false,
                              properties: {
                                  handle: {
                                      description:
                                          'Opaque instance handle (ih-...) from instance.list() or "current".',
                                      type: "string",
                                  },
                              },
                              required: ["handle"],
                              type: "object",
                          },
                      }
                    : undefined,
            handler: async (input, context, deps) => {
                const rawTarget = readAdminTargetArg(input, context);
                const targetName = await assertInstanceAdminTargetAuthorized(
                    context,
                    deps,
                    "enable",
                    rawTarget,
                );
                const editor = requirePort(
                    deps.options.instanceEditor,
                    "Instance editing",
                );
                return await editor.enableInstance({
                    instanceName: targetName,
                });
            },
            inputSchema: NAME_REQUIRED_SCHEMA,
            name: "enable",
            summary: "Enable a disabled instance.",
            visible: (principal, deps) =>
                isInstanceAdminMethodVisible(principal, deps, "enable"),
        }),
        defineMethod({
            audiences: ["native", "model"],
            describe: (principal) =>
                principal.audience === "model" && principal.autoRemote !== true
                    ? {
                          inputSchema: {
                              additionalProperties: false,
                              properties: {
                                  handle: {
                                      description:
                                          'Opaque instance handle (ih-...) from instance.list() or "current".',
                                      type: "string",
                                  },
                              },
                              required: ["handle"],
                              type: "object",
                          },
                      }
                    : undefined,
            handler: async (input, context, deps) => {
                const rawTarget = readAdminTargetArg(input, context);
                const targetName = await assertInstanceAdminTargetAuthorized(
                    context,
                    deps,
                    "disable",
                    rawTarget,
                );
                const editor = requirePort(
                    deps.options.instanceEditor,
                    "Instance editing",
                );
                return await editor.disableInstance({
                    instanceName: targetName,
                });
            },
            inputSchema: NAME_REQUIRED_SCHEMA,
            name: "disable",
            summary: "Disable an enabled instance.",
            visible: (principal, deps) =>
                isInstanceAdminMethodVisible(principal, deps, "disable"),
        }),
        defineMethod({
            audiences: ["native", "model"],
            describe: (principal) =>
                principal.audience === "model" && principal.autoRemote !== true
                    ? {
                          inputSchema: {
                              additionalProperties: false,
                              properties: {
                                  handle: {
                                      description:
                                          'Opaque instance handle (ih-...) from instance.list() or "current".',
                                      type: "string",
                                  },
                              },
                              required: ["handle"],
                              type: "object",
                          },
                      }
                    : undefined,
            handler: async (input, context, deps) => {
                const rawTarget = readAdminTargetArg(input, context);
                const targetName = await assertInstanceAdminTargetAuthorized(
                    context,
                    deps,
                    "delete",
                    rawTarget,
                );
                const editor = requirePort(
                    deps.options.instanceEditor,
                    "Instance editing",
                );
                return await editor.deleteInstance({
                    instanceName: targetName,
                });
            },
            inputSchema: NAME_REQUIRED_SCHEMA,
            name: "delete",
            summary: "Delete an instance configuration.",
            visible: (principal, deps) =>
                isInstanceAdminMethodVisible(principal, deps, "delete"),
        }),
        defineMethod({
            audiences: ["native", "model"],
            handler: async (input, context, deps) => {
                assertInstanceCreateAuthorized(context, deps, input);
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
            summary: "Create a new instance from a validated draft object.",
            visible: (principal, deps) =>
                isInstanceAdminMethodVisible(principal, deps, "create"),
        }),
    ],
    scopeLevel: "control",
    summary: "Instance lifecycle management and InstanceHandle factory.",
});

function resolveEntryInstanceName(
    principal: Pick<CodeExecutionPrincipal, "instance"> & {
        readonly entryInstance?: string;
    },
): string | undefined {
    return principal.entryInstance ?? principal.instance;
}

function resolveEntryControlPolicy(
    principal: Pick<CodeExecutionPrincipal, "instance"> & {
        readonly entryInstance?: string;
    },
    deps: ControlNamespaceDeps,
): {
    readonly controlInstances: readonly ControlInstanceAdminOperation[];
    readonly entryName?: string;
    readonly remoteAcl?: readonly string[];
} {
    const entryName = resolveEntryInstanceName(principal);
    if (entryName === undefined) {
        return { controlInstances: [] };
    }
    const configured = deps.options
        .config?.()
        .instances.find((item) => item.name === entryName);
    if (configured !== undefined) {
        if (!configured.enabled) {
            return { controlInstances: [], entryName, remoteAcl: [] };
        }
        return {
            controlInstances: resolveInstanceControlPermissions(
                configured.security,
            ),
            entryName,
            remoteAcl: configured.security.remote,
        };
    }
    const runtime = deps.options.instances.get(entryName);
    if (runtime !== undefined) {
        return {
            controlInstances:
                runtime.config.controlInstances ??
                resolveInstanceControlPermissions({
                    remote: runtime.config.remoteAcl,
                }),
            entryName,
            remoteAcl: runtime.config.remoteAcl,
        };
    }
    return { controlInstances: [], entryName, remoteAcl: [] };
}

function readAdminTargetArg(
    input: Record<string, JsonValue>,
    context: CodeMethodInvocationContext,
): string {
    if (context.audience === "model" && context.autoRemote !== true) {
        if (typeof input.handle === "string" && input.handle.length > 0) {
            return input.handle;
        }
        return requireString(input, "handle");
    }
    return requireString(input, "name");
}

function isControlInstanceMethodAllowedViaObjectCore(
    principal: Pick<CodeExecutionPrincipal, "audience" | "ctxId" | "instance" | "localOwner"> & {
        readonly entryInstance?: string;
    },
    deps: ControlNamespaceDeps,
    operation: ControlInstanceAdminOperation,
): boolean | undefined {
    const core = deps.options.objectCore;
    const entryName = resolveEntryInstanceName(principal);
    if (core === undefined || entryName === undefined) {
        return undefined;
    }
    const entry = core.registry.getInstanceByName(entryName);
    if (entry === undefined) {
        return false;
    }
    if (principal.ctxId === undefined) {
        return undefined;
    }
    const ctxRecord = core.registry.getContext(principal.ctxId);
    if (ctxRecord === undefined) {
        // Explicit stateful ctxId missing/discarded in ObjectCore must fail closed.
        return false;
    }
    const ctxId = principal.ctxId;
    const isStateless = ctxRecord.stateless === true;
    const objectPrincipal: Principal = {
        actor: {
            entryInstanceId: entry.id,
            entryInstanceName: entry.name,
            kind: "mcp-client",
            subjectId: `code:${ctxId}`,
        },
        audience: principal.audience === "model" ? "model" : "human",
        effectiveSpace: {
            ctxId,
            entryInstanceId: entry.id,
            entryInstanceName: entry.name,
            kind: "context",
            ...(isStateless ? { stateless: true } : {}),
        },
    };
    return core.dispatcher.explain(
        objectPrincipal,
        "/control/instances",
        operation,
    ).allowed;
}

function isInstanceAdminMethodVisible(
    principal: CodeExecutionPrincipal,
    deps: ControlNamespaceDeps,
    operation: ControlInstanceAdminOperation,
): boolean {
    if (principal.audience === "native") {
        return true;
    }
    const viaCore = isControlInstanceMethodAllowedViaObjectCore(
        principal,
        deps,
        operation,
    );
    if (viaCore !== undefined) {
        return viaCore;
    }
    const policy = resolveEntryControlPolicy(principal, deps);
    return policy.controlInstances.includes(operation);
}

function assertInstanceCreateAuthorized(
    context: CodeMethodInvocationContext,
    deps: ControlNamespaceDeps,
    draft: Record<string, JsonValue>,
): void {
    if (context.audience === "native") {
        if (!context.localOwner) {
            throw createRemoteError({
                code: controlErrorCodes.ownerAccessDenied,
                details: { operation: "instance.create" },
                message:
                    "devshell.instance.create requires Owner authority under /control.",
                retryable: false,
            });
        }
        return;
    }
    const policy = resolveEntryControlPolicy(context, deps);
    const viaCore = isControlInstanceMethodAllowedViaObjectCore(
        context,
        deps,
        "create",
    );
    const allowed =
        viaCore !== undefined
            ? viaCore
            : policy.controlInstances.includes("create");
    if (!allowed) {
        throw createRemoteError({
            code: controlErrorCodes.ownerAccessDenied,
            details: {
                ...(policy.entryName === undefined
                    ? {}
                    : { entryInstance: policy.entryName }),
                operation: "instance.create",
            },
            message: `devshell.instance.create is not mounted on ${policy.entryName ?? "this space"}; configure [security.control].instances or use Owner authority.`,
            retryable: false,
        });
    }
    let parsedSecurity;
    try {
        parsedSecurity = parseDelegatedInstanceSecurity(draft.security);
    } catch (error) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            details: {
                ...(policy.entryName === undefined
                    ? {}
                    : { entryInstance: policy.entryName }),
                field: "security",
            },
            message:
                error instanceof Error
                    ? error.message
                    : "Invalid delegated instance security configuration.",
            retryable: false,
        });
    }
    const childRemote = parsedSecurity.remote;
    if (!isRemoteAclSubsetOf(childRemote, policy.remoteAcl)) {
        throw createRemoteError({
            code: controlErrorCodes.ownerAccessDenied,
            details: {
                ...(policy.entryName === undefined
                    ? {}
                    : { entryInstance: policy.entryName }),
                field: "security.remote",
            },
            message: `Created instance security.remote cannot exceed ${policy.entryName ?? "entry"}'s remote ACL.`,
            retryable: false,
        });
    }
    const childControlInstances = parsedSecurity.controlInstances;
    const parentSecurity = {
        control: { instances: policy.controlInstances },
        ...(policy.remoteAcl === undefined ? {} : { remote: policy.remoteAcl }),
    };
    const childSecurity = {
        ...(childControlInstances === undefined
            ? {}
            : { control: { instances: childControlInstances } }),
        ...(childRemote === undefined ? {} : { remote: childRemote }),
    };
    if (!isInstanceControlPermissionsSubsetOf(childSecurity, parentSecurity)) {
        throw createRemoteError({
            code: controlErrorCodes.ownerAccessDenied,
            details: {
                ...(policy.entryName === undefined
                    ? {}
                    : { entryInstance: policy.entryName }),
                field: "security.control.instances",
            },
            message: `Created instance security.control.instances cannot exceed ${policy.entryName ?? "entry"}'s mounted instance administration permissions.`,
            retryable: false,
        });
    }
}

async function assertInstanceAdminTargetAuthorized(
    context: CodeMethodInvocationContext,
    deps: ControlNamespaceDeps,
    operation: Exclude<ControlInstanceAdminOperation, "create">,
    rawTarget: string,
): Promise<string> {
    if (context.audience === "native") {
        if (!context.localOwner) {
            throw createRemoteError({
                code: controlErrorCodes.ownerAccessDenied,
                details: { operation: `instance.${operation}` },
                message: `devshell.instance.${operation} requires Owner authority under /control.`,
                retryable: false,
            });
        }
        return rawTarget;
    }
    const policy = resolveEntryControlPolicy(context, deps);
    const viaCore = isControlInstanceMethodAllowedViaObjectCore(
        context,
        deps,
        operation,
    );
    const allowed =
        viaCore !== undefined
            ? viaCore
            : policy.controlInstances.includes(operation);
    if (policy.entryName === undefined || !allowed) {
        throw createRemoteError({
            code: controlErrorCodes.ownerAccessDenied,
            details: {
                ...(policy.entryName === undefined
                    ? {}
                    : { entryInstance: policy.entryName }),
                operation: `instance.${operation}`,
            },
            message: `devshell.instance.${operation} is not mounted on ${policy.entryName ?? "this space"}; configure [security.control].instances or use Owner authority.`,
            retryable: false,
        });
    }
    const manualMode = context.autoRemote !== true;
    let targetName: string;
    if (rawTarget === "current") {
        targetName = policy.entryName;
    } else if (
        context.ctxId !== undefined &&
        rawTarget.startsWith("ih-") &&
        deps.options.contexts !== undefined
    ) {
        targetName =
            await deps.options.contexts.registry.resolveRemoteInstanceHandle(
                context.ctxId,
                rawTarget,
            );
    } else if (manualMode) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            details: {
                entryInstance: policy.entryName,
                target: rawTarget,
            },
            message: `devshell.instance.${operation} in manual mode requires an opaque instance handle (ih-...) from instance.list() or "current".`,
            retryable: false,
        });
    } else {
        targetName = rawTarget;
    }
    if (!isRemoteInstanceAllowed(policy.entryName, targetName, policy.remoteAcl)) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            details: {
                entryInstance: policy.entryName,
                target: rawTarget,
            },
            message: `Target instance ${rawTarget} is not accessible from ${policy.entryName}.`,
            retryable: false,
        });
    }
    if (context.ctxId !== undefined && deps.options.contexts !== undefined) {
        await deps.options.contexts.registry.assertInstanceAvailable(
            context.ctxId,
            targetName,
        );
    }
    return targetName;
}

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
