import { lstatSync, realpathSync } from "node:fs";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";

import type {
    ApprovalDecision,
    ApprovalProfile,
    AttachmentRecord,
    DriverCapabilities,
    DriverInstanceConfig,
    DriverUsageLimits,
    JsonObject,
    JsonValue,
    ModelDescriptor,
    ReasoningEffort,
    SlashCommandDescriptor,
    ThreadPlanStep,
    TokenUsage,
    ToolCallSource,
    UsageQuotaWindow,
    UserQuestionOption,
} from "@portable-devshell/harness-contracts";
import {
    asNumber,
    asString,
    buildDevShellContextBlock,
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
    WarmProcessPool,
    type DriverHealthStatus,
    type DriverMcpInjection,
    type DriverTurnContext,
    type DriverTurnResult,
    type DriverUserInputResponse,
    type EngineDriver,
    type ManagedChildProcess,
    type ProcessSpawner,
    type WarmProcessHandle,
} from "@portable-devshell/harness-driver-core";

export const ACP_PROTOCOL_VERSION = 1;

export const ACP_DRIVER_CAPABILITIES: DriverCapabilities = {
    streaming: true,
    thinking: true,
    resume: true,
    steer: true,
    followUp: true,
    fork: false,
    rollbackConversation: false,
    approvalInterception: true,
    mcpInjection: true,
    disableBuiltinTools: true,
    modelSelection: true,
    reasoningEffort: true,
    planMode: true,
    availableCommands: true,
    vision: true,
};

const AGY_DEFAULT_MODES: readonly string[] = ["default", "plan", "auto_edit", "auto"];

const PROMPT_STEERING_RELEASE: readonly [number, number, number] = [1, 5, 0];
const EAGER_MCP_SERVERS_RELEASE: readonly [number, number, number] = [1, 5, 26];
const AGY_USAGE_MIN_VERSION = "1.5.22";
const DEFAULT_PROMPT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_PROMPT_MAX_TIMEOUT_MS = 3_600_000;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 300_000;

const ACP_REASONING_LEVELS: readonly ReasoningEffort[] = [
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];

const EFFORT_CANONICAL_ORDER: readonly ReasoningEffort[] = [
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];

const AGY_MODELS_REFRESH_TIMEOUT_MS = 30_000;
const AGY_USAGE_PROBE_TIMEOUT_MS = 15_000;
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
const DATA_URL_BASE64_REGEX = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/u;

const APPROVAL_PROFILE_MODE_CANDIDATES: Readonly<Record<ApprovalProfile, readonly string[]>> = {
    plan: ["plan"],
    supervised: ["default", "ask"],
    "workspace-auto": ["auto_edit", "accept-edits", "acceptEdits", "accept_edits"],
    "full-auto": ["auto", "yolo", "bypass-permissions", "bypassPermissions"],
};

export interface AcpDriverOptions {
    spawner?: ProcessSpawner;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs?: number;
    modelsRefreshTimeoutMs?: number;
    usageProbeTimeoutMs?: number;
    rpcTimeoutMs?: number;
    promptIdleTimeoutMs?: number;
    promptMaxTimeoutMs?: number;
    abortGraceMs?: number;
    warmProcessIdleTtlMs?: number;
}

interface ActiveAcpTurn {
    abort: () => void;
    steer?: (message: string) => Promise<boolean>;
}

interface AcpPermissionOption {
    optionId: string;
    name?: string;
    kind?: string;
}

interface AcpHttpHeader {
    name: string;
    value: string;
}

interface AcpHttpMcpServer {
    type: "http";
    name: string;
    url: string;
    headers: readonly AcpHttpHeader[];
}

interface AcpModelOption {
    modelId: string;
    name?: string;
    description?: string;
}

interface AcpModeOption {
    id: string;
    name?: string;
    description?: string;
}

interface AcpConfigOptionChoice {
    value: string;
    name?: string;
    description?: string;
}

interface AcpConfigOption {
    id: string;
    name?: string;
    category?: string;
    currentValue?: string;
    options: readonly AcpConfigOptionChoice[];
}

interface AcpSessionState {
    currentModelId?: string;
    availableModels: readonly AcpModelOption[];
    hasModelsField: boolean;
    currentModeId?: string;
    availableModes: readonly AcpModeOption[];
    hasModesField: boolean;
    configOptions: readonly AcpConfigOption[];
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

function isAgyCommand(command: string): boolean {
    const normalized = basename(command)
        .replace(/\.(exe|cmd|bat)$/iu, "")
        .toLowerCase();
    return normalized === "agy";
}

function hasExplicitAgentArg(args: readonly string[]): boolean {
    return args.some((arg) => arg === "--agent" || arg.startsWith("--agent="));
}

function isStrictAllowedHelperTool(toolName: string, keepWebSearch: boolean): boolean {
    if (toolName === "ask_question" || toolName === "update_steps" || toolName === "update_focus") {
        return true;
    }
    return keepWebSearch && toolName === "search_web";
}

export async function ensureManagedAgyStrictAgent(
    keepWebSearch: boolean,
    homeDir?: string,
): Promise<string> {
    const agentName = keepWebSearch ? "devshell-strict" : "devshell-strict-noweb";
    const resolvedHome = homeDir?.trim() || homedir();
    const agentsDir = join(resolvedHome, ".gemini", "config", "agents");
    const targetPath = join(agentsDir, `${agentName}.md`);

    const toolLines = [
        "  - ask_question",
        "  - update_steps",
        "  - update_focus",
        ...(keepWebSearch ? ["  - search_web"] : []),
    ];

    const content = [
        "---",
        `name: ${agentName}`,
        "description: Managed strict DevShell agent (disables local filesystem and shell builtins)",
        "mainAgent: true",
        "excludeDefaultComponents: true",
        "tools:",
        ...toolLines,
        "---",
        "You are running inside Portable DevShell Harness in strict DevShell mode.",
        "Local filesystem and shell built-in tools are intentionally disabled.",
        "DevShell MCP tools (`ds_file_read`, `ds_file_edit`, `ds_file_glob`, `ds_file_grep`, `ds_bash_run`, `tool_search`, `tool_call`, `agent_spawn`) are attached directly via MCP server `devshell-harness`.",
        "Use those DevShell MCP tools (and `tool_search` / `tool_call` for additional DevShell, memory, and collaboration tools) for all workspace file, shell, task, memory, and subagent operations.",
        "",
    ].join("\n");

    try {
        const existing = await readFile(targetPath, "utf8");
        if (existing === content) {
            return agentName;
        }
    } catch (error) {
        const code =
            typeof error === "object" && error !== null && "code" in error
                ? (error as { code?: unknown }).code
                : undefined;
        if (code !== "ENOENT") {
            throw error;
        }
    }

    await mkdir(agentsDir, { recursive: true, mode: 0o700 });
    const tempPath = join(
        agentsDir,
        `.${agentName}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
    );
    try {
        await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
        await chmod(tempPath, 0o600);
        await rename(tempPath, targetPath);
    } catch (error) {
        await unlink(tempPath).catch(() => undefined);
        throw error;
    }

    return agentName;
}

export async function cleanupManagedAgyStrictAgents(homeDir?: string): Promise<void> {
    const resolvedHome = homeDir?.trim() || homedir();
    const agentsDir = join(resolvedHome, ".gemini", "config", "agents");
    const targets = ["devshell-strict.md", "devshell-strict-noweb.md"];
    await Promise.all(
        targets.map(async (filename) => {
            try {
                await unlink(join(agentsDir, filename));
            } catch (error) {
                const code =
                    typeof error === "object" && error !== null && "code" in error
                        ? (error as { code?: unknown }).code
                        : undefined;
                if (code !== "ENOENT") {
                    throw error;
                }
            }
        }),
    );
}

function isAgyAgentName(name: string | undefined): boolean {
    if (!name) return false;
    return /antigravity|^agy(?:\b|_|-)/iu.test(name.trim());
}

export function parseAntigravityVersion(
    version: string | null | undefined,
): readonly [number, number, number] | undefined {
    const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/u.exec(version?.trim() ?? "");
    if (match === null) return undefined;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareAntigravityVersions(
    left: readonly [number, number, number],
    right: readonly [number, number, number],
): number {
    for (let index = 0; index < 3; index += 1) {
        const diff = (left[index] ?? 0) - (right[index] ?? 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

function antigravitySteersWithPrompt(agentVersion: string | undefined): boolean {
    const parsed = parseAntigravityVersion(agentVersion);
    return parsed !== undefined && compareAntigravityVersions(parsed, PROMPT_STEERING_RELEASE) >= 0;
}

function antigravityAppendsSystemPrompt(agentCapabilities: Record<string, unknown>): boolean {
    const meta = isRecord(agentCapabilities._meta) ? agentCapabilities._meta : undefined;
    const agy = meta && isRecord(meta.antigravity) ? meta.antigravity : undefined;
    const systemPrompt = agy && isRecord(agy.systemPrompt) ? agy.systemPrompt : undefined;
    return systemPrompt?.append === true;
}

function isSystemPromptAppendExplicitlyDisabled(
    agentCapabilities: Record<string, unknown>,
): boolean {
    const meta = isRecord(agentCapabilities._meta) ? agentCapabilities._meta : undefined;
    const agy = meta && isRecord(meta.antigravity) ? meta.antigravity : undefined;
    const systemPrompt = agy && isRecord(agy.systemPrompt) ? agy.systemPrompt : undefined;
    return systemPrompt?.append === false;
}

export function resolveAntigravitySessionMode(
    profile: ApprovalProfile,
    availableModeIds: readonly string[],
): string {
    if (profile === "plan") {
        return availableModeIds.includes("plan") ? "plan" : "default";
    }
    if (profile === "full-auto") {
        return availableModeIds.includes("auto") ? "auto" : "default";
    }
    // agy CLI rejects `yolo` and `auto_edit`; keep `workspace-auto` and `supervised` in `default`
    // and enforce client-side policy inside `session/request_permission`.
    return "default";
}

function stripTerminalNoise(line: string): string {
    const afterCarriage = line.includes("\r") ? line.slice(line.lastIndexOf("\r") + 1) : line;
    // Strip ANSI CSI escape sequences without using control-char literals in regexes.
    let result = "";
    for (let i = 0; i < afterCarriage.length; i += 1) {
        const code = afterCarriage.charCodeAt(i);
        if (code === 0x1b && afterCarriage[i + 1] === "[") {
            let j = i + 2;
            while (j < afterCarriage.length) {
                const c = afterCarriage.charCodeAt(j);
                if (c >= 0x40 && c <= 0x7e) {
                    break;
                }
                j += 1;
            }
            i = j;
            continue;
        }
        result += afterCarriage[i];
    }
    return result.trim();
}

function inferEffortFromModelId(id: string): ReasoningEffort | undefined {
    const lower = id.toLowerCase();
    if (lower.endsWith("-max") || lower.includes("(max)")) return "max";
    if (lower.endsWith("-xhigh") || lower.includes("(xhigh)")) return "xhigh";
    if (lower.endsWith("-high") || lower.includes("(high)")) return "high";
    if (lower.endsWith("-medium") || lower.includes("(medium)")) return "medium";
    if (lower.endsWith("-low") || lower.includes("(low)")) return "low";
    if (lower.endsWith("-none") || lower.includes("(none)")) return "none";
    return undefined;
}

const EFFORT_SUFFIX_REGEX = /-(none|low|medium|high|xhigh|max)$/iu;
const EFFORT_LABEL_SUFFIX_REGEX = /\s*\((none|low|medium|high|xhigh|max)\)\s*$/iu;

interface RawModelEntry {
    readonly id: string;
    readonly label?: string;
    readonly description?: string;
    readonly isDefault?: boolean;
}

export function inferAgyModelContextWindow(modelId: string): number {
    const lower = modelId.trim().toLowerCase();
    if (lower.startsWith("gemini-")) {
        return 1_000_000;
    }
    if (lower.startsWith("claude-")) {
        return 200_000;
    }
    if (lower.startsWith("gpt-")) {
        return 400_000;
    }
    return 200_000;
}

function groupEffortSuffixedModels(entries: readonly RawModelEntry[]): ModelDescriptor[] {
    interface ModelGroup {
        readonly stem: string;
        baseLabel?: string;
        description?: string;
        readonly efforts: Set<ReasoningEffort>;
        readonly rawEntries: RawModelEntry[];
        hasBaseExact: boolean;
        isDefault: boolean;
    }

    const groups: ModelGroup[] = [];
    const groupByStem = new Map<string, ModelGroup>();

    for (const entry of entries) {
        const suffixMatch = EFFORT_SUFFIX_REGEX.exec(entry.id);
        const effort = suffixMatch?.[1]
            ? (suffixMatch[1].toLowerCase() as ReasoningEffort)
            : undefined;
        const stem = effort ? entry.id.slice(0, -(effort.length + 1)) : entry.id;
        const strippedLabel = entry.label
            ? entry.label.replace(EFFORT_LABEL_SUFFIX_REGEX, "").trim() || entry.label
            : undefined;

        let group = groupByStem.get(stem);
        if (!group) {
            group = {
                stem,
                baseLabel: strippedLabel,
                description: entry.description,
                efforts: new Set<ReasoningEffort>(),
                rawEntries: [],
                hasBaseExact: !effort,
                isDefault: entry.isDefault === true,
            };
            groupByStem.set(stem, group);
            groups.push(group);
        } else {
            if (!group.baseLabel && strippedLabel) {
                group.baseLabel = strippedLabel;
            }
            if (!group.description && entry.description) {
                group.description = entry.description;
            }
            if (!effort) {
                group.hasBaseExact = true;
            }
            if (entry.isDefault === true) {
                group.isDefault = true;
            }
        }

        if (effort) {
            group.efforts.add(effort);
        }
        group.rawEntries.push(entry);
    }

    const descriptors: ModelDescriptor[] = [];
    for (const group of groups) {
        const orderedEfforts = EFFORT_CANONICAL_ORDER.filter((lvl) => group.efforts.has(lvl));

        if (group.rawEntries.length >= 2 && orderedEfforts.length > 0) {
            const defaultEffort: ReasoningEffort = orderedEfforts.includes("high")
                ? "high"
                : orderedEfforts.includes("medium")
                  ? "medium"
                  : orderedEfforts[0];
            descriptors.push({
                id: group.stem,
                ...(group.baseLabel ? { label: group.baseLabel } : {}),
                ...(group.description ? { description: group.description } : {}),
                reasoningLevels: orderedEfforts,
                defaultEffort,
                contextWindow: inferAgyModelContextWindow(group.stem),
                supportsVision: true,
                ...(group.isDefault ? { isDefault: true } : {}),
            });
            continue;
        }

        const single = group.rawEntries[0];
        if (!single) continue;
        const inferredEffort = inferEffortFromModelId(single.id);
        descriptors.push({
            id: single.id,
            ...(single.label ? { label: single.label } : {}),
            ...(single.description ? { description: single.description } : {}),
            ...(inferredEffort
                ? { defaultEffort: inferredEffort, reasoningLevels: [inferredEffort] }
                : {}),
            contextWindow: inferAgyModelContextWindow(single.id),
            supportsVision: true,
            ...(single.isDefault ? { isDefault: true } : {}),
        });
    }

    if (descriptors.length > 0 && !descriptors.some((item) => item.isDefault === true)) {
        const chosen = descriptors[0];
        if (chosen) {
            descriptors[0] = {
                ...chosen,
                isDefault: true,
            };
        }
    }

    return descriptors;
}

const DEFAULT_MODEL_TAG_REGEX = /(?:^|\s)(?:\(default\)|\[default\])(?=\s|$)/iu;
const DEFAULT_MODEL_TAG_STRIP_REGEX = /\s*(?:\(default\)|\[default\])/giu;

export function parseAgyModelsOutput(stdout: string): ModelDescriptor[] {
    const rawEntries: RawModelEntry[] = [];
    const seen = new Set<string>();
    const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u;

    for (const rawLine of stdout.split("\n")) {
        let line = stripTerminalNoise(rawLine);
        if (!line) continue;
        if (line.toLowerCase().startsWith("fetching ")) continue;

        let isDefault = false;
        if (/^\*\s+/u.test(line)) {
            isDefault = true;
            line = line.replace(/^\*\s+/u, "").trim();
        }
        if (DEFAULT_MODEL_TAG_REGEX.test(line)) {
            isDefault = true;
            line = line.replace(DEFAULT_MODEL_TAG_STRIP_REGEX, "").trim();
        }

        let id = "";
        let label: string | undefined;

        if (line.includes("\t")) {
            const parts = line
                .split("\t")
                .map((part) => part.trim())
                .filter((part) => part.length > 0);
            id = parts[0] ?? "";
            label = parts.length > 1 ? parts.slice(1).join(" ") : undefined;
        } else {
            const parts = line
                .split(/\s{2,}/u)
                .map((part) => part.trim())
                .filter((part) => part.length > 0);
            if (parts.length >= 2) {
                id = parts[0] ?? "";
                label = parts.slice(1).join(" ");
            } else if (!line.includes(" ")) {
                id = line;
            }
        }

        if (!id || !modelIdPattern.test(id) || seen.has(id)) continue;
        seen.add(id);
        rawEntries.push({
            id,
            ...(label ? { label } : {}),
            ...(isDefault ? { isDefault: true } : {}),
        });
    }

    return groupEffortSuffixedModels(rawEntries);
}

const AGY_USAGE_WINDOWS: Readonly<
    Record<string, { kind: UsageQuotaWindow["kind"]; label: string; mins: number }>
> = {
    "5h": { kind: "session", label: "Session", mins: 5 * 60 },
    weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
    monthly: { kind: "monthly", label: "Monthly", mins: 30 * 24 * 60 },
};

function extractAccountEmailFromUsageData(
    parsed: Record<string, unknown>,
    data: Record<string, unknown>,
): string | undefined {
    const account = isRecord(parsed.account)
        ? parsed.account
        : isRecord(data.account)
          ? data.account
          : undefined;
    const candidates: readonly (string | undefined)[] = [
        asString(data.email),
        asString(data.accountEmail),
        asString(data.account_email),
        asString(data.id_token_email),
        account ? asString(account.email) : undefined,
        asString(parsed.email),
        asString(parsed.accountEmail),
        asString(parsed.account_email),
    ];
    for (const candidate of candidates) {
        const trimmed = candidate?.trim();
        if (trimmed && trimmed.includes("@")) {
            return trimmed;
        }
    }
    return undefined;
}

export function parseAgyUsageJsonOutput(
    stdout: string,
    checkedAt = new Date().toISOString(),
): DriverUsageLimits | undefined {
    const trimmed = stdout.trim();
    if (!trimmed.startsWith("{")) {
        return undefined;
    }

    let raw: unknown;
    try {
        raw = JSON.parse(trimmed);
    } catch {
        return undefined;
    }

    if (!isRecord(raw)) return undefined;
    const status = asString(raw.status);
    const command = isRecord(raw.command) ? raw.command : undefined;
    if (status !== "SUCCESS" || !command || asString(command.name) !== "usage") {
        return {
            checkedAt,
            windows: [],
            source: "active_probe",
            message: "Failed to read Antigravity usage limits.",
        };
    }

    const data = isRecord(command.data) ? command.data : undefined;
    const groups = data && Array.isArray(data.groups) ? data.groups : undefined;
    if (!data || !groups) {
        return {
            checkedAt,
            windows: [],
            source: "active_probe",
            message: "Failed to read Antigravity usage limits.",
        };
    }

    const accountEmail = extractAccountEmailFromUsageData(raw, data);
    const groupRecords = groups.filter(isRecord);

    const allBucketsEmpty = groupRecords.every((group) => {
        const buckets = Array.isArray(group.buckets) ? group.buckets : [];
        return buckets.length === 0;
    });
    const hasManagedAdminNote = groupRecords.some((group) => {
        const description = asString(group.description);
        return description !== undefined && /contact your administrator/iu.test(description);
    });
    if (allBucketsEmpty && hasManagedAdminNote) {
        return {
            checkedAt,
            windows: [],
            source: "active_probe",
            unsupported: true,
            message:
                "Google does not report remaining quota for this account. Ask your administrator for usage details.",
            ...(accountEmail ? { accountEmail } : {}),
        };
    }

    const windows: UsageQuotaWindow[] = [];
    for (const group of groupRecords) {
        const rawGroupName = asString(group.name)
            ?.trim()
            .replace(/^(gemini|claude and gpt)\s+models$/iu, "$1");
        const buckets = Array.isArray(group.buckets) ? group.buckets : [];
        for (const rawBucket of buckets) {
            if (!isRecord(rawBucket)) continue;
            const id = asString(rawBucket.id)?.trim();
            const fraction = asNumber(rawBucket.remaining_fraction);
            if (!id || fraction === undefined || !Number.isFinite(fraction)) {
                continue;
            }

            const resetTimeRaw = asString(rawBucket.reset_time)?.trim();
            let resetsAt: string | undefined;
            if (resetTimeRaw) {
                const parsedResetMs = Date.parse(resetTimeRaw);
                // An untouched bucket reports Unix epoch 0 (1970-01-01T00:00:00Z): filter it out.
                if (Number.isFinite(parsedResetMs) && parsedResetMs <= 0) {
                    continue;
                }
                if (Number.isFinite(parsedResetMs)) {
                    resetsAt = new Date(parsedResetMs).toISOString();
                } else {
                    resetsAt = resetTimeRaw;
                }
            }

            const windowKey = asString(rawBucket.window)?.trim() ?? "";
            const windowMeta = AGY_USAGE_WINDOWS[windowKey];
            const family =
                rawGroupName ||
                (id.startsWith("gemini-")
                    ? "Gemini"
                    : id.startsWith("3p-")
                      ? "Claude and GPT"
                      : "Antigravity");

            const remainingPercent =
                Math.round(Math.min(100, Math.max(0, fraction * 100)) * 10) / 10;
            const usedPercent = Math.max(0, Math.round((100 - remainingPercent) * 10) / 10);
            const bucketName = asString(rawBucket.name)?.trim();
            const label =
                windowMeta && family.toLowerCase() === "gemini"
                    ? windowMeta.label
                    : `${family} ${windowMeta?.kind ?? (bucketName || "quota")}`;

            windows.push({
                id,
                kind: windowMeta?.kind ?? "other",
                label,
                usedPercent,
                remainingPercent,
                ...(resetsAt ? { resetsAt } : {}),
                ...(windowMeta ? { windowDurationMins: windowMeta.mins } : {}),
            });
        }
    }

    if (windows.length === 0) {
        return {
            checkedAt,
            windows: [],
            source: "active_probe",
            message: "Failed to read Antigravity usage: no active quota windows returned.",
            ...(accountEmail ? { accountEmail } : {}),
        };
    }

    return {
        checkedAt,
        windows,
        source: "active_probe",
        ...(accountEmail ? { accountEmail } : {}),
    };
}

function isUnsupportedJsonFlagError(stderr: string, errorText: string): boolean {
    const combined = `${stderr}\n${errorText}`;
    return /unknown flag[^\n]*--json|unexpected argument[^\n]*--json|flag provided but not defined[^\n]*json|unrecognized option[^\n]*--json/iu.test(
        combined,
    );
}

function isRateLimitStderr(stderr: string, errorText: string): boolean {
    const combined = `${stderr}\n${errorText}`;
    return /\b429\b|too many requests|rate[- ]?limit|resource_exhausted|quota exceeded/iu.test(
        combined,
    );
}

function parseRetryAfterMs(text: string): number | undefined {
    const match = /retry[- ]?after\s*[:=]\s*(\d+)/iu.exec(text);
    if (!match?.[1]) return undefined;
    const seconds = Number.parseInt(match[1], 10);
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return Math.min(seconds * 1_000, 3_600_000);
}

export function parseAgyUsageOutput(
    stdout: string,
    checkedAt = new Date().toISOString(),
): DriverUsageLimits {
    const windows: UsageQuotaWindow[] = [];

    for (const rawLine of stdout.split("\n")) {
        const line = stripTerminalNoise(rawLine);
        if (!line) continue;
        if (line.toLowerCase().startsWith("fetching ")) continue;

        const cols = line.includes("\t")
            ? line.split("\t").map((part) => part.trim())
            : line.split(/\s{2,}/u).map((part) => part.trim());

        if (cols.length < 3) continue;
        const [group, metric, valueRaw, resetsRaw] = cols;
        if (!group || !metric || !valueRaw) continue;

        if (
            valueRaw.toLowerCase() === "disabled" ||
            metric.toLowerCase() === "disabled" ||
            cols.some((c) => c.toLowerCase() === "disabled")
        ) {
            continue;
        }

        const pctMatch = /^(\d+(?:\.\d+)?)%$/u.exec(valueRaw);
        if (!pctMatch?.[1]) continue;

        const remaining = Math.min(100, Math.max(0, Number.parseFloat(pctMatch[1])));
        const remainingPercent = Math.round(remaining * 10) / 10;
        const usedPercent = Math.max(0, Math.round((100 - remainingPercent) * 10) / 10);

        const metricLower = metric.toLowerCase();
        let kind: UsageQuotaWindow["kind"] = "other";
        let windowDurationMins: number | undefined;
        if (
            metricLower.includes("five hour") ||
            metricLower.includes("5 hour") ||
            metricLower.includes("5h") ||
            metricLower.includes("session")
        ) {
            kind = "session";
            windowDurationMins = 300;
        } else if (metricLower.includes("week") || metricLower.includes("7d")) {
            kind = "weekly";
            windowDurationMins = 10_080;
        } else if (metricLower.includes("month") || metricLower.includes("30d")) {
            kind = "monthly";
            windowDurationMins = 43_200;
        }

        const slug = `${group}_${metric}`
            .toLowerCase()
            .replace(/[^a-z0-9]+/gu, "_")
            .replace(/^_+|_+$/gu, "");
        const resetsAt =
            resetsRaw && resetsRaw !== "-" && resetsRaw.toLowerCase() !== "n/a"
                ? resetsRaw
                : undefined;

        windows.push({
            id: slug || `window_${windows.length + 1}`,
            kind,
            label: `${group} — ${metric}`,
            usedPercent,
            remainingPercent,
            ...(resetsAt ? { resetsAt } : {}),
            ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
        });
    }

    return {
        checkedAt,
        windows,
        source: "active_probe",
    };
}

async function runCliCaptureStdout(
    spawner: ProcessSpawner,
    command: string,
    args: readonly string[],
    env: Record<string, string>,
    options: {
        timeoutMs: number;
        signal?: AbortSignal;
        graceMs: number;
    },
): Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }> {
    if (options.signal?.aborted) {
        return { ok: false, stdout: "", stderr: "", error: "Aborted" };
    }

    return new Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }>(
        (resolve) => {
            let settled = false;
            let stdout = "";
            let stderr = "";
            const stdoutDecoder = new StringDecoder("utf8");
            const stderrDecoder = new StringDecoder("utf8");
            let child: ManagedChildProcess;

            const finish = (result: {
                ok: boolean;
                stdout: string;
                stderr: string;
                error?: string;
            }): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                options.signal?.removeEventListener("abort", onAbort);
                resolve(result);
            };

            const killChild = (): void => {
                terminateChildProcess(child, options.graceMs);
            };

            const onAbort = (): void => {
                killChild();
                finish({ ok: false, stdout, stderr, error: "Aborted" });
            };

            const timer = setTimeout(() => {
                killChild();
                finish({
                    ok: false,
                    stdout,
                    stderr,
                    error: `Timed out after ${options.timeoutMs}ms`,
                });
            }, options.timeoutMs);
            timer.unref?.();

            try {
                child = spawner(command, args, {
                    stdio: ["ignore", "pipe", "pipe"],
                    env,
                });
            } catch (error) {
                finish({
                    ok: false,
                    stdout: "",
                    stderr: "",
                    error: error instanceof Error ? error.message : String(error),
                });
                return;
            }

            options.signal?.addEventListener("abort", onAbort, { once: true });
            if (options.signal?.aborted) {
                onAbort();
                return;
            }

            child.stdout?.on("data", (chunk: Buffer | string) => {
                if (stdout.length < 65_536) {
                    stdout += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
                }
            });

            child.stderr?.on("data", (chunk: Buffer | string) => {
                if (stderr.length < 16_384) {
                    stderr += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
                }
            });

            child.once("error", (error) => {
                finish({ ok: false, stdout, stderr, error: error.message });
            });

            child.once("close", (code) => {
                if (stdout.length < 65_536) {
                    stdout += stdoutDecoder.end();
                }
                if (stderr.length < 16_384) {
                    stderr += stderrDecoder.end();
                }
                if (code === 0) {
                    finish({ ok: true, stdout, stderr });
                    return;
                }
                finish({
                    ok: false,
                    stdout,
                    stderr,
                    error: stderr.trim() || `Exited with code ${code ?? -1}`,
                });
            });
        },
    );
}

function mapAcpModeIdToApprovalProfile(modeId: string): ApprovalProfile | undefined {
    const normalized = modeId.trim().toLowerCase();
    for (const [profile, candidates] of Object.entries(APPROVAL_PROFILE_MODE_CANDIDATES) as Array<
        [ApprovalProfile, readonly string[]]
    >) {
        if (
            normalized === profile ||
            candidates.some((candidate) => candidate.toLowerCase() === normalized)
        ) {
            return profile;
        }
    }
    return undefined;
}

function extractDiscoveredMetadataFromConfigOptions(configOptions: readonly AcpConfigOption[]): {
    models: ModelDescriptor[];
    modes: ApprovalProfile[];
} {
    const rawModels: RawModelEntry[] = [];
    const seenModels = new Set<string>();
    const modes: ApprovalProfile[] = [];
    const seenModes = new Set<ApprovalProfile>();

    for (const opt of configOptions) {
        if (opt.category === "model" || opt.id === "model") {
            for (const choice of opt.options) {
                if (!choice.value || seenModels.has(choice.value)) continue;
                seenModels.add(choice.value);
                rawModels.push({
                    id: choice.value,
                    ...(choice.name ? { label: choice.name } : {}),
                    ...(choice.description ? { description: choice.description } : {}),
                });
            }
        } else if (opt.category === "mode" || opt.id === "mode") {
            for (const choice of opt.options) {
                const mapped = mapAcpModeIdToApprovalProfile(choice.value);
                if (mapped && !seenModes.has(mapped)) {
                    seenModes.add(mapped);
                    modes.push(mapped);
                }
            }
        }
    }

    return {
        models: groupEffortSuffixedModels(rawModels),
        modes,
    };
}

function extractDiscoveredMetadataFromSessionState(sessionState: AcpSessionState): {
    models: ModelDescriptor[];
    modes: ApprovalProfile[];
} {
    const fromConfig = extractDiscoveredMetadataFromConfigOptions(sessionState.configOptions);

    const models: ModelDescriptor[] =
        sessionState.availableModels.length > 0
            ? groupEffortSuffixedModels(
                  sessionState.availableModels.map((item) => ({
                      id: item.modelId,
                      ...(item.name ? { label: item.name } : {}),
                      ...(item.description ? { description: item.description } : {}),
                  })),
              )
            : fromConfig.models;

    const modes: ApprovalProfile[] = [];
    const seenModes = new Set<ApprovalProfile>();
    if (sessionState.availableModes.length > 0) {
        for (const mode of sessionState.availableModes) {
            const mapped = mapAcpModeIdToApprovalProfile(mode.id);
            if (mapped && !seenModes.has(mapped)) {
                seenModes.add(mapped);
                modes.push(mapped);
            }
        }
    } else {
        for (const mode of fromConfig.modes) {
            if (!seenModes.has(mode)) {
                seenModes.add(mode);
                modes.push(mode);
            }
        }
    }

    return { models, modes };
}

function resolveConcreteAcpModelId(
    desiredModel: string,
    desiredEffort: ReasoningEffort | undefined,
    availableIds: readonly string[],
): string {
    if (availableIds.length === 0) {
        return desiredModel;
    }
    // Check effort-suffixed variant FIRST when desiredEffort is requested and desiredModel
    // is a base stem, so desiredEffort is not silently ignored when both base and suffixed IDs exist.
    if (desiredEffort && !EFFORT_SUFFIX_REGEX.test(desiredModel)) {
        const exactVariant = `${desiredModel}-${desiredEffort}`;
        const matched = availableIds.find((id) => id.toLowerCase() === exactVariant.toLowerCase());
        if (matched) return matched;
    }
    if (availableIds.includes(desiredModel)) {
        return desiredModel;
    }
    for (const fallbackEffort of ["high", "medium", "low"] as const) {
        const candidate = `${desiredModel}-${fallbackEffort}`;
        const matched = availableIds.find((id) => id.toLowerCase() === candidate.toLowerCase());
        if (matched) return matched;
    }
    const prefix = `${desiredModel.toLowerCase()}-`;
    const anyVariant = availableIds.find((id) => id.toLowerCase().startsWith(prefix));
    return anyVariant ?? desiredModel;
}

function formatAttachmentRef(attachment: AttachmentRecord): string {
    const details: string[] = [];
    if (attachment.mimeType) details.push(attachment.mimeType);
    if (attachment.path) {
        details.push(`path=${attachment.path}`);
    } else if (attachment.url) {
        details.push(`url=${attachment.url}`);
    }
    const ref = details.length > 0 ? `${attachment.name} (${details.join(", ")})` : attachment.name;
    return `[Attachment: ${ref}]`;
}

async function buildAcpPromptBlocks(
    promptText: string,
    attachments?: readonly AttachmentRecord[],
    options: { readonly supportsImage?: boolean } = {},
): Promise<JsonObject[]> {
    const blocks: JsonObject[] = [{ type: "text", text: promptText }];
    if (!attachments || attachments.length === 0) {
        return blocks;
    }

    const supportsImage = options.supportsImage === true;

    for (const attachment of attachments) {
        const isImage = attachment.mimeType.toLowerCase().startsWith("image/");
        if (isImage && supportsImage) {
            if (attachment.previewDataUrl) {
                const match = DATA_URL_BASE64_REGEX.exec(attachment.previewDataUrl.trim());
                if (match?.[1] && match[2]) {
                    blocks.push({
                        type: "image",
                        data: match[2].replace(/\s+/gu, ""),
                        mimeType: match[1],
                    });
                    continue;
                }
            }
            if (attachment.path) {
                try {
                    const fileStat = await stat(attachment.path);
                    if (
                        fileStat.isFile() &&
                        fileStat.size > 0 &&
                        fileStat.size <= MAX_INLINE_IMAGE_BYTES
                    ) {
                        const buf = await readFile(attachment.path);
                        blocks.push({
                            type: "image",
                            data: buf.toString("base64"),
                            mimeType: attachment.mimeType,
                        });
                        continue;
                    }
                } catch {
                    // Fall back to text reference below.
                }
            }
        }
        blocks.push({
            type: "text",
            text: formatAttachmentRef(attachment),
        });
    }

    return blocks;
}

function mergeModelDescriptors(
    discovered: readonly ModelDescriptor[],
    configuredModels?: readonly string[],
): { models: string[]; modelDescriptors: ModelDescriptor[] } {
    const modelDescriptors: ModelDescriptor[] = [];
    const seen = new Set<string>();

    for (const descriptor of discovered) {
        if (!descriptor.id || seen.has(descriptor.id)) continue;
        seen.add(descriptor.id);
        modelDescriptors.push(descriptor);
    }

    if (configuredModels) {
        for (const rawId of configuredModels) {
            const id = rawId.trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            const defaultEffort = inferEffortFromModelId(id);
            modelDescriptors.push({
                id,
                ...(defaultEffort ? { defaultEffort } : {}),
            });
        }
    }

    return {
        models: modelDescriptors.map((item) => item.id),
        modelDescriptors,
    };
}

function parseConfigOptionChoices(rawOptions: unknown): AcpConfigOptionChoice[] {
    if (!Array.isArray(rawOptions)) return [];
    const choices: AcpConfigOptionChoice[] = [];
    for (const entry of rawOptions) {
        if (typeof entry === "string") {
            if (entry) choices.push({ value: entry });
            continue;
        }
        if (!isRecord(entry)) continue;
        if (Array.isArray(entry.options)) {
            choices.push(...parseConfigOptionChoices(entry.options));
            continue;
        }
        const value = asString(entry.value) ?? asString(entry.id);
        if (!value) continue;
        choices.push({
            value,
            name: asString(entry.name),
            description: asString(entry.description),
        });
    }
    return choices;
}

function parseAcpSessionState(raw: unknown): AcpSessionState {
    if (!isRecord(raw)) {
        return {
            availableModels: [],
            hasModelsField: false,
            availableModes: [],
            hasModesField: false,
            configOptions: [],
        };
    }

    const availableModels: AcpModelOption[] = [];
    let currentModelId: string | undefined;
    let hasModelsField = false;

    if (isRecord(raw.models)) {
        hasModelsField = true;
        currentModelId =
            asString(raw.models.currentModelId) ?? asString(raw.models.current_model_id);
        const rawModels = raw.models.availableModels ?? raw.models.available_models;
        if (Array.isArray(rawModels)) {
            for (const entry of rawModels) {
                if (typeof entry === "string") {
                    if (entry) availableModels.push({ modelId: entry });
                    continue;
                }
                if (!isRecord(entry)) continue;
                const modelId =
                    asString(entry.modelId) ?? asString(entry.id) ?? asString(entry.model_id);
                if (!modelId) continue;
                availableModels.push({
                    modelId,
                    name: asString(entry.name),
                    description: asString(entry.description),
                });
            }
        }
    }

    const availableModes: AcpModeOption[] = [];
    let currentModeId: string | undefined;
    let hasModesField = false;

    if (isRecord(raw.modes)) {
        hasModesField = true;
        currentModeId = asString(raw.modes.currentModeId) ?? asString(raw.modes.current_mode_id);
        const rawModes = raw.modes.availableModes ?? raw.modes.available_modes;
        if (Array.isArray(rawModes)) {
            for (const entry of rawModes) {
                if (typeof entry === "string") {
                    if (entry) availableModes.push({ id: entry });
                    continue;
                }
                if (!isRecord(entry)) continue;
                const id = asString(entry.id) ?? asString(entry.modeId) ?? asString(entry.mode_id);
                if (!id) continue;
                availableModes.push({
                    id,
                    name: asString(entry.name),
                    description: asString(entry.description),
                });
            }
        }
    }

    const configOptions: AcpConfigOption[] = [];
    const rawConfigOptions = raw.configOptions ?? raw.config_options;
    if (Array.isArray(rawConfigOptions)) {
        for (const entry of rawConfigOptions) {
            if (!isRecord(entry)) continue;
            const id = asString(entry.id);
            if (!id) continue;
            configOptions.push({
                id,
                name: asString(entry.name),
                category: asString(entry.category),
                currentValue: asString(entry.currentValue) ?? asString(entry.current_value),
                options: parseConfigOptionChoices(entry.options),
            });
        }
    }

    return {
        currentModelId,
        availableModels,
        hasModelsField,
        currentModeId,
        availableModes,
        hasModesField,
        configOptions,
    };
}

function resolveModeIdForApprovalProfile(
    profile: ApprovalProfile,
    availableModeIds: readonly string[],
): string | undefined {
    const candidates = APPROVAL_PROFILE_MODE_CANDIDATES[profile];
    for (const candidate of candidates) {
        const exact = availableModeIds.find((id) => id === candidate);
        if (exact) return exact;
    }
    for (const candidate of candidates) {
        const lowerCandidate = candidate.toLowerCase();
        const insensitive = availableModeIds.find((id) => id.toLowerCase() === lowerCandidate);
        if (insensitive) return insensitive;
    }
    return undefined;
}

function parseAvailableCommands(raw: unknown): SlashCommandDescriptor[] {
    if (!Array.isArray(raw)) return [];
    const commands: SlashCommandDescriptor[] = [];
    const seen = new Set<string>();

    for (const item of raw) {
        if (!isRecord(item)) continue;
        const rawName = asString(item.name)?.trim();
        if (!rawName) continue;
        const name = rawName.startsWith("/") ? rawName.slice(1) : rawName;
        if (!name || seen.has(name)) continue;
        seen.add(name);

        const description = asString(item.description)?.trim() ?? "";
        const inputObj = isRecord(item.input) ? item.input : undefined;
        const argumentHint =
            (inputObj ? asString(inputObj.hint)?.trim() : undefined) ??
            asString(item.argumentHint)?.trim() ??
            asString(item.argument_hint)?.trim();

        commands.push({
            name,
            description,
            source: "provider",
            ...(argumentHint ? { argumentHint } : {}),
        });
    }

    return commands;
}

function extractContentText(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }
    if (isRecord(content)) {
        if (asString(content.type) === "text") {
            return asString(content.text) ?? "";
        }
        if (isRecord(content.content)) {
            return extractContentText(content.content);
        }
        return asString(content.text) ?? asString(content.output) ?? "";
    }
    if (Array.isArray(content)) {
        const parts: string[] = [];
        for (const item of content) {
            const text = extractContentText(item);
            if (text) {
                parts.push(text);
            }
        }
        return parts.join("\n");
    }
    return "";
}

const ACP_PLAN_TOOL_NAMES: ReadonlySet<string> = new Set([
    "update_steps",
    "plan_update",
    "update_plan",
    "todo_write",
    "todowrite",
]);

function normalizeAcpPlanStepStatus(raw: unknown): ThreadPlanStep["status"] {
    if (raw === true) return "done";
    if (typeof raw !== "string") return "pending";
    const normalized = raw
        .trim()
        .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
        .toLowerCase()
        .replace(/[\s-]+/gu, "_");
    switch (normalized) {
        case "done":
        case "completed":
        case "complete":
        case "finished":
            return "done";
        case "in_progress":
        case "inprogress":
        case "active":
        case "running":
        case "working":
        case "current":
        case "started":
            return "in_progress";
        case "blocked":
        case "failed":
        case "error":
        case "cancelled":
        case "canceled":
        case "skipped":
            return "blocked";
        case "pending":
        case "todo":
        case "open":
        case "queued":
        case "not_started":
        default:
            return "pending";
    }
}

function isAcpPlanToolName(toolName: string): boolean {
    const trimmed = toolName.trim();
    const mcpDouble = /^mcp__.+?__(.+)$/u.exec(trimmed);
    let base = mcpDouble?.[1] ?? trimmed;
    if (!mcpDouble && base.includes(":")) {
        base = base.slice(base.lastIndexOf(":") + 1);
    }
    if (!mcpDouble && base.includes(".")) {
        base = base.slice(base.lastIndexOf(".") + 1);
    }
    return ACP_PLAN_TOOL_NAMES.has(base.toLowerCase());
}

export function parseAcpPlanSteps(raw: unknown): readonly ThreadPlanStep[] | undefined {
    let rawList: unknown;
    if (Array.isArray(raw)) {
        rawList = raw;
    } else if (isRecord(raw)) {
        rawList = raw.entries ?? raw.steps ?? raw.plan ?? raw.todos ?? raw.items;
    }
    if (!Array.isArray(rawList)) {
        return undefined;
    }

    const steps: ThreadPlanStep[] = [];
    for (let i = 0; i < rawList.length; i += 1) {
        const entry = rawList[i];
        if (typeof entry === "string") {
            const title = entry.trim();
            if (title) {
                steps.push({
                    id: `step-${i + 1}`,
                    title,
                    status: "pending",
                });
            }
            continue;
        }
        if (!isRecord(entry)) continue;
        const title =
            asString(entry.content)?.trim() ||
            asString(entry.title)?.trim() ||
            asString(entry.step)?.trim() ||
            asString(entry.subject)?.trim() ||
            asString(entry.text)?.trim() ||
            asString(entry.description)?.trim();
        if (!title) continue;

        const rawId =
            asString(entry.id)?.trim() ??
            (typeof entry.id === "number" && Number.isFinite(entry.id)
                ? String(entry.id)
                : undefined);
        const status = normalizeAcpPlanStepStatus(entry.status ?? entry.state ?? entry.completed);
        const description = asString(entry.description)?.trim();
        const detail =
            asString(entry.detail)?.trim() ||
            asString(entry.notes)?.trim() ||
            (description && description !== title ? description : undefined);

        steps.push({
            id: rawId || `step-${i + 1}`,
            title,
            status,
            ...(detail ? { detail } : {}),
        });
    }

    return steps;
}

function formatRawOutput(rawOutput: unknown, content: unknown): string | undefined {
    const contentText = extractContentText(content);
    if (contentText) return contentText;
    if (rawOutput === undefined || rawOutput === null) return undefined;
    if (typeof rawOutput === "string") return rawOutput;
    return JSON.stringify(toJsonValue(rawOutput));
}

export function buildAcpMcpServers(mcpBridge?: DriverMcpInjection): AcpHttpMcpServer[] {
    if (!mcpBridge) return [];

    const headers: AcpHttpHeader[] = [];
    let hasExposureHeader = false;
    if (mcpBridge.headers) {
        for (const [name, value] of Object.entries(mcpBridge.headers)) {
            const lower = name.toLowerCase();
            if (lower === "authorization") {
                continue;
            }
            if (lower === "x-harness-tool-exposure") {
                hasExposureHeader = true;
            }
            headers.push({ name, value });
        }
    }
    if (!hasExposureHeader) {
        headers.push({
            name: "x-harness-tool-exposure",
            value: mcpBridge.exposureMode ?? "deferred-proxy",
        });
    }
    headers.push({
        name: "Authorization",
        value: `Bearer ${mcpBridge.bearerToken}`,
    });

    return [
        {
            type: "http",
            name: mcpBridge.serverName,
            url: mcpBridge.endpointUrl,
            headers,
        },
    ];
}

function parsePermissionOptions(rawOptions: unknown): AcpPermissionOption[] {
    if (!Array.isArray(rawOptions)) return [];
    const options: AcpPermissionOption[] = [];
    for (const item of rawOptions) {
        if (!isRecord(item)) continue;
        const optionId = asString(item.optionId);
        if (!optionId) continue;
        options.push({
            optionId,
            name: asString(item.name),
            kind: asString(item.kind),
        });
    }
    return options;
}

function isAllowPermissionOption(option: AcpPermissionOption): boolean {
    return option.kind !== undefined && option.kind.startsWith("allow_");
}

function selectPermissionOutcome(
    decision: ApprovalDecision,
    options: readonly AcpPermissionOption[],
): Record<string, unknown> {
    const findByKind = (kinds: readonly string[]): AcpPermissionOption | undefined => {
        for (const kind of kinds) {
            const matched = options.find((opt) => opt.kind === kind);
            if (matched) return matched;
        }
        return undefined;
    };

    if (isApprovalAllowed(decision)) {
        const preferredKinds = isSessionScopeApproval(decision)
            ? ["allow_always", "allow_once"]
            : ["allow_once", "allow_always"];
        // NEVER fall back to an unknown-kind option (which could be a deny/cancel button).
        const chosen =
            findByKind(preferredKinds) ?? options.find((opt) => isAllowPermissionOption(opt));
        if (chosen) {
            return { outcome: { outcome: "selected", optionId: chosen.optionId } };
        }
        return { outcome: { outcome: "cancelled" } };
    }

    const rejected = findByKind(["reject_once", "reject_always"]);
    if (rejected) {
        return { outcome: { outcome: "selected", optionId: rejected.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
}

function parseTokenUsage(raw: unknown): TokenUsage | undefined {
    if (!isRecord(raw)) return undefined;
    const usage = isRecord(raw.usage)
        ? raw.usage
        : isRecord(raw.tokenUsage)
          ? raw.tokenUsage
          : isRecord(raw.token_usage)
            ? raw.token_usage
            : raw;
    if (!isRecord(usage)) return undefined;
    const inputTokens =
        asNumber(usage.inputTokens) ??
        asNumber(usage.input_tokens) ??
        asNumber(usage.promptTokens) ??
        asNumber(usage.prompt_tokens);
    const outputTokens =
        asNumber(usage.outputTokens) ??
        asNumber(usage.output_tokens) ??
        asNumber(usage.completionTokens) ??
        asNumber(usage.completion_tokens);
    if (inputTokens === undefined && outputTokens === undefined) return undefined;
    const cachedTokens =
        asNumber(usage.cachedTokens) ??
        asNumber(usage.cached_tokens) ??
        asNumber(usage.cachedInputTokens) ??
        asNumber(usage.cached_input_tokens) ??
        asNumber(usage.cacheReadInputTokens) ??
        asNumber(usage.cache_read_input_tokens);
    return {
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    };
}

function resolveToolSource(toolName: string, mcpBridge?: DriverMcpInjection): ToolCallSource {
    if (mcpBridge) {
        if (
            toolName.startsWith(`${mcpBridge.serverName}:`) ||
            toolName.startsWith(`mcp__${mcpBridge.serverName}__`) ||
            toolName.startsWith(`mcp_${mcpBridge.serverName}_`)
        ) {
            return "bridge";
        }
    }
    if (toolName.startsWith("mcp__") || toolName.startsWith("mcp_")) {
        return "mcp";
    }
    return "builtin";
}

const AGY_DIRECT_MCP_TITLE_REGEX = /^(?:Run|Running)\s+mcp_([A-Za-z0-9_-]+)\??$/u;
const AGY_NATIVE_TOOL_TITLE_REGEX = /^(?:Run|Running)\s+([a-z][a-z0-9_]*)\??$/u;

function enrichAcpToolSummary(
    toolName: string,
    defaultSummary: string,
    rawInput: Record<string, unknown> | undefined,
): string {
    if (toolName === "invoke_subagent") {
        const role = asString(rawInput?.Role)?.trim() ?? asString(rawInput?.role)?.trim();
        const typeName =
            asString(rawInput?.TypeName)?.trim() ?? asString(rawInput?.typeName)?.trim();
        if (role) {
            return `Subagent: ${role}`;
        }
        if (typeName) {
            return `Subagent: ${typeName}`;
        }
        return defaultSummary;
    }

    if (toolName === "swarm") {
        const action = asString(rawInput?.action)?.trim();
        const name = asString(rawInput?.name)?.trim();
        const swarmTitle = asString(rawInput?.title)?.trim();
        if (action && name) {
            return `Swarm ${action}: ${name}`;
        }
        if (action && swarmTitle) {
            return `Swarm ${action}: ${swarmTitle}`;
        }
        if (action) {
            return `Swarm ${action}`;
        }
        if (name) {
            return `Swarm: ${name}`;
        }
        return defaultSummary;
    }

    return defaultSummary;
}

function buildToolStartInput(
    identity: { readonly toolName: string; readonly summary: string },
    rawInput: unknown,
): JsonValue {
    const baseInput: JsonValue = rawInput !== undefined ? toJsonValue(rawInput) : {};
    if (
        (identity.toolName === "invoke_subagent" || identity.toolName === "swarm") &&
        isRecord(baseInput) &&
        baseInput.agent === undefined &&
        (identity.summary.startsWith("Subagent:") || identity.summary.startsWith("Swarm"))
    ) {
        return {
            ...baseInput,
            agent: identity.summary,
        };
    }
    return baseInput;
}

export function extractAcpToolIdentity(
    toolCall: Record<string, unknown>,
    mcpBridge?: DriverMcpInjection,
    fallbackName = "tool_call",
): { readonly toolName: string; readonly source: ToolCallSource; readonly summary: string } {
    const title = asString(toolCall.title)?.trim();
    const kind = asString(toolCall.kind)?.trim();
    const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
    const meta = isRecord(toolCall._meta) ? toolCall._meta : undefined;

    const finalize = (
        toolName: string,
        source: ToolCallSource,
        defaultSummary: string,
    ): {
        readonly toolName: string;
        readonly source: ToolCallSource;
        readonly summary: string;
    } => ({
        toolName,
        source,
        summary: enrichAcpToolSummary(toolName, defaultSummary, rawInput),
    });

    // 1. Proxied MCP tool call (`call_mcp_tool` / `MCP Tool <name>?`) carries ServerName + ToolName
    if (
        rawInput &&
        typeof rawInput.ServerName === "string" &&
        rawInput.ServerName.trim().length > 0 &&
        typeof rawInput.ToolName === "string" &&
        rawInput.ToolName.trim().length > 0
    ) {
        const server = rawInput.ServerName.trim();
        const tool = rawInput.ToolName.trim();
        const toolName = `mcp__${server}__${tool}`;
        return finalize(
            toolName,
            resolveToolSource(toolName, mcpBridge),
            title ?? `Call ${toolName}`,
        );
    }

    // 2. Explicit machine tool name in payload or _meta
    const metaMcp = meta && isRecord(meta.mcp) ? meta.mcp : undefined;
    const metaMcpServer = metaMcp ? asString(metaMcp.server)?.trim() : undefined;
    const metaMcpTool = metaMcp ? asString(metaMcp.tool)?.trim() : undefined;
    if (metaMcpServer && metaMcpTool) {
        const toolName = `mcp__${metaMcpServer}__${metaMcpTool}`;
        return finalize(
            toolName,
            resolveToolSource(toolName, mcpBridge),
            title ?? `Call ${toolName}`,
        );
    }

    const metaClaude = meta && isRecord(meta.claudeCode) ? meta.claudeCode : undefined;
    const explicitName =
        asString(toolCall.toolName)?.trim() ??
        asString(toolCall.name)?.trim() ??
        (meta
            ? (asString(meta.toolName)?.trim() ?? asString(meta.tool_name)?.trim())
            : undefined) ??
        (metaClaude ? asString(metaClaude.toolName)?.trim() : undefined);
    if (explicitName) {
        return finalize(
            explicitName,
            resolveToolSource(explicitName, mcpBridge),
            title ?? `Approve ACP permission for "${explicitName}"`,
        );
    }

    // 3. Antigravity direct MCP title (`Run mcp_<server>_<tool>?` / `Running mcp_<server>_<tool>`)
    if (title && typeof rawInput?.CommandLine !== "string") {
        const directMcpMatch = AGY_DIRECT_MCP_TITLE_REGEX.exec(title);
        if (directMcpMatch?.[1]) {
            const rest = directMcpMatch[1];
            if (mcpBridge && rest.startsWith(`${mcpBridge.serverName}_`)) {
                const tool = rest.slice(mcpBridge.serverName.length + 1);
                if (tool.length > 0) {
                    const toolName = `mcp__${mcpBridge.serverName}__${tool}`;
                    return finalize(toolName, "bridge", title);
                }
            }
            const toolName = `mcp_${rest}`;
            return finalize(toolName, resolveToolSource(toolName, mcpBridge), title);
        }
    }

    // 4. Antigravity native tool title (`Run <snake_case>?` / `Running <snake_case>`)
    if (title) {
        const nativeMatch = AGY_NATIVE_TOOL_TITLE_REGEX.exec(title);
        if (nativeMatch?.[1]) {
            const toolName = nativeMatch[1];
            return finalize(toolName, resolveToolSource(toolName, mcpBridge), title);
        }
    }

    const toolName = title || kind || fallbackName;
    return finalize(
        toolName,
        resolveToolSource(toolName, mcpBridge),
        title ?? `Approve ACP permission for "${toolName}"`,
    );
}

function isInteractionQuestionRequest(
    toolCall: Record<string, unknown>,
    toolName: string,
): boolean {
    const toolCallId = asString(toolCall.toolCallId)?.trim() ?? "";
    if (toolCallId.startsWith("interaction_")) {
        return true;
    }
    return toolName === "ask_question";
}

function isHarnessMcpPermissionRequest(
    toolCall: Record<string, unknown>,
    toolName: string,
    mcpBridge?: DriverMcpInjection,
): boolean {
    if (!mcpBridge) return false;
    const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
    if (typeof rawInput?.CommandLine === "string") {
        return false;
    }
    return resolveToolSource(toolName, mcpBridge) === "bridge";
}

const ACP_RAW_INPUT_PATH_KEYS: readonly string[] = [
    "path",
    "filePath",
    "file_path",
    "TargetFile",
    "AbsolutePath",
    "target_file",
];

function isCheckableAcpPath(value: unknown): value is string {
    if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
        return false;
    }
    if (isAbsolute(value)) return true;
    if (value.startsWith("~") || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(value)) return false;
    if (sep === "/" && value.includes("\\")) return false;
    return true;
}

function extractAcpChangedPaths(toolCall: Record<string, unknown>): readonly string[] | "unknown" {
    const paths = new Set<string>();
    let complete = true;
    const recordPath = (value: unknown): void => {
        if (!isCheckableAcpPath(value)) {
            complete = false;
            return;
        }
        paths.add(value);
    };

    const locations = toolCall.locations;
    if (Array.isArray(locations)) {
        for (const loc of locations) {
            recordPath(isRecord(loc) ? loc.path : undefined);
        }
    } else if (locations !== undefined && locations !== null) {
        complete = false;
    }

    const content = toolCall.content;
    if (Array.isArray(content)) {
        for (const entry of content) {
            if (!isRecord(entry)) {
                complete = false;
                continue;
            }
            if (entry.type === "content" || entry.type === "terminal") continue;
            if (entry.type !== "diff") {
                complete = false;
                continue;
            }
            if (entry.changes === undefined || entry.changes === null) {
                recordPath(entry.path);
                continue;
            }
            if (!Array.isArray(entry.changes)) {
                complete = false;
                continue;
            }
            if (entry.path !== undefined && entry.path !== null) {
                recordPath(entry.path);
            }
            for (const change of entry.changes) {
                if (!isRecord(change)) {
                    complete = false;
                    continue;
                }
                if (change.operation === "move") {
                    recordPath(change.oldPath);
                    recordPath(change.path);
                } else if (
                    change.operation === "add" ||
                    change.operation === "delete" ||
                    change.operation === "modify" ||
                    change.operation === "copy"
                ) {
                    recordPath(change.path);
                } else {
                    complete = false;
                }
            }
        }
    } else if (content !== undefined && content !== null) {
        complete = false;
    }

    const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
    if (rawInput) {
        for (const key of ACP_RAW_INPUT_PATH_KEYS) {
            const val = rawInput[key];
            if (val !== undefined && val !== null) {
                recordPath(val);
            }
        }
    }

    return complete && paths.size <= 256 ? [...paths] : "unknown";
}

function canonicalizePathForContainment(targetPath: string): string | undefined {
    let candidate = targetPath;
    const missingSuffix: string[] = [];

    while (true) {
        try {
            return resolve(realpathSync.native(candidate), ...missingSuffix);
        } catch (error) {
            const code =
                typeof error === "object" && error !== null && "code" in error
                    ? (error as { code?: unknown }).code
                    : undefined;
            if (code !== "ENOENT") {
                return undefined;
            }
        }

        try {
            lstatSync(candidate);
            return undefined;
        } catch (error) {
            const code =
                typeof error === "object" && error !== null && "code" in error
                    ? (error as { code?: unknown }).code
                    : undefined;
            if (code !== "ENOENT") {
                return undefined;
            }
        }

        const parent = dirname(candidate);
        if (parent === candidate) return undefined;
        missingSuffix.unshift(basename(candidate));
        candidate = parent;
    }
}

function isPathWithinRoot(candidatePath: string, rootPath: string): boolean {
    const rel = relative(rootPath, candidatePath);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isAcpMutationWithinWorkspace(
    toolCall: Record<string, unknown>,
    workspaceRoot: string,
    unrestricted: boolean,
): boolean {
    const changedPaths = extractAcpChangedPaths(toolCall);
    if (changedPaths === "unknown" || changedPaths.length === 0) {
        return false;
    }
    if (unrestricted) {
        return true;
    }
    const canonicalRoot = canonicalizePathForContainment(resolve(workspaceRoot));
    if (!canonicalRoot) return false;

    for (const changedPath of changedPaths) {
        const resolvedPath = isAbsolute(changedPath)
            ? changedPath
            : resolve(workspaceRoot, changedPath);
        const canonicalPath = canonicalizePathForContainment(resolvedPath);
        if (!canonicalPath || !isPathWithinRoot(canonicalPath, canonicalRoot)) {
            return false;
        }
    }
    return true;
}

function evaluateAntigravityPermissionDisposition(params: {
    readonly profile: ApprovalProfile | undefined;
    readonly currentModeId: string | undefined;
    readonly toolCall: Record<string, unknown>;
    readonly toolName: string;
    readonly workspaceRoot: string;
    readonly workspaceScope?: "worktree-only" | "project-root" | "unrestricted";
    readonly mcpBridge?: DriverMcpInjection;
}): "allow" | "ask" {
    const { profile, currentModeId, toolCall, toolName, workspaceRoot, workspaceScope, mcpBridge } =
        params;

    // 1. Harness MCP bridge tools enforce their own policy inside ScopedMcpBridge;
    // auto-allow in workspace-auto / full-auto so the user is not double-prompted.
    if (
        (profile === "workspace-auto" || profile === "full-auto") &&
        isHarnessMcpPermissionRequest(toolCall, toolName, mcpBridge)
    ) {
        return "allow";
    }

    // 2. full-auto: if agy native Auto is active it already reviewed the action and escalated;
    // otherwise agy stayed in `default` and we enforce full-auto client-side.
    if (profile === "full-auto") {
        return currentModeId === "auto" ? "ask" : "allow";
    }

    // 3. workspace-auto: agy stays in `default`; auto-allow reads and in-workspace file edits.
    if (profile === "workspace-auto") {
        const kind = asString(toolCall.kind)?.trim().toLowerCase() ?? "";
        if (kind === "read" || kind === "search" || kind === "think") {
            return "allow";
        }
        if (kind === "edit" || kind === "delete" || kind === "move") {
            return isAcpMutationWithinWorkspace(
                toolCall,
                workspaceRoot,
                workspaceScope === "unrestricted",
            )
                ? "allow"
                : "ask";
        }
        return "ask";
    }

    return "ask";
}

interface AcpAuthMethod {
    readonly id: string;
    readonly type?: string;
}

function parseAcpAuthMethods(raw: unknown): AcpAuthMethod[] {
    if (!Array.isArray(raw)) return [];
    const methods: AcpAuthMethod[] = [];
    for (const item of raw) {
        if (!isRecord(item)) continue;
        const id = asString(item.id)?.trim();
        if (!id) continue;
        methods.push({
            id,
            type: asString(item.type)?.trim(),
        });
    }
    return methods;
}

function selectAcpAuthMethodId(
    authMethods: readonly AcpAuthMethod[],
    isAgySession: boolean,
): string | undefined {
    if (isAgySession) {
        const personal = authMethods.find((m) => m.id === "oauth-personal");
        if (personal) return personal.id;
    }
    const agentMethod = authMethods.find((m) => m.type === undefined || m.type === "agent");
    if (agentMethod) return agentMethod.id;
    return isAgySession ? "oauth-personal" : undefined;
}

function formatElicitationNotice(params: unknown): string {
    if (!isRecord(params)) {
        return "ACP agent requested interactive user input (elicitation cancelled).";
    }
    const message = asString(params.message)?.trim();
    const schema = isRecord(params.requestedSchema) ? params.requestedSchema : undefined;
    const properties = schema && isRecord(schema.properties) ? schema.properties : undefined;
    const titles: string[] = [];
    if (properties) {
        for (const [key, field] of Object.entries(properties)) {
            if (key.endsWith("_other")) continue;
            if (isRecord(field)) {
                const title = asString(field.title)?.trim();
                if (title) titles.push(title);
            }
        }
    }
    if (titles.length > 0) {
        return `ACP agent asked: ${titles.join(" / ")} (interactive elicitation is not supported in this turn).`;
    }
    if (message) {
        return `ACP agent requested input: ${message} (interactive elicitation is not supported in this turn).`;
    }
    return "ACP agent requested interactive user input (elicitation cancelled).";
}

interface ParsedElicitationRequest {
    readonly prompt: string;
    readonly header?: string;
    readonly options?: readonly UserQuestionOption[];
    readonly multiSelect?: boolean;
}

function parseSchemaFieldOptions(field: Record<string, unknown>): {
    readonly options?: readonly UserQuestionOption[];
    readonly multiSelect?: boolean;
} {
    const parseEnumList = (
        rawEnum: unknown,
        rawNames?: unknown,
    ): UserQuestionOption[] | undefined => {
        if (!Array.isArray(rawEnum)) return undefined;
        const names = Array.isArray(rawNames) ? rawNames : undefined;
        const opts: UserQuestionOption[] = [];
        for (let i = 0; i < rawEnum.length; i += 1) {
            const val = rawEnum[i];
            if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") {
                continue;
            }
            const id = String(val);
            const labelRaw = names?.[i];
            const label = typeof labelRaw === "string" && labelRaw.trim() ? labelRaw.trim() : id;
            opts.push({ id, label });
        }
        return opts.length > 0 ? opts : undefined;
    };

    const parseOneOfList = (rawList: unknown): UserQuestionOption[] | undefined => {
        if (!Array.isArray(rawList)) return undefined;
        const opts: UserQuestionOption[] = [];
        for (const item of rawList) {
            if (!isRecord(item)) continue;
            const constVal = item.const;
            if (
                typeof constVal !== "string" &&
                typeof constVal !== "number" &&
                typeof constVal !== "boolean"
            ) {
                continue;
            }
            const id = String(constVal);
            const label = asString(item.title)?.trim() || id;
            const description = asString(item.description)?.trim();
            opts.push({
                id,
                label,
                ...(description ? { description } : {}),
            });
        }
        return opts.length > 0 ? opts : undefined;
    };

    const directEnum = parseEnumList(field.enum, field.enumNames);
    if (directEnum) return { options: directEnum };

    const directOneOf = parseOneOfList(field.oneOf) ?? parseOneOfList(field.anyOf);
    if (directOneOf) return { options: directOneOf };

    if (isRecord(field.items)) {
        const itemEnum = parseEnumList(field.items.enum, field.items.enumNames);
        if (itemEnum) return { options: itemEnum, multiSelect: true };
        const itemOneOf = parseOneOfList(field.items.oneOf) ?? parseOneOfList(field.items.anyOf);
        if (itemOneOf) return { options: itemOneOf, multiSelect: true };
    }

    return {};
}

function parseElicitationRequest(params: unknown): ParsedElicitationRequest {
    if (!isRecord(params)) {
        return { prompt: "Agent requested input" };
    }
    const message = asString(params.message)?.trim();
    const schema = isRecord(params.requestedSchema) ? params.requestedSchema : undefined;
    const properties = schema && isRecord(schema.properties) ? schema.properties : undefined;
    const titles: string[] = [];
    let extractedOptions: readonly UserQuestionOption[] | undefined;
    let multiSelect: boolean | undefined;

    if (properties) {
        for (const [key, field] of Object.entries(properties)) {
            if (key.endsWith("_other")) continue;
            if (!isRecord(field)) continue;
            const title = asString(field.title)?.trim();
            const description = asString(field.description)?.trim();
            if (title) {
                titles.push(description ? `${title}: ${description}` : title);
            } else if (description) {
                titles.push(description);
            }
            if (!extractedOptions) {
                const parsedOpts = parseSchemaFieldOptions(field);
                if (parsedOpts.options) {
                    extractedOptions = parsedOpts.options;
                    multiSelect = parsedOpts.multiSelect;
                }
            }
        }
    }

    const prompt = titles.length > 0 ? titles.join("\n") : message || "Agent requested input";
    const header = titles.length > 0 && message && message !== prompt ? message : undefined;

    return {
        prompt,
        ...(header ? { header } : {}),
        ...(extractedOptions ? { options: extractedOptions } : {}),
        ...(multiSelect ? { multiSelect } : {}),
    };
}

class WarmAcpProcessHandle implements WarmProcessHandle {
    readonly child: ManagedChildProcess;
    readonly rpc: StdioJsonRpcClient;
    readonly abortGraceMs: number;
    readonly stderrDecoder = new StringDecoder("utf8");
    stderrBuffer = "";
    exited = false;
    closed = false;
    sessionId?: string;
    isAgySession: boolean;
    canSteer = false;
    supportsImagePrompt = false;
    agentCapabilities: Record<string, unknown> = {};
    sessionState: AcpSessionState = {
        availableModels: [],
        hasModelsField: false,
        availableModes: [],
        hasModesField: false,
        configOptions: [],
    };
    currentModeId?: string;
    onProcessExit?: (error: Error) => void;

    constructor(
        child: ManagedChildProcess,
        rpc: StdioJsonRpcClient,
        isAgyCmd: boolean,
        abortGraceMs: number,
    ) {
        this.child = child;
        this.rpc = rpc;
        this.isAgySession = isAgyCmd;
        this.abortGraceMs = abortGraceMs;

        child.stderr?.on("data", (chunk: Buffer | string) => {
            if (this.stderrBuffer.length < 16_384) {
                this.stderrBuffer +=
                    typeof chunk === "string" ? chunk : this.stderrDecoder.write(chunk);
            }
        });

        child.once("error", (error) => {
            this.exited = true;
            this.onProcessExit?.(error);
            this.rpc.close(error);
        });

        child.once("close", (code, signal) => {
            this.exited = true;
            if (this.stderrBuffer.length < 16_384) {
                this.stderrBuffer += this.stderrDecoder.end();
            }
            const detail =
                this.stderrBuffer.trim() ||
                (signal
                    ? `ACP process terminated by signal ${signal}`
                    : `ACP process exited with code ${code ?? -1}`);
            const err = new Error(detail);
            this.onProcessExit?.(err);
            this.rpc.close(err);
        });
    }

    isAlive(): boolean {
        return (
            !this.exited &&
            !this.closed &&
            !this.child.killed &&
            this.child.exitCode === null &&
            (this.child.signalCode === undefined || this.child.signalCode === null)
        );
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.onProcessExit = undefined;
        this.rpc.close();
        if (!this.exited) {
            terminateChildProcess(this.child, this.abortGraceMs);
        }
    }
}

function buildWarmProcessFingerprint(params: {
    readonly instanceId: string;
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly executionMode: string;
    readonly approvalProfile?: ApprovalProfile;
    readonly mcpBridge?: DriverMcpInjection;
    readonly model?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly strictKeepWebSearch?: boolean;
}): string {
    const sortedHeaders = params.mcpBridge?.headers
        ? Object.entries(params.mcpBridge.headers).sort(([a], [b]) => a.localeCompare(b))
        : undefined;
    return JSON.stringify({
        instanceId: params.instanceId,
        command: params.command,
        args: params.args,
        cwd: params.cwd,
        executionMode: params.executionMode,
        approvalProfile: params.approvalProfile ?? "",
        mcpUrl: params.mcpBridge?.endpointUrl ?? "",
        mcpToken: params.mcpBridge?.bearerToken ?? "",
        mcpExposureMode: params.mcpBridge?.exposureMode ?? "",
        mcpServerName: params.mcpBridge?.serverName ?? "",
        ...(sortedHeaders ? { mcpHeaders: sortedHeaders } : {}),
        model: params.model ?? "",
        reasoningEffort: params.reasoningEffort ?? "",
        strictKeepWebSearch:
            params.executionMode === "devshell-strict"
                ? params.strictKeepWebSearch !== false
                : true,
    });
}

export class AcpDriver implements EngineDriver {
    readonly kind = "acp" as const;
    readonly capabilities: DriverCapabilities = ACP_DRIVER_CAPABILITIES;

    private readonly spawner: ProcessSpawner;
    private readonly baseEnv: Readonly<Record<string, string | undefined>>;
    private readonly probeTimeoutMs: number;
    private readonly modelsRefreshTimeoutMs: number;
    private readonly usageProbeTimeoutMs: number;
    private readonly rpcTimeoutMs: number;
    private readonly promptIdleTimeoutMs: number;
    private readonly promptMaxTimeoutMs: number;
    private readonly abortGraceMs: number;
    private readonly activeTurns = new Map<string, ActiveAcpTurn>();
    readonly #warmPool: WarmProcessPool<WarmAcpProcessHandle>;

    constructor(options: AcpDriverOptions = {}) {
        this.spawner = options.spawner ?? defaultProcessSpawner;
        this.baseEnv = options.baseEnv ?? process.env;
        this.probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
        this.modelsRefreshTimeoutMs =
            options.modelsRefreshTimeoutMs ?? AGY_MODELS_REFRESH_TIMEOUT_MS;
        this.usageProbeTimeoutMs = options.usageProbeTimeoutMs ?? AGY_USAGE_PROBE_TIMEOUT_MS;
        this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
        this.promptIdleTimeoutMs = options.promptIdleTimeoutMs ?? DEFAULT_PROMPT_IDLE_TIMEOUT_MS;
        this.promptMaxTimeoutMs = options.promptMaxTimeoutMs ?? DEFAULT_PROMPT_MAX_TIMEOUT_MS;
        this.abortGraceMs = options.abortGraceMs ?? 2_000;
        const poolingDisabled = options.warmProcessIdleTtlMs === 0;
        this.#warmPool = new WarmProcessPool<WarmAcpProcessHandle>({
            idleTtlMs: options.warmProcessIdleTtlMs,
            ...(poolingDisabled ? { maxSize: 0 } : {}),
        });
    }

    async probe(instance: DriverInstanceConfig, signal?: AbortSignal): Promise<DriverHealthStatus> {
        if (!instance.command) {
            return {
                available: false,
                installed: false,
                status: "error",
                detail: "ACP driver instance requires command",
            };
        }
        const env = buildChildEnv(this.baseEnv, instance);
        const health = await probeCliBinary(this.spawner, instance.command, env, {
            timeoutMs: this.probeTimeoutMs,
            signal,
            models: instance.models,
            graceMs: this.abortGraceMs,
        });

        if (!health.available) {
            return {
                ...health,
                installed: false,
                status: "error",
            };
        }

        const merged = mergeModelDescriptors([], instance.models);

        if (isAgyCommand(instance.command)) {
            return {
                ...health,
                installed: true,
                status: "ready",
                ...(merged.models.length > 0 ? { models: merged.models } : {}),
                ...(merged.modelDescriptors.length > 0
                    ? { modelDescriptors: merged.modelDescriptors }
                    : {}),
                modes: [...AGY_DEFAULT_MODES],
                reasoningLevels: [...ACP_REASONING_LEVELS],
            };
        }

        return {
            ...health,
            installed: true,
            status: "ready",
            ...(merged.models.length > 0 ? { models: merged.models } : {}),
            ...(merged.modelDescriptors.length > 0
                ? { modelDescriptors: merged.modelDescriptors }
                : {}),
        };
    }

    async refreshModels(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly ModelDescriptor[]> {
        if (!instance.command || !isAgyCommand(instance.command)) {
            return mergeModelDescriptors([], instance.models).modelDescriptors;
        }
        const env = buildChildEnv(this.baseEnv, instance);
        const capture = await runCliCaptureStdout(this.spawner, instance.command, ["models"], env, {
            timeoutMs: this.modelsRefreshTimeoutMs,
            signal,
            graceMs: this.abortGraceMs,
        });
        const discovered = capture.ok ? parseAgyModelsOutput(capture.stdout) : [];
        return mergeModelDescriptors(discovered, instance.models).modelDescriptors;
    }

    async probeUsage(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<DriverUsageLimits> {
        const checkedAt = new Date().toISOString();
        if (!instance.command || !isAgyCommand(instance.command)) {
            return {
                checkedAt,
                windows: [],
                source: "active_probe",
                unsupported: true,
                message: "ACP agent does not expose CLI usage quota probing.",
            };
        }

        const env = buildChildEnv(this.baseEnv, instance);
        const jsonCapture = await runCliCaptureStdout(
            this.spawner,
            instance.command,
            ["usage", "--json"],
            env,
            {
                timeoutMs: this.usageProbeTimeoutMs,
                signal,
                graceMs: this.abortGraceMs,
            },
        );

        if (jsonCapture.ok) {
            const parsedJson = parseAgyUsageJsonOutput(jsonCapture.stdout, checkedAt);
            if (parsedJson !== undefined) {
                return parsedJson;
            }
            return parseAgyUsageOutput(jsonCapture.stdout, checkedAt);
        }

        // Fall back to legacy TSV output ONLY when `--json` flag is rejected as unsupported.
        if (isUnsupportedJsonFlagError(jsonCapture.stderr, jsonCapture.error ?? "")) {
            const tsvCapture = await runCliCaptureStdout(
                this.spawner,
                instance.command,
                ["usage"],
                env,
                {
                    timeoutMs: this.usageProbeTimeoutMs,
                    signal,
                    graceMs: this.abortGraceMs,
                },
            );
            if (tsvCapture.ok) {
                return parseAgyUsageOutput(tsvCapture.stdout, checkedAt);
            }
            return this.formatAgyUsageProbeFailure(tsvCapture.stderr, tsvCapture.error, checkedAt);
        }

        return this.formatAgyUsageProbeFailure(jsonCapture.stderr, jsonCapture.error, checkedAt);
    }

    private formatAgyUsageProbeFailure(
        stderr: string,
        errorText: string | undefined,
        checkedAt: string,
    ): DriverUsageLimits {
        const combined = `${stderr}\n${errorText ?? ""}`.trim();
        const detail = stderr.trim() || errorText?.trim() || "Failed to probe agy usage";

        if (/please sign in|not signed in|unauthenticated/iu.test(combined)) {
            return {
                checkedAt,
                windows: [],
                source: "active_probe",
                unsupported: true,
                message: "Sign in with Google to see Antigravity limits.",
            };
        }

        if (/unexpected argument "usage"|unknown command "usage"/iu.test(combined)) {
            return {
                checkedAt,
                windows: [],
                source: "active_probe",
                unsupported: true,
                message: `Update Antigravity to ${AGY_USAGE_MIN_VERSION} or newer to see limits.`,
            };
        }

        if (isRateLimitStderr(stderr, errorText ?? "")) {
            const checkedAtMs = Date.parse(checkedAt);
            const retryAfterMs = parseRetryAfterMs(combined) ?? DEFAULT_RATE_LIMIT_BACKOFF_MS;
            const backoffUntil = Number.isFinite(checkedAtMs)
                ? new Date(checkedAtMs + retryAfterMs).toISOString()
                : undefined;
            return {
                checkedAt,
                ...(backoffUntil !== undefined ? { backoffUntil } : {}),
                windows: [],
                source: "active_probe",
                message: detail,
            };
        }

        return {
            checkedAt,
            windows: [],
            source: "active_probe",
            message: detail,
        };
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        if (context.signal.aborted) {
            return { status: "aborted" };
        }

        if (!instance.command) {
            return {
                status: "failed",
                error: "ACP driver instance requires command",
            };
        }

        const isDevShellStrict =
            context.thread.executionMode === "devshell-strict" ||
            context.capabilityBoundary?.executionMode === "devshell-strict" ||
            context.thread.capabilityBoundary?.executionMode === "devshell-strict";
        const effectiveExecutionMode = isDevShellStrict
            ? "devshell-strict"
            : (context.capabilityBoundary?.executionMode ??
              context.thread.capabilityBoundary?.executionMode ??
              context.thread.executionMode);
        const isDevShellDisabled = effectiveExecutionMode === "devshell-disabled";
        const effectiveMcpBridge = isDevShellDisabled ? undefined : context.mcpBridge;
        const keepWebSearch = context.strictKeepWebSearch !== false;

        const isAgyCmd = isAgyCommand(instance.command);
        if (isDevShellStrict && !isAgyCmd) {
            return {
                status: "failed",
                error: 'Driver "acp" only supports "devshell-strict" mode with Antigravity ("agy")',
            };
        }

        const env = buildChildEnv(this.baseEnv, instance);
        const cwd = context.thread.target.worktree?.path ?? context.thread.target.path;
        const sessionCwd = cwd || process.cwd();
        const rawArgs = [...(instance.args ?? [])];
        const args = isAgyCmd && !rawArgs.includes("acp") ? ["acp", ...rawArgs] : [...rawArgs];

        if (isDevShellStrict && isAgyCmd) {
            try {
                const agentName = await ensureManagedAgyStrictAgent(
                    keepWebSearch,
                    env.HOME || this.baseEnv.HOME || undefined,
                );
                if (!hasExplicitAgentArg(rawArgs)) {
                    args.push("--agent", agentName);
                }
            } catch (error) {
                return {
                    status: "failed",
                    error: `Failed to prepare managed Antigravity strict agent: ${error instanceof Error ? error.message : String(error)}`,
                };
            }
        }

        const effectiveApprovalProfile =
            context.approvalProfile ??
            context.thread.approvalProfile ??
            instance.defaultApprovalProfile;
        const effectiveWorkspaceScope =
            context.capabilityBoundary?.workspaceScope ??
            context.thread.capabilityBoundary?.workspaceScope;
        const desiredEffort =
            context.reasoningEffort ??
            context.thread.reasoningEffort ??
            instance.defaultReasoningEffort;
        const desiredModel = context.thread.model ?? instance.model;
        const threadId = context.thread.id;
        const fingerprint = buildWarmProcessFingerprint({
            instanceId: instance.id,
            command: instance.command,
            args,
            cwd: sessionCwd,
            executionMode: effectiveExecutionMode,
            approvalProfile: effectiveApprovalProfile,
            mcpBridge: effectiveMcpBridge,
            model: desiredModel,
            reasoningEffort: desiredEffort,
            strictKeepWebSearch: keepWebSearch,
        });

        const warmCandidate = this.#warmPool.take(threadId, fingerprint);
        let warmHandle: WarmAcpProcessHandle | undefined;
        if (warmCandidate) {
            const expectedSessionId = context.thread.externalSessionId ?? warmCandidate.sessionId;
            if (
                warmCandidate.isAlive() &&
                warmCandidate.sessionId !== undefined &&
                warmCandidate.sessionId === expectedSessionId
            ) {
                warmHandle = warmCandidate;
            } else {
                warmCandidate.close();
            }
        }

        const isWarmHit = warmHandle !== undefined;
        let handle: WarmAcpProcessHandle;
        if (warmHandle) {
            handle = warmHandle;
            handle.stderrBuffer = "";
            context.emit({ type: "startup_phase", phase: "reusing_acp" });
        } else {
            context.emit({ type: "startup_phase", phase: "spawning_acp" });

            let child: ManagedChildProcess;
            try {
                child = this.spawner(instance.command, args, {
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
                    error: "ACP stdio streams are unavailable",
                };
            }

            const freshRpc = new StdioJsonRpcClient(child.stdin, child.stdout, this.rpcTimeoutMs);
            handle = new WarmAcpProcessHandle(child, freshRpc, isAgyCmd, this.abortGraceMs);
        }

        const child = handle.child;
        const rpc = handle.rpc;
        const approvalController = new AbortController();
        let isAgySession = handle.isAgySession;
        let canSteer = handle.canSteer;
        let supportsImagePrompt = handle.supportsImagePrompt;
        let agentCapabilities: Record<string, unknown> = handle.agentCapabilities;
        let sessionState: AcpSessionState = handle.sessionState;
        let promptInFlight = false;
        let externalSessionId = isWarmHit ? handle.sessionId : context.thread.externalSessionId;
        let currentModeId = handle.currentModeId;
        let assistantText = "";
        let tokenUsage: TokenUsage | undefined;
        let aborted = false;
        let releasedToPool = false;
        let suppressUpdates = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let onPromptActivity: (() => void) | undefined;
        let pendingApprovalCount = 0;
        let pausePromptIdleTimer: (() => void) | undefined;
        let resumePromptIdleTimer: (() => void) | undefined;
        const inFlightSteerPrompts: Array<Promise<unknown>> = [];

        const startedTools = new Set<string>();
        const endedTools = new Set<string>();
        const toolStartTimes = new Map<string, number>();
        const toolProgressEmitted = new Map<string, string>();
        const toolIdentities = new Map<
            string,
            { readonly toolName: string; readonly source: ToolCallSource; readonly summary: string }
        >();
        const emittedPlanSignatures = new Map<string, string>();

        const computeIncrementalToolProgress = (
            callId: string,
            rawText: string,
        ): string | undefined => {
            if (!rawText) return undefined;
            const prev = toolProgressEmitted.get(callId) ?? "";
            if (!prev) {
                toolProgressEmitted.set(callId, rawText);
                return rawText;
            }
            if (rawText === prev || prev.startsWith(rawText)) {
                return undefined;
            }
            if (rawText.startsWith(prev)) {
                const delta = rawText.slice(prev.length);
                toolProgressEmitted.set(callId, rawText);
                return delta || undefined;
            }
            toolProgressEmitted.set(callId, prev + rawText);
            return rawText;
        };

        const maybeEmitPlanFromTool = (
            callId: string,
            toolName: string,
            rawInput: unknown,
        ): void => {
            if (!isAcpPlanToolName(toolName)) return;
            const steps = parseAcpPlanSteps(rawInput);
            if (steps === undefined) return;
            const sig = JSON.stringify(steps);
            if (emittedPlanSignatures.get(callId) === sig) return;
            emittedPlanSignatures.set(callId, sig);
            context.emit({
                type: "plan_updated",
                steps,
            });
        };

        let assistantSegment = 0;
        let thinkingSegment = 0;
        let hasAssistantContentInSegment = false;
        let hasThinkingContentInSegment = false;
        const currentAssistantItemId = (): string =>
            assistantSegment === 0
                ? `${context.turnId}:assistant`
                : `${context.turnId}:assistant:${assistantSegment}`;
        const currentThinkingItemId = (): string =>
            thinkingSegment === 0
                ? `${context.turnId}:thinking`
                : `${context.turnId}:thinking:${thinkingSegment}`;
        const rotateMessageSegments = (): void => {
            if (hasAssistantContentInSegment) {
                assistantSegment += 1;
                hasAssistantContentInSegment = false;
            }
            if (hasThinkingContentInSegment) {
                thinkingSegment += 1;
                hasThinkingContentInSegment = false;
            }
        };

        handle.onProcessExit = () => {
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = undefined;
            }
            if (!approvalController.signal.aborted) {
                approvalController.abort();
            }
        };

        rpc.setNotificationHandler((method, params) => {
            onPromptActivity?.();
            if (method !== "session/update" || !isRecord(params)) return;
            const update = isRecord(params.update) ? params.update : params;
            const kind = asString(update.sessionUpdate) ?? asString(update.session_update);

            if (!suppressUpdates) {
                const midTurnUsage = parseTokenUsage(update) ?? parseTokenUsage(params);
                if (midTurnUsage) {
                    tokenUsage = midTurnUsage;
                    context.emit({
                        type: "token_usage",
                        inputTokens: midTurnUsage.inputTokens,
                        outputTokens: midTurnUsage.outputTokens,
                        ...(midTurnUsage.cachedTokens !== undefined
                            ? { cachedTokens: midTurnUsage.cachedTokens }
                            : {}),
                    });
                }
            }

            if (!kind) return;

            if (kind === "available_commands_update") {
                const rawCommands = update.availableCommands ?? update.available_commands;
                if (Array.isArray(rawCommands)) {
                    const commands = parseAvailableCommands(rawCommands);
                    context.emit({
                        type: "available_commands",
                        commands,
                    });
                    if (commands.length > 0) {
                        context.emit({
                            type: "driver_metadata_discovered",
                            commands,
                        });
                    }
                }
                return;
            }

            if (kind === "config_option_update" || kind === "config_options_update") {
                const rawConfigOptions = update.configOptions ?? update.config_options;
                const parsedState = parseAcpSessionState(
                    Array.isArray(rawConfigOptions)
                        ? { configOptions: rawConfigOptions }
                        : isRecord(update.configOption)
                          ? { configOptions: [update.configOption] }
                          : { configOptions: [update] },
                );
                const discovered = extractDiscoveredMetadataFromConfigOptions(
                    parsedState.configOptions,
                );
                if (discovered.models.length > 0 || discovered.modes.length > 0) {
                    context.emit({
                        type: "driver_metadata_discovered",
                        ...(discovered.models.length > 0 ? { models: discovered.models } : {}),
                        ...(discovered.modes.length > 0 ? { modes: discovered.modes } : {}),
                    });
                }
                return;
            }

            if (kind === "current_mode_update") {
                const nextModeId =
                    asString(update.currentModeId) ??
                    asString(update.current_mode_id) ??
                    asString(update.modeId) ??
                    asString(update.mode_id);
                if (nextModeId) {
                    const previousModeId = currentModeId;
                    currentModeId = nextModeId;
                    if (!suppressUpdates && previousModeId !== nextModeId) {
                        context.emit({
                            type: "notice",
                            level: "info",
                            text: `ACP session mode switched to "${nextModeId}".`,
                        });
                    }
                }
                return;
            }

            if (suppressUpdates) return;

            if (kind === "agent_message_chunk") {
                const delta = extractContentText(update.content);
                if (delta) {
                    hasAssistantContentInSegment = true;
                    assistantText += delta;
                    context.emit({
                        type: "assistant_delta",
                        itemId: currentAssistantItemId(),
                        delta,
                    });
                }
                return;
            }

            if (kind === "agent_thought_chunk") {
                const delta = extractContentText(update.content);
                if (delta) {
                    hasThinkingContentInSegment = true;
                    context.emit({
                        type: "thinking_delta",
                        itemId: currentThinkingItemId(),
                        delta,
                    });
                }
                return;
            }

            if (kind === "plan") {
                const steps = parseAcpPlanSteps(update);
                if (steps !== undefined) {
                    context.emit({
                        type: "plan_updated",
                        steps,
                    });
                }
                return;
            }

            if (kind === "tool_call") {
                const callId = asString(update.toolCallId);
                if (!callId) return;
                const identity = extractAcpToolIdentity(update, effectiveMcpBridge);
                toolIdentities.set(callId, identity);
                const input = buildToolStartInput(identity, update.rawInput);

                if (!startedTools.has(callId)) {
                    rotateMessageSegments();
                    startedTools.add(callId);
                    toolStartTimes.set(callId, Date.now());
                    context.emit({
                        type: "tool_start",
                        callId,
                        toolName: identity.toolName,
                        source: identity.source,
                        input,
                    });
                }
                maybeEmitPlanFromTool(callId, identity.toolName, update.rawInput);
                return;
            }

            if (kind === "tool_call_update") {
                const callId = asString(update.toolCallId);
                if (!callId) return;
                const status = asString(update.status);
                const knownIdentity =
                    toolIdentities.get(callId) ??
                    extractAcpToolIdentity(update, effectiveMcpBridge);
                if (!toolIdentities.has(callId)) {
                    toolIdentities.set(callId, knownIdentity);
                }

                if (update.rawInput !== undefined) {
                    maybeEmitPlanFromTool(callId, knownIdentity.toolName, update.rawInput);
                }

                if (status === "completed" || status === "failed" || status === "cancelled") {
                    if (endedTools.has(callId)) return;
                    if (!startedTools.has(callId)) {
                        rotateMessageSegments();
                        startedTools.add(callId);
                        const input = buildToolStartInput(knownIdentity, update.rawInput);
                        context.emit({
                            type: "tool_start",
                            callId,
                            toolName: knownIdentity.toolName,
                            source: knownIdentity.source,
                            input,
                        });
                    }
                    endedTools.add(callId);
                    const startedAt = toolStartTimes.get(callId);
                    toolStartTimes.delete(callId);
                    toolProgressEmitted.delete(callId);
                    toolIdentities.delete(callId);
                    emittedPlanSignatures.delete(callId);
                    const durationMs =
                        startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined;

                    if (status === "completed") {
                        const output = formatRawOutput(update.rawOutput, update.content);
                        context.emit({
                            type: "tool_end",
                            callId,
                            ...(output !== undefined ? { output } : {}),
                            ...(durationMs !== undefined ? { durationMs } : {}),
                        });
                    } else {
                        const errorText =
                            formatRawOutput(update.rawOutput, update.content) ?? `Tool ${status}`;
                        context.emit({
                            type: "tool_end",
                            callId,
                            error: errorText,
                            ...(durationMs !== undefined ? { durationMs } : {}),
                        });
                    }
                    return;
                }

                const rawChunk = formatRawOutput(update.rawOutput, update.content);
                if (rawChunk) {
                    const delta = computeIncrementalToolProgress(callId, rawChunk);
                    if (delta) {
                        if (!startedTools.has(callId)) {
                            rotateMessageSegments();
                            startedTools.add(callId);
                            toolStartTimes.set(callId, Date.now());
                            const input = buildToolStartInput(knownIdentity, update.rawInput);
                            context.emit({
                                type: "tool_start",
                                callId,
                                toolName: knownIdentity.toolName,
                                source: knownIdentity.source,
                                input,
                            });
                        }
                        context.emit({
                            type: "tool_progress",
                            callId,
                            chunk: delta,
                        });
                    }
                }
            }
        });

        rpc.setRequestHandler(async (method, params) => {
            onPromptActivity?.();

            if (method === "elicitation/create") {
                if (aborted || handle.exited || approvalController.signal.aborted) {
                    return { action: "cancel" };
                }
                if (context.requestUserInput) {
                    const parsed = parseElicitationRequest(params);
                    pendingApprovalCount += 1;
                    pausePromptIdleTimer?.();
                    let resp: DriverUserInputResponse;
                    try {
                        resp = await context.requestUserInput({
                            prompt: parsed.prompt,
                            ...(parsed.header ? { header: parsed.header } : {}),
                            source: "driver",
                            ...(parsed.options ? { options: parsed.options } : {}),
                            ...(parsed.multiSelect ? { multiSelect: parsed.multiSelect } : {}),
                            allowFreeText: true,
                        });
                    } catch {
                        resp = { cancelled: true };
                    } finally {
                        pendingApprovalCount = Math.max(0, pendingApprovalCount - 1);
                        if (pendingApprovalCount === 0) {
                            resumePromptIdleTimer?.();
                        }
                    }
                    if (resp.cancelled) {
                        return { action: "cancel" };
                    }
                    const resolvedAnswer =
                        resp.answer && resp.answer.length > 0
                            ? resp.answer
                            : (resp.selectedOptionIds?.join(", ") ?? resp.answer ?? "");
                    return {
                        action: "accept",
                        content: { answer: resolvedAnswer },
                    };
                }
                context.emit({
                    type: "notice",
                    level: "info",
                    text: formatElicitationNotice(params),
                });
                return { action: "cancel" };
            }

            if (method === "session/request_permission") {
                if (aborted || handle.exited || approvalController.signal.aborted) {
                    return { outcome: { outcome: "cancelled" } };
                }

                const payload = isRecord(params) ? params : {};
                const toolCall = isRecord(payload.toolCall) ? payload.toolCall : {};
                const identity = extractAcpToolIdentity(toolCall, effectiveMcpBridge, "permission");
                const options = parsePermissionOptions(payload.options);

                // Native interactive questions (`interaction_*` / `ask_question`) share the
                // permission method but are user choices, NOT tool permission approvals.
                if (isInteractionQuestionRequest(toolCall, identity.toolName)) {
                    const questionText = asString(toolCall.title)?.trim() || identity.summary;
                    if (context.requestUserInput) {
                        const questionOptions: UserQuestionOption[] = options.map((opt) => ({
                            id: opt.optionId,
                            label: opt.name?.trim() || opt.optionId,
                        }));
                        pendingApprovalCount += 1;
                        pausePromptIdleTimer?.();
                        let resp: DriverUserInputResponse;
                        try {
                            resp = await context.requestUserInput({
                                prompt: questionText,
                                source: "driver",
                                ...(questionOptions.length > 0 ? { options: questionOptions } : {}),
                                allowFreeText: true,
                            });
                        } catch {
                            resp = { cancelled: true };
                        } finally {
                            pendingApprovalCount = Math.max(0, pendingApprovalCount - 1);
                            if (pendingApprovalCount === 0) {
                                resumePromptIdleTimer?.();
                            }
                        }
                        if (!resp.cancelled) {
                            const selectedId = resp.selectedOptionIds?.find((id) =>
                                options.some((opt) => opt.optionId === id),
                            );
                            const trimmedAnswer = resp.answer?.trim();
                            const matchedByAnswer =
                                !selectedId && trimmedAnswer
                                    ? options.find(
                                          (opt) =>
                                              opt.optionId === trimmedAnswer ||
                                              opt.name?.trim().toLowerCase() ===
                                                  trimmedAnswer.toLowerCase(),
                                      )?.optionId
                                    : undefined;
                            const chosenOptionId =
                                selectedId ?? matchedByAnswer ?? options[0]?.optionId;
                            if (chosenOptionId) {
                                return {
                                    outcome: { outcome: "selected", optionId: chosenOptionId },
                                };
                            }
                        }
                        return { outcome: { outcome: "cancelled" } };
                    }
                    const optionLabels = options
                        .map((opt) => opt.name?.trim() || opt.optionId)
                        .filter((label) => label.length > 0);
                    const optionSuffix =
                        optionLabels.length > 0 ? ` Options: ${optionLabels.join(", ")}.` : "";
                    context.emit({
                        type: "notice",
                        level: "info",
                        text: `ACP agent asked: ${questionText}.${optionSuffix} (interactive prompts are not supported in this turn).`,
                    });
                    return { outcome: { outcome: "cancelled" } };
                }

                // Defense-in-depth for devshell-strict: reject any non-bridge, non-helper tool
                // automatically without prompting the user.
                if (effectiveExecutionMode === "devshell-strict") {
                    const isBridgeTool = isHarnessMcpPermissionRequest(
                        toolCall,
                        identity.toolName,
                        effectiveMcpBridge,
                    );
                    const isAllowedHelper = isStrictAllowedHelperTool(
                        identity.toolName,
                        keepWebSearch,
                    );
                    if (!isBridgeTool && !isAllowedHelper) {
                        context.emit({
                            type: "notice",
                            level: "warning",
                            text: `Blocked non-DevShell tool "${identity.toolName}" in devshell-strict mode.`,
                        });
                        return selectPermissionOutcome("deny", options);
                    }
                }

                if (isAgySession) {
                    const disposition = evaluateAntigravityPermissionDisposition({
                        profile: effectiveApprovalProfile,
                        currentModeId,
                        toolCall,
                        toolName: identity.toolName,
                        workspaceRoot: sessionCwd,
                        workspaceScope: effectiveWorkspaceScope,
                        mcpBridge: effectiveMcpBridge,
                    });
                    if (disposition === "allow") {
                        return selectPermissionOutcome("approve", options);
                    }
                }

                const input =
                    toolCall.rawInput !== undefined
                        ? toJsonValue(toolCall.rawInput)
                        : toJsonValue(toolCall);

                let decision: ApprovalDecision = "deny";
                pendingApprovalCount += 1;
                pausePromptIdleTimer?.();
                try {
                    decision = await context.requestApproval({
                        source: "driver",
                        toolName: identity.toolName,
                        summary: identity.summary,
                        input,
                        signal: approvalController.signal,
                    });
                } catch {
                    decision = "deny";
                } finally {
                    pendingApprovalCount = Math.max(0, pendingApprovalCount - 1);
                    if (pendingApprovalCount === 0) {
                        resumePromptIdleTimer?.();
                    }
                }

                return selectPermissionOutcome(decision, options);
            }

            throw new JsonRpcError(-32601, `Method not found: ${method}`);
        });

        const performAbort = (): void => {
            if (aborted) return;
            aborted = true;
            if (!approvalController.signal.aborted) {
                approvalController.abort(context.signal.reason);
            }

            if (!handle.exited && externalSessionId) {
                rpc.notify("session/cancel", { sessionId: externalSessionId });
            }

            if (!handle.exited) {
                killTimer = setTimeout(() => {
                    if (!handle.exited) {
                        terminateChildProcess(child, this.abortGraceMs);
                    }
                }, this.abortGraceMs);
                killTimer.unref?.();
            }
        };

        const activeTurn: ActiveAcpTurn = {
            abort: performAbort,
            steer: async (message: string): Promise<boolean> => {
                const trimmed = message.trim();
                if (
                    !trimmed ||
                    !canSteer ||
                    !promptInFlight ||
                    aborted ||
                    handle.exited ||
                    !externalSessionId
                ) {
                    return false;
                }
                onPromptActivity?.();
                try {
                    const steerPromise = rpc
                        .request(
                            "session/prompt",
                            {
                                sessionId: externalSessionId,
                                prompt: [{ type: "text", text: trimmed }],
                            },
                            0,
                        )
                        .catch(() => undefined);
                    inFlightSteerPrompts.push(steerPromise);
                    return true;
                } catch {
                    return false;
                }
            },
        };
        this.activeTurns.set(threadId, activeTurn);

        const onSignalAbort = (): void => {
            performAbort();
        };
        context.signal.addEventListener("abort", onSignalAbort, { once: true });
        if (context.signal.aborted) {
            performAbort();
        }

        try {
            let isNewSession = false;
            let systemAppend: string | undefined;
            let systemPromptSentViaMeta = false;

            const runOptionalSessionMutation = async (
                method: string,
                params: Record<string, unknown>,
                description: string,
            ): Promise<boolean> => {
                try {
                    await rpc.request(method, params);
                    return true;
                } catch (error) {
                    if (aborted || context.signal.aborted || handle.exited) {
                        throw error;
                    }
                    const unsupported = error instanceof JsonRpcError && error.code === -32601;
                    const reason = error instanceof Error ? error.message : String(error);
                    context.emit({
                        type: "notice",
                        level: "warning",
                        text: unsupported
                            ? `ACP agent does not support ${method} (${description}); continuing with agent defaults.`
                            : `Failed to apply ${description} via ${method}: ${reason}`,
                    });
                    return false;
                }
            };

            const syncApprovalProfileMode = async (): Promise<void> => {
                if (!effectiveApprovalProfile || !externalSessionId) return;
                if (sessionState.availableModes.length > 0) {
                    const availableModeIds = sessionState.availableModes.map((mode) => mode.id);
                    const matchedModeId = isAgySession
                        ? resolveAntigravitySessionMode(effectiveApprovalProfile, availableModeIds)
                        : resolveModeIdForApprovalProfile(
                              effectiveApprovalProfile,
                              availableModeIds,
                          );
                    const modeIsAvailable =
                        matchedModeId !== undefined && availableModeIds.includes(matchedModeId);
                    if (modeIsAvailable && matchedModeId !== currentModeId) {
                        const applied = await runOptionalSessionMutation(
                            "session/set_mode",
                            { sessionId: externalSessionId, modeId: matchedModeId },
                            `mode "${matchedModeId}" for approval profile "${effectiveApprovalProfile}"`,
                        );
                        if (applied) {
                            currentModeId = matchedModeId;
                        }
                    }
                } else {
                    const modeConfig = sessionState.configOptions.find(
                        (opt) => opt.category === "mode" || opt.id === "mode",
                    );
                    if (modeConfig && modeConfig.options.length > 0) {
                        const availableModeIds = modeConfig.options.map((choice) => choice.value);
                        const matchedModeValue = isAgySession
                            ? resolveAntigravitySessionMode(
                                  effectiveApprovalProfile,
                                  availableModeIds,
                              )
                            : resolveModeIdForApprovalProfile(
                                  effectiveApprovalProfile,
                                  availableModeIds,
                              );
                        const modeIsAvailable =
                            matchedModeValue !== undefined &&
                            availableModeIds.includes(matchedModeValue);
                        const effectiveCurrentMode = currentModeId ?? modeConfig.currentValue;
                        if (modeIsAvailable && matchedModeValue !== effectiveCurrentMode) {
                            const applied = await runOptionalSessionMutation(
                                "session/set_config_option",
                                {
                                    sessionId: externalSessionId,
                                    configId: modeConfig.id,
                                    value: matchedModeValue,
                                },
                                `mode "${matchedModeValue}" for approval profile "${effectiveApprovalProfile}"`,
                            );
                            if (applied) {
                                currentModeId = matchedModeValue;
                            }
                        }
                    }
                }
            };

            if (!isWarmHit) {
                context.emit({ type: "startup_phase", phase: "initializing_acp" });

                const initResponse = await rpc.request("initialize", {
                    protocolVersion: ACP_PROTOCOL_VERSION,
                    clientCapabilities: {},
                    clientInfo: {
                        name: "portable-devshell-harness",
                        version: "0.1.0",
                    },
                });

                const agentInfo =
                    isRecord(initResponse) && isRecord(initResponse.agentInfo)
                        ? initResponse.agentInfo
                        : undefined;
                const agentName = agentInfo ? asString(agentInfo.name) : undefined;
                const agentVersion = agentInfo ? asString(agentInfo.version) : undefined;
                if (isAgyAgentName(agentName)) {
                    isAgySession = true;
                }
                canSteer = isAgySession && antigravitySteersWithPrompt(agentVersion);

                agentCapabilities =
                    isRecord(initResponse) && isRecord(initResponse.agentCapabilities)
                        ? initResponse.agentCapabilities
                        : {};
                const supportsLoadSession =
                    agentCapabilities.loadSession === true ||
                    agentCapabilities.load_session === true;
                const sessionCapabilities = isRecord(agentCapabilities.sessionCapabilities)
                    ? agentCapabilities.sessionCapabilities
                    : isRecord(agentCapabilities.session_capabilities)
                      ? agentCapabilities.session_capabilities
                      : undefined;
                const supportsResumeSession =
                    (sessionCapabilities !== undefined &&
                        sessionCapabilities.resume !== undefined &&
                        sessionCapabilities.resume !== null &&
                        sessionCapabilities.resume !== false) ||
                    agentCapabilities.resumeSession === true ||
                    agentCapabilities.resume_session === true;
                const mcpCapabilities = isRecord(agentCapabilities.mcpCapabilities)
                    ? agentCapabilities.mcpCapabilities
                    : isRecord(agentCapabilities.mcp_capabilities)
                      ? agentCapabilities.mcp_capabilities
                      : undefined;
                const supportsHttpMcp = mcpCapabilities?.http === true;
                const promptCapabilities = isRecord(agentCapabilities.promptCapabilities)
                    ? agentCapabilities.promptCapabilities
                    : isRecord(agentCapabilities.prompt_capabilities)
                      ? agentCapabilities.prompt_capabilities
                      : undefined;
                supportsImagePrompt = promptCapabilities?.image === true;

                let mcpServers: AcpHttpMcpServer[] = [];
                if (effectiveMcpBridge) {
                    // agy 1.5.22+ does not advertise mcpCapabilities.http: true, yet accepts HTTP MCP servers.
                    if (supportsHttpMcp || isAgySession) {
                        mcpServers = buildAcpMcpServers(effectiveMcpBridge);
                    } else {
                        context.emit({
                            type: "notice",
                            level: "warning",
                            text: "ACP agent does not advertise HTTP MCP support (agentCapabilities.mcpCapabilities.http); omitting DevShell HTTP MCP bridge.",
                        });
                    }
                }

                const effectiveExposureMode = effectiveMcpBridge
                    ? (effectiveMcpBridge.exposureMode ?? "deferred-proxy")
                    : undefined;

                systemAppend = buildDevShellContextBlock({
                    executionMode: effectiveExecutionMode,
                    exposureMode: effectiveExposureMode,
                    mcpToolPrefix: "",
                    target: context.thread.target,
                    attachedEnvironments: context.attachedEnvironments,
                    availableRemoteInstances: context.availableRemoteInstances,
                    enableProgrammaticToolCalling: context.enableProgrammaticToolCalling,
                    strictKeepWebSearch: keepWebSearch,
                    driverKind: "acp",
                    projectInstructions: context.projectInstructions,
                    memorySnippets: context.memorySnippets,
                });

                let sessionMeta: Record<string, unknown> | undefined;
                if (isAgySession) {
                    const parsedAgentVersion = parseAntigravityVersion(agentVersion);
                    const antigravityMeta: Record<string, unknown> = {};
                    if (
                        effectiveMcpBridge &&
                        mcpServers.length > 0 &&
                        (effectiveExposureMode === "eager" ||
                            effectiveExposureMode === "deferred-proxy" ||
                            effectiveExecutionMode === "devshell-strict") &&
                        (parsedAgentVersion === undefined ||
                            compareAntigravityVersions(
                                parsedAgentVersion,
                                EAGER_MCP_SERVERS_RELEASE,
                            ) >= 0)
                    ) {
                        antigravityMeta.eagerMcpServers = [
                            effectiveMcpBridge.serverName || "devshell-harness",
                        ];
                    }
                    if (
                        systemAppend !== undefined &&
                        !isSystemPromptAppendExplicitlyDisabled(agentCapabilities)
                    ) {
                        antigravityMeta.systemPrompt = { append: systemAppend };
                        systemPromptSentViaMeta = true;
                    }
                    if (Object.keys(antigravityMeta).length > 0) {
                        sessionMeta = { antigravity: antigravityMeta };
                    }
                }

                const authMethods = parseAcpAuthMethods(
                    isRecord(initResponse) ? initResponse.authMethods : undefined,
                );
                let authenticated = false;

                const tryAuthenticate = async (ignoreMethodNotFound: boolean): Promise<boolean> => {
                    const methodId = selectAcpAuthMethodId(authMethods, isAgySession);
                    if (!methodId) return false;
                    try {
                        await rpc.request("authenticate", { methodId });
                        authenticated = true;
                        return true;
                    } catch (error) {
                        if (
                            ignoreMethodNotFound &&
                            error instanceof JsonRpcError &&
                            error.code === -32601
                        ) {
                            return false;
                        }
                        throw error;
                    }
                };

                if (isAgySession && authMethods.length > 0) {
                    await tryAuthenticate(true);
                }

                const setupSession = async (): Promise<unknown> => {
                    const existingSessionId = context.thread.externalSessionId;
                    const metaField = sessionMeta !== undefined ? { _meta: sessionMeta } : {};

                    const runResume = async (): Promise<unknown> => {
                        const response = await rpc.request("session/resume", {
                            sessionId: existingSessionId,
                            cwd: sessionCwd,
                            mcpServers,
                            ...metaField,
                        });
                        const resumedId =
                            isRecord(response) && asString(response.sessionId)
                                ? asString(response.sessionId)
                                : existingSessionId;
                        externalSessionId = resumedId;
                        return response;
                    };

                    const runLoad = async (): Promise<unknown> => {
                        suppressUpdates = true;
                        try {
                            const response = await rpc.request("session/load", {
                                sessionId: existingSessionId,
                                cwd: sessionCwd,
                                mcpServers,
                                ...metaField,
                            });
                            const loadedId =
                                isRecord(response) && asString(response.sessionId)
                                    ? asString(response.sessionId)
                                    : existingSessionId;
                            externalSessionId = loadedId;
                            return response;
                        } finally {
                            suppressUpdates = false;
                        }
                    };

                    if (existingSessionId) {
                        if (isAgySession && supportsResumeSession) {
                            try {
                                return await runResume();
                            } catch (error) {
                                if (
                                    error instanceof JsonRpcError &&
                                    error.code === -32601 &&
                                    supportsLoadSession
                                ) {
                                    return await runLoad();
                                }
                                throw error;
                            }
                        }
                        if (supportsLoadSession) {
                            return await runLoad();
                        }
                        if (supportsResumeSession) {
                            return await runResume();
                        }
                    }

                    isNewSession = true;
                    const created = await rpc.request("session/new", {
                        cwd: sessionCwd,
                        mcpServers,
                        ...metaField,
                    });
                    const createdId = isRecord(created) ? asString(created.sessionId) : undefined;
                    if (!createdId) {
                        throw new Error("ACP session/new response did not include sessionId");
                    }
                    externalSessionId = createdId;
                    return created;
                };

                let sessionResponse: unknown;
                try {
                    sessionResponse = await setupSession();
                } catch (error) {
                    if (
                        !authenticated &&
                        error instanceof JsonRpcError &&
                        error.code === -32000 &&
                        (await tryAuthenticate(false))
                    ) {
                        isNewSession = false;
                        sessionResponse = await setupSession();
                    } else {
                        throw error;
                    }
                }

                sessionState = parseAcpSessionState(sessionResponse);
                if (currentModeId === undefined && sessionState.currentModeId !== undefined) {
                    currentModeId = sessionState.currentModeId;
                }

                handle.isAgySession = isAgySession;
                handle.canSteer = canSteer;
                handle.supportsImagePrompt = supportsImagePrompt;
                handle.agentCapabilities = agentCapabilities;
                handle.sessionState = sessionState;
                handle.sessionId = externalSessionId;
                handle.currentModeId = currentModeId;

                const discoveredSessionMeta =
                    extractDiscoveredMetadataFromSessionState(sessionState);
                if (
                    discoveredSessionMeta.models.length > 0 ||
                    discoveredSessionMeta.modes.length > 0
                ) {
                    context.emit({
                        type: "driver_metadata_discovered",
                        ...(discoveredSessionMeta.models.length > 0
                            ? { models: discoveredSessionMeta.models }
                            : {}),
                        ...(discoveredSessionMeta.modes.length > 0
                            ? { modes: discoveredSessionMeta.modes }
                            : {}),
                    });
                }

                if (externalSessionId) {
                    context.emit({
                        type: "external_session",
                        externalSessionId,
                    });
                }

                if (aborted) {
                    return {
                        status: "aborted",
                        externalSessionId,
                    };
                }

                if (externalSessionId) {
                    const modelConfig = sessionState.configOptions.find(
                        (opt) => opt.category === "model" || opt.id === "model",
                    );
                    if (modelConfig) {
                        const targetModel =
                            desiredModel ?? (isAgySession ? modelConfig.currentValue : undefined);
                        if (targetModel) {
                            const concreteModelValue = resolveConcreteAcpModelId(
                                targetModel,
                                desiredEffort,
                                modelConfig.options.map((choice) => choice.value),
                            );
                            // agy can advertise a current model it has not bound yet; always resend!
                            if (isAgySession || concreteModelValue !== modelConfig.currentValue) {
                                await runOptionalSessionMutation(
                                    "session/set_config_option",
                                    {
                                        sessionId: externalSessionId,
                                        configId: modelConfig.id,
                                        value: concreteModelValue,
                                    },
                                    `model "${concreteModelValue}"`,
                                );
                            }
                        }
                    } else if (sessionState.hasModelsField && desiredModel) {
                        const concreteModelId = resolveConcreteAcpModelId(
                            desiredModel,
                            desiredEffort,
                            sessionState.availableModels.map((m) => m.modelId),
                        );
                        if (isAgySession || concreteModelId !== sessionState.currentModelId) {
                            await runOptionalSessionMutation(
                                "session/set_model",
                                { sessionId: externalSessionId, modelId: concreteModelId },
                                `model "${concreteModelId}"`,
                            );
                        }
                    }
                }

                await syncApprovalProfileMode();

                if (desiredEffort && externalSessionId) {
                    const effortConfig = sessionState.configOptions.find(
                        (opt) =>
                            opt.category === "thought_level" ||
                            opt.category === "reasoning_effort" ||
                            opt.id === "thought_level" ||
                            opt.id === "reasoning_effort" ||
                            opt.id === "reasoningEffort",
                    );
                    if (effortConfig && effortConfig.options.length > 0) {
                        const lowerEffort = desiredEffort.toLowerCase();
                        const matchedChoice = effortConfig.options.find(
                            (choice) => choice.value.toLowerCase() === lowerEffort,
                        );
                        if (matchedChoice && matchedChoice.value !== effortConfig.currentValue) {
                            await runOptionalSessionMutation(
                                "session/set_config_option",
                                {
                                    sessionId: externalSessionId,
                                    configId: effortConfig.id,
                                    value: matchedChoice.value,
                                },
                                `reasoning effort "${matchedChoice.value}"`,
                            );
                        }
                    }
                }
            } else {
                if (externalSessionId) {
                    context.emit({
                        type: "external_session",
                        externalSessionId,
                    });
                }
                if (aborted) {
                    return {
                        status: "aborted",
                        externalSessionId,
                    };
                }
                await syncApprovalProfileMode();
            }

            if (aborted) {
                return {
                    status: "aborted",
                    externalSessionId,
                };
            }

            const shouldPrependContext =
                isNewSession &&
                systemAppend !== undefined &&
                !(systemPromptSentViaMeta && antigravityAppendsSystemPrompt(agentCapabilities));
            const promptText = shouldPrependContext
                ? `${systemAppend}\n\n${context.inputText}`
                : context.inputText;
            const promptBlocks = await buildAcpPromptBlocks(promptText, context.attachments, {
                supportsImage: supportsImagePrompt,
            });

            const runGuardedPrompt = async (): Promise<unknown> => {
                promptInFlight = true;
                let idleTimer: ReturnType<typeof setTimeout> | undefined;
                let maxTimer: ReturnType<typeof setTimeout> | undefined;
                let timedOut = false;

                const clearWatchdogs = (): void => {
                    if (idleTimer !== undefined) {
                        clearTimeout(idleTimer);
                        idleTimer = undefined;
                    }
                    if (maxTimer !== undefined) {
                        clearTimeout(maxTimer);
                        maxTimer = undefined;
                    }
                    onPromptActivity = undefined;
                    pausePromptIdleTimer = undefined;
                    resumePromptIdleTimer = undefined;
                };

                const timeoutPromise = new Promise<never>((_resolve, reject) => {
                    const triggerTimeout = (label: string, ms: number): void => {
                        if (timedOut) return;
                        timedOut = true;
                        clearWatchdogs();
                        reject(new Error(`ACP session/prompt ${label} timed out after ${ms}ms`));
                        if (!handle.exited && externalSessionId) {
                            rpc.notify("session/cancel", { sessionId: externalSessionId });
                        }
                        if (!handle.exited) {
                            terminateChildProcess(child, this.abortGraceMs);
                        }
                    };

                    const armIdleTimer = (): void => {
                        if (idleTimer !== undefined) {
                            clearTimeout(idleTimer);
                            idleTimer = undefined;
                        }
                        if (this.promptIdleTimeoutMs > 0 && pendingApprovalCount === 0) {
                            idleTimer = setTimeout(
                                () => triggerTimeout("idle", this.promptIdleTimeoutMs),
                                this.promptIdleTimeoutMs,
                            );
                            idleTimer.unref?.();
                        }
                    };

                    onPromptActivity = (): void => {
                        if (!timedOut && pendingApprovalCount === 0) {
                            armIdleTimer();
                        }
                    };

                    pausePromptIdleTimer = (): void => {
                        if (idleTimer !== undefined) {
                            clearTimeout(idleTimer);
                            idleTimer = undefined;
                        }
                    };

                    resumePromptIdleTimer = (): void => {
                        if (!timedOut) {
                            armIdleTimer();
                        }
                    };

                    armIdleTimer();
                    if (this.promptMaxTimeoutMs > 0) {
                        maxTimer = setTimeout(
                            () => triggerTimeout("max", this.promptMaxTimeoutMs),
                            this.promptMaxTimeoutMs,
                        );
                        maxTimer.unref?.();
                    }
                });

                const primaryPromise = rpc.request(
                    "session/prompt",
                    {
                        sessionId: externalSessionId,
                        prompt: promptBlocks,
                    },
                    0,
                );
                // Prevent unhandled rejection if timeoutPromise wins first.
                primaryPromise.catch(() => undefined);

                try {
                    const response = await Promise.race([primaryPromise, timeoutPromise]);
                    // If steering prompts were dispatched mid-turn, wait for them to finish too
                    // (bounded by the same watchdogs).
                    while (
                        inFlightSteerPrompts.length > 0 &&
                        !aborted &&
                        !handle.exited &&
                        !timedOut
                    ) {
                        const pending = inFlightSteerPrompts.splice(0);
                        await Promise.race([Promise.allSettled(pending), timeoutPromise]);
                    }
                    return response;
                } finally {
                    promptInFlight = false;
                    clearWatchdogs();
                }
            };

            const promptResponse = await runGuardedPrompt();

            const parsedUsage = parseTokenUsage(promptResponse);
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

            const stopReason = isRecord(promptResponse)
                ? asString(promptResponse.stopReason)
                : undefined;

            if (aborted || stopReason === "cancelled") {
                return {
                    status: "aborted",
                    assistantText: assistantText || undefined,
                    externalSessionId,
                    tokenUsage,
                };
            }

            if (
                !aborted &&
                !context.signal.aborted &&
                !handle.exited &&
                externalSessionId &&
                handle.isAlive()
            ) {
                await rpc.drainServerRequests();
                if (!aborted && !context.signal.aborted && !handle.exited && handle.isAlive()) {
                    handle.sessionId = externalSessionId;
                    handle.currentModeId = currentModeId;
                    handle.sessionState = sessionState;
                    handle.onProcessExit = undefined;
                    rpc.setNotificationHandler(() => {
                        // Idle warm process: ignore late notifications until next turn binds its handler.
                    });
                    rpc.setRequestHandler(async (method) => {
                        throw new JsonRpcError(
                            -32601,
                            `No active turn to handle request: ${method}`,
                        );
                    });
                    this.#warmPool.release(threadId, fingerprint, handle);
                    releasedToPool = true;
                }
            }

            return {
                status: "completed",
                assistantText: assistantText || undefined,
                externalSessionId,
                tokenUsage,
            };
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
            if (!releasedToPool) {
                handle.close();
            }
        }
    }

    async steer(threadId: string, message: string): Promise<boolean> {
        const active = this.activeTurns.get(threadId);
        if (!active?.steer) return false;
        return await active.steer(message);
    }

    async abort(threadId: string): Promise<void> {
        const active = this.activeTurns.get(threadId);
        if (active) {
            active.abort();
        }
        await this.#warmPool.evict(threadId);
    }

    async dispose(): Promise<void> {
        for (const active of this.activeTurns.values()) {
            active.abort();
        }
        await this.#warmPool.disposeAll();
    }
}
