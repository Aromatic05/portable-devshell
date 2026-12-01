import { randomUUID } from "node:crypto";

const DEFAULT_IDLE_MEMORY_WATCH_INTERVAL_MS = 5_000;

export interface SandboxWatchdogOptions {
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
    readonly #externalMemoryLimitBytes: number;
    readonly #getHeapStatistics: () => Promise<{ external_memory: number }>;
    readonly #hasPendingInvocations: () => boolean;
    readonly #healthCheckIntervalMs: number;
    readonly #healthCheckTimeoutMs: number;
    readonly #isActive: () => boolean;
    readonly #isReady: () => boolean;
    readonly #isStopped: () => boolean;
    readonly #memoryWatchIntervalMs: number;
    readonly #onFault: (error: Error) => void;
    readonly #sendHealthPing: (id: string) => void;

    #healthDeadlineTimer?: NodeJS.Timeout;
    #healthGraceUsed = false;
    #healthProbeId?: string;
    #healthTimer?: NodeJS.Timeout;
    #memoryWatchInFlight = false;
    #memoryWatchIsIdle = false;
    #memoryWatchTimer?: NodeJS.Timeout;
    #workerOnline = false;

    constructor(options: SandboxWatchdogOptions) {
        this.#externalMemoryLimitBytes = options.externalMemoryLimitBytes;
        this.#getHeapStatistics = options.getHeapStatistics;
        this.#hasPendingInvocations = options.hasPendingInvocations;
        this.#healthCheckIntervalMs = options.healthCheckIntervalMs;
        this.#healthCheckTimeoutMs = options.healthCheckTimeoutMs;
        this.#isActive = options.isActive;
        this.#isReady = options.isReady;
        this.#isStopped = options.isStopped;
        this.#memoryWatchIntervalMs = options.memoryWatchIntervalMs;
        this.#onFault = options.onFault;
        this.#sendHealthPing = options.sendHealthPing;
    }

    markWorkerOnline(): void {
        this.#workerOnline = true;
        this.scheduleMemoryWatch();
    }

    scheduleMemoryWatch(): void {
        if (
            !this.#workerOnline ||
            this.#isStopped() ||
            this.#memoryWatchTimer !== undefined ||
            this.#memoryWatchInFlight
        ) {
            return;
        }
        const delayMs = this.#memoryWatchDelayMs();
        this.#memoryWatchIsIdle = delayMs > this.#memoryWatchIntervalMs;
        this.#memoryWatchTimer = setTimeout(() => {
            this.#memoryWatchTimer = undefined;
            this.#memoryWatchIsIdle = false;
            void this.#checkExternalMemory();
        }, delayMs);
        this.#memoryWatchTimer.unref();
    }

    wakeMemoryWatch(): void {
        if (!this.#workerOnline || this.#isStopped()) return;
        if (this.#memoryWatchTimer !== undefined && this.#memoryWatchIsIdle) {
            clearTimeout(this.#memoryWatchTimer);
            this.#memoryWatchTimer = undefined;
            this.#memoryWatchIsIdle = false;
            this.scheduleMemoryWatch();
        }
    }

    scheduleHealthCheck(): void {
        if (
            this.#isStopped() ||
            !this.#isReady() ||
            this.#healthTimer !== undefined ||
            this.#healthProbeId !== undefined
        ) {
            return;
        }
        this.#healthTimer = setTimeout(() => {
            this.#healthTimer = undefined;
            this.#checkHealth();
        }, this.#healthCheckIntervalMs);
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
        return this.#isActive()
            ? this.#memoryWatchIntervalMs
            : Math.max(
                  this.#memoryWatchIntervalMs,
                  DEFAULT_IDLE_MEMORY_WATCH_INTERVAL_MS,
              );
    }

    async #checkExternalMemory(): Promise<void> {
        if (this.#isStopped()) return;
        this.#memoryWatchInFlight = true;
        try {
            const statistics = await this.#getHeapStatistics();
            if (this.#isStopped()) return;
            if (statistics.external_memory > this.#externalMemoryLimitBytes) {
                const observedMiB = Math.ceil(
                    statistics.external_memory / (1024 * 1024),
                );
                const limitMiB = Math.floor(
                    this.#externalMemoryLimitBytes / (1024 * 1024),
                );
                this.#onFault(
                    new Error(
                        `Extension sandbox external memory exceeded ${limitMiB} MiB (observed ${observedMiB} MiB).`,
                    ),
                );
                return;
            }
        } catch (error) {
            if (!this.#isStopped()) {
                this.#onFault(
                    error instanceof Error ? error : new Error(String(error)),
                );
            }
            return;
        } finally {
            this.#memoryWatchInFlight = false;
        }
        this.scheduleMemoryWatch();
    }

    #checkHealth(): void {
        if (this.#isStopped()) return;
        if (this.#hasPendingInvocations()) {
            this.scheduleHealthCheck();
            return;
        }
        const id = randomUUID();
        this.#healthProbeId = id;
        this.#sendHealthPing(id);
        this.#armHealthDeadline(id);
    }

    #armHealthDeadline(id: string): void {
        this.#healthDeadlineTimer = setTimeout(() => {
            if (this.#healthProbeId !== id || this.#isStopped()) return;
            if (this.#hasPendingInvocations()) {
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
            this.#onFault(
                new Error(
                    `Extension sandbox did not respond to an idle health check within ${this.#healthCheckTimeoutMs * 2}ms.`,
                ),
            );
        }, this.#healthCheckTimeoutMs);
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
