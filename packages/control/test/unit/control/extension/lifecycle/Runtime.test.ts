import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import {
    EXTENSION_API_VERSION,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
} from "@portable-devshell/extension";
import {
    createDefaultControlConfig,
    toConfigView,
    type InstanceRuntimeTransport,
} from "@portable-devshell/shared";
import { createCoreConfigRegistry } from "../../../../../src/config/Public.ts";
import { createConfigSectionControlObjects } from "../../../../../src/config/Route.ts";
import { ExtensionConfigControl } from "../../../../../src/extension/api/cap/config/index.ts";
import { createExtensionRuntime } from "../../../../../src/extension/index.ts";
import { createExtensionControlObject } from "../../../../../src/extension/manager/Endpoint.ts";
import {
    createObjectCore,
    ownerPrincipalFromControlSubject,
    registerControlObjects,
} from "../../../../../src/object/Public.ts";
import { createTestTempDirectory } from "../../../../../../../test/TestTempDirectory.ts";

function unusedInstanceRuntime(): InstanceRuntimeTransport {
    const unused = (): never => {
        throw new Error("Instance runtime is not configured for this fixture.");
    };
    return {
        acquireReference: async () => unused(),
        appendEvent: async () => unused(),
        readEvents: async () => unused(),
        releaseReference: async () => unused(),
        subscribeEvents: async () => unused(),
    };
}

test("Extension runtime owns paths, registry, points, and loader lifecycle", async (t) => {
    const root = await createTestTempDirectory("extension-runtime");
    const runtime = createExtensionRuntime({
        instances: { list: () => [] } as never,
        instanceRuntime: unusedInstanceRuntime,
        pathOptions: {
            dataHome: join(root, "data"),
            homeDirectory: join(root, "home"),
            runtimeRoot: join(root, "runtime"),
        },
        readToolCalls: async () => [],
    });

    t.after(async () => {
        await runtime.stop().catch(() => undefined);
        await rm(root, { force: true, recursive: true });
    });

    await runtime.start();

    assert.deepEqual(await runtime.control.list(), []);
    assert.equal(
        runtime.generationDirectory("example", "v1"),
        join(root, "data", "portable-devshell", "extensions", "example", "v1"),
    );
});

test("installed extensions mount /extensions/<id> metadata and eager /config/extensions/<id> before activation", async (t) => {
    const root = await createTestTempDirectory("extension-convergence");
    const objectCore = createObjectCore();
    const configRegistry = createCoreConfigRegistry();
    const OWNER = ownerPrincipalFromControlSubject({ id: "uid:1000", kind: "local-owner" })!;
    const configuredKeys = new Map<string, { key: string }[]>([["lazy-ext", [{ key: "API_KEY" }]]]);
    const mutationRunner = { runExclusive: async <T>(fn: () => Promise<T>) => await fn() };
    const runtime = createExtensionRuntime({
        configFactory: ({ declaration, extensionId, generation, stateDirectory }) =>
            new ExtensionConfigControl({
                declaration,
                extensionId,
                generation,
                mutationRunner,
                objectRegistry: objectCore.registry,
                readCoreConfig: () => createDefaultControlConfig(),
                registry: configRegistry,
                stateDirectory,
                updateCoreConfig: async () => undefined,
            }),
        configRegistry,
        instances: { list: () => [] } as never,
        instanceRuntime: unusedInstanceRuntime,
        listExtensionSecrets: (id) => configuredKeys.get(id) ?? [],
        objectDispatcher: objectCore.dispatcher,
        objectRegistry: objectCore.registry,
        pathOptions: {
            dataHome: join(root, "data"),
            homeDirectory: join(root, "home"),
            runtimeRoot: join(root, "runtime"),
        },
        readToolCalls: async () => [],
        sandboxEnabled: false,
    });
    const registered = registerControlObjects(objectCore, [
        createExtensionControlObject(runtime.control, {
            inspectExtension: (id) => runtime.inspectExtension?.(id) ?? Promise.resolve(undefined),
            objectRegistry: objectCore.registry,
        }),
        ...createConfigSectionControlObjects(
            {
                getConfigView: () => toConfigView(createDefaultControlConfig()) as never,
                mutationRunner,
                updateConfig: async () => toConfigView(createDefaultControlConfig()) as never,
                validateConfigDraft: () => ({ valid: true }),
            },
            configRegistry,
            undefined,
            objectCore.registry,
        ),
    ]);

    t.after(async () => {
        registered.dispose();
        await runtime.stop().catch(() => undefined);
        objectCore.dispose();
        await rm(root, { force: true, recursive: true });
    });

    const lazySrc = join(root, "src-lazy");
    await mkdir(lazySrc, { recursive: true });
    await writeFile(
        join(lazySrc, "devshell-extension.json"),
        JSON.stringify({
            activation: "lazy",
            apiVersion: EXTENSION_API_VERSION,
            capabilities: ["assets", "secrets"],
            config: {
                default: { mode: "safe" },
                schema: {
                    additionalProperties: false,
                    properties: { mode: { enum: ["safe", "fast"], type: "string" } },
                    required: ["mode"],
                    type: "object",
                },
            },
            entry: "index.mjs",
            extensions: {
                "execution.environment": [{ automatic: true, id: "env-a" }],
            },
            hostDependencies: {},
            id: "lazy-ext",
            name: "Lazy Extension",
            schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
            secrets: {
                slots: [
                    { key: "API_KEY", summary: "Primary API key" },
                    { key: "OPT_KEY", optional: true, summary: "Optional key" },
                ],
            },
            version: "1.0.0",
        }),
    );
    await writeFile(
        join(lazySrc, "index.mjs"),
        'export function activate(ctx) { ctx.register({ id: "execution.environment" }, "env-a", { name: "env-a", version: 1 }); }\n',
    );

    const bareSrc = join(root, "src-bare");
    await mkdir(bareSrc, { recursive: true });
    await writeFile(
        join(bareSrc, "devshell-extension.json"),
        JSON.stringify({
            activation: "lazy",
            apiVersion: EXTENSION_API_VERSION,
            capabilities: [],
            entry: "index.mjs",
            extensions: {},
            hostDependencies: {},
            id: "bare-ext",
            name: "Bare Extension",
            schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
            version: "1.0.0",
        }),
    );
    await writeFile(join(bareSrc, "index.mjs"), "export function activate() {}\n");

    await runtime.start();
    await runtime.control.install(lazySrc);
    await runtime.control.install(bareSrc);
    // Create an installed asset bundle directory for lazy-ext
    const bundleDir = join(
        root,
        "data",
        "portable-devshell",
        "extension-data",
        "lazy-ext",
        "bundles",
        "sha256-abc123",
    );
    await mkdir(bundleDir, { recursive: true });

    // 1. Lazy extension is not activated yet, yet /config/extensions/lazy-ext is eagerly registered and works for get/validate/update!
    assert.equal(
        (await runtime.control.list()).find((e) => e.id === "lazy-ext")?.state,
        "installed",
    );
    assert.ok(objectCore.registry.getControlObject("/config/extensions/lazy-ext"));
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/config/extensions/lazy-ext", "get", {}),
        { mode: "safe" },
    );
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/config/extensions/lazy-ext", "validate", {
            mode: "fast",
        }),
        { valid: true, value: { mode: "fast" } },
    );
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/config/extensions/lazy-ext", "update", {
            mode: "fast",
        }),
        { mode: "fast" },
    );
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/config/extensions/lazy-ext", "get", {}),
        { mode: "fast" },
    );

    // 2. Both extensions (including no-capability bare-ext and after disable) have discoverable /extensions/<id> nodes without colliding with /events
    assert.ok(objectCore.registry.getControlObject("/extensions/lazy-ext"));
    assert.ok(objectCore.registry.getControlObject("/extensions/lazy-ext/events"));
    assert.ok(objectCore.registry.getControlObject("/extensions/bare-ext"));
    const detail = (await objectCore.dispatcher.invoke(
        OWNER,
        "/extensions/lazy-ext",
        "get",
        {},
    )) as Record<string, unknown>;
    assert.equal(detail.id, "lazy-ext");
    assert.equal(detail.hasConfig, true);
    assert.equal(detail.configPath, "/config/extensions/lazy-ext");
    assert.deepEqual(detail.assets, { bundles: [{ generation: "sha256-abc123" }], declared: true });
    assert.deepEqual(detail.secretSlots, [
        {
            configured: true,
            key: "API_KEY",
            optional: false,
            summary: "Primary API key",
            visibility: "extension",
        },
        {
            configured: false,
            key: "OPT_KEY",
            optional: true,
            summary: "Optional key",
            visibility: "extension",
        },
    ]);
    const contributions = detail.contributions as Record<string, unknown[]>;
    assert.equal(Object.keys(contributions).length, 9);
    assert.deepEqual(contributions["execution.environment"], [{ id: "env-a" }]);

    // 3. Disabled bare-ext remains discoverable at /extensions/bare-ext with maintenance get
    await runtime.control.disable("bare-ext");
    assert.equal(objectCore.registry.getControlObject("/extensions/bare-ext")?.status, "disabled");
    const disabledDetail = (await objectCore.dispatcher.invoke(
        OWNER,
        "/extensions/bare-ext",
        "get",
        {},
    )) as Record<string, unknown>;
    assert.equal(disabledDetail.enabled, false);
    assert.equal(disabledDetail.hasConfig, false);
});
