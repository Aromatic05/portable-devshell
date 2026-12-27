import type { UploadAttachmentInput } from "@portable-devshell/harness-client-runtime";
import {
    DEFAULT_GLOBAL_SETTINGS,
    type AttachmentRecord,
    type StepItem,
    type TurnRecord,
    type UserQuestionRecord,
    type WsClientMessage,
} from "@portable-devshell/harness-contracts";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ChatComposer } from "../src/components/chat/ChatComposer.js";
import { ChatView } from "../src/components/chat/ChatView.js";
import { ComposerPermissionsPopover } from "../src/components/chat/ComposerPermissionsPopover.js";
import { NewThreadModal } from "../src/components/modals/NewThreadModal.js";
import { Sidebar } from "../src/components/sidebar/Sidebar.js";
import {
    DEFAULT_HARNESS_FALLBACK_URL,
    buildThreadRoutePath,
    getStoredToken,
    parseRouteLocation,
    resolveHarnessEndpoints,
    slugifyProject,
} from "../src/lib/endpoint.js";
import { initTheme } from "../src/lib/theme.js";
import * as T from "./WebTestSupport.js";

describe("AppCore: Endpoints, Sidebar, Composer, Popovers, Shortcuts & Mobile", () => {
    it("resolves HTTP/WS/RPC endpoints and strips ?token= from browser history", () => {
        expect(DEFAULT_HARNESS_FALLBACK_URL).toBe("http://127.0.0.1:17920/");
        for (const [href, baseUrl, wsUrl, rpcUrl] of [
            [
                "http://127.0.0.1:17920/",
                "http://127.0.0.1:17920",
                "ws://127.0.0.1:17920/ws",
                "ws://127.0.0.1:17920/rpc",
            ],
            [
                "https://dev.example.com/web/extensions/harness/index.html",
                "https://dev.example.com/web/extensions/harness",
                "wss://dev.example.com/web/extensions/harness/ws",
                "wss://dev.example.com/web/extensions/harness/rpc",
            ],
        ] as const) {
            expect(resolveHarnessEndpoints(href)).toMatchObject({ baseUrl, wsUrl, rpcUrl });
        }
        window.history.replaceState(null, "", "/web/harness/?token=secret-tok-42&foo=1");
        const spy = vi.spyOn(window.history, "replaceState");
        expect(resolveHarnessEndpoints().token).toBe("secret-tok-42");
        expect(getStoredToken()).toBe("secret-tok-42");
        expect(spy).toHaveBeenCalled();
        expect(window.location.search).not.toContain("token=");
        expect(window.location.search).toContain("foo=1");
        spy.mockRestore();
        const projs = [
            { id: "p-111111", name: "Portable DevShell" },
            { id: "p-222222", name: "Portable DevShell" },
            { id: "p-333333", name: "My App" },
        ];
        expect(slugifyProject(projs[2]!, projs)).toBe("my-app");
        expect(slugifyProject(projs[0]!, projs)).toBe("portable-devshell-p-1111");
        expect(buildThreadRoutePath("/web/extensions/harness", "my-app", "t-1")).toBe(
            "/web/extensions/harness/my-app/t-1",
        );
        expect(
            parseRouteLocation(
                { pathname: "/web/extensions/harness/my-app/t-1", hash: "" },
                "/web/extensions/harness",
            ),
        ).toEqual({ projectRef: "my-app", threadId: "t-1" });
        expect(parseRouteLocation({ pathname: "/", hash: "#thread=t-legacy" }, "")).toEqual({
            threadId: "t-legacy",
        });
    });

    it("renders Explorer-style collapsible subagent tree, turn work folding, and syntax-highlighted code", () => {
        initTheme();
        T.renderHarnessApp();
        T.hasTexts(undefined, "DevShell Harness");
        T.noId("connection-alert-dot");
        const tree = screen.getByRole("tree", { name: "Session threads" });
        T.hasTexts(tree, "portable-devshell", "Build Harness WebUI", "codex-review");
        const toggleBtn = within(tree).getByRole("button", {
            name: "Collapse subagents for Build Harness WebUI",
        });
        expect(toggleBtn).toHaveTextContent("1");
        T.click(toggleBtn);
        expect(within(tree).queryByText("codex-review")).not.toBeInTheDocument();
        T.clickBtn("Expand subagents for Build Harness WebUI", tree);
        T.hasTexts(tree, "codex-review");
        T.hasTexts(
            T.byId("turn-work-group"),
            /Working/i,
            /Edited 1 file and 1 other action/i,
            "src/App.tsx",
        );
        expect(screen.getByText("const")).toHaveClass("tok-kw");
        expect(screen.getByRole("button", { name: /Restore checkpoint/i })).toBeEnabled();
    });

    it("renders Sidebar + Project entry points, friendly model/driver labels, and bot badges", () => {
        const onOpenNewProject = vi.fn();
        const onCloseMobile = vi.fn();
        const agyCfg = { name: "Antigravity (agy)", driver: "acp" as const, model: undefined };
        const agy = T.makeDriver({
            config: { ...agyCfg, id: "agy-acp" },
            models: [
                {
                    id: "gemini-neon",
                    label: "Gemini Neon",
                    isDefault: true,
                    contextWindow: 1_000_000,
                },
            ],
        });
        const agyPlain = T.makeDriver({ config: { ...agyCfg, id: "agy-acp-plain" }, models: [] });
        render(
            <Sidebar
                {...T.makeSidebarProps({
                    threads: [
                        T.makeThread({
                            id: "t-user-1",
                            driverInstanceId: "agy-acp",
                            driverKind: "acp",
                            model: "gemini-neon",
                        }),
                        T.makeThread({
                            id: "t-plain",
                            sid: "s2",
                            path: "/s2/main",
                            title: "Fallback",
                            driverInstanceId: "agy-acp-plain",
                            driverKind: "acp",
                            model: undefined,
                        }),
                        T.makeThread({
                            id: "t-bot-1",
                            sid: "s3",
                            path: "/s3/bot",
                            origin: "bot",
                            isBot: true,
                            title: "Release Guard",
                        }),
                    ],
                    drivers: [agy, agyPlain],
                    activeThreadId: "t-user-1",
                    botsCount: 2,
                    runningBotsCount: 2,
                    botSessionsCount: 1,
                    mobileOpen: true,
                    onOpenBots: vi.fn(),
                    onOpenNewProject,
                    onCloseMobile,
                })}
            />,
        );
        T.clickBtn("Open or create project");
        expect(onOpenNewProject).toHaveBeenCalledTimes(1);
        expect(onCloseMobile).toHaveBeenCalledTimes(1);
        const hdr = T.byId("sidebar-projects-header");
        T.hasTexts(hdr, "PROJECTS");
        T.clickId("sidebar-projects-add-btn", hdr);
        expect(onOpenNewProject).toHaveBeenCalledTimes(2);
        expect(T.byId("thread-bot-badge-t-bot-1")).toBeInTheDocument();
        T.noId("thread-bot-badge-t-user-1");
        expect(T.byId("sidebar-bots-btn")).toHaveTextContent("1 · 2 live");
        expect(screen.getByTitle("Gemini Neon")).toBeInTheDocument();
        expect(screen.getByTitle("Antigravity (agy)")).toBeInTheDocument();
        expect(screen.queryByTitle("ACP")).not.toBeInTheDocument();
    });

    it("supports approval banner overflow rules (approve_rule / approve_project_rule) and queued turn Edit / Cancel", async () => {
        const { socket } = T.renderHarnessApp();
        const banner = T.byId("approval-banner");
        T.noId("approval-input-payload", banner);
        T.clickBtn(/Details/i, banner);
        T.idHas("approval-input-payload", "pnpm test", banner);
        for (const [label, decision] of [
            [/Allow Similar/i, "approve_rule"],
            [/Allow in Project/i, "approve_project_rule"],
        ] as const) {
            T.clickBtn("More approval rules", banner);
            T.clickRole("menuitem", label, T.byId("approval-rules-menu", banner));
            await socket.wait({
                type: "approval.resolve",
                approvalId: "apr-1",
                decision,
                rulePattern: "pnpm *",
                ruleLabel: "Allow `pnpm *` commands",
            });
        }
        const q = T.byId("queued-turns-banner");
        T.hasTexts(q, "Verify responsive layout after tests");
        T.clickBtn("Edit queued turn turn-q1", q);
        T.fillLabel("Edit queued message", "Verify mobile drawer layout", q);
        T.clickBtn("Save", q);
        socket.has({
            type: "thread.edit_queued_turn",
            threadId: "t-main",
            turnId: "turn-q1",
            message: "Verify mobile drawer layout",
        });
        T.clickBtn("Cancel queued turn turn-q1", q);
        socket.has({ type: "thread.cancel_queued_turn", threadId: "t-main", turnId: "turn-q1" });
    });

    it("operates ModelPickerPopover and independent 2D ComposerPermissionsPopover with mutual exclusion & remote warning", async () => {
        const { socket } = T.renderHarnessApp({
            globalSettings: {
                defaultApprovalProfile: "workspace-auto",
                defaultExecutionMode: "local-hybrid",
            },
        });
        const permSummary = T.byId("composer-perm-summary");
        expect(permSummary).toHaveClass("composer-perm-summary--custom");
        expect(permSummary).toHaveTextContent(/Supervised.*Hybrid/);
        T.click(permSummary);
        const perm = T.byId("composer-perm-popover");
        T.noId("model-picker-popover");
        for (const [radio, patch] of [
            ["Full DevShell", { executionMode: "devshell-strict" }],
            ["Off", { executionMode: "devshell-disabled" }],
            ["Plan", { approvalProfile: "plan" }],
            [/^Workspace$/i, { approvalProfile: "workspace-auto" }],
        ] as const) {
            T.clickRole("radio", radio, perm);
            socket.has({ type: "thread.update", threadId: "t-main", ...patch });
        }
        T.clickBtn("Select model and thinking level");
        const picker = await screen.findByTestId("model-picker-popover");
        T.noId("composer-perm-popover");
        T.clickRole("tab", "Codex CLI", picker);
        T.hasTexts(picker, "Codex Max");
        T.fillLabel("Search models", "max", picker);
        expect(within(picker).queryByText("o4-mini")).not.toBeInTheDocument();
        T.clickBtn("Favorite codex-max", picker);
        socket.has({
            type: "favorites.toggle",
            driverInstanceId: "drv-codex",
            model: "codex-max",
        });
        T.clickRole("option", /Codex Max/i, picker);
        socket.has({
            type: "thread.switch_driver",
            threadId: "t-main",
            driverInstanceId: "drv-codex",
            model: "codex-max",
        });
        T.clickRole("radio", "High", picker);
        socket.has({ type: "thread.update", threadId: "t-main", reasoningEffort: "high" });
        render(
            <ComposerPermissionsPopover
                open
                approvalProfile="workspace-auto"
                executionMode="devshell-disabled"
                supportsStrictMode={false}
                isRemoteWorkspace
                onClose={vi.fn()}
                onChangeApprovalProfile={vi.fn()}
                onChangeExecutionMode={vi.fn()}
            />,
        );
        expect(screen.getByRole("radio", { name: "Full DevShell" })).toBeDisabled();
        T.idHas(
            "composer-perm-remote-warning",
            /Remote workspace: DevShell off disables remote file\/shell access/i,
        );
    });

    it("handles composer slash trigger (/compact), Enter (steer), Alt+Enter (follow-up), and ignores CJK IME Enter", () => {
        const { socket } = T.renderHarnessApp();
        const input = screen.getByLabelText("Message prompt");
        fireEvent.change(input, { target: { value: "/comp", selectionStart: 5 } });
        T.hasTexts(T.byId("composer-trigger-popover"), "/compact");
        T.keyDown(input, "Enter");
        socket.has({ type: "thread.compact", threadId: "t-main" });
        const before = socket.commands.length;
        T.typeIn(input, "Focus on accessibility first");
        T.keyDown(input, "Enter", { keyCode: 229 });
        expect(socket.commands).toHaveLength(before);
        T.keyDown(input, "Enter");
        socket.has(T.sendCmd("t-main", "Focus on accessibility first", "steer"));
        T.typeIn(input, "Then run build check");
        T.keyDown(input, "Enter", { altKey: true });
        socket.has(T.sendCmd("t-main", "Then run build check", "followUp"));
    });

    it("applies GlobalSettings (layout, mod-enter, queue, hideSuccessful, autoCompact) and zen/NewThreadModal defaults", async () => {
        const items = [
            T.msgStep("user_message", "u1", "Check build", 1),
            T.msgStep("thinking", "th1", "Checking repository scripts", 2),
            T.toolStep("tc-ok", "ds_file_read", { path: "package.json" }, { seq: 3, output: "{}" }),
            T.toolStep(
                "tc-fail",
                "ds_bash_run",
                { command: "pnpm lint" },
                { seq: 4, status: "failed", error: "Lint failed" },
            ),
            T.msgStep("assistant_message", "a1", "Build finished with lint warnings.", 5),
        ];
        const { container, socket, unmount } = T.renderHarnessApp({
            threads: [
                T.makeThread({
                    runState: "running",
                    latestInputTokens: 60_000,
                    latestCachedTokens: 20_000,
                    latestOutputTokens: 4_000,
                    totalTokens: 84_000,
                }),
            ],
            items,
            pendingApprovals: [],
            toolSurfaceStats: {
                directCount: 4,
                searchableCount: 18,
                exposureMode: "deferred",
                devshellEnabled: true,
            },
            globalSettings: {
                chatWidth: "wide",
                wordWrap: false,
                sendShortcut: "mod-enter",
                followUpBehavior: "queue",
                toolCallVisibility: "hideSuccessful",
                autoCompactThresholdPct: 80,
            },
        });
        const shell = container.querySelector(".workspace-shell");
        expect(shell).toHaveAttribute("data-chat-width", "wide");
        expect(shell).toHaveAttribute("data-word-wrap", "off");
        const work = T.byId("turn-work-group");
        T.hasTexts(work, "Lint failed");
        expect(work.querySelector('[data-tool-name="ds_bash_run"]')).toBeInTheDocument();
        expect(work.querySelector('[data-tool-name="ds_file_read"]')).not.toBeInTheDocument();
        const details = await screen.findByTestId("thread-details-card");
        const title = T.byId("details-context-meter", details).getAttribute("title");
        expect(title).toContain("Auto-compact threshold: 80%");
        expect(title).toContain("Tools: 4 direct · 18 searchable");
        expect(details.querySelector<HTMLElement>(".details-context-tick")?.style.left).toBe("80%");
        const input = screen.getByLabelText("Message prompt");
        T.typeIn(input, "Queued follow-up");
        T.keyDown(input, "Enter");
        expect(socket.commands).toHaveLength(0);
        T.keyDown(input, "Enter", { ctrlKey: true });
        socket.has(T.sendCmd("t-main", "Queued follow-up", "followUp"));
        unmount();

        T.renderHarnessApp({
            threads: [T.makeThread()],
            items,
            pendingApprovals: [],
            globalSettings: { toolCallVisibility: "zen" },
        });
        T.noId("turn-work-group");
        T.hasTexts(undefined, "Check build", "Build finished with lint warnings.");
        const onSubmit = vi.fn(async () => undefined);
        render(
            <NewThreadModal
                open
                projects={[
                    T.makeProject({
                        name: "app-repo",
                        target: { instance: "local", path: "/repo/app" },
                        defaultApprovalProfile: undefined,
                        defaultExecutionMode: undefined,
                    }),
                ]}
                drivers={[]}
                globalSettings={{
                    ...DEFAULT_GLOBAL_SETTINGS,
                    defaultApprovalProfile: "full-auto",
                    defaultExecutionMode: "devshell-disabled",
                    defaultWorktree: true,
                }}
                onClose={vi.fn()}
                onSubmit={onSubmit}
            />,
        );
        T.hasTexts(undefined, "DevShell Off", /Default \(Full Auto\)/i);
        T.clickBtn("Start Session");
        await waitFor(() =>
            expect(onSubmit).toHaveBeenCalledWith(
                expect.objectContaining({
                    projectId: "proj-1",
                    approvalProfile: "full-auto",
                    executionMode: "devshell-disabled",
                    worktree: true,
                }),
            ),
        );
    });

    it("supports Command Palette (Ctrl+K, + Add Project browser), ShortcutsModal (Ctrl+/), and FindBar (Ctrl+F)", async () => {
        const { client, unmount } = T.renderHarnessApp();
        T.keyDown(window, "f", { ctrlKey: true });
        const fb = T.byId("find-bar");
        const fi = within(fb).getByLabelText("Find in conversation");
        T.typeIn(fi, "useStableCallback");
        T.hasTexts(fb, "1 / 1");
        T.keyDown(fi, "Escape");
        T.noId("find-bar");

        T.keyDown(window, "/", { ctrlKey: true });
        T.hasTexts(
            await screen.findByTestId("shortcuts-modal"),
            "Navigation",
            "Composer",
            "Panels",
            "Command Palette",
        );
        T.keyDown(window, "Escape");
        await waitFor(() => T.noId("shortcuts-modal"));

        T.keyDown(window, "k", { ctrlKey: true });
        const pal1 = await screen.findByTestId("command-palette");
        T.fillLabel("Search commands, projects, and sessions", "Keyboard Shortcuts", pal1);
        T.click(within(pal1).getByText("Keyboard Shortcuts"));
        expect(await screen.findByTestId("shortcuts-modal")).toBeInTheDocument();
        act(() => {
            T.keyDown(window, "Escape");
        });
        await waitFor(() => T.noId("shortcuts-modal"));

        T.keyDown(window, "k", { ctrlKey: true });
        const pal2 = await screen.findByTestId("command-palette");
        const inp2 = within(pal2).getByLabelText("Search commands, projects, and sessions");
        T.typeIn(inp2, "codex-review");
        T.hasTexts(pal2, "Codex Diff Review");
        T.keyDown(inp2, "Enter");
        T.noId("command-palette");
        expect(client.getSnapshot().activeThreadId).toBe("t-child");
        unmount();

        const { socket } = T.renderHarnessApp({ emptyWorkspace: true });
        T.clickBtn("Add project");
        const addPal = await screen.findByTestId("command-palette");
        T.click(within(addPal).getByText("Browse folder"));
        await waitFor(() => T.hasTexts(addPal, "sandbox-app"));
        T.clickBtn(/^Add/i, addPal);
        await socket.waitMatch({
            type: "project.create",
            target: expect.objectContaining({ instance: "local", path: "/home/dev" }),
        });
    });

    it("supports Launchpad scratch CTA, Ctrl+Alt+N, 0-project prompt submission, and dark/light theme persistence", async () => {
        initTheme();
        expect(document.documentElement.dataset.theme).toBe("dark");
        const { socket } = T.renderHarnessApp({
            emptyWorkspace: true,
            onCommandResult: (c) =>
                c.type === "project.open_scratch"
                    ? { projectId: "proj-scratch", path: "/tmp/scratch", created: true }
                    : c.type === "thread.create"
                      ? { threadId: "t-scratch-1" }
                      : undefined,
        });
        const toggleTheme = () => act(() => void T.clickBtn("Toggle theme"));
        toggleTheme();
        expect(document.documentElement.dataset.theme).toBe("light");
        expect(globalThis.localStorage.getItem("devshell.harness.theme")).toBe("light");
        toggleTheme();
        expect(document.documentElement.dataset.theme).toBe("dark");
        T.idHas("launchpad-scratch-cta", "Or start without a project");
        T.clickId("launchpad-scratch-cta");
        await socket.wait({ type: "project.open_scratch", instance: "local" });
        T.keyDown(window, "n", { ctrlKey: true, altKey: true });
        await waitFor(() =>
            expect(
                socket.commands.filter((c) => c.type === "project.open_scratch").length,
            ).toBeGreaterThanOrEqual(2),
        );
        const input = screen.getByLabelText("Message prompt");
        T.typeIn(input, "Bootstrap a quick script");
        T.keyDown(input, "Enter");
        await socket.wait(T.sendCmd("t-scratch-1", "Bootstrap a quick script", "followUp"));
    });

    it("handles narrow viewport backdrops, mobile edge swipe (ignoring <pre>), and ChatView Inbox/Details mutual exclusion", async () => {
        const { unmount } = T.renderHarnessApp({ viewportWidth: 768 });
        T.noId("thread-details-card");
        T.clickBtn("Toggle workspace sheet");
        expect(await screen.findByTestId("workspace-sheet")).toBeInTheDocument();
        T.clickId("sheet-backdrop");
        T.noId("workspace-sheet");
        T.clickBtn("Open sidebar");
        T.clickId("sidebar-backdrop");
        T.noId("sidebar-backdrop");
        unmount();

        const { container, unmount: unmountMobile } = T.renderHarnessApp({ viewportWidth: 375 });
        const shell = container.querySelector(".workspace-shell") as HTMLElement;
        const swipe = (el: Element, x1: number, x2: number) => {
            fireEvent.touchStart(el, { touches: [{ clientX: x1, clientY: 180 }] });
            fireEvent.touchEnd(el, { changedTouches: [{ clientX: x2, clientY: 182 }] });
        };
        swipe(shell, 12, 110);
        expect(T.byId("sidebar-backdrop")).toBeInTheDocument();
        swipe(shell, 200, 100);
        T.noId("sidebar-backdrop");
        const pre = shell.appendChild(document.createElement("pre"));
        swipe(pre, 10, 120);
        T.noId("sidebar-backdrop");
        pre.remove();
        unmountMobile();

        const [onCloseDetails, onToggleDetails, onResync] = [vi.fn(), vi.fn(), vi.fn()];
        const props = T.makeChatViewProps({ onCloseDetails, onToggleDetails, onResync });
        const { rerender } = render(
            <ChatView {...props} connectionState="reconnecting" detailsOpen />,
        );
        T.idHas("connection-status-pill", "Reconnecting...");
        T.clickId("connection-status-pill");
        expect(onResync).toHaveBeenCalledTimes(1);
        T.clickId("inbox-popover-trigger");
        expect(onCloseDetails).toHaveBeenCalledTimes(1);
        expect(T.byId("inbox-popover")).toBeInTheDocument();
        rerender(<ChatView {...props} connectionState="connected" detailsOpen={false} />);
        T.noId("connection-status-pill");
        T.noId("thread-details-card");
        T.clickBtn("Toggle thread details");
        expect(onToggleDetails).toHaveBeenCalledTimes(1);
        T.noId("inbox-popover");
    });

    it("renders pending UserQuestionRecord with options + free-text input and dispatches question.answer", async () => {
        const { socket } = T.renderHarnessApp({ pendingApprovals: [], autoAck: false });
        const mkQ = (id: string, o: Partial<UserQuestionRecord>): UserQuestionRecord => ({
            id,
            threadId: "t-main",
            turnId: "turn-1",
            source: "driver",
            prompt: "",
            allowFreeText: true,
            status: "pending",
            createdAt: T.NOW,
            ...o,
        });
        const q1 = mkQ("q-web-1", {
            header: "Deployment Target",
            prompt: "Where should we deploy this build?",
            options: [
                { id: "staging", label: "Staging", description: "Pre-prod" },
                { id: "prod", label: "Production", description: "Live" },
            ],
        });
        socket.emitEventDelta([
            { threadId: "t-main", event: { type: "question.requested", question: q1 } },
        ]);
        const banner = await screen.findByTestId("question-banner");
        T.hasTexts(banner, "Deployment Target", "Where should we deploy this build?");
        expect(within(banner).getByRole("button", { name: /^Production/i })).toBeInTheDocument();
        expect(T.byId("inbox-popover-trigger")).toHaveAttribute(
            "aria-label",
            expect.stringContaining("1 pending"),
        );

        const lastAns = () =>
            [...socket.sent]
                .reverse()
                .find(
                    (m): m is Extract<WsClientMessage, { type: "command" }> =>
                        m.type === "command" && m.command.type === "question.answer",
                );
        T.clickBtn(/^Staging/i, banner);
        const m1 = lastAns();
        expect(m1?.command).toEqual({
            type: "question.answer",
            questionId: "q-web-1",
            selectedOptionIds: ["staging"],
        });
        act(() =>
            socket.emitMessage({
                type: "command_ack",
                requestId: m1!.requestId,
                result: { ok: true },
            }),
        );

        const q2 = mkQ("q-web-2", { turnId: "turn-2", prompt: "Enter custom release tag" });
        socket.emitEventDelta([
            {
                threadId: "t-main",
                event: { type: "question.resolved", question: { ...q1, status: "answered" } },
            },
            { threadId: "t-main", event: { type: "question.requested", question: q2 } },
        ]);
        const banner2 = await screen.findByTestId("question-banner");
        T.fillLabel("Reply to agent question", "v2.4.0-rc1", banner2);
        T.clickBtn(/Submit/i, banner2);
        const m2 = lastAns();
        expect(m2?.command).toEqual({
            type: "question.answer",
            questionId: "q-web-2",
            answer: "v2.4.0-rc1",
        });
        act(() =>
            socket.emitMessage({
                type: "command_ack",
                requestId: m2!.requestId,
                result: { ok: true },
            }),
        );
    });

    it("opens Launchpad directly without modal on project +, supports inline worktree toggle & parallel launch", async () => {
        const { socket } = T.renderHarnessApp({
            onCommandResult: (c) =>
                c.type === "thread.create" ? { threadId: "t-zero-modal" } : undefined,
        });
        T.clickBtn("New session in portable-devshell");
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        T.hasTexts(undefined, "What would you like to build in portable-devshell?");
        const prompt = screen.getByLabelText("Message prompt");
        expect(document.activeElement).toBe(prompt);

        const wtToggle = T.byId("launchpad-worktree-toggle");
        expect(wtToggle).toHaveAttribute("aria-pressed", "false");
        T.click(wtToggle);
        expect(wtToggle).toHaveAttribute("aria-pressed", "true");
        expect(wtToggle).toHaveTextContent("Git worktree");

        T.clickId("launchpad-parallel-cta");
        expect(await screen.findByRole("dialog")).toBeInTheDocument();
        T.keyDown(window, "Escape");
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

        T.typeIn(prompt, "Ship zero-modal launch");
        T.keyDown(prompt, "Enter");
        await socket.waitMatch({
            type: "thread.create",
            projectId: "proj-1",
            worktree: true,
        });
        await socket.wait(T.sendCmd("t-zero-modal", "Ship zero-modal launch", "followUp"));
    });

    it("shows optimistic objectURL attachment previews immediately and uploads binary files concurrently", async () => {
        const origCreate = URL.createObjectURL;
        const origRevoke = URL.revokeObjectURL;
        let urlIdx = 0;
        const createSpy = vi.fn(() => `blob:mock-preview-${++urlIdx}`);
        const revokeSpy = vi.fn();
        URL.createObjectURL = createSpy;
        URL.revokeObjectURL = revokeSpy;

        try {
            const pendingResolvers: Array<(rec: AttachmentRecord) => void> = [];
            const onUploadAttachment = vi.fn(
                (_input: UploadAttachmentInput) =>
                    new Promise<AttachmentRecord>((resolve) => {
                        pendingResolvers.push(resolve);
                    }),
            );
            const onSend = vi.fn();
            const { container } = render(
                <ChatComposer
                    {...T.makeComposerProps({
                        draftKey: "composer-opt-upload-test",
                        canSteer: false,
                        leftActionLabel: "New",
                        onLeftAction: vi.fn(),
                        onUploadAttachment,
                        onSend,
                    })}
                />,
            );

            const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
            const imgFile = new File(["fake-png"], "shot.png", { type: "image/png" });
            const txtFile = new File(["hello"], "notes.txt", { type: "text/plain" });
            fireEvent.change(fileInput, { target: { files: [imgFile, txtFile] } });

            const pendingChips = screen.getAllByTestId("attachment-chip-pending");
            expect(pendingChips).toHaveLength(2);
            const thumb = screen.getByAltText("shot.png") as HTMLImageElement;
            expect(thumb.src).toContain("blob:mock-preview-1");
            expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();

            await waitFor(() => expect(onUploadAttachment).toHaveBeenCalledTimes(2));
            for (const call of onUploadAttachment.mock.calls) {
                expect("file" in call[0]).toBe(true);
                expect("dataBase64" in call[0]).toBe(false);
            }

            await act(async () => {
                pendingResolvers[0]!({
                    id: "att-1",
                    name: "shot.png",
                    mimeType: "image/png",
                    size: 8,
                    url: "/api/attachments/att-1",
                });
                pendingResolvers[1]!({
                    id: "att-2",
                    name: "notes.txt",
                    mimeType: "text/plain",
                    size: 5,
                    url: "/api/attachments/att-2",
                });
            });

            await waitFor(() =>
                expect(screen.getAllByTestId("attachment-chip-ready")).toHaveLength(2),
            );
            const sendBtn = screen.getByRole("button", { name: "Send message" });
            expect(sendBtn).toBeEnabled();
            T.click(sendBtn);
            expect(onSend).toHaveBeenCalledWith(
                "",
                "followUp",
                expect.arrayContaining([
                    expect.objectContaining({ id: "att-1", name: "shot.png" }),
                    expect.objectContaining({ id: "att-2", name: "notes.txt" }),
                ]),
            );
            expect(revokeSpy).toHaveBeenCalledWith("blob:mock-preview-1");
        } finally {
            URL.createObjectURL = origCreate;
            URL.revokeObjectURL = origRevoke;
        }
    });

    it("renders TurnMinimap with hover preview and auto-collapses older turns with click & FindBar expand", async () => {
        const turns: TurnRecord[] = [];
        const items: StepItem[] = [];
        for (let i = 1; i <= 8; i += 1) {
            const turnId = `turn-${i}`;
            turns.push(T.makeTurn({ id: turnId, inputText: `Prompt number ${i}` }));
            items.push(
                {
                    ...T.msgStep("user_message", `u-${i}`, `Prompt number ${i}`, i * 2 - 1),
                    turnId,
                },
                {
                    ...T.msgStep(
                        "assistant_message",
                        `a-${i}`,
                        `Detailed assistant answer token-${i}-body`,
                        i * 2,
                    ),
                    turnId,
                },
            );
        }

        const props = T.makeChatViewProps({
            findOpen: true,
            threadDetail: T.makeThreadDetail({ seq: 16, turns, items }),
        });

        render(<ChatView {...props} />);

        const minimap = T.byId("turn-minimap");
        const ticks = within(minimap).getAllByRole("button");
        expect(ticks).toHaveLength(8);

        fireEvent.mouseEnter(ticks[0]!);
        T.hasTexts(
            T.byId("turn-minimap-card"),
            "Prompt number 1",
            "Detailed assistant answer token-1-body",
        );

        // Turns 1..3 auto-collapsed (most recent 5 turns 4..8 stay expanded)
        for (const id of [
            "collapsed-turn-turn-1",
            "collapsed-turn-turn-2",
            "collapsed-turn-turn-3",
        ])
            T.hasId(id);
        T.idHas("expand-all-old-turns-btn", "Expand all (3 earlier turns)");
        expect(document.querySelector('[data-item-id="a-1"]')).not.toBeInTheDocument();
        expect(document.querySelector('[data-item-id="a-4"]')).toBeInTheDocument();

        // Click collapsed row to expand turn-1
        T.click(within(T.byId("collapsed-turn-turn-1")).getByRole("button"));
        T.noId("collapsed-turn-turn-1");
        expect(document.querySelector('[data-item-id="a-1"]')).toBeInTheDocument();

        // Click minimap tick to auto-expand turn-2
        T.click(ticks[1]!);
        T.noId("collapsed-turn-turn-2");
        expect(document.querySelector('[data-item-id="a-2"]')).toBeInTheDocument();

        // FindBar match inside turn-3 auto-expands turn-3
        T.fillLabel("Find in conversation", "token-3-body");
        await waitFor(() => T.noId("collapsed-turn-turn-3"));
        expect(document.querySelector('[data-item-id="a-3"]')).toBeInTheDocument();
    });

    it("renders TurnMinimap top older-turns indicator when hasMoreItems is true and invokes onLoadOlderItems on click", () => {
        const onLoadOlderItems = vi.fn();
        const turn1 = T.makeTurn({ id: "turn-only", inputText: "Latest turn prompt" });
        const props = T.makeChatViewProps({
            onLoadOlderItems,
            threadDetail: T.makeThreadDetail({
                seq: 26,
                turns: [turn1],
                items: [
                    {
                        ...T.msgStep("user_message", "u-only", "Latest turn prompt", 25),
                        turnId: turn1.id,
                    },
                    {
                        ...T.msgStep("assistant_message", "a-only", "Latest answer", 26),
                        turnId: turn1.id,
                    },
                ],
                hasMoreItems: true,
                oldestItemSeq: 25,
            }),
        });

        const { rerender } = render(<ChatView {...props} />);
        const minimap = T.byId("turn-minimap");
        const olderBtn = T.byId("turn-minimap-older", minimap);
        fireEvent.mouseEnter(olderBtn);
        T.hasTexts(
            T.byId("turn-minimap-card", minimap),
            "Earlier turns not loaded",
            "Click to load earlier messages",
        );
        T.click(olderBtn);
        expect(onLoadOlderItems).toHaveBeenCalledWith("t-main", 25);

        // When older items finish loading (hasMoreItems -> false), stale older tooltip must disappear
        rerender(
            <ChatView
                {...props}
                threadDetail={{ ...props.threadDetail!, hasMoreItems: false, oldestItemSeq: 1 }}
            />,
        );
        T.noId("turn-minimap-older");
        T.noId("turn-minimap-card");
    });

    it("debounces hover/focus prefetch on Sidebar rows and preserves cached vcsStatus across same-workspace thread switches", async () => {
        vi.useFakeTimers();
        try {
            const onPrefetchThread = vi.fn();
            const t1 = T.makeThread({ id: "t-hover-1", title: "Active Session" });
            const t2 = T.makeThread({
                id: "t-hover-2",
                sid: "s-hover-2",
                path: "/s-hover-2/main",
                title: "Hovered Session",
            });
            const { unmount } = render(
                <Sidebar
                    {...T.makeSidebarProps({
                        threads: [t1, t2],
                        activeThreadId: "t-hover-1",
                        onPrefetchThread,
                    })}
                />,
            );
            const activeRow = screen.getByRole("treeitem", { name: /Active Session/i });
            const inactiveRow = screen.getByRole("treeitem", { name: /Hovered Session/i });

            // Pointer enter followed by leave before debounce cancels prefetch
            fireEvent.pointerEnter(inactiveRow);
            fireEvent.pointerLeave(inactiveRow);
            vi.advanceTimersByTime(100);
            expect(onPrefetchThread).not.toHaveBeenCalled();

            // Active thread never prefetches on hover
            fireEvent.pointerEnter(activeRow);
            vi.advanceTimersByTime(100);
            expect(onPrefetchThread).not.toHaveBeenCalled();

            // Sustained hover triggers prefetch after ~60ms
            fireEvent.pointerEnter(inactiveRow);
            vi.advanceTimersByTime(70);
            expect(onPrefetchThread).toHaveBeenCalledTimes(1);
            expect(onPrefetchThread).toHaveBeenCalledWith("t-hover-2");

            // Focus also triggers debounced prefetch
            fireEvent.focus(inactiveRow);
            vi.advanceTimersByTime(70);
            expect(onPrefetchThread).toHaveBeenCalledTimes(2);
            unmount();
        } finally {
            vi.useRealTimers();
        }

        // Switching between two threads sharing the same workspace preserves vcsStatus at 0ms without refetching
        const sharedTarget = { instance: "local", path: "/repo/portable-devshell" };
        const thA = T.makeThread({
            id: "t-vcs-a",
            title: "Workspace Thread A",
            target: sharedTarget,
        });
        const thB = T.makeThread({
            id: "t-vcs-b",
            sid: "s-vcs-b",
            path: "/s-vcs-b/main",
            title: "Workspace Thread B",
            target: sharedTarget,
        });
        const { client } = T.renderHarnessApp({
            threads: [thA, thB],
            activeThreadId: "t-vcs-a",
            pendingApprovals: [],
            vcsStatus: {
                isGitRepo: true,
                currentBranch: "feat/instant-switch",
                branches: [{ name: "feat/instant-switch", current: true }],
            },
        });
        const vcsSpy = vi.spyOn(client, "getVcsStatus");
        await waitFor(() =>
            expect(screen.getByTestId("branch-picker-trigger")).toHaveTextContent(
                "feat/instant-switch",
            ),
        );
        const callsBeforeSwitch = vcsSpy.mock.calls.length;

        T.click(screen.getByRole("treeitem", { name: /Workspace Thread B/i }));
        expect(client.getSnapshot().activeThreadId).toBe("t-vcs-b");
        // Cached branch remains visible immediately with zero flash or redundant VCS fetch
        expect(screen.getByTestId("branch-picker-trigger")).toHaveTextContent(
            "feat/instant-switch",
        );
        expect(vcsSpy.mock.calls.length).toBe(callsBeforeSwitch);
    });
});
