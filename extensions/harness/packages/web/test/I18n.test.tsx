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
        for (const [key, expected, vars] of [
            ['Settled "{title}"', '已搞定 "API refactor"', { title: "API refactor" }],
            ["Settled", "已搞定"],
            ["Settle", "标记已搞定"],
            ["Back to sessions", "返回会话列表"],
            ["Load more ({remaining})", "加载更多 (15)", { remaining: 15 }],
            ["Workspace surfaces", "工作区面板开关"],
            ["New thread", "新建对话"],
            ["run", "运行"],
            ["err", "错误"],
            ["Waiting for approval", "等待审批"],
            ["Approved (session)", "已批准（本会话）"],
            ["Earlier turns not loaded", "尚有更早的对话未加载"],
        ] as const) {
            expect(t(key, vars)).toBe(expected);
        }
    });

    it("translates Sidebar, ChatComposer, DiffPanel, and switches live via SettingsModal", async () => {
        setLocale("zh-CN");

        const { unmount: unmountSidebar } = render(
            <Sidebar {...T.makeSidebarProps({ onOpenBots: vi.fn() })} />,
        );
        T.idHas("sidebar-projects-header", "项目");
        T.hasTexts(undefined, "机器人");
        expect(screen.getByPlaceholderText("搜索会话...")).toBeInTheDocument();
        unmountSidebar();

        const { unmount: unmountComposer } = render(
            <ChatComposer
                {...T.makeComposerProps({
                    draftKey: "i18n-test",
                    selectedModel: "gpt-5.4",
                    reasoningEffort: "medium",
                })}
            />,
        );
        expect(
            screen.getByPlaceholderText("输入任何问题… 输入 / 命令、$ 技能或 @ 文件"),
        ).toBeInTheDocument();
        T.hasTexts(undefined, "审批模式", "混合模式");
        unmountComposer();

        const { client } = T.createMockHarnessClient();
        const { unmount: unmountDiff } = render(
            <DiffPanel
                threadId="t-main"
                client={client}
                files={[T.DIFF_FILE]}
                comments={[]}
                onRefreshDiff={vi.fn()}
                onRefreshDiffAndVcs={vi.fn()}
                onSafe={async (p) => p}
            />,
        );
        T.hasTexts(undefined, "统一视图", "分栏视图", "全部暂存", "AI 生成提交信息", "创建 PR");
        unmountDiff();

        // Live switching via SettingsModal segmented selector
        T.renderHarnessApp();
        T.keyDown(window, ",", { ctrlKey: true });
        const modal = await screen.findByTestId("settings-modal");
        T.hasTexts(modal, "通用与默认设置");
        const langSel = T.byId("settings-language-selector", modal);
        for (const [btn, loc, heading] of [
            ["English", "en", "General & Defaults"],
            ["中文", "zh-CN", "通用与默认设置"],
        ] as const) {
            act(() => {
                T.clickBtn(btn, langSel);
            });
            expect(getLocale()).toBe(loc);
            T.hasTexts(modal, heading);
        }
    });
});
