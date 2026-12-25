import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import type { ExtensionManifest } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import type { CodeObjectBinding } from "@portable-devshell/extension/code";

import { createCoreConfigRegistry } from "../../../../../src/config/domain/Registry.ts";
import { capabilityObjectsExtensionPointDefinition } from "../../../../../src/extension/api/point/capability/index.ts";
import {
    ExtensionHost,
    type ExtensionGenerationLoader,
} from "../../../../../src/extension/host/index.ts";
import {
    ExtensionGeneration,
    type ExtensionGenerationLease,
} from "../../../../../src/extension/registration/Generation.ts";
import { ExtensionPointRegistry } from "../../../../../src/extension/registration/PointRegistry.ts";
import { ExtensionRegistrationSet } from "../../../../../src/extension/registration/Registration.ts";
import type { ExtensionRegistrySnapshot } from "../../../../../src/extension/state/Model.ts";
import { ObjectRegistry } from "../../../../../src/object/Public.ts";
import { deferred } from "../../../../support/Async.ts";
import {
    MemoryExtensionRegistry,
    capCtx,
    capDecl,
    capManifest,
    waitFor,
} from "./SandboxHarness.ts";

const POINT = capabilityObjects.id;
const emptyUi = () => ({
    tuiPages: [],
    tuiSupported: true,
    webApplications: [],
    webPages: [],
    webSupported: true,
});
const snapOf = (host: ExtensionHost, catalogs: () => ReturnType<typeof emptyUi> = emptyUi) =>
    host.readPublicState(({ extensions, revision }) => ({ ...catalogs(), extensions, revision }));
const memReg = (extensions: ExtensionRegistrySnapshot["extensions"]) =>
    new MemoryExtensionRegistry({ extensions, schemaVersion: 1 });
const manifest = (
    id: string,
    gen: string,
    activation: ExtensionManifest["activation"] = "lazy",
): ExtensionManifest => capManifest(id, gen, { activation });
const configuredManifest = (id: string, gen: string): ExtensionManifest => ({
    ...manifest(id, gen),
    config: {
        default: { enabled: false },
        schema: {
            properties: { enabled: { type: "boolean" } },
            required: ["enabled"],
            type: "object",
        },
    },
});
const emptyManifest = (id: string, gen: string): ExtensionManifest => ({
    ...manifest(id, gen),
    extensions: {},
});

const createLoader = (
    load: ExtensionGenerationLoader["load"],
    readManifest: ExtensionGenerationLoader["readManifest"] = async (id, gen) => manifest(id, gen),
): ExtensionGenerationLoader => ({
    load,
    points: new ExtensionPointRegistry([capabilityObjectsExtensionPointDefinition]),
    readManifest,
});

function generation(
    id: string,
    name: string,
    handler: () => Promise<string> | string,
    disposed: string[] = [],
    activation: ExtensionManifest["activation"] = "lazy",
    extra?: Partial<ExtensionManifest>,
): ExtensionGeneration {
    return new ExtensionGeneration({
        dispose: async () => void disposed.push(name),
        generation: name,
        manifest: { ...manifest(id, name, activation), ...extra },
        registrations: new ExtensionRegistrationSet([
            {
                binding: { invoke: async () => await handler() } satisfies CodeObjectBinding,
                declaration: capDecl(id),
                id,
                pointId: POINT,
            },
        ]),
    });
}

const unregisteredGen = (
    id: string,
    name: string,
    dispose: () => Promise<void> = async () => {},
    retireInstanceHostResources?: (instance: string) => Promise<void>,
    instanceGenerationRetired?: (event: { instance: string }) => Promise<void>,
) =>
    new ExtensionGeneration({
        dispose,
        generation: name,
        manifest: emptyManifest(id, name),
        registrations: new ExtensionRegistrationSet([]),
        ...(retireInstanceHostResources ? { retireInstanceHostResources } : {}),
        ...(instanceGenerationRetired ? { instanceGenerationRetired } : {}),
    });

async function invokeObj(host: ExtensionHost, id: string, requestId: string): Promise<string> {
    const { lease, registration } = await host.acquireRegistration(POINT, id);
    try {
        const binding = registration.binding as CodeObjectBinding;
        assert.equal(typeof binding.invoke, "function");
        return (await binding.invoke("run", {}, capCtx({ requestId }))) as string;
    } finally {
        lease.release();
    }
}

const aggregateContains = (error: unknown, pattern: RegExp) =>
    error instanceof AggregateError &&
    error.errors.some((c) => c instanceof Error && pattern.test(c.message));

async function startHost(
    t: TestContext | undefined,
    opts: {
        configRegistry?: ReturnType<typeof createCoreConfigRegistry>;
        extensions?: ExtensionRegistrySnapshot["extensions"];
        load: ExtensionGenerationLoader["load"];
        objectRegistry?: ObjectRegistry;
        readManifest?: ExtensionGenerationLoader["readManifest"];
        registry?: MemoryExtensionRegistry;
        shouldActivateEager?: () => boolean;
    },
) {
    const registry = opts.registry ?? memReg(opts.extensions ?? {});
    const host = new ExtensionHost({
        ...(opts.configRegistry ? { configRegistry: opts.configRegistry } : {}),
        loader: createLoader(opts.load, opts.readManifest),
        ...(opts.objectRegistry ? { objectRegistry: opts.objectRegistry } : {}),
        registry,
        ...(opts.shouldActivateEager ? { shouldActivateEager: opts.shouldActivateEager } : {}),
    });
    await host.start();
    t?.after(() => host.stop());
    return { host, registry };
}

test("Extension host publishes Config domains with the static catalog lifecycle", async () => {
    const configRegistry = createCoreConfigRegistry();
    const { host } = await startHost(undefined, {
        configRegistry,
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        load: async () => {
            throw new Error("lazy Config catalog must not activate code");
        },
        readManifest: async (id, gen) => configuredManifest(id, gen),
    });
    const expected = { extensionId: "example", generation: "a", kind: "extension" };
    assert.deepEqual(configRegistry.require("example").owner, expected);
    await host.disable("example");
    assert.equal(configRegistry.get("example"), undefined);
    await host.enable("example");
    assert.deepEqual(configRegistry.require("example").owner, expected);
    await host.stop();
    assert.equal(configRegistry.get("example"), undefined);
});

test("Extension host swaps atomically while an old in-flight request drains on its original generation", async (t) => {
    const disposed: string[] = [];
    const oldGate = deferred();
    const { host } = await startHost(t, {
        extensions: {
            example: { enabled: true, lastKnownGoodGeneration: "a", selectedGeneration: "a" },
        },
        load: async (id, name) =>
            name === "a"
                ? generation(id, name, async () => (await oldGate.promise, "old"), disposed)
                : generation(id, name, () => "new", disposed),
    });
    const oldRequest = invokeObj(host, "example", "old-request");
    await host.activateGeneration("example", "b");
    assert.equal(await invokeObj(host, "example", "new-request"), "new");
    assert.equal(disposed.length, 0);
    const record = (await host.list())[0]!;
    assert.equal(record.activeGeneration, "b");
    assert.deepEqual(record.retired, [{ generation: "a", inFlight: 1, state: "draining" }]);
    oldGate.resolve();
    assert.equal(await oldRequest, "old");
    await waitFor(() => disposed.includes("a"));
    assert.deepEqual(disposed, ["a"]);
});

test("Extension host rejects a static registration conflict before loading candidate code", async (t) => {
    const loaded: string[] = [];
    const { host } = await startHost(t, {
        extensions: {
            first: { enabled: true, selectedGeneration: "a" },
            second: { enabled: false, selectedGeneration: "b" },
        },
        load: async (id, name) => (loaded.push(`${id}:${name}`), generation(id, name, () => id)),
        readManifest: async (id, name) =>
            id === "second"
                ? { ...manifest(id, name), extensions: { [POINT]: [capDecl("first")] } }
                : manifest(id, name),
    });
    await assert.rejects(
        host.activateGeneration("second", "b"),
        /registration conflict for capability\.objects\/first: second and first/u,
    );
    assert.deepEqual(loaded, []);
});

test("Extension candidate failure leaves the active generation and registry selection untouched", async (t) => {
    const { host, registry } = await startHost(t, {
        extensions: {
            example: { enabled: true, lastKnownGoodGeneration: "a", selectedGeneration: "a" },
        },
        load: async (id, name) => {
            if (name === "bad") throw new Error("candidate failed");
            return generation(id, name, () => name);
        },
    });
    assert.equal(await invokeObj(host, "example", "activate-old"), "a");
    await assert.rejects(host.activateGeneration("example", "bad"), /candidate failed/u);
    assert.equal(await invokeObj(host, "example", "still-old"), "a");
    assert.equal((await host.list())[0]?.activeGeneration, "a");
    assert.equal(registry.value.extensions.example?.selectedGeneration, "a");
});

test("Extension manifest identity mismatch preserves candidate cleanup failure", async () => {
    const { host } = await startHost(undefined, {
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        load: async (_id, name) =>
            unregisteredGen("other", name, async () => {
                throw new Error("mismatched candidate cleanup failed");
            }),
    });
    await assert.rejects(host.activateGeneration("example", "b"), (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(
            error.errors.map((e) => (e as Error).message),
            [
                "Extension generation b declares id other, expected example.",
                "mismatched candidate cleanup failed",
            ],
        );
        return true;
    });
    await assert.rejects(host.waitForDrain("example"), /failed to drain/);
    await assert.rejects(host.stop(), /failed to dispose/);
});

test("Extension candidate fault during registry commit rolls back selection and preserves the old active generation", async (t) => {
    const disposed: string[] = [];
    let candidateB: ExtensionGeneration | undefined;
    const { host, registry } = await startHost(t, {
        extensions: {
            example: { enabled: true, lastKnownGoodGeneration: "a", selectedGeneration: "a" },
        },
        load: async (id, name) => {
            const c = generation(id, name, () => name, disposed);
            if (name === "b") candidateB = c;
            return c;
        },
    });
    assert.equal(await invokeObj(host, "example", "activate-old"), "a");
    registry.beforeWrite = (snapshot) => {
        if (snapshot.extensions.example?.selectedGeneration !== "b") return;
        registry.beforeWrite = undefined;
        candidateB!.fault(new Error("candidate crashed during commit"));
    };
    await assert.rejects(
        host.activateGeneration("example", "b"),
        /candidate crashed during commit/u,
    );
    assert.equal(registry.value.extensions.example?.selectedGeneration, "a");
    assert.equal((await host.list())[0]?.activeGeneration, "a");
    assert.equal(await invokeObj(host, "example", "old-still-active"), "a");
    assert.ok(disposed.includes("b"));
});

test("Extension registry commit failure preserves candidate cleanup failure", async () => {
    const { host, registry } = await startHost(undefined, {
        extensions: {
            example: { enabled: true, lastKnownGoodGeneration: "a", selectedGeneration: "a" },
        },
        load: async (id, name) =>
            name !== "b"
                ? generation(id, name, () => name)
                : unregisteredGen(id, name, async () => {
                      throw new Error("candidate cleanup failed");
                  }),
    });
    assert.equal(await invokeObj(host, "example", "activate-old"), "a");
    registry.beforeWrite = (s) => {
        if (s.extensions.example?.selectedGeneration === "b")
            throw new Error("registry write failed");
    };
    await assert.rejects(
        host.activateGeneration("example", "b"),
        (e: unknown) =>
            e instanceof AggregateError &&
            e.errors.map((c) => (c instanceof Error ? c.message : String(c))).join("|") ===
                "registry write failed|candidate cleanup failed",
    );
    assert.equal(registry.value.extensions.example?.selectedGeneration, "a");
    assert.equal((await host.list())[0]?.activeGeneration, "a");
    await assert.rejects(host.waitForDrain("example"), /failed to drain/);
    await assert.rejects(host.stop(), /failed to dispose/);
});

test("Extension first-use activation falls back to last-known-good when the selected candidate faults", async (t) => {
    const registry = memReg({
        example: { enabled: true, lastKnownGoodGeneration: "good", selectedGeneration: "broken" },
    });
    const loaded: string[] = [];
    let broken: ExtensionGeneration | undefined;
    registry.beforeWrite = (s) => {
        if (s.extensions.example?.selectedGeneration !== "broken" || !broken) return;
        registry.beforeWrite = undefined;
        broken.fault(new Error("selected candidate crashed"));
    };
    const { host } = await startHost(t, {
        registry,
        load: async (id, name) => {
            loaded.push(name);
            const c = generation(id, name, () => name);
            if (name === "broken") broken = c;
            return c;
        },
    });
    assert.deepEqual(loaded, []);
    assert.equal((await host.list())[0]?.state, "installed");
    assert.equal(await invokeObj(host, "example", "lazy-fallback"), "good");
    assert.deepEqual(loaded, ["broken", "good"]);
    assert.equal(registry.value.extensions.example?.selectedGeneration, "good");
    assert.equal((await host.list())[0]?.activeGeneration, "good");
});

test("Extension host eagerly activates only generations whose manifest requests eager activation", async (t) => {
    const loaded: string[] = [];
    const { host } = await startHost(t, {
        extensions: {
            eager: { enabled: true, selectedGeneration: "a" },
            lazy: { enabled: true, selectedGeneration: "b" },
        },
        load: async (id, name) => {
            loaded.push(`${id}:${name}`);
            return generation(
                id,
                name,
                () => `${id}:${name}`,
                [],
                id === "eager" ? "eager" : "lazy",
            );
        },
        readManifest: async (id, name) => manifest(id, name, id === "eager" ? "eager" : "lazy"),
    });
    assert.deepEqual(loaded, ["eager:a"]);
    const records = await host.list();
    assert.equal(records.find((r) => r.id === "eager")?.state, "active");
    assert.equal(records.find((r) => r.id === "lazy")?.state, "installed");
    assert.equal(await invokeObj(host, "lazy", "lazy-first-use"), "lazy:b");
    assert.deepEqual(loaded, ["eager:a", "lazy:b"]);
});

test("opt-in lazy generation retires only after the last lease is idle and reactivates without changing its catalog", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const declared = { ...manifest("example", "a"), idleTimeoutMs: 100 };
    let loaded = 0;
    let disposed = 0;
    const { host, registry } = await startHost(undefined, {
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        objectRegistry: new ObjectRegistry(),
        load: async () => {
            loaded++;
            return new ExtensionGeneration({
                dispose: async () => void disposed++,
                generation: "a",
                manifest: declared,
                registrations: new ExtensionRegistrationSet([
                    {
                        binding: { invoke: () => "ready" },
                        declaration: capDecl("example"),
                        id: "example",
                        pointId: POINT,
                    },
                ]),
            });
        },
        readManifest: async () => declared,
    });
    const leases: ExtensionGenerationLease[] = [];
    const acquire = async () => {
        const r = await host.acquireRegistration(POINT, "example");
        leases.push(r.lease);
        return r;
    };
    try {
        const [first, second] = [await acquire(), await acquire()];
        first.lease.release();
        t.mock.timers.tick(1000);
        assert.deepEqual([disposed, second.lease.retirementSignal.aborted], [0, false]);
        second.lease.release();
        t.mock.timers.tick(99);
        (await acquire()).lease.release();
        t.mock.timers.tick(1);
        assert.equal(disposed, 0);
        t.mock.timers.tick(99);
        const publicState = await host.readPublicState((s) => s);
        assert.deepEqual(
            [
                disposed,
                loaded,
                publicState.extensions[0]?.state,
                host.listDeclarations(POINT).length,
                registry.value.extensions.example?.selectedGeneration,
                registry.value.extensions.example?.enabled,
            ],
            [1, 1, "installed", 1, "a", true],
        );
        const fresh = await acquire();
        assert.notEqual(fresh.lease.retirementSignal, second.lease.retirementSignal);
        assert.equal(fresh.lease.retirementSignal.aborted, false);
        assert.equal(loaded, 2);
    } finally {
        for (const l of leases) l.release();
        await host.stop();
    }
    assert.equal(disposed, 2);
});

for (const disableBeforeReactivate of [false, true]) {
    test(`idle retirement failure is drained before same-generation reactivation (disable=${disableBeforeReactivate})`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const warning = t.mock.method(console, "warn", () => undefined);
        const declared = { ...manifest("example", "a"), idleTimeoutMs: 100 };
        let loaded = 0;
        let disposed = 0;
        const { host } = await startHost(t, {
            extensions: { example: { enabled: true, selectedGeneration: "a" } },
            objectRegistry: new ObjectRegistry(),
            load: async () => {
                loaded++;
                if (loaded === 2) assert.equal(disposed, 2);
                return new ExtensionGeneration({
                    dispose: async () => {
                        disposed++;
                        if (disposed === 1) throw new Error("fixture retirement failure");
                    },
                    generation: "a",
                    manifest: declared,
                    registrations: new ExtensionRegistrationSet([
                        {
                            binding: { invoke: () => "ready" },
                            declaration: capDecl("example"),
                            id: "example",
                            pointId: POINT,
                        },
                    ]),
                });
            },
            readManifest: async () => declared,
        });
        (await host.acquireRegistration(POINT, "example")).lease.release();
        t.mock.timers.tick(100);
        await host.readPublicState((s) => s);
        assert.equal(disposed, 1);
        assert.equal((await host.list())[0]?.retired[0]?.state, "dispose-failed");
        if (disableBeforeReactivate) {
            await host.disable("example");
            assert.equal(host.listDeclarations(POINT).length, 0);
            await host.activateGeneration("example", "a");
        } else {
            (await host.acquireRegistration(POINT, "example")).lease.release();
            assert.equal(warning.mock.callCount(), 1);
        }
        assert.deepEqual([loaded, disposed], [2, 2]);
        assert.deepEqual((await host.list())[0]?.retired, []);
    });
}

test("Extension host can defer eager startup activation when shouldActivateEager returns false", async (t) => {
    const declared = manifest("access", "a", "eager");
    let loaded = 0;
    const { host } = await startHost(t, {
        extensions: { access: { enabled: true, selectedGeneration: "a" } },
        load: async () => (loaded++, generation("access", "a", () => "ready", [], "eager")),
        readManifest: async () => declared,
        shouldActivateEager: () => false,
    });
    assert.deepEqual([loaded, host.listDeclarations(POINT).length], [0, 1]);
    (await host.acquireRegistration(POINT, "access")).lease.release();
    assert.equal(loaded, 1);
});

test("Extension eager startup fallback honors a lazy last-known-good activation policy", async (t) => {
    const loaded: string[] = [];
    const { host } = await startHost(t, {
        extensions: {
            example: {
                enabled: true,
                lastKnownGoodGeneration: "good",
                selectedGeneration: "broken",
            },
        },
        load: async (id, name) => {
            loaded.push(name);
            if (name === "broken") throw new Error("broken eager runtime");
            return generation(id, name, () => "good", [], "lazy");
        },
        readManifest: async (id, name) => manifest(id, name, name === "broken" ? "eager" : "lazy"),
    });
    assert.deepEqual(loaded, ["broken"]);
    const installed = (await host.list())[0]!;
    assert.deepEqual(
        [installed.selectedGeneration, installed.activeGeneration, installed.state],
        ["good", undefined, "installed"],
    );
    assert.equal(await invokeObj(host, "example", "lazy-lkg"), "good");
    assert.deepEqual(loaded, ["broken", "good"]);
});

test("Extension lazy activation does not treat registry persistence failure as a last-known-good candidate failure", async (t) => {
    const registry = memReg({
        example: { enabled: true, lastKnownGoodGeneration: "good", selectedGeneration: "selected" },
    });
    const loaded: string[] = [];
    registry.beforeWrite = () => {
        throw new Error("registry disk failure");
    };
    const { host } = await startHost(t, {
        registry,
        load: async (id, name) => (loaded.push(name), generation(id, name, () => name)),
    });
    assert.deepEqual(loaded, []);
    await assert.rejects(invokeObj(host, "example", "registry-failure"), /registry disk failure/u);
    assert.deepEqual(loaded, ["selected"]);
    const record = (await host.list())[0]!;
    assert.equal(record.state, "failed");
    assert.match(record.failure?.message ?? "", /registry disk failure/u);
    assert.equal(registry.value.extensions.example?.selectedGeneration, "selected");
});

test("Extension startup catalogs last-known-good when the selected manifest is unavailable without activating code", async (t) => {
    const loaded: string[] = [];
    const manifestReads: string[] = [];
    const { host, registry } = await startHost(t, {
        extensions: {
            bad: { enabled: true, lastKnownGoodGeneration: "good", selectedGeneration: "broken" },
            healthy: { enabled: true, selectedGeneration: "v1" },
        },
        load: async (id, name) => (
            loaded.push(`${id}:${name}`),
            generation(id, name, () => `${id}:${name}`)
        ),
        readManifest: async (id, name) => {
            manifestReads.push(`${id}:${name}`);
            if (id === "bad" && name === "broken") throw new Error("broken manifest");
            return manifest(id, name);
        },
    });
    const records = await host.list();
    assert.deepEqual(loaded, []);
    assert.deepEqual(manifestReads, ["bad:broken", "bad:good", "healthy:v1"]);
    assert.deepEqual(
        host.listDeclarations(POINT).map(({ extensionId, id }) => ({ extensionId, id })),
        [
            { extensionId: "bad", id: "bad" },
            { extensionId: "healthy", id: "healthy" },
        ],
    );
    for (const id of ["bad", "healthy"]) {
        assert.equal(records.find((r) => r.id === id)?.activeGeneration, undefined);
        assert.equal(records.find((r) => r.id === id)?.state, "installed");
    }
    assert.equal(registry.value.extensions.bad?.selectedGeneration, "good");
    assert.equal(registry.value.extensions.bad?.lastKnownGoodGeneration, "good");
    assert.equal(await invokeObj(host, "bad", "activate-bad"), "bad:good");
    assert.equal(await invokeObj(host, "healthy", "activate-healthy"), "healthy:v1");
    assert.deepEqual(loaded, ["bad:good", "healthy:v1"]);
});

test("Extension disable removes new routing immediately while a leased old generation drains", async (t) => {
    const disposed: string[] = [];
    const gate = deferred();
    const { host } = await startHost(t, {
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        load: async (id, name) =>
            generation(id, name, async () => (await gate.promise, "done"), disposed),
    });
    const active = invokeObj(host, "example", "leased");
    await host.disable("example");
    await assert.rejects(host.acquireRegistration(POINT, "example"), /No Extension registration/u);
    assert.equal((await host.list())[0]?.state, "disabled");
    gate.resolve();
    await active;
    await waitFor(() => disposed.includes("a"));
});

test("Extension enable validates lazy catalog without activating code and immediately activates eager generations", async (t) => {
    let manifestFailure = true;
    const lazyLoaded: string[] = [];
    const { host: lazyHost, registry: lazyReg } = await startHost(t, {
        extensions: { example: { enabled: false, selectedGeneration: "a" } },
        load: async (id, name) => (lazyLoaded.push(name), generation(id, name, () => "enabled")),
        readManifest: async (id, name) => {
            if (manifestFailure) throw new Error("enable manifest failed");
            return manifest(id, name);
        },
    });
    await assert.rejects(lazyHost.enable("example"), /enable manifest failed/u);
    assert.equal(lazyReg.value.extensions.example?.enabled, false);
    assert.equal((await lazyHost.list())[0]?.state, "disabled");
    assert.deepEqual(lazyLoaded, []);
    manifestFailure = false;
    await lazyHost.enable("example");
    assert.equal(lazyReg.value.extensions.example?.enabled, true);
    assert.equal((await lazyHost.list())[0]?.state, "installed");
    assert.deepEqual(lazyLoaded, []);
    assert.equal(await invokeObj(lazyHost, "example", "enabled"), "enabled");
    assert.deepEqual(lazyLoaded, ["a"]);
    assert.equal((await lazyHost.list())[0]?.state, "active");

    const eagerLoaded: string[] = [];
    const { host: eagerHost, registry: eagerReg } = await startHost(t, {
        extensions: { example: { enabled: false, selectedGeneration: "a" } },
        load: async (id, name) => (
            eagerLoaded.push(name),
            generation(id, name, () => "enabled", [], "eager")
        ),
        readManifest: async (id, name) => manifest(id, name, "eager"),
    });
    await eagerHost.enable("example");
    assert.deepEqual(eagerLoaded, ["a"]);
    assert.equal(eagerReg.value.extensions.example?.enabled, true);
    assert.equal((await eagerHost.list())[0]?.state, "active");
    assert.equal(await invokeObj(eagerHost, "example", "already-active"), "enabled");
    assert.deepEqual(eagerLoaded, ["a"]);
});

test("selecting generations preserves disabled state and retires eager validation runtime before steady-state", async (t) => {
    const { host: disabledHost, registry: disabledReg } = await startHost(t, {
        extensions: { example: { enabled: false, selectedGeneration: "a" } },
        load: async (id, name) => generation(id, name, () => name),
    });
    await disabledHost.selectGeneration("example", "b");
    assert.deepEqual(
        [
            disabledReg.value.extensions.example?.enabled,
            disabledReg.value.extensions.example?.selectedGeneration,
        ],
        [false, "b"],
    );
    const rec = (await disabledHost.list())[0]!;
    assert.deepEqual([rec.enabled, rec.state, rec.selectedGeneration], [false, "disabled", "b"]);
    await assert.rejects(
        disabledHost.acquireRegistration(POINT, "example"),
        /No Extension registration/u,
    );

    const disposed: string[] = [];
    let loads = 0;
    const { host: eagerHost } = await startHost(undefined, {
        load: async (id, name) => (loads++, generation(id, name, () => name, disposed, "eager")),
        readManifest: async (id, name) => manifest(id, name, "eager"),
    });
    await eagerHost.selectGeneration("example", "a");
    assert.equal(loads, 2);
    assert.deepEqual(disposed, ["a"]);
    const active = (await eagerHost.list())[0]!;
    assert.deepEqual(
        [active.activeGeneration, active.selectedGeneration, active.state],
        ["a", "a", "active"],
    );
    assert.equal(await invokeObj(eagerHost, "example", "steady-state"), "a");
    assert.equal(loads, 2);
    await eagerHost.stop();
    assert.deepEqual(disposed, ["a", "a"]);
});

test("Extension host recovers from faulted sandbox generations and transient rebuild failures", async (t) => {
    let loaded1: ExtensionGeneration | undefined;
    const disposed1: string[] = [];
    let loads1 = 0;
    const { host: host1, registry: reg1 } = await startHost(undefined, {
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        load: async (id, name) => (
            loads1++,
            (loaded1 = generation(id, name, () => "ok", disposed1))
        ),
    });
    assert.equal(await invokeObj(host1, "example", "activate"), "ok");
    loaded1!.fault(new Error("sandbox OOM"));
    assert.equal(await invokeObj(host1, "example", "after-recovery"), "ok");
    const rec1 = (await host1.list())[0]!;
    assert.deepEqual(
        [
            rec1.state,
            rec1.activeGeneration,
            reg1.value.extensions.example?.selectedGeneration,
            loads1,
        ],
        ["active", "a", "a", 2],
    );
    await host1.stop();
    assert.deepEqual(disposed1, ["a", "a"]);

    t.mock.method(console, "warn", () => undefined);
    let loaded2: ExtensionGeneration | undefined;
    let loads2 = 0;
    const disposed2: string[] = [];
    const { host: host2 } = await startHost(undefined, {
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        load: async (id, name) => {
            loads2++;
            if (loads2 === 2) throw new Error("temporary sandbox initialization failure");
            return (loaded2 = generation(id, name, () => "recovered", disposed2));
        },
    });
    assert.equal(await invokeObj(host2, "example", "start"), "recovered");
    loaded2!.fault(new Error("worker health probe timed out"));
    await assert.rejects(
        host2.acquireRegistration(POINT, "example"),
        /worker health probe timed out|temporary sandbox initialization failure/u,
    );
    await new Promise((r) => setTimeout(r, 270));
    assert.equal(await invokeObj(host2, "example", "retry"), "recovered");
    assert.deepEqual([loads2, (await host2.list())[0]?.state], [3, "active"]);
    await host2.stop();
    assert.deepEqual(disposed2, ["a", "a"]);
});

test("Extension host waits for every instance resource retirement even when another generation fails", async (t) => {
    const healthyGate = deferred();
    let healthyCompleted = false;
    const { host } = await startHost(t, {
        extensions: {
            failing: { enabled: true, selectedGeneration: "a" },
            healthy: { enabled: true, selectedGeneration: "a" },
        },
        load: async (id, name) =>
            unregisteredGen(
                id,
                name,
                undefined,
                id === "healthy"
                    ? async () => {
                          await healthyGate.promise;
                          healthyCompleted = true;
                      }
                    : async () => {
                          throw new Error("resource retirement failed");
                      },
            ),
        readManifest: async (id, name) => emptyManifest(id, name),
    });
    await host.reload("failing");
    await host.reload("healthy");
    let settled = false;
    const retirement = host
        .retireInstanceGeneration("local")
        .then(
            () => ({ error: undefined }),
            (error: unknown) => ({ error }),
        )
        .finally(() => void (settled = true));
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual([settled, healthyCompleted], [false, false]);
    healthyGate.resolve();
    const result = await retirement;
    assert.equal(healthyCompleted, true);
    assert.ok(result.error instanceof AggregateError);
    assert.ok(
        result.error.errors.some(
            (e) =>
                e instanceof Error &&
                /failed to retire host-managed resources/u.test(e.message) &&
                e.cause instanceof Error &&
                /resource retirement failed/u.test(e.cause.message),
        ),
    );
});

test("Extension host broadcasts Instance retirement separately from cleanup and reclaims resources after notification failure", async (t) => {
    const events: string[] = [];
    const { host: host1 } = await startHost(t, {
        extensions: {
            one: { enabled: true, selectedGeneration: "a" },
            two: { enabled: true, selectedGeneration: "a" },
        },
        load: async (id, name) =>
            unregisteredGen(id, name, undefined, undefined, async (ev) => {
                events.push(`${id}:${ev.instance}`);
            }),
        readManifest: async (id, name) => emptyManifest(id, name),
    });
    await host1.reload("one");
    await host1.reload("two");
    await host1.retireInstanceGeneration("local");
    assert.deepEqual(events.sort(), ["one:local", "two:local"]);

    const failEvents: string[] = [];
    const { host: host2 } = await startHost(t, {
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        load: async (id, name) =>
            unregisteredGen(
                id,
                name,
                undefined,
                async (inst) => void failEvents.push(`resources:${inst}`),
                async (ev) => {
                    failEvents.push(`extension:${ev.instance}`);
                    throw new Error("notification failed");
                },
            ),
        readManifest: async (id, name) => emptyManifest(id, name),
    });
    await host2.reload("example");
    await assert.rejects(
        host2.retireInstanceGeneration("local"),
        /failed to handle Instance generation retirement/u,
    );
    assert.deepEqual(failEvents, ["extension:local", "resources:local"]);
});

test("Extension host retains failed generations until cleanup succeeds and reports stop retirement failures", async (t) => {
    let available = false;
    let attempts = 0;
    const { host: host1 } = await startHost(t, {
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        load: async (id, name) =>
            unregisteredGen(id, name, async () => {
                attempts++;
                if (!available) throw new Error("fast dispose failure");
            }),
        readManifest: async (id, name) => emptyManifest(id, name),
    });
    await host1.reload("example");
    await host1.disable("example");
    await new Promise<void>((r) => setImmediate(r));
    await assert.rejects(host1.forget("example"), /still has active or draining generations/u);
    for (let i = 0; i < 2; i++)
        await assert.rejects(host1.waitForDrain("example"), (e: unknown) =>
            aggregateContains(e, /fast dispose failure/u),
        );
    assert.equal(attempts, 3);
    assert.deepEqual((await host1.list())[0]!.retired, [
        { generation: "a", inFlight: 0, state: "dispose-failed" },
    ]);
    await assert.rejects(host1.forget("example"), /still has active or draining generations/u);
    available = true;
    await host1.waitForDrain("example");
    assert.equal(attempts, 4);
    await host1.forget("example");
    assert.deepEqual(await host1.list(), []);

    const { host: host2 } = await startHost(undefined, {
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        load: async (id, name) =>
            unregisteredGen(id, name, async () => {
                throw new Error("stop dispose failure");
            }),
        readManifest: async (id, name) => emptyManifest(id, name),
    });
    await host2.reload("example");
    await assert.rejects(host2.stop(), (e: unknown) =>
        aggregateContains(e, /stop dispose failure/u),
    );
});

test("Extension host snapshots public visibility atomically, ignores retirement chatter, and publishes faults and stop removal", async (t) => {
    const ext = {
        example: { enabled: true, lastKnownGoodGeneration: "a", selectedGeneration: "a" },
    };
    const objectRegistry1 = new ObjectRegistry();
    const { host: host1 } = await startHost(t, {
        extensions: ext,
        objectRegistry: objectRegistry1,
        load: async (id, name) => unregisteredGen(id, name),
        readManifest: async (id, name) => emptyManifest(id, name),
    });
    let disablePromise!: Promise<void>;
    const beforeDisable = await snapOf(host1, () => {
        disablePromise = host1.disable("example");
        return emptyUi();
    });
    await disablePromise;
    assert.deepEqual(
        [
            beforeDisable.extensions[0]?.enabled,
            beforeDisable.extensions[0]?.state,
            "retired" in (beforeDisable.extensions[0] ?? {}),
        ],
        [true, "installed", false],
    );
    const afterDisable = await snapOf(host1);
    assert.equal(afterDisable.extensions[0]?.enabled, false);
    assert.ok(afterDisable.revision > beforeDisable.revision);
    await host1.enable("example");
    await host1.reload("example");
    const rev1 = objectRegistry1.revision;
    await host1.reload("example");
    const afterRetirement = await snapOf(host1);
    assert.ok(afterRetirement.revision >= rev1);
    assert.equal("retired" in (afterRetirement.extensions[0] ?? {}), false);

    let activeGen: ExtensionGeneration | undefined;
    const { host: host2 } = await startHost(t, {
        extensions: ext,
        objectRegistry: new ObjectRegistry(),
        load: async (id, name) => (activeGen = unregisteredGen(id, name)),
        readManifest: async (id, name) => emptyManifest(id, name),
    });
    await host2.reload("example");
    const beforeFault = await snapOf(host2);
    activeGen!.fault(new Error("runtime fault"));
    const afterFault = await snapOf(host2);
    assert.deepEqual(
        [afterFault.extensions[0]?.state, afterFault.extensions[0]?.failure],
        ["active", undefined],
    );
    assert.ok(afterFault.revision > beforeFault.revision);

    let disposeCount = 0;
    const { host: host3 } = await startHost(t, {
        extensions: ext,
        objectRegistry: new ObjectRegistry(),
        load: async (id, name) =>
            unregisteredGen(id, name, async () => {
                disposeCount++;
                if (disposeCount === 1) throw new Error("retired generation dispose failure");
            }),
        readManifest: async (id, name) => emptyManifest(id, name),
    });
    await host3.reload("example");
    const beforeRetFail = await snapOf(host3);
    await host3.reload("example");
    await new Promise<void>((r) => setImmediate(r));
    const afterRetFail = await snapOf(host3);
    assert.deepEqual(
        [afterRetFail.extensions[0]?.state, afterRetFail.extensions[0]?.failure],
        ["active", undefined],
    );
    assert.ok(afterRetFail.revision >= beforeRetFail.revision);
    await host3.waitForDrain("example");
    assert.equal(disposeCount, 2);
    assert.deepEqual((await host3.list())[0]!.retired, []);

    const objectRegistry4 = new ObjectRegistry();
    const { host: host4 } = await startHost(undefined, {
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        objectRegistry: objectRegistry4,
        load: async () => {
            throw new Error("lazy catalog must not load runtime code");
        },
    });
    assert.equal((await snapOf(host4)).extensions[0]?.state, "installed");
    assert.deepEqual(
        host4.listDeclarations(POINT).map(({ extensionId }) => extensionId),
        ["example"],
    );
    const rev4 = objectRegistry4.revision;
    await host4.stop();
    assert.ok(objectRegistry4.revision > rev4);
});

test("Extension host schedules deferred recovery retry when recovery hits cooldown", async (t) => {
    t.mock.method(console, "warn", () => undefined);
    let currentGen: ExtensionGeneration | undefined;
    let loads = 0;
    const { host } = await startHost(t, {
        extensions: { example: { enabled: true, selectedGeneration: "a" } },
        load: async (id, name) => {
            loads++;
            return (currentGen = generation(id, name, () => `gen-${loads}`));
        },
    });
    assert.equal(await invokeObj(host, "example", "init"), "gen-1");
    // First fault recovers immediately (attempts = 1); second fault inside 250ms cooldown schedules deferred retry.
    currentGen!.fault(new Error("first fault"));
    await waitFor(() => loads === 2);
    currentGen!.fault(new Error("second fault within cooldown"));
    await waitFor(async () => loads === 3 && (await host.list())[0]?.state === "active");
    assert.equal(await invokeObj(host, "example", "after-deferred"), "gen-3");
});
