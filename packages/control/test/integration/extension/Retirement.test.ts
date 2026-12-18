import assert from "node:assert/strict";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import {
    EXTENSION_API_VERSION,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
} from "@portable-devshell/extension";
import { defineCapabilityObject } from "@portable-devshell/extension/capability";
import {
    asInstanceName,
    createRemoteError,
    createToolCallRuntime,
    type ControlPortContext,
    type InstanceRuntimeTransport,
    type MessageStream,
} from "@portable-devshell/shared";

import { ExtensionInstanceObserveCapabilityControl } from "../../../src/extension/api/cap/instance/index.ts";
import { ExtensionWorkerCapabilityControl } from "../../../src/extension/api/cap/worker/index.ts";
import { McpExtensionService } from "../../../src/extension/api/point/mcp/index.ts";
import { ExtensionLoader } from "../../../src/extension/discovery/Loader.ts";
import { ExtensionHost } from "../../../src/extension/host/index.ts";
import { ExtensionInstallService } from "../../../src/extension/install/index.ts";
import { ObjectRegistry } from "../../../src/object/Public.ts";
import { createControlExtensionPointRegistry } from "../../../src/extension/registration/Points.ts";
import { ExtensionPathLayout } from "../../../src/extension/state/Layout.ts";
import { createExtensionRegistryPort } from "../../../src/extension/state/Model.ts";
import { InstanceRegistry } from "../../../src/instance/Registry.ts";
import { createTestInstance } from "../../support/ControlFixtures.ts";
import { workerSessionTransport } from "../../support/WorkerSessionTransport.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";
import { CAPABILITY_POINT, deferred } from "./Round3Harness.ts";

const probeDeclarations = {
    [CAPABILITY_POINT]: [
        defineCapabilityObject({
            id: "probe",
            scopeLevel: "instance",
            summary: "Read through the selected Instance",
            methods: [
                {
                    audiences: ["model", "native"],
                    input: { type: "object" },
                    mcp: { enabled: true, toolName: "probe_read" },
                    name: "read",
                    output: { type: "object" },
                    summary: "Read through the selected Instance",
                },
            ],
        }).toJson(),
    ],
};

const workerBody = (
    opts: { includeVersion?: boolean; onRetire?: string } = {},
) => `const sessions = {};
export async function activate(context) {
    for (const name of ['alpha', 'beta']) sessions[name] = await context.capabilities.workerExecute.openSession({ instance: name, workspace: '/' + name });
    context.register({ id: 'capability.objects' }, 'probe', {
        invoke: async (_method, input, invocation) => ${
            opts.includeVersion
                ? "({ version: context.version, result: await sessions[invocation.instance].callTool('file_read', input) })"
                : "await sessions[invocation.instance].callTool('file_read', input)"
        },
    });
}${opts.onRetire ?? ""}`;

function worker(name: string, onCall?: (name: string, input: unknown) => Promise<void>) {
    const opened: string[] = [],
        released: string[] = [],
        releaseAttempts: string[] = [];
    let release: () => Promise<void> = async () => {};
    const runtime = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async (request) => {
                await onCall?.(name, request.value.payload);
                return { instance: name, input: request.value.payload };
            },
        }),
    });
    const instance = createTestInstance(
        {
            execution: { environment: {} },
            supervision: {
                snapshot: () => ({ lastSeq: 0 }),
                state: { subscribe() {} },
                handshake: {
                    homeDirectory: `/home/${name}`,
                    platform: { arch: "x86_64", os: "linux" },
                },
            },
        } as never,
        {
            config: { enabled: true, name, provider: "local" } as never,
            state: {
                approval: { api: {} },
                task: { api: { goal: {}, wait: {} } },
                terminal: { api: {}, sessions: { api: {} } },
                toolCalls: runtime,
                toolDefinitions: { list: () => [] },
                tools: {
                    listTools: () => [
                        { name: "file_read", description: "Read", inputSchema: { type: "object" } },
                    ],
                    async openSession(workspace: string, id: string) {
                        opened.push(id);
                        return { workspace };
                    },
                    async releaseSession(id: string) {
                        releaseAttempts.push(id);
                        await release();
                        released.push(id);
                    },
                },
            } as never,
        },
    );
    return {
        instance,
        opened,
        released,
        releaseAttempts,
        runtime,
        setRelease(fn: () => Promise<void>) {
            release = fn;
        },
    };
}

async function harness(
    t: test.TestContext,
    runtime?: InstanceRuntimeTransport,
    onCall?: (name: string, input: unknown) => Promise<void>,
) {
    const root = await createTestTempDirectory("extension-retirement");
    const alpha = worker("alpha", onCall),
        beta = worker("beta", onCall);
    const instances = new InstanceRegistry([alpha.instance, beta.instance]);
    const paths = new ExtensionPathLayout({
        dataHome: join(root, "data"),
        homeDirectory: join(root, "home"),
        runtimeRoot: join(root, "runtime"),
    });
    const objectRegistry = new ObjectRegistry();
    const host = new ExtensionHost({
        objectRegistry,
        registry: createExtensionRegistryPort(objectRegistry),
        loader: new ExtensionLoader({
            instances,
            paths,
            points: createControlExtensionPointRegistry(),
            readToolCalls: async () => [],
            instanceRuntime: () => {
                assert.ok(runtime);
                return runtime;
            },
            workerExecuteFactory: ({ allowed, extensionId }) =>
                new ExtensionWorkerCapabilityControl({
                    endpoint,
                    allowed,
                    extensionId,
                    instances,
                    recording: "host",
                }),
            instanceFactory: ({ observeAllowed, extensionId }) => ({
                manage: {} as never,
                observe: new ExtensionInstanceObserveCapabilityControl({
                    allowed: observeAllowed,
                    extensionId,
                    listConfigured: () => [],
                    process: () => {
                        throw new Error("unused process access");
                    },
                    runtime: () => {
                        assert.ok(runtime);
                        return runtime;
                    },
                }),
            }),
        }),
    });
    t.after(async () => {
        await host.stop();
        alpha.runtime.close();
        beta.runtime.close();
        await rm(root, { recursive: true, force: true });
    });
    const { endpoint } = await workerSessionTransport(t, [alpha.instance, beta.instance]);
    await host.start();
    const mcp = new McpExtensionService(host);
    const callProbe = (
        instance: string,
        prefix = "call",
        input: Record<string, string> = { path: instance },
    ) =>
        mcp.callTool("probe_read", input, {
            callId: `${prefix}-${instance}`,
            instance,
            workspace: `/${instance}`,
        });
    return {
        alpha,
        beta,
        callProbe,
        host,
        paths,
        root,
        installer: new ExtensionInstallService({ host, paths }),
    };
}

async function source(
    root: string,
    version: string,
    capabilities: string[],
    extensions: object,
    body: string,
) {
    const directory = join(root, `source-${version}`);
    await mkdir(directory);
    await writeFile(
        join(directory, "devshell-extension.json"),
        JSON.stringify({
            id: "probe",
            name: "Probe",
            version,
            activation: "eager",
            apiVersion: EXTENSION_API_VERSION,
            schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
            entry: "extension.mjs",
            capabilities,
            extensions,
        }),
    );
    await writeFile(join(directory, "extension.mjs"), body);
    return directory;
}

test("install replacement retires Instance worker sessions", { timeout: 30_000 }, async (t) => {
    const h = await harness(t);
    const body = workerBody({ includeVersion: true });
    const first = await h.installer.install(
        await source(h.root, "1.0.0", ["worker.execute"], probeDeclarations, body),
    );
    assert.deepEqual((await h.callProbe("alpha")).structuredContent, {
        version: "1.0.0",
        result: { instance: "alpha", input: { path: "alpha" } },
    });
    assert.deepEqual((await h.callProbe("beta")).structuredContent, {
        version: "1.0.0",
        result: { instance: "beta", input: { path: "beta" } },
    });
    const previous = [h.alpha.opened.at(-1)!, h.beta.opened.at(-1)!];
    const replacement = await h.installer.install(
        await source(h.root, "2.0.0", ["worker.execute"], probeDeclarations, body),
    );
    await h.host.waitForDrain("probe");
    assert.notEqual(replacement.activeGeneration, first.activeGeneration);
    assert.deepEqual([...h.alpha.released].sort(), h.alpha.opened.slice(0, -1).sort());
    assert.deepEqual([...h.beta.released].sort(), h.beta.opened.slice(0, -1).sort());
    assert.ok(h.alpha.released.includes(previous[0]!) && h.beta.released.includes(previous[1]!));
    assert.notEqual(h.alpha.opened.at(-1), previous[0]);
    assert.notEqual(h.beta.opened.at(-1), previous[1]);
    assert.equal(
        new Set([...h.alpha.opened, ...h.beta.opened]).size,
        h.alpha.opened.length + h.beta.opened.length,
    );
    assert.deepEqual((await h.callProbe("beta")).structuredContent, {
        version: "2.0.0",
        result: { instance: "beta", input: { path: "beta" } },
    });
    assert.equal(h.alpha.instance.lifecycle.active, true);
    assert.equal(h.beta.instance.lifecycle.active, true);
});

test(
    "disable removes the MCP catalog and releases Instance worker sessions",
    { timeout: 30_000 },
    async (t) => {
        const h = await harness(t);
        await h.installer.install(
            await source(
                h.root,
                "1.0.0",
                ["worker.execute"],
                probeDeclarations,
                workerBody({ includeVersion: true }),
            ),
        );
        await h.callProbe("alpha");
        await h.callProbe("beta");
        await h.host.disable("probe");
        await h.host.waitForDrain("probe");
        assert.deepEqual(h.host.listDeclarations(CAPABILITY_POINT), []);
        await assert.rejects(h.callProbe("alpha"), /MCP tool "probe_read" is unavailable/u);
        assert.deepEqual([...h.alpha.released].sort(), [...h.alpha.opened].sort());
        assert.deepEqual([...h.beta.released].sort(), [...h.beta.opened].sort());
        assert.equal(h.alpha.instance.lifecycle.active, true);
        assert.equal(h.beta.instance.lifecycle.active, true);
    },
);

test(
    "installed Worker release failing once is retried by Instance retirement and reload stays usable",
    { timeout: 30_000 },
    async (t) => {
        const h = await harness(t);
        await h.installer.install(
            await source(h.root, "1.0.0", ["worker.execute"], probeDeclarations, workerBody()),
        );
        const alphaSession = h.alpha.opened.at(-1)!,
            betaSession = h.beta.opened.at(-1)!;
        const failure = new Error("transient Worker release failure");
        h.alpha.setRelease(async () => {
            h.alpha.setRelease(async () => {});
            throw failure;
        });
        await assert.rejects(h.host.retireInstanceGeneration("alpha"), {
            message: "Extensions failed to retire host-managed resources for instance alpha.",
            errors: [
                new Error(
                    "Extension probe failed to retire host-managed resources for instance alpha.",
                    {
                        cause: createRemoteError({
                            code: "error.unknown",
                            message: failure.message,
                            retryable: false,
                        }),
                    },
                ),
            ],
        });
        assert.equal(h.alpha.released.includes(alphaSession), false);
        await assert.rejects(h.callProbe("alpha", "retry"), /closed/u);
        assert.deepEqual((await h.callProbe("beta", "retry")).structuredContent, {
            instance: "beta",
            input: { path: "beta" },
        });
        await h.host.retireInstanceGeneration("alpha");
        assert.equal(h.alpha.releaseAttempts.filter((id) => id === alphaSession).length, 2);
        assert.equal(h.alpha.released.filter((id) => id === alphaSession).length, 1);
        assert.equal(h.beta.released.includes(betaSession), false);
        await h.host.reload("probe");
        await h.host.waitForDrain("probe");
        assert.equal(h.alpha.released.filter((id) => id === alphaSession).length, 1);
        assert.equal(h.beta.released.filter((id) => id === betaSession).length, 1);
        assert.deepEqual((await h.callProbe("alpha", "retry")).structuredContent, {
            instance: "alpha",
            input: { path: "alpha" },
        });
        assert.equal(h.alpha.instance.lifecycle.active, true);
        assert.equal(h.beta.instance.lifecycle.active, true);
    },
);

test(
    "unload retains failed Worker resources across drains and permits a usable replacement",
    { timeout: 30_000 },
    async (t) => {
        const h = await harness(t);
        const installed = await h.installer.install(
            await source(h.root, "1.0.0", ["worker.execute"], probeDeclarations, workerBody()),
        );
        const oldAlpha = h.alpha.opened.at(-1)!,
            oldBeta = h.beta.opened.at(-1)!;
        h.alpha.setRelease(async () => {
            throw new Error("Worker release unavailable");
        });
        t.after(() => h.alpha.setRelease(async () => {}));
        await h.host.disable("probe");
        await assert.rejects(h.host.waitForDrain("probe"), /failed to drain cleanly/u);
        await assert.rejects(h.host.waitForDrain("probe"), /failed to drain cleanly/u);
        assert.deepEqual((await h.host.list())[0]!.retired, [
            { generation: installed.activeGeneration, inFlight: 0, state: "dispose-failed" },
        ]);
        await assert.rejects(h.host.forget("probe"), /still has active or draining generations/u);
        assert.equal(h.alpha.released.includes(oldAlpha), false);
        assert.equal(h.beta.released.filter((id) => id === oldBeta).length, 1);
        await h.host.enable("probe");
        const newAlpha = h.alpha.opened.at(-1)!;
        assert.notEqual(newAlpha, oldAlpha);
        assert.deepEqual((await h.callProbe("alpha", "replacement", {})).structuredContent, {
            instance: "alpha",
            input: {},
        });
        h.alpha.setRelease(async () => {});
        await h.host.waitForDrain("probe");
        assert.deepEqual((await h.host.list())[0]!.retired, []);
        assert.equal(h.alpha.released.filter((id) => id === oldAlpha).length, 1);
        assert.equal(h.alpha.released.includes(newAlpha), false);
        await h.host.disable("probe");
        await h.host.waitForDrain("probe");
        await h.host.forget("probe");
        assert.deepEqual(await h.host.list(), []);
        assert.deepEqual([...h.alpha.released].sort(), [...h.alpha.opened].sort());
        assert.deepEqual([...h.beta.released].sort(), [...h.beta.opened].sort());
    },
);

test(
    "same-hash sandbox reload pins a failing lifecycle callback and retires only its old worker sessions",
    { timeout: 30_000 },
    async (t) => {
        const entered = deferred(),
            finish = deferred();
        t.after(() => finish.resolve());
        const h = await harness(t, undefined, async (name, input) => {
            if ((input as { retirement?: boolean }).retirement === true) {
                assert.equal(name, "alpha");
                entered.resolve();
                await finish.promise;
            }
        });
        const body = workerBody({
            onRetire: `\nexport async function instanceGenerationRetired(event) {
    await sessions[event.instance].callTool('file_read', { retirement: true });
    throw new Error('notification failed after worker barrier');
}`,
        });
        await h.installer.install(
            await source(h.root, "1.0.0", ["worker.execute"], probeDeclarations, body),
        );
        const oldAlpha = h.alpha.opened.at(-1)!,
            oldBeta = h.beta.opened.at(-1)!;
        const rejected = assert.rejects(
            h.host.retireInstanceGeneration("alpha"),
            /failed to handle Instance generation retirement/u,
        );
        try {
            await entered.promise;
            await h.host.reload("probe");
            const selected = await h.host.readPublicState((state) => state);
            assert.equal((await h.host.list())[0]!.retired[0]!.inFlight, 1);
            assert.equal(h.alpha.released.includes(oldAlpha), false);
            assert.equal(h.beta.released.includes(oldBeta), false);
            const newAlpha = h.alpha.opened.at(-1)!,
                newBeta = h.beta.opened.at(-1)!;
            assert.notEqual(newAlpha, oldAlpha);
            assert.notEqual(newBeta, oldBeta);
            assert.deepEqual((await h.callProbe("beta", "fresh")).structuredContent, {
                instance: "beta",
                input: { path: "beta" },
            });
            finish.resolve();
            await rejected;
            await h.host.waitForDrain("probe");
            assert.equal(h.alpha.released.includes(oldAlpha), true);
            assert.equal(h.beta.released.includes(oldBeta), true);
            assert.equal(h.alpha.released.includes(newAlpha), false);
            assert.equal(h.beta.released.includes(newBeta), false);
            assert.deepEqual((await h.callProbe("alpha", "fresh")).structuredContent, {
                instance: "alpha",
                input: { path: "alpha" },
            });
            assert.deepEqual((await h.callProbe("beta", "fresh")).structuredContent, {
                instance: "beta",
                input: { path: "beta" },
            });
            assert.deepEqual(await h.host.readPublicState((state) => state), selected);
            assert.equal(h.alpha.instance.lifecycle.active, true);
            assert.equal(h.beta.instance.lifecycle.active, true);
        } finally {
            finish.resolve();
            await rejected;
        }
    },
);
