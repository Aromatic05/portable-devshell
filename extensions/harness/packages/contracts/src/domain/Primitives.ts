export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
    JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

export type DriverKind = "agy" | "opencode" | "pi" | "codex" | "claude" | "native";

export type ExecutionMode = "devshell-strict" | "local-hybrid" | "local-only";

export type ApprovalProfile = "auto" | "workspace-auto" | "plan" | "ask";

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type InteractMode = "followUp" | "steer";

export interface AttachmentRef {
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly size: number;
    readonly url?: string;
}

export type PlanStepStatus = "pending" | "in_progress" | "completed" | "failed" | "cancelled";

export interface PlanStep {
    readonly id?: string;
    readonly title: string;
    readonly status: PlanStepStatus;
}

export interface TurnTiming {
    readonly startupMs?: number;
    readonly ttftMs?: number;
    readonly generationMs?: number;
    readonly toolMs?: number;
    readonly totalMs?: number;
}

export interface TokenUsage {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedTokens?: number;
    readonly totalTokens?: number;
    readonly contextWindow?: number;
}

export function compactObject<T extends Record<string, unknown>>(value: T): Partial<T> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
        if (v !== undefined) out[k] = v;
    }
    return out as Partial<T>;
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) return true;
    if (typeof error === "string") return /\babort(?:ed)?\b/iu.test(error);
    if (typeof error !== "object" || error === null) return false;
    const candidate = error as { name?: unknown; code?: unknown; message?: unknown };
    return (
        candidate.name === "AbortError" ||
        candidate.code === "ABORT_ERR" ||
        (typeof candidate.message === "string" && /\babort(?:ed)?\b/iu.test(candidate.message))
    );
}
