import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
    asInstanceName,
    contextErrorCodes,
    controlErrorCodes,
    createRemoteError,
    createToolCallRuntime,
    runtimeErrorCodes,
    toRemoteErrorBody,
    type EnvironmentTransport,
    type InstanceProcessEnvelope,
    type InstanceRuntimeTransport,
    type JsonValue,
    type ProcessTransport,
} from "@portable-devshell/shared";

import { createTestObjectRegistry } from "../../support/ObjectRegistry.ts";

import { createCodeTargetRouting } from "../../../src/object/sandbox/TargetRouting.ts";
import type { ContextApi } from "../../../src/context/Api.ts";
import { createContextRuntime } from "../../../src/context/index.ts";
import { contextToolDefinitions, installContextTools } from "../../../src/context/Public.ts";
import { ObjectRegistry } from "../../../src/object/Public.ts";
import { WorkspaceEnvStore } from "../../../src/instance/env/Store.ts";
import {
    createToolCallRegistry,
    type InstanceToolCatalogSource,
} from "../../../src/toolcall/index.ts";

function createBoundRegistry() {
    const runtime = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async (request) => {
                if (request.execute === undefined) throw new Error("no execute registered");
                return (await request.execute(
                    request.callId,
                    request.value.payload,
                    request.value,
                )) as JsonValue;
            },
        }),
    });
    const source: InstanceToolCatalogSource = {
        config: { mcpEnabled: true, name: "local" },
        toolCallHooks: runtime.hooks,
        toolDefinitions: {
            list: () => [],
            register: () => ({ dispose() {}, replace() {} }),
        },
    };
    const registry = createToolCallRegistry();
    const unbind = registry.bind({
        changes: new ObjectRegistry(),
        instances: {
            list: () => [source],
            onAdding: () => () => undefined,
        },
    });
    return { registry, toolRuntime: runtime, unbind };
}

const environmentTransport: EnvironmentTransport = {
    async prepareExtensionResource(input) {
        assert.deepEqual(input, {
            collection: "managed",
            extensionId: "skill",
        });
        return { directory: "/skills" };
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

const processTransport: ProcessTransport = {
    async readLogs() {
        return [];
    },
    async refresh() {
        return processEnvelope();
    },
    async snapshot() {
        return processEnvelope();
    },
    async start() {
        throw new Error("unused");
    },
    async stop() {
        throw new Error("unused");
    },
    async subscribe() {
        throw new Error("unused");
    },
};

const instanceRuntimeTransport: InstanceRuntimeTransport = {
    async acquireReference() {
        return {};
    },
    async appendEvent() {},
    async readEvents() {
        throw new Error("unused");
    },
    async releaseReference() {},
    async subscribeEvents() {
        throw new Error("unused");
    },
};

function processEnvelope(): InstanceProcessEnvelope {
    return {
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
    };
}

test("Context environ_info exposes only comment and explicit Context identity", () => {
    const definitions = contextToolDefinitions();
    assert.deepEqual(
        definitions.map((definition) => definition.name),
        ["environ_info", "environ_remote"],
    );
    const info = definitions[0]!;
    const output = info.outputSchema as Record<string, JsonValue>;
    const properties = output.properties as Record<string, JsonValue>;
    assert.deepEqual(Object.keys(properties).sort(), ["comment", "ctxId"]);
    assert.deepEqual(output.required, ["comment"]);
});

test("Context registers definitions and executes environ_info through ToolCall hook", async () => {
    const { registry, toolRuntime, unbind } = createBoundRegistry();

    const contextFile = join(tmpdir(), `portable-devshell-context-${randomUUID()}.jsonl`);
    const runtime = createContextRuntime({
        contextFile,
        environment: () => environmentTransport,
        leaseInstance: () => ({ release() {} }),
        process: () => processTransport,
        runtime: () => instanceRuntimeTransport,
    });
    await runtime.initialize();

    let externalPrincipal: string | undefined;
    let preparedCtxId: string | undefined;
    const baseEnvironment = runtime.api.environment;
    const contexts: ContextApi = {
        cleanup: runtime.api.cleanup,
        disable: (ctxId) => runtime.api.disable(ctxId),
        detachInstance: (instance) => runtime.api.detachInstance(instance),
        environment: {
            recover: (ctxId, instance) => baseEnvironment.recover(ctxId, instance),
            attachRemote: (ctxId, handle, workspace, signal) =>
                baseEnvironment.attachRemote(ctxId, handle, workspace, signal),
            ensurePrepared: (ctxId, instance, workspace) =>
                baseEnvironment.ensurePrepared(ctxId, instance, workspace),
            maskRemote: (ctxId, handle) => baseEnvironment.maskRemote(ctxId, handle),
            prepareLocal: async (ctxId, instance, workspace, options) => {
                externalPrincipal = options?.external?.principal;
                preparedCtxId = ctxId;
                return await baseEnvironment.prepareLocal(ctxId, instance, workspace, options);
            },
            rollbackUndisclosed: (ctxId, instance, workspace) =>
                baseEnvironment.rollbackUndisclosed(ctxId, instance, workspace),
        },
        reconcileInstance: (instance) => runtime.api.reconcileInstance(instance),
        registry: runtime.api.registry,
        renew: (ctxId) => runtime.api.renew(ctxId),
        resolve: (input) => runtime.api.resolve(input),
    };

    const uninstall = installContextTools(contexts, registry, {
        environment: () => environmentTransport,
        leaseInstance: () => ({ release() {} }),
        process: () => processTransport,
    });
    try {
        assert.equal(registry.get("local", "environ_info")?.definition.name, "environ_info");
        const result = await toolRuntime.api.call(
            "local",
            "environ_info",
            { workspace: "/repo" },
            {
                contextMode: "explicit",
                externalBindings: [{ kind: "session", value: "s-1" }],
                principal: "alice",
                source: "mcp",
            },
        );
        const record = result as Record<string, JsonValue>;
        assert.equal(externalPrincipal, "alice");
        assert.ok(preparedCtxId !== undefined && preparedCtxId.length > 0);
        assert.equal(record.ctxId, preparedCtxId);
        assert.deepEqual(record.comment, []);
        assert.deepEqual(Object.keys(record).sort(), ["comment", "ctxId"]);
    } finally {
        uninstall();
        unbind();
        runtime.close();
        await rm(contextFile, { force: true });
    }
    assert.equal(registry.get("local", "environ_info"), undefined);
});

test("repeated environ_info keeps the Context temporary directory and reports its claimed Memory", async () => {
    const { registry, toolRuntime, unbind } = createBoundRegistry();
    const contextFile = join(tmpdir(), `portable-devshell-memory-${randomUUID()}.jsonl`);
    const allocations: Array<string | undefined> = [];
    const testEnvironment: EnvironmentTransport = {
        ...environmentTransport,
        async prepareWorkspace(workspace, previous) {
            allocations.push(previous);
            return {
                projectMemoryAgentFile: `${workspace}/var/agent-work/INDEX.md`,
                projectMemoryDirectory: `${workspace}/var/agent-work`,
                projectMemoryPresent: true,
                temporaryDirectory: previous ?? `/tmp/context-${allocations.length}`,
                workspace,
            };
        },
    };
    const runtime = createContextRuntime({
        contextFile,
        environment: () => testEnvironment,
        leaseInstance: () => ({ release() {} }),
        process: () => processTransport,
        runtime: () => instanceRuntimeTransport,
    });
    let selectedMemory: { directory: string; mailbox: string; name: string } | undefined;
    let firstCtxId: string | undefined;
    await runtime.initialize();
    const uninstall = installContextTools(runtime.api, registry, {
        environment: () => testEnvironment,
        leaseInstance: () => ({ release() {} }),
        memory: async (ctxId) => {
            firstCtxId ??= ctxId;
            return ctxId === firstCtxId ? selectedMemory : undefined;
        },
        modelCommands: () => ["memory"],
        process: () => processTransport,
    });
    const bootstrap = async (session: string) =>
        (await toolRuntime.api.call(
            "local",
            "environ_info",
            { workspace: "/repo" },
            {
                contextMode: "openai-session",
                externalBindings: [{ kind: "openai/session", value: session }],
                principal: "alice",
                source: "mcp",
            },
        )) as Record<string, JsonValue>;
    try {
        await assert.rejects(
            toolRuntime.api.call(
                "local",
                "environ_info",
                {},
                {
                    contextMode: "openai-session",
                    externalBindings: [{ kind: "openai/session", value: "chat-1" }],
                    principal: "alice",
                    source: "mcp",
                },
            ),
            { code: controlErrorCodes.invalidTarget, message: "workspace is required." },
        );
        assert.deepEqual(await runtime.api.registry.list(), []);
        const before = await bootstrap("chat-1");
        assert.deepEqual(before.comment, [
            "Memory 未初始化。尽快使用 devshell memory init <name> 或 devshell memory inherit <name>。若直接开始工作，将自动分配 Memory。复杂任务请主动使用 devshell memory init <name> 创建记忆。",
        ]);
        assert.deepEqual(Object.keys(before), ["comment"]);

        selectedMemory = {
            name: "chosen-agent",
            directory: "/repo/var/agent-work/chosen-agent",
            mailbox: "/repo/var/agent-work/chosen-agent/mailbox.md",
        };
        const after = await bootstrap("chat-1");
        assert.deepEqual(after.comment, [`Memory: ${selectedMemory.directory}`]);
        assert.deepEqual(Object.keys(after), ["comment"]);
        assert.deepEqual(allocations.slice(0, 2), [undefined, "/tmp/context-1"]);

        const differentAgent = await bootstrap("chat-2");
        assert.deepEqual(differentAgent.comment, before.comment);
        assert.equal(allocations[2], undefined);
    } finally {
        uninstall();
        unbind();
        runtime.close();
        await rm(contextFile, { force: true });
    }
});

test("environ_info survives Comment Memory failures and timeouts without treating the binding as unclaimed", async () => {
    const { registry, toolRuntime, unbind } = createBoundRegistry();
    const contextFile = join(tmpdir(), `portable-devshell-optional-memory-${randomUUID()}.jsonl`);
    const runtime = createContextRuntime({
        contextFile,
        environment: () => environmentTransport,
        leaseInstance: () => ({ release() {} }),
        process: () => processTransport,
        runtime: () => instanceRuntimeTransport,
    });
    let phase: "unavailable" | "stalled" | "recovered" = "unavailable";
    const selectedMemory = {
        name: "existing-agent",
        directory: "/repo/var/agent-work/existing-agent",
        mailbox: "/repo/var/agent-work/existing-agent/mailbox.md",
    };
    await runtime.initialize();
    const uninstall = installContextTools(runtime.api, registry, {
        environment: () => environmentTransport,
        leaseInstance: () => ({ release() {} }),
        memory: async (_ctxId, _instance, _workspace, signal) => {
            if (phase === "unavailable")
                throw new Error("Comment sandbox unavailable: PRIVATE_PATH");
            if (phase === "stalled")
                return await new Promise<never>((_resolve, reject) => {
                    signal?.addEventListener(
                        "abort",
                        () => reject(new Error("Comment status cancelled")),
                        { once: true },
                    );
                });
            return selectedMemory;
        },
        modelCommands: () => ["memory"],
        process: () => processTransport,
    });
    const bootstrap = async () =>
        (await toolRuntime.api.call(
            "local",
            "environ_info",
            { workspace: "/repo" },
            {
                contextMode: "openai-session",
                externalBindings: [{ kind: "openai/session", value: "existing-chat" }],
                principal: "alice",
                source: "mcp",
            },
        )) as Record<string, JsonValue>;
    try {
        const failed = await bootstrap();
        assert.deepEqual(failed, { comment: ["Memory: unavailable"] });
        assert.ok(!JSON.stringify(failed).includes("PRIVATE_PATH"));

        phase = "stalled";
        const started = Date.now();
        const timeout = await bootstrap();
        assert.deepEqual(timeout, failed);
        assert.ok(
            Date.now() - started < 6_000,
            "optional Comment status cannot indefinitely block environ_info",
        );

        phase = "recovered";
        const recovered = await bootstrap();
        assert.deepEqual(recovered, { comment: [`Memory: ${selectedMemory.directory}`] });
    } finally {
        uninstall();
        unbind();
        runtime.close();
        await rm(contextFile, { force: true });
    }
});

test("T4 environ tools preserve structured unavailable and offline error contracts", async () => {
    const { registry, toolRuntime, unbind } = createBoundRegistry();
    const contextFile = join(tmpdir(), `portable-devshell-offline-${randomUUID()}.jsonl`);
    let instanceAvailable = true;
    const leaseInstance = () => {
        if (!instanceAvailable) throw new Error();
        return { release() {} };
    };
    const runtime = createContextRuntime({
        contextFile,
        environment: () => environmentTransport,
        leaseInstance,
        process: () => processTransport,
        runtime: () => instanceRuntimeTransport,
    });
    await runtime.initialize();
    const baseEnvironment = runtime.api.environment;
    const contexts: ContextApi = {
        cleanup: runtime.api.cleanup,
        disable: (ctxId) => runtime.api.disable(ctxId),
        detachInstance: (instance) => runtime.api.detachInstance(instance),
        environment: {
            recover: (ctxId, instance) => baseEnvironment.recover(ctxId, instance),
            attachRemote: async () => {
                throw createRemoteError({
                    code: runtimeErrorCodes.reverseSelfManagedOffline,
                    details: { instance: "remote-test" },
                    message: "",
                    retryable: true,
                });
            },
            ensurePrepared: (ctxId, instance, workspace) =>
                baseEnvironment.ensurePrepared(ctxId, instance, workspace),
            maskRemote: (ctxId, handle) => baseEnvironment.maskRemote(ctxId, handle),
            prepareLocal: (ctxId, instance, workspace, options) =>
                baseEnvironment.prepareLocal(ctxId, instance, workspace, options),
            rollbackUndisclosed: (ctxId, instance, workspace) =>
                baseEnvironment.rollbackUndisclosed(ctxId, instance, workspace),
        },
        reconcileInstance: (instance) => runtime.api.reconcileInstance(instance),
        registry: runtime.api.registry,
        renew: (ctxId) => runtime.api.renew(ctxId),
        resolve: (input) => runtime.api.resolve(input),
    };
    const uninstall = installContextTools(contexts, registry, {
        environment: () => environmentTransport,
        leaseInstance,
        process: () => processTransport,
    });
    const context = {
        contextMode: "explicit" as const,
        principal: "alice",
        source: "mcp" as const,
    };
    try {
        const help = (await toolRuntime.api.call(
            "local",
            "environ_remote",
            { command: "help" },
            context,
        )) as { command: string; details: { commands: Array<{ command: string }> } };
        assert.equal(help.command, "help");
        assert.deepEqual(
            help.details.commands.map((entry) => entry.command),
            ["help", "attach", "mask"],
        );
        const prepared = (await toolRuntime.api.call(
            "local",
            "environ_info",
            { workspace: "/repo" },
            context,
        )) as { ctxId: string };
        const remote = await runtime.api.registry.referenceInstance(prepared.ctxId, "remote-test");
        assert.ok(remote);
        const remoteHandle = remote.handle;
        assert.ok(typeof remoteHandle === "string");
        assert.match(remoteHandle, /^ih-/u);
        await assert.rejects(
            toolRuntime.api.call(
                "local",
                "environ_remote",
                {
                    command: "attach",
                    handle: remoteHandle,
                },
                context,
            ),
            (error: unknown) => {
                const body = toRemoteErrorBody(error);
                assert.equal(body?.code, runtimeErrorCodes.reverseSelfManagedOffline);
                assert.equal(body?.retryable, true);
                assert.deepEqual(body?.details, { instance: "remote-test" });
                return true;
            },
        );
        await assert.rejects(
            toolRuntime.api.call(
                "local",
                "environ_remote",
                {
                    command: "mask",
                    handle: remoteHandle,
                },
                { ...context, principal: "bob" },
            ),
            (error: unknown) => toRemoteErrorBody(error)?.code === contextErrorCodes.invalid,
        );
        const masked = (await toolRuntime.api.call(
            "local",
            "environ_remote",
            {
                command: "mask",
                handle: remoteHandle,
            },
            context,
        )) as { ctxId: string; details: { masked: boolean; instance: string } };
        assert.equal(masked.ctxId, prepared.ctxId);
        assert.deepEqual(masked.details, { masked: true, instance: "remote-test" });
        instanceAvailable = false;
        await assert.rejects(
            toolRuntime.api.call(
                "local",
                "environ_info",
                { workspace: "/repo" },
                {
                    ...context,
                    ctxId: prepared.ctxId,
                },
            ),
            (error: unknown) => {
                const body = toRemoteErrorBody(error);
                assert.equal(body?.code, runtimeErrorCodes.instanceNotReady);
                assert.deepEqual(body?.details, { instance: "local" });
                return true;
            },
        );
    } finally {
        uninstall();
        unbind();
        runtime.close();
        await rm(contextFile, { force: true });
    }
});

test("concurrent environ_info calls cannot restore an older Workspace-declared peer", async (t) => {
    const { registry, toolRuntime, unbind } = createBoundRegistry();
    const contextFile = join(tmpdir(), `portable-devshell-context-${randomUUID()}.jsonl`);
    const releasedReferences: string[] = [];
    const runtime = createContextRuntime({
        contextFile,
        environment: () => environmentTransport,
        leaseInstance: () => ({ release() {} }),
        process: () => processTransport,
        runtime: (instance) => ({
            ...instanceRuntimeTransport,
            async releaseReference() {
                releasedReferences.push(instance);
            },
        }),
    });
    let notifyMemoryStarted!: () => void;
    let resumeMemory!: () => void;
    const memoryStarted = new Promise<void>((resolve) => {
        notifyMemoryStarted = resolve;
    });
    const memoryMayFinish = new Promise<void>((resolve) => {
        resumeMemory = resolve;
    });
    const uninstall = installContextTools(runtime.api, registry, {
        environment: () => environmentTransport,
        leaseInstance: () => ({ release() {} }),
        process: () => processTransport,
        memory: async (_ctxId, _instance, workspace) => {
            if (workspace === "/local-a") {
                notifyMemoryStarted();
                await memoryMayFinish;
            }
            return undefined;
        },
        workspaceEnv: {
            isRemoteAllowed: () => true,
            resolve: async (instance, workspace) => ({
                environments: [{ instance: "peer", workspace: `/peer${workspace}` }],
                filePath: "unused",
                instance,
                key: "unused",
                version: 1,
                workspace,
            }),
        },
    });
    t.after(async () => {
        uninstall();
        unbind();
        runtime.close();
        await rm(contextFile, { force: true });
    });
    await runtime.initialize();
    const { ctxId } = await runtime.api.registry.create({
        environments: [{ instance: "local" }],
        principal: "local",
    });
    const prepare = (workspace: string) =>
        toolRuntime.api.call(
            "local",
            "environ_info",
            { ctxId, workspace },
            { contextMode: "explicit", source: "mcp" },
        );

    const a = prepare("/local-a");
    await memoryStarted;
    try {
        await prepare("/local-b");
    } finally {
        resumeMemory();
        await a;
    }
    assert.equal(
        (await runtime.api.registry.resolveEnvironment(ctxId, "local"))?.workspace,
        "/local-b",
    );
    assert.equal(
        (await runtime.api.registry.resolveEnvironment(ctxId, "peer"))?.workspace,
        "/peer/local-b",
    );
    assert.deepEqual(releasedReferences, []);
});

test("switching to an undeclared Workspace releases automatic peers but retains an explicit attach", async (t) => {
    const { registry, toolRuntime, unbind } = createBoundRegistry();
    const contextFile = join(tmpdir(), `portable-devshell-context-${randomUUID()}.jsonl`);
    const releasedAlerts: string[] = [];
    const releasedReferences: string[] = [];
    let automaticOffline = false;
    const runtimeOptions = {
        contextFile,
        environment: (instance: string): EnvironmentTransport => ({
            ...environmentTransport,
            async releaseAlerts(workspace) {
                if (instance === "automatic" && automaticOffline) {
                    throw createRemoteError({
                        code: runtimeErrorCodes.reverseSelfManagedOffline,
                        message: "Worker is offline.",
                        retryable: true,
                    });
                }
                releasedAlerts.push(`${instance}:${workspace}`);
            },
        }),
        leaseInstance: () => ({ release() {} }),
        process: () => processTransport,
        runtime: (instance: string): InstanceRuntimeTransport => ({
            ...instanceRuntimeTransport,
            async releaseReference() {
                releasedReferences.push(instance);
            },
        }),
    };
    let runtime = createContextRuntime(runtimeOptions);
    const bind = () =>
        installContextTools(runtime.api, registry, {
            ...runtimeOptions,
            workspaceEnv: {
                isRemoteAllowed: () => true,
                resolve: async (instance, workspace) =>
                    workspace !== "/with-env"
                        ? undefined
                        : {
                              environments: [
                                  { instance: "automatic", workspace: "/automatic" },
                                  { instance: "explicit", workspace: "/explicit" },
                              ],
                              filePath: "unused",
                              instance,
                              key: "unused",
                              version: 1,
                              workspace,
                          },
            },
        });
    let uninstall = bind();
    t.after(async () => {
        uninstall();
        unbind();
        runtime.close();
        await rm(contextFile, { force: true });
    });
    await runtime.initialize();
    const { ctxId } = await runtime.api.registry.create({
        environments: [{ instance: "local" }],
        principal: "local",
    });
    const call = (tool: string, input: Record<string, JsonValue>) =>
        toolRuntime.api.call(
            "local",
            tool,
            { ctxId, ...input },
            { contextMode: "explicit", source: "mcp" },
        );
    await call("environ_info", { workspace: "/with-env" });
    assert.equal(
        (await runtime.api.registry.resolveEnvironment(ctxId, "automatic"))?.workspace,
        "/automatic",
    );
    const reference = await runtime.api.registry.referenceInstance(ctxId, "explicit");
    assert.ok(reference?.handle);
    // Explicitly claim the existing binding using the same-workspace fast path.
    await call("environ_remote", {
        command: "attach",
        handle: reference.handle,
        workspace: "/explicit",
    });

    uninstall();
    runtime.close();
    runtime = createContextRuntime(runtimeOptions);
    await runtime.initialize();
    uninstall = bind();
    automaticOffline = true;
    const warn = t.mock.method(console, "warn", () => undefined);
    await call("environ_info", { workspace: "/without-env" });

    assert.equal(await runtime.api.registry.resolveEnvironment(ctxId, "automatic"), undefined);
    assert.equal(
        (await runtime.api.registry.resolveEnvironment(ctxId, "explicit"))?.workspace,
        "/explicit",
    );
    assert.equal(warn.mock.callCount(), 1);
    assert.deepEqual(await runtime.api.registry.listEnvironmentCleanup(ctxId), [
        {
            cleanup: {
                deferWhileActive: true,
                instance: "automatic",
                kind: "alerts",
                workspace: "/automatic",
            },
            ctxId,
        },
    ]);
    uninstall();
    runtime.close();
    runtime = createContextRuntime(runtimeOptions);
    await runtime.initialize();
    uninstall = bind();
    await call("environ_info", { workspace: "/third" });
    assert.equal(
        (await runtime.api.registry.resolveEnvironment(ctxId, "local"))?.workspace,
        "/third",
    );
    assert.equal(
        (await runtime.api.registry.resolveEnvironment(ctxId, "explicit"))?.workspace,
        "/explicit",
    );
    await assert.rejects(runtime.api.reconcileInstance("automatic"), /cleanup was incomplete/u);

    automaticOffline = false;
    await runtime.reconcile();
    assert.deepEqual(await runtime.api.registry.listEnvironmentCleanup(ctxId), []);
    assert.deepEqual(releasedAlerts.sort(), [
        "automatic:/automatic",
        "local:/with-env",
        "local:/without-env",
    ]);
    assert.deepEqual(releasedReferences, ["automatic"]);
});

for (const anchor of ["local", "remote"]) {
    test(`unreadable ${anchor}-anchored declaration does not detach an already bound peer`, async (t) => {
        const { registry, toolRuntime, unbind } = createBoundRegistry();
        const home = await mkdtemp(join(tmpdir(), "pds-env-read-error-"));
        const checkout = join(home, "project");
        await mkdir(checkout);
        const store = new WorkspaceEnvStore(
            (instance) => instance === "local",
            createTestObjectRegistry(t),
        );
        const record = await store.set(
            anchor === "local"
                ? {
                      instance: "local",
                      workspace: checkout,
                      environments: [{ instance: "remote", workspace: "/project" }],
                  }
                : {
                      instance: "remote",
                      workspace: "/project",
                      environments: [{ instance: "local", workspace: checkout }],
                  },
        );
        const options = {
            contextFile: join(home, "context.jsonl"),
            environment: () => environmentTransport,
            leaseInstance: () => ({ release() {} }),
            process: () => processTransport,
            runtime: () => instanceRuntimeTransport,
        };
        let readFailed = false;
        const runtime = createContextRuntime(options);
        const uninstall = installContextTools(runtime.api, registry, {
            ...options,
            workspaceEnv: {
                isRemoteAllowed: () => true,
                resolve: (instance, workspace) =>
                    readFailed
                        ? Promise.reject(new Error("unreadable declaration"))
                        : store.resolve(instance, workspace),
            },
        });
        t.after(async () => {
            uninstall();
            unbind();
            runtime.close();
            await rm(home, { recursive: true, force: true });
        });
        await runtime.initialize();
        const { ctxId } = await runtime.api.registry.create({
            environments: [{ instance: "local" }],
            principal: "local",
        });
        const info = () =>
            toolRuntime.api.call(
                "local",
                "environ_info",
                { ctxId, workspace: checkout },
                { contextMode: "explicit", source: "mcp" },
            );
        await info();
        assert.equal(
            (await runtime.api.registry.resolveEnvironment(ctxId, "remote"))?.workspace,
            "/project",
        );
        readFailed = true;
        const result = (await info()) as { comment: string[] };
        assert.equal(
            (await runtime.api.registry.resolveEnvironment(ctxId, "remote"))?.workspace,
            "/project",
        );
        assert.ok(
            result.comment.includes("Workspace env unavailable: declaration could not be read."),
        );

        readFailed = false;
        await store.unset({
            instance: record.instance,
            targetInstance: record.environments[0]!.instance,
            workspace: record.workspace,
        });
        await info();
        assert.equal(await runtime.api.registry.resolveEnvironment(ctxId, "remote"), undefined);
    });
}

for (const corruptDeclaration of ["destination", "unrelated"] as const) {
    test(`workspace switch cannot retain old automatic peers after cleanup fails and the ${corruptDeclaration} declaration is unreadable`, async (t) => {
        const { registry, toolRuntime, unbind } = createBoundRegistry();
        const home = await mkdtemp(join(tmpdir(), "pds-env-switch-error-"));
        const original = join(home, "original");
        const destination = join(home, "destination");
        await mkdir(original);
        await mkdir(destination);
        const corruptWorkspace = join(home, corruptDeclaration);
        await mkdir(corruptWorkspace, { recursive: true });
        const store = new WorkspaceEnvStore(
            (instance) => instance === "local",
            createTestObjectRegistry(t),
        );
        await store.set({
            instance: "local",
            workspace: original,
            environments: [{ instance: "automatic", workspace: "/original" }],
        });
        await store.set({
            instance: "local",
            workspace: corruptWorkspace,
            environments: [{ instance: "automatic", workspace: "/other" }],
        });
        let cleanupAttempts = 0;
        let corruptUnreadable = false;
        const options = {
            contextFile: join(home, "context.jsonl"),
            environment: () =>
                ({
                    ...environmentTransport,
                    async releaseAlerts(workspace) {
                        if (workspace === original && cleanupAttempts++ === 0)
                            throw new Error("transient cleanup RPC failure");
                    },
                }) satisfies EnvironmentTransport,
            leaseInstance: () => ({ release() {} }),
            process: () => processTransport,
            runtime: () => instanceRuntimeTransport,
        };
        const runtime = createContextRuntime(options);
        const uninstall = installContextTools(runtime.api, registry, {
            ...options,
            workspaceEnv: {
                isRemoteAllowed: () => true,
                resolve: (instance, workspace) =>
                    corruptUnreadable
                        ? Promise.reject(new Error("unreadable declaration"))
                        : store.resolve(instance, workspace),
            },
        });
        t.after(async () => {
            uninstall();
            unbind();
            runtime.close();
            await rm(home, { recursive: true, force: true });
        });
        await runtime.initialize();
        const { ctxId } = await runtime.api.registry.create({
            environments: [{ instance: "local" }],
            principal: "local",
        });
        const call = (tool: string, input: Record<string, JsonValue>) =>
            toolRuntime.api.call(
                "local",
                tool,
                { ctxId, ...input },
                { contextMode: "explicit", source: "mcp" },
            );
        await call("environ_info", { workspace: original });
        assert.equal(
            (await runtime.api.registry.resolveEnvironment(ctxId, "automatic"))?.workspace,
            "/original",
        );
        const automatic = await runtime.api.registry.referenceInstance(ctxId, "automatic");
        assert.ok(automatic?.handle);
        const manual = await runtime.api.registry.referenceInstance(ctxId, "manual");
        assert.ok(manual?.handle);
        await call("environ_remote", {
            command: "attach",
            handle: manual.handle,
            workspace: "/manual",
        });
        assert.equal(
            (await runtime.api.registry.resolveEnvironment(ctxId, "manual"))?.workspace,
            "/manual",
        );

        corruptUnreadable = true;
        await assert.rejects(
            call("environ_info", { workspace: destination }),
            /Context environment cleanup was incomplete/u,
        );
        assert.equal(
            (await runtime.api.registry.resolveEnvironment(ctxId, "local"))?.workspace,
            destination,
        );
        assert.equal(await runtime.api.registry.resolveEnvironment(ctxId, "automatic"), undefined);

        const result = (await call("environ_info", { workspace: destination })) as {
            comment: string[];
        };
        assert.equal(cleanupAttempts, 2);
        assert.deepEqual(await runtime.api.registry.listEnvironmentCleanup(ctxId), []);
        assert.ok(
            result.comment.includes("Workspace env unavailable: declaration could not be read."),
        );
        assert.equal(
            (await runtime.api.registry.resolveEnvironment(ctxId, "local"))?.workspace,
            destination,
        );
        assert.equal(
            (await runtime.api.registry.resolveEnvironment(ctxId, "manual"))?.workspace,
            "/manual",
        );

        const resolver = createCodeTargetRouting({ contexts: runtime.api });
        const principal = {
            audience: "model",
            ctxId,
            instance: "local",
            localOwner: true,
            requestId: "workspace-switch",
        } as const;
        const resolvedInstance = await resolver.resolveTargetInstance(
            principal,
            "local",
            automatic.handle,
        );
        await assert.rejects(
            resolver.resolveTargetWorkspace({
                activeInstance: "local",
                activeWorkspace: destination,
                principal,
                resolvedInstance,
                signal: new AbortController().signal,
            }),
            (error) => toRemoteErrorBody(error)?.code === contextErrorCodes.workspaceRequired,
        );
    });
}

for (const anchor of ["local", "remote"]) {
    test(`symlinked local workspace attaches peers for ${anchor}-anchored declaration`, async (t) => {
        const { registry, toolRuntime, unbind } = createBoundRegistry();
        const home = await mkdtemp(join(tmpdir(), "pds-env-symlink-"));
        const realCheckout = join(home, "real-project");
        const linkedCheckout = join(home, "linked-project");
        await mkdir(realCheckout);
        await symlink(realCheckout, linkedCheckout);
        const store = new WorkspaceEnvStore(
            (instance) => instance === "local",
            createTestObjectRegistry(t),
        );
        await store.set(
            anchor === "local"
                ? {
                      instance: "local",
                      workspace: linkedCheckout,
                      environments: [{ instance: "remote", workspace: "/project" }],
                  }
                : {
                      instance: "remote",
                      workspace: "/project",
                      environments: [{ instance: "local", workspace: linkedCheckout }],
                  },
        );
        const options = {
            contextFile: join(home, "context.jsonl"),
            environment: () => environmentTransport,
            leaseInstance: () => ({ release() {} }),
            process: () => processTransport,
            runtime: () => instanceRuntimeTransport,
        };
        const runtime = createContextRuntime(options);
        const uninstall = installContextTools(runtime.api, registry, {
            ...options,
            workspaceEnv: {
                isRemoteAllowed: () => true,
                resolve: (instance, workspace) => store.resolve(instance, workspace),
            },
        });
        t.after(async () => {
            uninstall();
            unbind();
            runtime.close();
            await rm(home, { recursive: true, force: true });
        });
        await runtime.initialize();
        const { ctxId } = await runtime.api.registry.create({
            environments: [{ instance: "local" }],
            principal: "local",
        });
        await toolRuntime.api.call(
            "local",
            "environ_info",
            { ctxId, workspace: linkedCheckout },
            { contextMode: "explicit", source: "mcp" },
        );
        assert.equal(
            (await runtime.api.registry.resolveEnvironment(ctxId, "remote"))?.workspace,
            "/project",
        );
    });
}
