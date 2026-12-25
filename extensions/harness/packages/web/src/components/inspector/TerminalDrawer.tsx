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
import "../../styles/panels.css";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { PlayIcon, RefreshIcon, StopIcon, TerminalIcon, TrashIcon, XIcon } from "../ui/Icons.js";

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

type PtyConnectionState = "idle" | "connecting" | "connected" | "exited" | "fallback";

interface ThreadTerminalState {
    entries: TerminalEntry[];
    ptyOutput: string;
    history: string[];
    exitCode?: number | null;
}

const EMPTY_THREAD_STATE: ThreadTerminalState = {
    entries: [],
    ptyOutput: "",
    history: [],
};

const MAX_PTY_BUFFER_CHARS = 64 * 1024;
const MAX_CACHED_THREADS = 20;

interface AnsiStyleState {
    fgClass?: string;
    bgClass?: string;
    fgColor?: string;
    bgColor?: string;
    bold: boolean;
    dim: boolean;
    italic: boolean;
    underline: boolean;
    inverse: boolean;
}

interface AnsiSegment {
    text: string;
    className?: string;
    style?: CSSProperties;
}

const STANDARD_FG: Readonly<Record<number, string>> = {
    30: "ansi-fg-black",
    31: "ansi-fg-red",
    32: "ansi-fg-green",
    33: "ansi-fg-yellow",
    34: "ansi-fg-blue",
    35: "ansi-fg-magenta",
    36: "ansi-fg-cyan",
    37: "ansi-fg-white",
    90: "ansi-fg-bright-black",
    91: "ansi-fg-bright-red",
    92: "ansi-fg-bright-green",
    93: "ansi-fg-bright-yellow",
    94: "ansi-fg-bright-blue",
    95: "ansi-fg-bright-magenta",
    96: "ansi-fg-bright-cyan",
    97: "ansi-fg-bright-white",
};

const STANDARD_BG: Readonly<Record<number, string>> = {
    40: "ansi-bg-black",
    41: "ansi-bg-red",
    42: "ansi-bg-green",
    43: "ansi-bg-yellow",
    44: "ansi-bg-blue",
    45: "ansi-bg-magenta",
    46: "ansi-bg-cyan",
    47: "ansi-bg-white",
    100: "ansi-bg-black",
    101: "ansi-bg-red",
    102: "ansi-bg-green",
    103: "ansi-bg-yellow",
    104: "ansi-bg-blue",
    105: "ansi-bg-magenta",
    106: "ansi-bg-cyan",
    107: "ansi-bg-white",
};

function ansi256ToCss(code: number): string | undefined {
    if (code < 0 || code > 255) {
        return undefined;
    }
    if (code < 16) {
        const palette = [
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
        return palette[code];
    }
    if (code >= 232) {
        const gray = 8 + (code - 232) * 10;
        return `rgb(${gray}, ${gray}, ${gray})`;
    }
    const offset = code - 16;
    const r = Math.floor(offset / 36);
    const g = Math.floor((offset % 36) / 6);
    const b = offset % 6;
    const steps = [0, 95, 135, 175, 215, 255];
    return `rgb(${steps[r] ?? 0}, ${steps[g] ?? 0}, ${steps[b] ?? 0})`;
}

// Control sequence patterns constructed dynamically to avoid ESLint no-control-regex warnings
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const OSC_REGEX = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "gu");
const DCS_REGEX = new RegExp(`${ESC}[PX^_][\\s\\S]*?${ESC}\\\\`, "gu");
const NON_SGR_CSI_REGEX = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-ln-z@\`~]`, "gu");
const TWO_BYTE_ESC_REGEX = new RegExp(`${ESC}(?:[()#][0-9A-Za-z]|[=>78DEHMNc])`, "gu");
const SGR_TOKEN_REGEX = new RegExp(`${ESC}\\[([0-9;]*)m`, "gu");
const STRAY_ESC_REGEX = new RegExp(ESC, "gu");

function resolveCarriageReturnsInLine(line: string, preserveTrailingCr: boolean): string {
    if (!line.includes("\r")) {
        return line;
    }
    const endsWithCr = line.endsWith("\r");
    const parts = line.split("\r");
    let resolved = "";
    for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i] ?? "";
        if (part.length > 0) {
            resolved = part;
        }
    }
    return preserveTrailingCr && endsWithCr ? `${resolved}\r` : resolved;
}

function appendPtyOutputChunk(prev: string, chunk: string): string {
    let base = prev;
    let incoming = chunk;
    if (base.endsWith("\r") && incoming.startsWith("\n")) {
        base = base.slice(0, -1);
    }
    incoming = incoming.replace(/\r\n/gu, "\n");
    if (!incoming.includes("\r") && !base.endsWith("\r")) {
        return base + incoming;
    }
    const lastNewline = base.lastIndexOf("\n");
    const prefix = lastNewline === -1 ? "" : base.slice(0, lastNewline + 1);
    const tail = (lastNewline === -1 ? base : base.slice(lastNewline + 1)) + incoming;
    const lines = tail
        .split("\n")
        .map((line, idx, all) => resolveCarriageReturnsInLine(line, idx === all.length - 1));
    return prefix + lines.join("\n");
}

function sanitizeControlChars(raw: string): string {
    const normalized = raw
        .replace(/\r\n/gu, "\n")
        .split("\n")
        .map((line) => resolveCarriageReturnsInLine(line, false))
        .join("\n");
    return normalized
        .replace(OSC_REGEX, "")
        .replace(DCS_REGEX, "")
        .replace(NON_SGR_CSI_REGEX, "")
        .replace(TWO_BYTE_ESC_REGEX, "");
}

function buildSegmentMeta(state: AnsiStyleState): {
    className?: string;
    style?: CSSProperties;
} {
    const classes: string[] = [];
    if (state.bold) classes.push("ansi-bold");
    if (state.dim) classes.push("ansi-dim");
    if (state.italic) classes.push("ansi-italic");
    if (state.underline) classes.push("ansi-underline");
    if (state.inverse) classes.push("ansi-inverse");
    if (state.fgClass !== undefined) classes.push(state.fgClass);
    if (state.bgClass !== undefined) classes.push(state.bgClass);

    const style: CSSProperties = {};
    let hasStyle = false;
    if (state.fgColor !== undefined) {
        style.color = state.fgColor;
        hasStyle = true;
    }
    if (state.bgColor !== undefined) {
        style.backgroundColor = state.bgColor;
        hasStyle = true;
    }

    return {
        ...(classes.length > 0 ? { className: classes.join(" ") } : {}),
        ...(hasStyle ? { style } : {}),
    };
}

export function parseAnsiSegments(raw: string): AnsiSegment[] {
    if (raw.length === 0) {
        return [];
    }
    const cleaned = sanitizeControlChars(raw);
    const segments: AnsiSegment[] = [];
    const state: AnsiStyleState = {
        bold: false,
        dim: false,
        italic: false,
        underline: false,
        inverse: false,
    };

    let lastIndex = 0;
    SGR_TOKEN_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null = SGR_TOKEN_REGEX.exec(cleaned);

    while (match !== null) {
        if (match.index > lastIndex) {
            const chunk = cleaned.slice(lastIndex, match.index).replace(STRAY_ESC_REGEX, "");
            if (chunk.length > 0) {
                segments.push({ text: chunk, ...buildSegmentMeta(state) });
            }
        }

        const rawParams = match[1] ?? "";
        const codes =
            rawParams.length === 0
                ? [0]
                : rawParams.split(";").map((part) => (part.length === 0 ? 0 : Number(part)));

        for (let i = 0; i < codes.length; i += 1) {
            const code = codes[i];
            if (code === undefined || Number.isNaN(code) || code === 0) {
                state.fgClass = undefined;
                state.bgClass = undefined;
                state.fgColor = undefined;
                state.bgColor = undefined;
                state.bold = false;
                state.dim = false;
                state.italic = false;
                state.underline = false;
                state.inverse = false;
            } else if (code === 1) {
                state.bold = true;
            } else if (code === 2) {
                state.dim = true;
            } else if (code === 3) {
                state.italic = true;
            } else if (code === 4) {
                state.underline = true;
            } else if (code === 7) {
                state.inverse = true;
            } else if (code === 22) {
                state.bold = false;
                state.dim = false;
            } else if (code === 23) {
                state.italic = false;
            } else if (code === 24) {
                state.underline = false;
            } else if (code === 27) {
                state.inverse = false;
            } else if (code === 39) {
                state.fgClass = undefined;
                state.fgColor = undefined;
            } else if (code === 49) {
                state.bgClass = undefined;
                state.bgColor = undefined;
            } else if (STANDARD_FG[code] !== undefined) {
                state.fgClass = STANDARD_FG[code];
                state.fgColor = undefined;
            } else if (STANDARD_BG[code] !== undefined) {
                state.bgClass = STANDARD_BG[code];
                state.bgColor = undefined;
            } else if (code === 38 || code === 48) {
                const isFg = code === 38;
                const mode = codes[i + 1];
                if (mode === 5 && codes[i + 2] !== undefined) {
                    const paletteCode = codes[i + 2] ?? 0;
                    if (paletteCode >= 0 && paletteCode < 16) {
                        const mappedClass = isFg
                            ? STANDARD_FG[paletteCode < 8 ? 30 + paletteCode : 82 + paletteCode]
                            : STANDARD_BG[paletteCode < 8 ? 40 + paletteCode : 92 + paletteCode];
                        if (isFg) {
                            state.fgClass = mappedClass;
                            state.fgColor = undefined;
                        } else {
                            state.bgClass = mappedClass;
                            state.bgColor = undefined;
                        }
                    } else {
                        const color = ansi256ToCss(paletteCode);
                        if (isFg) {
                            state.fgClass = undefined;
                            state.fgColor = color;
                        } else {
                            state.bgClass = undefined;
                            state.bgColor = color;
                        }
                    }
                    i += 2;
                } else if (
                    mode === 2 &&
                    codes[i + 2] !== undefined &&
                    codes[i + 3] !== undefined &&
                    codes[i + 4] !== undefined
                ) {
                    const r = Math.max(0, Math.min(255, codes[i + 2] ?? 0));
                    const g = Math.max(0, Math.min(255, codes[i + 3] ?? 0));
                    const b = Math.max(0, Math.min(255, codes[i + 4] ?? 0));
                    const rgb = `rgb(${r}, ${g}, ${b})`;
                    if (isFg) {
                        state.fgClass = undefined;
                        state.fgColor = rgb;
                    } else {
                        state.bgClass = undefined;
                        state.bgColor = rgb;
                    }
                    i += 4;
                }
            }
        }

        lastIndex = SGR_TOKEN_REGEX.lastIndex;
        match = SGR_TOKEN_REGEX.exec(cleaned);
    }

    if (lastIndex < cleaned.length) {
        const tail = cleaned.slice(lastIndex).replace(STRAY_ESC_REGEX, "");
        if (tail.length > 0) {
            segments.push({ text: tail, ...buildSegmentMeta(state) });
        }
    }

    return segments;
}

function AnsiText({ text }: { text: string }) {
    const segments = useMemo(() => parseAnsiSegments(text), [text]);
    if (segments.length === 0) {
        return null;
    }
    if (
        segments.length === 1 &&
        segments[0]?.className === undefined &&
        segments[0]?.style === undefined
    ) {
        return <>{segments[0].text}</>;
    }
    return (
        <>
            {segments.map((seg, idx) =>
                seg.className === undefined && seg.style === undefined ? (
                    <Fragment key={idx}>{seg.text}</Fragment>
                ) : (
                    <span key={idx} className={seg.className} style={seg.style}>
                        {seg.text}
                    </span>
                ),
            )}
        </>
    );
}

function buildTerminalWsUrl(baseUrl: string, threadId: string, token?: string): string | undefined {
    try {
        const origin =
            typeof window !== "undefined" && window.location !== undefined
                ? window.location.href
                : "http://127.0.0.1:17920/";
        const parsed = new URL(baseUrl, origin);
        if (parsed.protocol === "http:") {
            parsed.protocol = "ws:";
        } else if (parsed.protocol === "https:") {
            parsed.protocol = "wss:";
        }
        parsed.searchParams.set("threadId", threadId);
        if (token !== undefined && token.trim().length > 0 && !parsed.searchParams.has("token")) {
            parsed.searchParams.set("token", token.trim());
        }
        return parsed.toString();
    } catch {
        return undefined;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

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
    const threadId = activeThread?.id;

    const [command, setCommand] = useState("");
    const [historyIdx, setHistoryIdx] = useState(-1);
    const [height, setHeight] = useState(220);
    const [stateByThread, setStateByThread] = useState<
        Readonly<Record<string, ThreadTerminalState>>
    >({});
    const [ptyState, setPtyState] = useState<PtyConnectionState>("idle");
    const [isTruePty, setIsTruePty] = useState(false);
    const [reconnectNonce, setReconnectNonce] = useState(0);

    const outputRef = useRef<HTMLDivElement | null>(null);
    const inputRef = useRef<HTMLInputElement | null>(null);
    const wsRef = useRef<WebSocket | null>(null);
    const resizingRef = useRef<{ startY: number; startHeight: number } | undefined>(undefined);

    const currentThreadState =
        threadId !== undefined
            ? (stateByThread[threadId] ?? EMPTY_THREAD_STATE)
            : EMPTY_THREAD_STATE;

    const updateThreadState = useCallback(
        (targetThreadId: string, updater: (prev: ThreadTerminalState) => ThreadTerminalState) => {
            setStateByThread((prev) => {
                const current = prev[targetThreadId] ?? EMPTY_THREAD_STATE;
                const updated = updater(current);
                const nextEntries = Object.entries(prev).filter(([id]) => id !== targetThreadId);
                nextEntries.push([targetThreadId, updated]);
                if (nextEntries.length > MAX_CACHED_THREADS) {
                    nextEntries.splice(0, nextEntries.length - MAX_CACHED_THREADS);
                }
                return Object.fromEntries(nextEntries);
            });
        },
        [],
    );

    // Reset input & history navigation cleanly when switching threads
    useEffect(() => {
        setCommand("");
        setHistoryIdx(-1);
    }, [threadId]);

    const sendWsPayload = useCallback((payload: Record<string, unknown>): boolean => {
        const ws = wsRef.current;
        if (ws === null || ws.readyState !== 1) {
            return false;
        }
        try {
            ws.send(JSON.stringify(payload));
            return true;
        } catch {
            return false;
        }
    }, []);

    const computeTerminalGridSize = useCallback((): { cols: number; rows: number } => {
        const el = outputRef.current;
        if (el === null) {
            return { cols: 100, rows: 30 };
        }
        const width = el.clientWidth;
        const clientHeight = el.clientHeight;
        if (width <= 0 || clientHeight <= 0) {
            return { cols: 100, rows: 30 };
        }
        const cols = Math.max(20, Math.min(300, Math.floor((width - 24) / 7.4)));
        const rows = Math.max(6, Math.min(120, Math.floor((clientHeight - 16) / 18)));
        return { cols, rows };
    }, []);

    // Interactive PTY WebSocket lifecycle (strictly isolated per threadId; graceful fallback)
    useEffect(() => {
        if (!open || threadId === undefined) {
            wsRef.current?.close();
            wsRef.current = null;
            setPtyState("idle");
            setIsTruePty(false);
            return undefined;
        }

        if (
            terminalWsUrl === undefined ||
            terminalWsUrl.trim().length === 0 ||
            typeof WebSocket === "undefined"
        ) {
            setPtyState("fallback");
            setIsTruePty(false);
            return undefined;
        }

        const resolvedUrl = buildTerminalWsUrl(terminalWsUrl, threadId, terminalToken);
        if (resolvedUrl === undefined) {
            setPtyState("fallback");
            setIsTruePty(false);
            return undefined;
        }

        let disposed = false;
        let receivedReady = false;
        setPtyState("connecting");
        setIsTruePty(false);

        let socket: WebSocket;
        try {
            socket = new WebSocket(resolvedUrl);
        } catch {
            setPtyState("fallback");
            return undefined;
        }

        wsRef.current = socket;

        socket.addEventListener("message", (event) => {
            if (disposed || wsRef.current !== socket) {
                return;
            }
            const raw = typeof event.data === "string" ? event.data : "";
            if (raw.length === 0) {
                return;
            }
            let parsed: unknown;
            try {
                parsed = JSON.parse(raw);
            } catch {
                return;
            }
            if (!isRecord(parsed) || typeof parsed.type !== "string") {
                return;
            }

            if (parsed.type === "ready") {
                receivedReady = true;
                setPtyState("connected");
                setIsTruePty(parsed.pty === true);
                updateThreadState(threadId, (prev) => ({
                    ...prev,
                    ptyOutput: "",
                    exitCode: undefined,
                }));
                const { cols, rows } = computeTerminalGridSize();
                sendWsPayload({ type: "resize", cols, rows });
                return;
            }

            if (parsed.type === "output" && typeof parsed.data === "string") {
                const chunk = parsed.data;
                updateThreadState(threadId, (prev) => {
                    const combined = appendPtyOutputChunk(prev.ptyOutput, chunk);
                    const trimmed =
                        combined.length > MAX_PTY_BUFFER_CHARS
                            ? combined.slice(combined.length - MAX_PTY_BUFFER_CHARS)
                            : combined;
                    return { ...prev, ptyOutput: trimmed };
                });
                return;
            }

            if (parsed.type === "exit") {
                const code =
                    typeof parsed.code === "number"
                        ? parsed.code
                        : typeof parsed.exitCode === "number"
                          ? parsed.exitCode
                          : null;
                setPtyState("exited");
                updateThreadState(threadId, (prev) => ({ ...prev, exitCode: code }));
            }
        });

        socket.addEventListener("error", () => {
            if (disposed || wsRef.current !== socket) {
                return;
            }
            if (!receivedReady) {
                setPtyState("fallback");
                setIsTruePty(false);
            }
        });

        socket.addEventListener("close", (event) => {
            if (disposed || wsRef.current !== socket) {
                return;
            }
            wsRef.current = null;
            if (!receivedReady || event.code === 4400 || event.code === 4401) {
                setPtyState("fallback");
                setIsTruePty(false);
            } else {
                setPtyState((prev) => (prev === "exited" ? "exited" : "fallback"));
            }
        });

        return () => {
            disposed = true;
            if (wsRef.current === socket) {
                wsRef.current = null;
            }
            try {
                socket.close();
            } catch {
                // ignore close errors during teardown
            }
        };
    }, [
        open,
        threadId,
        terminalWsUrl,
        terminalToken,
        reconnectNonce,
        updateThreadState,
        computeTerminalGridSize,
        sendWsPayload,
    ]);

    // Observe container resize while PTY is connected and send `{ type: "resize", cols, rows }`
    useEffect(() => {
        if (!open || ptyState !== "connected" || outputRef.current === null) {
            return undefined;
        }
        if (typeof ResizeObserver === "undefined") {
            return undefined;
        }
        const el = outputRef.current;
        const observer = new ResizeObserver(() => {
            const { cols, rows } = computeTerminalGridSize();
            sendWsPayload({ type: "resize", cols, rows });
        });
        observer.observe(el);
        return () => observer.disconnect();
    }, [open, ptyState, computeTerminalGridSize, sendWsPayload]);

    const executeCommand = useCallback(
        async (cmdText: string): Promise<void> => {
            const trimmed = cmdText.trim();
            if (trimmed.length === 0 || threadId === undefined) {
                return;
            }

            const targetThreadId = threadId;
            updateThreadState(targetThreadId, (prev) => ({
                ...prev,
                history: [trimmed, ...prev.history.filter((c) => c !== trimmed)].slice(0, 50),
            }));
            setHistoryIdx(-1);

            // Live PTY path: send raw line directly over WebSocket
            if (
                ptyState === "connected" &&
                sendWsPayload({ type: "input", data: `${trimmed}\n` })
            ) {
                return;
            }

            // Graceful HTTP /exec fallback path
            const entryId = `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            updateThreadState(targetThreadId, (prev) => ({
                ...prev,
                entries: [
                    ...prev.entries,
                    { id: entryId, command: trimmed, stdout: "", stderr: "", running: true },
                ],
            }));

            try {
                const res = await onRunCommand(targetThreadId, trimmed);
                updateThreadState(targetThreadId, (prev) => ({
                    ...prev,
                    entries: prev.entries.map((item) =>
                        item.id === entryId
                            ? {
                                  ...item,
                                  stdout: res.stdout,
                                  stderr: res.stderr,
                                  exitCode: res.exitCode,
                                  running: false,
                              }
                            : item,
                    ),
                }));
            } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err);
                updateThreadState(targetThreadId, (prev) => ({
                    ...prev,
                    entries: prev.entries.map((item) =>
                        item.id === entryId
                            ? {
                                  ...item,
                                  stderr: message,
                                  exitCode: 1,
                                  running: false,
                              }
                            : item,
                    ),
                }));
            }
        },
        [threadId, ptyState, sendWsPayload, onRunCommand, updateThreadState],
    );

    useEffect(() => {
        if (
            !open ||
            threadId === undefined ||
            pendingScriptCommand === undefined ||
            pendingScriptCommand.length === 0
        ) {
            return;
        }
        if (ptyState === "idle" || ptyState === "connecting") {
            return;
        }
        const cmd = pendingScriptCommand;
        onConsumePendingScript?.();
        void executeCommand(cmd);
    }, [open, threadId, ptyState, pendingScriptCommand, onConsumePendingScript, executeCommand]);

    useEffect(() => {
        if (outputRef.current !== null) {
            outputRef.current.scrollTop = outputRef.current.scrollHeight;
        }
    }, [currentThreadState.entries, currentThreadState.ptyOutput]);

    useEffect(() => {
        if (open) {
            inputRef.current?.focus();
        }
    }, [open]);

    useEffect(() => {
        const handleMove = (event: MouseEvent): void => {
            if (resizingRef.current === undefined) {
                return;
            }
            const delta = resizingRef.current.startY - event.clientY;
            setHeight(Math.max(140, Math.min(480, resizingRef.current.startHeight + delta)));
        };
        const handleUp = (): void => {
            resizingRef.current = undefined;
        };
        window.addEventListener("mousemove", handleMove);
        window.addEventListener("mouseup", handleUp);
        return () => {
            window.removeEventListener("mousemove", handleMove);
            window.removeEventListener("mouseup", handleUp);
        };
    }, []);

    if (!open) {
        return null;
    }

    const isPtyActive = ptyState === "connected";
    const history = currentThreadState.history;

    const handleSendSigint = (): void => {
        if (isPtyActive) {
            sendWsPayload({ type: "signal", signal: "SIGINT" });
        }
    };

    const handleClear = (): void => {
        if (threadId === undefined) {
            return;
        }
        updateThreadState(threadId, (prev) => ({
            ...prev,
            entries: [],
            ptyOutput: "",
            exitCode: undefined,
        }));
    };

    const handleReconnect = (): void => {
        if (threadId === undefined || terminalWsUrl === undefined) {
            return;
        }
        setReconnectNonce((prev) => prev + 1);
    };

    const handleSubmit = (event: FormEvent): void => {
        event.preventDefault();
        const cmd = command;
        setCommand("");
        if (cmd.trim().length === 0 && isPtyActive) {
            sendWsPayload({ type: "input", data: "\n" });
            return;
        }
        void executeCommand(cmd);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.ctrlKey && !event.metaKey && !event.altKey) {
            const lower = event.key.toLowerCase();
            if (lower === "c" && command.length === 0 && isPtyActive) {
                event.preventDefault();
                handleSendSigint();
                return;
            }
            if (lower === "d" && command.length === 0 && isPtyActive) {
                event.preventDefault();
                sendWsPayload({ type: "signal", signal: "EOF" });
                return;
            }
            if (lower === "l") {
                event.preventDefault();
                handleClear();
                return;
            }
        }
        if (event.key === "Escape" && !embedded) {
            event.preventDefault();
            onClose();
            return;
        }
        if (event.key === "ArrowUp" && history.length > 0) {
            event.preventDefault();
            const nextIdx = Math.min(history.length - 1, historyIdx + 1);
            setHistoryIdx(nextIdx);
            setCommand(history[nextIdx] ?? "");
            return;
        }
        if (event.key === "ArrowDown") {
            event.preventDefault();
            if (historyIdx <= 0) {
                setHistoryIdx(-1);
                setCommand("");
            } else {
                const nextIdx = historyIdx - 1;
                setHistoryIdx(nextIdx);
                setCommand(history[nextIdx] ?? "");
            }
        }
    };

    const handleOutputKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (!isPtyActive || event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.ctrlKey && !event.metaKey && !event.altKey) {
            const lower = event.key.toLowerCase();
            if (lower === "c") {
                const selectedText = window.getSelection?.()?.toString() ?? "";
                if (selectedText.length > 0) {
                    return;
                }
                event.preventDefault();
                handleSendSigint();
                return;
            }
            if (lower === "d") {
                event.preventDefault();
                sendWsPayload({ type: "signal", signal: "EOF" });
                return;
            }
            if (lower === "l") {
                event.preventDefault();
                handleClear();
                return;
            }
            return;
        }
        if (event.metaKey || event.altKey) {
            return;
        }
        let seq: string | undefined;
        switch (event.key) {
            case "Enter":
                seq = "\r";
                break;
            case "Backspace":
                seq = "\x7f";
                break;
            case "Tab":
                seq = "\t";
                break;
            case "Escape":
                seq = ESC;
                break;
            case "ArrowUp":
                seq = `${ESC}[A`;
                break;
            case "ArrowDown":
                seq = `${ESC}[B`;
                break;
            case "ArrowRight":
                seq = `${ESC}[C`;
                break;
            case "ArrowLeft":
                seq = `${ESC}[D`;
                break;
            case "Home":
                seq = `${ESC}[H`;
                break;
            case "End":
                seq = `${ESC}[F`;
                break;
            default:
                if (event.key.length === 1) {
                    seq = event.key;
                }
                break;
        }
        if (seq !== undefined) {
            event.preventDefault();
            sendWsPayload({ type: "input", data: seq });
        }
    };

    const statusBadge =
        ptyState === "connected" ? (
            <Badge variant="emerald" size="xs" data-testid="terminal-status-badge">
                {isTruePty ? "PTY" : "Live"}
            </Badge>
        ) : ptyState === "connecting" ? (
            <Badge variant="blue" size="xs" data-testid="terminal-status-badge">
                Connecting
            </Badge>
        ) : ptyState === "exited" ? (
            <Badge variant="amber" size="xs" data-testid="terminal-status-badge">
                Exited
            </Badge>
        ) : (
            <Badge variant="neutral" size="xs" data-testid="terminal-status-badge">
                Exec
            </Badge>
        );

    const hasOutput =
        currentThreadState.ptyOutput.length > 0 || currentThreadState.entries.length > 0;

    return (
        <section
            className={embedded ? "terminal-embedded" : "terminal-drawer"}
            style={embedded ? undefined : { height }}
            aria-label="Workspace terminal"
            data-testid={embedded ? "terminal-tab-view" : "terminal-drawer"}
        >
            {!embedded ? (
                <div
                    className="terminal-resize-handle"
                    role="separator"
                    aria-orientation="horizontal"
                    aria-label="Resize terminal drawer"
                    onMouseDown={(event) => {
                        resizingRef.current = { startY: event.clientY, startHeight: height };
                    }}
                />
            ) : null}

            <div className="terminal-header">
                <div className="terminal-header-left">
                    <TerminalIcon size={13} />
                    <span className="terminal-title">Terminal</span>
                    {statusBadge}
                    {activeThread !== undefined ? (
                        <span className="terminal-cwd mono" dir="ltr">
                            {activeThread.target.instance}:{activeThread.target.path}
                        </span>
                    ) : null}
                </div>

                <div className="terminal-header-right">
                    {scripts.slice(0, 3).map((script) => (
                        <Button
                            key={script.id}
                            variant="secondary"
                            size="xs"
                            disabled={activeThread === undefined}
                            title={script.command}
                            onClick={() => void executeCommand(script.command)}
                        >
                            <PlayIcon size={10} />
                            <span>{script.name}</span>
                        </Button>
                    ))}
                    <Button
                        variant="ghost"
                        size="xs"
                        className="terminal-ctrl-btn"
                        aria-label="Send Ctrl+C interrupt"
                        title="Send SIGINT (Ctrl+C)"
                        disabled={!isPtyActive}
                        onClick={handleSendSigint}
                    >
                        <StopIcon size={10} />
                        <span>Ctrl+C</span>
                    </Button>
                    {terminalWsUrl !== undefined ? (
                        <Button
                            variant="ghost"
                            size="icon"
                            aria-label="Reconnect terminal"
                            title="Reconnect PTY session"
                            disabled={activeThread === undefined}
                            onClick={handleReconnect}
                        >
                            <RefreshIcon size={12} />
                        </Button>
                    ) : null}
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Clear terminal"
                        title="Clear output"
                        onClick={handleClear}
                    >
                        <TrashIcon size={13} />
                    </Button>
                    {!embedded ? (
                        <Button
                            variant="ghost"
                            size="icon"
                            aria-label="Close terminal drawer"
                            title="Close terminal"
                            onClick={onClose}
                        >
                            <XIcon size={14} />
                        </Button>
                    ) : null}
                </div>
            </div>

            <div
                ref={outputRef}
                className="terminal-output mono"
                dir="ltr"
                tabIndex={0}
                role="region"
                aria-label="Terminal output"
                onKeyDown={handleOutputKeyDown}
            >
                {!hasOutput ? (
                    <div className="terminal-placeholder">
                        {activeThread === undefined
                            ? "Select a session to run workspace commands."
                            : isPtyActive
                              ? "Interactive shell connected. Type a command below..."
                              : "Run a shell command in this workspace..."}
                    </div>
                ) : (
                    <>
                        {currentThreadState.ptyOutput.length > 0 ? (
                            <pre className="terminal-pty-stream">
                                <AnsiText text={currentThreadState.ptyOutput} />
                            </pre>
                        ) : null}

                        {currentThreadState.entries.map((entry) => (
                            <div key={entry.id} className="terminal-entry">
                                <div className="terminal-entry-cmd">
                                    <span className="terminal-prompt">$</span>
                                    <span>{entry.command}</span>
                                    {entry.running ? (
                                        <Badge variant="blue" size="xs">
                                            running
                                        </Badge>
                                    ) : entry.exitCode !== undefined ? (
                                        <Badge
                                            variant={entry.exitCode === 0 ? "emerald" : "rose"}
                                            size="xs"
                                            mono
                                        >
                                            exit {entry.exitCode}
                                        </Badge>
                                    ) : null}
                                </div>
                                {entry.stdout.length > 0 ? (
                                    <pre className="terminal-stdout">
                                        <AnsiText text={entry.stdout} />
                                    </pre>
                                ) : null}
                                {entry.stderr.length > 0 ? (
                                    <pre className="terminal-stderr">
                                        <AnsiText text={entry.stderr} />
                                    </pre>
                                ) : null}
                            </div>
                        ))}
                    </>
                )}

                {ptyState === "exited" ? (
                    <div className="terminal-exit-banner">
                        <span>
                            Shell exited
                            {currentThreadState.exitCode !== undefined &&
                            currentThreadState.exitCode !== null
                                ? ` with code ${currentThreadState.exitCode}`
                                : ""}
                            .
                        </span>
                        <Button variant="secondary" size="xs" onClick={handleReconnect}>
                            <RefreshIcon size={11} />
                            <span>Reconnect</span>
                        </Button>
                    </div>
                ) : null}
            </div>

            <form className="terminal-input-row" onSubmit={handleSubmit}>
                <span className="terminal-prompt mono">$</span>
                <input
                    ref={inputRef}
                    type="text"
                    className="terminal-input mono"
                    dir="ltr"
                    aria-label="Terminal command"
                    placeholder={
                        activeThread === undefined
                            ? "No active workspace"
                            : isPtyActive
                              ? "Send input to shell (↑/↓ history, Ctrl+C interrupt)..."
                              : "Enter command (↑/↓ history)..."
                    }
                    disabled={activeThread === undefined}
                    value={command}
                    onChange={(event) => setCommand(event.target.value)}
                    onKeyDown={handleKeyDown}
                />
                <Button
                    variant="secondary"
                    size="xs"
                    type="submit"
                    disabled={
                        activeThread === undefined || (!isPtyActive && command.trim().length === 0)
                    }
                >
                    {isPtyActive ? "Send" : "Run"}
                </Button>
            </form>
        </section>
    );
}
