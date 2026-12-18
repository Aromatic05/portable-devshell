import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createContextRuntime } from "../../../src/context/index.ts";
import { ContextService } from "../../../src/context/service/index.ts";
import { ContextCleanupService } from "../../../src/context/service/Cleanup.ts";
import { ObjectRegistry } from "../../../src/object/Public.ts";
import { WorkerOwnership } from "../../../../core/src/instance/runtime/supervision/Ownership.ts";

const liveContexts = (runtime: ReturnType<typeof createContextRuntime>) =>
    Object.values(
        runtime.api.registry.objectRegistry
            .getState<{ live: Record<string, { cleanupPending?: boolean }> }>("/contexts/state")!
            .get().live,
    );

test("startup retains cleanup debt and permits Control to start when an Instance is absent", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-context-cleanup-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const contextFile = join(root, "contexts.json");
    const seed1 = new ObjectRegistry(join(root, "control.sqlite3"));
    await seed1
        .state<Record<string, unknown>>(
            "/contexts/state",
            "contexts.state",
            { archived: {}, live: {} },
            "sqlite",
        )
        .update(() => ({
            archived: {},
            live: {
                "ctx-startup-deferred": {
                    ctxId: "ctx-startup-deferred",
                    principal: "test-principal",
                    createdAt: "2026-09-01T00:00:00.000Z",
                    lastAccessedAt: "2026-09-01T00:00:00.000Z",
                    expiresAt: "2026-09-02T00:00:00.000Z",
                    environments: [{ instance: "removed" }],
                    status: "expired",
                    cleanupPending: true,
                    pendingEnvironmentCleanup: [
                        { kind: "instance_reference", instance: "removed" },
                    ],
                },
            },
        }));
    seed1.dispose();
    let available = false;
    let releaseCalls = 0;
    const runtime = createContextRuntime({
        contextFile,
        environment: () => ({}) as never,
        leaseInstance: () => ({ release() {} }),
        process: () => ({}) as never,
        runtime: () =>
            ({
                async releaseReference() {
                    releaseCalls++;
                    if (!available) throw new Error("Instance removed is unavailable");
                },
            }) as never,
    });
    await runtime.initialize();
    const warning = console.warn;
    const reported: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
        reported.push(args);
    };
    try {
        await runtime.reconcile();
        assert.ok(reported.length > 0, "Deferred cleanup must remain visible in diagnostics");
        assert.equal((await runtime.api.registry.listEnvironmentCleanup()).length, 1);
        assert.equal(liveContexts(runtime)[0]?.cleanupPending, true);
        await assert.rejects(runtime.api.reconcileInstance("removed"), /cleanup was incomplete/u);
        available = true;
        await runtime.api.reconcileInstance("removed");
        await runtime.reconcile();
        assert.deepEqual(await runtime.api.registry.listEnvironmentCleanup(), []);
        assert.ok(releaseCalls >= 2);
    } finally {
        console.warn = warning;
        runtime.close();
    }
});

test("startup does not hide non-cleanup storage errors", async () => {
    const failure = new Error("Context storage unavailable");
    const service = new ContextService({
        registry: {} as never,
        cleanup: {
            async reconcile() {
                throw failure;
            },
        } as never,
        environment: {} as never,
        environmentTransport: () => ({}) as never,
        leaseInstance: () => ({ release() {} }),
        process: () => ({}) as never,
    });
    await assert.rejects(service.reconcile(), (error) => error === failure);
});

test("Context startup defers a failed cleanup ledger read but scoped reconciliation reports it", async () => {
    const error = new Error("ledger read failed");
    const cleanup = new ContextCleanupService({
        contextRegistry: {
            async listCleanupPending() {
                return [];
            },
            async listEnvironmentCleanup() {
                return [
                    {
                        ctxId: "ctx-broken-ledger",
                        cleanup: { kind: "instance_reference", instance: "remote" },
                    },
                ];
            },
            async list() {
                throw error;
            },
        } as never,
        environment: () => ({}) as never,
        runtime: () => ({}) as never,
    });
    const warning = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
        warnings.push(args);
    };
    try {
        await cleanup.reconcile();
        assert.equal(warnings.length, 1);
        await assert.rejects(cleanup.reconcile("ctx-broken-ledger"), (thrown) => thrown === error);
    } finally {
        console.warn = warning;
    }
});

test("Context cleanup retains Worker stop debt until the same reference is successfully released", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "context-worker-stop-retry-"));
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const ctxId = "ctx-worker-stop";
    const contextFile = join(root, "contexts.json");
    const seed2 = new ObjectRegistry(join(root, "control.sqlite3"));
    await seed2
        .state<Record<string, unknown>>(
            "/contexts/state",
            "contexts.state",
            { archived: {}, live: {} },
            "sqlite",
        )
        .update(() => ({
            archived: {},
            live: {
                [ctxId]: {
                    ctxId,
                    principal: "test-principal",
                    status: "expired",
                    createdAt: "2026-09-01T00:00:00.000Z",
                    lastAccessedAt: "2026-09-01T00:00:00.000Z",
                    expiresAt: "2026-09-02T00:00:00.000Z",
                    environments: [{ instance: "worker-a" }],
                    cleanupPending: true,
                    pendingEnvironmentCleanup: [
                        { kind: "instance_reference", instance: "worker-a" },
                    ],
                },
            },
        }));
    seed2.dispose();
    let ready = false;
    let stops = 0;
    let stop: () => Promise<void> = async () => {
        throw new Error("Worker stop failed");
    };
    const ownership = new WorkerOwnership({
        admission: { active: () => true, enabled: () => true },
        instanceName: "worker-a",
        lifecycle: {
            async start() {
                ready = true;
                return { ready };
            },
            async stop() {
                stops++;
                await stop();
            },
        } as never,
        managementMode: "controllerManaged",
        recovery: {} as never,
        snapshot: () => ({ daemonState: ready ? "running" : "stopped", ready }) as never,
    });
    await ownership.acquireReference(ctxId);
    const runtime = createContextRuntime({
        contextFile,
        environment: () => ({}) as never,
        process: () => ({}) as never,
        leaseInstance: () => ({ release() {} }),
        runtime: () =>
            ({
                releaseReference: (reference: string) => ownership.releaseReference(reference),
            }) as never,
    });
    t.after(() => runtime.close());
    await runtime.initialize();
    await assert.rejects(runtime.api.reconcileInstance("worker-a"), /cleanup was incomplete/u);
    assert.equal(stops, 1);
    assert.equal(ownership.owned, true);
    assert.equal((await runtime.api.registry.listEnvironmentCleanup()).length, 1);
    assert.equal(liveContexts(runtime)[0]?.cleanupPending, true);
    stop = async () => {
        ready = false;
    };
    await runtime.api.reconcileInstance("worker-a");
    assert.equal(stops, 2);
    assert.equal(ownership.owned, false);
    assert.equal(ready, false);
    assert.deepEqual(await runtime.api.registry.listEnvironmentCleanup(), []);
    await runtime.reconcile();
    assert.deepEqual(liveContexts(runtime), []);
    assert.equal(
        (await runtime.api.registry.lookup(ctxId, { principal: "test-principal" })).status,
        "expired",
    );
    assert.equal(stops, 2);
});
