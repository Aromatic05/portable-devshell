import { CONTROL_HOST } from "./Control.js";
import type { Endpoint } from "../transport/endpoint/Endpoint.js";
import { createPortClient } from "../transport/endpoint/PortClient.js";
import type { MessageStream } from "../transport/packet/Stream.js";
import type { JsonValue } from "../types/Json.js";

export interface ObjectMethodSummary {
    readonly allowed: boolean;
    readonly deniedReason?: string;
    readonly mutating?: boolean;
    readonly name: string;
    readonly visibility: string;
}

export interface VisibleObjectSummary {
    readonly definition: {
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
    readonly objects: readonly VisibleObjectSummary[];
    readonly revision: number;
}

export interface ObjectInvokeOptions {
    readonly as?: string;
    readonly signal?: AbortSignal;
}

export interface ObjectClient {
    describe(
        path: string,
        options?: ObjectInvokeOptions,
    ): Promise<VisibleObjectSummary>;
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
    subscribe(
        path: string,
        options?: {
            readonly as?: string;
            readonly fromRevision?: number;
        },
    ): Promise<MessageStream>;
}

export function createObjectClient(endpoint: Endpoint): ObjectClient {
    const port = createPortClient(endpoint, CONTROL_HOST, "object");
    return {
        describe: (path, options) =>
            port.request<VisibleObjectSummary>(
                "describe",
                {
                    ...(options?.as === undefined ? {} : { as: options.as }),
                    path,
                },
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
                    ...(options?.as === undefined ? {} : { as: options.as }),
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
                    ...(options?.as === undefined ? {} : { as: options.as }),
                    ...(options?.prefix === undefined ? {} : { prefix: options.prefix }),
                },
                options?.signal,
            ),
        subscribe: (path, options) =>
            port.open("subscribe", {
                ...(options?.as === undefined ? {} : { as: options.as }),
                ...(options?.fromRevision === undefined
                    ? {}
                    : { fromRevision: options.fromRevision }),
                path,
            }),
    };
}
