import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import test from "node:test";

import {
    ContainerAdoptionStore,
    containerAdoptionOwner,
} from "../../../../src/instance/runtime/provision/container/Adoption.ts";
import { existingFixture, existingId, replacementId } from "./ExistingHarness.ts";

const mutations = (calls: Array<{ operation: string; args: readonly string[] }>) =>
    calls.filter(({ args }) => args[0] !== "inspect");

test("Existing reconstructs durable adoption with the verified stable container ID", async (t) => {
    const f = await existingFixture(t);
    await f.provision().ensureReady("start");
    const resumed = f.provision({ ...f.adoption });
    assert.equal(await resumed.isAvailable(), true);
    await resumed.ensureReady("connectChannel");
    assert.equal(f.target(), existingId);
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [["start", existingId]],
    );
    await resumed.afterWorkerStop();
    assert.equal(f.state()?.status, "stopped");
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [
            ["start", existingId],
            ["stop", existingId],
        ],
    );
});

test("Existing rejects an unproven running container for every runtime entry point", async (t) => {
    const f = await existingFixture(t);
    f.replace(existingId);
    const provision = f.provision();
    await assert.rejects(provision.ensureReady("start"), /already running/u);
    await assert.rejects(provision.isAvailable(), /already running/u);
    await assert.rejects(provision.prepareRuntimeRetire(), /already running/u);
    await assert.rejects(provision.afterWorkerStop(), /already running/u);
    assert.deepEqual(mutations(f.calls), []);
});

test("Existing invalidates durable provenance when a same-name container is replaced", async (t) => {
    const f = await existingFixture(t);
    const first = f.provision();
    await first.ensureReady("start");
    f.replace();
    await assert.rejects(first.isAvailable(), /already running/u);
    await assert.rejects(f.provision().afterWorkerStop(), /already running/u);
    f.replace(existingId);
    await assert.rejects(f.provision().isAvailable(), /already running/u);
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [["start", existingId]],
    );
});

test("Existing refuses external restart of the same stable ID and invalidates its old start identity", async (t) => {
    const f = await existingFixture(t);
    await f.provision().ensureReady("start");
    f.externalRestart();
    await assert.rejects(f.provision().isAvailable(), /already running/u);
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [["start", existingId]],
    );
});

test("Existing config ownership and explicit generation cannot borrow another adoption", async (t) => {
    const f = await existingFixture(t);
    await f.provision({ ...f.adoption, generation: "generation-1" }).ensureReady("start");
    await assert.rejects(
        f.provision({ ...f.adoption, owner: "instance-beta/config-1" }).isAvailable(),
        /already running/u,
    );
    await assert.rejects(
        f.provision({ ...f.adoption, generation: "generation-2" }).isAvailable(),
        /generation changed/u,
    );
    assert.equal(
        await f.provision({ ...f.adoption, generation: "generation-1" }).isAvailable(),
        true,
    );
});

test("Existing owner migration preserves generation fencing and excludes the previous controller", async (t) => {
    const f = await existingFixture(t);
    const previousOwner = "instance-alpha/previous-config";
    const previous = f.provision({
        ...f.adoption,
        owner: previousOwner,
        generation: "generation-1",
    });
    await previous.ensureReady("start");
    await assert.rejects(
        f.provision({ ...f.adoption, previousOwner, generation: "generation-2" }).isAvailable(),
        /generation changed/u,
    );
    assert.equal(await previous.isAvailable(), true);
    const current = f.provision({ ...f.adoption, previousOwner, generation: "generation-1" });
    assert.equal(await current.isAvailable(), true);
    await assert.rejects(previous.afterWorkerStop(), /already running/u);
    await previous.retire();
    assert.equal(await current.isAvailable(), true);
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [["start", existingId]],
    );
});

test("Existing failed start creates no adoption and a stopped-container retry succeeds", async (t) => {
    const f = await existingFixture(t);
    f.fail("startContainer");
    await assert.rejects(f.provision().ensureReady("start"), /injected/u);
    assert.equal(f.state()?.status, "stopped");
    await f.provision().ensureReady("start");
    assert.equal(await f.provision().isAvailable(), true);
    assert.equal(mutations(f.calls).length, 2);
});

test("Existing ambiguous start failure never grants ownership of a running container", async (t) => {
    const f = await existingFixture(t);
    f.fail("startContainer", true);
    await assert.rejects(f.provision().ensureReady("start"), /injected/u);
    assert.equal(f.state()?.status, "running");
    await assert.rejects(f.provision().isAvailable(), /already running/u);
    assert.equal(mutations(f.calls).length, 1);
});

test("Existing failed stop preserves provenance and supports reconstruction and retry", async (t) => {
    const f = await existingFixture(t);
    await f.provision().ensureReady("start");
    f.fail("stopContainer");
    await assert.rejects(f.provision().afterWorkerStop(), /injected/u);
    assert.equal(await f.provision().isAvailable(), true);
    await f.provision().afterWorkerStop();
    f.externalRestart();
    await assert.rejects(f.provision().isAvailable(), /already running/u);
});

test("Existing without lifecycle adoption preserves external container and its verified marker until retirement", async (t) => {
    const f = await existingFixture(t, false);
    const provision = f.provision();
    await provision.ensureReady("start");
    await provision.afterWorkerStop();
    assert.equal(f.state()?.status, "running");
    assert.equal(await f.provision().isAvailable(), true);
    await provision.retire();
    await assert.rejects(f.provision().isAvailable(), /already running/u);
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [["start", existingId]],
    );
});

test("Existing concurrent reconstructed starts serialize into one adoption and one provider start", async (t) => {
    const f = await existingFixture(t);
    const provisions = Array.from({ length: 8 }, () => f.provision());
    await Promise.all(provisions.map((provision) => provision.ensureReady("start")));
    assert.deepEqual(
        await Promise.all(provisions.map((provision) => provision.isAvailable())),
        Array(8).fill(true),
    );
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [["start", existingId]],
    );
});

test("Existing concurrent different owners cannot claim the same persisted adoption", async (t) => {
    const f = await existingFixture(t);
    const outcomes = await Promise.allSettled([
        f.provision().ensureReady("start"),
        f.provision({ ...f.adoption, owner: "foreign-generation" }).ensureReady("start"),
    ]);
    assert.deepEqual(
        outcomes.map(({ status }) => status),
        ["fulfilled", "rejected"],
    );
    assert.equal(mutations(f.calls).length, 1);
});

test("Existing stale runtime cannot stop or retire a later adoption generation", async (t) => {
    const f = await existingFixture(t);
    const stale = f.provision();
    await stale.ensureReady("start");
    await f.provision().afterWorkerStop();
    const current = f.provision();
    await current.ensureReady("start");
    await assert.rejects(stale.afterWorkerStop(), /generation changed/u);
    await stale.retire();
    assert.equal(await current.isAvailable(), true);
    assert.equal(f.state()?.status, "running");
});

test("Existing retirement invalidates provenance without deleting the external resource", async (t) => {
    const f = await existingFixture(t);
    const provision = f.provision();
    await provision.ensureReady("start");
    await provision.retire();
    assert.equal(f.state()?.status, "running");
    await assert.rejects(f.provision().isAvailable(), /already running/u);
    await assert.rejects(provision.ensureReady("start"), /retired/u);
    assert.equal(mutations(f.calls).length, 1);
});

test("Existing temporary retirement start is ID pinned, restores stop and retries a failed stop", async (t) => {
    const f = await existingFixture(t);
    const provision = f.provision();
    assert.equal(await provision.prepareRuntimeRetire(), true);
    f.fail("stopContainerAfterRetire");
    await assert.rejects(provision.finishRuntimeRetire(), /injected/u);
    await provision.finishRuntimeRetire();
    await provision.finishRuntimeRetire();
    assert.equal(f.state()?.status, "stopped");
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [
            ["start", existingId],
            ["stop", existingId],
            ["stop", existingId],
        ],
    );
});

test("Existing temporary retirement refuses to stop a replacement container", async (t) => {
    const f = await existingFixture(t);
    const provision = f.provision();
    assert.equal(await provision.prepareRuntimeRetire(), true);
    f.replace();
    await assert.rejects(provision.finishRuntimeRetire(), /identity changed/u);
    assert.equal(f.state()?.id, replacementId);
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [["start", existingId]],
    );
});

test("Existing missing resources clear stale provenance and never trigger provider mutation", async (t) => {
    const f = await existingFixture(t);
    await f.provision().ensureReady("start");
    f.remove();
    assert.equal(await f.provision().isAvailable(), false);
    assert.equal(await f.provision().prepareRuntimeRetire(), false);
    await assert.rejects(f.provision().ensureReady("start"), /does not exist/u);
    f.replace(existingId);
    await assert.rejects(f.provision().isAvailable(), /already running/u);
    assert.equal(mutations(f.calls).length, 1);
});

test("Existing inspection failure preserves a valid marker and propagates the error", async (t) => {
    const f = await existingFixture(t);
    await f.provision().ensureReady("start");
    f.fail("inspectContainerIdentity");
    await assert.rejects(f.provision().isAvailable(), /injected/u);
    assert.equal(await f.provision().isAvailable(), true);
});

test("Existing damaged provenance fails closed before provider mutation", async (t) => {
    const f = await existingFixture(t);
    await writeFile(f.adoption.databaseFile, "corrupt sqlite database");
    await assert.rejects(f.provision().ensureReady("start"), /not a database/u);
    assert.deepEqual(f.calls, []);
});

test("Existing replacement between stopped inspection and start never starts the replacement ID", async (t) => {
    const f = await existingFixture(t);
    f.intercept(async (operation) => {
        if (operation === "startContainer") f.replace(replacementId, "stopped");
    });
    await assert.rejects(f.provision().ensureReady("start"), /could not be verified/u);
    assert.equal(f.state()?.status, "stopped");
    assert.equal(f.state()?.id, replacementId);
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [["start", existingId]],
    );
});

test("Existing provider executable and backend cannot borrow another adoption identity", async (t) => {
    const f = await existingFixture(t);
    f.operations.binary = "/isolated/provider-one";
    await f.provision().ensureReady("start");
    f.operations.binary = "/isolated/provider-two";
    await assert.rejects(f.provision().isAvailable(), /already running/u);
    f.operations.binary = "/isolated/provider-one";
    assert.equal(await f.provision().isAvailable(), true);
    f.operations.provider = "docker";
    await assert.rejects(f.provision().isAvailable(), /already running/u);
    assert.equal(mutations(f.calls).length, 1);
});

test("Existing invalidation cannot let a stale runtime borrow a replacement's later adoption generation", async (t) => {
    const f = await existingFixture(t);
    const stale = f.provision();
    await stale.ensureReady("start");
    f.replace();
    await assert.rejects(stale.isAvailable(), /already running/u);
    f.replace(replacementId, "stopped");
    const current = f.provision();
    await current.ensureReady("start");
    await assert.rejects(stale.afterWorkerStop(), /generation changed/u);
    assert.equal(await current.isAvailable(), true);
    assert.equal(f.state()?.status, "running");
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [
            ["start", existingId],
            ["start", replacementId],
        ],
    );
});

test("Existing intentional stop keeps the old runtime fenced from another runtime's later generation", async (t) => {
    const f = await existingFixture(t);
    const stale = f.provision();
    await stale.ensureReady("start");
    await stale.afterWorkerStop();
    const current = f.provision();
    await current.ensureReady("start");
    await assert.rejects(stale.afterWorkerStop(), /generation changed/u);
    assert.equal(await current.isAvailable(), true);
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [
            ["start", existingId],
            ["stop", existingId],
            ["start", existingId],
        ],
    );
});

test("Existing separate SQLite databases cannot concurrently own one physical container start", async (t) => {
    const f = await existingFixture(t);
    const second = {
        ...f.adoption,
        databaseFile: `${f.root}/second.sqlite3`,
        owner: "second-instance",
    };
    let releaseInspections!: () => void;
    const bothInspected = new Promise<void>((resolve) => {
        releaseInspections = resolve;
    });
    let inspections = 0;
    f.intercept(async (operation) => {
        if (operation !== "inspectContainerIdentity" || inspections >= 2) return;
        inspections++;
        if (inspections === 2) releaseInspections();
        await bothInspected;
    });
    const outcomes = await Promise.allSettled([
        f.provision().ensureReady("start"),
        f.provision(second).ensureReady("start"),
    ]);
    assert.equal(outcomes.filter(({ status }) => status === "fulfilled").length, 1);
    assert.equal(outcomes.filter(({ status }) => status === "rejected").length, 1);
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [["start", existingId]],
    );
});

test("Existing fresh uninspected retirement revokes adoption without stopping the external resource", async (t) => {
    const f = await existingFixture(t, false);
    await f.provision().ensureReady("start");
    await f.provision().retire();
    await assert.rejects(f.provision().isAvailable(), /already running/u);
    assert.equal(f.state()?.status, "running");
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [["start", existingId]],
    );
});

test("Existing temporary retirement start persists provenance so a fresh runtime can retry failed physical stop", async (t) => {
    const f = await existingFixture(t);
    const first = f.provision();
    assert.equal(await first.prepareRuntimeRetire(), true);
    f.fail("stopContainerAfterRetire");
    await assert.rejects(first.finishRuntimeRetire(), /injected/u);
    const resumed = f.provision();
    assert.equal(await resumed.prepareRuntimeRetire(), true);
    await resumed.finishRuntimeRetire();
    assert.equal(f.state()?.status, "stopped");
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [
            ["start", existingId],
            ["stop", existingId],
            ["stop", existingId],
        ],
    );
});

test("Existing revocation fences a second legacy database for the same still-running physical start", async (t) => {
    const f = await existingFixture(t, false);
    const first = f.provision();
    await first.ensureReady("start");
    const record = await new ContainerAdoptionStore(f.adoption.databaseFile).transaction(
        async (tx) => tx.read(),
    );
    assert.ok(record);
    const second = {
        ...f.adoption,
        databaseFile: `${f.root}/second.sqlite3`,
        owner: "second-instance",
    };
    // Model the duplicated ownership records left by an older controller.
    await new ContainerAdoptionStore(second.databaseFile).transaction(async (tx) =>
        tx.write({
            containerId: record.containerId,
            startedAt: record.startedAt,
            generation: "old-second-generation",
            owner: containerAdoptionOwner([
                second.owner,
                f.operations.provider,
                f.operations.binary,
                f.config,
            ]),
        }),
    );
    await first.retire();
    await assert.rejects(f.provision(second).isAvailable(), /already running/u);
    assert.equal(f.state()?.status, "running");
    assert.deepEqual(
        mutations(f.calls).map(({ args }) => args),
        [["start", existingId]],
    );
});

test("Existing damaged stable-ID provenance cannot escape the resource lease directory during retirement", async (t) => {
    const f = await existingFixture(t);
    await f.provision().ensureReady("start");
    const store = new ContainerAdoptionStore(f.adoption.databaseFile);
    await store.transaction(async (tx) => {
        const record = tx.read();
        assert.ok(record);
        tx.write({ ...record, containerId: "../escaped-resource" });
    });
    const before = f.calls.length;
    await assert.rejects(f.provision().retire(), /Invalid container adoption provenance/u);
    assert.equal(f.calls.length, before);
});
