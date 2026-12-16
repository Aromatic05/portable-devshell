import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { ContextExternalBinding } from "@portable-devshell/shared";
import type { ContextStoredRecord } from "../Model.js";
import { contextEntryInstance, parseRecord } from "./Record.js";

const ARCHIVE_SCHEMA = [
    "PRAGMA cache_size = -512; PRAGMA foreign_keys = ON;",
    "CREATE TABLE IF NOT EXISTS context_identity (ctx_id TEXT PRIMARY KEY, principal TEXT NOT NULL, record TEXT NOT NULL);",
    "CREATE TABLE IF NOT EXISTS context_binding (ctx_id TEXT NOT NULL REFERENCES context_identity(ctx_id) ON DELETE CASCADE, principal TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (ctx_id, principal, kind, value));",
    "CREATE INDEX IF NOT EXISTS context_binding_lookup ON context_binding (principal, kind, value);",
    "CREATE TABLE IF NOT EXISTS context_instance (ctx_id TEXT NOT NULL REFERENCES context_identity(ctx_id) ON DELETE CASCADE, instance TEXT NOT NULL, PRIMARY KEY (ctx_id, instance));",
    "CREATE INDEX IF NOT EXISTS context_instance_lookup ON context_instance (instance);",
].join("\n");

/** Durable Context authority after GC of the live record (never retains cleanup or temporary directories). */
export class ContextIdentityArchive {
    readonly #database: DatabaseSync;

    constructor(path: string) {
        this.#database = new DatabaseSync(path);
        chmodSync(path, 0o600);
        this.#database.exec(ARCHIVE_SCHEMA);
    }

    has(ctxId: string): boolean {
        return this.#database.prepare("SELECT 1 FROM context_identity WHERE ctx_id = ?").get(ctxId) !== undefined;
    }

    get(ctxId: string): ContextStoredRecord | undefined {
        const row = this.#database.prepare("SELECT record FROM context_identity WHERE ctx_id = ?").get(ctxId) as
            | { record?: unknown } | undefined;
        return typeof row?.record === "string" ? this.#parseIdentityRecord(ctxId, row.record) : undefined;
    }

    list(): ContextStoredRecord[] {
        return this.#query("SELECT ctx_id, record FROM context_identity");
    }

    byExternal(external: ContextExternalBinding, principal: string): ContextStoredRecord[] {
        return this.#query(
            "SELECT ci.ctx_id, ci.record FROM context_binding cb JOIN context_identity ci ON ci.ctx_id = cb.ctx_id WHERE cb.principal = ? AND cb.kind = ? AND cb.value = ?",
            principal, external.kind, external.value,
        );
    }

    byInstance(instance: string): ContextStoredRecord[] {
        return this.#query(
            "SELECT ci.ctx_id, ci.record FROM context_instance ci_inst JOIN context_identity ci ON ci.ctx_id = ci_inst.ctx_id WHERE ci_inst.instance = ?",
            instance,
        );
    }

    collect(record: ContextStoredRecord): void {
        if (record.status !== "expired" || record.cleanupPending !== false || (record.pendingEnvironmentCleanup?.length ?? 0) !== 0)
            throw new Error("Cannot collect a Context with unfinished cleanup.");
        const entryInstance = contextEntryInstance(record);
        const identity: ContextStoredRecord = {
            ...(record.autoRemote === undefined ? {} : { autoRemote: record.autoRemote }),
            createdAt: record.createdAt,
            ctxId: record.ctxId,
            ...(entryInstance === undefined ? {} : { entryInstance }),
            environments: record.environments.map(({ instance, workspace, workspaceEnvEntry }) => ({
                instance,
                ...(workspace === undefined ? {} : { workspace }),
                ...(workspaceEnvEntry === undefined ? {} : { workspaceEnvEntry }),
            })),
            expiresAt: record.expiresAt,
            lastAccessedAt: record.lastAccessedAt,
            principal: record.principal,
            status: "expired",
            cleanupPending: false,
            ...(record.externalBindings === undefined ? {} : { externalBindings: record.externalBindings }),
            ...(record.remoteInstanceHandles === undefined ? {} : { remoteInstanceHandles: record.remoteInstanceHandles }),
            ...(record.maskedInstances === undefined ? {} : { maskedInstances: record.maskedInstances }),
        };

        this.#database.exec("BEGIN IMMEDIATE");
        try {
            this.#database.prepare("INSERT OR REPLACE INTO context_identity(ctx_id, principal, record) VALUES (?, ?, ?)")
                .run(identity.ctxId, identity.principal, JSON.stringify(identity));
            this.#database.prepare("DELETE FROM context_binding WHERE ctx_id = ?").run(identity.ctxId);
            this.#database.prepare("DELETE FROM context_instance WHERE ctx_id = ?").run(identity.ctxId);
            const bindingStmt = this.#database.prepare(
                "INSERT INTO context_binding(ctx_id, principal, kind, value) VALUES (?, ?, ?, ?)",
            );
            for (const ext of identity.externalBindings ?? [])
                bindingStmt.run(identity.ctxId, identity.principal, ext.kind, ext.value);
            const instanceStmt = this.#database.prepare("INSERT INTO context_instance(ctx_id, instance) VALUES (?, ?)");
            for (const name of new Set([
                ...identity.environments.map((e) => e.instance),
                ...(identity.remoteInstanceHandles ?? []).map((h) => h.instance),
            ])) {
                instanceStmt.run(identity.ctxId, name);
            }
            this.#database.exec("COMMIT");
        } catch (error) {
            this.#database.exec("ROLLBACK");
            throw error;
        }
    }

    forget(ctxId: string): void { this.#database.prepare("DELETE FROM context_identity WHERE ctx_id = ?").run(ctxId); }
    close(): void { this.#database.close(); }

    #query(sql: string, ...params: string[]): ContextStoredRecord[] {
        return (this.#database.prepare(sql).all(...params) as Array<{ ctx_id: string; record: unknown }>)
            .map((row) => this.#parseIdentityRecord(row.ctx_id, row.record));
    }

    #parseIdentityRecord(ctxId: string, raw: unknown): ContextStoredRecord {
        if (typeof raw !== "string") throw new Error("Invalid collected Context authority record.");
        const record = parseRecord(JSON.parse(raw) as unknown);
        if (record === undefined || record.ctxId !== ctxId || record.status !== "expired")
            throw new Error("Invalid collected Context authority record.");
        return record;
    }
}
