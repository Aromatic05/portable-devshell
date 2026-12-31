import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import type {
    ApprovalProfile,
    AttachmentRef,
    DriverModelInfo,
    DriverQuotaSnapshot,
    DriverQuotaWindow,
    JsonObject,
    QuestionOption,
    QuestionPrompt,
    ReasoningEffort,
    TokenUsage,
} from "@portable-devshell/harness-contracts";
import {
    asNumber,
    asString,
    isRecord,
    loadImageBase64,
    pickNumber,
    pickRecord,
    pickString,
    toJsonValue,
} from "@portable-devshell/harness-driver-core";

export const ACP_PROTOCOL_VERSION = 1;
export const AGY_BRAIN_URI_RE =
    /\/brain\/([A-Za-z0-9._-]{4,128})\/\.system_generated\/logs\/transcript\.jsonl/u;

const EFFORT_ORDER: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_SUFFIX_RE = /^(.+?)-(low|medium|high|xhigh|max)$/iu;
const ANSI_CSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "gu");
const RAW_HANDOFF_RE =
    /^(?:Portable Handoff\b|\[Context Handoff\]|\[Prior Conversation Context\])/u;
const TAG_RE =
    /<(?:USER_REQUEST|SYSTEM_MESSAGE)>[\s\S]*?(?:<\/(?:USER_REQUEST|SYSTEM_MESSAGE)>|$)/giu;

const PROFILE_MODE_CANDIDATES: Readonly<Record<ApprovalProfile, readonly string[]>> = {
    plan: ["plan"],
    ask: ["default", "ask"],
    "workspace-auto": ["auto_edit", "accept-edits", "acceptEdits", "accept_edits"],
    auto: ["auto", "yolo", "bypass-permissions", "bypassPermissions"],
};

export interface AcpChoice {
    readonly id: string;
    readonly name?: string;
    readonly contextWindow?: number;
}

export interface AcpConfigOption {
    readonly id: string;
    readonly category?: string;
    readonly currentValue?: string;
    readonly options: readonly AcpChoice[];
}

export interface AcpSessionState {
    readonly availableModels: readonly AcpChoice[];
    readonly hasModelsField: boolean;
    readonly currentModeId?: string;
    readonly availableModes: readonly string[];
    readonly configOptions: readonly AcpConfigOption[];
}

export interface AcpPermOption {
    readonly optionId: string;
    readonly name?: string;
    readonly kind?: string;
}

export interface AcpToolIdentity {
    readonly toolName: string;
    readonly isBridge: boolean;
    readonly summary: string;
}

export interface ParsedAcpUsage {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cachedTokens?: number;
    readonly cachedWriteTokens?: number;
    readonly cachedExclusive?: boolean;
    readonly contextWindow?: number;
}

export const EMPTY_SESSION_STATE: AcpSessionState = {
    availableModels: [],
    hasModelsField: false,
    availableModes: [],
    configOptions: [],
};

export const CANCEL_PERM_OUTCOME = { outcome: { outcome: "cancelled" } } as const;

export const isAgyCommand = (cmd: string): boolean =>
    basename(cmd)
        .replace(/\.(exe|cmd|bat)$/iu, "")
        .toLowerCase() === "agy";

export const cmpVer = (a: readonly number[], b: readonly number[]): number =>
    (a[0] ?? 0) - (b[0] ?? 0) || (a[1] ?? 0) - (b[1] ?? 0) || (a[2] ?? 0) - (b[2] ?? 0);

export function parseAntigravityVersion(
    v: string | null | undefined,
): readonly [number, number, number] | undefined {
    const m = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/u.exec(v?.trim() ?? "");
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

export function getAgyPromptAppendFlag(caps: Record<string, unknown>): boolean | undefined {
    const meta = pickRecord(caps, "_meta");
    const agy = meta ? pickRecord(meta, "antigravity") : undefined;
    const sp = agy ? pickRecord(agy, "systemPrompt") : undefined;
    return typeof sp?.append === "boolean" ? sp.append : undefined;
}

export function collectCliFlagValues(
    args: readonly string[] | undefined,
    ...flags: string[]
): string[] {
    if (!args?.length) return [];
    const out: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
        const cur = args[i]!;
        for (const flag of flags) {
            if (cur === flag && i + 1 < args.length) {
                out.push(args[++i]!);
                break;
            }
            if (cur.startsWith(`${flag}=`)) {
                out.push(cur.slice(flag.length + 1));
                break;
            }
        }
    }
    return out;
}

export function foldEffortModels(
    entries: readonly {
        readonly id: string;
        readonly name?: string;
        readonly contextWindow?: number;
    }[],
): DriverModelInfo[] {
    if (entries.length === 0) return [];
    const grouped = new Map<
        string,
        { name?: string; contextWindow?: number; efforts: Set<ReasoningEffort>; rawIds: string[] }
    >();
    for (const e of entries) {
        const m = EFFORT_SUFFIX_RE.exec(e.id.trim());
        const stem = m ? m[1]! : e.id.trim();
        const effort = m ? (m[2]!.toLowerCase() as ReasoningEffort) : undefined;
        let b = grouped.get(stem);
        if (!b) grouped.set(stem, (b = { efforts: new Set(), rawIds: [] }));
        b.rawIds.push(e.id);
        if (effort) b.efforts.add(effort);
        if (e.name && (!b.name || !effort)) {
            b.name = e.name.replace(/\s*\((?:low|medium|high|xhigh|max)\)\s*$/iu, "").trim();
        }
        if (e.contextWindow && (!b.contextWindow || e.contextWindow > b.contextWindow)) {
            b.contextWindow = e.contextWindow;
        }
    }
    return [...grouped.entries()].map(([stem, b]) => {
        const levels = EFFORT_ORDER.filter((lvl) => b.efforts.has(lvl));
        return {
            id: b.rawIds.includes(stem) || levels.length > 0 ? stem : b.rawIds[0]!,
            ...(b.name ? { name: b.name } : {}),
            ...(b.contextWindow ? { contextWindow: b.contextWindow } : {}),
            ...(levels.length > 0 ? { reasoningLevels: levels } : {}),
        };
    });
}

export function resolveConcreteModel(
    desired: string,
    effort: ReasoningEffort | undefined,
    availableIds: readonly string[],
): string {
    if (availableIds.length === 0) return desired;
    const ci = (cand: string) => availableIds.find((id) => id.toLowerCase() === cand.toLowerCase());
    if (effort && !EFFORT_SUFFIX_RE.test(desired)) {
        const exact = ci(`${desired}-${effort}`);
        if (exact) return exact;
    }
    if (availableIds.includes(desired)) return desired;
    for (const fb of ["high", "medium", "low"] as const) {
        const matched = ci(`${desired}-${fb}`);
        if (matched) return matched;
    }
    return (
        availableIds.find((id) => id.toLowerCase().startsWith(`${desired.toLowerCase()}-`)) ??
        desired
    );
}

export const findConfigOption = (
    options: readonly AcpConfigOption[],
    ...names: string[]
): AcpConfigOption | undefined =>
    options.find(
        (o) => (o.category !== undefined && names.includes(o.category)) || names.includes(o.id),
    );

export function resolveAcpMode(
    profile: ApprovalProfile,
    availableModes: readonly string[],
    isAgy: boolean,
): string | undefined {
    if (availableModes.length === 0) return undefined;
    if (isAgy) {
        if (profile === "plan") return availableModes.includes("plan") ? "plan" : "default";
        if (profile === "auto") return availableModes.includes("auto") ? "auto" : "default";
        return availableModes.includes("default") ? "default" : availableModes[0];
    }
    const candidates = PROFILE_MODE_CANDIDATES[profile];
    return (
        candidates.find((c) => availableModes.includes(c)) ??
        candidates
            .map((c) => availableModes.find((id) => id.toLowerCase() === c.toLowerCase()))
            .find(Boolean)
    );
}

function parseChoices(rawList: unknown, idKeys: readonly string[]): AcpChoice[] {
    if (!Array.isArray(rawList)) return [];
    const out: AcpChoice[] = [];
    const cwKeys = ["contextWindow", "context_window", "maxContextTokens", "max_context_tokens"];
    for (const e of rawList) {
        if (typeof e === "string" && e) {
            out.push({ id: e });
        } else if (isRecord(e)) {
            if (Array.isArray(e.options)) {
                out.push(...parseChoices(e.options, idKeys));
            } else {
                const id = pickString(e, ...idKeys);
                if (!id) continue;
                const meta = pickRecord(e, "_meta");
                const rawCw =
                    pickNumber(e, ...cwKeys) ?? (meta ? pickNumber(meta, ...cwKeys) : undefined);
                const name = asString(e.name);
                out.push({
                    id,
                    ...(name ? { name } : {}),
                    ...(rawCw !== undefined && rawCw >= 1
                        ? { contextWindow: Math.floor(rawCw) }
                        : {}),
                });
            }
        }
    }
    return out;
}

export function parseSessionState(raw: unknown): AcpSessionState {
    if (!isRecord(raw)) return EMPTY_SESSION_STATE;
    const mObj = pickRecord(raw, "models");
    const mdObj = pickRecord(raw, "modes");
    const rawOpts = raw.configOptions ?? raw.config_options;
    const configOptions: AcpConfigOption[] = [];
    for (const e of Array.isArray(rawOpts) ? rawOpts : []) {
        const id = isRecord(e) ? asString(e.id) : undefined;
        if (!isRecord(e) || !id) continue;
        const category = asString(e.category);
        const currentValue = pickString(e, "currentValue", "current_value");
        configOptions.push({
            id,
            ...(category ? { category } : {}),
            ...(currentValue ? { currentValue } : {}),
            options: parseChoices(e.options, ["value", "id"]),
        });
    }
    return {
        availableModels: parseChoices(mObj?.availableModels ?? mObj?.available_models, [
            "modelId",
            "id",
            "model_id",
        ]),
        hasModelsField: mObj !== undefined,
        currentModeId: mdObj ? pickString(mdObj, "currentModeId", "current_mode_id") : undefined,
        availableModes: parseChoices(mdObj?.availableModes ?? mdObj?.available_modes, [
            "id",
            "modeId",
            "mode_id",
        ]).map((m) => m.id),
        configOptions,
    };
}

export function extractText(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map(extractText).filter(Boolean).join("\n");
    if (!isRecord(content)) return "";
    if (content.type === "text" && typeof content.text === "string") return content.text;
    if (isRecord(content.content)) return extractText(content.content);
    return typeof content.text === "string"
        ? content.text
        : typeof content.output === "string"
          ? content.output
          : "";
}

const CONV_KEYS = [
    "conversationId",
    "conversation_id",
    "subagentConversationId",
    "subagent_conversation_id",
    "childConversationId",
    "child_conversation_id",
    "agentId",
    "agent_id",
    "subagentId",
    "subagent_id",
] as const;

export function collectConvIds(v: unknown, depth = 0, out = new Set<string>()): Set<string> {
    if (v == null || depth > 4) return out;
    if (typeof v === "string") {
        const uriMatch = AGY_BRAIN_URI_RE.exec(v)?.[1];
        if (uriMatch) out.add(uriMatch);
        if (v.startsWith("{") || v.startsWith("[")) {
            try {
                collectConvIds(JSON.parse(v), depth + 1, out);
            } catch {
                // ignore malformed json
            }
        }
    } else if (Array.isArray(v)) {
        for (const item of v) collectConvIds(item, depth + 1, out);
    } else if (isRecord(v)) {
        for (const k of CONV_KEYS) {
            const id = asString(v[k])?.trim();
            if (id) out.add(id);
        }
        const logUri = asString(v.logAbsoluteUri ?? v.log_absolute_uri);
        const uriMatch = logUri ? AGY_BRAIN_URI_RE.exec(logUri)?.[1] : undefined;
        if (uriMatch) out.add(uriMatch);
        for (const val of Object.values(v)) {
            if (typeof val === "object" && val !== null) collectConvIds(val, depth + 1, out);
        }
    }
    return out;
}

export function formatAcpToolOutput(
    rawOutput: unknown,
    content: unknown,
    meta?: unknown,
): string | undefined {
    const ids = collectConvIds(meta, 0, collectConvIds(rawOutput));
    const withIds = (base: string) => {
        const miss = [...ids].filter((id) => !base.includes(id));
        return miss.length
            ? `${base}\n${miss.map((id) => `conversationId: ${id}`).join("\n")}`
            : base;
    };
    const text = extractText(content);
    if (text) return withIds(text);
    if (rawOutput != null) {
        return withIds(
            typeof rawOutput === "string"
                ? rawOutput
                : JSON.stringify(toJsonValue(rawOutput) ?? null),
        );
    }
    return ids.size ? [...ids].map((id) => `conversationId: ${id}`).join("\n") : undefined;
}

export function extractAcpToolIdentity(
    toolCall: Record<string, unknown>,
    mcpServerName = "devshell-harness",
    fallbackName = "tool_call",
): AcpToolIdentity {
    const title = asString(toolCall.title)?.trim();
    const kind = asString(toolCall.kind)?.trim();
    const rawIn = pickRecord(toolCall, "rawInput");
    const meta = pickRecord(toolCall, "_meta");
    const isShell = typeof rawIn?.CommandLine === "string";

    const make = (toolName: string, fb: string, forcedBridge?: boolean): AcpToolIdentity => {
        let summary = fb;
        if (toolName === "invoke_subagent" && rawIn) {
            const lbl = pickString(rawIn, "Role", "role", "TypeName", "typeName");
            if (lbl) summary = `Subagent: ${lbl}`;
        } else if (toolName === "swarm" && rawIn) {
            const act = asString(rawIn.action);
            const target = pickString(rawIn, "name", "title");
            if (act) summary = target ? `Swarm ${act}: ${target}` : `Swarm ${act}`;
        }
        const isBridge =
            forcedBridge ??
            (!isShell &&
                (toolName.startsWith(`mcp__${mcpServerName}__`) ||
                    toolName.startsWith(`mcp_${mcpServerName}_`) ||
                    toolName.startsWith("ds_")));
        return { toolName, isBridge, summary };
    };

    const metaMcp = meta ? pickRecord(meta, "mcp") : undefined;
    const srv = asString(rawIn?.ServerName) ?? asString(metaMcp?.server);
    const tool = asString(rawIn?.ToolName) ?? asString(metaMcp?.tool);
    if (srv && tool) return make(`mcp__${srv}__${tool}`, title ?? `Call mcp__${srv}__${tool}`);

    const ccMeta = meta ? pickRecord(meta, "claudeCode") : undefined;
    const explicit =
        pickString(toolCall, "toolName", "name") ??
        (meta ? pickString(meta, "toolName", "tool_name") : undefined) ??
        asString(ccMeta?.toolName);
    if (explicit) {
        if (explicit.startsWith(`mcp_${mcpServerName}_`)) {
            const t = explicit.slice(`mcp_${mcpServerName}_`.length);
            if (t)
                return make(
                    `mcp__${mcpServerName}__${t}`,
                    title ?? `Approve mcp__${mcpServerName}__${t}`,
                    true,
                );
        }
        return make(explicit, title ?? `Approve ${explicit}`);
    }

    if (title && !isShell) {
        const rest = /^(?:Run|Running)\s+mcp_([A-Za-z0-9_-]+)\??$/u.exec(title)?.[1];
        if (rest) {
            if (rest.startsWith(`${mcpServerName}_`)) {
                const t = rest.slice(mcpServerName.length + 1);
                if (t) return make(`mcp__${mcpServerName}__${t}`, title, true);
            }
            return make(`mcp_${rest}`, title);
        }
    }

    const native = title ? /^(?:Run|Running)\s+([a-z][a-z0-9_]*)\??$/u.exec(title)?.[1] : undefined;
    if (native && title) return make(native, title);
    const toolName = title || kind || fallbackName;
    return make(toolName, title ?? `Approve ${toolName}`);
}

export function selectPermOutcome(
    decision: "allow" | "deny" | "allow_session" | "allow_project",
    opts: readonly AcpPermOption[],
): Record<string, unknown> {
    const pick = (kinds: readonly string[]) =>
        kinds.map((k) => opts.find((o) => o.kind === k)).find(Boolean);
    const allowKinds =
        decision === "allow_session" || decision === "allow_project"
            ? ["allow_always", "allow_once"]
            : ["allow_once", "allow_always"];
    const chosen =
        decision !== "deny"
            ? (pick(allowKinds) ?? opts.find((o) => o.kind?.startsWith("allow_")))
            : pick(["reject_once", "reject_always"]);
    return chosen
        ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
        : CANCEL_PERM_OUTCOME;
}

export function parseAcpUsage(raw: unknown, allowShorthand = false): ParsedAcpUsage | undefined {
    if (!isRecord(raw)) return undefined;
    const nested = pickRecord(raw, "usage", "tokenUsage", "token_usage");
    const u = nested ?? raw;
    const shorthand = allowShorthand || nested !== undefined;
    const pickInt = (keys: readonly string[], min = 0): number | undefined => {
        const v = pickNumber(u, ...keys);
        return v !== undefined && v >= min ? Math.floor(v) : undefined;
    };
    const contextUsed =
        pickInt(["contextUsed", "context_used", "contextTokens", "context_tokens"]) ??
        (shorthand ? pickInt(["used"]) : undefined);
    const inputTokens =
        contextUsed ?? pickInt(["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"]);
    const outputTokens = pickInt([
        "outputTokens",
        "output_tokens",
        "completionTokens",
        "completion_tokens",
    ]);
    const acpCachedRead = pickInt([
        "cachedReadTokens",
        "cached_read_tokens",
        "cacheReadInputTokens",
        "cache_read_input_tokens",
    ]);
    const cachedTokens =
        acpCachedRead ??
        pickInt(["cachedTokens", "cached_tokens", "cachedInputTokens", "cached_input_tokens"]);
    const cachedWriteTokens = pickInt([
        "cachedWriteTokens",
        "cached_write_tokens",
        "cacheCreationInputTokens",
        "cache_creation_input_tokens",
    ]);
    const contextWindow =
        pickInt(
            [
                "contextWindow",
                "context_window",
                "maxContextTokens",
                "max_context_tokens",
                "contextLimit",
                "context_limit",
            ],
            1,
        ) ?? (shorthand ? pickInt(["size"], 1) : undefined);
    if (
        inputTokens === undefined &&
        outputTokens === undefined &&
        cachedTokens === undefined &&
        cachedWriteTokens === undefined &&
        contextWindow === undefined
    ) {
        return undefined;
    }
    return {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
        ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
        ...(acpCachedRead !== undefined || cachedWriteTokens !== undefined
            ? { cachedExclusive: true }
            : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
}

export function normalizeUsage(u: ParsedAcpUsage, fallbackIn = 0): TokenUsage {
    const raw = u.inputTokens ?? fallbackIn;
    const cr = u.cachedTokens;
    const inputTokens = u.cachedExclusive
        ? raw + (cr ?? 0) + (u.cachedWriteTokens ?? 0)
        : cr !== undefined
          ? Math.max(raw, cr)
          : raw;
    return {
        inputTokens,
        outputTokens: u.outputTokens ?? 0,
        ...(cr !== undefined ? { cachedTokens: cr } : {}),
        ...(u.contextWindow !== undefined ? { contextWindow: u.contextWindow } : {}),
    };
}

export function sanitizeCompactSummary(raw: string | undefined, max = 4_000): string | undefined {
    const t = raw
        ?.replace(TAG_RE, "")
        .replace(/\r\n/gu, "\n")
        .replace(/\n{3,}/gu, "\n\n")
        .trim();
    if (!t || RAW_HANDOFF_RE.test(t)) return undefined;
    return t.length > max ? `${t.slice(0, max - 3).trimEnd()}...` : t;
}

const stripTerm = (line: string): string =>
    (line.includes("\r") ? line.slice(line.lastIndexOf("\r") + 1) : line)
        .replace(ANSI_CSI_RE, "")
        .trim();

const splitCols = (line: string) =>
    (line.includes("\t") ? line.split("\t") : line.split(/\s{2,}/u)).map((p) => p.trim());

export function parseAgyModelsOutput(stdout: string): DriverModelInfo[] {
    const entries: Array<{ id: string; name?: string }> = [];
    const seen = new Set<string>();
    for (const rawLine of stdout.split("\n")) {
        const line = stripTerm(rawLine)
            .replace(/^\*\s+/u, "")
            .replace(/\s*(?:\(default\)|\[default\])/giu, "")
            .trim();
        if (!line || line.toLowerCase().startsWith("fetching ")) continue;
        const parts = splitCols(line).filter(Boolean);
        const id = parts.length >= 2 ? parts[0]! : !line.includes(" ") ? line : "";
        if (!id || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(id) || seen.has(id)) continue;
        seen.add(id);
        entries.push({ id, ...(parts.length >= 2 ? { name: parts.slice(1).join(" ") } : {}) });
    }
    return foldEffortModels(entries);
}

const clampPct = (v: number): number => Math.max(0, Math.min(100, Math.round(v * 10) / 10));

export function parseAgyUsageJsonOutput(
    stdout: string,
    driverInstanceId: string,
    updatedAt = new Date().toISOString(),
): DriverQuotaSnapshot | undefined {
    const trimmed = stdout.trim();
    if (!trimmed.startsWith("{")) return undefined;
    let raw: unknown;
    try {
        raw = JSON.parse(trimmed);
    } catch {
        return undefined;
    }
    if (!isRecord(raw)) return undefined;
    const cmd = pickRecord(raw, "command");
    const data = cmd ? pickRecord(cmd, "data") : undefined;
    const groups = data && Array.isArray(data.groups) ? data.groups : undefined;
    if (raw.status !== "SUCCESS" || cmd?.name !== "usage" || !data || !groups) return undefined;
    const acct = pickRecord(raw, "account") ?? pickRecord(data, "account");
    const email = [
        pickString(data, "email", "accountEmail", "account_email", "id_token_email"),
        asString(acct?.email),
        pickString(raw, "email", "accountEmail", "account_email"),
    ].find((c) => c?.includes("@"));
    const windows: DriverQuotaWindow[] = [];
    for (const g of groups.filter(isRecord)) {
        const gName = asString(g.name)?.replace(/^(gemini|claude and gpt)\s+models$/iu, "$1");
        for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
            if (!isRecord(b)) continue;
            const id = asString(b.id);
            const frac = asNumber(b.remaining_fraction);
            const reset = asString(b.reset_time);
            if (!id || frac === undefined) continue;
            if (reset && Number.isFinite(Date.parse(reset)) && Date.parse(reset) <= 0) continue;
            const w = asString(b.window) ?? "";
            const winLabel =
                w === "5h"
                    ? "Session"
                    : w === "weekly"
                      ? "Weekly"
                      : w === "monthly"
                        ? "Monthly"
                        : asString(b.name) || "Quota";
            const fam =
                gName ||
                (id.startsWith("gemini-")
                    ? "Gemini"
                    : id.startsWith("3p-")
                      ? "Claude and GPT"
                      : "Antigravity");
            windows.push({
                label: fam.toLowerCase() === "gemini" ? winLabel : `${fam} ${winLabel}`,
                usedPct: clampPct((1 - frac) * 100),
                ...(reset ? { resetsAt: reset } : {}),
            });
        }
    }
    return {
        driverInstanceId,
        accountKey: email ?? "agy-default",
        authenticated: true,
        windows,
        updatedAt,
    };
}

export function parseAgyUsageTextOutput(
    stdout: string,
    driverInstanceId: string,
    updatedAt = new Date().toISOString(),
): DriverQuotaSnapshot {
    const windows: DriverQuotaWindow[] = [];
    for (const rawLine of stdout.split("\n")) {
        const line = stripTerm(rawLine);
        if (!line || line.toLowerCase().startsWith("fetching ")) continue;
        const cols = splitCols(line);
        if (cols.length < 3 || cols.some((c) => c.toLowerCase() === "disabled")) continue;
        const [group, metric, valRaw, resRaw] = cols;
        const pct = group && metric && valRaw ? /^(\d+(?:\.\d+)?)%$/u.exec(valRaw)?.[1] : undefined;
        if (!pct) continue;
        const resetsAt =
            resRaw && resRaw !== "-" && resRaw.toLowerCase() !== "n/a" ? resRaw : undefined;
        windows.push({
            label: `${group} — ${metric}`,
            usedPct: clampPct(100 - clampPct(Number.parseFloat(pct))),
            ...(resetsAt ? { resetsAt } : {}),
        });
    }
    return {
        driverInstanceId,
        accountKey: "agy-default",
        authenticated: windows.length > 0,
        windows,
        updatedAt,
    };
}

export function buildPromptBlocks(
    text: string,
    attachments?: readonly AttachmentRef[],
    supportsImage = false,
): JsonObject[] {
    const blocks: JsonObject[] = [{ type: "text", text }];
    for (const att of attachments ?? []) {
        if (supportsImage && att.mimeType.toLowerCase().startsWith("image/") && att.url) {
            const img = loadImageBase64(att.url, att.mimeType);
            if (img) {
                blocks.push({ type: "image", data: img.base64, mimeType: img.mimeType });
                continue;
            }
        }
        blocks.push({
            type: "text",
            text: `[Attachment: ${att.name} (${att.mimeType}${att.url ? `, ${att.url}` : ""})]`,
        });
    }
    return blocks;
}

export function parseElicitationQuestions(params: unknown): {
    readonly title: string;
    readonly questions: readonly QuestionPrompt[];
} {
    if (!isRecord(params)) {
        return {
            title: "Agent requested input",
            questions: [{ id: "answer", question: "Agent requested input", allowFreeText: true }],
        };
    }
    const msg = asString(params.message) ?? "Agent requested input";
    const schema = pickRecord(params, "requestedSchema");
    const props = schema ? pickRecord(schema, "properties") : undefined;
    const questions: QuestionPrompt[] = [];
    for (const [key, field] of Object.entries(props ?? {})) {
        if (key.endsWith("_other") || !isRecord(field)) continue;
        const title = asString(field.title);
        const desc = asString(field.description);
        const rawEnum = Array.isArray(field.enum)
            ? field.enum
            : isRecord(field.items) && Array.isArray(field.items.enum)
              ? field.items.enum
              : undefined;
        const options: QuestionOption[] | undefined = rawEnum
            ?.map((v) => String(v))
            .filter(Boolean)
            .map((label) => ({ label, value: label }));
        questions.push({
            id: key,
            ...(title ? { header: title } : {}),
            question: desc ?? title ?? msg,
            ...(options?.length ? { options } : {}),
            multiSelect: field.type === "array",
            allowFreeText: true,
        });
    }
    if (questions.length === 0) {
        questions.push({ id: "answer", question: msg, allowFreeText: true });
    }
    return { title: msg, questions };
}

export async function ensureManagedAgyStrictAgent(
    keepWebSearch: boolean,
    homeDir?: string,
): Promise<string> {
    const name = keepWebSearch ? "devshell-strict" : "devshell-strict-noweb";
    const target = join(homeDir?.trim() || homedir(), ".gemini", "config", "agents", `${name}.md`);
    const content = `---
name: ${name}
description: Managed strict DevShell agent (disables local filesystem and shell builtins)
mainAgent: true
excludeDefaultComponents: true
tools:
  - ask_question
  - update_steps
  - update_focus${keepWebSearch ? "\n  - search_web" : ""}
---
You are running inside Portable DevShell Harness in strict DevShell mode.
Local filesystem and shell built-in tools are intentionally disabled.
DevShell MCP tools are attached directly via MCP server \`devshell-harness\`.
`;
    try {
        if ((await readFile(target, "utf8")) === content) return name;
    } catch (e) {
        if (!isRecord(e) || e.code !== "ENOENT") throw e;
    }
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, target);
    return name;
}
