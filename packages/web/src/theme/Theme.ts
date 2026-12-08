export type ThemeMode = "dark" | "light";
export type ThemePalette = "amoled" | "sage" | "slate";

export interface ThemePreference {
    mode: ThemeMode;
    palette: ThemePalette;
}

const STORAGE_KEY = "devshell.web.theme.v1";

const DEFAULT_THEME: ThemePreference = {
    mode: "dark",
    palette: "slate",
};

const THEME_META_COLORS: Record<string, string> = {
    "amoled:dark": "#000000",
    "sage:dark": "#0f1411",
    "sage:light": "#f5faf6",
    "slate:dark": "#0f1218",
    "slate:light": "#f6f8fc",
};

let currentTheme: ThemePreference = readInitialTheme();
const listeners = new Set<() => void>();

function normalizeTheme(candidate: Partial<ThemePreference>): ThemePreference {
    const palette: ThemePalette =
        candidate.palette === "sage" ||
        candidate.palette === "amoled" ||
        candidate.palette === "slate"
            ? candidate.palette
            : DEFAULT_THEME.palette;
    const mode: ThemeMode =
        palette === "amoled"
            ? "dark"
            : candidate.mode === "light" || candidate.mode === "dark"
              ? candidate.mode
              : DEFAULT_THEME.mode;
    return { mode, palette };
}

function readInitialTheme(): ThemePreference {
    if (typeof window === "undefined") return DEFAULT_THEME;
    try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (raw !== null) {
            const parsed = JSON.parse(raw) as Partial<ThemePreference>;
            return normalizeTheme(parsed);
        }
    } catch {
        // Ignore storage errors in restricted WebViews/private mode.
    }
    return DEFAULT_THEME;
}

function applyThemeToDocument(theme: ThemePreference): void {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    root.dataset.themeMode = theme.mode;
    root.dataset.themePalette = theme.palette;
    const metaColor =
        THEME_META_COLORS[`${theme.palette}:${theme.mode}`] ?? "#0f1218";
    const meta = document.querySelector<HTMLMetaElement>(
        'meta[name="theme-color"]',
    );
    if (meta !== null) {
        meta.content = metaColor;
    }
}

export function initTheme(): ThemePreference {
    currentTheme = readInitialTheme();
    applyThemeToDocument(currentTheme);
    return currentTheme;
}

export function getTheme(): ThemePreference {
    return currentTheme;
}

export function setTheme(next: Partial<ThemePreference>): ThemePreference {
    const merged = normalizeTheme({
        mode: next.mode ?? currentTheme.mode,
        palette: next.palette ?? currentTheme.palette,
    });
    if (
        merged.mode === currentTheme.mode &&
        merged.palette === currentTheme.palette
    ) {
        return currentTheme;
    }
    currentTheme = merged;
    applyThemeToDocument(currentTheme);
    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(currentTheme));
    } catch {
        // Ignore storage write errors.
    }
    for (const listener of listeners) listener();
    return currentTheme;
}

export function subscribeTheme(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
