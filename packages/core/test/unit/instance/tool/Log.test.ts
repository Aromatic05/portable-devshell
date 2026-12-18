import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { asInstanceName } from "@portable-devshell/shared";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";
import { AuditDatabase } from "../../../../src/audit/database/index.ts";
import type { InstanceLogEntry } from "../../../../src/audit/Api.ts";
import { LogStoreInstance } from "../../../../src/audit/log/index.ts";
import { WorkerInstanceToolLog } from "../../../../src/toolcall/execution/record/Log.ts";

test("WorkerInstanceToolLog chunks large streams without changing their content", async () => {
    const appended: Array<{
        context: unknown;
        message: string;
        stream: string;
    }> = [];
    const events: Array<{ data: unknown; type: string }> = [];
    const log = new WorkerInstanceToolLog({
        async appendEvent(type, data) {
            events.push({ data, type });
        },
        logStore: {
            async append(stream: string, message: string, _at: string, context: unknown) {
                appended.push({ context, message, stream });
                return {};
            },
        } as never,
    });
    const stdout = `${"A".repeat(256 * 1024 - 1)}😀${"B".repeat(512 * 1024)}`;

    const wideContext = {
        callId: "call-large-log",
        ctxId: "ctx-log",
        inputSummary: "duplicate input",
        requestId: "request-log",
        source: "mcp" as const,
        toolName: "bash_run",
        workspace: "/duplicate/workspace",
    };
    await log.append({ stderr: "", stdout }, wideContext);

    assert.equal(appended.length, 4);
    assert.equal(
        appended.every((entry) => entry.stream === "stdout"),
        true,
    );
    assert.equal(appended.map((entry) => entry.message).join(""), stdout);
    assert.equal(
        appended.every((entry) => Buffer.byteLength(entry.message, "utf8") <= 768 * 1024),
        true,
    );
    assert.deepEqual(appended[0]?.context, {
        callId: "call-large-log",
        ctxId: "ctx-log",
        requestId: "request-log",
        source: "mcp",
        toolName: "bash_run",
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, "log.appended");
    assert.equal((events[0]?.data as { bytes?: number }).bytes, Buffer.byteLength(stdout, "utf8"));
    const eventData = events[0]?.data as Record<string, unknown>;
    assert.equal("inputSummary" in eventData, false);
    assert.equal("workspace" in eventData, false);
});

test("WorkerInstanceToolLog keeps bounded reads below one MiB of decoded stream data", async () => {
    const root = await createTestTempDirectory("chunked-tool-log-");
    try {
        const database = new AuditDatabase(join(root, "audit.sqlite3"), {
            maxBytes: 32 * 1024 * 1024,
            retentionDays: 7,
        });
        const durable = database.store<InstanceLogEntry>("logs", {
            sequence: (record) => record.seq,
            timestamp: (record) => record.at,
        });
        const store = new LogStoreInstance(asInstanceName("alpha"), durable);
        const log = new WorkerInstanceToolLog({
            appendEvent: async () => undefined,
            logStore: store,
        });
        await log.append(
            { stderr: "", stdout: "A".repeat(2 * 1024 * 1024) },
            { callId: "call-bounded-log", source: "mcp", toolName: "bash_run" },
        );

        const bounded = await log.read({
            fromSeq: 1,
            limit: 100,
            maxDecodedBytes: 1024 * 1024,
        });
        assert.equal(bounded.length, 4);
        assert.equal(bounded.map((entry) => entry.message).join("").length, 1024 * 1024);
        database.close();
    } finally {
        await rm(root, { force: true, recursive: true });
    }
});

test("SQLite ToolCall log lookup restores compressed streams with Context isolation and paging", async () => {
    const root = await createTestTempDirectory("activity-call-logs-");
    const database = new AuditDatabase(join(root, "audit.sqlite3"), {
        maxBytes: 32 * 1024 * 1024,
        retentionDays: 7,
    });
    try {
        const store = new LogStoreInstance(
            asInstanceName("demo"),
            database.store<InstanceLogEntry>("logs", {
                sequence: (entry) => entry.seq,
                timestamp: (entry) => entry.at,
            }),
            (query) => database.readCallLogRecords(query),
        );
        const at = new Date().toISOString();
        const metadata = { source: "mcp" as const, toolName: "bash_run" };
        await store.append("stdout", "A".repeat(16 * 1024), at, {
            ...metadata,
            callId: "call-one",
            ctxId: "ctx-one",
        });
        await store.append("stdout", "foreign", at, {
            ...metadata,
            callId: "call-one",
            ctxId: "ctx-two",
        });
        await store.append("stderr", "warning", at, {
            ...metadata,
            callId: "call-one",
            ctxId: "ctx-one",
        });
        await store.append("stdout", "other call", at, {
            ...metadata,
            callId: "call-two",
            ctxId: "ctx-one",
        });

        const first = await store.read({ callId: "call-one", ctxId: "ctx-one", limit: 1 });
        assert.equal(first.length, 1);
        assert.equal(first[0]?.message, "A".repeat(16 * 1024));
        const second = await store.read({
            callId: "call-one",
            ctxId: "ctx-one",
            fromSeq: first[0]!.seq + 1,
            limit: 10,
        });
        assert.deepEqual(
            second.map((entry) => entry.message),
            ["warning"],
        );
        const foreign = await store.read({ callId: "call-one", ctxId: "ctx-two" });
        assert.deepEqual(
            foreign.map((entry) => entry.message),
            ["foreign"],
        );
        await assert.rejects(store.read({ callId: "call-one" }), /Context/u);
    } finally {
        await database.close();
        await rm(root, { force: true, recursive: true });
    }
});

test("日志按 UTF-8 字节限制分块且中文与 emoji 边界无损", async () => {
    const chunks: string[] = [];
    const log = new WorkerInstanceToolLog({
        appendEvent: async () => undefined,
        logStore: {
            append: async (_stream: string, text: string) => {
                chunks.push(text);
            },
        } as never,
    });
    const text = "中".repeat(87_381) + "😀" + "文".repeat(12_619);
    await log.append(
        { stdout: text, stderr: "错误😀" },
        { callId: "utf8", source: "mcp", toolName: "bash_run" },
    );
    assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= 256 * 1024));
    assert.equal(chunks.slice(0, -1).join(""), text);
    assert.equal(chunks.at(-1), "错误😀");
    assert.ok(chunks.every((chunk) => !chunk.includes("�") && !/[\uD800-\uDBFF]$/u.test(chunk)));
});
