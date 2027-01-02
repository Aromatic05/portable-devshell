import { createHash } from "node:crypto";
import { resolve } from "node:path";

import type { DevShellPool } from "@portable-devshell/harness-bridge-devshell";

import type { Store } from "../../base/index.js";
import { mergeTargetEnv, readWorkspaceFile, toExecTarget } from "./Files.js";
import type {
    ExecScriptResult,
    LifecycleHookPhase,
    LifecycleHookRunResult,
    RepoHarnessConfig,
    TrustedHookRecord,
    WorkspaceCallOptions,
    WorkspaceTarget,
} from "./Types.js";

const REPO_CONFIG_FILES = [".devshell-harness.json", "harness.json"] as const;
const VALID_SUBMODULES = new Set(["recursive", "top-level", "none"]);

export function computeHookDigest(projectPath: string, hookName: string, command: string): string {
    return createHash("sha256")
        .update(`${resolve(projectPath)}\0${hookName}\0${command.trim()}`, "utf8")
        .digest("hex");
}

export function isHookTrusted(
    store: Store,
    projectPath: string,
    hookName: string,
    command: string,
): boolean {
    const digest = computeHookDigest(projectPath, hookName, command);
    return Boolean(store.stmt("SELECT 1 FROM trusted_hooks WHERE digest = ?").get(digest));
}

export function trustHookCommand(
    store: Store,
    projectPath: string,
    hookName: string,
    command: string,
): TrustedHookRecord {
    const trimmedCmd = command.trim();
    const resolvedPath = resolve(projectPath);
    const digest = computeHookDigest(resolvedPath, hookName, trimmedCmd);
    const createdAt = new Date().toISOString();
    store
        .stmt(
            `INSERT OR REPLACE INTO trusted_hooks (digest, project_path, hook_name, command, created_at)
             VALUES (?, ?, ?, ?, ?)`,
        )
        .run(digest, resolvedPath, hookName, trimmedCmd, createdAt);
    store.noteWrite();
    return { digest, projectPath: resolvedPath, hookName, command: trimmedCmd, createdAt };
}

export function revokeTrustedHook(store: Store, digest: string): boolean {
    const info = store.stmt("DELETE FROM trusted_hooks WHERE digest = ?").run(digest);
    if (info.changes > 0) store.noteWrite();
    return info.changes > 0;
}

export function listTrustedHooks(store: Store): TrustedHookRecord[] {
    const rows = store.stmt("SELECT * FROM trusted_hooks ORDER BY created_at DESC").all() as Record<
        string,
        unknown
    >[];
    return rows.map((r) => ({
        digest: String(r.digest),
        projectPath: String(r.project_path),
        hookName: String(r.hook_name),
        command: String(r.command),
        createdAt: String(r.created_at),
    }));
}

function asStringList(value: unknown): string[] {
    if (typeof value === "string") return value.trim() ? [value.trim()] : [];
    if (Array.isArray(value)) {
        return value
            .filter(
                (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
            )
            .map((entry) => entry.trim());
    }
    return [];
}

export async function loadRepoHarnessConfig(
    pool: DevShellPool,
    target: WorkspaceTarget,
    options: WorkspaceCallOptions = {},
): Promise<RepoHarnessConfig | undefined> {
    for (const file of REPO_CONFIG_FILES) {
        let content: string;
        try {
            content = (await readWorkspaceFile(pool, target, file, options)).content;
        } catch {
            continue;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(content);
        } catch {
            return undefined;
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
            return undefined;
        const record = parsed as Record<string, unknown>;
        const hooksObj =
            typeof record.hooks === "object" &&
            record.hooks !== null &&
            !Array.isArray(record.hooks)
                ? (record.hooks as Record<string, unknown>)
                : undefined;

        const scripts: RepoHarnessConfig["scripts"][number][] = Array.isArray(record.scripts)
            ? record.scripts.flatMap((item, index) => {
                  if (typeof item !== "object" || item === null || Array.isArray(item)) return [];
                  const s = item as Record<string, unknown>;
                  const command = typeof s.command === "string" ? s.command.trim() : "";
                  if (!command) return [];
                  const name =
                      typeof s.name === "string" && s.name.trim()
                          ? s.name.trim()
                          : `script-${index + 1}`;
                  const id =
                      typeof s.id === "string" && s.id.trim()
                          ? s.id.trim()
                          : `repo-${name.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}-${index}`;
                  return [
                      {
                          id,
                          name,
                          command,
                          ...(typeof s.runOnWorktreeCreate === "boolean"
                              ? { runOnWorktreeCreate: s.runOnWorktreeCreate }
                              : {}),
                          ...(typeof s.runOnSettle === "boolean"
                              ? { runOnSettle: s.runOnSettle }
                              : {}),
                      },
                  ];
              })
            : [];

        const rawSub = record.worktreeSubmodules;
        const worktreeSubmodules =
            typeof rawSub === "string" && VALID_SUBMODULES.has(rawSub)
                ? (rawSub as RepoHarnessConfig["worktreeSubmodules"])
                : undefined;
        const worktreeSparsePatternsPath =
            typeof record.worktreeSparsePatternsPath === "string" &&
            record.worktreeSparsePatternsPath.trim()
                ? record.worktreeSparsePatternsPath.trim()
                : undefined;
        const rawLimit = record.worktreeRetentionLimit;
        const worktreeRetentionLimit =
            typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit > 0
                ? rawLimit
                : undefined;

        return {
            sourceFile: file,
            setup: [
                ...asStringList(record.setup),
                ...asStringList(hooksObj?.setup),
                ...scripts.filter((s) => s.runOnWorktreeCreate === true).map((s) => s.command),
            ],
            teardown: [
                ...asStringList(record.teardown),
                ...asStringList(hooksObj?.teardown),
                ...scripts.filter((s) => s.runOnSettle === true).map((s) => s.command),
            ],
            scripts,
            ...(worktreeSubmodules ? { worktreeSubmodules } : {}),
            ...(worktreeSparsePatternsPath ? { worktreeSparsePatternsPath } : {}),
            ...(worktreeRetentionLimit !== undefined ? { worktreeRetentionLimit } : {}),
        };
    }
    return undefined;
}

export async function runLifecycleHooks(
    pool: DevShellPool,
    target: WorkspaceTarget,
    phase: LifecycleHookPhase,
    options: WorkspaceCallOptions & {
        readonly stopOnError?: boolean;
        readonly store?: Store;
        readonly trustProjectPath?: string;
        readonly allowUntrusted?: boolean;
    } = {},
): Promise<LifecycleHookRunResult[]> {
    const config = await loadRepoHarnessConfig(pool, target, options);
    const commands = config ? (phase === "setup" ? config.setup : config.teardown) : [];
    if (commands.length === 0) return [];

    const results: LifecycleHookRunResult[] = [];
    const trustRoot = options.trustProjectPath ?? target.path;
    const hookEnv: Record<string, string | undefined> = {
        ...(mergeTargetEnv(target, options.env) ?? {}),
        HARNESS_HOOK_PHASE: phase,
        HARNESS_WORKSPACE_PATH: target.path,
        HARNESS_WORKSPACE_INSTANCE: target.instance,
    };
    for (const command of commands) {
        options.signal?.throwIfAborted();
        if (options.allowUntrusted !== true) {
            const trusted =
                options.store !== undefined &&
                (isHookTrusted(options.store, trustRoot, phase, command) ||
                    (trustRoot !== target.path &&
                        isHookTrusted(options.store, target.path, phase, command)));
            if (!trusted) {
                const digest = computeHookDigest(trustRoot, phase, command);
                results.push({
                    phase,
                    command,
                    ok: false,
                    exitCode: null,
                    stdout: "",
                    stderr: `Blocked untrusted repo ${phase} hook (sha256:${digest}). Explicitly trust this hook digest before execution.`,
                    durationMs: 0,
                });
                if (options.stopOnError) break;
                continue;
            }
        }
        const res = await pool.execCommand(toExecTarget(target), command, {
            cwd: target.path,
            env: hookEnv,
            signal: options.signal,
            timeoutMs: options.timeoutMs ?? 120_000,
        });
        const ok = res.exitCode === 0 && !res.timedOut;
        results.push({
            phase,
            command,
            ok,
            exitCode: res.exitCode,
            stdout: res.stdout,
            stderr: res.stderr,
            durationMs: res.durationMs,
        });
        if (!ok && options.stopOnError) break;
    }
    return results;
}

export async function execWorkspaceScript(
    pool: DevShellPool,
    target: WorkspaceTarget,
    command: string,
    options: WorkspaceCallOptions = {},
): Promise<ExecScriptResult> {
    const trimmed = command.trim();
    if (!trimmed) throw new Error("Script command must not be empty.");
    options.signal?.throwIfAborted();
    const res = await pool.execCommand(toExecTarget(target), trimmed, {
        cwd: target.path,
        env: {
            ...(mergeTargetEnv(target, options.env) ?? {}),
            HARNESS_WORKSPACE_PATH: target.path,
            HARNESS_WORKSPACE_INSTANCE: target.instance,
        },
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 120_000,
    });
    return {
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: res.exitCode,
    };
}
