import type { JsonValue } from "../../types/Json.js";
import { compactProcessModelOutput } from "../process/ModelOutput.js";
import type { AgentTaskHandleRegistry } from "./AgentTaskHandles.js";
import { compactModelInputSchema } from "./SchemaCompaction.js";

export interface AgentToolDefinitionLike {
    readonly _meta?: JsonValue;
    readonly description: string;
    readonly inputSchema: JsonValue;
    readonly name: string;
}

export interface AgentModelToolDefinitionLike {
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

const CONSUMER_ONLY_INPUT_PROPERTIES = new Set([
    "ctxId",
    "explanation",
    "instance",
    "purpose",
]);

const REMOTE_CONSUMER_ONLY_INPUT_PROPERTIES = new Set([
    "ctxId",
    "explanation",
    "purpose",
]);

const TOOL_INTERNAL_INPUT_PROPERTIES = new Map<string, ReadonlySet<string>>([
    ["file_edit", new Set(["resultDetail"])],
    ["task_manage", new Set(["cols", "rows", "shell"])],
]);

const TASK_HANDLE_TOOL_NAMES = new Set([
    "task_input",
    "task_inspect",
    "task_manage",
]);

const REMOTE_INSTANCE_INPUT_DESCRIPTION =
    "Remote instance (defaults to remote home; pass explicit path/cwd).";

const MAX_MODEL_TOOL_RESULT_CHARACTERS = 12_000;
const MAX_SEMANTIC_CONTENT_CHARACTERS = 9_000;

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

export function hasExplicitAgentTaskCursor(
    toolName: string,
    params: unknown,
): boolean {
    const normalized = stripDevshellPrefix(toolName);
    if (normalized !== "task_input") return false;
    if (typeof params !== "object" || params === null || Array.isArray(params)) {
        return false;
    }
    const cursor = (params as Record<string, unknown>).cursor;
    return typeof cursor === "string" && cursor.length > 0;
}

export function modelToolsUseTaskHandles(
    tools: readonly { readonly inputSchema: unknown; readonly name: string }[],
): boolean {
    const taskTool = tools.find((tool) =>
        TASK_HANDLE_TOOL_NAMES.has(stripDevshellPrefix(tool.name)),
    );
    if (taskTool === undefined) return false;
    const schema = taskTool.inputSchema;
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
        return false;
    }
    const properties = (schema as Record<string, unknown>).properties;
    if (
        typeof properties !== "object" ||
        properties === null ||
        Array.isArray(properties)
    ) {
        return false;
    }
    const taskProperty = (properties as Record<string, unknown>).task;
    return (
        typeof taskProperty === "object" &&
        taskProperty !== null &&
        !Array.isArray(taskProperty) &&
        (taskProperty as Record<string, unknown>).type === "integer"
    );
}

type AgentModelToolResultProjector = (
    value: Record<string, JsonValue>,
    semanticBudget: number,
    options: AgentModelToolResultProjectionOptions,
) => string;

interface CompactToolDescriptionSpec {
    readonly description: string;
    readonly taskHandleDescription?: string;
    readonly properties: Readonly<Record<string, string>>;
    readonly taskHandleProperties?: Readonly<Record<string, string>>;
}

interface AgentModelToolProjectionSpec {
    readonly compact?: CompactToolDescriptionSpec;
    readonly optional?: "codeMode" | "internal" | "remote";
    readonly projectResult: AgentModelToolResultProjector;
}

const AGENT_MODEL_TOOL_PROJECTIONS = new Map<
    string,
    AgentModelToolProjectionSpec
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
            projectResult: renderBashModelToolResult,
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
            projectResult: renderCodeEvalModelToolResult,
        },
    ],
    [
        "environ_info",
        {
            optional: "internal",
            projectResult: renderEnvironInfoModelToolResult,
        },
    ],
    [
        "environ_remote",
        {
            optional: "internal",
            projectResult: renderEnvironRemoteModelToolResult,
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
            projectResult: renderFileEditModelToolResult,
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
            projectResult: renderFileGlobModelToolResult,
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
                    paths: "Default ['./'].",
                    pattern: "Required without cursor.",
                    startLine: "Single exact file only.",
                    syntax: "Default regex.",
                },
            },
            projectResult: renderFileGrepModelToolResult,
        },
    ],
    [
        "file_read",
        {
            compact: {
                description:
                    "Read files or retained tool outputs. Default content prefixes 'N:' and establishes file_edit coverage; view=raw returns exact unnumbered text.",
                properties: {
                    files: "",
                    path: "",
                    selector:
                        "Lines: N, N-M, N+count, comma ranges; :raw disables context expansion.",
                    view: "",
                },
            },
            projectResult: renderFileReadModelToolResult,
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
            projectResult: renderBashModelToolResult,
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
            projectResult: renderTaskInspectModelToolResult,
        },
    ],
    [
        "task_manage",
        {
            compact: {
                description:
                    "Manage tasks and persistent login shells (use bash_run for one-shot/services). Fields: list={}, create={name?,cwd?}, close={task} (async; re-check via list if still running).",
                properties: {
                    command: "",
                    cwd: "Working dir for create.",
                    name: "Terminal name (alnum/._-).",
                    task: "ID for close.",
                },
                taskHandleProperties: {
                    task: "Handle for close.",
                },
            },
            projectResult: renderTaskManageModelToolResult,
        },
    ],
]);

export function projectAgentModelTools(
    tools: readonly AgentToolDefinitionLike[],
    options: AgentModelToolProjectionOptions = {},
): AgentModelToolDefinitionLike[] {
    const codeMode = options.codeMode ?? true;
    const remoteManagement = options.remoteManagement ?? true;
    const taskHandles = options.taskHandles === true;
    return tools
        .filter((tool) => {
            const projection = AGENT_MODEL_TOOL_PROJECTIONS.get(tool.name);
            if (projection === undefined) return false;
            if (projection.optional === undefined) return true;
            if (projection.optional === "codeMode") return codeMode;
            return false;
        })
        .map((tool) => {
            const projection = AGENT_MODEL_TOOL_PROJECTIONS.get(tool.name);
            if (projection === undefined) {
                throw new Error(
                    `Missing Agent model tool projection: ${tool.name}`,
                );
            }
            const compact = projection.compact;
            const description =
                compact === undefined
                    ? tool.description
                    : taskHandles && compact.taskHandleDescription !== undefined
                      ? compact.taskHandleDescription
                      : compact.description;
            return {
                description,
                inputSchema: projectAgentModelInputSchema(
                    tool.name,
                    tool.inputSchema,
                    tool._meta,
                    compact,
                    remoteManagement,
                    taskHandles,
                ),
                name: tool.name,
            };
        });
}

export function prepareAgentModelToolInput(
    toolName: string,
    params: unknown,
    options: PrepareAgentModelToolInputOptions = {},
): JsonValue {
    const input = asJsonValue(params);
    if (input === null || Array.isArray(input) || typeof input !== "object") {
        return input;
    }
    const normalized = stripDevshellPrefix(toolName);
    if (normalized === "file_edit") {
        return { ...input, resultDetail: "diff" };
    }
    const taskHandles = options.taskHandles;
    if (taskHandles === undefined || !TASK_HANDLE_TOOL_NAMES.has(normalized)) {
        return input;
    }
    const updated: Record<string, JsonValue> = { ...input };
    const requestedInstance = normalizeRemoteHandleInstance(
        typeof updated.instance === "string" ? updated.instance : undefined,
        options.defaultInstance,
    );
    let resolvedHandle = undefined;
    if (updated.task !== undefined && updated.task !== null) {
        const resolved = taskHandles.resolveReference(
            updated.task,
            requestedInstance,
        );
        updated.task = resolved.taskId;
        resolvedHandle = resolved.handle;
        if (
            requestedInstance === undefined &&
            resolved.instance !== undefined
        ) {
            updated.instance = resolved.instance;
        }
    }
    if (normalized === "task_input") {
        if (updated.cursor === "") {
            delete updated.cursor;
        } else if (
            (updated.cursor === undefined || updated.cursor === null) &&
            resolvedHandle?.cursor !== undefined
        ) {
            updated.cursor = resolvedHandle.cursor;
        }
    }
    return updated;
}

export function projectAgentModelToolResult(
    toolName: string,
    value: JsonValue,
    options: AgentModelToolResultProjectionOptions = {},
): string {
    const maxCharacters =
        options.maxCharacters !== undefined &&
        Number.isSafeInteger(options.maxCharacters) &&
        options.maxCharacters > 0
            ? options.maxCharacters
            : MAX_MODEL_TOOL_RESULT_CHARACTERS;
    const semanticBudget = Math.min(
        MAX_SEMANTIC_CONTENT_CHARACTERS,
        Math.max(256, Math.floor(maxCharacters * 0.75)),
    );
    const projectionName = stripDevshellPrefix(toolName);
    const rendered = renderAgentModelToolResult(
        projectionName,
        value,
        semanticBudget,
        options,
    );
    const comments =
        isRecord(value) &&
        AGENT_MODEL_TOOL_PROJECTIONS.has(projectionName) &&
        Array.isArray(value.comment)
            ? value.comment.filter(
                  (entry): entry is string =>
                      typeof entry === "string" && entry.length > 0,
              )
            : [];
    // Preserve instructions before clipping routine output, but reserve the
    // task recovery metadata even when instructions exhaust the result budget.
    const advice =
        comments.length === 0 ? "" : `comment:\n${comments.join("\n")}\n`;
    const task =
        rendered.length + advice.length > maxCharacters
            ? retainedProcessRecovery(projectionName, value, options)
            : "";
    const remaining = maxCharacters - task.length - advice.length;
    return remaining <= 0
        ? `${task}${advice}[tool result omitted: comment exceeds the result budget]`
        : `${advice}${task}${limitModelToolResult(rendered, remaining)}`;
}

function retainedProcessRecovery(
    toolName: string,
    value: JsonValue,
    options: AgentModelToolResultProjectionOptions,
): string {
    if (
        (toolName !== "bash_run" &&
            toolName !== "task_input" &&
            toolName !== "task_manage") ||
        !isRecord(value)
    ) {
        return "";
    }
    const taskHandles = options.taskHandles;
    const updateCursor = options.updateCursor !== false;
    const handleInstance = normalizeRemoteHandleInstance(
        options.instance,
        options.defaultInstance,
    );
    const details =
        isRecord(value.error) && isRecord(value.error.details)
            ? value.error.details
            : undefined;
    if (typeof details?.taskId === "string") {
        const rawCursor =
            typeof details.cursor === "string" ? details.cursor : undefined;
        const displayId =
            taskHandles === undefined
                ? details.taskId
                : String(
                      taskHandles.register(
                          details.taskId,
                          rawCursor,
                          updateCursor,
                          handleInstance,
                      ).id,
                  );
        if (
            details.taskStart === "confirmed" ||
            details.taskStart === "unknown"
        ) {
            return `taskId=${displayId} taskStart=${details.taskStart}. Inspect the task; do not repeat the creation call.\n`;
        }
        return (
            [
                `taskId=${displayId}`,
                taskHandles === undefined && rawCursor !== undefined
                    ? `cursor=${JSON.stringify(rawCursor)}`
                    : undefined,
                "Observe the existing task with task_input; omit input to avoid replaying side effects.",
            ]
                .filter((line) => line !== undefined)
                .join("\n") + "\n"
        );
    }
    if (toolName !== "task_manage") {
        const projected = compactProcessModelOutput(value, true);
        const id = projected.task;
        if (typeof id !== "string") return "";
        const rawCursor =
            typeof projected.cursor === "string" ? projected.cursor : undefined;
        const displayId =
            taskHandles === undefined
                ? id
                : String(
                      taskHandles.register(
                          id,
                          rawCursor,
                          updateCursor,
                          handleInstance,
                      ).id,
                  );
        return (
            [
                handleInstance === undefined
                    ? "task=" + displayId
                    : `task=${displayId} instance=${handleInstance}`,
                field("termination", projected.termination),
                field("exitCode", projected.exitCode),
                field("termSignal", projected.termSignal),
                projected.detached === true ? "detached=true" : undefined,
                field("humanControl", projected.humanControl),
                field("alternateScreen", projected.alternateScreen),
                taskHandles === undefined && rawCursor !== undefined
                    ? "cursor=" + JSON.stringify(rawCursor)
                    : undefined,
                typeof projected.stdoutPath === "string"
                    ? "stdoutRecovery=" + projected.stdoutPath
                    : undefined,
                typeof projected.stderrPath === "string"
                    ? "stderrRecovery=" + projected.stderrPath
                    : undefined,
                field(
                    "stdoutArtifactTruncated",
                    projected.stdoutArtifactTruncated,
                ),
                field(
                    "stderrArtifactTruncated",
                    projected.stderrArtifactTruncated,
                ),
                ...(rawCursor !== undefined
                    ? [
                          "Observe the existing task with task_input; omit input to avoid replaying side effects.",
                      ]
                    : []),
            ]
                .filter((line) => line !== undefined)
                .join("\n") + "\n"
        );
    }
    const task = isRecord(value.task) ? value.task : undefined;
    const id = task?.id ?? value.taskId;
    if (typeof id !== "string") return "";
    const rawCursor =
        typeof value.cursor === "string" ? value.cursor : undefined;
    const displayId =
        taskHandles === undefined
            ? id
            : String(
                  taskHandles.register(
                      id,
                      rawCursor,
                      updateCursor,
                      handleInstance,
                  ).id,
              );
    return (
        [
            `taskId=${displayId}`,
            field("status", task?.status ?? task?.state ?? value.state),
            field("termination", value.termination),
            field("exitCode", value.exitCode),
            field("termSignal", value.termSignal),
            field("waitReason", value.waitReason),
            value.detached === true ? "detached=true" : undefined,
            value.killRequested === true ? "killRequested=true" : undefined,
            taskHandles === undefined && rawCursor !== undefined
                ? `cursor=${JSON.stringify(rawCursor)}`
                : undefined,
            typeof value.stdoutPath === "string"
                ? `stdoutRecovery=${value.stdoutPath}`
                : undefined,
            typeof value.stderrPath === "string"
                ? `stderrRecovery=${value.stderrPath}`
                : undefined,
            ...(rawCursor !== undefined
                ? [
                      "Observe the existing task with task_input; omit input to avoid replaying side effects.",
                  ]
                : []),
        ]
            .filter((line) => line !== undefined)
            .join("\n") + "\n"
    );
}

function projectAgentModelInputSchema(
    toolName: string,
    schema: JsonValue,
    meta: JsonValue | undefined,
    compact: CompactToolDescriptionSpec | undefined,
    remoteManagement: boolean,
    taskHandles: boolean,
): JsonValue {
    const allowInstance =
        remoteManagement &&
        toolName !== "code_eval" &&
        !toolName.startsWith("environ_");
    const consumerHidden = allowInstance
        ? REMOTE_CONSUMER_ONLY_INPUT_PROPERTIES
        : CONSUMER_ONLY_INPUT_PROPERTIES;
    const hidden = [
        ...consumerHidden,
        ...(TOOL_INTERNAL_INPUT_PROPERTIES.get(toolName) ?? []),
    ];
    const metaHints = readInputHints(meta);
    const inputHints: Record<string, string> = {
        ...metaHints,
        ...(compact?.properties ?? {}),
        ...(taskHandles ? (compact?.taskHandleProperties ?? {}) : {}),
        ...(allowInstance ? { instance: REMOTE_INSTANCE_INPUT_DESCRIPTION } : {}),
    };
    const compacted = compactModelInputSchema(schema, {
        dropRedundantConstraints: true,
        flattenOptionalNullables: true,
        hiddenInputProperties: hidden,
        inlineSingleUseObjectDefs: true,
        inputHints,
        preserveInputDescriptions: true,
        stripDefaults: true,
        stripUnlistedDescriptions: false,
    });
    const withRemote = allowInstance
        ? injectRemoteInstancePropertySchema(compacted)
        : compacted;
    if (!taskHandles || !TASK_HANDLE_TOOL_NAMES.has(toolName)) {
        return withRemote;
    }
    return projectTaskHandlePropertySchema(withRemote);
}

function injectRemoteInstancePropertySchema(schema: JsonValue): JsonValue {
    if (!isRecord(schema) || schema.type !== "object") return schema;
    const properties = isRecord(schema.properties) ? schema.properties : {};
    if (properties.instance !== undefined) return schema;
    return {
        ...schema,
        properties: {
            ...properties,
            instance: {
                description: REMOTE_INSTANCE_INPUT_DESCRIPTION,
                type: "string",
            },
        },
    };
}

function projectTaskHandlePropertySchema(schema: JsonValue): JsonValue {
    if (!isRecord(schema) || !isRecord(schema.properties)) return schema;
    const taskProp = schema.properties.task;
    if (!isRecord(taskProp)) return schema;
    const updatedTaskProp: Record<string, JsonValue> = {
        ...taskProp,
        type: "integer",
    };
    delete updatedTaskProp.minLength;
    delete updatedTaskProp.maxLength;
    return {
        ...schema,
        properties: {
            ...schema.properties,
            task: updatedTaskProp,
        },
    };
}

function readInputHints(
    meta: JsonValue | undefined,
): Readonly<Record<string, string>> {
    if (
        !isRecord(meta) ||
        !isRecord(meta.devshell) ||
        !isRecord(meta.devshell.mcp)
    ) {
        return {};
    }
    const inputHints = meta.devshell.mcp.inputHints;
    if (!isRecord(inputHints)) return {};
    return Object.fromEntries(
        Object.entries(inputHints).filter(
            (entry): entry is [string, string] =>
                typeof entry[1] === "string" && entry[1].length > 0,
        ),
    );
}

function renderAgentModelToolResult(
    toolName: string,
    value: JsonValue,
    semanticBudget: number,
    options: AgentModelToolResultProjectionOptions,
): string {
    if (!isRecord(value)) return renderToolResult(value);
    // Structured tool failures need their own path: a success projector such
    // as bash_run or task_input otherwise renders this error as empty output.
    if (isRecord(value.error)) {
        return `error=${renderToolResult(projectErrorForTaskHandles(value.error, options))}`;
    }
    return (
        AGENT_MODEL_TOOL_PROJECTIONS.get(toolName)?.projectResult(
            value,
            semanticBudget,
            options,
        ) ?? renderToolResult(value)
    );
}

function projectErrorForTaskHandles(
    error: Record<string, JsonValue>,
    options: AgentModelToolResultProjectionOptions,
): Record<string, JsonValue> {
    const taskHandles = options.taskHandles;
    if (taskHandles === undefined || !isRecord(error.details)) return error;
    const details = error.details;
    if (typeof details.taskId !== "string") return error;
    const rawCursor =
        typeof details.cursor === "string" ? details.cursor : undefined;
    const handleInstance = normalizeRemoteHandleInstance(
        options.instance,
        options.defaultInstance,
    );
    const handle = taskHandles.register(
        details.taskId,
        rawCursor,
        options.updateCursor !== false,
        handleInstance,
    );
    const projectedDetails: Record<string, JsonValue> = {
        ...details,
        taskId: handle.id,
    };
    if (rawCursor !== undefined) {
        delete projectedDetails.cursor;
    }
    return {
        ...error,
        details: projectedDetails,
    };
}

function renderFileEditModelToolResult(
    value: Record<string, JsonValue>,
): string {
    const operations = value.operations;
    if (!Array.isArray(operations)) return renderToolResult(value);
    const rendered = operations.map((operation) => {
        if (!isRecord(operation)) return renderToolResult(operation);
        const action =
            typeof operation.action === "string" ? operation.action : "edit";
        const path =
            typeof operation.path === "string" ? operation.path : "<unknown>";
        const status =
            typeof operation.status === "string" ? operation.status : "unknown";
        const added =
            typeof operation.addedLines === "number"
                ? `+${operation.addedLines}`
                : undefined;
        const removed =
            typeof operation.removedLines === "number"
                ? `-${operation.removedLines}`
                : undefined;
        const movedFrom =
            typeof operation.movedFrom === "string"
                ? `from=${operation.movedFrom}`
                : undefined;
        const summary = [action, path, status, added, removed, movedFrom]
            .filter(Boolean)
            .join(" ");
        const errorRecord = isRecord(operation.error)
            ? operation.error
            : undefined;
        const error =
            errorRecord === undefined
                ? undefined
                : [
                      typeof errorRecord.code === "string"
                          ? errorRecord.code
                          : "file.editFailed",
                      typeof errorRecord.message === "string"
                          ? errorRecord.message
                          : undefined,
                      errorRecord.retryable === true ? "retryable" : undefined,
                  ]
                      .filter(Boolean)
                      .join(": ");
        const errorDetails =
            errorRecord?.details === undefined
                ? undefined
                : `errorDetails=${previewText(renderToolResult(errorRecord.details), 1_000).text}`;
        return [
            summary,
            error === undefined ? undefined : `error=${error}`,
            errorDetails,
            operation.truncated === true ? "diffTruncated=true" : undefined,
        ]
            .filter(Boolean)
            .join("\n");
    });
    const records = operations.filter(isRecord);
    const summary = compactFields([
        `totalOperations=${operations.length}`,
        `appliedOperations=${records.filter((operation) => operation.status === "applied").length}`,
        `failedOperations=${records.filter((operation) => operation.status === "failed").length}`,
        `notExecutedOperations=${records.filter((operation) => operation.status === "not_executed").length}`,
    ]);
    // Put failures before routine details so the final head/tail limit cannot
    // hide the failed item in the middle of a large, stopped batch.
    const failures = operations.flatMap((operation, index) =>
        isRecord(operation) && operation.status === "failed"
            ? [rendered[index]!]
            : [],
    );
    const remaining = rendered.filter((_, index) => {
        const operation = operations[index]!;
        return !isRecord(operation) || operation.status !== "failed";
    });
    return [summary, ...failures, ...remaining].join("\n");
}

function renderBashModelToolResult(
    value: Record<string, JsonValue>,
    semanticBudget = MAX_SEMANTIC_CONTENT_CHARACTERS,
    options: AgentModelToolResultProjectionOptions = {},
): string {
    const taskHandles = options.taskHandles;
    const updateCursor = options.updateCursor !== false;
    const stdout = typeof value.stdout === "string" ? value.stdout : "";
    const stderr = typeof value.stderr === "string" ? value.stderr : "";
    const streams = [stdout.length > 0, stderr.length > 0].filter(Boolean).length;
    const streamBudget = Math.floor(
        semanticBudget / Math.max(streams, 1),
    );
    const stdoutPreview = previewText(stdout, streamBudget);
    const stderrPreview = previewText(stderr, streamBudget);
    const projected = compactProcessModelOutput({
        ...value,
        stdout: stdoutPreview.text,
        stderr: stderrPreview.text,
        stdoutTruncated: stdoutPreview.clipped || value.stdoutTruncated === true,
        stderrTruncated: stderrPreview.clipped || value.stderrTruncated === true,
    });
    const stdoutMissingRecovery =
        projected.stdoutPath === undefined &&
        projected.stdoutTruncated === true;
    const stderrMissingRecovery =
        projected.stderrPath === undefined &&
        projected.stderrTruncated === true;
    const rawTaskId =
        typeof projected.task === "string" ? projected.task : undefined;
    const rawCursor =
        typeof projected.cursor === "string" ? projected.cursor : undefined;
    const handleInstance = normalizeRemoteHandleInstance(
        options.instance,
        options.defaultInstance,
    );
    const handle =
        taskHandles !== undefined && rawTaskId !== undefined
            ? taskHandles.register(
                  rawTaskId,
                  rawCursor,
                  updateCursor,
                  handleInstance,
              )
            : undefined;
    const lines = [
        compactFields([
            field("termination", projected.termination),
            field("exitCode", projected.exitCode),
            field("termSignal", projected.termSignal),
            field("detached", projected.detached),
            field("durationMs", projected.durationMs),
        ]),
    ];
    if (stdout.length > 0) {
        lines.push(
            "stdout" +
                streamLabel(projected.stdoutBytes, value.stdoutTruncated) +
                ":\n" +
                stdoutPreview.text,
        );
    }
    if (stdoutMissingRecovery) {
        lines.push(
            stdoutPreview.clipped
                ? "stdoutProjectionClipped=true"
                : "stdoutTruncated=true",
        );
    }
    if (stderr.length > 0) {
        lines.push(
            "stderr" +
                streamLabel(projected.stderrBytes, value.stderrTruncated) +
                ":\n" +
                stderrPreview.text,
        );
    }
    if (stderrMissingRecovery) {
        lines.push(
            stderrPreview.clipped
                ? "stderrProjectionClipped=true"
                : "stderrTruncated=true",
        );
    }
    if (handle !== undefined) {
        lines.push(
            handle.instance === undefined
                ? `task=${handle.id}`
                : `task=${handle.id} instance=${handle.instance}`,
        );
    } else {
        if (rawTaskId !== undefined) lines.push("task=" + rawTaskId);
        if (projected.cursor !== undefined) {
            lines.push("cursor=" + JSON.stringify(projected.cursor));
        }
    }
    for (const key of [
        "humanControl",
        "alternateScreen",
        "waitReason",
        "stdoutArtifactTruncated",
        "stderrArtifactTruncated",
    ]) {
        const entry = field(key, projected[key]);
        if (entry !== undefined) lines.push(entry);
    }
    if (isRecord(projected.waitError)) {
        lines.push("waitError=" + JSON.stringify(projected.waitError));
    }
    if (typeof projected.stdoutPath === "string") {
        lines.push("stdoutRecovery=" + projected.stdoutPath);
    }
    if (typeof projected.stderrPath === "string") {
        lines.push("stderrRecovery=" + projected.stderrPath);
    }
    lines.push(...renderStringWarnings(projected.artifactWarnings));
    if (stdoutMissingRecovery || stderrMissingRecovery) {
        // Keep this at the tail with the continuation metadata, away from
        // the middle removed by the final size limit.
        lines.push(
            "Output is incomplete. Do not rerun the command or resend input to recover omitted output.",
        );
        if (rawTaskId !== undefined && rawCursor !== undefined) {
            lines.push(
                handle !== undefined
                    ? "Observe the existing task with task_input using its returned handle; omit input to avoid replaying side effects."
                    : "Observe the existing task with its returned ID and cursor; omit input to avoid replaying side effects.",
            );
        }
    }
    return lines.filter((line) => line.length > 0).join("\n");
}

function renderTaskInspectModelToolResult(
    value: Record<string, JsonValue>,
    _semanticBudget: number,
    options: AgentModelToolResultProjectionOptions = {},
): string {
    const taskHandles = options.taskHandles;
    if (taskHandles === undefined || typeof value.task !== "string") {
        return renderProcessModelToolResult(value);
    }
    const handleInstance = normalizeRemoteHandleInstance(
        options.instance,
        options.defaultInstance,
    );
    const handle = taskHandles.register(
        value.task,
        undefined,
        false,
        handleInstance,
    );
    return renderProcessModelToolResult({
        ...value,
        ...(handle.instance === undefined ? {} : { instance: handle.instance }),
        task: handle.id,
    });
}

function renderTaskManageModelToolResult(
    value: Record<string, JsonValue>,
    _semanticBudget: number,
    options: AgentModelToolResultProjectionOptions = {},
): string {
    const taskHandles = options.taskHandles;
    if (taskHandles === undefined) {
        return renderProcessModelToolResult(value);
    }
    const updateCursor = options.updateCursor !== false;
    const handleInstance = normalizeRemoteHandleInstance(
        options.instance,
        options.defaultInstance,
    );
    const projected: Record<string, JsonValue> = { ...value };
    if (Array.isArray(value.tasks)) {
        projected.tasks = value.tasks.map((entry) => {
            if (!isRecord(entry) || typeof entry.id !== "string") return entry;
            const handle = taskHandles.register(
                entry.id,
                undefined,
                false,
                handleInstance,
            );
            return { ...entry, id: handle.id };
        });
    }
    if (isRecord(value.task) && typeof value.task.id === "string") {
        const rawCursor =
            typeof value.cursor === "string" ? value.cursor : undefined;
        const handle = taskHandles.register(
            value.task.id,
            rawCursor,
            updateCursor,
            handleInstance,
        );
        projected.task = { ...value.task, id: handle.id };
        if (rawCursor !== undefined) {
            delete projected.cursor;
        }
    }
    if (typeof value.taskId === "string") {
        const handle = taskHandles.register(
            value.taskId,
            undefined,
            false,
            handleInstance,
        );
        projected.taskId = handle.id;
    }
    if (handleInstance !== undefined) {
        projected.instance = handleInstance;
    }
    return renderProcessModelToolResult(projected);
}

function normalizeRemoteHandleInstance(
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

function renderFileReadModelToolResult(
    value: Record<string, JsonValue>,
): string {
    const files = Array.isArray(value.files)
        ? value.files.filter(isRecord)
        : undefined;
    if (files === undefined) return renderToolResult(value);
    if (files.length === 0) return "No files returned.";
    const contentBudget = Math.max(
        80,
        Math.floor(MAX_SEMANTIC_CONTENT_CHARACTERS / files.length),
    );
    return files
        .map((file) => {
            const path =
                typeof file.path === "string" ? file.path : "<unknown>";
            const error = isRecord(file.error) ? file.error : undefined;
            if (error !== undefined) {
                const code =
                    typeof error.code === "string"
                        ? error.code
                        : "file.readFailed";
                const message =
                    typeof error.message === "string"
                        ? error.message
                        : renderCompactRecord(error);
                return `file=${path}\nerror=${code}${message.length === 0 ? "" : `: ${message}`}`;
            }
            const view = typeof file.view === "string" ? file.view : "unknown";
            const header = compactFields([
                `file=${path}`,
                `view=${view}`,
                field("language", file.language),
                field("parseStatus", file.parseStatus),
            ]);
            if (view === "metadata" && isRecord(file.metadata)) {
                return `${header}\nmetadata=${renderCompactRecord(file.metadata)}`;
            }
            const content =
                typeof file.content === "string" ? file.content : "";
            const preview = previewText(content, contentBudget);
            const continuation =
                typeof file.nextSelector === "string"
                    ? `nextSelector=${file.nextSelector}; continue with file_read on ${path}`
                    : preview.clipped
                      ? `projectionClipped=true; re-read ${path} with a narrower selector`
                      : undefined;
            return [
                header,
                preview.text,
                file.truncated === true ? "workerTruncated=true" : undefined,
                continuation,
            ]
                .filter(
                    (line): line is string =>
                        typeof line === "string" && line.length > 0,
                )
                .join("\n");
        })
        .join("\n\n");
}

function renderFileGlobModelToolResult(
    value: Record<string, JsonValue>,
): string {
    const entries = Array.isArray(value.entries)
        ? value.entries.filter(isRecord)
        : undefined;
    if (entries === undefined) return renderToolResult(value);
    if (entries.length === 0) {
        return typeof value.nextCursor === "string"
            ? `No entries in this page.\nnextCursor=${value.nextCursor}; continue with file_glob cursor only`
            : "No entries.";
    }
    const rendered = entries
        .map((entry) => {
            const path =
                typeof entry.path === "string" ? entry.path : "<unknown>";
            return entry.type === "directory" ? `${path}/` : path;
        })
        .join("\n");
    const preview = previewText(rendered, MAX_SEMANTIC_CONTENT_CHARACTERS);
    const lines = [preview.text];
    if (preview.clipped) {
        lines.push(
            "projectionClipped=true; rerun file_glob with narrower patterns if omitted paths are required",
        );
    }
    if (typeof value.nextCursor === "string") {
        lines.push(
            `nextCursor=${value.nextCursor}; continue with file_glob cursor only`,
        );
    }
    return lines.filter((line) => line.length > 0).join("\n");
}

function renderFileGrepModelToolResult(
    value: Record<string, JsonValue>,
): string {
    const files = Array.isArray(value.files)
        ? value.files.filter(isRecord)
        : undefined;
    if (files === undefined) return renderToolResult(value);
    if (files.length === 0) {
        return typeof value.nextCursor === "string"
            ? `No matches in this page.\nnextCursor=${value.nextCursor}; continue with file_grep cursor only`
            : "No matches.";
    }
    const contentBudget = Math.max(
        80,
        Math.floor(MAX_SEMANTIC_CONTENT_CHARACTERS / files.length),
    );
    const sections = files.map((file) => {
        const path = typeof file.path === "string" ? file.path : "<unknown>";
        const content = typeof file.content === "string" ? file.content : "";
        const preview = previewText(content, contentBudget);
        const continuation =
            typeof file.nextLine === "number"
                ? `nextLine=${file.nextLine}; continue file_grep against exact path ${path}`
                : preview.clipped
                  ? `projectionClipped=true; use file_read on ${path} or rerun file_grep against that exact path`
                  : undefined;
        return [
            `file=${path}`,
            preview.text,
            file.truncated === true ? "workerTruncated=true" : undefined,
            continuation,
        ]
            .filter(
                (line): line is string =>
                    typeof line === "string" && line.length > 0,
            )
            .join("\n");
    });
    if (typeof value.nextCursor === "string") {
        sections.push(
            `nextCursor=${value.nextCursor}; continue with file_grep cursor only`,
        );
    }
    return sections.join("\n\n");
}

function renderEnvironInfoModelToolResult(
    value: Record<string, JsonValue>,
): string {
    const lines: string[] = [];
    if (typeof value.ctxId === "string" && value.ctxId.length > 0) {
        lines.push(`ctxId=${value.ctxId}`);
    }
    const extras = Object.entries(value).filter(
        ([key]) => key !== "ctxId" && key !== "comment",
    );
    for (const [key, entry] of extras) {
        const scalar = field(key, entry);
        if (scalar !== undefined) {
            lines.push(scalar);
        } else if (entry !== undefined) {
            lines.push(`${key}=${JSON.stringify(entry)}`);
        }
    }
    return lines.length === 0 ? "ok" : lines.join("\n");
}

function renderEnvironRemoteModelToolResult(
    value: Record<string, JsonValue>,
): string {
    const lines: string[] = [];
    const header = compactFields([
        field("command", value.command),
        field("ctxId", value.ctxId),
    ]);
    if (header.length > 0) lines.push(header);
    if (typeof value.message === "string" && value.message.length > 0) {
        lines.push(value.message);
    }
    if (value.details !== undefined) {
        const detailsText =
            typeof value.details === "string"
                ? value.details
                : JSON.stringify(value.details);
        lines.push(
            previewText(detailsText, MAX_SEMANTIC_CONTENT_CHARACTERS).text,
        );
    }
    return lines.length === 0 ? renderToolResult(value) : lines.join("\n");
}

function renderCodeEvalModelToolResult(
    value: Record<string, JsonValue>,
): string {
    if (value.mode === "describe") {
        const namespaces = stringArray(value.namespaces);
        const dts = typeof value.dts === "string" ? value.dts : "";
        const preview = previewText(dts, MAX_SEMANTIC_CONTENT_CHARACTERS);
        const lines: string[] = [];
        if (namespaces.length > 0) lines.push(`namespaces=${namespaces.join(",")}`);
        if (preview.text.length > 0) lines.push(preview.text);
        if (preview.clipped) lines.push("projectionClipped=true");
        return lines.length === 0 ? "(empty)" : lines.join("\n");
    }

    if (value.mode === "eval") {
        const meta = isRecord(value.meta) ? value.meta : undefined;
        const header = compactFields([
            field("durationMs", meta?.durationMs),
            field("toolCalls", meta?.toolCalls),
            meta?.truncatedLogs === true ? "truncatedLogs=true" : undefined,
            meta?.truncatedValue === true ? "truncatedValue=true" : undefined,
        ]);

        const logLines = Array.isArray(value.logs)
            ? value.logs
                  .filter(isRecord)
                  .map((entry) => {
                      const level =
                          typeof entry.level === "string" ? entry.level : "log";
                      const text =
                          typeof entry.text === "string" ? entry.text : "";
                      return `[${level}] ${text}`;
                  })
            : [];

        const hasValue = value.hasValue === true && value.value !== undefined;
        const rawValue = !hasValue
            ? ""
            : typeof value.value === "string"
              ? value.value
              : JSON.stringify(value.value);

        const logBudget = hasValue
            ? Math.floor(MAX_SEMANTIC_CONTENT_CHARACTERS * 0.35)
            : MAX_SEMANTIC_CONTENT_CHARACTERS;
        const logText = logLines.join("\n");
        const clippedLogs =
            logLines.length > 0 ? previewText(logText, logBudget) : undefined;
        const valueBudget = Math.max(
            512,
            MAX_SEMANTIC_CONTENT_CHARACTERS - (clippedLogs?.text.length ?? 0),
        );
        const clippedValue = hasValue
            ? previewText(rawValue, valueBudget)
            : undefined;

        const sections: string[] = [];
        if (header.length > 0) sections.push(header);
        const hasLogs = clippedLogs !== undefined && clippedLogs.text.length > 0;
        if (hasLogs) {
            sections.push(`logs:\n${clippedLogs.text}`);
            if (clippedLogs.clipped) sections.push("logsProjectionClipped=true");
        }
        if (clippedValue !== undefined) {
            sections.push(hasLogs ? `---\n${clippedValue.text}` : clippedValue.text);
            if (clippedValue.clipped) {
                sections.push("valueProjectionClipped=true");
            }
        }
        return sections.length === 0 ? "(no output)" : sections.join("\n");
    }

    return renderToolResult(value);
}

function stripDevshellPrefix(toolName: string): string {
    return toolName.startsWith("devshell_")
        ? toolName.slice("devshell_".length)
        : toolName;
}

function renderStringWarnings(value: JsonValue | undefined): string[] {
    return stringArray(value).map((warning) => `warning=${warning}`);
}

function renderCompactRecord(value: Record<string, JsonValue>): string {
    return JSON.stringify(value);
}

function streamLabel(
    bytes: JsonValue | undefined,
    truncated: JsonValue | undefined,
): string {
    const attributes = [
        typeof bytes === "number" ? `${bytes} bytes` : undefined,
        truncated === true ? "worker-truncated" : undefined,
    ].filter(Boolean);
    return attributes.length === 0 ? "" : ` (${attributes.join(", ")})`;
}

function stringArray(value: JsonValue | undefined): string[] {
    return Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : [];
}

function compactFields(values: Array<string | undefined>): string {
    return values
        .filter(
            (value): value is string => value !== undefined && value.length > 0,
        )
        .join(" ");
}

function field(
    name: string,
    value: JsonValue | undefined,
): string | undefined {
    return typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
        ? `${name}=${String(value)}`
        : undefined;
}

function previewText(
    value: string,
    maxCharacters: number,
): { clipped: boolean; text: string } {
    if (value.length <= maxCharacters) return { clipped: false, text: value };
    const marker = `\n... [semantic preview clipped: ${value.length} characters total] ...\n`;
    const retainedCharacters = Math.max(maxCharacters - marker.length, 0);
    const headCharacters = Math.ceil(retainedCharacters / 2);
    const tailCharacters = retainedCharacters - headCharacters;
    return {
        clipped: true,
        text: `${value.slice(0, headCharacters)}${marker}${tailCharacters === 0 ? "" : value.slice(-tailCharacters)}`,
    };
}

function limitModelToolResult(
    value: string,
    maxCharacters = MAX_MODEL_TOOL_RESULT_CHARACTERS,
): string {
    if (value.length <= maxCharacters) return value;
    const marker = `\n... [tool result truncated: ${value.length} characters total] ...\n`;
    if (marker.length > maxCharacters) {
        return "[tool result omitted]".slice(0, maxCharacters);
    }
    const retainedCharacters = Math.max(0, maxCharacters - marker.length);
    const headCharacters = Math.ceil(retainedCharacters / 2);
    const tailCharacters = retainedCharacters - headCharacters;
    return `${value.slice(0, headCharacters)}${marker}${tailCharacters === 0 ? "" : value.slice(-tailCharacters)}`;
}

function asJsonValue(value: unknown): JsonValue {
    if (!isJsonValue(value)) {
        throw new TypeError("Agent tool arguments are not JSON serializable.");
    }
    return value;
}

function isJsonValue(value: unknown): value is JsonValue {
    if (
        value === null ||
        typeof value === "string" ||
        typeof value === "boolean"
    ) {
        return true;
    }
    if (typeof value === "number") return Number.isFinite(value);
    if (Array.isArray(value)) return value.every(isJsonValue);
    if (typeof value !== "object") return false;
    return Object.values(value as Record<string, unknown>).every(isJsonValue);
}

function isRecord(
    value: JsonValue | undefined,
): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function renderToolResult(value: JsonValue): string {
    return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function renderProcessModelToolResult(
    value: Record<string, JsonValue>,
): string {
    return JSON.stringify(value, null, 2);
}
