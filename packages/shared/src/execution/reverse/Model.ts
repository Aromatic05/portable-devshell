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

export type ReverseControlMessage =
    | ReverseDirectEndpointsControlMessage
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

export interface ReverseEnrollmentRequest {
    arch: string;
    deviceCode: string;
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
