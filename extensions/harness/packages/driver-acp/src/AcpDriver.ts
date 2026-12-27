import { existsSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
    ThreadRecord,
    TokenUsage,
    ToolCallSource,
    UsageQuotaWindow,
    UserQuestionOption,
} from "@portable-devshell/harness-contracts";
import {
    asNumber,
    asOptionalString,
    asString,
    BaseWarmCliHandle,
    buildChildEnv,
    buildDriverDevShellContext,
    buildMcpHeaderList,
    canonicalizePathRealSync,
    compactObj,
    defaultProcessSpawner,
    foldEffortSuffixedModels,
    formatAttachmentRef,
    formatErrorMessage,
    inferModelContextWindow,
    isApprovalAllowed,
    isPathWithinRoot,
    isPlanUpdateToolName,
    isRecord,
    isSessionScopeApproval,
    JsonRpcError,
    loadAttachmentImageBase64,
    mergeModelDescriptors,
    parsePlanStepsFromPayload,
    pickNumber,
    pickString,
    probeCliBinary,
    REASONING_EFFORT_ORDER,
    runCliCapture,
    StdioJsonRpcClient,
    stripEffortSuffix,
    terminateChildProcess,
    toJsonValue,
    WarmProcessPool,
    writeAtomicFile0600,
    type DriverHealthStatus,
    type DriverMcpInjection,
    type DriverTurnContext,
    type DriverTurnResult,
    type DriverUserInputRequest,
    type DriverUserInputResponse,
    type EngineDriver,
    type ManagedChildProcess,
    type ProcessSpawner,
    type RawModelEntry,
} from "@portable-devshell/harness-driver-core";

export const ACP_PROTOCOL_VERSION = 1;
export const inferAgyModelContextWindow = inferModelContextWindow;
export const parseAcpPlanSteps = parsePlanStepsFromPayload;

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

const AGY_DEFAULT_MODES = ["default", "plan", "auto_edit", "auto"] as const;
const PROMPT_CACHE_TTL_MS = 5 * 60_000;
const DIFF_SINGLE_OPS = new Set(["add", "delete", "modify", "copy"]);
const PATH_KEYS = ["path", "filePath", "file_path", "TargetFile", "AbsolutePath", "target_file"];
const CANCEL_OUTCOME = { outcome: { outcome: "cancelled" } } as const;
const selectOptOutcome = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });

const PROFILE_MODES: Readonly<Record<ApprovalProfile, readonly string[]>> = {
    plan: ["plan"],
    supervised: ["default", "ask"],
    "workspace-auto": ["auto_edit", "accept-edits", "acceptEdits", "accept_edits"],
    "full-auto": ["auto", "yolo", "bypass-permissions", "bypassPermissions"],
};

const AGY_USAGE_WIN: Readonly<Record<string, [UsageQuotaWindow["kind"], string, number]>> = {
    "5h": ["session", "Session", 300],
    weekly: ["weekly", "Weekly", 10_080],
    monthly: ["monthly", "Monthly", 43_200],
};

const TSV_WIN: readonly [RegExp, UsageQuotaWindow["kind"], number][] = [
    [/five hour|5 hour|5h|session/u, "session", 300],
    [/week|7d/u, "weekly", 10_080],
    [/month|30d/u, "monthly", 43_200],
];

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

type AcpChoice = { id: string; name?: string; description?: string; contextWindow?: number };
type ParsedUsage = {
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
    cachedWriteTokens?: number;
    cachedExclusive?: boolean;
    contextWindow?: number;
    isContextSnapshot?: boolean;
};
type AcpPermOpt = { optionId: string; name?: string; kind?: string };
type AcpToolId = { toolName: string; source: ToolCallSource; summary: string };
type AcpConfigOpt = {
    id: string;
    category?: string;
    currentValue?: string;
    options: readonly AcpChoice[];
};
type AcpSessionState = {
    currentModelId?: string;
    availableModels: readonly AcpChoice[];
    hasModelsField: boolean;
    currentModeId?: string;
    availableModes: readonly string[];
    configOptions: readonly AcpConfigOpt[];
};
type ToolTrack = {
    identity: AcpToolId;
    started: boolean;
    startedAt?: number;
    ended: boolean;
    progress: string;
    planSig?: string;
};

const EMPTY_STATE: AcpSessionState = {
    availableModels: [],
    hasModelsField: false,
    availableModes: [],
    configOptions: [],
};

class TurnState {
    readonly abortCtrl = new AbortController();
    readonly tools = new Map<string, ToolTrack>();
    readonly seg: [number, number] = [0, 0];
    readonly dirty: [boolean, boolean] = [false, false];
    readonly steers: Array<Promise<unknown>> = [];
    promptInFlight = false;
    assistantText = "";
    tokenUsage?: TokenUsage;
    turnUsage?: TokenUsage;
    contextUsed?: number;
    contextWindow?: number;
    emittedContextWindow?: number;
    aborted = false;
    suppress = false;
    pendingApprovals = 0;
    hasBackgroundWork = false;
    idle?: (pause?: boolean) => void;

    get hasActiveWork(): boolean {
        if (this.pendingApprovals > 0 || this.hasBackgroundWork) return true;
        for (const t of this.tools.values()) if (t.started && !t.ended) return true;
        return false;
    }

    constructor(
        readonly handle: WarmAcpProcessHandle,
        readonly ctx: DriverTurnContext,
        readonly inst: DriverInstanceConfig,
        readonly cwd: string,
        readonly execMode: DriverTurnContext["thread"]["executionMode"],
        readonly mcp: DriverMcpInjection | undefined,
        readonly profile: ApprovalProfile | undefined,
        readonly homeDir?: string,
    ) {}
}

function readPbVarint(buf: Uint8Array, pos: number): readonly [bigint, number] | undefined {
    let val = 0n;
    let shift = 0n;
    while (pos < buf.length && shift < 70n) {
        const b = buf[pos++]!;
        val |= BigInt(b & 0x7f) << shift;
        if ((b & 0x80) === 0) return [val, pos];
        shift += 7n;
    }
    return undefined;
}

function readPbField(
    buf: Uint8Array,
    fieldNo: number,
    expectWire: 0 | 2,
): Uint8Array | number | undefined {
    let pos = 0;
    while (pos < buf.length) {
        const tag = readPbVarint(buf, pos);
        if (!tag) return undefined;
        pos = tag[1];
        const fn = Number(tag[0] >> 3n);
        const wt = Number(tag[0] & 7n);
        if (wt === 0) {
            const v = readPbVarint(buf, pos);
            if (!v) return undefined;
            pos = v[1];
            if (fn === fieldNo && expectWire === 0) return Number(v[0]);
        } else if (wt === 1) pos += 8;
        else if (wt === 2) {
            const lenRes = readPbVarint(buf, pos);
            if (!lenRes) return undefined;
            const len = Number(lenRes[0]);
            pos = lenRes[1];
            if (len < 0 || pos + len > buf.length) return undefined;
            if (fn === fieldNo && expectWire === 2) return buf.subarray(pos, pos + len);
            pos += len;
        } else if (wt === 5) pos += 4;
        else return undefined;
    }
    return undefined;
}

function parseCliFlag(args: readonly string[] | undefined, flag: string): string | undefined {
    for (let i = 0; i < (args?.length ?? 0); i += 1) {
        const a = args![i]!;
        if (a === flag && args![i + 1]) return args![i + 1];
        if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
    }
    return undefined;
}

export function readAgySessionContextWindow(
    sessionId: string | undefined,
    args?: readonly string[],
    homeDir?: string,
): number | undefined {
    const sid = sessionId?.trim();
    if (!sid || sid.includes("/") || sid.includes("\\") || sid.includes("..")) return undefined;
    const home = homeDir?.trim() || homedir();
    const rawGem = parseCliFlag(args, "--gemini-dir");
    const geminiDir = rawGem
        ? rawGem.startsWith("~/")
            ? join(home, rawGem.slice(2))
            : rawGem
        : join(home, ".gemini");
    const appDataDir = parseCliFlag(args, "--app-data-dir") || "antigravity-cli";
    const dbPath = join(geminiDir, appDataDir, "conversations", `${sid}.db`);
    if (!existsSync(dbPath)) return undefined;
    let db: DatabaseSync | undefined;
    try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const row = db.prepare("SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1").get() as
            { data?: unknown } | undefined;
        if (!(row?.data instanceof Uint8Array)) return undefined;
        const f1 = readPbField(row.data, 1, 2);
        const f9 = f1 instanceof Uint8Array ? readPbField(f1, 9, 2) : undefined;
        const f10 = f9 instanceof Uint8Array ? readPbField(f9, 10, 2) : undefined;
        const maxTokens = f10 instanceof Uint8Array ? readPbField(f10, 4, 0) : undefined;
        return typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens >= 1
            ? Math.floor(maxTokens)
            : undefined;
    } catch {
        return undefined;
    } finally {
        try {
            db?.close();
        } catch {
            /* ignore close error */
        }
    }
}

function resolveAgyContextWindow(ts: TurnState): number | undefined {
    return ts.handle.isAgySession && ts.handle.sessionId
        ? readAgySessionContextWindow(ts.handle.sessionId, ts.inst.args, ts.homeDir)
        : undefined;
}

function pickRec(obj: unknown, ...keys: string[]): Record<string, unknown> | undefined {
    if (!isRecord(obj)) return undefined;
    for (const k of keys) if (isRecord(obj[k])) return obj[k];
    return undefined;
}

function findCfg(opts: readonly AcpConfigOpt[], ...names: string[]): AcpConfigOpt | undefined {
    return opts.find(
        (o) => (o.category !== undefined && names.includes(o.category)) || names.includes(o.id),
    );
}

function emitNotice(ctx: DriverTurnContext, level: "info" | "warning", text: string): void {
    ctx.emit({ type: "notice", level, text });
}

const buildEnv = (
    base: Readonly<Record<string, string | undefined>>,
    inst: DriverInstanceConfig,
): Record<string, string> => buildChildEnv(base, inst.envKeys, inst.extraEnv);

const isAgyCmd = (cmd: string): boolean =>
    basename(cmd)
        .replace(/\.(exe|cmd|bat)$/iu, "")
        .toLowerCase() === "agy";
const cmpVer = (a: readonly number[], b: readonly number[]): number =>
    a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const isScalar = (v: unknown): v is string | number | boolean =>
    typeof v === "string" || typeof v === "number" || typeof v === "boolean";

export async function ensureManagedAgyStrictAgent(
    keepWebSearch: boolean,
    homeDir?: string,
): Promise<string> {
    const name = keepWebSearch ? "devshell-strict" : "devshell-strict-noweb";
    const dir = join(homeDir?.trim() || homedir(), ".gemini", "config", "agents");
    const target = join(dir, `${name}.md`);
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
DevShell MCP tools (\`ds_file_read\`, \`ds_file_edit\`, \`ds_file_glob\`, \`ds_file_grep\`, \`ds_bash_run\`, \`tool_search\`, \`tool_call\`, \`agent_spawn\`) are attached directly via MCP server \`devshell-harness\`.
Use those DevShell MCP tools (and \`tool_search\` / \`tool_call\` for additional DevShell, memory, and collaboration tools) for all workspace file, shell, task, memory, and subagent operations.
`;

    try {
        if ((await readFile(target, "utf8")) === content) return name;
    } catch (e) {
        if (!isRecord(e) || e.code !== "ENOENT") throw e;
    }
    await writeAtomicFile0600(target, content);
    return name;
}

export async function cleanupManagedAgyStrictAgents(homeDir?: string): Promise<void> {
    const dir = join(homeDir?.trim() || homedir(), ".gemini", "config", "agents");
    await Promise.all(
        ["devshell-strict.md", "devshell-strict-noweb.md"].map((f) =>
            unlink(join(dir, f)).catch((e) => {
                if (!isRecord(e) || e.code !== "ENOENT") throw e;
            }),
        ),
    );
}

export function parseAntigravityVersion(
    v: string | null | undefined,
): readonly [number, number, number] | undefined {
    const m = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/u.exec(v?.trim() ?? "");
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

function getAgyPromptAppendFlag(caps: Record<string, unknown>): boolean | undefined {
    const sp = pickRec(pickRec(pickRec(caps, "_meta"), "antigravity"), "systemPrompt");
    return typeof sp?.append === "boolean" ? sp.append : undefined;
}

export function resolveAntigravitySessionMode(
    profile: ApprovalProfile,
    ids: readonly string[],
): string {
    if (profile === "plan") return ids.includes("plan") ? "plan" : "default";
    if (profile === "full-auto") return ids.includes("auto") ? "auto" : "default";
    // agy CLI rejects `yolo` and `auto_edit`; enforce `workspace-auto` / `supervised` client-side.
    return "default";
}

function stripTerm(line: string): string {
    const s = line.includes("\r") ? line.slice(line.lastIndexOf("\r") + 1) : line;
    let out = "";
    for (let i = 0; i < s.length; i += 1) {
        if (s.charCodeAt(i) === 0x1b && s[i + 1] === "[") {
            let j = i + 2;
            while (j < s.length && (s.charCodeAt(j) < 0x40 || s.charCodeAt(j) > 0x7e)) j += 1;
            i = j;
        } else out += s[i];
    }
    return out.trim();
}

export function parseAgyModelsOutput(stdout: string): ModelDescriptor[] {
    const byId = new Map<string, RawModelEntry>();
    for (const rawLine of stdout.split("\n")) {
        let line = stripTerm(rawLine);
        if (!line || line.toLowerCase().startsWith("fetching ")) continue;
        let isDefault = /^\*\s+/u.test(line);
        if (isDefault) line = line.replace(/^\*\s+/u, "").trim();
        if (/(?:^|\s)(?:\(default\)|\[default\])(?=\s|$)/iu.test(line)) {
            isDefault = true;
            line = line.replace(/\s*(?:\(default\)|\[default\])/giu, "").trim();
        }
        const parts = (line.includes("\t") ? line.split("\t") : line.split(/\s{2,}/u))
            .map((p) => p.trim())
            .filter(Boolean);
        const id = parts.length >= 2 ? parts[0] : !line.includes(" ") ? line : "";
        const label = parts.length >= 2 ? parts.slice(1).join(" ") : undefined;
        if (!id || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(id) || byId.has(id)) continue;
        byId.set(id, { id, ...compactObj({ label, isDefault: isDefault ? true : undefined }) });
    }
    return foldEffortSuffixedModels([...byId.values()], { defaultSupportsVision: true });
}

function roundPcts(raw: number): readonly [number, number] {
    const rem = Math.round(Math.min(100, Math.max(0, raw)) * 10) / 10;
    return [rem, Math.max(0, Math.round((100 - rem) * 10) / 10)];
}

const usageRes = (
    checkedAt: string,
    extra: Partial<Omit<DriverUsageLimits, "checkedAt" | "source">>,
): DriverUsageLimits => ({
    checkedAt,
    windows: [],
    source: "active_probe",
    ...compactObj(extra),
});

export function parseAgyUsageJsonOutput(
    stdout: string,
    checkedAt = new Date().toISOString(),
): DriverUsageLimits | undefined {
    const trimmed = stdout.trim();
    if (!trimmed.startsWith("{")) return undefined;
    let raw: unknown;
    try {
        raw = JSON.parse(trimmed);
    } catch {
        return undefined;
    }
    if (!isRecord(raw)) return undefined;

    const cmd = pickRec(raw, "command");
    const data = pickRec(cmd, "data");
    const groups = data && Array.isArray(data.groups) ? data.groups : undefined;
    if (asString(raw.status) !== "SUCCESS" || asString(cmd?.name) !== "usage" || !data || !groups) {
        return usageRes(checkedAt, { message: "Failed to read Antigravity usage limits." });
    }
    const acct = pickRec(raw, "account") ?? pickRec(data, "account");
    const email = [
        pickString(data, "email", "accountEmail", "account_email", "id_token_email"),
        asOptionalString(acct?.email),
        pickString(raw, "email", "accountEmail", "account_email"),
    ].find((c) => c?.includes("@"));

    const recs = groups.filter(isRecord);
    const noBuckets = recs.every((g) => !Array.isArray(g.buckets) || g.buckets.length === 0);
    if (
        noBuckets &&
        recs.some((g) => /contact your administrator/iu.test(asString(g.description) ?? ""))
    ) {
        const message =
            "Google does not report remaining quota for this account. Ask your administrator for usage details.";
        return usageRes(checkedAt, { unsupported: true, message, accountEmail: email });
    }

    const windows: UsageQuotaWindow[] = [];
    for (const g of recs) {
        const gName = asOptionalString(g.name)?.replace(
            /^(gemini|claude and gpt)\s+models$/iu,
            "$1",
        );
        for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
            if (!isRecord(b)) continue;
            const id = asOptionalString(b.id);
            const frac = asNumber(b.remaining_fraction);
            if (!id || frac === undefined) continue;
            const rRaw = asOptionalString(b.reset_time);
            const rMs = rRaw ? Date.parse(rRaw) : NaN;
            if (rRaw && Number.isFinite(rMs) && rMs <= 0) continue;
            const resetsAt = rRaw && Number.isFinite(rMs) ? new Date(rMs).toISOString() : rRaw;
            const win = AGY_USAGE_WIN[asOptionalString(b.window) ?? ""];
            const fam =
                gName ||
                (id.startsWith("gemini-")
                    ? "Gemini"
                    : id.startsWith("3p-")
                      ? "Claude and GPT"
                      : "Antigravity");
            const [remainingPercent, usedPercent] = roundPcts(frac * 100);
            const suffix = win?.[0] ?? (asOptionalString(b.name) || "quota");
            const label = win && fam.toLowerCase() === "gemini" ? win[1] : `${fam} ${suffix}`;
            const opt = compactObj({ resetsAt, windowDurationMins: win?.[2] });
            windows.push({
                id,
                kind: win?.[0] ?? "other",
                label,
                usedPercent,
                remainingPercent,
                ...opt,
            });
        }
    }
    if (windows.length === 0) {
        const message = "Failed to read Antigravity usage: no active quota windows returned.";
        return usageRes(checkedAt, { message, accountEmail: email });
    }
    return usageRes(checkedAt, { windows, accountEmail: email });
}

export function parseAgyUsageOutput(
    stdout: string,
    checkedAt = new Date().toISOString(),
): DriverUsageLimits {
    const windows: UsageQuotaWindow[] = [];
    for (const rawLine of stdout.split("\n")) {
        const line = stripTerm(rawLine);
        if (!line || line.toLowerCase().startsWith("fetching ")) continue;
        const cols = (line.includes("\t") ? line.split("\t") : line.split(/\s{2,}/u)).map((p) =>
            p.trim(),
        );
        if (cols.length < 3 || cols.some((c) => c.toLowerCase() === "disabled")) continue;
        const [group, metric, valRaw, resRaw] = cols;
        const pct = group && metric && valRaw ? /^(\d+(?:\.\d+)?)%$/u.exec(valRaw)?.[1] : undefined;
        if (!pct) continue;
        const [remainingPercent, usedPercent] = roundPcts(Number.parseFloat(pct));
        const m = TSV_WIN.find(([re]) => re.test(metric.toLowerCase()));
        const slug = `${group}_${metric}`
            .toLowerCase()
            .replace(/[^a-z0-9]+/gu, "_")
            .replace(/^_+|_+$/gu, "");
        const resetsAt =
            resRaw && resRaw !== "-" && resRaw.toLowerCase() !== "n/a" ? resRaw : undefined;
        const opt = compactObj({ resetsAt, windowDurationMins: m?.[2] });
        windows.push({
            id: slug || `window_${windows.length + 1}`,
            kind: m?.[1] ?? "other",
            label: `${group} — ${metric}`,
            usedPercent,
            remainingPercent,
            ...opt,
        });
    }
    return usageRes(checkedAt, { windows });
}

function emitDiscoveredMeta(ctx: DriverTurnContext, st: AcpSessionState): void {
    const cfgOpts = (k: string): AcpChoice[] =>
        st.configOptions.filter((o) => o.category === k || o.id === k).flatMap((o) => o.options);
    const byId = new Map<string, RawModelEntry>();
    const explicitWindows = new Map<string, number>();
    for (const c of st.availableModels.length > 0 ? st.availableModels : cfgOpts("model")) {
        const opt = compactObj({
            label: c.name,
            description: c.description,
            contextWindow: c.contextWindow,
        });
        if (c.id && !byId.has(c.id)) byId.set(c.id, { id: c.id, ...opt });
        if (c.id && c.contextWindow !== undefined) {
            explicitWindows.set(c.id, c.contextWindow);
            explicitWindows.set(stripEffortSuffix(c.id).stem, c.contextWindow);
        }
    }
    const modeIds =
        st.availableModes.length > 0 ? st.availableModes : cfgOpts("mode").map((c) => c.id);
    const modes = new Set<ApprovalProfile>();
    const entries = Object.entries(PROFILE_MODES) as Array<[ApprovalProfile, readonly string[]]>;
    for (const id of modeIds) {
        const low = id.trim().toLowerCase();
        const found = entries.find(
            ([p, cs]) => low === p || cs.some((c) => c.toLowerCase() === low),
        );
        if (found) modes.add(found[0]);
    }
    const models = foldEffortSuffixedModels([...byId.values()], {
        defaultSupportsVision: true,
    }).map((m) => {
        const explicit = explicitWindows.get(m.id);
        if (explicit !== undefined) return { ...m, contextWindow: explicit };
        const { contextWindow: _inferred, ...rest } = m;
        return rest;
    });
    if (models.length === 0 && modes.size === 0) return;
    const opt = compactObj({
        models: models.length > 0 ? models : undefined,
        modes: modes.size > 0 ? [...modes] : undefined,
    });
    ctx.emit({ type: "driver_metadata_discovered", ...opt });
}

function resolveConcreteModel(
    desired: string,
    effort: ReasoningEffort | undefined,
    ids: readonly string[],
): string {
    if (ids.length === 0) return desired;
    const ci = (cand: string): string | undefined =>
        ids.find((id) => id.toLowerCase() === cand.toLowerCase());
    if (effort && !stripEffortSuffix(desired).effort) {
        const exact = ci(`${desired}-${effort}`);
        if (exact) return exact;
    }
    if (ids.includes(desired)) return desired;
    for (const fb of ["high", "medium", "low"] as const) {
        const m = ci(`${desired}-${fb}`);
        if (m) return m;
    }
    return ids.find((id) => id.toLowerCase().startsWith(`${desired.toLowerCase()}-`)) ?? desired;
}

async function buildPromptBlocks(
    text: string,
    attachments?: readonly AttachmentRecord[],
    supportsImage = false,
): Promise<JsonObject[]> {
    const blocks: JsonObject[] = [{ type: "text", text }];
    for (const att of attachments ?? []) {
        if (supportsImage) {
            const img = await loadAttachmentImageBase64(att);
            if (img) {
                blocks.push({ type: "image", data: img.base64Data, mimeType: img.mimeType });
                continue;
            }
        }
        blocks.push({ type: "text", text: `[Attachment: ${formatAttachmentRef(att)}]` });
    }
    return blocks;
}

function parseChoiceContextWindow(e: Record<string, unknown>): number | undefined {
    const meta = pickRec(e, "_meta");
    const raw =
        pickNumber(
            e,
            "contextWindow",
            "context_window",
            "maxContextTokens",
            "max_context_tokens",
        ) ??
        pickNumber(
            meta,
            "contextWindow",
            "context_window",
            "maxContextTokens",
            "max_context_tokens",
        );
    return raw !== undefined && raw >= 1 ? Math.floor(raw) : undefined;
}

function parseChoices(rawList: unknown, idKeys: readonly string[]): AcpChoice[] {
    if (!Array.isArray(rawList)) return [];
    const out: AcpChoice[] = [];
    for (const e of rawList) {
        if (typeof e === "string") {
            if (e) out.push({ id: e });
        } else if (isRecord(e)) {
            if (Array.isArray(e.options)) out.push(...parseChoices(e.options, idKeys));
            else {
                const id = pickString(e, ...idKeys);
                if (id) {
                    const contextWindow = parseChoiceContextWindow(e);
                    out.push({
                        id,
                        name: asString(e.name),
                        description: asString(e.description),
                        ...compactObj({ contextWindow }),
                    });
                }
            }
        }
    }
    return out;
}

function parseSessionState(raw: unknown): AcpSessionState {
    if (!isRecord(raw)) return EMPTY_STATE;
    const mObj = pickRec(raw, "models");
    const mdObj = pickRec(raw, "modes");
    const rawOpts = raw.configOptions ?? raw.config_options;
    const configOptions: AcpConfigOpt[] = [];
    for (const e of Array.isArray(rawOpts) ? rawOpts : []) {
        const id = isRecord(e) ? asString(e.id) : undefined;
        if (isRecord(e) && id) {
            configOptions.push({
                id,
                category: asString(e.category),
                currentValue: pickString(e, "currentValue", "current_value"),
                options: parseChoices(e.options, ["value", "id"]),
            });
        }
    }
    return {
        currentModelId: pickString(mObj, "currentModelId", "current_model_id"),
        availableModels: parseChoices(mObj?.availableModels ?? mObj?.available_models, [
            "modelId",
            "id",
            "model_id",
        ]),
        hasModelsField: mObj !== undefined,
        currentModeId: pickString(mdObj, "currentModeId", "current_mode_id"),
        availableModes: parseChoices(mdObj?.availableModes ?? mdObj?.available_modes, [
            "id",
            "modeId",
            "mode_id",
        ]).map((m) => m.id),
        configOptions,
    };
}

function parseCommands(raw: unknown): SlashCommandDescriptor[] {
    if (!Array.isArray(raw)) return [];
    const byName = new Map<string, SlashCommandDescriptor>();
    for (const item of raw) {
        if (!isRecord(item)) continue;
        const rawName = asOptionalString(item.name);
        const name = rawName?.startsWith("/") ? rawName.slice(1) : rawName;
        if (!name || byName.has(name)) continue;
        const hint =
            asOptionalString(pickRec(item, "input")?.hint) ??
            pickString(item, "argumentHint", "argument_hint");
        byName.set(name, {
            name,
            description: asOptionalString(item.description) ?? "",
            source: "provider",
            ...compactObj({ argumentHint: hint }),
        });
    }
    return [...byName.values()];
}

function extractText(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map(extractText).filter(Boolean).join("\n");
    if (!isRecord(content)) return "";
    if (asString(content.type) === "text") return asString(content.text) ?? "";
    return isRecord(content.content)
        ? extractText(content.content)
        : (asString(content.text) ?? asString(content.output) ?? "");
}

function formatOut(rawOutput: unknown, content: unknown): string | undefined {
    const text = extractText(content);
    if (text) return text;
    if (rawOutput == null) return undefined;
    return typeof rawOutput === "string" ? rawOutput : JSON.stringify(toJsonValue(rawOutput));
}

export function buildAcpMcpServers(mcp?: DriverMcpInjection): Array<{
    type: "http";
    name: string;
    url: string;
    headers: readonly { name: string; value: string }[];
}> {
    if (!mcp) return [];
    return [
        {
            type: "http",
            name: mcp.serverName,
            url: mcp.endpointUrl,
            headers: buildMcpHeaderList(mcp, { defaultExposure: "deferred-proxy" }),
        },
    ];
}

function selectPermOutcome(
    decision: ApprovalDecision,
    opts: readonly AcpPermOpt[],
): Record<string, unknown> {
    const pick = (kinds: readonly string[]): AcpPermOpt | undefined =>
        kinds.map((k) => opts.find((o) => o.kind === k)).find(Boolean);
    const allowKinds = isSessionScopeApproval(decision)
        ? ["allow_always", "allow_once"]
        : ["allow_once", "allow_always"];
    // NEVER fall back to an unknown-kind option (which could be a deny/cancel button).
    const chosen = isApprovalAllowed(decision)
        ? (pick(allowKinds) ?? opts.find((o) => o.kind?.startsWith("allow_")))
        : pick(["reject_once", "reject_always"]);
    return chosen ? selectOptOutcome(chosen.optionId) : CANCEL_OUTCOME;
}

function nonNegInt(v: number | undefined): number | undefined {
    return v !== undefined && v >= 0 ? Math.floor(v) : undefined;
}

function parseUsage(raw: unknown, allowShorthand = false): ParsedUsage | undefined {
    if (!isRecord(raw)) return undefined;
    const nested = pickRec(raw, "usage", "tokenUsage", "token_usage");
    const u = nested ?? raw;
    const shorthand = allowShorthand || nested !== undefined;
    const contextUsed = nonNegInt(
        pickNumber(u, "contextUsed", "context_used", "contextTokens", "context_tokens") ??
            (shorthand ? pickNumber(u, "used") : undefined),
    );
    const rawInput = nonNegInt(
        pickNumber(u, "inputTokens", "input_tokens", "promptTokens", "prompt_tokens"),
    );
    const isContextSnapshot = contextUsed !== undefined;
    const inputTokens = contextUsed ?? rawInput;
    const outputTokens = nonNegInt(
        pickNumber(u, "outputTokens", "output_tokens", "completionTokens", "completion_tokens"),
    );
    const acpCachedRead = nonNegInt(
        pickNumber(
            u,
            "cachedReadTokens",
            "cached_read_tokens",
            "cacheReadInputTokens",
            "cache_read_input_tokens",
        ),
    );
    const legacyCached = nonNegInt(
        pickNumber(u, "cachedTokens", "cached_tokens", "cachedInputTokens", "cached_input_tokens"),
    );
    const cachedTokens = acpCachedRead ?? legacyCached;
    const cachedWriteTokens = nonNegInt(
        pickNumber(
            u,
            "cachedWriteTokens",
            "cached_write_tokens",
            "cacheCreationInputTokens",
            "cache_creation_input_tokens",
        ),
    );
    const cachedExclusive =
        acpCachedRead !== undefined || cachedWriteTokens !== undefined ? true : undefined;
    const rawWindow =
        pickNumber(
            u,
            "contextWindow",
            "context_window",
            "maxContextTokens",
            "max_context_tokens",
            "contextLimit",
            "context_limit",
        ) ?? (shorthand ? pickNumber(u, "size") : undefined);
    const contextWindow =
        rawWindow !== undefined && rawWindow >= 1 ? Math.floor(rawWindow) : undefined;
    if (
        inputTokens === undefined &&
        outputTokens === undefined &&
        cachedTokens === undefined &&
        cachedWriteTokens === undefined &&
        contextWindow === undefined
    )
        return undefined;
    return compactObj({
        inputTokens,
        outputTokens,
        cachedTokens,
        cachedWriteTokens,
        cachedExclusive,
        contextWindow,
        isContextSnapshot: isContextSnapshot ? true : undefined,
    });
}

function resolveToolSource(name: string, mcp?: DriverMcpInjection): ToolCallSource {
    if (
        mcp &&
        (name.startsWith(`${mcp.serverName}:`) ||
            name.startsWith(`mcp__${mcp.serverName}__`) ||
            name.startsWith(`mcp_${mcp.serverName}_`))
    ) {
        return "bridge";
    }
    return name.startsWith("mcp__") || name.startsWith("mcp_") ? "mcp" : "builtin";
}

export function extractAcpToolIdentity(
    toolCall: Record<string, unknown>,
    mcp?: DriverMcpInjection,
    fallbackName = "tool_call",
): AcpToolId {
    const title = asOptionalString(toolCall.title);
    const kind = asOptionalString(toolCall.kind);
    const rawIn = pickRec(toolCall, "rawInput");
    const meta = pickRec(toolCall, "_meta");
    const make = (toolName: string, fb: string, forced?: ToolCallSource): AcpToolId => {
        let summary = fb;
        if (toolName === "invoke_subagent") {
            const lbl = pickString(rawIn, "Role", "role", "TypeName", "typeName");
            if (lbl) summary = `Subagent: ${lbl}`;
        } else if (toolName === "swarm") {
            const act = asOptionalString(rawIn?.action);
            const target = pickString(rawIn, "name", "title");
            const nm = asOptionalString(rawIn?.name);
            if (act && target) summary = `Swarm ${act}: ${target}`;
            else if (act) summary = `Swarm ${act}`;
            else if (nm) summary = `Swarm: ${nm}`;
        }
        return { toolName, source: forced ?? resolveToolSource(toolName, mcp), summary };
    };

    const metaMcp = pickRec(meta, "mcp");
    const srv = asOptionalString(rawIn?.ServerName) ?? asOptionalString(metaMcp?.server);
    const tool = asOptionalString(rawIn?.ToolName) ?? asOptionalString(metaMcp?.tool);
    if (srv && tool) return make(`mcp__${srv}__${tool}`, title ?? `Call mcp__${srv}__${tool}`);

    const explicit =
        pickString(toolCall, "toolName", "name") ??
        pickString(meta, "toolName", "tool_name") ??
        asOptionalString(pickRec(meta, "claudeCode")?.toolName);
    if (explicit) return make(explicit, title ?? `Approve ACP permission for "${explicit}"`);

    if (title && typeof rawIn?.CommandLine !== "string") {
        const rest = /^(?:Run|Running)\s+mcp_([A-Za-z0-9_-]+)\??$/u.exec(title)?.[1];
        if (rest) {
            if (mcp && rest.startsWith(`${mcp.serverName}_`)) {
                const t = rest.slice(mcp.serverName.length + 1);
                if (t) return make(`mcp__${mcp.serverName}__${t}`, title, "bridge");
            }
            return make(`mcp_${rest}`, title);
        }
    }
    const native = title ? /^(?:Run|Running)\s+([a-z][a-z0-9_]*)\??$/u.exec(title)?.[1] : undefined;
    if (native && title) return make(native, title);
    const toolName = title || kind || fallbackName;
    return make(toolName, title ?? `Approve ACP permission for "${toolName}"`);
}

const isBridgePerm = (
    tc: Record<string, unknown>,
    toolName: string,
    mcp?: DriverMcpInjection,
): boolean =>
    mcp !== undefined &&
    typeof pickRec(tc, "rawInput")?.CommandLine !== "string" &&
    resolveToolSource(toolName, mcp) === "bridge";

function isValidPath(v: unknown): v is string {
    if (typeof v !== "string" || !v.trim() || v.includes("\0")) return false;
    return (
        isAbsolute(v) ||
        (!v.startsWith("~") &&
            !/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(v) &&
            !(sep === "/" && v.includes("\\")))
    );
}

function extractChangedPaths(tc: Record<string, unknown>): readonly string[] | "unknown" {
    const paths = new Set<string>();
    let ok = true;
    const add = (v: unknown): void => {
        if (isValidPath(v)) paths.add(v);
        else ok = false;
    };

    if (Array.isArray(tc.locations))
        for (const l of tc.locations) add(isRecord(l) ? l.path : undefined);
    else if (tc.locations != null) ok = false;

    if (Array.isArray(tc.content)) {
        for (const e of tc.content) {
            if (!isRecord(e)) ok = false;
            else if (e.type === "content" || e.type === "terminal") continue;
            else if (e.type !== "diff") ok = false;
            else if (e.changes == null) add(e.path);
            else if (!Array.isArray(e.changes)) ok = false;
            else {
                if (e.path != null) add(e.path);
                for (const ch of e.changes) {
                    if (!isRecord(ch)) ok = false;
                    else if (ch.operation === "move") {
                        add(ch.oldPath);
                        add(ch.path);
                    } else if (
                        typeof ch.operation === "string" &&
                        DIFF_SINGLE_OPS.has(ch.operation)
                    )
                        add(ch.path);
                    else ok = false;
                }
            }
        }
    } else if (tc.content != null) ok = false;

    const rawIn = pickRec(tc, "rawInput");
    for (const k of PATH_KEYS) if (rawIn?.[k] != null) add(rawIn[k]);
    return ok && paths.size <= 256 ? [...paths] : "unknown";
}

function evalAgyPerm(
    ts: TurnState,
    tc: Record<string, unknown>,
    toolName: string,
): "allow" | "ask" {
    const auto = ts.profile === "workspace-auto" || ts.profile === "full-auto";
    if (auto && isBridgePerm(tc, toolName, ts.mcp)) return "allow";
    if (ts.profile === "full-auto") return ts.handle.currentModeId === "auto" ? "ask" : "allow";
    if (ts.profile !== "workspace-auto") return "ask";

    const kind = asOptionalString(tc.kind)?.toLowerCase() ?? "";
    if (kind === "read" || kind === "search" || kind === "think") return "allow";
    if (kind !== "edit" && kind !== "delete" && kind !== "move") return "ask";

    const paths = extractChangedPaths(tc);
    if (paths === "unknown" || paths.length === 0) return "ask";
    const scope = (ts.ctx.capabilityBoundary ?? ts.ctx.thread.capabilityBoundary)?.workspaceScope;
    if (scope === "unrestricted") return "allow";
    const root = canonicalizePathRealSync(ts.cwd);
    if (!root) return "ask";
    return paths.every((p) => {
        const real = canonicalizePathRealSync(isAbsolute(p) ? p : resolve(ts.cwd, p));
        return real !== undefined && isPathWithinRoot(root, real);
    })
        ? "allow"
        : "ask";
}

function schemaOpts(target: Record<string, unknown>): UserQuestionOption[] | undefined {
    const opts: UserQuestionOption[] = [];
    if (Array.isArray(target.enum)) {
        const names = Array.isArray(target.enumNames) ? target.enumNames : undefined;
        target.enum.forEach((v, i) => {
            if (isScalar(v))
                opts.push({ id: String(v), label: asOptionalString(names?.[i]) ?? String(v) });
        });
        if (opts.length > 0) return opts;
    }
    const list = Array.isArray(target.oneOf)
        ? target.oneOf
        : Array.isArray(target.anyOf)
          ? target.anyOf
          : [];
    for (const item of list) {
        if (!isRecord(item) || !isScalar(item.const)) continue;
        const id = String(item.const);
        const opt = compactObj({ description: asOptionalString(item.description) });
        opts.push({ id, label: asOptionalString(item.title) ?? id, ...opt });
    }
    return opts.length > 0 ? opts : undefined;
}

function parseElicitation(params: unknown) {
    const fallback = "ACP agent requested interactive user input (elicitation cancelled).";
    if (!isRecord(params)) return { prompt: "Agent requested input", notice: fallback };
    const msg = asOptionalString(params.message);
    const props = pickRec(pickRec(params, "requestedSchema"), "properties");
    const rawT: string[] = [];
    const detT: string[] = [];
    let options: readonly UserQuestionOption[] | undefined;
    let multiSelect: boolean | undefined;

    for (const [k, f] of Object.entries(props ?? {})) {
        if (k.endsWith("_other") || !isRecord(f)) continue;
        const t = asOptionalString(f.title);
        const d = asOptionalString(f.description);
        if (t) {
            rawT.push(t);
            detT.push(d ? `${t}: ${d}` : t);
        } else if (d) detT.push(d);
        if (!options) {
            options = schemaOpts(f);
            const sub = !options && isRecord(f.items) ? schemaOpts(f.items) : undefined;
            if (sub) {
                options = sub;
                multiSelect = true;
            }
        }
    }
    const prompt = detT.length > 0 ? detT.join("\n") : (msg ?? "Agent requested input");
    const header = detT.length > 0 && msg && msg !== prompt ? msg : undefined;
    const notice =
        rawT.length > 0
            ? `ACP agent asked: ${rawT.join(" / ")} (interactive elicitation is not supported in this turn).`
            : msg
              ? `ACP agent requested input: ${msg} (interactive elicitation is not supported in this turn).`
              : fallback;
    return { prompt, notice, ...compactObj({ header, options, multiSelect }) };
}

function computeAcpCacheExpiry(
    inputTokens: number,
    cachedTokens: number | undefined,
    cachedWriteTokens: number | undefined,
    refreshOnRead?: boolean,
): string | undefined {
    const cached = cachedTokens ?? 0;
    if (inputTokens <= 0 && cached <= 0) return undefined;
    const wroteNew = (cachedWriteTokens ?? 0) > 0 || inputTokens > cached;
    if (!wroteNew && !(refreshOnRead === true && cached > 0)) return undefined;
    return new Date(Date.now() + PROMPT_CACHE_TTL_MS).toISOString();
}

function emitUsage(ts: TurnState, u: ParsedUsage | undefined, isFinal = false): void {
    if (!u) return;
    const contextWindow = resolveAgyContextWindow(ts) ?? u.contextWindow ?? ts.contextWindow;
    if (contextWindow !== undefined) ts.contextWindow = contextWindow;
    const hasTokens =
        u.inputTokens !== undefined ||
        u.outputTokens !== undefined ||
        u.cachedTokens !== undefined ||
        u.cachedWriteTokens !== undefined;
    if (hasTokens) {
        const prev = ts.tokenUsage;
        if (u.isContextSnapshot) {
            if (u.inputTokens !== undefined) ts.contextUsed = u.inputTokens;
            const inputTokens = ts.contextUsed ?? prev?.inputTokens ?? 0;
            const outputTokens =
                u.outputTokens ?? ts.turnUsage?.outputTokens ?? prev?.outputTokens ?? 0;
            const cachedTokens =
                u.cachedTokens !== undefined
                    ? Math.min(inputTokens, u.cachedTokens)
                    : prev?.cachedTokens;
            const promptCacheExpiresAt = computeAcpCacheExpiry(
                inputTokens,
                cachedTokens,
                u.cachedWriteTokens,
                ts.ctx.refreshPromptCacheTtlOnRead,
            );
            ts.tokenUsage = {
                inputTokens,
                outputTokens,
                ...compactObj({ cachedTokens, promptCacheExpiresAt }),
            };
            ts.ctx.emit({
                type: "token_usage",
                inputTokens,
                outputTokens,
                ...compactObj({ cachedTokens, contextWindow, promptCacheExpiresAt }),
            });
        } else {
            const rawIn = u.inputTokens ?? prev?.inputTokens ?? 0;
            const cachedRead = u.cachedTokens;
            const cachedWrite = u.cachedWriteTokens ?? 0;
            // ACP PromptResponse.usage reports cachedReadTokens/cachedWriteTokens separately from
            // uncached inputTokens. Normalize turn billable totals to Harness's invariant where
            // inputTokens includes cached tokens.
            const normalizedInput = u.cachedExclusive
                ? rawIn + (cachedRead ?? 0) + cachedWrite
                : cachedRead !== undefined
                  ? Math.max(rawIn, cachedRead)
                  : rawIn;
            const outputTokens = u.outputTokens ?? prev?.outputTokens ?? 0;
            const promptCacheExpiresAt = computeAcpCacheExpiry(
                normalizedInput,
                cachedRead,
                cachedWrite,
                ts.ctx.refreshPromptCacheTtlOnRead,
            );
            const turnUsage: TokenUsage = {
                inputTokens: normalizedInput,
                outputTokens,
                ...compactObj({ cachedTokens: cachedRead, promptCacheExpiresAt }),
            };
            if (isFinal) ts.turnUsage = turnUsage;

            // Never clobber authoritative live context occupancy from usage_update with multi-call
            // turn-summed PromptResponse.usage. Map the turn's cache hit ratio onto contextUsed so
            // both occupancy and cache hit % stay accurate.
            if (ts.contextUsed !== undefined) {
                const stepCached =
                    cachedRead !== undefined && normalizedInput > 0
                        ? Math.min(
                              ts.contextUsed,
                              Math.round(ts.contextUsed * (cachedRead / normalizedInput)),
                          )
                        : prev?.cachedTokens;
                ts.tokenUsage = {
                    inputTokens: ts.contextUsed,
                    outputTokens,
                    ...compactObj({ cachedTokens: stepCached, promptCacheExpiresAt }),
                };
            } else {
                ts.tokenUsage = turnUsage;
            }
            ts.ctx.emit({
                type: "token_usage",
                inputTokens: ts.tokenUsage.inputTokens,
                outputTokens: ts.tokenUsage.outputTokens,
                ...compactObj({
                    cachedTokens: ts.tokenUsage.cachedTokens,
                    contextWindow,
                    promptCacheExpiresAt,
                }),
            });
        }
    }
    if (contextWindow !== undefined && ts.emittedContextWindow !== contextWindow) {
        ts.emittedContextWindow = contextWindow;
        ts.ctx.emit({ type: "driver_metadata_discovered", contextWindow });
    }
}

function startTool(
    ts: TurnState,
    callId: string,
    id: AcpToolId,
    rawIn: unknown,
    recTime: boolean,
): ToolTrack {
    let e = ts.tools.get(callId);
    if (!e) {
        e = { identity: id, started: false, ended: false, progress: "" };
        ts.tools.set(callId, e);
    }
    if (e.started) return e;
    for (const i of [0, 1] as const)
        if (ts.dirty[i]) {
            ts.seg[i] += 1;
            ts.dirty[i] = false;
        }
    e.started = true;
    if (recTime) e.startedAt = Date.now();
    ts.idle?.();
    const base: JsonValue = rawIn !== undefined ? toJsonValue(rawIn) : {};
    const enrich =
        (id.toolName === "invoke_subagent" || id.toolName === "swarm") &&
        isRecord(base) &&
        base.agent === undefined &&
        /^(?:Subagent:|Swarm)/u.test(id.summary);
    ts.ctx.emit({
        type: "tool_start",
        callId,
        toolName: id.toolName,
        source: id.source,
        input: enrich ? { ...base, agent: id.summary } : base,
    });
    return e;
}

function maybePlan(ts: TurnState, callId: string, toolName: string, rawIn: unknown): void {
    const t = toolName.trim();
    const norm = !t.startsWith("mcp__") && t.includes(":") ? t.slice(t.lastIndexOf(":") + 1) : t;
    if (!isPlanUpdateToolName(norm)) return;
    const steps = parsePlanStepsFromPayload(rawIn);
    if (steps === undefined) return;
    const sig = JSON.stringify(steps);
    const e = ts.tools.get(callId);
    if (e?.planSig === sig) return;
    if (e) e.planSig = sig;
    ts.ctx.emit({ type: "plan_updated", steps });
}

function onNotification(ts: TurnState, method: string, params: unknown): void {
    ts.idle?.();
    if (method !== "session/update" || !isRecord(params)) return;
    const upd = pickRec(params, "update") ?? params;
    const kind = pickString(upd, "sessionUpdate", "session_update");
    if (kind === "usage_update") {
        if (!ts.suppress) emitUsage(ts, parseUsage(upd, true) ?? parseUsage(params, true));
        return;
    }
    if (!ts.suppress) emitUsage(ts, parseUsage(upd) ?? parseUsage(params));
    if (!kind) return;

    if (kind === "available_commands_update") {
        const rawCmds = upd.availableCommands ?? upd.available_commands;
        if (!Array.isArray(rawCmds)) return;
        const commands = parseCommands(rawCmds);
        ts.ctx.emit({ type: "available_commands", commands });
        if (commands.length > 0) ts.ctx.emit({ type: "driver_metadata_discovered", commands });
        return;
    }
    if (kind === "config_option_update" || kind === "config_options_update") {
        const opts = upd.configOptions ?? upd.config_options;
        const list = Array.isArray(opts)
            ? opts
            : [isRecord(upd.configOption) ? upd.configOption : upd];
        emitDiscoveredMeta(ts.ctx, parseSessionState({ configOptions: list }));
        return;
    }
    if (kind === "current_mode_update") {
        const next = pickString(upd, "currentModeId", "current_mode_id", "modeId", "mode_id");
        if (next) {
            const prev = ts.handle.currentModeId;
            ts.handle.currentModeId = next;
            if (!ts.suppress && prev !== next)
                emitNotice(ts.ctx, "info", `ACP session mode switched to "${next}".`);
        }
        return;
    }
    if (kind === "session_info_update" || kind === "session_title_update") {
        const title =
            pickString(upd, "title", "name") ?? pickString(upd.sessionInfo, "title", "name");
        if (!ts.suppress && title) ts.ctx.emit({ type: "thread_title_updated", title });
        return;
    }
    if (ts.suppress) return;

    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        const delta = extractText(upd.content);
        if (!delta) return;
        const idx = kind === "agent_message_chunk" ? 0 : 1;
        ts.dirty[idx] = true;
        if (idx === 0) ts.assistantText += delta;
        const n = ts.seg[idx];
        const tag = idx === 0 ? "assistant" : "thinking";
        const itemId = n === 0 ? `${ts.ctx.turnId}:${tag}` : `${ts.ctx.turnId}:${tag}:${n}`;
        ts.ctx.emit({ type: idx === 0 ? "assistant_delta" : "thinking_delta", itemId, delta });
        return;
    }
    if (kind === "plan") {
        const steps = parsePlanStepsFromPayload(upd);
        if (steps !== undefined) ts.ctx.emit({ type: "plan_updated", steps });
        return;
    }
    if (kind !== "tool_call" && kind !== "tool_call_update") return;

    const callId = asString(upd.toolCallId);
    if (!callId) return;
    const prev = ts.tools.get(callId);
    const id = kind === "tool_call" || !prev ? extractAcpToolIdentity(upd, ts.mcp) : prev.identity;
    const entry = prev ?? { identity: id, started: false, ended: false, progress: "" };
    if (!prev) ts.tools.set(callId, entry);
    else if (kind === "tool_call") entry.identity = id;

    if (kind === "tool_call") {
        startTool(ts, callId, id, upd.rawInput, true);
        maybePlan(ts, callId, id.toolName, upd.rawInput);
        return;
    }
    if (upd.rawInput !== undefined) maybePlan(ts, callId, id.toolName, upd.rawInput);

    const status = asString(upd.status);
    if (status === "completed" || status === "failed" || status === "cancelled") {
        if (entry.ended) return;
        startTool(ts, callId, id, upd.rawInput, false);
        entry.ended = true;
        entry.progress = "";
        if (
            status === "completed" &&
            /^(?:invoke_subagent|swarm|schedule|run_workflow)$/iu.test(entry.identity.toolName)
        ) {
            ts.hasBackgroundWork = true;
        }
        ts.idle?.();
        const durationMs =
            entry.startedAt !== undefined ? Math.max(0, Date.now() - entry.startedAt) : undefined;
        const out = formatOut(upd.rawOutput, upd.content);
        const fields =
            status === "completed"
                ? compactObj({ output: out, durationMs })
                : { error: out ?? `Tool ${status}`, ...compactObj({ durationMs }) };
        ts.ctx.emit({ type: "tool_end", callId, ...fields });
        return;
    }
    const chunk = formatOut(upd.rawOutput, upd.content);
    if (!chunk) return;
    let delta: string | undefined;
    if (!entry.progress) {
        entry.progress = chunk;
        delta = chunk;
    } else if (chunk !== entry.progress && !entry.progress.startsWith(chunk)) {
        const isCum = chunk.startsWith(entry.progress);
        delta = isCum ? chunk.slice(entry.progress.length) || undefined : chunk;
        entry.progress = isCum ? chunk : entry.progress + chunk;
    }
    if (delta) {
        startTool(ts, callId, id, upd.rawInput, true);
        ts.ctx.emit({ type: "tool_progress", callId, chunk: delta });
    }
}

async function pauseIdle<T>(ts: TurnState, fn: () => Promise<T>): Promise<T> {
    ts.pendingApprovals += 1;
    ts.idle?.(true);
    try {
        return await fn();
    } finally {
        ts.pendingApprovals = Math.max(0, ts.pendingApprovals - 1);
        if (ts.pendingApprovals === 0) ts.idle?.(false);
    }
}

async function askUser(
    ts: TurnState,
    req: DriverUserInputRequest,
): Promise<DriverUserInputResponse> {
    const fn = ts.ctx.requestUserInput;
    return fn
        ? pauseIdle(ts, () => fn(req)).catch(() => ({ cancelled: true }))
        : { cancelled: true };
}

async function onRequest(ts: TurnState, method: string, params: unknown): Promise<unknown> {
    ts.idle?.();
    const dead = ts.aborted || ts.handle.exited || ts.abortCtrl.signal.aborted;
    if (method === "elicitation/create") {
        if (dead) return { action: "cancel" };
        const p = parseElicitation(params);
        if (!ts.ctx.requestUserInput) {
            emitNotice(ts.ctx, "info", p.notice);
            return { action: "cancel" };
        }
        const opt = compactObj({
            header: p.header,
            options: p.options,
            multiSelect: p.multiSelect,
        });
        const resp = await askUser(ts, {
            prompt: p.prompt,
            source: "driver",
            allowFreeText: true,
            ...opt,
        });
        if (resp.cancelled) return { action: "cancel" };
        const answer = resp.answer?.length
            ? resp.answer
            : (resp.selectedOptionIds?.join(", ") ?? "");
        return { action: "accept", content: { answer } };
    }
    if (method !== "session/request_permission")
        throw new JsonRpcError(-32601, `Method not found: ${method}`);
    if (dead) return CANCEL_OUTCOME;

    const payload = isRecord(params) ? params : {};
    const tc = pickRec(payload, "toolCall") ?? {};
    const id = extractAcpToolIdentity(tc, ts.mcp, "permission");
    const opts: AcpPermOpt[] = [];
    for (const o of Array.isArray(payload.options) ? payload.options : []) {
        const optionId = isRecord(o) ? asString(o.optionId) : undefined;
        if (isRecord(o) && optionId)
            opts.push({ optionId, name: asString(o.name), kind: asString(o.kind) });
    }

    const isQuestion =
        (asOptionalString(tc.toolCallId) ?? "").startsWith("interaction_") ||
        id.toolName === "ask_question";
    if (isQuestion) {
        const prompt = asOptionalString(tc.title) ?? id.summary;
        if (!ts.ctx.requestUserInput) {
            const lbls = opts.map((o) => o.name?.trim() || o.optionId).filter(Boolean);
            const optText = lbls.length > 0 ? ` Options: ${lbls.join(", ")}.` : "";
            emitNotice(
                ts.ctx,
                "info",
                `ACP agent asked: ${prompt}.${optText} (interactive prompts are not supported in this turn).`,
            );
            return CANCEL_OUTCOME;
        }
        const qOpts = opts.map((o) => ({ id: o.optionId, label: o.name?.trim() || o.optionId }));
        const resp = await askUser(ts, {
            prompt,
            source: "driver",
            allowFreeText: true,
            ...compactObj({ options: qOpts.length > 0 ? qOpts : undefined }),
        });
        if (!resp.cancelled) {
            const sel = resp.selectedOptionIds?.find((x) => opts.some((o) => o.optionId === x));
            const ans = resp.answer?.trim();
            const byAns =
                !sel && ans
                    ? opts.find(
                          (o) =>
                              o.optionId === ans ||
                              o.name?.trim().toLowerCase() === ans.toLowerCase(),
                      )?.optionId
                    : undefined;
            const chosenId = sel ?? byAns ?? opts[0]?.optionId;
            if (chosenId) return selectOptOutcome(chosenId);
        }
        return CANCEL_OUTCOME;
    }

    const keepWeb = ts.ctx.strictKeepWebSearch !== false;
    const helper =
        id.toolName === "ask_question" ||
        id.toolName === "update_steps" ||
        id.toolName === "update_focus" ||
        (keepWeb && id.toolName === "search_web");
    if (ts.execMode === "devshell-strict" && !isBridgePerm(tc, id.toolName, ts.mcp) && !helper) {
        emitNotice(
            ts.ctx,
            "warning",
            `Blocked non-DevShell tool "${id.toolName}" in devshell-strict mode.`,
        );
        return selectPermOutcome("deny", opts);
    }
    if (ts.handle.isAgySession && evalAgyPerm(ts, tc, id.toolName) === "allow")
        return selectPermOutcome("approve", opts);

    const input = toJsonValue(tc.rawInput !== undefined ? tc.rawInput : tc);
    const req = {
        source: "driver" as const,
        toolName: id.toolName,
        summary: id.summary,
        input,
        signal: ts.abortCtrl.signal,
    };
    const decision: ApprovalDecision = await pauseIdle(ts, () => ts.ctx.requestApproval(req)).catch(
        (): ApprovalDecision => "deny",
    );
    return selectPermOutcome(decision, opts);
}

class WarmAcpProcessHandle extends BaseWarmCliHandle {
    sessionId?: string;
    canSteer = false;
    supportsImagePrompt = false;
    agentCapabilities: Record<string, unknown> = {};
    sessionState: AcpSessionState = EMPTY_STATE;
    currentModeId?: string;
    onProcessExit?: (error: Error) => void;

    constructor(
        child: ManagedChildProcess,
        readonly rpc: StdioJsonRpcClient,
        public isAgySession: boolean,
        abortGraceMs: number,
    ) {
        super(child, abortGraceMs);
        const fail = (err: Error): void => {
            this.exited = true;
            this.onProcessExit?.(err);
            this.rpc.close(err);
        };
        child.once("error", fail);
        child.once("close", (code, sig) =>
            fail(new Error(this.formatExit("ACP process", code, sig))),
        );
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.onProcessExit = undefined;
        this.rpc.close();
        this.terminateIfRunning();
    }
}

export class AcpDriver implements EngineDriver {
    readonly kind = "acp" as const;
    readonly capabilities: DriverCapabilities = ACP_DRIVER_CAPABILITIES;

    private readonly opts: AcpDriverOptions;
    private readonly spawner: ProcessSpawner;
    private readonly baseEnv: Readonly<Record<string, string | undefined>>;
    private readonly abortGraceMs: number;
    private readonly activeTurns = new Map<
        string,
        { abort: () => void; steer?: (m: string) => Promise<boolean> }
    >();
    readonly #warmPool: WarmProcessPool<WarmAcpProcessHandle>;
    readonly #warmFp = new Map<string, string>();

    constructor(options: AcpDriverOptions = {}) {
        this.opts = options;
        this.spawner = options.spawner ?? defaultProcessSpawner;
        this.baseEnv = options.baseEnv ?? process.env;
        this.abortGraceMs = options.abortGraceMs ?? 2_000;
        this.#warmPool = new WarmProcessPool<WarmAcpProcessHandle>({
            idleTtlMs: options.warmProcessIdleTtlMs,
            ...(options.warmProcessIdleTtlMs === 0 ? { maxSize: 0 } : {}),
        });
    }

    private capCli(
        cmd: string,
        args: readonly string[],
        env: Record<string, string>,
        timeoutMs: number,
        signal?: AbortSignal,
    ) {
        return runCliCapture(this.spawner, cmd, args, env, {
            timeoutMs,
            signal,
            graceMs: this.abortGraceMs,
        });
    }

    async probe(instance: DriverInstanceConfig, signal?: AbortSignal): Promise<DriverHealthStatus> {
        if (!instance.command)
            return {
                available: false,
                installed: false,
                status: "error",
                detail: "ACP driver instance requires command",
            };
        const env = buildEnv(this.baseEnv, instance);
        const health = await probeCliBinary(this.spawner, instance.command, env, {
            timeoutMs: this.opts.probeTimeoutMs ?? 5_000,
            signal,
            models: instance.models,
            graceMs: this.abortGraceMs,
        });
        if (!health.available) return { ...health, installed: false, status: "error" };
        const { models, modelDescriptors } = mergeModelDescriptors([], instance.models);
        const agy = isAgyCmd(instance.command)
            ? { modes: [...AGY_DEFAULT_MODES], reasoningLevels: [...REASONING_EFFORT_ORDER] }
            : {};
        const opt = compactObj({
            models: models.length > 0 ? models : undefined,
            modelDescriptors: modelDescriptors.length > 0 ? modelDescriptors : undefined,
        });
        return { ...health, installed: true, status: "ready", ...agy, ...opt };
    }

    async refreshModels(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly ModelDescriptor[]> {
        if (!instance.command || !isAgyCmd(instance.command))
            return mergeModelDescriptors([], instance.models).modelDescriptors;
        const env = buildEnv(this.baseEnv, instance);
        const cap = await this.capCli(
            instance.command,
            ["models"],
            env,
            this.opts.modelsRefreshTimeoutMs ?? 30_000,
            signal,
        );
        return mergeModelDescriptors(
            cap.ok ? parseAgyModelsOutput(cap.stdout) : [],
            instance.models,
        ).modelDescriptors;
    }

    async probeUsage(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<DriverUsageLimits> {
        const at = new Date().toISOString();
        if (!instance.command || !isAgyCmd(instance.command)) {
            return usageRes(at, {
                unsupported: true,
                message: "ACP agent does not expose CLI usage quota probing.",
            });
        }
        const env = buildEnv(this.baseEnv, instance);
        const ms = this.opts.usageProbeTimeoutMs ?? 15_000;
        let cap = await this.capCli(instance.command, ["usage", "--json"], env, ms, signal);
        if (cap.ok)
            return parseAgyUsageJsonOutput(cap.stdout, at) ?? parseAgyUsageOutput(cap.stdout, at);

        const noJsonRe =
            /unknown flag[^\n]*--json|unexpected argument[^\n]*--json|flag provided but not defined[^\n]*json|unrecognized option[^\n]*--json/iu;
        if (noJsonRe.test(`${cap.stderr}\n${cap.error ?? ""}`)) {
            cap = await this.capCli(instance.command, ["usage"], env, ms, signal);
            if (cap.ok) return parseAgyUsageOutput(cap.stdout, at);
        }

        const combined = `${cap.stderr}\n${cap.error ?? ""}`.trim();
        const detail = cap.stderr.trim() || cap.error?.trim() || "Failed to probe agy usage";
        const unsup: readonly [RegExp, string][] = [
            [
                /please sign in|not signed in|unauthenticated/iu,
                "Sign in with Google to see Antigravity limits.",
            ],
            [
                /unexpected argument "usage"|unknown command "usage"/iu,
                "Update Antigravity to 1.5.22 or newer to see limits.",
            ],
        ];
        const hit = unsup.find(([re]) => re.test(combined));
        if (hit) return usageRes(at, { unsupported: true, message: hit[1] });
        if (
            /\b429\b|too many requests|rate[- ]?limit|resource_exhausted|quota exceeded/iu.test(
                combined,
            )
        ) {
            const secs = Number.parseInt(
                /retry[- ]?after\s*[:=]\s*(\d+)/iu.exec(combined)?.[1] ?? "",
                10,
            );
            const retryMs =
                Number.isFinite(secs) && secs > 0 ? Math.min(secs * 1_000, 3_600_000) : 300_000;
            const t = Date.parse(at);
            return usageRes(at, {
                backoffUntil: Number.isFinite(t) ? new Date(t + retryMs).toISOString() : undefined,
                message: detail,
            });
        }
        return usageRes(at, { message: detail });
    }

    private async mutate(
        ts: TurnState,
        method: string,
        params: Record<string, unknown>,
        desc: string,
    ): Promise<boolean> {
        try {
            await ts.handle.rpc.request(method, params);
            return true;
        } catch (err) {
            if (ts.aborted || ts.ctx.signal.aborted || ts.handle.exited) throw err;
            const unsup = err instanceof JsonRpcError && err.code === -32601;
            const text = unsup
                ? `ACP agent does not support ${method} (${desc}); continuing with agent defaults.`
                : `Failed to apply ${desc} via ${method}: ${formatErrorMessage(err)}`;
            emitNotice(ts.ctx, "warning", text);
            return false;
        }
    }

    private async syncMode(ts: TurnState): Promise<void> {
        const { handle, profile } = ts;
        if (!profile || !handle.sessionId) return;
        const useModes = handle.sessionState.availableModes.length > 0;
        const cfg = useModes ? undefined : findCfg(handle.sessionState.configOptions, "mode");
        const ids = useModes
            ? handle.sessionState.availableModes
            : (cfg?.options.map((c) => c.id) ?? []);
        if (ids.length === 0) return;

        const cs = PROFILE_MODES[profile];
        const matched = handle.isAgySession
            ? resolveAntigravitySessionMode(profile, ids)
            : (cs.find((c) => ids.includes(c)) ??
              cs.map((c) => ids.find((id) => id.toLowerCase() === c.toLowerCase())).find(Boolean));
        const cur = useModes ? handle.currentModeId : (handle.currentModeId ?? cfg?.currentValue);
        if (!matched || !ids.includes(matched) || matched === cur) return;
        const method = useModes ? "session/set_mode" : "session/set_config_option";
        const body = useModes
            ? { sessionId: handle.sessionId, modeId: matched }
            : { sessionId: handle.sessionId, configId: cfg!.id, value: matched };
        if (
            await this.mutate(
                ts,
                method,
                body,
                `mode "${matched}" for approval profile "${profile}"`,
            )
        )
            handle.currentModeId = matched;
    }

    private async initColdSession(ts: TurnState): Promise<string | undefined> {
        const { handle, ctx, mcp } = ts;
        const { rpc } = handle;
        ctx.emit({ type: "startup_phase", phase: "initializing_acp" });

        const initRes = await rpc.request("initialize", {
            protocolVersion: ACP_PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: { name: "portable-devshell-harness", version: "0.1.0" },
        });
        const info = pickRec(initRes, "agentInfo");
        if (/antigravity|^agy(?:\b|_|-)/iu.test(asString(info?.name)?.trim() ?? ""))
            handle.isAgySession = true;
        const ver = parseAntigravityVersion(asString(info?.version));
        handle.canSteer = handle.isAgySession && ver !== undefined && cmpVer(ver, [1, 5, 0]) >= 0;

        const caps = pickRec(initRes, "agentCapabilities") ?? {};
        handle.agentCapabilities = caps;
        const canLoad = caps.loadSession === true || caps.load_session === true;
        const sessCaps = pickRec(caps, "sessionCapabilities", "session_capabilities");
        const canResume =
            (sessCaps?.resume != null && sessCaps.resume !== false) ||
            caps.resumeSession === true ||
            caps.resume_session === true;
        const mcpCaps = pickRec(caps, "mcpCapabilities", "mcp_capabilities");
        handle.supportsImagePrompt =
            pickRec(caps, "promptCapabilities", "prompt_capabilities")?.image === true;

        let mcpServers: ReturnType<typeof buildAcpMcpServers> = [];
        if (mcp) {
            // agy 1.5.22+ omits mcpCapabilities.http: true yet accepts HTTP MCP servers.
            if (mcpCaps?.http === true || handle.isAgySession) mcpServers = buildAcpMcpServers(mcp);
            else
                emitNotice(
                    ctx,
                    "warning",
                    "ACP agent does not advertise HTTP MCP support (agentCapabilities.mcpCapabilities.http); omitting DevShell HTTP MCP bridge.",
                );
        }

        const exposureMode = mcp ? (mcp.exposureMode ?? "deferred-proxy") : undefined;
        const sysAppend = buildDriverDevShellContext(ctx, {
            executionMode: ts.execMode,
            exposureMode,
            mcpToolPrefix: "",
            strictKeepWebSearch: ctx.strictKeepWebSearch !== false,
            driverKind: "acp",
        });

        let sessionMeta: Record<string, unknown> | undefined;
        let sysSentViaMeta = false;
        if (handle.isAgySession) {
            const agy: Record<string, unknown> = {};
            const eagerOk =
                exposureMode === "eager" ||
                exposureMode === "deferred-proxy" ||
                ts.execMode === "devshell-strict";
            if (
                mcp &&
                mcpServers.length > 0 &&
                eagerOk &&
                (ver === undefined || cmpVer(ver, [1, 5, 26]) >= 0)
            ) {
                agy.eagerMcpServers = [mcp.serverName || "devshell-harness"];
            }
            if (sysAppend !== undefined && getAgyPromptAppendFlag(caps) !== false) {
                agy.systemPrompt = { append: sysAppend };
                sysSentViaMeta = true;
            }
            if (Object.keys(agy).length > 0) sessionMeta = { antigravity: agy };
        }

        const auths: Array<{ id: string; type?: string }> = [];
        const rawAuth =
            isRecord(initRes) && Array.isArray(initRes.authMethods) ? initRes.authMethods : [];
        for (const m of rawAuth) {
            const id = isRecord(m) ? asOptionalString(m.id) : undefined;
            if (isRecord(m) && id) auths.push({ id, type: asOptionalString(m.type) });
        }
        let authed = false;
        const tryAuth = async (ignore404: boolean): Promise<boolean> => {
            const agyPref = handle.isAgySession
                ? auths.find((m) => m.id === "oauth-personal")?.id
                : undefined;
            const agentAuth = auths.find((m) => !m.type || m.type === "agent")?.id;
            const methodId =
                agyPref ?? agentAuth ?? (handle.isAgySession ? "oauth-personal" : undefined);
            if (!methodId) return false;
            try {
                await rpc.request("authenticate", { methodId });
                authed = true;
                return true;
            } catch (e) {
                if (ignore404 && e instanceof JsonRpcError && e.code === -32601) return false;
                throw e;
            }
        };
        if (handle.isAgySession && auths.length > 0) await tryAuth(true);

        let isNew = false;
        const openSession = async (): Promise<unknown> => {
            const existingId = ctx.thread.externalSessionId;
            const base = {
                cwd: ts.cwd,
                mcpServers,
                ...(sessionMeta ? { _meta: sessionMeta } : {}),
            };
            const open = async (m: "session/resume" | "session/load"): Promise<unknown> => {
                if (m === "session/load") ts.suppress = true;
                try {
                    const r = await rpc.request(m, { sessionId: existingId, ...base });
                    handle.sessionId = (isRecord(r) && asString(r.sessionId)) || existingId;
                    return r;
                } finally {
                    ts.suppress = false;
                }
            };
            if (existingId) {
                if (handle.isAgySession && canResume) {
                    try {
                        return await open("session/resume");
                    } catch (e) {
                        if (e instanceof JsonRpcError && e.code === -32601 && canLoad)
                            return open("session/load");
                        throw e;
                    }
                }
                if (canLoad) return open("session/load");
                if (canResume) return open("session/resume");
            }
            isNew = true;
            const created = await rpc.request("session/new", base);
            const cid = isRecord(created) ? asString(created.sessionId) : undefined;
            if (!cid) throw new Error("ACP session/new response did not include sessionId");
            handle.sessionId = cid;
            return created;
        };

        let sessionRes: unknown;
        try {
            sessionRes = await openSession();
        } catch (e) {
            if (
                !authed &&
                e instanceof JsonRpcError &&
                e.code === -32000 &&
                (await tryAuth(false))
            ) {
                isNew = false;
                sessionRes = await openSession();
            } else throw e;
        }

        handle.sessionState = parseSessionState(sessionRes);
        handle.currentModeId ??= handle.sessionState.currentModeId;
        emitDiscoveredMeta(ctx, handle.sessionState);
        if (handle.sessionId)
            ctx.emit({ type: "external_session", externalSessionId: handle.sessionId });
        if (!isNew) {
            const agyWindow = resolveAgyContextWindow(ts);
            if (agyWindow !== undefined && ts.emittedContextWindow !== agyWindow) {
                ts.contextWindow = agyWindow;
                ts.emittedContextWindow = agyWindow;
                ctx.emit({ type: "driver_metadata_discovered", contextWindow: agyWindow });
            }
        }
        if (ts.aborted || !handle.sessionId) return undefined;

        const sid = handle.sessionId;
        const desiredModel = ctx.thread.model ?? ts.inst.model;
        const desiredEffort =
            ctx.reasoningEffort ?? ctx.thread.reasoningEffort ?? ts.inst.defaultReasoningEffort;
        const setCfg = (configId: string, value: string, desc: string) =>
            this.mutate(ts, "session/set_config_option", { sessionId: sid, configId, value }, desc);
        const modelCfg = findCfg(handle.sessionState.configOptions, "model");
        if (modelCfg) {
            const target =
                desiredModel ?? (handle.isAgySession ? modelCfg.currentValue : undefined);
            if (target) {
                const val = resolveConcreteModel(
                    target,
                    desiredEffort,
                    modelCfg.options.map((c) => c.id),
                );
                // agy can advertise a current model it has not bound yet; always resend!
                if (handle.isAgySession || val !== modelCfg.currentValue)
                    await setCfg(modelCfg.id, val, `model "${val}"`);
            }
        } else if (handle.sessionState.hasModelsField && desiredModel) {
            const val = resolveConcreteModel(
                desiredModel,
                desiredEffort,
                handle.sessionState.availableModels.map((m) => m.id),
            );
            if (handle.isAgySession || val !== handle.sessionState.currentModelId) {
                await this.mutate(
                    ts,
                    "session/set_model",
                    { sessionId: sid, modelId: val },
                    `model "${val}"`,
                );
            }
        }

        await this.syncMode(ts);

        if (desiredEffort) {
            const effCfg = findCfg(
                handle.sessionState.configOptions,
                "thought_level",
                "reasoning_effort",
                "reasoningEffort",
            );
            const low = desiredEffort.toLowerCase();
            const matched = effCfg?.options.find((c) => c.id.toLowerCase() === low);
            if (effCfg && matched && matched.id !== effCfg.currentValue)
                await setCfg(effCfg.id, matched.id, `reasoning effort "${matched.id}"`);
        }
        const sent = sysSentViaMeta && getAgyPromptAppendFlag(caps) === true;
        return isNew && sysAppend !== undefined && !sent ? sysAppend : undefined;
    }

    private async awaitPrompt(
        ts: TurnState,
        promptBlocks: readonly JsonObject[],
    ): Promise<unknown> {
        const { handle } = ts;
        const idleMs = this.opts.promptIdleTimeoutMs ?? 300_000;
        const maxMs = this.opts.promptMaxTimeoutMs ?? 3_600_000;
        const graceMs = this.abortGraceMs;
        ts.promptInFlight = true;
        let idleT: ReturnType<typeof setTimeout> | undefined;
        let maxT: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;

        const clear = (): void => {
            clearTimeout(idleT);
            clearTimeout(maxT);
            idleT = maxT = ts.idle = undefined;
        };
        const timeout = new Promise<never>((_r, reject) => {
            const fail = (label: string, ms: number): void => {
                if (timedOut) return;
                timedOut = true;
                clear();
                reject(new Error(`ACP session/prompt ${label} timed out after ${ms}ms`));
                if (!handle.exited && handle.sessionId)
                    handle.rpc.notify("session/cancel", { sessionId: handle.sessionId });
                if (!handle.exited) terminateChildProcess(handle.child, graceMs);
            };
            const arm = (): void => {
                clearTimeout(idleT);
                idleT = undefined;
                if (idleMs > 0 && !ts.hasActiveWork) {
                    idleT = setTimeout(() => fail("idle", idleMs), idleMs);
                    idleT.unref?.();
                }
            };
            ts.idle = (pause?: boolean) => {
                if (timedOut) return;
                if (pause === true || ts.hasActiveWork) {
                    clearTimeout(idleT);
                    idleT = undefined;
                } else arm();
            };
            arm();
            if (maxMs > 0) {
                maxT = setTimeout(() => fail("max", maxMs), maxMs);
                maxT.unref?.();
            }
        });

        const primary = handle.rpc.request(
            "session/prompt",
            { sessionId: handle.sessionId, prompt: promptBlocks },
            0,
        );
        primary.catch(() => undefined);
        try {
            const res = await Promise.race([primary, timeout]);
            while (ts.steers.length > 0 && !ts.aborted && !handle.exited && !timedOut) {
                await Promise.race([Promise.allSettled(ts.steers.splice(0)), timeout]);
            }
            return res;
        } finally {
            ts.promptInFlight = false;
            clear();
        }
    }

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        if (context.signal.aborted) return { status: "aborted" };
        if (!instance.command)
            return { status: "failed", error: "ACP driver instance requires command" };

        const { thread } = context;
        const cb = context.capabilityBoundary ?? thread.capabilityBoundary;
        const isStrict = [
            thread.executionMode,
            context.capabilityBoundary?.executionMode,
            thread.capabilityBoundary?.executionMode,
        ].includes("devshell-strict");
        const execMode = isStrict ? "devshell-strict" : (cb?.executionMode ?? thread.executionMode);
        const mcp = execMode === "devshell-disabled" ? undefined : context.mcpBridge;
        const keepWeb = context.strictKeepWebSearch !== false;
        const agyCmd = isAgyCmd(instance.command);
        if (isStrict && !agyCmd)
            return {
                status: "failed",
                error: 'Driver "acp" only supports "devshell-strict" mode with Antigravity ("agy")',
            };

        const env = buildEnv(this.baseEnv, instance);
        const rawCwd = thread.target.worktree?.path ?? thread.target.path;
        const cwd = rawCwd || process.cwd();
        const rawArgs = [...(instance.args ?? [])];
        const args = agyCmd && !rawArgs.includes("acp") ? ["acp", ...rawArgs] : [...rawArgs];
        if (isStrict && agyCmd) {
            try {
                const name = await ensureManagedAgyStrictAgent(
                    keepWeb,
                    env.HOME || this.baseEnv.HOME || undefined,
                );
                if (!rawArgs.some((a) => a === "--agent" || a.startsWith("--agent=")))
                    args.push("--agent", name);
            } catch (e) {
                return {
                    status: "failed",
                    error: `Failed to prepare managed Antigravity strict agent: ${formatErrorMessage(e)}`,
                };
            }
        }

        const profile =
            context.approvalProfile ?? thread.approvalProfile ?? instance.defaultApprovalProfile;
        const effort =
            context.reasoningEffort ?? thread.reasoningEffort ?? instance.defaultReasoningEffort;
        const model = thread.model ?? instance.model;
        const hdrs = mcp?.headers
            ? Object.entries(mcp.headers).sort(([a], [b]) => a.localeCompare(b))
            : null;
        const mcpKey = mcp
            ? [mcp.endpointUrl, mcp.bearerToken, mcp.exposureMode ?? "", mcp.serverName, hdrs]
            : null;
        const fp = JSON.stringify([
            instance.id,
            instance.command,
            args,
            cwd,
            execMode,
            profile ?? "",
            mcpKey,
            model ?? "",
            effort ?? "",
            isStrict ? keepWeb : true,
        ]);

        const warm = this.#warmPool.take(thread.id, fp);
        const isWarm =
            warm !== undefined &&
            warm.isAlive() &&
            thread.externalSessionId !== undefined &&
            warm.sessionId === thread.externalSessionId;
        if (warm && !isWarm) warm.close();

        let handle: WarmAcpProcessHandle;
        if (isWarm && warm) {
            handle = warm;
            handle.resetStderr();
            context.emit({ type: "startup_phase", phase: "reusing_acp" });
        } else {
            context.emit({ type: "startup_phase", phase: "spawning_acp" });
            let child: ManagedChildProcess;
            try {
                child = this.spawner(instance.command, args, {
                    cwd: rawCwd || undefined,
                    env,
                    stdio: ["pipe", "pipe", "pipe"],
                });
            } catch (e) {
                return { status: "failed", error: formatErrorMessage(e) };
            }
            if (!child.stdin || !child.stdout) {
                terminateChildProcess(child, this.abortGraceMs);
                return { status: "failed", error: "ACP stdio streams are unavailable" };
            }
            const rpc = new StdioJsonRpcClient(
                child.stdin,
                child.stdout,
                this.opts.rpcTimeoutMs ?? 30_000,
            );
            handle = new WarmAcpProcessHandle(child, rpc, agyCmd, this.abortGraceMs);
            handle.sessionId = thread.externalSessionId;
        }

        const ts = new TurnState(
            handle,
            context,
            instance,
            cwd,
            execMode,
            mcp,
            profile,
            env.HOME || this.baseEnv.HOME || undefined,
        );
        let released = false;
        let killT: ReturnType<typeof setTimeout> | undefined;
        const done = (status: DriverTurnResult["status"], error?: string): DriverTurnResult => {
            const opt = compactObj({
                error,
                assistantText: ts.assistantText || undefined,
                externalSessionId: handle.sessionId,
                tokenUsage: ts.turnUsage ?? ts.tokenUsage,
            });
            return { status, ...opt };
        };

        handle.onProcessExit = () => {
            clearTimeout(killT);
            killT = undefined;
            if (!ts.abortCtrl.signal.aborted) ts.abortCtrl.abort();
        };
        handle.rpc.setNotificationHandler((m, p) => onNotification(ts, m, p));
        handle.rpc.setRequestHandler((m, p) => onRequest(ts, m, p));

        const performAbort = (): void => {
            if (ts.aborted) return;
            ts.aborted = true;
            if (!ts.abortCtrl.signal.aborted) ts.abortCtrl.abort(context.signal.reason);
            if (!handle.exited && handle.sessionId)
                handle.rpc.notify("session/cancel", { sessionId: handle.sessionId });
            if (!handle.exited) {
                killT = setTimeout(() => {
                    if (!handle.exited) terminateChildProcess(handle.child, this.abortGraceMs);
                }, this.abortGraceMs);
                killT.unref?.();
            }
        };

        const activeTurn = {
            abort: performAbort,
            steer: async (msg: string): Promise<boolean> => {
                const text = msg.trim();
                const sid = handle.sessionId;
                if (
                    !text ||
                    !sid ||
                    !handle.canSteer ||
                    !ts.promptInFlight ||
                    ts.aborted ||
                    handle.exited
                )
                    return false;
                ts.idle?.();
                try {
                    const req = handle.rpc.request(
                        "session/prompt",
                        { sessionId: sid, prompt: [{ type: "text", text }] },
                        0,
                    );
                    ts.steers.push(req.catch(() => undefined));
                    return true;
                } catch {
                    return false;
                }
            },
        };
        this.activeTurns.set(thread.id, activeTurn);
        context.signal.addEventListener("abort", performAbort, { once: true });
        if (context.signal.aborted) performAbort();

        try {
            let promptPrefix: string | undefined;
            if (!isWarm) promptPrefix = await this.initColdSession(ts);
            else {
                if (handle.sessionId)
                    context.emit({ type: "external_session", externalSessionId: handle.sessionId });
                if (!ts.aborted) await this.syncMode(ts);
            }
            if (ts.aborted) return done("aborted");

            const promptText = promptPrefix
                ? `${promptPrefix}\n\n${context.inputText}`
                : context.inputText;
            const blocks = await buildPromptBlocks(
                promptText,
                context.attachments,
                handle.supportsImagePrompt,
            );
            const res = await this.awaitPrompt(ts, blocks);
            emitUsage(ts, parseUsage(res), true);
            const postAgyWindow = resolveAgyContextWindow(ts);
            if (postAgyWindow !== undefined && ts.emittedContextWindow !== postAgyWindow) {
                ts.contextWindow = postAgyWindow;
                ts.emittedContextWindow = postAgyWindow;
                context.emit({ type: "driver_metadata_discovered", contextWindow: postAgyWindow });
            }
            if (ts.aborted || (isRecord(res) && asString(res.stopReason) === "cancelled"))
                return done("aborted");

            const canPool = (): boolean =>
                !ts.aborted && !context.signal.aborted && !handle.exited && handle.isAlive();
            if (handle.sessionId && canPool()) {
                await handle.rpc.drainServerRequests();
                if (canPool()) {
                    handle.onProcessExit = undefined;
                    handle.rpc.setNotificationHandler(() => undefined);
                    handle.rpc.setRequestHandler(async (m) => {
                        throw new JsonRpcError(-32601, `No active turn to handle request: ${m}`);
                    });
                    this.#warmPool.release(thread.id, fp, handle);
                    this.#warmFp.set(thread.id, fp);
                    released = true;
                }
            }
            return done("completed");
        } catch (err) {
            return ts.aborted || context.signal.aborted
                ? done("aborted")
                : done("failed", formatErrorMessage(err));
        } finally {
            context.signal.removeEventListener("abort", performAbort);
            if (this.activeTurns.get(thread.id) === activeTurn) this.activeTurns.delete(thread.id);
            clearTimeout(killT);
            killT = undefined;
            if (!ts.abortCtrl.signal.aborted) ts.abortCtrl.abort();
            if (!released) handle.close();
        }
    }

    async steer(threadId: string, message: string): Promise<boolean> {
        const active = this.activeTurns.get(threadId);
        return active?.steer ? await active.steer(message) : false;
    }

    async forkSession(
        _instance: DriverInstanceConfig,
        sourceThread: ThreadRecord,
        _targetThread: ThreadRecord,
        fromTurnId?: string,
    ) {
        const sid = sourceThread.externalSessionId;
        const fp = sid && !fromTurnId ? this.#warmFp.get(sourceThread.id) : undefined;
        const warm = fp ? this.#warmPool.take(sourceThread.id, fp) : undefined;
        if (!warm) return { forked: false };
        try {
            const caps = pickRec(
                warm.agentCapabilities,
                "sessionCapabilities",
                "session_capabilities",
            );
            if (!warm.isAlive() || !caps?.fork) return { forked: false };
            const cwd = sourceThread.target.worktree?.path ?? sourceThread.target.path;
            const res = await warm.rpc.request("session/fork", {
                sessionId: sid,
                ...compactObj({ cwd: cwd || undefined }),
                mcpServers: [],
            });
            const next = isRecord(res) ? pickString(res, "sessionId", "session_id") : undefined;
            return next && next !== sid
                ? { forked: true, externalSessionId: next }
                : { forked: false };
        } catch {
            return { forked: false };
        } finally {
            if (warm.isAlive()) this.#warmPool.release(sourceThread.id, fp!, warm);
            else {
                this.#warmFp.delete(sourceThread.id);
                warm.close();
            }
        }
    }

    async abort(threadId: string): Promise<void> {
        this.activeTurns.get(threadId)?.abort();
        this.#warmFp.delete(threadId);
        await this.#warmPool.evict(threadId);
    }

    async dispose(): Promise<void> {
        for (const active of this.activeTurns.values()) active.abort();
        this.#warmFp.clear();
        await this.#warmPool.disposeAll();
    }
}
