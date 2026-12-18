import assert from "node:assert/strict";
import test from "node:test";

import {
    EventSubscription,
    type EventStreamPort,
    type StreamMessage,
} from "../../src/client/Stream.ts";
import { AuthViewModel } from "../../src/control/auth/ViewModel.ts";
import { ConfigViewModel } from "../../src/control/config/ViewModel.ts";
import { ExtensionViewModel } from "../../src/control/extension/ViewModel.ts";
import { ArtifactViewModel } from "../../src/execution/artifact/ViewModel.ts";
import { ToolCallViewModel } from "../../src/execution/toolcall/ViewModel.ts";
import { ContextViewModel } from "../../src/workspace/context/ViewModel.ts";
import { GoalViewModel } from "../../src/workspace/task/ViewModel.ts";

const tick = async () => await new Promise<void>((resolve) => setImmediate(resolve));
const idleStream = () => ({ next: async () => await new Promise<never>(() => {}), close() {} });

test("EventSubscription ignores an obsolete open after stop/start and closes the old stream", async () => {
    const openers: Array<(stream: EventStreamPort<number>) => void> = [];
    const delivered: number[] = [];
    const makeStream = () => {
        let closed = 0;
        let pending: ((message: StreamMessage<number>) => void) | undefined;
        const queue: StreamMessage<number>[] = [];
        const stream: EventStreamPort<number> = {
            next: async () =>
                queue.shift() ??
                (await new Promise((resolve) => {
                    pending = resolve;
                })),
            close: () => {
                closed += 1;
                pending?.({ kind: "closed" });
                pending = undefined;
            },
        };
        const emit = (seq: number) => {
            const message: StreamMessage<number> = { kind: "event", event: seq };
            if (pending !== undefined) {
                const receive = pending;
                pending = undefined;
                receive(message);
            } else queue.push(message);
        };
        return { stream, emit, closed: () => closed };
    };
    const subscription = new EventSubscription<number>(1, {
        eventSeq: (event) => event,
        onEvent: (event) => delivered.push(event),
        onGap: () => 1,
        readGapError: () => undefined,
        open: async () => await new Promise((resolve) => openers.push(resolve)),
    });
    try {
        subscription.start();
        subscription.stop();
        subscription.start();
        const old = makeStream(),
            current = makeStream();
        assert.equal(openers.length, 2);
        openers[0]!(old.stream);
        openers[1]!(current.stream);
        await tick();
        old.emit(1);
        current.emit(1);
        await tick();
        assert.deepEqual(delivered, [1]);
        assert.equal(old.closed(), 1);
        subscription.stop();
        assert.ok(current.closed() >= 1);
    } finally {
        subscription.stop();
    }
});

test("Goal release fences an old request from a replacement with the same Instance name", async () => {
    let returnOld!: (snapshot: unknown) => void;
    let requests = 0;
    const vm = new GoalViewModel({
        transport: () =>
            ({
                async getGoals() {
                    return ++requests === 1
                        ? await new Promise((resolve) => {
                              returnOld = resolve;
                          })
                        : { lastSeq: 2, goals: [{ goalId: "new" }] };
                },
                subscribe: async () => idleStream(),
            }) as never,
    });
    try {
        const stale = vm.refresh("alpha");
        vm.release("alpha");
        await vm.load("alpha");
        assert.equal(vm.state.instances.alpha?.goals[0]?.goalId, "new");
        returnOld({ lastSeq: 1, goals: [{ goalId: "old" }] });
        await stale;
        assert.equal(vm.state.instances.alpha?.goals[0]?.goalId, "new");
    } finally {
        vm.close();
    }
});

test("ToolCall release fences old ledger results from a replacement Instance", async () => {
    let returnOld!: (calls: unknown[]) => void;
    let requests = 0;
    const transport = {
        async listCalls() {
            return ++requests === 1
                ? await new Promise<unknown[]>((resolve) => {
                      returnOld = resolve;
                  })
                : [{ callId: "new", startedAt: "2026-01-01T02:00:00Z", status: "completed" }];
        },
        subscribe: async () => idleStream(),
    };
    const vm = new ToolCallViewModel({
        cursor: async () => 2,
        transport: () => transport as never,
    });
    try {
        const stale = vm.refresh("alpha");
        vm.release("alpha");
        await vm.load("alpha");
        returnOld([{ callId: "old", startedAt: "2026-01-01T01:00:00Z", status: "completed" }]);
        await stale;
        assert.deepEqual(
            vm.state.instances.alpha?.calls.map((call) => call.callId),
            ["new"],
        );
    } finally {
        vm.close();
    }
});

test("Context refresh restores live subscription after initial snapshot failure", async () => {
    let reads = 0,
        subscriptions = 0;
    const vm = new ContextViewModel({
        async snapshot() {
            if (++reads === 1) throw new Error("temporary unavailable");
            return { revision: 7, contexts: [] };
        },
        subscribe: async () => {
            subscriptions += 1;
            return idleStream();
        },
    } as never);
    try {
        await vm.load();
        await vm.refresh();
        assert.equal(vm.state.revision, 7);
        assert.equal(subscriptions, 1);
    } finally {
        vm.close();
    }
});

test("Goal refresh restores subscription after initial read failure", async () => {
    let reads = 0,
        subscriptions = 0;
    const vm = new GoalViewModel({
        transport: () =>
            ({
                async getGoals() {
                    if (++reads === 1) throw new Error("temporary unavailable");
                    return { lastSeq: 1, goals: [] };
                },
                subscribe: async () => {
                    subscriptions += 1;
                    return idleStream();
                },
            }) as never,
    });
    try {
        await vm.load("alpha");
        await vm.refresh("alpha");
        assert.equal(subscriptions, 1);
    } finally {
        vm.close();
    }
});

test("ToolCall refresh restores subscription after initial cursor read failure", async () => {
    let cursors = 0,
        subscriptions = 0;
    const vm = new ToolCallViewModel({
        cursor: async () => {
            if (++cursors === 1) throw new Error("temporary unavailable");
            return 3;
        },
        transport: () =>
            ({
                listCalls: async () => [],
                subscribe: async () => {
                    subscriptions += 1;
                    return idleStream();
                },
            }) as never,
    });
    try {
        await vm.load("alpha");
        await vm.refresh("alpha");
        assert.equal(subscriptions, 1);
        assert.equal(cursors, 2);
    } finally {
        vm.close();
    }
});

test("Context event bursts merge snapshot reads instead of superseding every in-flight result", async () => {
    let revision = 0,
        reads = 0;
    let finishRead!: () => void;
    let receive!: (message: StreamMessage<{ revision: number }>) => void;
    const delayed = new Promise<void>((resolve) => {
        finishRead = resolve;
    });
    const vm = new ContextViewModel({
        async snapshot() {
            reads += 1;
            if (reads === 2) await delayed;
            return { revision, contexts: [] };
        },
        async subscribe() {
            return {
                next: async () =>
                    await new Promise<StreamMessage<{ revision: number }>>((resolve) => {
                        receive = resolve;
                    }),
                close() {
                    receive?.({ kind: "closed" });
                },
            };
        },
    } as never);
    try {
        await vm.load();
        await tick();
        revision = 1;
        receive({ kind: "event", event: { revision } });
        await tick();
        assert.equal(reads, 2);
        for (let index = 2; index <= 20; index++) {
            revision = index;
            receive({ kind: "event", event: { revision } });
            await tick();
        }
        assert.equal(reads, 2);
        finishRead();
        await tick();
        await tick();
        assert.equal(vm.state.revision, 20);
        assert.equal(reads, 3);
    } finally {
        finishRead();
        vm.close();
    }
});

test("Auth load after an older pending read starts a fresh generation", async (t) => {
    let releaseOld!: (status: unknown) => void,
        reads = 0;
    const vm = new AuthViewModel({
        status: async () =>
            ++reads === 1
                ? await new Promise((r) => {
                      releaseOld = r;
                  })
                : { running: true, authMode: "none" },
        listApprovals: async () => [],
    } as never);
    t.after(() => vm.close());
    const first = vm.refresh(),
        load = vm.load();
    releaseOld({ running: false });
    await Promise.all([first, load]);
    assert.equal(reads, 2);
    assert.equal(vm.state.status?.running, true);
});

test("Artifact load from an older closed generation does not create another stream", async (t) => {
    let finishOld!: (snapshot: unknown) => void,
        reads = 0,
        opens = 0,
        closes = 0;
    const vm = new ArtifactViewModel({
        snapshot: async () =>
            ++reads === 1
                ? await new Promise((r) => {
                      finishOld = r;
                  })
                : { lastSeq: 4, shares: [], transfers: [] },
        subscribe: async () => {
            opens += 1;
            return {
                ...idleStream(),
                close() {
                    closes += 1;
                },
            };
        },
    } as never);
    t.after(() => vm.close());
    const old = vm.load();
    vm.close();
    await vm.load();
    await tick();
    finishOld({ lastSeq: 1, shares: [], transfers: [] });
    await old;
    await tick();
    assert.equal(opens, 1);
    vm.close();
    assert.equal(closes, 1);
});

test("Extension accepts a new Control revision generation and resets its subscription", async (t) => {
    let revision = 20,
        id = "old";
    const cursors: number[] = [];
    const vm = new ExtensionViewModel(
        {
            snapshot: async () => ({
                revision,
                extensions: [{ id, enabled: true, state: "active" }],
                tuiPages: [],
                tuiSupported: true,
                webApplications: [],
                webPages: [],
                webSupported: true,
            }),
            subscribe: async (fromRevision: number) => {
                cursors.push(fromRevision);
                return idleStream();
            },
        } as never,
        {} as never,
        {} as never,
    );
    t.after(() => vm.close());
    await vm.refreshCatalogs();
    await tick();
    revision = 0;
    id = "new";
    await vm.refreshCatalogs();
    await tick();
    assert.equal(vm.state.revision, 0);
    assert.equal(vm.state.extensions[0]?.id, "new");
    assert.deepEqual(cursors, [21, 1]);
});

test("ToolCall load from a removed generation cannot attach an old cursor to its replacement", async () => {
    let resolveOld!: (cursor: number) => void;
    let cursors = 0;
    const subscribedFrom: number[] = [];
    const vm = new ToolCallViewModel({
        cursor: async () =>
            ++cursors === 1
                ? await new Promise<number>((resolve) => {
                      resolveOld = resolve;
                  })
                : 2,
        transport: () =>
            ({
                listCalls: async () => [],
                subscribe: async (fromSeq: number) => {
                    subscribedFrom.push(fromSeq);
                    return idleStream();
                },
            }) as never,
    });
    try {
        const pending = vm.load("alpha");
        vm.release("alpha");
        await vm.load("alpha");
        resolveOld(50);
        await pending;
        assert.deepEqual(subscribedFrom, [3]);
    } finally {
        vm.close();
    }
});

test("refreshing a deliberately stopped Goal or ToolCall does not revive its subscription", async () => {
    let goalSubscriptions = 0,
        toolSubscriptions = 0;
    const goals = new GoalViewModel({
        transport: () =>
            ({
                getGoals: async () => ({ lastSeq: 1, goals: [] }),
                subscribe: async () => {
                    goalSubscriptions += 1;
                    return idleStream();
                },
            }) as never,
    });
    const tools = new ToolCallViewModel({
        cursor: async () => 1,
        transport: () =>
            ({
                listCalls: async () => [],
                subscribe: async () => {
                    toolSubscriptions += 1;
                    return idleStream();
                },
            }) as never,
    });
    try {
        await goals.load("alpha");
        await tools.load("alpha");
        goals.stop("alpha");
        tools.stop("alpha");
        await goals.refresh("alpha");
        await tools.refresh("alpha");
        assert.equal(goalSubscriptions, 1);
        assert.equal(toolSubscriptions, 1);
    } finally {
        goals.close();
        tools.close();
    }
});

test("SnapshotProjection does not spin on revision reset after higher event/gap and wakes backed-off watch on refresh", async (t) => {
    let revision = 0,
        reads = 0,
        opens = 0,
        failOpen = false;
    let receive!: (message: StreamMessage<{ revision: number }>) => void;
    const vm = new ContextViewModel({
        async snapshot() {
            reads += 1;
            return { revision, contexts: [] };
        },
        async subscribe() {
            opens += 1;
            if (failOpen) throw new Error("offline");
            return {
                next: async () =>
                    await new Promise<StreamMessage<{ revision: number }>>((r) => {
                        receive = r;
                    }),
                close() {
                    receive?.({ kind: "closed" });
                },
            };
        },
    } as never);
    t.after(() => vm.close());
    await vm.load();
    await tick();
    revision = 5;
    receive({ kind: "gap", gap: { fromSeq: 1, lastSeq: 10, nextSeq: 8 } });
    await tick();
    await tick();
    assert.equal(reads, 2);
    assert.equal(vm.state.revision, 5);
    failOpen = true;
    receive({ kind: "closed" });
    await tick();
    failOpen = false;
    await vm.refresh();
    await tick();
    assert.equal(opens, 3);
    assert.equal(vm.state.connection, "live");
});

test("SnapshotProjection mutate ignores caller abort errors and preserves real failures across background reads", async (t) => {
    let finishMutate!: (error: Error) => void;
    const vm = new ConfigViewModel({
        snapshot: async () => ({ revision: 1, view: {} }),
        subscribe: async () => idleStream(),
        update: async (_req: unknown, signal?: AbortSignal) =>
            new Promise((_res, rej) => {
                finishMutate = rej;
                signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
            }),
    } as never);
    t.after(() => vm.close());
    await vm.refresh();
    const ac = new AbortController();
    const aborted = vm.update({} as never, ac.signal);
    ac.abort();
    await assert.rejects(aborted, /aborted/);
    assert.equal(vm.state.failure, undefined);
    assert.equal(vm.state.refreshing, false);
    const failing = vm.update({} as never);
    await vm.refresh();
    finishMutate(new Error("validation failed"));
    await assert.rejects(failing, /validation failed/);
    assert.equal((vm.state.failure as Error | undefined)?.message, "validation failed");
});
