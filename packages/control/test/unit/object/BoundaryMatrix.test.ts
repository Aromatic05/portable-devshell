import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { Instance } from "@portable-devshell/core";
import {
    Endpoint,
    Rpc,
    controlErrorCodes,
    createDefaultControlConfig,
    isInstanceExtensionEnabled,
    isLocalHostControlSubject,
    isOwnerControlSubject,
    isRemoteAclSubsetOf,
    normalizeConfigInstanceDraft,
    resolveInstanceControlPermissions,
    type ControlPeerSubject,
    type ToolDefinition,
} from "@portable-devshell/shared";

import { InstanceToolCatalog } from "../../../../core/src/instance/model/Tools.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

import { ControlNativeCodeObjectProvider } from "../../../src/code/registry/ControlNativeProvider.ts";
import { ToolCallCodeObjectProvider } from "../../../src/code/registry/ToolCallProvider.ts";
import { CodeService } from "../../../src/code/Service.ts";
import { TargetResolver } from "../../../src/code/TargetResolver.ts";
import { installCodeTools } from "../../../src/code/tool/Installer.ts";
import type { CodeObjectDescriptor, CodeObjectProvider } from "../../../src/code/Api.ts";
import { ContextRegistry } from "../../../src/context/registry/index.ts";
import { ModelCommandBroker } from "../../../src/extension/api/point/cli/command/Broker.ts";
import { CodeExtensionObjectService } from "../../../src/extension/api/point/code/Service.ts";
import { SandboxCapabilityDispatcher } from "../../../src/extension/sandbox/bridge/CapabilityDispatcher.ts";
import { InstanceRegistry } from "../../../src/instance/Registry.ts";
import type { AuthDecisionLayer, ObjectDefinition, ObjectErrorCode, Principal } from "../../../src/object/Api.ts";
import {
    ObjectError,
    createObjectCore,
    ownerPrincipalFromControlSubject,
    registerBuiltInObjectCoreDefinitions,
    statelessContextIdForInstance,
    syncObjectCoreConfiguredInstances,
    syncObjectCoreContexts,
    syncObjectCoreInstanceCapabilities,
    syncObjectCoreInstances,
} from "../../../src/object/Public.ts";
import { ToolCallRegistryState } from "../../../src/toolcall/Registry.ts";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const UUID_C = "33333333-3333-4333-8333-333333333333";
const UUID_B_RECREATED = "44444444-4444-4444-8444-444444444444";
const OWNER = ownerPrincipalFromControlSubject({ id: "uid:1000", kind: "local-owner" })!;

const FILE_DEF: ObjectDefinition = {
    id: "file",
    kind: "capability",
    methods: [
        { name: "read", requiresWorkspace: true, visibility: "caller" },
        { mutating: true, name: "write", requiresWorkspace: true, visibility: "caller" },
    ],
    scope: "instance",
};

const MATRIX_DEFS: readonly ObjectDefinition[] = [
    FILE_DEF,
    {
        id: "secret",
        kind: "capability",
        methods: [{ name: "get", visibility: "caller" }, { mutating: true, name: "set", visibility: "owner" }],
        scope: "instance",
    },
    {
        id: "browser",
        kind: "capability",
        methods: [
            { mutating: true, name: "open", visibility: "caller" },
            { maintenanceWhenDisabled: true, name: "sessions", visibility: "caller" },
        ],
        scope: "instance",
    },
    {
        id: "control.instances",
        kind: "control",
        methods: [
            ...["create", "disable", "enable", "delete"].map((name) => ({ mutating: true, name, visibility: "caller" as const })),
            { name: "list", visibility: "caller" },
            { mutating: true, name: "purgeAll", visibility: "owner" },
        ],
        scope: "control",
    },
    {
        id: "context",
        kind: "context",
        methods: [{ name: "info", visibility: "caller" }, { mutating: true, name: "mask", visibility: "context" }],
        scope: "context",
    },
];

type Core = ReturnType<typeof createObjectCore>;
type SessionReq = { argv: readonly string[]; ctxId: string; parentCallId: string; sessionId: string; workspace: string };

const objErr = (code: ObjectErrorCode, layer?: AuthDecisionLayer) => (err: unknown) =>
    err instanceof ObjectError && err.code === code && (layer === undefined || err.layer === layer);
const hasCode = (code: string) => (err: unknown) =>
    typeof err === "object" && err !== null && (err as { code?: string }).code === code;
const NOT_FOUND = objErr("object.notFound");
const DENIED = objErr("object.permissionDenied");

function setupCore() {
    const core = createObjectCore();
    for (const def of MATRIX_DEFS) core.registry.registerDefinition(def);
    core.registry.upsertControlObject("instances", "control.instances");
    core.dispatcher.registerHandler("file", (h, m) => ({ instance: h.instanceName ?? null, op: `file.${m}`, uuid: h.instanceId ?? null }));
    core.dispatcher.registerHandler("secret", (_h, m) => ({ op: `secret.${m}` }));
    core.dispatcher.registerHandler("browser", (h, m) => ({ disabledMaintenanceFacet: h.disabledMaintenanceFacet === true, op: `browser.${m}` }));
    core.dispatcher.registerHandler("control.instances", (_h, m) => ({ controlMethod: m }));
    core.dispatcher.registerHandler("context", (_h, m) => ({ contextMethod: m }));
    return core;
}

function addInstance(
    core: Core,
    id: string,
    name: string,
    opts: { caps?: readonly string[]; controlMounts?: Record<string, readonly string[]>; provider?: "local" | "ssh"; remoteAcl?: readonly string[] } = {},
) {
    core.registry.upsertInstance({
        ...(opts.controlMounts === undefined ? {} : { controlMounts: opts.controlMounts }),
        enabled: true,
        id,
        name,
        provider: opts.provider ?? (id === UUID_A ? "local" : "ssh"),
        remoteAcl: opts.remoteAcl ?? [],
    });
    for (const cap of opts.caps ?? []) {
        core.registry.upsertCapability({ capabilityId: cap, definitionId: cap, instanceId: id, status: "active" });
    }
}

function contextPrincipal(
    ctxId: string,
    entryInstanceId: string,
    entryInstanceName: string,
    opts?: { audience?: "human" | "model"; stateless?: boolean },
): Principal {
    return {
        actor: { entryInstanceId, entryInstanceName, kind: "mcp-client", subjectId: `mcp:${ctxId}` },
        audience: opts?.audience ?? "model",
        effectiveSpace: { ctxId, entryInstanceId, entryInstanceName, kind: "context", ...(opts?.stateless ? { stateless: true } : {}) },
    };
}

async function createTempCtxRegistry(
    t: TestContext,
    prefix: string,
    opts: { now?: () => number; remoteAcl?: (instance: string) => readonly string[]; ttlMs?: number } = {},
) {
    const dir = await createTestTempDirectory(prefix);
    const filePath = join(dir, "contexts.json");
    const registry = new ContextRegistry({
        filePath,
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.remoteAcl ? { remoteAcl: opts.remoteAcl } : {}),
        ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
    });
    t.after(async () => {
        registry.close();
        await rm(dir, { force: true, recursive: true });
    });
    await registry.initialize();
    return { dir, filePath, registry };
}

function createBrokerInstance(config: Record<string, unknown>) {
    const opened: Array<(req: SessionReq) => void> = [];
    const completions: Array<{ exitCode: number; sessionId: string }> = [];
    const stderrChunks: string[] = [];
    const instance = {
        commandSessions: {
            complete: async (payload: { exitCode: number; sessionId: string }) => { completions.push(payload); },
            onClose: () => () => {},
            onOpen: (fn: (req: SessionReq) => void) => { opened.push(fn); return () => {}; },
            output: async ({ data, stream }: { data: string; stream: string }) => { if (stream === "stderr") stderrChunks.push(data); },
        },
        config,
    } as unknown as Instance;
    const run = async (req: SessionReq, handlerIndex = 0, waitMs = 25) => {
        const idx = completions.length;
        opened[handlerIndex]!(req);
        await new Promise<void>((r) => setTimeout(r, waitMs));
        return completions[idx];
    };
    return { completions, instance, opened, run, stderrChunks };
}

function bindRunningToolCall(t: TestContext, host: string, call: Record<string, unknown>) {
    const endpoint = new Endpoint({ host });
    const rpc = new Rpc(endpoint.bind("tool"), { listCalls: async () => [call] });
    t.after(() => { rpc.close(); endpoint.close(); });
    return endpoint;
}

const makeToolDef = (name: string, group: string, description: string): ToolDefinition => ({
    description, group, inputSchema: { type: "object" }, name, outputSchema: { type: "object" }, requiredCapabilities: [],
});

async function setupHandleRevalHarness(t: TestContext, autoRemote: boolean) {
    let entryAcl: readonly string[] = ["box-b"];
    const { registry: ctxRegistry } = await createTempCtxRegistry(t, autoRemote ? "ocap-handle-reval" : "ocap-manual-handle", {
        remoteAcl: (i) => (i === "box-a" ? entryAcl : []),
    });
    const endpoint = new Endpoint({ host: autoRemote ? "reval-control" : "manual-control" });
    t.after(() => endpoint.close());

    const ctxRecord = await ctxRegistry.create({
        autoRemote,
        environments: [{ instance: "box-a", temporaryDirectory: "/tmp/a", workspace: "/ws-a" }],
        principal: autoRemote ? "agent-reval" : "agent-manual",
    });
    await ctxRegistry.attachEnvironment(ctxRecord.ctxId, { instance: "box-b", temporaryDirectory: "/tmp/b", workspace: "/ws-b" });
    const refB = await ctxRegistry.referenceInstance(ctxRecord.ctxId, "box-b");
    assert.ok(refB?.handle);

    const boxA = { config: { get remoteAcl() { return entryAcl; }, mcpEnabled: true, name: "box-a" } } as unknown as Instance;
    const boxB = { config: { mcpEnabled: true, name: "box-b", remoteAcl: [] }, retire: async () => {} } as unknown as Instance;
    const instances = new InstanceRegistry([boxA, boxB]);
    const cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({ enabled: true, id: UUID_A, name: "box-a", provider: "local", security: { remote: ["box-b"] } }),
        normalizeConfigInstanceDraft({ enabled: true, id: UUID_B, name: "box-b", provider: "local" }),
    );
    const contextsApi = {
        environment: autoRemote
            ? { attachRemoteEnvironment: async () => ({ instance: "box-b", workspace: "/ws-b" }) }
            : {},
        registry: ctxRegistry,
    } as never;

    let pingCount = 0;
    const desc: CodeObjectDescriptor = {
        callable: true,
        extensionId: "session",
        handleMethods: [{ audiences: ["native", "model"], inputSchema: { type: "object" }, name: "ping", summary: "Ping open handle." }],
        id: "session",
        methods: [{
            audiences: ["native", "model"],
            inputSchema: {
                properties: { mode: { enum: ["detach", "disableTarget", "mask", "tightenAcl"], type: "string" } },
                required: ["mode"],
                type: "object",
            },
            name: "mutate",
            summary: "Trigger lifecycle transition.",
        }],
        scopeLevel: "instance",
        summary: "Test session handle",
    };
    const provider: CodeObjectProvider = {
        closeHandle: async () => {},
        describe: () => [desc],
        describeGlobal: () => [desc],
        invoke: async (_ns, method, input) => {
            if (method !== "mutate") return { ok: false };
            const mode = (input as { mode?: string }).mode;
            if (mode === "detach") await ctxRegistry.detachEnvironment(ctxRecord.ctxId, "box-b");
            else if (mode === "disableTarget") {
                await instances.remove("box-b");
                cfg.instances[1] = normalizeConfigInstanceDraft({ enabled: false, id: UUID_B, name: "box-b", provider: "local" });
            } else if (mode === "mask") {
                const ref = await ctxRegistry.referenceInstance(ctxRecord.ctxId, "box-b");
                assert.ok(ref?.handle);
                await ctxRegistry.maskRemoteInstance(ctxRecord.ctxId, ref.handle);
            } else if (mode === "tightenAcl") {
                entryAcl = [];
            } else return { ok: false };
            return { ok: true };
        },
        invokeHandle: async () => ({ pingCount: ++pingCount }),
        openHandle: async () => "h-remote-1",
        owns: (id) => id === "session",
    };
    const nativeProvider = new ControlNativeCodeObjectProvider({ config: () => cfg, contexts: contextsApi, endpoint, instances });
    const code = new CodeService({ config: () => cfg, contexts: contextsApi, endpoint, instances, providers: [provider, nativeProvider] });
    const principal = {
        allowedExtensions: ["instance", "session"],
        audience: "model" as const,
        autoRemote,
        ctxId: ctxRecord.ctxId,
        instance: "box-a",
        localOwner: false,
        requestId: autoRemote ? "req-reval" : "req-manual-handle",
        workspace: "/ws-a",
    };
    return {
        boxB,
        cfg,
        code,
        ctxRecord,
        ctxRegistry,
        getPingCount: () => pingCount,
        instances,
        principal,
        refBHandle: refB.handle,
        setEntryAcl: (next: readonly string[]) => { entryAcl = next; },
    };
}

test("entry ACL tightening invalidates existing bindings & handles while explicit mask survives TTL archive and restart", async (t) => {
    let now = 1_000;
    let entryARemoteAcl: readonly string[] = ["box-b"];
    const remoteAcl = (instance: string) => (instance === "box-a" ? entryARemoteAcl : []);
    const { filePath, registry: registry1 } = await createTempCtxRegistry(t, "ocap-matrix-acl-mask", { now: () => now, remoteAcl, ttlMs: 100 });

    const core = setupCore();
    addInstance(core, UUID_A, "box-a", { caps: ["file"], provider: "local", remoteAcl: ["box-b"] });
    addInstance(core, UUID_B, "box-b", { caps: ["file"], provider: "ssh" });

    const ctx1 = await registry1.create({
        environments: [{ instance: "box-a", temporaryDirectory: "/tmp/a1", workspace: "/ws-a" }],
        principal: "agent-1",
    });
    await registry1.attachEnvironment(ctx1.ctxId, { instance: "box-b", temporaryDirectory: "/tmp/b1", workspace: "/ws-b" });
    core.registry.upsertContext({ ctxId: ctx1.ctxId, entryInstanceId: UUID_A });
    core.projection.setRef(ctx1.ctxId, { alias: "peer-b", kind: "bind-bundle", permission: {}, targetInstanceId: UUID_B, workspace: "/ws-b" });
    const p1 = contextPrincipal(ctx1.ctxId, UUID_A, "box-a");
    const oldHandle = core.dispatcher.resolve(p1, "/instances/peer-b/file");
    assert.deepEqual(await core.dispatcher.invoke(p1, oldHandle, "read", {}), { instance: "box-b", op: "file.read", uuid: UUID_B });

    entryARemoteAcl = [];
    addInstance(core, UUID_A, "box-a", { provider: "local", remoteAcl: [] });
    await assert.rejects(() => core.dispatcher.invoke(p1, oldHandle, "read", {}), NOT_FOUND);
    await assert.rejects(() => registry1.validateForInstance(ctx1.ctxId, "box-b"), /not accessible from box-a/u);

    entryARemoteAcl = ["box-b"];
    const ctx2 = await registry1.create({
        environments: [{ instance: "box-a", temporaryDirectory: "/tmp/a2", workspace: "/ws-a" }],
        principal: "agent-2",
    });
    const remoteHandle = await registry1.referenceInstance(ctx2.ctxId, "box-b");
    assert.ok(remoteHandle?.handle);
    await registry1.maskRemoteInstance(ctx2.ctxId, remoteHandle.handle);
    core.registry.upsertContext({ ctxId: ctx2.ctxId, entryInstanceId: UUID_A });
    core.projection.maskInstance(ctx2.ctxId, UUID_B);

    now += 500;
    await registry1.listCleanupPending();
    await registry1.settleCleanup(ctx2.ctxId);
    registry1.close();

    const registry2 = new ContextRegistry({ filePath, now: () => now, remoteAcl, ttlMs: 100 });
    t.after(() => registry2.close());
    await registry2.initialize();

    await registry2.validateAndTouch(ctx2.ctxId, { principal: "agent-2" });
    assert.throws(() => registry2.visibleInstance(ctx2.ctxId, { name: "box-b" }), { code: "mcp.contextInstanceMasked" });
    await assert.rejects(
        () => registry2.attachEnvironment(ctx2.ctxId, { instance: "box-b", temporaryDirectory: "/tmp/b2", workspace: "/ws-b" }),
        /masked/u,
    );
    await assert.rejects(() => core.dispatcher.invoke(contextPrincipal(ctx2.ctxId, UUID_A, "box-a"), "/instances/box-b/file", "read", {}), NOT_FOUND);
});

test("owner channels have uniform Root authority while extensions stay bounded by delegationCeiling", async () => {
    const core = setupCore();
    addInstance(core, UUID_A, "box-a", { caps: ["file", "secret"], provider: "local" });
    const subjects: ControlPeerSubject[] = [
        { id: "uid:1000", kind: "local-owner" },
        { id: "web:sess-1", kind: "web-session" },
        { id: "tok:1", kind: "bearer" },
        { id: "oauth:1", kind: "oauth2" },
        { id: "pair:1", kind: "pair-code" },
    ];
    for (const subject of subjects) {
        assert.equal(isOwnerControlSubject(subject), true);
        assert.equal(isLocalHostControlSubject(subject), subject.kind === "local-owner");
        const owner = ownerPrincipalFromControlSubject(subject);
        assert.ok(owner);
        assert.deepEqual(await core.dispatcher.invoke(owner, "/control/instances", "create", {}), { controlMethod: "create" });

        for (const extId of ["builtin-helper", "third-party-helper"] as const) {
            const ext: Principal = {
                actor: { extensionId: extId, kind: "extension", parentActor: owner.actor },
                audience: "human",
                delegationCeiling: { allowedCapabilities: { file: ["read"] } },
                effectiveSpace: owner.effectiveSpace,
            };
            assert.deepEqual(await core.dispatcher.invoke(ext, "/instances/box-a/file", "read", {}), {
                instance: "box-a", op: "file.read", uuid: UUID_A,
            });
            for (const [path, method] of [["/instances/box-a/secret", "get"], ["/control/instances", "create"]] as const) {
                await assert.rejects(() => core.dispatcher.invoke(ext, path, method, {}), DENIED);
            }
        }
    }
});

test("mounted /control/instances enforces config defaults, monotonic bind-control narrowing, and create ACL subset", async () => {
    for (const [security, expected] of [
        [{ remote: ["*"] }, ["create"]],
        [{ remote: ["box-b"] }, []],
        [{ control: { instances: ["disable", "enable"] }, remote: ["box-b"] }, ["disable", "enable"]],
    ] as const) {
        assert.deepEqual(resolveInstanceControlPermissions(security as never), [...expected]);
    }
    for (const [child, parent, expected] of [
        [["box-b"], ["box-b"], true],
        [["*"], ["box-b"], false],
        [["box-b", "box-c"], ["box-b"], false],
    ] as const) {
        assert.equal(isRemoteAclSubsetOf(child, parent), expected);
    }

    const core = setupCore();
    addInstance(core, UUID_A, "box-a", { controlMounts: { instances: ["create", "disable"] }, provider: "local", remoteAcl: ["box-b"] });
    core.registry.upsertContext({ ctxId: "ctx-ctrl", entryInstanceId: UUID_A });
    const principal = contextPrincipal("ctx-ctrl", UUID_A, "box-a");

    const ctrlHandle = core.dispatcher.resolve(principal, "/control/instances");
    for (const m of ["create", "disable"]) assert.deepEqual(await core.dispatcher.invoke(principal, ctrlHandle, m, {}), { controlMethod: m });
    for (const m of ["delete", "purgeAll"]) await assert.rejects(() => core.dispatcher.invoke(principal, ctrlHandle, m, {}), NOT_FOUND);

    core.projection.setRef("ctx-ctrl", { kind: "bind-control", objectId: "instances", permission: { allowedMethods: ["create", "delete"] } });
    const narrowedHandle = core.dispatcher.resolve(principal, "/control/instances");
    assert.deepEqual(await core.dispatcher.invoke(principal, narrowedHandle, "create", {}), { controlMethod: "create" });
    for (const m of ["disable", "delete"]) await assert.rejects(() => core.dispatcher.invoke(principal, narrowedHandle, m, {}), NOT_FOUND);

    assert.equal(core.projection.removeControlBinding("ctx-ctrl", "instances"), true);
    await assert.rejects(() => core.dispatcher.invoke(principal, narrowedHandle, "create", {}), NOT_FOUND);

    addInstance(core, UUID_A, "box-a", { controlMounts: { instances: [] }, provider: "local", remoteAcl: ["box-b"] });
    await assert.rejects(() => core.dispatcher.invoke(principal, ctrlHandle, "create", {}), NOT_FOUND);
});

test("per-entry stateless-ctx is frozen and isolated across entry instances", async () => {
    const core = setupCore();
    addInstance(core, UUID_A, "box-a", { caps: ["file"], provider: "local" });
    addInstance(core, UUID_B, "box-b", { caps: ["file"], provider: "ssh" });

    const [sA, sB] = [core.registry.ensureStatelessContext(UUID_A), core.registry.ensureStatelessContext(UUID_B)];
    assert.notEqual(sA.ctxId, sB.ctxId);
    assert.equal(sA.stateless, true);

    const pA = contextPrincipal(sA.ctxId, UUID_A, "box-a", { stateless: true });
    const pB = contextPrincipal(sB.ctxId, UUID_B, "box-b", { stateless: true });
    assert.equal(core.dispatcher.resolve(pA, "/instances/box-a").workspace, undefined);
    await assert.rejects(() => core.dispatcher.invoke(pA, "/context", "mask", {}), NOT_FOUND);
    assert.throws(() => core.projection.maskInstance(sA.ctxId, UUID_B));
    await assert.rejects(() => core.dispatcher.invoke(pA, "/instances/box-b/file", "read", {}), NOT_FOUND);
    assert.deepEqual(await core.dispatcher.invoke(pB, "/instances/box-b/file", "read", {}), {
        instance: "box-b", op: "file.read", uuid: UUID_B,
    });

    core.registry.removeInstance(UUID_A);
    assert.equal(core.registry.getContext(sA.ctxId), undefined);
    assert.ok(core.registry.getContext(sB.ctxId));
});

test("instance rename preserves UUID identity while delete and same-name recreate invalidates old handles", async () => {
    const core = setupCore();
    addInstance(core, UUID_B, "box-b", { caps: ["file"], provider: "ssh" });
    const handleBeforeRename = core.dispatcher.resolve(OWNER, "/instances/box-b/file");

    core.registry.renameInstance(UUID_B, "box-b-v2");
    assert.deepEqual(await core.dispatcher.invoke(OWNER, handleBeforeRename, "read", {}), {
        instance: "box-b-v2", op: "file.read", uuid: UUID_B,
    });

    core.registry.removeInstance(UUID_B);
    addInstance(core, UUID_B_RECREATED, "box-b-v2", { caps: ["file"], provider: "ssh" });
    await assert.rejects(() => core.dispatcher.invoke(OWNER, handleBeforeRename, "read", {}), NOT_FOUND);
    const freshHandle = core.dispatcher.resolve(OWNER, "/instances/box-b-v2/file");
    assert.deepEqual(await core.dispatcher.invoke(OWNER, freshHandle, "read", {}), {
        instance: "box-b-v2", op: "file.read", uuid: UUID_B_RECREATED,
    });
});

test("disabling browser on an instance keeps Lark CFG byte-identical, hides Model discovery, and retains Owner maintenance facet", async () => {
    const core = setupCore();
    addInstance(core, UUID_B, "box-b", { caps: ["browser"], provider: "ssh" });
    core.registry.upsertContext({ ctxId: "ctx-b", entryInstanceId: UUID_B });
    const model = contextPrincipal("ctx-b", UUID_B, "box-b", { audience: "model" });
    const oldModelHandle = core.dispatcher.resolve(model, "/instances/box-b/browser");

    const browserDescriptor: CodeObjectDescriptor = {
        extensionId: "browser",
        id: "browser",
        methods: [{ audiences: ["native", "model"], inputSchema: { type: "object" }, name: "open", summary: "Open URL." }],
        scopeLevel: "instance",
        summary: "Browser",
    };
    const provider: CodeObjectProvider = {
        describe: (p) =>
            core.dispatcher
                .visibleObjects(p.audience === "model" ? model : OWNER)
                .some((e) => e.definition.id === "browser" && e.methods.some((m) => m.descriptor.name === "open"))
                ? [browserDescriptor]
                : [],
        describeGlobal: () => [browserDescriptor],
        invoke: async () => ({ ok: true }),
        owns: (id) => id === "browser",
    };
    const code = new CodeService({ providers: [provider] });
    const cfgBefore = code.larkGrammar();
    const modelPrincipal = (requestId: string) => ({
        allowedExtensions: ["browser"], audience: "model" as const, instance: "box-b", localOwner: false, requestId,
    });
    assert.deepEqual(code.describe({ instance: "box-b" }, modelPrincipal("r-disc-before")).namespaces, ["browser"]);

    core.registry.upsertCapability({ capabilityId: "browser", definitionId: "browser", instanceId: UUID_B, status: "disabled" });
    assert.equal(code.larkGrammar(), cfgBefore);
    assert.match(cfgBefore, /"browser" WS\? "\." WS\? \("help" \| "open"\) WS\? "\("/u);
    assert.doesNotMatch(cfgBefore, /"opne"/u);
    assert.deepEqual(code.describe({ instance: "box-b" }, modelPrincipal("r-disc")).namespaces, []);
    await assert.rejects(() => core.dispatcher.invoke(model, oldModelHandle, "open", {}), NOT_FOUND);
    assert.deepEqual(await core.dispatcher.invoke(OWNER, "/instances/box-b/browser", "sessions", {}), {
        disabledMaintenanceFacet: true, op: "browser.sessions",
    });
    await assert.rejects(() => core.dispatcher.invoke(OWNER, "/instances/box-b/browser", "open", {}), objErr("object.permissionDenied", "status"));
});

test("shared ObjectCore drives CodeService, ModelCommandBroker, and stable Lark CFG on config/bind-control mutations", async (t) => {
    const { registry: ctxRegistry } = await createTempCtxRegistry(t, "ocap-shared-runtime", {
        remoteAcl: (i) => (i === "entry-box" ? ["peer-a"] : []),
    });
    const endpoint = bindRunningToolCall(t, "shared-control", {
        callId: "call-shared", context: { ctxId: "", instance: "entry-box", workspace: "/ws-entry" }, status: "running", tool: "bash",
    });
    const objectCore = createObjectCore();
    registerBuiltInObjectCoreDefinitions(objectCore);

    const cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({ id: UUID_A, name: "entry-box", provider: "local", security: { control: { instances: ["create", "disable"] }, remote: ["peer-a"] } }),
        normalizeConfigInstanceDraft({ id: UUID_B, name: "peer-a", provider: "local" }),
    );
    const ctxRecord = await ctxRegistry.create({
        autoRemote: true,
        environments: [{ instance: "entry-box", temporaryDirectory: "/tmp/entry", workspace: "/ws-entry" }],
        principal: "agent-shared",
    });
    const syncAll = () => {
        syncObjectCoreConfiguredInstances(objectCore, cfg.instances, (i) => resolveInstanceControlPermissions(i.security));
        syncObjectCoreContexts(objectCore, [{
            ctxId: ctxRecord.ctxId, entryInstance: "entry-box", maskedInstances: ctxRegistry.getMaskedInstances(ctxRecord.ctxId), status: "active",
        }]);
    };
    syncAll();

    const actions: string[] = [];
    const entry = createBrokerInstance({
        controlInstances: ["create", "disable"], id: UUID_A, mcpEnabled: true, modelExtensions: ["instance"], name: "entry-box", remoteAcl: ["peer-a"],
    });
    const instances = new InstanceRegistry([entry.instance]);
    const contextsApi = { environment: { attachRemoteEnvironment: async () => ({ instance: "peer-a", workspace: "/ws-peer" }) }, registry: ctxRegistry } as never;

    const nativeProvider = new ControlNativeCodeObjectProvider({
        config: () => cfg,
        contexts: contextsApi,
        endpoint,
        instanceCreate: {
            createInstance: async (draft: unknown) => { actions.push(`code.create:${(draft as { name?: string }).name ?? ""}`); return { ok: true }; },
            getSchema: () => ({}),
            validateDraft: () => ({}),
        } as never,
        instanceEditor: {
            deleteInstance: async () => ({}),
            disableInstance: async (req: { instanceName: string }) => { actions.push(`code.disable:${req.instanceName}`); return {}; },
            enableInstance: async () => ({}),
            updateInstanceConfig: async () => ({}),
        } as never,
        instances,
        objectCore,
    });
    const code = new CodeService({ config: () => cfg, contexts: contextsApi, endpoint, instances, providers: [nativeProvider] });
    const brokerEndpoint = bindRunningToolCall(t, "entry-box", {
        callId: "call-broker", ctxId: ctxRecord.ctxId, source: "mcp", status: "running", toolName: "bash_run", workspace: "/ws-entry",
    });
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command(_id: string, argv: readonly string[]) { actions.push(`broker:${argv.join(" ")}`); return 0; },
            list: () => [{ extensionId: "instance", id: "instance" }],
        } as never,
        configuredInstances: () => cfg.instances,
        contexts: contextsApi,
        endpoint: brokerEndpoint,
        instances,
        objectCore,
    });
    t.after(() => broker.close());

    const principal = {
        audience: "model" as const, autoRemote: true, ctxId: ctxRecord.ctxId, instance: "entry-box", localOwner: false, requestId: "req-shared", workspace: "/ws-entry",
    };
    const cfgBefore = code.larkGrammar();
    const dtsBefore = code.describe({ target: "instance" }, principal).dts;
    assert.match(dtsBefore, /\bcreate\b/u);
    assert.match(dtsBefore, /\bdisable\b/u);
    assert.doesNotMatch(dtsBefore, /\bdelete\(/u);

    await code.eval({ source: 'await devshell.instance.disable({ name: "peer-a" })' }, { principal });
    assert.equal(
        (await entry.run({ argv: ["instance", "disable", "peer-a"], ctxId: ctxRecord.ctxId, parentCallId: "call-broker", sessionId: "sess-1", workspace: "/ws-entry" }))?.exitCode,
        0,
        entry.stderrChunks.join(""),
    );

    objectCore.projection.setRef(ctxRecord.ctxId, { kind: "bind-control", objectId: "instances", permission: { allowedMethods: ["create"] } });
    const dtsNarrowed = code.describe({ target: "instance" }, principal).dts;
    assert.match(dtsNarrowed, /\bcreate\b/u);
    assert.doesNotMatch(dtsNarrowed, /\bdisable\(/u);
    await assert.rejects(
        () => nativeProvider.invoke("instance", "disable", { name: "peer-a" }, { ...principal, parentCallId: "narrowed-disable", signal: new AbortController().signal }),
        hasCode(controlErrorCodes.ownerAccessDenied),
    );
    assert.equal(
        (await entry.run({ argv: ["instance", "disable", "peer-a"], ctxId: ctxRecord.ctxId, parentCallId: "call-broker", sessionId: "sess-2", workspace: "/ws-entry" }))?.exitCode,
        1,
    );

    cfg.instances[0] = normalizeConfigInstanceDraft({ id: UUID_A, name: "entry-box", provider: "local", security: { remote: ["peer-a"] } });
    syncAll();
    const dtsUnmounted = code.describe({ target: "instance" }, principal).dts;
    assert.doesNotMatch(dtsUnmounted, /\bcreate\(/u);
    assert.doesNotMatch(dtsUnmounted, /\bdisable\(/u);
    assert.equal(code.larkGrammar(), cfgBefore);
    await assert.rejects(
        () => nativeProvider.invoke(
            "instance",
            "create",
            { name: "child-box", provider: "local", security: { control: { instances: [] }, remote: ["peer-a"] } },
            { ...principal, parentCallId: "unmounted-create", signal: new AbortController().signal },
        ),
        hasCode(controlErrorCodes.ownerAccessDenied),
    );
    assert.equal(
        (await entry.run({ argv: ["instance", "create", "--name", "child-box"], ctxId: ctxRecord.ctxId, parentCallId: "call-broker", sessionId: "sess-3", workspace: "/ws-entry" }))?.exitCode,
        1,
    );
    assert.deepEqual(actions, ["code.disable:peer-a", "broker:disable peer-a"]);
});

test("shared HandleSession + TargetResolver + ContextRegistry revokes an already-opened remote handle after mid-session mask or ACL tightening", async (t) => {
    const h = await setupHandleRevalHarness(t, true);
    for (const tc of [
        { expectedPings: 1, mode: "tightenAcl", pattern: /not accessible from box-a/u },
        { before: () => h.setEntryAcl(["box-b"]), expectedPings: 2, mode: "mask", pattern: /masked/iu },
    ]) {
        tc.before?.();
        await assert.rejects(
            h.code.eval(
                { source: `const h = await devshell.instance("box-b").session("default"); const first = await h.ping(); await devshell.session.mutate({ mode: "${tc.mode}" }); await h.ping(); return first;` },
                { principal: h.principal },
            ),
            tc.pattern,
        );
        assert.equal(h.getPingCount(), tc.expectedPings);
    }
});

test("shared ToolCallRegistryState + installCodeTools materializes stateless-ctx in ObjectCore and keeps Lark CFG stable on Worker detach", async () => {
    const objectCore = createObjectCore();
    registerBuiltInObjectCoreDefinitions(objectCore);
    objectCore.registry.upsertInstance({ enabled: true, id: UUID_A, name: "solo-entry", provider: "local", remoteAcl: [] });

    const toolRegistry = new ToolCallRegistryState();
    const endpoint = new Endpoint({ host: "solo-entry" });
    const workerTools = [makeToolDef("file_read", "file", "Read file.")];
    const toolChangeListeners = new Set<() => void>();
    const instanceChangeListeners = new Set<() => void>();
    let registeredExecute: ((callId: string, rawInput: unknown, value: { context: { contextMode?: string; ctxId?: string; instance: string } }, signal?: AbortSignal) => Promise<unknown>) | undefined;
    const workerInstance = {
        config: { id: UUID_A, mcpEnabled: true, name: "solo-entry", remoteAcl: [] },
        toolCallHooks: {
            registerContributor: () => () => {},
            registerExecute: (toolName: string, handler: NonNullable<typeof registeredExecute>) => {
                if (toolName === "code_eval") registeredExecute = handler;
                return () => {};
            },
            registerReview: () => () => {},
        },
        toolDefinitions: {
            list: () => workerTools,
            onChange: (l: () => void) => { toolChangeListeners.add(l); return () => toolChangeListeners.delete(l); },
            register: () => ({ dispose() {}, replace() {} }),
        },
    } as unknown as Instance;
    let activeInstances: Instance[] = [workerInstance];
    const instanceRegistry = {
        get: (name: string) => activeInstances.find((e) => e.config.name === name),
        list: () => activeInstances,
        onAdding: () => () => {},
    } as unknown as InstanceRegistry;
    const changes = { onChange: (l: () => void) => { instanceChangeListeners.add(l); return () => instanceChangeListeners.delete(l); } };
    const unbindTools = toolRegistry.bind({ changes, instances: instanceRegistry });
    const code = new CodeService({ endpoint, instances: instanceRegistry, providers: [new ToolCallCodeObjectProvider({ endpoint, toolRegistry })] });
    const uninstall = installCodeTools(code, instanceRegistry, changes, toolRegistry, undefined, undefined, objectCore);

    try {
        const cfgBefore = code.larkGrammar();
        assert.match(cfgBefore, /"file"/u);

        const statelessId = statelessContextIdForInstance(UUID_A);
        assert.equal(objectCore.registry.getContext(statelessId), undefined);
        assert.ok(registeredExecute, "installCodeTools should register code_eval execute hook");
        const result = await registeredExecute("call-stateless", { source: "return 40 + 2;", workspace: "/ws-solo" }, {
            context: { contextMode: "stateless", ctxId: "", instance: "solo-entry" },
        });
        assert.ok(result);
        assert.equal(objectCore.registry.getContext(statelessId)?.stateless, true);

        activeInstances = [];
        for (const l of instanceChangeListeners) l();
        assert.equal(code.larkGrammar(), cfgBefore);
        assert.deepEqual(
            code.describe({ instance: "solo-entry" }, { audience: "model", instance: "solo-entry", localOwner: false, requestId: "req-detached" }).namespaces,
            [],
        );

        objectCore.registry.removeInstance(UUID_A);
        assert.equal(objectCore.registry.getContext(statelessId), undefined);
    } finally {
        uninstall();
        unbindTools();
        endpoint.close();
    }
});

test("delegated create rejects array-wildcard, whitespace-padded, and malformed security.control.instances across Code Mode, CLI Broker, and Sandbox", async (t) => {
    const endpoint = bindRunningToolCall(t, "entry-wildcard-guard", {
        callId: "call-guard", ctxId: "ctx-guard", source: "mcp", status: "running", toolName: "bash_run", workspace: "/ws-entry",
    });
    const cfg = createDefaultControlConfig();
    cfg.instances.push(normalizeConfigInstanceDraft({ id: UUID_A, name: "entry-wildcard-guard", provider: "local", security: { remote: ["*"] } }));
    const created: string[] = [];
    const provider = new ControlNativeCodeObjectProvider({
        config: () => cfg,
        endpoint,
        instanceCreate: {
            createInstance: async (draft: unknown) => { created.push(`code:${(draft as { name?: string }).name ?? ""}`); return { ok: true }; },
            getSchema: () => ({}),
            validateDraft: () => ({}),
        } as never,
        instances: new InstanceRegistry([]),
    });
    const entry = createBrokerInstance({
        controlInstances: ["create"], id: UUID_A, mcpEnabled: true, modelExtensions: ["instance"], name: "entry-wildcard-guard", remoteAcl: ["*"],
    });
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command() { created.push("broker:created"); return { kind: "text", text: "ok" }; },
            list: () => [{ extensionId: "instance", id: "instance" }],
        } as never,
        configuredInstances: () => cfg.instances,
        contexts: {
            environment: {} as never,
            registry: {
                getEntryInstance: () => "entry-wildcard-guard",
                validateForInstance: async () => ({ environments: [{ instance: "entry-wildcard-guard", workspace: "/ws-entry" }] }),
            },
        } as never,
        endpoint,
        instances: new InstanceRegistry([entry.instance]),
    });
    t.after(() => broker.close());

    const makeDispatcher = (controlInstances: readonly string[]) =>
        new SandboxCapabilityDispatcher({
            instanceManage: {
                create: async () => { created.push("sandbox:created"); return { ok: true }; },
                createSchema: async () => ({}),
                delete: async () => {},
                disable: async () => {},
                enable: async () => {},
                start: async () => ({}),
                stop: async () => ({}),
                validateCreate: async () => ({}),
            } as never,
            resolveInstancePolicy: () => ({ controlInstances: [...controlInstances], remoteAcl: ["*"] }),
            resolveInvocationToken: () => ({ aborted: false, scope: { entryInstance: "entry-wildcard-guard", instance: "entry-wildcard-guard", localOwner: false } }),
        } as never);

    const bypassDrafts: Array<Record<string, unknown>> = [
        { name: "esc-array-star", provider: "local", security: { control: { instances: ["*"] } } },
        { name: "esc-mixed-star", provider: "local", security: { control: { instances: ["create", "*"] } } },
        { name: "esc-space-star", provider: "local", security: { control: { instances: " * " } } },
        { name: "esc-space-delete", provider: "local", security: { control: { instances: [" delete "] } } },
        { name: "esc-malformed", provider: "local", security: { control: { instances: 123 } } },
        { name: "esc-remote-space-star", provider: "local", security: { remote: " * " } },
    ];
    const fullAdminPolicy = ["create", "delete", "disable", "enable", "rename", "update"] as const;
    const rejectRe = /security\.control\.instances|must be|cannot exceed|whitespace/iu;

    for (const fullAdmin of [false, true]) {
        const tag = fullAdmin ? "full" : "min";
        cfg.instances[0] = normalizeConfigInstanceDraft({
            id: UUID_A,
            name: "entry-wildcard-guard",
            provider: "local",
            security: { ...(fullAdmin ? { control: { instances: "*" } } : {}), remote: ["*"] },
        });
        (entry.instance.config as { controlInstances: readonly string[] }).controlInstances = fullAdmin ? [...fullAdminPolicy] : ["create"];
        const dispatcher = makeDispatcher(fullAdmin ? fullAdminPolicy : ["create"]);

        for (const [idx, draft] of bypassDrafts.entries()) {
            await assert.rejects(
                () => provider.invoke("instance", "create", draft as never, {
                    audience: "model", autoRemote: true, ctxId: "ctx-guard", entryInstance: "entry-wildcard-guard", instance: "entry-wildcard-guard",
                    localOwner: false, parentCallId: `code-guard-${tag}-${idx}`, requestId: `req-guard-${tag}-${idx}`, signal: new AbortController().signal, workspace: "/ws-entry",
                }),
                rejectRe,
            );
            assert.equal(
                (await entry.run({
                    argv: ["instance", "create", JSON.stringify(draft)], ctxId: "ctx-guard", parentCallId: "call-guard", sessionId: `sess-guard-${tag}-${idx}`, workspace: "/ws-entry",
                }, 0, 20))?.exitCode,
                1,
            );
            await assert.rejects(
                () => dispatcher.dispatch(`cap-guard-${tag}-${idx}`, "instanceManage.create", { draft: draft as never }, new AbortController().signal, "tok-guard"),
                rejectRe,
            );
        }
    }
    assert.deepEqual(created, []);
});

test("manual mode (autoRemote=false) remote handle succeeds on first and repeated calls, then revokes on detach, mask, or ACL tightening", async (t) => {
    const h = await setupHandleRevalHarness(t, false);
    const openExpr = `const h = await devshell.instance({ handle: ${JSON.stringify(h.refBHandle)} }).session("default");`;

    // 1. First and repeated calls succeed cleanly.
    const ok = await h.code.eval(
        { source: `${openExpr} const r1 = await h.ping(); const r2 = await h.ping(); return [r1.pingCount, r2.pingCount];` },
        { principal: h.principal },
    );
    assert.deepEqual(ok.value, [1, 2]);

    // 2-5. Mid-session detach, ACL tightening, runtime disable/stop, and mask revoke the handle.
    const cases: readonly { before?: () => Promise<void> | void; expectedPings: number; mode: string; pattern: RegExp }[] = [
        { expectedPings: 3, mode: "detach", pattern: /No workspace is attached/u },
        {
            before: async () => { await h.ctxRegistry.attachEnvironment(h.ctxRecord.ctxId, { instance: "box-b", temporaryDirectory: "/tmp/b", workspace: "/ws-b" }); },
            expectedPings: 4,
            mode: "tightenAcl",
            pattern: /not accessible from box-a/u,
        },
        { before: () => h.setEntryAcl(["box-b"]), expectedPings: 5, mode: "disableTarget", pattern: /Instance box-b is unavailable/u },
        {
            before: () => {
                h.instances.add(h.boxB);
                h.cfg.instances[1] = normalizeConfigInstanceDraft({ enabled: true, id: UUID_B, name: "box-b", provider: "local" });
            },
            expectedPings: 6,
            mode: "mask",
            pattern: /masked/iu,
        },
    ];
    for (const tc of cases) {
        await tc.before?.();
        await assert.rejects(
            h.code.eval(
                { source: `${openExpr} await h.ping(); await devshell.session.mutate({ mode: "${tc.mode}" }); await h.ping();` },
                { principal: h.principal },
            ),
            tc.pattern,
        );
        assert.equal(h.getPingCount(), tc.expectedPings);
    }
});

test("masking an unattached remote instance fires ContextRegistry changes into ObjectCore synchronously, and discarded stateful ctxId fails closed", async (t) => {
    const { registry: ctxRegistry } = await createTempCtxRegistry(t, "ocap-unattached-mask-sync", {
        remoteAcl: (i) => (i === "box-a" ? ["box-b", "box-c"] : []),
    });
    const endpoint = new Endpoint({ host: "sync-control" });
    t.after(() => endpoint.close());

    const objectCore = createObjectCore();
    registerBuiltInObjectCoreDefinitions(objectCore);
    objectCore.registry.registerDefinition(FILE_DEF);
    syncObjectCoreInstances(objectCore, [
        { controlInstances: ["create"], enabled: true, id: UUID_A, name: "box-a", provider: "local", remoteAcl: ["box-b", "box-c"], status: "active" },
        { enabled: true, id: UUID_B, name: "box-b", provider: "ssh", remoteAcl: [], status: "active" },
        { enabled: true, id: UUID_C, name: "box-c", provider: "ssh", remoteAcl: [], status: "active" },
    ]);
    objectCore.registry.upsertCapability({ capabilityId: "file", definitionId: "file", instanceId: UUID_C });
    objectCore.registry.ensureStatelessContext(UUID_A);

    let syncEvents = 0;
    t.after(ctxRegistry.changes.onChange(() => {
        syncEvents += 1;
        syncObjectCoreContexts(objectCore, ctxRegistry.snapshotObjectCoreContexts());
    }));

    const ctxRecord = await ctxRegistry.create({
        autoRemote: true,
        environments: [{ instance: "box-a", temporaryDirectory: "/tmp/a", workspace: "/ws-a" }],
        principal: "agent-sync",
    });
    const p = contextPrincipal(ctxRecord.ctxId, UUID_A, "box-a");
    assert.equal(objectCore.dispatcher.explain(p, "/instances/box-c/file", "read").allowed, true);

    const refC = await ctxRegistry.referenceInstance(ctxRecord.ctxId, "box-c");
    assert.ok(refC?.handle);
    const eventsBeforeMask = syncEvents;
    await ctxRegistry.maskRemoteInstance(ctxRecord.ctxId, refC.handle);
    assert.ok(syncEvents > eventsBeforeMask, "maskRemoteInstance must emit ContextRegistry change");
    assert.equal(objectCore.dispatcher.explain(p, "/instances/box-c/file", "read").allowed, false);

    await ctxRegistry.discard(ctxRecord.ctxId);
    assert.equal(objectCore.registry.getContext(ctxRecord.ctxId), undefined);

    const cfg = createDefaultControlConfig();
    cfg.instances.push(normalizeConfigInstanceDraft({ id: UUID_A, name: "box-a", provider: "local", security: { control: { instances: ["create"] }, remote: ["box-b", "box-c"] } }));
    const nativeProvider = new ControlNativeCodeObjectProvider({
        config: () => cfg,
        endpoint,
        instanceCreate: { createInstance: async () => ({ ok: true }), getSchema: () => ({}), validateDraft: () => ({}) } as never,
        instances: new InstanceRegistry([]),
        objectCore,
    });
    await assert.rejects(
        () => nativeProvider.invoke(
            "instance",
            "create",
            { name: "should-not-create", provider: "local", security: { control: { instances: [] }, remote: ["box-b"] } },
            {
                audience: "model", autoRemote: true, ctxId: ctxRecord.ctxId, entryInstance: "box-a", instance: "box-a",
                localOwner: false, parentCallId: "discarded-ctx-create", requestId: "req-discarded", signal: new AbortController().signal, workspace: "/ws-a",
            },
        ),
        hasCode(controlErrorCodes.ownerAccessDenied),
    );
});

test("TargetResolver.entryRemoteAcl fails closed on disabled or deleted entry instances", () => {
    const cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({ enabled: false, name: "disabled-entry", provider: "local", security: { remote: ["*"] } }),
        normalizeConfigInstanceDraft({ enabled: true, name: "running-entry", provider: "local", security: { remote: ["peer-a"] } }),
    );
    const running = { config: { mcpEnabled: true, name: "running-entry", remoteAcl: ["peer-a"] } } as unknown as Instance;
    const resolver = new TargetResolver({ config: () => cfg, instances: new InstanceRegistry([running]) });

    assert.deepEqual(resolver.entryRemoteAcl("running-entry"), ["peer-a"]);
    for (const absent of ["disabled-entry", "deleted-entry"]) {
        assert.deepEqual(resolver.entryRemoteAcl(absent), []);
        assert.equal(resolver.isRemoteAllowed(absent, "peer-a"), false);
    }
});

test("ModelCommandBroker preserves immutable entryInstance after entry environment detach and fails closed when entry is absent", async (t) => {
    const { registry: ctxRegistry } = await createTempCtxRegistry(t, "ocap-broker-immutable-entry", {
        remoteAcl: (i) => (i === "box-a" ? ["box-b"] : []),
    });
    const ctxRecord = await ctxRegistry.create({
        autoRemote: true,
        environments: [{ instance: "box-a", temporaryDirectory: "/tmp/a", workspace: "/ws-a" }],
        principal: "agent-detach",
    });
    await ctxRegistry.attachEnvironment(ctxRecord.ctxId, { instance: "box-b", temporaryDirectory: "/tmp/b", workspace: "/ws-b" });
    await ctxRegistry.detachEnvironment(ctxRecord.ctxId, "box-a");
    assert.equal(ctxRegistry.getEntryInstance(ctxRecord.ctxId), "box-a");

    const endpoint = bindRunningToolCall(t, "box-b", {
        callId: "call-detach", ctxId: ctxRecord.ctxId, source: "mcp", status: "running", toolName: "bash_run", workspace: "/ws-b",
    });
    const seenEntries: Array<string | undefined> = [];
    const boxA = createBrokerInstance({ controlInstances: [], mcpEnabled: true, modelExtensions: ["instance"], name: "box-a", remoteAcl: ["box-b"] });
    const boxB = createBrokerInstance({ controlInstances: ["create", "delete"], mcpEnabled: true, modelExtensions: ["instance"], name: "box-b", remoteAcl: ["*"] });
    let activeInstances: Instance[] = [boxA.instance, boxB.instance];

    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command(_id: string, _argv: readonly string[], inv: { entryInstance?: string }) { seenEntries.push(inv.entryInstance); return { kind: "text", text: "ok" }; },
            list: () => [{ extensionId: "instance", id: "instance" }],
        } as never,
        contexts: { environment: {} as never, registry: ctxRegistry } as never,
        endpoint,
        instances: { list: () => activeInstances },
    });
    t.after(() => broker.close());

    const runOnB = (argv: readonly string[], sessionId: string, idx = 0) =>
        boxB.run({ argv, ctxId: ctxRecord.ctxId, parentCallId: "call-detach", sessionId, workspace: "/ws-b" }, idx);

    assert.equal((await runOnB(["instance", "list"], "sess-list"))?.exitCode, 0);
    assert.deepEqual(seenEntries, ["box-a"]);
    assert.equal((await runOnB(["instance", "create", JSON.stringify({ name: "x", provider: "local" })], "sess-create-blocked"))?.exitCode, 1);

    activeInstances = [boxB.instance];
    assert.equal((await runOnB(["instance", "delete", "box-b"], "sess-entry-stopped"))?.exitCode, 1);

    const brokerMissingEntry = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command() { seenEntries.push("SHOULD-NOT-RUN"); return { kind: "text", text: "ok" }; },
            list: () => [{ extensionId: "instance", id: "instance" }],
        } as never,
        contexts: {
            environment: {} as never,
            registry: {
                getEntryInstance: () => undefined,
                validateForInstance: async () => ({ environments: [{ instance: "box-b", workspace: "/ws-b" }] }),
            },
        } as never,
        endpoint,
        instances: { list: () => [boxB.instance] },
    });
    t.after(() => brokerMissingEntry.close());
    assert.equal((await runOnB(["instance", "list"], "sess-missing-authoritative-entry", 1))?.exitCode, 1);
    assert.deepEqual(seenEntries, ["box-a"]);
});

test("syncObjectCoreInstances handles same-name different-UUID swap and live runtime status in one snapshot", () => {
    const core = createObjectCore();
    registerBuiltInObjectCoreDefinitions(core);
    const liveNames = new Set<string>(["box-a"]);
    const statusOf = (inst: { enabled: boolean; name: string }) => (!inst.enabled ? "disabled" : liveNames.has(inst.name) ? "active" : "stopped");

    const snap1 = [
        normalizeConfigInstanceDraft({ enabled: true, id: UUID_A, name: "box-a", provider: "local" }),
        normalizeConfigInstanceDraft({ enabled: true, id: UUID_B, name: "box-b", provider: "ssh", ssh: { command: "ssh box-b" } }),
    ];
    syncObjectCoreConfiguredInstances(core, snap1, (i) => resolveInstanceControlPermissions(i.security), statusOf);
    assert.equal(core.registry.getInstanceById(UUID_A)?.status, "active");
    assert.equal(core.registry.getInstanceById(UUID_B)?.status, "stopped");

    const snap2 = [
        normalizeConfigInstanceDraft({ enabled: true, id: UUID_B_RECREATED, name: "box-a", provider: "local" }),
        normalizeConfigInstanceDraft({ enabled: false, id: UUID_B, name: "box-b", provider: "ssh", ssh: { command: "ssh box-b" } }),
    ];
    syncObjectCoreConfiguredInstances(core, snap2, (i) => resolveInstanceControlPermissions(i.security), statusOf);
    assert.equal(core.registry.getInstanceById(UUID_A), undefined);
    assert.equal(core.registry.getInstanceByName("box-a")?.id, UUID_B_RECREATED);
    assert.equal(core.registry.getInstanceById(UUID_B_RECREATED)?.status, "active");
    assert.equal(core.registry.getInstanceById(UUID_B)?.status, "disabled");
});

test("real InstanceToolCatalog + ToolCallRegistryState drops disposed Control tools while keeping Worker tools across disconnect", () => {
    const toolCatalog = new InstanceToolCatalog();
    const workerReg = toolCatalog.register([makeToolDef("file_read", "file", "Read file.")]);
    const toolRegistry = new ToolCallRegistryState();
    const endpoint = new Endpoint({ host: "real-catalog" });
    const workerInstance = {
        config: { id: UUID_A, mcpEnabled: true, name: "real-catalog", remoteAcl: [] },
        toolCallHooks: { registerContributor: () => () => {}, registerExecute: () => () => {}, registerReview: () => () => {} },
        toolDefinitions: toolCatalog,
    } as unknown as Instance;
    const unbind = toolRegistry.bind({
        changes: { onChange: () => () => {} },
        instances: { get: (n: string) => (n === "real-catalog" ? workerInstance : undefined), list: () => [workerInstance], onAdding: () => () => {} } as unknown as InstanceRegistry,
    });
    const code = new CodeService({ endpoint, providers: [new ToolCallCodeObjectProvider({ endpoint, toolRegistry })] });

    try {
        const dynamicControlReg = toolRegistry.register("real-catalog", [makeToolDef("sample_read", "sample", "Temporary control tool.")]);
        assert.ok(toolRegistry.listAll().some((e) => e.definition.name === "sample_read"));
        assert.match(code.larkGrammar(), /"sample"/u);

        dynamicControlReg.dispose();
        assert.equal(toolRegistry.listAll().some((e) => e.definition.name === "sample_read"), false);
        assert.doesNotMatch(code.larkGrammar(), /"sample"/u);

        const cfgWithWorker = code.larkGrammar();
        assert.match(cfgWithWorker, /"file"/u);
        workerReg.replace([]);
        assert.ok(toolRegistry.listAll().some((e) => e.definition.name === "file_read"));
        assert.equal(code.larkGrammar(), cfgWithWorker);
    } finally {
        unbind();
        endpoint.close();
    }
});

test("per-instance [extensions.<id>] hot-disable keeps Lark CFG byte-stable, hides from Model Code/CLI, invalidates handles, and retains Owner maintenance facet", async (t) => {
    const core = createObjectCore();
    registerBuiltInObjectCoreDefinitions(core);
    const cfg = createDefaultControlConfig();
    cfg.instances.push(normalizeConfigInstanceDraft({ enabled: true, id: UUID_A, name: "box-a", provider: "local", security: { remote: [] } }));

    const artifactMethods = [
        { mutating: true, name: "share", summary: "Create share.", visibility: "caller" as const },
        { maintenanceWhenDisabled: true, mutating: false, name: "shares", summary: "List shares.", visibility: "caller" as const },
        { maintenanceWhenDisabled: true, mutating: true, name: "revoke", summary: "Revoke share.", visibility: "caller" as const },
    ];
    const artifactDecl = {
        id: "artifact",
        methods: artifactMethods.map((m) => ({ ...m, audiences: ["native", "model"] as ("native" | "model")[], inputSchema: { type: "object" } })),
        requiresWorkspace: false,
        scopeLevel: "instance" as const,
        summary: "Artifact capability",
    };
    const artifactObjDef: ObjectDefinition = { id: "artifact", kind: "capability", methods: artifactMethods, scope: "instance" };
    const syncAll = () => {
        syncObjectCoreConfiguredInstances(core, cfg.instances, (i) => resolveInstanceControlPermissions(i.security));
        syncObjectCoreInstanceCapabilities(core, cfg.instances, [{ capabilityId: "artifact", definition: artifactObjDef, extensionId: "artifact" }]);
    };
    syncAll();
    core.registry.upsertContext({ ctxId: "ctx-ext-toggle", entryInstanceId: UUID_A });
    core.dispatcher.registerHandler("artifact", (h, method) => ({ maintenance: h.disabledMaintenanceFacet === true, method }));

    const calls: string[] = [];
    const extProvider = new CodeExtensionObjectService(
        {
            acquireRegistration: async () => ({
                extensionId: "artifact",
                lease: { release() {} } as never,
                registration: {
                    binding: { invoke: async (method: string) => { calls.push(method); return { method, ok: true }; } },
                    declaration: artifactDecl as never,
                    id: "artifact",
                    pointId: "code.objects",
                },
            }),
            listDeclarations: () => [{ declaration: artifactDecl as never, extensionId: "artifact", generation: "gen-1", id: "artifact", pointId: "code.objects" }],
        },
        undefined,
        {
            isExtensionEnabled: (instanceName, extId) => {
                const found = cfg.instances.find((item) => item.name === instanceName);
                return found === undefined ? true : isInstanceExtensionEnabled(found.extensions, extId);
            },
        },
    );
    const code = new CodeService({ providers: [extProvider] });

    const modelObj = contextPrincipal("ctx-ext-toggle", UUID_A, "box-a", { audience: "model" });
    const modelCodePrincipal = { audience: "model" as const, ctxId: "ctx-ext-toggle", instance: "box-a", localOwner: false, requestId: "req-m-toggle", workspace: "/ws" };
    const ownerCodePrincipal = { audience: "native" as const, instance: "box-a", localOwner: true, requestId: "req-o-toggle", workspace: "/ws" };
    const cfgBefore = code.larkGrammar();
    const oldModelHandle = core.dispatcher.resolve(modelObj, "/instances/box-a/artifact");
    assert.deepEqual(code.describe({ instance: "box-a" }, modelCodePrincipal).namespaces, ["artifact"]);

    // Hot-disable `[extensions.artifact] enabled = false` on box-a.
    cfg.instances[0] = normalizeConfigInstanceDraft({
        enabled: true, extensions: { artifact: { enabled: false } }, id: UUID_A, name: "box-a", provider: "local", security: { remote: [] },
    });
    syncAll();

    assert.equal(code.larkGrammar(), cfgBefore);
    assert.deepEqual(code.describe({ instance: "box-a" }, modelCodePrincipal).namespaces, []);
    await assert.rejects(() => core.dispatcher.invoke(modelObj, oldModelHandle, "share", {}), NOT_FOUND);
    await assert.rejects(
        () => extProvider.invoke("artifact", "share", {}, { ...modelCodePrincipal, parentCallId: "m-disabled", signal: new AbortController().signal }),
        hasCode(controlErrorCodes.invalidTarget),
    );

    const ownerDts = code.describe({ target: "artifact" }, ownerCodePrincipal).dts;
    assert.match(ownerDts, /\bshares\(/u);
    assert.match(ownerDts, /\brevoke\(/u);
    assert.doesNotMatch(ownerDts, /\bshare\(/u);
    assert.deepEqual(await core.dispatcher.invoke(OWNER, "/instances/box-a/artifact", "revoke", {}), { maintenance: true, method: "revoke" });
    assert.deepEqual(
        await extProvider.invoke("artifact", "revoke", {}, { ...ownerCodePrincipal, parentCallId: "o-maint", signal: new AbortController().signal }),
        { method: "revoke", ok: true },
    );
    await assert.rejects(
        () => extProvider.invoke("artifact", "share", {}, { ...ownerCodePrincipal, parentCallId: "o-ordinary-denied", signal: new AbortController().signal }),
        hasCode(controlErrorCodes.ownerAccessDenied),
    );

    const brokerEndpoint = bindRunningToolCall(t, "box-a", {
        callId: "call-toggle", ctxId: "ctx-ext-toggle", source: "mcp", status: "running", toolName: "bash_run", workspace: "/ws",
    });
    const boxA = createBrokerInstance({ disabledExtensions: ["artifact"], mcpEnabled: true, name: "box-a", remoteAcl: [] });
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command() { calls.push("broker:artifact"); return { kind: "text", text: "ok" }; },
            list: () => [{ extensionId: "artifact", id: "artifact" }],
        } as never,
        configuredInstances: () => cfg.instances,
        contexts: {
            environment: {} as never,
            registry: { getEntryInstance: () => "box-a", validateForInstance: async () => ({ environments: [{ instance: "box-a", workspace: "/ws" }] }) },
        } as never,
        endpoint: brokerEndpoint,
        instances: { list: () => [boxA.instance] },
    });
    t.after(() => broker.close());

    assert.equal(
        (await boxA.run({ argv: ["artifact", "shares"], ctxId: "ctx-ext-toggle", parentCallId: "call-toggle", sessionId: "sess-disabled-ext", workspace: "/ws" }))?.exitCode,
        127,
    );
    assert.deepEqual(calls, ["revoke"]);
});
