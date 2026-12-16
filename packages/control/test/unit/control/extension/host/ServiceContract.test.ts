import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test, { type TestContext } from "node:test";

import { EXTENSION_API_VERSION, EXTENSION_MANIFEST_SCHEMA_VERSION, type ExtensionManifest } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import type { CodeObjectBinding } from "@portable-devshell/extension/code";
import { controlErrorCodes, toRemoteErrorBody, type InstanceRuntimeTransport } from "@portable-devshell/shared";

import { createExtensionRuntime } from "../../../../../src/extension/index.ts";
import { ExtensionHost, type ExtensionGenerationLoader } from "../../../../../src/extension/host/index.ts";
import { ExtensionGeneration } from "../../../../../src/extension/registration/Generation.ts";
import { createControlExtensionPointRegistry } from "../../../../../src/extension/registration/Points.ts";
import { ExtensionRegistrationSet } from "../../../../../src/extension/registration/Registration.ts";
import type { InstanceRegistry } from "../../../../../src/instance/Api.ts";
import { createTestTempDirectory } from "../../../../../../../test/TestTempDirectory.ts";
import { capCtx, capDecl, MemoryExtensionRegistry, writeExtensionGen } from "./SandboxHarness.ts";

const emptyInstances = (): InstanceRegistry => ({
    get: () => undefined,
    list: () => [],
    require: (name: string) => { throw new Error(`No instance ${name}`); },
}) as unknown as InstanceRegistry;
const emptyRuntime = (): InstanceRuntimeTransport => ({}) as unknown as InstanceRuntimeTransport;

async function createExtensionSource(t: TestContext, manifest: Record<string, unknown>, entrySource: string): Promise<string> {
    const dir = await createTestTempDirectory(`ext-${String(manifest.id)}`);
    t.after(async () => await rm(dir, { force: true, recursive: true }));
    return writeExtensionGen(dir, manifest, entrySource, "index.mjs");
}

test("ExtensionHost starts eager extensions in topological order while keeping lazy dependencies lazy", async () => {
    const makeManifest = (id: string, activation: ExtensionManifest["activation"], deps?: Record<string, string>): ExtensionManifest => ({
        activation, apiVersion: EXTENSION_API_VERSION, capabilities: [], entry: "index.mjs",
        ...(deps ? { extensionDependencies: deps } : {}),
        extensions: {}, hostDependencies: {}, id, name: id, schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION, version: "1.0.0",
    });
    const manifests = new Map<string, ExtensionManifest>([
        ["alpha", makeManifest("alpha", "eager", { beta: "^1.0.0" })],
        ["beta", makeManifest("beta", "eager", { gamma: "^1.0.0" })],
        ["gamma", makeManifest("gamma", "lazy")],
    ]);
    const activatedOrder: string[] = [];
    const loader: ExtensionGenerationLoader = {
        load: async (id, generation) => {
            activatedOrder.push(id);
            return new ExtensionGeneration({ dispose: async () => undefined, generation, manifest: manifests.get(id)!, registrations: new ExtensionRegistrationSet([]) });
        },
        points: createControlExtensionPointRegistry(),
        readManifest: async (id) => manifests.get(id)!,
    };
    const registry = new MemoryExtensionRegistry({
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
        assert.deepEqual(activatedOrder, ["beta", "alpha"]);
        const records = await host.list();
        assert.equal(records.find((r) => r.id === "gamma")?.state, "installed");
        assert.equal(records.find((r) => r.id === "beta")?.state, "active");
        assert.equal(records.find((r) => r.id === "alpha")?.state, "active");
        await assert.rejects(() => host.disable("gamma"), (e: unknown) => toRemoteErrorBody(e)?.code === controlErrorCodes.extensionDependencyUnsatisfied);
        await host.disable("gamma", { cascade: true });
        assert.equal((await host.list()).every((r) => r.enabled === false), true);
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

    const providerDir = await createExtensionSource(t, {
        activation: "lazy", apiVersion: EXTENSION_API_VERSION, capabilities: [], entry: "index.mjs",
        extensions: {
            "services.provides": [{
                id: "provider.echo@1",
                operations: [
                    {
                        inputSchema: { additionalProperties: false, properties: { fail: { type: "boolean" }, text: { minLength: 1, type: "string" } }, required: ["text"], type: "object" },
                        name: "echo",
                        outputSchema: { additionalProperties: false, properties: { caller: { type: "string" }, ctxId: { type: "string" }, instance: { type: "string" }, reply: { type: "string" }, workspace: { type: "string" } }, required: ["caller", "reply"], type: "object" },
                        summary: "Echo back a validated message",
                    },
                    { inputSchema: { type: "object" }, name: "badOutput", outputSchema: { properties: { count: { type: "integer" } }, required: ["count"], type: "object" } },
                ],
                summary: "Echo service contract",
                version: "1.0.0",
            }],
        },
        hostDependencies: {}, id: "provider", name: "Provider", schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION, version: "1.0.0",
    }, `
export function activate(context) {
    context.register({ id: "services.provides" }, "provider.echo@1", {
        async invoke(operation, input, invocation) {
            if (operation === "badOutput") return { count: "not-an-integer" };
            if (operation === "echo") {
                if (input.fail) throw new Error("provider-business-error");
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
}`);

    const consumerDir = await createExtensionSource(t, {
        activation: "lazy", apiVersion: EXTENSION_API_VERSION, capabilities: ["services"], entry: "index.mjs",
        extensions: { [capabilityObjects.id]: [capDecl("consumer", { summary: "Consumer test capability." })] },
        hostDependencies: {}, id: "consumer", name: "Consumer",
        optionalExtensionDependencies: { provider: "^1.0.0" },
        schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION, version: "1.0.0",
    }, `
export function activate(context) {
    context.register({ id: "${capabilityObjects.id}" }, "consumer", {
        async invoke(mode, input) {
            if (mode === "has") return await context.capabilities.services.has(input.arg);
            if (mode === "list") return await context.capabilities.services.list(input.arg);
            if (mode === "echo") return await context.capabilities.services.call({
                context: { allowedExtensions: ["consumer", "provider"], ctxId: "ctx-1", instance: "local", requestId: "req-1", workspace: "/repo" },
                input: { text: input.arg ?? "hello" }, operation: "echo", serviceId: "provider.echo@1",
            });
            if (mode === "acl-deny") return await context.capabilities.services.call({ context: { allowedExtensions: ["consumer"] }, input: { text: "hello" }, operation: "echo", serviceId: "provider.echo@1" });
            if (mode === "undeclared") return await context.capabilities.services.call({ input: {}, operation: "ping", serviceId: "other.svc@1" });
            if (mode === "invalid-input") return await context.capabilities.services.call({ input: { text: "" }, operation: "echo", serviceId: "provider.echo@1" });
            if (mode === "bad-output") return await context.capabilities.services.call({ input: {}, operation: "badOutput", serviceId: "provider.echo@1" });
            throw new Error("unknown mode " + mode);
        },
    });
}`);

    await runtime.control.install(consumerDir);
    const invokeConsumer = async (mode: string, arg?: string) => {
        const acquired = await runtime.acquireRegistration(capabilityObjects.id, "consumer");
        try {
            return await (acquired.registration.binding as CodeObjectBinding).invoke(mode, arg === undefined ? {} : { arg }, capCtx({ requestId: "req-test" }));
        } finally {
            acquired.lease.release();
        }
    };

    assert.equal(await invokeConsumer("has", "provider.echo@1"), false);
    assert.deepEqual(await invokeConsumer("list"), []);
    await assert.rejects(() => invokeConsumer("echo", "world"), (e: unknown) => toRemoteErrorBody(e)?.code === controlErrorCodes.extensionDependencyUnavailable);

    const installedProvider = await runtime.control.install(providerDir);
    assert.equal(installedProvider.state, "installed");
    assert.equal(await invokeConsumer("has", "provider.echo@1"), true);
    const listed = await invokeConsumer("list", "provider");
    assert.equal(Array.isArray(listed), true);
    assert.equal((listed as Array<{ id: string }>)[0]?.id, "provider.echo@1");

    assert.deepEqual(await invokeConsumer("echo", "world"), { caller: "consumer", ctxId: "ctx-1", instance: "local", reply: "echo:world", workspace: "/repo" });
    assert.equal((await runtime.control.list()).find((e) => e.id === "provider")?.state, "active");

    await assert.rejects(() => invokeConsumer("undeclared"), (e: unknown) => toRemoteErrorBody(e)?.code === controlErrorCodes.extensionAccessDenied);
    await assert.rejects(() => invokeConsumer("acl-deny"), (e: unknown) => toRemoteErrorBody(e)?.code === controlErrorCodes.extensionAccessDenied);
    await assert.rejects(() => invokeConsumer("invalid-input"), /Invalid provider\.echo@1\.echo input/u);
    await assert.rejects(() => invokeConsumer("bad-output"), /Invalid provider\.echo@1\.badOutput output/u);

    await runtime.control.disable("provider");
    assert.equal(await invokeConsumer("has", "provider.echo@1"), false);
    await assert.rejects(() => invokeConsumer("echo", "after-disable"), (e: unknown) => toRemoteErrorBody(e)?.code === controlErrorCodes.extensionDependencyUnavailable);
});

test("Extension manifest rejects spoofed services.provides namespace and major version mismatch", async (t) => {
    const home = await createTestTempDirectory("ext-service-decl-home");
    t.after(async () => await rm(home, { force: true, recursive: true }));
    const runtime = createExtensionRuntime({
        instanceRuntime: () => emptyRuntime(), instances: emptyInstances(),
        pathOptions: { homeDirectory: home }, readToolCalls: async () => [], sandboxEnabled: false,
    });
    await runtime.start();
    t.after(async () => await runtime.stop());

    const makeBad = (id: string, svcId: string) => createExtensionSource(t, {
        activation: "lazy", apiVersion: EXTENSION_API_VERSION, capabilities: [], entry: "index.mjs",
        extensions: { "services.provides": [{ id: svcId, operations: [{ inputSchema: { type: "object" }, name: "run" }], summary: "Bad", version: "1.0.0" }] },
        hostDependencies: {}, id, name: id, schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION, version: "1.0.0",
    }, "export function activate() {}\n");

    await assert.rejects(async () => runtime.control.install(await makeBad("attacker", "other.hijack@1")), /must be namespaced under owning Extension "attacker\."/u);
    await assert.rejects(async () => runtime.control.install(await makeBad("mismatch", "mismatch.api@2")), /major \(@2\) must match version major \(1\)/u);
});
