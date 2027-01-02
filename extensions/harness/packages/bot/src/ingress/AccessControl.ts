import { randomBytes } from "node:crypto";

import type {
    BotPrincipalCapabilities,
    BotPrincipalRole,
    ChannelChatType,
} from "@portable-devshell/harness-contracts";
import type { InboundEnvelope } from "../adapters/ChannelAdapter.js";

export interface PairingChallenge {
    readonly code: string;
    readonly botId: string;
    readonly platformUserId: string;
    readonly displayName?: string;
    readonly chatType: ChannelChatType;
    readonly externalChatId: string;
    readonly topicId: string;
    lastText?: string;
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly maxAttempts: number;
    attempts: number;
    status: "pending" | "approved" | "revoked" | "expired";
}

export interface AccessPolicyConfig {
    readonly dmPolicy: "open" | "allowlist" | "pairing" | "blocklist" | "disabled";
    readonly groupPolicy: "open" | "allowlist" | "blocklist" | "disabled";
    readonly requireMentionInGroup: boolean;
    /** Explicit switch for pairing code / discovery generation (auto-disabled once an Owner exists unless explicitly enabled). */
    readonly allowPairing?: boolean;
    readonly allowedUserIds?: readonly string[];
    readonly allowedChatIds?: readonly string[];
    readonly blockedUserIds?: readonly string[];
    readonly blockedChatIds?: readonly string[];
    readonly triggerKeywords?: readonly string[];
    readonly pairingTtlMs?: number;
    readonly pairingMaxAttempts?: number;
    readonly rateLimitWindowMs?: number;
    readonly rateLimitMaxEvents?: number;
}

export type AccessDecision =
    | {
          readonly allowed: true;
          readonly role: BotPrincipalRole;
          readonly capabilities?: BotPrincipalCapabilities;
      }
    | {
          readonly allowed: false;
          readonly reason:
              | "self_message"
              | "blocked"
              | "dm_disabled"
              | "rate_limited"
              | "group_disabled"
              | "chat_not_allowed"
              | "mention_required"
              | "user_not_allowed"
              | "pairing_required";
          readonly pairingChallenge?: PairingChallenge;
      };

const DEFAULT_PAIRING_TTL_MS = 10 * 60 * 1_000;
const DEFAULT_PAIRING_MAX_ATTEMPTS = 5;
const DEFAULT_RATE_WINDOW_MS = 10_000;
const DEFAULT_RATE_MAX_EVENTS = 15;
const APPROVAL_FAIL_WINDOW_MS = 10 * 60 * 1_000;
const MAX_APPROVAL_FAILURES = 10;
const MAX_RATE_BUCKETS = 4_096;
const MAX_PAIRINGS = 1_024;

export class AccessControl {
    private readonly pairingsByCode = new Map<string, PairingChallenge>();
    private readonly pairingCodeByUser = new Map<string, string>();
    private readonly revokedUsers = new Set<string>();
    private readonly rateBuckets = new Map<string, number[]>();
    private readonly sustainedBuckets = new Map<string, number[]>();
    private readonly recentMessages = new Map<
        string,
        { readonly text: string; readonly at: number }
    >();
    private readonly approvalFailures = new Map<string, number[]>();
    private readonly nowFn: () => number;

    constructor(now?: () => number) {
        this.nowFn = now ?? (() => Date.now());
    }

    private pruneRateBuckets(now: number, windowMs: number): void {
        if (this.rateBuckets.size <= MAX_RATE_BUCKETS) return;
        const cutoff = now - windowMs;
        for (const [k, stamps] of this.rateBuckets) {
            const kept = stamps.filter((ts) => ts > cutoff);
            if (kept.length === 0) this.rateBuckets.delete(k);
            else this.rateBuckets.set(k, kept);
        }
        while (this.rateBuckets.size > MAX_RATE_BUCKETS) {
            const oldest = this.rateBuckets.keys().next().value;
            if (oldest === undefined) break;
            this.rateBuckets.delete(oldest);
        }
    }

    private prunePairings(now: number): void {
        for (const [code, challenge] of this.pairingsByCode) {
            if (challenge.status !== "pending" || Date.parse(challenge.expiresAt) <= now) {
                if (challenge.status === "pending") challenge.status = "expired";
                this.pairingsByCode.delete(code);
                const uKey = this.userKey(challenge.botId, challenge.platformUserId);
                if (this.pairingCodeByUser.get(uKey) === code) {
                    this.pairingCodeByUser.delete(uKey);
                }
            }
        }
        while (this.pairingsByCode.size > MAX_PAIRINGS) {
            const oldest = this.pairingsByCode.keys().next().value;
            if (oldest === undefined) break;
            const removed = this.pairingsByCode.get(oldest);
            this.pairingsByCode.delete(oldest);
            if (removed) {
                const uKey = this.userKey(removed.botId, removed.platformUserId);
                if (this.pairingCodeByUser.get(uKey) === oldest) {
                    this.pairingCodeByUser.delete(uKey);
                }
            }
        }
    }

    private userKey(botId: string, platformUserId: string): string {
        return `${botId}\0${platformUserId}`;
    }

    private rateKey(botId: string, externalChatId: string, senderId: string): string {
        return `${botId}\0${externalChatId}\0${senderId}`;
    }

    /**
     * Short-window high-frequency anti-loop circuit breaker.
     */
    checkRateLimit(
        botId: string,
        externalChatId: string,
        senderId: string,
        windowMs = DEFAULT_RATE_WINDOW_MS,
        maxEvents = DEFAULT_RATE_MAX_EVENTS,
    ): boolean {
        const now = this.nowFn();
        const key = this.rateKey(botId, externalChatId, senderId);
        const cutoff = now - windowMs;
        const recent = (this.rateBuckets.get(key) ?? []).filter((ts) => ts > cutoff);
        if (recent.length >= maxEvents) {
            this.rateBuckets.set(key, recent);
            return false;
        }
        recent.push(now);
        this.rateBuckets.set(key, recent);
        this.pruneRateBuckets(now, windowMs);
        return true;
    }

    /**
     * Evaluate inbound access: self-filter -> rate-limit -> chat/group mention gate -> principal/pairing gate.
     */
    evaluateInbound(
        envelope: InboundEnvelope,
        policy: AccessPolicyConfig,
        principal?: {
            readonly role: BotPrincipalRole;
            readonly capabilities?: BotPrincipalCapabilities;
            readonly enabled: boolean;
        } | null,
    ): AccessDecision {
        if (envelope.isBotSelf) {
            return { allowed: false, reason: "self_message" };
        }

        // Highest priority: explicit user or chat blacklist -> silent drop.
        if (
            policy.blockedUserIds?.includes(envelope.senderId) ||
            policy.blockedChatIds?.includes(envelope.externalChatId)
        ) {
            return { allowed: false, reason: "blocked" };
        }

        if (
            !this.checkRateLimit(
                envelope.botId,
                envelope.externalChatId,
                envelope.senderId,
                policy.rateLimitWindowMs,
                policy.rateLimitMaxEvents,
            )
        ) {
            return { allowed: false, reason: "rate_limited" };
        }

        const uKey = this.userKey(envelope.botId, envelope.senderId);
        if (this.revokedUsers.has(uKey)) {
            return { allowed: false, reason: "user_not_allowed" };
        }

        const isGroup =
            envelope.chatType === "group" ||
            envelope.chatType === "supergroup" ||
            envelope.chatType === "room" ||
            envelope.chatType === "channel";

        // Anti-spam & anti-bot-loop: drop rapid identical duplicates (4s), light group cooldown for members (3s),
        // and cap sustained rapid exchanges (> 8 msgs / 60s) from non-privileged senders to prevent bot-to-bot loops.
        const normText = envelope.text.trim();
        if (normText && !normText.startsWith("/")) {
            const now = this.nowFn();
            const rKey = this.rateKey(envelope.botId, envelope.externalChatId, envelope.senderId);
            const prev = this.recentMessages.get(rKey);
            const isPrivileged = principal?.role === "owner" || principal?.role === "trusted";
            if (prev) {
                if (prev.text === normText && now - prev.at < 4_000) {
                    return { allowed: false, reason: "rate_limited" };
                }
                if (isGroup && !isPrivileged && now - prev.at < 3_000) {
                    return { allowed: false, reason: "rate_limited" };
                }
            }
            if (!isPrivileged) {
                const cutoff60 = now - 60_000;
                const hits = (this.sustainedBuckets.get(rKey) ?? []).filter((ts) => ts > cutoff60);
                if (hits.length >= 8) {
                    this.sustainedBuckets.set(rKey, hits);
                    return { allowed: false, reason: "rate_limited" };
                }
                hits.push(now);
                this.sustainedBuckets.set(rKey, hits);
                if (this.sustainedBuckets.size > 512) {
                    for (const [k, v] of this.sustainedBuckets) {
                        if (!v.length || v[v.length - 1]! <= cutoff60) {
                            this.sustainedBuckets.delete(k);
                        }
                    }
                }
            }
            this.recentMessages.set(rKey, { text: normText, at: now });
            if (this.recentMessages.size > 512) {
                for (const [k, v] of this.recentMessages) {
                    if (now - v.at > 60_000) this.recentMessages.delete(k);
                }
            }
        }

        if (isGroup) {
            if (policy.groupPolicy === "disabled") {
                return { allowed: false, reason: "group_disabled" };
            }
            if (
                policy.groupPolicy === "allowlist" &&
                (!policy.allowedChatIds ||
                    policy.allowedChatIds.length === 0 ||
                    !policy.allowedChatIds.includes(envelope.externalChatId))
            ) {
                return { allowed: false, reason: "chat_not_allowed" };
            }
            const keywordHit = Boolean(
                policy.triggerKeywords?.some((kw) => {
                    const clean = kw.trim();
                    return clean && normText.toLowerCase().startsWith(clean.toLowerCase());
                }),
            );
            if (policy.requireMentionInGroup && !envelope.isMention && !keywordHit) {
                return { allowed: false, reason: "mention_required" };
            }
        } else if (policy.dmPolicy === "disabled") {
            return { allowed: false, reason: "dm_disabled" };
        }

        if (principal) {
            if (!principal.enabled) {
                return { allowed: false, reason: "user_not_allowed" };
            }
            return {
                allowed: true,
                role: principal.role,
                capabilities: principal.capabilities,
            };
        }

        if (policy.allowedUserIds && policy.allowedUserIds.includes(envelope.senderId)) {
            return { allowed: true, role: "member" };
        }

        if (!isGroup) {
            if (policy.dmPolicy === "open" || policy.dmPolicy === "blocklist") {
                return { allowed: true, role: "member" };
            }
            if (policy.dmPolicy === "pairing" && policy.allowPairing !== false) {
                const challenge = this.issueOrGetPairing(
                    envelope,
                    policy.pairingTtlMs ?? DEFAULT_PAIRING_TTL_MS,
                    policy.pairingMaxAttempts ?? DEFAULT_PAIRING_MAX_ATTEMPTS,
                );
                return {
                    allowed: false,
                    reason: "pairing_required",
                    pairingChallenge: challenge,
                };
            }
            return { allowed: false, reason: "user_not_allowed" };
        }

        // In an enabled/allowed group (open, blocklist, or whitelisted chat), @mentioned members talk as least-privilege `member`.
        if (
            policy.groupPolicy === "open" ||
            policy.groupPolicy === "blocklist" ||
            policy.groupPolicy === "allowlist"
        ) {
            return { allowed: true, role: "member" };
        }
        return { allowed: false, reason: "user_not_allowed" };
    }

    issueOrGetPairing(
        envelope: Pick<
            InboundEnvelope,
            "botId" | "senderId" | "senderDisplayName" | "chatType" | "externalChatId" | "topicId"
        > & { readonly text?: string },
        ttlMs = DEFAULT_PAIRING_TTL_MS,
        maxAttempts = DEFAULT_PAIRING_MAX_ATTEMPTS,
    ): PairingChallenge {
        const now = this.nowFn();
        this.prunePairings(now);
        const uKey = this.userKey(envelope.botId, envelope.senderId);
        const existingCode = this.pairingCodeByUser.get(uKey);
        const preview = envelope.text?.trim().slice(0, 120) || undefined;
        if (existingCode) {
            const existing = this.pairingsByCode.get(existingCode);
            if (existing && existing.status === "pending" && Date.parse(existing.expiresAt) > now) {
                if (preview) existing.lastText = preview;
                return existing;
            }
            this.pairingCodeByUser.delete(uKey);
        }

        const code = randomBytes(8).toString("hex").toUpperCase();
        const challenge: PairingChallenge = {
            code,
            botId: envelope.botId,
            platformUserId: envelope.senderId,
            displayName: envelope.senderDisplayName,
            chatType: envelope.chatType,
            externalChatId: envelope.externalChatId,
            topicId: envelope.topicId,
            ...(preview ? { lastText: preview } : {}),
            createdAt: new Date(now).toISOString(),
            expiresAt: new Date(now + ttlMs).toISOString(),
            maxAttempts,
            attempts: 0,
            status: "pending",
        };
        this.pairingsByCode.set(code, challenge);
        this.pairingCodeByUser.set(uKey, code);
        return challenge;
    }

    approvePairing(code: string, scopeKey = "*"): PairingChallenge | null {
        const now = this.nowFn();
        const cutoff = now - APPROVAL_FAIL_WINDOW_MS;
        const fails = (this.approvalFailures.get(scopeKey) ?? []).filter((ts) => ts > cutoff);
        if (fails.length >= MAX_APPROVAL_FAILURES) {
            this.approvalFailures.set(scopeKey, fails);
            return null;
        }
        const normalized = code.replace(/[\s-]+/gu, "").toUpperCase();
        const challenge = this.pairingsByCode.get(normalized);
        if (
            !challenge ||
            challenge.status !== "pending" ||
            Date.parse(challenge.expiresAt) <= now
        ) {
            if (challenge && Date.parse(challenge.expiresAt) <= now) {
                challenge.status = "expired";
                this.pairingsByCode.delete(normalized);
            }
            fails.push(now);
            this.approvalFailures.set(scopeKey, fails);
            return null;
        }
        challenge.attempts += 1;
        if (challenge.attempts > challenge.maxAttempts) {
            challenge.status = "revoked";
            this.pairingsByCode.delete(normalized);
            return null;
        }
        challenge.status = "approved";
        this.pairingsByCode.delete(normalized);
        const uKey = this.userKey(challenge.botId, challenge.platformUserId);
        this.revokedUsers.delete(uKey);
        this.pairingCodeByUser.delete(uKey);
        return challenge;
    }

    revokePairing(code: string): boolean {
        const normalized = code.replace(/[\s-]+/gu, "").toUpperCase();
        const challenge = this.pairingsByCode.get(normalized);
        if (!challenge || challenge.status !== "pending") return false;
        challenge.status = "revoked";
        this.pairingsByCode.delete(normalized);
        const uKey = this.userKey(challenge.botId, challenge.platformUserId);
        this.pairingCodeByUser.delete(uKey);
        return true;
    }

    /**
     * Immediate revocation of a platform user's access (blocks queued/pending actions immediately).
     */
    revokeUser(botId: string, platformUserId: string): void {
        const uKey = this.userKey(botId, platformUserId);
        this.revokedUsers.add(uKey);
        const code = this.pairingCodeByUser.get(uKey);
        if (code) {
            const challenge = this.pairingsByCode.get(code);
            if (challenge) challenge.status = "revoked";
            this.pairingCodeByUser.delete(uKey);
        }
    }

    isUserRevoked(botId: string, platformUserId: string): boolean {
        return this.revokedUsers.has(this.userKey(botId, platformUserId));
    }

    listPendingPairings(botId?: string): readonly PairingChallenge[] {
        const now = this.nowFn();
        const out: PairingChallenge[] = [];
        for (const ch of this.pairingsByCode.values()) {
            if (ch.status === "pending" && Date.parse(ch.expiresAt) <= now) {
                ch.status = "expired";
            }
            if (ch.status !== "pending") continue;
            if (botId && ch.botId !== botId) continue;
            out.push(ch);
        }
        return out;
    }
}
