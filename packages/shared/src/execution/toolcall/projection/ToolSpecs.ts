import type { JsonValue } from "../../../types/Json.js";
import type { AgentTaskHandleRegistry } from "../AgentTaskHandles.js";

export interface AgentToolDefinitionLike {
    readonly _meta?: JsonValue;
    readonly description: string;
    readonly inputSchema: JsonValue;
    readonly name: string;
}

export interface AgentModelToolDefinitionLike {
    readonly _meta?: JsonValue;
    readonly description: string;
    readonly inputSchema: JsonValue;
    readonly name: string;
}

export interface AgentModelToolProjectionOptions {
    /** Expose DevShell Code Mode (`code_eval`) alongside the core workspace tools (default: `true`). */
    readonly codeMode?: boolean;
    /** Retain/inject the optional `instance` routing parameter on Worker tools (default: `true`). `environ_remote` is always hidden on auto-managed surfaces. */
    readonly remoteManagement?: boolean;
    /**
     * Expose short numeric task handles (`1`, `2`, ...) and harness-managed
     * default cursors for `bash_run` / `task_input` / `task_inspect` / `task_manage`.
     */
    readonly taskHandles?: boolean;
}

export interface PrepareAgentModelToolInputOptions {
    /** Session's primary instance name, used to normalize explicit primary `instance` arguments. */
    readonly defaultInstance?: string;
    /** Optional per-session registry for resolving short task handles and default cursors. */
    readonly taskHandles?: AgentTaskHandleRegistry;
}

export interface AgentModelToolResultProjectionOptions {
    /** Session's primary instance name, used to normalize remote vs primary task handle scoping. */
    readonly defaultInstance?: string;
    /** Target instance that executed this tool call (when targeting a remote instance). */
    readonly instance?: string;
    /** Optional maximum output character budget (defaults to 12,000). */
    readonly maxCharacters?: number;
    /** Optional per-session registry for projecting short task handles and updating default cursors. */
    readonly taskHandles?: AgentTaskHandleRegistry;
    /**
     * Whether a returned cursor updates the registry's default cursor.
     * Defaults to `true`; pass `false` for progress frames or explicit-cursor reads.
     */
    readonly updateCursor?: boolean;
}

export interface CompactToolDescriptionSpec {
    readonly description: string;
    readonly taskHandleDescription?: string;
    readonly properties: Readonly<Record<string, string>>;
    readonly taskHandleProperties?: Readonly<Record<string, string>>;
}

export interface AgentToolSpec {
    readonly compact?: CompactToolDescriptionSpec;
    readonly defaultInputOverrides?: Readonly<Record<string, JsonValue>>;
    readonly internalInputProperties?: ReadonlySet<string>;
    readonly optional?: "codeMode" | "internal" | "remote";
    readonly supportsRemoteInstance: boolean;
    readonly supportsTaskHandles: boolean;
}

export interface FileEditOperationsSummary {
    readonly totalOperations: number;
    readonly appliedOperations: number;
    readonly failedOperations: number;
    readonly notExecutedOperations: number;
    readonly addedLines: number;
    readonly removedLines: number;
    readonly failures: string[];
}

export interface SummarizeFileEditOperationsOptions {
    readonly maxFailurePartLength?: number;
    readonly maxFailures?: number;
    readonly sanitize?: (value: string) => string;
}

export const CONSUMER_ONLY_INPUT_PROPERTIES: ReadonlySet<string> = new Set([
    "ctxId",
    "explanation",
    "instance",
    "purpose",
]);

export const REMOTE_CONSUMER_ONLY_INPUT_PROPERTIES: ReadonlySet<string> =
    new Set(["ctxId", "explanation", "purpose"]);

export const REMOTE_INSTANCE_INPUT_DESCRIPTION =
    "Remote instance (defaults to remote home; pass explicit path/cwd).";

export const MAX_MODEL_TOOL_RESULT_CHARACTERS = 12_000;
export const MAX_SEMANTIC_CONTENT_CHARACTERS = 9_000;

export const AGENT_TOOL_SPECS: ReadonlyMap<string, AgentToolSpec> = new Map<
    string,
    AgentToolSpec
>([
    [
        "bash_run",
        {
            compact: {
                description:
                    "Run a non-login shell command. Returns exitCode, or running task ID + cursor without stopping it. Run long-lived services in foreground with short waitMs (not '&'); stop with task_manage(close). Retained output paths are readable via file_read.",
                taskHandleDescription:
                    "Run a non-login shell command. Returns exitCode, or a running task handle without stopping it. Run long-lived services in foreground with short waitMs (not '&'); stop with task_manage(close). Retained output paths are readable via file_read.",
                properties: {
                    command: "Shell command.",
                    cwd: "Workspace-relative or absolute directory.",
                    env: "Env overrides; null unsets.",
                    pty: "Allocate 120x36 PTY for interactive input.",
                    waitMs: "Sync wait ms (default 10000; >=180000 detaches to durable Wait).",
                },
            },
            supportsRemoteInstance: true,
            supportsTaskHandles: false,
        },
    ],
    [
        "code_eval",
        {
            compact: {
                description:
                    "Run JS in QuickJS sandbox with global `devshell` (top-level await, last expr returns). Prefer for chaining >=2 steps, filtering large outputs, concurrent Promise.all, or remote MCP (`devshell.mcp(p)`). Shapes: `devshell.file.glob`->{entries}, `devshell.file.read({files:[{path,view:'raw'}]})`->{files:[{path,content}]}, `devshell.bash.run`->{stdout,stderr,exitCode}, `devshell.mcp(p).<tool>(args)`->{content,structuredContent?}. Pass `describe` instead of `source` for `.d.ts` docs.",
                properties: {
                    describe:
                        "Namespace ('' overview, 'file', 'file.read', 'mcp') for .d.ts.",
                    filter: "Substring filter for describe.",
                    source: "JS code to run.",
                    timeoutMs: "Default 120000.",
                },
            },
            optional: "codeMode",
            supportsRemoteInstance: false,
            supportsTaskHandles: false,
        },
    ],
    [
        "environ_info",
        {
            optional: "internal",
            supportsRemoteInstance: false,
            supportsTaskHandles: false,
        },
    ],
    [
        "environ_remote",
        {
            optional: "internal",
            supportsRemoteInstance: false,
            supportsTaskHandles: false,
        },
    ],
    [
        "file_edit",
        {
            compact: {
                description:
                    "Apply one ordered multi-file change set; stops on first failure. Update patches match exact context (3-way merge on concurrent edits if read); Rewrite/Delete require prior read.",
                properties: {
                    changes:
                        "*** Begin Patch / *** End Patch with *** Add/Update/Delete/Rewrite File: (Add/Rewrite: + on every line or raw text; Update: optional *** Move to: and @@ or @@ <exact preceding line> hunks with space/-/+ lines strictly after the anchor, optional *** Beginning/End of File).",
                },
            },
            defaultInputOverrides: { resultDetail: "diff" },
            internalInputProperties: new Set(["resultDetail"]),
            supportsRemoteInstance: true,
            supportsTaskHandles: false,
        },
    ],
    [
        "file_glob",
        {
            compact: {
                description:
                    "Find files/dirs by path or glob. Pass cursor alone for next page.",
                properties: {
                    cursor: "Next page cursor (omit other fields).",
                    gitignore: "Default true.",
                    hidden: "Default true.",
                    maxDepth: "",
                    patterns: "Paths/globs (required without cursor).",
                    type: "Default any.",
                },
            },
            supportsRemoteInstance: true,
            supportsTaskHandles: false,
        },
    ],
    [
        "file_grep",
        {
            compact: {
                description:
                    "Search text across files/dirs/globs (establishes file_edit coverage). Continue file truncation with startLine, pages with cursor alone.",
                properties: {
                    caseSensitive: "Default true.",
                    context: "",
                    cursor: "Next page cursor (omit other fields).",
                    gitignore: "Default true.",
                    hidden: "Default true.",
                    maxMatchesPerFile: "1-500.",
                    outputMode: "",
                    paths: "Default ['./'].",
                    pattern: "Required without cursor.",
                    startLine: "Single exact file only.",
                    syntax: "Default regex.",
                },
            },
            supportsRemoteInstance: true,
            supportsTaskHandles: false,
        },
    ],
    [
        "file_read",
        {
            compact: {
                description:
                    "Read text/code, images (PNG/JPEG/WebP/GIF), PDFs, .ipynb, or retained outputs. Default text prefixes 'N:' (file_edit coverage); view=raw omits numbers.",
                properties: {
                    files: "",
                    path: "",
                    selector:
                        "Text lines (N, N-M, N+count, comma; :raw) or PDF pages (1-5, 3,7).",
                    view: "",
                },
            },
            supportsRemoteInstance: true,
            supportsTaskHandles: false,
        },
    ],
    [
        "task_input",
        {
            compact: {
                description:
                    "Poll output from a pipe/PTY task (omit input), or send tmux send-keys tokens to a running PTY and wait. Pass cursor when polling to avoid replaying from byte 0.",
                taskHandleDescription:
                    "Poll incremental output from a pipe/PTY task (omit input), or send tmux send-keys tokens to a running PTY and wait.",
                properties: {
                    cursor:
                        "Opaque cursor from prior output; omit on write to anchor at tail.",
                    input: "tmux send-keys token array (no implicit spaces); exact keys (Enter, Tab, BTab, Space, BSpace, Escape, Up/Down/Left/Right, Home/End, PPage/NPage, Insert/Delete, F1-F12, C-c/M-x/S-Up) encode to bytes, others write verbatim UTF-8. Omit to poll.",
                    literal:
                        "Write tokens verbatim, no key lookup (tmux send-keys -l).",
                    task: "Task or terminal ID.",
                    untilExit: "Wait until non-persistent task exits.",
                    waitMs: "Max wait ms (default 5000; without untilExit returns early after 150ms quiet once non-echo output arrives; sync cap 120000; untilExit>=120000 detaches).",
                },
                taskHandleProperties: {
                    cursor:
                        'Optional cursor; omit for managed incremental read, or pass "" to replay from start.',
                    task: "Task handle.",
                },
            },
            supportsRemoteInstance: true,
            supportsTaskHandles: true,
        },
    ],
    [
        "task_inspect",
        {
            compact: {
                description:
                    "PTY-only: read current visible terminal screen without advancing cursors (use task_input for pipe tasks).",
                properties: {
                    task: "PTY task/terminal ID.",
                },
                taskHandleProperties: {
                    task: "PTY task handle.",
                },
            },
            supportsRemoteInstance: true,
            supportsTaskHandles: true,
        },
    ],
    [
        "task_manage",
        {
            compact: {
                description:
                    "Manage tasks & persistent login shells (use bash_run for one-shot/services). list={state?,cwd?}, create={name?,cwd?}, close={task} (async; re-check via list).",
                properties: {
                    command: "",
                    cwd: "Dir (create) or prefix (list).",
                    name: "Terminal name (alnum/._-).",
                    state: "",
                    task: "ID for close.",
                },
                taskHandleProperties: {
                    task: "Handle for close.",
                },
            },
            internalInputProperties: new Set(["cols", "rows", "shell"]),
            supportsRemoteInstance: true,
            supportsTaskHandles: true,
        },
    ],
]);

function isEnvFlagDisabled(raw: string | undefined): boolean {
    const normalized = raw?.trim().toLowerCase();
    return (
        normalized === "0" ||
        normalized === "false" ||
        normalized === "no" ||
        normalized === "off"
    );
}

export function isAgentCodeModeEnabled(
    environment: NodeJS.ProcessEnv = process.env,
): boolean {
    return !isEnvFlagDisabled(environment.DEVSHELL_AGENT_CODE_MODE);
}

export function isAgentRemoteEnabled(
    environment: NodeJS.ProcessEnv = process.env,
): boolean {
    return !isEnvFlagDisabled(environment.DEVSHELL_AGENT_REMOTE);
}

export function stripDevshellPrefix(toolName: string): string {
    return toolName.startsWith("devshell_")
        ? toolName.slice("devshell_".length)
        : toolName;
}

export function toolSupportsRemoteInstance(toolName: string): boolean {
    const normalized = stripDevshellPrefix(toolName);
    const spec = AGENT_TOOL_SPECS.get(normalized);
    if (spec !== undefined) {
        return spec.supportsRemoteInstance;
    }
    return normalized !== "code_eval" && !normalized.startsWith("environ_");
}

export function toolSupportsTaskHandles(toolName: string): boolean {
    const normalized = stripDevshellPrefix(toolName);
    return AGENT_TOOL_SPECS.get(normalized)?.supportsTaskHandles === true;
}

export function normalizeRemoteHandleInstance(
    instance: string | undefined,
    defaultInstance?: string,
): string | undefined {
    if (typeof instance !== "string") return undefined;
    const trimmed = instance.trim();
    if (trimmed.length === 0) return undefined;
    if (defaultInstance !== undefined && trimmed === defaultInstance.trim()) {
        return undefined;
    }
    return trimmed;
}

export function summarizeFileEditOperations(
    operations: readonly unknown[],
    options: SummarizeFileEditOperationsOptions = {},
): FileEditOperationsSummary {
    const maxFailures = options.maxFailures ?? 5;
    const maxFailurePartLength = options.maxFailurePartLength ?? 300;
    const sanitize = options.sanitize ?? ((value: string) => value);
    const records = operations.filter(isUnknownRecord);
    const failed = records.filter((item) => item.status === "failed");
    const sumNumericField = (key: string): number =>
        records.reduce(
            (sum, item) =>
                sum +
                (typeof item[key] === "number" && Number.isFinite(item[key])
                    ? item[key]
                    : 0),
            0,
        );
    return {
        totalOperations: records.length,
        appliedOperations: records.filter((item) => item.status === "applied")
            .length,
        failedOperations: failed.length,
        notExecutedOperations: records.filter(
            (item) => item.status === "notExecuted",
        ).length,
        addedLines: sumNumericField("addedLines"),
        removedLines: sumNumericField("removedLines"),
        failures: failed.slice(0, maxFailures).map((item) => {
            const error = isUnknownRecord(item.error) ? item.error : {};
            return [
                item.path,
                error.message ?? error.code ?? "This operation failed",
            ]
                .filter((value): value is string => typeof value === "string")
                .map((value) => sanitize(value).slice(0, maxFailurePartLength))
                .join(": ");
        }),
    };
}

export function isRecord(
    value: JsonValue | undefined,
): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
