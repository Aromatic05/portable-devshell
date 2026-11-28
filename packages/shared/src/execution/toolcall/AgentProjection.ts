import type { JsonValue } from "../../types/Json.js";
import {
    compactProcessModelOutput,
    processModelOutputHint,
} from "../process/ModelOutput.js";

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
    /** Expose DevShell Code Mode (`code_eval`) alongside the core workspace tools. */
    readonly codeMode?: boolean;
    /** Expose remote instance management (`environ_remote`) and retain the `instance` routing parameter. */
    readonly remoteManagement?: boolean;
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
]);

const MAX_MODEL_TOOL_RESULT_CHARACTERS = 12_000;
const MAX_SEMANTIC_CONTENT_CHARACTERS = 9_000;

export function isAgentCodeModeEnabled(
    environment: NodeJS.ProcessEnv = process.env,
): boolean {
    const raw = environment.DEVSHELL_AGENT_CODE_MODE?.trim().toLowerCase();
    return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

type AgentModelToolResultProjector = (
    value: Record<string, JsonValue>,
    semanticBudget: number,
) => string;

interface AgentModelToolProjectionSpec {
    optional?: "codeMode" | "internal" | "remote";
    projectResult: AgentModelToolResultProjector;
}

const AGENT_MODEL_TOOL_PROJECTIONS = new Map<
    string,
    AgentModelToolProjectionSpec
>([
    [
        "bash_run",
        {
            projectResult: renderBashModelToolResult,
        },
    ],
    [
        "code_eval",
        {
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
            optional: "remote",
            projectResult: renderEnvironRemoteModelToolResult,
        },
    ],
    [
        "file_edit",
        {
            projectResult: renderFileEditModelToolResult,
        },
    ],
    [
        "file_glob",
        {
            projectResult: renderFileGlobModelToolResult,
        },
    ],
    [
        "file_grep",
        {
            projectResult: renderFileGrepModelToolResult,
        },
    ],
    [
        "file_read",
        {
            projectResult: renderFileReadModelToolResult,
        },
    ],
    ["task_input", { projectResult: renderBashModelToolResult }],
    ["task_inspect", { projectResult: renderProcessModelToolResult }],
    ["task_manage", { projectResult: renderProcessModelToolResult }],
]);

export function projectAgentModelTools(
    tools: readonly AgentToolDefinitionLike[],
    options: AgentModelToolProjectionOptions = {},
): AgentModelToolDefinitionLike[] {
    const codeMode = options.codeMode === true;
    const remoteManagement = options.remoteManagement === true;
    return tools
        .filter((tool) => {
            const projection = AGENT_MODEL_TOOL_PROJECTIONS.get(tool.name);
            if (projection === undefined) return false;
            if (projection.optional === undefined) return true;
            if (projection.optional === "codeMode") return codeMode;
            if (projection.optional === "remote") return remoteManagement;
            return false;
        })
        .map((tool) => {
            const projection = AGENT_MODEL_TOOL_PROJECTIONS.get(tool.name);
            if (projection === undefined) {
                throw new Error(
                    `Missing Agent model tool projection: ${tool.name}`,
                );
            }
            return {
                description:
                    (tool.name === "bash_run" || tool.name === "task_input") &&
                    !tool.description.includes(processModelOutputHint)
                        ? `${tool.description} ${processModelOutputHint}`
                        : tool.description,
                inputSchema: projectAgentModelInputSchema(
                    tool.name,
                    tool.inputSchema,
                    tool._meta,
                    remoteManagement,
                ),
                name: tool.name,
            };
        });
}

export function prepareAgentModelToolInput(
    toolName: string,
    params: unknown,
): JsonValue {
    const input = asJsonValue(params);
    if (
        toolName !== "file_edit" ||
        input === null ||
        Array.isArray(input) ||
        typeof input !== "object"
    ) {
        return input;
    }
    return { ...input, resultDetail: "diff" };
}

export interface AgentModelToolResultProjectionOptions {
    /** Optional maximum output character budget (defaults to 12,000). */
    readonly maxCharacters?: number;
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
    const projectionName = toolName.startsWith("devshell_")
        ? toolName.slice("devshell_".length)
        : toolName;
    const rendered = renderAgentModelToolResult(
        projectionName,
        value,
        semanticBudget,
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
            ? retainedProcessRecovery(projectionName, value)
            : "";
    const remaining = maxCharacters - task.length - advice.length;
    return remaining <= 0
        ? `${task}${advice}[tool result omitted: comment exceeds the result budget]`
        : `${advice}${task}${limitModelToolResult(rendered, remaining)}`;
}

function retainedProcessRecovery(toolName: string, value: JsonValue): string {
    if (
        (toolName !== "bash_run" &&
            toolName !== "task_input" &&
            toolName !== "task_manage") ||
        !isRecord(value)
    ) {
        return "";
    }
    const details =
        isRecord(value.error) && isRecord(value.error.details)
            ? value.error.details
            : undefined;
    if (typeof details?.taskId === "string") {
        if (
            details.taskStart === "confirmed" ||
            details.taskStart === "unknown"
        ) {
            return `taskId=${details.taskId} taskStart=${details.taskStart}. Inspect the task; do not repeat the creation call.\n`;
        }
        return (
            [
                `taskId=${details.taskId}`,
                typeof details.cursor === "string"
                    ? `cursor=${JSON.stringify(details.cursor)}`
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
        return (
            [
                "task=" + id,
                field("termination", projected.termination),
                field("exitCode", projected.exitCode),
                field("termSignal", projected.termSignal),
                projected.detached === true ? "detached=true" : undefined,
                field("humanControl", projected.humanControl),
                field("alternateScreen", projected.alternateScreen),
                typeof projected.cursor === "string"
                    ? "cursor=" + JSON.stringify(projected.cursor)
                    : undefined,
                typeof projected.stdoutPath === "string"
                    ? "stdoutRecovery=" + projected.stdoutPath
                    : undefined,
                typeof projected.stderrPath === "string"
                    ? "stderrRecovery=" + projected.stderrPath
                    : undefined,
                field("stdoutArtifactTruncated", projected.stdoutArtifactTruncated),
                field("stderrArtifactTruncated", projected.stderrArtifactTruncated),
                ...(typeof projected.cursor === "string"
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
    return (
        [
            `taskId=${id}`,
            field("status", task?.status ?? task?.state ?? value.state),
            field("termination", value.termination),
            field("exitCode", value.exitCode),
            field("termSignal", value.termSignal),
            field("waitReason", value.waitReason),
            value.detached === true ? "detached=true" : undefined,
            value.killRequested === true ? "killRequested=true" : undefined,
            typeof value.cursor === "string"
                ? `cursor=${JSON.stringify(value.cursor)}`
                : undefined,
            typeof value.stdoutPath === "string"
                ? `stdoutRecovery=${value.stdoutPath}`
                : undefined,
            typeof value.stderrPath === "string"
                ? `stderrRecovery=${value.stderrPath}`
                : undefined,
            ...(typeof value.cursor === "string"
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
    meta?: JsonValue,
    remoteManagement = false,
): JsonValue {
    if (!isRecord(schema)) return schema;
    const properties = isRecord(schema.properties)
        ? { ...schema.properties }
        : undefined;
    if (properties === undefined) return schema;

    const consumerHidden = remoteManagement
        ? REMOTE_CONSUMER_ONLY_INPUT_PROPERTIES
        : CONSUMER_ONLY_INPUT_PROPERTIES;
    const hidden = new Set([
        ...consumerHidden,
        ...(TOOL_INTERNAL_INPUT_PROPERTIES.get(toolName) ?? []),
    ]);
    for (const property of hidden) delete properties[property];

    const required = Array.isArray(schema.required)
        ? schema.required.filter(
              (entry) => typeof entry !== "string" || !hidden.has(entry),
          )
        : undefined;
    const projected: Record<string, JsonValue> = {
        ...schema,
        properties,
        ...(required === undefined ? {} : { required }),
    };
    const hints = readInputHints(meta);
    return Object.keys(hints).length === 0
        ? projected
        : applyInputHints(projected, hints);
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

function applyInputHints(
    value: JsonValue,
    hints: Readonly<Record<string, string>>,
): JsonValue {
    if (Array.isArray(value)) {
        return value.map((entry) => applyInputHints(entry, hints));
    }
    if (!isRecord(value)) return value;
    const updated: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
        if (key === "properties" && isRecord(entry)) {
            updated.properties = Object.fromEntries(
                Object.entries(entry).map(([propertyName, propertySchema]) => {
                    const recursed = applyInputHints(propertySchema, hints);
                    const hint = hints[propertyName];
                    if (hint !== undefined && isRecord(recursed)) {
                        return [
                            propertyName,
                            { ...recursed, description: hint },
                        ];
                    }
                    return [propertyName, recursed];
                }),
            );
            continue;
        }
        updated[key] = applyInputHints(entry, hints);
    }
    return updated;
}

function renderAgentModelToolResult(
    toolName: string,
    value: JsonValue,
    semanticBudget = MAX_SEMANTIC_CONTENT_CHARACTERS,
): string {
    if (!isRecord(value)) return renderToolResult(value);
    // Structured tool failures need their own path: a success projector such
    // as bash_run or task_input otherwise renders this error as empty output.
    if (isRecord(value.error)) return `error=${renderToolResult(value.error)}`;
    return (
        AGENT_MODEL_TOOL_PROJECTIONS.get(toolName)?.projectResult(
            value,
            semanticBudget,
        ) ??
        renderToolResult(value)
    );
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
): string {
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
    if (typeof projected.task === "string") lines.push("task=" + projected.task);
    if (projected.cursor !== undefined) {
        lines.push("cursor=" + JSON.stringify(projected.cursor));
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
        if (
            typeof projected.task === "string" &&
            typeof projected.cursor === "string"
        ) {
            lines.push(
                "Observe the existing task with its returned ID and cursor; omit input to avoid replaying side effects.",
            );
        }
    }
    return lines.filter((line) => line.length > 0).join("\n");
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
        lines.push(previewText(detailsText, MAX_SEMANTIC_CONTENT_CHARACTERS).text);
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
        if (clippedLogs !== undefined && clippedLogs.text.length > 0) {
            sections.push(`logs:\n${clippedLogs.text}`);
            if (clippedLogs.clipped) sections.push("logsProjectionClipped=true");
        }
        if (clippedValue !== undefined) {
            sections.push(`value:\n${clippedValue.text}`);
            if (clippedValue.clipped) sections.push("valueProjectionClipped=true");
        }
        return sections.length === 0 ? "(no output)" : sections.join("\n");
    }

    return renderToolResult(value);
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
