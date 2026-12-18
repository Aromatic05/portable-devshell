import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { Client, InMemoryTransport, type ListRootsResult } from "@modelcontextprotocol/client";
import { AgentTaskHandleRegistry, type JsonValue } from "@portable-devshell/shared";

import {
    ExplicitMcpClient,
    ExplicitMcpShim,
    UpstreamMcpRpcError,
    extractContextIdFromToolResult,
    parseMcpBridgeCliArgs,
    resolveWorkspaceFromMcpRoots,
    startExplicitMcpShimHttp,
    type ExplicitMcpClientLike,
    type UpstreamMcpCallResult,
    type UpstreamMcpTool,
} from "../../src/provider/mcp/index.ts";

function fakeUpstreamTools(): UpstreamMcpTool[] {
    return [
        {
            description: "Initialize context",
            inputSchema: {
                properties: {
                    ctxId: { type: "string" },
                    workspace: { type: "string" },
                },
                required: ["workspace"],
                type: "object",
            },
            name: "environ_info",
        },
        {
            description: "Attach or mask remote instances",
            inputSchema: {
                properties: {
                    command: { type: "string" },
                    ctxId: { type: "string" },
                    handle: { type: "string" },
                },
                required: ["command", "ctxId"],
                type: "object",
            },
            name: "environ_remote",
        },
        {
            description: "Run bash command",
            inputSchema: {
                properties: {
                    command: { type: "string" },
                    ctxId: { type: "string" },
                    instance: { type: "string" },
                },
                required: ["command", "ctxId"],
                type: "object",
            },
            name: "bash_run",
        },
        {
            description: "Read files",
            inputSchema: {
                properties: {
                    ctxId: { type: "string" },
                    files: { type: "array" },
                    instance: { type: "string" },
                },
                required: ["ctxId", "files"],
                type: "object",
            },
            name: "file_read",
        },
        {
            description: "Edit files",
            inputSchema: {
                properties: {
                    changes: { type: "string" },
                    ctxId: { type: "string" },
                    instance: { type: "string" },
                    resultDetail: { type: "string" },
                },
                required: ["changes", "ctxId"],
                type: "object",
            },
            name: "file_edit",
        },
        {
            description: "Poll or send input to task",
            inputSchema: {
                properties: {
                    ctxId: { type: "string" },
                    cursor: { type: "string" },
                    instance: { type: "string" },
                    task: { type: "string" },
                },
                required: ["ctxId", "task"],
                type: "object",
            },
            name: "task_input",
        },
        {
            description: "Run QuickJS Code Mode",
            inputSchema: {
                properties: {
                    ctxId: { type: "string" },
                    describe: { type: "string" },
                    source: { type: "string" },
                },
                required: ["ctxId"],
                type: "object",
            },
            name: "code_eval",
        },
        {
            description: "View image artifact",
            inputSchema: {
                properties: { ctxId: { type: "string" }, path: { type: "string" } },
                required: ["ctxId", "path"],
                type: "object",
            },
            name: "artifact_viewImage",
        },
    ];
}

test("ExplicitMcpShim initializes ctxId silently, hides environ_info/ctxId, and toggles code_eval & remote", async () => {
    const calls: Array<{ args: Record<string, JsonValue>; name: string }> = [];
    const client: ExplicitMcpClientLike = {
        async initialize() {},
        async listTools() {
            return fakeUpstreamTools();
        },
        async callTool(name, args) {
            calls.push({ args, name });
            if (name === "environ_info") {
                return {
                    content: [{ text: "ctxId=ctx-alpha", type: "text" }],
                };
            }
            return {
                content: [{ text: `ran:${name}:${String(args.ctxId)}`, type: "text" }],
            };
        },
    };

    const localShim = await ExplicitMcpShim.create({
        client,
        codeMode: false,
        remoteManagement: false,
        workspace: "/work/local",
    });
    assert.equal(localShim.ctxId, "ctx-alpha");
    assert.deepEqual(
        (await localShim.listProjectedTools()).map((tool) => tool.name),
        ["bash_run", "file_read", "file_edit", "task_input"],
    );
    const localBashProps = (await localShim.listProjectedTools())[0]!.inputSchema as {
        properties?: Record<string, unknown>;
        required?: string[];
    };
    assert.equal(localBashProps.properties?.ctxId, undefined);
    assert.equal(localBashProps.properties?.instance, undefined);
    assert.deepEqual(localBashProps.required, ["command"]);

    const bashResult = await localShim.callProjectedTool("bash_run", {
        command: "pwd",
        ctxId: "spoofed",
        instance: "ignored-in-local-mode",
    });
    assert.equal(bashResult.content[0]?.text, "ran:bash_run:ctx-alpha");
    assert.deepEqual(calls.at(-1), {
        args: { command: "pwd", ctxId: "ctx-alpha" },
        name: "bash_run",
    });

    await assert.rejects(
        () => localShim.callProjectedTool("code_eval", { source: "1+1" }),
        /Unknown tool: code_eval/u,
    );

    const fullShim = await ExplicitMcpShim.create({
        client,
        workspace: "/work/local",
    });
    assert.equal(fullShim.codeMode, true);
    assert.equal(fullShim.remoteManagement, true);
    assert.deepEqual(
        (await fullShim.listProjectedTools()).map((tool) => tool.name),
        ["bash_run", "file_read", "file_edit", "task_input", "code_eval"],
    );
    const fullBashProps = (
        (await fullShim.listProjectedTools()).find((t) => t.name === "bash_run")!.inputSchema as {
            properties?: Record<string, unknown>;
        }
    ).properties!;
    assert.ok(fullBashProps.instance !== undefined);
    assert.equal(fullBashProps.ctxId, undefined);
    const fullCodeProps = (
        (await fullShim.listProjectedTools()).find((t) => t.name === "code_eval")!.inputSchema as {
            properties?: Record<string, unknown>;
        }
    ).properties!;
    assert.equal(fullCodeProps.instance, undefined);

    await fullShim.callProjectedTool("bash_run", {
        command: "hostname",
        instance: "remote-1",
    });
    assert.deepEqual(calls.at(-1), {
        args: { command: "hostname", ctxId: "ctx-alpha", instance: "remote-1" },
        name: "bash_run",
    });

    await fullShim.callProjectedTool("code_eval", {
        instance: "ignored-on-code-eval",
        source: "1 + 1",
    });
    assert.deepEqual(calls.at(-1), {
        args: { ctxId: "ctx-alpha", source: "1 + 1" },
        name: "code_eval",
    });
});

test("ExplicitMcpShim auto-renews expired ctxId once and serves MCP over HTTP", async () => {
    let contextSeq = 0;
    const calls: Array<{ args: Record<string, JsonValue>; name: string }> = [];
    const client: ExplicitMcpClientLike = {
        async initialize() {},
        async listTools() {
            return fakeUpstreamTools();
        },
        async callTool(name, args) {
            calls.push({ args, name });
            if (name === "environ_info") {
                contextSeq += 1;
                return {
                    content: [{ text: `ctxId=ctx-${contextSeq}`, type: "text" }],
                };
            }
            if (args.ctxId === "ctx-1") {
                throw new UpstreamMcpRpcError(-32602, "Context expired", {
                    code: "mcp.contextExpired",
                });
            }
            return {
                content: [{ text: `ok:${String(args.ctxId)}`, type: "text" }],
            };
        },
    };

    const shim = await ExplicitMcpShim.create({
        client,
        codeMode: true,
        workspace: "/work/renew",
    });
    const http = await startExplicitMcpShimHttp(shim);
    try {
        const downstream = new ExplicitMcpClient({ url: http.url });
        const listed = await downstream.listTools();
        assert.deepEqual(
            listed.map((tool) => tool.name),
            ["bash_run", "file_read", "file_edit", "task_input", "code_eval"],
        );
        assert.ok(
            listed.every(
                (tool) => !("outputSchema" in (tool as unknown as Record<string, unknown>)),
            ),
        );

        const called = await downstream.callTool("code_eval", {
            source: "1+1",
        });
        assert.equal(called.content[0]?.text, "ok:ctx-2");
        assert.equal(called.structuredContent, undefined);
        assert.equal(shim.ctxId, "ctx-2");
    } finally {
        await http.close();
    }
});

test("extractContextIdFromToolResult handles lightweight text and JSON formats, and CLI parses flags", () => {
    const textResult: UpstreamMcpCallResult = {
        content: [{ text: "comment:\nready\nctxId=ctx_light_1", type: "text" }],
    };
    assert.equal(extractContextIdFromToolResult(textResult), "ctx_light_1");

    const jsonResult: UpstreamMcpCallResult = {
        content: [{ text: '{"ctxId":"ctx_json_2"}', type: "text" }],
    };
    assert.equal(extractContextIdFromToolResult(jsonResult), "ctx_json_2");

    const parsed = parseMcpBridgeCliArgs([
        "--transport",
        "http",
        "--control-url",
        "https://remote.example/control",
        "--control-token",
        "secret-tok",
        "--target",
        "prod:/srv/app",
        "--code-mode",
        "--remote",
        "--port",
        "9090",
    ]);
    assert.equal(parsed.transport, "http");
    assert.equal(parsed.controlUrl, "https://remote.example/control");
    assert.equal(parsed.controlToken, "secret-tok");
    assert.equal(parsed.target, "prod:/srv/app");
    assert.equal(parsed.codeMode, true);
    assert.equal(parsed.remoteManagement, true);
    assert.equal(parsed.port, 9090);

    assert.throws(
        () => parseMcpBridgeCliArgs(["--url", "https://remote.example/prod/mcp/explicit"]),
        /--url has been removed/u,
    );
});

test("ExplicitMcpShim projects short task handles with remote auto-routing and sets file_edit diff detail", async () => {
    const calls: Array<{ args: Record<string, JsonValue>; name: string }> = [];
    const taskHandles = new AgentTaskHandleRegistry();
    const handle = taskHandles.register("proc-remote-9", "cur-1", true, "prod-b");
    assert.equal(handle.id, 1);

    const client: ExplicitMcpClientLike = {
        async initialize() {},
        async listTools() {
            return fakeUpstreamTools();
        },
        async callTool(name, args) {
            calls.push({ args, name });
            if (name === "environ_info") {
                return { content: [{ text: "ctxId=ctx-shim", type: "text" }] };
            }
            return { content: [{ text: "ok", type: "text" }] };
        },
    };

    const shim = await ExplicitMcpShim.create({
        client,
        instance: "local",
        taskHandles,
        workspace: "/work/local",
    });

    const taskInputSchema = (
        (await shim.listProjectedTools()).find((tool) => tool.name === "task_input")!
            .inputSchema as { properties?: Record<string, { type?: string }> }
    ).properties!;
    assert.equal(taskInputSchema.task?.type, "integer");

    // Polling short handle 1 without specifying instance auto-routes to prod-b with default cursor
    await shim.callProjectedTool("task_input", { task: 1 });
    assert.deepEqual(calls.at(-1), {
        args: {
            ctxId: "ctx-shim",
            cursor: "cur-1",
            instance: "prod-b",
            task: "proc-remote-9",
        },
        name: "task_input",
    });

    // file_edit injects resultDetail: "diff" just like Pi / OpenCode
    await shim.callProjectedTool("file_edit", {
        changes: "*** Begin Patch\n*** End Patch",
        instance: "prod-b",
    });
    assert.deepEqual(calls.at(-1), {
        args: {
            changes: "*** Begin Patch\n*** End Patch",
            ctxId: "ctx-shim",
            instance: "prod-b",
            resultDetail: "diff",
        },
        name: "file_edit",
    });
});

test("ExplicitMcpShim.createForClient preserves upstream _meta inputHints on projected tool schemas", async () => {
    const client: ExplicitMcpClientLike = {
        async initialize() {},
        async listTools() {
            return [
                ...fakeUpstreamTools().filter((tool) => tool.name !== "file_read"),
                {
                    _meta: {
                        devshell: {
                            mcp: {
                                inputHints: {
                                    customFlag: "Hint propagated from upstream _meta.",
                                },
                            },
                        },
                    },
                    description: "Read files",
                    inputSchema: {
                        properties: {
                            ctxId: { type: "string" },
                            customFlag: { type: "boolean" },
                            files: { type: "array" },
                            instance: { type: "string" },
                        },
                        required: ["ctxId", "files"],
                        type: "object",
                    },
                    name: "file_read",
                },
            ];
        },
        async callTool(name) {
            if (name === "environ_info") {
                return { content: [{ text: "ctxId=ctx-meta", type: "text" }] };
            }
            return { content: [{ text: "ok", type: "text" }] };
        },
    };

    const shim = await ExplicitMcpShim.createForClient(client, {
        workspace: "/work/meta",
    });
    const fileRead = (await shim.listProjectedTools()).find((tool) => tool.name === "file_read");
    assert.notEqual(fileRead, undefined);
    const props = (
        fileRead!.inputSchema as {
            properties?: Record<string, { description?: string }>;
        }
    ).properties!;
    assert.equal(props.customFlag?.description, "Hint propagated from upstream _meta.");
});

test("ExplicitMcpShim HTTP transport rejects spoofed Host/Origin headers and handles IPv6 loopback", async () => {
    const { request } = await import("node:http");
    const client: ExplicitMcpClientLike = {
        async initialize() {},
        async listTools() {
            return [];
        },
        async callTool(name) {
            if (name === "environ_info") {
                return { content: [{ text: "ctxId=ctx-http", type: "text" }] };
            }
            return { content: [{ text: "ok", type: "text" }] };
        },
    };
    const shim = await ExplicitMcpShim.createForClient(client, {
        workspace: "/work/http",
    });
    const handle = await startExplicitMcpShimHttp(shim, {
        host: "127.0.0.1",
        port: 0,
    });
    try {
        const send = (headers: Record<string, string>) =>
            new Promise<number>((resolve, reject) => {
                const req = request(
                    {
                        headers,
                        host: "127.0.0.1",
                        method: "POST",
                        path: "/mcp",
                        port: handle.port,
                    },
                    (res) => {
                        res.resume();
                        resolve(res.statusCode ?? 0);
                    },
                );
                req.on("error", reject);
                req.end("{}");
            });

        assert.equal(await send({ host: "evil.example" }), 403);
        assert.equal(
            await send({
                host: `127.0.0.1:${handle.port}`,
                origin: "https://evil.example",
            }),
            403,
        );
    } finally {
        await handle.close();
    }

    // Verify IPv6 loopback bind does not crash URL parsing.
    let ipv6Handle: Awaited<ReturnType<typeof startExplicitMcpShimHttp>> | undefined;
    try {
        ipv6Handle = await startExplicitMcpShimHttp(shim, {
            host: "::1",
            port: 0,
        });
        const status = await new Promise<number>((resolve, reject) => {
            const req = request(
                {
                    host: "::1",
                    method: "GET",
                    path: "/not-found",
                    port: ipv6Handle!.port,
                },
                (res) => {
                    res.resume();
                    resolve(res.statusCode ?? 0);
                },
            );
            req.on("error", reject);
            req.end();
        });
        assert.equal(status, 404);
    } catch (error) {
        // Skip IPv6 assertion only if host lacks IPv6 loopback.
        if (!(error instanceof Error && /EADDRNOTAVAIL|EAFNOSUPPORT/u.test(error.message))) {
            throw error;
        }
    } finally {
        await ipv6Handle?.close();
    }
});

test("resolveWorkspaceFromMcpRoots extracts first valid file:// path and ignores invalid entries", () => {
    assert.equal(
        resolveWorkspaceFromMcpRoots([
            { uri: "https://example.com/repo" },
            { uri: "file:///tmp/project-alpha" },
            { uri: "file:///tmp/project-beta" },
        ]),
        "/tmp/project-alpha",
    );
    assert.equal(resolveWorkspaceFromMcpRoots([{ uri: "http://localhost:3000" }]), undefined);
});

test("ExplicitMcpShim rebinds workspace from MCP roots when implicit, but preserves explicit workspace", async () => {
    const boundWorkspaces: string[] = [];
    let ctxCounter = 0;
    const makeClient = (): ExplicitMcpClientLike => ({
        async initialize() {},
        async listTools() {
            return fakeUpstreamTools();
        },
        async callTool(name, args) {
            if (name === "environ_info") {
                ctxCounter += 1;
                boundWorkspaces.push(String(args.workspace));
                return {
                    content: [{ text: `ctxId=ctx-${ctxCounter}`, type: "text" }],
                };
            }
            return { content: [{ text: `called:${String(args.ctxId)}`, type: "text" }] };
        },
    });

    // 1. Implicit workspace (only cwd fallback) -> syncWorkspaceFromRoots rebinds workspace & ctxId
    const implicitShim = await ExplicitMcpShim.createForClient(makeClient(), {
        cwd: "/tmp/initial-cwd",
    });
    assert.equal(implicitShim.workspaceExplicit, false);
    assert.equal(implicitShim.workspace, "/tmp/initial-cwd");
    assert.equal(implicitShim.ctxId, "ctx-1");

    const rebound = await implicitShim.syncWorkspaceFromRoots([
        { name: "proj", uri: "file:///tmp/from-mcp-roots" },
    ]);
    assert.equal(rebound, true);
    assert.equal(implicitShim.workspace, "/tmp/from-mcp-roots");
    assert.equal(implicitShim.ctxId, "ctx-2");
    assert.deepEqual(boundWorkspaces, ["/tmp/initial-cwd", "/tmp/from-mcp-roots"]);

    // Same root again is a no-op
    const noop = await implicitShim.syncWorkspaceFromRoots([{ uri: "file:///tmp/from-mcp-roots" }]);
    assert.equal(noop, false);
    assert.equal(implicitShim.ctxId, "ctx-2");

    // 2. Explicit workspace -> never overridden by roots/list
    const explicitShim = await ExplicitMcpShim.createForClient(makeClient(), {
        workspace: "/tmp/explicit-workspace",
    });
    assert.equal(explicitShim.workspaceExplicit, true);
    const ignored = await explicitShim.syncWorkspaceFromRoots([{ uri: "file:///tmp/other-root" }]);
    assert.equal(ignored, false);
    assert.equal(explicitShim.workspace, "/tmp/explicit-workspace");
});

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

test(
    "ExplicitMcpShim waits for the latest roots without waiting for obsolete fetches",
    { timeout: 5000 },
    async (t) => {
        const rootRequest = () => ({
            received: deferred<void>(),
            reply: deferred<ListRootsResult>(),
        });
        const initial = rootRequest();
        const middle = rootRequest();
        const latest = rootRequest();
        const rootsRequests = [initial, middle, latest];
        const rebindStarted = deferred<void>();
        const releaseRebind = deferred<void>();
        const toolContexts: string[] = [];
        const taskHandles = new AgentTaskHandleRegistry();
        const shim = await ExplicitMcpShim.createForClient(
            {
                async initialize() {},
                async listTools() {
                    return fakeUpstreamTools();
                },
                async callTool(name, args) {
                    if (name === "environ_info") {
                        const workspace = String(args.workspace);
                        if (workspace === "/tmp/middle-root") {
                            rebindStarted.resolve();
                            await releaseRebind.promise;
                        }
                        return { content: [{ text: `ctxId=${workspace}`, type: "text" }] };
                    }
                    toolContexts.push(String(args.ctxId));
                    return { content: [{ text: String(args.ctxId), type: "text" }] };
                },
            },
            { cwd: "/tmp/initial-cwd", environment: {}, taskHandles },
        );
        taskHandles.register("proc-keep", "cur-1", true, "local");

        const server = shim.createDownstreamServer();
        const client = new Client(
            { name: "roots-test", version: "1" },
            {
                capabilities: { roots: { listChanged: true } },
            },
        );
        client.setRequestHandler("roots/list", async () => {
            const next = rootsRequests.shift();
            assert.ok(next, "unexpected roots/list request");
            next.received.resolve();
            return await next.reply.promise;
        });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const pendingTools: ReturnType<typeof client.callTool>[] = [];
        t.after(async () => {
            const settledTools = Promise.allSettled(pendingTools);
            await client.close();
            releaseRebind.resolve();
            for (const entry of [initial, middle, latest]) entry.reply.resolve({ roots: [] });
            await settledTools;
            await shim.close();
        });
        await server.connect(serverTransport);
        await client.connect(clientTransport);

        await initial.received.promise;
        const callTool = () => {
            const call = client.callTool({ name: "bash_run", arguments: { command: "pwd" } });
            pendingTools.push(call);
            return call;
        };
        const alreadyWaiting = callTool();
        // Drain the in-memory dispatch before sending a roots notification.
        await setImmediate();
        assert.deepEqual(toolContexts, []);

        await client.sendRootsListChanged();
        await middle.received.promise;
        middle.reply.resolve({ roots: [{ uri: "file:///tmp/middle-root" }] });
        await rebindStarted.promise;
        await client.sendRootsListChanged();
        await latest.received.promise;

        // The obsolete upstream call returns despite cancellation. It must not
        // publish a workspace, context, or handle reset while latest is unanswered.
        releaseRebind.resolve();
        await setImmediate();
        assert.equal(shim.workspace, "/tmp/initial-cwd");
        assert.equal(shim.ctxId, "/tmp/initial-cwd");
        assert.notEqual(taskHandles.getById(1), undefined);
        assert.deepEqual(toolContexts, []);

        const later = callTool();
        await setImmediate();
        assert.deepEqual(toolContexts, []);
        latest.reply.resolve({ roots: [{ uri: "file:///tmp/final-root" }] });
        const results = await Promise.all([alreadyWaiting, later]);
        for (const result of results) {
            assert.equal(result.isError, false);
            assert.deepEqual(result.content, [{ text: "/tmp/final-root", type: "text" }]);
        }
        assert.deepEqual(toolContexts, ["/tmp/final-root", "/tmp/final-root"]);
        assert.equal(shim.workspace, "/tmp/final-root");
        assert.equal(shim.ctxId, "/tmp/final-root");
        assert.equal(taskHandles.getById(1), undefined);
    },
);

test("ExplicitMcpShim serializes concurrent root rebinds and keeps previous state on rebind failure", async () => {
    let ctxCounter = 0;
    let releaseFirstRebind: (() => void) | undefined;
    const firstRebindStarted = new Promise<void>((resolve) => {
        releaseFirstRebind = resolve;
    });
    let unblockFirstRebind: (() => void) | undefined;
    const firstRebindGate = new Promise<void>((resolve) => {
        unblockFirstRebind = resolve;
    });

    const client: ExplicitMcpClientLike = {
        async initialize() {},
        async listTools() {
            return fakeUpstreamTools();
        },
        async callTool(name, args) {
            if (name === "environ_info") {
                const workspace = String(args.workspace);
                if (workspace === "/tmp/fail-root") {
                    return {
                        content: [{ text: "access denied", type: "text" }],
                        isError: true,
                    };
                }
                if (workspace === "/tmp/slow-root") {
                    releaseFirstRebind?.();
                    await firstRebindGate;
                }
                ctxCounter += 1;
                return {
                    content: [{ text: `ctxId=ctx-${ctxCounter}`, type: "text" }],
                };
            }
            return { content: [{ text: `called:${String(args.ctxId)}`, type: "text" }] };
        },
    };

    const taskHandles = new AgentTaskHandleRegistry();
    const shim = await ExplicitMcpShim.createForClient(client, {
        cwd: "/tmp/initial-cwd",
        taskHandles,
    });
    taskHandles.register("proc-keep", "cur-1", true, "local");

    // Failed rebind must not mutate workspace, ctxId, or taskHandles.
    await assert.rejects(
        () => shim.syncWorkspaceFromRoots([{ uri: "file:///tmp/fail-root" }]),
        /access denied/u,
    );
    assert.equal(shim.workspace, "/tmp/initial-cwd");
    assert.equal(shim.ctxId, "ctx-1");
    assert.notEqual(taskHandles.getById(1), undefined);

    // Concurrent rebinds: slow older rebind followed by newer rebind -> newer wins cleanly.
    const slowPromise = shim.syncWorkspaceFromRoots([{ uri: "file:///tmp/slow-root" }]);
    await firstRebindStarted;
    const newerPromise = shim.syncWorkspaceFromRoots([{ uri: "file:///tmp/final-root" }]);
    unblockFirstRebind?.();
    assert.deepEqual(await Promise.all([slowPromise, newerPromise]), [false, true]);

    assert.equal(shim.workspace, "/tmp/final-root");
    assert.equal(shim.ctxId, "ctx-3");
    assert.equal(taskHandles.getById(1), undefined);
});

test("ExplicitMcpShim downstream MCP server preserves image content blocks from file_read", async (t) => {
    const sampleBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString(
        "base64",
    );
    const upstream: ExplicitMcpClientLike = {
        async initialize() {},
        async listTools() {
            return fakeUpstreamTools();
        },
        async callTool(name) {
            if (name === "environ_info") {
                return { content: [{ text: "ctxId=ctx-img", type: "text" }] };
            }
            return {
                content: [
                    { text: "file=diagram.png view=image mediaType=image/png", type: "text" },
                    { data: sampleBase64, mimeType: "image/png", type: "image" },
                ],
            };
        },
    };

    const shim = await ExplicitMcpShim.createForClient(upstream, {
        workspace: "/work/images",
    });
    const server = shim.createDownstreamServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "shim-image-test", version: "0.0.1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    t.after(async () => {
        await client.close();
        await server.close();
        await shim.close();
    });

    const result = await client.callTool({
        arguments: { files: [{ path: "diagram.png" }] },
        name: "file_read",
    });
    assert.equal(result.isError, false);
    assert.deepEqual(result.content, [
        { text: "file=diagram.png view=image mediaType=image/png", type: "text" },
        { data: sampleBase64, mimeType: "image/png", type: "image" },
    ]);
});
