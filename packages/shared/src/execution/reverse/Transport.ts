// Reverse enrollment belongs to the Control connection domain; observed
// connection state belongs to the instance process snapshot.

import { CONTROL_HOST } from "../../client/Control.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import { createPortClient } from "../../transport/endpoint/PortClient.js";
import type {
    ReverseDeviceCodeResult,
    ReverseInviteCreateInput,
    ReverseInviteCreateResult,
    ReverseInviteRecord,
    ReverseMigrationDirective,
} from "./Model.js";

export interface ConnectionTransport {
    cancelMigration(migrationId: string, signal?: AbortSignal): Promise<{ cancelled: boolean }>;
    createCode(instance: string, signal?: AbortSignal): Promise<ReverseDeviceCodeResult>;
    createInvite(
        input?: ReverseInviteCreateInput,
        signal?: AbortSignal,
    ): Promise<ReverseInviteCreateResult>;
    getMigrationStatus(
        signal?: AbortSignal,
    ): Promise<{ migration: ReverseMigrationDirective | null }>;
    listInvites(signal?: AbortSignal): Promise<{ invites: ReverseInviteRecord[] }>;
    revokeInvite(
        inviteId: string,
        signal?: AbortSignal,
    ): Promise<{ inviteId: string; revoked: true }>;
    revokeToken(instance: string, signal?: AbortSignal): Promise<{ instance: string; revoked: true }>;
    rotateToken(
        instance: string,
        signal?: AbortSignal,
    ): Promise<{ deviceToken: string; instance: string }>;
    startMigration(
        input: { controllerUrl: string; spkiSha256?: string },
        signal?: AbortSignal,
    ): Promise<ReverseMigrationDirective>;
}

export function createConnectionTransport(
    endpoint: Endpoint,
): ConnectionTransport {
    const port = createPortClient(endpoint, CONTROL_HOST, "connection");
    return {
        // Do not fall back to legacy mutations: an older Control ignores the ID.
        cancelMigration: (migrationId, signal) =>
            port.request<{ cancelled: boolean }>(
                "cancelMigrationIfCurrent",
                { migrationId },
                signal,
            ),
        createCode: (instance, signal) =>
            port.request<ReverseDeviceCodeResult>("createCode", { instance }, signal),
        createInvite: (input = {}, signal) =>
            port.request<ReverseInviteCreateResult>("createInvite", { ...input }, signal),
        getMigrationStatus: (signal) =>
            port.request<{ migration: ReverseMigrationDirective | null }>(
                "getMigrationStatus",
                {},
                signal,
            ),
        listInvites: (signal) =>
            port.request<{ invites: ReverseInviteRecord[] }>("listInvites", {}, signal),
        revokeInvite: (inviteId, signal) =>
            port.request<{ inviteId: string; revoked: true }>(
                "revokeInvite",
                { inviteId },
                signal,
            ),
        revokeToken: (instance, signal) =>
            port.request<{ instance: string; revoked: true }>("revokeToken", {
                instance,
            }, signal),
        rotateToken: (instance, signal) =>
            port.request<{ deviceToken: string; instance: string }>(
                "rotateToken",
                { instance },
                signal,
            ),
        startMigration: (input, signal) =>
            port.request<ReverseMigrationDirective>("startMigrationIfIdle", input, signal),
    };
}
