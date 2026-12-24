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
    applyDelegatedCreateDefaults,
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

interface ControlMethodEntry {
    readonly audiences: readonly CodeAudience[];
    readonly describe?: (p: CodeExecutionPrincipal) => Partial<CodeMethodDescriptor> | undefined;
    readonly handler: (
        input: Record<string, JsonValue>,
        ctx: CodeMethodInvocationContext,
    ) => Promise<JsonValue | undefined> | JsonValue | undefined;
    readonly inputSchema: JsonValue;
    readonly name: string;
    readonly ownerOnly?: boolean;
    readonly summary: string;
    readonly visible?: (p: CodeExecutionPrincipal) => boolean;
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
const MANUAL_HANDLE_SCHEMA = objSchema({ handle: STR }, ["handle"]);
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
    if (Array.isArray(value))
        return value.map((e) => redactModelInstanceIdentity(e, rawName, label));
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

/** Thin Code Mode projection over Control's ObjectCore namespaces (`instance`, `config`, `extension`, `context`), preserving manual-mode `ih-` handle redaction. */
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
        const oauthScopes =
            cfg?.mcp.auth.mode === "oauth2" ? cfg.mcp.auth.oauth2.requiredScopes : undefined;
        const policy = {
            controlInstances,
            ...(disabledExtensions.length > 0 ? { disabledExtensions } : {}),
            entryName,
            ...(cfg?.mcp.auth.mode === undefined ? {} : { mcpAuthMode: cfg.mcp.auth.mode }),
            ...(oauthScopes !== undefined && oauthScopes.length > 0
                ? { mcpOAuthRequiredScopes: oauthScopes }
                : {}),
            remoteAcl: targets.entryRemoteAcl(entryName),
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

    const invokeControl = async (
        ctx: CodeMethodInvocationContext,
        path: string,
        method: string,
        input: JsonValue,
    ): Promise<JsonValue | undefined> => {
        if (!options.objectCore) {
            throw remoteErr(
                controlErrorCodes.ownerAccessDenied,
                `${path}.${method} is unavailable without the Control object runtime.`,
                { operation: `${path}.${method}` },
            );
        }
        const principal = buildObjectCorePrincipal(options.objectCore, ctx);
        if (!principal) {
            throw remoteErr(
                controlErrorCodes.ownerAccessDenied,
                `${path}.${method} requires a mounted Context.`,
                { operation: `${path}.${method}` },
            );
        }
        return await options.objectCore.dispatcher.invoke(principal, path, method, input, {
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

    const native = (
        name: string,
        summary: string,
        handler: ControlMethodEntry["handler"],
        inputSchema: JsonValue = ID_SCHEMA,
        ownerOnly = false,
    ): ControlMethodEntry => ({
        audiences: ["native"],
        handler,
        inputSchema,
        name,
        ...(ownerOnly ? { ownerOnly: true } : {}),
        summary,
    });

    const observed = (
        name: "logs" | "status",
        summary: string,
        read: (
            proc: ReturnType<typeof createProcessTransport>,
            input: Record<string, JsonValue>,
            signal: AbortSignal,
        ) => Promise<JsonValue>,
        extra?: Record<string, JsonValue>,
    ): ControlMethodEntry => ({
        audiences: ["native", "model"],
        describe: (p) =>
            isManualModel(p) ? { inputSchema: objSchema({ handle: STR, ...extra }) } : undefined,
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

    const adminTarget = (
        op: Exclude<ControlInstanceAdminOperation, "create">,
        summary: string,
    ): ControlMethodEntry => ({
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
            return await invokeControl(ctx, "/instances", op, { instanceName: targetName });
        },
        inputSchema: NAME_SCHEMA,
        name: op,
        summary,
        visible: (p) => p.audience === "native" || checkDelegatedAdmin(p, op).allowed,
    });

    const namespaces: Array<{
        readonly callable?: boolean;
        readonly id: string;
        readonly methods: readonly ControlMethodEntry[];
        readonly summary: string;
    }> = [
        {
            callable: true,
            id: "instance",
            summary: "Instance lifecycle management and InstanceHandle factory.",
            methods: [
                {
                    audiences: ["native", "model"],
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
                                ...(i.description === undefined
                                    ? {}
                                    : { description: i.description }),
                                enabled: i.enabled,
                                mcpEnabled: i.mcp.enabled,
                                name: i.name,
                                provider: i.provider,
                                ...(i.tags?.length ? { tags: [...i.tags] } : {}),
                            }));
                        if (ctx.audience !== "model") return raw as unknown as JsonValue;
                        const entry = ctx.entryInstance ?? ctx.instance;
                        const allowed = entry
                            ? raw.filter((i) => targets.isRemoteAllowed(entry, i.name))
                            : raw;
                        const toRow = (
                            i: (typeof raw)[number],
                            current: boolean,
                            extra?: Record<string, JsonValue>,
                        ): JsonValue => ({
                            current,
                            ...(i.description === undefined ? {} : { description: i.description }),
                            enabled: i.enabled,
                            provider: i.provider,
                            ...(i.tags?.length ? { tags: i.tags } : {}),
                            ...extra,
                        });
                        const reg =
                            ctx.ctxId !== undefined ? options.contexts?.registry : undefined;
                        if (!reg) {
                            return ctx.autoRemote === true
                                ? allowed.map((i) => toRow(i, i.name === entry, { name: i.name }))
                                : allowed
                                      .filter((i) => i.name === entry)
                                      .map((i) => toRow(i, true));
                        }
                        const out: JsonValue[] = [];
                        for (const item of allowed) {
                            const isEntry = item.name === entry;
                            const ref = isEntry
                                ? await reg.assertInstanceAvailable(ctx.ctxId!, item.name).then(
                                      () => ({ handle: undefined as string | undefined }),
                                      () => undefined,
                                  )
                                : await reg.referenceInstance(ctx.ctxId!, item.name);
                            if (!ref) continue;
                            out.push(
                                toRow(
                                    item,
                                    isEntry,
                                    ctx.autoRemote === true
                                        ? { name: item.name }
                                        : ref.handle
                                          ? { handle: ref.handle }
                                          : undefined,
                                ),
                            );
                        }
                        return out;
                    },
                    inputSchema: objSchema({ tag: STR }),
                    name: "list",
                    summary: "List visible DevShell instances (optionally filtered by tag).",
                },
                observed(
                    "status",
                    "Read runtime status for an instance.",
                    async (p, _i, s) => (await p.snapshot(s)).snapshot as unknown as JsonValue,
                ),
                native(
                    "start",
                    "Start the worker daemon for an instance.",
                    async (i, ctx) =>
                        (await (
                            await createProcessTransport(
                                options.endpoint,
                                requireStr(i, "name"),
                            ).start({ signal: ctx.signal })
                        ).snapshot) as unknown as JsonValue,
                    NAME_SCHEMA,
                    true,
                ),
                native(
                    "stop",
                    "Stop the worker daemon for an instance.",
                    async (i, ctx) =>
                        (await createProcessTransport(options.endpoint, requireStr(i, "name")).stop(
                            ctx.signal,
                        )) as unknown as JsonValue,
                    NAME_SCHEMA,
                    true,
                ),
                observed(
                    "logs",
                    "Read recent worker logs for an instance.",
                    async (p, i, s) =>
                        (await p.readLogs(
                            typeof i.limit === "number" ? { limit: i.limit } : undefined,
                            s,
                        )) as unknown as JsonValue,
                    { limit: { type: "integer" } },
                ),
                adminTarget("enable", "Enable a disabled instance."),
                adminTarget("disable", "Disable an enabled instance."),
                adminTarget("delete", "Delete an instance configuration."),
                {
                    audiences: ["native", "model"],
                    handler: async (input, ctx) => {
                        const policy = assertAdminOp(ctx, "create");
                        let effectiveInput: JsonValue = input;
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
                            effectiveInput = applyDelegatedCreateDefaults(input, policy);
                        }
                        return await invokeControl(ctx, "/instances", "create", effectiveInput);
                    },
                    inputSchema: { additionalProperties: true, type: "object" },
                    name: "create",
                    summary: "Create a new instance from a validated draft object.",
                    visible: (p) =>
                        p.audience === "native" || checkDelegatedAdmin(p, "create").allowed,
                },
            ],
        },
        ...(options.config
            ? [
                  {
                      id: "config",
                      summary: "Control configuration inspection.",
                      methods: [
                          native(
                              "get",
                              "Read the redacted Control configuration view.",
                              () => toConfigView(options.config!()) as unknown as JsonValue,
                              EMPTY_SCHEMA,
                          ),
                      ],
                  },
              ]
            : []),
        ...(options.extensionControl
            ? (() => {
                  const ext = options.extensionControl;
                  const extAction = (
                      name: "enable" | "reload",
                      summary: string,
                      out: Record<string, JsonValue>,
                  ) =>
                      native(
                          name,
                          summary,
                          async (i) => {
                              const id = requireStr(i, "id");
                              await ext[name](id);
                              return { id, ...out };
                          },
                          ID_SCHEMA,
                          true,
                      );
                  return [
                      {
                          id: "extension",
                          summary: "Control extension lifecycle management.",
                          methods: [
                              native(
                                  "list",
                                  "List installed Control extensions.",
                                  async () => (await ext.list()) as unknown as JsonValue,
                                  EMPTY_SCHEMA,
                              ),
                              native(
                                  "inspect",
                                  "Inspect one installed extension by id.",
                                  async (i) => {
                                      const id = requireStr(i, "id");
                                      const found = (await ext.list()).find((e) => e.id === id);
                                      if (!found)
                                          throw new Error(`Extension ${id} is not installed.`);
                                      return found as unknown as JsonValue;
                                  },
                              ),
                              extAction("enable", "Enable an installed extension.", {
                                  enabled: true,
                              }),
                              native(
                                  "disable",
                                  "Disable an installed extension.",
                                  async (i) => {
                                      const id = requireStr(i, "id");
                                      await ext.disable(
                                          id,
                                          i.cascade === true ? { cascade: true } : undefined,
                                      );
                                      return { enabled: false, id };
                                  },
                                  objSchema({ cascade: BOOL, id: STR }, ["id"]),
                                  true,
                              ),
                              extAction("reload", "Reload an active extension generation.", {
                                  reloaded: true,
                              }),
                          ],
                      },
                  ];
              })()
            : []),
        ...(options.contexts
            ? [
                  {
                      id: "context",
                      summary: "Control Context observation.",
                      methods: [
                          native(
                              "list",
                              "List active and recent Agent contexts.",
                              async (i) =>
                                  (await options.contexts!.registry.list(
                                      Input.compact({
                                          instance:
                                              typeof i.instance === "string"
                                                  ? i.instance
                                                  : undefined,
                                          status:
                                              typeof i.status === "string"
                                                  ? (i.status as never)
                                                  : undefined,
                                      }),
                                  )) as unknown as JsonValue,
                              objSchema({ instance: STR, status: STR }),
                          ),
                      ],
                  },
              ]
            : []),
    ];

    const project = (
        ns: (typeof namespaces)[number],
        p?: CodeExecutionPrincipal,
    ): CodeObjectDescriptor | undefined => {
        const methods = ns.methods
            .filter((m) => !p || (m.audiences.includes(p.audience) && (!m.visible || m.visible(p))))
            .map((m) => {
                const ov = p ? m.describe?.(p) : undefined;
                return Input.compact({
                    audiences: m.audiences,
                    inputSchema: ov?.inputSchema ?? m.inputSchema,
                    name: m.name,
                    summary: ov?.summary ?? m.summary,
                }) as CodeMethodDescriptor;
            });
        if (p && methods.length === 0 && ns.callable !== true) return undefined;
        const callableSignature =
            ns.callable && p
                ? p.audience === "native"
                    ? "(target: { name?: string; workspace: string }): InstanceHandle"
                    : p.autoRemote === true
                      ? "(target: string | { name?: string; workspace?: string }): InstanceHandle"
                      : "(target: { handle?: string; workspace?: string }): InstanceHandle"
                : undefined;
        return Input.compact({
            callable: ns.callable,
            callableSignature,
            id: ns.id,
            methods,
            scopeLevel: "control",
            summary: ns.summary,
        }) as CodeObjectDescriptor;
    };

    return {
        describe: (p) => namespaces.flatMap((ns) => (project(ns, p) ? [project(ns, p)!] : [])),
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
