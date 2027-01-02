export const SCHEMA_VERSION = 3;

export const ITEMS_FTS_TRIGGERS_SQL = `
CREATE TRIGGER IF NOT EXISTS trg_items_ai AFTER INSERT ON items BEGIN
    INSERT INTO items_fts(rowid, text) VALUES (new.rowid, new.text);
    INSERT INTO items_fts_trigram(rowid, text) VALUES (new.rowid, new.text);
END;

CREATE TRIGGER IF NOT EXISTS trg_items_ad AFTER DELETE ON items BEGIN
    INSERT INTO items_fts(items_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    INSERT INTO items_fts_trigram(items_fts_trigram, rowid, text) VALUES ('delete', old.rowid, old.text);
END;

CREATE TRIGGER IF NOT EXISTS trg_items_au AFTER UPDATE OF text ON items BEGIN
    INSERT INTO items_fts(items_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    INSERT INTO items_fts(rowid, text) VALUES (new.rowid, new.text);
    INSERT INTO items_fts_trigram(items_fts_trigram, rowid, text) VALUES ('delete', old.rowid, old.text);
    INSERT INTO items_fts_trigram(rowid, text) VALUES (new.rowid, new.text);
END;
`;

export const V2_SCHEMA_SQL = `
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    instance TEXT NOT NULL,
    path TEXT NOT NULL,
    is_scratch INTEGER NOT NULL DEFAULT 0,
    instructions TEXT,
    defaults_json TEXT,
    worktree_policy_json TEXT,
    attached_environments_json TEXT,
    scripts_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    active_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
    title TEXT NOT NULL,
    title_locked INTEGER NOT NULL DEFAULT 0,
    lifecycle TEXT NOT NULL DEFAULT 'alive' CHECK (lifecycle IN ('alive', 'settled', 'archived')),
    pending_switch_json TEXT,
    forked_from_json TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_project_updated
    ON sessions (project_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    parent_thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
    segment TEXT NOT NULL,
    display_name TEXT,
    agent_type TEXT,
    spawned_by_json TEXT,
    role TEXT NOT NULL CHECK (role IN ('main', 'sidechat', 'subagent', 'automation')),
    status TEXT NOT NULL CHECK (status IN ('idle', 'running', 'waiting', 'frozen', 'failed', 'terminated')),
    backing_kind TEXT NOT NULL CHECK (backing_kind IN ('owned', 'projected')),
    backing_json TEXT NOT NULL,
    external_id TEXT,
    handoff_json TEXT,
    handoff_pending INTEGER NOT NULL DEFAULT 0,
    driver_instance_id TEXT NOT NULL,
    driver_kind TEXT NOT NULL CHECK (driver_kind IN ('agy', 'opencode', 'pi', 'codex', 'claude', 'native')),
    model TEXT,
    reasoning_effort TEXT,
    workspace_override_json TEXT,
    boundary_json TEXT,
    context_json TEXT,
    plan_steps_json TEXT,
    suggested_prompt TEXT,
    active_tool TEXT,
    usage_limit_auto_resume INTEGER NOT NULL DEFAULT 0,
    usage_limit_reset_at TEXT,
    restart_note TEXT,
    active_since TEXT,
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_unique_segment
    ON threads (session_id, COALESCE(parent_thread_id, ''), segment);

CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_projected_ext
    ON threads (session_id, driver_instance_id, external_id)
    WHERE backing_kind = 'projected' AND external_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_threads_session_created
    ON threads (session_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_threads_parent
    ON threads (parent_thread_id);

CREATE INDEX IF NOT EXISTS idx_threads_projected_status
    ON threads (backing_kind, status)
    WHERE backing_kind = 'projected';

CREATE TABLE IF NOT EXISTS turns (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'completed', 'failed', 'aborted')),
    prompt TEXT NOT NULL,
    attachments_json TEXT,
    checkpoint_ref TEXT,
    usage_json TEXT,
    timing_json TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_turns_thread_created
    ON turns (thread_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_turns_state
    ON turns (state);

CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (thread_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_items_turn_id
    ON items (turn_id);

CREATE INDEX IF NOT EXISTS idx_items_running_tool_call
    ON items (id)
    WHERE kind = 'tool_call' AND json_extract(payload_json, '$.status') = 'running';

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
    text,
    content='items',
    content_rowid='rowid',
    tokenize='unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts_trigram USING fts5(
    text,
    content='items',
    content_rowid='rowid',
    tokenize='trigram'
);

${ITEMS_FTS_TRIGGERS_SQL}

CREATE TABLE IF NOT EXISTS interactions (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN ('approval', 'question')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'resolved', 'cancelled')),
    tool_name TEXT,
    tool_input_json TEXT,
    title TEXT,
    description TEXT,
    questions_json TEXT,
    resolution_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_interactions_status
    ON interactions (status, thread_id);

CREATE INDEX IF NOT EXISTS idx_interactions_thread_status
    ON interactions (thread_id, status);

CREATE TABLE IF NOT EXISTS idempotency_keys (
    key TEXT PRIMARY KEY,
    method TEXT NOT NULL,
    result_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS drivers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('agy', 'opencode', 'pi', 'codex', 'claude', 'native')),
    enabled INTEGER NOT NULL DEFAULT 1,
    command TEXT,
    args_json TEXT,
    env_json TEXT,
    api_base_url TEXT,
    api_key TEXT,
    protocol TEXT,
    metadata_json TEXT,
    models_json TEXT NOT NULL DEFAULT '[]',
    models_updated_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS favorite_models (
    driver_instance_id TEXT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
    model_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (driver_instance_id, model_id)
);

CREATE TABLE IF NOT EXISTS worktrees (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
    path TEXT NOT NULL UNIQUE,
    branch TEXT NOT NULL,
    base_ref TEXT,
    owned_by_harness INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_worktrees_project
    ON worktrees (project_id);

CREATE INDEX IF NOT EXISTS idx_worktrees_session
    ON worktrees (session_id);

CREATE TABLE IF NOT EXISTS trusted_hooks (
    digest TEXT PRIMARY KEY,
    project_path TEXT NOT NULL,
    hook_name TEXT NOT NULL,
    command TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('global', 'project', 'session', 'thread')),
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags_json TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_project_scope
    ON memories (project_id, scope);

CREATE INDEX IF NOT EXISTS idx_memories_session_scope
    ON memories (session_id, scope);

CREATE INDEX IF NOT EXISTS idx_memories_scope
    ON memories (scope, project_id, session_id, thread_id);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    title,
    content,
    content='memories',
    content_rowid='rowid',
    tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
END;

CREATE TRIGGER IF NOT EXISTS trg_memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, title, content)
    VALUES ('delete', old.rowid, old.title, old.content);
END;

CREATE TRIGGER IF NOT EXISTS trg_memories_au AFTER UPDATE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, title, content)
    VALUES ('delete', old.rowid, old.title, old.content);
    INSERT INTO memories_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
END;

CREATE TABLE IF NOT EXISTS board_posts (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    author_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
    author_path TEXT,
    topic TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_board_posts_session_created
    ON board_posts (session_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_board_posts_session_topic
    ON board_posts (session_id, topic, created_at DESC);

CREATE TABLE IF NOT EXISTS diff_comments (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL,
    line_start INTEGER NOT NULL,
    line_end INTEGER,
    side TEXT,
    excerpt TEXT,
    body TEXT NOT NULL,
    resolved INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_diff_comments_session
    ON diff_comments (session_id, resolved, file_path, line_start);

CREATE TABLE IF NOT EXISTS linked_prs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    number INTEGER,
    title TEXT,
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'merged', 'closed')),
    head_branch TEXT,
    base_branch TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_linked_prs_session
    ON linked_prs (session_id, url);

CREATE TABLE IF NOT EXISTS session_inbox (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    pinned INTEGER NOT NULL DEFAULT 0,
    unread INTEGER NOT NULL DEFAULT 0,
    group_id TEXT,
    group_name TEXT,
    snoozed_until TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS global_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    settings_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS permission_rules (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('global', 'project', 'session', 'thread')),
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
    tool_pattern TEXT NOT NULL,
    command_pattern TEXT,
    decision TEXT NOT NULL CHECK (decision IN ('allow', 'deny', 'ask')),
    note TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_permission_rules_lookup
    ON permission_rules (scope, project_id, session_id, thread_id);

CREATE TABLE IF NOT EXISTS triggers (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('cron', 'interval', 'event', 'callback')),
    enabled INTEGER NOT NULL DEFAULT 1,
    cron_expression TEXT,
    interval_ms INTEGER,
    event_type TEXT,
    callback_token TEXT,
    callback_secret TEXT,
    task_id TEXT,
    prompt TEXT NOT NULL,
    isolated INTEGER NOT NULL DEFAULT 1,
    once INTEGER NOT NULL DEFAULT 0,
    delivery_mode TEXT NOT NULL DEFAULT 'followUp',
    last_fired_at TEXT,
    next_fire_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_triggers_session
    ON triggers (session_id);

CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('telegram', 'webhook')),
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_personas (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    system_prompt TEXT,
    avatar TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_bindings (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    external_chat_id TEXT NOT NULL,
    label TEXT,
    reply_mode TEXT NOT NULL DEFAULT 'fallback',
    inbound_enabled INTEGER NOT NULL DEFAULT 1,
    outbound_enabled INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    UNIQUE (bot_id, external_chat_id)
);

CREATE INDEX IF NOT EXISTS idx_channel_bindings_session
    ON channel_bindings (session_id);

CREATE TABLE IF NOT EXISTS pending_effects (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 5,
    next_run_at TEXT NOT NULL,
    last_error TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_effects_next_run
    ON pending_effects (next_run_at ASC);

CREATE INDEX IF NOT EXISTS idx_pending_effects_due
    ON pending_effects (next_run_at ASC, created_at ASC)
    WHERE attempts < max_attempts;
`;
