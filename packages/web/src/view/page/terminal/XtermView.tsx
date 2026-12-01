import {
    forwardRef,
    useEffect,
    useImperativeHandle,
    useRef,
    useState,
} from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";

export interface XtermViewHandle {
    dimensions(): { cols: number; rows: number };
    focus(): void;
    reset(): void;
    write(data: string): void;
}

export interface XtermViewProps {
    ariaLabel?: string;
    onInput(data: string): void;
    onResize(cols: number, rows: number): void;
    writable: boolean;
}

export const XtermView = forwardRef<XtermViewHandle, XtermViewProps>(
    function XtermView(
        { ariaLabel = "Interactive terminal", onInput, onResize, writable },
        ref,
    ) {
        const containerRef = useRef<HTMLDivElement>(null);
        const terminalRef = useRef<Terminal>();
        const fitRef = useRef<FitAddon>();
        const onInputRef = useRef(onInput);
        const onResizeRef = useRef(onResize);
        const writableRef = useRef(writable);
        const [fallbackText, setFallbackText] = useState<string>();
        const fallbackActiveRef = useRef(false);

        onInputRef.current = onInput;
        onResizeRef.current = onResize;
        writableRef.current = writable;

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
            let term: Terminal | undefined;
            let fit: FitAddon | undefined;
            let resizeObserver: ResizeObserver | undefined;
            try {
                term = new Terminal({
                    allowProposedApi: false,
                    convertEol: false,
                    cursorBlink: writableRef.current,
                    disableStdin: !writableRef.current,
                    fontFamily:
                        'ui-monospace, "JetBrains Mono", "Fira Code", Menlo, Consolas, monospace',
                    fontSize: 13,
                    scrollback: 5_000,
                    theme: {
                        background: "#0b0f17",
                        black: "#1a2232",
                        blue: "#6ea8fe",
                        brightBlack: "#5c6f8c",
                        brightBlue: "#9ec5fe",
                        brightCyan: "#8be9fd",
                        brightGreen: "#a8e6c5",
                        brightMagenta: "#e2b5ff",
                        brightRed: "#ffb4bd",
                        brightWhite: "#ffffff",
                        brightYellow: "#ffe69c",
                        cursor: "#8ab4ff",
                        cursorAccent: "#0b0f17",
                        cyan: "#5ccfe6",
                        foreground: "#e8ecf4",
                        green: "#73d6a2",
                        magenta: "#c792ea",
                        red: "#f07178",
                        selectionBackground: "#2c4266",
                        white: "#d5deec",
                        yellow: "#f3ce82",
                    },
                });
                fit = new FitAddon();
                term.loadAddon(fit);
                term.open(container);
                terminalRef.current = term;
                fitRef.current = fit;
                fallbackActiveRef.current = false;
                setFallbackText(undefined);

                const syncSize = () => {
                    try {
                        fit?.fit();
                    } catch {
                        // Ignore fit errors when container is hidden or zero-sized.
                    }
                    if (term !== undefined && term.cols >= 2 && term.rows >= 2) {
                        onResizeRef.current(term.cols, term.rows);
                    }
                };
                syncSize();

                const dataDisposable = term.onData((data) => {
                    if (writableRef.current) {
                        onInputRef.current(data);
                    }
                });
                const resizeDisposable = term.onResize(({ cols, rows }) => {
                    if (cols >= 2 && rows >= 2) {
                        onResizeRef.current(cols, rows);
                    }
                });

                if (typeof ResizeObserver !== "undefined") {
                    resizeObserver = new ResizeObserver(() => {
                        syncSize();
                    });
                    resizeObserver.observe(container);
                }

                return () => {
                    resizeObserver?.disconnect();
                    dataDisposable.dispose();
                    resizeDisposable.dispose();
                    term?.dispose();
                    terminalRef.current = undefined;
                    fitRef.current = undefined;
                };
            } catch {
                // Non-canvas environments (e.g., jsdom tests) fall back to preformatted text.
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
