import assert from "node:assert/strict";
import { createServer, type Server as HttpServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
    createToolCallRuntime,
    type JsonValue,
    type ToolDefinition,
} from "@portable-devshell/shared";

import { CodeService } from "../../../src/code/Service.js";
import { codeEvalToolName } from "../../../src/code/tool/Definition.js";
import { installCodeTools } from "../../../src/code/tool/Installer.js";
import { CodeExtensionObjectService } from "../../../src/extension/api/point/code/Service.js";
import { createExtensionRuntime } from "../../../src/extension/index.js";
import { InstanceChangeHub } from "../../../src/instance/Change.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";
import { createToolCallRegistry } from "../../../src/toolcall/index.js";

const mcpExtensionDirectory = () =>
    fileURLToPath(
        new URL("../../../../../extensions/mcp/dist/builtin", import.meta.url),
    );

interface ExternalMcpServerFixture {
    readonly initializeCount: () => number;
    readonly url: string;
    close(): Promise<void>;
}

async function startExternalMcpServer(): Promise<ExternalMcpServerFixture> {
    let initializes = 0;
    const server = createServer((req, res) => {
        if (req.url !== "/mcp") {
            res.writeHead(404).end();
            return;
        }
        if (req.method !== "POST") {
            res.writeHead(405).end();
            return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                id?: number | string;
                method?: string;
                params?: { arguments?: Record<string, unknown>; name?: string };
            };
            if (body.method === "notifications/initialized") {
                res.writeHead(202).end();
                return;
            }
            if (body.method === "initialize") {
                initializes += 1;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                    JSON.stringify({
                        id: body.id,
                        jsonrpc: "2.0",
                        result: {
                            capabilities: { tools: {} },
                            protocolVersion: "2025-03-26",
                            serverInfo: { name: "math-mcp", version: "1.0.0" },
                        },
                    }),
                );
                return;
            }
            if (body.method === "tools/list") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                    JSON.stringify({
                        id: body.id,
                        jsonrpc: "2.0",
                        result: {
                            tools: [
                                {
                                    description: "Add two numbers.",
                                    inputSchema: {
                                        properties: {
                                            a: { type: "number" },
                                            b: { type: "number" },
                                        },
                                        required: ["a", "b"],
                                        type: "object",
                                    },
                                    name: "add",
                                },
                                {
                                    description: "Echo a label.",
                                    inputSchema: {
                                        properties: { label: { type: "string" } },
                                        required: ["label"],
                                        type: "object",
                                    },
                                    name: "echo",
                                },
                            ],
                        },
                    }),
                );
                return;
            }
            if (body.method === "tools/call") {
                const name = body.params?.name;
                const args = body.params?.arguments ?? {};
                if (name === "add") {
                    const sum = Number(args.a ?? 0) + Number(args.b ?? 0);
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(
                        JSON.stringify({
                            id: body.id,
                            jsonrpc: "2.0",
                            result: {
                                content: [{ text: String(sum), type: "text" }],
                                structuredContent: { sum },
                            },
                        }),
                    );
                    return;
                }
                if (name === "echo") {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(
                        JSON.stringify({
                            id: body.id,
                            jsonrpc: "2.0",
                            result: {
                                content: [{ text: String(args.label ?? ""), type: "text" }],
                            },
                        }),
                    );
                    return;
                }
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    error: { code: -32601, message: `Unknown method: ${body.method}` },
                    id: body.id,
                    jsonrpc: "2.0",
                }),
            );
        });
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
        throw new Error("Expected TCP address.");
    }
    return {
        close: () =>
            new Promise<void>((resolve, reject) => {
                (server as HttpServer).close((err) =>
                    err === undefined ? resolve() : reject(err),
                );
            }),
        initializeCount: () => initializes,
        url: `http://127.0.0.1:${addr.port}/mcp`,
    };
}

test("Full-chain Code Mode + real mcp extension + external HTTP MCP + code_eval MCP tool", async (t) => {
    const externalMcp = await startExternalMcpServer();
    const home = await mkdtemp(join(tmpdir(), "devshell-code-full-"));
    const extensions = createExtensionRuntime({
        instanceRuntime: () => {
            throw new Error("unused");
        },
        instances: new InstanceRegistry([]),
        pathOptions: { homeDirectory: home },
        readToolCalls: async () => [],
    });
    t.after(async () => {
        await extensions.stop().catch(() => undefined);
        await externalMcp.close().catch(() => undefined);
        await rm(home, { force: true, recursive: true }).catch(() => undefined);
    });

    await extensions.start();
    await extensions.installBuiltin("mcp", mcpExtensionDirectory());

    const code = new CodeService({
        providers: [new CodeExtensionObjectService(extensions)],
    });

    // 1. Native Code Mode adds profile, opens a scoped handle, introspects .d.ts, and pipelines concurrent calls over ONE connection
    const nativeResult = await code.eval(
        {
            source: `
                await devshell.mcp.add({ name: "math", url: ${JSON.stringify(externalMcp.url)} });
                const math = devshell.mcp("math");
                const [dts, r1, r2] = await Promise.all([
                    math.help("add"),
                    math.add({ a: 2, b: 3 }),
                    math.add({ a: 10, b: 20 }),
                ]);
                return {
                    dtsHasAdd: dts.includes("add("),
                    dtsExcludesEcho: !dts.includes("echo("),
                    sums: [r1.structuredContent.sum, r2.structuredContent.sum],
                };
            `,
        },
        {
            principal: {
                audience: "native",
                instance: "local",
                localOwner: true,
                requestId: "req-native-1",
            },
        },
    );
    assert.deepEqual(nativeResult.value, {
        dtsExcludesEcho: true,
        dtsHasAdd: true,
        sums: [5, 30],
    });
    assert.equal(
        externalMcp.initializeCount(),
        1,
        "scoped handle must reuse a single MCP client connection across concurrent calls",
    );

    // 2. Model Code Mode via `code_eval` MCP tool can call external MCP tools but cannot mutate profiles
    const definitions: ToolDefinition[] = [];
    const toolRuntime = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async (request) => {
                if (request.execute === undefined) throw new Error("no execute");
                return (await request.execute(
                    request.callId,
                    request.value.payload,
                    request.value,
                )) as JsonValue;
            },
        }),
    });
    const fakeInstance = {
        config: {
            mcpEnabled: true,
            modelExtensions: ["mcp"],
            name: "demo-local",
            provider: "local",
        },
        toolCallHooks: toolRuntime.hooks,
        toolDefinitions: {
            list: () => definitions,
            register: (next: readonly ToolDefinition[]) => {
                const slot = [...next];
                definitions.push(...slot);
                return { dispose: () => undefined, replace: () => undefined };
            },
        },
    };
    const instances = new InstanceRegistry([fakeInstance as never]);
    const changes = new InstanceChangeHub();
    const toolRegistry = createToolCallRegistry();
    const unbind = toolRegistry.bind({
        changes,
        instances: {
            list: () => instances.list() as never,
            onAdding: (install) => instances.onAdding(install as never),
        },
    });
    const uninstall = installCodeTools(code, instances, changes, toolRegistry);
    t.after(() => {
        uninstall();
        unbind();
    });

    const modelEval = (await toolRuntime.api.call(
        "demo-local",
        codeEvalToolName,
        {
            source: `
                const math = devshell.mcp("math");
                const r = await math.add({ a: 7, b: 8 });
                return r.structuredContent.sum;
            `,
        },
        {
            ctxId: "ctx-model-1",
            source: "mcp",
            workspace: "/repo",
        },
    )) as { hasValue: boolean; mode: string; value: number };
    assert.equal(modelEval.mode, "eval");
    assert.equal(modelEval.value, 15);

    // Model cannot call native-only mcp.add
    await assert.rejects(
        toolRuntime.api.call(
            "demo-local",
            codeEvalToolName,
            {
                source: 'await devshell.mcp.add({ name: "evil", url: "http://127.0.0.1:9/mcp" })',
            },
            {
                ctxId: "ctx-model-1",
                source: "mcp",
                workspace: "/repo",
            },
        ),
        /Unknown method: devshell\.mcp\.add/u,
    );
});
