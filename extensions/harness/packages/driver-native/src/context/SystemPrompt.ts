import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";

import type {
    DriverPromptConfig,
    ProjectAttachedEnvironment,
    SlashCommandDescriptor,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import {
    collectRemoteAttachedEnvironments,
    compactObj,
    discoverWorkspaceInstructions,
    formatWorkspaceInstructionsSection,
    isPathWithinRoot,
    setBoundedMapEntry,
    type DriverToolDescriptor,
    type WorkspaceInstructionDoc,
} from "@portable-devshell/harness-driver-core";

export { setBoundedMapEntry };

const FILE_READ_TOOLS = ["ds_file_read", "ds_file_glob", "ds_file_grep"] as const;

type WorkspaceCtx = {
    readonly checkedAtMs: number;
    readonly instructions: readonly WorkspaceInstructionDoc[];
    readonly skills: readonly {
        readonly name: string;
        readonly description: string;
        readonly path: string;
    }[];
    readonly gitBranch?: string;
};

const workspaceCache = new Map<string, WorkspaceCtx>();
const fileMtimeCache = new Map<string, { readonly mtimeMs: number; readonly content: string }>();

export function clearWorkspacePromptCache(): void {
    workspaceCache.clear();
    fileMtimeCache.clear();
}

async function readCachedFile(path: string, maxChars?: number): Promise<string | undefined> {
    try {
        const st = await stat(path);
        if (!st.isFile() || st.size <= 0) return undefined;
        const cacheKey = maxChars === undefined ? path : `${path}#${maxChars}`;
        const hit = fileMtimeCache.get(cacheKey);
        if (hit?.mtimeMs === st.mtimeMs) return hit.content;
        const trimmed = (await readFile(path, "utf8")).trim();
        if (!trimmed) return undefined;
        const content =
            maxChars !== undefined && trimmed.length > maxChars
                ? `${trimmed.slice(0, maxChars)}\n... [truncated]`
                : trimmed;
        setBoundedMapEntry(fileMtimeCache, cacheKey, { mtimeMs: st.mtimeMs, content }, 128);
        return content;
    } catch {
        return undefined;
    }
}

async function readLocalGitBranch(cwd: string): Promise<string | undefined> {
    try {
        const dotGit = join(cwd, ".git");
        const st = await stat(dotGit);
        let headPath = st.isDirectory() ? join(dotGit, "HEAD") : undefined;
        if (!headPath && st.isFile()) {
            const dir = /^gitdir:\s*(.+)$/mu
                .exec((await readFile(dotGit, "utf8")).trim())?.[1]
                ?.trim();
            if (dir) headPath = dir.startsWith("/") ? join(dir, "HEAD") : join(cwd, dir, "HEAD");
        }
        const head = headPath ? (await readFile(headPath, "utf8")).trim() : "";
        return (
            /^ref:\s*refs\/heads\/(.+)$/u.exec(head)?.[1]?.trim() || head.slice(0, 12) || undefined
        );
    } catch {
        return undefined;
    }
}

const MAX_SKILL_FILE_BYTES = 64 * 1024;
const WORKSPACE_SKILL_DIRS = [".agents", ".agent", ".claude", ".gemini"] as const;

function parseFrontmatter(raw: string, fallback: string) {
    const t = raw.trimStart();
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(t);
    if (!match) return { name: fallback, description: "", userInvocable: true };
    const hdr = match[1]!;
    const get = (k: string) =>
        new RegExp(`^${k}:\\s*(.+)$`, "imu")
            .exec(hdr)?.[1]
            ?.trim()
            .replace(/^["']|["']$/gu, "");
    const inv = (get("user-invocable") ?? get("user_invocable") ?? "").toLowerCase();
    return {
        name: get("name") || fallback,
        description: get("description") ?? "",
        userInvocable: inv !== "false" && inv !== "no",
    };
}

async function readSafeWorkspaceSkill(
    skillPath: string,
    realRoot: string,
): Promise<string | undefined> {
    try {
        const st = await lstat(skillPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_SKILL_FILE_BYTES) {
            return undefined;
        }
        const realPath = await realpath(skillPath);
        if (!isPathWithinRoot(realRoot, realPath)) return undefined;
        return await readCachedFile(realPath, 2_048);
    } catch {
        return undefined;
    }
}

async function discoverWorkspaceContext(cwd: string): Promise<WorkspaceCtx> {
    const now = Date.now();
    const cached = workspaceCache.get(cwd);
    if (cached && now - cached.checkedAtMs < 30_000) return cached;

    const instructions = await discoverWorkspaceInstructions(cwd, {
        readText: (fullPath) => readCachedFile(fullPath),
    });

    const skillsMap = new Map<string, { name: string; description: string; path: string }>();
    const [gitBranch] = await Promise.all([
        readLocalGitBranch(cwd),
        (async () => {
            for (const dir of WORKSPACE_SKILL_DIRS) {
                if (skillsMap.size >= 24) break;
                const root = join(cwd, dir, "skills");
                const realRoot = await realpath(root).catch(() => undefined);
                const dirents = realRoot
                    ? await readdir(root, { withFileTypes: true }).catch(() => undefined)
                    : undefined;
                if (!realRoot || !dirents) continue;
                for (const entry of [...dirents].sort((a, b) => a.name.localeCompare(b.name))) {
                    if (skillsMap.size >= 24) break;
                    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
                    const entryDir = join(root, entry.name);
                    const safeDir = await lstat(entryDir)
                        .then(
                            async (st) =>
                                !st.isSymbolicLink() &&
                                st.isDirectory() &&
                                isPathWithinRoot(realRoot, await realpath(entryDir)),
                        )
                        .catch(() => false);
                    if (!safeDir) continue;
                    const path = join(entryDir, "SKILL.md");
                    const raw = await readSafeWorkspaceSkill(path, realRoot);
                    if (!raw) continue;
                    const p = parseFrontmatter(raw, entry.name);
                    if (!p.userInvocable) continue;
                    const key = p.name.toLowerCase();
                    if (!skillsMap.has(key)) {
                        skillsMap.set(key, { name: p.name, description: p.description, path });
                    }
                }
            }
        })(),
    ]);

    const next: WorkspaceCtx = {
        checkedAtMs: now,
        instructions,
        skills: [...skillsMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
        ...compactObj({ gitBranch }),
    };
    setBoundedMapEntry(workspaceCache, cwd, next, 64);
    return next;
}

function buildCoreGuidelines(names: ReadonlySet<string>): string {
    const reads = FILE_READ_TOOLS.filter((n) => names.has(n));
    return [
        "You are a concise, accurate software engineering assistant running inside Portable DevShell Harness.",
        "",
        "## Core Working Guidelines",
        "- Read relevant files before modifying code; never guess file contents or APIs.",
        "- Keep changes minimal, focused, and consistent with repository conventions.",
        reads.length
            ? `- Prefer dedicated file tools (${reads.map((n) => `\`${n}\``).join(", ")}) over shell commands (\`cat\`, \`find\`, \`grep\`), and issue independent read-only tool calls in parallel.`
            : "",
        names.has("ds_file_edit")
            ? "- When editing files with `ds_file_edit`, always read the target file first and format patches using `*** Begin Patch` / `*** Update File: <path>` / `*** End Patch` with exact context lines."
            : "",
        names.has("ui_render")
            ? "- Proactively use `ui_render` alongside concise text whenever presenting structured data, analysis, comparisons, metrics, tables, charts, or progress dashboards."
            : "",
        "- Verify code changes with appropriate build, lint, or test commands when available.",
        "- Report exact file paths, command results, and any unresolved issues clearly and concisely.",
    ]
        .filter((l, i) => i === 1 || Boolean(l))
        .join("\n");
}

export const DEFAULT_NATIVE_SYSTEM_PROMPT = buildCoreGuidelines(
    new Set([...FILE_READ_TOOLS, "ds_file_edit"]),
);

const STATIC_TOOL_GUIDANCE: ReadonlyArray<readonly [string, string]> = [
    [
        "ds_file_edit",
        "- `ds_file_edit`: Apply unified patches wrapped in `*** Begin Patch` / `*** End Patch` using `*** Update File: <path>`, `*** Add File: <path>`, or `*** Delete File: <path>` with accurate context lines.",
    ],
    [
        "ds_bash_run",
        "- `ds_bash_run`: Run bounded build, test, lint, and git commands in the workspace; avoid long-running hangs or destructive actions without explicit instruction.",
    ],
    [
        "ds_task_inspect|ds_task_input|ds_task_manage",
        "- `ds_task_inspect` / `ds_task_input` / `ds_task_manage`: Monitor and interact with background tasks cleanly.",
    ],
    [
        "ui_render",
        "- `ui_render`: Proactively render rich visual UI cards (metrics, tables, charts, comparisons, progress dashboards, interactive controls) inline alongside concise text whenever presenting structured data, analysis, or summaries.",
    ],
    [
        "agent_inspect|agent_interact|agent_spawn|agent_poll",
        "- `agent_inspect` / `agent_interact` / `agent_spawn` / `agent_poll` / `agent_manage`: Inspect project threads, enabled drivers/models, or thread transcripts; message same-project threads; or delegate isolated subtasks to child agents.",
    ],
    [
        "ds_code_eval",
        "- `ds_code_eval`: Run short programmatic scripts to batch multi-file reads, searches, or cross-environment inspections in a single round-trip.",
    ],
    [
        "ask_user",
        "- `ask_user`: Ask the user a concise clarifying question (with optional choices) when blocked by genuine ambiguity.",
    ],
];

function buildToolGuidance(names: ReadonlySet<string>): string | undefined {
    if (!names.size) return undefined;
    const reads = FILE_READ_TOOLS.filter((n) => names.has(n));
    const lines = STATIC_TOOL_GUIDANCE.flatMap(([keys, text]) =>
        keys.split("|").some((k) => names.has(k)) ? [text] : [],
    );
    if (reads.length)
        lines.splice(
            names.has("ds_file_edit") ? 1 : 0,
            0,
            `- ${reads.map((n) => `\`${n}\``).join(" / ")}: Inspect files and search patterns directly; batch independent read-only calls in a single step.`,
        );
    if (names.has("tool_search") && names.has("tool_call")) {
        const extra = names.has("ds_code_eval") ? "" : "`ds_code_eval`, ";
        lines.push(
            `- Additional tools (background tasks \`ds_task_*\`, ${extra}remote/extension tools, \`memory\`, \`board\`, \`event_wait\`, \`trigger_manage\`, \`channel\`, and peer management) are discovered via \`tool_search\` and invoked via \`tool_call\`.`,
        );
    }
    return lines.length ? `## Tool Usage Guidance\n${lines.join("\n")}` : undefined;
}

function buildAttachedEnvs(
    primaryInst: string,
    primaryWs: string | undefined,
    attached?: readonly ProjectAttachedEnvironment[],
    remotes?: readonly string[],
): string | undefined {
    const primary = `${primaryInst}: ${primaryWs?.trim() || "home"} (primary)`;
    const remoteAttached = collectRemoteAttachedEnvironments(primaryInst, attached).map(
        (e) => `${e.instance}: ${e.workspace || "home"}`,
    );
    const list =
        remoteAttached.length > 0
            ? remoteAttached
            : [
                  ...new Set(
                      (remotes ?? [])
                          .map((r) => r.trim())
                          .filter((name) => name.length > 0 && name !== primaryInst),
                  ),
              ];
    if (!list.length) return undefined;
    return `## Attached Environments\n${[primary, ...list].join(", ")} — pass \`instance\` on supported \`ds_*\` tools to target a remote environment (omit \`instance\` for the primary workspace; never pass a filesystem path as \`instance\`).`;
}

export interface BuildNativeSystemPromptOptions {
    baseSystemPrompt?: string;
    thread: ThreadRecord;
    tools: readonly DriverToolDescriptor[];
    skills?: readonly SlashCommandDescriptor[];
    attachedEnvironments?: readonly ProjectAttachedEnvironment[];
    availableRemoteInstances?: readonly string[];
    primaryInstance?: string;
    discoverWorkspaceFiles?: boolean;
    enableProgrammaticToolCalling?: boolean;
    driverPromptConfig?: DriverPromptConfig;
}

export async function buildNativeSystemPrompt(
    opts: BuildNativeSystemPromptOptions,
): Promise<string> {
    if (opts.baseSystemPrompt !== undefined) return opts.baseSystemPrompt;
    const { thread, tools } = opts;
    const sections = opts.driverPromptConfig?.sections;
    const includeWorkspaceFiles = sections?.workspaceFiles !== false;
    const includeSkills = sections?.skills !== false;
    const cwd = thread.target.worktree?.path ?? thread.target.path;
    const ctx =
        opts.discoverWorkspaceFiles !== false && thread.target.instance === "local" && cwd
            ? await discoverWorkspaceContext(cwd)
            : undefined;
    const resolvedSkills =
        opts.skills !== undefined
            ? opts.skills.map((s) => ({
                  name: s.name,
                  description: s.description,
                  path: s.skillPath ?? "",
              }))
            : (ctx?.skills ?? []);
    const names = new Set(tools.map((t) => t.name));
    const disabled = thread.executionMode === "devshell-disabled";
    const includeDevShell = !disabled && sections?.devshellContext !== false;
    const customBase = opts.driverPromptConfig?.basePrompt?.trim();
    const wt = thread.target.worktree;
    const envLines = [
        `- Working Directory (cwd): ${cwd}`,
        `- Target Instance: ${thread.target.instance}`,
        `- Execution Mode: ${thread.executionMode}`,
        `- Thread Path: ${thread.path} (origin: ${thread.origin}${thread.parentPath ? `, parent: ${thread.parentPath}` : ""})`,
        wt
            ? `- Git Worktree: branch=${wt.branch}, path=${wt.path}${wt.baseRef ? `, baseRef=${wt.baseRef}` : ""}`
            : ctx?.gitBranch && `- Git Branch: ${ctx.gitBranch}`,
    ].filter(Boolean);

    return [
        customBase || buildCoreGuidelines(names),
        buildToolGuidance(names),
        includeDevShell &&
            opts.enableProgrammaticToolCalling === true &&
            "## Batch / Programmatic Tool Calling (PTC)\nWhen performing repetitive multi-file reads, broad searches, or cross-environment inspections, batch the exploration into a single `ds_code_eval` script (when available) or a single bounded shell script call instead of issuing many sequential one-by-one tool calls. Filter and summarize results in code so only concise, high-signal output enters context.",
        `## Workspace & Runtime Context\n${envLines.join("\n")}`,
        includeDevShell &&
            buildAttachedEnvs(
                opts.primaryInstance ?? thread.target.instance,
                cwd,
                opts.attachedEnvironments,
                opts.availableRemoteInstances,
            ),
        includeWorkspaceFiles && formatWorkspaceInstructionsSection(ctx?.instructions ?? []),
        includeSkills &&
            resolvedSkills.length > 0 &&
            `## Available Workspace Skills\nInvoke or reference relevant skills when matching tasks arise:\n${resolvedSkills.map((s) => (s.description ? `- \`$${s.name}\`: ${s.description}` : `- \`$${s.name}\` (${s.path})`)).join("\n")}`,
    ]
        .filter((s): s is string => Boolean(s))
        .join("\n\n");
}
