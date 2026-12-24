import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { inspect } from "node:util";
import test, { type TestContext } from "node:test";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";
import { deletionFixture, gate } from "./Round5DeletionFixture.ts";

async function setupDeletion(
    t: TestContext,
    overrides: Parameters<typeof deletionFixture>[1] = {},
    opts: { captureWarn?: boolean; directory?: string; existing?: boolean } = {},
) {
    const warnings: string[] = [];
    if (opts.captureWarn) {
        t.mock.method(console, "warn", (...args: unknown[]) => {
            warnings.push(inspect(args, { depth: 12 }));
        });
    }
    let directory = opts.directory;
    let created: string | undefined;
    if (!directory) {
        directory = await createTestTempDirectory("round5-deletion");
        created = directory;
    }
    const f = await deletionFixture(directory, overrides, opts.existing);
    t.after(async () => {
        try {
            await f.close();
        } finally {
            if (created) await rm(created, { force: true, recursive: true });
        }
    });
    return { directory, f, warnings };
}

test("Round5 failed retirement commits deletion, retains identity and original cleanup log", async (t) => {
    const { f, warnings } = await setupDeletion(
        t,
        {
            retireRuntime: async () => {
                throw new Error("round5 injected retire exit 23");
            },
        },
        { captureWarn: true },
    );
    const result = (await f.editor.deleteInstance({ instanceName: f.draft.name })) as Record<
        string,
        unknown
    >;
    assert.deepEqual(
        [
            result.cleanupPending,
            f.registry.get(f.draft.name),
            (await f.store.readOrCreate(f.home)).instances,
        ],
        [true, undefined, []],
    );
    const [debt] = await f.editor.listCleanupDebts();
    assert.ok(debt?.generationId);
    assert.match(debt.reason!, /round5 injected retire exit 23/);
    assert.match(warnings.join("\n"), /delete committed but cleanup was incomplete/);
    assert.match(warnings.join("\n"), /round5 injected retire exit 23/);
    await assert.rejects(f.editor.assertInstanceCleanupSettled(f.draft.name, false), {
        code: "instance.conflict",
    });
});

test("Round5 repeated failed retry after coordinator restart preserves generation and timestamp", async (t) => {
    const fail = async () => {
        throw new Error("round5 retained runtime failure");
    };
    const { directory, f: first } = await setupDeletion(
        t,
        { retireRuntime: fail },
        { captureWarn: true },
    );
    await first.editor.deleteInstance({ instanceName: first.draft.name });
    const [before] = await first.editor.listCleanupDebts();
    await first.close();
    const { f: second } = await setupDeletion(
        t,
        { retireRuntime: fail },
        { directory, existing: true },
    );
    await second.editor.reconcileCleanupDebt(first.draft.name);
    await second.editor.reconcileCleanupDebt(first.draft.name);
    const [after] = await second.editor.listCleanupDebts();
    assert.deepEqual(
        [
            after!.generationId,
            after!.createdAt,
            after!.state,
            second.registry.get(first.draft.name),
        ],
        [before!.generationId, before!.createdAt, "pending", undefined],
    );
    assert.match(after!.reason!, /round5 retained runtime failure/);
});

test("Round5 user retry settles retained debt with already gone Worker and allows recreation", async (t) => {
    const { directory, f: first } = await setupDeletion(
        t,
        {
            retireRuntime: async () => {
                throw new Error("transient retire failure");
            },
        },
        { captureWarn: true },
    );
    await first.editor.deleteInstance({ instanceName: first.draft.name });
    await first.close();
    let retireCalls = 0;
    const { f: second } = await setupDeletion(
        t,
        {
            retireRuntime: async () => {
                retireCalls++;
            },
        },
        { directory, existing: true },
    );
    await second.editor.reconcileCleanupDebt(first.draft.name);
    assert.deepEqual([retireCalls, await second.editor.listCleanupDebts()], [1, []]);
    await second.creator.createInstance(first.draft);
    assert.ok(second.registry.get(first.draft.name));
    assert.equal((await second.store.readOrCreate(directory)).instances[0]!.name, first.draft.name);
});

test(
    "Round5 concurrent retries join one retirement and retain the name barrier",
    { timeout: 10000 },
    async (t) => {
        let fail = true,
            calls = 0;
        const entered = gate(),
            release = gate();
        const { f } = await setupDeletion(
            t,
            {
                retireRuntime: async () => {
                    calls++;
                    if (fail) throw new Error("initial debt");
                    entered.resolve();
                    await release.promise;
                },
            },
            { captureWarn: true },
        );
        t.after(() => release.resolve());
        await f.editor.deleteInstance({ instanceName: f.draft.name });
        fail = false;
        const retry = f.editor.reconcileCleanupDebt(f.draft.name);
        await entered.promise;
        const joined = f.editor.reconcileCleanupDebt(f.draft.name);
        await assert.rejects(f.editor.assertInstanceCleanupSettled(f.draft.name, false), {
            code: "instance.conflict",
        });
        assert.equal(calls, 2);
        release.resolve();
        await Promise.all([retry, joined]);
        assert.deepEqual([calls, await f.editor.listCleanupDebts()], [2, []]);
    },
);

test(
    "Round5 blocked old cleanup does not hold global config lock for unrelated creation",
    { timeout: 10000 },
    async (t) => {
        const entered = gate(),
            release = gate();
        const { f } = await setupDeletion(t, {
            retireProviderResources: async () => {
                entered.resolve();
                await release.promise;
            },
        });
        t.after(() => release.resolve());
        const deleting = f.editor.deleteInstance({ instanceName: f.draft.name });
        await entered.promise;
        try {
            await f.creator.createInstance({
                mcp: { enabled: false },
                name: "round5-unrelated",
                provider: "ssh",
                ssh: { command: "ssh round5.invalid" },
            });
            assert.ok(f.registry.get("round5-unrelated"));
            assert.equal(f.registry.get(f.draft.name), undefined);
            assert.equal((await f.editor.listCleanupDebts())[0]!.state, "pending");
        } finally {
            release.resolve();
            await deleting;
        }
        assert.deepEqual(await f.editor.listCleanupDebts(), []);
    },
);

test("Round5 provider cleanup still executes when runtime retirement fails", async (t) => {
    const order: string[] = [];
    const { f } = await setupDeletion(
        t,
        {
            retireProviderResources: async () => {
                order.push("provider");
            },
            retireRuntime: async () => {
                order.push("runtime");
                throw new Error("runtime fault");
            },
        },
        { captureWarn: true },
    );
    await f.editor.deleteInstance({ instanceName: f.draft.name });
    assert.deepEqual(order, ["runtime", "provider"]);
    await f.editor.reconcileCleanupDebt(f.draft.name);
    assert.deepEqual(order, ["runtime", "provider", "runtime", "provider"]);
    assert.equal((await f.editor.listCleanupDebts()).length, 1);
});

test("Round5 cleanup hook failure survives runtime success and retry replays only removed generation", async (t) => {
    let runtimeCalls = 0;
    const { f } = await setupDeletion(
        t,
        {
            retireRuntime: async () => {
                runtimeCalls++;
            },
        },
        { captureWarn: true },
    );
    const unregister = f.editor.registerInstanceDeleteRetirement(async () => {
        throw new Error("round5 context deletion fault");
    });
    const result = (await f.editor.deleteInstance({ instanceName: f.draft.name })) as Record<
        string,
        unknown
    >;
    assert.equal(result.cleanupPending, true);
    assert.match((await f.editor.listCleanupDebts())[0]!.reason!, /round5 context deletion fault/);
    unregister();
    await f.editor.reconcileCleanupDebt(f.draft.name);
    assert.deepEqual(
        [
            runtimeCalls,
            await f.editor.listCleanupDebts(),
            f.registry.get(f.draft.name),
            (await f.store.readOrCreate(f.home)).instances,
        ],
        [2, [], undefined, []],
    );
});

test(
    "Round5 canceled accepted stop releases its lease so deletion drains and retains failed Worker cleanup",
    { timeout: 10000 },
    async (t) => {
        const stopEntered = gate(),
            canceled = gate();
        let retirementCalls = 0;
        const { f } = await setupDeletion(
            t,
            {
                retireRuntime: async () => {
                    retirementCalls++;
                    throw new Error("Worker still running after canceled stop");
                },
                stop: async () => {
                    stopEntered.resolve();
                    await canceled.promise;
                    throw new Error("round5 stop request canceled");
                },
            },
            { captureWarn: true },
        );
        const descriptor = f.registry.get(f.draft.name)!;
        const lease = descriptor.lifecycle.acquireLease();
        t.after(() => {
            canceled.resolve();
            lease.release();
        });
        const stopRejected = assert.rejects(
            descriptor.supervision.lifecycle.stop().finally(() => lease.release()),
            /round5 stop request canceled/,
        );
        await stopEntered.promise;
        const detached = gate();
        const originalDetach = f.registry.detach.bind(f.registry);
        t.mock.method(
            f.registry,
            "detach",
            (name: string, expected?: typeof descriptor, onRemoved?: () => void) => {
                const res = originalDetach(name, expected, onRemoved);
                detached.resolve();
                return res;
            },
        );
        const deleting = f.editor.deleteInstance({ instanceName: f.draft.name });
        await detached.promise;
        assert.deepEqual(
            [descriptor.lifecycle.phase, retirementCalls, f.registry.get(f.draft.name)],
            ["retiring", 0, undefined],
        );
        canceled.resolve();
        await stopRejected;
        const result = (await deleting) as Record<string, unknown>;
        assert.deepEqual(
            [result.cleanupPending, retirementCalls, (await f.editor.listCleanupDebts())[0]!.state],
            [true, 1, "pending"],
        );
    },
);
