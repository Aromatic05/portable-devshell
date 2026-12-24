import assert from "node:assert/strict";
import test from "node:test";

import type { Instance } from "@portable-devshell/core";
import { Endpoint, Rpc, statelessMcpContextId } from "@portable-devshell/shared";
import { ModelCommandBroker } from "../../../../src/extension/api/point/cli/command/Broker.ts";
import { createObjectCore } from "../../../../src/object/Public.ts";

interface BrokerOpenRequest {
    argv: string[];
    ctxId: string;
    parentCallId: string;
    sessionId: string;
    taskId?: string;
    workspace: string;
}

const request: BrokerOpenRequest = {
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
    output: { task: { id: "task-a" } },
    source: "mcp",
    status: "completed",
    toolName: "bash_run",
    workspace: "/repo",
};

const passiveWorker = (name: string, modelExtensions: string[], remoteAcl: string[] = ["*"]) =>
    ({
        commandSessions: { onClose: () => () => {}, onOpen: () => () => {} },
        config: { modelExtensions, name, remoteAcl },
    }) as unknown as Instance;

function setupBroker(opts: {
    command?: (
        id: string,
        argv: readonly string[],
        invocation: {
            context: {
                instanceReference(target: string): Promise<unknown>;
                resolveInstanceTarget?(
                    target: string,
                    options?: { autoAttach?: boolean; includeDisabled?: boolean },
                ): Promise<unknown>;
            };
            ctxId?: string;
            entryInstance?: string;
        },
    ) => Promise<unknown>;
    commandsList?: Array<{ extensionId: string; id: string }>;
    configuredInstances?: () => unknown[];
    contexts?: unknown;
    controlInstances?: string[];
    extraInstances?: Instance[];
    host?: string;
    listCalls?: (message: unknown) => Promise<unknown[]>;
    modelExtensions?: string[];
    objectCore?: ReturnType<typeof createObjectCore>;
    remoteAcl?: readonly string[];
}) {
    const host = opts.host ?? "worker-a";
    const endpoint = new Endpoint({ host });
    const rpc = new Rpc(endpoint.bind("tool"), {
        listCalls: opts.listCalls ?? (async () => [record]),
    });
    const opened: Array<(value: BrokerOpenRequest) => void> = [];
    const effects: string[] = [];
    const outputs: Array<{ data: string; stream: string }> = [];
    const completions: Array<{ exitCode?: number; sessionId: string }> = [];
    const primary = {
        commandSessions: {
            async complete(entry: { exitCode?: number; sessionId: string }) {
                effects.push("complete");
                completions.push(entry);
            },
            onClose: () => () => {},
            onOpen(listener: (value: BrokerOpenRequest) => void) {
                opened.push(listener);
                return () => {};
            },
            async output(entry: { data: string; stream: string }) {
                effects.push("output");
                outputs.push(entry);
            },
        },
        config: {
            ...(opts.controlInstances ? { controlInstances: opts.controlInstances } : {}),
            modelExtensions: opts.modelExtensions ?? ["comment"],
            name: host,
            ...(opts.remoteAcl ? { remoteAcl: opts.remoteAcl } : {}),
        },
    } as unknown as Instance;
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: {
            command: opts.command ?? (async () => ({ kind: "text", text: "ok" })),
            list: () => opts.commandsList ?? [{ extensionId: "comment", id: "memory" }],
        } as never,
        ...(opts.configuredInstances
            ? { configuredInstances: opts.configuredInstances as never }
            : {}),
        contexts: (opts.contexts ?? {
            registry: {
                referenceInstance: () => host,
                validateForInstance: async () => ({
                    environments: [{ instance: host, workspace: "/repo" }],
                }),
            },
        }) as never,
        endpoint,
        instances: { list: () => [primary, ...(opts.extraInstances ?? [])] },
        ...(opts.objectCore ? { objectCore: opts.objectCore } : {}),
    });
    return {
        close() {
            broker.close();
            rpc.close();
        },
        completions,
        effects,
        open: (req: BrokerOpenRequest) => opened[0]!(req),
        outputs,
    };
}

async function exercise(parent: Record<string, unknown>) {
    let executions = 0;
    const h = setupBroker({
        command: async () => {
            executions += 1;
            return { kind: "text", text: "ok" };
        },
        listCalls: async (message) => {
            assert.deepEqual(message, { callIds: ["parent-a"], includeOutput: true });
            return [parent];
        },
    });
    h.open(request);
    await new Promise<void>((r) => setImmediate(r));
    h.close();
    return { effects: h.effects, executions };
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
    assert.deepEqual(result, { effects: ["output", "complete"], executions: 1 });
});

test("Model command broker enforces mounted [security.control].instances, default wildcard create, target ACL/mask scope, and create ACL subset guard", async () => {
    async function runInstanceCommand(remoteAcl: readonly string[], argv: readonly string[]) {
        let seenReferences: Record<string, unknown> = {};
        let created = false;
        const h = setupBroker({
            command: async (_id, cmdArgv, invocation) => {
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
            commandsList: [{ extensionId: "instance", id: "instance" }],
            contexts: {
                registry: {
                    referenceInstance: async (_ctxId: string, target: string) =>
                        target === "worker-a"
                            ? { current: true }
                            : { current: false, handle: `h-${target}` },
                    validateForInstance: async () => ({
                        environments: [{ instance: "worker-a", workspace: "/repo" }],
                    }),
                },
            },
            modelExtensions: ["instance"],
            remoteAcl,
        });
        h.open({ ...request, argv: [...argv] });
        await new Promise<void>((r) => setImmediate(r));
        h.close();
        return { completions: h.completions, created, outputs: h.outputs, seenReferences };
    }

    assert.deepEqual(
        (await runInstanceCommand(["worker-b"], ["instance", "list"])).seenReferences,
        {
            "worker-a": { current: true },
            "worker-b": { current: false, handle: "h-worker-b" },
            "worker-c": undefined,
        },
    );

    const deniedCreate = await runInstanceCommand(["worker-b"], ["instance", "create", "{}"]);
    assert.deepEqual([deniedCreate.created, deniedCreate.completions[0]?.exitCode], [false, 1]);
    assert.match(deniedCreate.outputs.map((e) => e.data).join(""), /is not mounted on worker-a/u);

    const deniedEmpty = await runInstanceCommand([], ["instance", "create", "{}"]);
    assert.deepEqual([deniedEmpty.created, deniedEmpty.completions[0]?.exitCode], [false, 1]);

    const allowedCreate = await runInstanceCommand(["*"], ["instance", "create", "{}"]);
    assert.deepEqual([allowedCreate.created, allowedCreate.completions[0]?.exitCode], [true, 0]);

    const deniedDelete = await runInstanceCommand(["*"], ["instance", "delete", "worker-b"]);
    assert.equal(deniedDelete.completions[0]?.exitCode, 1);
    assert.match(
        deniedDelete.outputs.map((e) => e.data).join(""),
        /Instance administration \(delete\) is not mounted on worker-a/u,
    );
});

test("Model command broker supports stateless bash_run shim with ACL filtering and hides memory", async () => {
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
    const h = setupBroker({
        command: async (_id, _argv, invocation) => {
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
        commandsList: [
            { extensionId: "instance", id: "instance" },
            { extensionId: "comment", id: "memory" },
        ],
        contexts: {
            registry: {
                validateForInstance: async () => {
                    throw new Error("stateless must not query Context registry");
                },
            },
        },
        extraInstances: [
            passiveWorker("worker-b", ["instance"]),
            passiveWorker("worker-c", ["instance"]),
        ],
        listCalls: async () => [
            {
                callId: "parent-stateless",
                ctxId: statelessMcpContextId,
                source: "mcp",
                status: "running",
                toolName: "bash_run",
            },
        ],
        modelExtensions: ["comment", "instance"],
        objectCore,
        remoteAcl: ["worker-b"],
    });

    h.open({
        argv: ["memory"],
        ctxId: statelessMcpContextId,
        parentCallId: "parent-stateless",
        sessionId: "s-mem",
        workspace: "/srv/app",
    });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(h.completions.at(-1)?.exitCode, 127);

    h.open({
        argv: ["instance", "list"],
        ctxId: statelessMcpContextId,
        parentCallId: "parent-stateless",
        sessionId: "s-inst",
        workspace: "/srv/app",
    });
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(h.completions.at(-1)?.exitCode, 0);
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

    h.close();
    objectCore.dispose();
});

test("Model command broker only auto-attaches remote targets in autoRemote Contexts", async () => {
    async function runResolve(autoRemote: boolean) {
        let autoAttachCalls = 0,
            resolved: unknown,
            seenRef: unknown;
        const h = setupBroker({
            command: async (_id, _argv, invocation) => {
                seenRef = await invocation.context.instanceReference("worker-b");
                resolved = await invocation.context.resolveInstanceTarget?.("worker-b", {
                    autoAttach: true,
                });
                return { kind: "text", text: "ok" };
            },
            commandsList: [{ extensionId: "artifact", id: "artifact" }],
            contexts: {
                environment: {
                    attachAutoRemote: async (_ctxId: string, _entry: string, target: string) => {
                        autoAttachCalls += 1;
                        return { instance: target, workspace: `/home/${target}` };
                    },
                },
                registry: {
                    assertInstanceAvailable: async () => {},
                    referenceInstance: async (_ctxId: string, target: string) =>
                        target === "worker-a"
                            ? { current: true }
                            : { current: false, handle: `ih-${target}` },
                    resolveEnvironment: async () => undefined,
                    validateForInstance: async () => ({
                        ...(autoRemote ? { autoRemote: true } : {}),
                        environments: [{ instance: "worker-a", workspace: "/repo" }],
                    }),
                },
            },
            extraInstances: [passiveWorker("worker-b", ["artifact"])],
            modelExtensions: ["artifact"],
            remoteAcl: ["worker-b"],
        });
        h.open({ ...request, argv: ["artifact", "transfers"] });
        await new Promise<void>((r) => setImmediate(r));
        h.close();
        return { autoAttachCalls, resolved, seenRef };
    }

    assert.deepEqual(await runResolve(false), {
        autoAttachCalls: 0,
        resolved: undefined,
        seenRef: { current: false, handle: "ih-worker-b" },
    });
    assert.deepEqual(await runResolve(true), {
        autoAttachCalls: 1,
        resolved: { instance: "worker-b", workspace: "/home/worker-b" },
        seenRef: { current: false },
    });
});

test("ModelCommandBroker enables disabled configured instances via includeDisabled and blocks create control.instances escalation", async () => {
    let resolvedDisabledTarget: unknown;
    const h = setupBroker({
        command: async (_id, argv, invocation) => {
            assert.equal(invocation.entryInstance, "entry-a");
            if (argv[0] === "enable") {
                resolvedDisabledTarget = await invocation.context.resolveInstanceTarget?.(
                    argv[1]!,
                    {
                        autoAttach: false,
                        includeDisabled: true,
                    },
                );
            }
            return { kind: "text", text: "ok" };
        },
        commandsList: [{ extensionId: "instance", id: "instance" }],
        configuredInstances: () => [
            { enabled: true, name: "entry-a" },
            { enabled: false, name: "disabled-peer" },
        ],
        contexts: {
            environment: {},
            registry: {
                assertInstanceAvailable: async () => {},
                resolveEnvironment: async () => undefined,
                validateForInstance: async () => ({
                    autoRemote: true,
                    environments: [{ instance: "entry-a", workspace: "/repo" }],
                }),
            },
        },
        controlInstances: ["create", "enable"],
        host: "entry-a",
        modelExtensions: ["instance"],
        remoteAcl: ["disabled-peer"],
    });

    h.open({ ...request, argv: ["instance", "enable", "disabled-peer"], sessionId: "sess-enable" });
    await new Promise<void>((r) => setTimeout(r, 20));
    assert.deepEqual(resolvedDisabledTarget, { instance: "disabled-peer" });
    assert.equal(h.completions.find((c) => c.sessionId === "sess-enable")?.exitCode, 0);

    h.open({
        ...request,
        argv: [
            "instance",
            "create",
            JSON.stringify({
                name: "child-wide-ctrl",
                provider: "local",
                security: { control: { instances: "*" }, remote: ["disabled-peer"] },
            }),
        ],
        sessionId: "sess-wide",
    });
    await new Promise<void>((r) => setTimeout(r, 20));
    assert.equal(h.completions.find((c) => c.sessionId === "sess-wide")?.exitCode, 1);
    assert.match(
        h.outputs
            .filter((o) => o.stream === "stderr")
            .map((o) => o.data)
            .join(""),
        /security\.control\.instances cannot exceed entry-a/u,
    );
    h.close();
});

test("Model command broker accepts stateless bash_run with matching workspace from code_eval", async () => {
    const h = setupBroker({
        commandsList: [{ extensionId: "instance", id: "instance" }],
        contexts: {
            registry: {
                validateForInstance: async () => {
                    throw new Error("stateless must not query Context registry");
                },
            },
        },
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
        modelExtensions: ["instance"],
        remoteAcl: [],
    });

    for (const [sessionId, workspace] of [
        ["sess-match", "/tmp"],
        ["sess-mismatch", "/other"],
    ] as const) {
        h.open({
            argv: ["--help"],
            ctxId: statelessMcpContextId,
            parentCallId: "parent-stateless-code",
            sessionId,
            taskId: "task-stateless",
            workspace,
        });
    }
    await new Promise<void>((r) => setTimeout(r, 20));
    assert.equal(h.completions.find((c) => c.sessionId === "sess-match")?.exitCode, 0);
    assert.equal(h.completions.find((c) => c.sessionId === "sess-mismatch")?.exitCode, 1);
    h.close();
});
