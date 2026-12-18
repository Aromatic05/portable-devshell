import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";

import type { ConfigRuntimeChangeSet } from "../../../../src/config/engine/Api.ts";
import { createContextRuntime } from "../../../../src/context/index.ts";
import { InstanceRegistry } from "../../../../src/instance/Registry.ts";
import {
    asInstanceName,
    MASKED_CONFIG_TOKEN,
    normalizeConfigInstanceDraft,
    type ControlConfig,
    type EnvironmentTransport,
    type InstanceProcessEnvelope,
    type InstanceRuntimeTransport,
    type JsonValue,
    type ProcessTransport,
} from "@portable-devshell/shared";
import { createTestInstance } from "../../../support/InstanceRuntime.ts";
import {
    captureWarnings,
    createEditorHarness,
    createMockMcpPort,
    withTempDir,
    type TestInstanceEditorCoordinator,
} from "./EditorHarness.ts";

const testProcessEnvelope = (): InstanceProcessEnvelope => ({
    lastSeq: 0,
    snapshot: {
        connectionState: "connected",
        daemonState: "running",
        lastSeq: 0,
        name: asInstanceName("local"),
        ready: true,
        status: "ready",
    },
    worker: {
        capabilities: { cancel: true, streaming: true, tools: true },
        platform: { arch: "x86_64", os: "linux" },
        protocolVersion: "1",
        version: "test",
    },
});
const testEnvironmentTransport: EnvironmentTransport = {
    async prepareExtensionResource() {
        throw new Error("Unused test environment transport.");
    },
    async prepareWorkspace(workspace) {
        return {
            projectMemoryAgentFile: `${workspace}/AGENTS.md`,
            projectMemoryDirectory: `${workspace}/.agent`,
            temporaryDirectory: "/tmp/context",
            workspace,
        };
    },
    async readAlerts() {
        return { advice: [] };
    },
    async releaseAlerts() {},
    async touchAlerts() {
        return { advice: [] };
    },
    async touchTemporaryDirectory() {},
};
const testProcessTransport: ProcessTransport = {
    async readLogs() {
        return [];
    },
    async refresh() {
        return testProcessEnvelope();
    },
    async snapshot() {
        return testProcessEnvelope();
    },
    async start() {
        throw new Error("Unused test process transport.");
    },
    async stop() {
        throw new Error("Unused test process transport.");
    },
    async subscribe() {
        throw new Error("Unused test process transport.");
    },
};
const testInstanceRuntimeTransport: InstanceRuntimeTransport = {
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
const createTestContextRuntime = (contextFile: string) =>
    createContextRuntime({
        contextFile,
        environment: () => testEnvironmentTransport,
        leaseInstance: () => ({ release() {} }),
        process: () => testProcessTransport,
        runtime: () => testInstanceRuntimeTransport,
    });

async function withOccupiedPort(fn: (port: number) => Promise<void>): Promise<void> {
    const occupied = createServer();
    await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
    const address = occupied.address();
    assert.ok(typeof address === "object" && address !== null);
    try {
        await fn(address.port);
    } finally {
        await new Promise<void>((resolve, reject) =>
            occupied.close((error) => (error === undefined ? resolve() : reject(error))),
        );
    }
}

test("config editor returns each patch apply summary to the initiating request", async () => {
    const h = createEditorHarness({ noopPreflight: true });
    const view = h.editor.getConfigView() as {
        instances: Array<{ security: { effectiveMode: string; mode: string } }>;
    };
    assert.equal(view.instances[0]?.security.mode, "disabled");
    assert.equal(view.instances[0]?.security.effectiveMode, "disabled");

    const configView = h.editor.getConfigView() as {
        instances: Array<Record<string, unknown>>;
    } & Record<string, unknown>;
    const validated = h.editor.validateConfigDraft({
        ...configView,
        instances: [
            {
                ...configView.instances[0],
                approvalPolicy: { mode: "ask" },
                security: { mode: "workspace" },
            },
        ],
    } as unknown as JsonValue) as {
        instances: Array<{ security: { effectiveMode: string; mode: string } }>;
    };
    assert.equal(validated.instances[0]?.security.mode, "workspace");
    assert.equal(h.config.instances[0]?.security.mode, "disabled");

    const instanceResult = (await h.instances.updateInstanceConfig({
        instanceName: "demo-local",
        patch: { approvalPolicy: { mode: "ask" }, security: { mode: "workspace" } },
    })) as { appliedChanges: Array<{ kind: string; target: string }> };
    assert.equal(h.writes.length, 1);
    assert.equal(h.config.instances[0]?.security.mode, "workspace");
    assert.equal(
        h.registry.get("demo-local")?.supervision.snapshot().effectiveSecurityMode,
        "workspace",
    );

    const mcpResult = (await h.editor.updateMcpConfig({
        patch: {
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 17891,
            publicBaseUrl: "http://127.0.0.1:17891",
        },
    })) as {
        appliedChanges: Array<{ kind: string; target: string }>;
        restartControlRequired: boolean;
    };
    const webResult = (await h.editor.updateWebConfig({
        patch: {
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 17892,
            publicBaseUrl: "127.0.0.1",
        },
    })) as {
        appliedChanges: Array<{ kind: string; target: string }>;
        restartControlRequired: boolean;
    };
    const authResult = (await h.instances.updateInstanceConfig({
        instanceName: "demo-local",
        patch: { mcp: { auth: "token", token: "0123456789abcdef0123456789abcdef" } },
    })) as {
        appliedChanges: Array<{ kind: string; target: string }>;
        affectedMcpEndpoints: string[];
    };

    assert.deepEqual(instanceResult.appliedChanges, [
        { kind: "instance.updated", target: "demo-local" },
    ]);
    assert.deepEqual(mcpResult.appliedChanges, [{ kind: "mcp.endpoint.updated", target: "mcp" }]);
    assert.equal(mcpResult.restartControlRequired, true);
    assert.deepEqual(webResult.appliedChanges, [{ kind: "web.updated", target: "web" }]);
    assert.equal(webResult.restartControlRequired, true);
    assert.deepEqual(authResult.appliedChanges, [
        { kind: "instance.updated", target: "demo-local" },
    ]);
    assert.deepEqual(authResult.affectedMcpEndpoints, ["/demo-local/mcp"]);
});

test("config batch update persists instance, MCP, and Web changes as one transaction", async () => {
    let runtimeApplyCalls = 0;
    const h = createEditorHarness({
        noopPreflight: true,
        runtimeApply: {
            async apply() {
                runtimeApplyCalls += 1;
                return false;
            },
        },
    });

    const result = (await h.editor.updateConfig({
        instance: {
            instanceName: "demo-local",
            patch: { approvalPolicy: { mode: "ask" }, security: { mode: "workspace" } },
        },
        mcp: { listenPort: 17891, publicBaseUrl: "http://127.0.0.1:17891" },
        web: { auth: "token", enabled: true, listenPort: 17892, token: "a".repeat(48) },
    })) as {
        appliedChanges: Array<{ kind: string; target: string }>;
        restartControlRequired: boolean;
    };

    assert.equal(h.writes.length, 1);
    assert.equal(runtimeApplyCalls, 1);
    assert.equal(h.config.instances[0]?.security.mode, "workspace");
    assert.equal(h.config.instances[0]?.approvalPolicy?.mode, "ask");
    assert.equal(h.config.mcp.listenPort, 17891);
    assert.equal(h.config.web.listenPort, 17892);
    assert.deepEqual(h.config.web.auth, { mode: "token", token: "a".repeat(48) });
    assert.equal(
        h.registry.get("demo-local")?.supervision.snapshot().effectiveSecurityMode,
        "workspace",
    );
    assert.deepEqual(result.appliedChanges, [
        { kind: "instance.updated", target: "demo-local" },
        { kind: "mcp.endpoint.updated", target: "mcp" },
        { kind: "web.updated", target: "web" },
    ]);
    assert.equal(result.restartControlRequired, true);
});

test("config batch preflight failure leaves every requested scope unchanged", async () => {
    await withOccupiedPort(async (port) => {
        const h = createEditorHarness();
        await assert.rejects(
            h.editor.updateConfig({
                instance: {
                    instanceName: "demo-local",
                    patch: { approvalPolicy: { mode: "ask" }, security: { mode: "workspace" } },
                },
                web: { enabled: true, listenHost: "127.0.0.1", listenPort: port },
            }),
            /Cannot bind HTTP listener 127\.0\.0\.1:/u,
        );
        assert.equal(h.writes.length, 0);
        assert.equal(h.config.instances[0]?.security.mode, "disabled");
        assert.equal(h.config.instances[0]?.approvalPolicy, undefined);
        assert.equal(h.config.web.enabled, false);
        assert.equal(
            h.registry.get("demo-local")?.supervision.snapshot().effectiveSecurityMode,
            "disabled",
        );
    });
});

test("config view and validation mask all tokens while updates preserve masked secrets", async () => {
    const strongToken = "a".repeat(48);
    const instanceToken = "instance-" + "b".repeat(48);
    const oauthApprovalToken = "oauth-approval-" + "c".repeat(48);
    const h = createEditorHarness({
        mutateConfig: (config) => {
            config.mcp.oauth2 = { approval: "token", token: oauthApprovalToken };
            config.web.auth = { mode: "token", token: strongToken };
            config.instances[0]!.mcp.auth = { mode: "token", token: instanceToken };
        },
    });

    const view = h.editor.getConfigView() as {
        instances: Array<Record<string, unknown>>;
        mcp: { oauth2: { token?: string } };
        web: { auth: string; token?: string };
    };
    assert.equal(view.mcp.oauth2.token, MASKED_CONFIG_TOKEN);
    assert.ok(!JSON.stringify(view).includes(oauthApprovalToken));
    assert.equal(view.web.auth, "token");
    assert.equal(view.web.token, MASKED_CONFIG_TOKEN);
    assert.ok(!JSON.stringify(view).includes(strongToken));
    assert.equal((view.instances[0]?.mcp as { token?: string }).token, MASKED_CONFIG_TOKEN);
    assert.ok(!JSON.stringify(view).includes(instanceToken));

    const draft = {
        ...view,
        instances: view.instances.map((i) => ({
            ...i,
            security: { mode: (i.security as { mode: string }).mode },
        })),
    };
    const validated = h.editor.validateConfigDraft(draft as unknown as JsonValue) as {
        mcp: { oauth2: { token?: string } };
        web: { token?: string };
    };
    assert.equal(validated.mcp.oauth2.token, MASKED_CONFIG_TOKEN);
    assert.equal(validated.web.token, MASKED_CONFIG_TOKEN);
    assert.ok(!JSON.stringify(validated).includes(oauthApprovalToken));
    assert.ok(!JSON.stringify(validated).includes(strongToken));
    assert.ok(!JSON.stringify(validated).includes(instanceToken));

    await h.instances.updateInstanceConfig({
        instanceName: h.config.instances[0]!.name,
        patch: { mcp: { auth: "token", token: MASKED_CONFIG_TOKEN } },
    });
    assert.deepEqual(h.config.instances[0]!.mcp.auth, { mode: "token", token: instanceToken });

    await h.editor.updateWebConfig({ patch: { auth: "token", token: MASKED_CONFIG_TOKEN } });
    assert.deepEqual(h.config.web.auth, { mode: "token", token: strongToken });

    await h.editor.updateMcpConfig({
        patch: { oauth2: { approval: "token", token: MASKED_CONFIG_TOKEN } },
    });
    assert.deepEqual(h.config.mcp.oauth2, { approval: "token", token: oauthApprovalToken });

    await h.editor.updateWebConfig({ patch: { auth: "token", token: "b".repeat(48) } });
    assert.deepEqual(h.config.web.auth, { mode: "token", token: "b".repeat(48) });
});

test("listener preflight rejects an occupied Web bind without persisting configuration", async () => {
    await withOccupiedPort(async (port) => {
        const h = createEditorHarness();
        await assert.rejects(
            h.editor.updateWebConfig({
                patch: { enabled: true, listenHost: "127.0.0.1", listenPort: port },
            }),
            /Cannot bind HTTP listener 127\.0\.0\.1:/u,
        );
        assert.equal(h.writes.length, 0);
        assert.equal(h.config.web.listenPort, 17890);
    });
});

test("listener preflight does not treat a disabled MCP endpoint as active", async () => {
    await withOccupiedPort(async (port) => {
        const h = createEditorHarness({
            configStore: { async write() {} },
            mutateConfig: (c) => {
                c.mcp.enabled = false;
                c.mcp.listenPort = port;
                c.web.listenPort = port;
            },
        });
        await assert.rejects(
            h.editor.updateWebConfig({ patch: { enabled: true } }),
            /Cannot bind HTTP listener 127\.0\.0\.1:/u,
        );
        assert.equal(h.config.web.enabled, false);
    });
});

test("endpoint runtime failure restores the prior persisted configuration", async () => {
    const h = createEditorHarness({
        noopPreflight: true,
        runtimeApply: {
            async apply() {
                throw new Error("new listener did not become healthy");
            },
        },
    });
    await assert.rejects(
        h.editor.updateWebConfig({ patch: { enabled: true, listenPort: 17891 } }),
        /new listener did not become healthy/u,
    );
    assert.equal(h.writes.length, 2);
    assert.equal(h.writes[0]?.web.listenPort, 17891);
    assert.equal(h.writes[1]?.web.listenPort, 17890);
    assert.equal(h.config.web.listenPort, 17890);
});

test("namespace auth updates apply runtime protection before exposing OAuth", async () => {
    let applyCalls = 0;
    const h = createEditorHarness({
        runtimeApply: {
            async apply() {
                applyCalls += 1;
                return true;
            },
        },
    });
    await h.instances.updateInstanceConfig({
        instanceName: "demo-local",
        patch: {
            mcp: {
                auth: "oauth2",
                oauth2: { requiredScopes: ["mcp"], resourceName: "demo-local" },
            },
        },
    });
    assert.equal(applyCalls, 1);
});

test("config editor hot-applies approval policy and rejects live worker rebuild", async () => {
    const approvalPolicies: unknown[] = [];
    let stopCalls = 0;
    const instanceDescriptor = descriptor(
        {
            snapshot: runningSnapshot,
            async stop() {
                stopCalls += 1;
                return stoppedSnapshot();
            },
        },
        {
            approval: {
                setPolicy(policy: unknown) {
                    approvalPolicies.push(policy);
                },
            },
        },
    );
    const originalUpdate = instanceDescriptor.update.bind(instanceDescriptor);
    instanceDescriptor.update = (next) => {
        approvalPolicies.push(next.approvalPolicy);
        originalUpdate(next);
    };
    const h = createEditorHarness({ instances: [instanceDescriptor] });
    registerLifecycle(h.instances, instanceDescriptor);

    const previous = h.config;
    await assert.rejects(
        h.instances.updateInstanceConfig({
            instanceName: "demo-local",
            patch: { alerts: { intervalMs: 2_000, maxUncommittedChanges: 5 } },
        }),
        /must be stopped before rebuilding/u,
    );
    assert.equal(h.config, previous);
    assert.equal(h.registry.get("demo-local"), instanceDescriptor);

    await h.instances.updateInstanceConfig({
        instanceName: "demo-local",
        patch: { approvalPolicy: { mode: "ask" } },
    });
    assert.equal(h.registry.get("demo-local"), instanceDescriptor);
    assert.equal(h.config.instances[0]?.approvalPolicy?.mode, "ask");
    assert.deepEqual(h.config.instances[0]?.alerts, previous.instances[0]?.alerts);

    const enabledChanges: boolean[] = [];
    h.instances.objectRegistry.onChange((event) => {
        if (event.kind === "instance")
            enabledChanges.push(h.registry.get("demo-local")?.config.enabled === true);
    });
    await h.instances.disableInstance({ instanceName: "demo-local" });
    assert.equal(h.config.instances[0]?.enabled, false);
    assert.equal(stopCalls, 1);
    assert.equal(h.config.instances[0]?.security.mode, "disabled");
    assert.deepEqual(approvalPolicies, [{ mode: "ask" }, { mode: "ask" }]);
    assert.equal(h.registry.get("demo-local"), undefined);
    assert.deepEqual(enabledChanges, [false]);

    await h.instances.enableInstance({ instanceName: "demo-local" });
    assert.equal(h.registry.get("demo-local")?.config.enabled, true);
    assert.deepEqual(enabledChanges, [false, true]);
});

test("generic enabled=false config patch stops the worker and cancels unresolved Workspace waits", async () => {
    let stopCalls = 0;
    const cancelledWaits: string[] = [];
    const waits = [
        { status: "waiting", waitId: "wait-question" },
        { status: "detached", waitId: "wait-process" },
        { status: "resolved", waitId: "wait-result" },
    ];
    const instanceDescriptor = descriptor(
        {
            reconfigure() {},
            snapshot: runningSnapshot,
            async stop() {
                stopCalls += 1;
                return stoppedSnapshot();
            },
        },
        {
            wait: {
                async cancel(waitId: string) {
                    cancelledWaits.push(waitId);
                    const wait = waits.find((e) => e.waitId === waitId)!;
                    wait.status = "cancelled";
                    return wait;
                },
                async get(waitId: string) {
                    return waits.find((e) => e.waitId === waitId);
                },
                async list() {
                    return waits;
                },
            },
        },
    );
    const h = createEditorHarness({ instances: [instanceDescriptor] });
    registerLifecycle(h.instances, instanceDescriptor);

    await h.instances.updateInstanceConfig({
        instanceName: "demo-local",
        patch: { enabled: false },
    });
    assert.equal(stopCalls, 1);
    assert.deepEqual(cancelledWaits, ["wait-question", "wait-process"]);
    assert.equal(waits.find((e) => e.waitId === "wait-result")?.status, "resolved");
    assert.equal(h.config.instances[0]?.enabled, false);
    assert.equal(h.registry.get("demo-local"), undefined);
});

test("failed managed-instance stop does not roll back a committed disable", async () => {
    const h = createEditorHarness({
        instances: [
            descriptor({
                snapshot: runningSnapshot,
                async stop() {
                    throw new Error("worker stop failed");
                },
            }),
        ],
    });
    const warnings = await captureWarnings(() =>
        h.instances.disableInstance({ instanceName: "demo-local" }),
    );
    assert.equal(h.writes.length, 1);
    assert.equal(h.config.instances[0]?.enabled, false);
    assert.equal(h.registry.get("demo-local"), undefined);
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0]), /cleanup was incomplete/u);
});

test("instance cleanup debt survives coordinator restart and gates the next generation", async () => {
    await withTempDir("instance-cleanup-debt", async (root) => {
        const cleanupDebtFile = join(root, "lifecycle-cleanup.json");
        const createRuntimeInstance = () =>
            descriptor({ snapshot: stoppedSnapshot, async retireRuntime() {} });
        const first = createEditorHarness({
            cleanupDebtFile,
            createRuntimeInstance,
            instances: [
                descriptor({
                    snapshot: runningSnapshot,
                    async stop() {
                        return stoppedSnapshot();
                    },
                }),
            ],
        });
        first.instances.registerInstanceGenerationRetirement(async () => {
            throw new Error("terminal retirement failed");
        });

        const warnings = await captureWarnings(() =>
            first.instances.disableInstance({ instanceName: "demo-local" }),
        );
        assert.equal(first.config.instances[0]?.enabled, false);
        assert.equal(first.registry.get("demo-local"), undefined);
        assert.equal(warnings.length, 1);

        const second = createEditorHarness({
            cleanupDebtFile,
            config: first.config,
            createRuntimeInstance,
            instances: [],
        });
        let replayedGenerationRetirement = 0;
        second.instances.registerInstanceGenerationRetirement(async () => {
            replayedGenerationRetirement += 1;
        });

        await second.instances.reconcileCleanupDebt();
        await second.instances.reconcileCleanupDebt();
        assert.equal(replayedGenerationRetirement, 1);

        await second.instances.enableInstance({ instanceName: "demo-local" });
        assert.equal(second.config.instances[0]?.enabled, true);
        assert.notEqual(second.registry.get("demo-local"), undefined);
    });
});

test("failed cleanup debt persistence does not leave a phantom in-memory debt", async () => {
    await withTempDir("instance-cleanup-debt-write-failure", async (root) => {
        const cleanupDebtFile = join(root, "lifecycle-cleanup.json");
        await writeFile(cleanupDebtFile, "[]\n", "utf8");
        const h = createEditorHarness({
            cleanupDebtFile,
            createRuntimeInstance: () => descriptor({ snapshot: stoppedSnapshot }),
            instances: [descriptor({ snapshot: stoppedSnapshot })],
        });
        let generationRetirements = 0;
        h.instances.registerInstanceGenerationRetirement(async () => {
            generationRetirements += 1;
        });
        const debtState = h.instances.objectRegistry.state(
            "/instances/cleanup-debt",
            "instances.cleanupDebt",
            {},
            "sqlite",
        );
        const origUpdate = debtState.update.bind(debtState);
        debtState.update = async () => {
            throw new Error("debt write unavailable");
        };

        const warnings = await captureWarnings(() =>
            h.instances.disableInstance({ instanceName: "demo-local" }),
        );
        debtState.update = origUpdate;
        assert.equal(warnings.length, 1);
        assert.equal(generationRetirements, 1);

        await h.instances.enableInstance({ instanceName: "demo-local" });
        assert.equal(generationRetirements, 1);
        assert.equal(h.config.instances[0]?.enabled, true);
    });
});

test("every disable entrypoint commits before cleanup and runs committed lifecycle once", async (t) => {
    const entrypoints: Array<{
        name: string;
        run(h: ReturnType<typeof createEditorHarness>): Promise<unknown>;
    }> = [
        {
            name: "disableInstance",
            run: (h) => h.instances.disableInstance({ instanceName: "demo-local" }),
        },
        {
            name: "updateInstanceConfig",
            run: (h) =>
                h.instances.updateInstanceConfig({
                    instanceName: "demo-local",
                    patch: { enabled: false },
                }),
        },
        {
            name: "updateConfig",
            run: (h) =>
                h.editor.updateConfig({
                    instance: { instanceName: "demo-local", patch: { enabled: false } },
                }),
        },
    ];
    for (const entrypoint of entrypoints) {
        await t.test(entrypoint.name, async () => {
            let stopCalls = 0;
            let startCalls = 0;
            const waiting = { status: "waiting", waitId: "wait-retirement-failure" };
            const instanceDescriptor = descriptor(
                {
                    snapshot: runningSnapshot,
                    async stop() {
                        stopCalls += 1;
                        return stoppedSnapshot();
                    },
                    async start() {
                        startCalls += 1;
                        return runningSnapshot();
                    },
                },
                {
                    wait: {
                        async cancel() {
                            throw new Error("wait retirement failed");
                        },
                        async get() {
                            return waiting;
                        },
                        async list() {
                            return [waiting];
                        },
                    },
                },
            );
            const h = createEditorHarness({ instances: [instanceDescriptor] });
            registerLifecycle(h.instances, instanceDescriptor);

            const warnings = await captureWarnings(() => entrypoint.run(h));
            assert.equal(stopCalls, 1);
            assert.equal(startCalls, 0);
            assert.equal(h.writes.length, 1);
            assert.equal(h.config.instances[0]?.enabled, false);
            assert.equal(h.registry.get("demo-local"), undefined);
            assert.equal(warnings.length, 1);
        });
    }
});

test("disable commits before stopping the Worker and retiring interactions", async () => {
    const actions: string[] = [];
    const h = createEditorHarness({
        instances: [
            descriptor({
                snapshot: runningSnapshot,
                async stop() {
                    actions.push("worker.stop");
                    return stoppedSnapshot();
                },
            }),
        ],
        onWrite: () => {
            actions.push("config.write");
        },
    });
    h.instances.registerInstanceDisableRetirement(async (instance) => {
        actions.push(`interaction.retire:${instance.name}`);
    });
    await h.instances.disableInstance({ instanceName: "demo-local" });
    assert.deepEqual(actions.slice(0, 3), [
        "config.write",
        "interaction.retire:demo-local",
        "worker.stop",
    ]);
    assert.equal(h.config.instances[0]?.enabled, false);
});

test("disable persistence failure performs no Worker or interaction cleanup", async () => {
    let stopCalls = 0;
    let startCalls = 0;
    const h = createEditorHarness({
        configStore: {
            async write() {
                throw new Error("config persistence failed");
            },
        },
        instances: [
            descriptor({
                snapshot: runningSnapshot,
                async stop() {
                    stopCalls += 1;
                    return stoppedSnapshot();
                },
                async start() {
                    startCalls += 1;
                    return runningSnapshot();
                },
            }),
        ],
    });
    await assert.rejects(
        h.instances.disableInstance({ instanceName: "demo-local" }),
        /config persistence failed/u,
    );
    assert.equal(stopCalls, 0);
    assert.equal(startCalls, 0);
    assert.equal(h.config.instances[0]?.enabled, true);
    assert.equal(h.registry.get("demo-local")?.config.enabled, true);
});

test("Control disable does not stop self-managed reverse workers but retires local pending interactions", async () => {
    let stopCalls = 0;
    const cancelledApprovals: string[] = [];
    const cancelledWaits: string[] = [];
    const instanceDescriptor = descriptor(
        {
            managementMode: "selfManaged",
            snapshot: runningSnapshot,
            async stop() {
                stopCalls += 1;
                throw new Error("must not stop self-managed worker");
            },
        },
        {
            approval: {
                async retire() {
                    cancelledApprovals.push("approval-self-managed");
                },
            },
            wait: {
                async cancel(waitId: string) {
                    cancelledWaits.push(waitId);
                    return { status: "cancelled", waitId };
                },
                async get() {
                    return undefined;
                },
                async list() {
                    return [{ status: "waiting", waitId: "wait-self-managed" }];
                },
            },
        },
    );
    const h = createEditorHarness({ instances: [instanceDescriptor] });
    registerLifecycle(h.instances, instanceDescriptor);

    await h.instances.disableInstance({ instanceName: "demo-local" });
    assert.equal(stopCalls, 0);
    assert.deepEqual(cancelledApprovals, ["approval-self-managed"]);
    assert.deepEqual(cancelledWaits, ["wait-self-managed"]);
    assert.equal(h.config.instances[0]?.enabled, false);
    assert.equal(h.registry.get("demo-local"), undefined);
});

test("batch instance failure restores a hot-applied endpoint before configuration and descriptor state", async () => {
    const actions: string[] = [];
    const writes: ControlConfig[] = [];
    const failure = new Error("worker reconfigure failed");
    let runtimePolicyMode = "none";
    let updateCalls = 0;
    const originalDescriptor = descriptor({ snapshot: stoppedSnapshot });
    const originalUpdate = originalDescriptor.update.bind(originalDescriptor);
    originalDescriptor.update = (next) => {
        updateCalls += 1;
        runtimePolicyMode = next.approvalPolicy?.mode ?? "none";
        actions.push(`instance:${runtimePolicyMode}`);
        if (updateCalls === 1) throw failure;
        originalUpdate(next);
    };
    let configChangeCount = 0;
    let runtimeWebEnabled = false;
    const h = createEditorHarness({
        onConfigChange: () => {
            configChangeCount += 1;
        },
        configStore: {
            async write(nextConfig: ControlConfig) {
                actions.push(`persist:${nextConfig.web.enabled}`);
                writes.push(nextConfig);
            },
        },
        instances: [originalDescriptor],
        noopPreflight: true,
        runtimeApply: {
            apply: async (_prev: ControlConfig, nextConfig: ControlConfig) => {
                runtimeWebEnabled = nextConfig.web.enabled;
                actions.push(`runtime:${runtimeWebEnabled}`);
                return true;
            },
        },
    });
    const previous = h.config;
    runtimeWebEnabled = previous.web.enabled;

    await assert.rejects(
        h.editor.updateConfig({
            instance: { instanceName: "demo-local", patch: { approvalPolicy: { mode: "ask" } } },
            web: { enabled: true },
        }),
        failure,
    );

    assert.deepEqual(actions, [
        "persist:true",
        "runtime:true",
        "instance:ask",
        "runtime:false",
        "persist:false",
        "instance:none",
    ]);
    assert.equal(writes.length, 2);
    assert.equal(writes[1], previous);
    assert.equal(h.config, previous);
    assert.equal(runtimePolicyMode, "none");
    assert.equal(updateCalls, 2);
    assert.equal(runtimeWebEnabled, previous.web.enabled);
    assert.equal(h.registry.get("demo-local"), originalDescriptor);
    assert.equal(configChangeCount, 0);
});

test("instance reconfigure failure restores persisted and runtime configuration", async () => {
    let runtimePolicyMode = "none";
    let failNext = true;
    const originalDescriptor = descriptor({ snapshot: stoppedSnapshot });
    const originalUpdate = originalDescriptor.update.bind(originalDescriptor);
    originalDescriptor.update = (next) => {
        runtimePolicyMode = next.approvalPolicy?.mode ?? "none";
        if (failNext) {
            failNext = false;
            throw new Error("instance update failed");
        }
        originalUpdate(next);
    };
    const h = createEditorHarness({ instances: [originalDescriptor] });

    await assert.rejects(
        h.instances.updateInstanceConfig({
            instanceName: "demo-local",
            patch: { approvalPolicy: { mode: "ask" } },
        }),
        /instance update failed/u,
    );
    assert.equal(h.writes.length, 2);
    assert.equal(h.config.instances[0]?.security.mode, "disabled");
    assert.equal(h.config.instances[0]?.approvalPolicy, undefined);
    assert.equal(runtimePolicyMode, "none");
    assert.equal(h.registry.get("demo-local"), originalDescriptor);
    assert.equal(originalDescriptor.config.enabled, true);
});

test("reverse configuration rebuild replaces only a disconnected offline binding", async () => {
    let offline = false;
    const current = descriptor(
        {
            managementMode: "selfManaged",
            snapshot: () => ({
                ...runningSnapshot(),
                ready: !offline,
                connectionState: offline ? "disconnected" : "connected",
                daemonState: offline ? "unknown" : "running",
                reverse: {
                    managementMode: "selfManaged",
                    availability: offline ? "offline" : "online",
                },
            }),
            stop: assert.fail,
        },
        { provider: "reverse" },
    );
    const h = createEditorHarness({
        createRuntimeInstance: (next) =>
            createTestInstance(next, { managementMode: "selfManaged" }),
        instances: [current],
        mutateConfig: (c) => {
            c.instances = [
                normalizeConfigInstanceDraft({ name: "demo-local", provider: "reverse" }),
            ];
        },
    });
    const patch = {
        instance: { instanceName: "demo-local", patch: { logs: { retentionDays: 14 } } },
    };
    await assert.rejects(h.editor.updateConfig(patch), /Disconnect self-managed/u);
    offline = true;
    await h.editor.updateConfig(patch);
    assert.equal(h.config.instances[0]?.logs?.retentionDays, 14);
    assert.ok(h.registry.get("demo-local"));
    assert.notEqual(h.registry.get("demo-local"), current);
});

test("successful instance rebuild replaces the descriptor then closes the old Worker generation", async () => {
    const actions: string[] = [];
    const oldDescriptor = descriptor({
        snapshot: stoppedSnapshot,
        async close() {
            actions.push("old.close");
        },
    });
    const replacement = descriptor({ snapshot: stoppedSnapshot });
    const h = createEditorHarness({
        createRuntimeInstance: () => {
            actions.push("replacement.prepare");
            return replacement;
        },
        instances: [oldDescriptor],
        onWrite: () => {
            actions.push("config.write");
        },
    });
    await h.instances.updateInstanceConfig({
        instanceName: "demo-local",
        patch: { tools: { scheduler: { maxRunning: 2 } } },
    });
    assert.equal(h.registry.get("demo-local"), replacement);
    assert.deepEqual(actions, ["replacement.prepare", "config.write", "old.close"]);
});

test("instance rebuild cleanup debt withholds replacement and reconciles before restart admission", async () => {
    await withTempDir("instance-rebuild-cleanup-debt", async (root) => {
        const cleanupDebtFile = join(root, "lifecycle-cleanup.json");
        let replacementClosed = 0;
        const replacement = descriptor({
            snapshot: stoppedSnapshot,
            async close() {
                replacementClosed += 1;
            },
        });
        const h = createEditorHarness({
            cleanupDebtFile,
            createRuntimeInstance: () => replacement,
            instances: [descriptor({ snapshot: stoppedSnapshot })],
        });
        h.instances.registerInstanceGenerationRetirement(async () => {
            throw new Error("old generation cleanup failed");
        });

        const warnings = await captureWarnings(() =>
            h.instances.updateInstanceConfig({
                instanceName: "demo-local",
                patch: { tools: { scheduler: { maxRunning: 2 } } },
            }),
        );
        assert.equal(h.writes.length, 1);
        assert.equal(h.config.instances[0]?.tools?.scheduler?.maxRunning, 2);
        assert.equal(h.registry.get("demo-local"), undefined);
        assert.equal(replacementClosed, 1);
        assert.equal(warnings.length, 1);

        const startupDescriptor = descriptor({ snapshot: stoppedSnapshot });
        const restarted = createEditorHarness({
            cleanupDebtFile,
            config: h.config,
            instances: [startupDescriptor],
        });
        let replayed = 0;
        restarted.instances.registerInstanceGenerationRetirement(async () => {
            replayed += 1;
            assert.equal(restarted.registry.get("demo-local"), undefined);
        });
        await restarted.instances.reconcileCleanupDebt();
        await restarted.instances.reconcileCleanupDebt();
        assert.equal(replayed, 1);
        assert.equal(restarted.registry.get("demo-local"), startupDescriptor);
    });
});

test("failed rebuild persistence closes the uncommitted replacement descriptor", async () => {
    let replacementClosed = 0;
    const oldDescriptor = descriptor({ snapshot: stoppedSnapshot });
    const replacement = descriptor({
        snapshot: stoppedSnapshot,
        async close() {
            replacementClosed += 1;
        },
    });
    const h = createEditorHarness({
        configStore: {
            async write() {
                throw new Error("rebuild persistence failed");
            },
        },
        createRuntimeInstance: () => replacement,
        instances: [oldDescriptor],
    });
    await assert.rejects(
        h.instances.updateInstanceConfig({
            instanceName: "demo-local",
            patch: { tools: { scheduler: { maxRunning: 2 } } },
        }),
        /rebuild persistence failed/u,
    );
    assert.equal(replacementClosed, 1);
    assert.equal(h.registry.get("demo-local"), oldDescriptor);
    assert.equal(h.config.instances[0]?.tools, undefined);
});

test("instance delete detaches Context before terminal resource cleanup", async () => {
    const actions: string[] = [];
    const waits = [
        { status: "waiting", waitId: "wait-live" },
        { status: "resolved", waitId: "wait-result" },
        { status: "consumed", waitId: "wait-history" },
    ];
    const h = createEditorHarness({
        detachContextInstance: async (instance) => {
            actions.push(`context.detach:${instance}`);
        },
        instances: [
            descriptor(
                {
                    snapshot: stoppedSnapshot,
                    async retireRuntime() {
                        actions.push("runtime.retire");
                    },
                    async retireProviderResources() {
                        actions.push("provider.retire");
                    },
                    async close() {
                        actions.push("worker.close");
                    },
                },
                {
                    approval: {
                        async retire() {
                            actions.push("approval.retire");
                        },
                    },
                    goal: {
                        async stopAll() {
                            actions.push("goals.stopAll");
                            return [];
                        },
                    },
                    todo: {
                        async cancelAll() {
                            actions.push("todos.cancelAll");
                        },
                    },
                    wait: {
                        async cancel(waitId: string) {
                            actions.push(`wait.cancel:${waitId}`);
                            const w = waits.find((e) => e.waitId === waitId)!;
                            w.status = "cancelled";
                            return w;
                        },
                        async consume(waitId: string) {
                            actions.push(`wait.consume:${waitId}`);
                            const w = waits.find((e) => e.waitId === waitId)!;
                            w.status = "consumed";
                            return w;
                        },
                        async get(waitId: string) {
                            return waits.find((e) => e.waitId === waitId);
                        },
                        async list() {
                            return waits;
                        },
                    },
                },
            ),
        ],
        mcp: {
            registerInstance() {},
            async retireMcpApp() {},
            unregisterInstance(instance: string) {
                actions.push(`mcp.unregister:${instance}`);
            },
        },
    });
    registerLifecycle(h.instances, h.registry.get("demo-local"));
    await h.instances.deleteInstance({ instanceName: "demo-local" });

    assert.deepEqual(actions, [
        "mcp.unregister:demo-local",
        "context.detach:demo-local",
        "approval.retire",
        "wait.cancel:wait-live",
        "wait.consume:wait-result",
        "goals.stopAll",
        "todos.cancelAll",
        "runtime.retire",
        "provider.retire",
        "worker.close",
    ]);
    assert.equal(h.config.instances.length, 0);
    assert.equal(h.registry.get("demo-local"), undefined);
});

test("deleting a disabled MCP instance preserves and reattaches its Context", async () => {
    await withTempDir("config-delete-context-isolated", async (contextHome) => {
        const contextPath = join(contextHome, "contexts.json");
        const contexts = createTestContextRuntime(contextPath);
        await contexts.initialize();
        const context = await contexts.api.registry.create({
            principal: "local",
            environments: [{ instance: "demo-local", workspace: "/historical" }],
        });
        const h = createEditorHarness({
            cleanupDebtFile: join(contextHome, "cleanup-debt.json"),
            detachContextInstance: async (instance) => {
                await contexts.api.detachInstance(instance);
            },
            instances: [],
            mutateConfig: (c) => {
                c.mcp.enabled = false;
                c.instances[0]!.enabled = false;
            },
        });

        await h.instances.deleteInstance({ instanceName: "demo-local" });
        assert.equal(h.config.instances.length, 0);
        const detached = await contexts.api.registry.lookup(context.ctxId, { principal: "local" });
        assert.equal(detached.status, "active");
        assert.deepEqual(detached.environments, []);
        assert.equal((await contexts.api.renew(context.ctxId)).status, "active");

        const restoredContexts = createTestContextRuntime(contextPath);
        await restoredContexts.initialize();
        assert.deepEqual(
            (await restoredContexts.api.registry.lookup(context.ctxId, { principal: "local" }))
                .environments,
            [],
        );
        await restoredContexts.api.registry.attachEnvironment(context.ctxId, {
            instance: "replacement",
            workspace: "/replacement",
        });
        assert.deepEqual(
            (await restoredContexts.api.registry.lookup(context.ctxId, { principal: "local" }))
                .environments,
            [{ instance: "replacement", workspace: "/replacement" }],
        );
    });
});

test("instance deletion starts cleanup-only worker before releasing pending Context alerts", async () => {
    await withTempDir("config-delete-context-alerts", async (contextHome) => {
        const instanceName = "demo-local";
        const events: string[] = [];
        let ready = false;
        const removedDescriptor = descriptor({
            managementMode: "controllerManaged",
            snapshot: () => ({ daemonState: ready ? "running" : "stopped", ready }),
            async start() {
                events.push("worker.start");
                ready = true;
            },
            async stop() {
                events.push("worker.stop");
                ready = false;
            },
            async releaseAlerts(workspace: string) {
                assert.equal(ready, true);
                events.push(`alerts.release:${workspace}`);
            },
            async retireRuntime() {
                events.push("worker.retire");
            },
            async retireProviderResources() {
                events.push("provider.retire");
            },
            async close() {
                events.push("worker.close");
            },
        });
        const contexts = createTestContextRuntime(join(contextHome, "contexts.json"));
        await contexts.initialize();
        const context = await contexts.api.registry.create({
            principal: "local",
            environments: [{ instance: instanceName, workspace: "/historical" }],
        });
        await contexts.api.registry.recordEnvironmentCleanup(context.ctxId, {
            instance: instanceName,
            kind: "instance_reference",
        });
        await contexts.api.registry.recordEnvironmentCleanup(context.ctxId, {
            instance: instanceName,
            kind: "alerts",
            workspace: "/historical",
        });
        const h = createEditorHarness({
            cleanupDebtFile: join(contextHome, "cleanup-debt.json"),
            detachContextInstance: async (instance) => {
                await contexts.api.detachInstance(instance);
            },
            instances: [removedDescriptor],
            mutateConfig: (c) => {
                c.mcp.enabled = false;
                c.instances[0]!.enabled = false;
            },
            reconcileContextInstanceCleanup: (instance, target) =>
                contexts.api.cleanup.reconcileInstance(instance, target),
        });

        await h.instances.deleteInstance({ instanceName });
        assert.deepEqual(events, [
            "worker.start",
            "alerts.release:/historical",
            "worker.stop",
            "worker.retire",
            "provider.retire",
            "worker.close",
        ]);
        assert.equal(h.registry.get(instanceName), undefined);
        assert.deepEqual(await contexts.api.registry.listEnvironmentCleanup(), []);
        await contexts.reconcile();
    });
});

test("failed Context cleanup keeps both debts and cleanup capability through retry and replay", async () => {
    await withTempDir("config-delete-context-alerts-retry", async (root) => {
        for (const mode of ["retry", "replay"] as const) {
            const instanceName = mode === "retry" ? "demo-local" : "demo-replay";
            const contextHome = join(root, mode);
            const cleanupDebtFile = join(contextHome, "cleanup-debt.json");
            const events: string[] = [];
            let allowRelease = false;
            let ready = false;
            let activeRegistry: InstanceRegistry | undefined;
            const makeWorker = (
                startTag: string,
                getReady: () => boolean,
                setReady: (v: boolean) => void,
            ) => ({
                managementMode: "controllerManaged",
                snapshot: () => ({
                    daemonState: getReady() ? "running" : "stopped",
                    ready: getReady(),
                }),
                async start() {
                    assert.equal(activeRegistry?.get(instanceName), undefined);
                    events.push(startTag);
                    setReady(true);
                },
                async releaseAlerts(workspace: string) {
                    assert.equal(getReady(), true);
                    events.push(`alerts.release:${workspace}`);
                    if (!allowRelease) throw new Error("alerts release unavailable");
                },
                async retireRuntime() {
                    events.push("worker.retire");
                },
                async retireProviderResources() {
                    events.push("provider.retire");
                },
                async close() {
                    events.push("worker.close");
                },
            });
            const originalDescriptor = descriptor(
                makeWorker(
                    "worker.start",
                    () => ready,
                    (v) => {
                        ready = v;
                    },
                ),
                { mcpPath: `/${instanceName}/mcp`, name: instanceName },
            );
            const contexts = createTestContextRuntime(join(contextHome, "contexts.json"));
            await contexts.initialize();
            const context = await contexts.api.registry.create({
                principal: "local",
                environments: [{ instance: instanceName, workspace: "/historical" }],
            });
            await contexts.api.registry.recordEnvironmentCleanup(context.ctxId, {
                instance: instanceName,
                kind: "alerts",
                workspace: "/historical",
            });

            const h = createEditorHarness({
                cleanupDebtFile,
                detachContextInstance: async (instance) => {
                    await contexts.api.detachInstance(instance);
                },
                instances: [originalDescriptor],
                mutateConfig: (c) => {
                    c.instances[0]!.name = instanceName;
                    c.instances[0]!.mcp.path = `/${instanceName}/mcp`;
                    c.instances[0]!.enabled = false;
                    c.mcp.enabled = false;
                },
                reconcileContextInstanceCleanup: (instance, target) =>
                    contexts.api.cleanup.reconcileInstance(instance, target),
            });
            activeRegistry = h.registry;

            const warnings = await captureWarnings(() =>
                h.instances.deleteInstance({ instanceName }),
            );
            assert.equal(warnings.length, 1);
            assert.equal(h.registry.get(instanceName), undefined);
            assert.deepEqual(await contexts.api.registry.listEnvironmentCleanup(), [
                {
                    ctxId: context.ctxId,
                    cleanup: { instance: instanceName, kind: "alerts", workspace: "/historical" },
                },
            ]);
            const persistedDebt = await h.instances.listCleanupDebts();
            assert.equal(persistedDebt[0]?.instance, instanceName);
            assert.equal(persistedDebt[0]?.operation, "delete");
            assert.equal(events.includes("worker.close"), false);
            assert.equal(events.includes("worker.retire"), false);

            allowRelease = true;
            if (mode === "retry") {
                await h.instances.reconcileCleanupDebt();
            } else {
                let replayReady = false;
                const replayDescriptor = descriptor(
                    makeWorker(
                        "replay.start",
                        () => replayReady,
                        (v) => {
                            replayReady = v;
                        },
                    ),
                    { mcpPath: `/${instanceName}/mcp`, name: instanceName },
                );
                const replay = createEditorHarness({
                    cleanupDebtFile,
                    config: h.config,
                    createRuntimeInstance: () => replayDescriptor,
                    detachContextInstance: async (instance) => {
                        await contexts.api.detachInstance(instance);
                    },
                    instances: [],
                    reconcileContextInstanceCleanup: (instance, target) =>
                        contexts.api.cleanup.reconcileInstance(instance, target),
                });
                activeRegistry = replay.registry;
                await replay.instances.reconcileCleanupDebt();
                assert.equal(replay.registry.get(instanceName), undefined);
                assert.ok(events.includes("replay.start"));
            }
            assert.deepEqual(await contexts.api.registry.listEnvironmentCleanup(), []);
            assert.equal((await h.instances.listCleanupDebts()).length, 0);
            assert.equal(events.at(-1), "worker.close");
            assert.ok(
                events.indexOf("alerts.release:/historical") < events.indexOf("worker.close"),
            );
        }
    });
});

test("instance delete preserves wait cleanup and readback failures", async () => {
    const waiting = { status: "waiting", waitId: "wait-readback" };
    const h = createEditorHarness({
        instances: [
            descriptor(
                { snapshot: stoppedSnapshot },
                {
                    wait: {
                        async cancel() {
                            throw new Error("wait cancel failed");
                        },
                        async consume() {
                            throw new Error("unused");
                        },
                        async get() {
                            throw new Error("wait readback failed");
                        },
                        async list() {
                            return [waiting];
                        },
                    },
                },
            ),
        ],
    });
    registerLifecycle(h.instances, h.registry.get("demo-local"));
    const warnings = await captureWarnings(() =>
        h.instances.deleteInstance({ instanceName: "demo-local" }),
    );
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0] instanceof AggregateError);
    const inner = warnings[0].errors[0];
    assert.ok(inner instanceof AggregateError);
    assert.deepEqual(
        inner.errors.map((e) => (e as Error).message),
        ["wait cancel failed", "wait readback failed"],
    );
});

test("instance delete does not treat a still-resolved wait as consumed", async () => {
    const resolved = { status: "resolved", waitId: "wait-result" };
    const h = createEditorHarness({
        instances: [
            descriptor(
                { snapshot: stoppedSnapshot },
                {
                    wait: {
                        async cancel() {
                            throw new Error("unused");
                        },
                        async consume() {
                            throw new Error("wait consume failed");
                        },
                        async get() {
                            return resolved;
                        },
                        async list() {
                            return [resolved];
                        },
                    },
                },
            ),
        ],
    });
    registerLifecycle(h.instances, h.registry.get("demo-local"));
    const warnings = await captureWarnings(() =>
        h.instances.deleteInstance({ instanceName: "demo-local" }),
    );
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0] instanceof AggregateError);
    const inner = warnings[0].errors[0];
    assert.ok(inner instanceof AggregateError);
    assert.deepEqual(
        inner.errors.map((e) => (e as Error).message),
        ["wait consume failed"],
    );
});

test("instance delete commits configuration before generation retirement", async () => {
    const actions: string[] = [];
    const h = createEditorHarness({
        instances: [descriptor({ snapshot: stoppedSnapshot })],
        onWrite: (next) => {
            actions.push(`config.write:${next.instances.length}`);
        },
    });
    h.instances.registerInstanceDeleteRetirement(async (instance) => {
        actions.push(`generation.retire:${instance.name}`);
    });
    await h.instances.deleteInstance({ instanceName: "demo-local" });
    assert.deepEqual(actions, ["config.write:0", "generation.retire:demo-local"]);
});

test("instance delete remains committed when generation retirement fails", async () => {
    const h = createEditorHarness({ instances: [descriptor({ snapshot: stoppedSnapshot })] });
    h.instances.registerInstanceDeleteRetirement(async () => {
        throw new Error("generation retirement failed");
    });
    const warnings = await captureWarnings(() =>
        h.instances.deleteInstance({ instanceName: "demo-local" }),
    );
    assert.deepEqual(
        h.writes.map((w) => w.instances.length),
        [0],
    );
    assert.equal(h.config.instances.length, 0);
    assert.equal(h.registry.get("demo-local"), undefined);
    assert.equal(warnings.length, 1);
});

test("instance delete remains committed when live-state retirement fails", async () => {
    const h = createEditorHarness({
        instances: [
            descriptor(
                { snapshot: stoppedSnapshot },
                {
                    goal: {
                        async stopAll() {
                            throw new Error("goal retirement failed");
                        },
                    },
                },
            ),
        ],
    });
    registerLifecycle(h.instances, h.registry.get("demo-local"));
    const warnings = await captureWarnings(() =>
        h.instances.deleteInstance({ instanceName: "demo-local" }),
    );
    assert.deepEqual(
        h.writes.map((w) => w.instances.length),
        [0],
    );
    assert.equal(h.config.instances.length, 0);
    assert.equal(h.registry.get("demo-local"), undefined);
    assert.equal(warnings.length, 1);
});

test("instance delete persistence failure performs no destructive cleanup", async () => {
    const actions: string[] = [];
    const h = createEditorHarness({
        configStore: {
            async write() {
                throw new Error("delete persistence failed");
            },
        },
        detachContextInstance: async (instance) => {
            actions.push(`context.detach:${instance}`);
        },
        instances: [
            descriptor(
                { snapshot: stoppedSnapshot },
                {
                    goal: {
                        async stopAll() {
                            actions.push("goals.stopAll");
                            return [];
                        },
                    },
                    todo: {
                        async cancelAll() {
                            actions.push("todos.cancelAll");
                        },
                    },
                },
            ),
        ],
    });
    await assert.rejects(
        h.instances.deleteInstance({ instanceName: "demo-local" }),
        /delete persistence failed/u,
    );
    assert.deepEqual(actions, []);
    assert.equal(h.config.instances.length, 1);
    assert.notEqual(h.registry.get("demo-local"), undefined);
});

test("instance delete commits failed and stale local instances while retaining unresolved runtime cleanup", async () => {
    for (const daemonState of ["failed", "stale"] as const) {
        const workerRetirements: string[] = [];
        const h = createEditorHarness({
            instances: [
                descriptor({
                    async retireProviderResources() {
                        workerRetirements.push("provider");
                        throw new Error("provider cleanup unavailable");
                    },
                    async retireRuntime() {
                        workerRetirements.push("runtime");
                        throw new Error("runtime cleanup must not require a degraded provider");
                    },
                    snapshot: () => ({
                        ...stoppedSnapshot(),
                        connectionState: daemonState === "failed" ? "failed" : "disconnected",
                        daemonState,
                        status: daemonState,
                    }),
                }),
            ],
        });
        const result = (await h.instances.deleteInstance({ instanceName: "demo-local" })) as Record<
            string,
            unknown
        >;
        assert.equal(result.cleanupPending, true);
        assert.equal((await h.instances.listCleanupDebts())[0]!.state, "pending");
        assert.equal(h.config.instances.length, 0, `${daemonState} config should be deleted`);
        assert.equal(
            h.registry.get("demo-local"),
            undefined,
            `${daemonState} descriptor should be removed`,
        );
        assert.deepEqual(
            workerRetirements,
            ["runtime", "provider"],
            `${daemonState} must retain failed runtime cleanup and still attempt provider cleanup`,
        );
    }
});

test("instance delete permits a stopped instance when runtime and provider cleanup are unreachable", async () => {
    const workerRetirements: string[] = [];
    const h = createEditorHarness({
        instances: [
            descriptor({
                async retireProviderResources() {
                    workerRetirements.push("provider");
                    throw new Error("provider cleanup unavailable");
                },
                async retireRuntime() {
                    workerRetirements.push("runtime");
                    throw new Error("Worker target probe failed for provider ssh.");
                },
                snapshot: stoppedSnapshot,
            }),
        ],
    });
    await h.instances.deleteInstance({ instanceName: "demo-local" });
    assert.equal(h.config.instances.length, 0);
    assert.equal(h.registry.get("demo-local"), undefined);
    assert.deepEqual(workerRetirements, ["runtime", "provider"]);
});

test("config editor allows deleting a running instance but rejects rebuild patches", async () => {
    const h = createEditorHarness({ instances: [descriptor({ snapshot: runningSnapshot })] });
    await assert.rejects(
        h.instances.updateInstanceConfig({
            instanceName: "demo-local",
            patch: { tools: { scheduler: { maxRunning: 2 } } },
        }),
        hasCode("instance.conflict"),
    );
    await assert.rejects(
        h.instances.updateInstanceConfig({
            instanceName: "demo-local",
            patch: { security: { mode: "workspace" } },
        }),
        hasCode("instance.conflict"),
    );
    assert.equal(h.writes.length, 0);
    assert.equal(h.config.instances[0]?.tools, undefined);
    assert.equal(h.config.instances[0]?.security.mode, "disabled");
    const result = (await h.instances.deleteInstance({ instanceName: "demo-local" })) as Record<
        string,
        unknown
    >;
    assert.equal(result.cleanupPending, false);
    assert.equal(h.writes.length, 1);
    assert.deepEqual(h.config.instances, []);
});

test("config editor hot-applies model Extension ACL and MCP auth changes without restarting control", async () => {
    const mcp = createMockMcpPort();
    const h = createEditorHarness({
        detachContextInstance: async () => undefined,
        instances: [
            descriptor(
                { async reconfigure() {}, snapshot: stoppedSnapshot },
                { modelExtensions: ["instance"] },
            ),
        ],
        mcp: mcp.port as never,
        mutateConfig: (c) => {
            c.instances[0]!.workspace.enabled = true;
        },
    });

    await h.instances.updateInstanceConfig({
        instanceName: "demo-local",
        patch: { extensions: { artifact: { enabled: false } } },
    });
    assert.equal(mcp.registered.length, 1);
    assert.deepEqual(mcp.retiredMcpApps, []);
    assert.equal(mcp.registered[0]?.instance, "demo-local");
    assert.deepEqual(mcp.registered[0]?.auth, { mode: "none" });
    assert.deepEqual(h.config.instances[0]?.extensions, { artifact: { enabled: false } });

    const token = "0123456789abcdef0123456789abcdef";
    await h.instances.updateInstanceConfig({
        instanceName: "demo-local",
        patch: { mcp: { auth: "token", token } },
    });
    assert.equal(mcp.registered[1]?.instance, "demo-local");
    assert.equal(h.config.instances[0]?.workspace.enabled, true);
    assert.deepEqual(mcp.registered[1]?.auth, { mode: "token", token });

    await h.instances.updateInstanceConfig({
        instanceName: "demo-local",
        patch: { workspace: { enabled: false } },
    });
    assert.deepEqual(mcp.retiredMcpApps, ["demo-local"]);
    assert.equal(mcp.registered[2]?.instance, "demo-local");
    assert.equal(h.config.instances[0]?.workspace.enabled, false);

    const authUpdate = (await h.instances.updateInstanceConfig({
        instanceName: "demo-local",
        patch: { mcp: { auth: "token", token } },
    })) as { appliedChanges: Array<{ kind: string; target: string }> };
    assert.deepEqual(mcp.registered[3]?.auth, { mode: "token", token });
    assert.deepEqual(authUpdate.appliedChanges, [
        { kind: "instance.updated", target: "demo-local" },
    ]);

    await h.instances.disableInstance({ instanceName: "demo-local" });
    assert.deepEqual(mcp.unregistered, ["demo-local"]);
    assert.deepEqual(mcp.retiredMcpApps, ["demo-local", "demo-local"]);
    await h.instances.enableInstance({ instanceName: "demo-local" });
    assert.equal(mcp.registered.length, 5);
    assert.equal(h.config.instances[0]?.workspace.enabled, false);
    await h.instances.updateInstanceConfig({
        instanceName: "demo-local",
        patch: { workspace: { enabled: true } },
    });
    assert.equal(mcp.registered.length, 6);
    assert.equal(h.config.instances[0]?.workspace.enabled, true);
    await h.instances.deleteInstance({ instanceName: "demo-local" });
    assert.deepEqual(mcp.unregistered, ["demo-local", "demo-local"]);
    assert.equal(h.registry.get("demo-local"), undefined);
});

test("config editor applies Core path updates transactionally and restores on runtime failure", async () => {
    const writes: ControlConfig[] = [];
    const runtimeChanges: Array<{ mcp: boolean; web: boolean }> = [];
    const committed: string[][] = [];
    let failRuntime = false;
    const h = createEditorHarness({
        onConfigChange: (paths) => committed.push([...paths]),
        configStore: {
            async write(nextConfig: ControlConfig) {
                writes.push(structuredClone(nextConfig));
            },
        },
        noopPreflight: true,
        runtimeApply: {
            async apply(
                _prev: ControlConfig,
                _next: ControlConfig,
                changes: ConfigRuntimeChangeSet,
            ) {
                runtimeChanges.push({ mcp: changes.mcp, web: changes.web });
                if (failRuntime) throw new Error("runtime apply failed");
                return true;
            },
        },
    });

    await h.editor.updateCorePaths({ "mcp.publicBaseUrl": "https://public.example.test/mcp" });
    assert.equal(h.config.mcp.publicBaseUrl, "https://public.example.test/mcp");
    assert.deepEqual(runtimeChanges, [{ mcp: true, web: false }]);
    assert.deepEqual(committed, [["mcp.publicBaseUrl"]]);

    const previousWebUrl = h.config.web.publicBaseUrl;
    failRuntime = true;
    await assert.rejects(
        () => h.editor.updateCorePaths({ "web.publicBaseUrl": "https://public.example.test/web" }),
        /runtime apply failed/u,
    );
    assert.equal(h.config.web.publicBaseUrl, previousWebUrl);
    assert.equal(
        writes.at(-1)?.web.publicBaseUrl,
        previousWebUrl,
        "rollback persists the previous Core Config",
    );
    assert.deepEqual(committed, [["mcp.publicBaseUrl"]]);
});

test("MCP OAuth2 approval changes also invalidate an active Web OAuth2 runtime", async () => {
    const changes: Array<{ mcp: boolean; web: boolean }> = [];
    const h = createEditorHarness({
        mutateConfig: (c) => {
            c.web = {
                ...c.web,
                auth: { mode: "oauth2", oauth2: { requiredScopes: ["web"], resourceName: "web" } },
                enabled: true,
            };
        },
        noopPreflight: true,
        runtimeApply: {
            async apply(
                _prev: ControlConfig,
                _next: ControlConfig,
                runtimeChanges: ConfigRuntimeChangeSet,
            ) {
                changes.push({ mcp: runtimeChanges.mcp, web: runtimeChanges.web });
                return true;
            },
        },
    });
    await h.editor.updateMcpConfig({
        patch: { oauth2: { approval: "token", token: "o".repeat(48) } },
    });
    assert.deepEqual(changes, [{ mcp: true, web: true }]);
});

function descriptor(worker: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const config = normalizeConfigInstanceDraft({
        enabled: (extra.enabled as boolean | undefined) ?? true,
        mcp: {
            enabled: (extra.mcpEnabled as boolean | undefined) ?? true,
            path: (extra.mcpPath as string | undefined) ?? "/demo-local/mcp",
        },
        name: (extra.name as string | undefined) ?? "demo-local",
        provider: (extra.provider as "local" | undefined) ?? "local",
    });
    const instance = createTestInstance(config, {
        managementMode: "controllerManaged",
        async retireRuntime() {},
        async retireProviderResources() {},
        ...worker,
    });
    const runtimeFields: Record<string, unknown> = {
        approval: {
            close() {},
            async retire() {},
            setPolicy() {},
            ...(extra.approval as Record<string, unknown> | undefined),
        },
        goal: {
            async continuation() {
                return {};
            },
            async list() {
                return [];
            },
            async manage() {
                return undefined;
            },
            async read() {
                return undefined;
            },
            async recordReentry() {},
            async stopAll() {
                return [];
            },
            async touch() {},
            ...(extra.goal as Record<string, unknown> | undefined),
        },
        todo: {
            async cancelAll() {},
            async control() {
                throw new Error("unused");
            },
            async delete() {},
            async read() {
                return { items: [], revision: 0, summary: { completed: 0, total: 0 } };
            },
            summaries() {
                return [];
            },
            async write() {
                throw new Error("unused");
            },
            ...(extra.todo as Record<string, unknown> | undefined),
        },
    };
    const reserved = new Set([
        "approval",
        "enabled",
        "goal",
        "mcpEnabled",
        "mcpPath",
        "modelExtensions",
        "name",
        "provider",
        "todo",
        "worker",
    ]);
    for (const [key, value] of Object.entries(extra)) {
        if (!reserved.has(key)) runtimeFields[key] = value;
    }
    return Object.assign(instance, runtimeFields);
}

interface TestLifecycleDescriptor {
    approval: { retire(reason: string): Promise<void>; setPolicy(policy: unknown): void };
    goal?: { stopAll(): Promise<unknown> };
    todo?: { cancelAll(): Promise<void> };
    wait?: {
        cancel(waitId: string): Promise<unknown>;
        consume?(waitId: string): Promise<unknown>;
        get?(waitId: string): Promise<unknown>;
        list(): Promise<Array<{ status: string; waitId: string }>>;
    };
}

function registerLifecycle(editor: TestInstanceEditorCoordinator, descriptorValue: unknown): void {
    const d = descriptorValue as TestLifecycleDescriptor;
    editor.registerInstanceDisableRetirement(async (instance) => {
        d.approval.setPolicy(instance.approvalPolicy);
        await d.approval.retire(`Instance ${instance.name} was disabled before approval.`);
        if (d.wait !== undefined) {
            for (const wait of await d.wait.list()) {
                if (wait.status !== "waiting" && wait.status !== "detached") continue;
                await d.wait.cancel(wait.waitId);
            }
        }
    });
    editor.registerInstanceDeleteRetirement(async (instance) => {
        const failures: unknown[] = [];
        await d.approval
            .retire(`Instance ${instance.name} was deleted.`)
            .catch((e) => failures.push(e));
        if (d.wait !== undefined) {
            try {
                for (const wait of await d.wait.list()) {
                    if (
                        wait.status !== "waiting" &&
                        wait.status !== "detached" &&
                        wait.status !== "resolved"
                    )
                        continue;
                    try {
                        if (wait.status === "resolved") await d.wait.consume?.(wait.waitId);
                        else await d.wait.cancel(wait.waitId);
                    } catch (error) {
                        let current: { status?: string } | undefined;
                        try {
                            current = (await d.wait.get?.(wait.waitId)) as
                                { status?: string } | undefined;
                        } catch (readError) {
                            failures.push(error, readError);
                            continue;
                        }
                        if (
                            current === undefined ||
                            current.status === "cancelled" ||
                            current.status === "consumed"
                        )
                            continue;
                        failures.push(error);
                    }
                }
            } catch (error) {
                failures.push(error);
            }
        }
        await d.goal?.stopAll().catch((e) => failures.push(e));
        await d.todo?.cancelAll().catch((e) => failures.push(e));
        if (failures.length > 0) {
            throw new AggregateError(
                failures,
                `Instance ${instance.name} domain retirement was incomplete.`,
            );
        }
    });
}

const stoppedSnapshot = () => ({
    connectionState: "disconnected",
    daemonState: "stopped",
    effectiveSecurityMode: "disabled",
    lastSeq: 0,
    name: "demo-local",
    ready: false,
    status: "stopped",
});
const runningSnapshot = () => ({
    connectionState: "connected",
    daemonState: "running",
    effectiveSecurityMode: "disabled",
    lastSeq: 0,
    name: "demo-local",
    ready: true,
    status: "ready",
});
const hasCode = (code: string) => (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
};
