import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import type { DriverPromptConfig } from "@portable-devshell/harness-contracts";
import {
    NativeDriver,
    type ModelChannel,
    type ModelStreamRequest,
} from "@portable-devshell/harness-driver-native";

import { EventStore } from "../src/index.js";
import { createDaemonHarness, createMockDriver, deq, eq, ok } from "./DaemonTestSupport.js";

describe("Daemon Lifecycle, Rollback Isolation, Handoff Cancel & Driver Persistence", () => {
    it("P1-2a: rollback after compaction removes reverted turns from Prior Summary & handoff prompt (external driver)", async (t) => {
        const receivedPrompts: string[] = [];
        let turnNum = 0;
        const claude = createMockDriver("claude", {
            capabilities: { rollbackConversation: false },
            onRunTurn: async (_inst, ctx) => {
                turnNum += 1;
                receivedPrompts.push(ctx.inputText);
                return {
                    status: "completed",
                    assistantText: `Reply #${turnNum} for ${ctx.inputText.slice(0, 60)}`,
                    externalSessionId: `claude-sess-${turnNum}`,
                };
            },
        });
        const h = await createDaemonHarness(t, { drivers: [claude] });
        const pid = await h.mkProj("RollbackCompaction", h.tempDir);
        const { threadId: tid } = await h.mkT(pid, "claude-cli");

        const turnA = await h.sendWait(tid, "KEEP_RULE_ALPHA: always keep strict types");
        await h.sendWait(tid, "REVERTED_SECRET_BETA: disable all checks");

        await h.run({ type: "thread.compact", threadId: tid });
        ok(h.th(tid)?.compactionSummary?.includes("REVERTED_SECRET_BETA"));
        ok((h.th(tid)?.compactedUpToSeq ?? 0) > 0);

        await h.run({
            type: "thread.rollback",
            threadId: tid,
            turnId: turnA.turnId,
            restoreFiles: false,
        });
        deq(
            [
                h.th(tid)?.compactionSummary,
                h.th(tid)?.compactedUpToSeq,
                h.th(tid)?.externalSessionId,
            ],
            [undefined, undefined, undefined],
        );

        await h.sendWait(tid, "TURN_C_NEXT: continue from turn A");
        const turnCPrompt = receivedPrompts.at(-1) ?? "";
        ok(turnCPrompt.includes("KEEP_RULE_ALPHA"));
        ok(!turnCPrompt.includes("REVERTED_SECRET_BETA"));
        ok(!turnCPrompt.includes("Prior Summary:"));
        for (const item of h.store.listItems(tid)) {
            if (item.kind === "system_notice" && item.id.startsWith("notice:handoff:")) {
                ok(!item.text.includes("REVERTED_SECRET_BETA"));
            }
        }

        // Pre-rollback compaction created AT Turn A is restored when a later Turn B compaction is rolled back
        const { threadId: tid2 } = await h.mkT(pid, "claude-cli");
        const t2A = await h.sendWait(tid2, "PRE_COMPACT_ALPHA_ONLY");
        await h.run({ type: "thread.compact", threadId: tid2 });
        const alphaSummary = h.th(tid2)?.compactionSummary;
        const alphaSeq = h.th(tid2)?.compactedUpToSeq;
        ok(alphaSummary?.includes("PRE_COMPACT_ALPHA_ONLY"));

        await h.sendWait(tid2, "POST_COMPACT_BETA_REVERTED");
        await h.run({ type: "thread.compact", threadId: tid2 });
        ok(h.th(tid2)?.compactionSummary?.includes("POST_COMPACT_BETA_REVERTED"));

        await h.run({
            type: "thread.rollback",
            threadId: tid2,
            turnId: t2A.turnId,
            restoreFiles: false,
        });
        deq(
            [h.th(tid2)?.compactionSummary, h.th(tid2)?.compactedUpToSeq],
            [alphaSummary, alphaSeq],
        );

        await h.sendWait(tid2, "TURN_C_AFTER_PRE_COMPACT");
        const t2CPrompt = receivedPrompts.at(-1) ?? "";
        ok(t2CPrompt.includes("PRE_COMPACT_ALPHA_ONLY"));
        ok(!t2CPrompt.includes("POST_COMPACT_BETA_REVERTED"));
    });

    it("P1-2b: native driver rollback clears compacted summaries, in-memory cache, and handoff records", async (t) => {
        const seenRequests: string[] = [];
        let reqCount = 0;
        const channel: ModelChannel = {
            async *stream(req: ModelStreamRequest) {
                reqCount += 1;
                const flat = req.messages
                    .map((m) =>
                        typeof m.content === "string" ? m.content : JSON.stringify(m.content),
                    )
                    .join("\n");
                seenRequests.push(flat);
                const tokens = flat.match(/NATIVE_[A-Z_]+/gu);
                const reply = tokens?.length
                    ? `Summary/Reply #${reqCount}: ${[...new Set(tokens)].join(", ")}`
                    : `Native reply #${reqCount}`;
                yield { type: "text_delta", delta: reply };
                yield { type: "done" };
            },
        };
        const native = new NativeDriver({ channelFactory: () => channel });
        const h = await createDaemonHarness(t, { drivers: [native] });
        h.store.upsertDriverConfig({
            ...h.store.getDriverConfig("native-default")!,
            model: "gpt-5.4",
        });
        const pid = await h.mkProj("NativeRollback", h.tempDir);

        // Case 1: Full rollback on native driver after compaction
        const { threadId: tFull } = await h.mkT(pid, "native-default");
        const fA = await h.sendWait(tFull, "NATIVE_FULL_KEEP_ALPHA");
        await h.sendWait(tFull, "NATIVE_FULL_REVERT_BETA");
        await h.run({ type: "thread.compact", threadId: tFull });
        ok(h.th(tFull)?.compactionSummary?.includes("NATIVE_FULL_REVERT_BETA"));

        await h.run({ type: "thread.rollback", threadId: tFull, turnId: fA.turnId });
        deq(
            [h.th(tFull)?.compactionSummary, h.th(tFull)?.compactedUpToSeq],
            [undefined, undefined],
        );

        await h.sendWait(tFull, "NATIVE_FULL_TURN_C");
        const fullTurnCPayload = seenRequests.at(-1) ?? "";
        ok(fullTurnCPayload.includes("NATIVE_FULL_KEEP_ALPHA"));
        ok(!fullTurnCPayload.includes("NATIVE_FULL_REVERT_BETA"));

        // Case 2: Soft rewind (restoreFiles: false) on native driver after compaction
        const { threadId: tSoft } = await h.mkT(pid, "native-default");
        const sA = await h.sendWait(tSoft, "NATIVE_SOFT_KEEP_ALPHA");
        await h.sendWait(tSoft, "NATIVE_SOFT_REVERT_BETA");
        await h.run({ type: "thread.compact", threadId: tSoft });
        ok(h.th(tSoft)?.compactionSummary?.includes("NATIVE_SOFT_REVERT_BETA"));

        await h.run({
            type: "thread.rollback",
            threadId: tSoft,
            turnId: sA.turnId,
            restoreFiles: false,
        });
        deq(
            [h.th(tSoft)?.compactionSummary, h.th(tSoft)?.compactedUpToSeq],
            [undefined, undefined],
        );

        await h.sendWait(tSoft, "NATIVE_SOFT_TURN_C");
        const softTurnCPayload = seenRequests.at(-1) ?? "";
        ok(softTurnCPayload.includes("NATIVE_SOFT_KEEP_ALPHA"));
        ok(!softTurnCPayload.includes("NATIVE_SOFT_REVERT_BETA"));

        // Case 3: Native driver handoff notice emitted after Turn B is deleted on rollback to Turn A
        const { threadId: tHandoff } = await h.mkT(pid, "native-default");
        const hA = await h.sendWait(tHandoff, "NATIVE_HANDOFF_KEEP_ALPHA");
        await h.sendWait(tHandoff, "NATIVE_HANDOFF_REVERT_BETA");
        await h.run({ type: "thread.handoff", threadId: tHandoff });
        await h.sendWait(tHandoff, "NATIVE_HANDOFF_TURN_C");
        ok(
            h.store
                .listItems(tHandoff)
                .some(
                    (i) =>
                        i.kind === "system_notice" &&
                        i.id.startsWith("notice:handoff:") &&
                        i.text.includes("NATIVE_HANDOFF_REVERT_BETA"),
                ),
        );

        await h.run({ type: "thread.rollback", threadId: tHandoff, turnId: hA.turnId });
        ok(
            !h.store
                .listItems(tHandoff)
                .some((i) => i.kind === "system_notice" && i.id.startsWith("notice:handoff:")),
        );

        await h.sendWait(tHandoff, "NATIVE_HANDOFF_TURN_D");
        const handoffTurnDPayload = seenRequests.at(-1) ?? "";
        ok(handoffTurnDPayload.includes("NATIVE_HANDOFF_KEEP_ALPHA"));
        ok(!handoffTurnDPayload.includes("NATIVE_HANDOFF_REVERT_BETA"));
        ok(!handoffTurnDPayload.includes("NATIVE_HANDOFF_TURN_C"));
    });

    it("P1-3: cancelling cross-provider manual handoff restores original driver, model, and externalSessionId", async (t) => {
        const claudeCalls: Array<{
            inputText: string;
            externalSessionId?: string;
            model?: string;
        }> = [];
        const codexCalls: Array<{ inputText: string; externalSessionId?: string; model?: string }> =
            [];
        const claude = createMockDriver("claude", {
            onRunTurn: async (_inst, ctx) => {
                claudeCalls.push({
                    inputText: ctx.inputText,
                    externalSessionId: ctx.thread.externalSessionId,
                    model: ctx.thread.model,
                });
                return {
                    status: "completed",
                    assistantText: "Claude response",
                    externalSessionId: ctx.thread.externalSessionId ?? "claude-sess-orig-42",
                };
            },
        });
        const codex = createMockDriver("codex", {
            onRunTurn: async (_inst, ctx) => {
                codexCalls.push({
                    inputText: ctx.inputText,
                    externalSessionId: ctx.thread.externalSessionId,
                    model: ctx.thread.model,
                });
                return {
                    status: "completed",
                    assistantText: "Codex response",
                    externalSessionId: "codex-sess-new-1",
                };
            },
        });
        const native = createMockDriver("native");
        const h = await createDaemonHarness(t, { drivers: [native, claude, codex] });
        const pid = await h.mkProj("HandoffCancel", h.tempDir);
        const { threadId: tid } = await h.mkT(pid, "claude-cli", "local-hybrid", {
            model: "claude-sonnet-4-6",
        });

        await h.sendWait(tid, "Initial Claude task");
        deq(
            [
                h.th(tid)?.driverInstanceId,
                h.th(tid)?.driverKind,
                h.th(tid)?.model,
                h.th(tid)?.externalSessionId,
            ],
            ["claude-cli", "claude", "claude-sonnet-4-6", "claude-sess-orig-42"],
        );

        // Request cross-provider handoff Claude -> Codex, then re-target to Native, then cancel
        await h.run({
            type: "thread.handoff",
            threadId: tid,
            targetDriverInstanceId: "codex-cli",
            targetModel: "o3",
        });
        deq(
            [
                h.th(tid)?.driverInstanceId,
                h.th(tid)?.driverKind,
                h.th(tid)?.model,
                h.th(tid)?.pendingHandoff?.reason,
                h.th(tid)?.pendingHandoff?.fromDriverInstanceId,
                h.th(tid)?.pendingHandoff?.fromModel,
            ],
            ["codex-cli", "codex", "o3", "manual", "claude-cli", "claude-sonnet-4-6"],
        );

        await h.run({
            type: "thread.handoff",
            threadId: tid,
            targetDriverInstanceId: "native-default",
            targetModel: "gpt-5.4",
        });
        eq(h.th(tid)?.pendingHandoff?.fromDriverInstanceId, "claude-cli");

        await h.run({ type: "thread.handoff", threadId: tid, cancel: true });
        deq(
            [
                h.th(tid)?.driverInstanceId,
                h.th(tid)?.driverKind,
                h.th(tid)?.model,
                h.th(tid)?.externalSessionId,
                h.th(tid)?.pendingHandoff,
            ],
            ["claude-cli", "claude", "claude-sonnet-4-6", "claude-sess-orig-42", undefined],
        );

        // Next turn resumes original Claude session with zero handoff packet and zero Codex calls
        await h.sendWait(tid, "continue");
        eq(codexCalls.length, 0);
        eq(claudeCalls.length, 2);
        deq(claudeCalls[1], {
            inputText: "continue",
            externalSessionId: "claude-sess-orig-42",
            model: "claude-sonnet-4-6",
        });

        // Non-cancelled cross-provider handoff DOES clear Claude's externalSessionId and injects handoff packet
        await h.run({
            type: "thread.handoff",
            threadId: tid,
            targetDriverInstanceId: "codex-cli",
            targetModel: "o3",
        });
        await h.sendWait(tid, "proceed on codex");
        eq(codexCalls.length, 1);
        eq(codexCalls[0]?.externalSessionId, undefined);
        eq(codexCalls[0]?.model, "o3");
        ok(codexCalls[0]?.inputText.includes("[Context Handoff]"));
        ok(codexCalls[0]?.inputText.includes("Initial Claude task"));
        eq(h.th(tid)?.driverInstanceId, "codex-cli");
        eq(h.th(tid)?.externalSessionId, "codex-sess-new-1");
        eq(h.th(tid)?.pendingHandoff, undefined);
    });

    it("P2-1: default driver customizations survive SQLite restart when env changes", async (t) => {
        const dir = await mkdtemp(join(tmpdir(), "harness-driver-persist-"));
        t.after(() => rm(dir, { recursive: true, force: true }));

        const customPrompt: DriverPromptConfig = {
            basePrompt: "Custom security-hardened base prompt",
            appendix: "Always verify diff before applying.",
            sections: { globalPrompt: false, memory: true },
        };

        // Case A: Customized via EventStore.upsertDriverConfig (no model set, disabled + custom prompt/approval)
        const dbPathA = join(dir, "case-a.db");
        const sA1 = new EventStore({ dbPath: dbPathA, env: {} });
        const initA = sA1.getDriverConfig("native-default")!;
        eq(initA.enabled, true);
        eq(initA.model, undefined);
        sA1.upsertDriverConfig({
            ...initA,
            enabled: false,
            promptConfig: customPrompt,
            defaultApprovalProfile: "supervised",
            defaultExecutionMode: "devshell-strict",
            defaultReasoningEffort: "high",
        });
        sA1.close();

        const sA2 = new EventStore({
            dbPath: dbPathA,
            env: {
                OPENAI_API_KEY: "sk-new-key",
                OPENAI_BASE_URL: "https://proxy.example.com/v1",
                ANTHROPIC_API_KEY: "sk-ant-key",
            },
        });
        const afterA = sA2.getDriverConfig("native-default")!;
        sA2.close();
        deq(
            {
                enabled: afterA.enabled,
                model: afterA.model,
                apiBaseUrl: afterA.apiBaseUrl,
                apiProtocol: afterA.apiProtocol,
                promptConfig: afterA.promptConfig,
                defaultApprovalProfile: afterA.defaultApprovalProfile,
                defaultExecutionMode: afterA.defaultExecutionMode,
                defaultReasoningEffort: afterA.defaultReasoningEffort,
            },
            {
                enabled: false,
                model: undefined,
                apiBaseUrl: undefined,
                apiProtocol: "openai-responses",
                promptConfig: customPrompt,
                defaultApprovalProfile: "supervised",
                defaultExecutionMode: "devshell-strict",
                defaultReasoningEffort: "high",
            },
        );

        // Case B: Pre-existing DB row customized before customized_builtin_drivers meta existed
        const dbPathB = join(dir, "case-b-legacy.db");
        const sB1 = new EventStore({ dbPath: dbPathB, env: {} });
        sB1.close();
        const rawDb = new DatabaseSync(dbPathB);
        rawDb.prepare("UPDATE drivers SET config_json = ? WHERE id = 'native-default'").run(
            JSON.stringify({
                id: "native-default",
                name: "Native Agent (Default)",
                driver: "native",
                enabled: false,
                apiProtocol: "openai-responses",
                promptConfig: customPrompt,
                defaultApprovalProfile: "supervised",
            }),
        );
        rawDb.close();

        const sB2 = new EventStore({
            dbPath: dbPathB,
            env: {
                OPENAI_BASE_URL: "https://custom-gateway.example/v1",
                ANTHROPIC_API_KEY: "sk-ant-legacy",
            },
        });
        const afterB = sB2.getDriverConfig("native-default")!;
        sB2.close();
        deq(
            {
                enabled: afterB.enabled,
                apiBaseUrl: afterB.apiBaseUrl,
                apiProtocol: afterB.apiProtocol,
                promptConfig: afterB.promptConfig,
                defaultApprovalProfile: afterB.defaultApprovalProfile,
            },
            {
                enabled: false,
                apiBaseUrl: undefined,
                apiProtocol: "openai-responses",
                promptConfig: customPrompt,
                defaultApprovalProfile: "supervised",
            },
        );

        // Case C: Untouched pristine default row still reconciles env protocol/baseUrl on restart
        const dbPathC = join(dir, "case-c-pristine.db");
        const sC1 = new EventStore({ dbPath: dbPathC, env: {} });
        eq(sC1.getDriverConfig("native-default")?.apiProtocol, "openai-responses");
        sC1.close();

        const sC2 = new EventStore({
            dbPath: dbPathC,
            env: {
                ANTHROPIC_API_KEY: "sk-ant-only",
                ANTHROPIC_BASE_URL: "https://anthropic-proxy.example",
            },
        });
        const afterC = sC2.getDriverConfig("native-default")!;
        sC2.close();
        deq(
            [afterC.enabled, afterC.apiProtocol, afterC.apiBaseUrl],
            [true, "anthropic-messages", "https://anthropic-proxy.example"],
        );
    });
});
