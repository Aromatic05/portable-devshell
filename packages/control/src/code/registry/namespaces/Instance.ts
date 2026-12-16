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

type PrincipalWithEntry = Pick<CodeExecutionPrincipal, "instance"> & {
    readonly entryInstance?: string;
};

interface EntryControlPolicy {
    readonly controlInstances: readonly ControlInstanceAdminOperation[];
    readonly entryName?: string;
    readonly remoteAcl?: readonly string[];
}

const listOutputSchema = (
    extraProperties: Record<string, JsonValue>,
    required: readonly string[],
): JsonValue => ({
    items: {
        properties: {
            description: { type: "string" },
            enabled: { type: "boolean" },
            provider: { type: "string" },
            tags: { items: { type: "string" }, type: "array" },
            ...extraProperties,
        },
        required: [...required],
        type: "object",
    },
    type: "array",
});

const NATIVE_LIST_OUTPUT_SCHEMA = listOutputSchema(
    { active: { type: "boolean" }, mcpEnabled: { type: "boolean" }, name: { type: "string" } },
    ["active", "enabled", "mcpEnabled", "name", "provider"],
);

const MODEL_AUTO_LIST_OUTPUT_SCHEMA = listOutputSchema(
    { current: { type: "boolean" }, name: { type: "string" } },
    ["current", "name", "provider", "enabled"],
);

const MODEL_MANUAL_LIST_OUTPUT_SCHEMA = listOutputSchema(
    { current: { type: "boolean" }, handle: { type: "string" } },
    ["current", "provider", "enabled"],
);

const NAME_REQUIRED_SCHEMA: JsonValue = {
    additionalProperties: false,
    properties: { name: { type: "string" } },
    required: ["name"],
    type: "object",
};

const MANUAL_HANDLE_INPUT_SCHEMA: JsonValue = {
    additionalProperties: false,
    properties: {
        handle: {
            description: 'Opaque instance handle (ih-...) from instance.list() or "current".',
            type: "string",
        },
    },
    required: ["handle"],
    type: "object",
};

const isManualModel = (principal: Pick<CodeExecutionPrincipal, "audience" | "autoRemote">): boolean =>
    principal.audience === "model" && principal.autoRemote !== true;

const defineObservedMethod = (config: {
    extraProps?: Record<string, JsonValue>;
    manualExample: string;
    manualSummary: string;
    name: string;
    nativeExample: string;
    read: (
        process: ReturnType<typeof createProcessTransport>,
        input: Record<string, JsonValue>,
        signal: AbortSignal,
    ) => Promise<JsonValue>;
    summary: string;
}) =>
    defineMethod({
        audiences: ["native", "model"],
        describe: (principal) =>
            isManualModel(principal)
                ? {
                      example: config.manualExample,
                      inputSchema: {
                          additionalProperties: false,
                          properties: { handle: { type: "string" }, ...config.extraProps },
                          type: "object",
                      },
                      summary: config.manualSummary,
                  }
                : undefined,
        example: config.nativeExample,
        handler: async (input, context, deps) => {
            const resolved = await deps.targets.resolveObservedInstance(input, context);
            const process = createProcessTransport(deps.options.endpoint, resolved.name);
            const value = await config.read(process, input, context.signal);
            return context.audience === "model"
                ? redactModelInstanceIdentity(value, resolved.name, resolved.label)
                : value;
        },
        inputSchema: {
            additionalProperties: false,
            properties: { handle: { type: "string" }, name: { type: "string" }, ...config.extraProps },
            type: "object",
        },
        name: config.name,
        summary: config.summary,
    });

const defineAdminTargetMethod = (
    operation: Exclude<ControlInstanceAdminOperation, "create">,
    summary: string,
    editorMethod: "deleteInstance" | "disableInstance" | "enableInstance",
) =>
    defineMethod({
        audiences: ["native", "model"],
        describe: (principal) =>
            isManualModel(principal) ? { inputSchema: MANUAL_HANDLE_INPUT_SCHEMA } : undefined,
        handler: async (input, context, deps) => {
            const rawTarget = isManualModel(context)
                ? requireString(input, "handle")
                : requireString(input, "name");
            const targetName = await assertInstanceAdminTargetAuthorized(context, deps, operation, rawTarget);
            const editor = requirePort(deps.options.instanceEditor, "Instance editing");
            return await editor[editorMethod]({ instanceName: targetName });
        },
        inputSchema: NAME_REQUIRED_SCHEMA,
        name: operation,
        summary,
        visible: (principal, deps) => isInstanceAdminMethodVisible(principal, deps, operation),
    });

export const INSTANCE_NAMESPACE = defineNamespace({
    callable: true,
    describeCallable: (principal) => {
        if (principal.audience === "native") {
            return {
                callableExample:
                    'const peer = devshell.instance({ name: "demo-remote", workspace: "/srv/app" }); await peer.bash.run({ command: "uname -a" });',
                callableSignature: "(target: { name?: string; workspace: string }): InstanceHandle",
            };
        }
        if (principal.autoRemote === true) {
            return {
                callableExample:
                    'const peer = devshell.instance("demo-remote"); await peer.bash.run({ command: "uname -a" });',
                callableSignature: "(target: string | { name?: string; workspace?: string }): InstanceHandle",
            };
        }
        return {
            callableExample:
                'const peer = devshell.instance({ handle: "<ih-... from devshell.instance.list()>", workspace: "/srv/app" }); await peer.file.glob({ patterns: ["**/*"] });',
            callableSignature: "(target: { handle?: string; workspace?: string }): InstanceHandle",
        };
    },
    id: "instance",
    methods: [
        defineMethod({
            audiences: ["native", "model"],
            describe: (principal) => {
                if (principal.audience !== "model") return undefined;
                return principal.autoRemote === true
                    ? {
                          outputSchema: MODEL_AUTO_LIST_OUTPUT_SCHEMA,
                          summary:
                              "List ACL-allowed DevShell instances (optionally filtered by tag; current has current: true; peer instances can be targeted via devshell.instance({ name, workspace? })).",
                      }
                    : {
                          outputSchema: MODEL_MANUAL_LIST_OUTPUT_SCHEMA,
                          summary:
                              "List visible DevShell instances (current has current: true; peer instances expose opaque handle values for devshell.instance({ handle, workspace })).",
                      };
            },
            example: 'await devshell.instance.list() // or { tag: "prod" }',
            handler: async (input, context, deps) => {
                const tagFilter =
                    typeof input.tag === "string" && input.tag.trim().length > 0 ? input.tag.trim() : undefined;
                const rawAll = listRawInstances(deps);
                const raw =
                    tagFilter === undefined
                        ? rawAll
                        : rawAll.filter((item) => item.tags?.includes(tagFilter) === true);
                if (context.audience !== "model") return raw as unknown as JsonValue;
                const entryName = resolveEntryInstanceName(context);
                const allowed =
                    entryName === undefined
                        ? raw
                        : raw.filter((item) => deps.targets.isRemoteAllowed(entryName, item.name));
                const projectItem = (
                    item: RawInstanceInfo,
                    current: boolean,
                    extra?: Record<string, JsonValue>,
                ): JsonValue => ({
                    current,
                    ...metadataFields(item),
                    enabled: item.enabled,
                    provider: item.provider,
                    ...extra,
                });
                if (context.ctxId === undefined || deps.options.contexts === undefined) {
                    return context.autoRemote === true
                        ? allowed.map((item) => projectItem(item, item.name === entryName, { name: item.name }))
                        : allowed
                              .filter((item) => item.name === entryName)
                              .map((item) => projectItem(item, true));
                }
                const projected: JsonValue[] = [];
                for (const item of allowed) {
                    if (item.name === entryName) {
                        try {
                            await deps.options.contexts.registry.assertInstanceAvailable(context.ctxId, item.name);
                        } catch {
                            continue;
                        }
                        projected.push(
                            projectItem(item, true, context.autoRemote === true ? { name: item.name } : undefined),
                        );
                        continue;
                    }
                    const ref = await deps.options.contexts.registry.referenceInstance(context.ctxId, item.name);
                    if (ref === undefined) continue;
                    projected.push(
                        projectItem(
                            item,
                            false,
                            context.autoRemote === true
                                ? { name: item.name }
                                : ref.handle === undefined
                                  ? undefined
                                  : { handle: ref.handle },
                        ),
                    );
                }
                return projected;
            },
            inputSchema: { additionalProperties: false, properties: { tag: { type: "string" } }, type: "object" },
            name: "list",
            outputSchema: NATIVE_LIST_OUTPUT_SCHEMA,
            summary: "List configured and active DevShell instances (optionally filtered by tag).",
        }),
        defineObservedMethod({
            manualExample: 'await devshell.instance.status() // or { handle: "<ih-...>" }',
            manualSummary:
                "Read runtime status for the current instance (omit handle) or a peer instance by opaque handle.",
            name: "status",
            nativeExample: 'await devshell.instance.status({ name: "demo-local" })',
            read: async (process, _input, signal) =>
                (await process.snapshot(signal)).snapshot as unknown as JsonValue,
            summary:
                "Read runtime status for an instance (pass name in native mode, or handle/current name in model mode).",
        }),
        defineMethod({
            audiences: ["native"],
            example: 'await devshell.instance.start({ name: "demo-local" })',
            handler: async (input, context, deps) => {
                const process = createProcessTransport(deps.options.endpoint, requireString(input, "name"));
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
                const process = createProcessTransport(deps.options.endpoint, requireString(input, "name"));
                return (await process.stop(context.signal)) as unknown as JsonValue;
            },
            inputSchema: NAME_REQUIRED_SCHEMA,
            name: "stop",
            requireLocalOwner: true,
            summary: "Stop the worker daemon for an instance.",
        }),
        defineObservedMethod({
            extraProps: { limit: { type: "integer" } },
            manualExample: 'await devshell.instance.logs({ limit: 50 }) // or { handle: "<ih-...>", limit: 50 }',
            manualSummary:
                "Read recent worker logs for the current instance (omit handle) or a peer instance by opaque handle.",
            name: "logs",
            nativeExample: 'await devshell.instance.logs({ name: "demo-local", limit: 50 })',
            read: async (process, input, signal) =>
                (await process.readLogs(
                    typeof input.limit === "number" ? { limit: input.limit } : undefined,
                    signal,
                )) as unknown as JsonValue,
            summary: "Read recent worker logs for an instance.",
        }),
        defineAdminTargetMethod("enable", "Enable a disabled instance.", "enableInstance"),
        defineAdminTargetMethod("disable", "Disable an enabled instance.", "disableInstance"),
        defineAdminTargetMethod("delete", "Delete an instance configuration.", "deleteInstance"),
        defineMethod({
            audiences: ["native", "model"],
            handler: async (input, context, deps) => {
                assertInstanceCreateAuthorized(context, deps, input);
                const create = requirePort(deps.options.instanceCreate, "Instance creation");
                return (await create.createInstance(input)) as unknown as JsonValue;
            },
            inputSchema: { additionalProperties: true, type: "object" },
            name: "create",
            summary: "Create a new instance from a validated draft object.",
            visible: (principal, deps) => isInstanceAdminMethodVisible(principal, deps, "create"),
        }),
    ],
    scopeLevel: "control",
    summary: "Instance lifecycle management and InstanceHandle factory.",
});

function resolveEntryInstanceName(principal: PrincipalWithEntry): string | undefined {
    return principal.entryInstance ?? principal.instance;
}

function remoteError(
    code: string,
    message: string,
    details: Record<string, JsonValue | undefined>,
) {
    const cleanDetails: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(details)) {
        if (v !== undefined) cleanDetails[k] = v;
    }
    return createRemoteError({ code, details: cleanDetails, message, retryable: false });
}

function resolveEntryControlPolicy(
    principal: PrincipalWithEntry,
    deps: ControlNamespaceDeps,
): EntryControlPolicy {
    const entryName = resolveEntryInstanceName(principal);
    if (entryName === undefined) return { controlInstances: [] };
    const configured = deps.options.config?.().instances.find((item) => item.name === entryName);
    if (configured !== undefined) {
        return configured.enabled
            ? {
                  controlInstances: resolveInstanceControlPermissions(configured.security),
                  entryName,
                  remoteAcl: configured.security.remote,
              }
            : { controlInstances: [], entryName, remoteAcl: [] };
    }
    const runtime = deps.options.instances.get(entryName);
    if (runtime !== undefined) {
        return {
            controlInstances:
                runtime.config.controlInstances ??
                resolveInstanceControlPermissions({ remote: runtime.config.remoteAcl }),
            entryName,
            remoteAcl: runtime.config.remoteAcl,
        };
    }
    return { controlInstances: [], entryName, remoteAcl: [] };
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
    if (core === undefined || entryName === undefined) return undefined;
    const entry = core.registry.getInstanceByName(entryName);
    if (entry === undefined) return false;
    // Explicit stateful ctxId missing/discarded in ObjectCore must fail closed.
    const ctx =
        principal.ctxId === undefined
            ? core.registry.ensureStatelessContext(entry.id)
            : core.registry.getContext(principal.ctxId);
    if (ctx === undefined) return false;
    const objectPrincipal: Principal = {
        actor: {
            entryInstanceId: entry.id,
            entryInstanceName: entry.name,
            kind: "mcp-client",
            subjectId: `code:${ctx.ctxId}`,
        },
        audience: principal.audience === "model" ? "model" : "human",
        effectiveSpace: {
            ctxId: ctx.ctxId,
            entryInstanceId: entry.id,
            entryInstanceName: entry.name,
            kind: "context",
            ...(ctx.stateless === true ? { stateless: true } : {}),
        },
    };
    return core.dispatcher.explain(objectPrincipal, "/control/instances", operation).allowed;
}

function isInstanceAdminMethodVisible(
    principal: CodeExecutionPrincipal,
    deps: ControlNamespaceDeps,
    operation: ControlInstanceAdminOperation,
): boolean {
    if (principal.audience === "native") return true;
    const viaCore = isControlInstanceMethodAllowedViaObjectCore(principal, deps, operation);
    return viaCore ?? resolveEntryControlPolicy(principal, deps).controlInstances.includes(operation);
}

function assertAdminOperationAuthorized(
    context: CodeMethodInvocationContext,
    deps: ControlNamespaceDeps,
    operation: ControlInstanceAdminOperation,
): EntryControlPolicy | undefined {
    if (context.audience === "native") {
        if (!context.localOwner) {
            throw remoteError(
                controlErrorCodes.ownerAccessDenied,
                `devshell.instance.${operation} requires Owner authority under /control.`,
                { operation: `instance.${operation}` },
            );
        }
        return undefined;
    }
    const policy = resolveEntryControlPolicy(context, deps);
    const allowed =
        isControlInstanceMethodAllowedViaObjectCore(context, deps, operation) ??
        policy.controlInstances.includes(operation);
    if (!allowed || (operation !== "create" && policy.entryName === undefined)) {
        throw remoteError(
            controlErrorCodes.ownerAccessDenied,
            `devshell.instance.${operation} is not mounted on ${policy.entryName ?? "this space"}; configure [security.control].instances or use Owner authority.`,
            { entryInstance: policy.entryName, operation: `instance.${operation}` },
        );
    }
    return policy;
}

function assertInstanceCreateAuthorized(
    context: CodeMethodInvocationContext,
    deps: ControlNamespaceDeps,
    draft: Record<string, JsonValue>,
): void {
    const policy = assertAdminOperationAuthorized(context, deps, "create");
    if (policy === undefined) return;
    let parsedSecurity;
    try {
        parsedSecurity = parseDelegatedInstanceSecurity(draft.security);
    } catch (error) {
        throw remoteError(
            controlErrorCodes.invalidTarget,
            error instanceof Error ? error.message : "Invalid delegated instance security configuration.",
            { entryInstance: policy.entryName, field: "security" },
        );
    }
    const { controlInstances: childControlInstances, remote: childRemote } = parsedSecurity;
    if (!isRemoteAclSubsetOf(childRemote, policy.remoteAcl)) {
        throw remoteError(
            controlErrorCodes.ownerAccessDenied,
            `Created instance security.remote cannot exceed ${policy.entryName ?? "entry"}'s remote ACL.`,
            { entryInstance: policy.entryName, field: "security.remote" },
        );
    }
    if (
        !isInstanceControlPermissionsSubsetOf(
            {
                ...(childControlInstances === undefined ? {} : { control: { instances: childControlInstances } }),
                ...(childRemote === undefined ? {} : { remote: childRemote }),
            },
            {
                control: { instances: policy.controlInstances },
                ...(policy.remoteAcl === undefined ? {} : { remote: policy.remoteAcl }),
            },
        )
    ) {
        throw remoteError(
            controlErrorCodes.ownerAccessDenied,
            `Created instance security.control.instances cannot exceed ${policy.entryName ?? "entry"}'s mounted instance administration permissions.`,
            { entryInstance: policy.entryName, field: "security.control.instances" },
        );
    }
}

async function assertInstanceAdminTargetAuthorized(
    context: CodeMethodInvocationContext,
    deps: ControlNamespaceDeps,
    operation: Exclude<ControlInstanceAdminOperation, "create">,
    rawTarget: string,
): Promise<string> {
    const policy = assertAdminOperationAuthorized(context, deps, operation);
    if (policy === undefined) return rawTarget;
    const entryName = policy.entryName!;
    let targetName: string;
    if (rawTarget === "current") {
        targetName = entryName;
    } else if (
        context.ctxId !== undefined &&
        rawTarget.startsWith("ih-") &&
        deps.options.contexts !== undefined
    ) {
        targetName = await deps.options.contexts.registry.resolveRemoteInstanceHandle(context.ctxId, rawTarget);
    } else if (context.autoRemote !== true) {
        throw remoteError(
            controlErrorCodes.invalidTarget,
            `devshell.instance.${operation} in manual mode requires an opaque instance handle (ih-...) from instance.list() or "current".`,
            { entryInstance: entryName, target: rawTarget },
        );
    } else {
        targetName = rawTarget;
    }
    if (!isRemoteInstanceAllowed(entryName, targetName, policy.remoteAcl)) {
        throw remoteError(
            controlErrorCodes.invalidTarget,
            `Target instance ${rawTarget} is not accessible from ${entryName}.`,
            { entryInstance: entryName, target: rawTarget },
        );
    }
    if (context.ctxId !== undefined && deps.options.contexts !== undefined) {
        await deps.options.contexts.registry.assertInstanceAvailable(context.ctxId, targetName);
    }
    return targetName;
}

function listRawInstances(deps: ControlNamespaceDeps): RawInstanceInfo[] {
    const configured = deps.options.config?.().instances;
    if (configured !== undefined) {
        return configured.map((item) => ({
            active: deps.options.instances.get(item.name) !== undefined,
            ...metadataFields(item),
            enabled: item.enabled,
            mcpEnabled: item.mcp.enabled,
            name: item.name,
            provider: item.provider,
        }));
    }
    return deps.options.instances.list().map((item) => ({
        active: true,
        ...metadataFields(item.config),
        enabled: true,
        mcpEnabled: item.config.mcpEnabled,
        name: item.config.name,
        provider: item.config.provider,
    }));
}

function metadataFields(item: {
    description?: string;
    tags?: readonly string[];
}): { description?: string; tags?: string[] } {
    return {
        ...(item.description === undefined ? {} : { description: item.description }),
        ...(item.tags === undefined || item.tags.length === 0 ? {} : { tags: [...item.tags] }),
    };
}

function redactModelInstanceIdentity(value: JsonValue, rawName: string, label: string): JsonValue {
    if (Array.isArray(value)) {
        return value.map((entry) => redactModelInstanceIdentity(entry, rawName, label));
    }
    if (typeof value !== "object" || value === null) return value;
    const next: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
        next[key] =
            (key === "instance" || key === "instanceName" || key === "name") && entry === rawName
                ? label
                : redactModelInstanceIdentity(entry, rawName, label);
    }
    return next;
}
