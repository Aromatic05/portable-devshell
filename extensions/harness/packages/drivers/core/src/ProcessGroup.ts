import {
    spawn,
    type ChildProcessWithoutNullStreams,
    type SpawnOptionsWithoutStdio,
} from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { DriverError } from "./Errors.js";

export const DEFAULT_MAX_LINE_LENGTH = 16 * 1024 * 1024;

export class LineSplitter {
    private buffer = "";
    private dropping = false;

    constructor(
        private readonly onLine: (line: string) => void,
        private readonly maxLineLength = DEFAULT_MAX_LINE_LENGTH,
    ) {}

    push(chunk: string): void {
        let start = 0;
        for (let idx = chunk.indexOf("\n", start); idx !== -1; idx = chunk.indexOf("\n", start)) {
            const segment = chunk.slice(start, idx);
            start = idx + 1;
            if (this.dropping) {
                this.dropping = false;
                this.buffer = "";
                continue;
            }
            const combined = this.buffer.length > 0 ? this.buffer + segment : segment;
            this.buffer = "";
            if (combined.length > this.maxLineLength) continue;
            const clean = combined.endsWith("\r") ? combined.slice(0, -1) : combined;
            if (clean.trim().length > 0) this.onLine(clean);
        }
        if (start >= chunk.length) return;
        if (this.dropping) return;
        const tail = chunk.slice(start);
        if (this.buffer.length + tail.length > this.maxLineLength) {
            this.buffer = "";
            this.dropping = true;
            return;
        }
        this.buffer += tail;
    }

    flush(): void {
        const pending = this.dropping ? "" : this.buffer;
        this.buffer = "";
        this.dropping = false;
        const clean = pending.endsWith("\r") ? pending.slice(0, -1) : pending;
        if (clean.trim().length > 0) this.onLine(clean);
    }

    reset(): void {
        this.buffer = "";
        this.dropping = false;
    }
}

export interface ManagedProcessOptions {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd?: string;
    readonly env?: Record<string, string | undefined>;
    readonly signal?: AbortSignal;
}

type ProcessExitListener = (code: number | null, signal: NodeJS.Signals | null) => void;

export type ManagedProcess = Pick<
    ChildProcessWithoutNullStreams,
    "pid" | "stdin" | "stdout" | "stderr" | "exitCode" | "signalCode" | "kill"
> & {
    on(event: "exit" | "close", listener: ProcessExitListener): unknown;
    on(event: "error", listener: (err: Error) => void): unknown;
    once(event: "exit" | "close", listener: ProcessExitListener): unknown;
    once(event: "error", listener: (err: Error) => void): unknown;
    off(event: "exit" | "close", listener: ProcessExitListener): unknown;
    dispose?(graceMs?: number): Promise<void>;
};

export type ProcessSpawner = (
    options: ManagedProcessOptions,
) => Promise<ManagedProcess> | ManagedProcess;

export function spawnProcessGroup(options: ManagedProcessOptions): ChildProcessWithoutNullStreams {
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
    if (options.env) {
        for (const [key, value] of Object.entries(options.env)) {
            if (value === undefined) delete mergedEnv[key];
            else mergedEnv[key] = value;
        }
    }
    const spawnOpts: SpawnOptionsWithoutStdio = {
        cwd: options.cwd,
        env: mergedEnv,
        detached: process.platform !== "win32",
        stdio: "pipe",
    };
    const child = spawn(options.command, [...options.args], spawnOpts);
    child.stdin.on("error", () => {});
    return child;
}

export async function killProcessGroup(child: ManagedProcess, graceMs = 1500): Promise<void> {
    if (child.dispose) {
        await child.dispose(graceMs);
        return;
    }
    if (child.exitCode !== null || child.signalCode !== null) return;
    const pid = child.pid;
    if (!pid) return;

    const sendSig = (sig: NodeJS.Signals) => {
        if (process.platform !== "win32") {
            try {
                process.kill(-pid, sig);
                return;
            } catch {
                // Fall through to direct child.kill below
            }
        }
        try {
            child.kill(sig);
        } catch {
            // Already exited
        }
    };

    sendSig("SIGTERM");
    await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            child.off("exit", finish);
            resolve();
        };
        const timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
                sendSig("SIGKILL");
            }
            finish();
        }, graceMs);
        timer.unref?.();
        child.once("exit", finish);
    });
}

export interface JsonRpcFrame {
    readonly jsonrpc?: "2.0";
    readonly id?: number | string;
    readonly method?: string;
    readonly params?: unknown;
    readonly result?: unknown;
    readonly error?: { readonly code?: number; readonly message?: string; readonly data?: unknown };
}

interface PendingRpc {
    readonly resolve: (value: unknown) => void;
    readonly reject: (error: Error) => void;
    readonly timer?: NodeJS.Timeout;
    readonly cleanupAbort?: () => void;
}

export class StdioJsonRpcClient {
    private nextId = 1;
    private readonly pending = new Map<number | string, PendingRpc>();
    private readonly splitter: LineSplitter;
    private closed = false;
    private readonly notificationHandlers = new Set<(msg: JsonRpcFrame) => void>();
    private readonly requestHandlers = new Map<
        string,
        (params: unknown, id: number | string) => Promise<unknown>
    >();
    private readonly closeHandlers = new Set<(reason: Error) => void>();

    constructor(
        readonly child: ManagedProcess,
        private readonly defaultTimeoutMs = 60_000,
    ) {
        this.splitter = new LineSplitter((line) => this.handleLine(line));
        child.stdin.on("error", () => {});
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => this.splitter.push(chunk));
        child.stdout.on("end", () => this.splitter.flush());
        child.on("close", (code, signal) => {
            this.splitter.flush();
            this.failAll(
                new DriverError(
                    "driver.process_exited",
                    `Driver process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
                ),
            );
        });
        child.on("error", (err) => {
            this.failAll(new DriverError("driver.process_error", err.message));
        });
    }

    isClosed(): boolean {
        return this.closed;
    }

    onNotification(handler: (msg: JsonRpcFrame) => void): () => void {
        this.notificationHandlers.add(handler);
        return () => this.notificationHandlers.delete(handler);
    }

    onRequest(
        method: string,
        handler: (params: unknown, id: number | string) => Promise<unknown>,
    ): void {
        this.requestHandlers.set(method, handler);
    }

    onClose(handler: (reason: Error) => void): () => void {
        this.closeHandlers.add(handler);
        return () => this.closeHandlers.delete(handler);
    }

    sendNotification(method: string, params?: unknown): void {
        if (this.closed) return;
        try {
            this.writeFrame({
                jsonrpc: "2.0",
                method,
                ...(params !== undefined ? { params } : {}),
            });
        } catch {
            // Ignore closed/destroyed stdin on fire-and-forget notifications
        }
    }

    request<T = unknown>(
        method: string,
        params?: unknown,
        opts: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
    ): Promise<T> {
        if (this.closed) {
            return Promise.reject(
                new DriverError("driver.transport_closed", "JSON-RPC transport closed"),
            );
        }
        if (opts.signal?.aborted) {
            return Promise.reject(new DriverError("driver.aborted", "Request aborted"));
        }

        const id = this.nextId++;
        const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
        return new Promise<T>((resolve, reject) => {
            const onAbort = () => {
                const entry = this.pending.get(id);
                if (!entry) return;
                this.pending.delete(id);
                if (entry.timer) clearTimeout(entry.timer);
                reject(new DriverError("driver.aborted", `JSON-RPC ${method} aborted`));
            };
            let cleanupAbort: (() => void) | undefined;
            if (opts.signal) {
                opts.signal.addEventListener("abort", onAbort, { once: true });
                cleanupAbort = () => opts.signal?.removeEventListener("abort", onAbort);
            }
            const timer =
                timeoutMs > 0
                    ? setTimeout(() => {
                          const entry = this.pending.get(id);
                          if (!entry) return;
                          this.pending.delete(id);
                          entry.cleanupAbort?.();
                          reject(
                              new DriverError(
                                  "driver.timeout",
                                  `JSON-RPC ${method} timed out after ${timeoutMs}ms`,
                                  true,
                              ),
                          );
                      }, timeoutMs)
                    : undefined;
            timer?.unref?.();

            this.pending.set(id, {
                resolve: resolve as (v: unknown) => void,
                reject,
                ...(timer ? { timer } : {}),
                ...(cleanupAbort ? { cleanupAbort } : {}),
            });

            try {
                this.writeFrame({
                    jsonrpc: "2.0",
                    id,
                    method,
                    ...(params !== undefined ? { params } : {}),
                });
            } catch (err) {
                this.pending.delete(id);
                if (timer) clearTimeout(timer);
                cleanupAbort?.();
                reject(
                    new DriverError(
                        "driver.write_failed",
                        err instanceof Error ? err.message : String(err),
                    ),
                );
            }
        });
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.failAll(new DriverError("driver.closed", "Driver closed"));
        await killProcessGroup(this.child);
    }

    private writeFrame(payload: unknown): void {
        if (this.closed || this.child.stdin.destroyed) {
            throw new Error("stdin is closed");
        }
        this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    }

    private handleLine(line: string): void {
        let msg: JsonRpcFrame;
        try {
            msg = JSON.parse(line) as JsonRpcFrame;
        } catch {
            return;
        }
        if (msg.id !== undefined && msg.method === undefined) {
            const entry = this.pending.get(msg.id);
            if (!entry) return;
            this.pending.delete(msg.id);
            if (entry.timer) clearTimeout(entry.timer);
            entry.cleanupAbort?.();
            if (msg.error) {
                entry.reject(
                    new DriverError(
                        `rpc.${msg.error.code ?? "error"}`,
                        msg.error.message ?? "JSON-RPC error",
                    ),
                );
            } else {
                entry.resolve(msg.result);
            }
            return;
        }
        if (msg.id !== undefined && msg.method !== undefined) {
            const handler = this.requestHandlers.get(msg.method);
            if (!handler) {
                try {
                    this.writeFrame({
                        jsonrpc: "2.0",
                        id: msg.id,
                        error: { code: -32601, message: `Method not found: ${msg.method}` },
                    });
                } catch {
                    // ignore
                }
                return;
            }
            Promise.resolve()
                .then(() => handler(msg.params, msg.id!))
                .then(
                    (result) => {
                        try {
                            this.writeFrame({ jsonrpc: "2.0", id: msg.id, result: result ?? {} });
                        } catch {
                            // ignore
                        }
                    },
                    (err: unknown) => {
                        try {
                            this.writeFrame({
                                jsonrpc: "2.0",
                                id: msg.id,
                                error: {
                                    code: -32000,
                                    message: err instanceof Error ? err.message : String(err),
                                },
                            });
                        } catch {
                            // ignore
                        }
                    },
                );
            return;
        }
        for (const handler of this.notificationHandlers) {
            try {
                handler(msg);
            } catch {
                // isolate listener
            }
        }
    }

    private failAll(error: Error): void {
        if (this.closed) return;
        this.closed = true;
        for (const [, entry] of this.pending) {
            if (entry.timer) clearTimeout(entry.timer);
            entry.cleanupAbort?.();
            entry.reject(error);
        }
        this.pending.clear();
        for (const handler of this.closeHandlers) {
            try {
                handler(error);
            } catch {
                // ignore
            }
        }
    }
}

export interface TruncatedOutput {
    readonly text: string;
    readonly truncated: boolean;
    readonly artifactPath?: string;
}

export function truncateOutputHeadTail(
    raw: string,
    maxChars = 16_000,
    artifactDir?: string,
    artifactPrefix = "tool-output",
): TruncatedOutput {
    if (raw.length <= maxChars) {
        return { text: raw, truncated: false };
    }
    let artifactPath: string | undefined;
    if (artifactDir) {
        try {
            mkdirSync(artifactDir, { recursive: true });
            const filename = `${artifactPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`;
            artifactPath = join(artifactDir, filename);
            writeFileSync(artifactPath, raw, "utf8");
        } catch {
            artifactPath = undefined;
        }
    }
    const headChars = Math.floor(maxChars * 0.6);
    const tailChars = Math.max(0, maxChars - headChars);
    const omitted = raw.length - headChars - tailChars;
    const notice = artifactPath
        ? `\n... [truncated ${omitted} chars; full output saved to ${artifactPath}] ...\n`
        : `\n... [truncated ${omitted} chars] ...\n`;
    return {
        text: `${raw.slice(0, headChars)}${notice}${raw.slice(raw.length - tailChars)}`,
        truncated: true,
        ...(artifactPath ? { artifactPath } : {}),
    };
}
