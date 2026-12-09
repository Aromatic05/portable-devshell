// Reverse-enrollment vocabulary. These describe the Control-plane operations
// and upstream transport used to enroll self-managed instances; an instance's
// observed reverse status belongs to the instance process state.

import type { InstanceName } from "../../types/Instance.js";

/**
 * Connection-local, best-effort upgrade progress; never replayed or acknowledged.
 * WSS v3 only: text message `DSR2:state:<JSON>`; SSE: `event: state` with JSON data
 * (no event ID). WSS v1 has no state signal. The authenticated physical
 * connection supplies the generation; stale connections must not receive it.
 * Only the separate `DSR2:ready` / SSE `ready` signal admits a Worker.
 */
export interface ReverseWorkerConnectionState {
    state: "upgrading" | "failed";
    message?: string;
}

export interface ReverseDirectCandidate {
    priority: number;
    probeUrl: string;
    scope: "lan" | "campus" | "mesh";
    url: string;
}

export interface ReverseDirectEndpointsControlMessage {
    acceptsDiag?: boolean;
    candidates: ReverseDirectCandidate[];
    probeToken: string;
    spkiSha256: string;
    ttlSec: number;
    type: "endpoints";
    version: 1;
}

export interface ReverseMigrateControlMessage {
    controllerUrl: string;
    migrationId: string;
    spkiSha256?: string;
    type: "migrate";
    version: 1;
}

export interface ReverseMigrateCancelControlMessage {
    migrationId: string;
    type: "migrateCancel";
    version: 1;
}

export type ReverseControlMessage =
    | ReverseDirectEndpointsControlMessage
    | ReverseMigrateControlMessage
    | ReverseMigrateCancelControlMessage
    | {
          [key: string]: unknown;
          type: string;
      };

export interface ReverseDeviceCodeResult {
    controllerUrl: string;
    deviceCode: string;
    expiresAt: string;
    instance: InstanceName;
}

export interface ReverseInviteRecord {
    codePrefix: string;
    createdAt: string;
    enrolledInstances: string[];
    expiresAt: string;
    inviteId: string;
    label?: string;
    maxUses: number;
    revoked: boolean;
    revokedAt?: string;
    usedCount: number;
}

export interface ReverseInviteCreateInput {
    label?: string;
    maxUses?: number;
    ttlSeconds?: number;
}

export interface ReverseInviteCreateResult {
    commands: {
        linux: string;
        macos: string;
        windows: string;
    };
    controllerUrl: string;
    invite: ReverseInviteRecord;
    inviteCode: string;
    shareUrl?: string;
}

export interface ReverseMigrationDirective {
    completedInstances: string[];
    controllerUrl: string;
    createdAt: string;
    failedInstances: Record<string, string>;
    migrationId: string;
    /** Enrolled devices at creation. Absent only in legacy directives. */
    targetInstances?: string[];
    spkiSha256?: string;
}

export interface ReverseEnrollmentRequest {
    arch: string;
    attemptId?: string;
    deviceCode?: string;
    hostname?: string;
    instance?: string;
    inviteCode?: string;
    os: string;
    workerVersion: string;
}

export interface ReverseSseFrame {
    frame: string;
    seq: number;
}

export interface ReverseUpstreamBatch {
    frames: ReverseSseFrame[];
    generation: number;
}
