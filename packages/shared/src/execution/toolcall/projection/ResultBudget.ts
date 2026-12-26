import { Input } from "../../../util/Input.js";
import type { JsonValue } from "../../../types/Json.js";
import { compactProcessModelOutput } from "../../process/ModelOutput.js";
import {
    AGENT_TOOL_SPECS,
    MAX_MODEL_TOOL_RESULT_CHARACTERS,
    normalizeRemoteHandleInstance,
    type AgentModelToolResultProjectionOptions,
} from "./ToolSpecs.js";

export interface ResolvedResultBudget {
    readonly maxCharacters: number;
    readonly semanticBudget: number;
}

export interface RegisteredTaskDisplay {
    readonly displayId: string;
    readonly handleId?: number;
    readonly instance?: string;
    readonly usesHandle: boolean;
}

export function resolveResultBudget(
    options: AgentModelToolResultProjectionOptions = {},
): ResolvedResultBudget {
    const maxCharacters =
        options.maxCharacters !== undefined &&
        Number.isSafeInteger(options.maxCharacters) &&
        options.maxCharacters > 0
            ? options.maxCharacters
            : MAX_MODEL_TOOL_RESULT_CHARACTERS;
    const semanticBudget = Math.max(Math.min(256, maxCharacters), Math.floor(maxCharacters * 0.75));
    return { maxCharacters, semanticBudget };
}

export function renderModelToolAdvice(projectionName: string, value: JsonValue): string {
    const comments =
        Input.isRecord(value) &&
        AGENT_TOOL_SPECS.has(projectionName) &&
        Array.isArray(value.comment)
            ? value.comment.filter(
                  (entry): entry is string => typeof entry === "string" && entry.length > 0,
              )
            : [];
    return comments.length === 0 ? "" : `comment:\n${comments.join("\n")}\n`;
}

export function frameModelToolResult(
    projectionName: string,
    value: JsonValue,
    rendered: string,
    advice: string,
    maxCharacters: number,
    options: AgentModelToolResultProjectionOptions,
): string {
    // Preserve instructions before clipping routine output, but reserve the
    // task recovery metadata even when instructions exhaust the result budget.
    // Once a glob page has a cursor, its paths cannot be recovered by advancing it.
    if (
        projectionName === "file_glob" &&
        Input.isRecord(value) &&
        typeof value.nextCursor === "string"
    ) {
        return `${advice}${rendered}`;
    }
    const task =
        rendered.length + advice.length > maxCharacters
            ? retainedProcessRecovery(projectionName, value, options)
            : "";
    const remaining = maxCharacters - task.length - advice.length;
    return remaining <= 0
        ? `${task}${advice}[tool result omitted: comment exceeds the result budget]`
        : `${advice}${task}${limitModelToolResult(rendered, remaining)}`;
}

export function registerTaskHandleDisplay(
    taskId: string,
    rawCursor: string | undefined,
    options: AgentModelToolResultProjectionOptions,
    updateCursorOverride?: boolean,
): RegisteredTaskDisplay {
    const taskHandles = options.taskHandles;
    const handleInstance = normalizeRemoteHandleInstance(options.instance, options.defaultInstance);
    if (taskHandles === undefined) {
        return {
            displayId: taskId,
            instance: handleInstance,
            usesHandle: false,
        };
    }
    const updateCursor =
        updateCursorOverride !== undefined ? updateCursorOverride : options.updateCursor !== false;
    const handle = taskHandles.register(taskId, rawCursor, updateCursor, handleInstance);
    return {
        displayId: String(handle.id),
        handleId: handle.id,
        instance: handle.instance,
        usesHandle: true,
    };
}

export function projectErrorForTaskHandles(
    error: Record<string, JsonValue>,
    options: AgentModelToolResultProjectionOptions,
): Record<string, JsonValue> {
    if (options.taskHandles === undefined || !Input.isRecord(error.details)) {
        return error;
    }
    const details = error.details;
    if (typeof details.taskId !== "string") return error;
    const rawCursor = typeof details.cursor === "string" ? details.cursor : undefined;
    const registered = registerTaskHandleDisplay(details.taskId, rawCursor, options);
    const projectedDetails: Record<string, JsonValue> = {
        ...details,
        taskId: registered.handleId ?? details.taskId,
    };
    if (rawCursor !== undefined) {
        delete projectedDetails.cursor;
    }
    return {
        ...error,
        details: projectedDetails,
    };
}

export function retainedProcessRecovery(
    toolName: string,
    value: JsonValue,
    options: AgentModelToolResultProjectionOptions,
): string {
    if (
        (toolName !== "bash_run" && toolName !== "task_input" && toolName !== "task_manage") ||
        !Input.isRecord(value)
    ) {
        return "";
    }
    const details =
        Input.isRecord(value.error) && Input.isRecord(value.error.details)
            ? value.error.details
            : undefined;
    if (typeof details?.taskId === "string") {
        const rawCursor = typeof details.cursor === "string" ? details.cursor : undefined;
        const registered = registerTaskHandleDisplay(details.taskId, rawCursor, options);
        if (details.taskStart === "confirmed" || details.taskStart === "unknown") {
            return `taskId=${registered.displayId} taskStart=${details.taskStart}. Inspect the task; do not repeat the creation call.\n`;
        }
        return (
            [
                `taskId=${registered.displayId}`,
                !registered.usesHandle && rawCursor !== undefined
                    ? `cursor=${JSON.stringify(rawCursor)}`
                    : undefined,
                "Observe the existing task with task_input; omit input to avoid replaying side effects.",
            ]
                .filter((line) => line !== undefined)
                .join("\n") + "\n"
        );
    }
    if (toolName !== "task_manage") {
        const projected = compactProcessModelOutput(value, true);
        const id = projected.task;
        if (typeof id !== "string") return "";
        const rawCursor = typeof projected.cursor === "string" ? projected.cursor : undefined;
        const registered = registerTaskHandleDisplay(id, rawCursor, options);
        return (
            [
                registered.instance === undefined
                    ? `task=${registered.displayId}`
                    : `task=${registered.displayId} instance=${registered.instance}`,
                field("termination", projected.termination),
                field("exitCode", projected.exitCode),
                field("termSignal", projected.termSignal),
                projected.detached === true ? "detached=true" : undefined,
                field("humanControl", projected.humanControl),
                field("alternateScreen", projected.alternateScreen),
                !registered.usesHandle && rawCursor !== undefined
                    ? "cursor=" + JSON.stringify(rawCursor)
                    : undefined,
                typeof projected.stdoutPath === "string"
                    ? "stdoutRecovery=" + projected.stdoutPath
                    : undefined,
                typeof projected.stderrPath === "string"
                    ? "stderrRecovery=" + projected.stderrPath
                    : undefined,
                field("stdoutArtifactTruncated", projected.stdoutArtifactTruncated),
                field("stderrArtifactTruncated", projected.stderrArtifactTruncated),
                ...(rawCursor !== undefined
                    ? [
                          "Observe the existing task with task_input; omit input to avoid replaying side effects.",
                      ]
                    : []),
            ]
                .filter((line) => line !== undefined)
                .join("\n") + "\n"
        );
    }
    const task = Input.isRecord(value.task) ? value.task : undefined;
    const id = task?.id ?? value.taskId;
    if (typeof id !== "string") return "";
    const rawCursor = typeof value.cursor === "string" ? value.cursor : undefined;
    const registered = registerTaskHandleDisplay(id, rawCursor, options);
    return (
        [
            `taskId=${registered.displayId}`,
            field("status", task?.status ?? task?.state ?? value.state),
            field("termination", value.termination),
            field("exitCode", value.exitCode),
            field("termSignal", value.termSignal),
            field("waitReason", value.waitReason),
            value.detached === true ? "detached=true" : undefined,
            value.killRequested === true ? "killRequested=true" : undefined,
            !registered.usesHandle && rawCursor !== undefined
                ? `cursor=${JSON.stringify(rawCursor)}`
                : undefined,
            typeof value.stdoutPath === "string" ? `stdoutRecovery=${value.stdoutPath}` : undefined,
            typeof value.stderrPath === "string" ? `stderrRecovery=${value.stderrPath}` : undefined,
            ...(rawCursor !== undefined
                ? [
                      "Observe the existing task with task_input; omit input to avoid replaying side effects.",
                  ]
                : []),
        ]
            .filter((line) => line !== undefined)
            .join("\n") + "\n"
    );
}

export function previewText(
    value: string,
    maxCharacters: number,
): { clipped: boolean; text: string } {
    if (value.length <= maxCharacters) return { clipped: false, text: value };
    const marker = `\n... [semantic preview clipped: ${value.length} characters total] ...\n`;
    const retainedCharacters = Math.max(maxCharacters - marker.length, 0);
    const headCharacters = Math.ceil(retainedCharacters / 2);
    const tailCharacters = retainedCharacters - headCharacters;
    return {
        clipped: true,
        text: `${sliceHeadSafe(value, headCharacters)}${marker}${tailCharacters === 0 ? "" : sliceTailSafe(value, tailCharacters)}`,
    };
}

export function limitModelToolResult(
    value: string,
    maxCharacters = MAX_MODEL_TOOL_RESULT_CHARACTERS,
): string {
    if (value.length <= maxCharacters) return value;
    const marker = `\n... [tool result truncated: ${value.length} characters total] ...\n`;
    if (marker.length > maxCharacters) {
        return "[tool result omitted]".slice(0, maxCharacters);
    }
    const retainedCharacters = Math.max(0, maxCharacters - marker.length);
    const headCharacters = Math.ceil(retainedCharacters / 2);
    const tailCharacters = retainedCharacters - headCharacters;
    return `${sliceHeadSafe(value, headCharacters)}${marker}${tailCharacters === 0 ? "" : sliceTailSafe(value, tailCharacters)}`;
}

function sliceHeadSafe(text: string, maxChars: number): string {
    if (maxChars <= 0) return "";
    if (text.length <= maxChars) return text;
    let end = maxChars;
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    return text.slice(0, end);
}

function sliceTailSafe(text: string, maxChars: number): string {
    if (maxChars <= 0) return "";
    if (text.length <= maxChars) return text;
    let start = text.length - maxChars;
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
    return text.slice(start);
}

export function renderStringWarnings(value: JsonValue | undefined): string[] {
    return stringArray(value).map((warning) => `warning=${warning}`);
}

export function renderCompactRecord(value: Record<string, JsonValue>): string {
    return JSON.stringify(value);
}

export function streamLabel(
    bytes: JsonValue | undefined,
    truncated: JsonValue | undefined,
): string {
    const attributes = [
        typeof bytes === "number" ? `${bytes} bytes` : undefined,
        truncated === true ? "worker-truncated" : undefined,
    ].filter(Boolean);
    return attributes.length === 0 ? "" : ` (${attributes.join(", ")})`;
}

export function stringArray(value: JsonValue | undefined): string[] {
    return Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : [];
}

export function compactFields(values: Array<string | undefined>): string {
    return values
        .filter((value): value is string => value !== undefined && value.length > 0)
        .join(" ");
}

export function field(name: string, value: JsonValue | undefined): string | undefined {
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
        ? `${name}=${String(value)}`
        : undefined;
}

export function renderToolResult(value: JsonValue): string {
    return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

export function renderProcessModelToolResult(value: Record<string, JsonValue>): string {
    return JSON.stringify(value, null, 2);
}
