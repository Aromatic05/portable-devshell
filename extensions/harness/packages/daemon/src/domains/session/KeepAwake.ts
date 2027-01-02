import { spawn, type ChildProcess } from "node:child_process";

export interface KeepAwakeOptions {
    readonly enabled?: boolean;
    readonly platform?: NodeJS.Platform;
    readonly spawnProcess?: (command: string, args: readonly string[]) => ChildProcess;
}

const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const HEALTHY_RUN_MS = 5_000;

/**
 * Acquires an OS sleep/idle inhibitor (`systemd-inhibit` on Linux, `caffeinate -i -w <pid>` on macOS)
 * whenever `activeTurnCount > 0 || runningProjectedCount > 0`, and releases it cleanly when
 * both counts drop to 0 or on `close()`.
 */
export class KeepAwake {
    private readonly enabled: boolean;
    private readonly platform: NodeJS.Platform;
    private readonly spawnProcess: (command: string, args: readonly string[]) => ChildProcess;
    private activeTurnCount = 0;
    private runningProjectedCount = 0;
    private child?: ChildProcess;
    private consecutiveFailures = 0;
    private nextRetryAt = 0;
    private retryTimer?: NodeJS.Timeout;
    private closed = false;

    constructor(options: KeepAwakeOptions = {}) {
        this.enabled = options.enabled ?? true;
        this.platform = options.platform ?? process.platform;
        this.spawnProcess =
            options.spawnProcess ??
            ((command, args) => {
                const proc = spawn(command, [...args], {
                    stdio: ["pipe", "ignore", "ignore"],
                });
                proc.unref();
                return proc;
            });
    }

    isActive(): boolean {
        return this.child !== undefined;
    }

    getCounts(): { readonly activeTurnCount: number; readonly runningProjectedCount: number } {
        return {
            activeTurnCount: this.activeTurnCount,
            runningProjectedCount: this.runningProjectedCount,
        };
    }

    updateCounts(activeTurnCount: number, runningProjectedCount: number): void {
        this.activeTurnCount = Math.max(0, Math.trunc(activeTurnCount));
        this.runningProjectedCount = Math.max(0, Math.trunc(runningProjectedCount));
        if (this.closed || !this.enabled) return;

        if (this.activeTurnCount > 0 || this.runningProjectedCount > 0) {
            this.acquire();
        } else {
            this.release();
        }
    }

    close(): void {
        this.closed = true;
        this.activeTurnCount = 0;
        this.runningProjectedCount = 0;
        this.release();
    }

    private acquire(): void {
        if (this.child || this.closed) return;
        const now = Date.now();
        if (now < this.nextRetryAt) {
            this.scheduleRetry(this.nextRetryAt - now);
            return;
        }

        let command: string;
        let args: readonly string[];
        if (this.platform === "linux") {
            command = "systemd-inhibit";
            args = [
                "--what=idle:sleep",
                "--who=devshell-harness",
                "--why=Active harness agent turn",
                "--mode=block",
                "cat",
            ];
        } else if (this.platform === "darwin") {
            command = "caffeinate";
            args = ["-i", "-w", String(process.pid)];
        } else {
            return;
        }

        const startedAt = now;
        const recordFailure = (schedule: boolean) => {
            if (Date.now() - startedAt >= HEALTHY_RUN_MS) this.consecutiveFailures = 0;
            this.consecutiveFailures += 1;
            const backoff = Math.min(
                MAX_BACKOFF_MS,
                BASE_BACKOFF_MS * 2 ** (this.consecutiveFailures - 1),
            );
            this.nextRetryAt = Date.now() + backoff;
            if (schedule) this.scheduleRetry(backoff);
        };
        try {
            const proc = this.spawnProcess(command, args);
            proc.stdin?.on("error", () => {});
            this.child = proc;
            const onEnd = () => {
                if (this.child !== proc) return;
                this.child = undefined;
                if (
                    this.closed ||
                    (this.activeTurnCount === 0 && this.runningProjectedCount === 0)
                ) {
                    return;
                }
                recordFailure(true);
            };
            proc.once("error", onEnd);
            proc.once("exit", onEnd);
        } catch {
            this.child = undefined;
            recordFailure(false);
        }
    }

    private scheduleRetry(delayMs: number): void {
        if (this.retryTimer || this.closed) return;
        this.retryTimer = setTimeout(
            () => {
                this.retryTimer = undefined;
                if (!this.closed && (this.activeTurnCount > 0 || this.runningProjectedCount > 0)) {
                    this.acquire();
                }
            },
            Math.max(50, delayMs),
        );
        this.retryTimer.unref();
    }

    private release(): void {
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
        this.consecutiveFailures = 0;
        this.nextRetryAt = 0;
        const proc = this.child;
        if (!proc) return;
        this.child = undefined;
        try {
            proc.stdin?.end();
        } catch {
            // ignore
        }
        try {
            proc.kill("SIGTERM");
        } catch {
            // already exited
        }
    }
}
