import assert from "node:assert/strict";
import test from "node:test";

import {
    EXTENSION_API_VERSION,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
} from "@portable-devshell/extension";
import type { ExtensionManifest } from "@portable-devshell/extension";

import { ExtensionGeneration } from "../../../../../src/extension/registration/Generation.ts";
import { ExtensionRegistrationSet } from "../../../../../src/extension/registration/Registration.ts";

const manifest: ExtensionManifest = {
    activation: "lazy",
    apiVersion: EXTENSION_API_VERSION,
    capabilities: [],
    entry: "extension.mjs",
    extensions: {},
    hostDependencies: {},
    id: "example",
    name: "Example",
    schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
    version: "1.0.0",
};

const registrations = new ExtensionRegistrationSet([]);

test("Extension generation drains existing leases before disposal and rejects new leases", async () => {
    let disposeCount = 0;
    const generation = new ExtensionGeneration({
        dispose: async () => {
            disposeCount += 1;
        },
        generation: "1.0.0-a",
        manifest,
        registrations,
    });
    generation.activate();
    const lease = generation.acquire();
    assert.equal(lease.retirementSignal.aborted, false);
    const retired = generation.retire();

    assert.equal(generation.state, "draining");
    assert.equal(lease.retirementSignal.aborted, true);
    assert.equal(generation.inFlight, 1);
    assert.equal(disposeCount, 0);
    assert.throws(() => generation.acquire(), /not active/u);

    lease.release();
    await retired;
    assert.equal(generation.state, "disposed");
    assert.equal(generation.inFlight, 0);
    assert.equal(disposeCount, 1);
    lease.release();
    assert.equal(disposeCount, 1);
});

test("Extension candidate can be retired before it becomes active", async () => {
    let disposed = false;
    const generation = new ExtensionGeneration({
        dispose: async () => {
            disposed = true;
        },
        generation: "1.0.0-candidate",
        manifest,
        registrations,
    });
    await generation.retire();
    assert.equal(disposed, true);
    assert.equal(generation.state, "disposed");
});

test("Extension generation retries failed disposal and shares each in-flight attempt", async () => {
    let disposeCount = 0;
    const failure = new Error("dispose failed");
    let releaseRetry!: () => void;
    const retry = new Promise<void>((resolve) => {
        releaseRetry = resolve;
    });
    const generation = new ExtensionGeneration({
        dispose: async () => {
            disposeCount += 1;
            if (disposeCount === 1) throw failure;
            await retry;
        },
        generation: "1.0.0-bad-dispose",
        manifest,
        registrations,
    });
    generation.activate();
    const first = generation.retire();
    assert.equal(generation.retire(), first);
    await assert.rejects(first, failure);
    assert.equal(generation.state, "dispose-failed");
    assert.equal(generation.disposeError, failure);
    assert.equal(disposeCount, 1);
    const second = generation.retire();
    assert.notEqual(second, first);
    assert.equal(generation.retire(), second);
    assert.throws(() => generation.acquire(), /not active/u);
    releaseRetry();
    await second;
    assert.equal(disposeCount, 2);
    assert.equal(generation.state, "disposed");
    assert.equal(generation.disposeError, undefined);
    assert.equal(generation.retire(), second);
    assert.equal(disposeCount, 2);
});

test("faulted runtime lifecycle leases defer disposal without admitting new consumers", async () => {
    let disposals = 0;
    const generation = new ExtensionGeneration({
        dispose: async () => {
            disposals++;
        },
        generation: "faulted",
        manifest,
        registrations,
    });
    assert.throws(
        () => generation.acquireLifecycleLease(),
        /cannot handle lifecycle events from ready/u,
    );
    generation.activate();
    generation.fault(new Error("sandbox fault"));
    assert.throws(() => generation.acquire(), /not active/u);
    const lease = generation.acquireLifecycleLease();
    const retired = generation.retire();
    assert.equal(generation.inFlight, 1);
    assert.equal(disposals, 0);
    assert.throws(
        () => generation.acquireLifecycleLease(),
        /cannot handle lifecycle events from draining/u,
    );
    lease.release();
    lease.release();
    await retired;
    assert.equal(generation.inFlight, 0);
    assert.equal(disposals, 1);
    assert.throws(
        () => generation.acquireLifecycleLease(),
        /cannot handle lifecycle events from disposed/u,
    );
});

test("synchronous disposer failure remains retryable without a second concurrent disposal", async () => {
    let attempts = 0;
    const failure = new Error("sync dispose failed");
    const runtime = new ExtensionGeneration({
        generation: "sync",
        manifest,
        registrations: new ExtensionRegistrationSet([]),
        dispose: () => {
            attempts++;
            throw failure;
        },
    });
    await assert.rejects(runtime.retire(), failure);
    assert.equal(runtime.state, "dispose-failed");
    const first = runtime.retire();
    const second = runtime.retire();
    assert.equal(first, second);
    await assert.rejects(first, failure);
    assert.equal(attempts, 2);
});
