import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import { ControlPathHome } from "@portable-devshell/shared";
import { ObjectRegistry } from "../../../../src/object/Public.ts";
import { ReverseCredentialStore } from "../../../../src/instance/reverse/credential/Store.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";
import { runPersistenceProcess } from "../config/persistence/CrashProcess.ts";
import { createTestObjectRegistry } from "../../../support/ObjectRegistry.ts";

const moduleUrl = new URL("../../../../src/instance/reverse/credential/Store.ts", import.meta.url)
    .href;

for (const published of [false, true]) {
    test(`replacement activation killed ${published ? "after" : "before"} commit has deterministic restart admission`, async (t) => {
        const home = await createTestTempDirectory("credential-activation-crash");
        const database = join(new ControlPathHome(home).controlHomeDir, "control.sqlite3");
        const registry = new ObjectRegistry(database);
        const store = new ReverseCredentialStore(registry);
        const first = await store.consumeDeviceCode(
            (await store.createDeviceCode("remote-crash")).deviceCode,
        );
        const second = await store.consumeDeviceCode(
            (await store.createDeviceCode("remote-crash")).deviceCode,
        );
        registry.dispose();
        runPersistenceProcess(
            `
            import assert from 'node:assert/strict';
            const { database, token, published } = JSON.parse(process.argv[1]);
            const { ReverseCredentialStore } = await import(${JSON.stringify(moduleUrl)});
            const { ObjectRegistry } = await import(${JSON.stringify(new URL("../../../../src/object/Public.ts", import.meta.url).href)});
            const s = new ReverseCredentialStore(new ObjectRegistry(database));
            await s.withAuthenticatedToken('remote-crash', token, async (replacement) => {
                assert.equal(replacement, true);
                if (!published) process.kill(process.pid, 'SIGKILL');
            });
            process.kill(process.pid, 'SIGKILL');
        `,
            { database, token: second.deviceToken, published },
            true,
        );
        const reopened = new ReverseCredentialStore(createTestObjectRegistry(t, database));
        assert.equal(await reopened.authenticate("remote-crash", first.deviceToken), !published);
        assert.equal(await reopened.authenticate("remote-crash", second.deviceToken), true);
        let callbacks = 0;
        assert.equal(
            await reopened.withAuthenticatedToken(
                "remote-crash",
                second.deviceToken,
                async (replacement) => {
                    callbacks++;
                    assert.equal(replacement, !published);
                },
            ),
            true,
        );
        assert.equal(callbacks, 1);
        const restarted = new ReverseCredentialStore(createTestObjectRegistry(t, database));
        assert.equal(await restarted.authenticate("remote-crash", first.deviceToken), false);
        assert.equal(await restarted.authenticate("remote-crash", second.deviceToken), true);
        assert.equal(
            await restarted.withAuthenticatedToken("remote-crash", first.deviceToken, async () => {
                callbacks++;
            }),
            false,
        );
        assert.equal(callbacks, 1);
    });
}

for (const operation of ["revoke", "retire"] as const) {
    test(`${operation} published before SIGKILL remains terminal across re-enrollment and restart`, async (t) => {
        const home = await createTestTempDirectory("credential-revoke-crash");
        const database = join(new ControlPathHome(home).controlHomeDir, "control.sqlite3");
        const registry = new ObjectRegistry(database);
        const store = new ReverseCredentialStore(registry);
        const first = await store.consumeDeviceCode(
            (await store.createDeviceCode("remote-crash")).deviceCode,
        );
        const second = await store.consumeDeviceCode(
            (await store.createDeviceCode("remote-crash")).deviceCode,
        );
        const pending = await store.createDeviceCode("remote-crash");
        registry.dispose();
        runPersistenceProcess(
            `
            const { database, operation } = JSON.parse(process.argv[1]);
            const { ReverseCredentialStore } = await import(${JSON.stringify(moduleUrl)});
            const { ObjectRegistry } = await import(${JSON.stringify(new URL("../../../../src/object/Public.ts", import.meta.url).href)});
            await new ReverseCredentialStore(new ObjectRegistry(database))[operation]('remote-crash');
            process.kill(process.pid, 'SIGKILL');
        `,
            { database, operation },
            true,
        );
        const reopened = new ReverseCredentialStore(createTestObjectRegistry(t, database));
        assert.equal(await reopened.enrollmentState("remote-crash"), "revoked");
        assert.equal(await reopened.authenticate("remote-crash", first.deviceToken), false);
        assert.equal(await reopened.authenticate("remote-crash", second.deviceToken), false);
        await assert.rejects(reopened.consumeDeviceCode(pending.deviceCode), {
            code: "reverse.deviceCodeInvalid",
        });
        const replacement = await reopened.consumeDeviceCode(
            (await reopened.createDeviceCode("remote-crash")).deviceCode,
        );
        const restarted = new ReverseCredentialStore(createTestObjectRegistry(t, database));
        assert.equal(await restarted.authenticate("remote-crash", replacement.deviceToken), true);
        assert.equal(await restarted.authenticate("remote-crash", first.deviceToken), false);
        assert.equal(await restarted.authenticate("remote-crash", second.deviceToken), false);
        let invoked = false;
        assert.equal(
            await restarted.withAuthenticatedToken("remote-crash", second.deviceToken, async () => {
                invoked = true;
            }),
            false,
        );
        assert.equal(invoked, false);
    });
}

test("a delayed replacement activation cannot erase a newer enrollment's rollover credential", async (t) => {
    const home = await createTestTempDirectory("credential-newer-enrollment");
    const database = join(new ControlPathHome(home).controlHomeDir, "control.sqlite3");
    const registry = new ObjectRegistry(database);
    const store = new ReverseCredentialStore(registry);
    t.after(() => registry.dispose());
    const first = await store.consumeDeviceCode(
        (await store.createDeviceCode("remote-race")).deviceCode,
    );
    const second = await store.consumeDeviceCode(
        (await store.createDeviceCode("remote-race")).deviceCode,
    );
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
        enter = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    t.after(() => release());
    const activation = store.withAuthenticatedToken(
        "remote-race",
        second.deviceToken,
        async (replacement) => {
            assert.equal(replacement, true);
            enter();
            await gate;
        },
    );
    await entered;
    const third = await store.consumeDeviceCode(
        (await store.createDeviceCode("remote-race")).deviceCode,
    );
    release();
    assert.equal(await activation, false);
    const restarted = new ReverseCredentialStore(createTestObjectRegistry(t, database));
    assert.equal(await restarted.authenticate("remote-race", first.deviceToken), true);
    assert.equal(await restarted.authenticate("remote-race", second.deviceToken), false);
    assert.equal(await restarted.authenticate("remote-race", third.deviceToken), true);
    assert.equal(
        await restarted.withAuthenticatedToken(
            "remote-race",
            third.deviceToken,
            async (replacement) => {
                assert.equal(replacement, true);
            },
        ),
        true,
    );
});
