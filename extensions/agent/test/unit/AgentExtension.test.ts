import { projectCapabilityObjectToCli } from "@portable-devshell/extension/capability";
import assert from "node:assert/strict";
import { databaseFixture } from "../helpers/Database.ts";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { parseExtensionManifest, type ExtensionContext } from "@portable-devshell/extension";
import type { ExtensionWorkerSession } from "@portable-devshell/extension/worker";
import type { CliNativeCommandInvocationContext } from "@portable-devshell/extension/cli";

import {
    agentCapability,
    agentCapabilityDescriptor,
    createAgentCapabilityBinding,
    type AgentProviderCommandPort,
} from "../../src/builtin/AgentCapability.ts";
import { AgentExtensionRuntime } from "../../src/builtin/AgentRuntime.ts";
import { activate, deactivate } from "../../src/builtin/index.ts";
import type {
    AgentProvider,
    AgentProviderHandle,
    AgentProviderStartContext,
} from "../../src/builtin/provider/AgentProvider.ts";

const neverClosed = new Promise<void>(() => undefined);

test("Agent Extension manifest declares host-managed capabilities and domain Extension Points", async () => {
    const manifest = parseExtensionManifest(
        JSON.parse(
            await readFile(new URL("../../devshell-extension.json", import.meta.url), "utf8"),
        ),
    );
    assert.equal(manifest.id, "agent");
    assert.equal(manifest.entry, "dist/builtin/index.js");
    assert.equal(manifest.apiVersion, "6.0.0");
    assert.equal(manifest.activation, "lazy");
    assert.deepEqual(manifest.capabilities, ["worker.delegate", "processes", "database"]);
    assert.deepEqual(manifest.extensions, {
        "capability.objects": [{ id: "agent" }],
        "web.applications": [{ id: "agent", title: "Agent" }],
        "tui.pages": [{ id: "agent", title: "Agent" }],
        "web.pages": [{ id: "agent", title: "Agent" }],
    });
    assert.equal(agentCapabilityDescriptor.id, "agent");
    assert.equal(agentCapabilityDescriptor.scopeLevel, "control");
    assert.equal(agentCapabilityDescriptor.requiresWorkspace, false);
    assert.equal(agentCapabilityDescriptor.cli?.fallbackMethod, "start");
});

test("Agent Extension start opens one canonical Worker session and owns it until stop", async () => {
    const events: string[] = [];
    const openedCtxIds: Array<string | undefined> = [];
    const starts: AgentProviderStartContext[] = [];
    const context = extensionContext({
        canonicalWorkspace: "/repo/canonical",
        events,
        openedCtxIds,
    });
    const provider = providerFixture(starts, events);
    const runtime = new AgentExtensionRuntime(context, {
        providers: [provider],
    });

    const record = await runtime.start({ target: "worker-a:/repo/requested" });
    assert.equal(record.target.instance, "worker-a");
    assert.equal(record.target.workspace, "/repo/canonical");
    assert.deepEqual(openedCtxIds, [undefined]);
    assert.deepEqual(events.slice(0, 2), [
        "worker.open:worker-a:/repo/requested:caller",
        `provider.start:${record.agentId}:/state/extensions/agent`,
    ]);
    assert.equal(starts[0]?.tools.tools[0]?.name, "file_read");
    assert.equal(starts[0]?.runtime.agentDirectory, "/state/extensions/agent");

    assert.deepEqual(await starts[0]!.tools.callTool("file_read", { path: "README.md" }, "op-1"), {
        ok: true,
    });
    assert.equal(events.at(-1), "worker.call:file_read:op-1:/repo/canonical");

    await runtime.stop({ agentId: record.agentId });
    assert.deepEqual(events.slice(-2), [
        `provider.stop:${record.agentId}`,
        "worker.close:/repo/canonical",
    ]);
});

test("Agent Extension passes its model invocation parent Context to the Worker session", async () => {
    const events: string[] = [];
    const openedCtxIds: Array<string | undefined> = [];
    const runtime = new AgentExtensionRuntime(extensionContext({ events, openedCtxIds }), {
        providers: [providerFixture([], events)],
    });
    const record = await runtime.start({ target: "worker-a:/repo" }, { ctxId: "ctx-model" });
    assert.deepEqual(openedCtxIds, ["ctx-model"]);
    await runtime.stop({ agentId: record.agentId });
});

test("Agent Extension startup failure closes the already acquired Worker session", async () => {
    const events: string[] = [];
    const runtime = new AgentExtensionRuntime(extensionContext({ events }), {
        providers: [
            {
                id: "broken",
                version: "1",
                async start() {
                    events.push("provider.start:broken");
                    throw new Error("provider failed");
                },
            },
        ],
    });

    await assert.rejects(
        () => runtime.start({ provider: "broken", target: "worker-a:/repo" }),
        /provider failed/u,
    );
    assert.deepEqual(events, [
        "worker.open:worker-a:/repo:caller",
        "provider.start:broken",
        "worker.close:/repo",
    ]);
});

test("Agent Extension retires an Agent when its host-owned Worker session closes", async () => {
    const events: string[] = [];
    const workerClosures = new Map<string, () => void>();
    let nextAgent = 0;
    const provider: AgentProvider = {
        id: "test",
        version: "1",
        async start(context) {
            const agent = `runtime-${++nextAgent}`;
            events.push(`start:${agent}:${context.target.instance}`);
            return handleFixture(context.agentId, events);
        },
    };
    const runtime = new AgentExtensionRuntime(extensionContext({ events, workerClosures }), {
        providers: [provider],
    });
    const first = await runtime.start({
        provider: "test",
        target: "worker-a:/one",
    });
    const second = await runtime.start({
        provider: "test",
        target: "worker-b:/two",
    });

    workerClosures.get("worker-a")?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(runtime.get(first.agentId), undefined);
    assert.notEqual(runtime.get(second.agentId), undefined);
    assert.equal(events.includes("worker.close:/one"), true);
    assert.equal(events.includes("worker.close:/two"), false);

    await runtime.dispose();
    assert.equal(events.includes("worker.close:/two"), true);
});

test("Agent Extension capability projects the native devshell agent CLI grammar", async () => {
    const events: string[] = [];
    const runtime = new AgentExtensionRuntime(extensionContext({ events }), {
        providers: [providerFixture([], events)],
    });
    const providers = providerCommandFixture(events);
    const cli = projectCapabilityObjectToCli(
        agentCapability.descriptor,
        createAgentCapabilityBinding(runtime, providers),
        "native",
    );
    const invocation = invocationContext();

    const help = await cli(["--help"], invocation);
    assert.equal(help.kind, "text");
    if (help.kind === "text") {
        assert.match(help.text, /Usage: devshell agent <command>/u);
        assert.match(help.text, /providerList/u);
        assert.match(help.text, /providerInstall/u);
        assert.match(help.text, /providerUpdate/u);
        assert.match(help.text, /providerDefault/u);
    }

    const providerHelp = await cli(["provider", "--help"], invocation);
    assert.equal(providerHelp.kind, "text");
    if (providerHelp.kind === "text") {
        assert.match(providerHelp.text, /providerList/u);
    }

    const started = await cli(["--provider", "test", "worker-a:/repo"], invocation);
    assert.equal(started.kind, "json");
    if (
        started.kind !== "json" ||
        typeof started.value !== "object" ||
        started.value === null ||
        Array.isArray(started.value)
    ) {
        throw new Error("Agent start command did not return a JSON object.");
    }
    const agentId = String(started.value.agentId);
    assert.equal(started.value.webPath, "extensions/agent/");

    await cli(["send", agentId, "continue", "review"], invocation);
    await cli(["steer", agentId, "focus"], invocation);
    await cli(["follow-up", agentId, "finish"], invocation);
    await cli(["abort", agentId], invocation);
    await cli(["reload", agentId], invocation);
    assert.deepEqual(await cli(["wait", agentId], invocation), {
        kind: "json",
        value: { agentId, idle: true, webPath: "extensions/agent/" },
    });
    const listed = await cli(["list"], invocation);
    assert.equal(listed.kind, "json");
    const web = await cli(["web"], invocation);
    assert.deepEqual(web, {
        kind: "json",
        value: { available: true, webPath: "extensions/agent/" },
    });
    await cli(["stop", agentId], invocation);

    assert.equal(events.includes("provider.prompt:continue review"), true);
    assert.equal(events.includes("provider.steer:focus"), true);
    assert.equal(events.includes("provider.followUp:finish"), true);
    assert.equal(events.includes("provider.abort"), true);
    assert.equal(events.includes("provider.reload"), true);
    assert.equal(events.includes("provider.wait"), true);
    await assert.rejects(
        () => cli(["--unknown", "worker-a:/repo"], invocation),
        /Invalid arguments/u,
    );
});

test("Agent provider mutations require local-owner Extension command authority", async () => {
    const events: string[] = [];
    const runtime = new AgentExtensionRuntime(extensionContext({ events }));
    const providers = providerCommandFixture(events);
    const binding = createAgentCapabilityBinding(runtime, providers);
    const cli = projectCapabilityObjectToCli(agentCapability.descriptor, binding, "native");

    await assert.rejects(
        () => cli(["provider", "install", "pi"], invocationContext(false)),
        /Owner authority/u,
    );
    await assert.rejects(
        () => cli(["provider", "update", "pi"], invocationContext(false)),
        /Owner authority/u,
    );
    await assert.rejects(
        () => cli(["provider", "default", "pi"], invocationContext(false)),
        /local owner/u,
    );
    assert.deepEqual(await cli(["provider", "default"], invocationContext(false)), {
        kind: "json",
        value: { provider: "pi" },
    });
    const installed = await cli(["provider", "install", "pi"], invocationContext(true));
    assert.equal(installed.kind, "json");
    assert.equal(events.includes("provider.install:pi"), true);
    assert.deepEqual(await cli(["provider", "default"], invocationContext(true)), {
        kind: "json",
        value: { provider: "pi" },
    });
    assert.deepEqual(await cli(["provider", "default", "pi"], invocationContext(true)), {
        kind: "json",
        value: { provider: "pi" },
    });
    assert.equal(events.includes("provider.default:pi"), true);
    const updated = await cli(["provider", "update", "pi"], invocationContext(true));
    assert.equal(updated.kind, "json");
    assert.equal(events.includes("provider.update:pi"), true);
    await assert.rejects(
        async () =>
            await binding.invoke(
                "providerInstall",
                { id: "pi" },
                {
                    audience: "native",
                    localOwner: false,
                    parentCallId: "p1",
                    requestId: "r1",
                    signal: new AbortController().signal,
                },
            ),
        /local owner/u,
    );
    const nonOwnerNative = {
        audience: "native" as const,
        localOwner: false,
        parentCallId: "p2",
        requestId: "r2",
        signal: new AbortController().signal,
    };
    for (const [method, input] of [
        ["start", { target: "dev:/repo" }],
        ["send", { agentId: "a1", message: "hi" }],
        ["stop", { agentId: "a1" }],
        ["abort", { agentId: "a1" }],
        ["web", {}],
    ] as const) {
        await assert.rejects(async () => await binding.invoke(method, input, nonOwnerNative), {
            code: "control.ownerAccessDenied",
        });
    }
});

test("Agent Extension activation binds capability object, Web, and TUI management surfaces", async () => {
    const registrations: Array<{
        binding: unknown;
        id: string;
        pointId: string;
    }> = [];
    await activate(extensionContext({ events: [], registrations }));
    try {
        assert.deepEqual(registrations.map(({ id, pointId }) => `${pointId}/${id}`).sort(), [
            "capability.objects/agent",
            "tui.pages/agent",
            "web.applications/agent",
            "web.pages/agent",
        ]);
        const cap = registrations.find(({ pointId }) => pointId === "capability.objects")
            ?.binding as { invoke?: unknown } | undefined;
        assert.equal(typeof cap?.invoke, "function");
        const web = registrations.find(({ pointId }) => pointId === "web.applications")?.binding as
            | {
                  source?: { kind?: string; resolve?: unknown };
              }
            | undefined;
        assert.equal(web?.source?.kind, "endpoint");
        assert.equal(typeof web?.source?.resolve, "function");

        const signal = new AbortController().signal;
        const webPage = registrations.find(({ pointId }) => pointId === "web.pages")?.binding as
            | ((
                  request: { kind: "read" },
                  context: { requestId: string; signal: AbortSignal },
              ) => Promise<{
                  tables: Array<{ id: string; rows: Array<{ id: string }> }>;
              }>)
            | undefined;
        assert.ok(webPage);
        const webSnapshot = await webPage({ kind: "read" }, { requestId: "web-read", signal });
        assert.equal(webSnapshot.tables[0]?.id, "providers");
        assert.deepEqual(
            webSnapshot.tables[0]?.rows.map((row) => row.id),
            ["opencode", "pi"],
        );

        const tuiPage = registrations.find(({ pointId }) => pointId === "tui.pages")?.binding as
            | ((
                  request: { kind: "read" } | { actionId: string; itemId?: string; kind: "action" },
                  context: {
                      localOwner: boolean;
                      requestId: string;
                      signal: AbortSignal;
                  },
              ) => Promise<{ items: Array<{ id: string }> }>)
            | undefined;
        assert.ok(tuiPage);
        const tuiSnapshot = await tuiPage(
            { kind: "read" },
            { localOwner: true, requestId: "tui-read", signal },
        );
        assert.deepEqual(
            tuiSnapshot.items.map((item) => item.id),
            ["opencode", "pi"],
        );
        await assert.rejects(
            () =>
                tuiPage(
                    { actionId: "install", itemId: "pi", kind: "action" },
                    { localOwner: false, requestId: "tui-action", signal },
                ),
            /local Control owner/u,
        );
    } finally {
        await deactivate();
    }
});

function extensionContext(options: {
    canonicalWorkspace?: string;
    events: string[];
    openedCtxIds?: Array<string | undefined>;
    registrations?: Array<{ binding: unknown; id: string; pointId: string }>;
    workerClosures?: Map<string, () => void>;
}): ExtensionContext {
    const assets = {
        async installBundle(sourcePath: string) {
            options.events.push(`assets.install:${sourcePath}`);
            return {
                directory: "/data/extensions/agent/bundles/sha256-test",
                generation: `sha256-${"a".repeat(64)}`,
            };
        },
        async installDirectory() {
            throw new Error("not used");
        },
        async listBundles() {
            return [];
        },
        async removeBundle(generation: string) {
            options.events.push(`assets.remove:${generation}`);
        },
        async resolveBundle(generation: string) {
            return {
                directory: `/data/extensions/agent/bundles/${generation}`,
                generation,
            };
        },
        async projectBundle() {
            throw new Error("not used");
        },
    };
    return {
        capabilities: {
            database: databaseFixture().capability,
            assets,
            processes: {
                async start() {
                    throw new Error("not used");
                },
            },
            workerDelegate: {
                async openSession(input) {
                    options.openedCtxIds?.push(input.ctxId);
                    options.events.push(
                        `worker.open:${input.instance ?? ""}:${input.workspace}:caller`,
                    );
                    const workspace = options.canonicalWorkspace ?? input.workspace;
                    let closed = false;
                    let resolveClosed!: () => void;
                    const closedPromise = new Promise<void>((resolve) => {
                        resolveClosed = resolve;
                    });
                    const instance = input.instance ?? "worker-a";
                    const closeSession = () => {
                        if (closed) return;
                        closed = true;
                        options.events.push(`worker.close:${workspace}`);
                        resolveClosed();
                    };
                    options.workerClosures?.set(instance, closeSession);
                    const session: ExtensionWorkerSession = {
                        closed: closedPromise,
                        environment: {
                            homeDirectory: "/home/dev",
                            platform: { arch: "x64", os: "linux" },
                        },
                        instance,
                        workspace,
                        async callTool(toolName, _input, callOptions = {}) {
                            options.events.push(
                                `worker.call:${toolName}:${callOptions.operationId ?? ""}:${workspace}`,
                            );
                            return { ok: true };
                        },
                        async close() {
                            closeSession();
                        },
                        listTools() {
                            return [
                                {
                                    description: "Read a file",
                                    inputSchema: { type: "object" },
                                    name: "file_read",
                                },
                            ];
                        },
                    };
                    return session;
                },
            },
        },
        generation: "0.1.0-test",
        id: "agent",
        logger: {
            debug() {},
            error() {},
            info() {},
            warn() {},
        },
        paths: {
            codeDirectory: "/code/extensions/agent",
            dataDirectory: "/data/extensions/agent",
            runtimeDirectory: "/runtime/extensions/agent",
            stateDirectory: "/state/extensions/agent",
        },
        register(point, id, binding) {
            options.registrations?.push({ binding, id, pointId: point.id });
        },
        version: "0.1.0",
    };
}

function providerFixture(starts: AgentProviderStartContext[], events: string[]): AgentProvider {
    let nextAgent = 0;
    return {
        id: "test",
        version: "1",
        async start(context) {
            starts.push(context);
            events.push(`provider.start:${context.agentId}:${context.runtime.agentDirectory}`);
            nextAgent += 1;
            return handleFixture(context.agentId, events, nextAgent);
        },
    };
}

function handleFixture(agentId: string, events: string[], _ordinal = 0): AgentProviderHandle {
    return {
        closed: neverClosed,
        async abort() {
            events.push("provider.abort");
        },
        async followUp(message) {
            events.push(`provider.followUp:${message}`);
        },
        async prompt(message) {
            events.push(`provider.prompt:${message}`);
        },
        async reload() {
            events.push("provider.reload");
        },
        async steer(message) {
            events.push(`provider.steer:${message}`);
        },
        async stop() {
            events.push(`provider.stop:${agentId}`);
        },
        async waitForIdle() {
            events.push("provider.wait");
        },
        web: { upstream: new URL("http://127.0.0.1:43123/") },
    };
}

function invocationContext(localOwner = true): CliNativeCommandInvocationContext {
    return {
        localOwner,
        requestId: "req-1",
        signal: new AbortController().signal,
    };
}

function providerCommandFixture(events: string[]): AgentProviderCommandPort {
    const record = {
        enabled: true,
        id: "pi",
        installedVersion: "0.1.3",
        name: "Pi",
        state: "ready" as const,
        version: "0.1.3",
    };
    return {
        async disable(id) {
            events.push(`provider.disable:${id}`);
            return { ...record, enabled: false, state: "disabled" };
        },
        async enable(id) {
            events.push(`provider.enable:${id}`);
            return record;
        },
        async getDefault() {
            return "pi";
        },
        async install(id) {
            events.push(`provider.install:${id}`);
            return record;
        },
        async list() {
            return [record];
        },
        async remove(id) {
            events.push(`provider.remove:${id}`);
            return { id, removed: true };
        },
        async setDefault(id) {
            events.push(`provider.default:${id}`);
            return id;
        },
        async update(id) {
            events.push(`provider.update:${id}`);
            return record;
        },
    };
}
