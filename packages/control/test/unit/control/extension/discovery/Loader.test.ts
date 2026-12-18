import assert from "node:assert/strict";
import { access, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import {
    EXTENSION_API_VERSION,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
    type ExtensionConfigDeclaration,
    type ExtensionContext,
    type ExtensionPointDeclaration,
} from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import type { CodeObjectBinding } from "@portable-devshell/extension/code";
import { applications } from "@portable-devshell/extension/web";
import type { ExtensionWorkerSession } from "@portable-devshell/extension/worker";
import type { InstanceRuntimeTransport } from "@portable-devshell/shared";

import type { ExtensionWorkerRuntime } from "../../../../../src/extension/api/cap/index.ts";
import {
    ExtensionLoader,
    type ExtensionLoaderOptions,
} from "../../../../../src/extension/discovery/Loader.ts";
import { ExtensionHostModuleResolver } from "../../../../../src/extension/discovery/ModuleResolver.ts";
import { ExtensionHost } from "../../../../../src/extension/host/index.ts";
import { createControlExtensionPointRegistry } from "../../../../../src/extension/registration/Points.ts";
import { ExtensionSandboxHost } from "../../../../../src/extension/sandbox/bridge/index.ts";
import { ExtensionPathLayout } from "../../../../../src/extension/state/Layout.ts";
import { createExtensionRegistryPort } from "../../../../../src/extension/state/Model.ts";
import { ObjectRegistry } from "../../../../../src/object/Public.ts";
import { InstanceRegistry } from "../../../../../src/instance/Registry.ts";
import { createTestTempDirectory } from "../../../../../../../test/TestTempDirectory.ts";
import { capCtx, capDecl } from "../host/SandboxHarness.ts";

const POINT = capabilityObjects.id;
const testInstanceRuntime: InstanceRuntimeTransport = {
    acquireReference: async () => ({}),
    appendEvent: async () => {},
    readEvents: async () => {
        throw new Error("Unused test instance runtime.");
    },
    releaseReference: async () => {},
    subscribeEvents: async () => {
        throw new Error("Unused test instance runtime.");
    },
};

async function createHarness(t: TestContext) {
    const root = await createTestTempDirectory("extension-loader");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const paths = new ExtensionPathLayout({
        dataHome: join(root, "data"),
        homeDirectory: join(root, "home"),
        runtimeRoot: join(root, "runtime"),
    });
    return {
        loader: (overrides: Partial<ExtensionLoaderOptions> = {}) =>
            new ExtensionLoader({
                instanceRuntime: () => testInstanceRuntime,
                instances: new InstanceRegistry([]),
                paths,
                points: createControlExtensionPointRegistry(),
                readToolCalls: async () => [],
                ...overrides,
            }),
        paths,
        root,
        async writeGeneration(
            input: {
                apiVersion?: number | string;
                capabilities?: string[];
                config?: ExtensionConfigDeclaration;
                extensions?: Record<string, readonly ExtensionPointDeclaration[]>;
                generation?: string;
                id?: string;
                manifestId?: string;
            } = {},
        ) {
            const id = input.id ?? "example",
                generation = input.generation ?? "1.0.0-a";
            const directory = paths.generationDirectory(id, generation);
            await mkdir(directory, { recursive: true });
            await writeFile(
                join(directory, "devshell-extension.json"),
                `${JSON.stringify({
                    activation: "lazy",
                    apiVersion: input.apiVersion ?? EXTENSION_API_VERSION,
                    capabilities: input.capabilities ?? [],
                    ...(input.config ? { config: input.config } : {}),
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
        closeAll: async () => {
            events.push("worker.closeAll");
        },
        async openSession(): Promise<ExtensionWorkerSession> {
            events.push("worker.openSession");
            let resolveClosed!: () => void;
            const closed = new Promise<void>((r) => {
                resolveClosed = r;
            });
            let isClosed = false;
            return {
                callTool: async () => ({}),
                async close() {
                    if (isClosed) return;
                    isClosed = true;
                    resolveClosed();
                },
                closed,
                environment: {
                    homeDirectory: "/home/test",
                    platform: { arch: "x64", os: "linux" },
                },
                instance: "local",
                listTools: () => [],
                workspace: "/repo",
            };
        },
        retireInstance: async (instance) => {
            events.push(`worker.retire:${instance}`);
        },
    };
}

test("Extension loader reads and validates a generation manifest without activating code or creating runtime state", async (t) => {
    const h = await createHarness(t);
    const decl = capDecl("example");
    const { id, generation } = await h.writeGeneration({ extensions: { [POINT]: [decl] } });
    let imports = 0;
    const loader = h.loader({
        importer: async () => {
            imports += 1;
            return { activate() {} };
        },
    });

    const manifest = await loader.readManifest(id, generation);
    assert.equal(manifest.id, id);
    assert.deepEqual(manifest.extensions, { [POINT]: [decl] });
    assert.equal(imports, 0);
    await assert.rejects(access(h.paths.runtimeDirectory(id, generation)));
    await assert.rejects(access(h.paths.dataDirectory(id)));
    await assert.rejects(access(h.paths.stateDirectory(id)));
});

test("explicit no-sandbox runs native ESM on the main thread and retires before same-generation reactivation", async (t) => {
    const h = await createHarness(t);
    const { id, generation } = await h.writeGeneration({
        extensions: { [POINT]: [capDecl("example")] },
    });
    await writeFile(
        join(h.paths.generationDirectory(id, generation), "extension.mjs"),
        `
        import { isMainThread } from "node:worker_threads";
        import { objects } from "@portable-devshell/extension/capability";
        let active = false, activations = 0;
        export function activate(context) {
            if (active) throw new Error("overlapping activation");
            active = true; activations++;
            context.register(objects, "example", { invoke: async () => ({ activations, isMainThread }) });
        }
        export function deactivate() { active = false; }
    `,
    );
    const loader = h.loader({
        sandboxEnabled: false,
        sandboxFactory: () => {
            throw new Error("sandbox must not be constructed");
        },
    });
    const objectRegistry = new ObjectRegistry();
    const registry = createExtensionRegistryPort(objectRegistry);
    await registry.write({
        extensions: { [id]: { enabled: true, selectedGeneration: generation } },
        schemaVersion: 1,
    });
    const host = new ExtensionHost({ loader, objectRegistry, registry });
    await host.start();
    const call = (registration: { binding: unknown }) =>
        (registration.binding as CodeObjectBinding).invoke("run", {}, capCtx());
    try {
        const first = await host.acquireRegistration(POINT, id);
        try {
            assert.deepEqual(await call(first.registration), {
                activations: 1,
                isMainThread: true,
            });
            await assert.rejects(host.reload(id), /still in use/u);
            assert.equal(first.lease.retirementSignal.aborted, false);
        } finally {
            first.lease.release();
        }
        await host.reload(id);
        const second = await host.acquireRegistration(POINT, id);
        try {
            assert.deepEqual(await call(second.registration), {
                activations: 2,
                isMainThread: true,
            });
            assert.equal(first.lease.retirementSignal.aborted, true);
        } finally {
            second.lease.release();
        }
    } finally {
        await host.stop();
    }
});

test("Extension loader returns a ready invisible candidate with narrow immutable Extension context", async (t) => {
    const h = await createHarness(t);
    const { id, generation } = await h.writeGeneration({
        capabilities: ["worker.execute"],
        extensions: { [POINT]: [capDecl("example")] },
    });
    const events: string[] = [];
    let seenContext: ExtensionContext | undefined;
    const loader = h.loader({
        importer: async () => ({
            activate(context: ExtensionContext) {
                seenContext = context;
                context.register(capabilityObjects, "example", {
                    invoke: async () => ({ pong: true }),
                });
            },
            deactivate() {
                events.push("module.deactivate");
            },
        }),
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
    assert.equal(seenContext?.paths.codeDirectory, h.paths.generationDirectory(id, generation));
    assert.equal(seenContext?.paths.stateDirectory, h.paths.stateDirectory(id));
    assert.equal(
        dirname(seenContext!.paths.runtimeDirectory),
        h.paths.runtimeDirectory(id, generation),
    );

    candidate.activate();
    const lease = candidate.acquire();
    const registration = lease.registrations.get(POINT, "example");
    assert.ok(registration);
    assert.deepEqual(
        await (registration.binding as CodeObjectBinding).invoke("run", {}, capCtx()),
        { pong: true },
    );
    lease.release();
    await candidate.retire();
    assert.deepEqual(events, ["module.deactivate", "worker.closeAll"]);
    const retiredDir = seenContext!.paths.runtimeDirectory;
    await assert.rejects(access(retiredDir));
    const runtimeRoot = h.paths.runtimeDirectory(id, generation);
    await access(runtimeRoot);
    const replacement = await loader.load(id, generation);
    assert.notEqual(seenContext!.paths.runtimeDirectory, retiredDir);
    await access(seenContext!.paths.runtimeDirectory);
    await replacement.retire();
    await assert.rejects(access(seenContext!.paths.runtimeDirectory));
    await access(runtimeRoot);
});

test("Extension loader binds execute and delegate through independent Worker authority factories", async (t) => {
    const h = await createHarness(t);
    const { id, generation } = await h.writeGeneration({
        capabilities: ["worker.execute", "worker.delegate"],
    });
    const factoryCalls: string[] = [];
    let seenContext: ExtensionContext | undefined;
    const loader = h.loader({
        importer: async () => ({
            activate(c: ExtensionContext) {
                seenContext = c;
            },
        }),
        workerDelegateFactory: (i) => {
            factoryCalls.push(`delegate:${i.extensionId}:${i.generation}`);
            return fakeWorker([]);
        },
        workerExecuteFactory: (i) => {
            factoryCalls.push(`execute:${i.extensionId}:${i.generation}`);
            return fakeWorker([]);
        },
    });
    const candidate = await loader.load(id, generation);
    assert.deepEqual(factoryCalls, [`execute:${id}:${generation}`, `delegate:${id}:${generation}`]);
    assert.ok(seenContext?.capabilities.workerExecute);
    assert.ok(seenContext?.capabilities.workerDelegate);
    await candidate.retire();
});

test("Extension loader validates declared Config and projects scoped Core Config independently", async (t) => {
    const h = await createHarness(t);
    const ownDecl: ExtensionConfigDeclaration = {
        default: { enabled: false },
        schema: {
            properties: { enabled: { type: "boolean" } },
            required: ["enabled"],
            type: "object",
        },
    };
    const ownTarget = await h.writeGeneration({ config: ownDecl, id: "own" });
    const ownCalls: string[] = [];
    let ownCtx: ExtensionContext | undefined;
    const ownCandidate = await h
        .loader({
            configFactory: (i) => {
                assert.deepEqual(i.declaration, ownDecl);
                assert.equal(i.extensionId, ownTarget.id);
                assert.equal(i.generation, ownTarget.generation);
                assert.equal(i.stateDirectory, h.paths.stateDirectory(ownTarget.id));
                return {
                    close() {
                        ownCalls.push("close");
                    },
                    owned: {
                        close() {},
                        get: async (p) => {
                            ownCalls.push(`get:${p}`);
                            return p === `${ownTarget.id}.enabled` ? false : undefined;
                        },
                        onChange: () => () => undefined,
                        update: async () => {},
                        validate: async () => {},
                    },
                    validate: async () => {
                        ownCalls.push("validate");
                    },
                };
            },
            importer: async () => ({
                async activate(c: ExtensionContext) {
                    ownCtx = c;
                    assert.equal(await c.config?.get(`${ownTarget.id}.enabled`), false);
                },
            }),
        })
        .load(ownTarget.id, ownTarget.generation);
    assert.equal(ownCandidate.state, "ready");
    assert.ok(ownCtx?.config);
    assert.deepEqual(ownCalls, ["validate", `get:${ownTarget.id}.enabled`]);
    await ownCandidate.retire();
    assert.deepEqual(ownCalls, ["validate", `get:${ownTarget.id}.enabled`, "close"]);

    const coreDecl: ExtensionConfigDeclaration = { coreAccess: { "mcp.listenPort": "read" } };
    const coreTarget = await h.writeGeneration({
        capabilities: ["config.core"],
        config: coreDecl,
        id: "core",
    });
    const coreCalls: string[] = [];
    let coreCtx: ExtensionContext | undefined;
    const coreCandidate = await h
        .loader({
            configFactory: (i) => {
                assert.deepEqual(i.declaration, coreDecl);
                return {
                    close() {
                        coreCalls.push("close");
                    },
                    core: {
                        close() {},
                        get: async (p) => {
                            coreCalls.push(`get:${p}`);
                            return p === "mcp.listenPort" ? 8080 : undefined;
                        },
                        onChange: () => () => undefined,
                        update: async () => {},
                        validate: async () => {},
                    },
                    validate: async () => {
                        coreCalls.push("validate");
                    },
                };
            },
            importer: async () => ({
                async activate(c: ExtensionContext) {
                    coreCtx = c;
                    assert.equal(await c.capabilities.configCore?.get("mcp.listenPort"), 8080);
                },
            }),
        })
        .load(coreTarget.id, coreTarget.generation);
    assert.equal(coreCandidate.state, "ready");
    assert.equal(coreCtx?.config, undefined);
    assert.ok(coreCtx?.capabilities.configCore);
    assert.deepEqual(coreCalls, ["validate", "get:mcp.listenPort"]);
    await coreCandidate.retire();
    assert.deepEqual(coreCalls, ["validate", "get:mcp.listenPort", "close"]);
});

test("Extension loader isolates runtime directories for overlapping loads of the same code generation", async (t) => {
    const h = await createHarness(t);
    const { id, generation } = await h.writeGeneration();
    const dirs: string[] = [];
    const loader = h.loader({
        importer: async () => ({
            async activate(context: ExtensionContext) {
                dirs.push(context.paths.runtimeDirectory);
                await writeFile(
                    join(context.paths.runtimeDirectory, "marker.txt"),
                    context.paths.runtimeDirectory,
                    "utf8",
                );
            },
        }),
    });
    const first = await loader.load(id, generation);
    const second = await loader.load(id, generation);
    const [d1, d2] = dirs as [string, string];
    assert.notEqual(d1, d2);
    assert.equal(dirname(d1), h.paths.runtimeDirectory(id, generation));
    assert.equal(dirname(d2), h.paths.runtimeDirectory(id, generation));
    await access(join(d1, "marker.txt"));
    await access(join(d2, "marker.txt"));
    await first.retire();
    await assert.rejects(access(d1));
    await access(join(d2, "marker.txt"));
    await second.retire();
    await assert.rejects(access(d2));
    assert.deepEqual(await readdir(h.paths.runtimeDirectory(id, generation)), []);
});

test("Extension loader rejects incompatible API and manifest identity mismatch without importing code", async (t) => {
    const h = await createHarness(t);
    const [apiMajor, apiMinor] = EXTENSION_API_VERSION.split(".").map(Number);
    const incompatible = await h.writeGeneration({ apiVersion: `${apiMajor}.${apiMinor! + 1}.0` });
    const cliNamed = await h.writeGeneration({ id: "status" });
    const mismatched = await h.writeGeneration({ id: "mismatch", manifestId: "other" });
    let imports = 0;
    const loader = h.loader({
        importer: async () => {
            imports += 1;
            return { activate() {} };
        },
    });

    await assert.rejects(
        loader.load(incompatible.id, incompatible.generation),
        /Unsupported Extension apiVersion/u,
    );
    assert.equal((await loader.readManifest(cliNamed.id, cliNamed.generation)).id, "status");
    await assert.rejects(loader.load(mismatched.id, mismatched.generation), /declares id other/u);
    assert.equal(imports, 0);
});

test("Extension loader rolls back resources on activation failure, undeclared binding, and Web path escape", async (t) => {
    const h = await createHarness(t);
    const t1 = await h.writeGeneration({ capabilities: ["worker.execute"], id: "actfail" });
    const e1: string[] = [];
    await assert.rejects(
        h
            .loader({
                importer: async () => ({
                    async activate(c: ExtensionContext) {
                        await c.capabilities.workerExecute!.openSession({ workspace: "/repo" });
                        throw new Error("activation failed");
                    },
                }),
                workerExecuteFactory: () => fakeWorker(e1),
            })
            .load(t1.id, t1.generation),
        /activation failed/u,
    );
    assert.deepEqual(e1, ["worker.openSession", "worker.closeAll"]);
    assert.deepEqual(await readdir(h.paths.runtimeDirectory(t1.id, t1.generation)), []);

    const t2 = await h.writeGeneration({ id: "undeclared" });
    const e2: string[] = [];
    await assert.rejects(
        h
            .loader({
                importer: async () => ({
                    activate(c: ExtensionContext) {
                        c.register(capabilityObjects, "undeclared", { invoke: async () => "nope" });
                    },
                    deactivate() {
                        e2.push("module.deactivate");
                    },
                }),
                workerExecuteFactory: () => fakeWorker(e2),
            })
            .load(t2.id, t2.generation),
        /registered undeclared capability\.objects\/undeclared/u,
    );
    assert.deepEqual(e2, ["module.deactivate"]);

    const t3 = await h.writeGeneration({
        extensions: { "web.applications": [{ id: "escape", title: "Escape" }] },
        id: "escape",
    });
    const e3: string[] = [];
    await assert.rejects(
        h
            .loader({
                importer: async () => ({
                    activate(c: ExtensionContext) {
                        c.register(applications, "escape", {
                            source: { directory: "../outside", kind: "files" },
                        });
                    },
                    deactivate() {
                        e3.push("module.deactivate");
                    },
                }),
                workerExecuteFactory: () => fakeWorker(e3),
            })
            .load(t3.id, t3.generation),
        /escapes the Extension code directory/u,
    );
    assert.deepEqual(e3, ["module.deactivate"]);
});

test("Extension loader separates Instance and Context retirement hooks from host-managed Worker cleanup", async (t) => {
    const h = await createHarness(t);
    const { id, generation } = await h.writeGeneration({ capabilities: ["worker.execute"] });
    const events: string[] = [];
    const candidate = await h
        .loader({
            importer: async () => ({
                activate() {},
                contextEnvironmentRetired(i: {
                    ctxId: string;
                    instance: string;
                    reason: "disabled" | "expired";
                }) {
                    events.push(`module.retire-context:${i.instance}:${i.ctxId}:${i.reason}`);
                },
                instanceGenerationRetired(e: { instance: string }) {
                    events.push(`module.retire:${e.instance}`);
                },
            }),
            workerExecuteFactory: () => fakeWorker(events),
        })
        .load(id, generation);
    candidate.activate();

    await candidate.instanceGenerationRetired({ instance: "local" });
    assert.deepEqual(events, ["module.retire:local"]);
    await candidate.contextEnvironmentRetired({
        ctxId: "ctx-one",
        instance: "local",
        reason: "disabled",
    });
    assert.deepEqual(events, [
        "module.retire:local",
        "module.retire-context:local:ctx-one:disabled",
    ]);
    await candidate.retireInstanceHostResources("local");
    assert.deepEqual(events, [
        "module.retire:local",
        "module.retire-context:local:ctx-one:disabled",
        "worker.retire:local",
    ]);
    await candidate.retire();
});

for (const stage of ["validate", "configFactory", "workerDelegateFactory"] as const) {
    test(`Loader rolls back ${stage} failure without deleting a live sibling run`, async (t) => {
        const h = await createHarness(t);
        const { id, generation } = await h.writeGeneration({
            capabilities: ["worker.execute", "worker.delegate"],
            config: { default: {}, schema: { type: "object" } },
        });
        const events: string[] = [],
            failure = new Error(`${stage} failed`);
        let fail = true,
            imports = 0;
        const loader = h.loader({
            configFactory: () => {
                if (fail && stage === "configFactory") throw failure;
                return {
                    close: () => {
                        events.push("config.close");
                    },
                    validate: async () => {
                        if (fail && stage === "validate") throw failure;
                    },
                };
            },
            importer: async () => {
                imports++;
                return { activate() {} };
            },
            workerDelegateFactory: () => {
                if (fail && stage === "workerDelegateFactory") throw failure;
                return fakeWorker(events);
            },
            workerExecuteFactory: () => fakeWorker(events),
        });
        await assert.rejects(loader.load(id, generation), failure);
        const runtimeRoot = h.paths.runtimeDirectory(id, generation);
        assert.deepEqual(await readdir(runtimeRoot), []);
        assert.equal(imports, 0);
        assert.deepEqual(
            events,
            {
                configFactory: [],
                validate: ["config.close"],
                workerDelegateFactory: ["worker.closeAll", "config.close"],
            }[stage],
        );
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

test("Loader constructs logger first, preserves validation+cleanup errors, and isolates sandbox run directories", async (t) => {
    const h = await createHarness(t);
    const t1 = await h.writeGeneration({
        capabilities: ["worker.execute", "worker.delegate"],
        config: { default: {}, schema: { type: "object" } },
        id: "logfirst",
    });
    const logErr = new Error("logger factory failed");
    let configs = 0;
    await assert.rejects(
        h
            .loader({
                configFactory: () => {
                    configs++;
                    return { close() {}, validate: async () => {} };
                },
                loggerFactory: () => {
                    throw logErr;
                },
            })
            .load(t1.id, t1.generation),
        logErr,
    );
    assert.equal(configs, 0);
    await assert.rejects(access(h.paths.runtimeDirectory(t1.id, t1.generation)), {
        code: "ENOENT",
    });

    const t2 = await h.writeGeneration({
        capabilities: ["worker.execute", "worker.delegate"],
        config: { default: {}, schema: { type: "object" } },
        id: "aggerr",
    });
    const validation = new Error("invalid config"),
        cleanup = new Error("config close failed");
    await assert.rejects(
        h
            .loader({
                configFactory: () => ({
                    close() {
                        throw cleanup;
                    },
                    validate: async () => {
                        throw validation;
                    },
                }),
            })
            .load(t2.id, t2.generation),
        (error) => {
            assert.ok(error instanceof AggregateError);
            assert.deepEqual(error.errors, [validation, cleanup]);
            return true;
        },
    );
    assert.deepEqual(await readdir(h.paths.runtimeDirectory(t2.id, t2.generation)), []);

    const t3 = await h.writeGeneration({ id: "sbxfail" });
    const sbxLoader = h.loader();
    const live = await sbxLoader.load(t3.id, t3.generation);
    t.after(async () => await live.retire());
    const root3 = h.paths.runtimeDirectory(t3.id, t3.generation);
    const runs = await readdir(root3);
    assert.equal(runs.length, 1);
    await writeFile(join(root3, runs[0]!, "marker"), "live");
    await writeFile(
        join(h.paths.generationDirectory(t3.id, t3.generation), "extension.mjs"),
        'export function activate() { throw new Error("sandbox activation failed"); }\n',
    );
    await assert.rejects(sbxLoader.load(t3.id, t3.generation), /sandbox activation failed/);
    assert.deepEqual(await readdir(root3), runs);
    await access(join(root3, runs[0]!, "marker"));
    await live.retire();
    assert.deepEqual(await readdir(root3), []);
});

for (const stage of ["sandboxFactory", "hostModuleResolver"] as const) {
    test(`Loader owns assembled resources when ${stage} throws`, async (t) => {
        const h = await createHarness(t);
        const { id, generation } = await h.writeGeneration({
            capabilities: ["worker.execute", "worker.delegate"],
            config: { default: {}, schema: { type: "object" } },
        });
        const events: string[] = [],
            failure = new Error("preactivation failed");
        let fail = true,
            databaseCloses = 0,
            processCloses = 0;
        const resolver = new ExtensionHostModuleResolver();
        t.after(() => resolver.dispose());
        const origRegister = resolver.register.bind(resolver);
        resolver.register = (...args) => {
            if (fail) throw failure;
            return origRegister(...args);
        };
        const loader = h.loader({
            configFactory: () => ({
                close: () => {
                    events.push("config.close");
                },
                validate: async () => {},
            }),
            workerDelegateFactory: () => fakeWorker(events),
            workerExecuteFactory: () => fakeWorker(events),
            ...(stage === "sandboxFactory"
                ? {
                      sandboxFactory: (options) => {
                          if (fail) {
                              const db = options.database!,
                                  closeDb = db.closeAll.bind(db);
                              db.closeAll = () => {
                                  databaseCloses++;
                                  closeDb();
                              };
                              const procs = options.processes as unknown as {
                                      closeAll(): Promise<void>;
                                  },
                                  closeProcs = procs.closeAll.bind(procs);
                              procs.closeAll = async () => {
                                  processCloses++;
                                  await closeProcs();
                              };
                              throw failure;
                          }
                          return new ExtensionSandboxHost(options);
                      },
                  }
                : { hostModuleResolver: resolver, importer: async () => ({ activate() {} }) }),
        });
        await assert.rejects(loader.load(id, generation), failure);
        assert.deepEqual(events, ["config.close", "worker.closeAll", "worker.closeAll"]);
        const root = h.paths.runtimeDirectory(id, generation);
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
        const h = await createHarness(t);
        const { id, generation } = await h.writeGeneration({
            capabilities: ["worker.execute", "worker.delegate"],
            config: { default: {}, schema: { type: "object" } },
        });
        const events: string[] = [],
            deactivateErr = new Error("sync deactivate failed"),
            activateErr = new Error("activate failed");
        const loader = h.loader({
            configFactory: () => ({
                close: () => {
                    events.push("config.close");
                },
                validate: async () => {},
            }),
            importer: async () => ({
                activate() {
                    if (activationFails) throw activateErr;
                },
                deactivate() {
                    events.push("deactivate");
                    throw deactivateErr;
                },
            }),
            workerDelegateFactory: () => fakeWorker(events),
            workerExecuteFactory: () => fakeWorker(events),
        });
        const p = activationFails
            ? loader.load(id, generation)
            : (await loader.load(id, generation)).retire();
        await assert.rejects(p, (error: unknown) => {
            assert.deepEqual(
                error instanceof AggregateError ? error.errors : [error],
                activationFails ? [activateErr, deactivateErr] : [deactivateErr],
            );
            return true;
        });
        assert.deepEqual(events, [
            "deactivate",
            "config.close",
            "worker.closeAll",
            "worker.closeAll",
        ]);
        assert.deepEqual(await readdir(h.paths.runtimeDirectory(id, generation)), []);
    });
}
