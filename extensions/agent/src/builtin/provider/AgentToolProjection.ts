import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    isAgentCodeModeEnabled,
    prepareAgentModelToolInput as prepareSharedAgentModelToolInput,
    projectAgentModelToolResult as projectSharedAgentModelToolResult,
    projectAgentModelTools as projectSharedAgentModelTools,
    type AgentModelToolProjectionOptions,
    type JsonValue,
} from "@portable-devshell/shared";

import type {
    AgentModelToolDefinition,
    AgentToolDefinition,
} from "./AgentToolSession.js";

export { isAgentCodeModeEnabled, type AgentModelToolProjectionOptions };

export function projectAgentModelTools(
    tools: readonly AgentToolDefinition[],
    options: AgentModelToolProjectionOptions = {},
): AgentModelToolDefinition[] {
    return projectSharedAgentModelTools(
        tools.map((tool) => ({
            ...(tool._meta === undefined
                ? {}
                : { _meta: tool._meta as JsonValue }),
            description: tool.description,
            inputSchema: tool.inputSchema as JsonValue,
            name: tool.name,
        })),
        options,
    ).map((tool) => ({
        description: tool.description,
        inputSchema: tool.inputSchema as ExtensionJsonValue,
        name: tool.name,
    }));
}

export function prepareAgentModelToolInput(
    toolName: string,
    params: unknown,
): ExtensionJsonValue {
    return prepareSharedAgentModelToolInput(
        toolName,
        params,
    ) as ExtensionJsonValue;
}

export function projectAgentModelToolResult(
    toolName: string,
    value: ExtensionJsonValue,
): string {
    return projectSharedAgentModelToolResult(toolName, value as JsonValue);
}
