import assert from "node:assert/strict";
import test from "node:test";
import {
    controlErrorCodes,
    routeModule,
    type ControlPortContext,
    type ControlPortDefinition,
    type JsonValue,
} from "@portable-devshell/shared";
import type { ConfigDomainSchemaProvider } from "../../../src/object/Api.js";
import {
    bindControlPortHandlersToObjectCore,
    createObjectCore,
    createObjectRouteModule,
    registerBuiltInObjectCoreDefinitions,
    resolveControlConfigSchema,
} from "../../../src/object/Public.js";
import { ConfigChangeHub, createConfigRouteModule } from "../../../src/config/Public.js";

function createTestSchemaRegistry(): ConfigDomainSchemaProvider {
    const entries = [
        {
            exports: { enabled: "read" },
            id: "ext.demo",
            owner: { extensionId: "demo", kind: "extension" },
            schema: { additionalProperties: false, properties: { enabled: { type: "boolean" } }, type: "object" },
        },
    ];
    return {
        get: (id) => entries.find((e) => e.id === id),
        list: () => entries,
    };
}

test("resolveControlConfigSchema returns merged core + domains, core subset, section subset, and extension domain", () => {
    const registry = createTestSchemaRegistry();

    const merged = resolveControlConfigSchema(undefined, registry) as Record<string, unknown>;
    assert.ok(merged.core && typeof merged.core === "object");
    const domains = merged.domains as Record<string, Record<string, unknown>>;
    assert.ok("ext.demo" in domains);

    const coreOnly = resolveControlConfigSchema({ domain: "core" }, registry) as Record<string, unknown>;
    assert.ok(coreOnly.core && !("domains" in coreOnly));

    const webOnly = resolveControlConfigSchema({ domain: "web" }, registry) as Record<string, unknown>;
    assert.equal(webOnly.domain, "web");
    assert.ok("listenPort" in ((webOnly.schema as Record<string, unknown>).properties as Record<string, unknown>));

    const extOnly = resolveControlConfigSchema({ domain: "ext.demo" }, registry) as Record<string, unknown>;
    assert.equal(extOnly.domain, "ext.demo");
    assert.deepEqual(extOnly.exports, { enabled: "read" });

    assert.throws(
        () => resolveControlConfigSchema({ domain: "missing-domain" }, registry),
        (error: unknown) => (error as { code?: string }).code === controlErrorCodes.invalidTarget,
    );
});

function findOp(port: ControlPortDefinition, name: string) {
    const op = port.operations.find((entry) => entry.name === name);
    assert.ok(op, `Expected operation ${name} on port ${port.name}`);
    return op.handle;
}

function makeContext(kind: "local-owner" | "context"): ControlPortContext {
    return {
        afterReply: () => {},
        connectionId: `conn-${kind}`,
        host: "@control",
        peer: "cli",
        requestId: `req-${kind}`,
        signal: new AbortController().signal,
        sourceHost: "@control",
        subject: { id: kind, kind },
    };
}

test("object RPC port lists, describes, and invokes control-plane objects with owner authority", async (t) => {
    const core = createObjectCore();
    t.after(() => core.dispose());
    registerBuiltInObjectCoreDefinitions(core);

    const changes = new ConfigChangeHub();
    const configPort = createConfigRouteModule(
        {
            getConfigView: () => ({ control: { logLevel: "info" }, instances: [] }) as unknown as JsonValue,
            updateConfig: async (p) => ({ updated: p ?? null }) as JsonValue,
            updateMcpConfig: async (p) => ({ mcp: p ?? null }) as JsonValue,
            updateWebConfig: async (p) => ({ web: p ?? null }) as JsonValue,
            validateConfigDraft: (p) => ({ valid: true, draft: p ?? null }) as JsonValue,
        },
        changes,
    );
    const overviewPort = routeModule("overview", {
        get: () => ({ healthy: true }) as JsonValue,
    });
    const disposeHandlers = bindControlPortHandlersToObjectCore(core, {
        configSchemaRegistry: createTestSchemaRegistry(),
        ports: { config: configPort, overview: overviewPort },
    });
    t.after(disposeHandlers);

    const configSubscribe = configPort.streams?.find((entry) => entry.name === "subscribe")?.handle;
    const objectPort = createObjectRouteModule({
        configSchemaRegistry: createTestSchemaRegistry(),
        objectCore: core,
        subscriptions: {
            ...(configSubscribe === undefined ? {} : { "/control/config": configSubscribe }),
        },
    });
    const ownerCtx = makeContext("local-owner");
    const ctxCtx = makeContext("context");
    const listOp = findOp(objectPort, "list");
    const describeOp = findOp(objectPort, "describe");
    const invokeOp = findOp(objectPort, "invoke");

    const listed = (await listOp({ id: "1", name: "list", payload: { prefix: "/control" } }, ownerCtx)) as {
        objects: Array<{ handle: { path: string } }>;
        revision: number;
    };
    const paths = listed.objects.map((o) => o.handle.path);
    assert.ok(paths.includes("/control/config"));
    assert.ok(paths.includes("/control/overview"));
    assert.ok(paths.includes("/control/instances"));
    assert.ok(paths.includes("/control/server"));
    assert.ok(paths.includes("/control/auth"));
    assert.ok(paths.includes("/control/extensions"));
    assert.ok(paths.includes("/control/debug"));
    assert.ok(paths.includes("/control/secret"));

    const described = (await describeOp({ id: "2", name: "describe", payload: { path: "/control/config" } }, ownerCtx)) as {
        handle: { path: string };
        methods: Array<{ name: string; allowed: boolean }>;
    };
    assert.equal(described.handle.path, "/control/config");
    assert.ok(described.methods.some((m) => m.name === "schema" && m.allowed));

    const schemaResult = (await invokeOp(
        { id: "3", name: "invoke", payload: { method: "schema", path: "/control/config" } },
        ownerCtx,
    )) as Record<string, unknown>;
    assert.ok("core" in schemaResult && "domains" in schemaResult);

    const viewResult = (await invokeOp(
        { id: "4", name: "invoke", payload: { method: "get", path: "/control/config" } },
        ownerCtx,
    )) as { control: { logLevel: string } };
    assert.equal(viewResult.control.logLevel, "info");

    const overviewResult = (await invokeOp(
        { id: "5", name: "invoke", payload: { method: "get", path: "/control/overview" } },
        ownerCtx,
    )) as { healthy: boolean };
    assert.equal(overviewResult.healthy, true);

    await assert.rejects(
        async () => await invokeOp({ id: "6", name: "invoke", payload: { method: "get", path: "/control/config" } }, ctxCtx),
        (error: unknown) => (error as { code?: string }).code === controlErrorCodes.ownerAccessDenied,
    );

    let subscribed = 0;
    const guardedPort = createObjectRouteModule({
        objectCore: core,
        resolveDowngradeSpace: () => ({ space: { ctxId: "ctx-demo", entryInstanceId: "local", entryInstanceName: "local", kind: "context" } }),
        subscriptions: {
            "/control/config": async () => { subscribed += 1; },
        },
    });
    const subscribeOp = guardedPort.streams?.find((entry) => entry.name === "subscribe")?.handle;
    assert.ok(subscribeOp);
    const dummyStream = {} as never;
    await subscribeOp(dummyStream, { id: "7", name: "subscribe", payload: { path: "/control/config" } }, ownerCtx);
    assert.equal(subscribed, 1);
    await assert.rejects(
        async () => await subscribeOp(
            dummyStream,
            { id: "8", name: "subscribe", payload: { as: "ctx-demo", path: "/control/config" } },
            ownerCtx,
        ),
        (error: unknown) => (error as { code?: string }).code === controlErrorCodes.invalidTarget,
    );
    assert.equal(subscribed, 1);
});
