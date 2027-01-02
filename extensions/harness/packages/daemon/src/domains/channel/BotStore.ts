import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import type { Store } from "../../base/index.js";

const BOT_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS bot_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    system_prompt TEXT,
    avatar TEXT,
    default_memory_scope_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('telegram', 'matrix', 'onebot', 'webhook')),
    profile_id TEXT REFERENCES bot_profiles(id) ON DELETE SET NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_personas (
    session_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    system_prompt TEXT,
    avatar TEXT,
    policy_json TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_bindings (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    chat_type TEXT NOT NULL DEFAULT 'unknown',
    external_chat_id TEXT NOT NULL,
    topic_id TEXT NOT NULL DEFAULT '',
    binding_version INTEGER NOT NULL DEFAULT 1,
    memory_scope_id TEXT,
    profile_id TEXT REFERENCES bot_profiles(id) ON DELETE SET NULL,
    label TEXT,
    reply_mode TEXT NOT NULL DEFAULT 'fallback',
    inbound_enabled INTEGER NOT NULL DEFAULT 1,
    outbound_enabled INTEGER NOT NULL DEFAULT 1,
    policy_json TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    UNIQUE (bot_id, chat_type, external_chat_id, topic_id)
);

CREATE INDEX IF NOT EXISTS idx_channel_bindings_session
    ON channel_bindings (session_id);

CREATE TABLE IF NOT EXISTS bot_principals (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    platform_user_id TEXT NOT NULL,
    display_name TEXT,
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'trusted', 'member')),
    capabilities_json TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (bot_id, platform_user_id)
);

CREATE TABLE IF NOT EXISTS bot_inbox (
    id TEXT PRIMARY KEY,
    platform TEXT NOT NULL CHECK (platform IN ('telegram', 'matrix', 'onebot', 'webhook')),
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    platform_event_id TEXT NOT NULL,
    chat_type TEXT NOT NULL DEFAULT 'unknown',
    external_chat_id TEXT NOT NULL,
    topic_id TEXT NOT NULL DEFAULT '',
    sender_id TEXT,
    message_id TEXT,
    media_group_id TEXT,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    turn_id TEXT,
    reject_reason TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (platform, bot_id, platform_event_id)
);

CREATE INDEX IF NOT EXISTS idx_bot_inbox_status_created
    ON bot_inbox (bot_id, status, created_at ASC);

CREATE TABLE IF NOT EXISTS bot_sync_cursors (
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    cursor_key TEXT NOT NULL,
    cursor_value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (bot_id, cursor_key)
);

CREATE TABLE IF NOT EXISTS bot_outbox (
    id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    binding_id TEXT NOT NULL REFERENCES channel_bindings(id) ON DELETE CASCADE,
    binding_version INTEGER NOT NULL DEFAULT 1,
    topic_id TEXT NOT NULL DEFAULT '',
    chunk_index INTEGER NOT NULL DEFAULT 0,
    turn_id TEXT,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'delivered', 'retryable', 'uncertain', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    platform_message_id TEXT,
    error_code TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (operation_id, binding_id, topic_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_bot_outbox_due
    ON bot_outbox (status, next_attempt_at ASC, created_at ASC);
`;

export interface BotStoreOptions {
    readonly dbPath: string;
    /** Optional legacy harness.db handle used once to import pre-split bot rows into bot.db. */
    readonly legacyCoreStore?: Store;
}

const optStrVal = (v: unknown): string | null => (v != null ? String(v) : null);

export class BotStore {
    readonly dbPath: string;
    readonly db: DatabaseSync;
    private readonly statements = new Map<string, StatementSync>();
    private txDepth = 0;
    private writeCount = 0;

    constructor(options: BotStoreOptions) {
        this.dbPath = options.dbPath;
        if (options.dbPath !== ":memory:") {
            mkdirSync(dirname(options.dbPath), { recursive: true });
        }
        this.db = new DatabaseSync(options.dbPath);
        try {
            this.db.exec(BOT_SCHEMA_SQL);
            this.ensureSchemaMigrations();
            if (options.legacyCoreStore) {
                this.importLegacyDataOnce(options.legacyCoreStore);
            }
        } catch (err) {
            this.db.close();
            throw err;
        }
    }

    stmt(sql: string): StatementSync {
        let s = this.statements.get(sql);
        if (!s) {
            s = this.db.prepare(sql);
            this.statements.set(sql, s);
        }
        return s;
    }

    noteWrite(): void {
        this.writeCount += 1;
    }

    getWriteCount(): number {
        return this.writeCount;
    }

    transaction<T>(fn: () => T): T {
        const depth = this.txDepth;
        this.txDepth += 1;
        if (depth === 0) {
            this.db.exec("BEGIN IMMEDIATE");
        } else {
            this.db.exec(`SAVEPOINT bot_sp_${depth}`);
        }
        try {
            const result = fn();
            if (depth === 0) {
                this.db.exec("COMMIT");
            } else {
                this.db.exec(`RELEASE SAVEPOINT bot_sp_${depth}`);
            }
            return result;
        } catch (error) {
            try {
                if (depth === 0) {
                    this.db.exec("ROLLBACK");
                } else {
                    this.db.exec(`ROLLBACK TO SAVEPOINT bot_sp_${depth}`);
                    this.db.exec(`RELEASE SAVEPOINT bot_sp_${depth}`);
                }
            } catch {
                // ignore rollback failure
            }
            throw error;
        } finally {
            this.txDepth -= 1;
        }
    }

    deleteSessionData(sessionId: string): { deletedBindings: number; deletedPersona: boolean } {
        return this.transaction(() => {
            const deletedBindings = Number(
                this.stmt("DELETE FROM channel_bindings WHERE session_id = ?").run(sessionId)
                    .changes,
            );
            const deletedPersona =
                Number(
                    this.stmt("DELETE FROM session_personas WHERE session_id = ?").run(sessionId)
                        .changes,
                ) > 0;
            if (deletedBindings > 0 || deletedPersona) {
                this.noteWrite();
            }
            return { deletedBindings, deletedPersona };
        });
    }

    close(): void {
        this.statements.clear();
        this.db.close();
    }

    private ensureSchemaMigrations(): void {
        const bindingCols = this.db.prepare("PRAGMA table_info(channel_bindings)").all() as {
            readonly name?: string;
        }[];
        if (!bindingCols.some((c) => c.name === "policy_json")) {
            this.db.exec(
                "ALTER TABLE channel_bindings ADD COLUMN policy_json TEXT NOT NULL DEFAULT '{}'",
            );
        }
        const personaCols = this.db.prepare("PRAGMA table_info(session_personas)").all() as {
            readonly name?: string;
        }[];
        if (!personaCols.some((c) => c.name === "policy_json")) {
            this.db.exec(
                "ALTER TABLE session_personas ADD COLUMN policy_json TEXT NOT NULL DEFAULT '{}'",
            );
        }
    }

    /**
     * One-time non-destructive migration of pre-split bot rows from harness.db into bot.db.
     * Guarded by `bot_meta.legacy_imported` so deleting bots later never re-imports stale rows.
     */
    private importLegacyDataOnce(legacyCoreStore: Store): void {
        const done = this.stmt("SELECT value FROM bot_meta WHERE key = 'legacy_imported'").get() as
            { value?: string } | undefined;
        if (done?.value === "1") return;

        const hasTable = (name: string): boolean => {
            const row = legacyCoreStore.db
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
                .get(name) as { name?: string } | undefined;
            return Boolean(row?.name);
        };
        const readAll = (table: string): Record<string, unknown>[] =>
            hasTable(table)
                ? (legacyCoreStore.db.prepare(`SELECT * FROM ${table}`).all() as Record<
                      string,
                      unknown
                  >[])
                : [];

        const profiles = readAll("bot_profiles");
        const bots = readAll("bots");
        const personas = readAll("session_personas");
        const bindings = readAll("channel_bindings");
        const principals = readAll("bot_principals");
        const inbox = readAll("bot_inbox");
        const cursors = readAll("bot_sync_cursors");
        const outbox = readAll("bot_outbox");

        this.transaction(() => {
            const validProfileIds = new Set<string>();
            const insProfile = this.stmt(
                `INSERT OR IGNORE INTO bot_profiles (
                    id, name, description, system_prompt, avatar, default_memory_scope_id,
                    enabled, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const r of profiles) {
                const id = String(r.id);
                const info = insProfile.run(
                    id,
                    String(r.name),
                    optStrVal(r.description),
                    optStrVal(r.system_prompt),
                    optStrVal(r.avatar),
                    optStrVal(r.default_memory_scope_id),
                    Number(r.enabled ?? 1),
                    String(r.created_at),
                    String(r.updated_at),
                );
                if (Number(info.changes) > 0) validProfileIds.add(id);
            }

            const validBotIds = new Set<string>();
            const insBot = this.stmt(
                `INSERT OR IGNORE INTO bots (
                    id, name, platform, profile_id, enabled, config_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const r of bots) {
                const id = String(r.id);
                const rawProfileId = optStrVal(r.profile_id);
                const profileId =
                    rawProfileId && validProfileIds.has(rawProfileId) ? rawProfileId : null;
                const info = insBot.run(
                    id,
                    String(r.name),
                    String(r.platform),
                    profileId,
                    Number(r.enabled ?? 1),
                    String(r.config_json ?? "{}"),
                    String(r.created_at),
                    String(r.updated_at),
                );
                if (Number(info.changes) > 0) validBotIds.add(id);
            }

            const insPersona = this.stmt(
                `INSERT OR IGNORE INTO session_personas (
                    session_id, name, description, system_prompt, avatar, enabled, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const r of personas) {
                insPersona.run(
                    String(r.session_id),
                    String(r.name),
                    optStrVal(r.description),
                    optStrVal(r.system_prompt),
                    optStrVal(r.avatar),
                    Number(r.enabled ?? 1),
                    String(r.updated_at),
                );
            }

            const validBindingIds = new Set<string>();
            const insBinding = this.stmt(
                `INSERT OR IGNORE INTO channel_bindings (
                    id, bot_id, session_id, chat_type, external_chat_id, topic_id,
                    binding_version, memory_scope_id, profile_id, label, reply_mode,
                    inbound_enabled, outbound_enabled, enabled, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const r of bindings) {
                const botId = String(r.bot_id);
                if (!validBotIds.has(botId)) continue;
                const id = String(r.id);
                const rawProfileId = optStrVal(r.profile_id);
                const profileId =
                    rawProfileId && validProfileIds.has(rawProfileId) ? rawProfileId : null;
                const info = insBinding.run(
                    id,
                    botId,
                    String(r.session_id),
                    String(r.chat_type ?? "unknown"),
                    String(r.external_chat_id),
                    String(r.topic_id ?? ""),
                    Number(r.binding_version ?? 1),
                    optStrVal(r.memory_scope_id),
                    profileId,
                    optStrVal(r.label),
                    String(r.reply_mode ?? "fallback"),
                    Number(r.inbound_enabled ?? 1),
                    Number(r.outbound_enabled ?? 1),
                    Number(r.enabled ?? 1),
                    String(r.created_at),
                );
                if (Number(info.changes) > 0) validBindingIds.add(id);
            }

            const insPrincipal = this.stmt(
                `INSERT OR IGNORE INTO bot_principals (
                    id, bot_id, platform_user_id, display_name, role, capabilities_json,
                    enabled, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const r of principals) {
                const botId = String(r.bot_id);
                if (!validBotIds.has(botId)) continue;
                insPrincipal.run(
                    String(r.id),
                    botId,
                    String(r.platform_user_id),
                    optStrVal(r.display_name),
                    String(r.role ?? "member"),
                    String(r.capabilities_json ?? "{}"),
                    Number(r.enabled ?? 1),
                    String(r.created_at),
                    String(r.updated_at),
                );
            }

            const insInbox = this.stmt(
                `INSERT OR IGNORE INTO bot_inbox (
                    id, platform, bot_id, platform_event_id, chat_type, external_chat_id,
                    topic_id, sender_id, message_id, media_group_id, payload_json,
                    status, attempts, turn_id, reject_reason, last_error, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const r of inbox) {
                const botId = String(r.bot_id);
                if (!validBotIds.has(botId)) continue;
                insInbox.run(
                    String(r.id),
                    String(r.platform),
                    botId,
                    String(r.platform_event_id),
                    String(r.chat_type ?? "unknown"),
                    String(r.external_chat_id),
                    String(r.topic_id ?? ""),
                    optStrVal(r.sender_id),
                    optStrVal(r.message_id),
                    optStrVal(r.media_group_id),
                    String(r.payload_json),
                    String(r.status ?? "pending"),
                    Number(r.attempts ?? 0),
                    optStrVal(r.turn_id),
                    optStrVal(r.reject_reason),
                    optStrVal(r.last_error),
                    String(r.created_at),
                    String(r.updated_at),
                );
            }

            const insCursor = this.stmt(
                `INSERT OR IGNORE INTO bot_sync_cursors (
                    bot_id, cursor_key, cursor_value, updated_at
                ) VALUES (?, ?, ?, ?)`,
            );
            for (const r of cursors) {
                const botId = String(r.bot_id);
                if (!validBotIds.has(botId)) continue;
                insCursor.run(
                    botId,
                    String(r.cursor_key),
                    String(r.cursor_value),
                    String(r.updated_at),
                );
            }

            const insOutbox = this.stmt(
                `INSERT OR IGNORE INTO bot_outbox (
                    id, operation_id, bot_id, binding_id, binding_version, topic_id,
                    chunk_index, turn_id, payload_json, status, attempts, next_attempt_at,
                    platform_message_id, error_code, error_message, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const r of outbox) {
                const botId = String(r.bot_id);
                const bindingId = String(r.binding_id);
                if (!validBotIds.has(botId) || !validBindingIds.has(bindingId)) continue;
                insOutbox.run(
                    String(r.id),
                    String(r.operation_id),
                    botId,
                    bindingId,
                    Number(r.binding_version ?? 1),
                    String(r.topic_id ?? ""),
                    Number(r.chunk_index ?? 0),
                    optStrVal(r.turn_id),
                    String(r.payload_json),
                    String(r.status ?? "pending"),
                    Number(r.attempts ?? 0),
                    optStrVal(r.next_attempt_at),
                    optStrVal(r.platform_message_id),
                    optStrVal(r.error_code),
                    optStrVal(r.error_message),
                    String(r.created_at),
                    String(r.updated_at),
                );
            }

            this.stmt(
                "INSERT OR REPLACE INTO bot_meta (key, value) VALUES ('legacy_imported', '1')",
            ).run();
        });
    }
}
