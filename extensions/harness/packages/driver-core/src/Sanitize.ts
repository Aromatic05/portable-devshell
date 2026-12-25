export const AMBIENT_CREDENTIAL_ENV_KEYS: readonly string[] = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "CODEX_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENROUTER_API_KEY",
    "DEEPSEEK_API_KEY",
];

const AMBIENT_CREDENTIAL_SET = new Set<string>(AMBIENT_CREDENTIAL_ENV_KEYS);

export function stripAmbientCredentials(
    baseEnv: Readonly<Record<string, string | undefined>>,
    allowedKeys?: Iterable<string>,
): Record<string, string> {
    const allowed = new Set<string>(allowedKeys ?? []);
    const sanitized: Record<string, string> = {};

    for (const [key, value] of Object.entries(baseEnv)) {
        if (value === undefined) continue;
        if (AMBIENT_CREDENTIAL_SET.has(key) && !allowed.has(key)) continue;
        sanitized[key] = value;
    }

    return sanitized;
}
