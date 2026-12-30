import type { AttachedEnvironment, JsonValue } from "@portable-devshell/harness-contracts";
import * as DS from "@portable-devshell/shared";

import { InstanceAccessDeniedError } from "./Errors.js";

export const BRIDGE_TOOL_PREFIX = "ds_";
export const BRIDGE_INSTANCE_LIST_TOOL = "ds_instance_list";
export const BRIDGE_CODE_EVAL_TOOL = "ds_code_eval";

export interface DevShellInstanceInfo {
    readonly name: string;
    readonly ready: boolean;
    readonly enabled: boolean;
    readonly provider?: "local" | "ssh" | "docker" | "podman" | "reverse";
    readonly status?: string;
    readonly homeDirectory?: string;
    readonly remoteAllowed?: boolean;
}

export interface DevShellTarget {
    readonly instance?: string;
    readonly workspace: string;
    readonly remoteManagement?: boolean;
    readonly allowedInstances?: readonly string[];
    readonly attachedEnvironments?: readonly AttachedEnvironment[];
    readonly codeMode?: boolean;
    readonly taskHandles?: boolean;
    readonly includeInstanceList?: boolean;
    readonly taskHandleRegistry?: DS.AgentTaskHandleRegistry;
}

export interface ProjectedToolDefinition {
    readonly name: string;
    readonly devshellName: string;
    readonly description: string;
    readonly inputSchema: JsonValue;
    readonly supportsRemote: boolean;
}

export interface ProjectedToolResult {
    readonly text: string;
    readonly structured: JsonValue;
    readonly isError?: boolean;
    readonly images?: readonly DS.ExtractedToolResultImage[];
}

export function toBridgeToolName(devshellName: string): string {
    const trimmed = devshellName.trim();
    if (trimmed.startsWith(BRIDGE_TOOL_PREFIX)) return trimmed;
    const normalized = trimmed.startsWith("devshell_")
        ? trimmed.slice("devshell_".length)
        : trimmed;
    return `${BRIDGE_TOOL_PREFIX}${normalized}`;
}

export function fromBridgeToolName(toolName: string): string {
    return toolName.startsWith(BRIDGE_TOOL_PREFIX)
        ? toolName.slice(BRIDGE_TOOL_PREFIX.length)
        : toolName;
}

const INSTANCE_LIST_SCHEMA: JsonValue = DS.compactModelInputSchema(
    {
        type: "object",
        additionalProperties: false,
        properties: {},
    },
    { preserveAdditionalProperties: true },
);

export function resolveEffectiveAllowedInstances(
    primaryInstance: string,
    target: Pick<DevShellTarget, "allowedInstances" | "attachedEnvironments">,
): readonly string[] | undefined {
    if (target.allowedInstances !== undefined) {
        const set = new Set<string>([primaryInstance]);
        for (const name of target.allowedInstances) {
            const trimmed = name.trim();
            if (trimmed) set.add(trimmed);
        }
        return [...set];
    }
    if (target.attachedEnvironments !== undefined && target.attachedEnvironments.length > 0) {
        const set = new Set<string>([primaryInstance]);
        for (const env of target.attachedEnvironments) {
            const trimmed = env.instance.trim();
            if (trimmed) set.add(trimmed);
        }
        return [...set];
    }
    return undefined;
}

export function assertInstanceAllowed(
    requestedInstance: string | undefined,
    primaryInstance: string,
    allowedInstances?: readonly string[],
    allowRemote = true,
): void {
    if (requestedInstance === undefined || requestedInstance === primaryInstance) return;
    if (!allowRemote) {
        throw new InstanceAccessDeniedError(requestedInstance);
    }
    if (allowedInstances !== undefined && !allowedInstances.includes(requestedInstance)) {
        throw new InstanceAccessDeniedError(requestedInstance);
    }
}

export function projectToolsForTarget(
    rawTools: readonly DS.AgentToolDefinitionLike[],
    options: {
        readonly remoteManagement: boolean;
        readonly codeMode?: boolean;
        readonly taskHandles?: boolean;
        readonly includeInstanceList?: boolean;
    },
): ProjectedToolDefinition[] {
    const projected = DS.projectAgentModelTools(rawTools, {
        codeMode: options.codeMode !== false,
        remoteManagement: options.remoteManagement,
        taskHandles: options.taskHandles ?? true,
        preserveAdditionalProperties: true,
    });

    const result: ProjectedToolDefinition[] = projected.map((tool) => ({
        name: toBridgeToolName(tool.name),
        devshellName: tool.name,
        description: tool.description,
        inputSchema: DS.compactModelInputSchema(tool.inputSchema, {
            preserveAdditionalProperties: true,
        }),
        supportsRemote: options.remoteManagement && DS.toolSupportsRemoteInstance(tool.name),
    }));

    if (options.includeInstanceList !== false && options.remoteManagement) {
        result.unshift({
            name: BRIDGE_INSTANCE_LIST_TOOL,
            devshellName: "instance_list",
            description: "List available DevShell instances and their readiness.",
            inputSchema: INSTANCE_LIST_SCHEMA,
            supportsRemote: false,
        });
    }

    return result;
}

export function prepareProjectedToolInput(
    devshellName: string,
    input: JsonValue,
    options: {
        readonly defaultInstance: string;
        readonly taskHandles?: DS.AgentTaskHandleRegistry;
    },
): { readonly prepared: DS.JsonValue; readonly explicitCursor: boolean } {
    const explicitCursor = DS.hasExplicitAgentTaskCursor(devshellName, input);
    const prepared = DS.prepareAgentModelToolInput(devshellName, input, {
        defaultInstance: options.defaultInstance,
        ...(options.taskHandles ? { taskHandles: options.taskHandles } : {}),
    });
    return { prepared, explicitCursor };
}

export function formatProjectedToolResult(
    devshellName: string,
    rawResult: DS.JsonValue,
    options: {
        readonly defaultInstance: string;
        readonly instance?: string;
        readonly taskHandles?: DS.AgentTaskHandleRegistry;
        readonly updateCursor: boolean;
    },
): ProjectedToolResult {
    const extracted = DS.extractToolResultPresentation(rawResult);
    const projectedText = DS.projectAgentModelToolResult(devshellName, extracted.structured, {
        defaultInstance: options.defaultInstance,
        ...(options.instance ? { instance: options.instance } : {}),
        ...(options.taskHandles ? { taskHandles: options.taskHandles } : {}),
        updateCursor: options.updateCursor,
    });
    const structuredJson =
        extracted.texts.length > 0 ? JSON.stringify(extracted.structured) : undefined;
    const extraTexts = extracted.texts.filter(
        (text) => text.length > 0 && text !== projectedText && text !== structuredJson,
    );
    const structuredObj =
        typeof extracted.structured === "object" &&
        extracted.structured !== null &&
        !Array.isArray(extracted.structured)
            ? (extracted.structured as Record<string, DS.JsonValue>)
            : undefined;
    const errField = structuredObj?.error;
    const isError =
        extracted.isError === true ||
        (typeof errField === "string"
            ? errField.trim().length > 0
            : typeof errField === "object" && errField !== null);

    return {
        text: [projectedText, ...extraTexts].filter(Boolean).join("\n"),
        structured: extracted.structured,
        ...(isError ? { isError: true } : {}),
        ...(extracted.images.length > 0 ? { images: extracted.images } : {}),
    };
}
