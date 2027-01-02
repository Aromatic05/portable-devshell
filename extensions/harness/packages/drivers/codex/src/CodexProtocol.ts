import { fileURLToPath } from "node:url";

import type {
    ApprovalProfile,
    AttachmentRef,
    DriverModelInfo,
    DriverQuotaSnapshot,
    DriverQuotaWindow,
    ExecutionMode,
    JsonValue,
    QuestionOption,
    QuestionPrompt,
    ReasoningEffort,
    StepItem,
    TokenUsage,
} from "@portable-devshell/harness-contracts";
import {
    asBoolean,
    asString,
    isRecord,
    pickNumber,
    pickString,
    toJsonValue,
    truncateOutputHeadTail,
} from "@portable-devshell/harness-driver-core";

export const CODEX_MCP_SERVER_NAME = "devshell-harness";
export const CODEX_MCP_TOKEN_ENV_VAR = "DEVSHELL_HARNESS_MCP_TOKEN";

export const CODEX_INIT_PARAMS = {
    clientInfo: { name: "portable-devshell-harness", version: "0.2.0" },
    capabilities: { experimentalApi: true },
} as const;

export const CODEX_STRICT_DISABLED_FEATURES = [
    "shell_tool",
    "unified_exec",
    "multi_agent",
    "browser_use",
    "computer_use",
    "image_generation",
    "sleep_tool",
] as const;

export const CODEX_REASONING_LEVELS: readonly ReasoningEffort[] = [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];

const VALID_EFFORTS = new Set<ReasoningEffort>(CODEX_REASONING_LEVELS);
const DIRECT_COLLAB_RE =
    /^(?:spawn_?agent|wait(?:_?agent)?|send_?input|send_?message|followup_?task|resume_?agent|close_?agent|interrupt_?agent|list_?agents)$/iu;

export interface CodexApprovalPolicy {
    readonly sandboxMode: "read-only" | "workspace-write" | "danger-full-access";
    readonly sandboxPolicy: { readonly type: "readOnly" | "workspaceWrite" | "dangerFullAccess" };
    readonly approvalPolicy: "on-request" | "never";
    readonly interactionMode: "plan" | "default";
}

export function extractNestedId(
    raw: unknown,
    nestedKey: string,
    flatKey: string,
): string | undefined {
    if (!isRecord(raw)) return undefined;
    const nested = isRecord(raw[nestedKey])
        ? (raw[nestedKey] as Record<string, unknown>)
        : undefined;
    return asString(nested?.id) ?? asString(raw[flatKey]) ?? asString(raw.id);
}

export function mapApprovalProfile(
    profile: ApprovalProfile,
    executionMode: ExecutionMode,
): CodexApprovalPolicy {
    if (executionMode === "devshell-strict" || profile === "plan" || profile === "ask") {
        return {
            sandboxMode: "read-only",
            sandboxPolicy: { type: "readOnly" },
            approvalPolicy: "on-request",
            interactionMode: profile === "plan" ? "plan" : "default",
        };
    }
    if (profile === "auto") {
        return {
            sandboxMode: "danger-full-access",
            sandboxPolicy: { type: "dangerFullAccess" },
            approvalPolicy: "never",
            interactionMode: "default",
        };
    }
    return {
        sandboxMode: "workspace-write",
        sandboxPolicy: { type: "workspaceWrite" },
        approvalPolicy: "on-request",
        interactionMode: "default",
    };
}

export function mapDecisionToCodex(
    decision: "allow" | "deny" | "allow_session" | "allow_project",
): "accept" | "acceptForSession" | "decline" {
    if (decision === "deny") return "decline";
    return decision === "allow_session" || decision === "allow_project"
        ? "acceptForSession"
        : "accept";
}

const tomlKey = (s: string): string => (/^[A-Za-z0-9_-]+$/u.test(s) ? s : JSON.stringify(s));

export function buildCodexConfigArgs(opts: {
    readonly executionMode: ExecutionMode;
    readonly approvalProfile: ApprovalProfile;
    readonly reasoningEffort?: ReasoningEffort;
    readonly mcpBridgeUrl?: string;
    readonly hasMcpToken?: boolean;
    readonly extraArgs?: readonly string[];
}): string[] {
    const out: string[] = [];
    const policy = mapApprovalProfile(opts.approvalProfile, opts.executionMode);
    if (opts.executionMode === "devshell-strict") {
        for (const f of CODEX_STRICT_DISABLED_FEATURES) out.push("--disable", f);
    }
    out.push("-c", `sandbox_mode=${JSON.stringify(policy.sandboxMode)}`);
    out.push("-c", `approval_policy=${JSON.stringify(policy.approvalPolicy)}`);
    if (opts.reasoningEffort)
        out.push("-c", `model_reasoning_effort=${JSON.stringify(opts.reasoningEffort)}`);
    if (opts.mcpBridgeUrl) {
        const prefix = `mcp_servers.${tomlKey(CODEX_MCP_SERVER_NAME)}`;
        out.push("-c", `${prefix}.url=${JSON.stringify(opts.mcpBridgeUrl)}`);
        if (opts.hasMcpToken) {
            out.push(
                "-c",
                `${prefix}.bearer_token_env_var=${JSON.stringify(CODEX_MCP_TOKEN_ENV_VAR)}`,
            );
        }
    }
    out.push("app-server", ...(opts.extraArgs ?? []));
    return out;
}

export function isBridgeMcpPayload(payload: Record<string, unknown>): boolean {
    const names = ["devshell-harness", "devshell_harness"];
    const lower = new Set(names);
    for (const s of [
        payload,
        isRecord(payload._meta) ? (payload._meta as Record<string, unknown>) : undefined,
        isRecord(payload.item) ? (payload.item as Record<string, unknown>) : undefined,
    ]) {
        if (!s) continue;
        const srv = pickString(s, "server", "serverName", "server_name", "mcpServer", "mcp_server");
        if (srv && lower.has(srv.toLowerCase())) return true;
        const tool = pickString(s, "toolName", "tool_name", "tool", "name");
        if (tool && names.some((n) => tool.startsWith(`mcp__${n}__`) || tool.startsWith(`${n}.`))) {
            return true;
        }
    }
    return false;
}

export function parseCodexRpcModelList(raw: unknown): DriverModelInfo[] {
    if (!isRecord(raw)) return [];
    const items = Array.isArray(raw.data) ? raw.data : Array.isArray(raw.models) ? raw.models : [];
    const out: DriverModelInfo[] = [];
    const seen = new Set<string>();
    const toEffort = (v: unknown): ReasoningEffort | undefined => {
        const l = asString(v)?.trim().toLowerCase() as ReasoningEffort | undefined;
        return l && VALID_EFFORTS.has(l) ? l : undefined;
    };

    for (const entry of items) {
        if (typeof entry === "string") {
            const id = entry.trim();
            if (id && !seen.has(id)) {
                seen.add(id);
                out.push({
                    id,
                    supportsSearchTool: false,
                    reasoningLevels: CODEX_REASONING_LEVELS,
                });
            }
            continue;
        }
        if (!isRecord(entry) || entry.hidden === true) continue;
        const id = pickString(entry, "model", "slug", "id")?.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);

        const name = pickString(entry, "displayName", "display_name", "label", "name");
        const cw = pickNumber(entry, "contextWindow", "context_window");
        const rawEff =
            entry.supportedReasoningEfforts ??
            entry.supported_reasoning_levels ??
            entry.reasoningLevels;
        const levels = [
            ...new Set(
                (Array.isArray(rawEff) ? rawEff : [])
                    .map((e) =>
                        toEffort(
                            typeof e === "string"
                                ? e
                                : isRecord(e)
                                  ? (e.reasoningEffort ?? e.effort)
                                  : undefined,
                        ),
                    )
                    .filter((e): e is ReasoningEffort => Boolean(e)),
            ),
        ];
        const supportsSearchExplicit =
            asBoolean(entry.supports_search_tool) ??
            asBoolean(entry.supportsSearchTool) ??
            asBoolean(entry.code_mode_only) ??
            asBoolean(entry.codeModeOnly);

        out.push({
            id,
            ...(name ? { name } : {}),
            ...(cw && cw > 0 ? { contextWindow: Math.floor(cw) } : {}),
            supportsSearchTool: supportsSearchExplicit === true,
            reasoningLevels: levels.length > 0 ? levels : CODEX_REASONING_LEVELS,
        });
    }
    return out;
}

export function parseCodexRouting(config: unknown): { readonly isNativeOpenai: boolean } {
    const rec = isRecord(config) ? config : undefined;
    const providerId = asString(rec?.model_provider) ?? "openai";
    const providers = isRecord(rec?.model_providers) ? rec.model_providers : undefined;
    const entry =
        providerId !== "openai" && isRecord(providers?.[providerId])
            ? providers[providerId]
            : undefined;
    const baseUrl = !rec
        ? undefined
        : providerId === "openai"
          ? (asString(rec.openai_base_url) ?? null)
          : entry
            ? (asString(entry.base_url) ?? null)
            : undefined;
    let url: URL | undefined;
    try {
        if (baseUrl) url = new URL(baseUrl);
    } catch {
        // invalid URL
    }
    const isNativeOpenai =
        baseUrl === null
            ? providerId === "openai"
            : url?.protocol === "https:" &&
              (url.hostname === "api.openai.com" || url.hostname === "chatgpt.com");
    return { isNativeOpenai };
}

function parseSingleRateWindow(raw: unknown, fallbackLabel: string): DriverQuotaWindow | undefined {
    if (!isRecord(raw)) return undefined;
    const used = pickNumber(raw, "usedPercent", "used_percent");
    const rem = pickNumber(raw, "remainingPercent", "remaining_percent");
    if (used === undefined && rem === undefined) return undefined;
    const usedPct = Math.max(0, Math.min(100, Math.round((used ?? 100 - (rem ?? 0)) * 10) / 10));
    const mins = pickNumber(raw, "windowDurationMins", "window_duration_mins");
    const defaultLabel =
        mins === undefined
            ? fallbackLabel
            : mins <= 1_440
              ? mins === 300
                  ? "5-Hour Session"
                  : `${Math.round(mins / 60)}-Hour Session`
              : mins <= 10_080
                ? "7-Day Weekly"
                : mins <= 44_640
                  ? "Monthly"
                  : fallbackLabel;
    const rawReset = raw.resetsAt ?? raw.resets_at;
    const resetsAt =
        typeof rawReset === "string" && rawReset.trim()
            ? rawReset.trim()
            : typeof rawReset === "number" && Number.isFinite(rawReset)
              ? new Date(rawReset > 1e12 ? rawReset : rawReset * 1000).toISOString()
              : undefined;
    return {
        label: asString(raw.label) ?? defaultLabel,
        usedPct,
        ...(resetsAt ? { resetsAt } : {}),
    };
}

export function parseCodexQuotaSnapshot(
    raw: unknown,
    driverInstanceId: string,
    accountKey: string,
    plan?: string,
    updatedAt = new Date().toISOString(),
): DriverQuotaSnapshot {
    const rec = isRecord(raw) ? raw : {};
    const byId = isRecord(rec.rateLimitsByLimitId)
        ? rec.rateLimitsByLimitId
        : isRecord(rec.rate_limits_by_limit_id)
          ? rec.rate_limits_by_limit_id
          : undefined;
    const box =
        (isRecord(byId?.codex) ? byId.codex : undefined) ??
        (isRecord(rec.rateLimits)
            ? rec.rateLimits
            : isRecord(rec.rate_limits)
              ? rec.rate_limits
              : rec);
    const windows: DriverQuotaWindow[] = [];
    const add = (val: unknown, fallbackLabel: string) => {
        const w = parseSingleRateWindow(val, fallbackLabel);
        if (w) windows.push(w);
    };
    add(box.primary, "5-Hour Session");
    add(box.secondary, "7-Day Weekly");
    add(box.individualLimit ?? box.individual_limit, "Monthly Credit Limit");
    const extra = Array.isArray(box.windows)
        ? box.windows
        : Array.isArray(box.limits)
          ? box.limits
          : [];
    extra.forEach((e, i) => add(e, `Limit ${i + 1}`));
    return {
        driverInstanceId,
        accountKey,
        authenticated: true,
        ...(plan ? { plan } : {}),
        windows,
        updatedAt,
    };
}

function parseSingleTokenBreakdown(raw: unknown): TokenUsage | undefined {
    if (!isRecord(raw)) return undefined;
    const input = pickNumber(raw, "inputTokens", "input_tokens", "promptTokens", "prompt_tokens");
    const output = pickNumber(
        raw,
        "outputTokens",
        "output_tokens",
        "completionTokens",
        "completion_tokens",
    );
    if (input === undefined && output === undefined) return undefined;
    const cached = pickNumber(
        raw,
        "cachedInputTokens",
        "cached_input_tokens",
        "cachedTokens",
        "cached_tokens",
    );
    return {
        inputTokens: input ?? 0,
        outputTokens: output ?? 0,
        ...(cached !== undefined ? { cachedTokens: cached } : {}),
    };
}

export function parseCodexTokenUsage(raw: unknown):
    | {
          readonly total?: TokenUsage;
          readonly last?: TokenUsage;
          readonly contextWindow?: number;
      }
    | undefined {
    if (!isRecord(raw)) return undefined;
    const box = isRecord(raw.tokenUsage)
        ? raw.tokenUsage
        : isRecord(raw.token_usage)
          ? raw.token_usage
          : raw;
    const cw =
        pickNumber(box, "modelContextWindow", "model_context_window") ??
        pickNumber(raw, "modelContextWindow", "model_context_window");
    const total = parseSingleTokenBreakdown(
        isRecord(box.total) ? box.total : isRecord(box.usage) ? box.usage : box,
    );
    const last = parseSingleTokenBreakdown(box.last);
    if (!total && !last && cw === undefined) return undefined;
    return {
        ...(total ? { total } : {}),
        ...(last ? { last } : {}),
        ...(cw && cw > 0 ? { contextWindow: Math.floor(cw) } : {}),
    };
}

export interface CollabSubagentExtract {
    readonly childId: string;
    readonly displayName?: string;
    readonly agentType?: string;
    readonly status?: "idle" | "running" | "waiting" | "failed" | "terminated";
    readonly model?: string;
}

export interface CodexToolInfo {
    readonly callId: string;
    readonly toolName: string;
    readonly input: JsonValue;
    readonly collabSubagents?: readonly CollabSubagentExtract[];
}

/** P2-5: map pendingInit/pending_init -> waiting and shutdown/notFound -> terminated */
export function mapCollabStatus(raw?: string): CollabSubagentExtract["status"] | undefined {
    const s = raw?.trim().toLowerCase();
    if (!s) return undefined;
    if (/^(?:running|in_?progress|started|working|active)$/u.test(s)) return "running";
    if (/^(?:waiting|pending|pending_?init|blocked)$/u.test(s)) return "waiting";
    if (/^(?:failed|error|errored)$/u.test(s)) return "failed";
    if (/^(?:closed|terminated|killed|cancelled|canceled|shutdown|not_?found)$/u.test(s)) {
        return "terminated";
    }
    return "idle";
}

function extractCollabSubagents(item: Record<string, unknown>): CollabSubagentExtract[] {
    const byId = new Map<string, CollabSubagentExtract>();
    const merge = (entry: CollabSubagentExtract) => {
        const prev = byId.get(entry.childId);
        byId.set(entry.childId, {
            childId: entry.childId,
            displayName: entry.displayName ?? prev?.displayName,
            agentType: entry.agentType ?? prev?.agentType,
            status: entry.status ?? prev?.status,
            model: entry.model ?? prev?.model,
        });
    };

    const rawReceivers = item.receiverAgents ?? item.receiver_agents;
    if (Array.isArray(rawReceivers)) {
        for (const r of rawReceivers) {
            if (typeof r === "string" && r.trim()) merge({ childId: r.trim() });
            else if (isRecord(r)) {
                const cid = pickString(
                    r,
                    "threadId",
                    "thread_id",
                    "agentThreadId",
                    "agent_thread_id",
                    "id",
                );
                if (!cid) continue;
                const role = pickString(r, "role", "agentRole", "agent_role");
                merge({
                    childId: cid,
                    displayName: pickString(r, "nickname", "name", "taskName", "task_name") ?? role,
                    agentType: role,
                });
            }
        }
    }

    const singleId = pickString(
        item,
        "agentThreadId",
        "agent_thread_id",
        "receiverThreadId",
        "receiver_thread_id",
    );
    const role = pickString(item, "role", "agentRole", "agent_role", "nickname");
    const model = asString(item.model);
    if (singleId) merge({ childId: singleId, displayName: role, agentType: role, model });

    const rawIds = item.receiverThreadIds ?? item.receiver_thread_ids;
    if (Array.isArray(rawIds)) {
        for (const id of rawIds) {
            if (typeof id === "string" && id.trim())
                merge({ childId: id.trim(), displayName: role, agentType: role, model });
        }
    }

    const states = isRecord(item.agentsStates)
        ? item.agentsStates
        : isRecord(item.agents_states)
          ? item.agents_states
          : undefined;
    if (states) {
        for (const [cid, val] of Object.entries(states)) {
            if (!cid.trim()) continue;
            merge({
                childId: cid.trim(),
                status: isRecord(val) ? mapCollabStatus(asString(val.status)) : undefined,
            });
        }
    }
    return [...byId.values()];
}

export function formatCommandDisplay(command: unknown): string | undefined {
    if (typeof command === "string") {
        const trimmed = command.trim();
        return trimmed || undefined;
    }
    if (Array.isArray(command)) {
        const parts = command
            .filter((part): part is string => typeof part === "string" && part.length > 0)
            .map((part) => part.trim())
            .filter(Boolean);
        return parts.length > 0 ? parts.join(" ") : undefined;
    }
    return undefined;
}

export function extractToolInfoFromItem(item: Record<string, unknown>): CodexToolInfo | null {
    const itemType = asString(item.type);
    const callId = asString(item.id) ?? asString(item.callId);
    if (!itemType || !callId) return null;
    const kind = itemType.replace(/_/gu, "").toLowerCase();

    if (kind === "commandexecution") {
        const formattedCmd = formatCommandDisplay(item.command);
        return {
            callId,
            toolName: "commandExecution",
            input:
                toJsonValue({
                    ...(formattedCmd !== undefined
                        ? { command: formattedCmd }
                        : item.command !== undefined
                          ? { command: item.command }
                          : {}),
                    ...(item.cwd !== undefined ? { cwd: item.cwd } : {}),
                }) ?? {},
        };
    }
    if (kind === "filechange") {
        return {
            callId,
            toolName: "fileChange",
            input: toJsonValue(item.changes ?? item.files ?? {}) ?? {},
        };
    }
    if (kind === "mcptoolcall") {
        const srv = asString(item.server) ?? asString(item.serverName);
        const tool = asString(item.tool) ?? asString(item.name) ?? "mcp_tool";
        return {
            callId,
            toolName: srv ? `${srv}.${tool}` : tool,
            input: toJsonValue(item.arguments) ?? {},
        };
    }
    if (
        kind === "collabagenttoolcall" ||
        kind === "subagentactivity" ||
        DIRECT_COLLAB_RE.test(itemType)
    ) {
        const rawTool =
            kind === "subagentactivity"
                ? (pickString(item, "activityKind", "activity_kind") ?? "collab")
                : (asString(item.tool) ?? asString(item.name) ?? itemType);
        const collabSubagents = extractCollabSubagents(item);
        return {
            callId,
            toolName: `subagent.${rawTool}`,
            input:
                toJsonValue({
                    tool: rawTool,
                    ...(item.prompt !== undefined ? { prompt: item.prompt } : {}),
                    ...(item.message !== undefined ? { message: item.message } : {}),
                    ...(collabSubagents.length > 0
                        ? { receiverThreadIds: collabSubagents.map((c) => c.childId) }
                        : {}),
                }) ?? {},
            ...(collabSubagents.length > 0 ? { collabSubagents } : {}),
        };
    }
    if (kind === "toolcall") {
        const name = asString(item.name) ?? asString(item.tool) ?? "tool";
        const merged = isRecord(item.input) ? { ...item, ...item.input } : item;
        const collabSubagents = DIRECT_COLLAB_RE.test(name) ? extractCollabSubagents(merged) : [];
        return {
            callId,
            toolName: name,
            input: toJsonValue(item.input) ?? {},
            ...(collabSubagents.length > 0 ? { collabSubagents } : {}),
        };
    }
    return null;
}

export function extractItemOutput(item: Record<string, unknown>): {
    readonly output?: string;
    readonly isError: boolean;
    readonly truncated?: boolean;
    readonly artifactPath?: string;
} {
    const status = asString(item.status)?.toLowerCase();
    const states = isRecord(item.agentsStates)
        ? item.agentsStates
        : isRecord(item.agents_states)
          ? item.agents_states
          : undefined;
    const collabOut = states
        ? Object.entries(states)
              .map(([id, s]) =>
                  isRecord(s)
                      ? `${id} (${asString(s.status) ?? "unknown"})${asString(s.message) ? `: ${asString(s.message)}` : ""}`
                      : id,
              )
              .join("\n") || undefined
        : undefined;
    const err = item.error;
    const failedStatus = status === "failed" || status === "declined" || status === "cancelled";
    const explicitErr =
        typeof err === "string"
            ? err.trim() || undefined
            : isRecord(err)
              ? (asString(err.message) ?? JSON.stringify(toJsonValue(err) ?? null))
              : undefined;
    const stderrText = pickString(item, "stderr");
    const outText = pickString(item, "aggregatedOutput", "aggregated_output", "output", "stdout");
    const resStr =
        item.result === undefined
            ? undefined
            : typeof item.result === "string"
              ? item.result.trim() || undefined
              : JSON.stringify(toJsonValue(item.result) ?? null);
    const isError = explicitErr !== undefined || failedStatus;
    const parts: string[] = [];
    if (explicitErr) parts.push(explicitErr);
    if (stderrText && !parts.includes(stderrText)) parts.push(stderrText);
    const primaryBody = outText ?? collabOut ?? resStr;
    if (primaryBody && !parts.includes(primaryBody)) parts.push(primaryBody);
    const rawText =
        parts.length > 0 ? parts.join("\n") : failedStatus ? `Tool ${status}` : undefined;
    if (rawText === undefined) return { isError };
    const trunc = truncateOutputHeadTail(rawText, 16_000);
    return {
        output: trunc.text,
        isError,
        ...(trunc.truncated ? { truncated: true } : {}),
        ...(trunc.artifactPath ? { artifactPath: trunc.artifactPath } : {}),
    };
}

export function buildCodexInputBlocks(
    prompt: string,
    attachments?: readonly AttachmentRef[],
): Record<string, string>[] {
    const refs: string[] = [];
    const media: Record<string, string>[] = [];
    for (const att of attachments ?? []) {
        refs.push(`${att.name} (${att.mimeType})`);
        if (!att.mimeType.toLowerCase().startsWith("image/") || !att.url) continue;
        const url = att.url.trim();
        if (url.startsWith("file://")) {
            try {
                media.push({ type: "localImage", path: fileURLToPath(url) });
                continue;
            } catch {
                // fall through
            }
        } else if (url.startsWith("/")) {
            media.push({ type: "localImage", path: url });
            continue;
        }
        media.push({ type: "image", url });
    }
    const text =
        refs.length > 0
            ? prompt
                ? `${prompt}\n\n[Attachments: ${refs.join("; ")}]`
                : `[Attachments: ${refs.join("; ")}]`
            : prompt;
    return [{ type: "text", text }, ...media];
}

export function parseRequestUserInputQuestions(payload: Record<string, unknown>): QuestionPrompt[] {
    return (Array.isArray(payload.questions) ? payload.questions : [])
        .filter(isRecord)
        .map((q, idx): QuestionPrompt => {
            const header = asString(q.header);
            const options = (Array.isArray(q.options) ? q.options : [])
                .map((o): QuestionOption | undefined => {
                    if (typeof o === "string") return { label: o, value: o };
                    if (!isRecord(o)) return undefined;
                    const label = pickString(o, "label", "title", "value");
                    if (!label) return undefined;
                    const desc = asString(o.description);
                    return {
                        label,
                        value: pickString(o, "value", "id") ?? label,
                        ...(desc ? { description: desc } : {}),
                    };
                })
                .filter((o): o is QuestionOption => o !== undefined);
            return {
                id: asString(q.id) ?? `question_${idx + 1}`,
                ...(header ? { header } : {}),
                question: asString(q.question) ?? header ?? "Please provide input",
                ...(options.length > 0 ? { options } : {}),
                multiSelect: q.multiSelect === true || q.multi_select === true,
                allowFreeText:
                    asBoolean(q.isOther) ?? asBoolean(q.is_other) ?? options.length === 0,
            };
        });
}

export function parseCodexThreadToItems(
    raw: unknown,
    childId: string,
    limit = 80,
): {
    readonly items: StepItem[];
    readonly status: "idle" | "running" | "failed";
    readonly activeTool?: string;
    readonly activeTurnId?: string;
} {
    const rec = isRecord(raw) ? raw : undefined;
    const th = (isRecord(rec?.thread) ? rec.thread : rec) ?? {};
    const maxItems = Math.min(Math.max(1, Math.floor(limit)), 400);
    const items: StepItem[] = [];
    let status: "idle" | "running" | "failed" = "idle";
    let activeTool: string | undefined;
    let activeTurnId: string | undefined;
    let seq = 0;
    let lastTs = asString(th.createdAt ?? th.created_at) ?? new Date().toISOString();

    const push = (turnId: string, createdAt: string, fields: Record<string, unknown>) => {
        items.push({ threadId: childId, turnId, seq: ++seq, createdAt, ...fields } as StepItem);
        if (items.length > maxItems) items.shift();
    };

    const turns = Array.isArray(th.turns) ? th.turns : [];
    for (let ti = 0; ti < turns.length; ti += 1) {
        const turn = isRecord(turns[ti]) ? (turns[ti] as Record<string, unknown>) : undefined;
        if (!turn) continue;
        const turnId = asString(turn.id) ?? asString(turn.turnId) ?? `turn-${ti + 1}`;
        const tSt = asString(turn.status)?.toLowerCase() ?? "";
        if (!tSt || /^(?:running|in_?progress|started)$/u.test(tSt)) {
            status = "running";
            activeTurnId = turnId;
        } else {
            status = tSt === "failed" || tSt === "errored" ? "failed" : "idle";
            activeTurnId = undefined;
        }
        lastTs = pickString(turn, "startedAt", "started_at", "createdAt", "created_at") ?? lastTs;

        for (const rawItem of Array.isArray(turn.items) ? turn.items : []) {
            if (!isRecord(rawItem)) continue;
            const itType = asString(rawItem.type) ?? "";
            const id = asString(rawItem.id) ?? `cx-${seq + 1}`;
            const itemTs = (lastTs =
                pickString(rawItem, "createdAt", "created_at", "timestamp", "startedAt") ?? lastTs);

            if (itType === "userMessage" || itType === "user_message") {
                const txt = (
                    asString(rawItem.text) ??
                    (Array.isArray(rawItem.content)
                        ? rawItem.content
                              .map((c) => (isRecord(c) && typeof c.text === "string" ? c.text : ""))
                              .join("")
                        : "")
                ).trim();
                if (txt) push(turnId, itemTs, { id, kind: "user_message", text: txt });
            } else if (itType === "agentMessage" || itType === "agent_message") {
                const txt = asString(rawItem.text)?.trim();
                if (txt) {
                    activeTool = undefined;
                    push(turnId, itemTs, { id, kind: "assistant_message", text: txt });
                }
            } else if (itType === "reasoning") {
                const txt = (
                    asString(rawItem.text) ??
                    (Array.isArray(rawItem.summary) ? rawItem.summary.join("\n") : "")
                ).trim();
                if (txt) push(turnId, itemTs, { id, kind: "reasoning", text: txt });
            } else {
                const info = extractToolInfoFromItem(rawItem);
                if (!info) continue;
                const out = extractItemOutput(rawItem);
                const iSt = asString(rawItem.status)?.toLowerCase() ?? "";
                const callStatus =
                    out.isError || iSt === "failed" || iSt === "declined"
                        ? "failed"
                        : /^(?:running|in_?progress)$/u.test(iSt)
                          ? "running"
                          : "completed";
                if (callStatus === "running") activeTool = info.toolName;
                else if (activeTool === info.toolName) activeTool = undefined;
                push(turnId, itemTs, {
                    id: info.callId,
                    kind: "tool_call",
                    callId: info.callId,
                    toolName: info.toolName,
                    input: info.input,
                    status: callStatus,
                });
                if (callStatus !== "running" && (out.output !== undefined || out.isError)) {
                    push(turnId, itemTs, {
                        id: `${info.callId}:res`,
                        kind: "tool_result",
                        callId: info.callId,
                        toolName: info.toolName,
                        ...(out.output !== undefined ? { output: out.output } : {}),
                        ...(out.isError ? { isError: true } : {}),
                        ...(out.truncated ? { truncated: true } : {}),
                        ...(out.artifactPath ? { artifactPath: out.artifactPath } : {}),
                    });
                }
            }
        }
    }
    return {
        items,
        status,
        ...(activeTool ? { activeTool } : {}),
        ...(activeTurnId ? { activeTurnId } : {}),
    };
}
