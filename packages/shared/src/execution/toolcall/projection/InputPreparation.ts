import type { JsonValue } from "../../../types/Json.js";
import {
    AGENT_TOOL_SPECS,
    normalizeRemoteHandleInstance,
    stripDevshellPrefix,
    toolSupportsTaskHandles,
    type PrepareAgentModelToolInputOptions,
} from "./ToolSpecs.js";

export function hasExplicitAgentTaskCursor(
    toolName: string,
    params: unknown,
): boolean {
    const normalized = stripDevshellPrefix(toolName);
    if (normalized !== "task_input") return false;
    if (typeof params !== "object" || params === null || Array.isArray(params)) {
        return false;
    }
    const cursor = (params as Record<string, unknown>).cursor;
    return typeof cursor === "string" && cursor.length > 0;
}

export function prepareAgentModelToolInput(
    toolName: string,
    params: unknown,
    options: PrepareAgentModelToolInputOptions = {},
): JsonValue {
    const input = asJsonValue(params);
    if (input === null || Array.isArray(input) || typeof input !== "object") {
        return input;
    }
    const normalized = stripDevshellPrefix(toolName);
    const spec = AGENT_TOOL_SPECS.get(normalized);
    const taskHandles = options.taskHandles;
    const withDefaults: Record<string, JsonValue> =
        spec?.defaultInputOverrides === undefined
            ? input
            : { ...input, ...spec.defaultInputOverrides };
    if (taskHandles === undefined || !toolSupportsTaskHandles(normalized)) {
        return withDefaults;
    }
    const updated: Record<string, JsonValue> =
        withDefaults === input ? { ...input } : withDefaults;
    const requestedInstance = normalizeRemoteHandleInstance(
        typeof updated.instance === "string" ? updated.instance : undefined,
        options.defaultInstance,
    );
    let resolvedHandle = undefined;
    if (updated.task !== undefined && updated.task !== null) {
        const resolved = taskHandles.resolveReference(
            updated.task,
            requestedInstance,
        );
        updated.task = resolved.taskId;
        resolvedHandle = resolved.handle;
        if (
            requestedInstance === undefined &&
            resolved.instance !== undefined
        ) {
            updated.instance = resolved.instance;
        }
    }
    if (normalized === "task_input") {
        if (updated.cursor === "") {
            delete updated.cursor;
        } else if (
            (updated.cursor === undefined || updated.cursor === null) &&
            resolvedHandle?.cursor !== undefined
        ) {
            updated.cursor = resolvedHandle.cursor;
        }
    }
    return updated;
}

function asJsonValue(value: unknown): JsonValue {
    if (!isJsonValue(value)) {
        throw new TypeError("Agent tool arguments are not JSON serializable.");
    }
    return value;
}

function isJsonValue(value: unknown): value is JsonValue {
    if (
        value === null ||
        typeof value === "string" ||
        typeof value === "boolean"
    ) {
        return true;
    }
    if (typeof value === "number") return Number.isFinite(value);
    if (Array.isArray(value)) return value.every(isJsonValue);
    if (typeof value !== "object") return false;
    return Object.values(value as Record<string, unknown>).every(isJsonValue);
}
