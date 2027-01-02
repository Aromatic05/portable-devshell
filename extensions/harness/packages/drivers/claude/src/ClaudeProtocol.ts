import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
    ApprovalProfile,
    AttachmentRef,
    DriverModelInfo,
    DriverQuotaSnapshot,
    DriverQuotaWindow,
    ExecutionMode,
    JsonValue,
    PlanStep,
    QuestionOption,
    QuestionPrompt,
    ReasoningEffort,
    TokenUsage,
} from "@portable-devshell/harness-contracts";
import {
    asNumber,
    asString,
    isRecord,
    attachLineSplitter,
    killProcessGroup,
    loadImageBase64,
    type ManagedProcess,
    normalizePlanSteps,
    pickNumber,
    pickString,
    spawnProcessGroup,
    toJsonValue,
} from "@portable-devshell/harness-driver-core";

export const BASE_STREAM_ARGS = [
    "--print",
    "--verbose",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
] as const;

export const PROBE_ARGS = [
    ...BASE_STREAM_ARGS,
    "--settings",
    '{"disableAllHooks":true}',
    "--mcp-config",
    '{"mcpServers":{}}',
] as const;

export const CLAUDE_STRICT_TOOLS = [
    "AskUserQuestion",
    "TodoWrite",
    "Skill",
    "ToolSearch",
    "WebSearch",
    "WebFetch",
] as const;

export const CLAUDE_STRICT_DISALLOWED = new Set([
    "Bash",
    "Edit",
    "Write",
    "Read",
    "MultiEdit",
    "NotebookEdit",
    "Glob",
    "Grep",
    "Agent",
    "Task",
]);

export const CLAUDE_REASONING_LEVELS: readonly ReasoningEffort[] = [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];

const VALID_EFFORTS = new Set<ReasoningEffort>(CLAUDE_REASONING_LEVELS);
const CACHE_READ_KEYS = [
    "cache_read_input_tokens",
    "cacheReadInputTokens",
    "cached_tokens",
    "cachedTokens",
] as const;
export const PARENT_TOOL_KEYS = [
    "parent_tool_use_id",
    "parentToolUseId",
    "parentToolUseID",
] as const;
const FAILED_TASK_STATUS_RE = /^(?:failed|error|errored|killed|cancelled|canceled|stopped)$/iu;
const TASK_NOTIFICATION_XML_RE = /<task-notification\b[^>]*>([\s\S]*?)<\/task-notification>/giu;

export interface ClaudeImageBlock {
    readonly mediaType: string;
    readonly data: string;
}

export interface ClaudeToolUseBlock {
    readonly kind: "tool_use";
    readonly id: string;
    readonly name: string;
    readonly input: JsonValue;
}

export type ClaudeAssistantBlock =
    | ClaudeToolUseBlock
    | { readonly kind: "text"; readonly text: string }
    | { readonly kind: "thinking"; readonly thinking: string };

export interface ClaudeControlRequest {
    readonly kind: "control_request";
    readonly requestId: string;
    readonly subtype: string;
    readonly toolName: string;
    readonly summary: string;
    readonly input: JsonValue;
    readonly permissionSuggestions?: readonly JsonValue[];
}

export type ParsedClaudeEvent =
    | { readonly kind: "init"; readonly sessionId?: string; readonly model?: string }
    | {
          readonly kind: "stream_delta";
          readonly deltaType: "text" | "thinking";
          readonly delta: string;
      }
    | {
          readonly kind: "stream_usage";
          readonly phase: "message_start" | "message_delta";
          readonly usage: TokenUsage;
          readonly hasInputTokens: boolean;
      }
    | { readonly kind: "assistant"; readonly blocks: readonly ClaudeAssistantBlock[] }
    | {
          readonly kind: "user";
          readonly toolResults: readonly {
              readonly toolUseId: string;
              readonly content: string;
              readonly isError: boolean;
          }[];
      }
    | {
          readonly kind: "result";
          readonly sessionId?: string;
          readonly isError: boolean;
          readonly resultText?: string;
          readonly errorMessage?: string;
          readonly usage?: TokenUsage;
          readonly contextWindow?: number;
      }
    | ClaudeControlRequest
    | {
          readonly kind: "control_response";
          readonly requestId: string;
          readonly subtype: "success" | "error";
          readonly response?: Record<string, unknown>;
          readonly error?: string;
      };

export function hasClaudeManagedMcpConfig(
    platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
    const path =
        platform === "darwin"
            ? "/Library/Application Support/ClaudeCode/managed-mcp.json"
            : platform === "win32"
              ? "C:\\Program Files\\ClaudeCode\\managed-mcp.json"
              : "/etc/claude-code/managed-mcp.json";
    return access(path).then(
        () => true,
        () => false,
    );
}

export async function createTempMcpConfig(
    mcpBridgeUrl: string,
    mcpToken?: string,
): Promise<{ readonly dirPath: string; readonly filePath: string }> {
    const dirPath = await mkdtemp(join(tmpdir(), "devshell-claude-mcp-"));
    const filePath = join(dirPath, "mcp-config.json");
    const headers: Record<string, string> = mcpToken ? { Authorization: `Bearer ${mcpToken}` } : {};
    const cfg = {
        mcpServers: { "devshell-harness": { type: "http", url: mcpBridgeUrl, headers } },
    };
    try {
        await writeFile(filePath, JSON.stringify(cfg, null, 2), { encoding: "utf8", mode: 0o600 });
        return { dirPath, filePath };
    } catch (err) {
        await rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
        throw err;
    }
}

export function mapPermissionMode(
    profile: ApprovalProfile,
    executionMode: ExecutionMode,
): string | undefined {
    if (profile === "plan") return "plan";
    if (
        profile === "workspace-auto" ||
        (profile === "auto" && executionMode === "devshell-strict")
    ) {
        return "acceptEdits";
    }
    return profile === "auto" ? "bypassPermissions" : undefined;
}

export function buildProbeEnv(
    base: Record<string, string | undefined>,
): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = { ...base };
    env.FORCE_CODE_TERMINAL = undefined;
    return Object.assign(env, {
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
        CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
        CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
    });
}

export function formatClaudeUserMessage(
    text: string,
    images?: readonly ClaudeImageBlock[],
): string {
    const content = images?.length
        ? [
              ...(text ? [{ type: "text", text }] : []),
              ...images.map((img) => ({
                  type: "image",
                  source: { type: "base64", media_type: img.mediaType, data: img.data },
              })),
          ]
        : text;
    return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

export const formatClaudeControlRequest = (
    requestId: string,
    request: Record<string, unknown>,
): string => `${JSON.stringify({ type: "control_request", request_id: requestId, request })}\n`;

export function formatClaudeControlResponse(
    requestId: string,
    decision: "allow" | "deny" | "allow_session" | "allow_project",
    input: JsonValue,
    permissionSuggestions?: readonly JsonValue[],
    denyMessage?: string,
): string {
    const sessionScoped = decision === "allow_session" || decision === "allow_project";
    const response: Record<string, unknown> =
        decision === "deny"
            ? { behavior: "deny", message: denyMessage ?? "Denied by approval policy" }
            : {
                  behavior: "allow",
                  updatedInput: isRecord(input) ? input : {},
                  ...(sessionScoped && permissionSuggestions?.length
                      ? { updatedPermissions: permissionSuggestions }
                      : {}),
              };
    return `${JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response },
    })}\n`;
}

export function prepareUserPayload(
    prompt: string,
    attachments?: readonly AttachmentRef[],
): { readonly text: string; readonly images: readonly ClaudeImageBlock[] } {
    if (!attachments?.length) return { text: prompt, images: [] };
    const images: ClaudeImageBlock[] = [];
    const refs: string[] = [];
    for (const att of attachments) {
        refs.push(`${att.name} (${att.mimeType})`);
        if (att.mimeType.toLowerCase().startsWith("image/") && att.url) {
            const img = loadImageBase64(att.url, att.mimeType);
            if (img) images.push({ mediaType: img.mimeType, data: img.base64 });
        }
    }
    const refLine = `[Attachments: ${refs.join("; ")}]`;
    return { text: prompt ? `${prompt}\n\n${refLine}` : refLine, images };
}

export function extractTextContent(content: unknown): string {
    if (typeof content === "string") return content;
    if (content == null) return "";
    if (!Array.isArray(content)) return JSON.stringify(toJsonValue(content) ?? null);
    return content
        .flatMap((x) =>
            typeof x === "string"
                ? [x]
                : isRecord(x)
                  ? [
                        typeof x.text === "string"
                            ? x.text
                            : typeof x.content === "string"
                              ? x.content
                              : JSON.stringify(toJsonValue(x) ?? null),
                    ]
                  : [],
        )
        .join("\n");
}

function parseUsageRecord(raw: unknown): TokenUsage | undefined {
    if (!isRecord(raw)) return undefined;
    const base = pickNumber(raw, "input_tokens", "inputTokens");
    const out = pickNumber(raw, "output_tokens", "outputTokens");
    const read = pickNumber(raw, ...CACHE_READ_KEYS);
    const create = pickNumber(raw, "cache_creation_input_tokens", "cacheCreationInputTokens");
    if (base === undefined && out === undefined && read === undefined && create === undefined) {
        return undefined;
    }
    return {
        inputTokens: (base ?? 0) + (read ?? 0) + (create ?? 0),
        outputTokens: out ?? 0,
        ...(read !== undefined ? { cachedTokens: read } : {}),
    };
}

function parseModelUsageContextWindow(raw: unknown, activeModel?: string): number | undefined {
    if (!isRecord(raw)) return undefined;
    const pickCw = (entry: unknown) => {
        const cw = isRecord(entry)
            ? pickNumber(entry, "contextWindow", "context_window")
            : undefined;
        return cw && cw > 0 ? Math.floor(cw) : undefined;
    };
    if (activeModel) {
        const direct = pickCw(raw[activeModel]);
        if (direct !== undefined) return direct;
    }
    for (const entry of Object.values(raw)) {
        const cw = pickCw(entry);
        if (cw !== undefined) return cw;
    }
    return undefined;
}

export function parseAssistantBlocks(
    content: unknown,
    fallbackPrefix?: string,
): ClaudeAssistantBlock[] {
    if (!Array.isArray(content)) return [];
    const blocks: ClaudeAssistantBlock[] = [];
    content.forEach((entry, idx) => {
        if (!isRecord(entry)) return;
        const bt = asString(entry.type);
        if (bt === "tool_use" && typeof entry.name === "string" && entry.name) {
            const id =
                (typeof entry.id === "string" && entry.id) ||
                (fallbackPrefix ? `${fallbackPrefix}:tc:${idx}` : "");
            if (id) {
                blocks.push({
                    kind: "tool_use",
                    id,
                    name: entry.name,
                    input: toJsonValue(entry.input) ?? {},
                });
            }
        } else if (bt === "text" && typeof entry.text === "string") {
            blocks.push({ kind: "text", text: entry.text });
        } else if (bt === "thinking" && typeof entry.thinking === "string") {
            blocks.push({ kind: "thinking", thinking: entry.thinking });
        }
    });
    return blocks;
}

export function parseClaudeStreamLine(
    line: string,
    activeModel?: string,
): ParsedClaudeEvent | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return null;
    let raw: unknown;
    try {
        raw = JSON.parse(trimmed);
    } catch {
        return null;
    }
    if (!isRecord(raw)) return null;
    const type = asString(raw.type);
    const subtype = asString(raw.subtype);
    const content = (isRecord(raw.message) ? raw.message : raw).content;

    if (
        pickString(raw, ...PARENT_TOOL_KEYS) &&
        (type === "stream_event" || type === "assistant" || type === "user")
    ) {
        return null;
    }

    if (type === "system" && subtype === "init") {
        return { kind: "init", sessionId: asString(raw.session_id), model: asString(raw.model) };
    }

    if (type === "stream_event" && isRecord(raw.event)) {
        const ev = raw.event;
        const evType = asString(ev.type);
        if (evType === "content_block_delta" && isRecord(ev.delta)) {
            const dt = asString(ev.delta.type);
            if (dt === "text_delta" && typeof ev.delta.text === "string") {
                return { kind: "stream_delta", deltaType: "text", delta: ev.delta.text };
            }
            if (dt === "thinking_delta" && typeof ev.delta.thinking === "string") {
                return { kind: "stream_delta", deltaType: "thinking", delta: ev.delta.thinking };
            }
        }
        if (evType === "message_start" || evType === "message_delta") {
            const ru =
                evType === "message_start" && isRecord(ev.message)
                    ? (ev.message.usage ?? ev.usage)
                    : ev.usage;
            const usage = parseUsageRecord(ru);
            if (usage && isRecord(ru)) {
                const hasInput =
                    pickNumber(
                        ru,
                        "input_tokens",
                        "inputTokens",
                        ...CACHE_READ_KEYS,
                        "cache_creation_input_tokens",
                    ) !== undefined;
                return { kind: "stream_usage", phase: evType, usage, hasInputTokens: hasInput };
            }
        }
        return null;
    }

    if (type === "assistant") {
        const blocks = parseAssistantBlocks(content);
        return blocks.length > 0 ? { kind: "assistant", blocks } : null;
    }

    if (type === "user" && Array.isArray(content)) {
        const toolResults = content.flatMap((item) => {
            const toolUseId =
                isRecord(item) && item.type === "tool_result"
                    ? asString(item.tool_use_id)
                    : undefined;
            return isRecord(item) && toolUseId
                ? [
                      {
                          toolUseId,
                          content: extractTextContent(item.content),
                          isError: item.is_error === true,
                      },
                  ]
                : [];
        });
        return toolResults.length > 0 ? { kind: "user", toolResults } : null;
    }

    if (type === "result") {
        const isError = raw.is_error === true || Boolean(subtype?.startsWith("error"));
        const resultText = typeof raw.result === "string" ? raw.result : undefined;
        const errs = Array.isArray(raw.errors)
            ? raw.errors.filter((e): e is string => typeof e === "string").join("; ")
            : undefined;
        return {
            kind: "result",
            sessionId: asString(raw.session_id),
            isError,
            resultText,
            errorMessage: isError
                ? (resultText ?? errs ?? subtype ?? "Claude turn failed")
                : undefined,
            usage: parseUsageRecord(raw.usage),
            contextWindow: parseModelUsageContextWindow(
                raw.modelUsage ?? raw.model_usage,
                activeModel,
            ),
        };
    }

    if (type === "control_request") {
        const requestId = pickString(raw, "request_id", "requestId");
        if (!requestId) return null;
        const req = isRecord(raw.request) ? raw.request : raw;
        const reqSub = asString(req.subtype) ?? "can_use_tool";
        const toolName = pickString(req, "tool_name", "toolName") ?? reqSub;
        const sugg =
            Array.isArray(req.permission_suggestions) && req.permission_suggestions.length > 0
                ? req.permission_suggestions.map((s) => toJsonValue(s) ?? null)
                : undefined;
        return {
            kind: "control_request",
            requestId,
            subtype: reqSub,
            toolName,
            summary:
                pickString(req, "description", "summary") ?? `Approve Claude tool "${toolName}"`,
            input: toJsonValue(req.input) ?? {},
            ...(sugg ? { permissionSuggestions: sugg } : {}),
        };
    }

    if (type === "control_response") {
        const resp = isRecord(raw.response) ? raw.response : undefined;
        const requestId = resp ? pickString(resp, "request_id", "requestId") : undefined;
        if (!resp || !requestId) return null;
        const rSub = resp.subtype === "error" ? "error" : "success";
        const errMsg =
            asString(resp.error) ??
            (isRecord(resp.error) ? asString(resp.error.message) : undefined);
        return {
            kind: "control_response",
            requestId,
            subtype: rSub,
            ...(isRecord(resp.response) ? { response: resp.response } : {}),
            ...(rSub === "error" ? { error: errMsg ?? "Control request failed" } : {}),
        };
    }

    return null;
}

export function extractAskUserQuestions(
    input: JsonValue,
    fallbackSummary: string,
): QuestionPrompt[] {
    const obj = isRecord(input) ? input : {};
    const rawArr = Array.isArray(obj.questions) ? obj.questions : [];
    const valid = rawArr.filter(
        (q): q is Record<string, unknown> => isRecord(q) && Boolean(asString(q.question)),
    );
    return (valid.length > 0 ? valid : [obj]).map((q, idx) => {
        const question = asString(q.question) ?? fallbackSummary;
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
            id: asString(q.id) ?? question ?? `q_${idx + 1}`,
            ...(header ? { header } : {}),
            question,
            ...(options.length > 0 ? { options } : {}),
            multiSelect: q.multiSelect === true || q.multi_select === true,
            allowFreeText: true,
        };
    });
}

export function inferClaudeContextWindow(modelId: string, desc?: string, label?: string): number {
    const text = `${modelId} ${label ?? ""} ${desc ?? ""}`;
    if (/\[\s*1m\s*\]|\b1m\b|1,000,000/iu.test(text)) return 1_000_000;
    if (/\b(?:262k|256k)\b|262,?144/iu.test(text)) return 262_144;
    return 200_000;
}

export function parseInitializeModels(payload: Record<string, unknown>): DriverModelInfo[] {
    const rawModels = Array.isArray(payload.models) ? payload.models.filter(isRecord) : [];
    const seen = new Set<string>();
    const out: DriverModelInfo[] = [];
    for (const e of rawModels) {
        const id = asString(e.value)?.trim();
        if (!id || id === "default" || seen.has(id)) continue;
        seen.add(id);
        const name = asString(e.displayName);
        const desc = asString(e.description);
        const levels = [
            ...new Set(
                (Array.isArray(e.supportedEffortLevels) ? e.supportedEffortLevels : [])
                    .map((l) => asString(l)?.toLowerCase() as ReasoningEffort | undefined)
                    .filter((eff): eff is ReasoningEffort =>
                        Boolean(eff && VALID_EFFORTS.has(eff)),
                    ),
            ),
        ];
        const cw = pickNumber(e, "contextWindow", "context_window");
        out.push({
            id,
            ...(name ? { name } : {}),
            contextWindow: cw && cw > 0 ? Math.floor(cw) : inferClaudeContextWindow(id, desc, name),
            supportsSearchTool: true,
            reasoningLevels: levels.length > 0 ? levels : CLAUDE_REASONING_LEVELS,
        });
    }
    return out;
}

export function isCustomAnthropicBaseUrl(baseUrl: string | undefined): boolean {
    const s = baseUrl?.trim();
    if (!s) return false;
    try {
        const host = new URL(s).hostname.toLowerCase();
        return host !== "api.anthropic.com" && !host.endsWith(".anthropic.com");
    } catch {
        return true;
    }
}

export function resolveClaudeAuthInfo(
    payload: Record<string, unknown>,
    baseUrl?: string,
): { readonly authenticated: boolean; readonly accountKey: string; readonly plan?: string } {
    const acct = isRecord(payload.account) ? payload.account : undefined;
    const custom = isCustomAnthropicBaseUrl(baseUrl);
    if (!acct) {
        return {
            authenticated: custom,
            accountKey: custom ? (baseUrl ?? "custom-api") : "unauthenticated",
        };
    }
    const email = asString(acct.email);
    const sub = asString(acct.subscriptionType);
    const apiProvider = asString(acct.apiProvider);
    const apiKeySource = asString(acct.apiKeySource);
    const tokenSource = asString(acct.tokenSource);
    const thirdParty = apiProvider !== undefined && apiProvider !== "firstParty";
    const hasKey = Boolean(apiKeySource) && apiKeySource !== "none";
    if (!custom && !thirdParty && tokenSource === "none" && !hasKey && !email && !sub) {
        return { authenticated: false, accountKey: "unauthenticated" };
    }
    return {
        authenticated: true,
        accountKey: email ?? (hasKey ? "api-key" : (apiProvider ?? "claude-default")),
        ...(sub ? { plan: sub } : {}),
    };
}

export function parseClaudeQuotaSnapshot(
    payload: Record<string, unknown>,
    driverInstanceId: string,
    auth: { readonly authenticated: boolean; readonly accountKey: string; readonly plan?: string },
    updatedAt = new Date().toISOString(),
): DriverQuotaSnapshot {
    if (!auth.authenticated) {
        return {
            driverInstanceId,
            accountKey: auth.accountKey,
            authenticated: false,
            windows: [],
            updatedAt,
        };
    }
    const rl = isRecord(payload.rate_limits) ? payload.rate_limits : undefined;
    const windows: DriverQuotaWindow[] = [];
    if (payload.rate_limits_available !== false && rl) {
        const pushWin = (label: string, rawPct: unknown, resetsAt: unknown) => {
            const pct = asNumber(rawPct);
            if (pct === undefined) return;
            const normPct = pct <= 1 && pct > 0 ? pct * 100 : pct;
            const resetStr = asString(resetsAt);
            windows.push({
                label,
                usedPct: Math.max(0, Math.min(100, Math.round(normPct * 10) / 10)),
                ...(resetStr ? { resetsAt: resetStr } : {}),
            });
        };
        if (isRecord(rl.five_hour))
            pushWin(
                "5-Hour Session",
                rl.five_hour.utilization,
                rl.five_hour.resets_at ?? rl.five_hour.resetsAt,
            );
        if (isRecord(rl.seven_day))
            pushWin(
                "7-Day Weekly",
                rl.seven_day.utilization,
                rl.seven_day.resets_at ?? rl.seven_day.resetsAt,
            );
        for (const e of Array.isArray(rl.model_scoped) ? rl.model_scoped : []) {
            const name = isRecord(e) ? asString(e.display_name) : undefined;
            if (isRecord(e) && name) pushWin(name, e.utilization, e.resets_at ?? e.resetsAt);
        }
        if (isRecord(rl.extra_usage) && rl.extra_usage.is_enabled === true) {
            const used = asNumber(rl.extra_usage.used_credits);
            const limit = asNumber(rl.extra_usage.monthly_limit);
            pushWin(
                "Monthly Spend",
                used !== undefined && limit && limit > 0
                    ? (used / limit) * 100
                    : rl.extra_usage.utilization,
                undefined,
            );
        }
    }
    return {
        driverInstanceId,
        accountKey: auth.accountKey,
        authenticated: true,
        ...(auth.plan ? { plan: auth.plan } : {}),
        windows,
        updatedAt,
    };
}

export class ClaudePlanTracker {
    private steps: PlanStep[] = [];
    private nextSeq = 1;
    private readonly pendingCreates = new Map<string, string>();

    applyToolUse(block: ClaudeToolUseBlock): readonly PlanStep[] | undefined {
        const lower = block.name.toLowerCase();
        if (!isRecord(block.input)) return undefined;
        if (lower === "todowrite" || lower === "todo_write" || lower === "update_plan") {
            const parsed = normalizePlanSteps(
                block.input.todos ?? block.input.steps ?? block.input.plan,
            );
            if (parsed.length === 0) return undefined;
            this.steps = parsed;
            return [...this.steps];
        }
        if (lower === "taskcreate" || lower === "task_create") {
            const title = pickString(block.input, "subject", "title", "content", "description");
            if (!title) return undefined;
            const id = pickString(block.input, "id", "taskId", "task_id") ?? String(this.nextSeq++);
            this.pendingCreates.set(block.id, id);
            this.steps = [...this.steps, { id, title, status: "pending" }];
            return [...this.steps];
        }
        if (lower !== "taskupdate" && lower !== "task_update") return undefined;
        const rawId = pickString(block.input, "taskId", "task_id", "id");
        if (!rawId) return undefined;
        const norm = rawId.replace(/^#/u, "");
        const idx = this.steps.findIndex(
            (s) => s.id === rawId || s.id?.replace(/^#/u, "") === norm,
        );
        const st = asString(block.input.status)?.toLowerCase();
        if (st === "deleted" || st === "delete" || st === "removed") {
            if (idx < 0) return undefined;
            this.steps = this.steps.filter((_, i) => i !== idx);
            return [...this.steps];
        }
        const title =
            pickString(block.input, "subject", "title", "content") ??
            (idx >= 0 ? this.steps[idx]!.title : `Task ${norm}`);
        const normalized = normalizePlanSteps([
            {
                id: idx >= 0 ? this.steps[idx]!.id : norm,
                title,
                status: st ?? (idx >= 0 ? this.steps[idx]!.status : "pending"),
            },
        ])[0]!;
        this.steps =
            idx >= 0
                ? this.steps.map((s, i) => (i === idx ? normalized : s))
                : [...this.steps, normalized];
        return [...this.steps];
    }

    applyToolResult(
        toolUseId: string,
        output: string,
        isError: boolean,
    ): readonly PlanStep[] | undefined {
        const createdId = this.pendingCreates.get(toolUseId);
        this.pendingCreates.delete(toolUseId);
        if (!createdId || isError) return undefined;
        const match = /\bTask\s*#?([A-Za-z0-9_-]+)\b/iu.exec(output)?.[1];
        if (!match || match === createdId) return undefined;
        const idx = this.steps.findIndex((s) => s.id === createdId);
        if (idx < 0) return undefined;
        this.steps = this.steps.map((s, i) => (i === idx ? { ...s, id: match } : s));
        return [...this.steps];
    }
}

export function extractXmlTaskNotifications(text: string): Array<{
    readonly taskId?: string;
    readonly toolUseId?: string;
    readonly status?: string;
}> {
    if (!text.includes("<task-notification")) return [];
    const tag = (body: string, name: string) =>
        new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, "iu").exec(body)?.[1]?.trim() ||
        undefined;
    return [...text.matchAll(TASK_NOTIFICATION_XML_RE)].map((m) => ({
        taskId: tag(m[1] ?? "", "task-id"),
        toolUseId: tag(m[1] ?? "", "tool-use-id"),
        status: tag(m[1] ?? "", "status"),
    }));
}

export interface ClaudeProbeOptions<T> {
    readonly command: string;
    readonly env: Record<string, string | undefined>;
    readonly cwd?: string;
    readonly extraArgs?: readonly string[];
    readonly initRequestId: string;
    readonly model?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly fallback: T;
    readonly onTimeout?: () => T;
    readonly onEvent: (
        ev: ParsedClaudeEvent,
        ctx: { readonly child: ManagedProcess; readonly finish: (result: T) => void },
    ) => void;
}

export async function runClaudeProbe<T>(opts: ClaudeProbeOptions<T>): Promise<T> {
    const timeoutResult = () => (opts.onTimeout ? opts.onTimeout() : opts.fallback);
    if (opts.signal?.aborted) return timeoutResult();
    const managed = await hasClaudeManagedMcpConfig();
    const child = spawnProcessGroup({
        command: opts.command,
        args: [
            ...PROBE_ARGS,
            ...(opts.extraArgs ?? []),
            ...(managed ? [] : ["--strict-mcp-config"]),
        ],
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        env: buildProbeEnv(opts.env),
    });
    return new Promise<T>((resolve) => {
        let settled = false;
        const finish = (res: T) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            opts.signal?.removeEventListener("abort", onAbort);
            void killProcessGroup(child);
            resolve(res);
        };
        const onAbort = () => finish(timeoutResult());
        const timer = setTimeout(onAbort, opts.timeoutMs ?? 15_000);
        timer.unref?.();
        opts.signal?.addEventListener("abort", onAbort, { once: true });

        const splitter = attachLineSplitter(child.stdout, (line) => {
            if (settled) return;
            const ev = parseClaudeStreamLine(line, opts.model);
            if (ev) opts.onEvent(ev, { child, finish });
        });
        child.once("error", () => finish(opts.fallback));
        child.once("close", () => {
            splitter.flush();
            finish(opts.fallback);
        });
        try {
            child.stdin.write(
                formatClaudeControlRequest(opts.initRequestId, { subtype: "initialize" }),
            );
        } catch {
            finish(opts.fallback);
        }
    });
}

export const isFailedTaskStatus = (status?: string): boolean =>
    status !== undefined && FAILED_TASK_STATUS_RE.test(status.trim());
