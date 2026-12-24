import assert from "node:assert/strict";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { ReverseCredentialStore } from "../../../../src/instance/reverse/credential/Store.ts";
import { createTestObjectRegistry } from "../../../support/ObjectRegistry.ts";
import { barrier, createCredentialFixture, hasCode } from "./ReverseUnitHarness.ts";

test("reverse device code is single-use and device token is stored in user-only files", async (t) => {
    const f = await createCredentialFixture(t, "devshell-reverse");
    const code = await f.store.createDeviceCode("remote-test");

    assert.match(code.deviceCode, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/u);
    const credential = await f.store.consumeDeviceCode(code.deviceCode.toLowerCase());
    assert.equal(credential.instance, "remote-test");
    assert.equal(await f.store.authenticate("remote-test", credential.deviceToken), true);

    await assert.rejects(f.store.consumeDeviceCode(code.deviceCode), (error: unknown) =>
        hasCode(error, "reverse.deviceCodeConsumed"),
    );

    const record = await stat(join(f.home, ".devshell", "control", "control.sqlite3"));
    if (process.platform !== "win32") assert.equal(record.mode & 0o777, 0o600);
});

test("issuing a replacement code keeps the old token valid until the code is consumed", async (t) => {
    const f = await createCredentialFixture(t, "devshell-reverse");
    const first = await f.enroll();

    const replacementCode = await f.store.createDeviceCode("remote-test");
    assert.equal(await f.store.authenticate("remote-test", first), true);
    const rotated = await f.store.rotateToken("remote-test");
    assert.equal(await f.store.authenticate("remote-test", rotated), true);
    assert.equal(await f.store.authenticate("remote-test", first), false);

    const replacement = await f.store.consumeDeviceCode(replacementCode.deviceCode);
    assert.equal(await f.store.authenticate("remote-test", rotated), true);
    assert.equal(await f.store.authenticate("remote-test", first), false);
    assert.equal(await f.store.authenticate("remote-test", replacement.deviceToken), true);
    const events: string[] = [];
    assert.equal(
        await f.store.withAuthenticatedToken("remote-test", replacement.deviceToken, async () => {
            events.push("connected");
        }),
        true,
    );
    assert.deepEqual(events, ["connected"]);
    assert.equal(await f.store.authenticate("remote-test", rotated), false);
});

test("slow reverse activation does not lock out another instance's credential updates", async (t) => {
    const f = await createCredentialFixture(t, "reverse-activation-lock", "slow-worker");
    const deviceToken = await f.enroll();
    const started = barrier();
    const release = barrier();
    const activation = f.store.withAuthenticatedToken("slow-worker", deviceToken, async () => {
        started.resolve();
        await release.promise;
    });
    await started.promise;
    const unrelated = await f.store.createDeviceCode("healthy-worker");
    assert.equal(unrelated.instance, "healthy-worker");
    release.resolve();
    assert.equal(await activation, true);
});

test("a malformed unrelated credential file does not block enrollment", async (t) => {
    const f = await createCredentialFixture(t, "devshell-reverse-corrupt");
    await mkdir(join(f.home, ".devshell", "control", "reverse"), { recursive: true });
    await writeFile(join(f.home, ".devshell", "control", "reverse", "unrelated.json"), "{broken");
    const code = await f.store.createDeviceCode("remote-test");
    const enrolled = await f.store.consumeDeviceCode(code.deviceCode);
    assert.equal(enrolled.instance, "remote-test");
    assert.equal(await f.store.authenticate("remote-test", enrolled.deviceToken), true);
});

test("revoked rollover credentials cannot revive after generating a new code", async (t) => {
    const f = await createCredentialFixture(t, "devshell-reverse-revocation");
    const first = await f.enroll();
    const replacement = await f.enroll();
    assert.equal(await f.store.authenticate("remote-test", first), true);
    assert.equal(await f.store.authenticate("remote-test", replacement), true);
    await f.store.revoke("remote-test");
    await f.store.createDeviceCode("remote-test");
    assert.equal(await f.store.authenticate("remote-test", first), false);
    assert.equal(await f.store.authenticate("remote-test", replacement), false);
});

test("token rotation and revocation invalidate the previous credential", async (t) => {
    const f = await createCredentialFixture(t, "devshell-reverse");
    const first = await f.enroll();
    const rotated = await f.store.rotateToken("remote-test");

    assert.equal(await f.store.authenticate("remote-test", first), false);
    assert.equal(await f.store.authenticate("remote-test", rotated), true);

    await f.store.revoke("remote-test");
    assert.equal(await f.store.authenticate("remote-test", rotated), false);
});

test("retiring a reverse instance invalidates both its device token and pending enrollment code", async (t) => {
    const f = await createCredentialFixture(t, "devshell-reverse-retire");
    assert.equal(await f.store.retire("missing-instance"), false);

    const enrolled = await f.enroll();
    const pendingCode = await f.store.createDeviceCode("remote-test");
    assert.equal(await f.store.authenticate("remote-test", enrolled), true);

    assert.equal(await f.store.retire("remote-test"), true);
    assert.equal(await f.store.authenticate("remote-test", enrolled), false);
    await assert.rejects(f.store.consumeDeviceCode(pendingCode.deviceCode), (error: unknown) =>
        hasCode(error, "reverse.deviceCodeInvalid"),
    );
    assert.equal(await f.store.enrollmentState("remote-test"), "revoked");
});

test("failed replacement does not revoke the previous reverse credential", async (t) => {
    const f = await createCredentialFixture(t, "devshell-reverse-atomic-replace");
    const initial = await f.enroll();
    const node = f.registry.getState("/network/reverse/credentials")!;
    const origUpdate = node.update.bind(node);
    (node as { update: typeof node.update }).update = async () => {
        throw new Error("injected persist failure");
    };
    await assert.rejects(f.store.rotateToken("remote-test"), /injected persist failure/u);
    (node as { update: typeof node.update }).update = origUpdate;
    assert.equal(await f.store.authenticate("remote-test", initial), true);
    assert.equal(await f.open().authenticate("remote-test", initial), true);
});

test("failed replacement activation preserves rollover credentials until a successful retry", async (t) => {
    const f = await createCredentialFixture(t, "reverse-activation-retry", "remote-retry");
    const first = await f.enroll();
    const replacement = await f.enroll();
    await assert.rejects(
        f.store.withAuthenticatedToken("remote-retry", replacement, async (replacing) => {
            assert.equal(replacing, true);
            throw new Error("worker handshake failed");
        }),
        /worker handshake failed/u,
    );
    const reopened = f.open();
    assert.equal(await reopened.authenticate("remote-retry", first), true);
    assert.equal(await reopened.authenticate("remote-retry", replacement), true);
    assert.equal(
        await f.store.withAuthenticatedToken("remote-retry", replacement, async (replacing) => {
            assert.equal(replacing, true);
        }),
        true,
    );
    assert.equal(await reopened.authenticate("remote-retry", first), false);
    assert.equal(await reopened.authenticate("remote-retry", replacement), true);
    let unauthorizedActivations = 0;
    assert.equal(
        await f.store.withAuthenticatedToken("remote-retry", first, async () => {
            unauthorizedActivations += 1;
        }),
        false,
    );
    assert.equal(unauthorizedActivations, 0);
});

test("reverse replacement revokes predecessor only after the authenticated operation finishes", async (t) => {
    const store = new ReverseCredentialStore(createTestObjectRegistry(t));
    const enroll = async () =>
        (await store.consumeDeviceCode((await store.createDeviceCode("r4-reverse")).deviceCode))
            .deviceToken;
    const first = await enroll();
    const second = await enroll();
    const entered = barrier();
    const finish = barrier();
    t.after(() => finish.resolve());
    const activating = store.withAuthenticatedToken("r4-reverse", second, async (replacement) => {
        assert.equal(replacement, true);
        entered.resolve();
        await finish.promise;
    });
    await entered.promise;
    assert.equal(await store.authenticate("r4-reverse", first), true);
    assert.equal(await store.authenticate("r4-reverse", second), true);
    finish.resolve();
    assert.equal(await activating, true);
    assert.equal(await store.authenticate("r4-reverse", first), false);
    assert.equal(await store.authenticate("r4-reverse", second), true);
});

test("failed reverse replacement preserves predecessor until a later completed admission", async (t) => {
    const store = new ReverseCredentialStore(createTestObjectRegistry(t));
    const enroll = async () =>
        (await store.consumeDeviceCode((await store.createDeviceCode("r4-reverse")).deviceCode))
            .deviceToken;
    const first = await enroll();
    const second = await enroll();
    await assert.rejects(
        store.withAuthenticatedToken("r4-reverse", second, async (replacement) => {
            assert.equal(replacement, true);
            throw new Error("injected Worker handshake failure");
        }),
        /injected Worker handshake failure/u,
    );
    assert.equal(await store.authenticate("r4-reverse", first), true);
    assert.equal(await store.authenticate("r4-reverse", second), true);
    assert.equal(await store.withAuthenticatedToken("r4-reverse", second, async () => {}), true);
    assert.equal(await store.authenticate("r4-reverse", first), false);
    assert.equal(await store.authenticate("r4-reverse", second), true);
});

test(
    "Round5 queued predecessor admission rechecks credentials after replacement commits",
    { timeout: 5_000 },
    async (t) => {
        const f = await createCredentialFixture(t, "reverse-admission-round5", "round5-reverse");
        const [first, second] = [await f.enroll(), await f.enroll()];
        const entered = barrier();
        const release = barrier();
        t.after(() => release.resolve());
        const replacement = f.store.withAuthenticatedToken(
            "round5-reverse",
            second,
            async (replacing) => {
                assert.equal(replacing, true);
                entered.resolve();
                await release.promise;
            },
        );
        await entered.promise;
        let predecessorCalls = 0;
        const queued = f.store.withAuthenticatedToken("round5-reverse", first, async () => {
            predecessorCalls += 1;
        });
        assert.equal(await f.store.authenticate("round5-reverse", first), true);
        release.resolve();
        assert.equal(await replacement, true);
        assert.equal(await queued, false);
        assert.equal(predecessorCalls, 0);
        const reopened = f.open();
        assert.equal(await reopened.authenticate("round5-reverse", first), false);
        assert.equal(await reopened.authenticate("round5-reverse", second), true);
    },
);

test(
    "Round5 rejected replacement releases its queue and admits the still valid predecessor",
    { timeout: 5_000 },
    async (t) => {
        const f = await createCredentialFixture(t, "reverse-admission-round5", "round5-reverse");
        const [first, second] = [await f.enroll(), await f.enroll()];
        const entered = barrier();
        const release = barrier();
        t.after(() => release.resolve());
        const failure = new Error("Round5 injected application handshake rejection");
        const replacement = f.store.withAuthenticatedToken("round5-reverse", second, async () => {
            entered.resolve();
            await release.promise;
            throw failure;
        });
        const rejected = assert.rejects(replacement, (error: unknown) => error === failure);
        await entered.promise;
        let predecessorCalls = 0;
        const queued = f.store.withAuthenticatedToken(
            "round5-reverse",
            first,
            async (replacing) => {
                assert.equal(replacing, false);
                predecessorCalls += 1;
            },
        );
        release.resolve();
        await rejected;
        assert.equal(await queued, true);
        assert.equal(predecessorCalls, 1);
        assert.equal(await f.store.authenticate("round5-reverse", first), true);
        assert.equal(await f.store.authenticate("round5-reverse", second), true);
    },
);

test(
    "Round5 blocked admission does not serialize another instance or resurrect a rotated credential",
    { timeout: 5_000 },
    async (t) => {
        const f = await createCredentialFixture(t, "reverse-admission-round5", "round5-reverse");
        const [first, second, other] = [
            await f.enroll(),
            await f.enroll(),
            await f.enroll("round5-other"),
        ];
        const entered = barrier();
        const release = barrier();
        t.after(() => release.resolve());
        const pending = f.store.withAuthenticatedToken("round5-reverse", second, async () => {
            entered.resolve();
            await release.promise;
        });
        await entered.promise;
        let calls = 0;
        assert.equal(
            await f.store.withAuthenticatedToken("round5-other", other, async (replacing) => {
                assert.equal(replacing, false);
                calls += 1;
            }),
            true,
        );
        assert.equal(calls, 1);
        const rotated = await f.store.rotateToken("round5-reverse");
        release.resolve();
        assert.equal(await pending, false);
        const reopened = f.open();
        assert.equal(await reopened.authenticate("round5-reverse", first), false);
        assert.equal(await reopened.authenticate("round5-reverse", second), false);
        assert.equal(await reopened.authenticate("round5-reverse", rotated), true);
        assert.equal(await reopened.authenticate("round5-other", other), true);
    },
);

test(
    "Round5 revocation wins over an admitted operation and queued replacement",
    { timeout: 5_000 },
    async (t) => {
        const f = await createCredentialFixture(t, "reverse-admission-round5", "round5-reverse");
        const [first, second] = [await f.enroll(), await f.enroll()];
        const entered = barrier();
        const release = barrier();
        t.after(() => release.resolve());
        const pending = f.store.withAuthenticatedToken("round5-reverse", first, async () => {
            entered.resolve();
            await release.promise;
        });
        await entered.promise;
        let replacementCalls = 0;
        const queued = f.store.withAuthenticatedToken("round5-reverse", second, async () => {
            replacementCalls += 1;
        });
        await f.store.revoke("round5-reverse");
        release.resolve();
        assert.equal(await pending, false);
        assert.equal(await queued, false);
        assert.equal(replacementCalls, 0);
        const reopened = f.open();
        assert.equal(await reopened.enrollmentState("round5-reverse"), "revoked");
        assert.equal(await reopened.authenticate("round5-reverse", first), false);
        assert.equal(await reopened.authenticate("round5-reverse", second), false);
    },
);

test(
    "Round6 reenrollment during replacement admission retains the original predecessor until newest admission commits",
    { timeout: 5_000 },
    async (t) => {
        const f = await createCredentialFixture(t, "reverse-network-round6-store", "r6-alpha");
        const [original, intermediate] = [await f.enroll(), await f.enroll()];
        const entered = barrier();
        const release = barrier();
        t.after(() => release.resolve());
        const intermediateAdmission = f.store.withAuthenticatedToken(
            "r6-alpha",
            intermediate,
            async (replacing) => {
                assert.equal(replacing, true);
                entered.resolve();
                await release.promise;
            },
        );
        await entered.promise;
        const newest = await f.enroll();
        const reopened = f.open();
        assert.equal(await reopened.authenticate("r6-alpha", original), true);
        assert.equal(await reopened.authenticate("r6-alpha", intermediate), false);
        assert.equal(await reopened.authenticate("r6-alpha", newest), true);
        release.resolve();
        assert.equal(await intermediateAdmission, false);
        assert.equal(await reopened.authenticate("r6-alpha", original), true);
        assert.equal(await reopened.authenticate("r6-alpha", newest), true);
        assert.equal(
            await f.store.withAuthenticatedToken("r6-alpha", newest, async (replacing) => {
                assert.equal(replacing, true);
            }),
            true,
        );
        assert.equal(await reopened.authenticate("r6-alpha", original), false);
        assert.equal(await reopened.authenticate("r6-alpha", intermediate), false);
        assert.equal(await reopened.authenticate("r6-alpha", newest), true);
    },
);

test(
    "Round6 delayed admission finishing after retirement and fresh enrollment cannot revoke the new credential",
    { timeout: 5_000 },
    async (t) => {
        const f = await createCredentialFixture(t, "reverse-network-round6-store", "r6-alpha");
        const [original, pending] = [await f.enroll(), await f.enroll()];
        const entered = barrier();
        const release = barrier();
        t.after(() => release.resolve());
        const admission = f.store.withAuthenticatedToken("r6-alpha", pending, async () => {
            entered.resolve();
            await release.promise;
        });
        await entered.promise;
        assert.equal(await f.store.retire("r6-alpha"), true);
        const fresh = await f.enroll();
        const [betaOld, betaNew] = [await f.enroll("r6-beta"), await f.enroll("r6-beta")];
        assert.equal(
            await f.store.withAuthenticatedToken("r6-beta", betaNew, async (replacing) => {
                assert.equal(replacing, true);
            }),
            true,
        );
        const reopened = f.open();
        assert.equal(await reopened.authenticate("r6-beta", betaOld), false);
        assert.equal(await reopened.authenticate("r6-beta", betaNew), true);
        release.resolve();
        assert.equal(await admission, false);
        assert.equal(await reopened.enrollmentState("r6-alpha"), "enrolled");
        assert.equal(await reopened.authenticate("r6-alpha", original), false);
        assert.equal(await reopened.authenticate("r6-alpha", pending), false);
        assert.equal(await reopened.authenticate("r6-alpha", fresh), true);
        assert.equal(
            await f.store.withAuthenticatedToken("r6-alpha", fresh, async (replacing) => {
                assert.equal(
                    replacing,
                    false,
                    "retired credentials cannot authorize generation rewind as a predecessor",
                );
            }),
            true,
        );
    },
);
