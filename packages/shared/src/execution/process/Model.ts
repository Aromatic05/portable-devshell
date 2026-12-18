// Instance runtime state: lifecycle/connection status and the authoritative
// snapshot envelope. The snapshot carries the event sequence used as the
// subscription cursor.

import type { InstanceName } from "../../types/Instance.js";

export type ReverseTransport = "wss" | "sse";
export type ReverseLinkMode = "relay" | "direct" | "p2p";
export type ReverseEndpointScope = "public" | "lan" | "campus" | "mesh";
export type ReverseEnrollmentState = "pending" | "enrolled" | "revoked";
export type ReverseAvailability = "offline" | "online";

export interface ReverseDirectProbeCandidateResult {
    endpoint: string;
    error?: string;
    outcome: string;
    rttMs?: number;
    scope: string;
    stage?: string;
}

export interface ReverseDirectProbeSummary {
    candidates?: ReverseDirectProbeCandidateResult[];
    outcome: string;
    reason?: string;
    relayRttMs?: number;
    updatedAtMs: number;
    winnerEndpoint?: string;
    winnerRttMs?: number;
}

export interface ReverseInstanceStatus {
    availability: ReverseAvailability;
    connectedAt?: string;
    directEndpoint?: string;
    endpointScope?: ReverseEndpointScope;
    enrollmentState: ReverseEnrollmentState;
    generation?: number;
    lastErrorCode?: string;
    lastErrorMessage?: string;
    lastProbe?: ReverseDirectProbeSummary;
    lastSeenAt?: string;
    linkMode?: ReverseLinkMode;
    managementMode: "selfManaged";
    rttMs?: number;
    transport?: ReverseTransport;
}

export type DaemonState =
    "running" | "starting" | "stopped" | "stale" | "stopping" | "failed" | "unknown";
export type ConnectionState =
    "connected" | "connecting" | "disconnected" | "reconnecting" | "failed";
export type ProcessStatus = "ready" | "running" | "stale" | "stopped" | "failed" | "offline";
export type EffectiveSecurityMode = "disabled" | "workspace";

export interface InstanceSnapshot {
    connectionState: ConnectionState;
    daemonState: DaemonState;
    effectiveSecurityMode?: EffectiveSecurityMode;
    lastSeq: number;
    lastErrorCode?: string;
    lastErrorMessage?: string;
    name: InstanceName;
    pid?: number;
    reverse?: ReverseInstanceStatus;
    ready: boolean;
    status: ProcessStatus;
}

// An offline reverse binding can be replaced on Control without claiming the remote daemon stopped.
export function canRebuildWorker(snapshot: InstanceSnapshot): boolean {
    if (snapshot.reverse?.managementMode !== "selfManaged")
        return snapshot.daemonState === "stopped";
    return (
        !snapshot.ready &&
        snapshot.connectionState === "disconnected" &&
        snapshot.reverse.availability === "offline" &&
        (snapshot.daemonState === "unknown" || snapshot.daemonState === "stopped")
    );
}

export interface InstanceWorkerInfo {
    capabilities: {
        cancel: boolean;
        streaming: boolean;
        tools: boolean;
    };
    platform: {
        arch: string;
        distribution?: {
            id: string;
            name: string;
            version?: string;
        };
        os: string;
        packageManager?: string;
        shell?: {
            executable: string;
            kind: string;
            version: string;
        };
    };
    homeDirectory?: string;
    protocolVersion: string;
    version: string;
}

export interface InstanceProcessEnvelope {
    lastSeq: number;
    snapshot: InstanceSnapshot;
    worker?: InstanceWorkerInfo;
}

export interface InstanceListEntry {
    /** Stable persistent Instance UUID (or deterministic legacy fallback). */
    id?: string;
    /** Active Instance creation identity; absent when no runtime is installed. */
    incarnation?: string;
    enabled: boolean;
    homeDirectory?: string;
    mcpEnabled: boolean;
    name: string;
    provider?: "local" | "ssh" | "docker" | "podman" | "reverse";
    snapshot: InstanceSnapshot;
}
