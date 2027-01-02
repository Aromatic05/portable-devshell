import { randomUUID } from "node:crypto";

import type {
    ProviderUpstreamCatalogEntry,
    ProviderUpstreamConnection,
} from "@portable-devshell/harness-contracts";
import { runCliCapture } from "@portable-devshell/harness-driver-core";
import { buildOpenCodeCliArgs } from "@portable-devshell/harness-driver-opencode";

export const OPENCODE_UPSTREAM_PROVIDERS: readonly ProviderUpstreamCatalogEntry[] = [
    { id: "openai", name: "OpenAI", envVar: "OPENAI_API_KEY" },
    { id: "anthropic", name: "Anthropic", envVar: "ANTHROPIC_API_KEY" },
    { id: "deepseek", name: "DeepSeek", envVar: "DEEPSEEK_API_KEY" },
    { id: "google", name: "Google", envVar: "GEMINI_API_KEY" },
    { id: "opencode-go", name: "OpenCode Go", envVar: "OPENCODE_API_KEY" },
    { id: "opencode", name: "OpenCode Zen", envVar: "OPENCODE_API_KEY" },
    { id: "openrouter", name: "OpenRouter", envVar: "OPENROUTER_API_KEY" },
    { id: "xai", name: "xAI", envVar: "XAI_API_KEY" },
    { id: "groq", name: "Groq", envVar: "GROQ_API_KEY" },
    { id: "mistral", name: "Mistral", envVar: "MISTRAL_API_KEY" },
    { id: "moonshot", name: "Moonshot AI", envVar: "MOONSHOT_API_KEY" },
    { id: "zhipuai-coding-plan", name: "Zhipu AI Coding Plan" },
    { id: "minimax", name: "MiniMax", envVar: "MINIMAX_API_KEY" },
    { id: "together", name: "Together AI", envVar: "TOGETHER_API_KEY" },
    { id: "fireworks", name: "Fireworks AI", envVar: "FIREWORKS_API_KEY" },
];

interface RawOpenCodeIntegration {
    readonly id?: unknown;
    readonly name?: unknown;
    readonly connections?: unknown;
}

interface RawOpenCodeConnection {
    readonly type?: unknown;
    readonly id?: unknown;
    readonly name?: unknown;
    readonly label?: unknown;
    readonly method?: unknown;
    readonly active?: unknown;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;

function cleanCliDetail(text: string): string {
    return text.replace(ANSI_RE, "").trim().slice(0, 300);
}

async function readOpenCodeActiveMap(
    command: string,
    runtimeEnv?: Readonly<Record<string, string | undefined>>,
): Promise<ReadonlyMap<string, boolean>> {
    const args = buildOpenCodeCliArgs(["auth", "export"], undefined, runtimeEnv);
    const cap = await runCliCapture(command, args, {
        env: runtimeEnv,
        timeoutMs: 15_000,
    });
    const activeMap = new Map<string, boolean>();
    if (!cap.ok) return activeMap;
    try {
        const parsed = JSON.parse(cap.stdout.trim()) as unknown;
        if (!Array.isArray(parsed)) return activeMap;
        for (const item of parsed) {
            if (!item || typeof item !== "object") continue;
            const rec = item as { readonly id?: unknown; readonly active?: unknown };
            if (typeof rec.id === "string" && typeof rec.active === "boolean") {
                activeMap.set(rec.id, rec.active);
            }
        }
    } catch {
        // ignore non-JSON export output
    }
    return activeMap;
}

export async function listOpenCodeConnections(
    command: string,
    runtimeEnv?: Readonly<Record<string, string | undefined>>,
): Promise<ProviderUpstreamConnection[]> {
    const args = buildOpenCodeCliArgs(["auth", "list", "--format", "json"], undefined, runtimeEnv);
    const cap = await runCliCapture(command, args, {
        env: runtimeEnv,
        timeoutMs: 15_000,
    });
    if (!cap.ok) return [];

    let parsed: unknown;
    try {
        parsed = JSON.parse(cap.stdout.trim());
    } catch {
        return [];
    }
    if (!Array.isArray(parsed)) return [];

    const out: ProviderUpstreamConnection[] = [];
    for (const rawItem of parsed as RawOpenCodeIntegration[]) {
        const providerId = typeof rawItem.id === "string" ? rawItem.id : "";
        if (!providerId) continue;
        const providerName =
            typeof rawItem.name === "string" && rawItem.name.trim()
                ? rawItem.name.trim()
                : providerId;
        const conns = Array.isArray(rawItem.connections)
            ? (rawItem.connections as RawOpenCodeConnection[])
            : [];
        for (let i = 0; i < conns.length; i += 1) {
            const c = conns[i]!;
            const cType = typeof c.type === "string" ? c.type : "";
            if (cType === "env") {
                const envName = typeof c.name === "string" ? c.name : "ENV";
                out.push({
                    id: `env:${providerId}:${envName}`,
                    providerId,
                    providerName,
                    source: "env",
                    method: "env",
                    label: envName,
                });
            } else {
                const credId = typeof c.id === "string" ? c.id : undefined;
                const rawMethod = typeof c.method === "string" ? c.method.toLowerCase() : "";
                const method: ProviderUpstreamConnection["method"] =
                    rawMethod === "oauth"
                        ? "oauth"
                        : rawMethod === "key" || rawMethod === "api_key"
                          ? "api_key"
                          : "other";
                const label =
                    typeof c.label === "string" && c.label.trim()
                        ? c.label.trim()
                        : method === "oauth"
                          ? "OAuth"
                          : "API key";
                out.push({
                    id: credId ? `cred:${credId}` : `cred:${providerId}:${i}`,
                    providerId,
                    providerName,
                    source: "credential",
                    method,
                    label,
                    ...(credId ? { credentialId: credId } : {}),
                    ...(typeof c.active === "boolean" ? { active: c.active } : {}),
                });
            }
        }
    }

    const needsActive = out.some(
        (c) => c.source === "credential" && c.credentialId && c.active === undefined,
    );
    if (!needsActive) return out;

    const activeMap = await readOpenCodeActiveMap(command, runtimeEnv);
    if (activeMap.size === 0) return out;
    return out.map((c) => {
        if (c.source === "credential" && c.credentialId && c.active === undefined) {
            const active = activeMap.get(c.credentialId);
            if (typeof active === "boolean") {
                return { ...c, active };
            }
        }
        return c;
    });
}

export async function importOpenCodeApiKey(
    command: string,
    targetProvider: string,
    apiKey: string,
    label: string | undefined,
    runtimeEnv?: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
    const providerId = targetProvider.trim();
    if (!providerId) {
        throw new Error("Target integration ID is required for OpenCode API key login.");
    }
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
        throw new Error("API key must not be empty.");
    }
    const credId = `cred_harness_${randomUUID().replace(/-/gu, "").slice(0, 16)}`;
    const payload = JSON.stringify([
        {
            id: credId,
            integrationID: providerId,
            label: label?.trim() || "API key",
            active: true,
            value: {
                type: "key",
                key: trimmedKey,
            },
        },
    ]);
    const args = buildOpenCodeCliArgs(["auth", "import"], undefined, runtimeEnv);
    const cap = await runCliCapture(command, args, {
        env: runtimeEnv,
        stdinText: `${payload}\n`,
        timeoutMs: 20_000,
    });
    return {
        ok: cap.ok,
        detail: cleanCliDetail(cap.stdout || cap.stderr) || (cap.ok ? "Imported" : "Failed"),
    };
}

export async function logoutOpenCodeConnection(
    command: string,
    targetProvider: string | undefined,
    credentialId: string | undefined,
    runtimeEnv?: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
    const sub: string[] = ["auth", "logout"];
    if (targetProvider?.trim()) sub.push(targetProvider.trim());
    if (credentialId?.trim()) sub.push(credentialId.trim());
    const args = buildOpenCodeCliArgs(sub, undefined, runtimeEnv);
    const cap = await runCliCapture(command, args, {
        env: runtimeEnv,
        timeoutMs: 15_000,
    });
    return {
        ok: cap.ok,
        detail: cleanCliDetail(cap.stdout || cap.stderr) || (cap.ok ? "Signed out" : "Failed"),
    };
}

export async function switchOpenCodeConnection(
    command: string,
    targetProvider: string,
    credentialId: string | undefined,
    runtimeEnv?: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
    const sub: string[] = ["auth", "switch", targetProvider.trim()];
    if (credentialId?.trim()) sub.push(credentialId.trim());
    const args = buildOpenCodeCliArgs(sub, undefined, runtimeEnv);
    const cap = await runCliCapture(command, args, {
        env: runtimeEnv,
        timeoutMs: 15_000,
    });
    return {
        ok: cap.ok,
        detail: cleanCliDetail(cap.stdout || cap.stderr) || (cap.ok ? "Switched" : "Failed"),
    };
}
