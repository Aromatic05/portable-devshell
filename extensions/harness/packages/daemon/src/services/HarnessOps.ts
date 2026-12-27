import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import type * as C from "@portable-devshell/harness-contracts";
import { compactObj, isRecord } from "@portable-devshell/harness-driver-core";

const execFileAsync = promisify(execFile);
const REPO_CONFIG_FILES = [".devshell-harness.json", "harness.json"] as const;
const VALID_EXEC_MODES = new Set("local-hybrid devshell-strict devshell-disabled".split(" "));
const VALID_SUBMODULES = new Set("recursive top-level none".split(" "));
const INHIBIT_CMD: Partial<Record<NodeJS.Platform, readonly [string, readonly string[]]>> = {
    darwin: ["caffeinate", ["-i"]],
    linux: [
        "systemd-inhibit",
        [
            "--what=idle:sleep",
            "--who=devshell-harness",
            "--why=Active agent run",
            "sleep",
            "infinity",
        ],
    ],
};

export class KeepAwake {
    readonly #holders = new Set<string>();
    #enabled: boolean;
    #child?: ChildProcess;

    constructor(options: { enabled?: boolean } = {}) {
        this.#enabled = options.enabled ?? true;
    }
    get activeCount(): number {
        return this.#holders.size;
    }
    get isHolding(): boolean {
        return Boolean(this.#child && !this.#child.killed && this.#child.exitCode === null);
    }
    setEnabled(enabled: boolean): void {
        this.#enabled = enabled;
        this.#sync();
    }
    acquire(id: string): void {
        this.#holders.add(id);
        this.#sync();
    }
    release(id: string): void {
        this.#holders.delete(id);
        this.#sync();
    }
    dispose(): void {
        this.#holders.clear();
        this.#stop();
    }

    #sync(): void {
        if (
            !this.#enabled ||
            process.env.NODE_ENV === "test" ||
            /^(1|true)$/u.test(process.env.DEVSHELL_HARNESS_NO_KEEP_AWAKE ?? "") ||
            !this.#holders.size
        )
            return this.#stop();
        const spec = !this.#child ? INHIBIT_CMD[process.platform] : undefined;
        if (!spec) return;
        try {
            const child = spawn(spec[0], spec[1], { stdio: "ignore" });
            this.#child = child;
            const clear = () => {
                if (this.#child === child) this.#child = undefined;
            };
            child.once("error", clear).once("exit", clear).unref?.();
        } catch {
            this.#child = undefined;
        }
    }
    #stop(): void {
        const child = this.#child;
        this.#child = undefined;
        if (child && !child.killed)
            try {
                child.kill("SIGTERM");
            } catch {
                /* ignore */
            }
    }
}

export interface RepoHarnessConfig {
    readonly sourceFile?: string;
    readonly scripts?: readonly C.ProjectScriptRecord[];
    readonly defaultThreadEnvMode?: C.ExecutionMode;
    readonly worktreeSubmodules?: C.WorktreeSubmodulesMode;
    readonly worktreeSparsePatternsPath?: string;
    readonly worktreeRetentionLimit?: number;
}

const optStr = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;
const optBool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const optEnum = <T extends string>(v: unknown, allowed: ReadonlySet<string>): T | undefined =>
    typeof v === "string" && allowed.has(v) ? (v as T) : undefined;

export async function loadRepoConfig(repoPath: string): Promise<RepoHarnessConfig | undefined> {
    for (const file of REPO_CONFIG_FILES) {
        let raw: string, parsed: unknown;
        try {
            raw = await readFile(join(repoPath, file), "utf8");
        } catch {
            continue;
        }
        try {
            parsed = JSON.parse(raw);
        } catch {
            return undefined;
        }
        if (!isRecord(parsed)) return undefined;
        const scripts: C.ProjectScriptRecord[] = Array.isArray(parsed.scripts)
            ? parsed.scripts.flatMap((s, i) => {
                  const command = isRecord(s) ? optStr(s.command) : undefined;
                  if (!command || !isRecord(s)) return [];
                  const name = optStr(s.name) ?? `script-${i + 1}`;
                  const id =
                      optStr(s.id) ??
                      `repo-${name.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}-${i}`;
                  return [
                      compactObj({
                          id,
                          name,
                          command,
                          description:
                              typeof s.description === "string" ? s.description : undefined,
                          runOnWorktreeCreate: optBool(s.runOnWorktreeCreate),
                          runOnSettle: optBool(s.runOnSettle),
                          stopOnSettle: optBool(s.stopOnSettle),
                          previewUrl: typeof s.previewUrl === "string" ? s.previewUrl : undefined,
                      }) as C.ProjectScriptRecord,
                  ];
              })
            : [];
        const lim = parsed.worktreeRetentionLimit;
        return compactObj({
            sourceFile: file,
            scripts: scripts.length ? scripts : undefined,
            defaultThreadEnvMode: optEnum<C.ExecutionMode>(
                parsed.defaultThreadEnvMode,
                VALID_EXEC_MODES,
            ),
            worktreeSubmodules: optEnum<C.WorktreeSubmodulesMode>(
                parsed.worktreeSubmodules,
                VALID_SUBMODULES,
            ),
            worktreeSparsePatternsPath: optStr(parsed.worktreeSparsePatternsPath),
            worktreeRetentionLimit:
                typeof lim === "number" && Number.isInteger(lim) && lim > 0 ? lim : undefined,
        });
    }
    return undefined;
}

export type LightweightTextKind =
    "thread_title" | "commit_message" | "branch_name" | "pr_description" | "next_prompt";

const TEXT_GEN: Record<
    LightweightTextKind,
    readonly [sys: string, maxLen: number, singleLine: boolean]
> = {
    thread_title: [
        "Write a concise 3-6 word thread title (max 56 chars). Plain text only, no quotes or trailing punctuation.",
        56,
        true,
    ],
    commit_message: [
        "Write a concise single-line conventional commit message (max 72 chars). Plain text only, no quotes or markdown.",
        72,
        true,
    ],
    branch_name: [
        "Return a short lowercase git branch name (e.g. feat/add-auth, max 40 chars). Only a-z, 0-9, '/', and '-'.",
        40,
        true,
    ],
    pr_description: [
        "Write a concise pull request summary with bullet points covering the key changes.",
        800,
        false,
    ],
    next_prompt: [
        "Suggest one concise likely next user follow-up prompt (max 90 chars). Plain text only, no quotes.",
        90,
        true,
    ],
};

function heuristicText(kind: LightweightTextKind, text: string): string {
    const clean = text
        .replace(/```[\s\S]*?```/gu, " ")
        .replace(/[#>*_`]/gu, " ")
        .replace(/\s+/gu, " ")
        .trim();
    if (kind === "thread_title") {
        const first = clean.split(/[.!?\n]/u)[0]?.trim() || clean;
        return !first
            ? "Untitled thread"
            : first.length <= 56
              ? first
              : `${first.slice(0, 53).trimEnd()}...`;
    }
    if (kind === "commit_message") {
        const files = [...text.matchAll(/^diff --git a\/.+? b\/(.+)$/gmu)].map((m) => m[1]!);
        if (files.length) {
            const head = files.slice(0, 3).join(", ");
            return (
                files.length > 3
                    ? `chore: update ${head} (+${files.length - 3} more)`
                    : `chore: update ${head}`
            ).slice(0, 72);
        }
        return clean.split(/\r?\n/u)[0]?.trim().slice(0, 72) || "chore: update workspace";
    }
    if (kind === "branch_name") {
        const slug = clean
            .toLowerCase()
            .replace(/[^a-z0-9]+/gu, "-")
            .replace(/^-+|-+$/gu, "")
            .slice(0, 34);
        return slug ? `feat/${slug}` : "chore/updates";
    }
    if (kind === "next_prompt") {
        if (/error|fail|bug/iu.test(clean)) return "Fix the remaining error and re-run the checks";
        if (/plan|design|proposal/iu.test(clean))
            return "Implement the proposed changes and run tests";
        return /test|pass/iu.test(clean)
            ? "Review the diff and summarize the changes"
            : "Run the test suite to verify the changes";
    }
    const lines = text
        .split(/\r?\n/u)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 8);
    return lines.length
        ? lines.map((l) => (l.startsWith("-") ? l : `- ${l.slice(0, 100)}`)).join("\n")
        : "- Workspace updates";
}

export async function generateLightweightText(
    kind: LightweightTextKind,
    input: { readonly text: string; readonly instructions?: string },
    llmFn?: (prompt: string, sys: string) => Promise<string | undefined>,
): Promise<string> {
    const [baseSys, maxLen, singleLine] = TEXT_GEN[kind];
    if (llmFn && input.text.trim()) {
        try {
            const sys = input.instructions?.trim()
                ? `${baseSys}\nExtra instructions: ${input.instructions.trim()}`
                : baseSys;
            let out = (await llmFn(input.text.slice(0, 4_000), sys))?.trim() ?? "";
            if (singleLine) out = out.split(/\r?\n/u)[0]?.trim() ?? "";
            out = out.replace(/^["'`]+|["'`]+$/gu, "").trim();
            if (kind === "branch_name")
                out = out
                    .toLowerCase()
                    .replace(/[^a-z0-9/_-]+/gu, "-")
                    .replace(/^[-/]+|[-/]+$/gu, "");
            if (out) return out.slice(0, maxLen);
        } catch {
            /* fall back to heuristic */
        }
    }
    return heuristicText(kind, input.text);
}

export async function scanListeningPorts(
    pids?: readonly number[],
): Promise<C.ListeningPortEntry[]> {
    if (pids !== undefined && pids.length === 0) return [];
    const pidSet = pids ? new Set(pids) : undefined;
    const byPort = new Map<number, C.ListeningPortEntry>();
    const add = (portStr: string | undefined, pid: number | undefined, command?: string): void => {
        const port = Number.parseInt(portStr ?? "", 10);
        const validPid = pid !== undefined && Number.isInteger(pid) ? pid : undefined;
        if (
            !Number.isInteger(port) ||
            port <= 0 ||
            port > 65_535 ||
            byPort.has(port) ||
            (pidSet && (validPid === undefined || !pidSet.has(validPid)))
        )
            return;
        byPort.set(
            port,
            compactObj({
                port,
                pid: validPid,
                command,
                url: `http://127.0.0.1:${port}`,
            }) as C.ListeningPortEntry,
        );
    };
    try {
        if (process.platform === "linux") {
            const { stdout } = await execFileAsync("ss", ["-tlnp"], { timeout: 3_000 });
            for (const line of stdout.split(/\r?\n/u)) {
                if (!line.includes("LISTEN")) continue;
                const pidM = /pid=(\d+)/u.exec(line);
                add(
                    /\s(?:[\d.*[\]:a-fA-F]+):(\d+)\s/u.exec(line)?.[1],
                    pidM ? Number.parseInt(pidM[1]!, 10) : undefined,
                    /\(\("([^"]+)"/u.exec(line)?.[1],
                );
            }
        } else if (process.platform === "darwin") {
            const { stdout } = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], {
                timeout: 3_000,
            });
            for (const line of stdout.split(/\r?\n/u).slice(1)) {
                const cols = line.trim().split(/\s+/u);
                if (cols.length >= 9)
                    add(
                        /:(\d+)(?:\s|$)/u.exec(cols[8]!)?.[1],
                        Number.parseInt(cols[1]!, 10),
                        cols[0],
                    );
            }
        }
    } catch {
        return [];
    }
    return [...byPort.values()].sort((a, b) => a.port - b.port);
}
