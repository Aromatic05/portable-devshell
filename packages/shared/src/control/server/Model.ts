// Control server handshake model. The protocol version, negotiated
// capabilities, and the client surfaces that establish a control session are
// owned by the server surface; the server status summary is the control
// host's own health report.

export const CONTROL_PROTOCOL_VERSION = "2.0.0";
export const CONTROL_PROTOCOL_RANGE = Object.freeze({
    max: CONTROL_PROTOCOL_VERSION,
    min: CONTROL_PROTOCOL_VERSION,
});

/** Client surfaces that establish a control session. */
export type ControlClientKind = "cli" | "tui" | "web";

/** Optional behaviors a control peer can negotiate during the handshake. */
export type ControlProtocolCapability = "request" | "stream" | "streamResume";

export interface ControlProtocolHelloResponse {
    capabilities: ControlProtocolCapability[];
    protocolVersion: string;
}

export interface ControlServerMemorySnapshot {
    activeExtensions?: string[];
    arrayBuffersBytes: number;
    externalBytes: number;
    heapSizeLimitBytes: number;
    heapTotalBytes: number;
    heapUsedBytes: number;
    mallocedMemoryBytes: number;
    rssBytes: number;
}

export type ControlMobilePairUrlSource = "lan" | "local" | "public";

export interface ControlMobilePairResult {
    authMode: "none" | "oauth2" | "token";
    code?: string;
    expiresAt?: string;
    pairUri: string;
    source: ControlMobilePairUrlSource;
    url: string;
}

export interface ControlInstanceLoadFailure {
    instance: string;
    message: string;
}

export interface ControlServerStatus {
    instanceCount: number;
    instanceLoadFailures?: ControlInstanceLoadFailure[];
    memory?: ControlServerMemorySnapshot;
    ok: boolean;
    pid?: number;
    runtimeStale?: boolean;
    sandboxEnabled?: boolean;
}
