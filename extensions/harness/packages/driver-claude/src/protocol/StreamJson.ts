import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

export {
    asBoolean,
    asNumber,
    asString,
    isRecord,
    toJsonValue,
} from "@portable-devshell/harness-driver-core";

const CACHE_READ_KEYS =
    "cache_read_input_tokens cacheReadInputTokens cached_tokens cachedTokens".split(" ");
const ALL_INPUT_KEYS = [
    "input_tokens",
    "inputTokens",
    ...CACHE_READ_KEYS,
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
];
const TOOL_ID_KEYS =
    "tool_use_id toolUseId toolUseID parent_tool_use_id parentToolUseId parentToolUseID call_id callId".split(
        " ",
    );
const PROGRESS_KEYS = "delta chunk output stdout stderr text message".split(" ");

export interface ClaudeAssistantToolUse {
    kind: "tool_use";
    id: string;
    name: string;
    input: C.JsonValue;
}
export type ClaudeAssistantBlock =
    | ClaudeAssistantToolUse
    | { kind: "text"; text: string }
    | { kind: "thinking"; thinking: string };
export interface ClaudeControlRequestEvent {
    kind: "control_request";
    requestId: string;
    subtype: string;
    toolName: string;
    summary: string;
    input: C.JsonValue;
    permissionSuggestions?: readonly C.JsonValue[];
}
export type ParsedClaudeEvent =
    | {
          kind: "init";
          sessionId?: string;
          model?: string;
          slashCommands?: readonly C.SlashCommandDescriptor[];
      }
    | { kind: "stream_delta"; deltaType: "text" | "thinking"; index: number; delta: string }
    | {
          kind: "stream_usage";
          phase: "message_start" | "message_delta";
          usage: C.TokenUsage;
          hasInputTokens: boolean;
      }
    | { kind: "assistant"; blocks: readonly ClaudeAssistantBlock[] }
    | {
          kind: "user";
          toolResults: readonly { toolUseId: string; content: string; isError: boolean }[];
          notices?: readonly { level: C.SystemNoticeLevel; text: string }[];
      }
    | { kind: "notice"; level: C.SystemNoticeLevel; text: string }
    | {
          kind: "result";
          sessionId?: string;
          isError: boolean;
          resultText?: string;
          errorMessage?: string;
          usage?: C.TokenUsage;
          contextWindow?: number;
      }
    | { kind: "rate_limit_event"; window: C.UsageQuotaWindow; status?: string }
    | ClaudeControlRequestEvent
    | {
          kind: "control_response";
          requestId: string;
          subtype: "success" | "error";
          response?: Record<string, unknown>;
          error?: string;
      }
    | { kind: "tool_progress"; toolUseId: string; chunk: string; isCumulative?: boolean }
    | { kind: "thread_title_updated"; title: string };
export interface ClaudeUserImageBlock {
    readonly mediaType: string;
    readonly data: string;
}

const jsonLine = (v: unknown) => `${JSON.stringify(v)}\n`;
const clampPct = (v: number) => Math.min(100, Math.max(0, Math.round(v * 10) / 10));

function normalizeIsoTimestamp(raw: unknown): string | undefined {
    const s = Core.asOptionalString(raw);
    if (s) {
        const ms = Date.parse(s);
        return Number.isNaN(ms) ? s : new Date(ms).toISOString();
    }
    const n = Core.asNumber(raw);
    const d = n && n > 0 ? new Date(n < 1e12 ? n * 1000 : n) : undefined;
    return d && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined;
}

export function buildQuotaWindow(
    id: string,
    kind: C.UsageQuotaWindow["kind"],
    label: string,
    rawPct: number,
    windowDurationMins?: number,
    rawResetsAt?: unknown,
): C.UsageQuotaWindow {
    const usedPercent = clampPct(rawPct);
    return {
        id,
        kind,
        label,
        usedPercent,
        remainingPercent: clampPct(100 - usedPercent),
        ...Core.compactObj({ resetsAt: normalizeIsoTimestamp(rawResetsAt), windowDurationMins }),
    };
}

export function extractTextContent(content: unknown): string {
    if (typeof content === "string") return content;
    if (content == null) return "";
    if (!Array.isArray(content)) return JSON.stringify(Core.toJsonValue(content));
    return content
        .flatMap((x) =>
            typeof x === "string"
                ? [x]
                : Core.isRecord(x)
                  ? [
                        Core.asString(x.text) ??
                            Core.asString(x.content) ??
                            JSON.stringify(Core.toJsonValue(x)),
                    ]
                  : [],
        )
        .join("\n");
}

function classifyRateLimit(rawType: string): [string, C.UsageQuotaWindow["kind"], string, number?] {
    const n = rawType.trim().toLowerCase();
    if (/^(five_hour|5h|session)$|five_hour/u.test(n))
        return [n || "five_hour", "session", "5-Hour Session", 300];
    if (/^(seven_day|7d|weekly)$|^seven_day/u.test(n)) {
        const s = n.replace(/^seven_day_?/u, "");
        return [
            n || "seven_day",
            "weekly",
            s ? `7-Day Weekly (${s[0].toUpperCase()}${s.slice(1)})` : "7-Day Weekly",
            10_080,
        ];
    }
    return n === "monthly" || n === "30d"
        ? [n, "monthly", "Monthly", 43_200]
        : [n || "rate_limit", "other", rawType.trim() || "Rate Limit"];
}

const entryCtx = (e: unknown): number | undefined => {
    const cw = Core.pickNumber(e, "contextWindow", "context_window");
    return cw && cw > 0 ? Math.floor(cw) : undefined;
};

export function parseModelUsageContextWindow(
    raw: unknown,
    activeModel?: string,
): number | undefined {
    if (!Core.isRecord(raw)) return undefined;
    const active = activeModel?.trim();
    if (active) {
        const exact = entryCtx(raw[active]);
        if (exact !== undefined) return exact;
        const low = active.toLowerCase();
        const base = low.replace(/\[\s*1m\s*\]$/u, "");
        for (const [k, e] of Object.entries(raw)) {
            const kl = k.trim().toLowerCase();
            const kb = kl.replace(/\[\s*1m\s*\]$/u, "");
            if (kl === low || kb === base || kl.startsWith(base) || base.startsWith(kb)) {
                const cw = entryCtx(e);
                if (cw !== undefined) return cw;
            }
        }
    }
    return Object.values(raw)
        .map(entryCtx)
        .find((cw) => cw !== undefined);
}

export function parseUsage(raw: unknown): C.TokenUsage | undefined {
    if (!Core.isRecord(raw)) return undefined;
    const base = Core.pickNumber(raw, "input_tokens", "inputTokens");
    const out = Core.pickNumber(raw, "output_tokens", "outputTokens");
    const read = Core.pickNumber(raw, ...CACHE_READ_KEYS);
    const create = Core.pickNumber(raw, "cache_creation_input_tokens", "cacheCreationInputTokens");
    if (base === undefined && out === undefined && read === undefined && create === undefined)
        return undefined;
    return {
        inputTokens: (base ?? 0) + (read ?? 0) + (create ?? 0),
        outputTokens: out ?? 0,
        ...Core.compactObj({ cachedTokens: read, cacheCreationTokens: create }),
    };
}

function sumModelUsage(raw: unknown): C.TokenUsage | undefined {
    if (!Core.isRecord(raw)) return undefined;
    const list = Object.values(raw)
        .map(parseUsage)
        .filter((u): u is C.TokenUsage => Boolean(u));
    if (!list.length) return undefined;
    const sumOpt = (k: "cachedTokens" | "cacheCreationTokens") => {
        const vals = list.map((u) => u[k]).filter((v): v is number => v !== undefined);
        return vals.length ? vals.reduce((s, v) => s + v, 0) : undefined;
    };
    return {
        inputTokens: list.reduce((s, u) => s + u.inputTokens, 0),
        outputTokens: list.reduce((s, u) => s + u.outputTokens, 0),
        ...Core.compactObj({
            cachedTokens: sumOpt("cachedTokens"),
            cacheCreationTokens: sumOpt("cacheCreationTokens"),
        }),
    };
}

export function parseSlashCommands(raw: unknown): readonly C.SlashCommandDescriptor[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const seen = new Set<string>();
    const out: C.SlashCommandDescriptor[] = [];
    for (const e of raw) {
        const name = (typeof e === "string" ? e : Core.pickString(e, "name", "command"))
            ?.trim()
            .replace(/^\/+/u, "");
        const key = name?.toLowerCase();
        if (!name || !key || seen.has(key)) continue;
        seen.add(key);
        const rec = Core.isRecord(e) ? e : undefined;
        const rh = rec ? (rec.argumentHint ?? rec.argument_hint) : undefined;
        const arrHint = Array.isArray(rh)
            ? rh.map(Core.asOptionalString).filter(Boolean).join(" ")
            : "";
        out.push({
            name,
            description:
                (rec && Core.pickString(rec, "menuDescription", "description")) ||
                `Claude Code /${name}`,
            source: "provider",
            ...Core.compactObj({
                argumentHint: Core.asOptionalString(rh) ?? (arrHint || undefined),
            }),
        });
    }
    return out.length ? out : undefined;
}

function parseToolProgress(
    raw: Record<string, unknown>,
    dataFirst: boolean,
): ParsedClaudeEvent | null {
    const data = Core.isRecord(raw.data) ? raw.data : undefined;
    const toolUseId =
        Core.pickString(raw, ...TOOL_ID_KEYS) ?? Core.pickString(data, ...TOOL_ID_KEYS);
    if (!toolUseId) return null;
    for (const r of dataFirst ? [data, raw] : [raw, data]) {
        if (!r) continue;
        const inc = PROGRESS_KEYS.map((k) => Core.asString(r[k])).find(Boolean);
        if (inc) return { kind: "tool_progress", toolUseId, chunk: inc, isCumulative: false };
        const txt = r.content !== undefined ? extractTextContent(r.content) : "";
        if (txt) return { kind: "tool_progress", toolUseId, chunk: txt, isCumulative: false };
        const full = Core.asString(r.fullOutput) || Core.asString(r.full_output);
        if (full) return { kind: "tool_progress", toolUseId, chunk: full, isCumulative: true };
    }
    return null;
}

function parseStreamEvent(ev: Record<string, unknown>): ParsedClaudeEvent | null {
    const t = Core.asString(ev.type);
    if (t === "tool_progress" || t === "tool_result_delta") return parseToolProgress(ev, false);
    if (t === "content_block_delta" && Core.isRecord(ev.delta)) {
        const [index, dt] = [Core.asNumber(ev.index) ?? 0, Core.asString(ev.delta.type)];
        if (dt === "text_delta" && typeof ev.delta.text === "string")
            return { kind: "stream_delta", deltaType: "text", index, delta: ev.delta.text };
        if (dt === "thinking_delta" && typeof ev.delta.thinking === "string")
            return { kind: "stream_delta", deltaType: "thinking", index, delta: ev.delta.thinking };
    }
    if (t === "message_start" || t === "message_delta") {
        const ru =
            t === "message_start" && Core.isRecord(ev.message)
                ? (ev.message.usage ?? ev.usage)
                : ev.usage;
        const usage = parseUsage(ru);
        if (usage)
            return {
                kind: "stream_usage",
                phase: t,
                usage,
                hasInputTokens: Core.pickNumber(ru, ...ALL_INPUT_KEYS) !== undefined,
            };
    }
    return null;
}

const TASK_NOTIFICATION_XML_RE = /<task-notification\b[^>]*>([\s\S]*?)<\/task-notification>/giu;
const FAILED_TASK_STATUS_RE = /^(?:failed|error|errored|killed|cancelled|canceled|stopped)$/iu;
const TASK_SYSTEM_IGNORE_SUBTYPES = new Set([
    "task_started",
    "task_updated",
    "background_tasks_changed",
]);

function extractXmlTag(body: string, tag: string): string | undefined {
    const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "iu").exec(body);
    const val = m?.[1]?.trim();
    return val || undefined;
}

function formatTaskNotification(info: {
    taskId?: string;
    toolUseId?: string;
    status?: string;
    summary?: string;
}): { level: C.SystemNoticeLevel; text: string } | null {
    const id = info.taskId ?? info.toolUseId;
    const status = info.status?.trim();
    const summary = info.summary?.replace(/\s+/gu, " ").trim();
    if (!id && !summary) return null;
    const normStatus = status || "completed";
    const level: C.SystemNoticeLevel = FAILED_TASK_STATUS_RE.test(normStatus) ? "warning" : "info";
    const head = id ? `Task ${id} (${normStatus})` : `Task (${normStatus})`;
    return { level, text: summary ? `${head}: ${summary}` : head };
}

function parseXmlTaskNotifications(
    text: string,
): readonly { level: C.SystemNoticeLevel; text: string }[] {
    if (!text.includes("<task-notification")) return [];
    const notices: Array<{ level: C.SystemNoticeLevel; text: string }> = [];
    for (const m of text.matchAll(TASK_NOTIFICATION_XML_RE)) {
        const body = m[1] ?? "";
        const notice = formatTaskNotification({
            taskId: extractXmlTag(body, "task-id"),
            toolUseId: extractXmlTag(body, "tool-use-id"),
            status: extractXmlTag(body, "status"),
            summary: extractXmlTag(body, "summary"),
        });
        if (notice) notices.push(notice);
    }
    return notices;
}

function parseSystemTaskNotification(raw: Record<string, unknown>): ParsedClaudeEvent | null {
    const task = Core.isRecord(raw.task)
        ? raw.task
        : Core.isRecord(raw.data)
          ? raw.data
          : undefined;
    const pick = (...keys: string[]) =>
        Core.pickString(raw, ...keys) ?? Core.pickString(task, ...keys);
    const xmlSource = [
        pick("content", "text", "message", "summary"),
        typeof raw.content === "string" ? raw.content : undefined,
    ].find((s) => s?.includes("<task-notification"));
    if (xmlSource) {
        const notices = parseXmlTaskNotifications(xmlSource);
        if (notices.length > 0)
            return {
                kind: "notice",
                level: notices.some((n) => n.level === "warning") ? "warning" : "info",
                text: notices.map((n) => n.text).join("\n"),
            };
    }
    const notice = formatTaskNotification({
        taskId: pick("task_id", "taskId", "id"),
        toolUseId: pick("tool_use_id", "toolUseId"),
        status: pick("status", "state"),
        summary: pick("summary", "description", "result", "message", "output"),
    });
    return notice ? { kind: "notice", ...notice } : null;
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
    if (!Core.isRecord(raw)) return null;
    const type = Core.asString(raw.type);
    const subtype = Core.asString(raw.subtype);
    const content = (Core.isRecord(raw.message) ? raw.message : raw).content;

    if (type === "system" && subtype === "init")
        return {
            kind: "init",
            sessionId: Core.asString(raw.session_id),
            ...Core.compactObj({
                model: Core.asOptionalString(raw.model),
                slashCommands: parseSlashCommands(raw.slash_commands),
            }),
        };
    if (
        type === "tool_progress" ||
        type === "progress" ||
        (type === "system" && /^(tool|task|mcp)_progress$/u.test(subtype ?? ""))
    )
        return parseToolProgress(raw, type !== "tool_progress");
    if (type === "system" && subtype === "task_notification")
        return parseSystemTaskNotification(raw);
    if (type === "system" && subtype && TASK_SYSTEM_IGNORE_SUBTYPES.has(subtype)) return null;
    if (type === "custom-title" || type === "summary" || type === "system") {
        const title =
            type === "summary"
                ? Core.pickString(raw, "summary", "title")
                : Core.pickString(raw, "customTitle", "custom_title", "title");
        if (title) return { kind: "thread_title_updated", title };
    }
    if (type === "stream_event")
        return Core.isRecord(raw.event) ? parseStreamEvent(raw.event) : null;
    if (type === "assistant" && Array.isArray(content)) {
        const blocks: ClaudeAssistantBlock[] = [];
        for (const e of content) {
            if (!Core.isRecord(e)) continue;
            const bt = Core.asString(e.type);
            if (
                bt === "tool_use" &&
                typeof e.id === "string" &&
                typeof e.name === "string" &&
                e.id &&
                e.name
            )
                blocks.push({
                    kind: "tool_use",
                    id: e.id,
                    name: e.name,
                    input: e.input !== undefined ? Core.toJsonValue(e.input) : {},
                });
            else if (bt === "text" && typeof e.text === "string")
                blocks.push({ kind: "text", text: e.text });
            else if (bt === "thinking" && typeof e.thinking === "string")
                blocks.push({ kind: "thinking", thinking: e.thinking });
        }
        return blocks.length ? { kind: "assistant", blocks } : null;
    }
    if (type === "user") {
        const toolResults = Array.isArray(content)
            ? content.flatMap((e) => {
                  const id =
                      Core.isRecord(e) && Core.asString(e.type) === "tool_result"
                          ? Core.asString(e.tool_use_id)
                          : undefined;
                  return id
                      ? [
                            {
                                toolUseId: id,
                                content: extractTextContent(e.content),
                                isError: Core.asBoolean(e.is_error) ?? false,
                            },
                        ]
                      : [];
              })
            : [];
        const userText =
            typeof content === "string"
                ? content
                : Array.isArray(content)
                  ? content
                        .flatMap((e) =>
                            typeof e === "string"
                                ? [e]
                                : Core.isRecord(e) &&
                                    Core.asString(e.type) !== "tool_result" &&
                                    typeof e.text === "string"
                                  ? [e.text]
                                  : [],
                        )
                        .join("\n")
                  : "";
        const notices = parseXmlTaskNotifications(userText);
        if (toolResults.length)
            return notices.length
                ? { kind: "user", toolResults, notices }
                : { kind: "user", toolResults };
        if (notices.length === 1) return { kind: "notice", ...notices[0]! };
        if (notices.length > 1)
            return {
                kind: "notice",
                level: notices.some((n) => n.level === "warning") ? "warning" : "info",
                text: notices.map((n) => n.text).join("\n"),
            };
        return null;
    }
    if (type === "rate_limit_event") {
        const info =
            (Core.isRecord(raw.rate_limit_info) && raw.rate_limit_info) ||
            (Core.isRecord(raw.rateLimitInfo) && raw.rateLimitInfo) ||
            raw;
        const [util, status] = [Core.asNumber(info.utilization), Core.asString(info.status)];
        const pct =
            util !== undefined
                ? util > 1
                    ? util
                    : util * 100
                : status === "rejected"
                  ? 100
                  : undefined;
        if (pct === undefined) return null;
        const [id, kind, label, mins] = classifyRateLimit(
            Core.pickString(info, "rateLimitType", "rate_limit_type") ?? "rate_limit",
        );
        return {
            kind: "rate_limit_event",
            window: buildQuotaWindow(id, kind, label, pct, mins, info.resetsAt ?? info.resets_at),
            ...Core.compactObj({ status }),
        };
    }
    if (type === "result") {
        const sub = Core.asString(raw.subtype);
        const isError = Core.asBoolean(raw.is_error) === true || Boolean(sub?.startsWith("error"));
        const resultText = Core.asString(raw.result);
        const errs = (Core.asStringArray(raw.errors) ?? []).join("; ") || undefined;
        const mu = raw.modelUsage ?? raw.model_usage;
        return {
            kind: "result",
            sessionId: Core.asString(raw.session_id),
            isError,
            resultText,
            errorMessage: isError ? (resultText ?? errs ?? sub ?? "Claude turn failed") : undefined,
            usage: parseUsage(raw.usage) ?? sumModelUsage(mu),
            ...Core.compactObj({ contextWindow: parseModelUsageContextWindow(mu, activeModel) }),
        };
    }
    if (type === "control_request") {
        const requestId = Core.pickString(raw, "request_id", "requestId");
        if (!requestId) return null;
        const req = Core.isRecord(raw.request) ? raw.request : raw;
        const subtype = Core.asString(req.subtype) ?? "can_use_tool";
        const toolName = Core.pickString(req, "tool_name", "toolName") ?? subtype;
        const sugg =
            Array.isArray(req.permission_suggestions) && req.permission_suggestions.length
                ? req.permission_suggestions.map(Core.toJsonValue)
                : undefined;
        return {
            kind: "control_request",
            requestId,
            subtype,
            toolName,
            summary:
                Core.pickString(req, "description", "summary") ??
                `Approve Claude tool "${toolName}"`,
            input: req.input !== undefined ? Core.toJsonValue(req.input) : {},
            ...Core.compactObj({ permissionSuggestions: sugg }),
        };
    }
    if (type === "control_response") {
        const resp = Core.isRecord(raw.response) ? raw.response : undefined;
        const requestId = Core.pickString(resp, "request_id", "requestId");
        if (!resp || !requestId) return null;
        const subtype = Core.asString(resp.subtype) === "error" ? "error" : "success";
        const errMsg =
            Core.asString(resp.error) ??
            (Core.isRecord(resp.error) ? Core.asString(resp.error.message) : undefined);
        return {
            kind: "control_response",
            requestId,
            subtype,
            ...Core.compactObj({
                response: Core.isRecord(resp.response) ? resp.response : undefined,
                error: subtype === "error" ? (errMsg ?? "Control request failed") : undefined,
            }),
        };
    }
    return null;
}

export function formatClaudeUserMessage(
    text: string,
    images?: readonly ClaudeUserImageBlock[],
): string {
    const content = images?.length
        ? [
              ...(text ? [{ type: "text", text }] : []),
              ...images.map((i) => ({
                  type: "image",
                  source: { type: "base64", media_type: i.mediaType, data: i.data },
              })),
          ]
        : text;
    return jsonLine({ type: "user", message: { role: "user", content } });
}

export const formatClaudeControlRequest = (
    requestId: string,
    request: Record<string, unknown>,
): string => jsonLine({ type: "control_request", request_id: requestId, request });

export function formatClaudeControlResponse(
    requestId: string,
    decision: C.ApprovalDecision,
    input: C.JsonValue,
    permissionSuggestions?: readonly C.JsonValue[],
    denyMessage?: string,
): string {
    const response: Record<string, unknown> = !Core.isApprovalAllowed(decision)
        ? { behavior: "deny", message: denyMessage ?? "Denied by user approval policy" }
        : {
              behavior: "allow",
              updatedInput: Core.isRecord(input) ? input : {},
              ...Core.compactObj({
                  updatedPermissions:
                      Core.isSessionScopeApproval(decision) && permissionSuggestions?.length
                          ? permissionSuggestions
                          : undefined,
              }),
          };
    return jsonLine({
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response },
    });
}
