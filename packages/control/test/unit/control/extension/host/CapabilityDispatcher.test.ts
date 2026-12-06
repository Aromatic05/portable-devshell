import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionConfig } from "@portable-devshell/extension";
import type { ExtensionArtifactCapability } from "@portable-devshell/extension/artifact";
import type { ExtensionAssetCapability } from "@portable-devshell/extension/asset";
import type { ExtensionCoreConfigCapability } from "@portable-devshell/extension/config";
import type { ExtensionContextObserveCapability } from "@portable-devshell/extension/context";
import type {
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
} from "@portable-devshell/extension/instance";
import type { ExtensionServiceCapability } from "@portable-devshell/extension/service";
import type { ToolCallHistoryCapability } from "@portable-devshell/extension/toolcall";

import type { ExtensionDatabaseCapabilityControl } from "../../../../../src/extension/api/cap/database/index.ts";
import { SandboxCapabilityDispatcher } from "../../../../../src/extension/sandbox/bridge/CapabilityDispatcher.ts";
import type { ExtensionSandboxProcessBridge } from "../../../../../src/extension/sandbox/bridge/ProcessBridge.ts";
import type { SandboxCapabilityOp } from "../../../../../src/extension/sandbox/bridge/Protocol.ts";
import type { ExtensionSandboxWorkerProcessBridge } from "../../../../../src/extension/sandbox/bridge/WorkerProcesses.ts";
import type { ExtensionSandboxWorkerSessions } from "../../../../../src/extension/sandbox/bridge/WorkerSessions.ts";

function createHarness() {
    const calls: Array<{ args: unknown[]; op: string }> = [];
    const record = (op: string, ...args: unknown[]) => {
        calls.push({ args, op });
    };

    const config: ExtensionConfig = {
        get: async (path) => {
            record("config.get", path);
            return `val:${path}`;
        },
        onChange: () => () => undefined,
        update: async (patch) => {
            record("config.update", patch);
        },
    };
    const configCore: ExtensionCoreConfigCapability = {
        get: async (path) => {
            record("configCore.get", path);
            return `core:${path}`;
        },
        onChange: () => () => undefined,
        update: async (patch) => {
            record("configCore.update", patch);
        },
    };
    const artifacts: ExtensionArtifactCapability = {
        cancelTransfer: async (transferId) => {
            record("artifacts.cancelTransfer", transferId);
            return {} as never;
        },
        commitDirectory: async (input) => {
            record("artifacts.commitDirectory", input);
            return {} as never;
        },
        createShare: async (input) => {
            record("artifacts.createShare", input);
            return {} as never;
        },
        getTransfer: async (transferId) => {
            record("artifacts.getTransfer", transferId);
            return {} as never;
        },
        inspectDirectory: async (instance, artifactId) => {
            record("artifacts.inspectDirectory", instance, artifactId);
            return undefined;
        },
        listDirectories: async (instance) => {
            record("artifacts.listDirectories", instance);
            return [];
        },
        listShares: async () => [],
        listTransfers: async () => [],
        retainText: async (instance, text) => {
            record("artifacts.retainText", instance, text);
            return { expiresAtMs: 1, path: "/tmp/x", sourceBytes: text.length };
        },
        revokeShare: async (shareId) => {
            record("artifacts.revokeShare", shareId);
            return { revoked: true, shareId };
        },
        startTransfer: async (input) => {
            record("artifacts.startTransfer", input);
            return {} as never;
        },
        waitForTransfer: async (transferId) => {
            record("artifacts.waitForTransfer", transferId);
            return {} as never;
        },
    };
    const assets: ExtensionAssetCapability = {
        installBundle: async (sourcePath) => {
            record("assets.installBundle", sourcePath);
            return { directory: "/a", generation: "g1" };
        },
        installDirectory: async (sourcePath) => {
            record("assets.installDirectory", sourcePath);
            return { directory: "/a", generation: "g1" };
        },
        listBundles: async () => [],
        projectBundle: async (input) => {
            record("assets.projectBundle", input);
            return { transferredBytes: 42 };
        },
        removeBundle: async (generation) => {
            record("assets.removeBundle", generation);
        },
        resolveBundle: async (generation) => {
            record("assets.resolveBundle", generation);
            return undefined;
        },
    };
    const contextObserve: ExtensionContextObserveCapability = {
        list: async (query) => {
            record("contextObserve.list", query);
            return [];
        },
    };
    const database = {
        begin: (id: string) => {
            record("database.begin", id);
            return "tx-1";
        },
        closeHandle: (id: string) => {
            record("database.close", id);
        },
        end: (id: string, transaction: string, commit: boolean) => {
            record("database.end", id, transaction, commit);
        },
        execute: (id: string, command: unknown, transaction?: string) => {
            record("database.execute", id, command, transaction);
            return { changes: 1 };
        },
        openHandle: async (name: string) => {
            record("database.open", name);
            return "db-1";
        },
    } as unknown as ExtensionDatabaseCapabilityControl;
    const instanceEventPublish: ExtensionInstanceEventPublishCapability = {
        appendEvent: async (name, type, data) => {
            record("instanceEventPublish.appendEvent", name, type, data);
        },
    };
    const instanceManage: ExtensionInstanceManageCapability = {
        create: async (draft) => {
            record("instanceManage.create", draft);
            return { enabled: true, name: "inst" };
        },
        createSchema: async () => ({ type: "object" }),
        delete: async (name) => {
            record("instanceManage.delete", name);
        },
        disable: async (name) => {
            record("instanceManage.disable", name);
        },
        enable: async (name) => {
            record("instanceManage.enable", name);
        },
        start: async (name) => {
            record("instanceManage.start", name);
            return {} as never;
        },
        stop: async (name) => {
            record("instanceManage.stop", name);
            return {} as never;
        },
        validateCreate: async (draft) => {
            record("instanceManage.validateCreate", draft);
            return { ok: true };
        },
    };
    const instanceObserve: ExtensionInstanceObserveCapability = {
        list: async () => [],
        readLogs: async (name, query) => {
            record("instanceObserve.readLogs", name, query);
            return [];
        },
        refresh: async (name) => {
            record("instanceObserve.refresh", name);
            return {} as never;
        },
        snapshot: async (name) => {
            record("instanceObserve.snapshot", name);
            return {} as never;
        },
        watchEvents: async (name, watch) => {
            record("instanceObserve.watchEvents", name, watch.fromSeq);
        },
    };
    const processes = {
        send: async (input: unknown) => {
            record("processes.send", input);
        },
        start: async (input: unknown) => {
            record("processes.start", input);
            return { processId: "proc-1" };
        },
        terminate: async (input: unknown) => {
            record("processes.terminate", input);
        },
    } as unknown as ExtensionSandboxProcessBridge;
    const sessions = {
        callTool: async (id: string, input: unknown) => {
            record("sessions.callTool", id, input);
            return { ok: true };
        },
        close: async (sessionId: string) => {
            record("sessions.close", sessionId);
        },
        open: async (kind: string, input: unknown) => {
            record(`sessions.open.${kind}`, input);
            return { sessionId: "sess-1" };
        },
    } as unknown as ExtensionSandboxWorkerSessions;
    const toolCallHistory: ToolCallHistoryCapability = {
        listInstances: async () => [],
        read: async (instance, query) => {
            record("toolCallHistory.read", instance, query);
            return [];
        },
    };
    const workerProcesses = {
        close: async (processId: string) => {
            record("workerProcesses.close", processId);
        },
        finish: async (processId: string) => {
            record("workerProcesses.finish", processId);
        },
        read: async (processId: string) => {
            record("workerProcesses.read", processId);
            return "AQID";
        },
        start: async (input: unknown) => {
            record("workerProcesses.start", input);
            return "wp-1";
        },
        write: async (processId: string, data: string) => {
            record("workerProcesses.write", processId, data);
        },
    } as unknown as ExtensionSandboxWorkerProcessBridge;

    const dispatcher = new SandboxCapabilityDispatcher({
        artifacts,
        assets,
        config,
        configCore,
        contextObserve,
        database,
        instanceEventPublish,
        instanceManage,
        instanceObserve,
        processes,
        services: {
            call: async (input) => {
                record("services.call", input);
                return { echoed: true };
            },
            has: async (serviceId) => {
                record("services.has", serviceId);
                return true;
            },
            list: async (extensionId) => {
                record("services.list", extensionId);
                return [];
            },
        } satisfies ExtensionServiceCapability,
        send: () => undefined,
        sessions,
        toolCallHistory,
        workerProcesses,
    });

    return { calls, dispatcher };
}

test("SandboxCapabilityDispatcher rejects unknown operations and malformed boundary inputs", async () => {
    const { calls, dispatcher } = createHarness();
    const signal = new AbortController().signal;

    await assert.rejects(
        dispatcher.dispatch(
            "req-0",
            "unknown.op" as SandboxCapabilityOp,
            {},
            signal,
        ),
        TypeError,
    );

    const invalidCases: Array<[SandboxCapabilityOp, unknown]> = [
        ["config.get", null],
        ["config.get", { path: "" }],
        ["config.update", []],
        ["configCore.get", { path: 123 }],
        ["configCore.update", "invalid"],
        ["instanceManage.create", {}],
        ["instanceManage.validateCreate", null],
        ["instanceManage.start", { name: "" }],
        ["instanceManage.delete", { name: 42 }],
        ["instanceObserve.snapshot", {}],
        ["instanceObserve.readLogs", { name: "local", query: "bad" }],
        [
            "instanceObserve.readLogs",
            { name: "local", query: { limit: 1.5 } },
        ],
        [
            "instanceObserve.watchEvents",
            { fromSeq: "0", name: "local" },
        ],
        [
            "instanceObserve.watchEvents",
            { eventTypes: [123], fromSeq: 0, name: "local" },
        ],
        [
            "instanceObserve.watchEvents",
            { fromSeq: 0, name: "local", seed: "yes" },
        ],
        ["instanceEventPublish.appendEvent", { name: "local", type: "" }],
        ["processes.start", { command: "" }],
        ["processes.start", { args: [1], command: "node" }],
        [
            "processes.start",
            { command: "node", environment: { FOO: 123 } },
        ],
        ["processes.send", { processId: "p1" }],
        ["processes.terminate", { processId: "p1", signal: "" }],
        ["workerExecute.openSession", { workspace: "" }],
        ["workerDelegate.openSession", { instance: "", workspace: "/w" }],
        [
            "workerExecute.callTool",
            { sessionId: "s1", toolName: "bash" },
        ],
        ["workerDelegate.closeSession", { sessionId: "" }],
        [
            "workerProcesses.start",
            { executable: { collection: "" }, instance: "dev" },
        ],
        [
            "workerProcesses.start",
            { args: [123], executable: { collection: "c" }, instance: "dev" },
        ],
        ["workerProcesses.write", { data: 123, processId: "wp-1" }],
        ["artifacts.retainText", { instance: "local", text: "" }],
        [
            "artifacts.createShare",
            {
                authorityInstance: "local",
                source: {
                    handle: "h1",
                    instance: "local",
                    path: "a",
                    workspace: "/w",
                },
            },
        ],
        [
            "artifacts.startTransfer",
            {
                authorityInstance: "local",
                source: { handle: "h1", instance: "local" },
                target: { instance: "local", path: "", workspace: "/w" },
            },
        ],
        [
            "assets.projectBundle",
            {
                generation: "g1",
                target: { collection: "c", instance: "local", key: "" },
            },
        ],
        ["contextObserve.list", { status: "bogus" }],
        ["database.execute", { id: "db-1", mode: "drop", sql: "SELECT 1" }],
        [
            "database.execute",
            { id: "db-1", mode: "all", parameters: "bad", sql: "SELECT 1" },
        ],
        [
            "database.end",
            { commit: "true", id: "db-1", transaction: "tx-1" },
        ],
        ["toolCallHistory.read", { instance: "local", query: [] }],
        ["services.has", { serviceId: "" }],
        ["services.call", { operation: "run", serviceId: "" }],
        ["services.call", { operation: "", serviceId: "provider.echo@1" }],
    ];

    for (const [op, input] of invalidCases) {
        await assert.rejects(
            dispatcher.dispatch("req-invalid", op, input, signal),
            TypeError,
            `Expected TypeError for ${op} with input ${JSON.stringify(input)}`,
        );
    }

    assert.equal(calls.length, 0);
});

test("SandboxCapabilityDispatcher validates and forwards well-formed capability requests", async () => {
    const { calls, dispatcher } = createHarness();
    const signal = new AbortController().signal;

    assert.equal(
        await dispatcher.dispatch("r1", "config.get", { path: "a.b" }, signal),
        "val:a.b",
    );
    await dispatcher.dispatch("r2", "configCore.update", { "a.b": 1 }, signal);
    assert.deepEqual(
        await dispatcher.dispatch(
            "r3",
            "workerExecute.callTool",
            { input: { cmd: "ls" }, sessionId: "s1", toolName: "bash" },
            signal,
        ),
        { ok: true },
    );
    await dispatcher.dispatch(
        "r4",
        "workerProcesses.write",
        { data: "", processId: "wp-1" },
        signal,
    );
    assert.deepEqual(
        await dispatcher.dispatch(
            "r5",
            "contextObserve.list",
            undefined,
            signal,
        ),
        [],
    );
    assert.deepEqual(
        await dispatcher.dispatch(
            "r6",
            "processes.start",
            {
                args: ["--version"],
                command: "node",
                environment: { MODE: "test" },
                messages: false,
            },
            signal,
        ),
        { processId: "proc-1" },
    );

    assert.equal(
        await dispatcher.dispatch(
            "r7",
            "services.has",
            { serviceId: "provider.echo@1" },
            signal,
        ),
        true,
    );
    assert.deepEqual(
        await dispatcher.dispatch(
            "r8",
            "services.call",
            {
                context: { instance: "local" },
                input: { text: "hi" },
                operation: "echo",
                serviceId: "provider.echo@1",
            },
            signal,
        ),
        { echoed: true },
    );

    assert.deepEqual(
        calls.map((entry) => entry.op),
        [
            "config.get",
            "configCore.update",
            "sessions.callTool",
            "workerProcesses.write",
            "contextObserve.list",
            "processes.start",
            "services.has",
            "services.call",
        ],
    );
});
