import {
    createSyntheticSourceInfo,
    parseFrontmatter,
    type Skill,
} from "@earendil-works/pi-coding-agent";

import {
    asRecord,
    readCompleteTextFile,
    remoteBasename,
    remoteDirname,
    remoteProjectPath,
    remoteSeparator,
    type DevshellPiToolCall,
} from "./RemoteFileReader.js";
import type { DevshellPiTarget } from "./Target.js";

export interface DevshellPiWorkspaceSkill {
    content: string;
    loadVia?: "control-catalog";
    resource: Skill;
}

export interface DevshellPiControlSkillEntry {
    readonly name: string;
    readonly source?: string;
}

export interface DevshellPiLoadedControlSkill {
    readonly content: string;
    readonly name: string;
}

export interface DevshellPiControlSkillProvider {
    listControlSkills?(): Promise<readonly DevshellPiControlSkillEntry[]>;
    loadControlSkill?(
        name: string,
    ): Promise<DevshellPiLoadedControlSkill | undefined>;
}

export interface DevshellPiSkillPolicyOptions {
    readonly allowedExtensions?: readonly string[];
    readonly controlSkills?: DevshellPiControlSkillProvider;
    readonly remoteAccess?: boolean;
}

export const PI_PROJECT_SKILLS = "./.pi/skills/";
export const AGENTS_PROJECT_SKILLS = "./.agents/skills/";
export const PI_PROJECT_SKILLS_DIRECTORY = "./.pi/skills";
export const AGENTS_PROJECT_SKILLS_DIRECTORY = "./.agents/skills";

export function selectAgentProjectSkillPaths(
    paths: readonly string[],
): string[] {
    return [
        ...new Set(
            paths.filter((path) => {
                if (
                    !path.startsWith(AGENTS_PROJECT_SKILLS) ||
                    !path.endsWith("/SKILL.md")
                ) {
                    return false;
                }
                const relative = path.slice(AGENTS_PROJECT_SKILLS.length);
                const parts = relative.split("/");
                return (
                    parts.length === 2 &&
                    parts[0]!.length > 0 &&
                    !parts[0]!.startsWith(".") &&
                    parts[1] === "SKILL.md"
                );
            }),
        ),
    ].sort();
}

export function selectProjectSkillPaths(paths: readonly string[]): string[] {
    const candidates = [
        ...new Set(
            paths.filter((path) => {
                if (
                    !path.startsWith(PI_PROJECT_SKILLS) ||
                    !path.endsWith(".md")
                ) {
                    return false;
                }
                const relative = path.slice(PI_PROJECT_SKILLS.length);
                const parts = relative.split("/");
                if (
                    parts.some(
                        (part, index) =>
                            index < parts.length - 1 &&
                            (part.startsWith(".") || part === "node_modules"),
                    )
                ) {
                    return false;
                }
                return parts.length === 1 || parts.at(-1) === "SKILL.md";
            }),
        ),
    ];
    const rootSkill = `${PI_PROJECT_SKILLS}SKILL.md`;
    if (candidates.includes(rootSkill)) return [rootSkill];

    const direct = candidates.filter(
        (path) => !path.slice(PI_PROJECT_SKILLS.length).includes("/"),
    );
    const nested = candidates
        .filter(
            (path) =>
                path.slice(PI_PROJECT_SKILLS.length).includes("/") &&
                path.endsWith("/SKILL.md"),
        )
        .sort(
            (left, right) =>
                pathDepth(left) - pathDepth(right) || left.localeCompare(right),
        );
    const selected = [...direct.sort()];
    const roots: string[] = [];
    for (const path of nested) {
        const directory = path.slice(0, -"/SKILL.md".length);
        if (roots.some((root) => directory.startsWith(`${root}/`))) continue;
        roots.push(directory);
        selected.push(path);
    }
    return selected;
}

export function toProjectSkill(
    target: DevshellPiTarget,
    path: string,
    content: string,
    options?: DevshellPiSkillPolicyOptions,
): DevshellPiWorkspaceSkill | undefined {
    const remoteFilePath = remoteProjectPath(target, path);
    return toDevshellSkill(remoteFilePath, "project", content, options);
}

export async function loadDevshellManagedSkills(
    target: DevshellPiTarget,
    callTool: DevshellPiToolCall,
    options?: DevshellPiSkillPolicyOptions,
): Promise<DevshellPiWorkspaceSkill[]> {
    const home = target.homeDirectory?.trim();
    if (home === undefined || home.length === 0) return [];
    const separator = remoteSeparator(home);
    const trimmedHome = home.replace(/[\\/]+$/u, "");
    const skillsDir = `${trimmedHome}${separator}.devshell${separator}skills`;
    try {
        const meta = asRecord(
            await callTool(
                "file_read",
                { files: [{ path: skillsDir, view: "metadata" }] },
                "pi-managed-skills-metadata",
            ),
        );
        const first = Array.isArray(meta?.files)
            ? asRecord(meta.files[0])
            : undefined;
        const metadata = asRecord(first?.metadata);
        if (metadata?.exists !== true || metadata.type !== "directory") {
            return [];
        }
        const globPattern = `${skillsDir.replaceAll("\\", "/")}/*/SKILL.md`;
        const found = asRecord(
            await callTool(
                "file_glob",
                {
                    gitignore: false,
                    hidden: true,
                    patterns: [globPattern],
                    type: "file",
                },
                "pi-managed-skills-glob",
            ),
        );
        const entries = Array.isArray(found?.entries) ? found.entries : [];
        const skillPaths = entries
            .flatMap((value) => {
                const entry = asRecord(value);
                return entry?.type === "file" &&
                    typeof entry.path === "string" &&
                    /[\\/]SKILL\.md$/u.test(entry.path)
                    ? [entry.path]
                    : [];
            })
            .sort();
        const skills: DevshellPiWorkspaceSkill[] = [];
        let readIndex = 0;
        for (const absolutePath of skillPaths) {
            const content = await readCompleteTextFile(
                absolutePath,
                callTool,
                `pi-managed-skill-read-${++readIndex}`,
            );
            const skill = toManagedSkill(absolutePath, content, options);
            if (skill !== undefined) skills.push(skill);
        }
        return skills;
    } catch {
        // Managed skills under ~/.devshell/skills are optional when AbsoluteRead is restricted.
        return [];
    }
}

export async function loadControlCatalogSkills(
    toolNames: ReadonlySet<string>,
    callTool: DevshellPiToolCall,
    seenSkillNames: ReadonlySet<string>,
    options?: DevshellPiSkillPolicyOptions,
): Promise<DevshellPiWorkspaceSkill[]> {
    if (
        options?.allowedExtensions !== undefined &&
        !options.allowedExtensions.includes("skill")
    ) {
        return [];
    }
    const provider = options?.controlSkills;
    if (
        provider?.listControlSkills !== undefined &&
        provider?.loadControlSkill !== undefined
    ) {
        return await loadControlSkillsViaProvider(
            provider.listControlSkills,
            provider.loadControlSkill,
            seenSkillNames,
            options,
        );
    }
    return await loadControlSkillsViaCodeEval(
        toolNames,
        callTool,
        seenSkillNames,
        options,
    );
}

async function loadControlSkillsViaProvider(
    listControlSkills: () => Promise<readonly DevshellPiControlSkillEntry[]>,
    loadControlSkill: (
        name: string,
    ) => Promise<DevshellPiLoadedControlSkill | undefined>,
    seenSkillNames: ReadonlySet<string>,
    options?: DevshellPiSkillPolicyOptions,
): Promise<DevshellPiWorkspaceSkill[]> {
    try {
        const listed = await listControlSkills();
        const missing = listed.filter(
            (entry) =>
                entry.name.length > 0 &&
                entry.source !== "project" &&
                !seenSkillNames.has(entry.name),
        );
        const loaded = await Promise.all(
            missing.map(async (entry) => {
                try {
                    return await loadControlSkill(entry.name);
                } catch {
                    return undefined;
                }
            }),
        );
        const skills: DevshellPiWorkspaceSkill[] = [];
        for (const item of loaded) {
            if (
                item === undefined ||
                item.name.length === 0 ||
                typeof item.content !== "string"
            ) {
                continue;
            }
            const skill = toControlCatalogSkill(
                item.name,
                item.content,
                options,
            );
            if (skill !== undefined) skills.push(skill);
        }
        return skills.sort((left, right) =>
            left.resource.name.localeCompare(right.resource.name),
        );
    } catch {
        // Control skill provider is best-effort when skill extension is unavailable.
        return [];
    }
}

async function loadControlSkillsViaCodeEval(
    toolNames: ReadonlySet<string>,
    callTool: DevshellPiToolCall,
    seenSkillNames: ReadonlySet<string>,
    options?: DevshellPiSkillPolicyOptions,
): Promise<DevshellPiWorkspaceSkill[]> {
    if (!toolNames.has("code_eval")) return [];
    const source = [
        `const existing = new Set(${JSON.stringify([...seenSkillNames])});`,
        "const listed = await devshell.skill.list();",
        'const missing = (listed?.skills ?? []).filter((s) => s && s.source !== "project" && !existing.has(s.name));',
        "const loaded = await Promise.all(missing.map(async (s) => {",
        "  try { return await devshell.skill.load({ name: s.name }); } catch { return null; }",
        "}));",
        "return loaded.filter(Boolean);",
    ].join("\n");
    try {
        const raw = asRecord(
            await callTool("code_eval", { source }, "pi-control-skills-load"),
        );
        const value = raw?.value;
        if (!Array.isArray(value)) return [];
        const skills: DevshellPiWorkspaceSkill[] = [];
        for (const item of value) {
            const entry = asRecord(item);
            if (
                entry === undefined ||
                typeof entry.name !== "string" ||
                entry.name.length === 0 ||
                typeof entry.content !== "string"
            ) {
                continue;
            }
            const skill = toControlCatalogSkill(
                entry.name,
                entry.content,
                options,
            );
            if (skill !== undefined) skills.push(skill);
        }
        return skills.sort((left, right) =>
            left.resource.name.localeCompare(right.resource.name),
        );
    } catch {
        // Control catalog fallback is best-effort when skill/code_eval is unavailable.
        return [];
    }
}

function toManagedSkill(
    remoteFilePath: string,
    content: string,
    options?: DevshellPiSkillPolicyOptions,
): DevshellPiWorkspaceSkill | undefined {
    return toDevshellSkill(remoteFilePath, "user", content, options);
}

function toControlCatalogSkill(
    fallbackName: string,
    content: string,
    options?: DevshellPiSkillPolicyOptions,
): DevshellPiWorkspaceSkill | undefined {
    const virtualPath = `devshell-skill://${fallbackName}/SKILL.md`;
    const skill = toDevshellSkill(virtualPath, "user", content, options);
    if (skill === undefined) return undefined;
    return {
        ...skill,
        loadVia: "control-catalog",
    };
}

function toDevshellSkill(
    remoteFilePath: string,
    scope: "project" | "user",
    content: string,
    options?: DevshellPiSkillPolicyOptions,
): DevshellPiWorkspaceSkill | undefined {
    try {
        const { frontmatter } =
            parseFrontmatter<Record<string, unknown>>(content);
        if (!isSkillAllowedByPiPolicy(frontmatter, options)) return undefined;
        const description =
            typeof frontmatter.description === "string"
                ? frontmatter.description
                : "";
        if (description.trim().length === 0) return undefined;
        const baseDir = remoteDirname(remoteFilePath);
        const name =
            typeof frontmatter.name === "string" && frontmatter.name.length > 0
                ? frontmatter.name
                : remoteBasename(baseDir);
        const resource: Skill = {
            baseDir,
            description,
            disableModelInvocation:
                frontmatter["disable-model-invocation"] === true,
            filePath: remoteFilePath,
            name,
            sourceInfo: createSyntheticSourceInfo(remoteFilePath, {
                baseDir,
                scope,
                source: "local",
            }),
        };
        return { content, resource };
    } catch {
        return undefined;
    }
}

export function isSkillAllowedByPiPolicy(
    frontmatter: Record<string, unknown>,
    options?: DevshellPiSkillPolicyOptions,
): boolean {
    if (options === undefined) return true;
    const metadata = asRecord(frontmatter.metadata);
    const requires =
        typeof metadata?.["devshell-requires"] === "string"
            ? metadata["devshell-requires"]
            : undefined;
    if (requires === "remote" && options.remoteAccess === false) {
        return false;
    }
    const extensionId =
        typeof metadata?.["devshell-extension"] === "string"
            ? metadata["devshell-extension"]
            : undefined;
    if (
        extensionId !== undefined &&
        options.allowedExtensions !== undefined &&
        !options.allowedExtensions.includes(extensionId)
    ) {
        return false;
    }
    return true;
}

function pathDepth(path: string): number {
    return path.split("/").length;
}
