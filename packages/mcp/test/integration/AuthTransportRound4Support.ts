import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
    asInstanceName,
    type ControlMcpContextMode,
    type JsonValue,
    type ToolCallExecutor,
} from "@portable-devshell/shared";
import { createAuditRuntime } from "../../../core/src/audit/index.ts";
import { WorkerInstanceTool } from "../../../core/src/toolcall/execution/Tool.ts";
import { ToolCallHistory } from "../../../core/src/toolcall/execution/record/History.ts";
import { WorkerToolCallScheduler } from "../../../core/src/toolcall/execution/Scheduler.ts";
import { createTestTempDirectory } from "../../../../test/TestTempDirectory.ts";
import { requireTcpPort } from "../../../../test/TestHttpSupport.ts";
import { McpOAuthProtectedResource } from "../../src/oauth/Route.ts";
import { McpOAuthProviderRuntime } from "../../src/oauth/provider/Provider.ts";
import { McpOAuthApprovalService } from "../../src/oauth/interaction/Approval.ts";
import { McpExtensionRegistry } from "../../src/protocol/extension/Registry.ts";
import { createMcpRouteEntries, McpProtocolRoute } from "../../src/protocol/Route.ts";
import { HttpHost } from "../../src/testing/Http.ts";
import { createTestMcpRuntimeState } from "../ContextRuntime.ts";
import { modernRequestInit, modernRpcRequest } from "./ModernProtocol.ts";
import { Round4MemoryHttp } from "./AuthTransportRound4MemoryHttp.ts";
import { parseMcpHttpResponse } from "../TestMcpHttpResponse.ts";

export const resourceUri = "test://round4/authenticated-resource";
export const round5ResourceUri = "test://round5/authenticated-resource";
export const config = { requiredScopes: ["mcp"], resourceName: "round4" };

export interface RpcPayload {
    error?: { code: number; message: string; data?: { code?: string } };
    result?: {
        content?: Array<{ text?: string; type?: string }>;
        structuredContent?: Record<string, JsonValue>;
        isError?: boolean;
        resources?: Array<{ uri: string }>;
        contents?: Array<{ text: string }>;
    };
}

export function barrier() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

export async function bounded<T>(promise: Promise<T>, label = "Round4"): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error(`${label} causal barrier timed out`)),
                    5_000,
                );
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

export async function authFixture(
    t: TestContext,
    mode: ControlMcpContextMode = "explicit",
    opts: { forceTcp?: boolean; label?: "round4" | "round5" } = {},
) {
    const label = opts.label ?? "round4";
    const uri = label === "round5" ? round5ResourceUri : resourceUri;
    const authConfig = { requiredScopes: ["mcp"], resourceName: label };
    const directory = await createTestTempDirectory(
        label === "round5" ? "round5-native-mcp" : "round4-auth-transport",
    );
    const simulated = !opts.forceTcp && process.env.ROUND4_MCP_TRANSPORT === "memory";
    t.diagnostic(
        opts.forceTcp
            ? "REAL_HTTP_INTEGRATION: loopback TCP; real OAuth/Context/SQLite; injected execution leaf"
            : `transport=${simulated ? "memory HTTP simulation (no TCP)" : "loopback TCP"}; Worker=simulated`,
    );
    const http = simulated
        ? new Round4MemoryHttp()
        : new HttpHost({ listenHost: "127.0.0.1", listenPort: 0 });
    const transportFetch = http instanceof Round4MemoryHttp ? http.fetch : fetch;
    const streamWaiters: Array<() => void> = [];
    const nextStream = () =>
        new Promise<void>((resolve) => {
            streamWaiters.push(resolve);
        });
    const send: typeof fetch = async (input, init) => {
        const response = await transportFetch(input, init);
        if (response.headers.get("content-type")?.startsWith("text/event-stream"))
            streamWaiters.shift()?.();
        return response;
    };
    try {
        await http.start();
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
    const origin = `http://127.0.0.1:${requireTcpPort(http.address)}`;
    const resource = new URL(`${origin}/demo/mcp`);
    const oauth = new McpOAuthProtectedResource(authConfig, origin, directory);
    await oauth.warmup();
    const detachOAuth = oauth.attach(http);
    const seed = new McpOAuthProviderRuntime({
        approvals: new McpOAuthApprovalService(directory),
        config: authConfig,
        publicBaseUrl: origin,
        storageDir: directory,
    });
    const releaseSeed = seed.registerResource(resource, authConfig);
    await seed.warmup();
    const dispatches: Array<{ tool: string; input: JsonValue }> = [];
    const audit = createAuditRuntime({
        instanceName: asInstanceName("demo"),
        filePath: join(directory, "audit.sqlite3"),
        eventBufferSize: 100,
    });
    const scheduler = new WorkerToolCallScheduler();
    const execution = new WorkerInstanceTool({
        instanceName: asInstanceName("demo"),
        appendEvent: async () => {},
        assertReady() {},
        logStore: audit.api.logs,
        toolCallHistory: new ToolCallHistory(asInstanceName("demo"), audit.api.toolCalls),
        toolCallScheduler: scheduler,
        toolInvoker: {
            async invoke() {
                throw new Error(`${label} leaf executor must be registered`);
            },
        },
    });
    const runtime = createTestMcpRuntimeState({
        contextFile: join(directory, "contexts.jsonl"),
        storageDir: directory,
        resolveTarget: () => ({
            async dispatch(request) {
                dispatches.push({ tool: request.value.toolName, input: request.value.payload });
                return await execution.target().dispatch(request);
            },
        }),
    });
    await runtime.contexts.initialize();
    const protocol = new McpProtocolRoute(http, { oauth, publicBaseUrl: origin });
    let reads = 0;
    const mount = (name: string, contextMode = mode) =>
        protocol.register(
            name,
            createMcpRouteEntries(
                {
                    instanceName: name,
                    contextMode,
                    instanceRoutingEnabled: true,
                    auth: { enabled: true, provider: "oauth2", oauth2: authConfig },
                    context: runtime.contextTransport,
                    tools: runtime.toolCallRuntime.api,
                    toolSource: runtime.toolSource,
                    extensions: new McpExtensionRegistry([
                        {
                            id: `${label}-resource`,
                            resources: [
                                {
                                    uri,
                                    name: label === "round5" ? "Round5" : "Round4",
                                    mimeType: "text/plain",
                                    read() {
                                        reads++;
                                        return { text: "authenticated fixture resource" };
                                    },
                                },
                            ],
                        },
                    ]),
                },
                [`/${name}/mcp`],
            ),
        );
    mount("demo");
    mount("other");
    protocol.start();
    t.after(async () => {
        protocol.stop();
        detachOAuth();
        await protocol.drain({ timeoutMs: 3_000 });
        await http.stop();
        releaseSeed();
        runtime.closeContextTools();
        runtime.toolCallRuntime.close();
        await scheduler.close();
        await audit.close();
        await runtime.state.close();
        await runtime.contexts.close();
        await rm(directory, { recursive: true, force: true });
    });
    const form = async (path: string, fields: Record<string, string>) => {
        const response = await send(`${origin}${path}`, {
            method: "POST",
            body: new URLSearchParams(fields),
            signal: AbortSignal.timeout(5_000),
        });
        const text = await response.text();
        return {
            status: response.status,
            body: (text ? JSON.parse(text) : {}) as Record<string, string>,
        };
    };
    const issue = async (clientLabel: string, subject = seed.accountId) => {
        const clientId = await seed.registerFirstPartyWebClient(
            `${origin}/callback-${clientLabel}`,
            ["mcp"],
        );
        const client = await seed.provider.Client.find(clientId);
        assert.ok(client);
        const grant = new seed.provider.Grant({ accountId: seed.accountId, clientId });
        grant.addResourceScope(resource.href, "mcp");
        const grantId = await grant.save();
        const refresh = new seed.provider.RefreshToken({
            accountId: seed.accountId,
            client,
            grantId,
            gty: "authorization_code",
            resource: [resource.href],
            scope: "mcp offline_access",
        });
        const issued = await form("/token", {
            grant_type: "refresh_token",
            client_id: clientId,
            refresh_token: await refresh.save(),
        });
        assert.equal(issued.status, 200, JSON.stringify(issued));
        assert.ok(issued.body.access_token);
        if (subject !== seed.accountId) {
            await mutateAccessToken(seed, issued.body.access_token!, { accountId: subject });
        }
        return {
            clientId,
            grantId,
            subject,
            token: issued.body.access_token!,
            refresh: issued.body.refresh_token!,
        };
    };
    let id = 0;
    const raw = async (
        token: string | undefined,
        method: string,
        params: Record<string, unknown> = {},
        path = "/demo/mcp",
    ) => {
        const init = modernRequestInit(method, modernRpcRequest(++id, method, params));
        const response = await send(`${origin}${path}`, {
            ...init,
            headers: {
                ...init.headers,
                ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
            },
            signal: AbortSignal.timeout(5_000),
        });
        const body = await response.text();
        const payload =
            response.status === 404 && response.headers.get("content-type")?.includes("text/html")
                ? ({} as RpcPayload)
                : parseMcpHttpResponse<RpcPayload>(body);
        return { status: response.status, headers: response.headers, payload };
    };
    const connect = async (token: string) => {
        const client = new Client(
            { name: `${label}-two-client`, version: "1" },
            { versionNegotiation: { mode: "auto" } },
        );
        t.after(() => client.close());
        await client.connect(
            new StreamableHTTPClientTransport(resource, {
                fetch: send,
                requestInit: { headers: { authorization: `Bearer ${token}` } },
            }),
        );
        return client;
    };
    return {
        nextStream,
        audit,
        execution,
        send,
        directory,
        origin,
        resource,
        oauth,
        seed,
        runtime,
        protocol,
        http,
        mount,
        dispatches,
        form,
        issue,
        raw,
        connect,
        resourceReads: () => reads,
    };
}

export async function mutateAccessToken(
    seed: McpOAuthProviderRuntime,
    tokenValue: string,
    patch: Record<string, unknown>,
) {
    const access = await seed.provider.AccessToken.find(tokenValue);
    assert.ok(access);
    const original = await seed.provider.AccessToken.adapter.find(access.jti);
    assert.ok(original);
    await seed.provider.AccessToken.adapter.upsert(access.jti, { ...original, ...patch }, 3600);
    return { access, original };
}

export async function installWaitTool(
    t: TestContext,
    execute: ToolCallExecutor,
    opts: {
        connectClient?: boolean;
        forceTcp?: boolean;
        label?: "round4" | "round5";
        subject?: string;
        toolName?: string;
        workspaceName?: string;
    } = {},
) {
    const toolName = opts.toolName ?? "beta_wait";
    const f = await authFixture(t, "explicit", { forceTcp: opts.forceTcp, label: opts.label });
    const registration = f.runtime.toolSource.register("demo", [
        {
            name: toolName,
            group: opts.label === "round5" ? "round5" : "beta",
            description: "Controlled cancellable leaf",
            inputSchema: { type: "object", properties: {} },
            outputSchema: { type: "object" },
            requiredCapabilities: [],
        },
    ]);
    const release = f.runtime.toolCallRuntime.hooks.registerExecute(toolName, execute);
    t.after(() => {
        release();
        registration.dispose();
    });
    const owner = await f.issue("owner", opts.subject);
    const client = opts.connectClient === false ? undefined : await f.connect(owner.token);
    const ctxId = contextId(
        (
            await f.raw(owner.token, "tools/call", {
                name: "environ_info",
                arguments: { workspace: join(f.directory, opts.workspaceName ?? "work") },
            })
        ).payload,
    );
    return { ...f, owner, client, ctxId };
}

export function contextId(payload: RpcPayload): string {
    assert.equal(payload.error, undefined, JSON.stringify(payload));
    assert.equal(payload.result?.isError, false, JSON.stringify(payload));
    const ctxId = extractContextIdFromResult(payload.result);
    assert.equal(typeof ctxId, "string", JSON.stringify(payload));
    return ctxId as string;
}

export function extractContextIdFromResult(result: unknown): string | undefined {
    if (typeof result !== "object" || result === null) return undefined;
    const record = result as {
        content?: Array<{ text?: unknown; type?: unknown }>;
        structuredContent?: { ctxId?: unknown };
    };
    if (typeof record.structuredContent?.ctxId === "string") {
        return record.structuredContent.ctxId;
    }
    for (const entry of record.content ?? []) {
        if (entry.type !== "text" || typeof entry.text !== "string") continue;
        const match = entry.text.match(/^ctxId=([^\s]+)$/mu);
        if (match?.[1] !== undefined) return match[1];
    }
    return undefined;
}

export function payloadJson(payload: RpcPayload): Record<string, JsonValue> {
    if (payload.result?.structuredContent !== undefined) return payload.result.structuredContent;
    return JSON.parse(payload.result?.content?.[0]?.text ?? "") as Record<string, JsonValue>;
}

export function resultText(result: unknown): string {
    if (typeof result !== "object" || result === null) return "";
    const content = (result as { content?: Array<{ text?: unknown; type?: unknown }> }).content;
    return (content ?? [])
        .filter((entry) => entry.type === "text" && typeof entry.text === "string")
        .map((entry) => entry.text as string)
        .join("\n");
}

export function resourceText(content: unknown): string {
    assert.ok(content !== null && typeof content === "object" && "text" in content);
    assert.equal(typeof content.text, "string");
    return content.text as string;
}
