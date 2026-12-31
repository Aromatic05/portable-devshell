import { spawn, type ChildProcess } from "node:child_process";

export interface KeepAwakeOptions {
    readonly enabled?: boolean;
    readonly platform?: NodeJS.Platform;
    readonly spawnProcess?: (command: string, args: readonly string[]) => ChildProcess;
}

/**
 * Acquires an OS sleep/idle inhibitor (`systemd-inhibit` on Linux, `caffeinate -i` on macOS)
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
        if (this.child) return;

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
            args = ["-i"];
        } else {
            return;
        }

        try {
            const proc = this.spawnProcess(command, args);
            this.child = proc;
            const clear = () => {
                if (this.child === proc) this.child = undefined;
            };
            proc.once("error", clear);
            proc.once("exit", clear);
        } catch {
            this.child = undefined;
        }
    }

    private release(): void {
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
