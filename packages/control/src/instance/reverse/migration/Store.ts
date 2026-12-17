import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ControlPathHome, controlErrorCodes, createRemoteError, type ReverseMigrationDirective } from "@portable-devshell/shared";
import type { StateNode } from "../../../object/Api.js";
import { ObjectRegistry } from "../../../object/Public.js";

const STATE_PATH = "/network/reverse/migration";

export class ReverseMigrationStore {
    readonly #ownedRegistry?: ObjectRegistry;
    readonly #state: StateNode<ReverseMigrationDirective | null>;

    constructor(homeDirectory?: string, objectRegistry?: ObjectRegistry) {
        const paths = new ControlPathHome(homeDirectory);
        const registry = objectRegistry ?? (this.#ownedRegistry = new ObjectRegistry(join(paths.controlHomeDir, "control.sqlite3")));
        this.#state = registry.getState<ReverseMigrationDirective | null>(STATE_PATH)
            ?? registry.state<ReverseMigrationDirective | null>(STATE_PATH, "network.reverse.migration", null, {
                kind: "sqlite",
                migrate: () => migrateLegacyMigration(join(paths.reverseDir, "migration.json")),
            });
    }

    dispose(): void { this.#ownedRegistry?.dispose(); }

    async getDirective(): Promise<ReverseMigrationDirective | null> { return this.#state.get(); }

    async startMigration(input: { controllerUrl: string; spkiSha256?: string; targetInstances?: readonly string[] }): Promise<ReverseMigrationDirective> {
        const url = validateTargetControllerUrl(input.controllerUrl);
        const spki = input.spkiSha256?.trim() || undefined;
        const directive: ReverseMigrationDirective = {
            completedInstances: [],
            controllerUrl: url,
            createdAt: new Date().toISOString(),
            failedInstances: {},
            migrationId: randomUUID(),
            ...(input.targetInstances === undefined ? {} : { targetInstances: [...new Set(input.targetInstances)].sort() }),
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

    async recordInstanceOutcome(migrationId: string, instance: string, ok: boolean, error?: string): Promise<ReverseMigrationDirective | null> {
        let updated: ReverseMigrationDirective | null = null;
        await this.#state.update((current) => {
            if (current === null || current.migrationId !== migrationId || (current.targetInstances !== undefined && !current.targetInstances.includes(instance))) {
                updated = current;
                return current;
            }
            if (current.completedInstances.includes(instance)) { updated = current; return current; }
            const completed = new Set(current.completedInstances);
            const failed = { ...current.failedInstances };
            if (ok) { completed.add(instance); delete failed[instance]; }
            else failed[instance] = (error ?? "migration failed").slice(0, 240);
            updated = { ...current, completedInstances: [...completed].sort(), failedInstances: failed };
            return updated;
        });
        return updated === null ? null : structuredClone(updated);
    }

    async commitInstance(migrationId: string, instance: string): Promise<boolean> {
        let ok = false;
        await this.#state.update((current) => {
            ok = current !== null && current.migrationId === migrationId && (current.targetInstances === undefined || current.targetInstances.includes(instance));
            return current;
        });
        return ok;
    }
}

function migrateLegacyMigration(filePath: string) {
    try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { directive?: ReverseMigrationDirective; version?: number };
        if (parsed.version !== 1 || typeof parsed.directive?.migrationId !== "string" || typeof parsed.directive.controllerUrl !== "string") return undefined;
        return { value: parsed.directive, finalize: () => rmSync(filePath, { force: true }) };
    } catch {
        return undefined;
    }
}

function validateTargetControllerUrl(raw: string): string {
    const trimmed = raw.trim().replace(/\/+$/u, "");
    let parsed: URL;
    try { parsed = new URL(trimmed); }
    catch { throw createRemoteError({ code: controlErrorCodes.configValidationFailed, message: "Migration target controllerUrl must be a valid URL.", retryable: false }); }
    const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1" || parsed.hostname === "[::1]";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
        throw createRemoteError({ code: controlErrorCodes.configValidationFailed, message: "Migration target controllerUrl must use https:// (or http:// for loopback).", retryable: false });
    }
    return trimmed;
}
