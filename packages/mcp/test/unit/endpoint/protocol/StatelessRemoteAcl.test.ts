import assert from "node:assert/strict";
import test from "node:test";

import {
    createToolCallRuntime,
    statelessMcpContextId,
    type JsonValue,
    type ToolDefinition,
} from "@portable-devshell/shared";

import { McpEndpoint } from "../../../../src/protocol/Endpoint.js";
import { TestToolSource } from "../../../support/ToolSource.js";

const bashTool: ToolDefinition = {
    description: "Run shell command.",
    group: "bash",
    inputSchema: {
        additionalProperties: false,
        properties: {
            command: { type: "string" },
            cwd: { type: "string" },
        },
        required: ["command"],
        type: "object",
    },
    name: "bash_run",
    outputSchema: { type: "object" },
    requiredCapabilities: ["execute"],
};

const codeEvalTool: ToolDefinition = {
    description: "Run JS Code Mode.",
    group: "code",
    inputSchema: {
        additionalProperties: false,
        properties: {
            describe: { type: "string" },
            source: { type: "string" },
        },
        type: "object",
    },
    name: "code_eval",
    outputSchema: { type: "object" },
    requiredCapabilities: [],
};

test("stateless MCP endpoint supports ACL-governed remote instance routing", async () => {
    const dispatched: Array<{
        ctxId?: string;
        instance: string;
        payload: JsonValue;
        toolName: string;
    }> = [];
    const runtime = createToolCallRuntime({
        resolveTarget: (instance) => ({
            dispatch: async (request) => {
                dispatched.push({
                    ...(request.value.context.ctxId === undefined
                        ? {}
                        : { ctxId: request.value.context.ctxId }),
                    instance,
                    payload: request.value.payload,
                    toolName: request.value.toolName,
                });
                return { exitCode: 0, stdout: `ran on ${instance}\n` };
            },
        }),
    });
    const toolSource = new TestToolSource();
    toolSource.register("entry-local", [bashTool, codeEvalTool]);

    let acl: readonly string[] = ["remote-a"];
    const endpoint = new McpEndpoint({
        appEnabled: false,
        context: {
            async resolve() {
                throw new Error("stateless must not resolve Context");
            },
        },
        contextMode: "stateless",
        instanceName: "entry-local",
        instanceRoutingEnabled: () => acl.length > 0,
        remoteAcl: () => acl,
        toolSource,
        tools: runtime.api,
    });

    try {
        const listed = endpoint.listTools();
        assert.deepEqual(
            listed.map((tool) => tool.name),
            ["bash_run", "code_eval"],
        );
        const bashProps = (
            listed[0]!.inputSchema as { properties?: Record<string, unknown> }
        ).properties!;
        assert.notEqual(bashProps.instance, undefined);
        assert.notEqual(bashProps.cwd, undefined);

        const codeEvalProps = (
            listed[1]!.inputSchema as { properties?: Record<string, unknown> }
        ).properties!;
        assert.notEqual(codeEvalProps.workspace, undefined);
        assert.equal(codeEvalProps.ctxId, undefined);
        assert.equal(codeEvalProps.instance, undefined);
        assert.match(listed[1]!.description ?? "", /stateless `workspace`/u);

        // Allowed remote target dispatches cleanly in stateless mode.
        const ok = await endpoint.callTool(
            "bash_run",
            { command: "uname -a", cwd: "/srv/app", instance: "remote-a" },
            { principal: "local", requestId: "req-1" },
        );
        assert.deepEqual(ok, { exitCode: 0, stdout: "ran on remote-a\n" });
        assert.deepEqual(dispatched, [
            {
                ctxId: statelessMcpContextId,
                instance: "remote-a",
                payload: { command: "uname -a", cwd: "/srv/app" },
                toolName: "bash_run",
            },
        ]);

        // Disallowed remote target is rejected before reaching Worker.
        await assert.rejects(
            endpoint.callTool(
                "bash_run",
                { command: "id", cwd: "/tmp", instance: "remote-secret" },
                { principal: "local", requestId: "req-2" },
            ),
            { code: "control.invalidTarget" },
        );
        assert.equal(dispatched.length, 1);

        // Emptying ACL hides `instance` from stateless schema and rejects routing.
        acl = [];
        const lockedProps = (
            endpoint.listTools()[0]!.inputSchema as {
                properties?: Record<string, unknown>;
            }
        ).properties!;
        assert.equal(lockedProps.instance, undefined);
        await assert.rejects(
            endpoint.callTool(
                "bash_run",
                { command: "id", cwd: "/tmp", instance: "remote-a" },
                { principal: "local", requestId: "req-3" },
            ),
            { code: "control.invalidTarget" },
        );
    } finally {
        runtime.close();
    }
});

test("explicit MCP endpoint omits outer instance routing field on code_eval and enforces ACL", async () => {
    const toolSource = new TestToolSource();
    toolSource.register("entry-local", [bashTool, codeEvalTool]);
    const runtime = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async () => ({ ok: true }),
        }),
    });

    const endpoint = new McpEndpoint({
        appEnabled: false,
        context: {
            async resolve(input) {
                return {
                    createdAt: "2026-01-01T00:00:00.000Z",
                    ctxId: input.ctxId ?? "ctx-1",
                    environments: [{ instance: "entry-local", workspace: "/repo" }],
                    expiresAt: "2026-12-31T00:00:00.000Z",
                    lastAccessedAt: "2026-01-01T00:00:00.000Z",
                    principal: input.principal,
                    status: "active",
                };
            },
        },
        contextMode: "explicit",
        instanceName: "entry-local",
        instanceRoutingEnabled: true,
        remoteAcl: ["remote-a"],
        toolSource,
        tools: runtime.api,
    });

    try {
        const tools = endpoint.listTools();
        const bashProps = (
            tools.find((t) => t.name === "bash_run")!.inputSchema as {
                properties?: Record<string, unknown>;
            }
        ).properties!;
        const codeProps = (
            tools.find((t) => t.name === "code_eval")!.inputSchema as {
                properties?: Record<string, unknown>;
            }
        ).properties!;
        assert.notEqual(bashProps.instance, undefined);
        assert.equal(codeProps.instance, undefined);

        await assert.rejects(
            endpoint.callTool(
                "bash_run",
                { command: "id", ctxId: "ctx-1", instance: "blocked-box" },
                { principal: "local", requestId: "req-1" },
            ),
            { code: "control.invalidTarget" },
        );
    } finally {
        runtime.close();
    }
});
