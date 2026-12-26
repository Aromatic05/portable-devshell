import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import stringWidth from "string-width";
import WebSocket from "ws";
import {
    DEFAULT_GLOBAL_SETTINGS,
    type ApprovalRecord,
    type BotStatusEntry,
    type DriverStatusEntry,
    type ProjectRecord,
    type SessionChannelBinding,
    type StepItem,
    type ThreadPlanStep,
    type ThreadRecord,
    type ToolCallStepItem,
    type TriggerRecord,
    type UserQuestionRecord,
} from "@portable-devshell/harness-contracts";
import {
    createInitialHarnessClientState,
    type HarnessClientState,
} from "@portable-devshell/harness-client-runtime";
import {
    APPROVAL_DECISION_PAST_TENSE,
    BUILTIN_TUI_SLASH_COMMANDS,
    EXECUTION_MODES,
    buildTreeRows,
    classifyTuiToolKind,
    computeDetailScrollWindow,
    computeTreeWindow,
    countConnectedBots,
    cycleExecutionMode,
    deleteLastGrapheme,
    extractAtMentionContext,
    filterSlashSuggestions,
    formatApprovalInputPreview,
    formatBotsAndSessionsSummary,
    formatBotsPanelLines,
    formatBotsStatusBadge,
    formatBotsSummary,
    formatCacheHitRate,
    formatCollapsedStepSummary,
    formatEventMatcherSummary,
    formatExecutionModeLabel,
    formatExpandedStepLines,
    formatFriendlyModelLabel,
    formatKeybindingHelpLine,
    formatPlanProgressBadge,
    formatPlanProgressLine,
    formatStepLine,
    formatTelemetryFooter,
    formatToolLiveTailLines,
    formatToolSurfaceSummary,
    formatTriggersPanelLines,
    formatTriggersSummary,
    formatTuiHelpSummary,
    getAvailableExecutionModes,
    getBotSessionThreads,
    getChannelBindingsForThread,
    getEffectivePlanSteps,
    getModelPickerOptions,
    getPendingQuestionsForThread,
    getSelectableThreadRows,
    getSelectableTreeRows,
    getTriggersForThread,
    isBotSessionThread,
    isUnknownSlashCommand,
    parseApprovalProfileInput,
    parseExecutionModeInput,
    parseTuiSlashCommand,
    resolveEffectiveApprovalProfile,
    resolveEffectiveExecutionMode,
    resolveKeyAction,
    resolveNewThreadDefaults,
    resolvePendingQuestionComposerInput,
    resolveSendMode,
    truncateHeadToWidth,
    truncateToWidth,
    wrapLinesToWidth,
    type DetailTab,
    type TuiMode,
} from "../src/ViewModel.js";
import { NodeWebSocketAdapter, buildAuthHeaders } from "../src/NodeSocketAdapter.js";
import {
    DEFAULT_HARNESS_URL,
    NO_RUNNING_DAEMON_MESSAGE,
    createDynamicTokenResolver,
    discoverLocalRuntime,
    formatCliHelp,
    formatCliUsage,
    parseCliArgs,
    resolveCliConnection,
    resolveDefaultDataDirs,
} from "../src/Cli.js";

function makeProject(id: string, name: string, path = "/workspace/repo"): ProjectRecord {
    return {
        id,
        name,
        target: { instance: "local", path },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
    };
}

function makeThread(
    overrides: Partial<ThreadRecord> & Pick<ThreadRecord, "id" | "sid" | "projectId" | "path">,
): ThreadRecord {
    return {
        origin: "user",
        lifecycle: "alive",
        runState: "idle",
        driverInstanceId: "drv-native",
        driverKind: "native",
        executionMode: "local-hybrid",
        target: { instance: "local", path: "/workspace/repo" },
        title: overrides.path,
        pendingApprovalCount: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

function makeApproval(
    overrides: Partial<ApprovalRecord> &
        Pick<ApprovalRecord, "id" | "threadId" | "threadPath" | "toolName">,
): ApprovalRecord {
    return {
        source: "bridge",
        summary: `Execute ${overrides.toolName}`,
        status: "pending",
        createdAt: "2026-01-01T00:01:00.000Z",
        ...overrides,
    };
}

function makeState(partial: Partial<HarnessClientState>): HarnessClientState {
    return {
        ...createInitialHarnessClientState(),
        ...partial,
    };
}

describe("buildTreeRows", () => {
    it("orders projects alphabetically and nests /<sid>/main/... threads with depths, tags, glyphs, and approval counts", () => {
        const projAlpha = makeProject("proj-a", "Alpha");
        const projBeta = makeProject("proj-b", "Beta");

        const rootMain = makeThread({
            id: "t-main",
            sid: "a7k2m9",
            projectId: "proj-a",
            path: "/a7k2m9/main",
            driverKind: "native",
            runState: "running",
            createdAt: "2026-01-01T00:00:01.000Z",
        });
        const childClaude = makeThread({
            id: "t-claude",
            sid: "a7k2m9",
            projectId: "proj-a",
            path: "/a7k2m9/main/claude-impl",
            parentThreadId: "t-main",
            parentPath: "/a7k2m9/main",
            driverKind: "claude",
            runState: "waiting_approval",
            pendingApprovalCount: 1,
            createdAt: "2026-01-01T00:00:02.000Z",
        });
        const grandChildCodex = makeThread({
            id: "t-codex",
            sid: "a7k2m9",
            projectId: "proj-a",
            path: "/a7k2m9/main/claude-impl/codex-review",
            // Intentionally omit parentThreadId to verify canonical path-based nesting fallback.
            driverKind: "codex",
            runState: "completed",
            createdAt: "2026-01-01T00:00:03.000Z",
        });
        const siblingResearch = makeThread({
            id: "t-research",
            sid: "a7k2m9",
            projectId: "proj-a",
            path: "/a7k2m9/main/research",
            parentThreadId: "t-main",
            driverKind: "acp",
            runState: "failed",
            lifecycle: "terminated",
            createdAt: "2026-01-01T00:00:04.000Z",
        });
        const betaMain = makeThread({
            id: "t-beta",
            sid: "b3x9q1",
            projectId: "proj-b",
            path: "/b3x9q1/main",
            driverKind: "native",
            runState: "idle",
            createdAt: "2026-01-01T00:00:05.000Z",
        });

        const approval1 = makeApproval({
            id: "apr-1",
            threadId: "t-claude",
            threadPath: "/a7k2m9/main/claude-impl",
            toolName: "ds_bash_run",
        });
        const approval2 = makeApproval({
            id: "apr-2",
            threadId: "t-claude",
            threadPath: "/a7k2m9/main/claude-impl",
            toolName: "ds_file_edit",
            createdAt: "2026-01-01T00:02:00.000Z",
        });

        const state = makeState({
            activeThreadId: "t-claude",
            projects: {
                [projBeta.id]: projBeta,
                [projAlpha.id]: projAlpha,
            },
            threads: {
                [grandChildCodex.id]: grandChildCodex,
                [betaMain.id]: betaMain,
                [siblingResearch.id]: siblingResearch,
                [childClaude.id]: childClaude,
                [rootMain.id]: rootMain,
            },
            pendingApprovals: {
                [approval1.id]: approval1,
                [approval2.id]: approval2,
            },
        });

        const rows = buildTreeRows(state);
        assert.equal(rows.length, 7);

        // Project Alpha header
        assert.equal(rows[0].kind, "project");
        if (rows[0].kind === "project") {
            assert.equal(rows[0].name, "Alpha");
            assert.equal(rows[0].threadCount, 4);
            assert.equal(rows[0].pendingApprovalCount, 2);
        }

        // Pre-order nested threads under Alpha
        const alphaThreads = rows.slice(1, 5);
        assert.deepEqual(
            alphaThreads.map((row) =>
                row.kind === "thread"
                    ? {
                          id: row.threadId,
                          depth: row.depth,
                          label: row.label,
                          driverTag: row.driverTag,
                          statusGlyph: row.statusGlyph,
                          pendingApprovalCount: row.pendingApprovalCount,
                          selected: row.selected,
                      }
                    : null,
            ),
            [
                {
                    id: "t-main",
                    depth: 0,
                    label: "/a7k2m9/main",
                    driverTag: "[native]",
                    statusGlyph: "●",
                    pendingApprovalCount: 0,
                    selected: false,
                },
                {
                    id: "t-claude",
                    depth: 1,
                    label: "claude-impl",
                    driverTag: "[claude]",
                    statusGlyph: "!",
                    pendingApprovalCount: 2,
                    selected: true,
                },
                {
                    id: "t-codex",
                    depth: 2,
                    label: "codex-review",
                    driverTag: "[codex]",
                    statusGlyph: "✓",
                    pendingApprovalCount: 0,
                    selected: false,
                },
                {
                    id: "t-research",
                    depth: 1,
                    label: "research",
                    driverTag: "[acp]",
                    statusGlyph: "×",
                    pendingApprovalCount: 0,
                    selected: false,
                },
            ],
        );

        // Project Beta header + root thread
        assert.equal(rows[5].kind, "project");
        if (rows[5].kind === "project") {
            assert.equal(rows[5].name, "Beta");
            assert.equal(rows[5].threadCount, 1);
            assert.equal(rows[5].pendingApprovalCount, 0);
        }
        assert.equal(rows[6].kind, "thread");
        if (rows[6].kind === "thread") {
            assert.equal(rows[6].threadId, "t-beta");
            assert.equal(rows[6].depth, 0);
            assert.equal(rows[6].statusGlyph, "○");
        }
    });

    it("retains threads belonging to an unknown project id as a fallback group", () => {
        const orphan = makeThread({
            id: "t-orphan",
            sid: "z9y8x7",
            projectId: "proj-missing",
            path: "/z9y8x7/main",
            runState: "aborted",
        });
        const rows = buildTreeRows(makeState({ threads: { [orphan.id]: orphan } }));
        assert.equal(rows.length, 2);
        assert.equal(rows[0].kind, "project");
        assert.equal(rows[1].kind, "thread");
        if (rows[1].kind === "thread") {
            assert.equal(rows[1].statusGlyph, "⊘");
        }
    });

    it("computes childCount and filters collapsed subagents (including nested descendants)", () => {
        const project = makeProject("proj-a", "Alpha");
        const main1 = makeThread({
            id: "t-main-1",
            sid: "a7k2m9",
            projectId: "proj-a",
            path: "/a7k2m9/main",
            createdAt: "2026-01-01T00:00:01.000Z",
        });
        const sub1 = makeThread({
            id: "t-sub-1",
            sid: "a7k2m9",
            projectId: "proj-a",
            path: "/a7k2m9/main/worker-a",
            parentThreadId: "t-main-1",
            createdAt: "2026-01-01T00:00:02.000Z",
        });
        const grandSub1 = makeThread({
            id: "t-grand-1",
            sid: "a7k2m9",
            projectId: "proj-a",
            path: "/a7k2m9/main/worker-a/review",
            parentThreadId: "t-sub-1",
            createdAt: "2026-01-01T00:00:03.000Z",
        });
        const sub2 = makeThread({
            id: "t-sub-2",
            sid: "a7k2m9",
            projectId: "proj-a",
            path: "/a7k2m9/main/worker-b",
            parentThreadId: "t-main-1",
            createdAt: "2026-01-01T00:00:04.000Z",
        });
        const main2 = makeThread({
            id: "t-main-2",
            sid: "b3x9q1",
            projectId: "proj-a",
            path: "/b3x9q1/main",
            createdAt: "2026-01-01T00:00:05.000Z",
        });

        const state = makeState({
            activeThreadId: "t-main-1",
            projects: { [project.id]: project },
            threads: {
                [main1.id]: main1,
                [sub1.id]: sub1,
                [grandSub1.id]: grandSub1,
                [sub2.id]: sub2,
                [main2.id]: main2,
            },
        });

        const expandedThreads = getSelectableThreadRows(buildTreeRows(state));
        assert.deepEqual(
            expandedThreads.map((row) => ({
                id: row.threadId,
                childCount: row.childCount,
                collapsed: row.collapsed,
            })),
            [
                { id: "t-main-1", childCount: 3, collapsed: false },
                { id: "t-sub-1", childCount: 1, collapsed: false },
                { id: "t-grand-1", childCount: 0, collapsed: false },
                { id: "t-sub-2", childCount: 0, collapsed: false },
                { id: "t-main-2", childCount: 0, collapsed: false },
            ],
        );

        // Collapsing t-main-1 hides sub-1, grand-1, and sub-2 while keeping t-main-2 visible.
        const collapsedMainThreads = getSelectableThreadRows(
            buildTreeRows(state, new Set(["t-main-1"])),
        );
        assert.deepEqual(
            collapsedMainThreads.map((row) => ({
                id: row.threadId,
                childCount: row.childCount,
                collapsed: row.collapsed,
            })),
            [
                { id: "t-main-1", childCount: 3, collapsed: true },
                { id: "t-main-2", childCount: 0, collapsed: false },
            ],
        );

        // Collapsing an intermediate subagent hides only its subtree.
        const collapsedSubThreads = getSelectableThreadRows(
            buildTreeRows(state, new Set(["t-sub-1"])),
        );
        assert.deepEqual(
            collapsedSubThreads.map((row) => ({
                id: row.threadId,
                childCount: row.childCount,
                collapsed: row.collapsed,
            })),
            [
                { id: "t-main-1", childCount: 3, collapsed: false },
                { id: "t-sub-1", childCount: 1, collapsed: true },
                { id: "t-sub-2", childCount: 0, collapsed: false },
                { id: "t-main-2", childCount: 0, collapsed: false },
            ],
        );
    });
});

describe("formatStepLine", () => {
    const base = {
        threadId: "t-1",
        turnId: "turn-1",
        seq: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
    };

    it("formats all StepItem kinds into structured terminal lines", () => {
        const items: StepItem[] = [
            {
                ...base,
                id: "s-user",
                kind: "user_message",
                text: "Implement harness TUI",
                attachments: [{ name: "spec.md" }],
            },
            {
                ...base,
                id: "s-assistant",
                kind: "assistant_message",
                text: "Working on it",
                streaming: true,
            },
            {
                ...base,
                id: "s-thinking",
                kind: "thinking",
                text: "Checking contracts and state projection",
                streaming: false,
            },
            {
                ...base,
                id: "s-tool",
                kind: "tool_call",
                callId: "c-1",
                toolName: "ds_bash_run",
                source: "bridge",
                input: { command: "pnpm test" },
                status: "completed",
                output: "12 tests passed",
                durationMs: 420,
            },
            {
                ...base,
                id: "s-agent",
                kind: "agent_event",
                targetPath: "/a7k2m9/main/codex-review",
                eventKind: "spawned",
                summary: "Reviewing diff",
            },
            {
                ...base,
                id: "s-diff",
                kind: "diff_summary",
                files: [
                    { path: "src/App.tsx", additions: 40, deletions: 5 },
                    { path: "src/ViewModel.ts", additions: 20, deletions: 2 },
                ],
                checkpointRef: "refs/harness/checkpoints/t-1/turn-1",
            },
            {
                ...base,
                id: "s-approval",
                kind: "approval",
                approvalId: "apr-1",
                source: "driver",
                toolName: "bash",
                summary: "Run rm -rf dist",
                status: "pending",
            },
            {
                ...base,
                id: "s-notice",
                kind: "system_notice",
                level: "warning",
                text: "Reconnecting to daemon",
            },
        ];

        const formatted = items.map((item) => formatStepLine(item));

        assert.equal(formatted[0].tone, "accent");
        assert.match(formatted[0].line, /^> \[user\] \(1 attachment\) Implement harness TUI$/);

        assert.equal(formatted[1].tone, "default");
        assert.match(formatted[1].line, /^< \[assistant…\] Working on it$/);

        assert.equal(formatted[2].tone, "muted");
        assert.match(formatted[2].line, /^~ \[thinking\] Checking contracts and state projection$/);

        assert.equal(formatted[3].tone, "success");
        assert.match(
            formatted[3].line,
            /^\* \[tool:bridge:completed\] ds_bash_run \(420ms\) — 12 tests passed$/,
        );

        assert.equal(formatted[4].tone, "accent");
        assert.match(
            formatted[4].line,
            /^@ \[agent:spawned\] \/a7k2m9\/main\/codex-review — Reviewing diff$/,
        );

        assert.equal(formatted[5].tone, "accent");
        assert.match(
            formatted[5].line,
            /^± \[diff\] 2 files \(\+60 -7\) \[refs\/harness\/checkpoints\/t-1\/turn-1\]: src\/App\.tsx, src\/ViewModel\.ts$/,
        );

        assert.equal(formatted[6].tone, "warning");
        assert.match(formatted[6].line, /^! \[approval:pending\] driver:bash — Run rm -rf dist$/);

        assert.equal(formatted[7].tone, "warning");
        assert.match(formatted[7].line, /^# \[notice:warning\] Reconnecting to daemon$/);
    });

    it("highlights failed tool calls and resolved approvals with appropriate tones", () => {
        const failedTool = formatStepLine({
            ...base,
            id: "s-tool-fail",
            kind: "tool_call",
            callId: "c-2",
            toolName: "ds_file_edit",
            source: "bridge",
            input: {},
            status: "failed",
            error: "Permission denied",
        });
        assert.equal(failedTool.tone, "error");
        assert.match(failedTool.line, /Permission denied/);

        const approved = formatStepLine({
            ...base,
            id: "s-apr-ok",
            kind: "approval",
            approvalId: "apr-2",
            source: "bridge",
            toolName: "ds_bash_run",
            summary: "Run tests",
            status: "approved",
            decision: "approve",
        });
        assert.equal(approved.tone, "success");
        assert.match(approved.line, /\(approve\)/);
    });
});

describe("resolveKeyAction", () => {
    function buildFixtureState(): HarnessClientState {
        const project = makeProject("p-1", "Workspace");
        const t1 = makeThread({
            id: "t-1",
            sid: "a7k2m9",
            projectId: "p-1",
            path: "/a7k2m9/main",
            runState: "running",
            createdAt: "2026-01-01T00:00:01.000Z",
        });
        const t2 = makeThread({
            id: "t-2",
            sid: "a7k2m9",
            projectId: "p-1",
            path: "/a7k2m9/main/sub",
            parentThreadId: "t-1",
            runState: "idle",
            createdAt: "2026-01-01T00:00:02.000Z",
        });
        const aprEarly = makeApproval({
            id: "apr-1",
            threadId: "t-1",
            threadPath: "/a7k2m9/main",
            toolName: "ds_bash_run",
            createdAt: "2026-01-01T00:01:00.000Z",
        });
        const aprLate = makeApproval({
            id: "apr-2",
            threadId: "t-1",
            threadPath: "/a7k2m9/main",
            toolName: "ds_file_edit",
            createdAt: "2026-01-01T00:02:00.000Z",
        });
        return makeState({
            activeThreadId: "t-1",
            projects: { [project.id]: project },
            threads: { [t1.id]: t1, [t2.id]: t2 },
            pendingApprovals: {
                [aprLate.id]: aprLate,
                [aprEarly.id]: aprEarly,
            },
        });
    }

    it("navigates thread tree with j/k and Up/Down in browse mode and clamps at boundaries", () => {
        const client = buildFixtureState();
        const threads = getSelectableThreadRows(buildTreeRows(client));
        assert.deepEqual(
            threads.map((t) => t.threadId),
            ["t-1", "t-2"],
        );

        assert.deepEqual(
            resolveKeyAction({ input: "j" }, "browse", { client, detailTab: "transcript" }),
            { type: "select_thread", threadId: "t-2" },
        );
        assert.deepEqual(
            resolveKeyAction({ downArrow: true }, "browse", { client, detailTab: "transcript" }),
            { type: "select_thread", threadId: "t-2" },
        );
        // At top boundary, moving up is a noop.
        assert.deepEqual(
            resolveKeyAction({ input: "k" }, "browse", { client, detailTab: "transcript" }),
            { type: "noop" },
        );

        const onSecond = { ...client, activeThreadId: "t-2" };
        assert.deepEqual(
            resolveKeyAction({ upArrow: true }, "browse", {
                client: onSecond,
                detailTab: "transcript",
            }),
            { type: "select_thread", threadId: "t-1" },
        );
        // At bottom boundary, moving down is a noop.
        assert.deepEqual(
            resolveKeyAction({ input: "j" }, "browse", {
                client: onSecond,
                detailTab: "transcript",
            }),
            { type: "noop" },
        );
    });

    it("transitions between browse and compose modes and isolates browse shortcuts while composing", () => {
        const client = buildFixtureState();
        assert.deepEqual(
            resolveKeyAction({ input: "i" }, "browse", { client, detailTab: "transcript" }),
            { type: "set_mode", mode: "compose" },
        );
        assert.deepEqual(
            resolveKeyAction({ return: true }, "browse", { client, detailTab: "transcript" }),
            { type: "set_mode", mode: "compose" },
        );
        assert.deepEqual(
            resolveKeyAction({ escape: true }, "compose", { client, detailTab: "transcript" }),
            { type: "set_mode", mode: "browse" },
        );
        // Browse keys must be noop in compose mode.
        for (const key of [{ input: "q" }, { input: "a" }, { input: "x" }, { input: "j" }]) {
            assert.deepEqual(
                resolveKeyAction(key, "compose", { client, detailTab: "transcript" }),
                { type: "noop" },
            );
        }
        // Ctrl+C quits from either mode.
        for (const mode of ["browse", "compose"] as readonly TuiMode[]) {
            assert.deepEqual(
                resolveKeyAction({ ctrl: true, input: "c" }, mode, {
                    client,
                    detailTab: "transcript",
                }),
                { type: "quit" },
            );
        }
    });

    it("approves, approves for session, or denies top pending approval for active thread only", () => {
        const client = buildFixtureState();
        assert.deepEqual(
            resolveKeyAction({ input: "a" }, "browse", { client, detailTab: "transcript" }),
            { type: "resolve_approval", approvalId: "apr-1", decision: "approve" },
        );
        assert.deepEqual(
            resolveKeyAction({ input: "s" }, "browse", { client, detailTab: "transcript" }),
            { type: "resolve_approval", approvalId: "apr-1", decision: "approve_session" },
        );
        assert.deepEqual(
            resolveKeyAction({ input: "d" }, "browse", { client, detailTab: "transcript" }),
            { type: "resolve_approval", approvalId: "apr-1", decision: "deny" },
        );
        assert.deepEqual(APPROVAL_DECISION_PAST_TENSE, {
            approve: "approved",
            approve_session: "approved for session",
            approve_rule: "approved with rule",
            approve_project_rule: "approved with project rule",
            deny: "denied",
        });

        // Active thread t-2 has no pending approvals -> noop.
        const onT2 = { ...client, activeThreadId: "t-2" };
        assert.deepEqual(
            resolveKeyAction({ input: "a" }, "browse", { client: onT2, detailTab: "transcript" }),
            { type: "noop" },
        );
        assert.deepEqual(
            resolveKeyAction({ input: "s" }, "browse", { client: onT2, detailTab: "transcript" }),
            { type: "noop" },
        );
        // Without suggestedRule on top approval, [r] is a noop.
        assert.deepEqual(
            resolveKeyAction({ input: "r" }, "browse", { client, detailTab: "transcript" }),
            { type: "noop" },
        );
    });

    it("resolves pending approval with approve_rule on [r] when suggestedRule is present", () => {
        const project = makeProject("p-1", "Workspace");
        const mainThread = makeThread({
            id: "t-1",
            sid: "a7k2m9",
            projectId: "p-1",
            path: "/a7k2m9/main",
            approvalProfile: "supervised",
            runState: "waiting_approval",
        });
        const approvalWithRule = makeApproval({
            id: "apr-rule",
            threadId: "t-1",
            threadPath: "/a7k2m9/main",
            toolName: "ds_bash_run",
            input: { command: "pnpm test" },
            suggestedRule: {
                toolName: "ds_bash_run",
                pattern: "pnpm *",
                label: "Allow `pnpm *` commands",
            },
        });
        const client = makeState({
            activeThreadId: "t-1",
            projects: { [project.id]: project },
            threads: { [mainThread.id]: mainThread },
            pendingApprovals: { [approvalWithRule.id]: approvalWithRule },
        });

        assert.deepEqual(
            resolveKeyAction({ input: "r" }, "browse", { client, detailTab: "transcript" }),
            {
                type: "resolve_approval",
                approvalId: "apr-rule",
                decision: "approve_rule",
                rulePattern: "pnpm *",
                ruleLabel: "Allow `pnpm *` commands",
            },
        );

        // Compose mode ignores [r].
        assert.deepEqual(
            resolveKeyAction({ input: "r" }, "compose", { client, detailTab: "transcript" }),
            { type: "noop" },
        );
    });

    it("supports Space, h, and l to collapse/expand subagent trees and skips hidden rows during navigation", () => {
        const project = makeProject("p-1", "Workspace");
        const main1 = makeThread({
            id: "t-1",
            sid: "a7k2m9",
            projectId: "p-1",
            path: "/a7k2m9/main",
            createdAt: "2026-01-01T00:00:01.000Z",
        });
        const sub1 = makeThread({
            id: "t-2",
            sid: "a7k2m9",
            projectId: "p-1",
            path: "/a7k2m9/main/sub",
            parentThreadId: "t-1",
            createdAt: "2026-01-01T00:00:02.000Z",
        });
        const main2 = makeThread({
            id: "t-3",
            sid: "b3x9q1",
            projectId: "p-1",
            path: "/b3x9q1/main",
            createdAt: "2026-01-01T00:00:03.000Z",
        });
        const client = makeState({
            activeThreadId: "t-1",
            projects: { [project.id]: project },
            threads: { [main1.id]: main1, [sub1.id]: sub1, [main2.id]: main2 },
        });

        // Expanded main1: Space & h collapse, l is noop.
        assert.deepEqual(
            resolveKeyAction({ input: " " }, "browse", { client, detailTab: "transcript" }),
            { type: "set_thread_collapsed", threadId: "t-1", collapsed: true },
        );
        assert.deepEqual(
            resolveKeyAction({ input: "h" }, "browse", { client, detailTab: "transcript" }),
            { type: "set_thread_collapsed", threadId: "t-1", collapsed: true },
        );
        assert.deepEqual(
            resolveKeyAction({ input: "l" }, "browse", { client, detailTab: "transcript" }),
            { type: "noop" },
        );

        // Collapsed main1: Space & l expand, h is noop, j skips hidden sub1 directly to main2.
        const collapsed = new Set(["t-1"]);
        assert.deepEqual(
            resolveKeyAction({ input: " " }, "browse", {
                client,
                detailTab: "transcript",
                collapsedThreadIds: collapsed,
            }),
            { type: "set_thread_collapsed", threadId: "t-1", collapsed: false },
        );
        assert.deepEqual(
            resolveKeyAction({ input: "l" }, "browse", {
                client,
                detailTab: "transcript",
                collapsedThreadIds: collapsed,
            }),
            { type: "set_thread_collapsed", threadId: "t-1", collapsed: false },
        );
        assert.deepEqual(
            resolveKeyAction({ input: "h" }, "browse", {
                client,
                detailTab: "transcript",
                collapsedThreadIds: collapsed,
            }),
            { type: "noop" },
        );
        assert.deepEqual(
            resolveKeyAction({ input: "j" }, "browse", {
                client,
                detailTab: "transcript",
                collapsedThreadIds: collapsed,
            }),
            { type: "select_thread", threadId: "t-3" },
        );

        // Leaf thread t-3: Space/h/l are all noop.
        const onLeaf = { ...client, activeThreadId: "t-3" };
        for (const input of [" ", "h", "l"]) {
            assert.deepEqual(
                resolveKeyAction({ input }, "browse", { client: onLeaf, detailTab: "transcript" }),
                { type: "noop" },
            );
        }
    });

    it("blocks entering compose mode on terminated and archived threads", () => {
        const project = makeProject("p-1", "Workspace");
        const terminated = makeThread({
            id: "t-term",
            sid: "a7k2m9",
            projectId: "p-1",
            path: "/a7k2m9/main",
            lifecycle: "terminated",
            runState: "completed",
        });
        const archived = makeThread({
            id: "t-arch",
            sid: "a7k2m9",
            projectId: "p-1",
            path: "/a7k2m9/main/old",
            lifecycle: "archived",
            runState: "completed",
        });
        const clientTerm = makeState({
            activeThreadId: "t-term",
            projects: { [project.id]: project },
            threads: { [terminated.id]: terminated, [archived.id]: archived },
        });

        assert.deepEqual(
            resolveKeyAction({ input: "i" }, "browse", {
                client: clientTerm,
                detailTab: "transcript",
            }),
            { type: "notify", message: "Thread is terminated (read-only)." },
        );
        assert.deepEqual(
            resolveKeyAction({ return: true }, "browse", {
                client: clientTerm,
                detailTab: "transcript",
            }),
            { type: "notify", message: "Thread is terminated (read-only)." },
        );

        const clientArch = { ...clientTerm, activeThreadId: "t-arch" };
        assert.deepEqual(
            resolveKeyAction({ input: "i" }, "browse", {
                client: clientArch,
                detailTab: "transcript",
            }),
            { type: "notify", message: "Thread is archived (read-only)." },
        );
    });

    it("maps PgUp/PgDn and Ctrl+U/Ctrl+D to detail scroll actions in browse mode", () => {
        const client = buildFixtureState();
        assert.deepEqual(
            resolveKeyAction({ pageUp: true }, "browse", { client, detailTab: "transcript" }),
            { type: "scroll_detail", direction: "up" },
        );
        assert.deepEqual(
            resolveKeyAction({ pageDown: true }, "browse", { client, detailTab: "transcript" }),
            { type: "scroll_detail", direction: "down" },
        );
        assert.deepEqual(
            resolveKeyAction({ ctrl: true, input: "u" }, "browse", {
                client,
                detailTab: "diff",
            }),
            { type: "scroll_detail", direction: "up" },
        );
        assert.deepEqual(
            resolveKeyAction({ ctrl: true, input: "d" }, "browse", {
                client,
                detailTab: "diff",
            }),
            { type: "scroll_detail", direction: "down" },
        );
    });

    it("aborts active running thread with x and ignores idle threads", () => {
        const client = buildFixtureState();
        assert.deepEqual(
            resolveKeyAction({ input: "x" }, "browse", { client, detailTab: "transcript" }),
            { type: "abort_thread", threadId: "t-1" },
        );

        const onIdle = { ...client, activeThreadId: "t-2" };
        assert.deepEqual(
            resolveKeyAction({ input: "x" }, "browse", { client: onIdle, detailTab: "transcript" }),
            { type: "noop" },
        );
    });

    it("cycles detail tabs with Tab and Shift+Tab and quits with q in browse mode", () => {
        const client = buildFixtureState();
        let tab: DetailTab = "transcript";
        const visited: DetailTab[] = [];
        for (let i = 0; i < 4; i += 1) {
            const action = resolveKeyAction({ tab: true }, "browse", { client, detailTab: tab });
            assert.equal(action.type, "set_detail_tab");
            if (action.type === "set_detail_tab") {
                tab = action.tab;
                visited.push(tab);
            }
        }
        assert.deepEqual(visited, ["approvals", "memory", "diff", "transcript"]);

        const reverseAction = resolveKeyAction({ tab: true, shift: true }, "browse", {
            client,
            detailTab: "transcript",
        });
        assert.deepEqual(reverseAction, { type: "set_detail_tab", tab: "diff" });

        assert.deepEqual(
            resolveKeyAction({ input: "q" }, "browse", { client, detailTab: "transcript" }),
            { type: "quit" },
        );
    });
});

describe("NodeSocketAdapter auth headers and CLI args", () => {
    it("builds Authorization and x-devshell-gateway-token headers without clobbering overrides", () => {
        assert.deepEqual(buildAuthHeaders({ token: "secret-1" }), {
            Authorization: "Bearer secret-1",
            "x-devshell-gateway-token": "secret-1",
        });
        assert.deepEqual(
            buildAuthHeaders({
                token: "bearer-1",
                gatewayToken: "gw-2",
                headers: { "X-Custom": "yes" },
            }),
            {
                "X-Custom": "yes",
                Authorization: "Bearer bearer-1",
                "x-devshell-gateway-token": "gw-2",
            },
        );
    });

    it("parses CLI flags and falls back to environment variables", () => {
        assert.deepEqual(parseCliArgs([], {}), {
            url: DEFAULT_HARNESS_URL,
            token: undefined,
            thread: undefined,
            help: false,
        });
        assert.deepEqual(
            parseCliArgs(
                ["--url", "http://127.0.0.1:19999", "--token=tok123", "--thread", "/a7k2m9/main"],
                {},
            ),
            {
                url: "http://127.0.0.1:19999",
                token: "tok123",
                thread: "/a7k2m9/main",
                help: false,
            },
        );
        assert.deepEqual(
            parseCliArgs([], {
                DEVSHELL_HARNESS_URL: "http://127.0.0.1:18080",
                DEVSHELL_HARNESS_TOKEN: "env-token",
            }),
            {
                url: "http://127.0.0.1:18080",
                token: "env-token",
                thread: undefined,
                help: false,
            },
        );
    });

    it("discovers live runtime.json and falls back cleanly on missing or stale PID", () => {
        const tempDir = mkdtempSync(join(tmpdir(), "harness-tui-runtime-"));
        try {
            // Missing runtime.json -> undefined
            assert.equal(discoverLocalRuntime(tempDir), undefined);
            assert.deepEqual(resolveCliConnection([], { DEVSHELL_HARNESS_DATA_DIR: tempDir }), {
                ok: false,
                error: NO_RUNNING_DAEMON_MESSAGE,
            });

            // Live PID runtime.json with explicit wsUrl and token
            writeFileSync(
                join(tempDir, "runtime.json"),
                JSON.stringify({
                    pid: process.pid,
                    url: "http://127.0.0.1:4588",
                    wsUrl: "ws://127.0.0.1:4588/ws",
                    token: "tok-live",
                }),
                "utf8",
            );
            assert.deepEqual(discoverLocalRuntime(tempDir), {
                url: "http://127.0.0.1:4588",
                wsUrl: "ws://127.0.0.1:4588/ws",
                token: "tok-live",
            });
            // Auto-discovery via DEVSHELL_HARNESS_DATA_DIR with zero CLI args
            assert.deepEqual(
                discoverLocalRuntime(undefined, { DEVSHELL_HARNESS_DATA_DIR: tempDir }),
                {
                    url: "http://127.0.0.1:4588",
                    wsUrl: "ws://127.0.0.1:4588/ws",
                    token: "tok-live",
                },
            );
            assert.deepEqual(resolveCliConnection([], { DEVSHELL_HARNESS_DATA_DIR: tempDir }), {
                ok: true,
                discovered: true,
                options: {
                    url: "http://127.0.0.1:4588",
                    token: "tok-live",
                    thread: undefined,
                    help: false,
                },
            });

            // Explicit --url bypasses runtime.json auto-discovery
            assert.deepEqual(
                resolveCliConnection(["--url", "http://127.0.0.1:19000"], {
                    DEVSHELL_HARNESS_DATA_DIR: tempDir,
                }),
                {
                    ok: true,
                    discovered: false,
                    options: {
                        url: "http://127.0.0.1:19000",
                        token: undefined,
                        thread: undefined,
                        help: false,
                    },
                },
            );

            // Live PID with gatewayToken fallback and derived wsUrl
            writeFileSync(
                join(tempDir, "runtime.json"),
                JSON.stringify({
                    pid: process.pid,
                    url: "http://127.0.0.1:5000",
                    gatewayToken: "gw-live",
                }),
                "utf8",
            );
            assert.deepEqual(discoverLocalRuntime(tempDir), {
                url: "http://127.0.0.1:5000",
                wsUrl: "ws://127.0.0.1:5000/ws",
                token: "gw-live",
            });

            // Stale / non-existent PID -> undefined
            writeFileSync(
                join(tempDir, "runtime.json"),
                JSON.stringify({
                    pid: 999_999_999,
                    url: "http://127.0.0.1:4588",
                    wsUrl: "ws://127.0.0.1:4588/ws",
                    token: "tok-stale",
                }),
                "utf8",
            );
            assert.equal(discoverLocalRuntime(tempDir), undefined);
            assert.deepEqual(resolveCliConnection([], { DEVSHELL_HARNESS_DATA_DIR: tempDir }), {
                ok: false,
                error: NO_RUNNING_DAEMON_MESSAGE,
            });

            // Corrupt JSON -> undefined
            writeFileSync(join(tempDir, "runtime.json"), "{not-json", "utf8");
            assert.equal(discoverLocalRuntime(tempDir), undefined);
        } finally {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it("resolves Control extension state dir first in resolveDefaultDataDirs and refreshes token via createDynamicTokenResolver", () => {
        const defaultDirs = resolveDefaultDataDirs({});
        assert.deepEqual(defaultDirs, [
            join(homedir(), ".devshell", "control", "extensions", "state", "harness"),
            join(homedir(), ".devshell", "extensions", "harness"),
            join(homedir(), ".local", "share", "portable-devshell", "extension-data", "harness"),
        ]);

        const customHome = "/tmp/custom-portable-home";
        const customXdg = "/tmp/custom-xdg";
        assert.deepEqual(
            resolveDefaultDataDirs({
                PORTABLE_DEVSHELL_HOME: customHome,
                XDG_DATA_HOME: customXdg,
            }),
            [
                join(resolve(customHome), "control", "extensions", "state", "harness"),
                join(homedir(), ".devshell", "extensions", "harness"),
                join(customXdg, "portable-devshell", "extension-data", "harness"),
            ],
        );

        const tempDir = mkdtempSync(join(tmpdir(), "harness-tui-token-rotate-"));
        try {
            writeFileSync(
                join(tempDir, "runtime.json"),
                JSON.stringify({
                    pid: process.pid,
                    url: "http://127.0.0.1:4588",
                    token: "tok-initial",
                }),
                "utf8",
            );

            const resolved = resolveCliConnection([], { DEVSHELL_HARNESS_DATA_DIR: tempDir });
            assert.equal(resolved.ok, true);
            if (!resolved.ok) return;
            assert.equal(resolved.discovered, true);

            const getToken = createDynamicTokenResolver(
                resolved.options,
                resolved.discovered,
                tempDir,
            );
            assert.ok(getToken !== undefined);
            assert.equal(getToken(), "tok-initial");

            // Daemon restarts and writes a fresh token to runtime.json
            writeFileSync(
                join(tempDir, "runtime.json"),
                JSON.stringify({
                    pid: process.pid,
                    url: "http://127.0.0.1:4588",
                    token: "tok-rotated",
                }),
                "utf8",
            );
            assert.equal(getToken(), "tok-rotated");

            // Non-discovered connections do not create a dynamic token resolver
            assert.equal(createDynamicTokenResolver(resolved.options, false, tempDir), undefined);
        } finally {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it("safely terminates a CONNECTING NodeWebSocketAdapter without crashing on detached error listeners", async () => {
        const server = net.createServer((socket) => {
            // Hold TCP connection open without completing WebSocket upgrade so readyState stays CONNECTING.
            socket.resume();
        });
        await new Promise<void>((resolveListen) => {
            server.listen(0, "127.0.0.1", () => resolveListen());
        });

        const address = server.address();
        assert.ok(address !== null && typeof address !== "string");

        const adapter = new NodeWebSocketAdapter(`ws://127.0.0.1:${address.port}/ws`, {
            handshakeTimeoutMs: 5000,
        });
        assert.equal(adapter.readyState, WebSocket.CONNECTING);

        // Attach and detach external error listener (mirrors ConnectionSupervisor cleanup)
        // before calling close() while CONNECTING.
        const onError = (): void => {};
        adapter.addEventListener("error", onError);
        adapter.removeEventListener("error", onError);

        let closed = false;
        const closedPromise = new Promise<void>((resolveClose) => {
            adapter.addEventListener("close", () => {
                closed = true;
                resolveClose();
            });
        });

        assert.doesNotThrow(() => {
            adapter.close(1000, "client disconnect");
        });

        await closedPromise;
        assert.equal(closed, true);

        await new Promise<void>((resolveServerClose) => {
            server.close(() => resolveServerClose());
        });
    });
});

describe("computeTreeWindow", () => {
    function buildManyRows(count: number) {
        const project = makeProject("p-1", "BigProject");
        const threads: Record<string, ThreadRecord> = {};
        for (let i = 0; i < count; i += 1) {
            const id = `t-${String(i).padStart(2, "0")}`;
            threads[id] = makeThread({
                id,
                sid: `s${String(i).padStart(5, "0")}`,
                projectId: project.id,
                path: `/s${String(i).padStart(5, "0")}/main`,
                createdAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`,
            });
        }
        return buildTreeRows(makeState({ projects: { [project.id]: project }, threads }));
    }

    it("returns all rows with no indicators when rows fit within maxVisibleRows", () => {
        const rows = buildManyRows(3); // 1 project + 3 threads = 4 rows
        const win = computeTreeWindow(rows, "t-01", 6);
        assert.equal(win.rows.length, 4);
        assert.equal(win.startIndex, 0);
        assert.equal(win.hasAbove, false);
        assert.equal(win.hasBelow, false);
    });

    it("anchors cleanly around the active thread near top, middle, and bottom", () => {
        const rows = buildManyRows(10); // 11 total rows (index 0 = project, 1..10 = t-00..t-09)

        const topWin = computeTreeWindow(rows, "t-00", 5);
        assert.equal(topWin.startIndex, 0);
        assert.equal(topWin.rows.length, 5);
        assert.equal(topWin.hasAbove, false);
        assert.equal(topWin.hasBelow, true);
        assert.ok(topWin.rows.some((r) => r.kind === "thread" && r.threadId === "t-00"));

        const midWin = computeTreeWindow(rows, "t-05", 5);
        assert.equal(midWin.rows.length, 5);
        assert.equal(midWin.hasAbove, true);
        assert.equal(midWin.hasBelow, true);
        assert.ok(midWin.rows.some((r) => r.kind === "thread" && r.threadId === "t-05"));

        const botWin = computeTreeWindow(rows, "t-09", 5);
        assert.equal(botWin.startIndex, 6);
        assert.equal(botWin.rows.length, 5);
        assert.equal(botWin.hasAbove, true);
        assert.equal(botWin.hasBelow, false);
        assert.ok(botWin.rows.some((r) => r.kind === "thread" && r.threadId === "t-09"));
    });

    it("handles empty rows and zero budget cleanly", () => {
        assert.deepEqual(computeTreeWindow([], "t-01", 5), {
            rows: [],
            startIndex: 0,
            hasAbove: false,
            hasBelow: false,
        });
        assert.deepEqual(computeTreeWindow(buildManyRows(2), "t-00", 0), {
            rows: [],
            startIndex: 0,
            hasAbove: false,
            hasBelow: false,
        });
    });
});

describe("Unicode width helpers and wrapLinesToWidth", () => {
    it("truncates head safely for ASCII, CJK, and multi-codepoint emoji graphemes", () => {
        assert.equal(truncateHeadToWidth("hello", 10), "hello");
        assert.equal(truncateHeadToWidth("abcdefghij", 6), "…fghij");

        // CJK double-width characters (each 2 cols)
        const cjk = truncateHeadToWidth("你好世界测试", 7);
        assert.equal(cjk, "…界测试");
        assert.ok(stringWidth(cjk) <= 7);

        // Emoji ZWJ cluster + surrogate pair emoji + CJK Ext B
        const emojiInput = "abc👨‍👩‍👧‍👦🚀𠮷";
        const emojiTail = truncateHeadToWidth(emojiInput, 5);
        assert.equal(emojiTail, "…🚀𠮷");
        assert.ok(stringWidth(emojiTail) <= 5);

        const zwjTail = truncateHeadToWidth("hello👨‍👩‍👧‍👦", 5);
        assert.equal(zwjTail, "…lo👨‍👩‍👧‍👦");
        assert.ok(stringWidth(zwjTail) <= 5);

        const zwjTailNarrow = truncateHeadToWidth("hello👨‍👩‍👧‍👦", 4);
        assert.equal(zwjTailNarrow, "…o👨‍👩‍👧‍👦");
        assert.ok(stringWidth(zwjTailNarrow) <= 4);

        // Truncating from right also keeps ZWJ graphemes intact
        const zwjHead = truncateToWidth("👨‍👩‍👧‍👦hello", 4);
        assert.equal(zwjHead, "👨‍👩‍👧‍👦h…");
        assert.ok(stringWidth(zwjHead) <= 4);

        // Grapheme-safe Backspace deletion never splits surrogate pairs or ZWJ sequences
        assert.equal(deleteLastGrapheme("hi👨‍👩‍👧‍👦"), "hi");
        assert.equal(deleteLastGrapheme("a𠮷"), "a");
        assert.equal(deleteLastGrapheme("x"), "");
        assert.equal(deleteLastGrapheme(""), "");
    });

    it("wraps prose, multi-line code blocks, unified diffs, CJK, and emoji within maxWidth", () => {
        assert.deepEqual(wrapLinesToWidth(["hello world from tui"], 11), [
            "hello world",
            "from tui",
        ]);

        const multiLine = wrapLinesToWidth(
            ["first line\n\n@@ -1,2 +1,2 @@\n+const x = 123456;"],
            12,
        );
        assert.equal(multiLine[0], "first line");
        assert.equal(multiLine[1], "");
        for (const line of multiLine) {
            assert.ok(stringWidth(line) <= 12, `Expected "${line}" to fit within 12 cols`);
        }

        const cjkWrapped = wrapLinesToWidth(["你好世界测试"], 5);
        assert.deepEqual(cjkWrapped, ["你好", "世界", "测试"]);
        for (const line of cjkWrapped) {
            assert.ok(stringWidth(line) <= 5);
        }

        const emojiWrapped = wrapLinesToWidth(["👨‍👩‍👧‍👦🎉🚀"], 4);
        assert.deepEqual(emojiWrapped, ["👨‍👩‍👧‍👦🎉", "🚀"]);
    });

    it("computes bottom-anchored and top-anchored detail scroll windows cleanly", () => {
        const lines = ["l0", "l1", "l2", "l3", "l4", "l5"];

        // Bottom-anchored (transcript): offset 0 shows latest lines
        const bottom0 = computeDetailScrollWindow(lines, 3, 0, "bottom");
        assert.deepEqual(bottom0.items, ["l3", "l4", "l5"]);
        assert.equal(bottom0.hasAbove, true);
        assert.equal(bottom0.hasBelow, false);

        const bottom2 = computeDetailScrollWindow(lines, 3, 2, "bottom");
        assert.deepEqual(bottom2.items, ["l1", "l2", "l3"]);
        assert.equal(bottom2.hasAbove, true);
        assert.equal(bottom2.hasBelow, true);

        // Top-anchored (diff/memory): offset 0 shows earliest lines
        const top0 = computeDetailScrollWindow(lines, 3, 0, "top");
        assert.deepEqual(top0.items, ["l0", "l1", "l2"]);
        assert.equal(top0.hasAbove, false);
        assert.equal(top0.hasBelow, true);

        const topClamped = computeDetailScrollWindow(lines, 3, 99, "top");
        assert.deepEqual(topClamped.items, ["l3", "l4", "l5"]);
        assert.equal(topClamped.clampedOffset, 3);
    });

    it("formats approval input previews and omits empty objects", () => {
        assert.equal(formatApprovalInputPreview(undefined), "");
        assert.equal(formatApprovalInputPreview({}), "");
        assert.equal(
            formatApprovalInputPreview({ command: "pnpm test" }),
            '{"command":"pnpm test"}',
        );
    });
});

function makeDriverEntry(
    id: string,
    overrides?: {
        readonly name?: string;
        readonly driver?: DriverStatusEntry["config"]["driver"];
        readonly disableBuiltinTools?: boolean;
        readonly steer?: boolean;
        readonly enabled?: boolean;
        readonly available?: boolean;
        readonly defaultExecutionMode?: DriverStatusEntry["config"]["defaultExecutionMode"];
        readonly defaultApprovalProfile?: DriverStatusEntry["config"]["defaultApprovalProfile"];
    },
): DriverStatusEntry {
    return {
        config: {
            id,
            name: overrides?.name ?? id,
            driver: overrides?.driver ?? "native",
            enabled: overrides?.enabled ?? true,
            ...(overrides?.defaultExecutionMode !== undefined
                ? { defaultExecutionMode: overrides.defaultExecutionMode }
                : {}),
            ...(overrides?.defaultApprovalProfile !== undefined
                ? { defaultApprovalProfile: overrides.defaultApprovalProfile }
                : {}),
        },
        capabilities: {
            streaming: true,
            thinking: true,
            resume: true,
            steer: overrides?.steer ?? true,
            followUp: true,
            fork: true,
            rollbackConversation: true,
            approvalInterception: true,
            mcpInjection: true,
            disableBuiltinTools: overrides?.disableBuiltinTools ?? true,
            modelSelection: true,
        },
        available: overrides?.available ?? true,
    };
}

function makeBotEntry(
    id: string,
    name: string,
    kind: BotStatusEntry["config"]["kind"],
    connected: boolean,
    status: BotStatusEntry["status"] = connected ? "running" : "stopped",
): BotStatusEntry {
    return {
        config: {
            id,
            name,
            kind,
            enabled: connected || status === "running",
            eventSubscriptions: ["turn.completed"],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        },
        status,
        connected,
    };
}

describe("3-tier ExecutionMode formatting, parsing, and cycling", () => {
    it("formats compact and long labels for all 3 ExecutionMode tiers", () => {
        assert.deepEqual(EXECUTION_MODES, ["local-hybrid", "devshell-strict", "devshell-disabled"]);
        assert.equal(formatExecutionModeLabel("local-hybrid"), "Hybrid");
        assert.equal(formatExecutionModeLabel("local-hybrid", "long"), "Hybrid");
        assert.equal(formatExecutionModeLabel("devshell-strict"), "Strict");
        assert.equal(formatExecutionModeLabel("devshell-strict", "long"), "Full DevShell");
        assert.equal(formatExecutionModeLabel("devshell-disabled"), "Off");
        assert.equal(formatExecutionModeLabel("devshell-disabled", "long"), "No DevShell");
    });

    it("parses canonical and friendly ExecutionMode inputs", () => {
        assert.equal(parseExecutionModeInput("hybrid"), "local-hybrid");
        assert.equal(parseExecutionModeInput("local-hybrid"), "local-hybrid");
        assert.equal(parseExecutionModeInput("strict"), "devshell-strict");
        assert.equal(parseExecutionModeInput("full-devshell"), "devshell-strict");
        assert.equal(parseExecutionModeInput("devshell-strict"), "devshell-strict");
        assert.equal(parseExecutionModeInput("off"), "devshell-disabled");
        assert.equal(parseExecutionModeInput("no-devshell"), "devshell-disabled");
        assert.equal(parseExecutionModeInput("devshell-disabled"), "devshell-disabled");
        assert.equal(parseExecutionModeInput("invalid"), undefined);
    });

    it("cycles cleanly through all 3 modes and skips devshell-strict only when !driver.capabilities.disableBuiltinTools", () => {
        const strictDriver = makeDriverEntry("drv-claude", {
            driver: "claude",
            disableBuiltinTools: true,
        });
        const nonStrictDriver = makeDriverEntry("drv-acp", {
            driver: "acp",
            disableBuiltinTools: false,
        });

        assert.deepEqual(getAvailableExecutionModes(strictDriver), [
            "local-hybrid",
            "devshell-strict",
            "devshell-disabled",
        ]);
        assert.deepEqual(getAvailableExecutionModes(undefined), [
            "local-hybrid",
            "devshell-strict",
            "devshell-disabled",
        ]);
        assert.deepEqual(getAvailableExecutionModes(nonStrictDriver), [
            "local-hybrid",
            "devshell-disabled",
        ]);

        // Full 3-tier cycle when disableBuiltinTools is true
        assert.equal(cycleExecutionMode("local-hybrid", strictDriver), "devshell-strict");
        assert.equal(cycleExecutionMode("devshell-strict", strictDriver), "devshell-disabled");
        assert.equal(cycleExecutionMode("devshell-disabled", strictDriver), "local-hybrid");

        // 2-tier cycle skipping devshell-strict when disableBuiltinTools is false
        assert.equal(cycleExecutionMode("local-hybrid", nonStrictDriver), "devshell-disabled");
        assert.equal(cycleExecutionMode("devshell-disabled", nonStrictDriver), "local-hybrid");
        assert.equal(cycleExecutionMode("devshell-strict", nonStrictDriver), "devshell-disabled");
    });

    it("handles browse-mode [m] key to cycle executionMode respecting driver capabilities and read-only threads", () => {
        const project = makeProject("p-1", "Workspace");
        const strictDriver = makeDriverEntry("drv-strict", { disableBuiltinTools: true });
        const nonStrictDriver = makeDriverEntry("drv-nonstrict", { disableBuiltinTools: false });

        const tStrict = makeThread({
            id: "t-strict",
            sid: "a1b2c3",
            projectId: "p-1",
            path: "/a1b2c3/main",
            driverInstanceId: "drv-strict",
            executionMode: "local-hybrid",
        });
        const tNonStrict = makeThread({
            id: "t-nonstrict",
            sid: "d4e5f6",
            projectId: "p-1",
            path: "/d4e5f6/main",
            driverInstanceId: "drv-nonstrict",
            executionMode: "local-hybrid",
        });
        const tArchived = makeThread({
            id: "t-archived",
            sid: "g7h8i9",
            projectId: "p-1",
            path: "/g7h8i9/main",
            driverInstanceId: "drv-strict",
            lifecycle: "archived",
            executionMode: "local-hybrid",
        });

        const baseState = makeState({
            projects: { [project.id]: project },
            drivers: [strictDriver, nonStrictDriver],
            threads: {
                [tStrict.id]: tStrict,
                [tNonStrict.id]: tNonStrict,
                [tArchived.id]: tArchived,
            },
        });

        assert.deepEqual(
            resolveKeyAction({ input: "m" }, "browse", {
                client: { ...baseState, activeThreadId: "t-strict" },
                detailTab: "transcript",
            }),
            { type: "set_execution_mode", threadId: "t-strict", executionMode: "devshell-strict" },
        );

        assert.deepEqual(
            resolveKeyAction({ input: "m" }, "browse", {
                client: { ...baseState, activeThreadId: "t-nonstrict" },
                detailTab: "transcript",
            }),
            {
                type: "set_execution_mode",
                threadId: "t-nonstrict",
                executionMode: "devshell-disabled",
            },
        );

        assert.deepEqual(
            resolveKeyAction({ input: "m" }, "browse", {
                client: { ...baseState, activeThreadId: "t-archived" },
                detailTab: "transcript",
            }),
            { type: "notify", message: "Thread is archived (read-only)." },
        );
    });
});

describe("globalSettings defaults, thread creation, and /bots status", () => {
    it("respects state.globalSettings instead of hardcoded workspace-auto/local-hybrid defaults", () => {
        const project = makeProject("p-1", "Workspace");
        const driver = makeDriverEntry("drv-native", { disableBuiltinTools: true });
        const customSettings = {
            ...DEFAULT_GLOBAL_SETTINGS,
            defaultApprovalProfile: "supervised" as const,
            defaultExecutionMode: "devshell-disabled" as const,
            defaultWorktree: true,
            followUpBehavior: "queue" as const,
        };
        const state = makeState({
            projects: { [project.id]: project },
            drivers: [driver],
            globalSettings: customSettings,
        });

        // Displayed defaults when no thread is selected
        assert.equal(resolveEffectiveApprovalProfile(state), "supervised");
        assert.equal(resolveEffectiveExecutionMode(state), "devshell-disabled");

        // New thread defaults inherit globalSettings
        assert.deepEqual(resolveNewThreadDefaults(state), {
            projectId: "p-1",
            driverInstanceId: "drv-native",
            approvalProfile: "supervised",
            executionMode: "devshell-disabled",
            worktree: true,
        });

        // Browse-mode [n] key dispatches create_thread using globalSettings defaults
        assert.deepEqual(
            resolveKeyAction({ input: "n" }, "browse", {
                client: state,
                detailTab: "transcript",
            }),
            {
                type: "create_thread",
                projectId: "p-1",
                driverInstanceId: "drv-native",
                approvalProfile: "supervised",
                executionMode: "devshell-disabled",
                worktree: true,
            },
        );

        // Project overrides take precedence over globalSettings
        const overriddenProject: ProjectRecord = {
            ...project,
            defaultApprovalProfile: "full-auto",
            defaultExecutionMode: "devshell-strict",
            gitWorktreeDefault: false,
        };
        const stateWithOverrides = makeState({
            ...state,
            projects: { [overriddenProject.id]: overriddenProject },
        });
        assert.deepEqual(resolveNewThreadDefaults(stateWithOverrides), {
            projectId: "p-1",
            driverInstanceId: "drv-native",
            approvalProfile: "full-auto",
            executionMode: "devshell-strict",
            worktree: false,
        });

        // If globalSettings requests devshell-strict on a driver without disableBuiltinTools, fall back to local-hybrid
        const nonStrictDriver = makeDriverEntry("drv-acp", {
            driver: "acp",
            disableBuiltinTools: false,
        });
        const strictGlobalOnNonStrict = makeState({
            projects: { [project.id]: project },
            drivers: [nonStrictDriver],
            globalSettings: {
                ...DEFAULT_GLOBAL_SETTINGS,
                defaultExecutionMode: "devshell-strict",
            },
        });
        assert.equal(
            resolveNewThreadDefaults(strictGlobalOnNonStrict).executionMode,
            "local-hybrid",
        );

        // followUpBehavior: "queue" forces followUp even when driver supports steer
        const runningThread = makeThread({
            id: "t-run",
            sid: "a1b2c3",
            projectId: "p-1",
            path: "/a1b2c3/main",
            driverInstanceId: "drv-native",
            runState: "running",
        });
        assert.equal(resolveSendMode(state, runningThread), "followUp");
        assert.equal(
            resolveSendMode(
                { ...state, globalSettings: { ...customSettings, followUpBehavior: "steer" } },
                runningThread,
            ),
            "steer",
        );
    });

    it("formats concise read-only /bots status, handles TUI slash commands, and fits 80-col help lines", () => {
        const project = makeProject("p-1", "Workspace");
        const strictDriver = makeDriverEntry("drv-native", { disableBuiltinTools: true });
        const nonStrictDriver = makeDriverEntry("drv-acp", {
            name: "ACP Agent",
            driver: "acp",
            disableBuiltinTools: false,
        });
        const thread = makeThread({
            id: "t-1",
            sid: "a1b2c3",
            projectId: "p-1",
            path: "/a1b2c3/main",
            driverInstanceId: "drv-native",
            executionMode: "local-hybrid",
        });
        const bots: BotStatusEntry[] = [
            makeBotEntry("bot-1", "TG Ops", "telegram", true, "running"),
            makeBotEntry("bot-2", "Feishu Alert", "feishu", false, "stopped"),
        ];

        assert.equal(countConnectedBots([]), 0);
        assert.equal(formatBotsStatusBadge([]), "");
        assert.equal(formatBotsSummary([]), "No bots configured.");

        assert.equal(countConnectedBots(bots), 1);
        assert.equal(formatBotsStatusBadge(bots), "Bots:1/2");
        assert.equal(
            formatBotsSummary(bots),
            "Bots (1/2 connected): TG Ops[telegram:connected], Feishu Alert[feishu:stopped]",
        );

        const state = makeState({
            activeThreadId: "t-1",
            projects: { [project.id]: project },
            threads: { [thread.id]: thread },
            drivers: [strictDriver, nonStrictDriver],
            bots,
            globalSettings: {
                ...DEFAULT_GLOBAL_SETTINGS,
                defaultApprovalProfile: "plan",
                defaultExecutionMode: "devshell-strict",
                defaultWorktree: true,
            },
        });

        assert.deepEqual(parseTuiSlashCommand("/bots", state), {
            kind: "bots",
            summary:
                "Bots (1/2 connected): TG Ops[telegram:connected], Feishu Alert[feishu:stopped]",
        });

        const helpCmd = parseTuiSlashCommand("/help", state);
        assert.equal(helpCmd?.kind, "help");
        if (helpCmd?.kind === "help") {
            assert.match(helpCmd.summary, /\/bots/);
            assert.match(helpCmd.summary, /Defaults: Strict, plan, wt:on/);
            assert.match(helpCmd.summary, /Bots:1\/2/);
        }
        assert.match(formatTuiHelpSummary(state), /Bots:1\/2/);

        assert.deepEqual(parseTuiSlashCommand("/mode", state), {
            kind: "set_execution_mode",
            threadId: "t-1",
            executionMode: "devshell-strict",
        });
        assert.deepEqual(parseTuiSlashCommand("/mode off", state), {
            kind: "set_execution_mode",
            threadId: "t-1",
            executionMode: "devshell-disabled",
        });

        // Rejects /mode strict when active driver does not support disableBuiltinTools
        const nonStrictThread = { ...thread, driverInstanceId: "drv-acp" };
        const nonStrictState = { ...state, threads: { [nonStrictThread.id]: nonStrictThread } };
        const strictErr = parseTuiSlashCommand("/mode strict", nonStrictState);
        assert.equal(strictErr?.kind, "error");
        if (strictErr?.kind === "error") {
            assert.match(strictErr.message, /does not support Full DevShell/);
        }

        // /new uses state.globalSettings defaults
        assert.deepEqual(parseTuiSlashCommand("/new Sprint planning", state), {
            kind: "create_thread",
            projectId: "p-1",
            driverInstanceId: "drv-native",
            executionMode: "devshell-strict",
            approvalProfile: "plan",
            worktree: true,
            title: "Sprint planning",
        });

        // /compact is now a first-class built-in command
        assert.deepEqual(parseTuiSlashCommand("/compact", state), {
            kind: "compact_thread",
            threadId: "t-1",
        });
        assert.equal(parseTuiSlashCommand("hello world", state), undefined);

        // Compact 80x24 help lines never exceed columns - 4
        assert.ok(stringWidth(formatKeybindingHelpLine("browse", 80)) <= 76);
        assert.ok(stringWidth(formatKeybindingHelpLine("compose", 80)) <= 76);
    });
});

describe("Phase 2 Cockpit ViewModel: unknown slash guard, 0-thread remote projects, telemetry footer, and --inline CLI flag", () => {
    it("blocks unknown slash commands with unknown guard while passing through registered provider/skill commands and paths", () => {
        const project = makeProject("p-1", "Workspace");
        const thread = makeThread({
            id: "t-1",
            sid: "a1b2c3",
            projectId: "p-1",
            path: "/a1b2c3/main",
        });
        const state = makeState({
            activeThreadId: "t-1",
            projects: { [project.id]: project },
            threads: { [thread.id]: thread },
            skills: [
                {
                    name: "/review-pr",
                    description: "Review a pull request",
                    source: "skill",
                },
            ],
            threadDetails: {
                "t-1": {
                    seq: 1,
                    eventLogId: "log-1",
                    turns: [],
                    queuedTurns: [],
                    items: [],
                    diff: [],
                    diffComments: [],
                    permissionRules: [],
                    pendingQuestions: [],
                    triggers: [],
                    channelBindings: [],
                    planSteps: [],
                    availableCommands: [
                        {
                            name: "plan-mode",
                            description: "Provider plan mode",
                            source: "provider",
                        },
                    ],
                },
            },
        });

        // Unknown typo commands MUST NOT fall through to LLM
        assert.equal(isUnknownSlashCommand("/mdoe"), true);
        assert.equal(isUnknownSlashCommand("/foo bar"), true);
        const typoResult = parseTuiSlashCommand("/mdoe", state);
        assert.equal(typoResult?.kind, "unknown");
        if (typoResult?.kind === "unknown") {
            assert.equal(typoResult.command, "/mdoe");
            assert.match(typoResult.message, /Unknown slash command/);
        }

        // Known built-in commands parse cleanly
        assert.equal(BUILTIN_TUI_SLASH_COMMANDS.length >= 16, true);
        assert.deepEqual(parseTuiSlashCommand("/model claude", state), {
            kind: "open_model_picker",
            query: "claude",
        });
        assert.deepEqual(parseTuiSlashCommand("/approval full-auto", state), {
            kind: "set_approval_profile",
            threadId: "t-1",
            approvalProfile: "full-auto",
        });
        assert.equal(parseApprovalProfileInput("workspace-auto"), "workspace-auto");
        assert.deepEqual(parseTuiSlashCommand("/fork experiment", state), {
            kind: "fork_thread",
            threadId: "t-1",
            title: "experiment",
        });
        assert.deepEqual(parseTuiSlashCommand("/diff", state), { kind: "switch_tab", tab: "diff" });
        assert.deepEqual(parseTuiSlashCommand("/approvals", state), {
            kind: "switch_tab",
            tab: "approvals",
        });
        assert.deepEqual(parseTuiSlashCommand("/board", state), {
            kind: "switch_tab",
            tab: "memory",
        });
        assert.deepEqual(parseTuiSlashCommand("/copy", state), { kind: "copy_latest" });
        assert.deepEqual(parseTuiSlashCommand("/mouse on", state), {
            kind: "toggle_mouse",
            enabled: true,
        });
        assert.deepEqual(parseTuiSlashCommand("/quit", state), { kind: "quit" });
        assert.deepEqual(parseTuiSlashCommand("/exit", state), { kind: "quit" });

        // Provider & skill slash commands pass through (return undefined -> sent to agent)
        assert.equal(
            isUnknownSlashCommand(
                "/review-pr 42",
                state.threadDetails["t-1"].availableCommands,
                state.skills,
            ),
            false,
        );
        assert.equal(parseTuiSlashCommand("/review-pr 42", state), undefined);
        assert.equal(parseTuiSlashCommand("/plan-mode", state), undefined);

        // Absolute filesystem paths are not flagged as unknown slash commands
        assert.equal(isUnknownSlashCommand("/usr/local/bin/node"), false);
        assert.equal(parseTuiSlashCommand("/usr/local/bin/node", state), undefined);

        // filterSlashSuggestions merges built-ins + availableCommands + skills
        const merged = filterSlashSuggestions(
            "/",
            state.threadDetails["t-1"].availableCommands,
            state.skills,
        );
        assert.ok(merged.some((s) => s.name === "/model"));
        assert.ok(merged.some((s) => s.name === "/plan-mode" && s.source === "provider"));
        assert.ok(merged.some((s) => s.name === "/review-pr" && s.source === "skill"));

        const filtered = filterSlashSuggestions(
            "/rev",
            state.threadDetails["t-1"].availableCommands,
            state.skills,
        );
        assert.equal(filtered[0]?.name, "/review-pr");
    });

    it("makes 0-thread remote DevShell projects selectable in tree rows with targetLabel and instance", () => {
        const remoteProject: ProjectRecord = {
            id: "proj-gpu",
            name: "gpu-training-worker",
            target: { instance: "ssh-gpu-01", path: "/srv/train" },
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        };
        const localProject = makeProject("proj-local", "api-server", "/workspace/api");
        const localThread = makeThread({
            id: "t-api",
            sid: "a1b2c3",
            projectId: "proj-local",
            path: "/a1b2c3/main",
        });

        const state = makeState({
            activeThreadId: "t-api",
            projects: {
                [remoteProject.id]: remoteProject,
                [localProject.id]: localProject,
            },
            threads: {
                [localThread.id]: localThread,
            },
        });

        const rows = buildTreeRows(state);
        const selectableAll = getSelectableTreeRows(rows);
        assert.equal(selectableAll.length, 3);

        const gpuRow = selectableAll.find(
            (r) => r.kind === "project" && r.projectId === "proj-gpu",
        );
        assert.ok(gpuRow !== undefined && gpuRow.kind === "project");
        if (gpuRow && gpuRow.kind === "project") {
            assert.equal(gpuRow.instance, "ssh-gpu-01");
            assert.equal(gpuRow.targetLabel, "ssh-gpu-01:/srv/train");
            assert.equal(gpuRow.threadCount, 0);
        }

        // computeTreeWindow anchors cleanly on a project row key
        const win = computeTreeWindow(rows, "project:proj-gpu", 2);
        assert.ok(win.rows.some((r) => r.key === "project:proj-gpu"));
    });

    it("formats friendly model labels (never raw ACP) and DeepSeek-style telemetry footers across 80 and 160 cols", () => {
        const acpDriver: DriverStatusEntry = {
            ...makeDriverEntry("drv-acp", { name: "ACP", driver: "acp" }),
            models: [
                {
                    id: "deepseek-r1",
                    label: "DeepSeek R1",
                    contextWindow: 200_000,
                    isDefault: true,
                },
                { id: "claude-sonnet-4", label: "Claude Sonnet 4", contextWindow: 200_000 },
            ],
            quotaSummary: "92% rem",
        };
        const thread = makeThread({
            id: "t-1",
            sid: "a1b2c3",
            projectId: "p-1",
            path: "/a1b2c3/main",
            driverInstanceId: "drv-acp",
            driverKind: "acp",
            model: "claude-sonnet-4",
            reasoningEffort: "high",
            target: { instance: "ssh-gpu-01", path: "/srv/train" },
            latestInputTokens: 14_200,
            latestCachedTokens: 74_550,
            contextWindow: 200_000,
        });

        assert.equal(formatFriendlyModelLabel(thread, acpDriver), "Claude Sonnet 4 (high)");
        const defaultThread = { ...thread, model: undefined, reasoningEffort: undefined };
        assert.equal(formatFriendlyModelLabel(defaultThread, acpDriver), "DeepSeek R1");
        const bareAcpDriver: DriverStatusEntry = makeDriverEntry("drv-bare", {
            name: "ACP",
            driver: "acp",
        });
        assert.equal(formatFriendlyModelLabel(defaultThread, bareAcpDriver), "Agent");

        assert.equal(formatCacheHitRate(thread), "cache 84%");
        const toolStats = {
            directCount: 3,
            searchableCount: 6,
            exposureMode: "deferred" as const,
            devshellEnabled: true,
        };
        assert.equal(formatToolSurfaceSummary(toolStats), "tools 3c/6d");

        const bots: BotStatusEntry[] = [
            makeBotEntry("b1", "TG", "telegram", true, "running"),
            makeBotEntry("b2", "DC", "discord", false, "stopped"),
        ];

        const footer80 = formatTelemetryFooter({
            columns: 80,
            thread,
            driver: acpDriver,
            executionMode: "local-hybrid",
            approvalProfile: "full-auto",
            toolSurfaceStats: toolStats,
            bots,
        });
        assert.ok(stringWidth(footer80) <= 78, `80-col footer overflowed: "${footer80}"`);
        assert.match(footer80, /ctx 14\.2k\/200\.0k \(7%\)/);
        assert.match(footer80, /cache 84%/);
        assert.match(footer80, /Hybrid/);
        assert.match(footer80, /full-auto/);

        const footer160 = formatTelemetryFooter({
            columns: 160,
            thread,
            driver: acpDriver,
            executionMode: "devshell-strict",
            approvalProfile: "workspace-auto",
            toolSurfaceStats: toolStats,
            bots,
            mouseEnabled: true,
        });
        assert.ok(stringWidth(footer160) <= 158, `160-col footer overflowed: "${footer160}"`);
        assert.match(footer160, /Full DevShell/);
        assert.match(footer160, /\[ssh-gpu-01\]/);
        assert.match(footer160, /tools 3c\/6d/);
        assert.match(footer160, /Bots 1\/2/);
        assert.match(footer160, /mouse/);

        // Model picker sorts active & favorite first
        const stateWithFavs = makeState({
            activeThreadId: "t-1",
            threads: { "t-1": thread },
            drivers: [acpDriver],
            favoriteModels: [{ driverInstanceId: "drv-acp", model: "deepseek-r1" }],
        });
        const pickerOpts = getModelPickerOptions(stateWithFavs, thread);
        assert.equal(pickerOpts.length, 2);
        assert.equal(pickerOpts[0].modelId, "claude-sonnet-4");
        assert.equal(pickerOpts[0].isCurrent, true);
        assert.equal(pickerOpts[1].modelId, "deepseek-r1");
        assert.equal(pickerOpts[1].isFavorite, true);
    });

    it("formats collapsed & expanded steps and extracts @file mention context cleanly", () => {
        const toolItem = {
            kind: "tool_call" as const,
            id: "s-1",
            threadId: "t-1",
            turnId: "turn-1",
            seq: 1,
            callId: "c-1",
            toolName: "ds_bash_run",
            source: "bridge" as const,
            input: { command: "pnpm test" },
            status: "completed" as const,
            output: "all 42 tests passed",
            durationMs: 120,
            createdAt: "2026-01-01T00:00:00.000Z",
        };
        const collapsed = formatCollapsedStepSummary(toolItem);
        assert.equal(collapsed, "✓ $ pnpm test (120ms) — all 42 tests passed");

        const genericItem: ToolCallStepItem = {
            ...toolItem,
            id: "s-2",
            toolName: "file_read",
            input: { path: "src/App.tsx" },
            output: "42 lines read",
        };
        assert.equal(
            formatCollapsedStepSummary(genericItem),
            "✓ file_read (120ms) — 42 lines read",
        );

        const expanded = formatExpandedStepLines(toolItem, 60);
        assert.ok(expanded.length >= 4);
        assert.ok(expanded.some((l) => l.includes("args:")));
        assert.ok(expanded.some((l) => l.includes("output:")));

        assert.deepEqual(extractAtMentionContext("check @src/App", 14), {
            query: "src/App",
            startGrapheme: 6,
            endGrapheme: 14,
        });
        assert.equal(extractAtMentionContext("email foo@bar.com", 17), null);
    });

    it("parses --inline CLI flag and documents it in CLI help", () => {
        assert.deepEqual(parseCliArgs(["--inline", "--url", "http://127.0.0.1:17920"], {}), {
            url: "http://127.0.0.1:17920",
            token: undefined,
            thread: undefined,
            inline: true,
            help: false,
        });
        assert.match(formatCliUsage(), /--inline/);
        assert.equal(formatCliHelp, formatCliUsage);
    });

    it("resolves pending questions for active thread and maps composer replies", () => {
        const q1: UserQuestionRecord = {
            id: "q-tui-1",
            threadId: "t-1",
            turnId: "turn-1",
            source: "driver",
            header: "Target",
            prompt: "Choose target environment",
            options: [
                { id: "dev", label: "Dev" },
                { id: "prod", label: "Prod" },
            ],
            allowFreeText: true,
            status: "pending",
            createdAt: "2026-01-01T00:00:01.000Z",
        };
        const qOther: UserQuestionRecord = {
            ...q1,
            id: "q-tui-2",
            threadId: "t-2",
        };

        const state = makeState({
            activeThreadId: "t-1",
            pendingQuestions: [qOther, q1],
        });
        assert.deepEqual(
            getPendingQuestionsForThread(state, "t-1").map((q) => q.id),
            ["q-tui-1"],
        );

        // Numeric option selection
        assert.deepEqual(resolvePendingQuestionComposerInput(q1, "2"), {
            kind: "answer",
            payload: { selectedOptionIds: ["prod"] },
            summary: 'Selected "Prod"…',
        });

        // Custom free-text reply
        assert.deepEqual(resolvePendingQuestionComposerInput(q1, "staging-eu"), {
            kind: "answer",
            payload: { answer: "staging-eu" },
            summary: "Submitting answer…",
        });

        // Explicit /cancel
        assert.deepEqual(resolvePendingQuestionComposerInput(q1, "/cancel"), {
            kind: "answer",
            payload: { cancelled: true },
            summary: "Dismissing question…",
        });

        // Multi-select comma-separated numbers
        const multiQ: UserQuestionRecord = {
            ...q1,
            multiSelect: true,
            allowFreeText: false,
        };
        assert.deepEqual(resolvePendingQuestionComposerInput(multiQ, "1, 2"), {
            kind: "answer",
            payload: { selectedOptionIds: ["dev", "prod"] },
            summary: "Sending 2 selections…",
        });
        assert.equal(resolvePendingQuestionComposerInput(multiQ, "not-a-number").kind, "error");
    });
});

describe("Semantic tool rendering, streaming output tail, plan progress, Bot Sessions, and /triggers", () => {
    function makeToolCall(
        overrides: Partial<ToolCallStepItem> & Pick<ToolCallStepItem, "toolName">,
    ): ToolCallStepItem {
        return {
            kind: "tool_call",
            id: "tc-1",
            threadId: "t-1",
            turnId: "turn-1",
            seq: 1,
            callId: "call-1",
            source: "bridge",
            input: {},
            status: "completed",
            createdAt: "2026-01-01T00:00:00.000Z",
            ...overrides,
        };
    }

    it("renders shell/bash tool calls with $ <command> preview and capped ANSI-safe live streaming tail", () => {
        assert.equal(classifyTuiToolKind("ds_bash_run"), "shell");
        assert.equal(classifyTuiToolKind("mcp__devshell__bash_run"), "shell");
        assert.equal(classifyTuiToolKind("run_command"), "shell");

        const runningShell = makeToolCall({
            toolName: "ds_bash_run",
            input: { command: "pnpm --filter @portable-devshell/harness-tui test" },
            status: "running",
            output: [
                "\u001b[32mline 1\u001b[0m",
                "line 2",
                "loading 10%\rloading 50%\rloading 100%",
                "line 4",
                "line 5 with a very long trailing message that must truncate cleanly",
                "line 6 final",
                "",
            ].join("\n"),
        });

        assert.equal(
            formatCollapsedStepSummary(runningShell),
            "● $ pnpm --filter @portable-devshell/harness-tui test",
        );

        const tailLines = formatToolLiveTailLines(runningShell, 44, 3);
        // 1 omitted indicator + 3 tail lines = 4 capped lines
        assert.equal(tailLines.length, 4);
        assert.equal(tailLines[0], "  │ … (+3 earlier lines)");
        assert.equal(tailLines[1], "  │ line 4");
        assert.ok(tailLines[2].startsWith("  │ line 5"));
        assert.equal(tailLines[3], "  │ line 6 final");
        for (const line of tailLines) {
            assert.ok(stringWidth(line) <= 44, `Tail line overflowed 44 cols: "${line}"`);
            assert.ok(!line.includes("\u001b"), "ANSI escape leaked into tail line");
        }

        // Carriage-return overwrite resolution keeps latest frame when within tail window
        const progressShell = makeToolCall({
            toolName: "bash",
            input: { cmd: "curl -O https://example.com/archive.tgz" },
            status: "running",
            output: "0%\r50%\r\u001b[1m100% done\u001b[0m\n",
        });
        assert.deepEqual(formatToolLiveTailLines(progressShell, 60, 4), ["  │ 100% done"]);

        // Completed/failed shell calls emit no live tail and include exitCode + last output/error
        const failedShell = makeToolCall({
            toolName: "ds_bash_run",
            input: { command: "pnpm build" },
            status: "failed",
            durationMs: 340,
            exitCode: 2,
            output: "compiling...\nerror TS2304: Cannot find name 'foo'\n",
        });
        assert.equal(
            formatCollapsedStepSummary(failedShell),
            "✗ $ pnpm build (340ms, exit 2) — error TS2304: Cannot find name 'foo'",
        );
        assert.deepEqual(formatToolLiveTailLines(failedShell, 80, 4), []);

        // Expanded output caps very large logs cleanly
        const hugeLog = Array.from({ length: 100 }, (_, i) => `row-${i + 1}`).join("\n");
        const expanded = formatExpandedStepLines(
            makeToolCall({
                toolName: "ds_bash_run",
                input: { command: "cat huge.log" },
                output: hugeLog,
            }),
            80,
        );
        assert.ok(expanded.some((l) => l.includes("40 earlier lines omitted")));
        assert.ok(expanded.some((l) => l.includes("row-100")));
    });

    it("renders semantic summaries for event_wait, trigger_*, and channel_* tools", () => {
        const waitRunning = makeToolCall({
            toolName: "mcp__devshell__event_wait",
            status: "running",
            input: {
                match: "any",
                timeoutMs: 120_000,
                events: [
                    { kind: "task", taskId: "build-1", on: "exit" },
                    { kind: "timer", afterMs: 30_000 },
                ],
            },
            output: "[event_wait] waiting (15s elapsed, 0/2 matched)...\n",
        });
        assert.equal(classifyTuiToolKind(waitRunning.toolName), "event_wait");
        assert.equal(
            formatCollapsedStepSummary(waitRunning),
            "● event_wait · waiting for any (task:build-1(exit), timer:30s) [timeout 2m]",
        );
        assert.deepEqual(formatToolLiveTailLines(waitRunning, 80, 3), [
            "  │ [event_wait] waiting (15s elapsed, 0/2 matched)...",
        ]);

        const triggerUpsert = makeToolCall({
            toolName: "trigger_upsert",
            durationMs: 25,
            input: {
                label: "Nightly Digest",
                matchers: [{ kind: "timer", cron: "0 9 * * *" }],
                deliveryMode: "followUp",
                once: true,
            },
        });
        assert.equal(
            formatCollapsedStepSummary(triggerUpsert),
            '✓ trigger_upsert (25ms) · "Nightly Digest" [cron:0 9 * * *, followUp, once]',
        );

        const triggerList = makeToolCall({
            toolName: "ds_trigger_list",
            durationMs: 8,
            output: "2 active triggers",
        });
        assert.equal(
            formatCollapsedStepSummary(triggerList),
            "✓ trigger_list (8ms) · list triggers — 2 active triggers",
        );

        const triggerDelete = makeToolCall({
            toolName: "trigger_delete",
            durationMs: 11,
            input: { triggerId: "trg-99" },
        });
        assert.equal(
            formatCollapsedStepSummary(triggerDelete),
            "✓ trigger_delete (11ms) · delete trigger trg-99",
        );

        const channelSend = makeToolCall({
            toolName: "channel_send",
            durationMs: 95,
            input: {
                channelId: "tg-ops",
                chatId: "-10042",
                text: "Release v1.4.0 deployed cleanly",
            },
        });
        assert.equal(
            formatCollapsedStepSummary(channelSend),
            '✓ channel_send (95ms) · -> tg-ops (-10042): "Release v1.4.0 deployed cleanly"',
        );

        const channelReply = makeToolCall({
            toolName: "channel_reply",
            durationMs: 40,
            input: { text: "Acknowledged, checking logs now." },
        });
        assert.equal(
            formatCollapsedStepSummary(channelReply),
            '✓ channel_reply (40ms) · reply: "Acknowledged, checking logs now."',
        );

        const channelList = makeToolCall({
            toolName: "channel_list",
            durationMs: 6,
            output: "1 bound channel",
        });
        assert.equal(
            formatCollapsedStepSummary(channelList),
            "✓ channel_list (6ms) · list bound channels — 1 bound channel",
        );
    });

    it("formats compact Tasks done/total plan progress badges and work headers", () => {
        const threadSteps: ThreadPlanStep[] = [
            { id: "p1", title: "Inspect codebase", status: "done" },
            { id: "p2", title: "Implement TUI changes", status: "in_progress" },
            { id: "p3", title: "Run verification", status: "pending" },
        ];
        const detailSteps: ThreadPlanStep[] = [
            { id: "p1", title: "Inspect codebase", status: "done" },
            { id: "p2", title: "Implement TUI changes", status: "done" },
            { id: "p3", title: "Run verification", status: "in_progress" },
        ];

        assert.equal(formatPlanProgressBadge([]), "");
        assert.equal(formatPlanProgressBadge(threadSteps), "Tasks 1/3");
        assert.equal(formatPlanProgressLine(threadSteps), "Tasks 1/3 · ▶ Implement TUI changes");

        // threadDetail.planSteps overrides thread.planSteps when non-empty
        const effective = getEffectivePlanSteps(
            { planSteps: threadSteps },
            { planSteps: detailSteps },
        );
        assert.equal(formatPlanProgressBadge(effective), "Tasks 2/3");
        assert.equal(formatPlanProgressLine(effective), "Tasks 2/3 · ▶ Run verification");

        // Fallback to thread.planSteps when detail has none
        const fallback = getEffectivePlanSteps({ planSteps: threadSteps }, { planSteps: [] });
        assert.equal(formatPlanProgressBadge(fallback), "Tasks 1/3");

        // All done & blocked states
        assert.equal(
            formatPlanProgressLine([
                { id: "1", title: "A", status: "done" },
                { id: "2", title: "B", status: "done" },
            ]),
            "Tasks 2/2 · ✓ all done",
        );
        assert.equal(
            formatPlanProgressLine([
                { id: "1", title: "A", status: "done" },
                { id: "2", title: "Waiting on credentials", status: "blocked" },
            ]),
            "Tasks 1/2 · ! blocked: Waiting on credentials",
        );

        // Telemetry footer surfaces Tasks x/y, ch:N, and trg:M within width
        const footer = formatTelemetryFooter({
            columns: 140,
            executionMode: "local-hybrid",
            approvalProfile: "workspace-auto",
            bots: [],
            planSteps: detailSteps,
            channelBindingCount: 2,
            activeTriggerCount: 3,
        });
        assert.ok(stringWidth(footer) <= 138);
        assert.match(footer, /Tasks 2\/3/);
        assert.match(footer, /ch:2/);
        assert.match(footer, /trg:3/);
    });

    it("marks Bot Sessions in sidebar tree rows and powers /triggers and enriched /bots commands", () => {
        const project = makeProject("proj-1", "Ops");
        const normalThread = makeThread({
            id: "t-user",
            sid: "u11111",
            projectId: "proj-1",
            path: "/u11111/main",
            title: "Normal Chat",
            createdAt: "2026-01-01T00:00:01.000Z",
        });
        const botFlagThread = makeThread({
            id: "t-bot-1",
            sid: "b22222",
            projectId: "proj-1",
            path: "/b22222/main",
            title: "Ops Watchdog",
            isBot: true,
            botPersona: { name: "Ops Bot", enabled: true },
            runState: "running",
            createdAt: "2026-01-01T00:00:02.000Z",
        });
        const botOriginThread = makeThread({
            id: "t-bot-2",
            sid: "b33333",
            projectId: "proj-1",
            path: "/b33333/main",
            origin: "bot",
            title: "Alert Relay",
            createdAt: "2026-01-01T00:00:03.000Z",
        });

        const trgCron: TriggerRecord = {
            id: "trg-1",
            threadId: "t-bot-1",
            label: "Health Check",
            enabled: true,
            once: false,
            match: "any",
            matchers: [{ kind: "timer", cron: "*/5 * * * *" }],
            deliveryMode: "followUp",
            contextMode: "shared",
            triggerCount: 4,
            nextFireAt: "2026-01-01T00:05:00.000Z",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        };
        const trgCallback: TriggerRecord = {
            id: "trg-2",
            threadId: "t-bot-1",
            label: "Deploy Hook",
            enabled: false,
            once: true,
            match: "any",
            matchers: [{ kind: "callback", callbackId: "cb-deploy" }],
            deliveryMode: "steer",
            contextMode: "isolated",
            triggerCount: 0,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        };
        const binding1: SessionChannelBinding = {
            id: "bind-1",
            threadId: "t-bot-1",
            channelId: "bot-tg",
            targetChatId: "chat-ops",
            inboundEnabled: true,
            outboundEnabled: true,
            replyMode: "fallback",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        };
        const binding2: SessionChannelBinding = {
            id: "bind-2",
            threadId: "t-bot-2",
            channelId: "bot-feishu",
            label: "Feishu OnCall",
            inboundEnabled: true,
            outboundEnabled: false,
            replyMode: "explicit_only",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        };

        const globalBots: BotStatusEntry[] = [
            makeBotEntry("bot-tg", "TG Ops", "telegram", true, "running"),
            makeBotEntry("bot-feishu", "Feishu Alert", "feishu", false, "stopped"),
        ];

        const state = makeState({
            activeThreadId: "t-bot-1",
            projects: { [project.id]: project },
            threads: {
                [normalThread.id]: normalThread,
                [botFlagThread.id]: botFlagThread,
                [botOriginThread.id]: botOriginThread,
            },
            bots: globalBots,
            triggers: [trgCron, trgCallback],
            channelBindings: [binding1, binding2],
        });

        assert.equal(isBotSessionThread(normalThread), false);
        assert.equal(isBotSessionThread(botFlagThread), true);
        assert.equal(isBotSessionThread(botOriginThread), true);
        assert.deepEqual(
            getBotSessionThreads(state).map((t) => t.id),
            ["t-bot-2", "t-bot-1"],
        );
        assert.equal(getTriggersForThread(state, "t-bot-1").length, 2);
        assert.equal(getChannelBindingsForThread(state, "t-bot-1").length, 1);

        // Tree rows carry bot markers and binding/trigger counts
        const treeThreads = getSelectableThreadRows(buildTreeRows(state));
        const userRow = treeThreads.find((r) => r.threadId === "t-user");
        const bot1Row = treeThreads.find((r) => r.threadId === "t-bot-1");
        const bot2Row = treeThreads.find((r) => r.threadId === "t-bot-2");
        assert.equal(userRow?.isBot, false);
        assert.equal(userRow?.channelBindingCount, 0);
        assert.equal(userRow?.activeTriggerCount, 0);

        assert.equal(bot1Row?.isBot, true);
        assert.equal(bot1Row?.botPersonaName, "Ops Bot");
        assert.equal(bot1Row?.channelBindingCount, 1);
        assert.equal(bot1Row?.activeTriggerCount, 1);

        assert.equal(bot2Row?.isBot, true);
        assert.equal(bot2Row?.channelBindingCount, 1);
        assert.equal(bot2Row?.activeTriggerCount, 0);

        // /triggers is registered, recognized, and formats active triggers + bound channels
        assert.ok(BUILTIN_TUI_SLASH_COMMANDS.some((cmd) => cmd.name === "/triggers"));
        assert.equal(isUnknownSlashCommand("/triggers"), false);
        assert.equal(
            formatEventMatcherSummary({ kind: "timer", cron: "*/5 * * * *" }),
            "cron:*/5 * * * *",
        );

        const triggersCmd = parseTuiSlashCommand("/triggers", state);
        assert.equal(triggersCmd?.kind, "triggers");
        if (triggersCmd?.kind === "triggers") {
            assert.equal(triggersCmd.threadId, "t-bot-1");
            assert.match(triggersCmd.summary, /Triggers \(1\/2 active\)/);
            assert.match(triggersCmd.summary, /Health Check\[cron:\*\/5 \* \* \* \*:on\]/);
            assert.match(triggersCmd.summary, /Deploy Hook\[callback:cb-deploy:off,once\]/);
            assert.match(
                triggersCmd.summary,
                /Channels \(1 bound\): TG Ops\[telegram\]@chat-ops\[in\/out\]/,
            );
        }
        assert.equal(
            formatTriggersSummary(state, "t-user"),
            "No triggers or bound channels for this thread.",
        );

        const triggerPanelLines = formatTriggersPanelLines(state, "t-bot-1");
        assert.ok(triggerPanelLines.some((l) => l.includes("[BOT] /b22222/main (Ops Bot)")));
        assert.ok(triggerPanelLines.some((l) => l.includes("TRIGGERS (1/2 active)")));
        assert.ok(triggerPanelLines.some((l) => l.includes("MOUNTED CHANNELS (1)")));

        // Enriched /bots command shows Bot Sessions (with ch & trg counts) alongside global Channels
        const botsCmd = parseTuiSlashCommand("/bots", state);
        assert.equal(botsCmd?.kind, "bots");
        if (botsCmd?.kind === "bots") {
            assert.match(botsCmd.summary, /Bot Sessions \(2\):/);
            assert.match(botsCmd.summary, /Ops Bot\[ch:1,trg:1\/2\]/);
            assert.match(botsCmd.summary, /Alert Relay\[ch:1,trg:0\]/);
            assert.match(
                botsCmd.summary,
                /Channels \(1\/2 connected\): TG Ops\[telegram:connected\], Feishu Alert\[feishu:stopped\]/,
            );
        }
        assert.equal(
            formatBotsAndSessionsSummary(state),
            botsCmd?.kind === "bots" ? botsCmd.summary : "",
        );

        const botsPanelLines = formatBotsPanelLines(state);
        assert.ok(botsPanelLines.some((l) => l.includes("BOT SESSIONS (2)")));
        assert.ok(
            botsPanelLines.some((l) =>
                l.includes("Ops Bot (/b22222/main) · ch:1 · trg:1/2 [active]"),
            ),
        );
        assert.ok(botsPanelLines.some((l) => l.includes("GLOBAL CHANNELS (1/2 connected)")));

        // /help lists /triggers alongside /bots
        assert.match(formatTuiHelpSummary(state), /\/triggers/);
    });
});
