import { WsTicketAuthError } from "@portable-devshell/harness-client-runtime";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import {
    shallowEqual,
    useHarnessClient,
    useHarnessSelector,
    useI18n,
} from "../../context/HarnessContext.js";
import { resolveTerminalWsUrl } from "../../lib/endpoint.js";
import {
    MAX_QUOTE_CHARS,
    countLines,
    focusComposerInput,
    formatFencedQuote,
} from "../../lib/quote.js";
import { resolveTheme } from "../../lib/theme.js";
import styles from "../../styles/Inspector.module.css";
import {
    PlusIcon,
    QuoteIcon,
    RefreshIcon,
    StopIcon,
    TerminalIcon,
    TrashIcon,
    XIcon,
} from "../ui/Icons.js";
import { IconBtn, type BadgeVariant } from "../ui/Primitives.js";

type TermConnState = "connecting" | "connected" | "unavailable" | "closed";

const TERMINAL_FONT_FAMILY =
    '"JetBrainsMono Nerd Font Mono", "JetBrainsMono Nerd Font", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

const THEME_KEYS = [
    "background",
    "foreground",
    "cursor",
    "cursorAccent",
    "selectionBackground",
    "black",
    "red",
    "green",
    "yellow",
    "blue",
    "magenta",
    "cyan",
    "white",
    "brightBlack",
    "brightRed",
    "brightGreen",
    "brightYellow",
    "brightBlue",
    "brightMagenta",
    "brightCyan",
    "brightWhite",
] as const;

const makeXtermTheme = (vals: readonly string[]): ITheme =>
    Object.fromEntries(THEME_KEYS.map((k, i) => [k, vals[i]])) as ITheme;

const XTERM_THEMES: Readonly<Record<"dark" | "light", ITheme>> = {
    dark: makeXtermTheme([
        "#101216",
        "#eef0f5",
        "#8ab4ff",
        "#101216",
        "rgba(138, 180, 255, 0.28)",
        "#484f58",
        "#f28b82",
        "#6dd58c",
        "#f6c177",
        "#58a6ff",
        "#bc8cff",
        "#39c5cf",
        "#b1bac4",
        "#6e7681",
        "#ffa198",
        "#56d364",
        "#e3b341",
        "#79c0ff",
        "#d2a8ff",
        "#56d4dd",
        "#f0f6fc",
    ]),
    light: makeXtermTheme([
        "#f7f8fa",
        "#111827",
        "#2563eb",
        "#f7f8fa",
        "rgba(37, 99, 235, 0.22)",
        "#24292f",
        "#b3261e",
        "#146c3a",
        "#b45309",
        "#0969da",
        "#8250df",
        "#1b7c83",
        "#e5e7eb",
        "#57606a",
        "#cf222e",
        "#1a7f37",
        "#d97706",
        "#218bff",
        "#a475f9",
        "#3192aa",
        "#ffffff",
    ]),
};

const TERM_STATUS_BADGE: Readonly<Record<TermConnState, readonly [BadgeVariant, string]>> = {
    connected: ["emerald", "Live"],
    connecting: ["blue", "Connecting"],
    unavailable: ["amber", "Unavailable"],
    closed: ["neutral", "Exited"],
};

const MAX_RECONNECT_ATTEMPTS = 5;

const EdgeTerminalPane = memo(function EdgeTerminalPane({
    sessionId,
    threadId,
    visible,
    onClose,
}: {
    readonly sessionId: string;
    readonly threadId?: string;
    readonly visible: boolean;
    readonly onClose?: () => void;
}) {
    const { client, endpoint, notify } = useHarnessClient();
    const { project, worktreePath, resolvedTheme, activeThreadId } = useHarnessSelector((s) => {
        const sess = s.server.sessions[sessionId];
        const thr =
            (threadId ? s.server.threads[threadId] : undefined) ??
            (sess?.activeThreadId ? s.server.threads[sess.activeThreadId] : undefined);
        return {
            project: sess ? s.server.projects[sess.projectId] : undefined,
            worktreePath: thr?.workspaceOverride?.path,
            resolvedTheme: resolveTheme(s.server.settings.theme),
            activeThreadId: thr?.id ?? threadId ?? sess?.activeThreadId,
        };
    }, shallowEqual);
    const { t } = useI18n();
    const [selectionInfo, setSelectionInfo] = useState<{
        readonly text: string;
        readonly lines: number;
    } | null>(null);

    const hostRef = useRef<HTMLDivElement | null>(null);
    const termRef = useRef<Terminal | null>(null);
    const fitRef = useRef<FitAddon | null>(null);
    const wsRef = useRef<WebSocket | null>(null);
    const connStateRef = useRef<TermConnState>("connecting");
    const lastSizeRef = useRef({ cols: 0, rows: 0 });
    const lastSeqRef = useRef(0);
    const reconnectTimerRef = useRef<number | null>(null);
    const reconnectAttemptsRef = useRef(0);
    const intentionalCloseRef = useRef(false);
    const connectSeqRef = useRef(0);
    const connectAbortRef = useRef<AbortController | null>(null);
    const visibleRef = useRef(visible);
    visibleRef.current = visible;
    const terminalIdentityRef = useRef<{
        readonly terminalId: string;
        readonly generation?: number;
    } | null>(null);

    const badgeRef = useRef<HTMLSpanElement | null>(null);
    const ctrlCRef = useRef<HTMLButtonElement | null>(null);
    const noticeRef = useRef<HTMLDivElement | null>(null);
    const tRef = useRef(t);
    tRef.current = t;

    const syncConnUi = useCallback((next: TermConnState) => {
        connStateRef.current = next;
        const [variant, key] = TERM_STATUS_BADGE[next];
        if (badgeRef.current) {
            badgeRef.current.className = `h-badge h-badge-${variant}`;
            badgeRef.current.textContent = tRef.current(key);
        }
        if (ctrlCRef.current) ctrlCRef.current.disabled = next !== "connected";
        if (noticeRef.current) noticeRef.current.hidden = next !== "unavailable";
    }, []);

    const sendWs = useCallback((payload: unknown) => {
        if (wsRef.current?.readyState === WebSocket.OPEN)
            wsRef.current.send(JSON.stringify(payload));
    }, []);

    const emitResize = useCallback(
        (cols: number, rows: number, force = false) => {
            if (cols < 2 || rows < 2) return;
            if (!force && lastSizeRef.current.cols === cols && lastSizeRef.current.rows === rows)
                return;
            lastSizeRef.current = { cols, rows };
            sendWs({ type: "resize", cols, rows });
        },
        [sendWs],
    );

    const sendResize = useCallback(
        (force = false) => {
            const fit = fitRef.current;
            const term = termRef.current;
            const host = hostRef.current;
            if (!fit || !term || !host || host.clientWidth <= 0 || host.clientHeight <= 0) return;
            try {
                fit.fit();
                emitResize(term.cols, term.rows, force);
            } catch {
                /* ignore fit errors while hidden */
            }
        },
        [emitResize],
    );

    useEffect(() => {
        const host = hostRef.current;
        if (!host) return undefined;
        let disposed = false;
        let rafId: number | undefined;
        const term = new Terminal({
            cursorBlink: true,
            cursorStyle: "block",
            customGlyphs: true,
            drawBoldTextInBrightColors: true,
            fontFamily: TERMINAL_FONT_FAMILY,
            fontSize: 12.5,
            lineHeight: 1.2,
            minimumContrastRatio: resolvedTheme === "light" ? 4.5 : 1,
            scrollback: 10_000,
            theme: XTERM_THEMES[resolvedTheme],
            allowProposedApi: true,
        });
        const fit = new FitAddon();
        term.loadAddon(fit);
        try {
            term.loadAddon(new Unicode11Addon());
            term.unicode.activeVersion = "11";
        } catch {
            /* fallback */
        }
        try {
            term.loadAddon(new WebLinksAddon());
        } catch {
            /* headless */
        }
        term.open(host);
        term.attachCustomKeyEventHandler((ev) => {
            if (ev.type !== "keydown" || !(ev.ctrlKey || ev.metaKey) || ev.altKey) return true;
            const k = ev.key.toLowerCase();
            if (k === "c" && (ev.shiftKey || term.hasSelection())) {
                if (term.hasSelection()) {
                    void navigator.clipboard?.writeText(term.getSelection());
                    term.clearSelection();
                    return false;
                }
                return !ev.shiftKey;
            }
            return k !== "v";
        });
        termRef.current = term;
        fitRef.current = fit;

        const scheduleResize = () => {
            if (disposed) return;
            if (rafId !== undefined) window.cancelAnimationFrame(rafId);
            rafId = window.requestAnimationFrame(() => {
                rafId = undefined;
                if (!disposed) sendResize();
            });
        };

        const dataSub = term.onData((data) => sendWs({ type: "input", data }));
        const resizeSub = term.onResize(({ cols, rows }) => emitResize(cols, rows));
        const selSub = term.onSelectionChange(() => {
            if (disposed) return;
            const trimmed = term.getSelection().trim();
            if (!trimmed) {
                setSelectionInfo((prev) => (prev === null ? prev : null));
                return;
            }
            const text =
                trimmed.length > MAX_QUOTE_CHARS + 1
                    ? trimmed.slice(0, MAX_QUOTE_CHARS + 1)
                    : trimmed;
            setSelectionInfo({ text, lines: countLines(trimmed) });
        });
        const ro = new ResizeObserver(scheduleResize);
        ro.observe(host);
        sendResize();
        scheduleResize();
        void document.fonts?.ready.then(() => {
            if (!disposed) scheduleResize();
        });

        return () => {
            disposed = true;
            if (rafId !== undefined) window.cancelAnimationFrame(rafId);
            ro.disconnect();
            selSub.dispose();
            resizeSub.dispose();
            dataSub.dispose();
            term.dispose();
            termRef.current = null;
            fitRef.current = null;
            setSelectionInfo(null);
        };
    }, [emitResize, sendResize, sendWs, sessionId]);

    useEffect(() => {
        if (!termRef.current) return;
        termRef.current.options.theme = XTERM_THEMES[resolvedTheme];
        termRef.current.options.minimumContrastRatio = resolvedTheme === "light" ? 4.5 : 1;
    }, [resolvedTheme]);

    const connectWs = useCallback(() => {
        if (reconnectTimerRef.current !== null) {
            window.clearTimeout(reconnectTimerRef.current);
            reconnectTimerRef.current = null;
        }
        intentionalCloseRef.current = false;
        const seq = ++connectSeqRef.current;
        connectAbortRef.current?.abort();
        const ctrl = new AbortController();
        connectAbortRef.current = ctrl;
        if (wsRef.current) {
            const prev = wsRef.current;
            wsRef.current = null;
            prev.close();
        }
        syncConnUi("connecting");

        const scheduleReconnect = () => {
            if (
                intentionalCloseRef.current ||
                !visibleRef.current ||
                reconnectAttemptsRef.current >= MAX_RECONNECT_ATTEMPTS
            ) {
                return;
            }
            const delay = Math.min(1000 * 2 ** reconnectAttemptsRef.current, 10_000);
            reconnectAttemptsRef.current += 1;
            reconnectTimerRef.current = window.setTimeout(() => {
                reconnectTimerRef.current = null;
                connectWs();
            }, delay);
        };

        const openSocket = (wsUrl: string) => {
            if (connectSeqRef.current !== seq || intentionalCloseRef.current) return;
            let ws: WebSocket;
            try {
                ws = new WebSocket(wsUrl);
            } catch {
                syncConnUi("unavailable");
                return;
            }
            wsRef.current = ws;

            ws.addEventListener("open", () => {
                if (wsRef.current !== ws) return;
                reconnectAttemptsRef.current = 0;
                lastSizeRef.current = { cols: 0, rows: 0 };
                syncConnUi("connected");
                sendResize(true);
            });
            ws.addEventListener("message", (ev) => {
                const term = termRef.current;
                if (wsRef.current !== ws || !term || typeof ev.data !== "string") return;
                try {
                    const msg = JSON.parse(ev.data) as {
                        kind?: string;
                        session?: { terminalId?: string; generation?: number };
                        snapshot?: { data?: string; seq?: number };
                        frame?: { data?: string; seq?: number };
                        data?: string;
                        error?: unknown;
                    };
                    const ackSeq = (seqNum?: number) => {
                        if (typeof seqNum === "number" && seqNum > lastSeqRef.current) {
                            lastSeqRef.current = seqNum;
                            sendWs({ type: "ack", throughSeq: seqNum });
                        }
                    };
                    if (msg.kind === "seed") {
                        if (msg.session?.terminalId) {
                            terminalIdentityRef.current = {
                                terminalId: msg.session.terminalId,
                                ...(typeof msg.session.generation === "number"
                                    ? { generation: msg.session.generation }
                                    : {}),
                            };
                        }
                        if (msg.snapshot?.data) {
                            term.reset();
                            term.write(msg.snapshot.data);
                        }
                        ackSeq(msg.snapshot?.seq);
                    } else if (msg.kind === "output" && msg.frame) {
                        if (msg.frame.data) term.write(msg.frame.data);
                        ackSeq(msg.frame.seq);
                    } else if (typeof msg.data === "string") term.write(msg.data);
                    else if (msg.kind === "closed" || msg.kind === "exit") {
                        if (!(msg.kind === "closed" && msg.error && terminalIdentityRef.current)) {
                            intentionalCloseRef.current = true;
                        }
                        terminalIdentityRef.current = null;
                        lastSeqRef.current = 0;
                        syncConnUi("closed");
                    }
                } catch {
                    term.write(ev.data);
                }
            });
            ws.addEventListener("error", () => {
                if (wsRef.current === ws) syncConnUi("unavailable");
            });
            ws.addEventListener("close", () => {
                if (wsRef.current !== ws) return;
                const wasConnecting = connStateRef.current === "connecting";
                syncConnUi(wasConnecting ? "unavailable" : "closed");
                scheduleReconnect();
            });
        };

        void resolveTerminalWsUrl(
            endpoint,
            {
                sessionId,
                ...(project?.instance ? { instance: project.instance } : {}),
                ...(worktreePath ? { workspace: worktreePath } : {}),
                ...(terminalIdentityRef.current
                    ? {
                          terminalId: terminalIdentityRef.current.terminalId,
                          ...(terminalIdentityRef.current.generation !== undefined
                              ? { generation: terminalIdentityRef.current.generation }
                              : {}),
                          ...(lastSeqRef.current > 0 ? { fromSeq: lastSeqRef.current } : {}),
                      }
                    : {}),
            },
            ctrl.signal,
        ).then(
            (wsUrl) => {
                if (connectAbortRef.current === ctrl) connectAbortRef.current = null;
                openSocket(wsUrl);
            },
            (err) => {
                if (connectAbortRef.current === ctrl) connectAbortRef.current = null;
                if (connectSeqRef.current !== seq || intentionalCloseRef.current) return;
                syncConnUi("unavailable");
                if (!(err instanceof WsTicketAuthError)) scheduleReconnect();
            },
        );
    }, [endpoint, project?.instance, worktreePath, sendResize, sendWs, sessionId, syncConnUi]);

    useEffect(() => {
        connectWs();
        return () => {
            intentionalCloseRef.current = true;
            connectSeqRef.current += 1;
            connectAbortRef.current?.abort();
            connectAbortRef.current = null;
            if (reconnectTimerRef.current !== null) {
                window.clearTimeout(reconnectTimerRef.current);
                reconnectTimerRef.current = null;
            }
            const ws = wsRef.current;
            wsRef.current = null;
            ws?.close();
        };
    }, [connectWs]);

    useEffect(() => {
        syncConnUi(connStateRef.current);
    }, [t, syncConnUi]);

    useEffect(() => {
        if (!visible) return undefined;
        if (
            !intentionalCloseRef.current &&
            !connectAbortRef.current &&
            (!wsRef.current || wsRef.current.readyState === WebSocket.CLOSED)
        ) {
            reconnectAttemptsRef.current = 0;
            connectWs();
        }
        const raf = window.requestAnimationFrame(() => {
            sendResize(true);
            if (onClose) termRef.current?.focus();
        });
        return () => window.cancelAnimationFrame(raf);
    }, [visible, sendResize, onClose, connectWs]);

    const handleQuoteSelection = useCallback(() => {
        if (!selectionInfo || !activeThreadId) return;
        client.setDraftQuote(activeThreadId, {
            itemId: `terminal:${Date.now()}`,
            source: t("Terminal"),
            text: formatFencedQuote(selectionInfo.text),
        });
        termRef.current?.clearSelection();
        setSelectionInfo(null);
        window.requestAnimationFrame(() => focusComposerInput(true));
        notify(
            t("Quoted terminal selection ({count} lines)", { count: selectionInfo.lines }),
            "info",
        );
    }, [activeThreadId, client, notify, selectionInfo, t]);

    const effectiveCwd = worktreePath ?? project?.path;
    const cwdLabel = effectiveCwd ? `${project?.instance ?? "local"}:${effectiveCwd}` : undefined;

    return (
        <section
            className={`${styles.flexColFill} ${styles.terminalPane}`}
            style={visible ? undefined : { display: "none" }}
            aria-label={t("Workspace terminal")}
            data-testid="terminal-tab-view"
        >
            <div className={`${styles.panelHead} ${styles.terminalHead}`}>
                <div className={`${styles.rowLeft} ${styles.terminalHeadLeft}`}>
                    <TerminalIcon size={13} />
                    <span className={styles.title12}>{t("Terminal")}</span>
                    <span ref={badgeRef} className="h-badge h-badge-blue">
                        {t("Connecting")}
                    </span>
                    {cwdLabel && (
                        <span
                            className={`${styles.mono} ${styles.muted11} ${styles.ellipsis}`}
                            dir="ltr"
                            title={cwdLabel}
                        >
                            {cwdLabel}
                        </span>
                    )}
                </div>
                <div className={styles.inlineActions}>
                    {selectionInfo && activeThreadId && (
                        <button
                            type="button"
                            className="h-btn h-btn-secondary h-btn-xs"
                            data-testid="terminal-quote-btn"
                            aria-label={t("Quote to Chat")}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={handleQuoteSelection}
                        >
                            <QuoteIcon size={11} />
                            <span>{t("Quote to Chat")}</span>
                            <span className={styles.quoteLineBadge}>{selectionInfo.lines}L</span>
                        </button>
                    )}
                    <button
                        ref={ctrlCRef}
                        type="button"
                        className="h-btn h-btn-ghost h-btn-xs"
                        aria-label={t("Send Ctrl+C interrupt")}
                        disabled
                        onClick={() => sendWs({ type: "input", data: "\x03" })}
                    >
                        <StopIcon size={10} />
                        <span>Ctrl+C</span>
                    </button>
                    <IconBtn
                        label={t("Reconnect terminal")}
                        onClick={() => {
                            reconnectAttemptsRef.current = 0;
                            terminalIdentityRef.current = null;
                            lastSeqRef.current = 0;
                            connectWs();
                        }}
                    >
                        <RefreshIcon size={12} />
                    </IconBtn>
                    <IconBtn label={t("Clear terminal")} onClick={() => termRef.current?.clear()}>
                        <TrashIcon size={12} />
                    </IconBtn>
                    {onClose && (
                        <IconBtn label={t("Close")} onClick={onClose}>
                            <XIcon size={13} />
                        </IconBtn>
                    )}
                </div>
            </div>

            <div ref={noticeRef} className={styles.terminalNotice} hidden>
                {t("Terminal unavailable")}
            </div>

            <div
                ref={hostRef}
                className={styles.terminalHost}
                onClick={() => termRef.current?.focus()}
            />
        </section>
    );
});

interface TermTabItem {
    readonly id: string;
    readonly label: string;
}

/** Multi-terminal container (`@xterm/xterm` over `WS /ws/terminal`, R25 keep-alive). */
export const EdgeTerminalTab = memo(function EdgeTerminalTab({
    sessionId,
    threadId,
    visible,
    onClose,
}: {
    readonly sessionId: string;
    readonly threadId?: string;
    readonly visible: boolean;
    readonly onClose?: () => void;
}) {
    const { t } = useI18n();
    const nextSeqRef = useRef(2);
    const [tabs, setTabs] = useState<readonly TermTabItem[]>([{ id: "t1", label: "1" }]);
    const [activeId, setActiveId] = useState("t1");

    useEffect(() => {
        nextSeqRef.current = 2;
        setTabs([{ id: "t1", label: "1" }]);
        setActiveId("t1");
    }, [sessionId]);

    const addTab = () => {
        const seq = nextSeqRef.current++;
        const id = `t${seq}`;
        setTabs((prev) => [...prev, { id, label: String(seq) }]);
        setActiveId(id);
    };

    const closeTab = (id: string) => {
        setTabs((prev) => {
            if (prev.length <= 1) return prev;
            const next = prev.filter((item) => item.id !== id);
            if (activeId === id) setActiveId(next[next.length - 1]!.id);
            return next;
        });
    };

    return (
        <div className={styles.flexColFill}>
            <div className={styles.termTabBar} role="tablist" aria-label={t("Terminal tabs")}>
                {tabs.map((tab) => {
                    const active = tab.id === activeId;
                    return (
                        <div
                            key={tab.id}
                            role="tab"
                            aria-selected={active}
                            className={`${styles.termTab}${active ? ` ${styles.termTabActive}` : ""}`}
                            onClick={() => setActiveId(tab.id)}
                        >
                            <TerminalIcon size={11} />
                            <span>
                                {t("Terminal")} {tab.label}
                            </span>
                            {tabs.length > 1 && (
                                <button
                                    type="button"
                                    className={styles.fileTabClose}
                                    aria-label={t("Close")}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        closeTab(tab.id);
                                    }}
                                >
                                    <XIcon size={10} />
                                </button>
                            )}
                        </div>
                    );
                })}
                <IconBtn label={t("New terminal")} onClick={addTab}>
                    <PlusIcon size={11} />
                </IconBtn>
            </div>
            {tabs.map((tab) => (
                <EdgeTerminalPane
                    key={`${sessionId}:${tab.id}`}
                    sessionId={sessionId}
                    threadId={threadId}
                    visible={visible && tab.id === activeId}
                    onClose={onClose}
                />
            ))}
        </div>
    );
});
