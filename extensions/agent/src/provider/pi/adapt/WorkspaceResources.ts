import type { PromptTemplate } from "@earendil-works/pi-coding-agent";

import {
    PI_PROJECT_PROMPTS_DIRECTORY,
    expandDevshellPiPromptTemplate,
    isProjectPromptPath,
    toProjectPrompt,
    transformDevshellPiSkillInput,
} from "./PromptTemplates.js";
import {
    asRecord,
    normalizeResourcePath,
    readCompleteTextFile,
    remoteContextPath,
    type DevshellPiToolCall,
} from "./RemoteFileReader.js";
import {
    AGENTS_PROJECT_SKILLS_DIRECTORY,
    PI_PROJECT_SKILLS_DIRECTORY,
    loadControlCatalogSkills,
    loadDevshellManagedSkills,
    selectAgentProjectSkillPaths,
    selectProjectSkillPaths,
    toProjectSkill,
    type DevshellPiControlSkillEntry,
    type DevshellPiControlSkillProvider,
    type DevshellPiLoadedControlSkill,
    type DevshellPiSkillPolicyOptions,
    type DevshellPiWorkspaceSkill,
} from "./SkillDiscovery.js";
import type { DevshellPiTarget } from "./Target.js";

export {
    expandDevshellPiPromptTemplate,
    transformDevshellPiSkillInput,
    type DevshellPiControlSkillEntry,
    type DevshellPiControlSkillProvider,
    type DevshellPiLoadedControlSkill,
    type DevshellPiWorkspaceSkill,
};

export interface DevshellPiContextFile {
    content: string;
    path: string;
}

export interface DevshellPiWorkspaceResources {
    contextFiles: DevshellPiContextFile[];
    prompts: PromptTemplate[];
    skills: DevshellPiWorkspaceSkill[];
}

export type DevshellPiWorkspaceResourceOptions = DevshellPiSkillPolicyOptions;

const PI_CONTEXT_FILE_NAMES = [
    "AGENTS.override.md",
    "AGENTS.md",
    "AGENTS.MD",
    "CLAUDE.md",
    "CLAUDE.MD",
] as const;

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
                  return entry?.type === "file" &&
                      typeof entry.path === "string"
                      ? [normalizeResourcePath(entry.path)]
                      : [];
              })
            : [];
        const agentSkillPaths = selectAgentProjectSkillPaths(paths);
        const piSkillPaths = selectProjectSkillPaths(paths);
        const skillPaths = [...agentSkillPaths, ...piSkillPaths];
        const promptPaths = [
            ...new Set(paths.filter(isProjectPromptPath)),
        ].sort();
        const skillContents = await mapWithConcurrency(
            skillPaths,
            RESOURCE_READ_CONCURRENCY,
            (path, index) =>
                readCompleteTextFile(
                    path,
                    callTool,
                    `pi-resource-read-${index + 1}`,
                ),
        );
        for (let index = 0; index < skillPaths.length; index += 1) {
            const path = skillPaths[index]!;
            const content = skillContents[index]!;
            const skill = toProjectSkill(target, path, content, options);
            if (
                skill !== undefined &&
                !seenSkillNames.has(skill.resource.name)
            ) {
                seenSkillNames.add(skill.resource.name);
                skills.push(skill);
            }
        }
        const promptContents = await mapWithConcurrency(
            promptPaths,
            RESOURCE_READ_CONCURRENCY,
            (path, index) =>
                readCompleteTextFile(
                    path,
                    callTool,
                    `pi-resource-read-${skillPaths.length + index + 1}`,
                ),
        );
        for (let index = 0; index < promptPaths.length; index += 1) {
            const path = promptPaths[index]!;
            const content = promptContents[index]!;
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
        ) {
            continue;
        }
        const name = contextFileName(entry.path);
        if (name !== undefined && !existing.has(name)) {
            existing.set(name, entry.path);
        }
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

async function projectResourcePaths(
    toolNames: ReadonlySet<string>,
    callTool: DevshellPiToolCall,
): Promise<string[]> {
    const agentSkillPaths = ["./.agents/skills/*/SKILL.md"];
    const skillPaths = ["./.pi/skills/*.md", "./.pi/skills/**/SKILL.md"];
    const promptPaths = ["./.pi/prompts/*.md"];
    if (!toolNames.has("file_read")) {
        return [...agentSkillPaths, ...skillPaths, ...promptPaths];
    }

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

function contextFileName(
    path: string,
): (typeof PI_CONTEXT_FILE_NAMES)[number] | undefined {
    const normalized = path.replaceAll("\\", "/");
    const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
    return PI_CONTEXT_FILE_NAMES.find((candidate) => candidate === basename);
}

const RESOURCE_READ_CONCURRENCY = 6;

async function mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    const results = new Array<R>(items.length);
    let nextIndex = 0;
    const workerCount = Math.min(Math.max(1, concurrency), items.length);
    await Promise.all(
        Array.from({ length: workerCount }, async () => {
            while (nextIndex < items.length) {
                const current = nextIndex++;
                results[current] = await worker(items[current]!, current);
            }
        }),
    );
    return results;
}
