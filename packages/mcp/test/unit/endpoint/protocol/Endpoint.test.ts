import { asInstanceName } from "@portable-devshell/shared";
import type { ContextRecord, ContextTransport, ToolCallApi } from "@portable-devshell/shared";
import { contextToolDefinitions } from "../../../../../control/src/context/tool/Definition.ts";
import type { ToolCallHookValue } from "@portable-devshell/shared";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { requireTcpPort } from "../../../../../../test/TestHttpSupport.ts";
import { parseMcpHttpResponse } from "../../../TestMcpHttpResponse.ts";

import { attachToolCallErrorPayload, createRemoteError } from "@portable-devshell/shared";

import {
    McpEndpointBinding,
    McpExtensionRegistry,
    McpNativeToolResult,
    createMcpAppMcpExtension,
    mcpAppLegacyResourceUris,
    mcpAppResourceMeta,
    mcpAppResourceUri,
    mcpAppInteractionResourceUri,
    mcpAppInteractionStableResourceUri,
    mcpAppToolCallResourceUri,
    mcpAppStableResourceUri,
} from "@portable-devshell/mcp/testing";
import { createTestMcpEndpoint } from "../../../ContextRuntime.ts";
import { TestToolSource } from "../../../support/ToolSource.ts";

const fixturesDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../../../fixtures");

const modernProtocolVersion = "2026-07-28";

function modernEnvelope(): Record<string, JsonValue> {
    return {
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": {
            name: "portable-devshell-test-client",
            version: "0.0.0",
        },
        "io.modelcontextprotocol/protocolVersion": modernProtocolVersion,
    };
}

function discoverRequest(): JsonValue {
    return {
        id: "req-discover",
        jsonrpc: "2.0",
        method: "server/discover",
        params: { _meta: modernEnvelope() },
    };
}

type JsonValue = boolean | number | null | string | JsonValue[] | { [key: string]: JsonValue };

type CommandResult = {
    exitCode: number | null;
    stderr: string;
    stdout: string;
} & Record<string, JsonValue>;

function structuredResult<T>(result: JsonValue | McpNativeToolResult): T {
    return (result instanceof McpNativeToolResult ? result.structuredContent : result) as T;
}

interface ToolDefinition {
    group: string;
    requiredCapabilities: readonly ("read" | "write" | "execute" | "manage")[];
    description: string;
    inputSchema: JsonValue;
    name: string;
    outputSchema: JsonValue;
}

test("server/discover negotiates the modern wire over HTTP", async () => {
    const binding = createBinding(createWorkerHarness(), {
        serverVersion: "9.8.7",
    });
    const server = await createBindingServer(binding);

    try {
        const response = await postJson(server.url, discoverRequest());

        assert.equal(response.status, 200);
        assert.deepEqual(response.body.result?.supportedVersions, [modernProtocolVersion]);
        assert.equal(
            response.body.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.name,
            "portable-devshell-mcp",
        );
        assert.equal(
            response.body.result?._meta?.["io.modelcontextprotocol/serverInfo"]?.version,
            "9.8.7",
        );
        assert.equal(response.headers.get("mcp-session-id"), null);
    } finally {
        await server.close();
    }
});

test("a real SDK v2 client negotiates the modern wire and drives tools/list and tools/call", async () => {
    const harness = createWorkerHarness();
    const binding = createBinding(harness);
    const server = await createBindingServer(binding);
    const client = new Client(
        { name: "portable-devshell-real-client", version: "0.0.0" },
        { versionNegotiation: { mode: "auto" } },
    );

    try {
        await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));

        const listed = await client.listTools();
        assert.equal(
            listed.tools.some((tool) => tool.name === "bash_run"),
            true,
        );

        const environment = await client.callTool({
            arguments: { workspace: "/workspace" },
            name: "environ_info",
        });
        const ctxId = extractContextId(environment);
        assert.equal(typeof ctxId, "string");

        const called = await client.callTool({
            arguments: { command: "pwd", ctxId },
            name: "bash_run",
        });
        assert.equal(called.isError, false);
        assert.equal(called.structuredContent, undefined);
        const calledText = (called.content as Array<{ text?: string }>)[0]?.text ?? "";
        assert.match(calledText, /exitCode=0/u);
        assert.match(calledText, /stdout:\n\/workspace/u);
        assert.equal(harness.calls.length, 1);
        assert.equal(harness.calls[0]?.toolName, "bash_run");
        assert.equal(harness.calls[0]?.ctxId, ctxId);
    } finally {
        await client.close();
        await server.close();
    }
});

test("tool descriptors advertise endpoint authentication schemes on openai-session and omit them in lightweight mode", () => {
    const harness = createWorkerHarness();
    const base = {
        contextMode: "openai-session" as const,
        instanceName: "demo",
        context: harness.context,
        tools: harness.tools,
        toolSource: harness.toolRegistry,
    };

    const noauth = createTestMcpEndpoint(base)
        .listTools()
        .find((tool) => tool.name === "bash_run");
    assert.deepEqual(noauth?.securitySchemes, [{ type: "noauth" }]);
    assert.deepEqual((noauth?._meta as { securitySchemes?: JsonValue })?.securitySchemes, [
        { type: "noauth" },
    ]);

    const lightweight = createTestMcpEndpoint({
        ...base,
        contextMode: "explicit",
    })
        .listTools()
        .find((tool) => tool.name === "bash_run");
    assert.equal(lightweight?.securitySchemes, undefined);
    assert.equal(lightweight?._meta, undefined);
    assert.equal(lightweight?.outputSchema, undefined);

    const oauth = createTestMcpEndpoint({
        ...base,
        auth: {
            enabled: true,
            oauth2: {
                requiredScopes: ["repo:read", "repo:write"],
                resourceName: "portable-devshell",
            },
            provider: "oauth2",
        },
    })
        .listTools()
        .find((tool) => tool.name === "bash_run");
    const oauthSchemes = [{ type: "oauth2", scopes: ["repo:read", "repo:write"] }];
    assert.deepEqual(oauth?.securitySchemes, oauthSchemes);
    assert.deepEqual(
        (oauth?._meta as { securitySchemes?: JsonValue })?.securitySchemes,
        oauthSchemes,
    );

    const token = createTestMcpEndpoint({
        ...base,
        auth: {
            enabled: true,
            provider: "token",
            token: "0123456789abcdef0123456789abcdef",
        },
    })
        .listTools()
        .find((tool) => tool.name === "bash_run");
    assert.equal(token?.securitySchemes, undefined);
    assert.equal(
        (token?._meta as { securitySchemes?: JsonValue } | undefined)?.securitySchemes,
        undefined,
    );
});

test("bash_run does not render a Workspace App", () => {
    const harness = createWorkerHarness({
        tools: [
            {
                description: "Run one process task",
                group: "bash",
                inputSchema: { type: "object" },
                name: "bash_run",
                outputSchema: { type: "object" },
                requiredCapabilities: [],
            },
        ],
    });
    const tool = createTestMcpEndpoint({
        instanceName: "demo",
        context: harness.context,
        tools: harness.tools,
        toolSource: harness.toolRegistry,
    })
        .listTools()
        .find((entry) => entry.name === "bash_run");
    const meta = tool?._meta as Record<string, JsonValue> | undefined;

    assert.equal(meta?.["openai/outputTemplate"], undefined);
    assert.equal(meta?.["openai/widgetAccessible"], undefined);
    assert.equal(meta?.["ui/resourceUri"], undefined);
    assert.equal((meta?.ui as { resourceUri?: string } | undefined)?.resourceUri, undefined);
    assert.equal(meta?.["openai/toolInvocation/invoking"], undefined);
});

test("MCP endpoint serves App resources and environment presentation from a generic Extension contribution", async () => {
    const extensions = new McpExtensionRegistry([
        {
            id: "example",
            presentation: {
                bootstrap: "environment",
                resourceUri: "ui://example/app-v2.html",
            },
            resources: [
                {
                    aliases: ["ui://example/app.html"],
                    app: true,
                    mimeType: "text/html;profile=mcp-app",
                    name: "Example App",
                    read: () => ({
                        _meta: { source: "example" },
                        text: "<html>example</html>",
                    }),
                    uri: "ui://example/app-v2.html",
                },
            ],
        },
    ]);
    const harness = createWorkerHarness();
    const binding = new McpEndpointBinding(
        createTestMcpEndpoint({
            extensions,
            contextMode: "openai-session",
            instanceName: "demo",
            context: harness.context,
            tools: harness.tools,
            toolSource: harness.toolRegistry,
        }),
    );
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        assert.deepEqual(
            session.initializeResult?.capabilities?.extensions?.["io.modelcontextprotocol/ui"],
            {},
        );
        const tools = await postJson(
            server.url,
            await readFixture("mcp-tools-list.json"),
            session.headers,
        );
        const environment = (
            tools.body.result?.tools as
                Array<{ _meta?: Record<string, JsonValue>; name?: string }> | undefined
        )?.find((tool) => tool.name === "environ_info");
        assert.equal(environment?._meta?.["openai/outputTemplate"], "ui://example/app-v2.html");

        const listed = await postJson(
            server.url,
            {
                id: "req-generic-resource-list",
                jsonrpc: "2.0",
                method: "resources/list",
                params: {},
            },
            session.headers,
        );
        assert.deepEqual(listed.body.result?.resources, [
            {
                mimeType: "text/html;profile=mcp-app",
                name: "Example App",
                uri: "ui://example/app-v2.html",
            },
        ]);

        const read = await postJson(
            server.url,
            {
                id: "req-generic-resource-read",
                jsonrpc: "2.0",
                method: "resources/read",
                params: { uri: "ui://example/app.html" },
            },
            session.headers,
        );
        assert.deepEqual(read.body.result?.contents, [
            {
                _meta: { source: "example" },
                mimeType: "text/html;profile=mcp-app",
                text: "<html>example</html>",
                uri: "ui://example/app.html",
            },
        ]);
    } finally {
        await server.close();
    }
});

test("Workspace MCP App renders from a versioned URI while keeping the stable reader alias", async () => {
    const binding = createBinding(createWorkerHarness(), {
        mcpApp: true,
    });
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        assert.deepEqual(
            session.initializeResult?.capabilities?.extensions?.["io.modelcontextprotocol/ui"],
            {},
        );
        const listed = await postJson(
            server.url,
            {
                id: "req-resources-list",
                jsonrpc: "2.0",
                method: "resources/list",
                params: {},
            },
            session.headers,
        );
        assert.equal(listed.status, 200);
        assert.deepEqual(
            listed.body.result?.resources?.map((resource: { mimeType?: string; uri?: string }) => ({
                mimeType: resource.mimeType,
                uri: resource.uri,
            })),
            [
                {
                    mimeType: "text/html;profile=mcp-app",
                    uri: mcpAppResourceUri,
                },
                {
                    mimeType: "text/html;profile=mcp-app",
                    uri: mcpAppInteractionResourceUri,
                },
                {
                    mimeType: "text/html;profile=mcp-app",
                    uri: mcpAppToolCallResourceUri,
                },
            ],
        );
        assert.notEqual(mcpAppResourceUri, mcpAppStableResourceUri);
        assert.notEqual(mcpAppInteractionResourceUri, mcpAppResourceUri);
        const inline = await postJson(
            server.url,
            {
                id: "req-interaction-resource",
                jsonrpc: "2.0",
                method: "resources/read",
                params: { uri: mcpAppInteractionStableResourceUri },
            },
            session.headers,
        );
        assert.equal(inline.status, 200);
        assert.deepEqual(inline.body.result?.contents?.[0]?._meta?.["openai/ui"], {
            availableDisplayModes: ["inline"],
        });
        assert.match(
            inline.body.result?.contents?.[0]?.text ?? "",
            /data-mcpapp-view="interaction"/u,
        );

        const read = await postJson(
            server.url,
            {
                id: "req-resource-read",
                jsonrpc: "2.0",
                method: "resources/read",
                params: { uri: mcpAppStableResourceUri },
            },
            session.headers,
        );
        assert.equal(read.status, 200);
        assert.equal(read.body.result?.contents?.[0]?.mimeType, "text/html;profile=mcp-app");
        assert.equal(read.body.result?.contents?.[0]?.uri, mcpAppStableResourceUri);
        assert.deepEqual(read.body.result?.contents?.[0]?._meta, mcpAppResourceMeta);
        assert.equal(mcpAppLegacyResourceUris.length, 6);
        for (const [index, uri] of mcpAppLegacyResourceUris.entries()) {
            const legacy = await postJson(
                server.url,
                {
                    id: `req-resource-read-legacy-${index}`,
                    jsonrpc: "2.0",
                    method: "resources/read",
                    params: { uri },
                },
                session.headers,
            );
            assert.equal(legacy.status, 200);
            assert.equal(legacy.body.result?.contents?.[0]?.uri, uri);
            assert.equal(
                legacy.body.result?.contents?.[0]?.text,
                read.body.result?.contents?.[0]?.text,
            );
            assert.deepEqual(legacy.body.result?.contents?.[0]?._meta, mcpAppResourceMeta);
        }
    } finally {
        await server.close();
    }
});

test("Workspace MCP App uses the configured public origin as its ChatGPT component domain", async () => {
    const binding = createBinding(createWorkerHarness(), {
        publicBaseUrl: "https://devshell.example.com/prefix",
        mcpApp: true,
    });
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const read = await postJson(
            server.url,
            {
                id: "req-resource-domain",
                jsonrpc: "2.0",
                method: "resources/read",
                params: { uri: mcpAppResourceUri },
            },
            session.headers,
        );
        assert.equal(read.status, 200);
        assert.deepEqual(read.body.result?.contents?.[0]?._meta, {
            ...mcpAppResourceMeta,
            ui: {
                ...mcpAppResourceMeta.ui,
                csp: {
                    connectDomains: ["https://devshell.example.com"],
                    resourceDomains: ["https://devshell.example.com"],
                },
                domain: "https://devshell.example.com",
            },
            "openai/widgetCSP": {
                connect_domains: ["https://devshell.example.com"],
                resource_domains: ["https://devshell.example.com"],
            },
            "openai/widgetDomain": "https://devshell.example.com",
        });
        const html = read.body.result?.contents?.[0]?.text ?? "";
        assert.ok(html.includes("https://devshell.example.com/prefix/mcpapp/assets/"));
        assert.equal(html.includes("<script>"), false);
    } finally {
        await server.close();
    }
});

test("Workspace MCP App does not advertise a wildcard listener as its component domain", async () => {
    for (const publicBaseUrl of ["http://0.0.0.0:17890", "http://[::]:17890"]) {
        const binding = createBinding(createWorkerHarness(), {
            publicBaseUrl,
            mcpApp: true,
        });
        const server = await createBindingServer(binding);
        try {
            const session = await initialize(server.url);
            const read = await postJson(
                server.url,
                {
                    id: `req-resource-wildcard-${publicBaseUrl}`,
                    jsonrpc: "2.0",
                    method: "resources/read",
                    params: { uri: mcpAppResourceUri },
                },
                session.headers,
            );
            assert.equal(read.status, 200);
            assert.deepEqual(read.body.result?.contents?.[0]?._meta, mcpAppResourceMeta);
        } finally {
            await server.close();
        }
    }
});

test("modern endpoint serves each request from its envelope without sessions", async () => {
    const harness = createWorkerHarness();
    const binding = createBinding(harness);
    const server = await createBindingServer(binding);

    try {
        const staleHeaders = { "mcp-session-id": "stale-session" };
        const discoverResponse = await postJson(server.url, discoverRequest(), staleHeaders);
        assert.equal(discoverResponse.status, 200);
        assert.equal(discoverResponse.headers.get("mcp-session-id"), null);

        const listResponse = await postJson(
            server.url,
            {
                id: "req-modern-tools-list",
                jsonrpc: "2.0",
                method: "tools/list",
                params: {},
            },
            staleHeaders,
        );
        assert.equal(listResponse.status, 200);
        assert.ok(Array.isArray(listResponse.body.result?.tools));

        assert.deepEqual(
            harness.events.map((event) => event.type),
            [],
        );
    } finally {
        await server.close();
    }
});

test("tools/list exposes the fixed worker catalog without group or capability filtering", async () => {
    const binding = createBinding();
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const response = await postJson(
            server.url,
            await readFixture("mcp-tools-list.json"),
            session.headers,
        );

        assert.equal(response.status, 200);
        const listedTools = response.body.result?.tools ?? [];
        const names = listedTools.map((tool: { name: string }) => tool.name);
        assert.equal(names.includes("bash_run"), true);
        assert.equal(names.includes("file_logs"), true);
        assert.equal(names.includes("workspace_goal"), false);
        const bashTool = listedTools.find((tool: { name: string }) => tool.name === "bash_run") as
            | {
                  _meta?: { securitySchemes?: unknown };
                  outputSchema?: unknown;
                  securitySchemes?: unknown;
              }
            | undefined;
        assert.equal(bashTool?.securitySchemes, undefined);
        assert.equal(bashTool?._meta, undefined);
        assert.equal(bashTool?.outputSchema, undefined);
    } finally {
        await server.close();
    }
});

test("stateless tools/list preserves bash lifecycle guidance without advertising the model CLI", async () => {
    const description =
        "Do not background long-lived services with '&' (process groups are cleaned up on shell exit); instead run them in the foreground with a short waitMs.";
    const commandHint =
        "Shell command. Run in foreground with a short waitMs (not '&') for background services.";
    const toolSource = new TestToolSource();
    toolSource.register("demo", [
        {
            name: "bash_run",
            group: "bash",
            description,
            inputSchema: {
                type: "object",
                properties: { command: { type: "string" }, cwd: { type: "string" } },
                required: ["command"],
            },
            outputSchema: { type: "object" },
            requiredCapabilities: ["execute"],
            _meta: {
                devshell: {
                    mcp: {
                        inputHints: {
                            command: commandHint,
                            cwd: "Working directory relative to the workspace.",
                        },
                    },
                },
            },
        },
    ]);
    const binding = new McpEndpointBinding(
        createTestMcpEndpoint({
            contextMode: "stateless",
            instanceName: "demo",
            toolSource,
        }),
    );
    const server = await createBindingServer(binding);

    try {
        const response = await postJson(server.url, await readFixture("mcp-tools-list.json"));

        assert.equal(response.status, 200);
        const [bash] = response.body.result.tools as Array<{
            name: string;
            description: string;
            inputSchema: {
                required: string[];
                properties: Record<string, { description?: string }>;
            };
        }>;
        assert.equal(bash?.name, "bash_run");
        assert.equal(bash.description.startsWith(description), true);
        assert.equal(bash.inputSchema.properties.command?.description, commandHint);
        assert.deepEqual(bash.inputSchema.required, ["command", "cwd"]);
        assert.equal(
            bash.inputSchema.properties.cwd?.description,
            "Required absolute working directory on the Worker.",
        );
        assert.doesNotMatch(JSON.stringify(bash), /devshell help/u);
    } finally {
        await server.close();
    }
});

test("caller-correctable process tool errors map to JSON-RPC InvalidParams", async () => {
    for (const code of [
        "rpc.invalidParams",
        "control.codeEvalInvalid",
        "file.notFound",
        "file.patchNotFound",
        "file.patchOverlap",
        "file.emptyOperation",
        "file.notText",
        "file.outputTooLarge",
        "process.notFound",
        "process.notTerminal",
        "process.stdinClosed",
        "process.exited",
        "process.controlOwned",
        "process.staleCursor",
    ]) {
        const harness = createWorkerHarness({
            callHandler: async () => {
                throw createRemoteError({
                    code,
                    message: `${code} failure`,
                    retryable: false,
                });
            },
        });
        const binding = createBinding(harness);
        const server = await createBindingServer(binding);
        try {
            const session = await initialize(server.url);
            const envResponse = await postJson(
                server.url,
                {
                    id: "req-env",
                    jsonrpc: "2.0",
                    method: "tools/call",
                    params: {
                        arguments: { workspace: "/workspace" },
                        name: "environ_info",
                    },
                },
                session.headers,
            );
            const ctxId = extractContextId(envResponse.body.result)!;
            assert.equal(typeof ctxId, "string");
            const response = await postJson(
                server.url,
                {
                    id: `req-${code}`,
                    jsonrpc: "2.0",
                    method: "tools/call",
                    params: {
                        arguments: { command: "pwd", ctxId },
                        name: "bash_run",
                    },
                },
                session.headers,
            );
            assert.equal(response.body.error?.code, -32602, `expected InvalidParams for ${code}`);
            assert.equal(response.body.error?.data?.code, code);
        } finally {
            await server.close();
        }
    }
});

test("removed tool recipients are strictly rejected over MCP", async () => {
    const binding = createBinding();
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const listed = await postJson(
            server.url,
            await readFixture("mcp-tools-list.json"),
            session.headers,
        );
        const names = listed.body.result?.tools.map((tool: { name: string }) => tool.name) ?? [];
        assert.equal(names.includes("context_message_read"), false);

        const response = await postJson(
            server.url,
            {
                id: "req-stale-tool",
                jsonrpc: "2.0",
                method: "tools/call",
                params: {
                    arguments: {},
                    name: "context_message_read",
                },
            },
            session.headers,
        );

        assert.equal(response.status, 200);
        assert.equal(response.body.result, undefined);
        assert.equal(response.body.error?.data?.code, "core.toolSchemaUnavailable");
        assert.match(response.body.error?.message ?? "", /context_message_read is not exposed/u);
    } finally {
        await server.close();
    }
});

test("tools/call delegates through the host ToolCall API", async () => {
    const harness = createWorkerHarness();
    const binding = createBinding(harness);
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const ctxId = await createContext(server.url, session.headers);
        const response = await postJson(
            server.url,
            withToolContext(await readFixture("mcp-tools-call.json"), ctxId),
            session.headers,
        );

        assert.equal(response.status, 200);
        assert.equal(harness.calls.length, 1);
        assert.deepEqual(harness.calls[0]?.input, { command: "pwd" });
        assert.equal(harness.calls[0]?.requestId, "req-tools-call");
        assert.equal(harness.calls[0]?.ctxId, ctxId);
        assert.equal(harness.calls[0]?.source, "mcp");
        assert.equal(harness.calls[0]?.toolName, "bash_run");
        assert.deepEqual(
            harness.events.map((event) => event.type),
            ["mcp.toolCalled"],
        );
        assert.deepEqual(harness.events[0]?.data, {
            ctxId,
            requestId: "req-tools-call",
            source: "mcp",
            toolName: "bash_run",
        });
        assert.equal(response.body.result?.isError, false);
        assert.equal(response.body.result?.structuredContent, undefined);
        assert.deepEqual(response.body.result?.content, [
            {
                type: "text",
                text: "exitCode=0\nstdout:\n/workspace\n",
            },
        ]);
    } finally {
        await server.close();
    }
});

test("tools/call forwards stale worker arguments even when the advertised schema has changed", async () => {
    const harness = createWorkerHarness({
        tools: [
            {
                requiredCapabilities: ["read"],
                group: "file",
                name: "file_read",
                description: "Read files in a batch",
                inputSchema: {
                    additionalProperties: false,
                    properties: {
                        files: {
                            items: {
                                additionalProperties: false,
                                properties: { path: { type: "string" } },
                                required: ["path"],
                                type: "object",
                            },
                            minItems: 1,
                            type: "array",
                        },
                    },
                    required: ["files"],
                    type: "object",
                },
                outputSchema: { type: "object" },
            },
        ],
    });
    const binding = new McpEndpointBinding(
        createTestMcpEndpoint({
            instanceName: "demo",
            context: harness.context,
            tools: harness.tools,
            toolSource: harness.toolRegistry,
        }),
    );
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const ctxId = await createContext(server.url, session.headers);
        const legacyArguments = {
            ctxId,
            path: "./legacy.txt",
            selector: "1-1:raw",
            view: "content",
        };
        const response = await postJson(
            server.url,
            {
                id: "req-stale-file-read",
                jsonrpc: "2.0",
                method: "tools/call",
                params: {
                    arguments: legacyArguments,
                    name: "file_read",
                },
            },
            session.headers,
        );

        assert.equal(response.status, 200);
        assert.equal(response.body.error, undefined, JSON.stringify(response.body));
        assert.equal(harness.calls.length, 1);
        assert.deepEqual(harness.calls[0]?.input, {
            path: "./legacy.txt",
            selector: "1-1:raw",
            view: "content",
        });
    } finally {
        await server.close();
    }
});

test("tools/call returns a structured hint when the tool fails", async () => {
    const harness = createWorkerHarness({
        async callHandler() {
            throw new Error("command failed");
        },
        comments: ["[error.unknown] Inspect the error before retrying."],
    });
    const binding = createBinding(harness);
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const ctxId = await createContext(server.url, session.headers);
        const response = await postJson(
            server.url,
            withToolContext(await readFixture("mcp-tools-call.json"), ctxId),
            session.headers,
        );

        assert.equal(response.status, 200);
        const comments = response.body.error?.data?.comment as string[];
        assert.match(comments[0] ?? "", /^\[error\.unknown\] /);
    } finally {
        await server.close();
    }
});

test("tools/call keeps a confirmed task handle in the model-visible error", async (t) => {
    const taskId = "process-00000000-0000-4000-8000-000000000001";
    const harness = createWorkerHarness({
        async callHandler() {
            throw createRemoteError({
                code: "process.hostFailed",
                message: `Task started (taskId=${taskId}). Inspect this task; do not repeat the creation call.`,
                retryable: false,
                details: { taskId, taskStart: "confirmed", stdoutTail: "private tail" },
            });
        },
    });
    const server = await createBindingServer(createBinding(harness));
    t.after(() => server.close());
    const session = await initialize(server.url);
    const ctxId = await createContext(server.url, session.headers);
    const response = await postJson(
        server.url,
        withToolContext(await readFixture("mcp-tools-call.json"), ctxId),
        session.headers,
    );
    assert.equal(response.body.error?.data?.code, "process.hostFailed");
    assert.equal(response.body.error?.data?.retryable, false);
    assert.deepEqual(response.body.error?.data?.details, { taskId, taskStart: "confirmed" });
    assert.match(response.body.error?.message ?? "", /do not repeat the creation call/u);
});

test("tools/call exposes correctable input errors without masking their code", async () => {
    const harness = createWorkerHarness({
        async callHandler() {
            throw createRemoteError({
                code: "tool.invalidArguments",
                message: "Use an absolute workspace path.",
                retryable: false,
            });
        },
    });
    const server = await createBindingServer(createBinding(harness));
    try {
        const session = await initialize(server.url);
        const ctxId = await createContext(server.url, session.headers);
        const response = await postJson(
            server.url,
            withToolContext(await readFixture("mcp-tools-call.json"), ctxId),
            session.headers,
        );
        assert.equal(response.body.error?.code, -32602);
        assert.equal(response.body.error?.data?.code, "tool.invalidArguments");
        assert.match(response.body.error?.message ?? "", /absolute workspace path/u);
    } finally {
        await server.close();
    }
});

test("tools/call preserves comments when the thrown Error is frozen", async () => {
    const frozen = Object.freeze(new Error("command failed"));
    const harness = createWorkerHarness({
        async callHandler() {
            throw frozen;
        },
        comments: ["[error.unknown] Inspect the error before retrying."],
    });
    const binding = createBinding(harness);
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const ctxId = await createContext(server.url, session.headers);
        const response = await postJson(
            server.url,
            withToolContext(await readFixture("mcp-tools-call.json"), ctxId),
            session.headers,
        );

        assert.equal(response.status, 200);
        assert.equal(response.body.error?.message, "command failed");
        assert.deepEqual(response.body.error?.data?.comment, [
            "[error.unknown] Inspect the error before retrying.",
        ]);
        assert.equal("comment" in frozen, false);
    } finally {
        await server.close();
    }
});

test("tools/call appends a worker result hint and keeps the flat shape", async () => {
    const harness = createWorkerHarness({
        comments: ["[bash.nonZeroExit] Exited with code 7; inspect output."],
        result: {
            exitCode: 7,
            stderr: "boom",
            stdout: "",
            termination: "exited",
        },
    });
    const binding = createBinding(harness);
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const ctxId = await createContext(server.url, session.headers);
        const response = await postJson(
            server.url,
            withToolContext(await readFixture("mcp-tools-call.json"), ctxId),
            session.headers,
        );

        assert.equal(response.status, 200);
        assert.equal(response.body.result?.structuredContent, undefined);
        const text = response.body.result?.content?.[0]?.text as string;
        assert.match(text, /^comment:\n\[bash\.nonZeroExit\] /u);
        assert.match(text, /exitCode=7/u);
        assert.match(text, /stderr:\nboom/u);
        const commentLine = text.split("\n")[1] ?? "";
        assert.equal(commentLine.includes("boom"), false);
    } finally {
        await server.close();
    }
});

test("explicit context mode exposes ctxId and does not bind authority to OpenAI session metadata", async () => {
    const harness = createWorkerHarness();
    const provenanceRecords: Array<{
        callId: string;
        explanation?: string;
        instance: string;
        purpose?: string;
    }> = [];
    const endpoint = createTestMcpEndpoint({
        instanceName: "demo",
        toolProvenance: {
            async record(record) {
                provenanceRecords.push(record);
            },
        },
        context: harness.context,
        tools: harness.tools,
        toolSource: harness.toolRegistry,
    });
    const bashTool = endpoint.listTools().find((tool) => tool.name === "bash_run");
    assert.notEqual(bashTool, undefined);
    const bashProperties = (
        bashTool?.inputSchema as {
            properties?: Record<string, { description?: string; maxLength?: number }>;
        }
    ).properties;
    assert.notEqual(bashProperties?.ctxId, undefined);
    assert.equal(bashProperties?.purpose, undefined);
    assert.equal(bashProperties?.explanation, undefined);
    assert.equal(bashTool?.outputSchema, undefined);
    const environmentTool = endpoint.listTools().find((tool) => tool.name === "environ_info");
    const environmentInputProperties = (
        environmentTool?.inputSchema as {
            properties?: Record<string, unknown>;
        }
    ).properties;
    assert.equal(environmentInputProperties?.purpose, undefined);
    assert.equal(environmentInputProperties?.explanation, undefined);
    assert.equal(environmentInputProperties?.ctxId, undefined);
    assert.equal(environmentTool?.outputSchema, undefined);

    const requestContext = {
        principal: "subject-1",
        requestMeta: { "openai/session": "chat-session-1" },
        requestId: "request-session-mode",
    };
    const environment = await endpoint.callTool(
        "environ_info",
        { workspace: "/workspace" },
        requestContext,
    );
    const ctxIdValue = structuredResult<{ ctxId?: unknown }>(environment).ctxId;
    assert.equal(typeof ctxIdValue, "string");
    const ctxId = ctxIdValue as string;

    await endpoint.callTool(
        "bash_run",
        {
            command: "pwd",
            ctxId,
            explanation: "The prior result came from a different OpenAI session binding.",
            purpose: "Verify explicit Context authority",
        },
        {
            ...requestContext,
            requestMeta: { "openai/session": "chat-session-2" },
        },
    );
    assert.equal(harness.calls[0]?.ctxId, ctxId);
    assert.deepEqual(harness.calls[0]?.input, { command: "pwd" });
    assert.deepEqual(provenanceRecords, [
        {
            callId: "call-test",
            explanation: "The prior result came from a different OpenAI session binding.",
            instance: "demo",
            purpose: "Verify explicit Context authority",
        },
    ]);

    await assert.rejects(
        endpoint.callTool(
            "bash_run",
            { command: "pwd", ctxId, purpose: "x".repeat(161) },
            requestContext,
        ),
        (error: unknown) => (error as { code?: string }).code === "control.invalidTarget",
    );

    await assert.rejects(
        endpoint.callTool("bash_run", { command: "pwd" }, requestContext),
        (error: unknown) => (error as { code?: string }).code === "mcp.contextInvalid",
    );
});

test("explicit context mode ignores OpenAI session metadata unless ctxId is supplied", async () => {
    const harness = createWorkerHarness();
    const binding = createBinding(harness);
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const meta = { "openai/session": "chat-http-1" };
        const environment = await postJson(
            server.url,
            {
                id: "req-session-environ",
                jsonrpc: "2.0",
                method: "tools/call",
                params: {
                    _meta: meta,
                    arguments: { workspace: "/workspace" },
                    name: "environ_info",
                },
            },
            session.headers,
        );
        assert.equal(environment.status, 200);
        const ctxId = extractContextId(environment.body.result);
        assert.equal(typeof ctxId, "string");
        const boundCtxId = ctxId as string;

        const run = await postJson(
            server.url,
            {
                id: "req-session-run",
                jsonrpc: "2.0",
                method: "tools/call",
                params: {
                    _meta: meta,
                    arguments: { command: "pwd", ctxId: boundCtxId },
                    name: "bash_run",
                },
            },
            session.headers,
        );
        assert.equal(run.status, 200);
        assert.equal(run.body.error, undefined, JSON.stringify(run.body));
        assert.equal(harness.calls[0]?.ctxId, boundCtxId);
        assert.deepEqual(harness.calls[0]?.input, { command: "pwd" });

        const missingContext = await postJson(
            server.url,
            {
                id: "req-session-missing-context",
                jsonrpc: "2.0",
                method: "tools/call",
                params: {
                    _meta: meta,
                    arguments: { command: "pwd" },
                    name: "bash_run",
                },
            },
            session.headers,
        );
        assert.notEqual(missingContext.body.error, undefined);
    } finally {
        await server.close();
    }
});

test("notifications/cancelled is acknowledged without a matching in-flight call", async () => {
    const harness = createWorkerHarness();
    const binding = createBinding(harness);
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const cancelled = await postRawJson(
            server.url,
            {
                jsonrpc: "2.0",
                method: "notifications/cancelled",
                params: {
                    reason: "client timeout",
                    requestId: "req-unknown-tool",
                },
            },
            session.headers,
        );
        assert.equal(cancelled.status, 202);
        assert.deepEqual(harness.calls, []);
    } finally {
        await server.close();
    }
});

test("closing the HTTP request aborts an in-flight tools/call handler", async () => {
    let observedSignal: AbortSignal | undefined;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
        markStarted = resolve;
    });
    const harness = createWorkerHarness({
        async callHandler(_toolName, _input, _context, signal) {
            observedSignal = signal;
            markStarted();
            return await new Promise<CommandResult>((_resolve, reject) => {
                const onAbort = () => reject(new Error("request disconnected"));
                if (signal?.aborted === true) {
                    onAbort();
                    return;
                }
                signal?.addEventListener("abort", onAbort, { once: true });
            });
        },
    });
    const binding = createBinding(harness);
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const ctxId = await createContext(server.url, session.headers);
        const requestController = new AbortController();
        const callBody: JsonValue = {
            id: "req-disconnect-tool",
            jsonrpc: "2.0",
            method: "tools/call",
            params: {
                arguments: { command: "sleep 30", ctxId },
                name: "bash_run",
            },
        };
        const pendingCall = fetch(server.url, {
            body: JSON.stringify(withModernEnvelope(callBody, modernEnvelope())),
            headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                ...modernWireHeaders(callBody),
                ...session.headers,
            },
            method: "POST",
            signal: requestController.signal,
        }).catch(() => undefined);

        await started;
        requestController.abort("gateway timeout");
        await pendingCall;
        await waitFor(() => observedSignal?.aborted === true);
        assert.equal(observedSignal?.reason instanceof Error, true);
        assert.match((observedSignal?.reason as Error).message, /connection closed/iu);
    } finally {
        await server.close();
    }
});

test("tools/list returns cached schema while the instance is not ready", async () => {
    const binding = createBinding(createWorkerHarness({ ready: false }));
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const response = await postJson(
            server.url,
            await readFixture("mcp-tools-list.json"),
            session.headers,
        );

        assert.equal(response.status, 200);
        assert.equal(
            response.body.result?.tools.some((tool: { name: string }) => tool.name === "bash_run"),
            true,
        );
    } finally {
        await server.close();
    }
});

test("environ_info remains callable without a worker schema", async () => {
    const harness = createWorkerHarness({
        hasToolSchemaCache: false,
        ready: false,
        tools: [],
    });
    const binding = createBinding(harness);
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const ctxId = await createContext(server.url, session.headers);
        assert.equal(typeof ctxId, "string");
    } finally {
        await server.close();
    }
});

test("tools/call still maps not ready to mcp.instanceNotReady", async () => {
    const binding = createBinding(createWorkerHarness({ ready: false }));
    const server = await createBindingServer(binding);

    try {
        const session = await initialize(server.url);
        const ctxId = await createContext(server.url, session.headers);
        const response = await postJson(
            server.url,
            withToolContext(await readFixture("mcp-tools-call.json"), ctxId),
            session.headers,
        );

        assert.equal(response.status, 200);
        assert.equal(response.body.error?.data?.code, "mcp.instanceNotReady");
    } finally {
        await server.close();
    }
});

test("tools/call applies the configured model output budget on the HTTP wire", async () => {
    const original = {
        exitCode: 0,
        stderr: "",
        stdout: "first\n" + "z".repeat(26_000) + "\nlast",
        stdoutBytes: 26_011,
        stderrBytes: 0,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutPath: "/.devshell/tool-results/verified/stdout",
    };
    const harness = createWorkerHarness({ result: original });
    const binding = createBinding(harness, {
        modelOutput: { byTool: { bash_run: 2_000 } },
    });
    const server = await createBindingServer(binding);
    try {
        const session = await initialize(server.url);
        const ctxId = await createContext(server.url, session.headers);
        const response = await postJson(
            server.url,
            withToolContext(await readFixture("mcp-tools-call.json"), ctxId),
            session.headers,
        );
        assert.equal(response.status, 200);
        assert.equal(response.body.result?.isError, false);
        assert.equal(response.body.result?.structuredContent, undefined);
        const text = response.body.result?.content?.[0]?.text as string;
        assert.equal(Buffer.byteLength(text, "utf8") <= 6_000, true);
        assert.match(text, /stdoutRecovery=\/\.devshell\/tool-results\/verified\/stdout/u);
        assert.match(text, /stdout.*:\nfirst\n/u);
        assert.match(text, /\nlast\n/u);
        assert.equal(original.stdout.length > 26_000, true);
        assert.equal(harness.calls.length, 1);
    } finally {
        await server.close();
    }
});

test("lightweight file_grep sends the configured page budget on cursor calls and renders the whole page", async (t) => {
    const files = Array.from({ length: 10 }, (_, i) => ({ path: `./${"x".repeat(155)}-${i}.ts` }));
    const page = { files, outputMode: "files", nextCursor: "next-page" };
    const harness = createWorkerHarness({
        tools: [
            {
                name: "file_grep",
                group: "file",
                description: "Search files",
                inputSchema: { type: "object", properties: { cursor: { type: "string" } } },
                outputSchema: { type: "object" },
                requiredCapabilities: ["read"],
            },
        ],
        result: page,
    });
    const server = await createBindingServer(
        createBinding(harness, {
            modelOutput: { byTool: { file_grep: 650 } },
        }),
    );
    t.after(() => server.close());
    const session = await initialize(server.url);
    const ctxId = await createContext(server.url, session.headers);
    const response = await postJson(
        server.url,
        {
            id: "req-grep",
            jsonrpc: "2.0",
            method: "tools/call",
            params: { name: "file_grep", arguments: { ctxId, cursor: "previous-page" } },
        },
        session.headers,
    );
    assert.equal(response.body.error, undefined);
    assert.equal(harness.auditedCalls[0]!.context.grepPageBytes, 1950);
    assert.deepEqual(harness.calls[0]!.input, { cursor: "previous-page" });
    assert.equal(
        response.body.result.content[0].text,
        [
            ...files.map((file) => file.path),
            "nextCursor=next-page; continue with file_grep cursor only",
        ].join("\n"),
    );
});

function createBinding(
    harness = createWorkerHarness(),
    options?: {
        contextMode?: "explicit" | "openai-session";
        publicBaseUrl?: string;
        serverVersion?: string;
        mcpApp?: boolean;
        modelOutput?: {
            byTool?: Record<string, number>;
            defaultTokens?: number;
            maxTokens?: number;
        };
    },
): McpEndpointBinding {
    const extensions =
        options?.mcpApp === true
            ? new McpExtensionRegistry([createMcpAppMcpExtension(options.publicBaseUrl)])
            : undefined;
    return new McpEndpointBinding(
        createTestMcpEndpoint({
            contextMode:
                options?.contextMode ?? (options?.mcpApp === true ? "openai-session" : undefined),
            ...(extensions === undefined ? {} : { extensions }),
            context: harness.context,
            instanceName: "demo",
            tools: harness.tools,
            toolSource: harness.toolRegistry,
        }),
        options?.serverVersion,
        options?.modelOutput,
    );
}

async function createBindingServer(binding: McpEndpointBinding) {
    const server = createServer((request, response) => {
        void handleRequest(binding, request, response);
    });

    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
    });

    const port = requireTcpPort(server.address());

    return {
        close: async () => {
            await new Promise<void>((resolve, reject) => {
                server.close((error) => {
                    if (error) {
                        reject(error);
                        return;
                    }

                    resolve();
                });
            });
        },
        url: `http://127.0.0.1:${port}/mcp`,
    };
}

async function handleRequest(
    binding: McpEndpointBinding,
    request: IncomingMessage,
    response: ServerResponse,
) {
    const chunks: Buffer[] = [];

    for await (const chunk of request) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }

    const body =
        chunks.length === 0
            ? {}
            : (JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonValue);
    await binding.handleRequest(request, response, body);
}

async function initialize(url: string): Promise<{
    headers: Record<string, string>;
    initializeResult?: {
        capabilities?: { extensions?: Record<string, JsonValue> };
    };
}> {
    const response = await postJson(url, discoverRequest());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("mcp-session-id"), null);
    const supportedVersions = response.body.result?.supportedVersions;
    assert.equal(
        Array.isArray(supportedVersions) && supportedVersions.includes(modernProtocolVersion),
        true,
    );

    return {
        headers: {},
        initializeResult: response.body.result as
            | {
                  capabilities?: { extensions?: Record<string, JsonValue> };
              }
            | undefined,
    };
}

async function createContext(
    url: string,
    headers: Record<string, string>,
    workspace = "/workspace",
): Promise<string> {
    const response = await postJson(
        url,
        {
            id: `req-environ-${Date.now()}`,
            jsonrpc: "2.0",
            method: "tools/call",
            params: { arguments: { workspace }, name: "environ_info" },
        },
        headers,
    );
    assert.equal(
        response.body.error,
        undefined,
        `environ_info returned a JSON-RPC error: ${JSON.stringify(response.body.error)}`,
    );
    const ctxId = extractContextId(response.body.result);
    assert.equal(typeof ctxId, "string", JSON.stringify(response.body.result));
    return ctxId!;
}

function extractContextId(result: unknown): string | undefined {
    if (typeof result !== "object" || result === null) return undefined;
    const record = result as {
        content?: Array<{ text?: unknown; type?: unknown }>;
        structuredContent?: { ctxId?: unknown };
    };
    if (typeof record.structuredContent?.ctxId === "string") {
        return record.structuredContent.ctxId;
    }
    for (const entry of record.content ?? []) {
        if (entry.type !== "text" || typeof entry.text !== "string") continue;
        const match = entry.text.match(/^ctxId=([^\s]+)$/mu);
        if (match?.[1] !== undefined) return match[1];
    }
    return undefined;
}

function withToolContext(body: JsonValue, ctxId: string): JsonValue {
    const request = structuredClone(body) as {
        params?: { arguments?: Record<string, JsonValue> };
    };
    request.params ??= {};
    request.params.arguments = { ...(request.params.arguments ?? {}), ctxId };
    return request as JsonValue;
}

async function postJson(url: string, body: JsonValue, extraHeaders?: Record<string, string>) {
    const response = await postRawJson(url, body, extraHeaders);

    return {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        body: parseMcpHttpResponse<Record<string, any>>(response.text),
        headers: response.headers,
        status: response.status,
    };
}

async function postRawJson(url: string, body: JsonValue, extraHeaders?: Record<string, string>) {
    const response = await fetch(url, {
        body: JSON.stringify(withModernEnvelope(body, modernEnvelope())),
        headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            ...modernWireHeaders(body),
            ...extraHeaders,
        },
        method: "POST",
    });

    return {
        headers: response.headers,
        text: await response.text(),
        status: response.status,
    };
}

function withModernEnvelope(body: JsonValue, envelope: Record<string, JsonValue>): JsonValue {
    if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
    const request = structuredClone(body) as {
        method?: JsonValue;
        params?: Record<string, JsonValue>;
    };
    if (typeof request.method !== "string") return request as JsonValue;
    const existing = request.params?._meta;
    request.params = {
        ...(request.params ?? {}),
        _meta: {
            ...envelope,
            ...(typeof existing === "object" && existing !== null && !Array.isArray(existing)
                ? (existing as Record<string, JsonValue>)
                : {}),
        },
    };
    return request as JsonValue;
}

function modernWireHeaders(body: JsonValue): Record<string, string> {
    if (typeof body !== "object" || body === null || Array.isArray(body)) return {};
    const request = body as {
        method?: JsonValue;
        params?: Record<string, JsonValue>;
    };
    if (typeof request.method !== "string") return {};
    const headers: Record<string, string> = {
        "mcp-method": request.method,
        "mcp-protocol-version": modernProtocolVersion,
    };
    const name = request.params?.name;
    const uri = request.params?.uri;
    if (typeof name === "string") headers["mcp-name"] = name;
    else if (typeof uri === "string") headers["mcp-name"] = uri;
    return headers;
}

async function readFixture(name: string): Promise<JsonValue> {
    return JSON.parse(await readFile(resolve(fixturesDirectory, name), "utf8")) as JsonValue;
}

function createWorkerHarness(options?: {
    callHandler?: (
        toolName: string,
        input: JsonValue,
        context: { ctxId?: string; requestId?: string; source: string },
        signal?: AbortSignal,
    ) => Promise<CommandResult>;
    comments?: readonly string[];
    hasToolSchemaCache?: boolean;
    ready?: boolean;
    result?: JsonValue;
    tools?: ToolDefinition[];
}) {
    const auditedCalls: Array<{
        context: { ctxId?: string; grepPageBytes?: number; requestId?: string; source: string };
        input: JsonValue;
        toolName: string;
    }> = [];
    const calls: Array<{ input: JsonValue; toolName: string }> = [];
    const events: Array<{ data: Record<string, JsonValue>; type: string }> = [];
    const definitions: ToolDefinition[] = options?.tools ?? [
        {
            requiredCapabilities: ["execute"] as const,
            group: "bash",
            name: "bash_run",
            description: "Run shell",
            inputSchema: {
                type: "object",
                properties: { command: { type: "string" } },
            },
            outputSchema: { type: "object" },
        },
        {
            requiredCapabilities: ["read"] as const,
            group: "file",
            name: "file_logs",
            description: "Read logs",
            inputSchema: { type: "object" },
            outputSchema: { type: "object" },
        },
    ];
    const toolRegistry = new TestToolSource();
    toolRegistry.register("*", contextToolDefinitions());
    toolRegistry.register("demo", definitions);
    const hasToolSchemaCache = options?.hasToolSchemaCache ?? true;
    const ready = options?.ready ?? true;
    const result = options?.result ?? {
        exitCode: 0,
        stderr: "",
        stdout: "/workspace\n",
    };

    const worker = {
        async appendMcpSessionClosed(sessionId: string) {
            events.push({ data: { sessionId }, type: "mcp.sessionClosed" });
        },
        async appendMcpSessionOpened(sessionId: string) {
            events.push({ data: { sessionId }, type: "mcp.sessionOpened" });
        },
        async appendMcpToolCalled(
            toolName: string,
            context: { ctxId?: string; requestId?: string },
        ) {
            events.push({
                data: {
                    requestId: context.requestId ?? null,
                    ctxId: context.ctxId ?? null,
                    source: "mcp",
                    toolName,
                },
                type: "mcp.toolCalled",
            });
        },
        handshake: {
            homeDirectory: "/home/demo",
            instance: "demo",
            platform: {
                arch: "x86_64",
                distribution: {
                    id: "arch",
                    name: "Arch Linux",
                    version: "rolling",
                },
                os: "linux",
                packageManager: "pacman",
                shell: {
                    executable: "/bin/bash",
                    kind: "bash",
                    version: "5",
                },
            },
        },
        async prepareExtensionResource(input: { collection: string; extensionId: string }) {
            assert.deepEqual(input, {
                collection: "managed",
                extensionId: "skill",
            });
            return {
                directory: "/home/demo/.devshell/demo/extensions/skill/resources/managed",
            };
        },
        async prepareWorkspace(workspace: string) {
            return {
                projectMemoryAgentFile: `${workspace}/.devshell/AGENT.md`,
                projectMemoryDirectory: `${workspace}/.devshell`,
                projectMemoryPresent: true,
                temporaryDirectory: "/tmp/workspace-123456",
                workspace,
            };
        },
        async readAlerts() {
            return { advice: [] };
        },
        hasToolSchemaCache() {
            return hasToolSchemaCache;
        },
        snapshot() {
            return { ready };
        },
        listTools() {
            return definitions;
        },
    };
    const contexts = new Map<string, ContextRecord>();
    const context = {
        async resolve(input: { ctxId?: string; principal: string }) {
            const record = input.ctxId === undefined ? undefined : contexts.get(input.ctxId);
            if (record === undefined || record.principal !== input.principal)
                throw Object.assign(new Error("Context is invalid."), {
                    code: "mcp.contextInvalid",
                });
            return record;
        },
    } as Pick<ContextTransport, "resolve">;
    const tools: ToolCallApi = {
        async call(
            instance: string,
            toolName: string,
            input: JsonValue,
            callContext: {
                ctxId?: string;
                principal?: string;
                requestId?: string;
                source?: string;
            },
            signal?: AbortSignal,
            transformResult?: (result: JsonValue, callId: string) => Promise<JsonValue>,
            invocationInput?: (
                input: JsonValue,
                callId: string,
                finalValue: ToolCallHookValue,
            ) => Promise<JsonValue> | JsonValue,
        ): Promise<JsonValue> {
            signal?.throwIfAborted();
            if (toolName === "environ_info") {
                const ctxId =
                    typeof (input as { ctxId?: unknown }).ctxId === "string"
                        ? (input as { ctxId: string }).ctxId
                        : "ctx-endpoint-test";
                const workspace =
                    typeof (input as { workspace?: unknown }).workspace === "string"
                        ? (input as { workspace: string }).workspace
                        : "/workspace";
                const now = new Date(0).toISOString();
                contexts.set(ctxId, {
                    createdAt: now,
                    ctxId,
                    environments: [{ instance, workspace }],
                    expiresAt: new Date(86_400_000).toISOString(),
                    lastAccessedAt: now,
                    principal: callContext.principal ?? "test",
                    status: "active",
                });
                return { ctxId, status: "active", workspace };
            }
            const contextValue = {
                ctxId: callContext.ctxId,
                instance: asInstanceName(instance),
                source: callContext.source ?? "mcp",
                requestId: callContext.requestId,
            };
            const callId = "call-test";
            auditedCalls.push({
                context: { ...callContext, source: callContext.source ?? "mcp" },
                input,
                toolName,
            });
            const finalValue: ToolCallHookValue = {
                kind: "call",
                toolName,
                payload: input,
                context: contextValue as ToolCallHookValue["context"],
            };
            const effectiveInput = (await invocationInput?.(input, callId, finalValue)) ?? input;
            if (!worker.snapshot().ready) {
                throw Object.assign(new Error("not ready"), { code: "core.instanceNotReady" });
            }
            const executionContext = {
                ctxId: callContext.ctxId,
                requestId: callContext.requestId,
                source: callContext.source ?? "mcp",
            };
            calls.push({ input: effectiveInput, toolName, ...executionContext });
            worker.appendMcpToolCalled(toolName, executionContext);
            let toolResult: JsonValue;
            try {
                toolResult =
                    options?.callHandler === undefined
                        ? result
                        : await options.callHandler(
                              toolName,
                              effectiveInput,
                              executionContext,
                              signal,
                          );
            } catch (error) {
                if ((options?.comments?.length ?? 0) > 0 && error instanceof Error)
                    throw attachToolCallErrorPayload(error, { comment: [...options!.comments!] });
                throw error;
            }
            if (
                (options?.comments?.length ?? 0) > 0 &&
                typeof toolResult === "object" &&
                toolResult !== null &&
                !Array.isArray(toolResult)
            )
                toolResult = { ...toolResult, comment: [...options!.comments!] };
            return transformResult === undefined
                ? toolResult
                : await transformResult(toolResult, callId);
        },
    };
    return {
        auditedCalls,
        calls: calls as Array<{
            input: JsonValue;
            requestId?: string;
            ctxId?: string;
            source?: string;
            toolName: string;
        }>,
        events,
        context,
        tools,
        toolRegistry,
        worker,
    } as const;
}

async function waitFor(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        if (condition()) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("condition was not reached");
}
