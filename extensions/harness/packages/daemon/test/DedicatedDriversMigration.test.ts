import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { Store } from "../src/base/Store.js";
import {
    resolveDriverRuntimeEnv,
    resolveProfileEnvKey,
} from "../src/domains/provider/ProfileIsolation.js";

describe("Dedicated drivers migration & profile isolation", () => {
    it("migrates legacy V2 'acp' drivers and threads into 'agy' and 'opencode'", () => {
        const dir = mkdtempSync(join(tmpdir(), "harness-migrate-"));
        const dbPath = join(dir, "legacy.db");
        try {
            const legacy = new DatabaseSync(dbPath);
            legacy.exec(`
                CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                INSERT INTO meta (key, value) VALUES ('schema_version', '2');
                CREATE TABLE projects (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL, instance TEXT NOT NULL, path TEXT NOT NULL,
                    is_scratch INTEGER NOT NULL DEFAULT 0, instructions TEXT, defaults_json TEXT,
                    worktree_policy_json TEXT, attached_environments_json TEXT, scripts_json TEXT,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                CREATE TABLE sessions (
                    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, active_thread_id TEXT,
                    title TEXT NOT NULL, title_locked INTEGER NOT NULL DEFAULT 0,
                    lifecycle TEXT NOT NULL DEFAULT 'alive', pending_switch_json TEXT,
                    forked_from_json TEXT, revision INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                CREATE TABLE drivers (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL,
                    kind TEXT NOT NULL CHECK (kind IN ('acp', 'codex', 'claude', 'native')),
                    enabled INTEGER NOT NULL DEFAULT 1, command TEXT, args_json TEXT, env_json TEXT,
                    api_base_url TEXT, api_key TEXT, protocol TEXT, metadata_json TEXT,
                    models_json TEXT NOT NULL DEFAULT '[]', models_updated_at TEXT,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                CREATE TABLE threads (
                    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, parent_thread_id TEXT,
                    segment TEXT NOT NULL, display_name TEXT, agent_type TEXT, spawned_by_json TEXT,
                    role TEXT NOT NULL, status TEXT NOT NULL, backing_kind TEXT NOT NULL,
                    backing_json TEXT NOT NULL, external_id TEXT, handoff_json TEXT,
                    driver_instance_id TEXT NOT NULL,
                    driver_kind TEXT NOT NULL CHECK (driver_kind IN ('acp', 'codex', 'claude', 'native')),
                    model TEXT, reasoning_effort TEXT, workspace_override_json TEXT, boundary_json TEXT,
                    context_json TEXT, plan_steps_json TEXT, suggested_prompt TEXT, active_tool TEXT,
                    usage_limit_auto_resume INTEGER NOT NULL DEFAULT 0, usage_limit_reset_at TEXT,
                    restart_note TEXT, active_since TEXT, elapsed_ms INTEGER NOT NULL DEFAULT 0,
                    revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                INSERT INTO projects (id, name, instance, path, created_at, updated_at)
                VALUES ('p1', 'Proj', 'local', '/tmp', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                INSERT INTO sessions (id, project_id, title, created_at, updated_at)
                VALUES ('s1', 'p1', 'Sess', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                INSERT INTO drivers (id, name, kind, enabled, command, created_at, updated_at) VALUES
                    ('agy-acp', 'Antigravity (agy)', 'acp', 1, 'agy', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
                    ('acp-generic', 'ACP Generic (OpenCode)', 'acp', 0, 'opencode', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
                INSERT INTO threads (
                    id, session_id, segment, role, status, backing_kind, backing_json,
                    driver_instance_id, driver_kind, created_at, updated_at
                ) VALUES
                    ('t1', 's1', 'main', 'main', 'idle', 'owned', '{"kind":"owned"}', 'agy-acp', 'acp', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
                    ('t2', 's1', 'oc', 'sidechat', 'idle', 'owned', '{"kind":"owned"}', 'acp-generic', 'acp', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
            `);
            legacy.close();

            const store = new Store({ dbPath });
            const drivers = store.db
                .prepare("SELECT id, name, kind FROM drivers ORDER BY id")
                .all() as { id: string; name: string; kind: string }[];
            assert.deepEqual(
                drivers.map((r) => ({ ...r })),
                [
                    { id: "acp-generic", name: "OpenCode CLI", kind: "opencode" },
                    { id: "agy-acp", name: "Antigravity (agy)", kind: "agy" },
                ],
            );
            const threads = store.db
                .prepare("SELECT id, driver_kind FROM threads ORDER BY id")
                .all() as { id: string; driver_kind: string }[];
            assert.deepEqual(
                threads.map((r) => ({ ...r })),
                [
                    { id: "t1", driver_kind: "agy" },
                    { id: "t2", driver_kind: "opencode" },
                ],
            );
            store.close();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("resolves real profile isolation for pi and opencode and disables fake isolation for agy", () => {
        assert.equal(resolveProfileEnvKey("agy"), undefined);
        assert.equal(resolveProfileEnvKey("pi"), "PI_CODING_AGENT_DIR");
        assert.equal(resolveProfileEnvKey("opencode"), "XDG_CONFIG_HOME");

        const piEnv = resolveDriverRuntimeEnv(
            { id: "pi-work", kind: "pi", profileMode: "managed" },
            { profilesRootDir: "/tmp/profiles" },
        );
        assert.equal(piEnv.PI_CODING_AGENT_DIR, "/tmp/profiles/pi/pi-work");

        const ocEnv = resolveDriverRuntimeEnv(
            { id: "oc-work", kind: "opencode", profileMode: "managed" },
            { profilesRootDir: "/tmp/profiles" },
        );
        assert.equal(ocEnv.XDG_CONFIG_HOME, "/tmp/profiles/opencode/oc-work/config");
        assert.equal(ocEnv.XDG_DATA_HOME, "/tmp/profiles/opencode/oc-work/data");

        const agyEnv = resolveDriverRuntimeEnv(
            { id: "agy-acp", kind: "agy", profileMode: "managed" },
            { profilesRootDir: "/tmp/profiles" },
        );
        assert.equal(agyEnv.GEMINI_HOME, undefined);
    });
});
