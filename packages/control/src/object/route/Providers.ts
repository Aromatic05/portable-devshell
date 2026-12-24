import {
    Input,
    controlErrorCodes,
    createProcessTransport,
    createRemoteError,
    createToolTransport,
    extractToolResultPresentation,
    toConfigView,
    type ControlConfig,
    type ControlInstanceAdminOperation,
    type Endpoint,
    type JsonValue,
    type ToolDefinition,
} from "@portable-devshell/shared";
import type { ContextApi } from "../../context/Api.js";
import type { ExtensionControlPort } from "../../extension/Api.js";
import type { InstanceRegistry } from "../../instance/Api.js";
import {
    compileCapabilityToCodeObject,
    compileCapabilityToObjectDefinition,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import {
    resolveEntryInstanceControlPermissions,
    validateDelegatedInstanceCreate,
} from "../../instance/Public.js";
import type { ToolCallRegistry } from "../../toolcall/Api.js";
import type {
    CodeAudience,
    CodeExecutionPrincipal,
    CodeMethodDescriptor,
    CodeMethodInvocationContext,
    CodeObjectDescriptor,
    CodeObjectProvider,
    ObjectCoreRuntime,
    ObjectDefinition,
    ObjectMethodDescriptor,
    ObjectMethodHandler,
    Principal,
} from "../Api.js";
import { evaluateCapabilityMethodAccess } from "../core/Dispatcher.js";
import { buildInvocationPrincipal } from "../Types.js";
import { createCodeTargetRouting, type CodeTargetRouting } from "../sandbox/TargetRouting.js";
import { formatMethodSignature } from "../schema/Emit.js";

type CtxLike = Pick<CodeExecutionPrincipal, "audience" | "ctxId" | "instance" | "localOwner"> & {
    readonly entryInstance?: string;
    readonly requestId?: string;
};

interface NsMethod {
    readonly audiences: readonly CodeAudience[];
    readonly describe?: (p: CodeExecutionPrincipal) => Partial<CodeMethodDescriptor> | undefined;
    readonly example?: string;
    readonly handler: (
        input: Record<string, JsonValue>,
        ctx: CodeMethodInvocationContext,
    ) => Promise<JsonValue | undefined> | JsonValue | undefined;
    readonly inputSchema: JsonValue;
    readonly name: string;
    readonly outputSchema?: JsonValue;
    readonly ownerOnly?: boolean;
    readonly summary: string;
    readonly visible?: (p: CodeExecutionPrincipal) => boolean;
}

interface NsDef {
    readonly callable?: boolean;
    readonly describeCallable?: (
        p: CodeExecutionPrincipal,
    ) => Pick<CodeObjectDescriptor, "callableExample" | "callableSignature">;
    readonly id: string;
    readonly methods: readonly NsMethod[];
    readonly summary: string;
}

const STR: JsonValue = { type: "string" };
const BOOL: JsonValue = { type: "boolean" };
const objSchema = (
    properties: Record<string, JsonValue>,
    required?: readonly string[],
): JsonValue => ({
    additionalProperties: false,
    properties,
    ...(required ? { required: [...required] } : {}),
    type: "object",
});
const EMPTY_SCHEMA = objSchema({});
const ID_SCHEMA = objSchema({ id: STR }, ["id"]);
const NAME_SCHEMA = objSchema({ name: STR }, ["name"]);
const MANUAL_HANDLE_SCHEMA = objSchema(
    {
        handle: {
            description: 'Opaque instance handle (ih-...) from instance.list() or "current".',
            type: "string",
        },
    },
    ["handle"],
);
const listSchema = (extra: Record<string, JsonValue>, required: readonly string[]): JsonValue => ({
    items: {
        properties: {
            description: STR,
            enabled: BOOL,
            provider: STR,
            tags: { items: STR, type: "array" },
            ...extra,
        },
        required: ["enabled", "provider", ...required],
        type: "object",
    },
    type: "array",
});
const NATIVE_LIST_SCHEMA = listSchema({ active: BOOL, mcpEnabled: BOOL, name: STR }, [
    "active",
    "mcpEnabled",
    "name",
]);
const MODEL_AUTO_LIST_SCHEMA = listSchema({ current: BOOL, name: STR }, ["current", "name"]);
const MODEL_MANUAL_LIST_SCHEMA = listSchema({ current: BOOL, handle: STR }, ["current"]);

const isManualModel = (p: Pick<CodeExecutionPrincipal, "audience" | "autoRemote">) =>
    p.audience === "model" && p.autoRemote !== true;
const requireStr = (input: Record<string, JsonValue>, key: string): string =>
    Input.string(
        input[key],
        key,
        undefined,
        () => new TypeError(`Missing required string field "${key}".`),
    );
const remoteErr = (code: string, message: string, details: Record<string, JsonValue | undefined>) =>
    createRemoteError({
        code,
        details: Input.compact(details) as Record<string, JsonValue>,
        message,
        retryable: false,
    });
const metaFields = (item: { description?: string; tags?: readonly string[] }) => ({
    ...(item.description === undefined ? {} : { description: item.description }),
    ...(item.tags?.length ? { tags: [...item.tags] } : {}),
});

const buildObjectCorePrincipal = (
    objectCore: ObjectCoreRuntime,
    ctx: CtxLike,
): Principal | undefined =>
    buildInvocationPrincipal(objectCore.registry, {
        audience: ctx.audience,
        ...(ctx.ctxId === undefined ? {} : { ctxId: ctx.ctxId }),
        ensureStateless: true,
        ...(ctx.entryInstance === undefined ? {} : { entryInstance: ctx.entryInstance }),
        ...(ctx.instance === undefined ? {} : { instance: ctx.instance }),
        localOwner: ctx.localOwner,
        requestId: ctx.requestId ?? "code",
        requireRegisteredContext: true,
    });

function redactModelInstanceIdentity(value: JsonValue, rawName: string, label: string): JsonValue {
    if (Array.isArray(value)) {
        return value.map((e) => redactModelInstanceIdentity(e, rawName, label));
    }
    if (typeof value !== "object" || value === null) return value;
    const next: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
        next[k] =
            (k === "instance" || k === "instanceName" || k === "name") && v === rawName
                ? label
                : redactModelInstanceIdentity(v, rawName, label);
    }
    return next;
}

export function createControlCodeObjectProvider(options: {
    readonly config?: () => ControlConfig;
    readonly contexts?: ContextApi;
    readonly endpoint: Endpoint;
    readonly extensionControl?: ExtensionControlPort;
    readonly instances: InstanceRegistry;
    readonly objectCore?: ObjectCoreRuntime;
    readonly targets?: CodeTargetRouting;
}): CodeObjectProvider {
    const targets =
        options.targets ??
        createCodeTargetRouting(
            Input.compact({
                config: options.config,
                contexts: options.contexts,
                instances: options.instances,
                objectCore: options.objectCore,
            }),
        );

    const checkDelegatedAdmin = (p: CtxLike, op: ControlInstanceAdminOperation) => {
        const entryName = p.entryInstance ?? p.instance;
        const remoteAcl = targets.entryRemoteAcl(entryName);
        const cfg = entryName
            ? options.config?.().instances.find((i) => i.name === entryName)
            : undefined;
        const controlInstances = entryName
            ? resolveEntryInstanceControlPermissions({
                  configured: cfg,
                  runtime: cfg === undefined ? options.instances.get(entryName) : undefined,
              })
            : ([] as readonly ControlInstanceAdminOperation[]);
        const disabledExtensions = [
            ...(cfg?.extensions
                ? Object.entries(cfg.extensions)
                      .filter(([, toggle]) => toggle?.enabled === false)
                      .map(([id]) => id)
                : []),
            ...(entryName
                ? (options.instances.get(entryName)?.config.disabledExtensions ?? [])
                : []),
        ];
        const policy = {
            controlInstances,
            ...(disabledExtensions.length > 0 ? { disabledExtensions } : {}),
            entryName,
            ...(cfg?.mcp.auth.mode === undefined ? {} : { mcpAuthMode: cfg.mcp.auth.mode }),
            remoteAcl,
            ...(cfg?.security.mode === undefined ? {} : { securityMode: cfg.security.mode }),
        };
        if (entryName === undefined) return { allowed: false, policy };
        if (!options.objectCore) return { allowed: controlInstances.includes(op), policy };
        const principal = buildObjectCorePrincipal(options.objectCore, p);
        return {
            allowed:
                principal !== undefined &&
                options.objectCore.dispatcher.explain(principal, "/instances", op).allowed,
            policy,
        };
    };

    const invokeInstanceAdmin = async (
        ctx: CodeMethodInvocationContext,
        method: ControlInstanceAdminOperation,
        input: JsonValue,
    ): Promise<JsonValue | undefined> => {
        if (!options.objectCore) {
            throw remoteErr(
                controlErrorCodes.ownerAccessDenied,
                `devshell.instance.${method} is unavailable without the Control object runtime.`,
                { operation: `instance.${method}` },
            );
        }
        const principal = buildObjectCorePrincipal(options.objectCore, ctx);
        if (!principal) {
            throw remoteErr(
                controlErrorCodes.ownerAccessDenied,
                `devshell.instance.${method} requires a mounted Context.`,
                { operation: `instance.${method}` },
            );
        }
        return await options.objectCore.dispatcher.invoke(principal, "/instances", method, input, {
            signal: ctx.signal,
        });
    };

    const assertAdminOp = (ctx: CodeMethodInvocationContext, op: ControlInstanceAdminOperation) => {
        if (ctx.audience === "native") {
            if (ctx.localOwner) return undefined;
            throw remoteErr(
                controlErrorCodes.ownerAccessDenied,
                `devshell.instance.${op} requires Owner authority under /control.`,
                { operation: `instance.${op}` },
            );
        }
        const { allowed, policy } = checkDelegatedAdmin(ctx, op);
        if (!allowed || (op !== "create" && !policy.entryName)) {
            throw remoteErr(
                controlErrorCodes.ownerAccessDenied,
                `devshell.instance.${op} is not mounted on ${policy.entryName ?? "this space"}; configure [security.control].instances or use Owner authority.`,
                { entryInstance: policy.entryName, operation: `instance.${op}` },
            );
        }
        return policy;
    };

    const observedMethod = (
        name: "logs" | "status",
        summary: string,
        manualSummary: string,
        nativeEx: string,
        manualEx: string,
        read: (
            proc: ReturnType<typeof createProcessTransport>,
            input: Record<string, JsonValue>,
            signal: AbortSignal,
        ) => Promise<JsonValue>,
        extra?: Record<string, JsonValue>,
    ): NsMethod => ({
        audiences: ["native", "model"],
        describe: (p) =>
            isManualModel(p)
                ? {
                      example: manualEx,
                      inputSchema: objSchema({ handle: STR, ...extra }),
                      summary: manualSummary,
                  }
                : undefined,
        example: nativeEx,
        handler: async (input, ctx) => {
            const resolved = await targets.resolveObservedInstance(input, ctx);
            const value = await read(
                createProcessTransport(options.endpoint, resolved.name),
                input,
                ctx.signal,
            );
            return ctx.audience === "model"
                ? redactModelInstanceIdentity(value, resolved.name, resolved.label)
                : value;
        },
        inputSchema: objSchema({ handle: STR, name: STR, ...extra }),
        name,
        summary,
    });

    const lifecycleMethod = (
        name: "start" | "stop",
        summary: string,
        run: (
            proc: ReturnType<typeof createProcessTransport>,
            signal: AbortSignal,
        ) => Promise<JsonValue>,
    ): NsMethod => ({
        audiences: ["native"],
        example: `await devshell.instance.${name}({ name: "demo-local" })`,
        handler: async (input, ctx) =>
            await run(
                createProcessTransport(options.endpoint, requireStr(input, "name")),
                ctx.signal,
            ),
        inputSchema: NAME_SCHEMA,
        name,
        ownerOnly: true,
        summary,
    });

    const adminTargetMethod = (
        op: Exclude<ControlInstanceAdminOperation, "create">,
        summary: string,
    ): NsMethod => ({
        audiences: ["native", "model"],
        describe: (p) => (isManualModel(p) ? { inputSchema: MANUAL_HANDLE_SCHEMA } : undefined),
        handler: async (input, ctx) => {
            const key = isManualModel(ctx) ? "handle" : "name";
            const rawTarget = requireStr(input, key);
            const policy = assertAdminOp(ctx, op);
            let targetName = rawTarget;
            if (policy) {
                if (isManualModel(ctx) && rawTarget !== "current" && !rawTarget.startsWith("ih-")) {
                    throw remoteErr(
                        controlErrorCodes.invalidTarget,
                        `devshell.instance.${op} in manual mode requires an opaque instance handle (ih-...) from instance.list() or "current".`,
                        { entryInstance: policy.entryName, target: rawTarget },
                    );
                }
                targetName = (await targets.resolveObservedInstance({ [key]: rawTarget }, ctx))
                    .name;
            }
            return await invokeInstanceAdmin(ctx, op, { instanceName: targetName });
        },
        inputSchema: NAME_SCHEMA,
        name: op,
        summary,
        visible: (p) => p.audience === "native" || checkDelegatedAdmin(p, op).allowed,
    });

    const nativeMethod = (
        name: string,
        summary: string,
        handler: NsMethod["handler"],
        opts: Partial<Pick<NsMethod, "example" | "inputSchema" | "ownerOnly">> = {},
    ): NsMethod => ({
        audiences: ["native"],
        handler,
        inputSchema: opts.inputSchema ?? ID_SCHEMA,
        name,
        summary,
        ...Input.compact({ example: opts.example, ownerOnly: opts.ownerOnly }),
    });

    const extAction = (
        name: string,
        summary: string,
        run: (id: string, input: Record<string, JsonValue>) => Promise<JsonValue>,
        inputSchema?: JsonValue,
    ): NsMethod =>
        nativeMethod(name, summary, (input) => run(requireStr(input, "id"), input), {
            inputSchema,
            ownerOnly: true,
        });

    const namespaces: NsDef[] = [
        {
            callable: true,
            describeCallable: (p) => {
                if (p.audience === "native") {
                    return {
                        callableExample:
                            'const peer = devshell.instance({ name: "demo-remote", workspace: "/srv/app" }); await peer.bash.run({ command: "uname -a" });',
                        callableSignature:
                            "(target: { name?: string; workspace: string }): InstanceHandle",
                    };
                }
                return p.autoRemote === true
                    ? {
                          callableExample:
                              'const peer = devshell.instance("demo-remote"); await peer.bash.run({ command: "uname -a" });',
                          callableSignature:
                              "(target: string | { name?: string; workspace?: string }): InstanceHandle",
                      }
                    : {
                          callableExample:
                              'const peer = devshell.instance({ handle: "<ih-... from devshell.instance.list()>", workspace: "/srv/app" }); await peer.file.glob({ patterns: ["**/*"] });',
                          callableSignature:
                              "(target: { handle?: string; workspace?: string }): InstanceHandle",
                      };
            },
            id: "instance",
            methods: [
                {
                    audiences: ["native", "model"],
                    describe: (p) =>
                        p.audience !== "model"
                            ? undefined
                            : p.autoRemote === true
                              ? {
                                    outputSchema: MODEL_AUTO_LIST_SCHEMA,
                                    summary:
                                        "List ACL-allowed DevShell instances (optionally filtered by tag; current has current: true; peer instances can be targeted via devshell.instance({ name, workspace? })).",
                                }
                              : {
                                    outputSchema: MODEL_MANUAL_LIST_SCHEMA,
                                    summary:
                                        "List visible DevShell instances (current has current: true; peer instances expose opaque handle values for devshell.instance({ handle, workspace })).",
                                },
                    example: 'await devshell.instance.list() // or { tag: "prod" }',
                    handler: async (input, ctx) => {
                        const tag = typeof input.tag === "string" ? input.tag.trim() : "";
                        const configured = options.config?.().instances;
                        const raw = (
                            configured ??
                            options.instances.list().map(({ config: c }) => ({
                                ...c,
                                enabled: true,
                                mcp: { enabled: c.mcpEnabled },
                            }))
                        )
                            .filter((i) => !tag || i.tags?.includes(tag))
                            .map((i) => ({
                                active: configured
                                    ? options.instances.get(i.name) !== undefined
                                    : true,
                                ...metaFields(i),
                                enabled: i.enabled,
                                mcpEnabled: i.mcp.enabled,
                                name: i.name,
                                provider: i.provider,
                            }));
                        if (ctx.audience !== "model") return raw as unknown as JsonValue;
                        const entry = ctx.entryInstance ?? ctx.instance;
                        const allowed = entry
                            ? raw.filter((i) => targets.isRemoteAllowed(entry, i.name))
                            : raw;
                        const row = (
                            i: (typeof raw)[number],
                            current: boolean,
                            extra?: Record<string, JsonValue>,
                        ): JsonValue => ({
                            current,
                            ...metaFields(i),
                            enabled: i.enabled,
                            provider: i.provider,
                            ...extra,
                        });
                        const reg =
                            ctx.ctxId !== undefined ? options.contexts?.registry : undefined;
                        if (!reg) {
                            return ctx.autoRemote === true
                                ? allowed.map((i) => row(i, i.name === entry, { name: i.name }))
                                : allowed.filter((i) => i.name === entry).map((i) => row(i, true));
                        }
                        const out: JsonValue[] = [];
                        for (const item of allowed) {
                            const isEntry = item.name === entry;
                            let handle: string | undefined;
                            if (isEntry) {
                                const ok = await reg
                                    .assertInstanceAvailable(ctx.ctxId!, item.name)
                                    .then(
                                        () => true,
                                        () => false,
                                    );
                                if (!ok) continue;
                            } else {
                                const ref = await reg.referenceInstance(ctx.ctxId!, item.name);
                                if (!ref) continue;
                                handle = ref.handle;
                            }
                            out.push(
                                row(
                                    item,
                                    isEntry,
                                    ctx.autoRemote === true
                                        ? { name: item.name }
                                        : handle
                                          ? { handle }
                                          : undefined,
                                ),
                            );
                        }
                        return out;
                    },
                    inputSchema: objSchema({ tag: STR }),
                    name: "list",
                    outputSchema: NATIVE_LIST_SCHEMA,
                    summary:
                        "List configured and active DevShell instances (optionally filtered by tag).",
                },
                observedMethod(
                    "status",
                    "Read runtime status for an instance (pass name in native mode, or handle/current name in model mode).",
                    "Read runtime status for the current instance (omit handle) or a peer instance by opaque handle.",
                    'await devshell.instance.status({ name: "demo-local" })',
                    'await devshell.instance.status() // or { handle: "<ih-...>" }',
                    async (proc, _input, signal) =>
                        (await proc.snapshot(signal)).snapshot as unknown as JsonValue,
                ),
                lifecycleMethod(
                    "start",
                    "Start the worker daemon for an instance.",
                    async (p, s) =>
                        (await (
                            await p.start({ signal: s })
                        ).snapshot) as unknown as JsonValue,
                ),
                lifecycleMethod(
                    "stop",
                    "Stop the worker daemon for an instance.",
                    async (p, s) => (await p.stop(s)) as unknown as JsonValue,
                ),
                observedMethod(
                    "logs",
                    "Read recent worker logs for an instance.",
                    "Read recent worker logs for the current instance (omit handle) or a peer instance by opaque handle.",
                    'await devshell.instance.logs({ name: "demo-local", limit: 50 })',
                    'await devshell.instance.logs({ limit: 50 }) // or { handle: "<ih-...>", limit: 50 }',
                    async (proc, input, signal) =>
                        (await proc.readLogs(
                            typeof input.limit === "number" ? { limit: input.limit } : undefined,
                            signal,
                        )) as unknown as JsonValue,
                    { limit: { type: "integer" } },
                ),
                adminTargetMethod("enable", "Enable a disabled instance."),
                adminTargetMethod("disable", "Disable an enabled instance."),
                adminTargetMethod("delete", "Delete an instance configuration."),
                {
                    audiences: ["native", "model"],
                    handler: async (input, ctx) => {
                        const policy = assertAdminOp(ctx, "create");
                        if (policy) {
                            const v = validateDelegatedInstanceCreate(
                                input,
                                policy.entryName,
                                policy,
                            );
                            if (v) {
                                throw remoteErr(
                                    v.code === "invalidTarget"
                                        ? controlErrorCodes.invalidTarget
                                        : controlErrorCodes.ownerAccessDenied,
                                    v.message,
                                    { entryInstance: policy.entryName, field: v.field },
                                );
                            }
                        }
                        return await invokeInstanceAdmin(ctx, "create", input);
                    },
                    inputSchema: { additionalProperties: true, type: "object" },
                    name: "create",
                    summary: "Create a new instance from a validated draft object.",
                    visible: (p) =>
                        p.audience === "native" || checkDelegatedAdmin(p, "create").allowed,
                },
            ],
            summary: "Instance lifecycle management and InstanceHandle factory.",
        },
        ...(options.config
            ? [
                  {
                      id: "config",
                      methods: [
                          nativeMethod(
                              "get",
                              "Read the redacted Control configuration view.",
                              () => toConfigView(options.config!()) as unknown as JsonValue,
                              { example: "await devshell.config.get()", inputSchema: EMPTY_SCHEMA },
                          ),
                      ],
                      summary: "Control configuration inspection.",
                  },
              ]
            : []),
        ...(options.extensionControl
            ? [
                  {
                      id: "extension",
                      methods: [
                          nativeMethod(
                              "list",
                              "List installed Control extensions and their runtime state.",
                              async () =>
                                  (await options.extensionControl!.list()) as unknown as JsonValue,
                              {
                                  example: "await devshell.extension.list()",
                                  inputSchema: EMPTY_SCHEMA,
                              },
                          ),
                          nativeMethod(
                              "inspect",
                              "Inspect one installed extension by id.",
                              async (input) => {
                                  const id = requireStr(input, "id");
                                  const found = (await options.extensionControl!.list()).find(
                                      (e) => e.id === id,
                                  );
                                  if (!found) throw new Error(`Extension ${id} is not installed.`);
                                  return found as unknown as JsonValue;
                              },
                              { example: 'await devshell.extension.inspect({ id: "artifact" })' },
                          ),
                          extAction("enable", "Enable an installed extension.", async (id) => {
                              await options.extensionControl!.enable(id);
                              return { enabled: true, id };
                          }),
                          extAction(
                              "disable",
                              "Disable an installed extension.",
                              async (id, i) => {
                                  await options.extensionControl!.disable(
                                      id,
                                      i.cascade === true ? { cascade: true } : undefined,
                                  );
                                  return { enabled: false, id };
                              },
                              objSchema({ cascade: BOOL, id: STR }, ["id"]),
                          ),
                          extAction(
                              "reload",
                              "Reload an active extension generation.",
                              async (id) => {
                                  await options.extensionControl!.reload(id);
                                  return { id, reloaded: true };
                              },
                          ),
                      ],
                      summary: "Control extension lifecycle management.",
                  },
              ]
            : []),
        ...(options.contexts
            ? [
                  {
                      id: "context",
                      methods: [
                          nativeMethod(
                              "list",
                              "List active and recent Agent contexts.",
                              async (input) =>
                                  (await options.contexts!.registry.list(
                                      Input.compact({
                                          instance:
                                              typeof input.instance === "string"
                                                  ? input.instance
                                                  : undefined,
                                          status:
                                              typeof input.status === "string"
                                                  ? (input.status as never)
                                                  : undefined,
                                      }),
                                  )) as unknown as JsonValue,
                              {
                                  example: "await devshell.context.list()",
                                  inputSchema: objSchema({ instance: STR, status: STR }),
                              },
                          ),
                      ],
                      summary: "Control Context observation.",
                  },
              ]
            : []),
    ];

    const project = (ns: NsDef, p?: CodeExecutionPrincipal): CodeObjectDescriptor | undefined => {
        const methods = ns.methods
            .filter((m) => !p || (m.audiences.includes(p.audience) && (!m.visible || m.visible(p))))
            .map((m) => {
                const ov = p ? m.describe?.(p) : undefined;
                return Input.compact({
                    audiences: m.audiences,
                    example: ov?.example ?? m.example,
                    inputSchema: ov?.inputSchema ?? m.inputSchema,
                    name: m.name,
                    outputSchema: ov?.outputSchema ?? m.outputSchema,
                    summary: ov?.summary ?? m.summary,
                }) as CodeMethodDescriptor;
            });
        if (p && methods.length === 0 && ns.callable !== true) return undefined;
        const cov = p ? ns.describeCallable?.(p) : undefined;
        return Input.compact({
            callable: ns.callable,
            callableExample: cov?.callableExample,
            callableSignature: cov?.callableSignature,
            id: ns.id,
            methods,
            scopeLevel: "control",
            summary: ns.summary,
        }) as CodeObjectDescriptor;
    };

    return {
        describe: (p) =>
            namespaces.flatMap((ns) => {
                const d = project(ns, p);
                return d ? [d] : [];
            }),
        describeGlobal: () => namespaces.map((ns) => project(ns)!),
        invoke: async (objectId, methodName, input, ctx) => {
            const ns = namespaces.find((entry) => entry.id === objectId);
            if (!ns) throw new Error(`Unknown Control object: ${objectId}`);
            const record = Input.record(
                input,
                "Arguments",
                () => new TypeError("Arguments must be a JSON object."),
            );
            const method = ns.methods.find((entry) => entry.name === methodName);
            if (!method) throw new Error(`Unknown method devshell.${ns.id}.${methodName}`);
            const operation = `devshell.${ns.id}.${methodName}`;
            if (!method.audiences.includes(ctx.audience)) {
                throw remoteErr(
                    controlErrorCodes.ownerAccessDenied,
                    `${operation} is only available in ${method.audiences.join("/")} Code Mode.`,
                    { audience: ctx.audience, operation },
                );
            }
            if (method.ownerOnly === true && !ctx.localOwner) {
                throw remoteErr(
                    controlErrorCodes.ownerAccessDenied,
                    `${operation} requires Owner authority under /control.`,
                    { operation },
                );
            }
            return await method.handler(record, ctx);
        },
    };
}

const RESERVED_TOOL_NAMESPACES = new Set(["code", "environ", "mcpapp", "workspace"]);
export function parseWorkerMethod(name: string) {
    const match = /^([a-z][a-zA-Z0-9]*)_([a-zA-Z][a-zA-Z0-9_]*)$/u.exec(name);
    if (!match || RESERVED_TOOL_NAMESPACES.has(match[1]!)) return undefined;
    return { namespace: match[1]!, method: match[2]! };
}

const OPEN_OBJECT_SCHEMA: JsonValue = { additionalProperties: true, type: "object" };

function workerNamespaceFromDefId(defId: string): string | undefined {
    if (!defId.startsWith("worker.")) return undefined;
    const rest = defId.slice("worker.".length);
    const dot = rest.indexOf(".");
    return dot > 0 ? rest.slice(0, dot) : undefined;
}

function summarizeToolDescription(description?: string): {
    readonly description?: string;
    readonly summary: string;
} {
    const desc = description?.trim() ?? "";
    const firstLine = (desc.split("\n", 1)[0] ?? "").trim();
    return Input.compact({
        description: desc || undefined,
        summary: firstLine.length <= 160 ? firstLine : `${firstLine.slice(0, 157)}...`,
    }) as { readonly description?: string; readonly summary: string };
}

function buildWorkerCapabilityDefinition(
    instanceId: string,
    namespace: string,
    items: readonly { readonly method: string; readonly tool: ToolDefinition }[],
    modelVisibleNames: ReadonlySet<string>,
): ObjectDefinition {
    return {
        id: `worker.${namespace}.${instanceId}`,
        kind: "capability",
        methods: items.map(({ method, tool }) => ({
            ...summarizeToolDescription(tool.description),
            audiences: modelVisibleNames.has(tool.name)
                ? (["native", "model"] as const)
                : (["native"] as const),
            inputSchema: (tool.inputSchema ?? OPEN_OBJECT_SCHEMA) as JsonValue,
            ...(tool.requiredCapabilities?.some(
                (c) => c === "write" || c === "execute" || c === "manage",
            )
                ? { mutating: true }
                : {}),
            name: method,
            ...(tool.outputSchema === undefined
                ? {}
                : { outputSchema: tool.outputSchema as JsonValue }),
            requiresWorkspace: true,
            visibility: "caller" as const,
        })),
        scope: "instance",
        summary: `Worker ${namespace} operations.`,
    };
}

function createWorkerCapabilityHandler(options: {
    readonly definition: ObjectDefinition;
    readonly endpoint: Endpoint;
    readonly instanceName: string;
    readonly namespace: string;
    readonly resolveWorkspace?: (
        ctxId: string,
        instanceName: string,
    ) => Promise<string | undefined>;
}): ObjectMethodHandler {
    const tools = createToolTransport(options.endpoint, options.instanceName);
    return async (node, method, input, ctx) => {
        const space = ctx.principal.effectiveSpace;
        const spaceCtxId = space.kind === "context" && !space.stateless ? space.ctxId : undefined;
        const effectiveCtxId = ctx.invocation?.toolCtxId ?? spaceCtxId;
        const workspace =
            node.workspace ??
            (spaceCtxId && options.resolveWorkspace
                ? await options.resolveWorkspace(spaceCtxId, options.instanceName)
                : undefined);
        const toolName = `${options.namespace}_${method}`;
        if (!workspace) {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: `Worker tool ${toolName} requires a workspace.`,
                retryable: false,
            });
        }
        const rawOutput = await tools.callStreaming(
            toolName,
            clampToolWaitInputForDeadline(toolName, input ?? {}, ctx.invocation?.deadlineMs),
            workspace,
            {
                ...Input.compact({
                    autoRemote: ctx.invocation?.autoRemote === true ? true : undefined,
                    ctxId: effectiveCtxId,
                    operationId: ctx.invocation?.parentCallId,
                    source:
                        ctx.invocation?.unwrapToolResult === true &&
                        ctx.principal.audience === "model" &&
                        effectiveCtxId !== undefined
                            ? ("mcp" as const)
                            : undefined,
                }),
                signal: ctx.signal,
            },
        );
        if (ctx.invocation?.unwrapToolResult !== true) return rawOutput;
        const output = extractToolResultPresentation(rawOutput).structured;
        if (
            Input.isRecord(output) &&
            output.result === null &&
            Input.isRecord(output.error) &&
            typeof output.error.message === "string"
        ) {
            const code = typeof output.error.code === "string" ? output.error.code : "tool.failed";
            const base = `devshell.${options.namespace}.${method} failed [${code}]: ${output.error.message}`;
            const methodDef = options.definition.methods.find((item) => item.name === method);
            if (code === "tool.invalidArguments" && methodDef) {
                throw new TypeError(
                    `${base}\nSignature:\n  ${formatMethodSignature(
                        {
                            audiences: (methodDef.audiences ?? [
                                "native",
                                "model",
                            ]) as readonly CodeAudience[],
                            inputSchema: (methodDef.inputSchema ?? OPEN_OBJECT_SCHEMA) as JsonValue,
                            name: methodDef.name,
                            summary: methodDef.summary ?? "",
                        },
                        `devshell.${options.namespace}`,
                    )}`,
                );
            }
            throw new Error(base);
        }
        return output;
    };
}

/** Syncs worker tool namespaces from ToolCallRegistry onto ObjectCore as instance capabilities. */
export function syncWorkerCapabilities(options: {
    readonly endpoint: Endpoint;
    readonly instances: readonly { readonly id: string; readonly name: string }[];
    readonly objectCore: ObjectCoreRuntime;
    readonly resolveWorkspace?: (
        ctxId: string,
        instanceName: string,
    ) => Promise<string | undefined>;
    readonly toolRegistry: ToolCallRegistry;
}): { readonly disposers: (() => void)[]; readonly mounted: Map<string, string> } {
    const disposers: (() => void)[] = [];
    const mounted = new Map<string, string>();
    for (const inst of options.instances) {
        if (!options.objectCore.registry.getInstanceById(inst.id)) continue;
        const modelVisible = new Set(
            options.toolRegistry.list(inst.name, {}).map(({ definition }) => definition.name),
        );
        const grouped = new Map<string, Array<{ method: string; tool: ToolDefinition }>>();
        const seenTools = new Set<string>();
        for (const { definition } of options.toolRegistry.list(inst.name, {
            includeDisabledMcp: true,
        })) {
            const parsed = parseWorkerMethod(definition.name);
            if (!parsed) continue;
            const key = `${parsed.namespace}:${parsed.method}`;
            if (seenTools.has(key)) continue;
            seenTools.add(key);
            const list = grouped.get(parsed.namespace) ?? [];
            list.push({ method: parsed.method, tool: definition });
            grouped.set(parsed.namespace, list);
        }
        for (const [ns, items] of grouped) {
            const def = buildWorkerCapabilityDefinition(inst.id, ns, items, modelVisible);
            const curDef = options.objectCore.registry.getDefinition(def.id);
            if (!curDef || JSON.stringify(curDef) !== JSON.stringify(def)) {
                options.objectCore.registry.registerDefinition(def);
            }
            disposers.push(
                options.objectCore.dispatcher.registerHandler(
                    def.id,
                    createWorkerCapabilityHandler({
                        definition: def,
                        endpoint: options.endpoint,
                        instanceName: inst.name,
                        namespace: ns,
                        ...(options.resolveWorkspace === undefined
                            ? {}
                            : { resolveWorkspace: options.resolveWorkspace }),
                    }),
                ),
            );
            mounted.set(`${inst.id}:${ns}`, def.id);
            options.objectCore.registry.upsertCapability({
                capabilityId: ns,
                definitionId: def.id,
                instanceId: inst.id,
                status: "active",
            });
        }
    }
    return { disposers, mounted };
}

function clampToolWaitInputForDeadline(
    toolName: string,
    input: JsonValue,
    deadlineMs: number | undefined,
): JsonValue {
    if (
        deadlineMs === undefined ||
        (toolName !== "bash_run" && toolName !== "task_input") ||
        !Input.isRecord(input)
    ) {
        return input;
    }
    const remainingMs = Math.max(0, deadlineMs - Date.now());
    const reserveMs = remainingMs <= 2_000 ? Math.min(250, Math.floor(remainingMs / 4)) : 2_000;
    const maxWaitMs = Math.max(0, Math.floor(remainingMs - reserveMs));
    const requested =
        typeof input.waitMs === "number" && Number.isFinite(input.waitMs)
            ? input.waitMs
            : toolName === "bash_run"
              ? 10_000
              : 5_000;
    return requested <= maxWaitMs ? input : { ...input, waitMs: maxWaitMs };
}

function toCodeDescriptorFromObjectDef(
    def: ObjectDefinition,
    methods: readonly ObjectMethodDescriptor[] = def.methods,
    handleMethods: readonly ObjectMethodDescriptor[] | undefined = def.handleMethods,
    callable: boolean | undefined = def.callable,
    publicId: string = def.id,
): CodeObjectDescriptor {
    const mapMethod = (m: ObjectMethodDescriptor): CodeMethodDescriptor =>
        Input.compact({
            audiences: (m.audiences ?? ["native", "model"]) as readonly CodeAudience[],
            description: m.description,
            example: m.example,
            inputSchema: (m.inputSchema ?? OPEN_OBJECT_SCHEMA) as JsonValue,
            name: m.name,
            outputSchema: m.outputSchema,
            requiresWorkspace: m.requiresWorkspace,
            summary: m.summary ?? "",
        }) as CodeMethodDescriptor;
    return Input.compact({
        callable,
        ...(callable === true
            ? {
                  callableExample: def.callableExample,
                  callableInterface: def.callableInterface,
                  callableSignature: def.callableSignature,
              }
            : {}),
        extensionId: def.extensionId,
        handleMethods: handleMethods?.map(mapMethod),
        id: publicId,
        methods: methods.map(mapMethod),
        requiresWorkspace: def.requiresWorkspace,
        scopeLevel: def.scope === "control" ? "control" : "instance",
        summary: def.summary ?? "",
    }) as CodeObjectDescriptor;
}

export function buildCapabilityObjectDefinition(
    decl: CanonicalCapabilityObjectDescriptor,
    extensionId: string,
): ObjectDefinition {
    const codeDecl = compileCapabilityToCodeObject(decl);
    const baseDef = compileCapabilityToObjectDefinition(decl);
    const codeMethods = new Map(codeDecl.methods.map((m) => [m.name, m]));
    return {
        ...baseDef,
        extensionId,
        methods: baseDef.methods.map((m) => {
            const cm = codeMethods.get(m.name);
            return cm ? { ...cm, ...m } : m;
        }),
        ...Input.compact({
            callable: codeDecl.callable,
            callableExample: codeDecl.callableExample,
            callableInterface: codeDecl.callableInterface,
            callableSignature: codeDecl.callableSignature,
            handleMethods: codeDecl.handleMethods?.map((m) => ({
                ...m,
                visibility: "caller" as const,
            })),
            requiresWorkspace: codeDecl.requiresWorkspace,
            summary: codeDecl.summary,
        }),
    };
}

const isCapDef = (def: ObjectDefinition): boolean =>
    def.kind === "capability" || (def.kind === "control" && def.extensionId !== undefined);

export function createObjectCoreCapabilityProvider(
    objectCore: ObjectCoreRuntime,
    options?: { readonly toolRegistry?: ToolCallRegistry },
): CodeObjectProvider {
    const describe = (
        principal: CodeExecutionPrincipal,
        targetInstance?: string,
    ): readonly CodeObjectDescriptor[] => {
        const corePrincipal = buildObjectCorePrincipal(objectCore, principal);
        if (!corePrincipal) return [];
        const view = objectCore.projection.project(corePrincipal.effectiveSpace);
        if (!view.contextActive) return [];
        const instanceName = targetInstance ?? principal.instance;
        const isOwner = principal.audience === "native" && principal.localOwner === true;
        const allowedExt = principal.audience === "model" ? principal.allowedExtensions : undefined;
        const out: CodeObjectDescriptor[] = [];
        const seen = new Set<string>();
        const collect = (path: string, defId: string, disabled: boolean, overrideId?: string) => {
            const def = objectCore.registry.getDefinition(defId);
            if (!def || !isCapDef(def)) return;
            const publicId = overrideId ?? workerNamespaceFromDefId(def.id) ?? def.id;
            if (seen.has(publicId)) return;
            if (allowedExt && def.extensionId && !allowedExt.includes(def.extensionId)) return;
            const visible = objectCore.dispatcher.describeObject(corePrincipal, path);
            if (!visible) return;
            const enabled = !disabled;
            const methods = visible.methods;
            const handleMethods =
                enabled && def.handleMethods
                    ? def.handleMethods.filter(
                          (m) =>
                              (m.audiences ?? ["native", "model"]).includes(principal.audience) &&
                              evaluateCapabilityMethodAccess({ enabled: true, isOwner, method: m })
                                  .allowed,
                      )
                    : undefined;
            const callable = enabled ? def.callable : undefined;
            if (methods.length > 0 || callable === true) {
                seen.add(publicId);
                out.push(
                    toCodeDescriptorFromObjectDef(def, methods, handleMethods, callable, publicId),
                );
            }
        };
        if (instanceName) {
            const instMount = view.instancesByName.get(instanceName);
            for (const capMount of instMount?.capabilities.values() ?? []) {
                collect(
                    capMount.path,
                    capMount.capability.definitionId,
                    capMount.disabledMaintenanceFacet,
                    capMount.capability.objectId,
                );
            }
        }
        for (const ctrlMount of view.controlObjects.values()) {
            const def = objectCore.registry.getDefinition(ctrlMount.object.definitionId);
            if (!def || def.scope === "instance") continue;
            collect(
                ctrlMount.object.objectId,
                ctrlMount.object.definitionId,
                ctrlMount.object.status !== "active",
            );
        }
        return out;
    };
    const resolveCapabilityTarget = (
        objectId: string,
        operation: string,
        context: CodeMethodInvocationContext,
    ) => {
        let def = objectCore.registry.getDefinition(objectId);
        const targetInstance = context.instance ?? context.entryInstance;
        if (!def && targetInstance) {
            const inst = objectCore.registry.getInstanceByName(targetInstance);
            const cap = inst ? objectCore.registry.getCapability(inst.id, objectId) : undefined;
            if (cap) def = objectCore.registry.getDefinition(cap.definitionId);
        }
        if (!def || !isCapDef(def)) {
            throw new TypeError(`Unknown capability namespace: devshell.${objectId}`);
        }
        if (
            context.audience === "model" &&
            context.allowedExtensions &&
            def.extensionId &&
            !context.allowedExtensions.includes(def.extensionId)
        ) {
            throw remoteErr(
                controlErrorCodes.invalidTarget,
                `Capability namespace devshell.${objectId} is unavailable in this execution scope.`,
                { objectId },
            );
        }
        const principal = buildObjectCorePrincipal(objectCore, context);
        if (!principal) {
            throw remoteErr(
                controlErrorCodes.ownerAccessDenied,
                `devshell.${operation} requires an active mounted Context or Owner authority.`,
                { operation },
            );
        }
        const extId = def.extensionId ?? objectId;
        const path =
            def.scope === "control"
                ? objectId === extId
                    ? `/extensions/${extId}`
                    : `/extensions/${extId}/${objectId}`
                : `/instances/${targetInstance ?? ""}/${objectId}`;
        return { def, path, principal };
    };
    const describeGlobal = (): readonly CodeObjectDescriptor[] => {
        const byId = new Map<string, CodeObjectDescriptor>();
        if (options?.toolRegistry) {
            const buckets = new Map<string, { desc: CodeObjectDescriptor; seen: Set<string> }>();
            for (const { definition } of options.toolRegistry.listAll()) {
                const parsed = parseWorkerMethod(definition.name);
                if (!parsed) continue;
                let bucket = buckets.get(parsed.namespace);
                if (!bucket) {
                    bucket = {
                        desc: {
                            id: parsed.namespace,
                            methods: [],
                            scopeLevel: "instance",
                            summary: `Worker ${parsed.namespace} operations.`,
                        },
                        seen: new Set(),
                    };
                    buckets.set(parsed.namespace, bucket);
                }
                if (bucket.seen.has(parsed.method)) continue;
                bucket.seen.add(parsed.method);
                (bucket.desc.methods as CodeMethodDescriptor[]).push({
                    ...summarizeToolDescription(definition.description),
                    audiences: ["native", "model"],
                    inputSchema: (definition.inputSchema ?? OPEN_OBJECT_SCHEMA) as JsonValue,
                    name: parsed.method,
                    ...(definition.outputSchema === undefined
                        ? {}
                        : { outputSchema: definition.outputSchema as JsonValue }),
                });
            }
            for (const [id, bucket] of buckets) byId.set(id, bucket.desc);
        }
        for (const def of objectCore.registry.listDefinitions()) {
            if (!isCapDef(def) || (def.methods.length === 0 && def.callable !== true)) continue;
            const workerNs = workerNamespaceFromDefId(def.id);
            const publicId = workerNs ?? def.id;
            const next = toCodeDescriptorFromObjectDef(
                def,
                def.methods,
                def.handleMethods,
                def.callable,
                publicId,
            );
            const prev = byId.get(publicId);
            if (!prev) {
                byId.set(publicId, next);
            } else if (workerNs !== undefined) {
                const seen = new Set(prev.methods.map((m) => m.name));
                const merged = [...prev.methods];
                for (const m of next.methods) {
                    if (!seen.has(m.name)) {
                        seen.add(m.name);
                        merged.push(m);
                    }
                }
                byId.set(publicId, { ...prev, methods: merged });
            }
        }
        return [...byId.values()];
    };
    return {
        describe,
        describeGlobal,
        invoke: async (objectId, method, input, context) => {
            const { def, path, principal } = resolveCapabilityTarget(
                objectId,
                `${objectId}.${method}`,
                context,
            );
            return await objectCore.dispatcher.invoke(principal, path, method, input, {
                invocation: Input.compact({
                    allowedExtensions: context.allowedExtensions,
                    autoRemote: context.autoRemote,
                    deadlineMs: context.deadlineMs,
                    parentCallId: context.parentCallId,
                    remoteAccess: context.remoteAccess,
                    resolveInstanceTarget: context.resolveInstanceTarget,
                    toolCtxId: context.toolCtxId,
                    unwrapToolResult: def.id.startsWith("worker.") ? true : undefined,
                    workingDirectory: context.workingDirectory,
                }),
                resolvedWorkspace: context.workspace,
                signal: context.signal,
            });
        },
        openHandle: async (objectId, target, context) => {
            const open = objectCore.dispatcher.getHandleOpener(objectId);
            if (!open)
                throw new TypeError(`devshell.${objectId} does not support opening handles.`);
            const { def, path, principal } = resolveCapabilityTarget(
                objectId,
                `${objectId}()`,
                context,
            );
            const handle = objectCore.dispatcher.resolve(principal, path);
            const isOwner = context.audience === "native" && context.localOwner === true;
            const handleMethods = def.handleMethods;
            const permittedHandleMethods = handleMethods?.filter(
                (m) =>
                    (m.audiences ?? ["native", "model"]).includes(context.audience) &&
                    evaluateCapabilityMethodAccess({ enabled: true, isOwner, method: m }).allowed,
            );
            if (
                def.callable !== true ||
                handle.disabledMaintenanceFacet ||
                (handleMethods !== undefined && (permittedHandleMethods?.length ?? 0) === 0)
            ) {
                throw remoteErr(
                    controlErrorCodes.invalidTarget,
                    `devshell.${objectId} is not callable in this space.`,
                    { objectId, path },
                );
            }
            objectCore.dispatcher.recordAudit(principal, path, "openHandle", {
                allowed: true,
                layer: "allowed",
                method: "openHandle",
                path,
                reason: "Authorized.",
                targetUuid: handle.uuid,
            });
            const opened = await open(target, context);
            if (handleMethods === undefined) return opened;
            const allowedNames = new Set(permittedHandleMethods!.map((m) => m.name));
            return {
                close: () => opened.close(),
                invoke: async (method, input, invCtx) => {
                    if (!allowedNames.has(method)) {
                        throw remoteErr(
                            controlErrorCodes.ownerAccessDenied,
                            `Method "${objectId}().${method}" is not available for audience "${invCtx.audience}".`,
                            { method, objectId },
                        );
                    }
                    return await opened.invoke(method, input, invCtx);
                },
            };
        },
    };
}
