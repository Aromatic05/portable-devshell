import type {
    AttachmentRef,
    DriverModelInfo,
    ReasoningEffort,
    TokenUsage,
} from "@portable-devshell/harness-contracts";
import {
    asString,
    isRecord,
    loadImageBase64,
    pickNumber,
    pickRecord,
    toJsonValue,
} from "@portable-devshell/harness-driver-core";

const ANSI_CSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "gu");
const PI_REASONING_LEVELS: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

export function parseCompactTokenCount(raw: string): number | undefined {
    const m = /^(\d+(?:\.\d+)?)([KMB])?$/iu.exec(raw.trim());
    if (!m) return undefined;
    const base = Number.parseFloat(m[1]!);
    if (!Number.isFinite(base) || base <= 0) return undefined;
    const unit = m[2]?.toUpperCase();
    const mult = unit === "B" ? 1_000_000_000 : unit === "M" ? 1_000_000 : unit === "K" ? 1_000 : 1;
    return Math.round(base * mult);
}

export function parsePiModelsOutput(stdout: string): DriverModelInfo[] {
    const out: DriverModelInfo[] = [];
    const seen = new Set<string>();
    for (const rawLine of stdout.split("\n")) {
        const line = rawLine.replace(ANSI_CSI_RE, "").trim();
        if (!line || /^provider\s+model\b/iu.test(line)) continue;
        const cols = line
            .split(/\s{2,}/u)
            .map((c) => c.trim())
            .filter(Boolean);
        if (cols.length < 2) continue;
        const [provider, model, ctxRaw, , thinkingRaw] = cols;
        if (!provider || !model) continue;
        const id = `${provider}/${model}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const contextWindow = ctxRaw ? parseCompactTokenCount(ctxRaw) : undefined;
        const hasThinking = thinkingRaw?.toLowerCase() === "yes";
        out.push({
            id,
            name: `${model} (${provider})`,
            ...(contextWindow ? { contextWindow } : {}),
            ...(hasThinking ? { reasoningLevels: PI_REASONING_LEVELS } : {}),
        });
    }
    return out;
}

export function splitPiModelId(raw: string): {
    readonly provider?: string;
    readonly modelId: string;
} {
    const trimmed = raw.trim();
    const slash = trimmed.indexOf("/");
    if (slash > 0 && slash < trimmed.length - 1) {
        return {
            provider: trimmed.slice(0, slash),
            modelId: trimmed.slice(slash + 1),
        };
    }
    return { modelId: trimmed };
}

export function buildPiImages(attachments?: readonly AttachmentRef[]): {
    readonly images: Array<{ type: "image"; data: string; mimeType: string }>;
    readonly extraNotes: string[];
} {
    const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
    const extraNotes: string[] = [];
    for (const att of attachments ?? []) {
        if (att.mimeType.toLowerCase().startsWith("image/") && att.url) {
            const img = loadImageBase64(att.url, att.mimeType);
            if (img) {
                images.push({ type: "image", data: img.base64, mimeType: img.mimeType });
                continue;
            }
        }
        extraNotes.push(
            `[Attachment: ${att.name} (${att.mimeType}${att.url ? `, ${att.url}` : ""})]`,
        );
    }
    return { images, extraNotes };
}

export function parsePiMessageUsage(
    message: unknown,
    fallbackContextWindow?: number,
): TokenUsage | undefined {
    if (!isRecord(message)) return undefined;
    const u = pickRecord(message, "usage");
    if (!u) return undefined;
    const input = pickNumber(u, "input", "inputTokens", "input_tokens") ?? 0;
    const output = pickNumber(u, "output", "outputTokens", "output_tokens") ?? 0;
    const cacheRead = pickNumber(u, "cacheRead", "cachedTokens", "cached_tokens");
    const cacheWrite = pickNumber(u, "cacheWrite", "cachedWriteTokens") ?? 0;
    const total = pickNumber(u, "totalTokens", "total_tokens");
    if (input === 0 && output === 0 && cacheRead === undefined && total === undefined) {
        return undefined;
    }
    const inputTokens = Math.max(0, Math.floor(input + (cacheRead ?? 0) + cacheWrite));
    return {
        inputTokens,
        outputTokens: Math.max(0, Math.floor(output)),
        ...(cacheRead !== undefined ? { cachedTokens: Math.max(0, Math.floor(cacheRead)) } : {}),
        ...(total !== undefined ? { totalTokens: Math.max(0, Math.floor(total)) } : {}),
        ...(fallbackContextWindow ? { contextWindow: fallbackContextWindow } : {}),
    };
}

export function formatPiToolResult(result: unknown): string | undefined {
    if (result == null) return undefined;
    if (typeof result === "string") return result;
    if (isRecord(result) && Array.isArray(result.content)) {
        const parts = result.content
            .map((c) => (isRecord(c) && typeof c.text === "string" ? c.text : undefined))
            .filter((s): s is string => Boolean(s));
        if (parts.length > 0) return parts.join("\n");
    }
    const text = isRecord(result) ? asString(result.text ?? result.output) : undefined;
    if (text) return text;
    return JSON.stringify(toJsonValue(result) ?? null);
}
