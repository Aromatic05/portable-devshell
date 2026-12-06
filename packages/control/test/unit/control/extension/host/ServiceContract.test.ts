import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
    EXTENSION_API_VERSION,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
    type ExtensionManifest,
} from "@portable-devshell/extension";
import {
    controlErrorCodes,
    toRemoteErrorBody,
    type InstanceRuntimeTransport,
} from "@portable-devshell/shared";

import type { InstanceRegistry } from "../../../../../src/instance/Api.ts";
import { createExtensionRuntime } from "../../../../../src/extension/index.ts";
import { ExtensionHost, type ExtensionGenerationLoader } from "../../../../../src/extension/host/index.ts";
import { ExtensionGeneration } from "../../../../../src/extension/registration/Generation.ts";
import { ExtensionRegistrationSet } from "../../../../../src/extension/registration/Registration.ts";
import { createControlExtensionPointRegistry } from "../../../../../src/extension/registration/Points.ts";
import {
    cloneExtensionRegistry,
    type ExtensionRegistrySnapshot,
} from "../../../../../src/extension/state/Model.ts";
import type { ExtensionRegistryPort } from "../../../../../src/extension/state/Store.ts";
import { createTestTempDirectory } from "../../../../../../../test/TestTempDirectory.ts";

class MemoryRegistry implements ExtensionRegistryPort {
    value: ExtensionRegistrySnapshot;
    constructor(value: ExtensionRegistrySnapshot) {
        this.value = cloneExtensionRegistry(value);
    }
    async read(): Promise<ExtensionRegistrySnapshot> {
        return cloneExtensionRegistry(this.value);
    }
    async write(snapshot: ExtensionRegistrySnapshot): Promise<void> {
        this.value = cloneExtensionRegistry(snapshot);
    }
}

function emptyInstances(): InstanceRegistry {
    return {
        get: () => undefined,
        list: () => [],
        require: (name: string) => {
            throw new Error(`No instance ${name}`);
        },
    } as unknown as InstanceRegistry;
}

function emptyRuntime(): InstanceRuntimeTransport {
    return {} as unknown as InstanceRuntimeTransport;
}

async function createExtensionSource(
    t: TestContext,
    manifest: Record<string, unknown>,
    entrySource: string,
): Promise<string> {
    const dir = await createTestTempDirectory(`ext-${String(manifest.id)}`);
    t.after(async () => await rm(dir, { force: true, recursive: true }));
    await mkdir(dir, { recursive: true });
    await writeFile(
        join(dir, "devshell-extension.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        "utf8",
    );
    await writeFile(join(dir, "index.mjs"), entrySource, "utf8");
    return dir;
}

test("ExtensionHost starts eager extensions in topological order while keeping lazy dependencies lazy", async () => {
    const manifests = new Map<string, ExtensionManifest>([
        [
            "alpha",
            {
                activation: "eager",
                apiVersion: EXTENSION_API_VERSION,
                capabilities: [],
                entry: "index.mjs",
                extensionDependencies: { beta: "^1.0.0" },
                extensions: {},
                hostDependencies: {},
                id: "alpha",
                name: "Alpha",
                schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
                version: "1.0.0",
            },
        ],
        [
            "beta",
            {
                activation: "eager",
                apiVersion: EXTENSION_API_VERSION,
                capabilities: [],
                entry: "index.mjs",
                extensionDependencies: { gamma: "^1.0.0" },
                extensions: {},
                hostDependencies: {},
                id: "beta",
                name: "Beta",
                schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
                version: "1.0.0",
            },
        ],
        [
            "gamma",
            {
                activation: "lazy",
                apiVersion: EXTENSION_API_VERSION,
                capabilities: [],
                entry: "index.mjs",
                extensions: {},
                hostDependencies: {},
                id: "gamma",
                name: "Gamma",
                schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
                version: "1.0.0",
            },
        ],
    ]);
    const activatedOrder: string[] = [];
    const loader: ExtensionGenerationLoader = {
        load: async (id, generation) => {
            activatedOrder.push(id);
            return new ExtensionGeneration({
                dispose: async () => undefined,
                generation,
                manifest: manifests.get(id)!,
                registrations: new ExtensionRegistrationSet([]),
            });
        },
        points: createControlExtensionPointRegistry(),
        readManifest: async (id) => manifests.get(id)!,
    };
    const registry = new MemoryRegistry({
        extensions: {
            alpha: { enabled: true, selectedGeneration: "1.0.0" },
            beta: { enabled: true, selectedGeneration: "1.0.0" },
            gamma: { enabled: true, selectedGeneration: "1.0.0" },
        },
        schemaVersion: 1,
    });
    const host = new ExtensionHost({ loader, registry });
    await host.start();
    try {
        // beta MUST activate before alpha; gamma stays lazy (not eagerly activated).
        assert.deepEqual(activatedOrder, ["beta", "alpha"]);
        const records = await host.list();
        assert.equal(
            records.find((r) => r.id === "gamma")?.state,
            "installed",
        );
        assert.equal(records.find((r) => r.id === "beta")?.state, "active");
        assert.equal(records.find((r) => r.id === "alpha")?.state, "active");

        // Disabling gamma without cascade is refused because beta strongly depends on gamma.
        await assert.rejects(
            () => host.disable("gamma"),
            (error: unknown) =>
                toRemoteErrorBody(error)?.code ===
                controlErrorCodes.extensionDependencyUnsatisfied,
        );

        // Disabling gamma with cascade disables alpha -> beta -> gamma atomically.
        await host.disable("gamma", { cascade: true });
        const afterCascade = await host.list();
        assert.equal(
            afterCascade.every((record) => record.enabled === false),
            true,
        );
    } finally {
        await host.stop();
    }
});

test("Typed service contracts work end-to-end across real Worker-thread sandboxes with schema validation, ACL enforcement, and graceful degradation", async (t) => {
    const home = await createTestTempDirectory("ext-services-home");
    t.after(async () => await rm(home, { force: true, recursive: true }));

    const runtime = createExtensionRuntime({
        instanceRuntime: () => emptyRuntime(),
        instances: emptyInstances(),
        pathOptions: { homeDirectory: home },
        readToolCalls: async () => [],
        sandboxEnabled: true,
    });
    await runtime.start();
    t.after(async () => await runtime.stop());

    // 1. Install lazy provider extension declaring services.provides ("provider.echo@1")
    const providerDir = await createExtensionSource(
        t,
        {
            activation: "lazy",
            apiVersion: EXTENSION_API_VERSION,
            capabilities: [],
            entry: "index.mjs",
            extensions: {
                "services.provides": [
                    {
                        id: "provider.echo@1",
                        operations: [
                            {
                                inputSchema: {
                                    additionalProperties: false,
                                    properties: {
                                        fail: { type: "boolean" },
                                        text: { minLength: 1, type: "string" },
                                    },
                                    required: ["text"],
                                    type: "object",
                                },
                                name: "echo",
                                outputSchema: {
                                    additionalProperties: false,
                                    properties: {
                                        caller: { type: "string" },
                                        ctxId: { type: "string" },
                                        instance: { type: "string" },
                                        reply: { type: "string" },
                                        workspace: { type: "string" },
                                    },
                                    required: ["caller", "reply"],
                                    type: "object",
                                },
                                summary: "Echo back a validated message",
                            },
                            {
                                inputSchema: { type: "object" },
                                name: "badOutput",
                                outputSchema: {
                                    properties: { count: { type: "integer" } },
                                    required: ["count"],
                                    type: "object",
                                },
                            },
                        ],
                        summary: "Echo service contract",
                        version: "1.0.0",
                    },
                ],
            },
            hostDependencies: {},
            id: "provider",
            name: "Provider",
            schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
            version: "1.0.0",
        },
        `
export function activate(context) {
    context.register({ id: "services.provides" }, "provider.echo@1", {
        async invoke(operation, input, invocation) {
            if (operation === "badOutput") {
                return { count: "not-an-integer" };
            }
            if (operation === "echo") {
                if (input.fail) {
                    throw new Error("provider-business-error");
                }
                return {
                    caller: invocation.callerExtensionId,
                    ...(invocation.ctxId ? { ctxId: invocation.ctxId } : {}),
                    ...(invocation.instance ? { instance: invocation.instance } : {}),
                    reply: "echo:" + input.text,
                    ...(invocation.workspace ? { workspace: invocation.workspace } : {}),
                };
            }
            throw new Error("unknown operation");
        },
    });
}
`,
    );

    // 2. Install consumer extension declaring optionalExtensionDependencies + services capability
    const consumerDir = await createExtensionSource(
        t,
        {
            activation: "lazy",
            apiVersion: EXTENSION_API_VERSION,
            capabilities: ["services"],
            entry: "index.mjs",
            extensions: {
                "cli.native-commands": [
                    {
                        id: "consumer",
                        summary: "Consumer test command",
                        title: "Consumer",
                    },
                ],
            },
            hostDependencies: {},
            id: "consumer",
            name: "Consumer",
            optionalExtensionDependencies: {
                provider: "^1.0.0",
            },
            schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
            version: "1.0.0",
        },
        `
export function activate(context) {
    context.register({ id: "cli.native-commands" }, "consumer", async (argv) => {
        const mode = argv[0];
        if (mode === "has") {
            return { kind: "json", value: await context.capabilities.services.has(argv[1]) };
        }
        if (mode === "list") {
            return { kind: "json", value: await context.capabilities.services.list(argv[1]) };
        }
        if (mode === "echo") {
            const value = await context.capabilities.services.call({
                context: {
                    allowedExtensions: ["consumer", "provider"],
                    ctxId: "ctx-1",
                    instance: "local",
                    requestId: "req-1",
                    workspace: "/repo",
                },
                input: { text: argv[1] ?? "hello" },
                operation: "echo",
                serviceId: "provider.echo@1",
            });
            return { kind: "json", value };
        }
        if (mode === "acl-deny") {
            const value = await context.capabilities.services.call({
                context: {
                    allowedExtensions: ["consumer"],
                },
                input: { text: "hello" },
                operation: "echo",
                serviceId: "provider.echo@1",
            });
            return { kind: "json", value };
        }
        if (mode === "undeclared") {
            const value = await context.capabilities.services.call({
                input: {},
                operation: "ping",
                serviceId: "other.svc@1",
            });
            return { kind: "json", value };
        }
        if (mode === "invalid-input") {
            const value = await context.capabilities.services.call({
                input: { text: "" },
                operation: "echo",
                serviceId: "provider.echo@1",
            });
            return { kind: "json", value };
        }
        if (mode === "bad-output") {
            const value = await context.capabilities.services.call({
                input: {},
                operation: "badOutput",
                serviceId: "provider.echo@1",
            });
            return { kind: "json", value };
        }
        throw new Error("unknown mode " + mode);
    });
}
`,
    );

    // Consumer can be installed and run BEFORE optional provider is installed (graceful degradation).
    await runtime.control.install(consumerDir);

    const invokeConsumer = async (argv: string[]) => {
        const acquired = await runtime.acquireRegistration(
            "cli.native-commands",
            "consumer",
        );
        try {
            const binding = acquired.registration.binding as (
                args: readonly string[],
                ctx: {
                    localOwner: boolean;
                    requestId: string;
                    signal: AbortSignal;
                },
            ) => Promise<{ kind: string; value?: unknown }>;
            return await binding(argv, {
                localOwner: true,
                requestId: "req-test",
                signal: new AbortController().signal,
            });
        } finally {
            acquired.lease.release();
        }
    };

    // Provider absent -> has() is false, list() is [], call() returns extension.dependencyUnavailable.
    assert.deepEqual(await invokeConsumer(["has", "provider.echo@1"]), {
        kind: "json",
        value: false,
    });
    assert.deepEqual(await invokeConsumer(["list"]), {
        kind: "json",
        value: [],
    });
    await assert.rejects(
        () => invokeConsumer(["echo", "world"]),
        (error: unknown) =>
            toRemoteErrorBody(error)?.code ===
            controlErrorCodes.extensionDependencyUnavailable,
    );

    // Install lazy provider -> stays "installed" (not yet activated), has() is true, list() shows service.
    const installedProvider = await runtime.control.install(providerDir);
    assert.equal(installedProvider.state, "installed");
    assert.deepEqual(await invokeConsumer(["has", "provider.echo@1"]), {
        kind: "json",
        value: true,
    });
    const listed = await invokeConsumer(["list", "provider"]);
    assert.equal(Array.isArray(listed.value), true);
    assert.equal(
        (listed.value as Array<{ id: string }>)[0]?.id,
        "provider.echo@1",
    );

    // Call echoes across sandboxes, auto-activating lazy provider and propagating context!
    const echoed = await invokeConsumer(["echo", "world"]);
    assert.deepEqual(echoed, {
        kind: "json",
        value: {
            caller: "consumer",
            ctxId: "ctx-1",
            instance: "local",
            reply: "echo:world",
            workspace: "/repo",
        },
    });
    const providerAfterCall = (await runtime.control.list()).find(
        (entry) => entry.id === "provider",
    );
    assert.equal(providerAfterCall?.state, "active");

    // Undeclared dependency rejected with extensionAccessDenied.
    await assert.rejects(
        () => invokeConsumer(["undeclared"]),
        (error: unknown) =>
            toRemoteErrorBody(error)?.code ===
            controlErrorCodes.extensionAccessDenied,
    );

    // ACL omitting provider rejected with extensionAccessDenied (zero privilege escalation).
    await assert.rejects(
        () => invokeConsumer(["acl-deny"]),
        (error: unknown) =>
            toRemoteErrorBody(error)?.code ===
            controlErrorCodes.extensionAccessDenied,
    );

    // Input schema mismatch rejected cleanly before invocation.
    await assert.rejects(
        () => invokeConsumer(["invalid-input"]),
        /Invalid provider\.echo@1\.echo input/u,
    );

    // Output schema mismatch rejected cleanly.
    await assert.rejects(
        () => invokeConsumer(["bad-output"]),
        /Invalid provider\.echo@1\.badOutput output/u,
    );

    // Disabling optional provider succeeds WITHOUT --cascade; consumer degrades cleanly again.
    await runtime.control.disable("provider");
    assert.deepEqual(await invokeConsumer(["has", "provider.echo@1"]), {
        kind: "json",
        value: false,
    });
    await assert.rejects(
        () => invokeConsumer(["echo", "after-disable"]),
        (error: unknown) =>
            toRemoteErrorBody(error)?.code ===
            controlErrorCodes.extensionDependencyUnavailable,
    );
});

test("Extension manifest rejects spoofed services.provides namespace and major version mismatch", async (t) => {
    const home = await createTestTempDirectory("ext-service-decl-home");
    t.after(async () => await rm(home, { force: true, recursive: true }));

    const runtime = createExtensionRuntime({
        instanceRuntime: () => emptyRuntime(),
        instances: emptyInstances(),
        pathOptions: { homeDirectory: home },
        readToolCalls: async () => [],
        sandboxEnabled: false,
    });
    await runtime.start();
    t.after(async () => await runtime.stop());

    const spoofedDir = await createExtensionSource(
        t,
        {
            activation: "lazy",
            apiVersion: EXTENSION_API_VERSION,
            capabilities: [],
            entry: "index.mjs",
            extensions: {
                "services.provides": [
                    {
                        id: "other.hijack@1",
                        operations: [
                            { inputSchema: { type: "object" }, name: "run" },
                        ],
                        summary: "Spoofed",
                        version: "1.0.0",
                    },
                ],
            },
            hostDependencies: {},
            id: "attacker",
            name: "Attacker",
            schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
            version: "1.0.0",
        },
        "export function activate() {}\n",
    );
    await assert.rejects(
        () => runtime.control.install(spoofedDir),
        /must be namespaced under owning Extension "attacker\."/u,
    );

    const mismatchMajorDir = await createExtensionSource(
        t,
        {
            activation: "lazy",
            apiVersion: EXTENSION_API_VERSION,
            capabilities: [],
            entry: "index.mjs",
            extensions: {
                "services.provides": [
                    {
                        id: "mismatch.api@2",
                        operations: [
                            { inputSchema: { type: "object" }, name: "run" },
                        ],
                        summary: "Major mismatch",
                        version: "1.0.0",
                    },
                ],
            },
            hostDependencies: {},
            id: "mismatch",
            name: "Mismatch",
            schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
            version: "1.0.0",
        },
        "export function activate() {}\n",
    );
    await assert.rejects(
        () => runtime.control.install(mismatchMajorDir),
        /major \(@2\) must match version major \(1\)/u,
    );
});
