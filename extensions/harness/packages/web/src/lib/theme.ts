export type ThemeMode = "dark" | "light";

export const THEME_STORAGE_KEY = "devshell.harness.theme";

export function getStoredTheme(): ThemeMode {
    try {
        const stored = globalThis.localStorage?.getItem(THEME_STORAGE_KEY);
        if (stored === "light" || stored === "dark") {
            return stored;
        }
    } catch {
        // Fallback to dark theme
    }
    return "dark";
}

export function applyTheme(theme: ThemeMode): void {
    if (typeof document !== "undefined") {
        document.documentElement.dataset.theme = theme;
        const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
        if (meta !== null) {
            meta.content = theme === "dark" ? "#0b0c10" : "#f8fafc";
        }
    }
    try {
        globalThis.localStorage?.setItem(THEME_STORAGE_KEY, theme);
    } catch {
        // Ignore storage errors
    }
}

export function initTheme(): ThemeMode {
    const theme = getStoredTheme();
    applyTheme(theme);
    return theme;
}
