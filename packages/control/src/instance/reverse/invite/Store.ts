import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import {
    ControlPathHome,
    controlErrorCodes,
    createRemoteError,
    runtimeErrorCodes,
    type ReverseInviteCreateInput,
    type ReverseInviteRecord,
} from "@portable-devshell/shared";

import {
    createReverseCredentialFileSecurity,
    type ReverseCredentialFileSecurity,
} from "../credential/FileSecurity.js";
import { hashSecret, safeHashEquals } from "../credential/Record.js";

const DEFAULT_INVITE_TTL_SECONDS = 24 * 60 * 60; // 1 day
const MIN_INVITE_TTL_SECONDS = 60;
const MAX_INVITE_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const DEFAULT_MAX_USES = 1;
const MAX_INVITE_USES = 100;
const RESERVATION_TTL_MS = 2 * 60 * 1000;

export interface StoredInviteReservation {
    /** Present on reservations using durable Instance allocation ownership. */
    allocationId?: string;
    commitToken: string;
    expiresAt: string;
    instance?: string;
    prepared?: boolean;
    reservationId: string;
}

interface StoredInviteRecord extends ReverseInviteRecord {
    codeHash: string;
    committedTokens?: Record<string, string>;
    abortedTokens?: Record<string, true>;
    pendingReservations?: StoredInviteReservation[];
    version: 1;
}

export interface CreatedReverseInvite {
    invite: ReverseInviteRecord;
    inviteCode: string;
}

export class ReverseInviteStore {
    readonly #fileSecurity: ReverseCredentialFileSecurity;
    readonly #directory: string;
    #operationQueue: Promise<unknown> = Promise.resolve();

    constructor(
        homeDirectory?: string,
        fileSecurity: ReverseCredentialFileSecurity = createReverseCredentialFileSecurity(),
    ) {
        this.#fileSecurity = fileSecurity;
        const paths = new ControlPathHome(homeDirectory);
        this.#directory = join(paths.reverseDir, "invites");
    }

    async createInvite(
        input: ReverseInviteCreateInput = {},
    ): Promise<CreatedReverseInvite> {
        return await this.#exclusive(async () => {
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
            await this.#write(stored);
            return {
                invite: toPublicInvite(stored),
                inviteCode,
            };
        });
    }

    async listInvites(): Promise<ReverseInviteRecord[]> {
        return await this.#exclusive(async () => {
            const records = await this.#readAll();
            return records
                .map(toPublicInvite)
                .sort((left, right) =>
                    right.createdAt.localeCompare(left.createdAt),
                );
        });
    }

    async revokeInvite(
        inviteId: string,
    ): Promise<{ inviteId: string; revoked: true }> {
        return await this.#exclusive(async () => {
            const record = await this.#readById(inviteId);
            if (record === undefined) {
                throw createRemoteError({
                    code: controlErrorCodes.invalidTarget,
                    details: { inviteId },
                    message: `Reverse invite ${inviteId} was not found.`,
                    retryable: false,
                });
            }
            if (!record.revoked) {
                await this.#write({
                    ...record,
                    revoked: true,
                    revokedAt: new Date().toISOString(),
                });
            }
            return { inviteId, revoked: true };
        });
    }

    async validateInvite(inviteCode: string): Promise<ReverseInviteRecord> {
        return await this.#exclusive(async () => {
            const matched = await this.#findUsableByCode(inviteCode);
            return toPublicInvite(matched);
        });
    }

    /**
     * Atomically reserves one usage slot on disk so concurrent enrollments
     * cannot over-consume maxUses and pending two-phase enrollments survive
     * Control restarts.
     */
    async reserveInvite(
        inviteCode: string,
        attemptId?: string,
    ): Promise<{
        commitToken: string;
        invite: ReverseInviteRecord;
        inviteId: string;
        reservationId: string;
        allocationId?: string;
        instance?: string;
        committed?: true;
        aborted?: true;
    }> {
        return await this.#exclusive(async () => {
            const matched = await this.#findByCode(inviteCode);
            const reservationId =
                attemptId === undefined
                    ? randomUUID()
                    : hashSecret(
                          `invite-attempt:${matched.inviteId}:${attemptId}`,
                      );
            const commitToken = `${matched.inviteId}.${reservationId}`;
            const current = matched.pendingReservations ?? [];
            const base = {
                commitToken,
                invite: toPublicInvite(matched),
                inviteId: matched.inviteId,
                reservationId,
            };
            const committed = matched.committedTokens?.[commitToken];
            if (committed !== undefined)
                return { ...base, instance: committed, committed: true };
            if (matched.abortedTokens?.[commitToken])
                return { ...base, aborted: true };
            const existing = current.find(
                (entry) => entry.reservationId === reservationId,
            );
            if (existing !== undefined) {
                if (
                    Date.parse(existing.expiresAt) <= Date.now() ||
                    matched.revoked ||
                    Date.parse(matched.expiresAt) <= Date.now()
                ) {
                    throw invalidInvite(
                        "Enrollment reservation is no longer valid.",
                    );
                }
                return {
                    ...base,
                    ...(existing.instance === undefined
                        ? {}
                        : { instance: existing.instance }),
                    ...(existing.allocationId === undefined
                        ? {}
                        : { allocationId: existing.allocationId }),
                };
            }
            this.#assertUsable(matched);
            const next: StoredInviteRecord = {
                ...matched,
                pendingReservations: [
                    ...current,
                    {
                        allocationId: reservationId,
                        commitToken,
                        expiresAt: new Date(
                            Date.now() + RESERVATION_TTL_MS,
                        ).toISOString(),
                        reservationId,
                    },
                ],
            };
            await this.#write(next);
            return {
                commitToken,
                invite: toPublicInvite(next),
                inviteId: next.inviteId,
                reservationId,
                allocationId: reservationId,
            };
        });
    }

    async bindReservationInstance(
        inviteId: string,
        reservationId: string,
        instanceName: string,
        prepared = false,
    ): Promise<void> {
        await this.#exclusive(async () => {
            const record = await this.#readById(inviteId);
            if (record === undefined) {
                throw invalidInvite("Reverse invite was removed.");
            }
            const current = record.pendingReservations ?? [];
            const found = current.find(
                (entry) => entry.reservationId === reservationId,
            );
            if (record.revoked)
                throw invalidInvite("Reverse invite has been revoked.");
            if (Date.parse(record.expiresAt) <= Date.now())
                throw invalidInvite("Reverse invite has expired.");
            if (
                found === undefined ||
                Date.parse(found.expiresAt) <= Date.now()
            ) {
                throw invalidInvite(
                    "Reverse invite reservation is no longer valid or expired.",
                );
            }
            if (
                found.instance !== undefined &&
                found.instance !== instanceName
            ) {
                throw invalidInvite(
                    "Enrollment reservation already owns another Instance.",
                );
            }
            const updated = current.map((entry) =>
                entry.reservationId === reservationId
                    ? {
                          ...entry,
                          instance: instanceName,
                          ...(prepared ? { prepared: true } : {}),
                      }
                    : entry,
            );
            await this.#write({ ...record, pendingReservations: updated });
        });
    }

    async commitByToken(
        commitToken: string,
        verifyOwnership?: (
            instance: string,
            allocationId: string,
        ) => Promise<boolean>,
    ): Promise<{ committed: true; instance: string }> {
        const parts = parseCommitToken(commitToken);
        if (parts === undefined) {
            throw invalidInvite("Enrollment commit token is invalid.");
        }
        return await this.#exclusive(async () => {
            const record = await this.#readById(parts.inviteId);
            if (record === undefined) {
                throw invalidInvite("Reverse invite was removed.");
            }
            const alreadyCommitted = record.committedTokens?.[commitToken];
            if (alreadyCommitted !== undefined) {
                return { committed: true, instance: alreadyCommitted };
            }
            if (record.abortedTokens?.[commitToken]) {
                throw createRemoteError({
                    code: runtimeErrorCodes.reverseInviteAttemptAborted,
                    message: "Enrollment attempt was cancelled or expired.",
                    retryable: false,
                });
            }
            const active = pruneExpiredReservations(record.pendingReservations);
            const found = active.find(
                (entry) => entry.reservationId === parts.reservationId,
            );
            if (
                found === undefined ||
                found.instance === undefined ||
                (found.allocationId !== undefined && found.prepared !== true)
            ) {
                throw invalidInvite(
                    "Enrollment commit token is invalid or expired.",
                );
            }
            const remaining = (record.pendingReservations ?? []).filter(
                (entry) => entry.reservationId !== parts.reservationId,
            );
            if (record.revoked) {
                throw invalidInvite("Reverse invite has been revoked.");
            }
            if (Date.parse(record.expiresAt) <= Date.now()) {
                throw invalidInvite("Reverse invite has expired.");
            }
            if (record.usedCount >= record.maxUses) {
                throw invalidInvite(
                    "Reverse invite usage limit has been reached.",
                );
            }
            if (
                found.allocationId !== undefined &&
                (verifyOwnership === undefined ||
                    !(await verifyOwnership(found.instance, found.allocationId)))
            ) {
                throw invalidInvite(
                    "Enrollment no longer owns its prepared Instance and credential.",
                );
            }
            await this.#write({
                ...record,
                committedTokens: {
                    ...(record.committedTokens ?? {}),
                    [commitToken]: found.instance,
                },
                enrolledInstances: [
                    ...record.enrolledInstances,
                    found.instance,
                ],
                pendingReservations: remaining,
                usedCount: record.usedCount + 1,
            });
            return { committed: true, instance: found.instance };
        });
    }

    async abortByToken(
        commitToken: string,
    ): Promise<{ aborted: boolean; committed?: true; instance?: string }> {
        const parts = parseCommitToken(commitToken);
        if (parts === undefined) return { aborted: false };
        return await this.#exclusive(async () => {
            const record = await this.#readById(parts.inviteId);
            if (record === undefined) return { aborted: false };
            // Never abort an already-committed enrollment.
            const committedInstance = record.committedTokens?.[commitToken];
            if (committedInstance !== undefined) {
                return {
                    aborted: false,
                    committed: true,
                    instance: committedInstance,
                };
            }
            const current = record.pendingReservations ?? [];
            const found = current.find(
                (entry) => entry.reservationId === parts.reservationId,
            );
            if (found === undefined)
                return {
                    aborted: record.abortedTokens?.[commitToken] === true,
                };
            // Record the irrevocable cancellation before compensating resources.
            // Keep the reservation until compensation has completed.
            await this.#write({
                ...record,
                abortedTokens: {
                    ...(record.abortedTokens ?? {}),
                    [commitToken]: true,
                },
                pendingReservations: current.map((entry) =>
                    entry === found
                        ? { ...entry, expiresAt: new Date(0).toISOString() }
                        : entry,
                ),
            });
            return {
                aborted: true,
                ...(found.instance === undefined
                    ? {}
                    : { instance: found.instance }),
            };
        });
    }

    async reapExpiredReservations(): Promise<
        Array<StoredInviteReservation & { inviteId: string }>
    > {
        return await this.#exclusive(async () => {
            const records = await this.#readAll();
            const expired: Array<
                StoredInviteReservation & { inviteId: string }
            > = [];
            const now = Date.now();
            for (const record of records) {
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
                    if (
                        !abortedTokens[entry.commitToken] ||
                        Date.parse(entry.expiresAt) > now
                    )
                        changed = true;
                    abortedTokens[entry.commitToken] = true;
                    return { ...entry, expiresAt: new Date(0).toISOString() };
                });
                if (changed)
                    await this.#write({
                        ...record,
                        abortedTokens,
                        pendingReservations,
                    });
            }
            return expired;
        });
    }

    async releaseReservation(
        inviteId: string,
        reservationId: string,
    ): Promise<void> {
        await this.#exclusive(async () => {
            const record = await this.#readById(inviteId);
            if (record === undefined) return;
            const current = record.pendingReservations ?? [];
            const remaining = current.filter(
                (entry) => entry.reservationId !== reservationId,
            );
            if (remaining.length !== current.length) {
                await this.#write({
                    ...record,
                    pendingReservations: remaining,
                });
            }
        });
    }

    async #findUsableByCode(inviteCode: string): Promise<StoredInviteRecord> {
        const matched = await this.#findByCode(inviteCode);
        this.#assertUsable(matched);
        return matched;
    }

    async #findByCode(inviteCode: string): Promise<StoredInviteRecord> {
        const trimmed = inviteCode.trim();
        if (trimmed.length === 0) {
            throw invalidInvite("Reverse invite code is required.");
        }
        const expectedHash = hashSecret(trimmed);
        const records = await this.#readAll();
        const matched = records.find((record) =>
            safeHashEquals(record.codeHash, expectedHash),
        );
        if (matched === undefined) {
            throw invalidInvite("Reverse invite code is invalid.");
        }
        return matched;
    }

    #assertUsable(matched: StoredInviteRecord): void {
        if (matched.revoked) {
            throw invalidInvite("Reverse invite has been revoked.");
        }
        if (Date.parse(matched.expiresAt) <= Date.now()) {
            throw invalidInvite("Reverse invite has expired.");
        }
        const reservedCount = pruneExpiredReservations(
            matched.pendingReservations,
        ).length;
        if (matched.usedCount + reservedCount >= matched.maxUses) {
            throw invalidInvite("Reverse invite usage limit has been reached.");
        }
    }

    async #readAll(): Promise<StoredInviteRecord[]> {
        let entries: string[];
        try {
            entries = await readdir(this.#directory);
        } catch (error) {
            if (isNotFound(error)) return [];
            throw error;
        }
        const results: StoredInviteRecord[] = [];
        for (const entry of entries) {
            if (!entry.endsWith(".json")) continue;
            const parsed = await this.#readFile(join(this.#directory, entry));
            if (parsed !== undefined) results.push(parsed);
        }
        return results;
    }

    async #readById(inviteId: string): Promise<StoredInviteRecord | undefined> {
        if (!/^[a-zA-Z0-9-]+$/u.test(inviteId)) return undefined;
        return await this.#readFile(join(this.#directory, `${inviteId}.json`));
    }

    async #readFile(filePath: string): Promise<StoredInviteRecord | undefined> {
        try {
            const raw = await readFile(filePath, "utf8");
            const value = JSON.parse(raw) as Partial<StoredInviteRecord>;
            if (
                value.version !== 1 ||
                typeof value.inviteId !== "string" ||
                typeof value.codeHash !== "string" ||
                typeof value.codePrefix !== "string" ||
                typeof value.createdAt !== "string" ||
                typeof value.expiresAt !== "string" ||
                typeof value.maxUses !== "number" ||
                typeof value.usedCount !== "number" ||
                typeof value.revoked !== "boolean" ||
                !Array.isArray(value.enrolledInstances)
            ) {
                return undefined;
            }
            return value as StoredInviteRecord;
        } catch (error) {
            if (isNotFound(error)) return undefined;
            throw error;
        }
    }

    async #write(record: StoredInviteRecord): Promise<void> {
        await mkdir(this.#directory, { mode: 0o700, recursive: true });
        await this.#fileSecurity.secureDirectory(this.#directory);
        const target = join(this.#directory, `${record.inviteId}.json`);
        const temporary = `${target}.${randomUUID()}.tmp`;
        const handle = await open(temporary, "wx", 0o600);
        try {
            await handle.writeFile(JSON.stringify(record, null, 2), "utf8");
            await handle.sync();
        } catch (error) {
            await handle.close().catch(() => undefined);
            await rm(temporary, { force: true }).catch(() => undefined);
            throw error;
        }
        await handle.close();
        await this.#fileSecurity.secureFile(temporary);
        try {
            await rename(temporary, target);
            if (process.platform !== "win32") {
                const directory = await open(this.#directory, "r");
                try {
                    await directory.sync();
                } finally {
                    await directory.close();
                }
            }
        } catch (error) {
            await rm(temporary, { force: true }).catch(() => undefined);
            throw error;
        }
    }

    async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
        const next = this.#operationQueue.then(operation, operation);
        this.#operationQueue = next.then(
            () => undefined,
            () => undefined,
        );
        return await next;
    }
}

function toPublicInvite(record: StoredInviteRecord): ReverseInviteRecord {
    return {
        codePrefix: record.codePrefix,
        createdAt: record.createdAt,
        enrolledInstances: [...record.enrolledInstances],
        expiresAt: record.expiresAt,
        inviteId: record.inviteId,
        ...(record.label === undefined ? {} : { label: record.label }),
        maxUses: record.maxUses,
        revoked: record.revoked,
        ...(record.revokedAt === undefined
            ? {}
            : { revokedAt: record.revokedAt }),
        usedCount: record.usedCount,
    };
}

function normalizeTtlSeconds(value: number | undefined): number {
    if (value === undefined) return DEFAULT_INVITE_TTL_SECONDS;
    if (
        !Number.isFinite(value) ||
        !Number.isInteger(value) ||
        value < MIN_INVITE_TTL_SECONDS ||
        value > MAX_INVITE_TTL_SECONDS
    ) {
        throw createRemoteError({
            code: controlErrorCodes.configValidationFailed,
            message: `Invite ttlSeconds must be an integer between ${MIN_INVITE_TTL_SECONDS} and ${MAX_INVITE_TTL_SECONDS}.`,
            retryable: false,
        });
    }
    return value;
}

function normalizeMaxUses(value: number | undefined): number {
    if (value === undefined) return DEFAULT_MAX_USES;
    if (
        !Number.isFinite(value) ||
        !Number.isInteger(value) ||
        value < 1 ||
        value > MAX_INVITE_USES
    ) {
        throw createRemoteError({
            code: controlErrorCodes.configValidationFailed,
            message: `Invite maxUses must be an integer between 1 and ${MAX_INVITE_USES}.`,
            retryable: false,
        });
    }
    return value;
}

function normalizeLabel(value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed.slice(0, 80);
}

function invalidInvite(message: string): Error {
    return createRemoteError({
        code: runtimeErrorCodes.reverseDeviceCodeInvalid,
        message,
        retryable: false,
    });
}

function isNotFound(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
    );
}

function pruneExpiredReservations(
    reservations: readonly StoredInviteReservation[] | undefined,
): StoredInviteReservation[] {
    if (reservations === undefined || reservations.length === 0) return [];
    const now = Date.now();
    return reservations.filter((entry) => Date.parse(entry.expiresAt) > now);
}

function parseCommitToken(
    token: string,
): { inviteId: string; reservationId: string } | undefined {
    const dot = token.indexOf(".");
    if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u.test(
            token,
        )
    )
        return undefined;
    return {
        inviteId: token.slice(0, dot),
        reservationId: token.slice(dot + 1),
    };
}
