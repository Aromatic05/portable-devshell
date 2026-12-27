import type { TerminalExecResponse } from "@portable-devshell/harness-client-runtime";
import type { ProjectScriptRecord, ThreadRecord } from "@portable-devshell/harness-contracts";
import type { FitAddon } from "@xterm/addon-fit";
import type { ITheme, Terminal } from "@xterm/xterm";
import {
    useCallback,
    useEffect,
    useRef,
    useState,
    type FormEvent,
    type KeyboardEvent,
} from "react";
import { useI18n } from "../../lib/i18n.js";
import "../../styles/panels.css";
import * as Ic from "../ui/Icons.js";
import { Btn, IconBtn, Tag } from "../ui/Primitives.js";

export interface TerminalEntry {
    id: string;
    command: string;
    stdout: string;
    stderr: string;
    exitCode?: number;
    running: boolean;
}

export interface TerminalDrawerProps {
    open: boolean;
    activeThread?: ThreadRecord;
    scripts?: readonly ProjectScriptRecord[];
    pendingScriptCommand?: string;
    onConsumePendingScript?: () => void;
    onRunCommand: (threadId: string, command: string) => Promise<TerminalExecResponse>;
    onClose: () => void;
    embedded?: boolean;
    terminalWsUrl?: string;
    terminalToken?: string;
}

type PtyState = "idle" | "connecting" | "connected" | "exited" | "fallback";
interface ThreadTermState {
    entries: TerminalEntry[];
    ptyOutput: string;
    history: string[];
    exitCode?: number | null;
}

const EMPTY: ThreadTermState = { entries: [], ptyOutput: "", history: [] };
const MAX_PTY_BUFFER = 65_536;
const TERMINAL_FONT_FAMILY =
    '"JetBrainsMono Nerd Font Mono", "JetBrainsMono Nerd Font", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

type XtermBundle = {
    Terminal: typeof import("@xterm/xterm").Terminal;
    FitAddon: typeof import("@xterm/addon-fit").FitAddon;
    Unicode11Addon: typeof import("@xterm/addon-unicode11").Unicode11Addon;
    WebLinksAddon: typeof import("@xterm/addon-web-links").WebLinksAddon;
};

let xtermBundlePromise: Promise<XtermBundle> | null = null;
function loadXtermBundle(): Promise<XtermBundle> {
    xtermBundlePromise ??= Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/addon-unicode11"),
        import("@xterm/addon-web-links"),
        import("@xterm/xterm/css/xterm.css"),
    ])
        .then(([xtermMod, fitMod, uniMod, linksMod]) => ({
            Terminal: xtermMod.Terminal,
            FitAddon: fitMod.FitAddon,
            Unicode11Addon: uniMod.Unicode11Addon,
            WebLinksAddon: linksMod.WebLinksAddon,
        }))
        .catch((err: unknown) => {
            xtermBundlePromise = null;
            throw err;
        });
    return xtermBundlePromise;
}

function canUseXterm(): boolean {
    if (typeof window === "undefined" || typeof document === "undefined") return false;
    if (typeof HTMLCanvasElement === "undefined" || typeof ResizeObserver === "undefined")
        return false;
    if (/jsdom/iu.test(window.navigator?.userAgent ?? "")) return false;
    return true;
}

function resolveXtermTheme(): ITheme {
    const isLight =
        typeof document !== "undefined" &&
        document.documentElement.getAttribute("data-theme") === "light";
    if (isLight) {
        return {
            background: "#f4f5f7",
            black: "#24292f",
            blue: "#0969da",
            brightBlack: "#57606a",
            brightBlue: "#218bff",
            brightCyan: "#3192aa",
            brightGreen: "#1a7f37",
            brightMagenta: "#a475f9",
            brightRed: "#cf222e",
            brightWhite: "#8c959f",
            brightYellow: "#633c01",
            cursor: "#2563eb",
            cursorAccent: "#f4f5f7",
            cyan: "#1b7c83",
            foreground: "#111827",
            green: "#146c3a",
            magenta: "#8250df",
            red: "#b3261e",
            selectionBackground: "rgba(37, 99, 235, 0.22)",
            white: "#6e7781",
            yellow: "#8f5600",
        };
    }
    return {
        background: "#0e1016",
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
        cursor: "#8ab4ff",
        cursorAccent: "#0e1016",
        cyan: "#39c5cf",
        foreground: "#eef0f5",
        green: "#6dd58c",
        magenta: "#bc8cff",
        red: "#f28b82",
        selectionBackground: "rgba(138, 180, 255, 0.28)",
        white: "#b1bac4",
        yellow: "#f6c177",
    };
}

const buildWsUrl = (base: string, threadId: string, token?: string): string | undefined => {
    try {
        const u = new URL(
            base,
            typeof window !== "undefined" ? window.location.href : "http://127.0.0.1:17920/",
        );
        if (u.protocol === "http:") u.protocol = "ws:";
        else if (u.protocol === "https:") u.protocol = "wss:";
        u.searchParams.set("threadId", threadId);
        if (token?.trim() && !u.searchParams.has("token"))
            u.searchParams.set("token", token.trim());
        return u.toString();
    } catch {
        return undefined;
    }
};

export function TerminalDrawer({
    open,
    activeThread,
    scripts = [],
    pendingScriptCommand,
    onConsumePendingScript,
    onRunCommand,
    onClose,
    embedded = false,
    terminalWsUrl,
    terminalToken,
}: TerminalDrawerProps) {
    const { t } = useI18n();
    const threadId = activeThread?.id;
    const [command, setCommand] = useState("");
    const [histIdx, setHistIdx] = useState(-1);
    const [height, setHeight] = useState(220);
    const [byThread, setByThread] = useState<Record<string, ThreadTermState>>({});
    const [ptyState, setPtyState] = useState<PtyState>("idle");
    const [truePty, setTruePty] = useState(false);
    const [nonce, setNonce] = useState(0);
    const [xtermReady, setXtermReady] = useState(false);

    const outRef = useRef<HTMLDivElement | null>(null);
    const xtermHostRef = useRef<HTMLDivElement | null>(null);
    const termRef = useRef<Terminal | null>(null);
    const fitRef = useRef<FitAddon | null>(null);
    const inRef = useRef<HTMLInputElement | null>(null);
    const wsRef = useRef<WebSocket | null>(null);
    const resizeRef = useRef<{ startY: number; startH: number } | undefined>();
    const ptyActiveRef = useRef(false);
    const pendingReplayRef = useRef("");
    const curState = threadId ? (byThread[threadId] ?? EMPTY) : EMPTY;

    ptyActiveRef.current = ptyState === "connected";

    const patchThread = useCallback((tid: string, fn: (p: ThreadTermState) => ThreadTermState) => {
        setByThread((prev) => {
            const entries = Object.entries(prev).filter(([id]) => id !== tid);
            entries.push([tid, fn(prev[tid] ?? EMPTY)]);
            if (entries.length > 20) entries.splice(0, entries.length - 20);
            return Object.fromEntries(entries);
        });
    }, []);

    useEffect(() => {
        setCommand("");
        setHistIdx(-1);
    }, [threadId]);

    const sendWs = useCallback((payload: Record<string, unknown>): boolean => {
        const ws = wsRef.current;
        if (!ws || ws.readyState !== 1) return false;
        try {
            ws.send(JSON.stringify(payload));
            return true;
        } catch {
            return false;
        }
    }, []);

    const gridSize = useCallback(() => {
        const term = termRef.current;
        if (term && term.cols >= 2 && term.rows >= 2) {
            return { cols: term.cols, rows: term.rows };
        }
        const el = outRef.current;
        if (!el || el.clientWidth <= 0 || el.clientHeight <= 0) return { cols: 100, rows: 30 };
        return {
            cols: Math.max(20, Math.min(300, Math.floor((el.clientWidth - 24) / 7.4))),
            rows: Math.max(6, Math.min(120, Math.floor((el.clientHeight - 16) / 18))),
        };
    }, []);

    const useXtermSurface =
        open && canUseXterm() && Boolean(terminalWsUrl?.trim()) && ptyState !== "fallback";

    useEffect(() => {
        if (!useXtermSurface) {
            setXtermReady(false);
            return undefined;
        }
        const container = xtermHostRef.current;
        if (!container) return undefined;
        let disposed = false;
        let term: Terminal | undefined;
        let fit: FitAddon | undefined;
        let resizeObserver: ResizeObserver | undefined;
        let themeObserver: MutationObserver | undefined;
        let rafId: number | undefined;
        let dataDisp: { dispose(): void } | undefined;
        let resizeDisp: { dispose(): void } | undefined;

        void loadXtermBundle()
            .then(({ Terminal: Xterm, FitAddon: Fit, Unicode11Addon, WebLinksAddon }) => {
                if (disposed || !xtermHostRef.current) return;
                try {
                    term = new Xterm({
                        allowProposedApi: true,
                        convertEol: false,
                        cursorBlink: true,
                        cursorStyle: "block",
                        customGlyphs: true,
                        drawBoldTextInBrightColors: true,
                        fontFamily: TERMINAL_FONT_FAMILY,
                        fontSize: 12.5,
                        lineHeight: 1.2,
                        scrollback: 10_000,
                        theme: resolveXtermTheme(),
                    });
                    fit = new Fit();
                    term.loadAddon(fit);
                    try {
                        const uni = new Unicode11Addon();
                        term.loadAddon(uni);
                        term.unicode.activeVersion = "11";
                    } catch {
                        // Fallback to default Unicode version if unsupported.
                    }
                    try {
                        term.loadAddon(new WebLinksAddon());
                    } catch {
                        // Ignore in headless environments.
                    }
                    term.open(container);
                    term.attachCustomKeyEventHandler((ev) => {
                        if (ev.type !== "keydown") return true;
                        if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
                            const key = ev.key.toLowerCase();
                            if (key === "c" && (ev.shiftKey || term!.hasSelection())) {
                                if (term!.hasSelection()) {
                                    void navigator.clipboard?.writeText(term!.getSelection());
                                    term!.clearSelection();
                                    return false;
                                }
                                return !ev.shiftKey;
                            }
                            if (key === "v") return false;
                        }
                        return true;
                    });

                    termRef.current = term;
                    fitRef.current = fit;
                    setXtermReady(true);

                    if (pendingReplayRef.current) {
                        term.write(pendingReplayRef.current);
                        pendingReplayRef.current = "";
                    }

                    let lastCols = -1;
                    let lastRows = -1;
                    const reportResize = (cols: number, rows: number) => {
                        if (cols < 2 || rows < 2 || (cols === lastCols && rows === lastRows))
                            return;
                        lastCols = cols;
                        lastRows = rows;
                        sendWs({ type: "resize", cols, rows });
                    };
                    const syncSize = () => {
                        if (disposed || !term) return;
                        try {
                            fit?.fit();
                        } catch {
                            // Ignore fit errors when hidden or zero-sized.
                        }
                        reportResize(term.cols, term.rows);
                    };
                    syncSize();
                    rafId = window.requestAnimationFrame(syncSize);

                    dataDisp = term.onData((data) => {
                        if (ptyActiveRef.current) sendWs({ type: "input", data });
                    });
                    resizeDisp = term.onResize(({ cols, rows }) => reportResize(cols, rows));

                    resizeObserver = new ResizeObserver(syncSize);
                    resizeObserver.observe(container);

                    if (typeof MutationObserver !== "undefined") {
                        themeObserver = new MutationObserver(() => {
                            if (term) term.options.theme = resolveXtermTheme();
                        });
                        themeObserver.observe(document.documentElement, {
                            attributes: true,
                            attributeFilter: ["data-theme"],
                        });
                    }
                } catch {
                    setXtermReady(false);
                }
            })
            .catch(() => {
                if (!disposed) setXtermReady(false);
            });

        return () => {
            disposed = true;
            if (rafId !== undefined) window.cancelAnimationFrame(rafId);
            resizeObserver?.disconnect();
            themeObserver?.disconnect();
            dataDisp?.dispose();
            resizeDisp?.dispose();
            term?.dispose();
            if (termRef.current === term) termRef.current = null;
            if (fitRef.current === fit) fitRef.current = null;
            setXtermReady(false);
        };
    }, [useXtermSurface, sendWs]);

    useEffect(() => {
        if (!open || !threadId) {
            wsRef.current?.close();
            wsRef.current = null;
            setPtyState("idle");
            setTruePty(false);
            return undefined;
        }
        const url =
            terminalWsUrl?.trim() && typeof WebSocket !== "undefined"
                ? buildWsUrl(terminalWsUrl, threadId, terminalToken)
                : undefined;
        if (!url) {
            setPtyState("fallback");
            setTruePty(false);
            return undefined;
        }
        let dead = false;
        let ready = false;
        setPtyState("connecting");
        setTruePty(false);
        termRef.current?.reset();
        pendingReplayRef.current = "";
        let ws: WebSocket;
        try {
            ws = new WebSocket(url);
        } catch {
            setPtyState("fallback");
            return undefined;
        }
        wsRef.current = ws;

        ws.addEventListener("message", (ev) => {
            if (dead || wsRef.current !== ws || typeof ev.data !== "string") return;
            let msg: Record<string, unknown>;
            try {
                msg = JSON.parse(ev.data) as Record<string, unknown>;
            } catch {
                return;
            }
            if (msg.type === "ready") {
                ready = true;
                setPtyState("connected");
                setTruePty(msg.pty === true);
                termRef.current?.reset();
                pendingReplayRef.current = "";
                patchThread(threadId, (p) => ({ ...p, ptyOutput: "", exitCode: undefined }));
                try {
                    fitRef.current?.fit();
                } catch {
                    // Ignore when container not yet sized.
                }
                sendWs({ type: "resize", ...gridSize() });
            } else if (msg.type === "output" && typeof msg.data === "string") {
                const chunk = msg.data;
                if (termRef.current) {
                    termRef.current.write(chunk);
                } else {
                    const nextPending = pendingReplayRef.current + chunk;
                    pendingReplayRef.current =
                        nextPending.length > MAX_PTY_BUFFER
                            ? nextPending.slice(nextPending.length - MAX_PTY_BUFFER)
                            : nextPending;
                }
                patchThread(threadId, (p) => {
                    const next = p.ptyOutput + chunk;
                    return {
                        ...p,
                        ptyOutput:
                            next.length > MAX_PTY_BUFFER
                                ? next.slice(next.length - MAX_PTY_BUFFER)
                                : next,
                    };
                });
            } else if (msg.type === "exit") {
                setPtyState("exited");
                patchThread(threadId, (p) => ({
                    ...p,
                    exitCode:
                        typeof msg.code === "number"
                            ? msg.code
                            : typeof msg.exitCode === "number"
                              ? msg.exitCode
                              : null,
                }));
            }
        });
        ws.addEventListener("error", () => {
            if (!dead && wsRef.current === ws && !ready) {
                setPtyState("fallback");
                setTruePty(false);
            }
        });
        ws.addEventListener("close", (ev) => {
            if (dead || wsRef.current !== ws) return;
            wsRef.current = null;
            if (!ready || ev.code === 4400 || ev.code === 4401) {
                setPtyState("fallback");
                setTruePty(false);
            } else setPtyState((p) => (p === "exited" ? "exited" : "fallback"));
        });
        return () => {
            dead = true;
            if (wsRef.current === ws) wsRef.current = null;
            try {
                ws.close();
            } catch {
                /* ignore */
            }
        };
    }, [open, threadId, terminalWsUrl, terminalToken, nonce, patchThread, gridSize, sendWs]);

    const exec = useCallback(
        async (cmdText: string) => {
            const trimmed = cmdText.trim();
            if (!trimmed || !threadId) return;
            patchThread(threadId, (p) => ({
                ...p,
                history: [trimmed, ...p.history.filter((c) => c !== trimmed)].slice(0, 50),
            }));
            setHistIdx(-1);
            if (ptyState === "connected" && sendWs({ type: "input", data: `${trimmed}\n` })) return;
            const eid = `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            patchThread(threadId, (p) => ({
                ...p,
                entries: [
                    ...p.entries,
                    { id: eid, command: trimmed, stdout: "", stderr: "", running: true },
                ],
            }));
            try {
                const res = await onRunCommand(threadId, trimmed);
                patchThread(threadId, (p) => ({
                    ...p,
                    entries: p.entries.map((e) =>
                        e.id === eid
                            ? {
                                  ...e,
                                  stdout: res.stdout,
                                  stderr: res.stderr,
                                  exitCode: res.exitCode,
                                  running: false,
                              }
                            : e,
                    ),
                }));
            } catch (err: unknown) {
                patchThread(threadId, (p) => ({
                    ...p,
                    entries: p.entries.map((e) =>
                        e.id === eid
                            ? {
                                  ...e,
                                  stderr: err instanceof Error ? err.message : String(err),
                                  exitCode: 1,
                                  running: false,
                              }
                            : e,
                    ),
                }));
            }
        },
        [threadId, ptyState, sendWs, onRunCommand, patchThread],
    );

    useEffect(() => {
        if (
            !open ||
            !threadId ||
            !pendingScriptCommand ||
            ptyState === "idle" ||
            ptyState === "connecting"
        )
            return;
        onConsumePendingScript?.();
        void exec(pendingScriptCommand);
    }, [open, threadId, ptyState, pendingScriptCommand, onConsumePendingScript, exec]);

    useEffect(() => {
        if (outRef.current && !xtermReady) outRef.current.scrollTop = outRef.current.scrollHeight;
    }, [curState.entries, curState.ptyOutput, xtermReady]);
    useEffect(() => {
        if (open) inRef.current?.focus();
    }, [open]);
    useEffect(() => {
        const onMove = (e: MouseEvent) => {
            if (resizeRef.current)
                setHeight(
                    Math.max(
                        140,
                        Math.min(
                            480,
                            resizeRef.current.startH + (resizeRef.current.startY - e.clientY),
                        ),
                    ),
                );
        };
        const onUp = () => {
            resizeRef.current = undefined;
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        return () => {
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
        };
    }, []);

    if (!open) return null;
    const ptyActive = ptyState === "connected";
    const clearOut = () => {
        termRef.current?.clear();
        pendingReplayRef.current = "";
        if (threadId)
            patchThread(threadId, (p) => ({
                ...p,
                entries: [],
                ptyOutput: "",
                exitCode: undefined,
            }));
    };
    const badgeVariant =
        ptyState === "connected"
            ? "emerald"
            : ptyState === "connecting"
              ? "blue"
              : ptyState === "exited"
                ? "amber"
                : "neutral";
    const badgeLabel =
        ptyState === "connected"
            ? truePty
                ? "PTY"
                : t("Live")
            : ptyState === "connecting"
              ? t("Connecting")
              : ptyState === "exited"
                ? t("Exited")
                : t("Exec");
    const hasOut = Boolean(curState.ptyOutput || curState.entries.length);

    return (
        <section
            className={embedded ? "terminal-embedded" : "terminal-drawer"}
            style={embedded ? undefined : { height }}
            aria-label={t("Workspace terminal")}
            data-testid={embedded ? "terminal-tab-view" : "terminal-drawer"}
        >
            {!embedded && (
                <div
                    className="terminal-resize-handle"
                    role="separator"
                    aria-orientation="horizontal"
                    aria-label={t("Resize terminal drawer")}
                    onMouseDown={(e) => {
                        resizeRef.current = { startY: e.clientY, startH: height };
                    }}
                />
            )}
            <div className="terminal-header">
                <div className="terminal-header-left">
                    <Ic.TerminalIcon size={13} />
                    <span className="terminal-title">{t("Terminal")}</span>
                    <span
                        className={`ui-badge ui-badge--${badgeVariant} ui-badge--xs`}
                        data-testid="terminal-status-badge"
                    >
                        {badgeLabel}
                    </span>
                    {activeThread && (
                        <span className="terminal-cwd mono" dir="ltr">
                            {activeThread.target.instance}:{activeThread.target.path}
                        </span>
                    )}
                </div>
                <div className="terminal-header-right">
                    {scripts.slice(0, 3).map((s) => (
                        <Btn
                            key={s.id}
                            icon={<Ic.PlayIcon size={10} />}
                            disabled={!activeThread}
                            title={s.command}
                            onClick={() => void exec(s.command)}
                        >
                            {s.name}
                        </Btn>
                    ))}
                    <Btn
                        variant="ghost"
                        icon={<Ic.StopIcon size={10} />}
                        className="terminal-ctrl-btn"
                        aria-label={t("Send Ctrl+C interrupt")}
                        disabled={!ptyActive}
                        onClick={() => sendWs({ type: "signal", signal: "SIGINT" })}
                    >
                        Ctrl+C
                    </Btn>
                    {terminalWsUrl && (
                        <IconBtn
                            label={t("Reconnect terminal")}
                            disabled={!activeThread}
                            onClick={() => setNonce((n) => n + 1)}
                        >
                            <Ic.RefreshIcon size={12} />
                        </IconBtn>
                    )}
                    <IconBtn label={t("Clear terminal")} onClick={clearOut}>
                        <Ic.TrashIcon size={13} />
                    </IconBtn>
                    {!embedded && (
                        <IconBtn label={t("Close terminal drawer")} onClick={onClose}>
                            <Ic.XIcon size={14} />
                        </IconBtn>
                    )}
                </div>
            </div>

            <div
                ref={outRef}
                className={`terminal-output mono${useXtermSurface && xtermReady ? " terminal-output--xterm" : ""}`}
                dir="ltr"
                role="region"
                aria-label={t("Terminal output")}
            >
                {useXtermSurface && (
                    <div
                        ref={xtermHostRef}
                        className="terminal-xterm-host"
                        onClick={() => termRef.current?.focus()}
                    />
                )}
                {(!useXtermSurface || !xtermReady) && (
                    <>
                        {!hasOut ? (
                            <div className="terminal-placeholder">
                                {!activeThread
                                    ? t("Select a session to run workspace commands.")
                                    : ptyActive
                                      ? t("Interactive shell connected. Type a command below...")
                                      : t("Run a shell command in this workspace...")}
                            </div>
                        ) : (
                            <>
                                {curState.ptyOutput && (
                                    <pre className="terminal-pty-stream">{curState.ptyOutput}</pre>
                                )}
                                {curState.entries.map((entry) => (
                                    <div key={entry.id} className="terminal-entry">
                                        <div className="terminal-entry-cmd">
                                            <span className="terminal-prompt">$</span>
                                            <span>{entry.command}</span>
                                            {entry.running ? (
                                                <Tag variant="blue">{t("running")}</Tag>
                                            ) : entry.exitCode !== undefined ? (
                                                <Tag
                                                    variant={
                                                        entry.exitCode === 0 ? "emerald" : "rose"
                                                    }
                                                    mono
                                                >
                                                    {t("exit {code}", { code: entry.exitCode })}
                                                </Tag>
                                            ) : null}
                                        </div>
                                        {entry.stdout && (
                                            <pre className="terminal-stdout">{entry.stdout}</pre>
                                        )}
                                        {entry.stderr && (
                                            <pre className="terminal-stderr">{entry.stderr}</pre>
                                        )}
                                    </div>
                                ))}
                            </>
                        )}
                    </>
                )}
                {ptyState === "exited" && (
                    <div className="terminal-exit-banner">
                        <span>
                            {curState.exitCode != null
                                ? t("Shell exited with code {code}.", { code: curState.exitCode })
                                : t("Shell exited.")}
                        </span>
                        <Btn
                            icon={<Ic.RefreshIcon size={11} />}
                            onClick={() => setNonce((n) => n + 1)}
                        >
                            {t("Reconnect")}
                        </Btn>
                    </div>
                )}
            </div>

            <form
                className="terminal-input-row"
                onSubmit={(e: FormEvent) => {
                    e.preventDefault();
                    const cmd = command;
                    setCommand("");
                    if (!cmd.trim() && ptyActive) sendWs({ type: "input", data: "\n" });
                    else void exec(cmd);
                }}
            >
                <span className="terminal-prompt mono">$</span>
                <input
                    ref={inRef}
                    type="text"
                    className="terminal-input mono"
                    dir="ltr"
                    aria-label={t("Terminal command")}
                    placeholder={
                        !activeThread
                            ? t("No active workspace")
                            : ptyActive
                              ? t("Send input to shell (↑/↓ history, Ctrl+C interrupt)...")
                              : t("Type a command and press Enter...")
                    }
                    disabled={!activeThread}
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (
                            e.ctrlKey &&
                            !e.metaKey &&
                            !e.altKey &&
                            e.key.toLowerCase() === "c" &&
                            ptyActive
                        ) {
                            e.preventDefault();
                            sendWs({ type: "signal", signal: "SIGINT" });
                            return;
                        }
                        if (e.key === "ArrowUp" && curState.history.length) {
                            e.preventDefault();
                            const n = Math.min(curState.history.length - 1, histIdx + 1);
                            setHistIdx(n);
                            setCommand(curState.history[n] ?? "");
                        } else if (e.key === "ArrowDown" && histIdx >= 0) {
                            e.preventDefault();
                            const n = histIdx - 1;
                            setHistIdx(n);
                            setCommand(n < 0 ? "" : (curState.history[n] ?? ""));
                        }
                    }}
                />
            </form>
        </section>
    );
}
