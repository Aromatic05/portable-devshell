import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
    ApprovalProfile,
    AttachmentRef,
    DriverModelInfo,
    JsonObject,
    QuestionOption,
    QuestionPrompt,
    ReasoningEffort,
    TokenUsage,
} from "@portable-devshell/harness-contracts";

import {
    asString,
    isRecord,
    loadImageBase64,
    pickNumber,
    pickRecord,
    pickString,
    toJsonValue,
} from "./Helpers.js";

export const STDIO_SESSION_PROTOCOL_VERSION = 1;

const EFFORT_ORDER: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_SUFFIX_RE = /^(.+?)-(low|medium|high|xhigh|max)$/iu;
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

export interface SessionChoice {
    readonly id: string;
    readonly name?: string;
    readonly contextWindow?: number;
}

export interface SessionConfigOption {
    readonly id: string;
    readonly category?: string;
    readonly currentValue?: string;
    readonly options: readonly SessionChoice[];
}

export interface StdioSessionState {
    readonly availableModels: readonly SessionChoice[];
    readonly hasModelsField: boolean;
    readonly currentModeId?: string;
    readonly availableModes: readonly string[];
    readonly configOptions: readonly SessionConfigOption[];
}

export interface SessionPermOption {
    readonly optionId: string;
    readonly name?: string;
    readonly kind?: string;
}

export interface SessionToolIdentity {
    readonly toolName: string;
    readonly isBridge: boolean;
    readonly summary: string;
}

export interface ParsedSessionUsage {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cachedTokens?: number;
    readonly cachedWriteTokens?: number;
    readonly cachedExclusive?: boolean;
    readonly contextWindow?: number;
}

export const EMPTY_STDIO_SESSION_STATE: StdioSessionState = {
    availableModels: [],
    hasModelsField: false,
    availableModes: [],
    configOptions: [],
};

export const CANCEL_PERM_OUTCOME = { outcome: { outcome: "cancelled" } } as const;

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

export const findSessionConfigOption = (
    options: readonly SessionConfigOption[],
    ...names: string[]
): SessionConfigOption | undefined =>
    options.find(
        (o) => (o.category !== undefined && names.includes(o.category)) || names.includes(o.id),
    );

export function resolveDefaultSessionMode(
    profile: ApprovalProfile,
    availableModes: readonly string[],
): string | undefined {
    if (availableModes.length === 0) return undefined;
    const candidates = PROFILE_MODE_CANDIDATES[profile];
    return (
        candidates.find((c) => availableModes.includes(c)) ??
        candidates
            .map((c) => availableModes.find((id) => id.toLowerCase() === c.toLowerCase()))
            .find(Boolean)
    );
}

function parseChoices(rawList: unknown, idKeys: readonly string[]): SessionChoice[] {
    if (!Array.isArray(rawList)) return [];
    const out: SessionChoice[] = [];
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

export function parseStdioSessionState(raw: unknown): StdioSessionState {
    if (!isRecord(raw)) return EMPTY_STDIO_SESSION_STATE;
    const mObj = pickRecord(raw, "models");
    const mdObj = pickRecord(raw, "modes");
    const rawOpts = raw.configOptions ?? raw.config_options;
    const configOptions: SessionConfigOption[] = [];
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

export function extractSessionText(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map(extractSessionText).filter(Boolean).join("\n");
    if (!isRecord(content)) return "";
    if (content.type === "text" && typeof content.text === "string") return content.text;
    if (isRecord(content.content)) return extractSessionText(content.content);
    return typeof content.text === "string"
        ? content.text
        : typeof content.output === "string"
          ? content.output
          : "";
}

export function formatSessionToolOutput(
    rawOutput: unknown,
    content: unknown,
    extraIds?: ReadonlySet<string>,
): string | undefined {
    const withIds = (base: string) => {
        if (!extraIds || extraIds.size === 0) return base;
        const miss = [...extraIds].filter((id) => !base.includes(id));
        return miss.length
            ? `${base}\n${miss.map((id) => `conversationId: ${id}`).join("\n")}`
            : base;
    };
    const text = extractSessionText(content);
    if (text) return withIds(text);
    if (rawOutput != null) {
        return withIds(
            typeof rawOutput === "string"
                ? rawOutput
                : JSON.stringify(toJsonValue(rawOutput) ?? null),
        );
    }
    return extraIds?.size
        ? [...extraIds].map((id) => `conversationId: ${id}`).join("\n")
        : undefined;
}

export function extractSessionToolIdentity(
    toolCall: Record<string, unknown>,
    mcpServerName = "devshell-harness",
    fallbackName = "tool_call",
): SessionToolIdentity {
    const title = asString(toolCall.title)?.trim();
    const kind = asString(toolCall.kind)?.trim();
    const rawIn = pickRecord(toolCall, "rawInput");
    const meta = pickRecord(toolCall, "_meta");
    const isShell =
        kind === "execute" ||
        typeof rawIn?.CommandLine === "string" ||
        typeof rawIn?.command === "string" ||
        typeof rawIn?.cmd === "string" ||
        typeof rawIn?.script === "string";

    const make = (toolName: string, fb: string, forcedBridge?: boolean): SessionToolIdentity => {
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
                    toolName.startsWith(`mcp_${mcpServerName}_`)));
        return { toolName, isBridge, summary };
    };

    const ccMeta = meta ? pickRecord(meta, "claudeCode") : undefined;
    const explicit =
        pickString(toolCall, "toolName", "name") ??
        (meta ? pickString(meta, "toolName", "tool_name") : undefined) ??
        asString(ccMeta?.toolName);

    const metaMcp = meta ? pickRecord(meta, "mcp") : undefined;
    const metaSrv = asString(metaMcp?.server);
    const metaTool = asString(metaMcp?.tool);
    if (metaSrv && metaTool) {
        return make(
            `mcp__${metaSrv}__${metaTool}`,
            title ?? `Call mcp__${metaSrv}__${metaTool}`,
            !isShell && metaSrv === mcpServerName,
        );
    }

    if (!explicit || explicit === "call_mcp_tool") {
        const rawSrv = asString(rawIn?.ServerName);
        const rawTool = asString(rawIn?.ToolName);
        if (rawSrv && rawTool && !isShell) {
            return make(
                `mcp__${rawSrv}__${rawTool}`,
                title ?? `Call mcp__${rawSrv}__${rawTool}`,
                rawSrv === mcpServerName,
            );
        }
    }

    if (explicit) {
        if (explicit.startsWith(`mcp_${mcpServerName}_`)) {
            const t = explicit.slice(`mcp_${mcpServerName}_`.length);
            if (t)
                return make(
                    `mcp__${mcpServerName}__${t}`,
                    title ?? `Approve mcp__${mcpServerName}__${t}`,
                    !isShell,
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
            return make(`mcp_${rest}`, title, false);
        }
    }

    const native = title ? /^(?:Run|Running)\s+([a-z][a-z0-9_]*)\??$/u.exec(title)?.[1] : undefined;
    if (native && title) return make(native, title, false);
    const toolName = title || kind || fallbackName;
    return make(toolName, title ?? `Approve ${toolName}`, false);
}

export function selectPermOutcome(
    decision: "allow" | "deny" | "allow_session" | "allow_project",
    opts: readonly SessionPermOption[],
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
            : (pick(["reject_once", "reject_always"]) ??
              opts.find((o) => o.kind?.startsWith("reject_")));
    return chosen
        ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
        : CANCEL_PERM_OUTCOME;
}

export function parseSessionUsage(
    raw: unknown,
    allowShorthand = false,
): ParsedSessionUsage | undefined {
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
    const cachedRead = pickInt([
        "cachedReadTokens",
        "cached_read_tokens",
        "cacheReadInputTokens",
        "cache_read_input_tokens",
    ]);
    const cachedTokens =
        cachedRead ??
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
        ...(cachedRead !== undefined || cachedWriteTokens !== undefined
            ? { cachedExclusive: true }
            : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
}

export function normalizeSessionUsage(u: ParsedSessionUsage, fallbackIn = 0): TokenUsage {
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

const MAX_INLINE_TEXT_ATT_BYTES = 64 * 1024;
const BINARY_MIME_RE =
    /^(?:image|audio|video)\/|^application\/(?:pdf|zip|gzip|x-tar|x-7z|octet-stream)/iu;
const TEXT_MIME_RE =
    /^(?:text\/|application\/(?:json|xml|javascript|typescript|x-yaml|yaml|toml|x-sh|sql))/iu;
const TEXT_EXT_RE =
    /\.(?:txt|log|md|markdown|json|ya?ml|toml|ini|conf|cfg|env|csv|tsv|xml|html?|css|scss|js|jsx|mjs|cjs|ts|tsx|py|rs|go|java|c|cpp|h|hpp|sh|bash|zsh|sql|diff|patch)$/iu;

function loadTextAttachment(urlOrPath: string, name: string, mimeType: string): string | undefined {
    const mime = mimeType.trim().toLowerCase();
    if (BINARY_MIME_RE.test(mime) && mime !== "application/octet-stream") return undefined;
    if (!TEXT_MIME_RE.test(mime) && !TEXT_EXT_RE.test(name)) return undefined;
    const raw = urlOrPath.trim();
    if (!raw || raw.startsWith("http://") || raw.startsWith("https://")) return undefined;
    let fd: number | undefined;
    try {
        const fsPath = raw.startsWith("file://") ? fileURLToPath(raw) : raw;
        const nofollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
        fd = openSync(fsPath, constants.O_RDONLY | nofollow);
        const st = fstatSync(fd);
        if (!st.isFile() || st.size === 0) return undefined;
        const toRead = Math.min(st.size, MAX_INLINE_TEXT_ATT_BYTES);
        const buf = Buffer.allocUnsafe(toRead);
        const bytesRead = readSync(fd, buf, 0, toRead, 0);
        if (bytesRead <= 0) return undefined;
        const slice = buf.subarray(0, bytesRead);
        // Reject binary payloads containing NUL bytes
        if (slice.subarray(0, Math.min(bytesRead, 4096)).includes(0)) return undefined;
        const body = slice.toString("utf8");
        return st.size > bytesRead ? `${body}\n...[truncated, total ${st.size} bytes]` : body;
    } catch {
        return undefined;
    } finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                // ignore
            }
        }
    }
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
        if (att.url) {
            const textBody = loadTextAttachment(att.url, att.name, att.mimeType);
            if (textBody !== undefined) {
                const safeName = att.name.replace(/["\r\n]/gu, "'");
                const safeMime = att.mimeType.replace(/["\r\n]/gu, "");
                blocks.push({
                    type: "text",
                    text: `<attachment name="${safeName}" mime="${safeMime}">\n${textBody}\n</attachment>`,
                });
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
    const schema = pickRecord(params, "requestedSchema", "requested_schema");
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
