import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import {
    CREDENTIAL_HEADER,
    toBase64Url,
    type Host,
    type PeerCredential,
    type PeerGrant,
    type PortName,
    type SignedPeerCredential,
} from "@portable-devshell/shared";

/** The authority signs public identity bindings; it never receives private node keys. */
export class PeerTrustAuthority {
    readonly #key = generateKeyPairSync("ec", { namedCurve: "P-256" });
    readonly publicKey: string;

    constructor() {
        const key = this.#key.publicKey.export({ format: "jwk" });
        this.publicKey = toBase64Url(
            Buffer.concat([
                Buffer.of(4),
                Buffer.from(key.x!, "base64url"),
                Buffer.from(key.y!, "base64url"),
            ]),
        );
    }

    issue(claims: PeerCredential): SignedPeerCredential {
        const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
        const message = `${CREDENTIAL_HEADER}.${payload}`;
        const signature = sign("sha256", Buffer.from(message), {
            key: this.#key.privateKey,
            dsaEncoding: "ieee-p1363",
        });
        return {
            authorityKey: this.publicKey,
            credential: `${message}.${signature.toString("base64url")}`,
        };
    }
}

export type PeerNodeKind = "worker" | "tui" | "cli" | "web";

export interface PeerTerminalScope {
    readonly terminalId: string;
    readonly generation: number;
    readonly allowTakeover: boolean;
    readonly seqOffset: number;
}

export interface CredentialLease extends SignedPeerCredential {
    readonly grantId: string;
    readonly expiresAt: number;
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
    configureTrust?(authorityKey: string): Promise<string>;
    installCredential?(credential: string): Promise<void>;
    revokeCredential?(grantId: string, expiresAt: number): Promise<void>;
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

export type PeerLinkPolicyDecision =
    | {
          readonly allowed: true;
          readonly ttlMs?: number;
      }
    | {
          readonly allowed: false;
          readonly reason: string;
      };

export type PeerLinkPolicyEvaluator = (input: {
    readonly initiator: PeerNodeEntry;
    readonly target: PeerNodeEntry;
}) => Promise<PeerLinkPolicyDecision> | PeerLinkPolicyDecision;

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
    readonly event: "peer.grant.issued" | "peer.grant.denied" | "peer.grant.revoked";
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
    readonly offerSdp: string;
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

export interface PeerDiscoveryCaller {
    readonly host?: Host;
    readonly isLocalAdmin?: boolean;
}

export type PeerVisibilityEvaluator = (input: {
    readonly caller?: PeerNodeEntry;
    readonly target: PeerNodeEntry;
    readonly isLocalAdmin: boolean;
}) => boolean;

export interface PeerCoordinatorOptions {
    readonly defaultTtlMs?: number;
    readonly linkPolicy?: PeerLinkPolicyEvaluator;
    readonly policy?: PeerPolicyEvaluator;
    readonly canDiscover?: PeerVisibilityEvaluator;
    readonly onAudit?: (event: PeerAuditEvent) => void;
    readonly now?: () => number;
}

const DEFAULT_GRANT_TTL_MS = 10 * 60_000;
const CLIENT_ALLOWED_DIRECT_PORTS = new Set<PortName>(["terminal"]);
// Data-plane ports only; the `peer` management port is strictly restricted to
// the authenticated Control Gateway and is never granted to direct peers.
const WORKER_ALLOWED_DIRECT_PORTS = new Set<PortName>(["artifact", "terminal", "network"]);

export function defaultPeerLinkPolicy(input: {
    readonly initiator: PeerNodeEntry;
    readonly target: PeerNodeEntry;
}): PeerLinkPolicyDecision {
    if (input.target.kind !== "worker") {
        return {
            allowed: false,
            reason: `Direct peer target ${input.target.host} (${input.target.kind}) is not a worker.`,
        };
    }
    return { allowed: true };
}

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

export function defaultPeerVisibility(input: {
    readonly caller?: PeerNodeEntry;
    readonly target: PeerNodeEntry;
    readonly isLocalAdmin: boolean;
}): boolean {
    if (input.isLocalAdmin) return true;
    if (input.caller !== undefined && input.caller.host === input.target.host) {
        return true;
    }
    return input.target.kind === "worker";
}

type GrantRecord =
    | { readonly status: "pending"; readonly grant: PeerGrant }
    | { readonly status: "active"; readonly grant: PeerGrant };

export class PeerCoordinator {
    readonly #trust = new PeerTrustAuthority();
    readonly #credentials = new Map<string, PeerCredential>();
    readonly #renewals = new Map<string, Promise<CredentialLease>>();
    readonly #leaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
    readonly #revocationTimers = new Set<ReturnType<typeof setTimeout>>();
    #closed = false;
    readonly #clientKeys = new WeakMap<PeerNodeEntry, string>();
    readonly #workerKeys = new WeakMap<PeerNodeEntry, string>();
    readonly #trustFailed = new WeakSet<PeerNodeEntry>();
    readonly #nodes = new Map<Host, PeerNodeEntry>();
    readonly #grants = new Map<string, GrantRecord>();
    readonly #revokedGrants = new Set<string>();
    readonly #inflightPairs = new Map<string, Host>();
    readonly #audit: PeerAuditEvent[] = [];
    readonly #defaultTtlMs: number;
    readonly #linkPolicy: PeerLinkPolicyEvaluator;
    readonly #policy: PeerPolicyEvaluator;
    readonly #canDiscover: PeerVisibilityEvaluator;
    readonly #onAudit?: (event: PeerAuditEvent) => void;
    readonly #now: () => number;

    constructor(options: PeerCoordinatorOptions = {}) {
        this.#defaultTtlMs = options.defaultTtlMs ?? DEFAULT_GRANT_TTL_MS;
        this.#linkPolicy = options.linkPolicy ?? defaultPeerLinkPolicy;
        this.#policy = options.policy ?? defaultPeerPolicy;
        this.#canDiscover = options.canDiscover ?? defaultPeerVisibility;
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
        if (existing !== undefined) this.revokeByHost(record.host, "Peer registration replaced.");
        this.#nodes.set(record.host, record);
        return () => {
            if (this.#nodes.get(record.host) === record) {
                this.unregisterNode(record.host, "Peer node disconnected.", record.ownerToken);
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

    discover(targetHost: Host, caller?: PeerDiscoveryCaller): PeerDiscoveryInfo {
        const node = this.#nodes.get(targetHost);
        if (node === undefined || !this.#isVisibleTo(node, caller)) {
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
                node.acceptOffer !== undefined &&
                !this.#trustFailed.has(node),
        };
    }

    listNodes(caller?: PeerDiscoveryCaller): readonly PeerDiscoveryInfo[] {
        return [...this.#nodes.values()]
            .filter((node) => this.#isVisibleTo(node, caller))
            .map((node) => this.discover(node.host));
    }

    #isVisibleTo(target: PeerNodeEntry, caller?: PeerDiscoveryCaller): boolean {
        if (caller === undefined) return true;
        const callerNode = caller.host === undefined ? undefined : this.#nodes.get(caller.host);
        return this.#canDiscover({
            caller: callerNode,
            target,
            isLocalAdmin: caller.isLocalAdmin === true,
        });
    }

    activeGrants(host?: Host): readonly PeerGrant[] {
        this.#pruneExpired();
        const grants = [...this.#grants.values()]
            .filter((record) => record.status === "active")
            .map((record) => record.grant);
        if (host === undefined) return grants;
        return grants.filter((g) => g.initiatorHost === host || g.targetHost === host);
    }

    activeCredentials(host?: Host): readonly PeerCredential[] {
        const now = this.#now();
        for (const [id, credential] of this.#credentials)
            if (credential.expiresAt <= now) this.#revokeCredential(id);
        return [...this.#credentials.values()].filter(
            (c) => host === undefined || c.initiatorHost === host || c.targetHost === host,
        );
    }

    auditLog(): readonly PeerAuditEvent[] {
        return [...this.#audit];
    }

    /** Bootstrap the trust epoch on the authenticated Worker management path. */
    async initializeTrust(host: Host): Promise<string> {
        const node = this.#nodes.get(host);
        if (this.#closed || !node?.configureTrust || node.kind !== "worker")
            throw new Error("Worker trust endpoint is unavailable.");
        let key: string;
        try {
            key = await node.configureTrust(this.#trust.publicKey);
        } catch (error) {
            this.#workerKeys.delete(node);
            this.#trustFailed.add(node);
            throw error;
        }
        if (
            !key ||
            Buffer.from(key, "base64url").length !== 32 ||
            Buffer.from(key, "base64url").toString("base64url") !== key
        ) {
            this.#workerKeys.delete(node);
            this.#trustFailed.add(node);
            throw new Error("Invalid secure peer public key.");
        }
        if (this.#closed || this.#nodes.get(host) !== node || node.isOnline?.() === false)
            throw new Error("Worker identity changed while initializing trust.");
        const previous = this.#workerKeys.get(node);
        if (previous !== undefined && previous !== key)
            this.revokeByHost(host, "Worker cryptographic identity changed.");
        this.#trustFailed.delete(node);
        this.#workerKeys.set(node, key);
        return key;
    }

    #denyGrant(request: PeerOfferRequest, reason: string, message = reason): never {
        this.#recordAudit({
            event: "peer.grant.denied",
            initiatorHost: request.initiatorHost,
            targetHost: request.targetHost,
            reason,
        });
        throw new Error(message);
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
            this.#denyGrant(
                request,
                `Initiator ${request.initiatorHost} is offline or not registered.`,
                `Initiator host ${request.initiatorHost} is offline or not registered.`,
            );
        }
        const target = this.#nodes.get(request.targetHost);
        if (target === undefined || target.isOnline?.() === false) {
            this.#denyGrant(
                request,
                `Target ${request.targetHost} is offline.`,
                `Target host ${request.targetHost} is offline.`,
            );
        }
        if (!target.capabilities.includes("peer_direct") || target.acceptOffer === undefined) {
            this.#denyGrant(
                request,
                `Target ${request.targetHost} does not support peer_direct.`,
                `Target host ${request.targetHost} does not support direct peer links.`,
            );
        }

        const decision = await this.#linkPolicy({
            initiator,
            target,
        });
        if (!decision.allowed) {
            this.#denyGrant(request, decision.reason);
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
                throw new Error("Peer node disconnected or was replaced during policy evaluation.");
            }
            const grant: PeerGrant = {
                grantId,
                initiatorHost: request.initiatorHost,
                targetHost: request.targetHost,
                expiresAt: this.#now() + (decision.ttlMs ?? this.#defaultTtlMs),
                sessionSecret: randomBytes(32).toString("base64url"),
            };
            this.#grants.set(grantId, { status: "pending", grant });
            const accepted = await target.acceptOffer(grant, request.offerSdp, request.signal);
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

    /** Authorize an end-to-end operation independently of any physical route. */
    async authorizeCredential(input: {
        readonly initiatorHost: Host;
        readonly targetHost: Host;
        readonly allowedPorts: readonly PortName[];
        readonly publicKey?: string;
        readonly metadata?: Readonly<Record<string, unknown>>;
        readonly signal?: AbortSignal;
    }): Promise<CredentialLease & { terminalScope?: PeerTerminalScope }> {
        const initiator = this.#nodes.get(input.initiatorHost);
        const target = this.#nodes.get(input.targetHost);
        if (
            this.#closed ||
            !initiator ||
            !target ||
            initiator === target ||
            initiator.host === target.instance ||
            initiator.isOnline?.() === false ||
            target.isOnline?.() === false ||
            !target.configureTrust
        )
            throw new Error("Secure peer is unavailable.");
        const decision = await this.#policy({
            initiator,
            target,
            requestedPorts: input.allowedPorts,
            metadata: input.metadata,
        });
        if (!decision.allowed) throw new Error(decision.reason);
        const metadata = { ...decision.metadata };
        delete metadata.terminalScope;
        delete metadata.seqOffset;
        let terminalScope: PeerTerminalScope | undefined;
        if (decision.allowedPorts.includes("terminal")) {
            if (typeof metadata.terminalId === "string" && metadata.terminalId.length > 0) {
                terminalScope = this.resolveTerminalScope(target.host, {
                    terminalId: metadata.terminalId,
                    generation:
                        typeof metadata.generation === "number" ? metadata.generation : undefined,
                    takeover:
                        typeof metadata.takeover === "boolean" ? metadata.takeover : undefined,
                });
                metadata.terminalScope = terminalScope;
            } else if (initiator.kind !== "worker") {
                throw new Error("Terminal credential requires terminalId.");
            }
        }
        const validateKey = (key: string | undefined): string => {
            if (
                !key ||
                Buffer.from(key, "base64url").length !== 32 ||
                Buffer.from(key, "base64url").toString("base64url") !== key
            )
                throw new Error("Invalid secure peer public key.");
            return key;
        };
        const initiatorKey = validateKey(
            initiator.kind === "worker"
                ? await this.initializeTrust(initiator.host)
                : input.publicKey,
        );
        const targetKey = await this.initializeTrust(target.host);
        input.signal?.throwIfAborted();
        if (
            this.#nodes.get(initiator.host) !== initiator ||
            this.#nodes.get(target.host) !== target ||
            initiator.isOnline?.() === false ||
            target.isOnline?.() === false
        )
            throw new Error("Peer identity changed while issuing credential.");
        if (initiator.kind !== "worker") {
            const prior = this.#clientKeys.get(initiator);
            if (prior !== undefined && prior !== initiatorKey)
                throw new Error("Client public key changed within its session.");
            this.#clientKeys.set(initiator, initiatorKey);
        }
        this.activeCredentials();
        const now = this.#now();
        const claims: PeerCredential = {
            grantId: randomUUID(),
            initiatorHost: initiator.host,
            targetHost: target.host,
            initiatorKey,
            targetKey,
            allowedPorts: [...new Set(decision.allowedPorts)],
            expiresAt: now + (decision.ttlMs ?? this.#defaultTtlMs),
            metadata,
        };
        const issued = this.#issueLease(claims);
        this.#credentials.set(claims.grantId, claims);
        try {
            await target.installCredential?.(issued.credential);
            if (initiator.kind === "worker") {
                if (!initiator.installCredential)
                    throw new Error("Worker cannot install credentials.");
                await initiator.installCredential(issued.credential);
            }
            input.signal?.throwIfAborted();
            if (
                this.#nodes.get(initiator.host) !== initiator ||
                this.#nodes.get(target.host) !== target ||
                initiator.isOnline?.() === false ||
                target.isOnline?.() === false ||
                !this.#credentials.has(claims.grantId)
            )
                throw new Error("Peer identity changed while installing credential.");
        } catch (error) {
            this.revokeGrant(claims.grantId);
            throw error;
        }
        this.#scheduleWorkerRenewal(claims);
        return { ...issued, ...(terminalScope === undefined ? {} : { terminalScope }) };
    }

    #issueLease(claims: PeerCredential): CredentialLease {
        return {
            ...this.#trust.issue(claims),
            grantId: claims.grantId,
            expiresAt: claims.expiresAt,
        };
    }

    renewCredential(host: Host, id: string): Promise<CredentialLease> {
        const claims = this.#credentials.get(id);
        if (
            this.#closed ||
            !claims ||
            claims.initiatorHost !== host ||
            claims.expiresAt <= this.#now()
        )
            return Promise.reject(
                new Error("Peer credential expired, revoked, or not owned by caller."),
            );
        const existing = this.#renewals.get(id);
        if (existing) return existing;
        const renewal = this.#renew(claims).finally(() => {
            if (this.#renewals.get(id) === renewal) this.#renewals.delete(id);
        });
        this.#renewals.set(id, renewal);
        return renewal;
    }

    async #renew(claims: PeerCredential): Promise<CredentialLease> {
        const id = claims.grantId;
        const initiator = this.#nodes.get(claims.initiatorHost);
        const target = this.#nodes.get(claims.targetHost);
        const current = () =>
            !this.#closed &&
            this.#credentials.get(id) === claims &&
            initiator !== undefined &&
            target !== undefined &&
            this.#nodes.get(initiator.host) === initiator &&
            this.#nodes.get(target.host) === target &&
            initiator.isOnline?.() !== false &&
            target.isOnline?.() !== false &&
            claims.expiresAt > this.#now();
        try {
            if (!initiator || !target || !current())
                throw new Error("Peer identity is unavailable.");
            const decision = await this.#policy({
                initiator,
                target,
                requestedPorts: claims.allowedPorts,
                metadata: claims.metadata,
            });
            if (
                !decision.allowed ||
                !claims.allowedPorts.every((port) => decision.allowedPorts.includes(port))
            )
                throw new Error("Peer credential is no longer authorized.");
            const scope = claims.metadata?.terminalScope as PeerTerminalScope | undefined;
            if (scope) {
                const live = this.resolveTerminalScope(target.host, {
                    terminalId: scope.terminalId,
                    generation: scope.generation,
                    takeover: scope.allowTakeover,
                });
                if (
                    live.terminalId !== scope.terminalId ||
                    live.generation !== scope.generation ||
                    (scope.allowTakeover && !live.allowTakeover)
                )
                    throw new Error("Terminal authorization changed.");
            }
            const metadata = { ...decision.metadata };
            delete metadata.seqOffset;
            delete metadata.terminalScope;
            if (scope) metadata.terminalScope = scope;
            if (JSON.stringify(metadata) !== JSON.stringify(claims.metadata ?? {}))
                throw new Error("Peer credential scope changed.");
            if (!current()) throw new Error("Peer credential is no longer active.");
            const ttl = decision.ttlMs ?? this.#defaultTtlMs;
            if (claims.expiresAt - this.#now() > ttl)
                throw new Error("Peer credential lifetime policy changed.");
            // A heartbeat may confirm authorization without creating a new lease.
            if (claims.expiresAt - this.#now() > ttl / 2) return this.#issueLease(claims);
            const renewed = { ...claims, expiresAt: this.#now() + ttl };
            const issued = this.#issueLease(renewed);
            // Record the maximum signed lifetime before distribution so a
            // racing revocation retries until the actual token has expired.
            this.#credentials.set(id, renewed);
            await target.installCredential?.(issued.credential);
            if (initiator.kind === "worker") await initiator.installCredential?.(issued.credential);
            if (
                this.#closed ||
                this.#credentials.get(id) !== renewed ||
                this.#nodes.get(initiator.host) !== initiator ||
                this.#nodes.get(target.host) !== target ||
                initiator.isOnline?.() === false ||
                target.isOnline?.() === false ||
                renewed.expiresAt <= this.#now()
            )
                throw new Error("Peer credential revoked during renewal.");
            this.#scheduleWorkerRenewal(renewed);
            return issued;
        } catch (error) {
            this.#revokeCredential(id);
            throw error;
        }
    }

    #scheduleWorkerRenewal(claims: PeerCredential): void {
        const id = claims.grantId;
        clearTimeout(this.#leaseTimers.get(id));
        if (this.#closed || this.#nodes.get(claims.initiatorHost)?.kind !== "worker") return;
        const delay = Math.max(1, Math.ceil((claims.expiresAt - this.#now()) / 2));
        const timer = setTimeout(() => {
            this.#leaseTimers.delete(id);
            void this.renewCredential(claims.initiatorHost, id).then(
                () => {
                    // A clock adjustment may have turned this renewal into a heartbeat.
                    const live = this.#credentials.get(id);
                    if (live && !this.#leaseTimers.has(id)) this.#scheduleWorkerRenewal(live);
                },
                () => this.#revokeCredential(id),
            );
        }, delay);
        timer.unref?.();
        this.#leaseTimers.set(id, timer);
    }

    close(): void {
        this.#closed = true;
        for (const timer of this.#leaseTimers.values()) clearTimeout(timer);
        for (const timer of this.#revocationTimers) clearTimeout(timer);
        this.#leaseTimers.clear();
        this.#revocationTimers.clear();
    }

    ownsCredential(host: Host, id: string): boolean {
        return this.activeCredentials(host).some((c) => c.grantId === id);
    }

    #revokeCredential(id: string): boolean {
        const c = this.#credentials.get(id);
        if (!c) return false;
        this.#credentials.delete(id);
        clearTimeout(this.#leaseTimers.get(id));
        this.#leaseTimers.delete(id);
        for (const host of [c.initiatorHost, c.targetHost]) {
            const node = this.#nodes.get(host);
            if (!node?.revokeCredential) continue;
            let loggedPending = false;
            let retryDelayMs = 1000;
            const scheduleRetry = () => {
                const remaining = c.expiresAt - this.#now();
                if (this.#closed || remaining <= 0 || this.#nodes.get(host) !== node) {
                    return;
                }
                const delay = Math.min(retryDelayMs, Math.max(1, remaining));
                retryDelayMs = Math.min(5000, retryDelayMs * 2);
                const timer = setTimeout(() => {
                    this.#revocationTimers.delete(timer);
                    void deliver();
                }, delay);
                timer.unref?.();
                this.#revocationTimers.add(timer);
            };
            const deliver = async () => {
                if (this.#closed || c.expiresAt <= this.#now() || this.#nodes.get(host) !== node) {
                    return;
                }
                if (node.isOnline?.() === false) {
                    if (!loggedPending) {
                        loggedPending = true;
                        this.#recordAudit({
                            event: "peer.grant.revoked",
                            grantId: id,
                            initiatorHost: c.initiatorHost,
                            targetHost: c.targetHost,
                            reason: `Revocation delivery to ${host} deferred while offline.`,
                        });
                    }
                    scheduleRetry();
                    return;
                }
                try {
                    await node.revokeCredential!(id, c.expiresAt);
                } catch (error) {
                    // The signed lease is the fail-closed upper bound even
                    // if the management link is temporarily unavailable.
                    if (
                        this.#closed ||
                        c.expiresAt <= this.#now() ||
                        this.#nodes.get(host) !== node
                    ) {
                        return;
                    }
                    if (!loggedPending) {
                        loggedPending = true;
                        this.#recordAudit({
                            event: "peer.grant.revoked",
                            grantId: id,
                            initiatorHost: c.initiatorHost,
                            targetHost: c.targetHost,
                            reason: `Revocation delivery to ${host} pending: ${String(error)}`,
                        });
                    }
                    scheduleRetry();
                }
            };
            void deliver();
        }
        return true;
    }

    async revalidatePolicies(reason = "Peer policy changed."): Promise<number> {
        if (this.#closed) return 0;
        this.#pruneExpired();
        this.activeCredentials();
        let revokedCount = 0;

        for (const [id, claims] of [...this.#credentials]) {
            if (this.#closed) return revokedCount;
            if (this.#credentials.get(id) !== claims) continue;
            const initiator = this.#nodes.get(claims.initiatorHost);
            const target = this.#nodes.get(claims.targetHost);
            if (initiator === undefined || target === undefined) {
                this.#markRevoked(id);
                if (this.#revokeCredential(id)) revokedCount++;
                continue;
            }
            let decision: PeerPolicyDecision;
            try {
                decision = await this.#policy({
                    initiator,
                    target,
                    requestedPorts: claims.allowedPorts,
                    metadata: claims.metadata,
                });
            } catch (error) {
                decision = {
                    allowed: false,
                    reason: error instanceof Error ? error.message : String(error),
                };
            }
            if (this.#closed) return revokedCount;
            if (this.#credentials.get(id) !== claims) continue;
            if (
                !decision.allowed ||
                !claims.allowedPorts.every((port) => decision.allowedPorts.includes(port))
            ) {
                this.#markRevoked(id);
                if (this.#revokeCredential(id)) revokedCount++;
            }
        }

        for (const [grantId, record] of [...this.#grants]) {
            if (this.#closed) return revokedCount;
            if (this.#grants.get(grantId) !== record) continue;
            const initiator = this.#nodes.get(record.grant.initiatorHost);
            const target = this.#nodes.get(record.grant.targetHost);
            if (initiator === undefined || target === undefined) {
                if (this.revokeGrant(grantId, reason)) revokedCount++;
                continue;
            }
            let decision: PeerLinkPolicyDecision;
            try {
                decision = await this.#linkPolicy({ initiator, target });
            } catch (error) {
                decision = {
                    allowed: false,
                    reason: error instanceof Error ? error.message : String(error),
                };
            }
            if (this.#closed) return revokedCount;
            if (this.#grants.get(grantId) !== record) continue;
            if (!decision.allowed) {
                if (this.revokeGrant(grantId, decision.reason || reason)) {
                    revokedCount++;
                }
            }
        }

        return revokedCount;
    }

    revokeGrant(grantId: string, reason = "Revoked by Control."): boolean {
        this.#markRevoked(grantId);
        const record = this.#grants.get(grantId);
        if (record === undefined) return this.#revokeCredential(grantId);
        this.#grants.delete(grantId);
        this.#notifyRevoked(record.grant, reason);
        return true;
    }

    revokeByHost(host: Host, reason = "Peer host disconnected."): number {
        let count = 0;
        for (const [id, credential] of this.#credentials)
            if (credential.initiatorHost === host || credential.targetHost === host) {
                if (this.#revokeCredential(id)) count++;
            }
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
     * Orchestrates an active Worker-to-Worker (or peer-to-peer) direct link
     * end-to-end: initiator `peer.dial` -> Control policy/glare arbitration &
     * target `peer.acceptOffer` -> initiator `peer.completeDial`.
     */
    async connectPeers(input: {
        readonly initiatorHost: Host;
        readonly targetHost: Host;
        readonly allowedPorts?: readonly PortName[];
        readonly stunServers?: readonly string[];
        readonly metadata?: Readonly<Record<string, unknown>>;
        readonly signal?: AbortSignal;
    }): Promise<
        PeerOfferResponse & {
            readonly state: "active";
            readonly credentialGrantId?: string;
        }
    > {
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
        let credential: (CredentialLease & { terminalScope?: PeerTerminalScope }) | undefined;
        if (
            initiator.configureTrust &&
            input.allowedPorts !== undefined &&
            input.allowedPorts.length > 0
        ) {
            credential = await this.authorizeCredential({
                initiatorHost: input.initiatorHost,
                targetHost: input.targetHost,
                allowedPorts: input.allowedPorts,
                metadata: input.metadata,
                signal: input.signal,
            });
        }
        const revokeOrphanedCredential = (reason: string) => {
            if (credential !== undefined) {
                this.revokeGrant(credential.grantId, reason);
            }
        };
        let dialId: string;
        let offerSdp: string;
        try {
            ({ dialId, offerSdp } = await initiator.dialOffer(input.stunServers, input.signal));
        } catch (error) {
            revokeOrphanedCredential("Initiator failed to create peer dial offer.");
            throw error;
        }
        let exchanged: PeerOfferResponse;
        try {
            exchanged = await this.exchangeOffer({
                initiatorHost: input.initiatorHost,
                targetHost: input.targetHost,
                offerSdp,
                signal: input.signal,
            });
        } catch (error) {
            revokeOrphanedCredential("Peer offer exchange failed during connectPeers.");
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
            return {
                ...exchanged,
                state: "active",
                ...(credential === undefined ? {} : { credentialGrantId: credential.grantId }),
            };
        } catch (error) {
            revokeOrphanedCredential("Initiator failed to complete active peer dial.");
            this.revokeGrant(
                exchanged.grant.grantId,
                "Initiator failed to complete active peer dial.",
            );
            throw error;
        }
    }

    #notifyRevoked(grant: PeerGrant, reason: string): void {
        this.#recordAudit({
            event: "peer.grant.revoked",
            grantId: grant.grantId,
            initiatorHost: grant.initiatorHost,
            targetHost: grant.targetHost,
            reason,
        });
        for (const host of [grant.initiatorHost, grant.targetHost]) {
            const node = this.#nodes.get(host);
            if (node?.revokeGrant !== undefined && node.isOnline?.() !== false) {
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

    #recordAudit(event: Omit<PeerAuditEvent, "timestamp">): void {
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
