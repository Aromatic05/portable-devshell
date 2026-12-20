import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse as parseToml } from "smol-toml";

import {
    Input,
    parseWorkspaceEnvDocument,
    type WorkspaceEnvDocument,
} from "@portable-devshell/shared";

import {
    ARTIFACT_RECORD_VERSION,
    type StoredArtifactShare,
    type StoredArtifactTransfer,
} from "../artifact/RecordStore.js";
import type { ContextStoredRecord } from "../context/Model.js";
import { parseRecord as parseContextRecord } from "../context/registry/Record.js";
import {
    emptyExtensionRegistry,
    parseExtensionRegistry,
    type ExtensionRegistrySnapshot,
} from "../extension/state/Model.js";
import type { ReverseCredentialRecord } from "../instance/reverse/credential/Record.js";
import type { ObjectRegistry } from "../object/Api.js";
import { openRegistryState } from "../object/Public.js";

/**
 * One-way, idempotent startup migration from pre-1.4 file stores under
 * `~/.devshell/control/` into `ObjectRegistry` (`control.sqlite3`).
 * Existing SQLite entries always take precedence; migrated legacy files are
 * removed only after the SQLite transaction commits.
 */
export async function migrateLegacyControlState(
    controlHomeDir: string,
    registry: ObjectRegistry,
): Promise<void> {
    await migrateReverseCredentials(join(controlHomeDir, "reverse"), registry);
    await migrateExtensionRegistry(join(controlHomeDir, "extensions", "registry.json"), registry);
    await migrateArtifactRecords(join(controlHomeDir, "artifacts"), registry);
    await migrateContexts(join(controlHomeDir, "contexts.json"), registry);
    await migrateWorkspaceEnvs(join(controlHomeDir, "environments"), registry);
}

async function migrateReverseCredentials(
    reverseDir: string,
    registry: ObjectRegistry,
): Promise<void> {
    const entries = readDirOrEmpty(reverseDir);
    const records: Record<string, ReverseCredentialRecord> = {};
    const files: string[] = [];
    for (const name of entries) {
        if (!name.endsWith(".json") || name === "migration.json") continue;
        const filePath = join(reverseDir, name);
        try {
            const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
            if (isReverseCredentialRecord(parsed)) {
                records[parsed.instance] = parsed;
                files.push(filePath);
            }
        } catch {
            // Skip malformed legacy credential files.
        }
    }
    if (files.length === 0) return;
    const state = openRegistryState<Record<string, ReverseCredentialRecord>>(
        registry,
        "/network/reverse/credentials",
        "network.reverse.credentials",
        {},
    );
    await state.update((current) => {
        let changed = false;
        const next = { ...current };
        for (const [instance, record] of Object.entries(records)) {
            if (!(instance in next)) {
                next[instance] = record;
                changed = true;
            }
        }
        return changed ? next : current;
    });
    removeFiles(files);
}

async function migrateExtensionRegistry(
    registryFile: string,
    registry: ObjectRegistry,
): Promise<void> {
    if (!existsSync(registryFile)) return;
    let legacy: ExtensionRegistrySnapshot;
    try {
        legacy = parseExtensionRegistry(JSON.parse(readFileSync(registryFile, "utf8")) as unknown);
    } catch {
        return;
    }
    const state = openRegistryState<ExtensionRegistrySnapshot>(
        registry,
        "/extensions/registry",
        "extensions.registry",
        emptyExtensionRegistry(),
    );
    await state.update((current) => {
        let changed = false;
        const extensions = { ...current.extensions };
        for (const [id, entry] of Object.entries(legacy.extensions)) {
            if (!(id in extensions)) {
                extensions[id] = entry;
                changed = true;
            }
        }
        return changed ? { ...current, extensions } : current;
    });
    removeFiles([registryFile]);
}

async function migrateArtifactRecords(
    artifactsDir: string,
    registry: ObjectRegistry,
): Promise<void> {
    const shares: Record<string, StoredArtifactShare> = {};
    const transfers: Record<string, StoredArtifactTransfer> = {};
    const files: string[] = [];
    for (const name of readDirOrEmpty(join(artifactsDir, "shares"))) {
        if (!name.endsWith(".json")) continue;
        const filePath = join(artifactsDir, "shares", name);
        try {
            const parsed = JSON.parse(
                readFileSync(filePath, "utf8"),
            ) as Partial<StoredArtifactShare>;
            if (parsed.version === ARTIFACT_RECORD_VERSION && parsed.result?.shareId) {
                shares[parsed.result.shareId] = parsed as StoredArtifactShare;
                files.push(filePath);
            }
        } catch {
            // Skip malformed legacy artifact share files.
        }
    }
    for (const name of readDirOrEmpty(join(artifactsDir, "transfers"))) {
        if (!name.endsWith(".json")) continue;
        const filePath = join(artifactsDir, "transfers", name);
        try {
            const parsed = JSON.parse(
                readFileSync(filePath, "utf8"),
            ) as Partial<StoredArtifactTransfer>;
            if (parsed.version === ARTIFACT_RECORD_VERSION && parsed.record?.transferId) {
                transfers[parsed.record.transferId] = parsed as StoredArtifactTransfer;
                files.push(filePath);
            }
        } catch {
            // Skip malformed legacy artifact transfer files.
        }
    }
    if (files.length === 0) return;
    const state = openRegistryState<{
        shares: Record<string, StoredArtifactShare>;
        transfers: Record<string, StoredArtifactTransfer>;
    }>(registry, "/artifacts/state", "artifacts.state", { shares: {}, transfers: {} });
    await state.update((current) => {
        let changed = false;
        const nextShares = { ...current.shares };
        const nextTransfers = { ...current.transfers };
        for (const [id, share] of Object.entries(shares)) {
            if (!(id in nextShares)) {
                nextShares[id] = share;
                changed = true;
            }
        }
        for (const [id, transfer] of Object.entries(transfers)) {
            if (!(id in nextTransfers)) {
                nextTransfers[id] = transfer;
                changed = true;
            }
        }
        return changed ? { shares: nextShares, transfers: nextTransfers } : current;
    });
    removeFiles(files);
}

async function migrateContexts(contextsFile: string, registry: ObjectRegistry): Promise<void> {
    const archivePath = `${contextsFile}.identity.sqlite3`;
    const hasMain = existsSync(contextsFile);
    const hasArchive = existsSync(archivePath);
    if (!hasMain && !hasArchive) return;

    const live: Record<string, ContextStoredRecord> = {};
    const archived: Record<string, ContextStoredRecord> = {};
    const cleanupFiles: string[] = [];

    if (hasMain) {
        try {
            const parsed = JSON.parse(readFileSync(contextsFile, "utf8")) as unknown;
            if (Input.isRecord(parsed) && parsed.version === 2 && Array.isArray(parsed.contexts)) {
                for (const item of parsed.contexts) {
                    const record = parseContextRecord(item);
                    if (record !== undefined) live[record.ctxId] = record;
                }
                cleanupFiles.push(contextsFile);
            }
        } catch {
            // Skip malformed legacy contexts file.
        }
    }

    if (hasArchive) {
        try {
            const db = new DatabaseSync(archivePath, { readOnly: true });
            try {
                const rows = db
                    .prepare("SELECT ctx_id, record FROM context_identity")
                    .all() as Array<{ ctx_id: string; record: unknown }>;
                for (const row of rows) {
                    if (typeof row.record !== "string") continue;
                    const record = parseContextRecord(JSON.parse(row.record) as unknown);
                    if (record !== undefined && record.ctxId === row.ctx_id) {
                        archived[row.ctx_id] = record;
                    }
                }
            } finally {
                db.close();
            }
            cleanupFiles.push(archivePath, `${archivePath}-wal`, `${archivePath}-shm`);
        } catch {
            // Skip unreadable legacy context archive.
        }
    }

    if (cleanupFiles.length === 0) return;
    const state = openRegistryState<{
        archived: Record<string, ContextStoredRecord>;
        live: Record<string, ContextStoredRecord>;
    }>(registry, "/contexts/state", "contexts.state", { archived: {}, live: {} });
    await state.update((current) => {
        let changed = false;
        const nextLive = { ...current.live };
        const nextArchived = { ...current.archived };
        for (const [id, record] of Object.entries(live)) {
            if (!(id in nextLive)) {
                nextLive[id] = record;
                changed = true;
            }
        }
        for (const [id, record] of Object.entries(archived)) {
            if (!(id in nextLive) && !(id in nextArchived)) {
                nextArchived[id] = record;
                changed = true;
            }
        }
        return changed ? { archived: nextArchived, live: nextLive } : current;
    });
    removeFiles(cleanupFiles);
}

async function migrateWorkspaceEnvs(
    environmentsDir: string,
    registry: ObjectRegistry,
): Promise<void> {
    const entries = readDirOrEmpty(environmentsDir);
    const docs: Record<string, WorkspaceEnvDocument> = {};
    const files: string[] = [];
    for (const name of entries) {
        if (!name.endsWith(".toml")) continue;
        const filePath = join(environmentsDir, name);
        const key = name.slice(0, -".toml".length);
        try {
            docs[key] = parseWorkspaceEnvDocument(parseToml(readFileSync(filePath, "utf8")));
            files.push(filePath);
        } catch {
            // Skip malformed legacy workspace env files.
        }
    }
    if (files.length === 0) return;
    const state = openRegistryState<Record<string, WorkspaceEnvDocument>>(
        registry,
        "/instances/workspace-envs",
        "instances.workspaceEnvs",
        {},
    );
    await state.update((current) => {
        let changed = false;
        const next = { ...current };
        for (const [key, doc] of Object.entries(docs)) {
            if (!(key in next)) {
                next[key] = doc;
                changed = true;
            }
        }
        return changed ? next : current;
    });
    removeFiles(files);
}

function isReverseCredentialRecord(value: unknown): value is ReverseCredentialRecord {
    return (
        Input.isRecord(value) &&
        value.version === 1 &&
        typeof value.instance === "string" &&
        value.instance.length > 0 &&
        (value.enrollmentState === "pending" ||
            value.enrollmentState === "enrolled" ||
            value.enrollmentState === "revoked")
    );
}

function readDirOrEmpty(dir: string): string[] {
    try {
        return readdirSync(dir);
    } catch {
        return [];
    }
}

function removeFiles(files: readonly string[]): void {
    for (const file of files) {
        rmSync(file, { force: true });
    }
}
