import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";

import type { AttachmentRef } from "@portable-devshell/harness-contracts";
import { Fs } from "@portable-devshell/shared";

import type { Store } from "../../base/Store.js";

/** Minimum grace period before an unreferenced draft attachment may be GC'd (24h). */
export const MIN_ATTACHMENT_GRACE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const TEMP_FILE_MAX_AGE_MS = 60 * 60 * 1000;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/u;

export interface AttachmentStoreOptions {
    readonly dir: string;
    readonly maxBytes?: number;
    readonly gracePeriodMs?: number;
    readonly now?: () => number;
}

export interface SaveAttachmentInput {
    readonly name: string;
    readonly mimeType?: string;
    readonly data: Uint8Array;
    readonly ownerSessionId?: string;
    readonly ownerMemoryScopeId?: string;
}

export interface StoredAttachment {
    readonly meta: AttachmentRef;
    readonly filePath: string;
    readonly ownerSessionId?: string;
    readonly ownerMemoryScopeId?: string;
}

export interface AttachmentGcResult {
    readonly removed: number;
    readonly kept: number;
}

/**
 * Atomic temp-file + `rename` attachment store (`POST /api/attachments` & `GET /api/attachments/:id`)
 * with >=24h orphan GC grace period so draft uploads are never prematurely deleted.
 */
export class AttachmentStore {
    readonly dir: string;
    readonly maxBytes: number;
    readonly gracePeriodMs: number;
    private readonly nowFn: () => number;

    constructor(options: AttachmentStoreOptions) {
        this.dir = options.dir;
        this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES);
        this.gracePeriodMs = Math.max(
            MIN_ATTACHMENT_GRACE_MS,
            options.gracePeriodMs ?? MIN_ATTACHMENT_GRACE_MS,
        );
        this.nowFn = options.now ?? (() => Date.now());
    }

    async save(input: SaveAttachmentInput): Promise<AttachmentRef> {
        if (input.data.byteLength > this.maxBytes) {
            throw new Error(
                `Attachment exceeds maximum size of ${this.maxBytes} bytes (${input.data.byteLength})`,
            );
        }
        await mkdir(this.dir, { recursive: true });
        const id = `att_${randomUUID().replace(/-/gu, "").slice(0, 16)}`;
        const name =
            basename(input.name.trim() || "attachment.bin")
                .replace(/[\r\n"\\]/gu, "_")
                .slice(0, 200) || "attachment.bin";
        const ref: AttachmentRef = {
            id,
            name,
            mimeType: input.mimeType?.trim() || "application/octet-stream",
            size: input.data.byteLength,
            url: `/api/attachments/${id}`,
        };

        const binPath = join(this.dir, `${id}.bin`);
        const metaPath = join(this.dir, `${id}.json`);
        await Fs.atomicWrite(binPath, input.data);
        try {
            await Fs.atomicWrite(
                metaPath,
                JSON.stringify({
                    ...ref,
                    ...(input.ownerSessionId ? { ownerSessionId: input.ownerSessionId } : {}),
                    ...(input.ownerMemoryScopeId
                        ? { ownerMemoryScopeId: input.ownerMemoryScopeId }
                        : {}),
                }),
            );
        } catch (error) {
            await rm(binPath, { force: true }).catch(() => undefined);
            throw error;
        }
        return ref;
    }

    resolveFilePath(
        id: string,
        scope?: { readonly sessionId?: string; readonly memoryScopeId?: string },
    ): string | undefined {
        if (!SAFE_ID_RE.test(id)) return undefined;
        const binPath = join(this.dir, `${id}.bin`);
        const metaPath = join(this.dir, `${id}.json`);
        try {
            if (!lstatSync(binPath).isFile()) return undefined;
            const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as {
                ownerSessionId?: string;
                ownerMemoryScopeId?: string;
            };
            if (parsed.ownerMemoryScopeId && scope?.memoryScopeId !== parsed.ownerMemoryScopeId) {
                return undefined;
            }
            if (parsed.ownerSessionId && scope?.sessionId !== parsed.ownerSessionId) {
                return undefined;
            }
            return binPath;
        } catch {
            return undefined;
        }
    }

    async get(id: string): Promise<StoredAttachment | undefined> {
        if (!SAFE_ID_RE.test(id)) return undefined;
        const binPath = join(this.dir, `${id}.bin`);
        const metaPath = join(this.dir, `${id}.json`);
        try {
            const [rawMeta, info] = await Promise.all([readFile(metaPath, "utf8"), stat(binPath)]);
            if (!info.isFile()) return undefined;
            const parsed = JSON.parse(rawMeta) as AttachmentRef & {
                ownerSessionId?: string;
                ownerMemoryScopeId?: string;
            };
            const { ownerSessionId, ownerMemoryScopeId, ...meta } = parsed;
            return {
                meta,
                filePath: binPath,
                ...(ownerSessionId ? { ownerSessionId } : {}),
                ...(ownerMemoryScopeId ? { ownerMemoryScopeId } : {}),
            };
        } catch {
            return undefined;
        }
    }

    async gcOrphans(referencedIds: ReadonlySet<string>): Promise<AttachmentGcResult> {
        let entries: string[];
        try {
            entries = await readdir(this.dir);
        } catch {
            return { removed: 0, kept: 0 };
        }
        const nowMs = this.nowFn();
        const ids = new Set<string>();
        for (const name of entries) {
            if (name.startsWith(".tmp-") || name.includes(".tmp-")) {
                const full = join(this.dir, name);
                const info = await stat(full).catch(() => undefined);
                if (info && nowMs - info.mtimeMs >= TEMP_FILE_MAX_AGE_MS) {
                    await rm(full, { force: true }).catch(() => undefined);
                }
                continue;
            }
            const m = /^([a-zA-Z0-9_-]{1,64})\.(?:bin|json)$/u.exec(name);
            if (m?.[1]) ids.add(m[1]);
        }

        let removed = 0;
        let kept = 0;
        for (const id of ids) {
            if (referencedIds.has(id)) {
                kept += 1;
                continue;
            }
            const binPath = join(this.dir, `${id}.bin`);
            const metaPath = join(this.dir, `${id}.json`);
            const [bs, ms] = await Promise.all([
                stat(binPath).catch(() => undefined),
                stat(metaPath).catch(() => undefined),
            ]);
            const mtime = Math.max(bs?.mtimeMs ?? 0, ms?.mtimeMs ?? 0);
            if (mtime > 0 && nowMs - mtime < this.gracePeriodMs) {
                kept += 1;
                continue;
            }
            await Promise.all([
                rm(binPath, { force: true }).catch(() => undefined),
                rm(metaPath, { force: true }).catch(() => undefined),
            ]);
            removed += 1;
        }
        return { removed, kept };
    }
}

function addIds(raw: unknown, out: Set<string>): void {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
        if (
            typeof item === "object" &&
            item !== null &&
            typeof (item as { id?: unknown }).id === "string"
        ) {
            const id = (item as { id: string }).id.trim();
            if (id) out.add(id);
        }
    }
}

export function collectReferencedAttachmentIds(store: Store): Set<string> {
    const ids = new Set<string>();
    const scan = (sql: string, field?: string) => {
        for (const row of store.stmt(sql).all() as Record<string, string>[]) {
            const raw = Object.values(row)[0];
            if (!raw) continue;
            try {
                const parsed = JSON.parse(raw) as unknown;
                addIds(field ? (parsed as Record<string, unknown>)[field] : parsed, ids);
            } catch {
                // ignore malformed JSON
            }
        }
    };
    scan("SELECT attachments_json FROM turns WHERE attachments_json IS NOT NULL");
    scan("SELECT payload_json FROM items WHERE kind = 'user_message'", "attachments");
    scan(
        "SELECT resolution_json FROM interactions WHERE resolution_json IS NOT NULL",
        "attachments",
    );
    return ids;
}

export function isAttachmentReferencedInSession(
    store: Store,
    sessionId: string,
    attachmentId: string,
): boolean {
    const ids = new Set<string>();
    const scan = (sql: string, field?: string) => {
        for (const row of store.stmt(sql).all(sessionId) as Record<string, string>[]) {
            const raw = Object.values(row)[0];
            if (!raw) continue;
            try {
                const parsed = JSON.parse(raw) as unknown;
                addIds(field ? (parsed as Record<string, unknown>)[field] : parsed, ids);
            } catch {
                // ignore malformed JSON
            }
        }
    };
    scan(
        "SELECT attachments_json FROM turns WHERE thread_id IN (SELECT id FROM threads WHERE session_id = ?) AND attachments_json IS NOT NULL",
    );
    if (ids.has(attachmentId)) return true;
    scan(
        "SELECT payload_json FROM items WHERE thread_id IN (SELECT id FROM threads WHERE session_id = ?) AND kind = 'user_message'",
        "attachments",
    );
    return ids.has(attachmentId);
}
