import type {
    DriverKind,
    ExecutionMode,
    McpToolExposureMode,
    MemoryRecord,
    ProjectAttachedEnvironment,
    TargetSpec,
} from "@portable-devshell/harness-contracts";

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

function formatMemorySection(memorySnippets?: readonly MemoryRecord[]): string | undefined {
    if (!memorySnippets || memorySnippets.length === 0) return undefined;
    const lines: string[] = [];
    for (const record of memorySnippets) {
        const content = record.content.trim();
        if (!content) continue;
        const title = record.title.trim();
        const tagLine = record.tags.length > 0 ? ` [${record.tags.join(", ")}]` : "";
        const heading = title ? `${title}${tagLine}: ` : "";
        lines.push(`- [${record.scope}/${record.key}] ${heading}${content}`);
    }
    if (lines.length === 0) return undefined;
    return `## Relevant Memory\n${lines.join("\n")}`;
}

function normalizeRemoteAttachedEnvironments(
    attachedEnvironments: readonly ProjectAttachedEnvironment[] | undefined,
    primaryInstance: string,
): readonly ProjectAttachedEnvironment[] {
    if (!attachedEnvironments || attachedEnvironments.length === 0) return [];
    const seen = new Set<string>();
    const remotes: ProjectAttachedEnvironment[] = [];
    for (const env of attachedEnvironments) {
        const instance = env.instance.trim();
        if (!instance || instance === primaryInstance || seen.has(instance)) continue;
        seen.add(instance);
        remotes.push({
            instance,
            ...(env.workspace?.trim() ? { workspace: env.workspace.trim() } : {}),
            ...(env.label?.trim() ? { label: env.label.trim() } : {}),
        });
    }
    return remotes;
}

function normalizeAvailableRemoteInstances(
    availableRemoteInstances: readonly string[] | undefined,
    primaryInstance: string,
): readonly string[] {
    if (!availableRemoteInstances || availableRemoteInstances.length === 0) return [];
    const seen = new Set<string>();
    const remotes: string[] = [];
    for (const raw of availableRemoteInstances) {
        const name = raw.trim();
        if (!name || name === primaryInstance || seen.has(name)) continue;
        seen.add(name);
        remotes.push(name);
    }
    return remotes;
}

export function buildDevShellContextBlock(
    options: BuildDevShellContextOptions,
): string | undefined {
    const outerSections: string[] = [];

    const trimmedInstructions = options.projectInstructions?.trim();
    if (trimmedInstructions) {
        outerSections.push(`## Project Instructions\n${trimmedInstructions}`);
    }

    const trimmedBotPrompt = options.botSystemPrompt?.trim();
    if (trimmedBotPrompt) {
        outerSections.push(`## Bot Session Persona & Instructions\n${trimmedBotPrompt}`);
    }

    const trimmedBoundChannels = options.boundChannelSummary?.trim();
    if (trimmedBoundChannels) {
        outerSections.push(
            `## Bound Channels & Async Event Tools\n${trimmedBoundChannels}\nUse \`event_wait\` to block on background tasks, subagents, callbacks, or channel events; use \`trigger_upsert\` / \`trigger_list\` / \`trigger_delete\` to schedule timers, cron jobs, or callbacks into this session's message queue; use \`channel_reply\` / \`channel_send\` / \`channel_list\` to message bound channels.`,
        );
    }

    const memorySection = formatMemorySection(options.memorySnippets);
    if (memorySection) {
        outerSections.push(memorySection);
    }

    // In `devshell-disabled`, NEVER emit DevShell routing, attached environments,
    // `ds_*` tool guidance, tool discovery, or PTC guidance.
    if (options.executionMode === "devshell-disabled") {
        return outerSections.length > 0 ? outerSections.join("\n\n") : undefined;
    }

    const p = options.mcpToolPrefix ?? "";
    const primaryInstance = options.target.instance.trim();
    const primaryTargetLabel = `${primaryInstance}:${options.target.path}`;
    const devshellSections: string[] = [];

    if (options.executionMode === "devshell-strict") {
        const lines: string[] = [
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

    const remoteAttached = normalizeRemoteAttachedEnvironments(
        options.attachedEnvironments,
        primaryInstance,
    );
    const remoteAvailable = normalizeAvailableRemoteInstances(
        options.availableRemoteInstances,
        primaryInstance,
    );

    const routingLines: string[] = [
        "Omit `instance` for the primary local workspace; NEVER pass a filesystem path as `instance`.",
    ];
    if (remoteAttached.length > 0) {
        const envLines = remoteAttached.map((env) => {
            const labelPart = env.label ? ` (${env.label})` : "";
            const workspacePart = env.workspace ? `: workspace=${env.workspace}` : "";
            return `- \`${env.instance}\`${labelPart}${workspacePart}`;
        });
        devshellSections.push(
            `## Attached Environments\n${envLines.join("\n")}\n${routingLines[0]}`,
        );
    } else if (remoteAvailable.length > 0) {
        routingLines.push(
            `Available remote DevShell instances (pass as instance=..., or call ${p}ds_instance_list): ${remoteAvailable.join(", ")}`,
        );
        devshellSections.push(routingLines.join("\n"));
    } else {
        devshellSections.push(routingLines[0]);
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

    if (discoveryLines.length > 0) {
        devshellSections.push(discoveryLines.join("\n"));
    }

    const rawDevShellBlock = devshellSections.join("\n\n");
    const wrappedDevShellBlock =
        options.wrapTag === false
            ? rawDevShellBlock
            : `<devshell_context>\n${rawDevShellBlock}\n</devshell_context>`;

    outerSections.push(wrappedDevShellBlock);
    return outerSections.join("\n\n");
}
