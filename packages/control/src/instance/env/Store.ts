import { readdirSync, readFileSync, rmSync } from "node:fs";
import { realpath } from "node:fs/promises";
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
import { parse as parseToml } from "smol-toml";
import type { StateNode } from "../../object/Api.js";
import { ObjectRegistry } from "../../object/Public.js";

const WORKSPACE_ENVS_PATH = "/control/workspace-envs";

export class WorkspaceEnvStore {
    readonly #paths: ControlPathHome;
    readonly #isLocalInstance: (instance: string) => boolean;
    readonly #ownedRegistry?: ObjectRegistry;
    readonly #state: StateNode<Record<string, WorkspaceEnvDocument>>;

    constructor(
        homeDirectory: string | undefined,
        isLocalInstance: (instance: string) => boolean,
        objectRegistry?: ObjectRegistry,
    ) {
        this.#paths = new ControlPathHome(homeDirectory);
        this.#isLocalInstance = isLocalInstance;
        const registry = objectRegistry ?? (this.#ownedRegistry = new ObjectRegistry(join(this.#paths.controlHomeDir, "control.sqlite3")));
        this.#state = registry.getState<Record<string, WorkspaceEnvDocument>>(WORKSPACE_ENVS_PATH)
            ?? registry.state<Record<string, WorkspaceEnvDocument>>(
                WORKSPACE_ENVS_PATH,
                "control.workspaceEnvs",
                {},
                { kind: "sqlite", migrate: () => migrateLegacyWorkspaceEnvs(this.#paths.environmentsDir) },
            );
    }

    get directory(): string { return this.#paths.environmentsDir; }
    dispose(): void { this.#ownedRegistry?.dispose(); }

    #toRecord(key: string, document: WorkspaceEnvDocument): WorkspaceEnvRecord {
        return { ...document, filePath: this.#paths.environmentFile(key), key };
    }

    async list(): Promise<WorkspaceEnvRecord[]> {
        return Object.entries(this.#state.get())
            .map(([key, doc]) => this.#toRecord(key, doc))
            .sort((left, right) =>
                left.instance.localeCompare(right.instance) || left.workspace.localeCompare(right.workspace));
    }

    async resolve(instance: string, workspace: string): Promise<WorkspaceEnvRecord | undefined> {
        const name = asInstanceName(instance.trim());
        const keyPath = await this.#canonicalWorkspacePath(name, workspace);
        const docs = this.#state.get();
        const directKey = hashWorkspaceEnvKey(name, keyPath);
        if (docs[directKey]) return this.#toRecord(directKey, docs[directKey]);
        for (const [key, doc] of Object.entries(docs)) {
            const candidate = this.#toRecord(key, doc);
            if (candidate.instance !== name && resolveWorkspaceEnvPeers(candidate, name, keyPath).length > 0) {
                return candidate;
            }
        }
        return undefined;
    }

    async set(input: WorkspaceEnvSetInput): Promise<WorkspaceEnvRecord> {
        const instance = asInstanceName(input.instance.trim());
        const workspace = await this.#canonicalWorkspacePath(instance, input.workspace);
        const key = hashWorkspaceEnvKey(instance, workspace);
        const preparedTargets: Array<{ description?: string; instance: string; workspace: string }> = [];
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
            preparedTargets.push({
                ...(target.description !== undefined
                    ? { description: normalizeWorkspaceEnvDescription(target.description, `environments[${targetInstance}].description`) }
                    : {}),
                instance: targetInstance,
                workspace: targetWorkspace,
            });
        }
        const normalizedDescription = input.description === null
            ? null
            : input.description !== undefined
              ? normalizeWorkspaceEnvDescription(input.description, "description")
              : undefined;

        let saved!: WorkspaceEnvDocument;
        await this.#state.update((docs) => {
            const existing = docs[key];
            const merged = new Map<string, WorkspaceEnvTarget>(
                (existing?.environments ?? []).map((entry) => [entry.instance, entry]),
            );
            for (const target of preparedTargets) {
                const desc = target.description ?? merged.get(target.instance)?.description;
                merged.set(target.instance, {
                    ...(desc === undefined ? {} : { description: desc }),
                    instance: target.instance,
                    workspace: target.workspace,
                });
            }
            const description = normalizedDescription === null
                ? undefined
                : normalizedDescription ?? existing?.description;
            saved = parseWorkspaceEnvDocument({
                ...(description === undefined ? {} : { description }),
                environments: [...merged.values()],
                instance,
                version: WORKSPACE_ENV_VERSION,
                workspace,
            });
            return { ...docs, [key]: saved };
        });
        return this.#toRecord(key, saved);
    }

    async unset(input: WorkspaceEnvUnsetInput): Promise<{ deleted: boolean; record: WorkspaceEnvRecord | null }> {
        const instance = asInstanceName(input.instance.trim());
        const workspace = await this.#canonicalWorkspacePath(instance, input.workspace);
        const targetInstance = asInstanceName(input.targetInstance.trim());
        const key = hashWorkspaceEnvKey(instance, workspace);
        let result: { deleted: boolean; record: WorkspaceEnvRecord | null } = { deleted: false, record: null };
        await this.#state.update((docs) => {
            const existing = docs[key];
            if (!existing) return docs;
            const remaining = existing.environments.filter((entry) => entry.instance !== targetInstance);
            if (remaining.length === existing.environments.length) {
                result = { deleted: false, record: this.#toRecord(key, existing) };
                return docs;
            }
            const next = { ...docs };
            if (remaining.length === 0) {
                delete next[key];
                result = { deleted: true, record: null };
                return next;
            }
            const updated = parseWorkspaceEnvDocument({
                ...(existing.description === undefined ? {} : { description: existing.description }),
                environments: remaining,
                instance: existing.instance,
                version: WORKSPACE_ENV_VERSION,
                workspace: existing.workspace,
            });
            next[key] = updated;
            result = { deleted: false, record: this.#toRecord(key, updated) };
            return next;
        });
        return result;
    }

    async delete(input: WorkspaceEnvLookupInput): Promise<{ deleted: boolean; key: string }> {
        const instance = asInstanceName(input.instance.trim());
        const workspace = await this.#canonicalWorkspacePath(instance, input.workspace, { allowMissing: true });
        const key = hashWorkspaceEnvKey(instance, workspace);
        let deleted = false;
        await this.#state.update((docs) => {
            if (!(key in docs)) return docs;
            const next = { ...docs };
            delete next[key];
            deleted = true;
            return next;
        });
        return { deleted, key };
    }

    async validate(input: WorkspaceEnvLookupInput, knownInstances: ReadonlySet<string>): Promise<WorkspaceEnvValidationResult> {
        const instance = asInstanceName(input.instance.trim());
        const workspace = await this.#canonicalWorkspacePath(instance, input.workspace);
        const key = hashWorkspaceEnvKey(instance, workspace);
        const record = await this.resolve(instance, workspace);
        if (!record) {
            return {
                issues: [{ code: "env.notFound", message: `No workspace env found for ${instance}:${workspace} (${key}).` }],
                ok: false,
            };
        }
        const issues: WorkspaceEnvValidationIssue[] = [];
        if (!knownInstances.has(record.instance)) {
            issues.push({ code: "env.unknownInstance", instance: record.instance, message: `Entry instance ${record.instance} is not registered in Control.` });
        }
        for (const target of record.environments) {
            if (!knownInstances.has(target.instance)) {
                issues.push({ code: "env.unknownInstance", instance: target.instance, message: `Target instance ${target.instance} is not registered in Control.` });
            }
        }
        return { issues, ok: issues.length === 0, record };
    }

    async #canonicalWorkspacePath(
        instance: string,
        input: string,
        { allowMissing = false, field = "workspace" }: { allowMissing?: boolean; field?: string } = {},
    ): Promise<string> {
        const workspace = normalizeWorkspaceEnvPath(input, field);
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
            if (allowMissing && (code === "ENOENT" || code === "ENOTDIR")) return workspace;
            throw error;
        }
    }
}

function migrateLegacyWorkspaceEnvs(dir: string) {
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return undefined; }
    const docs: Record<string, WorkspaceEnvDocument> = {};
    const files: string[] = [];
    for (const name of entries) {
        if (!name.endsWith(".toml")) continue;
        const filePath = join(dir, name);
        const key = name.slice(0, -".toml".length);
        try {
            docs[key] = parseWorkspaceEnvDocument(parseToml(readFileSync(filePath, "utf8")));
            files.push(filePath);
        } catch { /* skip corrupt legacy file */ }
    }
    if (files.length === 0) return undefined;
    return { value: docs, finalize: () => { for (const f of files) rmSync(f, { force: true }); } };
}
