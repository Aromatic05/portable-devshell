import assert from "node:assert/strict";
import test from "node:test";

import { fixture, post, sse, until } from "./ReverseNetworkRound6Fixture.ts";

const NAME = "reverse-test";

test("WSS reverse connection authenticates, handshakes, and a higher generation replaces the old channel", async (t) => {
    const f = await fixture(t, [NAME]);
    const token = await f.enroll();

    const first = f.connect(token, 1, { protocol: "v1" });
    await first.opened;
    await Promise.race([
        until(
            () => f.alpha.supervision.snapshot().ready === true,
            2_000,
            () =>
                JSON.stringify({
                    snapshot: f.alpha.supervision.snapshot(),
                    methods: first.methods,
                    errors: first.errors,
                }),
        ),
        first.closed.then(({ code, reason }) => {
            throw new Error(`First reverse websocket closed during handshake: ${code} ${reason}`);
        }),
    ]);
    assert.equal(f.alpha.supervision.snapshot().reverse?.transport, "wss");
    assert.equal(f.alpha.supervision.snapshot().reverse?.generation, 1);

    const second = f.connect(token, 2, { protocol: "v2" });
    await second.opened;
    await until(
        () =>
            f.alpha.supervision.snapshot().reverse?.generation === 2 &&
            f.alpha.supervision.snapshot().ready === true,
        2_000,
        () => JSON.stringify(f.alpha.supervision.snapshot()),
    );
    await first.closed;
    assert.equal(f.alpha.supervision.snapshot().reverse?.transport, "wss");
    assert.ok(second.acks.length > 0, "WSS v2 replies must receive frame ACKs");

    const rotated = await f.credentials.rotateDeviceToken(NAME);
    assert.notEqual(rotated.deviceToken, token);
    assert.equal(await f.store.authenticate(NAME, token), false);
    assert.equal(await f.store.authenticate(NAME, rotated.deviceToken), true);
    await second.closed;
    await until(
        () => f.alpha.supervision.snapshot().reverse?.availability === "offline",
        2_000,
        () => JSON.stringify(f.alpha.supervision.snapshot()),
    );

    // A new Device Code retains its predecessor until authentication,
    // permitting a replacement Worker to restart generation 2 at 1.
    const replacement = await f.enroll();
    const restarted = f.connect(replacement, 1, { protocol: "v2" });
    await restarted.opened;
    await until(
        () =>
            f.alpha.supervision.snapshot().reverse?.generation === 1 &&
            f.alpha.supervision.snapshot().ready === true,
        2_000,
        () =>
            JSON.stringify({
                snapshot: f.alpha.supervision.snapshot(),
                methods: restarted.methods,
                errors: restarted.errors,
            }),
    );
    // DSR2:ready is sent only after the predecessor is atomically revoked.
    await restarted.ready;
    assert.equal(await f.store.authenticate(NAME, rotated.deviceToken), false);
    f.connections.disconnect(NAME);
    await restarted.closed;
});

test("SSE plus POST fallback completes RPC handshake and deduplicates repeated upstream frames", async (t) => {
    const f = await fixture(t, [NAME]);
    const token = await f.enroll();
    const stream = await sse(
        t,
        f.base,
        token,
        1,
        async (frames) => {
            const [{ seq }] = frames as [{ seq: number; frame: string }];
            const upload = async () => {
                const res = await post(f.base, token, 1, frames, NAME);
                assert.equal(res.status, 200);
                assert.deepEqual(await res.json(), { acceptedThrough: seq, generation: 1 });
            };
            await upload();
            if (seq === 1) await upload();
        },
        0,
        { splitFrames: false },
        NAME,
    );
    await until(
        () => stream.methods.length >= 3 && f.alpha.supervision.snapshot().ready === true,
        2_000,
        () => JSON.stringify({ methods: stream.methods, snapshot: f.alpha.supervision.snapshot() }),
    );
    assert.deepEqual(stream.methods, ["worker.ping", "worker.handshake", "tools.list"]);
    assert.equal(f.alpha.supervision.snapshot().reverse?.transport, "sse");
    await stream.cancel();
    stream.finish();
    await until(
        () => f.alpha.supervision.snapshot().reverse?.availability === "offline",
        2_000,
        () => JSON.stringify(f.alpha.supervision.snapshot()),
    );
});
