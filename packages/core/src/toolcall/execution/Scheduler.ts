import {
    createRemoteError,
    runtimeErrorCodes,
    type InstanceName,
    type JsonValue,
    type ToolCallContext,
} from "@portable-devshell/shared";

import { readWorkerAbortReason } from "./AbortReason.js";

export interface WorkerToolSchedulerToolLimit {
    maxRunning?: number;
    queueDepth?: number;
}

export interface WorkerToolSchedulerPoolLimits {
    maxRunning: number;
    queueDepth: number;
    maxRunningPerSession: number;
    queueDepthPerSession: number;
}

export type WorkerToolSchedulerCallClass =
    | "standard"
    | "readonly"
    | "orchestration"
    | "urgent"
    | "observation";

export const DEFAULT_MAX_OBSERVATIONS = 16;

export const DEFAULT_READONLY_POOL_LIMITS: WorkerToolSchedulerPoolLimits = {
    maxRunning: 16,
    maxRunningPerSession: 8,
    queueDepth: 64,
    queueDepthPerSession: 32,
};

export const DEFAULT_ORCHESTRATION_POOL_LIMITS: WorkerToolSchedulerPoolLimits = {
    maxRunning: 8,
    maxRunningPerSession: 4,
    queueDepth: 16,
    queueDepthPerSession: 8,
};

export const DEFAULT_URGENT_POOL_LIMITS: WorkerToolSchedulerPoolLimits = {
    maxRunning: 8,
    maxRunningPerSession: 4,
    queueDepth: 32,
    queueDepthPerSession: 16,
};

export interface WorkerToolSchedulerLimits {
    maxRunning: number;
    queueDepth: number;
    queueTimeoutMs: number;
    maxRunningPerSession: number;
    queueDepthPerSession: number;
    maxObservations?: number;
    readonlyPool?: Partial<WorkerToolSchedulerPoolLimits>;
    orchestrationPool?: Partial<WorkerToolSchedulerPoolLimits>;
    urgentPool?: Partial<WorkerToolSchedulerPoolLimits>;
    byTool: Record<string, WorkerToolSchedulerToolLimit>;
}

export interface WorkerToolSchedulerRequest {
    callId: string;
    instanceName: InstanceName;
    ctxId?: string;
    /**
     * Explicit fairness bucket for per-session accounting.
     * - `string`: account against that bucket (e.g. `ctxId` or `code_eval` parentCallId).
     * - `null`: bypass per-session bucketing (top-level stateless calls, bounded by pool/tool limits).
     * - `undefined`: defaults to `ctxId` for backwards compatibility.
     */
    fairnessKey?: string | null;
    syncDeadlineMs?: number;
    source: ToolCallContext["source"];
    toolName: string;
    toolCallClass?: WorkerToolSchedulerCallClass;
}

export interface WorkerToolSchedulerReservation {
    release(): void;
    run<T>(work: () => Promise<T>): Promise<T>;
}

type ToolSchedulerEntryState =
    | "reserved"
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "queueTimeout";

type SchedulerDetails = Record<string, JsonValue | undefined>;

interface ToolSchedulerEntry {
    queuedAt?: number;
    reject?: (error: unknown) => void;
    request: WorkerToolSchedulerRequest;
    resolve?: (value: unknown) => void;
    run?: () => Promise<unknown>;
    settled: boolean;
    state: ToolSchedulerEntryState;
    timeout?: NodeJS.Timeout;
    removeAbortListener?: () => void;
    cancellationReason?: unknown;
}

const terminalStates = new Set<ToolSchedulerEntryState>([
    "completed",
    "failed",
    "cancelled",
    "queueTimeout",
]);

const urgentToolNames = new Set(["task_input", "task_inspect", "task_manage"]);
const readOnlyToolNames = new Set(["file_read", "file_glob", "file_grep"]);
const orchestrationToolNames = new Set(["code_eval"]);

export function isUrgentTool(toolName: string): boolean {
    return urgentToolNames.has(toolName);
}

export function isReadOnlyTool(toolName: string): boolean {
    return readOnlyToolNames.has(toolName);
}

export function isOrchestrationTool(toolName: string): boolean {
    return orchestrationToolNames.has(toolName);
}

function resolveCallClass(
    request: WorkerToolSchedulerRequest,
): WorkerToolSchedulerCallClass {
    if (request.toolCallClass !== undefined) {
        return request.toolCallClass;
    }
    if (isOrchestrationTool(request.toolName)) return "orchestration";
    if (isReadOnlyTool(request.toolName)) return "readonly";
    if (isUrgentTool(request.toolName)) return "urgent";
    return "standard";
}

function resolveFairnessKey(
    request: WorkerToolSchedulerRequest,
): string | undefined {
    if (request.fairnessKey === null) return undefined;
    return request.fairnessKey ?? request.ctxId;
}

export const defaultWorkerToolSchedulerLimits: WorkerToolSchedulerLimits = {
    byTool: {
        bash_run: {
            maxRunning: 8,
            queueDepth: 32,
        },
        file_grep: {
            maxRunning: 8,
            queueDepth: 32,
        },
        file_glob: {
            maxRunning: 8,
            queueDepth: 32,
        },
    },
    maxObservations: DEFAULT_MAX_OBSERVATIONS,
    maxRunning: 8,
    maxRunningPerSession: 4,
    orchestrationPool: DEFAULT_ORCHESTRATION_POOL_LIMITS,
    queueDepth: 32,
    queueDepthPerSession: 8,
    queueTimeoutMs: 30_000,
    readonlyPool: DEFAULT_READONLY_POOL_LIMITS,
    urgentPool: DEFAULT_URGENT_POOL_LIMITS,
};

export class WorkerToolSchedulerFullError extends Error {
    readonly code = runtimeErrorCodes.toolSchedulerFull;
    readonly details: SchedulerDetails;

    constructor(details: SchedulerDetails) {
        super("Tool call queue is full.");
        this.details = details;
    }
}

export class WorkerToolQueueTimeoutError extends Error {
    readonly code = runtimeErrorCodes.toolQueueTimeout;
    readonly details: SchedulerDetails;

    constructor(details: SchedulerDetails) {
        super("Tool call timed out while waiting in the execution queue.");
        this.details = details;
    }
}

export class WorkerToolCallScheduler {
    readonly #limits: WorkerToolSchedulerLimits;
    readonly #entries = new Map<string, ToolSchedulerEntry>();
    readonly #waiting: ToolSchedulerEntry[] = [];
    #closed = false;
    #closePromise?: Promise<void>;

    constructor(
        limits: WorkerToolSchedulerLimits = defaultWorkerToolSchedulerLimits,
    ) {
        this.#limits = limits;
    }

    reserve(
        request: WorkerToolSchedulerRequest,
        signal?: AbortSignal,
    ): WorkerToolSchedulerReservation {
        if (this.#closed) throw new Error("Tool call scheduler is closed.");
        if (signal?.aborted === true) {
            throw this.#cancelledErrorForRequest(request, signal.reason);
        }
        if (this.#entries.has(request.callId)) {
            throw new Error(`Tool call ${request.callId} is already reserved.`);
        }
        this.#assertCapacity(request);

        const entry: ToolSchedulerEntry = {
            request,
            settled: false,
            state: "reserved",
        };
        this.#entries.set(request.callId, entry);
        if (signal !== undefined) {
            const onAbort = () => {
                entry.cancellationReason = signal.reason;
                this.#cancel(entry);
            };
            signal.addEventListener("abort", onAbort, { once: true });
            entry.removeAbortListener = () =>
                signal.removeEventListener("abort", onAbort);
        }

        return {
            release: () => {
                this.#cancel(entry);
            },
            run: async <T>(work: () => Promise<T>): Promise<T> =>
                await this.#queue(entry, work),
        };
    }

    close(): Promise<void> {
        if (this.#closePromise !== undefined) return this.#closePromise;
        this.#closed = true;
        for (const entry of this.#entries.values()) {
            if (entry.state === "running") continue;
            this.#finish(
                entry,
                "cancelled",
                undefined,
                this.#cancelledError(entry),
            );
        }
        this.#closePromise =
            this.#entries.size === 0
                ? Promise.resolve()
                : new Promise<void>((resolve) => {
                      this.#closeWaiters.push(resolve);
                  });
        return this.#closePromise;
    }

    readonly #closeWaiters: Array<() => void> = [];

    get #maxObservations(): number {
        return this.#limits.maxObservations ?? DEFAULT_MAX_OBSERVATIONS;
    }

    #assertCapacity(request: WorkerToolSchedulerRequest): void {
        const callClass = resolveCallClass(request);
        const snapshot = this.#snapshot(request, callClass);

        if (callClass === "observation") {
            if (snapshot.observationsAccepted < this.#maxObservations) {
                return;
            }
            const standardToolLimit = this.#toolLimit(request.toolName, this.#poolLimits("standard"));
            throw new WorkerToolSchedulerFullError({
                fullReasons: ["observation"],
                instance: request.instanceName,
                maxObservations: this.#maxObservations,
                maxRunning: this.#limits.maxRunning,
                maxRunningPerSession: this.#limits.maxRunningPerSession,
                observationsAccepted: snapshot.observationsAccepted,
                observationsRunning: snapshot.observationsRunning,
                queueDepth: this.#limits.queueDepth,
                queueDepthPerSession: this.#limits.queueDepthPerSession,
                queued: snapshot.queued,
                running: snapshot.running,
                contextAccepted: snapshot.contextAccepted,
                ctxId: request.ctxId,
                contextQueued: snapshot.contextQueued,
                contextRunning: snapshot.contextRunning,
                toolAccepted: snapshot.toolAccepted,
                toolName: request.toolName,
                toolQueueDepth: standardToolLimit.queueDepth,
                toolQueued: snapshot.toolQueued,
                toolMaxRunning: standardToolLimit.maxRunning,
                toolRunning: snapshot.toolRunning,
            });
        }

        const poolLimits = this.#poolLimits(callClass);
        const toolLimit = this.#toolLimit(request.toolName, poolLimits);
        const fairnessKey = resolveFairnessKey(request);
        const fullReasons: string[] = [];
        if (snapshot.accepted >= poolLimits.maxRunning + poolLimits.queueDepth) {
            fullReasons.push("instance");
        }
        if (snapshot.toolAccepted >= toolLimit.maxRunning + toolLimit.queueDepth) {
            fullReasons.push("tool");
        }
        if (
            fairnessKey !== undefined &&
            snapshot.contextAccepted >=
                poolLimits.maxRunningPerSession + poolLimits.queueDepthPerSession
        ) {
            fullReasons.push("context");
        }
        if (fullReasons.length === 0) {
            return;
        }

        throw new WorkerToolSchedulerFullError({
            callClass,
            fullReasons,
            instance: request.instanceName,
            maxRunning: poolLimits.maxRunning,
            maxRunningPerSession: poolLimits.maxRunningPerSession,
            queueDepth: poolLimits.queueDepth,
            queueDepthPerSession: poolLimits.queueDepthPerSession,
            queued: snapshot.queued,
            running: snapshot.running,
            contextAccepted: snapshot.contextAccepted,
            ctxId: request.ctxId,
            contextQueued: snapshot.contextQueued,
            contextRunning: snapshot.contextRunning,
            toolAccepted: snapshot.toolAccepted,
            toolName: request.toolName,
            toolQueueDepth: toolLimit.queueDepth,
            toolQueued: snapshot.toolQueued,
            toolMaxRunning: toolLimit.maxRunning,
            toolRunning: snapshot.toolRunning,
        });
    }

    async #queue<T>(
        entry: ToolSchedulerEntry,
        work: () => Promise<T>,
    ): Promise<T> {
        if (terminalStates.has(entry.state)) {
            throw this.#cancelledError(entry);
        }
        if (entry.state !== "reserved") {
            throw new Error(
                `Tool call ${entry.request.callId} cannot be queued from state ${entry.state}.`,
            );
        }

        return await new Promise<T>((resolve, reject) => {
            entry.queuedAt = Date.now();
            entry.resolve = (value) => resolve(value as T);
            entry.reject = reject;
            entry.run = work;
            entry.state = "queued";
            const deadline = entry.request.syncDeadlineMs;
            const queueTimeoutMs = deadline === undefined ? this.#limits.queueTimeoutMs
                : Math.max(0, Math.min(this.#limits.queueTimeoutMs, deadline - entry.queuedAt));
            entry.timeout = setTimeout(() => {
                if (entry.state !== "queued") {
                    return;
                }
                this.#finish(
                    entry,
                    "queueTimeout",
                    undefined,
                    new WorkerToolQueueTimeoutError({
                        callId: entry.request.callId,
                        instance: entry.request.instanceName,
                        queueTimeoutMs,
                        queuedForMs:
                            entry.queuedAt === undefined
                                ? 0
                                : Date.now() - entry.queuedAt,
                        ctxId: entry.request.ctxId,
                        toolName: entry.request.toolName,
                    }),
                );
                this.#drain();
            }, queueTimeoutMs);
            this.#waiting.push(entry);
            this.#drain();
        });
    }

    #drain(): void {
        if (this.#closed) return;
        for (;;) {
            let index = this.#waiting.findIndex(
                (entry) =>
                    entry.state === "queued" &&
                    resolveCallClass(entry.request) === "urgent" &&
                    this.#canRun(entry.request),
            );
            if (index === -1) {
                index = this.#waiting.findIndex(
                    (entry) =>
                        entry.state === "queued" && this.#canRun(entry.request),
                );
            }
            if (index === -1) {
                return;
            }
            const [entry] = this.#waiting.splice(index, 1);
            this.#start(entry);
        }
    }

    #start(entry: ToolSchedulerEntry): void {
        if (entry.state !== "queued") {
            return;
        }
        this.#clearTimeout(entry);
        const work = entry.run;
        if (work === undefined) {
            this.#finish(
                entry,
                "failed",
                undefined,
                new Error("Queued tool call is missing its work function."),
            );
            return;
        }

        entry.state = "running";
        void Promise.resolve()
            .then(work)
            .then((value) => {
                this.#finish(entry, "completed", value);
            })
            .catch((error: unknown) => {
                this.#finish(entry, "failed", undefined, error);
            })
            .finally(() => {
                this.#drain();
            });
    }

    #cancel(entry: ToolSchedulerEntry): void {
        if (terminalStates.has(entry.state) || entry.state === "running") {
            return;
        }
        this.#finish(
            entry,
            "cancelled",
            undefined,
            this.#cancelledError(entry),
        );
        this.#drain();
    }

    #finish(
        entry: ToolSchedulerEntry,
        state: Extract<
            ToolSchedulerEntryState,
            "completed" | "failed" | "cancelled" | "queueTimeout"
        >,
        value?: unknown,
        error?: unknown,
    ): void {
        if (entry.settled) {
            return;
        }
        entry.settled = true;
        entry.state = state;
        this.#clearTimeout(entry);
        this.#removeWaiting(entry);
        this.#entries.delete(entry.request.callId);
        if (this.#closed && this.#entries.size === 0) {
            for (const resolve of this.#closeWaiters.splice(0)) resolve();
        }

        if (state === "completed") {
            entry.resolve?.(value);
        } else {
            entry.reject?.(error);
        }

        entry.removeAbortListener?.();
        entry.removeAbortListener = undefined;
        entry.resolve = undefined;
        entry.reject = undefined;
        entry.run = undefined;
    }

    #cancelledError(entry: ToolSchedulerEntry) {
        return this.#cancelledErrorForRequest(
            entry.request,
            entry.cancellationReason,
        );
    }

    #cancelledErrorForRequest(
        request: WorkerToolSchedulerRequest,
        reason: unknown,
    ) {
        return createRemoteError({
            code: runtimeErrorCodes.toolCallCancelled,
            message: "Tool call was cancelled before it started.",
            retryable: true,
            details: {
                callId: request.callId,
                instance: request.instanceName,
                reason: readWorkerAbortReason(reason),
                toolName: request.toolName,
            },
        });
    }

    #clearTimeout(entry: ToolSchedulerEntry): void {
        if (entry.timeout !== undefined) {
            clearTimeout(entry.timeout);
            entry.timeout = undefined;
        }
    }

    #removeWaiting(entry: ToolSchedulerEntry): void {
        const index = this.#waiting.indexOf(entry);
        if (index !== -1) {
            this.#waiting.splice(index, 1);
        }
    }

    #canRun(request: WorkerToolSchedulerRequest): boolean {
        const callClass = resolveCallClass(request);
        const snapshot = this.#snapshot(request, callClass);
        if (callClass === "observation") {
            return snapshot.observationsRunning < this.#maxObservations;
        }
        const poolLimits = this.#poolLimits(callClass);
        const toolLimit = this.#toolLimit(request.toolName, poolLimits);
        const fairnessKey = resolveFairnessKey(request);
        if (snapshot.running >= poolLimits.maxRunning) {
            return false;
        }
        if (snapshot.toolRunning >= toolLimit.maxRunning) {
            return false;
        }
        if (
            fairnessKey !== undefined &&
            snapshot.contextRunning >= poolLimits.maxRunningPerSession
        ) {
            return false;
        }
        return true;
    }

    #snapshot(
        request: WorkerToolSchedulerRequest,
        callClass: WorkerToolSchedulerCallClass,
    ): {
        accepted: number;
        queued: number;
        running: number;
        contextAccepted: number;
        contextQueued: number;
        contextRunning: number;
        toolAccepted: number;
        toolQueued: number;
        toolRunning: number;
        observationsAccepted: number;
        observationsRunning: number;
    } {
        const activeEntries = [...this.#entries.values()].filter(
            (entry) => !terminalStates.has(entry.state),
        );
        const observationEntries = activeEntries.filter(
            (entry) => resolveCallClass(entry.request) === "observation",
        );
        const entries = activeEntries.filter(
            (entry) => resolveCallClass(entry.request) === callClass,
        );
        const queuedEntries = entries.filter(
            (entry) =>
                entry.state === "reserved" ||
                entry.state === "queued",
        );
        const runningEntries = entries.filter(
            (entry) => entry.state === "running",
        );
        const toolEntries = entries.filter(
            (entry) => entry.request.toolName === request.toolName,
        );
        const toolQueuedEntries = queuedEntries.filter(
            (entry) => entry.request.toolName === request.toolName,
        );
        const toolRunningEntries = runningEntries.filter(
            (entry) => entry.request.toolName === request.toolName,
        );
        const fairnessKey = resolveFairnessKey(request);
        const contextEntries =
            fairnessKey === undefined
                ? []
                : entries.filter(
                      (entry) => resolveFairnessKey(entry.request) === fairnessKey,
                  );
        const contextQueuedEntries =
            fairnessKey === undefined
                ? []
                : queuedEntries.filter(
                      (entry) => resolveFairnessKey(entry.request) === fairnessKey,
                  );
        const contextRunningEntries =
            fairnessKey === undefined
                ? []
                : runningEntries.filter(
                      (entry) => resolveFairnessKey(entry.request) === fairnessKey,
                  );

        return {
            accepted: entries.length,
            queued: queuedEntries.length,
            running: runningEntries.length,
            contextAccepted: contextEntries.length,
            contextQueued: contextQueuedEntries.length,
            contextRunning: contextRunningEntries.length,
            toolAccepted: toolEntries.length,
            toolQueued: toolQueuedEntries.length,
            toolRunning: toolRunningEntries.length,
            observationsAccepted: observationEntries.length,
            observationsRunning: observationEntries.filter(
                (entry) => entry.state === "running",
            ).length,
        };
    }

    #poolLimits(
        callClass: Exclude<WorkerToolSchedulerCallClass, "observation">,
    ): WorkerToolSchedulerPoolLimits {
        if (callClass === "readonly") {
            return {
                ...DEFAULT_READONLY_POOL_LIMITS,
                ...(this.#limits.readonlyPool ?? {}),
            };
        }
        if (callClass === "orchestration") {
            return {
                ...DEFAULT_ORCHESTRATION_POOL_LIMITS,
                ...(this.#limits.orchestrationPool ?? {}),
            };
        }
        if (callClass === "urgent") {
            return {
                ...DEFAULT_URGENT_POOL_LIMITS,
                ...(this.#limits.urgentPool ?? {}),
            };
        }
        return {
            maxRunning: this.#limits.maxRunning,
            maxRunningPerSession: this.#limits.maxRunningPerSession,
            queueDepth: this.#limits.queueDepth,
            queueDepthPerSession: this.#limits.queueDepthPerSession,
        };
    }

    #toolLimit(
        toolName: string,
        poolLimits: WorkerToolSchedulerPoolLimits,
    ): Required<WorkerToolSchedulerToolLimit> {
        const override = this.#limits.byTool[toolName] ?? {};
        return {
            maxRunning: override.maxRunning ?? poolLimits.maxRunning,
            queueDepth: override.queueDepth ?? poolLimits.queueDepth,
        };
    }
}

export function resolveWorkerToolSchedulerLimits(
    input?: Partial<WorkerToolSchedulerLimits>,
): WorkerToolSchedulerLimits {
    return {
        byTool: {
            ...defaultWorkerToolSchedulerLimits.byTool,
            ...(input?.byTool ?? {}),
        },
        maxObservations:
            input?.maxObservations ??
            defaultWorkerToolSchedulerLimits.maxObservations,
        maxRunning:
            input?.maxRunning ?? defaultWorkerToolSchedulerLimits.maxRunning,
        maxRunningPerSession:
            input?.maxRunningPerSession ??
            defaultWorkerToolSchedulerLimits.maxRunningPerSession,
        orchestrationPool: {
            ...DEFAULT_ORCHESTRATION_POOL_LIMITS,
            ...(input?.orchestrationPool ?? {}),
        },
        queueDepth:
            input?.queueDepth ?? defaultWorkerToolSchedulerLimits.queueDepth,
        queueDepthPerSession:
            input?.queueDepthPerSession ??
            defaultWorkerToolSchedulerLimits.queueDepthPerSession,
        queueTimeoutMs:
            input?.queueTimeoutMs ??
            defaultWorkerToolSchedulerLimits.queueTimeoutMs,
        readonlyPool: {
            ...DEFAULT_READONLY_POOL_LIMITS,
            ...(input?.readonlyPool ?? {}),
        },
        urgentPool: {
            ...DEFAULT_URGENT_POOL_LIMITS,
            ...(input?.urgentPool ?? {}),
        },
    };
}
