import assert from "node:assert/strict";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { ControlPathHome } from "@portable-devshell/shared";

import { ReverseCredentialStore } from "../../../../src/instance/reverse/credential/Store.ts";
import { createTestObjectRegistry } from "../../../support/ObjectRegistry.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";

function openStore(t: TestContext, home: string) {
    const database = join(new ControlPathHome(home).controlHomeDir, "control.sqlite3");
    return new ReverseCredentialStore(createTestObjectRegistry(t, database));
}

test("reverse device code is single-use and device token is stored in user-only files", async (t) => {
    const home = await createTestTempDirectory("devshell-reverse");
    const store = openStore(t, home);
    const code = await store.createDeviceCode("remote-test");

    assert.match(code.deviceCode, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/u);
    const credential = await store.consumeDeviceCode(
        code.deviceCode.toLowerCase(),
    );
    assert.equal(credential.instance, "remote-test");
    assert.equal(
        await store.authenticate("remote-test", credential.deviceToken),
        true,
    );

    await assert.rejects(
        store.consumeDeviceCode(code.deviceCode),
        (error: unknown) => hasCode(error, "reverse.deviceCodeConsumed"),
    );

    const record = await stat(
        join(home, ".devshell", "control", "control.sqlite3"),
    );
    if (process.platform !== "win32") {
        assert.equal(record.mode & 0o777, 0o600);
    }
});

test("issuing a replacement code keeps the old token valid until the code is consumed", async (t) => {
    const home = await createTestTempDirectory("devshell-reverse");
    const store = openStore(t, home);
    const firstCode = await store.createDeviceCode("remote-test");
    const first = await store.consumeDeviceCode(firstCode.deviceCode);

    const replacementCode = await store.createDeviceCode("remote-test");
    assert.equal(
        await store.authenticate("remote-test", first.deviceToken),
        true,
    );
    const rotated = await store.rotateToken("remote-test");
    assert.equal(await store.authenticate("remote-test", rotated), true);
    assert.equal(
        await store.authenticate("remote-test", first.deviceToken),
        false,
    );

    const replacement = await store.consumeDeviceCode(
        replacementCode.deviceCode,
    );
    assert.equal(await store.authenticate("remote-test", rotated), true);
    assert.equal(
        await store.authenticate("remote-test", first.deviceToken),
        false,
    );
    assert.equal(
        await store.authenticate("remote-test", replacement.deviceToken),
        true,
    );
    const events: string[] = [];
    assert.equal(
        await store.withAuthenticatedToken(
            "remote-test",
            replacement.deviceToken,
            async (t) => {
                events.push("connected");
            },
        ),
        true,
    );
    assert.deepEqual(events, ["connected"]);
    assert.equal(await store.authenticate("remote-test", rotated), false);
});

test("slow reverse activation does not lock out another instance's credential updates", async (t) => {
    const home = await createTestTempDirectory("reverse-activation-lock");
    const store = openStore(t, home);
    const code = await store.createDeviceCode("slow-worker");
    const { deviceToken } = await store.consumeDeviceCode(code.deviceCode);
    let started!: () => void;
    const activationStarted = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const finishActivation = new Promise<void>((resolve) => { release = resolve; });
    const activation = store.withAuthenticatedToken("slow-worker", deviceToken, async () => {
        started();
        await finishActivation;
    });
    await activationStarted;
    const unrelated = await store.createDeviceCode("healthy-worker");
    assert.equal(unrelated.instance, "healthy-worker");
    release();
    assert.equal(await activation, true);
});

test("a malformed unrelated credential file does not block enrollment", async (t) => {
    const home = await createTestTempDirectory("devshell-reverse-corrupt");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(home, ".devshell", "control", "reverse"), { recursive: true });
    await writeFile(
        join(home, ".devshell", "control", "reverse", "unrelated.json"),
        "{broken",
    );
    const store = openStore(t, home);
    const code = await store.createDeviceCode("remote-test");
    const enrolled = await store.consumeDeviceCode(code.deviceCode);
    assert.equal(enrolled.instance, "remote-test");
    assert.equal(
        await store.authenticate("remote-test", enrolled.deviceToken),
        true,
    );
});

test("revoked rollover credentials cannot revive after generating a new code", async (t) => {
    const home = await createTestTempDirectory("devshell-reverse-revocation");
    const store = openStore(t, home);
    const original = await store.createDeviceCode("remote-test");
    const first = await store.consumeDeviceCode(original.deviceCode);
    const code = await store.createDeviceCode("remote-test");
    const replacement = await store.consumeDeviceCode(code.deviceCode);
    assert.equal(
        await store.authenticate("remote-test", first.deviceToken),
        true,
    );
    assert.equal(
        await store.authenticate("remote-test", replacement.deviceToken),
        true,
    );
    await store.revoke("remote-test");
    await store.createDeviceCode("remote-test");
    assert.equal(
        await store.authenticate("remote-test", first.deviceToken),
        false,
    );
    assert.equal(
        await store.authenticate("remote-test", replacement.deviceToken),
        false,
    );
});

test("token rotation and revocation invalidate the previous credential", async (t) => {
    const home = await createTestTempDirectory("devshell-reverse");
    const store = openStore(t, home);
    const code = await store.createDeviceCode("remote-test");
    const first = await store.consumeDeviceCode(code.deviceCode);
    const rotated = await store.rotateToken("remote-test");

    assert.equal(
        await store.authenticate("remote-test", first.deviceToken),
        false,
    );
    assert.equal(await store.authenticate("remote-test", rotated), true);

    await store.revoke("remote-test");
    assert.equal(await store.authenticate("remote-test", rotated), false);
});

test("retiring a reverse instance invalidates both its device token and pending enrollment code", async (t) => {
    const home = await createTestTempDirectory("devshell-reverse-retire");
    const store = openStore(t, home);
    assert.equal(await store.retire("missing-instance"), false);

    const firstCode = await store.createDeviceCode("remote-test");
    const enrolled = await store.consumeDeviceCode(firstCode.deviceCode);
    const pendingCode = await store.createDeviceCode("remote-test");
    assert.equal(
        await store.authenticate("remote-test", enrolled.deviceToken),
        true,
    );

    assert.equal(await store.retire("remote-test"), true);
    assert.equal(
        await store.authenticate("remote-test", enrolled.deviceToken),
        false,
    );
    await assert.rejects(
        store.consumeDeviceCode(pendingCode.deviceCode),
        (error: unknown) => hasCode(error, "reverse.deviceCodeInvalid"),
    );
    assert.equal(await store.enrollmentState("remote-test"), "revoked");
});

test("failed replacement does not revoke the previous reverse credential", async (t) => {
    const home = await createTestTempDirectory("devshell-reverse-atomic-replace");
    const database = join(new ControlPathHome(home).controlHomeDir, "control.sqlite3");
    const registry = createTestObjectRegistry(t, database);
    const store = new ReverseCredentialStore(registry);
    const code = await store.createDeviceCode("remote-test");
    const initial = await store.consumeDeviceCode(code.deviceCode);
    const node = registry.getState("/network/reverse/credentials")!;
    const origUpdate = node.update.bind(node);
    (node as { update: typeof node.update }).update = async () => { throw new Error("injected persist failure"); };
    await assert.rejects(store.rotateToken("remote-test"), /injected persist failure/u);
    (node as { update: typeof node.update }).update = origUpdate;
    assert.equal(await store.authenticate("remote-test", initial.deviceToken), true);
    assert.equal(await openStore(t, home).authenticate("remote-test", initial.deviceToken), true);
});

function hasCode(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === code
    );
}

test("failed replacement activation preserves rollover credentials until a successful retry", async (t) => {
    const home = await createTestTempDirectory("reverse-activation-retry");
    const store = openStore(t, home);
    const firstCode = await store.createDeviceCode("remote-retry");
    const first = await store.consumeDeviceCode(firstCode.deviceCode);
    const replacementCode = await store.createDeviceCode("remote-retry");
    const replacement = await store.consumeDeviceCode(replacementCode.deviceCode);
    await assert.rejects(store.withAuthenticatedToken("remote-retry", replacement.deviceToken, async (replacing) => {
        assert.equal(replacing, true);
        throw new Error("worker handshake failed");
    }), /worker handshake failed/u);
    const reopened = openStore(t, home);
    assert.equal(await reopened.authenticate("remote-retry", first.deviceToken), true);
    assert.equal(await reopened.authenticate("remote-retry", replacement.deviceToken), true);
    assert.equal(await store.withAuthenticatedToken("remote-retry", replacement.deviceToken, async (replacing) => {
        assert.equal(replacing, true);
    }), true);
    assert.equal(await reopened.authenticate("remote-retry", first.deviceToken), false);
    assert.equal(await reopened.authenticate("remote-retry", replacement.deviceToken), true);
    let unauthorizedActivations = 0;
    assert.equal(await store.withAuthenticatedToken("remote-retry", first.deviceToken, async () => { unauthorizedActivations += 1; }), false);
    assert.equal(unauthorizedActivations, 0);
});
