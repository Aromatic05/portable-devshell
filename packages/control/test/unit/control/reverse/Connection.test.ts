import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { ReverseConnections } from "@portable-devshell/core";
import type { Channel } from "@portable-devshell/shared";

import { ReverseCredentials } from "../../../../src/instance/reverse/Credentials.ts";
import { ReverseCredentialStore } from "../../../../src/instance/reverse/credential/Store.ts";
import { createTestObjectRegistry } from "../../../support/ObjectRegistry.ts";
import {
    MemoryChannel,
    barrier,
    createMockReverseInstance,
    createMockSseChannel,
    hasCode,
    reverseIdentity,
} from "./ReverseUnitHarness.ts";

function setupConnections(
    t: TestContext,
    name = "remote-test",
    onAttach?: (channel: Channel, generation: number, signal: AbortSignal) => void | Promise<void>,
) {
    const mock = createMockReverseInstance(name, onAttach);
    const connections = new ReverseConnections({ instances: mock.lookup });
    t.after(() => connections.stop());
    const identity = (generation: number, credentialId?: string) =>
        reverseIdentity(mock.instance, generation, credentialId);
    const upload = (generation: number, seq: number, text: string, credentialId?: string) =>
        connections.acceptUpstream(identity(generation, credentialId), {
            generation,
            frames: [{ seq, frame: Buffer.from(text).toString("base64") }],
        });
    const createCredentials = (publicBaseUrl = "https://controller.example.test") => {
        const objectRegistry = createTestObjectRegistry(t);
        const credentials = new ReverseCredentials({
            credentialStore: new ReverseCredentialStore(objectRegistry),
            objectRegistry,
            instanceRegistry: mock.lookup,
            publicBaseUrl,
        });
        credentials.setDisconnectHandler((instance) => connections.disconnect(instance));
        return credentials;
    };
    return {
        ...mock,
        channel: () => createMockSseChannel(t),
        connections,
        createCredentials,
        identity,
        upload,
    };
}

test("reverse credentials own enrollment and token authentication", async (t) => {
    const f = setupConnections(t);
    const credentials = f.createCredentials("https://controller.example.test/base");

    const code = await credentials.createDeviceCode(f.instance.config.name);
    assert.equal(code.controllerUrl, "https://controller.example.test/base");
    const enrolled = await credentials.consumeDeviceCode(code.deviceCode);
    assert.equal(enrolled.instance, f.instance.config.name);
    assert.equal(
        await credentials.authenticate(f.instance.config.name, enrolled.deviceToken),
        f.instance,
    );
    await assert.rejects(
        credentials.authenticate(f.instance.config.name, "invalid-token"),
        (error: unknown) => hasCode(error, "reverse.deviceTokenInvalid"),
    );
});

test("core reverse transport owns connection generation replacement", async (t) => {
    const accepted: number[] = [];
    const f = setupConnections(t, "remote-test", (_ch, gen) => {
        accepted.push(gen);
    });

    const first = new MemoryChannel();
    await f.connections.activate(f.identity(1), "wss", first);
    assert.deepEqual(accepted, [1]);

    const duplicate = new MemoryChannel();
    await assert.rejects(f.connections.activate(f.identity(1), "wss", duplicate), (err: unknown) =>
        hasCode(err, "reverse.generationInvalid"),
    );
    assert.equal(duplicate.closed, true);

    const second = new MemoryChannel();
    await f.connections.activate(f.identity(2), "wss", second);
    assert.deepEqual(accepted, [1, 2]);
    f.connections.disconnect(f.instance.config.name);
    assert.equal(second.closed, true);
});

test("stalled WSS replacement does not steal active SSE upstream routing", async (t) => {
    const entered = barrier();
    const candidateGate = barrier();
    const f = setupConnections(t, "remote-test", async (_ch, gen) => {
        if (gen === 2) {
            entered.resolve();
            await candidateGate.promise;
        }
    });
    const old = f.channel();
    await f.connections.activate(f.identity(1), "sse", old.value);
    const incoming = new MemoryChannel();
    const replacement = f.connections.activate(f.identity(2), "wss", incoming);
    try {
        await entered.promise;
        assert.deepEqual(f.upload(1, 1, "still-live"), { acceptedThrough: 1, generation: 1 });
        assert.equal(old.value.closed, false);
    } finally {
        candidateGate.resolve();
    }
    await replacement;
    assert.equal(old.value.closed, true);
    assert.equal(incoming.closed, false);
});

test("credential rotation disconnects the active core transport", async (t) => {
    const f = setupConnections(t);
    const credentials = f.createCredentials();
    const code = await credentials.createDeviceCode(f.instance.config.name);
    const enrolled = await credentials.consumeDeviceCode(code.deviceCode);
    const channel = new MemoryChannel();
    await credentials.runAuthenticated(f.instance.config.name, enrolled.deviceToken, async () => {
        await f.connections.activate(f.identity(1), "wss", channel);
    });

    await credentials.rotateDeviceToken(f.instance.config.name);
    assert.equal(channel.closed, true);
});

test("re-enrollment only displaces the previous connection after replacement authenticates", async (t) => {
    const f = setupConnections(t);
    const credentials = f.createCredentials();
    const oldCred = await credentials.consumeDeviceCode(
        (await credentials.createDeviceCode(f.instance.config.name)).deviceCode,
    );
    const oldChannel = new MemoryChannel();
    await credentials.runAuthenticated(f.instance.config.name, oldCred.deviceToken, async () => {
        await f.connections.activate(f.identity(8), "wss", oldChannel);
    });
    const newCred = await credentials.consumeDeviceCode(
        (await credentials.createDeviceCode(f.instance.config.name)).deviceCode,
    );
    assert.equal(oldChannel.closed, false);
    await credentials.authenticate(f.instance.config.name, oldCred.deviceToken);
    const newChannel = new MemoryChannel();
    await credentials.runAuthenticated(
        f.instance.config.name,
        newCred.deviceToken,
        async (credentialReplacement) => {
            await f.connections.activate(f.identity(1), "wss", newChannel, {
                credentialReplacement,
            });
        },
    );
    assert.equal(oldChannel.closed, true);
    assert.equal(newChannel.closed, false);
    await assert.rejects(
        credentials.authenticate(f.instance.config.name, oldCred.deviceToken),
        (error: unknown) => hasCode(error, "reverse.deviceTokenInvalid"),
    );
});

test("failed reverse connection activation preserves the previous live channel", async (t) => {
    const f = setupConnections(t, "remote-test", (_ch, gen) => {
        if (gen === 2) throw new Error("injected failed handshake");
    });
    const oldChannel = new MemoryChannel();
    await f.connections.activate(f.identity(9), "wss", oldChannel);
    const failed = new MemoryChannel();
    await assert.rejects(
        f.connections.activate(f.identity(2), "wss", failed, { credentialReplacement: true }),
        /injected failed handshake/u,
    );
    assert.equal(failed.closed, true);
    assert.equal(oldChannel.closed, false);
    f.connections.disconnect(f.instance.config.name);
    assert.equal(oldChannel.closed, true);
});

test("a reverse attempt holding a retired instance descriptor is rejected before attach", async (t) => {
    let attachCount = 0;
    const f = setupConnections(t, "round4-reverse", () => {
        attachCount += 1;
    });
    const retired = createMockReverseInstance("round4-reverse", () => {
        attachCount += 1;
    }).instance;
    const candidate = new MemoryChannel();
    await assert.rejects(
        f.connections.activate(reverseIdentity(retired, 41), "wss", candidate),
        (error: unknown) => hasCode(error, "instance.conflict"),
    );
    assert.equal(candidate.closed, true);
    assert.equal(attachCount, 0);
});

test("a stopped reverse service closes and rejects queued activation candidates", async (t) => {
    const entered = barrier();
    const gate = barrier();
    const f = setupConnections(t, "round4-reverse", async (_ch, _gen, signal) => {
        entered.resolve();
        await Promise.race([
            gate.promise,
            new Promise<never>((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            }),
        ]);
    });
    const candidate = new MemoryChannel();
    const activation = f.connections.activate(f.identity(1), "wss", candidate);
    await entered.promise;
    f.connections.stop();
    gate.resolve();
    await assert.rejects(activation);
    assert.equal(candidate.closed, true);
});

test(
    "Round5 pending SSE candidate owns only its generation and failure preserves predecessor routing",
    { timeout: 5_000 },
    async (t) => {
        const entered = barrier();
        const release = barrier();
        t.after(() => release.resolve());
        const failure = new Error("Round5 candidate verification rejected");
        const f = setupConnections(t, "round5-owner", async (_ch, gen) => {
            if (gen === 2) {
                entered.resolve();
                await release.promise;
                throw failure;
            }
        });
        const first = f.channel();
        const candidate = f.channel();
        await f.connections.activate(f.identity(1), "sse", first.value);
        const activation = f.connections.activate(f.identity(2), "sse", candidate.value);
        const rejected = assert.rejects(activation, (error: unknown) => error === failure);
        await entered.promise;
        assert.deepEqual(f.upload(1, 1, "old owner"), { acceptedThrough: 1, generation: 1 });
        assert.deepEqual(f.upload(2, 1, "candidate reply"), { acceptedThrough: 1, generation: 2 });
        assert.deepEqual(first.received, ["old owner"]);
        assert.deepEqual(candidate.received, ["candidate reply"]);
        release.resolve();
        await rejected;
        assert.equal(candidate.value.closed, true);
        assert.equal(first.value.closed, false);
        assert.throws(() => f.upload(2, 2, "retired"), { code: "reverse.connectionSuperseded" });
        assert.deepEqual(f.upload(1, 2, "still owned"), { acceptedThrough: 2, generation: 1 });
        assert.deepEqual(first.received, ["old owner", "still owned"]);
        assert.deepEqual(f.leases(), { acquired: 6, released: 6 });
    },
);

test("Round5 SSE promotion isolates sequence counters and predecessor close cannot delete the new owner", async (t) => {
    const f = setupConnections(t, "round5-owner");
    const first = f.channel();
    const second = f.channel();
    await f.connections.activate(f.identity(7), "sse", first.value);
    f.upload(7, 1, "first");
    f.upload(7, 2, "second");
    await f.connections.activate(f.identity(8), "sse", second.value);
    assert.equal(first.value.closed, true);
    assert.equal(second.value.closed, false);
    assert.throws(() => f.upload(7, 3, "stale"), { code: "reverse.connectionSuperseded" });
    assert.deepEqual(f.upload(8, 1, "new"), { acceptedThrough: 1, generation: 8 });
    assert.deepEqual(f.upload(8, 1, "duplicate bytes must not be delivered"), {
        acceptedThrough: 1,
        generation: 8,
    });
    assert.throws(() => f.upload(8, 3, "gap"), /upstream sequence gap: expected 2, received 3/u);
    assert.deepEqual(f.upload(8, 2, "contiguous"), { acceptedThrough: 2, generation: 8 });
    assert.deepEqual(first.received, ["first", "second"]);
    assert.deepEqual(second.received, ["new", "contiguous"]);
    assert.equal(f.leases().acquired, f.leases().released);
});

test(
    "Round5 disconnected candidate aborts verification and releases queued generation admission",
    { timeout: 5_000 },
    async (t) => {
        const entered = barrier();
        const attached: number[] = [];
        const f = setupConnections(t, "round5-owner", async (_ch, gen, signal) => {
            attached.push(gen);
            if (gen === 2) {
                entered.resolve();
                await new Promise<never>((_resolve, reject) => {
                    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
                });
            }
        });
        const first = f.channel();
        const candidate = f.channel();
        const queued = f.channel();
        await f.connections.activate(f.identity(1), "sse", first.value);
        const activation = f.connections.activate(f.identity(2), "sse", candidate.value);
        const rejected = assert.rejects(
            activation,
            /Reverse candidate disconnected during handshake/u,
        );
        await entered.promise;
        const next = f.connections.activate(f.identity(3), "sse", queued.value);
        assert.deepEqual(attached, [1, 2]);
        candidate.value.close();
        await rejected;
        await next;
        assert.deepEqual(attached, [1, 2, 3]);
        assert.equal(first.value.closed, true);
        assert.equal(candidate.value.closed, true);
        assert.equal(queued.value.closed, false);
        assert.deepEqual(f.upload(3, 1, "queued owner"), { acceptedThrough: 1, generation: 3 });
        assert.deepEqual(queued.received, ["queued owner"]);
        assert.deepEqual(f.leases(), { acquired: 4, released: 4 });
    },
);

test("Round5 lower generation requires explicit credential replacement and subsequent admissions remain monotonic", async (t) => {
    const attached: number[] = [];
    const f = setupConnections(t, "round5-owner", async (_ch, gen) => {
        attached.push(gen);
    });
    const [first, stale, replacement, equal] = [f.channel(), f.channel(), f.channel(), f.channel()];
    await f.connections.activate(f.identity(40), "sse", first.value);
    await assert.rejects(f.connections.activate(f.identity(1), "sse", stale.value), {
        code: "reverse.generationInvalid",
    });
    assert.equal(stale.value.closed, true);
    assert.equal(first.value.closed, false);
    await f.connections.activate(f.identity(1), "sse", replacement.value, {
        credentialReplacement: true,
    });
    assert.equal(first.value.closed, true);
    assert.equal(replacement.value.closed, false);
    await assert.rejects(f.connections.activate(f.identity(1), "sse", equal.value), {
        code: "reverse.generationInvalid",
    });
    assert.deepEqual(attached, [40, 1]);
    assert.equal(equal.value.closed, true);
    assert.deepEqual(f.upload(1, 1, "replacement owner"), { acceptedThrough: 1, generation: 1 });
    assert.deepEqual(replacement.received, ["replacement owner"]);
    assert.deepEqual(f.leases(), { acquired: 5, released: 5 });
});

test("same-credential equal-generation SSE overlap is rejected before attach and preserves the active watermark", async (t) => {
    const attached: Channel[] = [];
    const f = setupConnections(t, "round5-owner", async (ch) => {
        attached.push(ch);
    });
    const [first, ambiguous, retry] = [f.channel(), f.channel(), f.channel()];
    await f.connections.activate(f.identity(1, "credential"), "sse", first.value);
    f.upload(1, 1, "before overlap", "credential");
    await assert.rejects(
        f.connections.activate(f.identity(1, "credential"), "sse", ambiguous.value, {
            credentialReplacement: true,
        }),
        { code: "reverse.generationInvalid" },
    );
    assert.deepEqual(attached, [first.value]);
    assert.equal(ambiguous.value.closed, true);
    assert.equal(first.value.closed, false);
    assert.deepEqual(f.upload(1, 2, "after overlap", "credential"), {
        acceptedThrough: 2,
        generation: 1,
    });
    assert.deepEqual(first.received, ["before overlap", "after overlap"]);
    assert.deepEqual(ambiguous.received, []);
    await f.connections.activate(f.identity(2, "credential"), "sse", retry.value);
    assert.deepEqual(f.upload(2, 1, "fresh route", "credential"), {
        acceptedThrough: 1,
        generation: 2,
    });
    assert.equal(first.value.closed, true);
    assert.deepEqual(retry.received, ["fresh route"]);
    assert.equal(f.leases().acquired, f.leases().released);
});

for (const previousTransport of ["sse", "wss"] as const) {
    test(
        `equal-generation same-credential ${previousTransport} replacement across transports keeps SSE bytes on its physical channel`,
        { timeout: 5_000 },
        async (t) => {
            const entered = barrier();
            const release = barrier();
            t.after(() => release.resolve());
            const f = setupConnections(t, "round5-owner", async (ch) => {
                if (ch === candidate.value) {
                    entered.resolve();
                    await release.promise;
                }
            });
            const first = f.channel();
            const candidate = f.channel();
            const transport = previousTransport === "sse" ? "wss" : "sse";
            await f.connections.activate(
                f.identity(1, "credential"),
                previousTransport,
                first.value,
            );
            const activation = f.connections.activate(
                f.identity(1, "credential"),
                transport,
                candidate.value,
                { credentialReplacement: true },
            );
            await entered.promise;
            assert.deepEqual(f.upload(1, 1, "SSE reply", "credential"), {
                acceptedThrough: 1,
                generation: 1,
            });
            assert.deepEqual(first.received, previousTransport === "sse" ? ["SSE reply"] : []);
            assert.deepEqual(candidate.received, transport === "sse" ? ["SSE reply"] : []);
            assert.equal(first.value.closed, false);
            release.resolve();
            await activation;
            assert.equal(first.value.closed, true);
            assert.equal(candidate.value.closed, false);
            assert.equal(f.leases().acquired, f.leases().released);
        },
    );
}
