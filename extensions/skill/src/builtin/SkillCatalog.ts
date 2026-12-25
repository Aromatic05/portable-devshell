import { homedir } from "node:os";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
    builtinSkillManifestFile,
    listSkillRelativeFiles,
    managedSkillsRoot,
    MAX_SKILL_READ_BYTES,
    parseSkillFrontmatter,
    readBuiltinSkillManifest,
    SKILL_NAME_RE,
    validateSkillName,
    validateSkillRelatedPath,
    type BuiltinSkillManifestEntry,
    type ParsedSkillFrontmatter,
} from "@portable-devshell/shared";

export {
    parseSkillFrontmatter,
    SKILL_NAME_RE,
    validateSkillName,
    validateSkillRelatedPath as validateRelatedPath,
    type ParsedSkillFrontmatter,
};
export const MAX_SKILLS = 256;
export const MAX_ENTRY_BYTES = MAX_SKILL_READ_BYTES;
const MAX_LIST_PREVIEW_BYTES = 64 * 1024;
const MAX_RELATED_FILES = 1_000;
const MAX_RELATED_SCAN_ENTRIES = 5_000;

export type SkillSourceName = "project" | "managed" | "global";

interface SkillSource {
    path: string;
    source: SkillSourceName;
}

export type BuiltinSkillPolicyEntry = BuiltinSkillManifestEntry;

export interface SkillAccessPolicy {
    readonly allowedExtensions?: readonly string[];
    readonly includeDisabledForModel?: boolean;
    readonly remoteAccess?: boolean;
}

export interface SkillCatalogOptions {
    configHome?: string;
    home?: string;
    policy?: SkillAccessPolicy;
    project?: boolean;
    workspace?: string;
}

export interface SkillMetadata {
    description: string;
    disableModelInvocation?: boolean;
    name: string;
    source: SkillSourceName;
}

export interface SkillListResult {
    skills: SkillMetadata[];
    sources: SkillSource[];
    warnings: string[];
}

export interface LoadedSkill extends SkillMetadata {
    bytes: number;
    content: string;
    relatedFiles: string[];
    sourcePath: string;
}

export interface ReadSkillFileResult {
    bytes: number;
    content: string;
    name: string;
    path: string;
    source: SkillSourceName;
    sourcePath: string;
}

export const managedSkillsDirectory = managedSkillsRoot;
export const builtinSkillManifestPath = builtinSkillManifestFile;

export async function readBuiltinSkillPolicy(
    home = homedir(),
): Promise<ReadonlyMap<string, BuiltinSkillPolicyEntry>> {
    const manifest = await readBuiltinSkillManifest(builtinSkillManifestFile(home));
    return new Map(Object.entries(manifest.entries));
}

export function isSkillAllowedByPolicy(
    name: string,
    source: SkillSourceName,
    frontmatter: Pick<ParsedSkillFrontmatter, "disableModelInvocation" | "metadata">,
    policy: SkillAccessPolicy | undefined,
    builtinPolicy: ReadonlyMap<string, BuiltinSkillPolicyEntry>,
    forListing: boolean,
): boolean {
    if (policy === undefined) return true;
    if (
        forListing &&
        policy.includeDisabledForModel !== true &&
        frontmatter.disableModelInvocation
    ) {
        return false;
    }
    const builtin = source === "managed" ? builtinPolicy.get(name) : undefined;
    const requiredExtension = builtin?.extensionId ?? frontmatter.metadata["devshell-extension"];
    if (
        requiredExtension !== undefined &&
        policy.allowedExtensions !== undefined &&
        !policy.allowedExtensions.includes(requiredExtension)
    ) {
        return false;
    }
    const requiresRemote =
        builtin?.requiresRemoteAcl === true ||
        frontmatter.metadata["devshell-requires"] === "remote";
    return !(requiresRemote && policy.remoteAccess === false);
}

export async function listSkills(options: SkillCatalogOptions = {}): Promise<SkillListResult> {
    const sources = skillSources(options);
    const builtinPolicy =
        options.policy === undefined
            ? new Map<string, BuiltinSkillPolicyEntry>()
            : await readBuiltinSkillPolicy(options.home);
    const accepted = new Set<string>();
    const skills: SkillMetadata[] = [];
    const warnings: string[] = [];

    for (const source of sources) {
        for (const name of await skillDirectoryNames(source.path, warnings, source.source)) {
            if (accepted.has(name)) {
                warnings.push(
                    `${source.source}: skipped duplicate Skill '${name}'; a higher-priority source already provides it`,
                );
                continue;
            }
            if (skills.length >= MAX_SKILLS) {
                warnings.push(`Skill list truncated at ${MAX_SKILLS} entries`);
                return { skills: sortedSkills(skills), sources, warnings };
            }
            const root = join(source.path, name);
            const preview = await readTextWithinRoot(
                root,
                "SKILL.md",
                MAX_LIST_PREVIEW_BYTES,
                true,
            ).catch((error) => {
                warnings.push(`${source.source}: skipping Skill '${name}': ${errorMessage(error)}`);
                return undefined;
            });
            if (preview === undefined) continue;
            const parsed = parseSkillFrontmatter(preview.content);
            accepted.add(name);
            if (
                !isSkillAllowedByPolicy(
                    name,
                    source.source,
                    parsed,
                    options.policy,
                    builtinPolicy,
                    true,
                )
            ) {
                continue;
            }
            skills.push({
                description: parsed.description,
                ...(parsed.disableModelInvocation ? { disableModelInvocation: true } : {}),
                name,
                source: source.source,
            });
        }
    }
    return { skills: sortedSkills(skills), sources, warnings };
}

export async function searchSkills(
    query: string,
    options: SkillCatalogOptions = {},
): Promise<SkillListResult> {
    const normalized = query.trim().toLowerCase();
    if (normalized.length === 0) throw new TypeError("skill search requires a non-empty query");
    const result = await listSkills(options);
    return {
        ...result,
        skills: result.skills.filter(
            (skill) =>
                skill.name.toLowerCase().includes(normalized) ||
                skill.description.toLowerCase().includes(normalized),
        ),
    };
}

export async function loadSkill(
    name: string,
    options: SkillCatalogOptions = {},
): Promise<LoadedSkill> {
    validateSkillName(name);
    const selected = await selectSkillSource(name, options);
    return {
        bytes: selected.entry.bytes,
        content: selected.entry.content,
        description: selected.parsed.description,
        ...(selected.parsed.disableModelInvocation ? { disableModelInvocation: true } : {}),
        name,
        relatedFiles: await listSkillRelativeFiles(await realpath(selected.root), {
            excludeSkillMd: true,
            ignoreSymlinks: false,
            maxFiles: MAX_RELATED_FILES,
            maxScanEntries: MAX_RELATED_SCAN_ENTRIES,
        }),
        source: selected.source.source,
        sourcePath: selected.source.path,
    };
}

export async function readSkillFile(
    name: string,
    path: string,
    options: SkillCatalogOptions = {},
): Promise<ReadSkillFileResult> {
    validateSkillName(name);
    const relativePath = validateSkillRelatedPath(path);
    if (relativePath === "SKILL.md") throw new Error("Use skill load to read SKILL.md");
    const selected = await selectSkillSource(name, options);
    const file = await readTextWithinRoot(selected.root, relativePath, MAX_ENTRY_BYTES, false);
    return {
        bytes: file.bytes,
        content: file.content,
        name,
        path: relativePath,
        source: selected.source.source,
        sourcePath: selected.source.path,
    };
}

export async function resolveSkillSource(
    name: string,
    options: SkillCatalogOptions = {},
): Promise<{
    name: string;
    root: string;
    source: SkillSourceName;
    sourcePath: string;
}> {
    const selected = await selectSkillSource(name, options);
    return {
        name,
        root: await realpath(selected.root),
        source: selected.source.source,
        sourcePath: selected.source.path,
    };
}

export function skillDescription(markdown: string): string {
    return parseSkillFrontmatter(markdown).description;
}

function skillSources(options: SkillCatalogOptions): SkillSource[] {
    const home = resolve(options.home ?? homedir());
    const workspace = resolve(options.workspace ?? process.cwd());
    const configHome = resolve(
        options.configHome ?? process.env.XDG_CONFIG_HOME ?? join(home, ".config"),
    );
    const candidates: SkillSource[] = [
        ...(options.project === false
            ? []
            : [{ path: join(workspace, ".agents", "skills"), source: "project" as const }]),
        { path: managedSkillsRoot(home), source: "managed" },
        { path: join(configHome, "agents", "skills"), source: "global" },
    ];
    const seen = new Set<string>();
    return candidates.filter((source) => {
        const key = resolve(source.path);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

async function selectSkillSource(
    name: string,
    options: SkillCatalogOptions,
): Promise<{
    entry: { bytes: number; content: string };
    parsed: ParsedSkillFrontmatter;
    root: string;
    source: SkillSource;
}> {
    const builtinPolicy =
        options.policy === undefined
            ? new Map<string, BuiltinSkillPolicyEntry>()
            : await readBuiltinSkillPolicy(options.home);
    const errors: string[] = [];
    for (const source of skillSources(options)) {
        const root = join(source.path, name);
        if (!(await isSafeSkillDirectory(source.path, root))) continue;
        try {
            const entry = await readTextWithinRoot(root, "SKILL.md", MAX_ENTRY_BYTES, false);
            const parsed = parseSkillFrontmatter(entry.content);
            if (
                !isSkillAllowedByPolicy(
                    name,
                    source.source,
                    parsed,
                    options.policy,
                    builtinPolicy,
                    false,
                )
            ) {
                throw new Error(`Skill '${name}' is not available in this session.`);
            }
            return { entry, parsed, root, source };
        } catch (error) {
            errors.push(`${source.source}: ${errorMessage(error)}`);
        }
    }
    if (errors.length > 0) throw new Error(`Could not load Skill '${name}': ${errors.join("; ")}`);
    throw new Error(
        `Unknown Skill '${name}'. Run devshell skill list to discover installed Skills.`,
    );
}

async function skillDirectoryNames(
    path: string,
    warnings: string[],
    source: SkillSourceName,
): Promise<string[]> {
    let entries;
    try {
        entries = await readdir(path, { withFileTypes: true });
    } catch (error) {
        if (isEnoent(error)) return [];
        warnings.push(`${source}: could not scan ${path}: ${errorMessage(error)}`);
        return [];
    }
    const names: string[] = [];
    for (const entry of entries) {
        if (entry.isDirectory()) {
            names.push(entry.name);
            continue;
        }
        if (entry.isSymbolicLink() && (await isSafeSkillDirectory(path, join(path, entry.name)))) {
            names.push(entry.name);
        }
    }
    return names.sort();
}

async function readText(
    path: string,
    maxBytes: number,
    allowTruncate: boolean,
): Promise<{ bytes: number; content: string }> {
    let handle;
    try {
        handle = await open(path, "r");
        const info = await handle.stat();
        if (!info.isFile()) throw new Error("Skill entry must be a regular file");
        if (!allowTruncate && info.size > maxBytes) {
            throw new Error(`Skill file is ${info.size} bytes; maximum is ${maxBytes}`);
        }
        const length = Math.min(info.size, maxBytes);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, 0);
        return {
            bytes: allowTruncate ? info.size : bytesRead,
            content: buffer
                .subarray(0, bytesRead)
                .toString("utf8")
                .replaceAll("\r\n", "\n")
                .replaceAll("\r", "\n"),
        };
    } finally {
        await handle?.close().catch(() => undefined);
    }
}

async function readTextWithinRoot(
    root: string,
    relativePath: string,
    maxBytes: number,
    allowTruncate: boolean,
): Promise<{ bytes: number; content: string }> {
    const canonicalRoot = await realpath(root);
    const canonicalTarget = await realpath(join(root, ...relativePath.split("/")));
    if (!isWithinDirectory(canonicalRoot, canonicalTarget)) {
        throw new Error("Skill file resolves outside the Skill directory");
    }
    return await readText(canonicalTarget, maxBytes, allowTruncate);
}

async function isSafeSkillDirectory(sourcePath: string, candidatePath: string): Promise<boolean> {
    try {
        const linkStat = await lstat(candidatePath);
        if (linkStat.isDirectory()) return true;
        if (!linkStat.isSymbolicLink()) return false;
        const targetStat = await stat(candidatePath);
        if (!targetStat.isDirectory()) return false;
        const [canonicalSource, canonicalTarget] = await Promise.all([
            realpath(sourcePath),
            realpath(candidatePath),
        ]);
        // Reject symlink cycles or links pointing to the skills root or an ancestor directory.
        return !isWithinDirectory(canonicalTarget, canonicalSource);
    } catch (error) {
        if (isNotFoundOrLoop(error)) return false;
        throw error;
    }
}

function isWithinDirectory(root: string, target: string): boolean {
    const escaped = relative(root, target);
    const parentPrefix = `..${process.platform === "win32" ? "\\" : "/"}`;
    return escaped !== ".." && !escaped.startsWith(parentPrefix) && !isAbsolute(escaped);
}

function sortedSkills(skills: SkillMetadata[]): SkillMetadata[] {
    return [...skills].sort((a, b) => a.name.localeCompare(b.name));
}

function isNotFoundOrLoop(error: unknown): boolean {
    if (typeof error !== "object" || error === null || !("code" in error)) return false;
    return (
        error.code === "ENOENT" ||
        error.code === "ELOOP" ||
        error.code === "ENOTDIR" ||
        error.code === "EACCES" ||
        error.code === "EPERM"
    );
}

function isEnoent(error: unknown): boolean {
    return (
        typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
    );
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
