import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
    type DriverInstanceConfig,
    type DriverKind,
    type ProfileIsolationMode,
} from "@portable-devshell/harness-contracts";

export interface ProfilePathOptions {
    readonly homeDir?: string;
    readonly profilesRootDir?: string;
}

const DEFAULT_SUBDIR: Partial<Record<DriverKind, string>> = {
    claude: ".claude",
    codex: ".codex",
    pi: ".pi/agent",
    opencode: ".config/opencode",
};

const SEEDED_DRIVER_IDS = new Set([
    "native-default",
    "codex-cli",
    "claude-cli",
    "agy-acp",
    "opencode-cli",
    "pi-cli",
]);

export function isSeededDriverId(id: string): boolean {
    return SEEDED_DRIVER_IDS.has(id);
}

const ISOLATED_HOST_SECRET_KEYS: Partial<Record<DriverKind, readonly string[]>> = {
    claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"],
    codex: ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_ORGANIZATION"],
    agy: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"],
};
export function resolveProfileEnvKey(
    kind: DriverKind,
    _command?: string,
): "CLAUDE_CONFIG_DIR" | "CODEX_HOME" | "PI_CODING_AGENT_DIR" | "XDG_CONFIG_HOME" | undefined {
    if (kind === "claude") return "CLAUDE_CONFIG_DIR";
    if (kind === "codex") return "CODEX_HOME";
    if (kind === "pi") return "PI_CODING_AGENT_DIR";
    if (kind === "opencode") return "XDG_CONFIG_HOME";
    return undefined;
}

export function expandAndNormalizePath(rawPath: string, homeDir: string): string {
    const trimmed = rawPath.trim();
    if (trimmed === "~") return resolve(homeDir);
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
        return resolve(homeDir, trimmed.slice(2));
    }
    return resolve(trimmed);
}

export function defaultProfileDir(kind: DriverKind, homeDir = homedir()): string | undefined {
    const sub = DEFAULT_SUBDIR[kind];
    return sub ? resolve(homeDir, sub) : undefined;
}

export function managedProfileDir(
    profilesRootDir: string,
    kind: DriverKind,
    instanceId: string,
): string {
    const safeId = instanceId.replace(/[^a-zA-Z0-9._-]/gu, "_");
    return resolve(profilesRootDir, kind, safeId);
}

export function inferDefaultProfileMode(
    id: string,
    kind: DriverKind,
    command?: string,
    env?: Readonly<Record<string, string>>,
    explicitMode?: ProfileIsolationMode,
    explicitPath?: string,
): ProfileIsolationMode | undefined {
    const envKey = resolveProfileEnvKey(kind, command);
    if (!envKey) return explicitMode;
    if (explicitMode) return explicitMode;
    if (explicitPath?.trim() || env?.[envKey]?.trim()) return "custom";
    return isSeededDriverId(id) ? "default" : "managed";
}

export function resolveEffectiveProfilePath(
    config: Pick<
        DriverInstanceConfig,
        "id" | "kind" | "command" | "profileMode" | "profilePath" | "env"
    >,
    opts: ProfilePathOptions = {},
): string | undefined {
    const envKey = resolveProfileEnvKey(config.kind, config.command);
    if (!envKey) return undefined;
    const homeDir = opts.homeDir ?? homedir();
    const defDir = defaultProfileDir(config.kind, homeDir);
    const mode = config.profileMode;
    if (mode === "default") return defDir;
    if (mode === "managed" && opts.profilesRootDir) {
        return managedProfileDir(opts.profilesRootDir, config.kind, config.id);
    }
    const rawCustom = config.profilePath?.trim() || config.env?.[envKey]?.trim();
    if (rawCustom) return expandAndNormalizePath(rawCustom, homeDir);
    return defDir;
}

export function assertNoProfileConflict(
    candidate: Pick<
        DriverInstanceConfig,
        "id" | "name" | "kind" | "command" | "profileMode" | "profilePath" | "env"
    >,
    existingDrivers: readonly DriverInstanceConfig[],
    opts: ProfilePathOptions = {},
): void {
    const envKey = resolveProfileEnvKey(candidate.kind, candidate.command);
    if (!envKey) return;
    const candidatePath = resolveEffectiveProfilePath(candidate, opts);
    if (!candidatePath) return;

    for (const other of existingDrivers) {
        if (other.id === candidate.id || other.kind !== candidate.kind) continue;
        if (resolveProfileEnvKey(other.kind, other.command) !== envKey) continue;
        const otherPath = resolveEffectiveProfilePath(other, opts);
        if (otherPath && otherPath === candidatePath) {
            throw new Error(
                `Profile directory "${candidatePath}" is already used by provider "${other.name}" (${other.id}). ` +
                    `Use a managed or distinct directory to avoid overwriting credentials.`,
            );
        }
    }
}

function linkIfPresent(sourcePath: string, targetPath: string): void {
    if (!existsSync(sourcePath)) return;
    try {
        lstatSync(targetPath);
        return; // never overwrite an existing file or symlink
    } catch {
        // target does not exist yet
    }
    try {
        mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
        symlinkSync(sourcePath, targetPath);
    } catch {
        // best-effort on platforms where symlinks are restricted
    }
}

/**
 * Materialize an isolated per-account profile directory without shadow-home symlinks.
 * - Creates the directory with 0700 permissions.
 * - For Codex, writes minimal `config.toml` forcing `cli_auth_credentials_store = "file"`
 *   so accounts stay isolated from OS keyrings and work on headless Linux.
 * - Only links explicit read-only user rules/skills via a strict static allowlist.
 */
export function ensureIsolatedProfileDir(
    kind: DriverKind,
    dirPath: string,
    homeDir = homedir(),
): void {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const defDir = defaultProfileDir(kind, homeDir);
    if (!defDir || resolve(dirPath) === resolve(defDir)) return;

    if (kind === "codex") {
        const configToml = join(dirPath, "config.toml");
        if (!existsSync(configToml)) {
            writeFileSync(
                configToml,
                '# Managed by Portable Devshell Harness for isolated multi-account auth\ncli_auth_credentials_store = "file"\n',
                { encoding: "utf8", mode: 0o600 },
            );
        }
        linkIfPresent(join(defDir, "AGENTS.md"), join(dirPath, "AGENTS.md"));
        linkIfPresent(join(defDir, "skills"), join(dirPath, "skills"));
    } else if (kind === "claude") {
        linkIfPresent(join(defDir, "CLAUDE.md"), join(dirPath, "CLAUDE.md"));
        linkIfPresent(join(defDir, "skills"), join(dirPath, "skills"));
    } else if (kind === "opencode") {
        mkdirSync(join(dirPath, "config"), { recursive: true, mode: 0o700 });
        mkdirSync(join(dirPath, "data"), { recursive: true, mode: 0o700 });
    }
}

export function cleanupManagedProfileDir(
    profilesRootDir: string | undefined,
    kind: DriverKind,
    instanceId: string,
): void {
    if (!profilesRootDir) return;
    const dir = managedProfileDir(profilesRootDir, kind, instanceId);
    try {
        rmSync(dir, { recursive: true, force: true });
    } catch {
        // best-effort cleanup
    }
}

/**
 * Single source of truth for child-process environment construction across
 * open, probe, listModels, readQuota, and in-app auth flows.
 *
 * Avoids the Claude macOS Keychain hash-split trap: when the effective Claude
 * profile resolves to the default `$HOME/.claude`, `CLAUDE_CONFIG_DIR` is
 * explicitly omitted rather than set.
 */
export function resolveDriverRuntimeEnv(
    config: Pick<
        DriverInstanceConfig,
        "id" | "kind" | "command" | "profileMode" | "profilePath" | "env"
    >,
    opts: ProfilePathOptions = {},
): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = {};
    if (config.env) {
        for (const [k, v] of Object.entries(config.env)) {
            if (typeof v === "string") out[k] = v;
        }
    }

    const envKey = resolveProfileEnvKey(config.kind, config.command);
    if (!envKey) return out;

    const homeDir = opts.homeDir ?? homedir();
    const defDir = defaultProfileDir(config.kind, homeDir);
    const effective = resolveEffectiveProfilePath(config, opts);

    if (config.profileMode && config.profileMode !== "default") {
        for (const secretKey of ISOLATED_HOST_SECRET_KEYS[config.kind] ?? []) {
            if (!Object.hasOwn(out, secretKey)) {
                out[secretKey] = undefined;
            }
        }
    }

    if (!effective) {
        out[envKey] = undefined;
        return out;
    }

    if (config.kind === "claude" && defDir && resolve(effective) === resolve(defDir)) {
        out.CLAUDE_CONFIG_DIR = undefined;
        return out;
    }

    if (config.profileMode === "default") {
        out[envKey] = undefined;
        if (config.kind === "opencode") out.XDG_DATA_HOME = undefined;
        return out;
    }

    if (config.kind === "opencode") {
        out.XDG_CONFIG_HOME = join(effective, "config");
        out.XDG_DATA_HOME = join(effective, "data");
    } else {
        out[envKey] = effective;
    }
    return out;
}
