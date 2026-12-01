// Thin typed tool transport. The route host supplies the initial instance;
// the tool-call pipeline may still rewrite the instance before final dispatch.
// callStream relays progress messages and resolves with the terminal payload.

import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import { createPortClient } from "../../transport/endpoint/PortClient.js";
import type { MessageStream } from "../../transport/packet/Stream.js";
import type { JsonValue } from "../../types/Json.js";
import { asInstanceName } from "../../types/Instance.js";
import {
    type EventStreamEnvelope,
    InstanceEventStream,
    type InstanceEventStreamPort,
} from "../../client/Stream.js";
import type {
    ToolCallQuery,
    ToolCallRecord,
    ToolEvent,
    ToolSessionOpenResult,
} from "./Model.js";

export interface ToolCallOptions {
    autoRemote?: boolean;
    ctxId?: string;
    onProgress?(progress: JsonValue): void;
    operationId?: string;
    recording?: "caller" | "host";
    signal?: AbortSignal;
    source?: "mcp";
}

export interface ToolTransport {
    call(
        toolName: string,
        input: JsonValue,
        workspace: string,
    ): Promise<JsonValue>;
    callStreaming(
        toolName: string,
        input: JsonValue,
        workspace: string,
        options?: ToolCallOptions,
    ): Promise<JsonValue>;
    closeSession(): Promise<Record<string, never>>;
    listCalls(query?: ToolCallQuery, signal?: AbortSignal): Promise<ToolCallRecord[]>;
    readFailureSummary(
        sinceMs: number,
        untilMs: number,
    ): Promise<{ count: number; latest?: ToolCallRecord }>;
    openSession(workspace: string): Promise<ToolSessionOpenResult>;
    subscribe(fromSeq: number): Promise<InstanceEventStreamPort<ToolEvent>>;
}

export function createToolTransport(
    endpoint: Endpoint,
    instance: string,
): ToolTransport {
    const instanceName = asInstanceName(instance);
    const port = createPortClient(endpoint, instanceName, "tool");
    return {
        call: (toolName, input, workspace) =>
            port.request<JsonValue>("call", {
                input,
                toolName,
                workspace,
            }),
        callStreaming: async (toolName, input, workspace, options = {}) => {
            const stream = await port.open("callStream", {
                ...(options.autoRemote === true ? { autoRemote: true } : {}),
                ...(options.ctxId === undefined ? {} : { ctxId: options.ctxId }),
                input,
                ...(options.operationId === undefined
                    ? {}
                    : { operationId: options.operationId }),
                ...(options.recording === undefined
                    ? {}
                    : { recording: options.recording }),
                ...(options.source === undefined
                    ? {}
                    : { source: options.source }),
                toolName,
                workspace,
            } satisfies JsonValue, options.signal);
            return await streamToolCall(stream, options);
        },
        closeSession: () => port.request<Record<string, never>>("closeSession", {}),
        listCalls: (query, signal) => port.request<ToolCallRecord[]>("listCalls", query, signal),
        readFailureSummary: (sinceMs, untilMs) =>
            port.request<{ count: number; latest?: ToolCallRecord }>(
                "failureSummary",
                { sinceMs, untilMs },
            ),
        openSession: (workspace) =>
            port.request<ToolSessionOpenResult>("openSession", {
                workspace,
            }),
        subscribe: async (fromSeq) =>
            new InstanceEventStream<ToolEvent>(
                instanceName,
                await port.open("subscribe", { fromSeq }),
            ),
    };
}
async function streamToolCall(
    stream: MessageStream,
    options: ToolCallOptions,
): Promise<JsonValue> {
    const offData = stream.onData((message) => {
        const envelope = message as EventStreamEnvelope;
        if (envelope.name === "progress")
            options.onProgress?.(envelope.payload ?? null);
    });
    try {
        return await streamTerminal(stream);
    } finally {
        offData();
    }
}

function streamTerminal(stream: MessageStream): Promise<JsonValue> {
    return new Promise((resolve, reject) => {
        stream.onClose((message) => resolve((message ?? null) as JsonValue));
        stream.onCancel((error) =>
            reject(
                error === undefined
                    ? new Error("Stream cancelled.")
                    : Object.assign(new Error(error.message), {
                          ...(error.code === undefined
                              ? {}
                              : { code: error.code }),
                          ...(error.details === undefined
                              ? {}
                              : { details: error.details }),
                          ...(error.retryable === undefined
                              ? {}
                              : { retryable: error.retryable }),
                      }),
            ),
        );
    });
}
