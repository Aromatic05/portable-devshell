import type {
    ApprovalDecision,
    JsonObject,
    JsonValue,
    SlashCommandDescriptor,
    TokenUsage,
    UsageQuotaWindow,
} from "@portable-devshell/harness-contracts";
import {
    asBoolean,
    asNumber,
    asString,
    isApprovalAllowed,
    isRecord,
    isSessionScopeApproval,
    toJsonValue,
} from "@portable-devshell/harness-driver-core";

export { asBoolean, asNumber, asString, isRecord, toJsonValue };

export function extractTextContent(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }
    if (Array.isArray(content)) {
        const parts: string[] = [];
        for (const item of content) {
            if (typeof item === "string") {
                parts.push(item);
            } else if (isRecord(item)) {
                const text = asString(item.text) ?? asString(item.content);
                if (text !== undefined) {
                    parts.push(text);
                } else {
                    parts.push(JSON.stringify(toJsonValue(item)));
                }
            }
        }
        return parts.join("\n");
    }
    if (content === undefined || content === null) {
        return "";
    }
    return JSON.stringify(toJsonValue(content));
}

export interface ClaudeInitEvent {
    kind: "init";
    sessionId?: string;
    model?: string;
    slashCommands?: readonly SlashCommandDescriptor[];
}

export interface ClaudeStreamDeltaEvent {
    kind: "stream_delta";
    deltaType: "text" | "thinking";
    index: number;
    delta: string;
}

export interface ClaudeStreamUsageEvent {
    kind: "stream_usage";
    phase: "message_start" | "message_delta";
    usage: TokenUsage;
    hasInputTokens: boolean;
}

export interface ClaudeAssistantToolUse {
    kind: "tool_use";
    id: string;
    name: string;
    input: JsonValue;
}

export interface ClaudeAssistantText {
    kind: "text";
    text: string;
}

export interface ClaudeAssistantThinking {
    kind: "thinking";
    thinking: string;
}

export type ClaudeAssistantBlock =
    ClaudeAssistantToolUse | ClaudeAssistantText | ClaudeAssistantThinking;

export interface ClaudeAssistantEvent {
    kind: "assistant";
    blocks: readonly ClaudeAssistantBlock[];
}

export interface ClaudeToolResultBlock {
    toolUseId: string;
    content: string;
    isError: boolean;
}

export interface ClaudeUserEvent {
    kind: "user";
    toolResults: readonly ClaudeToolResultBlock[];
}

export interface ClaudeResultEvent {
    kind: "result";
    sessionId?: string;
    isError: boolean;
    resultText?: string;
    errorMessage?: string;
    usage?: TokenUsage;
    contextWindow?: number;
}

export interface ClaudeRateLimitEvent {
    kind: "rate_limit_event";
    window: UsageQuotaWindow;
    status?: string;
}

export interface ClaudeControlRequestEvent {
    kind: "control_request";
    requestId: string;
    subtype: string;
    toolName: string;
    summary: string;
    input: JsonValue;
    permissionSuggestions?: readonly JsonValue[];
}

export interface ClaudeControlResponseEvent {
    kind: "control_response";
    requestId: string;
    subtype: "success" | "error";
    response?: Record<string, unknown>;
    error?: string;
}

export interface ClaudeToolProgressEvent {
    kind: "tool_progress";
    toolUseId: string;
    chunk: string;
    isCumulative?: boolean;
}

export type ParsedClaudeEvent =
    | ClaudeInitEvent
    | ClaudeStreamDeltaEvent
    | ClaudeStreamUsageEvent
    | ClaudeAssistantEvent
    | ClaudeUserEvent
    | ClaudeResultEvent
    | ClaudeRateLimitEvent
    | ClaudeControlRequestEvent
    | ClaudeControlResponseEvent
    | ClaudeToolProgressEvent;

export interface ClaudeUserImageBlock {
    readonly mediaType: string;
    readonly data: string;
}

function normalizeResetTimestamp(raw: unknown): string | undefined {
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }
    const num = asNumber(raw);
    if (num === undefined || num <= 0) return undefined;
    const ms = num < 1_000_000_000_000 ? num * 1000 : num;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function classifyRateLimitWindow(rateLimitType: string): {
    id: string;
    kind: UsageQuotaWindow["kind"];
    label: string;
    windowDurationMins?: number;
} {
    const normalized = rateLimitType.trim().toLowerCase();
    if (
        normalized === "five_hour" ||
        normalized === "5h" ||
        normalized === "session" ||
        normalized.includes("five_hour")
    ) {
        return {
            id: normalized || "five_hour",
            kind: "session",
            label: "5-Hour Session",
            windowDurationMins: 300,
        };
    }
    if (
        normalized === "seven_day" ||
        normalized === "7d" ||
        normalized === "weekly" ||
        normalized.startsWith("seven_day")
    ) {
        const suffix = normalized.replace(/^seven_day_?/u, "");
        const label = suffix
            ? `7-Day Weekly (${suffix.charAt(0).toUpperCase()}${suffix.slice(1)})`
            : "7-Day Weekly";
        return {
            id: normalized || "seven_day",
            kind: "weekly",
            label,
            windowDurationMins: 10_080,
        };
    }
    if (normalized === "monthly" || normalized === "30d") {
        return {
            id: normalized,
            kind: "monthly",
            label: "Monthly",
            windowDurationMins: 43_200,
        };
    }
    return {
        id: normalized || "rate_limit",
        kind: "other",
        label: rateLimitType.trim() || "Rate Limit",
    };
}

function extractEntryContextWindow(entry: unknown): number | undefined {
    if (!isRecord(entry)) return undefined;
    const cw = asNumber(entry.contextWindow) ?? asNumber(entry.context_window);
    if (cw !== undefined && cw > 0) {
        return Math.floor(cw);
    }
    return undefined;
}

export function parseModelUsageContextWindow(
    raw: unknown,
    activeModel?: string,
): number | undefined {
    if (!isRecord(raw)) return undefined;

    const trimmedActive = activeModel?.trim();
    if (trimmedActive) {
        // 1. Exact key match
        const exact = extractEntryContextWindow(raw[trimmedActive]);
        if (exact !== undefined) return exact;

        // 2. Case-insensitive / stripped-[1m] / prefix match
        const activeLower = trimmedActive.toLowerCase();
        const activeBase = activeLower.replace(/\[\s*1m\s*\]$/u, "");
        for (const [key, entry] of Object.entries(raw)) {
            const keyLower = key.trim().toLowerCase();
            const keyBase = keyLower.replace(/\[\s*1m\s*\]$/u, "");
            if (
                keyLower === activeLower ||
                keyBase === activeBase ||
                keyLower.startsWith(activeBase) ||
                activeBase.startsWith(keyBase)
            ) {
                const cw = extractEntryContextWindow(entry);
                if (cw !== undefined) return cw;
            }
        }
    }

    for (const entry of Object.values(raw)) {
        const cw = extractEntryContextWindow(entry);
        if (cw !== undefined) return cw;
    }
    return undefined;
}

function parseModelUsageFallbackTokens(raw: unknown): TokenUsage | undefined {
    if (!isRecord(raw)) return undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let hasCached = false;
    let found = false;

    for (const entry of Object.values(raw)) {
        if (!isRecord(entry)) continue;
        const parsed = parseUsage(entry);
        if (!parsed) continue;
        found = true;
        inputTokens += parsed.inputTokens;
        outputTokens += parsed.outputTokens;
        if (parsed.cachedTokens !== undefined) {
            hasCached = true;
            cachedTokens += parsed.cachedTokens;
        }
    }

    if (!found) return undefined;
    return {
        inputTokens,
        outputTokens,
        ...(hasCached ? { cachedTokens } : {}),
    };
}

export function parseUsage(raw: unknown): TokenUsage | undefined {
    if (!isRecord(raw)) return undefined;
    const baseInput = asNumber(raw.input_tokens) ?? asNumber(raw.inputTokens);
    const outputTokens = asNumber(raw.output_tokens) ?? asNumber(raw.outputTokens);
    const cacheRead =
        asNumber(raw.cache_read_input_tokens) ??
        asNumber(raw.cacheReadInputTokens) ??
        asNumber(raw.cached_tokens) ??
        asNumber(raw.cachedTokens);
    const cacheCreation =
        asNumber(raw.cache_creation_input_tokens) ?? asNumber(raw.cacheCreationInputTokens);

    if (
        baseInput === undefined &&
        outputTokens === undefined &&
        cacheRead === undefined &&
        cacheCreation === undefined
    ) {
        return undefined;
    }

    const cachedTokens = cacheRead !== undefined ? cacheRead : undefined;
    const totalInputTokens = (baseInput ?? 0) + (cacheRead ?? 0) + (cacheCreation ?? 0);

    return {
        inputTokens: totalInputTokens,
        outputTokens: outputTokens ?? 0,
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    };
}

function hasUsageInputFields(raw: unknown): boolean {
    if (!isRecord(raw)) return false;
    return (
        asNumber(raw.input_tokens) !== undefined ||
        asNumber(raw.inputTokens) !== undefined ||
        asNumber(raw.cache_read_input_tokens) !== undefined ||
        asNumber(raw.cacheReadInputTokens) !== undefined ||
        asNumber(raw.cached_tokens) !== undefined ||
        asNumber(raw.cachedTokens) !== undefined ||
        asNumber(raw.cache_creation_input_tokens) !== undefined ||
        asNumber(raw.cacheCreationInputTokens) !== undefined
    );
}

function parseAssistantBlocks(rawContent: unknown): ClaudeAssistantBlock[] {
    if (!Array.isArray(rawContent)) return [];
    const blocks: ClaudeAssistantBlock[] = [];

    for (const entry of rawContent) {
        if (!isRecord(entry)) continue;
        const blockType = asString(entry.type);
        if (blockType === "tool_use") {
            const id = asString(entry.id);
            const name = asString(entry.name);
            if (id && name) {
                blocks.push({
                    kind: "tool_use",
                    id,
                    name,
                    input: entry.input !== undefined ? toJsonValue(entry.input) : {},
                });
            }
        } else if (blockType === "text") {
            const text = asString(entry.text);
            if (text !== undefined) {
                blocks.push({ kind: "text", text });
            }
        } else if (blockType === "thinking") {
            const thinking = asString(entry.thinking);
            if (thinking !== undefined) {
                blocks.push({ kind: "thinking", thinking });
            }
        }
    }

    return blocks;
}

function parseToolResults(rawContent: unknown): ClaudeToolResultBlock[] {
    if (!Array.isArray(rawContent)) return [];
    const results: ClaudeToolResultBlock[] = [];

    for (const entry of rawContent) {
        if (!isRecord(entry)) continue;
        if (asString(entry.type) !== "tool_result") continue;
        const toolUseId = asString(entry.tool_use_id);
        if (!toolUseId) continue;
        results.push({
            toolUseId,
            content: extractTextContent(entry.content),
            isError: asBoolean(entry.is_error) ?? false,
        });
    }

    return results;
}

function normalizeArgumentHint(raw: unknown): string | undefined {
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }
    if (Array.isArray(raw)) {
        const parts = raw
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter((item) => item.length > 0);
        return parts.length > 0 ? parts.join(" ") : undefined;
    }
    return undefined;
}

export function parseSlashCommands(raw: unknown): readonly SlashCommandDescriptor[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const seen = new Set<string>();
    const commands: SlashCommandDescriptor[] = [];

    for (const entry of raw) {
        if (typeof entry === "string") {
            const name = entry.trim().replace(/^\/+/u, "");
            const key = name.toLowerCase();
            if (!name || seen.has(key)) continue;
            seen.add(key);
            commands.push({
                name,
                description: `Claude Code /${name}`,
                source: "provider",
            });
        } else if (isRecord(entry)) {
            const rawName = asString(entry.name) ?? asString(entry.command);
            const name = rawName?.trim().replace(/^\/+/u, "");
            const key = name?.toLowerCase();
            if (!name || !key || seen.has(key)) continue;
            seen.add(key);
            const description =
                asString(entry.menuDescription)?.trim() ||
                asString(entry.description)?.trim() ||
                `Claude Code /${name}`;
            const argumentHint = normalizeArgumentHint(entry.argumentHint ?? entry.argument_hint);
            commands.push({
                name,
                description,
                source: "provider",
                ...(argumentHint ? { argumentHint } : {}),
            });
        }
    }

    return commands.length > 0 ? commands : undefined;
}

function extractProgressTextFromRecord(
    record: Record<string, unknown>,
): { readonly chunk: string; readonly isCumulative: boolean } | undefined {
    const incremental =
        asString(record.delta) ??
        asString(record.chunk) ??
        asString(record.output) ??
        asString(record.stdout) ??
        asString(record.stderr) ??
        asString(record.text) ??
        asString(record.message);
    if (incremental && incremental.length > 0) {
        return { chunk: incremental, isCumulative: false };
    }
    if (record.content !== undefined) {
        const contentText = extractTextContent(record.content);
        if (contentText.length > 0) {
            return { chunk: contentText, isCumulative: false };
        }
    }
    const cumulative = asString(record.fullOutput) ?? asString(record.full_output);
    if (cumulative && cumulative.length > 0) {
        return { chunk: cumulative, isCumulative: true };
    }
    return undefined;
}

function parseClaudeToolProgressRecord(
    raw: Record<string, unknown>,
    preferDataFirst: boolean,
): ClaudeToolProgressEvent | null {
    const data = isRecord(raw.data) ? raw.data : undefined;
    const toolUseId =
        asString(raw.tool_use_id) ??
        asString(raw.toolUseId) ??
        asString(raw.toolUseID) ??
        asString(raw.parent_tool_use_id) ??
        asString(raw.parentToolUseId) ??
        asString(raw.parentToolUseID) ??
        asString(raw.call_id) ??
        asString(raw.callId) ??
        (data
            ? (asString(data.tool_use_id) ??
              asString(data.toolUseId) ??
              asString(data.toolUseID) ??
              asString(data.parent_tool_use_id) ??
              asString(data.parentToolUseId) ??
              asString(data.parentToolUseID) ??
              asString(data.call_id) ??
              asString(data.callId))
            : undefined);
    if (!toolUseId) return null;

    const extracted = preferDataFirst
        ? ((data ? extractProgressTextFromRecord(data) : undefined) ??
          extractProgressTextFromRecord(raw))
        : (extractProgressTextFromRecord(raw) ??
          (data ? extractProgressTextFromRecord(data) : undefined));

    if (!extracted) return null;
    return {
        kind: "tool_progress",
        toolUseId,
        chunk: extracted.chunk,
        isCumulative: extracted.isCumulative,
    };
}

export function parseClaudeStreamLine(
    line: string,
    activeModel?: string,
): ParsedClaudeEvent | null {
    const trimmed = line.trim();
    if (!trimmed) return null;

    let raw: unknown;
    try {
        raw = JSON.parse(trimmed);
    } catch {
        return null;
    }

    if (!isRecord(raw)) return null;
    const type = asString(raw.type);

    if (type === "system") {
        const subtype = asString(raw.subtype);
        if (subtype === "init") {
            const slashCommands = parseSlashCommands(raw.slash_commands);
            const model = asString(raw.model)?.trim() || undefined;
            return {
                kind: "init",
                sessionId: asString(raw.session_id),
                ...(model ? { model } : {}),
                ...(slashCommands ? { slashCommands } : {}),
            };
        }
        if (
            subtype === "tool_progress" ||
            subtype === "task_progress" ||
            subtype === "mcp_progress"
        ) {
            return parseClaudeToolProgressRecord(raw, true);
        }
        return null;
    }

    if (type === "tool_progress" || type === "progress") {
        return parseClaudeToolProgressRecord(raw, type === "progress");
    }

    if (type === "stream_event") {
        const event = raw.event;
        if (!isRecord(event)) return null;
        const eventType = asString(event.type);

        if (eventType === "tool_progress" || eventType === "tool_result_delta") {
            return parseClaudeToolProgressRecord(event, false);
        }

        if (eventType === "content_block_delta") {
            const delta = event.delta;
            if (!isRecord(delta)) return null;
            const index = asNumber(event.index) ?? 0;
            const deltaType = asString(delta.type);

            if (deltaType === "text_delta") {
                const text = asString(delta.text);
                if (text !== undefined) {
                    return {
                        kind: "stream_delta",
                        deltaType: "text",
                        index,
                        delta: text,
                    };
                }
            } else if (deltaType === "thinking_delta") {
                const thinking = asString(delta.thinking);
                if (thinking !== undefined) {
                    return {
                        kind: "stream_delta",
                        deltaType: "thinking",
                        index,
                        delta: thinking,
                    };
                }
            }
            return null;
        }

        if (eventType === "message_start") {
            const message = isRecord(event.message) ? event.message : undefined;
            const rawUsage = message?.usage ?? event.usage;
            const usage = parseUsage(rawUsage);
            if (usage) {
                return {
                    kind: "stream_usage",
                    phase: "message_start",
                    usage,
                    hasInputTokens: hasUsageInputFields(rawUsage),
                };
            }
            return null;
        }

        if (eventType === "message_delta") {
            const rawUsage = event.usage;
            const usage = parseUsage(rawUsage);
            if (usage) {
                return {
                    kind: "stream_usage",
                    phase: "message_delta",
                    usage,
                    hasInputTokens: hasUsageInputFields(rawUsage),
                };
            }
            return null;
        }

        return null;
    }

    if (type === "assistant") {
        const message = isRecord(raw.message) ? raw.message : raw;
        const blocks = parseAssistantBlocks(message.content);
        if (blocks.length === 0) return null;
        return {
            kind: "assistant",
            blocks,
        };
    }

    if (type === "user") {
        const message = isRecord(raw.message) ? raw.message : raw;
        const toolResults = parseToolResults(message.content);
        if (toolResults.length === 0) return null;
        return {
            kind: "user",
            toolResults,
        };
    }

    if (type === "rate_limit_event") {
        const info = isRecord(raw.rate_limit_info)
            ? raw.rate_limit_info
            : isRecord(raw.rateLimitInfo)
              ? raw.rateLimitInfo
              : raw;
        const rateLimitType =
            asString(info.rateLimitType) ?? asString(info.rate_limit_type) ?? "rate_limit";
        const rawUtil = asNumber(info.utilization);
        const status = asString(info.status);
        const resetsAt = normalizeResetTimestamp(info.resetsAt ?? info.resets_at);

        let usedPercent: number;
        if (rawUtil !== undefined) {
            const pct = rawUtil > 1 ? rawUtil : rawUtil * 100;
            usedPercent = Math.min(100, Math.max(0, Math.round(pct * 10) / 10));
        } else if (status === "rejected") {
            usedPercent = 100;
        } else {
            return null;
        }

        const remainingPercent = Math.max(0, Math.round((100 - usedPercent) * 10) / 10);
        const meta = classifyRateLimitWindow(rateLimitType);

        return {
            kind: "rate_limit_event",
            window: {
                id: meta.id,
                kind: meta.kind,
                label: meta.label,
                usedPercent,
                remainingPercent,
                ...(resetsAt ? { resetsAt } : {}),
                ...(meta.windowDurationMins !== undefined
                    ? { windowDurationMins: meta.windowDurationMins }
                    : {}),
            },
            ...(status ? { status } : {}),
        };
    }

    if (type === "result") {
        const subtype = asString(raw.subtype);
        const isError =
            asBoolean(raw.is_error) === true ||
            (subtype !== undefined && subtype.startsWith("error"));
        const resultText = asString(raw.result);
        const errorsList = Array.isArray(raw.errors)
            ? raw.errors.filter((item): item is string => typeof item === "string")
            : [];
        const errorMessage = isError
            ? (resultText ??
              (errorsList.length > 0 ? errorsList.join("; ") : undefined) ??
              subtype ??
              "Claude turn failed")
            : undefined;
        const rawModelUsage = raw.modelUsage ?? raw.model_usage;
        const usage = parseUsage(raw.usage) ?? parseModelUsageFallbackTokens(rawModelUsage);
        const contextWindow = parseModelUsageContextWindow(rawModelUsage, activeModel);

        return {
            kind: "result",
            sessionId: asString(raw.session_id),
            isError,
            resultText,
            errorMessage,
            usage,
            ...(contextWindow !== undefined ? { contextWindow } : {}),
        };
    }

    if (type === "control_request") {
        const requestId = asString(raw.request_id) ?? asString(raw.requestId);
        if (!requestId) return null;

        const reqObj = isRecord(raw.request) ? raw.request : raw;
        const subtype = asString(reqObj.subtype) ?? "can_use_tool";
        const toolName = asString(reqObj.tool_name) ?? asString(reqObj.toolName) ?? subtype;
        const input = reqObj.input !== undefined ? toJsonValue(reqObj.input) : {};
        const summary =
            asString(reqObj.description) ??
            asString(reqObj.summary) ??
            `Approve Claude tool "${toolName}"`;
        const permissionSuggestions = Array.isArray(reqObj.permission_suggestions)
            ? reqObj.permission_suggestions.map((item) => toJsonValue(item))
            : undefined;

        return {
            kind: "control_request",
            requestId,
            subtype,
            toolName,
            summary,
            input,
            ...(permissionSuggestions && permissionSuggestions.length > 0
                ? { permissionSuggestions }
                : {}),
        };
    }

    if (type === "control_response") {
        const resp = isRecord(raw.response) ? raw.response : undefined;
        if (!resp) return null;
        const requestId = asString(resp.request_id) ?? asString(resp.requestId);
        if (!requestId) return null;
        const subtype = asString(resp.subtype) === "error" ? "error" : "success";
        const payload = isRecord(resp.response) ? resp.response : undefined;
        const error =
            subtype === "error"
                ? (asString(resp.error) ??
                  (isRecord(resp.error) ? asString(resp.error.message) : undefined) ??
                  "Control request failed")
                : undefined;

        return {
            kind: "control_response",
            requestId,
            subtype,
            ...(payload ? { response: payload } : {}),
            ...(error ? { error } : {}),
        };
    }

    return null;
}

export function formatClaudeUserMessage(
    text: string,
    images?: readonly ClaudeUserImageBlock[],
): string {
    if (!images || images.length === 0) {
        return `${JSON.stringify({
            type: "user",
            message: {
                role: "user",
                content: text,
            },
        })}\n`;
    }

    const contentBlocks: JsonObject[] = [];
    if (text.length > 0) {
        contentBlocks.push({
            type: "text",
            text,
        });
    }
    for (const image of images) {
        contentBlocks.push({
            type: "image",
            source: {
                type: "base64",
                media_type: image.mediaType,
                data: image.data,
            },
        });
    }

    return `${JSON.stringify({
        type: "user",
        message: {
            role: "user",
            content: contentBlocks,
        },
    })}\n`;
}

export function formatClaudeControlRequest(
    requestId: string,
    request: Record<string, unknown>,
): string {
    return `${JSON.stringify({
        type: "control_request",
        request_id: requestId,
        request,
    })}\n`;
}

export function formatClaudeControlResponse(
    requestId: string,
    decision: ApprovalDecision,
    input: JsonValue,
    permissionSuggestions?: readonly JsonValue[],
    denyMessage?: string,
): string {
    const updatedInput = isRecord(input) ? input : {};
    const innerResponse: Record<string, unknown> = !isApprovalAllowed(decision)
        ? {
              behavior: "deny",
              message: denyMessage ?? "Denied by user approval policy",
          }
        : {
              behavior: "allow",
              updatedInput,
              ...(isSessionScopeApproval(decision) &&
              permissionSuggestions &&
              permissionSuggestions.length > 0
                  ? { updatedPermissions: permissionSuggestions }
                  : {}),
          };

    return `${JSON.stringify({
        type: "control_response",
        response: {
            subtype: "success",
            request_id: requestId,
            response: innerResponse,
        },
    })}\n`;
}
