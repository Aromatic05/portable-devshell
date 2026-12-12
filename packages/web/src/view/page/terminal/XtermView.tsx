import {
    forwardRef,
    useEffect,
    useImperativeHandle,
    useRef,
    useState,
} from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";

import { copyToClipboard } from "../../../app/Clipboard.js";

export const TERMINAL_FONT_FAMILY =
    '"JetBrainsMono Nerd Font Mono", "JetBrainsMono Nerd Font", "MesloLGS NF", "FiraCode Nerd Font Mono", "CaskaydiaCove Nerd Font Mono", "Hack Nerd Font Mono", "Symbols Nerd Font Mono", "JetBrains Mono", "PureNerdFont", "Fira Code", Menlo, Consolas, monospace';

export interface XtermViewHandle {
    dimensions(): { cols: number; rows: number };
    fit(): void;
    focus(): void;
    reset(): void;
    write(data: string): void;
}

export interface XtermViewProps {
    ariaLabel?: string;
    fontSize?: number;
    onInput(data: string): void;
    onResize(cols: number, rows: number): void;
    writable: boolean;
}

export const XtermView = forwardRef<XtermViewHandle, XtermViewProps>(
    function XtermView(
        {
            ariaLabel = "Interactive terminal",
            fontSize = 14,
            onInput,
            onResize,
            writable,
        },
        ref,
    ) {
        const containerRef = useRef<HTMLDivElement>(null);
        const terminalRef = useRef<Terminal>();
        const fitRef = useRef<FitAddon>();
        const webglRef = useRef<WebglAddon>();
        const onInputRef = useRef(onInput);
        const onResizeRef = useRef(onResize);
        const writableRef = useRef(writable);
        const fontSizeRef = useRef(fontSize);
        const [fallbackText, setFallbackText] = useState<string>();
        const fallbackActiveRef = useRef(false);

        onInputRef.current = onInput;
        onResizeRef.current = onResize;
        writableRef.current = writable;
        fontSizeRef.current = fontSize;

        useImperativeHandle(
            ref,
            () => ({
                dimensions() {
                    const term = terminalRef.current;
                    if (term !== undefined) {
                        return { cols: term.cols, rows: term.rows };
                    }
                    return { cols: 80, rows: 24 };
                },
                fit() {
                    try {
                        fitRef.current?.fit();
                    } catch {
                        // Ignore fit errors when hidden or zero-sized.
                    }
                },
                focus() {
                    terminalRef.current?.focus();
                },
                reset() {
                    terminalRef.current?.reset();
                    if (fallbackActiveRef.current) setFallbackText("");
                },
                write(data: string) {
                    if (terminalRef.current !== undefined) {
                        terminalRef.current.write(data);
                    } else if (fallbackActiveRef.current) {
                        setFallbackText((current) => `${current ?? ""}${data}`);
                    }
                },
            }),
            [],
        );

        useEffect(() => {
            const container = containerRef.current;
            if (container === null) return;
            let active = true;
            let term: Terminal | undefined;
            let fit: FitAddon | undefined;
            let webgl: WebglAddon | undefined;
            let resizeObserver: ResizeObserver | undefined;
            let rafId: number | undefined;

            try {
                term = new Terminal({
                    allowProposedApi: true,
                    convertEol: false,
                    cursorBlink: writableRef.current,
                    cursorStyle: "block",
                    customGlyphs: true,
                    drawBoldTextInBrightColors: true,
                    disableStdin: !writableRef.current,
                    fontFamily: TERMINAL_FONT_FAMILY,
                    fontSize: fontSizeRef.current,
                    lineHeight: 1.15,
                    rescaleOverlappingGlyphs: true,
                    scrollback: 10_000,
                    theme: {
                        background: "#0e1117",
                        black: "#484f58",
                        blue: "#58a6ff",
                        brightBlack: "#6e7681",
                        brightBlue: "#79c0ff",
                        brightCyan: "#56d4dd",
                        brightGreen: "#56d364",
                        brightMagenta: "#d2a8ff",
                        brightRed: "#ffa198",
                        brightWhite: "#f0f6fc",
                        brightYellow: "#e3b341",
                        cursor: "#9dc0f9",
                        cursorAccent: "#0e1117",
                        cyan: "#39c5cf",
                        foreground: "#e3e7f0",
                        green: "#6dd58c",
                        magenta: "#bc8cff",
                        red: "#f28b82",
                        selectionBackground: "rgba(157, 192, 249, 0.28)",
                        white: "#b1bac4",
                        yellow: "#f6c177",
                    },
                });
                fit = new FitAddon();
                term.loadAddon(fit);

                try {
                    const unicode11 = new Unicode11Addon();
                    term.loadAddon(unicode11);
                    term.unicode.activeVersion = "11";
                } catch {
                    // Fallback to default Unicode version if unsupported.
                }

                try {
                    term.loadAddon(new WebLinksAddon());
                } catch {
                    // Non-critical in headless environments.
                }

                term.open(container);

                term.attachCustomKeyEventHandler((event) => {
                    if (event.type !== "keydown") return true;
                    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
                        const key = event.key.toLowerCase();
                        if (key === "c" && (event.shiftKey || term!.hasSelection())) {
                            if (term!.hasSelection()) {
                                const selected = term!.getSelection();
                                void copyToClipboard(selected);
                                term!.clearSelection();
                                return false;
                            }
                            return !event.shiftKey;
                        }
                        if (key === "v" && writableRef.current) {
                            if (
                                typeof navigator !== "undefined" &&
                                typeof navigator.clipboard?.readText === "function"
                            ) {
                                void navigator.clipboard
                                    .readText()
                                    .then((text) => {
                                        if (text.length > 0 && writableRef.current) {
                                            onInputRef.current(text);
                                        }
                                    })
                                    .catch(() => undefined);
                                return false;
                            }
                            return true;
                        }
                    }
                    return true;
                });

                try {
                    webgl = new WebglAddon();
                    webgl.onContextLoss(() => {
                        webgl?.dispose();
                        webgl = undefined;
                        webglRef.current = undefined;
                    });
                    term.loadAddon(webgl);
                    webglRef.current = webgl;
                } catch {
                    // WebGL unavailable (e.g., jsdom or software-only browser): DOM renderer stays active.
                    webgl = undefined;
                    webglRef.current = undefined;
                }

                terminalRef.current = term;
                fitRef.current = fit;
                fallbackActiveRef.current = false;
                setFallbackText(undefined);

                let lastCols = -1;
                let lastRows = -1;
                const reportResize = (cols: number, rows: number) => {
                    if (cols < 2 || rows < 2) return;
                    if (cols === lastCols && rows === lastRows) return;
                    lastCols = cols;
                    lastRows = rows;
                    onResizeRef.current(cols, rows);
                };

                const syncSize = () => {
                    if (!active || term === undefined) return;
                    try {
                        fit?.fit();
                    } catch {
                        // Ignore fit errors when container is hidden or zero-sized.
                    }
                    reportResize(term.cols, term.rows);
                };
                syncSize();
                rafId = window.requestAnimationFrame(() => syncSize());

                if (typeof document !== "undefined" && "fonts" in document) {
                    void document.fonts.ready.then(() => {
                        if (!active) return;
                        try {
                            webglRef.current?.clearTextureAtlas();
                        } catch {
                            // Ignore if WebGL context already disposed.
                        }
                        syncSize();
                    });
                }

                const dataDisposable = term.onData((data) => {
                    if (writableRef.current) {
                        onInputRef.current(data);
                    }
                });
                const resizeDisposable = term.onResize(({ cols, rows }) => {
                    reportResize(cols, rows);
                });

                if (typeof ResizeObserver !== "undefined") {
                    resizeObserver = new ResizeObserver(() => {
                        syncSize();
                    });
                    resizeObserver.observe(container);
                }

                return () => {
                    active = false;
                    if (rafId !== undefined) window.cancelAnimationFrame(rafId);
                    resizeObserver?.disconnect();
                    dataDisposable.dispose();
                    resizeDisposable.dispose();
                    webgl?.dispose();
                    webglRef.current = undefined;
                    term?.dispose();
                    terminalRef.current = undefined;
                    fitRef.current = undefined;
                };
            } catch {
                // Non-canvas environments (e.g., jsdom tests) fall back to preformatted text.
                active = false;
                webgl?.dispose();
                webglRef.current = undefined;
                term?.dispose();
                terminalRef.current = undefined;
                fitRef.current = undefined;
                fallbackActiveRef.current = true;
                setFallbackText("");
                return () => {
                    fallbackActiveRef.current = false;
                };
            }
        }, []);

        useEffect(() => {
            const term = terminalRef.current;
            if (term === undefined) return;
            term.options.disableStdin = !writable;
            term.options.cursorBlink = writable;
        }, [writable]);

        useEffect(() => {
            const term = terminalRef.current;
            if (term === undefined) return;
            if (term.options.fontSize !== fontSize) {
                term.options.fontSize = fontSize;
                try {
                    webglRef.current?.clearTextureAtlas();
                } catch {
                    // Ignore if WebGL context is unavailable.
                }
                try {
                    fitRef.current?.fit();
                } catch {
                    // Ignore fit errors when hidden.
                }
            }
        }, [fontSize]);

        return (
            <div
                aria-label={ariaLabel}
                className={`xterm-surface${writable ? " writable" : " readonly"}`}
                onClick={() => terminalRef.current?.focus()}
                ref={containerRef}
                role="region"
            >
                {fallbackText === undefined ? null : (
                    <pre className="xterm-fallback">{fallbackText}</pre>
                )}
            </div>
        );
    },
);
