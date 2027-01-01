// Thin typed process transport over the generic endpoint port client.

import { Input } from "../../util/Input.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import { createPortClient } from "../../transport/endpoint/PortClient.js";
import type { MessageStream } from "../../transport/packet/Stream.js";
import type { JsonValue } from "../../types/Json.js";
import {
    type EventStreamEnvelope,
    InstanceEventStream,
    type InstanceEventStreamPort,
} from "../../client/Stream.js";
import type { ProcessEvent, InstanceLogEntry, InstanceLogQuery } from "./Event.js";
import { asInstanceName } from "../../types/Instance.js";
import { readInstanceSnapshot } from "./Snapshot.js";
import type { InstanceProcessEnvelope, InstanceSnapshot } from "./Model.js";

export const PROCESS_PORT = "process";

export interface ProcessStartOptions {
    onOutput?(chunk: string): void;
    onRequestId?(requestId: string): void;
    signal?: AbortSignal;
}

export interface ProcessStartHandle {
    cancel(): void;
    requestId: string;
    snapshot: Promise<InstanceSnapshot>;
}

export interface ProcessExecInput {
    readonly executable: string;
    readonly args?: readonly string[];
    readonly cwd?: string;
    readonly env?: Record<string, string | null>;
    readonly owned?: boolean;
}

export interface ProcessTransport {
    exec?(input: ProcessExecInput, signal?: AbortSignal): Promise<MessageStream>;
    readLogs(query?: InstanceLogQuery, signal?: AbortSignal): Promise<InstanceLogEntry[]>;
    refresh(signal?: AbortSignal): Promise<InstanceProcessEnvelope>;
    snapshot(signal?: AbortSignal): Promise<InstanceProcessEnvelope>;
    start(options?: ProcessStartOptions): Promise<ProcessStartHandle>;
    stop(signal?: AbortSignal): Promise<InstanceSnapshot>;
    subscribe(fromSeq: number): Promise<InstanceEventStreamPort<ProcessEvent>>;
}

export function createProcessTransport(endpoint: Endpoint, instance: string): ProcessTransport {
    const instanceName = asInstanceName(instance);
    const port = createPortClient(endpoint, instanceName, PROCESS_PORT);
    const open = (operation: string, payload?: JsonValue): Promise<MessageStream> =>
        port.open(operation, payload);
    return {
        exec: (input, signal) => port.open("exec", input as unknown as JsonValue, signal),
        readLogs: (query, signal) => port.request<InstanceLogEntry[]>("readLogs", query, signal),
        refresh: (signal) => port.request<InstanceProcessEnvelope>("refresh", undefined, signal),
        snapshot: (signal) => port.request<InstanceProcessEnvelope>("snapshot", undefined, signal),
        start: (options = {}) =>
            startProcess(() => port.open("start", undefined, options.signal), options),
        stop: (signal) => port.request<InstanceSnapshot>("stop", undefined, signal),
        subscribe: async (fromSeq) =>
            new InstanceEventStream<ProcessEvent>(
                instanceName,
                await open("subscribe", { fromSeq }),
            ),
    };
}

async function startProcess(
    openStart: () => Promise<MessageStream>,
    options: ProcessStartOptions,
): Promise<ProcessStartHandle> {
    options.signal?.throwIfAborted();
    const stream = await openStart();
    options.onRequestId?.(stream.id);
    const offData = stream.onData((message) => {
        const envelope = message as EventStreamEnvelope;
        if (envelope.name !== "output") return;
        const payload = Input.asRecord(envelope.payload);
        if (typeof payload?.chunk === "string") options.onOutput?.(payload.chunk);
    });
    const start = new Promise<InstanceSnapshot>((resolve, reject) => {
        stream.onClose((message) => {
            try {
                resolve(readInstanceSnapshot(message as JsonValue | undefined));
            } catch (error) {
                reject(error);
            }
        });
        stream.onCancel((error) => {
            reject(
                error === undefined
                    ? new Error("Process start was cancelled.")
                    : objectError(error),
            );
        });
    });
    const cancel = () => {
        options.signal?.removeEventListener("abort", cancel);
        void stream.cancel({
            message:
                options.signal?.reason instanceof Error
                    ? options.signal.reason.message
                    : "Process start was cancelled.",
        });
    };
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted === true) cancel();
    const snapshot = start.finally(() => {
        offData();
        options.signal?.removeEventListener("abort", cancel);
    });
    return { cancel, requestId: stream.id, snapshot };
}

function objectError(error: {
    code?: string;
    details?: unknown;
    message: string;
    retryable?: boolean;
}): Error {
    return Object.assign(new Error(error.message), {
        ...(error.code === undefined ? {} : { code: error.code }),
        ...(error.details === undefined ? {} : { details: error.details }),
        ...(error.retryable === undefined ? {} : { retryable: error.retryable }),
    });
}
