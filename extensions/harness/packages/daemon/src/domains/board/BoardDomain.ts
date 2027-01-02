import { randomUUID } from "node:crypto";

import type { BoardPost, JsonValue } from "@portable-devshell/harness-contracts";

import {
    clampLimit,
    commitDomainTx,
    toolError,
    toolJson,
    type ChangeBus,
    type Store,
} from "../../base/index.js";
import type {
    ToolCallContext,
    ToolDomainRegistration,
    ToolExecutionResult,
} from "../../gateways/mcp/ToolRegistry.js";

export interface BoardDomainOptions {
    readonly store: Store;
    readonly bus: ChangeBus;
    readonly resolveAuthorPath?: (threadId: string) => string | undefined;
}

export interface ListBoardPostsOptions {
    readonly topic?: string;
    readonly limit?: number;
}

export interface CreateBoardPostInput {
    readonly id?: string;
    readonly sessionId: string;
    readonly authorThreadId?: string;
    readonly authorPath?: string;
    readonly topic: string;
    readonly body: string;
}

function rowToBoardPost(row: Record<string, unknown>): BoardPost {
    return {
        id: String(row.id),
        sessionId: String(row.session_id),
        ...(row.author_thread_id ? { authorThreadId: String(row.author_thread_id) } : {}),
        ...(row.author_path ? { authorPath: String(row.author_path) } : {}),
        topic: String(row.topic),
        body: String(row.body),
        createdAt: String(row.created_at),
    };
}

export class BoardDomain {
    private readonly store: Store;
    private readonly bus: ChangeBus;
    private readonly resolveAuthorPath?: (threadId: string) => string | undefined;

    constructor(options: BoardDomainOptions) {
        this.store = options.store;
        this.bus = options.bus;
        this.resolveAuthorPath = options.resolveAuthorPath;
    }

    list(sessionId: string, opts: ListBoardPostsOptions = {}): BoardPost[] {
        const limit = clampLimit(opts.limit, 100, 500);
        const rows = (
            opts.topic
                ? this.store
                      .stmt(
                          `SELECT * FROM board_posts
                           WHERE session_id = ? AND topic = ?
                           ORDER BY created_at DESC, rowid DESC
                           LIMIT ?`,
                      )
                      .all(sessionId, opts.topic, limit)
                : this.store
                      .stmt(
                          `SELECT * FROM board_posts
                           WHERE session_id = ?
                           ORDER BY created_at DESC, rowid DESC
                           LIMIT ?`,
                      )
                      .all(sessionId, limit)
        ) as Record<string, unknown>[];
        rows.reverse();
        return rows.map(rowToBoardPost);
    }

    get(id: string): BoardPost | undefined {
        const row = this.store.stmt("SELECT * FROM board_posts WHERE id = ?").get(id) as
            Record<string, unknown> | undefined;
        return row ? rowToBoardPost(row) : undefined;
    }

    post(input: CreateBoardPostInput): BoardPost {
        const sessionId = input.sessionId.trim();
        const topic = input.topic.trim();
        const body = input.body.trim();
        if (!sessionId) throw new Error("Board post sessionId must not be empty");
        if (!topic) throw new Error("Board post topic must not be empty");
        if (!body) throw new Error("Board post body must not be empty");

        const id = input.id?.trim() || `post_${randomUUID().slice(0, 12)}`;
        return commitDomainTx(this.store, this.bus, "board", "board.posted", () => {
            const now = new Date().toISOString();
            this.store
                .stmt(
                    `INSERT INTO board_posts (
                        id, session_id, author_thread_id, author_path, topic, body, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    id,
                    sessionId,
                    input.authorThreadId ?? null,
                    input.authorPath ?? null,
                    topic,
                    body,
                    now,
                );
            const post = this.get(id)!;
            return { result: post, payload: { post } };
        });
    }

    delete(id: string, expectedSessionId?: string): boolean {
        return commitDomainTx(this.store, this.bus, "board", "board.deleted", () => {
            const deleted = (
                expectedSessionId !== undefined
                    ? this.store
                          .stmt(
                              `DELETE FROM board_posts
                               WHERE id = ? AND session_id = ?
                               RETURNING session_id`,
                          )
                          .get(id, expectedSessionId)
                    : this.store
                          .stmt("DELETE FROM board_posts WHERE id = ? RETURNING session_id")
                          .get(id)
            ) as { session_id: string } | undefined;
            if (!deleted) return { result: false, payload: null, skipPublish: true };
            return { result: true, payload: { id, sessionId: deleted.session_id } };
        });
    }

    getToolRegistration(): ToolDomainRegistration {
        return {
            domain: "board",
            capabilityHint:
                "Use `board` to post or read shared session notes across sibling agents.",
            tools: [
                {
                    name: "board",
                    description:
                        "Shared session bulletin board for coordinating status updates, findings, and handoffs across threads.",
                    tier: "deferred",
                    inputSchema: {
                        type: "object",
                        additionalProperties: false,
                        required: ["action"],
                        properties: {
                            action: { type: "string", enum: ["list", "post", "delete"] },
                            topic: { type: "string" },
                            body: { type: "string" },
                            id: { type: "string" },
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
            return toolError("board input must be an object");
        }
        const scope = ctx?.scope;
        const args = input as Record<string, unknown>;
        const action = String(args.action ?? "");
        try {
            switch (action) {
                case "list": {
                    if (!scope?.sessionId) throw new Error("sessionId context is required");
                    const posts = this.list(scope.sessionId, {
                        ...(typeof args.topic === "string" && args.topic.trim()
                            ? { topic: args.topic.trim() }
                            : {}),
                        ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
                    });
                    return toolJson({ posts });
                }
                case "post": {
                    if (!scope?.sessionId) throw new Error("sessionId context is required");
                    const topic = typeof args.topic === "string" ? args.topic : "";
                    const body = typeof args.body === "string" ? args.body : "";
                    const authorPath = scope.threadId
                        ? this.resolveAuthorPath?.(scope.threadId)
                        : undefined;
                    const post = this.post({
                        sessionId: scope.sessionId,
                        ...(scope.threadId ? { authorThreadId: scope.threadId } : {}),
                        ...(authorPath ? { authorPath } : {}),
                        topic,
                        body,
                    });
                    return toolJson({ post });
                }
                case "delete": {
                    if (!scope?.sessionId) throw new Error("sessionId context is required");
                    const id = typeof args.id === "string" ? args.id : "";
                    if (!id) throw new Error("id is required for board delete");
                    const deleted = this.delete(id, scope.sessionId);
                    return toolJson({ deleted, id });
                }
                default:
                    return toolError(`Unsupported board action "${action}"`);
            }
        } catch (error) {
            return toolError(error);
        }
    }
}
