import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import {
    createDefaultControlConfig,
    Endpoint,
    normalizeConfigDraft,
    Stream,
} from "@portable-devshell/shared";
import { ControlFactory, resolveControlExtensionAssetLimits } from "../../../src/Factory.ts";
import { ControlConfig } from "../../../src/config/index.ts";
import { ControlInstances } from "../../../src/instance/index.ts";
import { modelInContext, OWNER } from "../object/ObjectTestHarness.ts";
import { McpRuntimeFactory } from "../../../src/server/mcp/Runtime.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

test("Control grants the reserved Agent Extension a bounded large-Provider asset budget only", () => {
    assert.equal(resolveControlExtensionAssetLimits("artifact"), undefined);
    assert.equal(resolveControlExtensionAssetLimits("skill"), undefined);
    assert.deepEqual(resolveControlExtensionAssetLimits("agent"), {
        maxCompressedBytes: 128 * 1024 * 1024,
        maxFileBytes: 256 * 1024 * 1024,
        maxLogicalBytes: 512 * 1024 * 1024,
    });
});

test("Control Factory releases an acquired HTTP Lease when MCP construction fails", async () => {
    const homeDirectory = await createTestTempDirectory("control-factory-mcp-failure");
    const config = new ControlConfig();
    const document = createDefaultControlConfig();
    document.mcp.enabled = true;
    document.mcp.listenHost = "127.0.0.1";
    document.mcp.listenPort = 0;
    document.web.enabled = false;
    config.set(document);
    const instances = new ControlInstances();
    const production = new McpRuntimeFactory();
    let acquired: { start(): Promise<void> } | undefined;
    const factory = new ControlFactory({
        builtinExtensionSources: [],
        mcpFactory: {
            wire(...args: Parameters<McpRuntimeFactory["wire"]>) {
                acquired = production.wire(...args)?.server;
                throw new Error("MCP construction failed");
            },
        } as never,
    });
    try {
        await assert.rejects(
            factory.create({
                config,
                homeDirectory,
                instances,
                socketPath: join(homeDirectory, "control.sock"),
                restart: async () => {},
                shutdown: async () => {},
            }),
            /MCP construction failed/u,
        );
        assert.ok(acquired);
        await assert.rejects(acquired.start(), /disposed/u);
    } finally {
        await instances.close();
        await rm(homeDirectory, { recursive: true, force: true });
    }
});

test("Control Factory closes composed MCP and HTTP owners if runtime attachment fails", async () => {
    const homeDirectory = await createTestTempDirectory("control-factory-attach-failure");
    const config = new ControlConfig();
    const document = createDefaultControlConfig();
    document.mcp.enabled = true;
    document.mcp.listenHost = "127.0.0.1";
    document.mcp.listenPort = 0;
    document.web.enabled = false;
    config.set(document);
    const instances = new ControlInstances();
    instances.attachRuntime = () => {
        throw new Error("runtime attachment failed");
    };
    const production = new McpRuntimeFactory();
    let acquired: { start(): Promise<void> } | undefined;
    const factory = new ControlFactory({
        builtinExtensionSources: [],
        mcpFactory: {
            wire(...args: Parameters<McpRuntimeFactory["wire"]>) {
                const host = production.wire(...args);
                acquired = host?.server;
                return host;
            },
        } as never,
    });
    try {
        await assert.rejects(
            factory.create({
                config,
                homeDirectory,
                instances,
                socketPath: join(homeDirectory, "control.sock"),
                restart: async () => {},
                shutdown: async () => {},
            }),
            /runtime attachment failed/u,
        );
        assert.ok(acquired);
        await assert.rejects(acquired.start(), /disposed/u);
    } finally {
        await instances.close();
        await rm(homeDirectory, { recursive: true, force: true });
    }
});

async function createFactory(t: test.TestContext, names = ["dev-local"]) {
    const homeDirectory = await createTestTempDirectory("control-factory");
    const config = new ControlConfig();
    config.set(
        normalizeConfigDraft({
            instances: names.map((name) => ({ name, provider: "local" as const })),
            mcp: { enabled: false },
            web: { enabled: false },
        }),
    );
    const instances = new ControlInstances();
    await instances.load(config.require());
    const { state } = await new ControlFactory({ builtinExtensionSources: [] }).create({
        config,
        instances,
        homeDirectory,
        socketPath: join(homeDirectory, "control.sock"),
        restart: async () => {},
        shutdown: async () => {},
    });
    t.after(async () => {
        await state.close();
        await instances.close();
        await rm(homeDirectory, { recursive: true, force: true });
    });
    await state.initialize();
    return { config, homeDirectory, instances, state, ...state.objectCore! };
}

test("Web and MCP section updates persist the flat fields advertised by their schemas", async (t) => {
    const { dispatcher, homeDirectory } = await createFactory(t);
    for (const [domain, listenPort, kind] of [
        ["web", 17892, "web.updated"],
        ["mcp", 17891, "mcp.endpoint.updated"],
    ] as const) {
        const path = `/config/${domain}`;
        assert.partialDeepStrictEqual(await dispatcher.invoke(OWNER, path, "schema", {}), {
            schema: { properties: { listenPort: { type: "integer" } } },
        });
        assert.partialDeepStrictEqual(
            await dispatcher.invoke(OWNER, path, "update", { listenPort }),
            {
                appliedChanges: [{ kind, target: domain }],
            },
        );
        await assert.rejects(
            dispatcher.invoke(OWNER, path, "update", { patch: { listenPort: 17893 } }),
            /patch/u,
        );
    }
    const saved = await new ControlConfig().load(homeDirectory);
    assert.equal(saved.web.listenPort, 17892);
    assert.equal(saved.mcp.listenPort, 17891);
});

test("network updates normalize the first patch and reject invalid modes before persistence", async (t) => {
    const { config, dispatcher, homeDirectory } = await createFactory(t);
    const update = (input: Record<string, string | boolean>) =>
        dispatcher.invoke(OWNER, "/config/network", "update", input);
    assert.equal(config.require().network, undefined);
    await update({ direct: false });
    await assert.rejects(update({ mode: "invalid" }), /network.mode/u);
    const saved = await new ControlConfig().load(homeDirectory);
    assert.equal(saved.network?.mode, "legacy");
    assert.deepEqual(saved.network, config.require().network);
});

test("reload flags unapplied instance changes and preserves a pending restart", async (t) => {
    const { config, dispatcher, homeDirectory } = await createFactory(t);
    await config.store.write({ ...config.require(), instances: [] }, homeDirectory);
    const reload = () => dispatcher.invoke(OWNER, "/config", "reload", {});
    assert.partialDeepStrictEqual(await reload(), { instances: [], restartControlRequired: true });
    assert.partialDeepStrictEqual(await reload(), { restartControlRequired: true });
});

test("instance authorization operations are not advertised as RPC handlers", async (t) => {
    const { dispatcher, registry } = await createFactory(t);
    const methods = dispatcher.describeObject(OWNER, "/instances")!.methods.map((m) => m.name);
    assert.equal(dispatcher.explain(OWNER, "/instances", "list").allowed, true);
    assert.equal(methods.includes("list"), true);
    assert.equal(methods.includes("listInstances"), false);
    assert.partialDeepStrictEqual(await dispatcher.invoke(OWNER, "/instances", "list", {}), [
        { name: "dev-local" },
    ]);
    const entry = registry.getInstanceByName("dev-local")!;
    const ctx = registry.upsertContext({ ctxId: "ctx-delegated", entryInstanceId: entry.id });
    const model = modelInContext(ctx.ctxId, entry.id, entry.name);
    assert.deepEqual(
        dispatcher.describeObject(model, "/instances")?.methods.map((m) => m.name),
        ["create"],
    );
    assert.equal(dispatcher.explain(model, "/instances", "delete").allowed, false);
    await assert.rejects(
        dispatcher.invoke(model, "/instances", "create", {
            name: "pwn-local",
            provider: "local",
            security: { control: { instances: "*" }, remote: ["*"] },
        }),
        /cannot exceed/iu,
    );
    assert.ok(registry.getCapability(entry.id, "logs"));
});

test("instance objects update configuration and retain owner maintenance after disable", async (t) => {
    const { dispatcher, instances } = await createFactory(t);
    const path = "/instances/dev-local";
    const configPath = `/config${path}`;
    await dispatcher.invoke(OWNER, configPath, "update", { description: "updated" });
    const instance = instances.registry.get("dev-local")!;
    const stop = t.mock.method(instance, "stopWorkerForDisable", async () => {});
    await dispatcher.invoke(OWNER, "/instances", "disable", { instanceName: "dev-local" });
    assert.equal(stop.mock.callCount(), 1);
    assert.equal(instances.registry.get("dev-local"), undefined);
    assert.partialDeepStrictEqual(await dispatcher.invoke(OWNER, path, "get", {}), {
        enabled: false,
    });
    assert.partialDeepStrictEqual(await dispatcher.invoke(OWNER, configPath, "get", {}), {
        description: "updated",
        enabled: false,
    });
    assert.equal(dispatcher.explain(OWNER, path, "disable").allowed, false);
    await dispatcher.invoke(OWNER, "/instances", "enable", { instanceName: "dev-local" });
    assert.ok(instances.registry.get("dev-local"));
});

test("Factory isolates live worker catalogs and resolves the workspace from the calling space", async (t) => {
    const { state, instances, dispatcher, registry } = await createFactory(t, ["alpha", "beta"]);
    const worker = new Endpoint({ host: "alpha" });
    t.after(() => worker.close());
    const path = "/instances/alpha/sample";
    const schema = { type: "object" } as const;
    const register = (instance: string, name: string) =>
        instances.registry.get(instance)!.toolDefinitions.register([
            {
                name,
                group: "sample",
                description: name,
                requiredCapabilities: [],
                inputSchema: schema,
                outputSchema: schema,
            },
        ]);
    register("alpha", "sample_read");
    const beta = register("beta", "sample_write");
    await Promise.resolve();
    const code = state.code!;
    const { dts } = code.describe(
        {},
        { audience: "model", instance: "alpha", localOwner: false, requestId: "alpha" },
    );
    assert.match(dts, /readonly sample: .*read/u);
    assert.doesNotMatch(dts, /readonly worker\.|sample: .*write/u);
    const grammar = code.larkGrammar!();
    beta.dispose();
    await Promise.resolve();
    assert.equal(code.larkGrammar!(), grammar);
    assert.deepEqual(
        dispatcher.describeObject(OWNER, path)!.methods.map((m) => m.name),
        ["read"],
    );
    const id = registry.getInstanceByName("alpha")!.id;
    assert.equal(registry.getCapability(id, "code"), undefined);
    assert.equal(registry.getCapability(id, "environ"), undefined);
    const { ctxId } = await state.contexts.api.registry.create({
        principal: "test",
        environments: [{ instance: "alpha", workspace: "/bound" }],
    });
    const tools = new Stream(worker.bind("tool"));
    tools.onOpen((stream, _name, message) => stream.close(message));
    t.mock.method(state.internalEndpoint, "connect", () =>
        worker.bind("client").connect("alpha", "tool"),
    );
    const principal = modelInContext(ctxId, id, "alpha");
    assert.deepEqual(await dispatcher.invoke(principal, path, "read", {}), {
        ctxId,
        input: {},
        toolName: "sample_read",
        workspace: "/bound",
    });
    await assert.rejects(dispatcher.invoke(OWNER, path, "read", {}), /requires a workspace/u);
    const unbound = await state.contexts.api.registry.create({
        principal: "test",
        environments: [{ instance: "alpha" }],
    });
    await assert.rejects(
        dispatcher.invoke(modelInContext(unbound.ctxId, id, "alpha"), path, "read", {}),
        /requires a workspace/u,
    );
    assert.deepEqual(await dispatcher.invoke(OWNER, path, "read", {}, { workspace: "/explicit" }), {
        input: {},
        toolName: "sample_read",
        workspace: "/explicit",
    });
});
