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

interface StoredInviteRecord extends ReverseInviteRecord {
    codeHash: string;
    version: 1;
}

export interface CreatedReverseInvite {
    invite: ReverseInviteRecord;
    inviteCode: string;
}

export class ReverseInviteStore {
    readonly #fileSecurity: ReverseCredentialFileSecurity;
    readonly #directory: string;
    readonly #reservations = new Map<string, Set<string>>();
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
     * Atomically reserves one usage slot for an invite so concurrent enrollments
     * cannot over-consume maxUses or race with revocation/expiration.
     */
    async reserveInvite(
        inviteCode: string,
    ): Promise<{ invite: ReverseInviteRecord; inviteId: string; reservationId: string }> {
        return await this.#exclusive(async () => {
            const matched = await this.#findUsableByCode(inviteCode);
            const reservationId = randomUUID();
            const active = this.#reservations.get(matched.inviteId) ?? new Set<string>();
            active.add(reservationId);
            this.#reservations.set(matched.inviteId, active);
            return {
                invite: toPublicInvite(matched),
                inviteId: matched.inviteId,
                reservationId,
            };
        });
    }

    async commitReservation(
        inviteId: string,
        reservationId: string,
        instanceName: string,
    ): Promise<ReverseInviteRecord> {
        return await this.#exclusive(async () => {
            const active = this.#reservations.get(inviteId);
            if (active === undefined || !active.has(reservationId)) {
                throw invalidInvite("Reverse invite reservation is no longer valid.");
            }
            active.delete(reservationId);
            if (active.size === 0) this.#reservations.delete(inviteId);

            const record = await this.#readById(inviteId);
            if (record === undefined) {
                throw invalidInvite("Reverse invite was removed.");
            }
            if (record.revoked) {
                throw invalidInvite("Reverse invite has been revoked.");
            }
            if (Date.parse(record.expiresAt) <= Date.now()) {
                throw invalidInvite("Reverse invite has expired.");
            }
            if (record.usedCount >= record.maxUses) {
                throw invalidInvite("Reverse invite usage limit has been reached.");
            }
            const updated: StoredInviteRecord = {
                ...record,
                enrolledInstances: [...record.enrolledInstances, instanceName],
                usedCount: record.usedCount + 1,
            };
            await this.#write(updated);
            return toPublicInvite(updated);
        });
    }

    async releaseReservation(
        inviteId: string,
        reservationId: string,
    ): Promise<void> {
        await this.#exclusive(async () => {
            const active = this.#reservations.get(inviteId);
            if (active === undefined) return;
            active.delete(reservationId);
            if (active.size === 0) this.#reservations.delete(inviteId);
        });
    }

    async consumeInvite(
        inviteCode: string,
        instanceName: string,
    ): Promise<ReverseInviteRecord> {
        return await this.#exclusive(async () => {
            const matched = await this.#findUsableByCode(inviteCode);
            const updated: StoredInviteRecord = {
                ...matched,
                enrolledInstances: [...matched.enrolledInstances, instanceName],
                usedCount: matched.usedCount + 1,
            };
            await this.#write(updated);
            return toPublicInvite(updated);
        });
    }

    async #findUsableByCode(inviteCode: string): Promise<StoredInviteRecord> {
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
        if (matched.revoked) {
            throw invalidInvite("Reverse invite has been revoked.");
        }
        if (Date.parse(matched.expiresAt) <= Date.now()) {
            throw invalidInvite("Reverse invite has expired.");
        }
        const reservedCount = this.#reservations.get(matched.inviteId)?.size ?? 0;
        if (matched.usedCount + reservedCount >= matched.maxUses) {
            throw invalidInvite("Reverse invite usage limit has been reached.");
        }
        return matched;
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
        } catch (error) {
            await rm(temporary, { force: true }).catch(() => undefined);
            throw error;
        }
    }

    async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
        const next = this.#operationQueue.then(operation, operation);
        this.#operationQueue = next.then(() => undefined, () => undefined);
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
        ...(record.revokedAt === undefined ? {} : { revokedAt: record.revokedAt }),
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
