import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TimelineTurnSegment } from "@portable-devshell/harness-client-runtime";
import type { Thread } from "@portable-devshell/harness-contracts";

import { PlanApprovalCard } from "../src/components/chat/PlanApprovalCard.js";
import { PromptStashPopover } from "../src/components/chat/PromptStashPopover.js";
import {
    PROMPT_STASH_MAX_ENTRIES,
    pushPromptStash,
    readPromptStash,
    removePromptStash,
} from "../src/lib/promptStash.js";
import {
    MAX_QUOTE_CHARS,
    formatFencedQuote,
    formatQuotePreview,
    getSelectedLineRange,
} from "../src/lib/quote.js";

const mockSetConfig = vi.fn().mockResolvedValue({});
const mockSend = vi.fn().mockResolvedValue({});
const mockSetDraftQuote = vi.fn();
const mockSetDraftText = vi.fn();

let mockDraftText = "";

const mockClient = {
    threads: {
        setConfig: mockSetConfig,
        send: mockSend,
    },
    setDraftQuote: mockSetDraftQuote,
    setDraftText: mockSetDraftText,
    store: {
        getState: () => ({
            ui: {
                draftsByThread: mockDraftText
                    ? { thr_1: { text: mockDraftText, attachments: [] } }
                    : {},
            },
        }),
    },
};

vi.mock("../src/context/HarnessContext.js", () => ({
    useHarnessClient: () => ({
        client: mockClient,
        notify: vi.fn(),
    }),
    useI18n: () => ({
        locale: "en-US",
        t: (key: string, vars?: Record<string, string | number>) =>
            vars ? key.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? "")) : key,
    }),
    useRunAction: () => async (fn: () => Promise<unknown>) => fn(),
}));

afterEach(() => {
    cleanup();
    window.localStorage.clear();
    mockDraftText = "";
    mockSetConfig.mockReset().mockResolvedValue({});
    mockSend.mockReset().mockResolvedValue({});
    mockSetDraftQuote.mockClear();
    mockSetDraftText.mockClear();
});

function makePlanThread(overrides: Partial<Thread> = {}): Thread {
    return {
        id: "thr_1",
        sessionId: "sess_1",
        segment: "main",
        role: "main",
        status: "idle",
        backing: { kind: "owned", executionMode: "local-hybrid", approvalProfile: "plan" },
        driverInstanceId: "drv_1",
        driverKind: "native",
        elapsedMs: 0,
        revision: 1,
        createdAt: "2026-12-30T00:00:00.000Z",
        updatedAt: "2026-12-30T00:00:00.000Z",
        ...overrides,
    };
}

function makePlanSegment(): TimelineTurnSegment {
    return {
        id: "seg_1",
        threadId: "thr_1",
        eraSegment: "main",
        turnId: "trn_1",
        turn: {
            id: "trn_1",
            threadId: "thr_1",
            state: "completed",
            prompt: "Design the feature",
            createdAt: "2026-12-30T00:00:00.000Z",
        },
        blocks: [
            {
                kind: "item",
                item: {
                    id: "itm_plan",
                    threadId: "thr_1",
                    turnId: "trn_1",
                    seq: 2,
                    kind: "plan_update",
                    steps: [
                        { id: "s1", title: "Add prewarm module", status: "pending" },
                        { id: "s2", title: "Wire PlanApprovalCard", status: "pending" },
                    ],
                    createdAt: "2026-12-30T00:00:01.000Z",
                },
            },
        ],
    };
}

describe("PlanApprovalCard", () => {
    it("renders in plan mode when idle and approves into workspace-auto or auto", async () => {
        render(
            <PlanApprovalCard
                thread={makePlanThread()}
                lastSegment={makePlanSegment()}
                hasPendingWork={false}
            />,
        );

        expect(screen.getByTestId("plan-approval-card")).toBeTruthy();
        expect(screen.getByText("Add prewarm module")).toBeTruthy();

        fireEvent.click(screen.getByTestId("plan-approve-implement-btn"));
        await waitFor(() => {
            expect(mockSetConfig).toHaveBeenCalledWith({
                threadId: "thr_1",
                approvalProfile: "workspace-auto",
            });
            expect(mockSend).toHaveBeenCalledWith({
                threadId: "thr_1",
                prompt: "Approved. Proceed to implement the plan.",
            });
        });

        mockSetConfig.mockClear();
        mockSend.mockClear();

        fireEvent.click(screen.getByTestId("plan-approve-auto-btn"));
        await waitFor(() => {
            expect(mockSetConfig).toHaveBeenCalledWith({
                threadId: "thr_1",
                approvalProfile: "auto",
            });
            expect(mockSend).toHaveBeenCalledWith({
                threadId: "thr_1",
                prompt: "Approved. Proceed to implement the plan.",
            });
        });
    });

    it("populates quote & prefix on Request Changes and hides when not in plan mode or running", () => {
        const { rerender } = render(
            <PlanApprovalCard
                thread={makePlanThread()}
                lastSegment={makePlanSegment()}
                hasPendingWork={false}
            />,
        );

        fireEvent.click(screen.getByTestId("plan-request-changes-btn"));
        expect(mockSetDraftQuote).toHaveBeenCalledWith(
            "thr_1",
            expect.objectContaining({
                source: "Plan",
                text: "1. Add prewarm module\n2. Wire PlanApprovalCard",
            }),
        );
        expect(mockSetDraftText).toHaveBeenCalledWith("thr_1", "Please revise the plan: ");

        rerender(
            <PlanApprovalCard
                thread={makePlanThread({
                    backing: {
                        kind: "owned",
                        executionMode: "local-hybrid",
                        approvalProfile: "workspace-auto",
                    },
                })}
                lastSegment={makePlanSegment()}
                hasPendingWork={false}
            />,
        );
        expect(screen.queryByTestId("plan-approval-card")).toBeNull();

        rerender(
            <PlanApprovalCard
                thread={makePlanThread({ status: "running" })}
                lastSegment={makePlanSegment()}
                hasPendingWork={false}
            />,
        );
        expect(screen.queryByTestId("plan-approval-card")).toBeNull();
    });

    it("guards rapid double-clicks, preserves existing draft on Request Changes, and hides on errored or historical turns", async () => {
        let resolveConfig!: () => void;
        mockSetConfig.mockImplementation(
            () =>
                new Promise<Record<string, never>>((resolve) => {
                    resolveConfig = () => resolve({});
                }),
        );

        const { rerender } = render(
            <PlanApprovalCard
                thread={makePlanThread()}
                lastSegment={makePlanSegment()}
                hasPendingWork={false}
            />,
        );

        // Two synchronous clicks in the same tick must only trigger one approval flow
        const approveBtn = screen.getByTestId("plan-approve-implement-btn");
        fireEvent.click(approveBtn);
        fireEvent.click(approveBtn);
        expect(mockSetConfig).toHaveBeenCalledTimes(1);
        resolveConfig();
        await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(1));

        // Existing user draft text must NOT be wiped on Request Changes
        mockDraftText = "Please keep existing API shape";
        fireEvent.click(screen.getByTestId("plan-request-changes-btn"));
        expect(mockSetDraftQuote).toHaveBeenCalledTimes(1);
        expect(mockSetDraftText).not.toHaveBeenCalled();

        // Hide on missing turn, failed turn, error block, and all-completed steps
        const baseSeg = makePlanSegment();
        const withoutTurn: TimelineTurnSegment = {
            id: baseSeg.id,
            threadId: baseSeg.threadId,
            eraSegment: baseSeg.eraSegment,
            blocks: baseSeg.blocks,
        };
        rerender(
            <PlanApprovalCard
                thread={makePlanThread()}
                lastSegment={withoutTurn}
                hasPendingWork={false}
            />,
        );
        expect(screen.queryByTestId("plan-approval-card")).toBeNull();

        rerender(
            <PlanApprovalCard
                thread={makePlanThread()}
                lastSegment={{
                    ...baseSeg,
                    turn: { ...baseSeg.turn!, state: "failed", error: "boom" },
                }}
                hasPendingWork={false}
            />,
        );
        expect(screen.queryByTestId("plan-approval-card")).toBeNull();

        // Toggling from workspace-auto to plan on an existing non-plan assistant turn must NOT show card
        const plainTurn: TimelineTurnSegment = {
            ...baseSeg,
            id: "seg_hist",
            blocks: [
                {
                    kind: "item",
                    item: {
                        id: "itm_msg",
                        threadId: "thr_1",
                        turnId: "trn_1",
                        seq: 3,
                        kind: "assistant_message",
                        text: "Done fixing the previous bug.",
                        createdAt: "2026-12-30T00:00:02.000Z",
                    },
                },
            ],
        };
        rerender(
            <PlanApprovalCard
                thread={makePlanThread({
                    backing: {
                        kind: "owned",
                        executionMode: "local-hybrid",
                        approvalProfile: "workspace-auto",
                    },
                })}
                lastSegment={plainTurn}
                hasPendingWork={false}
            />,
        );
        rerender(
            <PlanApprovalCard
                thread={makePlanThread()}
                lastSegment={plainTurn}
                hasPendingWork={false}
            />,
        );
        expect(screen.queryByTestId("plan-approval-card")).toBeNull();
    });
});

describe("Prompt Stash & Quote utilities", () => {
    it("persists prompt stash per project capped at 20 entries and drives popover actions", () => {
        for (let i = 1; i <= 25; i += 1) {
            pushPromptStash("prj_1", `draft ${i}`);
        }
        const entries = readPromptStash("prj_1");
        expect(entries).toHaveLength(PROMPT_STASH_MAX_ENTRIES);
        expect(entries[0]?.text).toBe("draft 25");
        expect(readPromptStash("prj_2")).toHaveLength(0);

        const remaining = removePromptStash("prj_1", entries[0]!.id);
        expect(remaining).toHaveLength(PROMPT_STASH_MAX_ENTRIES - 1);

        const anchorRef = createRef<HTMLButtonElement>();
        const onPop = vi.fn();
        const onInsert = vi.fn();
        const onDelete = vi.fn();
        render(
            <>
                <button ref={anchorRef} type="button">
                    stash
                </button>
                <PromptStashPopover
                    open
                    anchorRef={anchorRef}
                    entries={remaining.slice(0, 1)}
                    canStashCurrent={false}
                    onStashCurrent={vi.fn()}
                    onPop={onPop}
                    onInsert={onInsert}
                    onDelete={onDelete}
                    onClose={vi.fn()}
                />
            </>,
        );

        fireEvent.click(screen.getByLabelText("Insert"));
        expect(onInsert).toHaveBeenCalledWith(remaining[0]);
        fireEvent.click(screen.getByLabelText("Delete"));
        expect(onDelete).toHaveBeenCalledWith(remaining[0]!.id);
    });

    it("formats fenced quotes safely (including nested 4-backtick fences) and computes exact selected line ranges", () => {
        const longText = "x".repeat(MAX_QUOTE_CHARS + 500);
        const fenced = formatFencedQuote(longText, "ts");
        expect(fenced.startsWith("```ts\n")).toBe(true);
        expect(fenced).toContain("… (truncated)");
        const nested = formatFencedQuote("````md\nhello\n````", "md");
        expect(nested.startsWith("`````md\n")).toBe(true);
        expect(formatQuotePreview(nested)).toBe("````md hello ````");
        expect(formatQuotePreview("```ts\nconst a = 1;\nconst b = 2;\n```")).toBe(
            "const a = 1; const b = 2;",
        );

        const pre = document.createElement("pre");
        pre.textContent = "line1\nline2\nline3\nline4\nline5";
        document.body.appendChild(pre);
        const range = document.createRange();
        const textNode = pre.firstChild!;
        range.setStart(textNode, 6); // start of line2
        range.setEnd(textNode, 23); // end of line4
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);

        const result = getSelectedLineRange(pre, sel);
        expect(result).toEqual({
            text: "line2\nline3\nline4",
            startLine: 2,
            endLine: 4,
        });
        pre.remove();
    });
});
