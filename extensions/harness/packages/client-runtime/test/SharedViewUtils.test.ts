import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ThreadRecord } from "@portable-devshell/harness-contracts";
import * as U from "../src/index.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const T0 = "2026-01-01T00:00:00.000Z";
const mkT = (id: string, ov: Partial<ThreadRecord> = {}): ThreadRecord => ({
    id,
    sid: "a7k2m9",
    projectId: "proj_1",
    path: `/a7k2m9/${id}`,
    origin: "user",
    lifecycle: "alive",
    runState: "idle",
    driverInstanceId: "drv_1",
    driverKind: "native",
    executionMode: "local-hybrid",
    target: { instance: "local", path: "/repo" },
    title: id,
    pendingApprovalCount: 0,
    createdAt: T0,
    updatedAt: T0,
    ...ov,
});

describe("SharedViewUtils", () => {
    it("builds, flattens, and queries thread trees", () => {
        const root = mkT("main", { path: "/a7k2m9/main", createdAt: "2026-01-01T00:00:00Z" });
        const child = mkT("worker", {
            path: "/a7k2m9/main/worker",
            parentThreadId: "main",
            createdAt: "2026-01-01T00:01:00Z",
        });
        const tree = U.buildThreadTree([child, root]);
        eq(tree.length, 1);
        eq(U.countDescendants(tree[0]), 1);
        eq(
            U.treeNodeContains(tree[0], (t) => t.id === "worker"),
            true,
        );
        deq(
            U.flattenThreadTree(tree).map((n) => [n.thread.id, n.depth]),
            [
                ["main", 0],
                ["worker", 1],
            ],
        );
    });

    it("classifies semantic tools and extracts shell/file/arg previews", () => {
        eq(U.normalizeToolBaseName("mcp__harness__ds_bash_run"), "bash_run");
        for (const [tool, kind] of [
            ["ds_bash_run", "shell"],
            ["ds_file_edit", "file_edit"],
            ["read_file", "file_read"],
            ["ds_file_grep", "search"],
            ["event_wait", "event_wait"],
            ["trigger_upsert", "trigger"],
            ["channel_reply", "channel"],
            ["memory_get", "other"],
        ] as const) {
            eq(U.classifySemanticTool(tool), kind);
        }
        eq(U.extractShellCommand({ command: "pnpm test" }), "pnpm test");
        eq(U.extractToolFilePath({ file_path: "src/a.ts" }), "src/a.ts");
        eq(U.extractToolArgPreview("ds_bash_run", { cmd: "git status" }), "git status");
    });

    it("formats numbers, durations, relative times, labels, and active states", () => {
        eq(U.formatCompactNumber(1500), "1.5k");
        eq(U.formatCompactNumber(2_500_000), "2.5M");
        eq(U.formatDurationMs(450), "450ms");
        eq(U.formatDurationMs(1250), "1.3s");
        eq(U.formatElapsedDuration(65_000), "1m 5s");
        eq(U.formatRelativeTime("2026-01-01T00:00:00Z", Date.parse("2026-01-01T00:05:00Z")), "5m");
        eq(U.computeCacheHitPct(1000, 800), 80);
        eq(U.formatDriverLabel("claude"), "Claude");
        eq(U.formatExecutionModeLabel("devshell-strict", "long"), "Full DevShell");
        eq(U.formatApprovalProfileLabel("workspace-auto"), "Workspace Auto");
        eq(U.resolveFriendlyModelLabel(undefined, "gpt-5"), "gpt-5");
        eq(U.isThreadActiveRunState("running"), true);
        eq(U.isThreadActiveRunState("completed"), false);
        const turn = {
            id: "t1",
            threadId: "thr_1",
            state: "running" as const,
            inputText: "hi",
            mode: "followUp" as const,
            startedAt: "2026-01-01T00:00:00Z",
        };
        eq(U.isTurnActivelyRunning(turn), true);
    });
});
