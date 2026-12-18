import {
    controlErrorCodes,
    createProcessTransport,
    createRemoteError,
    isRemoteInstanceAllowed,
    resolveInstanceControlPermissions,
    type ControlInstanceAdminOperation,
    type JsonValue,
} from "@portable-devshell/shared";
import { validateDelegatedInstanceSecurity } from "../../../instance/Public.js";

import type { Principal } from "../../../object/Api.js";
import type { CodeExecutionPrincipal, CodeMethodInvocationContext } from "../../Api.js";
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
type PrincipalWithEntry = Pick<
    CodeExecutionPrincipal,
    "audience" | "ctxId" | "instance" | "localOwner"
> & {
    readonly entryInstance?: string;
};
interface EntryControlPolicy {
    readonly controlInstances: readonly ControlInstanceAdminOperation[];
    readonly entryName?: string;
    readonly remoteAcl?: readonly string[];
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
const listSchema = (extra: Record<string, JsonValue>, required: readonly string[]): JsonValue => ({
    items: {
        properties: {
            description: STR,
            enabled: BOOL,
            provider: STR,
            tags: { items: STR, type: "array" },
            ...extra,
        },
        required: [...required],
        type: "object",
    },
    type: "array",
});

const NATIVE_LIST_SCHEMA = listSchema({ active: BOOL, mcpEnabled: BOOL, name: STR }, [
    "active",
    "enabled",
    "mcpEnabled",
    "name",
    "provider",
]);
const MODEL_AUTO_LIST_SCHEMA = listSchema({ current: BOOL, name: STR }, [
    "current",
    "name",
    "provider",
    "enabled",
]);
const MODEL_MANUAL_LIST_SCHEMA = listSchema({ current: BOOL, handle: STR }, [
    "current",
    "provider",
    "enabled",
]);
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

const isManualModel = (p: Pick<CodeExecutionPrincipal, "audience" | "autoRemote">) =>
    p.audience === "model" && p.autoRemote !== true;

const defineObserved = (cfg: {
    extra?: Record<string, JsonValue>;
    manualEx: string;
    manualSummary: string;
    name: string;
    nativeEx: string;
    summary: string;
    read: (
        proc: ReturnType<typeof createProcessTransport>,
        input: Record<string, JsonValue>,
        signal: AbortSignal,
    ) => Promise<JsonValue>;
}) =>
    defineMethod({
        audiences: ["native", "model"],
        describe: (p) =>
            isManualModel(p)
                ? {
                      example: cfg.manualEx,
                      inputSchema: objSchema({ handle: STR, ...cfg.extra }),
                      summary: cfg.manualSummary,
                  }
                : undefined,
        example: cfg.nativeEx,
        handler: async (input, ctx, deps) => {
            const resolved = await deps.targets.resolveObservedInstance(input, ctx);
            const value = await cfg.read(
                createProcessTransport(deps.options.endpoint, resolved.name),
                input,
                ctx.signal,
            );
            return ctx.audience === "model"
                ? redactModelInstanceIdentity(value, resolved.name, resolved.label)
                : value;
        },
        inputSchema: objSchema({ handle: STR, name: STR, ...cfg.extra }),
        name: cfg.name,
        summary: cfg.summary,
    });

const defineLifecycle = (
    name: "start" | "stop",
    summary: string,
    run: (
        proc: ReturnType<typeof createProcessTransport>,
        signal: AbortSignal,
    ) => Promise<JsonValue>,
) =>
    defineMethod({
        audiences: ["native"],
        example: `await devshell.instance.${name}({ name: "demo-local" })`,
        handler: async (input, ctx, deps) =>
            await run(
                createProcessTransport(deps.options.endpoint, requireString(input, "name")),
                ctx.signal,
            ),
        inputSchema: NAME_SCHEMA,
        name,
        requireLocalOwner: true,
        summary,
    });

const defineAdminTarget = (
    op: Exclude<ControlInstanceAdminOperation, "create">,
    summary: string,
    editorMethod: "deleteInstance" | "disableInstance" | "enableInstance",
) =>
    defineMethod({
        audiences: ["native", "model"],
        describe: (p) => (isManualModel(p) ? { inputSchema: MANUAL_HANDLE_SCHEMA } : undefined),
        handler: async (input, ctx, deps) => {
            const targetName = await assertAdminTarget(
                ctx,
                deps,
                op,
                requireString(input, isManualModel(ctx) ? "handle" : "name"),
            );
            return await requirePort(deps.options.instanceEditor, "Instance editing")[editorMethod](
                { instanceName: targetName },
            );
        },
        inputSchema: NAME_SCHEMA,
        name: op,
        summary,
        visible: (p, deps) => isAdminVisible(p, deps, op),
    });

export const INSTANCE_NAMESPACE = defineNamespace({
    callable: true,
    describeCallable: (p) =>
        p.audience === "native"
            ? {
                  callableExample:
                      'const peer = devshell.instance({ name: "demo-remote", workspace: "/srv/app" }); await peer.bash.run({ command: "uname -a" });',
                  callableSignature:
                      "(target: { name?: string; workspace: string }): InstanceHandle",
              }
            : p.autoRemote === true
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
                },
    id: "instance",
    methods: [
        defineMethod({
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
            handler: async (input, ctx, deps) => {
                const tag =
                    typeof input.tag === "string" && input.tag.trim().length > 0
                        ? input.tag.trim()
                        : undefined;
                const rawAll = listRawInstances(deps);
                const raw =
                    tag === undefined
                        ? rawAll
                        : rawAll.filter((i) => i.tags?.includes(tag) === true);
                if (ctx.audience !== "model") return raw as unknown as JsonValue;
                const entry = resolveEntryName(ctx);
                const allowed =
                    entry === undefined
                        ? raw
                        : raw.filter((i) => deps.targets.isRemoteAllowed(entry, i.name));
                const project = (
                    i: RawInstanceInfo,
                    current: boolean,
                    extra?: Record<string, JsonValue>,
                ): JsonValue => ({
                    current,
                    ...metadataFields(i),
                    enabled: i.enabled,
                    provider: i.provider,
                    ...extra,
                });
                const registry =
                    ctx.ctxId !== undefined ? deps.options.contexts?.registry : undefined;
                if (registry === undefined) {
                    return ctx.autoRemote === true
                        ? allowed.map((i) => project(i, i.name === entry, { name: i.name }))
                        : allowed.filter((i) => i.name === entry).map((i) => project(i, true));
                }
                const projected: JsonValue[] = [];
                for (const item of allowed) {
                    if (item.name === entry) {
                        try {
                            await registry.assertInstanceAvailable(ctx.ctxId!, item.name);
                        } catch {
                            continue;
                        }
                        projected.push(
                            project(
                                item,
                                true,
                                ctx.autoRemote === true ? { name: item.name } : undefined,
                            ),
                        );
                        continue;
                    }
                    const ref = await registry.referenceInstance(ctx.ctxId!, item.name);
                    if (ref === undefined) continue;
                    projected.push(
                        project(
                            item,
                            false,
                            ctx.autoRemote === true
                                ? { name: item.name }
                                : ref.handle === undefined
                                  ? undefined
                                  : { handle: ref.handle },
                        ),
                    );
                }
                return projected;
            },
            inputSchema: objSchema({ tag: STR }),
            name: "list",
            outputSchema: NATIVE_LIST_SCHEMA,
            summary: "List configured and active DevShell instances (optionally filtered by tag).",
        }),
        defineObserved({
            manualEx: 'await devshell.instance.status() // or { handle: "<ih-...>" }',
            manualSummary:
                "Read runtime status for the current instance (omit handle) or a peer instance by opaque handle.",
            name: "status",
            nativeEx: 'await devshell.instance.status({ name: "demo-local" })',
            read: async (proc, _input, signal) =>
                (await proc.snapshot(signal)).snapshot as unknown as JsonValue,
            summary:
                "Read runtime status for an instance (pass name in native mode, or handle/current name in model mode).",
        }),
        defineLifecycle(
            "start",
            "Start the worker daemon for an instance.",
            async (p, s) => (await (await p.start({ signal: s })).snapshot) as unknown as JsonValue,
        ),
        defineLifecycle(
            "stop",
            "Stop the worker daemon for an instance.",
            async (p, s) => (await p.stop(s)) as unknown as JsonValue,
        ),
        defineObserved({
            extra: { limit: { type: "integer" } },
            manualEx:
                'await devshell.instance.logs({ limit: 50 }) // or { handle: "<ih-...>", limit: 50 }',
            manualSummary:
                "Read recent worker logs for the current instance (omit handle) or a peer instance by opaque handle.",
            name: "logs",
            nativeEx: 'await devshell.instance.logs({ name: "demo-local", limit: 50 })',
            read: async (proc, input, signal) =>
                (await proc.readLogs(
                    typeof input.limit === "number" ? { limit: input.limit } : undefined,
                    signal,
                )) as unknown as JsonValue,
            summary: "Read recent worker logs for an instance.",
        }),
        defineAdminTarget("enable", "Enable a disabled instance.", "enableInstance"),
        defineAdminTarget("disable", "Disable an enabled instance.", "disableInstance"),
        defineAdminTarget("delete", "Delete an instance configuration.", "deleteInstance"),
        defineMethod({
            audiences: ["native", "model"],
            handler: async (input, ctx, deps) => {
                assertAdminCreate(ctx, deps, input);
                return (await requirePort(
                    deps.options.instanceCreate,
                    "Instance creation",
                ).createInstance(input)) as unknown as JsonValue;
            },
            inputSchema: { additionalProperties: true, type: "object" },
            name: "create",
            summary: "Create a new instance from a validated draft object.",
            visible: (p, deps) => isAdminVisible(p, deps, "create"),
        }),
    ],
    scopeLevel: "control",
    summary: "Instance lifecycle management and InstanceHandle factory.",
});

const resolveEntryName = (p: { readonly entryInstance?: string; readonly instance?: string }) =>
    p.entryInstance ?? p.instance;

function remoteError(
    code: string,
    message: string,
    details: Record<string, JsonValue | undefined>,
) {
    const clean: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(details)) if (v !== undefined) clean[k] = v;
    return createRemoteError({ code, details: clean, message, retryable: false });
}

function resolveEntryControlPolicy(
    principal: PrincipalWithEntry,
    deps: ControlNamespaceDeps,
): EntryControlPolicy {
    const entryName = resolveEntryName(principal);
    if (entryName === undefined) return { controlInstances: [] };
    const configured = deps.options.config?.().instances.find((i) => i.name === entryName);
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

function checkDelegatedAdmin(
    principal: PrincipalWithEntry,
    deps: ControlNamespaceDeps,
    operation: ControlInstanceAdminOperation,
): { readonly allowed: boolean; readonly policy: EntryControlPolicy } {
    const policy = resolveEntryControlPolicy(principal, deps);
    const core = deps.options.objectCore;
    if (core === undefined || policy.entryName === undefined) {
        return { allowed: policy.controlInstances.includes(operation), policy };
    }
    const entry = core.registry.getInstanceByName(policy.entryName);
    if (entry === undefined) return { allowed: false, policy };
    // Explicit stateful ctxId missing/discarded in ObjectCore must fail closed.
    const ctx =
        principal.ctxId === undefined
            ? core.registry.ensureStatelessContext(entry.id)
            : core.registry.getContext(principal.ctxId);
    if (ctx === undefined) return { allowed: false, policy };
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
    return {
        allowed: core.dispatcher.explain(objectPrincipal, "/instances", operation).allowed,
        policy,
    };
}

const isAdminVisible = (
    p: CodeExecutionPrincipal,
    deps: ControlNamespaceDeps,
    op: ControlInstanceAdminOperation,
) => p.audience === "native" || checkDelegatedAdmin(p, deps, op).allowed;

function assertAdminOp(
    ctx: CodeMethodInvocationContext,
    deps: ControlNamespaceDeps,
    op: ControlInstanceAdminOperation,
): EntryControlPolicy | undefined {
    if (ctx.audience === "native") {
        if (ctx.localOwner) return undefined;
        throw remoteError(
            controlErrorCodes.ownerAccessDenied,
            `devshell.instance.${op} requires Owner authority under /control.`,
            { operation: `instance.${op}` },
        );
    }
    const { allowed, policy } = checkDelegatedAdmin(ctx, deps, op);
    if (!allowed || (op !== "create" && policy.entryName === undefined)) {
        throw remoteError(
            controlErrorCodes.ownerAccessDenied,
            `devshell.instance.${op} is not mounted on ${policy.entryName ?? "this space"}; configure [security.control].instances or use Owner authority.`,
            { entryInstance: policy.entryName, operation: `instance.${op}` },
        );
    }
    return policy;
}

function assertAdminCreate(
    ctx: CodeMethodInvocationContext,
    deps: ControlNamespaceDeps,
    draft: Record<string, JsonValue>,
): void {
    const policy = assertAdminOp(ctx, deps, "create");
    if (policy === undefined) return;
    const violation = validateDelegatedInstanceSecurity(draft.security, policy.entryName, policy);
    if (violation !== undefined) {
        throw remoteError(controlErrorCodes[violation.code], violation.message, {
            entryInstance: policy.entryName,
            field: violation.field,
        });
    }
}

async function assertAdminTarget(
    ctx: CodeMethodInvocationContext,
    deps: ControlNamespaceDeps,
    op: Exclude<ControlInstanceAdminOperation, "create">,
    rawTarget: string,
): Promise<string> {
    const policy = assertAdminOp(ctx, deps, op);
    if (policy === undefined) return rawTarget;
    const entryName = policy.entryName!;
    let targetName: string;
    if (rawTarget === "current") {
        targetName = entryName;
    } else if (
        ctx.ctxId !== undefined &&
        rawTarget.startsWith("ih-") &&
        deps.options.contexts !== undefined
    ) {
        targetName = await deps.options.contexts.registry.resolveRemoteInstanceHandle(
            ctx.ctxId,
            rawTarget,
        );
    } else if (ctx.autoRemote !== true) {
        throw remoteError(
            controlErrorCodes.invalidTarget,
            `devshell.instance.${op} in manual mode requires an opaque instance handle (ih-...) from instance.list() or "current".`,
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
    if (ctx.ctxId !== undefined && deps.options.contexts !== undefined) {
        await deps.options.contexts.registry.assertInstanceAvailable(ctx.ctxId, targetName);
    }
    return targetName;
}

function listRawInstances(deps: ControlNamespaceDeps): RawInstanceInfo[] {
    const configured = deps.options.config?.().instances;
    return configured !== undefined
        ? configured.map((i) => ({
              active: deps.options.instances.get(i.name) !== undefined,
              ...metadataFields(i),
              enabled: i.enabled,
              mcpEnabled: i.mcp.enabled,
              name: i.name,
              provider: i.provider,
          }))
        : deps.options.instances.list().map(({ config: c }) => ({
              active: true,
              ...metadataFields(c),
              enabled: true,
              mcpEnabled: c.mcpEnabled,
              name: c.name,
              provider: c.provider,
          }));
}

const metadataFields = (item: { description?: string; tags?: readonly string[] }) => ({
    ...(item.description === undefined ? {} : { description: item.description }),
    ...(item.tags === undefined || item.tags.length === 0 ? {} : { tags: [...item.tags] }),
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
