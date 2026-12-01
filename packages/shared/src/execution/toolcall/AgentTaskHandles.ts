import type { JsonValue } from "../../types/Json.js";

export interface AgentTaskHandle {
    readonly id: number;
    readonly instance?: string;
    readonly taskId: string;
    cursor?: string;
}

export interface ResolvedAgentTaskReference {
    readonly handle?: AgentTaskHandle;
    readonly instance?: string;
    readonly taskId: string;
}

const POSITIVE_INTEGER_TEXT = /^[1-9]\d*$/u;

/**
 * Per-session harness registry mapping short numeric task handles (`1`, `2`, ...)
 * to `(instance, taskId)` pairs and tracking each task's latest default
 * output cursor so models do not have to echo UUIDs or opaque base64 cursors
 * during routine polling, and cross-instance tasks never collide or misroute.
 */
export class AgentTaskHandleRegistry {
    readonly #byId = new Map<number, AgentTaskHandle>();
    readonly #byKey = new Map<string, AgentTaskHandle>();
    #nextId = 1;

    register(
        taskId: string,
        cursor?: string,
        updateCursor = true,
        instance?: string,
    ): AgentTaskHandle {
        const normalizedInstance = normalizeInstance(instance);
        const key = taskHandleKey(taskId, normalizedInstance);
        const existing = this.#byKey.get(key);
        if (existing !== undefined) {
            if (updateCursor && cursor !== undefined) {
                existing.cursor = cursor;
            }
            return existing;
        }
        const handle: AgentTaskHandle = {
            id: this.#nextId++,
            ...(normalizedInstance === undefined
                ? {}
                : { instance: normalizedInstance }),
            taskId,
            ...(cursor === undefined ? {} : { cursor }),
        };
        this.#byId.set(handle.id, handle);
        this.#byKey.set(key, handle);
        return handle;
    }

    getById(id: number): AgentTaskHandle | undefined {
        return this.#byId.get(id);
    }

    getByTaskId(taskId: string, instance?: string): AgentTaskHandle | undefined {
        return this.#byKey.get(taskHandleKey(taskId, normalizeInstance(instance)));
    }

    updateCursor(
        taskId: string,
        cursor: string,
        instance?: string,
    ): AgentTaskHandle {
        return this.register(taskId, cursor, true, instance);
    }

    list(): readonly AgentTaskHandle[] {
        return [...this.#byId.values()];
    }

    clear(): void {
        this.#byId.clear();
        this.#byKey.clear();
        this.#nextId = 1;
    }

    /**
     * Resolve a model-provided task reference:
     * - positive safe integer (`1`) or positive numeric string (`"1"`) -> registered handle
     *   (validates against `requestedInstance` when supplied; returns handle's `instance` for auto-routing)
     * - any other non-empty string (`"process-..."`) -> registered handle if known, else raw pass-through
     */
    resolveReference(
        value: JsonValue,
        requestedInstance?: string,
    ): ResolvedAgentTaskReference {
        const normalizedRequested = normalizeInstance(requestedInstance);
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
            assertHandleInstanceMatch(handle, normalizedRequested);
            return {
                handle,
                ...(handle.instance === undefined
                    ? {}
                    : { instance: handle.instance }),
                taskId: handle.taskId,
            };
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
                assertHandleInstanceMatch(handle, normalizedRequested);
                return {
                    handle,
                    ...(handle.instance === undefined
                        ? {}
                        : { instance: handle.instance }),
                    taskId: handle.taskId,
                };
            }
            const existing = this.#byKey.get(
                taskHandleKey(value, normalizedRequested),
            );
            if (existing !== undefined) {
                return {
                    handle: existing,
                    ...(existing.instance === undefined
                        ? {}
                        : { instance: existing.instance }),
                    taskId: existing.taskId,
                };
            }
            return {
                ...(normalizedRequested === undefined
                    ? {}
                    : { instance: normalizedRequested }),
                taskId: value,
            };
        }
        throw new Error(
            "Invalid task handle. Expected a positive integer handle or task ID string.",
        );
    }
}

function normalizeInstance(instance?: string): string | undefined {
    if (typeof instance !== "string") return undefined;
    const trimmed = instance.trim();
    return trimmed.length === 0 ? undefined : trimmed;
}

function taskHandleKey(taskId: string, instance?: string): string {
    return `${instance ?? ""}\0${taskId}`;
}

function assertHandleInstanceMatch(
    handle: AgentTaskHandle,
    requestedInstance: string | undefined,
): void {
    if (requestedInstance === undefined) return;
    if (handle.instance === undefined) {
        throw new Error(
            `Task handle ${handle.id} belongs to the primary instance, not "${requestedInstance}".`,
        );
    }
    if (handle.instance !== requestedInstance) {
        throw new Error(
            `Task handle ${handle.id} belongs to instance "${handle.instance}", not "${requestedInstance}".`,
        );
    }
}
