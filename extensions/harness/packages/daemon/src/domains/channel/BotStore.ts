import { SqliteBaseStore, type Store } from "../../base/index.js";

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

export class BotStore extends SqliteBaseStore {
    private writeCount = 0;

    constructor(options: BotStoreOptions) {
        super(options.dbPath, "bot_sp");
        try {
            this.db.exec(BOT_SCHEMA_SQL);
            this.ensureSchemaMigrations();
            if (options.legacyCoreStore) {
                this.importLegacyDataOnce(options.legacyCoreStore);
            }
        } catch (err) {
            this.close();
            throw err;
        }
    }

    noteWrite(): void {
        this.writeCount += 1;
    }

    getWriteCount(): number {
        return this.writeCount;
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

    private ensureSchemaMigrations(): void {
        for (const table of ["channel_bindings", "session_personas"] as const) {
            const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as {
                readonly name?: string;
            }[];
            if (!cols.some((c) => c.name === "policy_json")) {
                this.db.exec(
                    `ALTER TABLE ${table} ADD COLUMN policy_json TEXT NOT NULL DEFAULT '{}'`,
                );
            }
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

        type SqlVal = string | number | null;
        type Row = Record<string, unknown>;
        const readAll = (table: string): Row[] => {
            const exists = legacyCoreStore.db
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
                .get(table) as { name?: string } | undefined;
            return exists?.name
                ? (legacyCoreStore.db.prepare(`SELECT * FROM ${table}`).all() as Row[])
                : [];
        };

        const copyTable = (
            table: string,
            colsSpec: string,
            mapRow: (r: Row) => SqlVal[] | null,
            trackIds?: Set<string>,
        ): void => {
            const rows = readAll(table);
            if (!rows.length) return;
            const cols = colsSpec.split(",");
            const ins = this.stmt(
                `INSERT OR IGNORE INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
            );
            for (const r of rows) {
                const vals = mapRow(r);
                if (!vals) continue;
                if (Number(ins.run(...vals).changes) > 0 && trackIds) trackIds.add(String(r.id));
            }
        };

        this.transaction(() => {
            const validProfileIds = new Set<string>();
            const validBotIds = new Set<string>();
            const validBindingIds = new Set<string>();
            const refProfile = (v: unknown): string | null => {
                const s = optStrVal(v);
                return s && validProfileIds.has(s) ? s : null;
            };
            const S = (v: unknown, d = "") => String(v ?? d);
            const N = (v: unknown, d = 0) => Number(v ?? d);

            copyTable(
                "bot_profiles",
                "id,name,description,system_prompt,avatar,default_memory_scope_id,enabled,created_at,updated_at",
                (r) => [
                    S(r.id),
                    S(r.name),
                    optStrVal(r.description),
                    optStrVal(r.system_prompt),
                    optStrVal(r.avatar),
                    optStrVal(r.default_memory_scope_id),
                    N(r.enabled, 1),
                    S(r.created_at),
                    S(r.updated_at),
                ],
                validProfileIds,
            );
            copyTable(
                "bots",
                "id,name,platform,profile_id,enabled,config_json,created_at,updated_at",
                (r) => [
                    S(r.id),
                    S(r.name),
                    S(r.platform),
                    refProfile(r.profile_id),
                    N(r.enabled, 1),
                    S(r.config_json, "{}"),
                    S(r.created_at),
                    S(r.updated_at),
                ],
                validBotIds,
            );
            copyTable(
                "session_personas",
                "session_id,name,description,system_prompt,avatar,enabled,updated_at",
                (r) => [
                    S(r.session_id),
                    S(r.name),
                    optStrVal(r.description),
                    optStrVal(r.system_prompt),
                    optStrVal(r.avatar),
                    N(r.enabled, 1),
                    S(r.updated_at),
                ],
            );
            copyTable(
                "channel_bindings",
                "id,bot_id,session_id,chat_type,external_chat_id,topic_id,binding_version,memory_scope_id,profile_id,label,reply_mode,inbound_enabled,outbound_enabled,enabled,created_at",
                (r) =>
                    validBotIds.has(S(r.bot_id))
                        ? [
                              S(r.id),
                              S(r.bot_id),
                              S(r.session_id),
                              S(r.chat_type, "unknown"),
                              S(r.external_chat_id),
                              S(r.topic_id),
                              N(r.binding_version, 1),
                              optStrVal(r.memory_scope_id),
                              refProfile(r.profile_id),
                              optStrVal(r.label),
                              S(r.reply_mode, "fallback"),
                              N(r.inbound_enabled, 1),
                              N(r.outbound_enabled, 1),
                              N(r.enabled, 1),
                              S(r.created_at),
                          ]
                        : null,
                validBindingIds,
            );
            copyTable(
                "bot_principals",
                "id,bot_id,platform_user_id,display_name,role,capabilities_json,enabled,created_at,updated_at",
                (r) =>
                    validBotIds.has(S(r.bot_id))
                        ? [
                              S(r.id),
                              S(r.bot_id),
                              S(r.platform_user_id),
                              optStrVal(r.display_name),
                              S(r.role, "member"),
                              S(r.capabilities_json, "{}"),
                              N(r.enabled, 1),
                              S(r.created_at),
                              S(r.updated_at),
                          ]
                        : null,
            );
            copyTable(
                "bot_inbox",
                "id,platform,bot_id,platform_event_id,chat_type,external_chat_id,topic_id,sender_id,message_id,media_group_id,payload_json,status,attempts,turn_id,reject_reason,last_error,created_at,updated_at",
                (r) =>
                    validBotIds.has(S(r.bot_id))
                        ? [
                              S(r.id),
                              S(r.platform),
                              S(r.bot_id),
                              S(r.platform_event_id),
                              S(r.chat_type, "unknown"),
                              S(r.external_chat_id),
                              S(r.topic_id),
                              optStrVal(r.sender_id),
                              optStrVal(r.message_id),
                              optStrVal(r.media_group_id),
                              S(r.payload_json),
                              S(r.status, "pending"),
                              N(r.attempts),
                              optStrVal(r.turn_id),
                              optStrVal(r.reject_reason),
                              optStrVal(r.last_error),
                              S(r.created_at),
                              S(r.updated_at),
                          ]
                        : null,
            );
            copyTable("bot_sync_cursors", "bot_id,cursor_key,cursor_value,updated_at", (r) =>
                validBotIds.has(S(r.bot_id))
                    ? [S(r.bot_id), S(r.cursor_key), S(r.cursor_value), S(r.updated_at)]
                    : null,
            );
            copyTable(
                "bot_outbox",
                "id,operation_id,bot_id,binding_id,binding_version,topic_id,chunk_index,turn_id,payload_json,status,attempts,next_attempt_at,platform_message_id,error_code,error_message,created_at,updated_at",
                (r) =>
                    validBotIds.has(S(r.bot_id)) && validBindingIds.has(S(r.binding_id))
                        ? [
                              S(r.id),
                              S(r.operation_id),
                              S(r.bot_id),
                              S(r.binding_id),
                              N(r.binding_version, 1),
                              S(r.topic_id),
                              N(r.chunk_index),
                              optStrVal(r.turn_id),
                              S(r.payload_json),
                              S(r.status, "pending"),
                              N(r.attempts),
                              optStrVal(r.next_attempt_at),
                              optStrVal(r.platform_message_id),
                              optStrVal(r.error_code),
                              optStrVal(r.error_message),
                              S(r.created_at),
                              S(r.updated_at),
                          ]
                        : null,
            );

            this.stmt(
                "INSERT OR REPLACE INTO bot_meta (key, value) VALUES ('legacy_imported', '1')",
            ).run();
        });
    }
}
