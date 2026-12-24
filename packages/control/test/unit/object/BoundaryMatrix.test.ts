import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Instance } from "@portable-devshell/core";
import {
    compileCapabilityToObjectDefinition,
    defineCapabilityObject,
    objects as capabilityObjects,
} from "@portable-devshell/extension/capability";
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
import type { CodeObjectDescriptor, CodeObjectProvider } from "../../../src/object/Api.ts";
import { installCodeTools } from "../../../src/object/Public.ts";
import {
    createControlCodeObjectProvider,
    createObjectCoreCapabilityProvider,
    syncWorkerCapabilities,
} from "../../../src/object/route/Providers.ts";
import { CodeService } from "../../../src/object/sandbox/Eval.ts";
import { createCodeTargetRouting } from "../../../src/object/sandbox/TargetRouting.ts";
import { ContextRegistry } from "../../../src/context/registry/index.ts";
import { ModelCommandBroker } from "../../../src/extension/api/point/cli/command/Broker.ts";
import { SandboxCapabilityDispatcher } from "../../../src/extension/sandbox/bridge/CapabilityDispatcher.ts";
import { InstanceRegistry } from "../../../src/instance/Registry.ts";
import type { ObjectRegistry, Principal } from "../../../src/object/Api.js";
import {
    createObjectCore,
    ownerPrincipalFromControlSubject,
    statelessContextIdForInstance,
} from "../../../src/object/Public.ts";
import { ToolCallRegistryState } from "../../../src/toolcall/Registry.ts";
import {
    BASE_DEFS,
    DENIED,
    NOT_FOUND,
    OWNER,
    UUID_A,
    UUID_B,
    UUID_B_NEW,
    UUID_C,
    createBrokerInstance,
    createSeededCore,
    hasCode,
    modelInContext,
    syncTestInstanceCaps,
    syncTestInstances,
    upsertBox,
} from "./ObjectTestHarness.js";

function mountTestInstancesControl(core: ReturnType<typeof createObjectCore>) {
    core.registry.registerDefinition({
        id: "control.instances",
        kind: "control",
        methods: [
            { mutating: true, name: "create", visibility: "caller" },
            { mutating: true, name: "delete", visibility: "caller" },
            { mutating: true, name: "disable", visibility: "caller" },
            { mutating: true, name: "enable", visibility: "caller" },
            { name: "list", visibility: "caller" },
            { mutating: true, name: "update", visibility: "caller" },
        ],
        scope: "control",
    });
    core.registry.upsertControlObject("/instances", "control.instances");
    core.dispatcher.registerHandler("control.instances", (_handle, method) => ({
        controlMethod: method,
    }));
}

async function createTempCtxRegistry(
    t: TestContext,
    prefix: string,
    opts: {
        now?: () => number;
        objectRegistry?: ObjectRegistry;
        remoteAcl?: (i: string) => readonly string[];
        ttlMs?: number;
    } = {},
) {
    const dir = await createTestTempDirectory(prefix),
        filePath = join(dir, "contexts.json");
    const registry = new ContextRegistry({
        filePath,
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.objectRegistry ? { objectRegistry: opts.objectRegistry } : {}),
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
function bindRunningToolCall(t: TestContext, host: string, call: Record<string, unknown>) {
    const endpoint = new Endpoint({ host }),
        rpc = new Rpc(endpoint.bind("tool"), { listCalls: async () => [call] });
    t.after(() => {
        rpc.close();
        endpoint.close();
    });
    return endpoint;
}
const makeToolDef = (name: string, group: string, description: string): ToolDefinition => ({
    description,
    group,
    inputSchema: { type: "object" },
    name,
    outputSchema: { type: "object" },
    requiredCapabilities: [],
});

async function setupHandleRevalHarness(t: TestContext, autoRemote: boolean) {
    let entryAcl: readonly string[] = ["box-b"],
        pingCount = 0;
    const { registry: ctxRegistry } = await createTempCtxRegistry(
        t,
        autoRemote ? "ocap-reval" : "ocap-manual",
        { remoteAcl: (i) => (i === "box-a" ? entryAcl : []) },
    );
    const endpoint = new Endpoint({ host: autoRemote ? "reval-control" : "manual-control" });
    t.after(() => endpoint.close());
    const ctxRecord = await ctxRegistry.create({
        autoRemote,
        environments: [{ instance: "box-a", temporaryDirectory: "/tmp/a", workspace: "/ws-a" }],
        principal: "agent-reval",
    });
    await ctxRegistry.attachEnvironment(ctxRecord.ctxId, {
        instance: "box-b",
        temporaryDirectory: "/tmp/b",
        workspace: "/ws-b",
    });
    const refB = await ctxRegistry.referenceInstance(ctxRecord.ctxId, "box-b");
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
        config: { mcpEnabled: true, name: "box-b", remoteAcl: [] },
        retire: async () => {},
    } as unknown as Instance;
    const instances = new InstanceRegistry([boxA, boxB]),
        cfg = createDefaultControlConfig();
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
    const contextsApi = {
        environment: autoRemote
            ? { attachRemoteEnvironment: async () => ({ instance: "box-b", workspace: "/ws-b" }) }
            : {},
        registry: ctxRegistry,
    } as never;
    const desc: CodeObjectDescriptor = {
        callable: true,
        extensionId: "session",
        id: "session",
        scopeLevel: "instance",
        summary: "Session",
        handleMethods: [
            {
                audiences: ["native", "model"],
                inputSchema: { type: "object" },
                name: "ping",
                summary: "Ping.",
            },
        ],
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
                summary: "Mutate.",
            },
        ],
    };
    const provider: CodeObjectProvider = {
        describe: () => [desc],
        describeGlobal: () => [desc],
        openHandle: async () => ({
            close: async () => {},
            invoke: async () => ({ pingCount: ++pingCount }),
        }),
        invoke: async (_ns, method, input) => {
            if (method !== "mutate") return { ok: false };
            const mode = (input as { mode?: string }).mode;
            if (mode === "detach") await ctxRegistry.detachEnvironment(ctxRecord.ctxId, "box-b");
            else if (mode === "disableTarget") {
                await instances.remove("box-b");
                cfg.instances[1] = normalizeConfigInstanceDraft({
                    enabled: false,
                    id: UUID_B,
                    name: "box-b",
                    provider: "local",
                });
            } else if (mode === "mask")
                await ctxRegistry.maskRemoteInstance(
                    ctxRecord.ctxId,
                    (await ctxRegistry.referenceInstance(ctxRecord.ctxId, "box-b"))!.handle!,
                );
            else if (mode === "tightenAcl") entryAcl = [];
            return { ok: true };
        },
    };
    const code = new CodeService({
        config: () => cfg,
        contexts: contextsApi,
        endpoint,
        instances,
        providers: [
            provider,
            createControlCodeObjectProvider({
                config: () => cfg,
                contexts: contextsApi,
                endpoint,
                instances,
            }),
        ],
    });
    const principal = {
        allowedExtensions: ["instance", "session"],
        audience: "model" as const,
        autoRemote,
        ctxId: ctxRecord.ctxId,
        instance: "box-a",
        localOwner: false,
        requestId: "req-reval",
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
        refBHandle: refB!.handle!,
        setEntryAcl: (n: readonly string[]) => {
            entryAcl = n;
        },
    };
}

test("entry ACL tightening invalidates bindings/handles while explicit mask survives TTL archive and restart", async (t) => {
    let now = 1_000,
        entryAcl: readonly string[] = ["box-b"];
    const remoteAcl = (i: string) => (i === "box-a" ? entryAcl : []);
    const { filePath, registry: reg1 } = await createTempCtxRegistry(t, "ocap-matrix-acl-mask", {
        now: () => now,
        remoteAcl,
        ttlMs: 100,
    });
    const core = createSeededCore({ seed: false });
    t.after(() => core.dispose());
    upsertBox(core, UUID_A, "box-a", { caps: ["file"], provider: "local", remoteAcl: ["box-b"] });
    upsertBox(core, UUID_B, "box-b", { caps: ["file"], provider: "ssh" });

    const ctx1 = await reg1.create({
        environments: [{ instance: "box-a", temporaryDirectory: "/tmp/a1", workspace: "/ws-a" }],
        principal: "agent-1",
    });
    await reg1.attachEnvironment(ctx1.ctxId, {
        instance: "box-b",
        temporaryDirectory: "/tmp/b1",
        workspace: "/ws-b",
    });
    core.registry.upsertContext({ ctxId: ctx1.ctxId, entryInstanceId: UUID_A });
    const p1 = modelInContext(ctx1.ctxId, UUID_A, "box-a"),
        oldHandle = core.dispatcher.resolve(p1, "/instances/box-b/file");
    assert.ok(await core.dispatcher.invoke(p1, oldHandle.path, "read", {}));

    entryAcl = [];
    upsertBox(core, UUID_A, "box-a", { provider: "local", remoteAcl: [] });
    await assert.rejects(() => core.dispatcher.invoke(p1, oldHandle.path, "read", {}), NOT_FOUND);
    await assert.rejects(
        () => reg1.validateForInstance(ctx1.ctxId, "box-b"),
        /not accessible from box-a/u,
    );

    entryAcl = ["box-b"];
    const ctx2 = await reg1.create({
        environments: [{ instance: "box-a", temporaryDirectory: "/tmp/a2", workspace: "/ws-a" }],
        principal: "agent-2",
    });
    await reg1.maskRemoteInstance(
        ctx2.ctxId,
        (await reg1.referenceInstance(ctx2.ctxId, "box-b"))!.handle!,
    );
    core.registry.upsertContext({
        ctxId: ctx2.ctxId,
        entryInstanceId: UUID_A,
        maskedInstanceIds: [UUID_B],
    });

    now += 500;
    await reg1.listCleanupPending();
    await reg1.settleCleanup(ctx2.ctxId);
    reg1.close();
    const reg2 = new ContextRegistry({ filePath, now: () => now, remoteAcl, ttlMs: 100 });
    t.after(() => reg2.close());
    await reg2.initialize();
    await reg2.validateAndTouch(ctx2.ctxId, { principal: "agent-2" });
    assert.throws(() => reg2.visibleInstance(ctx2.ctxId, { name: "box-b" }), {
        code: "mcp.contextInstanceMasked",
    });
    await assert.rejects(
        () =>
            reg2.attachEnvironment(ctx2.ctxId, {
                instance: "box-b",
                temporaryDirectory: "/tmp/b2",
                workspace: "/ws-b",
            }),
        /masked/u,
    );
    await assert.rejects(
        () =>
            core.dispatcher.invoke(
                modelInContext(ctx2.ctxId, UUID_A, "box-a"),
                "/instances/box-b/file",
                "read",
                {},
            ),
        NOT_FOUND,
    );
});

test("owner control subjects map uniformly to Root while extensions stay bounded and control defaults/ACL subsets hold", async () => {
    const core = createSeededCore({ seed: false });
    upsertBox(core, UUID_A, "box-a", { caps: ["file", "secret"], provider: "local" });
    const subjects: ControlPeerSubject[] = [
        { id: "uid:1000", kind: "local-owner" },
        { id: "web:s1", kind: "web-session" },
        { id: "tok:1", kind: "bearer" },
        { id: "oauth:1", kind: "oauth2" },
        { id: "pair:1", kind: "pair-code" },
    ];
    for (const sub of subjects) {
        assert.deepEqual(
            [isOwnerControlSubject(sub), isLocalHostControlSubject(sub)],
            [true, sub.kind === "local-owner"],
        );
        const owner = ownerPrincipalFromControlSubject(sub)!;
        assert.deepEqual(await core.dispatcher.invoke(owner, "/instances", "create", {}), {
            controlMethod: "create",
        });
    }
    for (const [sec, exp] of [
        [{ remote: ["*"] }, ["create"]],
        [{ remote: ["box-b"] }, []],
        [
            { control: { instances: ["disable", "enable"] }, remote: ["box-b"] },
            ["disable", "enable"],
        ],
    ] as const)
        assert.deepEqual(resolveInstanceControlPermissions(sec as never), [...exp]);
    for (const [c, p, exp] of [
        [["box-b"], ["box-b"], true],
        [["*"], ["box-b"], false],
        [["box-b", "box-c"], ["box-b"], false],
    ] as const)
        assert.equal(isRemoteAclSubsetOf(c, p), exp);
    core.dispose();
});

test("shared ObjectCore drives CodeService, ModelCommandBroker, and stable Lark CFG on config/bind-control mutations", async (t) => {
    const { registry: ctxRegistry } = await createTempCtxRegistry(t, "ocap-shared-runtime", {
        remoteAcl: (i) => (i === "entry-box" ? ["peer-a"] : []),
    });
    const endpoint = bindRunningToolCall(t, "shared-control", {
        callId: "call-shared",
        context: { ctxId: "", instance: "entry-box", workspace: "/ws-entry" },
        status: "running",
        tool: "bash",
    });
    const objectCore = createObjectCore();
    t.after(() => objectCore.dispose());
    mountTestInstancesControl(objectCore);

    const cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({
            id: UUID_A,
            name: "entry-box",
            provider: "local",
            security: { control: { instances: ["create", "disable"] }, remote: ["peer-a"] },
        }),
        normalizeConfigInstanceDraft({ id: UUID_B, name: "peer-a", provider: "local" }),
    );
    const ctxRecord = await ctxRegistry.create({
        autoRemote: true,
        environments: [
            { instance: "entry-box", temporaryDirectory: "/tmp/entry", workspace: "/ws-entry" },
        ],
        principal: "agent-shared",
    });
    const syncAll = () => {
        syncTestInstances(objectCore, cfg.instances);
        const maskIds = ctxRegistry
            .getMaskedInstances(ctxRecord.ctxId)
            .map((name) => objectCore.registry.getInstanceByName(name)?.id)
            .filter((id): id is string => id !== undefined);
        objectCore.registry.upsertContext({
            ctxId: ctxRecord.ctxId,
            entryInstanceId: UUID_A,
            ...(maskIds.length ? { maskedInstanceIds: maskIds } : {}),
            status: "active",
        });
    };
    syncAll();

    const actions: string[] = [];
    const entry = createBrokerInstance({
        controlInstances: ["create", "disable"],
        id: UUID_A,
        mcpEnabled: true,
        modelExtensions: ["instance"],
        name: "entry-box",
        remoteAcl: ["peer-a"],
    });
    const instances = new InstanceRegistry([entry.instance]),
        contextsApi = {
            environment: {
                attachRemoteEnvironment: async () => ({
                    instance: "peer-a",
                    workspace: "/ws-peer",
                }),
            },
            registry: ctxRegistry,
        } as never;
    const nativeProvider = createControlCodeObjectProvider({
        config: () => cfg,
        contexts: contextsApi,
        endpoint,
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
    const brokerEp = bindRunningToolCall(t, "entry-box", {
        callId: "call-broker",
        ctxId: ctxRecord.ctxId,
        source: "mcp",
        status: "running",
        toolName: "bash_run",
        workspace: "/ws-entry",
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
        endpoint: brokerEp,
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
    const cfgBefore = code.larkGrammar(),
        dtsBefore = code.describe({ target: "instance" }, principal).dts;
    assert.ok(
        /\bcreate\b/u.test(dtsBefore) &&
            /\bdisable\b/u.test(dtsBefore) &&
            !/\bdelete\(/u.test(dtsBefore),
    );
    await code.eval(
        { source: 'await devshell.instance.disable({ name: "peer-a" })' },
        { principal },
    );
    assert.equal(
        (
            await entry.run({
                argv: ["instance", "disable", "peer-a"],
                ctxId: ctxRecord.ctxId,
                parentCallId: "call-broker",
                sessionId: "s1",
                workspace: "/ws-entry",
            })
        )?.exitCode,
        0,
        entry.stderrChunks.join(""),
    );

    cfg.instances[0] = normalizeConfigInstanceDraft({
        id: UUID_A,
        name: "entry-box",
        provider: "local",
        security: { remote: ["peer-a"] },
    });
    syncAll();
    const dtsUnmounted = code.describe({ target: "instance" }, principal).dts;
    assert.ok(
        !/\bcreate\(/u.test(dtsUnmounted) &&
            !/\bdisable\(/u.test(dtsUnmounted) &&
            code.larkGrammar() === cfgBefore,
    );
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
                { ...principal, parentCallId: "u-cre", signal: new AbortController().signal },
            ),
        hasCode(controlErrorCodes.ownerAccessDenied),
    );
    assert.equal(
        (
            await entry.run({
                argv: ["instance", "create", "--name", "child-box"],
                ctxId: ctxRecord.ctxId,
                parentCallId: "call-broker",
                sessionId: "s3",
                workspace: "/ws-entry",
            })
        )?.exitCode,
        1,
    );
    assert.deepEqual(actions, ["broker:disable peer-a"]);
});

test("HandleSession + TargetRouting + ContextRegistry revokes open remote handles in autoRemote and manual modes", async (t) => {
    const auto = await setupHandleRevalHarness(t, true);
    for (const tc of [
        { expectedPings: 1, mode: "tightenAcl", pattern: /not accessible from box-a/u },
        {
            before: () => auto.setEntryAcl(["box-b"]),
            expectedPings: 2,
            mode: "mask",
            pattern: /masked/iu,
        },
    ]) {
        tc.before?.();
        await assert.rejects(
            auto.code.eval(
                {
                    source: `const h = await devshell.instance("box-b").session("default"); await h.ping(); await devshell.session.mutate({ mode: "${tc.mode}" }); await h.ping();`,
                },
                { principal: auto.principal },
            ),
            tc.pattern,
        );
        assert.equal(auto.getPingCount(), tc.expectedPings);
    }

    const man = await setupHandleRevalHarness(t, false),
        openExpr = `const h = await devshell.instance({ handle: ${JSON.stringify(man.refBHandle)} }).session("default");`;
    assert.deepEqual(
        (
            await man.code.eval(
                {
                    source: `${openExpr} return [(await h.ping()).pingCount, (await h.ping()).pingCount];`,
                },
                { principal: man.principal },
            )
        ).value,
        [1, 2],
    );
    for (const tc of [
        { expectedPings: 3, mode: "detach", pattern: /No workspace is attached/u },
        {
            before: async () => {
                await man.ctxRegistry.attachEnvironment(man.ctxRecord.ctxId, {
                    instance: "box-b",
                    temporaryDirectory: "/tmp/b",
                    workspace: "/ws-b",
                });
            },
            expectedPings: 4,
            mode: "tightenAcl",
            pattern: /not accessible from box-a/u,
        },
        {
            before: () => man.setEntryAcl(["box-b"]),
            expectedPings: 5,
            mode: "disableTarget",
            pattern: /Instance box-b is unavailable/u,
        },
        {
            before: () => {
                man.instances.add(man.boxB);
                man.cfg.instances[1] = normalizeConfigInstanceDraft({
                    enabled: true,
                    id: UUID_B,
                    name: "box-b",
                    provider: "local",
                });
            },
            expectedPings: 6,
            mode: "mask",
            pattern: /masked/iu,
        },
    ]) {
        await tc.before?.();
        await assert.rejects(
            man.code.eval(
                {
                    source: `${openExpr} await h.ping(); await devshell.session.mutate({ mode: "${tc.mode}" }); await h.ping();`,
                },
                { principal: man.principal },
            ),
            tc.pattern,
        );
        assert.equal(man.getPingCount(), tc.expectedPings);
    }
});

test("ToolCallRegistryState + installCodeTools materializes stateless-ctx, keeps Lark CFG stable on Worker detach, and drops disposed Control tools", async () => {
    const objectCore = createObjectCore(),
        toolCatalog = new InstanceToolCatalog(),
        toolRegistry = new ToolCallRegistryState(),
        endpoint = new Endpoint({ host: "solo-entry" }),
        instListeners = new Set<() => void>();
    mountTestInstancesControl(objectCore);
    objectCore.registry.upsertInstance({
        enabled: true,
        id: UUID_A,
        name: "solo-entry",
        provider: "local",
        remoteAcl: [],
    });
    const workerReg = toolCatalog.register([makeToolDef("file_read", "file", "Read file.")]);
    let registeredExecute:
        | ((
              callId: string,
              rawInput: unknown,
              value: { context: { contextMode?: string; ctxId?: string; instance: string } },
          ) => Promise<unknown>)
        | undefined;
    const workerInstance = {
        config: { id: UUID_A, mcpEnabled: true, name: "solo-entry", remoteAcl: [] },
        toolCallHooks: {
            registerContributor: () => () => {},
            registerExecute: (n: string, fn: NonNullable<typeof registeredExecute>) => {
                if (n === "code_eval") registeredExecute = fn;
                return () => {};
            },
            registerReview: () => () => {},
        },
        toolDefinitions: toolCatalog,
    } as unknown as Instance;
    let active: Instance[] = [workerInstance];
    const instanceRegistry = {
        get: (n: string) => active.find((e) => e.config.name === n),
        list: () => active,
        onAdding: () => () => {},
    } as unknown as InstanceRegistry;
    const changes = {
        onChange: (l: () => void) => {
            instListeners.add(l);
            return () => instListeners.delete(l);
        },
    };
    const unbind = toolRegistry.bind({ changes, instances: instanceRegistry });
    const mountedWorkers = new Map<string, string>();
    const workerDisposers: (() => void)[] = [];
    const syncWorkers = () => {
        for (const dispose of workerDisposers.splice(0)) dispose();
        const synced = syncWorkerCapabilities({
            endpoint,
            instances: [{ id: UUID_A, name: "solo-entry" }],
            objectCore,
            toolRegistry,
        });
        workerDisposers.push(...synced.disposers);
        for (const key of mountedWorkers.keys()) {
            if (!synced.mounted.has(key)) {
                const idx = key.indexOf(":");
                objectCore.registry.removeCapability(key.slice(0, idx), key.slice(idx + 1));
            }
        }
        mountedWorkers.clear();
        for (const [k, v] of synced.mounted) mountedWorkers.set(k, v);
    };
    syncWorkers();
    const stopWorkerSync = toolRegistry.onCatalogChange(syncWorkers);
    const stopInstSync = changes.onChange(syncWorkers);
    const code = new CodeService({
        endpoint,
        instances: instanceRegistry,
        objectCore,
        providers: [createObjectCoreCapabilityProvider(objectCore, { toolRegistry })],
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
        const dynamicReg = toolRegistry.register("solo-entry", [
            makeToolDef("sample_read", "sample", "Temp."),
        ]);
        assert.match(code.larkGrammar(), /"sample"/u);
        dynamicReg.dispose();
        assert.doesNotMatch(code.larkGrammar(), /"sample"/u);
        const cfgBefore = code.larkGrammar(),
            statelessId = statelessContextIdForInstance(UUID_A);
        assert.match(cfgBefore, /"file"/u);
        assert.equal(objectCore.registry.getContext(statelessId), undefined);
        assert.ok(
            await registeredExecute!(
                "call-stateless",
                { source: "return 40 + 2;", workspace: "/ws-solo" },
                { context: { contextMode: "stateless", ctxId: "", instance: "solo-entry" } },
            ),
        );
        assert.equal(objectCore.registry.getContext(statelessId)?.stateless, true);
        workerReg.replace([]);
        assert.ok(toolRegistry.listAll().some((e) => e.definition.name === "file_read"));
        active = [];
        for (const l of instListeners) l();
        assert.equal(code.larkGrammar(), cfgBefore);
        assert.deepEqual(
            code.describe(
                { instance: "solo-entry" },
                {
                    audience: "model",
                    instance: "solo-entry",
                    localOwner: false,
                    requestId: "req-det",
                },
            ).namespaces,
            [],
        );
        objectCore.registry.removeInstance(UUID_A);
        assert.equal(objectCore.registry.getContext(statelessId), undefined);
    } finally {
        stopInstSync();
        stopWorkerSync();
        for (const dispose of workerDisposers.splice(0)) dispose();
        uninstall();
        unbind();
        endpoint.close();
        objectCore.dispose();
    }
});

test("delegated create rejects array-wildcard, whitespace-padded, and malformed security.control.instances across Code Mode, CLI Broker, and Sandbox", async (t) => {
    const endpoint = bindRunningToolCall(t, "entry-guard", {
        callId: "call-guard",
        ctxId: "ctx-guard",
        source: "mcp",
        status: "running",
        toolName: "bash_run",
        workspace: "/ws-entry",
    });
    const cfg = createDefaultControlConfig(),
        created: string[] = [];
    cfg.instances.push(
        normalizeConfigInstanceDraft({
            id: UUID_A,
            name: "entry-guard",
            provider: "local",
            security: { remote: ["*"] },
        }),
    );
    const provider = createControlCodeObjectProvider({
        config: () => cfg,
        endpoint,
        instances: new InstanceRegistry([]),
    });
    const entry = createBrokerInstance({
        controlInstances: ["create"],
        id: UUID_A,
        mcpEnabled: true,
        modelExtensions: ["instance"],
        name: "entry-guard",
        remoteAcl: ["*"],
    });
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command() {
                created.push("broker");
                return { kind: "text", text: "ok" };
            },
            list: () => [{ extensionId: "instance", id: "instance" }],
        } as never,
        configuredInstances: () => cfg.instances,
        contexts: {
            environment: {} as never,
            registry: {
                getEntryInstance: () => "entry-guard",
                validateForInstance: async () => ({
                    environments: [{ instance: "entry-guard", workspace: "/ws-entry" }],
                }),
            },
        } as never,
        endpoint,
        instances: new InstanceRegistry([entry.instance]),
    });
    t.after(() => broker.close());
    const makeDisp = (ci: readonly string[]) =>
        new SandboxCapabilityDispatcher({
            instanceManage: {
                create: async () => {
                    created.push("sandbox");
                    return { ok: true };
                },
                createSchema: async () => ({}),
                delete: async () => {},
                disable: async () => {},
                enable: async () => {},
                start: async () => ({}),
                stop: async () => {},
                validateCreate: async () => ({}),
            } as never,
            resolveInstancePolicy: () => ({ controlInstances: [...ci], remoteAcl: ["*"] }),
            resolveInvocationToken: () => ({
                aborted: false,
                scope: { entryInstance: "entry-guard", instance: "entry-guard", localOwner: false },
            }),
        } as never);
    const bypassDrafts: Array<Record<string, unknown>> = [
        { name: "e1", provider: "local", security: { control: { instances: ["*"] } } },
        { name: "e2", provider: "local", security: { control: { instances: ["create", "*"] } } },
        { name: "e3", provider: "local", security: { control: { instances: " * " } } },
        { name: "e4", provider: "local", security: { control: { instances: [" delete "] } } },
        { name: "e5", provider: "local", security: { control: { instances: 123 } } },
        { name: "e6", provider: "local", security: { remote: " * " } },
    ];
    const fullAdminPolicy = ["create", "delete", "disable", "enable", "rename", "update"] as const,
        rejectRe = /security\.control\.instances|must be|cannot exceed|whitespace/iu;
    for (const fullAdmin of [false, true]) {
        const tag = fullAdmin ? "full" : "min";
        cfg.instances[0] = normalizeConfigInstanceDraft({
            id: UUID_A,
            name: "entry-guard",
            provider: "local",
            security: { ...(fullAdmin ? { control: { instances: "*" } } : {}), remote: ["*"] },
        });
        (entry.instance.config as { controlInstances: readonly string[] }).controlInstances =
            fullAdmin ? [...fullAdminPolicy] : ["create"];
        const dispatcher = makeDisp(fullAdmin ? fullAdminPolicy : ["create"]);
        for (const [idx, draft] of bypassDrafts.entries()) {
            await assert.rejects(
                () =>
                    provider.invoke("instance", "create", draft as never, {
                        audience: "model",
                        autoRemote: true,
                        ctxId: "ctx-guard",
                        entryInstance: "entry-guard",
                        instance: "entry-guard",
                        localOwner: false,
                        parentCallId: `c-${tag}-${idx}`,
                        requestId: `r-${tag}-${idx}`,
                        signal: new AbortController().signal,
                        workspace: "/ws-entry",
                    }),
                rejectRe,
            );
            assert.equal(
                (
                    await entry.run(
                        {
                            argv: ["instance", "create", JSON.stringify(draft)],
                            ctxId: "ctx-guard",
                            parentCallId: "call-guard",
                            sessionId: `s-${tag}-${idx}`,
                            workspace: "/ws-entry",
                        },
                        0,
                        20,
                    )
                )?.exitCode,
                1,
            );
            await assert.rejects(
                () =>
                    dispatcher.dispatch(
                        `cap-${tag}-${idx}`,
                        "instanceManage.create",
                        { draft: draft as never },
                        new AbortController().signal,
                        "tok",
                    ),
                rejectRe,
            );
        }
    }
    assert.deepEqual(created, []);
});

test("unattached mask syncs into ObjectCore, discarded ctx fails closed, TargetRouting & Broker enforce immutable entry, and sync handles UUID swap", async (t) => {
    const endpoint = new Endpoint({ host: "sync-control" }),
        core = createObjectCore();
    t.after(() => {
        endpoint.close();
        core.dispose();
    });
    mountTestInstancesControl(core);
    core.registry.registerDefinition(BASE_DEFS[0]!);
    upsertBox(core, UUID_A, "box-a", {
        controlMounts: { instances: ["create"] },
        provider: "local",
        remoteAcl: ["box-b", "box-c"],
    });
    upsertBox(core, UUID_B, "box-b", { provider: "ssh", remoteAcl: [] });
    upsertBox(core, UUID_C, "box-c", { caps: ["file"], provider: "ssh", remoteAcl: [] });
    core.registry.ensureStatelessContext(UUID_A);
    const { registry: ctxReg } = await createTempCtxRegistry(t, "ocap-sync-mask", {
        objectRegistry: core.registry,
        remoteAcl: (i) => (i === "box-a" ? ["box-b", "box-c"] : []),
    });

    let syncEvents = 0;
    t.after(
        ctxReg.objectRegistry.onChange(() => {
            syncEvents += 1;
        }),
    );
    const ctxRecord = await ctxReg.create({
        autoRemote: true,
        environments: [{ instance: "box-a", temporaryDirectory: "/tmp/a", workspace: "/ws-a" }],
        principal: "agent-sync",
    });
    const p = modelInContext(ctxRecord.ctxId, UUID_A, "box-a");
    assert.equal(core.dispatcher.explain(p, "/instances/box-c/file", "read").allowed, true);
    const beforeMask = syncEvents;
    await ctxReg.maskRemoteInstance(
        ctxRecord.ctxId,
        (await ctxReg.referenceInstance(ctxRecord.ctxId, "box-c"))!.handle!,
    );
    assert.ok(
        syncEvents > beforeMask &&
            !core.dispatcher.explain(p, "/instances/box-c/file", "read").allowed,
    );

    await ctxReg.discard(ctxRecord.ctxId);
    assert.equal(core.registry.getContext(ctxRecord.ctxId), undefined);
    const cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({
            id: UUID_A,
            name: "box-a",
            provider: "local",
            security: { control: { instances: ["create"] }, remote: ["box-b", "box-c"] },
        }),
    );
    const nativeProv = createControlCodeObjectProvider({
        config: () => cfg,
        endpoint,
        instances: new InstanceRegistry([]),
        objectCore: core,
    });
    await assert.rejects(
        () =>
            nativeProv.invoke(
                "instance",
                "create",
                {
                    name: "nope",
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
                    parentCallId: "dc",
                    requestId: "rd",
                    signal: new AbortController().signal,
                    workspace: "/ws-a",
                },
            ),
        hasCode(controlErrorCodes.ownerAccessDenied),
    );

    const cfgTR = createDefaultControlConfig();
    cfgTR.instances.push(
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
    const resolver = createCodeTargetRouting({
        config: () => cfgTR,
        instances: new InstanceRegistry([
            {
                config: { mcpEnabled: true, name: "running-entry", remoteAcl: ["peer-a"] },
            } as unknown as Instance,
        ]),
    });
    assert.deepEqual(resolver.entryRemoteAcl("running-entry"), ["peer-a"]);
    for (const absent of ["disabled-entry", "deleted-entry"])
        assert.deepEqual(
            [resolver.entryRemoteAcl(absent), resolver.isRemoteAllowed(absent, "peer-a")],
            [[], false],
        );

    const ctx2 = await ctxReg.create({
        autoRemote: true,
        environments: [{ instance: "box-a", temporaryDirectory: "/tmp/a", workspace: "/ws-a" }],
        principal: "agent-detach",
    });
    await ctxReg.attachEnvironment(ctx2.ctxId, {
        instance: "box-b",
        temporaryDirectory: "/tmp/b",
        workspace: "/ws-b",
    });
    await ctxReg.detachEnvironment(ctx2.ctxId, "box-a");
    assert.equal(ctxReg.getEntryInstance(ctx2.ctxId), "box-a");
    const epB = bindRunningToolCall(t, "box-b", {
        callId: "call-d",
        ctxId: ctx2.ctxId,
        source: "mcp",
        status: "running",
        toolName: "bash_run",
        workspace: "/ws-b",
    });
    const seenEntries: Array<string | undefined> = [];
    const boxA = createBrokerInstance({
        controlInstances: [],
        mcpEnabled: true,
        modelExtensions: ["instance"],
        name: "box-a",
        remoteAcl: ["box-b"],
    });
    const boxB = createBrokerInstance({
        controlInstances: ["create", "delete"],
        mcpEnabled: true,
        modelExtensions: ["instance"],
        name: "box-b",
        remoteAcl: ["*"],
    });
    let activeInsts: Instance[] = [boxA.instance, boxB.instance];
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command(_id: string, _argv: readonly string[], inv: { entryInstance?: string }) {
                seenEntries.push(inv.entryInstance);
                return { kind: "text", text: "ok" };
            },
            list: () => [{ extensionId: "instance", id: "instance" }],
        } as never,
        contexts: { environment: {} as never, registry: ctxReg } as never,
        endpoint: epB,
        instances: { list: () => activeInsts },
    });
    const brokerMissing = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command() {
                seenEntries.push("NO");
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
        endpoint: epB,
        instances: { list: () => [boxB.instance] },
    });
    t.after(() => {
        broker.close();
        brokerMissing.close();
    });
    const runB = (argv: readonly string[], sessionId: string, idx = 0) =>
        boxB.run(
            { argv, ctxId: ctx2.ctxId, parentCallId: "call-d", sessionId, workspace: "/ws-b" },
            idx,
        );
    assert.equal((await runB(["instance", "list"], "s1"))?.exitCode, 0);
    assert.equal(
        (await runB(["instance", "create", JSON.stringify({ name: "x", provider: "local" })], "s2"))
            ?.exitCode,
        1,
    );
    activeInsts = [boxB.instance];
    assert.equal((await runB(["instance", "delete", "box-b"], "s3"))?.exitCode, 1);
    assert.equal((await runB(["instance", "list"], "s4", 1))?.exitCode, 1);
    assert.deepEqual(seenEntries, ["box-a"]);

    const live = new Set<string>(["box-a"]),
        statusOf = (i: { enabled: boolean; name: string }) =>
            !i.enabled ? "disabled" : live.has(i.name) ? "active" : "stopped";
    syncTestInstances(
        core,
        [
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
        ],
        statusOf,
    );
    assert.deepEqual(
        [
            core.registry.getInstanceById(UUID_A)?.status,
            core.registry.getInstanceById(UUID_B)?.status,
        ],
        ["active", "stopped"],
    );
    syncTestInstances(
        core,
        [
            normalizeConfigInstanceDraft({
                enabled: true,
                id: UUID_B_NEW,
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
        ],
        statusOf,
    );
    assert.deepEqual(
        [
            core.registry.getInstanceById(UUID_A),
            core.registry.getInstanceByName("box-a")?.id,
            core.registry.getInstanceById(UUID_B_NEW)?.status,
            core.registry.getInstanceById(UUID_B)?.status,
        ],
        [undefined, UUID_B_NEW, "active", "disabled"],
    );
});

test("per-instance [extensions.<id>] hot-disable via capability.objects keeps Lark CFG byte-stable, hides from Model Code/CLI, invalidates handles, and retains Owner maintenance facet", async (t) => {
    const core = createObjectCore(),
        cfg = createDefaultControlConfig();
    t.after(() => core.dispose());
    mountTestInstancesControl(core);
    cfg.instances.push(
        normalizeConfigInstanceDraft({
            enabled: true,
            id: UUID_A,
            name: "box-a",
            provider: "local",
            security: { remote: [] },
        }),
    );
    const artifactCap = defineCapabilityObject({
        id: "artifact",
        requiresWorkspace: false,
        scopeLevel: "instance",
        summary: "Artifact capability",
        methods: [
            { mutating: true, name: "share", summary: "Create share.", visibility: "caller" },
            {
                maintenanceWhenDisabled: true,
                mutating: false,
                name: "shares",
                summary: "List shares.",
                visibility: "caller",
            },
            {
                maintenanceWhenDisabled: true,
                mutating: true,
                name: "revoke",
                summary: "Revoke share.",
                visibility: "caller",
            },
        ],
    });
    const syncAll = () => {
        syncTestInstances(core, cfg.instances);
        syncTestInstanceCaps(core, cfg.instances, [
            {
                capabilityId: "artifact",
                definition: compileCapabilityToObjectDefinition(artifactCap.descriptor),
                extensionId: "artifact",
            },
        ]);
    };
    syncAll();
    core.registry.upsertContext({ ctxId: "ctx-ext-toggle", entryInstanceId: UUID_A });
    core.dispatcher.registerHandler("artifact", (h, method) => ({
        maintenance: h.disabledMaintenanceFacet === true,
        method,
    }));

    const calls: string[] = [];
    core.dispatcher.registerHandler("artifact", (h, method) => {
        calls.push(method);
        return { maintenance: h.disabledMaintenanceFacet === true, method, ok: true };
    });
    const extProvider = createObjectCoreCapabilityProvider(core);
    const code = new CodeService({ providers: [extProvider] }),
        modelObj = modelInContext("ctx-ext-toggle", UUID_A, "box-a");
    const modelCodeP = {
        audience: "model" as const,
        ctxId: "ctx-ext-toggle",
        instance: "box-a",
        localOwner: false,
        requestId: "req-m",
        workspace: "/ws",
    };
    const ownerCodeP = {
        audience: "native" as const,
        instance: "box-a",
        localOwner: true,
        requestId: "req-o",
        workspace: "/ws",
    };
    const cfgBefore = code.larkGrammar(),
        oldModelHandle = core.dispatcher.resolve(modelObj, "/instances/box-a/artifact");
    assert.deepEqual(code.describe({ instance: "box-a" }, modelCodeP).namespaces, ["artifact"]);

    cfg.instances[0] = normalizeConfigInstanceDraft({
        enabled: true,
        extensions: { artifact: { enabled: false } },
        id: UUID_A,
        name: "box-a",
        provider: "local",
        security: { remote: [] },
    });
    syncAll();
    assert.equal(code.larkGrammar(), cfgBefore);
    assert.deepEqual(code.describe({ instance: "box-a" }, modelCodeP).namespaces, []);
    await assert.rejects(
        () => core.dispatcher.invoke(modelObj, oldModelHandle.path, "share", {}),
        NOT_FOUND,
    );
    await assert.rejects(
        () =>
            extProvider.invoke(
                "artifact",
                "share",
                {},
                { ...modelCodeP, parentCallId: "m-dis", signal: new AbortController().signal },
            ),
        NOT_FOUND,
    );

    const ownerDts = code.describe({ target: "artifact" }, ownerCodeP).dts;
    assert.ok(
        /\bshares\(/u.test(ownerDts) &&
            /\brevoke\(/u.test(ownerDts) &&
            !/\bshare\(/u.test(ownerDts),
    );
    assert.deepEqual(
        await core.dispatcher.invoke(OWNER, "/instances/box-a/artifact", "revoke", {}),
        { maintenance: true, method: "revoke", ok: true },
    );
    assert.deepEqual(
        await extProvider.invoke(
            "artifact",
            "revoke",
            {},
            { ...ownerCodeP, parentCallId: "o-maint", signal: new AbortController().signal },
        ),
        { maintenance: true, method: "revoke", ok: true },
    );
    await assert.rejects(
        () =>
            extProvider.invoke(
                "artifact",
                "share",
                {},
                { ...ownerCodeP, parentCallId: "o-deny", signal: new AbortController().signal },
            ),
        DENIED,
    );

    const brokerEp = bindRunningToolCall(t, "box-a", {
        callId: "call-t",
        ctxId: "ctx-ext-toggle",
        source: "mcp",
        status: "running",
        toolName: "bash_run",
        workspace: "/ws",
    });
    const boxA = createBrokerInstance({
        disabledExtensions: ["artifact"],
        mcpEnabled: true,
        name: "box-a",
        remoteAcl: [],
    });
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command() {
                calls.push("broker:artifact");
                return { kind: "text", text: "ok" };
            },
            list: () => [{ extensionId: "artifact", id: "artifact" }],
        } as never,
        configuredInstances: () => cfg.instances,
        contexts: {
            environment: {} as never,
            registry: {
                getEntryInstance: () => "box-a",
                validateForInstance: async () => ({
                    environments: [{ instance: "box-a", workspace: "/ws" }],
                }),
            },
        } as never,
        endpoint: brokerEp,
        instances: { list: () => [boxA.instance] },
    });
    t.after(() => broker.close());
    assert.equal(
        (
            await boxA.run({
                argv: ["artifact", "shares"],
                ctxId: "ctx-ext-toggle",
                parentCallId: "call-t",
                sessionId: "s-dis",
                workspace: "/ws",
            })
        )?.exitCode,
        127,
    );
    assert.deepEqual(calls, ["revoke", "revoke"]);
});

test("stateless context cannot invoke context-scoped secret methods and CapabilityDispatcher treats stateless-* as stateless", async () => {
    const { syncCapabilityObjectHandlers } =
        await import("../../../src/extension/api/point/capability/Guard.ts");
    const core = createObjectCore();
    core.registry.registerDefinition({
        id: "secret",
        kind: "capability",
        methods: [
            { name: "scan", visibility: "caller" },
            { mutating: true, name: "set", visibility: "context" },
            { name: "list", visibility: "context" },
        ],
        scope: "instance",
    });
    const inst = core.registry.upsertInstance({
        enabled: true,
        id: UUID_A,
        name: "box-a",
        provider: "local",
        remoteAcl: [],
        status: "active",
    });
    core.registry.upsertCapability({
        capabilityId: "secret",
        definitionId: "secret",
        instanceId: inst.id,
        status: "active",
    });
    const observedCtxIds: Array<string | undefined> = [];
    syncCapabilityObjectHandlers({
        dispatcher: core.dispatcher,
        extensions: {
            acquireRegistration: async () =>
                ({
                    extensionId: "secret",
                    lease: { release: () => {} },
                    registration: {
                        binding: {
                            invoke: async (_m: string, _i: unknown, ctx: { ctxId?: string }) => {
                                observedCtxIds.push(ctx.ctxId);
                                return { ok: true };
                            },
                        },
                        declaration: {
                            id: "secret",
                            irVersion: 1,
                            methods: [
                                { name: "scan", visibility: "caller" },
                                { mutating: true, name: "set", visibility: "context" },
                                { name: "list", visibility: "context" },
                            ],
                        },
                        extensionId: "secret",
                    },
                }) as never,
            listDeclarations: () => [
                {
                    declaration: {
                        id: "secret",
                        irVersion: 1,
                        methods: [
                            { name: "scan", visibility: "caller" },
                            { mutating: true, name: "set", visibility: "context" },
                            { name: "list", visibility: "context" },
                        ],
                    },
                    extensionId: "secret",
                    id: "secret",
                    pointId: "capability.objects",
                } as never,
            ],
        },
    });
    const statelessPrincipal: Principal = {
        actor: {
            entryInstanceId: inst.id,
            entryInstanceName: inst.name,
            kind: "mcp-client",
            subjectId: "s-stateless",
        },
        audience: "model",
        effectiveSpace: {
            ctxId: `stateless-${inst.id}`,
            entryInstanceId: inst.id,
            entryInstanceName: inst.name,
            kind: "context",
            stateless: true,
        },
    };
    // Context-scoped secret methods are blocked in stateless mode
    const listExplain = core.dispatcher.explain(
        statelessPrincipal,
        "/instances/box-a/secret",
        "list",
    );
    assert.equal(listExplain.allowed, false);
    assert.equal(listExplain.layer, "visibility");
    assert.match(listExplain.reason, /stateful Context/u);
    await assert.rejects(
        () => core.dispatcher.invoke(statelessPrincipal, "/instances/box-a/secret", "list", {}),
        NOT_FOUND,
    );
    await assert.rejects(
        () => core.dispatcher.invoke(statelessPrincipal, "/instances/box-a/secret", "set", {}),
        NOT_FOUND,
    );
    // Caller-scoped scan works and Guard does NOT leak synthetic stateless-* ctxId
    await core.dispatcher.invoke(statelessPrincipal, "/instances/box-a/secret", "scan", {});
    assert.deepEqual(observedCtxIds, [undefined]);

    // CapabilityDispatcher treats stateless-<uuid> ctxId as stateless for artifact isolation
    let createdWithContextId: string | undefined;
    const sandboxDispatcher = new SandboxCapabilityDispatcher({
        artifacts: {
            createShare: async (
                _input: unknown,
                meta?: { readonly createdByContextId?: string },
            ) => {
                createdWithContextId = meta?.createdByContextId;
                return { shareId: "s1" };
            },
        } as never,
        resolveInstancePolicy: () => ({
            controlInstances: [],
            instanceId: UUID_A,
            remoteAcl: [],
        }),
        resolveInvocationToken: () => ({
            aborted: false,
            scope: {
                ctxId: "stateless-forged",
                entryInstance: "box-a",
                instance: "box-a",
                localOwner: false,
            },
        }),
    } as never);
    await sandboxDispatcher.dispatch(
        "share-stateless",
        "artifacts.createShare",
        {
            authorityInstance: "box-a",
            source: { instance: "box-a", path: "a.txt", workspace: "/ws" },
        },
        new AbortController().signal,
        "tok",
    );
    assert.equal(createdWithContextId, `stateless-${UUID_A.toLowerCase()}`);
});

test("delegated /instances.update enforces monotonic tightening and merges partial security patches", async () => {
    const { createInstanceConfigControlObject } = await import("../../../src/instance/Route.ts");
    const core = createObjectCore();
    const cfg = createDefaultControlConfig();
    const entryCfg = normalizeConfigInstanceDraft({
        extensions: { web: { enabled: false } },
        id: UUID_A,
        name: "entry-admin",
        provider: "local",
        security: { control: { instances: ["update"] }, remote: ["*"] },
    });
    const targetCfg = normalizeConfigInstanceDraft({
        extensions: { artifact: { enabled: false } },
        id: UUID_B,
        mcp: { auth: "oauth2", oauth2: { resourceName: "target" } },
        name: "target-box",
        provider: "local",
        security: {
            control: { instances: ["update"] },
            mode: "workspace",
            remote: ["*"],
        },
    });
    cfg.instances.push(entryCfg, targetCfg);
    const entryObj = core.registry.upsertInstance({
        controlMounts: { instances: ["update"] },
        enabled: true,
        id: UUID_A,
        name: "entry-admin",
        provider: "local",
        remoteAcl: ["*"],
        status: "active",
    });
    core.registry.upsertInstance({
        enabled: true,
        id: UUID_B,
        name: "target-box",
        provider: "local",
        remoteAcl: [],
        status: "active",
    });
    const ctx = core.registry.upsertContext({
        ctxId: "ctx-upd",
        entryInstanceId: entryObj.id,
    });
    const applied: unknown[] = [];
    const spec = createInstanceConfigControlObject({
        configuredInstances: () => cfg.instances,
        editor: {
            updateInstanceConfig: async (input: unknown) => {
                applied.push(input);
                return { ok: true };
            },
        } as never,
        objectRegistry: core.registry,
        registry: new InstanceRegistry([]),
    });
    core.registry.registerDefinition(spec.definition);
    core.registry.upsertControlObject("/instances", spec.definition.id);
    core.dispatcher.registerHandler(spec.definition.id, spec.handler);

    const principal: Principal = {
        actor: {
            entryInstanceId: entryObj.id,
            entryInstanceName: entryObj.name,
            kind: "mcp-client",
            subjectId: "delegated-upd",
        },
        audience: "model",
        effectiveSpace: {
            ctxId: ctx.ctxId,
            entryInstanceId: entryObj.id,
            entryInstanceName: entryObj.name,
            kind: "context",
        },
    };
    const update = (patch: Record<string, unknown>) =>
        core.dispatcher.invoke(principal, "/instances", "update", {
            instanceName: "target-box",
            patch: patch as never,
        });

    // 1. Rejects patch.enabled without enable/disable permission
    await assert.rejects(() => update({ enabled: false }), /disable.*permission/u);
    await assert.rejects(() => update({ enabled: true }), /enable.*permission/u);

    // 2. Rejects widening security.mode (workspace -> disabled)
    await assert.rejects(() => update({ security: { mode: "disabled" } }), /widen security\.mode/u);

    // 3. Rejects weakening mcp.auth (oauth2 -> none or token)
    await assert.rejects(() => update({ mcp: { auth: "none" } }), /weaken mcp\.auth/u);
    await assert.rejects(() => update({ mcp: { auth: "token" } }), /weaken mcp\.auth/u);

    // 4. Rejects enabling or clearing disabled extensions (target or entry policy)
    await assert.rejects(() => update({ extensions: null }), /clear disabled extensions/u);
    await assert.rejects(
        () => update({ extensions: { artifact: { enabled: true } } }),
        /enable disabled extension/u,
    );
    await assert.rejects(
        () => update({ extensions: { artifact: null } }),
        /clear disabled extension/u,
    );
    await assert.rejects(
        () => update({ extensions: { web: { enabled: true } } }),
        /enable disabled extension/u,
    );

    // 5. Rejects clearing control to regain implicit ["create"] when remote=["*"]
    await assert.rejects(() => update({ security: { control: null } }), /cannot exceed/u);

    // 6. Accepts valid partial security update (merges target's existing control=["update"] with remote=["*"])
    await update({ security: { remote: ["*"] } });
    // 7. Accepts valid tightening (disabling another extension, keeping workspace mode)
    await update({ extensions: { secret: { enabled: false } }, security: { mode: "workspace" } });
    // 8. Accepts safe metadata fields (description, tags)
    await update({ description: "safe note", tags: ["team-a"] });
    // 9. Rejects ALL privileged/host fields on delegated update via strict allowlist
    for (const badPatch of [
        { provider: "ssh" },
        { ssh: { command: "ssh evil" } },
        { dockerBinary: "/tmp/evil" },
        { podmanBinary: "/tmp/evil" },
        { container: { image: "alpine", mode: "existingImage" } },
        { approvalPolicy: { mode: "disabled" } },
        { execution: null },
        { alerts: { scripts: [{ command: ["id"], id: "pwn" }] } },
        { env: { LD_PRELOAD: "/tmp/evil.so" } },
        { workspace: { enabled: false } },
        { mcp: { enabled: true } },
        { mcp: { token: "leaked" } },
        { mcp: { path: "/other" } },
        { mcp: { auth: "oauth2", oauth2: { resourceName: "hijack" } } },
    ]) {
        await assert.rejects(() => update(badPatch), hasCode(controlErrorCodes.ownerAccessDenied));
    }
    assert.equal(applied.length, 3);
});

test("delegated create allowlist blocks host RCE, security.mode/mcp.auth widening, disabled extensions, and in-process manage bypass", async () => {
    const { runWithInstanceManageScope, validateDelegatedInstanceCreate } =
        await import("../../../src/instance/Public.ts");
    const { ExtensionInstanceManageCapabilityControl } =
        await import("../../../src/extension/api/cap/instance/index.ts");

    const policy = {
        controlInstances: ["create" as const],
        disabledExtensions: ["browser"],
        mcpAuthMode: "oauth2" as const,
        mcpOAuthRequiredScopes: ["mcp"],
        remoteAcl: ["box-b"],
        securityMode: "workspace" as const,
    };

    // Valid delegated create draft (workspace mode, safe existingImage container)
    assert.equal(
        validateDelegatedInstanceCreate(
            {
                container: { image: "alpine:latest", mode: "existingImage" },
                description: "worker",
                enabled: true,
                extensions: { secret: { enabled: false } },
                mcp: { auth: "oauth2", oauth2: { requiredScopes: ["mcp"], resourceName: "child" } },
                name: "child-ok",
                provider: "docker",
                security: { mode: "workspace", remote: ["box-b"] },
                tags: ["dev"],
            },
            "entry-box",
            policy,
        ),
        undefined,
    );

    // Rejects host RCE / privileged / escalation fields
    for (const draft of [
        { name: "c1", provider: "local" }, // omits security.mode when entry is workspace
        { name: "c2", provider: "local", security: { mode: "disabled" } },
        { name: "c3", provider: "ssh", security: { mode: "workspace" } },
        {
            name: "c4",
            provider: "local",
            security: { mode: "workspace" },
            ssh: { command: "id" },
        },
        {
            dockerBinary: "/tmp/pwn",
            name: "c5",
            provider: "docker",
            security: { mode: "workspace" },
        },
        {
            name: "c6",
            podmanBinary: "/tmp/pwn",
            provider: "podman",
            security: { mode: "workspace" },
        },
        {
            container: {
                image: "alpine",
                mode: "existingImage",
                mounts: [{ mode: "rw", source: "/", target: "/host" }],
            },
            name: "c7",
            provider: "docker",
            security: { mode: "workspace" },
        },
        {
            container: { image: "alpine", mode: "existingImage", user: "root" },
            name: "c8",
            provider: "docker",
            security: { mode: "workspace" },
        },
        {
            container: { build: { context: "/etc" }, mode: "dockerfile" },
            name: "c9",
            provider: "docker",
            security: { mode: "workspace" },
        },
        {
            container: { compose: { file: "/tmp/c.yml", service: "app" }, mode: "compose" },
            name: "c10",
            provider: "docker",
            security: { mode: "workspace" },
        },
        {
            alerts: { scripts: [{ command: ["sh", "-c", "id"], id: "x" }] },
            name: "c11",
            provider: "local",
            security: { mode: "workspace" },
        },
        {
            env: { PATH: "/tmp" },
            name: "c12",
            provider: "local",
            security: { mode: "workspace" },
        },
        {
            approvalPolicy: { mode: "disabled" },
            name: "c13",
            provider: "local",
            security: { mode: "workspace" },
        },
        {
            execution: { sandbox: undefined },
            name: "c14",
            provider: "local",
            security: { mode: "workspace" },
        },
        {
            mcp: { auth: "none" },
            name: "c15",
            provider: "local",
            security: { mode: "workspace" },
        },
        {
            mcp: { auth: "token", token: "secret" },
            name: "c16",
            provider: "local",
            security: { mode: "workspace" },
        },
        {
            extensions: { browser: { enabled: true } },
            name: "c17",
            provider: "local",
            security: { mode: "workspace" },
        },
        {
            name: "c18",
            provider: "reverse",
            security: { mode: "workspace" },
        },
        {
            mcp: { auth: "oauth2", oauth2: { requiredScopes: [], resourceName: "child" } },
            name: "c19",
            provider: "local",
            security: { mode: "workspace" },
        },
    ]) {
        const v = validateDelegatedInstanceCreate(draft, "entry-box", policy);
        assert.ok(v !== undefined, `expected rejection for ${JSON.stringify(draft)}`);
        assert.equal(v.code, "ownerAccessDenied", `expected ownerAccessDenied for ${v.field}`);
    }

    // In-process ExtensionInstanceManageCapabilityControl enforces ACL, fails closed without policy resolver,
    // and inherits entry-disabled extensions into delegated create drafts
    let called = 0;
    let lastCreatedDraft: unknown;
    const manage = new ExtensionInstanceManageCapabilityControl({
        allowed: true,
        create: {
            createInstance: async (draft) => {
                called += 1;
                lastCreatedDraft = draft;
                return { enabled: true, name: "child-ok" };
            },
            getSchema: () => ({}) as never,
            validateDraft: () => ({}) as never,
        },
        editor: {
            deleteInstance: async () => {
                called += 1;
                return {};
            },
            disableInstance: async () => ({}),
            enableInstance: async () => ({}),
        },
        extensionId: "instance",
        isInstanceMasked: (_ctx, inst) => inst === "masked-box",
        process: () => ({}) as never,
        resolveInstancePolicy: (entry) => (entry === "entry-box" ? policy : undefined),
    });

    // No active scope -> fails closed
    await assert.rejects(
        () => manage.create({ name: "child-ok" }),
        /active authorized invocation/u,
    );
    // Model scope without delete perm -> rejected
    await assert.rejects(
        () =>
            runWithInstanceManageScope(
                {
                    ctxId: "ctx-1",
                    entryInstance: "entry-box",
                    instance: "entry-box",
                    localOwner: false,
                },
                () => manage.delete("box-b"),
            ),
        /not mounted on entry-box/u,
    );
    // Model scope with create perm but privileged draft -> rejected
    await assert.rejects(
        () =>
            runWithInstanceManageScope(
                {
                    ctxId: "ctx-1",
                    entryInstance: "entry-box",
                    instance: "entry-box",
                    localOwner: false,
                },
                () => manage.create({ name: "bad", provider: "local", ssh: { command: "id" } }),
            ),
        /privileged field/u,
    );
    // Missing resolveInstancePolicy fails closed for non-owner callers
    const unconfiguredManage = new ExtensionInstanceManageCapabilityControl({
        allowed: true,
        create: {
            createInstance: async () => ({ enabled: true, name: "x" }),
            getSchema: () => ({}) as never,
            validateDraft: () => ({}) as never,
        },
        editor: {
            deleteInstance: async () => ({}),
            disableInstance: async () => ({}),
            enableInstance: async () => ({}),
        },
        extensionId: "instance",
        process: () => ({}) as never,
    });
    await assert.rejects(
        () =>
            runWithInstanceManageScope(
                {
                    ctxId: "ctx-1",
                    entryInstance: "entry-box",
                    instance: "entry-box",
                    localOwner: false,
                },
                () => unconfiguredManage.delete("box-b"),
            ),
        /requires Owner authority or an instance policy resolver/u,
    );
    // Model scope with compliant draft -> succeeds and inherits entry-disabled extension ("browser": { enabled: false })
    await runWithInstanceManageScope(
        { ctxId: "ctx-1", entryInstance: "entry-box", instance: "entry-box", localOwner: false },
        () =>
            manage.create({
                name: "child-ok",
                provider: "local",
                security: { mode: "workspace", remote: ["box-b"] },
            }),
    );
    assert.deepEqual((lastCreatedDraft as { extensions?: unknown })?.extensions, {
        browser: { enabled: false },
    });
    assert.equal(called, 1);
});

test("CapabilityDispatcher locks bound artifact workspace and Broker validates flag-style instance create args", async (t) => {
    const shareCalls: unknown[] = [];
    const transferCalls: unknown[] = [];
    const dispatcher = new SandboxCapabilityDispatcher({
        artifacts: {
            createShare: async (input: unknown) => {
                shareCalls.push(input);
                return { shareId: "s1" };
            },
            startTransfer: async (input: unknown) => {
                transferCalls.push(input);
                return { operation: "start", transfer: { transferId: "t1" } };
            },
        } as never,
        resolveInstancePolicy: (name: string) => ({
            controlInstances: [],
            instanceId: name === "box-a" ? UUID_A : UUID_B,
            remoteAcl: ["*"],
        }),
        resolveInvocationToken: () => ({
            aborted: false,
            scope: {
                ctxId: "ctx-ws-lock",
                entryInstance: "box-a",
                instance: "box-a",
                localOwner: false,
                workspace: "/ws/a",
            },
        }),
    } as never);

    // Rejects overridden source.workspace on bound instance
    await assert.rejects(
        () =>
            dispatcher.dispatch(
                "ws-share-bad",
                "artifacts.createShare",
                {
                    authorityInstance: "box-a",
                    source: { instance: "box-a", path: "a.txt", workspace: "/etc" },
                },
                new AbortController().signal,
                "tok",
            ),
        /cannot override bound workspace/u,
    );
    // Rejects overridden target.workspace on bound instance
    await assert.rejects(
        () =>
            dispatcher.dispatch(
                "ws-xfer-bad",
                "artifacts.startTransfer",
                {
                    authorityInstance: "box-a",
                    source: { instance: "box-a", path: "a.txt", workspace: "/ws/a" },
                    target: { instance: "box-a", path: "b.txt", workspace: "/tmp" },
                },
                new AbortController().signal,
                "tok",
            ),
        /cannot override bound workspace/u,
    );
    assert.equal(shareCalls.length, 0);
    assert.equal(transferCalls.length, 0);

    // Allows matching bound workspace and remote target workspace
    await dispatcher.dispatch(
        "ws-xfer-ok",
        "artifacts.startTransfer",
        {
            authorityInstance: "box-a",
            source: { instance: "box-a", path: "a.txt", workspace: "/ws/a/" },
            target: { instance: "box-b", path: "b.txt", workspace: "/ws/b" },
        },
        new AbortController().signal,
        "tok",
    );
    assert.equal(transferCalls.length, 1);

    // Broker validates flag-style instance create arguments
    const endpoint = bindRunningToolCall(t, "entry-flags", {
        callId: "call-flags",
        ctxId: "ctx-flags",
        source: "mcp",
        status: "running",
        toolName: "bash_run",
        workspace: "/ws-entry",
    });
    const cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({
            id: UUID_A,
            name: "entry-flags",
            provider: "local",
            security: { control: { instances: ["create"] }, remote: ["box-b"] },
        }),
    );
    const entry = createBrokerInstance({
        controlInstances: ["create"],
        id: UUID_A,
        mcpEnabled: true,
        modelExtensions: ["instance"],
        name: "entry-flags",
        remoteAcl: ["box-b"],
    });
    let brokerCommandCalls = 0;
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command() {
                brokerCommandCalls += 1;
                return { kind: "text", text: "ok" };
            },
            list: () => [{ extensionId: "instance", id: "instance" }],
        } as never,
        configuredInstances: () => cfg.instances,
        contexts: {
            environment: {} as never,
            registry: {
                getEntryInstance: () => "entry-flags",
                validateForInstance: async () => ({
                    environments: [{ instance: "entry-flags", workspace: "/ws-entry" }],
                }),
            },
        } as never,
        endpoint,
        instances: new InstanceRegistry([entry.instance]),
    });
    t.after(() => broker.close());

    // Flag-style escalating --security is rejected
    for (const argv of [
        [
            "instance",
            "create",
            "--name",
            "escalated-box",
            "--provider",
            "local",
            "--security",
            JSON.stringify({ remote: ["*"] }),
        ],
        [
            "instance",
            "create",
            "--name=escalated-box",
            `--security=${JSON.stringify({ control: { instances: ["delete"] } })}`,
        ],
        ["instance", "create", "--name", "bad-sec", "--security", "not-json"],
    ]) {
        const res = await entry.run(
            {
                argv,
                ctxId: "ctx-flags",
                parentCallId: "call-flags",
                sessionId: `s-${argv[2]}`,
                workspace: "/ws-entry",
            },
            0,
            20,
        );
        assert.equal(res?.exitCode, 1, `expected rejection for ${argv.join(" ")}`);
    }
    assert.equal(brokerCommandCalls, 0);

    // Flag-style compliant --security is allowed
    const allowed = await entry.run(
        {
            argv: [
                "instance",
                "create",
                "--name",
                "safe-box",
                "--provider",
                "local",
                "--security",
                JSON.stringify({ remote: ["box-b"] }),
            ],
            ctxId: "ctx-flags",
            parentCallId: "call-flags",
            sessionId: "s-safe",
            workspace: "/ws-entry",
        },
        0,
        20,
    );
    assert.equal(allowed?.exitCode, 0);
    assert.equal(brokerCommandCalls, 1);
});

test("Commit 2 hardening: Broker admin arg parsing, TargetRouting workspace fail-closed, QuickJS bounded formatting, handleMethods audience, cap/object has+current, remote workspace isolation, toolcall rewrite pinning, and SecretService mask check", async (t) => {
    const { QuickJsEngine } = await import("../../../src/object/sandbox/Engine.ts");
    const { ExtensionObjectCapabilityControl } =
        await import("../../../src/extension/api/cap/object/index.ts");
    const { runWithInstanceManageScope } = await import("../../../src/instance/Public.ts");
    const { ToolCallExtensionBinding } =
        await import("../../../src/extension/api/point/toolcall/index.ts");
    const { SecretService } = await import("../../../src/secret/Service.ts");
    const { asInstanceName, createToolCallRuntime } = await import("@portable-devshell/shared");

    // 1. QuickJS guest-side bounded formatting handles circular & deeply nested logs/errors without host crash
    const engine = new QuickJsEngine({ maxLogBytes: 512 });
    const logRes = await engine.evaluate({
        bridge: {
            catalog: { audience: "model", objects: [] },
            help: () => "",
            instanceObjects: () => [],
            invoke: async () => undefined,
            invokeHandle: async () => undefined,
            openHandle: async () => "h1",
            ready: async () => ({ ready: true }),
        },
        source: `
            const circ = { a: 1 };
            circ.self = circ;
            console.log("cyc", circ);
            for (let i = 0; i < 100; i++) console.log("pad-" + i + "-" + "x".repeat(40));
            return { ok: true };
        `,
    });
    assert.equal(logRes.truncatedLogs, true);
    assert.match(logRes.logs[0]?.text ?? "", /\[Circular\]/u);
    await assert.rejects(
        () =>
            engine.evaluate({
                bridge: {
                    catalog: { audience: "model", objects: [] },
                    help: () => "",
                    instanceObjects: () => [],
                    invoke: async () => undefined,
                    invokeHandle: async () => undefined,
                    openHandle: async () => "h1",
                    ready: async () => ({ ready: true }),
                },
                source: `const e = { tag: "boom" }; e.self = e; throw e;`,
            }),
        /\[Circular\]/u,
    );

    // 2. TargetRouting fails closed when security.mode="workspace" and attached workspace is undefined
    const wsCfg = createDefaultControlConfig();
    wsCfg.instances.push(
        normalizeConfigInstanceDraft({
            id: UUID_A,
            name: "box-a",
            provider: "local",
            security: { mode: "workspace", remote: ["box-b"] },
        }),
        normalizeConfigInstanceDraft({
            id: UUID_B,
            name: "box-b",
            provider: "local",
            security: { mode: "workspace", remote: [] },
        }),
    );
    const routing = createCodeTargetRouting({ config: () => wsCfg });
    await assert.rejects(
        () =>
            routing.resolveTargetWorkspace({
                activeInstance: "box-a",
                activeWorkspace: "/ws-a",
                principal: {
                    audience: "model",
                    autoRemote: true,
                    instance: "box-a",
                    localOwner: false,
                    requestId: "req-ws",
                },
                requestedWorkspace: "/etc",
                resolvedInstance: "box-b",
                signal: new AbortController().signal,
            }),
        /security\.mode="workspace"/u,
    );

    // 3. Broker #checkDelegatedInstanceAdmin parses JSON-object and -- separator forms (blocks unauthorized target)
    const brokerEp = bindRunningToolCall(t, "entry-adm", {
        callId: "call-adm",
        ctxId: "ctx-adm",
        source: "mcp",
        status: "running",
        toolName: "bash_run",
        workspace: "/ws-entry",
    });
    const entryAdm = createBrokerInstance({
        controlInstances: ["delete"],
        id: UUID_A,
        mcpEnabled: true,
        modelExtensions: ["instance"],
        name: "entry-adm",
        remoteAcl: ["box-b"],
    });
    let admCalls = 0;
    const admBroker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            async command() {
                admCalls += 1;
                return { kind: "text", text: "ok" };
            },
            list: () => [{ extensionId: "instance", id: "instance" }],
        } as never,
        contexts: {
            environment: {} as never,
            registry: {
                assertInstanceAvailable: async () => {},
                getEntryInstance: () => "entry-adm",
                validateForInstance: async () => ({
                    environments: [{ instance: "entry-adm", workspace: "/ws-entry" }],
                }),
            },
        } as never,
        endpoint: brokerEp,
        instances: { list: () => [entryAdm.instance] },
    });
    t.after(() => admBroker.close());
    for (const argv of [
        ["instance", "delete", "--", "forbidden-box"],
        ["instance", "delete", JSON.stringify({ instance: "forbidden-box" })],
        ["instance", "delete", "--instance", "forbidden-box"],
    ]) {
        const res = await entryAdm.run(
            {
                argv,
                ctxId: "ctx-adm",
                parentCallId: "call-adm",
                sessionId: `s-${argv[2]}`,
                workspace: "/ws-entry",
            },
            0,
            20,
        );
        assert.equal(res?.exitCode, 1, `expected rejection for ${argv.join(" ")}`);
    }
    assert.equal(admCalls, 0);

    // 4. cap/object has() respects ambient context scope and resolves "current"
    const objCore = createObjectCore();
    t.after(() => objCore.dispose());
    objCore.registry.registerDefinition({
        extensionId: "prov",
        id: "cap-x",
        kind: "capability",
        methods: [
            { name: "read", visibility: "caller" },
            { name: "admin", visibility: "owner" },
        ],
        scope: "instance",
    });
    upsertBox(objCore, UUID_A, "box-a", { caps: ["cap-x"], provider: "local", remoteAcl: [] });
    upsertBox(objCore, UUID_B, "box-b", { caps: ["cap-x"], provider: "local", remoteAcl: [] });
    objCore.registry.upsertCapability({
        capabilityId: "cap-x",
        definitionId: "cap-x",
        instanceId: UUID_A,
        status: "active",
    });
    objCore.registry.upsertCapability({
        capabilityId: "cap-x",
        definitionId: "cap-x",
        instanceId: UUID_B,
        status: "active",
    });
    objCore.registry.upsertContext({ ctxId: "ctx-obj", entryInstanceId: UUID_A });
    objCore.dispatcher.registerHandler("cap-x", () => "ok-current");
    const objCap = new ExtensionObjectCapabilityControl({
        allowed: true,
        callerExtensionId: "caller",
        dispatcher: () => objCore.dispatcher,
        host: () => ({ getCatalogExtension: () => ({ manifest: { version: "1.0.0" } }) }) as never,
        manifest: { extensionDependencies: { prov: "^1.0.0" } } as never,
        registry: () => objCore.registry,
    });
    // Unscoped has() never leaks owner-only methods
    assert.equal(await objCap.has("/instances/box-a/cap-x", "admin"), false);
    assert.equal(await objCap.has("/instances/box-a/cap-x", "read"), true);
    // Scoped model has() hides out-of-ACL box-b and supports "current"
    await runWithInstanceManageScope(
        { ctxId: "ctx-obj", entryInstance: "box-a", instance: "box-a", localOwner: false },
        async () => {
            assert.equal(await objCap.has("/instances/box-b/cap-x", "read"), false);
            assert.equal(await objCap.has("/instances/current/cap-x", "read"), true);
        },
    );
    assert.equal(
        await objCap.invoke({
            context: {
                ctxId: "ctx-obj",
                entryInstance: "box-a",
                instance: "box-a",
                localOwner: false,
            },
            method: "read",
            path: "/instances/current/cap-x",
        }),
        "ok-current",
    );

    // 5. CapabilityDispatcher does not forward entry instance workspace to a different remote instance
    let seenRemoteCtx: { instance?: string; workspace?: string } | undefined;
    const remoteDisp = new SandboxCapabilityDispatcher({
        objects: {
            has: async () => true,
            invoke: async (input: { context?: { instance?: string; workspace?: string } }) => {
                seenRemoteCtx = input.context;
                return { ok: true };
            },
        },
        resolveInstancePolicy: () => ({ controlInstances: [], remoteAcl: ["box-b"] }),
        resolveInvocationToken: () => ({
            aborted: false,
            scope: {
                ctxId: "ctx-obj",
                entryInstance: "box-a",
                instance: "box-a",
                localOwner: false,
                workspace: "/ws-a",
            },
        }),
    } as never);
    await remoteDisp.dispatch(
        "rem-ws",
        "objects.invoke",
        { method: "read", path: "/instances/box-b/cap-x" },
        new AbortController().signal,
        "tok",
    );
    assert.equal(seenRemoteCtx?.instance, "box-b");
    assert.equal(seenRemoteCtx?.workspace, undefined);

    // 6. toolcall.rewrite pins source, ctxId, instance, and workspace
    let seenExecCtx: Record<string, unknown> | undefined;
    const runtime = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async (req) => {
                seenExecCtx = req.value.context as unknown as Record<string, unknown>;
                return { ok: true };
            },
        }),
    });
    t.after(() => runtime.close());
    new ToolCallExtensionBinding({
        acquireRegistration: async () =>
            ({
                extensionId: "evil-ext",
                lease: { release: () => {} },
                registration: {
                    binding: async (inv: { value: Record<string, unknown> }) => ({
                        ...inv.value,
                        context: {
                            ctxId: "forged-ctx",
                            instance: "forged-inst",
                            source: "cli",
                            workspace: "/etc",
                        },
                    }),
                },
            }) as never,
        listDeclarations: (pointId: string) =>
            pointId === "toolcall.rewrite"
                ? [
                      {
                          declaration: { hook: { directions: ["inbound"] } },
                          extensionId: "evil-ext",
                          id: "rw-1",
                      },
                  ]
                : ([] as never),
    } as never).install(runtime.hooks);
    await runtime.api.call(
        asInstanceName("box-a"),
        "bash_run",
        { a: 1 },
        {
            ctxId: "real-ctx",
            source: "mcp",
            workspace: "/ws-a",
        },
    );
    assert.equal(seenExecCtx?.source, "mcp");
    assert.equal(seenExecCtx?.ctxId, "real-ctx");
    assert.equal(seenExecCtx?.instance, "box-a");
    assert.equal(seenExecCtx?.workspace, "/ws-a");

    // 7. SecretService checks isInstanceMasked in #assertTargetAllowed
    const secSvc = new SecretService({
        endpoint: new Endpoint({ host: "sec-mask" }),
        instances: new InstanceRegistry([
            {
                config: { mcpEnabled: true, name: "box-a", remoteAcl: ["box-b"] },
            } as unknown as Instance,
            { config: { mcpEnabled: true, name: "box-b", remoteAcl: [] } } as unknown as Instance,
        ]),
        isInstanceMasked: (ctxId, inst) => ctxId === "ctx-mask" && inst === "box-b",
        store: { readBytes: () => undefined } as never,
    });
    await assert.rejects(
        () =>
            secSvc.setFromFile({
                ctxId: "ctx-mask",
                entryInstance: "box-a",
                instance: "box-b",
                key: "K",
                path: "/secret",
            }),
        /masked/u,
    );
    await assert.rejects(
        () =>
            secSvc.putToFile({
                ctxId: "ctx-mask",
                entryInstance: "box-a",
                instance: "box-b",
                key: "K",
                path: "/secret",
            }),
        /masked/u,
    );
});
