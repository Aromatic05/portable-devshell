import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { McpAuthProviderToken } from "@portable-devshell/mcp/testing";

test("token auth provider accepts a single case-insensitive Bearer credential and hashes its client id", () => {
    const token = "secret-token-secret-token-secret-token";
    const provider = new McpAuthProviderToken(token);
    const expectedClientId = `token:${createHash("sha256").update(token).digest("hex")}`;

    assert.deepEqual(provider.authenticate(`Bearer ${token}`), {
        clientId: expectedClientId,
        scopes: [],
        token,
    });
    assert.deepEqual(provider.authenticate(`bearer ${token}`), {
        clientId: expectedClientId,
        scopes: [],
        token,
    });
    assert.equal(provider.authorize(`BEARER ${token}`), true);
    assert.equal(provider.authorize("Bearer attacker-selected-token-value-0000"), false);
});

test("token auth provider rejects missing, empty, wrong-scheme, and multi-token headers", () => {
    const provider = new McpAuthProviderToken("secret-token-secret-token-secret-token");

    for (const header of [
        undefined,
        "",
        "Bearer",
        "Bearer ",
        "Basic secret-token",
        "Bearer first second",
        "Bearer first\tsecond",
    ]) {
        assert.equal(provider.authenticate(header), undefined);
        assert.equal(provider.authorize(header), false);
    }
});
