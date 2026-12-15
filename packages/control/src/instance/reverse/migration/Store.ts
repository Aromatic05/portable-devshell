import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
    ControlPathHome,
    controlErrorCodes,
    createRemoteError,
    type ReverseMigrationDirective,
} from "@portable-devshell/shared";

import {
    createReverseCredentialFileSecurity,
    type ReverseCredentialFileSecurity,
} from "../credential/FileSecurity.js";

interface StoredMigrationFile {
    directive: ReverseMigrationDirective;
    version: 1;
}

export class ReverseMigrationStore {
    readonly #filePath: string;
    readonly #fileSecurity: ReverseCredentialFileSecurity;
    #operationQueue: Promise<unknown> = Promise.resolve();

    constructor(
        homeDirectory?: string,
        fileSecurity: ReverseCredentialFileSecurity = createReverseCredentialFileSecurity(),
    ) {
        this.#fileSecurity = fileSecurity;
        const paths = new ControlPathHome(homeDirectory);
        this.#filePath = join(paths.reverseDir, "migration.json");
    }

    async getDirective(): Promise<ReverseMigrationDirective | null> {
        return await this.#exclusive(async () => await this.#read());
    }

    async startMigration(input: {
        controllerUrl: string;
        spkiSha256?: string;
        targetInstances?: readonly string[];
    }): Promise<ReverseMigrationDirective> {
        return await this.#exclusive(async () => {
            if ((await this.#read()) !== null) {
                throw createRemoteError({
                    code: controlErrorCodes.reverseMigrationConflict,
                    message: "A reverse migration is already active. Refresh its status and cancel it before starting another.",
                    retryable: false,
                });
            }
            const url = validateTargetControllerUrl(input.controllerUrl);
            const spki = normalizeSpki(input.spkiSha256);
            const directive: ReverseMigrationDirective = {
                completedInstances: [],
                controllerUrl: url,
                createdAt: new Date().toISOString(),
                failedInstances: {},
                migrationId: randomUUID(),
                ...(input.targetInstances === undefined
                    ? {}
                    : {
                          targetInstances: [
                              ...new Set(input.targetInstances),
                          ].sort(),
                      }),
                ...(spki === undefined ? {} : { spkiSha256: spki }),
            };
            await this.#write(directive);
            return structuredClone(directive);
        });
    }

    async cancelMigration(migrationId: string): Promise<{
        cancelled: boolean;
        migrationId?: string;
    }> {
        return await this.#exclusive(async () => {
            const existing = await this.#read();
            if (existing === null) return { cancelled: false };
            if (existing.migrationId !== migrationId) {
                throw createRemoteError({
                    code: controlErrorCodes.reverseMigrationConflict,
                    message: "The active reverse migration changed. Refresh its status and confirm again.",
                    retryable: false,
                });
            }
            await rm(this.#filePath, { force: true });
            return { cancelled: true, migrationId: existing.migrationId };
        });
    }

    async recordInstanceOutcome(
        migrationId: string,
        instance: string,
        ok: boolean,
        error?: string,
    ): Promise<ReverseMigrationDirective | null> {
        return await this.#exclusive(async () => {
            const current = await this.#read();
            if (
                current === null ||
                current.migrationId !== migrationId ||
                (current.targetInstances !== undefined &&
                    !current.targetInstances.includes(instance))
            ) {
                return current;
            }
            // A delayed failure from an earlier attempt must not undo a confirmed receipt.
            if (current.completedInstances.includes(instance)) return current;
            const completed = new Set(current.completedInstances);
            const failed = { ...current.failedInstances };
            if (ok) {
                completed.add(instance);
                delete failed[instance];
            } else {
                failed[instance] = (error ?? "migration failed").slice(0, 240);
            }
            const next: ReverseMigrationDirective = {
                ...current,
                completedInstances: [...completed].sort(),
                failedInstances: failed,
            };
            await this.#write(next);
            return structuredClone(next);
        });
    }

    /**
     * Server-side commit arbitration: runs on the exact same serialized queue as
     * startMigration and cancelMigration. Returns true iff migrationId is still
     * the active directive and targets this Instance. Completion is recorded
     * only by the Worker's acknowledgement after persisting its new address.
     */
    async commitInstance(
        migrationId: string,
        instance: string,
    ): Promise<boolean> {
        return await this.#exclusive(async () => {
            const current = await this.#read();
            return (
                current !== null &&
                current.migrationId === migrationId &&
                (current.targetInstances === undefined ||
                    current.targetInstances.includes(instance))
            );
        });
    }

    async #read(): Promise<ReverseMigrationDirective | null> {
        try {
            const raw = await readFile(this.#filePath, "utf8");
            const parsed = JSON.parse(raw) as Partial<StoredMigrationFile>;
            if (
                parsed.version !== 1 ||
                parsed.directive === undefined ||
                typeof parsed.directive.migrationId !== "string" ||
                typeof parsed.directive.controllerUrl !== "string" ||
                typeof parsed.directive.createdAt !== "string" ||
                !Array.isArray(parsed.directive.completedInstances) ||
                (parsed.directive.targetInstances !== undefined &&
                    (!Array.isArray(parsed.directive.targetInstances) ||
                        parsed.directive.targetInstances.some(
                            (name) => typeof name !== "string",
                        ))) ||
                typeof parsed.directive.failedInstances !== "object" ||
                parsed.directive.failedInstances === null
            ) {
                throw createRemoteError({
                    code: controlErrorCodes.configInvalid,
                    message: "Invalid reverse migration file. Check migration.json before changing the active migration.",
                    retryable: false,
                });
            }
            return parsed.directive;
        } catch (error) {
            if (
                typeof error === "object" &&
                error !== null &&
                "code" in error &&
                error.code === "ENOENT"
            ) {
                return null;
            }
            throw error;
        }
    }

    async #write(directive: ReverseMigrationDirective): Promise<void> {
        const dir = dirname(this.#filePath);
        await mkdir(dir, { mode: 0o700, recursive: true });
        await this.#fileSecurity.secureDirectory(dir);
        const temporary = `${this.#filePath}.${randomUUID()}.tmp`;
        const payload: StoredMigrationFile = { directive, version: 1 };
        const handle = await open(temporary, "wx", 0o600);
        try {
            await handle.writeFile(JSON.stringify(payload, null, 2), "utf8");
            await handle.sync();
        } catch (error) {
            await handle.close().catch(() => undefined);
            await rm(temporary, { force: true }).catch(() => undefined);
            throw error;
        }
        await handle.close();
        await this.#fileSecurity.secureFile(temporary);
        try {
            await rename(temporary, this.#filePath);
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
    if (
        parsed.protocol !== "https:" &&
        !(parsed.protocol === "http:" && isLoopback)
    ) {
        throw createRemoteError({
            code: controlErrorCodes.configValidationFailed,
            message:
                "Migration target controllerUrl must use https:// (or http:// for loopback).",
            retryable: false,
        });
    }
    return trimmed;
}

function normalizeSpki(value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed;
}
