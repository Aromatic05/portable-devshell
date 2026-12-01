import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

import type { ContextExternalBinding } from "@portable-devshell/shared";

import type { ContextDocument, ContextStoredRecord } from "../Model.js";
import { ContextIdentityArchive } from "./Archive.js";
import {
    cloneContextMap,
    cloneStoredRecord,
    isDocument,
    isMissing,
    parseRecord,
    restoreContextMap,
    upgradeContextDocument,
} from "./Record.js";

export interface ContextRegistryPersistenceOptions {
    contexts: Map<string, ContextStoredRecord>;
    filePath?: string;
    maxTerminalContexts: number;
    now: () => number;
    ttlMs: number;
}

/**
 * Owns atomic JSON persistence, transactional rollback, and hot/cold archive
 * hydration and collection coordination for ContextRegistry.
 */
export class ContextRegistryPersistence {
    #archive?: ContextIdentityArchive;
    readonly #contexts: Map<string, ContextStoredRecord>;
    readonly #filePath?: string;
    readonly #maxTerminalContexts: number;
    readonly #now: () => number;
    readonly #persistedExpiresAt = new Map<string, number>();
    readonly #ttlMs: number;

    constructor(options: ContextRegistryPersistenceOptions) {
        this.#contexts = options.contexts;
        this.#filePath = options.filePath;
        this.#maxTerminalContexts = options.maxTerminalContexts;
        this.#now = options.now;
        this.#ttlMs = options.ttlMs;
    }

    async initialize(): Promise<void> {
        if (this.#filePath !== undefined) {
            await mkdir(dirname(this.#filePath), {
                recursive: true,
                mode: 0o700,
            });
            const path = `${this.#filePath}.identity.sqlite3`;
            if (existsSync(path)) {
                this.#archive = new ContextIdentityArchive(path);
            }
        }
        await this.#load();
        const previous = cloneContextMap(this.#contexts);
        try {
            const expired = this.expireOverdue(this.#now());
            let collected = false;
            if (this.#filePath !== undefined) {
                for (const record of this.#contexts.values()) {
                    if (
                        record.status !== "expired" ||
                        record.cleanupPending !== false ||
                        (record.pendingEnvironmentCleanup?.length ?? 0) > 0
                    ) {
                        continue;
                    }
                    this.#archive ??= new ContextIdentityArchive(
                        `${this.#filePath}.identity.sqlite3`,
                    );
                    this.#archive.collect(record);
                    this.#contexts.delete(record.ctxId);
                    this.#persistedExpiresAt.delete(record.ctxId);
                    collected = true;
                }
            }
            const compacted = this.#compactTerminalContexts();
            if (expired || collected || compacted) {
                await this.#persist();
            }
        } catch (error) {
            restoreContextMap(this.#contexts, previous);
            throw error;
        }
    }

    close(): void {
        this.#archive?.close();
        this.#archive = undefined;
    }

    hasArchived(ctxId: string): boolean {
        return this.#archive?.has(ctxId) === true;
    }

    getArchived(ctxId: string): ContextStoredRecord | undefined {
        return this.#archive?.get(ctxId);
    }

    archivedByInstance(instance: string): ContextStoredRecord[] {
        return this.#archive?.byInstance(instance) ?? [];
    }

    archivedByExternal(
        external: ContextExternalBinding,
        principal: string,
    ): ContextStoredRecord[] {
        return this.#archive?.byExternal(external, principal) ?? [];
    }

    allRecords(): ContextStoredRecord[] {
        return [
            ...this.#contexts.values(),
            ...(this.#archive?.list() ?? []).filter(
                (record) => !this.#contexts.has(record.ctxId),
            ),
        ];
    }

    forget(ctxId: string): void {
        this.#persistedExpiresAt.delete(ctxId);
        this.#archive?.forget(ctxId);
    }

    async collectSettled(ctxId: string): Promise<void> {
        if (this.#filePath === undefined) return;
        const record = this.#contexts.get(ctxId);
        if (
            record?.status !== "expired" ||
            record.cleanupPending !== false ||
            (record.pendingEnvironmentCleanup?.length ?? 0) !== 0
        ) {
            return;
        }
        this.#archive ??= new ContextIdentityArchive(
            `${this.#filePath}.identity.sqlite3`,
        );
        this.#archive.collect(record);
        await this.mutateAndPersist(() => {
            this.#contexts.delete(ctxId);
        });
        this.#persistedExpiresAt.delete(ctxId);
    }

    async mutateAndPersist(mutate: () => void): Promise<void> {
        const previous = cloneContextMap(this.#contexts);
        try {
            mutate();
            this.expireOverdue(this.#now());
            this.#compactTerminalContexts();
            await this.#persist();
        } catch (error) {
            restoreContextMap(this.#contexts, previous);
            throw error;
        }
    }

    async touchRecord(record: ContextStoredRecord, now: number): Promise<void> {
        const previous = cloneStoredRecord(record);
        const persistedUntil =
            this.#persistedExpiresAt.get(record.ctxId) ??
            Date.parse(record.expiresAt);
        this.#persistedExpiresAt.set(record.ctxId, persistedUntil);
        record.lastAccessedAt = new Date(now).toISOString();
        record.expiresAt = new Date(now + this.#ttlMs).toISOString();
        if (persistedUntil - now > this.#ttlMs / 2) return;
        try {
            await this.#persist();
        } catch (error) {
            this.#contexts.set(previous.ctxId, previous);
            throw error;
        }
    }

    expireOverdue(now: number): boolean {
        let changed = false;
        for (const record of this.#contexts.values()) {
            if (
                record.status === "active" &&
                Date.parse(record.expiresAt) <= now
            ) {
                record.status = "expired";
                changed = true;
            }
        }
        return changed;
    }

    async #load(): Promise<void> {
        if (this.#filePath === undefined) {
            return;
        }
        let raw: string;
        try {
            raw = await readFile(this.#filePath, "utf8");
        } catch (error) {
            if (isMissing(error)) {
                return;
            }
            throw error;
        }
        const current = JSON.parse(raw) as unknown;
        if (
            typeof current === "object" &&
            current !== null &&
            !Array.isArray(current) &&
            (current as { version?: unknown }).version === 1
        ) {
            await upgradeContextDocument(this.#filePath);
            raw = await readFile(this.#filePath, "utf8");
        }
        const parsed = JSON.parse(raw) as unknown;
        if (!isDocument(parsed)) {
            throw new Error(`Invalid MCP context registry: ${this.#filePath}`);
        }
        this.#contexts.clear();
        for (const value of parsed.contexts) {
            const record = parseRecord(value);
            if (record !== undefined) {
                this.#contexts.set(record.ctxId, record);
                continue;
            }
            throw new Error(
                `Invalid MCP context registry record: ${this.#filePath}`,
            );
        }
    }

    #compactTerminalContexts(): boolean {
        // Expired Contexts retain their identity and workspace bindings so a
        // later call can rehydrate resources without requiring environ_info.
        const terminal = [...this.#contexts.values()]
            .filter((record) => record.status === "disabled")
            .sort((left, right) => {
                const created = left.createdAt.localeCompare(right.createdAt);
                return created === 0
                    ? left.ctxId.localeCompare(right.ctxId)
                    : created;
            });
        let changed = false;
        const overflow = Math.max(
            0,
            terminal.length - this.#maxTerminalContexts,
        );
        for (const record of terminal.slice(0, overflow)) {
            if (record.cleanupPending === false) {
                this.#contexts.delete(record.ctxId);
                this.#persistedExpiresAt.delete(record.ctxId);
                changed = true;
                continue;
            }
            if (record.cleanupPending !== true) {
                record.cleanupPending = true;
                changed = true;
            }
        }
        return changed;
    }

    async #persist(): Promise<void> {
        if (this.#filePath === undefined) {
            return;
        }
        const directory = dirname(this.#filePath);
        await mkdir(directory, { mode: 0o700, recursive: true });
        const document: ContextDocument = {
            contexts: [...this.#contexts.values()].sort((left, right) =>
                left.createdAt.localeCompare(right.createdAt),
            ),
            version: 2,
        };
        const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
        const file = await open(temporary, "wx", 0o600);
        try {
            await file.writeFile(`${JSON.stringify(document)}\n`, "utf8");
            await file.sync();
        } catch (error) {
            await file.close().catch(() => undefined);
            await rm(temporary, { force: true }).catch(() => undefined);
            throw error;
        }
        await file.close();
        try {
            await rename(temporary, this.#filePath);
            if (process.platform !== "win32") {
                const parent = await open(directory, "r");
                try {
                    await parent.sync();
                } finally {
                    await parent.close();
                }
            }
            for (const record of document.contexts) {
                this.#archive?.forget(record.ctxId);
                this.#persistedExpiresAt.set(
                    record.ctxId,
                    Date.parse(record.expiresAt),
                );
            }
        } catch (error) {
            await rm(temporary, { force: true }).catch(() => undefined);
            throw error;
        }
    }
}
