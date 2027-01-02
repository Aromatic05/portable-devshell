import type { ClientState } from "@portable-devshell/harness-client-runtime";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FleetBoardView } from "../src/components/fleet/FleetBoardView.js";
import { classifyFleetSessions } from "../src/components/fleet/fleetTriage.js";

const mockNavigate = vi.fn();
const mockMarkRead = vi.fn().mockResolvedValue({});
const mockScanWorktrees = vi.fn().mockResolvedValue([
    {
        id: "wt_safe1",
        projectId: "p1",
        path: "/tmp/wt_safe1",
        branch: "harness/old-task-abc123",
        cleanWorkingTree: true,
        mergedIntoBase: true,
        hasUnpushedCommits: false,
        hasActiveThread: false,
        safeToRemove: true,
        reasons: [],
    },
]);
const mockPruneWorktrees = vi.fn().mockResolvedValue({ removedIds: ["wt_safe1"], skipped: [] });

function buildMockServerState(): ClientState["server"] {
    const now = "2027-01-01T12:00:00.000Z";
    return {
        revision: 1,
        connectionState: "connected",
        projects: {
            p1: {
                id: "p1",
                name: "CoreApp",
                instance: "local",
                path: "/repo/core",
                createdAt: now,
                updatedAt: now,
            },
        },
        sessions: {
            s_attn: {
                id: "s_attn",
                projectId: "p1",
                activeThreadId: "t_attn",
                title: "Needs Approval",
                lifecycle: "alive",
                revision: 1,
                createdAt: now,
                updatedAt: now,
            },
            s_work: {
                id: "s_work",
                projectId: "p1",
                activeThreadId: "t_work",
                title: "Running Task",
                lifecycle: "alive",
                revision: 1,
                createdAt: now,
                updatedAt: now,
            },
            s_done: {
                id: "s_done",
                projectId: "p1",
                activeThreadId: "t_done",
                title: "Completed PR",
                lifecycle: "alive",
                revision: 1,
                createdAt: now,
                updatedAt: now,
            },
            s_idle: {
                id: "s_idle",
                projectId: "p1",
                activeThreadId: "t_idle",
                title: "Idle Chat",
                lifecycle: "alive",
                revision: 1,
                createdAt: now,
                updatedAt: now,
            },
            s_arch: {
                id: "s_arch",
                projectId: "p1",
                activeThreadId: "t_arch",
                title: "Archived",
                lifecycle: "archived",
                revision: 1,
                createdAt: now,
                updatedAt: now,
            },
        },
        threads: {
            t_attn: {
                id: "t_attn",
                sessionId: "s_attn",
                segment: "main",
                role: "main",
                status: "waiting",
                backing: {
                    kind: "owned",
                    executionMode: "local-hybrid",
                    approvalProfile: "ask",
                },
                driverInstanceId: "drv_1",
                driverKind: "codex",
                model: "gpt-5",
                workspaceOverride: { path: "/tmp/wt_attn", branch: "harness/auth-fix-123" },
                elapsedMs: 0,
                revision: 1,
                createdAt: now,
                updatedAt: now,
            },
            t_work: {
                id: "t_work",
                sessionId: "s_work",
                segment: "main",
                role: "main",
                status: "running",
                backing: {
                    kind: "owned",
                    executionMode: "local-hybrid",
                    approvalProfile: "workspace-auto",
                },
                driverInstanceId: "drv_1",
                driverKind: "codex",
                model: "gpt-5",
                elapsedMs: 0,
                revision: 1,
                createdAt: now,
                updatedAt: now,
            },
            t_work_sub: {
                id: "t_work_sub",
                sessionId: "s_work",
                parentThreadId: "t_work",
                segment: "worker-1",
                role: "subagent",
                status: "running",
                backing: {
                    kind: "owned",
                    executionMode: "local-hybrid",
                    approvalProfile: "workspace-auto",
                },
                driverInstanceId: "drv_1",
                driverKind: "codex",
                elapsedMs: 0,
                revision: 1,
                createdAt: now,
                updatedAt: now,
            },
            t_done: {
                id: "t_done",
                sessionId: "s_done",
                segment: "main",
                role: "main",
                status: "idle",
                backing: {
                    kind: "owned",
                    executionMode: "local-hybrid",
                    approvalProfile: "workspace-auto",
                },
                driverInstanceId: "drv_1",
                driverKind: "codex",
                model: "gpt-5",
                elapsedMs: 0,
                revision: 1,
                createdAt: now,
                updatedAt: now,
            },
            t_idle: {
                id: "t_idle",
                sessionId: "s_idle",
                segment: "main",
                role: "main",
                status: "idle",
                backing: {
                    kind: "owned",
                    executionMode: "local-hybrid",
                    approvalProfile: "workspace-auto",
                },
                driverInstanceId: "drv_1",
                driverKind: "codex",
                model: "gpt-5",
                elapsedMs: 0,
                revision: 1,
                createdAt: now,
                updatedAt: now,
            },
        },
        inbox: {
            s_done: { sessionId: "s_done", pinned: false, unread: true, updatedAt: now },
        },
        drivers: {
            drv_1: {
                id: "drv_1",
                name: "Codex CLI",
                kind: "codex",
                enabled: true,
                models: [{ id: "gpt-5", name: "GPT-5" }],
                createdAt: now,
                updatedAt: now,
            },
        },
        favoriteModels: [],
        quotas: {},
        settings: {} as ClientState["server"]["settings"],
        permissionRules: {},
        skills: [],
        pendingInteractions: {
            int_1: {
                id: "int_1",
                threadId: "t_attn",
                kind: "approval",
                status: "pending",
                toolName: "ds_bash_run",
                createdAt: now,
                updatedAt: now,
            },
        },
        itemsByThread: {},
        turnsByThread: {},
        streamingByThread: {},
        subscribedThreadIds: [],
        threadLruOrder: [],
    };
}

let mockState = { server: buildMockServerState(), ui: {} };

vi.mock("../src/context/HarnessContext.js", () => ({
    shallowEqual: (a: Record<string, unknown>, b: Record<string, unknown>) =>
        Object.keys(a).length === Object.keys(b).length &&
        Object.keys(a).every((k) => Object.is(a[k], b[k])),
    useHarnessClient: () => ({
        notify: vi.fn(),
        client: {
            navigate: mockNavigate,
            inbox: { markRead: mockMarkRead },
            workspace: {
                scanCleanableWorktrees: mockScanWorktrees,
                pruneCleanableWorktrees: mockPruneWorktrees,
            },
        },
    }),
    useHarnessSelector: <T,>(sel: (s: typeof mockState) => T) => sel(mockState),
    useI18n: () => ({
        locale: "en",
        t: (key: string, vars?: Record<string, string | number>) =>
            vars ? key.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? "")) : key,
    }),
    useRunAction: () => async (fn: () => Promise<unknown>) => fn(),
}));

afterEach(() => {
    cleanup();
    mockNavigate.mockClear();
    mockMarkRead.mockClear();
    mockScanWorktrees.mockClear();
    mockPruneWorktrees.mockClear();
    mockState = { server: buildMockServerState(), ui: {} };
});

describe("FleetBoardView & triage classifier", () => {
    it("classifies alive sessions into Attention, Working, Done, Idle and excludes archived", () => {
        const buckets = classifyFleetSessions(buildMockServerState());
        expect(buckets.attention.map((c) => c.session.id)).toEqual(["s_attn"]);
        expect(buckets.working.map((c) => c.session.id)).toEqual(["s_work"]);
        expect(buckets.working[0]?.subagentCount).toBe(1);
        expect(buckets.done.map((c) => c.session.id)).toEqual(["s_done"]);
        expect(buckets.idle.map((c) => c.session.id)).toEqual(["s_idle"]);

        // Acking read moves Done -> Idle immediately
        const afterAck = classifyFleetSessions(buildMockServerState(), {
            ackedReadSessionIds: new Set(["s_done"]),
        });
        expect(afterAck.done).toHaveLength(0);
        expect(afterAck.idle.map((c) => c.session.id)).toContain("s_done");
    });

    it("renders 4 triage columns, marks done sessions read, navigates on click, and scans/prunes worktrees", async () => {
        render(<FleetBoardView sidebarOpen={false} onToggleSidebar={vi.fn()} />);

        expect(screen.getByTestId("fleet-col-attention").textContent).toContain("Needs Approval");
        expect(screen.getByTestId("fleet-col-working").textContent).toContain("Running Task");
        expect(screen.getByTestId("fleet-col-done").textContent).toContain("Completed PR");
        expect(screen.getByTestId("fleet-col-idle").textContent).toContain("Idle Chat");

        // Mark Read button calls client.inbox.markRead without navigating
        fireEvent.click(screen.getByRole("button", { name: "Mark Read" }));
        expect(mockMarkRead).toHaveBeenCalledWith({ sessionId: "s_done" });
        expect(mockNavigate).not.toHaveBeenCalled();

        // Clicking attention card jumps directly into that session & pending thread
        fireEvent.click(screen.getByTestId("fleet-card-s_attn"));
        expect(mockNavigate).toHaveBeenCalledWith({
            view: "chat",
            sessionId: "s_attn",
            threadId: "t_attn",
        });

        // Open Cleanup Worktrees panel -> scans & prunes safe worktrees
        fireEvent.click(screen.getByRole("button", { name: /Cleanup Worktrees/i }));
        await waitFor(() => expect(mockScanWorktrees).toHaveBeenCalledTimes(1));
        expect(await screen.findByText("harness/old-task-abc123")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: /Prune Safe/i }));
        await waitFor(() => expect(mockPruneWorktrees).toHaveBeenCalledTimes(1));
    });
});
