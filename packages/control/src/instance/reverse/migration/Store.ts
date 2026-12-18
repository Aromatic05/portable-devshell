import { randomUUID } from "node:crypto";
import {
    controlErrorCodes,
    createRemoteError,
    type ReverseMigrationDirective,
} from "@portable-devshell/shared";
import type { ObjectRegistry, StateNode } from "../../../object/Api.js";
import { openRegistryState } from "../../../object/Public.js";

const STATE_PATH = "/network/reverse/migration";

export class ReverseMigrationStore {
    readonly #state: StateNode<ReverseMigrationDirective | null>;

    constructor(objectRegistry: ObjectRegistry) {
        this.#state = openRegistryState(
            objectRegistry,
            STATE_PATH,
            "network.reverse.migration",
            null,
        );
    }

    async getDirective(): Promise<ReverseMigrationDirective | null> {
        return this.#state.get();
    }

    async startMigration(input: {
        controllerUrl: string;
        spkiSha256?: string;
        targetInstances?: readonly string[];
    }): Promise<ReverseMigrationDirective> {
        const url = validateTargetControllerUrl(input.controllerUrl);
        const spki = input.spkiSha256?.trim() || undefined;
        const directive: ReverseMigrationDirective = {
            completedInstances: [],
            controllerUrl: url,
            createdAt: new Date().toISOString(),
            failedInstances: {},
            migrationId: randomUUID(),
            ...(input.targetInstances === undefined
                ? {}
                : { targetInstances: [...new Set(input.targetInstances)].sort() }),
            ...(spki === undefined ? {} : { spkiSha256: spki }),
        };
        await this.#state.update(() => directive);
        return structuredClone(directive);
    }

    async cancelMigration(): Promise<{ cancelled: boolean; migrationId?: string }> {
        let result: { cancelled: boolean; migrationId?: string } = { cancelled: false };
        await this.#state.update((current) => {
            if (current === null) return null;
            result = { cancelled: true, migrationId: current.migrationId };
            return null;
        });
        return result;
    }

    async recordInstanceOutcome(
        migrationId: string,
        instance: string,
        ok: boolean,
        error?: string,
    ): Promise<ReverseMigrationDirective | null> {
        let updated: ReverseMigrationDirective | null = null;
        await this.#state.update((current) => {
            if (
                current === null ||
                current.migrationId !== migrationId ||
                (current.targetInstances !== undefined &&
                    !current.targetInstances.includes(instance))
            ) {
                updated = current;
                return current;
            }
            if (current.completedInstances.includes(instance)) {
                updated = current;
                return current;
            }
            const completed = new Set(current.completedInstances);
            const failed = { ...current.failedInstances };
            if (ok) {
                completed.add(instance);
                delete failed[instance];
            } else failed[instance] = (error ?? "migration failed").slice(0, 240);
            updated = {
                ...current,
                completedInstances: [...completed].sort(),
                failedInstances: failed,
            };
            return updated;
        });
        return updated === null ? null : structuredClone(updated);
    }

    async commitInstance(migrationId: string, instance: string): Promise<boolean> {
        let ok = false;
        await this.#state.update((current) => {
            ok =
                current !== null &&
                current.migrationId === migrationId &&
                (current.targetInstances === undefined ||
                    current.targetInstances.includes(instance));
            return current;
        });
        return ok;
    }
}

function validateTargetControllerUrl(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/u, "");
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw createRemoteError({
            code: controlErrorCodes.configValidationFailed,
            message: "Migration target controllerUrl must be a valid URL.",
            retryable: false,
        });
    }
    const isLoopback =
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "::1" ||
        parsed.hostname === "[::1]";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
        throw createRemoteError({
            code: controlErrorCodes.configValidationFailed,
            message: "Migration target controllerUrl must use https:// (or http:// for loopback).",
            retryable: false,
        });
    }
    return trimmed;
}
