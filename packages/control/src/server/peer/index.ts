import {
    createRemoteError,
    isOwnerControlSubject,
    type JsonValue,
    ControlObject,
    Input,
    type ControlObjectInvocationContext,
    type ControlObjectSpec,
} from "@portable-devshell/shared";
import type { PeerCoordinator } from "./Coordinator.js";

export {
    PeerCoordinator,
    canonicalPairKey,
    defaultPeerLinkPolicy,
    defaultPeerPolicy,
    defaultPeerVisibility,
    type PeerAuditEvent,
    type PeerCoordinatorOptions,
    type PeerDiscoveryCaller,
    type PeerDiscoveryInfo,
    type PeerLinkPolicyDecision,
    type PeerLinkPolicyEvaluator,
    type PeerNodeEntry,
    type PeerNodeKind,
    type PeerOfferRequest,
    type PeerOfferResponse,
    type PeerPolicyDecision,
    type PeerPolicyEvaluator,
    type PeerTerminalScope,
    type PeerVisibilityEvaluator,
} from "./Coordinator.js";

const invalidPeer = (message: string) =>
    createRemoteError({ code: "invalid_request", message, retryable: false });
const deniedPeer = (message: string) =>
    createRemoteError({ code: "permission_denied", message, retryable: false });
const readPeerPayload = (value: unknown) =>
    Input.record(value, "Peer request payload", () =>
        invalidPeer("Peer request payload must be a JSON object."),
    );
const readField = (payload: Record<string, unknown>, field: string) =>
    Input.string(payload[field], `Field '${field}'`, { trim: true }, invalidPeer);
const readStrings = (value: unknown, field: string): string[] => {
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.length === 0)) {
        throw invalidPeer(`Field '${field}' must be an array of non-empty strings.`);
    }
    return [...value];
};
const peerCaller = (ctx: ControlObjectInvocationContext) => ({
    host: ctx.portContext?.sourceHost ?? "@control",
    isLocalAdmin: isOwnerControlSubject(ctx.portContext?.subject),
});

export function createPeerControlObject(coordinator: PeerCoordinator): ControlObjectSpec {
    return ControlObject.define({
        objectId: "/network/peers",
        nodeKind: "state",
        methods: {
            discover: ControlObject.ownerRead(
                (input, ctx) =>
                    coordinator.discover(
                        readField(readPeerPayload(input), "targetHost"),
                        peerCaller(ctx),
                    ) as unknown as JsonValue,
            ),
            list: ControlObject.ownerRead(
                (_input, ctx) =>
                    ({ nodes: coordinator.listNodes(peerCaller(ctx)) }) as unknown as JsonValue,
            ),
            authorize: ControlObject.ownerWrite(async (input, ctx) => {
                const payload = readPeerPayload(input);
                return (await coordinator.authorizeCredential({
                    allowedPorts: readStrings(payload.allowedPorts, "allowedPorts"),
                    initiatorHost: peerCaller(ctx).host,
                    metadata: Input.isRecord(payload.metadata) ? payload.metadata : undefined,
                    publicKey:
                        typeof payload.publicKey === "string" ? payload.publicKey : undefined,
                    signal: ctx.signal,
                    targetHost: readField(payload, "targetHost"),
                })) as unknown as JsonValue;
            }),
            renew: ControlObject.ownerWrite(
                async (input, ctx) =>
                    (await coordinator.renewCredential(
                        peerCaller(ctx).host,
                        readField(readPeerPayload(input), "grantId"),
                    )) as unknown as JsonValue,
            ),
            offer: ControlObject.ownerWrite(async (input, ctx) => {
                const payload = readPeerPayload(input);
                return (await coordinator.exchangeOffer({
                    initiatorHost: peerCaller(ctx).host,
                    offerSdp: readField(payload, "offerSdp"),
                    signal: ctx.signal,
                    targetHost: readField(payload, "targetHost"),
                })) as unknown as JsonValue;
            }),
            connect: ControlObject.ownerWrite(async (input, ctx) => {
                const payload = readPeerPayload(input);
                const initiatorHost = readField(payload, "initiatorHost");
                const targetHost = readField(payload, "targetHost");
                const allowedPorts =
                    payload.allowedPorts === undefined
                        ? undefined
                        : readStrings(payload.allowedPorts, "allowedPorts");
                const caller = peerCaller(ctx);
                if (caller.host !== initiatorHost && !caller.isLocalAdmin) {
                    throw deniedPeer(
                        `Caller ${caller.host} is not authorized to orchestrate peer.connect for ${initiatorHost}.`,
                    );
                }
                if (coordinator.node(initiatorHost)?.kind !== "worker") {
                    throw deniedPeer(
                        `peer.connect requires a registered worker initiator (got ${initiatorHost}).`,
                    );
                }
                const stunServers = Array.isArray(payload.stunServers)
                    ? payload.stunServers.filter((v): v is string => typeof v === "string")
                    : undefined;
                const result = await coordinator.connectPeers({
                    initiatorHost,
                    targetHost,
                    ...(allowedPorts === undefined ? {} : { allowedPorts }),
                    stunServers,
                    signal: ctx.signal,
                });
                return {
                    ...(result.credentialGrantId === undefined
                        ? {}
                        : { credentialGrantId: result.credentialGrantId }),
                    expiresAt: result.grant.expiresAt,
                    grantId: result.grant.grantId,
                    initiatorHost: result.grant.initiatorHost,
                    state: result.state,
                    targetHost: result.grant.targetHost,
                } as unknown as JsonValue;
            }),
            revoke: ControlObject.ownerWrite((input, ctx) => {
                const payload = readPeerPayload(input);
                const grantId =
                    typeof payload.grantId === "string" && payload.grantId.trim().length > 0
                        ? payload.grantId
                        : undefined;
                const host =
                    typeof payload.host === "string" && payload.host.trim().length > 0
                        ? payload.host
                        : undefined;
                if (grantId === undefined && host === undefined)
                    throw invalidPeer("Field 'grantId' or 'host' must be a non-empty string.");
                const reason = typeof payload.reason === "string" ? payload.reason : undefined;
                const caller = peerCaller(ctx);
                if (grantId !== undefined) {
                    const owned =
                        caller.isLocalAdmin ||
                        coordinator.ownsCredential(caller.host, grantId) ||
                        coordinator.activeGrants(caller.host).some((g) => g.grantId === grantId);
                    if (!owned)
                        throw deniedPeer(
                            `Caller ${caller.host} is not authorized to revoke grant ${grantId}.`,
                        );
                    return { revoked: coordinator.revokeGrant(grantId, reason) } as JsonValue;
                }
                if (!caller.isLocalAdmin && host !== caller.host)
                    throw deniedPeer(
                        `Caller ${caller.host} is not authorized to revoke grants for host ${host}.`,
                    );
                const count = coordinator.revokeByHost(host!, reason);
                return { count, revoked: count > 0 } as JsonValue;
            }),
            grants: ControlObject.ownerRead((input, ctx) => {
                const payload = input === undefined || input === null ? {} : readPeerPayload(input);
                const requestedHost =
                    typeof payload.host === "string" && payload.host.trim().length > 0
                        ? payload.host
                        : undefined;
                const caller = peerCaller(ctx);
                const scopeHost = caller.isLocalAdmin ? requestedHost : caller.host;
                return {
                    grants: [
                        ...coordinator.activeGrants(scopeHost).map((g) => ({
                            expiresAt: g.expiresAt,
                            grantId: g.grantId,
                            initiatorHost: g.initiatorHost,
                            kind: "link" as const,
                            targetHost: g.targetHost,
                        })),
                        ...coordinator.activeCredentials(scopeHost).map((c) => ({
                            allowedPorts: c.allowedPorts,
                            expiresAt: c.expiresAt,
                            grantId: c.grantId,
                            initiatorHost: c.initiatorHost,
                            kind: "credential" as const,
                            ...(c.metadata === undefined ? {} : { metadata: c.metadata }),
                            targetHost: c.targetHost,
                        })),
                    ],
                } as unknown as JsonValue;
            }),
        },
    });
}
