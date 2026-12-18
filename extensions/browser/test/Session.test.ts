import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionWorkerProcess } from "@portable-devshell/extension/worker";
import { BrowserSession, type BrowserRequestEvent } from "../src/Session.js";
import {
    WireDecoder,
    WireKind,
    decodeFrame,
    decodeMessage,
    encodeFrame,
    encodeMessage,
} from "../src/Wire.js";

interface Deferred<T = void> {
    promise: Promise<T>;
    resolve(value: T): void;
    reject(reason: unknown): void;
}

function deferred<T = void>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

class MockWorkerProcess implements ExtensionWorkerProcess {
    readonly #incoming: (Uint8Array | undefined)[] = [];
    readonly #readWaiters: ((chunk: Uint8Array | undefined) => void)[] = [];
    readonly #writeDecoder = new WireDecoder();
    readonly sent: { id: number; op: string; args: unknown }[] = [];
    #closed = false;
    onWrite?: (message: { id: number; op: string; args: unknown }) => void;

    push(bytes: Uint8Array): void {
        if (this.#closed) return;
        const waiter = this.#readWaiters.shift();
        if (waiter) waiter(bytes);
        else this.#incoming.push(bytes);
    }

    pushMessage(value: unknown): void {
        this.push(encodeMessage(value));
    }

    pushFrame(width: number, height: number, jpeg: Uint8Array): void {
        this.push(encodeFrame(width, height, jpeg));
    }

    async read(): Promise<Uint8Array | undefined> {
        if (this.#incoming.length > 0) return this.#incoming.shift();
        if (this.#closed) return undefined;
        return new Promise<Uint8Array | undefined>((resolve) => {
            this.#readWaiters.push(resolve);
        });
    }

    async write(bytes: Uint8Array): Promise<void> {
        if (this.#closed) throw new Error("Process stdin is closed.");
        for (const record of this.#writeDecoder.push(bytes)) {
            const message = decodeMessage(record) as { id: number; op: string; args: unknown };
            this.sent.push(message);
            this.onWrite?.(message);
        }
    }

    async finish(): Promise<void> {}

    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        while (this.#readWaiters.length > 0) {
            this.#readWaiters.shift()!(undefined);
        }
    }
}

describe("BrowserSession", () => {
    it("decouples onRequest persistence from RPC reads and flushes cleanly on close", async () => {
        const proc = new MockWorkerProcess();
        const gate = deferred<void>();
        const started = deferred<void>();
        const persisted: BrowserRequestEvent[] = [];
        const failures: unknown[] = [];

        const session = new BrowserSession(
            proc,
            async (event) => {
                if (persisted.length === 0) {
                    started.resolve();
                    await gate.promise;
                }
                persisted.push(event);
            },
            (error) => failures.push(error),
        );

        proc.onWrite = (message) => {
            if (message.op === "state") {
                proc.pushMessage({ id: message.id, result: { ok: true } });
            } else if (message.op === "close") {
                proc.pushMessage({ id: message.id, result: null });
            }
        };

        proc.pushMessage({
            event: "request",
            method: "GET",
            url: "https://example.test/1",
            status: 200,
        });
        proc.pushMessage({
            event: "request",
            method: "GET",
            url: "https://example.test/2",
            status: 204,
        });
        await started.promise;

        // RPC must resolve immediately even though onRequest #1 is still blocked on gate.
        const state = await session.request("state", null, { timeoutMs: 500 });
        assert.deepEqual(state, { ok: true });
        assert.equal(persisted.length, 0);

        const closing = session.close();
        gate.resolve();
        await closing;

        assert.deepEqual(persisted, [
            { method: "GET", url: "https://example.test/1", status: 200 },
            { method: "GET", url: "https://example.test/2", status: 204 },
        ]);
        assert.deepEqual(failures, []);
    });

    it("drops oldest queued request events when queue overflows", async () => {
        const proc = new MockWorkerProcess();
        const gate = deferred<void>();
        const firstEntered = deferred<void>();
        const persisted: string[] = [];

        const session = new BrowserSession(
            proc,
            async (event) => {
                if (event.url.endsWith("/1")) {
                    firstEntered.resolve();
                    await gate.promise;
                }
                persisted.push(event.url);
            },
            () => {},
            { maxQueuedRequests: 3 },
        );
        proc.onWrite = (message) => {
            if (message.op === "ping") proc.pushMessage({ id: message.id, result: "pong" });
            else if (message.op === "close") proc.pushMessage({ id: message.id, result: null });
        };

        // Event 1 begins draining immediately and blocks; events 2..7 overflow a 3-slot queue -> keep 5, 6, 7.
        for (let i = 1; i <= 7; i++) {
            proc.pushMessage({
                event: "request",
                method: "GET",
                url: `https://example.test/${i}`,
                status: 200,
            });
            if (i === 1) await firstEntered.promise;
        }
        // Wait until #read() has consumed all 7 request events while event 1 is still blocked on gate.
        assert.equal(await session.request("ping"), "pong");

        const closing = session.close();
        gate.resolve();
        await closing;

        assert.deepEqual(persisted, [
            "https://example.test/1",
            "https://example.test/5",
            "https://example.test/6",
            "https://example.test/7",
        ]);
    });

    it("skips retaining frames when no viewers are attached", async () => {
        const proc = new MockWorkerProcess();
        const session = new BrowserSession(
            proc,
            async () => {},
            () => {},
        );
        proc.onWrite = (message) => {
            if (message.op === "cast" || message.op === "close") {
                proc.pushMessage({ id: message.id, result: null });
            }
        };

        // Push a frame with 0 viewers attached.
        proc.pushFrame(100, 100, new Uint8Array([1, 2, 3]));
        await new Promise((resolve) => setTimeout(resolve, 10));

        const controller = new AbortController();
        const stream = session.frames(controller.signal);
        const nextPromise = stream.next();

        // Push a new frame once the viewer is attached.
        await new Promise((resolve) => setTimeout(resolve, 10));
        proc.pushFrame(320, 240, new Uint8Array([9, 8, 7]));

        const next = await nextPromise;
        assert.equal(next.done, false);
        const record = new WireDecoder().push(next.value)[0]!;
        assert.equal(record.kind, WireKind.frame);
        const frame = decodeFrame(record.data);
        assert.equal(frame.width, 320);
        assert.equal(frame.height, 240);
        assert.deepEqual([...frame.jpeg], [9, 8, 7]);

        controller.abort();
        await stream.return(undefined);
        await session.close();
    });

    it("times out hung requests and keeps subsequent requests working", async () => {
        const proc = new MockWorkerProcess();
        let hungId = 0;
        proc.onWrite = (message) => {
            if (message.op === "hung") {
                hungId = message.id;
            } else if (message.op === "ping") {
                proc.pushMessage({ id: message.id, result: "pong" });
            } else if (message.op === "close") {
                proc.pushMessage({ id: message.id, result: null });
            }
        };

        const session = new BrowserSession(
            proc,
            async () => {},
            () => {},
            { requestTimeoutMs: 40 },
        );
        await assert.rejects(
            session.request("hung"),
            /Browser request "hung" timed out after 40ms\./,
        );

        // A late reply for the timed-out request must be safely ignored.
        proc.pushMessage({ id: hungId, result: "too-late" });
        assert.equal(await session.request("ping"), "pong");
        await session.close();
    });

    it("cancels unsent and queued requests without claiming active actions were undone", async () => {
        const proc = new MockWorkerProcess();
        let queuedId = 0;
        let activeId = 0;
        const queuedSent = deferred<void>();
        const activeSent = deferred<void>();
        const activeCancel = deferred<void>();
        proc.onWrite = (message) => {
            if (message.op === "queued") {
                queuedId = message.id;
                queuedSent.resolve();
            } else if (message.op === "active") {
                activeId = message.id;
                activeSent.resolve();
            } else if (message.op === "cancel") {
                const id = (message.args as { id: number }).id;
                if (id === queuedId) {
                    proc.pushMessage({ id, error: "Browser request cancelled before execution." });
                } else if (id === activeId) {
                    activeCancel.resolve();
                }
            } else if (message.op === "ping") {
                proc.pushMessage({ id: message.id, result: "pong" });
            } else if (message.op === "close") {
                proc.pushMessage({ id: message.id, result: null });
            }
        };

        const session = new BrowserSession(
            proc,
            async () => {},
            () => {},
        );
        try {
            const local = new AbortController();
            const dropped = session.request("never-sent", null, { signal: local.signal });
            local.abort(new Error("cancelled locally"));
            await assert.rejects(dropped, /cancelled locally/);
            assert.equal(await session.request("ping"), "pong");
            assert.equal(
                proc.sent.some((m) => m.op === "never-sent"),
                false,
            );

            const queued = new AbortController();
            const pending = session.request("queued", null, { signal: queued.signal });
            await queuedSent.promise;
            queued.abort();
            await assert.rejects(pending, /cancelled before execution/);

            const active = new AbortController();
            const running = session.request("active", null, { signal: active.signal });
            await activeSent.promise;
            active.abort();
            await activeCancel.promise;
            proc.pushMessage({ id: activeId, result: "completed" });
            assert.equal(await running, "completed");
        } finally {
            await session.close();
        }
    });

    it("preserves original error when cast(true) fails without sending cast(false)", async () => {
        const proc = new MockWorkerProcess();
        const castCalls: unknown[] = [];
        proc.onWrite = (message) => {
            if (message.op === "cast") {
                castCalls.push(message.args);
                proc.pushMessage({
                    id: message.id,
                    error: message.args === true ? "cast start failed" : "cast stop failed",
                });
            } else if (message.op === "close") {
                proc.pushMessage({ id: message.id, result: null });
            }
        };

        const session = new BrowserSession(
            proc,
            async () => {},
            () => {},
        );
        const controller = new AbortController();
        const stream = session.frames(controller.signal);

        await assert.rejects(stream.next(), /cast start failed/);
        assert.deepEqual(castCalls, [true]);

        await session.close();
    });

    it("guards cast(false) cleanup errors so consumer errors are not masked", async () => {
        const proc = new MockWorkerProcess();
        const castCalls: unknown[] = [];
        proc.onWrite = (message) => {
            if (message.op === "cast") {
                castCalls.push(message.args);
                if (message.args === true) {
                    proc.pushMessage({ id: message.id, result: null });
                    proc.pushFrame(200, 150, new Uint8Array([1, 2, 3]));
                } else {
                    proc.pushMessage({ id: message.id, error: "cast stop failed" });
                }
            } else if (message.op === "close") {
                proc.pushMessage({ id: message.id, result: null });
            }
        };

        const session = new BrowserSession(
            proc,
            async () => {},
            () => {},
        );
        const controller = new AbortController();
        const stream = session.frames(controller.signal);

        const first = await stream.next();
        assert.equal(first.done, false);

        await assert.rejects(stream.throw(new Error("consumer exploded")), /consumer exploded/);
        assert.deepEqual(castCalls, [true, false]);

        await session.close();
    });

    it("exits frames() immediately on abort during pending cast(true) and sends cast(false) once it settles", async () => {
        const proc = new MockWorkerProcess();
        const castStart = deferred<number>(),
            castStop = deferred<void>();
        const castCalls: unknown[] = [];
        proc.onWrite = (m) => {
            if (m.op === "cast") {
                castCalls.push(m.args);
                if (m.args === true) castStart.resolve(m.id);
                else {
                    proc.pushMessage({ id: m.id, result: null });
                    castStop.resolve();
                }
            } else if (m.op === "close") proc.pushMessage({ id: m.id, result: null });
        };
        const session = new BrowserSession(
            proc,
            async () => {},
            () => {},
        );
        const ac = new AbortController();
        const pending = session.frames(ac.signal).next();
        const castId = await castStart.promise;
        ac.abort();
        assert.equal((await pending).done, true);
        proc.pushMessage({ id: castId, result: null });
        await castStop.promise;
        assert.deepEqual(castCalls, [true, false]);
        await session.close();
    });

    it("sends cast(false) and resets castActive when single viewer aborts right after cast(true) resolves", async () => {
        const proc = new MockWorkerProcess();
        const castStart = deferred<number>();
        const castStop = deferred<void>();
        const castCalls: unknown[] = [];
        let failNextCastStart = false;
        proc.onWrite = (m) => {
            if (m.op === "cast") {
                castCalls.push(m.args);
                if (m.args === true) {
                    if (failNextCastStart) {
                        proc.pushMessage({ id: m.id, error: "cast start failed" });
                    } else {
                        castStart.resolve(m.id);
                    }
                } else {
                    proc.pushMessage({ id: m.id, result: null });
                    castStop.resolve();
                }
            } else if (m.op === "close") {
                proc.pushMessage({ id: m.id, result: null });
            }
        };
        const session = new BrowserSession(
            proc,
            async () => {},
            () => {},
        );
        const ac = new AbortController();
        const stream = session.frames(ac.signal);
        const pending = stream.next();
        const castId = await castStart.promise;

        // Resolve cast(true), flush microtasks so #castActive becomes true before frames() resumes, then abort.
        proc.pushMessage({ id: castId, result: null });
        await Promise.resolve();
        await Promise.resolve();
        ac.abort();

        assert.equal((await pending).done, true);
        await castStop.promise;
        assert.deepEqual(castCalls, [true, false]);

        // Verify #castActive returned to false: a subsequent failing cast(true) must NOT send cast(false).
        failNextCastStart = true;
        await assert.rejects(
            session.frames(new AbortController().signal).next(),
            /cast start failed/,
        );
        assert.deepEqual(castCalls, [true, false, true]);
        await session.close();
    });

    it("sends cast(false) and resets castActive on two-viewer exit-order race", async () => {
        const proc = new MockWorkerProcess();
        const castCalls: unknown[] = [];
        let failNextCastStart = false;
        proc.onWrite = (m) => {
            if (m.op === "cast") {
                castCalls.push(m.args);
                if (m.args === true) {
                    if (failNextCastStart) {
                        proc.pushMessage({ id: m.id, error: "cast start failed" });
                    } else {
                        proc.pushMessage({ id: m.id, result: null });
                        proc.pushFrame(100, 100, new Uint8Array([1, 2, 3]));
                    }
                } else {
                    proc.pushMessage({ id: m.id, result: null });
                }
            } else if (m.op === "close") {
                proc.pushMessage({ id: m.id, result: null });
            }
        };
        const session = new BrowserSession(
            proc,
            async () => {},
            () => {},
        );
        const ac1 = new AbortController();
        const v1 = session.frames(ac1.signal);
        assert.equal((await v1.next()).done, false);

        // Attach viewer 2, exit viewer 1 while viewer 2 is still awaiting #awaitCast, then abort viewer 2.
        const ac2 = new AbortController();
        const v2 = session.frames(ac2.signal);
        const v2Next = v2.next();
        const v1Done = v1.return(undefined);
        ac2.abort();

        await v1Done;
        assert.equal((await v2Next).done, true);
        assert.deepEqual(castCalls, [true, false]);

        // Verify #castActive returned to false: a subsequent failing cast(true) must NOT send cast(false).
        failNextCastStart = true;
        await assert.rejects(
            session.frames(new AbortController().signal).next(),
            /cast start failed/,
        );
        assert.deepEqual(castCalls, [true, false, true]);
        await session.close();
    });
});
