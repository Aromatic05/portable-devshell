import {
    asInstanceName,
    createRemoteError,
    controlErrorCodes,
    type ReverseDeviceCodeResult,
    type ReverseInviteCreateInput,
    type ReverseInviteCreateResult,
    type ReverseInviteRecord,
    type ReverseMigrateCancelControlMessage,
    type ReverseMigrateControlMessage,
    type ReverseMigrationDirective,
    runtimeErrorCodes,
} from "@portable-devshell/shared";

import type { Instance } from "@portable-devshell/core";
import type {
    ReverseEnrollmentCredential,
    ReverseInstanceLookup,
} from "./Api.js";
import { ReverseCredentialStore } from "./credential/Store.js";
import { ReverseInviteStore } from "./invite/Store.js";
import { ReverseMigrationStore } from "./migration/Store.js";

export class ReverseCredentials {
    readonly #credentialStore: ReverseCredentialStore;
    readonly #inviteStore: ReverseInviteStore;
    readonly #migrationStore: ReverseMigrationStore;
    readonly #instanceRegistry: ReverseInstanceLookup;
    readonly #createReverseInstance?: (instance: string) => Promise<void>;
    readonly #deleteReverseInstance?: (instance: string) => Promise<void>;
    #allocationQueue: Promise<unknown> = Promise.resolve();
    #publicBaseUrl: string;
    #disconnect?: (instance: string) => void;
    #broadcastControl?: (
        message: ReverseMigrateControlMessage | ReverseMigrateCancelControlMessage,
    ) => void;

    constructor(options: {
        credentialStore: ReverseCredentialStore;
        createReverseInstance?: (instance: string) => Promise<void>;
        deleteReverseInstance?: (instance: string) => Promise<void>;
        homeDirectory?: string;
        instanceRegistry: ReverseInstanceLookup;
        inviteStore?: ReverseInviteStore;
        migrationStore?: ReverseMigrationStore;
        publicBaseUrl: string;
    }) {
        this.#credentialStore = options.credentialStore;
        this.#createReverseInstance = options.createReverseInstance;
        this.#deleteReverseInstance = options.deleteReverseInstance;
        this.#instanceRegistry = options.instanceRegistry;
        this.#inviteStore =
            options.inviteStore ?? new ReverseInviteStore(options.homeDirectory);
        this.#migrationStore =
            options.migrationStore ??
            new ReverseMigrationStore(options.homeDirectory);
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
        ) => void,
    ): void {
        this.#broadcastControl = handler;
    }

    async createDeviceCode(instance: string): Promise<ReverseDeviceCodeResult> {
        this.#requireReverseInstance(instance);
        const result = await this.#credentialStore.createDeviceCode(instance);
        return {
            controllerUrl: this.#publicBaseUrl,
            ...result,
        };
    }

    async consumeDeviceCode(
        deviceCode: string,
    ): Promise<ReverseEnrollmentCredential> {
        const credential =
            await this.#credentialStore.consumeDeviceCode(deviceCode);
        this.#requireReverseInstance(credential.instance);
        return credential;
    }

    async createInvite(
        input: ReverseInviteCreateInput = {},
    ): Promise<ReverseInviteCreateResult> {
        const created = await this.#inviteStore.createInvite(input);
        const controllerUrl = this.#publicBaseUrl.replace(/\/+$/u, "");
        const shareUrl = `${controllerUrl}/#connect?invite=${encodeURIComponent(created.inviteCode)}`;
        const escapedCode = created.inviteCode.replaceAll("'", "'\\''");
        const escapedUrl = controllerUrl.replaceAll("'", "'\\''");
        return {
            commands: {
                linux: `DEVSHELL_INVITE_CODE='${escapedCode}' devshell-worker enroll --controller '${escapedUrl}'`,
                macos: `DEVSHELL_INVITE_CODE='${escapedCode}' devshell-worker enroll --controller '${escapedUrl}'`,
                windows: `$env:DEVSHELL_INVITE_CODE='${created.inviteCode}'; devshell-worker enroll --controller '${controllerUrl}'`,
            },
            controllerUrl,
            invite: created.invite,
            inviteCode: created.inviteCode,
            shareUrl,
        };
    }

    async listInvites(): Promise<{ invites: ReverseInviteRecord[] }> {
        return { invites: await this.#inviteStore.listInvites() };
    }

    async revokeInvite(
        inviteId: string,
    ): Promise<{ inviteId: string; revoked: true }> {
        return await this.#inviteStore.revokeInvite(inviteId);
    }

    async enrollWithInvite(input: {
        hostname?: string;
        instance?: string;
        inviteCode: string;
        twoPhase?: boolean;
    }): Promise<ReverseEnrollmentCredential & { commitToken?: string }> {
        await this.#reapExpiredTwoPhase();
        if (this.#createReverseInstance === undefined) {
            throw createRemoteError({
                code: runtimeErrorCodes.reverseTransportUnavailable,
                message: "Multi-device invite enrollment is not enabled on this Control.",
                retryable: false,
            });
        }
        const reservation = await this.#inviteStore.reserveInvite(input.inviteCode);
        let instanceName: string | undefined;
        let instanceCreated = false;
        let credentialIssued = false;
        let committed = false;
        try {
            // Serialize name allocation + instance creation so concurrent
            // devices with identical hostnames disambiguate cleanly (-2, -3...).
            instanceName = await this.#exclusiveAllocation(async () => {
                const resolved = this.#resolveInviteInstanceName(
                    input.instance,
                    input.hostname,
                );
                await this.#createReverseInstance!(resolved);
                return resolved;
            });
            instanceCreated = true;
            const credential =
                await this.#credentialStore.issueDeviceToken(instanceName);
            credentialIssued = true;
            if (input.twoPhase === true) {
                await this.#inviteStore.bindReservationInstance(
                    reservation.inviteId,
                    reservation.reservationId,
                    instanceName,
                );
                committed = true;
                return { ...credential, commitToken: reservation.commitToken };
            }
            await this.#inviteStore.commitReservation(
                reservation.inviteId,
                reservation.reservationId,
                instanceName,
            );
            committed = true;
            return credential;
        } catch (error) {
            if (!committed) {
                await this.#compensateInviteEnrollment(
                    reservation.inviteId,
                    reservation.reservationId,
                    credentialIssued ? instanceName : undefined,
                    instanceCreated ? instanceName : undefined,
                );
            }
            throw error;
        }
    }

    async commitInviteEnrollment(commitToken: string): Promise<{ committed: true; instance: string }> {
        await this.#reapExpiredTwoPhase();
        return await this.#inviteStore.commitByToken(commitToken);
    }

    async abortInviteEnrollment(commitToken: string): Promise<{ aborted: boolean }> {
        const result = await this.#inviteStore.abortByToken(commitToken);
        if (result.aborted && result.instance !== undefined) {
            await this.#credentialStore
                .retire(result.instance)
                .catch(() => undefined);
            if (this.#deleteReverseInstance !== undefined) {
                await this.#deleteReverseInstance(result.instance).catch(
                    () => undefined,
                );
            }
        }
        return { aborted: result.aborted };
    }

    async #compensateInviteEnrollment(
        inviteId: string,
        reservationId: string,
        credentialInstance: string | undefined,
        createdInstance: string | undefined,
    ): Promise<void> {
        await this.#inviteStore
            .releaseReservation(inviteId, reservationId)
            .catch(() => undefined);
        if (credentialInstance !== undefined) {
            await this.#credentialStore
                .retire(credentialInstance)
                .catch(() => undefined);
        }
        if (
            createdInstance !== undefined &&
            this.#deleteReverseInstance !== undefined
        ) {
            await this.#deleteReverseInstance(createdInstance).catch(
                () => undefined,
            );
        }
    }

    async #reapExpiredTwoPhase(): Promise<void> {
        const expiredInstances = await this.#inviteStore.reapExpiredReservations();
        for (const instance of expiredInstances) {
            await this.#credentialStore.retire(instance).catch(() => undefined);
            if (this.#deleteReverseInstance !== undefined) {
                await this.#deleteReverseInstance(instance).catch(
                    () => undefined,
                );
            }
        }
    }

    async #exclusiveAllocation<T>(operation: () => Promise<T>): Promise<T> {
        const next = this.#allocationQueue.then(operation, operation);
        this.#allocationQueue = next.then(() => undefined, () => undefined);
        return await next;
    }

    async startMigration(input: {
        controllerUrl: string;
        spkiSha256?: string;
    }): Promise<ReverseMigrationDirective> {
        const directive = await this.#migrationStore.startMigration(input);
        this.#broadcastControl?.({
            controllerUrl: directive.controllerUrl,
            migrationId: directive.migrationId,
            ...(directive.spkiSha256 === undefined
                ? {}
                : { spkiSha256: directive.spkiSha256 }),
            type: "migrate",
            version: 1,
        });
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
        if (directive.completedInstances.includes(instance)) return undefined;
        return {
            controllerUrl: directive.controllerUrl,
            migrationId: directive.migrationId,
            ...(directive.spkiSha256 === undefined
                ? {}
                : { spkiSha256: directive.spkiSha256 }),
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
        await this.#migrationStore.recordInstanceOutcome(
            migrationId,
            instance,
            ok,
            error,
        );
    }

    async commitMigration(
        migrationId: string,
        instance: string,
    ): Promise<boolean> {
        return await this.#migrationStore.commitInstance(migrationId, instance);
    }

    async authenticate(
        instance: string,
        deviceToken: string,
    ): Promise<Instance> {
        const descriptor = this.#requireReverseInstance(instance);
        if (
            !(await this.#credentialStore.authenticate(instance, deviceToken))
        ) {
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
        const authenticated =
            await this.#credentialStore.withAuthenticatedToken(
                instance,
                deviceToken,
                operation,
            );
        if (!authenticated) throw invalidDeviceToken(instance);
    }

    async rotateDeviceToken(
        instance: string,
    ): Promise<{ deviceToken: string; instance: string }> {
        this.#requireReverseInstance(instance);
        const deviceToken = await this.#credentialStore.rotateToken(instance);
        this.#disconnect?.(instance);
        return {
            deviceToken,
            instance,
        };
    }

    async revokeDeviceToken(
        instance: string,
    ): Promise<{ instance: string; revoked: true }> {
        this.#requireReverseInstance(instance);
        await this.#credentialStore.revoke(instance);
        this.#disconnect?.(instance);
        return { instance, revoked: true };
    }

    async retireInstance(instance: string): Promise<void> {
        await this.#credentialStore.retire(instance);
        this.#disconnect?.(instance);
    }

    #requireReverseInstance(instance: string): Instance {
        const descriptor = this.#instanceRegistry.get(instance);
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

    #resolveInviteInstanceName(
        explicitName: string | undefined,
        hostname: string | undefined,
    ): string {
        if (explicitName !== undefined && explicitName.trim().length > 0) {
            const normalized = asInstanceName(explicitName.trim());
            if (this.#instanceRegistry.get(normalized) !== undefined) {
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
        if (this.#instanceRegistry.get(base) === undefined) {
            return base;
        }
        for (let suffix = 2; suffix <= 999; suffix += 1) {
            const candidate = `${base.slice(0, 56)}-${suffix}`;
            if (this.#instanceRegistry.get(candidate) === undefined) {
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
