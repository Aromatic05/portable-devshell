import {
    createRemoteError,
    PEER_CONTROL_PORT,
    routeModule,
    type ControlPortDefinition,
    type JsonValue,
} from "@portable-devshell/shared";

import type { PeerCoordinator } from "./Coordinator.js";

function readRecord(value: unknown): Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw createRemoteError({
            code: "invalid_request",
            message: "Peer request payload must be a JSON object.",
            retryable: false,
        });
    }
    return value as Record<string, unknown>;
}

function readRequiredString(value: unknown, field: string): string {
    if (typeof value !== "string" || value.trim().length === 0) {
        throw createRemoteError({
            code: "invalid_request",
            message: `Field '${field}' must be a non-empty string.`,
            retryable: false,
        });
    }
    return value;
}

function readStringArray(value: unknown, field: string): string[] {
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.length === 0)) {
        throw createRemoteError({
            code: "invalid_request",
            message: `Field '${field}' must be an array of non-empty strings.`,
            retryable: false,
        });
    }
    return [...value];
}

export function createPeerRouteModule(
    coordinator: PeerCoordinator,
): ControlPortDefinition {
    return routeModule(PEER_CONTROL_PORT, {
        discover: (request) => {
            const payload = readRecord(request.payload);
            const targetHost = readRequiredString(payload.targetHost, "targetHost");
            return coordinator.discover(targetHost) as unknown as JsonValue;
        },
        list: () => ({
            nodes: coordinator.listNodes(),
        }) as unknown as JsonValue,
        offer: async (request, context) => {
            const payload = readRecord(request.payload);
            const targetHost = readRequiredString(payload.targetHost, "targetHost");
            const offerSdp = readRequiredString(payload.offerSdp, "offerSdp");
            const allowedPorts = readStringArray(payload.allowedPorts, "allowedPorts");
            const initiatorHost =
                typeof payload.initiatorHost === "string" && payload.initiatorHost.length > 0
                    ? payload.initiatorHost
                    : context.connectionId;
            const metadata =
                typeof payload.metadata === "object" &&
                payload.metadata !== null &&
                !Array.isArray(payload.metadata)
                    ? (payload.metadata as Record<string, unknown>)
                    : undefined;
            const result = await coordinator.exchangeOffer({
                initiatorHost,
                targetHost,
                allowedPorts,
                offerSdp,
                metadata,
                signal: context.signal,
            });
            return result as unknown as JsonValue;
        },
        revoke: (request) => {
            const payload = readRecord(request.payload);
            const grantId = readRequiredString(payload.grantId, "grantId");
            const reason =
                typeof payload.reason === "string" ? payload.reason : undefined;
            return {
                revoked: coordinator.revokeGrant(grantId, reason),
            };
        },
        grants: (request, context) => {
            const payload =
                typeof request.payload === "object" &&
                request.payload !== null &&
                !Array.isArray(request.payload)
                    ? (request.payload as Record<string, unknown>)
                    : undefined;
            const host =
                typeof payload?.host === "string" && payload.host.length > 0
                    ? payload.host
                    : context.connectionId;
            return {
                grants: coordinator.activeGrants(host),
            } as unknown as JsonValue;
        },
    });
}
