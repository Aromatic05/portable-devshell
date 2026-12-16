import type { InstanceName } from "../../types/Instance.js";
import type { JsonValue } from "../../types/Json.js";
import { snapshotJson } from "../../types/JsonSnapshot.js";

type ToolCapability = "read" | "write" | "execute" | "manage";
type ToolCallSource = "cli" | "tui" | "web" | "mcp" | "extension";
type ToolCallStatus =
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "denied"
    | "queueTimeout"
    | "cancelled";
type ToolCallFailureStage = "postExecution" | "outboundHook";
type ToolTermination = "exited" | "signaled" | "timeout" | "running";

export interface ToolDefinition {
    _meta?: JsonValue;
    description: string;
    group: string;
    inputSchema: JsonValue;
    name: string;
    outputSchema: JsonValue;
    requiredCapabilities: readonly ToolCapability[];
}

export interface ToolCallExternalBinding {
    kind: string;
    value: string;
}

export type ControlMcpContextMode = "explicit" | "openai-session" | "agy-session" | "stateless";

export const statelessMcpContextId = "57a7e1e5-5000-8000-8000-000000000000";

export interface ToolCallContext {
    requestId?: string;
    operationId?: string;
    /** Absolute MCP synchronous wait deadline, including queue time. */
    syncDeadlineMs?: number;
    /** Internal destination-Core flag; the Worker pins a running Wait handoff. */
    waitHandoff?: boolean;
    /** Serialized byte budget for a file_grep summary page, including its cursor. */
    grepPageBytes?: number;
    ctxId?: string;
    /** Authoritative entry instance of the originating MCP session (preserved across remote routing). */
    entryInstance?: string;
    extensionId?: string;
    workspace?: string;
    principal?: string;
    externalBindings?: readonly ToolCallExternalBinding[];
    contextMode?: ControlMcpContextMode;
    autoRemote?: boolean;
    source: ToolCallSource;
}

export type ToolCallHookKind = "call" | "error" | "progress" | "result";
export type ToolCallHookContext = ToolCallContext & { instance: InstanceName };

export type ToolCallPresentationContent =
    | { type: "text"; text: string }
    | { type: "image"; data: string; mediaType: string };

export interface ToolCallPresentation {
    content?: readonly ToolCallPresentationContent[];
    isError?: boolean;
}

export interface ExtractedToolResultImage {
    readonly data: string;
    readonly mimeType: string;
}

export interface ExtractedToolResultPresentation {
    readonly images: readonly ExtractedToolResultImage[];
    readonly isError?: boolean;
    readonly presented: boolean;
    readonly structured: JsonValue;
    readonly texts: readonly string[];
}

/**
 * Unwrap an `mcpOutboundResult` envelope (`{ content, structuredContent, isError? }`)
 * into its structured payload plus native text/image presentation blocks.
 * Non-envelope tool results pass through unchanged with `presented: false`.
 */
export function extractToolResultPresentation(
    value: JsonValue,
): ExtractedToolResultPresentation {
    if (
        typeof value !== "object" ||
        value === null ||
        Array.isArray(value) ||
        !("structuredContent" in value) ||
        !Array.isArray(value.content)
    ) {
        return {
            images: [],
            presented: false,
            structured: value,
            texts: [],
        };
    }
    const texts: string[] = [];
    const images: ExtractedToolResultImage[] = [];
    for (const entry of value.content) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
            return {
                images: [],
                presented: false,
                structured: value,
                texts: [],
            };
        }
        if (entry.type === "text" && typeof entry.text === "string") {
            texts.push(entry.text);
        } else if (
            entry.type === "image" &&
            typeof entry.data === "string" &&
            typeof entry.mimeType === "string"
        ) {
            images.push({ data: entry.data, mimeType: entry.mimeType });
        } else {
            return {
                images: [],
                presented: false,
                structured: value,
                texts: [],
            };
        }
    }
    return {
        images,
        ...(typeof value.isError === "boolean" ? { isError: value.isError } : {}),
        presented: true,
        structured: value.structuredContent,
        texts,
    };
}

export interface ToolCallHookValue {
    context: ToolCallHookContext;
    kind: ToolCallHookKind;
    payload: JsonValue;
    toolName: string;
}

export interface ToolCallRecord {
    callId: string;
    completedAt?: string;
    extensionId?: string;
    error?: string;
    executionCompleted?: boolean;
    exitCode?: number | null;
    explanation?: string;
    failureStage?: ToolCallFailureStage;
    inputSummary: string;
    input?: JsonValue;
    output?: JsonValue;
    instance: InstanceName;
    purpose?: string;
    requestId?: string;
    ctxId?: string;
    source: ToolCallSource;
    startedAt: string;
    status: ToolCallStatus;
    stderrBytes?: number;
    stdoutBytes?: number;
    termSignal?: number;
    termination?: ToolTermination;
    toolName: string;
    workspace?: string;
}

const payloads = new WeakMap<object, JsonValue>();
const TOOL_CALL_ERROR_PAYLOAD_SYMBOL = Symbol.for(
    "portable-devshell.toolcall.errorPayload",
);

export function attachToolCallErrorPayload<T extends Error>(
    error: T,
    payload: JsonValue,
): T {
    const snapshot = snapshotJson(payload);
    payloads.set(error, snapshot);
    if (Object.isExtensible(error)) {
        Object.defineProperty(error, TOOL_CALL_ERROR_PAYLOAD_SYMBOL, {
            configurable: true,
            enumerable: false,
            value: snapshot,
            writable: true,
        });
    }
    return error;
}

export function readToolCallErrorPayload(
    error: unknown,
): JsonValue | undefined {
    if (typeof error !== "object" || error === null) return undefined;
    return (
        payloads.get(error) ??
        (error as Record<symbol, JsonValue | undefined>)[
            TOOL_CALL_ERROR_PAYLOAD_SYMBOL
        ]
    );
}
