import { act, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatComposer } from "../src/components/chat/ChatComposer.js";
import { DiffPanel } from "../src/components/inspector/DiffPanel.js";
import { Sidebar } from "../src/components/sidebar/Sidebar.js";
import { LOCALE_STORAGE_KEY, getLocale, setLocale, t } from "../src/lib/i18n.js";
import * as T from "./WebTestSupport.js";

afterEach(() => {
    setLocale("en");
});

describe("Harness WebUI zh-CN i18n", () => {
    it("interpolates parameters and persists locale changes cleanly", () => {
        expect(getLocale()).toBe("en");
        expect(t('Settled "{title}"', { title: "API refactor" })).toBe('Settled "API refactor"');

        setLocale("zh-CN");
        expect(getLocale()).toBe("zh-CN");
        expect(globalThis.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("zh-CN");
        expect(document.documentElement.lang).toBe("zh-CN");
        expect(t('Settled "{title}"', { title: "API refactor" })).toBe('已搞定 "API refactor"');
        expect(t("Settled")).toBe("已搞定");
        expect(t("Settle")).toBe("标记已搞定");
        expect(t("Back to sessions")).toBe("返回会话列表");
        expect(t("Load more ({remaining})", { remaining: 15 })).toBe("加载更多 (15)");
        expect(t("Workspace surfaces")).toBe("工作区面板开关");
        expect(t("New thread")).toBe("新建对话");
        expect(t("run")).toBe("运行");
        expect(t("err")).toBe("错误");
        expect(t("Waiting for approval")).toBe("等待审批");
        expect(t("Approved (session)")).toBe("已批准（本会话）");
        expect(t("Earlier turns not loaded")).toBe("尚有更早的对话未加载");
    });

    it("translates Sidebar, ChatComposer, DiffPanel, and switches live via SettingsModal", async () => {
        setLocale("zh-CN");

        const { unmount: unmountSidebar } = render(
            <Sidebar {...T.makeSidebarProps({ onOpenBots: vi.fn() })} />,
        );
        expect(T.byId("sidebar-projects-header")).toHaveTextContent("项目");
        expect(screen.getByText("机器人")).toBeInTheDocument();
        expect(screen.getByPlaceholderText("搜索会话...")).toBeInTheDocument();
        unmountSidebar();

        const { unmount: unmountComposer } = render(
            <ChatComposer
                draftKey="i18n-test"
                disabled={false}
                isRunning={false}
                canSteer={true}
                drivers={[T.makeDriver()]}
                favoriteModels={[]}
                selectedDriverId="drv-native"
                selectedModel="gpt-5.4"
                reasoningEffort="medium"
                approvalProfile="supervised"
                executionMode="local-hybrid"
                instanceName="local"
                onSelectModel={vi.fn()}
                onToggleFavoriteModel={vi.fn()}
                onChangeReasoningEffort={vi.fn()}
                onChangeApprovalProfile={vi.fn()}
                onChangeExecutionMode={vi.fn()}
                onOpenProvidersSettings={vi.fn()}
                onSend={vi.fn()}
                onAbort={vi.fn()}
            />,
        );
        expect(
            screen.getByPlaceholderText("输入任何问题… 输入 / 命令、$ 技能或 @ 文件"),
        ).toBeInTheDocument();
        expect(screen.getByText("审批模式")).toBeInTheDocument();
        expect(screen.getByText("混合模式")).toBeInTheDocument();
        unmountComposer();

        const { client } = T.createMockHarnessClient();
        const { unmount: unmountDiff } = render(
            <DiffPanel
                threadId="t-main"
                client={client}
                files={[
                    {
                        path: "src/App.tsx",
                        status: "modified",
                        additions: 2,
                        deletions: 1,
                        patch: T.PATCH_TEXT,
                    },
                ]}
                comments={[]}
                onRefreshDiff={vi.fn()}
                onRefreshDiffAndVcs={vi.fn()}
                onSafe={async (p) => p}
            />,
        );
        expect(screen.getByText("统一视图")).toBeInTheDocument();
        expect(screen.getByText("分栏视图")).toBeInTheDocument();
        expect(screen.getByText("全部暂存")).toBeInTheDocument();
        expect(screen.getByText("AI 生成提交信息")).toBeInTheDocument();
        expect(screen.getByText("创建 PR")).toBeInTheDocument();
        unmountDiff();

        // Live switching via SettingsModal segmented selector
        T.renderHarnessApp();
        T.keyDown(window, ",", { ctrlKey: true });
        const modal = await screen.findByTestId("settings-modal");
        expect(within(modal).getByText("通用与默认设置")).toBeInTheDocument();
        const langSel = T.byId("settings-language-selector", modal);
        act(() => {
            T.clickBtn("English", langSel);
        });
        expect(getLocale()).toBe("en");
        expect(within(modal).getByText("General & Defaults")).toBeInTheDocument();
        act(() => {
            T.clickBtn("中文", langSel);
        });
        expect(getLocale()).toBe("zh-CN");
        expect(within(modal).getByText("通用与默认设置")).toBeInTheDocument();
    });
});
