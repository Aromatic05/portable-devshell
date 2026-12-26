import { timingSafeEqual } from "node:crypto";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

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
    "DEVSHELL_CONTROL_TOKEN",
    "DEVSHELL_HARNESS_MCP_TOKEN",
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_HOST_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_EFFORT",
    "CLAUDE_PID",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SSE_PORT",
    "ELECTRON_RUN_AS_NODE",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GOOGLE_APPLICATION_CREDENTIALS",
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

export function buildChildEnv(
    baseEnv: Readonly<Record<string, string | undefined>>,
    allowedKeys?: Iterable<string>,
    extraEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
    const env = stripAmbientCredentials(baseEnv, allowedKeys);
    if (extraEnv) {
        for (const [key, value] of Object.entries(extraEnv)) {
            if (value !== undefined) env[key] = value;
        }
    }
    return env;
}

export function constantTimeEqual(a: string, b: string): boolean {
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export async function writeAtomicFile0600(targetPath: string, content: string): Promise<void> {
    const dir = dirname(targetPath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(
        dir,
        `.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`,
    );
    try {
        await writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
        await chmod(tmp, 0o600);
        await rename(tmp, targetPath);
    } catch (err) {
        await unlink(tmp).catch(() => undefined);
        throw err;
    }
}
