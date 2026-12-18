import assert from "node:assert/strict";
import test from "node:test";
import {
    McpEndpointCatalog,
    McpToolSchemaAdapter,
    mcpToolAnnotations,
    mcpToolInvocationStatus,
    mcpToolTitle,
} from "@portable-devshell/mcp/testing";
import type { ToolDefinition, JsonValue } from "@portable-devshell/shared";

{
    const bashRun: ToolDefinition = {
        description: "Run shell",
        group: "bash",
        inputSchema: { type: "object" },
        name: "bash_run",
        outputSchema: { type: "object" },
        requiredCapabilities: ["execute"],
    };

    const extensionToolMeta: JsonValue = {
        devshell: {
            mcp: {
                annotations: {
                    destructiveHint: false,
                    idempotentHint: false,
                    openWorldHint: false,
                    readOnlyHint: false,
                },
                extensionTool: true,
                preserveInputDescriptions: true,
                title: "Message user",
            },
        },
    };

    const readOnlyClosedMeta: JsonValue = {
        devshell: {
            mcp: {
                annotations: {
                    destructiveHint: false,
                    idempotentHint: true,
                    openWorldHint: false,
                    readOnlyHint: true,
                },
                title: "Read resource",
            },
        },
    };

    test("MCP safety annotations come from tool metadata with conservative defaults", () => {
        assert.deepEqual(mcpToolAnnotations(readOnlyClosedMeta), {
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
            readOnlyHint: true,
        });
        assert.deepEqual(mcpToolAnnotations(extensionToolMeta), {
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: false,
            readOnlyHint: false,
        });
        assert.deepEqual(mcpToolAnnotations(), {
            destructiveHint: true,
            idempotentHint: false,
            openWorldHint: true,
            readOnlyHint: false,
        });
    });

    test("MCP tools expose concise human-readable titles with a safe fallback", () => {
        assert.equal(mcpToolTitle("resource_read", readOnlyClosedMeta), "Read resource");
        assert.equal(mcpToolTitle("progress_report", extensionToolMeta), "Message user");
        assert.equal(mcpToolTitle("future_unknown"), "Future unknown");
    });

    test("ChatGPT invocation status comes from tool metadata", () => {
        assert.deepEqual(
            mcpToolInvocationStatus({
                devshell: {
                    mcp: {
                        invoked: "Answer received",
                        invoking: "Waiting for your answer…",
                    },
                },
            }),
            {
                invoked: "Answer received",
                invoking: "Waiting for your answer…",
            },
        );
        assert.equal(mcpToolInvocationStatus(), undefined);
    });

    test("McpToolSchemaAdapter rejects missing schema", () => {
        const adapter = new McpToolSchemaAdapter();
        assert.throws(
            () => adapter.toMcpTool({ ...bashRun, inputSchema: undefined } as never, "Run shell"),
            /Tool schema unavailable/u,
        );
    });

    test("McpToolSchemaAdapter removes non-standard numeric formats", () => {
        const adapter = new McpToolSchemaAdapter();
        const tool = adapter.toMcpTool(
            {
                ...bashRun,
                inputSchema: {
                    properties: {
                        line: { format: "int64", type: "integer" },
                        nested: {
                            items: {
                                format: "uint8",
                                type: ["integer", "null"],
                            },
                            type: "array",
                        },
                    },
                    type: "object",
                },
            },
            "Run shell",
        );
        assert.deepEqual(tool.inputSchema, {
            properties: {
                line: { type: "integer" },
                nested: { items: { type: ["integer", "null"] }, type: "array" },
            },
            type: "object",
        });
    });

    test("McpToolSchemaAdapter flattens referenced object unions for MCP clients", () => {
        const adapter = new McpToolSchemaAdapter();
        const tool = adapter.toMcpTool(
            {
                ...bashRun,
                inputSchema: {
                    $defs: {
                        Pane: {
                            additionalProperties: false,
                            properties: {
                                ctxId: { type: "string" },
                                input: { type: "string" },
                                pane: { type: "string" },
                            },
                            required: ["pane", "input", "ctxId"],
                            type: "object",
                        },
                        Task: {
                            additionalProperties: false,
                            properties: {
                                ctxId: { type: "string" },
                                input: { type: "string" },
                                task: { type: "string" },
                            },
                            required: ["task", "input", "ctxId"],
                            type: "object",
                        },
                    },
                    anyOf: [{ $ref: "#/$defs/Task" }, { $ref: "#/$defs/Pane" }],
                },
            },
            "Run shell",
        );
        const schema = tool.inputSchema as {
            anyOf?: unknown;
            properties?: Record<string, unknown>;
            required?: string[];
            type?: string;
        };
        assert.equal(schema.anyOf, undefined);
        assert.equal(schema.type, "object");
        assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), [
            "ctxId",
            "input",
            "pane",
            "task",
        ]);
        assert.deepEqual(schema.required?.sort(), ["ctxId", "input"]);
    });

    test("McpToolSchemaAdapter hides metadata-selected fields only from model-facing schema", () => {
        const adapter = new McpToolSchemaAdapter();
        const processInput: ToolDefinition = {
            ...bashRun,
            name: "task_input",
            inputSchema: {
                $defs: {
                    Pane: {
                        additionalProperties: false,
                        properties: {
                            input: { type: "string" },
                            pane: { type: "string" },
                        },
                        required: ["pane", "input"],
                        type: "object",
                    },
                    Task: {
                        additionalProperties: false,
                        properties: {
                            input: { type: "string" },
                            line: { type: "integer" },
                            task: { type: "string" },
                            waitMs: { type: "integer" },
                        },
                        required: ["task", "input"],
                        type: "object",
                    },
                },
                anyOf: [{ $ref: "#/$defs/Task" }, { $ref: "#/$defs/Pane" }],
            },
        };

        const canonical = adapter.toMcpTool(processInput, "Send input");
        const model = adapter.toMcpTool(processInput, "Send input", {
            hiddenInputProperties: ["line", "waitMs"],
            modelFacing: true,
        });
        const canonicalProperties = (
            canonical.inputSchema as { properties?: Record<string, unknown> }
        ).properties;
        const modelProperties = (model.inputSchema as { properties?: Record<string, unknown> })
            .properties;

        assert.notEqual(canonicalProperties?.line, undefined);
        assert.notEqual(canonicalProperties?.waitMs, undefined);
        assert.deepEqual(Object.keys(modelProperties ?? {}).sort(), ["input", "pane", "task"]);
    });

    test("McpToolSchemaAdapter removes model-unsupported composition constraints recursively", () => {
        const adapter = new McpToolSchemaAdapter();
        const tool = adapter.toMcpTool(
            {
                ...bashRun,
                inputSchema: {
                    additionalProperties: false,
                    properties: {
                        items: {
                            contains: {
                                properties: { status: { const: "active" } },
                                type: "object",
                            },
                            items: {
                                additionalProperties: false,
                                allOf: [
                                    {
                                        if: {
                                            properties: {
                                                status: { const: "blocked" },
                                            },
                                        },
                                        then: { required: ["detail"] },
                                    },
                                ],
                                properties: {
                                    detail: { type: "string" },
                                    id: { type: "string" },
                                    status: {
                                        enum: ["active", "blocked"],
                                        type: "string",
                                    },
                                },
                                required: ["id", "status"],
                                type: "object",
                            },
                            maxContains: 1,
                            minContains: 0,
                            type: "array",
                        },
                    },
                    required: ["items"],
                    type: "object",
                },
                outputSchema: {
                    additionalProperties: false,
                    properties: {
                        source: {
                            additionalProperties: false,
                            oneOf: [
                                {
                                    not: { required: ["path"] },
                                    required: ["handle"],
                                },
                                {
                                    not: { required: ["handle"] },
                                    required: ["path"],
                                },
                            ],
                            properties: {
                                handle: { type: "string" },
                                path: { type: "string" },
                            },
                            type: "object",
                        },
                    },
                    required: ["source"],
                    type: "object",
                },
            },
            "Run shell",
        );

        const input = tool.inputSchema as {
            properties?: {
                items?: {
                    contains?: unknown;
                    items?: Record<string, unknown>;
                    maxContains?: unknown;
                    minContains?: unknown;
                };
            };
        };
        const item = input.properties?.items?.items;
        assert.notEqual(item, undefined);
        assert.equal(item?.allOf, undefined);
        assert.deepEqual(Object.keys((item?.properties as Record<string, unknown>) ?? {}).sort(), [
            "detail",
            "id",
            "status",
        ]);
        assert.equal(input.properties?.items?.contains, undefined);
        assert.equal(input.properties?.items?.minContains, undefined);
        assert.equal(input.properties?.items?.maxContains, undefined);

        const output = tool.outputSchema as {
            properties?: { source?: Record<string, unknown> };
        };
        assert.equal(output.properties?.source?.oneOf, undefined);
        assert.deepEqual(
            Object.keys(
                (output.properties?.source?.properties as Record<string, unknown>) ?? {},
            ).sort(),
            ["handle", "path"],
        );
    });

    test("McpToolSchemaAdapter compacts model-facing prose and output schemas", () => {
        const adapter = new McpToolSchemaAdapter();
        const tool = adapter.toMcpTool(
            {
                ...bashRun,
                inputSchema: {
                    $defs: {
                        Unused: {
                            properties: { stale: { type: "string" } },
                            type: "object",
                        },
                        Used: { enum: ["safe"], type: "string" },
                    },
                    $schema: "https://json-schema.org/draft/2020-12/schema",
                    additionalProperties: false,
                    properties: {
                        command: {
                            description: "Shell command to execute.",
                            type: "string",
                        },
                        cwd: {
                            description:
                                "A deliberately verbose working-directory description that should be replaced.",
                            type: "string",
                        },
                        mode: { $ref: "#/$defs/Used" },
                        purpose: {
                            description: "A deliberately verbose provenance description.",
                            maxLength: 160,
                            type: "string",
                        },
                    },
                    required: ["command"],
                    title: "VerboseInputTitle",
                    type: "object",
                },
                outputSchema: {
                    properties: { stdout: { type: "string" } },
                    required: ["stdout"],
                    type: "object",
                },
            },
            "Run shell",
            {
                inputHints: {
                    cwd: "Working directory.",
                },
                modelFacing: true,
            },
        );

        const properties = (
            tool.inputSchema as {
                properties?: Record<string, { description?: string }>;
            }
        ).properties;
        assert.equal(properties?.command?.description, undefined);
        assert.equal(properties?.cwd?.description, "Working directory.");
        assert.equal(properties?.purpose?.description, "Intended outcome.");
        const input = tool.inputSchema as Record<string, unknown>;
        assert.equal(input.$schema, undefined);
        assert.equal(input.title, undefined);
        assert.deepEqual((properties?.mode as unknown as { enum: string[] })?.enum, ["safe"]);
        assert.equal(input.$defs, undefined);
        assert.deepEqual(tool.outputSchema, { type: "object" });
    });

    test("MCP model schema expands nested scalar enums and inlines single-use object references", () => {
        const adapter = new McpToolSchemaAdapter();
        const tool = adapter.toMcpTool(
            {
                ...bashRun,
                name: "file_read",
                inputSchema: {
                    type: "object",
                    properties: {
                        files: { type: "array", items: { $ref: "#/$defs/FileRequest" } },
                    },
                    $defs: {
                        FileRequest: {
                            type: "object",
                            properties: {
                                view: { $ref: "#/$defs/View", default: "auto" },
                            },
                        },
                        View: { type: "string", enum: ["auto", "content", "metadata", "outline"] },
                    },
                },
            },
            "Read files",
            { modelFacing: true },
        );
        const schema = tool.inputSchema as {
            $defs?: Record<string, unknown>;
            properties?: {
                files?: {
                    items?: {
                        properties?: Record<string, { enum?: string[]; default?: string }>;
                    };
                };
            };
        };
        assert.deepEqual(schema.properties?.files?.items?.properties?.view?.enum, [
            "auto",
            "content",
            "metadata",
            "outline",
        ]);
        assert.equal(schema.properties?.files?.items?.properties?.view?.default, "auto");
        assert.equal(schema.$defs, undefined);
    });
    test("MCP model schema simplifies optional nullables and inlines single-use object defs without altering required nulls", () => {
        const adapter = new McpToolSchemaAdapter();
        const source: ToolDefinition = {
            ...bashRun,
            name: "bash_run",
            inputSchema: {
                type: "object",
                properties: {
                    wait: {
                        anyOf: [{ $ref: "#/$defs/WaitMode" }, { type: "null" }],
                    },
                    scope: {
                        anyOf: [
                            { type: "string", enum: ["workspace", "instance"] },
                            { type: "null" },
                        ],
                    },
                    mode: {
                        anyOf: [{ $ref: "#/$defs/Mode" }, { type: "null" }],
                    },
                    requiredNullable: {
                        anyOf: [{ $ref: "#/$defs/WaitMode" }, { type: "null" }],
                    },
                    complex: {
                        anyOf: [{ $ref: "#/$defs/Complex" }, { type: "null" }],
                    },
                    nested: { $ref: "#/$defs/Nested" },
                },
                required: ["requiredNullable"],
                $defs: {
                    WaitMode: {
                        oneOf: [
                            { type: "string", enum: ["block"] },
                            { type: "string", enum: ["nonblock"] },
                        ],
                    },
                    Mode: { type: "string", enum: ["auto", "manual"] },
                    Complex: { type: "object", properties: { id: { type: "string" } } },
                    Nested: {
                        type: "object",
                        properties: {
                            mode: { anyOf: [{ $ref: "#/$defs/Mode" }, { type: "null" }] },
                        },
                    },
                },
            },
        };
        const canonical = adapter.toMcpTool(source, "Run task");
        const model = adapter.toMcpTool(source, "Run task", { modelFacing: true });
        const original = canonical.inputSchema as Record<string, Record<string, JsonValue>>;
        const schema = model.inputSchema as Record<string, Record<string, JsonValue>>;
        const props = schema.properties as Record<string, Record<string, JsonValue>>;
        assert.deepEqual((original.properties.wait as Record<string, JsonValue>).anyOf, [
            { $ref: "#/$defs/WaitMode" },
            { type: "null" },
        ]);
        assert.deepEqual(props.wait, { type: "string", enum: ["block", "nonblock"] });
        assert.deepEqual(props.scope, { type: "string", enum: ["workspace", "instance"] });
        assert.deepEqual(props.mode, { type: "string", enum: ["auto", "manual"] });
        assert.deepEqual(props.requiredNullable.anyOf, [
            { type: "string", enum: ["block", "nonblock"] },
            { type: "null" },
        ]);
        assert.deepEqual(props.complex, {
            type: "object",
            properties: { id: { type: "string" } },
        });
        const nested = (props.nested as Record<string, Record<string, JsonValue>>).properties;
        assert.deepEqual(nested.mode, { type: "string", enum: ["auto", "manual"] });
        assert.equal(schema.$defs, undefined);
    });
}
