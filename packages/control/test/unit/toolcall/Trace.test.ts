import assert from "node:assert/strict";
import test from "node:test";

import {
    asInstanceName,
    createToolCallRuntime,
    type JsonValue,
    type ToolCallExecutionTrace,
    type ToolCallRecord,
} from "@portable-devshell/shared";
import {
    createObjectCore,
    ownerPrincipalFromControlSubject,
    registerControlObjects,
    registerEventStreams,
} from "../../../src/object/Public.ts";
import { ToolCallRegistryState } from "../../../src/toolcall/Registry.ts";
import { ToolCallTraceHub, createToolCallControlObjects } from "../../../src/toolcall/Trace.ts";

const OWNER = ownerPrincipalFromControlSubject({ id: "uid:1000", kind: "local-owner" })!;

test("ToolCallRuntime describePipeline matches runtime order, records review/rewrite steps, and NEVER leaks secret values", async (t) => {
    const executionOrder: string[] = [];
    const traces: ToolCallExecutionTrace[] = [];
    const runtime = createToolCallRuntime({
        onTrace: (trace) => traces.push(trace),
        resolveTarget: () => ({
            dispatch: async (req) => {
                if (req.rejection !== undefined) {
                    throw new Error(req.rejection.message);
                }
                const out = await req.hooks.rewrite({
                    callId: req.callId,
                    direction: "outbound",
                    value: {
                        context: req.value.context,
                        kind: "result",
                        payload: {
                            echo: (req.value.payload as Record<string, JsonValue>).command ?? "",
                        },
                        toolName: req.value.toolName,
                    },
                });
                await req.hooks.review({
                    callId: req.callId,
                    direction: "outbound",
                    value: out,
                });
                return out.payload;
            },
        }),
    });
    t.after(() => runtime.close());

    runtime.hooks.registerExecute("alpha_exec", async () => ({ ok: true }));
    runtime.hooks.registerReview({
        hook: "20-policy",
        id: "block-rm",
        owner: "policy-ext",
        review: ({ direction, value }) => {
            executionOrder.push(`${direction}:review:20-policy:block-rm`);
            const cmd = (value.payload as Record<string, unknown>).command;
            if (direction === "inbound" && cmd === "rm -rf /") {
                return { decision: "reject", reason: "destructive command blocked" };
            }
            return { decision: "continue" };
        },
    });
    runtime.hooks.registerReview({
        hook: "10-audit",
        id: "precheck",
        owner: "audit-ext",
        review: ({ direction }) => {
            executionOrder.push(`${direction}:review:10-audit:precheck`);
            return { decision: "continue" };
        },
    });
    runtime.hooks.registerContributor(
        () => ({
            release() {},
            rewrites: [
                {
                    hook: "30-secret",
                    id: "secret-expand",
                    owner: "secret",
                    rewrite: ({ direction, value }) => {
                        executionOrder.push(`${direction}:rewrite:30-secret:secret-expand`);
                        if (direction === "inbound") {
                            const payload = value.payload as Record<string, JsonValue>;
                            return {
                                ...value,
                                payload: {
                                    ...payload,
                                    command: "SUPER_SECRET_VALUE_99999",
                                    waitMs: 1500,
                                } as JsonValue,
                            };
                        }
                        return {
                            ...value,
                            payload: { echo: "[redacted]" } as JsonValue,
                        };
                    },
                },
                {
                    hook: "10-defaults",
                    id: "inject-comment",
                    owner: "comment",
                    rewrite: ({ direction, value }) => {
                        executionOrder.push(`${direction}:rewrite:10-defaults:inject-comment`);
                        if (direction === "inbound") {
                            return {
                                ...value,
                                context: {
                                    ...value.context,
                                    instance: asInstanceName("box-a"),
                                },
                            };
                        }
                        return value;
                    },
                },
            ],
        }),
        {
            rewrites: [
                { hook: "30-secret", id: "secret-expand", owner: "secret" },
                { hook: "10-defaults", id: "inject-comment", owner: "comment" },
            ],
        },
    );

    // 1. Pipeline order matches exact sorted execution order
    const pipeline = runtime.describePipeline();
    assert.deepEqual(pipeline.executors, ["alpha_exec"]);
    assert.deepEqual(
        pipeline.inboundReview.map((h) => `${h.hook}:${h.id}:${h.owner}`),
        ["10-audit:precheck:audit-ext", "20-policy:block-rm:policy-ext"],
    );
    assert.deepEqual(
        pipeline.inboundRewrite.map((h) => `${h.hook}:${h.id}:${h.owner}`),
        ["10-defaults:inject-comment:comment", "30-secret:secret-expand:secret"],
    );

    // 2. Successful call with secret expansion records only changedPaths and NEVER leaks plaintext secret
    const res = await runtime.api.call(
        "box-entry",
        "bash_run",
        { command: "{{secret:API_KEY}}", waitMs: 5000 },
        { ctxId: "ctx-1", source: "mcp" },
    );
    assert.deepEqual(res, { echo: "[redacted]" });
    assert.deepEqual(executionOrder, [
        "inbound:review:10-audit:precheck",
        "inbound:review:20-policy:block-rm",
        "inbound:rewrite:10-defaults:inject-comment",
        "inbound:rewrite:30-secret:secret-expand",
        "outbound:rewrite:10-defaults:inject-comment",
        "outbound:rewrite:30-secret:secret-expand",
        "outbound:review:10-audit:precheck",
        "outbound:review:20-policy:block-rm",
    ]);

    assert.equal(traces.length, 1);
    const okTrace = traces[0]!;
    assert.equal(okTrace.status, "completed");
    assert.equal(okTrace.toolName, "bash_run");
    assert.equal(okTrace.ctxId, "ctx-1");
    assert.equal(okTrace.source, "mcp");
    assert.equal(okTrace.steps.length, 8);
    // Verify changedPaths on rewrites
    const rewrite1 = okTrace.steps[2]!;
    assert.equal(rewrite1.stage, "inbound-rewrite");
    assert.equal(rewrite1.changed, true);
    assert.deepEqual(rewrite1.changedPaths, ["context.instance"]);
    const rewrite2 = okTrace.steps[3]!;
    assert.equal(rewrite2.stage, "inbound-rewrite");
    assert.equal(rewrite2.changed, true);
    assert.deepEqual(rewrite2.changedPaths, ["payload.command", "payload.waitMs"]);
    // CRITICAL SECURITY ASSERTION: secret value NEVER appears anywhere in trace JSON!
    const serialized = JSON.stringify(okTrace);
    assert.equal(serialized.includes("SUPER_SECRET_VALUE_99999"), false);
    assert.equal(serialized.includes("{{secret:API_KEY}}"), false);

    // 3. Rejected call records rejection reason and stops before rewrites
    await assert.rejects(
        () => runtime.api.call("box-a", "bash_run", { command: "rm -rf /" }, { source: "cli" }),
        /destructive command blocked/u,
    );
    assert.equal(traces.length, 2);
    const rejectedTrace = traces[1]!;
    assert.equal(rejectedTrace.status, "rejected");
    assert.equal(rejectedTrace.steps.length, 2);
    assert.equal(rejectedTrace.steps[1]?.stage, "inbound-review");
    if (rejectedTrace.steps[1]?.stage === "inbound-review") {
        assert.equal(rejectedTrace.steps[1].decision, "reject");
        assert.equal(rejectedTrace.steps[1].reason, "destructive command blocked");
    }
});

test("/control/toolcalls and /instances/<name>/toolcalls expose pipeline, traces, history, failureSummary, and live stream", async (t) => {
    const objectCore = createObjectCore();
    t.after(() => objectCore.dispose());
    const openStream = registerEventStreams(objectCore);
    const traceStream = openStream("/control/toolcalls/events");
    const hub = new ToolCallTraceHub({ limit: 3, stream: traceStream });
    const registry = new ToolCallRegistryState();
    registry.registerReview({
        hook: "10-guard",
        id: "guard-a",
        owner: "core",
        review: () => ({ decision: "continue" }),
    });
    registry.registerExecute("custom_op", async () => ({ ok: true }));

    const history: ToolCallRecord[] = [
        {
            callId: "h-1",
            completedAt: "2026-01-01T00:00:01.000Z",
            input: {},
            inputSummary: "{}",
            instance: asInstanceName("box-a"),
            source: "mcp",
            startedAt: "2026-01-01T00:00:00.000Z",
            status: "completed",
            toolName: "file_read",
        },
        {
            callId: "h-2",
            completedAt: "2026-01-01T00:00:02.000Z",
            error: "tool.timeout",
            input: {},
            inputSummary: "{}",
            instance: asInstanceName("box-a"),
            source: "mcp",
            startedAt: "2026-01-01T00:00:01.000Z",
            status: "failed",
            toolName: "bash_run",
        },
    ];
    const registered = registerControlObjects(objectCore, [
        createToolCallControlObjects({
            describePipeline: (inst) => registry.describePipeline(inst),
            hub,
            readToolCalls: async (inst) => (inst === "box-a" ? history : []),
        }),
    ]);
    t.after(() => registered.dispose());
    objectCore.registry.upsertControlObject(
        "/instances/box-a/toolcalls",
        "instance.toolcalls",
        "active",
        "state",
    );

    for (let i = 1; i <= 4; i++) {
        hub.record({
            callId: `call-${i}`,
            finishedAtMs: 2000 + i,
            instance: i % 2 === 0 ? "box-b" : "box-a",
            startedAtMs: 1990 + i,
            status: i === 4 ? "rejected" : "completed",
            steps: [],
            toolName: `tool_${i}`,
        });
    }

    // Ring buffer bounded at limit 3 (call-1 evicted)
    const recent = (await objectCore.dispatcher.invoke(
        OWNER,
        "/control/toolcalls",
        "recent",
        {},
    )) as unknown as { traces: ToolCallExecutionTrace[] };
    assert.deepEqual(
        recent.traces.map((tr) => tr.callId),
        ["call-4", "call-3", "call-2"],
    );
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/control/toolcalls", "getTrace", {
            callId: "call-1",
        }),
        { trace: null },
    );
    const single = (await objectCore.dispatcher.invoke(OWNER, "/control/toolcalls", "getTrace", {
        callId: "call-3",
    })) as { trace: ToolCallExecutionTrace | null };
    assert.equal(single.trace?.instance, "box-a");

    const pipe = (await objectCore.dispatcher.invoke(
        OWNER,
        "/control/toolcalls",
        "pipeline",
        {},
    )) as { executors: string[]; inboundReview: Array<{ id: string }> };
    assert.deepEqual(pipe.executors, ["custom_op"]);
    assert.deepEqual(
        pipe.inboundReview.map((r) => r.id),
        ["guard-a"],
    );

    // Per-instance /instances/box-a/toolcalls
    const listRes = (await objectCore.dispatcher.invoke(
        OWNER,
        "/instances/box-a/toolcalls",
        "list",
        {},
    )) as unknown as { instance: string; records: ToolCallRecord[] };
    assert.equal(listRes.records.length, 2);
    const summary = (await objectCore.dispatcher.invoke(
        OWNER,
        "/instances/box-a/toolcalls",
        "failureSummary",
        {},
    )) as {
        byErrorCode: Record<string, number>;
        byTool: Record<string, number>;
        failed: number;
        total: number;
    };
    assert.equal(summary.total, 2);
    assert.equal(summary.failed, 1);
    assert.deepEqual(summary.byTool, { bash_run: 1 });
    assert.deepEqual(summary.byErrorCode, { "tool.timeout": 1 });
    const instTraces = (await objectCore.dispatcher.invoke(
        OWNER,
        "/instances/box-a/toolcalls",
        "recentTraces",
        {},
    )) as unknown as { traces: ToolCallExecutionTrace[] };
    assert.deepEqual(
        instTraces.traces.map((tr) => tr.callId),
        ["call-3"],
    );

    // Unified StreamNode subscription on both /control/toolcalls and /instances/box-a/toolcalls
    const receivedAll: Array<{ name: string; payload: unknown }> = [];
    const receivedInst: Array<{ name: string; payload: unknown }> = [];
    const makeStream = (sink: Array<{ name: string; payload: unknown }>) => {
        const ac = new AbortController();
        const stream = {
            close: async () => undefined,
            onCancel: () => () => undefined,
            onClose: () => () => undefined,
            send: async (msg: { name: string; payload: unknown }) => {
                sink.push(msg);
            },
        };
        return { ac, stream };
    };
    const subAll = registered.subscriptions["/control/toolcalls"]!;
    const sAll = makeStream(receivedAll);
    const pAll = subAll(
        sAll.stream as never,
        { id: "r1", name: "subscribe", payload: { fromSeq: 2 } },
        { signal: sAll.ac.signal } as never,
    );
    await new Promise((r) => setTimeout(r, 20));
    sAll.ac.abort();
    await pAll;
    assert.equal(receivedAll[0]?.name, "seed");
    assert.deepEqual(
        (receivedAll[0]?.payload as { events: Array<{ data: { callId: string } }> }).events.map(
            (e) => e.data.callId,
        ),
        ["call-2", "call-3", "call-4"],
    );

    const sInst = makeStream(receivedInst);
    const pInst = objectCore.dispatcher.subscribe(
        OWNER,
        "/instances/box-a/toolcalls",
        sInst.stream as never,
        { fromSeq: 1 },
        { signal: sInst.ac.signal },
    );
    await new Promise((r) => setTimeout(r, 20));
    sInst.ac.abort();
    await pInst;
    assert.equal(receivedInst[0]?.name, "seed");
    assert.deepEqual(
        (receivedInst[0]?.payload as { events: Array<{ data: { callId: string } }> }).events.map(
            (e) => e.data.callId,
        ),
        ["call-1", "call-3"],
    );
});

test("ToolCallRuntime records failing review/rewrite hook steps and hook acquisition failures; Trace.summarizeFailures avoids prototype keys and bounds error cardinality", async (t) => {
    const traces: ToolCallExecutionTrace[] = [];
    const runtime = createToolCallRuntime({
        onTrace: (tr) => traces.push(tr),
        resolveTarget: () => ({ dispatch: async () => ({ ok: true }) }),
    });
    t.after(() => runtime.close());
    const offReview = runtime.hooks.registerReview({
        hook: "10-boom",
        id: "review-boom",
        owner: "ext-a",
        review: () => {
            throw new Error("review timed out");
        },
    });
    await assert.rejects(
        () => runtime.api.call("box-a", "bash_run", {}, { source: "mcp" }),
        /review timed out/u,
    );
    assert.equal(traces.length, 1);
    assert.equal(traces[0]?.status, "failed");
    assert.equal(traces[0]?.steps.length, 1);
    assert.equal(traces[0]?.steps[0]?.stage, "inbound-review");
    if (traces[0]?.steps[0]?.stage === "inbound-review") {
        assert.equal(traces[0].steps[0].decision, "error");
        assert.match(traces[0].steps[0].error ?? "", /review timed out/u);
    }
    offReview();

    // Hook acquisition failure still emits a failed trace
    const offContrib = runtime.hooks.registerContributor(() => {
        throw new Error("acquire failed");
    });
    await assert.rejects(
        () => runtime.api.call("box-a", "bash_run", {}, { source: "mcp" }),
        /acquire failed/u,
    );
    assert.equal(traces.length, 2);
    assert.equal(traces[1]?.status, "failed");
    offContrib();

    // summarizeFailures safely handles prototype keys and collapses unbounded messages
    const core = createObjectCore();
    t.after(() => core.dispose());
    const hub = new ToolCallTraceHub();
    const spec = createToolCallControlObjects({
        describePipeline: () => ({
            executors: [],
            inboundReview: [],
            inboundRewrite: [],
            outboundReview: [],
            outboundRewrite: [],
        }),
        hub,
        readToolCalls: async () => [
            {
                callId: "c1",
                completedAt: "2026-01-01T00:00:00Z",
                error: "constructor",
                input: {},
                inputSummary: "{}",
                instance: asInstanceName("box-a"),
                source: "mcp",
                startedAt: "2026-01-01T00:00:00Z",
                status: "failed",
                toolName: "toString",
            },
            {
                callId: "c2",
                completedAt: "2026-01-01T00:00:00Z",
                error: "Very long unbounded message with spaces and unique id 12345",
                input: {},
                inputSummary: "{}",
                instance: asInstanceName("box-a"),
                source: "mcp",
                startedAt: "2026-01-01T00:00:00Z",
                status: "failed",
                toolName: "bash_run",
            },
        ],
    });
    const reg = registerControlObjects(core, [spec]);
    t.after(() => reg.dispose());
    core.registry.upsertControlObject(
        "/instances/box-a/toolcalls",
        "instance.toolcalls",
        "active",
        "state",
    );
    const summary = (await core.dispatcher.invoke(
        OWNER,
        "/instances/box-a/toolcalls",
        "failureSummary",
        {},
    )) as { byErrorCode: Record<string, number>; byTool: Record<string, number>; failed: number };
    assert.equal(summary.failed, 2);
    assert.equal(summary.byTool.toString, 1);
    assert.equal(summary.byErrorCode.constructor, 1);
    assert.equal(summary.byErrorCode["error.other"], 1);
});
