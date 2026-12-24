import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { Instance } from "@portable-devshell/core";
import {
    createToolCallRuntime,
    createToolCallIngressTransport,
    createToolCallTargetTransport,
    createPortClient,
    openToolSessionTransport,
    asInstanceName,
    ProcessSubscriptionManager,
    contextErrorCodes,
    createRemoteError,
    type JsonValue,
    type ToolCallContext,
    type OwnedToolSession,
    type ToolCallTarget,
    type ToolCallRuntime,
    type Endpoint,
} from "@portable-devshell/shared";
import { workerSessionTransport } from "../../../../support/WorkerSessionTransport.ts";

import { ExtensionWorkerCapabilityControl } from "../../../../../src/extension/api/cap/worker/index.ts";
import { InstanceRegistry } from "../../../../../src/instance/Registry.ts";
import { round4Target, barrier } from "../../../../../../core/test/unit/tool/Round4Harness.ts";
import { registerApprovalToolCallReview } from "../../../../../../core/src/approval/execution/ToolCallReview.ts";

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

interface WorkerCall {
    ctxId?: string;
    extensionId?: string;
    input: JsonValue;
    operationId?: string;
    recording?: "host" | "caller";
    source: ToolCallContext["source"];
    toolName: string;
    workspace?: string;
}

function workerInstance(
    name = "worker-a",
    options: { runtime?: ToolCallRuntime; target?: ToolCallTarget } = {},
) {
    const calls: WorkerCall[] = [],
        opened: string[] = [],
        released: string[] = [],
        releaseAttempts: string[] = [],
        supervisionClosed: string[] = [],
        owned = new Set<string>();
    let invoke: (signal?: AbortSignal) => Promise<void> = async () => undefined;
    let prepare: () => Promise<void> = async () => undefined;
    let release: () => Promise<void> = async () => undefined;
    const tools = [{ description: "Read", inputSchema: { type: "object" }, name: "file_read" }];
    const target: ToolCallTarget = options.target ?? {
        async dispatch(req) {
            const c = req.value.context;
            calls.push({
                ctxId: c.ctxId,
                extensionId: c.extensionId,
                input: req.value.payload,
                operationId: c.operationId,
                recording: req.recording,
                source: c.source,
                toolName: req.value.toolName,
                workspace: c.workspace,
            });
            await invoke(req.signal);
            req.signal?.throwIfAborted();
            req.onProgress?.({ step: "read" });
            return { input: req.value.payload };
        },
    };
    const runtime = options.runtime ?? createToolCallRuntime({ resolveTarget: () => target });
    const instance = new Instance({
        config: { enabled: true, name, provider: "local" },
        eventLog: { async flush() {}, port: {} },
        state: {
            approval: { api: {} },
            async close() {
                runtime.close();
            },
            async prepareRetirement() {},
            async retire() {
                runtime.close();
            },
            target: () => target,
            task: { api: { goal: {}, wait: {} } },
            terminal: { api: {}, sessions: { api: {} } },
            toolCalls: runtime,
            toolDefinitions: { list: () => tools },
            tools: {
                listTools: () => tools,
                async openSession(workspace: string, id: string) {
                    opened.push(id);
                    owned.add(id);
                    await prepare();
                    return { workspace: `/canonical${workspace}` };
                },
                async releaseSession(id: string) {
                    if (!owned.has(id)) return;
                    releaseAttempts.push(id);
                    await release();
                    released.push(id);
                    owned.delete(id);
                },
            },
        },
        subscriptions: new ProcessSubscriptionManager(),
        worker: {
            execution: { environment: {} },
            supervision: {
                async close() {
                    supervisionClosed.push(name);
                },
                handshake: {
                    homeDirectory: "/home/worker",
                    platform: { arch: "x86_64", os: "linux" },
                },
                ownership: { owned: false },
                snapshot: () => ({ lastSeq: 0 }),
                state: { subscribe() {} },
            },
        },
    } as never);
    return {
        calls,
        instance,
        opened,
        releaseAttempts,
        released,
        retire: () => instance.lifecycle.beginRetirement(),
        runtime,
        setInvoke: (fn: (signal?: AbortSignal) => Promise<void>) => {
            invoke = fn;
        },
        setPrepare: (fn: () => Promise<void>) => {
            prepare = fn;
        },
        setRelease: (fn: () => Promise<void>) => {
            release = fn;
        },
        supervisionClosed,
    };
}

async function setupCapability(
    t: TestContext,
    workers: ReturnType<typeof workerInstance>[],
    opts: Partial<ConstructorParameters<typeof ExtensionWorkerCapabilityControl>[0]> = {},
) {
    const insts = workers.map((w) => w.instance);
    const h = await workerSessionTransport(t, insts);
    const instances = new InstanceRegistry(insts);
    const capability = new ExtensionWorkerCapabilityControl({
        allowed: true,
        endpoint: h.endpoint,
        extensionId: "agent",
        instances,
        recording: "caller",
        ...opts,
    });
    return { capability, endpoint: h.endpoint, h, instances };
}

const openInput = (worker: ReturnType<typeof workerInstance>, sessionId: string) => ({
    context: {
        ctxId: "ctx-valid",
        extensionId: "agent",
        source: "extension" as const,
        workspace: "/repo",
    },
    generation: worker.instance.lifecycle.generation,
    recording: "host" as const,
    sessionId,
});
const boundContext = {
    ctxId: "ctx-valid",
    extensionId: "agent",
    source: "extension" as const,
    workspace: "/canonical/repo",
};

test("Extension Worker execute and delegate use the Instance ToolCall pipeline with distinct transcript owners", async (t) => {
    const worker = workerInstance();
    const { capability: delegate, endpoint, instances } = await setupCapability(t, [worker]);
    const execute = new ExtensionWorkerCapabilityControl({
        allowed: true,
        endpoint,
        extensionId: "secret",
        instances,
        recording: "host",
    });
    const first = await execute.openSession({ instance: "worker-a", workspace: "/repo" });
    const second = await delegate.openSession({ workspace: "/repo" });
    assert.deepEqual(
        [first.workspace, first.environment.platform.os],
        ["/canonical/repo", "linux"],
    );
    assert.deepEqual(first.listTools(), [
        { description: "Read", inputSchema: { type: "object" }, name: "file_read" },
    ]);

    const progress: JsonValue[] = [];
    assert.deepEqual(
        await first.callTool(
            "file_read",
            { path: "file" },
            { onProgress: (v) => progress.push(v), operationId: "op-1" },
        ),
        { input: { path: "file" } },
    );
    await second.callTool("file_read", { path: "other" });
    assert.deepEqual(progress, [{ step: "read" }]);
    assert.deepEqual(
        worker.calls.map(({ recording, source, workspace }) => ({ recording, source, workspace })),
        [
            { recording: "host", source: "extension", workspace: "/canonical/repo" },
            { recording: "caller", source: "extension", workspace: "/canonical/repo" },
        ],
    );
    assert.equal(worker.calls[0]?.operationId, "op-1");
    await Promise.all([execute.closeAll(), delegate.closeAll()]);
    await Promise.all([first.closed, second.closed]);
    assert.equal(worker.opened.length, 2);
    assert.deepEqual(new Set(worker.released), new Set(worker.opened));
    await assert.rejects(execute.openSession({ workspace: "/repo" }), /closed/u);
});

test("Worker close drains calls and retains failed release for explicit retirement retry", async (t) => {
    const worker = workerInstance();
    const { capability } = await setupCapability(t, [worker]);
    const finishCall = deferred(),
        started = deferred(),
        aborted = deferred();
    worker.setInvoke(async (signal) => {
        signal!.addEventListener("abort", aborted.resolve, { once: true });
        started.resolve();
        await finishCall.promise;
    });
    const failure = new Error("transient release failure");
    worker.setRelease(async () => {
        throw failure;
    });
    const session = await capability.openSession({ workspace: "/repo" });
    let closed = false;
    void session.closed.then(() => {
        closed = true;
    });
    const rejectedCall = assert.rejects(session.callTool("file_read", {}), /closed/u);
    await started.promise;
    const closing = session.close();
    assert.equal(session.close(), closing);
    const rejectedClose = assert.rejects(closing, { message: failure.message });
    await assert.rejects(session.callTool("file_read", {}), /closed/u);
    assert.deepEqual(worker.releaseAttempts, []);
    await aborted.promise;
    finishCall.resolve();
    await Promise.all([rejectedCall, rejectedClose]);
    assert.deepEqual([worker.released, closed], [[], false]);

    const releasing = deferred();
    worker.setRelease(async () => await releasing.promise);
    const retirement = capability.retireInstance("worker-a");
    const disposing = capability.closeAll();
    releasing.resolve();
    await Promise.all([retirement, disposing, session.closed]);
    assert.deepEqual(
        [worker.releaseAttempts, worker.released],
        [[worker.opened[0], worker.opened[0]], worker.opened],
    );
    await session.close();
    await capability.closeAll();
    assert.equal(worker.releaseAttempts.length, 2);
});

test("Worker closeAll retries failed cleanup without releasing successful sessions twice", async (t) => {
    const alpha = workerInstance("alpha"),
        beta = workerInstance("beta");
    const { capability } = await setupCapability(t, [alpha, beta]);
    const first = await capability.openSession({ instance: "alpha", workspace: "/a" });
    const second = await capability.openSession({ instance: "beta", workspace: "/b" });
    let closed = false;
    void first.closed.then(() => {
        closed = true;
    });
    const failure = new Error("release unavailable");
    alpha.setRelease(async () => {
        throw failure;
    });
    await assert.rejects(capability.closeAll(), { message: failure.message });
    await second.closed;
    assert.equal(closed, false);
    await assert.rejects(capability.openSession({ instance: "beta", workspace: "/b" }), /closed/u);
    await assert.rejects(capability.closeAll(), { message: failure.message });
    assert.equal(alpha.releaseAttempts.length, 2);
    alpha.setRelease(async () => {});
    await capability.closeAll();
    await first.closed;
    assert.deepEqual([alpha.releaseAttempts.length, beta.releaseAttempts.length], [3, 1]);
});

test("Worker Instance retirement failure remains owned for generation disposal retry", async (t) => {
    const worker = workerInstance();
    const { capability } = await setupCapability(t, [worker]);
    const failure = new Error("retirement release failure");
    worker.setRelease(async () => {
        throw failure;
    });
    const reported = deferred();
    const warnings = t.mock.method(console, "warn", () => reported.resolve());
    const session = await capability.openSession({ workspace: "/repo" });
    let closed = false;
    void session.closed.then(() => {
        closed = true;
    });
    worker.retire();
    await reported.promise;
    assert.deepEqual(
        [
            warnings.mock.callCount(),
            (warnings.mock.calls[0]!.arguments[1] as Error).message,
            closed,
        ],
        [1, failure.message, false],
    );
    await assert.rejects(session.callTool("file_read", {}), /closed/u);
    worker.setRelease(async () => {});
    await Promise.all([capability.closeAll(), capability.retireInstance("worker-a")]);
    await session.closed;
    assert.deepEqual([worker.releaseAttempts.length, worker.released], [2, worker.opened]);
    await session.close();
    assert.equal(worker.releaseAttempts.length, 2);
});

test("Worker retains a rejected open when its cleanup fails validation", async (t) => {
    const worker = workerInstance();
    const { capability } = await setupCapability(t, [worker]);
    const failure = new Error("pending session release failure");
    worker.setRelease(async () => {
        throw failure;
    });
    await assert.rejects(capability.openSession({ ctxId: "unvalidated", workspace: "/repo" }), {
        message: failure.message,
    });
    assert.equal(worker.releaseAttempts.length, 1);
    await assert.rejects(capability.closeAll(), { message: failure.message });
    assert.equal(worker.releaseAttempts.length, 2);
    worker.setRelease(async () => {});
    await capability.closeAll();
    assert.deepEqual([worker.releaseAttempts.length, worker.released], [3, worker.opened]);
});

test("Worker retains a late open after failed retirement and coalesces concurrent retirement", async (t) => {
    const worker = workerInstance();
    const { capability } = await setupCapability(t, [worker]);
    const started = deferred(),
        opening = deferred();
    worker.setPrepare(async () => {
        started.resolve();
        await opening.promise;
    });
    const failure = new Error("late session release failure");
    worker.setRelease(async () => {
        throw failure;
    });
    const rejectedOpen = assert.rejects(capability.openSession({ workspace: "/repo" }), {
        message: failure.message,
    });
    await started.promise;
    const retiring = capability.retireInstance("worker-a");
    assert.equal(capability.retireInstance("worker-a"), retiring);
    const rejectedRetirement = assert.rejects(retiring, { message: failure.message });
    opening.resolve();
    await Promise.all([rejectedOpen, rejectedRetirement]);
    assert.deepEqual(worker.released, []);
    worker.setRelease(async () => {});
    await capability.retireInstance("worker-a");
    assert.deepEqual(worker.released, worker.opened);
    const attempts = worker.releaseAttempts.length;
    await capability.closeAll();
    assert.equal(worker.releaseAttempts.length, attempts);
});

test("Extension Worker binds ToolCalls to a validated Context without inventing one for independent calls", async (t) => {
    const worker = workerInstance();
    const verified: string[] = [];
    const { capability } = await setupCapability(t, [worker], {
        validateContext: async (ctxId, instance, workspace) => {
            verified.push(`${ctxId}:${instance}:${workspace}`);
            if (ctxId !== "ctx-valid") throw new Error("Context is not bound to this Workspace.");
        },
    });
    const bound = await capability.openSession({
        ctxId: "ctx-valid",
        instance: "worker-a",
        workspace: "/repo",
    });
    const independent = await capability.openSession({ workspace: "/repo" });
    await bound.callTool("file_read", { path: "associated" });
    await independent.callTool("file_read", { path: "independent" });
    assert.deepEqual(verified, ["ctx-valid:worker-a:/canonical/repo"]);
    assert.deepEqual(
        worker.calls.map((c) => c.ctxId),
        ["ctx-valid", undefined],
    );
    assert.deepEqual(
        worker.calls.map((c) => c.extensionId),
        ["agent", "agent"],
    );
    await assert.rejects(
        capability.openSession({ ctxId: "ctx-other", instance: "worker-a", workspace: "/repo" }),
        /not bound/u,
    );
    assert.deepEqual([worker.released.length, worker.opened.length], [1, 3]);
    await capability.closeAll();
    assert.deepEqual(new Set(worker.released), new Set(worker.opened));
});

test("Extension Worker does not accept a Context without host validation", async (t) => {
    const worker = workerInstance();
    const { capability } = await setupCapability(t, [worker]);
    await assert.rejects(
        capability.openSession({ ctxId: "ctx-unchecked", workspace: "/repo" }),
        /cannot be validated/u,
    );
    assert.deepEqual(worker.released, worker.opened);
    await capability.closeAll();
});

test("Extension Worker sessions abort ongoing calls when their Instance retires", async (t) => {
    const worker = workerInstance();
    const { capability } = await setupCapability(t, [worker]);
    const running = deferred();
    worker.setInvoke(async (signal) => {
        running.resolve();
        signal?.throwIfAborted();
        await new Promise<void>((_r, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
    });
    const session = await capability.openSession({ instance: "worker-a", workspace: "/repo" });
    const pending = session.callTool("file_read", { path: "file" });
    await running.promise;
    worker.retire();
    await assert.rejects(pending, /closed/iu);
    await session.closed;
    assert.equal(worker.released.length, 1);
    await assert.rejects(session.callTool("file_read", {}), /closed/iu);
    await capability.closeAll();
});

test("Extension Worker generation retirement closes sessions without closing unrelated Instances", async (t) => {
    const alpha = workerInstance("alpha"),
        beta = workerInstance("beta");
    const { capability } = await setupCapability(t, [alpha, beta]);
    const first = await capability.openSession({ instance: "alpha", workspace: "/a" });
    const second = await capability.openSession({ instance: "beta", workspace: "/b" });
    await capability.retireInstance("alpha");
    await first.closed;
    assert.deepEqual([alpha.released.length, beta.released.length], [1, 0]);
    assert.deepEqual(await second.callTool("file_read", { path: "b" }), { input: { path: "b" } });
    await capability.closeAll();
    await second.closed;
    assert.equal(beta.released.length, 1);
});

test("Extension Worker retirement drains sessions still opening without exposing late sessions", async (t) => {
    const worker = workerInstance();
    const { capability } = await setupCapability(t, [worker]);
    const started = deferred(),
        finish = deferred();
    worker.setPrepare(async () => {
        started.resolve();
        await finish.promise;
    });
    const pending = capability.openSession({ workspace: "/repo" });
    await started.promise;
    const retiring = capability.retireInstance("worker-a");
    await assert.rejects(
        capability.openSession({ instance: "worker-a", workspace: "/repo" }),
        /unavailable/u,
    );
    finish.resolve();
    await assert.rejects(pending, /retired/u);
    await retiring;
    assert.deepEqual(worker.released, worker.opened);
    await capability.closeAll();
});

test(
    "retained owner stream releases only its original generation after withdrawal and same-name replacement",
    { timeout: 5_000 },
    async (t) => {
        const old = workerInstance(),
            fresh = workerInstance();
        const instances = new InstanceRegistry([old.instance]);
        const h = await workerSessionTransport(t, [old.instance]);
        const session = await openToolSessionTransport(
            h.endpoint,
            "worker-a",
            openInput(old, "same-id"),
        );
        await session.activate();
        const started = deferred(),
            aborted = deferred(),
            finish = deferred();
        old.setInvoke(async (signal) => {
            signal!.addEventListener("abort", aborted.resolve, { once: true });
            started.resolve();
            await finish.promise;
        });
        const oldCalls = createToolCallIngressTransport(h.endpoint, session.binding);
        const rejected = assert.rejects(
            oldCalls.call("worker-a", "file_read", {}, boundContext),
            /closed/u,
        );
        await started.promise;
        old.setRelease(async () => {
            throw new Error("old release unavailable");
        });
        const detached = instances.detach("worker-a", old.instance)!;
        const failedRetire = assert.rejects(detached.retirement, /release remains incomplete/u);
        h.replace([]);
        instances.add(fresh.instance);
        h.replace([fresh.instance]);
        const next = await openToolSessionTransport(
            h.endpoint,
            "worker-a",
            openInput(fresh, "same-id"),
        );
        await next.activate();
        assert.notEqual(next.binding.generation, session.binding.generation);
        assert.notEqual(next.binding.token, session.binding.token);
        await aborted.promise;
        finish.resolve();
        await Promise.all([rejected, failedRetire]);
        await assert.rejects(
            oldCalls.call("worker-a", "file_read", {}, boundContext),
            /owner or generation/u,
        );
        await assert.rejects(session.close(), /old release unavailable/u);
        assert.deepEqual([old.released, fresh.released], [[], []]);
        old.setRelease(async () => {});
        await session.close();
        await old.instance.retire();
        assert.deepEqual([old.released, fresh.released], [["same-id"], []]);
        assert.deepEqual(
            await createToolCallIngressTransport(h.endpoint, next.binding).call(
                "worker-a",
                "file_read",
                {},
                boundContext,
            ),
            { input: {} },
        );
        assert.deepEqual([fresh.calls.length, old.calls.length], [1, 1]);
        await next.close();
        assert.deepEqual(fresh.released, ["same-id"]);
    },
);

test(
    "pending open keeps old admission until prepared, then rolls back after real Instance retirement",
    { timeout: 5_000 },
    async (t) => {
        const old = workerInstance(),
            fresh = workerInstance();
        const { capability, h, instances } = await setupCapability(t, [old], { recording: "host" });
        const started = deferred(),
            prepared = deferred();
        old.setPrepare(async () => {
            started.resolve();
            await prepared.promise;
        });
        const rejected = assert.rejects(capability.openSession({ workspace: "/repo" }), /retired/u);
        await started.promise;
        const detached = instances.detach("worker-a", old.instance)!;
        h.replace([]);
        instances.add(fresh.instance);
        h.replace([fresh.instance]);
        let retired = false;
        void detached.retirement.then(() => {
            retired = true;
        });
        await new Promise<void>((r) => setImmediate(r));
        assert.equal(retired, false);
        prepared.resolve();
        await Promise.all([rejected, detached.retirement]);
        assert.deepEqual([old.released, fresh.opened], [old.opened, []]);
        await capability.closeAll();
    },
);

test(
    "Context validation pending during withdrawal cannot activate and retains failed rollback for retry",
    { timeout: 5_000 },
    async (t) => {
        const old = workerInstance();
        const validating = deferred(),
            validated = deferred();
        const { capability, h } = await setupCapability(t, [old], {
            recording: "host",
            validateContext: async () => {
                validating.resolve();
                await validated.promise;
                throw new Error("Context invalid");
            },
        });
        const rejected = assert.rejects(
            capability.openSession({ ctxId: "ctx-valid", workspace: "/repo" }),
            /rollback debt/u,
        );
        await validating.promise;
        old.setRelease(async () => {
            throw new Error("rollback debt");
        });
        const failed = assert.rejects(old.instance.retire(), /release remains incomplete/u);
        h.replace([]);
        validated.resolve();
        await Promise.all([rejected, failed]);
        assert.deepEqual([old.calls.length, old.released], [0, []]);
        old.setRelease(async () => {});
        await capability.closeAll();
        await old.instance.retire();
        assert.deepEqual(old.released, old.opened);
    },
);

test(
    "session activation and close require the owning generation, id and server token",
    { timeout: 5_000 },
    async (t) => {
        const worker = workerInstance();
        const h = await workerSessionTransport(t, [worker.instance]);
        const port = createPortClient(h.endpoint, asInstanceName("worker-a"), "tool");
        await assert.rejects(
            openToolSessionTransport(h.endpoint, "worker-a", {
                ...openInput(worker, "stale"),
                generation: "old-generation",
            }),
            /generation is retired/u,
        );
        assert.deepEqual(worker.opened, []);
        const stream = await port.open("ownedSession", openInput(worker, "owner-a"));
        const first = await stream.readMessage();
        assert.equal(first.type, "data");
        const opened = (first as { message: unknown }).message as OwnedToolSession;
        const other = await openToolSessionTransport(
            h.endpoint,
            "worker-a",
            openInput(worker, "owner-b"),
        );
        const calls = createToolCallIngressTransport(h.endpoint, opened.binding);
        await assert.rejects(
            calls.call("worker-a", "file_read", {}, boundContext),
            /owner or generation/u,
        );
        for (const name of ["activate", "close"]) {
            await stream.send({ binding: other.binding, name } as unknown as JsonValue);
            const reply = await stream.readMessage();
            assert.equal(reply.type, "data");
            assert.match(
                (reply as { message: { error: { message: string } } }).message.error.message,
                /invalid owner token/u,
            );
        }
        assert.deepEqual(worker.released, []);
        await stream.send({ binding: opened.binding, name: "activate" } as unknown as JsonValue);
        const activation = await stream.readMessage();
        assert.deepEqual(
            [activation.type, (activation as { message: unknown }).message],
            ["data", {}],
        );
        assert.deepEqual(await calls.call("worker-a", "file_read", {}, boundContext), {
            input: {},
        });
        await stream.send({ binding: opened.binding, name: "close" } as unknown as JsonValue);
        assert.equal((await stream.readMessage()).type, "close");
        assert.deepEqual(worker.released, ["owner-a"]);
        await assert.rejects(
            calls.call("worker-a", "file_read", {}, boundContext),
            /owner or generation/u,
        );
        await other.close();
        assert.deepEqual(worker.released, ["owner-a", "owner-b"]);
    },
);

test(
    "payload cannot impersonate an internal Host, another session or its validated Context",
    { timeout: 5_000 },
    async (t) => {
        const worker = workerInstance();
        const h = await workerSessionTransport(t, [worker.instance]);
        const opened = await openToolSessionTransport(
            h.endpoint,
            "worker-a",
            openInput(worker, "trusted"),
        );
        await opened.activate();
        const calls = createToolCallIngressTransport(h.endpoint, opened.binding);
        await assert.rejects(
            createToolCallIngressTransport(h.endpoint, { ...opened.binding, token: "forged" }).call(
                "worker-a",
                "file_read",
                {},
                boundContext,
            ),
            /owner or generation/u,
        );
        for (const context of [
            { ...boundContext, extensionId: "other" },
            { ...boundContext, ctxId: "other" },
            { ...boundContext, workspace: "/other" },
            { ...boundContext, source: "mcp" as const },
        ]) {
            await assert.rejects(
                calls.call("worker-a", "file_read", {}, context),
                /Context or transcript/u,
            );
        }
        await assert.rejects(
            calls.call(
                "worker-a",
                "file_read",
                {},
                boundContext,
                undefined,
                undefined,
                undefined,
                undefined,
                "caller",
            ),
            /Context or transcript/u,
        );
        const attacker = h.client({
            admission: { allowedPeers: ["cli"], subject: { id: "web:low", kind: "web" } },
            host: h.endpoint.host,
        });
        const payload = {
            ...openInput(worker, "forged-host"),
            binding: opened.binding,
            peer: "cli",
            sourceHost: h.endpoint.host,
            subject: { kind: "local-owner" },
        };
        await assert.rejects(
            openToolSessionTransport(attacker, "worker-a", payload),
            /internal connection/u,
        );
        await assert.rejects(
            createToolCallIngressTransport(attacker, opened.binding).call(
                "worker-a",
                "file_read",
                payload as unknown as JsonValue,
                boundContext,
            ),
            /internal connection/u,
        );
        assert.deepEqual([worker.opened, worker.calls.length], [["trusted"], 0]);
        attacker.close();
        await h.endpoint.reconnect();
        const stranger = h.client({ host: h.endpoint.host });
        await assert.rejects(
            createToolCallIngressTransport(stranger, opened.binding).call(
                "worker-a",
                "file_read",
                {},
                boundContext,
            ),
            /owner or generation/u,
        );
        stranger.close();
        await worker.instance.retire();
        assert.deepEqual(worker.released, ["trusted"]);
    },
);

test(
    "already aborted calls and abort while connecting settle without an orphan Stream",
    { timeout: 5_000 },
    async (t) => {
        const worker = workerInstance();
        const { capability, h } = await setupCapability(t, [worker], { recording: "host" });
        const session = await capability.openSession({ workspace: "/repo" });
        const ac1 = new AbortController();
        ac1.abort(new Error("already cancelled"));
        await assert.rejects(
            session.callTool("file_read", {}, { signal: ac1.signal }),
            /already cancelled/u,
        );
        assert.equal(worker.calls.length, 0);

        const entered = deferred(),
            connect = deferred();
        const original = h.endpoint.connect.bind(h.endpoint);
        const mocked = t.mock.method(
            h.endpoint,
            "connect",
            async (...args: Parameters<Endpoint["connect"]>) => {
                entered.resolve();
                await connect.promise;
                return await original(...args);
            },
        );
        const ac2 = new AbortController();
        const rejected = assert.rejects(
            session.callTool("file_read", {}, { signal: ac2.signal }),
            /connect cancelled/u,
        );
        await entered.promise;
        ac2.abort(new Error("connect cancelled"));
        connect.resolve();
        await rejected;
        mocked.mock.restore();
        assert.equal(worker.calls.length, 0);
        await capability.closeAll();
        assert.deepEqual(worker.released, worker.opened);
    },
);

test(
    "disconnect during open settles caller and Instance retains cleanup after the stream disappears",
    { timeout: 5_000 },
    async (t) => {
        const worker = workerInstance();
        const h = await workerSessionTransport(t, [worker.instance]);
        const started = deferred(),
            finish = deferred();
        worker.setPrepare(async () => {
            started.resolve();
            await finish.promise;
        });
        const rejected = assert.rejects(
            openToolSessionTransport(h.endpoint, "worker-a", openInput(worker, "disconnect")),
            /closed/u,
        );
        await started.promise;
        h.endpoint.disconnect();
        await rejected;
        finish.resolve();
        await worker.instance.retire();
        assert.deepEqual(worker.released, ["disconnect"]);
    },
);

for (const [recording, decision] of [
    ["host", "approve"],
    ["host", "deny"],
    ["caller", "approve"],
] as const) {
    test(
        `Worker Session Transport preserves ${recording} recording, Review/Rewrite and Approval ${decision}`,
        { timeout: 5_000 },
        async (t) => {
            const alpha = await round4Target({}, "alpha"),
                beta = await round4Target({}, "beta");
            t.after(async () => {
                await alpha.close();
                await beta.close();
            });
            const epRef: { current?: Endpoint } = {};
            const runtime = createToolCallRuntime({
                resolveTarget: (name) =>
                    name === "alpha"
                        ? alpha.tool.target()
                        : createToolCallTargetTransport(epRef.current!, name),
            });
            const a = workerInstance("alpha", { runtime, target: alpha.tool.target() });
            const b = workerInstance("beta", { target: beta.tool.target() });
            const { capability, endpoint } = await setupCapability(t, [a, b], {
                recording,
                validateContext: async (id, name, workspace) => {
                    assert.deepEqual(
                        [id, name, workspace],
                        ["ctx-valid", "alpha", "/canonical/repo"],
                    );
                },
            });
            epRef.current = endpoint;
            const pendingApproval = barrier<string>();
            registerApprovalToolCallReview(runtime.hooks, {
                async evaluate(input, signal) {
                    const ev = await alpha.approval.evaluate(input, signal);
                    assert.equal(ev.decision, "ask");
                    pendingApproval.resolve(
                        (ev as { request: { approvalId: string } }).request.approvalId,
                    );
                    return ev;
                },
            });
            let released = 0,
                executions = 0;
            const seen: unknown[] = [];
            runtime.hooks.registerContributor((context, owner) => {
                seen.push(context);
                assert.equal(owner.recording, recording);
                return {
                    release: () => {
                        released++;
                    },
                    reviews: [
                        {
                            hook: "100-session",
                            id: "review",
                            review: (input) => {
                                assert.deepEqual(
                                    [input.value.context.extensionId, input.value.context.ctxId],
                                    ["agent", "ctx-valid"],
                                );
                                return { decision: "continue" };
                            },
                        },
                    ],
                    rewrites: [
                        {
                            hook: "600-session",
                            id: "destination",
                            rewrite: (input) => ({
                                ...input.value,
                                context: {
                                    ...input.value.context,
                                    instance: asInstanceName("beta"),
                                    workspace: "/beta",
                                },
                            }),
                        },
                    ],
                };
            });
            runtime.hooks.registerExecute(
                "file_read",
                async (_id, input, value, signal, onProgress) => {
                    signal?.throwIfAborted();
                    executions++;
                    assert.deepEqual(
                        [value.context.instance, value.context.extensionId],
                        ["beta", "agent"],
                    );
                    onProgress?.({ step: "executed" });
                    return input;
                },
            );
            const session = await capability.openSession({
                ctxId: "ctx-valid",
                instance: "alpha",
                workspace: "/repo",
            });
            const progress: JsonValue[] = [];
            const settled = Promise.allSettled([
                session.callTool(
                    "file_read",
                    { path: "file" },
                    { onProgress: (v) => progress.push(v), operationId: "session-op" },
                ),
            ]);
            const approvalId = await pendingApproval.promise;
            assert.equal(executions, 0);
            await alpha.approval.decideApproval(approvalId, { decidedBy: "cli", decision });
            const [outcome] = await settled;
            const approved = decision === "approve";
            assert.deepEqual(
                [outcome!.status, executions, progress, released, seen],
                [
                    approved ? "fulfilled" : "rejected",
                    approved ? 1 : 0,
                    approved ? [{ step: "executed" }] : [],
                    1,
                    [{ ...boundContext, instance: "alpha", operationId: "session-op" }],
                ],
            );
            const records = await (approved ? beta : alpha).audit.api.toolCalls.readQuery();
            assert.deepEqual(
                records.map((r) => [r.instance, r.status, r.extensionId, r.source, r.ctxId]),
                recording === "host"
                    ? [
                          [
                              approved ? "beta" : "alpha",
                              approved ? "completed" : "denied",
                              "agent",
                              "extension",
                              "ctx-valid",
                          ],
                      ]
                    : [],
            );
            await capability.closeAll();
            assert.deepEqual([a.released, b.opened], [a.opened, []]);
        },
    );
}

test(
    "session close aborts pending real Approval and drains hooks before releasing its Workspace",
    { timeout: 5_000 },
    async (t) => {
        const target = await round4Target({}, "worker-a");
        t.after(() => target.close());
        const runtime = createToolCallRuntime({ resolveTarget: () => target.tool.target() });
        const worker = workerInstance("worker-a", { runtime });
        const { capability } = await setupCapability(t, [worker], { recording: "host" });
        const pendingApproval = barrier<string>();
        registerApprovalToolCallReview(runtime.hooks, {
            async evaluate(input, signal) {
                const res = await target.approval.evaluate(input, signal);
                assert.equal(res.decision, "ask");
                pendingApproval.resolve(
                    (res as { request: { approvalId: string } }).request.approvalId,
                );
                return res;
            },
        });
        let released = 0;
        runtime.hooks.registerContributor(() => ({
            release: () => {
                released++;
            },
        }));
        runtime.hooks.registerExecute("file_read", async () => {
            assert.fail("cancelled Approval must never execute");
        });
        worker.setRelease(async () => {
            assert.equal(released, 1);
        });
        const session = await capability.openSession({ workspace: "/repo" });
        const rejected = assert.rejects(
            session.callTool("file_read", {}),
            /Approval wait cancelled/u,
        );
        await pendingApproval.promise;
        await session.close();
        await rejected;
        assert.deepEqual([worker.released, released], [worker.opened, 1]);
        assert.deepEqual(
            (await target.audit.api.toolCalls.readQuery()).map((r) => [r.status, r.extensionId]),
            [["denied", "agent"]],
        );
        await capability.closeAll();
    },
);

test(
    "Instance close preserves Worker release facilities until session cleanup retry succeeds",
    { timeout: 5_000 },
    async (t) => {
        const worker = workerInstance();
        const h = await workerSessionTransport(t, [worker.instance]);
        const opened = await openToolSessionTransport(
            h.endpoint,
            "worker-a",
            openInput(worker, "close-debt"),
        );
        await opened.activate();
        worker.setRelease(async () => {
            throw new Error("Worker must stay available");
        });
        await assert.rejects(worker.instance.close(), /release remains incomplete/u);
        assert.deepEqual(
            [worker.instance.lifecycle.phase, worker.supervisionClosed, worker.released],
            ["retiring", [], []],
        );
        h.replace([]);
        worker.setRelease(async () => {});
        await worker.instance.close();
        await opened.close();
        assert.deepEqual(
            [worker.released, worker.supervisionClosed, worker.instance.lifecycle.closed],
            [["close-debt"], ["worker-a"], true],
        );
    },
);

test(
    "Capability retry of an old session never closes a same-name replacement session",
    { timeout: 5_000 },
    async (t) => {
        const old = workerInstance(),
            fresh = workerInstance();
        const { capability, h, instances } = await setupCapability(t, [old]);
        const first = await capability.openSession({ workspace: "/old" });
        old.setRelease(async () => {
            throw new Error("old generation debt");
        });
        const warned = deferred();
        t.mock.method(console, "warn", () => warned.resolve());
        const detached = instances.detach("worker-a", old.instance)!;
        const failed = assert.rejects(detached.retirement, /release remains incomplete/u);
        h.replace([]);
        await Promise.all([failed, warned.promise]);
        instances.add(fresh.instance);
        h.replace([fresh.instance]);
        const second = await capability.openSession({ workspace: "/new" });
        await assert.rejects(first.callTool("file_read", {}), /closed/u);
        old.setRelease(async () => {});
        await first.close();
        await old.instance.retire();
        assert.deepEqual([old.released, fresh.released], [old.opened, []]);
        assert.deepEqual(await second.callTool("file_read", { fresh: true }), {
            input: { fresh: true },
        });
        await second.close();
        await capability.closeAll();
        assert.deepEqual(fresh.released, fresh.opened);
    },
);

test(
    "failed open retains Instance cleanup debt after caller Stream terminates",
    { timeout: 5_000 },
    async (t) => {
        const worker = workerInstance();
        const h = await workerSessionTransport(t, [worker.instance]);
        t.mock.method(console, "warn", () => {});
        worker.setPrepare(async () => {
            throw new Error("prepare failed after acquiring Workspace");
        });
        worker.setRelease(async () => {
            throw new Error("prepare rollback debt");
        });
        await assert.rejects(
            openToolSessionTransport(h.endpoint, "worker-a", openInput(worker, "failed-open")),
            /prepare rollback debt/u,
        );
        assert.deepEqual(worker.released, []);
        await assert.rejects(worker.instance.retire(), /release remains incomplete/u);
        worker.setRelease(async () => {});
        await worker.instance.retire();
        assert.deepEqual(
            [worker.released, worker.instance.lifecycle.retired],
            [["failed-open"], true],
        );
    },
);

test(
    "retired generation rejects activation but still accepts the owning close command",
    { timeout: 5_000 },
    async (t) => {
        const worker = workerInstance();
        const h = await workerSessionTransport(t, [worker.instance]);
        const opened = await openToolSessionTransport(
            h.endpoint,
            "worker-a",
            openInput(worker, "pending-activation"),
        );
        worker.instance.lifecycle.beginRetirement();
        await assert.rejects(opened.activate(), /generation is retired/u);
        await assert.rejects(
            createToolCallIngressTransport(h.endpoint, opened.binding).call(
                "worker-a",
                "file_read",
                {},
                boundContext,
            ),
            /retired/u,
        );
        await opened.close();
        await worker.instance.retire();
        assert.deepEqual([worker.released, worker.calls.length], [["pending-activation"], 0]);
    },
);

test(
    "lost owner Channel preserves failed cleanup and settles the local handle after original retirement",
    { timeout: 5_000 },
    async (t) => {
        const worker = workerInstance();
        const { capability, h } = await setupCapability(t, [worker]);
        const session = await capability.openSession({ workspace: "/repo" });
        const failedCleanup = deferred();
        t.mock.method(console, "warn", () => failedCleanup.resolve());
        worker.setRelease(async () => {
            throw new Error("disconnected owner debt");
        });
        h.endpoint.disconnect();
        await failedCleanup.promise;
        await assert.rejects(session.close(), /closed/u);
        assert.deepEqual(worker.released, []);
        await assert.rejects(worker.instance.retire(), /release remains incomplete/u);
        worker.setRelease(async () => {});
        await worker.instance.retire();
        await capability.closeAll();
        await session.closed;
        assert.deepEqual(
            [worker.released, worker.instance.lifecycle.retired],
            [worker.opened, true],
        );
    },
);

test(
    "auto-managed Worker session renews expired Context and retries remote calls once",
    { timeout: 5_000 },
    async (t) => {
        const primary = workerInstance("primary"),
            remote = workerInstance("remote-b");
        let ensuredSeq = 0;
        const seenResolveCtxIds: string[] = [];
        const { capability } = await setupCapability(t, [primary, remote], {
            ensureAutoContext: async () => `ctx-auto-${++ensuredSeq}`,
            resolveAutoRemote: async (ctxId, _entry, target) => {
                seenResolveCtxIds.push(ctxId);
                if (ctxId === "ctx-auto-1") {
                    throw createRemoteError({
                        code: contextErrorCodes.expired,
                        message: "Context expired",
                        retryable: false,
                    });
                }
                return `/home/${target}`;
            },
        });
        const session = await capability.openSession({ instance: "primary", workspace: "/repo" });
        assert.deepEqual(
            await session.callTool("file_read", { instance: "remote-b", path: "/etc/hostname" }),
            { input: { path: "/etc/hostname" } },
        );
        assert.deepEqual(
            [
                ensuredSeq,
                seenResolveCtxIds,
                remote.calls.length,
                remote.calls[0]?.ctxId,
                remote.calls[0]?.workspace,
            ],
            [2, ["ctx-auto-1", "ctx-auto-2"], 1, "ctx-auto-2", "/home/remote-b"],
        );
        await capability.closeAll();
        await session.closed;
    },
);
