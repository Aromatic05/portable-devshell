import { useState } from "react";
import type { BrowserTransportLinkInfo } from "@portable-devshell/shared";

import {
    getAndroidHost,
    readAndroidDeviceInfo,
    type AndroidDeviceInfo,
} from "../../app/android/Bridge.js";
import { copyToClipboard } from "../../app/Clipboard.js";
import type { WebAuthMode } from "../../app/session/Session.js";
import type { ApplicationBusy } from "../../app/session/Hook.js";

export function DevicePage({
    authMode,
    busy,
    onLogout,
    onReconnect,
    serverStatus,
    transportLink,
}: {
    authMode?: WebAuthMode;
    busy?: ApplicationBusy;
    onLogout(): Promise<void>;
    onReconnect(): Promise<void>;
    serverStatus: "connecting" | "offline" | "online";
    transportLink?: BrowserTransportLinkInfo;
}) {
    const host = getAndroidHost();
    const [deviceInfo, setDeviceInfo] = useState<AndroidDeviceInfo>(() => readAndroidDeviceInfo());
    const [copiedUrl, setCopiedUrl] = useState(false);
    const [refreshedNotice, setRefreshedNotice] = useState(false);
    const [confirmUnbind, setConfirmUnbind] = useState(false);
    const [unbinding, setUnbinding] = useState(false);

    if (host === undefined) {
        return (
            <section className="device-page">
                <h2>Device</h2>
                <p className="empty">
                    Local connection settings are only available inside the Portable DevShell
                    Android app.
                </p>
            </section>
        );
    }

    const boundUrl = deviceInfo.boundUrl ?? window.location.origin;
    const linkModeText =
        transportLink === undefined
            ? "Negotiating…"
            : transportLink.mode === "relay"
              ? "WebSocket Relay"
              : transportLink.candidateType === "host"
                ? `Direct LAN WebRTC${transportLink.rttMs !== undefined ? ` · ${transportLink.rttMs}ms` : ""}`
                : `P2P WebRTC${transportLink.rttMs !== undefined ? ` · ${transportLink.rttMs}ms` : ""}`;

    async function handleDisconnectUnbind(): Promise<void> {
        if (unbinding) return;
        setUnbinding(true);
        try {
            await onLogout();
        } catch {
            // Proceed to local unbind even if server logout fails while offline.
        } finally {
            setUnbinding(false);
            setConfirmUnbind(false);
            host?.onRequestUnbind?.();
        }
    }

    return (
        <section className="device-page">
            <h2>Local Connection</h2>
            <article className="card device-card">
                <div className="device-card-header">
                    <div>
                        <h3>Paired Control Server</h3>
                        <p className="hint">
                            Shared transport for terminals, Web console, and local worker.
                        </p>
                    </div>
                    <span className={`connection ${serverStatus}`}>
                        {serverStatus === "online"
                            ? "Online"
                            : serverStatus === "connecting"
                              ? "Connecting…"
                              : "Offline"}
                    </span>
                </div>
                <dl className="device-meta">
                    <div className="device-meta-wide">
                        <dt>Control URL</dt>
                        <dd>
                            <code>{boundUrl}</code>{" "}
                            <button
                                onClick={() => {
                                    void copyToClipboard(boundUrl).then((ok) => {
                                        if (ok) {
                                            setCopiedUrl(true);
                                            window.setTimeout(() => setCopiedUrl(false), 1_800);
                                        }
                                    });
                                }}
                                type="button"
                            >
                                {copiedUrl ? "Copied" : "Copy"}
                            </button>
                        </dd>
                    </div>
                    <div>
                        <dt>Transport</dt>
                        <dd>{linkModeText}</dd>
                    </div>
                    <div>
                        <dt>Authentication</dt>
                        <dd>{authMode ?? "none"}</dd>
                    </div>
                </dl>
                {serverStatus === "offline" ? (
                    <p className="hint" role="status">
                        Control is currently offline. You can retry connecting, scan a new QR, or
                        disconnect locally.
                    </p>
                ) : null}
                <div className="device-actions">
                    <button
                        disabled={busy !== undefined || unbinding}
                        onClick={() => void onReconnect()}
                        type="button"
                    >
                        {busy === "reconnect" ? "Reconnecting…" : "Reconnect"}
                    </button>
                    <button
                        disabled={busy !== undefined || unbinding}
                        onClick={() => host.onRequestRescan?.()}
                        type="button"
                    >
                        Scan New QR
                    </button>
                    {confirmUnbind ? (
                        <>
                            <button
                                className="danger"
                                disabled={unbinding}
                                onClick={() => void handleDisconnectUnbind()}
                                type="button"
                            >
                                {unbinding ? "Disconnecting…" : "Confirm Disconnect"}
                            </button>
                            <button
                                disabled={unbinding}
                                onClick={() => setConfirmUnbind(false)}
                                type="button"
                            >
                                Cancel
                            </button>
                        </>
                    ) : (
                        <button
                            className="danger"
                            disabled={busy !== undefined || unbinding}
                            onClick={() => setConfirmUnbind(true)}
                            type="button"
                        >
                            Disconnect &amp; Unbind
                        </button>
                    )}
                </div>
            </article>

            <article className="card device-card">
                <div className="device-card-header">
                    <div>
                        <h3>This Android Device</h3>
                        <p className="hint">
                            Local Arch Linux container and native Android worker.
                        </p>
                    </div>
                    <button
                        onClick={() => {
                            setDeviceInfo(readAndroidDeviceInfo());
                            setRefreshedNotice(true);
                            window.setTimeout(() => setRefreshedNotice(false), 1_800);
                        }}
                        type="button"
                    >
                        {refreshedNotice ? "Refreshed" : "Refresh"}
                    </button>
                </div>
                <dl className="device-meta">
                    <div>
                        <dt>ABI</dt>
                        <dd>
                            <code>{deviceInfo.arch ?? "unknown"}</code>
                        </dd>
                    </div>
                    <div>
                        <dt>Root Access</dt>
                        <dd>{deviceInfo.hasRoot ? "Granted" : "Not granted"}</dd>
                    </div>
                    <div>
                        <dt>Arch Container</dt>
                        <dd>{deviceInfo.containerRunning ? "Running" : "Stopped"}</dd>
                    </div>
                    <div>
                        <dt>Local Worker</dt>
                        <dd>
                            {deviceInfo.workerInstance ?? "android-arch"} (
                            {deviceInfo.workerOnline
                                ? "Online"
                                : deviceInfo.workerRunning
                                  ? "Starting"
                                  : "Stopped"}
                            )
                        </dd>
                    </div>
                </dl>
                <div className="device-actions">
                    <button onClick={() => host.onOpenLocalArch?.()} type="button">
                        Open Local Runtime
                    </button>
                </div>
            </article>
        </section>
    );
}
