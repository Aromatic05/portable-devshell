import {
    EventStreamReader,
    readStreamGapPayload,
    type EventStreamPort,
} from "../../client/Stream.js";
import {
    readContextSnapshot,
    readContextChangeEvent,
    type ContextSnapshot,
    type ContextChangeEvent,
} from "./Revision.js";
export type { ContextSnapshot, ContextChangeEvent } from "./Revision.js";
import { createObjectClient } from "../../client/Object.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type {
    ContextExternalBinding,
    ContextInstanceReference,
    ContextQuery,
    ContextRecord,
} from "./Model.js";

export interface ContextResolveInput {
    autoAttachRemote?: boolean;
    entryInstance?: string;
    externalBindings?: readonly ContextExternalBinding[];
    ctxId?: string;
    instance?: string;
    principal: string;
    touch?: boolean;
}

export interface ContextAutoSessionInput {
    autoRemote?: boolean;
    instance: string;
    principal?: string;
    workspace: string;
}

export interface ContextAutoSessionResult {
    ctxId: string;
    instance: string;
    workspace: string;
}

export interface ContextTransport {
    snapshot(signal?: AbortSignal): Promise<ContextSnapshot>;
    subscribe(
        fromRevision: number,
    ): Promise<EventStreamPort<ContextChangeEvent>>;
    disable(ctxId: string, signal?: AbortSignal): Promise<ContextRecord>;
    ensureAutoSession?(
        input: ContextAutoSessionInput,
        signal?: AbortSignal,
    ): Promise<ContextAutoSessionResult>;
    list(query?: ContextQuery, signal?: AbortSignal): Promise<ContextRecord[]>;
    renew(ctxId: string, signal?: AbortSignal): Promise<ContextRecord>;
    resolve(
        input: ContextResolveInput,
        signal?: AbortSignal,
    ): Promise<ContextRecord>;
    referenceInstance(
        ctxId: string,
        instance: string,
        signal?: AbortSignal,
    ): Promise<ContextInstanceReference | undefined>;
    validateForInstance(
        ctxId: string,
        instance: string,
        signal?: AbortSignal,
    ): Promise<ContextRecord>;
    detachInstance(
        instance: string,
        signal?: AbortSignal,
    ): Promise<ContextRecord[]>;
    reconcileInstance(instance: string, signal?: AbortSignal): Promise<void>;
}

export function createContextTransport(endpoint: Endpoint): ContextTransport {
    const objects = createObjectClient(endpoint);
    return {
        snapshot: async (signal) =>
            readContextSnapshot(
                await objects.invoke("/contexts", "snapshot", undefined, { signal }),
            ),
        subscribe: async (fromRevision) =>
            new EventStreamReader(
                await objects.subscribe("/contexts", { fromRevision }),
                {
                    decodeEvent: readContextChangeEvent,
                    readGap: readStreamGapPayload,
                },
            ),
        disable: (ctxId, signal) =>
            objects.invoke<ContextRecord>("/contexts", "disable", { ctxId }, { signal }),
        ensureAutoSession: (input, signal) =>
            objects.invoke<ContextAutoSessionResult>(
                "/contexts",
                "ensureAutoSession",
                {
                    ...(input.autoRemote === undefined
                        ? {}
                        : { autoRemote: input.autoRemote }),
                    instance: input.instance,
                    ...(input.principal === undefined ? {} : { principal: input.principal }),
                    workspace: input.workspace,
                },
                { signal },
            ),
        list: (query, signal) =>
            objects.invoke<ContextRecord[]>("/contexts", "list", query, { signal }),
        renew: (ctxId, signal) =>
            objects.invoke<ContextRecord>("/contexts", "renew", { ctxId }, { signal }),
        resolve: (input, signal) =>
            objects.invoke<ContextRecord>("/contexts", "resolve", input, { signal }),
        referenceInstance: (ctxId, instance, signal) =>
            objects.invoke<ContextInstanceReference | undefined>(
                "/contexts",
                "referenceInstance",
                { ctxId, instance },
                { signal },
            ),
        validateForInstance: (ctxId, instance, signal) =>
            objects.invoke<ContextRecord>(
                "/contexts",
                "validateForInstance",
                { ctxId, instance },
                { signal },
            ),
        detachInstance: (instance, signal) =>
            objects.invoke<ContextRecord[]>(
                "/contexts",
                "detachInstance",
                { instance },
                { signal },
            ),
        reconcileInstance: async (instance, signal) => {
            await objects.invoke("/contexts", "reconcileInstance", { instance }, { signal });
        },
    };
}
