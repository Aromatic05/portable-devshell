import assert from "node:assert/strict";
import test from "node:test";

import {
    KeyedMutex,
    KeyedReadWriteLock,
} from "../../../src/context/service/KeyedLock.ts";

test("KeyedMutex serializes operations per key, runs distinct keys concurrently, and recovers after rejection", async () => {
    const mutex = new KeyedMutex();
    const trace: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
    });

    const first = mutex.run("k1", async () => {
        trace.push("k1-first-start");
        await firstGate;
        trace.push("k1-first-end");
        throw new Error("boom");
    });
    const second = mutex.run("k1", async () => {
        trace.push("k1-second");
        return 42;
    });
    const other = mutex.run("k2", async () => {
        trace.push("k2-concurrent");
        return "ok";
    });

    assert.equal(await other, "ok");
    assert.deepEqual(trace, ["k1-first-start", "k2-concurrent"]);

    releaseFirst();
    await assert.rejects(first, /boom/u);
    assert.equal(await second, 42);
    assert.deepEqual(trace, [
        "k1-first-start",
        "k2-concurrent",
        "k1-first-end",
        "k1-second",
    ]);
});

test("KeyedReadWriteLock allows concurrent readers, enforces exclusive writers, and prevents writer starvation", async () => {
    const lock = new KeyedReadWriteLock();
    const trace: string[] = [];

    let releaseReader1!: () => void;
    let releaseReader2!: () => void;
    let releaseWriter!: () => void;
    const reader1Gate = new Promise<void>((resolve) => {
        releaseReader1 = resolve;
    });
    const reader2Gate = new Promise<void>((resolve) => {
        releaseReader2 = resolve;
    });
    const writerGate = new Promise<void>((resolve) => {
        releaseWriter = resolve;
    });

    const r1 = lock.runShared("ctx-1", async () => {
        trace.push("r1-start");
        await reader1Gate;
        trace.push("r1-end");
    });
    const r2 = lock.runShared("ctx-1", async () => {
        trace.push("r2-start");
        await reader2Gate;
        trace.push("r2-end");
    });
    const w1 = lock.runExclusive("ctx-1", async () => {
        trace.push("w1-start");
        await writerGate;
        trace.push("w1-end");
    });
    const r3 = lock.runShared("ctx-1", async () => {
        trace.push("r3-start");
    });
    const r4 = lock.runShared("ctx-1", async () => {
        trace.push("r4-start");
    });

    await Promise.resolve();
    assert.deepEqual(trace, ["r1-start", "r2-start"]);

    releaseReader1();
    await r1;
    assert.deepEqual(trace, ["r1-start", "r2-start", "r1-end"]);

    releaseReader2();
    await r2;
    await Promise.resolve();
    assert.deepEqual(trace, ["r1-start", "r2-start", "r1-end", "r2-end", "w1-start"]);

    releaseWriter();
    await Promise.all([w1, r3, r4]);
    assert.deepEqual(trace, [
        "r1-start",
        "r2-start",
        "r1-end",
        "r2-end",
        "w1-start",
        "w1-end",
        "r3-start",
        "r4-start",
    ]);
});
