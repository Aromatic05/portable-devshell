import {
    createRemoteError,
    type JsonValue,
    type ToolCallProvenance,
    type ToolDefinition,
    controlErrorCodes,
} from "@portable-devshell/shared";

import { McpToolSchemaUnavailableError } from "./Schema.js";

export function withMcpContextId(
    tool: ToolDefinition,
    description = "Context ID returned by environ_info in explicit Context mode.",
    required = true,
): ToolDefinition {
    return withInputProperty(
        tool,
        "ctxId",
        {
            description,
            minLength: 1,
            type: "string",
        },
        required,
    );
}

const MCP_PURPOSE_MAX_LENGTH = 160;
const MCP_EXPLANATION_MAX_LENGTH = 1000;

export function withMcpProvenance(tool: ToolDefinition): ToolDefinition {
    return withInputProperty(
        withInputProperty(tool, "purpose", {
            description:
                "Briefly state the intended outcome of this tool call. Do not just restate the tool or command.",
            maxLength: MCP_PURPOSE_MAX_LENGTH,
            minLength: 1,
            type: "string",
        }),
        "explanation",
        {
            description:
                "Optionally state why this tool call is useful now, including relevant observations or prior results.",
            maxLength: MCP_EXPLANATION_MAX_LENGTH,
            minLength: 1,
            type: "string",
        },
    );
}

export function readMcpProvenanceInput(input: JsonValue): {
    input: JsonValue;
    provenance: ToolCallProvenance;
} {
    if (!isRecord(input)) return { input, provenance: {} };
    const hasPurpose = Object.hasOwn(input, "purpose");
    const hasExplanation = Object.hasOwn(input, "explanation");
    if (!hasPurpose && !hasExplanation) return { input, provenance: {} };
    const purpose = optionalBoundedString(
        input.purpose,
        "purpose",
        MCP_PURPOSE_MAX_LENGTH,
    );
    const explanation = optionalBoundedString(
        input.explanation,
        "explanation",
        MCP_EXPLANATION_MAX_LENGTH,
    );
    const {
        purpose: _purpose,
        explanation: _explanation,
        ...toolInput
    } = input;
    return {
        input: toolInput,
        provenance: {
            ...(explanation === undefined ? {} : { explanation }),
            ...(purpose === undefined ? {} : { purpose }),
        },
    };
}

export function withMcpInstanceTarget(tool: ToolDefinition): ToolDefinition {
    return withInputProperty(tool, "instance", {
        description: "Managed instance name from devshell instance list.",
        minLength: 1,
        type: "string",
    });
}

export const statelessCwdHint = "Required absolute working directory on the Worker.";

export function withStatelessCwd(tool: ToolDefinition): ToolDefinition {
    return withInputProperty(tool, "cwd", {
        description: statelessCwdHint, minLength: 1, type: "string",
    }, true);
}

export const statelessWorkspaceHint =
    "Required absolute workspace directory on the Worker when evaluating `source` (optional when using `describe`).";

export function withStatelessWorkspace(tool: ToolDefinition): ToolDefinition {
    return withInputProperty(tool, "workspace", {
        description: statelessWorkspaceHint,
        minLength: 1,
        type: "string",
    });
}

export function readMcpRoutedInput(
    input: JsonValue,
    instanceRoutingEnabled: boolean,
    defaultInstance: string,
): { input: JsonValue; instance: string } {
    if (!isRecord(input)) {
        return { input, instance: defaultInstance };
    }
    const target = input.instance;
    if (target === undefined) {
        return { input, instance: defaultInstance };
    }
    if (!instanceRoutingEnabled) {
        throw invalidArguments(
            "The instance argument is only available when instance management is exposed.",
        );
    }
    if (typeof target !== "string" || target.trim().length === 0) {
        throw invalidArguments("instance must be a non-empty string.");
    }
    const { instance: _ignored, ...workerInput } = input;
    return { input: workerInput, instance: target.trim() };
}

function withInputProperty(
    tool: ToolDefinition,
    name: string,
    property: Record<string, JsonValue>,
    requiredProperty = false,
): ToolDefinition {
    if (!isRecord(tool.inputSchema)) {
        throw new McpToolSchemaUnavailableError(tool.name);
    }
    const inputSchema = structuredClone(tool.inputSchema);
    if (
        !addInputProperty(
            inputSchema,
            inputSchema,
            name,
            property,
            requiredProperty,
        )
    ) {
        throw new McpToolSchemaUnavailableError(tool.name);
    }
    return {
        ...tool,
        inputSchema,
    };
}

function addInputProperty(
    root: Record<string, JsonValue>,
    schema: Record<string, JsonValue>,
    name: string,
    property: Record<string, JsonValue>,
    requiredProperty: boolean,
): boolean {
    if (schema.type === "object" || isRecord(schema.properties)) {
        const properties = isRecord(schema.properties) ? schema.properties : {};
        schema.properties = { ...properties, [name]: property };
        if (requiredProperty) {
            const required = Array.isArray(schema.required)
                ? schema.required.filter(
                      (entry): entry is string => typeof entry === "string",
                  )
                : [];
            schema.required = required.includes(name)
                ? required
                : [...required, name];
        }
        return true;
    }

    const variants = Array.isArray(schema.anyOf)
        ? schema.anyOf
        : Array.isArray(schema.oneOf)
          ? schema.oneOf
          : undefined;
    if (variants === undefined) return false;

    let changed = false;
    for (const variant of variants) {
        if (!isRecord(variant)) continue;
        const target =
            typeof variant.$ref === "string"
                ? resolveLocalDefinition(root, variant.$ref)
                : variant;
        if (target !== undefined) {
            changed =
                addInputProperty(
                    root,
                    target,
                    name,
                    property,
                    requiredProperty,
                ) || changed;
        }
    }
    return changed;
}

function resolveLocalDefinition(
    root: Record<string, JsonValue>,
    reference: string,
): Record<string, JsonValue> | undefined {
    const prefix = "#/$defs/";
    if (!reference.startsWith(prefix) || !isRecord(root.$defs))
        return undefined;
    const definition = root.$defs[reference.slice(prefix.length)];
    return isRecord(definition) ? definition : undefined;
}

function optionalString(
    value: JsonValue | undefined,
    field: string,
): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    if (typeof value !== "string" || value.trim().length === 0) {
        throw invalidArguments(`${field} must be a non-empty string.`);
    }
    return value.trim();
}

function optionalBoundedString(
    value: JsonValue | undefined,
    field: string,
    maxLength: number,
): string | undefined {
    const normalized = optionalString(value, field);
    if (normalized !== undefined && normalized.length > maxLength) {
        throw invalidArguments(
            `${field} must be at most ${maxLength} characters.`,
        );
    }
    return normalized;
}

function invalidArguments(message: string) {
    return createRemoteError({
        code: controlErrorCodes.invalidTarget,
        message,
        retryable: false,
    });
}

function isRecord(
    value: JsonValue | undefined,
): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
