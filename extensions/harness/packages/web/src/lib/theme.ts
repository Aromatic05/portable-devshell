export type ResolvedTheme = "dark" | "light";

export function resolveTheme(setting: "dark" | "light" | "system"): ResolvedTheme {
    if (setting === "dark" || setting === "light") return setting;
    if (
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-color-scheme: light)").matches
    ) {
        return "light";
    }
    return "dark";
}

export function applyDocumentTheme(theme: ResolvedTheme): void {
    if (typeof document === "undefined") return;
    document.documentElement.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
        meta.setAttribute("content", theme === "light" ? "#ffffff" : "#0c0d0f");
    }
}

export function sendDesktopNotification(title: string, body: string, enabled: boolean): void {
    if (!enabled || typeof window === "undefined" || typeof Notification === "undefined") return;
    if (document.visibilityState === "visible") return;
    if (Notification.permission === "granted") {
        new Notification(title, { body });
    } else if (Notification.permission === "default") {
        void Notification.requestPermission().then((perm) => {
            if (perm === "granted") new Notification(title, { body });
        });
    }
}
