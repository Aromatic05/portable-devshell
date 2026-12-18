import { useEffect, useMemo, useRef, useState } from "react";
import {
    Errors,
    type MessagePreferencesPatch,
    type MessagePreferencesSnapshot,
} from "@portable-devshell/shared";

import { webRouteHref, type WebRoute } from "../../../../app/Route.js";
import { useDomainSnapshot, useWebDomains } from "../../../../app/domain/Context.js";
import type { WebStore } from "../../../../state/Store.js";
import { MessageComposer, type MessageDraft } from "./message/Composer.js";
import { MessageHistory } from "./message/History.js";
import { MessageSidebar } from "./message/Sidebar.js";
import {
    applyMessagePreferences,
    messageKey,
    messageOrderPatch,
    ensureMessagePreferenceOrder,
    selectWebMessageEntries,
    selectWebMessageHistorySessions,
    selectWebMessageSession,
    selectWebMessageSessions,
    type WebMessageProjection,
} from "./Model.js";

const messageActivityRefreshIntervalMs = 20_000;

export function Messages({
    navigate,
    route,
    store,
}: {
    navigate(route: WebRoute): void;
    route: Extract<WebRoute, { page: "messages" }>;
    store: WebStore;
}) {
    const domains = useWebDomains();
    const server = useDomainSnapshot(domains.server);
    const instancesState = useDomainSnapshot(domains.instances);
    const contextState = useDomainSnapshot(domains.context);
    const messagePreferenceState = useDomainSnapshot(domains.messagePreferences);
    const messageState = useDomainSnapshot(domains.messages);
    const [drawerOpen, setDrawerOpen] = useState(false);
    const [clockNow, setClockNow] = useState(() => Date.now());
    const [preferencesReady, setPreferencesReady] = useState(false);
    const [currentMessageKeys, setCurrentMessageKeys] = useState<Set<string>>(() => new Set());
    const drawerTriggerRef = useRef<HTMLButtonElement>(null);
    const preferenceOrderSyncRef = useRef(false);
    const [drafts, setDrafts] = useState<Record<string, MessageDraft>>({});
    const [olderError, setOlderError] = useState<string>();
    const olderRequest = useRef(0);

    const instanceCatalogKey = JSON.stringify(
        instancesState.instances.map(({ name, incarnation }) => [name, incarnation]),
    );
    const selectedIncarnation =
        route.view === "thread"
            ? instancesState.instances.find(({ name }) => name === route.instance)?.incarnation
            : undefined;

    useEffect(() => {
        if (route.view !== "thread" || server.status !== "online") return;
        const controller = new AbortController();
        void domains.messages.loadContext(route.instance, route.ctxId, controller.signal);
        return () => {
            controller.abort();
            domains.messages.clearContext(route.instance, route.ctxId);
        };
    }, [
        domains,
        server.status,
        route.view,
        route.view === "thread" ? route.instance : undefined,
        route.view === "thread" ? route.ctxId : undefined,
        selectedIncarnation,
    ]);

    const projection = useMemo<WebMessageProjection>(
        () => ({
            contexts: contextState.contexts,
            instances: instancesState.instances,
            messages: messageState,
        }),
        [contextState, instancesState, messageState],
    );
    const messagePreferences = messagePreferenceState.preferences;
    const preferenceFailure = messagePreferenceState.failure;
    const preferencesLoaded = preferencesReady && preferenceFailure === undefined;
    const activeSessions = useMemo(
        () => selectWebMessageSessions(projection, clockNow),
        [clockNow, projection],
    );
    const inactiveSessions = useMemo(
        () => selectWebMessageHistorySessions(projection, clockNow),
        [clockNow, projection],
    );
    const allBaseSessions = useMemo(
        () => [...activeSessions, ...inactiveSessions],
        [activeSessions, inactiveSessions],
    );
    const selectedBase =
        route.view === "thread"
            ? selectWebMessageSession(projection, route.instance, route.ctxId)
            : undefined;
    const selected =
        selectedBase === undefined
            ? undefined
            : applyMessagePreferences([selectedBase], messagePreferences)[0];
    const entries =
        route.view === "thread"
            ? selectWebMessageEntries(projection, route.instance, route.ctxId)
            : [];
    const selectedHistory =
        route.view === "thread" &&
        messageState.context?.instance === route.instance &&
        messageState.context.ctxId === route.ctxId
            ? messageState.context
            : undefined;
    const threadKey = route.view === "thread" ? `${route.instance}\u0000${route.ctxId}` : undefined;

    const exportSelection = useRef({ key: threadKey });
    if (exportSelection.current.key !== threadKey) exportSelection.current = { key: threadKey };
    const [exportError, setExportError] = useState<string>();
    const exportPending = useRef<typeof exportSelection.current>();
    const exportController = useRef<AbortController>();
    useEffect(() => {
        if (server.status !== "online")
            exportController.current?.abort(new Error("Reconnect and retry exporting."));
    }, [server.status]);
    useEffect(
        () => () => exportController.current?.abort(new Error("Export cancelled.")),
        [threadKey],
    );
    useEffect(() => {
        if (
            exportPending.current !== undefined &&
            exportPending.current !== exportSelection.current
        ) {
            exportPending.current = undefined;
            setExportError(
                "Export cancelled because the selected Context changed. Retry in the selected Context.",
            );
        }
    }, [threadKey]);

    async function loadExportEntries(signal: AbortSignal) {
        if (route.view !== "thread") throw new Error("Select a Context first.");
        const controller = new AbortController();
        exportController.current = controller;
        const abort = () => controller.abort(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        const operationSignal = controller.signal;
        const selection = exportSelection.current;
        exportPending.current = selection;
        setExportError(undefined);
        const currentHistory = () => {
            operationSignal.throwIfAborted();
            if (exportSelection.current !== selection) {
                throw new Error("Selected Context changed.");
            }
            if (domains.server.state.status !== "online")
                throw new Error("Reconnect and retry exporting.");
            const history = domains.messages.state.context;
            if (history?.instance !== route.instance || history.ctxId !== route.ctxId)
                throw new Error("Context history is unavailable. Retry exporting.");
            return history;
        };
        try {
            let history = currentHistory();
            if (
                history.loading ||
                history.failure !== undefined ||
                history.historyExhausted === undefined
            ) {
                await domains.messages.loadContext(route.instance, route.ctxId, operationSignal);
                history = currentHistory();
            }
            if (history.failure !== undefined || history.loading)
                throw new Error("Context history could not be read. Retry exporting.");
            const cursors = new Set<string>();
            while (!history.historyExhausted) {
                history = currentHistory();
                const before = history.historyBefore;
                if (before === undefined || cursors.has(before))
                    throw new Error("History could not be completed. Retry exporting.");
                cursors.add(before);
                await domains.messages.loadOlderContext(
                    route.instance,
                    route.ctxId,
                    operationSignal,
                );
                history = currentHistory();
                if (!history.historyExhausted && history.historyBefore === before)
                    throw new Error("History could not be completed. Retry exporting.");
                if (!history.historyExhausted)
                    await new Promise<void>((resolve) => setTimeout(resolve, 0));
            }
            history = currentHistory();
            if (history.failure !== undefined || history.loading)
                throw new Error("Context history could not be read. Retry exporting.");
            return selectWebMessageEntries(
                { ...projection, messages: domains.messages.state },
                route.instance,
                route.ctxId,
            );
        } finally {
            signal.removeEventListener("abort", abort);
            if (exportController.current === controller) exportController.current = undefined;
            if (exportPending.current === selection) exportPending.current = undefined;
        }
    }

    useEffect(() => {
        if (server.status !== "online") return;
        let cancelled = false;
        void store.refreshMessages().finally(() => {
            if (!cancelled) setPreferencesReady(true);
        });
        return () => {
            cancelled = true;
        };
    }, [server.status, store, instanceCatalogKey]);

    useEffect(() => {
        let refreshPending = false;
        const refreshActivity = () => {
            if (document.visibilityState === "hidden") return;
            setClockNow(Date.now());
            if (refreshPending) return;
            refreshPending = true;
            void domains.context.refresh().finally(() => {
                refreshPending = false;
            });
        };
        const timer = window.setInterval(refreshActivity, messageActivityRefreshIntervalMs);
        const visibilityChanged = () => {
            if (document.visibilityState !== "hidden") refreshActivity();
        };
        document.addEventListener("visibilitychange", visibilityChanged);
        return () => {
            window.clearInterval(timer);
            document.removeEventListener("visibilitychange", visibilityChanged);
        };
    }, [domains]);

    useEffect(() => {
        setCurrentMessageKeys((current) => {
            const next = new Set(current);
            let changed = false;
            for (const session of activeSessions) {
                const key = messageKey(session);
                if (!next.has(key)) {
                    next.add(key);
                    changed = true;
                }
            }
            return changed ? next : current;
        });
    }, [activeSessions]);

    useEffect(() => {
        if (!preferencesLoaded || preferenceOrderSyncRef.current) return;
        const next = ensureMessagePreferenceOrder(messagePreferences, allBaseSessions);
        if (next === messagePreferences) return;
        const patch = messageOrderPatch(messagePreferences, next);
        if (patch === undefined) return;
        preferenceOrderSyncRef.current = true;
        persistMessagePreferences(next, { ...patch, ifMissing: true }, () => {
            preferenceOrderSyncRef.current = false;
        });
    }, [allBaseSessions, messagePreferences, preferencesLoaded]);

    useEffect(() => {
        olderRequest.current++;
        setDrawerOpen(false);
        setOlderError(undefined);
    }, [route]);

    function persistMessagePreferences(
        _next: MessagePreferencesSnapshot,
        patch: MessagePreferencesPatch,
        settled?: () => void,
    ): void {
        void store.updateMessagePreferences(patch).finally(() => {
            settled?.();
        });
    }

    return (
        <section className="messages-page">
            <MessageSidebar
                activeSessions={activeSessions}
                allBaseSessions={allBaseSessions}
                messagePreferences={messagePreferences}
                currentMessageKeys={currentMessageKeys}
                navigate={navigate}
                onClose={() => setDrawerOpen(false)}
                open={drawerOpen}
                persistPreferences={persistMessagePreferences}
                preferenceError={preferenceFailure?.message}
                preferencesAvailable={preferencesLoaded}
                route={route}
                setCurrentMessageKeys={setCurrentMessageKeys}
                threadKey={threadKey}
                triggerRef={drawerTriggerRef}
            />
            <div className="messages-content">
                <header className="messages-thread-heading">
                    <button
                        aria-label="Open messages"
                        className="messages-drawer-toggle"
                        onClick={() => setDrawerOpen(true)}
                        ref={drawerTriggerRef}
                        type="button"
                    >
                        <span aria-hidden="true" className="two-line-menu">
                            <i />
                            <i />
                        </span>
                    </button>
                    <div>
                        <h2>
                            {selected?.title ??
                                (route.view === "thread" ? route.ctxId : "Messages")}
                        </h2>
                        {route.view === "thread" ? (
                            <p>
                                {route.instance} · {route.ctxId}
                            </p>
                        ) : null}
                    </div>
                    {route.view === "thread" ? (
                        <a
                            className="messages-audit-link"
                            href={webRouteHref({
                                page: "audit",
                                view: "timeline",
                                scope: {
                                    kind: "context",
                                    instance: route.instance,
                                    ctxId: route.ctxId,
                                },
                            })}
                        >
                            Open in Audit
                        </a>
                    ) : null}
                </header>
                {exportError === undefined ? null : (
                    <p role="alert" className="error">
                        {exportError}
                    </p>
                )}
                {route.view === "contexts" ? (
                    <div className="messages-placeholder">
                        <h3>Messages</h3>
                        <p className="empty">
                            Choose a message to read its Comment and Report history.
                        </p>
                    </div>
                ) : (
                    <>
                        {selectedHistory?.historyBefore !== undefined &&
                            selectedHistory.historyExhausted !== true && (
                                <div className="actions">
                                    <button
                                        type="button"
                                        disabled={selectedHistory.loading}
                                        onClick={() => {
                                            const request = ++olderRequest.current;
                                            setOlderError(undefined);
                                            void domains.messages
                                                .loadOlderContext(route.instance, route.ctxId)
                                                .catch((error: unknown) => {
                                                    if (request === olderRequest.current)
                                                        setOlderError(Errors.message(error));
                                                });
                                        }}
                                    >
                                        Load older Comments and Reports
                                    </button>
                                </div>
                            )}
                        {olderError === undefined ? null : (
                            <p className="error" role="alert">
                                {olderError}
                            </p>
                        )}
                        <MessageHistory
                            entries={entries}
                            error={
                                selectedHistory?.failure?.message ??
                                messageState.failures[`message-history:${route.instance}`]?.message
                            }
                            threadKey={threadKey!}
                        />
                        <MessageComposer
                            draft={drafts[threadKey!] ?? emptyDraft}
                            onDraftChange={(update) => {
                                const key = threadKey!;
                                setDrafts((current) => ({
                                    ...current,
                                    [key]: update(current[key] ?? emptyDraft),
                                }));
                            }}
                            loadExportEntries={loadExportEntries}
                            key={threadKey}
                            onActivity={() => setDrawerOpen(false)}
                            route={route}
                            store={store}
                            title={selected?.title ?? route.ctxId}
                        />
                    </>
                )}
            </div>
        </section>
    );
}

const emptyDraft: MessageDraft = { text: "" };
