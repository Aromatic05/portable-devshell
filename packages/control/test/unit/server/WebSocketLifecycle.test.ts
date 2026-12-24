import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import test from "node:test";

import { HttpHost } from "@portable-devshell/mcp/testing";
import { CONTROL_REMOTE_RPC_SUBPROTOCOL, ReverseSseChannel } from "@portable-devshell/shared";
import WebSocket from "ws";

import type { ControlHttpLease } from "../../../src/server/http/Api.ts";
import { ControlWebOAuthFlow } from "../../../src/server/web/auth/OAuth.ts";
import { ControlWebSessionService } from "../../../src/server/web/auth/Session.ts";
import { ControlWebSocketListener } from "../../../src/server/web/Socket.ts";

class FakeServerResponse extends EventEmitter {
    writableEnded = false;
    endError?: Error;
    writeError?: Error;
    writeResult = true;
    readonly writes: string[] = [];

    end(): void {
        if (this.endError !== undefined) throw this.endError;
        this.writableEnded = true;
    }

    write(value: string): boolean {
        if (this.writeError !== undefined) throw this.writeError;
        this.writes.push(value);
        return this.writeResult;
    }
}

test("reverse SSE commits upstream sequence only after ordered raw payload delivery", () => {
    const response = new FakeServerResponse();
    const channel = new ReverseSseChannel(response as unknown as ServerResponse);
    const values: string[] = [];
    channel.onData((data) => values.push(Buffer.from(data).toString("utf8")));

    assert.throws(() => channel.acceptUpstream(2, Buffer.from("gap").toString("base64")), /gap/iu);
    assert.equal(channel.acceptedUpstreamSeq, 0);

    const encoded = Buffer.from("response").toString("base64");
    assert.equal(channel.acceptUpstream(1, encoded), 1);
    assert.deepEqual(values, ["response"]);
    channel.close();
});

test("reverse SSE write failures close the channel", async () => {
    const response = new FakeServerResponse();
    response.writeError = new Error("SSE write failed");
    const channel = new ReverseSseChannel(response as unknown as ServerResponse);
    const closed = new Promise<Error | undefined>((resolve) => channel.onClose(resolve));

    await assert.rejects(channel.write(Buffer.from("request")), /SSE write failed/iu);
    assert.match((await closed)?.message ?? "", /SSE write failed/iu);
    await assert.rejects(channel.write(Buffer.from("request")), /disconnected/iu);
});

test("reverse SSE heartbeat write failures close the channel", async () => {
    const response = new FakeServerResponse();
    response.writeError = new Error("heartbeat write failed");
    const channel = new ReverseSseChannel(response as unknown as ServerResponse, 0, {
        heartbeatIntervalMs: 1,
        now: () => 42,
    });
    const closed = new Promise<Error | undefined>((resolve) => channel.onClose(resolve));

    assert.match((await closed)?.message ?? "", /heartbeat write failed/iu);
});

test("reverse SSE close reports response.end failures", async () => {
    const response = new FakeServerResponse();
    response.endError = new Error("SSE end failed");
    const channel = new ReverseSseChannel(response as unknown as ServerResponse);
    const closed = new Promise<Error | undefined>((resolve) => channel.onClose(resolve));

    channel.close();

    assert.match((await closed)?.message ?? "", /SSE end failed/iu);
});

test("reverse SSE removes temporary drain listeners after backpressure clears", async () => {
    const response = new FakeServerResponse();
    response.writeResult = false;
    const channel = new ReverseSseChannel(response as unknown as ServerResponse);

    const sent = channel.write(Buffer.from("request"));
    assert.equal(response.listenerCount("drain"), 1);
    assert.equal(response.listenerCount("error"), 2);
    response.emit("drain");
    await sent;

    assert.equal(response.listenerCount("drain"), 0);
    assert.equal(response.listenerCount("error"), 1);
    channel.close();
});

test("reverse SSE rejects a backpressured send when the response closes", async () => {
    const response = new FakeServerResponse();
    response.writeResult = false;
    const channel = new ReverseSseChannel(response as unknown as ServerResponse);

    const sent = channel.write(Buffer.from("request"));
    assert.equal(response.listenerCount("close"), 2);
    response.emit("close");

    await assert.rejects(sent, /closed before drain/iu);
    assert.equal(response.listenerCount("drain"), 0);
    assert.equal(response.listenerCount("error"), 1);
    assert.equal(response.listenerCount("close"), 0);
});

test("ControlWebOAuthFlow enforces STATE_TTL_MS in callback and caps pending states", async (t) => {
    const http = new HttpHost({ listenHost: "127.0.0.1", listenPort: 0 });
    let now = 1_000_000;
    const origFetch = globalThis.fetch;
    let tokenCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith("http://127.0.0.1:")) {
            return await origFetch(input, init);
        }
        if (url.endsWith("/.well-known/openid-configuration")) {
            return new Response(
                JSON.stringify({
                    authorization_endpoint: "https://idp.example/authorize",
                    token_endpoint: "https://idp.example/token",
                }),
                { status: 200 },
            );
        }
        tokenCalls += 1;
        return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
    }) as typeof fetch;
    t.after(() => {
        globalThis.fetch = origFetch;
    });

    await http.start();
    t.after(() => http.stop());
    const address = http.address;
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const config = { requiredScopes: ["web"], resourceName: "demo" };
    const flow = new ControlWebOAuthFlow({
        basePath: "/web",
        config,
        now: () => now,
        ownsProvider: false,
        protectedResource: {
            issuerUrl: new URL("https://idp.example"),
            protectedResourceMetadata: () => ({}),
            registerFirstPartyWebClient: async () => "client-1",
            registerResource: () => () => undefined,
            verifyAccessToken: async () => ({ active: true }),
        } as never,
        publicBaseUrl: baseUrl,
        sessions: new ControlWebSessionService({
            auth: { mode: "oauth2", oauth2: config },
            basePath: "/web",
        }),
    });
    const uninstall = flow.install(http as unknown as ControlHttpLease);
    await flow.warmup();
    t.after(() => {
        uninstall();
        flow.close();
    });

    const startOne = async () => {
        const res = await fetch(`${baseUrl}/web/oauth/start`, { redirect: "manual" });
        assert.equal(res.status, 302);
        const location = new URL(res.headers.get("location")!);
        const state = location.searchParams.get("state")!;
        const cookie = res.headers.get("set-cookie")!.split(";", 1)[0]!;
        return { cookie, state };
    };

    // 1. Expired state rejected with 400 in callback without any intervening /oauth/start
    const expired = await startOne();
    now += 10 * 60 * 1_000 + 1;
    const expiredCb = await fetch(
        `${baseUrl}/web/oauth/callback?code=abc&state=${encodeURIComponent(expired.state)}`,
        { headers: { cookie: expired.cookie } },
    );
    assert.equal(expiredCb.status, 400);
    assert.equal(tokenCalls, 0);

    // 2. Cap evicts oldest pending state after 256 concurrent starts
    const first = await startOne();
    for (let i = 0; i < 256; i += 1) {
        await startOne();
    }
    const evictedCb = await fetch(
        `${baseUrl}/web/oauth/callback?code=abc&state=${encodeURIComponent(first.state)}`,
        { headers: { cookie: first.cookie } },
    );
    assert.equal(evictedCb.status, 400);
    assert.equal(tokenCalls, 0);
});

test("ControlWebSocketListener clamps >32-bit authorization expiry timers without premature disconnect", async (t) => {
    const http = new HttpHost({ listenHost: "127.0.0.1", listenPort: 0 });
    const sessions = new ControlWebSessionService({ auth: { mode: "none" }, basePath: "/web" });
    const listener = new ControlWebSocketListener({
        access: {
            authorize: async () => ({
                expiresAtMs: Date.now() + 30 * 24 * 60 * 60 * 1_000,
                key: "long-lived-session",
                kind: "browser" as const,
            }),
            onRevoked: () => () => undefined,
        },
        http,
        sessions,
    });
    const acceptedChannels: Array<{ close(): void }> = [];
    await listener.start(({ channel }) => {
        acceptedChannels.push(channel);
    });
    await http.start();
    t.after(async () => {
        for (const ch of acceptedChannels) ch.close();
        await listener.close();
        await http.stop();
    });

    const address = http.address;
    assert.ok(address && typeof address !== "string");
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/web/rpc`, [
        CONTROL_REMOTE_RPC_SUBPROTOCOL,
    ]);
    await new Promise<void>((resolve, reject) => {
        ws.once("error", reject);
        ws.once("open", resolve);
    });
    // Wait briefly — an unclamped 30-day setTimeout overflows 32-bit int and fires in 1ms!
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(ws.readyState, WebSocket.OPEN);
    ws.terminate();
});

test("ControlWebSocketListener rejects cookie-authenticated WS upgrades with missing Origin or cross-site Sec-Fetch-Site", async (t) => {
    const http = new HttpHost({ listenHost: "127.0.0.1", listenPort: 0 });
    const sessions = new ControlWebSessionService({ auth: { mode: "none" }, basePath: "/web" });
    const listener = new ControlWebSocketListener({ http, sessions });
    await listener.start(() => undefined);
    await http.start();
    t.after(async () => {
        await listener.close();
        await http.stop();
    });

    const address = http.address;
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const login = await fetch(`${baseUrl}/web/session`, { method: "POST" });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")!.split(";", 1)[0]!;

    const expectUpgradeStatus = (headers: Record<string, string>) =>
        new Promise<number>((resolve, reject) => {
            const ws = new WebSocket(
                `ws://127.0.0.1:${address.port}/web/rpc`,
                [CONTROL_REMOTE_RPC_SUBPROTOCOL],
                { headers },
            );
            ws.once("open", () => {
                ws.terminate();
                reject(new Error("Expected WS upgrade rejection"));
            });
            ws.once("unexpected-response", (_req, res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
            });
            ws.once("error", () => undefined);
        });

    // Missing Origin on cookie-authenticated WS upgrade -> 403
    assert.equal(await expectUpgradeStatus({ cookie }), 403);
    // Cross-site Sec-Fetch-Site -> 403
    assert.equal(
        await expectUpgradeStatus({ cookie, origin: baseUrl, "sec-fetch-site": "cross-site" }),
        403,
    );
    // Scheme mismatch on Origin -> 403
    assert.equal(
        await expectUpgradeStatus({ cookie, origin: baseUrl.replace(/^http:/u, "https:") }),
        403,
    );
    // Valid Origin -> 101 open
    const okWs = new WebSocket(
        `ws://127.0.0.1:${address.port}/web/rpc`,
        [CONTROL_REMOTE_RPC_SUBPROTOCOL],
        { headers: { cookie, origin: baseUrl } },
    );
    await new Promise<void>((resolve, reject) => {
        okWs.once("error", reject);
        okWs.once("open", resolve);
    });
    okWs.terminate();
});
