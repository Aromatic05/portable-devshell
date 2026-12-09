import type {
    ReverseEnrollmentCredential,
    StoredReverseDeviceCode,
} from "../Api.js";
import { randomBytes, randomUUID } from "node:crypto";
import {
    access,
    mkdir,
    open,
    readFile,
    readdir,
    rename,
    rm,
} from "node:fs/promises";

import {
    asInstanceName,
    createRemoteError,
    runtimeErrorCodes,
    type ReverseEnrollmentState,
} from "@portable-devshell/shared";

import { ControlPathHome } from "@portable-devshell/shared";
import {
    createReverseCredentialFileSecurity,
    type ReverseCredentialFileSecurity,
} from "./FileSecurity.js";
import {
    credentialMatches,
    formatDeviceCode,
    hashSecret,
    normalizeDeviceCode,
    parseCredentialRecord,
    safeHashEquals,
    type ReverseCredentialRecord,
} from "./Record.js";

const DEVICE_CODE_LIFETIME_MS = 10 * 60 * 1000;

export class ReverseCredentialStore {
    readonly #fileSecurity: ReverseCredentialFileSecurity;
    readonly #paths: ControlPathHome;
    readonly #activationQueues = new Map<string, Promise<void>>();
    #operationQueue: Promise<unknown> = Promise.resolve();

    constructor(
        homeDirectory?: string,
        fileSecurity: ReverseCredentialFileSecurity = createReverseCredentialFileSecurity(),
    ) {
        this.#fileSecurity = fileSecurity;
        this.#paths = new ControlPathHome(homeDirectory);
    }

    async createDeviceCode(instance: string): Promise<StoredReverseDeviceCode> {
        return await this.#exclusive(async () => {
            asInstanceName(instance);
            const deviceCode = formatDeviceCode(randomBytes(10));
            const expiresAt = new Date(
                Date.now() + DEVICE_CODE_LIFETIME_MS,
            ).toISOString();
            const previous = await this.#readOptional(instance);
            await this.#write({
                enrollmentState: "pending",
                instance,
                version: 1,
                deviceCodeExpiresAt: expiresAt,
                deviceCodeHash: hashSecret(normalizeDeviceCode(deviceCode)),
                ...(previous?.revokedAt !== undefined ||
                previous?.tokenHash === undefined
                    ? {}
                    : { tokenHash: previous.tokenHash }),
                ...(previous?.revokedAt !== undefined ||
                previous?.previousTokenHash === undefined
                    ? {}
                    : { previousTokenHash: previous.previousTokenHash }),
            });
            return {
                deviceCode,
                expiresAt,
                instance: asInstanceName(instance),
            };
        });
    }

    async consumeDeviceCode(
        deviceCode: string,
    ): Promise<ReverseEnrollmentCredential> {
        return await this.#exclusive(async () => {
            const normalized = normalizeDeviceCode(deviceCode);
            const hash = hashSecret(normalized);
            const records = await this.#readAll();
            const record = records.find(
                (candidate) =>
                    safeHashEquals(candidate.deviceCodeHash, hash) ||
                    safeHashEquals(candidate.consumedDeviceCodeHash, hash),
            );

            if (record === undefined) {
                throw reverseError(
                    runtimeErrorCodes.reverseDeviceCodeInvalid,
                    "Device code is invalid.",
                    false,
                );
            }
            if (safeHashEquals(record.consumedDeviceCodeHash, hash)) {
                throw reverseError(
                    runtimeErrorCodes.reverseDeviceCodeConsumed,
                    "Device code has already been consumed.",
                    false,
                    {
                        instance: record.instance,
                    },
                );
            }
            if (
                record.deviceCodeExpiresAt === undefined ||
                Date.parse(record.deviceCodeExpiresAt) <= Date.now()
            ) {
                throw reverseError(
                    runtimeErrorCodes.reverseDeviceCodeExpired,
                    "Device code has expired.",
                    false,
                    {
                        instance: record.instance,
                    },
                );
            }

            const deviceToken = randomBytes(32).toString("base64url");
            await this.#write({
                consumedAt: new Date().toISOString(),
                consumedDeviceCodeHash: hash,
                enrollmentState: "enrolled",
                instance: record.instance,
                // Keep the last working token valid until replacement transport activation.
                previousTokenHash: record.previousTokenHash ?? record.tokenHash,
                tokenHash: hashSecret(deviceToken),
                version: 1,
            });
            return {
                deviceToken,
                instance: record.instance,
            };
        });
    }

    async authenticate(
        instance: string,
        deviceToken: string,
    ): Promise<boolean> {
        const record = await this.#readOptional(instance);
        return credentialMatches(record, deviceToken);
    }

    async withAuthenticatedToken(
        instance: string,
        deviceToken: string,
        operation: (credentialReplacement: boolean) => Promise<void>,
    ): Promise<boolean> {
        return await this.#exclusiveActivation(
            instance,
            async () =>
                await this.#activateAuthenticatedToken(
                    instance,
                    deviceToken,
                    operation,
                ),
        );
    }

    async #activateAuthenticatedToken(
        instance: string,
        deviceToken: string,
        operation: (credentialReplacement: boolean) => Promise<void>,
    ): Promise<boolean> {
        const admission = await this.#exclusive(async () => {
            const record = await this.#readOptional(instance);
            if (
                record === undefined ||
                !credentialMatches(record, deviceToken)
            ) {
                return undefined;
            }
            return {
                replacement:
                    record.previousTokenHash !== undefined &&
                    safeHashEquals(record.tokenHash, hashSecret(deviceToken)),
                tokenHash: record.tokenHash,
                previousTokenHash: record.previousTokenHash,
            };
        });
        if (admission === undefined) return false;

        // Network activation may wait for an unresponsive Worker. Never hold
        // the credential store's global filesystem mutation lock across it.
        await operation(admission.replacement);
        return await this.#exclusive(async () => {
            const current = await this.#readOptional(instance);
            if (!credentialMatches(current, deviceToken)) return false;
            // A concurrent re-enrollment or rotation owns the newer record;
            // an older connection must not discard its rollover credential.
            if (
                admission.replacement &&
                current !== undefined &&
                current.tokenHash === admission.tokenHash &&
                current.previousTokenHash === admission.previousTokenHash
            ) {
                await this.#write({ ...current, previousTokenHash: undefined });
            }
            return true;
        });
    }

    async #exclusiveActivation<T>(
        instance: string,
        operation: () => Promise<T>,
    ): Promise<T> {
        const previous =
            this.#activationQueues.get(instance) ?? Promise.resolve();
        const next = previous.then(operation, operation);
        const tracked = next.then(
            () => undefined,
            () => undefined,
        );
        this.#activationQueues.set(instance, tracked);
        void tracked.finally(() => {
            if (this.#activationQueues.get(instance) === tracked)
                this.#activationQueues.delete(instance);
        });
        return await next;
    }

    async rotateToken(instance: string): Promise<string> {
        return await this.#exclusive(async () => {
            const record = await this.#readRequired(instance);
            if (
                record.tokenHash === undefined ||
                record.revokedAt !== undefined
            ) {
                throw reverseError(
                    runtimeErrorCodes.reverseDeviceTokenRevoked,
                    "Device credential is not active.",
                    false,
                    {
                        instance,
                    },
                );
            }
            const token = randomBytes(32).toString("base64url");
            await this.#write({
                ...record,
                previousTokenHash: undefined,
                tokenHash: hashSecret(token),
            });
            return token;
        });
    }

    async issueDeviceToken(
        instance: string,
        requestedToken?: string,
        inviteReservationId?: string,
    ): Promise<ReverseEnrollmentCredential> {
        return await this.#exclusive(async () => {
            const name = asInstanceName(instance);
            const previous = await this.#readOptional(instance);
            if (
                inviteReservationId !== undefined &&
                previous?.inviteReservationId === inviteReservationId
            ) {
                if (
                    requestedToken !== undefined &&
                    credentialMatches(previous, requestedToken)
                )
                    return { deviceToken: requestedToken, instance: name };
                throw reverseError(
                    runtimeErrorCodes.reverseDeviceTokenInvalid,
                    "The enrollment credential has already been issued or revoked.",
                    false,
                );
            }
            if (
                inviteReservationId !== undefined &&
                previous !== undefined &&
                previous.enrollmentState !== "revoked"
            ) {
                throw reverseError(
                    runtimeErrorCodes.reverseDeviceTokenInvalid,
                    "The Instance already has a different enrollment credential.",
                    false,
                );
            }
            const token =
                requestedToken ?? randomBytes(32).toString("base64url");
            const now = new Date().toISOString();
            await this.#write({
                consumedAt: now,
                enrollmentState: "enrolled",
                instance: name,
                ...(inviteReservationId === undefined
                    ? {}
                    : { inviteReservationId }),
                tokenHash: hashSecret(token),
                version: 1,
            });
            return {
                deviceToken: token,
                instance: name,
            };
        });
    }

    async revoke(instance: string): Promise<void> {
        await this.#exclusive(async () => {
            const record = await this.#readRequired(instance);
            await this.#write({
                ...record,
                deviceCodeExpiresAt: undefined,
                deviceCodeHash: undefined,
                enrollmentState: "revoked",
                revokedAt: new Date().toISOString(),
                previousTokenHash: undefined,
                tokenHash: undefined,
            });
        });
    }

    async retire(instance: string): Promise<boolean> {
        return await this.#exclusive(async () => {
            const record = await this.#readOptional(instance);
            if (record === undefined) return false;
            await this.#write({
                ...record,
                deviceCodeExpiresAt: undefined,
                deviceCodeHash: undefined,
                enrollmentState: "revoked",
                revokedAt: new Date().toISOString(),
                previousTokenHash: undefined,
                tokenHash: undefined,
            });
            return true;
        });
    }

    async hasInviteCredential(
        instance: string,
        reservationId: string,
    ): Promise<boolean> {
        const record = await this.#readOptional(instance);
        return (
            record?.inviteReservationId === reservationId &&
            record.enrollmentState === "enrolled" &&
            record.tokenHash !== undefined &&
            record.revokedAt === undefined
        );
    }

    async retireInviteCredential(
        instance: string,
        reservationId: string,
    ): Promise<boolean> {
        return await this.#exclusive(async () => {
            const record = await this.#readOptional(instance);
            if (record === undefined || record.enrollmentState === "revoked")
                return true;
            if (record.inviteReservationId !== reservationId) return false;
            await this.#write({
                ...record,
                deviceCodeExpiresAt: undefined,
                deviceCodeHash: undefined,
                enrollmentState: "revoked",
                revokedAt: new Date().toISOString(),
                previousTokenHash: undefined,
                tokenHash: undefined,
            });
            return true;
        });
    }

    async hasRegisteredIdentity(instance: string): Promise<boolean> {
        const record = await this.#readOptional(instance);
        return record !== undefined && record.revokedAt === undefined &&
            (record.tokenHash !== undefined || record.previousTokenHash !== undefined);
    }

    async enrollmentProjection(instance: string): Promise<{ enrollmentState: ReverseEnrollmentState; credentialId?: string }> {
        const record = await this.#readOptional(instance);
        const credentialId = record?.revokedAt === undefined ? record?.previousTokenHash ?? record?.tokenHash : undefined;
        return credentialId === undefined
            ? { enrollmentState: record?.enrollmentState === "revoked" ? "revoked" : "pending" }
            : { enrollmentState: "enrolled", credentialId };
    }

    async enrollmentState(instance: string): Promise<ReverseEnrollmentState> {
        return (
            (await this.#readOptional(instance))?.enrollmentState ?? "pending"
        );
    }

    async #readRequired(instance: string): Promise<ReverseCredentialRecord> {
        const record = await this.#readOptional(instance);
        if (record !== undefined) {
            return record;
        }
        throw reverseError(
            runtimeErrorCodes.reverseDeviceTokenInvalid,
            "Reverse credential does not exist.",
            false,
            {
                instance,
            },
        );
    }

    async #readOptional(
        instance: string,
    ): Promise<ReverseCredentialRecord | undefined> {
        try {
            return parseCredentialRecord(
                await readFile(
                    this.#paths.reverseCredentialFile(instance),
                    "utf8",
                ),
            );
        } catch (error) {
            if (isMissingFile(error)) {
                return undefined;
            }
            throw error;
        }
    }

    async #readAll(): Promise<ReverseCredentialRecord[]> {
        try {
            const entries = await readdir(this.#paths.reverseDir, {
                withFileTypes: true,
            });
            const records: ReverseCredentialRecord[] = [];
            for (const entry of entries) {
                if (!entry.isFile() || !entry.name.endsWith(".json")) {
                    continue;
                }
                const path = `${this.#paths.reverseDir}/${entry.name}`;
                let record: ReverseCredentialRecord;
                try {
                    record = parseCredentialRecord(
                        await readFile(path, "utf8"),
                    );
                } catch (error) {
                    // One malformed record must not block enrollment of other instances.
                    if (
                        error instanceof SyntaxError ||
                        (error instanceof Error &&
                            error.message ===
                                "Invalid reverse credential record.")
                    ) {
                        console.warn(
                            `Ignoring invalid reverse credential record: ${path}`,
                        );
                        continue;
                    }
                    throw error;
                }
                records.push(record);
            }
            return records;
        } catch (error) {
            if (isMissingFile(error)) {
                return [];
            }
            throw error;
        }
    }

    async #write(record: ReverseCredentialRecord): Promise<void> {
        await mkdir(this.#paths.reverseDir, { recursive: true, mode: 0o700 });
        await this.#fileSecurity.secureDirectory(this.#paths.reverseDir);
        const credentialFile = this.#paths.reverseCredentialFile(
            record.instance,
        );
        if (await pathExists(credentialFile)) {
            await this.#fileSecurity.secureFile(credentialFile);
        }
        const temporary = `${credentialFile}.${process.pid}.${randomUUID()}.tmp`;
        const file = await open(temporary, "wx", 0o600);
        try {
            await file.writeFile(
                `${JSON.stringify(record, null, 2)}\n`,
                "utf8",
            );
            await file.sync();
        } catch (error) {
            await file.close().catch(() => undefined);
            await rm(temporary, { force: true }).catch(() => undefined);
            throw error;
        }
        await file.close();
        try {
            await this.#fileSecurity.secureFile(temporary);
            await rename(temporary, credentialFile);
            if (process.platform !== "win32") {
                const directory = await open(this.#paths.reverseDir, "r");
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

async function pathExists(path: string): Promise<boolean> {
    try {
        await access(path);
        return true;
    } catch (error) {
        if (isMissingFile(error)) return false;
        throw error;
    }
}

function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
    );
}

function reverseError(
    code: string,
    message: string,
    retryable: boolean,
    details?: Record<string, string>,
) {
    return createRemoteError({
        code,
        ...(details === undefined ? {} : { details }),
        message,
        retryable,
    });
}
