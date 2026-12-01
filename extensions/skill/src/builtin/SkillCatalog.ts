import { homedir } from "node:os";
import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

export const MAX_SKILLS = 256;
export const MAX_ENTRY_BYTES = 512 * 1024;
const MAX_LIST_PREVIEW_BYTES = 64 * 1024;
const MAX_RELATED_FILES = 1_000;
const MAX_RELATED_SCAN_ENTRIES = 5_000;

export type SkillSourceName = "project" | "managed" | "global";

interface SkillSource {
    path: string;
    source: SkillSourceName;
}

export interface BuiltinSkillPolicyEntry {
    readonly extensionId: string;
    readonly hash?: string;
    readonly requiresRemoteAcl?: boolean;
}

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

export interface ParsedSkillFrontmatter {
    description: string;
    disableModelInvocation: boolean;
    metadata: Record<string, string>;
    name?: string;
}

export function managedSkillsDirectory(home = homedir()): string {
    return join(resolve(home), ".devshell", "skills");
}

export function builtinSkillManifestPath(home = homedir()): string {
    return join(
        resolve(home),
        ".devshell",
        "control",
        "skills",
        "builtin-manifest.json",
    );
}

export async function readBuiltinSkillPolicy(
    home = homedir(),
): Promise<ReadonlyMap<string, BuiltinSkillPolicyEntry>> {
    try {
        const raw = await readFile(builtinSkillManifestPath(home), "utf8");
        const parsed = JSON.parse(raw) as unknown;
        if (
            typeof parsed !== "object" ||
            parsed === null ||
            Array.isArray(parsed)
        ) {
            return new Map();
        }
        const entries = (parsed as { entries?: unknown }).entries;
        if (
            typeof entries !== "object" ||
            entries === null ||
            Array.isArray(entries)
        ) {
            return new Map();
        }
        const result = new Map<string, BuiltinSkillPolicyEntry>();
        for (const [skillName, value] of Object.entries(
            entries as Record<string, unknown>,
        )) {
            if (
                typeof value !== "object" ||
                value === null ||
                Array.isArray(value)
            ) {
                continue;
            }
            const record = value as Record<string, unknown>;
            if (
                typeof record.extensionId !== "string" ||
                record.extensionId.length === 0
            ) {
                continue;
            }
            result.set(skillName, {
                extensionId: record.extensionId,
                ...(typeof record.hash === "string"
                    ? { hash: record.hash }
                    : {}),
                ...(record.requiresRemoteAcl === true
                    ? { requiresRemoteAcl: true }
                    : {}),
            });
        }
        return result;
    } catch {
        return new Map();
    }
}

export function isSkillAllowedByPolicy(
    name: string,
    source: SkillSourceName,
    frontmatter: Pick<
        ParsedSkillFrontmatter,
        "disableModelInvocation" | "metadata"
    >,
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
    const requiredExtension =
        builtin?.extensionId ?? frontmatter.metadata["devshell-extension"];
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
    if (requiresRemote && policy.remoteAccess === false) {
        return false;
    }
    return true;
}

export async function listSkills(
    options: SkillCatalogOptions = {},
): Promise<SkillListResult> {
    const sources = skillSources(options);
    const builtinPolicy =
        options.policy === undefined
            ? new Map<string, BuiltinSkillPolicyEntry>()
            : await readBuiltinSkillPolicy(options.home);
    const accepted = new Set<string>();
    const skills: SkillMetadata[] = [];
    const warnings: string[] = [];

    for (const source of sources) {
        for (const name of await skillDirectoryNames(
            source.path,
            warnings,
            source.source,
        )) {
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
                warnings.push(
                    `${source.source}: skipping Skill '${name}': ${errorMessage(error)}`,
                );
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
                ...(parsed.disableModelInvocation
                    ? { disableModelInvocation: true }
                    : {}),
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
    if (normalized.length === 0)
        throw skillUsageError("skill search requires a non-empty query");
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
    const builtinPolicy =
        options.policy === undefined
            ? new Map<string, BuiltinSkillPolicyEntry>()
            : await readBuiltinSkillPolicy(options.home);
    const errors: string[] = [];
    for (const source of skillSources(options)) {
        const root = join(source.path, name);
        if (!(await isDirectory(root))) continue;
        try {
            const entry = await readTextWithinRoot(
                root,
                "SKILL.md",
                MAX_ENTRY_BYTES,
                false,
            );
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
                throw new Error(
                    `Skill '${name}' is not available in this session.`,
                );
            }
            return {
                bytes: entry.bytes,
                content: entry.content,
                description: parsed.description,
                ...(parsed.disableModelInvocation
                    ? { disableModelInvocation: true }
                    : {}),
                name,
                relatedFiles: await relatedFiles(root),
                source: source.source,
                sourcePath: source.path,
            };
        } catch (error) {
            errors.push(`${source.source}: ${errorMessage(error)}`);
        }
    }
    if (errors.length > 0)
        throw new Error(`Could not load Skill '${name}': ${errors.join("; ")}`);
    throw new Error(
        `Unknown Skill '${name}'. Run devshell skill list to discover installed Skills.`,
    );
}

export async function readSkillFile(
    name: string,
    path: string,
    options: SkillCatalogOptions = {},
): Promise<ReadSkillFileResult> {
    validateSkillName(name);
    const relativePath = validateRelatedPath(path);
    if (relativePath === "SKILL.md")
        throw new Error("Use skill load to read SKILL.md");
    const selected = await selectSkillSource(name, options);
    const file = await readTextWithinRoot(
        selected.root,
        relativePath,
        MAX_ENTRY_BYTES,
        false,
    );
    return {
        bytes: file.bytes,
        content: file.content,
        name,
        path: relativePath,
        source: selected.source.source,
        sourcePath: selected.source.path,
    };
}

function skillSources(options: SkillCatalogOptions): SkillSource[] {
    const home = resolve(options.home ?? homedir());
    const workspace = resolve(options.workspace ?? process.cwd());
    const configHome = resolve(
        options.configHome ??
            process.env.XDG_CONFIG_HOME ??
            join(home, ".config"),
    );
    const candidates: SkillSource[] = [
        ...(options.project === false
            ? []
            : [
                  {
                      path: join(workspace, ".agents", "skills"),
                      source: "project" as const,
                  },
              ]),
        { path: managedSkillsDirectory(home), source: "managed" },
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
        root: selected.root,
        source: selected.source.source,
        sourcePath: selected.source.path,
    };
}

async function selectSkillSource(
    name: string,
    options: SkillCatalogOptions,
): Promise<{ root: string; source: SkillSource }> {
    const builtinPolicy =
        options.policy === undefined
            ? new Map<string, BuiltinSkillPolicyEntry>()
            : await readBuiltinSkillPolicy(options.home);
    const errors: string[] = [];
    for (const source of skillSources(options)) {
        const root = join(source.path, name);
        if (!(await isDirectory(root))) continue;
        try {
            const entry = await readTextWithinRoot(
                root,
                "SKILL.md",
                MAX_ENTRY_BYTES,
                false,
            );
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
                throw new Error(
                    `Skill '${name}' is not available in this session.`,
                );
            }
            return { root, source };
        } catch (error) {
            errors.push(`${source.source}: ${errorMessage(error)}`);
        }
    }
    if (errors.length > 0)
        throw new Error(`Could not load Skill '${name}': ${errors.join("; ")}`);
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
        warnings.push(
            `${source}: could not scan ${path}: ${errorMessage(error)}`,
        );
        return [];
    }
    return entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
}

async function relatedFiles(root: string): Promise<string[]> {
    const files: string[] = [];
    let scanned = 0;
    async function walk(directory: string): Promise<void> {
        if (
            files.length >= MAX_RELATED_FILES ||
            scanned >= MAX_RELATED_SCAN_ENTRIES
        )
            return;
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries.sort((a, b) =>
            a.name.localeCompare(b.name),
        )) {
            if (
                files.length >= MAX_RELATED_FILES ||
                scanned >= MAX_RELATED_SCAN_ENTRIES
            )
                return;
            scanned += 1;
            if (entry.name === ".git") continue;
            const path = join(directory, entry.name);
            if (entry.isDirectory()) {
                await walk(path);
                continue;
            }
            if (!entry.isFile()) continue;
            const displayed = normalizePath(relative(root, path));
            if (displayed !== "SKILL.md") files.push(displayed);
        }
    }
    await walk(root);
    return files.sort();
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
        if (!info.isFile())
            throw new Error("Skill entry must be a regular file");
        if (!allowTruncate && info.size > maxBytes) {
            throw new Error(
                `Skill file is ${info.size} bytes; maximum is ${maxBytes}`,
            );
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
    const canonicalTarget = await realpath(
        join(root, ...relativePath.split("/")),
    );
    const escaped = relative(canonicalRoot, canonicalTarget);
    const parentPrefix = `..${process.platform === "win32" ? "\\" : "/"}`;
    if (
        escaped === ".." ||
        escaped.startsWith(parentPrefix) ||
        isAbsolute(escaped)
    ) {
        throw new Error("Skill file resolves outside the Skill directory");
    }
    return await readText(canonicalTarget, maxBytes, allowTruncate);
}

async function isDirectory(path: string): Promise<boolean> {
    try {
        return (await lstat(path)).isDirectory();
    } catch (error) {
        if (isEnoent(error)) return false;
        throw error;
    }
}

export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter {
    const lines = markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
    let index = 0;
    while (index < lines.length && lines[index]!.trim().length === 0)
        index += 1;

    let frontmatterDescription: string | undefined;
    let name: string | undefined;
    let disableModelInvocation = false;
    const metadata: Record<string, string> = {};

    if (lines[index]?.trim() === "---") {
        let inMetadata = false;
        for (
            index += 1;
            index < lines.length && lines[index]!.trim() !== "---";
            index += 1
        ) {
            const rawLine = lines[index]!;
            const trimmed = rawLine.trim();
            if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

            const isIndented = /^\s+/u.test(rawLine);
            if (inMetadata && isIndented) {
                const metaMatch = /^([A-Za-z0-9._-]+)\s*:\s*(.*)$/u.exec(trimmed);
                if (metaMatch !== null) {
                    metadata[metaMatch[1]!] = stripQuotes(metaMatch[2]!.trim());
                }
                continue;
            }
            inMetadata = false;

            if (/^metadata\s*:\s*$/iu.test(trimmed)) {
                inMetadata = true;
                continue;
            }
            const descMatch = /^description\s*:\s*(.+)$/iu.exec(trimmed);
            if (descMatch !== null) {
                frontmatterDescription = normalizeDescription(
                    stripQuotes(descMatch[1]!),
                );
                continue;
            }
            const nameMatch = /^name\s*:\s*(.+)$/iu.exec(trimmed);
            if (nameMatch !== null) {
                const parsedName = stripQuotes(nameMatch[1]!).trim();
                if (parsedName.length > 0) name = parsedName;
                continue;
            }
            const disableMatch = /^disable-model-invocation\s*:\s*(.+)$/iu.exec(
                trimmed,
            );
            if (disableMatch !== null) {
                disableModelInvocation =
                    stripQuotes(disableMatch[1]!).trim().toLowerCase() ===
                    "true";
                continue;
            }
        }
        index += 1;
    }

    if (frontmatterDescription !== undefined && frontmatterDescription.length > 0) {
        return {
            description: frontmatterDescription,
            disableModelInvocation,
            metadata,
            ...(name === undefined ? {} : { name }),
        };
    }

    let heading: string | undefined;
    let fenced = false;
    for (; index < lines.length; index += 1) {
        const line = lines[index]!.trim();
        if (line.startsWith("```") || line.startsWith("~~~")) {
            fenced = !fenced;
            continue;
        }
        if (fenced || line.length === 0) continue;
        if (line.startsWith("#")) {
            heading ??= line.replace(/^#+\s*/u, "").trim();
            continue;
        }
        return {
            description: normalizeDescription(firstSentence(line)),
            disableModelInvocation,
            metadata,
            ...(name === undefined ? {} : { name }),
        };
    }
    return {
        description: normalizeDescription(heading ?? "Agent skill"),
        disableModelInvocation,
        metadata,
        ...(name === undefined ? {} : { name }),
    };
}

export function skillDescription(markdown: string): string {
    return parseSkillFrontmatter(markdown).description;
}

function firstSentence(value: string): string {
    return /^(.+?[.!?])(?:\s|$)/u.exec(value)?.[1] ?? value;
}

function normalizeDescription(value: string): string {
    const normalized = value.replace(/\s+/gu, " ").trim();
    return normalized.length <= 500
        ? normalized
        : `${normalized.slice(0, 499).trimEnd()}…`;
}

function stripQuotes(value: string): string {
    if (
        value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'")))
    ) {
        return value.slice(1, -1);
    }
    return value;
}

export function validateSkillName(name: string): void {
    if (
        name.length === 0 ||
        name !== name.trim() ||
        name === "." ||
        name === ".." ||
        /[\\/]/u.test(name)
    ) {
        throw skillUsageError(
            "Skill name must be one non-empty directory name",
        );
    }
}

export function validateRelatedPath(path: string): string {
    if (path.length === 0 || path.includes("\\") || isAbsolute(path)) {
        throw skillUsageError("Skill file path must be a relative POSIX path");
    }
    const parts = path.split("/");
    if (
        parts.some((part) => part.length === 0 || part === "." || part === "..")
    ) {
        throw skillUsageError(
            "Skill file path must stay inside the Skill directory",
        );
    }
    return parts.join("/");
}

function sortedSkills(skills: SkillMetadata[]): SkillMetadata[] {
    return [...skills].sort((a, b) => a.name.localeCompare(b.name));
}

function normalizePath(path: string): string {
    return path.replaceAll("\\", "/");
}

function isEnoent(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
    );
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function skillUsageError(message: string): TypeError {
    return new TypeError(message);
}
