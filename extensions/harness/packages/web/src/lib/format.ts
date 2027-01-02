import type {
    DraftAttachment,
    HarnessClient,
    SubagentNode,
} from "@portable-devshell/harness-client-runtime";
import type {
    ApprovalProfile,
    AttachmentRef,
    DriverInstanceConfig,
    DriverKind,
    DriverModelInfo,
    ExecutionMode,
    JsonObject,
    JsonValue,
    ReasoningEffort,
    ToolCallItem,
    Turn,
} from "@portable-devshell/harness-contracts";

import { getLocale, translate, type Locale, type Translator } from "./i18n.js";

const MAP: Record<string, Record<string, string>> = {
    apprS: { auto: "auto", "workspace-auto": "workspace", plan: "plan", ask: "ask" },
    apprL: {
        auto: "Full Auto",
        "workspace-auto": "Workspace Auto",
        plan: "Plan",
        ask: "Supervised",
    },
    drv: {
        native: "Native",
        claude: "Claude",
        codex: "Codex",
        agy: "Antigravity",
        opencode: "OpenCode",
        pi: "Pi",
    },
    reas: { low: "Low", medium: "Medium", high: "High", xhigh: "Extra", max: "Max" },
    execS: { "local-hybrid": "Hybrid", "devshell-strict": "Strict", "local-only": "Off" },
    execL: {
        "local-hybrid": "Hybrid",
        "devshell-strict": "Full DevShell",
        "local-only": "No DevShell",
    },
};

export const formatDriverLabel = (d: DriverKind) => MAP.drv[d] ?? d;
export const formatApprovalProfileShortLabel = (p?: ApprovalProfile) =>
    (p && MAP.apprS[p]) || "ask";
export const formatApprovalProfileLabel = (p?: ApprovalProfile, l = getLocale()) =>
    translate(l, MAP.apprL[p ?? "ask"] ?? "Supervised");
export const formatExecutionModeLabel = (
    m: ExecutionMode,
    st: "compact" | "long" = "compact",
    l = getLocale(),
) => translate(l, (st === "long" ? MAP.execL : MAP.execS)[m] ?? "Off");
export const formatReasoningEffortLabel = (e?: ReasoningEffort, l = getLocale()) =>
    translate(l, e ? (MAP.reas[e] ?? e) : "Default");

export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);
export const formatCharTokenEstimate = (text: string, t: Translator): string =>
    t("{chars} chars · ~{tokens} tokens", { chars: text.length, tokens: estimateTokens(text) });
export const formatApproxTokens = (text: string, t: Translator): string =>
    t("~{tokens} tokens", { tokens: estimateTokens(text) });

export interface PolicyOption<T extends string> {
    readonly value: T;
    readonly label: string;
    readonly danger?: boolean;
}

export function buildApprovalProfileOptions(
    t: Translator,
    opts?: {
        readonly includeInherit?: false;
        readonly style?: "default" | "descriptive" | "recommended" | "binding";
    },
): readonly PolicyOption<ApprovalProfile>[];
export function buildApprovalProfileOptions(
    t: Translator,
    opts: {
        readonly includeInherit: true;
        readonly style?: "default" | "descriptive" | "recommended" | "binding";
    },
): readonly PolicyOption<ApprovalProfile | "">[];
export function buildApprovalProfileOptions(
    t: Translator,
    opts?: {
        readonly includeInherit?: boolean;
        readonly style?: "default" | "descriptive" | "recommended" | "binding";
    },
): readonly PolicyOption<ApprovalProfile | "">[] {
    const style = opts?.style ?? "default";
    const base: readonly PolicyOption<ApprovalProfile>[] =
        style === "descriptive"
            ? [
                  { value: "workspace-auto", label: t("Workspace Auto (Recommended)") },
                  { value: "ask", label: t("Ask before actions") },
                  { value: "plan", label: t("Plan only (Read-only)") },
                  { value: "auto", label: t("Full Access") },
              ]
            : style === "recommended"
              ? [
                    {
                        value: "workspace-auto",
                        label: `${formatApprovalProfileLabel("workspace-auto")} (${t("Recommended")})`,
                    },
                    { value: "ask", label: formatApprovalProfileLabel("ask") },
                    { value: "plan", label: formatApprovalProfileLabel("plan") },
                    { value: "auto", label: formatApprovalProfileLabel("auto") },
                ]
              : style === "binding"
                ? [
                      { value: "ask", label: t("Ask before actions") },
                      { value: "workspace-auto", label: t("Workspace Auto") },
                      { value: "plan", label: t("Plan only") },
                      { value: "auto", label: t("Full Access") },
                  ]
                : [
                      { value: "plan", label: t("Plan") },
                      { value: "ask", label: t("Supervised") },
                      { value: "workspace-auto", label: t("Workspace Auto") },
                      { value: "auto", label: t("Full Access"), danger: true },
                  ];
    return opts?.includeInherit
        ? [{ value: "", label: t("Inherit (Global Default)") }, ...base]
        : base;
}

export function buildExecutionModeOptions(
    t: Translator,
    opts?: { readonly includeInherit?: false; readonly style?: "default" | "descriptive" },
): readonly PolicyOption<ExecutionMode>[];
export function buildExecutionModeOptions(
    t: Translator,
    opts: { readonly includeInherit: true; readonly style?: "default" | "descriptive" },
): readonly PolicyOption<ExecutionMode | "">[];
export function buildExecutionModeOptions(
    t: Translator,
    opts?: { readonly includeInherit?: boolean; readonly style?: "default" | "descriptive" },
): readonly PolicyOption<ExecutionMode | "">[] {
    const base: readonly PolicyOption<ExecutionMode>[] =
        opts?.style === "descriptive"
            ? [
                  { value: "local-hybrid", label: t("Hybrid (Default)") },
                  { value: "devshell-strict", label: t("Strict DevShell Sandbox") },
                  { value: "local-only", label: t("Local Only (No DevShell)") },
              ]
            : [
                  { value: "local-hybrid", label: t("Hybrid") },
                  { value: "devshell-strict", label: t("Full DevShell") },
                  { value: "local-only", label: t("No DevShell") },
              ];
    return opts?.includeInherit
        ? [{ value: "", label: t("Inherit (Global Default)") }, ...base]
        : base;
}

export function buildReasoningEffortOptions(
    t: Translator,
    opts?: { readonly includeDefault?: false },
): readonly PolicyOption<ReasoningEffort>[];
export function buildReasoningEffortOptions(
    t: Translator,
    opts: { readonly includeDefault: true },
): readonly PolicyOption<ReasoningEffort | "">[];
export function buildReasoningEffortOptions(
    t: Translator,
    opts?: { readonly includeDefault?: boolean },
): readonly PolicyOption<ReasoningEffort | "">[] {
    const base: readonly PolicyOption<ReasoningEffort>[] = [
        { value: "low", label: t("Low") },
        { value: "medium", label: t("Medium") },
        { value: "high", label: t("High") },
        { value: "xhigh", label: t("Extra High") },
        { value: "max", label: t("Max") },
    ];
    return opts?.includeDefault ? [{ value: "", label: t("Default") }, ...base] : base;
}

export function collectDriverModels(d?: DriverInstanceConfig): readonly DriverModelInfo[] {
    if (!d) return [];
    const seen = new Set<string>();
    const def = d.defaultModel?.trim();
    const list = [...(d.models ?? []), ...(d.customModels ?? []), ...(def ? [{ id: def }] : [])];
    return list.flatMap((m) => {
        const id = m.id.trim();
        return id && !seen.has(id) ? (seen.add(id), [{ ...m, id }]) : [];
    });
}

export function resolveFriendlyModelLabel(
    d?: DriverInstanceConfig,
    sel?: string,
    fb?: DriverKind,
): string {
    const models = collectDriverModels(d);
    for (const raw of [sel, d?.defaultModel]) {
        const t = raw?.trim();
        if (t) return models.find((m) => m.id === t)?.name?.trim() || t;
    }
    if (models[0]) return models[0].name?.trim() || models[0].id;
    return d ? d.name.trim() || formatDriverLabel(d.kind) : fb ? formatDriverLabel(fb) : "Default";
}

export function formatShortModelLabel(
    d?: DriverInstanceConfig,
    id?: string,
    fb?: DriverKind,
): string {
    const full = resolveFriendlyModelLabel(d, id, fb)
        .replace(/\s*\((?:none|low|medium|high|xhigh|max)\)\s*$/iu, "")
        .trim();
    const s = full.replace(/^(?:gemini(?:\s+\d+(?:\.\d+)?)?|claude|openai)\s+/iu, "").trim();
    if (s && s !== full) return s;
    const k = /^gemini-(?:\d+(?:\.\d+)?-)?([a-z][a-z0-9.-]*)$/iu.exec(full)?.[1];
    return k ? `${k[0]!.toUpperCase()}${k.slice(1)}` : full;
}

const rank = (d: DriverInstanceConfig) => {
    const h = `${d.id} ${d.name} ${d.command ?? ""}`.toLowerCase();
    return d.kind === "agy" || /agy-acp|antigravity/.test(h)
        ? 0
        : d.kind === "codex" || h.includes("codex")
          ? 1
          : d.kind === "claude" || h.includes("claude")
            ? 2
            : d.kind === "opencode" || h.includes("opencode")
              ? 3
              : d.kind === "pi" || /\bpi\b/.test(h)
                ? 4
                : 5;
};
export const pickBestDefaultDriver = (ds: readonly DriverInstanceConfig[]) => {
    const pick = (xs: readonly DriverInstanceConfig[]) =>
        [...xs].sort((a, b) => rank(a) - rank(b))[0];
    return (
        pick(ds.filter((d) => d.enabled && d.available !== false)) ??
        pick(ds.filter((d) => d.enabled)) ??
        ds[0]
    );
};

export function formatElapsedDuration(ms: number, opts?: { live?: boolean }): string {
    if (!Number.isFinite(ms) || ms < 0) return "";
    const s = Math.floor(ms / 1000);
    if (s >= 3600) {
        const m = Math.floor((s % 3600) / 60);
        return `${Math.floor(s / 3600)}h${m ? ` ${m}m` : s % 60 ? ` ${s % 60}s` : ""}`;
    }
    if (s >= 60) return `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ""}`;
    return s >= 1 ? `${s}s` : opts?.live || ms <= 0 ? "0s" : "<1s";
}
export const formatDurationMs = (ms?: number) =>
    ms === undefined || !Number.isFinite(ms) || ms < 0
        ? "0s"
        : ms < 1000
          ? `${Math.round(ms)}ms`
          : formatElapsedDuration(ms, { live: true });
const compactDur = (ms: number) =>
    !Number.isFinite(ms) || ms < 0
        ? "0ms"
        : ms < 1000
          ? `${Math.round(ms)}ms`
          : formatElapsedDuration(ms).replace(/\s+/gu, "");
export const formatCompactNumber = (v: number) =>
    !Number.isFinite(v) || v <= 0
        ? "0"
        : v >= 1e6
          ? `${(v / 1e6).toFixed(1)}M`
          : v >= 1e3
            ? `${v >= 1e5 ? Math.round(v / 1e3) : (v / 1e3).toFixed(v >= 1e4 ? 0 : 1)}k`
            : String(Math.round(v));
export const formatTokens = (n?: number) =>
    typeof n !== "number" || !Number.isFinite(n) || n <= 0
        ? "0"
        : n < 1000
          ? String(Math.round(n))
          : n < 1e6
            ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`
            : `${(n / 1e6).toFixed(2)}M`;
export const formatTps = (t?: number, generationMs?: number) =>
    typeof t === "number" &&
    Number.isFinite(t) &&
    t > 0 &&
    t <= 10_000 &&
    (generationMs === undefined || generationMs >= 200)
        ? `${t >= 100 ? Math.round(t) : t.toFixed(1)} tok/s`
        : undefined;
export const formatBytes = (b: number) =>
    !Number.isFinite(b) || b < 0
        ? "0 B"
        : b < 1024
          ? `${Math.round(b)} B`
          : b < 1048576
            ? `${(b / 1024).toFixed(1)} KB`
            : `${(b / 1048576).toFixed(1)} MB`;

const REL_U = [
    [60, 60, "分钟前", "m"],
    [3600, 24, "小时前", "h"],
    [86400, 14, "天前", "d"],
    [604800, 9, "周前", "w"],
] as const;
export function formatRelativeTime(iso?: string, locOrNow: Locale | number = getLocale()): string {
    const ts = iso ? Date.parse(iso) : Number.NaN;
    if (!Number.isFinite(ts)) return "";
    const zh = (typeof locOrNow === "number" ? getLocale() : locOrNow) === "zh";
    const sec = Math.max(
        0,
        Math.floor(((typeof locOrNow === "number" ? locOrNow : Date.now()) - ts) / 1000),
    );
    if (sec < 60) return zh ? "刚刚" : "now";
    const h = REL_U.find(([d, cap]) => Math.floor(sec / d) < cap);
    return h ? `${Math.floor(sec / h[0])}${zh ? h[2] : h[3]}` : new Date(ts).toLocaleDateString();
}

export function formatTimestamp(
    iso?: string,
    fmt: "locale" | "12-hour" | "24-hour" = "locale",
): string {
    const d = iso ? new Date(iso) : undefined;
    if (!d || Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString([], {
        hour: fmt === "12-hour" ? "numeric" : "2-digit",
        minute: "2-digit",
        ...(fmt !== "locale" && { hour12: fmt === "12-hour" }),
    });
}

export function formatCacheCountdown(iso?: string, loc = getLocale()): string | undefined {
    const ms = iso ? Date.parse(iso) - Date.now() : Number.NaN;
    return Number.isFinite(ms)
        ? ms <= 0
            ? loc === "zh"
                ? "缓存已过期"
                : "cache expired"
            : `${loc === "zh" ? "缓存" : "cache"} ${formatDurationMs(ms)}`
        : undefined;
}
export const computeCacheHitPct = (inT?: number, c?: number) =>
    c && c > 0 && Math.max(inT ?? 0, c) > 0
        ? Math.min(100, Math.round((c / Math.max(inT ?? 0, c)) * 100))
        : undefined;

export function computeTokenUsageSummary(turns: readonly Turn[]) {
    const s = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 };
    for (const { usage: u } of turns)
        if (u) {
            s.inputTokens += u.inputTokens;
            s.outputTokens += u.outputTokens;
            s.cachedTokens += u.cachedTokens ?? 0;
            s.totalTokens += u.totalTokens ?? u.inputTokens + u.outputTokens;
        }
    return s;
}

export function monogramLetters(name: string): string {
    const c = name.trim();
    if (!c) return "WS";
    const p = c.split(/[-_\s./]+/u).filter(Boolean);
    return (
        p.length >= 2
            ? `${Array.from(p[0]!)[0] ?? ""}${Array.from(p[1]!)[0] ?? ""}`
            : Array.from(c).slice(0, 2).join("")
    ).toUpperCase();
}
export function monogramIndex(seed: string): number {
    let h = 0;
    for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) | 0;
    return Math.abs(h) % 6;
}
export function getLeafPathName(path: string, fallback?: string): string {
    const t = path.replace(/\/+$/u, ""),
        i = t.lastIndexOf("/");
    return i !== -1 && i + 1 < t.length ? t.slice(i + 1) : (fallback ?? t);
}
export const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

export function triggerDownload(
    filename: string,
    content: string,
    mime = "text/plain;charset=utf-8",
): void {
    const url = URL.createObjectURL(new Blob([content], { type: mime }));
    const a = Object.assign(document.createElement("a"), { href: url, download: filename });
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

export const toReadyDraftAttachments = (
    atts: readonly AttachmentRef[] | undefined,
    pfx: string,
): readonly DraftAttachment[] =>
    (atts ?? []).map((a, i) => ({
        localId: `${pfx}_${a.id}_${i}`,
        name: a.name,
        mimeType: a.mimeType,
        size: a.size,
        uploadStatus: "ready",
        attachment: a,
    }));

export interface InstanceInfo {
    readonly name: string;
    readonly ready: boolean;
    readonly kind?: string;
    readonly homeDirectory?: string;
}
export const normalizeInstances = (raw?: readonly JsonObject[]): readonly InstanceInfo[] =>
    (raw ?? []).flatMap((it) => {
        const name = firstStringField(it, ["name"]);
        if (!name) return [];
        const ready =
            (it.ready ?? it.connected) === true ||
            (typeof it.ready !== "boolean" &&
                typeof it.connected !== "boolean" &&
                (it.status === "ready" || it.status === "online" || typeof it.status !== "string"));
        const kind = firstStringField(it, ["kind", "transport"]);
        const homeDirectory = firstStringField(it, ["homeDirectory", "homePath"]);
        return [{ name, ready, ...(kind && { kind }), ...(homeDirectory && { homeDirectory }) }];
    });

type ExportTarget =
    | string
    | { readonly sessionId: string; readonly threadId?: string; readonly format: "md" | "jsonl" };
export async function exportTranscript(
    client: Pick<HarnessClient, "export"> & Partial<Pick<HarnessClient, "store">>,
    target: ExportTarget,
    formatArg?: "md" | "jsonl",
    threadIdArg?: string,
): Promise<void> {
    const th =
        typeof target === "string" ? client.store?.getState().server.threads[target] : undefined;
    const format = typeof target === "string" ? (formatArg ?? "md") : target.format;
    const req =
        typeof target !== "string"
            ? target
            : {
                  sessionId: th?.sessionId ?? target,
                  format,
                  ...((th?.id ?? threadIdArg) && { threadId: th?.id ?? threadIdArg }),
              };
    const { filename, content } = await client.export.transcript(req);
    const mime = format === "md" ? "text/markdown" : "application/x-ndjson";
    triggerDownload(filename, content, `${mime};charset=utf-8`);
}

export const flattenSubagentNodes = (nodes: readonly SubagentNode[]): readonly SubagentNode[] =>
    nodes.flatMap((n) => [n, ...flattenSubagentNodes(n.children)]);

export type SemanticToolCategory =
    "shell" | "file_read" | "file_edit" | "search" | "event_wait" | "trigger" | "channel" | "other";
export const isJsonObject = (v: unknown): v is JsonObject =>
    typeof v === "object" && v !== null && !Array.isArray(v);
export function firstStringField(
    input: JsonValue | undefined,
    keys: readonly string[],
): string | undefined {
    if (!isJsonObject(input)) return undefined;
    for (const k of keys)
        if (typeof input[k] === "string" && (input[k] as string).trim())
            return (input[k] as string).trim();
    return undefined;
}

export function stripToolPrefix(name: string): string {
    const t = name.trim();
    let s =
        t.startsWith("mcp__") && t.lastIndexOf("__") > 4
            ? t.slice(t.lastIndexOf("__") + 2)
            : t.startsWith("mcp_")
              ? t.indexOf("_ds_", 4) >= 4
                  ? t.slice(t.indexOf("_ds_", 4) + 1)
                  : (/^mcp_[^_]+_(.+)$/u.exec(t)?.[1] ?? t)
              : t;
    s = s.includes(":") ? s.slice(s.lastIndexOf(":") + 1) : s;
    const dot = s.lastIndexOf("."),
        leaf = dot > 0 && !s.toLowerCase().startsWith("subagent.") ? s.slice(dot + 1) : s;
    return leaf.startsWith("ds_") ? leaf.slice(3) : leaf;
}

const TOOL_RULES: readonly [SemanticToolCategory, readonly string[]][] = [
    ["event_wait", ["event_wait", "wait_event", "wait_for_event", "agent_poll"]],
    ["trigger", ["trigger", "schedule"]],
    [
        "channel",
        ["channel", "chat_send", "chat_react", "chat_channels", "send_channel", "bot_send"],
    ],
    ["shell", ["bash", "shell", "exec", "command", "terminal"]],
    ["file_edit", ["edit", "write", "patch", "replace", "create_file", "delete_file"]],
    ["search", ["grep", "glob", "search", "find", "codegraph"]],
    ["file_read", ["read", "view_file", "open_file", "list_dir", "list_files", "cat"]],
];
export function classifySemanticTool(toolName: string): SemanticToolCategory {
    const l = stripToolPrefix(toolName).toLowerCase();
    for (const [k, ks] of TOOL_RULES)
        if (ks.some((x) => l.includes(x)) || (k === "shell" && (l === "run" || l.endsWith("_run"))))
            return k;
    return "other";
}

const FILE_KEYS = ["path", "filePath", "file_path", "Path", "TargetFile", "targetPath"];
const CMD_KEYS = ["command", "cmd", "CommandLine", "script", "code"];
const PREV_KEYS = [
    ...CMD_KEYS.slice(0, 3),
    ...FILE_KEYS.slice(0, 5),
    "pattern",
    "query",
    "glob",
    "url",
    "agent",
    "name",
    "key",
];

export const extractToolFilePath = (input?: JsonValue) => firstStringField(input, FILE_KEYS);
export const extractShellCommand = (input?: JsonValue) =>
    typeof input === "string" ? input : (firstStringField(input, CMD_KEYS) ?? "");
export const compactPreview = (text: string, max = 120) => {
    const c = text.replace(/\s+/gu, " ").trim();
    return c.length <= max ? c : `${c.slice(0, Math.max(1, max - 1))}…`;
};
export const formatJsonPayload = (v?: JsonValue) => {
    if (v === undefined || typeof v === "string") return v ?? "";
    try {
        return JSON.stringify(v, null, 2);
    } catch {
        return String(v);
    }
};

const fmtMatcher = (m: unknown): string => {
    if (!isJsonObject(m)) return String(m);
    const k = typeof m.kind === "string" ? m.kind : "event",
        s = (f: string) => firstStringField(m, [f]),
        on = s("on") ? `(${s("on")})` : "";
    if (k === "task") return `task:${s("taskId") ?? "?"}${on}`;
    if (k === "agent") return `agent:${s("agent") ?? s("threadId") ?? "any"}${on}`;
    if (k === "timer")
        return s("cron")
            ? `cron:${s("cron")}`
            : typeof m.afterMs === "number"
              ? `timer:${compactDur(m.afterMs)}`
              : s("at")
                ? `at:${s("at")}`
                : "timer";
    if (k === "callback") return `callback:${s("callbackId") ?? "auto"}`;
    if (k === "channel")
        return `channel:${s("channelId") ?? s("bindingId") ?? "any"}${s("from") ? ` from:${s("from")}` : ""}`;
    return k === "board" && s("topic") ? `board:${s("topic")}` : k;
};
const fmtMatchers = (arr: readonly unknown[], max = arr.length, sep = ", ") =>
    `${arr.slice(0, max).map(fmtMatcher).join(sep)}${arr.length > max ? `${sep === ", " ? ", " : ""}+${arr.length - max}` : ""}`;

export function extractToolArgPreview(toolName: string, input?: JsonValue): string {
    if (typeof input === "string") return compactPreview(input, 72);
    const kind = classifySemanticTool(toolName);
    if (isJsonObject(input)) {
        const f = (ks: string) => firstStringField(input, ks.split(" "));
        if (kind === "event_wait") {
            const arr = Array.isArray(input.events) ? input.events : [],
                mode = f("match") ?? "any";
            return `${arr.length ? `${mode} (${fmtMatchers(arr, 3)})` : mode}${typeof input.timeoutMs === "number" ? ` [timeout ${compactDur(input.timeoutMs)}]` : ""}`;
        }
        if (kind === "trigger") {
            const act = f("action");
            if (act === "list") return "list triggers";
            if (act === "delete")
                return `delete trigger${f("triggerId id") ? ` ${f("triggerId id")}` : ""}`;
            const lbl = f("label name"),
                ms = Array.isArray(input.matchers) ? input.matchers : [],
                cron = f("cronExpr cronExpression");
            const tags = [
                ms.length ? fmtMatchers(ms, 2, ",") : cron ? `cron:${cron}` : "",
                f("deliveryMode"),
                input.once === true && "once",
                input.enabled === false && "disabled",
            ].filter(Boolean);
            return !act && !lbl && !tags.length
                ? "list triggers"
                : `${lbl ? `"${compactPreview(lbl, 48)}"` : "trigger"}${tags.length ? ` [${tags.join(", ")}]` : ""}`;
        }
        if (kind === "channel") {
            const leaf = stripToolPrefix(toolName).toLowerCase();
            const act = f("action");
            const msg = f("text message caption");
            if (act === "list" || leaf === "chat_channels") return "list bound channels";
            if (leaf === "chat_react") {
                const emoji = f("emoji");
                const mid = f("messageId");
                return `react ${emoji ?? ""}${mid ? ` #${mid}` : ""}`.trim();
            }
            if (act === "reply") return `reply${msg ? `: "${compactPreview(msg, 60)}"` : ""}`;
            const modeTag =
                input.asForward === true ? "[forward] " : input.asImage === true ? "[card] " : "";
            const target = f("chatId externalChatId");
            if (msg) {
                return `${modeTag}${target ? `(${target}) ` : ""}${compactPreview(msg, 72)}`;
            }
            return `-> ${f("channelId bindingId") ?? "channel"}${target ? ` (${target})` : ""}`;
        }
    }
    const hit = firstStringField(input, PREV_KEYS);
    if (hit) return compactPreview(hit, 72);
    return toolName.toLowerCase().includes("edit") &&
        isJsonObject(input) &&
        Array.isArray(input.files) &&
        typeof input.files[0] === "string"
        ? input.files[0]
        : "";
}

export function extractReasoningPreview(text: string): string {
    for (const raw of text.replace(/\r\n/gu, "\n").split("\n")) {
        const c = raw
            .replace(/^#{1,6}\s+|^[-*+]\s+|^\d+\.\s+/u, "")
            .replace(/\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`/gu, "$1$2$3")
            .replace(/\s+/gu, " ")
            .trim();
        if (c) return c.length > 96 ? `${c.slice(0, 95)}…` : c;
    }
    return "";
}

export interface ParsedDiffLine {
    readonly kind: "hunk" | "add" | "del" | "context" | "meta";
    readonly oldLine?: number;
    readonly newLine?: number;
    readonly content: string;
    readonly commentLine?: number;
    readonly hunkIndex?: number;
}
type SplitCell = { readonly index: number; readonly line: ParsedDiffLine };
type SplitRow = {
    readonly kind: "hunk" | "meta" | "pair";
    readonly hunkLine?: ParsedDiffLine;
    readonly left?: SplitCell;
    readonly right?: SplitCell;
};
type ToolDiffLine = { readonly kind: "add" | "del" | "context" | "hunk"; readonly content: string };

const UNIFIED_HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;

export function parseUnifiedPatch(patch: string): ParsedDiffLine[] {
    if (!patch.trim()) return [];
    const rawLines = patch.replace(/\r\n/gu, "\n").split("\n");
    if (rawLines.at(-1) === "") rawLines.pop();
    const out: ParsedDiffLine[] = [];
    let hunkIdx = 0;
    let inHunk = false;
    let ol = 0;
    let nl = 0;
    let remOld = 0;
    let remNew = 0;

    for (const raw of rawLines) {
        const hm = UNIFIED_HUNK_RE.exec(raw);
        if (hm) {
            ol = Number.parseInt(hm[1]!, 10);
            remOld = hm[2] !== undefined ? Number.parseInt(hm[2], 10) : 1;
            nl = Number.parseInt(hm[3]!, 10);
            remNew = hm[4] !== undefined ? Number.parseInt(hm[4], 10) : 1;
            inHunk = true;
            out.push({
                kind: "hunk",
                hunkIndex: hunkIdx++,
                content: `@@ -${ol},${remOld} +${nl},${remNew} @@`,
            });
            continue;
        }
        if (!inHunk) continue;
        if (raw[0] === "\\") {
            out.push({ kind: "meta", content: raw });
            continue;
        }
        if (remOld <= 0 && remNew <= 0) {
            inHunk = false;
            continue;
        }
        if (raw[0] === "+") {
            const c = nl > 0 ? nl++ : out.length + 1;
            remNew -= 1;
            out.push({ kind: "add", newLine: c, commentLine: c, content: raw });
        } else if (raw[0] === "-") {
            const c = ol > 0 ? ol++ : out.length + 1;
            remOld -= 1;
            out.push({ kind: "del", oldLine: c, commentLine: c, content: raw });
        } else {
            const oldLine = ol > 0 ? ol++ : undefined;
            const newLine = nl > 0 ? nl++ : undefined;
            remOld -= 1;
            remNew -= 1;
            out.push({
                kind: "context",
                ...(oldLine !== undefined && { oldLine }),
                ...(newLine !== undefined && { newLine }),
                commentLine: newLine ?? oldLine ?? out.length + 1,
                content: raw.length > 0 ? raw : " ",
            });
        }
    }
    return out;
}

export function buildSplitDiffRows(lines: readonly ParsedDiffLine[]): SplitRow[] {
    const rows: SplitRow[] = [];
    for (let i = 0; i < lines.length;) {
        const line = lines[i]!;
        if (line.kind === "hunk" || line.kind === "meta")
            rows.push({ kind: line.kind, hunkLine: lines[i++]! });
        else if (line.kind === "context") {
            const c = { index: i++, line };
            rows.push({ kind: "pair", left: c, right: c });
        } else {
            const dels: SplitCell[] = [],
                adds: SplitCell[] = [];
            while (i < lines.length && lines[i]!.kind === "del")
                dels.push({ index: i, line: lines[i++]! });
            while (i < lines.length && lines[i]!.kind === "add")
                adds.push({ index: i, line: lines[i++]! });
            for (let k = 0; k < Math.max(dels.length, adds.length); k++)
                rows.push({
                    kind: "pair",
                    ...(dels[k] && { left: dels[k] }),
                    ...(adds[k] && { right: adds[k] }),
                });
        }
    }
    return rows;
}

const OLD_K = ["Target", "old_string", "oldText", "TargetContent"],
    NEW_K = ["Replacement", "new_string", "newText", "ReplacementContent"];

export function extractFileEditDiffLines(input?: JsonValue, output?: string) {
    const path = extractToolFilePath(input),
        lines: ToolDiffLine[] = [];
    let additions = 0,
        deletions = 0;
    const add = (kind: ToolDiffLine["kind"], content: string) => {
        lines.push({ kind, content });
        if (kind === "add") additions++;
        else if (kind === "del") deletions++;
    };
    const push = (kind: "add" | "del", txt?: string) =>
        txt
            ?.replace(/\r\n/gu, "\n")
            .split("\n")
            .forEach((l) => add(kind, l));
    const parse = (raw: string) =>
        parseUnifiedPatch(raw)
            .filter((p) => p.kind !== "meta")
            .map((p) =>
                add(
                    p.kind as ToolDiffLine["kind"],
                    p.kind === "hunk" ? p.content : p.content.replace(/^[+\- ]/u, ""),
                ),
            ).length > 0;
    const done = () => ({ ...(path && { path }), lines, additions, deletions });
    if (isJsonObject(input)) {
        const pv = firstStringField(input, ["patch", "diff"]);
        if (pv?.trim() && parse(pv)) return done();
        const edits = [input.Edits, input.edits].find(Array.isArray) ?? [input];
        edits.forEach((e, i) => {
            const os = firstStringField(e as JsonValue, OLD_K),
                ns = firstStringField(e as JsonValue, NEW_K);
            if (os === undefined && ns === undefined) return;
            if (i > 0 && lines.length) lines.push({ kind: "hunk", content: `@@ edit ${i + 1} @@` });
            push("del", os);
            push("add", ns);
        });
        if (lines.length) return done();
        const cr = firstStringField(input, ["Content", "content", "CodeContent"]);
        if (cr !== undefined) {
            push("add", cr);
            return done();
        }
    }
    if (output?.includes("@@")) parse(output);
    return done();
}

export function summarizeToolGroupSemantic(
    calls: readonly Pick<ToolCallItem, "toolName" | "input">[],
    loc = getLocale(),
): string {
    const c = { shell: 0, file_edit: 0, file_read: 0, search: 0, other: 0 },
        ed = new Set<string>(),
        rd = new Set<string>();
    for (const x of calls) {
        const k = classifySemanticTool(x.toolName),
            fp = extractToolFilePath(x.input);
        c[k in c ? (k as keyof typeof c) : "other"]++;
        if (fp && k === "file_edit") ed.add(fp);
        else if (fp && k === "file_read") rd.add(fp);
    }
    const zh = loc === "zh",
        any = c.shell || c.file_edit || c.file_read || c.search;
    const spec: [number, string, string][] = [
        [c.shell, "ran {n} command", "commands"],
        [ed.size || c.file_edit, "edited {n} file", "files"],
        [rd.size || c.file_read, "read {n} file", "files"],
        [c.search, "searched {n} time", "times"],
        [c.other, any ? "{n} other action" : "ran {n} action", "actions"],
    ];
    const fmt = ([n, k, many]: [number, string, string]) =>
        zh
            ? translate("zh", k, { n })
            : k
                  .replace("{n}", String(n))
                  .replace(/ \w+$/u, ` ${n === 1 ? k.split(" ").pop()! : many}`);
    const ps = spec.filter(([n]) => n > 0).map(fmt);
    if (!ps.length) return "";
    if (zh) return ps.join("，");
    const j = ps.length <= 2 ? ps.join(" and ") : `${ps.slice(0, -1).join(", ")}, and ${ps.at(-1)}`;
    return `${j[0]!.toUpperCase()}${j.slice(1)}`;
}
