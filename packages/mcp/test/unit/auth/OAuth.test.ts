import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import express from "express";
import { McpOAuthApprovalService } from "../../../src/oauth/interaction/Approval.ts";
import { McpOAuthInteraction } from "../../../src/oauth/interaction/Interaction.ts";
import { createMcpOAuthOidcAdapterFactory } from "../../../src/oauth/provider/Adapter.ts";
import { McpOAuthProviderRuntime } from "../../../src/oauth/provider/Provider.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

const execFileAsync = promisify(execFile);
const config = {
    documentationUrl: "https://docs.example.test/aromatic",
    requiredScopes: ["mcp"],
    resourceName: "aromatic",
};
const CHATGPT = {
    clientId: "chatgpt",
    clientName: "ChatGPT",
    redirectUris: ["https://chatgpt.com/callback"],
};
const CHATGPT_AUTH = {
    ...CHATGPT,
    requestedResources: ["https://example.test/demo/mcp"],
    requestedScopes: ["openid", "mcp"],
};

async function tempDir(t: TestContext, prefix: string): Promise<string> {
    const dir = await createTestTempDirectory(prefix);
    t.after(() => rm(dir, { force: true, recursive: true }));
    return dir;
}

async function makeApprovals(
    t: TestContext,
    prefix: string,
    opts?: ConstructorParameters<typeof McpOAuthApprovalService>[1],
) {
    const storageDir = await tempDir(t, prefix);
    const service = new McpOAuthApprovalService(storageDir, opts);
    await service.warmup();
    return { storageDir, service };
}

async function approveChatgpt(service: McpOAuthApprovalService) {
    const registration = await service.registerClient(CHATGPT);
    await service.decide(registration.approvalId, "approve", "tui");
    return registration;
}

function makeRuntime(
    storageDir: string,
    opts: Partial<ConstructorParameters<typeof McpOAuthProviderRuntime>[0]> = {},
) {
    return new McpOAuthProviderRuntime({
        approvals: opts.approvals ?? new McpOAuthApprovalService(storageDir),
        config,
        publicBaseUrl: "https://mcp.example.test/",
        storageDir,
        ...opts,
    });
}

async function upsertAccessToken(
    runtime: McpOAuthProviderRuntime,
    id: string,
    payload: Record<string, unknown>,
) {
    const adapter = runtime.provider.AccessToken.adapter as {
        upsert(id: string, payload: Record<string, unknown>, expiresIn: number): Promise<void>;
    };
    const now = Math.floor(Date.now() / 1000);
    await adapter.upsert(id, { exp: now + 3600, iat: now, kind: "AccessToken", ...payload }, 3600);
}

const jsonDocumentResponse = (document: Record<string, unknown>) =>
    new Response(JSON.stringify(document), {
        headers: { "content-type": "application/json" },
        status: 200,
    });

function cimdFetchFor(clientId: string, respond: () => Response): typeof globalThis.fetch {
    return async (input, init) => {
        const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        return url === clientId ? respond() : globalThis.fetch(input, init);
    };
}

async function startHttpServer(
    t: TestContext,
    handler: RequestListener,
): Promise<{ origin: string }> {
    const server = createServer(handler);
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    t.after(
        () =>
            new Promise<void>((resolve, reject) =>
                server.close((error) => (error === undefined ? resolve() : reject(error))),
            ),
    );
    const address = server.address();
    if (address === null || typeof address === "string") {
        throw new Error("OAuth test server did not expose a TCP address.");
    }
    return { origin: `http://127.0.0.1:${address.port}` };
}

async function startInteractionServer(
    t: TestContext,
    runtime: McpOAuthProviderRuntime,
    approvals: McpOAuthApprovalService,
    approval: ConstructorParameters<typeof McpOAuthInteraction>[0]["approval"],
) {
    await runtime.warmup();
    const interaction = new McpOAuthInteraction({
        accountId: "aromatic",
        approval,
        approvals,
        basePath: "",
        provider: () => runtime.provider,
    });
    const app = express();
    interaction.install(app);
    app.use((request, response, next) => {
        const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        if (runtime.shouldHandleProviderPath(pathname)) {
            runtime.provider.callback()(request, response);
            return;
        }
        next();
    });
    return startHttpServer(t, app);
}

function authorizeUrl(origin: string, params: Record<string, string>): URL {
    const url = new URL(`${origin}/authorize`);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    return url;
}

function readResponseCookieHeader(headers: Headers): string {
    const entries =
        typeof headers.getSetCookie === "function"
            ? headers.getSetCookie()
            : headers.get("set-cookie") === null
              ? []
              : [headers.get("set-cookie")!];
    return entries
        .map((entry) => entry.split(";", 1)[0]!)
        .filter((pair) => pair.length > 0)
        .join("; ");
}

async function renderInteractionPage(
    t: TestContext,
    prefix: string,
    ctor: Partial<ConstructorParameters<typeof McpOAuthInteraction>[0]>,
    page: Partial<Parameters<McpOAuthInteraction["renderPage"]>[0]>,
) {
    const storageDir = await tempDir(t, prefix);
    const approvals = new McpOAuthApprovalService(storageDir);
    await approvals.warmup();
    const interaction = new McpOAuthInteraction({
        accountId: "aromatic",
        approval: { mode: "tui" },
        approvals,
        basePath: "",
        provider: () => {
            throw new Error("provider is not needed for rendering");
        },
        ...ctor,
    });
    return interaction.renderPage({
        accountId: "aromatic",
        approvalId: "approval-1",
        approvalKind: "authorization",
        approvalMode: "tui",
        approvalStatus: "pending",
        approvalTokenConfigured: false,
        clientName: "ChatGPT",
        promptName: "consent",
        redirectUris: [],
        requestedResources: [],
        requiredScopes: ["mcp"],
        ...page,
    });
}

test("OAuth approvals persist registration and authorization decisions", async (t) => {
    const { storageDir, service } = await makeApprovals(t, "oauth-approvals");
    const registration = await service.registerClient(CHATGPT);
    assert.equal(registration.kind, "registration");
    assert.equal(registration.status, "pending");
    await service.decide(registration.approvalId, "approve", "tui");

    const authorization = await service.requestAuthorization(
        "interaction-1",
        "transaction-1",
        CHATGPT_AUTH,
    );
    assert.equal(authorization.kind, "authorization");
    assert.equal(authorization.status, "pending");
    await service.decide(authorization.approvalId, "deny", "tui");

    const reloaded = new McpOAuthApprovalService(storageDir);
    await reloaded.warmup();
    assert.deepEqual(
        (await reloaded.list()).map((request) => [request.kind, request.status]),
        [
            ["authorization", "denied"],
            ["registration", "approved"],
        ],
    );
});

test("one OAuth authorization transaction shares approval across login and consent interactions", async (t) => {
    const { service } = await makeApprovals(t, "oauth-shared-authorization");
    await approveChatgpt(service);
    const login = await service.requestAuthorization(
        "login-interaction",
        "pkce-flow-1",
        CHATGPT_AUTH,
    );
    await service.decide(login.approvalId, "approve", "tui");
    const consent = await service.requestAuthorization(
        "consent-interaction",
        "pkce-flow-1",
        CHATGPT_AUTH,
    );
    assert.equal(consent.approvalId, login.approvalId);
    assert.equal(consent.status, "approved");
    assert.equal(
        (await service.getAuthorization("consent-interaction"))?.approvalId,
        login.approvalId,
    );
    assert.equal(
        (await service.list()).filter((request) => request.kind === "authorization").length,
        1,
    );
});

test("OAuth approval reuse is bound to the complete authorization request", async (t) => {
    const { service } = await makeApprovals(t, "oauth-request-binding");
    await approveChatgpt(service);
    const read = await service.requestAuthorization("read-login", "shared-pkce", {
        ...CHATGPT,
        requestedResources: ["https://example.test/read/mcp"],
        requestedScopes: ["openid", "read"],
    });
    await service.decide(read.approvalId, "approve", "tui");
    const manage = await service.requestAuthorization("manage-login", "shared-pkce", {
        ...CHATGPT,
        redirectUris: ["https://chatgpt.com/other-callback"],
        requestedResources: ["https://example.test/admin/mcp"],
        requestedScopes: ["openid", "manage"],
    });
    assert.notEqual(manage.approvalId, read.approvalId);
    assert.equal(manage.status, "pending");
    assert.equal(
        (await service.list()).filter((request) => request.kind === "authorization").length,
        2,
    );
});

test("completed OAuth authorization transactions cannot reuse a prior approval", async (t) => {
    const { service } = await makeApprovals(t, "oauth-transaction-complete");
    await approveChatgpt(service);
    const first = await service.requestAuthorization("login-1", "pkce-flow-1", CHATGPT_AUTH);
    await service.decide(first.approvalId, "approve", "tui");
    const consent = await service.requestAuthorization("consent-1", "pkce-flow-1", CHATGPT_AUTH);
    assert.equal(consent.approvalId, first.approvalId);
    await service.completeAuthorization("consent-1");
    const replay = await service.requestAuthorization("login-2", "pkce-flow-1", CHATGPT_AUTH);
    assert.notEqual(replay.approvalId, first.approvalId);
    assert.equal(replay.status, "pending");
});

test("OAuth approvals expire after five-minute policy is exceeded", async (t) => {
    let now = 0;
    const { service } = await makeApprovals(t, "oauth-approval-expiry", {
        now: () => now,
        timeoutMs: 300_000,
    });
    const request = await service.registerClient({
        clientId: "client",
        clientName: "Client",
        redirectUris: [],
    });
    now = 300_001;
    assert.equal((await service.get(request.approvalId))?.status, "expired");
});

test("expired OAuth registration can be requested again for the same client", async (t) => {
    let now = 0;
    const { service } = await makeApprovals(t, "oauth-registration-retry", {
        now: () => now,
        timeoutMs: 300_000,
    });
    const first = await service.registerClient({ ...CHATGPT, redirectUris: [] });
    now = 300_001;
    const second = await service.registerClient({ ...CHATGPT, redirectUris: [] });
    assert.equal((await service.get(first.approvalId))?.status, "expired");
    assert.notEqual(second.approvalId, first.approvalId);
    assert.equal(second.kind, "registration");
    assert.equal(second.status, "pending");
});

test("OAuth approvals enforce a pending registration quota", async (t) => {
    const { service } = await makeApprovals(t, "oauth-registration-limit", {
        maxPendingRegistrations: 2,
    });
    await service.registerClient({ clientId: "client-a", clientName: "A", redirectUris: [] });
    await service.registerClient({ clientId: "client-b", clientName: "B", redirectUris: [] });
    await assert.rejects(
        service.registerClient({ clientId: "client-c", clientName: "C", redirectUris: [] }),
        /pending OAuth registration limit/u,
    );
});

test("OAuth approvals bound terminal authorization history without removing approved registrations or pending requests", async (t) => {
    const { service } = await makeApprovals(t, "oauth-terminal-history", { maxTerminalEntries: 2 });
    const registration = await approveChatgpt(service);
    const terminalIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
        const interactionId = `interaction-${index}`;
        const authorization = await service.requestAuthorization(
            interactionId,
            `transaction-${index}`,
            {
                ...CHATGPT,
                requestedScopes: [`scope-${index}`],
            },
        );
        terminalIds.push(authorization.approvalId);
        await service.decide(authorization.approvalId, "approve", "tui");
        await service.completeAuthorization(interactionId);
    }
    const pending = await service.requestAuthorization(
        "interaction-pending",
        "transaction-pending",
        {
            ...CHATGPT,
            requestedScopes: ["pending"],
        },
    );
    const approvals = await service.list();
    assert.equal(
        approvals.some((r) => r.approvalId === registration.approvalId),
        true,
    );
    assert.equal(
        approvals.some((r) => r.approvalId === pending.approvalId && r.status === "pending"),
        true,
    );
    assert.equal(
        approvals.some((r) => r.approvalId === terminalIds[0]),
        false,
    );
    assert.equal(
        approvals.some((r) => r.approvalId === terminalIds[1]),
        true,
    );
    assert.equal(
        approvals.some((r) => r.approvalId === terminalIds[2]),
        true,
    );
});

test("OAuth approvals reject oversized persisted input before mutating state", async (t) => {
    const { service } = await makeApprovals(t, "oauth-input-limit", { maxInputBytes: 128 });
    await assert.rejects(
        service.registerClient({
            clientId: "oversized",
            clientName: "x".repeat(512),
            redirectUris: ["https://example.test/callback"],
        }),
        /storage limit/u,
    );
    assert.deepEqual(await service.list(), []);
});

test("OAuth approval memory rolls back when a decision cannot be persisted", async (t) => {
    const { storageDir, service } = await makeApprovals(t, "oauth-decision-rollback");
    const request = await service.registerClient({
        clientId: "rollback-client",
        clientName: "Rollback Client",
        redirectUris: [],
    });
    const approvalFile = join(storageDir, "approvals.jsonl");
    await rm(approvalFile, { force: true });
    await mkdir(approvalFile);
    await assert.rejects(service.decide(request.approvalId, "approve", "cli"));
    assert.equal((await service.get(request.approvalId))?.status, "pending");
});

test("OAuth Resource registrations are reference-counted across overlapping Host generations", () => {
    const runtime = makeRuntime("/virtual/oauth-resource-references");
    const oldUrl = new URL("https://mcp.example.test/old/demo/mcp");
    const newUrl = new URL("https://mcp.example.test/new/demo/mcp");
    const oldFirst = runtime.registerResource(oldUrl, config);
    const oldSecond = runtime.registerResource(oldUrl, config);
    const newer = runtime.registerResource(newUrl, config);
    assert.deepEqual(runtime.registeredResources, [oldUrl.href, newUrl.href]);

    oldFirst();
    oldFirst();
    assert.deepEqual(runtime.registeredResources, [oldUrl.href, newUrl.href]);
    newer();
    assert.deepEqual(runtime.registeredResources, [oldUrl.href]);
    oldSecond();
    oldSecond();
    assert.deepEqual(runtime.registeredResources, []);

    const restored = runtime.registerResource(newUrl, config);
    assert.deepEqual(runtime.registeredResources, [newUrl.href]);
    restored();
    assert.deepEqual(runtime.registeredResources, []);
});

test("OIDC preparation is lazy and concurrent first use shares one initialization", async (t) => {
    const storageDir = await tempDir(t, "mcp-oauth-lazy-provider");
    const approvals = new McpOAuthApprovalService(storageDir);
    const warmup = t.mock.method(approvals, "warmup");
    const runtime = makeRuntime(storageDir, { approvals });
    await runtime.prepareApprovals();
    assert.equal(warmup.mock.callCount(), 1);
    assert.throws(() => runtime.provider, /not initialized/u);
    await assert.rejects(access(join(storageDir, "jwks.json")), { code: "ENOENT" });
    const providers = await Promise.all(
        Array.from({ length: 4 }, async () => {
            await runtime.warmup();
            return runtime.provider;
        }),
    );
    assert.equal(warmup.mock.callCount(), 2);
    assert.ok(providers.every((provider) => provider === providers[0]));
    await access(join(storageDir, "jwks.json"));
    await runtime.warmup();
    assert.equal(warmup.mock.callCount(), 2);
});

test("McpOAuthProviderRuntime owns provider lifecycle, resources, metadata, and durable signing keys", async (t) => {
    const storageDir = await tempDir(t, "mcp-oauth-provider-runtime");
    const resource = new URL("https://mcp.example.test/devshell/demo/mcp");
    const runtime = makeRuntime(storageDir, {
        publicBaseUrl: "https://mcp.example.test/devshell/",
        trustProxy: true,
    });
    runtime.registerResource(resource, config);
    await runtime.warmup();
    assert.equal(runtime.basePath, "/devshell");
    assert.equal(runtime.issuerUrl.href, "https://mcp.example.test/devshell/");
    assert.equal(runtime.provider.proxy, true);
    assert.equal(runtime.shouldHandleProviderPath("/.well-known/openid-configuration"), true);
    assert.equal(
        runtime.shouldHandleProviderPath("/.well-known/oauth-protected-resource/devshell/demo/mcp"),
        false,
    );
    assert.equal(runtime.shouldHandleProviderPath("/devshell/authorize"), true);
    assert.equal(runtime.shouldHandleProviderPath("/unrelated"), false);
    assert.deepEqual(runtime.protectedResourceMetadata(resource), {
        authorization_servers: ["https://mcp.example.test/devshell"],
        resource: resource.href,
        resource_documentation: "https://docs.example.test/aromatic",
        resource_name: "aromatic",
        scopes_supported: ["mcp"],
    });
    const firstJwks = await readFile(join(storageDir, "jwks.json"), "utf8");
    if (process.platform !== "win32") {
        assert.equal((await stat(join(storageDir, "jwks.json"))).mode & 0o777, 0o600);
    }
    const reloaded = makeRuntime(storageDir, {
        publicBaseUrl: "https://mcp.example.test/devshell/",
        trustProxy: false,
    });
    reloaded.registerResource(resource, config);
    await reloaded.warmup();
    assert.equal(await readFile(join(storageDir, "jwks.json"), "utf8"), firstJwks);
    assert.equal(reloaded.provider.proxy, false);
});

test("McpOAuthProviderRuntime fails closed before creating provider secrets when storage hardening fails", async (t) => {
    const storageDir = await tempDir(t, "mcp-oauth-storage-security-failure");
    const runtime = makeRuntime(storageDir, {
        storageSecurity: {
            async secureStorage() {
                throw new Error("storage hardening failed");
            },
            async secureFile() {},
        },
    });
    await assert.rejects(runtime.warmup(), /storage hardening failed/iu);
    assert.throws(() => runtime.provider, /not initialized/iu);
    await assert.rejects(
        access(join(storageDir, "jwks.json")),
        (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT",
    );
});

test(
    "MCP OAuth storage uses owner-only Windows ACLs",
    { skip: process.platform === "win32" ? false : "requires Windows DACL semantics" },
    async (t) => {
        const storageDir = await tempDir(t, "mcp-oauth-windows-acl");
        const runtime = makeRuntime(storageDir);
        const resource = new URL("https://mcp.example.test/demo/mcp");
        runtime.registerResource(resource, config);
        await runtime.warmup();
        await upsertAccessToken(runtime, "windows-acl-token", {
            aud: resource.href,
            clientId: "windows-acl-client",
            grantId: "windows-acl-grant",
            scope: "mcp",
        });
        assertOwnerOnlyWindowsAcl(await readWindowsAcl(storageDir), true);
        assertOwnerOnlyWindowsAcl(await readWindowsAcl(join(storageDir, "jwks.json")), false);
        assertOwnerOnlyWindowsAcl(await readWindowsAcl(join(storageDir, "adapter")), false);
        assertOwnerOnlyWindowsAcl(
            await readWindowsAcl(join(storageDir, "adapter", "oidc.sqlite3")),
            false,
        );
    },
);

test("McpOAuthProviderRuntime preserves persisted client scopes without dynamic scope inflation", async (t) => {
    const storageDir = await tempDir(t, "mcp-oauth-legacy-client-scope");
    const adapterDir = join(storageDir, "adapter");
    await mkdir(adapterDir, { recursive: true });
    await writeFile(
        join(adapterDir, "Client.json"),
        JSON.stringify({
            "claude-code": {
                payload: {
                    application_type: "native",
                    client_id: "claude-code",
                    client_name: "Claude Code",
                    grant_types: ["authorization_code", "refresh_token"],
                    redirect_uris: ["http://localhost/callback"],
                    response_types: ["code"],
                    scope: "openid offline_access",
                    token_endpoint_auth_method: "none",
                },
            },
        }),
        "utf8",
    );
    const runtime = makeRuntime(storageDir);
    await runtime.warmup();
    const client = await runtime.provider.Client.find("claude-code");
    assert.notEqual(client, undefined);
    assert.deepEqual(new Set(client!.scope?.split(" ")), new Set(["openid", "offline_access"]));
    const persisted =
        await createMcpOAuthOidcAdapterFactory(adapterDir)("Client").find("claude-code");
    assert.equal(
        persisted?.scope,
        "openid offline_access",
        "persisted client scopes must not be widened to the resource scopes",
    );
});

test("OAuth provider discovery advertises Client ID Metadata Documents without a registration endpoint", async (t) => {
    const runtime = makeRuntime(await tempDir(t, "mcp-oauth-cimd-discovery"));
    await runtime.warmup();
    const server = await startHttpServer(t, runtime.provider.callback());
    assert.equal(runtime.shouldHandleProviderPath("/register"), false);
    assert.equal(
        runtime.shouldHandleProviderPath("/.well-known/oauth-protected-resource/x"),
        false,
    );
    assert.equal(runtime.shouldHandleProviderPath("/token"), true);

    const discovery = await fetch(`${server.origin}/.well-known/openid-configuration`);
    assert.equal(discovery.status, 200);
    const metadata = (await discovery.json()) as Record<string, unknown>;
    assert.equal(metadata.client_id_metadata_document_supported, true);
    assert.equal("registration_endpoint" in metadata, false);

    const register = await fetch(`${server.origin}/register`, {
        body: JSON.stringify({ redirect_uris: ["https://client.example.test/callback"] }),
        headers: { "content-type": "application/json" },
        method: "POST",
    });
    assert.equal(register.status, 404);
    assert.equal((await fetch(`${server.origin}/register/some-client`)).status, 404);
});

test("Client ID Metadata Documents resolve unregistered clients without persisting them", async (t) => {
    const storageDir = await tempDir(t, "mcp-oauth-cimd-resolve");
    const clientId = "https://client.example.test/oauth/client-metadata.json";
    const document = {
        client_id: clientId,
        client_name: "ChatGPT",
        redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
        token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
    };
    const runtime = makeRuntime(storageDir, {
        fetch: cimdFetchFor(clientId, () => jsonDocumentResponse(document)),
    });
    await runtime.warmup();
    const client = await runtime.provider.Client.find(clientId);
    assert.notEqual(client, undefined);
    assert.equal(client!.clientName, "ChatGPT");
    assert.equal(client!.tokenEndpointAuthMethod, "none");
    assert.deepEqual(new Set(client!.grantTypes), new Set(["authorization_code", "refresh_token"]));
    assert.ok(
        (client!.redirectUris ?? []).includes(
            "https://chatgpt.com/connector_platform_oauth_redirect",
        ),
    );
    assert.equal(
        await createMcpOAuthOidcAdapterFactory(join(storageDir, "adapter"))("Client").find(
            clientId,
        ),
        undefined,
    );
});

test("Client ID Metadata Document validation rejects unsafe or invalid documents", async (t) => {
    const clientId = "https://client.example.test/metadata.json";
    const valid = (overrides: Record<string, unknown> = {}) =>
        jsonDocumentResponse({
            client_id: clientId,
            client_name: "Example Client",
            redirect_uris: ["https://client.example.test/callback"],
            ...overrides,
        });
    const cases: Array<[string, () => Response, RegExp]> = [
        [
            clientId,
            () => valid({ client_id: "https://evil.example.test/metadata.json" }),
            /client_id|metadata/iu,
        ],
        [
            clientId,
            () =>
                new Response("not json", {
                    headers: { "content-type": "application/json" },
                    status: 200,
                }),
            /invalid_client|metadata|fetch/iu,
        ],
        [
            clientId,
            () => valid({ padding: "x".repeat(6 * 1024) }),
            /invalid_client|metadata|fetch/iu,
        ],
        [
            clientId,
            () =>
                new Response("", {
                    headers: { location: "https://elsewhere.example.test/" },
                    status: 302,
                }),
            /invalid_client|metadata|fetch/iu,
        ],
        [
            clientId,
            () => valid({ token_endpoint_auth_method: "client_secret_basic" }),
            /metadata|secret/iu,
        ],
        [clientId, () => valid({ client_secret: "s3cr3t" }), /invalid_client|secret/iu],
        [clientId, () => valid({ client_uri: "http://client.example.test/" }), /metadata|https/iu],
        [
            `${clientId}?probe=1`,
            () => valid({ client_id: `${clientId}?probe=1` }),
            /allowed|client/iu,
        ],
    ];
    for (const [id, respond, pattern] of cases) {
        const storageDir = await tempDir(t, "mcp-oauth-cimd-reject");
        const runtime = makeRuntime(storageDir, { fetch: cimdFetchFor(id, respond) });
        await runtime.warmup();
        await assert.rejects(runtime.provider.Client.find(id), pattern);
    }
});

test("Client ID Metadata Document fetch must reject loopback addresses via socket-level SSRF protection", async (t) => {
    const storageDir = await tempDir(t, "mcp-oauth-cimd-ssrf");
    const { origin } = await startHttpServer(t, (_request, response) => response.end("{}"));
    const clientId = `https://${new URL(origin).host}/metadata.json`;
    const runtime = makeRuntime(storageDir);
    await runtime.warmup();
    await assert.rejects(runtime.provider.Client.find(clientId), (error: unknown) => {
        let cursor: unknown = error;
        for (let depth = 0; depth < 8 && cursor instanceof Error; depth += 1) {
            if (/special-use|SSRF/iu.test(cursor.message)) return true;
            cursor = cursor.cause;
        }
        return false;
    });
});

test("Client ID Metadata Document scope is enforced strictly at authorization", async (t) => {
    const clientId = "https://client.example.test/scope-metadata.json";
    const redirectUri = "https://client.example.test/callback";
    const runtime = makeRuntime(await tempDir(t, "mcp-oauth-cimd-scope"), {
        fetch: cimdFetchFor(clientId, () =>
            jsonDocumentResponse({
                client_id: clientId,
                client_name: "Narrow Client",
                redirect_uris: [redirectUri],
                scope: "openid",
            }),
        ),
    });
    await runtime.warmup();
    const { origin } = await startHttpServer(t, runtime.provider.callback());
    const response = await fetch(
        authorizeUrl(origin, {
            client_id: clientId,
            code_challenge: "B".repeat(43),
            code_challenge_method: "S256",
            redirect_uri: redirectUri,
            response_type: "code",
            scope: "openid mcp",
            state: "narrow-scope-state",
        }),
        { redirect: "manual" },
    );
    assert.equal(response.status, 303);
    assert.match(response.headers.get("location") ?? "", /error=invalid_scope/u);
});

test("OAuth interaction reports approval capacity exhaustion with 429", async (t) => {
    const storageDir = await tempDir(t, "mcp-oauth-cimd-capacity");
    const clientId = "https://client.example.test/capacity-metadata.json";
    const redirectUri = "https://client.example.test/callback";
    const approvals = new McpOAuthApprovalService(storageDir, { maxPendingRegistrations: 1 });
    const runtime = makeRuntime(storageDir, {
        approvals,
        fetch: cimdFetchFor(clientId, () =>
            jsonDocumentResponse({
                client_id: clientId,
                client_name: "Capacity Client",
                redirect_uris: [redirectUri],
            }),
        ),
    });
    runtime.registerResource(new URL("https://mcp.example.test/capacity/mcp"), config);
    const { origin } = await startInteractionServer(t, runtime, approvals, { mode: "tui" });
    await approvals.registerClient({
        clientId: "pending-client",
        clientName: "Pending Client",
        redirectUris: ["https://pending.example.test/callback"],
    });
    const authResponse = await fetch(
        authorizeUrl(origin, {
            client_id: clientId,
            code_challenge: "B".repeat(43),
            code_challenge_method: "S256",
            redirect_uri: redirectUri,
            resource: "https://mcp.example.test/capacity/mcp",
            response_type: "code",
            scope: "openid",
            state: "capacity-state",
        }),
        { redirect: "manual" },
    );
    assert.equal(authResponse.status, 303);
    const interactionCookie = readResponseCookieHeader(authResponse.headers);
    const page = await fetch(new URL(authResponse.headers.get("location") ?? "", origin), {
        headers: interactionCookie.length === 0 ? {} : { cookie: interactionCookie },
        redirect: "manual",
    });
    assert.equal(page.status, 429);
    assert.equal(page.headers.get("retry-after"), "60");
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    assert.equal(page.headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(page.headers.get("cache-control"), "no-store");
});

test("McpOAuthInteraction sets anti-clickjacking headers and locks out token mode after 5 failed attempts", async (t) => {
    const storageDir = await tempDir(t, "mcp-oauth-token-lockout");
    const approvals = new McpOAuthApprovalService(storageDir);
    const clientId = "https://client.example.test/lockout-client.json";
    const redirectUri = "https://client.example.test/callback";
    const runtime = makeRuntime(storageDir, {
        approvals,
        fetch: async () =>
            jsonDocumentResponse({
                client_id: clientId,
                client_name: "Lockout Client",
                redirect_uris: [redirectUri],
            }),
    });
    runtime.registerResource(new URL("https://mcp.example.test/demo/mcp"), config);
    const { origin } = await startInteractionServer(t, runtime, approvals, {
        mode: "token",
        token: "correct-approval-token",
    });
    const authResponse = await fetch(
        authorizeUrl(origin, {
            client_id: clientId,
            code_challenge: "C".repeat(43),
            code_challenge_method: "S256",
            redirect_uri: redirectUri,
            resource: "https://mcp.example.test/demo/mcp",
            response_type: "code",
            scope: "openid",
            state: "lockout-state",
        }),
        { redirect: "manual" },
    );
    assert.equal(authResponse.status, 303);
    const interactionUrl = new URL(authResponse.headers.get("location") ?? "", origin);
    const interactionCookie = readResponseCookieHeader(authResponse.headers);
    const postToken = (approvalToken: string) =>
        fetch(interactionUrl, {
            body: new URLSearchParams({ approvalToken }),
            headers: { cookie: interactionCookie },
            method: "POST",
            redirect: "manual",
        });

    const getPage = await fetch(interactionUrl, {
        headers: { cookie: interactionCookie },
        redirect: "manual",
    });
    assert.equal(getPage.status, 200);
    assert.equal(getPage.headers.get("x-frame-options"), "DENY");
    assert.equal(getPage.headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(getPage.headers.get("cache-control"), "no-store");

    for (let attempt = 1; attempt <= 4; attempt += 1) {
        const wrong = await postToken(`wrong-${attempt}`);
        assert.equal(wrong.status, 403);
        assert.equal(wrong.headers.get("x-frame-options"), "DENY");
        assert.equal(wrong.headers.get("cache-control"), "no-store");
    }

    const lockedOut = await postToken("wrong-5");
    assert.equal(lockedOut.status, 303);
    assert.equal(lockedOut.headers.get("x-frame-options"), "DENY");
    assert.equal(lockedOut.headers.get("cache-control"), "no-store");

    assert.equal((await postToken("correct-approval-token")).status, 303);
    const resumed = await fetch(new URL(lockedOut.headers.get("location") ?? "", origin), {
        headers: { cookie: interactionCookie },
        redirect: "manual",
    });
    assert.equal(resumed.status, 303);
    assert.match(resumed.headers.get("location") ?? "", /error=access_denied/u);

    const afterLockout = await postToken("correct-approval-token");
    assert.equal(afterLockout.status, 400);
    assert.equal(afterLockout.headers.get("x-frame-options"), "DENY");
});

test("OAuth resource verification rejects tokens with missing or malformed audience", async (t) => {
    const runtime = makeRuntime(await tempDir(t, "mcp-oauth-audience"));
    const resource = new URL("https://mcp.example.test/demo/mcp");
    runtime.registerResource(resource, config);
    await runtime.warmup();
    const base = { clientId: "client-audience-test", scope: "mcp" };
    await upsertAccessToken(runtime, "missing-audience", base);
    await upsertAccessToken(runtime, "malformed-audience", { ...base, aud: "not a URL" });
    await assert.rejects(
        runtime.verifyAccessToken(resource, "missing-audience"),
        /resource|audience|invalid/iu,
    );
    await assert.rejects(
        runtime.verifyAccessToken(resource, "malformed-audience"),
        /resource|audience|invalid/iu,
    );
});

test("OAuth resource verification rejects tokens missing required resource scopes", async (t) => {
    const runtime = makeRuntime(await tempDir(t, "mcp-oauth-scope"));
    const resource = new URL("https://mcp.example.test/demo/mcp");
    runtime.registerResource(resource, config);
    await runtime.warmup();
    await upsertAccessToken(runtime, "insufficient-scope", {
        aud: resource.href,
        clientId: "client-scope-test",
        scope: "openid",
    });
    await assert.rejects(runtime.verifyAccessToken(resource, "insufficient-scope"), /scope/iu);
});

test("OAuth provider reports destroyed access-token identity to long-lived resource listeners", async (t) => {
    const runtime = makeRuntime(await tempDir(t, "mcp-oauth-revocation-event"));
    const resource = new URL("https://mcp.example.test/demo/mcp");
    runtime.registerResource(resource, config);
    await runtime.warmup();
    const revocations: Array<{ grantId: string }> = [];
    t.after(runtime.onAccessRevoked((revocation) => revocations.push(revocation)));
    await upsertAccessToken(runtime, "revocable-access", {
        aud: resource.href,
        clientId: "client-revocation-test",
        grantId: "grant-revocation-test",
        jti: "revocable-access",
        scope: "mcp",
    });
    const token = await runtime.provider.AccessToken.find("revocable-access");
    assert.notEqual(token, undefined);
    await token!.destroy();
    assert.deepEqual(revocations, [{ grantId: "grant-revocation-test" }]);
});

test("McpOAuthInteraction renders escaped approval state with the configured base path", async (t) => {
    const html = await renderInteractionPage(
        t,
        "mcp-oauth-interaction",
        { accountId: "aromatic<admin>", basePath: "/devshell" },
        {
            accountId: "aromatic<admin>",
            clientName: "Client <script>",
            redirectUris: [
                "http://127.0.0.1:33418/callback",
                "https://app.example.test/callback?a=<b>",
            ],
            requestedResources: [
                {
                    indicator: "https://mcp.example.test/demo/mcp?a=<b>",
                    scopes: ["mcp", "write<all>"],
                },
            ],
            requiredScopes: ["openid", "mcp"],
        },
    );
    assert.match(html, /Client &lt;script&gt;/u);
    assert.match(html, /aromatic&lt;admin&gt;/u);
    assert.match(html, /write&lt;all&gt;/u);
    assert.match(html, /\/devshell\/oauth\/approvals\/approval-1/u);
    assert.doesNotMatch(html, /Client <script>/u);
    assert.match(html, /127\.0\.0\.1:33418/u);
    assert.match(html, /app\.example\.test/u);
    assert.doesNotMatch(
        html,
        /client only redirects to localhost/iu,
        "a mixed redirect set is not localhost-only",
    );
    assert.match(html, /Connections → OAuth Approvals/u);
    assert.match(html, /devshell oauth approve approval-1/u);
    assert.match(html, /Waiting for approval/u);
    assert.doesNotMatch(html, /<button/u);
});

test("McpOAuthInteraction renders approved registration as a reload flow", async (t) => {
    const html = await renderInteractionPage(
        t,
        "mcp-oauth-registration-page",
        {},
        {
            approvalId: "approval-registration",
            approvalKind: "registration",
            approvalStatus: "approved",
            promptName: "login",
            requiredScopes: [],
        },
    );
    assert.match(html, /Approved\. Continuing/u);
    assert.match(html, /window\.location\.reload\(\)/u);
    assert.doesNotMatch(html, /fetch\(/u);
    assert.doesNotMatch(html, /<button/u);
});

test("McpOAuthInteraction renders a static approval token form in token mode", async (t) => {
    const html = await renderInteractionPage(
        t,
        "mcp-oauth-token-approval-page",
        { approval: { mode: "token", token: "0123456789abcdef0123456789abcdef" } },
        {
            approvalId: "approval-token",
            approvalMode: "token",
            approvalTokenConfigured: true,
        },
    );
    assert.match(html, /name="approvalToken"/u);
    assert.match(html, />Approve<\/button>/u);
    assert.doesNotMatch(html, /Connections → OAuth Approvals/u);
});

test("McpOAuthInteraction warns when a client only uses localhost redirect URIs", async (t) => {
    const html = await renderInteractionPage(
        t,
        "mcp-oauth-localhost-warning",
        {},
        {
            approvalId: "approval-localhost",
            clientName: "Local Client",
            redirectUris: ["http://127.0.0.1:33418/callback"],
        },
    );
    assert.match(html, /127\.0\.0\.1:33418/u);
    assert.match(html, /client only redirects to localhost/iu);
});

test("OIDC SQLite adapter serializes concurrent updates without losing records", async (t) => {
    const storageDir = await tempDir(t, "mcp-oauth-adapter");
    const adapter = createMcpOAuthOidcAdapterFactory(storageDir)("Client");
    await Promise.all(
        Array.from({ length: 64 }, (_, index) =>
            adapter.upsert(`client-${index}`, { clientId: `client-${index}` } as never, 3600),
        ),
    );
    for (let index = 0; index < 64; index += 1) {
        assert.equal((await adapter.find(`client-${index}`))?.clientId, `client-${index}`);
    }
    if (process.platform !== "win32") {
        assert.equal((await stat(join(storageDir, "oidc.sqlite3"))).mode & 0o777, 0o600);
    }
});

test("OIDC SQLite adapters prepare shared storage once before model writes", async (t) => {
    const storageDir = await tempDir(t, "mcp-oauth-adapter-security");
    const prepared: string[] = [];
    const factory = createMcpOAuthOidcAdapterFactory(storageDir, async (path) => {
        prepared.push(path);
    });
    await factory("Client").upsert("client", { clientId: "client" } as never, 3600);
    await factory("AccessToken").upsert(
        "token",
        { clientId: "client", kind: "AccessToken" } as never,
        3600,
    );
    await factory("Client").upsert("client-2", { clientId: "client-2" } as never, 3600);
    assert.deepEqual(prepared, [storageDir]);
});

test("OIDC SQLite adapters share durable model state and preserve it after a failed preparation", async (t) => {
    const storageDir = await tempDir(t, "mcp-oauth-adapter-cache");
    let failStorage = false;
    const secureStorage = async () => {
        if (failStorage) throw new Error("secure storage failed");
    };
    const first = createMcpOAuthOidcAdapterFactory(storageDir, secureStorage)("AccessToken");
    const second = createMcpOAuthOidcAdapterFactory(storageDir, secureStorage)("AccessToken");

    await first.upsert(
        "stable",
        { clientId: "client-stable", nested: { value: "original" } } as never,
        3600,
    );
    const shared = await second.find("stable");
    assert.equal(shared?.clientId, "client-stable");
    (shared as { nested?: { value?: string } }).nested!.value = "mutated";
    assert.equal(
        ((await first.find("stable")) as { nested?: { value?: string } })?.nested?.value,
        "original",
    );

    failStorage = true;
    await assert.rejects(
        createMcpOAuthOidcAdapterFactory(
            storageDir,
            secureStorage,
        )("AccessToken").upsert("failed", { clientId: "client-failed" } as never, 3600),
        /secure storage failed/u,
    );
    failStorage = false;

    assert.equal(await first.find("failed"), undefined);
    assert.equal((await second.find("stable"))?.clientId, "client-stable");

    await Promise.all(
        Array.from({ length: 32 }, (_, index) =>
            (index % 2 === 0 ? first : second).upsert(
                `shared-${index}`,
                { clientId: `client-${index}` } as never,
                3600,
            ),
        ),
    );
    for (let index = 0; index < 32; index += 1) {
        assert.equal((await first.find(`shared-${index}`))?.clientId, `client-${index}`);
    }
});

interface WindowsAclSnapshot {
    currentSid: string;
    ownerSid: string;
    protected: boolean;
    rules: Array<{ identitySid: string; inherited: boolean; rights: string; type: string }>;
}

async function readWindowsAcl(path: string): Promise<WindowsAclSnapshot> {
    const script = [
        "$path = $env:PORTABLE_DEVSHELL_TEST_ACL_PATH",
        "$acl = if ([System.IO.Directory]::Exists($path)) { [System.IO.Directory]::GetAccessControl($path) } else { [System.IO.File]::GetAccessControl($path) }",
        "$sidType = [System.Security.Principal.SecurityIdentifier]",
        "$rules = @($acl.Access | ForEach-Object {",
        "  [pscustomobject]@{",
        "    identitySid = $_.IdentityReference.Translate($sidType).Value",
        "    inherited = $_.IsInherited",
        "    rights = $_.FileSystemRights.ToString()",
        "    type = $_.AccessControlType.ToString()",
        "  }",
        "})",
        "[pscustomobject]@{",
        "  currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
        "  ownerSid = $acl.GetOwner($sidType).Value",
        "  protected = $acl.AreAccessRulesProtected",
        "  rules = $rules",
        "} | ConvertTo-Json -Depth 4 -Compress",
    ].join("\n");
    const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
        { env: { ...process.env, PORTABLE_DEVSHELL_TEST_ACL_PATH: path }, windowsHide: true },
    );
    return JSON.parse(stdout) as WindowsAclSnapshot;
}

function assertOwnerOnlyWindowsAcl(snapshot: WindowsAclSnapshot, requireProtected: boolean): void {
    assert.equal(snapshot.ownerSid, snapshot.currentSid);
    if (requireProtected) assert.equal(snapshot.protected, true);
    assert.ok(snapshot.rules.length > 0);
    for (const rule of snapshot.rules) {
        assert.equal(rule.identitySid, snapshot.currentSid);
        assert.equal(rule.type, "Allow");
        assert.match(rule.rights, /FullControl/u);
    }
}
