import { randomUUID } from "node:crypto";

const DEFAULT_IDLE_MEMORY_WATCH_INTERVAL_MS = 5_000;

interface SandboxWatchdogOptions {
    externalMemoryLimitBytes: number;
    getHeapStatistics: () => Promise<{ external_memory: number }>;
    hasPendingInvocations: () => boolean;
    healthCheckIntervalMs: number;
    healthCheckTimeoutMs: number;
    isActive: () => boolean;
    isReady: () => boolean;
    isStopped: () => boolean;
    memoryWatchIntervalMs: number;
    onFault: (error: Error) => void;
    sendHealthPing: (id: string) => void;
}

export class SandboxWatchdog {
    readonly #options: SandboxWatchdogOptions;
    #healthDeadlineTimer?: NodeJS.Timeout;
    #healthGraceUsed = false;
    #healthProbeId?: string;
    #healthTimer?: NodeJS.Timeout;
    #memoryWatchInFlight = false;
    #memoryWatchIsIdle = false;
    #memoryWatchTimer?: NodeJS.Timeout;
    #workerOnline = false;

    constructor(options: SandboxWatchdogOptions) {
        this.#options = options;
    }

    markWorkerOnline(): void {
        this.#workerOnline = true;
        this.scheduleMemoryWatch();
    }

    scheduleMemoryWatch(): void {
        if (
            !this.#workerOnline ||
            this.#options.isStopped() ||
            this.#memoryWatchTimer !== undefined ||
            this.#memoryWatchInFlight
        ) {
            return;
        }
        const delayMs = this.#memoryWatchDelayMs();
        this.#memoryWatchIsIdle = delayMs > this.#options.memoryWatchIntervalMs;
        this.#memoryWatchTimer = setTimeout(() => {
            this.#memoryWatchTimer = undefined;
            this.#memoryWatchIsIdle = false;
            void this.#checkExternalMemory();
        }, delayMs);
        this.#memoryWatchTimer.unref();
    }

    wakeMemoryWatch(): void {
        if (!this.#workerOnline || this.#options.isStopped()) return;
        if (this.#memoryWatchTimer !== undefined && this.#memoryWatchIsIdle) {
            clearTimeout(this.#memoryWatchTimer);
            this.#memoryWatchTimer = undefined;
            this.#memoryWatchIsIdle = false;
            this.scheduleMemoryWatch();
        }
    }

    scheduleHealthCheck(): void {
        if (
            this.#options.isStopped() ||
            !this.#options.isReady() ||
            this.#healthTimer !== undefined ||
            this.#healthProbeId !== undefined
        ) {
            return;
        }
        this.#healthTimer = setTimeout(() => {
            this.#healthTimer = undefined;
            this.#checkHealth();
        }, this.#options.healthCheckIntervalMs);
        this.#healthTimer.unref();
    }

    handleHealthPong(id: string): void {
        if (id !== this.#healthProbeId) return;
        this.#clearHealthProbe();
        this.scheduleHealthCheck();
    }

    stop(): void {
        this.clearHealthCheck();
        this.clearMemoryWatch();
    }

    clearMemoryWatch(): void {
        this.#memoryWatchIsIdle = false;
        if (this.#memoryWatchTimer === undefined) return;
        clearTimeout(this.#memoryWatchTimer);
        this.#memoryWatchTimer = undefined;
    }

    clearHealthCheck(): void {
        if (this.#healthTimer !== undefined) clearTimeout(this.#healthTimer);
        this.#healthTimer = undefined;
        this.#clearHealthProbe();
    }

    #memoryWatchDelayMs(): number {
        return this.#options.isActive()
            ? this.#options.memoryWatchIntervalMs
            : Math.max(this.#options.memoryWatchIntervalMs, DEFAULT_IDLE_MEMORY_WATCH_INTERVAL_MS);
    }

    async #checkExternalMemory(): Promise<void> {
        if (this.#options.isStopped()) return;
        this.#memoryWatchInFlight = true;
        try {
            const statistics = await this.#options.getHeapStatistics();
            if (this.#options.isStopped()) return;
            if (statistics.external_memory > this.#options.externalMemoryLimitBytes) {
                const observedMiB = Math.ceil(statistics.external_memory / (1024 * 1024));
                const limitMiB = Math.floor(this.#options.externalMemoryLimitBytes / (1024 * 1024));
                this.#options.onFault(
                    new Error(
                        `Extension sandbox external memory exceeded ${limitMiB} MiB (observed ${observedMiB} MiB).`,
                    ),
                );
                return;
            }
        } catch (error) {
            if (!this.#options.isStopped()) {
                this.#options.onFault(error instanceof Error ? error : new Error(String(error)));
            }
            return;
        } finally {
            this.#memoryWatchInFlight = false;
        }
        this.scheduleMemoryWatch();
    }

    #checkHealth(): void {
        if (this.#options.isStopped()) return;
        if (this.#options.hasPendingInvocations()) {
            this.scheduleHealthCheck();
            return;
        }
        const id = randomUUID();
        this.#healthProbeId = id;
        this.#options.sendHealthPing(id);
        this.#armHealthDeadline(id);
    }

    #armHealthDeadline(id: string): void {
        this.#healthDeadlineTimer = setTimeout(() => {
            if (this.#healthProbeId !== id || this.#options.isStopped()) return;
            if (this.#options.hasPendingInvocations()) {
                // A call started after the idle ping was sent. The sandbox
                // may legitimately be busy until its invocation deadline;
                // the idle watchdog must not terminate that invocation.
                this.#clearHealthProbe();
                this.scheduleHealthCheck();
                return;
            }
            if (!this.#healthGraceUsed) {
                // A temporarily stalled host event loop can run the deadline
                // before delivering an already queued pong. Give that same
                // probe another window; never replace its ID or drop late pongs.
                this.#healthGraceUsed = true;
                this.#armHealthDeadline(id);
                return;
            }
            this.#options.onFault(
                new Error(
                    `Extension sandbox did not respond to an idle health check within ${this.#options.healthCheckTimeoutMs * 2}ms.`,
                ),
            );
        }, this.#options.healthCheckTimeoutMs);
        this.#healthDeadlineTimer.unref();
    }

    #clearHealthProbe(): void {
        this.#healthProbeId = undefined;
        this.#healthGraceUsed = false;
        if (this.#healthDeadlineTimer !== undefined) {
            clearTimeout(this.#healthDeadlineTimer);
        }
        this.#healthDeadlineTimer = undefined;
    }
}
