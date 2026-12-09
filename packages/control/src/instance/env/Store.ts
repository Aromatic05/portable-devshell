import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import {
    asInstanceName,
    ControlPathHome,
    controlErrorCodes,
    createRemoteError,
    hashWorkspaceEnvKey,
    normalizeWorkspaceEnvDescription,
    normalizeWorkspaceEnvKeyPath,
    normalizeWorkspaceEnvPath,
    parseWorkspaceEnvDocument,
    resolveWorkspaceEnvPeers,
    WORKSPACE_ENV_VERSION,
    type WorkspaceEnvDocument,
    type WorkspaceEnvLookupInput,
    type WorkspaceEnvRecord,
    type WorkspaceEnvSetInput,
    type WorkspaceEnvTarget,
    type WorkspaceEnvUnsetInput,
    type WorkspaceEnvValidationIssue,
    type WorkspaceEnvValidationResult,
} from "@portable-devshell/shared";
import { parse as parseToml, stringify as stringifyToml, type TomlTableWithoutBigInt } from "smol-toml";

export class WorkspaceEnvStore {
    readonly #paths: ControlPathHome;
    #operationQueue: Promise<unknown> = Promise.resolve();

    constructor(homeDirectory?: string) {
        this.#paths = new ControlPathHome(homeDirectory);
    }

    get directory(): string {
        return this.#paths.environmentsDir;
    }

    async list(): Promise<WorkspaceEnvRecord[]> {
        return await this.#exclusive(async () => await this.#listUnlocked());
    }

    async resolve(
        instance: string,
        workspace: string,
    ): Promise<WorkspaceEnvRecord | undefined> {
        return await this.#exclusive(
            async () => await this.#resolveUnlocked(instance, workspace),
        );
    }

    async set(input: WorkspaceEnvSetInput): Promise<WorkspaceEnvRecord> {
        return await this.#exclusive(async () => {
            const instance = asInstanceName(input.instance.trim());
            const workspace = normalizeWorkspaceEnvPath(input.workspace, "workspace");
            const key = hashWorkspaceEnvKey(instance, workspace);
            const filePath = this.#paths.environmentFile(key);
            const existing = await this.#readFileIfPresent(key, filePath);

            const mergedByInstance = new Map<string, WorkspaceEnvTarget>();
            for (const entry of existing?.environments ?? []) {
                mergedByInstance.set(entry.instance, entry);
            }
            for (const target of input.environments) {
                const targetInstance = asInstanceName(target.instance.trim());
                if (targetInstance === instance) {
                    throw createRemoteError({
                        code: controlErrorCodes.invalidTarget,
                        message: `Target instance ${targetInstance} cannot be the same as entry instance ${instance}.`,
                        retryable: false,
                    });
                }
                const targetWorkspace = normalizeWorkspaceEnvPath(
                    target.workspace,
                    `environments[${targetInstance}].workspace`,
                );
                const previous = mergedByInstance.get(targetInstance);
                const targetDescription =
                    target.description !== undefined
                        ? normalizeWorkspaceEnvDescription(
                              target.description,
                              `environments[${targetInstance}].description`,
                          )
                        : previous?.description;
                mergedByInstance.set(targetInstance, {
                    ...(targetDescription === undefined ? {} : { description: targetDescription }),
                    instance: targetInstance,
                    workspace: targetWorkspace,
                });
            }

            const description =
                input.description === null
                    ? undefined
                    : input.description !== undefined
                      ? normalizeWorkspaceEnvDescription(input.description, "description")
                      : existing?.description;

            const document = parseWorkspaceEnvDocument({
                ...(description === undefined ? {} : { description }),
                environments: [...mergedByInstance.values()],
                instance,
                version: WORKSPACE_ENV_VERSION,
                workspace,
            });
            await this.#writeUnlocked(filePath, document);
            return {
                ...document,
                filePath,
                key,
            };
        });
    }

    async unset(
        input: WorkspaceEnvUnsetInput,
    ): Promise<{ deleted: boolean; record: WorkspaceEnvRecord | null }> {
        return await this.#exclusive(async () => {
            const instance = asInstanceName(input.instance.trim());
            const workspace = normalizeWorkspaceEnvPath(input.workspace, "workspace");
            const targetInstance = asInstanceName(input.targetInstance.trim());
            const key = hashWorkspaceEnvKey(instance, workspace);
            const filePath = this.#paths.environmentFile(key);
            const existing = await this.#readFileIfPresent(key, filePath);
            if (existing === undefined) {
                return { deleted: false, record: null };
            }
            const remaining = existing.environments.filter(
                (entry) => entry.instance !== targetInstance,
            );
            if (remaining.length === existing.environments.length) {
                return { deleted: false, record: existing };
            }
            if (remaining.length === 0) {
                await rm(filePath, { force: true });
                return { deleted: true, record: null };
            }
            const document = parseWorkspaceEnvDocument({
                ...(existing.description === undefined
                    ? {}
                    : { description: existing.description }),
                environments: remaining,
                instance: existing.instance,
                version: WORKSPACE_ENV_VERSION,
                workspace: existing.workspace,
            });
            await this.#writeUnlocked(filePath, document);
            return {
                deleted: false,
                record: {
                    ...document,
                    filePath,
                    key,
                },
            };
        });
    }

    async delete(
        input: WorkspaceEnvLookupInput,
    ): Promise<{ deleted: boolean; key: string }> {
        return await this.#exclusive(async () => {
            const instance = asInstanceName(input.instance.trim());
            const workspace = normalizeWorkspaceEnvPath(input.workspace, "workspace");
            const key = hashWorkspaceEnvKey(instance, workspace);
            const filePath = this.#paths.environmentFile(key);
            const existing = await this.#readFileIfPresent(key, filePath);
            if (existing === undefined) {
                return { deleted: false, key };
            }
            await rm(filePath, { force: true });
            return { deleted: true, key };
        });
    }

    async validate(
        input: WorkspaceEnvLookupInput,
        knownInstances: ReadonlySet<string>,
    ): Promise<WorkspaceEnvValidationResult> {
        return await this.#exclusive(async () => {
            const instance = asInstanceName(input.instance.trim());
            const workspace = normalizeWorkspaceEnvPath(input.workspace, "workspace");
            const key = hashWorkspaceEnvKey(instance, workspace);
            const filePath = this.#paths.environmentFile(key);
            let record: WorkspaceEnvRecord | undefined;
            try {
                record = await this.#resolveUnlocked(instance, workspace);
            } catch (error) {
                return {
                    issues: [
                        {
                            code: "env.parseError",
                            message:
                                error instanceof Error ? error.message : String(error),
                        },
                    ],
                    ok: false,
                };
            }
            if (record === undefined) {
                return {
                    issues: [
                        {
                            code: "env.notFound",
                            message: `No workspace env file found for ${instance}:${workspace} (${filePath}).`,
                        },
                    ],
                    ok: false,
                };
            }
            const issues: WorkspaceEnvValidationIssue[] = [];
            if (!knownInstances.has(record.instance)) {
                issues.push({
                    code: "env.unknownInstance",
                    instance: record.instance,
                    message: `Entry instance ${record.instance} is not registered in Control.`,
                });
            }
            for (const target of record.environments) {
                if (!knownInstances.has(target.instance)) {
                    issues.push({
                        code: "env.unknownInstance",
                        instance: target.instance,
                        message: `Target instance ${target.instance} is not registered in Control.`,
                    });
                }
            }
            return {
                issues,
                ok: issues.length === 0,
                record,
            };
        });
    }

    async #resolveUnlocked(
        rawInstance: string,
        rawWorkspace: string,
    ): Promise<WorkspaceEnvRecord | undefined> {
        const instance = asInstanceName(rawInstance.trim());
        const workspace = normalizeWorkspaceEnvKeyPath(rawWorkspace);
        const key = hashWorkspaceEnvKey(instance, workspace);
        const directPath = this.#paths.environmentFile(key);
        const direct = await this.#readFileIfPresent(key, directPath);
        if (direct !== undefined) {
            return direct;
        }
        const records = await this.#listUnlocked();
        for (const candidate of records) {
            if (resolveWorkspaceEnvPeers(candidate, instance, workspace).length > 0) {
                return candidate;
            }
            if (
                candidate.instance === instance &&
                normalizeWorkspaceEnvKeyPath(candidate.workspace) === workspace
            ) {
                return candidate;
            }
        }
        return undefined;
    }

    async #listUnlocked(): Promise<WorkspaceEnvRecord[]> {
        let entries;
        try {
            entries = await readdir(this.#paths.environmentsDir, {
                withFileTypes: true,
            });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw error;
        }
        const records: WorkspaceEnvRecord[] = [];
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith(".toml")) continue;
            const key = entry.name.slice(0, -".toml".length);
            const filePath = join(this.#paths.environmentsDir, entry.name);
            try {
                const record = await this.#readFileIfPresent(key, filePath);
                if (record !== undefined) records.push(record);
            } catch {
                // Skip unreadable or invalid foreign files during listing.
            }
        }
        records.sort((left, right) => {
            const byInstance = left.instance.localeCompare(right.instance);
            return byInstance !== 0
                ? byInstance
                : left.workspace.localeCompare(right.workspace);
        });
        return records;
    }

    async #readFileIfPresent(
        key: string,
        filePath: string,
    ): Promise<WorkspaceEnvRecord | undefined> {
        let source: string;
        try {
            source = await readFile(filePath, "utf8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw error;
        }
        const parsed = parseToml(source);
        const document = parseWorkspaceEnvDocument(parsed);
        return {
            ...document,
            filePath,
            key,
        };
    }

    async #writeUnlocked(
        filePath: string,
        document: WorkspaceEnvDocument,
    ): Promise<void> {
        await mkdir(this.#paths.environmentsDir, {
            ...(process.platform === "win32" ? {} : { mode: 0o700 }),
            recursive: true,
        });
        const tomlObject: Record<string, unknown> = {
            version: document.version,
            instance: document.instance,
            workspace: document.workspace,
            ...(document.description === undefined
                ? {}
                : { description: document.description }),
            environments: document.environments.map((entry) => ({
                instance: entry.instance,
                workspace: entry.workspace,
                ...(entry.description === undefined
                    ? {}
                    : { description: entry.description }),
            })),
        };
        const content = `${stringifyToml(tomlObject as TomlTableWithoutBigInt).trimEnd()}\n`;
        const tempPath = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
        const handle = await open(tempPath, "wx", 0o600);
        try {
            await handle.writeFile(content, "utf8");
            await handle.sync();
        } finally {
            await handle.close();
        }
        if (process.platform !== "win32") {
            await chmod(tempPath, 0o600);
        }
        await rename(tempPath, filePath);
    }

    async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
        const previous = this.#operationQueue;
        let release!: () => void;
        this.#operationQueue = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await operation();
        } finally {
            release();
        }
    }
}
