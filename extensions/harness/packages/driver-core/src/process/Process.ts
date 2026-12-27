import { spawn, type SpawnOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

import type { DriverHealthStatus } from "../contract/Driver.js";
import { compactObj, formatErrorMessage } from "../normalize/JsonUtils.js";

type ExitListener = (code: number | null, signal: NodeJS.Signals | null) => void;

export interface ManagedChildProcess {
    readonly stdin: Writable | null;
    readonly stdout: Readable | null;
    readonly stderr: Readable | null;
    readonly pid?: number;
    readonly killed: boolean;
    readonly exitCode: number | null;
    readonly signalCode?: NodeJS.Signals | null;
    kill(signal?: NodeJS.Signals | number): boolean;
    on(event: "exit" | "close", listener: ExitListener): this;
    on(event: "error", listener: (error: Error) => void): this;
    once(event: "exit" | "close", listener: ExitListener): this;
    once(event: "error", listener: (error: Error) => void): this;
    off(event: "exit" | "close", listener: ExitListener): this;
    off(event: "error", listener: (error: Error) => void): this;
}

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

export const isChildProcessAlive = (child: ManagedChildProcess): boolean =>
    !child.killed && child.exitCode === null && child.signalCode == null;

const hasChildExited = (child: ManagedChildProcess): boolean =>
    child.exitCode !== null || child.signalCode != null;

export interface StderrRing {
    readonly text: () => string;
    readonly flush: () => string;
    readonly reset: () => void;
}

export function createStderrRing(
    stream: NodeJS.ReadableStream | null | undefined,
    limit = 16_384,
): StderrRing {
    const dec = new StringDecoder("utf8");
    let buf = "";
    stream?.on("data", (chunk: Buffer | string) => {
        if (buf.length < limit) buf += typeof chunk === "string" ? chunk : dec.write(chunk);
    });
    return {
        text: () => buf,
        flush: () => (buf.length < limit ? (buf += dec.end()) : buf),
        reset: () => {
            buf = "";
        },
    };
}

export function formatChildExit(
    label: string,
    stderr: string,
    code: number | null,
    signal: NodeJS.Signals | null,
): string {
    return (
        stderr.trim() ||
        (signal
            ? `${label} terminated by signal ${signal}`
            : `${label} exited with code ${code ?? -1}`)
    );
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
            // Fall back to direct child.kill when process group kill fails.
        }
    }
    child.kill(signal);
}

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
        if (child.stdin && !child.stdin.destroyed && child.stdin.writable) child.stdin.end();
    } catch {
        // Ignore closed stdin errors.
    }
    if (hasChildExited(child)) return;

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

export interface ExecShellBoundedOptions {
    readonly timeoutMs?: number;
    readonly maxBufferBytes?: number;
    readonly signal?: AbortSignal;
    readonly env?: NodeJS.ProcessEnv;
}

export async function execShellBounded(
    cwd: string,
    command: string,
    options: ExecShellBoundedOptions = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const isWin = process.platform === "win32";
    const timeoutMs = options.timeoutMs ?? 30_000;
    const maxBytes = options.maxBufferBytes ?? 2 * 1024 * 1024;

    return await new Promise((resolve) => {
        const child = spawn(
            isWin ? "cmd.exe" : process.env.SHELL || "/bin/sh",
            isWin ? ["/c", command] : ["-lc", command],
            {
                cwd,
                detached: !isWin,
                stdio: ["ignore", "pipe", "pipe"],
                env: options.env ?? process.env,
            },
        );
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        let outBytes = 0;
        let errBytes = 0;
        let done = false;
        let termReason: string | undefined;

        const terminate = (reason: string): void => {
            if (termReason) return;
            termReason = reason;
            terminateChildProcess(child, { graceMs: 250, detached: !isWin });
        };
        const timer = setTimeout(
            () => terminate(`Command timed out after ${timeoutMs}ms.`),
            timeoutMs,
        );
        timer.unref?.();
        const onAbort = (): void => terminate("Command aborted.");
        if (options.signal?.aborted) onAbort();
        else options.signal?.addEventListener("abort", onAbort, { once: true });

        child.stdout?.on("data", (c: Buffer) => {
            outBytes += c.byteLength;
            if (outBytes <= maxBytes) out.push(c);
            else terminate("Command stdout exceeded maximum buffer size.");
        });
        child.stderr?.on("data", (c: Buffer) => {
            errBytes += c.byteLength;
            if (errBytes <= maxBytes) err.push(c);
            else terminate("Command stderr exceeded maximum buffer size.");
        });
        const finish = (code: number, extra?: string): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            const rawErr = Buffer.concat(err).toString("utf8");
            const suffix = extra ?? termReason;
            resolve({
                stdout: Buffer.concat(out).toString("utf8"),
                stderr:
                    suffix && !rawErr.includes(suffix)
                        ? rawErr
                            ? `${rawErr}\n${suffix}`
                            : suffix
                        : rawErr,
                exitCode: code,
            });
        };
        child.on("error", (e) => finish(1, e.message));
        child.on("close", (code) => finish(termReason ? 124 : (code ?? 1)));
    });
}

export interface RunCliCaptureOptions {
    timeoutMs: number;
    signal?: AbortSignal;
    graceMs?: number;
    stdoutCap?: number;
    stderrCap?: number;
    cwd?: string;
    stdinText?: string;
}

export interface CliCaptureResult {
    readonly ok: boolean;
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly error?: string;
    readonly aborted?: boolean;
    readonly timedOut?: boolean;
}

export async function runCliCapture(
    spawner: ProcessSpawner,
    command: string,
    args: readonly string[],
    env: Record<string, string>,
    options: RunCliCaptureOptions,
): Promise<CliCaptureResult> {
    if (options.signal?.aborted) {
        return {
            ok: false,
            code: null,
            signal: null,
            stdout: "",
            stderr: "",
            error: "Aborted",
            aborted: true,
        };
    }
    return new Promise<CliCaptureResult>((resolve) => {
        let settled = false;
        let child: ManagedChildProcess;
        let outRing: StderrRing | undefined;
        let errRing: StderrRing | undefined;

        const finish = (res: CliCaptureResult): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            resolve(res);
        };
        const stop = (error: string, flags: { aborted?: boolean; timedOut?: boolean }): void => {
            terminateChildProcess(child, options.graceMs ?? 2_000);
            finish({
                ok: false,
                code: null,
                signal: null,
                stdout: outRing?.text() ?? "",
                stderr: errRing?.text() ?? "",
                error,
                ...flags,
            });
        };
        const onAbort = (): void => stop("Aborted", { aborted: true });
        const timer = setTimeout(
            () => stop(`Timed out after ${options.timeoutMs}ms`, { timedOut: true }),
            options.timeoutMs,
        );
        timer.unref?.();

        try {
            child = spawner(command, args, {
                stdio: [options.stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
                env,
                ...compactObj({ cwd: options.cwd }),
            });
        } catch (error) {
            finish({
                ok: false,
                code: null,
                signal: null,
                stdout: "",
                stderr: "",
                error: formatErrorMessage(error),
            });
            return;
        }
        if (options.stdinText !== undefined && child.stdin) {
            child.stdin.on("error", () => {});
            try {
                if (!child.stdin.destroyed && child.stdin.writable) {
                    child.stdin.write(options.stdinText);
                    child.stdin.end();
                }
            } catch (error) {
                stop(formatErrorMessage(error), {});
                return;
            }
        }

        outRing = createStderrRing(child.stdout, options.stdoutCap ?? 65_536);
        errRing = createStderrRing(child.stderr, options.stderrCap ?? 16_384);
        options.signal?.addEventListener("abort", onAbort, { once: true });
        if (options.signal?.aborted) {
            onAbort();
            return;
        }

        child.once("error", (error) =>
            finish({
                ok: false,
                code: null,
                signal: null,
                stdout: outRing?.text() ?? "",
                stderr: errRing?.text() ?? "",
                error: error.message,
            }),
        );
        child.once("close", (code, signal) => {
            const stdout = outRing?.flush() ?? "";
            const stderr = errRing?.flush() ?? "";
            const ok = code === 0;
            const error = ok
                ? undefined
                : stderr.trim() ||
                  stdout.trim() ||
                  (signal
                      ? `Process terminated by signal ${signal}`
                      : `Exited with code ${code ?? -1}`);
            finish({ ok, code, signal, stdout, stderr, ...compactObj({ error }) });
        });
    });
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
    if (options.signal?.aborted) return { available: false, detail: "Probe aborted" };
    const cap = await runCliCapture(spawner, command, ["--version"], env, {
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        graceMs: options.graceMs,
        stdoutCap: 4096,
        stderrCap: 4096,
    });
    if (cap.ok) {
        const version =
            (cap.stdout.trim() || cap.stderr.trim()).split(/\r?\n/u)[0]?.trim() || undefined;
        return {
            available: true,
            version,
            models: options.models ? [...options.models] : undefined,
        };
    }
    return {
        available: false,
        detail: cap.aborted
            ? "Probe aborted"
            : cap.timedOut
              ? `Probe timed out after ${options.timeoutMs}ms`
              : (cap.error ?? "Probe failed"),
    };
}
