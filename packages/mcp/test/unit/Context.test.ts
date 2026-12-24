import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { ContextRegistry as McpContextRegistry } from "../../../control/src/context/registry/index.ts";
import { ObjectRegistry } from "../../../control/src/object/Public.ts";
import { createTestTempDirectory } from "../../../../test/TestTempDirectory.ts";

const readPersistedState = (registry: McpContextRegistry) =>
    registry.objectRegistry
        .getState<{ live: Record<string, Record<string, unknown>> }>("/contexts/state")!
        .get();

const hasCode =
    (expected: string) =>
    (error: unknown): boolean => {
        assert.equal((error as { code?: string }).code, expected);
        return true;
    };

const LOCAL_BINDING = {
    environments: [{ instance: "demo-local", workspace: "/workspace" }],
    principal: "local",
};

async function openRegistry(
    t: TestContext,
    prefix: string,
    opts: Omit<ConstructorParameters<typeof McpContextRegistry>[0], "filePath"> = {},
) {
    const root = await createTestTempDirectory(prefix);
    t.after(() => rm(root, { force: true, recursive: true }));
    const filePath = join(root, "contexts.json");
    const open = (
        override: Omit<ConstructorParameters<typeof McpContextRegistry>[0], "filePath"> = {},
    ) => {
        const reg = new McpContextRegistry({ filePath, ...override });
        return reg;
    };
    const registry = open(opts);
    await registry.initialize();
    return { root, filePath, registry, open };
}

test("McpContextRegistry persists active contexts and renews their sliding expiry", async (t) => {
    let now = Date.parse("2026-07-15T00:00:00.000Z");
    const { registry, open } = await openRegistry(t, "context", {
        idFactory: () => "ctx-persisted",
        now: () => now,
        ttlMs: 60_000,
    });
    const created = await registry.create(LOCAL_BINDING);
    assert.equal(created.ctxId, "ctx-persisted");
    assert.equal(created.expiresAt, "2026-07-15T00:01:00.000Z");
    await registry.attachEnvironment(created.ctxId, {
        instance: "remote-server",
        temporaryDirectory: "/tmp/remote-context",
        workspace: "/remote-workspace",
    });

    now += 30_000;
    assert.equal(
        (await registry.validateAndTouch("ctx-persisted", { principal: "local" })).expiresAt,
        "2026-07-15T00:01:30.000Z",
    );

    const reloaded = open({ now: () => now, ttlMs: 60_000 });
    await reloaded.initialize();
    assert.equal(
        (await reloaded.validateAndTouch("ctx-persisted", { principal: "local" })).ctxId,
        "ctx-persisted",
    );
    const remote = await reloaded.validateForInstance("ctx-persisted", "remote-server");
    assert.equal(
        remote.environments.find((e) => e.instance === "remote-server")?.workspace,
        "/remote-workspace",
    );
    assert.match(JSON.stringify(readPersistedState(reloaded)), /ctx-persisted/u);
});

test("McpContextRegistry keeps remote handles private and makes masking durable and irreversible", async (t) => {
    const { registry, open } = await openRegistry(t, "context-remote-mask", {
        idFactory: () => "ctx-remote-mask",
    });
    await registry.create({
        environments: [{ instance: "alpha", workspace: "/alpha" }],
        principal: "subject",
    });

    const currentReference = await registry.referenceInstance("ctx-remote-mask", "alpha");
    assert.equal(currentReference?.current, false);
    assert.match(currentReference?.handle ?? "", /^ih-/u);
    const first = await registry.referenceInstance("ctx-remote-mask", "beta");
    assert.equal(first?.current, false);
    assert.match(first?.handle ?? "", /^ih-/u);
    assert.deepEqual(await registry.referenceInstance("ctx-remote-mask", "beta"), first);
    const unused = await registry.referenceInstance("ctx-remote-mask", "gamma");
    assert.match(unused?.handle ?? "", /^ih-/u);
    await registry.detachInstance("gamma");
    await assert.rejects(
        registry.resolveRemoteInstanceHandle("ctx-remote-mask", unused!.handle!),
        hasCode("mcp.contextInvalid"),
    );
    await registry.attachEnvironment("ctx-remote-mask", {
        instance: "beta",
        temporaryDirectory: "/tmp/beta",
        workspace: "/beta",
    });
    assert.equal(
        (await registry.validateForInstance("ctx-remote-mask", "beta")).ctxId,
        "ctx-remote-mask",
    );

    assert.deepEqual(await registry.maskRemoteInstance("ctx-remote-mask", first!.handle!), {
        environment: { instance: "beta", temporaryDirectory: "/tmp/beta", workspace: "/beta" },
        instance: "beta",
    });
    assert.equal(await registry.referenceInstance("ctx-remote-mask", "beta"), undefined);
    await assert.rejects(
        registry.resolveRemoteInstanceHandle("ctx-remote-mask", first!.handle!),
        hasCode("mcp.contextInstanceMasked"),
    );
    await assert.rejects(
        registry.validateForInstance("ctx-remote-mask", "beta"),
        hasCode("mcp.contextInstanceMasked"),
    );
    await assert.rejects(
        registry.attachEnvironment("ctx-remote-mask", { instance: "beta", workspace: "/beta" }),
        hasCode("mcp.contextInstanceMasked"),
    );
    const publicRecord = (await registry.list())[0]!;
    assert.equal("maskedInstances" in publicRecord, false);
    assert.equal("remoteInstanceHandles" in publicRecord, false);

    const persisted = Object.values(readPersistedState(registry).live);
    assert.deepEqual(persisted[0]?.maskedInstances, ["beta"]);
    assert.deepEqual(persisted[0]?.remoteInstanceHandles, [
        { handle: currentReference!.handle!, instance: "alpha" },
        { handle: first!.handle!, instance: "beta" },
    ]);

    const reloaded = open();
    await reloaded.initialize();
    assert.equal(await reloaded.referenceInstance("ctx-remote-mask", "beta"), undefined);
    assert.deepEqual(await reloaded.maskRemoteInstance("ctx-remote-mask", first!.handle!), {
        instance: "beta",
    });
    await assert.rejects(
        reloaded.validateForInstance("ctx-remote-mask", "beta"),
        hasCode("mcp.contextInstanceMasked"),
    );
});

test("McpContextRegistry batches sliding lease persistence until the durable lease reaches half TTL", async (t) => {
    let now = 0;
    const { registry } = await openRegistry(t, "context-touch-batch-", {
        idFactory: () => "ctx-touch-batch",
        now: () => now,
        ttlMs: 60_000,
    });
    await registry.create({
        environments: [{ instance: "alpha", workspace: "/workspace" }],
        principal: "subject",
    });
    now = 10_000;
    assert.equal(
        (await registry.validateAndTouch("ctx-touch-batch", { principal: "subject" })).expiresAt,
        "1970-01-01T00:01:10.000Z",
    );
    assert.equal(
        Object.values(readPersistedState(registry).live)[0]?.expiresAt,
        "1970-01-01T00:01:00.000Z",
    );
    now = 31_000;
    await registry.validateAndTouch("ctx-touch-batch", { principal: "subject" });
    assert.equal(
        Object.values(readPersistedState(registry).live)[0]?.expiresAt,
        "1970-01-01T00:01:31.000Z",
    );
});

test("McpContextRegistry persists detached instance environments across restart", async (t) => {
    const ids = ["ctx-single-env", "ctx-multi-env"];
    const { registry, open } = await openRegistry(t, "context-detach-instance", {
        idFactory: () => ids.shift() ?? "ctx-unexpected",
    });
    const single = await registry.create({
        environments: [{ instance: "alpha", workspace: "/alpha/single" }],
        principal: "subject",
    });
    const multi = await registry.create({
        environments: [{ instance: "alpha", workspace: "/alpha/multi" }],
        principal: "subject",
    });
    await registry.attachEnvironment(multi.ctxId, { instance: "beta", workspace: "/beta/multi" });

    assert.deepEqual(
        (await registry.detachInstance("alpha")).map((r) => r.ctxId).sort(),
        [multi.ctxId, single.ctxId].sort(),
    );
    const reloaded = open();
    await reloaded.initialize();
    const singleAfter = await reloaded.lookup(single.ctxId, { principal: "subject" });
    assert.equal(singleAfter.status, "active");
    assert.deepEqual(singleAfter.environments, []);
    const multiAfter = await reloaded.lookup(multi.ctxId, { principal: "subject" });
    assert.equal(multiAfter.status, "active");
    assert.deepEqual(multiAfter.environments, [{ instance: "beta", workspace: "/beta/multi" }]);
    await assert.rejects(
        reloaded.validateForInstance(multi.ctxId, "alpha"),
        hasCode("mcp.contextInvalid"),
    );
    assert.equal((await reloaded.validateForInstance(multi.ctxId, "beta")).ctxId, multi.ctxId);
    assert.deepEqual(await reloaded.detachInstance("missing"), []);
});

test("McpContextRegistry keeps external bindings private and does not retire the previous Context", async (t) => {
    const ids = ["ctx-session-old", "ctx-session-current"];
    const selector = { kind: "test/session", value: "chat-session-1" };
    const { registry, open } = await openRegistry(t, "context-external-selector", {
        idFactory: () => ids.shift()!,
    });
    const oldContext = await registry.create({
        environments: [{ instance: "demo-local", workspace: "/old" }],
        principal: "subject-1",
    });
    await registry.attachEnvironment(
        oldContext.ctxId,
        { instance: "demo-local", workspace: "/old" },
        { bindings: [selector], principal: "subject-1" },
    );
    assert.equal(
        (await registry.lookupExternal(selector, { principal: "subject-1" }))?.ctxId,
        oldContext.ctxId,
    );
    assert.equal("externalSelector" in (await registry.list())[0]!, false);

    const current = await registry.create({
        environments: [{ instance: "demo-local", workspace: "/current" }],
        principal: "subject-1",
    });
    await registry.attachEnvironment(
        current.ctxId,
        { instance: "demo-local", workspace: "/current" },
        { bindings: [selector], principal: "subject-1" },
    );
    assert.equal(
        (await registry.lookupExternal(selector, { principal: "subject-1" }))?.ctxId,
        current.ctxId,
    );
    const publicContexts = await registry.list();
    assert.equal(publicContexts.find(({ ctxId }) => ctxId === oldContext.ctxId)?.status, "active");
    assert.equal(
        publicContexts.some((r) => "externalBindings" in r),
        false,
    );
    assert.equal(await registry.lookupExternal(selector, { principal: "subject-2" }), undefined);

    const reloaded = open();
    await reloaded.initialize();
    assert.equal(
        (await reloaded.lookupExternal(selector, { principal: "subject-1" }))?.ctxId,
        current.ctxId,
    );
    const persistedJson = JSON.stringify(readPersistedState(reloaded));
    assert.match(persistedJson, /test\/session/u);
    assert.match(persistedJson, /chat-session-1/u);
    assert.equal(
        (await reloaded.list()).some((r) => "externalBindings" in r),
        false,
    );
});

test("McpContextRegistry rolls back in-memory mutations when persistence fails", async (t) => {
    const root = await createTestTempDirectory("context-persist-failure");
    t.after(() => rm(root, { force: true, recursive: true }));

    const createRegistry = new McpContextRegistry({
        filePath: join(root, "create-contexts.json"),
        idFactory: () => "ctx-create-failure",
    });
    await createRegistry.initialize();
    createRegistry.objectRegistry.dispose();
    await assert.rejects(createRegistry.create(LOCAL_BINDING));
    assert.deepEqual(await createRegistry.list(), []);

    const updateRegistry = new McpContextRegistry({
        filePath: join(root, "update-contexts.json"),
        idFactory: () => "ctx-update-failure",
    });
    await updateRegistry.initialize();
    await updateRegistry.create(LOCAL_BINDING);
    updateRegistry.objectRegistry.dispose();
    await assert.rejects(updateRegistry.disable("ctx-update-failure"));
    const listed = await updateRegistry.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.ctxId, "ctx-update-failure");
    assert.equal(listed[0]?.status, "active");

    const atomicIds = ["ctx-atomic-old", "ctx-atomic-target"];
    const atomicRegistry = new McpContextRegistry({
        filePath: join(root, "atomic-environment-contexts.json"),
        idFactory: () => atomicIds.shift()!,
    });
    await atomicRegistry.initialize();
    const old = await atomicRegistry.create({
        environments: [{ instance: "demo-local", workspace: "/old" }],
        principal: "local",
    });
    const external = { kind: "openai/session", value: "session-atomic-rollback" };
    await atomicRegistry.attachEnvironment(
        old.ctxId,
        { instance: "demo-local", workspace: "/old" },
        { bindings: [external], principal: "local" },
    );
    const target = await atomicRegistry.create({
        environments: [{ instance: "demo-local", workspace: "/target-old" }],
        principal: "local",
    });
    atomicRegistry.objectRegistry.dispose();

    await assert.rejects(
        atomicRegistry.attachEnvironment(
            target.ctxId,
            {
                instance: "demo-local",
                temporaryDirectory: "/tmp/target-new",
                workspace: "/target-new",
            },
            { bindings: [external], principal: "local" },
        ),
    );
    assert.equal(
        (await atomicRegistry.list())
            .find(({ ctxId }) => ctxId === target.ctxId)
            ?.environments.find(({ instance }) => instance === "demo-local")?.workspace,
        "/target-old",
    );
    assert.equal(
        (await atomicRegistry.lookupExternal(external, { principal: "local" }))?.ctxId,
        old.ctxId,
    );
});

test("McpContextRegistry rejects invalid ids but transparently renews expired Contexts", async () => {
    let now = 1_000;
    const registry = new McpContextRegistry({
        idFactory: () => "ctx-expiring",
        now: () => now,
        ttlMs: 100,
    });
    await registry.initialize();
    await registry.create(LOCAL_BINDING);
    await assert.rejects(
        registry.validateAndTouch("ctx-missing", LOCAL_BINDING),
        hasCode("mcp.contextInvalid"),
    );
    await assert.rejects(
        registry.validateAndTouch("ctx-expiring", { ...LOCAL_BINDING, principal: "other" }),
        hasCode("mcp.contextInvalid"),
    );
    now = 1_050;
    assert.equal(
        (await registry.validate("ctx-expiring", LOCAL_BINDING)).expiresAt,
        "1970-01-01T00:00:01.100Z",
    );
    now = 1_101;
    assert.equal((await registry.validate("ctx-expiring", LOCAL_BINDING)).status, "expired");
    assert.deepEqual(
        (await registry.listCleanupPending()).map(({ ctxId, status }) => [ctxId, status]),
        [["ctx-expiring", "expired"]],
    );
    await assert.rejects(
        registry.validateAndTouch("ctx-expiring", { principal: "other" }),
        hasCode("mcp.contextInvalid"),
    );
    const recovered = await registry.validateAndTouch("ctx-expiring", LOCAL_BINDING);
    assert.equal(recovered.status, "active");
    assert.equal(recovered.expiresAt, "1970-01-01T00:00:01.201Z");
    assert.equal(recovered.environments[0]?.workspace, "/workspace");
    assert.deepEqual(await registry.listCleanupPending(), []);
});

test("McpContextRegistry validates attached instances without binding ctxId authority to one instance", async () => {
    let now = Date.parse("2026-08-13T00:00:00.000Z");
    const registry = new McpContextRegistry({
        idFactory: () => "ctx-comment",
        now: () => now,
        ttlMs: 60_000,
    });
    await registry.initialize();
    const created = await registry.create({
        environments: [{ instance: "alpha", workspace: "/mcpapp/alpha" }],
        principal: "client-alpha",
    });
    now += 10_000;
    assert.equal(
        (await registry.validateForInstance(created.ctxId, "alpha")).expiresAt,
        created.expiresAt,
    );
    await assert.rejects(
        registry.validateForInstance(created.ctxId, "beta"),
        hasCode("mcp.contextInvalid"),
    );
    await registry.attachEnvironment(created.ctxId, { instance: "beta" });
    const attached = await registry.validateForInstance(created.ctxId, "beta");
    assert.equal(attached.ctxId, created.ctxId);
    assert.equal(attached.expiresAt, created.expiresAt);
    await registry.disable(created.ctxId);
    await assert.rejects(
        registry.validateForInstance(created.ctxId, "alpha"),
        hasCode("mcp.contextDisabled"),
    );
});

test("McpContextRegistry does not resolve a Context across principals", async () => {
    const registry = new McpContextRegistry({ idFactory: () => "ctx-private" });
    await registry.initialize();
    const created = await registry.create({
        environments: [{ instance: "alpha", workspace: "/alpha" }],
        principal: "owner",
    });
    await assert.rejects(
        registry.validate(created.ctxId, { principal: "intruder" }),
        hasCode("mcp.contextInvalid"),
    );
    assert.equal(
        (await registry.validate(created.ctxId, { principal: "owner" })).principal,
        "owner",
    );
});

test("McpContextRegistry lists contexts and supports manual disable and renew", async () => {
    const registry = new McpContextRegistry({
        idFactory: () => "ctx-managed",
        now: () => 1_000,
        ttlMs: 100,
    });
    await registry.initialize();
    await registry.create(LOCAL_BINDING);
    const listed = await registry.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.ctxId, "ctx-managed");
    assert.equal(listed[0]?.status, "active");

    const renewed = await registry.renew("ctx-managed");
    assert.equal(renewed.status, "active");
    assert.equal(renewed.expiresAt, "1970-01-01T00:00:01.100Z");

    assert.equal((await registry.disable("ctx-managed")).status, "disabled");
    await assert.rejects(
        registry.validateAndTouch("ctx-managed", LOCAL_BINDING),
        hasCode("mcp.contextDisabled"),
    );
    await assert.rejects(registry.renew("ctx-managed"), hasCode("mcp.contextDisabled"));
    assert.equal((await registry.list())[0]?.status, "disabled");
});

test("McpContextRegistry bounds terminal history without evicting active contexts and persists the compacted state", async (t) => {
    let now = Date.parse("2026-08-13T00:00:00.000Z");
    const ids = ["ctx-active", "ctx-old-1", "ctx-old-2", "ctx-old-3"];
    let index = 0;
    const { registry, open } = await openRegistry(t, "context-terminal-history", {
        idFactory: () => ids[index++]!,
        maxTerminalContexts: 2,
        now: () => now,
        ttlMs: 60_000,
    });
    await registry.create(LOCAL_BINDING);
    for (const ctxId of ids.slice(1)) {
        now += 1;
        await registry.create(LOCAL_BINDING);
        await registry.disable(ctxId);
        await registry.settleCleanup(ctxId);
    }
    assert.deepEqual(
        (await registry.list()).map(({ ctxId, status }) => [ctxId, status]),
        [
            ["ctx-active", "active"],
            ["ctx-old-2", "disabled"],
            ["ctx-old-3", "disabled"],
        ],
    );
    const reloaded = open({ maxTerminalContexts: 2, now: () => now, ttlMs: 60_000 });
    await reloaded.initialize();
    assert.deepEqual(
        (await reloaded.list()).map(({ ctxId }) => ctxId),
        ["ctx-active", "ctx-old-2", "ctx-old-3"],
    );
});

test("McpContextRegistry never compacts terminal Context cleanup debt", async () => {
    const registry = new McpContextRegistry({
        idFactory: () => "ctx-pending-terminal",
        maxTerminalContexts: 0,
    });
    await registry.initialize();
    await registry.create(LOCAL_BINDING);
    await registry.disable("ctx-pending-terminal");
    assert.deepEqual(
        (await registry.list()).map(({ ctxId, status }) => [ctxId, status]),
        [["ctx-pending-terminal", "disabled"]],
    );
    assert.equal((await registry.listCleanupPending()).length, 1);
    await registry.settleCleanup("ctx-pending-terminal");
    assert.deepEqual(await registry.list(), []);
});

test("McpContextRegistry retains expired identity after cleanup and terminal compaction", async () => {
    let now = 1_000;
    const ids = ["ctx-expired-old", "ctx-expired-new"];
    const registry = new McpContextRegistry({
        idFactory: () => ids.shift()!,
        maxTerminalContexts: 1,
        now: () => now,
        ttlMs: 10,
    });
    await registry.initialize();
    await registry.create(LOCAL_BINDING);
    now = 1_011;
    assert.equal((await registry.validate("ctx-expired-old", LOCAL_BINDING)).status, "expired");
    await registry.create(LOCAL_BINDING);
    now = 1_022;
    assert.equal((await registry.validate("ctx-expired-new", LOCAL_BINDING)).status, "expired");

    assert.deepEqual(
        (await registry.list()).map(({ ctxId, status }) => [ctxId, status]),
        [
            ["ctx-expired-old", "expired"],
            ["ctx-expired-new", "expired"],
        ],
    );
    assert.deepEqual(
        (await registry.listCleanupPending()).map(({ ctxId }) => ctxId),
        ["ctx-expired-old", "ctx-expired-new"],
    );
    await registry.settleCleanup("ctx-expired-old");
    assert.deepEqual(
        (await registry.list()).map(({ ctxId }) => ctxId),
        ["ctx-expired-old", "ctx-expired-new"],
    );
    assert.deepEqual(
        (await registry.listCleanupPending()).map(({ ctxId, status }) => [ctxId, status]),
        [["ctx-expired-new", "expired"]],
    );
    await registry.settleCleanup("ctx-expired-new");
    assert.deepEqual(await registry.listCleanupPending(), []);
    assert.deepEqual(
        (await registry.list()).map(({ ctxId, status }) => [ctxId, status]),
        [
            ["ctx-expired-old", "expired"],
            ["ctx-expired-new", "expired"],
        ],
    );
    const renewed = await registry.renewForPrincipal("ctx-expired-old", { principal: "local" });
    assert.equal(renewed.status, "active");
    assert.equal(renewed.environments[0]?.workspace, "/workspace");
});

test("McpContextRegistry persists environment cleanup debt across workspace replacement and mask", async (t) => {
    const { registry, open } = await openRegistry(t, "context-environment-cleanup", {
        idFactory: () => "ctx-environment-cleanup",
    });
    await registry.create({
        environments: [{ instance: "alpha", workspace: "/alpha" }],
        principal: "local",
    });
    const reference = await registry.referenceInstance("ctx-environment-cleanup", "beta");
    if (reference?.handle === undefined) throw new Error("expected remote instance handle");
    await registry.attachEnvironment("ctx-environment-cleanup", {
        instance: "beta",
        temporaryDirectory: "/tmp/beta-old",
        workspace: "/beta-old",
    });
    await registry.attachEnvironment("ctx-environment-cleanup", {
        instance: "beta",
        temporaryDirectory: "/tmp/beta-new",
        workspace: "/beta-new",
    });
    assert.deepEqual(await registry.listEnvironmentCleanup(), [
        {
            cleanup: { instance: "beta", kind: "alerts", workspace: "/beta-old" },
            ctxId: "ctx-environment-cleanup",
        },
    ]);
    await registry.maskRemoteInstance("ctx-environment-cleanup", reference.handle);
    assert.deepEqual(await registry.listEnvironmentCleanup(), [
        {
            cleanup: { instance: "beta", kind: "alerts", workspace: "/beta-old" },
            ctxId: "ctx-environment-cleanup",
        },
        {
            cleanup: { instance: "beta", kind: "instance_reference" },
            ctxId: "ctx-environment-cleanup",
        },
        {
            cleanup: { instance: "beta", kind: "alerts", workspace: "/beta-new" },
            ctxId: "ctx-environment-cleanup",
        },
    ]);
    const reloaded = open();
    await reloaded.initialize();
    const pending = await reloaded.listEnvironmentCleanup();
    assert.equal(pending.length, 3);
    for (const { cleanup } of pending) {
        await reloaded.settleEnvironmentCleanup("ctx-environment-cleanup", cleanup);
    }
    assert.deepEqual(await reloaded.listEnvironmentCleanup(), []);
    assert.equal("pendingEnvironmentCleanup" in (await reloaded.list())[0]!, false);
});

test("McpContextRegistry detach preserves unresolved environment cleanup debt", async () => {
    const registry = new McpContextRegistry({ idFactory: () => "ctx-detach-cleanup-debt" });
    await registry.initialize();
    await registry.create({
        environments: [{ instance: "alpha", workspace: "/alpha" }],
        principal: "local",
    });
    await registry.referenceInstance("ctx-detach-cleanup-debt", "beta");
    await registry.attachEnvironment("ctx-detach-cleanup-debt", {
        instance: "beta",
        temporaryDirectory: "/tmp/beta",
        workspace: "/beta",
    });
    await registry.recordEnvironmentCleanup("ctx-detach-cleanup-debt", {
        instance: "beta",
        kind: "instance_reference",
    });
    await registry.recordEnvironmentCleanup("ctx-detach-cleanup-debt", {
        instance: "beta",
        kind: "alerts",
        workspace: "/beta-old",
    });
    await registry.detachInstance("beta");
    assert.deepEqual(await registry.listEnvironmentCleanup(), [
        {
            cleanup: { instance: "beta", kind: "instance_reference" },
            ctxId: "ctx-detach-cleanup-debt",
        },
        {
            cleanup: { instance: "beta", kind: "alerts", workspace: "/beta-old" },
            ctxId: "ctx-detach-cleanup-debt",
        },
        {
            cleanup: { instance: "beta", kind: "alerts", workspace: "/beta" },
            ctxId: "ctx-detach-cleanup-debt",
        },
    ]);
    assert.deepEqual(
        (await registry.lookup("ctx-detach-cleanup-debt", { principal: "local" })).environments.map(
            (e) => e.instance,
        ),
        ["alpha"],
    );
});

test("McpContextRegistry fails closed on malformed persisted environment cleanup debt", async (t) => {
    const root = await createTestTempDirectory("context-environment-cleanup-invalid");
    t.after(() => rm(root, { force: true, recursive: true }));
    const filePath = join(root, "contexts.json");
    const baseRecord = {
        createdAt: "2026-08-20T00:00:00.000Z",
        environments: [{ instance: "alpha", workspace: "/alpha" }],
        expiresAt: "2026-08-21T00:00:00.000Z",
        lastAccessedAt: "2026-08-20T00:00:00.000Z",
        status: "active",
    };
    for (const [id, extra] of [
        [
            "ctx-cleanup-invalid",
            {
                pendingEnvironmentCleanup: { instance: "beta", kind: "instance_reference" },
                principal: "local",
            },
        ],
        [
            "ctx-cleanup-invalid-record",
            {
                pendingEnvironmentCleanup: [{ instance: "beta", kind: "instance_reference" }],
                principal: 7,
            },
        ],
    ] as const) {
        const seed = new ObjectRegistry(join(root, "control.sqlite3"));
        await seed
            .state<Record<string, unknown>>(
                "/contexts/state",
                "contexts.state",
                { archived: {}, live: {} },
                "sqlite",
            )
            .update(() => ({
                archived: {},
                live: { [id]: { ...baseRecord, ctxId: id, ...extra } },
            }));
        seed.dispose();
        const reg = new McpContextRegistry({ filePath });
        await assert.rejects(reg.initialize());
        reg.close();
    }
});

const round3External = { kind: "openai/session", value: "same-untrusted-session-header" };

test("round3 Context identical external session IDs remain principal-isolated across concurrent binding and reload", async (t) => {
    const { registry, open } = await openRegistry(t, "round3-context-session");
    const [alpha, beta] = await Promise.all(
        ["alpha", "beta"].map((principal) =>
            registry.create({
                principal,
                environments: [{ instance: "demo", workspace: `/${principal}` }],
            }),
        ),
    );
    assert.ok(alpha && beta);
    await Promise.all(
        [alpha, beta].map((ctx) =>
            registry.attachEnvironment(ctx.ctxId, ctx.environments[0]!, {
                bindings: [round3External],
                principal: ctx.principal,
            }),
        ),
    );
    const reloaded = open();
    await reloaded.initialize();
    assert.equal(
        (await reloaded.lookupExternal(round3External, { principal: "alpha" }))?.ctxId,
        alpha.ctxId,
    );
    assert.equal(
        (await reloaded.lookupExternal(round3External, { principal: "beta" }))?.ctxId,
        beta.ctxId,
    );
    assert.equal(
        await reloaded.lookupExternal(round3External, { principal: "attacker" }),
        undefined,
    );
    await assert.rejects(
        reloaded.attachEnvironment(
            alpha.ctxId,
            { instance: "demo", workspace: "/stolen" },
            { bindings: [round3External], principal: "beta" },
        ),
        hasCode("mcp.contextInvalid"),
    );
    assert.equal(
        (await reloaded.lookup(alpha.ctxId, { principal: "alpha" })).environments[0]?.workspace,
        "/alpha",
    );
});

test("round3 Context denied touches cannot extend the owner's durable lease or expiry", async (t) => {
    let now = 1000;
    const { registry, open } = await openRegistry(t, "round3-context-touch", {
        now: () => now,
        ttlMs: 1000,
    });
    const owner = await registry.create({
        principal: "owner",
        environments: [{ instance: "demo" }],
    });
    const readState = () => JSON.stringify(readPersistedState(registry));
    const durable = readState();
    now = 1750;
    const denied = await Promise.allSettled(
        Array.from({ length: 6 }, () =>
            registry.validateAndTouch(owner.ctxId, { principal: "attacker" }),
        ),
    );
    assert.equal(denied.length, 6);
    for (const result of denied) {
        assert.equal(result.status, "rejected");
        assert.equal((result as PromiseRejectedResult).reason.code, "mcp.contextInvalid");
    }
    assert.equal(readState(), durable);
    assert.equal(
        (await registry.lookup(owner.ctxId, { principal: "owner" })).lastAccessedAt,
        owner.lastAccessedAt,
    );
    now = 2000;
    await assert.rejects(
        registry.validateAndTouch(owner.ctxId, { principal: "attacker" }),
        hasCode("mcp.contextInvalid"),
    );
    assert.equal(readState(), durable);
    assert.equal(
        (await registry.validateAndTouch(owner.ctxId, { principal: "owner" })).status,
        "active",
    );
    const reloaded = open({ now: () => now, ttlMs: 1000 });
    await reloaded.initialize();
    assert.equal((await reloaded.validate(owner.ctxId, { principal: "owner" })).status, "active");
});

test("round3 Context rebinding one principal's session leaves the other principal and the old explicit Context intact", async () => {
    const registry = new McpContextRegistry();
    const [old, peer, next] = await Promise.all([
        registry.create({
            principal: "owner",
            environments: [{ instance: "demo", workspace: "/old" }],
        }),
        registry.create({
            principal: "peer",
            environments: [{ instance: "demo", workspace: "/peer" }],
        }),
        registry.create({
            principal: "owner",
            environments: [{ instance: "demo", workspace: "/next" }],
        }),
    ]);
    for (const ctx of [old, peer, next]) {
        await registry.attachEnvironment(ctx.ctxId, ctx.environments[0]!, {
            principal: ctx.principal,
            bindings: [round3External],
        });
    }
    assert.equal(
        (await registry.lookupExternal(round3External, { principal: "owner" }))?.ctxId,
        next.ctxId,
    );
    assert.equal(
        (await registry.lookupExternal(round3External, { principal: "peer" }))?.ctxId,
        peer.ctxId,
    );
    assert.equal((await registry.validate(old.ctxId, { principal: "owner" })).status, "active");
    await assert.rejects(
        registry.validate(next.ctxId, { principal: "peer" }),
        hasCode("mcp.contextInvalid"),
    );
    assert.equal(JSON.stringify(await registry.list()).includes(round3External.value), false);
});
