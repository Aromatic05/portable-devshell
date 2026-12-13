import { useState } from "react";

import {
    findOfficialExtensionById,
    isBuiltinExtensionId,
    OFFICIAL_EXTENSION_CATALOG,
    type ExtensionPublicRuntimeRecord,
    type OfficialExtensionCatalogEntry,
    type OfficialExtensionId,
} from "@portable-devshell/shared";

import { useDomainSnapshot, useWebDomains } from "../../app/domain/Context.js";
import type { WebRoute } from "../../app/Route.js";
import { ConfirmationDialog } from "../component/Confirm.js";
import { extensionApplicationHref } from "../component/Navigation.js";

interface PendingRemoval {
    extensionId: string;
    name: string;
    purge: boolean;
}

export function ExtensionsManagerPage({
    disabled = false,
    navigate,
}: {
    disabled?: boolean;
    navigate(route: WebRoute): void;
}) {
    const domains = useWebDomains();
    const state = useDomainSnapshot(domains.extension);
    const [query, setQuery] = useState("");
    const [busyId, setBusyId] = useState<string>();
    const [refreshing, setRefreshing] = useState(false);
    const [feedback, setFeedback] = useState<{
        kind: "error" | "notice";
        text: string;
    }>();
    const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval>();
    const [showBuiltin, setShowBuiltin] = useState(false);

    const normalizedQuery = query.trim().toLowerCase();
    const installedById = new Map(
        state.extensions.map((record) => [record.id, record]),
    );

    const optionalInstalled = state.extensions
        .filter((record) => !isBuiltinExtensionId(record.id))
        .filter((record) => matchesInstalledQuery(record, normalizedQuery))
        .sort((left, right) => left.id.localeCompare(right.id));

    const builtinInstalled = state.extensions
        .filter((record) => isBuiltinExtensionId(record.id))
        .filter((record) => matchesInstalledQuery(record, normalizedQuery))
        .sort((left, right) => left.id.localeCompare(right.id));

    const availableOfficial = OFFICIAL_EXTENSION_CATALOG.filter(
        (entry) => !installedById.has(entry.id),
    ).filter((entry) => matchesCatalogQuery(entry, normalizedQuery));

    const failedExtensions = state.extensions.filter(
        (record) => record.failure !== undefined || record.state === "failed",
    );
    const hasBuiltinFailure = builtinInstalled.some(
        (record) => record.failure !== undefined || record.state === "failed",
    );
    const builtinExpanded =
        showBuiltin || normalizedQuery.length > 0 || hasBuiltinFailure;

    async function handleRefresh(): Promise<void> {
        if (disabled || refreshing) return;
        setRefreshing(true);
        setFeedback(undefined);
        try {
            await domains.extension.refreshCatalogs();
        } catch (error) {
            setFeedback({ kind: "error", text: errorText(error) });
        } finally {
            setRefreshing(false);
        }
    }

    async function runMutation<T>(
        key: string,
        action: () => Promise<T>,
        formatResult:
            | string
            | ((result: T) => { kind: "error" | "notice"; text: string }),
    ): Promise<void> {
        if (disabled || busyId !== undefined) return;
        setBusyId(key);
        setFeedback(undefined);
        try {
            const result = await action();
            const message =
                typeof formatResult === "string"
                    ? { kind: "notice" as const, text: formatResult }
                    : formatResult(result);
            setFeedback(message);
            setPendingRemoval(undefined);
        } catch (error) {
            setFeedback({ kind: "error", text: errorText(error) });
        } finally {
            setBusyId(undefined);
        }
    }

    return (
        <section className="extensions-manager">
            <div className="instances-heading">
                <h1>Extensions</h1>
                <div className="extensions-toolbar">
                    <input
                        aria-label="Filter extensions"
                        className="extensions-search"
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder="Filter extensions…"
                        type="search"
                        value={query}
                    />
                    <button
                        disabled={disabled || refreshing || busyId !== undefined}
                        onClick={() => void handleRefresh()}
                        type="button"
                    >
                        {refreshing ? "Refreshing…" : "Refresh"}
                    </button>
                </div>
            </div>

            {feedback === undefined ? null : (
                <p
                    className={feedback.kind === "error" ? "error" : "notice"}
                    role={feedback.kind === "error" ? "alert" : "status"}
                >
                    {feedback.text}
                </p>
            )}

            {state.extensionsFailure === undefined ? null : (
                <p className="error" role="alert">
                    {state.extensionsFailure.message}
                </p>
            )}

            {failedExtensions.length === 0 ? null : (
                <div className="extensions-banner-failed" role="alert">
                    <strong>
                        {failedExtensions.length}{" "}
                        {failedExtensions.length === 1
                            ? "extension needs attention"
                            : "extensions need attention"}
                    </strong>
                    <ul>
                        {failedExtensions.map((record) => (
                            <li key={record.id}>
                                <span>
                                    <code>{record.id}</code>:{" "}
                                    {record.failure?.message ?? "Runtime faulted."}
                                </span>
                                <button
                                    disabled={disabled || busyId !== undefined}
                                    onClick={() =>
                                        void runMutation(
                                            `reload:${record.id}`,
                                            () =>
                                                domains.extension.reload(
                                                    record.id,
                                                ),
                                            `Reloaded extension "${record.id}".`,
                                        )
                                    }
                                    type="button"
                                >
                                    {busyId === `reload:${record.id}`
                                        ? "Reloading…"
                                        : "Reload"}
                                </button>
                            </li>
                        ))}
                    </ul>
                </div>
            )}

            <section className="extensions-section">
                <h2>Installed Extensions</h2>
                {optionalInstalled.length === 0 ? (
                    <p className="empty">
                        {normalizedQuery.length > 0
                            ? "No installed extensions match this filter."
                            : "No optional extensions installed yet. Install one from Official Extensions below."}
                    </p>
                ) : (
                    <div className="extensions-grid">
                        {optionalInstalled.map((record) => (
                            <InstalledExtensionCard
                                busyId={busyId}
                                disabled={disabled}
                                key={record.id}
                                navigate={navigate}
                                onDisable={() =>
                                    void runMutation(
                                        `disable:${record.id}`,
                                        () =>
                                            domains.extension.disable(record.id),
                                        `Disabled extension "${record.id}".`,
                                    )
                                }
                                onEnable={() =>
                                    void runMutation(
                                        `enable:${record.id}`,
                                        () => domains.extension.enable(record.id),
                                        `Enabled extension "${record.id}".`,
                                    )
                                }
                                onReload={() =>
                                    void runMutation(
                                        `reload:${record.id}`,
                                        () => domains.extension.reload(record.id),
                                        `Reloaded extension "${record.id}".`,
                                    )
                                }
                                onRequestRemove={(purge) =>
                                    setPendingRemoval({
                                        extensionId: record.id,
                                        name:
                                            record.name ??
                                            findOfficialExtensionById(record.id)
                                                ?.name ??
                                            record.id,
                                        purge,
                                    })
                                }
                                record={record}
                                webApps={state.webApplications.filter(
                                    (app) => app.extensionId === record.id,
                                )}
                                webPages={state.webPages.filter(
                                    (page) => page.extensionId === record.id,
                                )}
                            />
                        ))}
                    </div>
                )}
            </section>

            <section className="extensions-section">
                <h2>Official Extensions</h2>
                {availableOfficial.length === 0 ? (
                    <p className="empty">
                        {normalizedQuery.length > 0
                            ? "No available official extensions match this filter."
                            : "All official extensions are already installed."}
                    </p>
                ) : (
                    <div className="extensions-grid">
                        {availableOfficial.map((entry) => (
                            <article
                                className="extension-card"
                                data-extension-catalog={entry.id}
                                key={entry.id}
                            >
                                <div className="extension-card-head">
                                    <div>
                                        <h3>{entry.name}</h3>
                                        <span className="extension-card-id">
                                            {entry.id}
                                        </span>
                                    </div>
                                    <span className="extension-pill available">
                                        Available
                                    </span>
                                </div>
                                <p className="extension-card-desc">
                                    {entry.description}
                                </p>
                                <div className="extension-card-meta">
                                    <span>Category: {entry.category}</span>
                                    <span>
                                        Surfaces: {entry.surfaces.join(", ")}
                                    </span>
                                    <span>
                                        Runtime:{" "}
                                        {entry.runtime.kind === "release-tarball"
                                            ? "auto (release tarball)"
                                            : entry.runtime.kind === "on-demand"
                                              ? "on-demand"
                                              : "none"}
                                    </span>
                                </div>
                                {entry.runtime.kind === "on-demand" ? (
                                    <p className="hint">
                                        After install, run{" "}
                                        <code>
                                            {entry.runtime.prepareCommand}
                                        </code>{" "}
                                        to pull Chromium on demand.
                                    </p>
                                ) : null}
                                <div className="extension-card-actions">
                                    <button
                                        className="primary"
                                        disabled={
                                            disabled || busyId !== undefined
                                        }
                                        onClick={() =>
                                            void runMutation(
                                                `install:${entry.id}`,
                                                () =>
                                                    domains.extension.installFromCatalog(
                                                        entry.id as OfficialExtensionId,
                                                    ),
                                                (result) => {
                                                    const runtime =
                                                        result.runtimeInstall;
                                                    if (
                                                        runtime?.status ===
                                                        "skipped"
                                                    ) {
                                                        return {
                                                            kind: "error",
                                                            text: `Installed "${entry.id}", but runtime install was skipped (${runtime.reason ?? "unknown error"}). ${runtime.hint ?? ""}`.trim(),
                                                        };
                                                    }
                                                    if (
                                                        runtime?.status ===
                                                        "on-demand"
                                                    ) {
                                                        return {
                                                            kind: "notice",
                                                            text: `Installed official extension "${entry.id}". ${runtime.hint ?? ""}`.trim(),
                                                        };
                                                    }
                                                    if (
                                                        runtime?.status ===
                                                        "installed"
                                                    ) {
                                                        return {
                                                            kind: "notice",
                                                            text: `Installed official extension "${entry.id}" and its runtime.`,
                                                        };
                                                    }
                                                    return {
                                                        kind: "notice",
                                                        text: `Installed official extension "${entry.id}".`,
                                                    };
                                                },
                                            )
                                        }
                                        type="button"
                                    >
                                        {busyId === `install:${entry.id}`
                                            ? "Installing…"
                                            : "Install"}
                                    </button>
                                </div>
                            </article>
                        ))}
                    </div>
                )}
            </section>

            <section className="extensions-section">
                <div className="extensions-section-toggle">
                    <h2>Built-in Extensions ({builtinInstalled.length})</h2>
                    <button
                        aria-expanded={builtinExpanded}
                        onClick={() => setShowBuiltin((value) => !value)}
                        type="button"
                    >
                        {builtinExpanded ? "Hide built-ins" : "Show built-ins"}
                    </button>
                </div>
                {!builtinExpanded ? null : builtinInstalled.length === 0 ? (
                    <p className="empty">No built-in extensions match.</p>
                ) : (
                    <div className="extensions-grid">
                        {builtinInstalled.map((record) => (
                            <InstalledExtensionCard
                                builtin
                                busyId={busyId}
                                disabled={disabled}
                                key={record.id}
                                navigate={navigate}
                                onDisable={() =>
                                    void runMutation(
                                        `disable:${record.id}`,
                                        () =>
                                            domains.extension.disable(record.id),
                                        `Disabled extension "${record.id}".`,
                                    )
                                }
                                onEnable={() =>
                                    void runMutation(
                                        `enable:${record.id}`,
                                        () => domains.extension.enable(record.id),
                                        `Enabled extension "${record.id}".`,
                                    )
                                }
                                onReload={() =>
                                    void runMutation(
                                        `reload:${record.id}`,
                                        () => domains.extension.reload(record.id),
                                        `Reloaded extension "${record.id}".`,
                                    )
                                }
                                record={record}
                                webApps={state.webApplications.filter(
                                    (app) => app.extensionId === record.id,
                                )}
                                webPages={state.webPages.filter(
                                    (page) => page.extensionId === record.id,
                                )}
                            />
                        ))}
                    </div>
                )}
            </section>

            {pendingRemoval === undefined ? null : (
                <ConfirmationDialog
                    actionLabel={
                        pendingRemoval.purge ? "Remove & Purge" : "Remove"
                    }
                    busy={busyId === `remove:${pendingRemoval.extensionId}`}
                    busyLabel={
                        pendingRemoval.purge ? "Purging…" : "Removing…"
                    }
                    description={
                        pendingRemoval.purge
                            ? `Remove "${pendingRemoval.name}" (${pendingRemoval.extensionId}) and permanently delete its databases, cached runtimes, and extension:${pendingRemoval.extensionId} secrets?`
                            : `Remove "${pendingRemoval.name}" (${pendingRemoval.extensionId})? Stored extension data and secrets will be preserved.`
                    }
                    onCancel={() => setPendingRemoval(undefined)}
                    onConfirm={() => {
                        const target = pendingRemoval;
                        void runMutation(
                            `remove:${target.extensionId}`,
                            () =>
                                domains.extension.remove(
                                    target.extensionId,
                                    target.purge,
                                ),
                            target.purge
                                ? `Removed "${target.extensionId}" and purged stored data.`
                                : `Removed "${target.extensionId}".`,
                        );
                    }}
                    variant="destructive"
                />
            )}
        </section>
    );
}

function InstalledExtensionCard({
    builtin = false,
    busyId,
    disabled,
    navigate,
    onDisable,
    onEnable,
    onReload,
    onRequestRemove,
    record,
    webApps,
    webPages,
}: {
    builtin?: boolean;
    busyId?: string;
    disabled: boolean;
    navigate(route: WebRoute): void;
    onDisable(): void;
    onEnable(): void;
    onReload(): void;
    onRequestRemove?(purge: boolean): void;
    record: ExtensionPublicRuntimeRecord;
    webApps: readonly { id: string; title: string }[];
    webPages: readonly { id: string; title: string }[];
}) {
    const catalog = findOfficialExtensionById(record.id);
    const status = statusPresentation(record);
    const isBusy = busyId !== undefined;

    return (
        <article
            className="extension-card"
            data-extension-id={record.id}
            data-extension-kind={builtin ? "builtin" : "optional"}
        >
            <div className="extension-card-head">
                <div>
                    <h3>{record.name ?? catalog?.name ?? record.id}</h3>
                    <span className="extension-card-id">
                        {record.id}
                        {record.version ? ` · v${record.version}` : ""}
                    </span>
                </div>
                <span className={`extension-pill ${status.tone}`}>
                    {status.label}
                </span>
            </div>

            {catalog?.description === undefined ? null : (
                <p className="extension-card-desc">{catalog.description}</p>
            )}

            <div className="extension-card-meta">
                <span>Type: {builtin ? "built-in" : "optional"}</span>
                {record.selectedGeneration === undefined ? null : (
                    <span>Gen: {record.selectedGeneration.slice(0, 12)}</span>
                )}
                {catalog?.runtime.kind === "on-demand" ? (
                    <span>
                        Runtime: <code>{catalog.runtime.prepareCommand}</code>
                    </span>
                ) : null}
            </div>

            {record.failure === undefined ? null : (
                <p className="error" role="alert">
                    {record.failure.message}
                </p>
            )}

            <div className="extension-card-actions">
                {webPages.map((page) => (
                    <button
                        disabled={disabled}
                        key={`page:${page.id}`}
                        onClick={() =>
                            navigate({ id: page.id, page: "extension" })
                        }
                        type="button"
                    >
                        Open {page.title}
                    </button>
                ))}
                {webApps.map((app) => (
                    <a
                        className="md-tonal-link"
                        href={extensionApplicationHref(app.id)}
                        key={`app:${app.id}`}
                        rel="noreferrer"
                        target="_blank"
                    >
                        Open {app.title} Web UI
                    </a>
                ))}

                {record.enabled ? (
                    <>
                        <button
                            disabled={disabled || isBusy}
                            onClick={onReload}
                            type="button"
                        >
                            {busyId === `reload:${record.id}`
                                ? "Reloading…"
                                : "Reload"}
                        </button>
                        {record.id === "comment" ? null : (
                            <button
                                disabled={disabled || isBusy}
                                onClick={onDisable}
                                type="button"
                            >
                                {busyId === `disable:${record.id}`
                                    ? "Disabling…"
                                    : "Disable"}
                            </button>
                        )}
                    </>
                ) : (
                    <button
                        className="primary"
                        disabled={disabled || isBusy}
                        onClick={onEnable}
                        type="button"
                    >
                        {busyId === `enable:${record.id}`
                            ? "Enabling…"
                            : "Enable"}
                    </button>
                )}

                {builtin || onRequestRemove === undefined ? null : (
                    <>
                        <button
                            className="danger"
                            disabled={disabled || isBusy}
                            onClick={() => onRequestRemove(false)}
                            type="button"
                        >
                            Remove
                        </button>
                        <button
                            className="danger"
                            disabled={disabled || isBusy}
                            onClick={() => onRequestRemove(true)}
                            type="button"
                        >
                            Purge
                        </button>
                    </>
                )}
            </div>
        </article>
    );
}

function statusPresentation(record: ExtensionPublicRuntimeRecord): {
    label: string;
    tone: "active" | "disabled" | "failed" | "ready";
} {
    if (record.failure !== undefined || record.state === "failed") {
        return { label: "Failed", tone: "failed" };
    }
    if (!record.enabled) {
        return { label: "Disabled", tone: "disabled" };
    }
    if (record.state === "installed") {
        return { label: "Ready (lazy)", tone: "ready" };
    }
    return { label: "Active", tone: "active" };
}

function matchesInstalledQuery(
    record: ExtensionPublicRuntimeRecord,
    query: string,
): boolean {
    if (!query) return true;
    const catalog = findOfficialExtensionById(record.id);
    return [
        record.id,
        record.name ?? "",
        catalog?.name ?? "",
        catalog?.description ?? "",
        record.state,
        record.failure?.message ?? "",
    ]
        .join(" ")
        .toLowerCase()
        .includes(query);
}

function matchesCatalogQuery(
    entry: OfficialExtensionCatalogEntry,
    query: string,
): boolean {
    if (!query) return true;
    return [entry.id, entry.name, entry.category, entry.description]
        .join(" ")
        .toLowerCase()
        .includes(query);
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
