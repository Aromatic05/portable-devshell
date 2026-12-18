import assert from "node:assert/strict";
import type { Instance } from "@portable-devshell/core";
import {
    isInstanceExtensionEnabled,
    resolveInstanceControlPermissions,
    resolveRemoteInstanceAcl,
    type ControlInstanceConfig,
    type ControlPortContext,
} from "@portable-devshell/shared";
import type {
    AuthDecisionLayer,
    DelegationCeiling,
    DevObjectStatus,
    ObjectAuthAuditEvent,
    ObjectDefinition,
    ObjectErrorCode,
    ObjectHandle,
    ObjectMethodDescriptor,
    Principal,
} from "../../../src/object/Api.js";
import {
    ObjectError,
    createObjectCore,
    ownerPrincipalFromControlSubject,
    resolveConfiguredInstanceObjectId,
} from "../../../src/object/Public.js";

export const UUID_A = "11111111-1111-4111-8111-111111111111",
    UUID_B = "22222222-2222-4222-8222-222222222222";
export const UUID_C = "33333333-3333-4333-8333-333333333333",
    UUID_B_NEW = "44444444-4444-4444-8444-444444444444";
export const OWNER_SUBJECT = { id: "local-owner", kind: "local-owner" } as const;
export const OWNER = ownerPrincipalFromControlSubject({ id: "uid:1000", kind: "local-owner" })!;
export type TestCore = ReturnType<typeof createObjectCore>;
export type BrokerSessionReq = {
    argv: readonly string[];
    ctxId: string;
    parentCallId: string;
    sessionId: string;
    workspace: string;
};

export const capDef = (
    id: string,
    methods: readonly ObjectMethodDescriptor[],
): ObjectDefinition => ({ id, kind: "capability", methods, scope: "instance" });
export const BASE_DEFS: readonly ObjectDefinition[] = [
    capDef("file", [
        { name: "read", requiresWorkspace: true, visibility: "caller" },
        { mutating: true, name: "write", requiresWorkspace: true, visibility: "caller" },
    ]),
    capDef("secret", [
        { name: "get", visibility: "caller" },
        { mutating: true, name: "set", visibility: "owner" },
        { mutating: true, name: "delete", visibility: "owner" },
    ]),
    capDef("artifact", [
        { mutating: true, name: "share", visibility: "caller" },
        { maintenanceWhenDisabled: true, name: "shares", visibility: "caller" },
        { maintenanceWhenDisabled: true, mutating: true, name: "revoke", visibility: "caller" },
    ]),
    capDef("browser", [
        { mutating: true, name: "open", visibility: "caller" },
        { maintenanceWhenDisabled: true, name: "sessions", visibility: "caller" },
    ]),
    {
        id: "control.instances",
        kind: "control",
        scope: "control",
        methods: [
            ...["create", "disable", "enable", "delete"].map((name) => ({
                mutating: true,
                name,
                visibility: "owner" as const,
            })),
            { name: "list", visibility: "owner" },
        ],
    },
    {
        id: "context",
        kind: "context",
        scope: "context",
        methods: [
            { name: "info", visibility: "caller" },
            { mutating: true, name: "mask", visibility: "context" },
        ],
    },
];

export const ownerRoot = (
    channel:
        "local-socket" | "oauth2" | "bearer-token" | "pair-code" | "web-session" = "local-socket",
): Principal => ({
    actor: { channel, kind: "owner", subjectId: `owner:${channel}` },
    audience: "human",
    effectiveSpace: { kind: "root" },
});
export const modelInContext = (
    ctxId: string,
    entryInstanceId: string,
    entryInstanceName: string,
    stateless = false,
): Principal => ({
    actor: { entryInstanceId, entryInstanceName, kind: "mcp-client", subjectId: `mcp:${ctxId}` },
    audience: "model",
    effectiveSpace: {
        ctxId,
        entryInstanceId,
        entryInstanceName,
        kind: "context",
        ...(stateless ? { stateless: true } : {}),
    },
});
export const extPrincipal = (
    parent: Principal,
    extensionId: string,
    delegationCeiling?: DelegationCeiling,
): Principal => ({
    actor: { extensionId, kind: "extension", parentActor: parent.actor },
    audience: "human",
    ...(delegationCeiling === undefined ? {} : { delegationCeiling }),
    effectiveSpace: parent.effectiveSpace,
});

export const objErr =
    (exp: {
        code?: ObjectErrorCode;
        details?: Record<string, unknown>;
        layer?: AuthDecisionLayer;
        message?: string;
        noTargetUuid?: boolean;
    }) =>
    (err: unknown): boolean => {
        if (
            !(err instanceof ObjectError) ||
            (exp.code && err.code !== exp.code) ||
            (exp.layer && err.layer !== exp.layer) ||
            (exp.noTargetUuid && err.details?.targetUuid !== undefined) ||
            (exp.message && err.message !== exp.message)
        )
            return false;
        if (exp.details !== undefined) assert.deepEqual(err.details, exp.details);
        return true;
    };
export const hasCode =
    (code: string) =>
    (err: unknown): boolean =>
        typeof err === "object" && err !== null && (err as { code?: string }).code === code;
export const NOT_FOUND = objErr({ code: "object.notFound" }),
    NOT_FOUND_PATH = objErr({ code: "object.notFound", layer: "path" });
export const DENIED = objErr({ code: "object.permissionDenied" }),
    DENIED_DELEGATION = objErr({ code: "object.permissionDenied", layer: "delegation" });
export const INVALID_TARGET = objErr({ code: "object.invalidTarget" });
export const scrubbedNotFound = (path: string) =>
    objErr({
        code: "object.notFound",
        details: { path },
        layer: "path",
        message: `Resource "${path}" was not found.`,
    });

export const checkExplain = (
    core: TestCore,
    principal: Principal,
    target: string | ObjectHandle,
    method: string,
    exp: { allowed?: boolean; layer?: string },
): void => {
    const dec = core.dispatcher.explain(principal, target, method);
    if (exp.allowed !== undefined) assert.equal(dec.allowed, exp.allowed);
    if (exp.layer !== undefined) assert.equal(dec.layer, exp.layer);
};

export function upsertBox(
    core: TestCore,
    id: string,
    name: string,
    opts: {
        caps?: readonly string[];
        controlMounts?: Record<string, readonly string[]>;
        enabled?: boolean;
        provider?: "local" | "ssh";
        remoteAcl?: readonly string[];
        status?: "active" | "disabled" | "stopped";
    } = {},
): void {
    core.registry.upsertInstance({
        ...(opts.controlMounts ? { controlMounts: opts.controlMounts } : {}),
        enabled: opts.enabled ?? true,
        id,
        name,
        provider: opts.provider ?? (id === UUID_A ? "local" : "ssh"),
        remoteAcl: opts.remoteAcl ?? [],
        ...(opts.status ? { status: opts.status } : {}),
    });
    for (const cap of opts.caps ?? [])
        core.registry.upsertCapability({ capabilityId: cap, definitionId: cap, instanceId: id });
}

export function createSeededCore(
    opts: {
        audit?: ObjectAuthAuditEvent[];
        onAuthAudit?: (e: ObjectAuthAuditEvent) => void;
        seed?: boolean;
    } = {},
): TestCore {
    const onAuthAudit =
        opts.onAuthAudit ??
        (opts.audit
            ? (e: ObjectAuthAuditEvent) => {
                  opts.audit!.push(e);
              }
            : undefined);
    const core = createObjectCore(onAuthAudit ? { onAuthAudit } : {});
    for (const def of BASE_DEFS) core.registry.registerDefinition(def);
    core.registry.upsertControlObject("/instances", "control.instances");
    core.dispatcher.registerHandler("file", (h, method, input) => ({
        input,
        instanceId: h.instanceId ?? null,
        instanceName: h.instanceName ?? null,
        method,
        uuid: h.uuid,
    }));
    core.dispatcher.registerHandler("secret", (h, method) => ({
        instanceId: h.instanceId ?? null,
        method,
    }));
    core.dispatcher.registerHandler("artifact", (h, method) => ({
        disabledMaintenanceFacet: h.disabledMaintenanceFacet === true,
        instanceId: h.instanceId ?? null,
        method,
    }));
    core.dispatcher.registerHandler("browser", (h, method) => ({
        disabledMaintenanceFacet: h.disabledMaintenanceFacet === true,
        method,
    }));
    core.dispatcher.registerHandler("control.instances", (_h, method) => ({
        controlMethod: method,
    }));
    core.dispatcher.registerHandler("context", (h, method) => ({
        ctxId: h.ctxId ?? null,
        method,
        path: h.path,
    }));
    if (opts.seed !== false) {
        const caps = ["file", "secret", "artifact"];
        upsertBox(core, UUID_A, "box-a", { caps, provider: "local", remoteAcl: ["box-b"] });
        upsertBox(core, UUID_B, "box-b", { caps, provider: "ssh", remoteAcl: ["box-c"] });
        upsertBox(core, UUID_C, "box-c", { caps, provider: "ssh", remoteAcl: [] });
        for (const [ctxId, stateless] of [
            ["ctx-1", false],
            ["ctx-2", false],
            ["stateless-a", true],
        ] as const)
            core.registry.upsertContext({
                ctxId,
                entryInstanceId: UUID_A,
                ...(stateless ? { stateless } : {}),
            });
    }
    return core;
}

export function withCore<T>(
    fn: (core: TestCore) => T,
    opts?: Parameters<typeof createSeededCore>[0],
): T {
    const core = createSeededCore(opts);
    try {
        const r = fn(core);
        return r instanceof Promise ? (r.finally(() => core.dispose()) as T) : (core.dispose(), r);
    } catch (error) {
        core.dispose();
        throw error;
    }
}

export const makeRpcContext = (subject?: { id: string; kind: string }): ControlPortContext => ({
    afterReply: () => undefined,
    connectionId: "conn-1",
    host: "@control",
    peer: "cli",
    requestId: "req-1",
    signal: new AbortController().signal,
    sourceHost: "cli-1",
    ...(subject ? { subject } : {}),
});

export function syncTestInstances(
    core: TestCore,
    configured: readonly ControlInstanceConfig[],
    resolveStatus?: (inst: ControlInstanceConfig) => DevObjectStatus,
): void {
    const resolved = configured.map((inst) => ({
        id: resolveConfiguredInstanceObjectId(inst),
        inst,
    }));
    const nextIds = new Set(resolved.map((entry) => entry.id));
    for (const existing of core.registry.listInstances()) {
        if (!nextIds.has(existing.id)) core.registry.removeInstance(existing.id);
    }
    for (const { id, inst } of resolved) {
        const ctrl = resolveInstanceControlPermissions(inst.security);
        core.registry.upsertInstance({
            ...(ctrl.length ? { controlMounts: { instances: [...ctrl] } } : {}),
            enabled: inst.enabled,
            id,
            name: inst.name,
            provider: inst.provider,
            remoteAcl: resolveRemoteInstanceAcl(inst.security.remote),
            ...(resolveStatus ? { status: resolveStatus(inst) } : {}),
        });
    }
}

const testManagedCaps = new WeakMap<TestCore, Map<string, string>>();
export function syncTestInstanceCaps(
    core: TestCore,
    configured: readonly ControlInstanceConfig[],
    caps: readonly {
        readonly capabilityId: string;
        readonly definition: ObjectDefinition;
        readonly extensionId: string;
    }[],
): void {
    const prev = testManagedCaps.get(core) ?? new Map<string, string>();
    const next = new Map<string, string>();
    for (const cap of caps) {
        if (cap.definition.scope !== "instance") continue;
        core.registry.registerDefinition(cap.definition);
        for (const inst of configured) {
            const instanceId = resolveConfiguredInstanceObjectId(inst);
            if (!core.registry.getInstanceById(instanceId)) continue;
            const status = isInstanceExtensionEnabled(inst.extensions, cap.extensionId)
                ? "active"
                : "disabled";
            next.set(`${instanceId}:${cap.capabilityId}`, cap.definition.id);
            core.registry.upsertCapability({
                capabilityId: cap.capabilityId,
                definitionId: cap.definition.id,
                instanceId,
                status,
            });
        }
    }
    for (const key of prev.keys()) {
        if (!next.has(key)) {
            const i = key.indexOf(":");
            core.registry.removeCapability(key.slice(0, i), key.slice(i + 1));
        }
    }
    const activeDefs = new Set(next.values());
    for (const defId of new Set(prev.values()))
        if (!activeDefs.has(defId)) core.registry.unregisterDefinition(defId);
    testManagedCaps.set(core, next);
}

export function createBrokerInstance(config: Record<string, unknown>) {
    const opened: Array<(req: BrokerSessionReq) => void> = [],
        completions: Array<{ exitCode: number; sessionId: string }> = [],
        stderrChunks: string[] = [];
    const instance = {
        commandSessions: {
            complete: async (p: { exitCode: number; sessionId: string }) => {
                completions.push(p);
            },
            onClose: () => () => {},
            onOpen: (fn: (req: BrokerSessionReq) => void) => {
                opened.push(fn);
                return () => {};
            },
            output: async ({ data, stream }: { data: string; stream: string }) => {
                if (stream === "stderr") stderrChunks.push(data);
            },
        },
        config,
    } as unknown as Instance;
    const run = async (req: BrokerSessionReq, idx = 0, waitMs = 25) => {
        const n = completions.length;
        opened[idx]!(req);
        await new Promise<void>((r) => setTimeout(r, waitMs));
        return completions[n];
    };
    return { completions, instance, opened, run, stderrChunks };
}

export const deferred = <T = void>() => {
    let resolve!: (v: T) => void;
    return {
        promise: new Promise<T>((r) => {
            resolve = r;
        }),
        resolve,
    };
};
