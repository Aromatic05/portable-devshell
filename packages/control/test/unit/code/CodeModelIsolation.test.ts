import assert from "node:assert/strict";
import test from "node:test";

import {
    Endpoint,
    createDefaultControlConfig,
    normalizeConfigInstanceDraft,
    statelessMcpContextId,
    type JsonValue,
} from "@portable-devshell/shared";

import type {
    CodeExecutionPrincipal,
    CodeObjectDescriptor,
    CodeObjectProvider,
} from "../../../src/code/Api.js";
import { createControlCodeObjectProvider } from "../../../src/code/Public.js";
import { CodeService } from "../../../src/code/Service.js";
import { createCodeTargetRouting } from "../../../src/code/Routing.js";
import type { ContextApi } from "../../../src/context/Api.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";

function makeConfig(drafts: readonly Record<string, unknown>[]) {
    const config = createDefaultControlConfig();
    for (const draft of drafts) config.instances.push(normalizeConfigInstanceDraft(draft as never));
    return config;
}

function makeBashProvider(
    opts: {
        extraDescriptors?: readonly CodeObjectDescriptor[];
        methodFor?: (instance?: string) => string;
        result?: (
            instance: string | undefined,
            workspace: string | undefined,
            input: JsonValue,
        ) => JsonValue;
    } = {},
) {
    const calls: Array<{ instance?: string; workspace?: string }> = [];
    const describe = (
        _principal: CodeExecutionPrincipal,
        instance?: string,
    ): CodeObjectDescriptor[] => [
        {
            id: "bash",
            scopeLevel: "instance",
            summary: "Shell execution.",
            methods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: {
                        additionalProperties: false,
                        properties: { command: { type: "string" } },
                        required: ["command"],
                        type: "object",
                    },
                    name: opts.methodFor?.(instance) ?? "run",
                    summary: "Run shell command.",
                },
            ],
        },
        ...(opts.extraDescriptors ?? []),
    ];
    const ids = new Set(["bash", ...(opts.extraDescriptors ?? []).map((d) => d.id)]);
    const provider: CodeObjectProvider = {
        describe,
        describeGlobal: () =>
            describe({ audience: "native", localOwner: true, requestId: "global" }),
        owns: (id) => ids.has(id),
        invoke: async (_obj, _method, input, ctx): Promise<JsonValue> => {
            calls.push({
                ...(ctx.instance === undefined ? {} : { instance: ctx.instance }),
                ...(ctx.workspace === undefined ? {} : { workspace: ctx.workspace }),
            });
            return opts.result
                ? opts.result(ctx.instance, ctx.workspace, input)
                : { instance: ctx.instance ?? null, workspace: ctx.workspace ?? null };
        },
    };
    return { calls, provider };
}

function modelPrincipal(overrides: Partial<CodeExecutionPrincipal> = {}): CodeExecutionPrincipal {
    return {
        allowedExtensions: ["instance"],
        audience: "model",
        ctxId: "ctx-1",
        instance: "entry-local",
        localOwner: false,
        requestId: "req-1",
        workspace: "/work/main",
        ...overrides,
    };
}

test("model Code Mode hides native-only namespaces, masks hidden instances, and requires opaque handles", async (t) => {
    const config = makeConfig([
        { name: "primary-local", provider: "local" },
        { name: "remote-ssh", provider: "local" },
        { name: "masked-prod", provider: "local" },
    ]);
    const endpoint = new Endpoint({ host: "test-control" });
    t.after(() => endpoint.close());
    const contexts = {
        registry: {
            assertInstanceAvailable: async (_ctxId: string, instance: string) => {
                if (instance === "masked-prod")
                    throw new Error("Instance masked-prod is masked for this Context.");
            },
            referenceInstance: async (_ctxId: string, instance: string) =>
                instance === "primary-local"
                    ? { current: true }
                    : instance === "remote-ssh"
                      ? { current: false, handle: "inst_remote_opaque" }
                      : undefined,
            visibleInstance: (_ctxId: string, target: { handle: string }) => {
                if (target.handle === "inst_remote_opaque") return "remote-ssh";
                throw new Error(`Invalid opaque handle: ${target.handle}`);
            },
            resolveRemoteInstanceHandle: async (_ctxId: string, handle: string) => {
                if (handle === "inst_remote_opaque") return "remote-ssh";
                throw new Error(`Invalid opaque handle: ${handle}`);
            },
        },
    } as unknown as ContextApi;

    const { calls: routedCalls, provider: bashProvider } = makeBashProvider({
        extraDescriptors: [
            {
                extensionId: "secret-ext",
                id: "blocked",
                scopeLevel: "control",
                summary: "Blocked.",
                methods: [
                    {
                        audiences: ["model"],
                        inputSchema: { type: "object" },
                        name: "ping",
                        summary: "Blocked extension.",
                    },
                ],
            },
        ],
        methodFor: (i) => (i === "remote-ssh" ? "remoteRun" : "run"),
        result: (instance, _ws, input) => ({ input, instance: instance ?? null, ok: true }),
    });
    const nativeProvider = createControlCodeObjectProvider({
        config: () => config,
        contexts,
        endpoint,
        instances: new InstanceRegistry([]),
    });
    const service = new CodeService({
        contexts,
        endpoint,
        providers: [bashProvider, nativeProvider],
    });
    const principal = modelPrincipal({
        allowedExtensions: ["artifact"],
        instance: "primary-local",
    });

    const described = service.describe({}, principal);
    assert.ok(described.namespaces.includes("bash") && described.namespaces.includes("instance"));
    assert.ok(
        !described.namespaces.includes("config") && !described.namespaces.includes("blocked"),
    );

    assert.deepEqual(
        (await service.eval({ source: "await devshell.instance.list()" }, { principal })).value,
        [
            { current: true, enabled: true, provider: "local" },
            { current: false, enabled: true, handle: "inst_remote_opaque", provider: "local" },
        ],
    );
    assert.deepEqual(
        (
            await service.eval(
                {
                    source: 'const peer = devshell.instance({ handle: "inst_remote_opaque", workspace: "/srv/remote" }); return { rootName: devshell.name, peerName: peer.name };',
                },
                { principal },
            )
        ).value,
        { peerName: "inst_remote_opaque", rootName: "current" },
    );

    const instanceDts = service.describe({ target: "instance" }, principal).dts;
    assert.match(instanceDts, /handle\?: string; workspace\?: string/u);
    assert.match(instanceDts, /current: boolean/u);
    assert.doesNotMatch(instanceDts, /function call\(target:/u);

    for (const handle of ["primary-local", "current"]) {
        await assert.rejects(
            service.eval(
                { source: `devshell.instance({ handle: "${handle}" }).bash.run({command:"pwd"})` },
                { principal },
            ),
            /opaque handle/u,
        );
    }
    assert.deepEqual(routedCalls, []);

    const remoteRun = await service.eval(
        {
            source: 'const r = devshell.instance({ handle: "inst_remote_opaque", workspace: "/srv/remote" }); return await r.bash.remoteRun({ command: "uname" });',
        },
        { principal },
    );
    assert.deepEqual(remoteRun.value, {
        input: { command: "uname" },
        instance: "remote-ssh",
        ok: true,
    });
    assert.deepEqual(routedCalls, [{ instance: "remote-ssh", workspace: "/srv/remote" }]);

    await assert.rejects(
        service.eval(
            {
                source: 'await devshell.instance({ name: "masked-prod", workspace: "/srv" }).bash.run({ command: "id" })',
            },
            { principal },
        ),
        /Invalid opaque handle/u,
    );
    await assert.rejects(
        service.eval(
            { source: 'await devshell.instance.start({ name: "primary-local" })' },
            { principal },
        ),
        /Unknown method: devshell\.instance\.start/u,
    );
});

test("model Code Mode enforces security.remote ACL and supports autoRemote homeDirectory fallback", async (t) => {
    const config = makeConfig([
        { name: "entry-local", provider: "local", security: { remote: ["allowed-ssh"] } },
        { name: "allowed-ssh", provider: "local" },
        { name: "blocked-prod", provider: "local" },
    ]);
    const endpoint = new Endpoint({ host: "test-control" });
    t.after(() => endpoint.close());
    const autoAttached: string[] = [];
    const contexts = {
        environment: {
            attachAutoRemote: async (
                _ctxId: string,
                entryInstance: string,
                targetInstance: string,
            ) => {
                assert.equal(entryInstance, "entry-local");
                autoAttached.push(targetInstance);
                return {
                    instance: targetInstance,
                    temporaryDirectory: "/tmp/remote",
                    workspace: `/home/${targetInstance}`,
                };
            },
        },
        registry: {
            assertInstanceAvailable: async () => undefined,
            referenceInstance: async (_ctxId: string, i: string) =>
                i === "entry-local" ? { current: true } : { current: false, handle: `h-${i}` },
            visibleInstance: (_ctxId: string, target: { name: string }) => target.name,
            resolveRemoteInstanceHandle: async (_ctxId: string, h: string) => h.replace(/^h-/u, ""),
        },
    } as unknown as ContextApi;

    const registry = new InstanceRegistry([
        { config: { name: "entry-local", remoteAcl: ["allowed-ssh"] } } as never,
        { config: { name: "allowed-ssh", remoteAcl: ["*"] } } as never,
        { config: { name: "blocked-prod", remoteAcl: ["*"] } } as never,
    ]);
    const { calls, provider: bashProvider } = makeBashProvider();
    const nativeProvider = createControlCodeObjectProvider({
        config: () => config,
        contexts,
        endpoint,
        instances: registry,
    });
    const service = new CodeService({
        contexts,
        endpoint,
        instances: registry,
        providers: [bashProvider, nativeProvider],
    });
    const principal = modelPrincipal({
        autoRemote: true,
        ctxId: "ctx-auto",
        workspace: "/repo/local",
    });

    assert.deepEqual(
        (await service.eval({ source: "await devshell.instance.list()" }, { principal })).value,
        [
            { current: true, enabled: true, name: "entry-local", provider: "local" },
            { current: false, enabled: true, name: "allowed-ssh", provider: "local" },
        ],
    );

    const remoteRun = await service.eval(
        { source: 'await devshell.instance("allowed-ssh").bash.run({ command: "pwd" })' },
        { principal },
    );
    assert.deepEqual(remoteRun.value, { instance: "allowed-ssh", workspace: "/home/allowed-ssh" });
    assert.deepEqual(autoAttached, ["allowed-ssh"]);
    assert.deepEqual(calls, [{ instance: "allowed-ssh", workspace: "/home/allowed-ssh" }]);

    const explicitWs = await service.eval(
        {
            source: 'await devshell.instance("allowed-ssh").withWorkspace("/srv/app").bash.run({ command: "ls" })',
        },
        { principal },
    );
    assert.deepEqual(explicitWs.value, { instance: "allowed-ssh", workspace: "/srv/app" });
    assert.deepEqual(autoAttached, ["allowed-ssh", "allowed-ssh"]);
    assert.deepEqual(calls.at(-1), { instance: "allowed-ssh", workspace: "/srv/app" });

    await assert.rejects(
        service.eval(
            {
                source: 'await devshell.instance({ name: "blocked-prod" }).bash.run({ command: "id" })',
            },
            { principal },
        ),
        /not accessible from entry-local/u,
    );
});

test("manual model Code Mode requires remote attachment, validates target specs, and enforces security.mode=workspace", async (t) => {
    const endpoint = new Endpoint({ host: "test-control" });
    t.after(() => endpoint.close());
    const attachedWorkspaces = new Map<string, string>();
    const contexts = {
        environment: {
            attachAutoRemote: async (_ctxId: string, _entry: string, target: string) => ({
                instance: target,
                temporaryDirectory: "/tmp/remote",
                workspace: `/home/${target}`,
            }),
        },
        registry: {
            assertInstanceAvailable: async () => undefined,
            referenceInstance: async (_ctxId: string, i: string) =>
                i === "entry-local" ? { current: true } : { current: false, handle: `ih-${i}` },
            resolveEnvironment: async (_ctxId: string, instance: string) => {
                const workspace = attachedWorkspaces.get(instance);
                return workspace === undefined ? undefined : { instance, workspace };
            },
            visibleInstance: (_ctxId: string, target: { handle: string } | { name: string }) =>
                "name" in target ? target.name : target.handle.replace(/^ih-/u, ""),
            resolveRemoteInstanceHandle: async (_ctxId: string, h: string) =>
                h.replace(/^ih-/u, ""),
        },
    } as unknown as ContextApi;
    const registry = new InstanceRegistry([
        { config: { name: "entry-local", remoteAcl: ["*"], securityMode: "workspace" } } as never,
        { config: { name: "strict-remote", remoteAcl: ["*"], securityMode: "workspace" } } as never,
        { config: { name: "open-remote", remoteAcl: ["*"], securityMode: "disabled" } } as never,
    ]);
    const config = makeConfig([
        { name: "entry-local", provider: "local", security: { mode: "workspace", remote: ["*"] } },
        {
            name: "strict-remote",
            provider: "local",
            security: { mode: "workspace", remote: ["*"] },
        },
        { name: "open-remote", provider: "local", security: { mode: "disabled", remote: ["*"] } },
    ]);
    const { calls, provider: bashProvider } = makeBashProvider();
    const nativeProvider = createControlCodeObjectProvider({
        config: () => config,
        contexts,
        endpoint,
        instances: registry,
    });
    const service = new CodeService({
        contexts,
        endpoint,
        instances: registry,
        providers: [bashProvider, nativeProvider],
    });
    const manualPrincipal = modelPrincipal({ ctxId: "ctx-manual" });

    await assert.rejects(
        service.eval(
            {
                source: 'await devshell.instance({ handle: "ih-open-remote", workspace: "/srv/app" }).bash.run({ command: "pwd" })',
            },
            { principal: manualPrincipal },
        ),
        /No workspace is attached to this remote instance/u,
    );

    attachedWorkspaces.set("open-remote", "/srv/app");
    for (const spec of [
        "{handle: 17}",
        "{name: false}",
        '{handle: ""}',
        '{name: "peer", handle: "ih-peer"}',
        '{handel: "peer"}',
        "new Date()",
        'Promise.resolve("peer")',
    ]) {
        await assert.rejects(
            service.eval(
                { source: `devshell.instance(${spec}).bash.run({command: "pwd"})` },
                { principal: manualPrincipal },
            ),
            /non-empty string|only one|Unknown instance target field|requires an instance name/u,
        );
    }
    await assert.rejects(
        service.eval(
            { source: "devshell.withWorkspace(5).ready()" },
            { principal: manualPrincipal },
        ),
        /workspace must be a non-empty string/u,
    );
    assert.deepEqual(calls, []);

    assert.deepEqual(
        (
            await service.eval(
                {
                    source: 'await devshell.instance({ handle: "ih-open-remote" }).bash.run({ command: "pwd" })',
                },
                { principal: manualPrincipal },
            )
        ).value,
        { instance: "open-remote", workspace: "/srv/app" },
    );
    await assert.rejects(
        service.eval(
            { source: 'await devshell.withWorkspace("/etc").bash.run({ command: "pwd" })' },
            { principal: manualPrincipal },
        ),
        /security\.mode="workspace"/u,
    );

    const autoPrincipal = { ...manualPrincipal, autoRemote: true, ctxId: "ctx-auto" };
    await assert.rejects(
        service.eval(
            {
                source: 'await devshell.instance("strict-remote").withWorkspace("/srv/app").bash.run({ command: "pwd" })',
            },
            { principal: autoPrincipal },
        ),
        /security\.mode="workspace"/u,
    );
    assert.deepEqual(
        (
            await service.eval(
                {
                    source: 'await devshell.instance("strict-remote").withWorkspace("/home/strict-remote/").bash.run({ command: "pwd" })',
                },
                { principal: autoPrincipal },
            )
        ).value,
        { instance: "strict-remote", workspace: "/home/strict-remote/" },
    );
    assert.equal(calls.length, 2);
});

test("instance.list exposes tags/description, filters by tag, matches outputSchema for model & native, and enforces config fallback ACL", async (t) => {
    const config = makeConfig([
        {
            description: "Local dev box",
            name: "entry-local",
            provider: "local",
            security: { remote: ["*"] },
            tags: ["dev"],
        },
        {
            description: "Tokyo web node",
            name: "prod-web",
            provider: "local",
            tags: ["prod", "web"],
        },
        { name: "prod-db", provider: "local", tags: ["prod", "db"] },
    ]);
    const endpoint = new Endpoint({ host: "test-control" });
    t.after(() => endpoint.close());
    const registry = new InstanceRegistry([
        { config: { name: "entry-local", remoteAcl: ["*"] } } as never,
    ]);
    const contexts = {
        registry: {
            assertInstanceAvailable: async () => undefined,
            referenceInstance: async (_ctxId: string, i: string) =>
                i === "entry-local" ? { current: true } : { current: false, handle: `ih-${i}` },
        },
    } as unknown as ContextApi;
    const nativeProvider = createControlCodeObjectProvider({
        config: () => config,
        contexts,
        endpoint,
        instances: registry,
    });
    const service = new CodeService({
        config: () => config,
        contexts,
        endpoint,
        instances: registry,
        providers: [nativeProvider],
    });

    const autoPrincipal = modelPrincipal({
        autoRemote: true,
        ctxId: "ctx-tags",
        workspace: "/repo",
    });
    assert.deepEqual(
        (
            await service.eval(
                { source: 'await devshell.instance.list({ tag: "prod" })' },
                { principal: autoPrincipal },
            )
        ).value,
        [
            {
                current: false,
                description: "Tokyo web node",
                enabled: true,
                name: "prod-web",
                provider: "local",
                tags: ["prod", "web"],
            },
            {
                current: false,
                enabled: true,
                name: "prod-db",
                provider: "local",
                tags: ["prod", "db"],
            },
        ],
    );

    const modelManual = modelPrincipal({ ctxId: "ctx-schema", workspace: "/repo" });
    const nativePrincipal: CodeExecutionPrincipal = {
        audience: "native",
        localOwner: true,
        requestId: "req-schema-native",
    };
    const listItemSchema = (p: CodeExecutionPrincipal) =>
        (
            nativeProvider
                .describe(p)
                .find((d) => d.id === "instance")!
                .methods.find((m) => m.name === "list")!.outputSchema as {
                items: { properties: Record<string, unknown>; required: string[] };
            }
        ).items;

    const modelItems = listItemSchema(modelManual);
    assert.deepEqual(modelItems.properties.description, { type: "string" });
    assert.deepEqual(modelItems.properties.tags, { items: { type: "string" }, type: "array" });
    assert.ok(
        !modelItems.required.includes("description") && !modelItems.required.includes("tags"),
    );
    const modelDts = service.describe({ target: "instance.list" }, modelManual).dts;
    for (const re of [/description\?: string/u, /tags\?: string\[\]/u, /handle\?: string/u])
        assert.match(modelDts, re);
    assert.deepEqual(
        (
            await service.eval(
                { source: "await devshell.instance.list()" },
                { principal: modelManual },
            )
        ).value,
        [
            {
                current: true,
                description: "Local dev box",
                enabled: true,
                provider: "local",
                tags: ["dev"],
            },
            {
                current: false,
                description: "Tokyo web node",
                enabled: true,
                handle: "ih-prod-web",
                provider: "local",
                tags: ["prod", "web"],
            },
            {
                current: false,
                enabled: true,
                handle: "ih-prod-db",
                provider: "local",
                tags: ["prod", "db"],
            },
        ],
    );

    const nativeItems = listItemSchema(nativePrincipal);
    assert.deepEqual(nativeItems.properties.active, { type: "boolean" });
    assert.ok(nativeItems.required.includes("active"));
    assert.match(
        service.describe({ target: "instance.list" }, nativePrincipal).dts,
        /active: boolean/u,
    );
    assert.deepEqual(
        (
            await service.eval(
                { source: "await devshell.instance.list()" },
                { principal: nativePrincipal },
            )
        ).value,
        [
            {
                active: true,
                description: "Local dev box",
                enabled: true,
                mcpEnabled: true,
                name: "entry-local",
                provider: "local",
                tags: ["dev"],
            },
            {
                active: false,
                description: "Tokyo web node",
                enabled: true,
                mcpEnabled: true,
                name: "prod-web",
                provider: "local",
                tags: ["prod", "web"],
            },
            {
                active: false,
                enabled: true,
                mcpEnabled: true,
                name: "prod-db",
                provider: "local",
                tags: ["prod", "db"],
            },
        ],
    );

    const restrictedCfg = makeConfig([
        { name: "entry-only-cfg", provider: "local", security: { remote: ["allowed-only"] } },
        { name: "allowed-only", provider: "local" },
        { name: "denied-only", provider: "local" },
    ]);
    const configOnlyService = new CodeService({
        config: () => restrictedCfg,
        contexts,
        endpoint,
        instances: new InstanceRegistry([]),
        providers: [nativeProvider],
    });
    await assert.rejects(
        configOnlyService.eval(
            { source: 'await devshell.instance("denied-only").ready()' },
            {
                principal: modelPrincipal({
                    autoRemote: true,
                    ctxId: "ctx-cfg-fallback",
                    instance: "entry-only-cfg",
                    workspace: "/repo",
                }),
            },
        ),
        /not accessible from entry-only-cfg/u,
    );
});

test("Code target routing preserves ACL and availability errors for resolved opaque handles in autoRemote mode", async () => {
    const resolver = createCodeTargetRouting({
        config: () =>
            makeConfig([
                {
                    name: "entry-box",
                    provider: "local",
                    security: { remote: ["allowed-box", "masked-box"] },
                },
                { name: "denied-box", provider: "local" },
                { name: "masked-box", provider: "local" },
            ]),
        contexts: {
            environment: {} as never,
            registry: {
                async assertInstanceAvailable(_ctxId: string, instance: string) {
                    if (instance === "masked-box")
                        throw new Error("Instance masked-box is masked in this Context.");
                },
                async resolveRemoteInstanceHandle(_ctxId: string, handle: string) {
                    if (handle === "h_denied") return "denied-box";
                    if (handle === "h_masked") return "masked-box";
                    throw new Error("unknown handle");
                },
            } as never,
        } as never,
    });
    const principal = modelPrincipal({
        autoRemote: true,
        instance: "entry-box",
        workspace: "/repo",
    });
    await assert.rejects(
        resolver.resolveTargetInstance(principal, "entry-box", "h_denied"),
        /Instance denied-box is not accessible from entry-box/u,
    );
    await assert.rejects(
        resolver.resolveTargetInstance(principal, "entry-box", "h_masked"),
        /Instance masked-box is masked in this Context/u,
    );
});

test("stateless remote profile handles reject relative workspaces and keep the workspace resolved at open", async (t) => {
    const endpoint = new Endpoint({ host: "test-control" });
    t.after(() => endpoint.close());
    const instances = new InstanceRegistry([
        { config: { name: "local", remoteAcl: ["peer"] } } as never,
        { config: { name: "peer" } } as never,
    ]);
    const browser: CodeObjectProvider = {
        describe: () => [
            {
                id: "browser",
                callable: true,
                requiresWorkspace: false,
                scopeLevel: "instance",
                methods: [],
                summary: "Browser profiles",
            },
        ],
        describeGlobal: () =>
            browser.describe({ audience: "native", localOwner: true, requestId: "global" }),
        owns: (id) => id === "browser",
        invoke: async () => undefined,
        openHandle: async (_id, profile) => String(profile),
        invokeHandle: async (_id, _h, _m, _i, ctx) => ({
            instance: ctx.instance ?? null,
            workspace: ctx.workspace ?? null,
        }),
    };
    const service = new CodeService({
        instances,
        providers: [browser, createControlCodeObjectProvider({ instances, endpoint })],
    });
    const principal: CodeExecutionPrincipal = {
        audience: "model",
        autoRemote: true,
        instance: "local",
        localOwner: false,
        requestId: "stateless",
        workspace: "/local/repo",
        toolCtxId: statelessMcpContextId,
    };
    for (const target of [
        'devshell.withWorkspace("relative")',
        'devshell.instance({ name: "peer", workspace: "relative" })',
    ]) {
        await assert.rejects(
            service.eval({ source: `${target}.browser("work").snapshot()` }, { principal }),
            /workspace must be an absolute path/u,
        );
    }
    const result = await service.eval(
        {
            source: 'const peer = devshell.instance("peer"); return [await peer.browser("work").snapshot(), await peer.withWorkspace("/remote/repo").browser("bound").snapshot(), await devshell.browser("default").snapshot()];',
        },
        { principal },
    );
    assert.deepEqual(result.value, [
        { instance: "peer", workspace: null },
        { instance: "peer", workspace: "/remote/repo" },
        { instance: "local", workspace: "/local/repo" },
    ]);
});

test("model Code Mode exposes and enforces mounted [security.control].instances with ACL/mask scope, create subset guard, and manual opaque handles", async (t) => {
    const endpoint = new Endpoint({ host: "control-mounted-admin" });
    t.after(() => endpoint.close());
    const actions: string[] = [];
    const cfg = makeConfig([
        {
            name: "entry-box",
            provider: "local",
            security: {
                control: { instances: ["create", "disable", "enable"] },
                remote: ["worker-allowed", "worker-masked"],
            },
        },
        { name: "worker-allowed", provider: "local" },
        { name: "worker-masked", provider: "local" },
        { name: "worker-denied", provider: "local" },
    ]);
    const contexts = {
        environment: {} as never,
        registry: {
            async assertInstanceAvailable(_ctxId: string, instance: string) {
                if (instance === "worker-masked")
                    throw new Error("Instance worker-masked is masked in this Context.");
            },
            async resolveRemoteInstanceHandle(_ctxId: string, handle: string) {
                if (handle === "ih-allowed") return "worker-allowed";
                throw new Error("unknown handle");
            },
        } as never,
    } as never;
    const provider = createControlCodeObjectProvider({
        config: () => cfg,
        contexts,
        endpoint,
        instances: new InstanceRegistry([]),
        instanceCreate: {
            createInstance: async (draft: unknown) => {
                actions.push(`create:${(draft as { name?: string }).name ?? ""}`);
                return { ok: true };
            },
            getSchema: () => ({}),
            validateDraft: () => ({}),
        } as never,
        instanceEditor: {
            deleteInstance: async (req: { instanceName: string }) => {
                actions.push(`delete:${req.instanceName}`);
                return {};
            },
            disableInstance: async (req: { instanceName: string }) => {
                actions.push(`disable:${req.instanceName}`);
                return {};
            },
            enableInstance: async (req: { instanceName: string }) => {
                actions.push(`enable:${req.instanceName}`);
                return {};
            },
            updateInstanceConfig: async () => ({}),
        } as never,
    });
    const service = new CodeService({
        config: () => cfg,
        contexts,
        endpoint,
        instances: new InstanceRegistry([]),
        providers: [provider],
    });
    const principal = modelPrincipal({
        autoRemote: true,
        ctxId: "ctx-admin",
        instance: "entry-box",
        workspace: "/srv/entry",
    });

    const dts = service.describe({ target: "instance" }, principal).dts;
    for (const re of [/\bcreate\b/u, /\bdisable\b/u, /\benable\b/u]) assert.match(dts, re);
    assert.doesNotMatch(dts, /\bdelete\(/u);

    await service.eval(
        { source: 'await devshell.instance.disable({ name: "worker-allowed" })' },
        { principal },
    );
    for (const [source, re] of [
        [
            'await devshell.instance.disable({ name: "worker-denied" })',
            /not accessible from entry-box/u,
        ],
        ['await devshell.instance.disable({ name: "worker-masked" })', /masked/iu],
        [
            'await devshell.instance.delete({ name: "worker-allowed" })',
            /Unknown method: devshell\.instance\.delete/u,
        ],
        [
            'await devshell.instance.create({ name: "new-wide", provider: "local" })',
            /cannot exceed entry-box/u,
        ],
        [
            'await devshell.instance.create({ name: "new-admin-wide", provider: "local", security: { control: { instances: "*" }, remote: ["worker-allowed"] } })',
            /security\.control\.instances cannot exceed entry-box/u,
        ],
        [
            'await devshell.instance.create({ name: "new-admin-delete", provider: "local", security: { control: { instances: ["create", "delete"] }, remote: ["worker-allowed"] } })',
            /security\.control\.instances cannot exceed entry-box/u,
        ],
    ] as const) {
        await assert.rejects(service.eval({ source }, { principal }), re);
    }

    const directCtx = (p: CodeExecutionPrincipal, parentCallId: string) => ({
        ...p,
        parentCallId,
        signal: new AbortController().signal,
    });
    await assert.rejects(
        provider.invoke(
            "instance",
            "delete",
            { name: "worker-allowed" },
            directCtx(principal, "direct-call"),
        ),
        /not mounted on entry-box/u,
    );

    const manual = { ...principal, autoRemote: false };
    assert.match(service.describe({ target: "instance.disable" }, manual).dts, /\bhandle: string/u);
    await assert.rejects(
        provider.invoke(
            "instance",
            "disable",
            { handle: "worker-allowed" },
            directCtx(manual, "manual-reject"),
        ),
        /manual mode requires an opaque instance handle/u,
    );
    await provider.invoke(
        "instance",
        "disable",
        { handle: "ih-allowed" },
        directCtx(manual, "manual-ok"),
    );

    await service.eval(
        {
            source: 'await devshell.instance.create({ name: "new-scoped", provider: "local", security: { control: { instances: ["create"] }, remote: ["worker-allowed"] } })',
        },
        { principal },
    );
    assert.deepEqual(actions, [
        "disable:worker-allowed",
        "disable:worker-allowed",
        "create:new-scoped",
    ]);
});
