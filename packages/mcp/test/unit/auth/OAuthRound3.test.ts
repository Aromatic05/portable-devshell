import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createMcpOAuthOidcAdapterFactory } from "../../../src/oauth/provider/Adapter.ts";
import { McpOAuthApprovalService } from "../../../src/oauth/interaction/Approval.ts";
import { McpOAuthProviderRuntime } from "../../../src/oauth/provider/Provider.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";
import {
    betaConfig,
    betaOAuth,
    betaResource,
    oidcRequest,
    seedAccess,
    seedRefresh,
} from "../../support/BetaOAuth.ts";

async function tempDir(t: TestContext, prefix: string): Promise<string> {
    const dir = await createTestTempDirectory(prefix);
    t.after(() => rm(dir, { force: true, recursive: true }));
    return dir;
}

test("round3 OAuth audience isolation rejects sibling, prefix, origin and malformed multi-audience substitutions", async (t) => {
    const runtime = betaOAuth(await tempDir(t, "round3-audience"));
    await runtime.warmup();
    const audiences = [
        "http://mcp.example.test/other/mcp",
        "http://mcp.example.test/demo/mcp-evil",
        "http://evil.example.test/demo/mcp",
        "https://mcp.example.test/demo/mcp",
        [betaResource.href, "not-a-resource"],
    ];
    for (const [index, aud] of audiences.entries()) {
        const id = `audience-${index}`;
        await seedAccess(runtime, id, { aud });
        await assert.rejects(
            runtime.verifyAccessToken(betaResource, id),
            /audience/iu,
            `audience case ${index}: ${JSON.stringify(aud)}`,
        );
    }
    await seedAccess(runtime, "multi", {
        aud: ["http://mcp.example.test/other/mcp", betaResource.href],
    });
    assert.equal(
        (await runtime.verifyAccessToken(betaResource, "multi")).clientId,
        "round3-client",
    );
});

test("round3 OAuth latest resource scope generation wins and out-of-order release restores the remaining generation", async (t) => {
    const runtime = betaOAuth(await tempDir(t, "round3-scopes"));
    await runtime.warmup();
    await seedAccess(runtime, "old-scope");
    const releaseMiddle = runtime.registerResource(betaResource, {
        ...betaConfig,
        requiredScopes: ["middle"],
    });
    const releaseLatest = runtime.registerResource(betaResource, {
        ...betaConfig,
        requiredScopes: ["latest"],
    });
    await seedAccess(runtime, "latest-scope", { scope: "latest" });
    await assert.rejects(runtime.verifyAccessToken(betaResource, "old-scope"), /scope/iu);
    assert.deepEqual((await runtime.verifyAccessToken(betaResource, "latest-scope")).scopes, [
        "latest",
    ]);
    releaseMiddle();
    await assert.rejects(runtime.verifyAccessToken(betaResource, "old-scope"), /scope/iu);
    releaseLatest();
    releaseMiddle();
    assert.deepEqual((await runtime.verifyAccessToken(betaResource, "old-scope")).scopes, ["mcp"]);
    await assert.rejects(runtime.verifyAccessToken(betaResource, "latest-scope"), /scope/iu);
});

test("round3 OAuth rejects token exp at the current second even while its adapter record remains live", async (t) => {
    const runtime = betaOAuth(await tempDir(t, "round3-expiry"));
    await runtime.warmup();
    await seedAccess(runtime, "expired", { exp: Math.floor(Date.now() / 1000) });
    assert.ok(await runtime.provider.AccessToken.adapter.find("expired"));
    await assert.rejects(runtime.verifyAccessToken(betaResource, "expired"), /expired/iu);
    await seedAccess(runtime, "live");
    assert.equal((await runtime.verifyAccessToken(betaResource, "live")).grantId, "round3-grant");
});

test("round3 OAuth first-party client identity and refresh survive issuer reconstruction without widening scope", async (t) => {
    const directory = await tempDir(t, "round3-client-restart");
    let runtime = betaOAuth(directory);
    await runtime.warmup();
    const seeded = await seedRefresh(runtime);
    const readClient = () =>
        createMcpOAuthOidcAdapterFactory(join(directory, "adapter"))("Client").find(
            seeded.clientId,
        );
    const before = await readClient();
    runtime = betaOAuth(directory);
    await runtime.warmup();
    assert.equal(
        await runtime.registerFirstPartyWebClient("http://mcp.example.test/callback-a", ["mcp"]),
        seeded.clientId,
    );
    assert.deepEqual(await readClient(), before);
    const wrongClient = await runtime.registerFirstPartyWebClient(
        "http://mcp.example.test/callback-b",
        ["mcp"],
    );
    const wrong = await oidcRequest(runtime, "/token", {
        grant_type: "refresh_token",
        refresh_token: seeded.token,
        client_id: wrongClient,
    });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error, "invalid_grant");
    const expanded = await oidcRequest(runtime, "/token", {
        grant_type: "refresh_token",
        refresh_token: seeded.token,
        client_id: seeded.clientId,
        scope: "mcp admin",
    });
    assert.equal(expanded.status, 400);
    assert.equal(expanded.body.error, "invalid_scope");
    const correct = await oidcRequest(runtime, "/token", {
        grant_type: "refresh_token",
        refresh_token: seeded.token,
        client_id: seeded.clientId,
    });
    assert.equal(correct.status, 200);
    assert.notEqual(correct.body.refresh_token, seeded.token);
    assert.equal(
        (await runtime.verifyAccessToken(betaResource, correct.body.access_token!)).clientId,
        seeded.clientId,
    );
});

test("round3 OAuth wrong-client revocation cannot revoke another client's refresh or access token", async (t) => {
    const runtime = betaOAuth(await tempDir(t, "round3-revoke-owner"));
    await runtime.warmup();
    const owner = await seedRefresh(runtime, "owner");
    const other = await seedRefresh(runtime, "other");
    assert.equal(
        (
            await oidcRequest(runtime, "/revoke", {
                token: owner.token,
                token_type_hint: "refresh_token",
                client_id: other.clientId,
            })
        ).status,
        200,
    );
    assert.ok(await runtime.provider.RefreshToken.find(owner.token));
    const refreshed = await oidcRequest(runtime, "/token", {
        grant_type: "refresh_token",
        refresh_token: owner.token,
        client_id: owner.clientId,
    });
    assert.equal(refreshed.status, 200);
    assert.equal(
        (await runtime.verifyAccessToken(betaResource, refreshed.body.access_token!)).grantId,
        owner.grantId,
    );
    assert.equal(
        (
            await oidcRequest(runtime, "/revoke", {
                token: refreshed.body.refresh_token!,
                token_type_hint: "refresh_token",
                client_id: owner.clientId,
            })
        ).status,
        200,
    );
    await assert.rejects(
        runtime.verifyAccessToken(betaResource, refreshed.body.access_token!),
        /invalid|expired/iu,
    );
    assert.ok(await runtime.provider.RefreshToken.find(other.token));
});

test("round3 OAuth sequential reuse of rotated refresh revokes the successor grant and emits its revocation identity", async (t) => {
    const runtime = betaOAuth(await tempDir(t, "round3-refresh-replay"));
    await runtime.warmup();
    const owner = await seedRefresh(runtime);
    const revoked: string[] = [];
    t.after(runtime.onAccessRevoked(({ grantId }) => revoked.push(grantId)));
    const fields = {
        grant_type: "refresh_token",
        refresh_token: owner.token,
        client_id: owner.clientId,
    };
    const first = await oidcRequest(runtime, "/token", fields);
    assert.equal(first.status, 200);
    assert.equal(
        (await runtime.verifyAccessToken(betaResource, first.body.access_token!)).grantId,
        owner.grantId,
    );
    const replay = await oidcRequest(runtime, "/token", fields);
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error, "invalid_grant");
    assert.equal(revoked.includes(owner.grantId), true);
    await assert.rejects(
        runtime.verifyAccessToken(betaResource, first.body.access_token!),
        /invalid|expired/iu,
    );
    assert.equal(await runtime.provider.RefreshToken.find(first.body.refresh_token!), undefined);
});

const cimdClientId = "https://client.example.test/metadata.json";
const cimdMetadata = (name: string, id = cimdClientId) => ({
    client_id: id,
    client_name: name,
    redirect_uris: ["https://client.example.test/callback"],
    scope: "mcp",
});
const cimdDoc = (value: unknown, etag: string) =>
    new Response(JSON.stringify(value), {
        headers: { "content-type": "application/json", "cache-control": "max-age=3600", etag },
    });
function cimdRuntime(directory: string, fetchImpl: typeof globalThis.fetch) {
    const result = new McpOAuthProviderRuntime({
        approvals: new McpOAuthApprovalService(directory),
        config: betaConfig,
        fetch: fetchImpl,
        publicBaseUrl: "http://mcp.example.test/",
        storageDir: directory,
    });
    result.registerResource(betaResource, betaConfig);
    return result;
}

test("round3 CIMD old in-flight ETag generation cannot poison the new provider's client metadata cache", async (t) => {
    const directory = await tempDir(t, "round3-cimd-generation");
    let calls = 0;
    let releaseOld!: () => void;
    let enterOld!: () => void;
    const oldReady = new Promise<void>((r) => {
        enterOld = r;
    });
    const oldGate = new Promise<void>((r) => {
        releaseOld = r;
    });
    const oauth = cimdRuntime(directory, async (input) => {
        assert.equal(String(input), cimdClientId);
        if (++calls === 1) {
            enterOld();
            await oldGate;
            return cimdDoc(cimdMetadata("Old generation"), '"v1"');
        }
        return cimdDoc(cimdMetadata("New generation"), '"v2"');
    });
    await oauth.warmup();
    const oldProvider = oauth.provider;
    const oldLookup = oldProvider.Client.find(cimdClientId);
    await oldReady;
    try {
        const release = oauth.registerResource(new URL("http://mcp.example.test/other/mcp"), {
            ...betaConfig,
            requiredScopes: ["new-scope"],
        });
        assert.notEqual(oauth.provider, oldProvider);
        assert.equal(
            (await oauth.provider.Client.find(cimdClientId))?.clientName,
            "New generation",
        );
        releaseOld();
        assert.equal((await oldLookup)?.clientName, "Old generation");
        assert.equal(
            (await oauth.provider.Client.find(cimdClientId))?.clientName,
            "New generation",
        );
        assert.equal(calls, 2);
        release();
    } finally {
        releaseOld();
        await oldLookup;
    }
});

test("round3 CIMD issuer restart rejects stale 304 and wrong-client metadata before accepting a fresh document", async (t) => {
    const directory = await tempDir(t, "round3-cimd-restart");
    const first = cimdRuntime(directory, async () =>
        cimdDoc(cimdMetadata("Before restart"), '"v1"'),
    );
    await first.warmup();
    assert.equal((await first.provider.Client.find(cimdClientId))?.clientName, "Before restart");
    let mode = "304";
    let calls = 0;
    const restarted = cimdRuntime(directory, async () => {
        calls++;
        if (mode === "304") return new Response(null, { status: 304, headers: { etag: '"v1"' } });
        if (mode === "wrong-client")
            return cimdDoc(
                cimdMetadata("Attacker", "https://attacker.example.test/metadata.json"),
                '"v2"',
            );
        return cimdDoc(cimdMetadata("After restart"), '"v3"');
    });
    await restarted.warmup();
    await assert.rejects(restarted.provider.Client.find(cimdClientId), {
        error: "invalid_client",
        error_description: "client_id metadata document fetch failed",
    });
    mode = "wrong-client";
    await assert.rejects(restarted.provider.Client.find(cimdClientId), {
        error: "invalid_client_metadata",
        error_description:
            "client_id metadata document client_id does not match the expected value",
    });
    mode = "valid";
    assert.equal((await restarted.provider.Client.find(cimdClientId))?.clientName, "After restart");
    assert.equal(calls, 3);
});
