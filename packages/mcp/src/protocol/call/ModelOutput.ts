import type { CallToolResult } from "@modelcontextprotocol/server";
import {
    clipRawFileRead,
    compactProcessModelOutput,
    summarizeFileEditOperations,
    type JsonValue,
    Input,
} from "@portable-devshell/shared";

import { McpNativeToolResult, type McpEndpointResult } from "./Boundary.js";

/**
 * Budgets apply only to the MCP model-facing projection, not the executed
 * ToolCall, its outbound hooks, audit record or retained artifacts.
 * Token counts are approximate: 3 UTF-8 bytes per token is deliberately
 * conservative for mixed source code and natural language. A client owns the
 * final model tokenizer and its remaining context window.
 */
export interface McpModelOutputBudget {
    defaultTokens?: number;
    maxTokens?: number;
    byTool?: Readonly<Record<string, number>>;
}

const TOKEN_BYTES = 3;
const DEFAULT_MAX_TOKENS = 24_000;
const DEFAULT_TOKENS = 8_000;
const DEFAULT_TOOL_TOKENS: Readonly<Record<string, number>> = {
    bash_run: 4_000,
    code_eval: 4_000,
    file_read: 6_000,
    file_grep: 4_000,
    file_glob: 2_000,
    file_edit: 2_000,
    task_input: 4_000,
    task_inspect: 4_000,
    task_manage: 1_000,
    progress_report: 500,
    environ_info: 2_000,
    environ_remote: 2_000,
};

export interface ResolvedToolOutputBudget {
    readonly tokens: number;
    readonly maxBytes: number;
}

export function resolveToolOutputBudget(
    toolName: string,
    policy: McpModelOutputBudget = {},
): ResolvedToolOutputBudget {
    const maximum = policy.maxTokens ?? DEFAULT_MAX_TOKENS;
    const configured =
        policy.byTool?.[toolName] ??
        policy.defaultTokens ??
        DEFAULT_TOOL_TOKENS[toolName] ??
        DEFAULT_TOKENS;
    const tokens = Math.min(configured, maximum);
    return {
        tokens,
        maxBytes: tokens * TOKEN_BYTES,
    };
}

type RecordValue = Record<string, JsonValue>;

export function validateMcpModelOutputBudget(policy: McpModelOutputBudget): void {
    if (policy.maxTokens !== undefined) validateTokens(policy.maxTokens, "maxTokens");
    if (policy.defaultTokens !== undefined) validateTokens(policy.defaultTokens, "defaultTokens");
    for (const [name, tokens] of Object.entries(policy.byTool ?? {}))
        validateTokens(tokens, `byTool.${name}`);
}

function validateTokens(value: number, name: string): void {
    if (!Number.isSafeInteger(value) || value < 1)
        throw new TypeError(`MCP model output ${name} must be a positive integer.`);
}

export function projectMcpModelOutput(
    toolName: string,
    original: McpEndpointResult,
    policy: McpModelOutputBudget = {},
    mirrorStructuredText = false,
): McpEndpointResult {
    // App-only tools exchange UI state and capabilities, not model tool output.
    if (toolName.startsWith("mcpapp_")) return original;
    // Text-oriented MCP routes mirror structuredContent when no
    // presentation text exists. Both copies share the same model budget.
    const mirrored =
        mirrorStructuredText &&
        (!(original instanceof McpNativeToolResult) ||
            !original.content.some((entry) => entry.type === "text"));
    const { maxBytes } = resolveToolOutputBudget(toolName, policy);
    const budget = Math.floor(maxBytes / (mirrored ? 2 : 1));
    const native = original instanceof McpNativeToolResult;
    const originalValue = native ? original.structuredContent : original;
    const processOutput =
        (toolName === "bash_run" || toolName === "task_input") &&
        Input.isRecord(originalValue) &&
        !Input.isRecord(originalValue.error) &&
        (!native || !original.isError);
    let result = processOutput
        ? compactProcessModelOutput(originalValue as RecordValue)
        : originalValue;
    const completeProjection = result;
    let content: CallToolResult["content"] = native ? original.content : [];
    if (toolName !== "progress_report" && !processOutput && resultBytes(result, content) <= budget)
        return original;

    // The success message is the input the model just sent, not new evidence.
    if (toolName === "progress_report" && Input.isRecord(result) && result.reported === true)
        content = [];

    if (resultBytes(result, content) > budget) {
        if (processOutput)
            result = compactProcessModelOutput(
                projectBash(
                    compactProcessModelOutput(originalValue as RecordValue, true),
                    budget,
                    content,
                ),
            );
        else if ((toolName === "bash_run" || toolName === "task_input") && Input.isRecord(result))
            result = projectBash(result, budget, content);
        else if (toolName === "code_eval" && Input.isRecord(result))
            result = projectCodeEval(result, budget, content);
        else if (toolName === "task_inspect" && Input.isRecord(result))
            result = projectTaskInspect(result, budget, content);
        else if (toolName === "task_manage" && Input.isRecord(result))
            result = projectTaskManage(result, budget, content);
        else if (toolName === "file_read" && Input.isRecord(result))
            result = projectFileRead(result, budget, content);
        else if (toolName === "file_glob" && Input.isRecord(result))
            result = projectFileGlob(result, budget, content);
        else if (toolName === "file_grep" && Input.isRecord(result))
            result = projectFileGrep(result, budget, content);
        else if (toolName === "file_edit" && Input.isRecord(result))
            result = projectFileEdit(result, budget, content);
    }

    // Reuse existing continuation data; provide a short next action only when
    // the model projection shortened the original result and budget permits.
    if (Input.isRecord(result) && result !== (native ? original.structuredContent : original)) {
        const hint = modelRecoveryHint(toolName, result);
        if (hint !== undefined) {
            const existing = Array.isArray(result.comment)
                ? result.comment.filter((entry): entry is string => typeof entry === "string")
                : [];
            const annotated = {
                ...result,
                comment: existing.includes(hint) ? existing : [...existing, hint],
            };
            if (resultBytes(annotated, content) <= budget) result = annotated;
        }
    }

    // A presentation's text and structuredContent share the same model budget.
    // Do not duplicate arbitrary extension text if structured data already
    // consumes the budget. Images are intentionally not converted to text.
    if (resultBytes(result, content) > budget) {
        const textEntries = content.filter((item) => item.type === "text");
        if (textEntries.length > 0) {
            const remaining = Math.max(0, budget - jsonBytes(result) - 128);
            const each = Math.floor(remaining / textEntries.length);
            content = content.map((item) =>
                item.type === "text" ? { ...item, text: shorten(item.text, each, "head") } : item,
            );
        }
    }
    if (resultBytes(result, content) > budget) {
        // A completed ToolCall must not become an error during presentation.
        // When preserving the schema needs more bytes, use the original result.
        if (processOutput) {
            result = completeProjection;
            content = native ? original.content : [];
        } else if (!(
            toolName === "file_glob" &&
            Input.isRecord(result) &&
            typeof result.nextCursor === "string"
        )) {
            return original;
        }
    }
    if (!native) return result;
    return new McpNativeToolResult({
        ...(original._meta === undefined ? {} : { _meta: original._meta }),
        content,
        isError: original.isError,
        structuredContent: result,
    });
}

function modelRecoveryHint(toolName: string, output: RecordValue): string | undefined {
    if (
        (toolName === "bash_run" || toolName === "task_input") &&
        (typeof output.stdoutPath === "string" || typeof output.stderrPath === "string") &&
        (output.stdoutTruncated === true || output.stderrTruncated === true)
    )
        return "Output truncated: use file_read with stdoutPath or stderrPath to retrieve omitted content.";
    if (
        toolName === "file_read" &&
        Array.isArray(output.files) &&
        output.files.some((file) => Input.isRecord(file) && typeof file.nextSelector === "string")
    )
        return "Continue file_read with the file path and its nextSelector as selector.";
    if (
        toolName === "file_glob" &&
        output.truncated === true &&
        typeof output.omittedEntries === "number"
    )
        return "Result truncated: rerun file_glob with narrower patterns or maxDepth to inspect omitted entries.";
    if (
        toolName === "file_grep" &&
        output.truncated === true &&
        typeof output.omittedFiles === "number"
    )
        return "Result truncated: rerun file_grep with narrower paths to inspect omitted files.";
    if (
        toolName === "file_grep" &&
        Array.isArray(output.files) &&
        output.files.some((file) => Input.isRecord(file) && typeof file.nextLine === "number")
    )
        return "Continue file_grep for that exact file using its nextLine as startLine; use nextCursor alone for more files.";
    if (toolName === "code_eval") {
        if (output.mode === "describe" && output.truncated === true)
            return "Output truncated: pass a narrower describe target or filter to code_eval.";
        const meta = Input.isRecord(output.meta) ? output.meta : undefined;
        if (
            output.mode === "eval" &&
            (meta?.truncatedValue === true || meta?.truncatedLogs === true)
        )
            return "Output truncated: filter or summarize the result inside code_eval before returning.";
    }
    return undefined;
}

function projectBash(
    value: RecordValue,
    budget: number,
    content: CallToolResult["content"],
): RecordValue {
    const stdout = typeof value.stdout === "string" ? value.stdout : "";
    const stderr = typeof value.stderr === "string" ? value.stderr : "";
    let capacity = Math.max(
        0,
        budget - resultBytes({ ...value, stdout: "", stderr: "" }, content) - 256,
    );
    for (let attempt = 0; attempt < 8; attempt++) {
        const stdoutBytes = Buffer.byteLength(stdout, "utf8");
        const stderrBytes = Buffer.byteLength(stderr, "utf8");
        const stderrShare = Math.min(
            stderrBytes,
            Math.floor(capacity * (stderrBytes > 0 ? 0.4 : 0)),
        );
        const stdoutShare = Math.min(stdoutBytes, capacity - stderrShare);
        const result: RecordValue = {
            ...value,
            stdout: shorten(
                stdout,
                stdoutShare + Math.max(0, capacity - stderrShare - stdoutShare),
                "middle",
            ),
            stderr: shorten(stderr, capacity - stdoutShare, "middle"),
        };
        if (result.stdout !== stdout) result.stdoutTruncated = true;
        if (result.stderr !== stderr) result.stderrTruncated = true;
        if (resultBytes(result, content) <= budget) return result;
        capacity = Math.floor(capacity * 0.7);
    }
    return {
        ...value,
        stdout: "",
        stderr: "",
        stdoutTruncated: !!stdout || value.stdoutTruncated === true,
        stderrTruncated: !!stderr || value.stderrTruncated === true,
    };
}

function projectTaskInspect(
    value: RecordValue,
    budget: number,
    content: CallToolResult["content"],
): RecordValue {
    const text = typeof value.text === "string" ? value.text : "";
    if (text.length === 0) return value;
    let capacity = Math.max(
        0,
        budget - resultBytes({ ...value, text: "", truncated: true }, content) - 128,
    );
    for (let attempt = 0; attempt < 8; attempt++) {
        const nextText = shorten(text, capacity, "middle");
        const result: RecordValue = {
            ...value,
            text: nextText,
            ...(nextText !== text ? { truncated: true } : {}),
        };
        if (resultBytes(result, content) <= budget) return result;
        capacity = Math.floor(capacity * 0.7);
    }
    return { ...value, text: "", truncated: true };
}

function projectTaskManage(
    value: RecordValue,
    budget: number,
    content: CallToolResult["content"],
): RecordValue {
    if (!Array.isArray(value.tasks)) return value;
    const originalCount = value.tasks.length;
    const tasks = value.tasks
        .filter((entry): entry is Record<string, JsonValue> => Input.isRecord(entry))
        .map((entry) => ({ ...entry }));
    for (const entry of tasks) {
        if (typeof entry.command === "string" && Buffer.byteLength(entry.command, "utf8") > 128)
            entry.command = shorten(entry.command, 128, "head");
    }
    const project = (): RecordValue => {
        const omitted = originalCount - tasks.length;
        return {
            ...value,
            tasks,
            ...(omitted > 0 ? { omittedTasks: omitted } : {}),
        };
    };
    let projected = project();
    while (resultBytes(projected, content) > budget && tasks.length > 0) {
        // Drop completed non-persistent tasks from the tail before running/persistent ones.
        let remove = tasks.length - 1;
        for (let index = tasks.length - 1; index >= 0; index--) {
            const candidate = tasks[index]!;
            if (candidate.state !== "running" && candidate.persistent !== true) {
                remove = index;
                break;
            }
        }
        tasks.splice(remove, 1);
        projected = project();
    }
    return projected;
}

function projectFileRead(
    value: RecordValue,
    budget: number,
    content: CallToolResult["content"],
): RecordValue {
    if (!Array.isArray(value.files)) return value;
    const files = value.files.filter((entry): entry is Record<string, JsonValue> =>
        Input.isRecord(entry),
    );
    const demands = files.map((file) =>
        typeof file.content === "string" ? Buffer.byteLength(file.content, "utf8") : 0,
    );
    const shellBytes = resultBytes(
        {
            ...value,
            files: files.map((file) =>
                typeof file.content === "string" ? { ...file, content: "" } : file,
            ),
        },
        content,
    );
    let capacity = Math.max(16 * Math.max(1, files.length), budget - shellBytes - 256);
    for (let attempt = 0; attempt < 12; attempt++) {
        const budgets = allocateByteBudgets(demands, capacity);
        const rendered = files.map((file, index) => {
            if (typeof file.content !== "string") return file;
            const fileBudget = budgets[index] ?? 0;
            // The worker supplies the exact expanded ranges for numbered text
            // too. A bare next line would lose disjoint ranges and add context.
            if (
                file.view === "raw" ||
                (file.view === "content" &&
                    typeof file.rawWindowSelector === "string" &&
                    file.mediaType !== "application/pdf")
            ) {
                if ((demands[index] ?? 0) <= fileBudget) return file;
                const clip = clipRawFileRead(
                    file.content,
                    file.rawWindowSelector,
                    fileBudget,
                    (line) => Buffer.byteLength(line, "utf8"),
                );
                // An indivisible first line is retained rather than emitting a self-continuation.
                return clip === undefined
                    ? file
                    : {
                          ...file,
                          content: clip.text,
                          nextSelector: clip.nextSelector,
                          truncated: true,
                      };
            }
            if (
                file.view === "outline" ||
                file.view === "image" ||
                file.view === "metadata" ||
                file.mediaType === "application/pdf"
            ) {
                const preview = shorten(file.content, fileBudget, "head");
                return preview === file.content
                    ? file
                    : {
                          ...file,
                          content: preview,
                          truncated: true,
                      };
            }
            const read = shortenNumberedLines(file.content, fileBudget, /^\d+:/u);
            // Numbered lines are indivisible: an empty preview would offer
            // the same selector forever. Let the existing soft-budget fallback
            // retain this file when even its first line cannot fit.
            if (!read.omitted || read.text.length === 0) return file;
            const nextSelector =
                read.nextLine === undefined
                    ? typeof file.nextSelector === "string"
                        ? file.nextSelector
                        : undefined
                    : continuationSelector(file.content, read.nextLine, file.nextSelector);
            return {
                ...file,
                content: read.text,
                truncated: true,
                ...(nextSelector === undefined ? {} : { nextSelector }),
            };
        });
        const projected = { ...value, files: rendered };
        const currentBytes = resultBytes(projected, content);
        if (currentBytes <= budget) return projected;
        capacity = Math.max(
            0,
            Math.min(Math.floor(capacity * 0.85), capacity - (currentBytes - budget) - 64),
        );
    }
    // Prefer the original evidence over an empty page that cannot advance.
    return value;
}

function projectFileGrep(
    value: RecordValue,
    budget: number,
    content: CallToolResult["content"],
): RecordValue {
    if (!Array.isArray(value.files)) return value;
    const files = value.files.filter((entry): entry is Record<string, JsonValue> =>
        Input.isRecord(entry),
    );
    const summaryMode =
        value.outputMode === "files" ||
        value.outputMode === "count" ||
        files.every((file) => typeof file.content !== "string");
    if (summaryMode) {
        if (typeof value.nextCursor === "string") {
            return value;
        }
        const originalCount = files.length;
        const kept = [...files];
        const project = (): RecordValue => {
            const omitted = originalCount - kept.length;
            return {
                ...value,
                files: kept,
                ...(omitted > 0 ? { omittedFiles: omitted, truncated: true } : {}),
            };
        };
        let projected = project();
        while (resultBytes(projected, content) > budget && kept.length > 0) {
            const step = Math.max(1, Math.floor(kept.length / 4));
            kept.splice(Math.max(0, kept.length - step), step);
            projected = project();
        }
        return projected;
    }
    const demands = files.map((file) =>
        typeof file.content === "string" ? Buffer.byteLength(file.content, "utf8") : 0,
    );
    const shellBytes = resultBytes(
        {
            ...value,
            files: files.map((file) =>
                typeof file.content === "string" ? { ...file, content: "" } : file,
            ),
        },
        content,
    );
    let capacity = Math.max(16 * Math.max(1, files.length), budget - shellBytes - 256);
    for (let attempt = 0; attempt < 12; attempt++) {
        const budgets = allocateByteBudgets(demands, capacity);
        const rendered = files.map((file, index) => {
            if (typeof file.content !== "string") return file;
            const read = shortenNumberedLines(file.content, budgets[index] ?? 0, /^[ *]\d+:/u);
            if (!read.omitted) return file;
            const nextLine =
                read.nextLine ?? (typeof file.nextLine === "number" ? file.nextLine : undefined);
            return {
                ...file,
                content: read.text,
                truncated: true,
                ...(nextLine === undefined ? {} : { nextLine }),
            };
        });
        const projected = { ...value, files: rendered };
        const currentBytes = resultBytes(projected, content);
        if (currentBytes <= budget) return projected;
        capacity = Math.max(
            0,
            Math.min(Math.floor(capacity * 0.85), capacity - (currentBytes - budget) - 64),
        );
    }
    return {
        ...value,
        files: files.map((file) => ({
            ...file,
            content: "",
            truncated: true,
            nextLine: 1,
        })),
    };
}

function projectFileGlob(
    value: RecordValue,
    budget: number,
    content: CallToolResult["content"],
): RecordValue {
    if (!Array.isArray(value.entries)) return value;
    if (typeof value.nextCursor === "string") {
        // The cursor has consumed every entry in this page. Only hints are optional.
        if (!Array.isArray(value.unreachedPatterns) || value.unreachedPatterns.length === 0)
            return value;
        const projected = { ...value };
        const patterns = [...value.unreachedPatterns];
        const previouslyOmitted =
            typeof value.omittedUnreachedPatterns === "number" ? value.omittedUnreachedPatterns : 0;
        do {
            patterns.pop();
            projected.omittedUnreachedPatterns =
                previouslyOmitted + value.unreachedPatterns.length - patterns.length;
            if (patterns.length > 0) projected.unreachedPatterns = patterns;
            else delete projected.unreachedPatterns;
        } while (patterns.length > 0 && resultBytes(projected, content) > budget);
        return projected;
    }
    const originalCount = value.entries.length;
    const entries = [...value.entries];
    const project = (): RecordValue => {
        const omitted = originalCount - entries.length;
        return {
            ...value,
            entries,
            ...(omitted > 0 ? { omittedEntries: omitted, truncated: true } : {}),
        };
    };
    let projected = project();
    while (resultBytes(projected, content) > budget && entries.length > 0) {
        const step = Math.max(1, Math.floor(entries.length / 4));
        entries.splice(Math.max(0, entries.length - step), step);
        projected = project();
    }
    return projected;
}

// A projected string is embedded in JSON. Bound the escaped payload, excluding
// the two quotes already counted in the empty entry or result envelope.
function shortenCodeText(text: string, budget: number, mode: "head" | "middle"): string {
    let high = budget;
    let low = 0;
    let best = "";
    while (low <= high) {
        const limit = high === budget ? budget : Math.floor((low + high) / 2);
        const candidate = shorten(text, limit, mode);
        if (jsonBytes(candidate) - 2 <= budget) {
            best = candidate;
            low = limit + 1;
        } else {
            high = limit - 1;
        }
    }
    return best;
}

function projectCodeEval(
    value: RecordValue,
    budget: number,
    content: CallToolResult["content"],
): RecordValue {
    if (value.mode === "describe") {
        const dts = typeof value.dts === "string" ? value.dts : "";
        if (dts.length === 0) return value;
        let capacity = Math.max(
            0,
            budget - resultBytes({ ...value, dts: "", truncated: true }, content) - 128,
        );
        for (let attempt = 0; attempt < 8; attempt++) {
            const nextDts = shorten(dts, capacity, "head");
            const result: RecordValue = {
                ...value,
                dts: nextDts,
                ...(nextDts !== dts ? { truncated: true } : {}),
            };
            if (resultBytes(result, content) <= budget) return result;
            capacity = Math.floor(capacity * 0.7);
        }
        return { ...value, dts: "", truncated: true };
    }

    if (value.mode !== "eval") return value;

    const rawLogs = Array.isArray(value.logs)
        ? value.logs.filter((entry): entry is Record<string, JsonValue> => Input.isRecord(entry))
        : [];
    const hasValue = value.hasValue === true && value.value !== undefined;
    const baseMeta = Input.isRecord(value.meta) ? value.meta : {};
    const serializedValue = !hasValue
        ? ""
        : typeof value.value === "string"
          ? value.value
          : JSON.stringify(value.value);
    const shellBytes = resultBytes(
        {
            ...value,
            logs: [],
            meta: { ...baseMeta, truncatedLogs: true, truncatedValue: true },
            ...(hasValue ? { value: "" } : {}),
        },
        content,
    );
    let capacity = Math.max(0, budget - shellBytes - 192);
    const valueBytes = hasValue ? jsonBytes(value.value) : 0;
    for (let attempt = 0; attempt < 8; attempt++) {
        const logCapacity = hasValue
            ? Math.max(Math.floor(capacity * 0.35), Math.max(0, capacity - valueBytes))
            : capacity;
        let usedLogBytes = 0;
        let logsTruncated = baseMeta.truncatedLogs === true;
        const keptLogs: JsonValue[] = [];
        for (const entry of rawLogs) {
            const text = typeof entry.text === "string" ? entry.text : "";
            const entryOverhead = jsonBytes({ ...entry, text: "" }) + 4;
            const remainingLogBytes = logCapacity - usedLogBytes - entryOverhead;
            if (remainingLogBytes <= 0) {
                logsTruncated = true;
                break;
            }
            const nextText = shortenCodeText(text, remainingLogBytes, "head");
            if (nextText !== text) logsTruncated = true;
            const nextEntry = { ...entry, text: nextText };
            usedLogBytes += jsonBytes(nextEntry) + 1;
            keptLogs.push(nextEntry);
        }
        const valueCapacity = Math.max(0, capacity - usedLogBytes);
        let shortenedValue: string | undefined;
        let valueTruncated = baseMeta.truncatedValue === true;
        if (hasValue && valueBytes > valueCapacity) {
            shortenedValue = shortenCodeText(serializedValue, valueCapacity, "middle");
            valueTruncated = true;
        }
        const projected: RecordValue = {
            ...value,
            logs: keptLogs,
            meta: {
                ...baseMeta,
                truncatedLogs: logsTruncated,
                truncatedValue: valueTruncated,
            },
            ...(shortenedValue === undefined ? {} : { value: shortenedValue }),
        };
        if (resultBytes(projected, content) <= budget) return projected;
        capacity = Math.floor(capacity * 0.7);
    }
    return {
        ...value,
        logs: [],
        meta: {
            ...baseMeta,
            truncatedLogs: rawLogs.length > 0 || baseMeta.truncatedLogs === true,
            truncatedValue: hasValue || baseMeta.truncatedValue === true,
        },
        ...(hasValue ? { value: "" } : {}),
    };
}

function projectFileEdit(
    value: RecordValue,
    budget: number,
    content: CallToolResult["content"],
): RecordValue {
    if (!Array.isArray(value.operations)) return value;
    const originalCount = value.operations.length;
    const operations = value.operations
        .filter((entry): entry is Record<string, JsonValue> => Input.isRecord(entry))
        .map((operation) => ({ ...operation }));
    for (let index = operations.length - 1; index >= 0; index--) {
        if (typeof operations[index]?.diff === "string") {
            delete operations[index].diff;
            operations[index].truncated = true;
        }
    }
    const originalOmitted =
        typeof value.omittedOperations === "number" ? value.omittedOperations : 0;
    // Compute outcomes from the entire batch before dropping any details.
    const summary = summarizeFileEditOperations(value.operations);
    const failures = summary.failures.map((failure) =>
        shorten(failure, Math.min(600, Math.floor(budget / 12)), "middle"),
    );
    const project = (): RecordValue => {
        const omitted = originalOmitted + originalCount - operations.length;
        return {
            ...value,
            operations,
            ...(omitted > 0 ? { omittedOperations: omitted } : {}),
            editSummary: {
                ...summary,
                failures,
                partial:
                    summary.failedOperations > 0 &&
                    summary.failedOperations < summary.totalOperations,
                omittedOperations: omitted,
                omittedFailures: summary.failedOperations - failures.length,
            },
        };
    };
    let projected = project();
    while (resultBytes(projected, content) > budget && operations.length > 0) {
        // Prefer retaining a failed operation over a successful one.
        let remove = operations.length - 1;
        for (let index = operations.length - 1; index >= 0; index--) {
            if (operations[index]!.status !== "failed") {
                remove = index;
                break;
            }
        }
        operations.splice(remove, 1);
        projected = project();
    }
    return projected;
}

function shortenNumberedLines(
    source: string,
    budget: number,
    pattern: RegExp,
): { text: string; omitted: boolean; nextLine?: number } {
    if (Buffer.byteLength(source, "utf8") <= budget) return { text: source, omitted: false };
    const lines = source.split("\n");
    const kept: string[] = [];
    let used = 0;
    let omitted = 0;
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index]!;
        const next = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
        if (used + next > budget) {
            omitted = index;
            break;
        }
        kept.push(line);
        used += next;
    }
    const first = lines.slice(omitted).find((line) => pattern.test(line));
    const nextLine =
        first === undefined ? undefined : Number.parseInt(first.match(/\d+/u)?.[0] ?? "", 10);
    return {
        text: kept.join("\n"),
        omitted: true,
        ...(nextLine === undefined || !Number.isSafeInteger(nextLine) ? {} : { nextLine }),
    };
}

function continuationSelector(
    content: string,
    nextLine: number,
    existing: JsonValue | undefined,
): string {
    const last = [...content.matchAll(/(?:^|\n)(\d+):/gu)].at(-1)?.[1];
    const lastLine = last === undefined ? nextLine : Number.parseInt(last, 10);
    if (typeof existing !== "string" || lastLine < nextLine) return String(nextLine);
    return `${nextLine}-${lastLine}:raw;next=${existing}`;
}

function shorten(text: string, maxBytes: number, mode: "head" | "middle"): string {
    const data = Buffer.from(text, "utf8");
    if (data.length <= maxBytes) return text;
    const marker =
        "\n... [MCP model output truncated; read a narrower range or retained artifact] ...\n";
    const mark = Buffer.byteLength(marker, "utf8");
    if (maxBytes <= mark) return utf8Edge(data, Math.max(0, maxBytes), false);
    const left = mode === "middle" ? Math.ceil((maxBytes - mark) / 2) : maxBytes - mark;
    const right = mode === "middle" ? maxBytes - mark - left : 0;
    return utf8Edge(data, left, false) + marker + (right === 0 ? "" : utf8Edge(data, right, true));
}

function allocateByteBudgets(demands: readonly number[], totalBudget: number): number[] {
    const allocations = new Array<number>(demands.length).fill(0);
    let remainingBudget = Math.max(0, Math.floor(totalBudget));
    let remaining: number[] = [];
    for (let index = 0; index < demands.length; index++) {
        if ((demands[index] ?? 0) > 0) remaining.push(index);
    }
    while (remaining.length > 0 && remainingBudget > 0) {
        const share = Math.floor(remainingBudget / remaining.length);
        if (share === 0) {
            for (let index = 0; index < remaining.length && remainingBudget > 0; index++) {
                const target = remaining[index]!;
                allocations[target] = (allocations[target] ?? 0) + 1;
                remainingBudget -= 1;
            }
            break;
        }
        let satisfiedAny = false;
        const nextRemaining: number[] = [];
        for (const index of remaining) {
            const need = (demands[index] ?? 0) - (allocations[index] ?? 0);
            if (need <= share) {
                allocations[index] = demands[index] ?? 0;
                remainingBudget -= need;
                satisfiedAny = true;
            } else {
                nextRemaining.push(index);
            }
        }
        if (!satisfiedAny) {
            for (const index of remaining) {
                allocations[index] = (allocations[index] ?? 0) + share;
            }
            remainingBudget -= share * remaining.length;
            for (let index = 0; index < remaining.length && remainingBudget > 0; index++) {
                const target = remaining[index]!;
                allocations[target] = (allocations[target] ?? 0) + 1;
                remainingBudget -= 1;
            }
            break;
        }
        remaining = nextRemaining;
    }
    return allocations;
}

function utf8Edge(data: Buffer, bytes: number, tail: boolean): string {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (let removed = 0; removed <= 4 && removed <= bytes; removed++) {
        const length = bytes - removed;
        const segment = tail ? data.subarray(data.length - length) : data.subarray(0, length);
        try {
            return decoder.decode(segment);
        } catch {
            /* partial code point */
        }
    }
    return "";
}

function jsonBytes(value: JsonValue): number {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function resultBytes(value: JsonValue, content: CallToolResult["content"]): number {
    return (
        jsonBytes(value) +
        content.reduce(
            (bytes, entry) =>
                bytes + (entry.type === "text" ? Buffer.byteLength(entry.text, "utf8") : 0),
            0,
        )
    );
}
