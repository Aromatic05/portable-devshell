import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { HarnessDaemon } from "../src/Daemon.js";
import { sanitizeTrigger } from "../src/domains/automation/AutomationDomain.js";
import { sanitizeBot } from "../src/domains/channel/ChannelDomain.js";
import { sanitizeDriver } from "../src/domains/provider/ProviderDomain.js";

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

describe("daemon security & reliability regressions (B12 / B13 / B14 / B15 / B18 / B19)", () => {
    it("B12: workspace readFile and writeFile reject symlink escapes outside root", async () => {
        const dataDir = makeTempDir("harness-b12-data-");
        const outsideDir = makeTempDir("harness-b12-outside-");
        const workspaceDir = makeTempDir("harness-b12-ws-");
        const secretPath = join(outsideDir, "secret.txt");
        writeFileSync(secretPath, "top-secret", "utf8");
        symlinkSync(secretPath, join(workspaceDir, "leak.txt"));
        symlinkSync(outsideDir, join(workspaceDir, "escape-dir"));

        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            const target = { instance: "local", path: workspaceDir };
            await assert.rejects(
                () => daemon.workspace.readFile(target, "leak.txt"),
                /escapes workspace root/iu,
            );
            await assert.rejects(
                () => daemon.workspace.writeFile(target, "escape-dir/pwn.txt", "bad"),
                /escapes workspace root/iu,
            );
        } finally {
            await daemon.stop();
        }
    });

    it("B13 / B14 / B15 / B19: gateway enforces auth, redacts secrets, hardens active attachments, and verifies callback secrets", async () => {
        const dataDir = makeTempDir("harness-b13-data-");
        const token = "test-gateway-token-123";
        const daemon = new HarnessDaemon({
            host: "127.0.0.1",
            port: 0,
            token,
            dataDir,
            drivers: [],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        const started = await daemon.start();
        const baseUrl = started.url;

        try {
            // B13: /api/health rejects unauthenticated requests when token is configured
            const unauthHealth = await fetch(`${baseUrl}/api/health`);
            assert.equal(unauthHealth.status, 401);
            const authHealth = await fetch(`${baseUrl}/api/health`, {
                headers: { authorization: `Bearer ${token}` },
            });
            assert.equal(authHealth.status, 200);

            // B15: provider, channel, and trigger secrets are redacted by sanitizers
            const drv = daemon.providers.createDriver({
                id: "prov-secret",
                name: "Secret Provider",
                kind: "native",
                apiKey: "sk-real-secret-value",
            });
            assert.equal(sanitizeDriver(drv).apiKey, undefined);

            const bot = daemon.channels.createBot({
                name: "Webhook Bot",
                platform: "webhook",
                config: {
                    secret: "wh-sec-123",
                    botToken: "bot-tok-456",
                    token: "ENV_TOKEN_REF",
                },
            });
            const safeBot = sanitizeBot(bot);
            assert.equal(safeBot.config.secret, undefined);
            assert.equal(safeBot.config.botToken, undefined);
            assert.equal(safeBot.config.token, "ENV_TOKEN_REF");

            // B19: callback trigger redacts secret and rejects mismatched secret with 401
            const proj = daemon.projects.create({ name: "P", path: dataDir });
            const sess = daemon.sessions.createSession({ projectId: proj.id });
            const trig = daemon.automation.createTrigger({
                sessionId: sess.session.id,
                name: "Hook",
                kind: "callback",
                prompt: "run hook",
                callbackSecret: "cb-secret-xyz",
            });
            assert.ok(trig.callbackToken);
            assert.equal(sanitizeTrigger(trig).callbackSecret, undefined);

            const badHook = await fetch(`${baseUrl}/api/callbacks/${trig.callbackToken}`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-callback-secret": "wrong" },
                body: JSON.stringify({ event: "ping" }),
            });
            assert.equal(badHook.status, 401);

            // B14: active MIME attachments (HTML) require auth and force download + nosniff + sandbox
            const uploadRes = await fetch(`${baseUrl}/api/attachments`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${token}`,
                    "content-type": "text/html",
                    "x-filename": "evil.html",
                },
                body: "<script>alert(1)</script>",
            });
            assert.equal(uploadRes.status, 201);
            const uploaded = (await uploadRes.json()) as { id: string };

            const unauthDownload = await fetch(`${baseUrl}/api/attachments/${uploaded.id}`);
            assert.equal(unauthDownload.status, 401);

            const authDownload = await fetch(`${baseUrl}/api/attachments/${uploaded.id}`, {
                headers: { authorization: `Bearer ${token}` },
            });
            assert.equal(authDownload.status, 200);
            assert.equal(authDownload.headers.get("x-content-type-options"), "nosniff");
            assert.equal(authDownload.headers.get("content-security-policy"), "sandbox");
            assert.match(authDownload.headers.get("content-disposition") ?? "", /^attachment/iu);
        } finally {
            await daemon.stop();
        }
    });

    it("B18: McpGateway wires AbortSignal to tool handlers and aborts on disconnect", async () => {
        const dataDir = makeTempDir("harness-b18-data-");
        const daemon = new HarnessDaemon({
            host: "127.0.0.1",
            port: 0,
            token: "tok",
            dataDir,
            drivers: [],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        let aborted = false;
        let sawSignal = false;
        let resolveStarted!: () => void;
        const startedTool = new Promise<void>((r) => (resolveStarted = r));

        const unregister = daemon.toolRegistry.register({
            domain: "test",
            tools: [
                {
                    name: "test_abortable",
                    description: "blocks until aborted",
                    inputSchema: { type: "object", properties: {} },
                    tier: "direct",
                    async execute(_args, ctx) {
                        sawSignal = ctx.signal instanceof AbortSignal;
                        resolveStarted();
                        await new Promise<void>((resolve) => {
                            const timer = setTimeout(resolve, 2_000);
                            if (ctx.signal.aborted) {
                                clearTimeout(timer);
                                aborted = true;
                                resolve();
                                return;
                            }
                            ctx.signal.addEventListener(
                                "abort",
                                () => {
                                    clearTimeout(timer);
                                    aborted = true;
                                    resolve();
                                },
                                { once: true },
                            );
                        });
                        return { output: "cancelled" };
                    },
                },
            ],
        });

        const started = await daemon.start();
        const scope = daemon.mcpGateway.allocateScope({
            sessionId: "sess_1",
            threadId: "thr_1",
            projectId: "prj_1",
            driverKind: "native",
            supportsSearchTool: false,
            executionMode: "local-only",
            approvalProfile: "auto",
            hasRemoteInstances: false,
            isRemotePrimaryWorkspace: false,
        });

        try {
            const ac = new AbortController();
            const reqPromise = fetch(`${started.url}/mcp/bridge`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${scope.token}`,
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name: "test_abortable", arguments: {} },
                }),
                signal: ac.signal,
            }).catch(() => {});

            await startedTool;
            ac.abort();
            await reqPromise;
            await new Promise((r) => setTimeout(r, 80));
            assert.equal(sawSignal, true, "B18: tool context must include AbortSignal");
            assert.equal(aborted, true, "B18: disconnecting client must abort tool signal");
        } finally {
            unregister();
            daemon.mcpGateway.revokeScope(scope.scopeId);
            await daemon.stop();
        }
    });
});
