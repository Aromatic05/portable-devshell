import {
    createRemoteError,
    isOwnerControlSubject,
    PEER_CONTROL_PORT,
    routeModule,
    type ControlPeerSubject,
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

function isOwnerAdmin(context: {
    readonly subject?: ControlPeerSubject;
}): boolean {
    return isOwnerControlSubject(context.subject);
}

export function createPeerRouteModule(
    coordinator: PeerCoordinator,
): ControlPortDefinition {
    return routeModule(PEER_CONTROL_PORT, {
        discover: (request, context) => {
            const payload = readRecord(request.payload);
            const targetHost = readRequiredString(payload.targetHost, "targetHost");
            return coordinator.discover(targetHost, {
                host: context.sourceHost,
                isLocalAdmin: isOwnerAdmin(context),
            }) as unknown as JsonValue;
        },
        list: (_request, context) => ({
            nodes: coordinator.listNodes({
                host: context.sourceHost,
                isLocalAdmin: isOwnerAdmin(context),
            }),
        }) as unknown as JsonValue,
        authorize: async (request, context) => {
            const payload = readRecord(request.payload);
            return await coordinator.authorizeCredential({
                initiatorHost: context.sourceHost,
                targetHost: readRequiredString(payload.targetHost, "targetHost"),
                allowedPorts: readStringArray(payload.allowedPorts, "allowedPorts"),
                publicKey: typeof payload.publicKey === "string" ? payload.publicKey : undefined,
                metadata: typeof payload.metadata === "object" && payload.metadata !== null &&
                    !Array.isArray(payload.metadata) ? payload.metadata as Record<string, unknown> : undefined,
                signal: context.signal,
            }) as unknown as JsonValue;
        },
        renew: async (request, context) => {
            const payload = readRecord(request.payload);
            return await coordinator.renewCredential(context.sourceHost,
                readRequiredString(payload.grantId, "grantId")) as unknown as JsonValue;
        },
        offer: async (request, context) => {
            const payload = readRecord(request.payload);
            const targetHost = readRequiredString(payload.targetHost, "targetHost");
            const offerSdp = readRequiredString(payload.offerSdp, "offerSdp");
            // Never trust a caller-supplied initiatorHost; bind strictly to
            // the authenticated Envelope routing host verified on this session.
            const initiatorHost = context.sourceHost;
            const result = await coordinator.exchangeOffer({
                initiatorHost,
                targetHost,
                offerSdp,
                signal: context.signal,
            });
            return result as unknown as JsonValue;
        },
        connect: async (request, context) => {
            const payload = readRecord(request.payload);
            const initiatorHost = readRequiredString(
                payload.initiatorHost,
                "initiatorHost",
            );
            const targetHost = readRequiredString(payload.targetHost, "targetHost");
            const allowedPorts =
                payload.allowedPorts === undefined
                    ? undefined
                    : readStringArray(payload.allowedPorts, "allowedPorts");
            // Only the initiator itself OR an authenticated local admin subject
            // may orchestrate an active Worker-to-Worker peer connection.
            const isSelfInitiator = context.sourceHost === initiatorHost;
            const isLocalAdmin = isOwnerAdmin(context);
            if (!isSelfInitiator && !isLocalAdmin) {
                throw createRemoteError({
                    code: "permission_denied",
                    message: `Caller ${context.sourceHost} is not authorized to orchestrate peer.connect for ${initiatorHost}.`,
                    retryable: false,
                });
            }
            const initiatorNode = coordinator.node(initiatorHost);
            if (initiatorNode?.kind !== "worker") {
                throw createRemoteError({
                    code: "permission_denied",
                    message: `peer.connect requires a registered worker initiator (got ${initiatorHost}).`,
                    retryable: false,
                });
            }
            const stunServers = Array.isArray(payload.stunServers)
                ? payload.stunServers.filter((v): v is string => typeof v === "string")
                : undefined;
            const result = await coordinator.connectPeers({
                initiatorHost,
                targetHost,
                ...(allowedPorts === undefined ? {} : { allowedPorts }),
                stunServers,
                signal: context.signal,
            });
            return {
                state: result.state,
                grantId: result.grant.grantId,
                ...(result.credentialGrantId === undefined
                    ? {}
                    : { credentialGrantId: result.credentialGrantId }),
                initiatorHost: result.grant.initiatorHost,
                targetHost: result.grant.targetHost,
                expiresAt: result.grant.expiresAt,
            } as unknown as JsonValue;
        },
        revoke: (request, context) => {
            const payload = readRecord(request.payload);
            const grantId =
                typeof payload.grantId === "string" &&
                payload.grantId.trim().length > 0
                    ? payload.grantId
                    : undefined;
            const host =
                typeof payload.host === "string" &&
                payload.host.trim().length > 0
                    ? payload.host
                    : undefined;
            if (grantId === undefined && host === undefined) {
                throw createRemoteError({
                    code: "invalid_request",
                    message: "Field 'grantId' or 'host' must be a non-empty string.",
                    retryable: false,
                });
            }
            const reason =
                typeof payload.reason === "string" ? payload.reason : undefined;
            const callerHost = context.sourceHost;
            const isLocalAdmin = isOwnerAdmin(context);
            if (grantId !== undefined) {
                const owned =
                    isLocalAdmin ||
                    coordinator.ownsCredential(callerHost, grantId) ||
                    coordinator
                        .activeGrants(callerHost)
                        .some((g) => g.grantId === grantId);
                if (!owned) {
                    throw createRemoteError({
                        code: "permission_denied",
                        message: `Caller ${callerHost} is not authorized to revoke grant ${grantId}.`,
                        retryable: false,
                    });
                }
                return {
                    revoked: coordinator.revokeGrant(grantId, reason),
                } as JsonValue;
            }
            if (!isLocalAdmin && host !== callerHost) {
                throw createRemoteError({
                    code: "permission_denied",
                    message: `Caller ${callerHost} is not authorized to revoke grants for host ${host}.`,
                    retryable: false,
                });
            }
            const count = coordinator.revokeByHost(host!, reason);
            return {
                revoked: count > 0,
                count,
            } as JsonValue;
        },
        grants: (request, context) => {
            const payload =
                request.payload === undefined ? {} : readRecord(request.payload);
            const requestedHost =
                typeof payload.host === "string" &&
                payload.host.trim().length > 0
                    ? payload.host
                    : undefined;
            const isLocalAdmin = isOwnerAdmin(context);
            // Local admin may inspect any host (or all grants when omitted);
            // non-local callers are strictly confined to their own sourceHost.
            const scopeHost = isLocalAdmin ? requestedHost : context.sourceHost;
            return {
                grants: [
                    ...coordinator.activeGrants(scopeHost).map((g) => ({
                        kind: "link" as const,
                        grantId: g.grantId,
                        initiatorHost: g.initiatorHost,
                        targetHost: g.targetHost,
                        expiresAt: g.expiresAt,
                    })),
                    ...coordinator.activeCredentials(scopeHost).map((c) => ({
                        kind: "credential" as const,
                        grantId: c.grantId,
                        initiatorHost: c.initiatorHost,
                        targetHost: c.targetHost,
                        allowedPorts: c.allowedPorts,
                        expiresAt: c.expiresAt,
                        ...(c.metadata === undefined ? {} : { metadata: c.metadata }),
                    })),
                ],
            } as unknown as JsonValue;
        },
    });
}
