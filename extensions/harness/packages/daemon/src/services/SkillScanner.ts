import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { SlashCommandDescriptor } from "@portable-devshell/harness-contracts";
import { compactObj, isPathWithinRoot } from "@portable-devshell/harness-driver-core";
import { parse as parseYaml } from "yaml";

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
    readonly tags?: readonly string[];
    readonly allowedTools?: readonly string[];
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
const UNQUOTED_COLON_SCALAR_RE = /^([A-Za-z0-9_-]+):[ \t]+([^"'|>[{#\s].*:[ \t]+.*)$/u;

function parseFrontmatterObject(yamlBlock: string): Record<string, unknown> | undefined {
    const tryParse = (src: string): unknown => parseYaml(src);
    let parsed: unknown;
    try {
        parsed = tryParse(yamlBlock);
    } catch {
        const sanitized = yamlBlock
            .split(/\r?\n/u)
            .map((line) => {
                const m = UNQUOTED_COLON_SCALAR_RE.exec(line);
                return m ? `${m[1]}: ${JSON.stringify(m[2]!.trim())}` : line;
            })
            .join("\n");
        if (sanitized === yamlBlock) return undefined;
        try {
            parsed = tryParse(sanitized);
        } catch {
            return undefined;
        }
    }
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed || undefined;
}

function asStringArray(value: unknown): readonly string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const items = value
        .map((item) =>
            typeof item === "string" || typeof item === "number" ? String(item).trim() : "",
        )
        .filter(Boolean);
    return items.length ? items : undefined;
}

function parseUserInvocable(value: unknown): boolean {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
        const norm = value.trim().toLowerCase();
        return norm !== "false" && norm !== "no";
    }
    return true;
}

export function parseSkillFrontmatter(content: string): SkillFrontmatter {
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);
    if (!match) return { userInvocable: true };
    const parsed = parseFrontmatterObject(match[1]!);
    if (!parsed) return { userInvocable: true };
    const fields = new Map<string, unknown>();
    for (const [key, value] of Object.entries(parsed)) {
        fields.set(key.trim().toLowerCase(), value);
    }
    return {
        userInvocable: parseUserInvocable(
            fields.get("user-invocable") ?? fields.get("user_invocable"),
        ),
        ...compactObj({
            name: asNonEmptyString(fields.get("name")),
            description: asNonEmptyString(fields.get("description")),
            argumentHint:
                asNonEmptyString(fields.get("argument-hint")) ??
                asNonEmptyString(fields.get("argument_hint")) ??
                asNonEmptyString(fields.get("argumenthint")),
            tags: asStringArray(fields.get("tags")),
            allowedTools: asStringArray(
                fields.get("allowed-tools") ??
                    fields.get("allowed_tools") ??
                    fields.get("allowedtools"),
            ),
        }),
    };
}
const SKILL_TOKEN_RE =
    /(?<=^|[\s([{,"'，。、！？：；（）【】《》「」『』\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])(\/skill:|[$:])([A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*)(?=$|[\s.,;:!?)\]},"'，。、！？：；（）【】《》「」『』\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu;
export function extractSkillTokens(inputText: string): string[] {
    const tokens: string[] = [];
    const seen = new Set<string>();
    for (const m of inputText.matchAll(SKILL_TOKEN_RE)) {
        const after = inputText.slice(
            (m.index ?? 0) + m[0].length,
            (m.index ?? 0) + m[0].length + 3,
        );
        if (after.startsWith("//") || after.startsWith("://")) continue;
        const name = m[2]!;
        if (!seen.has(name.toLowerCase())) {
            seen.add(name.toLowerCase());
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
    if (buf.byteLength <= maxBytes) return { content: text, truncated: false };
    let end = maxBytes;
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
    return { content: `${buf.subarray(0, end).toString("utf8")}\n...[truncated]`, truncated: true };
}
async function readSafeSkillFile(
    skillPath: string,
    allowedRealRoots: readonly string[],
    maxBytes: number,
): Promise<string | undefined> {
    try {
        const st = await lstat(skillPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return undefined;
        const real = await realpath(skillPath);
        return allowedRealRoots.some((root) => isPathWithinRoot(root, real))
            ? await readFile(real, "utf8")
            : undefined;
    } catch {
        return undefined;
    }
}
export class SkillScanner {
    readonly #homeDir: string;
    readonly #cacheTtlMs: number;
    readonly #maxFileBytes: number;
    readonly #maxEntries: number;
    readonly #maxInjectBytes: number;
    readonly #maxSkillsPerTurn: number;
    readonly #cache = new Map<string, { expiresAt: number; skills: SlashCommandDescriptor[] }>();
    readonly #inFlight = new Map<string, Promise<SlashCommandDescriptor[]>>();
    constructor(options: SkillScannerOptions = {}) {
        this.#homeDir = options.homeDir ?? homedir();
        this.#cacheTtlMs = options.cacheTtlMs ?? 60_000;
        this.#maxFileBytes = options.maxFileBytes ?? MAX_SKILL_FILE_BYTES;
        this.#maxEntries = options.maxEntries ?? MAX_SKILL_SCAN_ENTRIES;
        this.#maxInjectBytes = options.maxInjectBytes ?? MAX_SKILL_INJECT_BYTES;
        this.#maxSkillsPerTurn = options.maxSkillsPerTurn ?? MAX_SKILLS_PER_TURN;
    }
    invalidateCache = (): void => {
        this.#cache.clear();
    };
    #normalizeRoots(workspaceRoots: readonly string[] = []): {
        readonly normRoots: string[];
        readonly key: string;
    } {
        const normRoots = [
            ...new Set(
                workspaceRoots
                    .map((s) => s.trim())
                    .filter(Boolean)
                    .map((s) => resolve(s)),
            ),
        ];
        return { normRoots, key: JSON.stringify(normRoots) };
    }
    getCached(
        workspaceRoots: readonly string[] = [],
    ): { readonly skills: SlashCommandDescriptor[]; readonly fresh: boolean } | undefined {
        if (this.#cacheTtlMs <= 0) return undefined;
        const { key } = this.#normalizeRoots(workspaceRoots);
        const cached = this.#cache.get(key);
        return cached ? { skills: cached.skills, fresh: Date.now() < cached.expiresAt } : undefined;
    }
    buildScanRoots(workspaceRoots: readonly string[] = []): SkillScanRoot[] {
        const roots: SkillScanRoot[] = [];
        const seen = new Set<string>();
        const add = (dir: string, scope: SkillScope): void => {
            const norm = resolve(dir);
            if (!seen.has(norm)) {
                seen.add(norm);
                roots.push({ dir: norm, scope });
            }
        };
        for (const ws of workspaceRoots) {
            const t = ws.trim();
            if (!t) continue;
            const r = resolve(t);
            for (const [parts, scope] of [
                [".agents", "repo"],
                [".agent", "repo"],
                [".claude", "project"],
                [".gemini", "project"],
            ] as const)
                add(join(r, parts, "skills"), scope);
        }
        for (const [parts, scope] of [
            [".claude/skills", "personal"],
            [".codex/skills", "personal"],
            [".gemini/config/skills", "personal"],
            [".gemini/antigravity-cli/skills", "personal"],
            [".devshell/skills", "system"],
        ] as const) {
            add(join(this.#homeDir, ...parts.split("/")), scope);
        }
        return roots;
    }
    async scan(
        workspaceRoots: readonly string[] = [],
        forceRefresh = false,
    ): Promise<SlashCommandDescriptor[]> {
        const { normRoots, key } = this.#normalizeRoots(workspaceRoots);
        const cached = !forceRefresh && this.#cacheTtlMs > 0 ? this.#cache.get(key) : undefined;
        if (cached && Date.now() < cached.expiresAt) return cached.skills;
        const existing = !forceRefresh ? this.#inFlight.get(key) : undefined;
        if (existing) return existing;
        const run = (async (): Promise<SlashCommandDescriptor[]> => {
            const byName = new Map<string, SlashCommandDescriptor>();
            let scanned = 0;
            for (const root of this.buildScanRoots(normRoots)) {
                if (scanned >= this.#maxEntries) break;
                const realRoot = await realpath(root.dir).catch(() => undefined);
                const dirents = realRoot
                    ? await readdir(root.dir, { withFileTypes: true }).catch(() => undefined)
                    : undefined;
                if (!realRoot || !dirents) continue;
                for (const entry of dirents.sort((a, b) => a.name.localeCompare(b.name))) {
                    if (scanned >= this.#maxEntries) break;
                    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
                    scanned += 1;
                    const dirPath = join(root.dir, entry.name);
                    const okDir = await lstat(dirPath)
                        .then(
                            async (st) =>
                                !st.isSymbolicLink() &&
                                st.isDirectory() &&
                                isPathWithinRoot(realRoot, await realpath(dirPath)),
                        )
                        .catch(() => false);
                    if (!okDir) continue;
                    const skillPath = join(dirPath, "SKILL.md");
                    const raw = await readSafeSkillFile(skillPath, [realRoot], this.#maxFileBytes);
                    if (raw === undefined) continue;
                    const meta = parseSkillFrontmatter(raw);
                    if (!meta.userInvocable) continue;
                    const name = meta.name || entry.name;
                    if (!byName.has(name.toLowerCase())) {
                        byName.set(name.toLowerCase(), {
                            name,
                            description: meta.description || `Skill ${name}`,
                            source: "skill",
                            scope: root.scope,
                            skillPath,
                            ...compactObj({ argumentHint: meta.argumentHint }),
                        });
                    }
                }
            }
            const skills = [...byName.values()];
            if (this.#cacheTtlMs > 0)
                this.#cache.set(key, { expiresAt: Date.now() + this.#cacheTtlMs, skills });
            return skills;
        })().finally(() => {
            if (this.#inFlight.get(key) === run) this.#inFlight.delete(key);
        });
        this.#inFlight.set(key, run);
        return run;
    }
    async expandSkillsForPrompt(
        inputText: string,
        workspaceRoots: readonly string[] = [],
    ): Promise<SkillExpansionResult> {
        const tokens = extractSkillTokens(inputText);
        if (!tokens.length) return { expandedPrompt: inputText, matchedSkills: [] };
        const discovered = await this.scan(workspaceRoots);
        if (!discovered.length) return { expandedPrompt: inputText, matchedSkills: [] };
        const exact = new Map(discovered.map((s) => [s.name, s]));
        const lower = new Map(discovered.map((s) => [s.name.toLowerCase(), s]));
        const allowedRealRoots = (
            await Promise.all(
                this.buildScanRoots(workspaceRoots).map((r) =>
                    realpath(r.dir).catch(() => undefined),
                ),
            )
        ).filter((r): r is string => r !== undefined);
        const matchedSkills: ExpandedSkillMatch[] = [];
        const used = new Set<string>();
        for (const token of tokens) {
            if (matchedSkills.length >= this.#maxSkillsPerTurn) break;
            const skill = exact.get(token) ?? lower.get(token.toLowerCase());
            if (!skill?.skillPath || used.has(skill.skillPath)) continue;
            const raw = await readSafeSkillFile(
                skill.skillPath,
                allowedRealRoots,
                this.#maxFileBytes,
            );
            if (raw === undefined) continue;
            used.add(skill.skillPath);
            matchedSkills.push({ skill, ...truncateUtf8Bytes(raw.trim(), this.#maxInjectBytes) });
        }
        if (!matchedSkills.length) return { expandedPrompt: inputText, matchedSkills: [] };
        const injectedBlock = matchedSkills
            .map((m) =>
                [
                    `[Activated Skill: ${m.skill.name}]`,
                    ...(m.skill.skillPath ? [`Source: ${m.skill.skillPath}`] : []),
                    m.content,
                    `[/Activated Skill: ${m.skill.name}]`,
                ].join("\n"),
            )
            .join("\n\n");
        return { expandedPrompt: `${injectedBlock}\n\n${inputText}`, injectedBlock, matchedSkills };
    }
}
