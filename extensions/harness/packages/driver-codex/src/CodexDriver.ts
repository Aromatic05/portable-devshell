import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

import type {
    ApprovalDecision,
    ApprovalProfile,
    AttachmentRecord,
    DriverAuthStatus,
    DriverCapabilities,
    DriverInstanceConfig,
    DriverUsageLimits,
    JsonObject,
    JsonValue,
    ModelDescriptor,
    ReasoningEffort,
    SlashCommandDescriptor,
    TokenUsage,
    ToolCallSource,
    UsageQuotaWindow,
} from "@portable-devshell/harness-contracts";
import {
    asNumber,
    asString,
    defaultProcessSpawner,
    isApprovalAllowed,
    isRecord,
    isSessionScopeApproval,
    JsonRpcError,
    probeCliBinary,
    StdioJsonRpcClient,
    stripAmbientCredentials,
    terminateChildProcess,
    toJsonValue,
    type DriverHealthStatus,
    type DriverMcpInjection,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
    type ManagedChildProcess,
    type ProcessSpawner,
} from "@portable-devshell/harness-driver-core";

export const CODEX_MCP_TOKEN_ENV_VAR = "DEVSHELL_HARNESS_MCP_TOKEN";

export const CODEX_MODES: readonly ApprovalProfile[] = [
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
];

export const CODEX_REASONING_LEVELS: readonly ReasoningEffort[] = [
    "low",
    "medium",
    "high",
    "xhigh",
];

export const CODEX_DEFAULT_SLASH_COMMANDS: readonly SlashCommandDescriptor[] = [
    {
        name: "compact",
        description: "Compact conversation history to free context",
        source: "provider",
    },
    {
        name: "review",
        description: "Review changes in the current workspace",
        source: "provider",
    },
    {
        name: "plan",
        description: "Switch to planning mode before editing files",
        source: "provider",
    },
    {
        name: "init",
        description: "Initialize repository instructions (AGENTS.md)",
        source: "provider",
    },
];

export const CODEX_DEFAULT_MODEL_DESCRIPTORS: readonly ModelDescriptor[] = [
    {
        id: "gpt-5.4",
        label: "GPT-5.4",
        contextWindow: 400_000,
        reasoningLevels: CODEX_REASONING_LEVELS,
        defaultEffort: "medium",
        supportsVision: true,
    },
    {
        id: "gpt-5.3-codex",
        label: "GPT-5.3 Codex",
        contextWindow: 400_000,
        reasoningLevels: CODEX_REASONING_LEVELS,
        defaultEffort: "medium",
        supportsVision: true,
    },
    {
        id: "o3",
        label: "o3",
        contextWindow: 200_000,
        reasoningLevels: CODEX_REASONING_LEVELS,
        defaultEffort: "medium",
        supportsVision: true,
    },
];

export const CODEX_DRIVER_CAPABILITIES: DriverCapabilities = {
    streaming: true,
    thinking: true,
    resume: true,
    steer: false,
    followUp: true,
    fork: false,
    rollbackConversation: false,
    approvalInterception: true,
    mcpInjection: true,
    disableBuiltinTools: false,
    modelSelection: true,
    reasoningEffort: true,
    planMode: true,
    availableCommands: true,
    vision: true,
};

export interface CodexDriverOptions {
    spawner?: ProcessSpawner;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs?: number;
    rpcTimeoutMs?: number;
    refreshTimeoutMs?: number;
    abortGraceMs?: number;
}

interface ActiveCodexTurn {
    abort: () => Promise<void>;
}

function formatTomlKeySegment(segment: string): string {
    return /^[A-Za-z0-9_-]+$/u.test(segment) ? segment : JSON.stringify(segment);
}

export function mapApprovalDecisionToCodex(
    decision: ApprovalDecision,
): "accept" | "acceptForSession" | "decline" {
    if (!isApprovalAllowed(decision)) {
        return "decline";
    }
    return isSessionScopeApproval(decision) ? "acceptForSession" : "accept";
}

function parseTokenUsage(raw: unknown): TokenUsage | undefined {
    if (!isRecord(raw)) return undefined;
    const target = isRecord(raw.total)
        ? raw.total
        : isRecord(raw.tokenUsage)
          ? raw.tokenUsage
          : isRecord(raw.usage)
            ? raw.usage
            : raw;
    if (!isRecord(target)) return undefined;

    const inputTokens =
        asNumber(target.inputTokens) ??
        asNumber(target.input_tokens) ??
        asNumber(target.promptTokens) ??
        asNumber(target.prompt_tokens);
    const outputTokens =
        asNumber(target.outputTokens) ??
        asNumber(target.output_tokens) ??
        asNumber(target.completionTokens) ??
        asNumber(target.completion_tokens);

    if (inputTokens === undefined && outputTokens === undefined) return undefined;

    const cachedTokens =
        asNumber(target.cachedInputTokens) ??
        asNumber(target.cached_input_tokens) ??
        asNumber(target.cachedTokens) ??
        asNumber(target.cached_tokens);

    return {
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    };
}

function extractToolInfoFromItem(
    item: Record<string, unknown>,
    mcpBridge?: DriverMcpInjection,
): {
    callId: string;
    toolName: string;
    source: ToolCallSource;
    input: JsonValue;
} | null {
    const itemType = asString(item.type);
    const callId = asString(item.id) ?? asString(item.callId);
    if (!itemType || !callId) return null;

    if (itemType === "commandExecution" || itemType === "command_execution") {
        const command = item.command ?? item.parsedCmd;
        return {
            callId,
            toolName: "commandExecution",
            source: "builtin",
            input: toJsonValue({
                ...(command !== undefined ? { command } : {}),
                ...(item.cwd !== undefined ? { cwd: item.cwd } : {}),
            }),
        };
    }

    if (itemType === "fileChange" || itemType === "file_change") {
        return {
            callId,
            toolName: "fileChange",
            source: "builtin",
            input: toJsonValue(item.changes ?? item.files ?? {}),
        };
    }

    if (itemType === "mcpToolCall" || itemType === "mcp_tool_call") {
        const server = asString(item.server) ?? asString(item.serverName);
        const tool = asString(item.tool) ?? asString(item.name) ?? "mcp_tool";
        const source: ToolCallSource =
            mcpBridge && server === mcpBridge.serverName ? "bridge" : "mcp";
        return {
            callId,
            toolName: server ? `${server}.${tool}` : tool,
            source,
            input: item.arguments !== undefined ? toJsonValue(item.arguments) : {},
        };
    }

    if (itemType === "toolCall" || itemType === "tool_call") {
        const name = asString(item.name) ?? asString(item.tool) ?? "tool";
        return {
            callId,
            toolName: name,
            source: "builtin",
            input: item.input !== undefined ? toJsonValue(item.input) : {},
        };
    }

    return null;
}

function extractItemOutput(item: Record<string, unknown>): {
    output?: string;
    error?: string;
    durationMs?: number;
} {
    const status = asString(item.status);
    const durationMs = asNumber(item.durationMs) ?? asNumber(item.duration_ms);
    const errorValue = item.error;
    let errorText: string | undefined;

    if (typeof errorValue === "string") {
        errorText = errorValue;
    } else if (isRecord(errorValue)) {
        errorText = asString(errorValue.message) ?? JSON.stringify(toJsonValue(errorValue));
    } else if (status === "failed" || status === "declined" || status === "cancelled") {
        errorText = asString(item.stderr) ?? asString(item.aggregatedOutput) ?? `Tool ${status}`;
    }

    const rawOutput =
        asString(item.aggregatedOutput) ??
        asString(item.output) ??
        asString(item.stdout) ??
        (item.result !== undefined
            ? typeof item.result === "string"
                ? item.result
                : JSON.stringify(toJsonValue(item.result))
            : undefined);

    return {
        ...(rawOutput !== undefined && !errorText ? { output: rawOutput } : {}),
        ...(errorText !== undefined ? { error: errorText } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
    };
}

function isExecFallbackMode(args?: readonly string[]): boolean {
    if (!args || args.length === 0) return false;
    return args[0] === "exec";
}

function resolveRequestedSandbox(args?: readonly string[]): string | undefined {
    if (!args) return undefined;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === "--sandbox" || arg === "-s") {
            const next = args[i + 1];
            if (next) return next;
        } else if (arg.startsWith("--sandbox=")) {
            const val = arg.slice("--sandbox=".length);
            if (val) return val;
        } else if (arg.startsWith("-s=")) {
            const val = arg.slice("-s=".length);
            if (val) return val;
        } else if (arg === "-c" || arg === "--config") {
            const next = args[i + 1];
            if (next) {
                const match = /^sandbox_mode\s*=\s*"?([^"\s]+)"?$/u.exec(next.trim());
                if (match?.[1]) return match[1];
            }
        }
    }
    return undefined;
}

function hasConfigOverride(args: readonly string[] | undefined, key: string): boolean {
    if (!args) return false;
    const pattern = new RegExp(`^${key}\\s*=`, "u");
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === "-c" || arg === "--config") {
            const next = args[i + 1];
            if (next && pattern.test(next.trim())) {
                return true;
            }
        } else if (arg.startsWith("-c=")) {
            if (pattern.test(arg.slice("-c=".length).trim())) {
                return true;
            }
        } else if (arg.startsWith("--config=")) {
            if (pattern.test(arg.slice("--config=".length).trim())) {
                return true;
            }
        }
    }
    return false;
}

function mapApprovalProfileToCodexPolicy(profile: ApprovalProfile): {
    sandboxMode: "read-only" | "workspace-write";
    approvalPolicy: "untrusted" | "on-request" | "never";
} {
    switch (profile) {
        case "plan":
            return { sandboxMode: "read-only", approvalPolicy: "untrusted" };
        case "supervised":
            return { sandboxMode: "workspace-write", approvalPolicy: "untrusted" };
        case "workspace-auto":
            return { sandboxMode: "workspace-write", approvalPolicy: "on-request" };
        case "full-auto":
            return { sandboxMode: "workspace-write", approvalPolicy: "never" };
    }
}

function buildChildEnv(
    baseEnv: Readonly<Record<string, string | undefined>>,
    instance: DriverInstanceConfig,
): Record<string, string> {
    const env = stripAmbientCredentials(baseEnv, instance.envKeys);
    if (instance.extraEnv) {
        for (const [key, value] of Object.entries(instance.extraEnv)) {
            env[key] = value;
        }
    }
    return env;
}

const VALID_REASONING_EFFORTS: ReadonlySet<ReasoningEffort> = new Set([
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
]);

function normalizeReasoningEffort(value: unknown): ReasoningEffort | undefined {
    if (typeof value !== "string") return undefined;
    const lower = value.trim().toLowerCase() as ReasoningEffort;
    return VALID_REASONING_EFFORTS.has(lower) ? lower : undefined;
}

function stripTomlComment(line: string): string {
    let inDouble = false;
    let inSingle = false;
    let escaped = false;
    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (inDouble && ch === "\\") {
            escaped = true;
            continue;
        }
        if (!inSingle && ch === '"') {
            inDouble = !inDouble;
            continue;
        }
        if (!inDouble && ch === "'") {
            inSingle = !inSingle;
            continue;
        }
        if (!inDouble && !inSingle && ch === "#") {
            return line.slice(0, i);
        }
    }
    return line;
}

function parseTomlHeaderPath(headerContent: string): string[] {
    const segments: string[] = [];
    let current = "";
    let inDouble = false;
    let inSingle = false;
    let escaped = false;

    const pushCurrent = (): void => {
        const trimmed = current.trim();
        if (trimmed.length > 0) {
            segments.push(trimmed);
        }
        current = "";
    };

    for (let i = 0; i < headerContent.length; i += 1) {
        const ch = headerContent[i];
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (inDouble && ch === "\\") {
            escaped = true;
            continue;
        }
        if (!inSingle && ch === '"') {
            inDouble = !inDouble;
            continue;
        }
        if (!inDouble && ch === "'") {
            inSingle = !inSingle;
            continue;
        }
        if (!inDouble && !inSingle && ch === ".") {
            pushCurrent();
            continue;
        }
        current += ch;
    }
    pushCurrent();
    return segments;
}

function parseTomlStringValue(rawValue: string): string | undefined {
    const trimmed = rawValue.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
        try {
            const parsed: unknown = JSON.parse(trimmed);
            return typeof parsed === "string" ? parsed : undefined;
        } catch {
            return trimmed.slice(1, -1);
        }
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}

export interface ParsedCodexConfig {
    readonly model?: string;
    readonly modelProvider?: string;
    readonly modelCatalogJson?: string;
    readonly providerName?: string;
    readonly baseUrl?: string;
}

export function parseCodexConfigToml(content: string): ParsedCodexConfig {
    let model: string | undefined;
    let modelProvider: string | undefined;
    let modelCatalogJson: string | undefined;
    const providers = new Map<string, { name?: string; baseUrl?: string }>();

    let currentSection: string[] = [];

    for (const rawLine of content.split(/\r?\n/u)) {
        const cleaned = stripTomlComment(rawLine).trim();
        if (!cleaned) continue;

        if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
            if (cleaned.startsWith("[[") && cleaned.endsWith("]]")) {
                currentSection = parseTomlHeaderPath(cleaned.slice(2, -2).trim());
            } else {
                currentSection = parseTomlHeaderPath(cleaned.slice(1, -1).trim());
            }
            continue;
        }

        const eqIdx = cleaned.indexOf("=");
        if (eqIdx === -1) continue;
        const key = cleaned
            .slice(0, eqIdx)
            .trim()
            .replace(/^["']|["']$/gu, "");
        const value = parseTomlStringValue(cleaned.slice(eqIdx + 1));
        if (value === undefined) continue;

        if (currentSection.length === 0) {
            if (key === "model") {
                model = value;
            } else if (key === "model_provider") {
                modelProvider = value;
            } else if (key === "model_catalog_json") {
                modelCatalogJson = value;
            }
        } else if (currentSection.length === 2 && currentSection[0] === "model_providers") {
            const providerKey = currentSection[1];
            const entry = providers.get(providerKey) ?? {};
            if (key === "base_url") {
                entry.baseUrl = value;
            } else if (key === "name") {
                entry.name = value;
            }
            providers.set(providerKey, entry);
        }
    }

    const activeProvider = modelProvider ? providers.get(modelProvider) : undefined;
    return {
        ...(model ? { model } : {}),
        ...(modelProvider ? { modelProvider } : {}),
        ...(modelCatalogJson ? { modelCatalogJson } : {}),
        ...(activeProvider?.name ? { providerName: activeProvider.name } : {}),
        ...(activeProvider?.baseUrl ? { baseUrl: activeProvider.baseUrl } : {}),
    };
}

function resolveCodexHome(
    instance: DriverInstanceConfig,
    baseEnv: Readonly<Record<string, string | undefined>>,
): string {
    return instance.extraEnv?.CODEX_HOME ?? baseEnv.CODEX_HOME ?? join(homedir(), ".codex");
}

function expandConfigPath(filePath: string, codexHome: string): string {
    if (filePath.startsWith("~/")) {
        return join(homedir(), filePath.slice(2));
    }
    return isAbsolute(filePath) ? filePath : resolve(codexHome, filePath);
}

async function readCodexConfig(
    instance: DriverInstanceConfig,
    baseEnv: Readonly<Record<string, string | undefined>>,
): Promise<{ codexHome: string; config?: ParsedCodexConfig }> {
    const codexHome = resolveCodexHome(instance, baseEnv);
    const configPath = join(codexHome, "config.toml");
    try {
        const raw = await readFile(configPath, "utf8");
        return { codexHome, config: parseCodexConfigToml(raw) };
    } catch {
        return { codexHome };
    }
}

export function parseCodexModelCatalog(raw: unknown, defaultModelId?: string): ModelDescriptor[] {
    if (!isRecord(raw) || !Array.isArray(raw.models)) return [];
    const descriptors: ModelDescriptor[] = [];
    const seen = new Set<string>();

    for (const entry of raw.models) {
        if (!isRecord(entry)) continue;
        const id = (asString(entry.slug) ?? asString(entry.id))?.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);

        const label =
            (
                asString(entry.display_name) ??
                asString(entry.displayName) ??
                asString(entry.label) ??
                asString(entry.name)
            )?.trim() || undefined;
        const description = asString(entry.description)?.trim() || undefined;
        const contextWindow = asNumber(entry.context_window) ?? asNumber(entry.contextWindow);
        const defaultEffort = normalizeReasoningEffort(
            entry.default_reasoning_level ?? entry.defaultReasoningLevel,
        );

        const reasoningLevels: ReasoningEffort[] = [];
        const rawLevels = entry.supported_reasoning_levels ?? entry.supportedReasoningLevels;
        if (Array.isArray(rawLevels)) {
            for (const lvl of rawLevels) {
                const eff =
                    typeof lvl === "string"
                        ? normalizeReasoningEffort(lvl)
                        : isRecord(lvl)
                          ? normalizeReasoningEffort(lvl.effort)
                          : undefined;
                if (eff && !reasoningLevels.includes(eff)) {
                    reasoningLevels.push(eff);
                }
            }
        }

        const rawModalities = entry.input_modalities ?? entry.inputModalities;
        const supportsVision = Array.isArray(rawModalities)
            ? rawModalities.some((m) => typeof m === "string" && m.toLowerCase() === "image")
            : true;

        descriptors.push({
            id,
            ...(label ? { label } : {}),
            ...(description ? { description } : {}),
            ...(defaultModelId && id === defaultModelId ? { isDefault: true } : {}),
            ...(contextWindow !== undefined && contextWindow > 0
                ? { contextWindow: Math.floor(contextWindow) }
                : {}),
            reasoningLevels: reasoningLevels.length > 0 ? reasoningLevels : CODEX_REASONING_LEVELS,
            ...(defaultEffort ? { defaultEffort } : {}),
            supportsVision,
        });
    }

    return descriptors;
}

async function readCodexCatalogModels(
    codexHome: string,
    config?: ParsedCodexConfig,
): Promise<ModelDescriptor[]> {
    if (!config?.modelCatalogJson) return [];
    const catalogPath = expandConfigPath(config.modelCatalogJson, codexHome);
    try {
        const rawText = await readFile(catalogPath, "utf8");
        const parsed: unknown = JSON.parse(rawText);
        return parseCodexModelCatalog(parsed, config.model);
    } catch {
        return [];
    }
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

function parseSingleCodexRateWindow(
    raw: unknown,
    fallbackId: string,
    fallbackKind: UsageQuotaWindow["kind"],
    fallbackLabel: string,
): UsageQuotaWindow | undefined {
    if (!isRecord(raw)) return undefined;
    const rawUsed = asNumber(raw.usedPercent) ?? asNumber(raw.used_percent);
    const rawRemaining = asNumber(raw.remainingPercent) ?? asNumber(raw.remaining_percent);
    if (rawUsed === undefined && rawRemaining === undefined) return undefined;

    const usedPercent =
        rawUsed !== undefined
            ? Math.min(100, Math.max(0, Math.round(rawUsed * 10) / 10))
            : Math.min(100, Math.max(0, Math.round((100 - rawRemaining!) * 10) / 10));
    const remainingPercent =
        rawRemaining !== undefined
            ? Math.min(100, Math.max(0, Math.round(rawRemaining * 10) / 10))
            : Math.max(0, Math.round((100 - usedPercent) * 10) / 10);

    const windowDurationMins =
        asNumber(raw.windowDurationMins) ?? asNumber(raw.window_duration_mins);
    const resetsAt = normalizeResetTimestamp(raw.resetsAt ?? raw.resets_at);

    let kind: UsageQuotaWindow["kind"] = fallbackKind;
    let label = asString(raw.label)?.trim() || fallbackLabel;
    if (windowDurationMins !== undefined) {
        if (windowDurationMins <= 1_440) {
            kind = "session";
            if (!asString(raw.label)) {
                label =
                    windowDurationMins === 300
                        ? "5-Hour Session"
                        : `${Math.round(windowDurationMins / 60)}-Hour Session`;
            }
        } else if (windowDurationMins <= 10_080) {
            kind = "weekly";
            if (!asString(raw.label)) {
                label = "7-Day Weekly";
            }
        } else if (windowDurationMins <= 44_640) {
            kind = "monthly";
            if (!asString(raw.label)) {
                label = "Monthly";
            }
        }
    }

    return {
        id: asString(raw.id)?.trim() || fallbackId,
        kind,
        label,
        usedPercent,
        remainingPercent,
        ...(resetsAt ? { resetsAt } : {}),
        ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
    };
}

export function parseCodexRateLimits(
    raw: unknown,
    source: DriverUsageLimits["source"],
): DriverUsageLimits | undefined {
    if (!isRecord(raw)) return undefined;
    const container = isRecord(raw.rateLimits)
        ? raw.rateLimits
        : isRecord(raw.rate_limits)
          ? raw.rate_limits
          : raw;

    const windows: UsageQuotaWindow[] = [];
    const primary = parseSingleCodexRateWindow(
        container.primary,
        "primary",
        "session",
        "5-Hour Session",
    );
    if (primary) windows.push(primary);

    const secondary = parseSingleCodexRateWindow(
        container.secondary,
        "secondary",
        "weekly",
        "7-Day Weekly",
    );
    if (secondary) windows.push(secondary);

    const rawList = Array.isArray(container.windows)
        ? container.windows
        : Array.isArray(container.limits)
          ? container.limits
          : undefined;
    if (rawList) {
        for (let i = 0; i < rawList.length; i += 1) {
            const parsed = parseSingleCodexRateWindow(
                rawList[i],
                `window_${i}`,
                "other",
                `Limit ${i + 1}`,
            );
            if (parsed) windows.push(parsed);
        }
    }

    if (windows.length === 0) return undefined;

    const accountEmail =
        asString(container.email) ?? asString(raw.email) ?? asString(container.accountEmail);
    return {
        checkedAt: new Date().toISOString(),
        windows,
        source,
        ...(accountEmail ? { accountEmail } : {}),
    };
}

function formatAttachmentRef(attachment: AttachmentRecord): string {
    const details: string[] = [];
    if (attachment.mimeType) details.push(attachment.mimeType);
    if (attachment.path) {
        details.push(`path=${attachment.path}`);
    } else if (attachment.url) {
        details.push(`url=${attachment.url}`);
    }
    return details.length > 0 ? `${attachment.name} (${details.join(", ")})` : attachment.name;
}

function buildCodexTurnInput(
    inputText: string,
    attachments?: readonly AttachmentRecord[],
): JsonObject[] {
    if (!attachments || attachments.length === 0) {
        return [{ type: "text", text: inputText }];
    }

    const refs: string[] = [];
    const mediaInputs: JsonObject[] = [];

    for (const attachment of attachments) {
        refs.push(formatAttachmentRef(attachment));
        const isImage = attachment.mimeType.toLowerCase().startsWith("image/");
        if (!isImage) continue;

        if (attachment.path) {
            mediaInputs.push({ type: "localImage", path: attachment.path });
        } else if (attachment.previewDataUrl) {
            mediaInputs.push({ type: "image", url: attachment.previewDataUrl });
        } else if (attachment.url) {
            mediaInputs.push({ type: "image", url: attachment.url });
        }
    }

    const refLine = `[Attachments: ${refs.join("; ")}]`;
    const combinedText = inputText.length > 0 ? `${inputText}\n\n${refLine}` : refLine;
    return [{ type: "text", text: combinedText }, ...mediaInputs];
}

function buildCodexExecPrompt(
    inputText: string,
    attachments?: readonly AttachmentRecord[],
): string {
    if (!attachments || attachments.length === 0) {
        return inputText;
    }
    const refs = attachments.map((attachment) => formatAttachmentRef(attachment)).join("; ");
    const refLine = `[Attachments: ${refs}]`;
    return inputText.length > 0 ? `${inputText}\n\n${refLine}` : refLine;
}

function buildCodexModelDescriptors(
    configuredModels?: readonly string[],
    catalogModels?: readonly ModelDescriptor[],
    rpcModels?: readonly ModelDescriptor[],
): readonly ModelDescriptor[] {
    const descriptors: ModelDescriptor[] = [];
    const seen = new Set<string>();
    const catalogById = new Map<string, ModelDescriptor>();

    if (catalogModels) {
        for (const item of catalogModels) {
            catalogById.set(item.id, item);
        }
    }

    const append = (item: ModelDescriptor): void => {
        if (!item.id || seen.has(item.id)) return;
        seen.add(item.id);
        descriptors.push(item);
    };

    if (rpcModels && rpcModels.length > 0) {
        for (const rpcModel of rpcModels) {
            const enriched = catalogById.get(rpcModel.id);
            if (enriched) {
                append({
                    ...enriched,
                    ...rpcModel,
                    label: rpcModel.label ?? enriched.label,
                    contextWindow: rpcModel.contextWindow ?? enriched.contextWindow,
                    reasoningLevels: rpcModel.reasoningLevels ?? enriched.reasoningLevels,
                    defaultEffort: rpcModel.defaultEffort ?? enriched.defaultEffort,
                    supportsVision: rpcModel.supportsVision ?? enriched.supportsVision,
                });
            } else {
                append(rpcModel);
            }
        }
    }

    if (catalogModels && catalogModels.length > 0) {
        for (const item of catalogModels) {
            append(item);
        }
    }

    if (descriptors.length === 0) {
        for (const builtin of CODEX_DEFAULT_MODEL_DESCRIPTORS) {
            append(builtin);
        }
    }

    if (configuredModels) {
        for (const modelId of configuredModels) {
            const trimmed = modelId.trim();
            if (!trimmed || seen.has(trimmed)) continue;
            seen.add(trimmed);
            descriptors.push({
                id: trimmed,
                contextWindow: 200_000,
                reasoningLevels: CODEX_REASONING_LEVELS,
                supportsVision: true,
            });
        }
    }

    return descriptors;
}

function collectReasoningLevels(
    descriptors: readonly ModelDescriptor[],
): readonly ReasoningEffort[] {
    const order: readonly ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh", "max"];
    const found = new Set<ReasoningEffort>();
    for (const descriptor of descriptors) {
        if (!descriptor.reasoningLevels) continue;
        for (const level of descriptor.reasoningLevels) {
            found.add(level);
        }
    }
    if (found.size === 0) {
        return [...CODEX_REASONING_LEVELS];
    }
    return order.filter((level) => found.has(level));
}

function parseCodexRpcModelList(raw: unknown): ModelDescriptor[] {
    if (!isRecord(raw)) return [];
    const items = Array.isArray(raw.data) ? raw.data : Array.isArray(raw.models) ? raw.models : [];
    const descriptors: ModelDescriptor[] = [];
    const seen = new Set<string>();

    for (const entry of items) {
        if (typeof entry === "string") {
            const id = entry.trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            descriptors.push({
                id,
                reasoningLevels: CODEX_REASONING_LEVELS,
                supportsVision: true,
            });
            continue;
        }
        if (!isRecord(entry)) continue;
        const id = (asString(entry.model) ?? asString(entry.slug) ?? asString(entry.id))?.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);

        const label =
            (
                asString(entry.displayName) ??
                asString(entry.display_name) ??
                asString(entry.label) ??
                asString(entry.name)
            )?.trim() || undefined;
        const description = asString(entry.description)?.trim() || undefined;
        const contextWindow = asNumber(entry.contextWindow) ?? asNumber(entry.context_window);
        const defaultEffort = normalizeReasoningEffort(
            entry.defaultReasoningEffort ??
                entry.default_reasoning_level ??
                entry.defaultReasoningLevel,
        );

        const reasoningLevels: ReasoningEffort[] = [];
        const rawEfforts =
            entry.supportedReasoningEfforts ??
            entry.supported_reasoning_levels ??
            entry.reasoningLevels;
        if (Array.isArray(rawEfforts)) {
            for (const effEntry of rawEfforts) {
                const eff =
                    typeof effEntry === "string"
                        ? normalizeReasoningEffort(effEntry)
                        : isRecord(effEntry)
                          ? normalizeReasoningEffort(effEntry.reasoningEffort ?? effEntry.effort)
                          : undefined;
                if (eff && !reasoningLevels.includes(eff)) {
                    reasoningLevels.push(eff);
                }
            }
        }

        const rawModalities = entry.inputModalities ?? entry.input_modalities;
        const supportsVision = Array.isArray(rawModalities)
            ? rawModalities.some((m) => typeof m === "string" && m.toLowerCase() === "image")
            : undefined;

        descriptors.push({
            id,
            ...(label ? { label } : {}),
            ...(description ? { description } : {}),
            ...(contextWindow !== undefined && contextWindow > 0
                ? { contextWindow: Math.floor(contextWindow) }
                : {}),
            ...(reasoningLevels.length > 0 ? { reasoningLevels } : {}),
            ...(defaultEffort ? { defaultEffort } : {}),
            ...(supportsVision !== undefined ? { supportsVision } : {}),
        });
    }

    return descriptors;
}

function buildConfigArgs(instance: DriverInstanceConfig, context: DriverTurnContext): string[] {
    const configArgs: string[] = [];

    const approvalProfile: ApprovalProfile =
        context.approvalProfile ??
        context.thread.approvalProfile ??
        instance.defaultApprovalProfile ??
        "supervised";
    const { sandboxMode, approvalPolicy } = mapApprovalProfileToCodexPolicy(approvalProfile);

    if (
        resolveRequestedSandbox(instance.args) === undefined &&
        !hasConfigOverride(instance.args, "sandbox_mode")
    ) {
        configArgs.push("-c", `sandbox_mode=${JSON.stringify(sandboxMode)}`);
    }

    if (!hasConfigOverride(instance.args, "approval_policy")) {
        configArgs.push("-c", `approval_policy=${JSON.stringify(approvalPolicy)}`);
    }

    const reasoningEffort =
        context.reasoningEffort ??
        context.thread.reasoningEffort ??
        instance.defaultReasoningEffort;
    if (
        reasoningEffort &&
        reasoningEffort !== "none" &&
        !hasConfigOverride(instance.args, "model_reasoning_effort")
    ) {
        configArgs.push("-c", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
    }

    if (context.mcpBridge) {
        const serverKey = formatTomlKeySegment(context.mcpBridge.serverName);
        configArgs.push(
            "-c",
            `mcp_servers.${serverKey}.url=${JSON.stringify(context.mcpBridge.endpointUrl)}`,
            "-c",
            `mcp_servers.${serverKey}.bearer_token_env_var=${JSON.stringify(CODEX_MCP_TOKEN_ENV_VAR)}`,
        );

        if (context.mcpBridge.headers) {
            const extraEntries = Object.entries(context.mcpBridge.headers).filter(
                ([key]) => key.toLowerCase() !== "authorization",
            );
            for (const [headerName, headerValue] of extraEntries) {
                configArgs.push(
                    "-c",
                    `mcp_servers.${serverKey}.http_headers.${formatTomlKeySegment(headerName)}=${JSON.stringify(headerValue)}`,
                );
            }
        }
    }

    return configArgs;
}

export class CodexDriver implements EngineDriver {
    readonly kind = "codex" as const;
    readonly capabilities: DriverCapabilities = CODEX_DRIVER_CAPABILITIES;

    private readonly spawner: ProcessSpawner;
    private readonly baseEnv: Readonly<Record<string, string | undefined>>;
    private readonly probeTimeoutMs: number;
    private readonly rpcTimeoutMs: number;
    private readonly refreshTimeoutMs: number;
    private readonly abortGraceMs: number;
    private readonly activeTurns = new Map<string, ActiveCodexTurn>();

    constructor(options: CodexDriverOptions = {}) {
        this.spawner = options.spawner ?? defaultProcessSpawner;
        this.baseEnv = options.baseEnv ?? process.env;
        this.probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
        this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
        this.refreshTimeoutMs = options.refreshTimeoutMs ?? 10_000;
        this.abortGraceMs = options.abortGraceMs ?? 2_000;
    }

    async probe(instance: DriverInstanceConfig, signal?: AbortSignal): Promise<DriverHealthStatus> {
        const command = instance.command ?? "codex";
        const env = buildChildEnv(this.baseEnv, instance);
        const [health, configResult] = await Promise.all([
            probeCliBinary(this.spawner, command, env, {
                timeoutMs: this.probeTimeoutMs,
                signal,
                models: instance.models,
            }),
            readCodexConfig(instance, this.baseEnv),
        ]);

        const catalogModels = await readCodexCatalogModels(
            configResult.codexHome,
            configResult.config,
        );
        const modelDescriptors = buildCodexModelDescriptors(instance.models, catalogModels);
        const reasoningLevels = collectReasoningLevels(modelDescriptors);
        const config = configResult.config;

        const auth: DriverAuthStatus | undefined = health.available
            ? {
                  status: "authenticated",
                  label: config?.providerName || config?.modelProvider || "Codex",
                  ...(config?.baseUrl ? { endpoint: config.baseUrl } : {}),
              }
            : undefined;

        const models =
            catalogModels.length > 0
                ? modelDescriptors.map((descriptor) => descriptor.id)
                : health.models;

        return {
            ...health,
            installed: health.available,
            status: health.available ? "ready" : "error",
            ...(models ? { models } : {}),
            modelDescriptors,
            modes: [...CODEX_MODES],
            reasoningLevels,
            commands: [...CODEX_DEFAULT_SLASH_COMMANDS],
            ...(auth ? { auth } : {}),
        };
    }

    async refreshModels(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly ModelDescriptor[]> {
        const { codexHome, config } = await readCodexConfig(instance, this.baseEnv);
        const catalogModels = await readCodexCatalogModels(codexHome, config);

        if (signal?.aborted) {
            return buildCodexModelDescriptors(instance.models, catalogModels);
        }

        const rpcModels = await this.queryAppServerModels(instance, signal);
        return buildCodexModelDescriptors(instance.models, catalogModels, rpcModels);
    }

    async probeUsage(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<DriverUsageLimits> {
        const checkedAt = new Date().toISOString();
        const { config } = await readCodexConfig(instance, this.baseEnv);

        if (
            (config?.modelProvider && config.modelProvider !== "openai") ||
            Boolean(config?.baseUrl)
        ) {
            return {
                checkedAt,
                windows: [],
                source: "active_probe",
                unsupported: true,
                message: "Custom Codex provider does not report OpenAI subscription quota.",
            };
        }

        if (signal?.aborted) {
            return {
                checkedAt,
                windows: [],
                source: "active_probe",
                message: "Usage probe aborted",
            };
        }

        const response = await this.queryAppServerSingleRpc(
            instance,
            "account/rateLimits/read",
            {},
            signal,
        );
        const parsed = parseCodexRateLimits(response, "active_probe");
        if (parsed) {
            return parsed;
        }

        return {
            checkedAt,
            windows: [],
            source: "active_probe",
            unsupported: true,
            message: "Codex app-server did not return rate limit windows.",
        };
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        if (context.signal.aborted) {
            return { status: "aborted" };
        }

        if (
            context.thread.executionMode === "devshell-strict" ||
            context.capabilityBoundary?.executionMode === "devshell-strict"
        ) {
            return {
                status: "failed",
                error: 'Driver "codex" does not support disabling built-in tools required for "devshell-strict" mode',
            };
        }

        const command = instance.command ?? "codex";
        const env = buildChildEnv(this.baseEnv, instance);
        if (context.mcpBridge) {
            env[CODEX_MCP_TOKEN_ENV_VAR] = context.mcpBridge.bearerToken;
        }

        const cwd = context.thread.target.worktree?.path ?? context.thread.target.path;
        const configArgs = buildConfigArgs(instance, context);

        if (isExecFallbackMode(instance.args)) {
            return this.runExecTurn(command, instance, context, configArgs, env, cwd);
        }

        return this.runAppServerTurn(command, instance, context, configArgs, env, cwd);
    }

    async abort(threadId: string): Promise<void> {
        const active = this.activeTurns.get(threadId);
        if (!active) return;
        await active.abort();
    }

    async dispose(): Promise<void> {
        await Promise.all([...this.activeTurns.values()].map(async (active) => active.abort()));
    }

    private async runAppServerTurn(
        command: string,
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
        configArgs: readonly string[],
        env: Record<string, string>,
        cwd: string,
    ): Promise<DriverTurnResult> {
        const args: string[] = [...configArgs, "app-server", ...(instance.args ?? [])];
        context.emit({ type: "startup_phase", phase: "spawning_codex" });

        let child: ManagedChildProcess;
        try {
            child = this.spawner(command, args, {
                cwd: cwd || undefined,
                env,
                stdio: ["pipe", "pipe", "pipe"],
            });
        } catch (error) {
            return {
                status: "failed",
                error: error instanceof Error ? error.message : String(error),
            };
        }

        if (!child.stdin || !child.stdout) {
            terminateChildProcess(child, this.abortGraceMs);
            return {
                status: "failed",
                error: "Codex app-server stdio streams are unavailable",
            };
        }

        const rpc = new StdioJsonRpcClient(child.stdin, child.stdout, this.rpcTimeoutMs);
        const approvalController = new AbortController();
        const stderrDecoder = new StringDecoder("utf8");
        let stderrBuffer = "";
        let externalSessionId = context.thread.externalSessionId;
        let activeCodexTurnId: string | undefined;
        let assistantText = "";
        let tokenUsage: TokenUsage | undefined;
        let aborted = false;
        let interruptSentForTurnId: string | undefined;
        let interruptSentWithoutTurnId = false;
        let exited = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;

        const streamedItems = new Set<string>();
        const startedTools = new Set<string>();
        const toolStartTimes = new Map<string, number>();

        let resolveTurn!: (result: DriverTurnResult) => void;
        let turnSettled = false;
        const turnDone = new Promise<DriverTurnResult>((resolve) => {
            resolveTurn = (result) => {
                if (turnSettled) return;
                turnSettled = true;
                resolve(result);
            };
        });

        child.stderr?.on("data", (chunk: Buffer | string) => {
            if (stderrBuffer.length < 16_384) {
                stderrBuffer += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
            }
        });

        child.once("error", (error) => {
            exited = true;
            if (!approvalController.signal.aborted) {
                approvalController.abort();
            }
            rpc.close(error);
            resolveTurn({
                status: aborted ? "aborted" : "failed",
                error: aborted ? undefined : error.message,
                assistantText: assistantText || undefined,
                externalSessionId,
                tokenUsage,
            });
        });

        child.once("close", (code, signal) => {
            exited = true;
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = undefined;
            }
            if (!approvalController.signal.aborted) {
                approvalController.abort();
            }
            if (stderrBuffer.length < 16_384) {
                stderrBuffer += stderrDecoder.end();
            }
            const detail =
                stderrBuffer.trim() ||
                (signal
                    ? `Codex app-server terminated by signal ${signal}`
                    : `Codex app-server exited with code ${code ?? -1}`);
            rpc.close(new Error(detail));
            resolveTurn({
                status: aborted ? "aborted" : "failed",
                error: aborted ? undefined : detail,
                assistantText: assistantText || undefined,
                externalSessionId,
                tokenUsage,
            });
        });

        rpc.setNotificationHandler((method, params) => {
            const payload = isRecord(params) ? params : {};

            if (method === "item/agentMessage/delta") {
                const delta = asString(payload.delta) ?? asString(payload.text);
                if (delta) {
                    const itemId =
                        asString(payload.itemId) ??
                        asString(payload.id) ??
                        `${context.turnId}:assistant`;
                    streamedItems.add(itemId);
                    assistantText += delta;
                    context.emit({
                        type: "assistant_delta",
                        itemId,
                        delta,
                    });
                }
                return;
            }

            if (
                method === "item/reasoning/summaryTextDelta" ||
                method === "item/reasoning/textDelta"
            ) {
                const delta = asString(payload.delta) ?? asString(payload.text);
                if (delta) {
                    const itemId =
                        asString(payload.itemId) ??
                        asString(payload.id) ??
                        `${context.turnId}:thinking`;
                    context.emit({
                        type: "thinking_delta",
                        itemId,
                        delta,
                    });
                }
                return;
            }

            if (
                method === "item/commandExecution/outputDelta" ||
                method === "item/fileChange/outputDelta"
            ) {
                const callId = asString(payload.itemId) ?? asString(payload.callId);
                const chunk = asString(payload.delta) ?? asString(payload.chunk);
                if (callId && chunk) {
                    context.emit({
                        type: "tool_progress",
                        callId,
                        chunk,
                    });
                }
                return;
            }

            if (method === "item/started") {
                const item = isRecord(payload.item) ? payload.item : undefined;
                if (!item) return;
                const toolInfo = extractToolInfoFromItem(item, context.mcpBridge);
                if (toolInfo && !startedTools.has(toolInfo.callId)) {
                    startedTools.add(toolInfo.callId);
                    toolStartTimes.set(toolInfo.callId, Date.now());
                    context.emit({
                        type: "tool_start",
                        callId: toolInfo.callId,
                        toolName: toolInfo.toolName,
                        source: toolInfo.source,
                        input: toolInfo.input,
                    });
                }
                return;
            }

            if (method === "item/completed") {
                const item = isRecord(payload.item) ? payload.item : undefined;
                if (!item) return;
                const itemType = asString(item.type);

                if (itemType === "agentMessage" || itemType === "agent_message") {
                    const itemId = asString(item.id) ?? `${context.turnId}:assistant`;
                    const text = asString(item.text);
                    if (text && !streamedItems.has(itemId)) {
                        streamedItems.add(itemId);
                        assistantText += text;
                        context.emit({
                            type: "assistant_delta",
                            itemId,
                            delta: text,
                        });
                    }
                    return;
                }

                const toolInfo = extractToolInfoFromItem(item, context.mcpBridge);
                if (toolInfo) {
                    if (!startedTools.has(toolInfo.callId)) {
                        startedTools.add(toolInfo.callId);
                        context.emit({
                            type: "tool_start",
                            callId: toolInfo.callId,
                            toolName: toolInfo.toolName,
                            source: toolInfo.source,
                            input: toolInfo.input,
                        });
                    }
                    const startedAt = toolStartTimes.get(toolInfo.callId);
                    toolStartTimes.delete(toolInfo.callId);
                    const outcome = extractItemOutput(item);
                    const durationMs =
                        outcome.durationMs ??
                        (startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined);

                    context.emit({
                        type: "tool_end",
                        callId: toolInfo.callId,
                        ...(outcome.output !== undefined ? { output: outcome.output } : {}),
                        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
                        ...(durationMs !== undefined ? { durationMs } : {}),
                    });
                }
                return;
            }

            if (method === "account/rateLimits/updated") {
                const limits = parseCodexRateLimits(payload, "passive_stream");
                if (limits) {
                    context.emit({
                        type: "rate_limit_update",
                        limits,
                    });
                }
                return;
            }

            if (method === "thread/tokenUsage/updated" || method === "turn/tokenUsage") {
                const parsedUsage = parseTokenUsage(payload);
                if (parsedUsage) {
                    tokenUsage = parsedUsage;
                    context.emit({
                        type: "token_usage",
                        inputTokens: parsedUsage.inputTokens,
                        outputTokens: parsedUsage.outputTokens,
                        ...(parsedUsage.cachedTokens !== undefined
                            ? { cachedTokens: parsedUsage.cachedTokens }
                            : {}),
                    });
                }
                return;
            }

            if (method === "turn/completed") {
                const turnObj = isRecord(payload.turn) ? payload.turn : payload;
                const parsedUsage = parseTokenUsage(turnObj) ?? parseTokenUsage(payload);
                if (parsedUsage) {
                    tokenUsage = parsedUsage;
                    context.emit({
                        type: "token_usage",
                        inputTokens: parsedUsage.inputTokens,
                        outputTokens: parsedUsage.outputTokens,
                        ...(parsedUsage.cachedTokens !== undefined
                            ? { cachedTokens: parsedUsage.cachedTokens }
                            : {}),
                    });
                }

                const status = asString(turnObj.status) ?? "completed";
                if (status === "interrupted" || status === "cancelled" || aborted) {
                    resolveTurn({
                        status: "aborted",
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }

                if (status === "failed") {
                    const errObj = turnObj.error;
                    const errMessage = isRecord(errObj)
                        ? (asString(errObj.message) ?? "Codex turn failed")
                        : (asString(errObj) ?? "Codex turn failed");
                    resolveTurn({
                        status: "failed",
                        error: errMessage,
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }

                resolveTurn({
                    status: "completed",
                    assistantText: assistantText || undefined,
                    externalSessionId,
                    tokenUsage,
                });
            }
        });

        rpc.setRequestHandler(async (method, params) => {
            const payload = isRecord(params) ? params : {};

            if (
                method === "item/commandExecution/requestApproval" ||
                method === "item/fileChange/requestApproval" ||
                method.endsWith("/requestApproval")
            ) {
                if (aborted || exited || approvalController.signal.aborted) {
                    return { decision: "decline" };
                }

                const isCommand = method.includes("commandExecution");
                const isFile = method.includes("fileChange");
                const toolName = isCommand ? "commandExecution" : isFile ? "fileChange" : method;
                const summary =
                    asString(payload.reason) ??
                    (isCommand && asString(payload.command)
                        ? `Execute command: ${asString(payload.command)}`
                        : `Approve Codex ${toolName}`);

                let decision: ApprovalDecision = "deny";
                try {
                    decision = await context.requestApproval({
                        source: "driver",
                        toolName,
                        summary,
                        input: toJsonValue(payload),
                        signal: approvalController.signal,
                    });
                } catch {
                    decision = "deny";
                }

                return {
                    decision: mapApprovalDecisionToCodex(decision),
                };
            }

            throw new JsonRpcError(-32601, `Method not found: ${method}`);
        });

        const sendTurnInterrupt = async (): Promise<void> => {
            if (exited || turnSettled || !externalSessionId) {
                return;
            }
            if (activeCodexTurnId) {
                if (interruptSentForTurnId === activeCodexTurnId) {
                    return;
                }
                interruptSentForTurnId = activeCodexTurnId;
            } else {
                if (interruptSentWithoutTurnId) {
                    return;
                }
                interruptSentWithoutTurnId = true;
            }

            const interruptParams: Record<string, unknown> = {
                threadId: externalSessionId,
                ...(activeCodexTurnId ? { turnId: activeCodexTurnId } : {}),
            };
            try {
                await rpc.request(
                    "turn/interrupt",
                    interruptParams,
                    Math.min(this.abortGraceMs, 3_000),
                );
            } catch {
                // Fall through to signal termination if interrupt RPC fails.
            }
        };

        const performAbort = async (): Promise<void> => {
            const firstAbort = !aborted;
            aborted = true;
            if (!approvalController.signal.aborted) {
                approvalController.abort(context.signal.reason);
            }

            await sendTurnInterrupt();

            if (firstAbort && !exited && !turnSettled && !killTimer) {
                killTimer = setTimeout(() => {
                    if (!exited) {
                        terminateChildProcess(child, this.abortGraceMs);
                    }
                }, this.abortGraceMs);
                killTimer.unref?.();
            }
        };

        const activeTurn: ActiveCodexTurn = {
            abort: performAbort,
        };
        const threadId = context.thread.id;
        this.activeTurns.set(threadId, activeTurn);

        const onSignalAbort = (): void => {
            void performAbort();
        };
        context.signal.addEventListener("abort", onSignalAbort, { once: true });
        if (context.signal.aborted) {
            void performAbort();
        }

        try {
            context.emit({ type: "startup_phase", phase: "initializing_codex" });
            await rpc.request("initialize", {
                clientInfo: {
                    name: "portable-devshell-harness",
                    version: "0.1.0",
                },
            });
            rpc.notify("initialized", {});

            const model = context.thread.model ?? instance.model;
            const requestedSandbox = resolveRequestedSandbox(instance.args);
            const threadResponse = context.thread.externalSessionId
                ? await rpc.request("thread/resume", {
                      threadId: context.thread.externalSessionId,
                      ...(cwd ? { cwd } : {}),
                      ...(model ? { model } : {}),
                      ...(requestedSandbox ? { sandbox: requestedSandbox } : {}),
                  })
                : await rpc.request("thread/start", {
                      ...(cwd ? { cwd } : {}),
                      ...(model ? { model } : {}),
                      ...(requestedSandbox ? { sandbox: requestedSandbox } : {}),
                      ...(context.projectInstructions
                          ? { baseInstructions: context.projectInstructions }
                          : {}),
                  });

            const resolvedThreadId = this.extractThreadId(threadResponse) ?? externalSessionId;
            if (resolvedThreadId) {
                externalSessionId = resolvedThreadId;
                context.emit({
                    type: "external_session",
                    externalSessionId: resolvedThreadId,
                });
            }

            if (aborted) {
                return {
                    status: "aborted",
                    externalSessionId,
                };
            }

            const turnResponse = await rpc.request("turn/start", {
                threadId: externalSessionId,
                input: buildCodexTurnInput(context.inputText, context.attachments),
                ...(cwd ? { cwd } : {}),
                ...(model ? { model } : {}),
            });
            activeCodexTurnId = this.extractTurnId(turnResponse);

            if (aborted && !turnSettled) {
                await sendTurnInterrupt();
            }

            return await turnDone;
        } catch (error) {
            if (aborted || context.signal.aborted) {
                return {
                    status: "aborted",
                    assistantText: assistantText || undefined,
                    externalSessionId,
                    tokenUsage,
                };
            }
            return {
                status: "failed",
                error: error instanceof Error ? error.message : String(error),
                assistantText: assistantText || undefined,
                externalSessionId,
                tokenUsage,
            };
        } finally {
            context.signal.removeEventListener("abort", onSignalAbort);
            if (this.activeTurns.get(threadId) === activeTurn) {
                this.activeTurns.delete(threadId);
            }
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = undefined;
            }
            if (!approvalController.signal.aborted) {
                approvalController.abort();
            }
            rpc.close();
            if (!exited) {
                terminateChildProcess(child, this.abortGraceMs);
            }
        }
    }

    private runExecTurn(
        command: string,
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
        configArgs: readonly string[],
        env: Record<string, string>,
        cwd: string,
    ): Promise<DriverTurnResult> {
        const extraArgs = (instance.args ?? []).slice(1).filter((arg) => arg !== "--json");
        const model = context.thread.model ?? instance.model;
        const args: string[] = [
            ...configArgs,
            "exec",
            "--json",
            ...(model ? ["-m", model] : []),
            ...extraArgs,
            "--",
            buildCodexExecPrompt(context.inputText, context.attachments),
        ];

        context.emit({ type: "startup_phase", phase: "spawning_codex_exec" });

        return new Promise<DriverTurnResult>((resolve) => {
            let child: ManagedChildProcess;
            try {
                child = this.spawner(command, args, {
                    cwd: cwd || undefined,
                    env,
                    stdio: ["ignore", "pipe", "pipe"],
                });
            } catch (error) {
                resolve({
                    status: "failed",
                    error: error instanceof Error ? error.message : String(error),
                });
                return;
            }

            let stdoutBuffer = "";
            let stderrBuffer = "";
            const stdoutDecoder = new StringDecoder("utf8");
            const stderrDecoder = new StringDecoder("utf8");
            let externalSessionId = context.thread.externalSessionId;
            let assistantText = "";
            let tokenUsage: TokenUsage | undefined;
            let turnError: string | undefined;
            let aborted = false;
            let exited = false;
            let settled = false;

            const activeTurn: ActiveCodexTurn = {
                abort: async () => {
                    if (aborted) return;
                    aborted = true;
                    if (!exited) {
                        terminateChildProcess(child, this.abortGraceMs);
                    }
                },
            };

            const threadId = context.thread.id;
            this.activeTurns.set(threadId, activeTurn);

            const onSignalAbort = (): void => {
                void activeTurn.abort();
            };
            context.signal.addEventListener("abort", onSignalAbort, { once: true });

            const handleExecLine = (line: string): void => {
                const trimmed = line.trim();
                if (!trimmed) return;
                let parsed: unknown;
                try {
                    parsed = JSON.parse(trimmed);
                } catch {
                    return;
                }
                if (!isRecord(parsed)) return;
                const eventType = asString(parsed.type);

                if (eventType === "thread.started") {
                    const tid = asString(parsed.thread_id);
                    if (tid) {
                        externalSessionId = tid;
                        context.emit({ type: "external_session", externalSessionId: tid });
                    }
                } else if (eventType === "item.completed" && isRecord(parsed.item)) {
                    const item = parsed.item;
                    const itemType = asString(item.type);
                    if (itemType === "agent_message" || itemType === "agentMessage") {
                        const text = asString(item.text);
                        if (text) {
                            assistantText += text;
                            context.emit({
                                type: "assistant_delta",
                                itemId: asString(item.id) ?? `${context.turnId}:assistant`,
                                delta: text,
                            });
                        }
                    } else if (itemType === "reasoning") {
                        const text = asString(item.text);
                        if (text) {
                            context.emit({
                                type: "thinking_delta",
                                itemId: asString(item.id) ?? `${context.turnId}:thinking`,
                                delta: text,
                            });
                        }
                    }
                } else if (eventType === "turn.completed") {
                    const parsedUsage = parseTokenUsage(parsed);
                    if (parsedUsage) {
                        tokenUsage = parsedUsage;
                        context.emit({
                            type: "token_usage",
                            inputTokens: parsedUsage.inputTokens,
                            outputTokens: parsedUsage.outputTokens,
                            ...(parsedUsage.cachedTokens !== undefined
                                ? { cachedTokens: parsedUsage.cachedTokens }
                                : {}),
                        });
                    }
                } else if (eventType === "turn.failed" || eventType === "error") {
                    const errObj = parsed.error;
                    turnError = isRecord(errObj)
                        ? (asString(errObj.message) ?? "Codex exec failed")
                        : (asString(parsed.message) ?? "Codex exec failed");
                }
            };

            const drainStdout = (flush: boolean): void => {
                if (flush) {
                    stdoutBuffer += stdoutDecoder.end();
                }
                let idx = stdoutBuffer.indexOf("\n");
                while (idx !== -1) {
                    const line = stdoutBuffer.slice(0, idx);
                    stdoutBuffer = stdoutBuffer.slice(idx + 1);
                    handleExecLine(line);
                    idx = stdoutBuffer.indexOf("\n");
                }
                if (flush && stdoutBuffer.trim()) {
                    handleExecLine(stdoutBuffer);
                    stdoutBuffer = "";
                }
            };

            const finalize = (code: number | null, signal: NodeJS.Signals | null): void => {
                if (settled) return;
                settled = true;
                exited = true;
                context.signal.removeEventListener("abort", onSignalAbort);
                if (this.activeTurns.get(threadId) === activeTurn) {
                    this.activeTurns.delete(threadId);
                }

                if (stderrBuffer.length < 16_384) {
                    stderrBuffer += stderrDecoder.end();
                }
                drainStdout(true);

                if (aborted || context.signal.aborted) {
                    resolve({
                        status: "aborted",
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }

                if (turnError) {
                    resolve({
                        status: "failed",
                        error: turnError,
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }

                if (code !== 0) {
                    resolve({
                        status: "failed",
                        error:
                            stderrBuffer.trim() ||
                            (signal
                                ? `Codex exec terminated by signal ${signal}`
                                : `Codex exec exited with code ${code ?? -1}`),
                        assistantText: assistantText || undefined,
                        externalSessionId,
                        tokenUsage,
                    });
                    return;
                }

                resolve({
                    status: "completed",
                    assistantText: assistantText || undefined,
                    externalSessionId,
                    tokenUsage,
                });
            };

            child.stdout?.on("data", (chunk: Buffer | string) => {
                stdoutBuffer += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
                drainStdout(false);
            });

            child.stderr?.on("data", (chunk: Buffer | string) => {
                if (stderrBuffer.length < 16_384) {
                    stderrBuffer += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
                }
            });

            child.once("error", (error) => {
                turnError = error.message;
                finalize(null, null);
            });

            child.once("close", (code, signal) => {
                finalize(code, signal);
            });

            if (context.signal.aborted) {
                void activeTurn.abort();
            }
        });
    }

    private async queryAppServerModels(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<ModelDescriptor[]> {
        const response = await this.queryAppServerSingleRpc(instance, "model/list", {}, signal);
        return parseCodexRpcModelList(response);
    }

    private async queryAppServerSingleRpc(
        instance: DriverInstanceConfig,
        method: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
    ): Promise<unknown> {
        if (signal?.aborted) return undefined;
        const command = instance.command ?? "codex";
        const env = buildChildEnv(this.baseEnv, instance);
        const timeoutMs = Math.min(this.rpcTimeoutMs, this.refreshTimeoutMs);

        let child: ManagedChildProcess;
        try {
            child = this.spawner(command, ["app-server"], {
                env,
                stdio: ["pipe", "pipe", "pipe"],
            });
        } catch {
            return undefined;
        }

        if (!child.stdin || !child.stdout) {
            terminateChildProcess(child, this.abortGraceMs);
            return undefined;
        }

        // Drain stderr so child does not block on full pipe.
        child.stderr?.resume();

        const rpc = new StdioJsonRpcClient(child.stdin, child.stdout, timeoutMs);
        let exited = false;
        child.once("error", () => {
            exited = true;
            rpc.close();
        });
        child.once("close", () => {
            exited = true;
            rpc.close();
        });

        const onAbort = (): void => {
            rpc.close(new Error("Aborted"));
            if (!exited) {
                terminateChildProcess(child, this.abortGraceMs);
            }
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        try {
            await rpc.request(
                "initialize",
                {
                    clientInfo: {
                        name: "portable-devshell-harness",
                        version: "0.1.0",
                    },
                },
                timeoutMs,
            );
            rpc.notify("initialized", {});
            return await rpc.request(method, params, timeoutMs);
        } catch {
            return undefined;
        } finally {
            signal?.removeEventListener("abort", onAbort);
            rpc.close();
            if (!exited) {
                terminateChildProcess(child, this.abortGraceMs);
            }
        }
    }

    private extractThreadId(response: unknown): string | undefined {
        if (!isRecord(response)) return undefined;
        if (isRecord(response.thread)) {
            return asString(response.thread.id);
        }
        return asString(response.threadId) ?? asString(response.id);
    }

    private extractTurnId(response: unknown): string | undefined {
        if (!isRecord(response)) return undefined;
        if (isRecord(response.turn)) {
            return asString(response.turn.id);
        }
        return asString(response.turnId) ?? asString(response.id);
    }
}
