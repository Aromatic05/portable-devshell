import { useEffect, useState, useSyncExternalStore } from "react";
import type { BrowserTransportLinkInfo } from "@portable-devshell/shared";

import { WebDomainProvider, useDomainSnapshot, useWebDomains } from "./domain/Context.js";
import { PageSwitcher } from "../view/component/Navigation.js";
import { PartialFailures } from "../view/component/Feedback.js";
import { BrandMarkIcon } from "../view/component/Icons.js";
import { ThemeMenu } from "../view/component/ThemeMenu.js";
import { useHashRoute, type WebRoute } from "./Route.js";
import { copyToClipboard } from "./Clipboard.js";
import type { WebStore } from "../state/Store.js";
import type { WebAuthMode } from "./session/Session.js";
import type { ApplicationBusy } from "./session/Hook.js";
import { Audit } from "../view/page/activity/audit/Page.js";
import { Messages } from "../view/page/activity/messages/Page.js";
import { ExtensionPage } from "../view/page/Extension.js";
import { ExplorerPage } from "../view/page/explorer/Page.js";
import { TerminalPage } from "../view/page/terminal/Page.js";
import { DevicePage } from "../view/page/Device.js";
import { getAndroidHost, useAndroidBridgeController } from "./android/Bridge.js";

export function Application({
    authMode,
    busy,
    error,
    store,
    onLogout,
    onReconnect,
}: {
    authMode?: WebAuthMode;
    busy?: ApplicationBusy;
    error?: string;
    store: WebStore;
    onLogout(): Promise<void>;
    onReconnect(): Promise<void>;
}) {
    return (
        <WebDomainProvider domains={store.domains}>
            <ApplicationBody
                authMode={authMode}
                busy={busy}
                error={error}
                onLogout={onLogout}
                onReconnect={onReconnect}
                store={store}
            />
        </WebDomainProvider>
    );
}

function ApplicationBody({
    authMode,
    busy,
    error,
    store,
    onLogout,
    onReconnect,
}: {
    authMode?: WebAuthMode;
    busy?: ApplicationBusy;
    error?: string;
    store: WebStore;
    onLogout(): Promise<void>;
    onReconnect(): Promise<void>;
}) {
    const state = useSyncExternalStore(
        store.subscribe,
        () => store.state,
        () => store.state,
    );
    const domains = useWebDomains();
    const server = useDomainSnapshot(domains.server);
    const transportLink = useSyncExternalStore(
        (listener) =>
            typeof domains.subscribeTransportLink === "function"
                ? domains.subscribeTransportLink(listener)
                : () => undefined,
        () => domains.transportLink,
        () => domains.transportLink,
    );
    const overviewState = useDomainSnapshot(domains.overview);
    const extension = useDomainSnapshot(domains.extension);
    const config = useDomainSnapshot(domains.config);
    const mcp = useDomainSnapshot(domains.mcp);
    const artifact = useDomainSnapshot(domains.artifact);
    const context = useDomainSnapshot(domains.context);
    const [route, navigate] = useHashRoute();
    const interactionDisabled = busy !== undefined || server.status !== "online";

    useAndroidBridgeController({
        authMode,
        domains,
        onLogout,
        onReconnect,
        serverStatus: server.status,
        transportLink,
    });
    const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
    const [copiedDiagnostics, setCopiedDiagnostics] = useState(false);

    const needsOverviewPolling =
        route.page === "overview" ||
        route.page === "instances" ||
        (route.page === "explorer" &&
            (route.path === undefined ||
                route.path === "/instances" ||
                (route.path !== "/instances/workspace-envs" &&
                    /^\/instances\/[^/]+$/u.test(route.path))));

    useEffect(() => {
        if (needsOverviewPolling) {
            domains.overview.start();
            domains.overview.scheduleRefresh(0);
        } else {
            domains.overview.stop();
        }
        return () => domains.overview.stop();
    }, [needsOverviewPolling, domains]);

    useEffect(() => {
        if (server.status !== "online") return;
        if (route.page === "audit") void store.refreshAudit();
        else if (route.page === "messages") void store.refreshMessages();
    }, [route.page, server.status, store]);

    useEffect(() => {
        if (state.notice === undefined) return;
        const timer = setTimeout(() => store.dismissFeedback("notice"), 5_000);
        return () => clearTimeout(timer);
    }, [state.notice, store]);

    const routeContext = routeSubtitle(extension.webPages, route);
    useEffect(() => {
        document.title = pageTitle(route, routeContext);
    }, [route, routeContext]);

    const overview = overviewState.overview;
    const extensionsFailed = extension.extensions.filter(
        (record) => record.failure !== undefined || record.state === "failed",
    ).length;
    const counts = {
        extensionsFailed,
        instances:
            overview === undefined
                ? 0
                : overview.counts.instancesAttention + overview.counts.instancesCritical,
    };
    const failures: Record<string, string> = {};
    if (config.failure !== undefined) failures.config = config.failure.message;
    if (overviewState.failure !== undefined) failures.overview = overviewState.failure.message;
    if (mcp.failure !== undefined) failures.mcp = mcp.failure.message;
    if (artifact.failure !== undefined) failures.artifact = artifact.failure.message;
    if (context.failure !== undefined) failures.context = context.failure.message;

    const androidHost = getAndroidHost() !== undefined;
    const explorerRoute =
        route.page === "explorer"
            ? route
            : route.page === "overview"
              ? ({ page: "explorer" } as const)
              : route.page === "extensions"
                ? ({ page: "explorer", path: "/extensions" } as const)
                : route.page === "instances"
                  ? ({
                        page: "explorer",
                        path:
                            route.instance === undefined
                                ? "/instances"
                                : route.view === "config"
                                  ? `/config/instances/${route.instance}`
                                  : `/instances/${route.instance}`,
                    } as const)
                  : undefined;

    return (
        <div className="app" data-android-host={androidHost ? "true" : undefined}>
            <header className="app-header">
                <span className="app-brand">
                    <BrandMarkIcon size={22} />
                    <strong className="app-name">portable-devshell</strong>
                </span>
                <PageSwitcher
                    active={route}
                    applications={extension.webApplications}
                    extensionPages={extension.webPages}
                    counts={counts}
                    navigate={navigate}
                />
                <div className="header-trailing">
                    <div
                        className={`connection ${server.status}${
                            transportLink !== undefined || server.status !== "online"
                                ? " has-link"
                                : ""
                        }`}
                    >
                        <span className="connection-status-label">
                            {connectionLabel(server.status)}
                        </span>
                        {transportLink !== undefined || server.status !== "online" ? (
                            <div className="connection-link-wrap">
                                <button
                                    aria-expanded={diagnosticsOpen}
                                    className={`connection-link ${
                                        server.status === "online"
                                            ? (transportLink?.mode ?? "relay")
                                            : "relay"
                                    }`}
                                    onClick={() => {
                                        setDiagnosticsOpen((open) => !open);
                                        setCopiedDiagnostics(false);
                                    }}
                                    title={
                                        server.status === "online" && transportLink !== undefined
                                            ? transportLinkTitle(transportLink)
                                            : `Browser → Control (${server.status})`
                                    }
                                    type="button"
                                >
                                    {server.status === "online" && transportLink !== undefined ? (
                                        <>
                                            <span className="connection-link-prefix">
                                                Browser:{" "}
                                            </span>
                                            {transportLinkShortLabel(transportLink)}
                                        </>
                                    ) : (
                                        "Diagnostics"
                                    )}
                                </button>
                                {diagnosticsOpen ? (
                                    <div
                                        className="connection-diagnostics-popover"
                                        role="dialog"
                                        aria-label="Browser to Control connection diagnostics"
                                    >
                                        <div className="connection-diagnostics-header">
                                            <strong>Browser → Control</strong>
                                            <button
                                                aria-label="Close connection diagnostics"
                                                onClick={() => setDiagnosticsOpen(false)}
                                                type="button"
                                            >
                                                ×
                                            </button>
                                        </div>
                                        <dl className="connection-diagnostics-list">
                                            <div>
                                                <dt>Status</dt>
                                                <dd>{server.status}</dd>
                                            </div>
                                            <div>
                                                <dt>Transport</dt>
                                                <dd>
                                                    {server.status === "online" &&
                                                    transportLink !== undefined
                                                        ? transportLinkTitle(transportLink)
                                                        : "Not connected"}
                                                </dd>
                                            </div>
                                            {server.status === "online" &&
                                            transportLink?.candidateType !== undefined ? (
                                                <div>
                                                    <dt>Candidate</dt>
                                                    <dd>{transportLink.candidateType}</dd>
                                                </div>
                                            ) : null}
                                            {server.status === "online" &&
                                            transportLink?.rttMs !== undefined ? (
                                                <div>
                                                    <dt>RTT</dt>
                                                    <dd>{transportLink.rttMs} ms</dd>
                                                </div>
                                            ) : null}
                                            {(transportLink?.fallbackReason ??
                                                transportLink?.diagnostics?.reason) !==
                                            undefined ? (
                                                <div>
                                                    <dt>Fallback</dt>
                                                    <dd>
                                                        {transportLink?.fallbackReason ??
                                                            transportLink?.diagnostics?.reason}
                                                    </dd>
                                                </div>
                                            ) : null}
                                            {transportLink?.diagnostics?.iceConnectionState !==
                                            undefined ? (
                                                <div>
                                                    <dt>ICE state</dt>
                                                    <dd>
                                                        {
                                                            transportLink.diagnostics
                                                                .iceConnectionState
                                                        }
                                                    </dd>
                                                </div>
                                            ) : null}
                                            {transportLink?.diagnostics !== undefined ? (
                                                <div>
                                                    <dt>Candidates</dt>
                                                    <dd>
                                                        Offer:{" "}
                                                        {
                                                            transportLink.diagnostics
                                                                .offerCandidates.length
                                                        }{" "}
                                                        · Answer:{" "}
                                                        {
                                                            transportLink.diagnostics
                                                                .answerCandidates.length
                                                        }
                                                    </dd>
                                                </div>
                                            ) : null}
                                            {transportLink?.diagnostics !== undefined &&
                                            (transportLink.diagnostics.signalMs !== undefined ||
                                                transportLink.diagnostics.gatherMs !== undefined ||
                                                transportLink.diagnostics.iceMs !== undefined) ? (
                                                <div>
                                                    <dt>Timings</dt>
                                                    <dd>
                                                        {[
                                                            transportLink.diagnostics.signalMs !==
                                                            undefined
                                                                ? `signal ${transportLink.diagnostics.signalMs}ms`
                                                                : undefined,
                                                            transportLink.diagnostics.gatherMs !==
                                                            undefined
                                                                ? `gather ${transportLink.diagnostics.gatherMs}ms`
                                                                : undefined,
                                                            transportLink.diagnostics.iceMs !==
                                                            undefined
                                                                ? `ice ${transportLink.diagnostics.iceMs}ms`
                                                                : undefined,
                                                        ]
                                                            .filter(
                                                                (item): item is string =>
                                                                    item !== undefined,
                                                            )
                                                            .join(" · ")}
                                                    </dd>
                                                </div>
                                            ) : null}
                                        </dl>
                                        <div className="connection-diagnostics-actions">
                                            <button
                                                onClick={() => {
                                                    const payload = JSON.stringify(
                                                        {
                                                            path: "browser->control",
                                                            status: server.status,
                                                            ...(transportLink ?? {}),
                                                        },
                                                        null,
                                                        2,
                                                    );
                                                    void copyToClipboard(payload).then((ok) => {
                                                        if (ok) setCopiedDiagnostics(true);
                                                    });
                                                }}
                                                type="button"
                                            >
                                                {copiedDiagnostics ? "Copied" : "Copy diagnostics"}
                                            </button>
                                        </div>
                                    </div>
                                ) : null}
                            </div>
                        ) : null}
                        {server.status === "online" ? null : (
                            <button
                                disabled={busy !== undefined}
                                onClick={() => void onReconnect()}
                            >
                                {busy === "reconnect" ? "Reconnecting…" : "Reconnect"}
                            </button>
                        )}
                    </div>
                    <ThemeMenu />
                    {authMode === undefined || authMode === "none" || androidHost ? null : (
                        <>
                            <span aria-hidden="true" className="header-divider" />
                            <button
                                className="header-logout"
                                disabled={busy !== undefined}
                                onClick={() => void onLogout()}
                            >
                                {busy === "logout" ? "Logging out…" : "Log out"}
                            </button>
                        </>
                    )}
                </div>
            </header>
            <main
                className={`page page-${route.page}${explorerRoute !== undefined ? " page-explorer" : ""}`}
            >
                <PartialFailures failures={failures} />
                <div aria-live="polite" className="global-feedback">
                    {state.notice === undefined ? null : (
                        <div className="feedback-row notice">
                            <p>{state.notice}</p>
                            <button
                                aria-label="Dismiss notice"
                                onClick={() => store.dismissFeedback("notice")}
                                type="button"
                            >
                                ×
                            </button>
                        </div>
                    )}
                    {state.error === undefined ? null : (
                        <div className="feedback-row error" role="alert">
                            <p>{state.error}</p>
                            <button
                                aria-label="Dismiss error"
                                onClick={() => store.dismissFeedback("error")}
                                type="button"
                            >
                                ×
                            </button>
                        </div>
                    )}
                    {error === undefined ? null : (
                        <p className="error" role="alert">
                            {error}
                        </p>
                    )}
                </div>
                {route.page === "extension" ? (
                    <ExtensionPage
                        descriptor={extension.webPages.find((page) => page.id === route.id)}
                        disabled={interactionDisabled}
                    />
                ) : null}
                {route.page === "terminal" ? (
                    <TerminalPage
                        disabled={interactionDisabled}
                        navigate={navigate}
                        route={route}
                    />
                ) : null}
                {route.page === "audit" ? (
                    <Audit
                        disabled={interactionDisabled}
                        navigate={navigate}
                        route={route}
                        store={store}
                    />
                ) : null}
                {route.page === "messages" ? (
                    <Messages navigate={navigate} route={route} store={store} />
                ) : null}
                {explorerRoute !== undefined ? (
                    <ExplorerPage
                        disabled={interactionDisabled}
                        navigate={navigate}
                        instanceView={route.page === "instances" ? route.view : undefined}
                        route={explorerRoute}
                        store={store}
                    />
                ) : null}
                {route.page === "device" ? (
                    <DevicePage
                        authMode={authMode}
                        busy={busy}
                        onLogout={onLogout}
                        onReconnect={onReconnect}
                        serverStatus={server.status}
                        transportLink={transportLink}
                    />
                ) : null}
            </main>
        </div>
    );
}

function connectionLabel(connection: "connecting" | "offline" | "online"): string {
    if (connection === "online") return "Online";
    if (connection === "connecting") return "Connecting…";
    return "Offline";
}

function transportLinkShortLabel(link: BrowserTransportLinkInfo): string {
    if (link.mode === "relay") return "Relay";
    const base =
        link.candidateType === "host"
            ? "Direct"
            : link.candidateType === "srflx" || link.candidateType === "prflx"
              ? "P2P"
              : "WebRTC";
    return link.rttMs !== undefined ? `${base} · ${link.rttMs}ms` : base;
}

function transportLinkTitle(link: BrowserTransportLinkInfo): string {
    if (link.mode === "relay") {
        return link.fallbackReason !== undefined
            ? `Browser → Control via WebSocket relay (${link.fallbackReason})`
            : "Browser → Control via WebSocket relay";
    }
    if (link.candidateType === "host") {
        return "Browser → Control via Direct WebRTC DataChannel (host candidate)";
    }
    if (link.candidateType === "srflx" || link.candidateType === "prflx") {
        return "Browser → Control via NAT-traversed P2P WebRTC DataChannel";
    }
    return "Browser → Control via WebRTC DataChannel";
}

const pageLabels: Record<WebRoute["page"], string> = {
    audit: "Audit",
    device: "Device",
    explorer: "Explorer",
    extension: "Extension",
    extensions: "Extensions",
    instances: "Instances",
    messages: "Messages",
    overview: "Overview",
    terminal: "Terminal",
};

function routeSubtitle(
    webPages: readonly { id: string; title: string }[],
    route: WebRoute,
): string | undefined {
    if (route.page === "messages" && route.view === "thread") return route.instance;
    if (route.page === "extension") return webPages.find((page) => page.id === route.id)?.title;
    if (route.page === "instances" || route.page === "terminal") return route.instance;
    return undefined;
}

function pageTitle(route: WebRoute, context?: string): string {
    const heading =
        route.page === "extension" && context !== undefined ? context : pageLabels[route.page];
    const suffix = context === undefined || route.page === "extension" ? "" : ` · ${context}`;
    return `${heading}${suffix} — portable-devshell`;
}
