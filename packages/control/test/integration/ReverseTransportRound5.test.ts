import assert from "node:assert/strict";
import test from "node:test";
import WebSocket from "ws";

import { ReverseCredentialStore } from "../../src/instance/reverse/credential/Store.ts";
import { createTestObjectRegistry } from "../support/ObjectRegistry.ts";
import { fixture, post, sse, until } from "./ReverseNetworkRound6Fixture.ts";

const NAME = "reverse-test";
const options = { timeout: 8_000 };
const assertValidWorkerMethods = (methods: readonly string[]) => {
    assert.ok(methods.includes("worker.ping"), "WSS must ping the admitted Worker");
    assert.ok(methods.includes("worker.handshake"), "WSS must complete an actual Worker handshake");
    assert.ok(
        methods.every((m) => ["worker.ping", "worker.handshake", "tools.list"].includes(m)),
        "WSS should not invoke unsupported Worker methods",
    );
};

test(
    "Round5 WSS READY is a credential commit barrier even when instance readiness is already visible",
    options,
    async (t) => {
        const f = await fixture(t, [NAME]);
        const oldToken = await f.enroll();
        const first = f.connect(oldToken, 17);
        await first.ready;
        const replacementToken = await f.enroll();
        f.store.blockedToken = replacementToken;
        const replacement = f.connect(replacementToken, 1);
        await f.store.entered.promise;
        await first.closed;
        assert.equal(f.alpha.supervision.snapshot().ready, true);
        assert.equal(f.alpha.supervision.snapshot().reverse?.generation, 1);
        assert.equal(replacement.acks.includes("DSR2:ready"), false);
        assert.equal(await f.store.authenticate(NAME, oldToken), true);
        assert.equal(await f.store.authenticate(NAME, replacementToken), true);
        f.store.release.resolve();
        await replacement.ready;
        assert.equal(await f.store.authenticate(NAME, oldToken), false);
        assert.equal(
            await new ReverseCredentialStore(createTestObjectRegistry(t, f.database)).authenticate(
                NAME,
                oldToken,
            ),
            false,
        );
        assert.equal(await f.store.authenticate(NAME, replacementToken), true);
        assertValidWorkerMethods(replacement.methods);
        assert.deepEqual(replacement.errors, []);
        const rejected = await post(f.base, oldToken, 1, [], NAME);
        assert.equal(rejected.status, 401);
        assert.equal(
            ((await rejected.json()) as { error: { code: string } }).error.code,
            "reverse.deviceTokenInvalid",
        );
    },
);

test(
    "Round5 failed WSS replacement retains predecessor ownership and permits lower generation retry",
    options,
    async (t) => {
        const f = await fixture(t, [NAME]);
        const oldToken = await f.enroll();
        const first = f.connect(oldToken, 30);
        await first.ready;
        const replacementToken = await f.enroll();
        const failed = f.connect(replacementToken, 1, { failHandshake: true });
        await failed.closed;
        assert.deepEqual(failed.methods, ["worker.ping", "worker.handshake"]);
        assert.equal(failed.acks.includes("DSR2:ready"), false);
        assert.equal(first.socket.readyState, WebSocket.OPEN);
        assert.equal(f.alpha.supervision.snapshot().ready, true);
        assert.equal(f.alpha.supervision.snapshot().reverse?.generation, 30);
        assert.equal(await f.store.authenticate(NAME, oldToken), true);
        assert.equal(await f.store.authenticate(NAME, replacementToken), true);
        const retry = f.connect(replacementToken, 1);
        await retry.ready;
        await first.closed;
        assert.equal(f.alpha.supervision.snapshot().reverse?.generation, 1);
        assert.equal(await f.store.authenticate(NAME, oldToken), false);
        assert.deepEqual(retry.errors, []);
    },
);

test(
    "Round5 WSS churn keeps current generation owned after predecessor close and rejects equal generations",
    options,
    async (t) => {
        const f = await fixture(t, [NAME]);
        const token = await f.enroll();
        let current = f.connect(token, 1);
        await current.ready;
        for (let generation = 2; generation <= 16; generation += 1) {
            const previous = current;
            current = f.connect(token, generation);
            await current.ready;
            await previous.closed;
            assert.equal(current.socket.readyState, WebSocket.OPEN);
            assert.equal(f.alpha.supervision.snapshot().ready, true);
            assert.equal(f.alpha.supervision.snapshot().reverse?.generation, generation);
            assertValidWorkerMethods(current.methods);
            assert.deepEqual(current.errors, []);
        }
        const stale = f.connect(token, 16);
        await stale.closed;
        assert.deepEqual(stale.methods, []);
        assert.equal(stale.acks.includes("DSR2:ready"), false);
        assert.equal(current.socket.readyState, WebSocket.OPEN);
        assert.equal(f.alpha.supervision.snapshot().reverse?.generation, 16);
        f.connections.disconnect(NAME);
        await current.closed;
        await until(
            () => f.alpha.supervision.snapshot().reverse?.availability === "offline",
            2_000,
        );
        // Supervision retains the generation watermark across disconnect; only a
        // newly enrolled credential authorizes restarting its counter.
        const rewind = f.connect(token, 1);
        await rewind.closed;
        assert.deepEqual(rewind.methods, []);
        assert.equal(rewind.acks.includes("DSR2:ready"), false);
        const newToken = await f.enroll();
        const restarted = f.connect(newToken, 1);
        await restarted.ready;
        assert.equal(f.alpha.supervision.snapshot().ready, true);
        assert.equal(f.alpha.supervision.snapshot().reverse?.generation, 1);
        assert.equal(await f.store.authenticate(NAME, token), false);
    },
);

test(
    "Round5 SSE concurrent duplicate POSTs survive gaps and cannot cross generation ownership",
    options,
    async (t) => {
        const f = await fixture(t, [NAME]);
        const predecessor = await f.enroll();
        const token = await f.enroll();
        f.store.blockedToken = token;
        const uploads: Promise<void>[] = [];
        let lastFrame = "";
        const stream = await sse(
            t,
            f.base,
            token,
            4,
            async (frames) => {
                const [{ seq, frame }] = frames as [{ seq: number; frame: string }];
                lastFrame = frame;
                const upload = (async () => {
                    // Both requests carry identical bytes; either order delivers once with same ACK.
                    const replies = await Promise.all([
                        post(f.base, token, 4, [{ seq, frame }], NAME),
                        post(f.base, token, 4, [{ seq, frame }], NAME),
                    ]);
                    for (const reply of replies) {
                        assert.equal(reply.status, 200);
                        assert.deepEqual(await reply.json(), {
                            acceptedThrough: seq,
                            generation: 4,
                        });
                    }
                })();
                uploads.push(upload);
                await upload;
            },
            0,
            { splitFrames: false },
            NAME,
        );
        await f.store.entered.promise;
        await stream.drain();
        await Promise.all(uploads);
        assert.ok(stream.sequence() >= 3, "handshake must send real upstream RPC replies");
        assert.deepEqual(stream.methods, ["worker.ping", "worker.handshake", "tools.list"]);
        assert.equal(await f.store.authenticate(NAME, predecessor), true);
        await stream.drain();
        await Promise.all(uploads);
        const acknowledged = stream.sequence();
        const gap = await post(
            f.base,
            token,
            4,
            [{ seq: acknowledged + 2, frame: lastFrame }],
            NAME,
        );
        assert.equal(gap.status, 400);
        assert.equal(
            ((await gap.json()) as { error: { message: string } }).error.message,
            `upstream sequence gap: expected ${acknowledged + 1}, received ${acknowledged + 2}`,
        );
        const mismatched = await post(f.base, token, 5, [], NAME, 4);
        assert.equal(mismatched.status, 409);
        assert.equal(
            ((await mismatched.json()) as { error: { code: string } }).error.code,
            "reverse.generationInvalid",
        );
        const wrongOwner = await post(f.base, token, 5, [], NAME, 5);
        assert.equal(wrongOwner.status, 409);
        assert.equal(
            ((await wrongOwner.json()) as { error: { code: string } }).error.code,
            "reverse.connectionSuperseded",
        );
        await stream.drain();
        await Promise.all(uploads);
        const replaySeq = stream.sequence();
        const replayFrame = lastFrame;
        const replay = await post(f.base, token, 4, [{ seq: replaySeq, frame: replayFrame }], NAME);
        assert.equal(replay.status, 200);
        const replayBody = (await replay.json()) as { acceptedThrough: number; generation: number };
        assert.equal(replayBody.generation, 4);
        assert.ok(
            replayBody.acceptedThrough >= replaySeq &&
                replayBody.acceptedThrough <= stream.sequence(),
        );
        f.store.release.resolve();
        await until(async () => !(await f.store.authenticate(NAME, predecessor)), 2_000);
        assert.equal(f.alpha.supervision.snapshot().reverse?.transport, "sse");
        const replacement = f.connect(token, 5);
        await replacement.ready;
        await stream.pumping;
        const retired = await post(
            f.base,
            token,
            4,
            [{ seq: replaySeq, frame: replayFrame }],
            NAME,
        );
        assert.equal(retired.status, 409);
        assert.equal(
            ((await retired.json()) as { error: { code: string } }).error.code,
            "reverse.connectionSuperseded",
        );
        assert.equal(f.alpha.supervision.snapshot().reverse?.generation, 5);
        assert.deepEqual(stream.errors, []);
    },
);
