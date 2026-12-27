import { Input } from "../../../util/Input.js";
import type { JsonValue } from "../../../types/Json.js";
import { compactModelInputSchema } from "../SchemaCompaction.js";
import {
    AGENT_TOOL_SPECS,
    CONSUMER_ONLY_INPUT_PROPERTIES,
    REMOTE_CONSUMER_ONLY_INPUT_PROPERTIES,
    REMOTE_INSTANCE_INPUT_DESCRIPTION,
    toolSupportsRemoteInstance,
    toolSupportsTaskHandles,
    type AgentModelToolDefinitionLike,
    type AgentModelToolProjectionOptions,
    type AgentToolDefinitionLike,
    type AgentToolSpec,
} from "./ToolSpecs.js";

const COMPACT_TASK_MANAGE_DESCRIPTION =
    'Manage tasks & login shells (bash_run for one-shot/services). command="list" {state?,cwd?}, command="create" {name?,cwd?}, command="close" {task} (async).';

export function modelToolsUseTaskHandles(
    tools: readonly { readonly inputSchema: unknown; readonly name: string }[],
): boolean {
    const taskTool = tools.find((tool) => toolSupportsTaskHandles(tool.name));
    if (taskTool === undefined) return false;
    const schema = taskTool.inputSchema;
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
        return false;
    }
    const properties = (schema as Record<string, unknown>).properties;
    if (typeof properties !== "object" || properties === null || Array.isArray(properties)) {
        return false;
    }
    const taskProperty = (properties as Record<string, unknown>).task;
    return (
        typeof taskProperty === "object" &&
        taskProperty !== null &&
        !Array.isArray(taskProperty) &&
        (taskProperty as Record<string, unknown>).type === "integer"
    );
}

export function projectAgentModelTools(
    tools: readonly AgentToolDefinitionLike[],
    options: AgentModelToolProjectionOptions & {
        readonly preserveAdditionalProperties?: boolean;
    } = {},
): AgentModelToolDefinitionLike[] {
    const codeMode = options.codeMode ?? true;
    const remoteManagement = options.remoteManagement ?? true;
    const taskHandles = options.taskHandles === true;
    const preserveAdditionalProperties = options.preserveAdditionalProperties === true;
    return tools
        .filter((tool) => {
            const spec = AGENT_TOOL_SPECS.get(tool.name);
            if (spec === undefined) return false;
            if (spec.optional === undefined) return true;
            if (spec.optional === "codeMode") return codeMode;
            return false;
        })
        .map((tool) => {
            const spec = AGENT_TOOL_SPECS.get(tool.name);
            if (spec === undefined) {
                throw new Error(`Missing Agent model tool projection: ${tool.name}`);
            }
            const compact = spec.compact;
            const description =
                compact === undefined
                    ? tool.description
                    : taskHandles && compact.taskHandleDescription !== undefined
                      ? compact.taskHandleDescription
                      : tool.name === "task_manage"
                        ? COMPACT_TASK_MANAGE_DESCRIPTION
                        : compact.description;
            const codeMeta =
                Input.isRecord(tool._meta) &&
                Input.isRecord(tool._meta.devshell) &&
                Input.isRecord(tool._meta.devshell.code)
                    ? tool._meta.devshell.code
                    : undefined;
            return {
                ...(codeMeta === undefined ? {} : { _meta: { devshell: { code: codeMeta } } }),
                description,
                inputSchema: projectAgentModelInputSchema(
                    tool.name,
                    tool.inputSchema,
                    tool._meta,
                    spec,
                    remoteManagement,
                    taskHandles,
                    preserveAdditionalProperties,
                ),
                name: tool.name,
            };
        });
}

export function readInputHints(meta: JsonValue | undefined): Readonly<Record<string, string>> {
    if (
        !Input.isRecord(meta) ||
        !Input.isRecord(meta.devshell) ||
        !Input.isRecord(meta.devshell.mcp)
    ) {
        return {};
    }
    const inputHints = meta.devshell.mcp.inputHints;
    if (!Input.isRecord(inputHints)) return {};
    return Object.fromEntries(
        Object.entries(inputHints).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
    );
}

function projectAgentModelInputSchema(
    toolName: string,
    schema: JsonValue,
    meta: JsonValue | undefined,
    spec: AgentToolSpec,
    remoteManagement: boolean,
    taskHandles: boolean,
    preserveAdditionalProperties: boolean,
): JsonValue {
    const allowInstance = remoteManagement && toolSupportsRemoteInstance(toolName);
    const consumerHidden = allowInstance
        ? REMOTE_CONSUMER_ONLY_INPUT_PROPERTIES
        : CONSUMER_ONLY_INPUT_PROPERTIES;
    const hidden = [...consumerHidden, ...(spec.internalInputProperties ?? [])];
    const compact = spec.compact;
    const metaHints = readInputHints(meta);
    const inputHints: Record<string, string> = {
        ...metaHints,
        ...(compact?.properties ?? {}),
        ...(taskHandles ? (compact?.taskHandleProperties ?? {}) : {}),
        ...(allowInstance ? { instance: REMOTE_INSTANCE_INPUT_DESCRIPTION } : {}),
    };
    const compacted = compactModelInputSchema(schema, {
        dropRedundantConstraints: true,
        flattenOptionalNullables: true,
        hiddenInputProperties: hidden,
        inlineSingleUseObjectDefs: true,
        inputHints,
        ...(preserveAdditionalProperties ? { preserveAdditionalProperties: true } : {}),
        preserveInputDescriptions: true,
        stripDefaults: true,
        stripUnlistedDescriptions: false,
    });
    const withRemote = allowInstance ? injectRemoteInstancePropertySchema(compacted) : compacted;
    if (!taskHandles || !spec.supportsTaskHandles) {
        return withRemote;
    }
    return projectTaskHandlePropertySchema(withRemote);
}

function injectRemoteInstancePropertySchema(schema: JsonValue): JsonValue {
    if (!Input.isRecord(schema) || schema.type !== "object") return schema;
    const properties = Input.isRecord(schema.properties) ? schema.properties : {};
    if (properties.instance !== undefined) return schema;
    return {
        ...schema,
        properties: {
            ...properties,
            instance: {
                description: REMOTE_INSTANCE_INPUT_DESCRIPTION,
                type: "string",
            },
        },
    };
}

function projectTaskHandlePropertySchema(schema: JsonValue): JsonValue {
    if (!Input.isRecord(schema) || !Input.isRecord(schema.properties)) return schema;
    const taskProp = schema.properties.task;
    if (!Input.isRecord(taskProp)) return schema;
    const updatedTaskProp: Record<string, JsonValue> = {
        ...taskProp,
        type: "integer",
    };
    delete updatedTaskProp.minLength;
    delete updatedTaskProp.maxLength;
    return {
        ...schema,
        properties: {
            ...schema.properties,
            task: updatedTaskProp,
        },
    };
}
