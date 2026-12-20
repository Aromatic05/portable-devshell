import assert from "node:assert/strict";
import test from "node:test";

import {
    SandboxCapabilityDispatcher,
    type SandboxInstanceControlPolicy,
} from "../../../../../src/extension/sandbox/bridge/CapabilityDispatcher.ts";
import { createSandboxWorkerCapabilityClients } from "../../../../../src/extension/sandbox/worker/Capabilities.ts";
import { SandboxProcessRuntimeManager } from "../../../../../src/extension/sandbox/worker/ProcessRuntime.ts";
import type { ExtensionPointSandboxInvocationScope } from "../../../../../src/extension/registration/PointRegistry.ts";
import type { ResolvedSandboxInvocationToken } from "../../../../../src/extension/sandbox/bridge/InvocationTracker.ts";
import type { SandboxCapabilityOp } from "../../../../../src/extension/sandbox/bridge/Protocol.ts";

function createHarness(options?: {
    isInstanceMasked?: (ctxId: string, instance: string) => boolean;
    resolveInstancePolicy?: (entryInstance: string) => SandboxInstanceControlPolicy | undefined;
    resolveInvocationToken?: (token: string) => ResolvedSandboxInvocationToken | undefined;
}) {
    const calls: Array<{ args: unknown[]; op: string }> = [];
    const rec =
        <R>(op: string, result?: R) =>
        async (...args: unknown[]) => {
            calls.push({ args, op });
            return result as R;
        };
    const recSync =
        <R>(op: string, result?: R) =>
        (...args: unknown[]) => {
            calls.push({ args, op });
            return result as R;
        };
    const noop = () => () => undefined;

    const dispatcher = new SandboxCapabilityDispatcher({
        artifacts: {
            cancelTransfer: rec("artifacts.cancelTransfer", {}),
            commitDirectory: rec("artifacts.commitDirectory", {}),
            createShare: rec("artifacts.createShare", {}),
            getTransfer: rec("artifacts.getTransfer", {}),
            inspectDirectory: rec("artifacts.inspectDirectory", undefined),
            listDirectories: rec("artifacts.listDirectories", []),
            listShares: async () => [],
            listTransfers: async () => [],
            retainText: async (inst: string, text: string) => {
                calls.push({ args: [inst, text], op: "artifacts.retainText" });
                return { expiresAtMs: 1, path: "/tmp/x", sourceBytes: text.length };
            },
            revokeShare: async (shareId: string) => {
                calls.push({ args: [shareId], op: "artifacts.revokeShare" });
                return { revoked: true, shareId };
            },
            startTransfer: rec("artifacts.startTransfer", {}),
            waitForTransfer: rec("artifacts.waitForTransfer", {}),
        } as never,
        assets: {
            installBundle: rec("assets.installBundle", { directory: "/a", generation: "g1" }),
            installDirectory: rec("assets.installDirectory", { directory: "/a", generation: "g1" }),
            listBundles: async () => [],
            projectBundle: rec("assets.projectBundle", { transferredBytes: 42 }),
            removeBundle: rec("assets.removeBundle"),
            resolveBundle: rec("assets.resolveBundle", undefined),
        },
        config: {
            get: async (path) => {
                calls.push({ args: [path], op: "config.get" });
                return `val:${path}`;
            },
            onChange: noop,
            update: rec("config.update"),
        },
        configCore: {
            get: async (path) => {
                calls.push({ args: [path], op: "configCore.get" });
                return `core:${path}`;
            },
            onChange: noop,
            update: rec("configCore.update"),
        },
        contextObserve: { list: rec("contextObserve.list", []) },
        database: {
            begin: recSync("database.begin", "tx-1"),
            closeHandle: recSync("database.close"),
            end: recSync("database.end"),
            execute: recSync("database.execute", { changes: 1 }),
            openHandle: rec("database.open", "db-1"),
        } as never,
        instanceEventPublish: { appendEvent: rec("instanceEventPublish.appendEvent") },
        instanceManage: {
            create: rec("instanceManage.create", { enabled: true, name: "inst" }),
            createSchema: async () => ({ type: "object" }),
            delete: rec("instanceManage.delete"),
            disable: rec("instanceManage.disable"),
            enable: rec("instanceManage.enable"),
            start: rec("instanceManage.start", {}),
            stop: rec("instanceManage.stop", {}),
            validateCreate: rec("instanceManage.validateCreate", { ok: true }),
        } as never,
        instanceObserve: {
            list: async () => [],
            readLogs: rec("instanceObserve.readLogs", []),
            refresh: rec("instanceObserve.refresh", {}),
            snapshot: rec("instanceObserve.snapshot", {}),
            watchEvents: async (name: string, watch: { fromSeq?: number }) => {
                calls.push({ args: [name, watch.fromSeq], op: "instanceObserve.watchEvents" });
            },
        } as never,
        ...(options?.isInstanceMasked ? { isInstanceMasked: options.isInstanceMasked } : {}),
        processes: {
            send: rec("processes.send"),
            start: rec("processes.start", { processId: "proc-1" }),
            terminate: rec("processes.terminate"),
        } as never,
        ...(options?.resolveInstancePolicy
            ? { resolveInstancePolicy: options.resolveInstancePolicy }
            : {}),
        ...(options?.resolveInvocationToken
            ? { resolveInvocationToken: options.resolveInvocationToken }
            : {}),
        send: () => undefined,
        objects: {
            has: rec("objects.has", true),
            invoke: rec("objects.invoke", { echoed: true }),
        },
        sessions: {
            callTool: rec("sessions.callTool", { ok: true }),
            close: rec("sessions.close"),
            open: async (kind: string, input: unknown) => {
                calls.push({ args: [input], op: `sessions.open.${kind}` });
                return { sessionId: "sess-1" };
            },
        } as never,
        toolCallHistory: { listInstances: async () => [], read: rec("toolCallHistory.read", []) },
        workerProcesses: {
            close: rec("workerProcesses.close"),
            finish: rec("workerProcesses.finish"),
            read: rec("workerProcesses.read", "AQID"),
            start: rec("workerProcesses.start", "wp-1"),
            write: rec("workerProcesses.write"),
        } as never,
    });

    return { calls, dispatcher };
}

test("SandboxCapabilityDispatcher rejects unknown operations and malformed boundary inputs", async () => {
    const { calls, dispatcher } = createHarness();
    const signal = new AbortController().signal;

    await assert.rejects(
        dispatcher.dispatch("req-0", "unknown.op" as SandboxCapabilityOp, {}, signal),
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
        ["instanceObserve.readLogs", { name: "local", query: { limit: 1.5 } }],
        ["instanceObserve.watchEvents", { fromSeq: "0", name: "local" }],
        ["instanceObserve.watchEvents", { eventTypes: [123], fromSeq: 0, name: "local" }],
        ["instanceObserve.watchEvents", { fromSeq: 0, name: "local", seed: "yes" }],
        ["instanceEventPublish.appendEvent", { name: "local", type: "" }],
        ["processes.start", { command: "" }],
        ["processes.start", { args: [1], command: "node" }],
        ["processes.start", { command: "node", environment: { FOO: 123 } }],
        ["processes.send", { processId: "p1" }],
        ["processes.terminate", { processId: "p1", signal: "" }],
        ["workerExecute.openSession", { workspace: "" }],
        ["workerDelegate.openSession", { instance: "", workspace: "/w" }],
        ["workerExecute.callTool", { sessionId: "s1", toolName: "bash" }],
        ["workerDelegate.closeSession", { sessionId: "" }],
        ["workerProcesses.start", { executable: { collection: "" }, instance: "dev" }],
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
                source: { handle: "h1", instance: "local", path: "a", workspace: "/w" },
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
            { generation: "g1", target: { collection: "c", instance: "local", key: "" } },
        ],
        ["contextObserve.list", { status: "bogus" }],
        ["database.execute", { id: "db-1", mode: "drop", sql: "SELECT 1" }],
        ["database.execute", { id: "db-1", mode: "all", parameters: "bad", sql: "SELECT 1" }],
        ["database.end", { commit: "true", id: "db-1", transaction: "tx-1" }],
        ["toolCallHistory.read", { instance: "local", query: [] }],
        ["objects.has", { path: "" }],
        ["objects.invoke", { method: "run", path: "" }],
        ["objects.invoke", { method: "", path: "/extensions/provider/echo" }],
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

    assert.equal(await dispatcher.dispatch("r1", "config.get", { path: "a.b" }, signal), "val:a.b");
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
    assert.deepEqual(await dispatcher.dispatch("r5", "contextObserve.list", undefined, signal), []);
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
            "objects.has",
            { path: "/extensions/provider/echo" },
            signal,
        ),
        true,
    );
    assert.deepEqual(
        await dispatcher.dispatch(
            "r8",
            "objects.invoke",
            {
                context: { instance: "local" },
                input: { text: "hi" },
                method: "echo",
                path: "/extensions/provider/echo",
            },
            signal,
        ),
        { echoed: true },
    );

    assert.deepEqual(
        calls.map((e) => e.op),
        [
            "config.get",
            "configCore.update",
            "sessions.callTool",
            "workerProcesses.write",
            "contextObserve.list",
            "processes.start",
            "objects.has",
            "objects.invoke",
        ],
    );
});

test("SandboxCapabilityDispatcher enforces scoped invocationToken on objects.invoke and instanceManage", async () => {
    const tokens = new Map<string, ExtensionPointSandboxInvocationScope>([
        ["tok-owner", { localOwner: true, requestId: "req-owner" }],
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
        remoteAcl: ["worker-a", "worker-masked"],
    };
    const { calls, dispatcher } = createHarness({
        isInstanceMasked: (ctxId, instance) => ctxId === "ctx-real" && instance === "worker-masked",
        resolveInstancePolicy: (entry) => (entry === "entry-a" ? policy : undefined),
        resolveInvocationToken: (token) => {
            if (token === "tok-aborted")
                return { aborted: true, scope: { localOwner: true, requestId: "req-aborted" } };
            const scope = tokens.get(token);
            return scope === undefined ? undefined : { aborted: false, scope };
        },
    });
    const signal = new AbortController().signal;
    const callSvc = (id: string, ctx: Record<string, unknown>, tok?: string) =>
        dispatcher.dispatch(
            id,
            "objects.invoke",
            {
                context: ctx,
                input: { text: "hi" },
                method: "echo",
                path: "/extensions/provider/echo",
            },
            signal,
            tok,
        );
    const lastSvcCtx = () =>
        (calls.at(-1)?.args[0] as { context: Record<string, unknown> }).context;

    // 1. Unknown/expired token rejected immediately.
    await assert.rejects(
        dispatcher.dispatch(
            "r-bad-tok",
            "objects.has",
            { path: "/extensions/provider/echo" },
            signal,
            "tok-expired",
        ),
        /Invalid or expired extension invocation token/u,
    );

    // 2. Non-owner token rejects out-of-ACL/masked hint.instance and strips forged authority.
    await assert.rejects(
        callSvc(
            "r-model-svc-out",
            {
                allowedExtensions: ["consumer", "secret"],
                ctxId: "ctx-forged",
                instance: "worker-b",
                localOwner: true,
                workspace: "/forged",
            },
            "tok-model",
        ),
        /not accessible from entry-a/u,
    );
    await assert.rejects(
        callSvc("r-model-svc-masked", { instance: "worker-masked" }, "tok-model"),
        /masked/iu,
    );
    await callSvc(
        "r-model-svc",
        {
            allowedExtensions: ["consumer", "secret"],
            ctxId: "ctx-forged",
            localOwner: true,
            workspace: "/forged",
        },
        "tok-model",
    );
    const { signal: _sig, ...modelCtx } = lastSvcCtx();
    assert.deepEqual(modelCtx, {
        allowedExtensions: ["consumer"],
        ctxId: "ctx-real",
        entryInstance: "entry-a",
        instance: "entry-a",
        localOwner: false,
        requestId: "req-model",
        workspace: "/real-ws",
    });

    // 3. Non-owner token CAN target an instance allowed by entry remoteAcl while preserving entryInstance.
    await callSvc("r-model-svc-ok", { instance: "worker-a" }, "tok-model");
    assert.equal(lastSvcCtx().entryInstance, "entry-a");
    assert.equal(lastSvcCtx().instance, "worker-a");
    // Path-embedded instance smuggling is checked against ACL, mask, context mismatch, and background calls.
    await assert.rejects(
        dispatcher.dispatch(
            "r-smug-acl",
            "objects.invoke",
            { input: {}, method: "echo", path: "/instances/worker-b/echo" },
            signal,
            "tok-model",
        ),
        /not accessible from entry-a/u,
    );
    await assert.rejects(
        dispatcher.dispatch(
            "r-smug-mask",
            "objects.invoke",
            { input: {}, method: "echo", path: "/instances/worker-masked/echo" },
            signal,
            "tok-model",
        ),
        /masked/iu,
    );
    await assert.rejects(
        dispatcher.dispatch(
            "r-smug-mis",
            "objects.invoke",
            {
                context: { instance: "entry-a" },
                input: {},
                method: "echo",
                path: "/instances/worker-a/echo",
            },
            signal,
            "tok-model",
        ),
        /does not match/u,
    );
    await assert.rejects(
        dispatcher.dispatch(
            "r-smug-bg",
            "objects.invoke",
            { input: {}, method: "echo", path: "/instances/worker-a/echo" },
            signal,
        ),
        /not accessible/u,
    );
    await dispatcher.dispatch(
        "r-smug-ok",
        "objects.invoke",
        { input: {}, method: "echo", path: "/instances/worker-a/echo" },
        signal,
        "tok-model",
    );
    assert.equal(lastSvcCtx().instance, "worker-a");

    // 4. Owner token may forward ctxId and voluntarily narrow allowedExtensions.
    await callSvc(
        "r-owner-svc",
        { allowedExtensions: ["consumer"], ctxId: "ctx-target", instance: "worker-b" },
        "tok-owner",
    );
    assert.equal(lastSvcCtx().localOwner, true);
    assert.equal(lastSvcCtx().ctxId, "ctx-target");
    assert.equal(lastSvcCtx().instance, "worker-b");
    assert.deepEqual(lastSvcCtx().allowedExtensions, ["consumer"]);

    // 5. Unscoped (background) callback strips ctxId/instance/workspace and cannot call instanceManage.
    await callSvc("r-bg-svc", {
        ctxId: "ctx-forged",
        instance: "worker-a",
        localOwner: true,
        workspace: "/forged",
    });
    assert.equal(lastSvcCtx().localOwner, false);
    assert.equal(lastSvcCtx().ctxId, undefined);
    assert.equal(lastSvcCtx().instance, undefined);
    assert.equal(lastSvcCtx().workspace, undefined);
    await assert.rejects(
        dispatcher.dispatch("r-bg-manage", "instanceManage.disable", { name: "worker-a" }, signal),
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
                    security: { control: { instances: "*" }, remote: ["worker-a"] },
                },
            },
            signal,
            "tok-model",
        ),
        /security\.control\.instances cannot exceed entry-a/u,
    );

    // 7. Aborted token immediately blocks privileged callbacks (instanceManage & objects.invoke).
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
            "objects.invoke",
            { input: {}, method: "echo", path: "/extensions/provider/echo" },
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

test("workerProcesses handle I/O requests opt out of ambient invocation tokens", async () => {
    const seen: Array<{ op: string; unscoped?: boolean }> = [];
    const { capabilities } = createSandboxWorkerCapabilityClients({
        declaredCapabilities: ["worker.process"],
        hasConfig: false,
        processRuntime: new SandboxProcessRuntimeManager(),
        requestCapability: (async (
            op: string,
            _input?: unknown,
            options?: { unscoped?: boolean },
        ) => {
            seen.push({
                op,
                ...(options?.unscoped === undefined ? {} : { unscoped: options.unscoped }),
            });
            return op === "workerProcesses.start" ? "proc-1" : null;
        }) as never,
    });
    const proc = await capabilities.workerProcesses!.start({
        executable: { collection: "runtime", key: "gen-1", path: "bin/node" },
        instance: "worker-a",
    });
    await proc.read();
    await proc.write(new Uint8Array([1, 2]));
    await proc.finish();
    await proc.close();
    assert.deepEqual(seen, [
        { op: "workerProcesses.start" },
        { op: "workerProcesses.read", unscoped: true },
        { op: "workerProcesses.write", unscoped: true },
        { op: "workerProcesses.finish", unscoped: true },
        { op: "workerProcesses.close", unscoped: true },
    ]);
});
