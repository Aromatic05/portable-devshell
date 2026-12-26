import type {
    ApprovalDecision,
    JsonValue,
    SlashCommandDescriptor,
    TokenUsage,
    UsageQuotaWindow,
} from "@portable-devshell/harness-contracts";
import {
    asBoolean,
    asNumber,
    asOptionalString,
    asString,
    asStringArray,
    compactObj,
    isApprovalAllowed,
    isRecord,
    isSessionScopeApproval,
    pickNumber,
    pickString,
    toJsonValue,
} from "@portable-devshell/harness-driver-core";

export { asBoolean, asNumber, asString, isRecord, toJsonValue };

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
    input: JsonValue;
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
    input: JsonValue;
    permissionSuggestions?: readonly JsonValue[];
}
export type ParsedClaudeEvent =
    | {
          kind: "init";
          sessionId?: string;
          model?: string;
          slashCommands?: readonly SlashCommandDescriptor[];
      }
    | { kind: "stream_delta"; deltaType: "text" | "thinking"; index: number; delta: string }
    | {
          kind: "stream_usage";
          phase: "message_start" | "message_delta";
          usage: TokenUsage;
          hasInputTokens: boolean;
      }
    | { kind: "assistant"; blocks: readonly ClaudeAssistantBlock[] }
    | {
          kind: "user";
          toolResults: readonly { toolUseId: string; content: string; isError: boolean }[];
      }
    | {
          kind: "result";
          sessionId?: string;
          isError: boolean;
          resultText?: string;
          errorMessage?: string;
          usage?: TokenUsage;
          contextWindow?: number;
      }
    | { kind: "rate_limit_event"; window: UsageQuotaWindow; status?: string }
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

const jsonLine = (v: unknown): string => `${JSON.stringify(v)}\n`;
const clampPct = (v: number): number => Math.min(100, Math.max(0, Math.round(v * 10) / 10));

function normalizeIsoTimestamp(raw: unknown): string | undefined {
    const s = asOptionalString(raw);
    if (s) {
        const ms = Date.parse(s);
        return Number.isNaN(ms) ? s : new Date(ms).toISOString();
    }
    const n = asNumber(raw);
    const d = n && n > 0 ? new Date(n < 1e12 ? n * 1000 : n) : undefined;
    return d && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined;
}

export function buildQuotaWindow(
    id: string,
    kind: UsageQuotaWindow["kind"],
    label: string,
    rawPct: number,
    windowDurationMins?: number,
    rawResetsAt?: unknown,
): UsageQuotaWindow {
    const usedPercent = clampPct(rawPct);
    return {
        id,
        kind,
        label,
        usedPercent,
        remainingPercent: clampPct(100 - usedPercent),
        ...compactObj({ resetsAt: normalizeIsoTimestamp(rawResetsAt), windowDurationMins }),
    };
}

export function extractTextContent(content: unknown): string {
    if (typeof content === "string") return content;
    if (content == null) return "";
    if (!Array.isArray(content)) return JSON.stringify(toJsonValue(content));
    return content
        .flatMap((x) =>
            typeof x === "string"
                ? [x]
                : isRecord(x)
                  ? [asString(x.text) ?? asString(x.content) ?? JSON.stringify(toJsonValue(x))]
                  : [],
        )
        .join("\n");
}

function classifyRateLimit(rawType: string): [string, UsageQuotaWindow["kind"], string, number?] {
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
    if (n === "monthly" || n === "30d") return [n, "monthly", "Monthly", 43_200];
    return [n || "rate_limit", "other", rawType.trim() || "Rate Limit"];
}

const entryCtx = (e: unknown): number | undefined => {
    const cw = pickNumber(e, "contextWindow", "context_window");
    return cw && cw > 0 ? Math.floor(cw) : undefined;
};

export function parseModelUsageContextWindow(
    raw: unknown,
    activeModel?: string,
): number | undefined {
    if (!isRecord(raw)) return undefined;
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

export function parseUsage(raw: unknown): TokenUsage | undefined {
    if (!isRecord(raw)) return undefined;
    const base = pickNumber(raw, "input_tokens", "inputTokens");
    const out = pickNumber(raw, "output_tokens", "outputTokens");
    const read = pickNumber(raw, ...CACHE_READ_KEYS);
    const create = pickNumber(raw, "cache_creation_input_tokens", "cacheCreationInputTokens");
    if (base === undefined && out === undefined && read === undefined && create === undefined)
        return undefined;
    return {
        inputTokens: (base ?? 0) + (read ?? 0) + (create ?? 0),
        outputTokens: out ?? 0,
        ...compactObj({ cachedTokens: read, cacheCreationTokens: create }),
    };
}

function sumModelUsage(raw: unknown): TokenUsage | undefined {
    if (!isRecord(raw)) return undefined;
    const list = Object.values(raw)
        .map(parseUsage)
        .filter((u): u is TokenUsage => Boolean(u));
    if (!list.length) return undefined;
    const sumOpt = (k: "cachedTokens" | "cacheCreationTokens") => {
        const vals = list.map((u) => u[k]).filter((v): v is number => v !== undefined);
        return vals.length ? vals.reduce((s, v) => s + v, 0) : undefined;
    };
    return {
        inputTokens: list.reduce((s, u) => s + u.inputTokens, 0),
        outputTokens: list.reduce((s, u) => s + u.outputTokens, 0),
        ...compactObj({
            cachedTokens: sumOpt("cachedTokens"),
            cacheCreationTokens: sumOpt("cacheCreationTokens"),
        }),
    };
}

export function parseSlashCommands(raw: unknown): readonly SlashCommandDescriptor[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const seen = new Set<string>();
    const out: SlashCommandDescriptor[] = [];
    for (const e of raw) {
        const name = (typeof e === "string" ? e : pickString(e, "name", "command"))
            ?.trim()
            .replace(/^\/+/u, "");
        const key = name?.toLowerCase();
        if (!name || !key || seen.has(key)) continue;
        seen.add(key);
        const rec = isRecord(e) ? e : undefined;
        const rh = rec ? (rec.argumentHint ?? rec.argument_hint) : undefined;
        const arrHint = Array.isArray(rh) ? rh.map(asOptionalString).filter(Boolean).join(" ") : "";
        const argumentHint = asOptionalString(rh) ?? (arrHint || undefined);
        const description =
            (rec && pickString(rec, "menuDescription", "description")) || `Claude Code /${name}`;
        out.push({ name, description, source: "provider", ...compactObj({ argumentHint }) });
    }
    return out.length ? out : undefined;
}

function parseToolProgress(
    raw: Record<string, unknown>,
    dataFirst: boolean,
): ParsedClaudeEvent | null {
    const data = isRecord(raw.data) ? raw.data : undefined;
    const toolUseId = pickString(raw, ...TOOL_ID_KEYS) ?? pickString(data, ...TOOL_ID_KEYS);
    if (!toolUseId) return null;
    for (const r of dataFirst ? [data, raw] : [raw, data]) {
        if (!r) continue;
        const inc = PROGRESS_KEYS.map((k) => asString(r[k])).find(Boolean);
        if (inc) return { kind: "tool_progress", toolUseId, chunk: inc, isCumulative: false };
        const txt = r.content !== undefined ? extractTextContent(r.content) : "";
        if (txt) return { kind: "tool_progress", toolUseId, chunk: txt, isCumulative: false };
        const full = asString(r.fullOutput) || asString(r.full_output);
        if (full) return { kind: "tool_progress", toolUseId, chunk: full, isCumulative: true };
    }
    return null;
}

function parseStreamEvent(ev: Record<string, unknown>): ParsedClaudeEvent | null {
    const t = asString(ev.type);
    if (t === "tool_progress" || t === "tool_result_delta") return parseToolProgress(ev, false);
    if (t === "content_block_delta" && isRecord(ev.delta)) {
        const index = asNumber(ev.index) ?? 0;
        const dt = asString(ev.delta.type);
        if (dt === "text_delta" && typeof ev.delta.text === "string")
            return { kind: "stream_delta", deltaType: "text", index, delta: ev.delta.text };
        if (dt === "thinking_delta" && typeof ev.delta.thinking === "string")
            return { kind: "stream_delta", deltaType: "thinking", index, delta: ev.delta.thinking };
    }
    if (t === "message_start" || t === "message_delta") {
        const ru =
            t === "message_start" && isRecord(ev.message)
                ? (ev.message.usage ?? ev.usage)
                : ev.usage;
        const usage = parseUsage(ru);
        if (usage)
            return {
                kind: "stream_usage",
                phase: t,
                usage,
                hasInputTokens: pickNumber(ru, ...ALL_INPUT_KEYS) !== undefined,
            };
    }
    return null;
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
    const content = (isRecord(raw.message) ? raw.message : raw).content;

    if (type === "system" && raw.subtype === "init") {
        return {
            kind: "init",
            sessionId: asString(raw.session_id),
            ...compactObj({
                model: asOptionalString(raw.model),
                slashCommands: parseSlashCommands(raw.slash_commands),
            }),
        };
    }
    if (
        type === "tool_progress" ||
        type === "progress" ||
        (type === "system" && /^(tool|task|mcp)_progress$/u.test(asString(raw.subtype) ?? ""))
    ) {
        return parseToolProgress(raw, type !== "tool_progress");
    }
    if (type === "custom-title" || type === "summary" || type === "system") {
        const title =
            type === "summary"
                ? pickString(raw, "summary", "title")
                : pickString(raw, "customTitle", "custom_title", "title");
        if (title) return { kind: "thread_title_updated", title };
    }
    if (type === "stream_event") return isRecord(raw.event) ? parseStreamEvent(raw.event) : null;
    if (type === "assistant" && Array.isArray(content)) {
        const blocks: ClaudeAssistantBlock[] = [];
        for (const e of content) {
            if (!isRecord(e)) continue;
            const bt = asString(e.type);
            if (
                bt === "tool_use" &&
                typeof e.id === "string" &&
                typeof e.name === "string" &&
                e.id &&
                e.name
            ) {
                blocks.push({
                    kind: "tool_use",
                    id: e.id,
                    name: e.name,
                    input: e.input !== undefined ? toJsonValue(e.input) : {},
                });
            } else if (bt === "text" && typeof e.text === "string")
                blocks.push({ kind: "text", text: e.text });
            else if (bt === "thinking" && typeof e.thinking === "string")
                blocks.push({ kind: "thinking", thinking: e.thinking });
        }
        return blocks.length ? { kind: "assistant", blocks } : null;
    }
    if (type === "user" && Array.isArray(content)) {
        const toolResults: { toolUseId: string; content: string; isError: boolean }[] = [];
        for (const e of content) {
            const id =
                isRecord(e) && asString(e.type) === "tool_result"
                    ? asString(e.tool_use_id)
                    : undefined;
            if (id)
                toolResults.push({
                    toolUseId: id,
                    content: extractTextContent(e.content),
                    isError: asBoolean(e.is_error) ?? false,
                });
        }
        return toolResults.length ? { kind: "user", toolResults } : null;
    }
    if (type === "rate_limit_event") {
        const info =
            (isRecord(raw.rate_limit_info) && raw.rate_limit_info) ||
            (isRecord(raw.rateLimitInfo) && raw.rateLimitInfo) ||
            raw;
        const [util, status] = [asNumber(info.utilization), asString(info.status)];
        const pct =
            util !== undefined
                ? util > 1
                    ? util
                    : util * 100
                : status === "rejected"
                  ? 100
                  : undefined;
        if (pct === undefined) return null;
        const rlType = pickString(info, "rateLimitType", "rate_limit_type") ?? "rate_limit";
        const [id, kind, label, mins] = classifyRateLimit(rlType);
        return {
            kind: "rate_limit_event",
            window: buildQuotaWindow(id, kind, label, pct, mins, info.resetsAt ?? info.resets_at),
            ...compactObj({ status }),
        };
    }
    if (type === "result") {
        const sub = asString(raw.subtype);
        const isError = asBoolean(raw.is_error) === true || Boolean(sub?.startsWith("error"));
        const resultText = asString(raw.result);
        const errs = (asStringArray(raw.errors) ?? []).join("; ") || undefined;
        const errorMessage = isError
            ? (resultText ?? errs ?? sub ?? "Claude turn failed")
            : undefined;
        const mu = raw.modelUsage ?? raw.model_usage;
        const contextWindow = parseModelUsageContextWindow(mu, activeModel);
        const usage = parseUsage(raw.usage) ?? sumModelUsage(mu);
        return {
            kind: "result",
            sessionId: asString(raw.session_id),
            isError,
            resultText,
            errorMessage,
            usage,
            ...compactObj({ contextWindow }),
        };
    }
    if (type === "control_request") {
        const requestId = pickString(raw, "request_id", "requestId");
        if (!requestId) return null;
        const req = isRecord(raw.request) ? raw.request : raw;
        const subtype = asString(req.subtype) ?? "can_use_tool";
        const toolName = asString(req.tool_name) ?? asString(req.toolName) ?? subtype;
        const sugg =
            Array.isArray(req.permission_suggestions) && req.permission_suggestions.length
                ? req.permission_suggestions.map(toJsonValue)
                : undefined;
        const summary =
            asString(req.description) ??
            asString(req.summary) ??
            `Approve Claude tool "${toolName}"`;
        const input = req.input !== undefined ? toJsonValue(req.input) : {};
        return {
            kind: "control_request",
            requestId,
            subtype,
            toolName,
            summary,
            input,
            ...compactObj({ permissionSuggestions: sugg }),
        };
    }
    if (type === "control_response") {
        const resp = isRecord(raw.response) ? raw.response : undefined;
        const requestId = pickString(resp, "request_id", "requestId");
        if (!resp || !requestId) return null;
        const subtype = asString(resp.subtype) === "error" ? "error" : "success";
        const errMsg =
            asString(resp.error) ??
            (isRecord(resp.error) ? asString(resp.error.message) : undefined);
        const error = subtype === "error" ? (errMsg ?? "Control request failed") : undefined;
        const response = isRecord(resp.response) ? resp.response : undefined;
        return { kind: "control_response", requestId, subtype, ...compactObj({ response, error }) };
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
    decision: ApprovalDecision,
    input: JsonValue,
    permissionSuggestions?: readonly JsonValue[],
    denyMessage?: string,
): string {
    const response: Record<string, unknown> = !isApprovalAllowed(decision)
        ? { behavior: "deny", message: denyMessage ?? "Denied by user approval policy" }
        : {
              behavior: "allow",
              updatedInput: isRecord(input) ? input : {},
              ...compactObj({
                  updatedPermissions:
                      isSessionScopeApproval(decision) && permissionSuggestions?.length
                          ? permissionSuggestions
                          : undefined,
              }),
          };
    return jsonLine({
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response },
    });
}
