import { CONTROL_HOST } from "./Control.js";
import { EventStreamReader, readStreamGapPayload, type EventStreamPort } from "./Stream.js";
import type { Endpoint } from "../transport/endpoint/Endpoint.js";
import { createPortClient } from "../transport/endpoint/PortClient.js";
import type { MessageStream } from "../transport/packet/Stream.js";
import type { JsonValue } from "../types/Json.js";

export type TreeNodeKind = "capability" | "collection" | "state" | "stream";
export type DevObjectStatus = "active" | "disabled" | "error" | "removed" | "stopped";

export interface TreeObjectHeader {
    readonly definitionId: string;
    readonly extensionId?: string;
    readonly kind: TreeNodeKind;
    readonly path: string;
    readonly revision: number;
    readonly status: DevObjectStatus;
    readonly uuid: string;
}

export interface ObjectMethodSummary {
    readonly allowed: boolean;
    readonly deniedReason?: string;
    readonly description?: string;
    readonly inputSchema?: JsonValue;
    readonly mutating?: boolean;
    readonly name: string;
    readonly outputSchema?: JsonValue;
    readonly requiresWorkspace?: boolean;
    readonly summary?: string;
    readonly visibility: string;
}

export interface VisibleObjectSummary {
    readonly definition: {
        readonly extensionId?: string;
        readonly id: string;
        readonly kind: string;
        readonly scope: string;
        readonly summary?: string;
    };
    readonly disabledMaintenanceFacet?: boolean;
    readonly handle: {
        readonly ctxId?: string;
        readonly definitionId: string;
        readonly instanceId?: string;
        readonly instanceName?: string;
        readonly kind: string;
        readonly objectId: string;
        readonly path: string;
        readonly uuid: string;
    };
    readonly methods: readonly ObjectMethodSummary[];
}

export interface ObjectListResponse {
    readonly definitionRevision?: number;
    readonly objects: readonly TreeObjectHeader[];
    readonly policyEpoch?: number;
    readonly revision?: number;
}

export interface ObjectInvokeOptions {
    readonly as?: string;
    readonly signal?: AbortSignal;
    readonly workspace?: string;
}
export interface ObjectSubscribeOptions {
    readonly input?: JsonValue;
    readonly as?: string;
    readonly fromRevision?: number;
    readonly fromSeq?: number;
    readonly level?: string;
    readonly limit?: number;
    readonly type?: string;
    readonly uuid?: string;
}

export interface ObjectClient {
    describe(path: string, options?: ObjectInvokeOptions): Promise<VisibleObjectSummary>;
    invoke<Result = JsonValue>(
        path: string,
        method: string,
        input?: unknown,
        options?: ObjectInvokeOptions,
    ): Promise<Result>;
    list(options?: {
        readonly as?: string;
        readonly prefix?: string;
        readonly signal?: AbortSignal;
    }): Promise<ObjectListResponse>;
    subscribe(path: string, options?: ObjectSubscribeOptions): Promise<MessageStream>;
}

export interface BoundObjectClient {
    invoke<Result = JsonValue>(
        method: string,
        input?: unknown,
        options?: ObjectInvokeOptions,
    ): Promise<Result>;
    subscribe(options?: ObjectSubscribeOptions): Promise<MessageStream>;
}

export function createObjectClient(endpoint: Endpoint): ObjectClient {
    const port = createPortClient(endpoint, CONTROL_HOST, "object");
    const optAs = (as?: string) => (as === undefined ? {} : { as });
    return {
        describe: (path, options) =>
            port.request<VisibleObjectSummary>(
                "describe",
                { ...optAs(options?.as), path },
                options?.signal,
            ),
        invoke: <Result = JsonValue>(
            path: string,
            method: string,
            input?: unknown,
            options?: ObjectInvokeOptions,
        ) =>
            port.request<Result>(
                "invoke",
                {
                    ...optAs(options?.as),
                    ...(options?.workspace ? { workspace: options.workspace } : {}),
                    ...(input === undefined ? {} : { input: input as JsonValue }),
                    method,
                    path,
                },
                options?.signal,
            ),
        list: (options) =>
            port.request<ObjectListResponse>(
                "list",
                {
                    ...optAs(options?.as),
                    ...(options?.prefix === undefined ? {} : { prefix: options.prefix }),
                },
                options?.signal,
            ),
        subscribe: (path, options) =>
            port.open("subscribe", {
                ...optAs(options?.as),
                ...(options?.input === undefined ? {} : { input: options.input }),
                ...(options?.fromRevision === undefined
                    ? {}
                    : { fromRevision: options.fromRevision }),
                ...(options?.fromSeq === undefined ? {} : { fromSeq: options.fromSeq }),
                ...(options?.level === undefined ? {} : { level: options.level }),
                ...(options?.limit === undefined ? {} : { limit: options.limit }),
                ...(options?.type === undefined ? {} : { type: options.type }),
                ...(options?.uuid === undefined ? {} : { uuid: options.uuid }),
                path,
            }),
    };
}

export function bindObjectPath(endpoint: Endpoint, path: string): BoundObjectClient {
    const objects = createObjectClient(endpoint);
    return {
        invoke: (method, input, options) => objects.invoke(path, method, input, options),
        subscribe: (options) => objects.subscribe(path, options),
    };
}

export type ObjectMethodRule = "empty" | "none" | "passthrough" | string | readonly string[];

export function createObjectTransport<T>(
    endpoint: Endpoint,
    path: string,
    methods: Readonly<Record<string, ObjectMethodRule>>,
    extras?: (obj: BoundObjectClient) => Partial<T>,
): T {
    const obj = bindObjectPath(endpoint, path);
    const out: Record<string, unknown> = {};
    for (const [name, rule] of Object.entries(methods)) {
        out[name] =
            rule === "none"
                ? (signal?: AbortSignal) =>
                      obj.invoke(name, undefined, signal ? { signal } : undefined)
                : rule === "empty"
                  ? (signal?: AbortSignal) => obj.invoke(name, {}, signal ? { signal } : undefined)
                  : rule === "passthrough"
                    ? (input?: unknown, signal?: AbortSignal) =>
                          obj.invoke(name, input, signal ? { signal } : undefined)
                    : typeof rule === "string"
                      ? (value?: unknown, signal?: AbortSignal) =>
                            obj.invoke(
                                name,
                                value === undefined ? undefined : { [rule]: value },
                                signal ? { signal } : undefined,
                            )
                      : (...args: unknown[]) => {
                            const input: Record<string, unknown> = {};
                            for (let i = 0; i < rule.length; i += 1) {
                                if (args[i] !== undefined) input[rule[i]!] = args[i];
                            }
                            const signal = args[rule.length] as AbortSignal | undefined;
                            return obj.invoke(name, input, signal ? { signal } : undefined);
                        };
    }
    if (extras !== undefined) Object.assign(out, extras(obj));
    return out as T;
}

export async function openObjectEventStream<Event>(
    obj: BoundObjectClient,
    options: ObjectSubscribeOptions,
    decodeEvent: (payload: JsonValue | undefined) => Event,
): Promise<EventStreamPort<Event>> {
    return new EventStreamReader<Event>(await obj.subscribe(options), {
        decodeEvent,
        readGap: readStreamGapPayload,
    });
}
