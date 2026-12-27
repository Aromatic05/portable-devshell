import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import { CODEX_REASONING_LEVELS } from "../process/WarmHandle.js";
const {
    asBoolean,
    asOptionalString,
    asRecord,
    asString,
    asStringArray,
    compactObj,
    isRecord,
    pickNumber,
    pickString,
    toJsonValue,
} = Core;
const DIRECT_COLLAB_RE =
    /^(?:spawn_?agent|wait(?:_?agent)?|send_?input|send_?message|followup_?task|resume_?agent|close_?agent|interrupt_?agent|list_?agents)$/iu;
const VALID_EFFORTS: ReadonlySet<C.ReasoningEffort> = new Set(Core.REASONING_EFFORT_ORDER);
export { parsePlanStepsFromPayload as parseCodexPlanSteps } from "@portable-devshell/harness-driver-core";
export const isTodoList = (i: Record<string, unknown>) =>
    i.type === "todo_list" || i.type === "todoList";
export const emitUsage = (
    emit: Core.DriverTurnContext["emit"],
    u: C.TokenUsage,
    promptCacheExpiresAt?: string,
) =>
    emit({
        type: "token_usage",
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        ...compactObj({ cachedTokens: u.cachedTokens, promptCacheExpiresAt }),
    });
const PLAN_LABELS: Record<string, string> = {
    free: "Free",
    go: "Go",
    plus: "Plus",
    pro: "Pro 200",
    prolite: "Pro 100",
    promax: "Pro 500",
    self_serve_business_prolite: "Business Premium",
};
export function formatChatGptPlanLabel(plan = ""): string {
    const tier =
        PLAN_LABELS[plan] ??
        (/^(?:team|business|self_serve_business_usage_based)$/u.test(plan)
            ? "Business"
            : /^(?:ent26|enterprise)/u.test(plan)
              ? "Enterprise"
              : plan.startsWith("edu")
                ? "Edu"
                : "");
    return tier ? `ChatGPT ${tier} Subscription` : "ChatGPT Subscription";
}
function parseSingleTokenBreakdown(raw: unknown): C.TokenUsage | undefined {
    const input = pickNumber(raw, "inputTokens", "input_tokens", "promptTokens", "prompt_tokens");
    const output = pickNumber(
        raw,
        "outputTokens",
        "output_tokens",
        "completionTokens",
        "completion_tokens",
    );
    if (input === undefined && output === undefined) return undefined;
    const cachedTokens = pickNumber(
        raw,
        "cachedInputTokens",
        "cached_input_tokens",
        "cachedTokens",
        "cached_tokens",
    );
    return { inputTokens: input ?? 0, outputTokens: output ?? 0, ...compactObj({ cachedTokens }) };
}
export function parseCodexTokenUsagePayload(raw: unknown):
    | {
          readonly total?: C.TokenUsage;
          readonly last?: C.TokenUsage;
          readonly modelContextWindow?: number;
      }
    | undefined {
    const rec = asRecord(raw);
    if (!rec) return undefined;
    const box = asRecord(rec.tokenUsage) ?? asRecord(rec.token_usage) ?? rec;
    const win =
        pickNumber(box, "modelContextWindow", "model_context_window") ??
        pickNumber(rec, "modelContextWindow", "model_context_window");
    const modelContextWindow = win && win > 0 ? Math.floor(win) : undefined;
    const total = parseSingleTokenBreakdown(asRecord(box.total) ?? asRecord(box.usage) ?? box);
    const last = parseSingleTokenBreakdown(asRecord(box.last));
    return total || last || modelContextWindow !== undefined
        ? compactObj({ total, last, modelContextWindow })
        : undefined;
}
export function computeTokenUsageDelta(
    prev: C.TokenUsage | undefined,
    curr: C.TokenUsage,
    last: C.TokenUsage | undefined,
): C.TokenUsage {
    const regressed =
        !prev ||
        curr.inputTokens < prev.inputTokens ||
        curr.outputTokens < prev.outputTokens ||
        (prev.cachedTokens !== undefined &&
            curr.cachedTokens !== undefined &&
            curr.cachedTokens < prev.cachedTokens);
    if (regressed) return last ?? curr;
    const cached =
        curr.cachedTokens !== undefined
            ? Math.max(0, curr.cachedTokens - (prev.cachedTokens ?? 0))
            : undefined;
    return {
        inputTokens: Math.max(0, curr.inputTokens - prev.inputTokens),
        outputTokens: Math.max(0, curr.outputTokens - prev.outputTokens),
        ...compactObj({ cachedTokens: cached }),
    };
}
function cleanAgentPathLabel(agentPath: string): string | undefined {
    const cleaned = agentPath
        .trim()
        .replace(/^\/?root\//iu, "")
        .replace(/^\/+/u, "")
        .trim();
    return cleaned || undefined;
}
function parseReceiverAgents(raw: unknown) {
    if (!Array.isArray(raw)) return undefined;
    const agents: Array<Record<string, string>> = [];
    const ids: string[] = [];
    for (const entry of raw) {
        if (typeof entry === "string") {
            const trimmed = entry.trim();
            if (trimmed) {
                ids.push(trimmed);
                agents.push({ threadId: trimmed });
            }
            continue;
        }
        if (!isRecord(entry)) continue;
        const threadId = pickString(
            entry,
            "threadId",
            "thread_id",
            "agentThreadId",
            "agent_thread_id",
            "id",
        );
        const agentPath = pickString(entry, "agentPath", "agent_path", "path");
        const nickname = pickString(entry, "nickname", "name");
        const role = pickString(entry, "role", "agentRole", "agent_role");
        const taskName = pickString(entry, "taskName", "task_name");
        if (threadId) ids.push(threadId);
        const rec = compactObj({ threadId, agentPath, nickname, role, taskName });
        if (Object.keys(rec).length > 0) agents.push(rec);
    }
    return agents.length > 0 ? { agents, ids } : undefined;
}
function extractCollabToolInfo(callId: string, rawTool: string, item: Record<string, unknown>) {
    const tool =
        rawTool
            .trim()
            .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
            .replace(/[\s-]+/gu, "_")
            .toLowerCase() || "collab";
    const parsedReceivers = parseReceiverAgents(item.receiverAgents ?? item.receiver_agents);
    const firstAgent = parsedReceivers?.agents[0];
    const agentPath = pickString(item, "agentPath", "agent_path") ?? firstAgent?.agentPath;
    const taskName = pickString(item, "taskName", "task_name") ?? firstAgent?.taskName;
    const pathLabel = agentPath ? cleanAgentPathLabel(agentPath) : undefined;
    const role =
        pickString(item, "role", "agentRole", "agent_role", "nickname") ??
        firstAgent?.role ??
        firstAgent?.nickname ??
        taskName ??
        pathLabel;
    const prompt = pickString(item, "prompt", "message", "task");
    const norm = prompt?.replace(/\s+/gu, " ").trim();
    const promptSnippet = norm && norm.length > 140 ? `${norm.slice(0, 139).trimEnd()}…` : norm;
    const singleAgentThreadId = pickString(
        item,
        "agentThreadId",
        "agent_thread_id",
        "receiverThreadId",
        "receiver_thread_id",
    );
    const rawIds = [
        ...(asStringArray(item.receiverThreadIds) ?? asStringArray(item.receiver_thread_ids) ?? []),
        ...(singleAgentThreadId ? [singleAgentThreadId] : []),
        ...(parsedReceivers?.ids ?? []),
    ];
    const receiverThreadIds = [...new Set(rawIds.map((e) => e.trim()).filter(Boolean))];
    const activityKind = pickString(item, "activityKind", "activity_kind");
    const detail =
        promptSnippet ??
        (receiverThreadIds.length ? `agents: ${receiverThreadIds.join(", ")}` : activityKind);
    const summary = [role ? `[${role}]` : undefined, detail].filter(Boolean).join(" ") || tool;
    return {
        callId,
        toolName: role ? `subagent.${tool} (${role})` : `subagent.${tool}`,
        source: "builtin" as const,
        input: toJsonValue(
            compactObj({
                tool,
                role,
                agentPath,
                taskName,
                activityKind,
                prompt,
                promptSnippet,
                summary,
                model: asOptionalString(item.model),
                reasoningEffort: pickString(item, "reasoningEffort", "reasoning_effort"),
                senderThreadId: pickString(item, "senderThreadId", "sender_thread_id"),
                agentThreadId: singleAgentThreadId,
                receiverThreadIds: receiverThreadIds.length ? receiverThreadIds : undefined,
                receiverAgents: parsedReceivers?.agents,
            }),
        ),
    };
}
function extractSubAgentActivityToolInfo(callId: string, item: Record<string, unknown>) {
    const activityKind = pickString(item, "activityKind", "activity_kind")?.toLowerCase();
    const mappedTool =
        activityKind === "started"
            ? "spawn_agent"
            : activityKind === "interacted"
              ? "send_input"
              : "interact";
    return extractCollabToolInfo(callId, mappedTool, item);
}
export function extractToolInfoFromItem(
    item: Record<string, unknown>,
    mcpBridge?: Core.DriverMcpInjection,
) {
    const itemType = asString(item.type);
    const callId = asString(item.id) ?? asString(item.callId);
    if (!itemType || !callId) return null;
    const kind = itemType.replace(/_/gu, "").toLowerCase();
    const mk = (
        toolName: string,
        input: unknown,
        source: "builtin" | "bridge" | "mcp" = "builtin",
    ) => ({
        callId,
        toolName,
        source,
        input: input !== undefined ? toJsonValue(input) : {},
    });
    if (kind === "commandexecution")
        return mk(
            "commandExecution",
            compactObj({ command: item.command ?? item.parsedCmd, cwd: item.cwd }),
        );
    if (kind === "filechange") return mk("fileChange", item.changes ?? item.files ?? {});
    if (kind === "mcptoolcall") {
        const srv = asString(item.server) ?? asString(item.serverName);
        const tool = asString(item.tool) ?? asString(item.name) ?? "mcp_tool";
        return mk(
            srv ? `${srv}.${tool}` : tool,
            item.arguments,
            mcpBridge && srv === mcpBridge.serverName ? "bridge" : "mcp",
        );
    }
    if (kind === "subagentactivity") return extractSubAgentActivityToolInfo(callId, item);
    if (kind === "sleep") {
        const duration =
            typeof item.duration === "number" && Number.isFinite(item.duration)
                ? item.duration
                : asOptionalString(item.duration);
        return mk(
            "sleep",
            compactObj({
                duration,
                durationMs: pickNumber(item, "durationMs", "duration_ms"),
                durationSeconds: pickNumber(item, "durationSeconds", "duration_seconds", "seconds"),
                reason: pickString(item, "reason", "message", "description", "label"),
            }),
        );
    }
    const collabName =
        kind === "collabagenttoolcall"
            ? (asString(item.tool) ?? asString(item.name) ?? "collab")
            : DIRECT_COLLAB_RE.test(itemType)
              ? itemType
              : undefined;
    if (collabName) return extractCollabToolInfo(callId, collabName, item);
    if (kind === "toolcall") {
        const name = asString(item.name) ?? asString(item.tool) ?? "tool";
        if (DIRECT_COLLAB_RE.test(name))
            return extractCollabToolInfo(
                callId,
                name,
                isRecord(item.input) ? { ...item, ...item.input } : item,
            );
        return mk(name, item.input);
    }
    return null;
}
export function extractItemOutput(item: Record<string, unknown>) {
    const status = asString(item.status);
    const states = asRecord(item.agentsStates) ?? asRecord(item.agents_states);
    const collabOut = states
        ? Object.entries(states)
              .flatMap(([id, s]) => {
                  const r = asRecord(s);
                  if (!r) return [];
                  const msg = asOptionalString(r.message);
                  return [
                      `${id} (${asOptionalString(r.status) ?? "unknown"})${msg ? `: ${msg}` : ""}`,
                  ];
              })
              .join("\n") || undefined
        : undefined;
    const err = item.error;
    const error =
        typeof err === "string"
            ? err
            : isRecord(err)
              ? (asString(err.message) ?? JSON.stringify(toJsonValue(err)))
              : status === "failed" || status === "declined" || status === "cancelled"
                ? (asString(item.stderr) ??
                  asString(item.aggregatedOutput) ??
                  asString(item.aggregated_output) ??
                  collabOut ??
                  `Tool ${status}`)
                : undefined;
    const res = item.result;
    const resStr =
        res === undefined
            ? undefined
            : typeof res === "string"
              ? res
              : JSON.stringify(toJsonValue(res));
    const out =
        asString(item.aggregatedOutput) ??
        asString(item.aggregated_output) ??
        asString(item.output) ??
        asString(item.stdout) ??
        collabOut ??
        resStr;
    return compactObj({
        output: error === undefined ? out : undefined,
        error,
        durationMs: pickNumber(item, "durationMs", "duration_ms"),
    });
}
export function parseCodexRouting(config: unknown) {
    const rec = asRecord(config);
    const providerId = asOptionalString(rec?.model_provider) ?? "openai";
    const entry =
        providerId !== "openai"
            ? asRecord(asRecord(rec?.model_providers)?.[providerId])
            : undefined;
    const baseUrl = !rec
        ? undefined
        : providerId === "openai"
          ? (asOptionalString(rec.openai_base_url) ?? null)
          : entry
            ? (asOptionalString(entry.base_url) ?? null)
            : undefined;
    let url: URL | undefined;
    try {
        if (baseUrl) url = new URL(baseUrl);
    } catch {
        // Non-URL baseUrl; treat as non-native.
    }
    const isNativeOpenai =
        baseUrl === null
            ? providerId === "openai"
            : url?.protocol === "https:" &&
              (url.hostname === "api.openai.com" || url.hostname === "chatgpt.com");
    const customEndpoint =
        !isNativeOpenai && url && /^https?:$/u.test(url.protocol) ? url.origin : undefined;
    return {
        providerId,
        providerName: asOptionalString(entry?.name),
        configuredModel: asOptionalString(rec?.model),
        isNativeOpenai,
        customEndpoint,
    };
}
export function parseCodexSkillsList(
    response: unknown,
    cwd?: string,
): readonly C.SlashCommandDescriptor[] {
    if (!isRecord(response) || !Array.isArray(response.data)) return [];
    const entries = response.data.filter(isRecord);
    const matched = cwd ? entries.find((e) => asString(e.cwd) === cwd) : undefined;
    const rawSkills = matched
        ? Array.isArray(matched.skills)
            ? matched.skills
            : []
        : entries.flatMap((e) => (Array.isArray(e.skills) ? e.skills : []));
    const out: C.SlashCommandDescriptor[] = [];
    const seen = new Set<string>();
    for (const s of rawSkills) {
        if (!isRecord(s) || asBoolean(s.enabled) === false) continue;
        const name = asOptionalString(s.name);
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        const description =
            asOptionalString(s.shortDescription) ??
            asOptionalString(asRecord(s.interface)?.shortDescription) ??
            asOptionalString(s.description) ??
            `Codex skill $${name}`;
        const rawScope = asOptionalString(s.scope);
        const scope =
            rawScope === "user"
                ? "personal"
                : rawScope && /^(?:repo|project|personal|system|plugin)$/u.test(rawScope)
                  ? (rawScope as C.SlashCommandDescriptor["scope"])
                  : undefined;
        out.push({
            name,
            description,
            source: "skill",
            ...compactObj({ scope, skillPath: asOptionalString(s.path) }),
        });
    }
    return out;
}
function parseSingleRateWindow(
    raw: unknown,
    fallbackId: string,
    fallbackKind: C.UsageQuotaWindow["kind"],
    fallbackLabel: string,
): C.UsageQuotaWindow | undefined {
    const rec = asRecord(raw);
    if (!rec) return undefined;
    const rawUsed = pickNumber(rec, "usedPercent", "used_percent");
    const rawRem = pickNumber(rec, "remainingPercent", "remaining_percent");
    if (rawUsed === undefined && rawRem === undefined) return undefined;
    const clamp = (v: number) => Math.min(100, Math.max(0, Math.round(v * 10) / 10));
    const usedPercent = clamp(rawUsed ?? 100 - (rawRem ?? 0));
    const remainingPercent = clamp(rawRem ?? 100 - usedPercent);
    const mins = pickNumber(rec, "windowDurationMins", "window_duration_mins");
    const rawReset = rec.resetsAt ?? rec.resets_at;
    const n =
        typeof rawReset === "number" && Number.isFinite(rawReset) && rawReset > 0 ? rawReset : 0;
    const dt = n ? new Date(n < 1_000_000_000_000 ? n * 1000 : n) : undefined;
    const resetsAt =
        asOptionalString(rawReset) ??
        (dt && !Number.isNaN(dt.getTime()) ? dt.toISOString() : undefined);
    const explicit = asOptionalString(rec.label);
    const [kind, defLabel]: [C.UsageQuotaWindow["kind"], string] =
        mins === undefined
            ? [fallbackKind, fallbackLabel]
            : mins <= 1_440
              ? [
                    "session",
                    mins === 300 ? "5-Hour Session" : `${Math.round(mins / 60)}-Hour Session`,
                ]
              : mins <= 10_080
                ? ["weekly", "7-Day Weekly"]
                : mins <= 44_640
                  ? ["monthly", "Monthly"]
                  : [fallbackKind, fallbackLabel];
    return {
        id: asOptionalString(rec.id) ?? fallbackId,
        kind,
        label: explicit ?? defLabel,
        usedPercent,
        remainingPercent,
        ...compactObj({ resetsAt, windowDurationMins: mins }),
    };
}
export function parseCodexRateLimits(
    raw: unknown,
    source: C.DriverUsageLimits["source"],
): C.DriverUsageLimits | undefined {
    const rec = asRecord(raw);
    if (!rec) return undefined;
    const byId = asRecord(rec.rateLimitsByLimitId) ?? asRecord(rec.rate_limits_by_limit_id);
    const codexBucket = asRecord(byId?.codex);
    const box = codexBucket ?? asRecord(rec.rateLimits) ?? asRecord(rec.rate_limits) ?? rec;
    const limitId =
        pickString(box, "limitId", "limit_id") ??
        (codexBucket ? undefined : pickString(rec, "limitId", "limit_id"));
    if (limitId && limitId !== "codex") return undefined;
    const windows: C.UsageQuotaWindow[] = [];
    const add = (e: unknown, id: string, k: C.UsageQuotaWindow["kind"], l: string) => {
        const w = parseSingleRateWindow(e, id, k, l);
        if (w) windows.push(w);
    };
    add(box.primary, "primary", "session", "5-Hour Session");
    add(box.secondary, "secondary", "weekly", "7-Day Weekly");
    add(
        box.individualLimit ?? box.individual_limit,
        "individual",
        "monthly",
        "Monthly Credit Limit",
    );
    const extra = Array.isArray(box.windows)
        ? box.windows
        : Array.isArray(box.limits)
          ? box.limits
          : [];
    extra.forEach((e, i) => add(e, `window_${i}`, "other", `Limit ${i + 1}`));
    if (!windows.length) return undefined;
    const email =
        pickString(box, "email") ?? pickString(rec, "email") ?? pickString(box, "accountEmail");
    return {
        checkedAt: new Date().toISOString(),
        windows,
        source,
        ...compactObj({ accountEmail: email }),
    };
}
export function formatPromptWithAttachments(
    text: string,
    attachments?: readonly C.AttachmentRecord[],
): string {
    if (!attachments?.length) return text;
    const line = `[Attachments: ${attachments.map(Core.formatAttachmentRef).join("; ")}]`;
    return text ? `${text}\n\n${line}` : line;
}
export function buildCodexModelDescriptors(
    discovered: readonly C.ModelDescriptor[],
    configured?: readonly string[],
    defaultModel?: string,
): readonly C.ModelDescriptor[] {
    const out: C.ModelDescriptor[] = [];
    const seen = new Set<string>();
    const hasDef = discovered.some((m) => m.isDefault === true);
    for (const m of discovered) {
        if (!m.id || seen.has(m.id)) continue;
        seen.add(m.id);
        out.push(!hasDef && m.id === defaultModel ? { ...m, isDefault: true } : m);
    }
    for (const rawId of configured ?? []) {
        const id = rawId.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({
            id,
            reasoningLevels: CODEX_REASONING_LEVELS,
            supportsVision: true,
        });
    }
    return out;
}
export function parseCodexRpcModelList(raw: unknown): C.ModelDescriptor[] {
    if (!isRecord(raw)) return [];
    const items = Array.isArray(raw.data) ? raw.data : Array.isArray(raw.models) ? raw.models : [];
    const out: C.ModelDescriptor[] = [];
    const seen = new Set<string>();
    const toEffort = (v: unknown) => {
        const l = asOptionalString(v)?.toLowerCase() as C.ReasoningEffort | undefined;
        return l && VALID_EFFORTS.has(l) ? l : undefined;
    };
    for (const entry of items) {
        if (typeof entry === "string") {
            const id = entry.trim();
            if (id && !seen.has(id)) {
                seen.add(id);
                out.push({ id, reasoningLevels: CODEX_REASONING_LEVELS, supportsVision: true });
            }
            continue;
        }
        if (!isRecord(entry) || asBoolean(entry.hidden) === true) continue;
        const id = pickString(entry, "model", "slug", "id");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const win = pickNumber(entry, "contextWindow", "context_window");
        const levels: C.ReasoningEffort[] = [];
        const rawEff =
            entry.supportedReasoningEfforts ??
            entry.supported_reasoning_levels ??
            entry.reasoningLevels;
        for (const e of Array.isArray(rawEff) ? rawEff : []) {
            const eff = toEffort(
                typeof e === "string" ? e : (asRecord(e)?.reasoningEffort ?? asRecord(e)?.effort),
            );
            if (eff && !levels.includes(eff)) levels.push(eff);
        }
        const mods = entry.inputModalities ?? entry.input_modalities;
        const defEff =
            entry.defaultReasoningEffort ??
            entry.default_reasoning_level ??
            entry.defaultReasoningLevel;
        out.push({
            id,
            ...compactObj({
                label: pickString(entry, "displayName", "display_name", "label", "name"),
                description: asOptionalString(entry.description),
                isDefault: asBoolean(entry.isDefault) === true ? true : undefined,
                contextWindow: win && win > 0 ? Math.floor(win) : undefined,
                reasoningLevels: levels.length ? levels : undefined,
                defaultEffort: toEffort(defEff),
                supportsVision: Array.isArray(mods)
                    ? mods.some((m) => typeof m === "string" && m.toLowerCase() === "image")
                    : undefined,
            }),
        });
    }
    return out;
}
