import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { gunzipSync } from "node:zlib";

import { ChangeBus } from "../src/base/ChangeBus.js";
import { PendingEffects } from "../src/base/PendingEffects.js";
import { Store } from "../src/base/Store.js";
import { HarnessDaemon } from "../src/Daemon.js";
import { AutomationDomain } from "../src/domains/automation/AutomationDomain.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("Scale & Performance Regressions", () => {
    it("caches Store revision in memory, flushes once on commit, restores on rollback, and prunes stale idempotency_keys", () => {
        const dir = makeTempDir("harness-store-rev-");
        const dbPath = join(dir, "test.db");
        const store = new Store({ dbPath });
        try {
            assert.equal(store.getRevision(), 0);
            store.transaction(() => {
                assert.equal(store.bumpRevision(), 1);
                assert.equal(store.bumpRevision(), 2);
                // Not yet flushed to meta table before COMMIT
                const rawBefore = store.db
                    .prepare("SELECT value FROM meta WHERE key = 'revision'")
                    .get() as { value: string };
                assert.equal(rawBefore.value, "0");
            });
            assert.equal(store.getRevision(), 2);
            const rawAfter = store.db
                .prepare("SELECT value FROM meta WHERE key = 'revision'")
                .get() as { value: string };
            assert.equal(rawAfter.value, "2");

            // Rollback restores cached revision (both nested and outer)
            assert.throws(() => {
                store.transaction(() => {
                    assert.equal(store.bumpRevision(), 3);
                    assert.throws(() => {
                        store.transaction(() => {
                            assert.equal(store.bumpRevision(), 4);
                            throw new Error("inner fail");
                        });
                    });
                    assert.equal(store.getRevision(), 3);
                    throw new Error("outer fail");
                });
            });
            assert.equal(store.getRevision(), 2);

            // Seed expired + fresh idempotency_keys and verify pruning on reopen
            const oldIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
            const freshIso = new Date().toISOString();
            store
                .stmt(
                    "INSERT INTO idempotency_keys (key, method, result_json, created_at) VALUES (?, ?, ?, ?)",
                )
                .run("k_old", "threads.send", "{}", oldIso);
            store
                .stmt(
                    "INSERT INTO idempotency_keys (key, method, result_json, created_at) VALUES (?, ?, ?, ?)",
                )
                .run("k_fresh", "threads.send", "{}", freshIso);
        } finally {
            store.close();
        }

        const reopened = new Store({ dbPath });
        try {
            assert.equal(reopened.getRevision(), 2);
            const keys = reopened.db
                .prepare("SELECT key FROM idempotency_keys ORDER BY key ASC")
                .all() as { key: string }[];
            assert.deepEqual(
                keys.map((r) => r.key),
                ["k_fresh"],
            );
        } finally {
            reopened.close();
        }
    });

    it("upgrades legacy trg_items_au to OF text, backfills items_fts_trigram, and supports CJK 3+ trigram & 2-char fallback", () => {
        const dir = makeTempDir("harness-fts-upgrade-");
        const dbPath = join(dir, "legacy.db");

        // Build a DB with a pre-upgrade trg_items_au (missing OF text) and no items_fts_trigram
        const seedStore = new Store({ dbPath });
        const now = new Date().toISOString();
        seedStore
            .stmt(
                "INSERT INTO projects (id, name, instance, path, created_at, updated_at) VALUES ('p1', 'p1', 'local', ?, ?, ?)",
            )
            .run(dir, now, now);
        seedStore
            .stmt(
                "INSERT INTO sessions (id, project_id, title, lifecycle, created_at, updated_at) VALUES ('s1', 'p1', 't', 'alive', ?, ?)",
            )
            .run(now, now);
        seedStore
            .stmt(
                `INSERT INTO threads (id, session_id, segment, role, status, backing_kind, backing_json, driver_instance_id, driver_kind, created_at, updated_at)
                 VALUES ('t1', 's1', 'main', 'main', 'idle', 'owned', '{"kind":"owned","executionMode":"local-hybrid","approvalProfile":"auto"}', 'd1', 'native', ?, ?)`,
            )
            .run(now, now);
        seedStore.insertItem({
            id: "itm_cjk",
            threadId: "t1",
            seq: 1,
            kind: "assistant_message",
            text: "性能优化：数据库索引与中文检索测试",
            createdAt: now,
        });
        seedStore.close();

        // Simulate pre-upgrade schema by dropping trigram table & downgrading triggers
        const rawDb = new DatabaseSync(dbPath);
        rawDb.exec(`
            DROP TRIGGER IF EXISTS trg_items_ai;
            DROP TRIGGER IF EXISTS trg_items_ad;
            DROP TRIGGER IF EXISTS trg_items_au;
            DROP TABLE IF EXISTS items_fts_trigram;
            CREATE TRIGGER trg_items_au AFTER UPDATE ON items BEGIN
                INSERT INTO items_fts(items_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
                INSERT INTO items_fts(rowid, text) VALUES (new.rowid, new.text);
            END;
        `);
        rawDb.close();

        // Reopening via Store must upgrade triggers & backfill items_fts_trigram
        const upgraded = new Store({ dbPath });
        try {
            const trg = upgraded.db
                .prepare(
                    "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_items_au'",
                )
                .get() as { sql: string } | undefined;
            assert.match(trg?.sql ?? "", /AFTER\s+UPDATE\s+OF\s+text\s+ON\s+items/iu);
            assert.ok(trg?.sql.includes("items_fts_trigram"));

            // 3+ char CJK hits trigram FTS5 index & returns payloadJson directly
            const hits3 = upgraded.searchItems("中文检索测试", { threadId: "t1" });
            assert.equal(hits3.length, 1);
            assert.equal(hits3[0]!.id, "itm_cjk");
            assert.ok(hits3[0]!.payloadJson.includes("itm_cjk"));

            // 2-char CJK falls back to LIKE cleanly
            const hits2 = upgraded.searchItems("索引", { threadId: "t1" });
            assert.equal(hits2.length, 1);
            assert.equal(hits2[0]!.id, "itm_cjk");

            // Quotes, punctuation, and FTS5 operators in CJK queries never throw
            assert.doesNotThrow(() =>
                upgraded.searchItems('中文检索 "quoted" NOT OR (test) foo*', { threadId: "t1" }),
            );
        } finally {
            upgraded.close();
        }
    });

    it("AutomationDomain skips SQLite queries on ChangeBus events when no event triggers exist", async () => {
        const store = new Store({ dbPath: ":memory:" });
        const bus = new ChangeBus();
        const now = new Date().toISOString();
        store
            .stmt(
                "INSERT INTO projects (id, name, instance, path, created_at, updated_at) VALUES ('p1', 'p1', 'local', '/tmp', ?, ?)",
            )
            .run(now, now);
        store
            .stmt(
                "INSERT INTO sessions (id, project_id, title, lifecycle, created_at, updated_at) VALUES ('s1', 'p1', 's', 'alive', ?, ?)",
            )
            .run(now, now);

        const fired: string[] = [];
        const automation = new AutomationDomain({
            store,
            bus,
            dispatchPrompt: (input) => {
                fired.push(input.triggerId);
            },
        });
        try {
            // Prime lazy cache once
            bus.publishCommitted(store.bumpRevision(), "session", "item.created", {
                item: { threadId: "t1" },
            });
            await Promise.resolve();

            let stmtCalls = 0;
            const origStmt = store.stmt.bind(store);
            store.stmt = ((sql: string) => {
                stmtCalls += 1;
                return origStmt(sql);
            }) as typeof store.stmt;

            // With zero event triggers, publishing 10 events must execute 0 SQLite queries in AutomationDomain
            for (let i = 0; i < 10; i += 1) {
                const rev = store.transaction(() => store.bumpRevision());
                // Reset counter for the store write itself; we only measure AutomationDomain's onBusEvent
                stmtCalls = 0;
                bus.publishCommitted(rev, "session", "item.created", { item: { threadId: "t1" } });
                await Promise.resolve();
                assert.equal(stmtCalls, 0);
            }

            store.stmt = origStmt;
            const trg = automation.createTrigger({
                sessionId: "s1",
                name: "on-turn",
                kind: "event",
                eventType: "turn.completed",
                prompt: "follow up",
            });
            bus.publishCommitted(store.bumpRevision(), "session", "turn.completed", {
                sessionId: "s1",
            });
            await new Promise((r) => setTimeout(r, 10));
            assert.deepEqual(fired, [trg.id]);
        } finally {
            automation.close();
            store.close();
        }
    });

    it("PendingEffects filters by registered kinds to avoid starvation and prunes old exhausted rows", async () => {
        const store = new Store({ dbPath: ":memory:" });
        const nowMs = Date.parse("2027-01-10T00:00:00.000Z");
        const outbox = new PendingEffects(store, { now: () => new Date(nowMs) });
        try {
            // Enqueue 60 unregistered-kind rows BEFORE the registered row
            for (let i = 0; i < 60; i += 1) {
                outbox.enqueue("unregistered.kind", { i });
            }
            let ran = false;
            outbox.registerHandler("registered.kind", () => {
                ran = true;
            });
            outbox.enqueue("registered.kind", { ok: true });

            // Insert an exhausted row older than 7 days
            const oldIso = new Date(nowMs - 8 * 24 * 60 * 60 * 1000).toISOString();
            store
                .stmt(
                    `INSERT INTO pending_effects (id, kind, payload_json, attempts, max_attempts, next_run_at, created_at)
                     VALUES ('eff_old', 'registered.kind', '{}', 5, 5, ?, ?)`,
                )
                .run(oldIso, oldIso);

            const res = await outbox.drain({ limit: 50 });
            assert.equal(ran, true);
            assert.deepEqual(res, { processed: 1, succeeded: 1, failed: 0 });
            const oldRow = store.stmt("SELECT id FROM pending_effects WHERE id = 'eff_old'").get();
            assert.equal(oldRow, undefined);
        } finally {
            store.close();
        }
    });

    it("ChangeBus circular ring buffer wraps cleanly and readSince handles contiguous, sparse, and gap cases", async () => {
        const bus = new ChangeBus({ capacity: 16, eventLogId: "log-1" });
        const received: number[] = [];
        bus.subscribeChanges((ev) => {
            received.push(ev.revision);
            if (ev.revision === 5) throw new Error("sync boom");
        });
        bus.subscribeChanges(async (ev) => {
            if (ev.revision === 6) throw new Error("async boom");
        });

        for (let r = 1; r <= 30; r += 1) {
            bus.publishCommitted(r, "session", "item.created", { r });
        }
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(received.length, 30);

        // Ring holds revisions 15..30
        const exact = bus.readSince(14, "log-1");
        assert.equal(exact.gap, false);
        assert.equal(exact.events.length, 16);
        assert.equal(exact.events[0]!.revision, 15);
        assert.equal(exact.events[15]!.revision, 30);

        const mid = bus.readSince(25, "log-1");
        assert.equal(mid.gap, false);
        assert.deepEqual(
            mid.events.map((e) => e.revision),
            [26, 27, 28, 29, 30],
        );

        const gapped = bus.readSince(13, "log-1");
        assert.equal(gapped.gap, true);

        // Sparse revisions fallback to binary search
        const sparse = new ChangeBus({ capacity: 16 });
        sparse.publishCommitted(10, "t", "k", {});
        sparse.publishCommitted(20, "t", "k", {});
        sparse.publishCommitted(30, "t", "k", {});
        const sHit = sparse.readSince(15);
        assert.equal(sHit.gap, false);
        assert.deepEqual(
            sHit.events.map((e) => e.revision),
            [20, 30],
        );
    });

    it("ClientGateway serves gzipped static assets with LRU caching, HEAD support, and 304 ETag; transcript pagination scopes turns", async () => {
        const dataDir = makeTempDir("harness-gzip-");
        const webDistDir = join(dataDir, "web-dist");
        mkdirSync(join(webDistDir, "assets"), { recursive: true });
        const jsBody = `console.log("${"x".repeat(4096)}");`;
        writeFileSync(join(webDistDir, "assets", "app.js"), jsBody, "utf8");
        writeFileSync(join(webDistDir, "index.html"), "<html><head></head><body>ok</body></html>");

        const daemon = new HarnessDaemon({
            dataDir,
            port: 0,
            webDistDir,
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            const { url } = await daemon.start();

            // Gzipped asset response
            const gzRes = await fetch(`${url}/assets/app.js`, {
                headers: { "accept-encoding": "gzip" },
            });
            assert.equal(gzRes.status, 200);
            assert.equal(gzRes.headers.get("content-encoding"), "gzip");
            assert.equal(gzRes.headers.get("vary"), "Accept-Encoding");
            const etag = gzRes.headers.get("etag");
            assert.ok(etag);
            // Node fetch auto-decompresses body on .text(); verify content matches
            assert.equal(await gzRes.text(), jsBody);

            // Raw uncompressed bytes vs gzipped content-length check using HEAD
            const headRes = await fetch(`${url}/assets/app.js`, {
                method: "HEAD",
                headers: { "accept-encoding": "gzip" },
            });
            assert.equal(headRes.status, 200);
            assert.equal(headRes.headers.get("content-encoding"), "gzip");
            const gzLen = Number(headRes.headers.get("content-length"));
            assert.ok(gzLen > 0 && gzLen < Buffer.byteLength(jsBody));

            // 304 Not Modified on matching ETag
            const notMod = await fetch(`${url}/assets/app.js`, {
                headers: { "if-none-match": etag!, "accept-encoding": "gzip" },
            });
            assert.equal(notMod.status, 304);

            // Identity & gzip;q=0 responses when gzip is explicitly rejected
            for (const enc of ["identity", "gzip;q=0", "gzip; q = 0, identity"]) {
                const idRes = await fetch(`${url}/assets/app.js`, {
                    headers: { "accept-encoding": enc },
                });
                assert.equal(idRes.status, 200);
                assert.equal(idRes.headers.get("content-encoding"), null);
                assert.equal(await idRes.text(), jsBody);
            }

            // Verify gunzipSync sanity import isn't unused (and real compressed bytes work)
            assert.equal(
                gunzipSync(
                    (daemon.gateway as unknown as { gzipCache: Map<string, Buffer> }).gzipCache
                        .values()
                        .next().value!,
                ).toString("utf8"),
                jsBody,
            );

            // Verify readThreadTranscript scopes turns on beforeSeq pagination
            const drv = daemon.providers.createDriver({
                id: "drv-t",
                name: "D",
                kind: "native",
                enabled: true,
            });
            const proj = daemon.projects.create({ name: "p", path: dataDir });
            const { thread } = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: drv.id,
            });
            const now = new Date().toISOString();
            for (let i = 1; i <= 4; i += 1) {
                const turnId = `trn_${i}`;
                daemon.store
                    .stmt(
                        "INSERT INTO turns (id, thread_id, state, prompt, created_at) VALUES (?, ?, 'completed', ?, ?)",
                    )
                    .run(turnId, thread.id, `p${i}`, now);
                daemon.store.insertItem({
                    id: `itm_${i}`,
                    threadId: thread.id,
                    turnId,
                    seq: i,
                    kind: "user_message",
                    text: `msg ${i}`,
                    createdAt: now,
                });
            }
            const initial = await daemon.sessions.readThreadTranscript(thread.id, { limit: 2 });
            assert.equal(initial.turns.length, 4);
            const older = await daemon.sessions.readThreadTranscript(thread.id, {
                beforeSeq: 3,
                limit: 2,
            });
            assert.deepEqual(
                older.items.map((i) => i.seq),
                [1, 2],
            );
            assert.deepEqual(
                older.turns.map((t) => t.id),
                ["trn_1", "trn_2"],
            );
        } finally {
            await daemon.stop();
        }
    });
});
