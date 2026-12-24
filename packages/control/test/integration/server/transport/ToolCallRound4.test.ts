import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
    contextErrorCodes,
    createRemoteError,
    createToolTransport,
    runtimeErrorCodes,
    type JsonValue,
} from "@portable-devshell/shared";
import { registerApprovalToolCallReview } from "../../../../../core/src/approval/execution/ToolCallReview.ts";
import { installMcpAppAction } from "../../../../../core/src/instance/mcpapp/index.ts";
import { barrier } from "../../../../../core/test/unit/tool/Round4Harness.ts";
import { durableCalls } from "../../../../../core/test/unit/tool/Round6AuditFixture.ts";
import { round4Control } from "./Round4Harness.ts";

const r6Options = { timeout: 15_000 };

const assertDeliveryError =
    (code: string, failureStage?: string, checkRetryable = true) =>
    (error: unknown) => {
        const value = error as {
            code: string;
            details: Record<string, JsonValue>;
            retryable: boolean;
        };
        assert.equal(value.code, code);
        if (checkRetryable) assert.equal(value.retryable, false);
        assert.equal(value.details.executionCompleted, true);
        if (failureStage !== undefined) assert.equal(value.details.failureStage, failureStage);
        return true;
    };

test(
    "round4: 32 interleaved calls preserve Context, callback payload, progress and SQLite output",
    { timeout: 20_000 },
    async (t) => {
        const h = await round4Control();
        t.after(() => h.close());
        const entered = barrier();
        const release = barrier();
        const seen = new Map<string, string>();
        let count = 0;
        h.runtime.hooks.registerExecute(
            "local_effect",
            async (_id, input, value, _signal, progress) => {
                const token = (input as { token: string }).token;
                seen.set(token, value.context.ctxId!);
                progress?.({ token, phase: "entered" });
                if (++count === 32) entered.resolve();
                await release.promise;
                return { token, ctxId: value.context.ctxId!, workspace: value.context.workspace! };
            },
        );
        const endpoints = await Promise.all(
            Array.from({ length: 8 }, (_, i) => h.connect(`round4-context-${i}`)),
        );
        const progress: JsonValue[][] = Array.from({ length: 32 }, () => []);
        const calls = Array.from({ length: 32 }, (_, i) =>
            createToolTransport(endpoints[i % 8]!, "round4").callStreaming(
                "local_effect",
                { token: `token-${i}` },
                `/local/work-${i}`,
                { onProgress: (v) => progress[i]!.push(v) },
            ),
        );
        await entered.promise;
        const active = await h.history.read({ status: "running" });
        assert.equal(active.length, 32);
        assert.equal(new Set(active.map((r) => r.callId)).size, 32);
        for (const r of active) assert.equal(h.history.hasActiveForContext(r.ctxId!), true);
        release.resolve();
        const results = await Promise.all(calls);
        for (let i = 0; i < results.length; i += 1) {
            assert.deepEqual(results[i], {
                token: `token-${i}`,
                ctxId: `round4-context-${i % 8}`,
                workspace: `/local/work-${i}`,
            });
            assert.equal(seen.get(`token-${i}`), `round4-context-${i % 8}`);
            assert.deepEqual(progress[i], [{ token: `token-${i}`, phase: "entered" }]);
        }
        const records = await h.history.read();
        assert.equal(records.length, 32);
        for (const record of records) {
            assert.deepEqual([record.status, record.source], ["completed", "cli"]);
            assert.deepEqual(
                record.output,
                results[Number((record.input as { token: string }).token.slice(6))],
            );
            assert.equal(h.history.hasActiveForContext(record.ctxId!), false);
        }
    },
);

test("round4: outbound callback failure after a real side effect is terminal and never auto-retried", async (t) => {
    const h = await round4Control();
    t.after(() => h.close());
    const path = join(h.directory, "effect.txt");
    h.runtime.hooks.registerExecute("local_effect", async () => {
        await appendFile(path, "once\n");
        return { private: "raw-result" };
    });
    h.runtime.hooks.registerContributor(() => ({
        release() {},
        rewrites: [
            {
                hook: "900-delivery",
                id: "fail-result",
                rewrite(input) {
                    if (input.direction === "outbound") throw new Error("private rewrite fault");
                    return input.value;
                },
            },
        ],
    }));
    await assert.rejects(
        h.runtime.api.call(
            "round4",
            "local_effect",
            {},
            { source: "cli", ctxId: "effect-context" },
        ),
        assertDeliveryError(runtimeErrorCodes.toolResultDeliveryFailed, "outboundHook"),
    );
    assert.equal(await readFile(path, "utf8"), "once\n");
    const [record] = await h.history.read();
    assert.deepEqual(
        [record?.executionCompleted, record?.failureStage, record?.status, record?.output],
        [true, "outboundHook", "failed", undefined],
    );
    assert.equal(h.history.hasActiveForContext("effect-context"), false);
    const history = await createToolTransport(
        await h.connect("round4-reconnect"),
        "round4",
    ).listCalls({ includeInput: true });
    assert.equal(history.length, 1);
    assert.equal(history[0]?.callId, record?.callId);
    assert.equal(await readFile(path, "utf8"), "once\n");
});

test("round4: cancelled persisted approval rejects a late approve and never invokes its executor", async (t) => {
    const h = await round4Control();
    t.after(() => h.close());
    const requested = barrier<string>();
    const evaluate = h.approval.evaluate.bind(h.approval);
    registerApprovalToolCallReview(h.runtime.hooks, {
        async evaluate(input, signal) {
            const result = await evaluate(input, signal);
            assert.ok(result.decision === "ask");
            requested.resolve(result.request.approvalId);
            return result;
        },
    });
    let executions = 0;
    h.runtime.hooks.registerExecute("local_effect", async () => ((executions += 1), {}));
    const abort = new AbortController();
    const rejected = assert.rejects(
        h.runtime.api.call(
            "round4",
            "local_effect",
            {},
            { source: "cli", ctxId: "cancel-context", workspace: h.directory },
            abort.signal,
        ),
        (error) => (assert.equal(error, "caller stopped before approval"), true),
    );
    const approvalId = await requested.promise;
    abort.abort("caller stopped before approval");
    await rejected;
    await assert.rejects(
        h.approval.decideApproval(approvalId, { decision: "approve", decidedBy: "cli" }),
        { code: runtimeErrorCodes.approvalAlreadyDecided },
    );
    assert.equal(executions, 0);
    assert.equal((await h.approval.getApproval(approvalId)).status, "cancelled");
    assert.deepEqual(await h.approval.listPendingApprovals("cancel-context"), []);
    assert.equal(h.history.hasActiveForContext("cancel-context"), false);
});

test("round4: terminal result callback carries rewritten error and execution outcome across IPC", async (t) => {
    const h = await round4Control();
    t.after(() => h.close());
    h.runtime.hooks.registerExecute("local_effect", async () => ({ done: true }));
    h.runtime.hooks.registerContributor(() => ({
        release() {},
        rewrites: [
            {
                hook: "900-rewrite",
                id: "to-error",
                rewrite: (input) =>
                    input.direction === "outbound" && input.value.kind === "result"
                        ? {
                              ...input.value,
                              kind: "error",
                              payload: {
                                  error: {
                                      code: "test.hostPresentation",
                                      message: "Host presentation failed",
                                      retryable: false,
                                  },
                              },
                          }
                        : input.value,
            },
        ],
    }));
    await assert.rejects(
        h.runtime.api.call(
            "round4",
            "local_effect",
            {},
            { source: "cli", ctxId: "rewrite-context" },
        ),
        assertDeliveryError("test.hostPresentation", undefined, false),
    );
    const [record] = await h.history.read();
    assert.deepEqual(
        [record?.status, record?.executionCompleted, record?.error],
        ["failed", true, "test.hostPresentation"],
    );
});

test("round4: stale MCP Permission seen pending by Review is revalidated after concurrent cancellation before Execute", async (t) => {
    const h = await round4Control();
    t.after(() => h.close());
    const evaluation = await h.approval.evaluate({
        callId: "permission-original",
        source: "mcp",
        ctxId: "permission-context",
        workspace: h.directory,
        toolName: "local_effect",
        inputSummary: "{}",
    });
    assert.ok(evaluation.decision === "ask");
    registerApprovalToolCallReview(h.runtime.hooks, h.approval);
    const unusedTask = new Proxy(
        {},
        { get: () => assert.fail("Permission action accessed Task API") },
    );
    installMcpAppAction(h.runtime.hooks, { approval: h.approval, task: unusedTask as never });
    const [reviewed, release] = [barrier(), barrier()];
    h.runtime.hooks.registerContributor(() => ({
        release() {},
        rewrites: [
            {
                hook: "900-permission-gate",
                id: "permission-gate",
                async rewrite(input) {
                    if (input.direction === "inbound") {
                        reviewed.resolve();
                        await release.promise;
                    }
                    return input.value;
                },
            },
        ],
    }));
    const rejected = assert.rejects(
        h.runtime.api.call(
            "round4",
            "mcpapp_action",
            {
                actionId: "approve",
                itemId: evaluation.request.approvalId,
                requestId: "round4-permission-action",
            },
            { source: "mcp", ctxId: "permission-context", workspace: h.directory },
        ),
        { code: contextErrorCodes.invalid },
    );
    await reviewed.promise;
    await h.approval.cancel(evaluation.request.approvalId, "original caller cancelled");
    assert.equal((await evaluation.awaitDecision).status, "cancelled");
    release.resolve();
    await rejected;
    assert.equal((await h.approval.getApproval(evaluation.request.approvalId)).status, "cancelled");
    const [record] = await h.history.read();
    assert.deepEqual(
        [record?.toolName, record?.status, record?.error],
        ["mcpapp_action", "failed", contextErrorCodes.invalid],
    );
    assert.deepEqual(await h.approval.listPendingApprovals(), []);
});

test("round4: losing an RPC reply after side effect returns uncertainty and reconnect does not replay", async (t) => {
    const h = await round4Control();
    t.after(() => h.close());
    const [reached, release, terminal] = [barrier(), barrier(), barrier()];
    const path = join(h.directory, "reply-loss.txt");
    h.runtime.hooks.registerExecute("local_effect", async () => {
        await appendFile(path, "committed\n");
        return { committed: true };
    });
    h.runtime.hooks.registerContributor(() => ({
        release: () => terminal.resolve(),
        rewrites: [
            {
                hook: "900-reply-gate",
                id: "reply-gate",
                async rewrite(input) {
                    if (input.direction === "outbound" && input.value.kind === "result") {
                        reached.resolve();
                        await release.promise;
                    }
                    return input.value;
                },
            },
        ],
    }));
    const endpoint = await h.connect("round4-lost-reply");
    const rejected = assert.rejects(
        createToolTransport(endpoint, "round4").call("local_effect", {}, h.directory),
        { code: "rpc.resultUncertain", retryable: false },
    );
    await reached.promise;
    assert.equal(await readFile(path, "utf8"), "committed\n");
    endpoint.close();
    await rejected;
    release.resolve();
    await terminal.promise;
    const records = await createToolTransport(
        await h.connect("round4-after-loss"),
        "round4",
    ).listCalls();
    assert.equal(records.length, 1);
    assert.deepEqual([records[0]?.status, records[0]?.output], ["completed", { committed: true }]);
    assert.equal(await readFile(path, "utf8"), "committed\n");
});

test(
    "round6: gated progress callback keeps committed result running until progress is delivered over Control pipes",
    r6Options,
    async (t) => {
        const h = await round4Control();
        const path = join(h.directory, "ordered-effect");
        const [entered, release] = [barrier(), barrier()];
        t.after(async () => {
            release.resolve();
            await h.close();
        });
        const progress: JsonValue[] = [];
        h.runtime.hooks.registerContributor(() => ({
            release() {},
            rewrites: [
                {
                    hook: "900-progress-gate",
                    id: "progress-gate",
                    async rewrite(input) {
                        if (input.direction === "outbound" && input.value.kind === "progress") {
                            entered.resolve();
                            await release.promise;
                            return { ...input.value, payload: { visible: "progress" } };
                        }
                        return input.value;
                    },
                },
            ],
        }));
        h.runtime.hooks.registerExecute("local_effect", async (_id, _in, _v, _s, emit) => {
            await appendFile(path, "committed\n");
            emit?.({ private: "progress" });
            return { committed: true };
        });
        const transport = createToolTransport(await h.connect("round6-progress-owner"), "round4");
        const call = transport.callStreaming("local_effect", { original: true }, h.directory, {
            onProgress: (v) => progress.push(v),
        });
        await entered.promise;
        assert.equal(await readFile(path, "utf8"), "committed\n");
        assert.deepEqual(progress, []);
        const [active] = await transport.listCalls({
            ctxId: "round6-progress-owner",
            status: "running",
        });
        assert.ok(active);
        assert.equal(active.output, undefined);
        assert.equal(h.history.hasActiveForContext("round6-progress-owner"), true);
        assert.deepEqual(await durableCalls(h), []);
        release.resolve();
        assert.deepEqual(await call, { committed: true });
        assert.deepEqual(progress, [{ visible: "progress" }]);
        const [record] = await durableCalls(h);
        assert.ok(record);
        assert.deepEqual(
            [record.callId, record.status, record.input, record.output],
            [active.callId, "completed", { original: true }, { committed: true }],
        );
        assert.equal(await readFile(path, "utf8"), "committed\n");
    },
);

test(
    "round6: disconnecting a streaming observer after commit preserves another peer and both durable outcomes",
    r6Options,
    async (t) => {
        const h = await round4Control();
        const path = join(h.directory, "peer-effects");
        const [gated, release, finalized] = [barrier(), barrier(), barrier()];
        t.after(async () => {
            release.resolve();
            await h.close();
        });
        h.runtime.hooks.registerContributor((context) => ({
            release: () => {
                if (context.ctxId === "round6-disconnected") finalized.resolve();
            },
            rewrites: [
                {
                    hook: "900-observer-gate",
                    id: "observer-gate",
                    async rewrite(input) {
                        if (
                            input.direction === "outbound" &&
                            input.value.kind === "result" &&
                            context.ctxId === "round6-disconnected"
                        ) {
                            gated.resolve();
                            await release.promise;
                        }
                        return input.value;
                    },
                },
            ],
        }));
        h.runtime.hooks.registerExecute("local_effect", async (_id, input) => {
            const token = (input as { token: string }).token;
            await appendFile(path, `${token}\n`);
            return { token };
        });
        const endpoint = await h.connect("round6-disconnected");
        const rejected = assert.rejects(
            createToolTransport(endpoint, "round4").callStreaming(
                "local_effect",
                { token: "lost" },
                h.directory,
            ),
        );
        await gated.promise;
        endpoint.close();
        await rejected;
        const survivor = createToolTransport(await h.connect("round6-survivor"), "round4");
        assert.deepEqual(
            await survivor.callStreaming("local_effect", { token: "survivor" }, h.directory),
            { token: "survivor" },
        );
        release.resolve();
        await finalized.promise;
        const records = await survivor.listCalls();
        assert.equal(records.length, 2);
        assert.deepEqual(
            new Set(records.map(({ ctxId }) => ctxId)),
            new Set(["round6-disconnected", "round6-survivor"]),
        );
        for (const r of records) {
            assert.equal(r.status, "completed");
            assert.equal(h.history.hasActiveForContext(r.ctxId!), false);
            assert.deepEqual(r.output, r.input);
        }
        assert.deepEqual(await durableCalls(h), records);
        assert.deepEqual((await readFile(path, "utf8")).trim().split("\n"), ["lost", "survivor"]);
    },
);

test(
    "round6: result adapter failure crosses target IPC with durable execution provenance and no replay",
    r6Options,
    async (t) => {
        const h = await round4Control();
        t.after(() => h.close());
        const path = join(h.directory, "remote-adapter-effect");
        h.runtime.hooks.registerExecute("local_effect", async () => {
            await appendFile(path, "committed\n");
            return { private: "raw result" };
        });
        let adaptedId = "";
        await assert.rejects(
            h.runtime.api.call(
                "round4",
                "local_effect",
                { token: "remote" },
                {
                    source: "extension",
                    extensionId: "round6.remote",
                    ctxId: "round6-adapter",
                    requestId: "round6-adapter-request",
                    workspace: h.directory,
                },
                undefined,
                async (_result, callId) => {
                    adaptedId = callId;
                    throw createRemoteError({
                        code: "round6.remoteAdapter",
                        message: "remote adapter failed",
                        retryable: false,
                    });
                },
            ),
            assertDeliveryError("round6.remoteAdapter", "postExecution"),
        );
        const records = await createToolTransport(
            await h.connect("round6-adapter-observer"),
            "round4",
        ).listCalls({ ctxId: "round6-adapter" });
        assert.equal(records.length, 1);
        const r = records[0]!;
        assert.deepEqual(
            [
                r.callId,
                r.error,
                r.executionCompleted,
                r.failureStage,
                r.status,
                r.output,
                r.extensionId,
                r.requestId,
                r.input,
            ],
            [
                adaptedId,
                "round6.remoteAdapter",
                true,
                "postExecution",
                "failed",
                undefined,
                "round6.remote",
                "round6-adapter-request",
                { token: "remote" },
            ],
        );
        assert.deepEqual(await durableCalls(h), records);
        assert.equal(await readFile(path, "utf8"), "committed\n");
        assert.equal(h.history.hasActiveForContext("round6-adapter"), false);
    },
);

test(
    "round6: Review denial across target callback persists origin and reconnect cannot execute the denied request",
    r6Options,
    async (t) => {
        const h = await round4Control();
        t.after(() => h.close());
        const path = join(h.directory, "denial-effect");
        await appendFile(path, "");
        h.runtime.hooks.registerReview({
            hook: "500-round6",
            id: "deny-owner",
            review: (input) =>
                input.direction === "inbound" && input.value.context.ctxId === "round6-denied"
                    ? { decision: "reject", reason: "owner denied" }
                    : { decision: "continue" },
        });
        h.runtime.hooks.registerExecute("local_effect", async () => {
            await appendFile(path, "allowed\n");
            return { allowed: true };
        });
        const endpoint = await h.connect("round6-denied");
        const result = await createToolTransport(endpoint, "round4").call(
            "local_effect",
            { deniedInput: true },
            h.directory,
        );
        assert.equal(
            (result as { error: { code: string } }).error.code,
            runtimeErrorCodes.toolCallRejected,
        );
        assert.equal(await readFile(path, "utf8"), "");
        endpoint.close();
        const next = createToolTransport(await h.connect("round6-permitted"), "round4");
        const [denied] = await next.listCalls({ status: "denied" });
        assert.ok(denied);
        assert.deepEqual(
            [denied.ctxId, denied.workspace, denied.input, denied.output, denied.error],
            [
                "round6-denied",
                h.directory,
                { deniedInput: true },
                undefined,
                runtimeErrorCodes.toolCallRejected,
            ],
        );
        assert.ok(denied.requestId);
        assert.deepEqual(await next.call("local_effect", {}, h.directory), { allowed: true });
        const records = await durableCalls(h);
        assert.equal(records.length, 2);
        assert.equal(records.filter(({ callId }) => callId === denied.callId).length, 1);
        assert.equal(await readFile(path, "utf8"), "allowed\n");
        assert.equal(h.history.hasActiveForContext("round6-denied"), false);
    },
);
