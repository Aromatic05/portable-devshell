import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
    controlErrorCodes,
    type ControlPortContext,
    type ControlPortDefinition,
    type JsonValue,
} from "@portable-devshell/shared";
import {
    attachStreamNode,
    createObjectCore,
    createObjectRouteModule,
    registerControlObjects,
    registerEventStreams,
} from "../../../src/object/Public.js";
import { OWNER, deferred } from "./ObjectTestHarness.js";
import type { ConfigDomainSchemaProvider } from "../../../src/config/Api.js";
import {
    createConfigControlObject,
    resolveControlConfigSchema,
} from "../../../src/config/Public.js";
import { createOperationalOverviewControlObject } from "../../../src/overview/Public.js";

function createTestSchemaRegistry(): ConfigDomainSchemaProvider {
    const entries = [
        {
            exports: { enabled: "read" },
            id: "ext.demo",
            owner: { extensionId: "demo", generation: "gen-1", kind: "extension" },
            schema: {
                additionalProperties: false,
                properties: { enabled: { type: "boolean" } },
                type: "object",
            },
        },
    ] as const;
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

    const coreOnly = resolveControlConfigSchema({ domain: "core" }, registry) as Record<
        string,
        unknown
    >;
    assert.ok(coreOnly.core && !("domains" in coreOnly));

    const webOnly = resolveControlConfigSchema({ domain: "web" }, registry) as Record<
        string,
        unknown
    >;
    assert.equal(webOnly.domain, "web");
    assert.ok(
        "listenPort" in
            ((webOnly.schema as Record<string, unknown>).properties as Record<string, unknown>),
    );

    const extOnly = resolveControlConfigSchema({ domain: "ext.demo" }, registry) as Record<
        string,
        unknown
    >;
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

    const configSpec = createConfigControlObject(
        {
            getConfigView: () =>
                ({ control: { logLevel: "info" }, instances: [] }) as unknown as JsonValue,
            updateConfig: async (p) => ({ updated: p ?? null }) as JsonValue,
            validateConfigDraft: (p) => ({ valid: true, draft: p ?? null }) as JsonValue,
        },
        {
            get revision() {
                return core.registry.revision;
            },
            subscribe: () => undefined,
        },
        createTestSchemaRegistry(),
    );
    const overviewSpec = createOperationalOverviewControlObject({
        read: async () => ({ healthy: true }) as never,
    });
    const registered = registerControlObjects(core, [configSpec, overviewSpec]);
    t.after(registered.dispose);

    const objectPort = createObjectRouteModule({
        objectCore: core,
        subscriptions: registered.subscriptions,
    });
    const ownerCtx = makeContext("local-owner");
    const ctxCtx = makeContext("context");
    const listOp = findOp(objectPort, "list");
    const describeOp = findOp(objectPort, "describe");
    const invokeOp = findOp(objectPort, "invoke");

    const listed = (await listOp({ id: "1", name: "list", payload: {} }, ownerCtx)) as {
        objects: Array<{ path: string }>;
        revision: number;
    };
    const paths = listed.objects.map((o) => o.path);
    assert.deepEqual(Object.keys(listed.objects[0]!).sort(), [
        "definitionId",
        "kind",
        "path",
        "revision",
        "status",
        "uuid",
    ]);
    assert.ok(paths.includes("/config"));
    assert.ok(paths.includes("/control/overview"));

    const described = (await describeOp(
        { id: "2", name: "describe", payload: { path: "/config" } },
        ownerCtx,
    )) as {
        handle: { path: string };
        methods: Array<{ name: string; allowed: boolean }>;
    };
    assert.equal(described.handle.path, "/config");
    assert.ok(described.methods.some((m) => m.name === "schema" && m.allowed));

    const schemaResult = (await invokeOp(
        { id: "3", name: "invoke", payload: { method: "schema", path: "/config" } },
        ownerCtx,
    )) as Record<string, unknown>;
    assert.ok("core" in schemaResult && "domains" in schemaResult);

    const viewResult = (await invokeOp(
        { id: "4", name: "invoke", payload: { method: "get", path: "/config" } },
        ownerCtx,
    )) as { control: { logLevel: string } };
    assert.equal(viewResult.control.logLevel, "info");

    const overviewResult = (await invokeOp(
        { id: "5", name: "invoke", payload: { method: "get", path: "/control/overview" } },
        ownerCtx,
    )) as { healthy: boolean };
    assert.equal(overviewResult.healthy, true);

    await assert.rejects(
        async () =>
            await invokeOp(
                { id: "6", name: "invoke", payload: { method: "get", path: "/config" } },
                ctxCtx,
            ),
        (error: unknown) =>
            (error as { code?: string }).code === controlErrorCodes.ownerAccessDenied,
    );

    let subscribed = 0;
    const guardedPort = createObjectRouteModule({
        objectCore: core,
        resolveDowngradeSpace: () => ({
            space: {
                ctxId: "ctx-demo",
                entryInstanceId: "local",
                entryInstanceName: "local",
                kind: "context",
            },
        }),
        subscriptions: {
            "/config": async () => {
                subscribed += 1;
            },
        },
    });
    const subscribeOp = guardedPort.streams?.find((entry) => entry.name === "subscribe")?.handle;
    assert.ok(subscribeOp);
    const dummyStream = {} as never;
    await subscribeOp(
        dummyStream,
        { id: "7", name: "subscribe", payload: { path: "/config" } },
        ownerCtx,
    );
    assert.equal(subscribed, 1);
    await assert.rejects(
        async () =>
            await subscribeOp(
                dummyStream,
                { id: "8", name: "subscribe", payload: { as: "ctx-demo", path: "/config" } },
                ownerCtx,
            ),
        (error: unknown) => (error as { code?: string }).code === controlErrorCodes.invalidTarget,
    );
    assert.equal(subscribed, 1);
});

test("stream replay detects eviction, rejects replaced UUID, and closes on revocation", async (t) => {
    const core = createObjectCore();
    t.after(() => core.dispose());
    const path = "/debug/events";
    const quota = { maxAgeMs: 60_000, maxBytes: 1_000, maxEntries: 1 };
    const source = core.registry.stream(path, "events", "original", quota);
    core.registry.registerDefinition({
        id: "events",
        kind: "control",
        methods: [{ name: "read", visibility: "owner" }],
        scope: "control",
    });
    source.append("first", "info", null);
    source.append("second", "info", null);
    core.registry.sweep();

    const subscribe = createObjectRouteModule({ objectCore: core }).streams!.find(
        (op) => op.name === "subscribe",
    )!.handle;
    const frames: string[] = [];
    const stream = {
        async close() {
            frames.push("closed");
        },
        onCancel() {},
        onClose() {},
        async send({ name }: { name: string }) {
            frames.push(name);
        },
    } as never;

    const invalid = { limit: 0, path };
    await assert.rejects(
        async () =>
            await subscribe(
                stream,
                { id: "invalid", name: "subscribe", payload: invalid },
                makeContext("local-owner"),
            ),
        { code: controlErrorCodes.invalidTarget },
    );
    assert.deepEqual(frames, []);
    const open = () =>
        subscribe(
            stream,
            { id: "watch", name: "subscribe", payload: { fromSeq: 1, path, uuid: source.uuid } },
            makeContext("local-owner"),
        );
    const watching = open();
    await setImmediate();
    source.append("third", "info", null);
    await setImmediate();
    assert.deepEqual(frames, ["gap", "seed", "event"]);

    core.registry.unregisterDefinition("events");
    await watching;
    source.append("private", "info", null);
    assert.deepEqual(frames, ["gap", "seed", "event", "closed"]);

    core.registry.removeControlObject(path);
    core.registry.registerDefinition({
        id: "events",
        kind: "control",
        methods: [{ name: "read", visibility: "owner" }],
        scope: "control",
    });
    core.registry.stream(path, "events", "replacement", quota);
    await assert.rejects(async () => await open(), /matching UUID/);
});

test("artifact stream drains an append made while the first live send is blocked", async (t) => {
    const core = createObjectCore();
    t.after(() => core.dispose());
    const source = registerEventStreams(core)("/extensions/artifact/events");
    const gate = deferred();
    const frames: (number | string)[] = [];
    const ctrl = new AbortController();
    const done = attachStreamNode(
        {
            async close() {},
            onCancel() {},
            onClose() {},
            async send({ name, seq }: { name: string; seq?: number }) {
                frames.push(seq ?? name);
                if (seq === 1) await gate.promise;
            },
        } as never,
        source,
        { fromSeq: 1, perEventAfterSeed: true, signal: ctrl.signal },
    );
    await setImmediate();
    source.append("change", "info", 1);
    source.append("change", "info", 2);
    assert.deepEqual(frames, ["seed", 1]);
    gate.resolve();
    await setImmediate();
    ctrl.abort();
    await done;
    assert.deepEqual(frames, ["seed", 1, 2]);
});

test("stream pagination requires the seed UUID and returns the preceding page in order", async (t) => {
    const core = createObjectCore();
    t.after(() => core.dispose());
    const path = "/debug/events";
    const stream = registerEventStreams(core)(path);
    assert.deepEqual(
        core.dispatcher.describeObject(OWNER, path)!.methods.map((m) => m.name),
        ["read"],
    );
    for (const type of ["first", "second", "third"]) stream.append(type, "info", null);
    const { uuid, events } = stream.read({ limit: 1 });
    const cursor = { beforeSeq: events[0]!.seq, limit: 2 };
    const read = (input: JsonValue) => core.dispatcher.invoke(OWNER, path, "read", input);
    await assert.rejects(read(cursor), /Stream identity changed/u);
    await assert.rejects(read({ limit: 0 }), { code: controlErrorCodes.invalidTarget });
    assert.deepEqual(await read({ ...cursor, uuid }), stream.read({ fromSeq: 1, limit: 2 }));
});

test("owner custom subscription takes precedence over StreamNode when uuid is omitted and invalid paths reject", async (t) => {
    const core = createObjectCore();
    t.after(() => core.dispose());
    const path = "/extensions/artifact/events";
    registerEventStreams(core)(path);
    const seen: JsonValue[] = [];
    const port = createObjectRouteModule({
        objectCore: core,
        subscriptions: {
            [path]: async (_stream, request) => {
                seen.push(request.payload ?? null);
            },
        },
    });
    const subscribe = port.streams?.find((entry) => entry.name === "subscribe");
    assert.ok(subscribe);
    await subscribe.handle(
        { async close() {}, onCancel() {}, onClose() {}, async send() {} } as never,
        { id: "sub-1", name: "subscribe", payload: { fromSeq: 0, path: `${path}/` } },
        {
            signal: new AbortController().signal,
            subject: { id: "uid:1000", kind: "local-owner" },
        } as ControlPortContext,
    );
    assert.deepEqual(seen, [{ fromSeq: 0 }]);
    for (const bad of ["/context/extra", "/contexts/a/b", "/instances/a/b/c", "/instances/ a "]) {
        assert.equal(core.dispatcher.explain(OWNER, bad, "get").code, "object.invalidPath");
    }
});

test("ObjectDispatcher uses hasOwnerRootAuthority for native audience, Registry cleans up removed secret nodes, and watchRoot holds stream lifecycle and closes stream", async (t) => {
    const core = createObjectCore();
    t.after(() => core.dispose());

    core.registry.registerDefinition({
        id: "native-only",
        kind: "control",
        methods: [{ audiences: ["native"], name: "inspect", visibility: "owner" }],
        scope: "control",
    });
    core.registry.upsertControlObject("/control/native-only", "native-only");

    const delegatedRootExt = {
        actor: {
            extensionId: "admin-ext",
            kind: "extension" as const,
            parentActor: OWNER.actor,
        },
        audience: "human" as const,
        effectiveSpace: { kind: "root" as const },
    };
    const explained = core.dispatcher.explain(delegatedRootExt, "/control/native-only", "inspect");
    assert.equal(explained.allowed, true);
    const described = core.dispatcher.describeObject(delegatedRootExt, "/control/native-only");
    assert.deepEqual(
        described?.methods.map((m) => m.name),
        ["inspect"],
    );

    // Registry cleans up #secretNodesByContext when removeControlObject removes a secret node.
    const inst = core.registry.upsertInstance({
        enabled: true,
        id: "00000000-0000-4000-8000-0000000000aa",
        name: "sec-box",
        provider: "local",
        remoteAcl: [],
        status: "active",
    });
    core.registry.upsertContext({ ctxId: "ctx-sec", entryInstanceId: inst.id });
    core.registry.state("/secrets/ctx-sec/KEY_A", "secret.entry", { k: "a" }, "secret-ephemeral", {
        ownerCtxId: "ctx-sec",
    });
    assert.equal(core.registry.removeControlObject("/secrets/ctx-sec/KEY_A"), true);
    // Re-registering same secret path under a different context must not be removed by old context removal.
    core.registry.upsertContext({ ctxId: "ctx-sec-2", entryInstanceId: inst.id });
    core.registry.state("/secrets/ctx-sec/KEY_A", "secret.entry", { k: "b" }, "secret-ephemeral", {
        ownerCtxId: "ctx-sec-2",
    });
    core.registry.removeContext("ctx-sec");
    assert.ok(core.registry.getControlObject("/secrets/ctx-sec/KEY_A") !== undefined);

    // watchRoot stays pending until aborted and closes the stream on close().
    const port = createObjectRouteModule({ objectCore: core });
    const subscribe = port.streams!.find((op) => op.name === "subscribe")!.handle;
    const abort = new AbortController();
    const frames: string[] = [];
    let closedCount = 0;
    let settled = false;
    const watching = Promise.resolve(
        subscribe(
            {
                async close() {
                    closedCount += 1;
                },
                onCancel: () => () => undefined,
                onClose: () => () => undefined,
                async send({ name }: { name: string }) {
                    frames.push(name);
                },
            } as never,
            { id: "root-watch", name: "subscribe", payload: { path: "/" } },
            {
                ...makeContext("local-owner"),
                signal: abort.signal,
            },
        ),
    ).then(() => {
        settled = true;
    });

    await setImmediate();
    assert.deepEqual(frames, ["seed"]);
    assert.equal(settled, false);
    assert.equal(closedCount, 0);

    abort.abort();
    await watching;
    assert.equal(settled, true);
    assert.equal(closedCount, 1);
});
