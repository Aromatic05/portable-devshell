import type { TerminalExecResponse } from "@portable-devshell/harness-client-runtime";
import type { ProjectScriptRecord, ThreadRecord } from "@portable-devshell/harness-contracts";
import {
    Fragment,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type CSSProperties,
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
const FG = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;
const PAL16 = [
    "#1e293b",
    "#ef4444",
    "#10b981",
    "#f59e0b",
    "#3b82f6",
    "#a855f7",
    "#06b6d4",
    "#e2e8f0",
    "#64748b",
    "#f87171",
    "#34d399",
    "#fbbf24",
    "#60a5fa",
    "#c084fc",
    "#22d3ee",
    "#f8fafc",
];
const CUBE = [0, 95, 135, 175, 215, 255];

const fgCls = (c: number) =>
    c >= 30 && c <= 37
        ? `ansi-fg-${FG[c - 30]}`
        : c >= 90 && c <= 97
          ? `ansi-fg-bright-${FG[c - 90]}`
          : undefined;
const bgCls = (c: number) =>
    c >= 40 && c <= 47
        ? `ansi-bg-${FG[c - 40]}`
        : c >= 100 && c <= 107
          ? `ansi-bg-${FG[c - 100]}`
          : undefined;
const ansi256 = (c: number): string | undefined => {
    if (c < 0 || c > 255) return undefined;
    if (c < 16) return PAL16[c];
    if (c >= 232) {
        const g = 8 + (c - 232) * 10;
        return `rgb(${g}, ${g}, ${g})`;
    }
    const o = c - 16;
    return `rgb(${CUBE[Math.floor(o / 36)]}, ${CUBE[Math.floor((o % 36) / 6)]}, ${CUBE[o % 6]})`;
};

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const STRIP_RE = new RegExp(
    `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}[PX^_][\\s\\S]*?${ESC}\\\\|${ESC}\\[[0-9;?]*[A-Za-ln-z@\`~]|${ESC}(?:[()#][0-9A-Za-z]|[=>78DEHMNc])`,
    "gu",
);
const SGR_RE = new RegExp(`${ESC}\\[([0-9;]*)m`, "gu");
const ESC_RE = new RegExp(ESC, "gu");
const KEYS: Record<string, string> = {
    Enter: "\r",
    Backspace: "\x7f",
    Tab: "\t",
    Escape: ESC,
    ArrowUp: `${ESC}[A`,
    ArrowDown: `${ESC}[B`,
    ArrowRight: `${ESC}[C`,
    ArrowLeft: `${ESC}[D`,
    Home: `${ESC}[H`,
    End: `${ESC}[F`,
};

const resolveCr = (line: string, keep: boolean): string => {
    if (!line.includes("\r")) return line;
    let out = "";
    for (const p of line.split("\r")) if (p) out = p;
    return keep && line.endsWith("\r") ? `${out}\r` : out;
};
const appendPty = (prev: string, chunk: string): string => {
    const base = prev.endsWith("\r") && chunk.startsWith("\n") ? prev.slice(0, -1) : prev;
    const inc = chunk.replace(/\r\n/gu, "\n");
    if (!inc.includes("\r") && !base.endsWith("\r")) return base + inc;
    const nl = base.lastIndexOf("\n");
    const lines = ((nl === -1 ? base : base.slice(nl + 1)) + inc)
        .split("\n")
        .map((l, i, a) => resolveCr(l, i === a.length - 1));
    return (nl === -1 ? "" : base.slice(0, nl + 1)) + lines.join("\n");
};

export function parseAnsiSegments(
    raw: string,
): Array<{ text: string; className?: string; style?: CSSProperties }> {
    if (!raw) return [];
    const cleaned = raw
        .replace(/\r\n/gu, "\n")
        .split("\n")
        .map((l) => resolveCr(l, false))
        .join("\n")
        .replace(STRIP_RE, "");
    const out: Array<{ text: string; className?: string; style?: CSSProperties }> = [];
    const st = {
        fgCls: "",
        bgCls: "",
        fgCol: "",
        bgCol: "",
        bold: false,
        dim: false,
        italic: false,
        underline: false,
        inverse: false,
    };
    const push = (txt: string) => {
        const t = txt.replace(ESC_RE, "");
        if (!t) return;
        const cls = [
            st.bold && "ansi-bold",
            st.dim && "ansi-dim",
            st.italic && "ansi-italic",
            st.underline && "ansi-underline",
            st.inverse && "ansi-inverse",
            st.fgCls,
            st.bgCls,
        ]
            .filter(Boolean)
            .join(" ");
        const style: CSSProperties = {
            ...(st.fgCol ? { color: st.fgCol } : {}),
            ...(st.bgCol ? { backgroundColor: st.bgCol } : {}),
        };
        out.push({
            text: t,
            ...(cls ? { className: cls } : {}),
            ...(st.fgCol || st.bgCol ? { style } : {}),
        });
    };
    let last = 0;
    SGR_RE.lastIndex = 0;
    for (let m = SGR_RE.exec(cleaned); m !== null; m = SGR_RE.exec(cleaned)) {
        if (m.index > last) push(cleaned.slice(last, m.index));
        const codes = m[1] ? m[1].split(";").map((p) => (p ? Number(p) : 0)) : [0];
        for (let i = 0; i < codes.length; i += 1) {
            const c = codes[i];
            if (!c || Number.isNaN(c))
                Object.assign(st, {
                    fgCls: "",
                    bgCls: "",
                    fgCol: "",
                    bgCol: "",
                    bold: false,
                    dim: false,
                    italic: false,
                    underline: false,
                    inverse: false,
                });
            else if (c === 1) st.bold = true;
            else if (c === 2) st.dim = true;
            else if (c === 3) st.italic = true;
            else if (c === 4) st.underline = true;
            else if (c === 7) st.inverse = true;
            else if (c === 22) {
                st.bold = false;
                st.dim = false;
            } else if (c === 23) st.italic = false;
            else if (c === 24) st.underline = false;
            else if (c === 27) st.inverse = false;
            else if (c === 39) {
                st.fgCls = "";
                st.fgCol = "";
            } else if (c === 49) {
                st.bgCls = "";
                st.bgCol = "";
            } else if (fgCls(c)) {
                st.fgCls = fgCls(c)!;
                st.fgCol = "";
            } else if (bgCls(c)) {
                st.bgCls = bgCls(c)!;
                st.bgCol = "";
            } else if (c === 38 || c === 48) {
                const isFg = c === 38,
                    mode = codes[i + 1];
                const setColor = (cls: string, col: string) => {
                    if (isFg) {
                        st.fgCls = cls;
                        st.fgCol = col;
                    } else {
                        st.bgCls = cls;
                        st.bgCol = col;
                    }
                };
                if (mode === 5 && codes[i + 2] !== undefined) {
                    const p = codes[i + 2];
                    if (p >= 0 && p < 16)
                        setColor(
                            (isFg
                                ? fgCls(p < 8 ? 30 + p : 82 + p)
                                : bgCls(p < 8 ? 40 + p : 92 + p)) ?? "",
                            "",
                        );
                    else setColor("", ansi256(p) ?? "");
                    i += 2;
                } else if (mode === 2 && codes[i + 4] !== undefined) {
                    const cl = (n: number) => Math.max(0, Math.min(255, n || 0));
                    setColor(
                        "",
                        `rgb(${cl(codes[i + 2])}, ${cl(codes[i + 3])}, ${cl(codes[i + 4])})`,
                    );
                    i += 4;
                }
            }
        }
        last = SGR_RE.lastIndex;
    }
    if (last < cleaned.length) push(cleaned.slice(last));
    return out;
}

function AnsiText({ text }: { text: string }) {
    const segs = useMemo(() => parseAnsiSegments(text), [text]);
    return (
        <>
            {segs.map((s, i) =>
                s.className || s.style ? (
                    <span key={i} className={s.className} style={s.style}>
                        {s.text}
                    </span>
                ) : (
                    <Fragment key={i}>{s.text}</Fragment>
                ),
            )}
        </>
    );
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

    const outRef = useRef<HTMLDivElement | null>(null);
    const inRef = useRef<HTMLInputElement | null>(null);
    const wsRef = useRef<WebSocket | null>(null);
    const resizeRef = useRef<{ startY: number; startH: number } | undefined>();
    const curState = threadId ? (byThread[threadId] ?? EMPTY) : EMPTY;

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
        const el = outRef.current;
        if (!el || el.clientWidth <= 0 || el.clientHeight <= 0) return { cols: 100, rows: 30 };
        return {
            cols: Math.max(20, Math.min(300, Math.floor((el.clientWidth - 24) / 7.4))),
            rows: Math.max(6, Math.min(120, Math.floor((el.clientHeight - 16) / 18))),
        };
    }, []);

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
        let dead = false,
            ready = false;
        setPtyState("connecting");
        setTruePty(false);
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
                patchThread(threadId, (p) => ({ ...p, ptyOutput: "", exitCode: undefined }));
                sendWs({ type: "resize", ...gridSize() });
            } else if (msg.type === "output" && typeof msg.data === "string") {
                const chunk = msg.data;
                patchThread(threadId, (p) => {
                    const next = appendPty(p.ptyOutput, chunk);
                    return {
                        ...p,
                        ptyOutput: next.length > 65536 ? next.slice(next.length - 65536) : next,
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

    useEffect(() => {
        if (
            !open ||
            ptyState !== "connected" ||
            !outRef.current ||
            typeof ResizeObserver === "undefined"
        )
            return undefined;
        const obs = new ResizeObserver(() => sendWs({ type: "resize", ...gridSize() }));
        obs.observe(outRef.current);
        return () => obs.disconnect();
    }, [open, ptyState, gridSize, sendWs]);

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
        if (outRef.current) outRef.current.scrollTop = outRef.current.scrollHeight;
    }, [curState.entries, curState.ptyOutput]);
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
                className="terminal-output mono"
                dir="ltr"
                tabIndex={0}
                role="region"
                aria-label={t("Terminal output")}
                onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
                    if (!ptyActive || e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.ctrlKey && !e.metaKey && !e.altKey) {
                        const k = e.key.toLowerCase();
                        if (k === "c" && !window.getSelection?.()?.toString()) {
                            e.preventDefault();
                            sendWs({ type: "signal", signal: "SIGINT" });
                        } else if (k === "d") {
                            e.preventDefault();
                            sendWs({ type: "signal", signal: "EOF" });
                        } else if (k === "l") {
                            e.preventDefault();
                            clearOut();
                        }
                        return;
                    }
                    if (e.metaKey || e.altKey) return;
                    const seq = KEYS[e.key] ?? (e.key.length === 1 ? e.key : undefined);
                    if (seq) {
                        e.preventDefault();
                        sendWs({ type: "input", data: seq });
                    }
                }}
            >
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
                            <pre className="terminal-pty-stream">
                                <AnsiText text={curState.ptyOutput} />
                            </pre>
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
                                            variant={entry.exitCode === 0 ? "emerald" : "rose"}
                                            mono
                                        >
                                            {t("exit {code}", { code: entry.exitCode })}
                                        </Tag>
                                    ) : null}
                                </div>
                                {entry.stdout && (
                                    <pre className="terminal-stdout">
                                        <AnsiText text={entry.stdout} />
                                    </pre>
                                )}
                                {entry.stderr && (
                                    <pre className="terminal-stderr">
                                        <AnsiText text={entry.stderr} />
                                    </pre>
                                )}
                            </div>
                        ))}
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
