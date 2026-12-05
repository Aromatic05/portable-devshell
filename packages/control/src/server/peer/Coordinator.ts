import { randomBytes, randomUUID } from "node:crypto";

import type { Host, PeerGrant, PortName } from "@portable-devshell/shared";

export type PeerNodeKind = "worker" | "tui" | "cli" | "web";

export interface PeerTerminalScope {
    readonly terminalId: string;
    readonly generation: number;
    readonly allowTakeover: boolean;
    readonly seqOffset: number;
}

export interface PeerNodeEntry {
    readonly host: Host;
    readonly kind: PeerNodeKind;
    readonly instance?: string;
    /** Generation/session token proving ownership of `host` (e.g. connectionId or instance incarnation). */
    readonly ownerToken?: string;
    readonly capabilities: readonly string[];
    readonly connectedAt: number;
    /** Optional live transport connectivity probe (defaults to true when omitted). */
    isOnline?(): boolean;
    /** Optional Control-authoritative terminal scope and seqOffset resolver for direct offload. */
    resolveTerminalScope?(input: {
        readonly terminalId: string;
        readonly generation?: number;
        readonly takeover?: boolean;
    }): PeerTerminalScope;
    dialOffer?(
        stunServers?: readonly string[],
        signal?: AbortSignal,
    ): Promise<{ readonly dialId: string; readonly offerSdp: string }>;
    completeDial?(
        dialId: string,
        grant: PeerGrant,
        answerSdp: string,
        signal?: AbortSignal,
    ): Promise<void>;
    cancelDial?(dialId: string): Promise<void> | void;
    acceptOffer?(
        grant: PeerGrant,
        offerSdp: string,
        signal?: AbortSignal,
    ): Promise<{ readonly answerSdp: string }>;
    revokeGrant?(grantId: string, reason: string): Promise<void> | void;
}

export type PeerPolicyDecision =
    | {
          readonly allowed: true;
          readonly allowedPorts: readonly PortName[];
          readonly ttlMs?: number;
          readonly metadata?: Readonly<Record<string, unknown>>;
      }
    | {
          readonly allowed: false;
          readonly reason: string;
      };

export type PeerPolicyEvaluator = (input: {
    readonly initiator: PeerNodeEntry;
    readonly target: PeerNodeEntry;
    readonly requestedPorts: readonly PortName[];
    readonly metadata?: Readonly<Record<string, unknown>>;
}) => Promise<PeerPolicyDecision> | PeerPolicyDecision;

export interface PeerAuditEvent {
    readonly event:
        | "peer.grant.issued"
        | "peer.grant.denied"
        | "peer.grant.revoked"
        | "peer.gateway.forwarded"
        | "peer.gateway.denied";
    readonly timestamp: string;
    readonly grantId?: string;
    readonly initiatorHost: Host;
    readonly targetHost: Host;
    readonly ports?: readonly PortName[];
    readonly reason?: string;
}

export interface PeerOfferRequest {
    readonly initiatorHost: Host;
    readonly targetHost: Host;
    readonly allowedPorts: readonly PortName[];
    readonly offerSdp: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
}

export interface PeerOfferResponse {
    readonly grant: PeerGrant;
    readonly answerSdp: string;
}

export interface PeerDiscoveryInfo {
    readonly host: Host;
    readonly online: boolean;
    readonly kind?: PeerNodeKind;
    readonly instance?: string;
    readonly peerDirect: boolean;
}

export interface PeerCoordinatorOptions {
    readonly defaultTtlMs?: number;
    readonly policy?: PeerPolicyEvaluator;
    readonly onAudit?: (event: PeerAuditEvent) => void;
    readonly now?: () => number;
}

const DEFAULT_GRANT_TTL_MS = 10 * 60_000;
const CLIENT_ALLOWED_DIRECT_PORTS = new Set<PortName>(["terminal"]);
// Data-plane ports only; the `peer` management port is strictly restricted to
// the authenticated Control Gateway and is never granted to direct peers.
const WORKER_ALLOWED_DIRECT_PORTS = new Set<PortName>([
    "artifact",
    "terminal",
    "network",
]);

export function defaultPeerPolicy(input: {
    readonly initiator: PeerNodeEntry;
    readonly target: PeerNodeEntry;
    readonly requestedPorts: readonly PortName[];
    readonly metadata?: Readonly<Record<string, unknown>>;
}): PeerPolicyDecision {
    if (input.requestedPorts.length === 0) {
        return { allowed: false, reason: "At least one port must be requested." };
    }
    if (input.target.kind !== "worker") {
        return {
            allowed: false,
            reason: `Direct peer target ${input.target.host} (${input.target.kind}) is not a worker.`,
        };
    }
    const allowlist =
        input.initiator.kind === "worker"
            ? WORKER_ALLOWED_DIRECT_PORTS
            : CLIENT_ALLOWED_DIRECT_PORTS;
    const denied = input.requestedPorts.filter((port) => !allowlist.has(port));
    if (denied.length > 0) {
        return {
            allowed: false,
            reason: `Peer policy denies port(s) [${denied.join(", ")}] from ${input.initiator.kind} to ${input.target.kind}.`,
        };
    }
    return {
        allowed: true,
        allowedPorts: [...new Set(input.requestedPorts)],
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    };
}

type GrantRecord =
    | { readonly status: "pending"; readonly grant: PeerGrant }
    | { readonly status: "active"; readonly grant: PeerGrant };

export class PeerCoordinator {
    readonly #nodes = new Map<Host, PeerNodeEntry>();
    readonly #grants = new Map<string, GrantRecord>();
    readonly #revokedGrants = new Set<string>();
    readonly #inflightPairs = new Map<string, Host>();
    readonly #audit: PeerAuditEvent[] = [];
    readonly #defaultTtlMs: number;
    readonly #policy: PeerPolicyEvaluator;
    readonly #onAudit?: (event: PeerAuditEvent) => void;
    readonly #now: () => number;

    constructor(options: PeerCoordinatorOptions = {}) {
        this.#defaultTtlMs = options.defaultTtlMs ?? DEFAULT_GRANT_TTL_MS;
        this.#policy = options.policy ?? defaultPeerPolicy;
        this.#onAudit = options.onAudit;
        this.#now = options.now ?? (() => Date.now());
    }

    registerNode(entry: Omit<PeerNodeEntry, "connectedAt"> & { connectedAt?: number }): () => void {
        const existing = this.#nodes.get(entry.host);
        if (existing !== undefined) {
            const sameOwner =
                entry.ownerToken !== undefined &&
                existing.ownerToken !== undefined &&
                entry.ownerToken === existing.ownerToken;
            const allowReplaceUnowned =
                entry.ownerToken === undefined &&
                existing.ownerToken === undefined &&
                existing.kind === entry.kind;
            if (!sameOwner && !allowReplaceUnowned) {
                throw new Error(
                    `Peer host ${entry.host} is already owned by another active session.`,
                );
            }
        }
        const record: PeerNodeEntry = {
            ...entry,
            connectedAt: entry.connectedAt ?? this.#now(),
        };
        this.#nodes.set(record.host, record);
        return () => {
            if (this.#nodes.get(record.host) === record) {
                this.unregisterNode(
                    record.host,
                    "Peer node disconnected.",
                    record.ownerToken,
                );
            }
        };
    }

    unregisterNode(
        host: Host,
        reason = "Peer node unregistered.",
        expectedOwnerToken?: string,
    ): boolean {
        const existing = this.#nodes.get(host);
        if (existing === undefined) return false;
        if (
            expectedOwnerToken !== undefined &&
            existing.ownerToken !== undefined &&
            existing.ownerToken !== expectedOwnerToken
        ) {
            // Stale connection disconnect must never evict a newer session owning `host`.
            return false;
        }
        this.#nodes.delete(host);
        this.revokeByHost(host, reason);
        return true;
    }

    node(host: Host): PeerNodeEntry | undefined {
        return this.#nodes.get(host);
    }

    discover(targetHost: Host): PeerDiscoveryInfo {
        const node = this.#nodes.get(targetHost);
        if (node === undefined) {
            return { host: targetHost, online: false, peerDirect: false };
        }
        const online = node.isOnline === undefined ? true : node.isOnline();
        return {
            host: node.host,
            online,
            kind: node.kind,
            ...(node.instance === undefined ? {} : { instance: node.instance }),
            peerDirect:
                online &&
                node.capabilities.includes("peer_direct") &&
                node.acceptOffer !== undefined,
        };
    }

    listNodes(): readonly PeerDiscoveryInfo[] {
        return [...this.#nodes.values()].map((node) => this.discover(node.host));
    }

    activeGrants(host?: Host): readonly PeerGrant[] {
        this.#pruneExpired();
        const grants = [...this.#grants.values()]
            .filter((record) => record.status === "active")
            .map((record) => record.grant);
        if (host === undefined) return grants;
        return grants.filter(
            (g) => g.initiatorHost === host || g.targetHost === host,
        );
    }

    auditLog(): readonly PeerAuditEvent[] {
        return [...this.#audit];
    }

    async exchangeOffer(request: PeerOfferRequest): Promise<PeerOfferResponse> {
        this.#pruneExpired();
        if (request.initiatorHost === request.targetHost) {
            throw new Error("Cannot establish a direct peer route to self.");
        }
        if (request.offerSdp.trim().length === 0) {
            throw new Error("Offer SDP must be non-empty.");
        }
        const initiator = this.#nodes.get(request.initiatorHost);
        if (initiator === undefined || initiator.isOnline?.() === false) {
            this.#recordAudit({
                event: "peer.grant.denied",
                initiatorHost: request.initiatorHost,
                targetHost: request.targetHost,
                ports: request.allowedPorts,
                reason: `Initiator ${request.initiatorHost} is offline or not registered.`,
            });
            throw new Error(`Initiator host ${request.initiatorHost} is offline or not registered.`);
        }
        const target = this.#nodes.get(request.targetHost);
        if (target === undefined || target.isOnline?.() === false) {
            this.#recordAudit({
                event: "peer.grant.denied",
                initiatorHost: request.initiatorHost,
                targetHost: request.targetHost,
                ports: request.allowedPorts,
                reason: `Target ${request.targetHost} is offline.`,
            });
            throw new Error(`Target host ${request.targetHost} is offline.`);
        }
        if (
            !target.capabilities.includes("peer_direct") ||
            target.acceptOffer === undefined
        ) {
            this.#recordAudit({
                event: "peer.grant.denied",
                initiatorHost: request.initiatorHost,
                targetHost: request.targetHost,
                ports: request.allowedPorts,
                reason: `Target ${request.targetHost} does not support peer_direct.`,
            });
            throw new Error(
                `Target host ${request.targetHost} does not support direct peer links.`,
            );
        }

        const decision = await this.#policy({
            initiator,
            target,
            requestedPorts: request.allowedPorts,
            metadata: request.metadata,
        });
        if (!decision.allowed) {
            this.#recordAudit({
                event: "peer.grant.denied",
                initiatorHost: request.initiatorHost,
                targetHost: request.targetHost,
                ports: request.allowedPorts,
                reason: decision.reason,
            });
            throw new Error(decision.reason);
        }

        // Strict per-pair mutual exclusion & deterministic glare arbitration:
        // at most one offer exchange may be in flight for an unordered pair
        // `{initiatorHost, targetHost}` at any instant.
        const key = canonicalPairKey(request.initiatorHost, request.targetHost);
        const existingInitiator = this.#inflightPairs.get(key);
        if (existingInitiator !== undefined) {
            throw new Error(
                `Peer glare conflict: offer from ${existingInitiator} is already in flight for pair ${key}.`,
            );
        }

        this.#inflightPairs.set(key, request.initiatorHost);
        const grantId = randomUUID();
        try {
            // Re-verify node liveness after async policy evaluation.
            if (
                this.#nodes.get(request.initiatorHost) !== initiator ||
                this.#nodes.get(request.targetHost) !== target ||
                initiator.isOnline?.() === false ||
                target.isOnline?.() === false
            ) {
                throw new Error(
                    "Peer node disconnected or was replaced during policy evaluation.",
                );
            }
            // Strip any untrusted client-supplied seqOffset/terminalScope and,
            // when the target exposes a Control-authoritative terminal scope
            // resolver, validate & inject authoritative terminalScope metadata.
            let grantMetadata: Record<string, unknown> | undefined =
                decision.metadata === undefined
                    ? undefined
                    : Object.fromEntries(
                          Object.entries(decision.metadata).filter(
                              ([k]) => k !== "seqOffset" && k !== "terminalScope",
                          ),
                      );
            if (
                decision.allowedPorts.includes("terminal") &&
                target.resolveTerminalScope !== undefined
            ) {
                const hasTerminalId =
                    typeof grantMetadata?.terminalId === "string" &&
                    grantMetadata.terminalId.length > 0;
                if (!hasTerminalId && initiator.kind !== "worker") {
                    throw new Error(
                        "Terminal direct peer offer requires metadata.terminalId.",
                    );
                }
                if (hasTerminalId) {
                    const terminalScope = target.resolveTerminalScope({
                        terminalId: grantMetadata!.terminalId as string,
                        ...(typeof grantMetadata!.generation === "number"
                            ? { generation: grantMetadata!.generation }
                            : {}),
                        ...(typeof grantMetadata!.takeover === "boolean"
                            ? { takeover: grantMetadata!.takeover }
                            : {}),
                    });
                    grantMetadata = {
                        ...grantMetadata,
                        seqOffset: terminalScope.seqOffset,
                        terminalScope,
                    };
                }
            }
            const grant: PeerGrant = {
                grantId,
                initiatorHost: request.initiatorHost,
                targetHost: request.targetHost,
                allowedPorts: [...decision.allowedPorts],
                expiresAt: this.#now() + (decision.ttlMs ?? this.#defaultTtlMs),
                sessionSecret: randomBytes(32).toString("base64url"),
                ...(grantMetadata === undefined
                    ? {}
                    : { metadata: grantMetadata }),
            };
            this.#grants.set(grantId, { status: "pending", grant });
            const accepted = await target.acceptOffer(
                grant,
                request.offerSdp,
                request.signal,
            );
            // Re-verify after async target.acceptOffer: if either node
            // disconnected/replaced or this grant was revoked mid-flight,
            // do NOT register it and immediately clean up target.
            if (
                this.#revokedGrants.has(grantId) ||
                this.#grants.get(grantId)?.status !== "pending" ||
                this.#nodes.get(request.initiatorHost) !== initiator ||
                this.#nodes.get(request.targetHost) !== target ||
                initiator.isOnline?.() === false ||
                target.isOnline?.() === false
            ) {
                this.#markRevoked(grantId);
                try {
                    const res = target.revokeGrant?.(
                        grantId,
                        "Peer grant invalidated during issuance.",
                    );
                    if (res instanceof Promise) void res.catch(() => undefined);
                } catch {
                    // Best-effort cleanup.
                }
                throw new Error(
                    `Peer grant ${grantId} invalidated because a participant disconnected or revoked during issuance.`,
                );
            }
            this.#grants.set(grant.grantId, { status: "active", grant });
            this.#recordAudit({
                event: "peer.grant.issued",
                grantId: grant.grantId,
                initiatorHost: grant.initiatorHost,
                targetHost: grant.targetHost,
                ports: grant.allowedPorts,
            });
            return { grant, answerSdp: accepted.answerSdp };
        } finally {
            if (this.#grants.get(grantId)?.status === "pending") {
                this.#grants.delete(grantId);
            }
            if (this.#inflightPairs.get(key) === request.initiatorHost) {
                this.#inflightPairs.delete(key);
            }
        }
    }

    revokeGrant(grantId: string, reason = "Revoked by Control."): boolean {
        this.#markRevoked(grantId);
        const record = this.#grants.get(grantId);
        if (record === undefined) return false;
        this.#grants.delete(grantId);
        this.#notifyRevoked(record.grant, reason);
        return true;
    }

    revokeByHost(host: Host, reason = "Peer host disconnected."): number {
        let count = 0;
        for (const [grantId, record] of [...this.#grants]) {
            const { grant } = record;
            if (grant.initiatorHost === host || grant.targetHost === host) {
                this.#markRevoked(grantId);
                this.#grants.delete(grantId);
                this.#notifyRevoked(grant, reason);
                count++;
            }
        }
        return count;
    }

    revokeWhere(
        predicate: (grant: PeerGrant) => boolean,
        reason = "Peer grant invalidated.",
    ): number {
        let count = 0;
        for (const [grantId, record] of [...this.#grants]) {
            if (record.status === "active" && predicate(record.grant)) {
                this.#markRevoked(grantId);
                this.#grants.delete(grantId);
                this.#notifyRevoked(record.grant, reason);
                count++;
            }
        }
        return count;
    }

    /**
     * Resolves Control-authoritative terminal direct scope (including `seqOffset`)
     * for an online target worker host.
     */
    resolveTerminalScope(
        targetHost: Host,
        input: {
            readonly terminalId: string;
            readonly generation?: number;
            readonly takeover?: boolean;
        },
    ): PeerTerminalScope {
        const target = this.#nodes.get(targetHost);
        if (target === undefined || target.isOnline?.() === false) {
            throw new Error(`Target host ${targetHost} is offline.`);
        }
        if (target.resolveTerminalScope === undefined) {
            throw new Error(
                `Target host ${targetHost} does not provide terminal scope resolution.`,
            );
        }
        return target.resolveTerminalScope(input);
    }

    /**
     * Terminal attach through the authenticated Gateway must use the same
     * authoritative sequence coordinates as direct attach. Gateway access
     * does not require a Direct Grant, so resolve the scope per stream open.
     */
    prepareGatewayTerminalAttach(targetHost: Host, payload: unknown): Record<string, unknown> {
        if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
            throw new Error("Terminal attach payload must be an object.");
        }
        const input = payload as Record<string, unknown>;
        if (typeof input.terminalId !== "string" || input.terminalId.length === 0 ||
            typeof input.generation !== "number" || !Number.isSafeInteger(input.generation) ||
            input.generation < 0 ||
            (input.takeover !== undefined && typeof input.takeover !== "boolean")) {
            throw new Error("Invalid terminal attach scope.");
        }
        const scope = this.resolveTerminalScope(targetHost, {
            terminalId: input.terminalId,
            generation: input.generation,
            ...(input.takeover === undefined ? {} : { takeover: input.takeover }),
        });
        if (input.takeover === true && !scope.allowTakeover) {
            throw new Error("Terminal takeover is not authorized.");
        }
        return {
            ...input,
            terminalId: scope.terminalId,
            generation: scope.generation,
            seqOffset: scope.seqOffset,
        };
    }

    /**
     * Orchestrates an active Worker-to-Worker (or peer-to-peer) direct link
     * end-to-end: initiator `peer.dial` -> Control policy/glare arbitration &
     * target `peer.acceptOffer` -> initiator `peer.completeDial`.
     */
    async connectPeers(input: {
        readonly initiatorHost: Host;
        readonly targetHost: Host;
        readonly allowedPorts: readonly PortName[];
        readonly stunServers?: readonly string[];
        readonly metadata?: Readonly<Record<string, unknown>>;
        readonly signal?: AbortSignal;
    }): Promise<PeerOfferResponse & { readonly state: "active" }> {
        const initiator = this.#nodes.get(input.initiatorHost);
        if (
            initiator === undefined ||
            initiator.isOnline?.() === false ||
            initiator.dialOffer === undefined ||
            initiator.completeDial === undefined
        ) {
            throw new Error(
                `Initiator host ${input.initiatorHost} does not support active peer dialing.`,
            );
        }
        const { dialId, offerSdp } = await initiator.dialOffer(
            input.stunServers,
            input.signal,
        );
        let exchanged: PeerOfferResponse;
        try {
            exchanged = await this.exchangeOffer({
                initiatorHost: input.initiatorHost,
                targetHost: input.targetHost,
                allowedPorts: input.allowedPorts,
                offerSdp,
                metadata: input.metadata,
                signal: input.signal,
            });
        } catch (error) {
            try {
                const cancelled = initiator.cancelDial?.(dialId);
                if (cancelled instanceof Promise) void cancelled.catch(() => undefined);
            } catch {
                // Best-effort pending dial cleanup.
            }
            throw error;
        }
        try {
            await initiator.completeDial(
                dialId,
                exchanged.grant,
                exchanged.answerSdp,
                input.signal,
            );
            return { ...exchanged, state: "active" };
        } catch (error) {
            this.revokeGrant(
                exchanged.grant.grantId,
                "Initiator failed to complete active peer dial.",
            );
            throw error;
        }
    }

    /**
     * Authorizes Control Gateway fallback forwarding between two hosts for a
     * destination port using the same policy boundary as direct peer links.
     * When `options.isReply` is true, evaluates policy in the reverse direction
     * so Worker -> Client responses over Control Gateway are permitted symmetrically.
     */
    async authorizeGatewayForward(
        sourceHost: Host,
        destHost: Host,
        destPort: PortName,
        options?: { readonly isReply?: boolean },
    ): Promise<{ readonly allowed: boolean; readonly reason?: string }> {
        this.#pruneExpired();
        if (destHost === "*") {
            const reason = "Control Gateway does not permit wildcard broadcast forwarding.";
            this.#recordAudit({
                event: "peer.gateway.denied",
                initiatorHost: sourceHost,
                targetHost: destHost,
                ports: [destPort],
                reason,
            });
            return { allowed: false, reason };
        }
        // 0. Both endpoints must be registered and currently online.
        const sourceNode = this.#nodes.get(sourceHost);
        const destNode = this.#nodes.get(destHost);
        if (
            sourceNode === undefined ||
            sourceNode.isOnline?.() === false ||
            destNode === undefined ||
            destNode.isOnline?.() === false
        ) {
            const reason =
                sourceNode === undefined || sourceNode.isOnline?.() === false
                    ? `Host ${sourceHost} is offline or not registered.`
                    : `Host ${destHost} is offline.`;
            this.#recordAudit({
                event: "peer.gateway.denied",
                initiatorHost: sourceHost,
                targetHost: destHost,
                ports: [destPort],
                reason,
            });
            return { allowed: false, reason };
        }
        // 1. If an active grant already covers (sourceHost <-> destHost, destPort), allow.
        for (const record of this.#grants.values()) {
            if (record.status !== "active") continue;
            const { grant } = record;
            const matchesPair =
                (grant.initiatorHost === sourceHost && grant.targetHost === destHost) ||
                (grant.initiatorHost === destHost && grant.targetHost === sourceHost);
            if (matchesPair && grant.allowedPorts.includes(destPort)) {
                this.#recordAudit({
                    event: "peer.gateway.forwarded",
                    grantId: grant.grantId,
                    initiatorHost: sourceHost,
                    targetHost: destHost,
                    ports: [destPort],
                });
                return { allowed: true };
            }
        }
        // 2. Otherwise evaluate policy dynamically for initial gateway fallback before upgrade.
        const initiator = options?.isReply ? destNode : sourceNode;
        const target = options?.isReply ? sourceNode : destNode;
        const decision = await this.#policy({
            initiator,
            target,
            requestedPorts: [destPort],
        });
        if (!decision.allowed) {
            this.#recordAudit({
                event: "peer.gateway.denied",
                initiatorHost: sourceHost,
                targetHost: destHost,
                ports: [destPort],
                reason: decision.reason,
            });
            return { allowed: false, reason: decision.reason };
        }
        this.#recordAudit({
            event: "peer.gateway.forwarded",
            initiatorHost: sourceHost,
            targetHost: destHost,
            ports: [destPort],
        });
        return { allowed: true };
    }

    #notifyRevoked(grant: PeerGrant, reason: string): void {
        this.#recordAudit({
            event: "peer.grant.revoked",
            grantId: grant.grantId,
            initiatorHost: grant.initiatorHost,
            targetHost: grant.targetHost,
            ports: grant.allowedPorts,
            reason,
        });
        for (const host of [grant.initiatorHost, grant.targetHost]) {
            const node = this.#nodes.get(host);
            if (node?.revokeGrant !== undefined) {
                try {
                    const result = node.revokeGrant(grant.grantId, reason);
                    if (result instanceof Promise) {
                        void result.catch(() => undefined);
                    }
                } catch {
                    // Best-effort notification.
                }
            }
        }
    }

    #markRevoked(grantId: string): void {
        this.#revokedGrants.add(grantId);
        if (this.#revokedGrants.size > 1000) {
            const oldest = this.#revokedGrants.values().next().value;
            if (oldest !== undefined) this.#revokedGrants.delete(oldest);
        }
    }

    #pruneExpired(): void {
        const now = this.#now();
        for (const [grantId, record] of [...this.#grants]) {
            if (record.status === "active" && now >= record.grant.expiresAt) {
                this.#grants.delete(grantId);
                this.#notifyRevoked(record.grant, "Peer grant expired.");
            }
        }
    }

    #recordAudit(
        event: Omit<PeerAuditEvent, "timestamp">,
    ): void {
        const record: PeerAuditEvent = {
            ...event,
            timestamp: new Date(this.#now()).toISOString(),
        };
        this.#audit.push(record);
        if (this.#audit.length > 500) {
            this.#audit.splice(0, this.#audit.length - 500);
        }
        this.#onAudit?.(record);
    }
}

export function canonicalPairKey(left: Host, right: Host): string {
    return left < right ? `${left}\u0000${right}` : `${right}\u0000${left}`;
}
