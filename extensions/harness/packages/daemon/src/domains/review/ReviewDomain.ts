import { randomUUID } from "node:crypto";

import type { DiffComment, LinkedPr } from "@portable-devshell/harness-contracts";

import {
    clampLimit,
    commitDomainTx,
    pickNullable,
    type ChangeBus,
    type Store,
} from "../../base/index.js";

export interface ReviewDomainOptions {
    readonly store: Store;
    readonly bus: ChangeBus;
    readonly onPrMerged?: (sessionId: string, pr: LinkedPr) => void | Promise<void>;
}

export interface ListDiffCommentsOptions {
    readonly unresolvedOnly?: boolean;
    readonly filePath?: string;
}

export interface AddDiffCommentInput {
    readonly id?: string;
    readonly sessionId: string;
    readonly filePath: string;
    readonly lineStart: number;
    readonly lineEnd?: number;
    readonly side?: "old" | "new";
    readonly excerpt?: string;
    readonly body: string;
}

export interface UpdateDiffCommentInput {
    readonly body?: string;
    readonly lineStart?: number;
    readonly lineEnd?: number | null;
    readonly side?: "old" | "new" | null;
    readonly resolved?: boolean;
}

export interface LinkPrInput {
    readonly id?: string;
    readonly sessionId: string;
    readonly url: string;
    readonly number?: number;
    readonly title?: string;
    readonly state?: LinkedPr["state"];
    readonly headBranch?: string;
    readonly baseBranch?: string;
}

export interface UpdatePrPatch {
    readonly number?: number | null;
    readonly title?: string | null;
    readonly headBranch?: string | null;
    readonly baseBranch?: string | null;
}

function rowToDiffComment(row: Record<string, unknown>): DiffComment {
    const excerpt =
        typeof row.excerpt === "string" && row.excerpt.length > 0 ? row.excerpt : undefined;
    return {
        id: String(row.id),
        sessionId: String(row.session_id),
        filePath: String(row.file_path),
        lineStart: Number(row.line_start),
        ...(row.line_end !== null && row.line_end !== undefined
            ? { lineEnd: Number(row.line_end) }
            : {}),
        ...(row.side === "old" || row.side === "new" ? { side: row.side } : {}),
        ...(excerpt ? { excerpt } : {}),
        body: String(row.body),
        resolved: Boolean(row.resolved),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
    };
}

function rowToLinkedPr(row: Record<string, unknown>): LinkedPr {
    return {
        id: String(row.id),
        sessionId: String(row.session_id),
        url: String(row.url),
        ...(row.number !== null && row.number !== undefined ? { number: Number(row.number) } : {}),
        ...(row.title ? { title: String(row.title) } : {}),
        state: row.state as LinkedPr["state"],
        ...(row.head_branch ? { headBranch: String(row.head_branch) } : {}),
        ...(row.base_branch ? { baseBranch: String(row.base_branch) } : {}),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
    };
}

export function getUnresolvedCommentsSummary(
    store: Store,
    sessionId: string,
    maxChars?: number,
): string {
    const rows = store
        .stmt(
            `SELECT * FROM diff_comments
             WHERE session_id = ? AND resolved = 0
             ORDER BY file_path ASC, line_start ASC, created_at ASC`,
        )
        .all(sessionId) as Record<string, unknown>[];
    if (rows.length === 0) return "";

    const limit = clampLimit(maxChars, 4000, 32000);
    const lines: string[] = [];
    let usedChars = 0;

    for (const comment of rows.map(rowToDiffComment)) {
        const lineRange =
            comment.lineEnd !== undefined && comment.lineEnd !== comment.lineStart
                ? `${comment.lineStart}-${comment.lineEnd}`
                : `${comment.lineStart}`;
        const sideTag = comment.side ? ` (${comment.side})` : "";
        const fence = comment.excerpt?.includes("```") ? "````" : "```";
        const excerptBlock = comment.excerpt
            ? `\n  ${fence}\n${comment.excerpt
                  .split(/\r?\n/u)
                  .map((l) => `  ${l}`)
                  .join("\n")}\n  ${fence}`
            : "";
        const line = `- ${comment.filePath}:${lineRange}${sideTag}: ${comment.body}${excerptBlock}`;
        if (usedChars + line.length + 1 > limit) {
            const remaining = limit - usedChars;
            if (remaining > 24) lines.push(`${line.slice(0, remaining - 1)}…`);
            break;
        }
        lines.push(line);
        usedChars += line.length + 1;
    }
    return lines.join("\n");
}

export class ReviewDomain {
    private readonly store: Store;
    private readonly bus: ChangeBus;
    private readonly onPrMerged?: (sessionId: string, pr: LinkedPr) => void | Promise<void>;

    constructor(options: ReviewDomainOptions) {
        this.store = options.store;
        this.bus = options.bus;
        this.onPrMerged = options.onPrMerged;
    }

    listComments(sessionId: string, opts: ListDiffCommentsOptions = {}): DiffComment[] {
        const clauses = ["session_id = ?"];
        const params: string[] = [sessionId];
        if (opts.unresolvedOnly) clauses.push("resolved = 0");
        if (opts.filePath) {
            clauses.push("file_path = ?");
            params.push(opts.filePath);
        }
        const rows = this.store
            .stmt(
                `SELECT * FROM diff_comments
                 WHERE ${clauses.join(" AND ")}
                 ORDER BY file_path ASC, line_start ASC, created_at ASC`,
            )
            .all(...params) as Record<string, unknown>[];
        return rows.map(rowToDiffComment);
    }

    getComment(id: string): DiffComment | undefined {
        const row = this.store.stmt("SELECT * FROM diff_comments WHERE id = ?").get(id) as
            Record<string, unknown> | undefined;
        return row ? rowToDiffComment(row) : undefined;
    }

    addComment(input: AddDiffCommentInput): DiffComment {
        const sessionId = input.sessionId.trim();
        const filePath = input.filePath.trim();
        const body = input.body.trim();
        if (!sessionId) throw new Error("Diff comment sessionId must not be empty");
        if (!filePath) throw new Error("Diff comment filePath must not be empty");
        if (!body) throw new Error("Diff comment body must not be empty");
        if (!Number.isInteger(input.lineStart) || input.lineStart < 1) {
            throw new Error("Diff comment lineStart must be a positive integer");
        }
        if (
            input.lineEnd !== undefined &&
            (!Number.isInteger(input.lineEnd) || input.lineEnd < input.lineStart)
        ) {
            throw new Error("Diff comment lineEnd must be >= lineStart");
        }

        const excerpt =
            typeof input.excerpt === "string" && input.excerpt.trim().length > 0
                ? input.excerpt.slice(0, 4000)
                : null;
        const id = input.id?.trim() || `cmt_${randomUUID().slice(0, 12)}`;
        return commitDomainTx(this.store, this.bus, "review", "diff_comment.created", () => {
            const now = new Date().toISOString();
            this.store
                .stmt(
                    `INSERT INTO diff_comments (
                        id, session_id, file_path, line_start, line_end, side,
                        excerpt, body, resolved, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
                )
                .run(
                    id,
                    sessionId,
                    filePath,
                    input.lineStart,
                    input.lineEnd ?? null,
                    input.side ?? null,
                    excerpt,
                    body,
                    now,
                    now,
                );
            const comment = this.getComment(id)!;
            return { result: comment, payload: { comment } };
        });
    }

    updateComment(id: string, patch: UpdateDiffCommentInput): DiffComment {
        return commitDomainTx(this.store, this.bus, "review", "diff_comment.updated", () => {
            const existing = this.getComment(id);
            if (!existing) throw new Error(`Diff comment "${id}" not found`);

            const body = patch.body !== undefined ? patch.body.trim() : existing.body;
            if (!body) throw new Error("Diff comment body must not be empty");
            const lineStart = patch.lineStart ?? existing.lineStart;
            const lineEnd = pickNullable(patch.lineEnd, existing.lineEnd);
            if (!Number.isInteger(lineStart) || lineStart < 1) {
                throw new Error("Diff comment lineStart must be a positive integer");
            }
            if (lineEnd !== null && (!Number.isInteger(lineEnd) || lineEnd < lineStart)) {
                throw new Error("Diff comment lineEnd must be >= lineStart");
            }
            const side = pickNullable(patch.side, existing.side);
            const resolved = patch.resolved ?? existing.resolved;
            const now = new Date().toISOString();

            this.store
                .stmt(
                    `UPDATE diff_comments
                     SET body = ?, line_start = ?, line_end = ?, side = ?,
                         resolved = ?, updated_at = ?
                     WHERE id = ?`,
                )
                .run(body, lineStart, lineEnd, side, resolved ? 1 : 0, now, id);
            const comment = this.getComment(id)!;
            return { result: comment, payload: { comment } };
        });
    }

    resolveComment(id: string, resolved = true): DiffComment {
        return this.updateComment(id, { resolved });
    }

    deleteComment(id: string): boolean {
        return commitDomainTx(this.store, this.bus, "review", "diff_comment.deleted", () => {
            const deleted = this.store
                .stmt("DELETE FROM diff_comments WHERE id = ? RETURNING session_id")
                .get(id) as { session_id: string } | undefined;
            if (!deleted) return { result: false, payload: null, skipPublish: true };
            return { result: true, payload: { id, sessionId: deleted.session_id } };
        });
    }

    listPrs(sessionId: string): LinkedPr[] {
        const rows = this.store
            .stmt(
                `SELECT * FROM linked_prs
                 WHERE session_id = ?
                 ORDER BY created_at ASC, id ASC`,
            )
            .all(sessionId) as Record<string, unknown>[];
        return rows.map(rowToLinkedPr);
    }

    getPr(id: string): LinkedPr | undefined {
        const row = this.store.stmt("SELECT * FROM linked_prs WHERE id = ?").get(id) as
            Record<string, unknown> | undefined;
        return row ? rowToLinkedPr(row) : undefined;
    }

    linkPr(input: LinkPrInput): LinkedPr {
        const sessionId = input.sessionId.trim();
        const url = input.url.trim();
        if (!sessionId) throw new Error("Linked PR sessionId must not be empty");
        if (!url) throw new Error("Linked PR url must not be empty");

        const existingRow = this.store
            .stmt("SELECT * FROM linked_prs WHERE session_id = ? AND url = ? LIMIT 1")
            .get(sessionId, url) as Record<string, unknown> | undefined;
        if (existingRow) {
            const existing = rowToLinkedPr(existingRow);
            return this.updatePrState(existing.id, input.state ?? existing.state, {
                ...(input.number !== undefined ? { number: input.number } : {}),
                ...(input.title !== undefined ? { title: input.title } : {}),
                ...(input.headBranch !== undefined ? { headBranch: input.headBranch } : {}),
                ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
            });
        }

        const id = input.id?.trim() || `pr_${randomUUID().slice(0, 12)}`;
        const state = input.state ?? "open";
        return commitDomainTx(this.store, this.bus, "review", "linked_pr.created", () => {
            const now = new Date().toISOString();
            const raced = this.store
                .stmt("SELECT * FROM linked_prs WHERE session_id = ? AND url = ? LIMIT 1")
                .get(sessionId, url) as Record<string, unknown> | undefined;
            if (raced) {
                return { result: rowToLinkedPr(raced), payload: null, skipPublish: true };
            }
            this.store
                .stmt(
                    `INSERT INTO linked_prs (
                        id, session_id, url, number, title, state,
                        head_branch, base_branch, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    id,
                    sessionId,
                    url,
                    input.number ?? null,
                    input.title ?? null,
                    state,
                    input.headBranch ?? null,
                    input.baseBranch ?? null,
                    now,
                    now,
                );
            const pr = this.getPr(id)!;
            return { result: pr, payload: { pr } };
        });
    }

    updatePrState(id: string, state: LinkedPr["state"], patch: UpdatePrPatch = {}): LinkedPr {
        let transitionedToMerged = false;
        const updated = commitDomainTx(this.store, this.bus, "review", "linked_pr.updated", () => {
            const existing = this.getPr(id);
            if (!existing) throw new Error(`Linked PR "${id}" not found`);

            transitionedToMerged = existing.state !== "merged" && state === "merged";
            const now = new Date().toISOString();
            this.store
                .stmt(
                    `UPDATE linked_prs
                     SET state = ?, number = ?, title = ?, head_branch = ?,
                         base_branch = ?, updated_at = ?
                     WHERE id = ?`,
                )
                .run(
                    state,
                    pickNullable(patch.number, existing.number),
                    pickNullable(patch.title, existing.title),
                    pickNullable(patch.headBranch, existing.headBranch),
                    pickNullable(patch.baseBranch, existing.baseBranch),
                    now,
                    id,
                );
            const pr = this.getPr(id)!;
            return { result: pr, payload: { pr } };
        });

        if (transitionedToMerged && this.onPrMerged) {
            void Promise.resolve(this.onPrMerged(updated.sessionId, updated)).catch(() => {});
        }
        return updated;
    }

    unlinkPr(id: string): boolean {
        return commitDomainTx(this.store, this.bus, "review", "linked_pr.deleted", () => {
            const deleted = this.store
                .stmt("DELETE FROM linked_prs WHERE id = ? RETURNING session_id")
                .get(id) as { session_id: string } | undefined;
            if (!deleted) return { result: false, payload: null, skipPublish: true };
            return { result: true, payload: { id, sessionId: deleted.session_id } };
        });
    }

    getUnresolvedCommentsSummary(sessionId: string, maxChars?: number): string {
        return getUnresolvedCommentsSummary(this.store, sessionId, maxChars);
    }
}
