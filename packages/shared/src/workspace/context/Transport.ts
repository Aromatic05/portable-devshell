import { bindObjectPath } from "../../client/Object.js";
import { EventStreamReader, readStreamGapPayload, type EventStreamPort } from "../../client/Stream.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type { JsonValue } from "../../types/Json.js";
import type { ContextExternalBinding, ContextInstanceReference, ContextQuery, ContextRecord } from "./Model.js";

export interface ContextSnapshot { contexts: ContextRecord[]; revision: number; }
export interface ContextChangeEvent { ctxIds: string[]; revision: number; }
export interface ContextResolveInput {
    autoAttachRemote?: boolean;
    entryInstance?: string;
    externalBindings?: readonly ContextExternalBinding[];
    ctxId?: string;
    instance?: string;
    principal: string;
    touch?: boolean;
}
export interface ContextAutoSessionInput { autoRemote?: boolean; instance: string; principal?: string; workspace: string; }
export interface ContextAutoSessionResult { ctxId: string; instance: string; workspace: string; }

export interface ContextTransport {
    snapshot(signal?: AbortSignal): Promise<ContextSnapshot>;
    subscribe(fromRevision: number): Promise<EventStreamPort<ContextChangeEvent>>;
    disable(ctxId: string, signal?: AbortSignal): Promise<ContextRecord>;
    ensureAutoSession?(input: ContextAutoSessionInput, signal?: AbortSignal): Promise<ContextAutoSessionResult>;
    list(query?: ContextQuery, signal?: AbortSignal): Promise<ContextRecord[]>;
    renew(ctxId: string, signal?: AbortSignal): Promise<ContextRecord>;
    resolve(input: ContextResolveInput, signal?: AbortSignal): Promise<ContextRecord>;
    referenceInstance(ctxId: string, instance: string, signal?: AbortSignal): Promise<ContextInstanceReference | undefined>;
    validateForInstance(ctxId: string, instance: string, signal?: AbortSignal): Promise<ContextRecord>;
    detachInstance(instance: string, signal?: AbortSignal): Promise<ContextRecord[]>;
    reconcileInstance(instance: string, signal?: AbortSignal): Promise<void>;
}

export function createContextTransport(endpoint: Endpoint): ContextTransport {
    const obj = bindObjectPath(endpoint, "/contexts");
    return {
        snapshot: async (signal) => readContextSnapshot(await obj.invoke("snapshot", undefined, { signal })),
        subscribe: async (fromRevision) => new EventStreamReader(
            await obj.subscribe({ fromRevision }),
            { decodeEvent: readContextChangeEvent, readGap: readStreamGapPayload },
        ),
        disable: (ctxId, signal) => obj.invoke("disable", { ctxId }, { signal }),
        ensureAutoSession: (input, signal) => obj.invoke(
            "ensureAutoSession",
            {
                ...(input.autoRemote === undefined ? {} : { autoRemote: input.autoRemote }),
                instance: input.instance,
                ...(input.principal === undefined ? {} : { principal: input.principal }),
                workspace: input.workspace,
            },
            { signal },
        ),
        list: (query, signal) => obj.invoke("list", query, { signal }),
        renew: (ctxId, signal) => obj.invoke("renew", { ctxId }, { signal }),
        resolve: (input, signal) => obj.invoke("resolve", input, { signal }),
        referenceInstance: (ctxId, instance, signal) => obj.invoke("referenceInstance", { ctxId, instance }, { signal }),
        validateForInstance: (ctxId, instance, signal) => obj.invoke("validateForInstance", { ctxId, instance }, { signal }),
        detachInstance: (instance, signal) => obj.invoke("detachInstance", { instance }, { signal }),
        reconcileInstance: async (instance, signal) => { await obj.invoke("reconcileInstance", { instance }, { signal }); },
    };
}

function readContextSnapshot(value: JsonValue | undefined): ContextSnapshot {
    const r = typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
    if (!Array.isArray(r?.contexts) || typeof r.revision !== "number" || !Number.isSafeInteger(r.revision) || r.revision < 0) {
        throw new Error("Invalid Context snapshot.");
    }
    return { contexts: r.contexts as unknown as ContextRecord[], revision: r.revision };
}

function readContextChangeEvent(value: JsonValue | undefined): ContextChangeEvent {
    const r = typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
    if (!Array.isArray(r?.ctxIds) || !r.ctxIds.every((id) => typeof id === "string") || typeof r.revision !== "number" || !Number.isSafeInteger(r.revision) || r.revision < 0) {
        throw new Error("Invalid Context change event.");
    }
    return { ctxIds: r.ctxIds as string[], revision: r.revision };
}
