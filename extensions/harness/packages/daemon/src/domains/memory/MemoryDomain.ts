import { randomUUID } from "node:crypto";

import type { JsonValue, MemoryEntry, MemoryScope } from "@portable-devshell/harness-contracts";

import {
    buildScopeVisibilitySql,
    clampLimit,
    commitDomainTx,
    normalizeScopeAnchors,
    rowToMemoryEntry,
    toolError,
    toolJson,
    type ChangeBus,
    type ScopeAnchors,
    type SearchMemoriesOptions,
    type Store,
} from "../../base/index.js";
import type {
    ToolCallContext,
    ToolDomainRegistration,
    ToolExecutionResult,
} from "../../gateways/mcp/ToolRegistry.js";

export interface MemoryDomainOptions {
    readonly store: Store;
    readonly bus: ChangeBus;
}

export interface ListMemoriesFilter {
    readonly scope?: MemoryScope;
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
        const vis = buildScopeVisibilitySql("m", filter.visibleTo);
        clauses.push(vis.clause);
        params.push(...vis.params);
    }
    return { clauses, params };
}

function isVisibleInContext(entry: MemoryEntry, scope: ScopeAnchors): boolean {
    if (!scope.projectId && !scope.sessionId && !scope.threadId) return true;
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
    store: Store,
    projectId?: string,
    sessionId?: string,
    threadId?: string,
    opts: MemoryContextOptions = {},
): string {
    const maxEntries = clampLimit(opts.maxEntries, 20, 100);
    const maxChars = clampLimit(opts.maxChars, 8000, 32000);
    const vis = buildScopeVisibilitySql("m", {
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
    private readonly store: Store;
    private readonly bus: ChangeBus;

    constructor(options: MemoryDomainOptions) {
        this.store = options.store;
        this.bus = options.bus;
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
        const projectId = anchors.projectId ?? null;
        const sessionId = anchors.sessionId ?? null;
        const threadId = anchors.threadId ?? null;

        return commitDomainTx(this.store, this.bus, "memory", "memory.upserted", () => {
            const now = new Date().toISOString();
            const existing =
                (input.id ? this.get(input.id) : undefined) ??
                this.findByScopeAndKey(input.scope, key, projectId, sessionId, threadId);

            if (existing) {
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
                         SET scope = ?, project_id = ?, session_id = ?, thread_id = ?,
                             key = ?, title = ?, content = ?, tags_json = ?, pinned = ?,
                             updated_at = ?
                         WHERE id = ?`,
                    )
                    .run(
                        input.scope,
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
                return { result: updated, payload: { memory: updated } };
            }

            const id = input.id?.trim() || `mem_${randomUUID().slice(0, 12)}`;
            const tagsJson =
                input.tags && input.tags.length > 0 ? JSON.stringify([...input.tags]) : null;
            this.store
                .stmt(
                    `INSERT INTO memories (
                        id, scope, project_id, session_id, thread_id,
                        key, title, content, tags_json, pinned, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    id,
                    input.scope,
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
            return { result: created, payload: { memory: created } };
        });
    }

    delete(id: string): boolean {
        return commitDomainTx(this.store, this.bus, "memory", "memory.deleted", () => {
            const info = this.store.stmt("DELETE FROM memories WHERE id = ?").run(id);
            if (info.changes === 0) return { result: false, payload: null, skipPublish: true };
            return { result: true, payload: { id } };
        });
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
                        "Read, search, save, or delete persistent memories scoped to global, project, session, or thread.",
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
                            id: { type: "string" },
                            scope: {
                                type: "string",
                                enum: ["global", "project", "session", "thread"],
                            },
                            key: { type: "string" },
                            title: { type: "string" },
                            content: { type: "string" },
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
            ...(ctx?.scope?.projectId ? { projectId: ctx.scope.projectId } : {}),
            ...(ctx?.scope?.sessionId ? { sessionId: ctx.scope.sessionId } : {}),
            ...(ctx?.scope?.threadId ? { threadId: ctx.scope.threadId } : {}),
        };
        const hasAnchors = Boolean(scopeCtx.projectId || scopeCtx.sessionId || scopeCtx.threadId);
        const args = input as Record<string, unknown>;
        const action = String(args.action ?? "");
        try {
            switch (action) {
                case "list": {
                    const scope = args.scope as MemoryScope | undefined;
                    const entries = this.list({
                        ...(scope ? { scope } : {}),
                        ...(typeof args.pinned === "boolean" ? { pinned: args.pinned } : {}),
                        ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
                        ...(hasAnchors ? { visibleTo: scopeCtx } : {}),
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
                        ...(hasAnchors ? { visibleTo: scopeCtx } : {}),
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
                        (scopeCtx.projectId ? "project" : "global");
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

    private findByScopeAndKey(
        scope: MemoryScope,
        key: string,
        projectId: string | null,
        sessionId: string | null,
        threadId: string | null,
    ): MemoryEntry | undefined {
        const row = this.store
            .stmt(
                `SELECT * FROM memories
                 WHERE scope = ? AND key = ?
                   AND project_id IS ?
                   AND session_id IS ?
                   AND thread_id IS ?
                 LIMIT 1`,
            )
            .get(scope, key, projectId, sessionId, threadId) as Record<string, unknown> | undefined;
        return row ? rowToMemoryEntry(row) : undefined;
    }
}
