import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createDefaultControlConfig } from "@portable-devshell/shared";

import { ControlHttpServer } from "../../../src/server/http/index.js";
import { ControlWebSessionService } from "../../../src/server/web/auth/Session.js";
import { resolveMobilePairWebUrl } from "../../../src/server/web/Runtime.js";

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
