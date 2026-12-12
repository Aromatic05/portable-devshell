import { useEffect, useRef, useState } from "react";

import type {
    ArtifactShareResult,
    ArtifactTransferRecord,
    ConfigView,
    InstanceListEntry,
    OperationalOverviewWorker,
} from "@portable-devshell/shared";
import { isArtifactTransferTerminal } from "@portable-devshell/shared";

import { formatBytes, formatDuration } from "../Presentation.js";
import { ConfirmationDialog } from "../component/Confirm.js";
import { ChevronRightIcon, PageIcon } from "../component/Icons.js";
import type { WebStore } from "../../state/Store.js";
import { webRouteHref, type WebRoute } from "../../app/Route.js";
import { useDomainSnapshot, useWebDomains } from "../../app/domain/Context.js";
import { Config } from "./Config.js";
import { Connections } from "./Connections.js";
import { InstanceCreate } from "./InstancesCreate.js";
import { ConnectDevicePanel } from "../component/ConnectDevicePanel.js";
import { useNow } from "../Clock.js";
import { confirmLeave } from "../../app/UnsavedChanges.js";
import { copyToClipboard } from "../../app/Clipboard.js";

type InstanceView = "config" | "connections" | "overview";

export function Instances({
    disabled = false,
    navigate,
    route,
    store,
}: {
    disabled?: boolean;
    navigate(route: WebRoute): boolean | void;
    route: Extract<WebRoute, { page: "instances" }>;
    store: WebStore;
}) {
    const state = store.state;
    const domains = useWebDomains();
    const instances = useDomainSnapshot(domains.instances);
    const server = useDomainSnapshot(domains.server);
    const overviewState = useDomainSnapshot(domains.overview);
    const liveSnapshots = new Map<string, InstanceListEntry["snapshot"]>(
        (overviewState.overview?.instances ?? []).map(({ name, snapshot }) => [
            name,
            snapshot,
        ]),
    );
    const config = useDomainSnapshot(domains.config);
    const artifact = useDomainSnapshot(domains.artifact);
    const selected = route.instance;
    const view = route.view ?? "overview";
    const [confirmation, setConfirmation] = useState<{
        action: "Delete" | "Disable" | "Restart" | "Stop";
        instance: string;
    }>();
    const [confirmationFailure, setConfirmationFailure] = useState<string>();
    const [creating, setCreating] = useState(false);
    const [connectingDevice, setConnectingDevice] = useState(false);
    const [createNotice, setCreateNotice] = useState<string>();
    const [copiedNotice, setCopiedNotice] = useState(false);
    const [artifactConfirmation, setArtifactConfirmation] = useState<
        { kind: "share"; id: string } | { kind: "transfer"; id: string }
    >();
    const [artifactFailure, setArtifactFailure] = useState<string>();
    const configuredEntry = instances.instances.find(({ name }) => name === selected);
    const entry = configuredEntry === undefined
        ? undefined
        : {
              ...configuredEntry,
              snapshot: liveSnapshots.get(configuredEntry.name) ?? configuredEntry.snapshot,
          };
    const selectedWorker = overviewState.overview?.instances.find(
        ({ name }) => name === entry?.name,
    )?.worker;
    const operation = confirmationOperation(confirmation);
    const interactive = server.status === "online" && !disabled;
    const selfManaged =
        entry?.snapshot.reverse?.managementMode === "selfManaged";
    const enabled =
        entry === undefined
            ? undefined
            : readInstanceEnabled(config.view, entry.name);
    const artifactActivity =
        entry === undefined
            ? undefined
            : projectArtifactActivity(
                  entry.name,
                  artifact.shares,
                  artifact.transfers,
              );

    return (
        <section className="instances-view">
            <div className="instances-heading">
                <h2>Instances</h2>
                <div className="actions">
                    <button
                        disabled={!interactive || connectingDevice}
                        onClick={() => {
                            if (creating && !confirmLeave()) return;
                            setCreating(false);
                            setConnectingDevice((open) => !open);
                        }}
                        title="Generate a one-time invite link or command to enroll a remote device"
                        type="button"
                    >
                        Connect a device
                    </button>
                    <button
                        className="primary"
                        disabled={!interactive || creating || connectingDevice}
                        onClick={() => {
                            if (route.instance === undefined) {
                                if (!confirmLeave()) return;
                            } else if (navigate({ page: "instances" }) === false) return;
                            setCreating(true);
                            setCreateNotice(undefined);
                            setCopiedNotice(false);
                        }}
                        title="Configure a local, SSH, or manual reverse instance"
                        type="button"
                    >
                        New instance
                    </button>
                </div>
            </div>
            {connectingDevice ? (
                <ConnectDevicePanel
                    disabled={!interactive}
                    onClose={() => setConnectingDevice(false)}
                    store={store}
                />
            ) : null}
            {createNotice === undefined ? null : (
                createNotice.includes("\n") || createNotice.includes("devshell-worker") ? (
                    <div className="card notice" role="status">
                        <div className="instances-heading">
                            <strong>Instance enrollment</strong>
                            <div className="actions">
                                <button
                                    onClick={() => {
                                        const firstLine = createNotice.split("\n", 1)[0] ?? createNotice;
                                        void copyToClipboard(firstLine).then((ok) => {
                                            if (ok) setCopiedNotice(true);
                                        });
                                    }}
                                    type="button"
                                >
                                    {copiedNotice ? "Copied" : "Copy command"}
                                </button>
                                <button
                                    onClick={() => {
                                        setCreateNotice(undefined);
                                        setCopiedNotice(false);
                                    }}
                                    type="button"
                                >
                                    Dismiss
                                </button>
                            </div>
                        </div>
                        <pre><code>{createNotice}</code></pre>
                    </div>
                ) : (
                    <p className="notice" role="status">
                        {createNotice}
                    </p>
                )
            )}
            {creating ? (
                <InstanceCreate
                    disabled={!interactive}
                    onCancel={() => { if (confirmLeave()) setCreating(false); }}
                    onCreated={(enrollment) => {
                        setCreating(false);
                        setCreateNotice(
                            enrollment ?? "Instance created successfully.",
                        );
                    }}
                    store={store}
                />
            ) : (
                <>
                    {instances.instances.length === 0 ? (
                        <p className="empty">No instances are available.</p>
                    ) : (
                        <div
                            className={`instances${entry === undefined ? "" : " has-selection"}`}
                        >
                            {instances.instances.map((item) => (
                                <article
                                    className={`instance card${selected === item.name ? " selected" : ""}`}
                                    key={item.name}
                                >
                                    <div className="instance-card-row">
                                        <a
                                            aria-current={
                                                selected === item.name
                                                    ? "page"
                                                    : undefined
                                            }
                                            className="stretched-link"
                                            href={webRouteHref({
                                                page: "instances",
                                                instance: item.name,
                                            })}
                                            onClick={(event) => {
                                                event.preventDefault();
                                                navigate({
                                                    page: "instances",
                                                    instance: item.name,
                                                });
                                            }}
                                        >
                                            {item.name}
                                        </a>
                                        <ChevronRightIcon size={16} />
                                    </div>
                                    <span>
                                        {(liveSnapshots.get(item.name) ?? item.snapshot).status} ·{" "}
                                        {(liveSnapshots.get(item.name) ?? item.snapshot).connectionState}
                                    </span>
                                    <WorkerSummary
                                        worker={
                                            overviewState.overview?.instances.find(
                                                ({ name }) =>
                                                    name === item.name,
                                            )?.worker
                                        }
                                    />
                                </article>
                            ))}
                        </div>
                    )}
                    {instances.instances.length === 0 ? (
                        <Connections disabled={disabled} store={store} />
                    ) : null}
                    {entry === undefined ? null : (
                        <InstanceDetail
                            artifactActivity={artifactActivity}
                            artifactFailure={artifactFailure}
                            disabled={disabled}
                            enabled={enabled}
                            entry={entry}
                            interactive={interactive}
                            key={entry.name}
                            navigate={navigate}
                            onArtifactConfirm={(next) => {
                                setArtifactFailure(undefined);
                                setArtifactConfirmation(next);
                            }}
                            onArtifactFailure={setArtifactFailure}
                            onConfirm={(action) => {
                                setConfirmationFailure(undefined);
                                setConfirmation({
                                    action,
                                    instance: entry.name,
                                });
                            }}
                            selfManaged={selfManaged}
                            store={store}
                            view={view}
                            worker={selectedWorker}
                        />
                    )}
                </>
            )}
            {confirmation === undefined ? null : (
                <ConfirmationDialog
                    actionLabel={confirmation.action}
                    busy={
                        operation !== undefined &&
                        state.operations[operation] !== undefined
                    }
                    description={`${confirmation.action} ${confirmation.instance}?`}
                    disabled={!interactive}
                    error={confirmationFailure}
                    variant={
                        confirmation.action === "Restart"
                            ? "default"
                            : "destructive"
                    }
                    onCancel={() => {
                        setConfirmationFailure(undefined);
                        setConfirmation(undefined);
                    }}
                    onConfirm={() => {
                        setConfirmationFailure(undefined);
                        const request =
                            confirmation.action === "Stop"
                                ? store.stop(confirmation.instance)
                                : confirmation.action === "Restart"
                                  ? store.restart(confirmation.instance)
                                  : confirmation.action === "Disable"
                                    ? store.setInstanceEnabled(
                                          confirmation.instance,
                                          false,
                                      )
                                    : store.deleteInstance(
                                          confirmation.instance,
                                      );
                        void request.then((succeeded) => {
                            if (succeeded) {
                                if (confirmation.action === "Delete")
                                    navigate({ page: "instances" });
                                setConfirmation(undefined);
                            } else {
                                setConfirmationFailure(
                                    store.state.error ??
                                        `${confirmation.instance} action failed.`,
                                );
                            }
                        });
                    }}
                />
            )}
            {artifactConfirmation === undefined ? null : (
                <ConfirmationDialog
                    actionLabel={
                        artifactConfirmation.kind === "share"
                            ? "Revoke"
                            : "Cancel transfer"
                    }
                    busyLabel={
                        artifactConfirmation.kind === "share"
                            ? "Revoking…"
                            : "Cancelling transfer…"
                    }
                    busy={
                        state.operations[
                            artifactConfirmation.kind === "share"
                                ? `artifact:revoke:${artifactConfirmation.id}`
                                : `artifact:cancel:${artifactConfirmation.id}`
                        ] !== undefined
                    }
                    description={
                        artifactConfirmation.kind === "share"
                            ? `Revoke artifact share ${shortId(artifactConfirmation.id)}? Existing download links will stop working.`
                            : `Cancel artifact transfer ${shortId(artifactConfirmation.id)}?`
                    }
                    disabled={!interactive}
                    error={artifactFailure}
                    variant="destructive"
                    onCancel={() => {
                        setArtifactFailure(undefined);
                        setArtifactConfirmation(undefined);
                    }}
                    onConfirm={() => {
                        const current = artifactConfirmation;
                        setArtifactFailure(undefined);
                        const request =
                            current.kind === "share"
                                ? store.revokeArtifactShare(current.id)
                                : store.cancelArtifactTransfer(current.id);
                        void request.then((succeeded) => {
                            if (succeeded) {
                                setArtifactConfirmation(undefined);
                            } else {
                                setArtifactFailure(
                                    store.state.error ??
                                        `Artifact ${current.kind === "share" ? "share" : "transfer"} action failed.`,
                                );
                            }
                        });
                    }}
                />
            )}
        </section>
    );
}

function InstanceDetail({
    artifactActivity,
    artifactFailure,
    enabled,
    entry,
    interactive,
    navigate,
    onArtifactConfirm,
    onArtifactFailure,
    onConfirm,
    selfManaged,
    store,
    view,
    worker,
}: {
    artifactActivity: ArtifactActivityProjection | undefined;
    artifactFailure: string | undefined;
    disabled: boolean;
    enabled: boolean | undefined;
    entry: InstanceListEntry;
    interactive: boolean;
    navigate(route: WebRoute): void;
    onArtifactConfirm(
        next: { kind: "share"; id: string } | { kind: "transfer"; id: string },
    ): void;
    onArtifactFailure(failure: string | undefined): void;
    onConfirm(action: "Delete" | "Disable" | "Restart" | "Stop"): void;
    selfManaged: boolean;
    store: WebStore;
    view: InstanceView;
    worker: OperationalOverviewWorker | undefined;
}) {
    const domains = useWebDomains();
    const runtime = useDomainSnapshot(domains.runtime(entry.name));
    const refreshGeneration = useRef(0);
    const [detailFailure, setDetailFailure] = useState<string>();
    const [refreshingInstance, setRefreshingInstance] = useState<string>();
    const [lifecycleFailure, setLifecycleFailure] = useState<string>();
    const state = store.state;
    const snapshot = runtime.snapshot ?? entry.snapshot;
    const lifecycleAction = selfManaged
        ? undefined
        : snapshot.status === "stopped"
          ? "Start"
          : "Stop";

    useEffect(() => {
        const generation = ++refreshGeneration.current;
        setDetailFailure(undefined);
        setLifecycleFailure(undefined);
        setRefreshingInstance(entry.name);
        void domains
            .runtime(entry.name)
            .load()
            .catch((error: unknown) => {
                if (refreshGeneration.current === generation)
                    setDetailFailure(
                        error instanceof Error
                            ? error.message
                            : "Instance details could not be refreshed.",
                    );
            })
            .finally(() => {
                if (refreshGeneration.current === generation)
                    setRefreshingInstance((current) =>
                        current === entry.name ? undefined : current,
                    );
            });
        return () => {
            refreshGeneration.current += 1;
        };
    }, [entry.name, store]);

    return (
        <article className="detail">
            <button
                className="back"
                onClick={() => {
                    navigate({ page: "instances" });
                }}
            >
                Back to instances
            </button>
            <div className="instance-detail-header">
                <h3>{entry.name}</h3>
                <div className="instance-quick-links">
                    <a
                        className="md-tonal-link"
                        href={webRouteHref({
                            instance: entry.name,
                            page: "terminal",
                            tab: "sessions",
                        })}
                        onClick={(event) => {
                            event.preventDefault();
                            navigate({
                                instance: entry.name,
                                page: "terminal",
                                tab: "sessions",
                            });
                        }}
                    >
                        <PageIcon page="terminal" size={14} />
                        <span>Terminal</span>
                    </a>
                    <a
                        className="md-tonal-link"
                        href={webRouteHref({
                            page: "audit",
                            scope: { instance: entry.name, kind: "instance" },
                            view: "timeline",
                        })}
                        onClick={(event) => {
                            event.preventDefault();
                            navigate({
                                page: "audit",
                                scope: {
                                    instance: entry.name,
                                    kind: "instance",
                                },
                                view: "timeline",
                            });
                        }}
                    >
                        <PageIcon page="audit" size={14} />
                        <span>Audit</span>
                    </a>
                </div>
            </div>
            <nav aria-label="Instance sections" className="instance-section-nav">
                <a
                    aria-current={view === "overview" ? "page" : undefined}
                    className={view === "overview" ? "selected" : ""}
                    href={webRouteHref({
                        instance: entry.name,
                        page: "instances",
                    })}
                >
                    Overview
                </a>
                <a
                    aria-current={view === "config" ? "page" : undefined}
                    className={view === "config" ? "selected" : ""}
                    href={webRouteHref({
                        instance: entry.name,
                        page: "instances",
                        view: "config",
                    })}
                >
                    Config
                </a>
                <a
                    aria-current={view === "connections" ? "page" : undefined}
                    className={view === "connections" ? "selected" : ""}
                    href={webRouteHref({
                        instance: entry.name,
                        page: "instances",
                        view: "connections",
                    })}
                >
                    Connections
                </a>
            </nav>
            {view === "config" ? (
                <Config
                    disabled={!interactive}
                    instance={entry.name}
                    store={store}
                />
            ) : view === "connections" ? (
                <Connections
                    disabled={!interactive}
                    instance={entry.name}
                    store={store}
                />
            ) : (
                <>
                    {refreshingInstance === entry.name ? (
                        <p className="hint" role="status">
                            Refreshing instance details…
                        </p>
                    ) : null}
                    {detailFailure === undefined ? null : (
                        <p className="error" role="alert">
                            {detailFailure}
                        </p>
                    )}
                    <div className="instance-runtime-panel">
                        <div className="instance-runtime-summary">
                            <p className="instance-runtime-status">
                                Runtime: {snapshot.status}; daemon:{" "}
                                {snapshot.daemonState}
                            </p>
                            {selfManaged ? (
                                <p className="hint">
                                    Self-managed reverse worker (Worker →
                                    Control) ·{" "}
                                    {snapshot.reverse?.enrollmentState ===
                                    "pending"
                                        ? "Not yet enrolled"
                                        : snapshot.reverse?.enrollmentState ===
                                            "revoked"
                                          ? "Token revoked"
                                          : snapshot.ready
                                            ? "Ready"
                                            : snapshot.connectionState ===
                                                    "connecting" ||
                                                snapshot.connectionState ===
                                                    "reconnecting"
                                              ? "Enrolled · Connecting"
                                              : snapshot.reverse
                                                      ?.availability ===
                                                  "online"
                                                ? "Enrolled · Transport connected; not Ready"
                                                : snapshot.reverse
                                                        ?.enrollmentState ===
                                                    "enrolled"
                                                  ? "Enrolled (offline; will reconnect automatically)"
                                                  : "Unknown"}
                                    {snapshot.reverse?.availability ===
                                        "offline" &&
                                    snapshot.reverse?.lastSeenAt !== undefined
                                        ? ` · last seen ${new Date(snapshot.reverse.lastSeenAt).toLocaleString()}`
                                        : ""}
                                    {snapshot.reverse?.transport === undefined
                                        ? ""
                                        : ` · ${snapshot.reverse.transport}`}
                                    {snapshot.reverse?.linkMode === undefined
                                        ? ""
                                        : ` · ${snapshot.reverse.linkMode === "direct" ? "Direct" : snapshot.reverse.linkMode === "p2p" ? "P2P" : "Relay"}${snapshot.reverse.endpointScope === undefined ? "" : ` (${snapshot.reverse.endpointScope})`}`}
                                    {snapshot.reverse?.rttMs === undefined
                                        ? ""
                                        : ` · ${snapshot.reverse.rttMs}ms`}
                                    {
                                        " · Lifecycle is managed on the remote machine."
                                    }
                                </p>
                            ) : null}
                            {selfManaged &&
                            !snapshot.ready &&
                            (snapshot.reverse?.lastErrorMessage ??
                                snapshot.lastErrorMessage ??
                                snapshot.reverse?.lastErrorCode ??
                                snapshot.lastErrorCode) !== undefined ? (
                                <p className="hint">
                                    Last connection error:{" "}
                                    {snapshot.reverse?.lastErrorMessage ??
                                        snapshot.lastErrorMessage ??
                                        snapshot.reverse?.lastErrorCode ??
                                        snapshot.lastErrorCode}
                                </p>
                            ) : null}
                            {selfManaged && snapshot.reverse?.lastProbe !== undefined ? (
                                <details className="hint">
                                    <summary>
                                        Direct probe: {snapshot.reverse.lastProbe.outcome}
                                        {snapshot.reverse.lastProbe.reason === undefined
                                            ? ""
                                            : ` — ${snapshot.reverse.lastProbe.reason}`}
                                    </summary>
                                    {snapshot.reverse.lastProbe.candidates !== undefined &&
                                    snapshot.reverse.lastProbe.candidates.length > 0 ? (
                                        <ul>
                                            {snapshot.reverse.lastProbe.candidates.map((candidate, index) => (
                                                <li key={`${candidate.endpoint}-${index}`}>
                                                    <code>{candidate.endpoint}</code> ({candidate.scope}):{" "}
                                                    {candidate.outcome}
                                                    {candidate.stage === undefined
                                                        ? ""
                                                        : ` [${candidate.stage}]`}
                                                    {candidate.rttMs === undefined
                                                        ? ""
                                                        : ` ${candidate.rttMs}ms`}
                                                    {candidate.error === undefined
                                                        ? ""
                                                        : ` — ${candidate.error}`}
                                                </li>
                                            ))}
                                        </ul>
                                    ) : null}
                                </details>
                            ) : null}
                        </div>
                        <div className="actions">
                            {lifecycleAction === undefined ? null : (
                                <button
                                    className={
                                        lifecycleAction === "Start"
                                            ? "primary"
                                            : "danger"
                                    }
                                    disabled={
                                        !interactive ||
                                        state.operations[
                                            `start:${entry.name}`
                                        ] !== undefined ||
                                        state.operations[
                                            `stop:${entry.name}`
                                        ] !== undefined
                                    }
                                    onClick={() => {
                                        if (lifecycleAction === "Start") {
                                            setLifecycleFailure(undefined);
                                            void store
                                                .start(entry.name)
                                                .then((succeeded) => {
                                                    if (!succeeded)
                                                        setLifecycleFailure(
                                                            store.state.error ??
                                                                `${entry.name} could not be started.`,
                                                        );
                                                });
                                            return;
                                        }
                                        onConfirm("Stop");
                                    }}
                                >
                                    {lifecycleAction === "Start" &&
                                    state.operations[`start:${entry.name}`] !==
                                        undefined
                                        ? "Starting…"
                                        : lifecycleAction}
                                </button>
                            )}
                            {selfManaged ||
                            snapshot.status === "stopped" ? null : (
                                <button
                                    disabled={
                                        !interactive ||
                                        state.operations[
                                            `restart:${entry.name}`
                                        ] !== undefined
                                    }
                                    onClick={() => onConfirm("Restart")}
                                    type="button"
                                >
                                    Restart
                                </button>
                            )}
                            {enabled === undefined ? null : enabled ? (
                                <button
                                    disabled={
                                        !interactive ||
                                        state.operations[
                                            `enabled:${entry.name}`
                                        ] !== undefined
                                    }
                                    onClick={() => onConfirm("Disable")}
                                    type="button"
                                >
                                    Disable
                                </button>
                            ) : (
                                <button
                                    disabled={
                                        !interactive ||
                                        state.operations[
                                            `enabled:${entry.name}`
                                        ] !== undefined
                                    }
                                    onClick={() => {
                                        setLifecycleFailure(undefined);
                                        void store
                                            .setInstanceEnabled(
                                                entry.name,
                                                true,
                                            )
                                            .then((succeeded) => {
                                                if (!succeeded)
                                                    setLifecycleFailure(
                                                        store.state.error ??
                                                            `${entry.name} could not be enabled.`,
                                                    );
                                            });
                                    }}
                                    type="button"
                                >
                                    Enable
                                </button>
                            )}
                            <button
                                disabled={
                                    !interactive ||
                                    refreshingInstance === entry.name
                                }
                                onClick={() => {
                                    const generation =
                                        ++refreshGeneration.current;
                                    setDetailFailure(undefined);
                                    setRefreshingInstance(entry.name);
                                    void domains
                                        .runtime(entry.name)
                                        .load()
                                        .catch((error: unknown) => {
                                            if (
                                                refreshGeneration.current ===
                                                generation
                                            )
                                                setDetailFailure(
                                                    error instanceof Error
                                                        ? error.message
                                                        : "Instance details could not be refreshed.",
                                                );
                                        })
                                        .finally(() => {
                                            if (
                                                refreshGeneration.current ===
                                                generation
                                            )
                                                setRefreshingInstance(
                                                    undefined,
                                                );
                                        });
                                }}
                                type="button"
                            >
                                Refresh
                            </button>
                            <button
                                className="danger"
                                disabled={
                                    !interactive ||
                                    state.operations[`delete:${entry.name}`] !==
                                        undefined
                                }
                                onClick={() => onConfirm("Delete")}
                                type="button"
                            >
                                Delete
                            </button>
                        </div>
                        {lifecycleFailure === undefined ? null : (
                            <p className="error" role="alert">
                                {lifecycleFailure}
                            </p>
                        )}
                    </div>
                    <WorkerDiagnostics worker={worker} />
                    {artifactActivity === undefined ? null : (
                        <ArtifactActivity
                            activity={artifactActivity}
                            disabled={!interactive}
                            failure={artifactFailure}
                            onCancelTransfer={(transferId) =>
                                onArtifactConfirm({
                                    id: transferId,
                                    kind: "transfer",
                                })
                            }
                            onRefresh={() => {
                                onArtifactFailure(undefined);
                                void domains.artifact.refresh().then(() => {
                                    const failure =
                                        domains.artifact.state.failure;
                                    if (failure !== undefined)
                                        onArtifactFailure(failure.message);
                                });
                            }}
                            onRevokeShare={(shareId) =>
                                onArtifactConfirm({
                                    id: shareId,
                                    kind: "share",
                                })
                            }
                            operations={state.operations}
                        />
                    )}
                </>
            )}
        </article>
    );
}

interface ArtifactActivityProjection {
    active: number;
    shares: ArtifactShareResult[];
    totalShares: number;
    totalTransfers: number;
    transfers: ArtifactTransferRecord[];
}

function projectArtifactActivity(
    instance: string,
    shares: readonly ArtifactShareResult[],
    transfers: readonly ArtifactTransferRecord[],
): ArtifactActivityProjection {
    const allShares = shares
        .filter((share) => share.source.instance === instance)
        .sort((left, right) => {
            const leftActive = left.state === "active" ? 0 : 1;
            const rightActive = right.state === "active" ? 0 : 1;
            if (leftActive !== rightActive) {
                return leftActive - rightActive;
            }
            return right.expiresAtMs - left.expiresAtMs;
        });
    const allTransfers = transfers
        .filter(
            (transfer) =>
                transfer.source.instance === instance ||
                transfer.target.instance === instance,
        )
        .sort((left, right) => {
            const leftActive = isArtifactTransferTerminal(left.status) ? 1 : 0;
            const rightActive = isArtifactTransferTerminal(right.status)
                ? 1
                : 0;
            return leftActive - rightActive;
        });
    return {
        active:
            allShares.filter((share) => share.state === "active").length +
            allTransfers.filter(
                (transfer) => !isArtifactTransferTerminal(transfer.status),
            ).length,
        shares: allShares,
        totalShares: allShares.length,
        totalTransfers: allTransfers.length,
        transfers: allTransfers,
    };
}

function ArtifactActivity({
    activity,
    disabled,
    failure,
    onCancelTransfer,
    onRefresh,
    onRevokeShare,
    operations,
}: {
    activity: ArtifactActivityProjection;
    disabled: boolean;
    failure?: string;
    onCancelTransfer(transferId: string): void;
    onRefresh(): void;
    onRevokeShare(shareId: string): void;
    operations: Record<string, "pending">;
}) {
    const now = useNow(1_000);
    const [showAll, setShowAll] = useState(false);
    const [revealedShares, setRevealedShares] = useState<
        Record<string, boolean>
    >({});
    const [copiedShareId, setCopiedShareId] = useState<string | undefined>(
        undefined,
    );
    const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
        undefined,
    );
    useEffect(
        () => () => {
            if (copyTimer.current !== undefined) {
                clearTimeout(copyTimer.current);
            }
        },
        [],
    );
    const visibleShares = showAll
        ? activity.shares
        : activity.shares.slice(0, 3);
    const visibleTransfers = showAll
        ? activity.transfers
        : activity.transfers.slice(0, 5);
    const hasHiddenItems =
        activity.totalShares > 3 || activity.totalTransfers > 5;
    const hasActivity =
        activity.totalShares > 0 ||
        activity.totalTransfers > 0 ||
        failure !== undefined;
    return (
        <section aria-label="Artifact activity" className="artifact-activity">
            <details
                className="instance-disclosure"
                open={hasActivity}
            >
                <summary className="instance-disclosure-summary">
                    <span className="instance-disclosure-title">
                        <h4>Artifact activity</h4>
                        <span className="hint">
                            {hasActivity
                                ? `shares=${activity.totalShares} · transfers=${activity.totalTransfers} · active=${activity.active}`
                                : "No active transfers"}
                        </span>
                    </span>
                </summary>
                <div className="instance-disclosure-body">
                    <div className="artifact-activity-toolbar">
                        <span className="hint">
                            shares={activity.totalShares} · transfers=
                            {activity.totalTransfers} · active=
                            {activity.active}
                        </span>
                        {hasHiddenItems ? (
                            <button
                                onClick={() => setShowAll((open) => !open)}
                                type="button"
                            >
                                {showAll
                                    ? "Show recent"
                                    : `Show all (${activity.totalShares + activity.totalTransfers})`}
                            </button>
                        ) : null}
                        <button
                            disabled={disabled}
                            onClick={onRefresh}
                            type="button"
                        >
                            Refresh artifacts
                        </button>
                    </div>
                    {failure === undefined ? null : (
                        <p className="error" role="alert">
                            {failure}
                        </p>
                    )}
                    {activity.totalShares === 0 &&
                    activity.totalTransfers === 0 ? (
                        <p className="empty">
                            No active or recent artifact activity.
                        </p>
                    ) : null}
                    {visibleShares.map((share) => {
                        const remainingSeconds = Math.max(
                            0,
                            Math.ceil((share.expiresAtMs - now) / 1000),
                        );
                        const activeShare = share.state === "active";
                        const hasUrl =
                            activeShare && share.expiresAtMs > now &&
                            (share.maxDownloads === undefined || (share.downloadCount ?? 0) < share.maxDownloads) &&
                            typeof share.url === "string" &&
                            share.url.length > 0 && share.url !== "[redacted]";
                        const revealed =
                            hasUrl && revealedShares[share.shareId] === true;
                        const downloadSummary =
                            share.maxDownloads !== undefined
                                ? ` · downloads ${share.downloadCount ?? 0}/${share.maxDownloads} · remaining ${Math.max(0, share.maxDownloads - (share.downloadCount ?? 0))}`
                                : ` · downloads ${share.downloadCount ?? 0} · remaining unlimited`;
                        return (
                            <article
                                className="artifact-row"
                                key={share.shareId}
                            >
                                <div>
                                    <strong>
                                        Share {shortId(share.shareId)} ·{" "}
                                        {share.downloadName}
                                    </strong>
                                    <span>
                                        {share.state} ·{" "}
                                        {formatBytes(share.bytes)} · expires{" "}
                                        {formatDuration(remainingSeconds)}
                                        {downloadSummary}
                                    </span>
                                    <span>
                                        {artifactSourceLabel(share.source)}
                                    </span>
                                    {revealed ? (
                                        <span className="artifact-share-url">
                                            <code>{share.url}</code>{" "}
                                            <a
                                                href={share.url}
                                                rel="noopener noreferrer"
                                                target="_blank"
                                            >
                                                Open download
                                            </a>
                                        </span>
                                    ) : null}
                                </div>
                                {activeShare ? (
                                    <div className="actions">
                                        {hasUrl ? (
                                            <>
                                                <button
                                                    aria-expanded={revealed}
                                                    onClick={() =>
                                                        setRevealedShares(
                                                            (current) => ({
                                                                ...current,
                                                                [share.shareId]:
                                                                    !revealed,
                                                            }),
                                                        )
                                                    }
                                                    type="button"
                                                >
                                                    {revealed
                                                        ? "Hide link"
                                                        : "Reveal link"}
                                                </button>
                                                <button
                                                    onClick={() => {
                                                        const clip =
                                                            globalThis.navigator
                                                                ?.clipboard;
                                                        if (
                                                            clip?.writeText ===
                                                            undefined
                                                        ) {
                                                            setRevealedShares(
                                                                (current) => ({
                                                                    ...current,
                                                                    [share.shareId]:
                                                                        true,
                                                                }),
                                                            );
                                                            return;
                                                        }
                                                        void clip
                                                            .writeText(
                                                                share.url,
                                                            )
                                                            .then(
                                                                () => {
                                                                    setCopiedShareId(
                                                                        share.shareId,
                                                                    );
                                                                    if (
                                                                        copyTimer.current !==
                                                                        undefined
                                                                    ) {
                                                                        clearTimeout(
                                                                            copyTimer.current,
                                                                        );
                                                                    }
                                                                    copyTimer.current =
                                                                        setTimeout(
                                                                            () =>
                                                                                setCopiedShareId(
                                                                                    undefined,
                                                                                ),
                                                                            2_000,
                                                                        );
                                                                },
                                                                () => {
                                                                    setRevealedShares(
                                                                        (
                                                                            current,
                                                                        ) => ({
                                                                            ...current,
                                                                            [share.shareId]:
                                                                                true,
                                                                        }),
                                                                    );
                                                                },
                                                            );
                                                    }}
                                                    type="button"
                                                >
                                                    {copiedShareId ===
                                                    share.shareId
                                                        ? "Copied"
                                                        : "Copy link"}
                                                </button>
                                            </>
                                        ) : null}
                                        <button
                                            className="danger"
                                            disabled={
                                                disabled ||
                                                operations[
                                                    `artifact:revoke:${share.shareId}`
                                                ] !== undefined
                                            }
                                            onClick={() =>
                                                onRevokeShare(share.shareId)
                                            }
                                            type="button"
                                        >
                                            Revoke share
                                        </button>
                                    </div>
                                ) : null}
                            </article>
                        );
                    })}
                    {visibleTransfers.map((transfer) => {
                        const progress =
                            transfer.totalBytes === undefined
                                ? formatBytes(transfer.transferredBytes)
                                : `${formatBytes(transfer.transferredBytes)} / ${formatBytes(transfer.totalBytes)}`;
                        const cancellable =
                            !isArtifactTransferTerminal(transfer.status) &&
                            transfer.status !== "cancelling";
                        return (
                            <article
                                className="artifact-row"
                                key={transfer.transferId}
                            >
                                <div>
                                    <strong>
                                        Transfer {shortId(transfer.transferId)}{" "}
                                        · {transfer.status}
                                    </strong>
                                    <span>{progress}</span>
                                    <span>
                                        {artifactSourceLabel(transfer.source)}{" "}
                                        → {artifactTargetLabel(transfer.target)}
                                    </span>
                                    {transfer.failure === undefined ? null : (
                                        <span className="error">
                                            {transfer.failure.code}:{" "}
                                            {transfer.failure.message}
                                        </span>
                                    )}
                                </div>
                                {cancellable ? (
                                    <button
                                        className="danger"
                                        disabled={
                                            disabled ||
                                            operations[
                                                `artifact:cancel:${transfer.transferId}`
                                            ] !== undefined
                                        }
                                        onClick={() =>
                                            onCancelTransfer(
                                                transfer.transferId,
                                            )
                                        }
                                        type="button"
                                    >
                                        Cancel transfer
                                    </button>
                                ) : null}
                            </article>
                        );
                    })}
                </div>
            </details>
        </section>
    );
}

function artifactSourceLabel(source: ArtifactShareResult["source"]): string {
    if (source.handle !== undefined)
        return `${source.instance} · handle=${shortId(source.handle)}`;
    return `${source.instance} · workspace=${source.workspace ?? "-"} · path=${source.path ?? "-"}`;
}

function artifactTargetLabel(target: ArtifactTransferRecord["target"]): string {
    return `${target.instance} · workspace=${target.workspace ?? "-"} · path=${target.path}`;
}

function shortId(value: string): string {
    return value.length <= 8 ? value : value.slice(0, 8);
}

function confirmationOperation(
    confirmation:
        | {
              action: "Delete" | "Disable" | "Restart" | "Stop";
              instance: string;
          }
        | undefined,
): string | undefined {
    if (confirmation === undefined) return undefined;
    if (confirmation.action === "Disable")
        return `enabled:${confirmation.instance}`;
    return `${confirmation.action.toLowerCase()}:${confirmation.instance}`;
}

function readInstanceEnabled(
    configView: ConfigView | undefined,
    instance: string,
): boolean | undefined {
    const instances = configView?.instances;
    if (!Array.isArray(instances)) return undefined;
    for (const value of instances) {
        if (value.name === instance && typeof value.enabled === "boolean")
            return value.enabled;
    }
    return undefined;
}

export interface WorkerPresentation {
    capabilities: Array<{ label: string; value: string }>;
    distribution: string;
    packageManager: string;
    platform: string;
    protocol: string;
    shell: string;
    version: string;
}

export function presentWorker(
    worker: OperationalOverviewWorker | undefined,
): WorkerPresentation | undefined {
    if (worker === undefined) return undefined;
    const distribution = worker.platform.distribution;
    const shell = worker.platform.shell;
    return {
        capabilities: [
            {
                label: "Tools",
                value: worker.capabilities.tools ? "available" : "unavailable",
            },
            {
                label: "Streaming",
                value: worker.capabilities.streaming
                    ? "available"
                    : "unavailable",
            },
            {
                label: "Cancel",
                value: worker.capabilities.cancel ? "available" : "unavailable",
            },
        ],
        distribution:
            distribution === undefined
                ? "Unavailable"
                : `${distribution.name} ${distribution.version ?? ""}`.trim(),
        packageManager: worker.platform.packageManager ?? "Unavailable",
        platform: `${worker.platform.os} / ${worker.platform.arch}`,
        protocol: String(worker.protocolVersion),
        shell:
            shell === undefined
                ? "Unavailable"
                : `${shell.kind} ${shell.version} (${shell.executable})`,
        version: worker.version,
    };
}

export function WorkerSummary({
    worker,
}: {
    worker: OperationalOverviewWorker | undefined;
}) {
    const presentation = presentWorker(worker);
    return presentation === undefined ? (
        <span>Worker: handshake details unknown</span>
    ) : (
        <span>
            Worker {presentation.version} · protocol {presentation.protocol} ·{" "}
            {presentation.platform}
        </span>
    );
}

export function WorkerDiagnostics({
    worker,
}: {
    worker: OperationalOverviewWorker | undefined;
}) {
    const presentation = presentWorker(worker);
    if (presentation === undefined) {
        return (
            <section className="worker-diagnostics">
                <h4>Worker diagnostics</h4>
                <p className="empty">
                    Worker handshake details are unavailable; connection status is shown separately.
                </p>
            </section>
        );
    }
    return (
        <section className="worker-diagnostics">
            <details className="instance-disclosure">
                <summary className="instance-disclosure-summary">
                    <span className="instance-disclosure-title">
                        <h4>Worker diagnostics</h4>
                        <span className="hint">
                            v{presentation.version} · {presentation.platform}
                            {presentation.distribution === "Unavailable"
                                ? ""
                                : ` · ${presentation.distribution}`}
                        </span>
                    </span>
                </summary>
                <div className="instance-disclosure-body">
                    <dl className="diagnostic-list">
                        <Diagnostic
                            label="Version"
                            value={presentation.version}
                        />
                        <Diagnostic
                            label="Protocol"
                            value={presentation.protocol}
                        />
                        <Diagnostic
                            label="OS / architecture"
                            value={presentation.platform}
                        />
                        <Diagnostic
                            label="Distribution"
                            value={presentation.distribution}
                        />
                        <Diagnostic
                            label="Package manager"
                            value={presentation.packageManager}
                        />
                        <Diagnostic label="Shell" value={presentation.shell} />
                        {presentation.capabilities.map((capability) => (
                            <Diagnostic
                                key={capability.label}
                                label={capability.label}
                                value={capability.value}
                            />
                        ))}
                    </dl>
                </div>
            </details>
        </section>
    );
}

function Diagnostic({ label, value }: { label: string; value: string }) {
    return (
        <div>
            <dt>{label}</dt>
            <dd>{value}</dd>
        </div>
    );
}
