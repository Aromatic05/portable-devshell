import { spawn, type SpawnOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

import type { DriverHealthStatus } from "./Driver.js";

export interface ManagedChildProcess {
    readonly stdin: Writable | null;
    readonly stdout: Readable | null;
    readonly stderr: Readable | null;
    readonly pid?: number;
    readonly killed: boolean;
    readonly exitCode: number | null;
    readonly signalCode?: NodeJS.Signals | null;
    kill(signal?: NodeJS.Signals | number): boolean;
    on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
    on(
        event: "close",
        listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): this;
    on(event: "error", listener: (error: Error) => void): this;
    once(
        event: "exit",
        listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): this;
    once(
        event: "close",
        listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): this;
    once(event: "error", listener: (error: Error) => void): this;
    off(
        event: "exit",
        listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): this;
    off(
        event: "close",
        listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): this;
    off(event: "error", listener: (error: Error) => void): this;
}

export type SpawnedProcess = ManagedChildProcess;

export type ProcessSpawner = (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
) => ManagedChildProcess;

export const defaultProcessSpawner: ProcessSpawner = (command, args, options) =>
    spawn(command, [...args], options);

export interface TerminateChildProcessOptions {
    graceMs?: number;
    detached?: boolean;
}

function hasChildExited(child: ManagedChildProcess): boolean {
    return child.exitCode !== null || (child.signalCode !== undefined && child.signalCode !== null);
}

function sendTerminationSignal(
    child: ManagedChildProcess,
    signal: NodeJS.Signals,
    detached: boolean,
): void {
    if (
        detached &&
        process.platform !== "win32" &&
        typeof child.pid === "number" &&
        child.pid > 0
    ) {
        try {
            process.kill(-child.pid, signal);
            return;
        } catch {
            // Fall back to direct child.kill when process group kill fails (e.g. ESRCH/EPERM).
        }
    }
    child.kill(signal);
}

/**
 * Gracefully terminates a child process (or its process group when `detached` is true)
 * by closing stdin, sending SIGTERM, and escalating to SIGKILL via an unref'd timer
 * if the process does not exit within `graceMs`.
 */
export function terminateChildProcess(
    child: ManagedChildProcess,
    graceMsOrOptions: number | TerminateChildProcessOptions = 2_000,
): void {
    const graceMs =
        typeof graceMsOrOptions === "number"
            ? graceMsOrOptions
            : (graceMsOrOptions.graceMs ?? 2_000);
    const detached =
        typeof graceMsOrOptions === "number" ? false : (graceMsOrOptions.detached ?? false);

    try {
        if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
            child.stdin.end();
        }
    } catch {
        // Ignore closed stdin errors.
    }

    if (hasChildExited(child)) {
        return;
    }

    let exited = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
        exited = true;
        if (killTimer) {
            clearTimeout(killTimer);
            killTimer = undefined;
        }
        child.off("exit", cleanup);
        child.off("close", cleanup);
    };

    child.once("exit", cleanup);
    child.once("close", cleanup);

    try {
        sendTerminationSignal(child, "SIGTERM", detached);
    } catch {
        cleanup();
        return;
    }

    if (exited || hasChildExited(child)) {
        cleanup();
        return;
    }

    killTimer = setTimeout(() => {
        if (!exited && !hasChildExited(child)) {
            try {
                sendTerminationSignal(child, "SIGKILL", detached);
            } catch {
                // Ignore kill errors if process already exited.
            }
        }
        cleanup();
    }, graceMs);
    killTimer.unref?.();
}

export interface ProbeBinaryOptions {
    timeoutMs: number;
    signal?: AbortSignal;
    models?: readonly string[];
    graceMs?: number;
}

export async function probeCliBinary(
    spawner: ProcessSpawner,
    command: string,
    env: Record<string, string>,
    options: ProbeBinaryOptions,
): Promise<DriverHealthStatus> {
    if (options.signal?.aborted) {
        return { available: false, detail: "Probe aborted" };
    }

    return new Promise<DriverHealthStatus>((resolve) => {
        let settled = false;
        let stdout = "";
        let stderr = "";
        const stdoutDecoder = new StringDecoder("utf8");
        const stderrDecoder = new StringDecoder("utf8");
        let child: ManagedChildProcess;

        const finish = (status: DriverHealthStatus): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            resolve(status);
        };

        const killChild = (): void => {
            terminateChildProcess(child, options.graceMs ?? 2_000);
        };

        const onAbort = (): void => {
            killChild();
            finish({ available: false, detail: "Probe aborted" });
        };

        const timer = setTimeout(() => {
            killChild();
            finish({
                available: false,
                detail: `Probe timed out after ${options.timeoutMs}ms`,
            });
        }, options.timeoutMs);
        timer.unref?.();

        try {
            child = spawner(command, ["--version"], {
                stdio: ["ignore", "pipe", "pipe"],
                env,
            });
        } catch (error) {
            finish({
                available: false,
                detail: error instanceof Error ? error.message : String(error),
            });
            return;
        }

        options.signal?.addEventListener("abort", onAbort, { once: true });
        if (options.signal?.aborted) {
            onAbort();
            return;
        }

        child.stdout?.on("data", (chunk: Buffer | string) => {
            if (stdout.length < 4096) {
                stdout += typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
            }
        });

        child.stderr?.on("data", (chunk: Buffer | string) => {
            if (stderr.length < 4096) {
                stderr += typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
            }
        });

        child.once("error", (error) => {
            finish({
                available: false,
                detail: error.message,
            });
        });

        child.once("close", (code, signal) => {
            if (stdout.length < 4096) {
                stdout += stdoutDecoder.end();
            }
            if (stderr.length < 4096) {
                stderr += stderrDecoder.end();
            }
            if (code === 0) {
                const versionLine = (stdout.trim() || stderr.trim()).split(/\r?\n/u)[0]?.trim();
                finish({
                    available: true,
                    version: versionLine || undefined,
                    models: options.models ? [...options.models] : undefined,
                });
                return;
            }
            const detail =
                stderr.trim() ||
                stdout.trim() ||
                (signal
                    ? `Process terminated by signal ${signal}`
                    : `Exited with code ${code ?? -1}`);
            finish({
                available: false,
                detail,
            });
        });
    });
}
