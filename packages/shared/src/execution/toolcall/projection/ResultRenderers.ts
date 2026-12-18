import { Input } from "../../../util/Input.js";
import type { JsonValue } from "../../../types/Json.js";
import { compactProcessModelOutput } from "../../process/ModelOutput.js";
import { clipRawFileRead } from "./RawFileRead.js";
import {
    compactFields,
    field,
    frameModelToolResult,
    previewText,
    projectErrorForTaskHandles,
    registerTaskHandleDisplay,
    renderCompactRecord,
    renderModelToolAdvice,
    renderProcessModelToolResult,
    renderStringWarnings,
    renderToolResult,
    resolveResultBudget,
    streamLabel,
    stringArray,
} from "./ResultBudget.js";
import {
    MAX_SEMANTIC_CONTENT_CHARACTERS,
        normalizeRemoteHandleInstance,
    stripDevshellPrefix,
    summarizeFileEditOperations,
    type AgentModelToolResultProjectionOptions,
} from "./ToolSpecs.js";

type AgentModelToolResultProjector = (
    value: Record<string, JsonValue>,
    semanticBudget: number,
    options: AgentModelToolResultProjectionOptions,
) => string;

const TOOL_RESULT_RENDERERS = new Map<string, AgentModelToolResultProjector>([
    ["bash_run", renderBashModelToolResult],
    ["code_eval", renderCodeEvalModelToolResult],
    ["environ_info", renderEnvironInfoModelToolResult],
    ["environ_remote", renderEnvironRemoteModelToolResult],
    ["file_edit", renderFileEditModelToolResult],
    ["file_glob", renderFileGlobModelToolResult],
    ["file_grep", renderFileGrepModelToolResult],
    ["task_input", renderBashModelToolResult],
    ["task_inspect", renderTaskInspectModelToolResult],
    ["task_manage", renderTaskManageModelToolResult],
]);

export function projectAgentModelToolResult(
    toolName: string,
    value: JsonValue,
    options: AgentModelToolResultProjectionOptions = {},
): string {
    const { maxCharacters, semanticBudget } = resolveResultBudget(options);
    const projectionName = stripDevshellPrefix(toolName);
    const advice = renderModelToolAdvice(projectionName, value);
    const rendered = projectionName === "file_read" && Input.isRecord(value) && !Input.isRecord(value.error)
        ? renderFileReadModelToolResult(value, semanticBudget, maxCharacters - advice.length)
        : projectionName === "task_manage" && Input.isRecord(value) && !Input.isRecord(value.error)
          ? renderTaskManageModelToolResult(value, Math.max(0, maxCharacters - advice.length), options)
          : renderAgentModelToolResult(projectionName, value, semanticBudget, options);
    return frameModelToolResult(
        projectionName,
        value,
        rendered,
        advice,
        maxCharacters,
        options,
    );
}

function renderAgentModelToolResult(
    toolName: string,
    value: JsonValue,
    semanticBudget: number,
    options: AgentModelToolResultProjectionOptions,
): string {
    if (!Input.isRecord(value)) return renderToolResult(value);
    // Structured tool failures need their own path: a success projector such
    // as bash_run or task_input otherwise renders this error as empty output.
    if (Input.isRecord(value.error)) {
        return `error=${renderToolResult(projectErrorForTaskHandles(value.error, options))}`;
    }
    return (
        TOOL_RESULT_RENDERERS.get(toolName)?.(
            value,
            semanticBudget,
            options,
        ) ?? renderToolResult(value)
    );
}

function renderFileEditModelToolResult(
    value: Record<string, JsonValue>,
    semanticBudget = MAX_SEMANTIC_CONTENT_CHARACTERS,
): string {
    const operations = value.operations;
    if (!Array.isArray(operations)) return renderToolResult(value);
    const errorDetailsBudget = Math.min(1_000, Math.max(128, semanticBudget));
    const rendered = operations.map((operation) => {
        if (!Input.isRecord(operation)) return renderToolResult(operation);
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
        const errorRecord = Input.isRecord(operation.error)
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
                : `errorDetails=${previewText(renderToolResult(errorRecord.details), errorDetailsBudget).text}`;
        return [
            summary,
            error === undefined ? undefined : `error=${error}`,
            errorDetails,
            operation.truncated === true ? "diffTruncated=true" : undefined,
        ]
            .filter(Boolean)
            .join("\n");
    });
    const batchSummary = summarizeFileEditOperations(operations);
    const summary = compactFields([
        `totalOperations=${operations.length}`,
        `appliedOperations=${batchSummary.appliedOperations}`,
        `failedOperations=${batchSummary.failedOperations}`,
        `notExecutedOperations=${batchSummary.notExecutedOperations}`,
    ]);
    // Put failures before routine details so the final head/tail limit cannot
    // hide the failed item in the middle of a large, stopped batch.
    const failures = operations.flatMap((operation, index) =>
        Input.isRecord(operation) && operation.status === "failed"
            ? [rendered[index]!]
            : [],
    );
    const remaining = rendered.filter((_, index) => {
        const operation = operations[index]!;
        return !Input.isRecord(operation) || operation.status !== "failed";
    });
    return [summary, ...failures, ...remaining].join("\n");
}

function renderBashModelToolResult(
    value: Record<string, JsonValue>,
    semanticBudget = MAX_SEMANTIC_CONTENT_CHARACTERS,
    options: AgentModelToolResultProjectionOptions = {},
): string {
    const stdout = typeof value.stdout === "string" ? value.stdout : "";
    const stderr = typeof value.stderr === "string" ? value.stderr : "";
    const [stdoutBudget = semanticBudget, stderrBudget = semanticBudget] =
        allocateWaterFillingBudgets(
            [stdout.length, stderr.length],
            semanticBudget,
            Math.min(80, semanticBudget),
        );
    const stdoutPreview = previewText(stdout, stdoutBudget);
    const stderrPreview = previewText(stderr, stderrBudget);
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
    const registered =
        rawTaskId !== undefined
            ? registerTaskHandleDisplay(rawTaskId, rawCursor, options)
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
    if (registered?.usesHandle) {
        lines.push(
            registered.instance === undefined
                ? `task=${registered.displayId}`
                : `task=${registered.displayId} instance=${registered.instance}`,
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
    if (Input.isRecord(projected.waitError)) {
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
                registered?.usesHandle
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
    if (options.taskHandles === undefined || typeof value.task !== "string") {
        return renderProcessModelToolResult(value);
    }
    const registered = registerTaskHandleDisplay(
        value.task,
        undefined,
        options,
        false,
    );
    return renderProcessModelToolResult({
        ...value,
        ...(registered.instance === undefined
            ? {}
            : { instance: registered.instance }),
        task: registered.handleId ?? value.task,
    });
}

const MAX_TASK_MANAGE_COMMAND_CHARS = 128;

function truncateTaskCommand(command: string): string {
    const singleLine = command.replace(/\s+/gu, " ").trim();
    if (singleLine.length <= MAX_TASK_MANAGE_COMMAND_CHARS) return singleLine;
    return `${singleLine.slice(0, MAX_TASK_MANAGE_COMMAND_CHARS - 3)}...`;
}

function renderTaskManageModelToolResult(
    value: Record<string, JsonValue>,
    maxCharacters = MAX_SEMANTIC_CONTENT_CHARACTERS,
    options: AgentModelToolResultProjectionOptions = {},
): string {
    const projected: Record<string, JsonValue> = { ...value };
    if (options.taskHandles !== undefined) {
        const handleInstance = normalizeRemoteHandleInstance(
            options.instance,
            options.defaultInstance,
        );
        if (Array.isArray(value.tasks)) {
            projected.tasks = value.tasks.map((entry) => {
                if (!Input.isRecord(entry) || typeof entry.id !== "string") return entry;
                const registered = registerTaskHandleDisplay(
                    entry.id,
                    undefined,
                    options,
                    false,
                );
                return { ...entry, id: registered.handleId ?? entry.id };
            });
        }
        if (Input.isRecord(value.task) && typeof value.task.id === "string") {
            const rawCursor =
                typeof value.cursor === "string" ? value.cursor : undefined;
            const registered = registerTaskHandleDisplay(
                value.task.id,
                rawCursor,
                options,
            );
            projected.task = {
                ...value.task,
                id: registered.handleId ?? value.task.id,
            };
            if (rawCursor !== undefined) {
                delete projected.cursor;
            }
        }
        if (typeof value.taskId === "string") {
            const registered = registerTaskHandleDisplay(
                value.taskId,
                undefined,
                options,
                false,
            );
            projected.taskId = registered.handleId ?? value.taskId;
        }
        if (handleInstance !== undefined) {
            projected.instance = handleInstance;
        }
    }

    if (!Array.isArray(projected.tasks)) {
        return renderProcessModelToolResult(projected);
    }

    const originalCount = projected.tasks.length;
    const tasks: Record<string, JsonValue>[] = projected.tasks
        .filter((entry): entry is Record<string, JsonValue> => Input.isRecord(entry))
        .map((entry) => ({
            ...entry,
            ...(typeof entry.command === "string"
                ? { command: truncateTaskCommand(entry.command) }
                : {}),
        }));
    const build = (): string => {
        const omitted = originalCount - tasks.length;
        return renderProcessModelToolResult({
            ...projected,
            tasks,
            ...(omitted > 0 ? { omittedTasks: omitted } : {}),
        });
    };
    let rendered = build();
    while (rendered.length > maxCharacters && tasks.length > 0) {
        // Drop exited non-persistent tasks from the tail before running/persistent ones.
        let remove = tasks.length - 1;
        for (let index = tasks.length - 1; index >= 0; index -= 1) {
            const candidate = tasks[index]!;
            if (candidate.state !== "running" && candidate.persistent !== true) {
                remove = index;
                break;
            }
        }
        tasks.splice(remove, 1);
        rendered = build();
    }
    return rendered;
}

function renderFileReadModelToolResult(
    value: Record<string, JsonValue>,
    semanticBudget: number,
    maxCharacters: number,
): string {
    const files = Array.isArray(value.files)
        ? value.files.filter((entry): entry is Record<string, JsonValue> => Input.isRecord(entry))
        : undefined;
    if (files === undefined) return renderToolResult(value);
    if (files.length === 0) return "No files returned.";
    if (maxCharacters <= 0) return "";
    const contentLengths = files.map((file) => {
        if (Input.isRecord(file.error)) return 0;
        if (file.view === "metadata" && Input.isRecord(file.metadata)) return 0;
        return typeof file.content === "string" ? file.content.length : 0;
    });
    let budget = Math.min(semanticBudget, maxCharacters);
    for (;;) {
        const sections = renderFileReadSections(files, allocateWaterFillingBudgets(contentLengths, budget, 0));
        const rendered = sections.join("\n\n");
        if (rendered.length <= maxCharacters) return rendered;

        // Recompute the line clips with the actual framing cost. A generic
        // head/tail cut would invalidate the continuation of a partly visible file.
        if (budget === 0) {
            const notice = "[file_read omitted files; read fewer files or increase the output budget]";
            let kept = "";
            for (const section of sections) {
                if (kept.length + section.length + 2 + notice.length > maxCharacters) break;
                kept += `${section}\n\n`;
            }
            return kept + notice.slice(0, maxCharacters);
        }
        budget = Math.max(0, Math.min(Math.floor(budget * 0.85), budget - (rendered.length - maxCharacters)));
    }
}

function renderFileReadSections(
    files: readonly Record<string, JsonValue>[],
    budgets: readonly number[],
): string[] {
    let imageOrdinal = 0;
    return files
        .map((file, index) => {
            const path =
                typeof file.path === "string" ? file.path : "<unknown>";
            const error = Input.isRecord(file.error) ? file.error : undefined;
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
                field("mediaType", file.mediaType),
                field("language", file.language),
                field("parseStatus", file.parseStatus),
                field("pages", file.pages),
                field("pageCount", file.pageCount),
                field("hasTextLayer", file.hasTextLayer),
            ]);
            if (view === "metadata" && Input.isRecord(file.metadata)) {
                return `${header}\nmetadata=${renderCompactRecord(file.metadata)}`;
            }
            const imageLines: string[] = [];
            if (Array.isArray(file.images)) {
                for (const entry of file.images) {
                    if (!Input.isRecord(entry)) continue;
                    imageOrdinal += 1;
                    const width =
                        typeof entry.width === "number" ? entry.width : undefined;
                    const height =
                        typeof entry.height === "number"
                            ? entry.height
                            : undefined;
                    const origW =
                        typeof entry.originalWidth === "number"
                            ? entry.originalWidth
                            : undefined;
                    const origH =
                        typeof entry.originalHeight === "number"
                            ? entry.originalHeight
                            : undefined;
                    const origBytes =
                        typeof entry.originalBytes === "number"
                            ? entry.originalBytes
                            : undefined;
                    const resizedNote =
                        entry.resized === true
                            ? `(resized${
                                  origW !== undefined && origH !== undefined
                                      ? ` from ${origW}x${origH}`
                                      : ""
                              }${
                                  origBytes !== undefined
                                      ? `, ${origBytes}B`
                                      : ""
                              })`
                            : undefined;
                    imageLines.push(
                        compactFields([
                            `image#${imageOrdinal}`,
                            field("page", entry.page),
                            field("label", entry.label),
                            field("mediaType", entry.mediaType),
                            width !== undefined && height !== undefined
                                ? `size=${width}x${height}`
                                : undefined,
                            field("bytes", entry.bytes),
                            resizedNote,
                        ]),
                    );
                }
            }
            const content =
                typeof file.content === "string" ? file.content : "";
            const budget = budgets[index] ?? 0;
            const raw = file.view === "raw";
            const lineBased = raw || (view === "content" && file.mediaType !== "application/pdf");
            const clip = lineBased && content.length > budget
                ? clipRawFileRead(content, file.rawWindowSelector, budget, (line) => line.length)
                : undefined;
            const preview = clip === undefined && content.length > 0 ? previewText(content, budget) : undefined;
            const resumeWith = `continue with file_read on ${path}${raw ? " and view=raw" : ""}`;
            const continuation =
                clip !== undefined
                    ? `projectionClipped=true; nextSelector=${clip.nextSelector}; ${resumeWith}`
                    : lineBased && preview?.clipped === true
                      ? `projectionClipped=true; use a narrower selector or a larger output budget for ${path}`
                    : typeof file.nextSelector === "string"
                      ? `nextSelector=${file.nextSelector}; ${resumeWith}`
                      : preview?.clipped === true
                        ? `projectionClipped=true; re-read ${path} with a narrower selector (e.g. selector="1-120")`
                        : undefined;
            return [
                header,
                clip?.text ?? preview?.text,
                ...imageLines,
                file.truncated === true ? "workerTruncated=true" : undefined,
                continuation,
            ]
                .filter((line): line is string => typeof line === "string")
                .join("\n");
        });
}

function renderFileGlobModelToolResult(
    value: Record<string, JsonValue>,
    semanticBudget = MAX_SEMANTIC_CONTENT_CHARACTERS,
): string {
    const entries = Array.isArray(value.entries)
        ? value.entries.filter((entry): entry is Record<string, JsonValue> => Input.isRecord(entry))
        : undefined;
    if (entries === undefined) return renderToolResult(value);
    const rendered = entries
        .map((entry) => {
            const path =
                typeof entry.path === "string" ? entry.path : "<unknown>";
            return entry.type === "directory" ? `${path}/` : path;
        })
        .join("\n");
    if (typeof value.nextCursor === "string") {
        const paths = rendered || "No entries in this page.";
        const cursor = `nextCursor=${value.nextCursor}; continue with file_glob cursor only`;
        const patterns = stringArray(value.unreachedPatterns);
        const previouslyOmitted = typeof value.omittedUnreachedPatterns === "number"
            ? value.omittedUnreachedPatterns : 0;
        for (let kept = patterns.length; kept >= 0; kept -= 1) {
            const omitted = previouslyOmitted + patterns.length - kept;
            const hints = [
                kept > 0 ? `unreachedPatterns=${JSON.stringify(patterns.slice(0, kept))} (not scanned yet; continue with cursor or query separately)` : "",
                omitted > 0 ? `omittedUnreachedPatterns=${omitted}` : "",
            ].filter(Boolean);
            const page = [paths, ...hints, cursor].join("\n");
            if (page.length <= semanticBudget) return page;
        }
        return `${paths}\n${cursor}`;
    }
    if (entries.length === 0) return "No entries.";
    const preview = previewText(rendered, semanticBudget);
    const lines = [preview.text];
    if (preview.clipped) {
        lines.push(
            "projectionClipped=true; rerun file_glob with narrower patterns if omitted paths are required",
        );
    }
    return lines.filter((line) => line.length > 0).join("\n");
}

function renderFileGrepModelToolResult(
    value: Record<string, JsonValue>,
    semanticBudget = MAX_SEMANTIC_CONTENT_CHARACTERS,
): string {
    const files = Array.isArray(value.files)
        ? value.files.filter((entry): entry is Record<string, JsonValue> => Input.isRecord(entry))
        : undefined;
    if (files === undefined) return renderToolResult(value);
    if (files.length === 0) {
        return typeof value.nextCursor === "string"
            ? `No matches in this page.\nnextCursor=${value.nextCursor}; continue with file_grep cursor only`
            : "No matches.";
    }
    const summaryMode =
        value.outputMode === "files" ||
        value.outputMode === "count" ||
        files.every((file) => typeof file.content !== "string");
    if (summaryMode) {
        const rendered = files
            .map((file) => {
                const path =
                    typeof file.path === "string" ? file.path : "<unknown>";
                return typeof file.matchCount === "number"
                    ? `${path}: ${file.matchCount}`
                    : path;
            })
            .join("\n");
        // The worker already paged these entries against the full output budget.
        return typeof value.nextCursor === "string"
            ? `${rendered}\nnextCursor=${value.nextCursor}; continue with file_grep cursor only`
            : rendered;
    }
    const contentBudgets = allocateWaterFillingBudgets(
        files.map((file) =>
            typeof file.content === "string" ? file.content.length : 0,
        ),
        semanticBudget,
        Math.min(80, semanticBudget),
    );
    const sections = files.map((file, index) => {
        const path = typeof file.path === "string" ? file.path : "<unknown>";
        const content = typeof file.content === "string" ? file.content : "";
        const preview = previewText(
            content,
            contentBudgets[index] ?? semanticBudget,
        );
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
    semanticBudget = MAX_SEMANTIC_CONTENT_CHARACTERS,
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
        lines.push(previewText(detailsText, semanticBudget).text);
    }
    return lines.length === 0 ? renderToolResult(value) : lines.join("\n");
}

function renderCodeEvalModelToolResult(
    value: Record<string, JsonValue>,
    semanticBudget = MAX_SEMANTIC_CONTENT_CHARACTERS,
): string {
    if (value.mode === "describe") {
        const namespaces = stringArray(value.namespaces);
        const dts = typeof value.dts === "string" ? value.dts : "";
        const preview = previewText(dts, semanticBudget);
        const lines: string[] = [];
        if (namespaces.length > 0) lines.push(`namespaces=${namespaces.join(",")}`);
        if (preview.text.length > 0) lines.push(preview.text);
        if (preview.clipped) lines.push("projectionClipped=true");
        return lines.length === 0 ? "(empty)" : lines.join("\n");
    }

    if (value.mode === "eval") {
        const meta = Input.isRecord(value.meta) ? value.meta : undefined;
        const header = compactFields([
            field("durationMs", meta?.durationMs),
            field("toolCalls", meta?.toolCalls),
            meta?.truncatedLogs === true ? "truncatedLogs=true" : undefined,
            meta?.truncatedValue === true ? "truncatedValue=true" : undefined,
        ]);

        const logLines = Array.isArray(value.logs)
            ? value.logs
                  .filter((entry): entry is Record<string, JsonValue> => Input.isRecord(entry))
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

        const logText = logLines.join("\n");
        const logsClipped = "logsProjectionClipped=true";
        const valueClipped = "valueProjectionClipped=true";
        // Leave room for framing and both clipping markers before sharing the budget.
        const framing = [header, "logs:", logsClipped, "---", valueClipped].join("\n").length + 2;
        const [logBudget = semanticBudget, valueBudget = semanticBudget] =
            allocateWaterFillingBudgets(
                [logText.length, rawValue.length],
                Math.max(0, semanticBudget - framing),
                0,
            );
        const clippedLogs =
            logLines.length > 0 ? previewText(logText, logBudget) : undefined;
        const clippedValue = hasValue
            ? previewText(rawValue, valueBudget)
            : undefined;

        const sections: string[] = [];
        if (header.length > 0) sections.push(header);
        const hasLogs = clippedLogs !== undefined && clippedLogs.text.length <= logBudget;
        if (hasLogs) sections.push(`logs:\n${clippedLogs.text}`);
        if (clippedLogs?.clipped === true) sections.push(logsClipped);
        if (clippedValue !== undefined && clippedValue.text.length <= valueBudget) {
            sections.push(hasLogs ? `---\n${clippedValue.text}` : clippedValue.text);
        }
        if (clippedValue?.clipped === true) sections.push(valueClipped);
        return sections.length === 0 ? "(no output)" : sections.join("\n");
    }

    return renderToolResult(value);
}

export function allocateWaterFillingBudgets(
    lengths: readonly number[],
    totalBudget: number,
    minFloor: number,
): number[] {
    const budgets = new Array<number>(lengths.length).fill(0);
    const active = new Set<number>();
    for (let index = 0; index < lengths.length; index += 1) {
        if ((lengths[index] ?? 0) > 0) active.add(index);
    }
    if (active.size === 0) return budgets;
    let remaining = Math.max(totalBudget, minFloor * active.size);
    while (active.size > 0) {
        const share = Math.max(minFloor, Math.floor(remaining / active.size));
        let settledAny = false;
        for (const index of [...active]) {
            const length = lengths[index] ?? 0;
            if (length <= share) {
                budgets[index] = length;
                remaining = Math.max(0, remaining - length);
                active.delete(index);
                settledAny = true;
            }
        }
        if (!settledAny) {
            const finalShare = Math.max(minFloor, Math.floor(remaining / active.size));
            for (const index of active) {
                budgets[index] = finalShare;
            }
            break;
        }
    }
    return budgets;
}
