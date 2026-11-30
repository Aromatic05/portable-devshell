import type { JsonValue } from "../../types/Json.js";

export interface AgentTaskHandle {
    readonly id: number;
    readonly taskId: string;
    cursor?: string;
}

export interface ResolvedAgentTaskReference {
    readonly handle?: AgentTaskHandle;
    readonly taskId: string;
}

const POSITIVE_INTEGER_TEXT = /^[1-9]\d*$/u;

/**
 * Per-session harness registry mapping short numeric task handles (`1`, `2`, ...)
 * to Worker task IDs (`process-...`) and tracking each task's latest default
 * output cursor so models do not have to echo UUIDs or opaque base64 cursors
 * during routine polling.
 */
export class AgentTaskHandleRegistry {
    readonly #byId = new Map<number, AgentTaskHandle>();
    readonly #byTaskId = new Map<string, AgentTaskHandle>();
    #nextId = 1;

    register(
        taskId: string,
        cursor?: string,
        updateCursor = true,
    ): AgentTaskHandle {
        const existing = this.#byTaskId.get(taskId);
        if (existing !== undefined) {
            if (updateCursor && cursor !== undefined) {
                existing.cursor = cursor;
            }
            return existing;
        }
        const handle: AgentTaskHandle = {
            id: this.#nextId++,
            taskId,
            ...(cursor === undefined ? {} : { cursor }),
        };
        this.#byId.set(handle.id, handle);
        this.#byTaskId.set(taskId, handle);
        return handle;
    }

    getById(id: number): AgentTaskHandle | undefined {
        return this.#byId.get(id);
    }

    getByTaskId(taskId: string): AgentTaskHandle | undefined {
        return this.#byTaskId.get(taskId);
    }

    updateCursor(taskId: string, cursor: string): AgentTaskHandle {
        return this.register(taskId, cursor, true);
    }

    list(): readonly AgentTaskHandle[] {
        return [...this.#byId.values()];
    }

    clear(): void {
        this.#byId.clear();
        this.#byTaskId.clear();
        this.#nextId = 1;
    }

    /**
     * Resolve a model-provided task reference:
     * - positive safe integer (`1`) or positive numeric string (`"1"`) -> registered handle
     * - any other non-empty string (`"process-..."`) -> registered handle if known, else raw pass-through
     */
    resolveReference(value: JsonValue): ResolvedAgentTaskReference {
        if (typeof value === "number") {
            if (!Number.isSafeInteger(value) || value <= 0) {
                throw new Error(
                    `Invalid task handle: ${String(value)}. Expected a positive integer handle.`,
                );
            }
            const handle = this.#byId.get(value);
            if (handle === undefined) {
                throw new Error(
                    `Unknown task handle: ${value}. Call task_manage(command="list") to list active tasks.`,
                );
            }
            return { handle, taskId: handle.taskId };
        }
        if (typeof value === "string") {
            const trimmed = value.trim();
            if (trimmed.length === 0) {
                throw new Error("Task handle cannot be empty.");
            }
            if (POSITIVE_INTEGER_TEXT.test(trimmed)) {
                const numeric = Number(trimmed);
                const handle = this.#byId.get(numeric);
                if (handle === undefined) {
                    throw new Error(
                        `Unknown task handle: ${numeric}. Call task_manage(command="list") to list active tasks.`,
                    );
                }
                return { handle, taskId: handle.taskId };
            }
            const existing = this.#byTaskId.get(value);
            return existing === undefined
                ? { taskId: value }
                : { handle: existing, taskId: existing.taskId };
        }
        throw new Error(
            "Invalid task handle. Expected a positive integer handle or task ID string.",
        );
    }
}
