import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ContextExternalBinding } from "@portable-devshell/shared";
import type { ContextDocument, ContextStoredRecord } from "../Model.js";
import { ContextIdentityArchive } from "./Archive.js";
import {
    cloneContextMap, cloneStoredRecord, isDocument,
    parseRecord, restoreContextMap, upgradeContextDocument,
} from "./Record.js";
import { atomicWriteJson, isMissing } from "../../util/Fs.js";
import { isRecord } from "../../util/Input.js";

export interface ContextRegistryPersistenceOptions {
    contexts: Map<string, ContextStoredRecord>;
    filePath?: string;
    maxTerminalContexts: number;
    now: () => number;
    ttlMs: number;
}

/** Owns atomic JSON persistence, transactional rollback, and hot/cold archive coordination. */
export class ContextRegistryPersistence {
    #archive?: ContextIdentityArchive;
    readonly #options: ContextRegistryPersistenceOptions;
    readonly #persistedExpiresAt = new Map<string, number>();

    constructor(options: ContextRegistryPersistenceOptions) {
        this.#options = options;
    }

    async initialize(): Promise<void> {
        if (this.#options.filePath !== undefined) {
            await mkdir(dirname(this.#options.filePath), { recursive: true, mode: 0o700 });
            const archivePath = `${this.#options.filePath}.identity.sqlite3`;
            if (existsSync(archivePath)) this.#archive = new ContextIdentityArchive(archivePath);
        }
        await this.#load();
        await this.#withRollback(async () => {
            const expired = this.expireOverdue(this.#options.now());
            const collected = this.#collectAllSettled();
            const compacted = this.#compactTerminalContexts();
            if (expired || collected || compacted) await this.#persist();
        });
    }

    close(): void { this.#archive?.close(); this.#archive = undefined; }
    hasArchived = (ctxId: string): boolean => this.#archive?.has(ctxId) === true;
    getArchived = (ctxId: string): ContextStoredRecord | undefined => this.#archive?.get(ctxId);
    archivedByInstance = (instance: string): ContextStoredRecord[] => this.#archive?.byInstance(instance) ?? [];
    archivedByExternal = (external: ContextExternalBinding, principal: string): ContextStoredRecord[] =>
        this.#archive?.byExternal(external, principal) ?? [];
    allRecords = (): ContextStoredRecord[] => [
        ...this.#options.contexts.values(),
        ...(this.#archive?.list() ?? []).filter((r) => !this.#options.contexts.has(r.ctxId)),
    ];

    forget(ctxId: string): void {
        this.#persistedExpiresAt.delete(ctxId);
        this.#archive?.forget(ctxId);
    }

    async collectSettled(ctxId: string): Promise<void> {
        if (!this.#archiveIfSettled(this.#options.contexts.get(ctxId))) return;
        await this.mutateAndPersist(() => { this.#options.contexts.delete(ctxId); });
        this.#persistedExpiresAt.delete(ctxId);
    }

    mutateAndPersist(mutate: () => void): Promise<void> {
        return this.#withRollback(async () => {
            mutate();
            this.expireOverdue(this.#options.now());
            this.#compactTerminalContexts();
            await this.#persist();
        });
    }

    async #withRollback(operation: () => Promise<void>): Promise<void> {
        const previous = cloneContextMap(this.#options.contexts);
        try { await operation(); } catch (error) {
            restoreContextMap(this.#options.contexts, previous);
            throw error;
        }
    }

    async touchRecord(record: ContextStoredRecord, now: number): Promise<void> {
        const previous = cloneStoredRecord(record);
        const persistedUntil = this.#persistedExpiresAt.get(record.ctxId) ?? Date.parse(record.expiresAt);
        this.#persistedExpiresAt.set(record.ctxId, persistedUntil);
        record.lastAccessedAt = new Date(now).toISOString();
        record.expiresAt = new Date(now + this.#options.ttlMs).toISOString();
        if (persistedUntil - now > this.#options.ttlMs / 2) return;
        try { await this.#persist(); } catch (error) {
            this.#options.contexts.set(previous.ctxId, previous);
            throw error;
        }
    }

    expireOverdue(now: number): boolean {
        let changed = false;
        for (const record of this.#options.contexts.values()) {
            if (record.status === "active" && Date.parse(record.expiresAt) <= now) {
                record.status = "expired";
                changed = true;
            }
        }
        return changed;
    }

    #archiveIfSettled(record: ContextStoredRecord | undefined): boolean {
        if (
            this.#options.filePath === undefined ||
            record?.status !== "expired" ||
            record.cleanupPending !== false ||
            (record.pendingEnvironmentCleanup?.length ?? 0) !== 0
        ) return false;
        this.#archive ??= new ContextIdentityArchive(`${this.#options.filePath}.identity.sqlite3`);
        this.#archive.collect(record);
        return true;
    }

    #collectAllSettled(): boolean {
        let collected = false;
        for (const record of this.#options.contexts.values()) {
            if (!this.#archiveIfSettled(record)) continue;
            this.#options.contexts.delete(record.ctxId);
            this.#persistedExpiresAt.delete(record.ctxId);
            collected = true;
        }
        return collected;
    }

    async #load(): Promise<void> {
        const filePath = this.#options.filePath;
        if (filePath === undefined) return;
        let raw: string;
        try { raw = await readFile(filePath, "utf8"); } catch (error) {
            if (isMissing(error)) return;
            throw error;
        }
        let parsed = JSON.parse(raw) as unknown;
        if (isRecord(parsed) && parsed.version === 1) {
            await upgradeContextDocument(filePath);
            parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
        }
        if (!isDocument(parsed)) throw new Error(`Invalid MCP context registry: ${filePath}`);
        this.#options.contexts.clear();
        for (const value of parsed.contexts) {
            const record = parseRecord(value);
            if (record === undefined) throw new Error(`Invalid MCP context registry record: ${filePath}`);
            this.#options.contexts.set(record.ctxId, record);
        }
    }

    #compactTerminalContexts(): boolean {
        // Expired Contexts retain identity/bindings for rehydration without environ_info.
        const terminal = [...this.#options.contexts.values()]
            .filter((r) => r.status === "disabled")
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.ctxId.localeCompare(b.ctxId));
        let changed = false;
        for (const record of terminal.slice(0, Math.max(0, terminal.length - this.#options.maxTerminalContexts))) {
            if (record.cleanupPending === false) {
                this.#options.contexts.delete(record.ctxId);
                this.#persistedExpiresAt.delete(record.ctxId);
                changed = true;
            } else if (record.cleanupPending !== true) {
                record.cleanupPending = true;
                changed = true;
            }
        }
        return changed;
    }

    async #persist(): Promise<void> {
        if (this.#options.filePath === undefined) return;
        const document: ContextDocument = {
            contexts: [...this.#options.contexts.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
            version: 2,
        };
        await atomicWriteJson(this.#options.filePath, document, { ensureDir: true });
        for (const record of document.contexts) {
            this.#archive?.forget(record.ctxId);
            this.#persistedExpiresAt.set(record.ctxId, Date.parse(record.expiresAt));
        }
    }
}
