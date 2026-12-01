import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
    ContextRecord,
    InstanceListEntry,
    TerminalSessionDescriptor,
} from "@portable-devshell/shared";

import {
    useDomainSnapshot,
    useWebDomains,
} from "../../../app/domain/Context.js";
import type { WebRoute, WebTerminalTab } from "../../../app/Route.js";
import { workspaceFolderName } from "../../Presentation.js";
import {
    WebTerminalConnection,
    type WebTerminalConnectionState,
    type WebTerminalMode,
} from "./Connection.js";
import { XtermView, type XtermViewHandle } from "./XtermView.js";

const SESSION_POLL_INTERVAL_MS = 5_000;
const SESSION_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export function TerminalPage({
    disabled = false,
    navigate,
    route,
}: {
    disabled?: boolean;
    navigate(route: WebRoute): void;
    route: Extract<WebRoute, { page: "terminal" }>;
}) {
    const domains = useWebDomains();
    const server = useDomainSnapshot(domains.server);
    const instancesState = useDomainSnapshot(domains.instances);
    const contextState = useDomainSnapshot(domains.context);

    const instances = instancesState.instances;
    const selectedInstance = useMemo(() => {
        if (
            route.instance !== undefined &&
            instances.some((entry) => entry.name === route.instance)
        ) {
            return route.instance;
        }
        return instances[0]?.name;
    }, [instances, route.instance]);

    const selectedEntry = useMemo(
        () => instances.find((entry) => entry.name === selectedInstance),
        [instances, selectedInstance],
    );

    const interactive = server.status === "online" && !disabled;

    const [sessions, setSessions] = useState<TerminalSessionDescriptor[]>([]);
    const [sessionsLoading, setSessionsLoading] = useState(false);
    const [sessionsError, setSessionsError] = useState<string>();
    const [actionError, setActionError] = useState<string>();
    const [creating, setCreating] = useState(false);
    const [newShellName, setNewShellName] = useState("");
    const [closingId, setClosingId] = useState<string>();
    const [controlBusy, setControlBusy] = useState(false);

    const [activeTarget, setActiveTarget] = useState<{
        instance: string;
        mode: WebTerminalMode;
        session?: TerminalSessionDescriptor;
        nonce: number;
    }>();
    const [connectionState, setConnectionState] =
        useState<WebTerminalConnectionState>();

    const xtermRef = useRef<XtermViewHandle>(null);
    const connectionRef = useRef<WebTerminalConnection>();
    const listEpochRef = useRef(0);
    const nonceRef = useRef(0);

    const refreshSessions = useCallback(
        async (instance: string, silent = false) => {
            const epoch = ++listEpochRef.current;
            if (!silent) {
                setSessionsLoading(true);
                setSessionsError(undefined);
            }
            try {
                const listed = await domains
                    .terminalTransport(instance)
                    .list();
                if (epoch !== listEpochRef.current) return;
                setSessions(
                    listed.filter((session) => session.state === "running"),
                );
                setSessionsError(undefined);
            } catch (error) {
                if (epoch !== listEpochRef.current) return;
                setSessionsError(readErrorMessage(error));
            } finally {
                if (epoch === listEpochRef.current && !silent) {
                    setSessionsLoading(false);
                }
            }
        },
        [domains],
    );

    // Refresh sessions list when viewing Sessions tab or switching instance.
    useEffect(() => {
        listEpochRef.current += 1;
        setSessions([]);
        setSessionsError(undefined);
        setActionError(undefined);
        if (
            !interactive ||
            selectedInstance === undefined ||
            route.tab !== "sessions"
        ) {
            setSessionsLoading(false);
            return;
        }
        void refreshSessions(selectedInstance, false);
        const timer = window.setInterval(() => {
            if (document.visibilityState === "hidden") return;
            void refreshSessions(selectedInstance, true);
        }, SESSION_POLL_INTERVAL_MS);
        const onVisibility = () => {
            if (document.visibilityState !== "hidden") {
                void refreshSessions(selectedInstance, true);
            }
        };
        document.addEventListener("visibilitychange", onVisibility);
        return () => {
            window.clearInterval(timer);
            document.removeEventListener("visibilitychange", onVisibility);
        };
    }, [interactive, refreshSessions, route.tab, selectedInstance]);

    // Reset active session when switching tab or instance.
    useEffect(() => {
        if (selectedInstance === undefined) {
            setActiveTarget(undefined);
            return;
        }
        if (route.tab === "instances") {
            setActiveTarget((current) =>
                current !== undefined &&
                current.instance === selectedInstance &&
                current.session === undefined
                    ? current
                    : {
                          instance: selectedInstance,
                          mode: "control",
                          nonce: ++nonceRef.current,
                      },
            );
            return;
        }
        setActiveTarget((current) => {
            if (
                current !== undefined &&
                current.instance === selectedInstance &&
                current.session !== undefined &&
                (route.terminalId === undefined ||
                    current.session.terminalId === route.terminalId)
            ) {
                return current;
            }
            return undefined;
        });
    }, [route.tab, route.terminalId, selectedInstance]);

    // Auto-attach if URL points to a specific session ID once sessions load.
    useEffect(() => {
        if (
            route.tab !== "sessions" ||
            route.terminalId === undefined ||
            selectedInstance === undefined ||
            activeTarget?.session?.terminalId === route.terminalId
        ) {
            return;
        }
        const match = sessions.find(
            (candidate) => candidate.terminalId === route.terminalId,
        );
        if (match === undefined) return;
        setActiveTarget({
            instance: selectedInstance,
            mode: match.pty === false ? "observe" : "observe",
            nonce: ++nonceRef.current,
            session: match,
        });
    }, [activeTarget, route.tab, route.terminalId, selectedInstance, sessions]);

    // Manage WebTerminalConnection lifecycle for the active target.
    useEffect(() => {
        connectionRef.current?.close();
        connectionRef.current = undefined;
        setConnectionState(undefined);
        setControlBusy(false);

        if (!interactive || activeTarget === undefined) {
            return;
        }

        const workspace =
            activeTarget.session === undefined
                ? resolveInstanceHome(selectedEntry)
                : undefined;
        const dims = xtermRef.current?.dimensions() ?? { cols: 80, rows: 24 };
        xtermRef.current?.reset();

        const connection = new WebTerminalConnection({
            cols: dims.cols,
            mode: activeTarget.mode,
            onData: (data) => {
                xtermRef.current?.write(data);
            },
            onReset: () => {
                xtermRef.current?.reset();
            },
            onStateChange: (next) => {
                setConnectionState(next);
            },
            rows: dims.rows,
            ...(activeTarget.session === undefined
                ? {}
                : { session: activeTarget.session }),
            transport: domains.terminalTransport(activeTarget.instance),
            ...(workspace === undefined ? {} : { workspace }),
        });
        connectionRef.current = connection;
        setConnectionState(connection.state);

        return () => {
            connection.close();
            if (connectionRef.current === connection) {
                connectionRef.current = undefined;
            }
        };
    }, [activeTarget, domains, interactive, selectedEntry]);

    const handleTabChange = (tab: WebTerminalTab) => {
        setActionError(undefined);
        navigate({
            page: "terminal",
            ...(selectedInstance === undefined
                ? {}
                : { instance: selectedInstance }),
            tab,
        });
    };

    const handleInstanceChange = (instance: string) => {
        setActionError(undefined);
        navigate({
            page: "terminal",
            instance,
            tab: route.tab,
        });
    };

    const attachSession = (
        session: TerminalSessionDescriptor,
        mode: WebTerminalMode,
    ) => {
        if (selectedInstance === undefined) return;
        setActionError(undefined);
        const effectiveMode: WebTerminalMode =
            session.pty === false ? "observe" : mode;
        setActiveTarget({
            instance: selectedInstance,
            mode: effectiveMode,
            nonce: ++nonceRef.current,
            session,
        });
        navigate({
            page: "terminal",
            instance: selectedInstance,
            tab: "sessions",
            terminalId: session.terminalId,
        });
    };

    const detachSession = () => {
        setActionError(undefined);
        setActiveTarget(undefined);
        if (selectedInstance !== undefined) {
            navigate({
                page: "terminal",
                instance: selectedInstance,
                tab: "sessions",
            });
            if (interactive) {
                void refreshSessions(selectedInstance, false);
            }
        }
    };

    const handleCreatePersistentShell = async (
        event: React.FormEvent<HTMLFormElement>,
    ) => {
        event.preventDefault();
        if (!interactive || selectedInstance === undefined || creating) return;
        const trimmedName = newShellName.trim();
        if (
            trimmedName.length > 0 &&
            !SESSION_NAME_PATTERN.test(trimmedName)
        ) {
            setActionError(
                "Session name must start with a letter or digit and use only letters, digits, '.', '_', or '-' (max 64 chars).",
            );
            return;
        }
        const workspace = resolveSharedWorkspace(
            selectedInstance,
            selectedEntry,
            contextState.contexts,
        );
        if (workspace === undefined) {
            setActionError(
                `Worker workspace directory is unavailable for ${selectedInstance}.`,
            );
            return;
        }
        setCreating(true);
        setActionError(undefined);
        try {
            const dims = xtermRef.current?.dimensions() ?? {
                cols: 100,
                rows: 30,
            };
            const created = await domains
                .terminalTransport(selectedInstance)
                .open({
                    cols: dims.cols,
                    ...(trimmedName.length > 0 ? { name: trimmedName } : {}),
                    persistent: true,
                    rows: dims.rows,
                    workspace,
                });
            setNewShellName("");
            await refreshSessions(selectedInstance, true);
            attachSession(created, "control");
        } catch (error) {
            setActionError(readErrorMessage(error));
        } finally {
            setCreating(false);
        }
    };

    const handleKillSession = async (session: TerminalSessionDescriptor) => {
        if (!interactive || selectedInstance === undefined) return;
        setClosingId(session.terminalId);
        setActionError(undefined);
        const transport = domains.terminalTransport(selectedInstance);
        try {
            try {
                await transport.kill({
                    generation: session.generation,
                    terminalId: session.terminalId,
                    version: session.version,
                });
            } catch (error) {
                if (!isStaleVersionConflict(error)) throw error;
                const freshList = await transport.list();
                const fresh = freshList.find(
                    (candidate) =>
                        candidate.terminalId === session.terminalId &&
                        candidate.state === "running",
                );
                if (fresh !== undefined) {
                    await transport.kill({
                        generation: fresh.generation,
                        terminalId: fresh.terminalId,
                        version: fresh.version,
                    });
                }
            }
            if (activeTarget?.session?.terminalId === session.terminalId) {
                setActiveTarget(undefined);
                navigate({
                    page: "terminal",
                    instance: selectedInstance,
                    tab: "sessions",
                });
            }
            await refreshSessions(selectedInstance, false);
        } catch (error) {
            setActionError(readErrorMessage(error));
        } finally {
            setClosingId(undefined);
        }
    };

    const handleToggleControl = async (takeover: boolean) => {
        const connection = connectionRef.current;
        if (connection === undefined || controlBusy) return;
        setControlBusy(true);
        setActionError(undefined);
        try {
            await connection.setControl(takeover);
            if (takeover) {
                xtermRef.current?.focus();
            }
        } catch (error) {
            setActionError(readErrorMessage(error));
        } finally {
            setControlBusy(false);
        }
    };

    const handleReconnectShell = () => {
        if (selectedInstance === undefined) return;
        setActionError(undefined);
        setActiveTarget({
            instance: selectedInstance,
            mode: "control",
            nonce: ++nonceRef.current,
        });
    };

    const handleCloseShell = async () => {
        const currentSession = connectionState?.session;
        if (
            !interactive ||
            selectedInstance === undefined ||
            currentSession === undefined
        ) {
            return;
        }
        setClosingId(currentSession.terminalId);
        setActionError(undefined);
        try {
            await domains.terminalTransport(selectedInstance).kill({
                generation: currentSession.generation,
                terminalId: currentSession.terminalId,
                version: currentSession.version,
            });
            connectionRef.current?.close();
        } catch (error) {
            setActionError(readErrorMessage(error));
        } finally {
            setClosingId(undefined);
        }
    };

    const activeSession = connectionState?.session ?? activeTarget?.session;
    const isPipe = activeSession?.pty === false;
    const currentMode: WebTerminalMode = isPipe
        ? "observe"
        : (connectionState?.mode ?? activeTarget?.mode ?? "observe");
    const isConnected = connectionState?.status === "connected";
    const writable =
        interactive && isConnected && currentMode === "control" && !isPipe;

    return (
        <section className="terminal-page">
            <div className="terminal-heading">
                <div>
                    <h2>Terminal</h2>
                    <p className="hint">
                        Observe or take over running bash/task sessions, inspect
                        pipe logs, or open an interactive instance shell.
                    </p>
                </div>
                <div className="terminal-toolbar">
                    <label className="terminal-instance-select">
                        <span>Instance</span>
                        <select
                            aria-label="Terminal instance"
                            disabled={instances.length === 0}
                            onChange={(event) =>
                                handleInstanceChange(event.target.value)
                            }
                            value={selectedInstance ?? ""}
                        >
                            {instances.length === 0 ? (
                                <option value="">No instances</option>
                            ) : (
                                instances.map((entry) => (
                                    <option key={entry.name} value={entry.name}>
                                        {entry.name}
                                    </option>
                                ))
                            )}
                        </select>
                    </label>
                    <div
                        aria-label="Terminal mode"
                        className="terminal-tabs"
                        role="tablist"
                    >
                        <button
                            aria-selected={route.tab === "sessions"}
                            className={
                                route.tab === "sessions" ? "selected" : ""
                            }
                            onClick={() => handleTabChange("sessions")}
                            role="tab"
                            type="button"
                        >
                            Sessions
                        </button>
                        <button
                            aria-selected={route.tab === "instances"}
                            className={
                                route.tab === "instances" ? "selected" : ""
                            }
                            onClick={() => handleTabChange("instances")}
                            role="tab"
                            type="button"
                        >
                            Shell
                        </button>
                    </div>
                </div>
            </div>

            {server.status === "offline" ? (
                <p className="empty">
                    Terminal sessions are unavailable while offline.
                </p>
            ) : instances.length === 0 || selectedInstance === undefined ? (
                <p className="empty">
                    No instances are available. Open{" "}
                    <a href="#/instances">Instances</a> to configure one.
                </p>
            ) : (
                <>
                    {actionError === undefined ? null : (
                        <p className="error" role="alert">
                            {actionError}
                        </p>
                    )}

                    {route.tab === "sessions" && activeTarget === undefined ? (
                        <div className="terminal-sessions-panel">
                            <div className="terminal-sessions-actions">
                                <form
                                    className="terminal-create-form"
                                    onSubmit={(event) =>
                                        void handleCreatePersistentShell(event)
                                    }
                                >
                                    <input
                                        aria-label="New persistent shell name"
                                        disabled={!interactive || creating}
                                        maxLength={64}
                                        onChange={(event) =>
                                            setNewShellName(event.target.value)
                                        }
                                        placeholder="Optional shell name (e.g. build-shell)"
                                        type="text"
                                        value={newShellName}
                                    />
                                    <button
                                        className="primary"
                                        disabled={!interactive || creating}
                                        type="submit"
                                    >
                                        {creating
                                            ? "Creating…"
                                            : "New persistent shell"}
                                    </button>
                                </form>
                                <button
                                    disabled={!interactive || sessionsLoading}
                                    onClick={() =>
                                        void refreshSessions(
                                            selectedInstance,
                                            false,
                                        )
                                    }
                                    type="button"
                                >
                                    {sessionsLoading
                                        ? "Refreshing…"
                                        : "Refresh"}
                                </button>
                            </div>

                            {sessionsError === undefined ? null : (
                                <p className="error" role="alert">
                                    Could not load sessions for{" "}
                                    {selectedInstance}: {sessionsError}
                                </p>
                            )}

                            {sessionsLoading && sessions.length === 0 ? (
                                <p className="empty">Loading sessions…</p>
                            ) : sessions.length === 0 ? (
                                <p className="empty">
                                    No running terminal or task sessions on{" "}
                                    {selectedInstance}. Start a bash/task
                                    session or create a persistent shell above.
                                </p>
                            ) : (
                                <ol className="terminal-session-list">
                                    {sessions.map((session) => {
                                        const pipe = session.pty === false;
                                        const closing =
                                            closingId === session.terminalId;
                                        return (
                                            <li
                                                className="card terminal-session-row"
                                                key={session.terminalId}
                                            >
                                                <div className="terminal-session-meta">
                                                    <div className="terminal-session-title">
                                                        <strong>
                                                            {sessionLabel(
                                                                session,
                                                            )}
                                                        </strong>
                                                        <span
                                                            className={`terminal-badge ${pipe ? "pipe" : "pty"}`}
                                                        >
                                                            {pipe
                                                                ? "PIPE"
                                                                : "PTY"}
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
                                                        {formatSessionDetail(
                                                            session,
                                                        )}
                                                    </p>
                                                </div>
                                                <div className="actions">
                                                    {pipe ? (
                                                        <button
                                                            className="primary"
                                                            disabled={
                                                                !interactive ||
                                                                closing
                                                            }
                                                            onClick={() =>
                                                                attachSession(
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
                                                                    !interactive ||
                                                                    closing
                                                                }
                                                                onClick={() =>
                                                                    attachSession(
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
                                                                    !interactive ||
                                                                    closing
                                                                }
                                                                onClick={() =>
                                                                    attachSession(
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
                                                    <button
                                                        className="danger"
                                                        disabled={
                                                            !interactive ||
                                                            closing
                                                        }
                                                        onClick={() =>
                                                            void handleKillSession(
                                                                session,
                                                            )
                                                        }
                                                        type="button"
                                                    >
                                                        {closing
                                                            ? "Closing…"
                                                            : "Close"}
                                                    </button>
                                                </div>
                                            </li>
                                        );
                                    })}
                                </ol>
                            )}
                        </div>
                    ) : (
                        <div className="terminal-viewport-card card">
                            <div className="terminal-viewport-header">
                                <div className="terminal-viewport-title">
                                    <strong>
                                        {route.tab === "instances"
                                            ? `Shell · ${selectedInstance}`
                                            : `${selectedInstance} · ${
                                                  activeSession === undefined
                                                      ? (route.terminalId ??
                                                        "session")
                                                      : sessionLabel(
                                                            activeSession,
                                                        )
                                              }`}
                                    </strong>
                                    <span
                                        className={`terminal-badge ${
                                            isPipe
                                                ? "pipe"
                                                : currentMode === "control"
                                                  ? "control"
                                                  : "observe"
                                        }`}
                                    >
                                        {isPipe
                                            ? "PIPE"
                                            : currentMode === "control"
                                              ? "CONTROL"
                                              : "OBSERVE"}
                                    </span>
                                    <span className="hint">
                                        {connectionState?.status ??
                                            "connecting"}
                                    </span>
                                </div>
                                <div className="actions">
                                    {route.tab === "sessions" ? (
                                        <>
                                            {!isPipe && isConnected ? (
                                                currentMode === "observe" ? (
                                                    <button
                                                        className="primary"
                                                        disabled={
                                                            !interactive ||
                                                            controlBusy
                                                        }
                                                        onClick={() =>
                                                            void handleToggleControl(
                                                                true,
                                                            )
                                                        }
                                                        type="button"
                                                    >
                                                        {controlBusy
                                                            ? "Taking control…"
                                                            : "Take control"}
                                                    </button>
                                                ) : (
                                                    <button
                                                        disabled={
                                                            !interactive ||
                                                            controlBusy
                                                        }
                                                        onClick={() =>
                                                            void handleToggleControl(
                                                                false,
                                                            )
                                                        }
                                                        type="button"
                                                    >
                                                        {controlBusy
                                                            ? "Releasing…"
                                                            : "Release to observe"}
                                                    </button>
                                                )
                                            ) : null}
                                            {activeSession !== undefined &&
                                            activeSession.state ===
                                                "running" ? (
                                                <button
                                                    className="danger"
                                                    disabled={
                                                        !interactive ||
                                                        closingId ===
                                                            activeSession.terminalId
                                                    }
                                                    onClick={() =>
                                                        void handleKillSession(
                                                            activeSession,
                                                        )
                                                    }
                                                    type="button"
                                                >
                                                    {closingId ===
                                                    activeSession.terminalId
                                                        ? "Closing…"
                                                        : "Close session"}
                                                </button>
                                            ) : null}
                                            <button
                                                onClick={detachSession}
                                                type="button"
                                            >
                                                Back to sessions
                                            </button>
                                        </>
                                    ) : (
                                        <>
                                            <button
                                                disabled={!interactive}
                                                onClick={handleReconnectShell}
                                                type="button"
                                            >
                                                {connectionState?.status ===
                                                "exited"
                                                    ? "Restart shell"
                                                    : "New shell"}
                                            </button>
                                            {activeSession !== undefined &&
                                            isConnected ? (
                                                <button
                                                    className="danger"
                                                    disabled={
                                                        !interactive ||
                                                        closingId ===
                                                            activeSession.terminalId
                                                    }
                                                    onClick={() =>
                                                        void handleCloseShell()
                                                    }
                                                    type="button"
                                                >
                                                    Close shell
                                                </button>
                                            ) : null}
                                        </>
                                    )}
                                </div>
                            </div>

                            {connectionState?.error === undefined ? null : (
                                <p className="error" role="alert">
                                    {connectionState.error}
                                </p>
                            )}

                            {isConnected && (isPipe || currentMode === "observe") ? (
                                <p className="hint terminal-mode-notice">
                                    {isPipe
                                        ? "Read-only pipe output stream."
                                        : "Read-only observe mode. Click Take control to send keyboard input."}
                                </p>
                            ) : null}

                            <XtermView
                                ariaLabel={
                                    route.tab === "instances"
                                        ? `Shell for ${selectedInstance}`
                                        : `Terminal session ${activeSession?.terminalId ?? ""}`
                                }
                                onInput={(data) =>
                                    connectionRef.current?.write(data)
                                }
                                onResize={(cols, rows) =>
                                    connectionRef.current?.resize(cols, rows)
                                }
                                ref={xtermRef}
                                writable={writable}
                            />
                        </div>
                    )}
                </>
            )}
        </section>
    );
}

function shortId(terminalId: string): string {
    return terminalId.length > 20 ? terminalId.slice(0, 16) : terminalId;
}

function sessionLabel(session: TerminalSessionDescriptor): string {
    return session.name !== undefined && session.name.length > 0
        ? `${session.name} (${shortId(session.terminalId)})`
        : shortId(session.terminalId);
}

function formatSessionDetail(session: TerminalSessionDescriptor): string {
    const parts: string[] = [];
    if (session.pty !== false) {
        parts.push(`${session.cols}x${session.rows}`);
    }
    const detail =
        session.command !== undefined && session.command.length > 0
            ? session.command
            : session.cwd;
    if (detail !== undefined && detail.length > 0) parts.push(detail);
    if (
        session.workspace !== undefined &&
        session.workspace.length > 0 &&
        session.workspace !== detail
    ) {
        parts.push(workspaceFolderName(session.workspace));
    }
    return parts.length > 0 ? parts.join(" · ") : session.createdAt;
}

function resolveInstanceHome(
    entry: InstanceListEntry | undefined,
): string | undefined {
    const home = entry?.homeDirectory;
    return home !== undefined && home.length > 0 ? home : undefined;
}

function resolveSharedWorkspace(
    instance: string,
    entry: InstanceListEntry | undefined,
    contexts: readonly ContextRecord[],
): string | undefined {
    const activeForInstance = contexts.filter(
        (context) =>
            context.status === "active" &&
            context.environments.some((env) => env.instance === instance),
    );
    if (activeForInstance.length === 1) {
        const workspace = activeForInstance[0]!.environments.find(
            (env) => env.instance === instance,
        )?.workspace;
        if (workspace !== undefined && workspace.length > 0) return workspace;
    }
    return resolveInstanceHome(entry);
}

function isStaleVersionConflict(error: unknown): boolean {
    if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === "instance.conflict"
    ) {
        return true;
    }
    return readErrorMessage(error).toLowerCase().includes("version");
}

function readErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
