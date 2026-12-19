import { createHash } from "node:crypto";
import {
    asInstanceName,
    createRemoteError,
    controlErrorCodes,
    type ReverseDeviceCodeResult,
    type ReverseEnrollmentState,
    type ReverseInviteCreateInput,
    type ReverseInviteCreateResult,
    type ReverseInviteRecord,
    type ReverseMigrateCancelControlMessage,
    type ReverseMigrateControlMessage,
    type ReverseMigrationDirective,
    reverseInviteCommands,
    runtimeErrorCodes,
} from "@portable-devshell/shared";

import type { Instance } from "@portable-devshell/core";
import type { ObjectRegistry } from "../../object/Api.js";
import type { ReverseEnrollmentCredential, ReverseInstanceLookup } from "./Api.js";
import { ReverseCredentialStore } from "./credential/Store.js";
import { ReverseInviteStore } from "./invite/Store.js";
import { ReverseMigrationStore } from "./migration/Store.js";

interface ReverseCredentialsOptions {
    credentialStore: ReverseCredentialStore;
    createReverseInstance?: (instance: string, allocationId: string) => Promise<void>;
    deleteReverseInstance?: (instance: string, allocationId: string) => Promise<void>;
    lookupInviteInstance?: (
        instance: string,
    ) => Promise<{ provider: string; allocationId?: string } | undefined>;
    configuredReverseNames?: () => readonly string[];
    projectEnrollment?: (
        instance: string,
        state: ReverseEnrollmentState,
        credentialId?: string,
    ) => Promise<void>;
    instanceRegistry: ReverseInstanceLookup;
    inviteLandingUrl?: () => string | undefined;
    objectRegistry: ObjectRegistry;
    publicBaseUrl: string;
}

export class ReverseCredentials {
    readonly #options: ReverseCredentialsOptions;
    readonly #inviteStore: ReverseInviteStore;
    readonly #migrationStore: ReverseMigrationStore;
    #allocationQueue: Promise<unknown> = Promise.resolve();
    #projectionQueue: Promise<void> = Promise.resolve();
    #inviteCleanupTimer?: ReturnType<typeof setInterval>;
    #publicBaseUrl: string;
    #disconnect?: (instance: string) => void;
    #broadcastControl?: (
        message: ReverseMigrateControlMessage | ReverseMigrateCancelControlMessage,
        targetInstances?: readonly string[],
    ) => void;

    constructor(options: ReverseCredentialsOptions) {
        this.#options = options;
        this.#inviteStore = new ReverseInviteStore(options.objectRegistry);
        this.#migrationStore = new ReverseMigrationStore(options.objectRegistry);
        this.#publicBaseUrl = options.publicBaseUrl;
    }

    setPublicBaseUrl(publicBaseUrl: string): void {
        this.#publicBaseUrl = publicBaseUrl;
    }

    setDisconnectHandler(handler: (instance: string) => void): void {
        this.#disconnect = handler;
    }

    setMigrationBroadcaster(
        handler: (
            message: ReverseMigrateControlMessage | ReverseMigrateCancelControlMessage,
            targetInstances?: readonly string[],
        ) => void,
    ): void {
        this.#broadcastControl = handler;
    }

    async restoreEnrollmentStates(): Promise<void> {
        for (const name of this.#options.configuredReverseNames?.() ?? [])
            await this.#refreshEnrollmentProjection(name);
    }

    async #refreshEnrollmentProjection(instance: string): Promise<void> {
        const project = this.#options.projectEnrollment;
        if (project === undefined) return;
        // Read the current credential inside the queue: a delayed read of a
        // replaced record must not overwrite a newer enrollment projection.
        const next = this.#projectionQueue.then(async () => {
            try {
                const projection =
                    await this.#options.credentialStore.enrollmentProjection(instance);
                await project(instance, projection.enrollmentState, projection.credentialId);
            } catch (error) {
                console.warn("Could not project Reverse enrollment state:", error);
            }
        });
        this.#projectionQueue = next;
        await next;
    }

    async createDeviceCode(instance: string): Promise<ReverseDeviceCodeResult> {
        this.#requireReverseInstance(instance);
        const result = await this.#options.credentialStore.createDeviceCode(instance);
        await this.#refreshEnrollmentProjection(instance);
        return {
            controllerUrl: this.#publicBaseUrl,
            ...result,
        };
    }

    async consumeDeviceCode(deviceCode: string): Promise<ReverseEnrollmentCredential> {
        const credential = await this.#options.credentialStore.consumeDeviceCode(deviceCode);
        this.#requireReverseInstance(credential.instance);
        await this.#refreshEnrollmentProjection(credential.instance);
        return credential;
    }

    async createInvite(input: ReverseInviteCreateInput = {}): Promise<ReverseInviteCreateResult> {
        const created = await this.#inviteStore.createInvite(input);
        const controllerUrl = this.#publicBaseUrl.replace(/\/+$/u, "");
        const landingUrl = this.#options.inviteLandingUrl?.();
        const shareUrl = landingUrl === undefined ? undefined : new URL(landingUrl);
        if (shareUrl !== undefined) {
            shareUrl.hash = `connect?${new URLSearchParams({ invite: created.inviteCode, controller: controllerUrl })}`;
        }
        return {
            commands: reverseInviteCommands(created.inviteCode, controllerUrl),
            controllerUrl,
            invite: created.invite,
            inviteCode: created.inviteCode,
            ...(shareUrl === undefined ? {} : { shareUrl: shareUrl.href }),
        };
    }

    async listInvites(): Promise<{ invites: ReverseInviteRecord[] }> {
        return await this.#exclusiveAllocation(async () => {
            await this.#reapExpiredTwoPhase();
            return { invites: await this.#inviteStore.listInvites() };
        });
    }

    async revokeInvite(inviteId: string): Promise<{ inviteId: string; revoked: true }> {
        return await this.#exclusiveAllocation(async () => {
            const result = await this.#inviteStore.revokeInvite(inviteId);
            await this.#reapExpiredTwoPhase();
            return result;
        });
    }

    async enrollWithInvite(input: {
        attemptId?: string;
        hostname?: string;
        instance?: string;
        inviteCode: string;
        twoPhase?: boolean;
    }): Promise<ReverseEnrollmentCredential & { commitToken?: string; resumable?: true }> {
        return await this.#exclusiveAllocation(async () => {
            await this.#reapExpiredTwoPhase();
            if (
                this.#options.createReverseInstance === undefined ||
                this.#options.lookupInviteInstance === undefined
            ) {
                throw createRemoteError({
                    code: runtimeErrorCodes.reverseTransportUnavailable,
                    message: "Multi-device invite enrollment is not enabled on this Control.",
                    retryable: false,
                });
            }
            if (
                input.attemptId !== undefined &&
                (!/^[0-9a-f]{64}$/u.test(input.attemptId) || input.twoPhase !== true)
            ) {
                throw createRemoteError({
                    code: runtimeErrorCodes.reverseDeviceCodeInvalid,
                    message: "Invalid enrollment attempt ID.",
                    retryable: false,
                });
            }
            const reservation = await this.#inviteStore.reserveInvite(
                input.inviteCode,
                input.attemptId,
            );
            if (reservation.aborted) {
                throw createRemoteError({
                    code: runtimeErrorCodes.reverseInviteAttemptAborted,
                    message:
                        "This enrollment attempt was cancelled or expired. Retry enrollment to begin a new attempt.",
                    retryable: false,
                });
            }
            // A client-generated secret is durable before its first request.
            // Domain-separated derivation lets the Control return the same credential
            // on replay without persisting its plaintext in the Invite store.
            const token =
                input.attemptId === undefined
                    ? undefined
                    : createHash("sha256")
                          .update(
                              `devshell/reverse/invite-token:${reservation.inviteId}:${input.attemptId}`,
                          )
                          .digest("base64url");
            if (reservation.committed) {
                const name = reservation.instance!;
                if (token === undefined) throw invalidDeviceToken(name);
                const existing = await this.#options.lookupInviteInstance(name);
                if (
                    existing?.provider !== "reverse" ||
                    existing.allocationId !== reservation.reservationId
                ) {
                    throw createRemoteError({
                        code: runtimeErrorCodes.reverseInviteAttemptRetired,
                        message: "The Instance from this enrollment attempt has been retired.",
                        retryable: false,
                        details: { instance: name },
                    });
                }
                await this.authenticate(name, token);
                return {
                    instance: name,
                    deviceToken: token,
                    commitToken: reservation.commitToken,
                    resumable: true,
                };
            }
            let name = reservation.instance;
            if (name === undefined) {
                try {
                    name = await this.#resolveInviteInstanceName(input.instance, input.hostname);
                } catch (error) {
                    await this.#inviteStore.abortByToken(reservation.commitToken);
                    await this.#reapExpiredTwoPhase();
                    throw error;
                }
                // Bind the intended name before the Instance transaction.
                // The Instance config stores the same allocation ID atomically.
                await this.#inviteStore.bindReservationInstance(
                    reservation.inviteId,
                    reservation.reservationId,
                    name,
                );
            }
            try {
                const existing = await this.#options.lookupInviteInstance(name);
                if (existing === undefined) {
                    await this.#options.createReverseInstance(name, reservation.reservationId);
                } else if (
                    existing.provider !== "reverse" ||
                    existing.allocationId !== reservation.reservationId
                ) {
                    await this.#inviteStore.abortByToken(reservation.commitToken);
                    await this.#reapExpiredTwoPhase();
                    throw createRemoteError({
                        code: controlErrorCodes.configValidationFailed,
                        message: `Instance ${name} already exists. Pass a different --instance name.`,
                        retryable: false,
                    });
                }
                this.#requireReverseInstance(name);
                await this.#inviteStore.bindReservationInstance(
                    reservation.inviteId,
                    reservation.reservationId,
                    name,
                );
                const credential = await this.#options.credentialStore.issueDeviceToken(
                    name,
                    token,
                    reservation.reservationId,
                );
                await this.#inviteStore.bindReservationInstance(
                    reservation.inviteId,
                    reservation.reservationId,
                    name,
                    true,
                );
                await this.#refreshEnrollmentProjection(name);
                if (input.twoPhase === true) {
                    return {
                        ...credential,
                        commitToken: reservation.commitToken,
                        ...(input.attemptId === undefined ? {} : { resumable: true as const }),
                    };
                }
                await this.#inviteStore.commitByToken(
                    reservation.commitToken,
                    (instance, allocationId) =>
                        this.#ownsPreparedEnrollment(instance, allocationId),
                );
                return credential;
            } catch (error) {
                // Legacy clients cannot replay the first request. New clients keep
                // their operation ID across uncertain allocation/persistence failures.
                if (input.attemptId === undefined) {
                    await this.#inviteStore.abortByToken(reservation.commitToken);
                    await this.#reapExpiredTwoPhase();
                }
                throw error;
            }
        });
    }

    async commitInviteEnrollment(
        commitToken: string,
    ): Promise<{ committed: true; instance: string }> {
        return await this.#exclusiveAllocation(async () => {
            await this.#reapExpiredTwoPhase();
            return await this.#inviteStore.commitByToken(commitToken, (instance, allocationId) =>
                this.#ownsPreparedEnrollment(instance, allocationId),
            );
        });
    }

    async #ownsPreparedEnrollment(instance: string, allocationId: string): Promise<boolean> {
        const current = await this.#options.lookupInviteInstance?.(instance);
        return (
            current?.provider === "reverse" &&
            current.allocationId === allocationId &&
            (await this.#options.credentialStore.hasInviteCredential(instance, allocationId))
        );
    }

    async abortInviteEnrollment(
        commitToken: string,
    ): Promise<{ aborted: boolean; committed?: true; instance?: string }> {
        return await this.#exclusiveAllocation(async () => {
            const result = await this.#inviteStore.abortByToken(commitToken);
            await this.#reapExpiredTwoPhase();
            return result;
        });
    }

    startInviteCleanup(): void {
        if (
            this.#inviteCleanupTimer !== undefined ||
            this.#options.lookupInviteInstance === undefined
        )
            return;
        let cleaning = false;
        const run = () => {
            if (cleaning) return;
            cleaning = true;
            void this.#exclusiveAllocation(() => this.#reapExpiredTwoPhase())
                .catch((error) => {
                    console.warn("Invite enrollment cleanup failed:", error);
                })
                .finally(() => {
                    cleaning = false;
                });
        };
        this.#inviteCleanupTimer = setInterval(run, 30_000);
        this.#inviteCleanupTimer.unref();
        run();
    }

    async stopInviteCleanup(): Promise<void> {
        if (this.#inviteCleanupTimer !== undefined) clearInterval(this.#inviteCleanupTimer);
        this.#inviteCleanupTimer = undefined;
        await this.#allocationQueue;
    }

    async #reapExpiredTwoPhase(): Promise<void> {
        const expired = await this.#inviteStore.reapExpiredReservations();
        for (const entry of expired) {
            try {
                if (entry.instance !== undefined) {
                    if (this.#options.lookupInviteInstance === undefined) continue;
                    const current = await this.#options.lookupInviteInstance(entry.instance);
                    if (entry.allocationId === undefined) {
                        // Pre-upgrade reservations have no persistent allocation identity.
                        // Do not infer ownership of an existing Instance from its name.
                        if (current !== undefined) continue;
                    } else if (
                        current === undefined ||
                        (current.provider === "reverse" &&
                            current.allocationId === entry.allocationId)
                    ) {
                        const owned = await this.#options.credentialStore.retireInviteCredential(
                            entry.instance,
                            entry.allocationId,
                        );
                        if (owned) {
                            if (current !== undefined) {
                                if (this.#options.deleteReverseInstance === undefined) continue;
                                await this.#options.deleteReverseInstance(
                                    entry.instance,
                                    entry.allocationId,
                                );
                            }
                        }
                    }
                }
                await this.#inviteStore.releaseReservation(entry.inviteId, entry.reservationId);
            } catch (error) {
                // The aborted reservation remains durable for a later cleanup pass.
                console.warn("Invite enrollment cleanup will retry:", error);
            }
        }
    }

    async #exclusiveAllocation<T>(operation: () => Promise<T>): Promise<T> {
        const next = this.#allocationQueue.then(operation, operation);
        this.#allocationQueue = next.then(
            () => undefined,
            () => undefined,
        );
        return await next;
    }

    async startMigration(input: {
        controllerUrl: string;
        spkiSha256?: string;
    }): Promise<ReverseMigrationDirective> {
        const names = this.#options.configuredReverseNames?.();
        const targetInstances =
            names === undefined
                ? undefined
                : (
                      await Promise.all(
                          names.map(async (name) =>
                              (await this.#options.credentialStore.hasRegisteredIdentity(name))
                                  ? name
                                  : undefined,
                          ),
                      )
                  ).filter((name): name is string => name !== undefined);
        const directive = await this.#migrationStore.startMigration({ ...input, targetInstances });
        this.#broadcastControl?.(
            {
                controllerUrl: directive.controllerUrl,
                migrationId: directive.migrationId,
                ...(directive.spkiSha256 === undefined ? {} : { spkiSha256: directive.spkiSha256 }),
                type: "migrate",
                version: 1,
            },
            directive.targetInstances,
        );
        return directive;
    }

    async getMigrationStatus(): Promise<{
        migration: ReverseMigrationDirective | null;
    }> {
        return { migration: await this.#migrationStore.getDirective() };
    }

    async cancelMigration(): Promise<{ cancelled: boolean }> {
        const result = await this.#migrationStore.cancelMigration();
        if (result.cancelled && result.migrationId !== undefined) {
            this.#broadcastControl?.({
                migrationId: result.migrationId,
                type: "migrateCancel",
                version: 1,
            });
        }
        return { cancelled: result.cancelled };
    }

    async activeMigrationMessage(
        instance: string,
    ): Promise<ReverseMigrateControlMessage | undefined> {
        const directive = await this.#migrationStore.getDirective();
        if (directive === null) return undefined;
        if (
            directive.targetInstances !== undefined &&
            !directive.targetInstances.includes(instance)
        )
            return undefined;
        if (directive.completedInstances.includes(instance)) return undefined;
        return {
            controllerUrl: directive.controllerUrl,
            migrationId: directive.migrationId,
            ...(directive.spkiSha256 === undefined ? {} : { spkiSha256: directive.spkiSha256 }),
            type: "migrate",
            version: 1,
        };
    }

    async recordMigrationOutcome(
        migrationId: string,
        instance: string,
        ok: boolean,
        error?: string,
    ): Promise<void> {
        await this.#migrationStore.recordInstanceOutcome(migrationId, instance, ok, error);
    }

    async commitMigration(migrationId: string, instance: string): Promise<boolean> {
        return await this.#migrationStore.commitInstance(migrationId, instance);
    }

    async authenticate(instance: string, deviceToken: string): Promise<Instance> {
        const descriptor = this.#requireReverseInstance(instance);
        if (!(await this.#options.credentialStore.authenticate(instance, deviceToken))) {
            throw invalidDeviceToken(instance);
        }
        return descriptor;
    }

    async runAuthenticated(
        instance: string,
        deviceToken: string,
        operation: (credentialReplacement: boolean) => Promise<void>,
    ): Promise<void> {
        this.#requireReverseInstance(instance);
        const authenticated = await this.#options.credentialStore.withAuthenticatedToken(
            instance,
            deviceToken,
            operation,
        );
        if (!authenticated) throw invalidDeviceToken(instance);
    }

    async rotateDeviceToken(instance: string): Promise<{ deviceToken: string; instance: string }> {
        this.#requireReverseInstance(instance);
        const deviceToken = await this.#options.credentialStore.rotateToken(instance);
        this.#disconnect?.(instance);
        await this.#refreshEnrollmentProjection(instance);
        return {
            deviceToken,
            instance,
        };
    }

    async revokeDeviceToken(instance: string): Promise<{ instance: string; revoked: true }> {
        this.#requireReverseInstance(instance);
        await this.#options.credentialStore.revoke(instance);
        this.#disconnect?.(instance);
        await this.#refreshEnrollmentProjection(instance);
        return { instance, revoked: true };
    }

    async retireInstance(instance: string): Promise<void> {
        await this.#options.credentialStore.retire(instance);
        this.#disconnect?.(instance);
    }

    #requireReverseInstance(instance: string): Instance {
        const descriptor = this.#options.instanceRegistry.get(instance);
        if (descriptor === undefined) {
            throw createRemoteError({
                code: controlErrorCodes.instanceNotFound,
                details: { instance },
                message: `Instance ${instance} was not found.`,
                retryable: false,
            });
        }
        if (descriptor.config.provider !== "reverse") {
            throw createRemoteError({
                code: runtimeErrorCodes.reverseInstanceNotReverse,
                details: { instance },
                message: `Instance ${instance} is not a reverse instance.`,
                retryable: false,
            });
        }
        return descriptor;
    }

    async #resolveInviteInstanceName(
        explicitName: string | undefined,
        hostname: string | undefined,
    ): Promise<string> {
        const exists = async (name: string) =>
            (await this.#options.lookupInviteInstance!(name)) !== undefined;
        if (explicitName !== undefined && explicitName.trim().length > 0) {
            const normalized = asInstanceName(explicitName.trim());
            if (await exists(normalized)) {
                throw createRemoteError({
                    code: controlErrorCodes.configValidationFailed,
                    details: { instance: normalized },
                    message: `Instance ${normalized} already exists. Pass a different --instance name.`,
                    retryable: false,
                });
            }
            return normalized;
        }
        const base = sanitizeHostnameForInstance(hostname);
        if (!(await exists(base))) {
            return base;
        }
        for (let suffix = 2; suffix <= 999; suffix += 1) {
            const candidate = `${base.slice(0, 56)}-${suffix}`;
            if (!(await exists(candidate))) {
                return candidate;
            }
        }
        throw createRemoteError({
            code: controlErrorCodes.configValidationFailed,
            message: `Could not allocate a unique instance name derived from ${base}. Pass --instance explicitly.`,
            retryable: false,
        });
    }
}

function sanitizeHostnameForInstance(hostname: string | undefined): string {
    const raw = (hostname ?? "device")
        .toLowerCase()
        .replace(/\.local$/u, "")
        .replace(/[^a-z0-9-]+/gu, "-")
        .replace(/^-+|-+$/gu, "")
        .slice(0, 56);
    const candidate = raw.length > 0 && /^[a-z0-9]/u.test(raw) ? raw : "device";
    return asInstanceName(candidate);
}

function invalidDeviceToken(instance: string): Error {
    return createRemoteError({
        code: runtimeErrorCodes.reverseDeviceTokenInvalid,
        details: { instance },
        message: "Device token is invalid or revoked.",
        retryable: false,
    });
}
