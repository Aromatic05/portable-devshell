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
    /** Internal destination-Core flag; the Worker pins a running Wait handoff. */
    waitHandoff?: boolean;
    ctxId?: string;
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
