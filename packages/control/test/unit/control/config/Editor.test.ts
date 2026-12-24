import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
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

const DEMO = "demo-local";
const unused = (label: string) => async () => {
    throw new Error(`Unused test ${label}.`);
};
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
    prepareExtensionResource: unused("environment transport"),
    async prepareWorkspace(workspace) {
        return {
            projectMemoryAgentFile: `${workspace}/AGENTS.md`,
            projectMemoryDirectory: `${workspace}/.agent`,
            temporaryDirectory: "/tmp/context",
            workspace,
        };
    },
    readAlerts: async () => ({ advice: [] }),
    releaseAlerts: async () => {},
    touchAlerts: async () => ({ advice: [] }),
    touchTemporaryDirectory: async () => {},
};
const testProcessTransport: ProcessTransport = {
    readLogs: async () => [],
    refresh: async () => testProcessEnvelope(),
    snapshot: async () => testProcessEnvelope(),
    start: unused("process transport"),
    stop: unused("process transport"),
    subscribe: unused("process transport"),
};
const testInstanceRuntimeTransport: InstanceRuntimeTransport = {
    acquireReference: async () => ({}),
    appendEvent: async () => {},
    readEvents: unused("instance runtime"),
    releaseReference: async () => {},
    subscribeEvents: unused("instance runtime"),
};
const createTestContextRuntime = (contextFile: string) =>
    createContextRuntime({
        contextFile,
        environment: () => testEnvironmentTransport,
        leaseInstance: () => ({ release() {} }),
        process: () => testProcessTransport,
        runtime: () => testInstanceRuntimeTransport,
    });

type Harness = ReturnType<typeof createEditorHarness>;
const upd = (h: Harness, patch: Record<string, unknown>, instanceName = DEMO) =>
    h.instances.updateInstanceConfig({ instanceName, patch } as never);
const del = (h: Harness, instanceName = DEMO) => h.instances.deleteInstance({ instanceName });
const dis = (h: Harness, instanceName = DEMO) => h.instances.disableInstance({ instanceName });
const en = (h: Harness, instanceName = DEMO) => h.instances.enableInstance({ instanceName });

const stoppedSnapshot = () => ({
    connectionState: "disconnected",
    daemonState: "stopped",
    effectiveSecurityMode: "disabled",
    lastSeq: 0,
    name: DEMO,
    ready: false,
    status: "stopped",
});
const runningSnapshot = () => ({
    connectionState: "connected",
    daemonState: "running",
    effectiveSecurityMode: "disabled",
    lastSeq: 0,
    name: DEMO,
    ready: true,
    status: "ready",
});
const hasCode = (code: string) => (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
};

interface WaitEntry {
    status: string;
    waitId: string;
}
function mockWait(
    waits: WaitEntry[],
    hooks: {
        onCancel?: (id: string) => void;
        onConsume?: (id: string) => void;
        onGet?: (id: string) => WaitEntry | undefined;
    } = {},
) {
    return {
        async cancel(waitId: string) {
            hooks.onCancel?.(waitId);
            const w = waits.find((e) => e.waitId === waitId)!;
            w.status = "cancelled";
            return w;
        },
        async consume(waitId: string) {
            hooks.onConsume?.(waitId);
            const w = waits.find((e) => e.waitId === waitId)!;
            w.status = "consumed";
            return w;
        },
        async get(waitId: string) {
            return hooks.onGet ? hooks.onGet(waitId) : waits.find((e) => e.waitId === waitId);
        },
        list: async () => waits,
    };
}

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
    assert.deepEqual(
        [view.instances[0]?.security.mode, view.instances[0]?.security.effectiveMode],
        ["disabled", "disabled"],
    );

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

    const instanceResult = (await upd(h, {
        approvalPolicy: { mode: "ask" },
        security: { mode: "workspace" },
    })) as { appliedChanges: Array<{ kind: string; target: string }> };
    assert.equal(h.writes.length, 1);
    assert.equal(h.config.instances[0]?.security.mode, "workspace");
    assert.equal(h.registry.get(DEMO)?.supervision.snapshot().effectiveSecurityMode, "workspace");

    const mcpResult = (await h.editor.updateConfig({
        mcp: {
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 17891,
            publicBaseUrl: "http://127.0.0.1:17891",
        },
    })) as {
        appliedChanges: Array<{ kind: string; target: string }>;
        restartControlRequired: boolean;
    };
    const webResult = (await h.editor.updateConfig({
        web: {
            enabled: true,
            listenHost: "127.0.0.1",
            listenPort: 17892,
            publicBaseUrl: "127.0.0.1",
        },
    })) as {
        appliedChanges: Array<{ kind: string; target: string }>;
        restartControlRequired: boolean;
    };
    const authResult = (await upd(h, {
        mcp: { auth: "token", token: "0123456789abcdef0123456789abcdef" },
    })) as {
        appliedChanges: Array<{ kind: string; target: string }>;
        affectedMcpEndpoints: string[];
    };

    assert.deepEqual(instanceResult.appliedChanges, [{ kind: "instance.updated", target: DEMO }]);
    assert.deepEqual(mcpResult.appliedChanges, [{ kind: "mcp.endpoint.updated", target: "mcp" }]);
    assert.equal(mcpResult.restartControlRequired, true);
    assert.deepEqual(webResult.appliedChanges, [{ kind: "web.updated", target: "web" }]);
    assert.equal(webResult.restartControlRequired, true);
    assert.deepEqual(authResult.appliedChanges, [{ kind: "instance.updated", target: DEMO }]);
    assert.deepEqual(authResult.affectedMcpEndpoints, [`/${DEMO}/mcp`]);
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
            instanceName: DEMO,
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
    assert.equal(h.registry.get(DEMO)?.supervision.snapshot().effectiveSecurityMode, "workspace");
    assert.deepEqual(result.appliedChanges, [
        { kind: "instance.updated", target: DEMO },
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
                    instanceName: DEMO,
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
            h.registry.get(DEMO)?.supervision.snapshot().effectiveSecurityMode,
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
    const serializedView = JSON.stringify(view);
    assert.deepEqual(
        [
            view.mcp.oauth2.token,
            view.web.auth,
            view.web.token,
            (view.instances[0]?.mcp as { token?: string }).token,
        ],
        [MASKED_CONFIG_TOKEN, "token", MASKED_CONFIG_TOKEN, MASKED_CONFIG_TOKEN],
    );
    for (const secret of [oauthApprovalToken, strongToken, instanceToken])
        assert.ok(!serializedView.includes(secret));

    const validated = h.editor.validateConfigDraft({
        ...view,
        instances: view.instances.map((i) => ({
            ...i,
            security: { mode: (i.security as { mode: string }).mode },
        })),
    } as unknown as JsonValue) as { mcp: { oauth2: { token?: string } }; web: { token?: string } };
    assert.equal(validated.mcp.oauth2.token, MASKED_CONFIG_TOKEN);
    assert.equal(validated.web.token, MASKED_CONFIG_TOKEN);
    for (const secret of [oauthApprovalToken, strongToken, instanceToken])
        assert.ok(!JSON.stringify(validated).includes(secret));

    await upd(
        h,
        { mcp: { auth: "token", token: MASKED_CONFIG_TOKEN } },
        h.config.instances[0]!.name,
    );
    assert.deepEqual(h.config.instances[0]!.mcp.auth, { mode: "token", token: instanceToken });
    await h.editor.updateConfig({ web: { auth: "token", token: MASKED_CONFIG_TOKEN } });
    assert.deepEqual(h.config.web.auth, { mode: "token", token: strongToken });
    await h.editor.updateConfig({
        mcp: { oauth2: { approval: "token", token: MASKED_CONFIG_TOKEN } },
    });
    assert.deepEqual(h.config.mcp.oauth2, { approval: "token", token: oauthApprovalToken });
    await h.editor.updateConfig({ web: { auth: "token", token: "b".repeat(48) } });
    assert.deepEqual(h.config.web.auth, { mode: "token", token: "b".repeat(48) });
});

test("listener preflight rejects an occupied Web bind without persisting configuration", async () => {
    await withOccupiedPort(async (port) => {
        const h = createEditorHarness();
        await assert.rejects(
            h.editor.updateConfig({
                web: { enabled: true, listenHost: "127.0.0.1", listenPort: port },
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
            h.editor.updateConfig({ web: { enabled: true } }),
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
        h.editor.updateConfig({ web: { enabled: true, listenPort: 17891 } }),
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
    await upd(h, {
        mcp: { auth: "oauth2", oauth2: { requiredScopes: ["mcp"], resourceName: DEMO } },
    });
    assert.equal(applyCalls, 1);
});

test("config editor hot-applies approval policy and rejects live worker rebuild", async () => {
    const approvalPolicies: unknown[] = [];
    let stopCalls = 0;
    const inst = descriptor(
        {
            snapshot: runningSnapshot,
            async stop() {
                stopCalls += 1;
                return stoppedSnapshot();
            },
        },
        { approval: { setPolicy: (p: unknown) => approvalPolicies.push(p) } },
    );
    const originalUpdate = inst.update.bind(inst);
    inst.update = (next) => {
        approvalPolicies.push(next.approvalPolicy);
        originalUpdate(next);
    };
    const h = createEditorHarness({ instances: [inst] });
    registerLifecycle(h.instances, inst);

    const previous = h.config;
    await assert.rejects(
        upd(h, { alerts: { intervalMs: 2_000, maxUncommittedChanges: 5 } }),
        /must be stopped before rebuilding/u,
    );
    assert.equal(h.config, previous);
    assert.equal(h.registry.get(DEMO), inst);

    await upd(h, { approvalPolicy: { mode: "ask" } });
    assert.equal(h.registry.get(DEMO), inst);
    assert.equal(h.config.instances[0]?.approvalPolicy?.mode, "ask");
    assert.deepEqual(h.config.instances[0]?.alerts, previous.instances[0]?.alerts);

    const enabledChanges: boolean[] = [];
    h.instances.objectRegistry.onChange((event) => {
        if (event.kind === "instance")
            enabledChanges.push(h.registry.get(DEMO)?.config.enabled === true);
    });
    await dis(h);
    assert.equal(h.config.instances[0]?.enabled, false);
    assert.equal(stopCalls, 1);
    assert.equal(h.config.instances[0]?.security.mode, "disabled");
    assert.deepEqual(approvalPolicies, [{ mode: "ask" }, { mode: "ask" }]);
    assert.equal(h.registry.get(DEMO), undefined);
    assert.deepEqual(enabledChanges, [false]);

    await en(h);
    assert.equal(h.registry.get(DEMO)?.config.enabled, true);
    assert.deepEqual(enabledChanges, [false, true]);
});

test("generic enabled=false config patch stops the worker and cancels unresolved Workspace waits", async () => {
    let stopCalls = 0;
    const cancelledWaits: string[] = [];
    const waits: WaitEntry[] = [
        { status: "waiting", waitId: "wait-question" },
        { status: "detached", waitId: "wait-process" },
        { status: "resolved", waitId: "wait-result" },
    ];
    const inst = descriptor(
        {
            reconfigure() {},
            snapshot: runningSnapshot,
            async stop() {
                stopCalls += 1;
                return stoppedSnapshot();
            },
        },
        { wait: mockWait(waits, { onCancel: (id) => cancelledWaits.push(id) }) },
    );
    const h = createEditorHarness({ instances: [inst] });
    registerLifecycle(h.instances, inst);

    await upd(h, { enabled: false });
    assert.equal(stopCalls, 1);
    assert.deepEqual(cancelledWaits, ["wait-question", "wait-process"]);
    assert.equal(waits.find((e) => e.waitId === "wait-result")?.status, "resolved");
    assert.equal(h.config.instances[0]?.enabled, false);
    assert.equal(h.registry.get(DEMO), undefined);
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
    const warnings = await captureWarnings(() => dis(h));
    assert.equal(h.writes.length, 1);
    assert.equal(h.config.instances[0]?.enabled, false);
    assert.equal(h.registry.get(DEMO), undefined);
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
                descriptor({ snapshot: runningSnapshot, stop: async () => stoppedSnapshot() }),
            ],
        });
        first.instances.registerInstanceGenerationRetirement(async () => {
            throw new Error("terminal retirement failed");
        });
        const warnings = await captureWarnings(() => dis(first));
        assert.equal(first.config.instances[0]?.enabled, false);
        assert.equal(first.registry.get(DEMO), undefined);
        assert.equal(warnings.length, 1);

        const second = createEditorHarness({
            cleanupDebtFile,
            config: first.config,
            createRuntimeInstance,
            instances: [],
        });
        let replayed = 0;
        second.instances.registerInstanceGenerationRetirement(async () => {
            replayed += 1;
        });
        await second.instances.reconcileCleanupDebt();
        await second.instances.reconcileCleanupDebt();
        assert.equal(replayed, 1);

        await en(second);
        assert.equal(second.config.instances[0]?.enabled, true);
        assert.notEqual(second.registry.get(DEMO), undefined);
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
        const warnings = await captureWarnings(() => dis(h));
        debtState.update = origUpdate;
        assert.equal(warnings.length, 1);
        assert.equal(generationRetirements, 1);
        await en(h);
        assert.equal(generationRetirements, 1);
        assert.equal(h.config.instances[0]?.enabled, true);
    });
});

test("every disable entrypoint commits before cleanup and runs committed lifecycle once", async (t) => {
    const entrypoints: Array<{ name: string; run(h: Harness): Promise<unknown> }> = [
        { name: "disableInstance", run: (h) => dis(h) },
        { name: "updateInstanceConfig", run: (h) => upd(h, { enabled: false }) },
        {
            name: "updateConfig",
            run: (h) =>
                h.editor.updateConfig({
                    instance: { instanceName: DEMO, patch: { enabled: false } },
                }),
        },
    ];
    for (const entrypoint of entrypoints) {
        await t.test(entrypoint.name, async () => {
            let stopCalls = 0;
            let startCalls = 0;
            const waiting = { status: "waiting", waitId: "wait-retirement-failure" };
            const inst = descriptor(
                {
                    snapshot: runningSnapshot,
                    stop: async () => ((stopCalls += 1), stoppedSnapshot()),
                    start: async () => ((startCalls += 1), runningSnapshot()),
                },
                {
                    wait: mockWait([waiting], {
                        onCancel: () => {
                            throw new Error("wait retirement failed");
                        },
                    }),
                },
            );
            const h = createEditorHarness({ instances: [inst] });
            registerLifecycle(h.instances, inst);
            const warnings = await captureWarnings(() => entrypoint.run(h));
            assert.deepEqual(
                [
                    stopCalls,
                    startCalls,
                    h.writes.length,
                    h.config.instances[0]?.enabled,
                    warnings.length,
                ],
                [1, 0, 1, false, 1],
            );
            assert.equal(h.registry.get(DEMO), undefined);
        });
    }
});

test("disable commits before stopping the Worker and retiring interactions", async () => {
    const actions: string[] = [];
    const h = createEditorHarness({
        instances: [
            descriptor({
                snapshot: runningSnapshot,
                stop: async () => (actions.push("worker.stop"), stoppedSnapshot()),
            }),
        ],
        onWrite: () => {
            actions.push("config.write");
        },
    });
    h.instances.registerInstanceDisableRetirement(async (instance) => {
        actions.push(`interaction.retire:${instance.name}`);
    });
    await dis(h);
    assert.deepEqual(actions.slice(0, 3), [
        "config.write",
        `interaction.retire:${DEMO}`,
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
                stop: async () => ((stopCalls += 1), stoppedSnapshot()),
                start: async () => ((startCalls += 1), runningSnapshot()),
            }),
        ],
    });
    await assert.rejects(dis(h), /config persistence failed/u);
    assert.deepEqual([stopCalls, startCalls], [0, 0]);
    assert.equal(h.config.instances[0]?.enabled, true);
    assert.equal(h.registry.get(DEMO)?.config.enabled, true);
});

test("Control disable does not stop self-managed reverse workers but retires local pending interactions", async () => {
    let stopCalls = 0;
    const cancelledApprovals: string[] = [];
    const cancelledWaits: string[] = [];
    const inst = descriptor(
        {
            managementMode: "selfManaged",
            snapshot: runningSnapshot,
            async stop() {
                stopCalls += 1;
                throw new Error("must not stop self-managed worker");
            },
        },
        {
            approval: { retire: async () => cancelledApprovals.push("approval-self-managed") },
            wait: mockWait([{ status: "waiting", waitId: "wait-self-managed" }], {
                onCancel: (id) => cancelledWaits.push(id),
                onGet: () => undefined,
            }),
        },
    );
    const h = createEditorHarness({ instances: [inst] });
    registerLifecycle(h.instances, inst);

    await dis(h);
    assert.equal(stopCalls, 0);
    assert.deepEqual(cancelledApprovals, ["approval-self-managed"]);
    assert.deepEqual(cancelledWaits, ["wait-self-managed"]);
    assert.equal(h.config.instances[0]?.enabled, false);
    assert.equal(h.registry.get(DEMO), undefined);
});

test("batch instance failure restores a hot-applied endpoint before configuration and descriptor state", async () => {
    const actions: string[] = [];
    const writes: ControlConfig[] = [];
    const failure = new Error("worker reconfigure failed");
    let runtimePolicyMode = "none";
    let updateCalls = 0;
    const original = descriptor({ snapshot: stoppedSnapshot });
    const origUpdate = original.update.bind(original);
    original.update = (next) => {
        updateCalls += 1;
        runtimePolicyMode = next.approvalPolicy?.mode ?? "none";
        actions.push(`instance:${runtimePolicyMode}`);
        if (updateCalls === 1) throw failure;
        origUpdate(next);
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
        instances: [original],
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
            instance: { instanceName: DEMO, patch: { approvalPolicy: { mode: "ask" } } },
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
    assert.deepEqual(
        [runtimePolicyMode, updateCalls, runtimeWebEnabled, configChangeCount],
        ["none", 2, previous.web.enabled, 0],
    );
    assert.equal(h.registry.get(DEMO), original);
});

test("instance reconfigure failure restores persisted and runtime configuration", async () => {
    let runtimePolicyMode = "none";
    let failNext = true;
    const original = descriptor({ snapshot: stoppedSnapshot });
    const origUpdate = original.update.bind(original);
    original.update = (next) => {
        runtimePolicyMode = next.approvalPolicy?.mode ?? "none";
        if (failNext) {
            failNext = false;
            throw new Error("instance update failed");
        }
        origUpdate(next);
    };
    const h = createEditorHarness({ instances: [original] });
    await assert.rejects(upd(h, { approvalPolicy: { mode: "ask" } }), /instance update failed/u);
    assert.equal(h.writes.length, 2);
    assert.equal(h.config.instances[0]?.security.mode, "disabled");
    assert.equal(h.config.instances[0]?.approvalPolicy, undefined);
    assert.equal(runtimePolicyMode, "none");
    assert.equal(h.registry.get(DEMO), original);
    assert.equal(original.config.enabled, true);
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
            c.instances = [normalizeConfigInstanceDraft({ name: DEMO, provider: "reverse" })];
        },
    });
    const patch = { instance: { instanceName: DEMO, patch: { logs: { retentionDays: 14 } } } };
    await assert.rejects(h.editor.updateConfig(patch), /Disconnect self-managed/u);
    offline = true;
    await h.editor.updateConfig(patch);
    assert.equal(h.config.instances[0]?.logs?.retentionDays, 14);
    assert.ok(h.registry.get(DEMO));
    assert.notEqual(h.registry.get(DEMO), current);
});

test("successful instance rebuild replaces the descriptor then closes the old Worker generation", async () => {
    const actions: string[] = [];
    const oldDescriptor = descriptor({
        snapshot: stoppedSnapshot,
        close: async () => {
            actions.push("old.close");
        },
    });
    const replacement = descriptor({ snapshot: stoppedSnapshot });
    const h = createEditorHarness({
        createRuntimeInstance: () => (actions.push("replacement.prepare"), replacement),
        instances: [oldDescriptor],
        onWrite: () => {
            actions.push("config.write");
        },
    });
    await upd(h, { tools: { scheduler: { maxRunning: 2 } } });
    assert.equal(h.registry.get(DEMO), replacement);
    assert.deepEqual(actions, ["replacement.prepare", "config.write", "old.close"]);
});

test("instance rebuild cleanup debt withholds replacement and reconciles before restart admission", async () => {
    await withTempDir("instance-rebuild-cleanup-debt", async (root) => {
        const cleanupDebtFile = join(root, "lifecycle-cleanup.json");
        let replacementClosed = 0;
        const replacement = descriptor({
            snapshot: stoppedSnapshot,
            close: async () => {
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
            upd(h, { tools: { scheduler: { maxRunning: 2 } } }),
        );
        assert.deepEqual(
            [
                h.writes.length,
                h.config.instances[0]?.tools?.scheduler?.maxRunning,
                replacementClosed,
                warnings.length,
            ],
            [1, 2, 1, 1],
        );
        assert.equal(h.registry.get(DEMO), undefined);

        const startupDescriptor = descriptor({ snapshot: stoppedSnapshot });
        const restarted = createEditorHarness({
            cleanupDebtFile,
            config: h.config,
            instances: [startupDescriptor],
        });
        let replayed = 0;
        restarted.instances.registerInstanceGenerationRetirement(async () => {
            replayed += 1;
            assert.equal(restarted.registry.get(DEMO), undefined);
        });
        await restarted.instances.reconcileCleanupDebt();
        await restarted.instances.reconcileCleanupDebt();
        assert.equal(replayed, 1);
        assert.equal(restarted.registry.get(DEMO), startupDescriptor);
    });
});

test("failed rebuild persistence closes the uncommitted replacement descriptor", async () => {
    let replacementClosed = 0;
    const oldDescriptor = descriptor({ snapshot: stoppedSnapshot });
    const replacement = descriptor({
        snapshot: stoppedSnapshot,
        close: async () => {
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
        upd(h, { tools: { scheduler: { maxRunning: 2 } } }),
        /rebuild persistence failed/u,
    );
    assert.equal(replacementClosed, 1);
    assert.equal(h.registry.get(DEMO), oldDescriptor);
    assert.equal(h.config.instances[0]?.tools, undefined);
});

test("instance delete detaches Context before terminal resource cleanup", async () => {
    const actions: string[] = [];
    const waits: WaitEntry[] = [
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
                    retireRuntime: async () => void actions.push("runtime.retire"),
                    retireProviderResources: async () => void actions.push("provider.retire"),
                    close: async () => void actions.push("worker.close"),
                },
                {
                    approval: { retire: async () => void actions.push("approval.retire") },
                    goal: { stopAll: async () => (actions.push("goals.stopAll"), []) },
                    todo: { cancelAll: async () => void actions.push("todos.cancelAll") },
                    wait: mockWait(waits, {
                        onCancel: (id) => actions.push(`wait.cancel:${id}`),
                        onConsume: (id) => actions.push(`wait.consume:${id}`),
                    }),
                },
            ),
        ],
        mcp: {
            registerInstance() {},
            async retireMcpApp() {},
            unregisterInstance: (instance: string) =>
                void actions.push(`mcp.unregister:${instance}`),
        },
    });
    registerLifecycle(h.instances, h.registry.get(DEMO));
    await del(h);
    assert.deepEqual(actions, [
        `mcp.unregister:${DEMO}`,
        `context.detach:${DEMO}`,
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
    assert.equal(h.registry.get(DEMO), undefined);
});

test("deleting a disabled MCP instance preserves and reattaches its Context", async () => {
    await withTempDir("config-delete-context-isolated", async (contextHome) => {
        const contextPath = join(contextHome, "contexts.json");
        const contexts = createTestContextRuntime(contextPath);
        await contexts.initialize();
        const context = await contexts.api.registry.create({
            principal: "local",
            environments: [{ instance: DEMO, workspace: "/historical" }],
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

        await del(h);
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
        const events: string[] = [];
        let ready = false;
        const removed = descriptor({
            managementMode: "controllerManaged",
            snapshot: () => ({ daemonState: ready ? "running" : "stopped", ready }),
            start: async () => void (events.push("worker.start"), (ready = true)),
            stop: async () => void (events.push("worker.stop"), (ready = false)),
            releaseAlerts: async (ws: string) => {
                assert.equal(ready, true);
                events.push(`alerts.release:${ws}`);
            },
            retireRuntime: async () => void events.push("worker.retire"),
            retireProviderResources: async () => void events.push("provider.retire"),
            close: async () => void events.push("worker.close"),
        });
        const contexts = createTestContextRuntime(join(contextHome, "contexts.json"));
        await contexts.initialize();
        const context = await contexts.api.registry.create({
            principal: "local",
            environments: [{ instance: DEMO, workspace: "/historical" }],
        });
        await contexts.api.registry.recordEnvironmentCleanup(context.ctxId, {
            instance: DEMO,
            kind: "instance_reference",
        });
        await contexts.api.registry.recordEnvironmentCleanup(context.ctxId, {
            instance: DEMO,
            kind: "alerts",
            workspace: "/historical",
        });
        const h = createEditorHarness({
            cleanupDebtFile: join(contextHome, "cleanup-debt.json"),
            detachContextInstance: async (i) => {
                await contexts.api.detachInstance(i);
            },
            instances: [removed],
            mutateConfig: (c) => {
                c.mcp.enabled = false;
                c.instances[0]!.enabled = false;
            },
            reconcileContextInstanceCleanup: (i, target) =>
                contexts.api.cleanup.reconcileInstance(i, target),
        });

        await del(h);
        assert.deepEqual(events, [
            "worker.start",
            "alerts.release:/historical",
            "worker.stop",
            "worker.retire",
            "provider.retire",
            "worker.close",
        ]);
        assert.equal(h.registry.get(DEMO), undefined);
        assert.deepEqual(await contexts.api.registry.listEnvironmentCleanup(), []);
        await contexts.reconcile();
    });
});

test("failed Context cleanup keeps both debts and cleanup capability through retry and replay", async () => {
    await withTempDir("config-delete-context-alerts-retry", async (root) => {
        for (const mode of ["retry", "replay"] as const) {
            const instanceName = mode === "retry" ? DEMO : "demo-replay";
            const contextHome = join(root, mode);
            const cleanupDebtFile = join(contextHome, "cleanup-debt.json");
            const events: string[] = [];
            let allowRelease = false;
            let activeRegistry: InstanceRegistry | undefined;
            const makeWorker = (startTag: string) => {
                let ready = false;
                return descriptor(
                    {
                        managementMode: "controllerManaged",
                        snapshot: () => ({ daemonState: ready ? "running" : "stopped", ready }),
                        async start() {
                            assert.equal(activeRegistry?.get(instanceName), undefined);
                            events.push(startTag);
                            ready = true;
                        },
                        async releaseAlerts(workspace: string) {
                            assert.equal(ready, true);
                            events.push(`alerts.release:${workspace}`);
                            if (!allowRelease) throw new Error("alerts release unavailable");
                        },
                        retireRuntime: async () => void events.push("worker.retire"),
                        retireProviderResources: async () => void events.push("provider.retire"),
                        close: async () => void events.push("worker.close"),
                    },
                    { mcpPath: `/${instanceName}/mcp`, name: instanceName },
                );
            };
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
            const ctxHooks = {
                detachContextInstance: async (i: string) => {
                    await contexts.api.detachInstance(i);
                },
                reconcileContextInstanceCleanup: (
                    i: string,
                    target: Parameters<typeof contexts.api.cleanup.reconcileInstance>[1],
                ) => contexts.api.cleanup.reconcileInstance(i, target),
            };
            const h = createEditorHarness({
                cleanupDebtFile,
                ...ctxHooks,
                instances: [makeWorker("worker.start")],
                mutateConfig: (c) => {
                    c.instances[0]!.name = instanceName;
                    c.instances[0]!.mcp.path = `/${instanceName}/mcp`;
                    c.instances[0]!.enabled = false;
                    c.mcp.enabled = false;
                },
            });
            activeRegistry = h.registry;

            const warnings = await captureWarnings(() => del(h, instanceName));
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
                const replay = createEditorHarness({
                    cleanupDebtFile,
                    config: h.config,
                    createRuntimeInstance: () => makeWorker("replay.start"),
                    ...ctxHooks,
                    instances: [],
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

for (const tc of [
    {
        name: "instance delete preserves wait cleanup and readback failures",
        wait: mockWait([{ status: "waiting", waitId: "wait-readback" }], {
            onCancel: () => {
                throw new Error("wait cancel failed");
            },
            onConsume: () => {
                throw new Error("unused");
            },
            onGet: () => {
                throw new Error("wait readback failed");
            },
        }),
        expected: ["wait cancel failed", "wait readback failed"],
    },
    {
        name: "instance delete does not treat a still-resolved wait as consumed",
        wait: mockWait([{ status: "resolved", waitId: "wait-result" }], {
            onCancel: () => {
                throw new Error("unused");
            },
            onConsume: () => {
                throw new Error("wait consume failed");
            },
        }),
        expected: ["wait consume failed"],
    },
]) {
    test(tc.name, async () => {
        const h = createEditorHarness({
            instances: [descriptor({ snapshot: stoppedSnapshot }, { wait: tc.wait })],
        });
        registerLifecycle(h.instances, h.registry.get(DEMO));
        const warnings = await captureWarnings(() => del(h));
        assert.equal(warnings.length, 1);
        assert.ok(warnings[0] instanceof AggregateError);
        const inner = warnings[0].errors[0];
        assert.ok(inner instanceof AggregateError);
        assert.deepEqual(
            inner.errors.map((e) => (e as Error).message),
            tc.expected,
        );
    });
}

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
    await del(h);
    assert.deepEqual(actions, ["config.write:0", `generation.retire:${DEMO}`]);
});

for (const tc of [
    {
        name: "instance delete remains committed when generation retirement fails",
        setup: (h: Harness) => {
            h.instances.registerInstanceDeleteRetirement(async () => {
                throw new Error("generation retirement failed");
            });
        },
        extra: {},
    },
    {
        name: "instance delete remains committed when live-state retirement fails",
        setup: (h: Harness) => registerLifecycle(h.instances, h.registry.get(DEMO)),
        extra: {
            goal: {
                async stopAll() {
                    throw new Error("goal retirement failed");
                },
            },
        },
    },
]) {
    test(tc.name, async () => {
        const h = createEditorHarness({
            instances: [descriptor({ snapshot: stoppedSnapshot }, tc.extra)],
        });
        tc.setup(h);
        const warnings = await captureWarnings(() => del(h));
        assert.deepEqual(
            h.writes.map((w) => w.instances.length),
            [0],
        );
        assert.equal(h.config.instances.length, 0);
        assert.equal(h.registry.get(DEMO), undefined);
        assert.equal(warnings.length, 1);
    });
}

test("instance delete persistence failure performs no destructive cleanup", async () => {
    const actions: string[] = [];
    const h = createEditorHarness({
        configStore: {
            async write() {
                throw new Error("delete persistence failed");
            },
        },
        detachContextInstance: async (i) => void actions.push(`context.detach:${i}`),
        instances: [
            descriptor(
                { snapshot: stoppedSnapshot },
                {
                    goal: { stopAll: async () => (actions.push("goals.stopAll"), []) },
                    todo: { cancelAll: async () => void actions.push("todos.cancelAll") },
                },
            ),
        ],
    });
    await assert.rejects(del(h), /delete persistence failed/u);
    assert.deepEqual(actions, []);
    assert.equal(h.config.instances.length, 1);
    assert.notEqual(h.registry.get(DEMO), undefined);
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
        const result = (await del(h)) as Record<string, unknown>;
        assert.equal(result.cleanupPending, true);
        assert.equal((await h.instances.listCleanupDebts())[0]!.state, "pending");
        assert.equal(h.config.instances.length, 0, `${daemonState} config should be deleted`);
        assert.equal(
            h.registry.get(DEMO),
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
    await del(h);
    assert.equal(h.config.instances.length, 0);
    assert.equal(h.registry.get(DEMO), undefined);
    assert.deepEqual(workerRetirements, ["runtime", "provider"]);
});

test("config editor allows deleting a running instance but rejects rebuild patches", async () => {
    const h = createEditorHarness({ instances: [descriptor({ snapshot: runningSnapshot })] });
    for (const patch of [
        { tools: { scheduler: { maxRunning: 2 } } },
        { security: { mode: "workspace" } },
    ])
        await assert.rejects(upd(h, patch), hasCode("instance.conflict"));
    assert.equal(h.writes.length, 0);
    assert.equal(h.config.instances[0]?.tools, undefined);
    assert.equal(h.config.instances[0]?.security.mode, "disabled");
    const result = (await del(h)) as Record<string, unknown>;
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

    await upd(h, { extensions: { artifact: { enabled: false } } });
    assert.equal(mcp.registered.length, 1);
    assert.deepEqual(mcp.retiredMcpApps, []);
    assert.equal(mcp.registered[0]?.instance, DEMO);
    assert.deepEqual(mcp.registered[0]?.auth, { mode: "none" });
    assert.deepEqual(h.config.instances[0]?.extensions, { artifact: { enabled: false } });

    const token = "0123456789abcdef0123456789abcdef";
    await upd(h, { mcp: { auth: "token", token } });
    assert.equal(mcp.registered[1]?.instance, DEMO);
    assert.equal(h.config.instances[0]?.workspace.enabled, true);
    assert.deepEqual(mcp.registered[1]?.auth, { mode: "token", token });

    await upd(h, { workspace: { enabled: false } });
    assert.deepEqual(mcp.retiredMcpApps, [DEMO]);
    assert.equal(mcp.registered[2]?.instance, DEMO);
    assert.equal(h.config.instances[0]?.workspace.enabled, false);

    const authUpdate = (await upd(h, { mcp: { auth: "token", token } })) as {
        appliedChanges: Array<{ kind: string; target: string }>;
    };
    assert.deepEqual(mcp.registered[3]?.auth, { mode: "token", token });
    assert.deepEqual(authUpdate.appliedChanges, [{ kind: "instance.updated", target: DEMO }]);

    await dis(h);
    assert.deepEqual(mcp.unregistered, [DEMO]);
    assert.deepEqual(mcp.retiredMcpApps, [DEMO, DEMO]);
    await en(h);
    assert.equal(mcp.registered.length, 5);
    assert.equal(h.config.instances[0]?.workspace.enabled, false);
    await upd(h, { workspace: { enabled: true } });
    assert.equal(mcp.registered.length, 6);
    assert.equal(h.config.instances[0]?.workspace.enabled, true);
    await del(h);
    assert.deepEqual(mcp.unregistered, [DEMO, DEMO]);
    assert.equal(h.registry.get(DEMO), undefined);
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
            async apply(_prev: ControlConfig, _next: ControlConfig, c: ConfigRuntimeChangeSet) {
                changes.push({ mcp: c.mcp, web: c.web });
                return true;
            },
        },
    });
    await h.editor.updateConfig({
        mcp: { oauth2: { approval: "token", token: "o".repeat(48) } },
    });
    assert.deepEqual(changes, [{ mcp: true, web: true }]);
});

const RESERVED_DESCRIPTOR_KEYS = new Set([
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

function descriptor(worker: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const config = normalizeConfigInstanceDraft({
        enabled: (extra.enabled as boolean | undefined) ?? true,
        mcp: {
            enabled: (extra.mcpEnabled as boolean | undefined) ?? true,
            path: (extra.mcpPath as string | undefined) ?? `/${DEMO}/mcp`,
        },
        name: (extra.name as string | undefined) ?? DEMO,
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
            continuation: async () => ({}),
            list: async () => [],
            manage: async () => undefined,
            read: async () => undefined,
            recordReentry: async () => {},
            stopAll: async () => [],
            touch: async () => {},
            ...(extra.goal as Record<string, unknown> | undefined),
        },
        todo: {
            cancelAll: async () => {},
            control: unused("todo.control"),
            delete: async () => {},
            read: async () => ({ items: [], revision: 0, summary: { completed: 0, total: 0 } }),
            summaries: () => [],
            write: unused("todo.write"),
            ...(extra.todo as Record<string, unknown> | undefined),
        },
    };
    for (const [key, value] of Object.entries(extra)) {
        if (!RESERVED_DESCRIPTOR_KEYS.has(key)) runtimeFields[key] = value;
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
        list(): Promise<WaitEntry[]>;
    };
}

function registerLifecycle(editor: TestInstanceEditorCoordinator, descriptorValue: unknown): void {
    const d = descriptorValue as TestLifecycleDescriptor;
    editor.registerInstanceDisableRetirement(async (instance) => {
        d.approval.setPolicy(instance.approvalPolicy);
        await d.approval.retire(`Instance ${instance.name} was disabled before approval.`);
        for (const w of (await d.wait?.list()) ?? []) {
            if (w.status === "waiting" || w.status === "detached") await d.wait!.cancel(w.waitId);
        }
    });
    editor.registerInstanceDeleteRetirement(async (instance) => {
        const failures: unknown[] = [];
        await d.approval
            .retire(`Instance ${instance.name} was deleted.`)
            .catch((e) => failures.push(e));
        if (d.wait !== undefined) {
            try {
                for (const w of await d.wait.list()) {
                    if (!["waiting", "detached", "resolved"].includes(w.status)) continue;
                    try {
                        if (w.status === "resolved") await d.wait.consume?.(w.waitId);
                        else await d.wait.cancel(w.waitId);
                    } catch (error) {
                        let current: { status?: string } | undefined;
                        try {
                            current = (await d.wait.get?.(w.waitId)) as
                                { status?: string } | undefined;
                        } catch (readError) {
                            failures.push(error, readError);
                            continue;
                        }
                        if (
                            current !== undefined &&
                            current.status !== "cancelled" &&
                            current.status !== "consumed"
                        )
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
