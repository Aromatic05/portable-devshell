import { createHash, randomUUID } from "node:crypto";
import {
    copyFile,
    lstat,
    mkdir,
    readdir,
    readFile,
    rename,
    rm,
    writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import {
    entries,
    type SkillEntryDeclaration,
} from "@portable-devshell/extension/skill";

import type { ExtensionRuntime } from "../../../Api.js";
import { resolveContainedPath } from "./Declaration.js";

export interface BuiltinSkillManifestEntry {
    readonly extensionId: string;
    readonly hash: string;
    readonly requiresRemoteAcl: boolean;
}

export interface BuiltinSkillManifest {
    readonly entries: Record<string, BuiltinSkillManifestEntry>;
    readonly version: 1;
}

export interface BuiltinSkillSyncResult {
    readonly removed: readonly string[];
    readonly skippedCustomized: readonly string[];
    readonly synced: readonly string[];
}

export function managedSkillsRoot(homeDirectory = homedir()): string {
    return join(resolve(homeDirectory), ".devshell", "skills");
}

export function builtinSkillManifestFile(homeDirectory = homedir()): string {
    return join(
        resolve(homeDirectory),
        ".devshell",
        "control",
        "skills",
        "builtin-manifest.json",
    );
}

/**
 * Synchronizes Extension-declared `skill.entries` into `~/.devshell/skills/<id>/`
 * without activating lazy Extensions, preserving user-customized skills.
 */
export async function syncExtensionBuiltinSkills(
    extensions: Pick<
        ExtensionRuntime,
        "generationDirectory" | "listDeclarations"
    >,
    options: { homeDirectory?: string } = {},
): Promise<BuiltinSkillSyncResult> {
    const home = resolve(options.homeDirectory ?? homedir());
    const skillsRoot = managedSkillsRoot(home);
    const manifestPath = builtinSkillManifestFile(home);
    const previous = await readManifest(manifestPath);
    const declarations = extensions.listDeclarations(entries.id);

    const nextEntries: Record<string, BuiltinSkillManifestEntry> = {};
    const synced: string[] = [];
    const skippedCustomized: string[] = [];
    const removed: string[] = [];

    const activeIds = new Set<string>();
    for (const registration of declarations) {
        const declaration = registration.declaration as SkillEntryDeclaration;
        const codeDirectory = extensions.generationDirectory(
            registration.extensionId,
            registration.generation,
        );
        const sourceDir = resolveContainedPath(
            codeDirectory,
            declaration.directory,
            "Skill directory",
        );
        if (!(await isPlainSkillDirectory(sourceDir))) continue;

        const sourceHash = await hashSkillDirectory(sourceDir);
        const targetDir = join(skillsRoot, declaration.id);
        const previousEntry = previous.entries[declaration.id];
        activeIds.add(declaration.id);

        const existingInfo = await lstat(targetDir).catch((error: unknown) => {
            if (isEnoent(error)) return undefined;
            throw error;
        });

        const nextMeta: BuiltinSkillManifestEntry = {
            extensionId: registration.extensionId,
            hash: sourceHash,
            requiresRemoteAcl: declaration.requiresRemoteAcl === true,
        };

        if (existingInfo === undefined) {
            await replaceSkillDirectory(skillsRoot, targetDir, sourceDir);
            nextEntries[declaration.id] = nextMeta;
            synced.push(declaration.id);
            continue;
        }

        if (existingInfo.isSymbolicLink() || !existingInfo.isDirectory()) {
            skippedCustomized.push(declaration.id);
            if (previousEntry !== undefined) {
                nextEntries[declaration.id] = {
                    ...nextMeta,
                    hash: previousEntry.hash,
                };
            }
            continue;
        }

        const existingHash = await hashSkillDirectory(targetDir).catch(
            () => undefined,
        );
        if (existingHash === sourceHash) {
            nextEntries[declaration.id] = nextMeta;
            continue;
        }

        if (
            previousEntry !== undefined &&
            existingHash !== undefined &&
            existingHash === previousEntry.hash
        ) {
            await replaceSkillDirectory(skillsRoot, targetDir, sourceDir);
            nextEntries[declaration.id] = nextMeta;
            synced.push(declaration.id);
            continue;
        }

        // Preserve user-owned or user-edited skill directory without overwriting.
        skippedCustomized.push(declaration.id);
        if (previousEntry !== undefined) {
            nextEntries[declaration.id] = {
                ...nextMeta,
                hash: previousEntry.hash,
            };
        }
    }

    for (const [skillId, previousEntry] of Object.entries(previous.entries)) {
        if (activeIds.has(skillId)) continue;
        const targetDir = join(skillsRoot, skillId);
        const existingInfo = await lstat(targetDir).catch(() => undefined);
        if (
            existingInfo !== undefined &&
            !existingInfo.isSymbolicLink() &&
            existingInfo.isDirectory()
        ) {
            const existingHash = await hashSkillDirectory(targetDir).catch(
                () => undefined,
            );
            if (existingHash === previousEntry.hash) {
                await rm(targetDir, { force: true, recursive: true });
                removed.push(skillId);
            }
        }
    }

    if (
        Object.keys(nextEntries).length > 0 ||
        Object.keys(previous.entries).length > 0
    ) {
        await writeManifest(manifestPath, {
            entries: nextEntries,
            version: 1,
        });
    }

    return { removed, skippedCustomized, synced };
}

async function replaceSkillDirectory(
    skillsRoot: string,
    targetDir: string,
    sourceDir: string,
): Promise<void> {
    await mkdir(skillsRoot, { mode: 0o700, recursive: true });
    const staging = join(skillsRoot, `.skill-sync-${randomUUID()}`);
    await mkdir(staging, { mode: 0o700 });
    try {
        await copySkillDirectory(sourceDir, staging);
        const backup = join(skillsRoot, `.skill-backup-${randomUUID()}`);
        let movedOld = false;
        try {
            await rename(targetDir, backup);
            movedOld = true;
        } catch (error) {
            if (!isEnoent(error)) throw error;
        }
        try {
            await rename(staging, targetDir);
        } catch (error) {
            if (movedOld) {
                await rename(backup, targetDir).catch(() => undefined);
            }
            throw error;
        }
        if (movedOld) {
            await rm(backup, { force: true, recursive: true }).catch(
                () => undefined,
            );
        }
    } catch (error) {
        await rm(staging, { force: true, recursive: true }).catch(
            () => undefined,
        );
        throw error;
    }
}

async function copySkillDirectory(
    sourceDir: string,
    targetDir: string,
): Promise<void> {
    const dirEntries = await readdir(sourceDir, { withFileTypes: true });
    for (const entry of dirEntries.sort((a, b) =>
        a.name.localeCompare(b.name),
    )) {
        if (entry.name === ".git") continue;
        const from = join(sourceDir, entry.name);
        const to = join(targetDir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
            await mkdir(to, { mode: 0o700, recursive: true });
            await copySkillDirectory(from, to);
        } else if (entry.isFile()) {
            await copyFile(from, to);
        }
    }
}

async function hashSkillDirectory(root: string): Promise<string> {
    const files: string[] = [];
    async function walk(directory: string): Promise<void> {
        const dirEntries = await readdir(directory, { withFileTypes: true });
        for (const entry of dirEntries.sort((a, b) =>
            a.name.localeCompare(b.name),
        )) {
            if (entry.name === ".git") continue;
            if (entry.isSymbolicLink()) {
                throw new Error("Skill directory must not contain symlinks.");
            }
            const full = join(directory, entry.name);
            if (entry.isDirectory()) {
                await walk(full);
            } else if (entry.isFile()) {
                files.push(full);
            }
        }
    }
    await walk(root);
    files.sort((a, b) =>
        normalizePosix(relative(root, a)).localeCompare(
            normalizePosix(relative(root, b)),
        ),
    );
    const hash = createHash("sha256");
    for (const file of files) {
        const rel = normalizePosix(relative(root, file));
        const content = await readFile(file);
        hash.update("F");
        hash.update(rel);
        hash.update("\0");
        hash.update(String(content.byteLength));
        hash.update("\0");
        hash.update(content);
    }
    return `sha256-${hash.digest("hex")}`;
}

async function isPlainSkillDirectory(directory: string): Promise<boolean> {
    const dirInfo = await lstat(directory).catch(() => undefined);
    if (
        dirInfo === undefined ||
        dirInfo.isSymbolicLink() ||
        !dirInfo.isDirectory()
    ) {
        return false;
    }
    const skillFile = await lstat(join(directory, "SKILL.md")).catch(
        () => undefined,
    );
    return (
        skillFile !== undefined &&
        !skillFile.isSymbolicLink() &&
        skillFile.isFile()
    );
}

async function readManifest(path: string): Promise<BuiltinSkillManifest> {
    try {
        const raw = await readFile(path, "utf8");
        const parsed = JSON.parse(raw) as Partial<BuiltinSkillManifest>;
        if (
            parsed?.version === 1 &&
            typeof parsed.entries === "object" &&
            parsed.entries !== null &&
            !Array.isArray(parsed.entries)
        ) {
            return {
                entries: { ...parsed.entries },
                version: 1,
            };
        }
    } catch {
        // Missing or unreadable manifest starts fresh.
    }
    return { entries: {}, version: 1 };
}

async function writeManifest(
    path: string,
    manifest: BuiltinSkillManifest,
): Promise<void> {
    await mkdir(dirname(path), { mode: 0o700, recursive: true });
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(manifest, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
    });
    await rename(temp, path);
}

function normalizePosix(path: string): string {
    return path.replaceAll("\\", "/");
}

function isEnoent(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
    );
}
