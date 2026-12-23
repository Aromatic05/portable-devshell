import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse as parseToml } from "smol-toml";

import {
    Input,
    normalizeConfigInstanceDraft,
    parseConfigInstanceDraft,
    parseWorkspaceEnvDocument,
    toConfigInstanceDraft,
    type JsonValue,
    type ReverseMigrationDirective,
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
    await migrateReverseInvites(join(controlHomeDir, "reverse", "invites"), registry);
    await migrateReverseMigration(join(controlHomeDir, "reverse", "migration.json"), registry);
    await migrateExtensionRegistry(join(controlHomeDir, "extensions", "registry.json"), registry);
    await migrateExtensionConfigs(join(controlHomeDir, "extensions", "state"), registry);
    await migrateArtifactRecords(join(controlHomeDir, "artifacts"), registry);
    await migrateContexts(join(controlHomeDir, "contexts.json"), registry);
    await migrateWorkspaceEnvs(join(controlHomeDir, "environments"), registry);
    await migrateCleanupDebt(join(controlHomeDir, "lifecycle-cleanup.json"), registry);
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

async function migrateReverseInvites(invitesDir: string, registry: ObjectRegistry): Promise<void> {
    const entries = readDirOrEmpty(invitesDir);
    const records: Record<string, Record<string, JsonValue>> = {};
    const files: string[] = [];
    for (const name of entries) {
        if (!name.endsWith(".json")) continue;
        const filePath = join(invitesDir, name);
        try {
            const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
            if (isReverseInviteRecord(parsed)) {
                records[parsed.inviteId] = parsed;
                files.push(filePath);
            }
        } catch {
            // Skip malformed legacy invite files.
        }
    }
    if (files.length === 0) return;
    const state = openRegistryState<Record<string, Record<string, JsonValue>>>(
        registry,
        "/network/reverse/invites",
        "network.reverse.invites",
        {},
    );
    await state.update((current) => {
        let changed = false;
        const next = { ...current };
        for (const [inviteId, record] of Object.entries(records)) {
            if (!(inviteId in next)) {
                next[inviteId] = record;
                changed = true;
            }
        }
        return changed ? next : current;
    });
    removeFiles(files);
}

async function migrateReverseMigration(
    migrationFile: string,
    registry: ObjectRegistry,
): Promise<void> {
    if (!existsSync(migrationFile)) return;
    let directive: ReverseMigrationDirective | undefined;
    try {
        const parsed = JSON.parse(readFileSync(migrationFile, "utf8")) as unknown;
        if (
            Input.isRecord(parsed) &&
            parsed.version === 1 &&
            isReverseMigrationDirective(parsed.directive)
        ) {
            directive = parsed.directive;
        } else if (isReverseMigrationDirective(parsed)) {
            directive = parsed;
        }
    } catch {
        return;
    }
    if (directive === undefined) return;
    const state = openRegistryState<ReverseMigrationDirective | null>(
        registry,
        "/network/reverse/migration",
        "network.reverse.migration",
        null,
    );
    await state.update((current) => (current === null ? directive : current));
    removeFiles([migrationFile]);
}

async function migrateExtensionConfigs(
    stateRootDir: string,
    registry: ObjectRegistry,
): Promise<void> {
    for (const id of readDirOrEmpty(stateRootDir)) {
        if (!/^[a-z][a-z0-9-]*$/u.test(id)) continue;
        const configFile = join(stateRootDir, id, "config.json");
        if (!existsSync(configFile)) continue;
        let parsed: unknown;
        try {
            parsed = JSON.parse(readFileSync(configFile, "utf8")) as unknown;
        } catch {
            continue;
        }
        if (!Input.isRecord(parsed)) continue;
        const legacy = parsed as Readonly<Record<string, JsonValue>>;
        const state = openRegistryState<Readonly<Record<string, JsonValue>> | null>(
            registry,
            `/config/extensions/${id}`,
            "config.extension",
            null,
        );
        await state.update((current) => {
            if (current === null) return legacy;
            if (isEmptyExtensionConfig(current) && !isEmptyExtensionConfig(legacy)) {
                return legacy;
            }
            return current;
        });
        removeFiles([configFile]);
    }
}

async function migrateCleanupDebt(debtFile: string, registry: ObjectRegistry): Promise<void> {
    if (!existsSync(debtFile)) return;
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(debtFile, "utf8")) as unknown;
    } catch {
        return;
    }
    if (!Array.isArray(parsed)) return;
    const records: Record<string, Record<string, JsonValue>> = {};
    let invalidEntries = 0;
    for (const item of parsed) {
        const normalized = parseLegacyCleanupDebtRecord(item);
        if (normalized !== undefined) {
            records[normalized.generationId] = normalized.record;
        } else {
            invalidEntries += 1;
        }
    }
    if (Object.keys(records).length > 0) {
        const state = openRegistryState<Record<string, Record<string, JsonValue>>>(
            registry,
            "/instances/cleanup-debt",
            "instances.cleanupDebt",
            {},
        );
        await state.update((current) => {
            let changed = false;
            const next = { ...current };
            for (const [generationId, record] of Object.entries(records)) {
                if (!(generationId in next)) {
                    next[generationId] = record;
                    changed = true;
                }
            }
            return changed ? next : current;
        });
    }
    if (invalidEntries === 0) removeFiles([debtFile]);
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

function isReverseInviteRecord(
    value: unknown,
): value is Record<string, JsonValue> & { inviteId: string } {
    return (
        Input.isRecord(value) &&
        value.version === 1 &&
        typeof value.inviteId === "string" &&
        value.inviteId.length > 0 &&
        typeof value.codeHash === "string" &&
        value.codeHash.length > 0 &&
        Array.isArray(value.enrolledInstances)
    );
}

function isReverseMigrationDirective(value: unknown): value is ReverseMigrationDirective {
    return (
        Input.isRecord(value) &&
        typeof value.migrationId === "string" &&
        value.migrationId.length > 0 &&
        typeof value.controllerUrl === "string" &&
        value.controllerUrl.length > 0
    );
}

function isEmptyExtensionConfig(value: unknown): boolean {
    if (value === null || value === undefined || value === "") return true;
    if (Array.isArray(value)) return value.length === 0;
    if (Input.isRecord(value)) return Object.values(value).every(isEmptyExtensionConfig);
    return false;
}

function parseLegacyCleanupDebtRecord(
    value: unknown,
): { generationId: string; record: Record<string, JsonValue> } | undefined {
    if (!Input.isRecord(value)) return undefined;
    if (
        value.operation !== "delete" &&
        value.operation !== "disable" &&
        value.operation !== "rebuild"
    ) {
        return undefined;
    }
    let serializedInstance: JsonValue;
    let instanceName: string;
    try {
        const instance = normalizeConfigInstanceDraft(
            parseConfigInstanceDraft(value.instance, ["instance"]),
        );
        instanceName = instance.name;
        serializedInstance = toConfigInstanceDraft(instance) as unknown as JsonValue;
    } catch {
        return undefined;
    }
    if (
        value.skipRuntimeRetirement !== undefined &&
        typeof value.skipRuntimeRetirement !== "boolean"
    ) {
        return undefined;
    }
    if (
        value.generationId !== undefined &&
        (typeof value.generationId !== "string" || value.generationId.length === 0)
    ) {
        return undefined;
    }
    if (value.remoteAbandoned !== undefined && typeof value.remoteAbandoned !== "boolean") {
        return undefined;
    }
    if (value.orphaned !== undefined && typeof value.orphaned !== "boolean") return undefined;
    if (value.createdAt !== undefined && typeof value.createdAt !== "string") return undefined;
    if (value.lastFailure !== undefined && typeof value.lastFailure !== "string") return undefined;
    if (
        value.abandonedContextAlerts !== undefined &&
        (!Array.isArray(value.abandonedContextAlerts) ||
            !value.abandonedContextAlerts.every((workspace) => typeof workspace === "string"))
    ) {
        return undefined;
    }
    const generationId = (value.generationId as string | undefined) ?? `legacy:${instanceName}`;
    return {
        generationId,
        record: {
            generationId,
            instance: serializedInstance,
            operation: value.operation,
            ...(value.remoteAbandoned === undefined
                ? {}
                : { remoteAbandoned: value.remoteAbandoned }),
            ...(value.orphaned === undefined ? {} : { orphaned: value.orphaned }),
            ...(value.createdAt === undefined ? {} : { createdAt: value.createdAt }),
            ...(value.lastFailure === undefined ? {} : { lastFailure: value.lastFailure }),
            ...(value.abandonedContextAlerts === undefined
                ? {}
                : { abandonedContextAlerts: value.abandonedContextAlerts }),
            ...(value.skipRuntimeRetirement === undefined
                ? {}
                : { skipRuntimeRetirement: value.skipRuntimeRetirement }),
        },
    };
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
