import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ChatComposer } from "../src/components/chat/ChatComposer.js";
import { ChatView } from "../src/components/chat/ChatView.js";
import * as T from "./WebTestSupport.js";

describe("Mobile-First Harness WebUI Redesign", () => {
    it("opens ChatComposer mobile + options bottom sheet with quick actions, model picker, branch slot, and permissions", async () => {
        const [onChangeApprovalProfile, onChangeExecutionMode, onLeftAction] = [
            vi.fn(),
            vi.fn(),
            vi.fn(),
        ];
        const baseProps = T.makeComposerProps({
            draftKey: "mobile-sheet-test",
            selectedModel: "gpt-5.4",
            reasoningEffort: "high",
            globalSettings: DEFAULT_GLOBAL_SETTINGS,
            isRemoteWorkspace: true,
            instanceName: "aromatic-pc",
            leftActionLabel: "New project",
            branchSlot: <div data-testid="mobile-branch-slot">aromatic-pc · feat/mobile</div>,
            onLeftAction,
            onChangeApprovalProfile,
            onChangeExecutionMode,
            onUploadAttachment: vi.fn(async () => ({
                id: "att-1",
                name: "demo.txt",
                mimeType: "text/plain",
                size: 4,
                url: "/api/attachments/att-1",
            })),
        });
        const { rerender } = render(<ChatComposer {...baseProps} />);

        T.noId("composer-mobile-sheet");
        T.clickId("composer-mobile-options-btn");

        const sheet = T.byId("composer-mobile-sheet");
        T.hasId("mobile-sheet-attach-btn", sheet);
        T.idHas("mobile-branch-slot", "aromatic-pc · feat/mobile", sheet);

        // Permissions & Execution Mode controls directly inside the bottom sheet
        const perms = T.byId("mobile-sheet-permissions", sheet);
        T.clickRole("radio", "Full Auto", perms);
        expect(onChangeApprovalProfile).toHaveBeenCalledWith("full-auto");
        T.clickRole("radio", "Off", perms);
        expect(onChangeExecutionMode).toHaveBeenCalledWith("devshell-disabled");

        // Re-render with devshell-disabled on remote workspace to verify remote warning renders in sheet
        rerender(
            <ChatComposer
                {...baseProps}
                approvalProfile="full-auto"
                executionMode="devshell-disabled"
            />,
        );
        T.idHas(
            "composer-mobile-sheet",
            /Remote workspace: DevShell off disables remote file\/shell access/i,
        );

        // Model & Thinking row closes the options sheet and opens ModelPickerPopover
        T.clickId("mobile-sheet-model-btn");
        T.noId("composer-mobile-sheet");
        expect(await screen.findByTestId("model-picker-popover")).toBeInTheDocument();

        // Reopen and dismiss via Escape and backdrop
        T.clickId("composer-mobile-options-btn");
        T.hasId("composer-mobile-sheet");
        fireEvent.keyDown(window, { key: "Escape" });
        T.noId("composer-mobile-sheet");

        T.clickId("composer-mobile-options-btn");
        T.clickId("composer-mobile-sheet-backdrop");
        T.noId("composer-mobile-sheet");
    });

    it("renders AGY-style ChatView mobile header subtitle, sheet activity pill, and ⋮ overflow menu", () => {
        const [
            onToggleSheet,
            onToggleDetails,
            onToggleTerminal,
            onOpenCommandPalette,
            onOpenProjectSettings,
            onCopyPath,
            onAbortThread,
        ] = Array.from({ length: 7 }, () => vi.fn());
        const props = T.makeChatViewProps({
            activeThread: T.makeThread({ runState: "running" }),
            diffFiles: [
                { path: "src/a.ts", status: "modified", additions: 2, deletions: 1 },
                { path: "src/b.ts", status: "added", additions: 5, deletions: 0 },
            ],
            pendingApprovals: [
                {
                    id: "apr-1",
                    threadId: "t-main",
                    threadPath: "/s1/main",
                    turnId: "turn-1",
                    toolName: "ds_bash_run",
                    summary: "Run tests",
                    status: "pending",
                    createdAt: T.NOW,
                },
            ],
            onToggleSheet,
            onToggleDetails,
            onToggleTerminal,
            onOpenCommandPalette,
            onOpenProjectSettings,
            onCopyPath,
            onAbortThread,
        });

        render(<ChatView {...props} />);

        // 2-line project subtitle + live status
        const sub = T.byId("topbar-mobile-sub");
        T.hasTexts(sub, "app-repo", "Running...");
        T.click(sub);
        expect(onOpenProjectSettings).toHaveBeenCalledWith("proj-1", "general");

        // Compact sheet activity pill shows combined count (2 diffs + 1 approval = 3)
        const pill = T.byId("mobile-sheet-pill");
        expect(pill).toHaveTextContent("3");
        T.click(pill);
        expect(onToggleSheet).toHaveBeenCalledTimes(1);

        // ⋮ overflow menu triggers Inbox, Details, Terminal, Palette, Copy Path, Project Settings, and Stop
        T.clickId("mobile-header-more-btn");
        const menu = T.byId("mobile-header-menu");
        expect(within(menu).getByRole("menuitem", { name: /Inbox/i })).toHaveTextContent("1");
        T.clickRole("menuitem", /Inbox/i, menu);
        T.noId("mobile-header-menu");
        T.hasId("inbox-popover");

        const pickMenu = (name: string) => {
            T.clickId("mobile-header-more-btn");
            T.clickRole("menuitem", name, T.byId("mobile-header-menu"));
        };
        for (const [label, fn, expected] of [
            ["Thread details", onToggleDetails, undefined],
            ["Terminal drawer", onToggleTerminal, undefined],
            ["Command palette", onOpenCommandPalette, undefined],
            ["Copy Path", onCopyPath, props.activeThread!.path],
            ["Stop run", onAbortThread, props.activeThread!.id],
        ] as const) {
            pickMenu(label);
            if (expected === undefined) expect(fn).toHaveBeenCalledTimes(1);
            else expect(fn).toHaveBeenCalledWith(expected);
        }
    });

    it("supports full-screen SettingsModal mobile scope header, search toggle, and horizontal tab navigation", async () => {
        const { unmount } = T.renderHarnessApp({ viewportWidth: 390 });
        T.keyDown(window, ",", { ctrlKey: true });

        const modal = await screen.findByTestId("settings-modal");
        const nav = modal.querySelector(".settings-nav") as HTMLElement;
        expect(nav).not.toHaveClass("settings-nav--compact-open");

        // Filler words have dedicated class so <= 640px CSS hides them cleanly
        expect(modal.querySelectorAll(".settings-scope-filler")).toHaveLength(2);

        // Mobile search button in scope header toggles inline search box
        const searchBtn = T.byId("settings-mobile-search-btn", modal);
        T.click(searchBtn);
        expect(nav).toHaveClass("settings-nav--compact-open");
        expect(searchBtn).toHaveAttribute("aria-pressed", "true");

        T.fillPh("Search settings...", "Theme", nav);
        T.clickRole("option", /Theme & Appearance/i, nav);
        await waitFor(() => expect(nav).not.toHaveClass("settings-nav--compact-open"));

        // Horizontal tabs switch sections smoothly
        T.clickRole("tab", /Environments/i, nav);
        expect(within(nav).getByRole("tab", { name: /Environments/i })).toHaveAttribute(
            "aria-selected",
            "true",
        );

        unmount();

        // Verify zh-CN translations for new mobile strings
        T.withLocale("zh-CN", () => {
            const { unmount: unmountZh } = render(<ChatView {...T.makeChatViewProps()} />);
            for (const label of ["工作区动态", "更多操作", "输入选项"]) {
                expect(screen.getByLabelText(label)).toBeInTheDocument();
            }
            unmountZh();
        });
    });
});
