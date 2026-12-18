import { randomBytes, randomUUID } from "node:crypto";
import {
    controlErrorCodes,
    createRemoteError,
    runtimeErrorCodes,
    type ReverseInviteCreateInput,
    type ReverseInviteRecord,
} from "@portable-devshell/shared";
import type { ObjectRegistry, StateNode } from "../../../object/Api.js";
import { openRegistryState } from "../../../object/Public.js";
import { hashSecret, safeHashEquals } from "../credential/Record.js";

const DEFAULT_INVITE_TTL_SECONDS = 24 * 60 * 60;
const MIN_INVITE_TTL_SECONDS = 60;
const MAX_INVITE_TTL_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_MAX_USES = 1;
const MAX_INVITE_USES = 100;
const RESERVATION_TTL_MS = 2 * 60 * 1000;
const STATE_PATH = "/network/reverse/invites";

export interface StoredInviteReservation {
    allocationId?: string;
    commitToken: string;
    expiresAt: string;
    instance?: string;
    prepared?: boolean;
    reservationId: string;
}

interface StoredInviteRecord extends ReverseInviteRecord {
    abortedTokens?: Record<string, true>;
    codeHash: string;
    committedTokens?: Record<string, string>;
    pendingReservations?: StoredInviteReservation[];
    version: 1;
}

export interface CreatedReverseInvite {
    invite: ReverseInviteRecord;
    inviteCode: string;
}

export class ReverseInviteStore {
    readonly #state: StateNode<Record<string, StoredInviteRecord>>;

    constructor(objectRegistry: ObjectRegistry) {
        this.#state = openRegistryState(objectRegistry, STATE_PATH, "network.reverse.invites", {});
    }

    async createInvite(input: ReverseInviteCreateInput = {}): Promise<CreatedReverseInvite> {
        const ttlSeconds = normalizeTtlSeconds(input.ttlSeconds);
        const maxUses = normalizeMaxUses(input.maxUses);
        const label = normalizeLabel(input.label);
        const inviteId = randomUUID();
        const inviteCode = `inv_${randomBytes(24).toString("base64url")}`;
        const now = Date.now();
        const stored: StoredInviteRecord = {
            codeHash: hashSecret(inviteCode),
            codePrefix: inviteCode.slice(0, 12),
            createdAt: new Date(now).toISOString(),
            enrolledInstances: [],
            expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
            inviteId,
            ...(label === undefined ? {} : { label }),
            maxUses,
            revoked: false,
            usedCount: 0,
            version: 1,
        };
        await this.#state.update((records) => ({ ...records, [inviteId]: stored }));
        return { invite: toPublicInvite(stored), inviteCode };
    }

    async listInvites(): Promise<ReverseInviteRecord[]> {
        return Object.values(this.#state.get())
            .map(toPublicInvite)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    async revokeInvite(inviteId: string): Promise<{ inviteId: string; revoked: true }> {
        await this.#state.update((records) => {
            const record = records[inviteId];
            if (record === undefined) {
                throw createRemoteError({
                    code: controlErrorCodes.invalidTarget,
                    details: { inviteId },
                    message: `Reverse invite ${inviteId} was not found.`,
                    retryable: false,
                });
            }
            return record.revoked
                ? records
                : {
                      ...records,
                      [inviteId]: { ...record, revoked: true, revokedAt: new Date().toISOString() },
                  };
        });
        return { inviteId, revoked: true };
    }

    async validateInvite(inviteCode: string): Promise<ReverseInviteRecord> {
        const matched = findByCode(this.#state.get(), inviteCode);
        assertUsable(matched);
        return toPublicInvite(matched);
    }

    async reserveInvite(
        inviteCode: string,
        attemptId?: string,
    ): Promise<{
        aborted?: true;
        allocationId?: string;
        commitToken: string;
        committed?: true;
        instance?: string;
        invite: ReverseInviteRecord;
        inviteId: string;
        reservationId: string;
    }> {
        let result!: {
            aborted?: true;
            allocationId?: string;
            commitToken: string;
            committed?: true;
            instance?: string;
            invite: ReverseInviteRecord;
            inviteId: string;
            reservationId: string;
        };
        await this.#state.update((records) => {
            const matched = findByCode(records, inviteCode);
            const reservationId =
                attemptId === undefined
                    ? randomUUID()
                    : hashSecret(`invite-attempt:${matched.inviteId}:${attemptId}`);
            const commitToken = `${matched.inviteId}.${reservationId}`;
            const current = matched.pendingReservations ?? [];
            const base = {
                commitToken,
                invite: toPublicInvite(matched),
                inviteId: matched.inviteId,
                reservationId,
            };
            const committed = matched.committedTokens?.[commitToken];
            if (committed !== undefined) {
                result = { ...base, instance: committed, committed: true };
                return records;
            }
            if (matched.abortedTokens?.[commitToken]) {
                result = { ...base, aborted: true };
                return records;
            }
            const existing = current.find((e) => e.reservationId === reservationId);
            if (existing !== undefined) {
                if (
                    Date.parse(existing.expiresAt) <= Date.now() ||
                    matched.revoked ||
                    Date.parse(matched.expiresAt) <= Date.now()
                ) {
                    throw invalidInvite("Enrollment reservation is no longer valid.");
                }
                result = {
                    ...base,
                    ...(existing.instance === undefined ? {} : { instance: existing.instance }),
                    ...(existing.allocationId === undefined
                        ? {}
                        : { allocationId: existing.allocationId }),
                };
                return records;
            }
            assertUsable(matched);
            const next: StoredInviteRecord = {
                ...matched,
                pendingReservations: [
                    ...current,
                    {
                        allocationId: reservationId,
                        commitToken,
                        expiresAt: new Date(Date.now() + RESERVATION_TTL_MS).toISOString(),
                        reservationId,
                    },
                ],
            };
            result = {
                commitToken,
                invite: toPublicInvite(next),
                inviteId: next.inviteId,
                reservationId,
                allocationId: reservationId,
            };
            return { ...records, [matched.inviteId]: next };
        });
        return result;
    }

    async bindReservationInstance(
        inviteId: string,
        reservationId: string,
        instanceName: string,
        prepared = false,
    ): Promise<void> {
        await this.#state.update((records) => {
            const record = records[inviteId];
            if (record === undefined) throw invalidInvite("Reverse invite was removed.");
            const current = record.pendingReservations ?? [];
            const found = current.find((e) => e.reservationId === reservationId);
            if (record.revoked) throw invalidInvite("Reverse invite has been revoked.");
            if (Date.parse(record.expiresAt) <= Date.now())
                throw invalidInvite("Reverse invite has expired.");
            if (found === undefined || Date.parse(found.expiresAt) <= Date.now())
                throw invalidInvite("Reverse invite reservation is no longer valid or expired.");
            if (found.instance !== undefined && found.instance !== instanceName)
                throw invalidInvite("Enrollment reservation already owns another Instance.");
            return {
                ...records,
                [inviteId]: {
                    ...record,
                    pendingReservations: current.map((e) =>
                        e.reservationId === reservationId
                            ? {
                                  ...e,
                                  instance: instanceName,
                                  ...(prepared ? { prepared: true } : {}),
                              }
                            : e,
                    ),
                },
            };
        });
    }

    async commitByToken(
        commitToken: string,
        verifyOwnership?: (instance: string, allocationId: string) => Promise<boolean>,
    ): Promise<{ committed: true; instance: string }> {
        const parts = parseCommitToken(commitToken);
        if (parts === undefined) throw invalidInvite("Enrollment commit token is invalid.");
        const initial = this.#state.get()[parts.inviteId];
        if (initial === undefined) throw invalidInvite("Reverse invite was removed.");
        const preCommitted = initial.committedTokens?.[commitToken];
        if (preCommitted !== undefined) return { committed: true, instance: preCommitted };
        if (initial.abortedTokens?.[commitToken]) {
            throw createRemoteError({
                code: runtimeErrorCodes.reverseInviteAttemptAborted,
                message: "Enrollment attempt was cancelled or expired.",
                retryable: false,
            });
        }
        const preFound = pruneExpiredReservations(initial.pendingReservations).find(
            (e) => e.reservationId === parts.reservationId,
        );
        if (
            preFound?.instance !== undefined &&
            preFound.allocationId !== undefined &&
            preFound.prepared === true
        ) {
            if (
                verifyOwnership === undefined ||
                !(await verifyOwnership(preFound.instance, preFound.allocationId))
            ) {
                throw invalidInvite(
                    "Enrollment no longer owns its prepared Instance and credential.",
                );
            }
        }
        let instance = "";
        await this.#state.update((records) => {
            const record = records[parts.inviteId];
            if (record === undefined) throw invalidInvite("Reverse invite was removed.");
            const alreadyCommitted = record.committedTokens?.[commitToken];
            if (alreadyCommitted !== undefined) {
                instance = alreadyCommitted;
                return records;
            }
            if (record.abortedTokens?.[commitToken]) {
                throw createRemoteError({
                    code: runtimeErrorCodes.reverseInviteAttemptAborted,
                    message: "Enrollment attempt was cancelled or expired.",
                    retryable: false,
                });
            }
            const found = pruneExpiredReservations(record.pendingReservations).find(
                (e) => e.reservationId === parts.reservationId,
            );
            if (
                found === undefined ||
                found.instance === undefined ||
                (found.allocationId !== undefined && found.prepared !== true)
            ) {
                throw invalidInvite("Enrollment commit token is invalid or expired.");
            }
            if (record.revoked) throw invalidInvite("Reverse invite has been revoked.");
            if (Date.parse(record.expiresAt) <= Date.now())
                throw invalidInvite("Reverse invite has expired.");
            if (record.usedCount >= record.maxUses)
                throw invalidInvite("Reverse invite usage limit has been reached.");
            instance = found.instance;
            return {
                ...records,
                [parts.inviteId]: {
                    ...record,
                    committedTokens: {
                        ...(record.committedTokens ?? {}),
                        [commitToken]: found.instance,
                    },
                    enrolledInstances: [...record.enrolledInstances, found.instance],
                    pendingReservations: (record.pendingReservations ?? []).filter(
                        (e) => e.reservationId !== parts.reservationId,
                    ),
                    usedCount: record.usedCount + 1,
                },
            };
        });
        return { committed: true, instance };
    }

    async abortByToken(
        commitToken: string,
    ): Promise<{ aborted: boolean; committed?: true; instance?: string }> {
        const parts = parseCommitToken(commitToken);
        if (parts === undefined) return { aborted: false };
        let result: { aborted: boolean; committed?: true; instance?: string } = { aborted: false };
        await this.#state.update((records) => {
            const record = records[parts.inviteId];
            if (record === undefined) return records;
            const committedInstance = record.committedTokens?.[commitToken];
            if (committedInstance !== undefined) {
                result = { aborted: false, committed: true, instance: committedInstance };
                return records;
            }
            const current = record.pendingReservations ?? [];
            const found = current.find((e) => e.reservationId === parts.reservationId);
            if (found === undefined) {
                result = { aborted: record.abortedTokens?.[commitToken] === true };
                return records;
            }
            result = {
                aborted: true,
                ...(found.instance === undefined ? {} : { instance: found.instance }),
            };
            return {
                ...records,
                [parts.inviteId]: {
                    ...record,
                    abortedTokens: { ...(record.abortedTokens ?? {}), [commitToken]: true },
                    pendingReservations: current.map((e) =>
                        e === found ? { ...e, expiresAt: new Date(0).toISOString() } : e,
                    ),
                },
            };
        });
        return result;
    }

    async reapExpiredReservations(): Promise<
        Array<StoredInviteReservation & { inviteId: string }>
    > {
        const expired: Array<StoredInviteReservation & { inviteId: string }> = [];
        await this.#state.update((records) => {
            const now = Date.now();
            const nextRecords: Record<string, StoredInviteRecord> = { ...records };
            let anyChanged = false;
            for (const record of Object.values(records)) {
                const current = record.pendingReservations ?? [];
                const abortedTokens = { ...(record.abortedTokens ?? {}) };
                let changed = false;
                const pendingReservations = current.map((entry) => {
                    if (
                        Date.parse(entry.expiresAt) > now &&
                        !record.revoked &&
                        Date.parse(record.expiresAt) > now
                    )
                        return entry;
                    expired.push({ ...entry, inviteId: record.inviteId });
                    if (!abortedTokens[entry.commitToken] || Date.parse(entry.expiresAt) > now)
                        changed = true;
                    abortedTokens[entry.commitToken] = true;
                    return { ...entry, expiresAt: new Date(0).toISOString() };
                });
                if (changed) {
                    anyChanged = true;
                    nextRecords[record.inviteId] = {
                        ...record,
                        abortedTokens,
                        pendingReservations,
                    };
                }
            }
            return anyChanged ? nextRecords : records;
        });
        return expired;
    }

    async releaseReservation(inviteId: string, reservationId: string): Promise<void> {
        await this.#state.update((records) => {
            const record = records[inviteId];
            if (record === undefined) return records;
            const current = record.pendingReservations ?? [];
            const remaining = current.filter((e) => e.reservationId !== reservationId);
            return remaining.length === current.length
                ? records
                : { ...records, [inviteId]: { ...record, pendingReservations: remaining } };
        });
    }
}

function findByCode(
    records: Record<string, StoredInviteRecord>,
    inviteCode: string,
): StoredInviteRecord {
    const trimmed = inviteCode.trim();
    if (trimmed.length === 0) throw invalidInvite("Reverse invite code is required.");
    const expectedHash = hashSecret(trimmed);
    const matched = Object.values(records).find((record) =>
        safeHashEquals(record.codeHash, expectedHash),
    );
    if (matched === undefined) throw invalidInvite("Reverse invite code is invalid.");
    return matched;
}

function assertUsable(matched: StoredInviteRecord): void {
    if (matched.revoked) throw invalidInvite("Reverse invite has been revoked.");
    if (Date.parse(matched.expiresAt) <= Date.now())
        throw invalidInvite("Reverse invite has expired.");
    if (
        matched.usedCount + pruneExpiredReservations(matched.pendingReservations).length >=
        matched.maxUses
    ) {
        throw invalidInvite("Reverse invite usage limit has been reached.");
    }
}

const toPublicInvite = (r: StoredInviteRecord): ReverseInviteRecord => ({
    codePrefix: r.codePrefix,
    createdAt: r.createdAt,
    enrolledInstances: [...r.enrolledInstances],
    expiresAt: r.expiresAt,
    inviteId: r.inviteId,
    ...(r.label === undefined ? {} : { label: r.label }),
    maxUses: r.maxUses,
    revoked: r.revoked,
    ...(r.revokedAt === undefined ? {} : { revokedAt: r.revokedAt }),
    usedCount: r.usedCount,
});
const normalizeTtlSeconds = (v: number | undefined): number => {
    if (v === undefined) return DEFAULT_INVITE_TTL_SECONDS;
    if (!Number.isInteger(v) || v < MIN_INVITE_TTL_SECONDS || v > MAX_INVITE_TTL_SECONDS) {
        throw createRemoteError({
            code: controlErrorCodes.configValidationFailed,
            message: `Invite ttlSeconds must be an integer between ${MIN_INVITE_TTL_SECONDS} and ${MAX_INVITE_TTL_SECONDS}.`,
            retryable: false,
        });
    }
    return v;
};
const normalizeMaxUses = (v: number | undefined): number => {
    if (v === undefined) return DEFAULT_MAX_USES;
    if (!Number.isInteger(v) || v < 1 || v > MAX_INVITE_USES) {
        throw createRemoteError({
            code: controlErrorCodes.configValidationFailed,
            message: `Invite maxUses must be an integer between 1 and ${MAX_INVITE_USES}.`,
            retryable: false,
        });
    }
    return v;
};
const normalizeLabel = (v: string | undefined): string | undefined => {
    const t = v?.trim();
    return t ? t.slice(0, 80) : undefined;
};
const invalidInvite = (message: string): Error =>
    createRemoteError({
        code: runtimeErrorCodes.reverseDeviceCodeInvalid,
        message,
        retryable: false,
    });
const pruneExpiredReservations = (
    list: readonly StoredInviteReservation[] | undefined,
): StoredInviteReservation[] => list?.filter((e) => Date.parse(e.expiresAt) > Date.now()) ?? [];
function parseCommitToken(token: string): { inviteId: string; reservationId: string } | undefined {
    const dot = token.indexOf(".");
    if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u.test(
            token,
        )
    )
        return undefined;
    return { inviteId: token.slice(0, dot), reservationId: token.slice(dot + 1) };
}
