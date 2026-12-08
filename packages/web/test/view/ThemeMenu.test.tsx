import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { getTheme, initTheme, setTheme } from "../../src/theme/Theme.js";
import { ThemeMenu } from "../../src/view/component/ThemeMenu.js";

afterEach(() => {
    window.localStorage.clear();
    setTheme({ mode: "dark", palette: "slate" });
    document.documentElement.removeAttribute("data-theme-mode");
    document.documentElement.removeAttribute("data-theme-palette");
});

describe("Material Design 3 theme menu", () => {
    it("switches color mode and palette and persists preference", () => {
        initTheme();
        render(<ThemeMenu />);

        fireEvent.click(
            screen.getByRole("button", { name: "Appearance settings" }),
        );
        expect(
            screen.getByRole("button", { name: "Light" }),
        ).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Light" }));
        expect(getTheme()).toEqual({ mode: "light", palette: "slate" });
        expect(document.documentElement.dataset.themeMode).toBe("light");

        fireEvent.click(screen.getByRole("button", { name: "Sage" }));
        expect(getTheme()).toEqual({ mode: "light", palette: "sage" });
        expect(document.documentElement.dataset.themePalette).toBe("sage");

        fireEvent.click(screen.getByRole("button", { name: "AMOLED" }));
        expect(getTheme()).toEqual({ mode: "dark", palette: "amoled" });
        expect(document.documentElement.dataset.themeMode).toBe("dark");
        expect(screen.getByRole("button", { name: "Light" })).toBeDisabled();

        fireEvent.keyDown(document, { key: "Escape" });
        expect(
            screen.queryByRole("button", { name: "AMOLED" }),
        ).not.toBeInTheDocument();
    });
});
