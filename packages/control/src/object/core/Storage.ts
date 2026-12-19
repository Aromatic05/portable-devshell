import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DevObjectStatus, JsonValue } from "@portable-devshell/shared";

export interface StreamRetention {
    readonly maxAgeMs: number;
    readonly maxBytes: number;
    readonly maxEntries: number;
}
export interface StreamEvent {
    readonly at: string;
    readonly data: JsonValue;
    readonly level: string;
    readonly seq: number;
    readonly type: string;
}
export interface StreamReadResult {
    readonly events: readonly StreamEvent[];
    readonly gap: boolean;
    readonly headSeq: number;
    readonly oldestSeq: number;
    readonly uuid: string;
}
export interface StoredStateRecord {
    readonly path: string;
    readonly revision: number;
    readonly status: DevObjectStatus;
    readonly uuid: string;
    readonly value: JsonValue;
}

/**
 * Private SQLite storage backend owned exclusively by ObjectRegistry.
 * Never exported outside `packages/control/src/object/`.
 */
export class ObjectStorage {
    readonly #database: DatabaseSync;
    readonly #quotas = new Map<string, StreamRetention>();
    #cleaner?: NodeJS.Timeout;

    constructor(file: string) {
        if (file !== ":memory:") mkdirSync(dirname(file), { mode: 0o700, recursive: true });
        const db = new DatabaseSync(file, { timeout: 5000 });
        this.#database = db;
        try {
            if (file !== ":memory:") chmodSync(file, 0o600);
            const version = db.prepare("PRAGMA user_version").get()!.user_version;
            if (version !== 0 && version !== 1)
                throw new Error(`Unsupported control database version: ${version}`);
            db.exec(`
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS state_nodes (
                    uuid       TEXT PRIMARY KEY,
                    path       TEXT NOT NULL UNIQUE,
                    status     TEXT NOT NULL,
                    revision   INTEGER NOT NULL,
                    updated_at TEXT NOT NULL,
                    value_json TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS stream_events (
                    stream_uuid TEXT NOT NULL,
                    seq         INTEGER NOT NULL,
                    at          TEXT NOT NULL,
                    level       TEXT NOT NULL,
                    type        TEXT NOT NULL,
                    data_json   TEXT NOT NULL,
                    PRIMARY KEY (stream_uuid, seq)
                );
                CREATE INDEX IF NOT EXISTS idx_stream_events_level_at ON stream_events(level, at DESC);
                PRAGMA user_version=1;
            `);
        } catch (error) {
            db.close();
            throw error;
        }
    }

    transaction<T>(run: () => T): T {
        this.#database.exec("BEGIN IMMEDIATE");
        try {
            const result = run();
            this.#database.exec("COMMIT");
            return result;
        } catch (error) {
            this.#database.exec("ROLLBACK");
            throw error;
        }
    }

    close(): void {
        if (this.#cleaner !== undefined) {
            clearInterval(this.#cleaner);
            this.#cleaner = undefined;
        }
        if (this.#database.isOpen) this.#database.close();
    }

    get(path: string): StoredStateRecord | undefined {
        const row = this.#database
            .prepare(
                "SELECT uuid, path, revision, status, value_json FROM state_nodes WHERE path = ?",
            )
            .get(path);
        return row === undefined ? undefined : decodeStateRow(row);
    }

    listByPrefix(prefix: string): StoredStateRecord[] {
        const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`;
        const upper = `${normalized.slice(0, -1)}0`;
        return this.#database
            .prepare(
                "SELECT uuid, path, revision, status, value_json FROM state_nodes WHERE path >= ? AND path < ? AND value_json != 'null' ORDER BY path",
            )
            .all(normalized, upper)
            .map(decodeStateRow);
    }

    save(state: StoredStateRecord): void {
        const result = this.#database
            .prepare(
                `INSERT INTO state_nodes (uuid, path, status, revision, updated_at, value_json)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(uuid) DO UPDATE SET
                    path = excluded.path,
                    status = excluded.status,
                    revision = excluded.revision,
                    updated_at = excluded.updated_at,
                    value_json = excluded.value_json
                 WHERE state_nodes.revision = excluded.revision - 1`,
            )
            .run(
                state.uuid,
                state.path,
                state.status,
                state.revision,
                new Date().toISOString(),
                JSON.stringify(state.value),
            );
        if (!result.changes) throw new Error(`Stale revision for ${state.path}`);
    }

    remove(uuid: string): void {
        this.#quotas.delete(uuid);
        this.transaction(() => {
            this.#database.prepare("DELETE FROM stream_events WHERE stream_uuid = ?").run(uuid);
            this.#database.prepare("DELETE FROM state_nodes WHERE uuid = ?").run(uuid);
        });
    }

    registerStream(path: string, uuid: string, quota: StreamRetention): number {
        this.#cleaner ??= setInterval(() => {
            try {
                this.sweep();
            } catch (error) {
                console.warn("Object stream retention sweep failed:", error);
            }
        }, 60_000).unref();
        const head = this.transaction(() => {
            const current = this.#database
                .prepare("SELECT path, revision FROM state_nodes WHERE uuid = ?")
                .get(uuid);
            if (current?.path !== path) {
                // Another UUID may still need to reclaim its history after a rename/swap.
                this.#database
                    .prepare(
                        "UPDATE state_nodes SET path = '@retired/' || uuid WHERE path = ? AND value_json = 'null'",
                    )
                    .run(path);
                if (current !== undefined) {
                    this.#database
                        .prepare("UPDATE state_nodes SET path = ? WHERE uuid = ?")
                        .run(path, uuid);
                } else {
                    this.save({ path, revision: 0, status: "active", uuid, value: null });
                }
            }
            return Number(current?.revision ?? 0);
        });
        this.#quotas.set(uuid, quota);
        return head;
    }

    appendEvent(uuid: string, entry: StreamEvent): void {
        this.transaction(() => {
            const result = this.#database
                .prepare(
                    "UPDATE state_nodes SET revision = ?, updated_at = ? WHERE uuid = ? AND revision = ?",
                )
                .run(entry.seq, entry.at, uuid, entry.seq - 1);
            if (!result.changes) throw new Error("Stale stream cursor");
            this.#database
                .prepare(
                    "INSERT INTO stream_events (stream_uuid, seq, at, level, type, data_json) VALUES (?, ?, ?, ?, ?, ?)",
                )
                .run(
                    uuid,
                    entry.seq,
                    entry.at,
                    entry.level,
                    entry.type,
                    JSON.stringify(entry.data),
                );
        });
    }

    readEvents(
        uuid: string,
        cursor: number,
        limit: number,
        level?: string,
        type?: string,
        before = false,
    ): StreamEvent[] {
        const rows = this.#database
            .prepare(
                `SELECT seq, at, level, type, data_json
                 FROM stream_events
                 WHERE stream_uuid = ? AND seq ${before ? "<" : ">="} ?
                   AND (? IS NULL OR level = ?)
                   AND (? IS NULL OR type = ?)
                 ORDER BY seq ${before ? "DESC" : "ASC"} LIMIT ?`,
            )
            .all(uuid, cursor, level ?? null, level ?? null, type ?? null, type ?? null, limit)
            .map((row) => ({
                at: String(row.at),
                data: JSON.parse(String(row.data_json)) as JsonValue,
                level: String(row.level),
                seq: Number(row.seq),
                type: String(row.type),
            }));
        return before ? rows.reverse() : rows;
    }

    oldestEventSeq(uuid: string, head: number): number {
        const row = this.#database
            .prepare("SELECT MIN(seq) AS first FROM stream_events WHERE stream_uuid = ?")
            .get(uuid);
        return row?.first == null ? head + 1 : Number(row.first);
    }

    sweep(now = Date.now()): void {
        const prune = this.#database.prepare(
            `DELETE FROM stream_events
             WHERE stream_uuid = ? AND seq <= (
                 SELECT MAX(seq) FROM (
                     SELECT seq, at,
                         row_number() OVER w AS n,
                         sum(length(CAST(data_json AS BLOB)) + length(type) + length(level) + length(at)) OVER w AS bytes
                     FROM stream_events WHERE stream_uuid = ?
                     WINDOW w AS (ORDER BY seq DESC)
                 )
                 WHERE n > ? OR bytes > ? OR at < ?
             )`,
        );
        for (const [uuid, quota] of this.#quotas) {
            prune.run(
                uuid,
                uuid,
                quota.maxEntries,
                quota.maxBytes,
                new Date(now - quota.maxAgeMs).toISOString(),
            );
        }
        const retiredCutoff = new Date(now - 30 * 86_400_000).toISOString();
        this.#database
            .prepare(
                "DELETE FROM stream_events WHERE stream_uuid IN (SELECT uuid FROM state_nodes WHERE path LIKE '@retired/%' AND updated_at < ?)",
            )
            .run(retiredCutoff);
        this.#database
            .prepare("DELETE FROM state_nodes WHERE path LIKE '@retired/%' AND updated_at < ?")
            .run(retiredCutoff);
    }
}

export function isStreamPageSize(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 1000;
}

export class StreamNode {
    readonly #listeners = new Set<(event: StreamEvent) => void>();
    readonly #storage: ObjectStorage;
    readonly uuid: string;
    #closed = false;
    #head: number;

    constructor(storage: ObjectStorage, path: string, uuid: string, quota: StreamRetention) {
        this.#storage = storage;
        this.uuid = uuid;
        this.#head = storage.registerStream(path, uuid, quota);
    }

    get headSeq(): number {
        return this.#head;
    }

    close(): void {
        this.#closed = true;
        this.#listeners.clear();
    }

    append(type: string, level: string, data: JsonValue): number {
        if (this.#closed) throw new Error("Removed stream");
        const event: StreamEvent = {
            at: new Date().toISOString(),
            data: structuredClone(data),
            level,
            seq: this.#head + 1,
            type,
        };
        this.#storage.appendEvent(this.uuid, event);
        this.#head = event.seq;
        for (const listener of [...this.#listeners]) {
            try {
                listener(event);
            } catch {
                /* isolate listener failures */
            }
        }
        return event.seq;
    }

    read(
        options: {
            readonly beforeSeq?: number;
            readonly fromSeq?: number;
            readonly level?: string;
            readonly limit?: number;
            readonly type?: string;
        } = {},
    ): StreamReadResult {
        if (this.#closed) throw new Error("Removed stream");
        if (options.fromSeq !== undefined && options.beforeSeq !== undefined)
            throw new RangeError("Cannot combine fromSeq and beforeSeq");
        const limit = options.limit ?? 100;
        if (!isStreamPageSize(limit)) throw new RangeError("Invalid stream page size");
        const oldestSeq = this.#storage.oldestEventSeq(this.uuid, this.#head);
        const reverse = options.beforeSeq !== undefined || options.fromSeq === undefined;
        const cursor = reverse ? (options.beforeSeq ?? this.#head + 1) : options.fromSeq!;
        if (!Number.isSafeInteger(cursor) || cursor < 1)
            throw new RangeError("Invalid stream cursor");
        const gap = !reverse && (cursor < oldestSeq || cursor > this.#head + 1);
        const events = gap
            ? []
            : this.#storage.readEvents(
                  this.uuid,
                  cursor,
                  limit,
                  options.level,
                  options.type,
                  reverse,
              );
        return { events, gap, headSeq: this.#head, oldestSeq, uuid: this.uuid };
    }

    subscribe(listener: (event: StreamEvent) => void): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }
}

function decodeStateRow(row: Record<string, unknown>): StoredStateRecord {
    return {
        path: String(row.path),
        revision: Number(row.revision),
        status: row.status as DevObjectStatus,
        uuid: String(row.uuid),
        value: JSON.parse(String(row.value_json)) as JsonValue,
    };
}
