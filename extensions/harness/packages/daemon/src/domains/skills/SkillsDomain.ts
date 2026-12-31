import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { SkillInfo } from "@portable-devshell/harness-contracts";
import {
    listSkillRelativeFiles,
    managedSkillsRoot,
    MAX_SKILL_READ_BYTES,
    parseSkillFrontmatter,
    validateSkillName,
} from "@portable-devshell/shared";

import { truncateUtf8Bytes } from "../../base/index.js";

export const MAX_TURN_SKILLS = 3;
export const MAX_TURN_SKILL_BYTES = 16 * 1024;
const DEFAULT_SCAN_CACHE_TTL_MS = 5_000;

const EXPLICIT_SKILL_TOKEN_RE = /(?:^|[\s([{"'`])\/skill:([a-z0-9][a-z0-9._-]*)/giu;
const LEADING_SLASH_SKILL_RE = /^\s*\/([a-z0-9][a-z0-9._-]*)(?=\s|$)/iu;

export interface SkillsDomainOptions {
    readonly homeDir?: string;
    readonly builtinDirs?: readonly string[];
    readonly cacheTtlMs?: number;
}

export interface ExtendedSkillFrontmatter {
    readonly allowedTools?: readonly string[];
    readonly userInvocable?: boolean;
    readonly argumentHint?: string;
    readonly tags?: readonly string[];
}

export interface ResolveTurnSkillsOptions {
    readonly modelTriggered?: boolean;
}

export interface ResolvedTurnSkills {
    readonly instructions: string;
    readonly allowedTools?: readonly string[];
    readonly matchedSkills: readonly SkillInfo[];
    readonly truncated: boolean;
}

interface ScannedSkillEntry {
    readonly info: SkillInfo;
    readonly body: string;
}

interface CacheBucket {
    readonly scannedAt: number;
    readonly entries: Map<string, ScannedSkillEntry>;
}

function stripQuotes(value: string): string {
    const trimmed = value.trim();
    if (
        trimmed.length >= 2 &&
        ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
            (trimmed.startsWith("'") && trimmed.endsWith("'")))
    ) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}

function parseListValue(raw: string): string[] {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const inner =
        trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1).trim() : trimmed;
    if (!inner) return [];

    // Split on top-level commas outside parentheses/quotes (preserves e.g. `Bash(git status, git diff)`).
    const commaParts: string[] = [];
    let depth = 0;
    let quote: string | undefined;
    let start = 0;
    let sawTopLevelComma = false;

    for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i]!;
        if (quote) {
            if (ch === quote && inner[i - 1] !== "\\") quote = undefined;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === "(") {
            depth += 1;
        } else if (ch === ")" && depth > 0) {
            depth -= 1;
        } else if (ch === "," && depth === 0) {
            sawTopLevelComma = true;
            commaParts.push(inner.slice(start, i));
            start = i + 1;
        }
    }
    commaParts.push(inner.slice(start));

    const parts = sawTopLevelComma
        ? commaParts
        : inner.includes("(") || inner.includes('"') || inner.includes("'")
          ? [inner]
          : inner.split(/\s+/u);
    return parts.map((item) => stripQuotes(item).trim()).filter((item) => item.length > 0);
}

function parseFrontmatterAndBody(markdown: string): {
    ext: ExtendedSkillFrontmatter;
    body: string;
} {
    const lines = markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
    let start = 0;
    while (start < lines.length && lines[start]!.trim().length === 0) start += 1;
    if (lines[start]?.trim() !== "---") {
        return { ext: {}, body: markdown.trim() };
    }
    let end = start + 1;
    while (end < lines.length && lines[end]!.trim() !== "---") end += 1;
    if (end >= lines.length) {
        return { ext: {}, body: markdown.trim() };
    }

    let allowedTools: string[] | undefined;
    let userInvocable: boolean | undefined;
    let argumentHint: string | undefined;
    let tags: string[] | undefined;
    let activeListKey: "allowed-tools" | "tags" | undefined;

    for (let i = start + 1; i < end; i += 1) {
        const rawLine = lines[i]!;
        const trimmed = rawLine.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

        if (/^\s/u.test(rawLine)) {
            if (activeListKey && /^\s+-\s*(.*)$/u.test(rawLine)) {
                const item = stripQuotes(rawLine.replace(/^\s+-\s*/u, "")).trim();
                if (item.length > 0) {
                    if (activeListKey === "allowed-tools") {
                        (allowedTools ??= []).push(item);
                    } else {
                        (tags ??= []).push(item);
                    }
                }
            }
            // Ignore indented subkeys under nested blocks such as `metadata:`.
            continue;
        }
        activeListKey = undefined;

        const fieldMatch = /^([a-z0-9_-]+)\s*:\s*(.*)$/iu.exec(trimmed);
        if (!fieldMatch) continue;
        const key = fieldMatch[1]!.toLowerCase();
        const rawVal = fieldMatch[2]!.trim();

        switch (key) {
            case "allowed-tools":
                if (rawVal === "") {
                    allowedTools = [];
                    activeListKey = "allowed-tools";
                } else {
                    allowedTools = parseListValue(rawVal);
                }
                break;
            case "user-invocable": {
                const lower = stripQuotes(rawVal).toLowerCase();
                if (lower === "true") userInvocable = true;
                else if (lower === "false") userInvocable = false;
                break;
            }
            case "argument-hint": {
                const hint = stripQuotes(rawVal).trim();
                if (hint.length > 0) argumentHint = hint;
                break;
            }
            case "tags":
                if (rawVal === "") {
                    tags = [];
                    activeListKey = "tags";
                } else {
                    tags = parseListValue(rawVal);
                }
                break;
        }
    }

    return {
        ext: {
            ...(allowedTools !== undefined
                ? { allowedTools: Array.from(new Set(allowedTools)) }
                : {}),
            ...(userInvocable !== undefined ? { userInvocable } : {}),
            ...(argumentHint !== undefined ? { argumentHint } : {}),
            ...(tags !== undefined && tags.length > 0 ? { tags: Array.from(new Set(tags)) } : {}),
        },
        body: lines
            .slice(end + 1)
            .join("\n")
            .trim(),
    };
}

export function parseExtendedSkillFrontmatter(markdown: string): ExtendedSkillFrontmatter {
    return parseFrontmatterAndBody(markdown).ext;
}

export class SkillsDomain {
    private readonly homeDir: string;
    private readonly builtinDirs: readonly string[];
    private readonly cacheTtlMs: number;
    private readonly scanCache = new Map<string, CacheBucket>();

    constructor(options: SkillsDomainOptions = {}) {
        this.homeDir = resolve(options.homeDir ?? homedir());
        this.builtinDirs = (options.builtinDirs ?? []).map((d) => resolve(d));
        this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? DEFAULT_SCAN_CACHE_TTL_MS);
    }

    invalidateCache(projectPath?: string): void {
        if (projectPath === undefined) {
            this.scanCache.clear();
        } else {
            this.scanCache.delete(resolve(projectPath));
        }
    }

    async scan(projectPath?: string): Promise<SkillInfo[]> {
        this.invalidateCache(projectPath);
        return this.list(projectPath);
    }

    async list(projectPath?: string): Promise<SkillInfo[]> {
        const map = await this.getCachedOrScan(projectPath);
        return Array.from(map.values()).map((entry) => entry.info);
    }

    async get(name: string, projectPath?: string): Promise<SkillInfo | undefined> {
        const map = await this.getCachedOrScan(projectPath);
        return map.get(name.toLowerCase())?.info;
    }

    async listFiles(skillPath: string): Promise<string[]> {
        return listSkillRelativeFiles(skillPath, { excludeSkillMd: false });
    }

    async resolveTurnSkills(
        prompt: string,
        projectPath?: string,
        opts: ResolveTurnSkillsOptions = {},
    ): Promise<ResolvedTurnSkills> {
        const catalog = await this.getCachedOrScan(projectPath);
        if (catalog.size === 0 || !prompt.trim()) {
            return { instructions: "", matchedSkills: [], truncated: false };
        }

        const requested: { name: string; explicit: boolean }[] = [];
        const seen = new Set<string>();
        const pushUnique = (rawName: string, explicit: boolean) => {
            const lower = rawName.toLowerCase();
            if (!seen.has(lower)) {
                seen.add(lower);
                requested.push({ name: lower, explicit });
            }
        };

        for (const match of prompt.matchAll(EXPLICIT_SKILL_TOKEN_RE)) {
            if (match[1]) pushUnique(match[1], true);
        }
        const leading = LEADING_SLASH_SKILL_RE.exec(prompt);
        if (leading?.[1] && leading[1].toLowerCase() !== "skill") {
            pushUnique(leading[1], false);
        }

        const eligible: ScannedSkillEntry[] = [];
        for (const req of requested) {
            const entry = catalog.get(req.name);
            if (!entry) continue;
            if (!req.explicit && entry.info.userInvocable === false) continue;
            if (opts.modelTriggered && entry.info.disableModelInvocation) continue;
            eligible.push(entry);
        }

        const matchedEntries = eligible.slice(0, MAX_TURN_SKILLS);
        if (matchedEntries.length === 0) {
            return { instructions: "", matchedSkills: [], truncated: false };
        }

        const blocks: string[] = [];
        const includedSkills: SkillInfo[] = [];
        let remainingBytes = MAX_TURN_SKILL_BYTES;
        let truncated = eligible.length > MAX_TURN_SKILLS;

        for (const entry of matchedEntries) {
            const separator = blocks.length > 0 ? "\n\n" : "";
            const header = `<skill name="${entry.info.name}" path="${entry.info.path}">\n`;
            const footer = "\n</skill>";
            const overhead =
                Buffer.byteLength(separator, "utf8") +
                Buffer.byteLength(header, "utf8") +
                Buffer.byteLength(footer, "utf8");

            if (remainingBytes <= overhead) {
                truncated = true;
                break;
            }

            const bodyRes = truncateUtf8Bytes(entry.body, remainingBytes - overhead);
            if (bodyRes.truncated) truncated = true;

            const block = `${header}${bodyRes.text}${footer}`;
            blocks.push(block);
            includedSkills.push(entry.info);
            remainingBytes -=
                Buffer.byteLength(separator, "utf8") + Buffer.byteLength(block, "utf8");
            if (bodyRes.truncated) break;
        }

        const skillsWithAllowedTools = includedSkills.filter(
            (skill) => skill.allowedTools !== undefined,
        );
        const allowedTools =
            skillsWithAllowedTools.length > 0
                ? Array.from(
                      new Set(skillsWithAllowedTools.flatMap((skill) => skill.allowedTools ?? [])),
                  )
                : undefined;

        return {
            instructions: blocks.join("\n\n"),
            ...(allowedTools !== undefined ? { allowedTools } : {}),
            matchedSkills: includedSkills,
            truncated,
        };
    }

    private async getCachedOrScan(projectPath?: string): Promise<Map<string, ScannedSkillEntry>> {
        const key = projectPath ? resolve(projectPath) : "";
        const cached = this.scanCache.get(key);
        if (cached && this.cacheTtlMs > 0 && Date.now() - cached.scannedAt < this.cacheTtlMs) {
            return cached.entries;
        }
        const entries = await this.scanRoots(projectPath);
        this.scanCache.set(key, { scannedAt: Date.now(), entries });
        return entries;
    }

    private async scanRoots(projectPath?: string): Promise<Map<string, ScannedSkillEntry>> {
        const roots: { dir: string; source: SkillInfo["source"] }[] = [];
        if (projectPath) {
            const resolvedProject = resolve(projectPath);
            roots.push(
                { dir: join(resolvedProject, ".devshell", "skills"), source: "project" },
                { dir: join(resolvedProject, ".agents", "skills"), source: "project" },
                { dir: join(resolvedProject, ".claude", "skills"), source: "project" },
            );
        }
        roots.push(
            { dir: managedSkillsRoot(this.homeDir), source: "user" },
            { dir: join(this.homeDir, ".agents", "skills"), source: "user" },
            { dir: join(this.homeDir, ".claude", "skills"), source: "user" },
        );
        for (const dir of this.builtinDirs) {
            roots.push({ dir, source: "builtin" });
        }

        const byName = new Map<string, ScannedSkillEntry>();
        for (const root of roots) {
            for (const entry of await this.scanDirectory(root.dir, root.source)) {
                const key = entry.info.name.toLowerCase();
                if (!byName.has(key)) byName.set(key, entry);
            }
        }
        return byName;
    }

    private async scanDirectory(
        rootDir: string,
        source: SkillInfo["source"],
    ): Promise<ScannedSkillEntry[]> {
        let dirEntries;
        try {
            dirEntries = await readdir(rootDir, { withFileTypes: true });
        } catch {
            return [];
        }

        const results: ScannedSkillEntry[] = [];
        for (const dirent of dirEntries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
            try {
                validateSkillName(dirent.name);
            } catch {
                continue;
            }

            const skillDir = join(rootDir, dirent.name);
            const skillMdPath = join(skillDir, "SKILL.md");
            try {
                const fileStat = await stat(skillMdPath);
                if (!fileStat.isFile() || fileStat.size > MAX_SKILL_READ_BYTES) continue;
                const markdown = await readFile(skillMdPath, "utf8");
                const base = parseSkillFrontmatter(markdown);
                const { ext, body } = parseFrontmatterAndBody(markdown);
                const candidateName = base.name?.trim() || dirent.name;
                validateSkillName(candidateName);

                results.push({
                    info: {
                        name: candidateName,
                        description: base.description,
                        path: skillDir,
                        source,
                        ...(ext.allowedTools !== undefined
                            ? { allowedTools: ext.allowedTools }
                            : {}),
                        ...(ext.userInvocable !== undefined
                            ? { userInvocable: ext.userInvocable }
                            : {}),
                        ...(ext.argumentHint !== undefined
                            ? { argumentHint: ext.argumentHint }
                            : {}),
                        ...(ext.tags !== undefined ? { tags: ext.tags } : {}),
                        ...(base.disableModelInvocation ? { disableModelInvocation: true } : {}),
                    },
                    body,
                });
            } catch {
                continue;
            }
        }
        return results;
    }
}
