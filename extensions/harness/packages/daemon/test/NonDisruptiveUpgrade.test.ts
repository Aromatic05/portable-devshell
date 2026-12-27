import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DriverRegistry, type EngineDriver } from "@portable-devshell/harness-driver-core";

import {
    acquireDaemonLock,
    EventStore,
    getDaemonLockPath,
    HarnessDaemonServer,
    HarnessOrchestrator,
    parseDaemonCliArgs,
    startHarnessDaemon,
} from "../src/index.js";
import { StaticAssetServer, WEB_DIST_POINTER_FILENAME } from "../src/server/StaticAssets.js";
import { DEFAULT_CAPS, eq, gate, ok, rejects, throws, waitFor } from "./DaemonTestSupport.js";

const mkTempDir = async (prefix: string) => await mkdtemp(join(tmpdir(), prefix));

const mkWebDist = async (dir: string, versionTag: string) => {
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(
        join(dir, "index.html"),
        `<!doctype html><html><head><title>Harness ${versionTag}</title></head><body>${versionTag}</body></html>`,
        "utf8",
    );
    await writeFile(
        join(dir, "assets", "app.js"),
        `console.log(${JSON.stringify(versionTag)});`,
        "utf8",
    );
};

test("Phase 0: single-instance daemon.lock blocks concurrent daemons and reclaims stale dead-PID locks", async (t) => {
    const root = await mkTempDir("harness-lock-");
    t.after(() => rm(root, { force: true, recursive: true }));

    // 1. Direct lock acquisition blocks second concurrent holder and releases cleanly.
    const lock1 = await acquireDaemonLock(root);
    const lockRaw = JSON.parse(await readFile(getDaemonLockPath(root), "utf8")) as {
        pid: number;
        startedAt: string;
    };
    eq(lockRaw.pid, process.pid);
    ok(typeof lockRaw.startedAt === "string" && lockRaw.startedAt.length > 0);
    await rejects(() => acquireDaemonLock(root), /already running/iu);
    await lock1.release();

    // 2. Stale lock belonging to a dead PID is reclaimed automatically.
    await writeFile(
        getDaemonLockPath(root),
        JSON.stringify({ pid: 999_999_999, startedAt: "2020-01-01T00:00:00.000Z" }),
        "utf8",
    );
    const reclaimed = await acquireDaemonLock(root);
    const reclaimedRaw = JSON.parse(await readFile(getDaemonLockPath(root), "utf8")) as {
        pid: number;
    };
    eq(reclaimedRaw.pid, process.pid);
    await reclaimed.release();

    // 3. startHarnessDaemon acquires lock, blocks a second daemon on the same dataDir, and releases on close.
    const opts = parseDaemonCliArgs(
        ["--host", "127.0.0.1", "--port", "0", "--data-dir", root, "--gateway-token", "lock-tok"],
        {},
    );
    const d1 = await startHarnessDaemon(opts);
    t.after(() => d1.close());
    await rejects(() => startHarnessDaemon(opts), /already running/iu);
    await d1.close();

    // After clean close, a new daemon can boot immediately on the same dataDir.
    const d2 = await startHarnessDaemon(opts);
    t.after(() => d2.close());
    ok(d2.server.port > 0);
    await d2.close();
});

test("Phase 1: StaticAssetServer.setRootDir and authenticated POST /api/admin/reload-web-dist hot-swap UI without restart", async (t) => {
    const root = await mkTempDir("harness-hot-ui-");
    t.after(() => rm(root, { force: true, recursive: true }));
    const dataDir = join(root, "data");
    const hotRoot = join(dataDir, "web-dist-hot");
    const distV1 = join(root, "dist-v1");
    const distV2 = join(hotRoot, "v2");
    const distV3 = join(hotRoot, "v3");
    const invalidDir = join(hotRoot, "dist-no-index");
    const outsideDir = join(root, "outside-dir");
    const outsideSecretFile = join(root, "outside-secret.txt");
    await Promise.all([
        mkdir(dataDir, { recursive: true }),
        mkWebDist(distV1, "v1"),
        mkWebDist(distV2, "v2"),
        mkWebDist(distV3, "v3"),
        mkdir(invalidDir, { recursive: true }),
        mkWebDist(outsideDir, "outside-evil"),
        writeFile(outsideSecretFile, "TOP_SECRET_HOST_CONTENT", "utf8"),
    ]);
    // Symlinks inside distV1 & hotRoot attempting to escape containment
    await symlink(outsideSecretFile, join(distV1, "assets", "escape.txt"));
    await symlink(outsideSecretFile, join(distV1, "escape-no-ext"));
    const symlinkedOutsideDist = join(hotRoot, "escape-dist");
    await symlink(outsideDir, symlinkedOutsideDist);

    const realDistV1 = realpathSync(distV1);
    const realDistV2 = realpathSync(distV2);
    const realDistV3 = realpathSync(distV3);

    // 1. Direct StaticAssetServer.setRootDir validation, allowedRoots containment, symlink escape refusal, and cache clear
    const staticServer = new StaticAssetServer(distV1, { allowedRoots: [hotRoot] });
    eq(staticServer.getRootDir(), realDistV1);
    const r1 = await staticServer.serve(new Request("http://127.0.0.1/"), "/", false);
    assert.match(await r1!.text(), /v1/u);
    // Symlinks targeting outside files must be refused (neither served nor SPA-fallback)
    eq(
        await staticServer.serve(
            new Request("http://127.0.0.1/assets/escape.txt"),
            "/assets/escape.txt",
            false,
        ),
        undefined,
    );
    eq(
        await staticServer.serve(
            new Request("http://127.0.0.1/escape-no-ext"),
            "/escape-no-ext",
            false,
        ),
        undefined,
    );
    throws(() => staticServer.setRootDir(outsideDir), /outside allowed roots/iu);
    throws(() => staticServer.setRootDir(symlinkedOutsideDist), /outside allowed roots/iu);
    throws(() => staticServer.setRootDir(invalidDir), /missing index\.html/iu);
    eq(staticServer.getRootDir(), realDistV1);
    eq(staticServer.setRootDir(distV2), realDistV2);
    eq(staticServer.getRootDir(), realDistV2);
    const r2 = await staticServer.serve(new Request("http://127.0.0.1/"), "/", false);
    assert.match(await r2!.text(), /v2/u);

    // 2. Live HTTP server hot-swap via POST /api/admin/reload-web-dist (auth & containment enforced, explicit dir & pointer file)
    const store = new EventStore({ dbPath: join(dataDir, "harness.db") });
    const orch = new HarnessOrchestrator({ store, dataDir, autoBackgroundRefresh: false });
    await orch.start();
    const token = "admin-secret-token";
    const srv = await new HarnessDaemonServer({
        orchestrator: orch,
        host: "127.0.0.1",
        port: 0,
        dataDir,
        gatewayToken: token,
        webDistDir: distV1,
    }).start();
    t.after(async () => {
        await srv.close();
        await orch.close();
        store.close();
    });

    assert.match(await (await fetch(`${srv.url}/`)).text(), /v1/u);

    // Symlink escape inside live webDistDir returns 404 and never leaks outside file content
    const escapeAssetRes = await fetch(`${srv.url}/assets/escape.txt`);
    eq(escapeAssetRes.status, 404);
    assert.doesNotMatch(await escapeAssetRes.text(), /TOP_SECRET_HOST_CONTENT/u);
    const escapeNoExtRes = await fetch(`${srv.url}/escape-no-ext`);
    eq(escapeNoExtRes.status, 404);
    assert.doesNotMatch(await escapeNoExtRes.text(), /TOP_SECRET_HOST_CONTENT/u);

    // Unauthenticated reload rejected with 401
    const unauth = await fetch(`${srv.url}/api/admin/reload-web-dist`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ webDistDir: distV2 }),
    });
    eq(unauth.status, 401);

    // Outside directory (even with valid index.html) and symlink escaping web-dist-hot are rejected with 403
    const outsideRes = await fetch(`${srv.url}/api/admin/reload-web-dist`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-devshell-gateway-token": token,
        },
        body: JSON.stringify({ webDistDir: outsideDir }),
    });
    eq(outsideRes.status, 403);
    const symlinkRes = await fetch(`${srv.url}/api/admin/reload-web-dist`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-devshell-gateway-token": token,
        },
        body: JSON.stringify({ webDistDir: symlinkedOutsideDist }),
    });
    eq(symlinkRes.status, 403);
    assert.match(await (await fetch(`${srv.url}/`)).text(), /v1/u);

    // Invalid directory inside allowed root returns 400 and preserves previous distV1
    const badRes = await fetch(`${srv.url}/api/admin/reload-web-dist`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-devshell-gateway-token": token,
        },
        body: JSON.stringify({ webDistDir: invalidDir }),
    });
    eq(badRes.status, 400);
    assert.match(await (await fetch(`${srv.url}/`)).text(), /v1/u);

    // Explicit webDistDir inside dataDir/web-dist-hot hot-swaps immediately
    const swapV2 = await fetch(`${srv.url}/api/admin/reload-web-dist`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-devshell-gateway-token": token,
        },
        body: JSON.stringify({ webDistDir: distV2 }),
    });
    eq(swapV2.status, 200);
    assert.deepEqual(await swapV2.json(), { ok: true, webDistDir: realDistV2 });
    assert.match(await (await fetch(`${srv.url}/`)).text(), /v2/u);

    // Omitting webDistDir reads <dataDir>/web-dist.current pointer file
    await writeFile(join(dataDir, WEB_DIST_POINTER_FILENAME), `${distV3}\n`, "utf8");
    const swapV3 = await fetch(`${srv.url}/api/admin/reload-web-dist`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-devshell-gateway-token": token,
        },
        body: "{}",
    });
    eq(swapV3.status, 200);
    assert.deepEqual(await swapV3.json(), { ok: true, webDistDir: realDistV3 });
    assert.match(await (await fetch(`${srv.url}/`)).text(), /v3/u);

    // 3. Startup in Cli.ts prefers valid <dataDir>/web-dist.current
    const cliDataDir = join(root, "cli-data");
    const cliDistV3 = join(cliDataDir, "web-dist-hot", "v3");
    await mkWebDist(cliDistV3, "v3");
    await writeFile(join(cliDataDir, WEB_DIST_POINTER_FILENAME), `${cliDistV3}\n`, "utf8");
    const cliDaemon = await startHarnessDaemon(
        parseDaemonCliArgs(
            [
                "--host",
                "127.0.0.1",
                "--port",
                "0",
                "--data-dir",
                cliDataDir,
                "--web-dist",
                distV1,
                "--gateway-token",
                "cli-tok",
            ],
            {},
        ),
    );
    t.after(() => cliDaemon.close());
    assert.match(await (await fetch(`${cliDaemon.server.url}/`)).text(), /v3/u);
});

test("Phase 2: POST /api/admin/drain finishes active turns, holds new sends in queued_turns, disposes idle drivers, and auto-resumes on restart", async (t) => {
    const root = await mkTempDir("harness-drain-");
    t.after(() => rm(root, { force: true, recursive: true }));
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    await Promise.all([
        mkdir(dataDir, { recursive: true }),
        mkdir(workspaceDir, { recursive: true }),
    ]);
    const dbPath = join(dataDir, "harness.db");

    const turnStarted = gate();
    const allowFinish = gate();
    const executedPrompts: string[] = [];
    let activeDriverDisposed = 0;
    let idleDriverDisposed = 0;

    const makeRegistry = (blockFirst: boolean) => {
        let firstBlocked = blockFirst;
        const registry = new DriverRegistry();
        const nativeDriver: EngineDriver = {
            kind: "native",
            capabilities: { ...DEFAULT_CAPS },
            probe: async () => ({ available: true }),
            runTurn: async (_inst, ctx) => {
                executedPrompts.push(ctx.inputText);
                if (firstBlocked) {
                    firstBlocked = false;
                    turnStarted.resolve();
                    await allowFinish.p;
                }
                ctx.emit({
                    type: "assistant_delta",
                    itemId: `asst:${ctx.turnId}`,
                    delta: `reply:${ctx.inputText}`,
                });
                return { status: "completed", assistantText: `reply:${ctx.inputText}` };
            },
            dispose: async () => {
                activeDriverDisposed += 1;
            },
        };
        const idleClaudeDriver: EngineDriver = {
            kind: "claude",
            capabilities: { ...DEFAULT_CAPS },
            probe: async () => ({ available: true }),
            runTurn: async () => ({ status: "completed", assistantText: "unused" }),
            dispose: async () => {
                idleDriverDisposed += 1;
            },
        };
        registry.register(nativeDriver);
        registry.register(idleClaudeDriver);
        return registry;
    };

    const store1 = new EventStore({ dbPath });
    const orch1 = new HarnessOrchestrator({
        store: store1,
        registry: makeRegistry(true),
        dataDir,
        autoBackgroundRefresh: false,
    });
    await orch1.start();
    const token = "drain-admin-tok";
    const srv1 = await new HarnessDaemonServer({
        orchestrator: orch1,
        host: "127.0.0.1",
        port: 0,
        dataDir,
        gatewayToken: token,
    }).start();
    t.after(async () => {
        await srv1.close().catch(() => undefined);
        await orch1.close().catch(() => undefined);
        store1.close();
    });

    // Seed driver config, project, and two threads (activeThread + idleThread).
    const driverId = "drv-native-drain";
    await orch1.handleCommand({
        type: "driver.upsert",
        config: {
            id: driverId,
            name: "Drain Native",
            driver: "native",
            enabled: true,
            model: "test-model",
        },
    });
    const projectRes = (await orch1.handleCommand({
        type: "project.create",
        name: "DrainProj",
        target: { instance: "local", path: workspaceDir },
        defaultDriverInstanceId: driverId,
    })) as { projectId: string };
    const activeThread = (await orch1.handleCommand({
        type: "thread.create",
        projectId: projectRes.projectId,
        title: "Active Thread",
        driverInstanceId: driverId,
    })) as { threadId: string };
    const idleThread = (await orch1.handleCommand({
        type: "thread.create",
        projectId: projectRes.projectId,
        title: "Idle Thread",
        driverInstanceId: driverId,
    })) as { threadId: string };

    // Start an active turn on activeThread.
    await orch1.handleCommand({
        type: "thread.send",
        threadId: activeThread.threadId,
        message: "in-flight-turn",
        mode: "followUp",
    });
    await turnStarted.p;

    // Health shows draining=false, activeTurnCount=1.
    const healthBefore = (await (await fetch(`${srv1.url}/api/health`)).json()) as {
        draining: boolean;
        activeTurnCount: number;
    };
    eq(healthBefore.draining, false);
    eq(healthBefore.activeTurnCount, 1);

    // Unauthenticated POST /api/admin/drain is rejected with 401.
    const unauthDrain = await fetch(`${srv1.url}/api/admin/drain`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
    });
    eq(unauthDrain.status, 401);

    // Authenticated POST /api/admin/drain enters draining state, disposes idle driver only, leaves active turn running.
    const drainRes = await fetch(`${srv1.url}/api/admin/drain`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-devshell-gateway-token": token,
        },
        body: "{}",
    });
    eq(drainRes.status, 200);
    assert.deepEqual(await drainRes.json(), { ok: true, draining: true, activeTurnCount: 1 });
    eq(orch1.isDraining(), true);
    eq(idleDriverDisposed, 1);
    eq(activeDriverDisposed, 0);

    // Sending a new message to idleThread while draining is held in SQLite queued_turns and NOT executed.
    const held1 = (await orch1.handleCommand({
        type: "thread.send",
        threadId: idleThread.threadId,
        message: "held-while-draining-1",
        mode: "followUp",
    })) as { status: string; turnId: string };
    eq(held1.status, "queued");
    const held2 = (await orch1.handleCommand({
        type: "thread.send",
        threadId: activeThread.threadId,
        message: "held-while-draining-2",
        mode: "followUp",
    })) as { status: string; turnId: string };
    eq(held2.status, "queued");
    eq(store1.listQueuedTurns(idleThread.threadId).length, 1);
    eq(store1.listQueuedTurns(activeThread.threadId).length, 1);
    assert.deepEqual(executedPrompts, ["in-flight-turn"]);

    // Let the active turn finish; activeTurnCount drops to 0 and held turns are NOT dispatched on old daemon.
    allowFinish.resolve();
    await waitFor(() => orch1.getActiveTurnCount() === 0);
    const healthDrained = (await (await fetch(`${srv1.url}/api/health`)).json()) as {
        draining: boolean;
        activeTurnCount: number;
    };
    eq(healthDrained.draining, true);
    eq(healthDrained.activeTurnCount, 0);
    assert.deepEqual(executedPrompts, ["in-flight-turn"]);
    eq(store1.listQueuedTurns(idleThread.threadId).length, 1);
    eq(store1.listQueuedTurns(activeThread.threadId).length, 1);

    // Shut down old daemon cleanly and boot a new daemon against the same SQLite database.
    await srv1.close();
    await orch1.close();
    store1.close();

    const store2 = new EventStore({ dbPath });
    const orch2 = new HarnessOrchestrator({
        store: store2,
        registry: makeRegistry(false),
        dataDir,
        autoBackgroundRefresh: false,
    });
    t.after(async () => {
        await orch2.close();
        store2.close();
    });
    await orch2.start();

    // Persisted queued turns auto-dispatch and complete on the new daemon!
    await waitFor(
        () =>
            executedPrompts.includes("held-while-draining-1") &&
            executedPrompts.includes("held-while-draining-2") &&
            orch2.getActiveTurnCount() === 0,
    );
    await waitFor(
        () =>
            store2.getThread(idleThread.threadId)?.runState === "completed" &&
            store2.getThread(activeThread.threadId)?.runState === "completed",
    );
    eq(store2.listQueuedTurns(idleThread.threadId).length, 0);
    eq(store2.listQueuedTurns(activeThread.threadId).length, 0);
});
