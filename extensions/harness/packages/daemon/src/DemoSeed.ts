import { randomUUID } from "node:crypto";

import {
    suggestPermissionRule,
    type ApprovalRecord,
    type BoardPostRecord,
    type DiffCommentRecord,
    type ProjectRecord,
    type SessionRecord,
    type ThreadRecord,
    type TurnRecord,
} from "@portable-devshell/harness-contracts";

import type { EventStore } from "./EventStore.js";
import type { HarnessOrchestrator } from "./Orchestrator.js";

export interface DemoSeedSummary {
    readonly projectIds: string[];
    readonly sid: string;
    readonly mainThreadId: string;
    readonly claudeThreadId: string;
    readonly codexThreadId: string;
    readonly pendingApprovalId: string;
}

/**
 * Opt-in demo workspace seeder (invoked ONLY via `--demo` / `--seed-demo` or explicit API call,
 * never automatically during normal production or test boot).
 */
export async function seedDemoWorkspace(
    orchestrator: HarnessOrchestrator,
    store: EventStore = orchestrator.store,
): Promise<DemoSeedSummary> {
    const now = new Date().toISOString();
    const sid = "demo7k2m";

    // Ensure agy-acp preset is enabled and ready in the demo workspace
    const existingAgy = store.getDriverConfig("agy-acp");
    if (!existingAgy) {
        store.upsertDriverConfig({
            id: "agy-acp",
            name: "Antigravity (agy)",
            driver: "acp",
            enabled: true,
            command: "agy",
            args: ["acp"],
            accountTag: "AG",
            defaultExecutionMode: "local-hybrid",
            defaultApprovalProfile: "workspace-auto",
        });
    } else if (!existingAgy.enabled) {
        store.upsertDriverConfig({ ...existingAgy, enabled: true });
    }

    const projectA: ProjectRecord = {
        id: "proj-portable-devshell",
        name: "portable-devshell",
        target: { instance: "local", path: process.cwd() },
        defaultDriverInstanceId: "native-default",
        gitWorktreeDefault: true,
        defaultApprovalProfile: "workspace-auto",
        defaultReasoningEffort: "medium",
        instructions:
            "Follow strict TypeScript (no any), ESM .js extensions, and architecture boundaries.",
        scripts: [
            {
                id: "script-test",
                name: "Test Daemon",
                command: "pnpm --filter @portable-devshell/harness-daemon test",
                description: "Run the harness daemon unit & integration test suite",
            },
            {
                id: "script-build",
                name: "Build Harness",
                command: 'pnpm --filter "@portable-devshell/harness-*" build',
                description: "Build all harness packages",
            },
            {
                id: "script-lint",
                name: "Lint & Format Check",
                command: "pnpm lint && pnpm format:check:js",
                description: "Verify ESLint and Prettier rules",
            },
        ],
        createdAt: now,
        updatedAt: now,
    };

    const projectB: ProjectRecord = {
        id: "proj-gpu-cluster",
        name: "gpu-training-worker",
        target: { instance: "ssh-gpu-01", path: "/srv/ml/trainer" },
        defaultDriverInstanceId: "claude-cli",
        gitWorktreeDefault: false,
        defaultExecutionMode: "devshell-strict",
        defaultApprovalProfile: "supervised",
        allowedInstances: ["ssh-gpu-01"],
        instructions: "Always run commands in devshell-strict mode on remote GPU hosts.",
        createdAt: now,
        updatedAt: now,
    };

    store.appendEvent({ type: "project.upserted", project: projectA }, { projectId: projectA.id });
    store.appendEvent({ type: "project.upserted", project: projectB }, { projectId: projectB.id });

    const session: SessionRecord = {
        sid,
        projectId: projectA.id,
        title: "Harness Daemon Rollout & Review",
        createdAt: now,
        updatedAt: now,
        archived: false,
    };
    store.appendEvent({ type: "session.created", session }, { projectId: projectA.id, sid });

    const mainThread: ThreadRecord = {
        id: "thread-demo-main",
        sid,
        projectId: projectA.id,
        path: `/${sid}/main`,
        origin: "user",
        lifecycle: "alive",
        runState: "completed",
        driverInstanceId: "native-default",
        driverKind: "native",
        model: process.env.OPENAI_API_KEY?.trim() ? "gpt-5.4" : "native-mock",
        executionMode: "local-hybrid",
        approvalProfile: "workspace-auto",
        reasoningEffort: "medium",
        contextWindow: 200_000,
        totalTokens: 2_260,
        target: projectA.target,
        title: "Coordinator: Native Harness Rollout",
        pendingApprovalCount: 0,
        lastActivity: now,
        createdAt: now,
        updatedAt: now,
    };

    const claudeThread: ThreadRecord = {
        id: "thread-demo-claude",
        sid,
        projectId: projectA.id,
        path: `/${sid}/main/claude-impl`,
        parentThreadId: mainThread.id,
        parentPath: mainThread.path,
        origin: "agent",
        lifecycle: "alive",
        runState: "waiting_approval",
        driverInstanceId: "claude-cli",
        driverKind: "claude",
        model: "claude-sonnet-4-6",
        executionMode: "local-hybrid",
        approvalProfile: "workspace-auto",
        reasoningEffort: "high",
        contextWindow: 200_000,
        totalTokens: 17_040,
        target: {
            instance: "local",
            path: projectA.target.path,
            worktree: {
                branch: `harness/${sid}/claude-impl`,
                path: `${orchestrator.dataDir}/worktrees/${projectA.id}/${sid}-claude-impl`,
            },
        },
        title: "claude-impl (EventStore + MCP Bridge)",
        pendingApprovalCount: 1,
        lastActivity: now,
        createdAt: now,
        updatedAt: now,
    };

    const codexThread: ThreadRecord = {
        id: "thread-demo-codex",
        sid,
        projectId: projectA.id,
        path: `/${sid}/main/codex-review`,
        parentThreadId: mainThread.id,
        parentPath: mainThread.path,
        origin: "agent",
        lifecycle: "alive",
        runState: "completed",
        driverInstanceId: "codex-cli",
        driverKind: "codex",
        model: "gpt-5.4",
        executionMode: "local-hybrid",
        approvalProfile: "workspace-auto",
        reasoningEffort: "medium",
        contextWindow: 400_000,
        totalTokens: 9_520,
        target: projectA.target,
        title: "codex-review (Security & ACL Audit)",
        pendingApprovalCount: 0,
        lastActivity: now,
        createdAt: now,
        updatedAt: now,
    };

    for (const thread of [mainThread, claudeThread, codexThread]) {
        store.appendEvent(
            { type: "thread.created", thread },
            { projectId: thread.projectId, sid, threadId: thread.id },
        );
    }

    // Main thread conversation + inter-agent events
    const mainTurn: TurnRecord = {
        id: "turn-demo-main-1",
        threadId: mainThread.id,
        state: "completed",
        inputText:
            "Implement the EventStore + Scoped MCP Bridge with Claude Code, then ask Codex to audit cross-session ACL.",
        mode: "followUp",
        tokenUsage: { inputTokens: 1840, outputTokens: 420, cachedTokens: 960 },
        startedAt: now,
        finishedAt: now,
    };
    const mainScope = { projectId: projectA.id, sid, threadId: mainThread.id };
    store.appendEvent({ type: "turn.started", turn: mainTurn }, mainScope);
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "user_message",
                id: "item-demo-main-1",
                threadId: mainThread.id,
                turnId: mainTurn.id,
                seq: 1,
                text: mainTurn.inputText,
                createdAt: now,
            },
        },
        mainScope,
    );
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "thinking",
                id: "item-demo-main-2",
                threadId: mainThread.id,
                turnId: mainTurn.id,
                seq: 2,
                text: "Spawning claude-impl on an isolated worktree and codex-review to audit ACL boundaries.",
                streaming: false,
                createdAt: now,
            },
        },
        mainScope,
    );
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "agent_event",
                id: "item-demo-main-3",
                threadId: mainThread.id,
                turnId: mainTurn.id,
                seq: 3,
                targetPath: claudeThread.path,
                eventKind: "spawned",
                summary: "Spawned /demo7k2m/main/claude-impl (claude) in isolated worktree.",
                createdAt: now,
            },
        },
        mainScope,
    );
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "agent_event",
                id: "item-demo-main-4",
                threadId: mainThread.id,
                turnId: mainTurn.id,
                seq: 4,
                targetPath: codexThread.path,
                eventKind: "completed",
                summary:
                    "Codex review passed: cross-session unauthorized lookups return 'Unknown Agent'.",
                createdAt: now,
            },
        },
        mainScope,
    );
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "assistant_message",
                id: "item-demo-main-5",
                threadId: mainThread.id,
                turnId: mainTurn.id,
                seq: 5,
                text: "Delegated implementation to `claude-impl` and security review to `codex-review`. Codex confirmed zero cross-session leakage; `claude-impl` is waiting for your approval to run integration tests.",
                streaming: false,
                createdAt: now,
            },
        },
        mainScope,
    );
    store.appendEvent({ type: "turn.completed", turn: mainTurn }, mainScope);

    // Claude child thread with realistic work items, diff summary + pending approval
    const claudeScope = { projectId: projectA.id, sid, threadId: claudeThread.id };
    const claudeTurn: TurnRecord = {
        id: "turn-demo-claude-1",
        threadId: claudeThread.id,
        state: "waiting_approval",
        inputText: "Implement WAL EventStore and ScopedMcpBridge, then run pnpm test.",
        mode: "followUp",
        tokenUsage: { inputTokens: 14_200, outputTokens: 2_840, cachedTokens: 9_600 },
        startedAt: now,
    };
    store.appendEvent({ type: "turn.started", turn: claudeTurn }, claudeScope);
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "user_message",
                id: "item-demo-claude-user",
                threadId: claudeThread.id,
                turnId: claudeTurn.id,
                seq: 1,
                text: claudeTurn.inputText,
                createdAt: now,
            },
        },
        claudeScope,
    );
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "thinking",
                id: "item-demo-claude-think",
                threadId: claudeThread.id,
                turnId: claudeTurn.id,
                seq: 2,
                text: "Setting up atomic SQLite WAL transactions in EventStore.ts and binding per-thread bearer tokens in ScopedMcpBridge.ts so cross-session access enforces zero-leak Unknown Agent errors.",
                createdAt: now,
            },
        },
        claudeScope,
    );
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "tool_call",
                id: "item-demo-claude-tool-1",
                threadId: claudeThread.id,
                turnId: claudeTurn.id,
                seq: 3,
                callId: "call-demo-claude-edit-1",
                toolName: "ds_file_edit",
                source: "bridge",
                input: {
                    files: [
                        "extensions/harness/packages/daemon/src/EventStore.ts",
                        "extensions/harness/packages/daemon/src/ScopedMcpBridge.ts",
                    ],
                },
                status: "completed",
                output: "Applied 2 file updates cleanly.",
                durationMs: 184,
                createdAt: now,
            },
        },
        claudeScope,
    );
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "diff_summary",
                id: "item-demo-claude-diff",
                threadId: claudeThread.id,
                turnId: claudeTurn.id,
                seq: 4,
                checkpointRef: "refs/harness/checkpoints/thread-demo-claude/turn-demo-claude-1",
                files: [
                    {
                        path: "extensions/harness/packages/daemon/src/EventStore.ts",
                        additions: 142,
                        deletions: 6,
                        patch: [
                            "@@ -1,6 +1,11 @@",
                            '-import type { JsonValue } from "@portable-devshell/harness-contracts";',
                            '+import { DatabaseSync } from "node:sqlite";',
                            '+import type { JsonValue, StoredEventEnvelope } from "@portable-devshell/harness-contracts";',
                            " ",
                            "+// SQLite WAL EventSink with FTS5 memory & monotonic replay cursors",
                            " export class EventStore {",
                            "+    readonly #db: DatabaseSync;",
                            "+    readonly eventLogId: string;",
                            "     constructor(dbPath: string) {",
                            "+        this.#db = new DatabaseSync(dbPath);",
                            '+        this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");',
                            "     }",
                            " }",
                        ].join("\n"),
                    },
                    {
                        path: "extensions/harness/packages/daemon/src/ScopedMcpBridge.ts",
                        additions: 98,
                        deletions: 0,
                        patch: [
                            "@@ -1,4 +1,9 @@",
                            '+import { isPathWithinSession, resolveAgentReference } from "@portable-devshell/harness-contracts";',
                            " ",
                            "+// Per-thread scoped MCP Bridge with /<sid>/... zero-leak ACL",
                            "+export function assertSessionVisible(targetPath: string, scope: BridgeScope): void {",
                            "+    if (!isPathWithinSession(targetPath, scope.sid) && !scope.allowedSessions.includes(targetPath)) {",
                            '+        throw new Error("Unknown Agent");',
                            "+    }",
                            "+}",
                        ].join("\n"),
                    },
                ],
                createdAt: now,
            },
        },
        claudeScope,
    );
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "assistant_message",
                id: "item-demo-claude-assistant",
                threadId: claudeThread.id,
                turnId: claudeTurn.id,
                seq: 5,
                text: "Implemented `EventStore` (SQLite WAL + FTS5) and `ScopedMcpBridge` (`/<sid>/...` ACL enforcement). Waiting for approval to execute the daemon integration test suite.",
                createdAt: now,
            },
        },
        claudeScope,
    );

    // Codex security review child thread with full audit report
    const codexScope = { projectId: projectA.id, sid, threadId: codexThread.id };
    const codexTurn: TurnRecord = {
        id: "turn-demo-codex-1",
        threadId: codexThread.id,
        state: "completed",
        inputText: "Audit ScopedMcpBridge cross-session ACL and checkpoint rollback honesty.",
        mode: "followUp",
        tokenUsage: { inputTokens: 8_400, outputTokens: 1_120, cachedTokens: 6_100 },
        startedAt: now,
        finishedAt: now,
    };
    store.appendEvent({ type: "turn.started", turn: codexTurn }, codexScope);
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "user_message",
                id: "item-demo-codex-user",
                threadId: codexThread.id,
                turnId: codexTurn.id,
                seq: 1,
                text: codexTurn.inputText,
                createdAt: now,
            },
        },
        codexScope,
    );
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "tool_call",
                id: "item-demo-codex-tool-1",
                threadId: codexThread.id,
                turnId: codexTurn.id,
                seq: 2,
                callId: "call-demo-codex-grep",
                toolName: "ds_file_grep",
                source: "bridge",
                input: {
                    pattern: "Unknown Agent|rollbackConversation",
                    path: "extensions/harness",
                },
                status: "completed",
                output: "Matched 4 sites across ScopedMcpBridge.ts and Orchestrator.ts",
                durationMs: 62,
                createdAt: now,
            },
        },
        codexScope,
    );
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "assistant_message",
                id: "item-demo-codex-assistant",
                threadId: codexThread.id,
                turnId: codexTurn.id,
                seq: 3,
                text: [
                    "### Security & Invariant Audit Passed",
                    "",
                    "| Check | Result | Notes |",
                    "| --- | --- | --- |",
                    "| Cross-session ACL | PASS | Unauthorized `/<other_sid>/...` returns `Unknown Agent` with zero existence leak |",
                    "| Checkpoint rollback honesty | PASS | Rejects rollback before touching Git when `rollbackConversation === false` |",
                    "| Poll timeout cap | PASS | Clamped to `25_000ms` to avoid CLI MCP call timeouts |",
                ].join("\n"),
                createdAt: now,
            },
        },
        codexScope,
    );
    store.appendEvent({ type: "turn.completed", turn: codexTurn }, codexScope);

    const approvalInput = { command: "pnpm --filter @portable-devshell/harness-daemon test" };
    const pendingApproval: ApprovalRecord = {
        id: "approval-demo-1",
        threadId: claudeThread.id,
        threadPath: claudeThread.path,
        turnId: claudeTurn.id,
        source: "bridge",
        toolName: "ds_bash_run",
        summary: "Run `pnpm --filter @portable-devshell/harness-daemon test` on local workspace",
        input: approvalInput,
        suggestedRule: suggestPermissionRule("ds_bash_run", approvalInput),
        status: "pending",
        createdAt: now,
    };
    store.appendEvent({ type: "approval.requested", approval: pendingApproval }, claudeScope);
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "approval",
                id: `approval-item:${pendingApproval.id}`,
                threadId: claudeThread.id,
                turnId: claudeTurn.id,
                seq: 6,
                approvalId: pendingApproval.id,
                source: pendingApproval.source,
                toolName: pendingApproval.toolName,
                summary: pendingApproval.summary,
                input: pendingApproval.input,
                status: "pending",
                createdAt: now,
            },
        },
        claudeScope,
    );

    // Inline diff review comment
    const diffComment: DiffCommentRecord = {
        id: "comment-demo-1",
        threadId: claudeThread.id,
        filePath: "extensions/harness/packages/daemon/src/ScopedMcpBridge.ts",
        line: 42,
        body: "Verify agent_poll caps timeoutMs at 25_000ms and includes caller input events.",
        resolved: false,
        createdAt: now,
    };
    store.appendEvent({ type: "diff.comment_added", comment: diffComment }, claudeScope);

    // Shared cross-model memories
    await orchestrator.handleCommand({
        type: "memory.upsert",
        scope: "global",
        key: "sqlite-driver-policy",
        title: "Use Node 24 built-in node:sqlite",
        content:
            "Never add native SQLite npm addons; always use Node 24 built-in DatabaseSync with WAL mode.",
        tags: ["architecture", "sqlite"],
        sourceThreadPath: mainThread.path,
    });
    await orchestrator.handleCommand({
        type: "memory.upsert",
        scope: "project",
        projectId: projectA.id,
        key: "bridge-acl-invariant",
        title: "Cross-session ACL zero-leak rule",
        content:
            "Unauthorized cross-session agent references MUST return 'Unknown Agent' without leaking session existence.",
        tags: ["security", "bridge", "acl"],
        sourceThreadPath: codexThread.path,
    });

    // Session board post
    const post: BoardPostRecord = {
        id: randomUUID(),
        sid,
        authorPath: codexThread.path,
        title: "Security Audit Complete",
        content:
            "Verified ScopedMcpBridge ACL, rollbackConversation honesty check, and isolated GIT_INDEX_FILE checkpoints.",
        createdAt: now,
    };
    store.appendEvent({ type: "board.posted", post }, { projectId: projectA.id, sid });

    return {
        projectIds: [projectA.id, projectB.id],
        sid,
        mainThreadId: mainThread.id,
        claudeThreadId: claudeThread.id,
        codexThreadId: codexThread.id,
        pendingApprovalId: pendingApproval.id,
    };
}
