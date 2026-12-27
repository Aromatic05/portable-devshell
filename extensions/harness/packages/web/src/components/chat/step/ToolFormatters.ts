import { formatEventMatcherSummary } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import * as Fmt from "../../../lib/format.js";

export const USER_COLLAPSE = [800, 14] as const;
export const ASSISTANT_COLLAPSE = [2200, 40] as const;
export const COLLAPSED_PREVIEW_MAX_CHARS = 2400;
export const COLLAPSED_PREVIEW_MAX_LINES = 28;

const TRUNCATED_OUTPUT_RE =
    /(?:\[\s*(?:…|\.\.\.)?\s*(?:output\s+)?truncated[^\]]*\]|…\s*\[\s*truncated[^\]]*\])\s*$/iu;

export const PLAN_STATUS_LABELS: Record<C.ThreadPlanStep["status"], string> = {
    pending: "Pending",
    in_progress: "In progress",
    done: "Done",
    blocked: "Blocked",
};
export const AGENT_EVENT_LABELS: Record<C.AgentEventKind, string> = {
    spawned: "Spawned",
    completed: "Completed",
    failed: "Failed",
    interrupted: "Interrupted",
    message: "Message",
};
export const APPROVAL_OUTCOME_LABELS: Record<C.ApprovalDecision | C.ApprovalStatus, string> = {
    approve: "Approved",
    approve_session: "Approved (session)",
    approve_rule: "Approved (rule)",
    approve_project_rule: "Approved (project)",
    deny: "Denied",
    pending: "Pending",
    approved: "Approved",
    denied: "Denied",
    expired: "Expired",
};
export const NOTICE_LEVEL_LABELS: Record<C.SystemNoticeLevel, string> = {
    info: "Info",
    warning: "Warning",
    error: "Error",
};
export const HANDOFF_REASON_LABELS: Record<C.HandoffReason, string> = {
    cache_expired: "Prompt cache expired",
    driver_switch: "Model or provider switched",
    overflow: "Context window overflow",
    fork: "Conversation forked",
    manual: "Manual handoff",
};

type JsonObj = Record<string, C.JsonValue>;
export const isObj = (v: C.JsonValue | undefined): v is JsonObj =>
    typeof v === "object" && v !== null && !Array.isArray(v);
const firstNum = (o: JsonObj, keys: readonly string[]) =>
    keys.map((k) => o[k]).find((v): v is number => typeof v === "number");
const firstStr = (o: JsonObj, keys: readonly string[]) =>
    keys.map((k) => o[k]).find((v): v is string => typeof v === "string" && Boolean(v.trim()));
export const trunc = (s: string, max: number) => {
    const c = s.replace(/\s+/gu, " ").trim();
    return c.length > max ? `${c.slice(0, max - 1)}…` : c;
};

export function exceedsCollapseThreshold(
    text: string,
    [maxChars, maxLines]: readonly [number, number],
): boolean {
    if (text.length > maxChars) return true;
    let lines = 1;
    for (let i = 0; i < text.length; i += 1) {
        if (text.charCodeAt(i) === 10 && ++lines > maxLines) return true;
    }
    return false;
}

export function sliceCollapsedPreview(
    text: string,
    maxChars = COLLAPSED_PREVIEW_MAX_CHARS,
    maxLines = COLLAPSED_PREVIEW_MAX_LINES,
): string {
    if (text.length <= maxChars) return text;
    let lines = 1;
    let cutIdx = maxChars;
    for (let i = 0; i < maxChars && i < text.length; i += 1) {
        if (text.charCodeAt(i) === 10) {
            lines += 1;
            if (lines > maxLines) {
                cutIdx = i;
                break;
            }
        }
    }
    let slice = text.slice(0, cutIdx);
    if (cutIdx === maxChars) {
        const lastNl = slice.lastIndexOf("\n");
        if (lastNl > maxChars * 0.6) slice = slice.slice(0, lastNl);
    }
    return slice;
}

export function isTruncatedToolOutput(item: C.ToolCallStepItem): boolean {
    if (item.status === "running") return false;
    if ((item as { outputTruncated?: boolean }).outputTruncated === true) return true;
    const out = item.output;
    if (!out) return false;
    return TRUNCATED_OUTPUT_RE.test(out);
}

export function extractMcpAppHtml(output?: string): { html: string; title?: string } | undefined {
    if (!output || (!output.includes("text/html+mcp") && !output.includes("ui://")))
        return undefined;
    try {
        const p = JSON.parse(output) as Record<string, unknown>;
        const list = Array.isArray(p.contents) ? p.contents : Array.isArray(p) ? p : [p];
        for (const c of list) {
            if (!c || typeof c !== "object") continue;
            const r = c as Record<string, unknown>;
            const uri = typeof r.uri === "string" ? r.uri : "";
            const html =
                typeof r.text === "string" ? r.text : typeof r.html === "string" ? r.html : "";
            if (
                html &&
                (String(r.mimeType ?? "")
                    .toLowerCase()
                    .includes("text/html+mcp") ||
                    uri.startsWith("ui://"))
            )
                return { html, title: typeof r.title === "string" ? r.title : uri || "MCP App" };
        }
    } catch {
        /* non-JSON */
    }
    return undefined;
}

export function buildToolChips(
    cat: Fmt.SemanticToolKind,
    input: C.JsonValue | undefined,
): Array<[string, string]> {
    if (!isObj(input)) return [];
    const out: Array<[string, string]> = [];
    const add = (label: string, val?: string) => val && out.push([label, val]);
    const str = (k: string, max?: number) => {
        const v = input[k];
        return typeof v === "string" && v.trim() ? (max ? trunc(v, max) : v) : undefined;
    };
    if (cat === "file_read") {
        add("File", Fmt.extractToolFilePath(input));
        const s = firstNum(input, ["StartLine", "start_line", "offset"]);
        const e =
            firstNum(input, ["EndLine", "end_line"]) ??
            (s !== undefined && typeof input.limit === "number" ? s + input.limit : undefined);
        if (s !== undefined || e !== undefined)
            add(
                "Lines",
                s !== undefined && e !== undefined
                    ? `L${s}–L${e}`
                    : s !== undefined
                      ? `from L${s}`
                      : `up to L${e}`,
            );
        return out;
    }
    if (cat === "search") {
        add("Query", firstStr(input, ["pattern", "query", "Query", "glob"]));
        add("In", firstStr(input, ["path", "SearchPath", "directory"]));
        return out;
    }
    if (cat === "event_wait") {
        add("Match", str("match"));
        if (typeof input.timeoutMs === "number")
            add("Timeout", Fmt.formatDurationMs(input.timeoutMs));
        if (Array.isArray(input.events))
            add("Events", input.events.filter(isObj).map(formatEventMatcherSummary).join(", "));
        return out;
    }
    if (cat === "trigger") {
        add("Trigger", str("label"));
        add("Schedule", str("cronExpr"));
        if (typeof input.enabled === "boolean")
            add("State", input.enabled ? "enabled" : "disabled");
        add("Delivery", str("deliveryMode"));
        add("Prompt", str("prompt", 72));
        return out;
    }
    if (cat === "channel") {
        add("Channel", firstStr(input, ["channelId", "bindingId"]));
        add("Chat", str("chatId"));
        const msg = firstStr(input, ["text", "message"]);
        if (msg) add("Message", trunc(msg, 84));
        return out;
    }
    for (const [k, v] of Object.entries(input)) {
        if (out.length >= 4) break;
        if (typeof v === "string" && v.trim()) out.push([k, trunc(v, 72)]);
        else if (typeof v === "number" || typeof v === "boolean") out.push([k, String(v)]);
    }
    return out;
}

export function getStructuredPreview(
    cat: Fmt.SemanticToolKind,
    item: C.ToolCallStepItem,
): [string, string | undefined] {
    const inp = item.input;
    if (cat === "file_read") {
        const s = isObj(inp) ? firstNum(inp, ["StartLine", "start_line"]) : undefined;
        const e = isObj(inp) ? firstNum(inp, ["EndLine", "end_line"]) : undefined;
        return [
            Fmt.extractToolFilePath(inp) ?? item.toolName,
            s !== undefined && e !== undefined
                ? `L${s}–L${e}`
                : s !== undefined
                  ? `L${s}+`
                  : undefined,
        ];
    }
    if (cat === "search") {
        const prev = Fmt.extractToolArgPreview(item.toolName, inp);
        const sc = isObj(inp) ? firstStr(inp, ["path", "SearchPath"]) : undefined;
        return [prev || item.toolName, sc && sc !== prev ? sc : undefined];
    }
    if (cat === "event_wait" && isObj(inp)) {
        const n = Array.isArray(inp.events) ? inp.events.length : 0;
        const mode = typeof inp.match === "string" ? inp.match : "any";
        return [
            n > 0 ? `Wait for ${mode} of ${n} ${n === 1 ? "event" : "events"}` : item.toolName,
            typeof inp.timeoutMs === "number"
                ? `timeout ${Fmt.formatDurationMs(inp.timeoutMs)}`
                : undefined,
        ];
    }
    if (cat === "trigger" && isObj(inp))
        return [
            firstStr(inp, ["label", "triggerId"]) ?? item.toolName,
            typeof inp.cronExpr === "string" ? inp.cronExpr : undefined,
        ];
    if (cat === "channel" && isObj(inp))
        return [
            firstStr(inp, ["channelId", "bindingId"]) ?? item.toolName,
            typeof inp.text === "string" ? trunc(inp.text, 60) : undefined,
        ];
    return [item.toolName, Fmt.extractToolArgPreview(item.toolName, inp) || undefined];
}
