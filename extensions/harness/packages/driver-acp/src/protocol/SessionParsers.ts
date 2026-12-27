import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import { resolveAgyContextWindow } from "../agy/AntigravityCompat.js";
import {
    EMPTY_STATE,
    pickRec,
    PROFILE_MODES,
    type AcpChoice,
    type AcpConfigOpt,
    type AcpSessionState,
    type TurnState,
} from "../process/WarmHandle.js";

const { asOptionalString, asString, compactObj, isRecord, pickNumber, pickString, toJsonValue } =
    Core;
const PROMPT_CACHE_TTL_MS = 5 * 60_000;

export const parseAcpPlanSteps = Core.parsePlanStepsFromPayload;

export type ParsedUsage = {
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
    cachedWriteTokens?: number;
    cachedExclusive?: boolean;
    contextWindow?: number;
    isContextSnapshot?: boolean;
};

export function emitDiscoveredMeta(ctx: Core.DriverTurnContext, st: AcpSessionState): void {
    const cfgOpts = (k: string): AcpChoice[] =>
        st.configOptions.filter((o) => o.category === k || o.id === k).flatMap((o) => o.options);
    const byId = new Map<string, Core.RawModelEntry>();
    const explicitWindows = new Map<string, number>();
    for (const c of st.availableModels.length > 0 ? st.availableModels : cfgOpts("model")) {
        if (c.id && !byId.has(c.id))
            byId.set(c.id, {
                id: c.id,
                ...compactObj({
                    label: c.name,
                    description: c.description,
                    contextWindow: c.contextWindow,
                }),
            });
        if (c.id && c.contextWindow !== undefined) {
            explicitWindows.set(c.id, c.contextWindow);
            explicitWindows.set(Core.stripEffortSuffix(c.id).stem, c.contextWindow);
        }
    }
    const modeIds =
        st.availableModes.length > 0 ? st.availableModes : cfgOpts("mode").map((c) => c.id);
    const modes = new Set<C.ApprovalProfile>();
    const entries = Object.entries(PROFILE_MODES) as Array<[C.ApprovalProfile, readonly string[]]>;
    for (const id of modeIds) {
        const low = id.trim().toLowerCase();
        const found = entries.find(
            ([p, cs]) => low === p || cs.some((c) => c.toLowerCase() === low),
        );
        if (found) modes.add(found[0]);
    }
    const models = Core.foldEffortSuffixedModels([...byId.values()], {
        defaultSupportsVision: true,
    }).map((m) => {
        const explicit = explicitWindows.get(m.id);
        if (explicit !== undefined) return { ...m, contextWindow: explicit };
        const { contextWindow: _inferred, ...rest } = m;
        return rest;
    });
    if (models.length === 0 && modes.size === 0) return;
    ctx.emit({
        type: "driver_metadata_discovered",
        ...compactObj({
            models: models.length > 0 ? models : undefined,
            modes: modes.size > 0 ? [...modes] : undefined,
        }),
    });
}

export function resolveConcreteModel(
    desired: string,
    effort: C.ReasoningEffort | undefined,
    ids: readonly string[],
): string {
    if (ids.length === 0) return desired;
    const ci = (cand: string) => ids.find((id) => id.toLowerCase() === cand.toLowerCase());
    if (effort && !Core.stripEffortSuffix(desired).effort) {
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

export async function buildPromptBlocks(
    text: string,
    attachments?: readonly C.AttachmentRecord[],
    supportsImage = false,
): Promise<C.JsonObject[]> {
    const blocks: C.JsonObject[] = [{ type: "text", text }];
    for (const att of attachments ?? []) {
        if (supportsImage) {
            const img = await Core.loadAttachmentImageBase64(att);
            if (img) {
                blocks.push({ type: "image", data: img.base64Data, mimeType: img.mimeType });
                continue;
            }
        }
        blocks.push({ type: "text", text: `[Attachment: ${Core.formatAttachmentRef(att)}]` });
    }
    return blocks;
}

function parseChoiceContextWindow(e: Record<string, unknown>): number | undefined {
    const keys = [
        "contextWindow",
        "context_window",
        "maxContextTokens",
        "max_context_tokens",
    ] as const;
    const raw = pickNumber(e, ...keys) ?? pickNumber(pickRec(e, "_meta"), ...keys);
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
                if (id)
                    out.push({
                        id,
                        name: asString(e.name),
                        description: asString(e.description),
                        ...compactObj({ contextWindow: parseChoiceContextWindow(e) }),
                    });
            }
        }
    }
    return out;
}

export function parseSessionState(raw: unknown): AcpSessionState {
    if (!isRecord(raw)) return EMPTY_STATE;
    const mObj = pickRec(raw, "models");
    const mdObj = pickRec(raw, "modes");
    const rawOpts = raw.configOptions ?? raw.config_options;
    const configOptions: AcpConfigOpt[] = [];
    for (const e of Array.isArray(rawOpts) ? rawOpts : []) {
        const id = isRecord(e) ? asString(e.id) : undefined;
        if (isRecord(e) && id)
            configOptions.push({
                id,
                category: asString(e.category),
                currentValue: pickString(e, "currentValue", "current_value"),
                options: parseChoices(e.options, ["value", "id"]),
            });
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

export function parseCommands(raw: unknown): C.SlashCommandDescriptor[] {
    if (!Array.isArray(raw)) return [];
    const byName = new Map<string, C.SlashCommandDescriptor>();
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

export function extractText(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map(extractText).filter(Boolean).join("\n");
    if (!isRecord(content)) return "";
    if (asString(content.type) === "text") return asString(content.text) ?? "";
    return isRecord(content.content)
        ? extractText(content.content)
        : (asString(content.text) ?? asString(content.output) ?? "");
}

export function formatOut(rawOutput: unknown, content: unknown): string | undefined {
    const text = extractText(content);
    if (text) return text;
    if (rawOutput == null) return undefined;
    return typeof rawOutput === "string" ? rawOutput : JSON.stringify(toJsonValue(rawOutput));
}

export function buildAcpMcpServers(mcp?: Core.DriverMcpInjection): Array<{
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
            headers: Core.buildMcpHeaderList(mcp, { defaultExposure: "deferred-proxy" }),
        },
    ];
}

const nonNegInt = (v: number | undefined) =>
    v !== undefined && v >= 0 ? Math.floor(v) : undefined;

export function parseUsage(raw: unknown, allowShorthand = false): ParsedUsage | undefined {
    if (!isRecord(raw)) return undefined;
    const nested = pickRec(raw, "usage", "tokenUsage", "token_usage");
    const u = nested ?? raw;
    const shorthand = allowShorthand || nested !== undefined;
    const contextUsed = nonNegInt(
        pickNumber(u, "contextUsed", "context_used", "contextTokens", "context_tokens") ??
            (shorthand ? pickNumber(u, "used") : undefined),
    );
    const inputTokens =
        contextUsed ??
        nonNegInt(pickNumber(u, "inputTokens", "input_tokens", "promptTokens", "prompt_tokens"));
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
    const cachedTokens =
        acpCachedRead ??
        nonNegInt(
            pickNumber(
                u,
                "cachedTokens",
                "cached_tokens",
                "cachedInputTokens",
                "cached_input_tokens",
            ),
        );
    const cachedWriteTokens = nonNegInt(
        pickNumber(
            u,
            "cachedWriteTokens",
            "cached_write_tokens",
            "cacheCreationInputTokens",
            "cache_creation_input_tokens",
        ),
    );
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
        cachedExclusive:
            acpCachedRead !== undefined || cachedWriteTokens !== undefined ? true : undefined,
        contextWindow,
        isContextSnapshot: contextUsed !== undefined ? true : undefined,
    });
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

export function emitUsage(ts: TurnState, u: ParsedUsage | undefined, isFinal = false): void {
    if (!u) return;
    const contextWindow = resolveAgyContextWindow(ts) ?? u.contextWindow ?? ts.contextWindow;
    if (contextWindow !== undefined) ts.contextWindow = contextWindow;
    if (
        u.inputTokens !== undefined ||
        u.outputTokens !== undefined ||
        u.cachedTokens !== undefined ||
        u.cachedWriteTokens !== undefined
    ) {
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
        } else {
            const rawIn = u.inputTokens ?? prev?.inputTokens ?? 0;
            const cachedRead = u.cachedTokens;
            const cachedWrite = u.cachedWriteTokens ?? 0;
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
            const turnUsage: C.TokenUsage = {
                inputTokens: normalizedInput,
                outputTokens,
                ...compactObj({ cachedTokens: cachedRead, promptCacheExpiresAt }),
            };
            if (isFinal) ts.turnUsage = turnUsage;
            ts.tokenUsage =
                ts.contextUsed !== undefined
                    ? {
                          inputTokens: ts.contextUsed,
                          outputTokens,
                          ...compactObj({
                              cachedTokens:
                                  cachedRead !== undefined && normalizedInput > 0
                                      ? Math.min(
                                            ts.contextUsed,
                                            Math.round(
                                                ts.contextUsed * (cachedRead / normalizedInput),
                                            ),
                                        )
                                      : prev?.cachedTokens,
                              promptCacheExpiresAt,
                          }),
                      }
                    : turnUsage;
        }
        ts.ctx.emit({
            type: "token_usage",
            inputTokens: ts.tokenUsage.inputTokens,
            outputTokens: ts.tokenUsage.outputTokens,
            ...compactObj({
                cachedTokens: ts.tokenUsage.cachedTokens,
                contextWindow,
                promptCacheExpiresAt: ts.tokenUsage.promptCacheExpiresAt,
            }),
        });
    }
    if (contextWindow !== undefined && ts.emittedContextWindow !== contextWindow) {
        ts.emittedContextWindow = contextWindow;
        ts.ctx.emit({ type: "driver_metadata_discovered", contextWindow });
    }
}
