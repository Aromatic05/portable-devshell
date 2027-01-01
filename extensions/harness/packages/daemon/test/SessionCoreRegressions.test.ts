import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type {
    AttachmentRef,
    DriverInstanceConfig,
    DriverKind,
    DriverModelInfo,
} from "@portable-devshell/harness-contracts";
import type {
    DriverEventSink,
    DriverOpenOptions,
    HarnessDriver,
    HarnessHandle,
    TurnDispatchInput,
    TurnOutcome,
} from "@portable-devshell/harness-driver-core";

import { HarnessDaemon } from "../src/Daemon.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        rmSync(dir, { recursive: true, force: true });
    }
});

interface ControllableDriverState {
    openCount: number;
    setConfigCalls: { readonly model?: string; readonly reasoningEffort?: string }[];
    dispatchedInputs: TurnDispatchInput[];
    steerCalls: TurnDispatchInput[];
    acceptSteer: boolean;
    holdTurn?: () => Promise<void>;
    onSend?: (
        input: TurnDispatchInput,
        sink: DriverEventSink,
        signal: AbortSignal,
    ) => Promise<TurnOutcome>;
    models: DriverModelInfo[];
    listModelsHook?: (signal?: AbortSignal) => Promise<readonly DriverModelInfo[]>;
}

function createControllableDriver(kind: DriverKind, state: ControllableDriverState): HarnessDriver {
    return {
        kind,
        async open(_options: DriverOpenOptions): Promise<HarnessHandle> {
            state.openCount += 1;
            const handle: HarnessHandle = {
                driverKind: kind,
                externalSessionId: `ext_${kind}_${state.openCount}`,
                async send(input, sink, signal): Promise<TurnOutcome> {
                    state.dispatchedInputs.push(input);
                    if (state.onSend) return state.onSend(input, sink, signal);
                    if (state.holdTurn) await state.holdTurn();
                    sink.onTextDelta(`reply:${input.prompt}`, 0);
                    return { status: "completed" };
                },
                async steer(input) {
                    state.steerCalls.push(input);
                    if (!state.acceptSteer) return { accepted: false };
                    return { accepted: true };
                },
                async interrupt() {},
                async setConfig(patch) {
                    state.setConfigCalls.push(patch);
                },
                async close() {},
            };
            return handle;
        },
        async listModels(_cfg: DriverInstanceConfig, signal?: AbortSignal) {
            if (state.listModelsHook) return state.listModelsHook(signal);
            return state.models;
        },
    };
}

function createDriverState(
    overrides: Partial<ControllableDriverState> = {},
): ControllableDriverState {
    return {
        openCount: 0,
        setConfigCalls: [],
        dispatchedInputs: [],
        steerCalls: [],
        acceptSteer: true,
        models: [
            { id: "m1", name: "Model 1" },
            { id: "m2", name: "Model 2" },
        ],
        ...overrides,
    };
}

async function createTestDaemon(
    dataDir: string,
    drivers: readonly HarnessDriver[],
): Promise<HarnessDaemon> {
    const daemon = new HarnessDaemon({
        dataDir,
        drivers,
        seedDefaultDrivers: false,
        autoProbeOnStart: false,
    });
    return daemon;
}

describe("daemon real-SQLite incident regressions (R01 / R02 / R03 / R05 / R09 / R12 / R13 / R16 / R32)", () => {
    it("R01 & R02 & R32: warm handle+mcpScope reuse, zero SQLite writes during streaming deltas, and CJK FTS5 search", async () => {
        const dataDir = makeTempDir("harness-r01-r02-");
        let writesMidStream = -1;
        const holder: { daemon?: HarnessDaemon } = {};

        const acpState = createDriverState({
            async onSend(input, sink) {
                for (let i = 0; i < 150; i += 1) {
                    sink.onTextDelta(`中文检索词_${i} `, 0);
                }
                // Check SQLite items count BEFORE turn finalizes (must NOT have written per token)
                const row = holder
                    .daemon!.store.stmt(
                        "SELECT COUNT(*) AS c FROM items WHERE kind = 'assistant_message'",
                    )
                    .get() as { c: number } | undefined;
                writesMidStream = row?.c ?? -1;
                return { status: "completed" };
            },
        });

        const daemon = await createTestDaemon(dataDir, [createControllableDriver("agy", acpState)]);
        holder.daemon = daemon;
        try {
            const drv = daemon.providers.createDriver({
                id: "acp-test",
                name: "Antigravity Test",
                kind: "agy",
                enabled: true,
            });
            const proj = daemon.projects.create({ name: "P1", path: dataDir });
            const created = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: drv.id,
                model: "m1",
            });
            const threadId = created.thread.id;

            // Turn 1
            const t1 = await daemon.sessions.sendMessage(threadId, { prompt: "first" });
            assert.ok(t1.turn);
            await daemon.sessions.waitForTurn(t1.turn.id);
            assert.equal(
                writesMidStream,
                0,
                "R02: streaming deltas must not write SQLite per token",
            );

            const liveAfter1 = daemon.sessions.liveRegistry.get(threadId);
            assert.ok(liveAfter1);
            const scopeId1 = liveAfter1.mcpScope.scopeId;

            // Turns 2 & 3 must reuse the exact same handle and mcpScope (R01)
            const t2 = await daemon.sessions.sendMessage(threadId, { prompt: "second" });
            await daemon.sessions.waitForTurn(t2.turn!.id);
            const t3 = await daemon.sessions.sendMessage(threadId, { prompt: "third" });
            await daemon.sessions.waitForTurn(t3.turn!.id);

            assert.equal(acpState.openCount, 1, "R01: handle must be reused across turns 1-3");
            assert.equal(
                daemon.sessions.liveRegistry.get(threadId)?.mcpScope.scopeId,
                scopeId1,
                "R01: mcpScope must remain fixed across turns",
            );

            // R32: CJK FTS5 search finds finalized Chinese text
            const hits = daemon.store.searchItems("中文检索词_42", { threadId });
            assert.ok(hits.length >= 1, "R32: CJK FTS5 search must find finalized assistant item");
        } finally {
            await daemon.stop();
        }
    });

    it("R03 & R05 & R09: hot model switch never aborts active turn; steer with attachments falls back to lossless queue", async () => {
        const dataDir = makeTempDir("harness-r03-r05-");
        let releaseTurn1!: () => void;
        const turn1Gate = new Promise<void>((r) => {
            releaseTurn1 = r;
        });
        let turn1Started!: () => void;
        const turn1StartedPromise = new Promise<void>((r) => {
            turn1Started = r;
        });

        const codexState = createDriverState({
            acceptSteer: false, // Simulate Codex rejecting image steer (R05)
            async onSend(input, sink) {
                if (input.prompt === "long-running") {
                    sink.onToolCall({ callId: "tc_1", toolName: "bash_run", status: "running" });
                    turn1Started();
                    await turn1Gate;
                    sink.onTextDelta("done long task", 0);
                    return { status: "completed" };
                }
                sink.onTextDelta(`handled:${input.prompt}`, 0);
                return { status: "completed" };
            },
        });

        const daemon = await createTestDaemon(dataDir, [
            createControllableDriver("codex", codexState),
        ]);
        try {
            const drv = daemon.providers.createDriver({
                id: "codex-test",
                name: "Codex Test",
                kind: "codex",
                enabled: true,
            });
            const proj = daemon.projects.create({ name: "P1", path: dataDir });
            const { thread } = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: drv.id,
                model: "m1",
            });

            const sent1 = await daemon.sessions.sendMessage(thread.id, { prompt: "long-running" });
            await turn1StartedPromise;

            // R03: clicking same model is no-op; switching to m2 updates config in-place WITHOUT aborting
            const same = await daemon.sessions.switchModel(thread.id, "m1");
            assert.equal(same.model, "m1");
            const switched = await daemon.sessions.switchModel(thread.id, "m2");
            assert.equal(switched.model, "m2");
            assert.equal(codexState.setConfigCalls.length, 1);
            assert.equal(codexState.setConfigCalls[0]?.model, "m2");
            const curTurn1 = daemon.sessions
                .listTurns(thread.id)
                .find((t) => t.id === sent1.turn!.id);
            assert.equal(curTurn1?.state, "running");

            // R05: steer with image attachment when driver declines -> lossless queued turn with attachments
            const att: AttachmentRef = {
                id: "att_img_1",
                name: "bug.png",
                mimeType: "image/png",
                size: 2048,
            };
            const sent2 = await daemon.sessions.sendMessage(thread.id, {
                prompt: "check this screenshot",
                mode: "steer",
                attachments: [att],
            });
            assert.equal(sent2.queued, true, "R05: declined image steer must fall back to queue");
            assert.equal(sent2.turn?.attachments?.length, 1);
            assert.equal(sent2.turn?.attachments?.[0]?.id, "att_img_1");

            // Release turn 1 -> queued turn 2 runs automatically and receives the attachment intact
            releaseTurn1();
            await daemon.sessions.waitForTurn(sent1.turn!.id);
            await daemon.sessions.waitForTurn(sent2.turn!.id);

            assert.equal(codexState.dispatchedInputs.length, 2);
            assert.equal(
                codexState.dispatchedInputs[1]?.attachments?.[0]?.id,
                "att_img_1",
                "R05: downstream driver must receive full attachment on queued fallback",
            );

            // R09: terminal state must clear activeToolIds
            const live = daemon.sessions.liveRegistry.get(thread.id);
            assert.equal(live?.activeToolIds.size ?? 0, 0);
        } finally {
            await daemon.stop();
        }
    });

    it("R12: daemon restart self-heals stale running turns to aborted with restartNote", async () => {
        const dataDir = makeTempDir("harness-r12-");
        const drvState = createDriverState();
        const daemon1 = await createTestDaemon(dataDir, [
            createControllableDriver("agy", drvState),
        ]);
        const drv = daemon1.providers.createDriver({
            id: "acp-r12",
            name: "Antigravity",
            kind: "agy",
            enabled: true,
        });
        const proj = daemon1.projects.create({ name: "P1", path: dataDir });
        const { thread } = daemon1.sessions.createSession({
            projectId: proj.id,
            driverInstanceId: drv.id,
            model: "m1",
        });

        // Simulate crash leaving a running turn & running thread directly in SQLite
        const now = new Date().toISOString();
        daemon1.store
            .stmt(
                `INSERT INTO turns (id, thread_id, state, prompt, created_at, started_at)
                 VALUES (?, ?, 'running', 'interrupted prompt', ?, ?)`,
            )
            .run("trn_crashed", thread.id, now, now);
        daemon1.store.stmt("UPDATE threads SET status = 'running' WHERE id = ?").run(thread.id);
        await daemon1.stop();

        // Re-open daemon on same dataDir
        const daemon2 = await createTestDaemon(dataDir, [
            createControllableDriver("agy", drvState),
        ]);
        try {
            const report = daemon2.sessions.recoverOnStartup();
            assert.ok(report.abortedTurns >= 1);
            const healedTurn = daemon2.sessions
                .listTurns(thread.id)
                .find((t) => t.id === "trn_crashed");
            assert.equal(healedTurn?.state, "aborted");
            const healedThread = daemon2.sessions.getThread(thread.id);
            assert.notEqual(healedThread?.status, "running");
            assert.ok(healedThread?.restartNote, "R12: healed thread must carry restartNote");
        } finally {
            await daemon2.stop();
        }
    });

    it("R13: deleting SideChat never touches parent session or worktree", async () => {
        const dataDir = makeTempDir("harness-r13-");
        const daemon = await createTestDaemon(dataDir, [
            createControllableDriver("agy", createDriverState()),
        ]);
        try {
            const drv = daemon.providers.createDriver({
                id: "acp-r13",
                name: "Antigravity",
                kind: "agy",
                enabled: true,
            });
            const proj = daemon.projects.create({ name: "P1", path: dataDir });
            const { session, thread: mainThread } = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: drv.id,
                model: "m1",
            });
            const side = await daemon.sessions.createSideChat(session.id);
            assert.equal(side.role, "sidechat");

            const deleted = await daemon.sessions.deleteSideChat(side.id);
            assert.equal(deleted, true);
            assert.equal(daemon.sessions.getThread(side.id), undefined);
            assert.ok(daemon.sessions.getSession(session.id), "parent session must remain intact");
            assert.ok(
                daemon.sessions.getThread(mainThread.id),
                "parent main thread must remain intact",
            );
        } finally {
            await daemon.stop();
        }
    });

    it("R16: empty model refresh clears stale models & prunes favorites; deleting provider aborts in-flight probe", async () => {
        const dataDir = makeTempDir("harness-r16-");
        let probeAborted = false;
        let releaseProbe!: () => void;
        let probeStarted!: () => void;
        const probeStartedPromise = new Promise<void>((r) => {
            probeStarted = r;
        });

        const state = createDriverState({
            models: [{ id: "old-model", name: "Old Model" }],
        });
        const daemon = await createTestDaemon(dataDir, [createControllableDriver("codex", state)]);
        try {
            const drv = daemon.providers.createDriver({
                id: "codex-r16",
                name: "Codex R16",
                kind: "codex",
                enabled: true,
            });
            await daemon.providers.refreshModels(drv.id);
            daemon.providers.toggleFavoriteModel(drv.id, "old-model");
            assert.equal(daemon.providers.listFavoriteModels().length, 1);

            // Empty upstream refresh must clear stale models AND prune favorites
            state.models = [];
            const refreshed = await daemon.providers.refreshModels(drv.id);
            assert.equal(refreshed.models.length, 0);
            assert.equal(daemon.providers.listFavoriteModels().length, 0);

            // Deleting provider while a probe is in-flight must abort it and never resurrect the provider
            state.listModelsHook = (signal) =>
                new Promise((resolve) => {
                    probeStarted();
                    signal?.addEventListener(
                        "abort",
                        () => {
                            probeAborted = true;
                            resolve([{ id: "zombie-model", name: "Zombie" }]);
                        },
                        { once: true },
                    );
                    releaseProbe = () => resolve([{ id: "zombie-model", name: "Zombie" }]);
                });

            const inflight = daemon.providers.refreshModels(drv.id).catch(() => undefined);
            await probeStartedPromise;
            daemon.providers.deleteDriver(drv.id);
            releaseProbe?.();
            await inflight;

            assert.equal(probeAborted, true, "R16: deleting driver must abort in-flight probe");
            assert.equal(
                daemon.providers.getDriverInstance(drv.id),
                undefined,
                "R16: deleted driver must never resurrect after in-flight probe settles",
            );
        } finally {
            await daemon.stop();
        }
    });
});
