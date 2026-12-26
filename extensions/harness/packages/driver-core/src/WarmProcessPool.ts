import {
    createStderrRing,
    formatChildExit,
    isChildProcessAlive,
    terminateChildProcess,
    type ManagedChildProcess,
    type StderrRing,
} from "./Process.js";

export interface WarmProcessHandle {
    isAlive(): boolean;
    close(): Promise<void> | void;
}

export abstract class BaseWarmCliHandle implements WarmProcessHandle {
    protected readonly stderrRing: StderrRing;
    exited = false;
    closed = false;

    constructor(
        readonly child: ManagedChildProcess,
        protected readonly abortGraceMs: number,
        stderrLimit = 16_384,
    ) {
        this.stderrRing = createStderrRing(child.stderr, stderrLimit);
    }

    get stderrBuffer(): string {
        return this.stderrRing.text();
    }

    protected flushStderr(): string {
        return this.stderrRing.flush();
    }

    resetStderr(): void {
        this.stderrRing.reset();
    }

    protected formatExit(
        label: string,
        code: number | null,
        signal: NodeJS.Signals | null,
    ): string {
        return formatChildExit(label, this.flushStderr(), code, signal);
    }

    isAlive(): boolean {
        return !this.closed && !this.exited && isChildProcessAlive(this.child);
    }

    protected terminateIfRunning(): void {
        if (!this.exited) terminateChildProcess(this.child, this.abortGraceMs);
    }

    abstract close(): Promise<void> | void;
}

export interface WarmProcessPoolOptions {
    readonly idleTtlMs?: number;
    readonly maxSize?: number;
}

interface PoolEntry<THandle extends WarmProcessHandle> {
    readonly fingerprint: string;
    readonly handle: THandle;
    readonly timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_SIZE = 16;

function isHandleAlive(handle: WarmProcessHandle): boolean {
    try {
        return handle.isAlive();
    } catch {
        return false;
    }
}

async function safeCloseHandle(handle: WarmProcessHandle): Promise<void> {
    try {
        await handle.close();
    } catch {
        // Best-effort cleanup of stale/idle handles must never throw to callers.
    }
}

export class WarmProcessPool<THandle extends WarmProcessHandle = WarmProcessHandle> {
    readonly #idleTtlMs: number;
    readonly #maxSize: number;
    readonly #entries = new Map<string, PoolEntry<THandle>>();
    #disposed = false;

    constructor(options: WarmProcessPoolOptions = {}) {
        this.#idleTtlMs =
            options.idleTtlMs !== undefined && Number.isFinite(options.idleTtlMs)
                ? Math.max(0, options.idleTtlMs)
                : DEFAULT_IDLE_TTL_MS;
        this.#maxSize =
            options.maxSize !== undefined && Number.isFinite(options.maxSize)
                ? Math.max(0, Math.floor(options.maxSize))
                : DEFAULT_MAX_SIZE;
    }

    get size(): number {
        return this.#entries.size;
    }

    take(key: string, fingerprint: string): THandle | undefined {
        const entry = this.#entries.get(key);
        if (entry === undefined) {
            return undefined;
        }
        clearTimeout(entry.timer);
        this.#entries.delete(key);

        if (this.#disposed || entry.fingerprint !== fingerprint || !isHandleAlive(entry.handle)) {
            void safeCloseHandle(entry.handle);
            return undefined;
        }
        return entry.handle;
    }

    release(key: string, fingerprint: string, handle: THandle): void {
        if (this.#disposed || this.#maxSize === 0 || !isHandleAlive(handle)) {
            void safeCloseHandle(handle);
            return;
        }

        const existing = this.#entries.get(key);
        if (existing !== undefined) {
            clearTimeout(existing.timer);
            this.#entries.delete(key);
            if (existing.handle !== handle) {
                void safeCloseHandle(existing.handle);
            }
        }

        const entry: PoolEntry<THandle> = {
            fingerprint,
            handle,
            timer: setTimeout(() => {
                const current = this.#entries.get(key);
                if (current !== entry) return;
                this.#entries.delete(key);
                void safeCloseHandle(current.handle);
            }, this.#idleTtlMs),
        };
        entry.timer.unref?.();

        this.#entries.set(key, entry);

        while (this.#entries.size > this.#maxSize) {
            const oldest = this.#entries.entries().next().value;
            if (oldest === undefined) break;
            const [oldestKey, oldestEntry] = oldest;
            clearTimeout(oldestEntry.timer);
            this.#entries.delete(oldestKey);
            void safeCloseHandle(oldestEntry.handle);
        }
    }

    async evict(key: string): Promise<void> {
        const entry = this.#entries.get(key);
        if (entry === undefined) {
            return;
        }
        clearTimeout(entry.timer);
        this.#entries.delete(key);
        await safeCloseHandle(entry.handle);
    }

    async disposeAll(): Promise<void> {
        this.#disposed = true;
        const snapshot = [...this.#entries.values()];
        this.#entries.clear();
        for (const entry of snapshot) {
            clearTimeout(entry.timer);
        }
        await Promise.allSettled(snapshot.map((entry) => safeCloseHandle(entry.handle)));
    }
}
