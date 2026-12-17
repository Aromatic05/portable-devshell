import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
    createRemoteError,
    type ArtifactShareResult,
    type ArtifactTransferRecord,
    type ArtifactTransferStartInput,
    type JsonValue,
} from "@portable-devshell/shared";
import type { StateNode } from "../object/Api.js";
import { ObjectRegistry } from "../object/Public.js";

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

interface StoredArtifactState {
    shares: Record<string, StoredArtifactShare>;
    transfers: Record<string, StoredArtifactTransfer>;
}

const ARTIFACT_STATE_PATH = "/control/artifacts/state";

export class ArtifactRecordStore {
    readonly #ownedRegistry?: ObjectRegistry;
    readonly #state: StateNode<StoredArtifactState>;

    constructor(storageDir: string, objectRegistry?: ObjectRegistry) {
        const registry = objectRegistry ?? (this.#ownedRegistry = new ObjectRegistry(join(storageDir, "control.sqlite3")));
        this.#state = registry.getState<StoredArtifactState>(ARTIFACT_STATE_PATH)
            ?? registry.state<StoredArtifactState>(ARTIFACT_STATE_PATH, "control.artifacts.state", { shares: {}, transfers: {} }, {
                kind: "sqlite",
                migrate: () => migrateLegacyArtifactRecords(storageDir),
            });
    }

    dispose(): void { this.#ownedRegistry?.dispose(); }
    async initialize(): Promise<void> {}
    async loadShares(): Promise<StoredArtifactShare[]> { return Object.values(this.#state.get().shares); }
    async loadTransfers(): Promise<StoredArtifactTransfer[]> { return Object.values(this.#state.get().transfers); }
    async persistShare(share: StoredArtifactShare): Promise<void> {
        await this.#state.update((state) => ({ ...state, shares: { ...state.shares, [share.result.shareId]: share } }));
    }
    async persistTransfer(transfer: StoredArtifactTransfer): Promise<void> {
        await this.#state.update((state) => ({ ...state, transfers: { ...state.transfers, [transfer.record.transferId]: transfer } }));
    }
    async deleteShare(shareId: string): Promise<void> {
        await this.#state.update((state) => {
            if (!(shareId in state.shares)) return state;
            const shares = { ...state.shares };
            delete shares[shareId];
            return { ...state, shares };
        });
    }
    async deleteTransfer(transferId: string): Promise<void> {
        await this.#state.update((state) => {
            if (!(transferId in state.transfers)) return state;
            const transfers = { ...state.transfers };
            delete transfers[transferId];
            return { ...state, transfers };
        });
    }
}

function migrateLegacyArtifactRecords(storageDir: string) {
    const shares: Record<string, StoredArtifactShare> = {};
    const transfers: Record<string, StoredArtifactTransfer> = {};
    const files: string[] = [];
    for (const [sub, target] of [
        ["shares", (item: StoredArtifactShare) => { shares[item.result.shareId] = item; }],
        ["transfers", (item: StoredArtifactTransfer) => { transfers[item.record.transferId] = item; }],
    ] as const) {
        const dir = join(storageDir, sub);
        let entries: string[];
        try { entries = readdirSync(dir); } catch { continue; }
        for (const file of entries) {
            if (!file.endsWith(".json")) continue;
            const filePath = join(dir, file);
            try {
                const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { version?: number };
                if (parsed.version === ARTIFACT_RECORD_VERSION) {
                    (target as (item: unknown) => void)(parsed);
                    files.push(filePath);
                }
            } catch { /* skip malformed legacy files */ }
        }
    }
    if (files.length === 0) return undefined;
    return { value: { shares, transfers }, finalize: () => { for (const f of files) rmSync(f, { force: true }); } };
}
