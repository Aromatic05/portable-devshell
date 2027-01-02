import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type {
    ProviderUpstreamCatalogEntry,
    ProviderUpstreamConnection,
} from "@portable-devshell/harness-contracts";

export const PI_UPSTREAM_PROVIDERS: readonly ProviderUpstreamCatalogEntry[] = [
    { id: "openai", name: "OpenAI", envVar: "OPENAI_API_KEY" },
    { id: "anthropic", name: "Anthropic", envVar: "ANTHROPIC_API_KEY" },
    { id: "deepseek", name: "DeepSeek", envVar: "DEEPSEEK_API_KEY" },
    { id: "google", name: "Google Gemini", envVar: "GEMINI_API_KEY" },
    { id: "openrouter", name: "OpenRouter", envVar: "OPENROUTER_API_KEY" },
    { id: "xai", name: "xAI Grok", envVar: "XAI_API_KEY" },
    { id: "groq", name: "Groq", envVar: "GROQ_API_KEY" },
    { id: "mistral", name: "Mistral", envVar: "MISTRAL_API_KEY" },
    { id: "moonshot", name: "Moonshot AI", envVar: "MOONSHOT_API_KEY" },
    { id: "kimi-coding", name: "Kimi For Coding", envVar: "KIMI_API_KEY" },
    { id: "opencode", name: "OpenCode Zen / Go", envVar: "OPENCODE_API_KEY" },
    { id: "zai", name: "ZAI Coding Plan", envVar: "ZAI_API_KEY" },
    { id: "minimax", name: "MiniMax", envVar: "MINIMAX_API_KEY" },
    { id: "together", name: "Together AI", envVar: "TOGETHER_API_KEY" },
    { id: "fireworks", name: "Fireworks AI", envVar: "FIREWORKS_API_KEY" },
    { id: "cerebras", name: "Cerebras", envVar: "CEREBRAS_API_KEY" },
    { id: "nvidia", name: "NVIDIA NIM", envVar: "NVIDIA_API_KEY" },
];

const PROVIDER_NAME_BY_ID = new Map(PI_UPSTREAM_PROVIDERS.map((p) => [p.id, p.name]));

export function resolvePiAuthFilePath(
    runtimeEnv?: Readonly<Record<string, string | undefined>>,
    homeDir = homedir(),
): string {
    const agentDir = runtimeEnv?.PI_CODING_AGENT_DIR?.trim() || join(homeDir, ".pi", "agent");
    return join(agentDir, "auth.json");
}

function readPiAuthRecord(authPath: string): Record<string, unknown> {
    if (!existsSync(authPath)) return {};
    try {
        const parsed = JSON.parse(readFileSync(authPath, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
    } catch {
        // Ignore malformed auth.json during read
    }
    return {};
}

function writePiAuthRecordAtomic(authPath: string, record: Record<string, unknown>): void {
    const dir = dirname(authPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${authPath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
    });
    renameSync(tmpPath, authPath);
}

export function listPiConnections(
    runtimeEnv?: Readonly<Record<string, string | undefined>>,
    homeDir = homedir(),
): ProviderUpstreamConnection[] {
    const out: ProviderUpstreamConnection[] = [];
    const authPath = resolvePiAuthFilePath(runtimeEnv, homeDir);
    const record = readPiAuthRecord(authPath);

    for (const [providerId, raw] of Object.entries(record)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const entry = raw as Record<string, unknown>;
        const rawType = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
        const method: ProviderUpstreamConnection["method"] =
            rawType === "oauth"
                ? "oauth"
                : rawType === "api_key" || rawType === "key" || typeof entry.key === "string"
                  ? "api_key"
                  : "other";
        out.push({
            id: `auth_file:${providerId}`,
            providerId,
            providerName: PROVIDER_NAME_BY_ID.get(providerId) ?? providerId,
            source: "auth_file",
            method,
            label:
                method === "oauth"
                    ? "OAuth"
                    : method === "api_key"
                      ? "API key"
                      : rawType || "auth.json",
            active: true,
        });
    }

    const mergedEnv: Record<string, string | undefined> = { ...process.env };
    if (runtimeEnv) {
        for (const [k, v] of Object.entries(runtimeEnv)) {
            if (v === undefined) delete mergedEnv[k];
            else mergedEnv[k] = v;
        }
    }
    for (const catalog of PI_UPSTREAM_PROVIDERS) {
        if (!catalog.envVar) continue;
        if (!mergedEnv[catalog.envVar]?.trim()) continue;
        out.push({
            id: `env:${catalog.id}:${catalog.envVar}`,
            providerId: catalog.id,
            providerName: catalog.name,
            source: "env",
            method: "env",
            label: catalog.envVar,
        });
    }

    return out;
}

export function savePiApiKey(
    targetProvider: string,
    apiKey: string,
    runtimeEnv?: Readonly<Record<string, string | undefined>>,
    homeDir = homedir(),
): { readonly authPath: string; readonly providerId: string } {
    const providerId = targetProvider.trim();
    if (!providerId) throw new Error("Target provider ID is required for Pi API key login.");
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) throw new Error("API key must not be empty.");

    const authPath = resolvePiAuthFilePath(runtimeEnv, homeDir);
    const existing = readPiAuthRecord(authPath);
    const next: Record<string, unknown> = {
        ...existing,
        [providerId]: { type: "api_key", key: trimmedKey },
    };
    writePiAuthRecordAtomic(authPath, next);
    return { authPath, providerId };
}

export function removePiCredential(
    targetProvider: string,
    runtimeEnv?: Readonly<Record<string, string | undefined>>,
    homeDir = homedir(),
): { readonly ok: boolean; readonly detail: string } {
    const providerId = targetProvider.trim();
    if (!providerId) {
        return {
            ok: false,
            detail: "Select a specific Pi upstream provider to sign out.",
        };
    }
    const authPath = resolvePiAuthFilePath(runtimeEnv, homeDir);
    const existing = readPiAuthRecord(authPath);
    if (!(providerId in existing)) {
        return {
            ok: false,
            detail: `No stored credential found for "${providerId}" in auth.json.`,
        };
    }
    const next = { ...existing };
    delete next[providerId];
    writePiAuthRecordAtomic(authPath, next);
    return { ok: true, detail: `Removed "${providerId}" from Pi auth.json.` };
}
