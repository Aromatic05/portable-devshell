import assert from "node:assert/strict";
import test from "node:test";
import type { JsonValue } from "@portable-devshell/shared";

import {
    ExplicitMcpClient,
    ExplicitMcpShim,
    UpstreamMcpRpcError,
    extractContextIdFromToolResult,
    parseMcpBridgeCliArgs,
    startExplicitMcpShimHttp,
    type ExplicitMcpClientLike,
    type UpstreamMcpCallResult,
    type UpstreamMcpTool,
} from "../../src/provider/mcp/index.ts";

function fakeUpstreamTools(): UpstreamMcpTool[] {
    return [
        {
            description: "Initialize context",
            inputSchema: {
                properties: {
                    ctxId: { type: "string" },
                    workspace: { type: "string" },
                },
                required: ["workspace"],
                type: "object",
            },
            name: "environ_info",
        },
        {
            description: "Attach or mask remote instances",
            inputSchema: {
                properties: {
                    command: { type: "string" },
                    ctxId: { type: "string" },
                    handle: { type: "string" },
                },
                required: ["command", "ctxId"],
                type: "object",
            },
            name: "environ_remote",
        },
        {
            description: "Run bash command",
            inputSchema: {
                properties: {
                    command: { type: "string" },
                    ctxId: { type: "string" },
                    instance: { type: "string" },
                },
                required: ["command", "ctxId"],
                type: "object",
            },
            name: "bash_run",
        },
        {
            description: "Read files",
            inputSchema: {
                properties: {
                    ctxId: { type: "string" },
                    files: { type: "array" },
                    instance: { type: "string" },
                },
                required: ["ctxId", "files"],
                type: "object",
            },
            name: "file_read",
        },
        {
            description: "Run QuickJS Code Mode",
            inputSchema: {
                properties: {
                    ctxId: { type: "string" },
                    describe: { type: "string" },
                    source: { type: "string" },
                },
                required: ["ctxId"],
                type: "object",
            },
            name: "code_eval",
        },
        {
            description: "View image artifact",
            inputSchema: {
                properties: { ctxId: { type: "string" }, path: { type: "string" } },
                required: ["ctxId", "path"],
                type: "object",
            },
            name: "artifact_viewImage",
        },
    ];
}

test("ExplicitMcpShim initializes ctxId silently, hides environ_info/ctxId, and toggles code_eval & remote", async () => {
    const calls: Array<{ args: Record<string, JsonValue>; name: string }> = [];
    const client: ExplicitMcpClientLike = {
        async initialize() {},
        async listTools() {
            return fakeUpstreamTools();
        },
        async callTool(name, args) {
            calls.push({ args, name });
            if (name === "environ_info") {
                return {
                    content: [{ text: "ctxId=ctx-alpha", type: "text" }],
                };
            }
            return {
                content: [{ text: `ran:${name}:${String(args.ctxId)}`, type: "text" }],
            };
        },
    };

    const localShim = await ExplicitMcpShim.create({
        client,
        codeMode: false,
        remoteManagement: false,
        workspace: "/work/local",
    });
    assert.equal(localShim.ctxId, "ctx-alpha");
    assert.deepEqual(
        (await localShim.listProjectedTools()).map((tool) => tool.name),
        ["bash_run", "file_read"],
    );
    const localBashProps = (
        (await localShim.listProjectedTools())[0]!.inputSchema as {
            properties?: Record<string, unknown>;
            required?: string[];
        }
    );
    assert.equal(localBashProps.properties?.ctxId, undefined);
    assert.equal(localBashProps.properties?.instance, undefined);
    assert.deepEqual(localBashProps.required, ["command"]);

    const bashResult = await localShim.callProjectedTool("bash_run", {
        command: "pwd",
        ctxId: "spoofed",
        instance: "ignored-in-local-mode",
    });
    assert.equal(bashResult.content[0]?.text, "ran:bash_run:ctx-alpha");
    assert.deepEqual(calls.at(-1), {
        args: { command: "pwd", ctxId: "ctx-alpha" },
        name: "bash_run",
    });

    await assert.rejects(
        () => localShim.callProjectedTool("code_eval", { source: "1+1" }),
        /Unknown tool: code_eval/u,
    );

    const fullShim = await ExplicitMcpShim.create({
        client,
        codeMode: true,
        remoteManagement: true,
        workspace: "/work/local",
    });
    assert.deepEqual(
        (await fullShim.listProjectedTools()).map((tool) => tool.name),
        ["environ_remote", "bash_run", "file_read", "code_eval"],
    );
    const fullBashProps = (
        (await fullShim.listProjectedTools()).find((t) => t.name === "bash_run")!
            .inputSchema as { properties?: Record<string, unknown> }
    ).properties!;
    assert.ok(fullBashProps.instance !== undefined);
    assert.equal(fullBashProps.ctxId, undefined);

    await fullShim.callProjectedTool("bash_run", {
        command: "hostname",
        instance: "remote-1",
    });
    assert.deepEqual(calls.at(-1), {
        args: { command: "hostname", ctxId: "ctx-alpha", instance: "remote-1" },
        name: "bash_run",
    });
});

test("ExplicitMcpShim auto-renews expired ctxId once and serves MCP over HTTP", async () => {
    let contextSeq = 0;
    const calls: Array<{ args: Record<string, JsonValue>; name: string }> = [];
    const client: ExplicitMcpClientLike = {
        async initialize() {},
        async listTools() {
            return fakeUpstreamTools();
        },
        async callTool(name, args) {
            calls.push({ args, name });
            if (name === "environ_info") {
                contextSeq += 1;
                return {
                    content: [{ text: `ctxId=ctx-${contextSeq}`, type: "text" }],
                };
            }
            if (args.ctxId === "ctx-1") {
                throw new UpstreamMcpRpcError(-32602, "Context expired", {
                    code: "mcp.contextExpired",
                });
            }
            return {
                content: [{ text: `ok:${String(args.ctxId)}`, type: "text" }],
            };
        },
    };

    const shim = await ExplicitMcpShim.create({
        client,
        codeMode: true,
        workspace: "/work/renew",
    });
    const http = await startExplicitMcpShimHttp(shim);
    try {
        const downstream = new ExplicitMcpClient({ url: http.url });
        const listed = await downstream.listTools();
        assert.deepEqual(
            listed.map((tool) => tool.name),
            ["bash_run", "file_read", "code_eval"],
        );
        assert.ok(
            listed.every(
                (tool) =>
                    !("outputSchema" in (tool as unknown as Record<string, unknown>)),
            ),
        );

        const called = await downstream.callTool("code_eval", {
            source: "1+1",
        });
        assert.equal(called.content[0]?.text, "ok:ctx-2");
        assert.equal(called.structuredContent, undefined);
        assert.equal(shim.ctxId, "ctx-2");
    } finally {
        await http.close();
    }
});

test("extractContextIdFromToolResult handles lightweight text and JSON formats, and CLI parses flags", () => {
    const textResult: UpstreamMcpCallResult = {
        content: [{ text: "comment:\nready\nctxId=ctx_light_1", type: "text" }],
    };
    assert.equal(extractContextIdFromToolResult(textResult), "ctx_light_1");

    const jsonResult: UpstreamMcpCallResult = {
        content: [{ text: '{"ctxId":"ctx_json_2"}', type: "text" }],
    };
    assert.equal(extractContextIdFromToolResult(jsonResult), "ctx_json_2");

    const parsed = parseMcpBridgeCliArgs([
        "--transport",
        "http",
        "--url",
        "https://remote.example/prod/mcp/explicit",
        "--token",
        "secret-tok",
        "--workspace",
        "/srv/app",
        "--code-mode",
        "--remote",
        "--port",
        "9090",
    ]);
    assert.equal(parsed.transport, "http");
    assert.equal(parsed.url, "https://remote.example/prod/mcp/explicit");
    assert.equal(parsed.token, "secret-tok");
    assert.equal(parsed.workspace, "/srv/app");
    assert.equal(parsed.codeMode, true);
    assert.equal(parsed.remoteManagement, true);
    assert.equal(parsed.port, 9090);
});
