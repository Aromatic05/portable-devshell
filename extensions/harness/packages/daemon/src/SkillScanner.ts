import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import type { SlashCommandDescriptor } from "@portable-devshell/harness-contracts";

export const MAX_SKILL_FILE_BYTES = 64 * 1024;
export const MAX_SKILL_SCAN_ENTRIES = 500;
export const MAX_SKILL_INJECT_BYTES = 16 * 1024;
export const MAX_SKILLS_PER_TURN = 3;

export type SkillScope = "repo" | "project" | "personal" | "system";

export interface SkillFrontmatter {
    readonly name?: string;
    readonly description?: string;
    readonly argumentHint?: string;
    readonly userInvocable: boolean;
}

export interface SkillScanRoot {
    readonly dir: string;
    readonly scope: SkillScope;
}

export interface SkillScannerOptions {
    readonly homeDir?: string;
    readonly cacheTtlMs?: number;
    readonly maxFileBytes?: number;
    readonly maxEntries?: number;
    readonly maxInjectBytes?: number;
    readonly maxSkillsPerTurn?: number;
}

export interface ExpandedSkillMatch {
    readonly skill: SlashCommandDescriptor;
    readonly content: string;
    readonly truncated: boolean;
}

export interface SkillExpansionResult {
    readonly expandedPrompt: string;
    readonly injectedBlock?: string;
    readonly matchedSkills: readonly ExpandedSkillMatch[];
}

function unquoteYamlString(raw: string): string {
    const trimmed = raw.trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
        return trimmed
            .slice(1, -1)
            .replace(/\\n/gu, "\n")
            .replace(/\\t/gu, "\t")
            .replace(/\\"/gu, '"')
            .replace(/\\\\/gu, "\\");
    }
    if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
        return trimmed.slice(1, -1).replace(/''/gu, "'");
    }
    return trimmed;
}

function parseYamlBoolean(raw: string): boolean | undefined {
    const normalized = unquoteYamlString(raw).trim().toLowerCase();
    if (normalized === "true" || normalized === "yes") return true;
    if (normalized === "false" || normalized === "no") return false;
    return undefined;
}

/**
 * Parses YAML frontmatter cleanly from a SKILL.md document.
 * Handles quoted strings, colons inside descriptions, folded/literal multi-line
 * blocks (`>`, `>-`, `|+`, `|`, etc.), and `user-invocable: false`.
 */
export function parseSkillFrontmatter(content: string): SkillFrontmatter {
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);
    if (!match) {
        return { userInvocable: true };
    }

    const lines = match[1]!.split(/\r?\n/u);
    const fields = new Map<string, string>();

    let i = 0;
    while (i < lines.length) {
        const line = lines[i]!;
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#")) {
            i += 1;
            continue;
        }

        // Ignore unexpected indented lines outside a block scalar
        if (/^\s/u.test(line)) {
            i += 1;
            continue;
        }

        const colonIdx = line.indexOf(":");
        if (colonIdx <= 0) {
            i += 1;
            continue;
        }

        const key = line.slice(0, colonIdx).trim().toLowerCase();
        const rawRest = line.slice(colonIdx + 1).trim();

        // Multi-line block scalar (`>`, `>-`, `>+`, `|`, `|-`, `|+`)
        if (/^[>|][+-]?$/u.test(rawRest)) {
            const isFolded = rawRest.startsWith(">");
            const blockLines: string[] = [];
            let baseIndent: number | undefined;
            i += 1;
            while (i < lines.length) {
                const nextLine = lines[i]!;
                if (nextLine.trim().length === 0) {
                    blockLines.push("");
                    i += 1;
                    continue;
                }
                const indentMatch = /^(\s+)/u.exec(nextLine);
                if (!indentMatch) {
                    break;
                }
                const indentLen = indentMatch[1]!.length;
                if (baseIndent === undefined) {
                    baseIndent = indentLen;
                }
                blockLines.push(nextLine.slice(Math.min(indentLen, baseIndent)));
                i += 1;
            }

            // Trim trailing empty lines for block chomping cleanliness
            while (blockLines.length > 0 && blockLines[blockLines.length - 1] === "") {
                blockLines.pop();
            }

            let joined: string;
            if (isFolded) {
                const paragraphs: string[] = [];
                let current: string[] = [];
                for (const bLine of blockLines) {
                    if (bLine === "") {
                        if (current.length > 0) {
                            paragraphs.push(current.join(" "));
                            current = [];
                        }
                    } else {
                        current.push(bLine.trim());
                    }
                }
                if (current.length > 0) {
                    paragraphs.push(current.join(" "));
                }
                joined = paragraphs.join("\n");
            } else {
                joined = blockLines.join("\n");
            }
            fields.set(key, joined.trim());
            continue;
        }

        fields.set(key, unquoteYamlString(rawRest));
        i += 1;
    }

    const name = fields.get("name")?.trim() || undefined;
    const description = fields.get("description")?.trim() || undefined;
    const argumentHint =
        fields.get("argument-hint")?.trim() || fields.get("argumenthint")?.trim() || undefined;

    const rawUserInvocable = fields.get("user-invocable") ?? fields.get("user_invocable");
    const parsedInvocable =
        rawUserInvocable !== undefined ? parseYamlBoolean(rawUserInvocable) : undefined;
    const userInvocable = parsedInvocable ?? true;

    return {
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(argumentHint !== undefined ? { argumentHint } : {}),
        userInvocable,
    };
}

function isPathInsideRoot(rootDir: string, candidatePath: string): boolean {
    const rel = relative(rootDir, candidatePath);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Extracts explicit `/skill:<skillName>`, `$<skillName>`, or `:<skillName>` tokens from prompt text,
 * supporting both ASCII and CJK punctuation boundaries while ignoring currency (`$100`, `$42.50`),
 * URLs (`https://...`, `file:///...`), and mid-identifier colons (`localhost:8080`, `foo:bar`, `a:hover`).
 */
export function extractSkillTokens(inputText: string): string[] {
    const tokens: string[] = [];
    const seen = new Set<string>();

    // Prefix boundary (zero-width lookbehind so adjacent tokens separated by a single char both match):
    // start of string, whitespace, ASCII opening/separating punctuation, CJK punctuation, or CJK ideographs/kana/hangul.
    // Followed by `/skill:`, `$`, or `:` and a skill identifier starting with an ASCII letter.
    const pattern =
        /(?<=^|[\s([{,"'，。、！？：；（）【】《》「」『』\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])(\/skill:|[$:])([A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*)(?=$|[\s.,;:!?)\]},"'，。、！？：；（）【】《》「」『』\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(inputText)) !== null) {
        const name = match[2]!;
        const afterIdx = match.index + match[0].length;
        // Double-check against URLs like `:foo//bar` or `:foo://bar`
        if (
            inputText.slice(afterIdx, afterIdx + 2) === "//" ||
            inputText.slice(afterIdx, afterIdx + 3) === "://"
        ) {
            continue;
        }
        const key = name.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            tokens.push(name);
        }
    }
    return tokens;
}

function truncateUtf8Bytes(
    text: string,
    maxBytes: number,
): { content: string; truncated: boolean } {
    const buf = Buffer.from(text, "utf8");
    if (buf.byteLength <= maxBytes) {
        return { content: text, truncated: false };
    }
    let end = maxBytes;
    // Walk back past any UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte char
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
        end -= 1;
    }
    return {
        content: `${buf.subarray(0, end).toString("utf8")}\n...[truncated]`,
        truncated: true,
    };
}

/**
 * Workspace-scoped skill scanner & prompt expander.
 *
 * Scans personal/system roots plus registered local project / active thread workspace
 * roots (NEVER `process.cwd()`). Enforces strict file-size and entry-count bounds.
 */
export class SkillScanner {
    readonly #homeDir: string;
    readonly #cacheTtlMs: number;
    readonly #maxFileBytes: number;
    readonly #maxEntries: number;
    readonly #maxInjectBytes: number;
    readonly #maxSkillsPerTurn: number;

    readonly #cache = new Map<string, { expiresAt: number; skills: SlashCommandDescriptor[] }>();

    constructor(options: SkillScannerOptions = {}) {
        this.#homeDir = options.homeDir ?? homedir();
        this.#cacheTtlMs = options.cacheTtlMs ?? 60_000;
        this.#maxFileBytes = options.maxFileBytes ?? MAX_SKILL_FILE_BYTES;
        this.#maxEntries = options.maxEntries ?? MAX_SKILL_SCAN_ENTRIES;
        this.#maxInjectBytes = options.maxInjectBytes ?? MAX_SKILL_INJECT_BYTES;
        this.#maxSkillsPerTurn = options.maxSkillsPerTurn ?? MAX_SKILLS_PER_TURN;
    }

    invalidateCache(): void {
        this.#cache.clear();
    }

    /**
     * Builds the ordered list of skill scan roots (workspace roots first for higher
     * precedence, followed by personal and system roots). NEVER uses `process.cwd()`.
     */
    buildScanRoots(workspaceRoots: readonly string[] = []): SkillScanRoot[] {
        const roots: SkillScanRoot[] = [];
        const seenDirs = new Set<string>();

        const addRoot = (dir: string, scope: SkillScope): void => {
            const normalized = resolve(dir);
            if (seenDirs.has(normalized)) return;
            seenDirs.add(normalized);
            roots.push({ dir: normalized, scope });
        };

        // Workspace / project roots take precedence over personal/system skills
        for (const wsRoot of workspaceRoots) {
            const trimmed = wsRoot.trim();
            if (trimmed.length === 0) continue;
            const resolvedWs = resolve(trimmed);
            addRoot(join(resolvedWs, ".agents", "skills"), "repo");
            addRoot(join(resolvedWs, ".agent", "skills"), "repo");
            addRoot(join(resolvedWs, ".claude", "skills"), "project");
            addRoot(join(resolvedWs, ".gemini", "skills"), "project");
        }

        // Personal roots
        addRoot(join(this.#homeDir, ".claude", "skills"), "personal");
        addRoot(join(this.#homeDir, ".codex", "skills"), "personal");
        addRoot(join(this.#homeDir, ".gemini", "config", "skills"), "personal");
        addRoot(join(this.#homeDir, ".gemini", "antigravity-cli", "skills"), "personal");

        // System root
        addRoot(join(this.#homeDir, ".devshell", "skills"), "system");

        return roots;
    }

    async scan(
        workspaceRoots: readonly string[] = [],
        forceRefresh = false,
    ): Promise<SlashCommandDescriptor[]> {
        const normalizedRoots = [
            ...new Set(
                workspaceRoots
                    .map((item) => item.trim())
                    .filter((item) => item.length > 0)
                    .map((item) => resolve(item)),
            ),
        ];
        const cacheKey = JSON.stringify(normalizedRoots);
        const now = Date.now();
        if (!forceRefresh && this.#cacheTtlMs > 0) {
            const cached = this.#cache.get(cacheKey);
            if (cached && now < cached.expiresAt) {
                return cached.skills;
            }
        }

        const scanRoots = this.buildScanRoots(normalizedRoots);
        const byName = new Map<string, SlashCommandDescriptor>();
        let scannedEntries = 0;

        for (const root of scanRoots) {
            if (scannedEntries >= this.#maxEntries) break;
            let realRoot: string;
            try {
                realRoot = await realpath(root.dir);
            } catch {
                continue;
            }
            let dirents;
            try {
                dirents = await readdir(root.dir, { withFileTypes: true });
            } catch {
                continue;
            }
            dirents.sort((a, b) => a.name.localeCompare(b.name));

            for (const entry of dirents) {
                if (scannedEntries >= this.#maxEntries) break;
                if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
                scannedEntries += 1;

                const skillDirPath = join(root.dir, entry.name);
                let dirRealPath: string;
                try {
                    const dirLstat = await lstat(skillDirPath);
                    if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
                        continue;
                    }
                    dirRealPath = await realpath(skillDirPath);
                } catch {
                    continue;
                }
                if (!isPathInsideRoot(realRoot, dirRealPath)) {
                    continue;
                }

                const skillPath = join(skillDirPath, "SKILL.md");
                let fileLstat;
                let realSkillPath: string;
                try {
                    fileLstat = await lstat(skillPath);
                    if (
                        fileLstat.isSymbolicLink() ||
                        !fileLstat.isFile() ||
                        fileLstat.size > this.#maxFileBytes
                    ) {
                        continue;
                    }
                    realSkillPath = await realpath(skillPath);
                } catch {
                    continue;
                }
                if (!isPathInsideRoot(realRoot, realSkillPath)) {
                    continue;
                }

                let rawContent: string;
                try {
                    rawContent = await readFile(realSkillPath, "utf8");
                } catch {
                    continue;
                }

                const meta = parseSkillFrontmatter(rawContent);
                if (!meta.userInvocable) {
                    continue;
                }

                const name = meta.name || entry.name;
                const dedupKey = name.toLowerCase();
                if (byName.has(dedupKey)) {
                    continue;
                }

                const description = meta.description || `Skill ${name}`;
                byName.set(dedupKey, {
                    name,
                    description,
                    source: "skill",
                    scope: root.scope,
                    skillPath,
                    ...(meta.argumentHint !== undefined ? { argumentHint: meta.argumentHint } : {}),
                });
            }
        }

        const skills = [...byName.values()];
        if (this.#cacheTtlMs > 0) {
            this.#cache.set(cacheKey, {
                expiresAt: Date.now() + this.#cacheTtlMs,
                skills,
            });
        }
        return skills;
    }

    /**
     * Detects explicit `$<skillName>` / `:<skillName>` tokens in `inputText`,
     * resolves them against skills discovered for `workspaceRoots`, reads each
     * matched SKILL.md (capped at 16KB per skill, max 3 skills per turn), and
     * builds a clearly delimited `[Activated Skill: <name>]` prompt prefix.
     */
    async expandSkillsForPrompt(
        inputText: string,
        workspaceRoots: readonly string[] = [],
    ): Promise<SkillExpansionResult> {
        const candidateTokens = extractSkillTokens(inputText);
        if (candidateTokens.length === 0) {
            return { expandedPrompt: inputText, matchedSkills: [] };
        }

        const discovered = await this.scan(workspaceRoots);
        if (discovered.length === 0) {
            return { expandedPrompt: inputText, matchedSkills: [] };
        }

        const exactMap = new Map<string, SlashCommandDescriptor>();
        const lowerMap = new Map<string, SlashCommandDescriptor>();
        for (const skill of discovered) {
            exactMap.set(skill.name, skill);
            lowerMap.set(skill.name.toLowerCase(), skill);
        }

        const matchedSkills: ExpandedSkillMatch[] = [];
        const usedPaths = new Set<string>();

        const allowedRealRoots: string[] = [];
        for (const root of this.buildScanRoots(workspaceRoots)) {
            const resolvedReal = await realpath(root.dir).catch(() => undefined);
            if (resolvedReal !== undefined) {
                allowedRealRoots.push(resolvedReal);
            }
        }

        for (const token of candidateTokens) {
            if (matchedSkills.length >= this.#maxSkillsPerTurn) {
                break;
            }
            const skill = exactMap.get(token) ?? lowerMap.get(token.toLowerCase());
            if (!skill?.skillPath || usedPaths.has(skill.skillPath)) {
                continue;
            }

            let fileLstat;
            let realSkillPath: string;
            try {
                fileLstat = await lstat(skill.skillPath);
                if (
                    fileLstat.isSymbolicLink() ||
                    !fileLstat.isFile() ||
                    fileLstat.size > this.#maxFileBytes
                ) {
                    continue;
                }
                realSkillPath = await realpath(skill.skillPath);
            } catch {
                continue;
            }
            if (!allowedRealRoots.some((root) => isPathInsideRoot(root, realSkillPath))) {
                continue;
            }

            let raw: string;
            try {
                raw = await readFile(realSkillPath, "utf8");
            } catch {
                continue;
            }

            usedPaths.add(skill.skillPath);
            const { content, truncated } = truncateUtf8Bytes(raw.trim(), this.#maxInjectBytes);
            matchedSkills.push({
                skill,
                content,
                truncated,
            });
        }

        if (matchedSkills.length === 0) {
            return { expandedPrompt: inputText, matchedSkills: [] };
        }

        const sections = matchedSkills.map((match) =>
            [
                `[Activated Skill: ${match.skill.name}]`,
                ...(match.skill.skillPath ? [`Source: ${match.skill.skillPath}`] : []),
                match.content,
                `[/Activated Skill: ${match.skill.name}]`,
            ].join("\n"),
        );

        const injectedBlock = sections.join("\n\n");
        const expandedPrompt = `${injectedBlock}\n\n${inputText}`;

        return {
            expandedPrompt,
            injectedBlock,
            matchedSkills,
        };
    }
}
