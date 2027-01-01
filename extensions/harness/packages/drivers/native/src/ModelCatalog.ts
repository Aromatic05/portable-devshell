import {
    compactObject,
    type DriverInstanceConfig,
    type DriverModelInfo,
    type ReasoningEffort,
} from "@portable-devshell/harness-contracts";
import {
    DriverError,
    asNumber,
    isRecord,
    pickBoolean,
    pickString,
} from "@portable-devshell/harness-driver-core";

import { normalizeBaseUrl, resolveApiKey, resolveNativeProtocol, type FetchLike } from "./Types.js";

const DEFAULT_MODEL_TIMEOUT_MS = 10_000;
const ALL_REASONING_LEVELS: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

function pickPositiveInt(
    obj: Record<string, unknown>,
    keys: readonly string[],
): number | undefined {
    for (const key of keys) {
        const val = asNumber(obj[key]);
        if (val !== undefined && val > 0) return Math.floor(val);
    }
    return undefined;
}

/**
 * Parses upstream `/models` JSON response strictly from upstream payload.
 * Never invents fallback models or hardcoded context window tables.
 */
export function parseUpstreamModelsResponse(raw: unknown): DriverModelInfo[] {
    if (!isRecord(raw)) return [];
    const entries = Array.isArray(raw.data)
        ? raw.data
        : Array.isArray(raw.models)
          ? raw.models
          : undefined;
    if (!entries || entries.length === 0) return [];

    const seen = new Set<string>();
    const models: DriverModelInfo[] = [];

    for (const entry of entries) {
        if (!isRecord(entry)) continue;
        const rawId = pickString(entry, "id", "name")?.trim();
        const id = rawId?.replace(/^models\//u, "");
        if (!id || seen.has(id)) continue;
        seen.add(id);

        const name = pickString(entry, "display_name", "displayName", "name", "label")?.trim();
        const contextWindow = pickPositiveInt(entry, [
            "context_window",
            "contextWindow",
            "context_length",
            "max_input_tokens",
            "inputTokenLimit",
        ]);
        const supportsSearchTool = pickBoolean(entry, "supports_search_tool", "supportsSearchTool");
        const supportsReasoning = pickBoolean(entry, "reasoning", "thinking");

        models.push({
            id,
            ...compactObject({
                name: name && name !== id ? name : undefined,
                contextWindow,
                supportsSearchTool,
                reasoningLevels: supportsReasoning === true ? ALL_REASONING_LEVELS : undefined,
            }),
        });
    }

    return models;
}

export interface FetchModelsOptions {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetchImpl?: FetchLike;
    readonly timeoutMs?: number;
}

/**
 * Queries the real upstream `/models` API for a native provider instance.
 * Returns `[]` if upstream returns an empty model list (never falls back to mock/cached models).
 */
export async function fetchNativeModels(
    config: DriverInstanceConfig,
    signal?: AbortSignal,
    options: FetchModelsOptions = {},
): Promise<readonly DriverModelInfo[]> {
    if (signal?.aborted) {
        throw new DriverError("driver.aborted", "Model refresh aborted", false);
    }

    const protocol = resolveNativeProtocol(config);
    const defaultBase =
        protocol === "anthropic"
            ? "https://api.anthropic.com"
            : protocol === "google-gemini"
              ? "https://generativelanguage.googleapis.com"
              : "https://api.openai.com/v1";
    const base = normalizeBaseUrl(config.apiBaseUrl, defaultBase);

    const endpoints = base.endsWith("/models")
        ? [base]
        : protocol === "google-gemini"
          ? base.endsWith("/v1beta") || base.endsWith("/v1")
              ? [`${base}/models`]
              : [`${base}/v1beta/models`, `${base}/v1/models`]
          : base.endsWith("/v1")
            ? [`${base}/models`]
            : [`${base}/v1/models`, `${base}/models`];

    const apiKey = resolveApiKey(config, options.env);
    const headers: Record<string, string> = {
        accept: "application/json",
        ...(protocol === "anthropic"
            ? {
                  "anthropic-version": "2023-06-01",
                  ...(apiKey ? { "x-api-key": apiKey } : {}),
              }
            : protocol === "google-gemini"
              ? apiKey
                  ? { "x-goog-api-key": apiKey }
                  : {}
              : apiKey
                ? { authorization: `Bearer ${apiKey}` }
                : {}),
    };

    const fetchFn = options.fetchImpl ?? fetch;
    const timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
    let lastError: DriverError | undefined;

    for (let i = 0; i < endpoints.length; i++) {
        const endpoint = endpoints[i]!;
        if (signal?.aborted) {
            throw new DriverError("driver.aborted", "Model refresh aborted", false);
        }
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

        try {
            const res = await fetchFn(endpoint, {
                method: "GET",
                headers,
                signal: reqSignal,
            });
            if (res.ok) {
                const payload: unknown = await res.json();
                return parseUpstreamModelsResponse(payload);
            }
            const bodyText = await res.text().catch(() => "");
            lastError = new DriverError(
                res.status === 401 || res.status === 403 ? "driver.unauthorized" : "driver.http",
                `Upstream /models returned HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`,
                res.status >= 500 || res.status === 429,
            );
            // Retry alternate endpoint path only on 404/405
            if (res.status !== 404 && res.status !== 405) {
                throw lastError;
            }
        } catch (err: unknown) {
            if (signal?.aborted) {
                throw new DriverError("driver.aborted", "Model refresh aborted", false);
            }
            if (err instanceof DriverError) {
                lastError = err;
                if (i === endpoints.length - 1) throw err;
                continue;
            }
            lastError = new DriverError(
                "driver.network",
                err instanceof Error ? err.message : String(err),
                true,
            );
            if (i === endpoints.length - 1) throw lastError;
        }
    }

    if (lastError) throw lastError;
    return [];
}
