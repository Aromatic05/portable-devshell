import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import {
    getTheme,
    setTheme,
    subscribeTheme,
    type ThemePalette,
} from "../../theme/Theme.js";
import { MoonIcon, PaletteIcon, SunIcon } from "./Icons.js";

const PALETTES: ReadonlyArray<{
    id: ThemePalette;
    label: string;
    swatch: string;
}> = [
    { id: "slate", label: "Slate", swatch: "#9dc0f9" },
    { id: "sage", label: "Sage", swatch: "#95d5a8" },
    { id: "amoled", label: "AMOLED", swatch: "#000000" },
];

export function ThemeMenu() {
    const theme = useSyncExternalStore(subscribeTheme, getTheme, getTheme);
    const [open, setOpen] = useState(false);
    const rootRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        if (!open) return;
        const onPointerDown = (event: PointerEvent) => {
            if (
                event.target instanceof Node &&
                rootRef.current?.contains(event.target) !== true
            ) {
                setOpen(false);
            }
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                setOpen(false);
                queueMicrotask(() => triggerRef.current?.focus());
            }
        };
        document.addEventListener("pointerdown", onPointerDown);
        document.addEventListener("keydown", onKeyDown);
        return () => {
            document.removeEventListener("pointerdown", onPointerDown);
            document.removeEventListener("keydown", onKeyDown);
        };
    }, [open]);

    return (
        <div className="theme-switcher" ref={rootRef}>
            <button
                aria-controls="theme-switcher-popover"
                aria-expanded={open}
                aria-label="Appearance settings"
                className="theme-trigger"
                onClick={() => setOpen((value) => !value)}
                ref={triggerRef}
                title="Appearance"
                type="button"
            >
                <PaletteIcon size={18} />
            </button>
            {open ? (
                <div
                    aria-label="Appearance"
                    className="theme-menu"
                    id="theme-switcher-popover"
                >
                    <span className="theme-menu-label">Color mode</span>
                    <div className="theme-mode-segmented" role="group">
                        <button
                            aria-pressed={theme.mode === "dark"}
                            className={theme.mode === "dark" ? "selected" : ""}
                            onClick={() => setTheme({ mode: "dark" })}
                            type="button"
                        >
                            <MoonIcon size={14} />
                            <span>Dark</span>
                        </button>
                        <button
                            aria-pressed={theme.mode === "light"}
                            className={theme.mode === "light" ? "selected" : ""}
                            disabled={theme.palette === "amoled"}
                            onClick={() => setTheme({ mode: "light" })}
                            type="button"
                        >
                            <SunIcon size={14} />
                            <span>Light</span>
                        </button>
                    </div>
                    <span className="theme-menu-label">Palette</span>
                    <div className="theme-palette-list" role="group">
                        {PALETTES.map((item) => (
                            <button
                                aria-pressed={theme.palette === item.id}
                                className={`theme-palette-chip${theme.palette === item.id ? " selected" : ""}`}
                                key={item.id}
                                onClick={() =>
                                    setTheme({
                                        palette: item.id,
                                        ...(item.id === "amoled"
                                            ? { mode: "dark" }
                                            : {}),
                                    })
                                }
                                type="button"
                            >
                                <span
                                    aria-hidden="true"
                                    className={`theme-swatch swatch-${item.id}`}
                                    style={{ backgroundColor: item.swatch }}
                                />
                                <span>{item.label}</span>
                            </button>
                        ))}
                    </div>
                </div>
            ) : null}
        </div>
    );
}
