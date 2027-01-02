import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ModelPickerPopover } from "../src/components/chat/ModelPickerPopover.js";
import { UiRenderView } from "../src/components/chat/UiRenderView.js";
import { loadKatex, renderMarkdownToHtml } from "../src/lib/markdown.js";

// Minimal HarnessContext stub: only wraps a real-shaped state object for ModelPickerPopover tests
const mockRefreshModels = vi.fn().mockResolvedValue({ models: [] });
const mockHarnessState = {
    server: {
        drivers: {
            drv_1: {
                id: "drv_1",
                name: "Test Driver",
                kind: "codex",
                enabled: true,
                authStatus: "authenticated",
                models: [
                    {
                        id: "gpt-5",
                        name: "GPT-5",
                        reasoningLevels: ["low", "medium", "high"],
                    },
                    {
                        id: "gpt-5-mini",
                        name: "GPT-5 Mini",
                        reasoningLevels: ["low", "medium"],
                    },
                ],
            },
        },
        favoriteModels: [],
        quotas: {},
        settings: { locale: "en-US" },
    },
    ui: {},
};

vi.mock("../src/context/HarnessContext.js", () => ({
    useHarness: () => ({
        client: {
            providers: {
                refreshModels: mockRefreshModels,
                toggleFavoriteModel: vi.fn().mockResolvedValue({}),
            },
        },
        state: mockHarnessState,
    }),
    useHarnessState: () => mockHarnessState,
    useI18n: () => ({
        locale: "en-US",
        t: (key: string, vars?: Record<string, string | number>) =>
            vars ? key.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? "")) : key,
    }),
    useRunAction: () => async (fn: () => Promise<unknown>) => fn(),
}));

afterEach(() => {
    cleanup();
    mockRefreshModels.mockClear();
});

describe("web real incident regressions (R04 / R28 / R35 / R40)", () => {
    it("R28: pressing Enter on the model refresh button refreshes models without triggering onSelectModel", () => {
        const onSelectModel = vi.fn();
        const anchorRef = createRef<HTMLButtonElement>();
        render(
            <>
                <button ref={anchorRef} type="button">
                    anchor
                </button>
                <ModelPickerPopover
                    open
                    anchorRef={anchorRef}
                    onClose={vi.fn()}
                    driverInstanceId="drv_1"
                    modelId="gpt-5"
                    reasoningEffort="medium"
                    onSelectModel={onSelectModel}
                    onSelectReasoningEffort={vi.fn()}
                />
            </>,
        );

        const refreshBtn = screen.getByLabelText(/Refresh models/i);
        refreshBtn.focus();
        fireEvent.keyDown(refreshBtn, { key: "Enter", code: "Enter", bubbles: true });

        expect(onSelectModel).not.toHaveBeenCalled();
    });

    it("R04: hovering over models and reasoning effort levels has zero selection side effects", () => {
        const onSelectModel = vi.fn();
        const onSelectReasoningEffort = vi.fn();
        const anchorRef = createRef<HTMLButtonElement>();
        render(
            <>
                <button ref={anchorRef} type="button">
                    anchor
                </button>
                <ModelPickerPopover
                    open
                    anchorRef={anchorRef}
                    onClose={vi.fn()}
                    driverInstanceId="drv_1"
                    modelId="gpt-5"
                    reasoningEffort="medium"
                    onSelectModel={onSelectModel}
                    onSelectReasoningEffort={onSelectReasoningEffort}
                />
            </>,
        );

        const miniOption = screen.getByText("GPT-5 Mini");
        fireEvent.mouseEnter(miniOption);
        const lowEffort = screen.getByText("Low");
        fireEvent.mouseEnter(lowEffort);

        expect(onSelectModel).not.toHaveBeenCalled();
        expect(onSelectReasoningEffort).not.toHaveBeenCalled();
    });

    it("R35 & KaTeX: closed fenced code blocks do not emit stray backticks and KaTeX SVG survives sanitization", async () => {
        const md = [
            "```ts",
            "const x = 1;",
            "```",
            "",
            "Inline formula $\\sqrt{a^2 + b^2}$ and block:",
            "",
            "$$\\int_0^1 x^2 dx = \\frac{1}{3}$$",
            "",
            '<svg><style>body{display:none}</style></svg><math><mtext><style>body{color:red}</style></mtext></math><button class="harness-code-copy" data-copy-code="evil" style="color:red">x</button>',
        ].join("\n");

        const beforeLoad = renderMarkdownToHtml(md, "Copy");
        expect(beforeLoad.hasMath).toBe(true);
        await loadKatex();
        const res = renderMarkdownToHtml(md, "Copy");
        const plain = res.html.replace(/<[^>]+>/g, "");
        expect(plain).toContain("const x = 1;");
        expect(res.html).not.toContain("```");
        // KaTeX radical uses <svg> inside .katex; DOMPurify must preserve it
        expect(res.html).toContain("katex");
        expect(res.html).toContain("<svg");
        // XSS / CSS injection checks
        expect(res.html).not.toContain("<style");
        expect(res.html).not.toContain("data-copy-code");
    });

    it("R40: UiRenderView degrades gracefully on malformed chart payload instead of white-screening", () => {
        const { container } = render(
            <UiRenderView
                spec={{
                    kind: "chart",
                    title: "Broken Chart",
                    series: null as unknown as [],
                }}
            />,
        );
        expect(container.textContent?.trim().length).toBeGreaterThan(0);
    });
});
