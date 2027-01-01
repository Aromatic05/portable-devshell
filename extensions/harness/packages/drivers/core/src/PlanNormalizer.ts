import type { PlanStep, PlanStepStatus } from "@portable-devshell/harness-contracts";

function normalizeStatus(raw: unknown): PlanStepStatus {
    const s = String(raw ?? "pending")
        .trim()
        .toLowerCase();
    if (s === "in_progress" || s === "in-progress" || s === "running" || s === "active") {
        return "in_progress";
    }
    if (s === "completed" || s === "done" || s === "finished" || s === "success") {
        return "completed";
    }
    if (s === "failed" || s === "error") return "failed";
    if (s === "cancelled" || s === "canceled" || s === "skipped") return "cancelled";
    return "pending";
}

export function normalizePlanSteps(raw: unknown): PlanStep[] {
    if (!Array.isArray(raw)) return [];
    const out: PlanStep[] = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== "object") continue;
        const obj = entry as Record<string, unknown>;
        const title = String(obj.title ?? obj.content ?? obj.step ?? obj.label ?? "").trim();
        if (!title) continue;
        out.push({
            ...(obj.id !== undefined ? { id: String(obj.id) } : {}),
            title,
            status: normalizeStatus(obj.status),
        });
    }
    return out;
}
