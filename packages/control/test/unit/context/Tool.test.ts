import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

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

const processEnvelope = (): InstanceProcessEnvelope => ({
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

const environmentTransport: EnvironmentTransport = {
    async prepareExtensionResource(input) {
        assert.deepEqual(input, { collection: "managed", extensionId: "skill" });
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

async function setupContextTools(
    t: TestContext,
    opts: {
        contextFile?: string;
        environment?: (instance: string) => EnvironmentTransport;
        leaseInstance?: (instance: string) => { release(): void };
        memory?: Parameters<typeof installContextTools>[2]["memory"];
        modelCommands?: () => readonly string[];
        runtime?: (instance: string) => InstanceRuntimeTransport;
        workspaceEnv?: Parameters<typeof installContextTools>[2]["workspaceEnv"];
        wrapContexts?: (api: ContextApi) => ContextApi;
    } = {},
) {
    const toolRuntime = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async (req) => {
                if (req.execute === undefined) throw new Error("no execute registered");
                return (await req.execute(req.callId, req.value.payload, req.value)) as JsonValue;
            },
        }),
    });
    const source: InstanceToolCatalogSource = {
        config: { mcpEnabled: true, name: "local" },
        toolCallHooks: toolRuntime.hooks,
        toolDefinitions: { list: () => [], register: () => ({ dispose() {}, replace() {} }) },
    };
    const registry = createToolCallRegistry();
    const unbind = registry.bind({
        changes: new ObjectRegistry(),
        instances: { list: () => [source], onAdding: () => () => undefined },
    });
    const ownedFile = opts.contextFile === undefined;
    const contextFile =
        opts.contextFile ?? join(tmpdir(), `portable-devshell-ctx-${randomUUID()}.jsonl`);
    const rtOpts = {
        contextFile,
        environment: opts.environment ?? (() => environmentTransport),
        leaseInstance: opts.leaseInstance ?? (() => ({ release() {} })),
        process: () => processTransport,
        runtime: opts.runtime ?? (() => instanceRuntimeTransport),
    };
    let runtime = createContextRuntime(rtOpts);
    await runtime.initialize();
    const bind = () =>
        installContextTools(
            opts.wrapContexts ? opts.wrapContexts(runtime.api) : runtime.api,
            registry,
            {
                ...rtOpts,
                ...(opts.memory ? { memory: opts.memory } : {}),
                ...(opts.modelCommands ? { modelCommands: opts.modelCommands } : {}),
                ...(opts.workspaceEnv ? { workspaceEnv: opts.workspaceEnv } : {}),
            },
        );
    let uninstall = bind();
    t.after(async () => {
        uninstall();
        unbind();
        runtime.close();
        if (ownedFile) await rm(contextFile, { force: true });
    });
    return {
        registry,
        async restart() {
            uninstall();
            runtime.close();
            runtime = createContextRuntime(rtOpts);
            await runtime.initialize();
            uninstall = bind();
        },
        get runtime() {
            return runtime;
        },
        toolRuntime,
        uninstall: () => uninstall(),
    };
}

test("Context environ_info exposes only comment and explicit Context identity", () => {
    const definitions = contextToolDefinitions();
    assert.deepEqual(
        definitions.map((d) => d.name),
        ["environ_info", "environ_remote"],
    );
    const output = definitions[0]!.outputSchema as Record<string, JsonValue>;
    assert.deepEqual(Object.keys(output.properties as Record<string, JsonValue>).sort(), [
        "comment",
        "ctxId",
    ]);
    assert.deepEqual(output.required, ["comment"]);
});

test("Context registers definitions and executes environ_info through ToolCall hook", async (t) => {
    let externalPrincipal: string | undefined, preparedCtxId: string | undefined;
    const h = await setupContextTools(t, {
        wrapContexts: (api) => ({
            ...api,
            environment: {
                ...api.environment,
                prepareLocal: async (ctxId, instance, workspace, options) => {
                    externalPrincipal = options?.external?.principal;
                    preparedCtxId = ctxId;
                    return await api.environment.prepareLocal(ctxId, instance, workspace, options);
                },
            },
        }),
    });
    assert.equal(h.registry.get("local", "environ_info")?.definition.name, "environ_info");
    const rec = (await h.toolRuntime.api.call(
        "local",
        "environ_info",
        { workspace: "/repo" },
        {
            contextMode: "explicit",
            externalBindings: [{ kind: "session", value: "s-1" }],
            principal: "alice",
            source: "mcp",
        },
    )) as Record<string, JsonValue>;
    assert.equal(externalPrincipal, "alice");
    assert.ok(preparedCtxId && preparedCtxId.length > 0);
    assert.deepEqual(rec, { comment: [], ctxId: preparedCtxId });
    h.uninstall();
    assert.equal(h.registry.get("local", "environ_info"), undefined);
});

test("repeated environ_info keeps the Context temporary directory and reports its claimed Memory", async (t) => {
    const allocations: Array<string | undefined> = [];
    const testEnv: EnvironmentTransport = {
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
    const selectedMemory: {
        value?: { directory: string; mailbox: string; name: string };
    } = {};
    let firstCtxId: string | undefined;
    const h = await setupContextTools(t, {
        environment: () => testEnv,
        memory: async (ctxId) => {
            firstCtxId ??= ctxId;
            return ctxId === firstCtxId ? selectedMemory.value : undefined;
        },
        modelCommands: () => ["memory"],
    });
    const callInfo = (session: string, input: Record<string, JsonValue> = { workspace: "/repo" }) =>
        h.toolRuntime.api.call("local", "environ_info", input, {
            contextMode: "openai-session",
            externalBindings: [{ kind: "openai/session", value: session }],
            principal: "alice",
            source: "mcp",
        }) as Promise<Record<string, JsonValue>>;

    await assert.rejects(callInfo("chat-1", {}), {
        code: controlErrorCodes.invalidTarget,
        message: "workspace is required.",
    });
    assert.deepEqual(await h.runtime.api.registry.list(), []);
    const before = await callInfo("chat-1");
    assert.deepEqual(before, {
        comment: [
            "Memory 未初始化。尽快使用 devshell memory init <name> 或 devshell memory inherit <name>。若直接开始工作，将自动分配 Memory。复杂任务请主动使用 devshell memory init <name> 创建记忆。",
        ],
    });

    selectedMemory.value = {
        directory: "/repo/var/agent-work/chosen-agent",
        mailbox: "/repo/var/agent-work/chosen-agent/mailbox.md",
        name: "chosen-agent",
    };
    assert.deepEqual(await callInfo("chat-1"), {
        comment: [`Memory: ${selectedMemory.value.directory}`],
    });
    assert.deepEqual(allocations.slice(0, 2), [undefined, "/tmp/context-1"]);

    assert.deepEqual((await callInfo("chat-2")).comment, before.comment);
    assert.equal(allocations[2], undefined);
});

test("environ_info survives Comment Memory failures and timeouts without treating the binding as unclaimed", async (t) => {
    let phase: "unavailable" | "stalled" | "recovered" = "unavailable";
    const selectedMemory = {
        directory: "/repo/var/agent-work/existing-agent",
        mailbox: "/repo/var/agent-work/existing-agent/mailbox.md",
        name: "existing-agent",
    };
    const h = await setupContextTools(t, {
        memory: async (_ctxId, _inst, _ws, signal) => {
            if (phase === "unavailable")
                throw new Error("Comment sandbox unavailable: PRIVATE_PATH");
            if (phase === "stalled") {
                return await new Promise<never>((_r, reject) => {
                    signal?.addEventListener(
                        "abort",
                        () => reject(new Error("Comment status cancelled")),
                        {
                            once: true,
                        },
                    );
                });
            }
            return selectedMemory;
        },
        modelCommands: () => ["memory"],
    });
    const bootstrap = () =>
        h.toolRuntime.api.call(
            "local",
            "environ_info",
            { workspace: "/repo" },
            {
                contextMode: "openai-session",
                externalBindings: [{ kind: "openai/session", value: "existing-chat" }],
                principal: "alice",
                source: "mcp",
            },
        ) as Promise<Record<string, JsonValue>>;

    const failed = await bootstrap();
    assert.deepEqual(failed, { comment: ["Memory: unavailable"] });
    assert.ok(!JSON.stringify(failed).includes("PRIVATE_PATH"));

    phase = "stalled";
    const started = Date.now();
    assert.deepEqual(await bootstrap(), failed);
    assert.ok(Date.now() - started < 6_000);

    phase = "recovered";
    assert.deepEqual(await bootstrap(), { comment: [`Memory: ${selectedMemory.directory}`] });
});

test("T4 environ tools preserve structured unavailable and offline error contracts", async (t) => {
    let instanceAvailable = true;
    const h = await setupContextTools(t, {
        leaseInstance: () => {
            if (!instanceAvailable) throw new Error();
            return { release() {} };
        },
        wrapContexts: (api) => {
            const override = <T extends object>(target: T, overrides: Partial<T>): T =>
                new Proxy(target, {
                    get(t, p) {
                        if (p in overrides) return overrides[p as keyof T];
                        const v = Reflect.get(t, p, t);
                        return typeof v === "function" ? v.bind(t) : v;
                    },
                });
            return override(api, {
                environment: override(api.environment, {
                    attachRemote: async () => {
                        throw createRemoteError({
                            code: runtimeErrorCodes.reverseSelfManagedOffline,
                            details: { instance: "remote-test" },
                            message: "",
                            retryable: true,
                        });
                    },
                }),
            });
        },
    });
    const ctx = { contextMode: "explicit" as const, principal: "alice", source: "mcp" as const };
    const help = (await h.toolRuntime.api.call(
        "local",
        "environ_remote",
        { command: "help" },
        ctx,
    )) as {
        command: string;
        details: { commands: Array<{ command: string }> };
    };
    assert.deepEqual(
        [help.command, help.details.commands.map((e) => e.command)],
        ["help", ["help", "attach", "mask"]],
    );
    const prepared = (await h.toolRuntime.api.call(
        "local",
        "environ_info",
        { workspace: "/repo" },
        ctx,
    )) as { ctxId: string };
    const remoteHandle = (
        await h.runtime.api.registry.referenceInstance(prepared.ctxId, "remote-test")
    )?.handle;
    assert.ok(typeof remoteHandle === "string" && /^ih-/u.test(remoteHandle));

    await assert.rejects(
        h.toolRuntime.api.call(
            "local",
            "environ_remote",
            { command: "attach", handle: remoteHandle },
            ctx,
        ),
        (err: unknown) => {
            const body = toRemoteErrorBody(err);
            assert.deepEqual(
                [body?.code, body?.retryable, body?.details],
                [runtimeErrorCodes.reverseSelfManagedOffline, true, { instance: "remote-test" }],
            );
            return true;
        },
    );
    await assert.rejects(
        h.toolRuntime.api.call(
            "local",
            "environ_remote",
            { command: "mask", handle: remoteHandle },
            { ...ctx, principal: "bob" },
        ),
        (err: unknown) => toRemoteErrorBody(err)?.code === contextErrorCodes.invalid,
    );
    const masked = (await h.toolRuntime.api.call(
        "local",
        "environ_remote",
        { command: "mask", handle: remoteHandle },
        ctx,
    )) as { ctxId: string; details: { instance: string; masked: boolean } };
    assert.deepEqual(
        [masked.ctxId, masked.details],
        [prepared.ctxId, { instance: "remote-test", masked: true }],
    );

    instanceAvailable = false;
    await assert.rejects(
        h.toolRuntime.api.call(
            "local",
            "environ_info",
            { workspace: "/repo" },
            { ...ctx, ctxId: prepared.ctxId },
        ),
        (err: unknown) => {
            const body = toRemoteErrorBody(err);
            assert.deepEqual(
                [body?.code, body?.details],
                [runtimeErrorCodes.instanceNotReady, { instance: "local" }],
            );
            return true;
        },
    );
});

test("concurrent environ_info calls cannot restore an older Workspace-declared peer", async (t) => {
    const releasedReferences: string[] = [];
    let notifyStart!: () => void, resumeMem!: () => void;
    const memStarted = new Promise<void>((r) => {
        notifyStart = r;
    });
    const memDone = new Promise<void>((r) => {
        resumeMem = r;
    });
    const h = await setupContextTools(t, {
        memory: async (_c, _i, ws) => {
            if (ws === "/local-a") {
                notifyStart();
                await memDone;
            }
            return undefined;
        },
        runtime: (instance) => ({
            ...instanceRuntimeTransport,
            async releaseReference() {
                releasedReferences.push(instance);
            },
        }),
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
    const { ctxId } = await h.runtime.api.registry.create({
        environments: [{ instance: "local" }],
        principal: "local",
    });
    const prepare = (workspace: string) =>
        h.toolRuntime.api.call(
            "local",
            "environ_info",
            { ctxId, workspace },
            { contextMode: "explicit", source: "mcp" },
        );

    const a = prepare("/local-a");
    await memStarted;
    try {
        await prepare("/local-b");
    } finally {
        resumeMem();
        await a;
    }
    assert.deepEqual(
        [
            (await h.runtime.api.registry.resolveEnvironment(ctxId, "local"))?.workspace,
            (await h.runtime.api.registry.resolveEnvironment(ctxId, "peer"))?.workspace,
            releasedReferences,
        ],
        ["/local-b", "/peer/local-b", []],
    );
});

test("switching to an undeclared Workspace releases automatic peers but retains an explicit attach", async (t) => {
    const releasedAlerts: string[] = [],
        releasedReferences: string[] = [];
    let automaticOffline = false;
    const h = await setupContextTools(t, {
        environment: (instance) => ({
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
        runtime: (instance) => ({
            ...instanceRuntimeTransport,
            async releaseReference() {
                releasedReferences.push(instance);
            },
        }),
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
    const { ctxId } = await h.runtime.api.registry.create({
        environments: [{ instance: "local" }],
        principal: "local",
    });
    const call = (tool: string, input: Record<string, JsonValue>) =>
        h.toolRuntime.api.call(
            "local",
            tool,
            { ctxId, ...input },
            { contextMode: "explicit", source: "mcp" },
        );

    await call("environ_info", { workspace: "/with-env" });
    assert.equal(
        (await h.runtime.api.registry.resolveEnvironment(ctxId, "automatic"))?.workspace,
        "/automatic",
    );
    const ref = await h.runtime.api.registry.referenceInstance(ctxId, "explicit");
    assert.ok(ref?.handle);
    await call("environ_remote", { command: "attach", handle: ref.handle, workspace: "/explicit" });

    await h.restart();
    automaticOffline = true;
    const warn = t.mock.method(console, "warn", () => undefined);
    await call("environ_info", { workspace: "/without-env" });
    assert.deepEqual(
        [
            await h.runtime.api.registry.resolveEnvironment(ctxId, "automatic"),
            (await h.runtime.api.registry.resolveEnvironment(ctxId, "explicit"))?.workspace,
            warn.mock.callCount(),
        ],
        [undefined, "/explicit", 1],
    );
    assert.deepEqual(await h.runtime.api.registry.listEnvironmentCleanup(ctxId), [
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

    await h.restart();
    await call("environ_info", { workspace: "/third" });
    assert.deepEqual(
        [
            (await h.runtime.api.registry.resolveEnvironment(ctxId, "local"))?.workspace,
            (await h.runtime.api.registry.resolveEnvironment(ctxId, "explicit"))?.workspace,
        ],
        ["/third", "/explicit"],
    );
    await assert.rejects(h.runtime.api.reconcileInstance("automatic"), /cleanup was incomplete/u);

    automaticOffline = false;
    await h.runtime.reconcile();
    assert.deepEqual(
        [
            await h.runtime.api.registry.listEnvironmentCleanup(ctxId),
            releasedAlerts.sort(),
            releasedReferences,
        ],
        [[], ["automatic:/automatic", "local:/with-env", "local:/without-env"], ["automatic"]],
    );
});

for (const anchor of ["local", "remote"] as const) {
    test(`unreadable ${anchor}-anchored declaration does not detach an already bound peer`, async (t) => {
        const home = await mkdtemp(join(tmpdir(), "pds-env-read-error-"));
        t.after(() => rm(home, { force: true, recursive: true }));
        const checkout = join(home, "project");
        await mkdir(checkout);
        const store = new WorkspaceEnvStore((i) => i === "local", createTestObjectRegistry(t));
        const record = await store.set(
            anchor === "local"
                ? {
                      environments: [{ instance: "remote", workspace: "/project" }],
                      instance: "local",
                      workspace: checkout,
                  }
                : {
                      environments: [{ instance: "local", workspace: checkout }],
                      instance: "remote",
                      workspace: "/project",
                  },
        );
        let readFailed = false;
        const h = await setupContextTools(t, {
            contextFile: join(home, "context.jsonl"),
            workspaceEnv: {
                isRemoteAllowed: () => true,
                resolve: (i, w) =>
                    readFailed
                        ? Promise.reject(new Error("unreadable declaration"))
                        : store.resolve(i, w),
            },
        });
        const { ctxId } = await h.runtime.api.registry.create({
            environments: [{ instance: "local" }],
            principal: "local",
        });
        const info = () =>
            h.toolRuntime.api.call(
                "local",
                "environ_info",
                { ctxId, workspace: checkout },
                { contextMode: "explicit", source: "mcp" },
            );

        await info();
        assert.equal(
            (await h.runtime.api.registry.resolveEnvironment(ctxId, "remote"))?.workspace,
            "/project",
        );
        readFailed = true;
        const result = (await info()) as { comment: string[] };
        assert.equal(
            (await h.runtime.api.registry.resolveEnvironment(ctxId, "remote"))?.workspace,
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
        assert.equal(await h.runtime.api.registry.resolveEnvironment(ctxId, "remote"), undefined);
    });
}

for (const corruptDeclaration of ["destination", "unrelated"] as const) {
    test(`workspace switch cannot retain old automatic peers after cleanup fails and the ${corruptDeclaration} declaration is unreadable`, async (t) => {
        const home = await mkdtemp(join(tmpdir(), "pds-env-switch-error-"));
        t.after(() => rm(home, { force: true, recursive: true }));
        const original = join(home, "original"),
            destination = join(home, "destination"),
            corruptWorkspace = join(home, corruptDeclaration);
        await Promise.all([
            mkdir(original, { recursive: true }),
            mkdir(destination, { recursive: true }),
            mkdir(corruptWorkspace, { recursive: true }),
        ]);
        const store = new WorkspaceEnvStore((i) => i === "local", createTestObjectRegistry(t));
        await store.set({
            environments: [{ instance: "automatic", workspace: "/original" }],
            instance: "local",
            workspace: original,
        });
        await store.set({
            environments: [{ instance: "automatic", workspace: "/other" }],
            instance: "local",
            workspace: corruptWorkspace,
        });

        let cleanupAttempts = 0,
            corruptUnreadable = false;
        const h = await setupContextTools(t, {
            contextFile: join(home, "context.jsonl"),
            environment: () => ({
                ...environmentTransport,
                async releaseAlerts(workspace) {
                    if (workspace === original && cleanupAttempts++ === 0) {
                        throw new Error("transient cleanup RPC failure");
                    }
                },
            }),
            workspaceEnv: {
                isRemoteAllowed: () => true,
                resolve: (i, w) =>
                    corruptUnreadable
                        ? Promise.reject(new Error("unreadable declaration"))
                        : store.resolve(i, w),
            },
        });
        const { ctxId } = await h.runtime.api.registry.create({
            environments: [{ instance: "local" }],
            principal: "local",
        });
        const call = (tool: string, input: Record<string, JsonValue>) =>
            h.toolRuntime.api.call(
                "local",
                tool,
                { ctxId, ...input },
                { contextMode: "explicit", source: "mcp" },
            );

        await call("environ_info", { workspace: original });
        assert.equal(
            (await h.runtime.api.registry.resolveEnvironment(ctxId, "automatic"))?.workspace,
            "/original",
        );
        const automatic = await h.runtime.api.registry.referenceInstance(ctxId, "automatic");
        const manual = await h.runtime.api.registry.referenceInstance(ctxId, "manual");
        assert.ok(automatic?.handle && manual?.handle);
        await call("environ_remote", {
            command: "attach",
            handle: manual.handle,
            workspace: "/manual",
        });
        assert.equal(
            (await h.runtime.api.registry.resolveEnvironment(ctxId, "manual"))?.workspace,
            "/manual",
        );

        corruptUnreadable = true;
        await assert.rejects(
            call("environ_info", { workspace: destination }),
            /Context environment cleanup was incomplete/u,
        );
        assert.deepEqual(
            [
                (await h.runtime.api.registry.resolveEnvironment(ctxId, "local"))?.workspace,
                await h.runtime.api.registry.resolveEnvironment(ctxId, "automatic"),
            ],
            [destination, undefined],
        );
        const result = (await call("environ_info", { workspace: destination })) as {
            comment: string[];
        };
        assert.deepEqual(
            [cleanupAttempts, await h.runtime.api.registry.listEnvironmentCleanup(ctxId)],
            [2, []],
        );
        assert.ok(
            result.comment.includes("Workspace env unavailable: declaration could not be read."),
        );
        assert.deepEqual(
            [
                (await h.runtime.api.registry.resolveEnvironment(ctxId, "local"))?.workspace,
                (await h.runtime.api.registry.resolveEnvironment(ctxId, "manual"))?.workspace,
            ],
            [destination, "/manual"],
        );

        const resolver = createCodeTargetRouting({ contexts: h.runtime.api });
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
            (err) => toRemoteErrorBody(err)?.code === contextErrorCodes.workspaceRequired,
        );
    });
}

for (const anchor of ["local", "remote"] as const) {
    test(`symlinked local workspace attaches peers for ${anchor}-anchored declaration`, async (t) => {
        const home = await mkdtemp(join(tmpdir(), "pds-env-symlink-"));
        t.after(() => rm(home, { force: true, recursive: true }));
        const realCheckout = join(home, "real-project"),
            linkedCheckout = join(home, "linked-project");
        await mkdir(realCheckout);
        await symlink(realCheckout, linkedCheckout);
        const store = new WorkspaceEnvStore((i) => i === "local", createTestObjectRegistry(t));
        await store.set(
            anchor === "local"
                ? {
                      environments: [{ instance: "remote", workspace: "/project" }],
                      instance: "local",
                      workspace: linkedCheckout,
                  }
                : {
                      environments: [{ instance: "local", workspace: linkedCheckout }],
                      instance: "remote",
                      workspace: "/project",
                  },
        );
        const h = await setupContextTools(t, {
            contextFile: join(home, "context.jsonl"),
            workspaceEnv: { isRemoteAllowed: () => true, resolve: (i, w) => store.resolve(i, w) },
        });
        const { ctxId } = await h.runtime.api.registry.create({
            environments: [{ instance: "local" }],
            principal: "local",
        });
        await h.toolRuntime.api.call(
            "local",
            "environ_info",
            { ctxId, workspace: linkedCheckout },
            { contextMode: "explicit", source: "mcp" },
        );
        assert.equal(
            (await h.runtime.api.registry.resolveEnvironment(ctxId, "remote"))?.workspace,
            "/project",
        );
    });
}
