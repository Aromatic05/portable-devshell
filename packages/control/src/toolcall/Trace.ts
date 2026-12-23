import {
    ControlObject,
    Errors,
    Input,
    type ControlObjectSpec,
    type JsonValue,
    type MessageStream,
    type ToolCallExecutionTrace,
    type ToolCallQuery,
    type ToolCallRecord,
} from "@portable-devshell/shared";
import type { StreamNode } from "../object/Api.js";
import { attachStreamNode } from "../object/Public.js";
import type { ToolCallControlObjectsOptions } from "./Api.js";

const DEFAULT_TRACE_LIMIT = 200;

export class ToolCallTraceHub {
    readonly #limit: number;
    readonly #listeners = new Set<(trace: ToolCallExecutionTrace) => void>();
    readonly #ring: ToolCallExecutionTrace[] = [];
    readonly #byId = new Map<string, ToolCallExecutionTrace>();
    readonly #stream?: StreamNode;

    constructor(options: { readonly limit?: number; readonly stream?: StreamNode } = {}) {
        const limit = options.limit ?? DEFAULT_TRACE_LIMIT;
        this.#limit = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_TRACE_LIMIT;
        this.#stream = options.stream;
    }

    get stream(): StreamNode | undefined {
        return this.#stream;
    }

    record(trace: ToolCallExecutionTrace): void {
        const existing = this.#byId.get(trace.callId);
        if (existing !== undefined) {
            const idx = this.#ring.indexOf(existing);
            if (idx >= 0) this.#ring.splice(idx, 1);
        }
        this.#ring.push(trace);
        this.#byId.set(trace.callId, trace);
        while (this.#ring.length > this.#limit) {
            const evicted = this.#ring.shift();
            if (evicted !== undefined && this.#byId.get(evicted.callId) === evicted) {
                this.#byId.delete(evicted.callId);
            }
        }
        this.#stream?.append(
            trace.status === "rejected"
                ? "toolcall.rejected"
                : trace.status === "failed"
                  ? "toolcall.failed"
                  : "toolcall.completed",
            trace.status === "completed" ? "info" : "warn",
            trace as unknown as JsonValue,
        );
        for (const listener of [...this.#listeners]) {
            try {
                listener(trace);
            } catch {
                /* isolate listener failures */
            }
        }
    }

    recent(
        query: {
            readonly instance?: string;
            readonly limit?: number;
            readonly toolName?: string;
        } = {},
    ): readonly ToolCallExecutionTrace[] {
        const limit =
            typeof query.limit === "number" && Number.isFinite(query.limit) && query.limit > 0
                ? Math.min(Math.trunc(query.limit), this.#limit)
                : this.#limit;
        const result: ToolCallExecutionTrace[] = [];
        for (let i = this.#ring.length - 1; i >= 0 && result.length < limit; i--) {
            const entry = this.#ring[i]!;
            if (query.instance !== undefined && entry.instance !== query.instance) continue;
            if (query.toolName !== undefined && entry.toolName !== query.toolName) continue;
            result.push(entry);
        }
        return result;
    }

    getTrace(callId: string): ToolCallExecutionTrace | undefined {
        return this.#byId.get(callId);
    }

    onTrace(listener: (trace: ToolCallExecutionTrace) => void): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }
}

function attachLiveTraceSubscription(
    stream: MessageStream,
    hub: ToolCallTraceHub,
    instanceFilter: string | undefined,
    signal?: AbortSignal,
): Promise<void> {
    return new Promise<void>((resolve) => {
        let closed = false;
        const close = () => {
            if (closed) return;
            closed = true;
            offTrace();
            offCancel();
            offClose();
            signal?.removeEventListener("abort", close);
            void stream.close().catch(() => undefined);
            resolve();
        };
        const offCancel = stream.onCancel(close);
        const offClose = stream.onClose(close);
        const offTrace = hub.onTrace((trace) => {
            if (closed) return;
            if (instanceFilter !== undefined && trace.instance !== instanceFilter) return;
            void stream
                .send({
                    kind: "event",
                    name: "trace",
                    payload: trace as unknown as JsonValue,
                })
                .catch(close);
        });
        signal?.addEventListener("abort", close, { once: true });
        if (signal?.aborted) {
            close();
            return;
        }
        const initial = hub.recent({
            ...(instanceFilter === undefined ? {} : { instance: instanceFilter }),
            limit: 50,
        });
        void stream
            .send({
                kind: "event",
                name: "seed",
                payload: { traces: initial } as unknown as JsonValue,
            })
            .catch(close);
    });
}

function summarizeFailures(records: readonly ToolCallRecord[]): JsonValue {
    const byTool: Record<string, number> = {};
    const byErrorCode: Record<string, number> = {};
    let failed = 0;
    for (const record of records) {
        if (record.status === "completed" || record.status === "running") continue;
        failed += 1;
        byTool[record.toolName] = (byTool[record.toolName] ?? 0) + 1;
        const code = record.error?.code ?? record.status;
        byErrorCode[code] = (byErrorCode[code] ?? 0) + 1;
    }
    return {
        byErrorCode,
        byTool,
        failed,
        total: records.length,
    };
}

export function createToolCallControlObjects(
    options: ToolCallControlObjectsOptions,
): ControlObjectSpec {
    const { describePipeline, hub, readToolCalls } = options;
    return ControlObject.define({
        objectId: "/control/toolcalls",
        nodeKind: "state",
        methods: {
            getTrace: ControlObject.ownerRead((input) => {
                const record = Input.record(input, "toolcalls.getTrace");
                const callId = Input.string(record.callId, "callId", { trim: true });
                return { trace: (hub.getTrace(callId) ?? null) as unknown as JsonValue };
            }),
            pipeline: ControlObject.ownerRead((input) => {
                const record =
                    input === undefined || input === null
                        ? {}
                        : Input.record(input, "toolcalls.pipeline");
                const instance =
                    typeof record.instance === "string" && record.instance.trim().length > 0
                        ? record.instance.trim()
                        : undefined;
                return describePipeline(instance) as unknown as JsonValue;
            }),
            recent: ControlObject.ownerRead((input) => {
                const record =
                    input === undefined || input === null
                        ? {}
                        : Input.record(input, "toolcalls.recent");
                const instance =
                    typeof record.instance === "string" && record.instance.trim().length > 0
                        ? record.instance.trim()
                        : undefined;
                const toolName =
                    typeof record.toolName === "string" && record.toolName.trim().length > 0
                        ? record.toolName.trim()
                        : undefined;
                const limit =
                    typeof record.limit === "number" && Number.isSafeInteger(record.limit)
                        ? record.limit
                        : undefined;
                return {
                    traces: hub.recent(
                        Input.compact({ instance, limit, toolName }),
                    ) as unknown as JsonValue,
                };
            }),
        },
        extraDefinitions: [
            {
                definition: {
                    id: "instance.toolcalls",
                    kind: "control",
                    methods: [
                        { name: "list", visibility: "owner" },
                        { name: "failureSummary", visibility: "owner" },
                        { name: "recentTraces", visibility: "owner" },
                        { name: "subscribe", visibility: "owner" },
                    ],
                    scope: "control",
                },
                handler: async (handle, method, input, context) => {
                    const match = /^\/instances\/([^/]+)\/toolcalls$/u.exec(handle.path);
                    const instance = match?.[1];
                    if (instance === undefined) {
                        throw Errors.invalidTarget(
                            `Invalid instance toolcalls path: ${handle.path}`,
                        );
                    }
                    const record =
                        input === undefined || input === null
                            ? {}
                            : Input.record(input, `instance.toolcalls.${method}`);
                    if (method === "recentTraces") {
                        const toolName =
                            typeof record.toolName === "string" && record.toolName.trim().length > 0
                                ? record.toolName.trim()
                                : undefined;
                        const limit =
                            typeof record.limit === "number" && Number.isSafeInteger(record.limit)
                                ? record.limit
                                : undefined;
                        return {
                            instance,
                            traces: hub.recent(
                                Input.compact({ instance, limit, toolName }),
                            ) as unknown as JsonValue,
                        };
                    }
                    if (!readToolCalls) {
                        throw Errors.invalidTarget(
                            `ToolCall history reader is unavailable for instance "${instance}".`,
                        );
                    }
                    const query = record as unknown as ToolCallQuery;
                    if (method === "list") {
                        const records = await readToolCalls(instance, query, context.signal);
                        return { instance, records } as unknown as JsonValue;
                    }
                    if (method === "failureSummary") {
                        const limit =
                            typeof record.limit === "number" && Number.isSafeInteger(record.limit)
                                ? record.limit
                                : 200;
                        const records = await readToolCalls(instance, { limit }, context.signal);
                        return {
                            instance,
                            ...(summarizeFailures(records) as Record<string, JsonValue>),
                        };
                    }
                    throw Errors.invalidTarget(`Unsupported instance.toolcalls method: ${method}`);
                },
                streamHandler: (handle, stream, _input, context) => {
                    const match = /^\/instances\/([^/]+)\/toolcalls$/u.exec(handle.path);
                    const instance = match?.[1];
                    if (instance === undefined) {
                        throw Errors.invalidTarget(
                            `Invalid instance toolcalls path: ${handle.path}`,
                        );
                    }
                    return attachLiveTraceSubscription(stream, hub, instance, context.signal);
                },
            },
        ],
        subscribe: (stream, request, context) => {
            if (hub.stream !== undefined) {
                const payload =
                    request.payload === undefined || request.payload === null
                        ? {}
                        : Input.record(request.payload, "toolcalls.subscribe");
                const fromSeq =
                    typeof payload.fromSeq === "number" && Number.isSafeInteger(payload.fromSeq)
                        ? payload.fromSeq
                        : undefined;
                return attachStreamNode(stream, hub.stream, {
                    ...(fromSeq === undefined ? {} : { fromSeq }),
                    signal: context.signal,
                });
            }
            return attachLiveTraceSubscription(stream, hub, undefined, context.signal);
        },
    });
}
