import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { HarnessClient } from "@portable-devshell/harness-client-runtime";
import {
    DEFAULT_GLOBAL_SETTINGS,
    type DiffCommentRecord,
    type GlobalSettings,
    type HarnessCommand,
    type HarnessEvent,
    type JsonObject,
    type StepItem,
    type ThreadPlanStep,
    type TurnRecord,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";
import { DriverCapabilityError } from "@portable-devshell/harness-driver-core";
import { NativeDriver } from "@portable-devshell/harness-driver-native";
import { WebSocket } from "ws";

import {
    BackgroundCompactionCache,
    EventStore,
    MAX_TOOL_CALL_OUTPUT_BYTES,
    UI_RENDER_TOOL,
    VcsService,
    buildPortableHandoff,
    computeIdleCompactionDelayMs,
    discoverRunningRuntimeState,
    evaluateCacheExpiryHandoff,
    formatRestartNote,
    getRuntimeStatePath,
    isDefaultThreadTitle,
    parseDaemonCliArgs,
    readRuntimeState,
    removeRuntimeState,
    resolveRuntimeStateDiscoveryDirs,
    validateHarnessCommand,
    writeRuntimeState,
} from "../src/index.js";

import {
    apiFetch,
    createDaemonHarness,
    createFakeControlClient,
    createMockDriver,
    createScriptedChannel,
    deq,
    eq,
    exists,
    gate,
    initGitRepo,
    isOrchCode,
    match,
    mkFiles,
    mkMsg,
    mkSampleThread,
    mkTurn,
    mkUi,
    ok,
    openWs,
    postJson,
    rawHttpGet,
    rejects,
    runGit,
    sleep,
    throws,
    waitFor,
} from "./DaemonTestSupport.js";

describe("Daemon Core: Store, Turns, Streaming, Compaction, Questions & Transport", () => {
    it("1. EventStore SQLite WAL, replay cursor validation, crash recovery, & FTS5 memory search", async (t) => {
        const dir = await mkdtemp(join(tmpdir(), "harness-core-store-"));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const dbPath = join(dir, "harness.db");
        const now = new Date().toISOString();
        const ts = { createdAt: now, updatedAt: now };
        const s1 = new EventStore({ dbPath, env: {} });
        const logId = s1.eventLogId;
        const cfgs = s1.listDriverConfigs();
        const nativeDef = cfgs.find((d) => d.id === "native-default");
        ok(
            logId.length > 0 &&
                nativeDef?.apiProtocol === "openai-responses" &&
                nativeDef.model === undefined &&
                nativeDef.models === undefined,
        );
        ok(cfgs.some((d) => d.id === "claude-cli") && cfgs.some((d) => d.id === "codex-cli"));
        ok(cfgs.some((d) => d.id === "acp-generic" && !d.enabled));
        const target = { instance: "local", path: dir };
        const th1 = mkSampleThread({
            id: "t1",
            sid: "a7k2m9",
            projectId: "p1",
            path: "/a7k2m9/main",
            target,
            ...ts,
        });
        for (const ev of [
            { type: "project.upserted", project: { id: "p1", name: "A", target, ...ts } },
            {
                type: "session.created",
                session: { sid: "a7k2m9", projectId: "p1", title: "S1", ...ts },
            },
            { type: "thread.created", thread: th1 },
        ] as HarnessEvent[])
            s1.appendEvent(ev);
        const seq0 = s1.latestSeq;
        const turn = mkTurn("to", "t1", "x", { state: "running", startedAt: now });
        const appr = {
            id: "ao",
            threadId: "t1",
            threadPath: "/a7k2m9/main",
            turnId: "to",
            source: "bridge" as const,
            toolName: "ds_bash_run",
            summary: "ls",
            status: "pending" as const,
            createdAt: now,
        };
        for (const ev of [
            { type: "turn.started", turn },
            { type: "approval.requested", approval: appr },
            {
                type: "item.appended",
                item: mkMsg(1, "assistant_message", "p", {
                    id: "ia",
                    threadId: "t1",
                    turnId: "to",
                    streaming: true,
                    createdAt: now,
                }),
            },
            {
                type: "item.appended",
                item: {
                    kind: "tool_call",
                    id: "it",
                    threadId: "t1",
                    turnId: "to",
                    seq: 2,
                    callId: "c1",
                    toolName: "ds_bash_run",
                    source: "bridge",
                    input: {},
                    status: "running",
                    createdAt: now,
                },
            },
        ] as HarnessEvent[])
            s1.appendEvent(ev);
        const r1 = s1.listEventsAfter(logId, seq0);
        deq([r1.valid, r1.events.length, s1.listEventsAfter("wrong", 0).valid], [true, 4, false]);
        s1.pruneOldEvents(1);
        eq(s1.listEventsAfter(logId, 1).valid, false);
        for (const m of [
            {
                id: "m1",
                scope: "global" as const,
                key: "sqlite-rule",
                title: "SQLite",
                content: "Use node:sqlite with WAL and avoid c++ addons.",
                tags: ["sqlite", "node:sqlite", "c++"],
            },
            {
                id: "m2",
                scope: "project" as const,
                projectId: "proj-a",
                key: "deploy",
                title: "Proj A",
                content: "Deploy using image registry with WAL backups.",
                tags: ["deploy"],
            },
            {
                id: "m3",
                scope: "thread" as const,
                threadId: "thread-x",
                key: "note",
                title: "Scratch",
                content: "Verify WAL recovery before merging.",
                tags: ["todo"],
            },
        ])
            s1.appendEvent({ type: "memory.upserted", memory: { ...m, ...ts } });
        for (const [q, exp] of [
            [{ query: "WAL" }, 3],
            [{ scope: "project", projectId: "proj-b", query: "registry" }, 0],
            [{ query: "node:sqlite" }, 1],
            [{ query: "c++" }, 1],
        ] as const)
            eq(s1.searchMemories(q).length, exp);
        deq(
            [
                s1.searchMemories({ scope: "project", projectId: "proj-a", query: "registry" })[0]
                    ?.id,
                s1.searchMemories({ scope: "thread", threadId: "thread-x", query: "recovery" })[0]
                    ?.id,
            ],
            ["m2", "m3"],
        );
        s1.close();
        const s2 = new EventStore({ dbPath, env: {} });
        t.after(() => s2.close());
        const rec = s2.recoverInterruptedRuns();
        const [ra, rt] = [s2.getItem("ia"), s2.getItem("it")];
        eq(s2.eventLogId, logId);
        eq(s2.resolveActiveThreadByPath("/a7k2m9/main")?.id, "t1");
        deq(
            [rec.recoveredTurns, rec.recoveredThreads, s2.listPendingApprovals().length],
            [1, 1, 0],
        );
        deq(
            [s2.getTurn("to")?.state, s2.getThread("t1")?.runState, s2.getApproval("ao")?.status],
            ["interrupted", "interrupted", "expired"],
        );
        eq(ra?.kind === "assistant_message" ? ra.streaming : true, false);
        eq(rt?.kind === "tool_call" ? rt.status : "running", "cancelled");
    });

    it("2. NativeDriver streaming turns, ApprovalQueue approve_session cache, deny, & AbortSignal expiration", async (t) => {
        const tc = (id: string, name: string, args: JsonObject) => ({
            type: "tool_call" as const,
            id,
            name,
            arguments: args,
        });
        const td = (delta: string) => ({ type: "text_delta" as const, delta });
        const done = { type: "done" as const };
        const ch = createScriptedChannel([
            [
                { type: "thinking_delta", delta: "Saving..." },
                tc("c1", "memory", {
                    action: "upsert",
                    scope: "project",
                    key: "sg1",
                    title: "SG",
                    content: "Use 4 spaces.",
                }),
                done,
            ],
            [
                td("Saved "),
                td("successfully."),
                { type: "usage", inputTokens: 120, outputTokens: 25 },
                done,
            ],
            [
                tc("c2", "memory", {
                    action: "upsert",
                    scope: "project",
                    key: "sg2",
                    title: "SG2",
                    content: "Use double quotes.",
                }),
                done,
            ],
            [td("Second save done."), done],
            [tc("c3", "board", { action: "post", title: "Denied", content: "Nope" }), done],
            [td("Skipped."), done],
        ]);
        const h = await createDaemonHarness(t, {
            drivers: [
                new NativeDriver({
                    channelFactory: () => ch,
                    requireApprovalForTools: ["memory", "board"],
                }),
            ],
        });
        const { orch, store } = h;
        store.upsertDriverConfig({ ...store.getDriverConfig("native-default")!, model: "gpt-5.4" });
        store.updateGlobalSettings({
            toolDiscoveryMode: "eager",
            autoTitleEnabled: false,
            suggestedNextPromptEnabled: false,
        });
        const pid = await h.mkProj("TestProj");
        const { threadId: tid, path: tPath } = await h.mkThread(pid);
        await h.send(tid, "Save style guide");
        await waitFor(() => store.listPendingApprovals(tid).length === 1);
        eq(h.th(tid)?.runState, "waiting_approval");
        eq((await h.approveNext(tid, "approve_session")).toolName, "memory");
        await h.drain(tid);
        const asst = store.listItems(tid).find((i) => i.kind === "assistant_message");
        eq(asst?.kind === "assistant_message" ? asst.text : "", "Saved successfully.");
        eq(store.searchMemories({ projectId: pid, query: "spaces" }).length, 1);
        await h.send(tid, "Save second");
        await h.drain(tid);
        eq(store.listPendingApprovals(tid).length, 0);
        eq(store.searchMemories({ projectId: pid, query: "double quotes" }).length, 1);
        await h.send(tid, "Post board");
        const pDeny = await h.approveNext(tid, "deny", "No");
        await h.drain(tid);
        const dt = store.listItems(tid).find((i) => i.kind === "tool_call" && i.callId === "c3");
        eq(store.getApproval(pDeny.id)?.status, "denied");
        ok(dt?.kind === "tool_call" && dt.status === "failed" && dt.error?.includes("denied"));
        const ac = new AbortController();
        const ap = orch.approvals.requestApproval(
            {
                threadId: tid,
                threadPath: tPath,
                source: "bridge",
                toolName: "ds_bash_run",
                summary: "Run",
            },
            ac.signal,
        );
        const aid = store.listPendingApprovals(tid)[0]!.id;
        ac.abort(new Error("Turn aborted"));
        deq(
            [await ap, store.listPendingApprovals(tid).length, store.getApproval(aid)?.status],
            ["deny", 0, "expired"],
        );
    });

    it("3. CommandValidation strictly validates HarnessCommands (approvals, enums, questions, PTC, driver refresh)", async (t) => {
        const { orch, store } = await createDaemonHarness(t, { start: false });
        const isInv = isOrchCode("invalid_command");
        for (const bad of [undefined, "", "yes", "allow", "bogus", true, 42, null])
            throws(
                () =>
                    validateHarnessCommand({
                        type: "approval.resolve",
                        approvalId: "a1",
                        decision: bad,
                    }),
                isInv,
            );
        deq(
            validateHarnessCommand({
                type: "approval.resolve",
                approvalId: "a1",
                decision: "approve_once",
            }),
            { type: "approval.resolve", approvalId: "a1", decision: "approve" },
        );
        const qOk = validateHarnessCommand({
            type: "question.answer",
            questionId: "q1",
            selectedOptionIds: ["a"],
            answer: "x",
            cancelled: false,
        });
        eq(qOk.type, "question.answer");
        throws(
            () => validateHarnessCommand({ type: "question.answer", questionId: "" }),
            /non-empty string/i,
        );
        throws(
            () =>
                validateHarnessCommand({
                    type: "question.answer",
                    questionId: "q1",
                    selectedOptionIds: [123],
                }),
            /array of strings/i,
        );
        for (const type of ["driver.refresh_models", "driver.refresh_usage"] as const)
            deq(validateHarnessCommand({ type, driverInstanceId: "codex-cli" }), {
                type,
                driverInstanceId: "codex-cli",
            });
        const gemCmd = validateHarnessCommand({
            type: "driver.upsert",
            config: {
                id: "gemini-1",
                name: "Gemini",
                driver: "native",
                enabled: true,
                apiProtocol: "google-gemini",
            },
        });
        eq(gemCmd.type, "driver.upsert");
        for (const p of [
            null,
            {},
            { type: "unknown.command" },
            { type: "thread.create", projectId: "p1", executionMode: "root-shell" },
            { type: "thread.send", threadId: "t1", message: "hi", mode: "explode" },
            { type: "thread.update", threadId: "t1", approvalProfile: "god-mode" },
            { type: "memory.upsert", scope: "universe", key: "k", title: "t", content: "c" },
            {
                type: "driver.upsert",
                config: { id: "d1", name: "D1", driver: "invalid-driver", enabled: true },
            },
            {
                type: "driver.upsert",
                config: {
                    id: "d1",
                    name: "D1",
                    driver: "native",
                    enabled: true,
                    apiProtocol: "grpc",
                },
            },
            { type: "settings.update", patch: { enableProgrammaticToolCalling: "yes" } },
        ])
            await rejects(() => orch.handleCommand(p as unknown as HarnessCommand), isInv);
        eq(store.latestSeq, 0);
    });

    it("4. Global settings persistence & inheritance, scratch, fork (normal & handoff), move, clear, & cascade delete", async (t) => {
        const root = await mkdtemp(join(tmpdir(), "harness-core-settings-"));
        const [repoDir, dataDir, dbPath] = [
            join(root, "repo"),
            join(root, "data"),
            join(root, "data", "harness.db"),
        ];
        await initGitRepo(repoDir);
        const h1 = await createDaemonHarness(t, { dataDir, dbPath });
        const wSet = h1.watch("settings.updated");
        const gs0 = (await h1.orch.getShellSnapshot()).globalSettings!;
        eq(gs0.defaultApprovalProfile, DEFAULT_GLOBAL_SETTINGS.defaultApprovalProfile);
        deq(
            [
                gs0.toolDiscoveryMode,
                gs0.strictKeepWebSearch,
                h1.store.getGlobalSettings().enableProgrammaticToolCalling,
                gs0.promptCacheRefreshOnRead,
            ],
            ["progressive", true, false, false],
        );
        const patch = {
            defaultApprovalProfile: "full-auto",
            defaultExecutionMode: "devshell-disabled",
            toolDiscoveryMode: "eager",
            strictKeepWebSearch: false,
            defaultWorktree: true,
            enableProgrammaticToolCalling: true,
            promptCacheRefreshOnRead: true,
            sendShortcut: "mod-enter",
        } as const;
        const upd = await h1.run<{ settings: GlobalSettings }>({ type: "settings.update", patch });
        ok(upd.settings.defaultApprovalProfile === "full-auto" && wSet.list.length === 1);
        await h1.cleanup();
        const claude = createMockDriver("claude", { capabilities: { fork: false } });
        const h2 = await createDaemonHarness(t, {
            dataDir,
            dbPath,
            drivers: [createMockDriver("native"), claude],
        });
        t.after(() => rm(root, { recursive: true, force: true }));
        const { orch, store } = h2;
        const gs = store.getGlobalSettings();
        for (const [k, v] of Object.entries(patch)) eq(gs[k as keyof GlobalSettings], v);
        const pid = await h2.mkProj("SettingsProj", repoDir);
        const nt = h2.th((await h2.mkThread(pid)).threadId)!;
        deq(
            [nt.approvalProfile, nt.executionMode, Boolean(nt.target.worktree)],
            ["full-auto", "devshell-disabled", true],
        );
        eq(orch.getEffectivePermissionPolicy(nt).approvalProfile, "full-auto");
        const { threadId: cid } = await h2.mkT(pid, "claude-cli", undefined, { worktree: false });
        deq([h2.th(cid)?.approvalProfile, h2.th(cid)?.target.worktree], ["full-auto", undefined]);
        claude.onRunTurn = async () => ({
            status: "completed",
            assistantText: "ok",
            tokenUsage: { inputTokens: 180, outputTokens: 40, cachedTokens: 100, totalTokens: 340 },
        });
        await h2.sendWait(cid, "check refresh flag and totalTokens");
        eq(claude.contexts[0]?.refreshPromptCacheTtlOnRead, true);
        eq(h2.th(cid)?.totalTokens, 340);
        const reset = await h2.run<{ settings: GlobalSettings }>({ type: "settings.reset" });
        deq(
            [
                reset.settings.defaultApprovalProfile,
                reset.settings.defaultWorktree,
                reset.settings.promptCacheRefreshOnRead,
            ],
            [DEFAULT_GLOBAL_SETTINGS.defaultApprovalProfile, false, false],
        );
        const postR = h2.th((await h2.mkT(pid, "claude-cli")).threadId);
        deq([postR?.approvalProfile, postR?.executionMode], ["workspace-auto", "local-hybrid"]);
        const sc1 = await h2.run<{ projectId: string; created: boolean; path: string }>({
            type: "project.open_scratch",
        });
        const sc2 = await h2.run<{ projectId: string; created: boolean }>({
            type: "project.open_scratch",
        });
        deq(
            [sc1.created, store.getProject(sc1.projectId)?.isScratch, sc1.path],
            [true, true, resolve(join(dataDir, "scratch"))],
        );
        deq([sc2.created, sc2.projectId], [false, sc1.projectId]);
        claude.onRunTurn = async (_i, ctx) => {
            const text = "Identified auth bug in src/auth.ts.";
            ctx.emit({ type: "assistant_delta", itemId: `${ctx.turnId}:a`, delta: text });
            return { status: "completed", assistantText: text, externalSessionId: "c-orig" };
        };
        await h2.sendWait(cid, "Investigate auth bug");
        const forked = await h2.run<{ threadId: string }>({
            type: "thread.fork",
            threadId: cid,
            title: "Forked",
        });
        const fRec = h2.th(forked.threadId);
        eq(fRec?.compactionSummary, undefined);
        eq(fRec?.pendingHandoff?.reason, "fork");
        ok(
            (fRec?.pendingHandoff?.sourceSeq ?? 0) > 0 &&
                store.listItems(forked.threadId).length >= 2,
        );
        let forkIn = "";
        claude.onRunTurn = async (_i, ctx) => ({
            status: "completed",
            assistantText: ((forkIn = ctx.inputText), "Fixed."),
        });
        await h2.sendWait(forked.threadId, "Now write the fix");
        ok(
            /\[Context Handoff\]/.test(forkIn) &&
                /Investigate auth bug/.test(forkIn) &&
                /Identified auth bug in src\/auth\.ts/.test(forkIn) &&
                /Now write the fix/.test(forkIn),
        );
        eq(h2.th(forked.threadId)?.pendingHandoff, undefined);
        eq(h2.th(forked.threadId)?.compactionSummary, undefined);
        ok(
            store
                .listItems(forked.threadId)
                .some(
                    (i) =>
                        i.kind === "system_notice" &&
                        i.id.startsWith("notice:handoff:") &&
                        i.handoff?.reason === "fork",
                ),
        );
        await h2.run({
            type: "thread.move_project",
            threadId: forked.threadId,
            projectId: sc1.projectId,
        });
        eq(h2.th(forked.threadId)?.projectId, sc1.projectId);
        await h2.run({ type: "thread.clear", threadId: cid });
        eq(store.listTurns(cid).length + store.listItems(cid).length, 0);
        const cA = await h2.mkThread(pid, { parentThreadId: cid, name: "child-a" });
        const gc = await h2.mkThread(pid, { parentThreadId: cA.threadId, name: "grandchild" });
        await h2.run({ type: "thread.terminate", threadId: cA.threadId, reason: "done" });
        deq(
            [h2.th(cA.threadId)?.lifecycle, h2.th(gc.threadId)?.lifecycle],
            ["terminated", "terminated"],
        );
        await h2.run({ type: "thread.delete", threadId: cid });
        deq(
            [h2.th(cid), h2.th(cA.threadId), h2.th(gc.threadId)],
            [undefined, undefined, undefined],
        );
    });

    it("5. B-4 & P0-2: followUp queue/edit/cancel, propagateToChildren, steer/interrupt races, atomic promotion, & override failure", async (t) => {
        const driver = createMockDriver("native", { capabilities: { steer: true } });
        const h = await createDaemonHarness(t, { drivers: [driver] });
        const { store } = h;
        const pid = await h.mkProj("QueueRace");
        const { threadId: tid } = await h.mkThread(pid);
        const g1 = gate();
        let started1 = false;
        const seen: string[] = [];
        driver.onRunTurn = async (_i, ctx) => {
            seen.push(ctx.inputText);
            if (seen.length === 1) {
                started1 = true;
                await g1.p;
            }
            return { status: "completed", assistantText: `Reply:${ctx.inputText}` };
        };
        const t1 = await h.send(tid, "First");
        await waitFor(() => started1);
        const t2 = await h.send(tid, "Second orig", { mode: "followUp", model: "gpt-5.4" });
        const t3 = await h.send(tid, "Third cancel", { mode: "followUp" });
        deq(
            [h.th(tid)?.runState, h.th(tid)?.lastTurnId, store.listQueuedTurns(tid).length],
            ["running", t1.turnId, 2],
        );
        await h.run({
            type: "thread.edit_queued_turn",
            threadId: tid,
            turnId: t2.turnId,
            message: "Second edited",
        });
        await h.run({ type: "thread.cancel_queued_turn", threadId: tid, turnId: t3.turnId });
        eq(store.listQueuedTurns(tid)[0]?.inputText, "Second edited");
        g1.resolve();
        await h.drain(tid);
        deq([seen, h.th(tid)?.model], [["First", "Second edited"], "gpt-5.4"]);
        const sub = await h.mkThread(pid, {
            parentThreadId: tid,
            name: "sub",
            approvalProfile: "full-auto",
        });
        await h.run({
            type: "thread.update",
            threadId: tid,
            approvalProfile: "plan",
            propagateToChildren: true,
        });
        eq(h.th(sub.threadId)?.approvalProfile, "plan");
        const [t1Ready, t1Done] = [gate(), gate()];
        driver.onRunTurn = async (_i, ctx) => {
            if (ctx.inputText === "turn-1") {
                t1Ready.resolve();
                await t1Done.p;
            }
            return { status: "completed", assistantText: `done:${ctx.inputText}` };
        };
        driver.onSteer = async () => {
            t1Done.resolve();
            await h.drain(tid);
            return false;
        };
        await h.send(tid, "turn-1");
        await t1Ready.p;
        const steerRes = await h.send(tid, "turn-2", { mode: "steer" });
        await h.drain(tid);
        deq(
            [store.listQueuedTurns(tid).length, store.getTurn(steerRes.turnId)?.state],
            [0, "completed"],
        );
        const [aReady, aDone, bReady, bDone] = [gate(), gate(), gate(), gate()];
        driver.onSteer = undefined;
        driver.onRunTurn = async (_i, ctx) => {
            if (ctx.inputText === "turn-A") {
                aReady.resolve();
                await aDone.p;
                return { status: "aborted" };
            }
            if (ctx.inputText === "turn-B") {
                bReady.resolve();
                ctx.signal.addEventListener("abort", bDone.resolve, { once: true });
                await bDone.p;
                return { status: "completed", assistantText: "done-B" };
            }
            return { status: "completed", assistantText: `done:${ctx.inputText}` };
        };
        await h.send(tid, "turn-A");
        await aReady.p;
        const bProm = h.send(tid, "turn-B", { mode: "interrupt" });
        aDone.resolve();
        const bRes = await bProm;
        await bReady.p;
        const wPromo = h.watch("turn.dequeued");
        const cRes = await h.send(tid, "turn-C", { mode: "followUp" });
        eq(cRes.status, "queued");
        const setTmp = (enabled: boolean) =>
            store.upsertDriverConfig({
                id: "temp-driver",
                name: "Temp",
                driver: "native",
                enabled,
                apiProtocol: "openai-responses",
            });
        setTmp(true);
        const dRes = await h.send(tid, "turn-D", {
            mode: "followUp",
            driverInstanceId: "temp-driver",
        });
        setTmp(false);
        bDone.resolve();
        await h.drain(tid);
        wPromo.unsub();
        const states = [bRes, cRes, dRes].map((x) => store.getTurn(x.turnId)?.state);
        deq(states, ["completed", "completed", "failed"]);
        const startedDeq = wPromo.list.filter(
            (e) =>
                e.threadId === tid &&
                e.event.type === "turn.dequeued" &&
                e.event.turnId === cRes.turnId &&
                e.event.reason === "started",
        );
        eq(startedDeq.length, 0);
        const eRes = await h.send(tid, "turn-E");
        await h.drain(tid);
        eq(store.getTurn(eRes.turnId)?.state, "completed");
    });

    it("6. Live metadata, multi-step token_usage, compaction, tool_progress, >512KB cap, & plan_updated", async (t) => {
        const driver = createMockDriver("native", {
            onProbe: async () => ({
                available: true,
                installed: true,
                status: "ready",
                modelDescriptors: [{ id: "gpt-5.4", contextWindow: 400_000, isDefault: true }],
            }),
        });
        const h = await createDaemonHarness(t, {
            drivers: [driver],
            orchestrator: { controlClient: createFakeControlClient() },
        });
        const { orch, store } = h;
        await orch.getDriverStatuses(true);
        const { threadId: tid } = await h.mkThread(await h.mkProj("Meta"));
        const wAll = h.watch();
        const plan: ThreadPlanStep[] = [
            { id: "s1", title: "Inspect", status: "done" },
            { id: "s2", title: "Build", status: "in_progress", detail: "tsc -b" },
            { id: "s3", title: "Verify", status: "pending" },
        ];
        let histories: Array<readonly StepItem[]> = [];
        driver.onRunTurn = async (_i, ctx) => {
            histories.push(ctx.history);
            ctx.emit({
                type: "available_commands",
                commands: [{ name: "review", description: "Code review", source: "provider" }],
            });
            ctx.emit({ type: "plan_updated", steps: plan });
            ctx.emit({ type: "token_usage", inputTokens: 100, outputTokens: 20 });
            ctx.emit({ type: "token_usage", inputTokens: 250, outputTokens: 30, cachedTokens: 50 });
            ctx.emit({
                type: "tool_start",
                callId: "cs1",
                toolName: "ds_bash_run",
                source: "bridge",
                input: { command: "npm test" },
            });
            for (let i = 1; i <= 5; i += 1)
                ctx.emit({ type: "tool_progress", callId: "cs1", chunk: `chunk-${i}\n` });
            await sleep(130);
            ctx.emit({ type: "tool_progress", callId: "cs1", chunk: "chunk-6\n" });
            ctx.emit({
                type: "tool_end",
                callId: "cs1",
                output: "chunk-1\nchunk-2\nchunk-3\nchunk-4\nchunk-5\nchunk-6\nfinal\n",
                durationMs: 140,
            });
            ctx.emit({
                type: "tool_start",
                callId: "ch2",
                toolName: "ds_bash_run",
                source: "bridge",
                input: { command: "cat huge" },
            });
            ctx.emit({
                type: "tool_end",
                callId: "ch2",
                output: `HEAD_MARKER_12345\n${"x".repeat(600 * 1024)}\nTAIL_MARKER_98765`,
                durationMs: 25,
            });
            ctx.emit({
                type: "assistant_delta",
                itemId: `asst:${ctx.turnId}`,
                delta: `Answer: ${ctx.inputText}`,
            });
            return {
                status: "completed",
                assistantText: `Answer: ${ctx.inputText}`,
                tokenUsage: { inputTokens: 350, outputTokens: 50, cachedTokens: 50 },
            };
        };
        await h.send(tid, "Turn 1 goal");
        await h.drain(tid);
        ok(wAll.list.some((e) => e.event.type === "thread.commands_updated"));
        ok(wAll.list.some((e) => e.event.type === "thread.usage_updated"));
        const pEv = wAll.list.find((e) => e.event.type === "thread.plan_updated");
        deq(pEv?.event.type === "thread.plan_updated" ? pEv.event.steps : [], plan);
        const detail = await orch.getThreadDetail(tid);
        deq([detail?.availableCommands?.[0]?.name, detail?.planSteps], ["review", plan]);
        const th1 = h.th(tid)!;
        deq([th1.contextWindow, th1.latestInputTokens, th1.latestCachedTokens], [400_000, 250, 50]);
        deq([th1.latestOutputTokens, th1.totalTokens], [30, 400]);
        const outD = wAll.list.filter(
            (e) =>
                e.event.type === "item.delta" &&
                e.event.field === "output" &&
                e.event.itemId.includes("cs1"),
        );
        ok(outD.length >= 2 && outD.length <= 3);
        const toolOf = (cid: string) =>
            store.listItems(tid).find((i) => i.kind === "tool_call" && i.callId === cid);
        const [sItem, hItem] = [toolOf("cs1"), toolOf("ch2")];
        eq(
            sItem?.kind === "tool_call" ? sItem.output : "",
            "chunk-1\nchunk-2\nchunk-3\nchunk-4\nchunk-5\nchunk-6\nfinal\n",
        );
        const hOut = hItem?.kind === "tool_call" ? (hItem.output ?? "") : "";
        ok(
            Buffer.byteLength(hOut, "utf8") <= MAX_TOOL_CALL_OUTPUT_BYTES &&
                hOut.includes("HEAD_MARKER_12345"),
        );
        ok(hOut.includes("TAIL_MARKER_98765") && hOut.includes("truncated"));
        let cCount = 0;
        driver.onCompact = async () => ((cCount += 1), true);
        const c1 = await h.run<{ driverCompacted: boolean }>({
            type: "thread.compact",
            threadId: tid,
        });
        deq([c1.driverCompacted, cCount], [true, 1]);
        histories = [];
        driver.onRunTurn = async (_i, ctx) => {
            histories.push(ctx.history);
            ctx.emit({
                type: "assistant_delta",
                itemId: `asst:${ctx.turnId}`,
                delta: `Handled: ${ctx.inputText}`,
            });
            return { status: "completed", assistantText: `Handled: ${ctx.inputText}` };
        };
        await h.send(tid, "Turn 2 after compact");
        await h.drain(tid);
        const h0 = histories[0]?.[0];
        match(h0?.kind === "system_notice" ? h0.text : "", /\[Compacted Conversation Summary\]/u);
        eq(
            histories[0]?.some((i) => i.kind === "user_message" && i.text === "Turn 1 goal"),
            false,
        );
        const llmSum =
            "[Compacted History Summary: 2 earlier items]\n- Must export `verifySessionSignature`\n- Return `ERR_SIG_MISMATCH_409`";
        let cHist: readonly StepItem[] | undefined;
        driver.onCompact = async (_cfg, _th, _sig, hist) => ({
            compacted: true,
            summary: ((cHist = hist), llmSum),
        });
        const c2 = await h.run<{ summary: string }>({ type: "thread.compact", threadId: tid });
        ok(
            c2.summary === llmSum &&
                cHist &&
                cHist.length >= 2 &&
                h.th(tid)?.compactionSummary === llmSum,
        );
        histories = [];
        await h.send(tid, "Turn 3");
        await h.drain(tid);
        const notices = histories[0]!.filter(
            (i) => i.kind === "system_notice" && i.text.includes("ERR_SIG_MISMATCH_409"),
        );
        eq(notices.length, 1);
        eq(
            notices[0]?.kind === "system_notice" ? notices[0].text : "",
            `[Compacted Conversation Summary]\n${llmSum}`,
        );
        driver.onRunTurn = async (_i, ctx) => {
            ctx.emit({
                type: "compaction_applied",
                summary: "Auto-compacted",
                compactedUpToSeq: 42,
            });
            return { status: "completed", assistantText: "ok" };
        };
        await h.send(tid, "overflow");
        await h.drain(tid);
        deq([h.th(tid)?.compactionSummary, h.th(tid)?.compactedUpToSeq], ["Auto-compacted", 42]);
        await h.run({
            type: "thread.switch_driver",
            threadId: tid,
            driverInstanceId: "native-default",
        });
        deq(store.getThreadAvailableCommands(tid), []);
        wAll.unsub();
    });

    it("7. Question Queue round-trip (requested -> answer -> resolved, snapshots, & abort cancellation)", async (t) => {
        const driver = createMockDriver("native");
        const h = await createDaemonHarness(t, { drivers: [driver] });
        const { orch, store } = h;
        const wAll = h.watch();
        const { threadId: tid } = await h.mkThread(await h.mkProj("QuestionsProj"));
        let captured = "";
        driver.onRunTurn = async (_i, ctx) => {
            const r = await ctx.requestUserInput!({
                header: "Deploy target",
                prompt: "Select env",
                options: [
                    { id: "staging", label: "Staging" },
                    { id: "prod", label: "Prod" },
                ],
                multiSelect: false,
                allowFreeText: true,
            });
            deq([r.cancelled, r.selectedOptionIds], [false, ["staging"]]);
            captured = `${r.selectedOptionIds?.join(",")}:${r.answer}`;
            return { status: "completed", assistantText: captured };
        };
        await h.send(tid, "deploy");
        await waitFor(() => store.listPendingQuestions(tid).length === 1);
        eq((await orch.getShellSnapshot()).pendingQuestions?.length, 1);
        const q = (await orch.getThreadDetail(tid))?.pendingQuestions?.[0];
        eq(q?.header, "Deploy target");
        const ans = await h.run<{ status: string }>({
            type: "question.answer",
            questionId: q!.id,
            selectedOptionIds: ["staging"],
            answer: "tonight",
        });
        eq(ans.status, "answered");
        await waitFor(() => h.th(tid)?.runState === "completed");
        deq(
            [captured, (await orch.getThreadDetail(tid))?.pendingQuestions?.length],
            ["staging:tonight", 0],
        );
        ok(wAll.list.some((e) => e.event.type === "question.requested"));
        ok(
            wAll.list.some(
                (e) =>
                    e.event.type === "question.resolved" &&
                    e.event.question.id === q!.id &&
                    e.event.question.status === "answered",
            ),
        );
        let abortCancelled: boolean | undefined;
        driver.onRunTurn = async (_i, ctx) => {
            abortCancelled = (await ctx.requestUserInput!({ prompt: "Wait" })).cancelled;
            return { status: "aborted" };
        };
        await h.send(tid, "abort");
        await waitFor(() => store.listPendingQuestions(tid).length === 1);
        const aq = store.listPendingQuestions(tid)[0]!;
        await h.run({ type: "thread.abort", threadId: tid });
        await waitFor(() => abortCancelled !== undefined);
        deq([abortCancelled, store.getQuestion(aq.id)?.status], [true, "cancelled"]);
    });

    it("8. Rollback capability honesty & hidden git ref checkpoint restore", async (t) => {
        const h = await createDaemonHarness(t, {
            drivers: [
                new NativeDriver({
                    channelFactory: () =>
                        createScriptedChannel([
                            [{ type: "text_delta", delta: "ok" }, { type: "done" }],
                        ]),
                }),
                createMockDriver("claude", { capabilities: { rollbackConversation: false } }),
            ],
            orchestrator: { vcs: new VcsService() },
        });
        const { orch, store } = h;
        store.upsertDriverConfig({ ...store.getDriverConfig("native-default")!, model: "gpt-5.4" });
        const repoDir = join(h.tempDir, "repo");
        await initGitRepo(repoDir, { "app.txt": "version-1\n" });
        const pid = await h.mkProj("GitProj", repoDir);
        const { threadId: cid } = await h.mkT(pid, "claude-cli");
        const { turnId: ct } = await h.send(cid, "Edit");
        await orch.effects.drain();
        await rejects(
            () => h.run({ type: "thread.rollback", threadId: cid, turnId: ct }),
            (e: unknown) =>
                e instanceof DriverCapabilityError &&
                e.missingCapabilities.includes("rollbackConversation"),
        );
        const { threadId: nid } = await h.mkThread(pid, { worktree: true });
        const nWorkPath = h.th(nid)!.target.worktree!.path;
        await writeFile(join(nWorkPath, "app.txt"), "version-2-checkpointed\n");
        const { turnId: t1 } = await h.send(nid, "T1");
        await orch.effects.drain();
        ok(store.getTurn(t1)?.checkpointRef?.startsWith("refs/harness/checkpoints/"));
        eq((await runGit(nWorkPath, ["rev-list", "--count", "HEAD"])).trim(), "1");
        await writeFile(join(nWorkPath, "app.txt"), "version-3-bad\n");
        await writeFile(join(nWorkPath, "unwanted.txt"), "remove\n");
        await h.send(nid, "T2");
        await orch.effects.drain();
        const rb = await h.run<{ vcsRestored: boolean }>({
            type: "thread.rollback",
            threadId: nid,
            turnId: t1,
        });
        deq(
            [
                rb.vcsRestored,
                await readFile(join(nWorkPath, "app.txt"), "utf8"),
                store.listTurns(nid).length,
            ],
            [true, "version-2-checkpointed\n", 1],
        );
    });

    it("9. HTTP/WS/DevShell-RPC transport, SPA/proxy, /api/health, auth, hello_required, /rpc catch-up, & runtime.json/CLI", async (t) => {
        const webDir = await mkdtemp(join(tmpdir(), "harness-core-web-"));
        await writeFile(
            join(webDir, "index.html"),
            "<!doctype html><html><head><title>H</title></head><body>Harness UI</body></html>",
        );
        const chan = createScriptedChannel([
            [{ type: "text_delta", delta: "WS Reply!" }, { type: "done" }],
            [
                { type: "text_delta", delta: "DevShell RPC " },
                { type: "text_delta", delta: "Reply!" },
                { type: "done" },
            ],
        ]);
        const acp = createMockDriver("acp");
        const tok = "transport-secret-token";
        const h = await createDaemonHarness(t, {
            drivers: [new NativeDriver({ channelFactory: () => chan }), acp],
            server: { gatewayToken: tok, webDistDir: webDir },
        });
        t.after(() => rm(webDir, { recursive: true, force: true }));
        const { orch, store, dataDir, tempDir } = h;
        store.upsertDriverConfig({ ...store.getDriverConfig("native-default")!, model: "gpt-5.4" });
        store.updateGlobalSettings({
            autoTitleEnabled: false,
            suggestedNextPromptEnabled: false,
        });
        const st = h.started!;
        for (const [p, hdr, sub] of [
            ["/", undefined, "Harness UI"],
            ["/web/extensions/harness/threads/demo", undefined, "Harness UI"],
            [
                "/",
                { "x-forwarded-prefix": "/web/extensions/harness" },
                '<base href="/web/extensions/harness/" />',
            ],
        ] as const) {
            const resp = await fetch(`${st.url}${p}`, hdr ? { headers: hdr } : undefined);
            ok((await resp.text()).includes(sub));
        }
        const rd = await fetch(`${st.url}/web/extensions/harness`, { redirect: "manual" });
        deq([rd.status, rd.headers.get("location")], [302, "/web/extensions/harness/"]);
        const etag1 = (await fetch(`${st.url}/`)).headers.get("etag");
        ok(etag1 && etag1.length > 2);
        eq((await fetch(`${st.url}/`, { headers: { "if-none-match": etag1 } })).status, 304);
        const hl = (await (await fetch(`${st.url}/api/health`)).json()) as {
            ok: boolean;
            pid: number;
        };
        deq(
            [hl.ok, hl.pid, acp.probeCalls, (await fetch(`${st.url}/api/shell`)).status],
            [true, process.pid, 0, 401],
        );
        eq(await new Promise<number>((r) => new WebSocket(st.wsUrl).once("close", r)), 4401);
        const wsNoH = await openWs(`${st.wsUrl}?token=${tok}`);
        const hErr = await new Promise<Record<string, unknown>>((res) => {
            wsNoH.once("message", (d) =>
                res(JSON.parse(d.toString("utf8")) as Record<string, unknown>),
            );
            wsNoH.send(JSON.stringify({ type: "subscribe_shell" }));
        });
        eq(hErr.code, "protocol.hello_required");
        wsNoH.close();
        const ws = await openWs(`${st.wsUrl}?token=${tok}`);
        const rx: WsServerMessage[] = [];
        ws.on("message", (d) => rx.push(JSON.parse(d.toString("utf8")) as WsServerMessage));
        const sendWs = (m: unknown) => ws.send(JSON.stringify(m));
        const ackOf = async <T>(id: string): Promise<T> => {
            await waitFor(() => rx.some((m) => m.type === "command_ack" && m.requestId === id));
            const msg = rx.find((m) => m.type === "command_ack" && m.requestId === id) as Extract<
                WsServerMessage,
                { type: "command_ack" }
            >;
            return msg.result as T;
        };
        sendWs({ type: "hello", protocolVersion: "1.0.0", clientKind: "cli" });
        await waitFor(() => rx.some((m) => m.type === "hello_ok"));
        sendWs({ type: "subscribe_shell" });
        await waitFor(() => rx.some((m) => m.type === "shell_snapshot"));
        sendWs({
            type: "command",
            requestId: "rp",
            command: {
                type: "project.create",
                name: "WsP",
                target: { instance: "local", path: tmpdir() },
            },
        });
        const { projectId: pId } = await ackOf<{ projectId: string }>("rp");
        sendWs({
            type: "command",
            requestId: "rt",
            command: { type: "thread.create", projectId: pId, driverInstanceId: "native-default" },
        });
        const { threadId: wtId } = await ackOf<{ threadId: string }>("rt");
        sendWs({ type: "subscribe_thread", threadId: wtId });
        await waitFor(() => rx.some((m) => m.type === "thread_subscribed" && m.threadId === wtId));
        const snapIdx = rx.findIndex((m) => m.type === "thread_snapshot");
        const subAckIdx = rx.findIndex(
            (m) => m.type === "thread_subscribed" && m.threadId === wtId,
        );
        ok(snapIdx >= 0 && subAckIdx > snapIdx);
        sendWs({
            type: "command",
            requestId: "rs",
            command: { type: "thread.send", threadId: wtId, message: "Hello WS!" },
        });
        await waitFor(() =>
            rx.some(
                (m) =>
                    m.type === "event_delta" &&
                    m.events.some((e) => e.event.type === "turn.completed"),
            ),
        );
        ok(
            rx.some(
                (m) =>
                    m.type === "event_delta" &&
                    m.events.some(
                        (e) =>
                            e.event.type === "item.appended" &&
                            e.event.item.kind === "assistant_message",
                    ),
            ),
        );
        // Re-subscribing with latest cursor (0 missed events) must still emit explicit thread_subscribed ack
        const helloOk = rx.find((m) => m.type === "hello_ok") as Extract<
            WsServerMessage,
            { type: "hello_ok" }
        >;
        const rxBeforeResub = rx.length;
        sendWs({ type: "unsubscribe_thread", threadId: wtId });
        sendWs({
            type: "subscribe_thread",
            threadId: wtId,
            cursor: { eventLogId: helloOk.eventLogId, seq: orch.store.latestSeq },
        });
        await waitFor(() =>
            rx
                .slice(rxBeforeResub)
                .some((m) => m.type === "thread_subscribed" && m.threadId === wtId),
        );
        ok(!rx.slice(rxBeforeResub).some((m) => m.type === "thread_snapshot"));
        ws.close();
        const badCli = new HarnessClient({
            baseUrl: st.url,
            token: "wrong",
            transportMode: "devshell-rpc",
            clientKind: "web",
            backoffBaseMs: 20,
            backoffMaxMs: 40,
        });
        badCli.connect();
        await waitFor(() => badCli.getSnapshot().connectionState === "auth_failed");
        badCli.disconnect();
        const origDetail = orch.getThreadDetail.bind(orch);
        let injected = false;
        orch.getThreadDetail = async (id: string) => {
            const detail = await origDetail(id);
            if (detail && !injected) {
                injected = true;
                const item = {
                    kind: "system_notice" as const,
                    id: "notice:rpc-catchup",
                    threadId: id,
                    seq: store.nextItemSeq(id),
                    level: "info" as const,
                    text: "catchup",
                    createdAt: new Date().toISOString(),
                };
                store.appendEvent(
                    { type: "item.appended", item },
                    { projectId: detail.thread.projectId, sid: detail.thread.sid, threadId: id },
                );
            }
            return detail;
        };
        const cli = new HarnessClient({
            baseUrl: st.url,
            token: tok,
            transportMode: "devshell-rpc",
            clientKind: "web",
        });
        try {
            cli.connect();
            await waitFor(
                () =>
                    cli.getSnapshot().connectionState === "connected" &&
                    cli.getSnapshot().shellHydrated,
            );
            eq(await cli.probeConnection(), true);
            const rProj = (await cli.createProject({
                name: "RpcP",
                target: { instance: "local", path: tmpdir() },
            })) as { projectId: string };
            const rTh = (await cli.createThread({
                projectId: rProj.projectId,
                driverInstanceId: "native-default",
            })) as { threadId: string };
            for (const m of [
                { scope: "global" as const, key: "g1", title: "G", content: "g" },
                {
                    scope: "project" as const,
                    projectId: rProj.projectId,
                    key: "p1",
                    title: "P",
                    content: "p",
                },
                {
                    scope: "thread" as const,
                    threadId: rTh.threadId,
                    key: "t1",
                    title: "T",
                    content: "t",
                },
            ])
                await cli.upsertMemory(m);
            deq(
                [
                    (await cli.listMemories()).length,
                    (await cli.listMemories({ projectId: rProj.projectId })).length,
                ],
                [3, 3],
            );
            cli.selectThread(rTh.threadId);
            await waitFor(
                () =>
                    cli
                        .getSnapshot()
                        .threadDetails[rTh.threadId]?.items.some(
                            (i) => i.id === "notice:rpc-catchup",
                        ) === true,
            );
            await cli.sendMessage({ threadId: rTh.threadId, message: "Hello RPC!" });
            await waitFor(() => {
                const d = cli.getSnapshot().threadDetails[rTh.threadId];
                return (
                    d?.turns.some((x) => x.state === "completed") === true &&
                    d.items.some(
                        (i) =>
                            i.kind === "assistant_message" &&
                            i.text === "DevShell RPC Reply!" &&
                            !i.streaming,
                    )
                );
            });
        } finally {
            cli.disconnect();
        }
        const att = await postJson<{ attachment: { url: string } }>(
            `${st.url}/api/attachments`,
            {
                name: "h.txt",
                mimeType: "text/plain",
                dataBase64: Buffer.from("hi").toString("base64"),
            },
            { authorization: `Bearer ${tok}`, "x-forwarded-prefix": "/web/extensions/harness" },
        );
        ok(att.json.attachment.url.startsWith("/web/extensions/harness/api/attachments/"));
        const rtBase = {
            host: "127.0.0.1",
            port: st.port,
            url: st.url,
            wsUrl: st.wsUrl,
            rpcUrl: st.rpcUrl,
            token: tok,
            dataDir,
            startedAt: new Date().toISOString(),
        };
        await writeRuntimeState(dataDir, { ...rtBase, pid: process.pid });
        deq(
            [
                (await stat(getRuntimeStatePath(dataDir))).mode & 0o777,
                (await readRuntimeState(dataDir))?.pid,
            ],
            [0o600, process.pid],
        );
        await writeRuntimeState(dataDir, { ...rtBase, pid: 999_999_999 });
        eq(await readRuntimeState(dataDir), undefined);
        await removeRuntimeState(dataDir);
        const fakeHome = join(tempDir, "devshell-home");
        const ctrlDir = join(fakeHome, "control", "extensions", "state", "harness");
        await writeRuntimeState(ctrlDir, {
            ...rtBase,
            pid: process.pid,
            port: 17999,
            dataDir: ctrlDir,
        });
        const pStatus = parseDaemonCliArgs(["status"], {});
        const envH = { PORTABLE_DEVSHELL_HOME: fakeHome };
        eq(resolveRuntimeStateDiscoveryDirs(pStatus, envH)[0], resolve(ctrlDir));
        const disc = await discoverRunningRuntimeState(pStatus, envH);
        deq([disc?.state.port, disc?.dataDir], [17999, resolve(ctrlDir)]);
        const expDir = join(tempDir, "explicit-dir");
        deq(
            resolveRuntimeStateDiscoveryDirs(
                parseDaemonCliArgs(["status", "--data-dir", expDir], {}),
                envH,
            ),
            [resolve(expDir)],
        );
        const flags = parseDaemonCliArgs(["--port", "0", "--json", "--watch-stdin"], {
            DEVSHELL_HARNESS_GATEWAY_TOKEN: "env-secret",
        });
        deq([flags.tokenFromEnv, flags.watchStdin, flags.jsonReady], [true, true, true]);
    });

    it("10. ContextLifecycle: Portable Handoff priority/budget/omission, Idle Compaction 6 guards, BackgroundCompactionCache, & RestartNote", () => {
        const now = new Date().toISOString();
        const items: StepItem[] = [
            mkMsg(1, "user_message", "ORIGINAL_GOAL_MIGRATE_AUTH_MODULE", { createdAt: now }),
            ...Array.from({ length: 18 }, (_, i) =>
                mkMsg(
                    i + 2,
                    i % 2 === 0 ? "assistant_message" : "user_message",
                    `Turn body #${i + 2} ${"x".repeat(420)}`,
                    { createdAt: now },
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
            mkMsg(21, "assistant_message", "PARTIAL_INTERRUPTED_TAIL", {
                streaming: true,
                createdAt: now,
            }),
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
        const turns: TurnRecord[] = [mkTurn("tr1", "t-idle", "hi", { startedAt: now })];
        const gs = DEFAULT_GLOBAL_SETTINGS;

        eq(computeIdleCompactionDelayMs(eligible, turns, gs, false, nowMs), 3 * 60_000);
        eq(
            computeIdleCompactionDelayMs(
                { ...eligible, promptCacheExpiresAt: new Date(nowMs + 60 * 60_000).toISOString() },
                turns,
                gs,
                false,
                nowMs,
            ),
            58 * 60_000,
        );
        for (const [label, th, tr, cfg, busy] of [
            ["mode off", eligible, turns, { ...gs, idleCompactionMode: "off" as const }, false],
            ["below minTokens", { ...eligible, latestInputTokens: 50_000 }, turns, gs, false],
            ["missing expiry", { ...baseTh, latestInputTokens: 120_000 }, turns, gs, false],
            [
                "already expired",
                { ...eligible, promptCacheExpiresAt: new Date(nowMs - 1_000).toISOString() },
                turns,
                gs,
                false,
            ],
            ["last turn compaction", eligible, [{ ...turns[0]!, isCompaction: true }], gs, false],
            ["pending work", eligible, turns, gs, true],
            ["settled lifecycle", { ...eligible, lifecycle: "settled" as const }, turns, gs, false],
        ] as const)
            eq(
                computeIdleCompactionDelayMs(th, tr, cfg, busy, nowMs),
                undefined,
                `guard: ${label}`,
            );

        const expTh = {
            ...baseTh,
            driverKind: "acp" as const,
            driverInstanceId: "agy-acp",
            model: "gemini-4-neon",
            latestInputTokens: 120_000,
            promptCacheExpiresAt: new Date(nowMs - 5_000).toISOString(),
        };
        const hPending = evaluateCacheExpiryHandoff(expTh, turns, items, gs, nowMs);
        deq(
            [
                hPending?.reason,
                hPending?.fromDriverInstanceId,
                hPending?.fromModel,
                hPending?.sourceSeq,
            ],
            ["cache_expired", "agy-acp", "gemini-4-neon", items.at(-1)!.seq],
        );
        const alreadyHandoff: StepItem[] = [
            ...items,
            {
                kind: "system_notice",
                id: "notice:handoff:already",
                threadId: expTh.id,
                seq: 99,
                level: "info",
                text: "already handed off",
                createdAt: now,
            },
        ];
        const legacyTurns = (minsAgo: number): TurnRecord[] => [
            { ...turns[0]!, finishedAt: new Date(nowMs - minsAgo * 60_000).toISOString() },
        ];
        for (const [label, th, tr, itms, cfg, expReason] of [
            [
                "disabled",
                expTh,
                turns,
                items,
                { ...gs, autoHandoffOnCacheExpiry: false },
                undefined,
            ],
            [
                "below threshold",
                { ...expTh, latestInputTokens: 50_000 },
                turns,
                items,
                gs,
                undefined,
            ],
            [
                "warm cache",
                { ...expTh, promptCacheExpiresAt: new Date(nowMs + 60_000).toISOString() },
                turns,
                items,
                gs,
                undefined,
            ],
            ["already handed off", expTh, turns, alreadyHandoff, gs, undefined],
            [
                "legacy acp 20m",
                { ...expTh, promptCacheExpiresAt: undefined },
                legacyTurns(20),
                items,
                gs,
                undefined,
            ],
            [
                "legacy acp 65m",
                { ...expTh, promptCacheExpiresAt: undefined },
                legacyTurns(65),
                items,
                gs,
                "cache_expired",
            ],
            [
                "legacy claude 20m",
                { ...expTh, driverKind: "claude" as const, promptCacheExpiresAt: undefined },
                legacyTurns(20),
                items,
                gs,
                undefined,
            ],
            [
                "legacy claude 65m",
                { ...expTh, driverKind: "claude" as const, promptCacheExpiresAt: undefined },
                legacyTurns(65),
                items,
                gs,
                "cache_expired",
            ],
        ] as const)
            eq(evaluateCacheExpiryHandoff(th, tr, itms, cfg, nowMs)?.reason, expReason, label);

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
        const mkPrep = (summary: string) => ({
            sourceSeq: 10,
            driverInstanceId: "d1",
            model: "m1",
            summary,
            compactedUpToSeq: 10,
            createdAt: now,
        });
        cache.set(thCtx.id, mkPrep("SUM"));
        deq(
            [
                cache.hasValid(thCtx),
                cache.hasValid({ ...thCtx, model: "m2" }),
                cache.takeIfValid(thCtx)?.summary,
                cache.takeIfValid(thCtx),
            ],
            [true, false, "SUM", undefined],
        );
        cache.set(thCtx.id, mkPrep("S2"));
        cache.invalidate(thCtx.id);
        eq(cache.hasValid(thCtx), false);

        eq(formatRestartNote([]), undefined);
        const note = formatRestartNote(["Active turn interrupted", "Running child /s1/main/w1"])!;
        ok(note.includes("Active turn interrupted") && note.includes("Running child /s1/main/w1"));
    });

    it("11. EventStore & Bridge: items_fts (exact phrase + ui_render), listItemsPage, runStepRetention, restartNote, & ui_render tool", async (t) => {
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
                    mkUi(
                        "Latency Dashboard",
                        { type: "metric", label: "P99 API", value: "{{p99}}ms" },
                        { summary: "P99 latency breakdown", state: { p99: 42 } },
                    ),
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
            turn: mkTurn("lost-turn", sub.threadId, "Build index", { state: "running" }),
        });
        store.recoverInterruptedRuns();
        ok(
            (store.getThread(sub.threadId)?.restartNote ?? "").includes("Build index") &&
                (store.getThread(tid)?.restartNote ?? "").includes(sub.path),
        );

        let seenPrompt = "";
        driver.onRunTurn = async (_i, ctx) => ({
            status: "completed",
            assistantText: ((seenPrompt = ctx.inputText), "Resumed"),
        });
        await h.sendWait(tid, "Continue");
        ok(
            seenPrompt.includes("[Daemon Restart Notice]") &&
                store.getThread(tid)?.restartNote === undefined,
        );
    });

    it("12. Orchestrator: fork (fromTurnId/sideChat/groupId), switch_driver handoff, overflow recovery, rollback safety, edit_and_resend, checkout guard, settle/snooze, bg compaction & WS delta coalescing", async (t) => {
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

        let claudePrompt = "";
        claude.onRunTurn = async (_i, ctx) => ({
            status: "completed",
            assistantText: ((claudePrompt = ctx.inputText), "Claude picked up"),
            externalSessionId: "c-sess-1",
        });
        await h.run({
            type: "thread.switch_driver",
            threadId: mainId,
            driverInstanceId: "claude-cli",
        });
        deq(
            [
                h.th(mainId)?.compactionSummary,
                h.th(mainId)?.pendingHandoff?.reason,
                h.th(mainId)?.pendingHandoff?.fromDriverInstanceId,
                (await orch.getThreadDetail(mainId))?.pendingHandoff?.reason,
            ],
            [undefined, "driver_switch", "native-default", "driver_switch"],
        );
        const cTurn = await h.sendWait(mainId, "Continue with claude");
        ok(claudePrompt.includes("[Context Handoff]") && claudePrompt.includes("Turn one goal"));
        deq(
            [h.th(mainId)?.pendingHandoff, h.th(mainId)?.compactionSummary],
            [undefined, undefined],
        );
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

        let manualPrompt = "";
        claude.onRunTurn = async (_i, ctx) => ({
            status: "completed",
            assistantText: ((manualPrompt = ctx.inputText), "Fresh session ok"),
            externalSessionId: "c-live-99",
        });
        await h.sendWait(mainId, "Recover from overflow");
        eq(h.th(mainId)?.externalSessionId, "c-live-99");
        await h.run({ type: "thread.handoff", threadId: mainId });
        deq(
            [h.th(mainId)?.pendingHandoff?.reason, h.th(mainId)?.externalSessionId],
            ["manual", "c-live-99"],
        );
        await h.run({ type: "thread.handoff", threadId: mainId, cancel: true });
        deq(
            [h.th(mainId)?.pendingHandoff, h.th(mainId)?.externalSessionId],
            [undefined, "c-live-99"],
        );
        await h.run({
            type: "thread.handoff",
            threadId: mainId,
            targetDriverInstanceId: "claude-cli",
            targetModel: "claude-opus-4-6",
        });
        deq(
            [h.th(mainId)?.pendingHandoff?.reason, h.th(mainId)?.model],
            ["manual", "claude-opus-4-6"],
        );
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
            apiFetch<{ items: StepItem[] }>(h.started!.url, `/api/threads/${shB}/items?limit=2`),
            apiFetch<{ ports: unknown[] }>(h.started!.url, `/api/threads/${shB}/ports`),
            apiFetch<{ message?: string }>(
                h.started!.url,
                `/api/threads/${shB}/vcs/commit-message`,
                { body: {} },
            ),
        ]);
        ok(
            itemsRes.json.items.length === 2 &&
                Array.isArray(portsRes.json.ports) &&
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

    it("13. Performance: non-blocking diff cache, diff_summary patch strip, itemLimit=60, SWR shell snapshot, & HTTP br/gzip", async (t) => {
        const webDistDir = await mkdtemp(join(tmpdir(), "harness-webdist-"));
        t.after(() => rm(webDistDir, { recursive: true, force: true }));
        const bigJs = `export const payload = ${JSON.stringify("alpha-beta-gamma-".repeat(200))};\n`;
        await mkFiles(webDistDir, {
            "index.html": `<!doctype html><html><head><title>App</title></head><body>${"<div>ok</div>".repeat(120)}</body></html>`,
            "assets/app.abc123.js": bigJs,
        });

        const instGate = gate();
        const control = createFakeControlClient({
            connected: true,
            instances: [
                { name: "local", ready: true, kind: "local", homeDirectory: tmpdir() },
                { name: "remote-1", ready: true, kind: "ssh", homeDirectory: "/home/r1" },
            ],
        });
        const origListInstances = control.listInstances.bind(control);
        control.listInstances = async () => (await instGate.p, await origListInstances());

        const h = await createDaemonHarness(t, {
            drivers: [createMockDriver("native")],
            orchestrator: { controlClient: control },
            server: { webDistDir },
        });
        const { orch, store } = h;

        const wInst = h.watch("instances.updated");
        eq((await orch.getShellSnapshot()).instances[0]?.name, "local");
        instGate.resolve();
        await waitFor(() => wInst.list.length >= 1);
        ok((await orch.getShellSnapshot()).instances.some((i) => i.name === "remote-1"));
        wInst.unsub();

        const repoDir = join(h.tempDir, "perf-repo");
        await initGitRepo(repoDir, { "README.md": "hello\n" });
        const proj = await h.mkProj("PerfRepo", repoDir);
        const { threadId: tid } = await h.mkThread(proj);
        const now = new Date().toISOString();
        for (let i = 1; i <= 75; i += 1)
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
                            : mkMsg(i, "assistant_message", `msg-${i} ${"z".repeat(40)}`, {
                                  id: `m:${i}`,
                                  threadId: tid,
                                  turnId: "t-old",
                                  createdAt: now,
                              }),
                },
                { projectId: proj, threadId: tid },
            );
        await writeFile(join(repoDir, "README.md"), "hello\nworld\n", "utf8");

        const diffGate = gate();
        const origDiff = orch.getThreadDiff.bind(orch);
        let diffCalls = 0;
        orch.getThreadDiff = async (...args) => (
            (diffCalls += 1),
            await diffGate.p,
            await origDiff(...args)
        );
        const wDiff = h.watch("diff.updated");
        const det0 = await orch.getThreadDetail(tid);
        ok(det0 !== undefined);
        deq(
            [det0.items.length, det0.hasMoreItems, det0.oldestItemSeq, det0.diff.length],
            [60, true, 16, 0],
        );
        const lastItem = det0.items.at(-1);
        ok(
            lastItem?.kind === "diff_summary" &&
                lastItem.files[0]?.patch === undefined &&
                lastItem.files[0]?.additions === 500,
        );
        diffGate.resolve();
        await waitFor(() => wDiff.list.length === 1);
        deq([diffCalls, (await orch.getThreadDetail(tid))?.diff.length, diffCalls], [1, 1, 1]);
        await h.run({ type: "diff.refresh", threadId: tid });
        eq(diffCalls, 2);
        wDiff.unsub();

        for (const [path, accept, enc, verify] of [
            [
                "/assets/app.abc123.js",
                "br, gzip",
                "br",
                (b: Buffer) => eq(brotliDecompressSync(b).toString("utf8"), bigJs),
            ],
            [
                "/assets/app.abc123.js",
                "gzip",
                "gzip",
                (b: Buffer) => eq(gunzipSync(b).toString("utf8"), bigJs),
            ],
            [
                "/my-project/thr-123",
                "gzip",
                "gzip",
                (b: Buffer) => ok(gunzipSync(b).toString("utf8").includes('<base href="/" />')),
            ],
            [
                `/api/threads/${tid}`,
                "gzip",
                "gzip",
                (b: Buffer) =>
                    eq(
                        (JSON.parse(gunzipSync(b).toString("utf8")) as { items: StepItem[] }).items
                            .length,
                        60,
                    ),
            ],
        ] as const) {
            const res = await rawHttpGet(`${h.started!.url}${path}`, { "accept-encoding": accept });
            deq(
                [res.status, res.headers["content-encoding"], res.headers.vary],
                [200, enc, "Accept-Encoding"],
            );
            verify(res.body);
        }
    });

    it("14. Auto-title: default title detection, native thread_title_updated, skip redundant regen, & cross-driver generateText fallback", async (t) => {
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

        const [native, claude, acp] = [
            createMockDriver("native"),
            createMockDriver("claude"),
            createMockDriver("acp"),
        ];
        const genCalls: Array<{ id: string; model?: string; prompt: string }> = [];
        native.generateText = async (cfg, prompt) => (
            genCalls.push({ id: cfg.id, model: cfg.model, prompt }),
            "Fallback Generated Title"
        );
        claude.generateText = async (cfg, prompt) => (
            genCalls.push({ id: cfg.id, model: cfg.model, prompt }),
            "Claude Explicit Title"
        );

        const h = await createDaemonHarness(t, {
            env: { OPENAI_API_KEY: "test-key" },
            drivers: [native, claude, acp],
        });
        h.store.upsertDriverConfig({ ...h.cfg("native-default")!, model: "gpt-5.4" });
        const pid = await h.mkProj("TitleProj");
        await h.run({
            type: "settings.update",
            patch: { autoTitleEnabled: true, suggestedNextPromptEnabled: false },
        });

        const { threadId: tNative } = await h.mkThread(pid, {
            title: "新会话",
            driverInstanceId: "agy-acp",
        });
        const emitTitle = (title: string) => {
            acp.onRunTurn = async (_i, ctx) => {
                ctx.emit({ type: "thread_title_updated", title });
                return { status: "completed", assistantText: "Done" };
            };
        };
        emitTitle("  Native ACP Title\nSecond line ignored  ");
        await h.sendWait(tNative, "Fix the auth flow");
        await h.orch.effects.drain();
        deq([h.th(tNative)?.title, genCalls.length], ["Native ACP Title", 0]);

        emitTitle("Refined ACP Title");
        await h.sendWait(tNative, "Also handle refresh tokens");
        eq(h.th(tNative)?.title, "Refined ACP Title");

        await h.run({ type: "thread.update", threadId: tNative, title: "My Manual Title" });
        emitTitle("Should Not Clobber");
        await h.sendWait(tNative, "Another turn");
        eq(h.th(tNative)?.title, "My Manual Title");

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
        await h.orch.effects.drain();
        deq(
            [h.th(tFallback)?.title, genCalls.length, genCalls[0]?.id, genCalls[0]?.model],
            ["Fallback Generated Title", 1, "native-default", "gpt-5.4"],
        );

        await h.run({
            type: "settings.update",
            patch: { textGenDriverInstanceId: "claude-cli", textGenModel: "claude-haiku-4-5" },
        });
        await h.run({ type: "thread.regenerate_title", threadId: tFallback });
        deq(
            [h.th(tFallback)?.title, genCalls.length, genCalls[1]?.id, genCalls[1]?.model],
            ["Claude Explicit Title", 2, "claude-cli", "claude-haiku-4-5"],
        );
    });

    it("15. Prompts: settings.update(globalPrompt), driver.upsert(promptConfig), turnContext wiring, & GET /api/prompts/preview", async (t) => {
        const [native, claude] = [createMockDriver("native"), createMockDriver("claude")];
        const h = await createDaemonHarness(t, { drivers: [native, claude], server: true });
        const { store } = h;
        const repoDir = join(h.tempDir, "prompt-repo");
        await mkFiles(repoDir, { "AGENTS.md": "# Repo Agents Guide\nAlways use strict types.\n" });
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

        const promptConfig = {
            basePrompt: "Custom native base prompt.",
            appendix: "Prefer parallel reads.",
            sections: { memory: false },
        };
        await h.run({
            type: "driver.upsert",
            config: { ...store.getDriverConfig("native-default")!, promptConfig },
        });
        deq(store.getDriverConfig("native-default")!.promptConfig, promptConfig);

        let seenGlobal: string | undefined;
        let seenDriverPrompt: unknown;
        native.onRunTurn = async (_i, ctx) => {
            seenGlobal = ctx.globalPrompt;
            seenDriverPrompt = ctx.driverPromptConfig;
            return { status: "completed", assistantText: "ok" };
        };
        await h.sendWait((await h.mkThread(pid)).threadId, "hello");
        deq([seenGlobal, seenDriverPrompt], ["Always answer concisely.", promptConfig]);

        const natP = await apiFetch<{
            driverId: string;
            driverKind: string;
            mode: string;
            parts: Array<{ id: string; enabled: boolean }>;
            combined: string;
            totalChars: number;
            totalEstimatedTokens: number;
            workspaceFiles?: Array<{ filename: string; chars: number }>;
        }>(
            h.started!.url,
            `/api/prompts/preview?driverId=native-default&projectId=${encodeURIComponent(pid)}`,
        );
        deq(
            [natP.status, natP.json.driverId, natP.json.driverKind, natP.json.mode],
            [200, "native-default", "native", "full"],
        );
        const byId = new Map(natP.json.parts.map((p) => [p.id, p.enabled]));
        for (const [id, enabled] of [
            ["base", true],
            ["global", true],
            ["agent", true],
            ["project", true],
            ["workspace", true],
            ["memory", false],
        ] as const)
            eq(byId.get(id), enabled, `part ${id}`);
        for (const s of [
            "Custom native base prompt.",
            "Always answer concisely.",
            "Prefer parallel reads.",
            "Always use strict types.",
        ])
            ok(natP.json.combined.includes(s), `missing ${s}`);
        ok(
            !natP.json.combined.includes("Run pnpm build") &&
                natP.json.workspaceFiles?.[0]?.filename === "AGENTS.md" &&
                (natP.json.workspaceFiles?.[0]?.chars ?? 0) > 10 &&
                natP.json.totalChars === natP.json.combined.length &&
                natP.json.totalEstimatedTokens > 0,
        );

        const clP = await apiFetch<{ mode: string; parts: Array<{ id: string }> }>(
            h.started!.url,
            `/api/prompts/preview?driverId=claude-cli&projectId=${encodeURIComponent(pid)}`,
        );
        deq(
            [clP.status, clP.json.mode, clP.json.parts.some((p) => p.id === "base")],
            [200, "append", false],
        );
        eq((await apiFetch(h.started!.url, "/api/prompts/preview")).status, 400);
        eq((await apiFetch(h.started!.url, "/api/prompts/preview?driverId=no-such")).status, 404);
        await h.run({ type: "settings.update", patch: { globalPrompt: "" } });
        eq(store.getGlobalSettings().globalPrompt, undefined);
    });

    it("16. Transcript export: POST /api/threads/:id/transcript-export writes jsonl & md files", async (t) => {
        const h = await createDaemonHarness(t, { server: true });
        const { store } = h;
        const pid = await h.mkProj("ExportProj");
        const { threadId } = await h.mkThread(pid, { title: "Transcript Export Test" });
        const scope = { projectId: pid, sid: store.getThread(threadId)!.sid, threadId };
        const now = "2026-12-27T00:00:00.000Z";
        const turnBase = mkTurn("turn-exp-1", threadId, "Hello transcript", {
            state: "running",
            startedAt: now,
        });
        for (const ev of [
            { type: "turn.started", turn: turnBase },
            {
                type: "turn.completed",
                turn: { ...turnBase, state: "completed", finishedAt: "2026-12-27T00:00:02.000Z" },
            },
            {
                type: "item.appended",
                item: mkMsg(1, "user_message", "Hello transcript", {
                    id: "item-exp-1",
                    threadId,
                    turnId: "turn-exp-1",
                    createdAt: now,
                }),
            },
            {
                type: "item.appended",
                item: mkMsg(2, "assistant_message", "Exported answer body.", {
                    id: "item-exp-2",
                    threadId,
                    turnId: "turn-exp-1",
                    createdAt: "2026-12-27T00:00:01.000Z",
                }),
            },
        ] as HarnessEvent[])
            store.appendEvent(ev, scope);

        const url = h.started!.url;
        const expJ = await apiFetch<{
            path: string;
            format: string;
            turnCount: number;
            itemCount: number;
            bytes: number;
        }>(url, `/api/threads/${threadId}/transcript-export`, { body: { format: "jsonl" } });
        deq(
            [expJ.status, expJ.json.format, expJ.json.turnCount, expJ.json.itemCount],
            [200, "jsonl", 1, 2],
        );
        ok(expJ.json.path.endsWith(".jsonl") && expJ.json.bytes > 0);
        const content = await readFile(expJ.json.path, "utf8");
        deq(
            content
                .trim()
                .split("\n")
                .map((l) => (JSON.parse(l) as { type: string }).type),
            ["thread", "turn", "item", "item"],
        );
        ok(content.includes("Exported answer body."));

        const expMd = await apiFetch<{ path: string; format: string }>(
            url,
            `/api/threads/${threadId}/transcript-export`,
            { body: { format: "md" } },
        );
        deq([expMd.status, expMd.json.format, expMd.json.path.endsWith(".md")], [200, "md", true]);
        const mdText = await readFile(expMd.json.path, "utf8");
        ok(mdText.includes("## User") && mdText.includes("Exported answer body."));

        eq(
            (
                await apiFetch(url, `/api/threads/${threadId}/transcript-export`, {
                    body: { format: "xml" },
                })
            ).status,
            400,
        );
        eq(
            (await apiFetch(url, "/api/threads/no-such-thread/transcript-export", { body: {} }))
                .status,
            404,
        );

        const act = await apiFetch<{
            subagents: unknown[];
            backgroundTasks: unknown[];
            totalToolCalls: number;
        }>(url, `/api/threads/${threadId}/activity`);
        ok(
            act.status === 200 &&
                Array.isArray(act.json.subagents) &&
                Array.isArray(act.json.backgroundTasks) &&
                act.json.totalToolCalls === 0,
        );
    });
});
