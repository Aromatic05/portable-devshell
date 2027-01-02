import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { HARNESS_WS_SUBPROTOCOL } from "@portable-devshell/harness-contracts";
import WebSocket from "ws";

import { HarnessDaemon } from "../src/Daemon.js";
import { DomainRouteRegistry, inferRpcScope } from "../src/gateways/client/DomainRouteRegistry.js";
import { WsTicketStore } from "../src/gateways/client/WsTicketStore.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

function openRpcWs(url: string, headers?: Record<string, string>): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, [HARNESS_WS_SUBPROTOCOL], headers ? { headers } : undefined);
        ws.once("open", () => resolve(ws));
        ws.once("error", (err) => reject(err));
        ws.once("unexpected-response", (_req, res) => {
            reject(new Error(`HTTP ${res.statusCode}`));
        });
    });
}

function openPlainWs(url: string, headers?: Record<string, string>): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, headers ? { headers } : undefined);
        ws.once("open", () => resolve(ws));
        ws.once("error", (err) => reject(err));
        ws.once("unexpected-response", (_req, res) => {
            reject(new Error(`HTTP ${res.statusCode}`));
        });
    });
}

function rpcCall(
    ws: WebSocket,
    method: string,
    params?: Record<string, unknown>,
): Promise<{
    readonly ok: boolean;
    readonly result?: unknown;
    readonly error?: { code: string; message: string };
}> {
    const id = `req_${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve, reject) => {
        const onMsg = (raw: WebSocket.RawData) => {
            const msg = JSON.parse(raw.toString("utf8")) as {
                type?: string;
                id?: string;
                ok?: boolean;
                result?: unknown;
                error?: { code: string; message: string };
            };
            if (msg.type === "res" && msg.id === id) {
                ws.off("message", onMsg);
                resolve({ ok: Boolean(msg.ok), result: msg.result, error: msg.error });
            }
        };
        ws.on("message", onMsg);
        ws.send(
            JSON.stringify({ type: "req", id, method, ...(params ? { params } : {}) }),
            (err) => {
                if (err) {
                    ws.off("message", onMsg);
                    reject(err);
                }
            },
        );
    });
}

describe("WsTicketStore & DomainRouteRegistry scopes", () => {
    it("issues one-time tickets, rejects replay/expiry/wrong-purpose, and bounds capacity", () => {
        let now = 1_000;
        const store = new WsTicketStore({ ttlMs: 30_000, maxPending: 3, now: () => now });

        const issued = store.issue("operate", "rpc");
        assert.equal(issued.scope, "operate");
        assert.equal(issued.expiresAt, 31_000);
        // Wrong purpose rejected without authenticating
        assert.equal(store.consume(issued.ticket, "terminal"), undefined);
        // First valid consume succeeds
        const consumed = store.consume(issued.ticket, "rpc");
        assert.equal(consumed?.scope, "operate");
        // Replay (2nd consume) fails
        assert.equal(store.consume(issued.ticket, "rpc"), undefined);

        // Expiry rejection
        const expiring = store.issue("read", "rpc");
        now += 30_000;
        assert.equal(store.consume(expiring.ticket, "rpc"), undefined);

        // Bounded capacity (evicts oldest)
        const t1 = store.issue("read", "rpc");
        const t2 = store.issue("read", "rpc");
        const t3 = store.issue("read", "rpc");
        const t4 = store.issue("read", "rpc");
        assert.equal(store.size, 3);
        assert.equal(store.consume(t1.ticket, "rpc"), undefined);
        assert.ok(store.consume(t2.ticket, "rpc"));
        assert.ok(store.consume(t3.ticket, "rpc"));
        assert.ok(store.consume(t4.ticket, "rpc"));
    });

    it("infers route scopes and enforces privilege hierarchy in DomainRouteRegistry", async () => {
        const reg = new DomainRouteRegistry();
        const stub = () => ({ ok: true }) as never;
        reg.register("sync.bootstrap", stub, { mutating: false });
        reg.register("threads.transcript", stub, { mutating: false });
        reg.register("threads.send", stub, { mutating: true });
        reg.register("providers.create", stub, { mutating: true });
        reg.register("projects.delete", stub, { mutating: true });
        reg.register("workspace.gitDiff", stub, { mutating: false });

        assert.equal(reg.getRouteScope("sync.bootstrap"), "read");
        assert.equal(reg.getRouteScope("threads.transcript"), "read");
        assert.equal(reg.getRouteScope("workspace.gitDiff"), "read");
        assert.equal(reg.getRouteScope("threads.send"), "operate");
        assert.equal(reg.getRouteScope("providers.create"), "admin");
        assert.equal(reg.getRouteScope("projects.delete"), "admin");
        assert.equal(inferRpcScope("workspace.trustHook"), "admin");
        assert.equal(reg.getRouteScope("workspace.trustHook"), "admin");

        const signal = new AbortController().signal;
        assert.deepEqual(await reg.dispatch("sync.bootstrap", {}, { signal, scope: "read" }), {
            ok: true,
        });
        await assert.rejects(
            () => reg.dispatch("threads.send", {}, { signal, scope: "read" }),
            /403|Forbidden/iu,
        );
        assert.deepEqual(await reg.dispatch("threads.send", {}, { signal, scope: "operate" }), {
            ok: true,
        });
        await assert.rejects(
            () => reg.dispatch("providers.create", {}, { signal, scope: "operate" }),
            /403|Forbidden/iu,
        );
        assert.deepEqual(await reg.dispatch("providers.create", {}, { signal, scope: "admin" }), {
            ok: true,
        });
    });

    it("gateway issues one-time WS tickets and enforces read/operate/admin scopes over WS & HTTP", async () => {
        const dataDir = makeTempDir("harness-ticket-scope-");
        const adminTok = "admin-secret-token";
        const operateTok = "operate-secret-token";
        const readTok = "read-secret-token";

        const daemon = new HarnessDaemon({
            host: "127.0.0.1",
            port: 0,
            token: adminTok,
            scopedTokens: { [operateTok]: "operate", [readTok]: "read" },
            wsTicketTtlMs: 80,
            dataDir,
            drivers: [],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        const started = await daemon.start();
        const baseUrl = started.url;
        const wsBase = baseUrl.replace(/^http:/u, "ws:");

        try {
            daemon.providers.createDriver({
                id: "drv-test",
                name: "Test Provider",
                kind: "native",
            });
            const proj = daemon.projects.create({ name: "Demo", path: dataDir });
            const sess = daemon.sessions.createSession({ projectId: proj.id });

            // Unauthenticated ticket request fails 401
            const unauthTicket = await fetch(`${baseUrl}/api/auth/ws-ticket`, { method: "POST" });
            assert.equal(unauthTicket.status, 401);

            // Invalid purpose rejected 400
            const badPurpose = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${adminTok}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({ purpose: "bogus" }),
            });
            assert.equal(badPurpose.status, 400);

            // Non-object JSON body (null) must not crash with 500
            const nullBody = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${readTok}`,
                    "content-type": "application/json",
                },
                body: "null",
            });
            assert.equal(nullBody.status, 200);
            assert.equal(nullBody.headers.get("cache-control"), "no-store");
            const nullBodyText = await nullBody.text();
            assert.ok(!nullBodyText.includes(readTok));
            assert.equal((JSON.parse(nullBodyText) as { scope: string }).scope, "read");

            // Read token attempting scope escalation in request body still receives read scope
            const escalateRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${readTok}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({ purpose: "rpc", scope: "admin" }),
            });
            assert.equal(escalateRes.status, 200);
            assert.equal(((await escalateRes.json()) as { scope: string }).scope, "read");

            // Exhaustive scope audit across every registered RPC route
            const registeredMethods = daemon.gateway.routes.listMethods();
            assert.ok(registeredMethods.length > 50);
            for (const method of registeredMethods) {
                const scope = daemon.gateway.routes.getRouteScope(method);
                if (method.startsWith("providers.auth") || method === "projects.delete") {
                    assert.equal(scope, "admin", `${method} must require admin`);
                }
            }
            assert.equal(daemon.gateway.routes.getRouteScope("workspace.getPrStatus"), "operate");
            assert.equal(daemon.gateway.routes.getRouteScope("skills.refresh"), "read");

            const issueTicket = async (
                tok: string,
                purpose: "rpc" | "terminal" | "auth-terminal",
            ) => {
                const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${tok}`,
                        "content-type": "application/json",
                    },
                    body: JSON.stringify({ purpose }),
                });
                assert.equal(res.status, 200);
                return (await res.json()) as { ticket: string; expiresAt: number; scope: string };
            };

            // 1. Wrong-purpose ticket rejected on /rpc with 401
            const termTicket = await issueTicket(adminTok, "terminal");
            await assert.rejects(
                () => openRpcWs(`${wsBase}/rpc?ticket=${encodeURIComponent(termTicket.ticket)}`),
                /HTTP 401/,
            );

            // 2. Expired ticket rejected with 401
            const expTicket = await issueTicket(adminTok, "rpc");
            await new Promise((r) => setTimeout(r, 110));
            await assert.rejects(
                () => openRpcWs(`${wsBase}/rpc?ticket=${encodeURIComponent(expTicket.ticket)}`),
                /HTTP 401/,
            );

            // 3. Read-scoped ticket: connects once, replay fails 401, enforces read-only RPCs
            const readTicket = await issueTicket(readTok, "rpc");
            assert.equal(readTicket.scope, "read");
            const readWs = await openRpcWs(
                `${wsBase}/rpc?ticket=${encodeURIComponent(readTicket.ticket)}`,
            );
            try {
                // Replay of consumed ticket fails 401
                await assert.rejects(
                    () =>
                        openRpcWs(`${wsBase}/rpc?ticket=${encodeURIComponent(readTicket.ticket)}`),
                    /HTTP 401/,
                );

                const boot = await rpcCall(readWs, "sync.bootstrap");
                assert.equal(boot.ok, true);
                const transcript = await rpcCall(readWs, "threads.transcript", {
                    threadId: sess.thread.id,
                });
                assert.equal(transcript.ok, true);

                const sendBlocked = await rpcCall(readWs, "threads.send", {
                    threadId: sess.thread.id,
                    prompt: "hello",
                });
                assert.equal(sendBlocked.ok, false);
                assert.equal(sendBlocked.error?.code, "auth.forbidden");

                const provBlocked = await rpcCall(readWs, "providers.create", {
                    name: "X",
                    kind: "native",
                });
                assert.equal(provBlocked.ok, false);
                assert.equal(provBlocked.error?.code, "auth.forbidden");
            } finally {
                readWs.close();
            }

            // 4. Operate-scoped ticket: can mutate threads/sessions, blocked on admin routes
            const opTicket = await issueTicket(operateTok, "rpc");
            assert.equal(opTicket.scope, "operate");
            const opWs = await openRpcWs(
                `${wsBase}/rpc?ticket=${encodeURIComponent(opTicket.ticket)}`,
            );
            try {
                const updated = await rpcCall(opWs, "sessions.update", {
                    sessionId: sess.session.id,
                    title: "Renamed by operator",
                });
                assert.equal(updated.ok, true);

                const sendRes = await rpcCall(opWs, "threads.send", {
                    threadId: sess.thread.id,
                    prompt: "hi",
                });
                // Not blocked by auth.forbidden (may fail downstream because no drivers configured)
                assert.notEqual(sendRes.error?.code, "auth.forbidden");

                const provBlocked = await rpcCall(opWs, "providers.create", {
                    name: "Y",
                    kind: "native",
                });
                assert.equal(provBlocked.ok, false);
                assert.equal(provBlocked.error?.code, "auth.forbidden");

                const delProjBlocked = await rpcCall(opWs, "projects.delete", {
                    projectId: proj.id,
                });
                assert.equal(delProjBlocked.ok, false);
                assert.equal(delProjBlocked.error?.code, "auth.forbidden");
            } finally {
                opWs.close();
            }

            // 5. Admin-scoped ticket: succeeds on admin RPCs
            const adminTicket = await issueTicket(adminTok, "rpc");
            const adminWs = await openRpcWs(
                `${wsBase}/rpc?ticket=${encodeURIComponent(adminTicket.ticket)}`,
            );
            try {
                const createdProv = await rpcCall(adminWs, "providers.create", {
                    name: "Admin Provider",
                    kind: "native",
                });
                assert.equal(createdProv.ok, true);
            } finally {
                adminWs.close();
            }

            // 6. Legacy ?token= fallback still works
            const legacyWs = await openRpcWs(`${wsBase}/rpc?token=${encodeURIComponent(readTok)}`);
            try {
                assert.equal((await rpcCall(legacyWs, "sync.bootstrap")).ok, true);
            } finally {
                legacyWs.close();
            }

            // 7. HTTP & terminal WS scope enforcement
            const readUpload = await fetch(`${baseUrl}/api/attachments`, {
                method: "POST",
                headers: { authorization: `Bearer ${readTok}`, "content-type": "text/plain" },
                body: "nope",
            });
            assert.equal(readUpload.status, 403);

            const opUpload = await fetch(`${baseUrl}/api/attachments`, {
                method: "POST",
                headers: { authorization: `Bearer ${operateTok}`, "content-type": "text/plain" },
                body: "hello",
            });
            assert.equal(opUpload.status, 201);
            const uploaded = (await opUpload.json()) as { id: string };

            const readDownload = await fetch(`${baseUrl}/api/attachments/${uploaded.id}`, {
                headers: { authorization: `Bearer ${readTok}` },
            });
            assert.equal(readDownload.status, 200);

            const opAdmin = await fetch(`${baseUrl}/api/admin/reload-web-dist`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${operateTok}`,
                    "content-type": "application/json",
                },
                body: "{}",
            });
            assert.equal(opAdmin.status, 403);

            const adminReload = await fetch(`${baseUrl}/api/admin/reload-web-dist`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${adminTok}`,
                    "content-type": "application/json",
                },
                body: "{}",
            });
            assert.equal(adminReload.status, 200);

            // Terminal WS requires operate; auth-terminal requires admin
            const readTermTicket = await issueTicket(readTok, "terminal");
            await assert.rejects(
                () =>
                    openPlainWs(
                        `${wsBase}/ws/terminal?sessionId=${sess.session.id}&ticket=${encodeURIComponent(readTermTicket.ticket)}`,
                    ),
                /HTTP 403/,
            );
            const opAuthTermTicket = await issueTicket(operateTok, "auth-terminal");
            await assert.rejects(
                () =>
                    openPlainWs(
                        `${wsBase}/ws/auth-terminal?flowId=f1&ticket=${encodeURIComponent(opAuthTermTicket.ticket)}`,
                    ),
                /HTTP 403/,
            );
        } finally {
            await daemon.stop();
        }
    });

    it("enforces Origin and application/json CSRF checks on /api/auth/ws-ticket in tokenless local mode", async () => {
        const dataDir = makeTempDir("harness-ticket-csrf-");
        const daemon = new HarnessDaemon({
            host: "127.0.0.1",
            port: 0,
            dataDir,
            drivers: [],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        const started = await daemon.start();
        try {
            const badOrigin = await fetch(`${started.url}/api/auth/ws-ticket`, {
                method: "POST",
                headers: {
                    origin: "https://evil.example",
                    "content-type": "application/json",
                },
                body: JSON.stringify({ purpose: "rpc" }),
            });
            assert.equal(badOrigin.status, 403);

            const badCt = await fetch(`${started.url}/api/auth/ws-ticket`, {
                method: "POST",
                headers: {
                    origin: started.url,
                    "content-type": "text/plain",
                },
                body: JSON.stringify({ purpose: "rpc" }),
            });
            assert.equal(badCt.status, 415);

            const okRes = await fetch(`${started.url}/api/auth/ws-ticket`, {
                method: "POST",
                headers: {
                    origin: started.url,
                    "content-type": "application/json",
                },
                body: JSON.stringify({ purpose: "rpc" }),
            });
            assert.equal(okRes.status, 200);
            assert.equal(okRes.headers.get("cache-control"), "no-store");
            const payload = (await okRes.json()) as { ticket: string; scope: string };
            assert.equal(payload.scope, "admin");
            assert.ok(payload.ticket.length >= 20);
        } finally {
            await daemon.stop();
        }
    });
});
