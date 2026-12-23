import assert from "node:assert/strict";
import test from "node:test";

import {
    Type,
    compileCapabilityToObjectDefinition,
    defineCapabilityObject,
    objects as capabilityObjects,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import type { CodeObjectBinding } from "@portable-devshell/extension/code";
import {
    controlErrorCodes,
    createDefaultControlConfig,
    isInstanceExtensionEnabled,
    normalizeConfigInstanceDraft,
} from "@portable-devshell/shared";

import type { CodeObjectDescriptor, CodeObjectProvider } from "../../../../src/object/Api.ts";
import { ExtensionObjectCapabilityControl } from "../../../../src/extension/api/cap/object/index.ts";
import { CliExtensionCommandService } from "../../../../src/extension/api/point/cli/command/Service.ts";
import { syncCapabilityObjectHandlers } from "../../../../src/extension/api/point/capability/Guard.ts";
import {
    capabilityObjectsSandboxCodec,
    createCapabilityObjectSandboxBinding,
} from "../../../../src/extension/api/point/capability/index.ts";
import { McpExtensionService } from "../../../../src/extension/api/point/mcp/index.ts";
import {
    createControlExtensionPointRegistry,
    createControlExtensionSandboxPointRegistry,
} from "../../../../src/extension/registration/Points.ts";
import {
    buildCapabilityObjectDefinition,
    createObjectCore,
    ownerPrincipalFromControlSubject,
} from "../../../../src/object/Public.ts";
import { createObjectCoreCapabilityProvider } from "../../../../src/object/route/Providers.ts";
import { CodeService } from "../../../../src/object/sandbox/Eval.ts";
import { syncTestInstanceCaps, syncTestInstances } from "../../object/ObjectTestHarness.ts";
import { ToolCallRegistryState } from "../../../../src/toolcall/Registry.ts";
import { capCtx, deferred } from "./host/SandboxHarness.ts";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const OWNER = ownerPrincipalFromControlSubject({ id: "uid:1000", kind: "local-owner" })!;

function createCapCodeProvider(
    extensions: Parameters<typeof syncCapabilityObjectHandlers>[0]["extensions"],
    opts: {
        instances?: readonly { readonly id: string; readonly name: string }[];
        isExtensionEnabled?: (instance: string, extensionId: string) => boolean;
        remoteAcl?: readonly string[];
    } = {},
): { provider: CodeObjectProvider; sync: () => void } {
    const core = createObjectCore();
    const instances = opts.instances ?? [
        { id: UUID_A, name: "box-a" },
        { id: UUID_B, name: "box-b" },
    ];
    for (const inst of instances) {
        core.registry.upsertInstance({
            enabled: true,
            id: inst.id,
            name: inst.name,
            provider: "local",
            remoteAcl: opts.remoteAcl ?? [],
            status: "active",
        });
    }
    let disposeHandlers: (() => void) | undefined;
    const sync = () => {
        disposeHandlers?.();
        disposeHandlers = syncCapabilityObjectHandlers({
            dispatcher: core.dispatcher,
            extensions,
            isExtensionEnabled: opts.isExtensionEnabled,
        });
        for (const reg of extensions.listDeclarations(capabilityObjects.id)) {
            const decl = reg.declaration as CanonicalCapabilityObjectDescriptor;
            const def = buildCapabilityObjectDefinition(decl, reg.extensionId);
            core.registry.registerDefinition(def);
            if (decl.scopeLevel === "instance") {
                for (const inst of instances) {
                    core.registry.upsertCapability({
                        capabilityId: decl.id,
                        definitionId: def.id,
                        instanceId: inst.id,
                        status:
                            opts.isExtensionEnabled?.(inst.name, reg.extensionId) === false
                                ? "disabled"
                                : "active",
                    });
                }
            } else {
                core.registry.upsertControlObject(
                    `/extensions/${reg.extensionId}/${decl.id}`,
                    def.id,
                    "active",
                );
            }
        }
    };
    sync();
    return { provider: createObjectCoreCapabilityProvider(core), sync };
}
interface MockEntry {
    readonly binding: unknown;
    readonly declaration: unknown;
    readonly extensionId: string;
    readonly id: string;
    readonly pointId: string;
}

function createMockHost(
    entries: () => readonly MockEntry[],
    hooks?: {
        onAcquire?: (p: string, id: string) => Promise<void> | void;
        onLeaseRelease?: () => void;
    },
) {
    return {
        async acquireRegistration(pointId: string, id: string) {
            await hooks?.onAcquire?.(pointId, id);
            const found = entries().find((e) => e.pointId === pointId && e.id === id);
            if (!found) throw new Error(`Not found: ${pointId}/${id}`);
            return {
                extensionId: found.extensionId,
                lease: { release: () => hooks?.onLeaseRelease?.() } as never,
                registration: {
                    binding: found.binding,
                    declaration: found.declaration,
                    extensionId: found.extensionId,
                    id: found.id,
                    pointId: found.pointId,
                },
            };
        },
        listDeclarations: (pointId?: string) =>
            entries()
                .filter((e) => pointId === undefined || e.pointId === pointId)
                .map((e) => ({
                    declaration: e.declaration,
                    extensionId: e.extensionId,
                    generation: "gen-1",
                    id: e.id,
                    pointId: e.pointId,
                })),
        onChange: () => () => {},
    } as never;
}

const hasCode = (code: string) => (err: unknown) =>
    typeof err === "object" && err !== null && (err as { code?: string }).code === code;
const modelCliCtx = (instance: string, requestId: string) => ({
    context: { instanceReference: async () => undefined },
    ctxId: "ctx-1",
    entryInstance: instance,
    instance,
    requestId,
    signal: new AbortController().signal,
    workspace: "/ws",
});
const nativeCliCtx = (instance: string, requestId: string) => ({
    defaultInstance: instance,
    localOwner: true,
    requestId,
    signal: new AbortController().signal,
});
const syncCap = (
    core: ReturnType<typeof createObjectCore>,
    instances: ReturnType<typeof createDefaultControlConfig>["instances"],
    caps: readonly {
        descriptor: CanonicalCapabilityObjectDescriptor;
        extensionId: string;
        id: string;
    }[],
) =>
    syncTestInstanceCaps(
        core,
        instances,
        caps.map((c) => ({
            capabilityId: c.id,
            definition: compileCapabilityToObjectDefinition(c.descriptor),
            extensionId: c.extensionId,
        })),
    );

test("single defineCapabilityObject declaration drives PointRegistry, ObjectCore, Code Mode, Native/Model CLI, and MCP uniformly", async () => {
    const cap = defineCapabilityObject({
        id: "demo",
        requiresWorkspace: false,
        scopeLevel: "instance",
        summary: "Demo unified capability.",
        methods: [
            {
                cli: { aliases: ["put"], positionals: ["path"], shortFlags: { t: "ttlSeconds" } },
                input: Type.Object(
                    {
                        path: Type.String({ minLength: 1 }),
                        ttlSeconds: Type.Optional(Type.Integer({ minimum: 1 })),
                    },
                    { additionalProperties: false },
                ),
                mcp: { enabled: true, toolName: "demo_share" },
                mutating: true,
                name: "share",
                output: Type.Object(
                    { instance: Type.String(), path: Type.String() },
                    { additionalProperties: false },
                ),
                summary: "Create a demo share.",
                visibility: "caller",
            },
            {
                maintenanceWhenDisabled: true,
                mutating: false,
                name: "shares",
                summary: "List demo shares.",
                visibility: "caller",
            },
        ],
    });

    const pointRegistry = createControlExtensionPointRegistry();
    assert.ok(pointRegistry.ids().includes(capabilityObjects.id));
    assert.ok(createControlExtensionSandboxPointRegistry().ids().includes(capabilityObjects.id));
    const parsedDecl = pointRegistry.parseDeclaration(
        capabilityObjects.id,
        JSON.parse(JSON.stringify(cap.toJson())),
        "demo",
    );
    assert.equal(parsedDecl.id, "demo");

    const invoked: Array<{
        audience: string;
        input: unknown;
        instance?: string;
        localOwner: boolean;
        method: string;
    }> = [];
    const binding = {
        invoke: async (
            method: string,
            input: Record<string, unknown>,
            ctx: { audience: string; instance?: string; localOwner: boolean },
        ) => {
            invoked.push({
                audience: ctx.audience,
                input,
                ...(ctx.instance ? { instance: ctx.instance } : {}),
                localOwner: ctx.localOwner,
                method,
            });
            return method === "share"
                ? { instance: ctx.instance ?? "unknown", path: String(input.path ?? "") }
                : { items: [] };
        },
    };
    const host = createMockHost(() => [
        {
            binding,
            declaration: parsedDecl,
            extensionId: "demo",
            id: "demo",
            pointId: capabilityObjects.id,
        },
    ]);
    const cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({
            enabled: true,
            id: UUID_A,
            name: "box-a",
            provider: "local",
        }),
    );
    const isExtensionEnabled = (inst: string, extId: string) => {
        const f = cfg.instances.find((i) => i.name === inst);
        return f === undefined ? true : isInstanceExtensionEnabled(f.extensions, extId);
    };

    const objectCore = createObjectCore();
    syncTestInstances(objectCore, cfg.instances);
    syncCap(objectCore, cfg.instances, [
        { descriptor: cap.descriptor, extensionId: "demo", id: "demo" },
    ]);
    assert.equal(
        objectCore.dispatcher.explain(OWNER, "/instances/box-a/demo", "share").allowed,
        true,
    );

    const code = new CodeService({
        providers: [createCapCodeProvider(host, { isExtensionEnabled }).provider],
    });
    const cfgBefore = code.larkGrammar();
    assert.match(cfgBefore, /"demo"/u);
    assert.deepEqual(
        (
            await code.eval(
                { source: 'return await devshell.demo.share({ path: "./app.tgz" });' },
                {
                    principal: {
                        audience: "model",
                        instance: "box-a",
                        localOwner: false,
                        requestId: "req-code",
                        workspace: "/ws",
                    },
                },
            )
        ).value,
        { instance: "box-a", path: "./app.tgz" },
    );

    const nativeCli = new CliExtensionCommandService(host, {
        isExtensionEnabled,
        surface: "native",
    });
    const modelCli = new CliExtensionCommandService(host, { isExtensionEnabled, surface: "model" });
    assert.equal(nativeCli.has("demo"), true);
    assert.equal(modelCli.has("demo"), true);
    assert.equal(nativeCli.list()[0]?.instanceScoped, true);
    assert.deepEqual(
        await nativeCli.command(
            "demo",
            ["--instance", "box-a", "put", "./cli.bin", "-t", "30"],
            nativeCliCtx("box-a", "req-cli-n"),
        ),
        { kind: "json", value: { instance: "box-a", path: "./cli.bin" } },
    );
    assert.deepEqual(
        await modelCli.command("demo", ["shares"], modelCliCtx("box-a", "req-cli-m")),
        { kind: "json", value: { items: [] } },
    );

    const mcpService = new McpExtensionService(host, { isExtensionEnabled });
    const toolRegistry = new ToolCallRegistryState();
    const uninstallMcp = mcpService.install(toolRegistry);
    try {
        assert.ok(toolRegistry.listAll().some((e) => e.definition.name === "demo_share"));
        assert.deepEqual(
            (
                await mcpService.callTool(
                    "demo_share",
                    { path: "./mcp.tgz" },
                    { callId: "call-mcp-1", ctxId: "ctx-1", instance: "box-a", workspace: "/ws" },
                )
            ).structuredContent,
            { instance: "box-a", path: "./mcp.tgz" },
        );

        cfg.instances[0] = normalizeConfigInstanceDraft({
            enabled: true,
            extensions: { demo: { enabled: false } },
            id: UUID_A,
            name: "box-a",
            provider: "local",
        });
        syncCap(objectCore, cfg.instances, [
            { descriptor: cap.descriptor, extensionId: "demo", id: "demo" },
        ]);
        assert.equal(code.larkGrammar(), cfgBefore);

        await assert.rejects(
            () =>
                mcpService.callTool(
                    "demo_share",
                    { path: "./blocked.tgz" },
                    { callId: "call-mcp-2", ctxId: "ctx-1", instance: "box-a", workspace: "/ws" },
                ),
            hasCode(controlErrorCodes.invalidTarget),
        );
        await assert.rejects(
            () => modelCli.command("demo", ["shares"], modelCliCtx("box-a", "req-cli-m-blocked")),
            hasCode(controlErrorCodes.invalidTarget),
        );
        assert.deepEqual(
            await nativeCli.command(
                "demo",
                ["--instance", "box-a", "shares"],
                nativeCliCtx("box-a", "req-cli-o-maint"),
            ),
            { kind: "json", value: { items: [] } },
        );
        await assert.rejects(
            () =>
                nativeCli.command(
                    "demo",
                    ["--instance", "box-a", "share", "./denied.bin"],
                    nativeCliCtx("box-a", "req-cli-o-denied"),
                ),
            hasCode(controlErrorCodes.ownerAccessDenied),
        );
    } finally {
        uninstallMcp();
    }
    assert.equal(invoked.length, 5);
});

test("CodeExtensionObjectService.owns respects targetInstance, ToolCallRegistry hides disabled tools, and ObjectRegistry cleans uninstalled capabilities", async () => {
    const cap = defineCapabilityObject({
        id: "demo",
        methods: [{ mcp: { enabled: true }, name: "ping", summary: "Ping." }],
        scopeLevel: "instance",
        summary: "Demo.",
    });
    let installed = true;
    const host = createMockHost(() =>
        installed
            ? [
                  {
                      binding: cap.bind({ ping: () => ({ ok: true }) }),
                      declaration: cap.descriptor,
                      extensionId: "demo-ext",
                      id: "demo",
                      pointId: capabilityObjects.id,
                  },
              ]
            : [],
    );
    const enabledByInstance = new Map<string, boolean>([
        ["box-a", false],
        ["box-b", true],
    ]);
    const isExtensionEnabled = (inst: string, extId: string) =>
        extId === "demo-ext" ? (enabledByInstance.get(inst) ?? true) : true;

    const codeService = createCapCodeProvider(host, {
        isExtensionEnabled,
        remoteAcl: ["box-b"],
    }).provider;
    const principal = {
        audience: "model" as const,
        instance: "box-a",
        localOwner: false,
        requestId: "r1",
    };
    assert.equal(
        codeService.describe(principal, "box-a").some((d) => d.id === "demo"),
        false,
    );
    assert.equal(
        codeService.describe(principal, "box-b").some((d) => d.id === "demo"),
        true,
    );

    const toolRegistry = new ToolCallRegistryState({ isExtensionEnabled });
    const uninstall = new McpExtensionService(host, { isExtensionEnabled }).install(toolRegistry);
    try {
        const names = (inst?: string) =>
            (inst ? toolRegistry.list(inst) : toolRegistry.listAll()).map((e) => e.definition.name);
        assert.deepEqual(names("box-a"), []);
        assert.equal(toolRegistry.get("box-a", "demo_ping"), undefined);
        assert.deepEqual(names("box-b"), ["demo_ping"]);
        assert.deepEqual(names(), ["demo_ping"]);
        enabledByInstance.set("box-b", false);
        toolRegistry.refreshCatalog?.();
        assert.deepEqual(names("box-b"), []);
        assert.deepEqual(names(), ["demo_ping"]);
    } finally {
        uninstall();
    }

    const core = createObjectCore();
    const configured = [
        normalizeConfigInstanceDraft({
            enabled: true,
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            name: "box-a",
            provider: "local",
        }),
    ];
    syncTestInstances(core, configured);
    syncCap(core, configured, [
        { descriptor: cap.descriptor, extensionId: "demo-ext", id: "demo" },
    ]);
    assert.equal(core.dispatcher.explain(OWNER, "/instances/box-a/demo", "ping").allowed, true);
    installed = false;
    syncCap(core, configured, []);
    assert.equal(core.dispatcher.explain(OWNER, "/instances/box-a/demo", "ping").allowed, false);
    assert.equal(core.registry.getDefinition("demo"), undefined);
});

test("Code Mode requiresWorkspace overrides (direct + instance handle), async hot-disable mid-acquireRegistration, and initial attach disabledExtensions", async () => {
    const wsRequiredObj = defineCapabilityObject({
        id: "wsreq",
        methods: [
            { name: "noWsMethod", requiresWorkspace: false, summary: "Workspace-free override." },
            { name: "needsWsMethod", summary: "Inherits requiresWorkspace: true." },
        ],
        requiresWorkspace: true,
        scopeLevel: "instance",
        summary: "Workspace-required object.",
    });
    const wsHandleObj = defineCapabilityObject({
        callable: true,
        handleMethods: [
            { name: "freeOp", requiresWorkspace: false, summary: "Workspace-free handle op." },
            { name: "wsOp", requiresWorkspace: true, summary: "Workspace-required handle op." },
        ],
        id: "wshandle",
        methods: [{ name: "status", requiresWorkspace: false, summary: "Status." }],
        requiresWorkspace: true,
        scopeLevel: "instance",
        summary: "Callable handle with mixed workspace requirements.",
    });

    let releaseAcquire!: () => void;
    let pauseAcquire = false;
    let enabled = true;
    const bindingCalls: string[] = [];
    const host = createMockHost(
        () => [
            {
                binding: wsRequiredObj.bind({
                    needsWsMethod: () => {
                        bindingCalls.push("wsreq.needsWsMethod");
                        return { ok: true };
                    },
                    noWsMethod: () => {
                        bindingCalls.push("wsreq.noWsMethod");
                        return { ok: "no-ws" };
                    },
                }),
                declaration: wsRequiredObj.descriptor,
                extensionId: "wsreq-ext",
                id: "wsreq",
                pointId: capabilityObjects.id,
            },
            {
                binding: {
                    invoke: (_method: string, _input: unknown, ctx: { workspace?: string }) => {
                        bindingCalls.push("wshandle.status");
                        return ctx.workspace ?? null;
                    },
                    invokeHandle: (
                        _h: string,
                        method: string,
                        _i: unknown,
                        ctx: { instance?: string; workspace?: string },
                    ) => {
                        bindingCalls.push(`wshandle.handle.${method}`);
                        return {
                            instance: ctx.instance ?? null,
                            method,
                            workspace: ctx.workspace ?? null,
                        };
                    },
                    openHandle: () => {
                        bindingCalls.push("wshandle.openHandle");
                        return "h-1";
                    },
                },
                declaration: wsHandleObj.descriptor,
                extensionId: "wshandle-ext",
                id: "wshandle",
                pointId: capabilityObjects.id,
            },
        ],
        {
            onAcquire: async () => {
                if (pauseAcquire)
                    await new Promise<void>((r) => {
                        releaseAcquire = r;
                    });
            },
        },
    );

    const instDesc: CodeObjectDescriptor = {
        callable: true,
        extensionId: "instance",
        id: "instance",
        methods: [],
        scopeLevel: "control",
        summary: "Instance handle factory.",
    };
    const instProvider: CodeObjectProvider = {
        describe: () => [instDesc],
        describeGlobal: () => [instDesc],
        invoke: async () => ({}),
    };
    const isExtensionEnabled = () => enabled;
    const codeService = createCapCodeProvider(host, {
        isExtensionEnabled,
        remoteAcl: ["box-b"],
    }).provider;
    const code = new CodeService({ providers: [codeService, instProvider] });
    const noWs = {
        audience: "native" as const,
        instance: "box-a",
        localOwner: true,
        requestId: "r-nows",
    };
    const withWs = { ...noWs, requestId: "r-ws", workspace: "/ws" };

    for (const tc of [
        {
            expect: { ok: "no-ws" },
            principal: noWs,
            source: "return await devshell.wsreq.noWsMethod();",
        },
        {
            expect: { instance: "box-a", method: "freeOp", workspace: null },
            principal: noWs,
            source: "return await devshell.wshandle({}).freeOp();",
        },
        {
            expect: { instance: "box-a", method: "freeOp", workspace: null },
            principal: noWs,
            source: 'return await devshell.instance({ name: "box-a" }).wshandle({}).freeOp();',
        },
        {
            principal: noWs,
            reject: /workspace/iu,
            source: "return await devshell.wsreq.needsWsMethod();",
        },
        {
            principal: noWs,
            reject: /workspace/iu,
            source: "return await devshell.wshandle({}).wsOp();",
        },
        {
            principal: noWs,
            reject: /workspace/iu,
            source: 'return await devshell.instance({ name: "box-a" }).wshandle({}).wsOp();',
        },
        {
            expect: { instance: "box-a", method: "wsOp", workspace: "/ws" },
            principal: noWs,
            source: 'return await devshell.instance({ name: "box-a", workspace: "/ws" }).wshandle({}).wsOp();',
        },
        {
            expect: { instance: "box-a", method: "wsOp", workspace: "/ws" },
            principal: withWs,
            source: "return await devshell.wshandle({}).wsOp();",
        },
    ]) {
        if (tc.reject)
            await assert.rejects(
                code.eval({ source: tc.source }, { principal: tc.principal }),
                tc.reject,
            );
        else
            assert.deepEqual(
                (await code.eval({ source: tc.source }, { principal: tc.principal })).value,
                tc.expect,
            );
    }

    for (const principal of [
        withWs,
        { ...withWs, audience: "model" as const, localOwner: false },
    ]) {
        const result = await code.eval(
            {
                source: "return [await devshell.wshandle.status(), (await devshell.wshandle({}).wsOp()).workspace];",
            },
            { principal },
        );
        assert.deepEqual(result.value, ["/ws", "/ws"]);
    }
    const selected = await code.eval(
        {
            source: 'return await devshell.instance({ name: "box-b", workspace: "/selected" }).wshandle.status();',
        },
        { principal: withWs },
    );
    assert.equal(selected.value, "/selected");

    bindingCalls.length = 0;
    pauseAcquire = true;
    const cliService = new CliExtensionCommandService(host, {
        isExtensionEnabled,
        surface: "model",
    });
    const mCtx = (id: string) =>
        capCtx({
            audience: "model",
            instance: "box-a",
            localOwner: false,
            parentCallId: id,
            requestId: id,
        });
    for (const tc of [
        {
            pattern: /not available on instance "box-a"/u,
            run: () => codeService.invoke("wshandle", "status", {}, mCtx("r-async-1")),
        },
        {
            pattern: /not available on instance "box-a"/u,
            run: () => codeService.openHandle!("wshandle", {}, mCtx("r-async-2")),
        },
        {
            pattern: /unavailable on instance "box-a"/u,
            run: () =>
                cliService.command("wshandle", ["status"], modelCliCtx("box-a", "r-async-3")),
        },
    ]) {
        enabled = true;
        const pending = tc.run();
        await new Promise((r) => setTimeout(r, 5));
        enabled = false;
        releaseAcquire();
        await assert.rejects(pending, tc.pattern);
    }
    assert.deepEqual(bindingCalls, []);

    const registry = new ToolCallRegistryState();
    const registeredOnSource: string[][] = [];
    registry.registerAll([
        {
            _meta: { devshell: { extensionId: "disabled-ext" } },
            description: "Hidden",
            group: "demo",
            inputSchema: { type: "object" },
            name: "demo_hidden",
            outputSchema: { type: "object" },
        } as never,
    ]);
    const stopBind = registry.bind({
        changes: { onChange: () => () => {} },
        instances: {
            list: () => [
                {
                    config: {
                        disabledExtensions: ["disabled-ext"],
                        mcpEnabled: true,
                        name: "box-a",
                    },
                    toolCallHooks: {
                        registerContributor: () => () => {},
                        registerExecute: () => () => {},
                        registerReview: () => () => {},
                    } as never,
                    toolDefinitions: {
                        list: () => [],
                        register: (defs) => {
                            registeredOnSource.push(defs.map((d) => d.name));
                            return { dispose() {}, replace() {} };
                        },
                    },
                },
            ],
            onAdding: () => () => {},
        },
    });
    try {
        assert.deepEqual(registeredOnSource, [[]]);
        assert.deepEqual(registry.list("box-a"), []);
        assert.deepEqual(
            registry.listAll().map((e) => e.definition.name),
            ["demo_hidden"],
        );
    } finally {
        stopBind();
    }
});

test("overlapping capability generations keep their own handle IDs, help descriptors, and leases", async () => {
    const events: string[] = [];
    const paused = deferred(),
        resumed = deferred();
    const makeGen = (id: string, summary: string) => {
        const cap = defineCapabilityObject({
            callable: true,
            handleMethods: [
                { audiences: ["native"], input: {}, name: "pause", summary: "Pause." },
                {
                    audiences: ["native"],
                    input: {
                        properties: { id: { type: "string" } },
                        required: ["id"],
                        type: "object",
                    },
                    name: "read",
                    summary,
                },
            ],
            id: "session",
            methods: [],
            scopeLevel: "control",
            summary: "Sessions.",
        });
        const binding: CodeObjectBinding = {
            closeHandle: (h) => {
                events.push(`close ${id}:${h}`);
            },
            invoke: async () => undefined,
            invokeHandle: async (h, method, input) => {
                events.push(`${id}:${h}:${method}`);
                if (method === "pause") {
                    paused.resolve();
                    await resumed.promise;
                }
                return { gen: id, input };
            },
            openHandle: () => "1",
        };
        const registration = {
            declaration: cap.descriptor,
            extensionId: "sessions",
            generation: id,
            id: "session",
            pointId: capabilityObjects.id,
        };
        return {
            binding,
            lease: {
                generation: id,
                manifest: {} as never,
                registrations: {} as never,
                release: () => {
                    events.push(`release ${id}`);
                },
                retirementSignal: new AbortController().signal,
            },
            registration,
        };
    };
    let active = makeGen("old", "Read from old generation.");
    const { provider, sync } = createCapCodeProvider({
        acquireRegistration: async () => ({
            extensionId: "sessions",
            lease: active.lease,
            registration: { ...active.registration, binding: active.binding },
        }),
        listDeclarations: () => [active.registration],
    });
    const code = new CodeService({ providers: [provider] });
    const principal = { audience: "native" as const, localOwner: true, requestId: "test" };
    const old = code.eval(
        {
            source: 'const s = devshell.session(); await s.pause(); return { help: s.help(), data: await s.read({ id: "old" }) };',
        },
        { principal },
    );
    await paused.promise;
    active = makeGen("new", "Read from new generation.");
    sync();
    assert.deepEqual(
        (
            await code.eval(
                { source: 'return await devshell.session().read({ id: "new" });' },
                { principal },
            )
        ).value,
        { gen: "new", input: { id: "new" } },
    );
    resumed.resolve();
    const result = (await old).value as {
        data: { gen: string; input: { id: string } };
        help: string;
    };
    assert.deepEqual(result.data, { gen: "old", input: { id: "old" } });
    assert.match(result.help, /Read from old generation\./u);
    assert.deepEqual(events, [
        "old:1:pause",
        "new:1:read",
        "close new:1",
        "release new",
        "old:1:read",
        "close old:1",
        "release old",
    ]);
});

test("losing callability during open revokes invocation but still closes the original handle", async () => {
    const events: string[] = [];
    const base = {
        id: "session",
        methods: [{ name: "status", summary: "Status." }],
        scopeLevel: "control" as const,
        summary: "Sessions.",
    };
    let declaration = defineCapabilityObject({
        ...base,
        callable: true,
        handleMethods: [{ name: "read", summary: "Read." }],
    }).descriptor;
    const binding = {
        closeHandle: (id: string) => events.push(`close ${id}`),
        invokeHandle: () => events.push("invoke"),
        openHandle: () => {
            declaration = defineCapabilityObject(base).descriptor;
            sync();
            return "1";
        },
    };
    const host = createMockHost(
        () => [
            {
                binding,
                declaration,
                extensionId: "sessions",
                id: base.id,
                pointId: capabilityObjects.id,
            },
        ],
        { onLeaseRelease: () => events.push("release") },
    );
    const { provider, sync } = createCapCodeProvider(host);
    const code = new CodeService({ providers: [provider] });
    await assert.rejects(
        code.eval(
            { source: "return await devshell.session().read();" },
            { principal: { audience: "native", localOwner: true, requestId: "test" } },
        ),
        /is not active/u,
    );
    assert.deepEqual(events, ["close 1", "release"]);
});

test("capabilityObjectsSandboxCodec bridges invocation.io stdin/stdout/stderr/requestInput and omits io when absent", async () => {
    const cap = defineCapabilityObject({
        id: "stdin-demo",
        methods: [{ name: "echo", summary: "Read stdin and write stdout." }],
        scopeLevel: "instance",
        summary: "Sandbox IO demo.",
    });
    const binding = cap.bind({
        echo: async (_input, ctx) => {
            if (!ctx.io) return { hasIo: false, text: "" };
            await ctx.io.requestInput({ raw: true });
            const chunks: Uint8Array[] = [];
            for (let c = await ctx.io.readInput(); c !== undefined; c = await ctx.io.readInput())
                chunks.push(c);
            const text = Buffer.concat(chunks).toString("utf8");
            await ctx.io.writeStdout(`out:${text}`);
            await ctx.io.writeStderr(`err:${text}`);
            return { hasIo: true, text };
        },
    });
    const validationCtx = {
        codeDirectory: "/tmp/stdin-demo",
        declaration: cap.descriptor,
        extensionId: "stdin-demo",
        id: "stdin-demo",
        pointId: capabilityObjects.id,
    };
    const descriptor = capabilityObjectsSandboxCodec.describeBinding(binding, validationCtx);
    const sandboxBinding = createCapabilityObjectSandboxBinding(descriptor, validationCtx, {
        invokeBinding: async (
            _p: string,
            _id: string,
            payload: unknown,
            options?: {
                interfacePort?: { request(op: string, input?: unknown): Promise<unknown> };
                signal?: AbortSignal;
            },
        ) =>
            capabilityObjectsSandboxCodec.invokeBinding(
                binding,
                payload as never,
                options?.signal ?? new AbortController().signal,
                {
                    ...validationCtx,
                    requestInterface: async (op: string, input?: unknown) => {
                        assert.ok(options?.interfacePort, "expected sandbox interfacePort");
                        return options.interfacePort.request(op, input) as never;
                    },
                },
            ),
    } as never);

    assert.deepEqual(
        await sandboxBinding.invoke(
            "echo",
            {},
            capCtx({
                audience: "model",
                instance: "box-a",
                localOwner: false,
                parentCallId: "call-1",
                requestId: "r-no-io",
            }),
        ),
        { hasIo: false, text: "" },
    );

    const stdinQueue = [new Uint8Array(Buffer.from("sec")), new Uint8Array(Buffer.from("ret"))];
    const stdout: string[] = [],
        stderr: string[] = [],
        requestedRaw: boolean[] = [];
    const result = await sandboxBinding.invoke(
        "echo",
        {},
        capCtx({
            instance: "box-a",
            io: {
                readInput: async () => stdinQueue.shift(),
                requestInput: async (opts) => {
                    requestedRaw.push(opts?.raw === true);
                },
                writeStderr: async (c) => {
                    stderr.push(c);
                },
                writeStdout: async (c) => {
                    stdout.push(c);
                },
            },
            parentCallId: "call-2",
            requestId: "r-with-io",
        }),
    );
    assert.deepEqual(result, { hasIo: true, text: "secret" });
    assert.deepEqual(requestedRaw, [true]);
    assert.deepEqual(stdout, ["out:secret"]);
    assert.deepEqual(stderr, ["err:secret"]);
});

test("ExtensionObjectCapabilityControl routes through ObjectDispatcher with dependency, SpaceProjection, and audit enforcement; subscribe guards stream handlers", async (t) => {
    const cap = defineCapabilityObject({
        id: "sec",
        scopeLevel: "instance",
        summary: "Secured.",
        methods: [
            { name: "read", summary: "Read." },
            { audiences: ["native"], name: "admin", summary: "Admin.", visibility: "owner" },
        ],
    });
    const ctrlCap = defineCapabilityObject({
        id: "hub",
        scopeLevel: "control",
        summary: "Control hub.",
        methods: [{ name: "ping", summary: "Ping." }],
    });
    const streamCap = defineCapabilityObject({
        id: "live",
        scopeLevel: "instance",
        summary: "Streaming.",
        methods: [
            {
                audiences: ["native"],
                name: "subscribe",
                summary: "Subscribe.",
                visibility: "owner",
            },
        ],
    });
    const audits: Array<{
        actor: { kind: string; extensionId?: string };
        decision: string;
        layer?: string;
        method?: string;
        path: string;
    }> = [];
    const objCore = createObjectCore({
        onAuthAudit: (event) => {
            audits.push({
                actor: event.actor,
                decision: event.decision,
                ...(event.layer === undefined ? {} : { layer: event.layer }),
                ...(event.method === undefined ? {} : { method: event.method }),
                path: event.path,
            });
        },
    });
    t.after(() => objCore.dispose());

    const UUID_ENTRY = "33333333-3333-4333-8333-333333333333";
    const UUID_MASKED = "44444444-4444-4444-8444-444444444444";
    const UUID_DENIED = "55555555-5555-4555-8555-555555555555";
    const UUID_DISABLED = "66666666-6666-4666-8666-666666666666";
    for (const inst of [
        {
            controlMounts: { "/extensions/prov/hub": ["ping"] },
            id: UUID_ENTRY,
            name: "entry-a",
            remoteAcl: ["box-a", "masked-box", "disabled-box"],
        },
        { id: UUID_A, name: "box-a", remoteAcl: [] },
        { id: UUID_MASKED, name: "masked-box", remoteAcl: [] },
        { id: UUID_DENIED, name: "denied-box", remoteAcl: [] },
        { id: UUID_DISABLED, name: "disabled-box", remoteAcl: [] },
    ]) {
        objCore.registry.upsertInstance({
            ...(inst.controlMounts === undefined ? {} : { controlMounts: inst.controlMounts }),
            enabled: true,
            id: inst.id,
            name: inst.name,
            provider: "local",
            remoteAcl: inst.remoteAcl,
            status: "active",
        });
    }
    objCore.registry.upsertContext({
        ctxId: "ctx-1",
        entryInstanceId: UUID_ENTRY,
        maskedInstanceIds: [UUID_MASKED],
    });
    objCore.registry.registerDefinition(buildCapabilityObjectDefinition(cap.descriptor, "prov"));
    objCore.registry.registerDefinition(
        buildCapabilityObjectDefinition(ctrlCap.descriptor, "prov"),
    );
    objCore.registry.registerDefinition({
        id: "builtin.admin",
        kind: "control",
        methods: [{ name: "get", visibility: "owner" }],
        scope: "control",
    });
    objCore.registry.upsertControlObject("/control/admin", "builtin.admin", "active");
    objCore.registry.upsertControlObject("/extensions/prov/hub", "hub", "active", "capability");
    for (const [id, status] of [
        [UUID_ENTRY, "active"],
        [UUID_A, "active"],
        [UUID_MASKED, "active"],
        [UUID_DENIED, "active"],
        [UUID_DISABLED, "disabled"],
    ] as const) {
        objCore.registry.upsertCapability({
            capabilityId: "sec",
            definitionId: "sec",
            instanceId: id,
            status,
        });
    }

    let lastEntry: string | undefined;
    let lastCallerExt: string | undefined;
    const host = {
        acquireRegistration: async (_pointId: string, id: string) => ({
            lease: { release() {} },
            registration: {
                binding: {
                    invoke: async (_m: string, _i: unknown, ctx: { entryInstance?: string }) => {
                        lastEntry = ctx.entryInstance;
                        return id === "hub" ? "pong" : "ok";
                    },
                },
                declaration: id === "hub" ? ctrlCap.descriptor : cap.descriptor,
                extensionId: "prov",
                id,
            },
        }),
        acquireRegistrationForCaller: async (
            callerExtensionId: string | undefined,
            _pointId: string,
            id: string,
        ) => {
            lastCallerExt = callerExtensionId;
            return await host.acquireRegistration(_pointId, id);
        },
        getCatalogExtension: (id: string) =>
            id === "prov" ? { manifest: { version: "1.0.0" } } : undefined,
        listDeclarations: () => [
            {
                declaration: cap.descriptor,
                extensionId: "prov",
                generation: "g1",
                id: "sec",
                pointId: capabilityObjects.id,
            },
            {
                declaration: ctrlCap.descriptor,
                extensionId: "prov",
                generation: "g1",
                id: "hub",
                pointId: capabilityObjects.id,
            },
        ],
    };
    const disposeHandlers = syncCapabilityObjectHandlers({
        dispatcher: objCore.dispatcher,
        extensions: host as never,
        isExtensionEnabled: (inst) => inst !== "disabled-box",
    });
    t.after(() => disposeHandlers());

    const ctrl = new ExtensionObjectCapabilityControl({
        allowed: true,
        callerExtensionId: "caller",
        dispatcher: () => objCore.dispatcher,
        host: () => host as never,
        manifest: { extensionDependencies: { prov: "^1.0.0" } } as never,
        registry: () => objCore.registry,
    });
    assert.deepEqual(
        [
            await ctrl.has("/extensions/wrong/hub", "ping"),
            await ctrl.has("/extensions/prov/hub", "ping"),
            await ctrl.has("/instances/box-a/sec", "read"),
            await ctrl.has("/instances/disabled-box/sec", "read"),
            await ctrl.has("/control/admin", "get"),
        ],
        [false, true, true, false, false],
    );
    await assert.rejects(
        () => ctrl.invoke({ method: "ping", path: "/extensions/wrong/hub" }),
        /unavailable/iu,
    );
    await assert.rejects(
        () => ctrl.invoke({ context: { localOwner: true }, method: "get", path: "/control/admin" }),
        /unavailable/iu,
    );
    await assert.rejects(
        () =>
            ctrl.invoke({
                context: { localOwner: true },
                method: "missing",
                path: "/extensions/prov/hub",
            }),
        hasCode(controlErrorCodes.invalidTarget),
    );
    // Semver mismatch rejects before dispatching
    const badSemverCtrl = new ExtensionObjectCapabilityControl({
        allowed: true,
        callerExtensionId: "caller",
        dispatcher: () => objCore.dispatcher,
        host: () => host as never,
        manifest: { extensionDependencies: { prov: "^2.0.0" } } as never,
        registry: () => objCore.registry,
    });
    assert.equal(await badSemverCtrl.has("/instances/box-a/sec", "read"), false);
    await assert.rejects(
        () =>
            badSemverCtrl.invoke({
                context: { localOwner: true },
                method: "read",
                path: "/instances/box-a/sec",
            }),
        /unavailable/iu,
    );

    // Model caller cannot invoke owner-only method (masked as invalidTarget/notFound and audited as visibility deny)
    await assert.rejects(
        () =>
            ctrl.invoke({
                context: { entryInstance: "entry-a", localOwner: false },
                method: "admin",
                path: "/instances/box-a/sec",
            }),
        hasCode(controlErrorCodes.invalidTarget),
    );
    assert.equal(audits.at(-1)?.decision, "deny");
    assert.equal(audits.at(-1)?.layer, "visibility");
    assert.equal(audits.at(-1)?.actor.kind, "extension");
    assert.equal(audits.at(-1)?.actor.extensionId, "caller");

    // Disabled capability on disabled-box is denied via ObjectDispatcher
    await assert.rejects(
        () =>
            ctrl.invoke({
                context: { entryInstance: "entry-a", localOwner: false },
                method: "read",
                path: "/instances/disabled-box/sec",
            }),
        hasCode(controlErrorCodes.invalidTarget),
    );
    assert.equal(audits.at(-1)?.decision, "deny");
    assert.equal(audits.at(-1)?.layer, "status");

    // remoteAcl blocks denied-box
    await assert.rejects(
        () =>
            ctrl.invoke({
                context: { ctxId: "ctx-1", entryInstance: "entry-a", localOwner: false },
                method: "read",
                path: "/instances/denied-box/sec",
            }),
        hasCode(controlErrorCodes.invalidTarget),
    );
    assert.equal(audits.at(-1)?.decision, "deny");
    assert.equal(audits.at(-1)?.layer, "remote-acl");

    // Context mask blocks masked-box
    await assert.rejects(
        () =>
            ctrl.invoke({
                context: { ctxId: "ctx-1", entryInstance: "entry-a", localOwner: false },
                method: "read",
                path: "/instances/masked-box/sec",
            }),
        hasCode(controlErrorCodes.invalidTarget),
    );
    assert.equal(audits.at(-1)?.decision, "deny");
    assert.equal(audits.at(-1)?.layer, "mask");

    // Missing entryInstance & instance fails closed (never falls back to target pathInstance to bypass remoteAcl)
    await assert.rejects(
        () =>
            ctrl.invoke({
                context: { localOwner: false },
                method: "read",
                path: "/instances/denied-box/sec",
            }),
        hasCode(controlErrorCodes.invalidTarget),
    );
    await assert.rejects(
        () =>
            ctrl.invoke({
                method: "read",
                path: "/instances/box-a/sec",
            }),
        hasCode(controlErrorCodes.invalidTarget),
    );

    // Stateful ctxId without explicit entryInstance resolves entryInstance from the context record (never context.instance),
    // allowing permitted remote targets (box-a) while still denying blocked ones (denied-box).
    lastEntry = undefined;
    lastCallerExt = undefined;
    assert.equal(
        await ctrl.invoke({
            context: { ctxId: "ctx-1", instance: "box-a", localOwner: false },
            method: "read",
            path: "/instances/box-a/sec",
        }),
        "ok",
    );
    assert.equal(lastEntry, "entry-a");
    assert.equal(lastCallerExt, "caller");
    await assert.rejects(
        () =>
            ctrl.invoke({
                context: { ctxId: "ctx-1", instance: "denied-box", localOwner: false },
                method: "read",
                path: "/instances/denied-box/sec",
            }),
        hasCode(controlErrorCodes.invalidTarget),
    );
    assert.equal(audits.at(-1)?.decision, "deny");
    assert.equal(audits.at(-1)?.layer, "remote-acl");

    // Allowed cross-extension instance call passes through ObjectDispatcher, preserves entryInstance & callerExtensionId, and audits allow
    assert.equal(
        await ctrl.invoke({
            context: { ctxId: "ctx-1", entryInstance: "entry-a", localOwner: false },
            method: "read",
            path: "/instances/box-a/sec",
        }),
        "ok",
    );
    assert.equal(lastEntry, "entry-a");
    assert.equal(lastCallerExt, "caller");
    assert.equal(audits.at(-1)?.decision, "allow");
    assert.equal(audits.at(-1)?.actor.extensionId, "caller");

    // controlMounts allows entry-a model caller to invoke mounted control capability /extensions/prov/hub#ping
    assert.equal(
        await ctrl.invoke({
            context: { ctxId: "ctx-1", entryInstance: "entry-a", localOwner: false },
            method: "ping",
            path: "/extensions/prov/hub",
        }),
        "pong",
    );
    // Unmounted entry instance (box-a has no controlMounts) is denied on /extensions/prov/hub
    await assert.rejects(
        () =>
            ctrl.invoke({
                context: { entryInstance: "box-a", localOwner: false },
                method: "ping",
                path: "/extensions/prov/hub",
            }),
        hasCode(controlErrorCodes.invalidTarget),
    );
    assert.equal(audits.at(-1)?.layer, "space");

    // Owner call succeeds on owner-only method
    assert.equal(
        await ctrl.invoke({
            context: { localOwner: true },
            method: "admin",
            path: "/instances/box-a/sec",
        }),
        "ok",
    );

    let seenTimeout: string | undefined = "sentinel";
    const sb = createCapabilityObjectSandboxBinding(
        { kind: "codeObject", supportsHandles: false, supportsSubscribe: true },
        { codeDirectory: "/tmp", extensionId: "prov", id: "live" },
        {
            invokeBinding: async (
                _p: string,
                _id: string,
                _in: unknown,
                opts?: { timeoutLabel?: string },
            ) => {
                seenTimeout = opts?.timeoutLabel;
                return null;
            },
        } as never,
    );
    await sb.subscribe!(
        { close: async () => {}, send: async () => {}, write: async () => {} },
        {},
        capCtx({ instance: "box-a" }),
    );
    assert.equal(seenTimeout, undefined);

    const core = createObjectCore(),
        cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({
            enabled: true,
            id: UUID_A,
            name: "box-a",
            provider: "local",
        }),
    );
    syncTestInstances(core, cfg.instances);
    syncCap(core, cfg.instances, [
        { descriptor: cap.descriptor, extensionId: "prov", id: "sec" },
        { descriptor: streamCap.descriptor, extensionId: "prov", id: "live" },
    ]);
    const dispose = syncCapabilityObjectHandlers({
        dispatcher: core.dispatcher,
        isExtensionEnabled: () => false,
        extensions: createMockHost(() => [
            {
                binding: { invoke: async () => null },
                declaration: cap.descriptor,
                extensionId: "prov",
                id: "sec",
                pointId: capabilityObjects.id,
            },
            {
                binding: { invoke: async () => null, subscribe: async () => {} },
                declaration: streamCap.descriptor,
                extensionId: "prov",
                id: "live",
                pointId: capabilityObjects.id,
            },
        ]),
    });
    assert.deepEqual(
        [core.dispatcher.hasStreamHandler("sec"), core.dispatcher.hasStreamHandler("live")],
        [false, true],
    );
    await assert.rejects(
        () =>
            core.dispatcher.subscribe(
                OWNER,
                "/instances/box-a/live",
                {
                    close: async () => {},
                    onCancel: () => () => {},
                    onClose: () => () => {},
                    send: async () => {},
                    write: async () => {},
                } as never,
                {},
            ),
        hasCode(controlErrorCodes.ownerAccessDenied),
    );
    dispose();
});
