import assert from "node:assert/strict";
import { ExtensionSandboxHost } from "../../../../../src/extension/sandbox/bridge/index.ts";
import { ExtensionHostModuleResolver } from "../../../../../src/extension/discovery/ModuleResolver.ts";
import { access, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";

import {
    EXTENSION_API_VERSION,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
    type ExtensionConfigDeclaration,
    type ExtensionContext,
    type ExtensionPointDeclaration,
} from "@portable-devshell/extension";
import type { ExtensionWorkerSession } from "@portable-devshell/extension/worker";
import { nativeCommands } from "@portable-devshell/extension/cli";
import { applications } from "@portable-devshell/extension/web";
import type { InstanceRuntimeTransport } from "@portable-devshell/shared";

import { createControlExtensionPointRegistry } from "../../../../../src/extension/registration/Points.ts";
import { InstanceRegistry } from "../../../../../src/instance/Registry.ts";

import {
    ExtensionLoader,
} from "../../../../../src/extension/discovery/Loader.ts";
import type { ExtensionWorkerRuntime } from "../../../../../src/extension/api/cap/index.ts";
import { ExtensionPathLayout } from "../../../../../src/extension/state/Layout.ts";
import { ExtensionRegistryStore } from "../../../../../src/extension/state/Store.ts";
import { ExtensionHost } from "../../../../../src/extension/host/index.ts";
import { createTestTempDirectory } from "../../../../../../../test/TestTempDirectory.ts";

const testInstanceRuntime: InstanceRuntimeTransport = {
    async acquireReference() {
        return {};
    },
    async appendEvent() {},
    async readEvents() {
        throw new Error("Unused test instance runtime.");
    },
    async releaseReference() {},
    async subscribeEvents() {
        throw new Error("Unused test instance runtime.");
    },
};

interface LoaderHarness {
    cleanup(): Promise<void>;
    paths: ExtensionPathLayout;
    root: string;
    writeGeneration(input?: {
        apiVersion?: number | string;
        capabilities?: string[];
        config?: ExtensionConfigDeclaration;
        extensions?: Record<string, readonly ExtensionPointDeclaration[]>;
        generation?: string;
        id?: string;
        manifestId?: string;
    }): Promise<{ generation: string; id: string }>;
}

async function createHarness(): Promise<LoaderHarness> {
    const root = await createTestTempDirectory("extension-loader");
    const paths = new ExtensionPathLayout({
        dataHome: join(root, "data"),
        homeDirectory: join(root, "home"),
        runtimeRoot: join(root, "runtime"),
    });
    return {
        cleanup: async () => await rm(root, { force: true, recursive: true }),
        paths,
        root,
        async writeGeneration(input = {}) {
            const id = input.id ?? "example";
            const generation = input.generation ?? "1.0.0-a";
            const directory = paths.generationDirectory(id, generation);
            await mkdir(directory, { recursive: true });
            await writeFile(
                join(directory, "devshell-extension.json"),
                `${JSON.stringify({
                    activation: "lazy",
                    apiVersion: input.apiVersion ?? EXTENSION_API_VERSION,
                    capabilities: input.capabilities ?? [],
                    ...(input.config === undefined
                        ? {}
                        : { config: input.config }),
                    entry: "extension.mjs",
                    extensions: input.extensions ?? {},
                    id: input.manifestId ?? id,
                    name: "Example",
                    schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
                    version: "1.0.0",
                })}\n`,
                "utf8",
            );
            await writeFile(
                join(directory, "extension.mjs"),
                "export function activate() {}\n",
                "utf8",
            );
            return { generation, id };
        },
    };
}

function fakeWorker(events: string[]): ExtensionWorkerRuntime {
    return {
        async closeAll() {
            events.push("worker.closeAll");
        },
        async openSession(): Promise<ExtensionWorkerSession> {
            events.push("worker.openSession");
            let resolveClosed!: () => void;
            const closed = new Promise<void>((resolve) => {
                resolveClosed = resolve;
            });
            let isClosed = false;
            return {
                closed,
                async callTool() {
                    return {};
                },
                async close() {
                    if (isClosed) return;
                    isClosed = true;
                    resolveClosed();
                },
                environment: {
                    homeDirectory: "/home/test",
                    platform: { arch: "x64", os: "linux" },
                },
                instance: "local",
                listTools: () => [],
                workspace: "/repo",
            };
        },
        async retireInstance(instance) {
            events.push(`worker.retire:${instance}`);
        },
    };
}

test("Extension loader reads and validates a generation manifest without activating code or creating runtime state", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const { id, generation } = await harness.writeGeneration({
        extensions: {
            "cli.native-commands": [{ id: "example", title: "Example" }],
        },
    });
    let imports = 0;
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        importer: async () => {
            imports += 1;
            return { activate() {} };
        },
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
    });

    const manifest = await loader.readManifest(id, generation);

    assert.equal(manifest.id, id);
    assert.deepEqual(manifest.extensions, {
        "cli.native-commands": [{ id: "example", title: "Example" }],
    });
    assert.equal(imports, 0);
    await assert.rejects(
        access(harness.paths.runtimeDirectory(id, generation)),
    );
    await assert.rejects(access(harness.paths.dataDirectory(id)));
    await assert.rejects(access(harness.paths.stateDirectory(id)));
});

test("explicit no-sandbox runs native ESM on the main thread and retires before same-generation reactivation", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const { id, generation } = await harness.writeGeneration({
        extensions: { "cli.native-commands": [{ id: "example", title: "Example" }] },
    });
    await writeFile(join(harness.paths.generationDirectory(id, generation), "extension.mjs"), `
        import { isMainThread } from "node:worker_threads";
        import { nativeCommands } from "@portable-devshell/extension/cli";
        let active = false;
        let activations = 0;
        export function activate(context) {
            if (active) throw new Error("overlapping activation");
            active = true;
            activations++;
            context.register(nativeCommands, "example", async () => ({kind: "json", value: {isMainThread, activations}}));
        }
        export function deactivate() { active = false; }
    `);
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        sandboxEnabled: false,
        sandboxFactory: () => { throw new Error("sandbox must not be constructed"); },
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
    });
    const registry = new ExtensionRegistryStore(harness.paths.registryFile);
    await registry.write({ extensions: { [id]: { enabled: true, selectedGeneration: generation } }, schemaVersion: 1 });
    const host = new ExtensionHost({ loader, registry });
    await host.start();
    const call = async (registration: { binding: unknown }) =>
        await (registration.binding as () => Promise<unknown>)();
    try {
        const first = await host.acquireRegistration("cli.native-commands", id);
        try {
            assert.deepEqual(await call(first.registration), { kind: "json", value: { isMainThread: true, activations: 1 } });
            await assert.rejects(host.reload(id), /still in use/u);
            assert.equal(first.lease.retirementSignal.aborted, false);
        } finally { first.lease.release(); }
        await host.reload(id);
        const second = await host.acquireRegistration("cli.native-commands", id);
        try {
            assert.deepEqual(await call(second.registration), { kind: "json", value: { isMainThread: true, activations: 2 } });
            assert.equal(first.lease.retirementSignal.aborted, true);
        } finally { second.lease.release(); }
    } finally { await host.stop(); }
});

test("Extension loader returns a ready invisible candidate with narrow immutable Extension context", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const { id, generation } = await harness.writeGeneration({
        capabilities: ["worker.execute"],
        extensions: {
            "cli.native-commands": [{ id: "example", title: "Example" }],
        },
    });
    const events: string[] = [];
    let seenContext: ExtensionContext | undefined;
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        importer: async () => ({
            activate(context: ExtensionContext): void {
                seenContext = context;
                context.register(nativeCommands, "example", async () => ({
                    kind: "json",
                    value: { pong: true },
                }));
            },
            deactivate() {
                events.push("module.deactivate");
            },
        }),
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
        workerExecuteFactory: () => fakeWorker(events),
    });

    const candidate = await loader.load(id, generation);

    assert.equal(candidate.state, "ready");
    assert.equal(candidate.manifest.id, "example");
    assert.equal(Object.isFrozen(seenContext), true);
    assert.equal(Object.isFrozen(seenContext?.paths), true);
    assert.equal(Object.isFrozen(seenContext?.capabilities), true);
    assert.equal(seenContext?.id, id);
    assert.equal(seenContext?.generation, generation);
    assert.equal(seenContext?.config, undefined);
    assert.equal(seenContext?.capabilities.assets, undefined);
    assert.equal(seenContext?.capabilities.processes, undefined);
    assert.ok(seenContext?.capabilities.workerExecute);
    assert.equal(
        seenContext?.paths.codeDirectory,
        harness.paths.generationDirectory(id, generation),
    );
    assert.equal(
        seenContext?.paths.stateDirectory,
        harness.paths.stateDirectory(id),
    );
    assert.equal(
        dirname(seenContext!.paths.runtimeDirectory),
        harness.paths.runtimeDirectory(id, generation),
    );
    candidate.activate();
    const lease = candidate.acquire();
    const registration = lease.registrations.get(
        "cli.native-commands",
        "example",
    );
    assert.ok(registration);
    assert.deepEqual(
        await (
            registration.binding as (
                argv: readonly string[],
                context: unknown,
            ) => Promise<unknown>
        )([], {}),
        {
            kind: "json",
            value: { pong: true },
        },
    );
    lease.release();
    await candidate.retire();
    assert.deepEqual(events, ["module.deactivate", "worker.closeAll"]);
    const retiredRuntimeDirectory = seenContext!.paths.runtimeDirectory;
    await assert.rejects(
        access(retiredRuntimeDirectory),
    );
    // A retired run does not own the shared generation root used by its replacement.
    const runtimeRoot = harness.paths.runtimeDirectory(id, generation);
    await access(runtimeRoot);
    const replacement = await loader.load(id, generation);
    assert.notEqual(seenContext!.paths.runtimeDirectory, retiredRuntimeDirectory);
    await access(seenContext!.paths.runtimeDirectory);
    await replacement.retire();
    await assert.rejects(access(seenContext!.paths.runtimeDirectory));
    await access(runtimeRoot);
});

test("Extension loader binds execute and delegate through independent Worker authority factories", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const { id, generation } = await harness.writeGeneration({
        capabilities: ["worker.execute", "worker.delegate"],
    });
    const factoryCalls: string[] = [];
    let seenContext: ExtensionContext | undefined;
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        importer: async () => ({
            activate(context: ExtensionContext) {
                seenContext = context;
            },
        }),
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
        workerDelegateFactory: (input) => {
            factoryCalls.push(
                "delegate:" + input.extensionId + ":" + input.generation,
            );
            return fakeWorker([]);
        },
        workerExecuteFactory: (input) => {
            factoryCalls.push(
                "execute:" + input.extensionId + ":" + input.generation,
            );
            return fakeWorker([]);
        },
    });

    const candidate = await loader.load(id, generation);

    assert.deepEqual(factoryCalls, [
        "execute:" + id + ":" + generation,
        "delegate:" + id + ":" + generation,
    ]);
    assert.ok(seenContext?.capabilities.workerExecute);
    assert.ok(seenContext?.capabilities.workerDelegate);
    await candidate.retire();
});

test("Extension loader validates declared Config and injects context.config", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const declaration: ExtensionConfigDeclaration = {
        default: { enabled: false },
        schema: {
            properties: { enabled: { type: "boolean" } },
            required: ["enabled"],
            type: "object",
        },
    };
    const { id, generation } = await harness.writeGeneration({
        config: declaration,
    });
    const calls: string[] = [];
    let seenContext: ExtensionContext | undefined;
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        configFactory: (input) => {
            assert.deepEqual(input.declaration, declaration);
            assert.equal(input.extensionId, id);
            assert.equal(input.generation, generation);
            assert.equal(
                input.stateDirectory,
                harness.paths.stateDirectory(id),
            );
            return {
                close() {
                    calls.push("close");
                },
                owned: {
                    close() {},
                    async get(path) {
                        calls.push(`get:${path}`);
                        return path === `${id}.enabled` ? false : undefined;
                    },
                    onChange() {
                        return () => undefined;
                    },
                    async update() {},
                    async validate() {},
                },
                async validate() {
                    calls.push("validate");
                },
            };
        },
        importer: async () => ({
            async activate(context: ExtensionContext) {
                seenContext = context;
                assert.equal(await context.config?.get(`${id}.enabled`), false);
            },
        }),
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
    });

    const candidate = await loader.load(id, generation);
    assert.equal(candidate.state, "ready");
    assert.ok(seenContext?.config);
    assert.deepEqual(calls, ["validate", `get:${id}.enabled`]);
    await candidate.retire();
    assert.deepEqual(calls, ["validate", `get:${id}.enabled`, "close"]);
});

test("Extension loader projects scoped Core Config without owning a Config domain", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const declaration: ExtensionConfigDeclaration = {
        coreAccess: { "mcp.listenPort": "read" },
    };
    const { id, generation } = await harness.writeGeneration({
        capabilities: ["config.core"],
        config: declaration,
    });
    const calls: string[] = [];
    let seenContext: ExtensionContext | undefined;
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        configFactory: (input) => {
            assert.deepEqual(input.declaration, declaration);
            return {
                close() {
                    calls.push("close");
                },
                core: {
                    close() {},
                    async get(path) {
                        calls.push(`get:${path}`);
                        return path === "mcp.listenPort" ? 8080 : undefined;
                    },
                    onChange() {
                        return () => undefined;
                    },
                    async update() {},
                    async validate() {},
                },
                async validate() {
                    calls.push("validate");
                },
            };
        },
        importer: async () => ({
            async activate(context: ExtensionContext) {
                seenContext = context;
                assert.equal(
                    await context.capabilities.configCore?.get(
                        "mcp.listenPort",
                    ),
                    8080,
                );
            },
        }),
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
    });

    const candidate = await loader.load(id, generation);
    assert.equal(candidate.state, "ready");
    assert.equal(seenContext?.config, undefined);
    assert.ok(seenContext?.capabilities.configCore);
    assert.deepEqual(calls, ["validate", "get:mcp.listenPort"]);
    await candidate.retire();
    assert.deepEqual(calls, ["validate", "get:mcp.listenPort", "close"]);
});

test("Extension loader isolates runtime directories for overlapping loads of the same code generation", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const { id, generation } = await harness.writeGeneration();
    const runtimeDirectories: string[] = [];
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        importer: async () => ({
            async activate(context: ExtensionContext): Promise<void> {
                runtimeDirectories.push(context.paths.runtimeDirectory);
                await writeFile(
                    join(context.paths.runtimeDirectory, "marker.txt"),
                    context.paths.runtimeDirectory,
                    "utf8",
                );
            },
        }),
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
    });

    const first = await loader.load(id, generation);
    const firstRuntime = runtimeDirectories[0]!;
    const second = await loader.load(id, generation);
    const secondRuntime = runtimeDirectories[1]!;

    assert.notEqual(firstRuntime, secondRuntime);
    assert.equal(
        dirname(firstRuntime),
        harness.paths.runtimeDirectory(id, generation),
    );
    assert.equal(
        dirname(secondRuntime),
        harness.paths.runtimeDirectory(id, generation),
    );
    await access(join(firstRuntime, "marker.txt"));
    await access(join(secondRuntime, "marker.txt"));

    await first.retire();
    await assert.rejects(access(firstRuntime));
    await access(join(secondRuntime, "marker.txt"));

    await second.retire();
    await assert.rejects(access(secondRuntime));
    const runtimeRoot = harness.paths.runtimeDirectory(id, generation);
    await access(runtimeRoot);
    assert.deepEqual(await readdir(runtimeRoot), []);
});

test("Extension loader rejects incompatible API without owning the CLI command namespace", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const [apiMajor, apiMinor] = EXTENSION_API_VERSION.split(".").map(Number);
    const incompatible = await harness.writeGeneration({
        apiVersion: `${apiMajor}.${apiMinor + 1}.0`,
    });
    const cliNamedExtension = await harness.writeGeneration({ id: "status" });
    let imports = 0;
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        importer: async () => {
            imports += 1;
            return {};
        },
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
    });

    await assert.rejects(
        loader.load(incompatible.id, incompatible.generation),
        /Unsupported Extension apiVersion/u,
    );
    assert.equal(
        (
            await loader.readManifest(
                cliNamedExtension.id,
                cliNamedExtension.generation,
            )
        ).id,
        "status",
    );
    assert.equal(imports, 0);
});

test("Extension loader rejects manifest identity mismatch", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const target = await harness.writeGeneration({ manifestId: "other" });
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        importer: async () => ({ activate() {} }),
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
    });

    await assert.rejects(
        loader.load(target.id, target.generation),
        /declares id other/u,
    );
});

test("Extension loader rolls back Worker resources and runtime directory when activate throws", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const target = await harness.writeGeneration({
        capabilities: ["worker.execute"],
    });
    const events: string[] = [];
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        importer: async () => ({
            async activate(context: ExtensionContext) {
                await context.capabilities.workerExecute!.openSession({
                    workspace: "/repo",
                });
                throw new Error("activation failed");
            },
        }),
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
        workerExecuteFactory: () => fakeWorker(events),
    });

    await assert.rejects(
        loader.load(target.id, target.generation),
        /activation failed/u,
    );
    assert.deepEqual(events, ["worker.openSession", "worker.closeAll"]);
    const runtimeRoot = harness.paths.runtimeDirectory(
        target.id,
        target.generation,
    );
    await access(runtimeRoot);
    assert.deepEqual(await readdir(runtimeRoot), []);
});

test("Extension loader deactivates a module before rejecting an undeclared runtime binding", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const target = await harness.writeGeneration();
    const events: string[] = [];
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        importer: async () => ({
            activate(context: ExtensionContext) {
                context.register(nativeCommands, "example", async () => ({
                    kind: "text",
                    text: "should not register",
                }));
            },
            deactivate() {
                events.push("module.deactivate");
            },
        }),
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
        workerExecuteFactory: () => fakeWorker(events),
    });

    await assert.rejects(
        loader.load(target.id, target.generation),
        /registered undeclared cli\.native-commands\/example/u,
    );
    assert.deepEqual(events, ["module.deactivate"]);
});

test("Extension loader separates Instance generation notification from host-managed Worker cleanup", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const target = await harness.writeGeneration({
        capabilities: ["worker.execute"],
    });
    const events: string[] = [];
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        importer: async () => ({
            activate() {},
            instanceGenerationRetired(event: { instance: string }) {
                events.push(`module.retire:${event.instance}`);
            },
        }),
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
        workerExecuteFactory: () => fakeWorker(events),
    });
    const candidate = await loader.load(target.id, target.generation);
    candidate.activate();

    await candidate.instanceGenerationRetired({ instance: "local" });
    assert.deepEqual(events, ["module.retire:local"]);

    await candidate.retireInstanceHostResources("local");
    assert.deepEqual(events, ["module.retire:local", "worker.retire:local"]);
    await candidate.retire();
});

test("Extension loader notifies retired Context environments without touching Worker lifetime", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const target = await harness.writeGeneration({
        capabilities: ["worker.execute"],
    });
    const events: string[] = [];
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        importer: async () => ({
            activate() {},
            contextEnvironmentRetired(input: {
                ctxId: string;
                instance: string;
                reason: "disabled" | "expired";
            }) {
                events.push(
                    "module.retire-context:" +
                        input.instance +
                        ":" +
                        input.ctxId +
                        ":" +
                        input.reason,
                );
            },
        }),
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
        workerExecuteFactory: () => fakeWorker(events),
    });
    const candidate = await loader.load(target.id, target.generation);
    candidate.activate();

    await candidate.contextEnvironmentRetired({
        ctxId: "ctx-one",
        instance: "local",
        reason: "disabled",
    });

    assert.deepEqual(events, ["module.retire-context:local:ctx-one:disabled"]);
    await candidate.retire();
});

test("Extension loader rejects Web file bindings escaping the immutable generation", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const target = await harness.writeGeneration({
        extensions: {
            "web.applications": [{ id: "example", title: "Example" }],
        },
    });
    const events: string[] = [];
    const loader = new ExtensionLoader({
        readToolCalls: async () => [],
        importer: async () => ({
            activate(context: ExtensionContext) {
                context.register(applications, "example", {
                    source: { directory: "../outside", kind: "files" },
                });
            },
            deactivate() {
                events.push("module.deactivate");
            },
        }),
        instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]),
        paths: harness.paths,
        points: createControlExtensionPointRegistry(),
        workerExecuteFactory: () => fakeWorker(events),
    });

    await assert.rejects(
        loader.load(target.id, target.generation),
        /escapes the Extension code directory/u,
    );
    assert.deepEqual(events, ["module.deactivate"]);
});

for (const stage of ["validate", "configFactory", "workerDelegateFactory"] as const) {
    test(`Loader rolls back ${stage} failure without deleting a live sibling run`, async (t) => {
        const harness = await createHarness();
        t.after(harness.cleanup);
        const { id, generation } = await harness.writeGeneration({
            config: { default: {}, schema: { type: "object" } },
            capabilities: ["worker.execute", "worker.delegate"],
        });
        const events: string[] = [];
        let fail = false;
        let imports = 0;
        const failure = new Error(`${stage} failed`);
        const loader = new ExtensionLoader({
            readToolCalls: async () => [],
            importer: async () => { imports++; return { activate() {} }; },
            instanceRuntime: () => testInstanceRuntime,
            instances: new InstanceRegistry([]), paths: harness.paths,
            points: createControlExtensionPointRegistry(),
            configFactory: () => {
                if (fail && stage === "configFactory") throw failure;
                return {
                    close: () => { events.push("config.close"); },
                    validate: async () => { if (fail && stage === "validate") throw failure; },
                };
            },
            workerExecuteFactory: () => fakeWorker(events),
            workerDelegateFactory: () => {
                if (fail && stage === "workerDelegateFactory") throw failure;
                return fakeWorker(events);
            },
        });
        // First failure must leave an empty generation root, including validation.
        fail = true;
        await assert.rejects(loader.load(id, generation), failure);
        const runtimeRoot = harness.paths.runtimeDirectory(id, generation);
        assert.deepEqual(await readdir(runtimeRoot), []);
        assert.equal(imports, 0);
        const expected: Record<typeof stage, string[]> = {
            validate: ["config.close"], configFactory: [],
            workerDelegateFactory: ["worker.closeAll", "config.close"],
        };
        assert.deepEqual(events, expected[stage]);
        fail = false;
        const live = await loader.load(id, generation);
        const entries = await readdir(runtimeRoot);
        assert.equal(entries.length, 1);
        await writeFile(join(runtimeRoot, entries[0]!, "marker"), "live");
        fail = true;
        await assert.rejects(loader.load(id, generation), failure);
        assert.deepEqual(await readdir(runtimeRoot), entries);
        await access(join(runtimeRoot, entries[0]!, "marker"));
        await live.retire();
        assert.deepEqual(await readdir(runtimeRoot), []);
    });
}

test("Loader constructs the logger before allocating capability or runtime resources", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const { id, generation } = await harness.writeGeneration({ config: { default: {}, schema: { type: "object" } }, capabilities: ["worker.execute", "worker.delegate"] });
    const failure = new Error("logger factory failed");
    let configs = 0;
    const loader = new ExtensionLoader({
        readToolCalls: async () => [], instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]), paths: harness.paths,
        points: createControlExtensionPointRegistry(),
        loggerFactory: () => { throw failure; },
        configFactory: () => { configs++; return { close() {}, validate: async () => {} }; },
    });
    await assert.rejects(loader.load(id, generation), failure);
    assert.equal(configs, 0);
    await assert.rejects(access(harness.paths.runtimeDirectory(id, generation)), { code: "ENOENT" });
});

test("Loader preserves validation and cleanup errors and still removes its run", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const { id, generation } = await harness.writeGeneration({ config: { default: {}, schema: { type: "object" } }, capabilities: ["worker.execute", "worker.delegate"] });
    const validation = new Error("invalid config");
    const cleanup = new Error("config close failed");
    const loader = new ExtensionLoader({
        readToolCalls: async () => [], instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]), paths: harness.paths,
        points: createControlExtensionPointRegistry(),
        configFactory: () => ({ close() { throw cleanup; }, validate: async () => { throw validation; } }),
    });
    await assert.rejects(loader.load(id, generation), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(error.errors, [validation, cleanup]);
        return true;
    });
    assert.deepEqual(await readdir(harness.paths.runtimeDirectory(id, generation)), []);
});

test("Sandbox activation failure and disposal remove only their own run directories", async (t) => {
    const harness = await createHarness();
    t.after(harness.cleanup);
    const { id, generation } = await harness.writeGeneration();
    const loader = new ExtensionLoader({
        readToolCalls: async () => [], instanceRuntime: () => testInstanceRuntime,
        instances: new InstanceRegistry([]), paths: harness.paths,
        points: createControlExtensionPointRegistry(),
    });
    const live = await loader.load(id, generation);
    t.after(async () => await live.retire());
    const runtimeRoot = harness.paths.runtimeDirectory(id, generation);
    const entries = await readdir(runtimeRoot);
    assert.equal(entries.length, 1);
    await writeFile(join(runtimeRoot, entries[0]!, "marker"), "live");
    await writeFile(join(harness.paths.generationDirectory(id, generation), "extension.mjs"),
        'export function activate() { throw new Error("sandbox activation failed"); }\n');
    await assert.rejects(loader.load(id, generation), /sandbox activation failed/);
    assert.deepEqual(await readdir(runtimeRoot), entries);
    await access(join(runtimeRoot, entries[0]!, "marker"));
    await live.retire();
    assert.deepEqual(await readdir(runtimeRoot), []);
});

for (const stage of ["sandboxFactory", "hostModuleResolver"] as const) {
    test(`Loader owns assembled resources when ${stage} throws`, async (t) => {
        const harness = await createHarness();
        t.after(harness.cleanup);
        const { id, generation } = await harness.writeGeneration({ config: { default: {}, schema: { type: "object" } }, capabilities: ["worker.execute", "worker.delegate"] });
        const events: string[] = [];
        const failure = new Error("preactivation failed");
        let fail = true;
        let databaseCloses = 0; let processCloses = 0;
        const resolver = new ExtensionHostModuleResolver();
        t.after(() => resolver.dispose());
        const register = resolver.register.bind(resolver);
        resolver.register = (...args) => { if (fail) throw failure; return register(...args); };
        const loader = new ExtensionLoader({
            readToolCalls: async () => [], instanceRuntime: () => testInstanceRuntime,
            instances: new InstanceRegistry([]), paths: harness.paths, points: createControlExtensionPointRegistry(),
            configFactory: () => ({ close: () => { events.push("config.close"); }, validate: async () => {} }),
            workerExecuteFactory: () => fakeWorker(events), workerDelegateFactory: () => fakeWorker(events),
            ...(stage === "sandboxFactory" ? { sandboxFactory: (options) => {
                if (fail) {
                    const database = options.database!;
                    const closeDatabase = database.closeAll.bind(database);
                    database.closeAll = () => { databaseCloses++; closeDatabase(); };
                    const processes = options.processes as unknown as { closeAll(): Promise<void> };
                    const closeProcesses = processes.closeAll.bind(processes);
                    processes.closeAll = async () => { processCloses++; await closeProcesses(); };
                    throw failure;
                }
                return new ExtensionSandboxHost(options);
            } }
                : { importer: async () => ({ activate() {} }), hostModuleResolver: resolver }),
        });
        await assert.rejects(loader.load(id, generation), failure);
        assert.deepEqual(events, ["config.close", "worker.closeAll", "worker.closeAll"]);
        const root = harness.paths.runtimeDirectory(id, generation);
        assert.deepEqual(await readdir(root), []);
        fail = false;
        const sibling = await loader.load(id, generation);
        const runs = await readdir(root);
        assert.equal(runs.length, 1);
        await writeFile(join(root, runs[0]!, "marker"), "live");
        fail = true;
        events.length = 0;
        await assert.rejects(loader.load(id, generation), failure);
        assert.deepEqual(events, ["config.close", "worker.closeAll", "worker.closeAll"]);
        assert.deepEqual(await readdir(root), runs);
        assert.equal(databaseCloses, stage === "sandboxFactory" ? 2 : 0);
        assert.equal(processCloses, stage === "sandboxFactory" ? 2 : 0);
        await access(join(root, runs[0]!, "marker"));
        await sibling.retire();
        assert.deepEqual(await readdir(root), []);
    });
}

for (const activationFails of [false, true]) {
    test(`synchronous deactivate throw preserves cleanup after activation failure=${activationFails}`, async (t) => {
        const harness = await createHarness(); t.after(harness.cleanup);
        const { id, generation } = await harness.writeGeneration({ config: { default: {}, schema: { type: "object" } }, capabilities: ["worker.execute", "worker.delegate"] });
        const events: string[] = [];
        const deactivate = new Error("sync deactivate failed");
        const activate = new Error("activate failed");
        const loader = new ExtensionLoader({
            readToolCalls: async () => [], instanceRuntime: () => testInstanceRuntime,
            instances: new InstanceRegistry([]), paths: harness.paths, points: createControlExtensionPointRegistry(),
            configFactory: () => ({ close: () => { events.push("config.close"); }, validate: async () => {} }),
            workerExecuteFactory: () => fakeWorker(events), workerDelegateFactory: () => fakeWorker(events),
            importer: async () => ({ activate() { if (activationFails) throw activate; }, deactivate() { events.push("deactivate"); throw deactivate; } }),
        });
        const failure = activationFails ? loader.load(id, generation) : (await loader.load(id, generation)).retire();
        await assert.rejects(failure, (error: unknown) => {
            assert.deepEqual(error instanceof AggregateError ? error.errors : [error], activationFails ? [activate, deactivate] : [deactivate]);
            return true;
        });
        assert.deepEqual(events, ["deactivate", "config.close", "worker.closeAll", "worker.closeAll"]);
        assert.deepEqual(await readdir(harness.paths.runtimeDirectory(id, generation)), []);
    });
}
