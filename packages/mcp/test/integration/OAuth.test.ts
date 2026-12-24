import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
    Client,
    StreamableHTTPClientTransport,
    UnauthorizedError,
    auth,
    discoverOAuthServerInfo,
    refreshAuthorization,
    type OAuthClientInformationMixed,
    type OAuthClientMetadata,
    type OAuthClientProvider,
    type OAuthDiscoveryState,
    type OAuthTokens,
} from "@modelcontextprotocol/client";
import {
    CommentExtension,
    createCommentAdvice,
    createCommentDelivery,
    createCommentToolCallGate,
} from "@portable-devshell/comment-extension";
import {
    asInstanceName,
    createToolCallRuntime,
    type ContextMessageRecord,
    type ToolCallHookValue,
    type ToolCallReviewHook,
    type ToolCallRewriteHook,
} from "@portable-devshell/shared";
import type { McpAuthConfig } from "@portable-devshell/mcp";
import { databaseCapability } from "../../../../extensions/comment/test/helpers/Database.ts";
import { requireTcpPort, startLoopbackHttpProxy } from "../../../../test/TestHttpSupport.ts";
import {
    readRelativeMarkerCommand,
    realWorkerTestOptions,
    resolveTestWorkerBinary,
} from "../../../../test/TestPlatformSupport.ts";
import { createTestTempDirectory } from "../../../../test/TestTempDirectory.ts";
import { createTestInstance, TestMcpHost as McpHost } from "../ContextRuntime.ts";
import { modernRpcHeaders, modernRpcRequest } from "./ModernProtocol.ts";

const workerBinaryPath = resolveTestWorkerBinary();
const clientInfo = { name: "portable-devshell-real-client", version: "0.0.0" };
const preRegisteredClientId = "portable-devshell-pre-registered-client";
const preRegisteredRedirectUri = "http://127.0.0.1:33418/callback";

const isUnauthorized = (error: unknown) =>
    error instanceof UnauthorizedError || /401|unauthorized/iu.test(String(error));

async function removeDirs(...dirs: string[]): Promise<void> {
    await Promise.all(dirs.map((dir) => rm(dir, { force: true, recursive: true })));
}

async function seedPreRegisteredClient(storageDir: string, scope: string): Promise<void> {
    const adapterDir = join(storageDir, "adapter");
    await mkdir(adapterDir, { recursive: true });
    await writeFile(
        join(adapterDir, "Client.json"),
        JSON.stringify({
            [preRegisteredClientId]: {
                payload: {
                    client_id: preRegisteredClientId,
                    client_name: "Portable Devshell Real MCP Client",
                    grant_types: ["authorization_code", "refresh_token"],
                    redirect_uris: [preRegisteredRedirectUri],
                    response_types: ["code"],
                    scope,
                    token_endpoint_auth_method: "none",
                },
            },
        }),
        "utf8",
    );
}

const queueComment = (
    comment: CommentExtension,
    ctxId: string,
    text: string,
): Promise<ContextMessageRecord> => comment.queueContextMessage("real-comment", { ctxId, text });
const listComments = (comment: CommentExtension, ctxId: string): Promise<ContextMessageRecord[]> =>
    comment.listContextMessages("real-comment", { ctxId });

async function startOAuthFrozenHost(
    t: TestContext,
    opts: {
        name: string;
        prefix: string;
        resourceName: string;
        documentationUrl?: string;
        oauthApproval?: { mode: "token"; token: string };
        marker?: { name: string; value: string };
    },
) {
    const proxy = await startLoopbackHttpProxy();
    const origin = proxy.origin;
    const storageDir = await createTestTempDirectory(`${opts.prefix}-client`);
    const workspacePath = await createTestTempDirectory(`${opts.prefix}-workspace`);
    const homeDirectory = await createTestTempDirectory(`${opts.prefix}-home`);
    const runtimeDirectory = await createTestTempDirectory(`${opts.prefix}-runtime`);
    if (opts.marker)
        await writeFile(join(workspacePath, opts.marker.name), opts.marker.value, "utf8");
    const instance = createFrozenWorker(opts.name, homeDirectory, runtimeDirectory);
    const host = new McpHost({
        instances: [
            {
                auth: {
                    enabled: true,
                    oauth2: {
                        ...(opts.documentationUrl
                            ? { documentationUrl: opts.documentationUrl }
                            : {}),
                        requiredScopes: ["mcp"],
                        resourceName: opts.resourceName,
                    },
                    provider: "oauth2",
                },
                name: opts.name,
                worker: instance.worker,
            },
        ],
        listenHost: "127.0.0.1",
        listenPort: 0,
        resolveTarget: () => instance.target(),
        ...(opts.oauthApproval ? { oauthApproval: opts.oauthApproval } : {}),
        publicBaseUrl: origin,
        storageDir,
    });
    t.after(async () => {
        try {
            await host.stop();
            await instance.close();
        } finally {
            await proxy.close();
            await removeDirs(storageDir, workspacePath, homeDirectory, runtimeDirectory);
        }
    });
    await seedPreRegisteredClient(storageDir, "mcp offline_access");
    await instance.start();
    await host.start();
    proxy.setTarget(`http://127.0.0.1:${requireTcpPort(host.server.address)}`);
    return {
        origin,
        endpoint: `${origin}/${opts.name}/mcp/explicit`,
        host,
        instance,
        workspacePath,
    };
}

test(
    "a real MCP SDK client drives a none-auth frozen worker through initialize, tools/list and tools/call",
    realWorkerTestOptions(workerBinaryPath),
    async (t) => {
        const { host, instance, workspaceMarker, workspacePath } = await startFrozenWorkerHost(
            t,
            "real-none",
            { enabled: false, provider: "none" },
        );
        const client = new Client(clientInfo, { versionNegotiation: { mode: "auto" } });
        t.after(() => client.close());
        await client.connect(
            new StreamableHTTPClientTransport(new URL(endpointFor(host, "real-none"))),
        );

        assert.equal(client.getServerVersion()?.name !== undefined, true);
        assert.equal(
            (await client.listTools()).tools.some((tool) => tool.name === "bash_run"),
            true,
        );

        const ctxId = await readContextId(client, workspacePath);
        const result = await client.callTool({
            arguments: {
                command: readRelativeMarkerCommand(workspaceMarker.name),
                ctxId,
                waitMs: 30_000,
            },
            name: "bash_run",
        });
        assert.equal(result.isError, false);
        assert.match(toolText(result), new RegExp(workspaceMarker.value, "u"));
        assert.equal(
            (await instance.readToolCalls()).some(
                (r) => r.source === "mcp" && r.status === "completed",
            ),
            true,
        );
    },
);

test(
    "a real MCP SDK client receives a queued Comment in the next ordinary tool result",
    realWorkerTestOptions(workerBinaryPath),
    async (t) => {
        const contextRoot = await createTestTempDirectory("real-comment-state");
        const commentKey = {};
        const comment = new CommentExtension({
            instances: {
                list: () => [
                    {
                        appendEvent: async () => undefined,
                        messageDatabaseFile: join(contextRoot, "message.sqlite3"),
                        enabled: true,
                        key: commentKey,
                        legacyContextMessagesFile: join(contextRoot, "context-messages.json"),
                        legacyReports: async () => [],
                        name: "real-comment",
                    },
                ],
                onChange: () => () => undefined,
            },
            preferencesFile: join(contextRoot, "message-preferences.json"),
            database: databaseCapability((name) =>
                name === "message-preferences"
                    ? join(contextRoot, "message-preferences.sqlite3")
                    : join(contextRoot, "message.sqlite3"),
            ),
        });
        t.after(async () => {
            try {
                comment.close();
            } finally {
                await removeDirs(contextRoot);
            }
        });
        let reviewHooks: ToolCallReviewHook[] = [];
        let rewriteHooks: ToolCallRewriteHook[] = [];
        const commentGate = createCommentToolCallGate(comment.comment);
        const commentAdvice = createCommentAdvice();
        const commentDelivery = createCommentDelivery(comment.comment);
        const unsupportedInvocation = {
            signal: new AbortController().signal,
            async requestInterface(): Promise<never> {
                throw new Error("Comment ToolCall hooks must not request a host interface.");
            },
        };
        const { host, instance, workspaceMarker, workspacePath } = await startFrozenWorkerHost(
            t,
            "real-comment",
            { enabled: false, provider: "none" },
            (_instance, runtime) => {
                runtime.hooks.registerContributor(() => ({
                    reviews: reviewHooks,
                    rewrites: rewriteHooks,
                    release() {},
                }));
            },
        );
        reviewHooks = [
            {
                hook: "comment.review",
                id: "comment-gate",
                review: async (input) =>
                    await commentGate(input as never, unsupportedInvocation as never),
            },
        ];
        rewriteHooks = [
            {
                hook: "comment.rewrite",
                id: "03-advice",
                rewrite: async (input) =>
                    (await commentAdvice(
                        input as never,
                        unsupportedInvocation as never,
                    )) as unknown as ToolCallHookValue,
            },
            {
                hook: "comment.rewrite",
                id: "04-delivery",
                rewrite: async (input) =>
                    (await commentDelivery(
                        input as never,
                        unsupportedInvocation as never,
                    )) as unknown as ToolCallHookValue,
            },
        ];

        const client = new Client(clientInfo, { versionNegotiation: { mode: "auto" } });
        t.after(() => client.close());
        await client.connect(
            new StreamableHTTPClientTransport(new URL(endpointFor(host, "real-comment"))),
        );
        assert.equal(
            (await client.listTools()).tools.some((tool) => tool.name === "context_message_read"),
            false,
        );

        const ctxId = await readContextId(client, workspacePath);
        const queued = await queueComment(comment, ctxId, "Inspect this result before continuing");
        const followUp = await queueComment(comment, ctxId, "Compare it with the next call");
        const other = await queueComment(comment, "ctx-other", "This belongs to another context");
        assert.equal(queued.status, "sent");

        const first = await client.callTool({
            arguments: {
                command: readRelativeMarkerCommand(workspaceMarker.name),
                ctxId,
                waitMs: 30_000,
            },
            name: "bash_run",
        });
        assert.match(
            toolText(first),
            /^comment:\nInspect this result before continuing\n\nCompare it with the next call\n/u,
        );
        const audited = (await instance.readToolCalls()).find(
            (r) => r.ctxId === ctxId && r.toolName === "bash_run" && r.status === "completed",
        );
        assert.deepEqual(
            (audited?.output as { comment?: string[] } | undefined)?.comment,
            ["Inspect this result before continuing\n\nCompare it with the next call"],
            "Audit must persist the same rewritten output returned to the MCP consumer",
        );
        assert.ok(audited?.callId);
        assert.deepEqual(
            (await listComments(comment, ctxId)).map((m) => [m.id, m.status, m.callId]),
            [
                [queued.id, "delivered", audited.callId],
                [followUp.id, "delivered", audited.callId],
            ],
        );
        assert.equal(
            (await listComments(comment, "ctx-other")).find((m) => m.id === other.id)?.status,
            "sent",
        );

        const second = await client.callTool({
            arguments: { command: "pwd", ctxId, waitMs: 30_000 },
            name: "bash_run",
        });
        assert.doesNotMatch(toolText(second), /^comment:\n/u);
        const third = await client.callTool({
            arguments: {
                command: readRelativeMarkerCommand(workspaceMarker.name),
                ctxId,
                waitMs: 30_000,
            },
            name: "bash_run",
        });
        assert.equal(third.isError, false);

        const completedCalls = (await instance.readToolCalls()).filter(
            (r) => r.ctxId === ctxId && r.toolName === "bash_run",
        );
        assert.equal(completedCalls.length, 3);
        assert.equal(
            completedCalls.every((r) => r.status === "completed"),
            true,
        );
        assert.deepEqual(
            (await instance.readToolCalls({ callIds: [audited.callId], ctxId })).map(
                (r) => r.callId,
            ),
            [audited.callId],
        );
        assert.equal(
            (await instance.readToolCalls({ callIds: [audited.callId], ctxId: "ctx-other" }))
                .length,
            0,
        );
    },
);

test(
    "a real MCP SDK client authenticates to a token-auth frozen worker with a bearer header",
    realWorkerTestOptions(workerBinaryPath),
    async (t) => {
        const staticToken = "real-token-client-secret-value-0123456789ab";
        const { host, workspaceMarker, workspacePath } = await startFrozenWorkerHost(
            t,
            "real-token",
            {
                enabled: true,
                provider: "token",
                token: staticToken,
            },
        );
        const endpoint = endpointFor(host, "real-token");

        const anonymous = new Client(clientInfo, { versionNegotiation: { mode: "auto" } });
        await assert.rejects(
            anonymous.connect(new StreamableHTTPClientTransport(new URL(endpoint))),
            isUnauthorized,
        );

        const client = new Client(clientInfo, { versionNegotiation: { mode: "auto" } });
        t.after(() => client.close());
        await client.connect(
            new StreamableHTTPClientTransport(new URL(endpoint), {
                requestInit: { headers: { authorization: `Bearer ${staticToken}` } },
            }),
        );
        assert.equal(
            (await client.listTools()).tools.some((tool) => tool.name === "bash_run"),
            true,
        );

        const ctxId = await readContextId(client, workspacePath);
        const result = await client.callTool({
            arguments: {
                command: readRelativeMarkerCommand(workspaceMarker.name),
                ctxId,
                waitMs: 30_000,
            },
            name: "bash_run",
        });
        assert.equal(result.isError, false);
        assert.match(toolText(result), new RegExp(workspaceMarker.value, "u"));
    },
);

test(
    "a real MCP SDK OAuth consumer completes registration, PKCE authorization, approval, token exchange, refresh, revocation and tools/call against a frozen worker",
    realWorkerTestOptions(workerBinaryPath),
    async (t) => {
        const markerName = "oauth-real-marker.txt";
        const markerValue = "oauth-real-frozen-worker";
        const { origin, endpoint, host, workspacePath } = await startOAuthFrozenHost(t, {
            name: "real-oauth",
            prefix: "mcp-oauth-real",
            resourceName: "aromatic",
            documentationUrl: "https://docs.example.com/aromatic",
            marker: { name: markerName, value: markerValue },
        });
        const approvals = host.oauthApprovals;
        assert.notEqual(approvals, undefined);

        const asMetadataResponse = await fetch(`${origin}/.well-known/openid-configuration`);
        assert.equal(asMetadataResponse.status, 200);
        const asMetadata = (await asMetadataResponse.json()) as Record<string, unknown>;
        assert.equal(asMetadata.client_id_metadata_document_supported, true);
        assert.equal("registration_endpoint" in asMetadata, false);
        assert.equal(
            (
                await fetch(`${origin}/register`, {
                    body: JSON.stringify({ redirect_uris: [preRegisteredRedirectUri] }),
                    headers: { "content-type": "application/json" },
                    method: "POST",
                })
            ).status,
            404,
        );

        const challenge = await fetch(endpoint, {
            body: JSON.stringify(modernRpcRequest("anonymous-discover", "server/discover")),
            headers: modernRpcHeaders("server/discover"),
            method: "POST",
        });
        assert.equal(challenge.status, 401);
        const wwwAuthenticate = challenge.headers.get("www-authenticate") ?? "";
        assert.match(wwwAuthenticate, /^Bearer /u);
        assert.match(wwwAuthenticate, /scope="mcp"/u);
        assert.match(wwwAuthenticate, /resource_metadata="https?:\/\//u);

        const provider = new InMemoryOAuthClientProvider(preRegisteredClientId);
        const anonymous = new Client(clientInfo, { versionNegotiation: { mode: "auto" } });
        await assert.rejects(
            anonymous.connect(
                new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: provider }),
            ),
            isUnauthorized,
        );
        assert.equal(
            provider.clientInformation()?.client_id,
            preRegisteredClientId,
            "the SDK consumer must use the pre-registered client without dynamic registration",
        );
        assert.deepEqual(
            await approvals!.list(),
            [],
            "no approval may be created before authorization without dynamic registration",
        );

        const scope = "mcp offline_access";
        assert.equal(await auth(provider, { scope, serverUrl: endpoint }), "REDIRECT");
        const authorizationUrl = provider.lastAuthorizationUrl!;
        assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
        assert.notEqual(authorizationUrl.searchParams.get("code_challenge"), null);
        assert.match(` ${authorizationUrl.searchParams.get("scope") ?? ""} `, /offline_access/u);

        const callback = await completeAuthorizationFlow(authorizationUrl, provider.redirectUrl, {
            mode: "tui",
            approvePending: async () => {
                const pending = await waitForPendingApproval(approvals!);
                await approvals!.decide(pending.approvalId, "approve", "tui");
                return pending.kind;
            },
        });
        assert.deepEqual((await approvals!.list()).map((r) => r.kind).sort(), [
            "authorization",
            "registration",
        ]);
        assert.equal(
            await auth(provider, {
                authorizationCode: callback.code,
                iss: callback.iss,
                scope,
                serverUrl: endpoint,
            }),
            "AUTHORIZED",
        );
        const tokens = provider.tokens();
        assert.equal(typeof tokens?.access_token, "string");
        assert.equal(typeof tokens?.refresh_token, "string");

        const client = new Client(clientInfo, { versionNegotiation: { mode: "auto" } });
        await client.connect(
            new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: provider }),
        );
        try {
            const bashTool = (await client.listTools()).tools.find(
                (tool) => tool.name === "bash_run",
            );
            assert.notEqual(bashTool, undefined);
            assert.equal(bashTool?._meta, undefined);
            const ctxId = await readContextId(client, workspacePath);
            const result = await client.callTool({
                arguments: {
                    command: readRelativeMarkerCommand(markerName),
                    ctxId,
                    waitMs: 30_000,
                },
                name: "bash_run",
            });
            assert.equal(result.isError, false);
            assert.match(toolText(result), new RegExp(markerValue, "u"));
        } finally {
            await client.close();
        }

        const serverInfo = await discoverOAuthServerInfo(endpoint);
        const metadata = serverInfo.authorizationServerMetadata;
        assert.notEqual(metadata, undefined);
        const clientInformation = provider.clientInformation()!;
        const refreshed = await refreshAuthorization(serverInfo.authorizationServerUrl, {
            clientInformation,
            metadata,
            refreshToken: tokens!.refresh_token!,
            resource: new URL(endpoint),
        });
        assert.equal(typeof refreshed.access_token, "string");
        assert.equal(typeof refreshed.refresh_token, "string");
        assert.notEqual(refreshed.refresh_token, tokens!.refresh_token);

        await assert.rejects(
            refreshAuthorization(serverInfo.authorizationServerUrl, {
                clientInformation,
                metadata,
                refreshToken: tokens!.refresh_token!,
                resource: new URL(endpoint),
            }),
            /invalid_grant|invalid|revoked/iu,
            "replaying a rotated refresh token must fail",
        );

        const revocationEndpoint = (metadata as { revocation_endpoint?: string } | undefined)
            ?.revocation_endpoint;
        assert.equal(typeof revocationEndpoint, "string");
        assert.equal(
            (
                await fetch(revocationEndpoint!, {
                    method: "POST",
                    headers: { "content-type": "application/x-www-form-urlencoded" },
                    body: new URLSearchParams({
                        client_id: clientInformation.client_id,
                        token: refreshed.refresh_token!,
                        token_type_hint: "refresh_token",
                    }),
                })
            ).status,
            200,
        );
        await assert.rejects(
            refreshAuthorization(serverInfo.authorizationServerUrl, {
                clientInformation,
                metadata,
                refreshToken: refreshed.refresh_token!,
                resource: new URL(endpoint),
            }),
            /invalid_grant|invalid|revoked/iu,
            "refreshing with a revoked refresh token must fail",
        );

        const afterRevocation = new Client(clientInfo, { versionNegotiation: { mode: "auto" } });
        await assert.rejects(
            afterRevocation.connect(
                new StreamableHTTPClientTransport(new URL(endpoint), {
                    authProvider: new RevokedTokenProvider(provider, refreshed.access_token),
                }),
            ),
            isUnauthorized,
            "an access token tied to a revoked grant must no longer open a session",
        );
    },
);

test(
    "OAuth2 static approval token completes registration and authorization without TUI approval",
    realWorkerTestOptions(workerBinaryPath),
    async (t) => {
        const approvalToken = "approval-" + "x".repeat(40);
        const { endpoint, host } = await startOAuthFrozenHost(t, {
            name: "real-oauth-token",
            prefix: "mcp-oauth-token",
            resourceName: "oauth-token",
            oauthApproval: { mode: "token", token: approvalToken },
        });
        const provider = new InMemoryOAuthClientProvider(preRegisteredClientId);
        const anonymous = new Client(clientInfo, { versionNegotiation: { mode: "auto" } });
        await assert.rejects(
            anonymous.connect(
                new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: provider }),
            ),
            isUnauthorized,
        );

        const scope = "mcp offline_access";
        assert.equal(await auth(provider, { scope, serverUrl: endpoint }), "REDIRECT");
        const callback = await completeAuthorizationFlow(
            provider.lastAuthorizationUrl!,
            provider.redirectUrl,
            {
                mode: "token",
                approvalToken,
            },
        );
        assert.equal(
            await auth(provider, {
                authorizationCode: callback.code,
                iss: callback.iss,
                scope,
                serverUrl: endpoint,
            }),
            "AUTHORIZED",
        );
        assert.equal(typeof provider.tokens()?.access_token, "string");
        assert.equal(typeof provider.tokens()?.refresh_token, "string");

        const legacyClient = new Client(clientInfo, { versionNegotiation: { mode: "legacy" } });
        t.after(() => legacyClient.close());
        await legacyClient.connect(
            new StreamableHTTPClientTransport(new URL(endpoint), { authProvider: provider }),
        );
        assert.equal(
            (await legacyClient.listTools()).tools.some((tool) => tool.name === "bash_run"),
            true,
        );
        assert.deepEqual(
            (await host.oauthApprovals!.list())
                .map((r) => [r.kind, r.status, r.decidedBy])
                .sort((l, r) => String(l[0]).localeCompare(String(r[0]))),
            [
                ["authorization", "approved", "web"],
                ["registration", "approved", "web"],
            ],
        );
    },
);

class InMemoryOAuthClientProvider implements OAuthClientProvider {
    readonly redirectUrl = preRegisteredRedirectUri;
    readonly clientMetadata: OAuthClientMetadata = {
        client_name: "Portable Devshell Real MCP Client",
        grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: [preRegisteredRedirectUri],
        response_types: ["code"],
        scope: "mcp offline_access",
        token_endpoint_auth_method: "none",
    };
    #clientInformation?: OAuthClientInformationMixed;
    #codeVerifier?: string;
    #discoveryState?: OAuthDiscoveryState;
    #tokens?: OAuthTokens;
    lastAuthorizationUrl?: URL;

    constructor(clientId: string) {
        this.#clientInformation = { client_id: clientId };
    }
    clientInformation() {
        return this.#clientInformation;
    }
    saveClientInformation(clientInformation: OAuthClientInformationMixed) {
        this.#clientInformation = clientInformation;
    }
    tokens() {
        return this.#tokens;
    }
    saveTokens(tokens: OAuthTokens) {
        this.#tokens = tokens;
    }
    redirectToAuthorization(authorizationUrl: URL) {
        this.lastAuthorizationUrl = authorizationUrl;
    }
    saveCodeVerifier(codeVerifier: string) {
        this.#codeVerifier = codeVerifier;
    }
    codeVerifier() {
        if (this.#codeVerifier === undefined) throw new Error("no PKCE code verifier was saved");
        return this.#codeVerifier;
    }
    saveDiscoveryState(state: OAuthDiscoveryState) {
        this.#discoveryState = state;
    }
    discoveryState() {
        return this.#discoveryState;
    }
    invalidateCredentials(scope: "all" | "client" | "discovery" | "tokens" | "verifier") {
        if (scope === "all" || scope === "tokens") this.#tokens = undefined;
        if (scope === "all" || scope === "client") this.#clientInformation = undefined;
        if (scope === "all" || scope === "verifier") this.#codeVerifier = undefined;
        if (scope === "all" || scope === "discovery") this.#discoveryState = undefined;
    }
}

class RevokedTokenProvider implements OAuthClientProvider {
    redirectUrl = preRegisteredRedirectUri;
    clientMetadata: OAuthClientMetadata;
    constructor(
        private readonly source: InMemoryOAuthClientProvider,
        private readonly accessToken: string,
    ) {
        this.clientMetadata = source.clientMetadata;
    }
    clientInformation() {
        return this.source.clientInformation();
    }
    tokens(): OAuthTokens {
        const issuer = (this.source.tokens() as (OAuthTokens & { issuer?: string }) | undefined)
            ?.issuer;
        return {
            access_token: this.accessToken,
            token_type: "Bearer",
            ...(issuer === undefined ? {} : { issuer }),
        };
    }
    saveTokens() {}
    redirectToAuthorization() {}
    saveCodeVerifier() {}
    codeVerifier(): string {
        throw new Error("no verifier");
    }
}

interface ApprovalServiceLike {
    decide(
        approvalId: string,
        decision: "approve" | "deny",
        decidedBy: "cli" | "tui" | "web",
    ): Promise<unknown>;
    list(): Promise<
        Array<{ approvalId: string; kind: "authorization" | "registration"; status: string }>
    >;
}

async function waitForPendingApproval(approvals: ApprovalServiceLike) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        const pending = (await approvals.list()).find((request) => request.status === "pending");
        if (pending !== undefined) return pending;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("timed out waiting for a pending OAuth approval");
}

async function completeAuthorizationFlow(
    authorizationUrl: URL,
    redirectUri: string,
    opts:
        | { mode: "tui"; approvePending: () => Promise<"authorization" | "registration"> }
        | { mode: "token"; approvalToken: string },
): Promise<{ code: string; iss?: string }> {
    let currentUrl = authorizationUrl.href;
    let method: "GET" | "POST" = "GET";
    let cookieHeader = "";
    let postFields: Record<string, string> = {};

    for (let step = 0; step < 12; step += 1) {
        const response = await fetch(currentUrl, {
            method,
            headers: {
                ...(cookieHeader.length === 0 ? {} : { cookie: cookieHeader }),
                ...(method === "POST"
                    ? { "content-type": "application/x-www-form-urlencoded" }
                    : {}),
            },
            body: method === "POST" ? new URLSearchParams(postFields).toString() : undefined,
            redirect: "manual",
        });
        cookieHeader = mergeCookieHeader(cookieHeader, response);

        if (response.status >= 300 && response.status < 400) {
            const locationHeader = response.headers.get("location");
            assert.notEqual(locationHeader, null);
            const nextUrl = new URL(locationHeader!, currentUrl);
            if (`${nextUrl.origin}${nextUrl.pathname}` === redirectUri) {
                const code = nextUrl.searchParams.get("code");
                assert.notEqual(code, null);
                const iss = nextUrl.searchParams.get("iss") ?? undefined;
                return { code: code!, ...(iss === undefined ? {} : { iss }) };
            }
            currentUrl = nextUrl.href;
            method = "GET";
            postFields = {};
            continue;
        }

        if (opts.mode === "tui") {
            if (response.status === 200) {
                const html = await response.text();
                if (html.includes("Approved. Continuing")) {
                    method = "POST";
                    postFields = { submit: "1" };
                    continue;
                }
                method = (await opts.approvePending()) === "registration" ? "GET" : "POST";
                postFields = { submit: "1" };
                continue;
            }
            if (response.status === 409) {
                method = (await opts.approvePending()) === "registration" ? "GET" : "POST";
                postFields = { submit: "1" };
                continue;
            }
            throw new Error(`unexpected authorization interaction status ${response.status}`);
        }

        if (response.status === 200) {
            const html = await response.text();
            if (html.includes('name="approvalToken"')) {
                method = "POST";
                postFields = { approvalToken: opts.approvalToken };
                continue;
            }
            if (html.includes("Approved. Continuing")) {
                method = "POST";
                postFields = {};
                continue;
            }
        }
        const body = await response.text().catch(() => "");
        throw new Error(
            `unexpected token-approval interaction status ${response.status}: ${body.slice(0, 500)}`,
        );
    }
    throw new Error("authorization flow did not complete");
}

function mergeCookieHeader(existing: string, response: Response): string {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    const nextEntries =
        typeof headers.getSetCookie === "function"
            ? headers.getSetCookie()
            : response.headers.get("set-cookie") === null
              ? []
              : [response.headers.get("set-cookie")!];
    if (nextEntries.length === 0) return existing;
    const cookies = new Map<string, string>();
    for (const entry of existing.split(/;\s*/u).filter((p) => p.length > 0)) {
        const [name, value] = entry.split("=", 2);
        if (name !== undefined && value !== undefined) cookies.set(name, value);
    }
    for (const header of nextEntries) {
        const [name, value] = header.split(";", 1)[0]!.split("=", 2);
        if (name !== undefined && value !== undefined) cookies.set(name, value);
    }
    return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

function toolText(result: { content?: unknown; structuredContent?: unknown }): string {
    const content = Array.isArray(result.content)
        ? (result.content as Array<{ text?: unknown; type?: unknown }>)
        : [];
    return content
        .filter((entry) => entry.type === "text" && typeof entry.text === "string")
        .map((entry) => entry.text as string)
        .join("\n");
}

async function readContextId(client: Client, workspace: string): Promise<string> {
    const environment = await client.callTool({ arguments: { workspace }, name: "environ_info" });
    const structured = (environment.structuredContent as { ctxId?: string } | undefined)?.ctxId;
    const ctxId =
        typeof structured === "string"
            ? structured
            : toolText(environment).match(/^ctxId=([^\s]+)$/mu)?.[1];
    assert.equal(typeof ctxId, "string", JSON.stringify(environment));
    return ctxId!;
}

const endpointFor = (host: McpHost, name: string) =>
    `http://127.0.0.1:${requireTcpPort(host.server.address)}/${name}/mcp/explicit`;

const createFrozenWorker = (name: string, homeDirectory: string, runtimeDirectory: string) =>
    createTestInstance({
        env: {
            ...process.env,
            HOME: homeDirectory,
            LOCALAPPDATA: runtimeDirectory,
            XDG_RUNTIME_DIR: runtimeDirectory,
        },
        homeDirectory,
        name: asInstanceName(name),
        workerBinaryPath: workerBinaryPath!,
    });

async function startFrozenWorkerHost(
    t: TestContext,
    name: string,
    authConfig: McpAuthConfig,
    configureToolCalls?: (
        instance: ReturnType<typeof createTestInstance>,
        runtime: ReturnType<typeof createToolCallRuntime>,
    ) => void,
) {
    const homeDirectory = await createTestTempDirectory(`mcp-real-${name}-home`);
    const runtimeDirectory = await createTestTempDirectory(`mcp-real-${name}-runtime`);
    const workspacePath = await createTestTempDirectory(`mcp-real-${name}-workspace`);
    const markerName = `real-${name}-marker.txt`;
    const markerValue = `real-${name}-frozen-worker`;
    await writeFile(join(workspacePath, markerName), markerValue, "utf8");

    const instance = createFrozenWorker(name, homeDirectory, runtimeDirectory);
    const host = new McpHost({
        instances: [{ auth: authConfig, name, worker: instance.worker }],
        listenHost: "127.0.0.1",
        listenPort: 0,
        resolveTarget: () => instance.target(),
        ...(configureToolCalls === undefined
            ? {}
            : {
                  configureToolCalls: (runtime: Parameters<typeof configureToolCalls>[1]) =>
                      configureToolCalls(instance, runtime),
              }),
    });
    t.after(async () => {
        try {
            await host.stop();
            await instance.close();
        } finally {
            await removeDirs(homeDirectory, runtimeDirectory, workspacePath);
        }
    });
    await instance.start();
    await host.start();
    return {
        host,
        instance,
        workspacePath,
        workspaceMarker: { name: markerName, value: markerValue },
    };
}
