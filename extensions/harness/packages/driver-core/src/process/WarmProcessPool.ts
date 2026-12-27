import { formatErrorMessage } from "../normalize/JsonUtils.js";
import { JsonRpcError, StdioJsonRpcClient } from "./JsonRpc.js";
import {
    createStderrRing,
    formatChildExit,
    isChildProcessAlive,
    terminateChildProcess,
    type ManagedChildProcess,
    type ProcessSpawner,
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

export interface WarmJsonRpcExitEvent {
    readonly error?: Error;
    readonly detail?: string;
}

export class BaseWarmJsonRpcHandle extends BaseWarmCliHandle {
    spawnErrCode?: string;
    onProcessExit?: (ev: WarmJsonRpcExitEvent) => void;

    constructor(
        child: ManagedChildProcess,
        readonly rpc: StdioJsonRpcClient,
        processLabel: string,
        abortGraceMs: number,
        stderrLimit = 16_384,
    ) {
        super(child, abortGraceMs, stderrLimit);
        child.once("error", (error) => {
            this.exited = true;
            this.spawnErrCode = (error as NodeJS.ErrnoException).code;
            this.onProcessExit?.({ error });
            this.rpc.close(error);
        });
        child.once("close", (code, sig) => {
            this.exited = true;
            const detail = this.formatExit(processLabel, code, sig);
            this.onProcessExit?.({ detail });
            this.rpc.close(new Error(detail));
        });
    }

    detachTurnHandlers(inactiveMessage?: string): void {
        this.onProcessExit = undefined;
        this.rpc.setNotificationHandler(() => undefined);
        this.rpc.setRequestHandler(async (method) => {
            throw new JsonRpcError(
                -32601,
                inactiveMessage ? `${inactiveMessage}: ${method}` : `Method not found: ${method}`,
            );
        });
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.detachTurnHandlers();
        this.rpc.close();
        this.terminateIfRunning();
    }
}

export type SpawnJsonRpcChildResult =
    | { readonly ok: true; readonly child: ManagedChildProcess; readonly rpc: StdioJsonRpcClient }
    | { readonly ok: false; readonly installed: boolean; readonly error: string };

export function spawnJsonRpcChild(
    spawner: ProcessSpawner,
    command: string,
    args: readonly string[],
    opts: {
        readonly env: Record<string, string>;
        readonly cwd?: string;
        readonly rpcTimeoutMs: number;
        readonly abortGraceMs: number;
        readonly label?: string;
    },
): SpawnJsonRpcChildResult {
    let child: ManagedChildProcess;
    try {
        child = spawner(command, args, {
            cwd: opts.cwd || undefined,
            env: opts.env,
            stdio: ["pipe", "pipe", "pipe"],
        });
    } catch (error) {
        return {
            ok: false,
            installed: (error as NodeJS.ErrnoException).code !== "ENOENT",
            error: formatErrorMessage(error),
        };
    }
    if (!child.stdin || !child.stdout) {
        terminateChildProcess(child, opts.abortGraceMs);
        return {
            ok: false,
            installed: true,
            error: `${opts.label ?? "JSON-RPC"} stdio streams are unavailable`,
        };
    }
    return {
        ok: true,
        child,
        rpc: new StdioJsonRpcClient(child.stdin, child.stdout, opts.rpcTimeoutMs),
    };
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

const isHandleAlive = (handle: WarmProcessHandle): boolean => {
    try {
        return handle.isAlive();
    } catch {
        return false;
    }
};

const safeCloseHandle = async (handle: WarmProcessHandle): Promise<void> => {
    try {
        await handle.close();
    } catch {
        // Best-effort cleanup of stale/idle handles must never throw to callers.
    }
};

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

    #pop(key: string): PoolEntry<THandle> | undefined {
        const entry = this.#entries.get(key);
        if (!entry) return undefined;
        clearTimeout(entry.timer);
        this.#entries.delete(key);
        return entry;
    }

    take(key: string, fingerprint: string): THandle | undefined {
        const entry = this.#pop(key);
        if (!entry) return undefined;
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
        const existing = this.#pop(key);
        if (existing && existing.handle !== handle) void safeCloseHandle(existing.handle);

        const entry: PoolEntry<THandle> = {
            fingerprint,
            handle,
            timer: setTimeout(() => {
                if (this.#entries.get(key) !== entry) return;
                this.#entries.delete(key);
                void safeCloseHandle(handle);
            }, this.#idleTtlMs),
        };
        entry.timer.unref?.();
        this.#entries.set(key, entry);

        while (this.#entries.size > this.#maxSize) {
            const oldestKey = this.#entries.keys().next().value;
            if (oldestKey === undefined) break;
            const evicted = this.#pop(oldestKey);
            if (evicted) void safeCloseHandle(evicted.handle);
        }
    }

    async evict(key: string): Promise<void> {
        const entry = this.#pop(key);
        if (entry) await safeCloseHandle(entry.handle);
    }

    async disposeAll(): Promise<void> {
        this.#disposed = true;
        const snapshot = [...this.#entries.values()];
        this.#entries.clear();
        for (const entry of snapshot) clearTimeout(entry.timer);
        await Promise.allSettled(snapshot.map((entry) => safeCloseHandle(entry.handle)));
    }
}
