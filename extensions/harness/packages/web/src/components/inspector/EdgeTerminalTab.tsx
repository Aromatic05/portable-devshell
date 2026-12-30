import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal, type ITheme } from "@xterm/xterm";
import { memo, useCallback, useEffect, useRef } from "react";

import {
    useHarness,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { buildTerminalWsUrl } from "../../lib/endpoint.js";
import styles from "../../styles/Inspector.module.css";
import { PlayIcon, RefreshIcon, StopIcon, TerminalIcon, TrashIcon, XIcon } from "../ui/Icons.js";
import { Btn, IconBtn, type BadgeVariant } from "../ui/Primitives.js";

type TermConnState = "connecting" | "connected" | "unavailable" | "closed";

interface ScriptRunRecord {
    readonly id: string;
    readonly name: string;
    readonly command: string;
    readonly stdout: string;
    readonly stderr: string;
    readonly exitCode: number | null;
}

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

/** Edge Terminal tab (`@xterm/xterm` over `WS /ws/terminal`) + `project.scripts` runner (R25 keep-alive). */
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
    const { client, endpoint, resolvedTheme } = useHarness();
    const project = useHarnessSelector((s) => {
        const sess = s.server.sessions[sessionId];
        return sess ? s.server.projects[sess.projectId] : undefined;
    });
    const { t } = useI18n();
    const runAction = useRunAction();

    const hostRef = useRef<HTMLDivElement | null>(null);
    const termRef = useRef<Terminal | null>(null);
    const fitRef = useRef<FitAddon | null>(null);
    const wsRef = useRef<WebSocket | null>(null);
    const connStateRef = useRef<TermConnState>("connecting");
    const lastSizeRef = useRef({ cols: 0, rows: 0 });
    const runningScriptRef = useRef<string | undefined>(undefined);
    const lastRunRef = useRef<ScriptRunRecord | undefined>(undefined);

    const badgeRef = useRef<HTMLSpanElement | null>(null);
    const ctrlCRef = useRef<HTMLButtonElement | null>(null);
    const noticeRef = useRef<HTMLDivElement | null>(null);
    const scriptsBarRef = useRef<HTMLDivElement | null>(null);
    const scriptOutRef = useRef<HTMLDivElement | null>(null);
    const scriptCmdRef = useRef<HTMLSpanElement | null>(null);
    const scriptExitRef = useRef<HTMLSpanElement | null>(null);
    const scriptStdoutRef = useRef<HTMLPreElement | null>(null);
    const scriptStderrRef = useRef<HTMLPreElement | null>(null);
    const tRef = useRef(t);
    tRef.current = t;

    const scripts = project?.scripts ?? [];

    const syncScriptOut = useCallback((rec?: ScriptRunRecord) => {
        lastRunRef.current = rec;
        const wrap = scriptOutRef.current;
        if (!wrap) return;
        const show = Boolean(rec && connStateRef.current !== "connected");
        wrap.hidden = !show;
        if (!rec) return;
        if (scriptCmdRef.current) scriptCmdRef.current.textContent = `$ ${rec.command}`;
        if (scriptExitRef.current) {
            scriptExitRef.current.className = `h-badge h-mono ${rec.exitCode === 0 ? "h-badge-emerald" : "h-badge-rose"}`;
            scriptExitRef.current.textContent = tRef.current("exit {code}", {
                code: rec.exitCode ?? 0,
            });
        }
        if (scriptStdoutRef.current) {
            scriptStdoutRef.current.textContent = rec.stdout;
            scriptStdoutRef.current.hidden = !rec.stdout;
        }
        if (scriptStderrRef.current) {
            scriptStderrRef.current.textContent = rec.stderr;
            scriptStderrRef.current.hidden = !rec.stderr;
        }
    }, []);

    const syncConnUi = useCallback((next: TermConnState) => {
        connStateRef.current = next;
        const [variant, key] = TERM_STATUS_BADGE[next];
        if (badgeRef.current) {
            badgeRef.current.className = `h-badge h-badge-${variant}`;
            badgeRef.current.textContent = tRef.current(key);
        }
        if (ctrlCRef.current) ctrlCRef.current.disabled = next !== "connected";
        if (noticeRef.current) noticeRef.current.hidden = next !== "unavailable";
        if (scriptOutRef.current) {
            scriptOutRef.current.hidden = !lastRunRef.current || next === "connected";
        }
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
            resizeSub.dispose();
            dataSub.dispose();
            term.dispose();
            termRef.current = null;
            fitRef.current = null;
        };
    }, [emitResize, sendResize, sendWs, sessionId]);

    useEffect(() => {
        if (!termRef.current) return;
        termRef.current.options.theme = XTERM_THEMES[resolvedTheme];
        termRef.current.options.minimumContrastRatio = resolvedTheme === "light" ? 4.5 : 1;
    }, [resolvedTheme]);

    const connectWs = useCallback(() => {
        if (wsRef.current) {
            const prev = wsRef.current;
            wsRef.current = null;
            prev.close();
        }
        const wsUrl = buildTerminalWsUrl(endpoint, {
            sessionId,
            ...(project?.instance ? { instance: project.instance } : {}),
            ...(project?.path ? { workspace: project.path } : {}),
        });
        syncConnUi("connecting");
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
                    snapshot?: { data?: string };
                    frame?: { data?: string };
                    data?: string;
                };
                if (msg.kind === "seed" && msg.snapshot?.data) {
                    term.reset();
                    term.write(msg.snapshot.data);
                } else if (msg.kind === "output" && msg.frame?.data) term.write(msg.frame.data);
                else if (typeof msg.data === "string") term.write(msg.data);
                else if (msg.kind === "closed" || msg.kind === "exit") syncConnUi("closed");
            } catch {
                term.write(ev.data);
            }
        });
        ws.addEventListener("error", () => {
            if (wsRef.current === ws) syncConnUi("unavailable");
        });
        ws.addEventListener("close", () => {
            if (wsRef.current !== ws) return;
            syncConnUi(connStateRef.current === "connecting" ? "unavailable" : "closed");
        });
    }, [endpoint, project?.instance, project?.path, sendResize, sessionId, syncConnUi]);

    useEffect(() => {
        connectWs();
        return () => {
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
        const raf = window.requestAnimationFrame(() => {
            sendResize(true);
            if (onClose) termRef.current?.focus();
        });
        return () => window.cancelAnimationFrame(raf);
    }, [visible, sendResize, onClose]);

    const setScriptsDisabled = (disabled: boolean) => {
        scriptsBarRef.current?.querySelectorAll("button").forEach((b) => {
            b.disabled = disabled;
        });
    };

    const runScript = async (id: string, name: string, command: string) => {
        if (runningScriptRef.current) return;
        runningScriptRef.current = id;
        setScriptsDisabled(true);
        const term = termRef.current;
        term?.writeln(`\r\n\x1b[36m$ ${command}\x1b[0m`);
        try {
            const res = await runAction(() =>
                client.workspace.execScript({
                    sessionId,
                    ...(threadId ? { threadId } : {}),
                    command,
                }),
            );
            if (res && term) {
                if (res.stdout) term.write(res.stdout.replace(/\r?\n/gu, "\r\n"));
                if (res.stderr)
                    term.write(`\x1b[31m${res.stderr.replace(/\r?\n/gu, "\r\n")}\x1b[0m`);
                term.writeln(`\r\n\x1b[90m[exit ${res.exitCode ?? 0}]\x1b[0m`);
            }
            if (res) syncScriptOut({ id, name, command, ...res });
        } finally {
            runningScriptRef.current = undefined;
            setScriptsDisabled(false);
        }
    };

    const cwdLabel = project ? `${project.instance}:${project.path}` : undefined;

    return (
        <section
            className={`${styles.flexColFill} ${styles.terminalPane}`}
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
                    <button
                        ref={ctrlCRef}
                        type="button"
                        className="h-btn h-btn-ghost h-btn-xs"
                        aria-label={t("Send Ctrl+C interrupt")}
                        disabled
                        onClick={() => sendWs({ type: "signal", signal: "SIGINT" })}
                    >
                        <StopIcon size={10} />
                        <span>Ctrl+C</span>
                    </button>
                    <IconBtn label={t("Reconnect terminal")} onClick={connectWs}>
                        <RefreshIcon size={12} />
                    </IconBtn>
                    <IconBtn
                        label={t("Clear terminal")}
                        onClick={() => {
                            termRef.current?.clear();
                            syncScriptOut(undefined);
                        }}
                    >
                        <TrashIcon size={12} />
                    </IconBtn>
                    {onClose && (
                        <IconBtn label={t("Close")} onClick={onClose}>
                            <XIcon size={13} />
                        </IconBtn>
                    )}
                </div>
            </div>

            {scripts.length > 0 && (
                <div
                    ref={scriptsBarRef}
                    className={styles.terminalScriptsBar}
                    aria-label={t("Project Scripts")}
                >
                    <span className={styles.terminalScriptsLabel}>{t("Project Scripts")}</span>
                    {scripts.map((s) => (
                        <Btn
                            key={s.id}
                            variant="secondary"
                            size="xs"
                            icon={<PlayIcon size={10} />}
                            title={s.command}
                            onClick={() => void runScript(s.id, s.name, s.command)}
                        >
                            {s.name}
                        </Btn>
                    ))}
                </div>
            )}

            <div ref={noticeRef} className={styles.terminalNotice} hidden>
                {t("Terminal unavailable")}
            </div>

            <div
                ref={hostRef}
                className={styles.terminalHost}
                onClick={() => termRef.current?.focus()}
            />

            <div ref={scriptOutRef} className={styles.terminalScriptOutput} hidden>
                <div className={styles.rowBetween}>
                    <div className={styles.inlineActions}>
                        <span ref={scriptCmdRef} className={`${styles.mono} ${styles.text115}`} />
                        <span ref={scriptExitRef} className="h-badge h-mono" />
                    </div>
                    <IconBtn label={t("Close")} onClick={() => syncScriptOut(undefined)}>
                        <XIcon size={11} />
                    </IconBtn>
                </div>
                <pre ref={scriptStdoutRef} className={styles.terminalScriptPre} hidden />
                <pre
                    ref={scriptStderrRef}
                    className={`${styles.terminalScriptPre} ${styles.textRose}`}
                    hidden
                />
            </div>
        </section>
    );
});
