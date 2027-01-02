export const SCHEMA_VERSION = 5;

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

export const DRIVERS_COLUMNS =
    "id, name, kind, enabled, command, args_json, env_json, api_base_url, api_key, protocol, metadata_json, models_json, models_updated_at, created_at, updated_at";

export const THREADS_COLUMNS =
    "id, session_id, parent_thread_id, segment, display_name, agent_type, spawned_by_json, role, status, backing_kind, backing_json, external_id, handoff_json, handoff_pending, driver_instance_id, driver_kind, model, reasoning_effort, workspace_override_json, boundary_json, context_json, plan_steps_json, suggested_prompt, active_tool, usage_limit_auto_resume, usage_limit_reset_at, restart_note, active_since, elapsed_ms, revision, history_version, created_at, updated_at";

export const TRIGGERS_COLUMNS =
    "id, session_id, thread_id, name, kind, enabled, cron_expression, interval_ms, event_type, callback_token, callback_secret, task_id, prompt, isolated, once, delivery_mode, at_iso, timezone, active_hours_json, idle_only, silent_when_ok, binding_id, static_text, last_fired_at, next_fire_at, created_at, updated_at";

export const driversTableSql = (name = "drivers", ifNotExists = false): string => `
CREATE TABLE ${ifNotExists ? "IF NOT EXISTS " : ""}${name} (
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
);`;

export const threadsTableSql = (name = "threads", ifNotExists = false): string => `
CREATE TABLE ${ifNotExists ? "IF NOT EXISTS " : ""}${name} (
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
    history_version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);`;

export const THREADS_INDEXES_SQL = `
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
    WHERE backing_kind = 'projected';`;

export const triggersTableSql = (name = "triggers", ifNotExists = false): string => `
CREATE TABLE ${ifNotExists ? "IF NOT EXISTS " : ""}${name} (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('cron', 'interval', 'event', 'callback', 'at')),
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
    at_iso TEXT,
    timezone TEXT,
    active_hours_json TEXT,
    idle_only INTEGER NOT NULL DEFAULT 0,
    silent_when_ok INTEGER NOT NULL DEFAULT 0,
    binding_id TEXT,
    static_text TEXT,
    last_fired_at TEXT,
    next_fire_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);`;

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
    memory_scope_id TEXT,
    profile_id TEXT,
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

${threadsTableSql("threads", true)}
${THREADS_INDEXES_SQL}

CREATE TABLE IF NOT EXISTS turns (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'completed', 'failed', 'aborted')),
    prompt TEXT NOT NULL,
    attachments_json TEXT,
    origin_json TEXT,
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

${driversTableSql("drivers", true)}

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

${triggersTableSql("triggers", true)}

CREATE INDEX IF NOT EXISTS idx_triggers_session
    ON triggers (session_id);

CREATE TABLE IF NOT EXISTS trigger_runs (
    id TEXT PRIMARY KEY,
    trigger_id TEXT NOT NULL REFERENCES triggers(id) ON DELETE CASCADE,
    scheduled_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('fired', 'skipped_busy', 'skipped_quiet_hours', 'skipped_loop', 'failed')),
    run_id TEXT,
    parent_run_id TEXT,
    chain_depth INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE (trigger_id, scheduled_at)
);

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
