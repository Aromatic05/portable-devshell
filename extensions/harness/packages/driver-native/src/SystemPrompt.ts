import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type {
    ProjectAttachedEnvironment,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import type { DriverToolDescriptor } from "@portable-devshell/harness-driver-core";

export const DEFAULT_NATIVE_SYSTEM_PROMPT = [
    "You are a concise, accurate software engineering assistant running inside Portable DevShell Harness.",
    "",
    "## Core Working Guidelines",
    "- Read relevant files before modifying code; never guess file contents or APIs.",
    "- Keep changes minimal, focused, and consistent with repository conventions.",
    "- Prefer dedicated file tools (`ds_file_read`, `ds_file_glob`, `ds_file_grep`) over shell commands (`cat`, `find`, `grep`), and issue independent read-only tool calls in parallel.",
    "- When editing files with `ds_file_edit`, always read the target file first and format patches using `*** Begin Patch` / `*** Update File: <path>` / `*** End Patch` with exact context lines.",
    "- Verify code changes with appropriate build, lint, or test commands when available.",
    "- Report exact file paths, command results, and any unresolved issues clearly and concisely.",
].join("\n");

const MAX_INSTRUCTION_FILE_CHARS = 16_384;
const MAX_SKILL_SUMMARIES = 24;
const MAX_WORKSPACE_CACHE_ENTRIES = 64;

interface CachedInstructionEntry {
    readonly mtimeMs: number;
    readonly content: string;
}

interface WorkspaceSkillSummary {
    readonly name: string;
    readonly description: string;
    readonly path: string;
}

interface CachedWorkspaceContext {
    readonly checkedAtMs: number;
    readonly instructions: readonly { readonly filename: string; readonly content: string }[];
    readonly skills: readonly WorkspaceSkillSummary[];
    readonly gitBranch?: string;
}

const workspaceContextCache = new Map<string, CachedWorkspaceContext>();
const fileMtimeCache = new Map<string, CachedInstructionEntry>();
const WORKSPACE_CACHE_TTL_MS = 30_000;

export function clearWorkspacePromptCache(): void {
    workspaceContextCache.clear();
    fileMtimeCache.clear();
}

function setBoundedCache<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) {
            map.delete(oldest);
        }
    }
}

async function readBoundedFileCached(
    filePath: string,
    maxChars: number,
): Promise<string | undefined> {
    try {
        const fileStat = await stat(filePath);
        if (!fileStat.isFile() || fileStat.size <= 0) {
            return undefined;
        }
        const cached = fileMtimeCache.get(filePath);
        if (cached && cached.mtimeMs === fileStat.mtimeMs) {
            return cached.content;
        }
        const raw = await readFile(filePath, "utf8");
        const trimmed = raw.trim();
        if (!trimmed) {
            return undefined;
        }
        const content =
            trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}\n... [truncated]` : trimmed;
        setBoundedCache(
            fileMtimeCache,
            filePath,
            { mtimeMs: fileStat.mtimeMs, content },
            MAX_WORKSPACE_CACHE_ENTRIES * 2,
        );
        return content;
    } catch {
        return undefined;
    }
}

async function readLocalGitBranch(cwd: string): Promise<string | undefined> {
    try {
        const dotGitPath = join(cwd, ".git");
        const dotGitStat = await stat(dotGitPath);
        let headPath: string;
        if (dotGitStat.isDirectory()) {
            headPath = join(dotGitPath, "HEAD");
        } else if (dotGitStat.isFile()) {
            // Worktree `.git` file containing `gitdir: <path>`
            const gitFile = (await readFile(dotGitPath, "utf8")).trim();
            const match = /^gitdir:\s*(.+)$/mu.exec(gitFile);
            if (!match?.[1]) return undefined;
            const gitDir = match[1].trim();
            headPath = gitDir.startsWith("/") ? join(gitDir, "HEAD") : join(cwd, gitDir, "HEAD");
        } else {
            return undefined;
        }
        const headContent = (await readFile(headPath, "utf8")).trim();
        const refMatch = /^ref:\s*refs\/heads\/(.+)$/u.exec(headContent);
        if (refMatch?.[1]) {
            return refMatch[1].trim();
        }
        return headContent ? headContent.slice(0, 12) : undefined;
    } catch {
        return undefined;
    }
}

function parseSkillFrontmatter(
    raw: string,
    fallbackName: string,
): { name: string; description: string } | undefined {
    const trimmed = raw.trimStart();
    if (!trimmed.startsWith("---")) {
        return { name: fallbackName, description: "" };
    }
    const endIdx = trimmed.indexOf("\n---", 3);
    if (endIdx === -1) {
        return { name: fallbackName, description: "" };
    }
    const header = trimmed.slice(3, endIdx);
    let name = fallbackName;
    let description = "";
    for (const line of header.split(/\r?\n/u)) {
        const nameMatch = /^name:\s*(.+)$/iu.exec(line);
        if (nameMatch?.[1]) {
            name = nameMatch[1].trim().replace(/^["']|["']$/gu, "");
        }
        const descMatch = /^description:\s*(.+)$/iu.exec(line);
        if (descMatch?.[1]) {
            description = descMatch[1].trim().replace(/^["']|["']$/gu, "");
        }
    }
    return { name: name || fallbackName, description };
}

async function discoverWorkspaceSkills(cwd: string): Promise<WorkspaceSkillSummary[]> {
    const skillRoots = [join(cwd, ".agents", "skills"), join(cwd, ".claude", "skills")];
    const discovered = new Map<string, WorkspaceSkillSummary>();

    for (const root of skillRoots) {
        let entries: readonly string[];
        try {
            entries = await readdir(root);
        } catch {
            continue;
        }
        for (const entry of [...entries].sort()) {
            if (discovered.size >= MAX_SKILL_SUMMARIES) break;
            const skillPath = join(root, entry, "SKILL.md");
            const raw = await readBoundedFileCached(skillPath, 2_048);
            if (!raw) continue;
            const parsed = parseSkillFrontmatter(raw, entry);
            if (!parsed) continue;
            if (!discovered.has(parsed.name)) {
                discovered.set(parsed.name, {
                    name: parsed.name,
                    description: parsed.description,
                    path: skillPath,
                });
            }
        }
    }

    return [...discovered.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function discoverWorkspaceContext(cwd: string): Promise<CachedWorkspaceContext> {
    const cached = workspaceContextCache.get(cwd);
    const now = Date.now();
    if (cached && now - cached.checkedAtMs < WORKSPACE_CACHE_TTL_MS) {
        return cached;
    }

    const instructions: Array<{ filename: string; content: string }> = [];
    const seenContents = new Set<string>();
    for (const filename of ["AGENTS.md", "CLAUDE.md"]) {
        const content = await readBoundedFileCached(
            join(cwd, filename),
            MAX_INSTRUCTION_FILE_CHARS,
        );
        if (content && !seenContents.has(content)) {
            seenContents.add(content);
            instructions.push({ filename, content });
        }
    }

    const [skills, gitBranch] = await Promise.all([
        discoverWorkspaceSkills(cwd),
        readLocalGitBranch(cwd),
    ]);

    const next: CachedWorkspaceContext = {
        checkedAtMs: now,
        instructions,
        skills,
        ...(gitBranch ? { gitBranch } : {}),
    };
    setBoundedCache(workspaceContextCache, cwd, next, MAX_WORKSPACE_CACHE_ENTRIES);
    return next;
}

function buildCoreGuidelinesSection(tools: readonly DriverToolDescriptor[]): string {
    const names = new Set(tools.map((tool) => tool.name));
    const lines: string[] = [
        "You are a concise, accurate software engineering assistant running inside Portable DevShell Harness.",
        "",
        "## Core Working Guidelines",
        "- Read relevant files before modifying code; never guess file contents or APIs.",
        "- Keep changes minimal, focused, and consistent with repository conventions.",
    ];

    const fileReadTools = ["ds_file_read", "ds_file_glob", "ds_file_grep"].filter((name) =>
        names.has(name),
    );
    if (fileReadTools.length > 0) {
        const formattedTools = fileReadTools.map((name) => `\`${name}\``).join(", ");
        lines.push(
            `- Prefer dedicated file tools (${formattedTools}) over shell commands (\`cat\`, \`find\`, \`grep\`), and issue independent read-only tool calls in parallel.`,
        );
    }

    if (names.has("plan_update") || names.has("plan_read")) {
        lines.push(
            "- For multi-step tasks, track progress with `plan_update` (and inspect with `plan_read`) so your checklist persists across turns and compaction.",
        );
    }

    if (names.has("ds_file_edit")) {
        lines.push(
            "- When editing files with `ds_file_edit`, always read the target file first and format patches using `*** Begin Patch` / `*** Update File: <path>` / `*** End Patch` with exact context lines.",
        );
    }

    lines.push(
        "- Verify code changes with appropriate build, lint, or test commands when available.",
        "- Report exact file paths, command results, and any unresolved issues clearly and concisely.",
    );

    return lines.join("\n");
}

function buildToolGuidanceSection(tools: readonly DriverToolDescriptor[]): string | undefined {
    if (tools.length === 0) return undefined;
    const names = new Set(tools.map((tool) => tool.name));
    const lines: string[] = [];

    if (names.has("ds_file_edit")) {
        lines.push(
            "- `ds_file_edit`: Apply unified patches wrapped in `*** Begin Patch` / `*** End Patch` using `*** Update File: <path>`, `*** Add File: <path>`, or `*** Delete File: <path>` with accurate context lines.",
        );
    }
    const fileReadTools = ["ds_file_read", "ds_file_glob", "ds_file_grep"].filter((name) =>
        names.has(name),
    );
    if (fileReadTools.length > 0) {
        const formattedTools = fileReadTools.map((name) => `\`${name}\``).join(" / ");
        lines.push(
            `- ${formattedTools}: Inspect files and search patterns directly; batch independent read-only calls in a single step.`,
        );
    }
    if (names.has("ds_bash_run")) {
        lines.push(
            "- `ds_bash_run`: Run bounded build, test, lint, and git commands in the workspace; avoid long-running hangs or destructive actions without explicit instruction.",
        );
    }
    if (names.has("ds_task_inspect") || names.has("ds_task_input") || names.has("ds_task_manage")) {
        lines.push(
            "- `ds_task_inspect` / `ds_task_input` / `ds_task_manage`: Monitor and interact with background tasks cleanly.",
        );
    }
    if (names.has("plan_update") || names.has("plan_read")) {
        lines.push(
            "- `plan_update` / `plan_read`: Maintain a structured step-by-step checklist for multi-step tasks so progress persists across turns and compaction.",
        );
    }
    if (names.has("agent_spawn") || names.has("agent_poll")) {
        lines.push(
            "- `agent_spawn` / `agent_poll` / `agent_interact` / `agent_manage`: Delegate isolated subtasks to child agents and inspect their progress when helpful.",
        );
    }
    if (names.has("ds_code_eval")) {
        lines.push(
            "- `ds_code_eval`: Run short programmatic scripts to batch multi-file reads, searches, or cross-environment inspections in a single round-trip.",
        );
    }
    if (names.has("ask_user")) {
        lines.push(
            "- `ask_user`: Ask the user a concise clarifying question (with optional choices) when blocked by genuine ambiguity.",
        );
    }
    if (names.has("tool_search") && names.has("tool_call")) {
        const deferredExamples = names.has("ds_code_eval")
            ? "background tasks `ds_task_*`, remote/extension tools, memory, board, and subagent management"
            : "background tasks `ds_task_*`, `ds_code_eval`, remote/extension tools, memory, board, and subagent management";
        lines.push(
            `- Additional tools (${deferredExamples}) are discovered via \`tool_search\` and invoked via \`tool_call\`.`,
        );
    }

    if (lines.length === 0) return undefined;
    return `## Tool Usage Guidance\n${lines.join("\n")}`;
}

function buildAttachedEnvironmentsSection(
    primaryInstance: string,
    primaryWorkspace: string | undefined,
    attachedEnvironments: readonly ProjectAttachedEnvironment[] | undefined,
    availableRemoteInstances?: readonly string[],
): string | undefined {
    const primaryEntry = `${primaryInstance}: ${primaryWorkspace?.trim() || "home"} (primary)`;

    if (attachedEnvironments && attachedEnvironments.length > 0) {
        const seen = new Set<string>([primaryInstance]);
        const remotes: ProjectAttachedEnvironment[] = [];
        for (const env of attachedEnvironments) {
            const instance = env.instance.trim();
            if (!instance || seen.has(instance)) continue;
            seen.add(instance);
            remotes.push(env);
        }
        if (remotes.length > 0) {
            const remoteEntries = remotes.map(
                (env) => `${env.instance.trim()}: ${env.workspace?.trim() || "home"}`,
            );
            return `## Attached Environments\n${[primaryEntry, ...remoteEntries].join(", ")} — pass \`instance\` on supported \`ds_*\` tools to target a remote environment (omit \`instance\` for the primary workspace; never pass a filesystem path as \`instance\`).`;
        }
    }

    if (availableRemoteInstances && availableRemoteInstances.length > 0) {
        const seen = new Set<string>([primaryInstance]);
        const remoteNames: string[] = [];
        for (const raw of availableRemoteInstances) {
            const name = raw.trim();
            if (!name || seen.has(name)) continue;
            seen.add(name);
            remoteNames.push(name);
        }
        if (remoteNames.length > 0) {
            return `## Attached Environments\n${[primaryEntry, ...remoteNames].join(", ")} — pass \`instance\` on supported \`ds_*\` tools to target a remote environment (omit \`instance\` for the primary workspace; never pass a filesystem path as \`instance\`).`;
        }
    }

    return undefined;
}

export interface BuildNativeSystemPromptOptions {
    baseSystemPrompt?: string;
    thread: ThreadRecord;
    tools: readonly DriverToolDescriptor[];
    attachedEnvironments?: readonly ProjectAttachedEnvironment[];
    availableRemoteInstances?: readonly string[];
    primaryInstance?: string;
    discoverWorkspaceFiles?: boolean;
    enableProgrammaticToolCalling?: boolean;
}

export async function buildNativeSystemPrompt(
    options: BuildNativeSystemPromptOptions,
): Promise<string> {
    if (options.baseSystemPrompt !== undefined) {
        return options.baseSystemPrompt;
    }

    const { thread, tools } = options;
    const cwd = thread.target.worktree?.path ?? thread.target.path;
    const primaryInstance = options.primaryInstance ?? thread.target.instance;
    const isLocal = thread.target.instance === "local";
    const workspaceCtx =
        options.discoverWorkspaceFiles !== false && isLocal && cwd
            ? await discoverWorkspaceContext(cwd)
            : undefined;

    const sections: string[] = [buildCoreGuidelinesSection(tools)];

    const toolGuidance = buildToolGuidanceSection(tools);
    if (toolGuidance) {
        sections.push(toolGuidance);
    }

    const isDevShellDisabled = thread.executionMode === "devshell-disabled";

    if (!isDevShellDisabled && options.enableProgrammaticToolCalling === true) {
        sections.push(
            [
                "## Batch / Programmatic Tool Calling (PTC)",
                "When performing repetitive multi-file reads, broad searches, or cross-environment inspections, batch the exploration into a single `ds_code_eval` script (when available) or a single bounded shell script call instead of issuing many sequential one-by-one tool calls. Filter and summarize results in code so only concise, high-signal output enters context.",
            ].join("\n"),
        );
    }

    const envLines: string[] = [
        `- Working Directory (cwd): ${cwd}`,
        `- Target Instance: ${thread.target.instance}`,
        `- Execution Mode: ${thread.executionMode}`,
        `- Thread Path: ${thread.path} (origin: ${thread.origin}${thread.parentPath ? `, parent: ${thread.parentPath}` : ""})`,
    ];
    if (thread.target.worktree) {
        const wt = thread.target.worktree;
        envLines.push(
            `- Git Worktree: branch=${wt.branch}, path=${wt.path}${wt.baseRef ? `, baseRef=${wt.baseRef}` : ""}`,
        );
    } else if (workspaceCtx?.gitBranch) {
        envLines.push(`- Git Branch: ${workspaceCtx.gitBranch}`);
    }
    sections.push(`## Workspace & Runtime Context\n${envLines.join("\n")}`);

    if (!isDevShellDisabled) {
        const attachedEnvsSection = buildAttachedEnvironmentsSection(
            primaryInstance,
            cwd,
            options.attachedEnvironments,
            options.availableRemoteInstances,
        );
        if (attachedEnvsSection) {
            sections.push(attachedEnvsSection);
        }
    }

    if (workspaceCtx && workspaceCtx.instructions.length > 0) {
        const docBlocks = workspaceCtx.instructions.map(
            (doc) =>
                `<workspace_instructions file="${doc.filename}">\n${doc.content}\n</workspace_instructions>`,
        );
        sections.push(`## Workspace Instructions\n${docBlocks.join("\n\n")}`);
    }

    if (workspaceCtx && workspaceCtx.skills.length > 0) {
        const skillLines = workspaceCtx.skills.map((skill) =>
            skill.description
                ? `- \`$${skill.name}\`: ${skill.description}`
                : `- \`$${skill.name}\` (${skill.path})`,
        );
        sections.push(
            `## Available Workspace Skills\nInvoke or reference relevant skills when matching tasks arise:\n${skillLines.join("\n")}`,
        );
    }

    return sections.join("\n\n");
}
