import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import { buildClaudeChildEnv, runOneShotStream, writableStdin } from "../process/WarmHandle.js";
import * as SJ from "./StreamJson.js";

export const CLAUDE_MODES = ["plan", "supervised", "workspace-auto", "full-auto"] as const;
export const CLAUDE_REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export const CLAUDE_STRICT_HELPER_TOOLS = ["AskUserQuestion", "TodoWrite", "Skill", "ToolSearch"];
export const CLAUDE_STRICT_WEB_TOOLS = ["WebSearch", "WebFetch"];

export const CLAUDE_DEFAULT_SLASH_COMMANDS: readonly C.SlashCommandDescriptor[] = `
compact|Compact conversation history to free context
clear|Clear current conversation context
review|Review changes in the current workspace
plan|Create a step-by-step plan before making edits
`
    .trim()
    .split("\n")
    .map((l) => {
        const [name, description] = l.split("|");
        return { name, description, source: "provider" };
    });

export const CLAUDE_DEFAULT_MODEL_DESCRIPTORS: readonly C.ModelDescriptor[] = (
    [
        ["claude-sonnet-4-6", "Claude Sonnet 4.6", "medium"],
        ["claude-opus-4-6", "Claude Opus 4.6", "high"],
        ["claude-haiku-4-5", "Claude Haiku 4.5", "low"],
    ] as const
).map(([id, label, defaultEffort]) => ({
    id,
    label,
    contextWindow: 200_000,
    reasoningLevels: CLAUDE_REASONING_LEVELS,
    defaultEffort,
    supportsVision: true,
}));

export const BASE_STREAM_ARGS =
    "--print --verbose --input-format stream-json --output-format stream-json".split(" ");
export const PROBE_ARGS = [
    ...BASE_STREAM_ARGS,
    "--settings",
    '{"disableAllHooks":true}',
    "--mcp-config",
    '{"mcpServers":{}}',
];

const VALID_EFFORTS = new Set<C.ReasoningEffort>(CLAUDE_REASONING_LEVELS);
const ACCT_KEYS = ["email", "subscriptionType", "tokenSource", "apiKeySource", "apiProvider"];
const SUB_TIERS: Record<string, string> = Object.fromEntries(
    "max:Max max5x:Max maxplan:Max max5:Max max20x:Ultra max20:Ultra enterprise:Enterprise team:Team pro:Pro free:Free"
        .split(" ")
        .map((p) => p.split(":")),
);

export type InitAccount = Partial<Record<string, string>>;
export interface InitProbeData {
    readonly version?: string;
    readonly models: readonly C.ModelDescriptor[];
    readonly commands: readonly C.SlashCommandDescriptor[];
    readonly account?: InitAccount;
}
export type UsageResp =
    | { readonly ok: true; readonly payload: Record<string, unknown> }
    | { readonly ok: false; readonly error: string };
export type ControlProbeResult =
    | { readonly ok: true; readonly init: InitProbeData; readonly usageResponse?: UsageResp }
    | { readonly ok: false; readonly installed: boolean; readonly error: string };

export const buildClaudeStrictToolsWhitelist = (keepWeb?: boolean): string =>
    [...CLAUDE_STRICT_HELPER_TOOLS, ...(keepWeb !== false ? CLAUDE_STRICT_WEB_TOOLS : [])].join(
        ",",
    );

export function inferClaudeContextWindow(modelId: string, desc?: string, label?: string): number {
    const text = `${modelId} ${label ?? ""} ${desc ?? ""}`;
    return /\[\s*1m\s*\]|\b1m\b|1,000,000/iu.test(text)
        ? 1_000_000
        : /\b(?:262k|256k)\b|262,?144/iu.test(text)
          ? 262_144
          : 200_000;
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

export function resolveAuthStatus(
    account: InitAccount | undefined,
    baseUrl?: string,
): C.DriverAuthStatus {
    const custom = isCustomAnthropicBaseUrl(baseUrl);
    if (!account)
        return custom
            ? {
                  status: "unknown",
                  label: "Custom API endpoint",
                  ...Core.compactObj({ endpoint: baseUrl }),
              }
            : { status: "unknown" };
    const thirdParty = account.apiProvider !== undefined && account.apiProvider !== "firstParty";
    const hasKey = Boolean(account.apiKeySource) && account.apiKeySource !== "none";
    const tok = account.tokenSource?.toLowerCase().replace(/[\s_-]+/gu, "") ?? "";
    if (
        !custom &&
        !thirdParty &&
        account.tokenSource === "none" &&
        !hasKey &&
        !account.email &&
        !account.subscriptionType
    )
        return { status: "unauthenticated", label: "Claude CLI" };
    let label = "Claude CLI";
    if (account.apiProvider === "bedrock") label = "Amazon Bedrock";
    else if (thirdParty && account.apiProvider !== "gateway") label = "Cloud provider";
    else if (custom) label = "Custom API endpoint";
    else if (hasKey || /^(apikey|anthropicapikey|anthropicauthtoken)$/u.test(tok))
        label = "Claude API Key";
    else if (account.subscriptionType) {
        const sub = account.subscriptionType;
        const key = sub
            .toLowerCase()
            .replace(/[\s_-]+/gu, "")
            .replace(/^claude|subscription$/gu, "");
        const title = sub
            .split(/[\s_-]+/gu)
            .filter(Boolean)
            .map((p) => p[0].toUpperCase() + p.slice(1).toLowerCase())
            .join(" ");
        label = `Claude ${SUB_TIERS[key] ?? title} Subscription`;
    }
    return {
        status: "authenticated",
        label,
        ...Core.compactObj({ email: account.email, endpoint: baseUrl }),
    };
}

export function parseInitializeResponse(payload: Record<string, unknown>): InitProbeData {
    const rawModels = Array.isArray(payload.models) ? payload.models.filter(Core.isRecord) : [];
    const defRes = Core.asOptionalString(
        rawModels.find((e) => Core.asOptionalString(e.value) === "default")?.resolvedModel,
    );
    const seen = new Set<string>();
    const models: C.ModelDescriptor[] = [];
    for (const e of rawModels) {
        const id = Core.asOptionalString(e.value);
        if (!id || id === "default" || seen.has(id)) continue;
        seen.add(id);
        const [label, description] = [
            Core.asOptionalString(e.displayName),
            Core.asOptionalString(e.description),
        ];
        const levels = [
            ...new Set(
                (Array.isArray(e.supportedEffortLevels) ? e.supportedEffortLevels : [])
                    .map(
                        (l) =>
                            Core.asOptionalString(l)?.toLowerCase() as
                                C.ReasoningEffort | undefined,
                    )
                    .filter((eff): eff is C.ReasoningEffort =>
                        Boolean(eff && VALID_EFFORTS.has(eff)),
                    ),
            ),
        ];
        const cw = Core.pickNumber(e, "contextWindow", "context_window");
        const isDefault =
            defRes && (id === defRes || Core.asOptionalString(e.resolvedModel) === defRes)
                ? true
                : undefined;
        models.push({
            id,
            ...Core.compactObj({ label, description, isDefault }),
            contextWindow:
                cw && cw > 0 ? Math.floor(cw) : inferClaudeContextWindow(id, description, label),
            reasoningLevels: levels.length ? levels : CLAUDE_REASONING_LEVELS,
            supportsVision: true,
        });
    }
    const acct = Core.isRecord(payload.account) ? payload.account : undefined;
    const account: InitAccount | undefined = acct
        ? Object.fromEntries(
              ACCT_KEYS.map((k) => [k, Core.asOptionalString(acct[k])]).filter(([, v]) => v),
          )
        : undefined;
    return {
        models,
        commands: SJ.parseSlashCommands(payload.commands) ?? [],
        ...Core.compactObj({
            version: Core.asOptionalString(payload.claude_code_version),
            account,
        }),
    };
}

export function buildModelDescriptors(
    discovered: readonly C.ModelDescriptor[],
    configured?: readonly string[],
): readonly C.ModelDescriptor[] {
    const seen = new Set<string>();
    const extra: C.ModelDescriptor[] = (configured ?? []).flatMap((r) => {
        const id = r.trim();
        return id
            ? [
                  {
                      id,
                      contextWindow: inferClaudeContextWindow(id),
                      reasoningLevels: CLAUDE_REASONING_LEVELS,
                      supportsVision: true,
                  },
              ]
            : [];
    });
    return [
        ...(discovered.length ? discovered : CLAUDE_DEFAULT_MODEL_DESCRIPTORS),
        ...extra,
    ].filter((m) => (m.id && !seen.has(m.id) ? Boolean(seen.add(m.id)) : false));
}

export function parseGetUsagePayload(
    payload: Record<string, unknown>,
    checkedAt: string,
    accountEmail?: string,
): C.DriverUsageLimits {
    const rl = Core.isRecord(payload.rate_limits) ? payload.rate_limits : undefined;
    const base = {
        checkedAt,
        source: "active_probe" as const,
        ...Core.compactObj({ accountEmail }),
    };
    if (Core.asBoolean(payload.rate_limits_available) === false || !rl)
        return {
            ...base,
            windows: [],
            unsupported: true,
            message: "Subscription quota windows are not available for this Claude account.",
        };
    const windows: C.UsageQuotaWindow[] = [];
    const add = (
        id: string,
        kind: C.UsageQuotaWindow["kind"],
        label: string,
        rawPct: unknown,
        mins: number,
        reset?: unknown,
    ) => {
        const pct = Core.asNumber(rawPct);
        if (pct !== undefined) windows.push(SJ.buildQuotaWindow(id, kind, label, pct, mins, reset));
    };
    for (const [k, kind, label, mins] of [
        ["five_hour", "session", "5-Hour Session", 300],
        ["seven_day", "weekly", "7-Day Weekly", 10_080],
    ] as const)
        if (Core.isRecord(rl[k]))
            add(k, kind, label, rl[k].utilization, mins, rl[k].resets_at ?? rl[k].resetsAt);
    for (const [i, e] of (Array.isArray(rl.model_scoped) ? rl.model_scoped : []).entries()) {
        const name = Core.isRecord(e) ? Core.asOptionalString(e.display_name) : undefined;
        if (!Core.isRecord(e) || !name) continue;
        const slug = name
            .toLowerCase()
            .replace(/[^a-z0-9]+/gu, "_")
            .replace(/^_|_$/gu, "");
        add(
            `model_scoped_${slug || i}`,
            "weekly",
            name,
            e.utilization,
            10_080,
            e.resets_at ?? e.resetsAt,
        );
    }
    const extra = Core.isRecord(rl.extra_usage) ? rl.extra_usage : undefined;
    if (extra && Core.asBoolean(extra.is_enabled) === true) {
        const [used, limit] = [
            Core.asNumber(extra.used_credits),
            Core.asNumber(extra.monthly_limit),
        ];
        add(
            "monthly_spend",
            "monthly",
            "Monthly Spend",
            used !== undefined && limit && limit > 0 ? (used / limit) * 100 : extra.utilization,
            43_200,
        );
    }
    return { ...base, windows };
}

export async function runClaudeControlProbe(opts: {
    spawner: Core.ProcessSpawner;
    baseEnv: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs: number;
    abortGraceMs: number;
    hasManagedMcp: () => Promise<boolean>;
    instance: C.DriverInstanceConfig;
    includeUsage: boolean;
    signal?: AbortSignal;
}): Promise<ControlProbeResult> {
    let initData: InitProbeData | undefined;
    const args = (await opts.hasManagedMcp()) ? PROBE_ARGS : [...PROBE_ARGS, "--strict-mcp-config"];
    return runOneShotStream<ControlProbeResult>({
        spawner: opts.spawner,
        command: opts.instance.command ?? "claude",
        args,
        env: buildClaudeChildEnv(opts.baseEnv, opts.instance, true),
        stdin: SJ.formatClaudeControlRequest("probe-init-1", { subtype: "initialize" }),
        timeoutMs: opts.probeTimeoutMs,
        abortGraceMs: opts.abortGraceMs,
        signal: opts.signal,
        onFail: (error, installed) => ({ ok: false, installed, error }),
        onLine: (line, child, finish) => {
            const p = SJ.parseClaudeStreamLine(line);
            if (p?.kind !== "control_response") return;
            if (p.requestId === "probe-init-1") {
                if (p.subtype === "error")
                    return finish({
                        ok: false,
                        installed: true,
                        error: p.error ?? "Claude initialize request failed",
                    });
                initData = parseInitializeResponse(p.response ?? {});
                if (!opts.includeUsage) return finish({ ok: true, init: initData });
                const stdin = writableStdin(child);
                if (!stdin)
                    return finish({
                        ok: true,
                        init: initData,
                        usageResponse: { ok: false, error: "Claude stdin closed before get_usage" },
                    });
                try {
                    stdin.write(
                        SJ.formatClaudeControlRequest("probe-usage-1", {
                            subtype: "get_usage",
                            skipBehaviors: true,
                        }),
                    );
                } catch (err) {
                    finish({
                        ok: true,
                        init: initData,
                        usageResponse: { ok: false, error: Core.formatErrorMessage(err) },
                    });
                }
            } else if (p.requestId === "probe-usage-1" && initData) {
                finish({
                    ok: true,
                    init: initData,
                    usageResponse:
                        p.subtype === "error"
                            ? { ok: false, error: p.error ?? "get_usage failed" }
                            : { ok: true, payload: p.response ?? {} },
                });
            }
        },
    });
}
