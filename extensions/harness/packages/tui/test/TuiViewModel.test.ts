import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
    ApprovalRecord,
    ProjectRecord,
    StepItem,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import {
    createInitialHarnessClientState,
    type HarnessClientState,
} from "@portable-devshell/harness-client-runtime";
import {
    buildTreeRows,
    formatStepLine,
    getSelectableThreadRows,
    resolveKeyAction,
    type DetailTab,
    type TuiMode,
} from "../src/ViewModel.js";
import { buildAuthHeaders } from "../src/NodeSocketAdapter.js";
import { DEFAULT_HARNESS_URL, parseCliArgs } from "../src/Cli.js";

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

    it("approves or denies top pending approval for active thread only", () => {
        const client = buildFixtureState();
        assert.deepEqual(
            resolveKeyAction({ input: "a" }, "browse", { client, detailTab: "transcript" }),
            { type: "resolve_approval", approvalId: "apr-1", decision: "approve" },
        );
        assert.deepEqual(
            resolveKeyAction({ input: "d" }, "browse", { client, detailTab: "transcript" }),
            { type: "resolve_approval", approvalId: "apr-1", decision: "deny" },
        );

        // Active thread t-2 has no pending approvals -> noop.
        const onT2 = { ...client, activeThreadId: "t-2" };
        assert.deepEqual(
            resolveKeyAction({ input: "a" }, "browse", { client: onT2, detailTab: "transcript" }),
            { type: "noop" },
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
});
