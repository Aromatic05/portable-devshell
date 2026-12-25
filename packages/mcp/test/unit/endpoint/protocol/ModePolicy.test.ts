import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    createToolCallRuntime,
    statelessMcpContextId,
    type ContextRecord,
    type ControlMcpContextMode,
    type JsonValue,
    type ToolDefinition,
} from "@portable-devshell/shared";

import { getMcpModePolicy, MCP_MODE_POLICIES } from "../../../../src/protocol/ModePolicy.ts";
import { createMcpContextSelector } from "../../../../src/protocol/context/Selector.ts";
import { McpEndpoint } from "../../../../src/protocol/Endpoint.ts";
import { McpEndpointBinding } from "../../../../src/protocol/Binding.ts";
import { TestToolSource } from "../../../support/ToolSource.ts";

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

const taskManageTool: ToolDefinition = {
    description: "Manage tasks.",
    group: "task",
    inputSchema: {
        additionalProperties: false,
        properties: {
            command: { enum: ["list", "create", "close"], type: "string" },
        },
        required: ["command"],
        type: "object",
    },
    name: "task_manage",
    outputSchema: { type: "object" },
    requiredCapabilities: ["manage"],
};

const contextRecord: ContextRecord = {
    createdAt: "2026-10-05T00:00:00.000Z",
    ctxId: "ctx-policy-test",
    environments: [{ instance: "demo", workspace: "/work/demo" }],
    expiresAt: "2026-10-06T00:00:00.000Z",
    lastAccessedAt: "2026-10-05T00:00:00.000Z",
    principal: "local",
    status: "active",
};

test("MCP_MODE_POLICIES defines consistent declarative policies for every ControlMcpContextMode", () => {
    const modes: readonly ControlMcpContextMode[] = [
        "openai-session",
        "agy-session",
        "explicit",
        "stateless",
    ];
    for (const mode of modes) {
        const policy = getMcpModePolicy(mode);
        assert.equal(policy, MCP_MODE_POLICIES[mode]);
        assert.equal(policy.mode, mode);
        assert.ok(policy.instructions.length > 0);
    }

    assert.equal(getMcpModePolicy("openai-session").appEnabled, true);
    assert.equal(getMcpModePolicy("openai-session").lightweight, false);
    assert.equal(getMcpModePolicy("openai-session").exposeProvenance, true);
    assert.equal(getMcpModePolicy("openai-session").resultFormat, "structured");
    assert.equal(getMcpModePolicy("openai-session").externalBindingKind, "openai/session");
    assert.equal(getMcpModePolicy("openai-session").stripClientCtxId, true);

    assert.equal(getMcpModePolicy("agy-session").appEnabled, false);
    assert.equal(getMcpModePolicy("agy-session").lightweight, true);
    assert.equal(getMcpModePolicy("agy-session").exposeProvenance, false);
    assert.equal(getMcpModePolicy("agy-session").resultFormat, "lightweight");
    assert.equal(
        getMcpModePolicy("agy-session").externalBindingKind,
        "antigravity.google/conversation_id",
    );
    assert.equal(getMcpModePolicy("agy-session").stripClientCtxId, true);

    assert.equal(getMcpModePolicy("explicit").requiresExplicitContextId, true);
    assert.equal(getMcpModePolicy("explicit").stripClientCtxId, false);
    assert.equal(getMcpModePolicy("explicit").hideContextId, false);
    assert.equal(getMcpModePolicy("explicit").externalBindingKind, undefined);
    assert.equal(getMcpModePolicy("explicit").resultFormat, "lightweight");

    assert.equal(getMcpModePolicy("stateless").stateless, true);
    assert.equal(getMcpModePolicy("stateless").requiresExplicitContextId, false);
    assert.equal(getMcpModePolicy("stateless").stripClientCtxId, true);
    assert.equal(getMcpModePolicy("stateless").hideContextId, true);
    assert.equal(getMcpModePolicy("stateless").externalBindingKind, undefined);
    assert.equal(getMcpModePolicy("stateless").resultFormat, "lightweight");
});

test("ctxId handling is consistent across openai-session, agy-session, stateless, and explicit", async () => {
    const dispatched: Array<{
        ctxId?: string;
        payload: JsonValue;
    }> = [];
    const runtime = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async (request) => {
                dispatched.push({
                    ...(request.value.context.ctxId === undefined
                        ? {}
                        : { ctxId: request.value.context.ctxId }),
                    payload: request.value.payload,
                });
                return { ctxId: "ctx-leaked", exitCode: 0, stdout: "ok\n" };
            },
        }),
    });
    const toolSource = new TestToolSource();
    toolSource.register("demo", [bashTool]);
    const context = {
        async resolve() {
            return contextRecord;
        },
    };

    try {
        // stateless strips stray ctxId from input and hides ctxId in output
        const statelessEndpoint = new McpEndpoint({
            context,
            contextMode: "stateless",
            instanceName: "demo",
            toolSource,
            tools: runtime.api,
        });
        const statelessResult = await statelessEndpoint.callTool(
            "bash_run",
            { command: "pwd", cwd: "/tmp", ctxId: "stray-client-ctx" },
            { principal: "local", requestId: "req-stateless" },
        );
        assert.deepEqual(dispatched.at(-1), {
            ctxId: statelessMcpContextId,
            payload: { command: "pwd", cwd: "/tmp" },
        });
        assert.equal((statelessResult as Record<string, JsonValue>).ctxId, undefined);

        // openai-session and agy-session strip stray ctxId and resolve via external binding
        for (const [mode, metaKey] of [
            ["openai-session", "openai/session"],
            ["agy-session", "antigravity.google/conversation_id"],
        ] as const) {
            const endpoint = new McpEndpoint({
                context,
                contextMode: mode,
                instanceName: "demo",
                toolSource,
                tools: runtime.api,
            });
            const result = await endpoint.callTool(
                "bash_run",
                { command: "pwd", ctxId: "stray-client-ctx" },
                {
                    principal: "local",
                    requestId: `req-${mode}`,
                    requestMeta: { [metaKey]: "session-1" },
                },
            );
            assert.deepEqual(dispatched.at(-1), {
                ctxId: contextRecord.ctxId,
                payload: { command: "pwd" },
            });
            assert.equal((result as Record<string, JsonValue>).ctxId, undefined);

            // Direct Selector.resolve matches Endpoint stripping behavior consistently
            const selector = createMcpContextSelector(mode);
            const resolved = await selector.resolve(
                context,
                { command: "pwd", ctxId: "stray-direct-ctx" },
                { principal: "local", requestMeta: { [metaKey]: "session-1" } },
            );
            assert.deepEqual(resolved.input, { command: "pwd" });
            assert.equal(resolved.record.ctxId, contextRecord.ctxId);
        }

        // Stateless selector does not fall through to external binding lookup
        const statelessSelector = createMcpContextSelector("stateless");
        assert.deepEqual(statelessSelector.bindings({ principal: "local" }), []);
        await assert.rejects(
            statelessSelector.resolve(context, { command: "pwd" }, { principal: "local" }),
            /Stateless MCP mode does not resolve a Context/u,
        );
    } finally {
        runtime.close();
    }
});

test("protocol domain has no reverse imports from mcpapp domain", async () => {
    const protocolRoot = resolve(
        dirname(fileURLToPath(import.meta.url)),
        "../../../../src/protocol",
    );
    const files: string[] = [];
    const walk = async (dir: string): Promise<void> => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
            const fullPath = join(dir, entry.name);
            if (entry.isDirectory()) {
                await walk(fullPath);
            } else if (entry.name.endsWith(".ts")) {
                files.push(fullPath);
            }
        }
    };
    await walk(protocolRoot);
    assert.ok(files.length > 0);
    for (const file of files) {
        const content = await readFile(file, "utf8");
        assert.doesNotMatch(
            content,
            /from\s+["'][^"']*\/mcpapp\//u,
            `${file} must not import from mcpapp/`,
        );
    }
});

test("lightweight MCP binding respects per-tool default budgets when policy overrides are absent", async () => {
    const runtime = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async () => ({
                tasks: Array.from({ length: 60 }, (_, index) => ({
                    command: `echo task-${index}-${"x".repeat(80)}`,
                    id: `task-${index}`,
                    state: "exited",
                })),
            }),
        }),
    });
    const toolSource = new TestToolSource();
    toolSource.register("demo", [taskManageTool]);
    const endpoint = new McpEndpoint({
        context: {
            async resolve() {
                return contextRecord;
            },
        },
        contextMode: "stateless",
        instanceName: "demo",
        toolSource,
        tools: runtime.api,
    });
    const binding = new McpEndpointBinding(endpoint);
    try {
        const chunks: Buffer[] = [];
        const headers = new Map<string, string | string[]>();
        const response = {
            destroyed: false,
            end(chunk?: string | Buffer) {
                if (chunk !== undefined) {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                }
                this.writableFinished = true;
            },
            getHeader(name: string) {
                return headers.get(name.toLowerCase());
            },
            headersSent: false,
            off() {
                return this;
            },
            on() {
                return this;
            },
            once() {
                return this;
            },
            removeListener() {
                return this;
            },
            setHeader(name: string, value: string | string[]) {
                headers.set(name.toLowerCase(), value);
                return this;
            },
            statusCode: 200,
            writableEnded: false,
            writableFinished: false,
            write(chunk: string | Buffer) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                return true;
            },
            writeHead(code: number, nextHeaders?: Record<string, string>) {
                this.statusCode = code;
                this.headersSent = true;
                for (const [k, v] of Object.entries(nextHeaders ?? {})) {
                    headers.set(k.toLowerCase(), v);
                }
                return this;
            },
        };
        const request = {
            headers: {
                accept: "application/json, text/event-stream",
                "content-type": "application/json",
                "mcp-method": "tools/call",
                "mcp-name": "task_manage",
                "mcp-protocol-version": "2026-07-28",
            },
            method: "POST",
            off() {
                return this;
            },
            on() {
                return this;
            },
            once() {
                return this;
            },
            url: "/demo/mcp/stateless",
        };
        await binding.handleRequest(request as never, response as never, {
            id: "req-budget",
            jsonrpc: "2.0",
            method: "tools/call",
            params: {
                _meta: {
                    "io.modelcontextprotocol/clientCapabilities": {},
                    "io.modelcontextprotocol/clientInfo": {
                        name: "test",
                        version: "0.0.0",
                    },
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                },
                arguments: { command: "list" },
                name: "task_manage",
            },
        });
        const body = Buffer.concat(chunks).toString("utf8");
        const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
        assert.ok(dataLine, body);
        const parsed = JSON.parse(dataLine.slice("data: ".length)) as {
            result?: { content?: Array<{ text?: string }> };
        };
        const text = parsed.result?.content?.[0]?.text ?? "";
        // task_manage default token budget is 1,000 tokens -> 3,000 characters
        assert.ok(text.length > 0 && text.length <= 3_000, `length=${text.length}`);
        const payload = JSON.parse(text) as {
            omittedTasks?: number;
            tasks?: Array<{ id?: string }>;
        };
        assert.ok(
            Array.isArray(payload.tasks) && payload.tasks.length > 0 && payload.tasks.length < 60,
        );
        assert.equal(payload.omittedTasks, 60 - payload.tasks.length);
    } finally {
        runtime.close();
    }
});

test("MCP binding honors explicit non-SSE Accept header and enforces UTF-8 maxBytes with surrogate safety on lightweight results", async () => {
    for (const [label, stdout] of [
        ["pure-cjk", "中".repeat(5_000)],
        ["mixed-cjk-ascii", "中".repeat(300) + "a".repeat(500) + "中".repeat(300)],
        ["astral-emoji", "😀".repeat(600)],
    ] as const) {
        const runtime = createToolCallRuntime({
            resolveTarget: () => ({
                dispatch: async () => ({
                    exitCode: 0,
                    stdout,
                }),
            }),
        });
        const toolSource = new TestToolSource();
        toolSource.register("demo", [bashTool]);
        const endpoint = new McpEndpoint({
            context: {
                async resolve() {
                    return contextRecord;
                },
            },
            contextMode: "stateless",
            instanceName: "demo",
            toolSource,
            tools: runtime.api,
        });
        const binding = new McpEndpointBinding(endpoint, "0.0.0", {
            byTool: { bash_run: 500 },
        });
        try {
            const chunks: Buffer[] = [];
            const headers = new Map<string, string | string[]>();
            const response = {
                destroyed: false,
                end(chunk?: string | Buffer) {
                    if (chunk !== undefined) {
                        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    }
                    this.writableFinished = true;
                },
                getHeader(name: string) {
                    return headers.get(name.toLowerCase());
                },
                headersSent: false,
                off() {
                    return this;
                },
                on() {
                    return this;
                },
                once() {
                    return this;
                },
                removeListener() {
                    return this;
                },
                setHeader(name: string, value: string | string[]) {
                    headers.set(name.toLowerCase(), value);
                    return this;
                },
                statusCode: 200,
                writableEnded: false,
                writableFinished: false,
                write(chunk: string | Buffer) {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    return true;
                },
                writeHead(code: number, nextHeaders?: Record<string, string>) {
                    this.statusCode = code;
                    this.headersSent = true;
                    for (const [k, v] of Object.entries(nextHeaders ?? {})) {
                        headers.set(k.toLowerCase(), v);
                    }
                    return this;
                },
            };
            const request = {
                headers: {
                    accept: "application/json",
                    "content-type": "application/json",
                    "mcp-method": "tools/call",
                    "mcp-name": "bash_run",
                    "mcp-protocol-version": "2026-07-28",
                },
                method: "POST",
                off() {
                    return this;
                },
                on() {
                    return this;
                },
                once() {
                    return this;
                },
                url: "/demo/mcp/stateless",
            };
            await binding.handleRequest(request as never, response as never, {
                id: `req-json-utf8-${label}`,
                jsonrpc: "2.0",
                method: "tools/call",
                params: {
                    _meta: {
                        "io.modelcontextprotocol/clientCapabilities": {},
                        "io.modelcontextprotocol/clientInfo": { name: "test", version: "0.0.0" },
                        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    },
                    arguments: { command: "echo utf8", cwd: "/tmp" },
                    name: "bash_run",
                },
            });
            assert.match(String(headers.get("content-type") ?? ""), /^application\/json\b/iu);
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                result?: { content?: Array<{ text?: string }> };
            };
            const text = parsed.result?.content?.[0]?.text ?? "";
            assert.ok(text.length > 0, label);
            // 500 tokens * 3 bytes/token = 1,500 UTF-8 bytes
            assert.ok(
                Buffer.byteLength(text, "utf8") <= 1_500,
                `${label}: utf8Bytes=${Buffer.byteLength(text, "utf8")}`,
            );
            assert.equal(
                Buffer.from(text, "utf8").toString("utf8"),
                text,
                `${label}: lone UTF-16 surrogate detected`,
            );
        } finally {
            runtime.close();
        }
    }
});
