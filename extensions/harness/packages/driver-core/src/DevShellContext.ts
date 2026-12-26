import type {
    DriverKind,
    ExecutionMode,
    McpToolExposureMode,
    MemoryRecord,
    ProjectAttachedEnvironment,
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
    readonly projectInstructions?: string;
    readonly botSystemPrompt?: string;
    readonly boundChannelSummary?: string;
    readonly memorySnippets?: readonly MemoryRecord[];
    readonly wrapTag?: boolean;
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

export function buildDevShellContextBlock(
    options: BuildDevShellContextOptions,
): string | undefined {
    const outerSections: string[] = [];
    if (options.projectInstructions?.trim()) {
        outerSections.push(`## Project Instructions\n${options.projectInstructions.trim()}`);
    }
    if (options.botSystemPrompt?.trim()) {
        outerSections.push(
            `## Bot Session Persona & Instructions\n${options.botSystemPrompt.trim()}`,
        );
    }
    if (options.boundChannelSummary?.trim()) {
        outerSections.push(
            `## Bound Channels & Async Event Tools\n${options.boundChannelSummary.trim()}\nUse \`event_wait\` to block on background tasks, subagents, callbacks, or channel events; use \`trigger_upsert\` / \`trigger_list\` / \`trigger_delete\` to schedule timers, cron jobs, or callbacks into this session's message queue; use \`channel_reply\` / \`channel_send\` / \`channel_list\` to message bound channels.`,
        );
    }
    const memorySection = formatMemorySection(options.memorySnippets);
    if (memorySection) outerSections.push(memorySection);

    if (options.executionMode === "devshell-disabled") {
        return outerSections.length > 0 ? outerSections.join("\n\n") : undefined;
    }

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
            `Prefer native built-in tools for the primary local workspace (${primaryTargetLabel}); use DevShell MCP tools (\`${p}ds_*\`, \`${p}memory_*\`, \`${p}board_*\`, \`${p}agent_spawn\`) for remote DevShell instances, memory, collaboration board, or cross-machine operations.`,
        );
    }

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
            `Additional DevShell, event waiting (\`event_wait\`), async triggers/timers/callbacks (\`trigger_*\`), channel messaging (\`channel_*\`), memory, and collaboration tools are available via ${p}tool_search and ${p}tool_call.`,
        );
    } else if (options.exposureMode === "eager" && options.driverKind === "claude") {
        discoveryLines.push(
            `DevShell, event_wait, trigger_*, and channel_* MCP tools are exposed under the ${p} prefix and can be loaded on demand with ToolSearch.`,
        );
    }
    if (options.enableProgrammaticToolCalling === true) {
        discoveryLines.push(
            `Programmatic Tool Calling (PTC): when performing repetitive multi-file or multi-host inspections, batch them into a single ${p}ds_code_eval call instead of issuing many sequential tool calls.`,
        );
    }
    if (discoveryLines.length > 0) devshellSections.push(discoveryLines.join("\n"));

    const raw = devshellSections.join("\n\n");
    outerSections.push(
        options.wrapTag === false ? raw : `<devshell_context>\n${raw}\n</devshell_context>`,
    );
    return outerSections.join("\n\n");
}
