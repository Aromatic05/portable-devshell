import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import type { Instance } from "@portable-devshell/core";
import {
    Endpoint,
    Rpc,
    controlErrorCodes,
    createDefaultControlConfig,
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
import type {
    CodeObjectDescriptor,
    CodeObjectProvider,
} from "../../../src/code/Api.ts";
import { ContextRegistry } from "../../../src/context/registry/index.ts";
import { ModelCommandBroker } from "../../../src/extension/api/point/cli/command/Broker.ts";
import { SandboxCapabilityDispatcher } from "../../../src/extension/sandbox/bridge/CapabilityDispatcher.ts";
import { InstanceRegistry } from "../../../src/instance/Registry.ts";
import type { ObjectDefinition, Principal } from "../../../src/object/Api.ts";
import {
    ObjectError,
    createObjectCore,
    ownerPrincipalFromControlSubject,
    registerBuiltInObjectCoreDefinitions,
    statelessContextIdForInstance,
    syncObjectCoreConfiguredInstances,
    syncObjectCoreContexts,
    syncObjectCoreInstances,
} from "../../../src/object/Public.ts";
import { ToolCallRegistryState } from "../../../src/toolcall/Registry.ts";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const UUID_B_RECREATED = "44444444-4444-4444-8444-444444444444";

const FILE_DEF: ObjectDefinition = {
    id: "file",
    kind: "capability",
    methods: [
        { name: "read", requiresWorkspace: true, visibility: "caller" },
        { mutating: true, name: "write", requiresWorkspace: true, visibility: "caller" },
    ],
    scope: "instance",
};

const SECRET_DEF: ObjectDefinition = {
    id: "secret",
    kind: "capability",
    methods: [
        { name: "get", visibility: "caller" },
        { mutating: true, name: "set", visibility: "owner" },
    ],
    scope: "instance",
};

const BROWSER_DEF: ObjectDefinition = {
    id: "browser",
    kind: "capability",
    methods: [
        { mutating: true, name: "open", visibility: "caller" },
        { maintenanceWhenDisabled: true, name: "sessions", visibility: "caller" },
    ],
    scope: "instance",
};

const CONTROL_INSTANCES_DEF: ObjectDefinition = {
    id: "control.instances",
    kind: "control",
    methods: [
        { mutating: true, name: "create", visibility: "caller" },
        { mutating: true, name: "disable", visibility: "caller" },
        { mutating: true, name: "enable", visibility: "caller" },
        { mutating: true, name: "delete", visibility: "caller" },
        { name: "list", visibility: "caller" },
        { mutating: true, name: "purgeAll", visibility: "owner" },
    ],
    scope: "control",
};

const CONTEXT_DEF: ObjectDefinition = {
    id: "context",
    kind: "context",
    methods: [
        { name: "info", visibility: "caller" },
        { mutating: true, name: "mask", visibility: "context" },
    ],
    scope: "context",
};

function setupCore() {
    const core = createObjectCore();
    core.registry.registerDefinition(FILE_DEF);
    core.registry.registerDefinition(SECRET_DEF);
    core.registry.registerDefinition(BROWSER_DEF);
    core.registry.registerDefinition(CONTROL_INSTANCES_DEF);
    core.registry.registerDefinition(CONTEXT_DEF);
    core.registry.upsertControlObject("instances", "control.instances");

    core.dispatcher.registerHandler("file", (handle, method) => ({
        instance: handle.instanceName ?? null,
        op: `file.${method}`,
        uuid: handle.instanceId ?? null,
    }));
    core.dispatcher.registerHandler("secret", (_handle, method) => ({
        op: `secret.${method}`,
    }));
    core.dispatcher.registerHandler("browser", (handle, method) => ({
        disabledMaintenanceFacet: handle.disabledMaintenanceFacet === true,
        op: `browser.${method}`,
    }));
    core.dispatcher.registerHandler("control.instances", (_handle, method) => ({
        controlMethod: method,
    }));
    core.dispatcher.registerHandler("context", (_handle, method) => ({
        contextMethod: method,
    }));
    return core;
}

function contextPrincipal(
    ctxId: string,
    entryInstanceId: string,
    entryInstanceName: string,
    options?: {
        readonly audience?: "human" | "model";
        readonly stateless?: boolean;
    },
): Principal {
    return {
        actor: {
            entryInstanceId,
            entryInstanceName,
            kind: "mcp-client",
            subjectId: `mcp:${ctxId}`,
        },
        audience: options?.audience ?? "model",
        effectiveSpace: {
            ctxId,
            entryInstanceId,
            entryInstanceName,
            kind: "context",
            ...(options?.stateless ? { stateless: true } : {}),
        },
    };
}

test("entry ACL tightening invalidates existing bindings & handles while explicit mask survives TTL archive and restart", async (t) => {
    const dir = await createTestTempDirectory("ocap-matrix-acl-mask");
    const filePath = join(dir, "contexts.json");
    let now = 1_000;
    let entryARemoteAcl: readonly string[] = ["box-b"];
    const remoteAcl = (instance: string) =>
        instance === "box-a" ? entryARemoteAcl : [];

    const registry1 = new ContextRegistry({
        filePath,
        now: () => now,
        remoteAcl,
        ttlMs: 100,
    });
    t.after(async () => {
        registry1.close();
        await rm(dir, { force: true, recursive: true });
    });
    await registry1.initialize();

    const core = setupCore();
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: ["box-b"],
    });
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_B,
        name: "box-b",
        provider: "ssh",
        remoteAcl: [],
    });
    core.registry.upsertCapability({
        capabilityId: "file",
        definitionId: "file",
        instanceId: UUID_A,
    });
    core.registry.upsertCapability({
        capabilityId: "file",
        definitionId: "file",
        instanceId: UUID_B,
    });

    // Context 1 binds box-b and obtains a resolved ObjectHandle.
    const ctx1 = await registry1.create({
        environments: [
            {
                instance: "box-a",
                temporaryDirectory: "/tmp/a1",
                workspace: "/ws-a",
            },
        ],
        principal: "agent-1",
    });
    await registry1.attachEnvironment(ctx1.ctxId, {
        instance: "box-b",
        temporaryDirectory: "/tmp/b1",
        workspace: "/ws-b",
    });
    core.registry.upsertContext({
        ctxId: ctx1.ctxId,
        entryInstanceId: UUID_A,
    });
    core.projection.setRef(ctx1.ctxId, {
        alias: "peer-b",
        kind: "bind-bundle",
        permission: {},
        targetInstanceId: UUID_B,
        workspace: "/ws-b",
    });
    const p1 = contextPrincipal(ctx1.ctxId, UUID_A, "box-a");
    const oldHandle = core.dispatcher.resolve(p1, "/instances/peer-b/file");
    assert.deepEqual(
        await core.dispatcher.invoke(p1, oldHandle, "read", {}),
        {
            instance: "box-b",
            op: "file.read",
            uuid: UUID_B,
        },
    );

    // Tighten entry A's security.remote to exclude box-b.
    entryARemoteAcl = [];
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: [],
    });

    // Both old ObjectHandle and ContextRegistry bindings immediately reject box-b.
    await assert.rejects(
        () => core.dispatcher.invoke(p1, oldHandle, "read", {}),
        (err: unknown) => err instanceof ObjectError && err.code === "object.notFound",
    );
    await assert.rejects(
        () => registry1.validateForInstance(ctx1.ctxId, "box-b"),
        /not accessible from box-a/u,
    );

    // Context 2 explicitly masks box-b, expires into TTL archive, and restarts on a fresh ContextRegistry.
    entryARemoteAcl = ["box-b"];
    const ctx2 = await registry1.create({
        environments: [
            {
                instance: "box-a",
                temporaryDirectory: "/tmp/a2",
                workspace: "/ws-a",
            },
        ],
        principal: "agent-2",
    });
    const remoteHandle = await registry1.referenceInstance(ctx2.ctxId, "box-b");
    assert.ok(remoteHandle?.handle);
    await registry1.maskRemoteInstance(ctx2.ctxId, remoteHandle.handle);
    core.registry.upsertContext({
        ctxId: ctx2.ctxId,
        entryInstanceId: UUID_A,
    });
    core.projection.maskInstance(ctx2.ctxId, UUID_B);

    now += 500;
    await registry1.listCleanupPending();
    await registry1.settleCleanup(ctx2.ctxId);
    registry1.close();

    const registry2 = new ContextRegistry({
        filePath,
        now: () => now,
        remoteAcl,
        ttlMs: 100,
    });
    t.after(() => registry2.close());
    await registry2.initialize();

    await registry2.validateAndTouch(ctx2.ctxId, { principal: "agent-2" });
    assert.throws(
        () => registry2.visibleInstance(ctx2.ctxId, { name: "box-b" }),
        { code: "mcp.contextInstanceMasked" },
    );
    await assert.rejects(
        () =>
            registry2.attachEnvironment(ctx2.ctxId, {
                instance: "box-b",
                temporaryDirectory: "/tmp/b2",
                workspace: "/ws-b",
            }),
        /masked/u,
    );
    const p2 = contextPrincipal(ctx2.ctxId, UUID_A, "box-a");
    await assert.rejects(
        () => core.dispatcher.invoke(p2, "/instances/box-b/file", "read", {}),
        (err: unknown) => err instanceof ObjectError && err.code === "object.notFound",
    );
});

test("owner channels have uniform Root authority while extensions stay bounded by delegationCeiling", async () => {
    const core = setupCore();
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: [],
    });
    core.registry.upsertCapability({
        capabilityId: "file",
        definitionId: "file",
        instanceId: UUID_A,
    });
    core.registry.upsertCapability({
        capabilityId: "secret",
        definitionId: "secret",
        instanceId: UUID_A,
    });

    const subjects: ControlPeerSubject[] = [
        { id: "uid:1000", kind: "local-owner" },
        { id: "web:sess-1", kind: "web-session" },
        { id: "tok:1", kind: "bearer" },
        { id: "oauth:1", kind: "oauth2" },
        { id: "pair:1", kind: "pair-code" },
    ];

    for (const subject of subjects) {
        assert.equal(isOwnerControlSubject(subject), true);
        assert.equal(
            isLocalHostControlSubject(subject),
            subject.kind === "local-owner",
        );
        const owner = ownerPrincipalFromControlSubject(subject);
        assert.ok(owner);
        assert.deepEqual(
            await core.dispatcher.invoke(owner, "/control/instances", "create", {}),
            { controlMethod: "create" },
        );

        // Both builtin and third-party extensions under this Owner cannot exceed delegationCeiling.
        for (const extId of ["builtin-helper", "third-party-helper"] as const) {
            const extPrincipal: Principal = {
                actor: {
                    extensionId: extId,
                    kind: "extension",
                    parentActor: owner.actor,
                },
                audience: "human",
                delegationCeiling: {
                    allowedCapabilities: { file: ["read"] },
                },
                effectiveSpace: owner.effectiveSpace,
            };
            assert.deepEqual(
                await core.dispatcher.invoke(
                    extPrincipal,
                    "/instances/box-a/file",
                    "read",
                    {},
                ),
                { instance: "box-a", op: "file.read", uuid: UUID_A },
            );
            await assert.rejects(
                () =>
                    core.dispatcher.invoke(
                        extPrincipal,
                        "/instances/box-a/secret",
                        "get",
                        {},
                    ),
                (err: unknown) =>
                    err instanceof ObjectError &&
                    err.code === "object.permissionDenied",
            );
            await assert.rejects(
                () =>
                    core.dispatcher.invoke(
                        extPrincipal,
                        "/control/instances",
                        "create",
                        {},
                    ),
                (err: unknown) =>
                    err instanceof ObjectError &&
                    err.code === "object.permissionDenied",
            );
        }
    }
});

test("mounted /control/instances enforces config defaults, monotonic bind-control narrowing, and create ACL subset", async () => {
    // Default derivation: wildcard security.remote defaults to ["create"], restricted defaults to [].
    assert.deepEqual(resolveInstanceControlPermissions({ remote: ["*"] }), [
        "create",
    ]);
    assert.deepEqual(resolveInstanceControlPermissions({ remote: ["box-b"] }), []);
    assert.deepEqual(
        resolveInstanceControlPermissions({
            control: { instances: ["disable", "enable"] },
            remote: ["box-b"],
        }),
        ["disable", "enable"],
    );
    assert.equal(isRemoteAclSubsetOf(["box-b"], ["box-b"]), true);
    assert.equal(isRemoteAclSubsetOf(["*"], ["box-b"]), false);
    assert.equal(isRemoteAclSubsetOf(["box-b", "box-c"], ["box-b"]), false);

    const core = setupCore();
    core.registry.upsertInstance({
        controlMounts: { instances: ["create", "disable"] },
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: ["box-b"],
    });
    core.registry.upsertContext({
        ctxId: "ctx-ctrl",
        entryInstanceId: UUID_A,
    });
    const principal = contextPrincipal("ctx-ctrl", UUID_A, "box-a");

    // Config mount allows create & disable, rejects delete, enable, and owner-only purgeAll.
    const ctrlHandle = core.dispatcher.resolve(principal, "/control/instances");
    assert.deepEqual(
        await core.dispatcher.invoke(principal, ctrlHandle, "create", {}),
        { controlMethod: "create" },
    );
    assert.deepEqual(
        await core.dispatcher.invoke(principal, ctrlHandle, "disable", {}),
        { controlMethod: "disable" },
    );
    await assert.rejects(
        () => core.dispatcher.invoke(principal, ctrlHandle, "delete", {}),
        (err: unknown) => err instanceof ObjectError && err.code === "object.notFound",
    );
    await assert.rejects(
        () => core.dispatcher.invoke(principal, ctrlHandle, "purgeAll", {}),
        (err: unknown) => err instanceof ObjectError && err.code === "object.notFound",
    );

    // Dynamic bind-control can only narrow (intersect), never widen; removing it invalidates handle.
    core.projection.setRef("ctx-ctrl", {
        kind: "bind-control",
        objectId: "instances",
        permission: { allowedMethods: ["create", "delete"] },
    });
    const narrowedHandle = core.dispatcher.resolve(
        principal,
        "/control/instances",
    );
    assert.deepEqual(
        await core.dispatcher.invoke(principal, narrowedHandle, "create", {}),
        { controlMethod: "create" },
    );
    await assert.rejects(
        () => core.dispatcher.invoke(principal, narrowedHandle, "disable", {}),
        (err: unknown) => err instanceof ObjectError && err.code === "object.notFound",
    );
    await assert.rejects(
        () => core.dispatcher.invoke(principal, narrowedHandle, "delete", {}),
        (err: unknown) => err instanceof ObjectError && err.code === "object.notFound",
    );

    assert.equal(core.projection.removeControlBinding("ctx-ctrl", "instances"), true);
    await assert.rejects(
        () => core.dispatcher.invoke(principal, narrowedHandle, "create", {}),
        (err: unknown) => err instanceof ObjectError && err.code === "object.notFound",
    );

    // Unmounting controlMounts on entry immediately invalidates old handle too.
    core.registry.upsertInstance({
        controlMounts: { instances: [] },
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: ["box-b"],
    });
    await assert.rejects(
        () => core.dispatcher.invoke(principal, ctrlHandle, "create", {}),
        (err: unknown) => err instanceof ObjectError && err.code === "object.notFound",
    );
});

test("per-entry stateless-ctx is frozen and isolated across entry instances", async () => {
    const core = setupCore();
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: [],
    });
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_B,
        name: "box-b",
        provider: "ssh",
        remoteAcl: [],
    });
    core.registry.upsertCapability({
        capabilityId: "file",
        definitionId: "file",
        instanceId: UUID_A,
    });
    core.registry.upsertCapability({
        capabilityId: "file",
        definitionId: "file",
        instanceId: UUID_B,
    });

    const sA = core.registry.ensureStatelessContext(UUID_A);
    const sB = core.registry.ensureStatelessContext(UUID_B);
    assert.notEqual(sA.ctxId, sB.ctxId);
    assert.equal(sA.stateless, true);

    const pA = contextPrincipal(sA.ctxId, UUID_A, "box-a", { stateless: true });
    const pB = contextPrincipal(sB.ctxId, UUID_B, "box-b", { stateless: true });
    assert.equal(core.dispatcher.resolve(pA, "/instances/box-a").workspace, undefined);

    // Frozen stateless-ctx blocks /context mutation and registry ref/mask writes.
    await assert.rejects(
        () => core.dispatcher.invoke(pA, "/context", "mask", {}),
        (err: unknown) => err instanceof ObjectError && err.code === "object.notFound",
    );
    assert.throws(() => core.projection.maskInstance(sA.ctxId, UUID_B));

    // Entry A's stateless-ctx cannot see Entry B (isolated per entry).
    await assert.rejects(
        () =>
            core.dispatcher.invoke(
                pA,
                "/instances/box-b/file",
                "read",
                {},
            ),
        (err: unknown) => err instanceof ObjectError && err.code === "object.notFound",
    );
    assert.deepEqual(
        await core.dispatcher.invoke(
            pB,
            "/instances/box-b/file",
            "read",
            {},
        ),
        { instance: "box-b", op: "file.read", uuid: UUID_B },
    );

    // Removing Entry A removes Entry A's stateless-ctx without touching Entry B's.
    core.registry.removeInstance(UUID_A);
    assert.equal(core.registry.getContext(sA.ctxId), undefined);
    assert.ok(core.registry.getContext(sB.ctxId));
});

test("instance rename preserves UUID identity while delete and same-name recreate invalidates old handles", async () => {
    const core = setupCore();
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_B,
        name: "box-b",
        provider: "ssh",
        remoteAcl: [],
    });
    core.registry.upsertCapability({
        capabilityId: "file",
        definitionId: "file",
        instanceId: UUID_B,
    });
    const owner = ownerPrincipalFromControlSubject({
        id: "uid:1000",
        kind: "local-owner",
    })!;
    const handleBeforeRename = core.dispatcher.resolve(
        owner,
        "/instances/box-b/file",
    );

    // Rename preserves UUID -> old handle continues to work on renamed instance.
    core.registry.renameInstance(UUID_B, "box-b-v2");
    assert.deepEqual(
        await core.dispatcher.invoke(
            owner,
            handleBeforeRename,
            "read",
            {},
        ),
        { instance: "box-b-v2", op: "file.read", uuid: UUID_B },
    );

    // Delete and recreate under the exact same name with a new UUID -> old handle fails.
    core.registry.removeInstance(UUID_B);
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_B_RECREATED,
        name: "box-b-v2",
        provider: "ssh",
        remoteAcl: [],
    });
    core.registry.upsertCapability({
        capabilityId: "file",
        definitionId: "file",
        instanceId: UUID_B_RECREATED,
    });
    await assert.rejects(
        () =>
            core.dispatcher.invoke(
                owner,
                handleBeforeRename,
                "read",
                {},
            ),
        (err: unknown) => err instanceof ObjectError && err.code === "object.notFound",
    );
    const freshHandle = core.dispatcher.resolve(
        owner,
        "/instances/box-b-v2/file",
    );
    assert.deepEqual(
        await core.dispatcher.invoke(
            owner,
            freshHandle,
            "read",
            {},
        ),
        { instance: "box-b-v2", op: "file.read", uuid: UUID_B_RECREATED },
    );
});

test("disabling browser on an instance keeps Lark CFG byte-identical, hides Model discovery, and retains Owner maintenance facet", async () => {
    const core = setupCore();
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_B,
        name: "box-b",
        provider: "ssh",
        remoteAcl: [],
    });
    core.registry.upsertCapability({
        capabilityId: "browser",
        definitionId: "browser",
        instanceId: UUID_B,
        status: "active",
    });
    core.registry.upsertContext({
        ctxId: "ctx-b",
        entryInstanceId: UUID_B,
    });
    const owner = ownerPrincipalFromControlSubject({
        id: "uid:1000",
        kind: "local-owner",
    })!;
    const model = contextPrincipal("ctx-b", UUID_B, "box-b", {
        audience: "model",
    });
    const oldModelHandle = core.dispatcher.resolve(
        model,
        "/instances/box-b/browser",
    );

    const browserDescriptor: CodeObjectDescriptor = {
        extensionId: "browser",
        id: "browser",
        methods: [
            {
                audiences: ["native", "model"],
                inputSchema: { type: "object" },
                name: "open",
                summary: "Open URL.",
            },
        ],
        scopeLevel: "instance",
        summary: "Browser",
    };
    const provider: CodeObjectProvider = {
        describe: (principal) => {
            const visible = core.dispatcher.visibleObjects(
                principal.audience === "model" ? model : owner,
            );
            const hasBrowser = visible.some(
                (entry) =>
                    entry.definition.id === "browser" &&
                    entry.methods.some(
                        (method) => method.descriptor.name === "open",
                    ),
            );
            return hasBrowser ? [browserDescriptor] : [];
        },
        describeGlobal: () => [browserDescriptor],
        invoke: async () => ({ ok: true }),
        owns: (id) => id === "browser",
    };
    const code = new CodeService({ providers: [provider] });
    const cfgBefore = code.larkGrammar();
    assert.deepEqual(
        code.describe(
            { instance: "box-b" },
            {
                allowedExtensions: ["browser"],
                audience: "model",
                instance: "box-b",
                localOwner: false,
                requestId: "r-disc-before",
            },
        ).namespaces,
        ["browser"],
    );

    // Single source-of-truth mutation: disable browser on box-b in ObjectCore.
    core.registry.upsertCapability({
        capabilityId: "browser",
        definitionId: "browser",
        instanceId: UUID_B,
        status: "disabled",
    });

    // 1. CFG is byte-identical and still rejects misspelled method "opne".
    assert.equal(code.larkGrammar(), cfgBefore);
    assert.match(cfgBefore, /"browser" WS\? "\." WS\? \("help" \| "open"\) WS\? "\("/u);
    assert.doesNotMatch(cfgBefore, /"opne"/u);

    // 2. Model discovery removes browser & old handle fails with NotFound.
    assert.deepEqual(
        code.describe(
            { instance: "box-b" },
            {
                allowedExtensions: ["browser"],
                audience: "model",
                instance: "box-b",
                localOwner: false,
                requestId: "r-disc",
            },
        ).namespaces,
        [],
    );
    await assert.rejects(
        () => core.dispatcher.invoke(model, oldModelHandle, "open", {}),
        (err: unknown) => err instanceof ObjectError && err.code === "object.notFound",
    );

    // 3. Owner Root keeps maintenance facet ("sessions") on disabled capability while rejecting "open".
    assert.deepEqual(
        await core.dispatcher.invoke(
            owner,
            "/instances/box-b/browser",
            "sessions",
            {},
        ),
        { disabledMaintenanceFacet: true, op: "browser.sessions" },
    );
    await assert.rejects(
        () =>
            core.dispatcher.invoke(
                owner,
                "/instances/box-b/browser",
                "open",
                {},
            ),
        (err: unknown) =>
            err instanceof ObjectError &&
            err.code === "object.permissionDenied" &&
            err.layer === "status",
    );
});

test("shared ObjectCore drives CodeService, ModelCommandBroker, and stable Lark CFG on config/bind-control mutations", async (t) => {
    const dir = await createTestTempDirectory("ocap-shared-runtime");
    const endpoint = new Endpoint({ host: "shared-control" });
    const ctxRegistry = new ContextRegistry({
        filePath: join(dir, "contexts.json"),
        remoteAcl: (instance) => (instance === "entry-box" ? ["peer-a"] : []),
    });
    const rpc = new Rpc(endpoint.bind("tool"), {
        listCalls: async () => [
            {
                callId: "call-shared",
                context: {
                    ctxId: "",
                    instance: "entry-box",
                    workspace: "/ws-entry",
                },
                status: "running",
                tool: "bash",
            },
        ],
    });
    t.after(async () => {
        ctxRegistry.close();
        rpc.close();
        endpoint.close();
        await rm(dir, { force: true, recursive: true });
    });
    await ctxRegistry.initialize();

    const objectCore = createObjectCore();
    registerBuiltInObjectCoreDefinitions(objectCore);

    const cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({
            id: UUID_A,
            name: "entry-box",
            provider: "local",
            security: {
                control: { instances: ["create", "disable"] },
                remote: ["peer-a"],
            },
        }),
        normalizeConfigInstanceDraft({
            id: UUID_B,
            name: "peer-a",
            provider: "local",
        }),
    );

    const ctxRecord = await ctxRegistry.create({
        autoRemote: true,
        environments: [
            {
                instance: "entry-box",
                temporaryDirectory: "/tmp/entry",
                workspace: "/ws-entry",
            },
        ],
        principal: "agent-shared",
    });

    const syncAll = () => {
        syncObjectCoreConfiguredInstances(
            objectCore,
            cfg.instances,
            (instance) => resolveInstanceControlPermissions(instance.security),
        );
        syncObjectCoreContexts(objectCore, [
            {
                ctxId: ctxRecord.ctxId,
                entryInstance: "entry-box",
                maskedInstances: ctxRegistry.getMaskedInstances(ctxRecord.ctxId),
                status: "active",
            },
        ]);
    };
    syncAll();

    const actions: string[] = [];
    const opened: Array<(req: {
        argv: readonly string[];
        ctxId: string;
        parentCallId: string;
        sessionId: string;
        workspace: string;
    }) => void> = [];
    const completions: Array<{ exitCode: number; sessionId: string }> = [];
    const stderrChunks: string[] = [];
    const entryInstance = {
        commandSessions: {
            complete: async (payload: { exitCode: number; sessionId: string }) => {
                completions.push(payload);
            },
            onClose: () => () => {},
            onOpen: (fn: (req: {
                argv: readonly string[];
                ctxId: string;
                parentCallId: string;
                sessionId: string;
                workspace: string;
            }) => void) => {
                opened.push(fn);
                return () => {};
            },
            output: async ({ data, stream }: { data: string; stream: string }) => {
                if (stream === "stderr") stderrChunks.push(data);
            },
        },
        config: {
            controlInstances: ["create", "disable"],
            id: UUID_A,
            mcpEnabled: true,
            modelExtensions: ["instance"],
            name: "entry-box",
            remoteAcl: ["peer-a"],
        },
    } as unknown as Instance;
    const instances = new InstanceRegistry([entryInstance]);
    const contextsApi = {
        environment: {
            attachRemoteEnvironment: async () => ({
                instance: "peer-a",
                workspace: "/ws-peer",
            }),
        },
        registry: ctxRegistry,
    } as never;

    const nativeProvider = new ControlNativeCodeObjectProvider({
        config: () => cfg,
        contexts: contextsApi,
        endpoint,
        instanceCreate: {
            createInstance: async (draft: unknown) => {
                actions.push(`code.create:${(draft as { name?: string }).name ?? ""}`);
                return { ok: true };
            },
            getSchema: () => ({}),
            validateDraft: () => ({}),
        } as never,
        instanceEditor: {
            deleteInstance: async () => ({}),
            disableInstance: async (req: { instanceName: string }) => {
                actions.push(`code.disable:${req.instanceName}`);
                return {};
            },
            enableInstance: async () => ({}),
            updateInstanceConfig: async () => ({}),
        } as never,
        instances,
        objectCore,
    });
    const code = new CodeService({
        config: () => cfg,
        contexts: contextsApi,
        endpoint,
        instances,
        providers: [nativeProvider],
    });
    const brokerRpc = new Rpc(endpoint.bind("tool-broker"), {
        listCalls: async () => [
            {
                callId: "call-broker",
                context: {
                    ctxId: ctxRecord.ctxId,
                    instance: "entry-box",
                    workspace: "/ws-entry",
                },
                status: "running",
                tool: "bash",
            },
        ],
    });
    t.after(() => brokerRpc.close());
    const brokerEndpoint = new Endpoint({ host: "entry-box" });
    const brokerToolRpc = new Rpc(brokerEndpoint.bind("tool"), {
        listCalls: async () => [
            {
                callId: "call-broker",
                ctxId: ctxRecord.ctxId,
                source: "mcp",
                status: "running",
                toolName: "bash_run",
                workspace: "/ws-entry",
            },
        ],
    });
    t.after(() => {
        brokerToolRpc.close();
        brokerEndpoint.close();
    });
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command(_id: string, argv: readonly string[]) {
                actions.push(`broker:${argv.join(" ")}`);
                return 0;
            },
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
        audience: "model" as const,
        autoRemote: true,
        ctxId: ctxRecord.ctxId,
        instance: "entry-box",
        localOwner: false,
        requestId: "req-shared",
        workspace: "/ws-entry",
    };

    const cfgBefore = code.larkGrammar();

    // Initially mounted: create + disable are visible and executable in CodeService AND ModelCommandBroker.
    const dtsBefore = code.describe({ target: "instance" }, principal).dts;
    assert.match(dtsBefore, /\bcreate\b/u);
    assert.match(dtsBefore, /\bdisable\b/u);
    assert.doesNotMatch(dtsBefore, /\bdelete\(/u);

    await code.eval(
        { source: 'await devshell.instance.disable({ name: "peer-a" })' },
        { principal },
    );
    opened[0]!({
        argv: ["instance", "disable", "peer-a"],
        ctxId: ctxRecord.ctxId,
        parentCallId: "call-broker",
        sessionId: "sess-1",
        workspace: "/ws-entry",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    assert.equal(completions[0]?.exitCode, 0, stderrChunks.join(""));

    // Narrow via bind-control ref -> disable disappears from BOTH CodeService and ModelCommandBroker while create stays.
    objectCore.projection.setRef(ctxRecord.ctxId, {
        kind: "bind-control",
        objectId: "instances",
        permission: { allowedMethods: ["create"] },
    });
    const dtsNarrowed = code.describe({ target: "instance" }, principal).dts;
    assert.match(dtsNarrowed, /\bcreate\b/u);
    assert.doesNotMatch(dtsNarrowed, /\bdisable\(/u);

    await assert.rejects(
        () =>
            nativeProvider.invoke(
                "instance",
                "disable",
                { name: "peer-a" },
                {
                    ...principal,
                    parentCallId: "narrowed-disable",
                    signal: new AbortController().signal,
                },
            ),
        (err: unknown) =>
            typeof err === "object" &&
            err !== null &&
            (err as { code?: string }).code === controlErrorCodes.ownerAccessDenied,
    );
    opened[0]!({
        argv: ["instance", "disable", "peer-a"],
        ctxId: ctxRecord.ctxId,
        parentCallId: "call-broker",
        sessionId: "sess-2",
        workspace: "/ws-entry",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    assert.equal(completions[1]?.exitCode, 1);

    // Unmount security.control on entry-box even while bind-control ref still exists ->
    // create is ALSO unmounted across ObjectCore, CodeService, AND ModelCommandBroker, while Lark CFG stays byte-identical!
    cfg.instances[0] = normalizeConfigInstanceDraft({
        id: UUID_A,
        name: "entry-box",
        provider: "local",
        security: {
            remote: ["peer-a"],
        },
    });
    syncAll();

    const dtsUnmounted = code.describe({ target: "instance" }, principal).dts;
    assert.doesNotMatch(dtsUnmounted, /\bcreate\(/u);
    assert.doesNotMatch(dtsUnmounted, /\bdisable\(/u);
    assert.equal(code.larkGrammar(), cfgBefore);

    await assert.rejects(
        () =>
            nativeProvider.invoke(
                "instance",
                "create",
                {
                    name: "child-box",
                    provider: "local",
                    security: { control: { instances: [] }, remote: ["peer-a"] },
                },
                {
                    ...principal,
                    parentCallId: "unmounted-create",
                    signal: new AbortController().signal,
                },
            ),
        (err: unknown) =>
            typeof err === "object" &&
            err !== null &&
            (err as { code?: string }).code === controlErrorCodes.ownerAccessDenied,
    );
    opened[0]!({
        argv: ["instance", "create", "--name", "child-box"],
        ctxId: ctxRecord.ctxId,
        parentCallId: "call-broker",
        sessionId: "sess-3",
        workspace: "/ws-entry",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    assert.equal(completions[2]?.exitCode, 1);
    assert.deepEqual(actions, [
        "code.disable:peer-a",
        "broker:disable peer-a",
    ]);
});

test("shared HandleSession + TargetResolver + ContextRegistry revokes an already-opened remote handle after mid-session mask or ACL tightening", async (t) => {
    const dir = await createTestTempDirectory("ocap-handle-reval");
    let entryAcl: readonly string[] = ["box-b"];
    const ctxRegistry = new ContextRegistry({
        filePath: join(dir, "contexts.json"),
        remoteAcl: (instance) => (instance === "box-a" ? entryAcl : []),
    });
    t.after(async () => {
        ctxRegistry.close();
        await rm(dir, { force: true, recursive: true });
    });
    await ctxRegistry.initialize();

    const ctxRecord = await ctxRegistry.create({
        autoRemote: true,
        environments: [
            {
                instance: "box-a",
                temporaryDirectory: "/tmp/a",
                workspace: "/ws-a",
            },
        ],
        principal: "agent-reval",
    });
    await ctxRegistry.attachEnvironment(ctxRecord.ctxId, {
        instance: "box-b",
        temporaryDirectory: "/tmp/b",
        workspace: "/ws-b",
    });

    const boxA = {
        config: {
            get remoteAcl() {
                return entryAcl;
            },
            mcpEnabled: true,
            name: "box-a",
        },
    } as unknown as Instance;
    const boxB = {
        config: {
            mcpEnabled: true,
            name: "box-b",
            remoteAcl: [],
        },
        retire: async () => {},
    } as unknown as Instance;
    const instances = new InstanceRegistry([boxA, boxB]);
    const contextsApi = {
        environment: {
            attachRemoteEnvironment: async () => ({
                instance: "box-b",
                workspace: "/ws-b",
            }),
        },
        registry: ctxRegistry,
    } as never;

    let pingCount = 0;
    const sessionDescriptor: CodeObjectDescriptor = {
        callable: true,
        extensionId: "session",
        handleMethods: [
            {
                audiences: ["native", "model"],
                inputSchema: { type: "object" },
                name: "ping",
                summary: "Ping open handle.",
            },
        ],
        id: "session",
        methods: [
            {
                audiences: ["native", "model"],
                inputSchema: {
                    properties: {
                        mode: { enum: ["tightenAcl", "mask"], type: "string" },
                    },
                    required: ["mode"],
                    type: "object",
                },
                name: "revokeMidSession",
                summary: "Trigger mid-session revocation.",
            },
        ],
        scopeLevel: "instance",
        summary: "Test session handle",
    };
    const provider: CodeObjectProvider = {
        closeHandle: async () => {},
        describe: () => [sessionDescriptor],
        describeGlobal: () => [sessionDescriptor],
        invoke: async (_ns, method, input) => {
            if (method === "revokeMidSession") {
                const mode = (input as { mode?: string }).mode;
                if (mode === "tightenAcl") {
                    entryAcl = [];
                    return { ok: true };
                }
                if (mode === "mask") {
                    const ref = await ctxRegistry.referenceInstance(
                        ctxRecord.ctxId,
                        "box-b",
                    );
                    assert.ok(ref?.handle);
                    await ctxRegistry.maskRemoteInstance(ctxRecord.ctxId, ref.handle);
                    return { ok: true };
                }
            }
            return { ok: false };
        },
        invokeHandle: async () => {
            pingCount += 1;
            return { pingCount };
        },
        openHandle: async () => "h-remote-1",
        owns: (id) => id === "session",
    };

    const endpoint = new Endpoint({ host: "reval-control" });
    t.after(() => endpoint.close());
    const nativeProvider = new ControlNativeCodeObjectProvider({
        contexts: contextsApi,
        endpoint,
        instances,
    });
    const code = new CodeService({
        contexts: contextsApi,
        endpoint,
        instances,
        providers: [provider, nativeProvider],
    });
    const principal = {
        allowedExtensions: ["instance", "session"],
        audience: "model" as const,
        autoRemote: true,
        ctxId: ctxRecord.ctxId,
        instance: "box-a",
        localOwner: false,
        requestId: "req-reval",
        workspace: "/ws-a",
    };

    // Case 1: Mid-session entry ACL tightening rejects the already-opened remote handle.
    await assert.rejects(
        code.eval(
            {
                source: `
                    const h = await devshell.instance("box-b").session("default");
                    const first = await h.ping();
                    await devshell.session.revokeMidSession({ mode: "tightenAcl" });
                    await h.ping();
                    return first;
                `,
            },
            { principal },
        ),
        /not accessible from box-a/u,
    );
    assert.equal(pingCount, 1);

    // Restore ACL, then Case 2: Mid-session Context mask rejects the already-opened remote handle.
    entryAcl = ["box-b"];
    await assert.rejects(
        code.eval(
            {
                source: `
                    const h = await devshell.instance("box-b").session("default");
                    const first = await h.ping();
                    await devshell.session.revokeMidSession({ mode: "mask" });
                    await h.ping();
                    return first;
                `,
            },
            { principal },
        ),
        /masked/iu,
    );
    assert.equal(pingCount, 2);
});

test("shared ToolCallRegistryState + installCodeTools materializes stateless-ctx in ObjectCore and keeps Lark CFG stable on Worker detach", async () => {
    const objectCore = createObjectCore();
    registerBuiltInObjectCoreDefinitions(objectCore);
    objectCore.registry.upsertInstance({
        enabled: true,
        id: UUID_A,
        name: "solo-entry",
        provider: "local",
        remoteAcl: [],
    });

    const toolRegistry = new ToolCallRegistryState();
    const endpoint = new Endpoint({ host: "solo-entry" });
    const workerTools: ToolDefinition[] = [
        {
            description: "Read file.",
            group: "file",
            inputSchema: { type: "object" },
            name: "file_read",
            outputSchema: { type: "object" },
            requiredCapabilities: [],
        },
    ];
    const toolChangeListeners = new Set<() => void>();
    const instanceChangeListeners = new Set<() => void>();
    const noopRegistration = { dispose() {}, replace() {} };
    let registeredExecute:
        | ((
              callId: string,
              rawInput: unknown,
              value: {
                  context: {
                      contextMode?: string;
                      ctxId?: string;
                      instance: string;
                  };
              },
              signal?: AbortSignal,
          ) => Promise<unknown>)
        | undefined;
    const workerInstance = {
        config: {
            id: UUID_A,
            mcpEnabled: true,
            name: "solo-entry",
            remoteAcl: [],
        },
        toolCallHooks: {
            registerContributor: () => () => {},
            registerExecute: (
                toolName: string,
                handler: NonNullable<typeof registeredExecute>,
            ) => {
                if (toolName === "code_eval") {
                    registeredExecute = handler;
                }
                return () => {};
            },
            registerReview: () => () => {},
        },
        toolDefinitions: {
            list: () => workerTools,
            onChange: (listener: () => void) => {
                toolChangeListeners.add(listener);
                return () => toolChangeListeners.delete(listener);
            },
            register: () => noopRegistration,
        },
    } as unknown as Instance;
    let activeInstances: Instance[] = [workerInstance];
    const instanceRegistry = {
        get: (name: string) =>
            activeInstances.find((entry) => entry.config.name === name),
        list: () => activeInstances,
        onAdding: () => () => {},
    } as unknown as InstanceRegistry;
    const changes = {
        onChange: (listener: () => void) => {
            instanceChangeListeners.add(listener);
            return () => instanceChangeListeners.delete(listener);
        },
    };
    const unbindTools = toolRegistry.bind({
        changes,
        instances: instanceRegistry,
    });
    const toolProvider = new ToolCallCodeObjectProvider({
        endpoint,
        toolRegistry,
    });
    const code = new CodeService({
        endpoint,
        instances: instanceRegistry,
        providers: [toolProvider],
    });
    const uninstall = installCodeTools(
        code,
        instanceRegistry,
        changes,
        toolRegistry,
        undefined,
        undefined,
        objectCore,
    );

    try {
        const cfgBefore = code.larkGrammar();
        assert.match(cfgBefore, /"file"/u);

        // Execute stateless code_eval via the real ToolCallRegistryState execute hook.
        const statelessId = statelessContextIdForInstance(UUID_A);
        assert.equal(objectCore.registry.getContext(statelessId), undefined);
        assert.ok(registeredExecute, "installCodeTools should register code_eval execute hook");
        const result = await registeredExecute(
            "call-stateless",
            {
                source: "return 40 + 2;",
                workspace: "/ws-solo",
            },
            {
                context: {
                    contextMode: "stateless",
                    ctxId: "",
                    instance: "solo-entry",
                },
            },
        );
        assert.ok(result);
        assert.equal(objectCore.registry.getContext(statelessId)?.stateless, true);

        // Detach the sole Worker -> discovery hides `file` while Lark CFG stays byte-identical.
        activeInstances = [];
        for (const listener of instanceChangeListeners) listener();
        assert.equal(code.larkGrammar(), cfgBefore);
        assert.deepEqual(
            code.describe(
                { instance: "solo-entry" },
                {
                    audience: "model",
                    instance: "solo-entry",
                    localOwner: false,
                    requestId: "req-detached",
                },
            ).namespaces,
            [],
        );

        // Deleting entry instance from ObjectCore cleans up its stateless-ctx.
        objectCore.registry.removeInstance(UUID_A);
        assert.equal(objectCore.registry.getContext(statelessId), undefined);
    } finally {
        uninstall();
        unbindTools();
        endpoint.close();
    }
});

test("delegated create rejects array-wildcard, whitespace-padded, and malformed security.control.instances across Code Mode, CLI Broker, and Sandbox", async (t) => {
    const endpoint = new Endpoint({ host: "entry-wildcard-guard" });
    const brokerRpc = new Rpc(endpoint.bind("tool"), {
        listCalls: async () => [
            {
                callId: "call-guard",
                ctxId: "ctx-guard",
                source: "mcp",
                status: "running",
                toolName: "bash_run",
                workspace: "/ws-entry",
            },
        ],
    });
    t.after(() => {
        brokerRpc.close();
        endpoint.close();
    });

    const cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({
            id: UUID_A,
            name: "entry-wildcard-guard",
            provider: "local",
            security: {
                // Wildcard remote -> implicit default control.instances is ONLY ["create"].
                remote: ["*"],
            },
        }),
    );
    const created: string[] = [];
    const provider = new ControlNativeCodeObjectProvider({
        config: () => cfg,
        endpoint,
        instanceCreate: {
            createInstance: async (draft: unknown) => {
                created.push(`code:${(draft as { name?: string }).name ?? ""}`);
                return { ok: true };
            },
            getSchema: () => ({}),
            validateDraft: () => ({}),
        } as never,
        instances: new InstanceRegistry([]),
    });

    const opened: Array<(req: {
        argv: readonly string[];
        ctxId: string;
        parentCallId: string;
        sessionId: string;
        workspace: string;
    }) => void> = [];
    const completions: Array<{ exitCode: number; sessionId: string }> = [];
    const entryInstance = {
        commandSessions: {
            complete: async (payload: { exitCode: number; sessionId: string }) => {
                completions.push(payload);
            },
            onClose: () => () => {},
            onOpen: (fn: (req: {
                argv: readonly string[];
                ctxId: string;
                parentCallId: string;
                sessionId: string;
                workspace: string;
            }) => void) => {
                opened.push(fn);
                return () => {};
            },
            output: async () => {},
        },
        config: {
            controlInstances: ["create"],
            id: UUID_A,
            mcpEnabled: true,
            modelExtensions: ["instance"],
            name: "entry-wildcard-guard",
            remoteAcl: ["*"],
        },
    } as unknown as Instance;
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command() {
                created.push("broker:created");
                return { kind: "text", text: "ok" };
            },
            list: () => [{ extensionId: "instance", id: "instance" }],
        } as never,
        configuredInstances: () => cfg.instances,
        contexts: {
            environment: {} as never,
            registry: {
                getEntryInstance: () => "entry-wildcard-guard",
                validateForInstance: async () => ({
                    environments: [
                        { instance: "entry-wildcard-guard", workspace: "/ws-entry" },
                    ],
                }),
            },
        } as never,
        endpoint,
        instances: new InstanceRegistry([entryInstance]),
    });
    t.after(() => broker.close());

    const dispatcher = new SandboxCapabilityDispatcher({
        instanceManage: {
            create: async () => {
                created.push("sandbox:created");
                return { ok: true };
            },
            createSchema: async () => ({}),
            delete: async () => {},
            disable: async () => {},
            enable: async () => {},
            start: async () => ({}),
            stop: async () => ({}),
            validateCreate: async () => ({}),
        } as never,
        resolveInvocationToken: () => ({
            aborted: false,
            scope: {
                entryInstance: "entry-wildcard-guard",
                instance: "entry-wildcard-guard",
                localOwner: false,
            },
        }),
        resolveInstancePolicy: () => ({
            controlInstances: ["create"],
            remoteAcl: ["*"],
        }),
    } as never);

    const bypassDrafts: Array<Record<string, unknown>> = [
        { name: "esc-array-star", provider: "local", security: { control: { instances: ["*"] } } },
        { name: "esc-mixed-star", provider: "local", security: { control: { instances: ["create", "*"] } } },
        { name: "esc-space-star", provider: "local", security: { control: { instances: " * " } } },
        { name: "esc-space-delete", provider: "local", security: { control: { instances: [" delete "] } } },
        { name: "esc-malformed", provider: "local", security: { control: { instances: 123 } } },
        { name: "esc-remote-space-star", provider: "local", security: { remote: " * " } },
    ];

    // Verify rejection BOTH with default ["create"] AND with full admin permissions ("*").
    const fullAdminPolicy = [
        "create",
        "delete",
        "disable",
        "enable",
        "rename",
        "update",
    ] as const;
    for (const fullAdmin of [false, true]) {
        cfg.instances[0] = normalizeConfigInstanceDraft({
            id: UUID_A,
            name: "entry-wildcard-guard",
            provider: "local",
            security: {
                ...(fullAdmin ? { control: { instances: "*" } } : {}),
                remote: ["*"],
            },
        });
        (entryInstance.config as { controlInstances: readonly string[] }).controlInstances =
            fullAdmin ? [...fullAdminPolicy] : ["create"];
        const activeDispatcher = fullAdmin
            ? new SandboxCapabilityDispatcher({
                  instanceManage: {
                      create: async () => {
                          created.push("sandbox:created");
                          return { ok: true };
                      },
                      createSchema: async () => ({}),
                      delete: async () => {},
                      disable: async () => {},
                      enable: async () => {},
                      start: async () => ({}),
                      stop: async () => ({}),
                      validateCreate: async () => ({}),
                  } as never,
                  resolveInvocationToken: () => ({
                      aborted: false,
                      scope: {
                          entryInstance: "entry-wildcard-guard",
                          instance: "entry-wildcard-guard",
                          localOwner: false,
                      },
                  }),
                  resolveInstancePolicy: () => ({
                      controlInstances: [...fullAdminPolicy],
                      remoteAcl: ["*"],
                  }),
              } as never)
            : dispatcher;

        for (const [idx, draft] of bypassDrafts.entries()) {
            const completionIndex = completions.length;
            // 1. Code Mode
            await assert.rejects(
                () =>
                    provider.invoke(
                        "instance",
                        "create",
                        draft as never,
                        {
                            audience: "model",
                            autoRemote: true,
                            ctxId: "ctx-guard",
                            entryInstance: "entry-wildcard-guard",
                            instance: "entry-wildcard-guard",
                            localOwner: false,
                            parentCallId: `code-guard-${fullAdmin ? "full" : "min"}-${idx}`,
                            requestId: `req-guard-${fullAdmin ? "full" : "min"}-${idx}`,
                            signal: new AbortController().signal,
                            workspace: "/ws-entry",
                        },
                    ),
                /security\.control\.instances|must be|cannot exceed|whitespace/iu,
            );

            // 2. CLI Model Broker
            opened[0]!({
                argv: ["instance", "create", JSON.stringify(draft)],
                ctxId: "ctx-guard",
                parentCallId: "call-guard",
                sessionId: `sess-guard-${fullAdmin ? "full" : "min"}-${idx}`,
                workspace: "/ws-entry",
            });
            await new Promise<void>((resolve) => setTimeout(resolve, 20));
            assert.equal(completions[completionIndex]?.exitCode, 1);

            // 3. Sandbox CapabilityDispatcher
            await assert.rejects(
                () =>
                    activeDispatcher.dispatch(
                        `cap-guard-${fullAdmin ? "full" : "min"}-${idx}`,
                        "instanceManage.create",
                        { draft: draft as never },
                        new AbortController().signal,
                        "tok-guard",
                    ),
                /security\.control\.instances|must be|cannot exceed|whitespace/iu,
            );
        }
    }
    assert.deepEqual(created, []);
});

test("manual mode (autoRemote=false) remote handle succeeds on first and repeated calls, then revokes on detach, mask, or ACL tightening", async (t) => {
    const dir = await createTestTempDirectory("ocap-manual-handle");
    let entryAcl: readonly string[] = ["box-b"];
    const ctxRegistry = new ContextRegistry({
        filePath: join(dir, "contexts.json"),
        remoteAcl: (instance) => (instance === "box-a" ? entryAcl : []),
    });
    const endpoint = new Endpoint({ host: "manual-control" });
    t.after(async () => {
        ctxRegistry.close();
        endpoint.close();
        await rm(dir, { force: true, recursive: true });
    });
    await ctxRegistry.initialize();

    const ctxRecord = await ctxRegistry.create({
        autoRemote: false,
        environments: [
            {
                instance: "box-a",
                temporaryDirectory: "/tmp/a",
                workspace: "/ws-a",
            },
        ],
        principal: "agent-manual",
    });
    await ctxRegistry.attachEnvironment(ctxRecord.ctxId, {
        instance: "box-b",
        temporaryDirectory: "/tmp/b",
        workspace: "/ws-b",
    });
    const refB = await ctxRegistry.referenceInstance(ctxRecord.ctxId, "box-b");
    assert.ok(refB?.handle);
    const refBHandle = refB.handle;

    const boxA = {
        config: {
            get remoteAcl() {
                return entryAcl;
            },
            mcpEnabled: true,
            name: "box-a",
        },
    } as unknown as Instance;
    const boxB = {
        config: {
            mcpEnabled: true,
            name: "box-b",
            remoteAcl: [],
        },
        retire: async () => {},
    } as unknown as Instance;
    const cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({
            enabled: true,
            id: UUID_A,
            name: "box-a",
            provider: "local",
            security: { remote: ["box-b"] },
        }),
        normalizeConfigInstanceDraft({
            enabled: true,
            id: UUID_B,
            name: "box-b",
            provider: "local",
        }),
    );
    const instances = new InstanceRegistry([boxA, boxB]);
    const contextsApi = {
        environment: {} as never,
        registry: ctxRegistry,
    } as never;

    let pingCount = 0;
    const sessionDescriptor: CodeObjectDescriptor = {
        callable: true,
        extensionId: "session",
        handleMethods: [
            {
                audiences: ["native", "model"],
                inputSchema: { type: "object" },
                name: "ping",
                summary: "Ping open handle.",
            },
        ],
        id: "session",
        methods: [
            {
                audiences: ["native", "model"],
                inputSchema: {
                    properties: {
                        mode: {
                            enum: ["detach", "disableTarget", "mask", "tightenAcl"],
                            type: "string",
                        },
                    },
                    required: ["mode"],
                    type: "object",
                },
                name: "mutate",
                summary: "Trigger lifecycle transition.",
            },
        ],
        scopeLevel: "instance",
        summary: "Manual session handle",
    };
    const provider: CodeObjectProvider = {
        closeHandle: async () => {},
        describe: () => [sessionDescriptor],
        describeGlobal: () => [sessionDescriptor],
        invoke: async (_ns, method, input) => {
            if (method === "mutate") {
                const mode = (input as { mode?: string }).mode;
                if (mode === "detach") {
                    await ctxRegistry.detachEnvironment(ctxRecord.ctxId, "box-b");
                    return { ok: true };
                }
                if (mode === "disableTarget") {
                    // Simulate runtime disable/stop while Context environment stays attached.
                    await instances.remove("box-b");
                    cfg.instances[1] = normalizeConfigInstanceDraft({
                        enabled: false,
                        id: UUID_B,
                        name: "box-b",
                        provider: "local",
                    });
                    return { ok: true };
                }
                if (mode === "mask") {
                    await ctxRegistry.maskRemoteInstance(ctxRecord.ctxId, refBHandle);
                    return { ok: true };
                }
                if (mode === "tightenAcl") {
                    entryAcl = [];
                    return { ok: true };
                }
            }
            return { ok: false };
        },
        invokeHandle: async () => {
            pingCount += 1;
            return { pingCount };
        },
        openHandle: async () => "h-manual-1",
        owns: (id) => id === "session",
    };
    const nativeProvider = new ControlNativeCodeObjectProvider({
        config: () => cfg,
        contexts: contextsApi,
        endpoint,
        instances,
    });
    const code = new CodeService({
        config: () => cfg,
        contexts: contextsApi,
        endpoint,
        instances,
        providers: [provider, nativeProvider],
    });
    const principal = {
        allowedExtensions: ["instance", "session"],
        audience: "model" as const,
        autoRemote: false,
        ctxId: ctxRecord.ctxId,
        instance: "box-a",
        localOwner: false,
        requestId: "req-manual-handle",
        workspace: "/ws-a",
    };

    // 1. First and repeated calls on a manual-mode remote handle succeed cleanly.
    const ok = await code.eval(
        {
            source: `
                const h = await devshell.instance({ handle: ${JSON.stringify(refB.handle)} }).session("default");
                const r1 = await h.ping();
                const r2 = await h.ping();
                return [r1.pingCount, r2.pingCount];
            `,
        },
        { principal },
    );
    assert.deepEqual(ok.value, [1, 2]);

    // 2. Detaching box-b mid-session revokes the already-opened manual-mode handle.
    await assert.rejects(
        code.eval(
            {
                source: `
                    const h = await devshell.instance({ handle: ${JSON.stringify(refB.handle)} }).session("default");
                    await h.ping();
                    await devshell.session.mutate({ mode: "detach" });
                    await h.ping();
                `,
            },
            { principal },
        ),
        /No workspace is attached/u,
    );
    assert.equal(pingCount, 3);

    // Re-attach, then 3. Tightening ACL mid-session revokes the manual-mode handle.
    await ctxRegistry.attachEnvironment(ctxRecord.ctxId, {
        instance: "box-b",
        temporaryDirectory: "/tmp/b",
        workspace: "/ws-b",
    });
    await assert.rejects(
        code.eval(
            {
                source: `
                    const h = await devshell.instance({ handle: ${JSON.stringify(refB.handle)} }).session("default");
                    await h.ping();
                    await devshell.session.mutate({ mode: "tightenAcl" });
                    await h.ping();
                `,
            },
            { principal },
        ),
        /not accessible from box-a/u,
    );
    assert.equal(pingCount, 4);

    // Restore ACL, then 4. Disabling & removing runtime instance mid-session (while Context env remains attached) revokes the handle.
    entryAcl = ["box-b"];
    await assert.rejects(
        code.eval(
            {
                source: `
                    const h = await devshell.instance({ handle: ${JSON.stringify(refB.handle)} }).session("default");
                    await h.ping();
                    await devshell.session.mutate({ mode: "disableTarget" });
                    await h.ping();
                `,
            },
            { principal },
        ),
        /Instance box-b is unavailable/u,
    );
    assert.equal(pingCount, 5);

    // Re-enable target runtime instance, then 5. Masking mid-session revokes the manual-mode handle.
    instances.add(boxB);
    cfg.instances[1] = normalizeConfigInstanceDraft({
        enabled: true,
        id: UUID_B,
        name: "box-b",
        provider: "local",
    });
    await assert.rejects(
        code.eval(
            {
                source: `
                    const h = await devshell.instance({ handle: ${JSON.stringify(refB.handle)} }).session("default");
                    await h.ping();
                    await devshell.session.mutate({ mode: "mask" });
                    await h.ping();
                `,
            },
            { principal },
        ),
        /masked/iu,
    );
    assert.equal(pingCount, 6);
});

test("masking an unattached remote instance fires ContextRegistry changes into ObjectCore synchronously, and discarded stateful ctxId fails closed", async (t) => {
    const dir = await createTestTempDirectory("ocap-unattached-mask-sync");
    const ctxRegistry = new ContextRegistry({
        filePath: join(dir, "contexts.json"),
        remoteAcl: (instance) => (instance === "box-a" ? ["box-b", "box-c"] : []),
    });
    const endpoint = new Endpoint({ host: "sync-control" });
    t.after(async () => {
        ctxRegistry.close();
        endpoint.close();
        await rm(dir, { force: true, recursive: true });
    });
    await ctxRegistry.initialize();

    const objectCore = createObjectCore();
    registerBuiltInObjectCoreDefinitions(objectCore);
    objectCore.registry.registerDefinition(FILE_DEF);
    const UUID_C = "33333333-3333-4333-8333-333333333333";
    syncObjectCoreInstances(objectCore, [
        {
            controlInstances: ["create"],
            enabled: true,
            id: UUID_A,
            name: "box-a",
            provider: "local",
            remoteAcl: ["box-b", "box-c"],
            status: "active",
        },
        {
            enabled: true,
            id: UUID_B,
            name: "box-b",
            provider: "ssh",
            remoteAcl: [],
            status: "active",
        },
        {
            enabled: true,
            id: UUID_C,
            name: "box-c",
            provider: "ssh",
            remoteAcl: [],
            status: "active",
        },
    ]);
    objectCore.registry.upsertCapability({
        capabilityId: "file",
        definitionId: "file",
        instanceId: UUID_C,
    });
    objectCore.registry.ensureStatelessContext(UUID_A);

    let syncEvents = 0;
    const unsub = ctxRegistry.changes.onChange(() => {
        syncEvents += 1;
        syncObjectCoreContexts(
            objectCore,
            ctxRegistry.snapshotObjectCoreContexts(),
        );
    });
    t.after(unsub);

    const ctxRecord = await ctxRegistry.create({
        autoRemote: true,
        environments: [
            {
                instance: "box-a",
                temporaryDirectory: "/tmp/a",
                workspace: "/ws-a",
            },
        ],
        principal: "agent-sync",
    });
    const p = contextPrincipal(ctxRecord.ctxId, UUID_A, "box-a");
    assert.equal(
        objectCore.dispatcher.explain(p, "/instances/box-c/file", "read").allowed,
        true,
    );

    // Mask box-c WITHOUT ever attaching an environment for box-c.
    const refC = await ctxRegistry.referenceInstance(ctxRecord.ctxId, "box-c");
    assert.ok(refC?.handle);
    const eventsBeforeMask = syncEvents;
    await ctxRegistry.maskRemoteInstance(ctxRecord.ctxId, refC.handle);

    // Must immediately increment change notifications and synchronously mask in ObjectCore.
    assert.ok(syncEvents > eventsBeforeMask, "maskRemoteInstance must emit ContextRegistry change");
    assert.equal(
        objectCore.dispatcher.explain(p, "/instances/box-c/file", "read").allowed,
        false,
    );

    // Discard stateful ctx -> explicit ctxId MUST fail closed (never fall back to active stateless-ctx).
    await ctxRegistry.discard(ctxRecord.ctxId);
    assert.equal(objectCore.registry.getContext(ctxRecord.ctxId), undefined);

    const cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({
            id: UUID_A,
            name: "box-a",
            provider: "local",
            security: {
                control: { instances: ["create"] },
                remote: ["box-b", "box-c"],
            },
        }),
    );
    const nativeProvider = new ControlNativeCodeObjectProvider({
        config: () => cfg,
        endpoint,
        instanceCreate: {
            createInstance: async () => ({ ok: true }),
            getSchema: () => ({}),
            validateDraft: () => ({}),
        } as never,
        instances: new InstanceRegistry([]),
        objectCore,
    });
    await assert.rejects(
        () =>
            nativeProvider.invoke(
                "instance",
                "create",
                {
                    name: "should-not-create",
                    provider: "local",
                    security: { control: { instances: [] }, remote: ["box-b"] },
                },
                {
                    audience: "model",
                    autoRemote: true,
                    ctxId: ctxRecord.ctxId,
                    entryInstance: "box-a",
                    instance: "box-a",
                    localOwner: false,
                    parentCallId: "discarded-ctx-create",
                    requestId: "req-discarded",
                    signal: new AbortController().signal,
                    workspace: "/ws-a",
                },
            ),
        (err: unknown) =>
            typeof err === "object" &&
            err !== null &&
            (err as { code?: string }).code === controlErrorCodes.ownerAccessDenied,
    );
});

test("TargetResolver.entryRemoteAcl fails closed on disabled or deleted entry instances", () => {
    const cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({
            enabled: false,
            name: "disabled-entry",
            provider: "local",
            security: { remote: ["*"] },
        }),
        normalizeConfigInstanceDraft({
            enabled: true,
            name: "running-entry",
            provider: "local",
            security: { remote: ["peer-a"] },
        }),
    );
    const running = {
        config: { mcpEnabled: true, name: "running-entry", remoteAcl: ["peer-a"] },
    } as unknown as Instance;
    const resolver = new TargetResolver({
        config: () => cfg,
        instances: new InstanceRegistry([running]),
    });

    assert.deepEqual(resolver.entryRemoteAcl("running-entry"), ["peer-a"]);
    assert.deepEqual(resolver.entryRemoteAcl("disabled-entry"), []);
    assert.deepEqual(resolver.entryRemoteAcl("deleted-entry"), []);
    assert.equal(resolver.isRemoteAllowed("disabled-entry", "peer-a"), false);
    assert.equal(resolver.isRemoteAllowed("deleted-entry", "peer-a"), false);
});

test("ModelCommandBroker preserves immutable entryInstance after entry environment detach and fails closed when entry is absent", async (t) => {
    const dir = await createTestTempDirectory("ocap-broker-immutable-entry");
    const ctxRegistry = new ContextRegistry({
        filePath: join(dir, "contexts.json"),
        remoteAcl: (instance) => (instance === "box-a" ? ["box-b"] : []),
    });
    const endpoint = new Endpoint({ host: "box-b" });
    const rpc = new Rpc(endpoint.bind("tool"), {
        listCalls: async () => [
            {
                callId: "call-detach",
                ctxId: ctxRecord.ctxId,
                source: "mcp",
                status: "running",
                toolName: "bash_run",
                workspace: "/ws-b",
            },
        ],
    });
    t.after(async () => {
        ctxRegistry.close();
        rpc.close();
        endpoint.close();
        await rm(dir, { force: true, recursive: true });
    });
    await ctxRegistry.initialize();

    const ctxRecord = await ctxRegistry.create({
        autoRemote: true,
        environments: [
            {
                instance: "box-a",
                temporaryDirectory: "/tmp/a",
                workspace: "/ws-a",
            },
        ],
        principal: "agent-detach",
    });
    await ctxRegistry.attachEnvironment(ctxRecord.ctxId, {
        instance: "box-b",
        temporaryDirectory: "/tmp/b",
        workspace: "/ws-b",
    });
    // Detach original entry environment box-a -> environments[0] becomes box-b,
    // while immutable getEntryInstance(ctxId) MUST stay box-a.
    await ctxRegistry.detachEnvironment(ctxRecord.ctxId, "box-a");
    assert.equal(ctxRegistry.getEntryInstance(ctxRecord.ctxId), "box-a");

    const opened: Array<(req: {
        argv: readonly string[];
        ctxId: string;
        parentCallId: string;
        sessionId: string;
        workspace: string;
    }) => void> = [];
    const completions: Array<{ exitCode: number; sessionId: string }> = [];
    const seenEntries: Array<string | undefined> = [];

    const boxA = {
        commandSessions: {
            complete: async () => {},
            onClose: () => () => {},
            onOpen: () => () => {},
            output: async () => {},
        },
        config: {
            controlInstances: [],
            mcpEnabled: true,
            modelExtensions: ["instance"],
            name: "box-a",
            remoteAcl: ["box-b"],
        },
    } as unknown as Instance;
    const boxB = {
        commandSessions: {
            complete: async (payload: { exitCode: number; sessionId: string }) => {
                completions.push(payload);
            },
            onClose: () => () => {},
            onOpen: (fn: (req: {
                argv: readonly string[];
                ctxId: string;
                parentCallId: string;
                sessionId: string;
                workspace: string;
            }) => void) => {
                opened.push(fn);
                return () => {};
            },
            output: async () => {},
        },
        config: {
            // box-b has wide controlInstances, which MUST NOT leak when entry is box-a!
            controlInstances: ["create", "delete"],
            mcpEnabled: true,
            modelExtensions: ["instance"],
            name: "box-b",
            remoteAcl: ["*"],
        },
    } as unknown as Instance;

    let activeInstances: Instance[] = [boxA, boxB];
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command(_id: string, _argv: readonly string[], invocation: { entryInstance?: string }) {
                seenEntries.push(invocation.entryInstance);
                return { kind: "text", text: "ok" };
            },
            list: () => [{ extensionId: "instance", id: "instance" }],
        } as never,
        contexts: { environment: {} as never, registry: ctxRegistry } as never,
        endpoint,
        instances: { list: () => activeInstances },
    });
    t.after(() => broker.close());

    // 1. Even after box-a detached, broker sees entryInstance = "box-a" and blocks box-b's ["create"] escalation.
    opened[0]!({
        argv: ["instance", "list"],
        ctxId: ctxRecord.ctxId,
        parentCallId: "call-detach",
        sessionId: "sess-list",
        workspace: "/ws-b",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    assert.equal(completions[0]?.exitCode, 0);
    assert.deepEqual(seenEntries, ["box-a"]);

    opened[0]!({
        argv: ["instance", "create", JSON.stringify({ name: "x", provider: "local" })],
        ctxId: ctxRecord.ctxId,
        parentCallId: "call-detach",
        sessionId: "sess-create-blocked",
        workspace: "/ws-b",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    assert.equal(completions[1]?.exitCode, 1);

    // 2. When box-a stops/disables (absent from activeInstances), broker fails closed instead of falling back to box-b.
    activeInstances = [boxB];
    opened[0]!({
        argv: ["instance", "delete", "box-b"],
        ctxId: ctxRecord.ctxId,
        parentCallId: "call-detach",
        sessionId: "sess-entry-stopped",
        workspace: "/ws-b",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    assert.equal(completions[2]?.exitCode, 1);

    // 3. When authoritative getEntryInstance returns undefined for a stateful Context,
    // broker fails closed instead of falling back to environments[0] or hop target box-b.
    const brokerMissingEntry = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command() {
                seenEntries.push("SHOULD-NOT-RUN");
                return { kind: "text", text: "ok" };
            },
            list: () => [{ extensionId: "instance", id: "instance" }],
        } as never,
        contexts: {
            environment: {} as never,
            registry: {
                getEntryInstance: () => undefined,
                validateForInstance: async () => ({
                    environments: [{ instance: "box-b", workspace: "/ws-b" }],
                }),
            },
        } as never,
        endpoint,
        instances: { list: () => [boxB] },
    });
    t.after(() => brokerMissingEntry.close());
    opened[1]!({
        argv: ["instance", "list"],
        ctxId: ctxRecord.ctxId,
        parentCallId: "call-detach",
        sessionId: "sess-missing-authoritative-entry",
        workspace: "/ws-b",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    assert.equal(completions[3]?.exitCode, 1);
    assert.deepEqual(seenEntries, ["box-a"]);
});

test("syncObjectCoreInstances handles same-name different-UUID swap and live runtime status in one snapshot", () => {
    const core = createObjectCore();
    registerBuiltInObjectCoreDefinitions(core);

    const cfg1 = createDefaultControlConfig();
    cfg1.instances.push(
        normalizeConfigInstanceDraft({
            enabled: true,
            id: UUID_A,
            name: "box-a",
            provider: "local",
        }),
        normalizeConfigInstanceDraft({
            enabled: true,
            id: UUID_B,
            name: "box-b",
            provider: "ssh",
            ssh: { command: "ssh box-b" },
        }),
    );
    const liveNames = new Set<string>(["box-a"]);
    syncObjectCoreConfiguredInstances(
        core,
        cfg1.instances,
        (instance) => resolveInstanceControlPermissions(instance.security),
        (instance) =>
            !instance.enabled
                ? "disabled"
                : liveNames.has(instance.name)
                  ? "active"
                  : "stopped",
    );
    assert.equal(core.registry.getInstanceById(UUID_A)?.status, "active");
    assert.equal(core.registry.getInstanceById(UUID_B)?.status, "stopped");

    // Single-snapshot replacement: UUID_B_RECREATED takes name "box-a" while UUID_A is removed,
    // and UUID_B becomes disabled.
    const cfg2 = createDefaultControlConfig();
    cfg2.instances.push(
        normalizeConfigInstanceDraft({
            enabled: true,
            id: UUID_B_RECREATED,
            name: "box-a",
            provider: "local",
        }),
        normalizeConfigInstanceDraft({
            enabled: false,
            id: UUID_B,
            name: "box-b",
            provider: "ssh",
            ssh: { command: "ssh box-b" },
        }),
    );
    syncObjectCoreConfiguredInstances(
        core,
        cfg2.instances,
        (instance) => resolveInstanceControlPermissions(instance.security),
        (instance) =>
            !instance.enabled
                ? "disabled"
                : liveNames.has(instance.name)
                  ? "active"
                  : "stopped",
    );
    assert.equal(core.registry.getInstanceById(UUID_A), undefined);
    assert.equal(core.registry.getInstanceByName("box-a")?.id, UUID_B_RECREATED);
    assert.equal(core.registry.getInstanceById(UUID_B_RECREATED)?.status, "active");
    assert.equal(core.registry.getInstanceById(UUID_B)?.status, "disabled");
});

test("real InstanceToolCatalog + ToolCallRegistryState drops disposed Control tools while keeping Worker tools across disconnect", () => {
    const toolCatalog = new InstanceToolCatalog();
    const workerReg = toolCatalog.register([
        {
            description: "Read file.",
            group: "file",
            inputSchema: { type: "object" },
            name: "file_read",
            outputSchema: { type: "object" },
            requiredCapabilities: [],
        },
    ]);
    const toolRegistry = new ToolCallRegistryState();
    const endpoint = new Endpoint({ host: "real-catalog" });
    const workerInstance = {
        config: { id: UUID_A, mcpEnabled: true, name: "real-catalog", remoteAcl: [] },
        toolCallHooks: {
            registerContributor: () => () => {},
            registerExecute: () => () => {},
            registerReview: () => () => {},
        },
        toolDefinitions: toolCatalog,
    } as unknown as Instance;
    const unbind = toolRegistry.bind({
        changes: { onChange: () => () => {} },
        instances: {
            get: (name: string) =>
                name === "real-catalog" ? workerInstance : undefined,
            list: () => [workerInstance],
            onAdding: () => () => {},
        } as unknown as InstanceRegistry,
    });
    const provider = new ToolCallCodeObjectProvider({ endpoint, toolRegistry });
    const code = new CodeService({ endpoint, providers: [provider] });

    try {
        // Register a dynamic Control tool, then dispose it -> MUST disappear from listAll() and Lark CFG.
        const dynamicControlReg = toolRegistry.register("real-catalog", [
            {
                description: "Temporary control tool.",
                group: "sample",
                inputSchema: { type: "object" },
                name: "sample_read",
                outputSchema: { type: "object" },
                requiredCapabilities: [],
            },
        ]);
        assert.ok(
            toolRegistry.listAll().some((entry) => entry.definition.name === "sample_read"),
        );
        assert.match(code.larkGrammar(), /"sample"/u);

        dynamicControlReg.dispose();
        assert.equal(
            toolRegistry.listAll().some((entry) => entry.definition.name === "sample_read"),
            false,
        );
        assert.doesNotMatch(code.larkGrammar(), /"sample"/u);

        // Now disconnect the Worker (workerReg.replace([])) -> Worker-owned file_read MUST remain in listAll() & Lark CFG!
        const cfgWithWorker = code.larkGrammar();
        assert.match(cfgWithWorker, /"file"/u);
        workerReg.replace([]);
        assert.ok(
            toolRegistry.listAll().some((entry) => entry.definition.name === "file_read"),
        );
        assert.equal(code.larkGrammar(), cfgWithWorker);
    } finally {
        unbind();
        endpoint.close();
    }
});
