import assert from "node:assert/strict";
import test from "node:test";

import type { Instance } from "@portable-devshell/core";
import { Endpoint, Rpc, statelessMcpContextId } from "@portable-devshell/shared";
import { ModelCommandBroker } from "../../../../src/extension/api/point/cli/command/Broker.ts";
import { createObjectCore } from "../../../../src/object/Public.ts";

const request = {
    argv: ["memory"],
    ctxId: "ctx-a",
    parentCallId: "parent-a",
    sessionId: "session-a",
    taskId: "task-a",
    workspace: "/repo",
};
const record = {
    callId: "parent-a",
    ctxId: "ctx-a",
    source: "mcp",
    workspace: "/repo",
    toolName: "bash_run",
    status: "completed",
    output: { task: { id: "task-a" } },
};

async function exercise(parent: Record<string, unknown>) {
    const endpoint = new Endpoint({ host: "worker-a" });
    const rpc = new Rpc(endpoint.bind("tool"), {
        listCalls: async (message) => {
            assert.deepEqual(message, { callIds: ["parent-a"], includeOutput: true });
            return [parent];
        },
    });
    const opened: ((value: typeof request) => void)[] = [];
    const effects: string[] = [];
    const sessions = {
        onOpen(listener: (value: typeof request) => void) {
            opened.push(listener);
            return () => {};
        },
        onClose() {
            return () => {};
        },
        async output() {
            effects.push("output");
        },
        async complete() {
            effects.push("complete");
        },
    };
    const instance = {
        config: { name: "worker-a", modelExtensions: ["comment"] },
        commandSessions: sessions,
    } as unknown as Instance;
    let executions = 0;
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            list: () => [{ id: "memory", extensionId: "comment" }],
            async command() {
                executions += 1;
                return { kind: "text", text: "ok" };
            },
        } as never,
        contexts: {
            registry: {
                async validateForInstance() {
                    return { environments: [{ instance: "worker-a", workspace: "/repo" }] };
                },
                referenceInstance() {
                    return "worker-a";
                },
            },
        } as never,
        endpoint,
        instances: { list: () => [instance] },
    });
    opened[0]!(request);
    await new Promise<void>((resolve) => setImmediate(resolve));
    broker.close();
    rpc.close();
    return { effects, executions };
}

test("Model command broker rejects forged parent provenance before command effects", async () => {
    for (const forged of [
        { ...record, source: "extension" },
        { ...record, ctxId: "ctx-other" },
        { ...record, workspace: "/other" },
        { ...record, toolName: "task_input" },
        { ...record, output: { task: { id: "task-other" } } },
    ]) {
        const result = await exercise(forged);
        assert.equal(
            result.executions,
            0,
            "denied provenance must not invoke or mutate command state",
        );
        assert.deepEqual(
            result.effects,
            ["output", "complete"],
            "the rejected session must receive its error and close",
        );
    }
});

test("Model command broker accepts completed process parent only for its returned task identity", async () => {
    const result = await exercise(record);
    assert.equal(result.executions, 1);
    assert.deepEqual(result.effects, ["output", "complete"]);
});

test("Model command broker enforces mounted [security.control].instances, default wildcard create, target ACL/mask scope, and create ACL subset guard", async () => {
    async function runInstanceCommand(remoteAcl: readonly string[], argv: readonly string[]) {
        const endpoint = new Endpoint({ host: "worker-a" });
        const rpc = new Rpc(endpoint.bind("tool"), {
            listCalls: async () => [record],
        });
        const opened: ((value: typeof request) => void)[] = [];
        const outputs: Array<{ data: string; stream: string }> = [];
        const completions: Array<{ exitCode?: number }> = [];
        const sessions = {
            onOpen(listener: (value: typeof request) => void) {
                opened.push(listener);
                return () => {};
            },
            onClose() {
                return () => {};
            },
            async output(entry: { data: string; stream: string }) {
                outputs.push(entry);
            },
            async complete(entry: { exitCode?: number }) {
                completions.push(entry);
            },
        };
        const instance = {
            config: {
                modelExtensions: ["instance"],
                name: "worker-a",
                remoteAcl,
            },
            commandSessions: sessions,
        } as unknown as Instance;
        let seenReferences: Record<string, unknown> = {};
        let created = false;
        const broker = new ModelCommandBroker({
            changes: { onChange: () => () => {} },
            commands: {
                list: () => [{ id: "instance", extensionId: "instance" }],
                async command(
                    _id: string,
                    cmdArgv: readonly string[],
                    invocation: {
                        context: {
                            instanceReference(target: string): Promise<unknown>;
                        };
                    },
                ) {
                    if (cmdArgv[0] === "create") {
                        created = true;
                        return { kind: "text", text: "created" };
                    }
                    seenReferences = {
                        "worker-a": await invocation.context.instanceReference("worker-a"),
                        "worker-b": await invocation.context.instanceReference("worker-b"),
                        "worker-c": await invocation.context.instanceReference("worker-c"),
                    };
                    return { kind: "text", text: "ok" };
                },
            } as never,
            contexts: {
                registry: {
                    async validateForInstance() {
                        return {
                            environments: [{ instance: "worker-a", workspace: "/repo" }],
                        };
                    },
                    async referenceInstance(_ctxId: string, target: string) {
                        return target === "worker-a"
                            ? { current: true }
                            : { current: false, handle: `h-${target}` };
                    },
                },
            } as never,
            endpoint,
            instances: { list: () => [instance] },
        });
        opened[0]!({ ...request, argv: [...argv] });
        await new Promise<void>((resolve) => setImmediate(resolve));
        broker.close();
        rpc.close();
        return { completions, created, outputs, seenReferences };
    }

    const filtered = await runInstanceCommand(["worker-b"], ["instance", "list"]);
    assert.deepEqual(filtered.seenReferences, {
        "worker-a": { current: true },
        "worker-b": { current: false, handle: "h-worker-b" },
        "worker-c": undefined,
    });

    const deniedCreate = await runInstanceCommand(["worker-b"], ["instance", "create", "{}"]);
    assert.equal(deniedCreate.created, false);
    assert.equal(deniedCreate.completions[0]?.exitCode, 1);
    assert.match(
        deniedCreate.outputs.map((entry) => entry.data).join(""),
        /is not mounted on worker-a/u,
    );

    const deniedEmptyCreate = await runInstanceCommand([], ["instance", "create", "{}"]);
    assert.equal(deniedEmptyCreate.created, false);
    assert.equal(deniedEmptyCreate.completions[0]?.exitCode, 1);

    // Default security.remote = ["*"] projects ["create"] when security.control.instances is omitted.
    const allowedCreate = await runInstanceCommand(["*"], ["instance", "create", "{}"]);
    assert.equal(allowedCreate.created, true);
    assert.equal(allowedCreate.completions[0]?.exitCode, 0);

    // Unmounted destructive operations (delete/disable) remain denied even when security.remote = ["*"].
    const deniedDelete = await runInstanceCommand(["*"], ["instance", "delete", "worker-b"]);
    assert.equal(deniedDelete.completions[0]?.exitCode, 1);
    assert.match(
        deniedDelete.outputs.map((entry) => entry.data).join(""),
        /Instance administration \(delete\) is not mounted on worker-a/u,
    );
});

test("Model command broker supports stateless bash_run shim with ACL filtering and hides memory", async () => {
    const endpoint = new Endpoint({ host: "worker-a" });
    const statelessParent = {
        callId: "parent-stateless",
        ctxId: statelessMcpContextId,
        source: "mcp",
        status: "running",
        toolName: "bash_run",
    };
    const rpc = new Rpc(endpoint.bind("tool"), {
        listCalls: async () => [statelessParent],
    });
    type BrokerOpenRequest = Omit<typeof request, "taskId"> & { taskId?: string };
    const opened: Array<(value: BrokerOpenRequest) => void> = [];
    const outputs: Array<{ data: string; stream: string }> = [];
    const completions: Array<{ exitCode?: number }> = [];
    const sessions = {
        onOpen(listener: (value: BrokerOpenRequest) => void) {
            opened.push(listener);
            return () => {};
        },
        onClose() {
            return () => {};
        },
        async output(entry: { data: string; stream: string }) {
            outputs.push(entry);
        },
        async complete(entry: { exitCode?: number }) {
            completions.push(entry);
        },
    };
    const workerA = {
        commandSessions: sessions,
        config: {
            modelExtensions: ["comment", "instance"],
            name: "worker-a",
            remoteAcl: ["worker-b"],
        },
    } as unknown as Instance;
    const workerB = {
        commandSessions: { onOpen: () => () => {}, onClose: () => () => {} },
        config: { modelExtensions: ["instance"], name: "worker-b", remoteAcl: ["*"] },
    } as unknown as Instance;
    const workerC = {
        commandSessions: { onOpen: () => () => {}, onClose: () => () => {} },
        config: { modelExtensions: ["instance"], name: "worker-c", remoteAcl: ["*"] },
    } as unknown as Instance;

    const objectCore = createObjectCore();
    objectCore.registry.registerDefinition({
        extensionId: "comment",
        id: "memory",
        kind: "capability",
        methods: [{ name: "status", visibility: "context" }],
        scope: "instance",
    });
    objectCore.registry.upsertInstance({
        enabled: true,
        id: "11111111-1111-4111-8111-111111111111",
        name: "worker-a",
        provider: "local",
        remoteAcl: ["worker-b"],
        status: "active",
    });
    objectCore.registry.upsertCapability({
        capabilityId: "memory",
        definitionId: "memory",
        instanceId: "11111111-1111-4111-8111-111111111111",
        status: "active",
    });
    let seenRefs: Record<string, unknown> = {};
    let seenResolved: Record<string, unknown> = {};
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            list: () => [
                { id: "instance", extensionId: "instance" },
                { id: "memory", extensionId: "comment" },
            ],
            async command(
                _id: string,
                _argv: readonly string[],
                invocation: {
                    ctxId?: string;
                    context: {
                        instanceReference(target: string): Promise<unknown>;
                        resolveInstanceTarget?(target: string): Promise<unknown>;
                    };
                },
            ) {
                assert.equal(invocation.ctxId, undefined);
                seenRefs = {
                    "worker-a": await invocation.context.instanceReference("worker-a"),
                    "worker-b": await invocation.context.instanceReference("worker-b"),
                    "worker-c": await invocation.context.instanceReference("worker-c"),
                };
                seenResolved = {
                    host: await invocation.context.resolveInstanceTarget?.("host"),
                    "worker-b": await invocation.context.resolveInstanceTarget?.("worker-b"),
                    "worker-c": await invocation.context.resolveInstanceTarget?.("worker-c"),
                };
                return { kind: "text", text: "ok" };
            },
        } as never,
        contexts: {
            registry: {
                async validateForInstance() {
                    throw new Error("stateless must not query Context registry");
                },
            },
        } as never,
        endpoint,
        instances: { list: () => [workerA, workerB, workerC] },
        objectCore,
    });

    // memory is unavailable in stateless mode
    opened[0]!({
        argv: ["memory"],
        ctxId: statelessMcpContextId,
        parentCallId: "parent-stateless",
        sessionId: "s-mem",
        workspace: "/srv/app",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(completions.at(-1)?.exitCode, 127);

    // instance command succeeds with ACL-filtered references and no opaque handles
    opened[0]!({
        argv: ["instance", "list"],
        ctxId: statelessMcpContextId,
        parentCallId: "parent-stateless",
        sessionId: "s-inst",
        workspace: "/srv/app",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(completions.at(-1)?.exitCode, 0);
    assert.deepEqual(seenRefs, {
        "worker-a": { current: true },
        "worker-b": { current: false },
        "worker-c": undefined,
    });
    assert.deepEqual(seenResolved, {
        host: undefined,
        "worker-b": { instance: "worker-b" },
        "worker-c": undefined,
    });

    broker.close();
    objectCore.dispose();
    rpc.close();
});

test("Model command broker only auto-attaches remote targets in autoRemote Contexts", async () => {
    async function runResolve(autoRemote: boolean) {
        const endpoint = new Endpoint({ host: "worker-a" });
        const rpc = new Rpc(endpoint.bind("tool"), {
            listCalls: async () => [record],
        });
        const opened: ((value: typeof request) => void)[] = [];
        const sessions = {
            onOpen(listener: (value: typeof request) => void) {
                opened.push(listener);
                return () => {};
            },
            onClose() {
                return () => {};
            },
            async output() {},
            async complete() {},
        };
        const workerA = {
            commandSessions: sessions,
            config: {
                modelExtensions: ["artifact"],
                name: "worker-a",
                remoteAcl: ["worker-b"],
            },
        } as unknown as Instance;
        const workerB = {
            commandSessions: { onOpen: () => () => {}, onClose: () => () => {} },
            config: { modelExtensions: ["artifact"], name: "worker-b", remoteAcl: ["*"] },
        } as unknown as Instance;
        let autoAttachCalls = 0;
        let resolved: unknown;
        let seenRef: unknown;
        const broker = new ModelCommandBroker({
            changes: { onChange: () => () => {} },
            commands: {
                list: () => [{ id: "artifact", extensionId: "artifact" }],
                async command(
                    _id: string,
                    _argv: readonly string[],
                    invocation: {
                        context: {
                            instanceReference(target: string): Promise<unknown>;
                            resolveInstanceTarget?(
                                target: string,
                                options?: { autoAttach?: boolean },
                            ): Promise<unknown>;
                        };
                    },
                ) {
                    seenRef = await invocation.context.instanceReference("worker-b");
                    resolved = await invocation.context.resolveInstanceTarget?.("worker-b", {
                        autoAttach: true,
                    });
                    return { kind: "text", text: "ok" };
                },
            } as never,
            contexts: {
                environment: {
                    async attachAutoRemote(_ctxId: string, _entry: string, target: string) {
                        autoAttachCalls += 1;
                        return { instance: target, workspace: `/home/${target}` };
                    },
                },
                registry: {
                    async assertInstanceAvailable() {},
                    async referenceInstance(_ctxId: string, target: string) {
                        return target === "worker-a"
                            ? { current: true }
                            : { current: false, handle: `ih-${target}` };
                    },
                    async resolveEnvironment() {
                        return undefined;
                    },
                    async validateForInstance() {
                        return {
                            ...(autoRemote ? { autoRemote: true } : {}),
                            environments: [{ instance: "worker-a", workspace: "/repo" }],
                        };
                    },
                },
            } as never,
            endpoint,
            instances: { list: () => [workerA, workerB] },
        });
        opened[0]!({ ...request, argv: ["artifact", "transfers"] });
        await new Promise<void>((resolve) => setImmediate(resolve));
        broker.close();
        rpc.close();
        return { autoAttachCalls, resolved, seenRef };
    }

    const manual = await runResolve(false);
    assert.equal(manual.autoAttachCalls, 0);
    assert.equal(manual.resolved, undefined);
    assert.deepEqual(manual.seenRef, { current: false, handle: "ih-worker-b" });

    const auto = await runResolve(true);
    assert.equal(auto.autoAttachCalls, 1);
    assert.deepEqual(auto.resolved, {
        instance: "worker-b",
        workspace: "/home/worker-b",
    });
    assert.deepEqual(auto.seenRef, { current: false });
});

test("ModelCommandBroker enables disabled configured instances via includeDisabled and blocks create control.instances escalation", async () => {
    const endpoint = new Endpoint({ host: "entry-a" });
    const rpc = new Rpc(endpoint.bind("tool"), {
        listCalls: async () => [record],
    });
    const opened: Array<(value: typeof request) => void> = [];
    const completions: Array<{ exitCode: number; sessionId: string }> = [];
    const stderrChunks: string[] = [];
    const entryA = {
        commandSessions: {
            onClose: () => () => {},
            onOpen: (fn: (req: never) => void) => {
                opened.push(fn as never);
                return () => {};
            },
            output: async ({ data, stream }: { data: string; stream: string }) => {
                if (stream === "stderr") stderrChunks.push(data);
            },
            complete: async (payload: { exitCode: number; sessionId: string }) => {
                completions.push(payload);
            },
        },
        config: {
            controlInstances: ["create", "enable"],
            modelExtensions: ["instance"],
            name: "entry-a",
            remoteAcl: ["disabled-peer"],
        },
    } as unknown as Instance;
    let resolvedDisabledTarget: unknown;
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            list: () => [{ id: "instance", extensionId: "instance" }],
            async command(
                _id: string,
                argv: readonly string[],
                invocation: {
                    entryInstance?: string;
                    context: {
                        resolveInstanceTarget?(
                            target: string,
                            options?: { autoAttach?: boolean; includeDisabled?: boolean },
                        ): Promise<unknown>;
                    };
                },
            ) {
                assert.equal(invocation.entryInstance, "entry-a");
                if (argv[0] === "enable") {
                    resolvedDisabledTarget = await invocation.context.resolveInstanceTarget?.(
                        argv[1]!,
                        { autoAttach: false, includeDisabled: true },
                    );
                }
                return { kind: "text", text: "ok" };
            },
        } as never,
        configuredInstances: () => [
            { enabled: true, name: "entry-a" } as never,
            { enabled: false, name: "disabled-peer" } as never,
        ],
        contexts: {
            environment: {},
            registry: {
                async assertInstanceAvailable() {},
                async resolveEnvironment() {
                    return undefined;
                },
                async validateForInstance() {
                    return {
                        autoRemote: true,
                        environments: [{ instance: "entry-a", workspace: "/repo" }],
                    };
                },
            },
        } as never,
        endpoint,
        instances: { list: () => [entryA] },
    });

    // 1. enable on a configured-but-disabled instance succeeds via includeDisabled.
    opened[0]!({
        ...request,
        argv: ["instance", "enable", "disabled-peer"],
        sessionId: "sess-enable",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(resolvedDisabledTarget, { instance: "disabled-peer" });
    assert.equal(completions.find((c) => c.sessionId === "sess-enable")?.exitCode, 0);

    // 2. create widening security.control.instances to "*" is rejected.
    opened[0]!({
        ...request,
        argv: [
            "instance",
            "create",
            JSON.stringify({
                name: "child-wide-ctrl",
                provider: "local",
                security: {
                    control: { instances: "*" },
                    remote: ["disabled-peer"],
                },
            }),
        ],
        sessionId: "sess-wide",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.equal(completions.find((c) => c.sessionId === "sess-wide")?.exitCode, 1);
    assert.match(stderrChunks.join(""), /security\.control\.instances cannot exceed entry-a/u);

    broker.close();
    rpc.close();
});

test("Model command broker accepts stateless bash_run with matching workspace from code_eval", async () => {
    const endpoint = new Endpoint({ host: "worker-a" });
    const rpc = new Rpc(endpoint.bind("tool"), {
        listCalls: async () => [
            {
                callId: "parent-stateless-code",
                ctxId: statelessMcpContextId,
                source: "mcp",
                status: "running",
                toolName: "bash_run",
                workspace: "/tmp",
            },
        ],
    });
    const opened: ((value: typeof request) => void)[] = [];
    const completions: Array<{ exitCode?: number; sessionId: string }> = [];
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            list: () => [{ id: "instance", extensionId: "instance" }],
            async command() {
                return { kind: "text", text: "ok" };
            },
        } as never,
        contexts: {
            registry: {
                async validateForInstance() {
                    throw new Error("stateless must not query Context registry");
                },
            },
        } as never,
        endpoint,
        instances: {
            list: () => [
                {
                    commandSessions: {
                        onOpen(listener: (value: typeof request) => void) {
                            opened.push(listener);
                            return () => {};
                        },
                        onClose() {
                            return () => {};
                        },
                        async output() {},
                        async complete(entry: { exitCode?: number; sessionId: string }) {
                            completions.push(entry);
                        },
                    },
                    config: { modelExtensions: ["instance"], name: "worker-a", remoteAcl: [] },
                } as unknown as Instance,
            ],
        },
    });

    opened[0]!({
        argv: ["--help"],
        ctxId: statelessMcpContextId,
        parentCallId: "parent-stateless-code",
        sessionId: "sess-match",
        taskId: "task-stateless",
        workspace: "/tmp",
    });
    opened[0]!({
        argv: ["--help"],
        ctxId: statelessMcpContextId,
        parentCallId: "parent-stateless-code",
        sessionId: "sess-mismatch",
        taskId: "task-stateless",
        workspace: "/other",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.equal(completions.find((c) => c.sessionId === "sess-match")?.exitCode, 0);
    assert.equal(completions.find((c) => c.sessionId === "sess-mismatch")?.exitCode, 1);

    broker.close();
    rpc.close();
});
