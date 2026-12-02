import type { FormEvent } from "react";
import type { TerminalSessionDescriptor } from "@portable-devshell/shared";

export interface TerminalSessionListProps {
    closingId: string | undefined;
    confirmCloseId: string | undefined;
    creating: boolean;
    formatSessionDetail(session: TerminalSessionDescriptor): string;
    interactive: boolean;
    newShellName: string;
    onAttachSession(
        session: TerminalSessionDescriptor,
        mode: "control" | "observe",
    ): void;
    onCancelClose(): void;
    onCreatePersistentShell(event: FormEvent<HTMLFormElement>): void;
    onKillSession(session: TerminalSessionDescriptor): void;
    onNewShellNameChange(value: string): void;
    onRequestClose(terminalId: string): void;
    selectedInstance: string;
    sessionLabel(session: TerminalSessionDescriptor): string;
    sessions: readonly TerminalSessionDescriptor[];
    sessionsError: string | undefined;
    sessionsLoading: boolean;
}

export function TerminalSessionList({
    closingId,
    confirmCloseId,
    creating,
    formatSessionDetail,
    interactive,
    newShellName,
    onAttachSession,
    onCancelClose,
    onCreatePersistentShell,
    onKillSession,
    onNewShellNameChange,
    onRequestClose,
    selectedInstance,
    sessionLabel,
    sessions,
    sessionsError,
    sessionsLoading,
}: TerminalSessionListProps) {
    return (
        <div className="terminal-sessions-pane">
            <form
                className="terminal-create-form"
                onSubmit={onCreatePersistentShell}
            >
                <input
                    aria-label="New persistent shell name"
                    disabled={!interactive || creating}
                    maxLength={64}
                    onChange={(event) =>
                        onNewShellNameChange(event.target.value)
                    }
                    placeholder="Optional persistent shell name (e.g. build-shell)"
                    type="text"
                    value={newShellName}
                />
                <button
                    className="primary"
                    disabled={!interactive || creating}
                    type="submit"
                >
                    {creating ? "Creating…" : "New persistent shell"}
                </button>
            </form>

            {sessionsError === undefined ? null : (
                <p className="error" role="alert">
                    Could not load sessions for {selectedInstance}:{" "}
                    {sessionsError}
                </p>
            )}

            {sessionsLoading && sessions.length === 0 ? (
                <p className="empty">Loading sessions…</p>
            ) : sessions.length === 0 ? (
                <p className="empty">
                    No running terminal or task sessions on {selectedInstance}.
                    Start a bash/task session or create a persistent shell
                    above.
                </p>
            ) : (
                <ol className="terminal-session-list">
                    {sessions.map((session) => {
                        const pipe = session.pty === false;
                        const closing = closingId === session.terminalId;
                        const confirming =
                            confirmCloseId === session.terminalId;
                        return (
                            <li
                                className="card terminal-session-row"
                                key={session.terminalId}
                            >
                                <div className="terminal-session-meta">
                                    <div className="terminal-session-title">
                                        <strong>{sessionLabel(session)}</strong>
                                        <span
                                            className={`terminal-badge ${pipe ? "pipe" : "pty"}`}
                                        >
                                            {pipe ? "PIPE" : "PTY"}
                                        </span>
                                        {session.persistent ? (
                                            <span className="terminal-badge persistent">
                                                persistent
                                            </span>
                                        ) : null}
                                        {session.humanControl ? (
                                            <span className="terminal-badge control">
                                                CONTROL
                                            </span>
                                        ) : null}
                                    </div>
                                    <p className="hint terminal-session-detail">
                                        {formatSessionDetail(session)}
                                    </p>
                                </div>
                                <div className="actions">
                                    {pipe ? (
                                        <button
                                            className="primary"
                                            disabled={!interactive || closing}
                                            onClick={() =>
                                                onAttachSession(
                                                    session,
                                                    "observe",
                                                )
                                            }
                                            type="button"
                                        >
                                            View log
                                        </button>
                                    ) : (
                                        <>
                                            <button
                                                className="primary"
                                                disabled={
                                                    !interactive || closing
                                                }
                                                onClick={() =>
                                                    onAttachSession(
                                                        session,
                                                        "control",
                                                    )
                                                }
                                                type="button"
                                            >
                                                Take control
                                            </button>
                                            <button
                                                disabled={
                                                    !interactive || closing
                                                }
                                                onClick={() =>
                                                    onAttachSession(
                                                        session,
                                                        "observe",
                                                    )
                                                }
                                                type="button"
                                            >
                                                Observe
                                            </button>
                                        </>
                                    )}
                                    {confirming ? (
                                        <>
                                            <button
                                                className="danger"
                                                disabled={
                                                    !interactive || closing
                                                }
                                                onClick={() =>
                                                    onKillSession(session)
                                                }
                                                type="button"
                                            >
                                                {closing
                                                    ? "Closing…"
                                                    : "Confirm close"}
                                            </button>
                                            <button
                                                disabled={closing}
                                                onClick={onCancelClose}
                                                type="button"
                                            >
                                                Cancel
                                            </button>
                                        </>
                                    ) : (
                                        <button
                                            className="danger"
                                            disabled={!interactive || closing}
                                            onClick={() =>
                                                onRequestClose(
                                                    session.terminalId,
                                                )
                                            }
                                            type="button"
                                        >
                                            {closing ? "Closing…" : "Close"}
                                        </button>
                                    )}
                                </div>
                            </li>
                        );
                    })}
                </ol>
            )}
        </div>
    );
}
