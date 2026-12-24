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
 * @compat legacy-control-file-state-v1
 * One-way, idempotent startup migration from pre-1.4 file stores under
 * `~/.devshell/control/` into `ObjectRegistry` (`control.sqlite3`).
 */
export async function migrateLegacyControlState(
    controlHomeDir: string,
    registry: ObjectRegistry,
): Promise<void> {
    await migrateDirMap<ReverseCredentialRecord>(
        join(controlHomeDir, "reverse"),
        ".json",
        registry,
        "/network/reverse/credentials",
        "network.reverse.credentials",
        (file, name) => {
            if (name === "migration.json") return undefined;
            const parsed = readJsonFile(file);
            return isReverseCredentialRecord(parsed) ? [parsed.instance, parsed] : undefined;
        },
    );
    await migrateDirMap<Record<string, JsonValue>>(
        join(controlHomeDir, "reverse", "invites"),
        ".json",
        registry,
        "/network/reverse/invites",
        "network.reverse.invites",
        (file) => {
            const parsed = readJsonFile(file);
            return isReverseInviteRecord(parsed) ? [parsed.inviteId, parsed] : undefined;
        },
    );
    await migrateReverseMigration(join(controlHomeDir, "reverse", "migration.json"), registry);
    await migrateExtensionRegistry(join(controlHomeDir, "extensions", "registry.json"), registry);
    await migrateExtensionConfigs(join(controlHomeDir, "extensions", "state"), registry);
    await migrateArtifactRecords(join(controlHomeDir, "artifacts"), registry);
    await migrateContexts(join(controlHomeDir, "contexts.json"), registry);
    await migrateDirMap<WorkspaceEnvDocument>(
        join(controlHomeDir, "environments"),
        ".toml",
        registry,
        "/instances/workspace-envs",
        "instances.workspaceEnvs",
        (file, name) => {
            try {
                return [
                    name.slice(0, -".toml".length),
                    parseWorkspaceEnvDocument(parseToml(readFileSync(file, "utf8"))),
                ];
            } catch {
                return undefined;
            }
        },
    );
    await migrateCleanupDebt(join(controlHomeDir, "lifecycle-cleanup.json"), registry);
}

function scanDir<T>(
    dir: string,
    suffix: string,
    parse: (filePath: string, fileName: string) => readonly [string, T] | undefined,
): { files: string[]; records: Record<string, T> } {
    const records: Record<string, T> = {};
    const files: string[] = [];
    for (const name of readDirOrEmpty(dir)) {
        if (!name.endsWith(suffix)) continue;
        const filePath = join(dir, name);
        const entry = parse(filePath, name);
        if (entry === undefined) continue;
        records[entry[0]] = entry[1];
        files.push(filePath);
    }
    return { files, records };
}

async function migrateDirMap<T>(
    dir: string,
    suffix: string,
    registry: ObjectRegistry,
    path: string,
    definitionId: string,
    parse: (filePath: string, fileName: string) => readonly [string, T] | undefined,
): Promise<void> {
    const { files, records } = scanDir(dir, suffix, parse);
    if (files.length === 0) return;
    await mergeMissingMap(registry, path, definitionId, records);
    removeFiles(files);
}

async function mergeMissingMap<T>(
    registry: ObjectRegistry,
    path: string,
    definitionId: string,
    incoming: Record<string, T>,
): Promise<void> {
    const state = openRegistryState<Record<string, T>>(registry, path, definitionId, {});
    await state.update((cur) => {
        const merged = mergeRecord(cur, incoming);
        return merged.changed ? merged.next : cur;
    });
}

function mergeRecord<T>(
    current: Record<string, T>,
    incoming: Record<string, T>,
    skip?: (key: string) => boolean,
): { changed: boolean; next: Record<string, T> } {
    let changed = false;
    const next = { ...current };
    for (const [key, value] of Object.entries(incoming)) {
        if (!(key in next) && !skip?.(key)) {
            next[key] = value;
            changed = true;
        }
    }
    return { changed, next };
}

async function migrateExtensionRegistry(registryFile: string, registry: ObjectRegistry) {
    const raw = readJsonFile(registryFile);
    if (raw === undefined) return;
    let legacy: ExtensionRegistrySnapshot;
    try {
        legacy = parseExtensionRegistry(raw);
    } catch {
        return;
    }
    const state = openRegistryState<ExtensionRegistrySnapshot>(
        registry,
        "/extensions/registry",
        "extensions.registry",
        emptyExtensionRegistry(),
    );
    await state.update((cur) => {
        const merged = mergeRecord(cur.extensions, legacy.extensions);
        return merged.changed ? { ...cur, extensions: merged.next } : cur;
    });
    removeFiles([registryFile]);
}

async function migrateArtifactRecords(artifactsDir: string, registry: ObjectRegistry) {
    const shares = scanDir<StoredArtifactShare>(join(artifactsDir, "shares"), ".json", (f) => {
        const p = readJsonFile(f) as Partial<StoredArtifactShare> | undefined;
        return p?.version === ARTIFACT_RECORD_VERSION && p.result?.shareId
            ? [p.result.shareId, p as StoredArtifactShare]
            : undefined;
    });
    const transfers = scanDir<StoredArtifactTransfer>(
        join(artifactsDir, "transfers"),
        ".json",
        (f) => {
            const p = readJsonFile(f) as Partial<StoredArtifactTransfer> | undefined;
            return p?.version === ARTIFACT_RECORD_VERSION && p.record?.transferId
                ? [p.record.transferId, p as StoredArtifactTransfer]
                : undefined;
        },
    );
    const files = [...shares.files, ...transfers.files];
    if (files.length === 0) return;
    const state = openRegistryState<{
        shares: Record<string, StoredArtifactShare>;
        transfers: Record<string, StoredArtifactTransfer>;
    }>(registry, "/artifacts/state", "artifacts.state", { shares: {}, transfers: {} });
    await state.update((cur) => {
        const nextShares = mergeRecord(cur.shares, shares.records);
        const nextTransfers = mergeRecord(cur.transfers, transfers.records);
        return nextShares.changed || nextTransfers.changed
            ? { shares: nextShares.next, transfers: nextTransfers.next }
            : cur;
    });
    removeFiles(files);
}

async function migrateContexts(contextsFile: string, registry: ObjectRegistry) {
    const archivePath = `${contextsFile}.identity.sqlite3`;
    const live: Record<string, ContextStoredRecord> = {};
    const archived: Record<string, ContextStoredRecord> = {};
    const cleanupFiles: string[] = [];

    const parsed = readJsonFile(contextsFile);
    if (Input.isRecord(parsed) && parsed.version === 2 && Array.isArray(parsed.contexts)) {
        for (const item of parsed.contexts) {
            const record = parseContextRecord(item);
            if (record !== undefined) live[record.ctxId] = record;
        }
        cleanupFiles.push(contextsFile);
    }
    if (existsSync(archivePath)) {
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
    await state.update((cur) => {
        const nextLive = mergeRecord(cur.live, live);
        const nextArchived = mergeRecord(cur.archived, archived, (id) => id in nextLive.next);
        return nextLive.changed || nextArchived.changed
            ? { archived: nextArchived.next, live: nextLive.next }
            : cur;
    });
    removeFiles(cleanupFiles);
}

async function migrateReverseMigration(migrationFile: string, registry: ObjectRegistry) {
    const parsed = readJsonFile(migrationFile);
    const directive =
        Input.isRecord(parsed) &&
        parsed.version === 1 &&
        isReverseMigrationDirective(parsed.directive)
            ? parsed.directive
            : isReverseMigrationDirective(parsed)
              ? parsed
              : undefined;
    if (directive === undefined) return;
    const state = openRegistryState<ReverseMigrationDirective | null>(
        registry,
        "/network/reverse/migration",
        "network.reverse.migration",
        null,
    );
    await state.update((cur) => (cur === null ? directive : cur));
    removeFiles([migrationFile]);
}

async function migrateExtensionConfigs(stateRootDir: string, registry: ObjectRegistry) {
    for (const id of readDirOrEmpty(stateRootDir)) {
        if (!/^[a-z][a-z0-9-]*$/u.test(id)) continue;
        const configFile = join(stateRootDir, id, "config.json");
        const parsed = readJsonFile(configFile);
        if (!Input.isRecord(parsed)) continue;
        const legacy = parsed as Readonly<Record<string, JsonValue>>;
        const state = openRegistryState<Readonly<Record<string, JsonValue>> | null>(
            registry,
            `/config/extensions/${id}`,
            "config.extension",
            null,
        );
        await state.update((cur) =>
            cur === null || (isEmptyExtensionConfig(cur) && !isEmptyExtensionConfig(legacy))
                ? legacy
                : cur,
        );
        removeFiles([configFile]);
    }
}

async function migrateCleanupDebt(debtFile: string, registry: ObjectRegistry) {
    const parsed = readJsonFile(debtFile);
    if (!Array.isArray(parsed)) return;
    const records: Record<string, Record<string, JsonValue>> = {};
    let invalidEntries = 0;
    for (const item of parsed) {
        const normalized = parseLegacyCleanupDebtRecord(item);
        if (normalized !== undefined) records[normalized.generationId] = normalized.record;
        else invalidEntries += 1;
    }
    if (Object.keys(records).length > 0) {
        await mergeMissingMap(
            registry,
            "/instances/cleanup-debt",
            "instances.cleanupDebt",
            records,
        );
    }
    if (invalidEntries === 0) removeFiles([debtFile]);
}

const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isReverseCredentialRecord = (v: unknown): v is ReverseCredentialRecord =>
    Input.isRecord(v) &&
    v.version === 1 &&
    isNonEmptyStr(v.instance) &&
    (v.enrollmentState === "pending" ||
        v.enrollmentState === "enrolled" ||
        v.enrollmentState === "revoked");
const isReverseInviteRecord = (v: unknown): v is Record<string, JsonValue> & { inviteId: string } =>
    Input.isRecord(v) &&
    v.version === 1 &&
    isNonEmptyStr(v.inviteId) &&
    isNonEmptyStr(v.codeHash) &&
    Array.isArray(v.enrolledInstances);
const isReverseMigrationDirective = (v: unknown): v is ReverseMigrationDirective =>
    Input.isRecord(v) && isNonEmptyStr(v.migrationId) && isNonEmptyStr(v.controllerUrl);

const isEmptyExtensionConfig = (v: unknown): boolean =>
    v === null ||
    v === undefined ||
    v === "" ||
    (Array.isArray(v)
        ? v.length === 0
        : Input.isRecord(v) && Object.values(v).every(isEmptyExtensionConfig));

const DEBT_BOOL_KEYS = ["skipRuntimeRetirement", "remoteAbandoned", "orphaned"] as const;
const DEBT_STR_KEYS = ["createdAt", "lastFailure"] as const;

function parseLegacyCleanupDebtRecord(
    value: unknown,
): { generationId: string; record: Record<string, JsonValue> } | undefined {
    if (
        !Input.isRecord(value) ||
        (value.operation !== "delete" &&
            value.operation !== "disable" &&
            value.operation !== "rebuild")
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
        DEBT_BOOL_KEYS.some((k) => value[k] !== undefined && typeof value[k] !== "boolean") ||
        DEBT_STR_KEYS.some((k) => value[k] !== undefined && typeof value[k] !== "string") ||
        (value.generationId !== undefined && !isNonEmptyStr(value.generationId)) ||
        (value.abandonedContextAlerts !== undefined &&
            (!Array.isArray(value.abandonedContextAlerts) ||
                !value.abandonedContextAlerts.every((w) => typeof w === "string")))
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
            ...Input.compact({
                abandonedContextAlerts: value.abandonedContextAlerts as JsonValue | undefined,
                createdAt: value.createdAt as JsonValue | undefined,
                lastFailure: value.lastFailure as JsonValue | undefined,
                orphaned: value.orphaned as JsonValue | undefined,
                remoteAbandoned: value.remoteAbandoned as JsonValue | undefined,
                skipRuntimeRetirement: value.skipRuntimeRetirement as JsonValue | undefined,
            }),
        },
    };
}

function readJsonFile(path: string): unknown {
    if (!existsSync(path)) return undefined;
    try {
        return JSON.parse(readFileSync(path, "utf8")) as unknown;
    } catch {
        return undefined;
    }
}

function readDirOrEmpty(dir: string): string[] {
    try {
        return readdirSync(dir);
    } catch {
        return [];
    }
}

const removeFiles = (files: readonly string[]) => {
    for (const file of files) rmSync(file, { force: true });
};
