import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";

import type {
    AttachedEnvironment,
    Project,
    ProjectDefaults,
    ProjectScript,
    ProjectWorktreePolicy,
} from "@portable-devshell/harness-contracts";

import {
    commitDomainTx,
    pickNullable,
    rowToProject,
    type ChangeBus,
    type Store,
} from "../../base/index.js";

export interface ProjectDomainOptions {
    readonly store: Store;
    readonly bus: ChangeBus;
    readonly scratchRootDir?: string;
    readonly isLocalInstance?: (instance?: string) => boolean;
    readonly resolveRemoteHome?: (
        instance: string,
        signal?: AbortSignal,
    ) => Promise<string | undefined>;
    readonly ensureRemoteDir?: (
        instance: string,
        dirPath: string,
        cwd: string,
        signal?: AbortSignal,
    ) => Promise<void>;
}

export interface CreateProjectInput {
    readonly id?: string;
    readonly name: string;
    readonly instance?: string;
    readonly path: string;
    readonly isScratch?: boolean;
    readonly instructions?: string;
    readonly defaults?: ProjectDefaults;
    readonly worktreePolicy?: ProjectWorktreePolicy;
    readonly attachedEnvironments?: readonly AttachedEnvironment[];
    readonly scripts?: readonly ProjectScript[];
}

export interface UpdateProjectInput {
    readonly name?: string;
    readonly instance?: string;
    readonly path?: string;
    readonly isScratch?: boolean;
    readonly instructions?: string | null;
    readonly defaults?: ProjectDefaults | null;
    readonly worktreePolicy?: ProjectWorktreePolicy | null;
    readonly attachedEnvironments?: readonly AttachedEnvironment[] | null;
    readonly scripts?: readonly ProjectScript[] | null;
}

export class ProjectDomain {
    private readonly store: Store;
    private readonly bus: ChangeBus;
    private readonly scratchRootDir: string;
    private readonly isLocalInstanceFn: (instance?: string) => boolean;
    private readonly resolveRemoteHome?: (
        instance: string,
        signal?: AbortSignal,
    ) => Promise<string | undefined>;
    private readonly ensureRemoteDir?: (
        instance: string,
        dirPath: string,
        cwd: string,
        signal?: AbortSignal,
    ) => Promise<void>;

    constructor(options: ProjectDomainOptions) {
        this.store = options.store;
        this.bus = options.bus;
        this.scratchRootDir =
            options.scratchRootDir ?? join(homedir(), ".devshell-harness", "scratch");
        this.isLocalInstanceFn =
            options.isLocalInstance ?? ((inst) => !inst || !inst.trim() || inst.trim() === "local");
        this.resolveRemoteHome = options.resolveRemoteHome;
        this.ensureRemoteDir = options.ensureRemoteDir;
    }

    list(): Project[] {
        const rows = this.store
            .stmt("SELECT * FROM projects ORDER BY created_at ASC, id ASC")
            .all() as Record<string, unknown>[];
        return rows.map(rowToProject);
    }

    get(id: string): Project | undefined {
        const row = this.store.stmt("SELECT * FROM projects WHERE id = ?").get(id) as
            Record<string, unknown> | undefined;
        return row ? rowToProject(row) : undefined;
    }

    create(input: CreateProjectInput): Project {
        const name = input.name.trim();
        const instance = (input.instance ?? "local").trim();
        const path = input.path.trim();
        if (!name) throw new Error("Project name must not be empty");
        if (!instance) throw new Error("Project instance must not be empty");
        if (!path) throw new Error("Project path must not be empty");

        const id = input.id?.trim() || `proj_${randomUUID().slice(0, 12)}`;
        return commitDomainTx(this.store, this.bus, "project", "project.created", () => {
            const now = new Date().toISOString();
            this.store
                .stmt(
                    `INSERT INTO projects (
                        id, name, instance, path, is_scratch, instructions,
                        defaults_json, worktree_policy_json, attached_environments_json,
                        scripts_json, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    id,
                    name,
                    instance,
                    path,
                    input.isScratch ? 1 : 0,
                    input.instructions ?? null,
                    input.defaults ? JSON.stringify(input.defaults) : null,
                    input.worktreePolicy ? JSON.stringify(input.worktreePolicy) : null,
                    input.attachedEnvironments ? JSON.stringify(input.attachedEnvironments) : null,
                    input.scripts ? JSON.stringify(input.scripts) : null,
                    now,
                    now,
                );
            const project = this.get(id)!;
            return { result: project, payload: { project } };
        });
    }

    update(id: string, patch: UpdateProjectInput): Project {
        return commitDomainTx(this.store, this.bus, "project", "project.updated", () => {
            const existing = this.get(id);
            if (!existing) throw new Error(`Project "${id}" not found`);

            const name = patch.name !== undefined ? patch.name.trim() : existing.name;
            const instance =
                patch.instance !== undefined ? patch.instance.trim() : existing.instance;
            const path = patch.path !== undefined ? patch.path.trim() : existing.path;
            if (!name) throw new Error("Project name must not be empty");
            if (!instance) throw new Error("Project instance must not be empty");
            if (!path) throw new Error("Project path must not be empty");

            const instructions = pickNullable(patch.instructions, existing.instructions);
            const defaults = pickNullable(patch.defaults, existing.defaults);
            const worktreePolicy = pickNullable(patch.worktreePolicy, existing.worktreePolicy);
            const attachedEnvironments = pickNullable(
                patch.attachedEnvironments,
                existing.attachedEnvironments,
            );
            const scripts = pickNullable(patch.scripts, existing.scripts);
            const now = new Date().toISOString();

            this.store
                .stmt(
                    `UPDATE projects
                     SET name = ?, instance = ?, path = ?, is_scratch = ?, instructions = ?,
                         defaults_json = ?, worktree_policy_json = ?,
                         attached_environments_json = ?, scripts_json = ?, updated_at = ?
                     WHERE id = ?`,
                )
                .run(
                    name,
                    instance,
                    path,
                    (patch.isScratch ?? existing.isScratch) ? 1 : 0,
                    instructions,
                    defaults ? JSON.stringify(defaults) : null,
                    worktreePolicy ? JSON.stringify(worktreePolicy) : null,
                    attachedEnvironments ? JSON.stringify(attachedEnvironments) : null,
                    scripts ? JSON.stringify(scripts) : null,
                    now,
                    id,
                );
            const project = this.get(id)!;
            return { result: project, payload: { project } };
        });
    }

    async openScratch(instance?: string, signal?: AbortSignal): Promise<Project> {
        const rawInst = instance?.trim() || "local";
        const isLocal = this.isLocalInstanceFn(rawInst);
        const inst = isLocal ? "local" : rawInst;

        const existing = this.findScratch(inst);
        if (existing) {
            if (isLocal) {
                mkdirSync(existing.path, { recursive: true });
            } else if (this.ensureRemoteDir) {
                await this.ensureRemoteDir(
                    inst,
                    existing.path,
                    posix.dirname(existing.path) || "/",
                    signal,
                );
            }
            return existing;
        }

        let scratchPath: string;
        if (isLocal) {
            scratchPath = resolve(this.scratchRootDir);
            mkdirSync(scratchPath, { recursive: true });
        } else {
            const remoteHome = (await this.resolveRemoteHome?.(inst, signal))?.trim();
            if (!remoteHome || !remoteHome.startsWith("/")) {
                throw new Error(
                    `Unable to resolve absolute home directory for remote instance "${inst}"`,
                );
            }
            scratchPath = posix.join(remoteHome, ".devshell-harness-scratch");
            if (this.ensureRemoteDir) {
                await this.ensureRemoteDir(inst, scratchPath, remoteHome, signal);
            }
        }

        const id = `proj_${randomUUID().slice(0, 12)}`;
        return commitDomainTx(this.store, this.bus, "project", "project.created", () => {
            const raced = this.findScratch(inst);
            if (raced) return { result: raced, payload: null, skipPublish: true };
            const now = new Date().toISOString();
            this.store
                .stmt(
                    `INSERT INTO projects (
                        id, name, instance, path, is_scratch, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, 1, ?, ?)`,
                )
                .run(id, "Scratch", inst, scratchPath, now, now);
            const project = this.get(id)!;
            return { result: project, payload: { project } };
        });
    }

    delete(id: string): boolean {
        return commitDomainTx(this.store, this.bus, "project", "project.deleted", () => {
            const info = this.store.stmt("DELETE FROM projects WHERE id = ?").run(id);
            if (info.changes === 0) return { result: false, payload: null, skipPublish: true };
            return { result: true, payload: { projectId: id } };
        });
    }

    private findScratch(instance: string): Project | undefined {
        const row = this.store
            .stmt(
                `SELECT * FROM projects
                 WHERE is_scratch = 1 AND instance = ?
                 ORDER BY created_at ASC, id ASC
                 LIMIT 1`,
            )
            .get(instance) as Record<string, unknown> | undefined;
        return row ? rowToProject(row) : undefined;
    }
}
