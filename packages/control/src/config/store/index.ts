import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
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
    Errors,
    Fs,
} from "@portable-devshell/shared";
import { ControlConfigValidator } from "../engine/Validator.js";
import { ControlGlobalTomlDocument } from "./document/Global.js";
import { ControlInstanceTomlDocument } from "./document/Instance.js";
import { ControlConfigTomlCodec } from "./TomlCodec.js";
import type { ConfigRegistry } from "../domain/Registry.js";

interface ControlConfigMigrationResult {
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

interface ScannedInstanceFile {
    readonly effectiveId: string;
    readonly fileName: string;
    readonly filePath: string;
    readonly instance: ControlInstanceConfig;
}

export class ControlConfigStore {
    readonly #globalDocument: ControlGlobalTomlDocument;
    readonly #instanceDocument: ControlInstanceTomlDocument;
    readonly #tomlCodec: ControlConfigTomlCodec;
    readonly #validator: ControlConfigValidator;
    #lastInstanceLoadFailures: readonly ControlInstanceLoadFailure[] = [];

    constructor(
        options: {
            globalDocument?: ControlGlobalTomlDocument;
            instanceDocument?: ControlInstanceTomlDocument;
            registry?: ConfigRegistry;
            tomlCodec?: ControlConfigTomlCodec;
            validator?: ControlConfigValidator;
        } = {},
    ) {
        this.#globalDocument =
            options.globalDocument ?? new ControlGlobalTomlDocument(options.registry);
        this.#instanceDocument = options.instanceDocument ?? new ControlInstanceTomlDocument();
        this.#tomlCodec = options.tomlCodec ?? new ControlConfigTomlCodec();
        this.#validator = options.validator ?? new ControlConfigValidator();
    }

    get instanceLoadFailures(): readonly ControlInstanceLoadFailure[] {
        return this.#lastInstanceLoadFailures;
    }

    async readOrCreate(homeDirectory?: string): Promise<ControlConfig> {
        const paths = new ControlPathHome(homeDirectory);
        return await withConfigLock(paths.controlHomeDir, async (database) => {
            const config = await this.#read(paths, database);
            if (config !== undefined) return config;
            // Global config may have been lost while Instance files survived; recover usable ones without rewriting.
            const defaults = createDefaultControlConfig();
            const instances = await this.#readInstances(paths, defaults, database, true);
            defaults.instances = instances;
            if (instances.some((i) => i.provider === "reverse")) {
                defaults.mcp.enabled = true;
                console.warn(
                    "Restoring reverse Instances with default MCP listener settings; review the public endpoint.",
                );
            }
            const created = this.#validator.validate(defaults);
            await this.#write(created, paths, database, false);
            return created;
        });
    }

    migrate = (
        homeDirectory?: string,
        environment?: NodeJS.ProcessEnv,
    ): Promise<ControlConfigMigrationResult> => this.#inspectLocked(homeDirectory, environment);
    inspectMigration = (
        homeDirectory?: string,
        environment?: NodeJS.ProcessEnv,
    ): Promise<ControlConfigMigrationResult> => this.#inspectLocked(homeDirectory, environment);

    async #inspectLocked(
        homeDirectory?: string,
        environment?: NodeJS.ProcessEnv,
    ): Promise<ControlConfigMigrationResult> {
        const paths = new ControlPathHome(homeDirectory, environment);
        await withConfigLock(paths.controlHomeDir, async (database) => {
            await this.#read(paths, database, false);
        });
        return { changed: false };
    }

    async inspectReadOnly(
        homeDirectory?: string,
        environment?: NodeJS.ProcessEnv,
    ): Promise<{
        config?: ControlConfig;
        configFile: string;
        exists: boolean;
        instanceErrors: Array<{ file: string; message: string }>;
        instancesDir: string;
    }> {
        const paths = new ControlPathHome(homeDirectory, environment);
        const globalConfig = await this.#readGlobal(paths, true);
        if (globalConfig === undefined) {
            return {
                configFile: paths.configFile,
                exists: false,
                instanceErrors: [],
                instancesDir: paths.instancesDir,
            };
        }
        const instanceErrors: Array<{ file: string; message: string }> = [];
        const instances = await this.#readInstances(paths, globalConfig, undefined, false, {
            onError: (file, error) =>
                instanceErrors.push({ file, message: formatSafeInstanceLoadFailure(error) }),
            readOnly: true,
        });
        return {
            config: this.#validator.validate({ ...globalConfig, instances }),
            configFile: paths.configFile,
            exists: true,
            instanceErrors,
            instancesDir: paths.instancesDir,
        };
    }

    async #readGlobal(
        paths: ControlPathHome,
        readOnly: boolean,
    ): Promise<ControlGlobalConfig | undefined> {
        try {
            const source = await readFile(paths.configFile, "utf8");
            if (!readOnly) await secureFile(paths.configFile);
            return normalizeConfigGlobalDraft(
                this.#globalDocument.decode(this.#tomlCodec.decode(source)),
            );
        } catch (error) {
            if (Errors.isEnoent(error)) return undefined;
            throw attachConfigFile(error, paths.configFile);
        }
    }

    async #read(
        paths: ControlPathHome,
        database: DatabaseSync,
        trackInstances = true,
    ): Promise<ControlConfig | undefined> {
        await recoverConfigTransaction(paths);
        const globalConfig = await this.#readGlobal(paths, false);
        if (globalConfig === undefined) return undefined;
        const instances = await this.#readInstances(
            paths,
            globalConfig,
            trackInstances ? database : undefined,
        );
        return this.#validator.validate({ ...globalConfig, instances });
    }

    async write(config: ControlConfig, homeDirectory?: string): Promise<void> {
        const paths = new ControlPathHome(homeDirectory);
        let committedError:
            ControlConfigCommittedDurabilityError | ControlConfigCommittedCleanupError | undefined;
        try {
            await withConfigLock(paths.controlHomeDir, async (database) => {
                try {
                    await this.#write(config, paths, database, true);
                } catch (error) {
                    if (!(
                        error instanceof ControlConfigCommittedDurabilityError ||
                        error instanceof ControlConfigCommittedCleanupError
                    ))
                        throw error;
                    // TOMLs are visible; persist retention metadata even when durability or backup GC failed.
                    committedError = error;
                }
            });
        } catch (error) {
            if (error instanceof ConfigLockCommitError) {
                throw new ControlConfigCommitUncertainError(
                    committedError === undefined ? [error] : [committedError, error],
                    async () => await this.#reconcile(paths),
                    "Control configuration is visible, but Instance retention metadata could not be committed; reconciliation is required.",
                );
            }
            throw error;
        }
        if (committedError !== undefined) throw committedError;
    }

    async #reconcile(paths: ControlPathHome): Promise<ControlConfig> {
        return await withConfigLock(paths.controlHomeDir, async (database) => {
            const recovered = await this.#read(paths, database);
            if (recovered === undefined)
                throw new Error("Control configuration disappeared during commit reconciliation.");
            await Fs.syncDirectory(paths.controlHomeDir);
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
        await cleanupCommittedConfigBackups(paths).catch((error) => {
            console.warn("Control configuration backup cleanup deferred:", error);
        });
        const validated = this.#validator.validate(config);
        const globalSource = this.#tomlCodec.encode(this.#globalDocument.encode(validated));
        const instanceSources = validated.instances.map((instance) => ({
            fileName: basename(paths.instanceConfigFile(instance.name)),
            filePath: paths.instanceConfigFile(instance.name),
            source: this.#tomlCodec.encode(this.#instanceDocument.encode(instance)),
        }));

        await secureDirectory(paths.controlHomeDir);
        await secureDirectory(paths.instancesDir);
        const protectedFiles = loadTableFiles(database, "protected_instances");
        const conflictingFiles = loadTableFiles(database, "conflicting_instances");

        if (pruneStale) {
            await this.#guardWriteConflicts(
                paths,
                database,
                validated.instances,
                instanceSources,
                protectedFiles,
                conflictingFiles,
            );
        }

        const transaction = await prepareConfigTransaction(
            paths,
            instanceSources.map((e) => e.fileName),
            protectedFiles,
            database,
        );
        try {
            await atomicWriteFile(paths.configFile, globalSource);
            // On first global-config creation, recovered Instance documents are user data, not files to overwrite.
            if (pruneStale) {
                for (const entry of instanceSources) {
                    await atomicWriteFile(entry.filePath, entry.source);
                    clearInstanceFlags(database, entry.fileName);
                }
                await this.#removeStaleInstances(
                    paths,
                    new Set(instanceSources.map((e) => e.filePath)),
                    validated,
                    protectedFiles,
                );
            }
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
        await commitConfigTransaction(transaction, async () => await this.#reconcile(paths));
        try {
            await rm(transaction.directory, { force: true, recursive: true });
        } catch (error) {
            throw new ControlConfigCommittedCleanupError(error);
        }
    }

    async #guardWriteConflicts(
        paths: ControlPathHome,
        database: DatabaseSync,
        incomingInstances: readonly ControlInstanceConfig[],
        instanceSources: ReadonlyArray<{ fileName: string; filePath: string }>,
        protectedFiles: Set<string>,
        conflictingFiles: Set<string>,
    ): Promise<void> {
        const incomingEffectiveIdByFile = new Map(
            incomingInstances.map((i) => [
                basename(paths.instanceConfigFile(i.name)),
                resolveEffectiveInstanceId(i),
            ]),
        );
        const writtenFileNames = new Set(instanceSources.map((e) => e.fileName));
        const incomingNames = new Set(incomingInstances.map((i) => i.name));
        const incomingIds = new Set(incomingEffectiveIdByFile.values());
        const scan = await this.#scanInstanceFiles(paths, { ignoreMissingFiles: true });

        for (const { fileName } of scan.failures) {
            if (writtenFileNames.has(fileName)) continue;
            // Record unreadable/EIO files so stale pruning cannot delete them if transient I/O clears.
            protectedFiles.add(fileName);
            markInstanceFlag(database, "protected_instances", fileName, "REPLACE");
        }

        const conflictCandidates: ScannedInstanceFile[] = [];
        for (const candidate of scan.candidates) {
            const duplicateOnDisk =
                (scan.nameCounts.get(candidate.instance.name) ?? 0) > 1 ||
                (scan.idCounts.get(candidate.effectiveId) ?? 0) > 1;
            const incomingIdForFile = incomingEffectiveIdByFile.get(candidate.fileName);
            const collidesWithIncoming =
                incomingIdForFile !== undefined
                    ? candidate.effectiveId !== incomingIdForFile
                    : incomingNames.has(candidate.instance.name) ||
                      incomingIds.has(candidate.effectiveId);
            if (!duplicateOnDisk && !collidesWithIncoming) continue;
            conflictCandidates.push(candidate);
            protectedFiles.add(candidate.fileName);
            conflictingFiles.add(candidate.fileName);
            markInstanceFlag(database, "protected_instances", candidate.fileName, "REPLACE");
            markInstanceFlag(database, "conflicting_instances", candidate.fileName, "REPLACE");
        }

        const conflictError = (file: string, message: string) =>
            createRemoteError({
                code: controlErrorCodes.configValidationFailed,
                details: { file, phase: "write" },
                message,
                retryable: false,
            });

        for (const entry of instanceSources) {
            if (!conflictingFiles.has(entry.fileName)) continue;
            try {
                await lstat(entry.filePath);
            } catch (error) {
                if (Errors.isEnoent(error)) continue;
                throw error;
            }
            throw conflictError(
                entry.fileName,
                `Cannot overwrite conflicting instance configuration ${entry.fileName}; resolve or remove it on disk first.`,
            );
        }

        for (const conflict of conflictCandidates) {
            if (writtenFileNames.has(conflict.fileName)) continue;
            if (
                incomingNames.has(conflict.instance.name) ||
                incomingIds.has(conflict.effectiveId)
            ) {
                throw conflictError(
                    conflict.fileName,
                    `Cannot persist instance configuration while conflicting file ${conflict.fileName} exists on disk; resolve or remove it first.`,
                );
            }
        }
    }

    async #readInstances(
        paths: ControlPathHome,
        globalConfig: ControlGlobalConfig,
        database: DatabaseSync | undefined,
        restoringGlobal = false,
        options?: { onError?: (filePath: string, error: unknown) => void; readOnly?: boolean },
    ): Promise<ControlInstanceConfig[]> {
        const readOnly = options?.readOnly === true;
        const recordLoadFailures =
            database !== undefined && options?.onError === undefined && !readOnly;
        const scan = await this.#scanInstanceFiles(paths, {
            globalConfig,
            restoringGlobal,
            secureFiles: !readOnly,
            wrapDirError: true,
        });
        if (scan.dirMissing) {
            if (recordLoadFailures) this.#lastInstanceLoadFailures = [];
            return [];
        }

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
            if (database !== undefined) {
                markInstanceFlag(database, "protected_instances", fileName, "IGNORE");
                if (conflict)
                    markInstanceFlag(database, "conflicting_instances", fileName, "IGNORE");
            }
            const safeMessage = formatSafeInstanceLoadFailure(error);
            loadFailures.push({ instance: fileName.replace(/\.toml$/u, ""), message: safeMessage });
            console.warn(`Instance configuration skipped (${filePath}): ${safeMessage}`);
        };

        for (const failure of scan.failures)
            recordFailure(failure.fileName, failure.filePath, failure.error);

        // Reject every file participating in a duplicate name or effective UUID conflict.
        const instances: ControlInstanceConfig[] = [];
        for (const candidate of scan.candidates) {
            const conflict =
                (scan.nameCounts.get(candidate.instance.name) ?? 0) > 1
                    ? ([
                          "name",
                          "config.instance.duplicateName",
                          "Duplicate Instance name.",
                      ] as const)
                    : (scan.idCounts.get(candidate.effectiveId) ?? 0) > 1
                      ? (["id", "config.instance.duplicateId", "Duplicate Instance id."] as const)
                      : undefined;
            if (conflict !== undefined) {
                recordFailure(
                    candidate.fileName,
                    candidate.filePath,
                    configInputError("semantic", [conflict[0]], conflict[1], conflict[2]),
                    true,
                );
                continue;
            }
            instances.push(candidate.instance);
            if (database !== undefined) clearInstanceFlags(database, candidate.fileName);
        }

        if (recordLoadFailures) {
            loadFailures.sort((a, b) => a.instance.localeCompare(b.instance));
            this.#lastInstanceLoadFailures = Object.freeze(loadFailures);
        }
        return instances;
    }

    async #scanInstanceFiles(
        paths: ControlPathHome,
        options: {
            globalConfig?: ControlGlobalConfig;
            ignoreMissingFiles?: boolean;
            restoringGlobal?: boolean;
            secureFiles?: boolean;
            wrapDirError?: boolean;
        } = {},
    ): Promise<{
        candidates: ScannedInstanceFile[];
        dirMissing: boolean;
        failures: Array<{ error: unknown; fileName: string; filePath: string }>;
        idCounts: Map<string, number>;
        nameCounts: Map<string, number>;
    }> {
        const candidates: ScannedInstanceFile[] = [];
        const failures: Array<{ error: unknown; fileName: string; filePath: string }> = [];
        const nameCounts = new Map<string, number>();
        const idCounts = new Map<string, number>();
        let entries: Array<{ isFile(): boolean; name: string }>;
        try {
            entries = await readdir(paths.instancesDir, { encoding: "utf8", withFileTypes: true });
            if (options.secureFiles && process.platform !== "win32")
                await chmod(paths.instancesDir, 0o700);
        } catch (error) {
            if (Errors.isEnoent(error))
                return { candidates, dirMissing: true, failures, idCounts, nameCounts };
            if (options.wrapDirError)
                throw configLoadError(
                    paths.instancesDir,
                    "read",
                    `Failed to load instance configs from ${paths.instancesDir}.`,
                    error,
                );
            throw error;
        }

        for (const fileName of entries
            .filter((e) => e.isFile() && e.name.endsWith(".toml"))
            .map((e) => e.name)
            .sort((a, b) => a.localeCompare(b))) {
            const filePath = join(paths.instancesDir, fileName);
            try {
                const source = await readFile(filePath, "utf8");
                if (options.secureFiles) await secureFile(filePath);
                const instance = this.#decodeInstance(source);
                if (options.globalConfig !== undefined) {
                    const effectiveGlobal =
                        options.restoringGlobal && instance.provider === "reverse"
                            ? {
                                  ...options.globalConfig,
                                  mcp: { ...options.globalConfig.mcp, enabled: true },
                              }
                            : options.globalConfig;
                    this.#validator.validate({ ...effectiveGlobal, instances: [instance] });
                }
                const effectiveId = resolveEffectiveInstanceId(instance);
                candidates.push({ effectiveId, fileName, filePath, instance });
                nameCounts.set(instance.name, (nameCounts.get(instance.name) ?? 0) + 1);
                idCounts.set(effectiveId, (idCounts.get(effectiveId) ?? 0) + 1);
            } catch (error) {
                if (options.ignoreMissingFiles && Errors.isEnoent(error)) continue;
                failures.push({ error, fileName, filePath });
            }
        }
        return { candidates, dirMissing: false, failures, idCounts, nameCounts };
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
                const instance = this.#decodeInstance(await readFile(filePath, "utf8"));
                this.#validator.validate({ ...globalConfig, instances: [instance] });
                // Only prune a known, valid Instance document at its canonical path.
                if (basename(paths.instanceConfigFile(instance.name)) !== entry.name) continue;
            } catch (error) {
                console.warn(
                    `Preserving unreadable Instance configuration (${filePath}): ${formatSafeInstanceLoadFailure(error)}`,
                );
                continue;
            }
            if (protectedFiles.has(entry.name)) continue;
            await rm(filePath, { force: true });
            await Fs.syncDirectory(paths.instancesDir);
        }
    }

    #decodeInstance(source: string): ControlInstanceConfig {
        return normalizeConfigInstanceDraft(
            this.#instanceDocument.decode(this.#tomlCodec.decode(source)),
        );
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

const loadTableFiles = (
    database: DatabaseSync,
    table: "protected_instances" | "conflicting_instances",
): Set<string> =>
    new Set(
        database
            .prepare(`SELECT file FROM ${table}`)
            .all()
            .map((row) => String(row.file)),
    );

const markInstanceFlag = (
    database: DatabaseSync,
    table: "protected_instances" | "conflicting_instances",
    fileName: string,
    mode: "IGNORE" | "REPLACE",
): void => {
    database.prepare(`INSERT OR ${mode} INTO ${table} (file) VALUES (?)`).run(fileName);
};

const clearInstanceFlags = (database: DatabaseSync, fileName: string): void => {
    database.prepare("DELETE FROM protected_instances WHERE file = ?").run(fileName);
    database.prepare("DELETE FROM conflicting_instances WHERE file = ?").run(fileName);
};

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

    const globalSource = await Fs.readOptional(paths.configFile);
    if (globalSource !== undefined)
        await atomicWriteFile(join(backupDirectory, "config.toml"), globalSource);
    const existingInstances: string[] = [];
    for (const fileName of await listInstanceConfigFiles(paths.instancesDir)) {
        let source: string;
        try {
            source = await readFile(join(paths.instancesDir, fileName), "utf8");
        } catch (error) {
            if (nextInstances.includes(fileName)) throw error;
            protectedFiles.add(fileName);
            markInstanceFlag(database, "protected_instances", fileName, "IGNORE");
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
    await atomicWriteFile(join(directory, "manifest.json"), JSON.stringify(manifest));
    await atomicWriteFile(markerFile, id);
    return { directory, manifest, markerFile };
}

async function recoverConfigTransaction(paths: ControlPathHome): Promise<void> {
    const markerFile = join(paths.controlHomeDir, ".config-transaction");
    const marker = await Fs.readOptional(markerFile);
    if (marker === undefined) return;
    const id = marker.trim();
    if (!/^[0-9a-f-]{36}$/u.test(id))
        throw configLoadError(
            markerFile,
            "recover",
            "Control configuration transaction marker is invalid.",
        );
    const directory = join(paths.controlHomeDir, `.config-transaction-${id}`);
    let manifest: ConfigTransactionManifest;
    try {
        manifest = parseConfigTransactionManifest(
            JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as unknown,
        );
    } catch (error) {
        throw configLoadError(
            markerFile,
            "recover",
            "Failed to recover the previous control configuration generation.",
            error,
        );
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
        await Fs.syncDirectory(paths.controlHomeDir);
    }
    const existingSet = new Set(transaction.manifest.existingInstances);
    for (const fileName of new Set([
        ...transaction.manifest.existingInstances,
        ...transaction.manifest.nextInstances,
    ])) {
        const target = join(paths.instancesDir, fileName);
        if (existingSet.has(fileName)) {
            await atomicWriteFile(
                target,
                await readFile(join(backupDirectory, "instances", fileName), "utf8"),
            );
        } else {
            await removeFileIfPresent(target);
        }
    }
    await Fs.syncDirectory(paths.instancesDir);
    await rm(transaction.markerFile, { force: true });
    await Fs.syncDirectory(paths.controlHomeDir);
    await rm(transaction.directory, { force: true, recursive: true });
}

async function commitConfigTransaction(
    transaction: PreparedConfigTransaction,
    reconcile: () => Promise<ControlConfig>,
): Promise<void> {
    try {
        // Intent permits later GC; a live global marker still takes precedence and requires rollback.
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
        let marker: string | undefined;
        try {
            marker = await Fs.readOptional(transaction.markerFile);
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
        await Fs.syncDirectory(dirname(transaction.markerFile));
    } catch (error) {
        throw new ControlConfigCommittedDurabilityError(error);
    }
}

async function cleanupCommittedConfigBackups(paths: ControlPathHome): Promise<void> {
    if ((await Fs.readOptional(join(paths.controlHomeDir, ".config-transaction"))) !== undefined)
        return;
    let entries: Array<{ isDirectory(): boolean; name: string }>;
    try {
        entries = await readdir(paths.controlHomeDir, { withFileTypes: true });
    } catch (error) {
        if (Errors.isEnoent(error)) return;
        throw error;
    }
    for (const entry of entries) {
        if (!entry.isDirectory() || !/^\.config-transaction-[0-9a-f-]{36}$/u.test(entry.name))
            continue;
        const directory = join(paths.controlHomeDir, entry.name);
        if ((await Fs.readOptional(join(directory, "committed"))) === undefined) continue;
        await Fs.syncDirectory(paths.controlHomeDir);
        await rm(directory, { recursive: true, force: true });
    }
}

function parseConfigTransactionManifest(value: unknown): ConfigTransactionManifest {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        throw new Error("Configuration transaction manifest must be an object.");
    const record = value as Record<string, unknown>;
    if (
        typeof record.existingGlobal !== "boolean" ||
        !isSafeInstanceFileList(record.existingInstances) ||
        !isSafeInstanceFileList(record.nextInstances)
    )
        throw new Error("Configuration transaction manifest is invalid.");
    return {
        existingGlobal: record.existingGlobal,
        existingInstances: record.existingInstances,
        nextInstances: record.nextInstances,
    };
}

const isSafeInstanceFileName = (name: string): boolean => /^[^/\\\0]+\.toml$/u.test(name);
const isSafeInstanceFileList = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((e) => typeof e === "string" && isSafeInstanceFileName(e));

async function listInstanceConfigFiles(directory: string): Promise<string[]> {
    try {
        return (await readdir(directory, { encoding: "utf8", withFileTypes: true }))
            .filter((e) => e.isFile() && isSafeInstanceFileName(e.name))
            .map((e) => e.name)
            .sort((a, b) => a.localeCompare(b));
    } catch (error) {
        if (Errors.isEnoent(error)) return [];
        throw error;
    }
}

async function removeFileIfPresent(filePath: string): Promise<void> {
    try {
        if ((await lstat(filePath)).isFile()) await rm(filePath, { force: true });
    } catch (error) {
        if (!Errors.isEnoent(error)) throw error;
    }
}

async function atomicWriteFile(filePath: string, source: string): Promise<void> {
    await secureDirectory(dirname(filePath));
    try {
        await Fs.atomicWrite(filePath, source);
    } catch (error) {
        throw configLoadError(
            filePath,
            "write",
            `Failed to write control config to ${filePath}.`,
            error,
        );
    }
}

async function secureDirectory(path: string): Promise<void> {
    await mkdir(path, { mode: 0o700, recursive: true });
    if (process.platform !== "win32") await chmod(path, 0o700);
}

async function secureFile(path: string): Promise<void> {
    if (process.platform !== "win32") await chmod(path, 0o600);
}

function configLoadError(
    configFile: string,
    phase: string,
    message: string,
    cause?: unknown,
): Error {
    return createRemoteError({
        code: controlErrorCodes.configLoadFailed,
        ...(cause === undefined ? {} : { cause }),
        details: { configFile, phase },
        message,
        retryable: false,
    });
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
    return configLoadError(
        configFile,
        "read",
        `Failed to load control config from ${configFile}.`,
        error,
    );
}

const FREEFORM_MAP_SEGMENTS = new Set([
    "annotations",
    "env",
    "extensions",
    "headers",
    "labels",
    "metadata",
]);
const SAFE_INSTANCE_CONFIG_SEGMENTS = new Set(
    (
        "additional alerts allowHostExec approvalPolicy auth clientId command commandPrefix container cpus createdAt " +
        "cwd decision default description dockerBinary enabled env eventBufferSize execution expiresAt extensions " +
        "host id image instances limits logs match maxBytes maxEntries mcp memoryMb mode name network path " +
        "podmanBinary port profile provider readOnly remote retentionDays reverseInviteReservation rules runtime " +
        "sandbox security shell source ssh tags timeoutMs tokenHash toolName tools url version workspace writable"
    ).split(" "),
);

function formatSafeConfigPath(path: readonly (number | string)[]): string {
    const sanitized: Array<number | string> = [];
    let insideFreeformMap = false;
    for (const segment of path) {
        if (typeof segment === "number") {
            sanitized.push(segment);
            insideFreeformMap = false;
        } else if (insideFreeformMap || !SAFE_INSTANCE_CONFIG_SEGMENTS.has(segment)) {
            sanitized.push("<key>");
            insideFreeformMap = false;
        } else {
            sanitized.push(segment);
            insideFreeformMap = FREEFORM_MAP_SEGMENTS.has(segment);
        }
    }
    return formatConfigPath(sanitized);
}

const sanitizeFieldPathString = (raw: string): string =>
    formatSafeConfigPath(
        raw
            .split(".")
            .filter((p) => p.length > 0)
            .map((p) => (/^\d+$/u.test(p) ? Number(p) : p)),
    );

function walkErrorCauses<T>(
    error: unknown,
    match: (current: unknown) => T | undefined,
): T | undefined {
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current !== undefined; depth += 1) {
        const found = match(current);
        if (found !== undefined) return found;
        current =
            typeof current === "object" && current !== null && "cause" in current
                ? (current as { cause?: unknown }).cause
                : undefined;
    }
    return undefined;
}

const isPositiveInt = (v: unknown): v is number =>
    typeof v === "number" && Number.isInteger(v) && v >= 1;

function formatSafeInstanceLoadFailure(error: unknown): string {
    const configInput = walkErrorCauses(error, (c) =>
        c instanceof ConfigInputError ? c : undefined,
    );
    if (configInput !== undefined) {
        const fieldPath = formatSafeConfigPath(configInput.issue.path);
        const label =
            configInput.issue.phase === "semantic"
                ? "config validation failed"
                : "config parse failed";
        return fieldPath.length > 0
            ? `${label} (${configInput.issue.code}) at ${fieldPath}`
            : `${label} (${configInput.issue.code})`;
    }
    const location = walkErrorCauses(error, (c) => {
        if (typeof c !== "object" || c === null) return undefined;
        const r = c as {
            column?: unknown;
            details?: { column?: unknown; line?: unknown };
            line?: unknown;
        };
        const line = r.details?.line ?? r.line;
        const column = r.details?.column ?? r.column;
        return isPositiveInt(line) && isPositiveInt(column) ? { column, line } : undefined;
    });
    if (isStructuredConfigError(error)) {
        if (error.code === controlErrorCodes.configParseFailed)
            return location
                ? `TOML syntax error at line ${location.line}, column ${location.column}`
                : "TOML syntax error";
        const issueCode =
            typeof error.details?.issueCode === "string" ? error.details.issueCode : undefined;
        const rawFieldPath =
            typeof error.details?.fieldPath === "string" && error.details.fieldPath.length > 0
                ? error.details.fieldPath
                : undefined;
        const fieldPath =
            rawFieldPath === undefined ? undefined : sanitizeFieldPathString(rawFieldPath);
        if (issueCode !== undefined && fieldPath)
            return `${error.code} (${issueCode}) at ${fieldPath}`;
        return issueCode !== undefined ? `${error.code} (${issueCode})` : `${error.code}`;
    }
    if (location !== undefined)
        return `TOML syntax error at line ${location.line}, column ${location.column}`;
    if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof (error as { code?: unknown }).code === "string"
    )
        return `I/O error (${(error as { code: string }).code}) while reading instance configuration`;
    return "Failed to load instance configuration";
}

const isStructuredConfigError = (
    error: unknown,
): error is { code: string; details?: Record<string, unknown>; message: string } =>
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    "message" in error &&
    typeof error.message === "string";

class ConfigLockCommitError extends Error {
    constructor(error: unknown) {
        super("Configuration lease metadata could not be committed.", { cause: error });
    }
}

// SQLite owns the cross-process lease. A crash closes the connection and
// releases it, so recovery never needs PID guesses or a stale-lock timeout.
async function withConfigLock<T>(
    directory: string,
    operation: (database: DatabaseSync) => Promise<T>,
): Promise<T> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, ".config-lock.sqlite");
    const database = new DatabaseSync(file);
    try {
        if (process.platform !== "win32") await chmod(file, 0o600);
        for (;;) {
            try {
                database.exec("BEGIN IMMEDIATE");
                break;
            } catch (error) {
                if (!(error instanceof Error && "errcode" in error && error.errcode === 5))
                    throw error;
                // Never block the event loop: another Store in this process
                // may own the lease while awaiting filesystem operations.
                await setTimeout(10);
            }
        }
        database.exec("CREATE TABLE IF NOT EXISTS protected_instances (file TEXT PRIMARY KEY)");
        database.exec("CREATE TABLE IF NOT EXISTS conflicting_instances (file TEXT PRIMARY KEY)");
        const result = await operation(database);
        try {
            database.exec("COMMIT");
        } catch (error) {
            throw new ConfigLockCommitError(error);
        }
        return result;
    } finally {
        // Closing rolls back an unfinished metadata transaction and always
        // releases the lease, including when filesystem recovery failed.
        database.close();
    }
}
