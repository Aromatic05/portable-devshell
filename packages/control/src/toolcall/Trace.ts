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
import { attachStreamNode, createMemoryStreamNode } from "../object/Public.js";
import type { ToolCallControlObjectsOptions } from "./Api.js";

const DEFAULT_TRACE_LIMIT = 200;
const MAX_FAILURE_ERROR_KEYS = 32;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;

export class ToolCallTraceHub {
    readonly #limit: number;
    readonly #ring: ToolCallExecutionTrace[] = [];
    readonly #byId = new Map<string, ToolCallExecutionTrace>();
    readonly #stream: StreamNode;

    constructor(options: { readonly limit?: number; readonly stream?: StreamNode } = {}) {
        const limit = options.limit ?? DEFAULT_TRACE_LIMIT;
        this.#limit = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_TRACE_LIMIT;
        this.#stream =
            options.stream ?? createMemoryStreamNode("/control/toolcalls/events", this.#limit);
    }

    get stream(): StreamNode {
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
        this.#stream.append(
            trace.status === "rejected"
                ? "toolcall.rejected"
                : trace.status === "failed"
                  ? "toolcall.failed"
                  : "toolcall.completed",
            trace.status === "completed" ? "info" : "warn",
            trace as unknown as JsonValue,
        );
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
}

function normalizeFailureKey(raw: string | undefined, fallback: string): string {
    const trimmed = raw?.trim() ?? "";
    if (trimmed.length === 0) return fallback;
    if (SAFE_ERROR_CODE_RE.test(trimmed)) return trimmed;
    const prefix = /^([A-Za-z0-9][A-Za-z0-9._-]{0,47})\s*:/u.exec(trimmed)?.[1];
    return prefix ?? "error.other";
}

function toSafeNumberRecord(map: Record<string, number>): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(map)) {
        Object.defineProperty(out, key, {
            configurable: true,
            enumerable: true,
            value,
            writable: true,
        });
    }
    return out;
}

function parseSubscribeFromSeq(input: JsonValue | undefined, label: string): number | undefined {
    const rec = input === undefined || input === null ? {} : Input.record(input, label);
    if (rec.fromSeq === undefined) return undefined;
    if (typeof rec.fromSeq !== "number" || !Number.isSafeInteger(rec.fromSeq) || rec.fromSeq < 1) {
        throw Errors.invalidTarget(`${label} fromSeq must be an integer >= 1.`);
    }
    return rec.fromSeq;
}

function attachTraceSubscription(
    stream: MessageStream,
    hub: ToolCallTraceHub,
    options: {
        readonly fromSeq?: number;
        readonly instance?: string;
        readonly signal?: AbortSignal;
    },
): Promise<void> {
    return attachStreamNode(stream, hub.stream, {
        ...(options.instance === undefined
            ? {}
            : {
                  filter: (entry) =>
                      Input.isRecord(entry.data) && entry.data.instance === options.instance,
              }),
        ...(options.fromSeq === undefined ? {} : { fromSeq: Math.max(1, options.fromSeq) }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
}

function summarizeFailures(records: readonly ToolCallRecord[]): JsonValue {
    const byTool = Object.create(null) as Record<string, number>;
    const byErrorCode = Object.create(null) as Record<string, number>;
    let distinctErrorKeys = 0;
    let failed = 0;
    for (const record of records) {
        if (record.status === "completed" || record.status === "running") continue;
        failed += 1;
        byTool[record.toolName] = (byTool[record.toolName] ?? 0) + 1;
        let code = normalizeFailureKey(record.error, record.status);
        if (byErrorCode[code] === undefined) {
            if (distinctErrorKeys >= MAX_FAILURE_ERROR_KEYS) {
                code = "error.other";
            } else {
                distinctErrorKeys += 1;
            }
        }
        byErrorCode[code] = (byErrorCode[code] ?? 0) + 1;
    }
    return {
        byErrorCode: toSafeNumberRecord(byErrorCode),
        byTool: toSafeNumberRecord(byTool),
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
                streamHandler: (handle, stream, input, context) => {
                    const match = /^\/instances\/([^/]+)\/toolcalls$/u.exec(handle.path);
                    const instance = match?.[1];
                    if (instance === undefined) {
                        throw Errors.invalidTarget(
                            `Invalid instance toolcalls path: ${handle.path}`,
                        );
                    }
                    const fromSeq = parseSubscribeFromSeq(input, "instance.toolcalls.subscribe");
                    return attachTraceSubscription(stream, hub, {
                        ...(fromSeq === undefined ? {} : { fromSeq }),
                        instance,
                        signal: context.signal,
                    });
                },
            },
        ],
        subscribe: (stream, request, context) => {
            const fromSeq = parseSubscribeFromSeq(request.payload, "toolcalls.subscribe");
            return attachTraceSubscription(stream, hub, {
                ...(fromSeq === undefined ? {} : { fromSeq }),
                signal: context.signal,
            });
        },
    });
}
