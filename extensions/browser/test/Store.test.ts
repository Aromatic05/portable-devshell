import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, it } from "node:test";
import type {
    ExtensionDatabaseConnection,
    ExtensionSqlRow,
    ExtensionSqlValue,
} from "@portable-devshell/extension/database";
import { BrowserStore } from "../src/Store.js";

function createSqliteConnection(): { db: DatabaseSync; connection: ExtensionDatabaseConnection } {
    const db = new DatabaseSync(":memory:");
    const connection: ExtensionDatabaseConnection = {
        async exec(sql: string): Promise<void> {
            db.exec(sql);
        },
        async get<T extends ExtensionSqlRow>(
            sql: string,
            parameters: readonly ExtensionSqlValue[] = [],
        ): Promise<T | undefined> {
            return db.prepare(sql).get(...(parameters as SQLInputValue[])) as T | undefined;
        },
        async all<T extends ExtensionSqlRow>(
            sql: string,
            parameters: readonly ExtensionSqlValue[] = [],
        ): Promise<T[]> {
            return db.prepare(sql).all(...(parameters as SQLInputValue[])) as T[];
        },
        async run(sql: string, parameters: readonly ExtensionSqlValue[] = []): Promise<number> {
            const result = db.prepare(sql).run(...(parameters as SQLInputValue[]));
            return Number(result.changes);
        },
        async transaction<T>(
            operation: (conn: ExtensionDatabaseConnection) => Promise<T>,
        ): Promise<T> {
            db.exec("BEGIN");
            try {
                const result = await operation(connection);
                db.exec("COMMIT");
                return result;
            } catch (error) {
                db.exec("ROLLBACK");
                throw error;
            }
        },
        async close(): Promise<void> {
            db.close();
        },
    };
    return { db, connection };
}

describe("BrowserStore", () => {
    it("creates composite indexes on actions and requests during initialize", async () => {
        const { db, connection } = createSqliteConnection();
        const store = new BrowserStore(connection);
        try {
            await store.initialize();
            const indexes = (
                db
                    .prepare(
                        "SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name",
                    )
                    .all() as { name: string; tbl_name: string }[]
            ).map(({ name, tbl_name }) => ({ name, tbl_name }));
            assert.deepEqual(indexes, [
                { name: "idx_actions_instance_profile_id", tbl_name: "actions" },
                { name: "idx_requests_instance_profile_id", tbl_name: "requests" },
            ]);

            const actionCols = (
                db.prepare("PRAGMA index_info('idx_actions_instance_profile_id')").all() as {
                    name: string;
                }[]
            ).map((c) => c.name);
            const requestCols = (
                db.prepare("PRAGMA index_info('idx_requests_instance_profile_id')").all() as {
                    name: string;
                }[]
            ).map((c) => c.name);
            assert.deepEqual(actionCols, ["instance", "profile", "id"]);
            assert.deepEqual(requestCols, ["instance", "profile", "id"]);
        } finally {
            await store.close();
        }
    });

    it("bounds actions and requests per (instance, profile) by pruning oldest rows", async () => {
        const { db, connection } = createSqliteConnection();
        const store = new BrowserStore(connection, {
            maxActionsPerProfile: 5,
            maxRequestsPerProfile: 4,
        });
        try {
            await store.initialize();
            const targetA = { instance: "dev", profile: "alpha" };
            const targetB = { instance: "dev", profile: "beta" };

            for (let i = 1; i <= 8; i++) {
                await store.action(targetA, `act-${i}`, i % 2 === 0);
            }
            await store.action(targetB, "other-act", true);

            const countA = db
                .prepare("SELECT COUNT(*) AS c FROM actions WHERE instance=? AND profile=?")
                .get("dev", "alpha") as { c: number };
            assert.equal(countA.c, 5);
            const actionsA = (await store.actions(targetA)) as { action: string }[];
            assert.deepEqual(
                actionsA.map((r) => r.action),
                ["act-8", "act-7", "act-6", "act-5", "act-4"],
            );

            const actionsB = (await store.actions(targetB)) as { action: string }[];
            assert.deepEqual(
                actionsB.map((r) => r.action),
                ["other-act"],
            );

            for (let i = 1; i <= 7; i++) {
                await store.request(targetA, {
                    method: "GET",
                    url: `https://example.test/${i}`,
                    status: 200,
                });
            }
            await store.request(targetB, {
                method: "POST",
                url: "https://other.test/1",
                status: 201,
            });

            const reqCountA = db
                .prepare("SELECT COUNT(*) AS c FROM requests WHERE instance=? AND profile=?")
                .get("dev", "alpha") as { c: number };
            assert.equal(reqCountA.c, 4);
            const requestsA = (await store.requests(targetA)) as { url: string }[];
            assert.deepEqual(
                requestsA.map((r) => r.url),
                [
                    "https://example.test/7",
                    "https://example.test/6",
                    "https://example.test/5",
                    "https://example.test/4",
                ],
            );

            const requestsB = (await store.requests(targetB)) as { url: string }[];
            assert.deepEqual(
                requestsB.map((r) => r.url),
                ["https://other.test/1"],
            );
        } finally {
            await store.close();
        }
    });

    it("enforces default retention caps (1000 actions) per profile", async () => {
        const { db, connection } = createSqliteConnection();
        const store = new BrowserStore(connection);
        try {
            await store.initialize();
            const target = { instance: "dev", profile: "default" };
            for (let i = 1; i <= 1020; i++) {
                await store.action(target, `a-${i}`, true);
            }
            const count = db
                .prepare("SELECT COUNT(*) AS c FROM actions WHERE instance=? AND profile=?")
                .get("dev", "default") as { c: number };
            assert.equal(count.c, 1000);
            const newest = db
                .prepare(
                    "SELECT action FROM actions WHERE instance=? AND profile=? ORDER BY id DESC LIMIT 1",
                )
                .get("dev", "default") as { action: string };
            const oldest = db
                .prepare(
                    "SELECT action FROM actions WHERE instance=? AND profile=? ORDER BY id ASC LIMIT 1",
                )
                .get("dev", "default") as { action: string };
            assert.equal(newest.action, "a-1020");
            assert.equal(oldest.action, "a-21");
        } finally {
            await store.close();
        }
    });

    it("deletes matching actions and requests when removing a profile", async () => {
        const { db, connection } = createSqliteConnection();
        const store = new BrowserStore(connection);
        try {
            await store.initialize();
            const targetA = { instance: "dev", profile: "alpha" };
            const targetB = { instance: "dev", profile: "beta" };

            await store.setProfileSource(targetA, { kind: "managed" });
            await store.setProfileSource(targetB, { kind: "managed" });
            await store.action(targetA, "open", true);
            await store.action(targetB, "open", true);
            await store.request(targetA, { method: "GET", url: "https://a.test/", status: 200 });
            await store.request(targetB, { method: "GET", url: "https://b.test/", status: 200 });

            await store.removeProfile(targetA);

            assert.deepEqual(await store.profiles("dev"), ["beta"]);
            assert.equal(
                (
                    db
                        .prepare("SELECT COUNT(*) AS c FROM actions WHERE instance=? AND profile=?")
                        .get("dev", "alpha") as { c: number }
                ).c,
                0,
            );
            assert.equal(
                (
                    db
                        .prepare(
                            "SELECT COUNT(*) AS c FROM requests WHERE instance=? AND profile=?",
                        )
                        .get("dev", "alpha") as { c: number }
                ).c,
                0,
            );
            assert.equal(
                (
                    db
                        .prepare(
                            "SELECT COUNT(*) AS c FROM profile_sources WHERE instance=? AND profile=?",
                        )
                        .get("dev", "alpha") as { c: number }
                ).c,
                0,
            );

            assert.equal(
                (
                    db
                        .prepare("SELECT COUNT(*) AS c FROM actions WHERE instance=? AND profile=?")
                        .get("dev", "beta") as { c: number }
                ).c,
                1,
            );
            assert.equal(
                (
                    db
                        .prepare(
                            "SELECT COUNT(*) AS c FROM requests WHERE instance=? AND profile=?",
                        )
                        .get("dev", "beta") as { c: number }
                ).c,
                1,
            );
        } finally {
            await store.close();
        }
    });
});
