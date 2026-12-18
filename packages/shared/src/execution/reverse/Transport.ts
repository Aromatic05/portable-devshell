import { createObjectTransport } from "../../client/Object.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type { PeerOfferExchangeResult } from "../../transport/endpoint/PeerManager.js";
import type { SignedPeerCredential } from "../../transport/endpoint/SecurePeer.js";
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
    revokeToken(
        instance: string,
        signal?: AbortSignal,
    ): Promise<{ instance: string; revoked: true }>;
    rotateToken(
        instance: string,
        signal?: AbortSignal,
    ): Promise<{ deviceToken: string; instance: string }>;
    startMigration(
        input: { controllerUrl: string; spkiSha256?: string },
        signal?: AbortSignal,
    ): Promise<ReverseMigrationDirective>;
}

export const createConnectionTransport = (endpoint: Endpoint): ConnectionTransport =>
    createObjectTransport(endpoint, "/network/reverse", {
        cancelMigration: "empty",
        createCode: "instance",
        createInvite: "passthrough",
        getMigrationStatus: "empty",
        listInvites: "empty",
        revokeInvite: "inviteId",
        revokeToken: "instance",
        rotateToken: "instance",
        startMigration: "passthrough",
    });

export interface PeerTransport {
    authorize<T = SignedPeerCredential & { grantId: string; expiresAt: number }>(
        input: {
            readonly targetHost: string;
            readonly allowedPorts: readonly string[];
            readonly publicKey: string;
            readonly metadata?: Record<string, unknown>;
        },
        signal?: AbortSignal,
    ): Promise<T>;
    connect(
        input: {
            readonly initiatorHost: string;
            readonly targetHost: string;
            readonly allowedPorts: readonly string[];
            readonly stunServers?: readonly string[];
        },
        signal?: AbortSignal,
    ): Promise<unknown>;
    discover(targetHost: string, signal?: AbortSignal): Promise<unknown>;
    grants(host?: string, signal?: AbortSignal): Promise<unknown>;
    list(signal?: AbortSignal): Promise<unknown>;
    offer(
        input: { readonly targetHost: string; readonly offerSdp: string },
        signal?: AbortSignal,
    ): Promise<PeerOfferExchangeResult>;
    renew(
        grantId: string,
        signal?: AbortSignal,
    ): Promise<SignedPeerCredential & { grantId: string; expiresAt: number }>;
    revoke(
        input: { readonly grantId?: string; readonly host?: string; readonly reason?: string },
        signal?: AbortSignal,
    ): Promise<unknown>;
}

export const createPeerTransport = (endpoint: Endpoint): PeerTransport =>
    createObjectTransport(endpoint, "/network/peers", {
        authorize: "passthrough",
        connect: "passthrough",
        discover: "targetHost",
        grants: ["host"],
        list: "empty",
        offer: "passthrough",
        renew: "grantId",
        revoke: "passthrough",
    });
