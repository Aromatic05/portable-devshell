import { useEffect, useRef } from "react";
import type {
    BrowserTransportLinkInfo,
    InstanceListEntry,
    TerminalSessionDescriptor,
} from "@portable-devshell/shared";

import type { WebDomainSession } from "../domain/Session.js";
import type { WebAuthMode } from "../session/Session.js";
import { WebTerminalConnection } from "../../view/page/terminal/Connection.js";

export interface AndroidDeviceInfo {
    readonly appVersion?: string;
    readonly arch?: string;
    readonly boundUrl?: string;
    readonly containerRunning?: boolean;
    readonly hasRoot?: boolean;
    readonly workerInstance?: string;
    readonly workerOnline?: boolean;
    readonly workerRunning?: boolean;
}

export interface AndroidNativeHost {
    getDeviceInfo?(): string;
    onBridgeReady?(generation: number): void;
    onConnectionChanged?(payloadJson: string): void;
    onInstancesChanged?(payloadJson: string): void;
    onOpenLocalArch?(): void;
    onOpenNativeTerminal?(
        instance: string,
        workspace: string,
        terminalId: string,
    ): void;
    onProvisionResult?(requestId: string, payloadJson: string): void;
    onRequestRescan?(): void;
    onRequestUnbind?(): void;
    onTerminalOutput?(tabId: string, base64Utf8: string): void;
    onTerminalState?(tabId: string, payloadJson: string): void;
}

export interface AndroidWebBridge {
    closeTerminal(tabId: string): void;
    logoutAndUnbind(): Promise<void>;
    openTerminal(
        tabId: string,
        instance: string,
        workspace: string,
        cols: number,
        rows: number,
        terminalId?: string,
    ): void;
    provisionLocalReverseWorker(requestId: string, instanceName: string): void;
    reconnect(): void;
    refreshInstances(): void;
    resizeTerminal(tabId: string, cols: number, rows: number): void;
    sendTerminalInput(tabId: string, base64Utf8: string): void;
}

declare global {
    interface Window {
        __devshellAndroid?: AndroidNativeHost;
        __devshellWebBridge?: AndroidWebBridge;
    }
}

export function getAndroidHost(): AndroidNativeHost | undefined {
    if (typeof window === "undefined") return undefined;
    const host = window.__devshellAndroid;
    return host !== undefined && typeof host === "object" ? host : undefined;
}

export function isAndroidHost(): boolean {
    return getAndroidHost() !== undefined;
}

export function readAndroidDeviceInfo(): AndroidDeviceInfo {
    const raw = getAndroidHost()?.getDeviceInfo?.();
    if (typeof raw !== "string" || raw.trim().length === 0) return {};
    try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        return {
            ...(typeof parsed.appVersion === "string" ? { appVersion: parsed.appVersion } : {}),
            ...(typeof parsed.arch === "string" ? { arch: parsed.arch } : {}),
            ...(typeof parsed.boundUrl === "string" ? { boundUrl: parsed.boundUrl } : {}),
            ...(typeof parsed.containerRunning === "boolean" ? { containerRunning: parsed.containerRunning } : {}),
            ...(typeof parsed.hasRoot === "boolean" ? { hasRoot: parsed.hasRoot } : {}),
            ...(typeof parsed.workerInstance === "string" ? { workerInstance: parsed.workerInstance } : {}),
            ...(typeof parsed.workerOnline === "boolean" ? { workerOnline: parsed.workerOnline } : {}),
            ...(typeof parsed.workerRunning === "boolean" ? { workerRunning: parsed.workerRunning } : {}),
        };
    } catch {
        return {};
    }
}

export function utf8ToBase64(text: string): string {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
        binary += String.fromCharCode(...slice);
    }
    return btoa(binary);
}

export function base64ToUtf8(base64: string): string {
    return new TextDecoder().decode(base64ToBytes(base64));
}

export function base64ToBytes(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

let nextBridgeGeneration = 0;

function serializeInstances(instances: readonly InstanceListEntry[]): string {
    return JSON.stringify(
        instances.map((entry) => ({
            connectionState: entry.snapshot.connectionState,
            enabled: entry.enabled,
            homeDirectory: entry.homeDirectory ?? "/",
            name: entry.name,
            ready: entry.snapshot.ready,
            state: entry.snapshot.status,
        })),
    );
}

function linkSummaryLabel(link: BrowserTransportLinkInfo | undefined): string {
    if (link === undefined) return "Connecting";
    if (link.mode === "relay") return "Relay";
    const base =
        link.candidateType === "host"
            ? "Direct"
            : link.candidateType === "srflx" || link.candidateType === "prflx"
              ? "P2P"
              : "WebRTC";
    return link.rttMs !== undefined ? `${base} · ${link.rttMs}ms` : base;
}

export function useAndroidBridgeController({
    authMode,
    domains,
    onLogout,
    onReconnect,
    serverStatus,
    transportLink,
}: {
    authMode?: WebAuthMode;
    domains: WebDomainSession;
    onLogout(): Promise<void>;
    onReconnect(): Promise<void>;
    serverStatus: "connecting" | "offline" | "online";
    transportLink?: BrowserTransportLinkInfo;
}): void {
    const terminalsRef = useRef(new Map<string, WebTerminalConnection>());
    const onLogoutRef = useRef(onLogout);
    const onReconnectRef = useRef(onReconnect);
    onLogoutRef.current = onLogout;
    onReconnectRef.current = onReconnect;

    // Push connection & transport link state whenever it updates
    useEffect(() => {
        const host = getAndroidHost();
        if (host === undefined) return;
        host.onConnectionChanged?.(
            JSON.stringify({
                authMode: authMode ?? "none",
                authenticated: true,
                linkLabel: linkSummaryLabel(transportLink),
                linkMode: transportLink?.mode ?? "relay",
                ...(transportLink?.rttMs === undefined ? {} : { rttMs: transportLink.rttMs }),
                status: serverStatus,
            }),
        );
    }, [authMode, serverStatus, transportLink]);

    // Subscribe to live instance updates and push them to Android native UI
    useEffect(() => {
        const host = getAndroidHost();
        if (host === undefined) return;
        const push = () => {
            host.onInstancesChanged?.(serializeInstances(domains.instances.state.instances));
        };
        push();
        const unsubscribe = domains.instances.subscribe(push);
        return () => unsubscribe();
    }, [domains]);

    // Expose window.__devshellWebBridge so Android native layer can reuse WebDomainSession
    useEffect(() => {
        const host = getAndroidHost();
        if (host === undefined) return;
        const bridgeGeneration = ++nextBridgeGeneration;
        const terminals = terminalsRef.current;
        const tabGenerations = new Map<string, number>();
        const inputDecoders = new Map<string, TextDecoder>();
        let disposed = false;

        const nextGeneration = (tabId: string): number => {
            const next = (tabGenerations.get(tabId) ?? 0) + 1;
            tabGenerations.set(tabId, next);
            return next;
        };

        const bridge: AndroidWebBridge = {
            closeTerminal(tabId) {
                nextGeneration(tabId);
                inputDecoders.delete(tabId);
                const existing = terminals.get(tabId);
                if (existing !== undefined) {
                    terminals.delete(tabId);
                    existing.close();
                }
            },

            async logoutAndUnbind() {
                try {
                    await onLogoutRef.current();
                } finally {
                    host.onRequestUnbind?.();
                }
            },

            openTerminal(tabId, instance, workspace, cols, rows, terminalId) {
                const generation = nextGeneration(tabId);
                inputDecoders.set(tabId, new TextDecoder("utf-8", { fatal: false }));
                const existing = terminals.get(tabId);
                if (existing !== undefined) {
                    terminals.delete(tabId);
                    existing.close();
                }
                const transport = domains.terminalTransport(instance);
                const requestedId = terminalId?.trim();
                const startConnection = (session?: TerminalSessionDescriptor): void => {
                    if (disposed || tabGenerations.get(tabId) !== generation) return;
                    const connection = new WebTerminalConnection({
                        cols: Math.max(2, cols),
                        mode: "control",
                        onData(data) {
                            host.onTerminalOutput?.(tabId, utf8ToBase64(data));
                        },
                        onStateChange(state) {
                            host.onTerminalState?.(
                                tabId,
                                JSON.stringify({
                                    ...(state.error === undefined ? {} : { error: state.error }),
                                    ...(state.exit?.exitCode === undefined ? {} : { exitCode: state.exit.exitCode }),
                                    ...(state.session?.terminalId === undefined ? {} : { terminalId: state.session.terminalId }),
                                    status: state.status,
                                }),
                            );
                        },
                        rows: Math.max(2, rows),
                        ...(session === undefined ? {} : { session }),
                        transport,
                        workspace: workspace || "/",
                    });
                    terminals.set(tabId, connection);
                };
                if (requestedId !== undefined && requestedId.length > 0) {
                    void transport
                        .list()
                        .then((listed) => {
                            const matched = listed.find(
                                (item) => item.terminalId === requestedId && item.state === "running",
                            );
                            if (matched === undefined && !disposed && tabGenerations.get(tabId) === generation) {
                                host.onTerminalState?.(
                                    tabId,
                                    JSON.stringify({
                                        error: "Previous terminal session no longer exists; starting a new session.",
                                        status: "session_lost",
                                    }),
                                );
                            }
                            startConnection(matched);
                        })
                        .catch(() => startConnection(undefined));
                } else {
                    startConnection(undefined);
                }
            },

            provisionLocalReverseWorker(requestId, instanceName) {
                void (async () => {
                    try {
                        const target = instanceName.trim();
                        if (target.length === 0) {
                            throw new Error("Instance name is required.");
                        }
                        await domains.instances.refresh();
                        const exists = domains.instances.state.instances.some(
                            (entry) => entry.name === target,
                        );
                        if (!exists) {
                            await domains.instances.create({
                                name: target,
                                provider: "reverse",
                            });
                            await domains.instances.refresh();
                        }
                        const code = await domains.reverse.createCode(target);
                        host.onProvisionResult?.(
                            requestId,
                            JSON.stringify({
                                controllerUrl: code.controllerUrl,
                                deviceCode: code.deviceCode,
                                expiresAt: code.expiresAt,
                                instance: code.instance,
                                ok: true,
                            }),
                        );
                    } catch (error) {
                        host.onProvisionResult?.(
                            requestId,
                            JSON.stringify({
                                error: error instanceof Error ? error.message : String(error),
                                ok: false,
                            }),
                        );
                    }
                })();
            },

            reconnect() {
                void onReconnectRef.current();
            },

            refreshInstances() {
                void domains.instances.refresh();
            },

            resizeTerminal(tabId, cols, rows) {
                terminals.get(tabId)?.resize(cols, rows);
            },

            sendTerminalInput(tabId, base64Utf8) {
                const conn = terminals.get(tabId);
                if (conn === undefined) return;
                let decoder = inputDecoders.get(tabId);
                if (decoder === undefined) {
                    decoder = new TextDecoder("utf-8", { fatal: false });
                    inputDecoders.set(tabId, decoder);
                }
                const text = decoder.decode(base64ToBytes(base64Utf8), { stream: true });
                if (text.length > 0) {
                    conn.write(text);
                }
            },
        };

        window.__devshellWebBridge = bridge;
        host.onBridgeReady?.(bridgeGeneration);
        return () => {
            disposed = true;
            tabGenerations.clear();
            inputDecoders.clear();
            if (window.__devshellWebBridge === bridge) {
                delete window.__devshellWebBridge;
            }
            for (const [tabId, conn] of terminals.entries()) {
                host.onTerminalState?.(
                    tabId,
                    JSON.stringify({
                        error: "Console bridge reloaded; tap Reconnect to reattach.",
                        status: "disconnected",
                    }),
                );
                conn.close();
            }
            terminals.clear();
        };
    }, [domains]);
}
