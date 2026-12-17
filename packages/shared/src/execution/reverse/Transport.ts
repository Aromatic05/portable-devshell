// Reverse enrollment belongs to the Control connection domain; observed
// connection state belongs to the instance process snapshot.

import { bindObjectPath } from "../../client/Object.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type {
    ReverseDeviceCodeResult,
    ReverseInviteCreateInput,
    ReverseInviteCreateResult,
    ReverseInviteRecord,
    ReverseMigrationDirective,
} from "./Model.js";

export interface ConnectionTransport {
    cancelMigration(signal?: AbortSignal): Promise<{ cancelled: boolean }>;
    createCode(instance: string, signal?: AbortSignal): Promise<ReverseDeviceCodeResult>;
    createInvite(input?: ReverseInviteCreateInput, signal?: AbortSignal): Promise<ReverseInviteCreateResult>;
    getMigrationStatus(signal?: AbortSignal): Promise<{ migration: ReverseMigrationDirective | null }>;
    listInvites(signal?: AbortSignal): Promise<{ invites: ReverseInviteRecord[] }>;
    revokeInvite(inviteId: string, signal?: AbortSignal): Promise<{ inviteId: string; revoked: true }>;
    revokeToken(instance: string, signal?: AbortSignal): Promise<{ instance: string; revoked: true }>;
    rotateToken(instance: string, signal?: AbortSignal): Promise<{ deviceToken: string; instance: string }>;
    startMigration(input: { controllerUrl: string; spkiSha256?: string }, signal?: AbortSignal): Promise<ReverseMigrationDirective>;
}

export function createConnectionTransport(endpoint: Endpoint): ConnectionTransport {
    const obj = bindObjectPath(endpoint, "/network/reverse");
    return {
        cancelMigration: (signal) => obj.invoke("cancelMigration", {}, { signal }),
        createCode: (instance, signal) => obj.invoke("createCode", { instance }, { signal }),
        createInvite: (input = {}, signal) => obj.invoke("createInvite", { ...input }, { signal }),
        getMigrationStatus: (signal) => obj.invoke("getMigrationStatus", {}, { signal }),
        listInvites: (signal) => obj.invoke("listInvites", {}, { signal }),
        revokeInvite: (inviteId, signal) => obj.invoke("revokeInvite", { inviteId }, { signal }),
        revokeToken: (instance, signal) => obj.invoke("revokeToken", { instance }, { signal }),
        rotateToken: (instance, signal) => obj.invoke("rotateToken", { instance }, { signal }),
        startMigration: (input, signal) => obj.invoke("startMigration", input, { signal }),
    };
}
