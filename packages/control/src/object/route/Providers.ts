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
    validateDelegatedInstanceSecurity,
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
    Principal,
} from "../Api.js";
import { evaluateCapabilityMethodAccess } from "../core/Dispatcher.js";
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

function buildObjectCorePrincipal(
    objectCore: ObjectCoreRuntime,
    ctx: CtxLike,
): Principal | undefined {
    const reqId = ctx.requestId ?? "code";
    const owner = (): Principal => ({
        actor: { channel: "local-socket", kind: "owner", subjectId: reqId },
        audience: ctx.audience === "model" ? "model" : "human",
        effectiveSpace: { kind: "root" },
        requestId: reqId,
    });
    if (ctx.audience === "native" && ctx.localOwner) return owner();
    const entryName = ctx.entryInstance ?? ctx.instance;
    const entry = entryName ? objectCore.registry.getInstanceByName(entryName) : undefined;
    const ctxRecord = entry
        ? ctx.ctxId !== undefined
            ? objectCore.registry.getContext(ctx.ctxId)
            : objectCore.registry.ensureStatelessContext(entry.id)
        : undefined;
    if (!entry || !ctxRecord) return undefined;
    return {
        actor: {
            entryInstanceId: entry.id,
            entryInstanceName: entry.name,
            kind: "mcp-client",
            subjectId: `code:${ctxRecord.ctxId}`,
        },
        audience: ctx.audience === "model" ? "model" : "human",
        effectiveSpace: {
            ctxId: ctxRecord.ctxId,
            entryInstanceId: entry.id,
            entryInstanceName: entry.name,
            kind: "context",
            ...(ctxRecord.stateless === true ? { stateless: true } : {}),
        },
        requestId: reqId,
    };
}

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
        const policy = { controlInstances, entryName, remoteAcl };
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
                            const v = validateDelegatedInstanceSecurity(
                                input.security,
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
type ToolBucketMap = Map<
    string,
    { descriptor: CodeObjectDescriptor; toolNames: Map<string, string> }
>;

export class ToolCallCodeObjectProvider implements CodeObjectProvider {
    readonly #endpoint: Endpoint;
    readonly #toolRegistry: ToolCallRegistry;

    constructor(options: { readonly endpoint: Endpoint; readonly toolRegistry: ToolCallRegistry }) {
        this.#endpoint = options.endpoint;
        this.#toolRegistry = options.toolRegistry;
    }

    describe(
        principal: CodeExecutionPrincipal,
        instance?: string,
    ): readonly CodeObjectDescriptor[] {
        return [...this.#collect(instance, principal.audience).values()].map((e) => e.descriptor);
    }

    describeGlobal(): readonly CodeObjectDescriptor[] {
        return [...this.#group(this.#toolRegistry.listAll(), false).values()].map(
            (e) => e.descriptor,
        );
    }

    async invoke(
        objectId: string,
        method: string,
        input: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue | undefined> {
        if (!context.instance || !context.workspace) {
            throw new Error(
                `devshell.${objectId}.${method}() requires an active instance and workspace.`,
            );
        }
        const entry = this.#collect(context.instance, context.audience).get(objectId);
        const toolName = entry?.toolNames.get(method);
        if (!toolName)
            throw new TypeError(`Worker method devshell.${objectId}.${method} is unavailable.`);
        const effectiveCtxId = context.toolCtxId ?? context.ctxId;
        const rawOutput = await createToolTransport(this.#endpoint, context.instance).callStreaming(
            toolName,
            clampToolWaitInputForDeadline(toolName, input, context.deadlineMs),
            context.workspace,
            {
                ...Input.compact({
                    autoRemote: context.autoRemote === true ? true : undefined,
                    ctxId: effectiveCtxId,
                    source:
                        context.audience === "model" && effectiveCtxId !== undefined
                            ? ("mcp" as const)
                            : undefined,
                }),
                operationId: context.parentCallId,
                signal: context.signal,
            },
        );
        const output = extractToolResultPresentation(rawOutput).structured;
        if (
            Input.isRecord(output) &&
            output.result === null &&
            Input.isRecord(output.error) &&
            typeof output.error.message === "string"
        ) {
            const code = typeof output.error.code === "string" ? output.error.code : "tool.failed";
            const base = `devshell.${objectId}.${method} failed [${code}]: ${output.error.message}`;
            const methodDesc = entry?.descriptor.methods.find((item) => item.name === method);
            if (code === "tool.invalidArguments" && methodDesc) {
                throw new TypeError(
                    `${base}\nSignature:\n  ${formatMethodSignature(methodDesc, `devshell.${objectId}`)}`,
                );
            }
            throw new Error(base);
        }
        return output;
    }

    #collect(instance: string | undefined, audience: CodeAudience): ToolBucketMap {
        const inc = audience === "native";
        return instance
            ? this.#group(
                  this.#toolRegistry.list(instance, inc ? { includeDisabledMcp: true } : {}),
                  inc,
              )
            : new Map();
    }

    #group(
        entries: ReturnType<ToolCallRegistry["list"]>,
        includeDisabledMcp: boolean,
    ): ToolBucketMap {
        const result: ToolBucketMap = new Map();
        for (const { definition } of entries) {
            const parsed = parseWorkerMethod(definition.name);
            if (!parsed) continue;
            const { namespace, method } = parsed;
            let bucket = result.get(namespace);
            if (!bucket) {
                bucket = {
                    descriptor: {
                        id: namespace,
                        methods: [],
                        scopeLevel: "instance",
                        summary: `Worker ${namespace} operations.`,
                    },
                    toolNames: new Map(),
                };
                result.set(namespace, bucket);
            }
            if (bucket.toolNames.has(method)) continue;
            bucket.toolNames.set(method, definition.name);
            const desc = definition.description?.trim() ?? "";
            const firstLine = (desc.split("\n", 1)[0] ?? "").trim();
            (bucket.descriptor.methods as CodeMethodDescriptor[]).push(
                Input.compact({
                    audiences: includeDisabledMcp ? ["native"] : ["native", "model"],
                    description: desc || undefined,
                    inputSchema: (definition.inputSchema ?? OPEN_OBJECT_SCHEMA) as JsonValue,
                    name: method,
                    outputSchema: definition.outputSchema as JsonValue | undefined,
                    summary: firstLine.length <= 160 ? firstLine : `${firstLine.slice(0, 157)}...`,
                }) as CodeMethodDescriptor,
            );
        }
        return result;
    }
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
        id: def.id,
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
    (def.kind === "capability" && !def.id.startsWith("worker.")) ||
    (def.kind === "control" && def.extensionId !== undefined);

export function createObjectCoreCapabilityProvider(
    objectCore: ObjectCoreRuntime,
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
        const collect = (path: string, defId: string, disabled: boolean) => {
            const def = objectCore.registry.getDefinition(defId);
            if (!def || !isCapDef(def) || seen.has(def.id)) return;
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
                seen.add(def.id);
                out.push(toCodeDescriptorFromObjectDef(def, methods, handleMethods, callable));
            }
        };
        if (instanceName) {
            const instMount = view.instancesByName.get(instanceName);
            for (const capMount of instMount?.capabilities.values() ?? []) {
                collect(
                    capMount.path,
                    capMount.capability.definitionId,
                    capMount.disabledMaintenanceFacet,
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
        const def = objectCore.registry.getDefinition(objectId);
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
                : `/instances/${context.instance ?? context.entryInstance ?? ""}/${objectId}`;
        return { def, path, principal };
    };
    return {
        describe,
        describeGlobal: () =>
            objectCore.registry
                .listDefinitions()
                .filter((def) => isCapDef(def) && (def.methods.length > 0 || def.callable === true))
                .map((def) => toCodeDescriptorFromObjectDef(def)),
        invoke: async (objectId, method, input, context) => {
            const { path, principal } = resolveCapabilityTarget(
                objectId,
                `${objectId}.${method}`,
                context,
            );
            return await objectCore.dispatcher.invoke(principal, path, method, input, {
                invocation: Input.compact({
                    allowedExtensions: context.allowedExtensions,
                    autoRemote: context.autoRemote,
                    remoteAccess: context.remoteAccess,
                    resolveInstanceTarget: context.resolveInstanceTarget,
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
            if (def.callable !== true || handle.disabledMaintenanceFacet) {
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
            return open(target, context);
        },
    };
}
