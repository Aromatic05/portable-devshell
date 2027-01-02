import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type {
    DriverInstanceConfig,
    DriverKind,
    DriverQuotaSnapshot,
} from "@portable-devshell/harness-contracts";
import type {
    DriverOpenOptions,
    HarnessDriver,
    HarnessHandle,
    TurnDispatchInput,
    TurnOutcome,
} from "@portable-devshell/harness-driver-core";

import { PendingEffects } from "../src/base/PendingEffects.js";
import { Store } from "../src/base/Store.js";
import { HarnessDaemon } from "../src/Daemon.js";
import {
    attemptUsageLimitFailover,
    isUsageLimitFailure,
} from "../src/domains/session/AccountFailover.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function initGitRepo(dir: string): void {
    const git = (args: string[]) =>
        execFileSync("git", args, {
            cwd: dir,
            stdio: "pipe",
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: "Test",
                GIT_AUTHOR_EMAIL: "test@example.com",
                GIT_COMMITTER_NAME: "Test",
                GIT_COMMITTER_EMAIL: "test@example.com",
            },
        });
    git(["init", "-b", "main"]);
    writeFileSync(join(dir, "README.md"), "# repo\n");
    git(["add", "README.md"]);
    git(["commit", "--no-verify", "-m", "chore(test): initial"]);
}

function gitOut(dir: string, args: string[]): string {
    return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" }).trim();
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("Track B: Failover, PendingEffects Outbox & Worktree Lifecycle", () => {
    it("auto-fails over to a healthy sibling account on usage limit and caps at 1 hop", async () => {
        const calls: {
            readonly driverId: string;
            readonly model?: string;
            readonly prompt: string;
        }[] = [];
        const quotaByDriver = new Map<string, DriverQuotaSnapshot>();
        const failModeByDriver = new Map<string, "rate_limit" | "ok">([
            ["codex-a", "rate_limit"],
            ["codex-b", "ok"],
            ["codex-c", "ok"],
        ]);

        const mockDriver: HarnessDriver = {
            kind: "codex" as DriverKind,
            async open(opts: DriverOpenOptions): Promise<HarnessHandle> {
                const drvId = opts.instanceConfig.id;
                return {
                    driverKind: "codex",
                    async send(input: TurnDispatchInput, sink): Promise<TurnOutcome> {
                        calls.push({ driverId: drvId, model: input.model, prompt: input.prompt });
                        if (failModeByDriver.get(drvId) === "rate_limit") {
                            return {
                                status: "failed",
                                error: "Rate limit exceeded (429)",
                                usageLimitResetAt: new Date(Date.now() + 600_000).toISOString(),
                            };
                        }
                        sink.onTextDelta(`handled-by:${drvId}`, 0);
                        return { status: "completed" };
                    },
                    async interrupt() {},
                    async close() {},
                };
            },
            async readQuota(cfg: DriverInstanceConfig) {
                return quotaByDriver.get(cfg.id);
            },
        };

        const dataDir = makeTempDir("harness-failover-");
        const repoDir = makeTempDir("harness-failover-repo-");
        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [mockDriver],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });

        try {
            const models = [{ id: "gpt-5", name: "GPT-5" }];
            daemon.providers.createDriver({
                id: "codex-a",
                name: "Codex A",
                kind: "codex",
                accountTag: "A1",
                authStatus: "authenticated",
                models,
            });
            // Exhausted sibling should be skipped
            daemon.providers.createDriver({
                id: "codex-exhausted",
                name: "Codex Exhausted",
                kind: "codex",
                accountTag: "EX",
                authStatus: "authenticated",
                models,
            });
            quotaByDriver.set("codex-exhausted", {
                driverInstanceId: "codex-exhausted",
                accountKey: "ex@example.com",
                authenticated: true,
                windows: [
                    {
                        label: "5h",
                        usedPct: 100,
                        resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
                    },
                ],
                updatedAt: new Date().toISOString(),
            });
            await daemon.providers.refreshQuota("codex-exhausted", { force: true });

            // Healthy sibling
            daemon.providers.createDriver({
                id: "codex-b",
                name: "Codex B",
                kind: "codex",
                accountTag: "B2",
                authStatus: "authenticated",
                models,
            });
            daemon.providers.createDriver({
                id: "codex-c",
                name: "Codex C",
                kind: "codex",
                accountTag: "C3",
                authStatus: "authenticated",
                models,
            });

            const project = daemon.projects.create({ name: "Demo", path: repoDir });
            const { session, thread } = daemon.sessions.createSession({
                projectId: project.id,
                driverInstanceId: "codex-a",
                model: "gpt-5",
            });

            const sent = await daemon.sessions.sendMessage(thread.id, { prompt: "Fix bug" });
            await daemon.sessions.waitForTurn(sent.turn.id);

            // Wait briefly for the re-dispatched turn on the new Era main thread to finish
            const updatedSession = daemon.sessions.getSession(session.id)!;
            assert.notEqual(updatedSession.activeThreadId, thread.id);
            const newMain = daemon.sessions.getThread(updatedSession.activeThreadId!)!;
            assert.equal(newMain.driverInstanceId, "codex-b");
            assert.equal(newMain.model, "gpt-5");
            const newTurns = daemon.sessions.listTurns(newMain.id);
            assert.equal(newTurns.length, 1);
            await daemon.sessions.waitForTurn(newTurns[0]!.id);
            assert.equal(daemon.sessions.listTurns(newMain.id)[0]!.state, "completed");

            // Status note emitted on old era thread
            const oldItems = daemon.store.listItems(thread.id).items;
            assert.ok(
                oldItems.some(
                    (it) =>
                        it.kind === "status_note" &&
                        it.text.includes("Auto-switching account:") &&
                        it.text.includes("Codex A") &&
                        it.text.includes("Codex B"),
                ),
            );
            assert.deepEqual(
                calls.map((c) => `${c.driverId}:${c.model}`),
                ["codex-a:gpt-5", "codex-b:gpt-5"],
            );

            // Now test max-1-hop guard: if both A and B fail with rate limit, C is NOT tried on hop 2
            calls.length = 0;
            failModeByDriver.set("codex-b", "rate_limit");
            const s2 = daemon.sessions.createSession({
                projectId: project.id,
                driverInstanceId: "codex-a",
                model: "gpt-5",
            });
            const sent2 = await daemon.sessions.sendMessage(s2.thread.id, { prompt: "Loop guard" });
            await daemon.sessions.waitForTurn(sent2.turn.id);
            const s2After = daemon.sessions.getSession(s2.session.id)!;
            const s2Main = daemon.sessions.getThread(s2After.activeThreadId!)!;
            const s2Turns = daemon.sessions.listTurns(s2Main.id);
            if (s2Turns[0]) await daemon.sessions.waitForTurn(s2Turns[0].id);

            // Only 2 attempts total: initial (codex-a) + 1 failover hop (codex-b), never codex-c
            assert.equal(calls.length, 2);
            assert.equal(calls[0]!.driverId, "codex-a");
            assert.equal(calls[1]!.driverId, "codex-b");

            // Rate-limit detector must NOT misfire on ordinary 400/500 errors containing "429"
            assert.equal(
                isUsageLimitFailure({
                    status: "failed",
                    error: "HTTP 500 Internal Server Error at line 429",
                }),
                false,
            );
            assert.equal(
                isUsageLimitFailure({
                    status: "failed",
                    error: "HTTP 400 Bad Request: invalid offset 429",
                }),
                false,
            );
            assert.equal(
                isUsageLimitFailure({ status: "failed", error: "Request failed with HTTP 429" }),
                true,
            );

            // If materializePendingSwitch fails, pendingSwitch must NOT stay stuck on the session
            const s3 = daemon.sessions.createSession({
                projectId: project.id,
                driverInstanceId: "codex-a",
                model: "gpt-5",
            });
            const failedOver = await attemptUsageLimitFailover(
                {
                    s: (
                        daemon.sessions as unknown as {
                            s: Parameters<typeof attemptUsageLimitFailover>[0]["s"];
                        }
                    ).s,
                    providers: daemon.providers,
                    switchDriver: (sid, drvId, mdl) =>
                        daemon.sessions.switchDriver(sid, drvId, mdl),
                    materializePendingSwitch: async () => {
                        throw new Error("handoff failed");
                    },
                    redispatchTurn: async () => {},
                },
                {
                    sessionId: s3.session.id,
                    threadId: s3.thread.id,
                    turn: {
                        id: "trn_fake",
                        threadId: s3.thread.id,
                        state: "failed",
                        prompt: "hi",
                        createdAt: new Date().toISOString(),
                    },
                    outcome: { status: "failed", error: "HTTP 429 Too Many Requests" },
                    failoverHops: 0,
                    triedDriverInstanceIds: [],
                },
            );
            assert.equal(failedOver, false);
            assert.equal(daemon.sessions.getSession(s3.session.id)?.pendingSwitch, undefined);
        } finally {
            await daemon.stop();
        }
    });

    it("persists PendingEffects across restarts with exponential backoff retry", async () => {
        const dir = makeTempDir("harness-outbox-");
        const dbPath = join(dir, "test.db");
        let nowMs = Date.parse("2027-01-01T00:00:00.000Z");

        const store1 = new Store({ dbPath });
        const outbox1 = new PendingEffects(store1, {
            baseBackoffMs: 1_000,
            maxBackoffMs: 10_000,
            now: () => new Date(nowMs),
        });
        const effId = outbox1.enqueue("demo.job", { n: 42 }, { maxAttempts: 3 });
        assert.equal(outbox1.listPending().length, 1);
        // Simulate crash before draining
        store1.close();

        // Reopen store and recover
        const store2 = new Store({ dbPath });
        const outbox2 = new PendingEffects(store2, {
            baseBackoffMs: 1_000,
            maxBackoffMs: 10_000,
            now: () => new Date(nowMs),
        });
        let seen = 0;
        outbox2.registerHandler("demo.job", async (payload) => {
            seen += 1;
            assert.equal(payload.n, 42);
            if (seen === 1) throw new Error("transient failure");
        });

        // Attempt 1 fails -> schedules backoff (+1000ms)
        const r1 = await outbox2.drain();
        assert.deepEqual(r1, { processed: 1, succeeded: 0, failed: 1 });
        const pendingAfterFail = outbox2.listPending();
        assert.equal(pendingAfterFail.length, 1);
        assert.equal(pendingAfterFail[0]!.id, effId);
        assert.equal(pendingAfterFail[0]!.attempts, 1);
        assert.match(pendingAfterFail[0]!.lastError ?? "", /transient failure/);

        // Before backoff elapses -> not due
        const rEarly = await outbox2.drain();
        assert.equal(rEarly.processed, 0);

        // Advance clock past backoff -> succeeds and deletes row
        nowMs += 1_500;
        const r2 = await outbox2.drain();
        assert.deepEqual(r2, { processed: 1, succeeded: 1, failed: 0 });
        assert.equal(outbox2.listPending({ includeExhausted: true }).length, 0);

        // Dead-letter after maxAttempts & clean stop() during in-flight drain
        outbox2.registerHandler("always.fail", async () => {
            throw new Error("permanent failure");
        });
        outbox2.enqueue("always.fail", {}, { maxAttempts: 2 });
        await outbox2.drain();
        nowMs += 2_000;
        await outbox2.drain();
        assert.equal(outbox2.listPending().length, 0);
        assert.equal(outbox2.listPending({ includeExhausted: true }).length, 1);

        let aborted = false;
        outbox2.registerHandler("slow.job", async (_payload, signal) => {
            await new Promise<void>((resolve) => {
                signal.addEventListener(
                    "abort",
                    () => {
                        aborted = true;
                        resolve();
                    },
                    { once: true },
                );
            });
        });
        const slowId = outbox2.enqueue("slow.job", {}, { maxAttempts: 2 });
        const draining = outbox2.drain();
        await new Promise((r) => setTimeout(r, 15));
        await outbox2.stop();
        await draining;
        assert.equal(aborted, true);
        // Aborted job must NOT have its attempts incremented on shutdown
        assert.equal(outbox2.listPending().find((e) => e.id === slowId)?.attempts, 0);
        store2.close();
    });

    it("supports isolated subagent worktrees, semantic first-turn branch rename, and safe worktree scanner/prune", async () => {
        const dataDir = makeTempDir("harness-wt-data-");
        const repoDir = makeTempDir("harness-wt-repo-");
        initGitRepo(repoDir);

        const mockDriver: HarnessDriver = {
            kind: "codex",
            async open(): Promise<HarnessHandle> {
                return {
                    driverKind: "codex",
                    async send(input, sink): Promise<TurnOutcome> {
                        sink.onTextDelta(`done: ${input.prompt}`, 0);
                        return { status: "completed" };
                    },
                    async interrupt() {},
                    async close() {},
                };
            },
        };

        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [mockDriver],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });

        try {
            daemon.providers.createDriver({
                id: "codex-1",
                name: "Codex",
                kind: "codex",
                models: [{ id: "gpt-5", name: "GPT-5" }],
            });
            const project = daemon.projects.create({ name: "GitProj", path: repoDir });

            // 1. Worktree-isolated subagent + cleanup on session delete
            const sess1 = daemon.sessions.createSession({
                projectId: project.id,
                driverInstanceId: "codex-1",
                title: "Parent Session",
                titleLocked: true,
            });
            const spawned = await daemon.sessions.spawnSubagent(sess1.thread.id, {
                name: "worker-a",
                isolateWorktree: true,
            });
            assert.ok(spawned.thread.workspaceOverride?.path);
            assert.match(spawned.thread.workspaceOverride.branch ?? "", /^harness\/wt_/);
            const subWtPath = spawned.thread.workspaceOverride.path;
            assert.ok(existsSync(subWtPath));

            await daemon.sessions.deleteSession(sess1.session.id);
            assert.equal(existsSync(subWtPath), false);
            assert.equal(daemon.workspace.listWorktrees({ sessionId: sess1.session.id }).length, 0);

            // 2. First-turn semantic branch rename
            const mainWt = await daemon.workspace.createWorktree({
                projectId: project.id,
                repoTarget: { instance: "local", path: repoDir },
            });
            const sess2 = daemon.sessions.createSession({
                projectId: project.id,
                driverInstanceId: "codex-1",
                title: "Fix OAuth Refresh Token",
                titleLocked: true,
                workspaceOverride: {
                    path: mainWt.worktree.path,
                    branch: mainWt.worktree.branch,
                    ownedByHarness: false,
                },
            });
            daemon.store
                .stmt("UPDATE worktrees SET session_id = ?, thread_id = ? WHERE id = ?")
                .run(sess2.session.id, sess2.thread.id, mainWt.worktree.id);

            const sent = await daemon.sessions.sendMessage(sess2.thread.id, {
                prompt: "Fix OAuth refresh token bug",
            });
            await daemon.sessions.waitForTurn(sent.turn.id);
            await daemon.pendingEffects.drain();

            const renamedWt = daemon.workspace.worktrees.getWorktree(mainWt.worktree.id)!;
            assert.match(renamedWt.branch, /^harness\/fix-oauth-refresh-token-/);
            assert.equal(
                gitOut(mainWt.worktree.path, ["rev-parse", "--abbrev-ref", "HEAD"]),
                renamedWt.branch,
            );
            assert.equal(
                daemon.sessions.getThread(sess2.thread.id)?.workspaceOverride?.branch,
                renamedWt.branch,
            );

            // 3. Safe Worktree Cleanup Scanner & Prune
            const safeWt = await daemon.workspace.createWorktree({
                projectId: project.id,
                repoTarget: { instance: "local", path: repoDir },
                baseRef: "main",
            });
            const dirtyWt = await daemon.workspace.createWorktree({
                projectId: project.id,
                repoTarget: { instance: "local", path: repoDir },
                baseRef: "main",
            });
            writeFileSync(join(dirtyWt.worktree.path, "dirty.txt"), "uncommitted\n");

            const unmergedWt = await daemon.workspace.createWorktree({
                projectId: project.id,
                repoTarget: { instance: "local", path: repoDir },
                baseRef: "main",
            });
            writeFileSync(join(unmergedWt.worktree.path, "feature.txt"), "wip\n");
            execFileSync("git", ["add", "feature.txt"], { cwd: unmergedWt.worktree.path });
            execFileSync("git", ["commit", "--no-verify", "-m", "feat(test): unmerged work"], {
                cwd: unmergedWt.worktree.path,
                env: {
                    ...process.env,
                    GIT_AUTHOR_NAME: "Test",
                    GIT_AUTHOR_EMAIL: "test@example.com",
                    GIT_COMMITTER_NAME: "Test",
                    GIT_COMMITTER_EMAIL: "test@example.com",
                },
            });

            const reports = await daemon.workspace.scanCleanableWorktrees({
                projectId: project.id,
            });
            const byId = new Map(reports.map((r) => [r.id, r]));

            // Active thread worktree -> unsafe
            assert.equal(byId.get(mainWt.worktree.id)?.hasActiveThread, true);
            assert.equal(byId.get(mainWt.worktree.id)?.safeToRemove, false);
            // Clean merged stale worktree -> safe
            assert.equal(byId.get(safeWt.worktree.id)?.cleanWorkingTree, true);
            assert.equal(byId.get(safeWt.worktree.id)?.mergedIntoBase, true);
            assert.equal(byId.get(safeWt.worktree.id)?.safeToRemove, true);
            // Dirty worktree -> unsafe
            assert.equal(byId.get(dirtyWt.worktree.id)?.cleanWorkingTree, false);
            assert.equal(byId.get(dirtyWt.worktree.id)?.safeToRemove, false);
            assert.ok(byId.get(dirtyWt.worktree.id)?.reasons.includes("dirty_working_tree"));
            // Unmerged worktree -> unsafe
            assert.equal(byId.get(unmergedWt.worktree.id)?.mergedIntoBase, false);
            assert.equal(byId.get(unmergedWt.worktree.id)?.safeToRemove, false);
            assert.ok(byId.get(unmergedWt.worktree.id)?.reasons.includes("unmerged_commits"));

            // Explicit worktreeIds MUST still refuse dirty/unmerged worktrees
            const forced = await daemon.workspace.pruneCleanableWorktrees({
                projectId: project.id,
                worktreeIds: [dirtyWt.worktree.id, unmergedWt.worktree.id, mainWt.worktree.id],
            });
            assert.deepEqual(forced.removedIds, []);
            assert.equal(forced.skipped.length, 3);
            assert.equal(existsSync(dirtyWt.worktree.path), true);
            assert.equal(existsSync(unmergedWt.worktree.path), true);

            // Prune without explicit IDs removes ONLY safeWt
            const pruned = await daemon.workspace.pruneCleanableWorktrees({
                projectId: project.id,
            });
            assert.deepEqual(pruned.removedIds, [safeWt.worktree.id]);
            assert.equal(existsSync(safeWt.worktree.path), false);
            assert.equal(existsSync(dirtyWt.worktree.path), true);
            assert.equal(existsSync(unmergedWt.worktree.path), true);
            assert.equal(existsSync(mainWt.worktree.path), true);

            // worktree.remove effect is idempotent when worktree is already gone
            daemon.pendingEffects.enqueue("worktree.remove", { worktreeId: safeWt.worktree.id });
            const idem = await daemon.pendingEffects.drain();
            assert.deepEqual(idem, { processed: 1, succeeded: 1, failed: 0 });
        } finally {
            await daemon.stop();
        }
    });
});
