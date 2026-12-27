import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { HarnessClient } from "@portable-devshell/harness-client-runtime";
import {
    DEFAULT_GLOBAL_SETTINGS,
    type GlobalSettings,
    type HarnessCommand,
    type HarnessEvent,
    type JsonObject,
    type StepItem,
    type ThreadPlanStep,
    type WsServerMessage,
} from "@portable-devshell/harness-contracts";
import { DriverCapabilityError } from "@portable-devshell/harness-driver-core";
import { NativeDriver } from "@portable-devshell/harness-driver-native";
import { WebSocket } from "ws";

import {
    EventStore,
    MAX_TOOL_CALL_OUTPUT_BYTES,
    OrchestratorError,
    VcsService,
    discoverRunningRuntimeState,
    getRuntimeStatePath,
    parseDaemonCliArgs,
    readRuntimeState,
    removeRuntimeState,
    resolveRuntimeStateDiscoveryDirs,
    validateHarnessCommand,
    writeRuntimeState,
} from "../src/index.js";

import {
    createDaemonHarness,
    createFakeControlClient,
    createMockDriver,
    createScriptedChannel,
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
        const turn = {
            id: "to",
            threadId: "t1",
            state: "running" as const,
            inputText: "x",
            mode: "followUp" as const,
            startedAt: now,
        };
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
        const baseItem = { threadId: "t1", turnId: "to", createdAt: now };
        for (const ev of [
            { type: "turn.started", turn },
            { type: "approval.requested", approval: appr },
            {
                type: "item.appended",
                item: {
                    ...baseItem,
                    kind: "assistant_message",
                    id: "ia",
                    seq: 1,
                    text: "p",
                    streaming: true,
                },
            },
            {
                type: "item.appended",
                item: {
                    ...baseItem,
                    kind: "tool_call",
                    id: "it",
                    seq: 2,
                    callId: "c1",
                    toolName: "ds_bash_run",
                    source: "bridge",
                    input: {},
                    status: "running",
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
        eq(s1.searchMemories({ query: "WAL" }).length, 3);
        eq(
            s1.searchMemories({ scope: "project", projectId: "proj-a", query: "registry" })[0]?.id,
            "m2",
        );
        eq(
            s1.searchMemories({ scope: "project", projectId: "proj-b", query: "registry" }).length,
            0,
        );
        eq(
            s1.searchMemories({ scope: "thread", threadId: "thread-x", query: "recovery" })[0]?.id,
            "m3",
        );
        eq(s1.searchMemories({ query: "node:sqlite" }).length, 1);
        eq(s1.searchMemories({ query: "c++" }).length, 1);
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
        const isInv = (e: unknown) =>
            e instanceof OrchestratorError && e.code === "invalid_command";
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
        await waitFor(() => rx.some((m) => m.type === "thread_snapshot"));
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
            await cli.upsertMemory({ scope: "global", key: "g1", title: "G", content: "g" });
            await cli.upsertMemory({
                scope: "project",
                projectId: rProj.projectId,
                key: "p1",
                title: "P",
                content: "p",
            });
            await cli.upsertMemory({
                scope: "thread",
                threadId: rTh.threadId,
                key: "t1",
                title: "T",
                content: "t",
            });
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
});
