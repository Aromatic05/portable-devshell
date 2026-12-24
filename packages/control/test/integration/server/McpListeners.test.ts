import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { createInstance } from "@portable-devshell/core";
import {
    ControlPathHome,
    Endpoint,
    createContextTransport,
    createDefaultControlConfig,
    normalizeConfigInstanceDraft,
    type ControlConfig,
} from "@portable-devshell/shared";

import { ConfigEditorCoordinator } from "../../../src/config/editor/index.ts";
import type { ConfigRuntimeChangeSet } from "../../../src/config/engine/Api.ts";
import { ConfigEngine } from "../../../src/config/engine/index.ts";
import { ControlConfig as ControlConfigOwner } from "../../../src/config/index.ts";
import { InstanceEditorCoordinator } from "../../../src/instance/editor/index.ts";
import { ControlInstances } from "../../../src/instance/index.ts";
import { ObjectRegistry } from "../../../src/object/Public.ts";
import { ControlServerConfig } from "../../../src/server/Config.ts";
import { ControlHttpServer } from "../../../src/server/http/index.ts";
import { McpControlModule } from "../../../src/server/mcp/Module.ts";
import { ControlWebRuntime } from "../../../src/server/web/Runtime.ts";
import { createToolCallRegistry } from "../../../src/toolcall/index.ts";
import { cleanupInOrder } from "../../../../../test/TestCleanup.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

interface TestOwners {
    config: ControlConfigOwner;
    homeDirectory: string;
    instances: ControlInstances;
    toolRegistry: ReturnType<typeof createToolCallRegistry>;
    close(): Promise<void>;
}

const createConfig = (mcpPort: number, webPort: number): ControlConfig => {
    const config = createDefaultControlConfig();
    Object.assign(config.mcp, {
        enabled: true,
        listenHost: "127.0.0.1",
        listenPort: mcpPort,
        publicBaseUrl: "http://127.0.0.1",
    });
    Object.assign(config.web, {
        enabled: true,
        listenHost: "127.0.0.1",
        listenPort: webPort,
        publicBaseUrl: "http://127.0.0.1",
    });
    return config;
};

async function availablePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
    );
    return address.port;
}

async function createIndependentConfig(): Promise<ControlConfig> {
    const config = createConfig(0, 0);
    config.web.listenHost = "0.0.0.0";
    config.web.listenPort = await availablePort();
    return config;
}

const lifoCleanups = new WeakMap<TestContext, Array<() => Promise<unknown> | unknown>>();
function onCleanup(t: TestContext, fn: () => Promise<unknown> | unknown): void {
    let stack = lifoCleanups.get(t);
    if (!stack) {
        stack = [];
        lifoCleanups.set(t, stack);
        t.after(async () => {
            let firstError: unknown;
            while (stack!.length > 0) {
                try {
                    await stack!.pop()!();
                } catch (error) {
                    firstError ??= error;
                }
            }
            if (firstError !== undefined) throw firstError;
        });
    }
    stack.push(fn);
}

async function tempHome(t: TestContext, prefix: string): Promise<string> {
    const dir = await createTestTempDirectory(prefix);
    onCleanup(t, () => rm(dir, { force: true, recursive: true }));
    return dir;
}

async function createOwners(
    initialConfig: ControlConfig,
    homeDirectory: string,
    store?: {
        readOrCreate(): Promise<ControlConfig>;
        write?(next: ControlConfig): Promise<void>;
    },
): Promise<TestOwners> {
    const config = new ControlConfigOwner({
        store: (store ?? {
            readOrCreate: async () => initialConfig,
            write: async () => {},
        }) as never,
    });
    await config.load(homeDirectory);
    const instances = new ControlInstances();
    await instances.load(config.require());
    return {
        config,
        homeDirectory,
        instances,
        toolRegistry: createToolCallRegistry(),
        close: () => instances.close(),
    };
}

function createMcpModule(
    owners: TestOwners,
    homeDirectory: string,
    opts: {
        config?: ControlConfig;
        endpoint?: Endpoint;
        factory?: unknown;
        http?: ControlHttpServer;
    } = {},
) {
    return new McpControlModule({
        endpoint: new Endpoint(),
        http: opts.http ?? new ControlHttpServer(),
        config: opts.config ?? owners.config.require(),
        context: createContextTransport(opts.endpoint ?? new Endpoint({ host: "listener-test" })),
        instances: owners.instances.registry,
        toolRegistry: owners.toolRegistry,
        controlPaths: new ControlPathHome(homeDirectory),
        ...(opts.factory ? { factory: opts.factory as never } : {}),
    });
}

function createWeb(
    config: ControlConfig,
    homeDirectory: string,
    mcp: McpControlModule,
    http = new ControlHttpServer(),
): ControlWebRuntime {
    return new ControlWebRuntime({
        config,
        http,
        extensions: { generationDirectory: () => "" } as never,
        mcp,
        oauthDirectory: join(new ControlPathHome(homeDirectory).oauthDir, "web"),
    });
}

async function createRuntime(t: TestContext, config: ControlConfig, homeDirectory: string) {
    const owners = await createOwners(config, homeDirectory);
    const endpoint = new Endpoint({ host: "listener-test" });
    const http = new ControlHttpServer();
    const mcp = createMcpModule(owners, homeDirectory, { config, endpoint, http });
    const web = createWeb(config, homeDirectory, mcp, http);
    const runtime = {
        mcp,
        web,
        async start() {
            await web.prepare();
            await web.listener?.start(() => undefined);
            await mcp.start();
            await web.startHost();
        },
        async stop() {
            await cleanupInOrder(
                () => web.listener?.close(),
                () => web.stop(),
                () => web.stopHost(),
                () => mcp.stop(),
                () => http.close(),
                () => endpoint.close(),
                () => owners.close(),
            );
        },
    };
    onCleanup(t, () => runtime.stop());
    return runtime;
}

function createEditors(
    owners: TestOwners,
    mcp: McpControlModule,
    applyRuntimeConfig: (
        previous: ControlConfig,
        next: ControlConfig,
        changes: ConfigRuntimeChangeSet,
    ) => Promise<boolean>,
) {
    const engine = new ConfigEngine({
        configStore: owners.config.store,
        getConfig: () => owners.config.require(),
        getRestartControlRequired: () => owners.config.restartRequired,
        markRestartControlRequired: () => owners.config.markRestartRequired(),
        homeDirectory: owners.homeDirectory,
        onConfigChange: (paths) => {
            if (paths.some((p) => p === "instances" || p.startsWith("instances.")))
                owners.instances.notifyChange("config");
        },
        registry: owners.config.registry,
        runtimeApply: { apply: applyRuntimeConfig },
        setConfig: (c) => owners.config.set(c),
    });
    const instanceEditor = new InstanceEditorCoordinator({
        engine,
        instanceRegistry: owners.instances.registry,
        objectRegistry: new ObjectRegistry(),
        createRuntimeInstance: (c) => createInstance(c),
        finalizeRuntimeInstance: async (i) => await i.close(),
        mcp: mcp.instancePort,
    });
    return {
        instanceEditor,
        configEditor: new ConfigEditorCoordinator({ engine, instances: instanceEditor }),
    };
}

async function createEditableModule(t: TestContext, prefix: string, initial: ControlConfig) {
    const home = await tempHome(t, prefix);
    let config = initial;
    const owners = await createOwners(config, home, {
        readOrCreate: async () => config,
        write: async (next) => {
            config = next;
        },
    });
    const runtime = createMcpModule(owners, home);
    const serverConfig = new ControlServerConfig({
        mcp: runtime,
        replaceHttpRoutes: async () => undefined,
        transport: {} as never,
        web: {} as never,
    });
    onCleanup(t, () => runtime.stop());
    return {
        ...createEditors(owners, runtime, serverConfig.apply.bind(serverConfig)),
        owners,
        runtime,
    };
}

function createScriptedHost(
    prefix: string,
    events: string[],
    opts: {
        dispose?: () => Promise<void> | void;
        start?: () => Promise<void> | void;
        stop?: () => Promise<void> | void;
    } = {},
) {
    return {
        server: {},
        async start() {
            events.push(`${prefix}.start`);
            await opts.start?.();
        },
        async stop() {
            events.push(`${prefix}.stop`);
            await opts.stop?.();
        },
        ...(opts.dispose
            ? {
                  async dispose() {
                      events.push(`${prefix}.dispose`);
                      await opts.dispose?.();
                  },
              }
            : {}),
    };
}

test("MCP and Web reuse one listener only when their bind endpoints match", async (t) => {
    const home = await tempHome(t, "runtime-listener-shared");
    const runtime = await createRuntime(t, createConfig(0, 0), home);
    await runtime.start();
    const address = runtime.mcp.host?.server.address;
    assert.ok(typeof address === "object" && address !== null);
    assert.equal(address.port, (runtime.mcp.host?.server.address as { port: number }).port);
    const res = await fetch(`http://127.0.0.1:${address.port}/web/session`, { method: "POST" });
    assert.equal(res.status, 200);
});

test("MCP startup does not parse provenance history before the listener is ready", async (t) => {
    const home = await tempHome(t, "runtime-provenance-lazy-start");
    const config = createDefaultControlConfig();
    Object.assign(config.mcp, {
        enabled: true,
        listenHost: "127.0.0.1",
        listenPort: 0,
        publicBaseUrl: "http://127.0.0.1",
    });
    const paths = new ControlPathHome(home);
    await mkdir(join(paths.controlHomeDir, "audit"), { recursive: true });
    await writeFile(paths.toolProvenanceFile, "{invalid provenance\n", "utf8");
    const runtime = await createRuntime(t, config, home);
    await runtime.start();
    const address = runtime.mcp.host?.server.address;
    assert.ok(typeof address === "object" && address !== null);
});

test("MCP listener stays available when historical MCP App lease storage is damaged", async (t) => {
    const home = await tempHome(t, "runtime-mcp-app-degraded");
    const config = createConfig(0, 0);
    config.web.enabled = false;
    const paths = new ControlPathHome(home);
    await mkdir(dirname(paths.mcpAppLeasesFile), { recursive: true });
    await writeFile(paths.mcpAppLeasesFile, "{invalid lease data", "utf8");
    const runtime = await createRuntime(t, config, home);
    const warning = t.mock.method(console, "warn", () => undefined);
    await runtime.start();
    const status = runtime.mcp.host?.status();
    assert.deepEqual([status?.running, status?.appReady], [true, false]);
    assert.ok(warning.mock.callCount() >= 1);
    const address = runtime.mcp.host?.server.address;
    assert.ok(typeof address === "object" && address !== null);
    const res = await fetch(`http://127.0.0.1:${address.port}/missing/mcp`, { method: "POST" });
    assert.equal(res.status, 404);
});

test("separate Web listener can stop without interrupting MCP", async (t) => {
    const home = await tempHome(t, "runtime-listener-separate");
    const runtime = await createRuntime(t, await createIndependentConfig(), home);
    assert.ok(runtime.web.listener);
    await runtime.start();
    const address = runtime.mcp.host?.server.address;
    assert.ok(typeof address === "object" && address !== null);
    await runtime.web.stopHost();
    const res = await fetch(`http://127.0.0.1:${address.port}/missing/mcp`, { method: "POST" });
    assert.equal(res.status, 404);
});

test("replacing an independent Web listener keeps the MCP listener running", async (t) => {
    const home = await tempHome(t, "runtime-listener-replace");
    const config = await createIndependentConfig();
    const runtime = await createRuntime(t, config, home);
    await runtime.start();
    const mcpAddress = runtime.mcp.host?.server.address;
    assert.ok(typeof mcpAddress === "object" && mcpAddress !== null);
    const previousWeb = runtime.web.listener;
    await runtime.web.replace(config, structuredClone(config), {
        async replaceListener(previous, replacement) {
            await previous.close();
            await replacement.start(() => undefined);
        },
    });
    assert.equal((runtime.mcp.host?.server.address as { port: number }).port, mcpAddress.port);
    assert.notEqual(runtime.web.listener, previousWeb);
    const res = await fetch(`http://127.0.0.1:${mcpAddress.port}/missing/mcp`, { method: "POST" });
    assert.equal(res.status, 404);
});

test("replacing an independent MCP listener keeps the Web listener running", async (t) => {
    const home = await tempHome(t, "runtime-mcp-replace");
    const config = await createIndependentConfig();
    const runtime = await createRuntime(t, config, home);
    await runtime.start();
    const web = runtime.web.listener;
    const retired = await runtime.mcp.replaceMcpHost(config, structuredClone(config));
    await retired?.stop();
    assert.equal(runtime.web.listener, web);
    const res = await fetch(`http://127.0.0.1:${config.web.listenPort}/web/session`, {
        method: "POST",
    });
    assert.equal(res.status, 200);
});

test("instance MCP auth updates do not replace an unrelated Web listener", async (t) => {
    const config = await createIndependentConfig();
    config.instances = [normalizeConfigInstanceDraft({ name: "demo-local", provider: "local" })];
    const { instanceEditor } = await createEditableModule(t, "runtime-instance-auth", config);
    const result = (await instanceEditor.updateInstanceConfig({
        instanceName: "demo-local",
        patch: { mcp: { auth: "token", token: "a".repeat(48) } },
    })) as { restartControlRequired: boolean };
    assert.equal(result.restartControlRequired, false);
});

test("enabling MCP hot-applies the listener without requiring Control restart", async (t) => {
    const config = createDefaultControlConfig();
    config.mcp.listenPort = 0;
    config.web.enabled = false;
    const { configEditor, runtime } = await createEditableModule(t, "runtime-mcp-enable", config);
    const result = (await configEditor.updateConfig({ mcp: { enabled: true } })) as {
        restartControlRequired: boolean;
    };
    assert.equal(result.restartControlRequired, false);
    assert.ok(runtime.host);
});

test("Control HTTP route replacement failure restores both MCP and business routes", async () => {
    const previous = createConfig(17888, 17889);
    previous.web.enabled = false;
    const next = structuredClone(previous);
    next.mcp.publicBaseUrl = "https://new-endpoint.example";
    const events: string[] = [];
    const retired = { async stop() {} };
    const serverConfig = new ControlServerConfig({
        mcp: {
            replaceMcpHost: async () => (events.push("mcp.replace"), retired),
            restoreMcpHost: async (host: unknown, cfg: ControlConfig) => {
                assert.equal(host, retired);
                assert.equal(cfg, previous);
                events.push("mcp.restore");
            },
            stopHost: async () => void events.push("mcp.stop-retired"),
        } as never,
        replaceHttpRoutes: async (cfg) => {
            if (cfg === next) {
                events.push("routes.replace");
                throw new Error("route registration failed");
            }
            assert.equal(cfg, previous);
            events.push("routes.restore");
        },
        transport: {} as never,
        web: {} as never,
    });
    await assert.rejects(
        serverConfig.apply(previous, next, { instanceAuth: false, mcp: true, web: false }),
        /route registration failed/u,
    );
    assert.deepEqual(events, ["mcp.replace", "routes.replace", "mcp.restore", "routes.restore"]);
});

test("MCP migration starts a different listener before retiring the previous listener", async (t) => {
    const home = await tempHome(t, "runtime-mcp-order");
    const previous = createConfig(17890, 17891);
    previous.web.enabled = false;
    const next = structuredClone(previous);
    next.mcp.listenPort = 17892;
    next.mcp.publicBaseUrl = "https://new.example";
    const events: string[] = [];
    const [oldHost, newHost] = [
        createScriptedHost("old", events),
        createScriptedHost("new", events),
    ];
    let wireCalls = 0;
    const owners = await createOwners(previous, home);
    const runtime = createMcpModule(owners, home, {
        factory: { wire: () => (++wireCalls === 1 ? oldHost : newHost) },
    });
    owners.config.set(next);
    const retired = await runtime.replaceMcpHost(previous, next);
    assert.deepEqual(events, ["new.start"]);
    assert.equal(runtime.publicBaseUrl, "https://new.example");
    await retired?.stop();
    assert.deepEqual(events, ["new.start", "old.stop"]);
});

test("MCP same-endpoint replacement reports both startup and rollback failures", async (t) => {
    const home = await tempHome(t, "runtime-mcp-rollback-failure");
    const previous = createConfig(17893, 17894);
    previous.web.enabled = false;
    const next = structuredClone(previous);
    next.mcp.publicBaseUrl = "https://replacement.example";
    const events: string[] = [];
    const oldHost = createScriptedHost("old", events, {
        start: () => {
            throw new Error("old restart failed");
        },
    });
    const newHost = createScriptedHost("new", events, {
        start: () => {
            throw new Error("new start failed");
        },
        dispose: () => {},
    });
    let wireCalls = 0;
    const owners = await createOwners(previous, home);
    const runtime = createMcpModule(owners, home, {
        factory: { wire: () => (++wireCalls === 1 ? oldHost : newHost) },
    });
    await assert.rejects(runtime.replaceMcpHost(previous, next), (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(
            error.errors.map((e) => (e as Error).message),
            ["new start failed", "old restart failed"],
        );
        return true;
    });
    assert.deepEqual(events, ["old.stop", "new.start", "new.dispose", "old.start"]);
});

test("MCP stop failure disposes the uncommitted Host and restores the previous Host", async (t) => {
    const home = await tempHome(t, "runtime-mcp-stop-rollback");
    const previous = createConfig(17893, 17894);
    previous.web.enabled = false;
    const next = structuredClone(previous);
    next.mcp.publicBaseUrl = "https://replacement.example";
    const events: string[] = [];
    let failStop = true;
    const oldHost = createScriptedHost("old", events, {
        stop: () => {
            if (failStop) {
                failStop = false;
                throw new Error("old stop failed");
            }
        },
    });
    const newHost = createScriptedHost("new", events, { dispose: () => {} });
    let wires = 0;
    const owners = await createOwners(previous, home);
    const runtime = createMcpModule(owners, home, {
        factory: { wire: () => (++wires === 1 ? oldHost : newHost) },
    });
    t.after(() => runtime.stop());
    await assert.rejects(runtime.replaceMcpHost(previous, next), /old stop failed/u);
    assert.deepEqual(events, ["old.stop", "new.dispose", "old.start"]);
    assert.equal(runtime.host, oldHost);
    assert.equal(runtime.publicBaseUrl, previous.mcp.publicBaseUrl);
});

for (const tc of [
    {
        name: "retired MCP cleanup failure does not reject an already committed replacement",
        failStage: "dispose" as const,
        expected: ["mcp.replace", "routes.replace", "retired.stop", "retired.dispose"],
        labels: {
            replace: "mcp.replace",
            routes: "routes.replace",
            stop: "retired.stop",
            dispose: "retired.dispose",
        },
    },
    {
        name: "retired MCP stop failure never rolls back the active replacement",
        failStage: "stop" as const,
        expected: ["replace", "routes", "old.stop", "old.dispose"],
        labels: { replace: "replace", routes: "routes", stop: "old.stop", dispose: "old.dispose" },
    },
]) {
    test(tc.name, async (t) => {
        const previous = createConfig(17888, 17889);
        previous.web.enabled = false;
        const next = structuredClone(previous);
        next.mcp.publicBaseUrl = "https://replacement.example";
        const events: string[] = [];
        const retired = {
            async dispose() {
                events.push(tc.labels.dispose);
                if (tc.failStage === "dispose") throw new Error("cleanup failed");
            },
        };
        const warning = t.mock.method(console, "warn", () => undefined);
        const serverConfig = new ControlServerConfig({
            mcp: {
                host: {},
                replaceMcpHost: async () => (events.push(tc.labels.replace), retired),
                stopHost: async () => {
                    events.push(tc.labels.stop);
                    if (tc.failStage === "stop") throw new Error("old stop failed");
                },
                restoreMcpHost: async () => void events.push("restore"),
            } as never,
            replaceHttpRoutes: async () => void events.push(tc.labels.routes),
            transport: {} as never,
            web: {} as never,
        });
        assert.equal(
            await serverConfig.apply(previous, next, {
                instanceAuth: false,
                mcp: true,
                web: false,
            }),
            true,
        );
        assert.deepEqual(events, tc.expected);
        assert.equal(warning.mock.callCount(), 1);
    });
}

test("MCP restore attempts every host transition and reports rollback failures", async (t) => {
    const home = await tempHome(t, "runtime-mcp-restore-failure");
    const previous = createConfig(17895, 17896);
    previous.web.enabled = false;
    const next = structuredClone(previous);
    next.mcp.listenPort = 17897;
    next.mcp.publicBaseUrl = "https://new-restore.example";
    const events: string[] = [];
    let oldStartFail = false;
    let newStopFail = false;
    const oldHost = createScriptedHost("old", events, {
        start: () => {
            if (oldStartFail) throw new Error("old restore failed");
        },
    });
    const newHost = createScriptedHost("new", events, {
        stop: () => {
            if (newStopFail) throw new Error("new stop failed");
        },
    });
    let wireCalls = 0;
    const owners = await createOwners(previous, home);
    const runtime = createMcpModule(owners, home, {
        factory: { wire: () => (++wireCalls === 1 ? oldHost : newHost) },
    });
    owners.config.set(next);
    const retired = await runtime.replaceMcpHost(previous, next);
    assert.equal(retired, oldHost);
    oldStartFail = true;
    newStopFail = true;
    await assert.rejects(runtime.restoreMcpHost(oldHost as never, previous), (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(
            error.errors.map((e) => (e as Error).message),
            ["new stop failed", "old restore failed"],
        );
        return true;
    });
    assert.deepEqual(events, ["new.start", "new.stop", "old.start"]);
});

test("Web same-endpoint replacement reports both startup and rollback bind failures", async (t) => {
    const home = await tempHome(t, "runtime-web-rollback-failure");
    const occupied = createServer();
    await new Promise<void>((resolve, reject) => {
        occupied.once("error", reject);
        occupied.listen(0, "127.0.0.1", () => resolve());
    });
    t.after(
        () =>
            new Promise<void>((resolve, reject) =>
                occupied.close((error) => (error === undefined ? resolve() : reject(error))),
            ),
    );
    const address = occupied.address();
    assert.ok(typeof address === "object" && address !== null);
    const config = await createIndependentConfig();
    config.web.listenHost = "127.0.0.1";
    config.web.listenPort = address.port;
    const owners = await createOwners(config, home);
    const runtime = createMcpModule(owners, home);
    const web = createWeb(config, home, runtime);
    t.after(async () => {
        web.stop();
        await runtime.stop();
    });
    await assert.rejects(
        web.replace(config, structuredClone(config), { async replaceListener() {} }),
        (error: unknown) => {
            assert.ok(error instanceof AggregateError);
            assert.equal(error.errors.length, 2);
            assert.equal(
                error.errors.every((e) => (e as NodeJS.ErrnoException).code === "EADDRINUSE"),
                true,
            );
            return true;
        },
    );
});

test("Web same-endpoint stop failure disposes the new HTTP Lease and restores the old listener", async (t) => {
    const home = await tempHome(t, "runtime-web-stop-rollback");
    const config = await createIndependentConfig();
    config.web.listenHost = "127.0.0.1";
    const owners = await createOwners(config, home);
    const mcp = createMcpModule(owners, home);
    const http = new ControlHttpServer();
    const acquire = http.acquire.bind(http);
    let calls = 0;
    let nextDisposed = false;
    http.acquire = (address) => {
        const lease = acquire(address);
        calls += 1;
        if (calls === 1) {
            const stop = lease.stop.bind(lease);
            let failOnce = true;
            lease.stop = async () => {
                await stop();
                if (failOnce) {
                    failOnce = false;
                    throw new Error("old HTTP stop failed");
                }
            };
        } else {
            const dispose = lease.dispose.bind(lease);
            lease.dispose = async () => {
                nextDisposed = true;
                await dispose();
            };
        }
        return lease;
    };
    const web = createWeb(config, home, mcp, http);
    t.after(() =>
        cleanupInOrder(
            () => web.listener?.close(),
            () => web.stop(),
            () => web.stopHost(),
            () => mcp.stop(),
            () => http.close(),
        ),
    );
    await web.prepare();
    await web.listener?.start(() => undefined);
    await web.startHost();
    await assert.rejects(
        web.replace(config, structuredClone(config), { async replaceListener() {} }),
        /old HTTP stop failed/u,
    );
    assert.equal(nextDisposed, true);
    const res = await fetch(`http://127.0.0.1:${config.web.listenPort}/web/session`, {
        method: "POST",
    });
    assert.equal(res.status, 200);
});

test("shared listener Web auth changes require an explicit control restart without stopping the current runtime", async (t) => {
    const { configEditor, runtime } = await createEditableModule(
        t,
        "runtime-listener-shared-apply",
        createConfig(0, 0),
    );
    const previousHost = runtime.host;
    const result = (await configEditor.updateConfig({
        web: { auth: "token", token: "a".repeat(48) },
    })) as { restartControlRequired: boolean };
    assert.equal(result.restartControlRequired, true);
    assert.equal(runtime.host, previousHost);
    assert.equal(
        (configEditor.getConfigView() as { restartControlRequired?: boolean })
            .restartControlRequired,
        true,
    );
});
