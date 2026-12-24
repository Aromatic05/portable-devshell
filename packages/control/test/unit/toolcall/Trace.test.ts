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

const makeRecord = (
    callId: string,
    toolName: string,
    status: ToolCallRecord["status"],
    error?: string,
    completedAt = "2026-01-01T00:00:01.000Z",
    startedAt = "2026-01-01T00:00:00.000Z",
): ToolCallRecord => ({
    callId,
    completedAt,
    ...(error ? { error } : {}),
    input: {},
    inputSummary: "{}",
    instance: asInstanceName("box-a"),
    source: "mcp",
    startedAt,
    status,
    toolName,
});

async function collectSeedIds(
    subscribe: (stream: unknown, signal: AbortSignal) => void | Promise<void>,
): Promise<string[]> {
    const received: Array<{ name: string; payload: unknown }> = [];
    const ac = new AbortController();
    const stream = {
        close: async () => undefined,
        onCancel: () => () => undefined,
        onClose: () => () => undefined,
        send: async (msg: { name: string; payload: unknown }) => {
            received.push(msg);
        },
    };
    const pending = subscribe(stream, ac.signal);
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    await pending;
    assert.equal(received[0]?.name, "seed");
    return (received[0]?.payload as { events: Array<{ data: { callId: string } }> }).events.map(
        (e) => e.data.callId,
    );
}

test("ToolCallRuntime describePipeline matches runtime order, records review/rewrite steps, and NEVER leaks secret values", async (t) => {
    const executionOrder: string[] = [];
    const traces: ToolCallExecutionTrace[] = [];
    const runtime = createToolCallRuntime({
        onTrace: (trace) => traces.push(trace),
        resolveTarget: () => ({
            dispatch: async (req) => {
                if (req.rejection !== undefined) throw new Error(req.rejection.message);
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
                await req.hooks.review({ callId: req.callId, direction: "outbound", value: out });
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
            return direction === "inbound" && cmd === "rm -rf /"
                ? { decision: "reject", reason: "destructive command blocked" }
                : { decision: "continue" };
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
    const rwMeta = [
        { hook: "30-secret", id: "secret-expand", owner: "secret" },
        { hook: "10-defaults", id: "inject-comment", owner: "comment" },
    ];
    runtime.hooks.registerContributor(
        () => ({
            release() {},
            rewrites: [
                {
                    ...rwMeta[0]!,
                    rewrite: ({ direction, value }) => {
                        executionOrder.push(`${direction}:rewrite:30-secret:secret-expand`);
                        const payload =
                            direction === "inbound"
                                ? {
                                      ...(value.payload as Record<string, JsonValue>),
                                      command: "SUPER_SECRET_VALUE_99999",
                                      waitMs: 1500,
                                  }
                                : { echo: "[redacted]" };
                        return { ...value, payload: payload as JsonValue };
                    },
                },
                {
                    ...rwMeta[1]!,
                    rewrite: ({ direction, value }) => {
                        executionOrder.push(`${direction}:rewrite:10-defaults:inject-comment`);
                        return direction === "inbound"
                            ? {
                                  ...value,
                                  context: { ...value.context, instance: asInstanceName("box-a") },
                              }
                            : value;
                    },
                },
            ],
        }),
        { rewrites: rwMeta },
    );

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
    assert.deepEqual(
        [okTrace.status, okTrace.toolName, okTrace.ctxId, okTrace.source, okTrace.steps.length],
        ["completed", "bash_run", "ctx-1", "mcp", 8],
    );
    for (const [idx, paths] of [
        [2, ["context.instance"]],
        [3, ["payload.command", "payload.waitMs"]],
    ] as const) {
        const step = okTrace.steps[idx]!;
        assert.equal(step.stage, "inbound-rewrite");
        assert.equal(step.changed, true);
        assert.deepEqual(step.changedPaths, [...paths]);
    }
    const serialized = JSON.stringify(okTrace);
    assert.equal(serialized.includes("SUPER_SECRET_VALUE_99999"), false);
    assert.equal(serialized.includes("{{secret:API_KEY}}"), false);

    await assert.rejects(
        () => runtime.api.call("box-a", "bash_run", { command: "rm -rf /" }, { source: "cli" }),
        /destructive command blocked/u,
    );
    assert.equal(traces.length, 2);
    const rej = traces[1]!;
    assert.deepEqual(
        [rej.status, rej.steps.length, rej.steps[1]?.stage],
        ["rejected", 2, "inbound-review"],
    );
    if (rej.steps[1]?.stage === "inbound-review") {
        assert.deepEqual(
            [rej.steps[1].decision, rej.steps[1].reason],
            ["reject", "destructive command blocked"],
        );
    }
});

test("/control/toolcalls and /instances/<name>/toolcalls expose pipeline, traces, history, failureSummary, and live stream", async (t) => {
    const core = createObjectCore();
    t.after(() => core.dispose());
    const openStream = registerEventStreams(core);
    const hub = new ToolCallTraceHub({ limit: 3, stream: openStream("/control/toolcalls/events") });
    const registry = new ToolCallRegistryState();
    registry.registerReview({
        hook: "10-guard",
        id: "guard-a",
        owner: "core",
        review: () => ({ decision: "continue" }),
    });
    registry.registerExecute("custom_op", async () => ({ ok: true }));

    const history = [
        makeRecord("h-1", "file_read", "completed"),
        makeRecord(
            "h-2",
            "bash_run",
            "failed",
            "tool.timeout",
            "2026-01-01T00:00:02.000Z",
            "2026-01-01T00:00:01.000Z",
        ),
    ];
    const registered = registerControlObjects(core, [
        createToolCallControlObjects({
            describePipeline: (inst) => registry.describePipeline(inst),
            hub,
            readToolCalls: async (inst) => (inst === "box-a" ? history : []),
        }),
    ]);
    t.after(() => registered.dispose());
    core.registry.upsertControlObject(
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

    const inv = <T>(path: string, method: string, input: JsonValue = {}) =>
        core.dispatcher.invoke(OWNER, path, method, input) as Promise<T>;

    const recent = await inv<{ traces: ToolCallExecutionTrace[] }>("/control/toolcalls", "recent");
    assert.deepEqual(
        recent.traces.map((tr) => tr.callId),
        ["call-4", "call-3", "call-2"],
    );
    assert.deepEqual(await inv("/control/toolcalls", "getTrace", { callId: "call-1" }), {
        trace: null,
    });
    assert.equal(
        (
            await inv<{ trace: ToolCallExecutionTrace | null }>("/control/toolcalls", "getTrace", {
                callId: "call-3",
            })
        ).trace?.instance,
        "box-a",
    );

    const pipe = await inv<{ executors: string[]; inboundReview: Array<{ id: string }> }>(
        "/control/toolcalls",
        "pipeline",
    );
    assert.deepEqual(pipe.executors, ["custom_op"]);
    assert.deepEqual(
        pipe.inboundReview.map((r) => r.id),
        ["guard-a"],
    );

    const listRes = await inv<{ records: ToolCallRecord[] }>("/instances/box-a/toolcalls", "list");
    assert.equal(listRes.records.length, 2);
    const summary = await inv<{
        byErrorCode: Record<string, number>;
        byTool: Record<string, number>;
        failed: number;
        total: number;
    }>("/instances/box-a/toolcalls", "failureSummary");
    assert.deepEqual(
        {
            byErrorCode: summary.byErrorCode,
            byTool: summary.byTool,
            failed: summary.failed,
            total: summary.total,
        },
        { byErrorCode: { "tool.timeout": 1 }, byTool: { bash_run: 1 }, failed: 1, total: 2 },
    );
    const instTraces = await inv<{ traces: ToolCallExecutionTrace[] }>(
        "/instances/box-a/toolcalls",
        "recentTraces",
    );
    assert.deepEqual(
        instTraces.traces.map((tr) => tr.callId),
        ["call-3"],
    );

    const subAll = registered.subscriptions["/control/toolcalls"]!;
    assert.deepEqual(
        await collectSeedIds((stream, signal) =>
            subAll(stream as never, { id: "r1", name: "subscribe", payload: { fromSeq: 2 } }, {
                signal,
            } as never),
        ),
        ["call-2", "call-3", "call-4"],
    );
    assert.deepEqual(
        await collectSeedIds((stream, signal) =>
            core.dispatcher.subscribe(
                OWNER,
                "/instances/box-a/toolcalls",
                stream as never,
                { fromSeq: 1 },
                { signal },
            ),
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
    assert.deepEqual([traces.length, traces[0]?.status, traces[0]?.steps.length], [1, "failed", 1]);
    if (traces[0]?.steps[0]?.stage === "inbound-review") {
        assert.equal(traces[0].steps[0].decision, "error");
        assert.match(traces[0].steps[0].error ?? "", /review timed out/u);
    }
    offReview();

    const offContrib = runtime.hooks.registerContributor(() => {
        throw new Error("acquire failed");
    });
    await assert.rejects(
        () => runtime.api.call("box-a", "bash_run", {}, { source: "mcp" }),
        /acquire failed/u,
    );
    assert.deepEqual([traces.length, traces[1]?.status], [2, "failed"]);
    offContrib();

    const core = createObjectCore();
    t.after(() => core.dispose());
    const reg = registerControlObjects(core, [
        createToolCallControlObjects({
            describePipeline: () => ({
                executors: [],
                inboundReview: [],
                inboundRewrite: [],
                outboundReview: [],
                outboundRewrite: [],
            }),
            hub: new ToolCallTraceHub(),
            readToolCalls: async () => [
                makeRecord("c1", "toString", "failed", "constructor"),
                makeRecord(
                    "c2",
                    "bash_run",
                    "failed",
                    "Very long unbounded message with spaces and unique id 12345",
                ),
            ],
        }),
    ]);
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
    assert.deepEqual(
        [
            summary.failed,
            summary.byTool.toString,
            summary.byErrorCode.constructor,
            summary.byErrorCode["error.other"],
        ],
        [2, 1, 1, 1],
    );
});
