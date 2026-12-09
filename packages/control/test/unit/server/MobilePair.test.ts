import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
    createDefaultControlConfig,
    parseMobilePairUri,
} from "@portable-devshell/shared";

import { ControlHttpServer } from "../../../src/server/http/index.js";
import { ControlWebSessionService } from "../../../src/server/web/auth/Session.js";
import {
    ControlWebRuntime,
    resolveMobilePairWebUrl,
} from "../../../src/server/web/Runtime.js";

describe("Control mobile pairing", () => {
    it("issues single-use expiring pairing codes and sets session cookies on redeem", async () => {
        let now = 1_700_000_000_000;
        const http = new ControlHttpServer();
        const lease = http.acquire({ listenHost: "127.0.0.1", listenPort: 0 });
        const sessions = new ControlWebSessionService({
            auth: { mode: "token", token: "secret-master-token" },
            now: () => now,
        });
        const uninstall = sessions.install(lease);
        await lease.start();
        try {
            const addr = lease.address;
            assert.ok(addr !== null && typeof addr !== "string");
            const base = `http://127.0.0.1:${addr.port}/web`;

            const issued = sessions.issueMobilePairCode(60_000);
            assert.ok(issued.code.length >= 16);

            // Redeem succeeds once and sets devshell_web_session cookie
            const okResp = await fetch(`${base}/mobile-pair/redeem`, {
                body: JSON.stringify({ code: issued.code }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            });
            assert.equal(okResp.status, 200);
            const setCookie = okResp.headers.get("set-cookie") ?? "";
            assert.ok(setCookie.includes("devshell_web_session="));

            // Cookie authenticates GET /web/session
            const cookieHeader = setCookie.split(";")[0]!;
            const checkResp = await fetch(`${base}/session`, {
                headers: { Cookie: cookieHeader },
            });
            assert.deepEqual(await checkResp.json(), {
                auth: "token",
                authenticated: true,
            });

            // Reusing the same code fails (single-use)
            const replayResp = await fetch(`${base}/mobile-pair/redeem`, {
                body: JSON.stringify({ code: issued.code }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            });
            assert.equal(replayResp.status, 401);

            // Expired code fails
            const expiring = sessions.issueMobilePairCode(5_000);
            now += 6_000;
            const expiredResp = await fetch(`${base}/mobile-pair/redeem`, {
                body: JSON.stringify({ code: expiring.code }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            });
            assert.equal(expiredResp.status, 401);
        } finally {
            uninstall();
            sessions.stop();
            await lease.dispose();
        }
    });

    it("issues and redeems single-use pairing codes in oauth2 mode without requiring a second OAuth approval", async () => {
        let now = 1_700_000_000_000;
        const http = new ControlHttpServer();
        const lease = http.acquire({ listenHost: "127.0.0.1", listenPort: 0 });
        const sessions = new ControlWebSessionService({
            auth: {
                mode: "oauth2",
                oauth2: {
                    requiredScopes: ["devshell:read"],
                    resourceName: "Portable DevShell",
                },
            },
            now: () => now,
        });
        const uninstall = sessions.install(lease);
        await lease.start();
        try {
            const addr = lease.address;
            assert.ok(addr !== null && typeof addr !== "string");
            const base = `http://127.0.0.1:${addr.port}/web`;

            // Missing or unknown code is rejected in oauth2 mode
            const invalidResp = await fetch(`${base}/mobile-pair/redeem`, {
                body: JSON.stringify({ code: "not-a-valid-code" }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            });
            assert.equal(invalidResp.status, 401);

            const issued = sessions.issueMobilePairCode(60_000);
            assert.ok(issued.code.length >= 16);

            // Redeem succeeds once and sets devshell_web_session cookie for oauth2 mode
            const okResp = await fetch(`${base}/mobile-pair/redeem`, {
                body: JSON.stringify({ code: issued.code }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            });
            assert.equal(okResp.status, 200);
            assert.deepEqual(await okResp.json(), {
                auth: "oauth2",
                authenticated: true,
            });
            const setCookie = okResp.headers.get("set-cookie") ?? "";
            assert.ok(setCookie.includes("devshell_web_session="));

            // Cookie authenticates GET /web/session directly without OAuth redirect
            const cookieHeader = setCookie.split(";")[0]!;
            const checkResp = await fetch(`${base}/session`, {
                headers: { Cookie: cookieHeader },
            });
            assert.deepEqual(await checkResp.json(), {
                auth: "oauth2",
                authenticated: true,
            });

            // Reusing the same code fails (single-use)
            const replayResp = await fetch(`${base}/mobile-pair/redeem`, {
                body: JSON.stringify({ code: issued.code }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            });
            assert.equal(replayResp.status, 401);

            // Expired code fails
            const expiring = sessions.issueMobilePairCode(5_000);
            now += 6_000;
            const expiredResp = await fetch(`${base}/mobile-pair/redeem`, {
                body: JSON.stringify({ code: expiring.code }),
                headers: { "Content-Type": "application/json" },
                method: "POST",
            });
            assert.equal(expiredResp.status, 401);
        } finally {
            uninstall();
            sessions.stop();
            await lease.dispose();
        }
    });

    it("includes a single-use pairing code in ControlWebRuntime.createMobilePair for oauth2 mode", () => {
        const tempDir = mkdtempSync(join(tmpdir(), "devshell-mobile-pair-oauth2-"));
        const base = createDefaultControlConfig();
        const config = {
            ...base,
            mcp: { ...base.mcp, enabled: false },
            web: {
                ...base.web,
                auth: {
                    mode: "oauth2" as const,
                    oauth2: {
                        requiredScopes: ["devshell:read"],
                        resourceName: "Portable DevShell",
                    },
                },
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 0,
                publicBaseUrl: "https://my-shell.example.com",
            },
        };
        const http = new ControlHttpServer();
        const runtime = new ControlWebRuntime({
            config,
            extensions: { generationDirectory: () => "" } as never,
            http,
            mcp: {
                oauthApproval: config.mcp.oauth2,
                oauthResource: () => ({}) as never,
            },
            oauthDirectory: tempDir,
        });
        try {
            const pair = runtime.createMobilePair(config);
            assert.equal(pair.authMode, "oauth2");
            assert.equal(pair.source, "public");
            assert.equal(pair.url, "https://my-shell.example.com/web/");
            assert.ok(pair.code !== undefined && pair.code.length >= 16);
            assert.ok(pair.expiresAt !== undefined);
            assert.deepEqual(parseMobilePairUri(pair.pairUri), {
                authMode: "oauth2",
                code: pair.code,
                url: "https://my-shell.example.com/web/",
            });
        } finally {
            runtime.stop();
            rmSync(tempDir, { force: true, recursive: true });
        }
    });

    it("resolves public URL first, then shared MCP public URL, then LAN/local fallback", () => {
        const base = createDefaultControlConfig();
        const withPublic = {
            ...base,
            web: {
                ...base.web,
                enabled: true,
                publicBaseUrl: "https://my-shell.trycloudflare.com",
            },
        };
        assert.deepEqual(resolveMobilePairWebUrl(withPublic), {
            source: "public",
            url: "https://my-shell.trycloudflare.com/web/",
        });

        const withSharedMcpPublic = {
            ...base,
            mcp: {
                ...base.mcp,
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 43110,
                publicBaseUrl: "https://shared.example.com",
            },
            web: {
                ...base.web,
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 43110,
                publicBaseUrl: "http://127.0.0.1:43110",
            },
        };
        assert.deepEqual(resolveMobilePairWebUrl(withSharedMcpPublic), {
            source: "public",
            url: "https://shared.example.com/web/",
        });

        const localOnly = {
            ...base,
            mcp: { ...base.mcp, enabled: false },
            web: {
                ...base.web,
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 43110,
                publicBaseUrl: "",
            },
        };
        assert.deepEqual(resolveMobilePairWebUrl(localOnly), {
            source: "local",
            url: "http://127.0.0.1:43110/web/",
        });
    });
});
