import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test from "node:test";

import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CodeObjectAudience,
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

import { createTestTempDirectory } from "../../../../test/TestTempDirectory.ts";
import type {
    McpClientFactory,
    McpClientPort,
} from "../../src/builtin/McpClientRuntime.ts";
import { createMcpCodeObject } from "../../src/builtin/McpCodeObject.ts";
import type { McpCommandRuntime } from "../../src/builtin/McpCommand.ts";
import { McpProfileStore } from "../../src/builtin/McpProfileStore.ts";
import { activate, deactivate } from "../../src/builtin/index.ts";

function codeContext(options?: {
    audience?: CodeObjectAudience;
    localOwner?: boolean;
    signal?: AbortSignal;
}): CodeObjectInvocationContext {
    return Object.freeze({
        audience: options?.audience ?? "native",
        localOwner: options?.localOwner ?? true,
        parentCallId: "call-1",
        requestId: "req-1",
        signal: options?.signal ?? new AbortController().signal,
    });
}

interface FakeClientRecord {
    readonly calls: Array<{
        readonly input: Record<string, ExtensionJsonValue>;
        readonly name: string;
    }>;
    closed: number;
    readonly id: number;
    listToolsCalls: number;
    readonly profileName: string;
}

function createFakeClientFactory(options?: {
    callDelayMs?: number;
    toolsPayload?: ExtensionJsonValue;
}): {
    readonly clients: FakeClientRecord[];
    readonly factory: McpClientFactory;
} {
    const clients: FakeClientRecord[] = [];
    const toolsPayload: ExtensionJsonValue = options?.toolsPayload ?? {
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
                    properties: {
                        draft: { type: "boolean" },
                        title: { type: "string" },
                    },
                    required: ["title"],
                    type: "object",
                },
                name: "create-pr",
            },
            {
                description: "Return server status",
                inputSchema: {
                    properties: {},
                    type: "object",
                },
                name: "ping",
            },
        ],
    };

    const factory: McpClientFactory = {
        async connect(profile, _signal): Promise<McpClientPort> {
            const record: FakeClientRecord = {
                calls: [],
                closed: 0,
                id: clients.length + 1,
                listToolsCalls: 0,
                profileName: profile.name,
            };
            clients.push(record);
            return {
                async callTool(name, input, signal) {
                    signal.throwIfAborted();
                    record.calls.push({ input, name });
                    if (options?.callDelayMs !== undefined) {
                        await new Promise((resolve) =>
                            setTimeout(resolve, options.callDelayMs),
                        );
                    }
                    return {
                        clientId: record.id,
                        content: [
                            {
                                text: `${name}:${JSON.stringify(input)}`,
                                type: "text",
                            },
                        ],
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

test("McpCodeObject supports list, get, add, remove and enforces native localOwner for mutations", async (t) => {
    const root = await createTestTempDirectory("mcp-code-crud");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const { factory } = createFakeClientFactory();
    const runtime: McpCommandRuntime = {
        clients: factory,
        profiles: new McpProfileStore(root),
    };
    const { binding } = createMcpCodeObject(runtime);

    assert.deepEqual(await binding.invoke("list", {}, codeContext()), []);

    assert.deepEqual(
        await binding.invoke(
            "add",
            { name: "github", url: "https://example.com/mcp" },
            codeContext({ audience: "native", localOwner: true }),
        ),
        { name: "github", url: "https://example.com/mcp" },
    );

    assert.deepEqual(
        await binding.invoke(
            "list",
            {},
            codeContext({ audience: "model", localOwner: false }),
        ),
        [{ name: "github", url: "https://example.com/mcp" }],
    );

    assert.deepEqual(
        await binding.invoke(
            "get",
            { name: "github" },
            codeContext({ audience: "model", localOwner: false }),
        ),
        { name: "github", url: "https://example.com/mcp" },
    );

    await assert.rejects(
        async () =>
            await binding.invoke("get", { name: "missing" }, codeContext()),
        /does not exist/u,
    );

    await assert.rejects(
        async () =>
            await binding.invoke(
                "add",
                { name: "other", url: "https://example.com/other" },
                codeContext({ audience: "model", localOwner: true }),
            ),
        /native local owner/u,
    );

    await assert.rejects(
        async () =>
            await binding.invoke(
                "add",
                { name: "other", url: "https://example.com/other" },
                codeContext({ audience: "native", localOwner: false }),
            ),
        /native local owner/u,
    );

    await assert.rejects(
        async () =>
            await binding.invoke(
                "remove",
                { name: "github" },
                codeContext({ audience: "model", localOwner: false }),
            ),
        /native local owner/u,
    );

    await assert.rejects(
        async () =>
            await binding.invoke(
                "remove",
                { name: "github" },
                codeContext({ audience: "native", localOwner: false }),
            ),
        /native local owner/u,
    );

    await assert.rejects(
        async () =>
            await binding.invoke(
                "add",
                { name: "bad name", url: "https://example.com/mcp" },
                codeContext({ audience: "native", localOwner: true }),
            ),
        /profile name/u,
    );

    assert.deepEqual(
        await binding.invoke(
            "remove",
            { name: "github" },
            codeContext({ audience: "native", localOwner: true }),
        ),
        { name: "github", url: "https://example.com/mcp" },
    );
    assert.deepEqual(await binding.invoke("list", {}, codeContext()), []);
});

test("McpCodeObject one-shot tools and call connect per call and always close in finally", async (t) => {
    const root = await createTestTempDirectory("mcp-code-oneshot");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const profiles = new McpProfileStore(root);
    await profiles.add({ name: "github", url: "https://example.com/mcp" });
    const { clients, factory } = createFakeClientFactory();
    const { binding } = createMcpCodeObject({ clients: factory, profiles });

    const listed = await binding.invoke(
        "tools",
        { name: "github" },
        codeContext({ audience: "model", localOwner: false }),
    );
    assert.equal(clients.length, 1);
    assert.equal(clients[0]!.listToolsCalls, 1);
    assert.equal(clients[0]!.closed, 1);
    assert.ok(typeof listed === "object" && listed !== null);

    const called = await binding.invoke(
        "call",
        {
            arguments: { owner: "octo", repo: "devshell" },
            name: "github",
            tool: "list_issues",
        },
        codeContext({ audience: "model", localOwner: false }),
    );
    assert.equal(clients.length, 2);
    assert.equal(clients[1]!.calls.length, 1);
    assert.deepEqual(clients[1]!.calls[0], {
        input: { owner: "octo", repo: "devshell" },
        name: "list_issues",
    });
    assert.equal(clients[1]!.closed, 1);
    assert.deepEqual(called, {
        clientId: 2,
        content: [
            {
                text: 'list_issues:{"owner":"octo","repo":"devshell"}',
                type: "text",
            },
        ],
    });
});

test("McpCodeObject scoped handle connects once, reuses connection across concurrent calls, emits .d.ts help, and closes cleanly", async (t) => {
    const root = await createTestTempDirectory("mcp-code-handle");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const profiles = new McpProfileStore(root);
    await profiles.add({ name: "github", url: "https://example.com/mcp" });
    const { clients, factory } = createFakeClientFactory({ callDelayMs: 10 });
    const { binding, closeAll } = createMcpCodeObject({
        clients: factory,
        profiles,
    });

    assert.ok(binding.openHandle);
    assert.ok(binding.invokeHandle);
    assert.ok(binding.closeHandle);

    await assert.rejects(
        async () => await binding.openHandle!("missing", codeContext()),
        /does not exist/u,
    );

    const handleId = await binding.openHandle("github", codeContext());
    assert.equal(clients.length, 1);
    assert.equal(clients[0]!.closed, 0);

    await assert.rejects(
        async () => await binding.invokeHandle!(handleId, "create-pr", null, codeContext()),
        /must be a JSON object/u,
    );
    assert.deepEqual(clients[0]!.calls, []);

    // Concurrent calls on the same handle share the exact same McpClientPort connection
    const [first, second, third, listed] = await Promise.all([
        binding.invokeHandle(
            handleId,
            "list_issues",
            { owner: "a", repo: "b" },
            codeContext(),
        ),
        binding.invokeHandle(
            handleId,
            "create-pr",
            { title: "Add handles" },
            codeContext(),
        ),
        binding.invokeHandle(handleId, "ping", {}, codeContext()),
        binding.invokeHandle(handleId, "tools", {}, codeContext()),
    ]);
    assert.equal(clients.length, 1);
    assert.equal(clients[0]!.calls.length, 3);
    assert.equal(clients[0]!.listToolsCalls, 1);
    assert.equal((first as { clientId: number }).clientId, 1);
    assert.equal((second as { clientId: number }).clientId, 1);
    assert.equal((third as { clientId: number }).clientId, 1);
    assert.ok(typeof listed === "object" && listed !== null);

    // listTools alias also reuses the handle
    await binding.invokeHandle(handleId, "listTools", {}, codeContext());
    assert.equal(clients[0]!.listToolsCalls, 2);

    // help / describe emit compact .d.ts with optional filtering
    const fullDts = (await binding.invokeHandle(
        handleId,
        "help",
        {},
        codeContext(),
    )) as string;
    assert.equal(typeof fullDts, "string");
    assert.match(fullDts, /MCP profile "github"/u);
    assert.match(
        fullDts,
        /list_issues\(input: \{ owner: string; repo: string; state\?: "open" \| "closed" \}\): Promise<McpToolResult>;/u,
    );
    assert.match(
        fullDts,
        /"create-pr"\(input: \{ draft\?: boolean; title: string \}\): Promise<McpToolResult>;/u,
    );
    assert.match(
        fullDts,
        /ping\(input\?: Record<string, unknown>\): Promise<McpToolResult>;/u,
    );

    const filteredStringDts = (await binding.invokeHandle(
        handleId,
        "help",
        "issue",
        codeContext(),
    )) as string;
    assert.match(filteredStringDts, /list_issues\(/u);
    assert.doesNotMatch(filteredStringDts, /"create-pr"\(/u);

    const filteredObjectDts = (await binding.invokeHandle(
        handleId,
        "describe",
        { filter: "pull request" },
        codeContext(),
    )) as string;
    assert.match(filteredObjectDts, /"create-pr"\(/u);
    assert.doesNotMatch(filteredObjectDts, /list_issues\(/u);

    // Still only 1 connection created
    assert.equal(clients.length, 1);
    assert.equal(clients[0]!.closed, 0);

    // closeHandle closes client and prevents subsequent invocations
    await binding.closeHandle(handleId);
    assert.equal(clients[0]!.closed, 1);
    // Idempotent second close
    await binding.closeHandle(handleId);
    assert.equal(clients[0]!.closed, 1);
    await assert.rejects(
        async () =>
            await binding.invokeHandle!(handleId, "ping", {}, codeContext()),
        /is not open/u,
    );

    // Object target { name } + closeAll() cleanup
    const handleA = await binding.openHandle({ name: "github" }, codeContext());
    const handleB = await binding.openHandle("github", codeContext());
    assert.equal(clients.length, 3);
    assert.equal(clients[1]!.closed, 0);
    assert.equal(clients[2]!.closed, 0);

    await closeAll();
    assert.equal(clients[1]!.closed, 1);
    assert.equal(clients[2]!.closed, 1);
    await assert.rejects(
        async () =>
            await binding.invokeHandle!(handleA, "ping", {}, codeContext()),
        /is not open/u,
    );
    await assert.rejects(
        async () =>
            await binding.invokeHandle!(handleB, "ping", {}, codeContext()),
        /is not open/u,
    );
});

test("MCP extension activate registers code.objects alongside native and model CLI commands and deactivate succeeds", async (t) => {
    const root = await createTestTempDirectory("mcp-activate");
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
        paths: {
            cacheDirectory: root,
            dataDirectory: root,
            stateDirectory: root,
        },
        register(point: { id: string }, id: string, binding: unknown) {
            registrations.push({ binding, id, pointId: point.id });
        },
        version: "0.1.0",
    } as unknown as Parameters<typeof activate>[0]);

    assert.deepEqual(
        registrations.map(({ id, pointId }) => ({ id, pointId })),
        [
            { id: "mcp", pointId: "cli.native-commands" },
            { id: "mcp", pointId: "cli.model-commands" },
            { id: "mcp", pointId: "code.objects" },
        ],
    );

    const codeBinding = registrations[2]!.binding as CodeObjectBinding;
    assert.equal(typeof codeBinding.invoke, "function");
    assert.equal(typeof codeBinding.openHandle, "function");
    assert.equal(typeof codeBinding.invokeHandle, "function");
    assert.equal(typeof codeBinding.closeHandle, "function");
    assert.deepEqual(await codeBinding.invoke("list", {}, codeContext()), []);

    await deactivate();
});

test("MCP help directs reserved handle names to the explicit remote tool call", async (t) => {
    const root = await createTestTempDirectory("mcp-reserved");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const profiles = new McpProfileStore(root);
    await profiles.add({ name: "ops", url: "https://example.com/mcp" });
    const names = ["help", "describe", "tools", "listTools", "then"];
    const { factory, clients } = createFakeClientFactory({
        toolsPayload: { tools: names.map((name) => ({ name, inputSchema: { type: "object" } })) },
    });
    const { binding, closeAll } = createMcpCodeObject({ clients: factory, profiles });
    t.after(closeAll);
    const ctx = codeContext({ audience: "model", localOwner: false });
    const id = await binding.openHandle!("ops", ctx);
    const help = await binding.invokeHandle!(id, "help", {}, ctx);
    assert.equal(typeof help, "string");
    for (const tool of names) {
        assert.ok(String(help).includes(`devshell.mcp.call({ name: "ops", tool: "${tool}", arguments: {} })`));
        assert.ok(!String(help).includes(`${tool}(input`));
        await binding.invoke("call", { name: "ops", tool, arguments: {} }, ctx);
    }
    assert.deepEqual(clients.flatMap((client) => client.calls.map((call) => call.name)), names);
});
