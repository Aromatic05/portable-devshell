import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import {
    asInstanceName,
    ControlPathHome,
    controlErrorCodes,
    createRemoteError,
    hashWorkspaceEnvKey,
    normalizeWorkspaceEnvDescription,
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
    readonly #isLocalInstance: (instance: string) => boolean;
    #operationQueue: Promise<unknown> = Promise.resolve();

    constructor(homeDirectory: string | undefined, isLocalInstance: (instance: string) => boolean) {
        this.#paths = new ControlPathHome(homeDirectory);
        this.#isLocalInstance = isLocalInstance;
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
        return await this.#exclusive(async () => {
            const name = asInstanceName(instance.trim());
            const keyPath = await this.#canonicalWorkspacePath(name, workspace);
            return await this.#resolveUnlocked(name, keyPath);
        });
    }

    async set(input: WorkspaceEnvSetInput): Promise<WorkspaceEnvRecord> {
        return await this.#exclusive(async () => {
            const instance = asInstanceName(input.instance.trim());
            const workspace = await this.#canonicalWorkspacePath(instance, input.workspace);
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
                const targetWorkspace = await this.#canonicalWorkspacePath(
                    targetInstance,
                    target.workspace,
                    { field: `environments[${targetInstance}].workspace` },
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
            const workspace = await this.#canonicalWorkspacePath(instance, input.workspace);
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
            const workspace = await this.#canonicalWorkspacePath(instance, input.workspace, { allowMissing: true });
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
            const workspace = await this.#canonicalWorkspacePath(instance, input.workspace);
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

    async #canonicalWorkspacePath(
        instance: string,
        input: string,
        { allowMissing = false, field = "workspace" }: { allowMissing?: boolean; field?: string } = {},
    ): Promise<string> {
        const workspace = normalizeWorkspaceEnvPath(input, field);
        // Only a local Worker shares Control's filesystem.
        if (!this.#isLocalInstance(instance)) return workspace;
        if (!isAbsolute(workspace)) {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: `${field} must be an absolute path on the local Worker.`,
                retryable: false,
            });
        }
        try {
            return normalizeWorkspaceEnvPath(await realpath(workspace), field);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            // Deleting a declaration only needs its stored identity, not a live directory.
            if (allowMissing && (code === "ENOENT" || code === "ENOTDIR")) return workspace;
            throw error;
        }
    }

    async #resolveUnlocked(
        instance: string,
        workspace: string,
    ): Promise<WorkspaceEnvRecord | undefined> {
        const key = hashWorkspaceEnvKey(instance, workspace);
        const directPath = this.#paths.environmentFile(key);
        const direct = await this.#readFileIfPresent(key, directPath);
        if (direct !== undefined) {
            return direct;
        }
        const readErrors: unknown[] = [];
        const records = await this.#listUnlocked((error) => readErrors.push(error));
        for (const candidate of records) {
            if (
                candidate.instance !== instance &&
                resolveWorkspaceEnvPeers(candidate, instance, workspace).length > 0
            ) {
                return candidate;
            }
        }
        // Without reading every candidate, no match does not prove absence.
        if (readErrors.length > 0) {
            throw new AggregateError(readErrors, "Could not read all workspace env declarations.");
        }
        return undefined;
    }

    async #listUnlocked(onReadError?: (error: unknown) => void): Promise<WorkspaceEnvRecord[]> {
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
            } catch (error) {
                onReadError?.(error);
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
