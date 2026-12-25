import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { access, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
    STREAM_GAP_CODE,
    asInstanceName,
    type ToolCallRecord,
    type ToolCallQuery,
} from "@portable-devshell/shared";
import { AuditDatabase, AUDIT_DATABASE_SCHEMA_VERSION } from "../../src/audit/database/index.ts";
import { AuditEventStore } from "../../src/audit/event/index.ts";
import type { InstanceLogEntry } from "../../src/audit/Api.ts";
import { LogStoreInstance } from "../../src/audit/log/index.ts";
import { InstancePaths } from "../../src/instance/model/Paths.ts";
import { createInstanceEventLog } from "../../src/instance/model/EventLog.ts";
import { InstanceEventBuffer } from "../../src/instance/runtime/supervision/Event.ts";
import { ToolCallHistory } from "../../src/toolcall/execution/record/History.ts";
import { createTestTempDirectory } from "../../../../test/TestTempDirectory.ts";

const MIB = 1024 * 1024;
const DEFAULT_NOW = Date.parse("2026-07-15T00:00:00.000Z");
const SEP_NOW = Date.parse("2026-09-01T12:00:00.000Z");

type SimpleRow = { at: string; value: string };
type ToolCallStorePort = ConstructorParameters<typeof ToolCallHistory>[1];

const loadSqlite = () =>
    (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync;

function withSqlite<T>(filePath: string, fn: (db: import("node:sqlite").DatabaseSync) => T): T {
    const DatabaseSync = loadSqlite();
    const db = new DatabaseSync(filePath);
    try {
        return fn(db);
    } finally {
        db.close();
    }
}

async function setupDb(
    t: TestContext,
    prefix: string,
    opts: {
        maxBytes?: number;
        now?: () => number;
        retentionDays?: number;
        subpath?: string;
    } = {},
) {
    const root = await createTestTempDirectory(prefix);
    const file = join(root, opts.subpath ?? "audit.sqlite3");
    const dbs: AuditDatabase[] = [];
    const open = (
        override: { maxBytes?: number; now?: () => number; retentionDays?: number } = {},
    ) => {
        const db = new AuditDatabase(file, {
            maxBytes: override.maxBytes ?? opts.maxBytes ?? 16 * MIB,
            now: override.now ?? opts.now ?? (() => DEFAULT_NOW),
            retentionDays: override.retentionDays ?? opts.retentionDays ?? 30,
        });
        dbs.push(db);
        return db;
    };
    t.after(async () => {
        try {
            for (const d of dbs) d.close();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
    const db = open();
    return {
        root,
        file,
        db,
        open,
        simpleStore: (target = db) =>
            target.store<SimpleRow>("logs", { timestamp: (record) => record.at }),
        logStore: (target = db) =>
            target.store<InstanceLogEntry>("logs", {
                sequence: (record) => record.seq,
                timestamp: (record) => record.at,
            }),
    };
}

function makeHistory(
    name: string,
    overrides: Partial<ToolCallStorePort> = {},
): {
    history: ToolCallHistory;
    records: ToolCallRecord[];
    instanceName: ReturnType<typeof asInstanceName>;
} {
    const instanceName = asInstanceName(name);
    const records: ToolCallRecord[] = [];
    const history = new ToolCallHistory(instanceName, {
        async append(record) {
            records.push(record);
        },
        hasCall: () => false,
        readFailureSummary: () => ({ count: 0 }),
        readQuery: () => records,
        ...overrides,
    });
    return { history, records, instanceName };
}

function makeToolRecord(
    instance: ReturnType<typeof asInstanceName>,
    overrides: Partial<ToolCallRecord> & { callId: string },
): ToolCallRecord {
    return {
        inputSummary: "{}",
        instance,
        source: "mcp",
        startedAt: "2026-09-01T00:00:00.000Z",
        status: "completed",
        toolName: "bash_run",
        ...overrides,
    };
}

function makeLogEntries(
    instanceName: ReturnType<typeof asInstanceName>,
    count = 5,
): InstanceLogEntry[] {
    return Array.from({ length: count }, (_, index) => ({
        at: `2026-08-13T00:00:0${index}.000Z`,
        instanceName,
        message: `line-${index + 1}`,
        seq: index + 1,
        stream: "stdout",
    }));
}

function createV1AuditDatabase(filePath: string, record: InstanceLogEntry): void {
    const originalEmitWarning = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
        const message = warning instanceof Error ? warning.message : warning;
        const type =
            typeof args[0] === "string"
                ? args[0]
                : typeof args[0] === "object" && args[0] !== null && "type" in args[0]
                  ? String((args[0] as { type?: unknown }).type)
                  : undefined;
        if (type === "ExperimentalWarning" && message.includes("SQLite")) return;
        Reflect.apply(originalEmitWarning, process, [warning, ...args]);
    }) as typeof process.emitWarning;
    try {
        withSqlite(filePath, (database) => {
            const payload = JSON.stringify(record);
            database.exec(`
                CREATE TABLE audit_records (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    collection TEXT NOT NULL,
                    occurred_at_ms INTEGER NOT NULL,
                    payload_bytes INTEGER NOT NULL CHECK(payload_bytes >= 0),
                    payload TEXT NOT NULL
                ) STRICT;
                PRAGMA user_version = 1;
            `);
            database
                .prepare(
                    "INSERT INTO audit_records(collection, occurred_at_ms, payload_bytes, payload) VALUES (?, ?, ?, ?)",
                )
                .run("logs", Date.parse(record.at), Buffer.byteLength(payload, "utf8"), payload);
        });
    } finally {
        process.emitWarning = originalEmitWarning;
    }
}

const readUserVersion = (db: import("node:sqlite").DatabaseSync) =>
    Number(
        Object.values(db.prepare("PRAGMA user_version").get() as Record<string, number>)[0] ?? 0,
    );

const readAuditUserVersion = (filePath: string) => withSqlite(filePath, readUserVersion);

const readAuditRecordCount = (filePath: string) =>
    withSqlite(
        filePath,
        (db) =>
            (db.prepare("SELECT COUNT(*) AS count FROM audit_records").get() as { count: number })
                .count,
    );

const readStoredAuditRow = (filePath: string) =>
    withSqlite(
        filePath,
        (db) =>
            db
                .prepare(
                    "SELECT payload, body_codec AS bodyCodec FROM audit_records WHERE collection = 'logs' ORDER BY id DESC LIMIT 1",
                )
                .get() as { bodyCodec: string | null; payload: string },
    );

const readRawAuditSchema = (filePath: string) =>
    withSqlite(filePath, (db) => ({
        sentinel: (db.prepare("SELECT value FROM future_sentinel").get() as { value: string })
            .value,
        tables: (
            db
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
                .all() as Array<{
                name: string;
            }>
        ).map((row) => row.name),
        userVersion: readUserVersion(db),
    }));

test("AuditDatabase appends and reads records", async (t) => {
    const { db, simpleStore } = await setupDb(t, "sqlite");
    const store = simpleStore();
    await store.append({ at: "2026-07-15T00:00:00.000Z", value: "one" });
    await store.append({ at: "2026-07-15T00:00:01.000Z", value: "two" });
    assert.deepEqual(await store.readAll(), [
        { at: "2026-07-15T00:00:00.000Z", value: "one" },
        { at: "2026-07-15T00:00:01.000Z", value: "two" },
    ]);
    assert.deepEqual(await store.readTail?.(1), [{ at: "2026-07-15T00:00:01.000Z", value: "two" }]);
    assert.equal(db.stats().recordCount, 2);
});

test("AuditDatabase defers SQLite creation until the first durable access", async (t) => {
    const { file, simpleStore } = await setupDb(t, "sqlite-lazy-open", {
        subpath: join("nested", "audit.sqlite3"),
    });
    const store = simpleStore();
    await assert.rejects(
        access(file),
        (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT",
    );
    assert.deepEqual(await store.readAll(), []);
    await access(file);
});

test("AuditDatabase uses WAL and accounts the WAL sidecar in fileBytes", async (t) => {
    const { db, file, simpleStore } = await setupDb(t, "sqlite-wal");
    await simpleStore().append({ at: "2026-07-15T00:00:00.000Z", value: "wal-record" });
    assert.equal((await stat(`${file}-wal`)).size > 0, true);
    const mainBytes = (await stat(file)).size;
    const walBytes = await stat(`${file}-wal`)
        .then((value) => value.size)
        .catch(() => 0);
    assert.equal(db.stats().fileBytes, mainBytes + walBytes);
});

test("AuditDatabase compresses large log messages and restores them transparently", async (t) => {
    const { db, logStore } = await setupDb(t, "sqlite-log-zstd", { now: () => SEP_NOW });
    const message = "cargo: compiling portable-devshell dependency graph\n".repeat(2_048);
    const record: InstanceLogEntry = {
        at: "2026-09-01T12:00:00.000Z",
        callId: "call-zstd",
        instanceName: asInstanceName("sqlite-log-zstd"),
        message,
        seq: 1,
        stream: "stdout",
        toolName: "bash_run",
    };
    const store = logStore();
    await store.append(record);
    assert.deepEqual(await store.readAll(), [record]);
    assert.deepEqual(await store.readFromSeq?.(1, 1), [record]);
    assert.equal(db.stats().payloadBytes < Buffer.byteLength(message, "utf8") / 4, true);
});

test("AuditDatabase stores large incompressible log messages as identity bodies", async (t) => {
    const { db, file, logStore } = await setupDb(t, "sqlite-log-identity", { now: () => SEP_NOW });
    const record: InstanceLogEntry = {
        at: "2026-09-01T12:00:00.000Z",
        instanceName: asInstanceName("sqlite-log-identity"),
        message: randomBytes(64 * 1024).toString("base64"),
        seq: 1,
        stream: "stdout",
    };
    const store = logStore();
    await store.append(record);
    assert.deepEqual(await store.readAll(), [record]);
    db.close();
    const row = readStoredAuditRow(file);
    assert.equal(row.bodyCodec, "identity");
    assert.equal(row.payload.includes('"message"'), false);
});

test("AuditDatabase stops decoding sequenced logs after satisfying the decoded byte budget", async (t) => {
    const { logStore } = await setupDb(t, "sqlite-log-budget", { now: () => SEP_NOW });
    const instanceName = asInstanceName("sqlite-log-budget");
    const message = "x".repeat(700 * 1024);
    const store = logStore();
    for (let seq = 1; seq <= 3; seq += 1) {
        await store.append({
            at: `2026-09-01T12:00:0${seq}.000Z`,
            instanceName,
            message,
            seq,
            stream: "stdout",
        });
    }
    assert.equal((await store.readFromSeq?.(1, 100, MIB))?.length, 2);
});

for (const tc of [
    {
        title: "AuditDatabase rejects v1 SQLite rows without modifying the historical database",
        prefix: "sqlite-v1-upgrade",
        message: "historical inline stdout\n",
    },
    {
        title: "AuditDatabase does not backfill unsupported v1 databases",
        prefix: "sqlite-deferred-accounting",
        message: "existing history",
    },
]) {
    test(tc.title, async (t) => {
        const { file, logStore } = await setupDb(t, tc.prefix, { now: () => SEP_NOW });
        createV1AuditDatabase(file, {
            at: "2026-09-01T11:00:00.000Z",
            instanceName: asInstanceName(tc.prefix),
            message: tc.message,
            seq: 1,
            stream: "stdout",
        });
        assert.throws(() => logStore().readAll(), /schema version 1 is unsupported; expected 3/u);
        assert.equal(readAuditUserVersion(file), 1);
    });
}

test("AuditDatabase rejects a newer schema without modifying it", async (t) => {
    const { file, open } = await setupDb(t, "sqlite-future-schema");
    withSqlite(file, (database) => {
        database.exec(`
            CREATE TABLE future_sentinel (value TEXT NOT NULL) STRICT;
            INSERT INTO future_sentinel(value) VALUES ('preserve-me');
            PRAGMA user_version = ${AUDIT_DATABASE_SCHEMA_VERSION + 1};
        `);
    });
    const before = readRawAuditSchema(file);
    const store = open().store<{ at: string }>("events", { timestamp: (record) => record.at });
    assert.throws(
        () => store.readAll(),
        (error: unknown) => {
            const msg = String((error as Error).message);
            assert.match(msg, /newer than the supported version/u);
            assert.match(msg, /Upgrade portable-devshell/u);
            assert.match(msg, /database was not modified/iu);
            return true;
        },
    );
    assert.deepEqual(readRawAuditSchema(file), before);
});

test("AuditDatabase append does not run retention or file maintenance on the request path", async (t) => {
    const { db, file, simpleStore } = await setupDb(t, "sqlite-deferred-maintenance", {
        now: () => SEP_NOW,
        retentionDays: 7,
    });
    const store = simpleStore();
    await store.append({ at: "2026-08-01T00:00:00.000Z", value: "expired" });
    await store.append({ at: "2026-09-01T12:00:00.000Z", value: "current" });
    assert.equal(readAuditRecordCount(file), 2);
    assert.deepEqual(
        (await store.readAll()).map((record) => record.value),
        ["current"],
    );
    db.cleanup();
    assert.equal(readAuditRecordCount(file), 1);
});

test("StateStore supports namespaced durable put, get, upsert, list and delete", async (t) => {
    const { db, open } = await setupDb(t, "sqlite-state");
    assert.throws(() => db.stateStore(""), /State namespace must be a non-empty string/u);
    const store = db.stateStore<{ value: string }>("settings");
    const other = db.stateStore<{ value: string }>("other");
    await assert.rejects(
        store.put("", { value: "invalid" }),
        /State key must be a non-empty string/u,
    );
    await assert.rejects(
        db.stateStore<undefined>("invalid").put("item", undefined),
        /not JSON-serializable/u,
    );
    assert.equal(await store.get("missing"), undefined);
    await store.put("b", { value: "old" });
    await store.put("a", { value: "first" });
    await store.put("b", { value: "latest" });
    await other.put("a", { value: "isolated" });
    assert.deepEqual(await store.get("b"), { value: "latest" });
    assert.deepEqual(await store.list(), [{ value: "first" }, { value: "latest" }]);
    await store.delete("a");
    await store.delete("missing");
    assert.equal(await store.get("a"), undefined);
    assert.deepEqual(await other.list(), [{ value: "isolated" }]);
    assert.equal(db.stats().payloadBytes, 0);
    db.close();
    const reopened = open();
    assert.deepEqual(await reopened.stateStore("settings").list(), [{ value: "latest" }]);
    assert.deepEqual(await reopened.stateStore("other").get("a"), { value: "isolated" });
    for (const op of [
        () => store.get("b"),
        () => store.put("b", { value: "closed" }),
        () => store.list(),
        () => store.delete("b"),
    ]) {
        await assert.rejects(op(), /closed/u);
    }
});

test("StateStore survives audit retention cleanup and max-record trimming", async (t) => {
    const { db, file } = await setupDb(t, "sqlite-state-retention", { retentionDays: 1 });
    const store = db.stateStore<{ at: string; value: string }>("current");
    const current = { at: "2020-01-01T00:00:00.000Z", value: "durable" };
    await store.put("item", current);
    const audit = db.store<typeof current>("events", {
        timestamp: (record) => record.at,
        maxRecords: 1,
    });
    await audit.append({ ...current, value: "trimmed" });
    await audit.append({ ...current, value: "expired" });
    assert.equal(readAuditRecordCount(file), 1);
    db.cleanup();
    assert.equal(readAuditRecordCount(file), 0);
    assert.deepEqual(await store.get("item"), current);
    assert.equal(db.stats().payloadBytes, 0);
});

test("StateStore preserves state when file pressure cannot meet maxBytes", async (t) => {
    const { db } = await setupDb(t, "sqlite-state-pressure", { maxBytes: MIB });
    const store = db.stateStore<string>("large");
    const value = "x".repeat(2 * MIB);
    await store.put("item", value);
    const audit = db.store<{ at: number; value: string }>("events", {
        timestamp: (record) => record.at,
    });
    await audit.append({ at: Date.now(), value: "audit".repeat(MIB) });
    assert.throws(() => db.cleanup(), /cannot fit within maxBytes/u);
    assert.equal(await store.get("item"), value);
    assert.deepEqual(await audit.readAll(), []);
});

test("StateStore stays isolated from legacy JSONL files", async (t) => {
    const { root, db } = await setupDb(t, "sqlite-state-migration", { retentionDays: 1 });
    const legacyFile = join(root, "state.jsonl");
    const legacyContents = '{"id":"legacy","value":"old"}\n';
    await writeFile(legacyFile, legacyContents);
    const store = db.stateStore<{ id: string; value: string }>("current");
    await store.put("current", { id: "current", value: "new" });
    assert.deepEqual(await store.list(), [{ id: "current", value: "new" }]);
    assert.equal(await store.get("legacy"), undefined);
    assert.equal(await readFile(legacyFile, "utf8"), legacyContents);
});

test("StateStore does not interpret malformed legacy JSONL as state", async (t) => {
    const { root, db } = await setupDb(t, "sqlite-state-rollback");
    const legacyFile = join(root, "state.jsonl");
    const store = db.stateStore<{ id: string }>("current");
    await store.put("keep", { id: "keep" });
    await writeFile(legacyFile, '{"id":"first"}\n{"id":null}\n');
    const reloaded = db.stateStore<{ id: string }>("current");
    assert.deepEqual(await reloaded.list(), [{ id: "keep" }]);
    assert.deepEqual(await store.list(), [{ id: "keep" }]);
    assert.equal(await readFile(legacyFile, "utf8"), '{"id":"first"}\n{"id":null}\n');
});

test("StateStore serializes mutations with AuditDatabase writeTail so close() drains cleanly", async (t) => {
    const { db, file } = await setupDb(t, "sqlite-state-drain");
    const store = db.stateStore<{ step: number }>("drain");
    const audit = db.store<{ at: number; message: string }>("logs", {
        timestamp: (record) => record.at,
    });
    const largeLog = audit.append({ at: Date.now(), message: "x".repeat(300 * 1024) });
    const put1 = store.put("a", { step: 1 });
    const put2 = store.put("b", { step: 2 });
    const del1 = store.delete("a");
    const closing = db.close();
    await Promise.all([largeLog, put1, put2, del1, closing]);

    const reopened = new AuditDatabase(file, { maxBytes: 8 * MIB, retentionDays: 7 });
    t.after(async () => await reopened.close());
    assert.equal(await reopened.stateStore("drain").get("a"), undefined);
    assert.deepEqual(await reopened.stateStore("drain").get("b"), { step: 2 });
});

test("ToolCallHistory requests only the unfiltered limited history window", async () => {
    const instanceName = asInstanceName("bounded-history");
    const record = makeToolRecord(instanceName, { callId: "call-tail", source: "cli" });
    let requestedLimit = 0;
    const { history } = makeHistory("bounded-history", {
        readQuery(query = {}) {
            requestedLimit = query.limit ?? 0;
            return [record];
        },
    });
    assert.deepEqual(await history.read({ limit: 200 }), [record]);
    assert.equal(requestedLimit, 200);
});

test("ToolCallHistory persists post-execution failure metadata", async () => {
    const { history, records } = makeHistory("publication-failure-history");
    await history.started(
        "call-publication-failure",
        "bash_run",
        "{}",
        { source: "mcp" },
        "2026-09-22T00:00:00.000Z",
    );
    await history.failed(
        "call-publication-failure",
        "core.providerFailed",
        "2026-09-22T00:00:01.000Z",
        {
            executionCompleted: true,
            failureStage: "outboundHook",
        },
    );
    assert.equal(records.length, 1);
    assert.equal(records[0]?.status, "failed");
    assert.equal(records[0]?.executionCompleted, true);
    assert.equal(records[0]?.failureStage, "outboundHook");
});

test("ToolCallHistory persists the originating Extension without fabricating a Context", async () => {
    const { history, records } = makeHistory("extension-audit");
    await history.started(
        "scan-1",
        "file_read",
        "{}",
        { extensionId: "comment", source: "extension", workspace: "/repo" },
        "2026-10-18T00:00:00.000Z",
    );
    await history.completed("scan-1", "2026-10-18T00:00:01.000Z");
    assert.equal(records[0]?.extensionId, "comment");
    assert.equal(records[0]?.ctxId, undefined);
});

test("ToolCallHistory keeps active calls when bounded history is already full", async () => {
    const instanceName = asInstanceName("active-first-history");
    const persisted = ["old", "new"].map((callId, index) =>
        makeToolRecord(instanceName, { callId, startedAt: `2026-09-01T00:00:0${index}.000Z` }),
    );
    const { history } = makeHistory("active-first-history", {
        readQuery(query = {}) {
            assert.equal(query.limit, 2);
            return persisted;
        },
    });
    await history.started(
        "active",
        "bash_run",
        "{}",
        { source: "mcp" },
        "2026-09-01T00:00:02.000Z",
    );
    assert.deepEqual(
        (await history.read({ limit: 2 })).map((record) => record.callId),
        ["new", "active"],
    );
});

test("ToolCallHistory pushes filtered limited history into storage", async () => {
    const instanceName = asInstanceName("filtered-history");
    const record = makeToolRecord(instanceName, {
        callId: "call-filtered",
        ctxId: "ctx-filtered",
        workspace: "/repo/filtered",
    });
    let storageQuery: unknown;
    const { history } = makeHistory("filtered-history", {
        readQuery(query) {
            storageQuery = query;
            return [record];
        },
    });
    const filter = { ctxId: "ctx-filtered", limit: 64, workspace: "/repo/filtered" };
    assert.deepEqual(await history.read(filter), [record]);
    assert.deepEqual(storageQuery, filter);
});

test("ToolCallHistory keeps cursor pagination bounded while merging active calls", async () => {
    const instanceName = asInstanceName("cursor-history");
    const persisted = makeToolRecord(instanceName, {
        callId: "persisted-2",
        ctxId: "ctx-cursor",
        startedAt: "2026-09-01T00:00:02.000Z",
    });
    const queries: Array<ToolCallQuery | undefined> = [];
    const pages = [[{ ...persisted, callId: "persisted-1" }], [persisted]];
    const { history } = makeHistory("cursor-history", {
        hasCall: (callId) => callId === "persisted-1",
        readQuery(query) {
            queries.push(query);
            return pages.shift()!;
        },
    });
    await history.started(
        "active-1",
        "bash_run",
        "{}",
        { ctxId: "ctx-cursor", source: "mcp" },
        "2026-09-01T00:00:03.000Z",
    );
    assert.deepEqual(
        (await history.read({ after: "persisted-1", ctxId: "ctx-cursor", limit: 2 })).map(
            (r) => r.callId,
        ),
        ["persisted-2", "active-1"],
    );
    assert.deepEqual(queries, [
        {
            callIds: ["persisted-1"],
            ctxId: "ctx-cursor",
            includeInput: false,
            includeOutput: false,
            limit: 1,
        },
        { after: "persisted-1", ctxId: "ctx-cursor", limit: 2 },
    ]);
});

test("ToolCallHistory can exclude the detached wait owner from Context activity", async () => {
    const { history } = makeHistory("active-context-exclusion");
    await history.started(
        "call-wait-owner",
        "bash_run",
        "{}",
        { ctxId: "ctx-active", source: "mcp" },
        "2026-09-01T00:00:00.000Z",
    );
    assert.equal(history.hasActiveForContext("ctx-active"), true);
    assert.equal(history.hasActiveForContext("ctx-active", "call-wait-owner"), false);
    await history.started(
        "call-concurrent",
        "file_read",
        "{}",
        { ctxId: "ctx-active", source: "mcp" },
        "2026-09-01T00:00:01.000Z",
    );
    assert.equal(history.hasActiveForContext("ctx-active", "call-wait-owner"), true);
});

test("AuditDatabase queries bounded tool-call history and failure summaries without materializing all records", async (t) => {
    const { db } = await setupDb(t, "sqlite-tool-query", { now: () => SEP_NOW });
    const instanceName = asInstanceName("sqlite-tool-query");
    const store = db.toolCallStore({
        timestamp: (record) => record.completedAt ?? record.startedAt,
    });
    const records: ToolCallRecord[] = [
        makeToolRecord(instanceName, {
            callId: "ctx-a-old",
            completedAt: "2026-08-31T13:00:00.000Z",
            ctxId: "ctx-a",
            startedAt: "2026-08-31T12:59:00.000Z",
            status: "failed",
        }),
        makeToolRecord(instanceName, {
            callId: "ctx-b",
            completedAt: "2026-09-01T10:00:00.000Z",
            ctxId: "ctx-b",
            input: { command: "echo secret" },
            output: { text: "x".repeat(4_096) },
            startedAt: "2026-09-01T09:59:00.000Z",
            workspace: "/repo/b",
        }),
        makeToolRecord(instanceName, {
            callId: "ctx-a-latest",
            completedAt: "2026-09-01T11:00:00.000Z",
            ctxId: "ctx-a",
            startedAt: "2026-09-01T10:59:00.000Z",
            status: "queueTimeout",
            workspace: "/repo/a",
        }),
        makeToolRecord(instanceName, {
            callId: "extension-call",
            completedAt: "2026-09-01T11:30:00.000Z",
            ctxId: "ctx-extension",
            source: "extension",
            startedAt: "2026-09-01T11:29:00.000Z",
            toolName: "file_read",
        }),
    ];
    for (const record of records) await store.append(record);

    const ids = async (query: ToolCallQuery) => (await store.readQuery(query)).map((r) => r.callId);
    assert.deepEqual(await ids({ ctxId: "ctx-a", limit: 1 }), ["ctx-a-latest"]);
    assert.deepEqual(await ids({ source: "mcp", status: "completed", toolName: "bash_run" }), [
        "ctx-b",
    ]);
    assert.deepEqual(await ids({ source: "extension" }), ["extension-call"]);
    assert.deepEqual(await ids({ workspace: "/repo/b" }), ["ctx-b"]);
    const compact = await store.readQuery({
        includeInput: false,
        includeOutput: false,
        limit: 10,
        maxBytes: 1024,
    });
    const ctxB = compact.find((record) => record.callId === "ctx-b");
    assert.ok(ctxB);
    assert.equal(ctxB.input, undefined);
    assert.equal(ctxB.output, undefined);
    assert.equal(Buffer.byteLength(JSON.stringify(compact), "utf8") <= 1024, true);
    assert.deepEqual(await store.readFailureSummary(SEP_NOW - 24 * 60 * 60 * 1_000, SEP_NOW), {
        count: 2,
        latest: records[2],
    });
    assert.deepEqual(await ids({ after: "ctx-a-old", limit: 1 }), ["ctx-b"]);
    assert.deepEqual(await ids({ before: "ctx-a-latest", limit: 1 }), ["ctx-b"]);
    assert.deepEqual(
        await ids({ after: "ctx-a-old", before: "ctx-a-latest", status: "completed" }),
        ["ctx-b"],
    );
    assert.deepEqual(await store.readQuery({ after: "missing", limit: 1 }), []);
});

test("AuditDatabase ignores legacy JSONL files", async (t) => {
    const { root, db, open, simpleStore } = await setupDb(t, "sqlite-migrate");
    const legacyFile = join(root, "logs.jsonl");
    await writeFile(
        legacyFile,
        `${JSON.stringify({ at: "2026-07-15T00:00:00.000Z", value: "legacy" })}\n`,
        "utf8",
    );
    const store = simpleStore();
    await access(legacyFile);
    assert.deepEqual(store.readAll(), []);
    await store.append({ at: "2026-07-15T00:00:01.000Z", value: "current" });
    assert.deepEqual(store.readAll(), [{ at: "2026-07-15T00:00:01.000Z", value: "current" }]);
    db.close();
    assert.deepEqual(await simpleStore(open()).readAll(), [
        { at: "2026-07-15T00:00:01.000Z", value: "current" },
    ]);
    await access(legacyFile);
});

test("AuditDatabase filters expired rows on read and evicts oldest rows above maxBytes", async (t) => {
    let now = DEFAULT_NOW;
    const { db, simpleStore } = await setupDb(t, "sqlite-cleanup", {
        now: () => now,
        retentionDays: 7,
    });
    const store = simpleStore();
    await store.append({ at: "2026-07-01T00:00:00.000Z", value: "expired" });
    await store.append({ at: "2026-07-15T00:00:00.000Z", value: "current" });
    assert.deepEqual(
        (await store.readAll()).map((record) => record.value),
        ["current"],
    );
    const large = "x".repeat(6 * MIB);
    for (const [sec, tag] of [
        [1, "first"],
        [2, "second"],
        [3, "third"],
    ] as const) {
        await store.append({ at: `2026-07-15T00:00:0${sec}.000Z`, value: `${tag}-${large}` });
    }
    const retained = await store.readAll();
    assert.equal(
        retained.some((record) => record.value.startsWith("first-")),
        false,
    );
    assert.equal(retained.at(-1)?.value.startsWith("third-"), true);
    assert.equal(db.stats().payloadBytes <= 16 * MIB, true);
    assert.equal(db.stats().fileBytes <= 16 * MIB, true);
    now += 8 * 24 * 60 * 60 * 1000;
    assert.deepEqual(await store.readAll(), []);
});

test("InstanceEventBuffer replays from fromSeq and reports stream.gap", async () => {
    const buffer = new InstanceEventBuffer(asInstanceName("task-5-events"), 2);
    await buffer.append({ at: "2026-07-07T00:00:00.000Z", type: "instance.started" });
    await buffer.append({ at: "2026-07-07T00:00:01.000Z", type: "instance.statusChanged" });
    await buffer.append({ at: "2026-07-07T00:00:02.000Z", type: "toolCall.completed" });
    const replay = buffer.readFrom(2);
    assert.equal(replay.kind, "events");
    assert.deepEqual(
        replay.events.map((event) => event.seq),
        [2, 3],
    );
    assert.equal(replay.lastSeq, 3);
    const gap = buffer.readFrom(1);
    assert.equal(gap.kind, "gap");
    assert.equal(gap.code, STREAM_GAP_CODE);
    assert.equal(gap.nextSeq, 2);
});

test("Core Instance replay rejects cursors from a newer sequence generation", async () => {
    const name = asInstanceName("restarted");
    const buffer = new InstanceEventBuffer(name, 4);
    await buffer.append({ at: "2026-01-01T00:00:00Z", type: "instance.started" });
    assert.equal(buffer.readFrom(10).kind, "gap");
    assert.equal(buffer.readFrom(2).kind, "events");
    const log = createInstanceEventLog(
        { api: { events: { readHighWater: () => 1, readFrom: () => [] } } } as never,
        name,
    );
    assert.equal(log.port.readFrom(10).kind, "gap");
    assert.equal(log.port.readFrom(2).kind, "events");
});

test("AuditEventStore trims the collection to the configured replay window", async (t) => {
    const now = Date.parse("2026-07-07T00:00:10.000Z");
    const { db, open } = await setupDb(t, "events-existing-window", { now: () => now });
    const instanceName = asInstanceName("events-existing-window");
    const originalStore = new AuditEventStore(db, 5);
    for (let seq = 1; seq <= 5; seq += 1) {
        await originalStore.append({
            at: `2026-07-07T00:00:0${seq}.000Z`,
            instanceName,
            seq,
            type: "instance.statusChanged",
        });
    }
    db.close();
    const boundedStore = new AuditEventStore(open(), 2);
    await boundedStore.append({
        at: "2026-07-07T00:00:06.000Z",
        instanceName,
        seq: 6,
        type: "instance.statusChanged",
    });
    assert.deepEqual(
        boundedStore.readTail(10).map((event) => event.seq),
        [5, 6],
    );
    assert.equal(boundedStore.readHighWater(), 6);
});

test("InstanceEventBuffer assigns sequences in append order", async () => {
    const buffer = new InstanceEventBuffer(asInstanceName("event-persist-failure"), 8);
    const appended = await Promise.all([
        buffer.append({ at: "2026-08-13T00:00:00.000Z", type: "instance.started" }),
        buffer.append({ at: "2026-08-13T00:00:01.000Z", type: "instance.statusChanged" }),
    ]);
    assert.deepEqual(
        appended.map((event) => event.seq),
        [1, 2],
    );
    assert.equal(buffer.lastSeq, 2);
});

test("InstanceEventBuffer retains only its bounded in-memory tail", async () => {
    const buffer = new InstanceEventBuffer(asInstanceName("event-tail-restore"), 4);
    for (let index = 0; index < 20; index += 1) {
        await buffer.append({
            at: `2026-08-13T00:00:${String(index).padStart(2, "0")}.000Z`,
            type: "instance.statusChanged",
        });
    }
    const appended = await buffer.append({
        at: "2026-08-13T00:01:00.000Z",
        type: "instance.statusChanged",
    });
    assert.equal(appended.seq, 21);
    const replay = buffer.readFrom(18);
    assert.equal(replay.kind, "events");
    assert.deepEqual(
        replay.events.map((event) => event.seq),
        [18, 19, 20, 21],
    );
});

test("LogStoreInstance pushes fromSeq and limit into sequenced storage", async () => {
    const instanceName = asInstanceName("log-range-read");
    const entries = makeLogEntries(instanceName);
    let range: [number, number | undefined] | undefined;
    const logs = new LogStoreInstance(instanceName, {
        async append() {},
        async readAll() {
            throw new Error("unbounded log read should not run");
        },
        async readFromSeq(fromSeq: number, limit?: number) {
            range = [fromSeq, limit];
            return entries.filter((entry) => entry.seq >= fromSeq).slice(0, limit);
        },
        readHighWater: async () => 5,
        readTail: async () => entries.slice(-1),
    } as never);
    assert.deepEqual(
        (await logs.read({ fromSeq: 3, limit: 2 })).map((entry) => entry.seq),
        [3, 4],
    );
    assert.deepEqual(range, [3, 2]);
});

test("LogStoreInstance reads the newest bounded window when no sequence cursor is supplied", async () => {
    const instanceName = asInstanceName("log-tail-read");
    const entries = makeLogEntries(instanceName);
    let tail: [number, number | undefined] | undefined;
    const logs = new LogStoreInstance(instanceName, {
        async append() {},
        readAll() {
            throw new Error("unbounded log read should not run");
        },
        readHighWater: () => 5,
        readTail(limit: number, maxDecodedBytes?: number) {
            tail = [limit, maxDecodedBytes];
            return entries.slice(-limit);
        },
    } as never);
    assert.deepEqual(
        (await logs.read({ limit: 2, maxDecodedBytes: 1234 })).map((entry) => entry.seq),
        [4, 5],
    );
    assert.deepEqual(tail, [2, 1234]);
});

test("LogStoreInstance serializes concurrent appends and commits sequence only after persistence", async () => {
    const persisted: InstanceLogEntry[] = [];
    let failFirst = true;
    const logs = new LogStoreInstance(asInstanceName("log-append-order"), {
        async append(record: InstanceLogEntry) {
            if (failFirst) {
                failFirst = false;
                throw new Error("audit unavailable");
            }
            persisted.push(record);
        },
        readAll: () => [],
        readHighWater: () => 0,
        readTail: () => [],
    } as never);
    const failed = logs.append("stdout", "failed", "2026-08-13T00:00:00.000Z");
    const second = logs.append("stdout", "second", "2026-08-13T00:00:01.000Z");
    const third = logs.append("stderr", "third", "2026-08-13T00:00:02.000Z");
    await assert.rejects(failed, /audit unavailable/u);
    assert.deepEqual(
        (await Promise.all([second, third])).map((entry) => entry.seq),
        [1, 2],
    );
    assert.deepEqual(
        persisted.map((entry) => entry.seq),
        [1, 2],
    );
});

test("LogStoreInstance and ToolCallHistory write and query per-instance records", async (t) => {
    const root = await createTestTempDirectory("storage");
    const instanceName = asInstanceName("task-5-storage");
    const paths = new InstancePaths(instanceName, root);
    const database = new AuditDatabase(paths.auditDatabaseFile, {
        maxBytes: 16 * MIB,
        now: () => Date.parse("2026-07-07T00:00:10.000Z"),
        retentionDays: 30,
    });
    t.after(async () => {
        database.close();
        await rm(root, { recursive: true, force: true });
    });
    const logStore = new LogStoreInstance(
        instanceName,
        database.store<InstanceLogEntry>("logs", {
            sequence: (record) => record.seq,
            timestamp: (record) => record.at,
        }),
    );
    const history = new ToolCallHistory(
        instanceName,
        database.toolCallStore({ timestamp: (record) => record.completedAt ?? record.startedAt }),
    );
    const wideLogContext = {
        callId: "call-1",
        requestId: "request-1",
        ctxId: "context-1",
        inputSummary: "must-not-persist",
        source: "mcp",
        toolName: "bash_run",
        workspace: "/duplicate/workspace",
    } as const;
    const logEntry = await logStore.append(
        "stdout",
        "hello",
        "2026-07-07T00:00:00.000Z",
        wideLogContext,
    );
    assert.equal(logEntry.seq, 1);
    assert.equal(logEntry.callId, "call-1");
    assert.equal(logEntry.requestId, "request-1");
    assert.equal(logEntry.ctxId, "context-1");
    assert.equal(logEntry.source, "mcp");
    assert.equal(logEntry.toolName, "bash_run");
    assert.equal("inputSummary" in logEntry, false);
    assert.equal("workspace" in logEntry, false);
    assert.deepEqual(await logStore.read({ fromSeq: 1 }), [logEntry]);

    const patch =
        "*** Begin Patch\n*** Update File: src/example.ts\n" +
        "+line\n".repeat(120) +
        "*** End Patch";
    await history.started(
        "call-1",
        "bash_run",
        '{"command":"pwd"}',
        { source: "cli", workspace: "/projects/alpha" },
        "2026-07-07T00:00:01.000Z",
        "running",
        { input: patch },
    );
    await history.started(
        "call-2",
        "bash_run",
        '{"command":"ls"}',
        { source: "cli" },
        "2026-07-07T00:00:02.000Z",
    );
    assert.deepEqual(
        (await history.read({ status: "running" })).map((record) => ({
            callId: record.callId,
            workspace: record.workspace,
        })),
        [
            { callId: "call-1", workspace: "/projects/alpha" },
            { callId: "call-2", workspace: undefined },
        ],
    );

    const completed = await history.completed("call-1", "2026-07-07T00:00:03.000Z", {
        exitCode: 0,
        output: { stdout: "ok" },
        stderrBytes: 0,
        stdoutBytes: 2,
        termination: "exited",
    });
    assert.equal(completed.status, "completed");
    assert.equal(completed.exitCode, 0);
    assert.equal(completed.stdoutBytes, 2);
    assert.equal(completed.termination, "exited");
    assert.equal(completed.inputSummary, '{"command":"pwd"}');
    assert.equal((completed.input as { input?: unknown } | undefined)?.input, patch);
    assert.deepEqual(completed.output, { stdout: "ok" });
    assert.equal(completed.source, "cli");
    assert.equal(completed.workspace, "/projects/alpha");

    const completedSecond = await history.completed("call-2", "2026-07-07T00:00:03.500Z", {
        exitCode: 0,
        stderrBytes: 0,
        stdoutBytes: 3,
        termination: "exited",
    });
    assert.equal(completedSecond.status, "completed");
    await history.started(
        "call-3",
        "bash_run",
        '{"command":"false"}',
        { requestId: "req-3", source: "mcp" },
        "2026-07-07T00:00:04.000Z",
    );
    const failed = await history.failed(
        "call-3",
        "worker.command_failed",
        "2026-07-07T00:00:05.000Z",
        {
            exitCode: 1,
            output: { stderr: "fail" },
            stderrBytes: 4,
            stdoutBytes: 0,
            termination: "exited",
        },
    );
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, "worker.command_failed");
    assert.equal(failed.requestId, "req-3");
    assert.equal(failed.source, "mcp");
    assert.equal(failed.stderrBytes, 4);
    assert.deepEqual(failed.output, { stderr: "fail" });

    const callIds = async (query?: ToolCallQuery) =>
        (await history.read(query)).map((r) => r.callId);
    assert.deepEqual(await callIds(), ["call-1", "call-2", "call-3"]);
    assert.deepEqual(await callIds({ limit: 1 }), ["call-3"]);
    assert.deepEqual(await callIds({ after: "call-1" }), ["call-2", "call-3"]);
    assert.deepEqual(await callIds({ before: "call-3", limit: 1 }), ["call-2"]);
    assert.deepEqual(await callIds({ source: "mcp" }), ["call-3"]);
    assert.deepEqual(await callIds({ status: "completed" }), ["call-1", "call-2"]);
    assert.deepEqual(await callIds({ toolName: "bash_run" }), ["call-1", "call-2", "call-3"]);
});
