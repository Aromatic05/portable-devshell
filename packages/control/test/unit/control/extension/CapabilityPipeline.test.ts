import assert from "node:assert/strict";
import test from "node:test";

import {
    Type,
    compileCapabilityToObjectDefinition,
    defineCapabilityObject,
    objects as capabilityObjects,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import { modelCommands } from "@portable-devshell/extension/cli";
import {
    controlErrorCodes,
    createDefaultControlConfig,
    isInstanceExtensionEnabled,
    normalizeConfigInstanceDraft,
} from "@portable-devshell/shared";

import type { CodeObjectDescriptor, CodeObjectProvider } from "../../../../src/code/Api.ts";
import { CodeService } from "../../../../src/code/Service.ts";
import { CliExtensionCommandService } from "../../../../src/extension/api/point/cli/command/Service.ts";
import {
    codeObjectsSandboxCodec,
    createCodeObjectSandboxBindingForPoint,
} from "../../../../src/extension/api/point/code/Sandbox.ts";
import { CodeExtensionObjectService } from "../../../../src/extension/api/point/code/Service.ts";
import { McpExtensionService } from "../../../../src/extension/api/point/mcp/index.ts";
import {
    createControlExtensionPointRegistry,
    createControlExtensionSandboxPointRegistry,
} from "../../../../src/extension/registration/Points.ts";
import {
    createObjectCore,
    ownerPrincipalFromControlSubject,
    registerBuiltInObjectCoreDefinitions,
    syncObjectCoreConfiguredInstances,
    syncObjectCoreInstanceCapabilities,
} from "../../../../src/object/Public.ts";
import { ToolCallRegistryState } from "../../../../src/toolcall/Registry.ts";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const OWNER = ownerPrincipalFromControlSubject({ id: "uid:1000", kind: "local-owner" })!;

interface MockHostEntry {
    readonly binding: unknown;
    readonly declaration: unknown;
    readonly extensionId: string;
    readonly id: string;
    readonly pointId: string;
}

function createMockHost(
    entries: () => readonly MockHostEntry[],
    hooks?: {
        readonly onAcquire?: (pointId: string, id: string) => Promise<void> | void;
        readonly onLeaseRelease?: () => void;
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
        listDeclarations(pointId?: string) {
            return entries()
                .filter((e) => pointId === undefined || e.pointId === pointId)
                .map((e) => ({
                    declaration: e.declaration,
                    extensionId: e.extensionId,
                    generation: "gen-1",
                    id: e.id,
                    pointId: e.pointId,
                }));
        },
        onChange: () => () => {},
    } as never;
}

function hasErrorCode(code: string) {
    return (err: unknown) =>
        typeof err === "object" && err !== null && (err as { code?: string }).code === code;
}

function modelCliCtx(instance: string, requestId: string) {
    return {
        context: { instanceReference: async () => undefined },
        ctxId: "ctx-1",
        entryInstance: instance,
        instance,
        requestId,
        signal: new AbortController().signal,
        workspace: "/ws",
    };
}

function nativeCliCtx(instance: string, requestId: string) {
    return {
        defaultInstance: instance,
        localOwner: true,
        requestId,
        signal: new AbortController().signal,
    };
}

function syncCap(
    core: ReturnType<typeof createObjectCore>,
    instances: ReturnType<typeof createDefaultControlConfig>["instances"],
    caps: readonly { readonly descriptor: CanonicalCapabilityObjectDescriptor; readonly extensionId: string; readonly id: string }[],
) {
    syncObjectCoreInstanceCapabilities(
        core,
        instances,
        caps.map((c) => ({
            capabilityId: c.id,
            definition: compileCapabilityToObjectDefinition(c.descriptor),
            extensionId: c.extensionId,
        })),
    );
}

test("single defineCapabilityObject declaration drives PointRegistry, ObjectCore, Code Mode, Native/Model CLI, and MCP uniformly", async () => {
    const cap = defineCapabilityObject({
        id: "demo",
        methods: [
            {
                cli: { aliases: ["put"], positionals: ["path"], shortFlags: { t: "ttlSeconds" } },
                input: Type.Object(
                    { path: Type.String({ minLength: 1 }), ttlSeconds: Type.Optional(Type.Integer({ minimum: 1 })) },
                    { additionalProperties: false },
                ),
                mcp: { enabled: true, toolName: "demo_share" },
                mutating: true,
                name: "share",
                output: Type.Object({ instance: Type.String(), path: Type.String() }, { additionalProperties: false }),
                summary: "Create a demo share.",
                visibility: "caller",
            },
            { maintenanceWhenDisabled: true, mutating: false, name: "shares", summary: "List demo shares.", visibility: "caller" },
        ],
        requiresWorkspace: false,
        scopeLevel: "instance",
        summary: "Demo unified capability.",
    });

    // 1. PointRegistry & Sandbox codec parity validates canonical JSON IR directly.
    const pointRegistry = createControlExtensionPointRegistry();
    const sandboxRegistry = createControlExtensionSandboxPointRegistry();
    assert.ok(pointRegistry.ids().includes(capabilityObjects.id));
    assert.ok(sandboxRegistry.ids().includes(capabilityObjects.id));
    const parsedDecl = pointRegistry.parseDeclaration(
        capabilityObjects.id,
        JSON.parse(JSON.stringify(cap.toJson())),
        "demo",
    );
    assert.equal(parsedDecl.id, "demo");

    // 2. Shared mock ExtensionHost holding ONLY the single `capability.objects` registration.
    const invoked: Array<{ audience: string; input: unknown; instance?: string; localOwner: boolean; method: string }> = [];
    const binding = {
        invoke: async (method: string, input: Record<string, unknown>, ctx: { audience: string; instance?: string; localOwner: boolean }) => {
            invoked.push({
                audience: ctx.audience,
                input,
                ...(ctx.instance === undefined ? {} : { instance: ctx.instance }),
                localOwner: ctx.localOwner,
                method,
            });
            return method === "share"
                ? { instance: ctx.instance ?? "unknown", path: String(input.path ?? "") }
                : { items: [] };
        },
    };
    const host = createMockHost(() => [
        { binding, declaration: parsedDecl, extensionId: "demo", id: "demo", pointId: capabilityObjects.id },
    ]);

    const cfg = createDefaultControlConfig();
    cfg.instances.push(normalizeConfigInstanceDraft({ enabled: true, id: UUID_A, name: "box-a", provider: "local" }));
    const isExtensionEnabled = (instanceName: string, extensionId: string) => {
        const found = cfg.instances.find((item) => item.name === instanceName);
        return found === undefined ? true : isInstanceExtensionEnabled(found.extensions, extensionId);
    };

    // 3. Object Core syncs from canonical IR.
    const objectCore = createObjectCore();
    registerBuiltInObjectCoreDefinitions(objectCore);
    syncObjectCoreConfiguredInstances(objectCore, cfg.instances);
    syncCap(objectCore, cfg.instances, [{ descriptor: cap.descriptor, extensionId: "demo", id: "demo" }]);
    assert.equal(objectCore.dispatcher.explain(OWNER, "/instances/box-a/demo", "share").allowed, true);

    // 4. Code Mode projects from the same registration.
    const code = new CodeService({ providers: [new CodeExtensionObjectService(host, undefined, { isExtensionEnabled })] });
    const cfgBefore = code.larkGrammar();
    assert.match(cfgBefore, /"demo"/u);
    const evalRes = await code.eval(
        { source: 'return await devshell.demo.share({ path: "./app.tgz" });' },
        { principal: { audience: "model", instance: "box-a", localOwner: false, requestId: "req-code", workspace: "/ws" } },
    );
    assert.deepEqual(evalRes.value, { instance: "box-a", path: "./app.tgz" });

    // 5. Native & Model CLI project from the same registration (alias, positional, short flag).
    const nativeCli = new CliExtensionCommandService(host, { isExtensionEnabled, surface: "native" });
    const modelCli = new CliExtensionCommandService(host, { isExtensionEnabled, surface: "model" });
    assert.equal(nativeCli.has("demo"), true);
    assert.equal(modelCli.has("demo"), true);
    assert.equal(nativeCli.list()[0]?.instanceScoped, true);
    assert.deepEqual(
        await nativeCli.command("demo", ["--instance", "box-a", "put", "./cli.bin", "-t", "30"], nativeCliCtx("box-a", "req-cli-n")),
        { kind: "json", value: { instance: "box-a", path: "./cli.bin" } },
    );
    assert.deepEqual(
        await modelCli.command("demo", ["shares"], modelCliCtx("box-a", "req-cli-m")),
        { kind: "json", value: { items: [] } },
    );

    // 6. MCP projects opt-in methods into ToolCallRegistryState and invokes through the same binding.
    const mcpService = new McpExtensionService(host, { isExtensionEnabled });
    const toolRegistry = new ToolCallRegistryState();
    const uninstallMcp = mcpService.install(toolRegistry);
    try {
        assert.ok(toolRegistry.listAll().some((e) => e.definition.name === "demo_share"));
        const mcpRes = await mcpService.callTool("demo_share", { path: "./mcp.tgz" }, { callId: "call-mcp-1", ctxId: "ctx-1", instance: "box-a", workspace: "/ws" });
        assert.deepEqual(mcpRes.structuredContent, { instance: "box-a", path: "./mcp.tgz" });

        // 7. Hot-disable `[extensions.demo] enabled = false` on box-a.
        cfg.instances[0] = normalizeConfigInstanceDraft({
            enabled: true,
            extensions: { demo: { enabled: false } },
            id: UUID_A,
            name: "box-a",
            provider: "local",
        });
        syncCap(objectCore, cfg.instances, [{ descriptor: cap.descriptor, extensionId: "demo", id: "demo" }]);
        assert.equal(code.larkGrammar(), cfgBefore);

        await assert.rejects(
            () => mcpService.callTool("demo_share", { path: "./blocked.tgz" }, { callId: "call-mcp-2", ctxId: "ctx-1", instance: "box-a", workspace: "/ws" }),
            hasErrorCode(controlErrorCodes.invalidTarget),
        );
        await assert.rejects(
            () => modelCli.command("demo", ["shares"], modelCliCtx("box-a", "req-cli-m-blocked")),
            hasErrorCode(controlErrorCodes.invalidTarget),
        );
        assert.deepEqual(
            await nativeCli.command("demo", ["--instance", "box-a", "shares"], nativeCliCtx("box-a", "req-cli-o-maint")),
            { kind: "json", value: { items: [] } },
        );
        await assert.rejects(
            () => nativeCli.command("demo", ["--instance", "box-a", "share", "./denied.bin"], nativeCliCtx("box-a", "req-cli-o-denied")),
            hasErrorCode(controlErrorCodes.ownerAccessDenied),
        );
    } finally {
        uninstallMcp();
    }
    assert.equal(invoked.length, 5);
});

test("CodeExtensionObjectService.owns respects targetInstance, ToolCallRegistry hides disabled extension tools while keeping listAll stable, and syncObjectCore cleans uninstalled capabilities", async () => {
    const cap = defineCapabilityObject({
        id: "demo",
        methods: [{ mcp: { enabled: true }, name: "ping", summary: "Ping." }],
        scopeLevel: "instance",
        summary: "Demo.",
    });
    let installed = true;
    const host = createMockHost(() =>
        installed
            ? [{ binding: cap.bind({ ping: () => ({ ok: true }) }), declaration: cap.descriptor, extensionId: "demo-ext", id: "demo", pointId: capabilityObjects.id }]
            : [],
    );

    const enabledByInstance = new Map<string, boolean>([["box-a", false], ["box-b", true]]);
    const isExtensionEnabled = (instance: string, extId: string) =>
        extId === "demo-ext" ? (enabledByInstance.get(instance) ?? true) : true;

    // 1. CodeExtensionObjectService.owns() uses targetInstance (not just principal.instance).
    const codeService = new CodeExtensionObjectService(host as never, undefined, { isExtensionEnabled });
    const principal = { audience: "model" as const, instance: "box-a", localOwner: false, requestId: "r1" };
    assert.equal(codeService.owns("demo", principal, "box-a"), false);
    assert.equal(codeService.owns("demo", principal, "box-b"), true);

    // 2. ToolCallRegistry hides disabled extension MCP tools per-instance while listAll() stays complete.
    const toolRegistry = new ToolCallRegistryState({ isExtensionEnabled });
    const uninstall = new McpExtensionService(host as never, { isExtensionEnabled }).install(toolRegistry);
    try {
        const names = (inst?: string) => (inst ? toolRegistry.list(inst) : toolRegistry.listAll()).map((e) => e.definition.name);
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

    // 3. syncObjectCoreInstanceCapabilities cleans up uninstalled extension capabilities.
    const core = createObjectCore();
    const configured = [
        normalizeConfigInstanceDraft({ enabled: true, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "box-a", provider: "local" }),
    ];
    syncObjectCoreConfiguredInstances(core, configured, () => []);
    syncCap(core, configured, [{ descriptor: cap.descriptor, extensionId: "demo-ext", id: "demo" }]);
    assert.equal(core.dispatcher.explain(OWNER, "/instances/box-a/demo", "ping").allowed, true);
    installed = false;
    syncCap(core, configured, []);
    assert.equal(core.dispatcher.explain(OWNER, "/instances/box-a/demo", "ping").allowed, false);
    assert.equal(core.registry.getDefinition("demo"), undefined);
});

test("Code Mode method-level requiresWorkspace, async hot-disable during acquireRegistration, and initial ToolCallRegistry attach disabledExtensions", async () => {
    const wsRequiredObj = defineCapabilityObject({
        id: "wsreq",
        methods: [
            { name: "noWsMethod", requiresWorkspace: false, summary: "Workspace-free override." },
            { name: "needsWsMethod", summary: "Inherits object requiresWorkspace: true." },
        ],
        requiresWorkspace: true,
        scopeLevel: "instance",
        summary: "Workspace-required object with workspace-free method.",
    });
    const callableHandleObj = defineCapabilityObject({
        callable: true,
        handleMethods: [
            { name: "needsWsHandleOp", requiresWorkspace: true, summary: "Handle method requiring workspace." },
            { name: "freeHandleOp", requiresWorkspace: false, summary: "Handle method not requiring workspace." },
        ],
        id: "hcap",
        methods: [{ name: "status", summary: "Status." }],
        requiresWorkspace: false,
        scopeLevel: "instance",
        summary: "Callable object with mixed handleMethods workspace requirements.",
    });

    let releaseAcquire!: () => void;
    let pauseAcquire = false;
    let enabled = true;
    const bindingCalls: string[] = [];

    const host = createMockHost(
        () => [
            {
                binding: wsRequiredObj.bind({
                    needsWsMethod: () => { bindingCalls.push("wsreq.needsWsMethod"); return { ok: true }; },
                    noWsMethod: () => { bindingCalls.push("wsreq.noWsMethod"); return { ok: "no-ws" }; },
                }),
                declaration: wsRequiredObj.descriptor,
                extensionId: "wsreq-ext",
                id: "wsreq",
                pointId: capabilityObjects.id,
            },
            {
                binding: {
                    invoke: () => { bindingCalls.push("hcap.status"); return { ok: true }; },
                    invokeHandle: (_hid: string, method: string) => { bindingCalls.push(`hcap.handle.${method}`); return { method }; },
                    openHandle: () => { bindingCalls.push("hcap.openHandle"); return "h-1"; },
                },
                declaration: callableHandleObj.descriptor,
                extensionId: "hcap-ext",
                id: "hcap",
                pointId: capabilityObjects.id,
            },
        ],
        {
            onAcquire: async () => {
                if (pauseAcquire) await new Promise<void>((r) => { releaseAcquire = r; });
            },
        },
    );

    const isExtensionEnabled = () => enabled;
    const codeService = new CodeExtensionObjectService(host as never, undefined, { isExtensionEnabled });
    const code = new CodeService({ providers: [codeService] });
    const principalNoWs = { audience: "native" as const, instance: "box-a", localOwner: true, requestId: "r-nows" };

    // 1. Method-level & handleMethod-level requiresWorkspace in QuickJS Code Mode.
    for (const tc of [
        { expect: { ok: "no-ws" }, source: "return await devshell.wsreq.noWsMethod();" },
        { expect: { method: "freeHandleOp" }, source: "const h = devshell.hcap({}); return await h.freeHandleOp();" },
        { reject: /workspace/iu, source: "return await devshell.wsreq.needsWsMethod();" },
        { reject: /workspace/iu, source: "const h = devshell.hcap({}); return await h.needsWsHandleOp();" },
    ]) {
        if (tc.reject) {
            await assert.rejects(code.eval({ source: tc.source }, { principal: principalNoWs }), tc.reject);
        } else {
            assert.deepEqual((await code.eval({ source: tc.source }, { principal: principalNoWs })).value, tc.expect);
        }
    }

    // 2. Async hot-disable during acquireRegistration blocks entering binding on Code, openHandle, and CLI.
    bindingCalls.length = 0;
    pauseAcquire = true;
    const cliService = new CliExtensionCommandService(host as never, { isExtensionEnabled, surface: "model" });
    const modelInvCtx = (id: string) => ({
        audience: "model" as const,
        instance: "box-a",
        localOwner: false,
        parentCallId: id,
        requestId: id,
        signal: new AbortController().signal,
    });
    for (const tc of [
        { pattern: /not available on instance "box-a"/u, run: () => codeService.invoke("hcap", "status", {}, modelInvCtx("r-async-1")) },
        { pattern: /not available on instance "box-a"/u, run: () => codeService.openHandle("hcap", {}, modelInvCtx("r-async-2")) },
        { pattern: /unavailable on instance "box-a"/u, run: () => cliService.command("hcap", ["status"], modelCliCtx("box-a", "r-async-3")) },
    ]) {
        enabled = true;
        const pending = tc.run();
        await new Promise((r) => setTimeout(r, 5));
        enabled = false;
        releaseAcquire();
        await assert.rejects(pending, tc.pattern);
    }
    assert.deepEqual(bindingCalls, []);

    // 3. ToolCallRegistryState initial #attach honors source.config.disabledExtensions without options.isExtensionEnabled.
    const registryWithoutCallback = new ToolCallRegistryState();
    const registeredOnSource: string[][] = [];
    registryWithoutCallback.registerAll([
        {
            _meta: { devshell: { extensionId: "disabled-ext" } },
            description: "Disabled extension tool",
            group: "demo",
            inputSchema: { type: "object" },
            name: "demo_hidden",
            outputSchema: { type: "object" },
        } as never,
    ]);
    const stopBind = registryWithoutCallback.bind({
        changes: { onChange: () => () => {} },
        instances: {
            list: () => [{
                config: { disabledExtensions: ["disabled-ext"], mcpEnabled: true, name: "box-a" },
                toolCallHooks: { registerContributor: () => () => {}, registerExecute: () => () => {}, registerReview: () => () => {} } as never,
                toolDefinitions: {
                    list: () => [],
                    register: (defs) => { registeredOnSource.push(defs.map((d) => d.name)); return { dispose() {}, replace() {} }; },
                },
            }],
            onAdding: () => () => {},
        },
    });
    try {
        assert.deepEqual(registeredOnSource, [[]]);
        assert.deepEqual(registryWithoutCallback.list("box-a"), []);
        assert.deepEqual(registryWithoutCallback.listAll().map((e) => e.definition.name), ["demo_hidden"]);
    } finally {
        stopBind();
    }
});

test("QuickJS callable handle with requiresWorkspace: true honors per-handleMethod requiresWorkspace overrides including via devshell.instance({ name })", async () => {
    const wsHandleCap = defineCapabilityObject({
        callable: true,
        handleMethods: [
            { name: "freeOp", requiresWorkspace: false, summary: "Workspace-free handle operation." },
            { name: "wsOp", requiresWorkspace: true, summary: "Workspace-required handle operation." },
        ],
        id: "wshandle",
        methods: [],
        requiresWorkspace: true,
        scopeLevel: "instance",
        summary: "Workspace-required callable handle with mixed handleMethods.",
    });
    const host = createMockHost(() => [
        {
            binding: {
                invoke: () => ({ ok: true }),
                invokeHandle: (_hid: string, method: string, _input: unknown, ctx: { instance?: string; workspace?: string }) => ({
                    instance: ctx.instance ?? null,
                    method,
                    workspace: ctx.workspace ?? null,
                }),
                openHandle: () => "h-ws-1",
            },
            declaration: wsHandleCap.descriptor,
            extensionId: "wshandle-ext",
            id: "wshandle",
            pointId: capabilityObjects.id,
        },
    ]);
    const instanceControlDescriptor: CodeObjectDescriptor = {
        callable: true,
        extensionId: "instance",
        id: "instance",
        methods: [],
        scopeLevel: "control",
        summary: "Instance handle factory.",
    };
    const instanceControlProvider: CodeObjectProvider = {
        describe: () => [instanceControlDescriptor],
        describeGlobal: () => [instanceControlDescriptor],
        invoke: async () => ({}),
        owns: (id) => id === "instance",
    };

    const code = new CodeService({
        providers: [new CodeExtensionObjectService(host as never), instanceControlProvider],
    });
    const noWsPrincipal = { audience: "native" as const, instance: "box-a", localOwner: true, requestId: "r-h-nows" };
    const wsPrincipal = { ...noWsPrincipal, requestId: "r-h-ws", workspace: "/ws" };

    for (const tc of [
        {
            expect: { instance: "box-a", method: "freeOp", workspace: null },
            principal: noWsPrincipal,
            source: "return await devshell.wshandle({}).freeOp();",
        },
        {
            expect: { instance: "box-a", method: "freeOp", workspace: null },
            principal: noWsPrincipal,
            source: 'return await devshell.instance({ name: "box-a" }).wshandle({}).freeOp();',
        },
        {
            principal: noWsPrincipal,
            reject: /workspace/iu,
            source: "return await devshell.wshandle({}).wsOp();",
        },
        {
            principal: noWsPrincipal,
            reject: /workspace/iu,
            source: 'return await devshell.instance({ name: "box-a" }).wshandle({}).wsOp();',
        },
        {
            expect: { instance: "box-a", method: "wsOp", workspace: "/ws" },
            principal: noWsPrincipal,
            source: 'return await devshell.instance({ name: "box-a", workspace: "/ws" }).wshandle({}).wsOp();',
        },
        {
            expect: { instance: "box-a", method: "wsOp", workspace: "/ws" },
            principal: wsPrincipal,
            source: "return await devshell.wshandle({}).wsOp();",
        },
    ]) {
        if (tc.reject) {
            await assert.rejects(code.eval({ source: tc.source }, { principal: tc.principal }), tc.reject);
        } else {
            assert.deepEqual((await code.eval({ source: tc.source }, { principal: tc.principal })).value, tc.expect);
        }
    }
});

test("explicit cli.model-commands registration rejects with invalidTarget and releases lease when hot-disabled mid-acquireRegistration", async () => {
    let enabled = true;
    let bindingCalls = 0;
    let leaseReleased = 0;
    let notifyAcquireEntered!: () => void;
    const acquireEntered = new Promise<void>((r) => { notifyAcquireEntered = r; });
    let resumeAcquire!: () => void;
    const acquireGate = new Promise<void>((r) => { resumeAcquire = r; });

    const host = createMockHost(
        () => [{
            binding: async () => {
                bindingCalls += 1;
                return { kind: "json", value: { ok: true } };
            },
            declaration: { id: "extcmd", summary: "Explicit model command." },
            extensionId: "extcmd-ext",
            id: "extcmd",
            pointId: modelCommands.id,
        }],
        {
            onAcquire: async () => {
                notifyAcquireEntered();
                await acquireGate;
            },
            onLeaseRelease: () => {
                leaseReleased += 1;
            },
        },
    );

    const modelCli = new CliExtensionCommandService(host as never, {
        isExtensionEnabled: () => enabled,
        surface: "model",
    });

    const pending = modelCli.command("extcmd", ["run"], modelCliCtx("box-a", "r-explicit-midflight"));
    await acquireEntered;
    enabled = false;
    resumeAcquire();

    await assert.rejects(pending, hasErrorCode(controlErrorCodes.invalidTarget));
    assert.equal(bindingCalls, 0);
    assert.equal(leaseReleased, 1);
});

test("codeObjectsSandboxCodec bridges invocation.io stdin/stdout/stderr/requestInput and omits io when absent", async () => {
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
            for (;;) {
                const c = await ctx.io.readInput();
                if (c === undefined) break;
                chunks.push(c);
            }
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
    const descriptor = codeObjectsSandboxCodec.describeBinding(binding, validationCtx);
    const bindSandbox = createCodeObjectSandboxBindingForPoint(capabilityObjects.id);
    const sandboxBinding = bindSandbox(descriptor, validationCtx, {
        invokeBinding: async (
            _pointId: string,
            _id: string,
            payload: unknown,
            options?: { interfacePort?: { request(op: string, input?: unknown): Promise<unknown> }; signal?: AbortSignal },
        ) =>
            codeObjectsSandboxCodec.invokeBinding(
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

    // Without io: sandbox omits ctx.io
    const signal = new AbortController().signal;
    assert.deepEqual(
        await sandboxBinding.invoke("echo", {}, {
            audience: "model",
            instance: "box-a",
            localOwner: false,
            parentCallId: "call-1",
            requestId: "r-no-io",
            signal,
        }),
        { hasIo: false, text: "" },
    );

    // With io: sandbox bridges stdin chunks, requestInput, stdout, and stderr
    const stdinQueue = [new Uint8Array(Buffer.from("sec")), new Uint8Array(Buffer.from("ret"))];
    const stdout: string[] = [];
    const stderr: string[] = [];
    const requestedRaw: boolean[] = [];
    const result = await sandboxBinding.invoke("echo", {}, {
        audience: "native",
        instance: "box-a",
        io: {
            readInput: async () => stdinQueue.shift(),
            requestInput: async (opts) => { requestedRaw.push(opts?.raw === true); },
            writeStderr: async (chunk) => { stderr.push(chunk); },
            writeStdout: async (chunk) => { stdout.push(chunk); },
        },
        localOwner: true,
        parentCallId: "call-2",
        requestId: "r-with-io",
        signal,
    });
    assert.deepEqual(result, { hasIo: true, text: "secret" });
    assert.deepEqual(requestedRaw, [true]);
    assert.deepEqual(stdout, ["out:secret"]);
    assert.deepEqual(stderr, ["err:secret"]);
});
