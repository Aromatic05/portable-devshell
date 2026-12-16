import { chmod, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
    createRemoteError,
    type ArtifactShareResult,
    type ArtifactTransferRecord,
    type ArtifactTransferStartInput,
    type JsonValue,
} from "@portable-devshell/shared";
import { atomicWriteJson, isMissing, syncDirectory } from "../util/Fs.js";

export const ARTIFACT_RECORD_VERSION = 1;

export interface StoredArtifactShare {
    authorityInstance: string; authorityInstanceId?: string; authorityLegacyUnbound?: boolean;
    createdByContextId?: string; legacyUnbound?: boolean; ownerInstanceId?: string;
    payloadClosed: boolean; payloadId: string; result: ArtifactShareResult;
    sourceInstance: string; terminalAtMs?: number; token: string; version: number;
}

export interface StoredArtifactTransfer {
    authorityInstanceId?: string; authorityLegacyUnbound?: boolean; cancelRequested: boolean;
    createdByContextId?: string; defaultInstance: string; legacyUnbound?: boolean;
    ownerInstanceId?: string; payloadId?: string; receiveId?: string;
    record: ArtifactTransferRecord; request: ArtifactTransferStartInput;
    requiresAuthorizationLease?: boolean; sourceLegacyUnbound?: boolean;
    targetInstanceId?: string; targetLegacyUnbound?: boolean; version: number;
}

export type InstanceSlotRef = readonly [name: string, id: string | undefined, unbound?: boolean];

export function matchesArtifactInstance(
    recordedName: string, recordedId: string | undefined, legacyUnbound: boolean,
    targetName: string, targetId: string | undefined,
): boolean {
    const normalizedTargetId = targetId?.trim().toLowerCase();
    if (normalizedTargetId !== undefined && recordedId !== undefined) return recordedId.trim().toLowerCase() === normalizedTargetId;
    if (recordedId !== undefined) return recordedName !== "host" && recordedName === targetName;
    return !legacyUnbound && recordedName !== "host" && recordedName === targetName;
}

export const matchesAnyInstanceSlot = (slots: readonly InstanceSlotRef[], targetName: string, targetId: string | undefined): boolean =>
    slots.some(([name, id, unbound]) => matchesArtifactInstance(name, id, unbound === true, targetName, targetId));

export function migrateInstanceSlot(
    recordedName: string, currentId: string | undefined, alreadyUnbound: boolean,
    resolveInstanceId: ((instanceName: string) => string | undefined) | undefined, embeddedId?: string,
): { changed: boolean; id?: string; unbound?: boolean } {
    if (currentId !== undefined) return { changed: false, id: currentId };
    if (embeddedId !== undefined) return { changed: true, id: embeddedId };
    if (recordedName === "host" || alreadyUnbound || resolveInstanceId === undefined) return { changed: false };
    const resolved = resolveInstanceId(recordedName);
    return resolved !== undefined ? { changed: true, id: resolved } : { changed: true, unbound: true };
}

export function applyInstanceSlotMigration(
    name: string, currentId: string | undefined, alreadyUnbound: boolean,
    resolveId: ((instanceName: string) => string | undefined) | undefined,
    assign: (result: { id?: string; unbound?: boolean }) => void,
    embeddedId?: string, known?: readonly (readonly [string, string | undefined])[],
): boolean {
    const resolver = resolveId && known
        ? (n: string) => known.find(([kn, ki]) => kn === n && ki !== undefined)?.[1] ?? resolveId(n)
        : resolveId;
    const res = migrateInstanceSlot(name, currentId, alreadyUnbound, resolver, embeddedId);
    if (res.id !== undefined || res.unbound) assign(res);
    return res.changed;
}

export function resolveInstanceSlotId(
    name: string, explicitId: string | undefined,
    resolveId: ((instanceName: string) => string | undefined) | undefined,
    known?: readonly (readonly [string, string | undefined])[],
): string | undefined {
    if (explicitId !== undefined) return explicitId;
    if (name === "host") return undefined;
    if (known) for (const [kName, kId] of known) if (kName === name && kId !== undefined) return kId;
    return resolveId?.(name);
}

export function resolveLiveInstanceName(
    recordedName: string, recordedId: string | undefined, legacyUnbound: boolean | undefined,
    resolveInstanceName: ((instanceId: string) => string | undefined) | undefined,
): string | undefined {
    if (recordedName === "host") return "host";
    if (legacyUnbound === true && recordedId === undefined) return undefined;
    if (recordedId !== undefined && resolveInstanceName !== undefined) return resolveInstanceName(recordedId);
    return recordedName;
}

export function isInstanceSlotLive(
    recordedName: string, recordedId: string | undefined, unbound: boolean,
    resolveInstanceName: ((instanceId: string) => string | undefined) | undefined,
    resolveInstanceId: ((instanceName: string) => string | undefined) | undefined,
): boolean {
    if (recordedName === "host") return true;
    if (unbound && recordedId === undefined) return false;
    if (recordedId === undefined) return true;
    if (resolveInstanceName !== undefined) return resolveInstanceName(recordedId) !== undefined;
    if (resolveInstanceId !== undefined) {
        const liveId = resolveInstanceId(recordedName);
        return liveId !== undefined && liveId.trim().toLowerCase() === recordedId.trim().toLowerCase();
    }
    return true;
}

export async function mutateAndPersistRecord<T extends object>(
    record: T, mutate: () => void, persist: (record: T) => Promise<void>,
): Promise<void> {
    const previous = structuredClone(record);
    mutate();
    try {
        await persist(record);
    } catch (error) {
        for (const key of Object.keys(record) as Array<keyof T>) delete record[key];
        for (const [key, value] of Object.entries(structuredClone(previous))) {
            if (value !== undefined) (record as Record<string, unknown>)[key] = value;
        }
        throw error;
    }
}

export async function compactTerminalRecords<T>(
    items: T[], limit: number, compare: (left: T, right: T) => number,
    deletePersisted: (item: T) => Promise<void>, onDeleted: (item: T) => void,
): Promise<void> {
    if (items.length <= limit) return;
    items.sort(compare);
    for (const item of items.slice(0, items.length - limit)) {
        try { await deletePersisted(item); } catch { return; }
        onDeleted(item);
    }
}

export async function enqueueKeyed<T>(queues: Map<string, Promise<unknown>>, key: string, operation: () => Promise<T>): Promise<T> {
    const current = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(operation);
    queues.set(key, current);
    try { return await current; } finally { if (queues.get(key) === current) queues.delete(key); }
}

export const artifactRemoteError = (code: string, message: string, details?: Record<string, JsonValue>, retryable = false) =>
    createRemoteError({ code, message, retryable, ...(details !== undefined ? { details } : {}) });

export const toJsonValue = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;

export class ArtifactRecordStore {
    readonly #sharesDir: string;
    readonly #storageDir: string;
    readonly #transfersDir: string;
    readonly #writeQueues = new Map<string, Promise<unknown>>();

    constructor(storageDir: string) {
        this.#storageDir = storageDir;
        this.#sharesDir = join(storageDir, "shares");
        this.#transfersDir = join(storageDir, "transfers");
    }

    async initialize(): Promise<void> {
        await mkdir(this.#sharesDir, { mode: 0o700, recursive: true });
        await mkdir(this.#transfersDir, { mode: 0o700, recursive: true });
        for (const dir of [this.#storageDir, this.#sharesDir, this.#transfersDir]) await chmod(dir, 0o700);
    }

    async loadShares(): Promise<StoredArtifactShare[]> { return await this.#loadRecords<StoredArtifactShare>(this.#sharesDir); }
    async loadTransfers(): Promise<StoredArtifactTransfer[]> { return await this.#loadRecords<StoredArtifactTransfer>(this.#transfersDir); }
    async persistShare(share: StoredArtifactShare): Promise<void> { await this.#persistJson(join(this.#sharesDir, `${share.result.shareId}.json`), share); }
    async persistTransfer(transfer: StoredArtifactTransfer): Promise<void> { await this.#persistJson(join(this.#transfersDir, `${transfer.record.transferId}.json`), transfer); }
    async deleteShare(shareId: string): Promise<void> { await this.#deleteJson(join(this.#sharesDir, `${shareId}.json`)); }
    async deleteTransfer(transferId: string): Promise<void> { await this.#deleteJson(join(this.#transfersDir, `${transferId}.json`)); }

    async #loadRecords<T extends { version: number }>(directory: string): Promise<T[]> {
        const records: T[] = [];
        for (const file of (await readdir(directory)).filter((f) => f.endsWith(".json"))) {
            const stored = await readJsonFile<T>(join(directory, file));
            if (stored !== undefined && stored.version === ARTIFACT_RECORD_VERSION) records.push(stored);
        }
        return records;
    }

    async #persistJson(path: string, value: unknown): Promise<void> {
        await enqueueKeyed(this.#writeQueues, path, () => atomicWriteJson(path, value));
    }

    async #deleteJson(path: string): Promise<void> {
        await enqueueKeyed(this.#writeQueues, path, async () => { await rm(path, { force: true }); await syncDirectory(dirname(path)); });
    }
}

async function readJsonFile<T>(path: string): Promise<T | undefined> {
    let body: string;
    try { body = await readFile(path, "utf8"); } catch (error: unknown) {
        if (isMissing(error)) return undefined;
        throw error;
    }
    try { return JSON.parse(body) as T; } catch { return undefined; }
}
