import { spawn, type SpawnOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import type { DriverHealthStatus } from "@portable-devshell/harness-driver-core";

export interface SpawnedProcess {
    readonly stdin: Writable | null;
    readonly stdout: Readable | null;
    readonly stderr: Readable | null;
    readonly pid?: number;
    readonly killed: boolean;
    readonly exitCode: number | null;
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

export type ProcessSpawner = (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
) => SpawnedProcess;

export const defaultProcessSpawner: ProcessSpawner = (command, args, options) =>
    spawn(command, [...args], options);

export interface ProbeBinaryOptions {
    timeoutMs: number;
    signal?: AbortSignal;
    models?: readonly string[];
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
        let child: SpawnedProcess;

        const finish = (status: DriverHealthStatus): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            resolve(status);
        };

        const killChild = (): void => {
            try {
                child.kill("SIGTERM");
            } catch {
                // Ignore kill errors when process already exited.
            }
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

        child.stdout?.on("data", (chunk: Buffer | string) => {
            if (stdout.length < 4096) {
                stdout += chunk.toString();
            }
        });

        child.stderr?.on("data", (chunk: Buffer | string) => {
            if (stderr.length < 4096) {
                stderr += chunk.toString();
            }
        });

        child.once("error", (error) => {
            finish({
                available: false,
                detail: error.message,
            });
        });

        child.once("close", (code, signal) => {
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
