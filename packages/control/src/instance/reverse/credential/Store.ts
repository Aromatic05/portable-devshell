import { randomBytes } from "node:crypto";
import {
    asInstanceName,
    createRemoteError,
    runtimeErrorCodes,
    type ReverseEnrollmentState,
} from "@portable-devshell/shared";
import type { ObjectRegistry, StateNode } from "../../../object/Api.js";
import { openRegistryState } from "../../../object/Public.js";
import type { ReverseEnrollmentCredential, StoredReverseDeviceCode } from "../Api.js";
import {
    credentialMatches,
    formatDeviceCode,
    hashSecret,
    normalizeDeviceCode,
    safeHashEquals,
    type ReverseCredentialRecord,
} from "./Record.js";

const DEVICE_CODE_LIFETIME_MS = 10 * 60 * 1000;
const STATE_PATH = "/network/reverse/credentials";

export class ReverseCredentialStore {
    readonly #activationQueues = new Map<string, Promise<void>>();
    readonly #state: StateNode<Record<string, ReverseCredentialRecord>>;

    constructor(objectRegistry: ObjectRegistry) {
        this.#state = openRegistryState(
            objectRegistry,
            STATE_PATH,
            "network.reverse.credentials",
            {},
        );
    }

    async createDeviceCode(instance: string): Promise<StoredReverseDeviceCode> {
        asInstanceName(instance);
        const deviceCode = formatDeviceCode(randomBytes(10));
        const expiresAt = new Date(Date.now() + DEVICE_CODE_LIFETIME_MS).toISOString();
        await this.#state.update((records) => {
            const previous = records[instance];
            return {
                ...records,
                [instance]: {
                    deviceCodeExpiresAt: expiresAt,
                    deviceCodeHash: hashSecret(normalizeDeviceCode(deviceCode)),
                    enrollmentState: "pending",
                    instance,
                    ...(previous?.revokedAt !== undefined || previous?.tokenHash === undefined
                        ? {}
                        : { tokenHash: previous.tokenHash }),
                    ...(previous?.revokedAt !== undefined ||
                    previous?.previousTokenHash === undefined
                        ? {}
                        : { previousTokenHash: previous.previousTokenHash }),
                    version: 1,
                },
            };
        });
        return { deviceCode, expiresAt, instance: asInstanceName(instance) };
    }

    async consumeDeviceCode(deviceCode: string): Promise<ReverseEnrollmentCredential> {
        const hash = hashSecret(normalizeDeviceCode(deviceCode));
        let result!: ReverseEnrollmentCredential;
        await this.#state.update((records) => {
            const record = Object.values(records).find(
                (c) =>
                    safeHashEquals(c.deviceCodeHash, hash) ||
                    safeHashEquals(c.consumedDeviceCodeHash, hash),
            );
            if (record === undefined)
                throw reverseError(
                    runtimeErrorCodes.reverseDeviceCodeInvalid,
                    "Device code is invalid.",
                    false,
                );
            if (safeHashEquals(record.consumedDeviceCodeHash, hash)) {
                throw reverseError(
                    runtimeErrorCodes.reverseDeviceCodeConsumed,
                    "Device code has already been consumed.",
                    false,
                    { instance: record.instance },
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
                    { instance: record.instance },
                );
            }
            const deviceToken = randomBytes(32).toString("base64url");
            result = { deviceToken, instance: record.instance };
            return {
                ...records,
                [record.instance]: {
                    consumedAt: new Date().toISOString(),
                    consumedDeviceCodeHash: hash,
                    enrollmentState: "enrolled",
                    instance: record.instance,
                    previousTokenHash: record.previousTokenHash ?? record.tokenHash,
                    tokenHash: hashSecret(deviceToken),
                    version: 1,
                },
            };
        });
        return result;
    }

    async authenticate(instance: string, deviceToken: string): Promise<boolean> {
        return credentialMatches(this.#state.get()[instance], deviceToken);
    }

    async withAuthenticatedToken(
        instance: string,
        deviceToken: string,
        operation: (credentialReplacement: boolean) => Promise<void>,
    ): Promise<boolean> {
        return await this.#exclusiveActivation(instance, async () => {
            const record = this.#state.get()[instance];
            if (record === undefined || !credentialMatches(record, deviceToken)) return false;
            const replacement =
                record.previousTokenHash !== undefined &&
                safeHashEquals(record.tokenHash, hashSecret(deviceToken));
            const { tokenHash, previousTokenHash } = record;
            await operation(replacement);
            let admitted = false;
            await this.#state.update((records) => {
                const current = records[instance];
                if (!credentialMatches(current, deviceToken)) return records;
                admitted = true;
                if (
                    replacement &&
                    current !== undefined &&
                    current.tokenHash === tokenHash &&
                    current.previousTokenHash === previousTokenHash
                ) {
                    const next: ReverseCredentialRecord = { ...current };
                    delete next.previousTokenHash;
                    return { ...records, [instance]: next };
                }
                return records;
            });
            return admitted;
        });
    }

    async rotateToken(instance: string): Promise<string> {
        let token = "";
        await this.#state.update((records) => {
            const record = requireRecord(records, instance);
            if (record.tokenHash === undefined || record.revokedAt !== undefined) {
                throw reverseError(
                    runtimeErrorCodes.reverseDeviceTokenRevoked,
                    "Device credential is not active.",
                    false,
                    { instance },
                );
            }
            token = randomBytes(32).toString("base64url");
            const next: ReverseCredentialRecord = { ...record, tokenHash: hashSecret(token) };
            delete next.previousTokenHash;
            return { ...records, [instance]: next };
        });
        return token;
    }

    async issueDeviceToken(
        instance: string,
        requestedToken?: string,
        inviteReservationId?: string,
    ): Promise<ReverseEnrollmentCredential> {
        const name = asInstanceName(instance);
        let result!: ReverseEnrollmentCredential;
        await this.#state.update((records) => {
            const previous = records[instance];
            if (
                inviteReservationId !== undefined &&
                previous?.inviteReservationId === inviteReservationId
            ) {
                if (requestedToken !== undefined && credentialMatches(previous, requestedToken)) {
                    result = { deviceToken: requestedToken, instance: name };
                    return records;
                }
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
            const token = requestedToken ?? randomBytes(32).toString("base64url");
            result = { deviceToken: token, instance: name };
            return {
                ...records,
                [instance]: {
                    consumedAt: new Date().toISOString(),
                    enrollmentState: "enrolled",
                    instance: name,
                    ...(inviteReservationId === undefined ? {} : { inviteReservationId }),
                    tokenHash: hashSecret(token),
                    version: 1,
                },
            };
        });
        return result;
    }

    async revoke(instance: string): Promise<void> {
        await this.#state.update((records) => ({
            ...records,
            [instance]: revokedRecord(requireRecord(records, instance)),
        }));
    }

    async retire(instance: string): Promise<boolean> {
        let retired = false;
        await this.#state.update((records) => {
            const record = records[instance];
            if (record === undefined) return records;
            retired = true;
            return { ...records, [instance]: revokedRecord(record) };
        });
        return retired;
    }

    async hasInviteCredential(instance: string, reservationId: string): Promise<boolean> {
        const record = this.#state.get()[instance];
        return (
            record?.inviteReservationId === reservationId &&
            record.enrollmentState === "enrolled" &&
            record.tokenHash !== undefined &&
            record.revokedAt === undefined
        );
    }

    async retireInviteCredential(instance: string, reservationId: string): Promise<boolean> {
        let retired = false;
        await this.#state.update((records) => {
            const record = records[instance];
            if (record === undefined || record.enrollmentState === "revoked") {
                retired = true;
                return records;
            }
            if (record.inviteReservationId !== reservationId) return records;
            retired = true;
            return { ...records, [instance]: revokedRecord(record) };
        });
        return retired;
    }

    async hasRegisteredIdentity(instance: string): Promise<boolean> {
        const record = this.#state.get()[instance];
        return (
            record !== undefined &&
            record.revokedAt === undefined &&
            (record.tokenHash !== undefined || record.previousTokenHash !== undefined)
        );
    }

    async enrollmentProjection(
        instance: string,
    ): Promise<{ enrollmentState: ReverseEnrollmentState; credentialId?: string }> {
        const record = this.#state.get()[instance];
        const credentialId =
            record?.revokedAt === undefined
                ? (record?.previousTokenHash ?? record?.tokenHash)
                : undefined;
        return credentialId === undefined
            ? { enrollmentState: record?.enrollmentState === "revoked" ? "revoked" : "pending" }
            : { enrollmentState: "enrolled", credentialId };
    }

    async enrollmentState(instance: string): Promise<ReverseEnrollmentState> {
        return this.#state.get()[instance]?.enrollmentState ?? "pending";
    }

    async #exclusiveActivation<T>(instance: string, operation: () => Promise<T>): Promise<T> {
        const previous = this.#activationQueues.get(instance) ?? Promise.resolve();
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
}

function requireRecord(
    records: Record<string, ReverseCredentialRecord>,
    instance: string,
): ReverseCredentialRecord {
    const record = records[instance];
    if (record !== undefined) return record;
    throw reverseError(
        runtimeErrorCodes.reverseDeviceTokenInvalid,
        "Reverse credential does not exist.",
        false,
        { instance },
    );
}

function revokedRecord(record: ReverseCredentialRecord): ReverseCredentialRecord {
    return {
        enrollmentState: "revoked",
        instance: record.instance,
        revokedAt: new Date().toISOString(),
        version: 1,
    };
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
