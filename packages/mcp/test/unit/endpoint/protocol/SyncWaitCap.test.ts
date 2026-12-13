import assert from "node:assert/strict";
import test from "node:test";

import type { JsonValue, ToolCallApi, ToolDefinition } from "@portable-devshell/shared";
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
                return definition === undefined
                    ? undefined
                    : { definition, scope: "alpha" };
            },
            list: () => baseTools.map((definition) => ({ definition, scope: "alpha" })),
            revision: () => "1",
        },
        tools,
    });
    return { endpoint, received };
}

test("resolveMcpMaxSyncWaitMs applies 45s default to lightweight modes and honors overrides", () => {
    assert.equal(resolveMcpMaxSyncWaitMs("stateless", undefined, {}), DEFAULT_LIGHTWEIGHT_MAX_SYNC_WAIT_MS);
    assert.equal(resolveMcpMaxSyncWaitMs("explicit", undefined, {}), DEFAULT_LIGHTWEIGHT_MAX_SYNC_WAIT_MS);
    assert.equal(resolveMcpMaxSyncWaitMs("agy-session", undefined, {}), DEFAULT_LIGHTWEIGHT_MAX_SYNC_WAIT_MS);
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
            bashResult.comment.some(
                (line) => typeof line === "string" && line.includes("45000ms"),
            ),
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
