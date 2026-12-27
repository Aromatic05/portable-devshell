import { randomUUID } from "node:crypto";

import { suggestPermissionRule } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";

import type { EventScope } from "./storage/EventLog.js";
import type { EventStore } from "./storage/EventStore.js";
import type { HarnessOrchestrator } from "./Orchestrator.js";

export interface DemoSeedSummary {
    readonly projectIds: string[];
    readonly sid: string;
    readonly mainThreadId: string;
    readonly claudeThreadId: string;
    readonly codexThreadId: string;
    readonly pendingApprovalId: string;
}
interface DemoTurnSpec {
    readonly id: string;
    readonly path: string;
    readonly turnId: string;
    readonly input: string;
    readonly usage: readonly [number, number, number];
    readonly complete: boolean;
    readonly thread: Partial<C.ThreadRecord>;
    readonly items: readonly Record<string, unknown>[];
}

const DEMO_AGY_CONFIG: C.DriverInstanceConfig = {
    id: "agy-acp",
    name: "Antigravity (agy)",
    driver: "acp",
    enabled: true,
    command: "agy",
    args: ["acp"],
    accountTag: "AG",
    defaultExecutionMode: "local-hybrid",
    defaultApprovalProfile: "workspace-auto",
};

const DEMO_PROJECTS: readonly Omit<C.ProjectRecord, "createdAt" | "updatedAt">[] = [
    {
        id: "proj-portable-devshell",
        name: "portable-devshell",
        target: { instance: "local", path: "" },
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
                description: "Run the harness daemon test suite",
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
    },
    {
        id: "proj-gpu-cluster",
        name: "gpu-training-worker",
        target: { instance: "ssh-gpu-01", path: "/srv/ml/trainer" },
        defaultDriverInstanceId: "claude-cli",
        gitWorktreeDefault: false,
        defaultExecutionMode: "devshell-strict",
        defaultApprovalProfile: "supervised",
        allowedInstances: ["ssh-gpu-01"],
        instructions: "Always run commands in devshell-strict mode on remote GPU hosts.",
    },
];

const DEMO_TURNS: readonly DemoTurnSpec[] = [
    {
        id: "thread-demo-main",
        path: "/dm7k2m9p/main",
        turnId: "turn-demo-main-1",
        input: "Implement the EventStore + Scoped MCP Bridge with Claude Code, then ask Codex to audit cross-session ACL.",
        usage: [1840, 420, 960],
        complete: true,
        thread: {
            origin: "user",
            totalTokens: 2260,
            title: "Coordinator: Native Harness Rollout",
        },
        items: [
            {
                kind: "thinking",
                id: "item-demo-main-2",
                text: "Spawning claude-impl on an isolated worktree and codex-review to audit ACL boundaries.",
                streaming: false,
            },
            {
                kind: "agent_event",
                id: "item-demo-main-3",
                targetPath: "/dm7k2m9p/main/claude-impl",
                eventKind: "spawned",
                summary: "Spawned /demo7k2m/main/claude-impl (claude) in isolated worktree.",
            },
            {
                kind: "agent_event",
                id: "item-demo-main-4",
                targetPath: "/dm7k2m9p/main/codex-review",
                eventKind: "completed",
                summary:
                    "Codex review passed: cross-session unauthorized lookups return 'Unknown Agent'.",
            },
            {
                kind: "assistant_message",
                id: "item-demo-main-5",
                text: "Delegated implementation to `claude-impl` and security review to `codex-review`. `claude-impl` is waiting for your approval to run integration tests.",
                streaming: false,
            },
        ],
    },
    {
        id: "thread-demo-claude",
        path: "/dm7k2m9p/main/claude-impl",
        turnId: "turn-demo-claude-1",
        input: "Implement WAL EventStore and ScopedMcpBridge, then run pnpm test.",
        usage: [14200, 2840, 9600],
        complete: false,
        thread: {
            parentThreadId: "thread-demo-main",
            parentPath: "/dm7k2m9p/main",
            runState: "waiting_approval",
            driverInstanceId: "claude-cli",
            driverKind: "claude",
            model: "claude-sonnet-4-6",
            reasoningEffort: "high",
            totalTokens: 17040,
            pendingApprovalCount: 1,
            title: "claude-impl (EventStore + MCP Bridge)",
        },
        items: [
            {
                kind: "thinking",
                id: "item-demo-claude-think",
                text: "Setting up atomic SQLite WAL transactions in EventStore.ts and per-thread bearer tokens in ScopedMcpBridge.ts.",
            },
            {
                kind: "tool_call",
                id: "item-demo-claude-tool-1",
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
            },
            {
                kind: "diff_summary",
                id: "item-demo-claude-diff",
                checkpointRef: "refs/harness/checkpoints/thread-demo-claude/turn-demo-claude-1",
                files: [
                    {
                        path: "extensions/harness/packages/daemon/src/EventStore.ts",
                        additions: 142,
                        deletions: 6,
                        patch: '@@ -1,3 +1,5 @@\n+import { DatabaseSync } from "node:sqlite";\n export class EventStore {}\n',
                    },
                    {
                        path: "extensions/harness/packages/daemon/src/ScopedMcpBridge.ts",
                        additions: 98,
                        deletions: 0,
                        patch: "@@ -1,2 +1,4 @@\n+export function assertSessionVisible() {}\n",
                    },
                ],
            },
            {
                kind: "assistant_message",
                id: "item-demo-claude-assistant",
                text: "Implemented `EventStore` and `ScopedMcpBridge`. Waiting for approval to execute the daemon integration test suite.",
            },
        ],
    },
    {
        id: "thread-demo-codex",
        path: "/dm7k2m9p/main/codex-review",
        turnId: "turn-demo-codex-1",
        input: "Audit ScopedMcpBridge cross-session ACL and checkpoint rollback honesty.",
        usage: [8400, 1120, 6100],
        complete: true,
        thread: {
            parentThreadId: "thread-demo-main",
            parentPath: "/dm7k2m9p/main",
            driverInstanceId: "codex-cli",
            driverKind: "codex",
            contextWindow: 400000,
            totalTokens: 9520,
            title: "codex-review (Security & ACL Audit)",
        },
        items: [
            {
                kind: "tool_call",
                id: "item-demo-codex-tool-1",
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
            },
            {
                kind: "assistant_message",
                id: "item-demo-codex-assistant",
                text: "### Security & Invariant Audit Passed\n\n- Cross-session ACL: PASS (`Unknown Agent` zero-leak)\n- Checkpoint rollback honesty: PASS\n- Poll timeout cap: PASS (`25_000ms`)",
            },
        ],
    },
];

const DEMO_MEMORIES = [
    {
        scope: "global" as const,
        key: "sqlite-driver-policy",
        title: "Use Node 24 built-in node:sqlite",
        content:
            "Never add native SQLite npm addons; always use Node 24 built-in DatabaseSync with WAL mode.",
        tags: ["architecture", "sqlite"],
        src: "/dm7k2m9p/main",
    },
    {
        scope: "project" as const,
        key: "bridge-acl-invariant",
        title: "Cross-session ACL zero-leak rule",
        content:
            "Unauthorized cross-session agent references MUST return 'Unknown Agent' without leaking session existence.",
        tags: ["security", "bridge", "acl"],
        src: "/dm7k2m9p/main/codex-review",
    },
] as const;

const DEMO = {
    agy: DEMO_AGY_CONFIG,
    projects: DEMO_PROJECTS,
    turns: DEMO_TURNS,
    memories: DEMO_MEMORIES,
};
export async function seedDemoWorkspace(
    orchestrator: HarnessOrchestrator,
    store: EventStore = orchestrator.store,
): Promise<DemoSeedSummary> {
    const now = new Date().toISOString();
    const sid = "dm7k2m9p";
    const agy = store.getDriverConfig("agy-acp");
    store.upsertDriverConfig(agy ? { ...agy, enabled: true } : DEMO.agy);
    const projects: C.ProjectRecord[] = DEMO.projects.map((p, idx) => ({
        ...p,
        target: idx === 0 ? { instance: "local", path: process.cwd() } : p.target,
        createdAt: now,
        updatedAt: now,
    }));
    const projectA = projects[0]!;
    for (const project of projects)
        store.appendEvent({ type: "project.upserted", project }, { projectId: project.id });
    store.appendEvent(
        {
            type: "session.created",
            session: {
                sid,
                projectId: projectA.id,
                title: "Harness Daemon Rollout & Review",
                createdAt: now,
                updatedAt: now,
                archived: false,
            },
        },
        { projectId: projectA.id, sid },
    );
    const claudeScope: EventScope = { projectId: projectA.id, sid, threadId: "thread-demo-claude" };
    for (const spec of DEMO.turns) {
        const isMain = spec.id === "thread-demo-main";
        const isClaude = spec.id === "thread-demo-claude";
        const thread: C.ThreadRecord = {
            sid,
            projectId: projectA.id,
            id: spec.id,
            path: spec.path,
            origin: "agent",
            lifecycle: "alive",
            runState: "completed",
            driverInstanceId: "native-default",
            driverKind: "native",
            model: isMain && !process.env.OPENAI_API_KEY?.trim() ? "native-mock" : "gpt-5.4",
            executionMode: "local-hybrid",
            approvalProfile: "workspace-auto",
            reasoningEffort: "medium",
            contextWindow: 200_000,
            target: isClaude
                ? {
                      instance: "local",
                      path: projectA.target.path,
                      worktree: {
                          branch: `harness/${sid}/claude-impl`,
                          path: `${orchestrator.dataDir}/worktrees/${projectA.id}/${sid}-claude-impl`,
                      },
                  }
                : projectA.target,
            pendingApprovalCount: 0,
            lastActivity: now,
            createdAt: now,
            updatedAt: now,
            title: spec.id,
            ...spec.thread,
        };
        const scope: EventScope = { projectId: projectA.id, sid, threadId: thread.id };
        const [inputTokens, outputTokens, cachedTokens] = spec.usage;
        const turn: C.TurnRecord = {
            id: spec.turnId,
            threadId: thread.id,
            state: spec.complete ? "completed" : "waiting_approval",
            inputText: spec.input,
            mode: "followUp",
            tokenUsage: { inputTokens, outputTokens, cachedTokens },
            startedAt: now,
            ...(spec.complete ? { finishedAt: now } : {}),
        };
        store.appendEvent({ type: "thread.created", thread }, scope);
        store.appendEvent({ type: "turn.started", turn }, scope);
        [
            { kind: "user_message", id: `item-${spec.turnId}-user`, text: spec.input },
            ...spec.items,
        ].forEach((raw, idx) =>
            store.appendEvent(
                {
                    type: "item.appended",
                    item: {
                        ...raw,
                        threadId: thread.id,
                        turnId: spec.turnId,
                        seq: idx + 1,
                        createdAt: now,
                    } as C.StepItem,
                },
                scope,
            ),
        );
        if (spec.complete) store.appendEvent({ type: "turn.completed", turn }, scope);
    }
    const approvalInput = { command: "pnpm --filter @portable-devshell/harness-daemon test" };
    const approval: C.ApprovalRecord = {
        id: "approval-demo-1",
        threadId: "thread-demo-claude",
        threadPath: `/${sid}/main/claude-impl`,
        turnId: "turn-demo-claude-1",
        source: "bridge",
        toolName: "ds_bash_run",
        summary: "Run `pnpm --filter @portable-devshell/harness-daemon test` on local workspace",
        input: approvalInput,
        suggestedRule: suggestPermissionRule("ds_bash_run", approvalInput),
        status: "pending",
        createdAt: now,
    };
    store.appendEvent({ type: "approval.requested", approval }, claudeScope);
    store.appendEvent(
        {
            type: "item.appended",
            item: {
                kind: "approval",
                id: `approval-item:${approval.id}`,
                threadId: approval.threadId,
                turnId: "turn-demo-claude-1",
                seq: 6,
                approvalId: approval.id,
                source: approval.source,
                toolName: approval.toolName,
                summary: approval.summary,
                input: approval.input,
                status: "pending",
                createdAt: now,
            },
        },
        claudeScope,
    );
    store.appendEvent(
        {
            type: "diff.comment_added",
            comment: {
                id: "comment-demo-1",
                threadId: approval.threadId,
                filePath: "extensions/harness/packages/daemon/src/ScopedMcpBridge.ts",
                line: 42,
                body: "Verify agent_poll caps timeoutMs at 25_000ms and includes caller input events.",
                resolved: false,
                createdAt: now,
            },
        },
        claudeScope,
    );
    for (const m of DEMO.memories) {
        await orchestrator.handleCommand({
            type: "memory.upsert",
            scope: m.scope,
            ...(m.scope === "project" ? { projectId: projectA.id } : {}),
            key: m.key,
            title: m.title,
            content: m.content,
            tags: m.tags,
            sourceThreadPath: m.src,
        });
    }
    store.appendEvent(
        {
            type: "board.posted",
            post: {
                id: randomUUID(),
                sid,
                authorPath: `/${sid}/main/codex-review`,
                title: "Security Audit Complete",
                content:
                    "Verified ScopedMcpBridge ACL, rollbackConversation honesty check, and isolated GIT_INDEX_FILE checkpoints.",
                createdAt: now,
            },
        },
        { projectId: projectA.id, sid },
    );
    return {
        projectIds: projects.map((p) => p.id),
        sid,
        mainThreadId: "thread-demo-main",
        claudeThreadId: "thread-demo-claude",
        codexThreadId: "thread-demo-codex",
        pendingApprovalId: approval.id,
    };
}
