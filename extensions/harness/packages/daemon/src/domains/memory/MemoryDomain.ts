import { randomUUID } from "node:crypto";

import type { JsonValue, MemoryEntry, MemoryScope } from "@portable-devshell/harness-contracts";

import {
    buildMemoryVisibilitySql,
    clampLimit,
    normalizeScopeAnchors,
    toolError,
    toolJson,
    type ChangeBus,
    type ScopeAnchors,
    type Store,
} from "../../base/index.js";
import type {
    ToolCallContext,
    ToolDomainRegistration,
    ToolExecutionResult,
} from "../../gateways/mcp/ToolRegistry.js";
import { rowToMemoryEntry, type MemoryStore, type SearchMemoriesOptions } from "./MemoryStore.js";
import { PassiveMemoryStore, type PassiveTopicStatus } from "./PassiveMemoryStore.js";

export interface MemoryDomainOptions {
    readonly memoryStore: MemoryStore;
    readonly coreStore: Store;
    readonly bus: ChangeBus;
}

export interface ListMemoriesFilter {
    readonly scope?: MemoryScope;
    readonly memoryScopeId?: string | null;
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly pinned?: boolean;
    readonly limit?: number;
    readonly visibleTo?: ScopeAnchors;
}

export type SearchDomainMemoriesOptions = SearchMemoriesOptions;

export interface UpsertMemoryInput {
    readonly id?: string;
    readonly scope: MemoryScope;
    readonly memoryScopeId?: string;
    readonly projectId?: string;
    readonly sessionId?: string;
    readonly threadId?: string;
    readonly key: string;
    readonly title: string;
    readonly content: string;
    readonly tags?: readonly string[];
    readonly pinned?: boolean;
}

export interface MemoryContextOptions {
    readonly memoryScopeId?: string;
    readonly maxEntries?: number;
    readonly maxChars?: number;
}

const SCOPE_RANK: Record<MemoryScope, number> = {
    thread: 4,
    session: 3,
    project: 2,
    global: 1,
};

function buildMemoryWhere(filter: SearchDomainMemoriesOptions): {
    clauses: string[];
    params: (string | number)[];
} {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.scope) {
        clauses.push("m.scope = ?");
        params.push(filter.scope);
    }
    if (filter.memoryScopeId === null) {
        clauses.push("m.memory_scope_id IS NULL");
    } else if (filter.memoryScopeId) {
        clauses.push("m.memory_scope_id = ?");
        params.push(filter.memoryScopeId);
    }
    if (filter.projectId) {
        clauses.push("m.project_id = ?");
        params.push(filter.projectId);
    }
    if (filter.sessionId) {
        clauses.push("m.session_id = ?");
        params.push(filter.sessionId);
    }
    if (filter.threadId) {
        clauses.push("m.thread_id = ?");
        params.push(filter.threadId);
    }
    if (filter.visibleTo) {
        const vis = buildMemoryVisibilitySql("m", filter.visibleTo);
        clauses.push(vis.clause);
        params.push(...vis.params);
    }
    return { clauses, params };
}

function isVisibleInContext(entry: MemoryEntry, scope: ScopeAnchors): boolean {
    if (scope.memoryScopeId) {
        if (entry.memoryScopeId !== scope.memoryScopeId) return false;
    } else if (entry.memoryScopeId) {
        return false;
    }
    if (!scope.projectId && !scope.sessionId && !scope.threadId) {
        return entry.scope === "global";
    }
    switch (entry.scope) {
        case "global":
            return true;
        case "project":
            return Boolean(scope.projectId && entry.projectId === scope.projectId);
        case "session":
            return Boolean(scope.sessionId && entry.sessionId === scope.sessionId);
        case "thread":
            return Boolean(scope.threadId && entry.threadId === scope.threadId);
    }
}

export function buildMemoryContext(
    store: MemoryStore,
    projectId?: string,
    sessionId?: string,
    threadId?: string,
    opts: MemoryContextOptions = {},
): string {
    const maxEntries = clampLimit(opts.maxEntries, 20, 100);
    const maxChars = clampLimit(opts.maxChars, 8000, 32000);
    const vis = buildMemoryVisibilitySql("m", {
        ...(opts.memoryScopeId ? { memoryScopeId: opts.memoryScopeId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(threadId ? { threadId } : {}),
    });

    const rows = store
        .stmt(
            `SELECT m.* FROM memories m
             WHERE ${vis.clause}
             ORDER BY m.pinned DESC, m.updated_at DESC, m.id ASC`,
        )
        .all(...vis.params) as Record<string, unknown>[];
    if (rows.length === 0) return "";

    const entries = rows
        .map(rowToMemoryEntry)
        .sort((a, b) => {
            const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
            if (pinDiff !== 0) return pinDiff;
            const scopeDiff = SCOPE_RANK[b.scope] - SCOPE_RANK[a.scope];
            if (scopeDiff !== 0) return scopeDiff;
            return b.updatedAt.localeCompare(a.updatedAt);
        })
        .slice(0, maxEntries);

    const lines: string[] = [];
    let usedChars = 0;
    for (const entry of entries) {
        const tagPart = entry.tags?.length ? ` (${entry.tags.join(", ")})` : "";
        const pinPart = entry.pinned ? "[pinned] " : "";
        const line = `- ${pinPart}[${entry.scope}:${entry.key}] ${entry.title}${tagPart}: ${entry.content}`;
        if (usedChars + line.length + 1 > maxChars) {
            const remaining = maxChars - usedChars;
            if (remaining > 32) lines.push(`${line.slice(0, remaining - 1)}…`);
            break;
        }
        lines.push(line);
        usedChars += line.length + 1;
    }
    return lines.join("\n");
}

export class MemoryDomain {
    private readonly store: MemoryStore;
    private readonly coreStore: Store;
    private readonly bus: ChangeBus;
    private readonly passive: PassiveMemoryStore;

    constructor(options: MemoryDomainOptions) {
        this.store = options.memoryStore;
        this.coreStore = options.coreStore;
        this.bus = options.bus;
        this.passive = new PassiveMemoryStore(this.store, this.coreStore);
    }

    archiveThreadTail(
        threadId: string,
        summaryHint?: string,
    ): { readonly batchId?: string; readonly archivedEvents: number } {
        return this.passive.archiveThreadTail(threadId, summaryHint);
    }

    replayPreparedPassiveBatches(): { readonly replayed: number; readonly invalidated: number } {
        return this.passive.replayPreparedBatches();
    }

    invalidateThreadHistory(threadId: string, afterSeq: number, nowIso: string): void {
        this.passive.invalidateThreadHistory(threadId, afterSeq, nowIso);
    }

    listScopes(): string[] {
        const activeRows = this.store
            .stmt(
                `SELECT DISTINCT memory_scope_id AS sid FROM memories
                 WHERE memory_scope_id IS NOT NULL AND memory_scope_id != ''`,
            )
            .all() as { sid: string }[];
        const passiveRows = this.store
            .stmt(
                `SELECT DISTINCT memory_scope_id AS sid FROM passive_topics
                 WHERE memory_scope_id IS NOT NULL AND memory_scope_id != ''`,
            )
            .all() as { sid: string }[];
        return Array.from(
            new Set([...activeRows.map((r) => r.sid), ...passiveRows.map((r) => r.sid)]),
        ).sort();
    }

    listPassiveTopics(memoryScopeId: string, limit = 50) {
        return this.passive.listTopics(memoryScopeId, { limit: clampLimit(limit, 50, 200) });
    }

    listPassiveEvents(memoryScopeId: string, topicId?: string, limit = 50) {
        const capped = clampLimit(limit, 50, 200);
        if (topicId) {
            return (this.passive.getTopicTimeline(memoryScopeId, topicId)?.events ?? []).slice(
                0,
                capped,
            );
        }
        return this.passive.listRecentEvents(memoryScopeId, capped);
    }

    deletePassiveTopic(memoryScopeId: string, topicId: string): boolean {
        const info = this.store.transaction(() => {
            this.store
                .stmt("DELETE FROM passive_events WHERE memory_scope_id = ? AND topic_id = ?")
                .run(memoryScopeId, topicId);
            return this.store
                .stmt("DELETE FROM passive_topics WHERE memory_scope_id = ? AND topic_id = ?")
                .run(memoryScopeId, topicId);
        });
        return Number(info.changes ?? 0) > 0;
    }

    list(filter: ListMemoriesFilter = {}): MemoryEntry[] {
        const { clauses, params } = buildMemoryWhere(filter);
        if (filter.pinned !== undefined) {
            clauses.push("m.pinned = ?");
            params.push(filter.pinned ? 1 : 0);
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.store
            .stmt(
                `SELECT m.* FROM memories m ${where}
                 ORDER BY m.pinned DESC, m.updated_at DESC, m.id ASC
                 LIMIT ?`,
            )
            .all(...params, clampLimit(filter.limit, 100, 500)) as Record<string, unknown>[];
        return rows.map(rowToMemoryEntry);
    }

    get(id: string): MemoryEntry | undefined {
        const row = this.store.stmt("SELECT * FROM memories WHERE id = ?").get(id) as
            Record<string, unknown> | undefined;
        return row ? rowToMemoryEntry(row) : undefined;
    }

    upsert(input: UpsertMemoryInput): MemoryEntry {
        const key = input.key.trim();
        const title = input.title.trim();
        const content = input.content.trim();
        if (!key) throw new Error("Memory key must not be empty");
        if (!title) throw new Error("Memory title must not be empty");
        if (!content) throw new Error("Memory content must not be empty");

        const anchors = normalizeScopeAnchors(input.scope, input);
        const memoryScopeId = anchors.memoryScopeId ?? null;
        const projectId = anchors.projectId ?? null;
        const sessionId = anchors.sessionId ?? null;
        const threadId = anchors.threadId ?? null;

        const now = new Date().toISOString();
        const result = this.store.transaction(() => {
            const existing =
                (input.id ? this.get(input.id) : undefined) ??
                this.findByScopeAndKey(
                    input.scope,
                    key,
                    memoryScopeId,
                    projectId,
                    sessionId,
                    threadId,
                );

            if (existing) {
                if (input.id && (existing.memoryScopeId ?? null) !== memoryScopeId) {
                    throw new Error(
                        `Memory "${existing.id}" belongs to a different memoryScopeId and cannot be re-parented`,
                    );
                }
                const tagsJson =
                    input.tags === undefined
                        ? existing.tags?.length
                            ? JSON.stringify(existing.tags)
                            : null
                        : input.tags.length > 0
                          ? JSON.stringify([...input.tags])
                          : null;
                this.store
                    .stmt(
                        `UPDATE memories
                         SET scope = ?, memory_scope_id = ?, project_id = ?, session_id = ?, thread_id = ?,
                             key = ?, title = ?, content = ?, tags_json = ?, pinned = ?,
                             updated_at = ?
                         WHERE id = ?`,
                    )
                    .run(
                        input.scope,
                        memoryScopeId,
                        projectId,
                        sessionId,
                        threadId,
                        key,
                        title,
                        content,
                        tagsJson,
                        (input.pinned ?? existing.pinned) ? 1 : 0,
                        now,
                        existing.id,
                    );
                const updated = this.get(existing.id)!;
                return updated;
            }

            const id = input.id?.trim() || `mem_${randomUUID().slice(0, 12)}`;
            const tagsJson =
                input.tags && input.tags.length > 0 ? JSON.stringify([...input.tags]) : null;
            this.store
                .stmt(
                    `INSERT INTO memories (
                        id, scope, memory_scope_id, project_id, session_id, thread_id,
                        key, title, content, tags_json, pinned, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    id,
                    input.scope,
                    memoryScopeId,
                    projectId,
                    sessionId,
                    threadId,
                    key,
                    title,
                    content,
                    tagsJson,
                    input.pinned ? 1 : 0,
                    now,
                    now,
                );
            const created = this.get(id)!;
            return created;
        });
        const revision = this.coreStore.bumpRevision();
        this.bus.publishCommitted(revision, "memory", "memory.upserted", { memory: result }, now);
        return result;
    }

    delete(id: string): boolean {
        const deleted = this.store.transaction(() => {
            return this.store.stmt("DELETE FROM memories WHERE id = ?").run(id).changes > 0;
        });
        if (deleted) {
            const revision = this.coreStore.bumpRevision();
            this.bus.publishCommitted(revision, "memory", "memory.deleted", { id });
        }
        return deleted;
    }

    search(query: string, opts: SearchDomainMemoriesOptions = {}): MemoryEntry[] {
        if (!opts.visibleTo && !opts.scope && (opts.projectId || opts.sessionId || opts.threadId)) {
            return this.store.searchMemories(query, {
                ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
                visibleTo: {
                    ...(opts.projectId ? { projectId: opts.projectId } : {}),
                    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
                    ...(opts.threadId ? { threadId: opts.threadId } : {}),
                },
            });
        }
        return this.store.searchMemories(query, opts);
    }

    buildMemoryContext(
        projectId?: string,
        sessionId?: string,
        threadId?: string,
        opts?: MemoryContextOptions,
    ): string {
        return buildMemoryContext(this.store, projectId, sessionId, threadId, opts);
    }

    getToolRegistration(): ToolDomainRegistration {
        return {
            domain: "memory",
            capabilityHint:
                "Use `memory` to recall or persist durable facts, decisions, and preferences across turns.",
            tools: [
                {
                    name: "memory",
                    description:
                        "Read, search, save, or delete persistent memories. Defaults to layer='active' (explicit facts/preferences). Use layer='passive' to browse/search archived conversation topics & timelines or maintain topic/event metadata (source anchors are read-only).",
                    tier: "direct",
                    inputSchema: {
                        type: "object",
                        additionalProperties: false,
                        required: ["action"],
                        properties: {
                            action: {
                                type: "string",
                                enum: ["list", "get", "search", "upsert", "delete"],
                            },
                            layer: {
                                type: "string",
                                enum: ["active", "passive"],
                                description:
                                    "Memory layer: 'active' (default) for explicit facts, 'passive' for archived conversation topics/events.",
                            },
                            id: { type: "string" },
                            scope: {
                                type: "string",
                                enum: ["global", "project", "session", "thread"],
                            },
                            key: { type: "string" },
                            title: { type: "string" },
                            summary: { type: "string" },
                            content: { type: "string" },
                            status: {
                                type: "string",
                                enum: ["ongoing", "resolved", "archived", "merged"],
                            },
                            topicId: { type: "string" },
                            mergeIntoTopicId: { type: "string" },
                            query: { type: "string" },
                            tags: { type: "array", items: { type: "string" } },
                            pinned: { type: "boolean" },
                            limit: { type: "integer", minimum: 1, maximum: 200 },
                        },
                    },
                    execute: (input, ctx) => this.handleToolCall(input, ctx),
                },
            ],
        };
    }

    private handleToolCall(
        input: JsonValue,
        ctx?: Partial<Pick<ToolCallContext, "scope">>,
    ): ToolExecutionResult {
        if (!input || typeof input !== "object" || Array.isArray(input)) {
            return toolError("memory input must be an object");
        }
        const scopeCtx: ScopeAnchors = {
            ...(ctx?.scope?.memoryScopeId ? { memoryScopeId: ctx.scope.memoryScopeId } : {}),
            ...(ctx?.scope?.projectId ? { projectId: ctx.scope.projectId } : {}),
            ...(ctx?.scope?.sessionId ? { sessionId: ctx.scope.sessionId } : {}),
            ...(ctx?.scope?.threadId ? { threadId: ctx.scope.threadId } : {}),
        };
        const args = input as Record<string, unknown>;
        const action = String(args.action ?? "");
        const layer = args.layer === "passive" ? "passive" : "active";
        try {
            if (layer === "passive") {
                return this.handlePassiveToolCall(action, args, scopeCtx);
            }
            switch (action) {
                case "list": {
                    const scope = args.scope as MemoryScope | undefined;
                    const entries = this.list({
                        ...(scope ? { scope } : {}),
                        ...(typeof args.pinned === "boolean" ? { pinned: args.pinned } : {}),
                        ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
                        visibleTo: scopeCtx,
                    });
                    return toolJson({ entries });
                }
                case "get": {
                    const id = typeof args.id === "string" ? args.id : "";
                    if (!id) throw new Error("id is required for memory get");
                    const found = this.get(id);
                    const entry = found && isVisibleInContext(found, scopeCtx) ? found : null;
                    return toolJson({ entry });
                }
                case "search": {
                    const query = typeof args.query === "string" ? args.query : "";
                    const scope = args.scope as MemoryScope | undefined;
                    const entries = this.search(query, {
                        ...(scope ? { scope } : {}),
                        ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
                        visibleTo: scopeCtx,
                    });
                    return toolJson({ entries });
                }
                case "upsert": {
                    const id = typeof args.id === "string" ? args.id.trim() : undefined;
                    if (id) {
                        const existing = this.get(id);
                        if (existing && !isVisibleInContext(existing, scopeCtx)) {
                            throw new Error(`Memory "${id}" is outside current scope`);
                        }
                    }
                    const scope =
                        (args.scope as MemoryScope | undefined) ??
                        (scopeCtx.memoryScopeId?.startsWith("session:") && scopeCtx.sessionId
                            ? "session"
                            : scopeCtx.projectId
                              ? "project"
                              : "global");
                    const key = typeof args.key === "string" ? args.key : "";
                    const title = typeof args.title === "string" ? args.title : key;
                    const content = typeof args.content === "string" ? args.content : "";
                    const tags = Array.isArray(args.tags)
                        ? args.tags.filter((t): t is string => typeof t === "string")
                        : undefined;
                    const entry = this.upsert({
                        ...(id ? { id } : {}),
                        scope,
                        ...scopeCtx,
                        key,
                        title,
                        content,
                        ...(tags !== undefined ? { tags } : {}),
                        ...(typeof args.pinned === "boolean" ? { pinned: args.pinned } : {}),
                    });
                    return toolJson({ entry });
                }
                case "delete": {
                    const id = typeof args.id === "string" ? args.id : "";
                    if (!id) throw new Error("id is required for memory delete");
                    const existing = this.get(id);
                    const deleted =
                        existing && isVisibleInContext(existing, scopeCtx)
                            ? this.delete(id)
                            : false;
                    return toolJson({ deleted, id });
                }
                default:
                    return toolError(`Unsupported memory action "${action}"`);
            }
        } catch (error) {
            return toolError(error);
        }
    }

    private handlePassiveToolCall(
        action: string,
        args: Record<string, unknown>,
        scopeCtx: ScopeAnchors,
    ): ToolExecutionResult {
        const memoryScopeId =
            scopeCtx.memoryScopeId?.trim() ||
            (scopeCtx.sessionId ? `session:${scopeCtx.sessionId}` : undefined);
        if (!memoryScopeId) {
            return toolError("Passive memory requires an active session or memoryScopeId");
        }
        const limit = typeof args.limit === "number" ? args.limit : undefined;
        switch (action) {
            case "list": {
                const status =
                    typeof args.status === "string"
                        ? (args.status as PassiveTopicStatus)
                        : undefined;
                return toolJson({
                    layer: "passive",
                    memoryScopeId,
                    topics: this.passive.listTopics(memoryScopeId, {
                        ...(status ? { status } : {}),
                        ...(limit !== undefined ? { limit } : {}),
                    }),
                    recentEvents: this.passive.listRecentEvents(memoryScopeId, limit),
                });
            }
            case "get": {
                const id = typeof args.id === "string" ? args.id.trim() : "";
                if (!id) throw new Error("id (top_...) is required for passive memory get");
                const timeline = this.passive.getTopicTimeline(memoryScopeId, id);
                return toolJson({ layer: "passive", timeline });
            }
            case "search": {
                const query = typeof args.query === "string" ? args.query : "";
                return toolJson({
                    layer: "passive",
                    memoryScopeId,
                    ...this.passive.search(memoryScopeId, query, limit),
                });
            }
            case "upsert": {
                const id = typeof args.id === "string" ? args.id : "";
                const result = this.passive.maintain(memoryScopeId, {
                    id,
                    ...(typeof args.title === "string" ? { title: args.title } : {}),
                    ...(typeof args.summary === "string" ? { summary: args.summary } : {}),
                    ...(typeof args.status === "string"
                        ? { status: args.status as PassiveTopicStatus }
                        : {}),
                    ...(typeof args.topicId === "string" ? { topicId: args.topicId } : {}),
                    ...(typeof args.mergeIntoTopicId === "string"
                        ? { mergeIntoTopicId: args.mergeIntoTopicId }
                        : {}),
                });
                return toolJson({ layer: "passive", ...result });
            }
            case "delete": {
                const id = typeof args.id === "string" ? args.id : "";
                if (!id) throw new Error("id is required for passive memory delete");
                const forgotten = this.passive.forget(memoryScopeId, id);
                return toolJson({ layer: "passive", forgotten, id });
            }
            default:
                return toolError(`Unsupported passive memory action "${action}"`);
        }
    }

    private findByScopeAndKey(
        scope: MemoryScope,
        key: string,
        memoryScopeId: string | null,
        projectId: string | null,
        sessionId: string | null,
        threadId: string | null,
    ): MemoryEntry | undefined {
        const row = this.store
            .stmt(
                `SELECT * FROM memories
                 WHERE scope = ? AND key = ?
                   AND memory_scope_id IS ?
                   AND project_id IS ?
                   AND session_id IS ?
                   AND thread_id IS ?
                 LIMIT 1`,
            )
            .get(scope, key, memoryScopeId, projectId, sessionId, threadId) as
            Record<string, unknown> | undefined;
        return row ? rowToMemoryEntry(row) : undefined;
    }
}
