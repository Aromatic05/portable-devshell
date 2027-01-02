import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { WorkspaceTaskRecord } from "@portable-devshell/harness-contracts";

import { mergeTargetEnv } from "./Files.js";
import type { WorkspaceTarget } from "./Types.js";

const MAX_LOG_BYTES = 256 * 1024;
const MAX_TASKS = 50;
const STOP_KILL_GRACE_MS = 3_000;

interface ManagedTask {
    record: WorkspaceTaskRecord;
    child?: ChildProcess;
    cgroupDir?: string;
    killTimer?: NodeJS.Timeout;
    output: string;
}

function resolveSelfCgroupDir(): string | undefined {
    if (process.platform !== "linux") return undefined;
    try {
        const raw = readFileSync("/proc/self/cgroup", "utf8");
        const rel = raw
            .split("\n")
            .find((l) => l.startsWith("0::"))
            ?.slice(3)
            .trim()
            .replace(/^\/+/u, "");
        return rel ? join("/sys/fs/cgroup", rel) : "/sys/fs/cgroup";
    } catch {
        return undefined;
    }
}

function createTaskCgroup(taskId: string, pid: number): string | undefined {
    const parent = resolveSelfCgroupDir();
    if (!parent) return undefined;
    const dir = join(parent, `harness-task-${taskId.replace(/[^a-zA-Z0-9._-]/gu, "-")}`);
    try {
        mkdirSync(dir);
        writeFileSync(join(dir, "cgroup.procs"), `${pid}\n`);
        return dir;
    } catch {
        try {
            rmdirSync(dir);
        } catch {
            // ignore
        }
        return undefined;
    }
}

function readCgroupPids(dir: string): number[] {
    try {
        return readFileSync(join(dir, "cgroup.procs"), "utf8")
            .split("\n")
            .map((l) => Number(l.trim()))
            .filter((n) => Number.isInteger(n) && n > 0);
    } catch {
        return [];
    }
}

function readCgroupMemory(dir: string): number | undefined {
    try {
        const n = Number(readFileSync(join(dir, "memory.current"), "utf8").trim());
        return Number.isFinite(n) && n >= 0 ? n : undefined;
    } catch {
        return undefined;
    }
}

function killTaskCgroup(dir: string): void {
    try {
        writeFileSync(join(dir, "cgroup.kill"), "1");
    } catch {
        for (const pid of readCgroupPids(dir)) {
            try {
                process.kill(pid, "SIGKILL");
            } catch {
                // ignore
            }
        }
    }
    const tryRmdir = (attempt: number) => {
        try {
            rmdirSync(dir);
        } catch {
            if (attempt < 4) {
                const timer = setTimeout(() => tryRmdir(attempt + 1), 30 * (attempt + 1));
                timer.unref();
            }
        }
    };
    tryRmdir(0);
}

/** Manages long-running workspace tasks/services with Linux cgroup v2 isolation + killpg fallback. */
export class WorkspaceTaskManager {
    readonly #tasks = new Map<string, ManagedTask>();

    start(
        target: WorkspaceTarget,
        input: {
            readonly name?: string;
            readonly command: string;
            readonly sessionId?: string;
            readonly isLocal?: boolean;
        },
    ): WorkspaceTaskRecord {
        if (input.isLocal === false) {
            throw new Error(
                `Background workspace tasks are only supported on local instances (got "${target.instance}").`,
            );
        }
        const id = `task_${randomUUID().slice(0, 10)}`;
        const command = input.command.trim();
        const name = input.name?.trim() || command.slice(0, 48);
        const shell = process.platform === "win32" ? "cmd.exe" : process.env.SHELL || "/bin/sh";
        const shellArgs = process.platform === "win32" ? ["/c", command] : ["-lc", command];
        const env = { ...process.env, ...(mergeTargetEnv(target) ?? {}) };
        const child = spawn(shell, shellArgs, {
            cwd: target.path,
            env,
            detached: process.platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"],
        });

        const cgroupDir = child.pid ? createTaskCgroup(id, child.pid) : undefined;
        const managed: ManagedTask = {
            record: {
                id,
                name,
                command,
                cwd: target.path,
                ...(input.sessionId ? { sessionId: input.sessionId } : {}),
                status: "running",
                ...(child.pid ? { pid: child.pid } : {}),
                startedAt: Date.now(),
            },
            child,
            cgroupDir,
            output: "",
        };
        this.#tasks.set(id, managed);
        this.#evictCompleted();

        const append = (chunk: Buffer) => {
            const next = managed.output + chunk.toString("utf8");
            managed.output =
                next.length > MAX_LOG_BYTES ? next.slice(next.length - MAX_LOG_BYTES) : next;
        };
        child.stdout?.on("data", append);
        child.stderr?.on("data", append);
        child.on("exit", (code) => {
            if (managed.killTimer) {
                clearTimeout(managed.killTimer);
                managed.killTimer = undefined;
            }
            if (managed.record.status === "running") {
                managed.record = {
                    ...managed.record,
                    status: "exited",
                    exitCode: code,
                    endedAt: Date.now(),
                };
            }
            if (managed.cgroupDir) {
                killTaskCgroup(managed.cgroupDir);
                managed.cgroupDir = undefined;
            }
            managed.child = undefined;
        });
        child.on("error", (err) => {
            if (managed.killTimer) {
                clearTimeout(managed.killTimer);
                managed.killTimer = undefined;
            }
            append(Buffer.from(`\n[spawn error] ${err.message}\n`));
            managed.record = {
                ...managed.record,
                status: "exited",
                exitCode: 1,
                endedAt: Date.now(),
            };
            managed.child = undefined;
        });

        return this.#snapshot(managed);
    }

    list(filter?: { readonly sessionId?: string; readonly cwd?: string }): WorkspaceTaskRecord[] {
        const items: WorkspaceTaskRecord[] = [];
        for (const t of this.#tasks.values()) {
            if (filter?.sessionId && t.record.sessionId !== filter.sessionId) continue;
            if (filter?.cwd && t.record.cwd !== filter.cwd) continue;
            items.push(this.#snapshot(t));
        }
        return items.sort((a, b) => b.startedAt - a.startedAt);
    }

    readOutput(
        taskId: string,
        tailBytes = 32_768,
        sessionId?: string,
    ): { readonly task: WorkspaceTaskRecord; readonly output: string } {
        const managed = this.#tasks.get(taskId);
        if (!managed || (sessionId && managed.record.sessionId !== sessionId)) {
            throw new Error(`Task not found: ${taskId}`);
        }
        const cap = Math.max(256, Math.min(tailBytes, MAX_LOG_BYTES));
        const output =
            managed.output.length > cap
                ? managed.output.slice(managed.output.length - cap)
                : managed.output;
        return { task: this.#snapshot(managed), output };
    }

    stop(
        taskId: string,
        options?: { readonly force?: boolean; readonly sessionId?: string },
    ): { readonly stopped: boolean; readonly task?: WorkspaceTaskRecord } {
        const managed = this.#tasks.get(taskId);
        if (!managed) return { stopped: false };
        if (options?.sessionId && managed.record.sessionId !== options.sessionId) {
            return { stopped: false };
        }
        if (managed.record.status === "running") {
            managed.record = { ...managed.record, status: "stopped", endedAt: Date.now() };
            const pid = managed.child?.pid ?? managed.record.pid;
            const sendGroupSignal = (sig: NodeJS.Signals) => {
                if (pid) {
                    try {
                        process.kill(process.platform === "win32" ? pid : -pid, sig);
                    } catch {
                        try {
                            process.kill(pid, sig);
                        } catch {
                            // ignore
                        }
                    }
                }
                if (managed.cgroupDir) {
                    for (const cgPid of readCgroupPids(managed.cgroupDir)) {
                        try {
                            process.kill(cgPid, sig);
                        } catch {
                            // ignore
                        }
                    }
                }
            };
            const forceKill = () => {
                sendGroupSignal("SIGKILL");
                if (managed.cgroupDir) {
                    killTaskCgroup(managed.cgroupDir);
                    managed.cgroupDir = undefined;
                }
            };
            if (options?.force) {
                forceKill();
            } else {
                sendGroupSignal("SIGTERM");
                managed.killTimer = setTimeout(() => {
                    managed.killTimer = undefined;
                    forceKill();
                }, STOP_KILL_GRACE_MS);
                managed.killTimer.unref();
            }
            managed.child = undefined;
        }
        return { stopped: true, task: this.#snapshot(managed) };
    }

    getRunningPids(sessionId?: string): number[] {
        const pids = new Set<number>();
        for (const t of this.#tasks.values()) {
            if (t.record.status !== "running") continue;
            if (sessionId && t.record.sessionId !== sessionId) continue;
            if (t.cgroupDir) {
                for (const pid of readCgroupPids(t.cgroupDir)) pids.add(pid);
            }
            if (t.record.pid) pids.add(t.record.pid);
        }
        return [...pids];
    }

    dispose(): void {
        for (const id of this.#tasks.keys()) this.stop(id, { force: true });
    }

    #evictCompleted(): void {
        if (this.#tasks.size <= MAX_TASKS) return;
        const done = [...this.#tasks.values()]
            .filter((t) => t.record.status !== "running")
            .sort(
                (a, b) =>
                    (a.record.endedAt ?? a.record.startedAt) -
                    (b.record.endedAt ?? b.record.startedAt),
            );
        for (const t of done) {
            if (this.#tasks.size <= MAX_TASKS) break;
            this.#tasks.delete(t.record.id);
        }
    }

    #snapshot(t: ManagedTask): WorkspaceTaskRecord {
        if (t.record.status !== "running" || !t.cgroupDir) return t.record;
        const pids = readCgroupPids(t.cgroupDir);
        const mem = readCgroupMemory(t.cgroupDir);
        return {
            ...t.record,
            ...(pids.length > 0 ? { processCount: pids.length } : {}),
            ...(mem !== undefined ? { memoryBytes: mem } : {}),
        };
    }
}
