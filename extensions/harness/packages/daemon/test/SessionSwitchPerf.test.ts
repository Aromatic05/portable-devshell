import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { StepItem } from "@portable-devshell/harness-contracts";

import { SNAPSHOT_TOOL_CALL_OUTPUT_MAX_CHARS, VcsService } from "../src/index.js";
import {
    apiFetch,
    createDaemonHarness,
    createFakeControlClient,
    createMockDriver,
    deq,
    eq,
    initGitRepo,
    ok,
} from "./DaemonTestSupport.js";

describe("Session-Switch Backend & Transport Perf Optimizations", () => {
    it("1. EventStore: getLatestItem, listActivityItems, and diff_summary patch stripping on write", async (t) => {
        const h = await createDaemonHarness(t, { drivers: [createMockDriver("native")] });
        const { store } = h;
        const proj = await h.mkProj("PerfStore", h.tempDir);
        const { threadId: tid } = await h.mkThread(proj);
        const now = new Date().toISOString();

        eq(store.getLatestItem(tid), undefined);
        deq(store.listActivityItems(tid), []);

        const append = (item: StepItem) =>
            store.appendEvent({ type: "item.appended", item }, { projectId: proj, threadId: tid });

        append({
            kind: "user_message",
            id: "it:1",
            threadId: tid,
            turnId: "turn-1",
            seq: 1,
            text: "Start work",
            createdAt: now,
        });
        append({
            kind: "thinking",
            id: "it:2",
            threadId: tid,
            turnId: "turn-1",
            seq: 2,
            text: "giant reasoning ".repeat(500),
            createdAt: now,
        });
        append({
            kind: "tool_call",
            id: "it:3",
            threadId: tid,
            turnId: "turn-1",
            seq: 3,
            callId: "c1",
            toolName: "run_command",
            source: "builtin",
            input: { CommandLine: "npm test" },
            status: "completed",
            output: "ok",
            createdAt: now,
        });
        append({
            kind: "assistant_message",
            id: "it:4",
            threadId: tid,
            turnId: "turn-1",
            seq: 4,
            text: "giant assistant reply ".repeat(500),
            createdAt: now,
        });
        append({
            kind: "agent_event",
            id: "it:5",
            threadId: tid,
            turnId: "turn-1",
            seq: 5,
            targetPath: "/proj/sub",
            eventKind: "spawned",
            summary: "spawned child",
            createdAt: now,
        });
        append({
            kind: "system_notice",
            id: "it:6",
            threadId: tid,
            turnId: "turn-1",
            seq: 6,
            level: "info",
            text: "Subagent finished",
            createdAt: now,
        });
        append({
            kind: "ui_render",
            id: "it:7",
            threadId: tid,
            turnId: "turn-1",
            seq: 7,
            spec: { title: "Dashboard", root: { type: "text", text: "dashboard" } },
            plainText: "dashboard",
            createdAt: now,
        });
        append({
            kind: "diff_summary",
            id: "it:8",
            threadId: tid,
            turnId: "turn-1",
            seq: 8,
            files: [
                {
                    path: "src/app.ts",
                    additions: 42,
                    deletions: 7,
                    patch: "+big diff line\n".repeat(1000),
                },
            ],
            createdAt: now,
        });

        const latest = store.getLatestItem(tid);
        ok(latest !== undefined);
        eq(latest.id, "it:8");
        eq(latest.seq, 8);
        eq(latest.kind, "diff_summary");
        eq(latest.files[0]?.patch, undefined);
        eq(latest.files[0]?.additions, 42);

        // diff_summary patch was stripped before persisting to SQLite (both items and events tables)
        const storedDirect = store.listItems(tid).find((i) => i.id === "it:8");
        ok(storedDirect?.kind === "diff_summary");
        eq(storedDirect.files[0]?.patch, undefined);
        const evLog = store.listEventsAfter(store.eventLogId, 0, { threadId: tid }).events;
        const diffEv = evLog.find(
            (e) => e.event.type === "item.appended" && e.event.item.id === "it:8",
        );
        ok(diffEv?.event.type === "item.appended" && diffEv.event.item.kind === "diff_summary");
        eq(diffEv.event.item.files[0]?.patch, undefined);

        // listActivityItems keeps only activity-relevant kinds in seq order
        const activityItems = store.listActivityItems(tid);
        deq(
            activityItems.map((i) => [i.id, i.kind]),
            [
                ["it:1", "user_message"],
                ["it:3", "tool_call"],
                ["it:5", "agent_event"],
                ["it:6", "system_notice"],
            ],
        );
    });

    it("2. Orchestrator.getThreadDetail & getThreadActivity avoid full listItems scans and cache DevShell tasks", async (t) => {
        let taskManageCalls = 0;
        const control = createFakeControlClient({
            connected: true,
            instances: [{ name: "local", ready: true, kind: "local", homeDirectory: "/tmp" }],
            toolHandler: async (req) => {
                if (req.toolName === "ds_task_manage") {
                    taskManageCalls += 1;
                    return {
                        text: "ok",
                        structured: {
                            tasks: [{ id: "bg-1", command: "pnpm dev", pty: false }],
                        },
                    };
                }
                return { text: "ok" };
            },
        });
        const h = await createDaemonHarness(t, {
            drivers: [createMockDriver("native")],
            orchestrator: { controlClient: control },
        });
        const { orch, store } = h;
        store.updateGlobalSettings({ autoHandoffOnCacheExpiry: true, handoffMinTokens: 100 });

        const proj = await h.mkProj("PerfOrch", h.tempDir);
        const { threadId: tid } = await h.mkThread(proj);
        const now = new Date().toISOString();
        const th = store.getThread(tid)!;
        store.appendEvent(
            {
                type: "thread.updated",
                thread: {
                    ...th,
                    latestInputTokens: 5_000,
                    promptCacheExpiresAt: new Date(Date.now() - 60_000).toISOString(),
                },
            },
            { projectId: proj, threadId: tid },
        );
        store.appendEvent(
            {
                type: "item.appended",
                item: {
                    kind: "assistant_message",
                    id: "m:last",
                    threadId: tid,
                    turnId: "turn-1",
                    seq: 1,
                    text: "done",
                    createdAt: now,
                },
            },
            { projectId: proj, threadId: tid },
        );

        let listItemsCalls = 0;
        let listTurnsCalls = 0;
        let getLatestCalls = 0;
        let listActivityCalls = 0;
        const origListItems = store.listItems.bind(store);
        const origListTurns = store.listTurns.bind(store);
        const origGetLatest = store.getLatestItem.bind(store);
        const origListActivity = store.listActivityItems.bind(store);
        store.listItems = (id: string) => {
            listItemsCalls += 1;
            return origListItems(id);
        };
        store.listTurns = (id: string) => {
            listTurnsCalls += 1;
            return origListTurns(id);
        };
        store.getLatestItem = (id: string) => {
            getLatestCalls += 1;
            return origGetLatest(id);
        };
        store.listActivityItems = (id: string) => {
            listActivityCalls += 1;
            return origListActivity(id);
        };

        const detail = await orch.getThreadDetail(tid);
        ok(detail !== undefined);
        eq(detail.pendingHandoff?.reason, "cache_expired");
        eq(detail.pendingHandoff?.sourceSeq, 1);
        eq(detail.thread.pendingHandoff?.sourceSeq, 1);
        deq([listItemsCalls, listTurnsCalls, getLatestCalls], [0, 1, 1]);

        const act1 = await orch.getThreadActivity(tid);
        const act2 = await orch.getThreadActivity(tid);
        eq(listItemsCalls, 0);
        eq(listActivityCalls, 2);
        eq(taskManageCalls, 1);
        eq(
            act1.backgroundTasks.some((b) => b.id === "bg-1"),
            true,
        );
        eq(
            act2.backgroundTasks.some((b) => b.id === "bg-1"),
            true,
        );
    });

    it("3. ThreadDetailSnapshot slims large completed tool_call outputs and GET /items/:itemId returns full item", async (t) => {
        const h = await createDaemonHarness(t, {
            drivers: [createMockDriver("native")],
            server: true,
        });
        const { store, started } = h;
        const proj = await h.mkProj("SlimSnapshot", h.tempDir);
        const { threadId: tid } = await h.mkThread(proj);
        const { threadId: otherTid } = await h.mkThread(proj);
        const now = new Date().toISOString();

        const bigOutput = `START_MARKER_${"A".repeat(40_000)}_END_MARKER`;
        const smallOutput = "short tool output";
        const runningOutput = `RUN_START_${"R".repeat(25_000)}_RUN_END`;

        const appendTool = (
            id: string,
            seq: number,
            status: "running" | "completed",
            output: string,
        ) =>
            store.appendEvent(
                {
                    type: "item.appended",
                    item: {
                        kind: "tool_call",
                        id,
                        threadId: tid,
                        turnId: "turn-1",
                        seq,
                        callId: id,
                        toolName: "run_command",
                        source: "builtin",
                        input: { CommandLine: "cat log.txt" },
                        status,
                        output,
                        createdAt: now,
                    },
                },
                { projectId: proj, threadId: tid },
            );

        appendTool("tc:big", 1, "completed", bigOutput);
        appendTool("tc:small", 2, "completed", smallOutput);
        appendTool("tc:running", 3, "running", runningOutput);

        const detailRes = await apiFetch<{ items: StepItem[] }>(
            started!.url,
            `/api/threads/${tid}`,
        );
        eq(detailRes.status, 200);
        const byId = new Map(detailRes.json.items.map((i) => [i.id, i]));

        const slimBig = byId.get("tc:big");
        ok(slimBig?.kind === "tool_call" && typeof slimBig.output === "string");
        ok(slimBig.output.startsWith(bigOutput.slice(0, SNAPSHOT_TOOL_CALL_OUTPUT_MAX_CHARS)));
        ok(slimBig.output.includes(`[truncated: ${bigOutput.length} chars`));
        ok(slimBig.output.length < bigOutput.length);

        const slimSmall = byId.get("tc:small");
        ok(slimSmall?.kind === "tool_call");
        eq(slimSmall.output, smallOutput);

        const slimRunning = byId.get("tc:running");
        ok(slimRunning?.kind === "tool_call");
        eq(slimRunning.output, runningOutput);

        // On-demand single-item endpoint returns full untruncated StepItem
        const fullRes = await apiFetch<StepItem>(
            started!.url,
            `/api/threads/${tid}/items/tc%3Abig`,
        );
        eq(fullRes.status, 200);
        ok(fullRes.json.kind === "tool_call");
        eq(fullRes.json.output, bigOutput);

        // 404 for unknown item, cross-thread item, and unknown thread
        const missItem = await apiFetch(started!.url, `/api/threads/${tid}/items/missing`);
        eq(missItem.status, 404);
        const crossThread = await apiFetch(started!.url, `/api/threads/${otherTid}/items/tc%3Abig`);
        eq(crossThread.status, 404);
        const missThread = await apiFetch(
            started!.url,
            `/api/threads/no-such-thread/items/tc%3Abig`,
        );
        eq(missThread.status, 404);
    });

    it("4. VcsService.getStatus runs git queries in parallel, caches within TTL, and invalidates on mutation", async (t) => {
        // 4a. Parallelism + TTL cache with deterministic mock executor
        let inFlight = 0;
        let maxConcurrent = 0;
        let totalCalls = 0;
        const mockVcs = new VcsService({
            gitExecutor: async (_cwd, args) => {
                totalCalls += 1;
                inFlight += 1;
                maxConcurrent = Math.max(maxConcurrent, inFlight);
                await new Promise((r) => setTimeout(r, 20));
                inFlight -= 1;
                const cmd = args.join(" ");
                if (cmd === "rev-parse --is-inside-work-tree")
                    return { stdout: "true\n", stderr: "" };
                if (cmd === "symbolic-ref --short HEAD") return { stdout: "main\n", stderr: "" };
                if (cmd === "worktree list --porcelain")
                    return {
                        stdout: "worktree /tmp/mock-repo\nHEAD abc1234\nbranch refs/heads/main\n\n",
                        stderr: "",
                    };
                if (cmd.includes("refs/heads"))
                    return { stdout: "main\t*\nfeat/a\t \n", stderr: "" };
                if (cmd.includes("refs/remotes"))
                    return { stdout: "origin/HEAD\norigin/main\n", stderr: "" };
                if (cmd.startsWith("rev-list")) return { stdout: "2\t3\n", stderr: "" };
                return { stdout: "", stderr: "" };
            },
        });

        const st1 = await mockVcs.getStatus("/tmp/mock-repo");
        ok(maxConcurrent >= 5, `expected >= 5 concurrent git calls, got ${maxConcurrent}`);
        eq(st1.isGitRepo, true);
        eq(st1.currentBranch, "main");
        eq(st1.ahead, 3);
        eq(st1.behind, 2);
        deq(
            st1.branches.map((b) => [b.name, b.current, b.remote, b.worktreePath]),
            [
                ["main", true, false, "/tmp/mock-repo"],
                ["feat/a", false, false, undefined],
                ["origin/main", false, true, undefined],
            ],
        );

        // Mutating the returned object must not corrupt cached state
        st1.branches.push({ name: "polluted", current: false, remote: false });
        const callsAfterFirst = totalCalls;
        const st2 = await mockVcs.getStatus("/tmp/mock-repo");
        eq(totalCalls, callsAfterFirst);
        eq(st2.branches.length, 3);

        // 4b. Real git repo: cache invalidates automatically on branch switch & commit
        const h = await createDaemonHarness(t, { drivers: [createMockDriver("native")] });
        const repoDir = join(h.tempDir, "vcs-cache-repo");
        await initGitRepo(repoDir, { "README.md": "hello\n" });
        const vcs = new VcsService();

        const initial = await vcs.getStatus(repoDir);
        eq(initial.isGitRepo, true);
        const origBranch = initial.currentBranch;
        ok(Boolean(origBranch));

        await vcs.switchBranch(repoDir, "feat/perf-test", { create: true });
        const afterSwitch = await vcs.getStatus(repoDir);
        eq(afterSwitch.currentBranch, "feat/perf-test");
        ok(afterSwitch.branches.some((b) => b.name === "feat/perf-test" && b.current));

        await writeFile(join(repoDir, "README.md"), "hello\nperf\n", "utf8");
        const commitRes = await vcs.commitChanges(repoDir, "feat: test commit", true);
        eq(commitRes.ok, true);
        const afterCommit = await vcs.getStatus(repoDir);
        eq(afterCommit.currentBranch, "feat/perf-test");

        // Non-git dir -> cached false -> initRepo invalidates cache
        const freshDir = join(h.tempDir, "fresh-non-git");
        const nonGit = await vcs.getStatus(freshDir);
        eq(nonGit.isGitRepo, false);
        await vcs.initRepo(freshDir);
        const afterInit = await vcs.getStatus(freshDir);
        eq(afterInit.isGitRepo, true);
    });
});
