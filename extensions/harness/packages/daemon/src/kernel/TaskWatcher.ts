import type * as C from "@portable-devshell/harness-contracts";
import { compactObj, isRecord } from "@portable-devshell/harness-driver-core";

export const DEFAULT_TASK_POLL_INITIAL_MS = 400;
export const DEFAULT_TASK_POLL_MAX_MS = 2_000;
const DONE_TASK_STATUSES = new Set(["exited", "completed", "failed", "cancelled"]);

export interface TaskInspectObservation {
    readonly status: "running" | "completed" | "failed" | "exited" | "cancelled" | "unknown";
    readonly exitCode?: number;
    readonly output?: string;
    readonly error?: string;
    readonly raw?: C.JsonValue;
}

export type TaskInspector = (params: {
    readonly threadId: string;
    readonly taskId: string;
    readonly instance?: string;
    readonly signal: AbortSignal;
}) => Promise<TaskInspectObservation | undefined>;

const STATUS_MAP: Readonly<Record<string, TaskInspectObservation["status"]>> = {
    running: "running",
    alive: "running",
    active: "running",
    completed: "completed",
    done: "completed",
    succeeded: "completed",
    failed: "failed",
    error: "failed",
    cancelled: "cancelled",
    canceled: "cancelled",
    killed: "cancelled",
};

export function parseTaskInspectToolResult(result: {
    readonly text: string;
    readonly structured?: C.JsonValue;
    readonly isError?: boolean;
}): TaskInspectObservation {
    let obj: Record<string, unknown> | undefined = isRecord(result.structured)
        ? result.structured
        : undefined;
    if (!obj && result.text.trim().startsWith("{")) {
        try {
            const parsed = JSON.parse(result.text) as unknown;
            if (isRecord(parsed)) obj = parsed;
        } catch {
            /* plain text */
        }
    }
    const output =
        (obj
            ? (["stdout", "stderr", "screen", "output", "text"] as const)
                  .map((k) => obj[k])
                  .filter((v): v is string => typeof v === "string" && v.length > 0)
                  .join("\n")
            : "") || result.text;
    const rawCode = obj?.exitCode ?? obj?.exit_code;
    let exitCode = typeof rawCode === "number" && Number.isFinite(rawCode) ? rawCode : undefined;
    if (exitCode === undefined) {
        const n = Number.parseInt(
            /\bexit(?:_?code)?\s*[:=]\s*(-?\d+)\b/iu.exec(result.text)?.[1] ?? "",
            10,
        );
        if (Number.isFinite(n)) exitCode = n;
    }
    const cand = obj?.status ?? obj?.state;
    const rawStatus =
        typeof cand === "string"
            ? cand.trim().toLowerCase()
            : obj?.running === false || obj?.exited === true || obj?.done === true
              ? exitCode !== undefined && exitCode !== 0
                  ? "failed"
                  : "exited"
              : obj?.running === true
                ? "running"
                : (/\b(?:status|state)\s*[:=]\s*(running|completed|exited|done|failed|error|cancelled|canceled|killed)\b/iu
                      .exec(result.text)?.[1]
                      ?.toLowerCase() ??
                  (exitCode !== undefined ? (exitCode === 0 ? "exited" : "failed") : undefined));
    const status: TaskInspectObservation["status"] =
        rawStatus === "exited"
            ? exitCode !== undefined && exitCode !== 0
                ? "failed"
                : "exited"
            : (STATUS_MAP[rawStatus ?? ""] ?? "unknown");
    return {
        status,
        ...compactObj({
            exitCode,
            output: output || undefined,
            error: result.isError ? result.text : undefined,
            raw: result.structured,
        }),
    };
}

interface TaskWatchState {
    readonly key: string;
    readonly threadId: string;
    readonly taskId: string;
    readonly instance?: string;
    refCount: number;
    readonly controller: AbortController;
    timer?: ReturnType<typeof setTimeout>;
    intervalMs: number;
    lastOutput: string;
    finished: boolean;
    inFlight: boolean;
}

export type TaskEventCallback = (params: {
    readonly taskId: string;
    readonly instance?: string;
    readonly threadId?: string;
    readonly status: "exited" | "completed" | "failed" | "pattern";
    readonly exitCode?: number;
    readonly output?: string;
    readonly payload?: C.JsonValue;
}) => void;

export class TaskWatcherPool {
    readonly #watchers = new Map<string, TaskWatchState>();
    readonly #inspectTask?: TaskInspector;
    readonly #initialMs: number;
    readonly #maxMs: number;
    readonly #onTaskEvent: TaskEventCallback;
    #closed = false;

    constructor(opts: {
        inspectTask?: TaskInspector;
        initialMs: number;
        maxMs: number;
        onTaskEvent: TaskEventCallback;
    }) {
        this.#inspectTask = opts.inspectTask;
        this.#initialMs = opts.initialMs;
        this.#maxMs = opts.maxMs;
        this.#onTaskEvent = opts.onTaskEvent;
    }

    reopen(): void {
        this.#closed = false;
    }

    close(): void {
        this.#closed = true;
        for (const w of this.#watchers.values()) {
            w.finished = true;
            if (w.timer) clearTimeout(w.timer);
            w.controller.abort();
        }
        this.#watchers.clear();
    }

    acquire(threadId: string, taskId: string, instance?: string): string {
        const key = `${threadId}::${instance ?? ""}::${taskId}`;
        const existing = this.#watchers.get(key);
        if (existing && !existing.finished) {
            existing.refCount += 1;
            return key;
        }
        const state: TaskWatchState = {
            key,
            threadId,
            taskId,
            refCount: 1,
            controller: new AbortController(),
            intervalMs: this.#initialMs,
            lastOutput: "",
            finished: false,
            inFlight: false,
            ...compactObj({ instance }),
        };
        this.#watchers.set(key, state);
        if (this.#inspectTask) this.#schedule(state, 0);
        return key;
    }

    release(key: string): void {
        const state = this.#watchers.get(key);
        if (!state) return;
        if ((state.refCount -= 1) <= 0) {
            state.finished = true;
            if (state.timer) clearTimeout(state.timer);
            state.controller.abort();
            this.#watchers.delete(key);
        }
    }

    #schedule(state: TaskWatchState, delayMs: number): void {
        if (state.finished || this.#closed) return;
        state.timer = setTimeout(() => {
            state.timer = undefined;
            void this.#pollOnce(state);
        }, delayMs);
        state.timer.unref?.();
    }

    async #pollOnce(state: TaskWatchState): Promise<void> {
        if (state.finished || state.inFlight || this.#closed || !this.#inspectTask) return;
        state.inFlight = true;
        try {
            const obs = await this.#inspectTask({
                threadId: state.threadId,
                taskId: state.taskId,
                signal: state.controller.signal,
                ...compactObj({ instance: state.instance }),
            });
            if (state.finished || state.controller.signal.aborted) return;
            if (!obs) {
                state.intervalMs = Math.min(state.intervalMs * 2, this.#maxMs);
                return;
            }
            const nextOut = obs.output ?? "";
            const changed = nextOut.length > 0 && nextOut !== state.lastOutput;
            if (changed) {
                state.lastOutput = nextOut;
                state.intervalMs = this.#initialMs;
            } else state.intervalMs = Math.min(state.intervalMs * 2, this.#maxMs);
            if (DONE_TASK_STATUSES.has(obs.status)) {
                state.finished = true;
                this.#onTaskEvent({
                    taskId: state.taskId,
                    threadId: state.threadId,
                    status:
                        obs.status === "failed"
                            ? "failed"
                            : obs.status === "completed"
                              ? "completed"
                              : "exited",
                    ...compactObj({
                        instance: state.instance,
                        exitCode: obs.exitCode,
                        output: nextOut || undefined,
                        payload: obs.raw,
                    }),
                });
                return;
            }
            if (changed)
                this.#onTaskEvent({
                    taskId: state.taskId,
                    threadId: state.threadId,
                    status: "pattern",
                    output: nextOut,
                    ...compactObj({ instance: state.instance, payload: obs.raw }),
                });
        } catch {
            state.intervalMs = Math.min(state.intervalMs * 2, this.#maxMs);
        } finally {
            state.inFlight = false;
            if (!state.finished && !state.controller.signal.aborted && !this.#closed)
                this.#schedule(state, state.intervalMs);
        }
    }
}
