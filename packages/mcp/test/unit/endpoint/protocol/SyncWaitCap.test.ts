import assert from "node:assert/strict";
import test from "node:test";

import {
    runtimeErrorCodes,
    type JsonValue,
    type ToolCallApi,
    type ToolDefinition,
} from "@portable-devshell/shared";
import { barrier, round4Target } from "../../../../../core/test/unit/tool/Round4Harness.ts";
import { McpEndpoint } from "../../../../src/protocol/Endpoint.ts";
import {
    DEFAULT_LIGHTWEIGHT_MAX_SYNC_WAIT_MS,
    resolveMcpMaxSyncWaitMs,
} from "../../../../src/protocol/ModePolicy.ts";

const baseTools: ToolDefinition[] = [
    {
        description: "Run bash",
        group: "bash",
        inputSchema: {
            properties: {
                command: { type: "string" },
                cwd: { type: "string" },
                waitMs: { type: "integer" },
            },
            required: ["command"],
            type: "object",
        },
        name: "bash_run",
        outputSchema: { type: "object" },
        requiredCapabilities: ["execute"],
    },
    {
        description: "Task input",
        group: "task",
        inputSchema: {
            properties: {
                cursor: { type: "string" },
                task: { type: "string" },
                untilExit: { type: "boolean" },
                waitMs: { type: "integer" },
            },
            required: ["task"],
            type: "object",
        },
        name: "task_input",
        outputSchema: { type: "object" },
        requiredCapabilities: ["execute"],
    },
    {
        description: "Code eval",
        group: "code",
        inputSchema: {
            properties: {
                describe: { type: "string" },
                source: { type: "string" },
                timeoutMs: { type: "integer" },
                workspace: { type: "string" },
            },
            type: "object",
        },
        name: "code_eval",
        outputSchema: { type: "object" },
        requiredCapabilities: ["execute"],
    },
];

function createEndpoint(
    contextMode: "stateless" | "explicit" | "openai-session",
    maxSyncWaitMs?: number,
    runtime?: ToolCallApi,
) {
    const received: Array<{ toolName: string; input: JsonValue }> = [];
    const tools: ToolCallApi = {
        async call(_instance, toolName, input): Promise<JsonValue> {
            received.push({ input, toolName });
            if (toolName === "bash_run" || toolName === "task_input") {
                return {
                    cursor: "tc3_next",
                    stdout: "building...",
                    task: { id: "process-1", pty: false, status: "running" },
                    termination: "running",
                    waitMs: (input as Record<string, JsonValue>).waitMs ?? 10_000,
                    waitReason: "timeout",
                };
            }
            return { hasValue: true, logs: [], meta: {}, mode: "eval", value: "ok" };
        },
    };
    const endpoint = new McpEndpoint({
        context: {
            async resolve() {
                return {
                    autoRemote: false,
                    createdAt: "2026-01-01T00:00:00.000Z",
                    ctxId: "ctx-1",
                    environments: [],
                    expiresAt: "2026-01-02T00:00:00.000Z",
                    instance: "alpha",
                    lastAccessedAt: "2026-01-01T00:00:00.000Z",
                    principal: "tester",
                    status: "active",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                    workspace: "/repo",
                };
            },
        },
        contextMode,
        instanceName: "alpha",
        ...(maxSyncWaitMs === undefined ? {} : { maxSyncWaitMs }),
        toolSource: {
            get: (_instance, toolName) => {
                const definition = baseTools.find((tool) => tool.name === toolName);
                return definition === undefined ? undefined : { definition, scope: "alpha" };
            },
            list: () => baseTools.map((definition) => ({ definition, scope: "alpha" })),
            revision: () => "1",
        },
        tools: runtime ?? tools,
    });
    return { endpoint, received };
}

test("resolveMcpMaxSyncWaitMs applies 45s default to lightweight modes and honors overrides", () => {
    assert.equal(
        resolveMcpMaxSyncWaitMs("stateless", undefined, {}),
        DEFAULT_LIGHTWEIGHT_MAX_SYNC_WAIT_MS,
    );
    assert.equal(
        resolveMcpMaxSyncWaitMs("explicit", undefined, {}),
        DEFAULT_LIGHTWEIGHT_MAX_SYNC_WAIT_MS,
    );
    assert.equal(
        resolveMcpMaxSyncWaitMs("agy-session", undefined, {}),
        DEFAULT_LIGHTWEIGHT_MAX_SYNC_WAIT_MS,
    );
    assert.equal(resolveMcpMaxSyncWaitMs("openai-session", undefined, {}), undefined);

    assert.equal(
        resolveMcpMaxSyncWaitMs("stateless", undefined, { DEVSHELL_MCP_MAX_SYNC_WAIT_MS: "30000" }),
        30_000,
    );
    assert.equal(
        resolveMcpMaxSyncWaitMs("stateless", undefined, { DEVSHELL_MCP_MAX_SYNC_WAIT_MS: "0" }),
        undefined,
    );
    assert.equal(resolveMcpMaxSyncWaitMs("openai-session", 40_000, {}), 40_000);
    assert.equal(resolveMcpMaxSyncWaitMs("stateless", 0, {}), undefined);
});

test("stateless MCP endpoint caps bash_run, task_input, and code_eval waits and annotates clamped running results", async () => {
    const { endpoint, received } = createEndpoint("stateless");
    const callContext = { principal: "tester", requestId: "req-1" };

    const bashResult = (await endpoint.callTool(
        "bash_run",
        { command: "cargo build", cwd: "/repo", waitMs: 120_000 },
        callContext,
    )) as Record<string, JsonValue>;
    assert.equal((received[0]!.input as Record<string, JsonValue>).waitMs, 45_000);
    assert.ok(
        Array.isArray(bashResult.comment) &&
            bashResult.comment.some((line) => typeof line === "string" && line.includes("45000ms")),
    );

    await endpoint.callTool(
        "task_input",
        { task: "process-1", untilExit: true, waitMs: 180_000 },
        callContext,
    );
    assert.equal((received[1]!.input as Record<string, JsonValue>).waitMs, 45_000);

    await endpoint.callTool(
        "code_eval",
        { source: "1+1", timeoutMs: 120_000, workspace: "/repo" },
        callContext,
    );
    assert.equal((received[2]!.input as Record<string, JsonValue>).timeoutMs, 45_000);

    // describe mode should not have timeoutMs injected.
    await endpoint.callTool("code_eval", { describe: "" }, callContext);
    assert.equal((received[3]!.input as Record<string, JsonValue>).timeoutMs, undefined);
});

test("explicit MCP endpoint caps sub-handoff waits while preserving durable Wait handoff calls", async () => {
    const { endpoint, received } = createEndpoint("explicit");
    const callContext = { principal: "tester", requestId: "req-2" };

    await endpoint.callTool(
        "bash_run",
        { command: "cargo build", ctxId: "ctx-1", waitMs: 120_000 },
        callContext,
    );
    assert.equal((received[0]!.input as Record<string, JsonValue>).waitMs, 45_000);

    await endpoint.callTool(
        "bash_run",
        { command: "long build", ctxId: "ctx-1", waitMs: 360_000 },
        callContext,
    );
    assert.equal((received[1]!.input as Record<string, JsonValue>).waitMs, 360_000);

    await endpoint.callTool(
        "task_input",
        { ctxId: "ctx-1", task: "process-1", waitMs: 110_000 },
        callContext,
    );
    assert.equal((received[2]!.input as Record<string, JsonValue>).waitMs, 45_000);

    await endpoint.callTool(
        "task_input",
        { ctxId: "ctx-1", task: "process-1", untilExit: true, waitMs: 120_000 },
        callContext,
    );
    assert.equal((received[3]!.input as Record<string, JsonValue>).waitMs, 120_000);
});

test("MCP spends one deadline across the scheduler queue and execution", async (t) => {
    const h = await round4Target({ maxRunning: 1 }, "alpha");
    const release = barrier();
    t.after(async () => {
        release.resolve();
        await h.close();
    });
    const blocker = h.scheduler
        .reserve({
            callId: "blocker",
            instanceName: h.instanceName,
            source: "mcp",
            toolName: "bash_run",
        })
        .run(() => release.promise);
    const waits: JsonValue[] = [];
    h.runtime.hooks.registerExecute("bash_run", async (_id, input) => {
        const waitMs = (input as Record<string, JsonValue>).waitMs!;
        waits.push(waitMs);
        return { waitMs, termination: "running", waitReason: "timeout" };
    });
    const queued = [barrier(), barrier()];
    const reserve = h.scheduler.reserve.bind(h.scheduler);
    let index = 0;
    t.mock.method(h.scheduler, "reserve", (...args: Parameters<typeof reserve>) => {
        const reservation = reserve(...args);
        return {
            release: reservation.release,
            run<T>(work: () => Promise<T>) {
                const pending = reservation.run(work);
                queued[index++]!.resolve();
                return pending;
            },
        };
    });
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const call = (cap: number) =>
        createEndpoint("stateless", cap, h.runtime.api).endpoint.callTool(
            "bash_run",
            { command: "build", cwd: "/repo", waitMs: 900 },
            { principal: "tester" },
        );
    const expired = assert.rejects(call(100), { code: runtimeErrorCodes.toolQueueTimeout });
    await queued[0]!.promise;
    const waiting = call(450);
    await queued[1]!.promise;
    t.mock.timers.tick(240);
    await expired;
    release.resolve();
    await blocker;
    const result = await waiting;
    assert.deepEqual(waits, [210]);
    assert.match(JSON.stringify(result), /capped at 210ms/u);
});
