import {
    compactModelInputSchema,
    normalizeModelInputSchema,
    normalizeModelSchema,
    type JsonValue,
    type ToolDefinition,
} from "@portable-devshell/shared";

export interface McpTool {
    [key: string]: JsonValue | undefined;
    description: string;
    inputSchema: JsonValue;
    name: string;
    outputSchema?: JsonValue;
}

export interface McpToolSchemaAdapterOptions {
    hiddenInputProperties?: readonly string[];
    inputHints?: Readonly<Record<string, string>>;
    modelFacing?: boolean;
    omitMeta?: boolean;
    omitOutputSchema?: boolean;
    preserveInputDescriptions?: boolean;
    exposeContextOutput?: boolean;
}

export class McpToolSchemaUnavailableError extends Error {
    readonly code = "mcp.toolSchemaUnavailable";

    constructor(toolName: string) {
        super(`Tool schema unavailable for ${toolName}.`);
        this.name = "McpToolSchemaUnavailableError";
    }
}

const commentOutputSchema: JsonValue = {
    description: "Actionable notes.",
    items: { minLength: 1, type: "string" },
    type: "array",
};

const COMMON_MODEL_INPUT_HINTS: Readonly<Record<string, string>> = {
    ctxId: "Current Context ID.",
    explanation: "Why this call is useful.",
    instance: "Managed instance name.",
    purpose: "Intended outcome.",
};

export function withMcpCommentOutputSchema(
    tool: ToolDefinition,
): ToolDefinition {
    if (
        !isRecord(tool.outputSchema) ||
        !isObjectSchemaType(tool.outputSchema.type)
    ) {
        throw new McpToolSchemaUnavailableError(tool.name);
    }
    return {
        ...tool,
        outputSchema: {
            ...tool.outputSchema,
            properties: {
                ...(isRecord(tool.outputSchema.properties)
                    ? tool.outputSchema.properties
                    : {}),
                comment: commentOutputSchema,
            },
        },
    };
}

export class McpToolSchemaAdapter {
    toMcpTool(
        tool: ToolDefinition,
        description: string,
        options: McpToolSchemaAdapterOptions = {},
    ): McpTool {
        if (tool.inputSchema === undefined || tool.outputSchema === undefined) {
            throw new McpToolSchemaUnavailableError(tool.name);
        }

        const modelFacing = options.modelFacing === true;

        return {
            ...(options.omitMeta === true || tool._meta === undefined
                ? {}
                : { _meta: tool._meta }),
            description,
            inputSchema: modelFacing
                ? compactModelInputSchema(tool.inputSchema, {
                      flattenOptionalNullables: true,
                      ...(options.hiddenInputProperties === undefined
                          ? {}
                          : {
                                hiddenInputProperties:
                                    options.hiddenInputProperties,
                            }),
                      inlineSingleUseObjectDefs: true,
                      inputHints: {
                          ...COMMON_MODEL_INPUT_HINTS,
                          ...(options.inputHints ?? {}),
                      },
                      preserveInputDescriptions:
                          options.preserveInputDescriptions === true,
                      stripUnlistedDescriptions: true,
                  })
                : normalizeModelInputSchema(tool.inputSchema),
            name: tool.name,
            ...(options.omitOutputSchema === true
                ? {}
                : {
                      outputSchema: modelFacing
                          ? options.exposeContextOutput === true
                              ? {
                                    type: "object",
                                    properties: {
                                        ctxId: { type: "string", minLength: 1 },
                                    },
                                }
                              : { type: "object" }
                          : normalizeModelSchema(tool.outputSchema),
                  }),
        };
    }
}

function isObjectSchemaType(type: JsonValue | undefined): boolean {
    return (
        type === undefined ||
        type === "object" ||
        (Array.isArray(type) && type.includes("object"))
    );
}

function isRecord(
    value: JsonValue | undefined,
): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
