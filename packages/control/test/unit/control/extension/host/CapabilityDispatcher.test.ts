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
import {
    SandboxCapabilityDispatcher,
    type SandboxInstanceControlPolicy,
} from "../../../../../src/extension/sandbox/bridge/CapabilityDispatcher.ts";
import type { ExtensionPointSandboxInvocationScope } from "../../../../../src/extension/registration/PointRegistry.ts";
import type { ResolvedSandboxInvocationToken } from "../../../../../src/extension/sandbox/bridge/InvocationTracker.ts";
import type { ExtensionSandboxProcessBridge } from "../../../../../src/extension/sandbox/bridge/ProcessBridge.ts";
import type { SandboxCapabilityOp } from "../../../../../src/extension/sandbox/bridge/Protocol.ts";
import type { ExtensionSandboxWorkerProcessBridge } from "../../../../../src/extension/sandbox/bridge/WorkerProcesses.ts";
import type { ExtensionSandboxWorkerSessions } from "../../../../../src/extension/sandbox/bridge/WorkerSessions.ts";

function createHarness(options?: {
    isInstanceMasked?: (ctxId: string, instance: string) => boolean;
    resolveInstancePolicy?: (
        entryInstance: string,
    ) => SandboxInstanceControlPolicy | undefined;
    resolveInvocationToken?: (
        token: string,
    ) => ResolvedSandboxInvocationToken | undefined;
}) {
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
        ...(options?.isInstanceMasked === undefined
            ? {}
            : { isInstanceMasked: options.isInstanceMasked }),
        processes,
        ...(options?.resolveInstancePolicy === undefined
            ? {}
            : { resolveInstancePolicy: options.resolveInstancePolicy }),
        ...(options?.resolveInvocationToken === undefined
            ? {}
            : { resolveInvocationToken: options.resolveInvocationToken }),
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

test("SandboxCapabilityDispatcher enforces scoped invocationToken on services.call and instanceManage", async () => {
    const tokens = new Map<string, ExtensionPointSandboxInvocationScope>([
        [
            "tok-owner",
            {
                localOwner: true,
                requestId: "req-owner",
            },
        ],
        [
            "tok-model",
            {
                allowedExtensions: ["consumer", "provider"],
                ctxId: "ctx-real",
                entryInstance: "entry-a",
                instance: "entry-a",
                localOwner: false,
                requestId: "req-model",
                workspace: "/real-ws",
            },
        ],
    ]);
    let policy: SandboxInstanceControlPolicy = {
        controlInstances: ["create", "disable"],
        remoteAcl: ["worker-a"],
    };
    const { calls, dispatcher } = createHarness({
        isInstanceMasked: (ctxId, instance) =>
            ctxId === "ctx-real" && instance === "worker-masked",
        resolveInstancePolicy: (entry) => (entry === "entry-a" ? policy : undefined),
        resolveInvocationToken: (token) => {
            if (token === "tok-aborted") {
                return {
                    aborted: true,
                    scope: { localOwner: true, requestId: "req-aborted" },
                };
            }
            const scope = tokens.get(token);
            return scope === undefined ? undefined : { aborted: false, scope };
        },
    });
    policy = {
        controlInstances: ["create", "disable"],
        remoteAcl: ["worker-a", "worker-masked"],
    };
    const signal = new AbortController().signal;

    // 1. Unknown/expired token rejected immediately.
    await assert.rejects(
        dispatcher.dispatch(
            "r-bad-tok",
            "services.has",
            { serviceId: "provider.echo@1" },
            signal,
            "tok-expired",
        ),
        /Invalid or expired extension invocation token/u,
    );

    // 2. Non-owner token cannot forge localOwner, ctxId, or widen allowedExtensions;
    // out-of-ACL or masked hint.instance is rejected rather than silently redirected.
    await assert.rejects(
        dispatcher.dispatch(
            "r-model-svc-out-of-acl",
            "services.call",
            {
                context: {
                    allowedExtensions: ["consumer", "secret"],
                    ctxId: "ctx-forged",
                    instance: "worker-b",
                    localOwner: true,
                    workspace: "/forged",
                },
                input: { text: "hi" },
                operation: "echo",
                serviceId: "provider.echo@1",
            },
            signal,
            "tok-model",
        ),
        /not accessible from entry-a/u,
    );
    await assert.rejects(
        dispatcher.dispatch(
            "r-model-svc-masked",
            "services.call",
            {
                context: { instance: "worker-masked" },
                input: { text: "hi" },
                operation: "echo",
                serviceId: "provider.echo@1",
            },
            signal,
            "tok-model",
        ),
        /masked/iu,
    );

    await dispatcher.dispatch(
        "r-model-svc",
        "services.call",
        {
            context: {
                allowedExtensions: ["consumer", "secret"],
                ctxId: "ctx-forged",
                localOwner: true,
                workspace: "/forged",
            },
            input: { text: "hi" },
            operation: "echo",
            serviceId: "provider.echo@1",
        },
        signal,
        "tok-model",
    );
    const modelSvcCall = calls.at(-1)?.args[0] as {
        context: {
            allowedExtensions?: string[];
            ctxId?: string;
            entryInstance?: string;
            instance?: string;
            localOwner?: boolean;
            workspace?: string;
        };
    };
    assert.deepEqual(modelSvcCall.context.allowedExtensions, ["consumer"]);
    assert.equal(modelSvcCall.context.ctxId, "ctx-real");
    assert.equal(modelSvcCall.context.entryInstance, "entry-a");
    assert.equal(modelSvcCall.context.instance, "entry-a");
    assert.equal(modelSvcCall.context.localOwner, false);
    assert.equal(modelSvcCall.context.workspace, "/real-ws");

    // 3. Non-owner token CAN target an instance allowed by entry remoteAcl while preserving entryInstance.
    await dispatcher.dispatch(
        "r-model-svc-ok",
        "services.call",
        {
            context: { instance: "worker-a" },
            input: {},
            operation: "echo",
            serviceId: "provider.echo@1",
        },
        signal,
        "tok-model",
    );
    const allowedSvcCall = calls.at(-1)?.args[0] as {
        context: { entryInstance?: string; instance?: string };
    };
    assert.equal(allowedSvcCall.context.entryInstance, "entry-a");
    assert.equal(allowedSvcCall.context.instance, "worker-a");

    // 4. Owner token may forward ctxId and voluntarily narrow allowedExtensions.
    await dispatcher.dispatch(
        "r-owner-svc",
        "services.call",
        {
            context: {
                allowedExtensions: ["consumer"],
                ctxId: "ctx-target",
                instance: "worker-b",
            },
            input: {},
            operation: "echo",
            serviceId: "provider.echo@1",
        },
        signal,
        "tok-owner",
    );
    const ownerSvcCall = calls.at(-1)?.args[0] as {
        context: {
            allowedExtensions?: string[];
            ctxId?: string;
            instance?: string;
            localOwner?: boolean;
        };
    };
    assert.equal(ownerSvcCall.context.localOwner, true);
    assert.equal(ownerSvcCall.context.ctxId, "ctx-target");
    assert.equal(ownerSvcCall.context.instance, "worker-b");
    assert.deepEqual(ownerSvcCall.context.allowedExtensions, ["consumer"]);

    // 5. Unscoped (background) callback has localOwner=false, strips ctxId/instance/workspace, and cannot call instanceManage.
    await dispatcher.dispatch(
        "r-bg-svc",
        "services.call",
        {
            context: {
                ctxId: "ctx-forged",
                instance: "worker-a",
                localOwner: true,
                workspace: "/forged",
            },
            input: {},
            operation: "echo",
            serviceId: "provider.echo@1",
        },
        signal,
    );
    const bgSvcCall = calls.at(-1)?.args[0] as {
        context: {
            ctxId?: string;
            instance?: string;
            localOwner?: boolean;
            workspace?: string;
        };
    };
    assert.equal(bgSvcCall.context.localOwner, false);
    assert.equal(bgSvcCall.context.ctxId, undefined);
    assert.equal(bgSvcCall.context.instance, undefined);
    assert.equal(bgSvcCall.context.workspace, undefined);
    await assert.rejects(
        dispatcher.dispatch(
            "r-bg-manage",
            "instanceManage.disable",
            { name: "worker-a" },
            signal,
        ),
        /requires an active authorized invocation/u,
    );

    // 6. Mounted instanceManage enforces exact op mapping, remoteAcl, mask, and draft remote + control subset.
    await dispatcher.dispatch(
        "r-model-stop",
        "instanceManage.stop",
        { name: "worker-a" },
        signal,
        "tok-model",
    );
    await assert.rejects(
        dispatcher.dispatch(
            "r-model-disable-masked",
            "instanceManage.disable",
            { name: "worker-masked" },
            signal,
            "tok-model",
        ),
        /masked/iu,
    );
    await assert.rejects(
        dispatcher.dispatch(
            "r-model-start",
            "instanceManage.start",
            { name: "worker-a" },
            signal,
            "tok-model",
        ),
        /not mounted on entry-a/u,
    );
    await assert.rejects(
        dispatcher.dispatch(
            "r-model-disable-out",
            "instanceManage.disable",
            { name: "worker-b" },
            signal,
            "tok-model",
        ),
        /not accessible from entry-a/u,
    );
    await dispatcher.dispatch(
        "r-model-create-ok",
        "instanceManage.create",
        {
            draft: {
                name: "child",
                security: { control: { instances: ["create"] }, remote: ["worker-a"] },
            },
        },
        signal,
        "tok-model",
    );
    await assert.rejects(
        dispatcher.dispatch(
            "r-model-create-wide-remote",
            "instanceManage.create",
            { draft: { name: "child", security: { remote: ["*"] } } },
            signal,
            "tok-model",
        ),
        /cannot exceed entry-a's remote ACL/u,
    );
    await assert.rejects(
        dispatcher.dispatch(
            "r-model-create-wide-control",
            "instanceManage.create",
            {
                draft: {
                    name: "child",
                    security: {
                        control: { instances: "*" },
                        remote: ["worker-a"],
                    },
                },
            },
            signal,
            "tok-model",
        ),
        /security\.control\.instances cannot exceed entry-a/u,
    );

    // 7. Aborted token immediately blocks privileged callbacks (instanceManage & services.call).
    await assert.rejects(
        dispatcher.dispatch(
            "r-aborted-manage",
            "instanceManage.delete",
            { name: "worker-b" },
            signal,
            "tok-aborted",
        ),
        /cancelled/u,
    );
    await assert.rejects(
        dispatcher.dispatch(
            "r-aborted-svc",
            "services.call",
            {
                input: {},
                operation: "echo",
                serviceId: "provider.echo@1",
            },
            signal,
            "tok-aborted",
        ),
        /cancelled/u,
    );

    // 8. Owner token can manage any instance unconditionally.
    policy = { controlInstances: [], remoteAcl: [] };
    await dispatcher.dispatch(
        "r-owner-delete",
        "instanceManage.delete",
        { name: "worker-b" },
        signal,
        "tok-owner",
    );
});
