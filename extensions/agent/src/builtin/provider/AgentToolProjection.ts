import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    AgentTaskHandleRegistry,
    extractToolResultPresentation,
    hasExplicitAgentTaskCursor,
    isAgentCodeModeEnabled,
    isAgentRemoteEnabled,
    modelToolsUseTaskHandles,
    prepareAgentModelToolInput as prepareSharedAgentModelToolInput,
    projectAgentModelToolResult as projectSharedAgentModelToolResult,
    projectAgentModelTools as projectSharedAgentModelTools,
    type AgentModelToolProjectionOptions,
    type AgentModelToolResultProjectionOptions,
    type AgentTaskHandle,
    type JsonValue,
    type PrepareAgentModelToolInputOptions,
} from "@portable-devshell/shared";

import type {
    AgentModelToolDefinition,
    AgentToolDefinition,
} from "./AgentToolSession.js";

export {
    AgentTaskHandleRegistry,
    extractToolResultPresentation,
    hasExplicitAgentTaskCursor,
    isAgentCodeModeEnabled,
    isAgentRemoteEnabled,
    modelToolsUseTaskHandles,
    type AgentModelToolProjectionOptions,
    type AgentModelToolResultProjectionOptions,
    type AgentTaskHandle,
    type PrepareAgentModelToolInputOptions,
};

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
    options?: PrepareAgentModelToolInputOptions,
): ExtensionJsonValue {
    return prepareSharedAgentModelToolInput(
        toolName,
        params,
        options,
    ) as ExtensionJsonValue;
}

export function projectAgentModelToolResult(
    toolName: string,
    value: ExtensionJsonValue,
    options?: AgentModelToolResultProjectionOptions,
): string {
    return projectSharedAgentModelToolResult(
        toolName,
        value as JsonValue,
        options,
    );
}
