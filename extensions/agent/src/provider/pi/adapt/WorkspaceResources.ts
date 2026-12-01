import {
    createSyntheticSourceInfo,
    parseFrontmatter,
    stripFrontmatter,
    type InputEvent,
    type InputEventResult,
    type PromptTemplate,
    type Skill,
} from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "@portable-devshell/shared";

import type { DevshellPiTarget } from "./Target.js";

export interface DevshellPiContextFile {
    content: string;
    path: string;
}

export interface DevshellPiWorkspaceSkill {
    content: string;
    loadVia?: "control-catalog";
    resource: Skill;
}

export interface DevshellPiWorkspaceResources {
    contextFiles: DevshellPiContextFile[];
    prompts: PromptTemplate[];
    skills: DevshellPiWorkspaceSkill[];
}

export function expandDevshellPiPromptTemplate(
    prompt: PromptTemplate,
    argsString: string,
): string {
    return substitutePromptArgs(prompt.content, parsePromptArgs(argsString));
}

type DevshellPiToolCall = (
    toolName: string,
    input: JsonValue,
    operationId: string,
) => Promise<JsonValue>;

const PI_CONTEXT_FILE_NAMES = [
    "AGENTS.override.md",
    "AGENTS.md",
    "AGENTS.MD",
    "CLAUDE.md",
    "CLAUDE.MD",
] as const;

const PI_PROJECT_SKILLS = "./.pi/skills/";
const AGENTS_PROJECT_SKILLS = "./.agents/skills/";
const PI_PROJECT_PROMPTS = "./.pi/prompts/";
const PI_PROJECT_SKILLS_DIRECTORY = "./.pi/skills";
const AGENTS_PROJECT_SKILLS_DIRECTORY = "./.agents/skills";
const PI_PROJECT_PROMPTS_DIRECTORY = "./.pi/prompts";

export interface DevshellPiWorkspaceResourceOptions {
    readonly allowedExtensions?: readonly string[];
    readonly remoteAccess?: boolean;
}

export async function loadDevshellPiWorkspaceResources(
    target: DevshellPiTarget,
    toolNames: ReadonlySet<string>,
    callTool: DevshellPiToolCall,
    options?: DevshellPiWorkspaceResourceOptions,
): Promise<DevshellPiWorkspaceResources> {
    if (!toolNames.has("file_glob") || !toolNames.has("file_read")) {
        const contextFiles = await loadDevshellPiWorkspaceContext(
            target,
            toolNames,
            callTool,
        );
        return { contextFiles, prompts: [], skills: [] };
    }
    const [contextFiles, resourcePaths, managedSkills] = await Promise.all([
        loadDevshellPiWorkspaceContext(target, toolNames, callTool),
        projectResourcePaths(toolNames, callTool),
        loadDevshellManagedSkills(target, callTool, options),
    ]);
    const skills: DevshellPiWorkspaceSkill[] = [];
    const seenSkillNames = new Set<string>();
    const prompts: PromptTemplate[] = [];
    if (resourcePaths.length > 0) {
        const found = asRecord(
            await callTool(
                "file_glob",
                {
                    gitignore: true,
                    hidden: true,
                    patterns: resourcePaths,
                    type: "file",
                },
                "pi-resources-glob",
            ),
        );
        const paths = Array.isArray(found?.entries)
            ? found.entries.flatMap((value) => {
                  const entry = asRecord(value);
                  return entry?.type === "file" && typeof entry.path === "string"
                      ? [normalizeResourcePath(entry.path)]
                      : [];
              })
            : [];
        const agentSkillPaths = selectAgentProjectSkillPaths(paths);
        const piSkillPaths = selectProjectSkillPaths(paths);
        const skillPaths = [...agentSkillPaths, ...piSkillPaths];
        const promptPaths = [...new Set(paths.filter(isProjectPromptPath))].sort();
        let readIndex = 0;
        for (const path of skillPaths) {
            const content = await readCompleteTextFile(
                path,
                callTool,
                `pi-resource-read-${++readIndex}`,
            );
            const skill = toProjectSkill(target, path, content, options);
            if (skill !== undefined && !seenSkillNames.has(skill.resource.name)) {
                seenSkillNames.add(skill.resource.name);
                skills.push(skill);
            }
        }
        for (const path of promptPaths) {
            const content = await readCompleteTextFile(
                path,
                callTool,
                `pi-resource-read-${++readIndex}`,
            );
            const prompt = toProjectPrompt(target, path, content);
            if (prompt !== undefined) prompts.push(prompt);
        }
    }
    for (const skill of managedSkills) {
        if (seenSkillNames.has(skill.resource.name)) continue;
        seenSkillNames.add(skill.resource.name);
        skills.push(skill);
    }
    const controlCatalogSkills = await loadControlCatalogSkills(
        toolNames,
        callTool,
        seenSkillNames,
        options,
    );
    for (const skill of controlCatalogSkills) {
        if (seenSkillNames.has(skill.resource.name)) continue;
        seenSkillNames.add(skill.resource.name);
        skills.push(skill);
    }
    return { contextFiles, prompts, skills };
}

async function projectResourcePaths(
    toolNames: ReadonlySet<string>,
    callTool: DevshellPiToolCall,
): Promise<string[]> {
    const agentSkillPaths = ["./.agents/skills/*/SKILL.md"];
    const skillPaths = ["./.pi/skills/*.md", "./.pi/skills/**/SKILL.md"];
    const promptPaths = ["./.pi/prompts/*.md"];
    if (!toolNames.has("file_read"))
        return [...agentSkillPaths, ...skillPaths, ...promptPaths];

    const info = asRecord(
        await callTool(
            "file_read",
            {
                files: [
                    AGENTS_PROJECT_SKILLS_DIRECTORY,
                    PI_PROJECT_SKILLS_DIRECTORY,
                    PI_PROJECT_PROMPTS_DIRECTORY,
                ].map((path) => ({ path, view: "metadata" })),
            },
            "pi-resources-metadata",
        ),
    );
    const entries = Array.isArray(info?.files) ? info.files : [];
    const directories = new Set(
        entries.flatMap((value) => {
            const entry = asRecord(value);
            const metadata = asRecord(entry?.metadata);
            return typeof entry?.path === "string" &&
                metadata?.exists === true &&
                metadata.type === "directory"
                ? [entry.path]
                : [];
        }),
    );
    return [
        ...(directories.has(AGENTS_PROJECT_SKILLS_DIRECTORY)
            ? agentSkillPaths
            : []),
        ...(directories.has(PI_PROJECT_SKILLS_DIRECTORY) ? skillPaths : []),
        ...(directories.has(PI_PROJECT_PROMPTS_DIRECTORY) ? promptPaths : []),
    ];
}

async function loadDevshellManagedSkills(
    target: DevshellPiTarget,
    callTool: DevshellPiToolCall,
    options?: DevshellPiWorkspaceResourceOptions,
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

async function loadControlCatalogSkills(
    toolNames: ReadonlySet<string>,
    callTool: DevshellPiToolCall,
    seenSkillNames: ReadonlySet<string>,
    options?: DevshellPiWorkspaceResourceOptions,
): Promise<DevshellPiWorkspaceSkill[]> {
    if (!toolNames.has("code_eval")) return [];
    if (
        options?.allowedExtensions !== undefined &&
        !options.allowedExtensions.includes("skill")
    ) {
        return [];
    }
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
            await callTool(
                "code_eval",
                { source },
                "pi-control-skills-load",
            ),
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
            const skill = toControlCatalogSkill(entry.name, entry.content, options);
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

export function transformDevshellPiSkillInput(
    skills: readonly DevshellPiWorkspaceSkill[],
    event: InputEvent,
): InputEventResult | undefined {
    if (!event.text.startsWith("/skill:")) return undefined;
    const spaceIndex = event.text.indexOf(" ");
    const skillName =
        spaceIndex === -1
            ? event.text.slice(7)
            : event.text.slice(7, spaceIndex);
    const args =
        spaceIndex === -1 ? "" : event.text.slice(spaceIndex + 1).trim();
    const skill = skills.find(
        (candidate) => candidate.resource.name === skillName,
    );
    if (skill === undefined) return undefined;
    const body = stripFrontmatter(skill.content).trim();
    const resource = skill.resource;
    const block = [
        `<skill name="${resource.name}" location="${resource.filePath}">`,
        skill.loadVia === "control-catalog"
            ? `Load related files with \`devshell skill read ${resource.name} <path>\` (or \`devshell.skill.read({ name: "${resource.name}", path })\`).`
            : `References are relative to ${resource.baseDir}.`,
        "",
        body,
        "</skill>",
    ].join("\n");
    return {
        action: "transform",
        text: args.length === 0 ? block : `${block}\n\n${args}`,
    };
}

function parsePromptArgs(argsString: string): string[] {
    const args: string[] = [];
    let current = "";
    let quote: '"' | "'" | undefined;
    for (const character of argsString) {
        if (quote !== undefined) {
            if (character === quote) quote = undefined;
            else current += character;
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            continue;
        }
        if (/\s/u.test(character)) {
            if (current.length > 0) {
                args.push(current);
                current = "";
            }
            continue;
        }
        current += character;
    }
    if (current.length > 0) args.push(current);
    return args;
}

function substitutePromptArgs(
    content: string,
    args: readonly string[],
): string {
    const allArgs = args.join(" ");
    return content.replace(
        /\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/gu,
        (
            _match,
            defaultTarget,
            defaultValue,
            sliceStart,
            sliceLength,
            simple,
        ) => {
            if (defaultTarget !== undefined) {
                const value =
                    defaultTarget === "@" || defaultTarget === "ARGUMENTS"
                        ? allArgs
                        : args[Number.parseInt(defaultTarget, 10) - 1];
                return value ? value : defaultValue;
            }
            if (sliceStart !== undefined) {
                const start = Math.max(Number.parseInt(sliceStart, 10) - 1, 0);
                return sliceLength === undefined
                    ? args.slice(start).join(" ")
                    : args
                          .slice(
                              start,
                              start + Number.parseInt(sliceLength, 10),
                          )
                          .join(" ");
            }
            if (simple === "ARGUMENTS" || simple === "@") return allArgs;
            return args[Number.parseInt(simple, 10) - 1] ?? "";
        },
    );
}

export async function loadDevshellPiWorkspaceContext(
    target: DevshellPiTarget,
    toolNames: ReadonlySet<string>,
    callTool: DevshellPiToolCall,
): Promise<DevshellPiContextFile[]> {
    if (!toolNames.has("file_glob") || !toolNames.has("file_read")) return [];
    const found = asRecord(
        await callTool(
            "file_glob",
            {
                gitignore: false,
                hidden: true,
                maxDepth: 1,
                patterns: ["./AGENTS*", "./CLAUDE*"],
                type: "file",
            },
            "pi-context-glob",
        ),
    );
    const entries = Array.isArray(found?.entries) ? found.entries : [];
    const existing = new Map<string, string>();
    for (const value of entries) {
        const entry = asRecord(value);
        if (
            entry === undefined ||
            typeof entry.path !== "string" ||
            entry.type !== "file"
        )
            continue;
        const name = contextFileName(entry.path);
        if (name !== undefined && !existing.has(name))
            existing.set(name, entry.path);
    }
    const name = PI_CONTEXT_FILE_NAMES.find((candidate) =>
        existing.has(candidate),
    );
    if (name === undefined) return [];
    const path = existing.get(name)!;
    return [
        {
            content: await readCompleteTextFile(path, callTool),
            path: remoteContextPath(target, name),
        },
    ];
}

async function readCompleteTextFile(
    path: string,
    callTool: DevshellPiToolCall,
    operationPrefix = "pi-context-read",
): Promise<string> {
    const lines = new Map<number, string>();
    let selector: string | undefined;
    let page = 0;
    do {
        const result = asRecord(
            await callTool(
                "file_read",
                {
                    files: [
                        {
                            path,
                            view: "content",
                            ...(selector === undefined ? {} : { selector }),
                        },
                    ],
                },
                `${operationPrefix}-${++page}`,
            ),
        );
        const file = Array.isArray(result?.files)
            ? asRecord(result.files[0])
            : undefined;
        const content = typeof file?.content === "string" ? file.content : "";
        for (const line of content.split("\n")) {
            if (line.length === 0) continue;
            const match = /^(\d+):(.*)$/u.exec(line);
            if (match === null)
                throw new Error(
                    `file_read returned malformed context content for ${path}.`,
                );
            lines.set(Number(match[1]), match[2] ?? "");
        }
        const next =
            typeof file?.nextSelector === "string"
                ? file.nextSelector
                : undefined;
        selector =
            next !== undefined && /^\d+$/u.test(next) ? `${next}:raw` : next;
    } while (selector !== undefined);
    return [...lines.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, line]) => line)
        .join("\n")
        .replace(/^\uFEFF/u, "");
}

function normalizeResourcePath(path: string): string {
    const normalized = path.replaceAll("\\", "/");
    return normalized.startsWith("./")
        ? normalized
        : `./${normalized.replace(/^\/+/, "")}`;
}

function selectAgentProjectSkillPaths(paths: readonly string[]): string[] {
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

function selectProjectSkillPaths(paths: readonly string[]): string[] {
    const candidates = [
        ...new Set(
            paths.filter((path) => {
                if (
                    !path.startsWith(PI_PROJECT_SKILLS) ||
                    !path.endsWith(".md")
                )
                    return false;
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

function isProjectPromptPath(path: string): boolean {
    if (!path.startsWith(PI_PROJECT_PROMPTS) || !path.endsWith(".md"))
        return false;
    return !path.slice(PI_PROJECT_PROMPTS.length).includes("/");
}

function pathDepth(path: string): number {
    return path.split("/").length;
}

function toProjectSkill(
    target: DevshellPiTarget,
    path: string,
    content: string,
    options?: DevshellPiWorkspaceResourceOptions,
): DevshellPiWorkspaceSkill | undefined {
    const remoteFilePath = remoteProjectPath(target, path);
    return toDevshellSkill(remoteFilePath, "project", content, options);
}

function toManagedSkill(
    remoteFilePath: string,
    content: string,
    options?: DevshellPiWorkspaceResourceOptions,
): DevshellPiWorkspaceSkill | undefined {
    return toDevshellSkill(remoteFilePath, "user", content, options);
}

function toControlCatalogSkill(
    fallbackName: string,
    content: string,
    options?: DevshellPiWorkspaceResourceOptions,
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
    options?: DevshellPiWorkspaceResourceOptions,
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

function isSkillAllowedByPiPolicy(
    frontmatter: Record<string, unknown>,
    options?: DevshellPiWorkspaceResourceOptions,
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

function toProjectPrompt(
    target: DevshellPiTarget,
    path: string,
    content: string,
): PromptTemplate | undefined {
    try {
        const { body, frontmatter } =
            parseFrontmatter<Record<string, unknown>>(content);
        const remoteFilePath = remoteProjectPath(target, path);
        const baseDir = remoteDirname(remoteFilePath);
        const firstLine = body
            .split("\n")
            .find((line) => line.trim().length > 0);
        const frontmatterDescription =
            typeof frontmatter.description === "string"
                ? frontmatter.description
                : "";
        const description =
            frontmatterDescription.length > 0
                ? frontmatterDescription
                : firstLine === undefined
                  ? ""
                  : firstLine.length > 60
                    ? `${firstLine.slice(0, 60)}...`
                    : firstLine;
        const argumentHint =
            typeof frontmatter["argument-hint"] === "string"
                ? frontmatter["argument-hint"]
                : undefined;
        return {
            ...(argumentHint === undefined ? {} : { argumentHint }),
            content: body,
            description,
            filePath: remoteFilePath,
            name: resourceBasename(path).replace(/\.md$/u, ""),
            sourceInfo: createSyntheticSourceInfo(remoteFilePath, {
                baseDir,
                scope: "project",
                source: "local",
            }),
        };
    } catch {
        return undefined;
    }
}

function resourceBasename(path: string): string {
    const normalized = path.replaceAll("\\", "/");
    return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function remoteProjectPath(target: DevshellPiTarget, path: string): string {
    const separator = remoteSeparator(target.workspace);
    const relative = normalizeResourcePath(path)
        .slice(2)
        .replaceAll("/", separator);
    const workspace = target.workspace.replace(/[\\/]+$/u, "");
    return workspace.length === 0
        ? `${separator}${relative}`
        : `${workspace}${separator}${relative}`;
}

function remoteSeparator(workspace: string): "\\" | "/" {
    return workspace.includes("\\") && !workspace.includes("/") ? "\\" : "/";
}

function remoteDirname(path: string): string {
    const separator = remoteSeparator(path);
    const index = path.lastIndexOf(separator);
    return index <= 0
        ? path.slice(0, Math.max(index, 1))
        : path.slice(0, index);
}

function remoteBasename(path: string): string {
    const separator = remoteSeparator(path);
    return path.slice(path.lastIndexOf(separator) + 1);
}

function contextFileName(
    path: string,
): (typeof PI_CONTEXT_FILE_NAMES)[number] | undefined {
    const normalized = path.replaceAll("\\", "/");
    const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
    return PI_CONTEXT_FILE_NAMES.find((candidate) => candidate === basename);
}

function remoteContextPath(target: DevshellPiTarget, name: string): string {
    const separator = remoteSeparator(target.workspace);
    const workspace = target.workspace.replace(/[\\/]+$/u, "");
    return `${target.instance}:${workspace}${separator}${name}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}
