import { randomUUID } from "node:crypto";
import {
    chmod,
    lstat,
    mkdir,
    open,
    readFile,
    readdir,
    rename,
    rm,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
    ConfigInputError,
    ControlPathHome,
    configInputError,
    createDefaultControlConfig,
    createRemoteError,
    controlErrorCodes,
    formatConfigPath,
    normalizeConfigGlobalDraft,
    normalizeConfigInstanceDraft,
    resolveEffectiveInstanceId,
    type ControlConfig,
    type ControlGlobalConfig,
    type ControlInstanceConfig,
    type ControlInstanceLoadFailure,
} from "@portable-devshell/shared";

import { ControlConfigValidator } from "../engine/Validator.js";
import {
    ControlGlobalTomlDocument,
} from "./document/Global.js";
import { ControlInstanceTomlDocument } from "./document/Instance.js";
import { ControlConfigTomlCodec } from "./TomlCodec.js";
import type { ConfigRegistry } from "../domain/Registry.js";
import { ConfigLockCommitError, withConfigLock } from "./Lock.js";

export interface ControlConfigStoreOptions {
    globalDocument?: ControlGlobalTomlDocument;
    instanceDocument?: ControlInstanceTomlDocument;
    registry?: ConfigRegistry;
    tomlCodec?: ControlConfigTomlCodec;
    validator?: ControlConfigValidator;
}

export interface ControlConfigMigrationResult {
    changed: boolean;
}

/** The new generation is visible, but crash durability is not confirmed. */
export class ControlConfigCommittedDurabilityError extends AggregateError {
    constructor(error: unknown) {
        super(
            [error],
            "Control configuration is committed and visible, but its crash durability could not be confirmed; the recovery backup was retained.",
        );
        this.name = "ControlConfigCommittedDurabilityError";
    }
}

/** Configuration has committed; only removal of the superseded backup failed. */
export class ControlConfigCommittedCleanupError extends AggregateError {
    constructor(error: unknown) {
        super(
            [error],
            "Control configuration was committed, but the obsolete transaction backup could not be removed.",
        );
        this.name = "ControlConfigCommittedCleanupError";
    }
}

/** The marker unlink and its status probe both failed; resolve under the lease. */
export class ControlConfigCommitUncertainError extends AggregateError {
    constructor(
        errors: unknown[],
        readonly reconcile: () => Promise<ControlConfig>,
        message = "Control configuration marker removal outcome could not be determined; the recovery backup was retained.",
    ) {
        super(errors, message);
        this.name = "ControlConfigCommitUncertainError";
    }
}

export class ControlConfigStore {
    readonly #globalDocument: ControlGlobalTomlDocument;
    readonly #instanceDocument: ControlInstanceTomlDocument;
    readonly #tomlCodec: ControlConfigTomlCodec;
    readonly #validator: ControlConfigValidator;
    #lastInstanceLoadFailures: readonly ControlInstanceLoadFailure[] = [];

    constructor(options: ControlConfigStoreOptions = {}) {
        this.#globalDocument =
            options.globalDocument ??
            new ControlGlobalTomlDocument(options.registry);
        this.#instanceDocument =
            options.instanceDocument ?? new ControlInstanceTomlDocument();
        this.#tomlCodec = options.tomlCodec ?? new ControlConfigTomlCodec();
        this.#validator = options.validator ?? new ControlConfigValidator();
    }

    get instanceLoadFailures(): readonly ControlInstanceLoadFailure[] {
        return this.#lastInstanceLoadFailures;
    }

    async readOrCreate(homeDirectory?: string): Promise<ControlConfig> {
        const paths = new ControlPathHome(homeDirectory);
        return await withConfigLock(paths.controlHomeDir, async (database) =>
            await this.#readOrCreate(paths, database));
    }

    async #readOrCreate(paths: ControlPathHome, database: DatabaseSync): Promise<ControlConfig> {
        const config = await this.#read(paths, database);
        if (config !== undefined) return config;

        // The global document may have been lost while Instance files survived.
        // Recover usable Instances on the first load, without rewriting their
        // original documents or pruning any files that we could not parse.
        const defaults = createDefaultControlConfig();
        const instances = await this.#readInstances(paths, defaults, database, true);
        defaults.instances = instances;
        if (instances.some((instance) => instance.provider === "reverse")) {
            defaults.mcp.enabled = true;
            console.warn("Restoring reverse Instances with default MCP listener settings; review the public endpoint.");
        }
        const created = this.#validator.validate(defaults);
        await this.#write(created, paths, database, false);
        return created;
    }

    async migrate(
        homeDirectory?: string,
    ): Promise<ControlConfigMigrationResult> {
        const paths = new ControlPathHome(homeDirectory);
        await withConfigLock(paths.controlHomeDir, async (database) => {
            await this.#read(paths, database, false);
        });
        return { changed: false };
    }

    async inspectMigration(
        homeDirectory?: string,
    ): Promise<ControlConfigMigrationResult> {
        const paths = new ControlPathHome(homeDirectory);
        await withConfigLock(paths.controlHomeDir, async (database) => {
            await this.#read(paths, database, false);
        });
        return { changed: false };
    }

    async inspectReadOnly(
        homeDirectory?: string,
    ): Promise<{
        config?: ControlConfig;
        configFile: string;
        exists: boolean;
        instanceErrors: Array<{ file: string; message: string }>;
        instancesDir: string;
    }> {
        const paths = new ControlPathHome(homeDirectory);
        let globalSource: string;
        try {
            globalSource = await readFile(paths.configFile, "utf8");
        } catch (error) {
            if (isFileMissingError(error)) {
                return {
                    configFile: paths.configFile,
                    exists: false,
                    instanceErrors: [],
                    instancesDir: paths.instancesDir,
                };
            }
            throw attachConfigFile(error, paths.configFile);
        }

        let globalConfig: ControlGlobalConfig;
        try {
            globalConfig = normalizeConfigGlobalDraft(
                this.#globalDocument.decode(this.#tomlCodec.decode(globalSource)),
            );
        } catch (error) {
            throw attachConfigFile(error, paths.configFile);
        }

        const instanceErrors: Array<{ file: string; message: string }> = [];
        const instances = await this.#readInstances(
            paths,
            globalConfig,
            undefined,
            false,
            {
                onError: (filePath, error) => {
                    instanceErrors.push({
                        file: filePath,
                        message: formatSafeInstanceLoadFailure(error),
                    });
                },
                readOnly: true,
            },
        );
        const validated = this.#validator.validate({
            ...globalConfig,
            instances,
        });
        return {
            config: validated,
            configFile: paths.configFile,
            exists: true,
            instanceErrors,
            instancesDir: paths.instancesDir,
        };
    }

    async #read(paths: ControlPathHome, database: DatabaseSync, trackInstances = true): Promise<ControlConfig | undefined> {
        await recoverConfigTransaction(paths);
        let globalConfig: ControlGlobalConfig | undefined;

        try {
            const source = await readFile(paths.configFile, "utf8");
            await secureFile(paths.configFile);
            globalConfig = normalizeConfigGlobalDraft(
                this.#globalDocument.decode(this.#tomlCodec.decode(source)),
            );
        } catch (error) {
            if (!isFileMissingError(error))
                throw attachConfigFile(error, paths.configFile);
        }

        if (globalConfig === undefined) return undefined;

        const instances = await this.#readInstances(paths, globalConfig, trackInstances ? database : undefined);
        return this.#validator.validate({ ...globalConfig, instances });
    }

    async write(config: ControlConfig, homeDirectory?: string): Promise<void> {
        const paths = new ControlPathHome(homeDirectory);
        let committedError: ControlConfigCommittedDurabilityError | ControlConfigCommittedCleanupError | undefined;
        try {
            await withConfigLock(paths.controlHomeDir, async (database) => {
                try {
                    await this.#write(config, paths, database, true);
                } catch (error) {
                    if (!(error instanceof ControlConfigCommittedDurabilityError ||
                        error instanceof ControlConfigCommittedCleanupError)) throw error;
                    // The TOMLs are visible. Persist their retention knowledge
                    // even when directory durability or backup GC failed.
                    committedError = error;
                }
            });
        } catch (error) {
            if (error instanceof ConfigLockCommitError)
                throw new ControlConfigCommitUncertainError(
                    committedError === undefined ? [error] : [committedError, error],
                    async () => await this.#reconcile(paths),
                    "Control configuration is visible, but Instance retention metadata could not be committed; reconciliation is required.",
                );
            throw error;
        }
        if (committedError !== undefined) throw committedError;
    }

    async #reconcile(paths: ControlPathHome): Promise<ControlConfig> {
        return await withConfigLock(paths.controlHomeDir, async (database) => {
            const recovered = await this.#read(paths, database);
            if (recovered === undefined) throw new Error("Control configuration disappeared during commit reconciliation.");
            await syncDirectory(paths.controlHomeDir);
            return recovered;
        });
    }

    async #write(
        config: ControlConfig,
        paths: ControlPathHome,
        database: DatabaseSync,
        pruneStale: boolean,
    ): Promise<void> {
        await recoverConfigTransaction(paths);
        // Collect previously committed backups on a later write, not during
        // reads or while an uncommitted transaction marker still exists.
        await cleanupCommittedConfigBackups(paths).catch((error) => {
            console.warn("Control configuration backup cleanup deferred:", error);
        });
        const validated = this.#validator.validate(config);
        const globalSource = this.#tomlCodec.encode(
            this.#globalDocument.encode(validated),
        );
        const instanceSources = validated.instances.map((instance) => ({
            fileName: basename(paths.instanceConfigFile(instance.name)),
            filePath: paths.instanceConfigFile(instance.name),
            source: this.#tomlCodec.encode(
                this.#instanceDocument.encode(instance),
            ),
        }));

        await secureDirectory(paths.controlHomeDir);
        await secureDirectory(paths.instancesDir);
        const protectedFiles = new Set(database.prepare("SELECT file FROM protected_instances").all().map((row) => String(row.file)));
        const conflictingFiles = new Set(database.prepare("SELECT file FROM conflicting_instances").all().map((row) => String(row.file)));
        if (pruneStale) {
            const incomingEffectiveIdByFile = new Map(
                validated.instances.map((instance) => [
                    basename(paths.instanceConfigFile(instance.name)),
                    resolveEffectiveInstanceId(instance),
                ]),
            );
            const writtenFileNames = new Set(
                instanceSources.map((entry) => entry.fileName),
            );
            const scan = await this.#scanOnDiskInstanceConflicts(
                paths,
                validated.instances,
                incomingEffectiveIdByFile,
            );
            for (const fileName of scan.unreadable) {
                if (writtenFileNames.has(fileName)) continue;
                protectedFiles.add(fileName);
                database
                    .prepare("INSERT OR REPLACE INTO protected_instances(file) VALUES (?)")
                    .run(fileName);
            }
            for (const fileName of scan.conflicts) {
                protectedFiles.add(fileName);
                conflictingFiles.add(fileName);
                database
                    .prepare("INSERT OR REPLACE INTO protected_instances(file) VALUES (?)")
                    .run(fileName);
                database
                    .prepare("INSERT OR REPLACE INTO conflicting_instances(file) VALUES (?)")
                    .run(fileName);
            }
            for (const entry of instanceSources) {
                if (!conflictingFiles.has(entry.fileName)) continue;
                try {
                    await lstat(entry.filePath);
                } catch (error) {
                    if (isFileMissingError(error)) continue;
                    throw error;
                }
                throw createRemoteError({
                    code: controlErrorCodes.configValidationFailed,
                    details: { file: entry.fileName, phase: "write" },
                    message: `Cannot overwrite conflicting instance configuration ${entry.fileName}; resolve or remove it on disk first.`,
                    retryable: false,
                });
            }
            // Also block writing an instance whose effective UUID or name
            // collides with another preserved file already on disk.
            for (const conflictFile of scan.conflicts) {
                if (writtenFileNames.has(conflictFile)) {
                    continue;
                }
                const targetCollides = await this.#conflictFileCollidesWithInstances(
                    paths,
                    conflictFile,
                    validated.instances,
                );
                if (targetCollides) {
                    throw createRemoteError({
                        code: controlErrorCodes.configValidationFailed,
                        details: { file: conflictFile, phase: "write" },
                        message: `Cannot persist instance configuration while conflicting file ${conflictFile} exists on disk; resolve or remove it first.`,
                        retryable: false,
                    });
                }
            }
        }
        const transaction = await prepareConfigTransaction(
            paths,
            instanceSources.map((entry) => entry.fileName),
            protectedFiles,
            database,
        );
        try {
            await atomicWriteFile(paths.configFile, globalSource);
            // On first global-config creation, recovered Instance documents
            // are existing user data, not files to normalize or overwrite.
            if (pruneStale)
                for (const entry of instanceSources) {
                    await atomicWriteFile(entry.filePath, entry.source);
                    database.prepare("DELETE FROM protected_instances WHERE file = ?").run(entry.fileName);
                    database.prepare("DELETE FROM conflicting_instances WHERE file = ?").run(entry.fileName);
                }
            if (pruneStale)
                await this.#removeStaleInstances(
                    paths,
                    new Set(instanceSources.map((entry) => entry.filePath)),
                    validated,
                    protectedFiles,
                );
        } catch (error) {
            try {
                await rollbackConfigTransaction(paths, transaction);
            } catch (rollbackError) {
                throw new AggregateError(
                    [error, rollbackError],
                    "Control configuration write failed and the previous generation could not be restored.",
                );
            }
            throw error;
        }
        // Marker removal publishes the new generation. A failure before it
        // leaves recovery in charge; a failure syncing its removal must still
        // publish the visible generation while retaining its recovery backup.
        await commitConfigTransaction(transaction, async () => await this.#reconcile(paths));
        // Backups are garbage after the marker has been durably removed.
        // A partial recursive deletion must never turn into a rollback.
        try {
            await rm(transaction.directory, { force: true, recursive: true });
        } catch (error) {
            throw new ControlConfigCommittedCleanupError(error);
        }
    }

    async #readInstances(
        paths: ControlPathHome,
        globalConfig: ControlGlobalConfig,
        database: DatabaseSync | undefined,
        restoringGlobal = false,
        options?: {
            onError?: (filePath: string, error: unknown) => void;
            readOnly?: boolean;
        },
    ): Promise<ControlInstanceConfig[]> {
        const readOnly = options?.readOnly === true;
        const recordLoadFailures =
            database !== undefined && options?.onError === undefined && !readOnly;
        let entries: Array<{ isFile(): boolean; name: string }>;
        try {
            entries = await readdir(paths.instancesDir, {
                encoding: "utf8",
                withFileTypes: true,
            });
            if (!readOnly && process.platform !== "win32") {
                await chmod(paths.instancesDir, 0o700);
            }
        } catch (error) {
            if (isFileMissingError(error)) {
                if (recordLoadFailures) {
                    this.#lastInstanceLoadFailures = [];
                }
                return [];
            }
            throw createRemoteError({
                code: controlErrorCodes.configLoadFailed,
                cause: error,
                details: { configFile: paths.instancesDir, phase: "read" },
                message: `Failed to load instance configs from ${paths.instancesDir}.`,
                retryable: false,
            });
        }

        interface ParsedInstanceCandidate {
            readonly effectiveId: string;
            readonly fileName: string;
            readonly filePath: string;
            readonly instance: ControlInstanceConfig;
        }
        const candidates: ParsedInstanceCandidate[] = [];
        const loadFailures: ControlInstanceLoadFailure[] = [];
        const recordFailure = (
            fileName: string,
            filePath: string,
            error: unknown,
            conflict = false,
        ): void => {
            if (options?.onError !== undefined) {
                options.onError(filePath, error);
                return;
            }
            database
                ?.prepare("INSERT OR IGNORE INTO protected_instances (file) VALUES (?)")
                .run(fileName);
            if (conflict) {
                database
                    ?.prepare("INSERT OR IGNORE INTO conflicting_instances (file) VALUES (?)")
                    .run(fileName);
            }
            const safeMessage = formatSafeInstanceLoadFailure(error);
            loadFailures.push({
                instance: fileName.replace(/\.toml$/u, ""),
                message: safeMessage,
            });
            // A broken or conflicting instance file cannot disable unrelated Instances.
            // Preserve it on subsequent config writes for manual recovery.
            console.warn(
                `Instance configuration skipped (${filePath}): ${safeMessage}`,
            );
        };

        for (const fileName of entries
            .filter((entry) => entry.isFile() && entry.name.endsWith(".toml"))
            .map((entry) => entry.name)
            .sort((left, right) => left.localeCompare(right))) {
            const filePath = join(paths.instancesDir, fileName);
            try {
                const source = await readFile(filePath, "utf8");
                if (!readOnly) await secureFile(filePath);
                const draft = this.#instanceDocument.decode(
                    this.#tomlCodec.decode(source),
                );
                const instance = normalizeConfigInstanceDraft(draft);
                const effectiveGlobal = restoringGlobal && instance.provider === "reverse"
                    ? { ...globalConfig, mcp: { ...globalConfig.mcp, enabled: true } }
                    : globalConfig;
                this.#validator.validate({ ...effectiveGlobal, instances: [instance] });
                candidates.push({
                    effectiveId: resolveEffectiveInstanceId(instance),
                    fileName,
                    filePath,
                    instance,
                });
            } catch (error) {
                recordFailure(fileName, filePath, error);
            }
        }

        // Second pass: reject EVERY file participating in a duplicate name or
        // duplicate effective UUID conflict so alphabetical filename order can
        // never silently transfer an instance's UUID ownership to a copied file.
        const nameCounts = new Map<string, number>();
        const idCounts = new Map<string, number>();
        for (const candidate of candidates) {
            nameCounts.set(
                candidate.instance.name,
                (nameCounts.get(candidate.instance.name) ?? 0) + 1,
            );
            idCounts.set(
                candidate.effectiveId,
                (idCounts.get(candidate.effectiveId) ?? 0) + 1,
            );
        }

        const instances: ControlInstanceConfig[] = [];
        for (const candidate of candidates) {
            if ((nameCounts.get(candidate.instance.name) ?? 0) > 1) {
                recordFailure(
                    candidate.fileName,
                    candidate.filePath,
                    configInputError(
                        "semantic",
                        ["name"],
                        "config.instance.duplicateName",
                        "Duplicate Instance name.",
                    ),
                    true,
                );
                continue;
            }
            if ((idCounts.get(candidate.effectiveId) ?? 0) > 1) {
                recordFailure(
                    candidate.fileName,
                    candidate.filePath,
                    configInputError(
                        "semantic",
                        ["id"],
                        "config.instance.duplicateId",
                        "Duplicate Instance id.",
                    ),
                    true,
                );
                continue;
            }
            instances.push(candidate.instance);
            database
                ?.prepare("DELETE FROM protected_instances WHERE file = ?")
                .run(candidate.fileName);
            database
                ?.prepare("DELETE FROM conflicting_instances WHERE file = ?")
                .run(candidate.fileName);
        }

        if (recordLoadFailures) {
            loadFailures.sort((left, right) =>
                left.instance.localeCompare(right.instance),
            );
            this.#lastInstanceLoadFailures = Object.freeze(loadFailures);
        }
        return instances;
    }

    async #scanOnDiskInstanceConflicts(
        paths: ControlPathHome,
        incomingInstances: readonly ControlInstanceConfig[],
        incomingEffectiveIdByFile: ReadonlyMap<string, string>,
    ): Promise<{ readonly conflicts: Set<string>; readonly unreadable: Set<string> }> {
        const conflicts = new Set<string>();
        const unreadable = new Set<string>();
        let entries;
        try {
            entries = await readdir(paths.instancesDir, {
                encoding: "utf8",
                withFileTypes: true,
            });
        } catch (error) {
            if (isFileMissingError(error)) return { conflicts, unreadable };
            throw error;
        }
        const candidates: Array<{
            effectiveId: string;
            fileName: string;
            name: string;
        }> = [];
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith(".toml")) continue;
            const filePath = join(paths.instancesDir, entry.name);
            try {
                const source = await readFile(filePath, "utf8");
                const draft = this.#instanceDocument.decode(
                    this.#tomlCodec.decode(source),
                );
                const instance = normalizeConfigInstanceDraft(draft);
                candidates.push({
                    effectiveId: resolveEffectiveInstanceId(instance),
                    fileName: entry.name,
                    name: instance.name,
                });
            } catch (error) {
                if (isFileMissingError(error)) continue;
                // Record unreadable/EIO files so stale pruning cannot delete
                // them if a transient read failure clears before pruning runs.
                unreadable.add(entry.name);
            }
        }
        const nameCounts = new Map<string, number>();
        const idCounts = new Map<string, number>();
        for (const candidate of candidates) {
            nameCounts.set(candidate.name, (nameCounts.get(candidate.name) ?? 0) + 1);
            idCounts.set(
                candidate.effectiveId,
                (idCounts.get(candidate.effectiveId) ?? 0) + 1,
            );
        }
        const incomingNames = new Set(incomingInstances.map((item) => item.name));
        const incomingIds = new Set(
            incomingInstances.map((item) => resolveEffectiveInstanceId(item)),
        );
        for (const candidate of candidates) {
            if (
                (nameCounts.get(candidate.name) ?? 0) > 1 ||
                (idCounts.get(candidate.effectiveId) ?? 0) > 1
            ) {
                conflicts.add(candidate.fileName);
                continue;
            }
            const incomingIdForFile = incomingEffectiveIdByFile.get(candidate.fileName);
            if (incomingIdForFile !== undefined) {
                // Refuse silently overwriting an existing on-disk instance file
                // whose effective UUID identity differs from the incoming write.
                if (candidate.effectiveId !== incomingIdForFile) {
                    conflicts.add(candidate.fileName);
                }
                continue;
            }
            if (
                incomingNames.has(candidate.name) ||
                incomingIds.has(candidate.effectiveId)
            ) {
                conflicts.add(candidate.fileName);
            }
        }
        return { conflicts, unreadable };
    }

    async #conflictFileCollidesWithInstances(
        paths: ControlPathHome,
        fileName: string,
        incomingInstances: readonly ControlInstanceConfig[],
    ): Promise<boolean> {
        const filePath = join(paths.instancesDir, fileName);
        try {
            const source = await readFile(filePath, "utf8");
            const draft = this.#instanceDocument.decode(
                this.#tomlCodec.decode(source),
            );
            const instance = normalizeConfigInstanceDraft(draft);
            const effectiveId = resolveEffectiveInstanceId(instance);
            return incomingInstances.some(
                (entry) =>
                    entry.name === instance.name ||
                    resolveEffectiveInstanceId(entry) === effectiveId,
            );
        } catch {
            return false;
        }
    }

    async #removeStaleInstances(
        paths: ControlPathHome,
        activeFiles: ReadonlySet<string>,
        globalConfig: ControlGlobalConfig,
        protectedFiles: ReadonlySet<string>,
    ): Promise<void> {
        for (const entry of await readdir(paths.instancesDir, {
            encoding: "utf8",
            withFileTypes: true,
        })) {
            if (!entry.isFile() || !entry.name.endsWith(".toml")) continue;
            const filePath = join(paths.instancesDir, entry.name);
            if (activeFiles.has(filePath)) continue;
            try {
                const source = await readFile(filePath, "utf8");
                const instance = normalizeConfigInstanceDraft(
                    this.#instanceDocument.decode(this.#tomlCodec.decode(source)),
                );
                this.#validator.validate({ ...globalConfig, instances: [instance] });
                // Stale removal only applies to a known, valid Instance document
                // at its canonical path; never delete unrecognized user files.
                if (basename(paths.instanceConfigFile(instance.name)) !== entry.name)
                    continue;
            } catch (error) {
                console.warn(
                    `Preserving unreadable Instance configuration (${filePath}): ${formatSafeInstanceLoadFailure(error)}`,
                );
                continue;
            }
            if (protectedFiles.has(entry.name)) continue;
            await rm(filePath, { force: true });
            await syncDirectory(paths.instancesDir);
        }
    }
}

interface ConfigTransactionManifest {
    existingGlobal: boolean;
    existingInstances: string[];
    nextInstances: string[];
}

interface PreparedConfigTransaction {
    directory: string;
    manifest: ConfigTransactionManifest;
    markerFile: string;
}

async function prepareConfigTransaction(
    paths: ControlPathHome,
    nextInstances: string[],
    protectedFiles: Set<string>,
    database: DatabaseSync,
): Promise<PreparedConfigTransaction> {
    const id = randomUUID();
    const directory = join(paths.controlHomeDir, `.config-transaction-${id}`);
    const markerFile = join(paths.controlHomeDir, ".config-transaction");
    const backupDirectory = join(directory, "backup");
    const backupInstancesDirectory = join(backupDirectory, "instances");
    await secureDirectory(backupInstancesDirectory);

    const globalSource = await readOptionalFile(paths.configFile);
    if (globalSource !== undefined) {
        await atomicWriteFile(
            join(backupDirectory, "config.toml"),
            globalSource,
        );
    }
    const existingInstances: string[] = [];
    for (const fileName of await listInstanceConfigFiles(paths.instancesDir)) {
        let source: string;
        try {
            source = await readFile(join(paths.instancesDir, fileName), "utf8");
        } catch (error) {
            // An unrelated unreadable document is never a write target. Leave
            // it outside the rollback set and preserve it during stale pruning.
            if (nextInstances.includes(fileName)) throw error;
            protectedFiles.add(fileName);
            database.prepare("INSERT OR IGNORE INTO protected_instances (file) VALUES (?)").run(fileName);
            console.warn(
                `Preserving unreadable Instance configuration (${join(paths.instancesDir, fileName)}): ${formatSafeInstanceLoadFailure(error)}`,
            );
            continue;
        }
        await atomicWriteFile(join(backupInstancesDirectory, fileName), source);
        existingInstances.push(fileName);
    }

    const manifest: ConfigTransactionManifest = {
        existingGlobal: globalSource !== undefined,
        existingInstances,
        nextInstances: [...nextInstances],
    };
    await atomicWriteFile(
        join(directory, "manifest.json"),
        JSON.stringify(manifest),
    );
    await atomicWriteFile(markerFile, id);
    return { directory, manifest, markerFile };
}

async function recoverConfigTransaction(paths: ControlPathHome): Promise<void> {
    const markerFile = join(paths.controlHomeDir, ".config-transaction");
    const marker = await readOptionalFile(markerFile);
    if (marker === undefined) {
        return;
    }
    const id = marker.trim();
    if (!/^[0-9a-f-]{36}$/u.test(id)) {
        throw createRemoteError({
            code: controlErrorCodes.configLoadFailed,
            details: { configFile: markerFile, phase: "recover" },
            message: "Control configuration transaction marker is invalid.",
            retryable: false,
        });
    }
    const directory = join(paths.controlHomeDir, `.config-transaction-${id}`);
    let manifest: ConfigTransactionManifest;
    try {
        manifest = parseConfigTransactionManifest(
            JSON.parse(
                await readFile(join(directory, "manifest.json"), "utf8"),
            ) as unknown,
        );
    } catch (error) {
        throw createRemoteError({
            code: controlErrorCodes.configLoadFailed,
            cause: error,
            details: { configFile: markerFile, phase: "recover" },
            message:
                "Failed to recover the previous control configuration generation.",
            retryable: false,
        });
    }
    await rollbackConfigTransaction(paths, { directory, manifest, markerFile });
}

async function rollbackConfigTransaction(
    paths: ControlPathHome,
    transaction: PreparedConfigTransaction,
): Promise<void> {
    const backupDirectory = join(transaction.directory, "backup");
    if (transaction.manifest.existingGlobal) {
        await atomicWriteFile(
            paths.configFile,
            await readFile(join(backupDirectory, "config.toml"), "utf8"),
        );
    } else {
        await removeFileIfPresent(paths.configFile);
        await syncDirectory(paths.controlHomeDir);
    }

    const allInstances = new Set([
        ...transaction.manifest.existingInstances,
        ...transaction.manifest.nextInstances,
    ]);
    for (const fileName of allInstances) {
        const target = join(paths.instancesDir, fileName);
        if (transaction.manifest.existingInstances.includes(fileName)) {
            await atomicWriteFile(
                target,
                await readFile(
                    join(backupDirectory, "instances", fileName),
                    "utf8",
                ),
            );
        } else {
            await removeFileIfPresent(target);
        }
    }
    await syncDirectory(paths.instancesDir);
    await rm(transaction.markerFile, { force: true });
    await syncDirectory(paths.controlHomeDir);
    await rm(transaction.directory, { force: true, recursive: true });
}

async function commitConfigTransaction(
    transaction: PreparedConfigTransaction,
    reconcile: () => Promise<ControlConfig>,
): Promise<void> {
    try {
        // This intent permits later GC, but a live global marker still takes
        // precedence and requires rollback, even when intent is durable.
        await atomicWriteFile(join(transaction.directory, "committed"), "");
    } catch (error) {
        throw new AggregateError(
            [error],
            "Control configuration commit could not be finalized; recovery will resolve any remaining transaction marker.",
        );
    }
    try {
        await rm(transaction.markerFile, { force: true });
    } catch (error) {
        // Unlink may have taken effect despite rejection. Only a confirmed
        // absent marker permits publication; any probe failure stays uncertain.
        let marker: string | undefined;
        try {
            marker = await readOptionalFile(transaction.markerFile);
        } catch (probeError) {
            throw new ControlConfigCommitUncertainError([error, probeError], reconcile);
        }
        if (marker === undefined) throw new ControlConfigCommittedDurabilityError(error);
        const expectedMarker = basename(transaction.directory).slice(".config-transaction-".length);
        throw new AggregateError(
            [error],
            marker.trim() === expectedMarker
                ? "Control configuration commit could not be finalized; recovery will resolve the remaining transaction marker."
                : "Control configuration transaction marker changed during commit; the recovery backup was retained.",
        );
    }
    try {
        await syncDirectory(dirname(transaction.markerFile));
    } catch (error) {
        // Unlink succeeded: readers see the complete new generation. A power
        // loss could still restore the marker, so retain all rollback data.
        throw new ControlConfigCommittedDurabilityError(error);
    }
}

async function cleanupCommittedConfigBackups(paths: ControlPathHome): Promise<void> {
    if (await readOptionalFile(join(paths.controlHomeDir, ".config-transaction")) !== undefined)
        return;
    let entries: Array<{ isDirectory(): boolean; name: string }>;
    try {
        entries = await readdir(paths.controlHomeDir, { withFileTypes: true });
    } catch (error) {
        if (isFileMissingError(error)) return;
        throw error;
    }
    for (const entry of entries) {
        if (!entry.isDirectory() ||
            !/^\.config-transaction-[0-9a-f-]{36}$/u.test(entry.name)) continue;
        const directory = join(paths.controlHomeDir, entry.name);
        if (await readOptionalFile(join(directory, "committed")) === undefined) continue;
        // A prior commit may have unlinked its marker but failed its final
        // fsync. Confirm that absence is durable before destroying backups.
        await syncDirectory(paths.controlHomeDir);
        await rm(directory, { recursive: true, force: true });
    }
}

function parseConfigTransactionManifest(
    value: unknown,
): ConfigTransactionManifest {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error(
            "Configuration transaction manifest must be an object.",
        );
    }
    const record = value as Record<string, unknown>;
    if (
        typeof record.existingGlobal !== "boolean" ||
        !isSafeInstanceFileList(record.existingInstances) ||
        !isSafeInstanceFileList(record.nextInstances)
    ) {
        throw new Error("Configuration transaction manifest is invalid.");
    }
    return {
        existingGlobal: record.existingGlobal,
        existingInstances: record.existingInstances,
        nextInstances: record.nextInstances,
    };
}

function isSafeInstanceFileList(value: unknown): value is string[] {
    return (
        Array.isArray(value) &&
        value.every((entry) => typeof entry === "string" && isSafeInstanceFileName(entry))
    );
}

function isSafeInstanceFileName(name: string): boolean {
    // These names come from a directory listing, not the configured Instance
    // naming scheme. Preserve foreign TOMLs, including Unicode/underscores,
    // while never allowing manifest entries to escape the Instances directory.
    return /^[^/\\\0]+\.toml$/u.test(name);
}

async function listInstanceConfigFiles(directory: string): Promise<string[]> {
    try {
        return (
            await readdir(directory, { encoding: "utf8", withFileTypes: true })
        )
            .filter((entry) => entry.isFile() && isSafeInstanceFileName(entry.name))
            .map((entry) => entry.name)
            .sort((left, right) => left.localeCompare(right));
    } catch (error) {
        if (isFileMissingError(error)) {
            return [];
        }
        throw error;
    }
}

async function readOptionalFile(filePath: string): Promise<string | undefined> {
    try {
        return await readFile(filePath, "utf8");
    } catch (error) {
        if (isFileMissingError(error)) {
            return undefined;
        }
        throw error;
    }
}

async function removeFileIfPresent(filePath: string): Promise<void> {
    try {
        const entry = await lstat(filePath);
        if (entry.isFile()) {
            await rm(filePath, { force: true });
        }
    } catch (error) {
        if (!isFileMissingError(error)) {
            throw error;
        }
    }
}

async function syncDirectory(directory: string): Promise<void> {
    if (process.platform === "win32") {
        return;
    }
    const handle = await open(directory, "r");
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}

async function atomicWriteFile(
    filePath: string,
    source: string,
): Promise<void> {
    const directory = dirname(filePath);
    await secureDirectory(directory);
    const temporaryPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
    const file = await open(temporaryPath, "wx", 0o600);
    try {
        await file.writeFile(source, "utf8");
        await file.sync();
        await file.close();
        await rename(temporaryPath, filePath);
        await secureFile(filePath);
        if (process.platform !== "win32") {
            const directoryHandle = await open(directory, "r");
            try {
                await directoryHandle.sync();
            } finally {
                await directoryHandle.close();
            }
        }
    } catch (error) {
        await file.close().catch(() => undefined);
        await rm(temporaryPath, { force: true }).catch(() => undefined);
        throw createRemoteError({
            code: controlErrorCodes.configLoadFailed,
            cause: error,
            details: { configFile: filePath, phase: "write" },
            message: `Failed to write control config to ${filePath}.`,
            retryable: false,
        });
    }
}

async function secureDirectory(path: string): Promise<void> {
    await mkdir(path, { mode: 0o700, recursive: true });
    if (process.platform !== "win32") {
        await chmod(path, 0o700);
    }
}

async function secureFile(path: string): Promise<void> {
    if (process.platform !== "win32") {
        await chmod(path, 0o600);
    }
}

function attachConfigFile(error: unknown, configFile: string): Error {
    if (error instanceof ConfigInputError) {
        return createRemoteError({
            code:
                error.issue.phase === "semantic"
                    ? controlErrorCodes.configValidationFailed
                    : controlErrorCodes.configParseFailed,
            cause: error,
            details: {
                configFile,
                fieldPath: formatConfigPath(error.issue.path),
                issueCode: error.issue.code,
                phase: error.issue.phase,
            },
            message: error.message,
            retryable: false,
        });
    }
    if (isStructuredConfigError(error)) {
        return createRemoteError({
            code: error.code,
            cause: error,
            details: { configFile, ...(error.details ?? {}) },
            message: error.message,
            retryable: false,
        });
    }
    return createRemoteError({
        code: controlErrorCodes.configLoadFailed,
        cause: error,
        details: { configFile, phase: "read" },
        message: `Failed to load control config from ${configFile}.`,
        retryable: false,
    });
}

const FREEFORM_MAP_SEGMENTS = new Set([
    "annotations",
    "env",
    "extensions",
    "headers",
    "labels",
    "metadata",
]);

const SAFE_INSTANCE_CONFIG_SEGMENTS = new Set([
    "additional",
    "alerts",
    "allowHostExec",
    "approvalPolicy",
    "auth",
    "clientId",
    "command",
    "commandPrefix",
    "container",
    "cpus",
    "createdAt",
    "cwd",
    "decision",
    "default",
    "description",
    "dockerBinary",
    "enabled",
    "env",
    "eventBufferSize",
    "execution",
    "expiresAt",
    "extensions",
    "host",
    "id",
    "image",
    "instances",
    "limits",
    "logs",
    "match",
    "maxBytes",
    "maxEntries",
    "mcp",
    "memoryMb",
    "mode",
    "name",
    "network",
    "path",
    "podmanBinary",
    "port",
    "profile",
    "provider",
    "readOnly",
    "remote",
    "retentionDays",
    "reverseInviteReservation",
    "rules",
    "runtime",
    "sandbox",
    "security",
    "shell",
    "source",
    "ssh",
    "tags",
    "timeoutMs",
    "tokenHash",
    "toolName",
    "tools",
    "url",
    "version",
    "workspace",
    "writable",
]);

function formatSafeConfigPath(path: readonly (number | string)[]): string {
    const sanitized: Array<number | string> = [];
    let insideFreeformMap = false;
    for (const segment of path) {
        if (typeof segment === "number") {
            sanitized.push(segment);
            insideFreeformMap = false;
            continue;
        }
        if (insideFreeformMap || !SAFE_INSTANCE_CONFIG_SEGMENTS.has(segment)) {
            sanitized.push("<key>");
            insideFreeformMap = false;
            continue;
        }
        sanitized.push(segment);
        insideFreeformMap = FREEFORM_MAP_SEGMENTS.has(segment);
    }
    return formatConfigPath(sanitized);
}

function sanitizeFieldPathString(raw: string): string {
    const segments: Array<number | string> = raw
        .split(".")
        .filter((part) => part.length > 0)
        .map((part) => (/^\d+$/u.test(part) ? Number(part) : part));
    return formatSafeConfigPath(segments);
}

function formatSafeInstanceLoadFailure(error: unknown): string {
    const configInput = findConfigInputError(error);
    if (configInput !== undefined) {
        const fieldPath = formatSafeConfigPath(configInput.issue.path);
        const classification =
            configInput.issue.phase === "semantic"
                ? "config validation failed"
                : "config parse failed";
        return fieldPath.length > 0
            ? `${classification} (${configInput.issue.code}) at ${fieldPath}`
            : `${classification} (${configInput.issue.code})`;
    }
    const location = extractErrorLocation(error);
    if (isStructuredConfigError(error)) {
        if (error.code === controlErrorCodes.configParseFailed) {
            return location !== undefined
                ? `TOML syntax error at line ${location.line}, column ${location.column}`
                : "TOML syntax error";
        }
        const issueCode =
            typeof error.details?.issueCode === "string"
                ? error.details.issueCode
                : undefined;
        const rawFieldPath =
            typeof error.details?.fieldPath === "string" &&
            error.details.fieldPath.length > 0
                ? error.details.fieldPath
                : undefined;
        const fieldPath =
            rawFieldPath === undefined
                ? undefined
                : sanitizeFieldPathString(rawFieldPath);
        if (issueCode !== undefined && fieldPath !== undefined && fieldPath.length > 0) {
            return `${error.code} (${issueCode}) at ${fieldPath}`;
        }
        if (issueCode !== undefined) {
            return `${error.code} (${issueCode})`;
        }
        return `${error.code}`;
    }
    if (location !== undefined) {
        return `TOML syntax error at line ${location.line}, column ${location.column}`;
    }
    if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof (error as { code?: unknown }).code === "string"
    ) {
        return `I/O error (${(error as { code: string }).code}) while reading instance configuration`;
    }
    return "Failed to load instance configuration";
}

function findConfigInputError(error: unknown): ConfigInputError | undefined {
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current !== undefined; depth += 1) {
        if (current instanceof ConfigInputError) return current;
        if (typeof current === "object" && current !== null && "cause" in current) {
            current = (current as { cause?: unknown }).cause;
        } else {
            break;
        }
    }
    return undefined;
}

function extractErrorLocation(
    error: unknown,
): { readonly column: number; readonly line: number } | undefined {
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current !== undefined; depth += 1) {
        if (typeof current === "object" && current !== null) {
            const record = current as {
                cause?: unknown;
                column?: unknown;
                details?: { column?: unknown; line?: unknown };
                line?: unknown;
            };
            const line = record.details?.line ?? record.line;
            const column = record.details?.column ?? record.column;
            if (
                typeof line === "number" &&
                Number.isInteger(line) &&
                line >= 1 &&
                typeof column === "number" &&
                Number.isInteger(column) &&
                column >= 1
            ) {
                return { column, line };
            }
            current = record.cause;
        } else {
            break;
        }
    }
    return undefined;
}

function isFileMissingError(error: unknown): error is NodeJS.ErrnoException {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
    );
}

function isStructuredConfigError(error: unknown): error is {
    code: string;
    details?: Record<string, unknown>;
    message: string;
} {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string" &&
        "message" in error &&
        typeof error.message === "string"
    );
}
