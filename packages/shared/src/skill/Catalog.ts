import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export const MAX_SKILL_READ_BYTES = 512 * 1024;
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/iu;

export interface BuiltinSkillManifestEntry {
    readonly extensionId: string;
    readonly hash: string;
    readonly requiresRemoteAcl: boolean;
}

export interface BuiltinSkillManifest {
    readonly entries: Record<string, BuiltinSkillManifestEntry>;
    readonly version: 1;
}

export interface ParsedSkillFrontmatter {
    description: string;
    disableModelInvocation: boolean;
    metadata: Record<string, string>;
    name?: string;
}

export function managedSkillsRoot(homeDirectory = homedir()): string {
    return join(resolve(homeDirectory), ".devshell", "skills");
}

export function builtinSkillManifestFile(homeDirectory = homedir()): string {
    return join(resolve(homeDirectory), ".devshell", "control", "skills", "builtin-manifest.json");
}

export async function readBuiltinSkillManifest(path: string): Promise<BuiltinSkillManifest> {
    try {
        const raw = await readFile(path, "utf8");
        const parsed = JSON.parse(raw) as Partial<BuiltinSkillManifest>;
        if (
            parsed?.version === 1 &&
            typeof parsed.entries === "object" &&
            parsed.entries !== null &&
            !Array.isArray(parsed.entries)
        ) {
            const entries: Record<string, BuiltinSkillManifestEntry> = {};
            for (const [skillName, value] of Object.entries(parsed.entries)) {
                if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
                const rec = value as unknown as Record<string, unknown>;
                if (typeof rec.extensionId !== "string" || rec.extensionId.length === 0) continue;
                entries[skillName] = {
                    extensionId: rec.extensionId,
                    hash: typeof rec.hash === "string" ? rec.hash : "",
                    requiresRemoteAcl: rec.requiresRemoteAcl === true,
                };
            }
            return { entries, version: 1 };
        }
    } catch {
        // Missing or unreadable manifest starts fresh.
    }
    return { entries: {}, version: 1 };
}

export async function listSkillRelativeFiles(
    root: string,
    options: {
        readonly excludeSkillMd?: boolean;
        readonly ignoreSymlinks?: boolean;
        readonly maxFiles?: number;
        readonly maxScanEntries?: number;
    } = {},
): Promise<string[]> {
    const files: string[] = [];
    let scanned = 0;
    const maxFiles = options.maxFiles ?? Number.POSITIVE_INFINITY;
    const maxScanEntries = options.maxScanEntries ?? Number.POSITIVE_INFINITY;
    async function walk(directory: string): Promise<void> {
        if (files.length >= maxFiles || scanned >= maxScanEntries) return;
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (files.length >= maxFiles || scanned >= maxScanEntries) return;
            scanned += 1;
            if (entry.name === ".git") continue;
            if (entry.isSymbolicLink()) {
                if (options.ignoreSymlinks !== false) continue;
            }
            const full = join(directory, entry.name);
            if (entry.isDirectory()) {
                await walk(full);
            } else if (entry.isFile()) {
                const rel = relative(root, full).replaceAll("\\", "/");
                if (options.excludeSkillMd === true && rel === "SKILL.md") continue;
                files.push(rel);
            }
        }
    }
    await walk(root);
    return files.sort();
}

export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter {
    const lines = markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
    let index = 0;
    while (index < lines.length && lines[index]!.trim().length === 0) index += 1;

    let frontmatterDescription: string | undefined;
    let name: string | undefined;
    let disableModelInvocation = false;
    const metadata: Record<string, string> = {};

    if (lines[index]?.trim() === "---") {
        let inMetadata = false;
        for (index += 1; index < lines.length && lines[index]!.trim() !== "---"; index += 1) {
            const rawLine = lines[index]!;
            const trimmed = rawLine.trim();
            if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

            if (inMetadata && /^\s+/u.test(rawLine)) {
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
                frontmatterDescription = normalizeDescription(stripQuotes(descMatch[1]!));
                continue;
            }
            const nameMatch = /^name\s*:\s*(.+)$/iu.exec(trimmed);
            if (nameMatch !== null) {
                const parsedName = stripQuotes(nameMatch[1]!).trim();
                if (parsedName.length > 0) name = parsedName;
                continue;
            }
            const disableMatch = /^disable-model-invocation\s*:\s*(.+)$/iu.exec(trimmed);
            if (disableMatch !== null) {
                disableModelInvocation =
                    stripQuotes(disableMatch[1]!).trim().toLowerCase() === "true";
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

export function validateSkillName(name: string): void {
    if (name.includes("\0") || !SKILL_NAME_RE.test(name)) {
        throw new TypeError("Skill name must be one non-empty directory name");
    }
}

export function validateSkillRelatedPath(path: string): string {
    if (path.length === 0 || path.includes("\0") || path.includes("\\") || isAbsolute(path)) {
        throw new TypeError("Skill file path must be a relative POSIX path");
    }
    const parts = path.split("/");
    if (parts.some((part) => part.length === 0 || part === "." || part === "..")) {
        throw new TypeError("Skill file path must stay inside the Skill directory");
    }
    return parts.join("/");
}

function firstSentence(value: string): string {
    return /^(.+?[.!?])(?:\s|$)/u.exec(value)?.[1] ?? value;
}

function normalizeDescription(value: string): string {
    const normalized = value.replace(/\s+/gu, " ").trim();
    return normalized.length <= 500 ? normalized : `${normalized.slice(0, 499).trimEnd()}…`;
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
