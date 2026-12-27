import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type {
    DriverKind,
    ExecutionMode,
    McpToolExposureMode,
    MemoryRecord,
    ProjectAttachedEnvironment,
    PromptPreviewPart,
    PromptSectionToggles,
    TargetSpec,
} from "@portable-devshell/harness-contracts";

import type { DriverTurnContext } from "./Driver.js";
import { compactObj } from "./JsonUtils.js";

export interface BuildDevShellContextOptions {
    readonly executionMode: ExecutionMode;
    readonly exposureMode?: McpToolExposureMode;
    readonly mcpToolPrefix?: string;
    readonly target: TargetSpec;
    readonly attachedEnvironments?: readonly ProjectAttachedEnvironment[];
    readonly availableRemoteInstances?: readonly string[];
    readonly enableProgrammaticToolCalling?: boolean;
    readonly strictKeepWebSearch?: boolean;
    readonly driverKind?: DriverKind;
    readonly globalPrompt?: string;
    readonly driverPromptAppendix?: string;
    readonly promptSections?: PromptSectionToggles;
    readonly projectInstructions?: string;
    readonly botSystemPrompt?: string;
    readonly boundChannelSummary?: string;
    readonly memorySnippets?: readonly MemoryRecord[];
    readonly wrapTag?: boolean;
}

export interface ComposePromptPreviewOptions extends BuildDevShellContextOptions {
    readonly baseContent?: string;
    readonly baseLabel?: string;
    readonly workspaceContent?: string;
    readonly skillsContent?: string;
}

export interface ComposedPromptPreview {
    readonly parts: readonly PromptPreviewPart[];
    readonly combined: string;
    readonly totalChars: number;
    readonly totalEstimatedTokens: number;
}

export function collectRemoteAttachedEnvironments(
    primaryInstance: string,
    attachedEnvironments?: readonly ProjectAttachedEnvironment[],
): ProjectAttachedEnvironment[] {
    const primary = primaryInstance.trim();
    const seen = new Set<string>();
    const out: ProjectAttachedEnvironment[] = [];
    for (const env of attachedEnvironments ?? []) {
        const instance = env.instance.trim();
        if (!instance || instance === primary || seen.has(instance)) continue;
        seen.add(instance);
        out.push({
            instance,
            ...compactObj({
                workspace: env.workspace?.trim() || undefined,
                label: env.label?.trim() || undefined,
            }),
        });
    }
    return out;
}

export function buildDriverDevShellContext(
    context: DriverTurnContext,
    overrides: Partial<BuildDevShellContextOptions> = {},
): string | undefined {
    return buildDevShellContextBlock({
        executionMode: context.capabilityBoundary?.executionMode ?? context.thread.executionMode,
        exposureMode: context.mcpBridge?.exposureMode,
        target: context.thread.target,
        attachedEnvironments: context.attachedEnvironments,
        availableRemoteInstances: context.availableRemoteInstances,
        enableProgrammaticToolCalling: context.enableProgrammaticToolCalling,
        strictKeepWebSearch: context.strictKeepWebSearch,
        globalPrompt: context.globalPrompt,
        driverPromptAppendix: context.driverPromptConfig?.appendix,
        promptSections: context.driverPromptConfig?.sections,
        projectInstructions: context.projectInstructions,
        memorySnippets: context.memorySnippets,
        ...overrides,
    });
}

function formatMemorySection(memorySnippets?: readonly MemoryRecord[]): string | undefined {
    if (!memorySnippets?.length) return undefined;
    const lines: string[] = [];
    for (const record of memorySnippets) {
        const content = record.content.trim();
        if (!content) continue;
        const title = record.title.trim();
        const tagLine = record.tags.length > 0 ? ` [${record.tags.join(", ")}]` : "";
        lines.push(
            `- [${record.scope}/${record.key}] ${title ? `${title}${tagLine}: ` : ""}${content}`,
        );
    }
    return lines.length > 0 ? `## Relevant Memory\n${lines.join("\n")}` : undefined;
}

function formatDevShellSection(options: BuildDevShellContextOptions): string | undefined {
    if (options.executionMode === "devshell-disabled") return undefined;

    const p = options.mcpToolPrefix ?? "";
    const primaryInstance = options.target.instance.trim();
    const primaryTargetLabel = `${primaryInstance}:${options.target.path}`;
    const devshellSections: string[] = [];

    if (options.executionMode === "devshell-strict") {
        const lines = [
            `Primary workspace: ${primaryTargetLabel}.`,
            `Local filesystem and shell built-in tools are intentionally disabled in devshell-strict mode. Use the DevShell MCP tools (\`${p}ds_file_read\`, \`${p}ds_file_edit\`, \`${p}ds_file_glob\`, \`${p}ds_file_grep\`, \`${p}ds_bash_run\`) for ALL workspace reads, file edits, and shell commands.`,
            `Even if the host CLI mentions a read-only local sandbox, DevShell MCP tools (\`${p}ds_file_edit\`, \`${p}ds_bash_run\`) execute through the authorized DevShell bridge and ARE the intended way to edit files and run commands.`,
        ];
        if (options.strictKeepWebSearch === true) {
            lines.push("Built-in web search remains available for external lookup.");
        }
        devshellSections.push(lines.join("\n"));
    } else {
        devshellSections.push(
            `Prefer native built-in tools for the primary local workspace (${primaryTargetLabel}); use DevShell MCP tools (\`${p}ds_*\`, \`${p}ui_render\`, \`${p}agent_inspect\`, \`${p}agent_interact\`, \`${p}agent_spawn\`, \`${p}memory\`, \`${p}board\`) for remote DevShell instances, rich UI cards, multi-agent coordination, memory, or cross-machine operations.`,
        );
    }
    devshellSections.push(
        `Proactively use \`${p}ui_render\` alongside concise text whenever presenting structured data, analysis, comparisons, metrics, tables, charts, or progress dashboards so the user gets rich visual UI instead of dense walls of text.`,
    );

    const remoteAttached = collectRemoteAttachedEnvironments(
        primaryInstance,
        options.attachedEnvironments,
    );
    const remoteAvailable = [
        ...new Set(
            (options.availableRemoteInstances ?? [])
                .map((r) => r.trim())
                .filter((name) => name.length > 0 && name !== primaryInstance),
        ),
    ];

    const omitRule =
        "Omit `instance` for the primary local workspace; NEVER pass a filesystem path as `instance`.";
    if (remoteAttached.length > 0) {
        const envLines = remoteAttached.map(
            (env) =>
                `- \`${env.instance}\`${env.label ? ` (${env.label})` : ""}${env.workspace ? `: workspace=${env.workspace}` : ""}`,
        );
        devshellSections.push(`## Attached Environments\n${envLines.join("\n")}\n${omitRule}`);
    } else if (remoteAvailable.length > 0) {
        devshellSections.push(
            `${omitRule}\nAvailable remote DevShell instances (pass as instance=..., or call ${p}ds_instance_list): ${remoteAvailable.join(", ")}`,
        );
    } else {
        devshellSections.push(omitRule);
    }

    const discoveryLines: string[] = [];
    if (options.exposureMode === "deferred-proxy") {
        discoveryLines.push(
            `Additional DevShell, event waiting (\`event_wait\`), async triggers/timers/callbacks (\`trigger_manage\`), channel messaging (\`channel\`), memory (\`memory\`), board (\`board\`), and peer management tools are available via ${p}tool_search and ${p}tool_call.`,
        );
    } else if (options.exposureMode === "eager" && options.driverKind === "claude") {
        discoveryLines.push(
            `DevShell, ui_render, agent_*, event_wait, trigger_manage, channel, memory, and board MCP tools are exposed under the ${p} prefix and can be loaded on demand with ToolSearch.`,
        );
    }
    if (options.enableProgrammaticToolCalling === true) {
        discoveryLines.push(
            `Programmatic Tool Calling (PTC): when performing repetitive multi-file or multi-host inspections, batch them into a single ${p}ds_code_eval call instead of issuing many sequential tool calls.`,
        );
    }
    if (discoveryLines.length > 0) devshellSections.push(discoveryLines.join("\n"));

    const raw = devshellSections.join("\n\n");
    return options.wrapTag === false ? raw : `<devshell_context>\n${raw}\n</devshell_context>`;
}

function makePreviewPart(
    id: string,
    source: PromptPreviewPart["source"],
    label: string,
    content: string,
    enabled: boolean,
): PromptPreviewPart {
    const chars = content.length;
    return {
        id,
        source,
        label,
        content,
        enabled,
        chars,
        estimatedTokens: Math.ceil(chars / 4),
    };
}

export function composePromptPreviewParts(
    options: ComposePromptPreviewOptions,
): ComposedPromptPreview {
    const sections = options.promptSections;
    const parts: PromptPreviewPart[] = [];

    if (options.baseContent?.trim()) {
        parts.push(
            makePreviewPart(
                "base",
                "base",
                options.baseLabel ?? "Base System Prompt",
                options.baseContent.trim(),
                true,
            ),
        );
    }
    if (options.globalPrompt?.trim()) {
        parts.push(
            makePreviewPart(
                "global",
                "global",
                "Global Instructions",
                `## Global Instructions\n${options.globalPrompt.trim()}`,
                sections?.globalPrompt !== false,
            ),
        );
    }
    if (options.driverPromptAppendix?.trim()) {
        parts.push(
            makePreviewPart(
                "agent",
                "agent",
                "Agent Instructions",
                `## Agent Instructions\n${options.driverPromptAppendix.trim()}`,
                true,
            ),
        );
    }
    if (options.projectInstructions?.trim()) {
        parts.push(
            makePreviewPart(
                "project",
                "project",
                "Project Instructions",
                `## Project Instructions\n${options.projectInstructions.trim()}`,
                sections?.projectInstructions !== false,
            ),
        );
    }
    if (options.botSystemPrompt?.trim()) {
        parts.push(
            makePreviewPart(
                "bot",
                "bot",
                "Bot Persona",
                `## Bot Session Persona & Instructions\n${options.botSystemPrompt.trim()}`,
                true,
            ),
        );
    }
    if (options.boundChannelSummary?.trim()) {
        parts.push(
            makePreviewPart(
                "channels",
                "bot",
                "Bound Channels & Async Event Tools",
                `## Bound Channels & Async Event Tools\n${options.boundChannelSummary.trim()}\nUse \`event_wait\` to block on background tasks, subagents, callbacks, or channel events; use \`trigger_manage\` (\`list\` / \`upsert\` / \`delete\`) to schedule timers, cron jobs, or callbacks into this session's message queue; use \`channel\` (\`list\` / \`reply\` / \`send\`) to message bound channels.`,
                true,
            ),
        );
    }
    if (options.workspaceContent?.trim()) {
        parts.push(
            makePreviewPart(
                "workspace",
                "workspace",
                "Workspace Instructions",
                options.workspaceContent.trim(),
                sections?.workspaceFiles !== false,
            ),
        );
    }
    if (options.skillsContent?.trim()) {
        parts.push(
            makePreviewPart(
                "skills",
                "skills",
                "Workspace Skills",
                options.skillsContent.trim(),
                sections?.skills !== false,
            ),
        );
    }
    const memorySection = formatMemorySection(options.memorySnippets);
    if (memorySection) {
        parts.push(
            makePreviewPart(
                "memory",
                "memory",
                "Relevant Memory",
                memorySection,
                sections?.memory !== false,
            ),
        );
    }
    const devshellSection = formatDevShellSection(options);
    if (devshellSection) {
        parts.push(
            makePreviewPart(
                "devshell",
                "devshell",
                "DevShell Context",
                devshellSection,
                sections?.devshellContext !== false,
            ),
        );
    }

    const combined = parts
        .filter((part) => part.enabled)
        .map((part) => part.content)
        .join("\n\n");
    const totalChars = combined.length;
    return {
        parts,
        combined,
        totalChars,
        totalEstimatedTokens: Math.ceil(totalChars / 4),
    };
}

export function buildDevShellContextBlock(
    options: BuildDevShellContextOptions,
): string | undefined {
    const { combined } = composePromptPreviewParts(options);
    return combined.length > 0 ? combined : undefined;
}

export const WORKSPACE_INSTRUCTION_FILENAMES = ["AGENTS.md", "CLAUDE.md"] as const;
export const DEFAULT_WORKSPACE_INSTRUCTION_MAX_CHARS = 16_384;

export interface WorkspaceInstructionDoc {
    readonly filename: string;
    readonly content: string;
    readonly chars: number;
    readonly preview: string;
}

export interface DiscoverWorkspaceInstructionsOptions {
    readonly maxChars?: number;
    readonly previewChars?: number;
    readonly readText?: (fullPath: string) => Promise<string | undefined>;
}

async function readTrimmedWorkspaceFile(fullPath: string): Promise<string | undefined> {
    try {
        const st = await stat(fullPath);
        if (!st.isFile() || st.size <= 0) return undefined;
        const raw = (await readFile(fullPath, "utf8")).trim();
        return raw || undefined;
    } catch {
        return undefined;
    }
}

export async function discoverWorkspaceInstructions(
    cwd: string,
    options: DiscoverWorkspaceInstructionsOptions = {},
): Promise<WorkspaceInstructionDoc[]> {
    const maxChars = options.maxChars ?? DEFAULT_WORKSPACE_INSTRUCTION_MAX_CHARS;
    const previewChars = options.previewChars ?? 600;
    const readText = options.readText ?? readTrimmedWorkspaceFile;
    const docs: WorkspaceInstructionDoc[] = [];
    const seen = new Set<string>();
    for (const filename of WORKSPACE_INSTRUCTION_FILENAMES) {
        const raw = await readText(join(cwd, filename));
        if (!raw || seen.has(raw)) continue;
        seen.add(raw);
        docs.push({
            filename,
            content: raw.length > maxChars ? `${raw.slice(0, maxChars)}\n... [truncated]` : raw,
            chars: raw.length,
            preview: raw.length > previewChars ? `${raw.slice(0, previewChars)}…` : raw,
        });
    }
    return docs;
}

export function formatWorkspaceInstructionsSection(
    docs: readonly Pick<WorkspaceInstructionDoc, "filename" | "content">[],
): string | undefined {
    if (!docs.length) return undefined;
    return `## Workspace Instructions\n${docs
        .map(
            (d) =>
                `<workspace_instructions file="${d.filename}">\n${d.content}\n</workspace_instructions>`,
        )
        .join("\n\n")}`;
}
