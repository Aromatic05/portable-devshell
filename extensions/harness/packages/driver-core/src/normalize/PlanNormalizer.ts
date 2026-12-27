import type { JsonValue, ThreadPlanStep } from "@portable-devshell/harness-contracts";

import { asOptionalString, asString, compactObj, isRecord, pickString } from "./JsonUtils.js";

export const PLAN_UPDATE_TOOL_NAMES: ReadonlySet<string> = new Set([
    "plan_update",
    "update_plan",
    "todo_write",
    "todowrite",
    "update_steps",
]);

const PLAN_STATUS_MAP: Record<string, ThreadPlanStep["status"]> = {
    done: "done",
    completed: "done",
    complete: "done",
    finished: "done",
    in_progress: "in_progress",
    inprogress: "in_progress",
    active: "in_progress",
    running: "in_progress",
    working: "in_progress",
    current: "in_progress",
    started: "in_progress",
    blocked: "blocked",
    failed: "blocked",
    error: "blocked",
    cancelled: "blocked",
    canceled: "blocked",
    skipped: "blocked",
};

export function normalizePlanToolBaseName(toolName: string): string {
    const trimmed = toolName.trim();
    const mcpMatch = /^mcp__.+?__(.+)$/u.exec(trimmed);
    const stripped = mcpMatch?.[1]
        ? mcpMatch[1]
        : trimmed.includes(".")
          ? trimmed.slice(trimmed.lastIndexOf(".") + 1)
          : trimmed;
    return stripped.toLowerCase();
}

export const isPlanUpdateToolName = (toolName: string): boolean =>
    PLAN_UPDATE_TOOL_NAMES.has(normalizePlanToolBaseName(toolName));

export function normalizePlanStatus(raw: unknown): ThreadPlanStep["status"] {
    if (raw === true) return "done";
    if (typeof raw !== "string") return "pending";
    const key = raw
        .trim()
        .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
        .toLowerCase()
        .replace(/[\s-]+/gu, "_");
    return PLAN_STATUS_MAP[key] ?? "pending";
}

export interface ParsePlanOptions {
    readonly defaultIdPrefix?: string;
}

export function parsePlanStepsFromPayload(
    input: unknown,
    options?: ParsePlanOptions,
): ThreadPlanStep[] | undefined {
    let rawList: unknown;
    let explanation: string | undefined;
    if (Array.isArray(input)) {
        rawList = input;
    } else if (isRecord(input)) {
        const container = isRecord(input.msg) ? input.msg : input;
        explanation = asOptionalString(container.explanation);
        rawList =
            container.plan ??
            container.steps ??
            container.todos ??
            container.entries ??
            container.items;
    }
    if (!Array.isArray(rawList)) return undefined;

    const idPrefix = options?.defaultIdPrefix ?? "step-";
    const steps: ThreadPlanStep[] = [];
    for (let i = 0; i < rawList.length; i += 1) {
        const entry = rawList[i];
        if (typeof entry === "string") {
            const title = entry.trim();
            if (title) steps.push({ id: `${idPrefix}${i + 1}`, title, status: "pending" });
            continue;
        }
        if (!isRecord(entry)) continue;
        const title = pickString(
            entry,
            "step",
            "title",
            "content",
            "subject",
            "text",
            "task",
            "description",
        );
        if (!title) continue;

        const rawId =
            asOptionalString(entry.id) ??
            (typeof entry.id === "number" && Number.isFinite(entry.id)
                ? String(entry.id)
                : undefined);
        const status = normalizePlanStatus(entry.status ?? entry.state ?? entry.completed);
        const description = asOptionalString(entry.description);
        const activeForm = asOptionalString(entry.activeForm);
        const detail =
            pickString(entry, "detail", "notes") ??
            (description && description !== title ? description : undefined) ??
            (status === "in_progress" && activeForm && activeForm !== title
                ? activeForm
                : undefined) ??
            (i === 0 && explanation && rawList.length === 1 ? explanation : undefined);

        steps.push({
            id: rawId || `${idPrefix}${i + 1}`,
            title,
            status,
            ...compactObj({ detail }),
        });
    }
    return steps;
}

export function parsePlanStepsFromToolInput(
    toolName: string,
    input: JsonValue,
    options?: ParsePlanOptions,
): ThreadPlanStep[] | undefined {
    let effectiveName = toolName;
    let effectiveInput: unknown = input;
    if (toolName === "tool_call" && isRecord(input)) {
        const proxied = asString(input.name)?.trim();
        if (!proxied) return undefined;
        effectiveName = proxied;
        effectiveInput = input.arguments ?? input.input ?? {};
    }
    return isPlanUpdateToolName(effectiveName)
        ? parsePlanStepsFromPayload(effectiveInput, options)
        : undefined;
}
