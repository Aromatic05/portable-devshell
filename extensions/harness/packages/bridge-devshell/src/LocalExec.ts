import { spawn, type ChildProcess } from "node:child_process";

import { Errors } from "@portable-devshell/shared";

export interface ExecCommandOptions {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly stdin?: string;
    readonly maxOutputBytes?: number;
}

export interface ExecCommandResult {
    readonly stdout: string;
    readonly stderr: string;
    readonly exitCode: number | null;
    readonly termSignal?: string;
    readonly timedOut?: boolean;
    readonly durationMs: number;
    readonly truncated?: boolean;
}

const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const SIGKILL_GRACE_MS = 1_500;

interface BoundedCollector {
    readonly chunks: Buffer[];
    bytes: number;
    truncated: boolean;
}

function appendBoundedChunk(collector: BoundedCollector, chunk: Buffer, maxBytes: number): void {
    if (collector.bytes >= maxBytes) {
        collector.truncated = true;
        return;
    }
    const remaining = maxBytes - collector.bytes;
    if (chunk.length > remaining) {
        collector.chunks.push(chunk.subarray(0, remaining));
        collector.bytes += remaining;
        collector.truncated = true;
    } else {
        collector.chunks.push(chunk);
        collector.bytes += chunk.length;
    }
}

export function shellQuoteArg(arg: string): string {
    if (arg.length === 0) return "''";
    if (/^[A-Za-z0-9_./:@%+=,-]+$/u.test(arg)) return arg;
    return `'${arg.replace(/'/gu, "'\"'\"'")}'`;
}

export function formatShellCommand(cmd: string | readonly string[]): string {
    if (typeof cmd === "string") return cmd;
    if (cmd.length === 0) throw new Error("Command array must not be empty.");
    return cmd.map(shellQuoteArg).join(" ");
}

export function buildMergedProcessEnv(
    overrides?: Readonly<Record<string, string | undefined>>,
    base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
    const merged: NodeJS.ProcessEnv = { ...base };
    if (!overrides) return merged;
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete merged[key];
        else merged[key] = value;
    }
    return merged;
}

export function serializeRemoteEnv(
    overrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string | null> | undefined {
    if (!overrides) return undefined;
    const entries = Object.entries(overrides);
    if (entries.length === 0) return undefined;
    const env: Record<string, string | null> = {};
    for (const [key, value] of entries) {
        env[key] = value === undefined ? null : value;
    }
    return env;
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
    try {
        if (child.pid !== undefined && process.platform !== "win32")
            process.kill(-child.pid, signal);
        else child.kill(signal);
    } catch {
        try {
            child.kill(signal);
        } catch {
            // Already exited.
        }
    }
}

export async function execLocalCommand(
    cmd: string | readonly string[],
    options: ExecCommandOptions = {},
): Promise<ExecCommandResult> {
    options.signal?.throwIfAborted();
    const startedAt = Date.now();
    const maxBytes = Math.max(1024, options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
    const env = buildMergedProcessEnv(options.env);

    let executable: string;
    let args: string[];
    if (Array.isArray(cmd)) {
        if (cmd.length === 0) throw new Error("Command array must not be empty.");
        executable = cmd[0]!;
        args = cmd.slice(1);
    } else if (process.platform === "win32") {
        executable = process.env.COMSPEC || "cmd.exe";
        args = ["/d", "/s", "/c", cmd as string];
    } else {
        executable = "/bin/sh";
        args = ["-c", cmd as string];
    }

    return await new Promise<ExecCommandResult>((resolve, reject) => {
        const child = spawn(executable, args, {
            cwd: options.cwd,
            env,
            stdio: ["pipe", "pipe", "pipe"],
            detached: process.platform !== "win32",
        });
        child.stdin?.on("error", () => {});

        const stdout: BoundedCollector = { chunks: [], bytes: 0, truncated: false };
        const stderr: BoundedCollector = { chunks: [], bytes: 0, truncated: false };
        let timedOut = false;
        let settled = false;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let killTimer: ReturnType<typeof setTimeout> | undefined;

        const terminate = () => {
            signalProcessGroup(child, "SIGTERM");
            killTimer = setTimeout(() => signalProcessGroup(child, "SIGKILL"), SIGKILL_GRACE_MS);
            killTimer.unref?.();
        };
        const cleanup = () => {
            if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
            if (killTimer !== undefined) clearTimeout(killTimer);
            options.signal?.removeEventListener("abort", terminate);
        };

        if (options.signal) {
            options.signal.addEventListener("abort", terminate, { once: true });
            if (options.signal.aborted) terminate();
        }
        if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
            timeoutTimer = setTimeout(() => {
                timedOut = true;
                terminate();
            }, options.timeoutMs);
            timeoutTimer.unref?.();
        }

        child.stdout?.on("data", (chunk: Buffer) => appendBoundedChunk(stdout, chunk, maxBytes));
        child.stderr?.on("data", (chunk: Buffer) => appendBoundedChunk(stderr, chunk, maxBytes));

        if (options.stdin !== undefined) child.stdin?.end(options.stdin);
        else child.stdin?.end();

        child.once("error", (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
        });
        child.once("close", (code, sig) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (options.signal?.aborted && !timedOut) {
                reject(Errors.abort(options.signal, "Command execution aborted."));
                return;
            }
            const truncated = stdout.truncated || stderr.truncated;
            resolve({
                stdout: Buffer.concat(stdout.chunks).toString("utf8"),
                stderr: Buffer.concat(stderr.chunks).toString("utf8"),
                exitCode: code,
                ...(sig ? { termSignal: sig } : {}),
                ...(timedOut ? { timedOut: true } : {}),
                durationMs: Date.now() - startedAt,
                ...(truncated ? { truncated: true } : {}),
            });
        });
    });
}
