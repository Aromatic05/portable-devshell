import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import type {
    ArtifactShareResult,
    ArtifactTransferRecord,
    ArtifactTransferStartInput,
    JsonValue,
} from "@portable-devshell/shared";

export const ARTIFACT_RECORD_VERSION = 1;

export interface StoredArtifactShare {
    authorityInstance: string;
    authorityInstanceId?: string;
    authorityLegacyUnbound?: boolean;
    createdByContextId?: string;
    legacyUnbound?: boolean;
    ownerInstanceId?: string;
    payloadClosed: boolean;
    payloadId: string;
    result: ArtifactShareResult;
    sourceInstance: string;
    terminalAtMs?: number;
    token: string;
    version: number;
}

export interface StoredArtifactTransfer {
    authorityInstanceId?: string;
    authorityLegacyUnbound?: boolean;
    cancelRequested: boolean;
    createdByContextId?: string;
    defaultInstance: string;
    legacyUnbound?: boolean;
    ownerInstanceId?: string;
    payloadId?: string;
    receiveId?: string;
    record: ArtifactTransferRecord;
    request: ArtifactTransferStartInput;
    requiresAuthorizationLease?: boolean;
    sourceLegacyUnbound?: boolean;
    targetInstanceId?: string;
    targetLegacyUnbound?: boolean;
    version: number;
}

export function matchesArtifactInstance(
    recordedName: string,
    recordedId: string | undefined,
    legacyUnbound: boolean,
    targetName: string,
    targetId: string | undefined,
): boolean {
    const normalizedTargetId = targetId?.trim().toLowerCase();
    if (normalizedTargetId !== undefined && recordedId !== undefined) {
        return recordedId.trim().toLowerCase() === normalizedTargetId;
    }
    if (recordedId !== undefined) return recordedName !== "host" && recordedName === targetName;
    return !legacyUnbound && recordedName !== "host" && recordedName === targetName;
}

export function migrateInstanceSlot(
    recordedName: string,
    currentId: string | undefined,
    alreadyUnbound: boolean,
    resolveInstanceId: ((instanceName: string) => string | undefined) | undefined,
    embeddedId?: string,
): { changed: boolean; id?: string; unbound?: boolean } {
    if (currentId !== undefined) return { changed: false, id: currentId };
    if (embeddedId !== undefined) return { changed: true, id: embeddedId };
    if (recordedName === "host" || alreadyUnbound || resolveInstanceId === undefined) {
        return { changed: false };
    }
    const resolved = resolveInstanceId(recordedName);
    return resolved !== undefined
        ? { changed: true, id: resolved }
        : { changed: true, unbound: true };
}

export function resolveLiveInstanceName(
    recordedName: string,
    recordedId: string | undefined,
    legacyUnbound: boolean | undefined,
    resolveInstanceName: ((instanceId: string) => string | undefined) | undefined,
): string | undefined {
    if (recordedName === "host") return "host";
    if (legacyUnbound === true && recordedId === undefined) return undefined;
    if (recordedId !== undefined && resolveInstanceName !== undefined) {
        return resolveInstanceName(recordedId);
    }
    return recordedName;
}

export function toJsonValue(value: unknown): JsonValue {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export class ArtifactRecordStore {
    readonly #sharesDir: string;
    readonly #storageDir: string;
    readonly #transfersDir: string;
    readonly #writeQueues = new Map<string, Promise<void>>();

    constructor(storageDir: string) {
        this.#storageDir = storageDir;
        this.#sharesDir = join(storageDir, "shares");
        this.#transfersDir = join(storageDir, "transfers");
    }

    async initialize(): Promise<void> {
        await mkdir(this.#sharesDir, { mode: 0o700, recursive: true });
        await mkdir(this.#transfersDir, { mode: 0o700, recursive: true });
        for (const dir of [this.#storageDir, this.#sharesDir, this.#transfersDir]) {
            await chmod(dir, 0o700);
        }
    }

    async loadShares(): Promise<StoredArtifactShare[]> {
        return await this.#loadRecords<StoredArtifactShare>(this.#sharesDir);
    }

    async loadTransfers(): Promise<StoredArtifactTransfer[]> {
        return await this.#loadRecords<StoredArtifactTransfer>(this.#transfersDir);
    }

    async persistShare(share: StoredArtifactShare): Promise<void> {
        await this.#persistJson(join(this.#sharesDir, `${share.result.shareId}.json`), share);
    }

    async persistTransfer(transfer: StoredArtifactTransfer): Promise<void> {
        await this.#persistJson(
            join(this.#transfersDir, `${transfer.record.transferId}.json`),
            transfer,
        );
    }

    async deleteShare(shareId: string): Promise<void> {
        await this.#deleteJson(join(this.#sharesDir, `${shareId}.json`));
    }

    async deleteTransfer(transferId: string): Promise<void> {
        await this.#deleteJson(join(this.#transfersDir, `${transferId}.json`));
    }

    async #loadRecords<T extends { version: number }>(directory: string): Promise<T[]> {
        const records: T[] = [];
        for (const file of (await readdir(directory)).filter((f) => f.endsWith(".json"))) {
            const stored = await readJsonFile<T>(join(directory, file));
            if (stored !== undefined && stored.version === ARTIFACT_RECORD_VERSION) {
                records.push(stored);
            }
        }
        return records;
    }

    async #persistJson(path: string, value: unknown): Promise<void> {
        const body = `${JSON.stringify(value)}\n`;
        await this.#enqueue(path, async () => await atomicWriteJson(path, body));
    }

    async #deleteJson(path: string): Promise<void> {
        await this.#enqueue(path, async () => {
            await rm(path, { force: true });
            await syncDirectory(dirname(path));
        });
    }

    async #enqueue(path: string, operation: () => Promise<void>): Promise<void> {
        const previous = this.#writeQueues.get(path) ?? Promise.resolve();
        const current = previous.catch(() => undefined).then(operation);
        this.#writeQueues.set(path, current);
        try {
            await current;
        } finally {
            if (this.#writeQueues.get(path) === current) this.#writeQueues.delete(path);
        }
    }
}

async function readJsonFile<T>(path: string): Promise<T | undefined> {
    let body: string;
    try {
        body = await readFile(path, "utf8");
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
        throw error;
    }
    try {
        return JSON.parse(body) as T;
    } catch {
        return undefined;
    }
}

async function atomicWriteJson(path: string, body: string): Promise<void> {
    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const file = await open(temporaryPath, "wx", 0o600);
    try {
        await file.writeFile(body, "utf8");
        await file.sync();
        if (process.platform !== "win32") await chmod(temporaryPath, 0o600);
    } catch (error) {
        await file.close().catch(() => undefined);
        await rm(temporaryPath, { force: true }).catch(() => undefined);
        throw error;
    }
    await file.close();
    await rename(temporaryPath, path).catch(async (error) => {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
        throw error;
    });
    await syncDirectory(dirname(path));
}

async function syncDirectory(directoryPath: string): Promise<void> {
    if (process.platform === "win32") return;
    const directory = await open(directoryPath, "r");
    try {
        await directory.sync();
    } finally {
        await directory.close();
    }
}
