import { projectCapabilityObjectToCli } from "@portable-devshell/extension/capability";
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import test from "node:test";

import { parseExtensionManifest, type ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CliModelCommandInvocationContext,
    CliNativeCommandInvocationContext,
} from "@portable-devshell/extension/cli";
import type {
    CodeObjectAudience,
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

import { createTestTempDirectory } from "../../../../test/TestTempDirectory.ts";
import {
    createMcpCapabilityBinding,
    mcpCapability,
    mcpCapabilityDescriptor,
} from "../../src/builtin/McpCapability.ts";
import type { McpClientFactory, McpClientPort } from "../../src/builtin/McpClientRuntime.ts";
import { McpProfileStore } from "../../src/builtin/McpProfileStore.ts";
import {
    activate,
    contextEnvironmentRetired,
    deactivate,
    instanceGenerationRetired,
} from "../../src/builtin/index.ts";

const codeCtx = (overrides?: {
    audience?: CodeObjectAudience;
    ctxId?: string;
    instance?: string;
    localOwner?: boolean;
    signal?: AbortSignal;
}): CodeObjectInvocationContext =>
    Object.freeze({
        audience: overrides?.audience ?? "native",
        ...(overrides?.ctxId === undefined ? {} : { ctxId: overrides.ctxId }),
        ...(overrides?.instance === undefined ? {} : { instance: overrides.instance }),
        localOwner: overrides?.localOwner ?? true,
        parentCallId: "call-1",
        requestId: "req-1",
        signal: overrides?.signal ?? new AbortController().signal,
    });

const nativeCliCtx = (localOwner = true): CliNativeCommandInvocationContext => ({
    localOwner,
    requestId: "req-native",
    signal: new AbortController().signal,
});

const modelCliCtx = (): CliModelCommandInvocationContext => ({
    context: {
        async instanceReference() {
            return { current: true };
        },
    },
    instance: "local-test",
    requestId: "req-model",
    signal: new AbortController().signal,
    workspace: "/workspace",
});

interface FakeClientRecord {
    readonly calls: Array<{
        readonly input: Record<string, ExtensionJsonValue>;
        readonly name: string;
        readonly signal: AbortSignal;
    }>;
    closed: number;
    readonly connectSignal: AbortSignal;
    readonly id: number;
    listToolsCalls: number;
    readonly profileName: string;
}

const DEFAULT_TOOLS: ExtensionJsonValue = {
    tools: [
        {
            description: "List GitHub issues for a repository",
            inputSchema: {
                properties: {
                    owner: { type: "string" },
                    repo: { type: "string" },
                    state: { enum: ["open", "closed"], type: "string" },
                },
                required: ["owner", "repo"],
                type: "object",
            },
            name: "list_issues",
        },
        {
            description: "Create a pull request",
            inputSchema: {
                properties: { draft: { type: "boolean" }, title: { type: "string" } },
                required: ["title"],
                type: "object",
            },
            name: "create-pr",
        },
        {
            description: "Return server status",
            inputSchema: { properties: {}, type: "object" },
            name: "ping",
        },
    ],
};

function createFakeClientFactory(options?: {
    callDelayMs?: number;
    toolsPayload?: ExtensionJsonValue;
    unknownCall?: boolean;
}): {
    readonly clients: FakeClientRecord[];
    readonly factory: McpClientFactory;
} {
    const clients: FakeClientRecord[] = [];
    const toolsPayload = options?.toolsPayload ?? DEFAULT_TOOLS;
    const factory: McpClientFactory = {
        async connect(profile, connectSignal): Promise<McpClientPort> {
            const record: FakeClientRecord = {
                calls: [],
                closed: 0,
                connectSignal,
                id: clients.length + 1,
                listToolsCalls: 0,
                profileName: profile.name,
            };
            clients.push(record);
            return {
                async callTool(name, input, signal): Promise<ExtensionJsonValue> {
                    signal.throwIfAborted();
                    record.calls.push({ input, name, signal });
                    if (options?.callDelayMs !== undefined)
                        await new Promise((r) => setTimeout(r, options.callDelayMs));
                    if (options?.unknownCall && name === "call") {
                        return {
                            content: [{ text: "Unknown tool: call", type: "text" }],
                            isError: true,
                        };
                    }
                    return {
                        clientId: record.id,
                        content: [{ text: `${name}:${JSON.stringify(input)}`, type: "text" }],
                    };
                },
                async close() {
                    record.closed += 1;
                },
                async listTools(signal) {
                    signal.throwIfAborted();
                    record.listToolsCalls += 1;
                    return toolsPayload;
                },
            };
        },
    };
    return { clients, factory };
}

test("MCP manifest declares only unified capability.objects matching McpCapability descriptor", async () => {
    const raw = JSON.parse(
        await readFile(
            new URL("../../dist/builtin/devshell-extension.json", import.meta.url),
            "utf8",
        ),
    );
    const manifest = parseExtensionManifest(raw);
    assert.equal(manifest.id, "mcp");
    assert.equal(manifest.apiVersion, "6.0.0");
    assert.equal(manifest.activation, "lazy");
    assert.deepEqual(manifest.capabilities, []);
    assert.deepEqual(raw.hostDependencies, { "@modelcontextprotocol/client": "^2.0.0" });
    assert.deepEqual(Object.keys(manifest.extensions), ["capability.objects"]);
    assert.deepEqual(manifest.extensions["capability.objects"], [mcpCapabilityDescriptor]);
    assert.equal(mcpCapabilityDescriptor.scopeLevel, "instance");
    assert.equal(mcpCapabilityDescriptor.requiresWorkspace, false);
    assert.equal(mcpCapabilityDescriptor.callable, true);
    assert.deepEqual(
        mcpCapabilityDescriptor.methods.map((m) => m.name),
        ["list", "get", "add", "update", "remove", "tools", "call"],
    );
    for (const name of ["add", "update", "remove"]) {
        const method = mcpCapabilityDescriptor.methods.find((m) => m.name === name)!;
        assert.equal(method.visibility, "owner");
        assert.deepEqual(method.audiences, ["native"]);
    }
    for (const name of ["list", "get", "remove"]) {
        assert.equal(
            mcpCapabilityDescriptor.methods.find((m) => m.name === name)!.maintenanceWhenDisabled,
            true,
        );
    }
});

test("McpCapability CRUD, one-shot tools/call, and owner-only add/remove", async (t) => {
    const root = await createTestTempDirectory("mcp-cap-crud");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const { clients, factory } = createFakeClientFactory();
    const { binding } = createMcpCapabilityBinding({
        clients: factory,
        profiles: new McpProfileStore(root),
    });

    assert.deepEqual(await binding.invoke("list", {}, codeCtx()), []);
    assert.deepEqual(
        await binding.invoke("add", { name: "github", url: "https://example.com/mcp" }, codeCtx()),
        {
            name: "github",
            url: "https://example.com/mcp",
        },
    );
    assert.deepEqual(
        await binding.invoke("list", {}, codeCtx({ audience: "model", localOwner: false })),
        [{ name: "github", url: "https://example.com/mcp" }],
    );
    assert.deepEqual(
        await binding.invoke(
            "get",
            { name: "github" },
            codeCtx({ audience: "model", localOwner: false }),
        ),
        {
            name: "github",
            url: "https://example.com/mcp",
        },
    );
    await assert.rejects(
        async () => await binding.invoke("get", { name: "missing" }, codeCtx()),
        /does not exist/u,
    );
    await assert.rejects(
        async () =>
            await binding.invoke(
                "add",
                { name: "bad name", url: "https://example.com/mcp" },
                codeCtx(),
            ),
        /profile name/u,
    );

    for (const badCtx of [
        codeCtx({ audience: "model", localOwner: true }),
        codeCtx({ audience: "native", localOwner: false }),
    ]) {
        await assert.rejects(
            async () =>
                await binding.invoke("add", { name: "x", url: "https://example.com/x" }, badCtx),
            /native local owner/u,
        );
        await assert.rejects(
            async () => await binding.invoke("remove", { name: "github" }, badCtx),
            /native local owner/u,
        );
    }

    // One-shot tools and call connect per call and always close in finally
    const model = codeCtx({ audience: "model", localOwner: false });
    await binding.invoke("tools", { name: "github" }, model);
    const called = await binding.invoke(
        "call",
        { arguments: { owner: "octo", repo: "devshell" }, name: "github", tool: "list_issues" },
        model,
    );
    assert.equal(clients.length, 2);
    assert.equal(clients[0]!.listToolsCalls, 1);
    assert.equal(clients[0]!.closed, 1);
    assert.equal(clients[1]!.closed, 1);
    assert.equal(clients[1]!.calls.length, 1);
    assert.deepEqual(clients[1]!.calls[0]!.input, { owner: "octo", repo: "devshell" });
    assert.equal(clients[1]!.calls[0]!.name, "list_issues");
    assert.equal(clients[1]!.calls[0]!.signal, clients[1]!.connectSignal);
    assert.deepEqual(called, {
        clientId: 2,
        content: [{ text: 'list_issues:{"owner":"octo","repo":"devshell"}', type: "text" }],
    });

    // input alias works; combining arguments and input fails
    await binding.invoke(
        "call",
        { input: { title: "hi" }, name: "github", tool: "create-pr" },
        model,
    );
    assert.deepEqual(
        clients[2]!.calls.map(({ input, name }) => ({ input, name })),
        [{ input: { title: "hi" }, name: "create-pr" }],
    );
    await assert.rejects(
        async () =>
            await binding.invoke(
                "call",
                { arguments: {}, input: {}, name: "github", tool: "ping" },
                model,
            ),
        /cannot combine/u,
    );

    assert.deepEqual(await binding.invoke("remove", { name: "github" }, codeCtx()), {
        name: "github",
        url: "https://example.com/mcp",
    });
    assert.deepEqual(await binding.invoke("list", {}, codeCtx()), []);
});

test("Native and model CLI projections enforce owner-only mutations and parse positionals/JSON", async (t) => {
    const root = await createTestTempDirectory("mcp-cap-cli");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const { clients, factory } = createFakeClientFactory();
    const { binding } = createMcpCapabilityBinding({
        clients: factory,
        profiles: new McpProfileStore(root),
    });
    const nativeCli = projectCapabilityObjectToCli(mcpCapability.descriptor, binding, "native");
    const modelCli = projectCapabilityObjectToCli(mcpCapability.descriptor, binding, "model");

    assert.deepEqual(
        await nativeCli(["add", "demo", "https://example.com/mcp"], nativeCliCtx(true)),
        {
            kind: "json",
            value: { name: "demo", url: "https://example.com/mcp" },
        },
    );
    assert.deepEqual(await nativeCli(["list"], nativeCliCtx(false)), {
        kind: "json",
        value: [{ name: "demo", url: "https://example.com/mcp" }],
    });
    assert.deepEqual(await nativeCli(["get", "demo"], nativeCliCtx(false)), {
        kind: "json",
        value: { name: "demo", url: "https://example.com/mcp" },
    });
    assert.deepEqual(
        await nativeCli(
            ["call", "demo", "list_issues", '{"owner":"octo","repo":"devshell"}'],
            nativeCliCtx(true),
        ),
        {
            kind: "json",
            value: {
                clientId: 1,
                content: [{ text: 'list_issues:{"owner":"octo","repo":"devshell"}', type: "text" }],
            },
        },
    );
    assert.equal(clients[0]!.closed, 1);

    // Non-owner native CLI and model CLI cannot mutate profiles
    await assert.rejects(
        async () => await nativeCli(["remove", "demo"], nativeCliCtx(false)),
        /Owner authority/u,
    );
    await assert.rejects(
        async () => await modelCli(["remove", "demo"], modelCliCtx()),
        /Unknown mcp subcommand: remove/u,
    );
    await assert.rejects(
        async () => await modelCli(["add", "x", "https://example.com/x"], modelCliCtx()),
        /Unknown mcp subcommand: add/u,
    );

    // Model CLI can inspect and call tools
    assert.equal((await modelCli(["tools", "demo"], modelCliCtx())).kind, "json");
    assert.equal(clients[1]!.listToolsCalls, 1);
    assert.equal(clients[1]!.closed, 1);

    assert.deepEqual(await nativeCli(["remove", "demo"], nativeCliCtx(true)), {
        kind: "json",
        value: { name: "demo", url: "https://example.com/mcp" },
    });
});

test("Scoped handle reuses connection across concurrent calls, renders .d.ts help, handles reserved names, and closes cleanly", async (t) => {
    const root = await createTestTempDirectory("mcp-cap-handle");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const profiles = new McpProfileStore(root);
    await profiles.add({ name: "github", url: "https://example.com/mcp" });
    const { clients, factory } = createFakeClientFactory({ callDelayMs: 5, unknownCall: true });
    const { binding, closeAll } = createMcpCapabilityBinding({ clients: factory, profiles });

    await assert.rejects(
        async () => await binding.openHandle!("missing", codeCtx()),
        /does not exist/u,
    );
    const handleId = await binding.openHandle!("github", codeCtx());
    assert.equal(clients.length, 1);
    await assert.rejects(
        async () => await binding.invokeHandle!(handleId, "create-pr", null, codeCtx()),
        /must be a JSON object/u,
    );
    await assert.rejects(
        async () => await binding.invokeHandle!(handleId, "call", {}, codeCtx()),
        /no tool named "call"/u,
    );

    const [r1, r2, r3] = await Promise.all([
        binding.invokeHandle!(handleId, "list_issues", { owner: "a", repo: "b" }, codeCtx()),
        binding.invokeHandle!(handleId, "create-pr", { title: "Add handles" }, codeCtx()),
        binding.invokeHandle!(handleId, "ping", {}, codeCtx()),
        binding.invokeHandle!(handleId, "tools", {}, codeCtx()),
        binding.invokeHandle!(handleId, "listTools", {}, codeCtx()),
    ]);
    assert.equal(clients.length, 1);
    assert.equal(clients[0]!.listToolsCalls, 2);
    assert.deepEqual(
        [r1, r2, r3].map((r) => (r as { clientId: number }).clientId),
        [1, 1, 1],
    );

    const fullDts = (await binding.invokeHandle!(handleId, "help", {}, codeCtx())) as string;
    assert.match(fullDts, /MCP profile "github"/u);
    assert.match(
        fullDts,
        /list_issues\(input: \{ owner: string; repo: string; state\?: "open" \| "closed" \}\): Promise<McpToolResult>;/u,
    );
    assert.match(
        fullDts,
        /"create-pr"\(input: \{ draft\?: boolean; title: string \}\): Promise<McpToolResult>;/u,
    );
    assert.match(fullDts, /ping\(input\?: Record<string, unknown>\): Promise<McpToolResult>;/u);

    const byStr = (await binding.invokeHandle!(handleId, "help", "issue", codeCtx())) as string;
    assert.match(byStr, /list_issues\(/u);
    assert.doesNotMatch(byStr, /"create-pr"\(/u);

    const byObj = (await binding.invokeHandle!(
        handleId,
        "describe",
        { filter: "pull request" },
        codeCtx(),
    )) as string;
    assert.match(byObj, /"create-pr"\(/u);
    assert.doesNotMatch(byObj, /list_issues\(/u);

    await binding.closeHandle!(handleId);
    await binding.closeHandle!(handleId);
    assert.equal(clients[0]!.closed, 1);
    await assert.rejects(
        async () => await binding.invokeHandle!(handleId, "ping", {}, codeCtx()),
        /is not open/u,
    );

    // Object target { name } + closeAll() cleanup
    const hA = await binding.openHandle!({ name: "github" }, codeCtx());
    const hB = await binding.openHandle!("github", codeCtx());
    await closeAll();
    assert.equal(clients[1]!.closed, 1);
    assert.equal(clients[2]!.closed, 1);
    await assert.rejects(
        async () => await binding.invokeHandle!(hA, "ping", {}, codeCtx()),
        /is not open/u,
    );
    await assert.rejects(
        async () => await binding.invokeHandle!(hB, "ping", {}, codeCtx()),
        /is not open/u,
    );
});

test("MCP help directs reserved handle names to devshell.mcp.call", async (t) => {
    const root = await createTestTempDirectory("mcp-cap-reserved");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const profiles = new McpProfileStore(root);
    await profiles.add({ name: "ops", url: "https://example.com/mcp" });
    const names = ["help", "describe", "tools", "listTools", "then"];
    const { clients, factory } = createFakeClientFactory({
        toolsPayload: { tools: names.map((name) => ({ inputSchema: { type: "object" }, name })) },
    });
    const { binding, closeAll } = createMcpCapabilityBinding({ clients: factory, profiles });
    t.after(closeAll);

    const ctx = codeCtx({ audience: "model", localOwner: false });
    const id = await binding.openHandle!("ops", ctx);
    const help = String(await binding.invokeHandle!(id, "help", {}, ctx));
    for (const tool of names) {
        assert.ok(
            help.includes(`devshell.mcp.call({ name: "ops", tool: "${tool}", arguments: {} })`),
        );
        assert.ok(!help.includes(`${tool}(input`));
        await binding.invoke("call", { arguments: {}, name: "ops", tool }, ctx);
    }
    assert.deepEqual(
        clients.flatMap((c) => c.calls.map((call) => call.name)),
        names,
    );
});

test("MCP extension activate registers only capability.objects and deactivate cleans up", async (t) => {
    const root = await createTestTempDirectory("mcp-cap-activate");
    t.after(async () => {
        await deactivate();
        await rm(root, { force: true, recursive: true });
    });

    const registrations: Array<{
        readonly binding: unknown;
        readonly id: string;
        readonly pointId: string;
    }> = [];
    activate({
        paths: { cacheDirectory: root, dataDirectory: root, stateDirectory: root },
        register(point: { id: string }, id: string, binding: unknown) {
            registrations.push({ binding, id, pointId: point.id });
        },
        version: "0.1.0",
    } as unknown as Parameters<typeof activate>[0]);

    assert.deepEqual(
        registrations.map(({ id, pointId }) => ({ id, pointId })),
        [{ id: "mcp", pointId: "capability.objects" }],
    );
    const binding = registrations[0]!.binding as CodeObjectBinding;
    assert.equal(typeof binding.invoke, "function");
    assert.equal(typeof binding.openHandle, "function");
    assert.equal(typeof binding.invokeHandle, "function");
    assert.equal(typeof binding.closeHandle, "function");
    assert.deepEqual(await binding.invoke("list", {}, codeCtx()), []);
    await deactivate();
});

test("MCP capability retires context/instance handles and blocks native non-owner invocations", async (t) => {
    const root = await createTestTempDirectory("mcp-cap-retire");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const profiles = new McpProfileStore(root);
    await profiles.add({ name: "github", url: "https://example.com/mcp" });
    const { clients, factory } = createFakeClientFactory();
    const controller = createMcpCapabilityBinding({ clients: factory, profiles });
    t.after(async () => await controller.closeAll());

    const nonOwnerNative = codeCtx({ audience: "native", localOwner: false });
    await assert.rejects(
        () =>
            Promise.resolve(controller.binding.invoke("tools", { name: "github" }, nonOwnerNative)),
        /local owner authority/u,
    );
    await assert.rejects(
        () =>
            Promise.resolve(
                controller.binding.invoke(
                    "call",
                    { arguments: {}, name: "github", tool: "ping" },
                    nonOwnerNative,
                ),
            ),
        /local owner authority/u,
    );
    await assert.rejects(
        () => Promise.resolve(controller.binding.openHandle!("github", nonOwnerNative)),
        /local owner authority/u,
    );

    const h1 = await controller.binding.openHandle!(
        "github",
        codeCtx({ audience: "model", ctxId: "ctx-a", instance: "inst-1", localOwner: false }),
    );
    const h2 = await controller.binding.openHandle!(
        "github",
        codeCtx({ audience: "model", ctxId: "ctx-b", instance: "inst-1", localOwner: false }),
    );
    await assert.rejects(
        () => Promise.resolve(controller.binding.invokeHandle!(h1, "ping", {}, nonOwnerNative)),
        /local owner authority/u,
    );

    await controller.retireContext("inst-1", "ctx-a", "expired");
    assert.equal(clients[0]!.closed, 1);
    assert.equal(clients[1]!.closed, 0);
    await assert.rejects(
        () =>
            Promise.resolve(
                controller.binding.invokeHandle!(
                    h1,
                    "ping",
                    {},
                    codeCtx({
                        audience: "model",
                        ctxId: "ctx-a",
                        instance: "inst-1",
                        localOwner: false,
                    }),
                ),
            ),
        /is not open/u,
    );

    await controller.retireInstance("inst-1", "restarted");
    assert.equal(clients[1]!.closed, 1);
    await assert.rejects(
        () =>
            Promise.resolve(
                controller.binding.invokeHandle!(
                    h2,
                    "ping",
                    {},
                    codeCtx({
                        audience: "model",
                        ctxId: "ctx-b",
                        instance: "inst-1",
                        localOwner: false,
                    }),
                ),
            ),
        /is not open/u,
    );

    // Exported lifecycle hooks are callable cleanly even with no open handles
    await contextEnvironmentRetired({ ctxId: "ctx-a", instance: "inst-1", reason: "expired" });
    await instanceGenerationRetired({ instance: "inst-1" });
});

test("McpCapability supports profile update, optional headers/timeoutMs, and redacts header values for model callers", async (t) => {
    const root = await createTestTempDirectory("mcp-cap-update");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const { factory } = createFakeClientFactory();
    const { binding } = createMcpCapabilityBinding({
        clients: factory,
        profiles: new McpProfileStore(root),
    });

    const added = await binding.invoke(
        "add",
        {
            headers: { Authorization: "Bearer secret" },
            name: "ops",
            timeoutMs: 10_000,
            url: "https://example.com/mcp",
        },
        codeCtx(),
    );
    assert.deepEqual(added, {
        headers: { Authorization: "Bearer secret" },
        name: "ops",
        timeoutMs: 10_000,
        url: "https://example.com/mcp",
    });

    const modelCtx = codeCtx({ audience: "model", localOwner: false });
    assert.deepEqual(await binding.invoke("get", { name: "ops" }, modelCtx), {
        headers: { Authorization: "<redacted>" },
        name: "ops",
        timeoutMs: 10_000,
        url: "https://example.com/mcp",
    });
    await assert.rejects(
        async () => await binding.invoke("update", { name: "ops", timeoutMs: 2_000 }, modelCtx),
        /native local owner/u,
    );

    assert.deepEqual(
        await binding.invoke(
            "update",
            { headers: {}, name: "ops", timeoutMs: 2_000, url: "https://v2.example/mcp" },
            codeCtx(),
        ),
        { name: "ops", timeoutMs: 2_000, url: "https://v2.example/mcp" },
    );
});
