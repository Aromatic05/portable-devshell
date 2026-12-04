import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createTestTempDirectory } from "../../../../test/TestTempDirectory.ts";

import { ControlWebSessionService } from "../../src/server/web/auth/Session.ts";

test("ControlWebSessionService persists 30-day Lax sessions across restarts and removes them on logout", async () => {
    const dir = await createTestTempDirectory("devshell-web-session-persist");
    const storageFile = join(dir, "web-sessions.json");
    try {
        const first = new ControlWebSessionService({
            auth: {
                mode: "oauth2",
                oauth2: { requiredScopes: ["web"], resourceName: "web" },
            },
            basePath: "/web",
            secureCookie: true,
            storageFile,
        });
        const cookieHeader = first.createSessionCookie();
        assert.ok(cookieHeader.includes("SameSite=Lax"));
        assert.ok(cookieHeader.includes("Max-Age=2592000"));
        const cookiePair = cookieHeader.split(";")[0]!;

        // Verify 30-day TTL (> 2^31-1 ms) does not overflow setTimeout and expire immediately.
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 30));
        assert.equal(
            first.authorize({ headers: { cookie: cookiePair } } as never),
            true,
        );

        // Simulate Control restart: stop() keeps persisted sessions on disk.
        first.stop();

        const restarted = new ControlWebSessionService({
            auth: {
                mode: "oauth2",
                oauth2: { requiredScopes: ["web"], resourceName: "web" },
            },
            basePath: "/web",
            secureCookie: true,
            storageFile,
        });
        assert.equal(
            restarted.authorize({ headers: { cookie: cookiePair } } as never),
            true,
        );

        // Switching auth mode must not reuse sessions issued under a different mode.
        const differentMode = new ControlWebSessionService({
            auth: { mode: "token", token: "other-token" },
            basePath: "/web",
            storageFile,
        });
        assert.equal(
            differentMode.authorize({
                headers: { cookie: cookiePair },
            } as never),
            false,
        );
        differentMode.stop();

        // Explicit clear/revocation removes the session from disk as well.
        restarted.clear();
        restarted.stop();

        const afterLogout = new ControlWebSessionService({
            auth: {
                mode: "oauth2",
                oauth2: { requiredScopes: ["web"], resourceName: "web" },
            },
            basePath: "/web",
            secureCookie: true,
            storageFile,
        });
        assert.equal(
            afterLogout.authorize({ headers: { cookie: cookiePair } } as never),
            false,
        );
        afterLogout.stop();
    } finally {
        await rm(dir, { force: true, recursive: true });
    }
});

test("ControlWebSessionService invalidates persisted sessions when web auth token rotates", async () => {
    const dir = await createTestTempDirectory("devshell-web-session-rotate");
    const storageFile = join(dir, "web-sessions.json");
    try {
        const first = new ControlWebSessionService({
            auth: { mode: "token", token: "initial-secret-token" },
            basePath: "/web",
            storageFile,
        });
        const cookiePair = first.createSessionCookie().split(";")[0]!;
        assert.equal(
            first.authorize({ headers: { cookie: cookiePair } } as never),
            true,
        );
        first.stop();

        // Same token after restart restores session.
        const sameToken = new ControlWebSessionService({
            auth: { mode: "token", token: "initial-secret-token" },
            basePath: "/web",
            storageFile,
        });
        assert.equal(
            sameToken.authorize({ headers: { cookie: cookiePair } } as never),
            true,
        );
        sameToken.stop();

        // Rotated token after restart MUST invalidate old sessions.
        const rotatedToken = new ControlWebSessionService({
            auth: { mode: "token", token: "rotated-secret-token" },
            basePath: "/web",
            storageFile,
        });
        assert.equal(
            rotatedToken.authorize({ headers: { cookie: cookiePair } } as never),
            false,
        );
        rotatedToken.stop();
    } finally {
        await rm(dir, { force: true, recursive: true });
    }
});
