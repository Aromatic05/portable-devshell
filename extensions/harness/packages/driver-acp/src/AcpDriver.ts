import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";

import type {
    ApprovalDecision,
    ApprovalProfile,
    AttachmentRecord,
    DriverCapabilities,
    DriverInstanceConfig,
    DriverUsageLimits,
    JsonObject,
    MemoryRecord,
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

export const ACP_PROTOCOL_VERSION = 1;

export const ACP_DRIVER_CAPABILITIES: DriverCapabilities = {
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

const AGY_DEFAULT_MODES: readonly string[] = ["plan", "accept-edits", "auto"];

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

const AGY_MODELS_REFRESH_TIMEOUT_MS = 20_000;
const AGY_USAGE_PROBE_TIMEOUT_MS = 15_000;
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
const DATA_URL_BASE64_REGEX = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/u;

const APPROVAL_PROFILE_MODE_CANDIDATES: Readonly<Record<ApprovalProfile, readonly string[]>> = {
    plan: ["plan"],
    supervised: ["default", "ask"],
    "workspace-auto": ["accept-edits", "acceptEdits", "accept_edits"],
    "full-auto": ["auto", "yolo", "bypass-permissions", "bypassPermissions"],
};

export interface AcpDriverOptions {
    spawner?: ProcessSpawner;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs?: number;
    modelsRefreshTimeoutMs?: number;
    usageProbeTimeoutMs?: number;
    rpcTimeoutMs?: number;
    abortGraceMs?: number;
}

interface ActiveAcpTurn {
    abort: () => void;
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
}

function groupEffortSuffixedModels(entries: readonly RawModelEntry[]): ModelDescriptor[] {
    interface ModelGroup {
        readonly stem: string;
        baseLabel?: string;
        description?: string;
        readonly efforts: Set<ReasoningEffort>;
        readonly rawEntries: RawModelEntry[];
        hasBaseExact: boolean;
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
        });
    }

    return descriptors;
}

export function parseAgyModelsOutput(stdout: string): ModelDescriptor[] {
    const rawEntries: RawModelEntry[] = [];
    const seen = new Set<string>();
    const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u;

    for (const rawLine of stdout.split("\n")) {
        const line = stripTerminalNoise(rawLine);
        if (!line) continue;
        if (line.toLowerCase().startsWith("fetching ")) continue;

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
        });
    }

    return groupEffortSuffixedModels(rawEntries);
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
    if (availableIds.length === 0 || availableIds.includes(desiredModel)) {
        return desiredModel;
    }
    if (desiredEffort) {
        const exactVariant = `${desiredModel}-${desiredEffort}`;
        const matched = availableIds.find((id) => id.toLowerCase() === exactVariant.toLowerCase());
        if (matched) return matched;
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
): Promise<JsonObject[]> {
    const blocks: JsonObject[] = [{ type: "text", text: promptText }];
    if (!attachments || attachments.length === 0) {
        return blocks;
    }

    for (const attachment of attachments) {
        const isImage = attachment.mimeType.toLowerCase().startsWith("image/");
        if (isImage) {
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

function buildNewSessionContextBlock(
    projectInstructions?: string,
    memorySnippets?: readonly MemoryRecord[],
): string | undefined {
    const sections: string[] = [];

    const trimmedInstructions = projectInstructions?.trim();
    if (trimmedInstructions) {
        sections.push(`## Project Instructions\n${trimmedInstructions}`);
    }

    if (memorySnippets && memorySnippets.length > 0) {
        const renderedMemories = memorySnippets.map((record) => {
            const tagLine = record.tags.length > 0 ? ` [${record.tags.join(", ")}]` : "";
            return `### [${record.scope}/${record.key}] ${record.title}${tagLine}\n${record.content.trim()}`;
        });
        sections.push(`## Shared Memory\n${renderedMemories.join("\n\n")}`);
    }

    if (sections.length === 0) return undefined;
    return `<devshell_context>\n${sections.join("\n\n")}\n</devshell_context>`;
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
        return asString(content.text) ?? "";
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

function formatRawOutput(rawOutput: unknown, content: unknown): string | undefined {
    const contentText = extractContentText(content);
    if (contentText) return contentText;
    if (rawOutput === undefined || rawOutput === null) return undefined;
    if (typeof rawOutput === "string") return rawOutput;
    return JSON.stringify(toJsonValue(rawOutput));
}

function buildAcpMcpServers(mcpBridge?: DriverMcpInjection): AcpHttpMcpServer[] {
    if (!mcpBridge) return [];

    const headers: AcpHttpHeader[] = [];
    if (mcpBridge.headers) {
        for (const [name, value] of Object.entries(mcpBridge.headers)) {
            if (name.toLowerCase() !== "authorization") {
                headers.push({ name, value });
            }
        }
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

function isRejectPermissionOption(option: AcpPermissionOption): boolean {
    return option.kind !== undefined && option.kind.startsWith("reject_");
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
        const chosen =
            findByKind(preferredKinds) ?? options.find((opt) => !isRejectPermissionOption(opt));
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
    const usage = isRecord(raw.usage) ? raw.usage : raw;
    if (!isRecord(usage)) return undefined;
    const inputTokens = asNumber(usage.inputTokens) ?? asNumber(usage.input_tokens);
    const outputTokens = asNumber(usage.outputTokens) ?? asNumber(usage.output_tokens);
    if (inputTokens === undefined && outputTokens === undefined) return undefined;
    const cachedTokens = asNumber(usage.cachedTokens) ?? asNumber(usage.cached_tokens);
    return {
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    };
}

function resolveToolSource(toolName: string, mcpBridge?: DriverMcpInjection): ToolCallSource {
    if (mcpBridge && toolName.startsWith(`${mcpBridge.serverName}:`)) {
        return "bridge";
    }
    if (mcpBridge && toolName.startsWith(`mcp__${mcpBridge.serverName}__`)) {
        return "bridge";
    }
    if (toolName.startsWith("mcp__")) {
        return "mcp";
    }
    return "builtin";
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
    private readonly abortGraceMs: number;
    private readonly activeTurns = new Map<string, ActiveAcpTurn>();

    constructor(options: AcpDriverOptions = {}) {
        this.spawner = options.spawner ?? defaultProcessSpawner;
        this.baseEnv = options.baseEnv ?? process.env;
        this.probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
        this.modelsRefreshTimeoutMs =
            options.modelsRefreshTimeoutMs ?? AGY_MODELS_REFRESH_TIMEOUT_MS;
        this.usageProbeTimeoutMs = options.usageProbeTimeoutMs ?? AGY_USAGE_PROBE_TIMEOUT_MS;
        this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
        this.abortGraceMs = options.abortGraceMs ?? 2_000;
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
        const capture = await runCliCaptureStdout(this.spawner, instance.command, ["usage"], env, {
            timeoutMs: this.usageProbeTimeoutMs,
            signal,
            graceMs: this.abortGraceMs,
        });
        if (!capture.ok) {
            return {
                checkedAt,
                windows: [],
                source: "active_probe",
                message: capture.error ?? "Failed to probe agy usage",
            };
        }

        return parseAgyUsageOutput(capture.stdout, checkedAt);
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

        if (context.thread.executionMode === "devshell-strict") {
            return {
                status: "failed",
                error: 'Driver "acp" does not support disabling built-in tools required for "devshell-strict" mode',
            };
        }

        const env = buildChildEnv(this.baseEnv, instance);
        const cwd = context.thread.target.worktree?.path ?? context.thread.target.path;
        const args = [...(instance.args ?? [])];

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

        const rpc = new StdioJsonRpcClient(child.stdin, child.stdout, this.rpcTimeoutMs);
        const approvalController = new AbortController();
        const stderrDecoder = new StringDecoder("utf8");
        let stderrBuffer = "";
        let externalSessionId = context.thread.externalSessionId;
        let currentModeId: string | undefined;
        let assistantText = "";
        let tokenUsage: TokenUsage | undefined;
        let aborted = false;
        let exited = false;
        let suppressUpdates = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;

        const startedTools = new Set<string>();
        const endedTools = new Set<string>();
        const toolStartTimes = new Map<string, number>();

        const assistantItemId = `${context.turnId}:assistant`;
        const thinkingItemId = `${context.turnId}:thinking`;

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
                    ? `ACP process terminated by signal ${signal}`
                    : `ACP process exited with code ${code ?? -1}`);
            rpc.close(new Error(detail));
        });

        rpc.setNotificationHandler((method, params) => {
            if (method !== "session/update" || !isRecord(params)) return;
            const update = isRecord(params.update) ? params.update : params;
            const kind = asString(update.sessionUpdate) ?? asString(update.session_update);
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
                    assistantText += delta;
                    context.emit({
                        type: "assistant_delta",
                        itemId: assistantItemId,
                        delta,
                    });
                }
                return;
            }

            if (kind === "agent_thought_chunk") {
                const delta = extractContentText(update.content);
                if (delta) {
                    context.emit({
                        type: "thinking_delta",
                        itemId: thinkingItemId,
                        delta,
                    });
                }
                return;
            }

            if (kind === "tool_call") {
                const callId = asString(update.toolCallId);
                if (!callId) return;
                const toolName = asString(update.title) ?? asString(update.kind) ?? "tool_call";
                const input = update.rawInput !== undefined ? toJsonValue(update.rawInput) : {};

                if (!startedTools.has(callId)) {
                    startedTools.add(callId);
                    toolStartTimes.set(callId, Date.now());
                    context.emit({
                        type: "tool_start",
                        callId,
                        toolName,
                        source: resolveToolSource(toolName, context.mcpBridge),
                        input,
                    });
                }
                return;
            }

            if (kind === "tool_call_update") {
                const callId = asString(update.toolCallId);
                if (!callId) return;
                const status = asString(update.status);

                if (status === "completed" || status === "failed" || status === "cancelled") {
                    if (endedTools.has(callId)) return;
                    if (!startedTools.has(callId)) {
                        startedTools.add(callId);
                        const toolName =
                            asString(update.title) ?? asString(update.kind) ?? "tool_call";
                        const input =
                            update.rawInput !== undefined ? toJsonValue(update.rawInput) : {};
                        context.emit({
                            type: "tool_start",
                            callId,
                            toolName,
                            source: resolveToolSource(toolName, context.mcpBridge),
                            input,
                        });
                    }
                    endedTools.add(callId);
                    const startedAt = toolStartTimes.get(callId);
                    toolStartTimes.delete(callId);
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

                const chunk = formatRawOutput(undefined, update.content);
                if (chunk) {
                    context.emit({
                        type: "tool_progress",
                        callId,
                        chunk,
                    });
                }
            }
        });

        rpc.setRequestHandler(async (method, params) => {
            if (method === "session/request_permission") {
                if (aborted || exited || approvalController.signal.aborted) {
                    return { outcome: { outcome: "cancelled" } };
                }

                const payload = isRecord(params) ? params : {};
                const toolCall = isRecord(payload.toolCall) ? payload.toolCall : {};
                const toolName =
                    asString(toolCall.title) ?? asString(toolCall.kind) ?? "permission";
                const summary =
                    asString(toolCall.title) ?? `Approve ACP permission for "${toolName}"`;
                const input =
                    toolCall.rawInput !== undefined
                        ? toJsonValue(toolCall.rawInput)
                        : toJsonValue(toolCall);
                const options = parsePermissionOptions(payload.options);

                let decision: ApprovalDecision = "deny";
                try {
                    decision = await context.requestApproval({
                        source: "driver",
                        toolName,
                        summary,
                        input,
                        signal: approvalController.signal,
                    });
                } catch {
                    decision = "deny";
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

            if (!exited && externalSessionId) {
                rpc.notify("session/cancel", { sessionId: externalSessionId });
            }

            if (!exited) {
                killTimer = setTimeout(() => {
                    if (!exited) {
                        terminateChildProcess(child, this.abortGraceMs);
                    }
                }, this.abortGraceMs);
                killTimer.unref?.();
            }
        };

        const activeTurn: ActiveAcpTurn = {
            abort: performAbort,
        };
        const threadId = context.thread.id;
        this.activeTurns.set(threadId, activeTurn);

        const onSignalAbort = (): void => {
            performAbort();
        };
        context.signal.addEventListener("abort", onSignalAbort, { once: true });
        if (context.signal.aborted) {
            performAbort();
        }

        try {
            context.emit({ type: "startup_phase", phase: "initializing_acp" });

            const initResponse = await rpc.request("initialize", {
                protocolVersion: ACP_PROTOCOL_VERSION,
                clientCapabilities: {},
                clientInfo: {
                    name: "portable-devshell-harness",
                    version: "0.1.0",
                },
            });

            const agentCapabilities =
                isRecord(initResponse) && isRecord(initResponse.agentCapabilities)
                    ? initResponse.agentCapabilities
                    : {};
            const supportsLoadSession =
                agentCapabilities.loadSession === true || agentCapabilities.load_session === true;
            const mcpCapabilities = isRecord(agentCapabilities.mcpCapabilities)
                ? agentCapabilities.mcpCapabilities
                : isRecord(agentCapabilities.mcp_capabilities)
                  ? agentCapabilities.mcp_capabilities
                  : undefined;
            const supportsHttpMcp = mcpCapabilities?.http === true;

            let mcpServers: AcpHttpMcpServer[] = [];
            if (context.mcpBridge) {
                if (supportsHttpMcp) {
                    mcpServers = buildAcpMcpServers(context.mcpBridge);
                } else {
                    context.emit({
                        type: "notice",
                        level: "warning",
                        text: "ACP agent does not advertise HTTP MCP support (agentCapabilities.mcpCapabilities.http); omitting DevShell HTTP MCP bridge.",
                    });
                }
            }

            const sessionCwd = cwd || process.cwd();
            let isNewSession = false;
            let sessionResponse: unknown;

            if (context.thread.externalSessionId && supportsLoadSession) {
                suppressUpdates = true;
                try {
                    sessionResponse = await rpc.request("session/load", {
                        sessionId: context.thread.externalSessionId,
                        cwd: sessionCwd,
                        mcpServers,
                    });
                    const loadedId =
                        isRecord(sessionResponse) && asString(sessionResponse.sessionId)
                            ? asString(sessionResponse.sessionId)
                            : context.thread.externalSessionId;
                    externalSessionId = loadedId;
                } finally {
                    suppressUpdates = false;
                }
            } else {
                isNewSession = true;
                sessionResponse = await rpc.request("session/new", {
                    cwd: sessionCwd,
                    mcpServers,
                });
                const createdId = isRecord(sessionResponse)
                    ? asString(sessionResponse.sessionId)
                    : undefined;
                if (!createdId) {
                    return {
                        status: "failed",
                        error: "ACP session/new response did not include sessionId",
                    };
                }
                externalSessionId = createdId;
            }

            const sessionState = parseAcpSessionState(sessionResponse);
            if (currentModeId === undefined && sessionState.currentModeId !== undefined) {
                currentModeId = sessionState.currentModeId;
            }

            const discoveredSessionMeta = extractDiscoveredMetadataFromSessionState(sessionState);
            if (discoveredSessionMeta.models.length > 0 || discoveredSessionMeta.modes.length > 0) {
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

            const runOptionalSessionMutation = async (
                method: string,
                params: Record<string, unknown>,
                description: string,
            ): Promise<boolean> => {
                try {
                    await rpc.request(method, params);
                    return true;
                } catch (error) {
                    if (aborted || context.signal.aborted || exited) {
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

            const desiredEffort =
                context.reasoningEffort ??
                context.thread.reasoningEffort ??
                instance.defaultReasoningEffort;
            const desiredModel = context.thread.model ?? instance.model;
            if (desiredModel && externalSessionId) {
                if (sessionState.hasModelsField) {
                    const concreteModelId = resolveConcreteAcpModelId(
                        desiredModel,
                        desiredEffort,
                        sessionState.availableModels.map((m) => m.modelId),
                    );
                    if (concreteModelId !== sessionState.currentModelId) {
                        await runOptionalSessionMutation(
                            "session/set_model",
                            { sessionId: externalSessionId, modelId: concreteModelId },
                            `model "${concreteModelId}"`,
                        );
                    }
                } else {
                    const modelConfig = sessionState.configOptions.find(
                        (opt) => opt.category === "model" || opt.id === "model",
                    );
                    if (modelConfig) {
                        const concreteModelValue = resolveConcreteAcpModelId(
                            desiredModel,
                            desiredEffort,
                            modelConfig.options.map((choice) => choice.value),
                        );
                        if (concreteModelValue !== modelConfig.currentValue) {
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
                }
            }

            const effectiveApprovalProfile =
                context.approvalProfile ??
                context.thread.approvalProfile ??
                instance.defaultApprovalProfile;
            if (effectiveApprovalProfile && externalSessionId) {
                if (sessionState.availableModes.length > 0) {
                    const matchedModeId = resolveModeIdForApprovalProfile(
                        effectiveApprovalProfile,
                        sessionState.availableModes.map((mode) => mode.id),
                    );
                    if (matchedModeId && matchedModeId !== currentModeId) {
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
                        const matchedModeValue = resolveModeIdForApprovalProfile(
                            effectiveApprovalProfile,
                            modeConfig.options.map((choice) => choice.value),
                        );
                        if (matchedModeValue && matchedModeValue !== modeConfig.currentValue) {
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
            }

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

            if (aborted) {
                return {
                    status: "aborted",
                    externalSessionId,
                };
            }

            const contextBlock = isNewSession
                ? buildNewSessionContextBlock(context.projectInstructions, context.memorySnippets)
                : undefined;
            const promptText = contextBlock
                ? `${contextBlock}\n\n${context.inputText}`
                : context.inputText;
            const promptBlocks = await buildAcpPromptBlocks(promptText, context.attachments);

            const promptResponse = await rpc.request(
                "session/prompt",
                {
                    sessionId: externalSessionId,
                    prompt: promptBlocks,
                },
                0,
            );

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
            rpc.close();
            if (!exited) {
                terminateChildProcess(child, this.abortGraceMs);
            }
        }
    }

    async abort(threadId: string): Promise<void> {
        const active = this.activeTurns.get(threadId);
        if (!active) return;
        active.abort();
    }

    async dispose(): Promise<void> {
        for (const active of this.activeTurns.values()) {
            active.abort();
        }
    }
}
