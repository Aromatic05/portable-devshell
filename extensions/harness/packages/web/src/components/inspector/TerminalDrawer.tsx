import type { TerminalExecResponse } from "@portable-devshell/harness-client-runtime";
import type { ProjectScriptRecord, ThreadRecord } from "@portable-devshell/harness-contracts";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { PlayIcon, TerminalIcon, TrashIcon, XIcon } from "../ui/Icons.js";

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
}: TerminalDrawerProps) {
    const [command, setCommand] = useState("");
    const [entries, setEntries] = useState<TerminalEntry[]>([]);
    const [history, setHistory] = useState<string[]>([]);
    const [historyIdx, setHistoryIdx] = useState(-1);
    const [height, setHeight] = useState(220);
    const outputRef = useRef<HTMLDivElement | null>(null);
    const inputRef = useRef<HTMLInputElement | null>(null);
    const resizingRef = useRef<{ startY: number; startHeight: number } | undefined>(undefined);

    const executeCommand = async (cmdText: string): Promise<void> => {
        const trimmed = cmdText.trim();
        if (trimmed.length === 0 || activeThread === undefined) {
            return;
        }
        const entryId = `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        setHistory((prev) => [trimmed, ...prev.filter((c) => c !== trimmed)].slice(0, 50));
        setHistoryIdx(-1);
        setEntries((prev) => [
            ...prev,
            { id: entryId, command: trimmed, stdout: "", stderr: "", running: true },
        ]);

        try {
            const res = await onRunCommand(activeThread.id, trimmed);
            setEntries((prev) =>
                prev.map((item) =>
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
            );
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            setEntries((prev) =>
                prev.map((item) =>
                    item.id === entryId
                        ? {
                              ...item,
                              stderr: message,
                              exitCode: 1,
                              running: false,
                          }
                        : item,
                ),
            );
        }
    };

    useEffect(() => {
        if (open && pendingScriptCommand !== undefined && pendingScriptCommand.length > 0) {
            const cmd = pendingScriptCommand;
            onConsumePendingScript?.();
            void executeCommand(cmd);
        }
    }, [open, pendingScriptCommand]);

    useEffect(() => {
        if (outputRef.current !== null) {
            outputRef.current.scrollTop = outputRef.current.scrollHeight;
        }
    }, [entries]);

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

    const handleSubmit = (event: FormEvent): void => {
        event.preventDefault();
        const cmd = command;
        setCommand("");
        void executeCommand(cmd);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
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
                        size="icon"
                        aria-label="Clear terminal"
                        title="Clear output"
                        onClick={() => setEntries([])}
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

            <div ref={outputRef} className="terminal-output mono" dir="ltr">
                {entries.length === 0 ? (
                    <div className="terminal-placeholder">
                        {activeThread === undefined
                            ? "Select a session to run workspace commands."
                            : "Run a shell command in this workspace..."}
                    </div>
                ) : (
                    entries.map((entry) => (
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
                                <pre className="terminal-stdout">{entry.stdout}</pre>
                            ) : null}
                            {entry.stderr.length > 0 ? (
                                <pre className="terminal-stderr">{entry.stderr}</pre>
                            ) : null}
                        </div>
                    ))
                )}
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
                    disabled={activeThread === undefined || command.trim().length === 0}
                >
                    Run
                </Button>
            </form>
        </section>
    );
}
