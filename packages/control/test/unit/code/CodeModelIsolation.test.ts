import assert from "node:assert/strict";
import test from "node:test";

import {
    Endpoint,
    createDefaultControlConfig,
    normalizeConfigInstanceDraft,
    statelessMcpContextId,
    type JsonValue,
} from "@portable-devshell/shared";

import type { ContextApi } from "../../../src/context/Api.js";
import { ControlNativeCodeObjectProvider } from "../../../src/code/registry/ControlNativeProvider.js";
import { CodeService } from "../../../src/code/Service.js";
import type { CodeObjectProvider } from "../../../src/code/Api.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";

test("model Code Mode hides native-only namespaces, masks hidden instances, and requires opaque handles", async () => {
    const config = createDefaultControlConfig();
    config.instances.push(
        normalizeConfigInstanceDraft({ name: "primary-local", provider: "local" }),
        normalizeConfigInstanceDraft({ name: "remote-ssh", provider: "local" }),
        normalizeConfigInstanceDraft({ name: "masked-prod", provider: "local" }),
    );
    const endpoint = new Endpoint({ host: "test-control" });
    const contexts = {
        registry: {
            assertInstanceAvailable: async (_ctxId: string, instance: string) => {
                if (instance === "masked-prod") {
                    throw new Error("Instance masked-prod is masked for this Context.");
                }
            },
            referenceInstance: async (_ctxId: string, instance: string) => {
                if (instance === "primary-local") return { current: true };
                if (instance === "remote-ssh")
                    return { current: false, handle: "inst_remote_opaque" };
                return undefined; // masked-prod is masked!
            },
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

    const routedCalls: Array<{ instance?: string; workspace?: string }> = [];
    const bashProvider: CodeObjectProvider = {
        describe: (_principal, instance) => [
            {
                id: "bash",
                methods: [
                    {
                        audiences: ["native", "model"],
                        inputSchema: {
                            additionalProperties: false,
                            properties: { command: { type: "string" } },
                            required: ["command"],
                            type: "object",
                        },
                        name: instance === "remote-ssh" ? "remoteRun" : "run",
                        summary: "Run shell command.",
                    },
                ],
                scopeLevel: "instance",
                summary: "Shell execution.",
            },
            {
                extensionId: "secret-ext",
                id: "blocked",
                methods: [
                    {
                        audiences: ["model"],
                        inputSchema: { type: "object" },
                        name: "ping",
                        summary: "Blocked extension.",
                    },
                ],
                scopeLevel: "control",
                summary: "Blocked.",
            },
        ],
        describeGlobal: () => bashProvider.describe({ audience: "native", localOwner: true, requestId: "global" }),
        owns: (id) => id === "bash" || id === "blocked",
        invoke: async (_obj, _method, input, ctx): Promise<JsonValue> => {
            routedCalls.push({
                ...(ctx.instance === undefined ? {} : { instance: ctx.instance }),
                ...(ctx.workspace === undefined ? {} : { workspace: ctx.workspace }),
            });
            return { ok: true, instance: ctx.instance ?? null, input };
        },
    };

    const nativeProvider = new ControlNativeCodeObjectProvider({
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

    const modelPrincipal = {
        allowedExtensions: ["artifact"],
        audience: "model" as const,
        ctxId: "ctx-1",
        instance: "primary-local",
        localOwner: false,
        requestId: "req-m1",
        workspace: "/work/main",
    };

    // Native-only namespaces (config, context) and disallowed extensions are hidden
    const described = service.describe({}, modelPrincipal);
    assert.ok(described.namespaces.includes("bash"));
    assert.ok(described.namespaces.includes("instance"));
    assert.ok(!described.namespaces.includes("config"));
    assert.ok(!described.namespaces.includes("blocked"));

    // devshell.instance.list() marks current: true without leaking raw instance names,
    // emits opaque handles for peers, and omits masked-prod
    const listed = await service.eval(
        { source: "await devshell.instance.list()" },
        { principal: modelPrincipal },
    );
    assert.deepEqual(listed.value, [
        { current: true, enabled: true, provider: "local" },
        { current: false, enabled: true, handle: "inst_remote_opaque", provider: "local" },
    ]);

    // devshell.name does not leak the raw Control instance name in model mode
    const identity = await service.eval(
        {
            source: `
                const peer = devshell.instance({ handle: "inst_remote_opaque", workspace: "/srv/remote" });
                return { rootName: devshell.name, peerName: peer.name };
            `,
        },
        { principal: modelPrincipal },
    );
    assert.deepEqual(identity.value, {
        peerName: "inst_remote_opaque",
        rootName: "current",
    });

    // describe("instance") reflects model-mode opaque handles rather than raw names
    const instanceDts = service.describe({ target: "instance" }, modelPrincipal);
    assert.match(instanceDts.dts, /handle\?: string; workspace\?: string/u);
    assert.match(instanceDts.dts, /current: boolean/u);
    assert.doesNotMatch(instanceDts.dts, /function call\(target:/u);

    for (const handle of ["primary-local", "current"]) {
        await assert.rejects(service.eval({
            source: `devshell.instance({ handle: "${handle}" }).bash.run({command:"pwd"})`,
        }, { principal: modelPrincipal }), /opaque handle/u);
    }
    assert.deepEqual(routedCalls, []);

    // Using opaque handle resolves to remote-ssh
    const remoteRun = await service.eval(
        {
            source: `
                const r = devshell.instance({ handle: "inst_remote_opaque", workspace: "/srv/remote" });
                return await r.bash.remoteRun({ command: "uname" });
            `,
        },
        { principal: modelPrincipal },
    );
    assert.deepEqual(remoteRun.value, {
        input: { command: "uname" },
        instance: "remote-ssh",
        ok: true,
    });
    assert.deepEqual(routedCalls, [
        { instance: "remote-ssh", workspace: "/srv/remote" },
    ]);

    // Guessing raw instance name in model mode is rejected
    await assert.rejects(
        service.eval(
            {
                source: `
                    const bad = devshell.instance({ name: "masked-prod", workspace: "/srv" });
                    return await bad.bash.run({ command: "id" });
                `,
            },
            { principal: modelPrincipal },
        ),
        /Invalid opaque handle/u,
    );

    // Native-only instance.start is not exposed in model mode
    await assert.rejects(
        service.eval(
            { source: 'await devshell.instance.start({ name: "primary-local" })' },
            { principal: modelPrincipal },
        ),
        /Unknown method: devshell\.instance\.start/u,
    );
    endpoint.close();
});

test("model Code Mode enforces security.remote ACL and supports autoRemote homeDirectory fallback", async () => {
    const config = createDefaultControlConfig();
    config.instances.push(
        normalizeConfigInstanceDraft({
            name: "entry-local",
            provider: "local",
            security: { remote: ["allowed-ssh"] },
        }),
        normalizeConfigInstanceDraft({ name: "allowed-ssh", provider: "local" }),
        normalizeConfigInstanceDraft({ name: "blocked-prod", provider: "local" }),
    );
    const endpoint = new Endpoint({ host: "test-control" });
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
            referenceInstance: async (_ctxId: string, instance: string) =>
                instance === "entry-local"
                    ? { current: true }
                    : { current: false, handle: `h-${instance}` },
            visibleInstance: (_ctxId: string, target: { name: string }) => target.name,
            resolveRemoteInstanceHandle: async (_ctxId: string, handle: string) =>
                handle.replace(/^h-/u, ""),
        },
    } as unknown as ContextApi;

    const registry = new InstanceRegistry([
        { config: { name: "entry-local", remoteAcl: ["allowed-ssh"] } } as never,
        { config: { name: "allowed-ssh", remoteAcl: ["*"] } } as never,
        { config: { name: "blocked-prod", remoteAcl: ["*"] } } as never,
    ]);

    const calls: Array<{ instance?: string; workspace?: string }> = [];
    const bashProvider: CodeObjectProvider = {
        describe: () => [
            {
                id: "bash",
                methods: [
                    {
                        audiences: ["native", "model"],
                        inputSchema: {
                            additionalProperties: false,
                            properties: { command: { type: "string" } },
                            required: ["command"],
                            type: "object",
                        },
                        name: "run",
                        summary: "Run shell command.",
                    },
                ],
                scopeLevel: "instance",
                summary: "Shell execution.",
            },
        ],
        describeGlobal: () => bashProvider.describe({ audience: "native", localOwner: true, requestId: "global" }),
        owns: (id) => id === "bash",
        invoke: async (_obj, _method, _input, ctx): Promise<JsonValue> => {
            calls.push({
                ...(ctx.instance === undefined ? {} : { instance: ctx.instance }),
                ...(ctx.workspace === undefined ? {} : { workspace: ctx.workspace }),
            });
            return { instance: ctx.instance ?? null, workspace: ctx.workspace ?? null };
        },
    };

    const nativeProvider = new ControlNativeCodeObjectProvider({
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

    const autoPrincipal = {
        allowedExtensions: ["instance"],
        audience: "model" as const,
        autoRemote: true,
        ctxId: "ctx-auto",
        instance: "entry-local",
        localOwner: false,
        requestId: "req-auto",
        workspace: "/repo/local",
    };

    const listed = await service.eval(
        { source: "await devshell.instance.list()" },
        { principal: autoPrincipal },
    );
    assert.deepEqual(listed.value, [
        { current: true, enabled: true, name: "entry-local", provider: "local" },
        { current: false, enabled: true, name: "allowed-ssh", provider: "local" },
    ]);

    const remoteRun = await service.eval(
        {
            source: `
                const peer = devshell.instance("allowed-ssh");
                return await peer.bash.run({ command: "pwd" });
            `,
        },
        { principal: autoPrincipal },
    );
    assert.deepEqual(remoteRun.value, {
        instance: "allowed-ssh",
        workspace: "/home/allowed-ssh",
    });
    assert.deepEqual(autoAttached, ["allowed-ssh"]);
    assert.deepEqual(calls, [{ instance: "allowed-ssh", workspace: "/home/allowed-ssh" }]);

    // Explicit withWorkspace on an auto-remote target still triggers attachAutoRemote
    // so on-demand workers are started/referenced while honoring the requested workspace.
    const explicitRemoteWorkspace = await service.eval(
        {
            source: `
                const peer = devshell.instance("allowed-ssh").withWorkspace("/srv/app");
                return await peer.bash.run({ command: "ls" });
            `,
        },
        { principal: autoPrincipal },
    );
    assert.deepEqual(explicitRemoteWorkspace.value, {
        instance: "allowed-ssh",
        workspace: "/srv/app",
    });
    assert.deepEqual(autoAttached, ["allowed-ssh", "allowed-ssh"]);
    assert.deepEqual(calls.at(-1), { instance: "allowed-ssh", workspace: "/srv/app" });

    await assert.rejects(
        service.eval(
            {
                source: `
                    const blocked = devshell.instance({ name: "blocked-prod" });
                    return await blocked.bash.run({ command: "id" });
                `,
            },
            { principal: autoPrincipal },
        ),
        /not accessible from entry-local/u,
    );
    endpoint.close();
});

test("manual model Code Mode requires remote attachment and enforces security.mode=workspace", async () => {
    const endpoint = new Endpoint({ host: "test-control" });
    const attachedWorkspaces = new Map<string, string>();
    const contexts = {
        environment: {
            attachAutoRemote: async (
                _ctxId: string,
                _entryInstance: string,
                targetInstance: string,
            ) => ({
                instance: targetInstance,
                temporaryDirectory: "/tmp/remote",
                workspace: `/home/${targetInstance}`,
            }),
        },
        registry: {
            assertInstanceAvailable: async () => undefined,
            referenceInstance: async (_ctxId: string, instance: string) =>
                instance === "entry-local"
                    ? { current: true }
                    : { current: false, handle: `ih-${instance}` },
            resolveEnvironment: async (_ctxId: string, instance: string) => {
                const workspace = attachedWorkspaces.get(instance);
                return workspace === undefined
                    ? undefined
                    : { instance, workspace };
            },
            visibleInstance: (_ctxId: string, target: { handle: string } | { name: string }) =>
                "name" in target ? target.name : target.handle.replace(/^ih-/u, ""),
            resolveRemoteInstanceHandle: async (_ctxId: string, handle: string) =>
                handle.replace(/^ih-/u, ""),
        },
    } as unknown as ContextApi;

    const registry = new InstanceRegistry([
        {
            config: {
                name: "entry-local",
                remoteAcl: ["*"],
                securityMode: "workspace",
            },
        } as never,
        {
            config: {
                name: "strict-remote",
                remoteAcl: ["*"],
                securityMode: "workspace",
            },
        } as never,
        {
            config: {
                name: "open-remote",
                remoteAcl: ["*"],
                securityMode: "disabled",
            },
        } as never,
    ]);

    const calls: Array<{ instance?: string; workspace?: string }> = [];
    const bashProvider: CodeObjectProvider = {
        describe: () => [
            {
                id: "bash",
                methods: [
                    {
                        audiences: ["native", "model"],
                        inputSchema: {
                            additionalProperties: false,
                            properties: { command: { type: "string" } },
                            required: ["command"],
                            type: "object",
                        },
                        name: "run",
                        summary: "Run shell command.",
                    },
                ],
                scopeLevel: "instance",
                summary: "Shell execution.",
            },
        ],
        describeGlobal: () => bashProvider.describe({ audience: "native", localOwner: true, requestId: "global" }),
        owns: (id) => id === "bash",
        invoke: async (_obj, _method, _input, ctx): Promise<JsonValue> => {
            calls.push({
                ...(ctx.instance === undefined ? {} : { instance: ctx.instance }),
                ...(ctx.workspace === undefined ? {} : { workspace: ctx.workspace }),
            });
            return { instance: ctx.instance ?? null, workspace: ctx.workspace ?? null };
        },
    };

    const config = createDefaultControlConfig();
    config.instances.push(
        normalizeConfigInstanceDraft({
            name: "entry-local",
            provider: "local",
            security: { mode: "workspace", remote: ["*"] },
        }),
        normalizeConfigInstanceDraft({
            name: "strict-remote",
            provider: "local",
            security: { mode: "workspace", remote: ["*"] },
        }),
        normalizeConfigInstanceDraft({
            name: "open-remote",
            provider: "local",
            security: { mode: "disabled", remote: ["*"] },
        }),
    );
    const nativeProvider = new ControlNativeCodeObjectProvider({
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

    const manualPrincipal = {
        allowedExtensions: ["instance"],
        audience: "model" as const,
        ctxId: "ctx-manual",
        instance: "entry-local",
        localOwner: false,
        requestId: "req-manual",
        workspace: "/work/main",
    };

    // Unattached remote instance is rejected in manual model Code Mode
    await assert.rejects(
        service.eval(
            {
                source: `
                    const peer = devshell.instance({ handle: "ih-open-remote", workspace: "/srv/app" });
                    return await peer.bash.run({ command: "pwd" });
                `,
            },
            { principal: manualPrincipal },
        ),
        /No workspace is attached to this remote instance/u,
    );

    // Once attached, manual model Code Mode executes against the attached remote instance
    attachedWorkspaces.set("open-remote", "/srv/app");
    for (const spec of ['{handle: 17}', '{name: false}', '{handle: ""}', '{name: "peer", handle: "ih-peer"}', '{handel: "peer"}', 'new Date()', 'Promise.resolve("peer")']) {
        await assert.rejects(service.eval({
            source: `devshell.instance(${spec}).bash.run({command: "pwd"})`,
        }, { principal: manualPrincipal }), /non-empty string|only one|Unknown instance target field|requires an instance name/u);
    }
    await assert.rejects(service.eval({ source: "devshell.withWorkspace(5).ready()" },
        { principal: manualPrincipal }), /workspace must be a non-empty string/u);
    assert.deepEqual(calls, []);
    const manualAllowed = await service.eval(
        {
            source: `
                const peer = devshell.instance({ handle: "ih-open-remote" });
                return await peer.bash.run({ command: "pwd" });
            `,
        },
        { principal: manualPrincipal },
    );
    assert.deepEqual(manualAllowed.value, {
        instance: "open-remote",
        workspace: "/srv/app",
    });

    // Primary instance with security.mode="workspace" cannot switch workspace outside attached root
    await assert.rejects(
        service.eval(
            {
                source: `
                    const escaped = devshell.withWorkspace("/etc");
                    return await escaped.bash.run({ command: "pwd" });
                `,
            },
            { principal: manualPrincipal },
        ),
        /security\.mode="workspace"/u,
    );

    // Auto-remote target with security.mode="workspace" cannot escape its attached $HOME via withWorkspace
    const autoPrincipal = {
        ...manualPrincipal,
        autoRemote: true,
        ctxId: "ctx-auto",
    };
    await assert.rejects(
        service.eval(
            {
                source: `
                    const peer = devshell.instance("strict-remote").withWorkspace("/srv/app");
                    return await peer.bash.run({ command: "pwd" });
                `,
            },
            { principal: autoPrincipal },
        ),
        /security\.mode="workspace"/u,
    );

    // Staying on the attached $HOME (or trailing-slash equivalent) succeeds
    const strictHome = await service.eval(
        {
            source: `
                const peer = devshell.instance("strict-remote").withWorkspace("/home/strict-remote/");
                return await peer.bash.run({ command: "pwd" });
            `,
        },
        { principal: autoPrincipal },
    );
    assert.deepEqual(strictHome.value, {
        instance: "strict-remote",
        workspace: "/home/strict-remote/",
    });
    assert.equal(calls.length, 2);
    endpoint.close();
});

test("devshell.instance.list exposes instance tags/description and filters by tag", async () => {
    const config = createDefaultControlConfig();
    config.instances.push(
        normalizeConfigInstanceDraft({
            description: "Local dev box",
            name: "entry-local",
            provider: "local",
            security: { remote: ["*"] },
            tags: ["dev"],
        }),
        normalizeConfigInstanceDraft({
            description: "Tokyo web node",
            name: "prod-web",
            provider: "local",
            tags: ["prod", "web"],
        }),
        normalizeConfigInstanceDraft({
            name: "prod-db",
            provider: "local",
            tags: ["prod", "db"],
        }),
    );
    const endpoint = new Endpoint({ host: "test-control" });
    const registry = new InstanceRegistry([
        { config: { name: "entry-local", remoteAcl: ["*"] } } as never,
        { config: { name: "prod-web", remoteAcl: ["*"] } } as never,
        { config: { name: "prod-db", remoteAcl: ["*"] } } as never,
    ]);
    const contexts = {
        registry: {
            assertInstanceAvailable: async () => undefined,
            referenceInstance: async (_ctxId: string, instance: string) =>
                instance === "entry-local"
                    ? { current: true }
                    : { current: false, handle: `ih-${instance}` },
        },
    } as unknown as ContextApi;
    const nativeProvider = new ControlNativeCodeObjectProvider({
        config: () => config,
        contexts,
        endpoint,
        instances: registry,
    });
    const service = new CodeService({
        contexts,
        endpoint,
        instances: registry,
        providers: [nativeProvider],
    });

    const filtered = await service.eval(
        { source: 'await devshell.instance.list({ tag: "prod" })' },
        {
            principal: {
                allowedExtensions: ["instance"],
                audience: "model",
                autoRemote: true,
                ctxId: "ctx-tags",
                instance: "entry-local",
                localOwner: false,
                requestId: "req-tags",
                workspace: "/repo",
            },
        },
    );
    assert.deepEqual(filtered.value, [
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
    ]);
    endpoint.close();
});

test("instance.list outputSchema matches emitted fields for both model non-autoRemote and native audiences", async () => {
    const config = createDefaultControlConfig();
    config.instances.push(
        normalizeConfigInstanceDraft({
            description: "Local dev box",
            name: "entry-local",
            provider: "local",
            security: { remote: ["*"] },
            tags: ["dev"],
        }),
        normalizeConfigInstanceDraft({
            description: "Remote worker",
            name: "remote-box",
            provider: "local",
            tags: ["prod"],
        }),
    );
    const endpoint = new Endpoint({ host: "test-control" });
    const registry = new InstanceRegistry([
        { config: { name: "entry-local", remoteAcl: ["*"] } } as never,
    ]);
    const contexts = {
        registry: {
            assertInstanceAvailable: async () => undefined,
            referenceInstance: async (_ctxId: string, instance: string) =>
                instance === "entry-local"
                    ? { current: true }
                    : { current: false, handle: `ih-${instance}` },
        },
    } as unknown as ContextApi;

    const nativeProvider = new ControlNativeCodeObjectProvider({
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

    const modelManualPrincipal = {
        allowedExtensions: ["instance"],
        audience: "model" as const,
        ctxId: "ctx-schema",
        instance: "entry-local",
        localOwner: false,
        requestId: "req-schema-model",
        workspace: "/repo",
    };
    const nativePrincipal = {
        audience: "native" as const,
        localOwner: true,
        requestId: "req-schema-native",
    };

    // 1. Model non-autoRemote outputSchema & .d.ts include optional description and tags
    const modelDescriptor = nativeProvider
        .describe(modelManualPrincipal)
        .find((desc) => desc.id === "instance")!;
    const modelListMethod = modelDescriptor.methods.find((m) => m.name === "list")!;
    const modelItemProps = (
        modelListMethod.outputSchema as {
            items: { properties: Record<string, unknown>; required: string[] };
        }
    ).items;
    assert.deepEqual(modelItemProps.properties.description, { type: "string" });
    assert.deepEqual(modelItemProps.properties.tags, {
        items: { type: "string" },
        type: "array",
    });
    assert.ok(!modelItemProps.required.includes("description"));
    assert.ok(!modelItemProps.required.includes("tags"));

    const modelDts = service.describe({ target: "instance.list" }, modelManualPrincipal).dts;
    assert.match(modelDts, /description\?: string/u);
    assert.match(modelDts, /tags\?: string\[\]/u);
    assert.match(modelDts, /handle\?: string/u);

    const modelListed = await service.eval(
        { source: "await devshell.instance.list()" },
        { principal: modelManualPrincipal },
    );
    assert.deepEqual(modelListed.value, [
        {
            current: true,
            description: "Local dev box",
            enabled: true,
            provider: "local",
            tags: ["dev"],
        },
        {
            current: false,
            description: "Remote worker",
            enabled: true,
            handle: "ih-remote-box",
            provider: "local",
            tags: ["prod"],
        },
    ]);

    // 2. Native outputSchema & .d.ts include required active: boolean matching runtime listRawInstances
    const nativeDescriptor = nativeProvider
        .describe(nativePrincipal)
        .find((desc) => desc.id === "instance")!;
    const nativeListMethod = nativeDescriptor.methods.find((m) => m.name === "list")!;
    const nativeItemProps = (
        nativeListMethod.outputSchema as {
            items: { properties: Record<string, unknown>; required: string[] };
        }
    ).items;
    assert.deepEqual(nativeItemProps.properties.active, { type: "boolean" });
    assert.ok(nativeItemProps.required.includes("active"));

    const nativeDts = service.describe({ target: "instance.list" }, nativePrincipal).dts;
    assert.match(nativeDts, /active: boolean/u);

    const nativeListed = await service.eval(
        { source: "await devshell.instance.list()" },
        { principal: nativePrincipal },
    );
    assert.deepEqual(nativeListed.value, [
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
            description: "Remote worker",
            enabled: true,
            mcpEnabled: true,
            name: "remote-box",
            provider: "local",
            tags: ["prod"],
        },
    ]);

    // 3. TargetResolver config fallback enforces security.remote ACL even when registry lacks entry
    const configOnlyService = new CodeService({
        config: () => {
            const restricted = createDefaultControlConfig();
            restricted.instances.push(
                normalizeConfigInstanceDraft({
                    name: "entry-only-cfg",
                    provider: "local",
                    security: { remote: ["allowed-only"] },
                }),
                normalizeConfigInstanceDraft({ name: "allowed-only", provider: "local" }),
                normalizeConfigInstanceDraft({ name: "denied-only", provider: "local" }),
            );
            return restricted;
        },
        contexts,
        endpoint,
        instances: new InstanceRegistry([]),
        providers: [nativeProvider],
    });
    await assert.rejects(
        configOnlyService.eval(
            {
                source: `
                    const blocked = devshell.instance("denied-only");
                    return await blocked.ready();
                `,
            },
            {
                principal: {
                    allowedExtensions: ["instance"],
                    audience: "model",
                    autoRemote: true,
                    ctxId: "ctx-cfg-fallback",
                    instance: "entry-only-cfg",
                    localOwner: false,
                    requestId: "req-cfg-fallback",
                    workspace: "/repo",
                },
            },
        ),
        /not accessible from entry-only-cfg/u,
    );

    endpoint.close();
});

test("TargetResolver preserves ACL and availability errors for resolved opaque handles in autoRemote mode", async () => {
    const { TargetResolver } = await import("../../../src/code/TargetResolver.js");
    const maskedError = new Error("Instance masked-box is masked in this Context.");
    const resolver = new TargetResolver({
        config: () => {
            const base = createDefaultControlConfig();
            base.instances.push(
                normalizeConfigInstanceDraft({
                    name: "entry-box",
                    provider: "local",
                    security: { remote: ["allowed-box", "masked-box"] },
                }),
                normalizeConfigInstanceDraft({ name: "denied-box", provider: "local" }),
                normalizeConfigInstanceDraft({ name: "masked-box", provider: "local" }),
            );
            return base;
        },
        contexts: {
            environment: {} as never,
            registry: {
                async assertInstanceAvailable(_ctxId: string, instance: string) {
                    if (instance === "masked-box") throw maskedError;
                },
                async resolveRemoteInstanceHandle(_ctxId: string, handle: string) {
                    if (handle === "h_denied") return "denied-box";
                    if (handle === "h_masked") return "masked-box";
                    throw new Error("unknown handle");
                },
            } as never,
        } as never,
    });

    const principal = {
        allowedExtensions: ["instance"],
        audience: "model" as const,
        autoRemote: true,
        ctxId: "ctx-1",
        instance: "entry-box",
        localOwner: false,
        requestId: "req-1",
        workspace: "/repo",
    };

    await assert.rejects(
        resolver.resolveTargetInstance(principal, "entry-box", "h_denied"),
        /Instance denied-box is not accessible from entry-box/u,
    );
    await assert.rejects(
        resolver.resolveTargetInstance(principal, "entry-box", "h_masked"),
        /Instance masked-box is masked in this Context/u,
    );
});

test("stateless remote profile handles keep the workspace resolved at open", async (t) => {
    const endpoint = new Endpoint({ host: "test-control" });
    t.after(() => endpoint.close());
    const instances = new InstanceRegistry([
        { config: { name: "local", remoteAcl: ["peer"] } } as never,
        { config: { name: "peer" } } as never,
    ]);
    const browser: CodeObjectProvider = {
        describe: () => [{
            id: "browser", callable: true, requiresWorkspace: false, scopeLevel: "instance",
            methods: [], summary: "Browser profiles",
        }],
        describeGlobal: () => browser.describe({ audience: "native", localOwner: true, requestId: "global" }),
        owns: (id) => id === "browser",
        invoke: async () => undefined,
        openHandle: async (_id, profile) => String(profile),
        invokeHandle: async (_id, _handle, _method, _input, context) => ({
            instance: context.instance ?? null, workspace: context.workspace ?? null,
        }),
    };
    const service = new CodeService({
        instances,
        providers: [browser, new ControlNativeCodeObjectProvider({
            instances, endpoint,
        })],
    });
    const principal = {
        audience: "model" as const, autoRemote: true, instance: "local", localOwner: false,
        requestId: "stateless", workspace: "/local/repo", toolCtxId: statelessMcpContextId,
    };
    for (const target of ['devshell.withWorkspace("relative")', 'devshell.instance({ name: "peer", workspace: "relative" })']) {
        await assert.rejects(service.eval({ source: `${target}.browser("work").snapshot()` },
            { principal }), /workspace must be an absolute path/u);
    }
    const result = await service.eval({ source: `
        const peer = devshell.instance("peer");
        return [
            await peer.browser("work").snapshot(),
            await peer.withWorkspace("/remote/repo").browser("bound").snapshot(),
            await devshell.browser("default").snapshot(),
        ];
    ` }, { principal });
    assert.deepEqual(result.value, [
        { instance: "peer", workspace: null },
        { instance: "peer", workspace: "/remote/repo" },
        { instance: "local", workspace: "/local/repo" },
    ]);
});

test("model Code Mode exposes and enforces mounted [security.control].instances with ACL/mask target scope and create subset guard", async () => {
    const endpoint = new Endpoint({ host: "control-mounted-admin" });
    const actions: string[] = [];
    const cfg = createDefaultControlConfig();
    cfg.instances.push(
        normalizeConfigInstanceDraft({
            name: "entry-box",
            provider: "local",
            security: {
                control: { instances: ["create", "disable", "enable"] },
                remote: ["worker-allowed", "worker-masked"],
            },
        }),
        normalizeConfigInstanceDraft({ name: "worker-allowed", provider: "local" }),
        normalizeConfigInstanceDraft({ name: "worker-masked", provider: "local" }),
        normalizeConfigInstanceDraft({ name: "worker-denied", provider: "local" }),
    );
    const contexts = {
        environment: {} as never,
        registry: {
            async assertInstanceAvailable(_ctxId: string, instance: string) {
                if (instance === "worker-masked") {
                    throw new Error("Instance worker-masked is masked in this Context.");
                }
            },
            async resolveRemoteInstanceHandle(_ctxId: string, handle: string) {
                if (handle === "ih-allowed") return "worker-allowed";
                throw new Error("unknown handle");
            },
        } as never,
    } as never;
    const provider = new ControlNativeCodeObjectProvider({
        config: () => cfg,
        contexts,
        endpoint,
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
        instances: new InstanceRegistry([]),
    });
    const service = new CodeService({
        config: () => cfg,
        contexts,
        endpoint,
        instances: new InstanceRegistry([]),
        providers: [provider],
    });
    const principal = {
        audience: "model" as const,
        autoRemote: true,
        ctxId: "ctx-admin",
        instance: "entry-box",
        localOwner: false,
        requestId: "req-admin",
        workspace: "/srv/entry",
    };

    // Model discovery exposes ONLY mounted methods (create/disable/enable), NOT unmounted delete.
    const described = service.describe({ target: "instance" }, principal);
    assert.match(described.dts, /\bcreate\b/u);
    assert.match(described.dts, /\bdisable\b/u);
    assert.match(described.dts, /\benable\b/u);
    assert.doesNotMatch(described.dts, /\bdelete\(/u);

    // Mounted disable succeeds on ACL-allowed unmasked target.
    await service.eval(
        { source: 'await devshell.instance.disable({ name: "worker-allowed" })' },
        { principal },
    );
    // Out-of-ACL target and masked target are rejected.
    await assert.rejects(
        service.eval(
            { source: 'await devshell.instance.disable({ name: "worker-denied" })' },
            { principal },
        ),
        /not accessible from entry-box/u,
    );
    await assert.rejects(
        service.eval(
            { source: 'await devshell.instance.disable({ name: "worker-masked" })' },
            { principal },
        ),
        /masked/iu,
    );
    // Unmounted delete is hidden from the QuickJS proxy AND rejected if invoked directly.
    await assert.rejects(
        service.eval(
            { source: 'await devshell.instance.delete({ name: "worker-allowed" })' },
            { principal },
        ),
        /Unknown method: devshell\.instance\.delete/u,
    );
    await assert.rejects(
        provider.invoke(
            "instance",
            "delete",
            { name: "worker-allowed" },
            {
                ...principal,
                parentCallId: "direct-call",
                signal: new AbortController().signal,
            },
        ),
        /not mounted on entry-box/u,
    );
    // Create rejects widening security.remote beyond entry's restricted ACL (including default "*").
    await assert.rejects(
        service.eval(
            { source: 'await devshell.instance.create({ name: "new-wide", provider: "local" })' },
            { principal },
        ),
        /cannot exceed entry-box/u,
    );
    // Create rejects widening security.control.instances beyond entry's mounted permissions (e.g. "*" or "delete").
    await assert.rejects(
        service.eval(
            {
                source: 'await devshell.instance.create({ name: "new-admin-wide", provider: "local", security: { control: { instances: "*" }, remote: ["worker-allowed"] } })',
            },
            { principal },
        ),
        /security\.control\.instances cannot exceed entry-box/u,
    );
    await assert.rejects(
        service.eval(
            {
                source: 'await devshell.instance.create({ name: "new-admin-delete", provider: "local", security: { control: { instances: ["create", "delete"] }, remote: ["worker-allowed"] } })',
            },
            { principal },
        ),
        /security\.control\.instances cannot exceed entry-box/u,
    );
    // Manual mode (autoRemote=false) requires opaque handle for disable/enable/delete and rejects raw peer names.
    const manualPrincipal = { ...principal, autoRemote: false };
    const manualDts = service.describe({ target: "instance.disable" }, manualPrincipal).dts;
    assert.match(manualDts, /\bhandle: string/u);
    await assert.rejects(
        provider.invoke(
            "instance",
            "disable",
            { handle: "worker-allowed" },
            {
                ...manualPrincipal,
                parentCallId: "manual-plaintext-reject",
                signal: new AbortController().signal,
            },
        ),
        /manual mode requires an opaque instance handle/u,
    );
    await provider.invoke(
        "instance",
        "disable",
        { handle: "ih-allowed" },
        {
            ...manualPrincipal,
            parentCallId: "manual-handle-ok",
            signal: new AbortController().signal,
        },
    );
    // Create succeeds when security.remote AND security.control.instances are subsets of entry's bounds.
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
    endpoint.close();
});
