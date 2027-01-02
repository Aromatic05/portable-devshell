import { timingSafeEqual } from "node:crypto";

import type { JsonValue, MemoryScope } from "@portable-devshell/harness-contracts";
import { Errors, Input } from "@portable-devshell/shared";

import type { ChangeBus } from "./ChangeBus.js";
import type { Store } from "./Store.js";

export interface ScopeAnchors {
    readonly memoryScopeId?: string;
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly threadId?: string;
}

export function clampLimit(raw: number | undefined, fallback: number, max: number): number {
    if (raw === undefined || !Number.isFinite(raw)) return fallback;
    return Math.max(1, Math.min(Math.trunc(raw), max));
}

export function truncateUtf8Bytes(
    text: string,
    maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
    if (maxBytes <= 0) return { text: "", truncated: text.length > 0 };
    const buf = Buffer.from(text, "utf8");
    if (buf.byteLength <= maxBytes) return { text, truncated: false };
    let end = maxBytes;
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
    return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

export function safeTokenEquals(a: string, b: string): boolean {
    const ba = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function extractHandlePid(handle: unknown): number | undefined {
    const o = asObj(handle);
    if (!o) return undefined;
    if (typeof o.pid === "number" && Number.isInteger(o.pid) && o.pid > 0) return o.pid;
    const proc = asObj(o.child) ?? asObj(asObj(o.rpc)?.child);
    const pid = proc?.pid;
    return typeof pid === "number" &&
        Number.isInteger(pid) &&
        pid > 0 &&
        proc?.exitCode == null &&
        proc?.signalCode == null
        ? pid
        : undefined;
}

export function parseRequestUrl(
    rawUrl: string | undefined,
    hostHeader?: string | string[] | null,
    fallbackPath = "/",
): URL | undefined {
    const rawHost = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader)?.trim();
    try {
        return new URL(rawUrl ?? fallbackPath, `http://${rawHost || "127.0.0.1"}`);
    } catch {
        return undefined;
    }
}

export const asObj = (v: unknown): Record<string, unknown> | undefined =>
    Input.asRecord<Record<string, unknown>>(v);
export const optStr = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;
export const rawStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
export const optBool = (v: unknown): boolean | undefined =>
    typeof v === "boolean" ? v : undefined;
export const optNum = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
export const colStr = (v: unknown): string | undefined => (v ? String(v) : undefined);
export const parseJsonCol = <T>(raw: unknown): T | undefined =>
    raw ? (JSON.parse(String(raw)) as T) : undefined;
export const reqStr = (v: string, label: string): string => {
    const s = v.trim();
    if (!s) throw new Error(`${label} must not be empty`);
    return s;
};
export const toolJson = (
    data: unknown,
): { readonly output: string; readonly structured: JsonValue } => ({
    output: JSON.stringify(data),
    structured: data as JsonValue,
});
export const toolError = (err: unknown): { readonly output: string; readonly isError: true } => ({
    output: JSON.stringify({ error: Errors.message(err) }),
    isError: true,
});

export function pickNullable<T>(
    patchVal: T | null | undefined,
    existingVal: T | undefined,
): T | null {
    if (patchVal === null) return null;
    if (patchVal !== undefined) return patchVal;
    return existingVal ?? null;
}

export function normalizeScopeAnchors(scope: MemoryScope, anchors: ScopeAnchors): ScopeAnchors {
    const scopePart = anchors.memoryScopeId ? { memoryScopeId: anchors.memoryScopeId } : {};
    switch (scope) {
        case "global":
            return { ...scopePart };
        case "project":
            if (!anchors.projectId) throw new Error("project scope requires projectId");
            return { ...scopePart, projectId: anchors.projectId };
        case "session":
            if (!anchors.sessionId) throw new Error("session scope requires sessionId");
            return {
                ...scopePart,
                ...(anchors.projectId ? { projectId: anchors.projectId } : {}),
                sessionId: anchors.sessionId,
            };
        case "thread":
            if (!anchors.threadId) throw new Error("thread scope requires threadId");
            return {
                ...scopePart,
                ...(anchors.projectId ? { projectId: anchors.projectId } : {}),
                ...(anchors.sessionId ? { sessionId: anchors.sessionId } : {}),
                threadId: anchors.threadId,
            };
        default:
            throw new Error(`Invalid scope: ${String(scope)}`);
    }
}

export function buildScopeVisibilitySql(
    alias: string,
    ctx: ScopeAnchors,
): { readonly clause: string; readonly params: string[] } {
    const branches = [`${alias}.scope = 'global'`];
    const params: string[] = [];
    if (ctx.projectId) {
        branches.push(`(${alias}.scope = 'project' AND ${alias}.project_id = ?)`);
        params.push(ctx.projectId);
    }
    if (ctx.sessionId) {
        branches.push(`(${alias}.scope = 'session' AND ${alias}.session_id = ?)`);
        params.push(ctx.sessionId);
    }
    if (ctx.threadId) {
        branches.push(`(${alias}.scope = 'thread' AND ${alias}.thread_id = ?)`);
        params.push(ctx.threadId);
    }
    return { clause: `(${branches.join(" OR ")})`, params };
}

export function buildMemoryVisibilitySql(
    alias: string,
    ctx: ScopeAnchors,
): { readonly clause: string; readonly params: string[] } {
    const base = buildScopeVisibilitySql(alias, ctx);
    if (ctx.memoryScopeId) {
        return {
            clause: `(${alias}.memory_scope_id = ? AND ${base.clause})`,
            params: [ctx.memoryScopeId, ...base.params],
        };
    }
    return {
        clause: `(${alias}.memory_scope_id IS NULL AND ${base.clause})`,
        params: base.params,
    };
}

export type EventPayload = JsonValue | object;

export interface DomainEventSpec {
    readonly topic: string;
    readonly kind: string;
    readonly payload: EventPayload;
}

export function commitDomainTx<T>(
    store: Store,
    bus: ChangeBus,
    topic: string,
    eventKind: string,
    fn: () => {
        readonly result: T;
        readonly payload: EventPayload;
        readonly skipPublish?: boolean;
    },
    nowIso = () => new Date().toISOString(),
): T {
    return commitDomainEvents(
        store,
        bus,
        () => {
            const out = fn();
            return {
                result: out.result,
                events: out.skipPublish ? [] : [{ topic, kind: eventKind, payload: out.payload }],
            };
        },
        nowIso,
    );
}

export function commitDomainEvents<T>(
    store: Store,
    bus: ChangeBus,
    fn: () => { readonly result: T; readonly events: readonly DomainEventSpec[] },
    nowIso = () => new Date().toISOString(),
): T {
    return store.transaction(() => {
        const out = fn();
        if (out.events.length > 0) {
            const stamped = out.events.map((ev) => ({ rev: store.bumpRevision(), ev }));
            store.onAfterCommit(() => {
                const ts = nowIso();
                for (const item of stamped) {
                    bus.publishCommitted(
                        item.rev,
                        item.ev.topic,
                        item.ev.kind,
                        item.ev.payload,
                        ts,
                    );
                }
            });
        }
        return out.result;
    });
}

export type DomainErrorHandler = (error: unknown, context: string) => void;

export function reportDomainError(
    onError: DomainErrorHandler | undefined,
    error: unknown,
    context: string,
): void {
    try {
        onError?.(error, context);
    } catch {
        // Isolate error-reporter failures
    }
}

export function fireAsyncTask(
    fn: () => unknown,
    context: string,
    onError?: DomainErrorHandler,
): void {
    try {
        void Promise.resolve(fn()).catch((err) => reportDomainError(onError, err, context));
    } catch (err) {
        reportDomainError(onError, err, context);
    }
}
