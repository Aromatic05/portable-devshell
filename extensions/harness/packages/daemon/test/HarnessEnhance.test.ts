import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import {
    DEFAULT_GLOBAL_SETTINGS,
    type DiffCommentRecord,
    type StepItem,
    type TurnRecord,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";

import {
    BackgroundCompactionCache,
    KeepAwake,
    OrchestratorError,
    UI_RENDER_TOOL,
    VcsService,
    buildPortableHandoff,
    computeIdleCompactionDelayMs,
    evaluateCacheExpiryHandoff,
    formatRestartNote,
    generateLightweightText,
    isBinaryFormat,
    isDefaultThreadTitle,
    loadRepoConfig,
    scanListeningPorts,
} from "../src/index.js";

import {
    createDaemonHarness,
    createFakeControlClient,
    createMockDriver,
    deq,
    eq,
    gate,
    initGitRepo,
    match,
    mkSampleThread,
    ok,
    openWs,
    postJson,
    rejects,
    sleep,
    waitFor,
} from "./DaemonTestSupport.js";

const exists = (p: string): Promise<boolean> =>
    stat(p).then(
        () => true,
        () => false,
    );
const isOrchCode = (code: string) => (e: unknown) =>
    e instanceof OrchestratorError && e.code === code;

describe("Harness Daemon Enhancements: ContextLifecycle, Ops, VCS, FTS5, UI Render & Orchestration", () => {
    it("1. ContextLifecycle: Portable Handoff priority/budget/omission, Idle Compaction 6 guards, BackgroundCompactionCache, & RestartNote", () => {
        const now = new Date().toISOString();
        const mkMsg = (
            seq: number,
            kind: "user_message" | "assistant_message",
            text: string,
            streaming?: boolean,
        ): StepItem => ({
            kind,
            id: `i-${seq}`,
            threadId: "t1",
            turnId: `turn-${seq}`,
            seq,
            text,
            ...(streaming ? { streaming: true } : {}),
            createdAt: now,
        });
        const items: StepItem[] = [
            mkMsg(1, "user_message", "ORIGINAL_GOAL_MIGRATE_AUTH_MODULE"),
            ...Array.from({ length: 18 }, (_, i) =>
                mkMsg(
                    i + 2,
                    i % 2 === 0 ? "assistant_message" : "user_message",
                    `Turn body #${i + 2} ${"x".repeat(420)}`,
                ),
            ),
            {
                kind: "tool_call",
                id: "tc-20",
                threadId: "t1",
                turnId: "turn-20",
                seq: 20,
                callId: "c-20",
                toolName: "ds_bash_run",
                source: "bridge",
                input: { command: "pnpm test" },
                status: "completed",
                output: "All 42 tests passed",
                createdAt: now,
            },
            mkMsg(21, "assistant_message", "PARTIAL_INTERRUPTED_TAIL", true),
        ];
        const comments: DiffCommentRecord[] = [
            {
                id: "c1",
                threadId: "t1",
                filePath: "src/auth.ts",
                line: 42,
                body: "UNRESOLVED_FIX_NONCE",
                resolved: false,
                createdAt: now,
            },
            {
                id: "c2",
                threadId: "t1",
                filePath: "src/old.ts",
                line: 9,
                body: "RESOLVED_SHOULD_SKIP",
                resolved: true,
                createdAt: now,
            },
        ];
        const handoff = buildPortableHandoff(items, {
            tokenCap: 1_024,
            diffComments: comments,
            sourceLabel: "Auth",
        });
        for (const s of [
            "ORIGINAL_GOAL_MIGRATE_AUTH_MODULE",
            "UNRESOLVED_FIX_NONCE",
            "PARTIAL_INTERRUPTED_TAIL",
            "(interrupted)",
            "ds_bash_run",
        ])
            ok(handoff.includes(s), `missing ${s}`);
        ok(!handoff.includes("RESOLVED_SHOULD_SKIP") && handoff.length <= 1_024 * 4 + 256);
        match(
            handoff,
            /\[Earlier history seq \d+\.\.\d+ omitted — call agent_inspect\(view="transcript"\) to inspect on demand\]/,
        );

        const nowMs = Date.parse("2026-12-26T12:00:00.000Z");
        const baseTh = mkSampleThread({
            id: "t-idle",
            sid: "s1",
            projectId: "p1",
            path: "/s1/main",
            target: { instance: "local", path: "/tmp" },
            createdAt: now,
            updatedAt: now,
        });
        const eligible = {
            ...baseTh,
            latestInputTokens: 120_000,
            promptCacheExpiresAt: new Date(nowMs + 5 * 60_000).toISOString(),
        };
        const turns: TurnRecord[] = [
            {
                id: "tr1",
                threadId: "t-idle",
                state: "completed",
                inputText: "hi",
                mode: "followUp",
                startedAt: now,
            },
        ];
        const gs = DEFAULT_GLOBAL_SETTINGS;

        eq(computeIdleCompactionDelayMs(eligible, turns, gs, false, nowMs), 3 * 60_000);
        for (const [label, res] of [
            [
                "mode off",
                computeIdleCompactionDelayMs(
                    eligible,
                    turns,
                    { ...gs, idleCompactionMode: "off" },
                    false,
                    nowMs,
                ),
            ],
            [
                "below minTokens",
                computeIdleCompactionDelayMs(
                    { ...eligible, latestInputTokens: 50_000 },
                    turns,
                    gs,
                    false,
                    nowMs,
                ),
            ],
            [
                "missing expiry",
                computeIdleCompactionDelayMs(
                    { ...baseTh, latestInputTokens: 120_000 },
                    turns,
                    gs,
                    false,
                    nowMs,
                ),
            ],
            [
                "already expired",
                computeIdleCompactionDelayMs(
                    { ...eligible, promptCacheExpiresAt: new Date(nowMs - 1_000).toISOString() },
                    turns,
                    gs,
                    false,
                    nowMs,
                ),
            ],
            [
                "last turn compaction",
                computeIdleCompactionDelayMs(
                    eligible,
                    [{ ...turns[0]!, isCompaction: true }],
                    gs,
                    false,
                    nowMs,
                ),
            ],
            ["pending work", computeIdleCompactionDelayMs(eligible, turns, gs, true, nowMs)],
            [
                "settled lifecycle",
                computeIdleCompactionDelayMs(
                    { ...eligible, lifecycle: "settled" },
                    turns,
                    gs,
                    false,
                    nowMs,
                ),
            ],
        ] as const)
            eq(res, undefined, `guard failed: ${label}`);

        // evaluateCacheExpiryHandoff: strictly decoupled handoff evaluation
        const expThread = {
            ...baseTh,
            driverKind: "acp" as const,
            driverInstanceId: "agy-acp",
            model: "gemini-4-neon",
            latestInputTokens: 120_000,
            promptCacheExpiresAt: new Date(nowMs - 5_000).toISOString(),
        };
        const hPending = evaluateCacheExpiryHandoff(expThread, turns, items, gs, nowMs);
        eq(hPending?.reason, "cache_expired");
        eq(hPending?.fromDriverInstanceId, "agy-acp");
        eq(hPending?.fromModel, "gemini-4-neon");
        eq(hPending?.sourceSeq, items.at(-1)!.seq);

        // Disabled, below threshold, warm cache, or latest item already a handoff notice => undefined
        eq(
            evaluateCacheExpiryHandoff(
                expThread,
                turns,
                items,
                { ...gs, autoHandoffOnCacheExpiry: false },
                nowMs,
            ),
            undefined,
        );
        eq(
            evaluateCacheExpiryHandoff(
                { ...expThread, latestInputTokens: 50_000 },
                turns,
                items,
                gs,
                nowMs,
            ),
            undefined,
        );
        eq(
            evaluateCacheExpiryHandoff(
                { ...expThread, promptCacheExpiresAt: new Date(nowMs + 60_000).toISOString() },
                turns,
                items,
                gs,
                nowMs,
            ),
            undefined,
        );
        eq(
            evaluateCacheExpiryHandoff(
                expThread,
                turns,
                [
                    ...items,
                    {
                        kind: "system_notice",
                        id: "notice:handoff:already",
                        threadId: expThread.id,
                        seq: 99,
                        level: "info",
                        text: "already handed off",
                        createdAt: now,
                    },
                ],
                gs,
                nowMs,
            ),
            undefined,
        );

        // Legacy row without promptCacheExpiresAt: 15m fallback for ACP/Codex/Native, 60m for Claude
        const legacyTurns: TurnRecord[] = [
            {
                ...turns[0]!,
                finishedAt: new Date(nowMs - 20 * 60_000).toISOString(),
            },
        ];
        eq(
            evaluateCacheExpiryHandoff(
                { ...expThread, promptCacheExpiresAt: undefined },
                legacyTurns,
                items,
                gs,
                nowMs,
            )?.reason,
            "cache_expired",
        );
        eq(
            evaluateCacheExpiryHandoff(
                { ...expThread, driverKind: "claude", promptCacheExpiresAt: undefined },
                legacyTurns,
                items,
                gs,
                nowMs,
            ),
            undefined,
        );
        eq(
            evaluateCacheExpiryHandoff(
                { ...expThread, driverKind: "claude", promptCacheExpiresAt: undefined },
                [{ ...turns[0]!, finishedAt: new Date(nowMs - 65 * 60_000).toISOString() }],
                items,
                gs,
                nowMs,
            )?.reason,
            "cache_expired",
        );

        const cache = new BackgroundCompactionCache();
        const thCtx = {
            ...baseTh,
            driverInstanceId: "d1",
            model: "m1",
            contextWindow: 100_000,
            latestInputTokens: 49_000,
        };
        deq(
            [
                cache.shouldPrepare(thCtx, gs),
                cache.shouldPrepare({ ...thCtx, latestInputTokens: 40_000 }, gs),
            ],
            [true, false],
        );
        cache.set(thCtx.id, {
            sourceSeq: 10,
            driverInstanceId: "d1",
            model: "m1",
            summary: "SUM",
            compactedUpToSeq: 10,
            createdAt: now,
        });
        deq(
            [
                cache.hasValid(thCtx),
                cache.hasValid({ ...thCtx, model: "m2" }),
                cache.takeIfValid(thCtx)?.summary,
                cache.takeIfValid(thCtx),
            ],
            [true, false, "SUM", undefined],
        );
        cache.set(thCtx.id, {
            sourceSeq: 10,
            driverInstanceId: "d1",
            model: "m1",
            summary: "S2",
            compactedUpToSeq: 10,
            createdAt: now,
        });
        cache.invalidate(thCtx.id);
        eq(cache.hasValid(thCtx), false);

        eq(formatRestartNote([]), undefined);
        const note = formatRestartNote(["Active turn interrupted", "Running child /s1/main/w1"])!;
        ok(note.includes("Active turn interrupted") && note.includes("Running child /s1/main/w1"));
    });

    it("2. HarnessOps: loadRepoConfig, generateLightweightText, KeepAwake ref-counting, & scanListeningPorts", async (t) => {
        const dir = await mkdtemp(join(tmpdir(), "harness-ops-"));
        t.after(() => rm(dir, { recursive: true, force: true }));
        eq(await loadRepoConfig(dir), undefined);
        await writeFile(
            join(dir, "harness.json"),
            JSON.stringify({
                defaultThreadEnvMode: "local-hybrid",
                worktreeSubmodules: "top-level",
                worktreeRetentionLimit: 3,
                scripts: [
                    {
                        name: "Setup",
                        command: "pnpm i",
                        runOnWorktreeCreate: true,
                        previewUrl: "http://127.0.0.1:5173",
                    },
                ],
            }),
        );
        const c1 = await loadRepoConfig(dir);
        deq(
            [
                c1?.sourceFile,
                c1?.worktreeSubmodules,
                c1?.worktreeRetentionLimit,
                c1?.scripts?.[0]?.runOnWorktreeCreate,
                c1?.scripts?.[0]?.previewUrl,
            ],
            ["harness.json", "top-level", 3, true, "http://127.0.0.1:5173"],
        );
        await writeFile(
            join(dir, ".devshell-harness.json"),
            JSON.stringify({ worktreeSubmodules: "recursive" }),
        );
        const c2 = await loadRepoConfig(dir);
        deq([c2?.sourceFile, c2?.worktreeSubmodules], [".devshell-harness.json", "recursive"]);

        for (const [kind, text, expected] of [
            [
                "thread_title",
                "Fix login redirect loop in auth middleware. Extra details.",
                "Fix login redirect loop in auth middleware",
            ],
            [
                "commit_message",
                "diff --git a/src/a.ts b/src/a.ts\n+hi\ndiff --git a/src/b.ts b/src/b.ts\n+yo",
                "chore: update src/a.ts, src/b.ts",
            ],
            ["branch_name", "Add OAuth PKCE", "feat/add-oauth-pkce"],
        ] as const)
            eq(await generateLightweightText(kind, { text }), expected);
        match(
            await generateLightweightText("pr_description", { text: "Added parser\nAdded tests" }),
            /- Added parser/,
        );
        eq(
            await generateLightweightText(
                "thread_title",
                { text: "hello" },
                async () => '"Clean LLM Title"\nsecond line',
            ),
            "Clean LLM Title",
        );

        const ka = new KeepAwake({ enabled: true });
        ka.acquire("run-1");
        ka.acquire("run-2");
        eq(ka.activeCount, 2);
        ka.release("run-1");
        eq(ka.activeCount, 1);
        ka.dispose();
        eq(ka.activeCount, 0);
        deq(await scanListeningPorts([]), []);
    });

    it("3. VcsService: binary format filter (not .svg/.db), index.lock retry, targeted checkpoint restore & missing worktree restore", async (t) => {
        for (const [p, expected] of [
            ["logo.png", true],
            ["doc.PDF", true],
            ["app.wasm", true],
            ["data.sqlite3", true],
            ["icon.svg", false],
            ["local.db", false],
            ["main.ts", false],
        ] as const)
            eq(isBinaryFormat(p), expected, `isBinaryFormat(${p})`);

        const dir = await mkdtemp(join(tmpdir(), "harness-vcs-enh-"));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const repoDir = join(dir, "repo");
        await initGitRepo(repoDir, {
            "keep.txt": "keep\n",
            "mod.txt": "v1\n",
            "icon.svg": "<svg>v1</svg>\n",
            "pic.png": "raw-png-v1",
        });
        const vcs = new VcsService({ worktreesRoot: join(dir, "wt") });
        await Promise.all([
            writeFile(join(repoDir, "pic.png"), "raw-png-v2"),
            writeFile(join(repoDir, "new.pdf"), "%PDF-1.7"),
            writeFile(join(repoDir, "icon.svg"), "<svg>v2</svg>\n"),
        ]);
        const byPath = new Map((await vcs.getWorkingDiff(repoDir)).map((d) => [d.path, d]));
        deq(
            [
                byPath.get("pic.png")?.patch,
                byPath.get("pic.png")?.additions,
                byPath.get("new.pdf")?.patch,
                byPath.get("new.pdf")?.additions,
            ],
            ["Binary file", 0, "Binary file", 0],
        );
        ok(
            (byPath.get("icon.svg")?.additions ?? 0) > 0 &&
                byPath.get("icon.svg")?.patch !== "Binary file",
        );

        let lockCalls = 0;
        const retryVcs = vcs.withExecutor(async () => {
            if (++lockCalls < 3)
                throw Object.assign(
                    new Error("fatal: Unable to create '.git/index.lock': File exists."),
                    { stderr: "index.lock" },
                );
            return { stdout: "true\n", stderr: "" };
        });
        deq([await retryVcs.isGitRepo(repoDir), lockCalls], [true, 3]);

        await writeFile(join(repoDir, "mod.txt"), "v2-cp\n");
        const cp = await vcs.captureCheckpoint(repoDir, "th1", "turn1");
        ok(cp?.startsWith("refs/harness/checkpoints/"));
        await Promise.all([
            writeFile(join(repoDir, "mod.txt"), "v3-dirty\n"),
            writeFile(join(repoDir, "extra.txt"), "delete-me\n"),
        ]);
        deq(
            [
                await vcs.restoreCheckpoint(repoDir, cp!),
                await readFile(join(repoDir, "mod.txt"), "utf8"),
                await exists(join(repoDir, "extra.txt")),
            ],
            [true, "v2-cp\n", false],
        );

        const wt = await vcs.createWorktree(repoDir, "harness/test/wt1", join(dir, "wt", "wt1"));
        await rm(wt.path, { recursive: true, force: true });
        deq(
            [
                await vcs.restoreMissingWorktree(repoDir, wt),
                await stat(wt.path).then(
                    (s) => s.isDirectory(),
                    () => false,
                ),
            ],
            [true, true],
        );
    });

    it("4. EventStore & Bridge: items_fts (exact phrase + ui_render), listItemsPage, runStepRetention, restartNote, & ui_render tool", async (t) => {
        const driver = createMockDriver("native");
        const h = await createDaemonHarness(t, { drivers: [driver] });
        const { store } = h;
        const pid = await h.mkProj("FtsProj");
        const { threadId: tid } = await h.mkThread(pid, { title: "Metrics Thread" });

        let uiResultOut = "";
        driver.onRunTurn = async (_i, ctx) => {
            ok((await ctx.toolExecutor!.listTools()).some((x) => x.name === UI_RENDER_TOOL.name));
            eq(
                (
                    await ctx.toolExecutor!.callTool(
                        "ui_render",
                        { root: { nope: true } },
                        ctx.signal,
                    )
                ).isError,
                true,
            );
            uiResultOut = (
                await ctx.toolExecutor!.callTool(
                    "ui_render",
                    {
                        title: "Latency Dashboard",
                        summary: "P99 latency breakdown",
                        state: { p99: 42 },
                        root: { type: "metric", label: "P99 API", value: "{{p99}}ms" },
                    },
                    ctx.signal,
                )
            ).output;
            return { status: "completed", assistantText: "Rendered dashboard" };
        };
        await h.sendWait(tid, "Show me exact phrase alpha beta gamma");
        ok(uiResultOut.includes("Latency Dashboard"));
        deq(
            [
                store.searchThreads('"alpha beta gamma"', { projectId: pid })[0]?.id,
                store.searchThreads("P99 API", { projectId: pid })[0]?.id,
            ],
            [tid, tid],
        );

        const base = store.nextItemSeq(tid);
        const oldIso = new Date(Date.now() - 5 * 86_400_000).toISOString();
        for (let i = 0; i < 6; i += 1)
            store.appendEvent({
                type: "item.appended",
                item: {
                    kind: "tool_call",
                    id: `big-${i}`,
                    threadId: tid,
                    turnId: "t-old",
                    seq: base + i,
                    callId: `c-${i}`,
                    toolName: "ds_bash_run",
                    source: "bridge",
                    input: {},
                    status: "completed",
                    output: "Z".repeat(10_000),
                    createdAt: oldIso,
                },
            });
        const p1 = store.listItemsPage(tid, { limit: 3 });
        const p2 = store.listItemsPage(tid, { beforeSeq: p1.oldestSeq, limit: 3 });
        deq(
            [p1.items.length, p1.hasMore, p2.items.length, p2.items[2]!.seq < p1.items[0]!.seq],
            [3, true, 3, true],
        );

        store.appendEvent({
            type: "thread.updated",
            thread: { ...store.getThread(tid)!, compactedUpToSeq: base + 2 },
        });
        eq(store.runStepRetention(Date.now()).prunedItems, 3);
        const [prunedItem, keptItem] = [store.getItem("big-0"), store.getItem("big-5")];
        ok(
            prunedItem?.kind === "tool_call" &&
                prunedItem.output === "[Output pruned by retention policy]" &&
                keptItem?.kind === "tool_call" &&
                keptItem.output?.length === 10_000,
        );

        const sub = await h.mkThread(pid, { parentThreadId: tid, name: "worker-1" });
        store.appendEvent({
            type: "turn.started",
            turn: {
                id: "lost-turn",
                threadId: sub.threadId,
                state: "running",
                inputText: "Build index",
                mode: "followUp",
                startedAt: new Date().toISOString(),
            },
        });
        store.recoverInterruptedRuns();
        ok(
            (store.getThread(sub.threadId)?.restartNote ?? "").includes("Build index") &&
                (store.getThread(tid)?.restartNote ?? "").includes(sub.path),
        );

        let seenPrompt = "";
        driver.onRunTurn = async (_i, ctx) => {
            seenPrompt = ctx.inputText;
            return { status: "completed", assistantText: "Resumed" };
        };
        await h.sendWait(tid, "Continue");
        ok(
            seenPrompt.includes("[Daemon Restart Notice]") &&
                store.getThread(tid)?.restartNote === undefined,
        );
    });

    it("5. Orchestrator: fork (fromTurnId/sideChat/groupId), switch_driver handoff, overflow recovery, rollback safety, edit_and_resend, checkout guard, settle/snooze, bg compaction & WS delta coalescing", async (t) => {
        const native = createMockDriver("native", {
            capabilities: { rollbackConversation: true, fork: true },
        });
        const claude = createMockDriver("claude", {
            capabilities: { rollbackConversation: false, fork: false },
        });
        const h = await createDaemonHarness(t, {
            drivers: [native, claude],
            orchestrator: { vcs: new VcsService() },
            server: true,
        });
        const { orch, store } = h;
        const repoDir = join(h.tempDir, "repo");
        await initGitRepo(repoDir, { "f.txt": "base\n" });
        const pid = await h.mkProj("OrchProj", repoDir);
        await h.run({ type: "project.update", projectId: pid, worktreeRetentionLimit: 1 });

        // 1) Point-in-time fork + groupId + sideChat rollback guard & archive cascade
        const { threadId: mainId } = await h.mkThread(pid, { title: "Main Work", worktree: true });
        const t1 = await h.sendWait(mainId, "Turn one goal");
        await h.sendWait(mainId, "Turn two details");
        const pitFork = await h.run<{ threadId: string; groupId?: string }>({
            type: "thread.fork",
            threadId: mainId,
            fromTurnId: t1.turnId,
        });
        const pitTexts = store.listItems(pitFork.threadId).map((i) => ("text" in i ? i.text : ""));
        ok(
            Boolean(pitFork.groupId) &&
                h.th(mainId)?.groupId === pitFork.groupId &&
                pitTexts.some((x) => x.includes("Turn one")) &&
                !pitTexts.some((x) => x.includes("Turn two")),
        );

        const side = await h.run<{ threadId: string; isSideChat?: boolean }>({
            type: "thread.fork",
            threadId: mainId,
            sideChat: true,
        });
        eq(side.isSideChat, true);
        await rejects(
            () =>
                h.run({
                    type: "thread.rollback",
                    threadId: mainId,
                    turnId: t1.turnId,
                    restoreFiles: true,
                }),
            isOrchCode("vcs.rollback_not_isolated"),
        );
        await h.run({ type: "thread.update", threadId: mainId, archived: true });
        eq(h.th(side.threadId)?.lifecycle, "archived");
        await h.run({ type: "thread.update", threadId: mainId, archived: false });

        // 2) switch_driver handoff + soft rewind + overflow recovery
        let claudePrompt = "";
        claude.onRunTurn = async (_i, ctx) => {
            claudePrompt = ctx.inputText;
            return {
                status: "completed",
                assistantText: "Claude picked up",
                externalSessionId: "c-sess-1",
            };
        };
        await h.run({
            type: "thread.switch_driver",
            threadId: mainId,
            driverInstanceId: "claude-cli",
        });
        eq(h.th(mainId)?.compactionSummary, undefined);
        eq(h.th(mainId)?.pendingHandoff?.reason, "driver_switch");
        eq(h.th(mainId)?.pendingHandoff?.fromDriverInstanceId, "native-default");
        const detailBeforeSend = await orch.getThreadDetail(mainId);
        eq(detailBeforeSend?.pendingHandoff?.reason, "driver_switch");
        const cTurn = await h.sendWait(mainId, "Continue with claude");
        ok(claudePrompt.includes("[Context Handoff]") && claudePrompt.includes("Turn one goal"));
        eq(h.th(mainId)?.pendingHandoff, undefined);
        eq(h.th(mainId)?.compactionSummary, undefined);
        ok(
            store
                .listItems(mainId)
                .some(
                    (i) =>
                        i.kind === "system_notice" &&
                        i.id.startsWith("notice:handoff:") &&
                        i.handoff?.reason === "driver_switch" &&
                        i.handoff?.toDriverInstanceId === "claude-cli",
                ),
        );

        await h.sendWait(mainId, "Bad turn to rewind");
        const softRb = await h.run<{ vcsRestored: boolean }>({
            type: "thread.rollback",
            threadId: mainId,
            turnId: cTurn.turnId,
            restoreFiles: false,
        });
        deq([softRb.vcsRestored, h.th(mainId)?.externalSessionId], [false, undefined]);

        claude.onRunTurn = async () => ({
            status: "failed",
            error: "prompt is too long: maximum context length exceeded",
        });
        await h.send(mainId, "Overflow prompt");
        await h.drain(mainId);
        ok(
            h.th(mainId)?.externalSessionId === undefined &&
                h.th(mainId)?.pendingHandoff?.reason === "overflow" &&
                h.th(mainId)?.compactionSummary === undefined &&
                store
                    .listItems(mainId)
                    .some((i) => i.kind === "system_notice" && i.text.includes("Portable Handoff")),
        );

        // Manual thread.handoff: arm same-model, cancel preserves session, re-arm cross-model & consume
        let manualPrompt = "";
        claude.onRunTurn = async (_i, ctx) => ({
            status: "completed",
            assistantText: ((manualPrompt = ctx.inputText), "Fresh session ok"),
            externalSessionId: "c-live-99",
        });
        await h.sendWait(mainId, "Recover from overflow");
        eq(h.th(mainId)?.externalSessionId, "c-live-99");

        await h.run({ type: "thread.handoff", threadId: mainId });
        eq(h.th(mainId)?.pendingHandoff?.reason, "manual");
        eq(h.th(mainId)?.externalSessionId, "c-live-99");
        await h.run({ type: "thread.handoff", threadId: mainId, cancel: true });
        eq(h.th(mainId)?.pendingHandoff, undefined);
        eq(h.th(mainId)?.externalSessionId, "c-live-99");

        await h.run({
            type: "thread.handoff",
            threadId: mainId,
            targetDriverInstanceId: "claude-cli",
            targetModel: "claude-opus-4-6",
        });
        eq(h.th(mainId)?.pendingHandoff?.reason, "manual");
        eq(h.th(mainId)?.model, "claude-opus-4-6");
        await h.sendWait(mainId, "Continue after manual handoff");
        ok(manualPrompt.includes("[Context Handoff]"));
        eq(h.th(mainId)?.pendingHandoff, undefined);
        ok(
            store
                .listItems(mainId)
                .some(
                    (i) =>
                        i.kind === "system_notice" &&
                        i.id.startsWith("notice:handoff:") &&
                        i.handoff?.reason === "manual" &&
                        i.handoff?.toModel === "claude-opus-4-6",
                ),
        );

        // 3) edit_and_resend + shared checkout branch guard
        const { threadId: shA } = await h.mkThread(pid, { title: "Shared A", worktree: false });
        const { threadId: shB } = await h.mkThread(pid, { title: "Shared B", worktree: false });
        const e1 = await h.sendWait(shA, "Original prompt 1");
        const e2 = await h.sendWait(shA, "Original prompt 2");
        await h.run({
            type: "thread.edit_and_resend",
            threadId: shA,
            turnId: e2.turnId,
            message: "Edited prompt 2",
        });
        await h.drain(shA);
        const shATurns = store.listTurns(shA);
        deq(
            [shATurns.map((x) => x.inputText), shATurns[0]?.id],
            [["Original prompt 1", "Edited prompt 2"], e1.turnId],
        );

        const [gRun, gStarted] = [gate(), gate()];
        native.onRunTurn = async () => {
            gStarted.resolve();
            await gRun.p;
            return { status: "completed", assistantText: "done" };
        };
        await h.send(shA, "Hold checkout");
        await gStarted.p;
        await rejects(
            () =>
                h.run({
                    type: "vcs.switch_branch",
                    threadId: shB,
                    branch: "feature-x",
                    create: true,
                }),
            isOrchCode("vcs.checkout_busy"),
        );
        gRun.resolve();
        await h.drain(shA);

        // 4) settle + worktree retention pruning + snooze wake
        const { threadId: wt1 } = await h.mkThread(pid, { worktree: true, title: "WT1" });
        const { threadId: wt2 } = await h.mkThread(pid, { worktree: true, title: "WT2" });
        const wt1Path = h.th(wt1)!.target.worktree!.path;
        await h.run({ type: "thread.settle", threadId: wt1 });
        await sleep(20);
        await h.run({ type: "thread.settle", threadId: wt2 });
        deq([h.th(wt1)?.lifecycle, await exists(wt1Path)], ["settled", false]);
        await h.run({ type: "thread.settle", threadId: wt2, unsettle: true });
        eq(h.th(wt2)?.lifecycle, "alive");
        await h.run({
            type: "thread.update",
            threadId: shB,
            snoozedUntil: new Date(Date.now() + 40).toISOString(),
        });
        await waitFor(() => h.th(shB)?.snoozedUntil === undefined && h.th(shB)?.unread === true);

        // 5) bg compaction + WS delta coalescing + HTTP endpoints + question attachments + child question bubbling + suggestedPrompt
        native.onRunTurn = async (_i, ctx) => {
            ctx.emit({ type: "token_usage", inputTokens: 60_000, outputTokens: 1_000 });
            for (const d of ["hello ", "wor", "ld!"])
                ctx.emit({ type: "assistant_delta", itemId: `a:${ctx.turnId}`, delta: d });
            return { status: "completed", assistantText: "hello world!" };
        };
        store.appendEvent({ type: "thread.usage_updated", threadId: shB, contextWindow: 100_000 });
        const ws = await openWs(h.started!.wsUrl);
        t.after(() => ws.close());
        const wsDeltas: WsServerMessage[] = [];
        ws.on("message", (d) => wsDeltas.push(JSON.parse(String(d)) as WsServerMessage));
        ws.send(JSON.stringify({ type: "hello", protocolVersion: "1.0.0" }));
        ws.send(JSON.stringify({ type: "subscribe_thread", threadId: shB }));
        await waitFor(() => wsDeltas.some((m) => m.type === "thread_snapshot"));

        await h.sendWait(shB, "Generate background compaction and stream");
        await orch.effects.drain();
        deq(
            [
                (await orch.getThreadDetail(shB))?.preparedCompactionReady,
                (
                    await h.run<{ usedPreparedCompaction?: boolean }>({
                        type: "thread.compact",
                        threadId: shB,
                    })
                ).usedPreparedCompaction,
            ],
            [true, true],
        );

        const [itemsRes, portsRes, cmRes] = await Promise.all([
            fetch(`${h.started!.url}/api/threads/${shB}/items?limit=2`).then(
                (r) => r.json() as Promise<{ items: StepItem[] }>,
            ),
            fetch(`${h.started!.url}/api/threads/${shB}/ports`).then(
                (r) => r.json() as Promise<{ ports: unknown[] }>,
            ),
            postJson<{ message?: string }>(
                `${h.started!.url}/api/threads/${shB}/vcs/commit-message`,
                {},
            ),
        ]);
        ok(
            itemsRes.items.length === 2 &&
                Array.isArray(portsRes.ports) &&
                cmRes.status === 200 &&
                typeof cmRes.json.message === "string",
        );

        native.onRunTurn = async (_i, ctx) => {
            await ctx.requestUserInput!({ prompt: "Attach screenshot" });
            return { status: "completed", assistantText: "got it" };
        };
        await h.send(shB, "ask");
        await waitFor(() => store.listPendingQuestions(shB).length === 1);
        const qId = store.listPendingQuestions(shB)[0]!.id;
        await h.run({
            type: "question.answer",
            questionId: qId,
            answer: "See attached",
            attachments: [{ id: "a1", name: "shot.png", mimeType: "image/png", size: 123 }],
        });
        await h.drain(shB);
        eq(store.getQuestion(qId)?.answerAttachments?.[0]?.name, "shot.png");

        const textEvs = wsDeltas
            .filter(
                (m): m is Extract<WsServerMessage, { type: "event_delta" }> =>
                    m.type === "event_delta",
            )
            .flatMap((m) =>
                m.events.filter((e) => e.event.type === "item.delta" && e.event.field === "text"),
            );
        deq(
            [textEvs.length, textEvs[0]?.event.type === "item.delta" ? textEvs[0].event.delta : ""],
            [1, "world!"],
        );

        const shAThread = store.getThread(shA)!;
        const child = await h.run<{ threadId: string }>({
            type: "thread.create",
            projectId: shAThread.projectId,
            parentThreadId: shA,
            name: "helper",
            driverInstanceId: shAThread.driverInstanceId,
        });
        native.onRunTurn = async (_i, ctx) => {
            if (ctx.thread.id === child.threadId)
                await ctx.requestUserInput!({ prompt: "Approve schema change?" });
            return { status: "completed", assistantText: "done" };
        };
        await h.send(child.threadId, "work");
        await waitFor(() => store.listPendingQuestions(child.threadId).length === 1);
        ok(
            store
                .listItems(shA)
                .some(
                    (i) => i.kind === "agent_event" && i.summary.includes("Approve schema change?"),
                ) && store.getThread(shA)?.unread === true,
        );
        await h.run({
            type: "question.answer",
            questionId: store.listPendingQuestions(child.threadId)[0]!.id,
            answer: "yes",
        });
        await h.drain(child.threadId);
        await orch.effects.drain();
        ok(Boolean(store.getThread(child.threadId)?.suggestedPrompt));
    });

    it("6. Performance: non-blocking diff cache, diff_summary patch strip, itemLimit=60, SWR shell snapshot, & HTTP br/gzip", async (t) => {
        const webDistDir = await mkdtemp(join(tmpdir(), "harness-webdist-"));
        t.after(() => rm(webDistDir, { recursive: true, force: true }));
        await mkdir(join(webDistDir, "assets"), { recursive: true });
        const bigJs = `export const payload = ${JSON.stringify("alpha-beta-gamma-".repeat(200))};\n`;
        await writeFile(
            join(webDistDir, "index.html"),
            `<!doctype html><html><head><title>App</title></head><body>${"<div>ok</div>".repeat(120)}</body></html>`,
            "utf8",
        );
        await writeFile(join(webDistDir, "assets", "app.abc123.js"), bigJs, "utf8");

        const instGate = gate();
        const control = createFakeControlClient({
            connected: true,
            instances: [
                { name: "local", ready: true, kind: "local", homeDirectory: tmpdir() },
                { name: "remote-1", ready: true, kind: "ssh", homeDirectory: "/home/r1" },
            ],
        });
        const origListInstances = control.listInstances.bind(control);
        control.listInstances = async () => {
            await instGate.p;
            return await origListInstances();
        };

        const h = await createDaemonHarness(t, {
            drivers: [createMockDriver("native")],
            orchestrator: { controlClient: control },
            server: { webDistDir },
        });
        const { orch, store } = h;

        // 1) SWR shell snapshot must NOT block on cold Control listInstances(), then emits instances.updated
        const wInst = h.watch("instances.updated");
        const snap0 = await orch.getShellSnapshot();
        eq(snap0.instances[0]?.name, "local");
        instGate.resolve();
        await waitFor(() => wInst.list.length >= 1);
        const snap1 = await orch.getShellSnapshot();
        ok(snap1.instances.some((i) => i.name === "remote-1"));
        wInst.unsub();

        const repoDir = join(h.tempDir, "perf-repo");
        await initGitRepo(repoDir, { "README.md": "hello\n" });
        const proj = await h.mkProj("PerfRepo", repoDir);
        const { threadId: tid } = await h.mkThread(proj);

        // 2) Historical diff_summary patch stripped + default itemLimit = 60
        const now = new Date().toISOString();
        for (let i = 1; i <= 75; i += 1) {
            store.appendEvent(
                {
                    type: "item.appended",
                    item:
                        i === 75
                            ? {
                                  kind: "diff_summary",
                                  id: `ds:${i}`,
                                  threadId: tid,
                                  turnId: "t-old",
                                  seq: i,
                                  files: [
                                      {
                                          path: "big.ts",
                                          additions: 500,
                                          deletions: 10,
                                          patch: "+line\n".repeat(1000),
                                      },
                                  ],
                                  createdAt: now,
                              }
                            : {
                                  kind: "assistant_message",
                                  id: `m:${i}`,
                                  threadId: tid,
                                  turnId: "t-old",
                                  seq: i,
                                  text: `msg-${i} ${"z".repeat(40)}`,
                                  createdAt: now,
                              },
                },
                { projectId: proj, threadId: tid },
            );
        }
        await writeFile(join(repoDir, "README.md"), "hello\nworld\n", "utf8");

        // 3) getThreadDetail returns immediately without blocking on git diff, then emits diff.updated asynchronously
        const diffGate = gate();
        const origDiff = orch.getThreadDiff.bind(orch);
        let diffCalls = 0;
        orch.getThreadDiff = async (...args) => {
            diffCalls += 1;
            await diffGate.p;
            return await origDiff(...args);
        };
        const wDiff = h.watch("diff.updated");
        const det0 = await orch.getThreadDetail(tid);
        ok(det0 !== undefined);
        eq(det0.items.length, 60);
        eq(det0.hasMoreItems, true);
        eq(det0.oldestItemSeq, 16);
        const lastItem = det0.items.at(-1);
        ok(
            lastItem?.kind === "diff_summary" &&
                lastItem.files[0]?.patch === undefined &&
                lastItem.files[0]?.additions === 500,
        );
        eq(det0.diff.length, 0);
        diffGate.resolve();
        await waitFor(() => wDiff.list.length === 1);
        eq(diffCalls, 1);
        // Subsequent call within TTL hits warm diff cache with zero extra git calls
        const det1 = await orch.getThreadDetail(tid);
        eq(det1?.diff.length, 1);
        eq(diffCalls, 1);
        // Explicit diff.refresh still fetches fresh diff
        await h.run({ type: "diff.refresh", threadId: tid });
        eq(diffCalls, 2);
        wDiff.unsub();

        // 4) Static br/gzip compression + Vary + JSON gzip compression (>=2048B)
        const rawGet = (path: string, headers: Record<string, string> = {}) =>
            new Promise<{
                status: number;
                headers: Record<string, string | string[] | undefined>;
                body: Buffer;
            }>((resolve, reject) => {
                const req = httpRequest(
                    `${h.started!.url}${path}`,
                    { method: "GET", headers },
                    (res) => {
                        const chunks: Buffer[] = [];
                        res.on("data", (c: Buffer) => chunks.push(c));
                        res.on("end", () =>
                            resolve({
                                status: res.statusCode ?? 0,
                                headers: res.headers,
                                body: Buffer.concat(chunks),
                            }),
                        );
                    },
                );
                req.on("error", reject);
                req.end();
            });

        const brRes = await rawGet("/assets/app.abc123.js", { "accept-encoding": "br, gzip" });
        deq(
            [brRes.status, brRes.headers["content-encoding"], brRes.headers.vary],
            [200, "br", "Accept-Encoding"],
        );
        eq(brotliDecompressSync(brRes.body).toString("utf8"), bigJs);

        const gzRes = await rawGet("/assets/app.abc123.js", { "accept-encoding": "gzip" });
        deq(
            [gzRes.status, gzRes.headers["content-encoding"], gzRes.headers.vary],
            [200, "gzip", "Accept-Encoding"],
        );
        eq(gunzipSync(gzRes.body).toString("utf8"), bigJs);

        const spaRes = await rawGet("/my-project/thr-123", { "accept-encoding": "gzip" });
        deq(
            [spaRes.status, spaRes.headers["content-encoding"], spaRes.headers.vary],
            [200, "gzip", "Accept-Encoding"],
        );
        ok(gunzipSync(spaRes.body).toString("utf8").includes('<base href="/" />'));

        const apiRes = await rawGet(`/api/threads/${tid}`, { "accept-encoding": "gzip" });
        deq(
            [apiRes.status, apiRes.headers["content-encoding"], apiRes.headers.vary],
            [200, "gzip", "Accept-Encoding"],
        );
        const parsedApi = JSON.parse(gunzipSync(apiRes.body).toString("utf8")) as {
            items: StepItem[];
        };
        eq(parsedApi.items.length, 60);
    });

    it("7. Auto-title: default title detection, native thread_title_updated, skip redundant regen, & cross-driver generateText fallback", async (t) => {
        for (const [title, path, expected] of [
            ["", "/abc123/main", true],
            ["main", "/abc123/main", true],
            ["worker-1", "/abc123/main/worker-1", true],
            ["新会话", "/abc123/main", true],
            ["Scratch Session", "/abc123/main", true],
            ["New session", "/abc123/main", true],
            ["未命名会话", "/abc123/main", true],
            ["branch-auth", "/abc123/main", true],
            ["Fix auth redirect", "/abc123/main", false],
        ] as const)
            eq(isDefaultThreadTitle({ title, path }), expected, `isDefaultThreadTitle(${title})`);

        const native = createMockDriver("native");
        const claude = createMockDriver("claude");
        const acp = createMockDriver("acp");
        const genCalls: Array<{ id: string; model?: string; prompt: string }> = [];
        native.generateText = async (cfg, prompt) => {
            genCalls.push({ id: cfg.id, model: cfg.model, prompt });
            return "Fallback Generated Title";
        };
        claude.generateText = async (cfg, prompt) => {
            genCalls.push({ id: cfg.id, model: cfg.model, prompt });
            return "Claude Explicit Title";
        };

        const h = await createDaemonHarness(t, {
            env: { OPENAI_API_KEY: "test-key" },
            drivers: [native, claude, acp],
        });
        const { orch } = h;
        h.store.upsertDriverConfig({ ...h.cfg("native-default")!, model: "gpt-5.4" });
        const pid = await h.mkProj("TitleProj");
        await h.run({
            type: "settings.update",
            patch: { autoTitleEnabled: true, suggestedNextPromptEnabled: false },
        });

        // 1) Native thread_title_updated applies cleaned title on default title & skips post-turn regen
        const { threadId: tNative } = await h.mkThread(pid, {
            title: "新会话",
            driverInstanceId: "agy-acp",
        });
        acp.onRunTurn = async (_i, ctx) => {
            ctx.emit({
                type: "thread_title_updated",
                title: "  Native ACP Title\nSecond line ignored  ",
            });
            return { status: "completed", assistantText: "Done" };
        };
        await h.sendWait(tNative, "Fix the auth flow");
        await orch.effects.drain();
        eq(h.th(tNative)?.title, "Native ACP Title");
        eq(genCalls.length, 0);

        // 2) Previously auto-titled thread accepts refined native title, until manually renamed
        acp.onRunTurn = async (_i, ctx) => {
            ctx.emit({ type: "thread_title_updated", title: "Refined ACP Title" });
            return { status: "completed", assistantText: "Done 2" };
        };
        await h.sendWait(tNative, "Also handle refresh tokens");
        eq(h.th(tNative)?.title, "Refined ACP Title");

        await h.run({ type: "thread.update", threadId: tNative, title: "My Manual Title" });
        acp.onRunTurn = async (_i, ctx) => {
            ctx.emit({ type: "thread_title_updated", title: "Should Not Clobber" });
            return { status: "completed", assistantText: "Done 3" };
        };
        await h.sendWait(tNative, "Another turn");
        eq(h.th(tNative)?.title, "My Manual Title");

        // 3) ACP thread without native title falls back to enabled Native driver's generateText using Native's own model
        const { threadId: tFallback } = await h.mkThread(pid, {
            title: "Scratch Session",
            driverInstanceId: "agy-acp",
            model: "acp-only-model",
        });
        acp.onRunTurn = async () => ({
            status: "completed",
            assistantText: "Investigated build failure",
        });
        await h.sendWait(tFallback, "Debug CI build failure");
        await orch.effects.drain();
        eq(h.th(tFallback)?.title, "Fallback Generated Title");
        eq(genCalls.length, 1);
        eq(genCalls[0]?.id, "native-default");
        eq(genCalls[0]?.model, "gpt-5.4");

        // 4) Explicit textGenDriverInstanceId + textGenModel uses that driver & model
        await h.run({
            type: "settings.update",
            patch: {
                textGenDriverInstanceId: "claude-cli",
                textGenModel: "claude-haiku-4-5",
            },
        });
        await h.run({ type: "thread.regenerate_title", threadId: tFallback });
        eq(h.th(tFallback)?.title, "Claude Explicit Title");
        eq(genCalls.length, 2);
        eq(genCalls[1]?.id, "claude-cli");
        eq(genCalls[1]?.model, "claude-haiku-4-5");
    });

    it("8. Prompts: settings.update(globalPrompt), driver.upsert(promptConfig), turnContext wiring, & GET /api/prompts/preview", async (t) => {
        const native = createMockDriver("native");
        const claude = createMockDriver("claude");
        const h = await createDaemonHarness(t, {
            drivers: [native, claude],
            server: true,
        });
        const { store } = h;

        const repoDir = join(h.tempDir, "prompt-repo");
        await mkdir(repoDir, { recursive: true });
        await writeFile(
            join(repoDir, "AGENTS.md"),
            "# Repo Agents Guide\nAlways use strict types.\n",
            "utf8",
        );
        const pid = await h.mkProj("PromptProj", repoDir);
        await h.run({
            type: "project.update",
            projectId: pid,
            instructions: "### Coding & Verification Rules\n- Run pnpm test.",
        });
        await h.run({
            type: "memory.upsert",
            scope: "project",
            projectId: pid,
            key: "build.cmd",
            title: "Build command",
            content: "Run pnpm build",
        });

        await h.run({
            type: "settings.update",
            patch: { globalPrompt: "Always answer concisely." },
        });
        eq(store.getGlobalSettings().globalPrompt, "Always answer concisely.");

        const nativeCfg = store.getDriverConfig("native-default")!;
        await h.run({
            type: "driver.upsert",
            config: {
                ...nativeCfg,
                promptConfig: {
                    basePrompt: "Custom native base prompt.",
                    appendix: "Prefer parallel reads.",
                    sections: { memory: false },
                },
            },
        });
        const savedNative = store.getDriverConfig("native-default")!;
        deq(savedNative.promptConfig, {
            basePrompt: "Custom native base prompt.",
            appendix: "Prefer parallel reads.",
            sections: { memory: false },
        });

        let seenGlobal: string | undefined;
        let seenDriverPrompt: unknown;
        native.onRunTurn = async (_i, ctx) => {
            seenGlobal = ctx.globalPrompt;
            seenDriverPrompt = ctx.driverPromptConfig;
            return { status: "completed", assistantText: "ok" };
        };
        const { threadId } = await h.mkThread(pid);
        await h.sendWait(threadId, "hello");
        eq(seenGlobal, "Always answer concisely.");
        deq(seenDriverPrompt, savedNative.promptConfig);

        const nativeRes = await fetch(
            `${h.started!.url}/api/prompts/preview?driverId=native-default&projectId=${encodeURIComponent(pid)}`,
        );
        eq(nativeRes.status, 200);
        const nativePreview = (await nativeRes.json()) as {
            driverId: string;
            driverKind: string;
            mode: string;
            parts: Array<{ id: string; source: string; enabled: boolean; estimatedTokens: number }>;
            combined: string;
            totalChars: number;
            totalEstimatedTokens: number;
            workspaceFiles?: Array<{ filename: string; chars: number; preview: string }>;
        };
        deq(
            [nativePreview.driverId, nativePreview.driverKind, nativePreview.mode],
            ["native-default", "native", "full"],
        );
        const partById = new Map(nativePreview.parts.map((p) => [p.id, p]));
        eq(partById.get("base")?.enabled, true);
        eq(partById.get("global")?.enabled, true);
        eq(partById.get("agent")?.enabled, true);
        eq(partById.get("project")?.enabled, true);
        eq(partById.get("workspace")?.enabled, true);
        eq(partById.get("memory")?.enabled, false);
        ok(nativePreview.combined.includes("Custom native base prompt."));
        ok(nativePreview.combined.includes("Always answer concisely."));
        ok(nativePreview.combined.includes("Prefer parallel reads."));
        ok(nativePreview.combined.includes("Always use strict types."));
        ok(!nativePreview.combined.includes("Run pnpm build"));
        eq(nativePreview.workspaceFiles?.[0]?.filename, "AGENTS.md");
        ok((nativePreview.workspaceFiles?.[0]?.chars ?? 0) > 10);
        ok(
            nativePreview.totalChars === nativePreview.combined.length &&
                nativePreview.totalEstimatedTokens > 0,
        );

        const claudeRes = await fetch(
            `${h.started!.url}/api/prompts/preview?driverId=claude-cli&projectId=${encodeURIComponent(pid)}`,
        );
        eq(claudeRes.status, 200);
        const claudePreview = (await claudeRes.json()) as {
            mode: string;
            parts: Array<{ id: string }>;
        };
        eq(claudePreview.mode, "append");
        eq(
            claudePreview.parts.some((p) => p.id === "base"),
            false,
        );

        const missingDriver = await fetch(`${h.started!.url}/api/prompts/preview`);
        eq(missingDriver.status, 400);
        const unknownDriver = await fetch(`${h.started!.url}/api/prompts/preview?driverId=no-such`);
        eq(unknownDriver.status, 404);

        await h.run({ type: "settings.update", patch: { globalPrompt: "" } });
        eq(store.getGlobalSettings().globalPrompt, undefined);
    });

    it("9. Transcript export: POST /api/threads/:id/transcript-export writes jsonl & md files", async (t) => {
        const h = await createDaemonHarness(t, { server: true });
        const { store } = h;
        const pid = await h.mkProj("ExportProj");
        const { threadId } = await h.mkThread(pid, { title: "Transcript Export Test" });
        const thread = store.getThread(threadId)!;
        const now = "2026-12-27T00:00:00.000Z";
        const scope = { projectId: pid, sid: thread.sid, threadId };
        store.appendEvent(
            {
                type: "turn.started",
                turn: {
                    id: "turn-exp-1",
                    threadId,
                    state: "running",
                    inputText: "Hello transcript",
                    mode: "followUp",
                    startedAt: now,
                },
            },
            scope,
        );
        store.appendEvent(
            {
                type: "turn.completed",
                turn: {
                    id: "turn-exp-1",
                    threadId,
                    state: "completed",
                    inputText: "Hello transcript",
                    mode: "followUp",
                    startedAt: now,
                    finishedAt: "2026-12-27T00:00:02.000Z",
                },
            },
            scope,
        );
        store.appendEvent(
            {
                type: "item.appended",
                item: {
                    id: "item-exp-1",
                    threadId,
                    turnId: "turn-exp-1",
                    seq: 1,
                    kind: "user_message",
                    text: "Hello transcript",
                    createdAt: now,
                },
            },
            scope,
        );
        store.appendEvent(
            {
                type: "item.appended",
                item: {
                    id: "item-exp-2",
                    threadId,
                    turnId: "turn-exp-1",
                    seq: 2,
                    kind: "assistant_message",
                    text: "Exported answer body.",
                    createdAt: "2026-12-27T00:00:01.000Z",
                },
            },
            scope,
        );

        const res = await fetch(`${h.started!.url}/api/threads/${threadId}/transcript-export`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ format: "jsonl" }),
        });
        eq(res.status, 200);
        const exported = (await res.json()) as {
            path: string;
            format: string;
            turnCount: number;
            itemCount: number;
            bytes: number;
        };
        eq(exported.format, "jsonl");
        eq(exported.turnCount, 1);
        eq(exported.itemCount, 2);
        ok(exported.path.endsWith(".jsonl"));
        ok(exported.bytes > 0);
        const content = await readFile(exported.path, "utf8");
        const lines = content
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as { type: string });
        deq(
            lines.map((l) => l.type),
            ["thread", "turn", "item", "item"],
        );
        ok(content.includes("Exported answer body."));

        const mdRes = await fetch(`${h.started!.url}/api/threads/${threadId}/transcript-export`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ format: "md" }),
        });
        eq(mdRes.status, 200);
        const mdExported = (await mdRes.json()) as { path: string; format: string };
        eq(mdExported.format, "md");
        ok(mdExported.path.endsWith(".md"));
        const mdText = await readFile(mdExported.path, "utf8");
        ok(mdText.includes("## User") && mdText.includes("Exported answer body."));

        const badFmt = await fetch(`${h.started!.url}/api/threads/${threadId}/transcript-export`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ format: "xml" }),
        });
        eq(badFmt.status, 400);

        const missing = await fetch(
            `${h.started!.url}/api/threads/no-such-thread/transcript-export`,
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({}),
            },
        );
        eq(missing.status, 404);

        const actRes = await fetch(`${h.started!.url}/api/threads/${threadId}/activity`);
        eq(actRes.status, 200);
        const actBody = (await actRes.json()) as {
            subagents: unknown[];
            backgroundTasks: unknown[];
            ports: unknown[];
            totalToolCalls: number;
        };
        ok(Array.isArray(actBody.subagents) && Array.isArray(actBody.backgroundTasks));
        eq(actBody.totalToolCalls, 0);
    });
});
