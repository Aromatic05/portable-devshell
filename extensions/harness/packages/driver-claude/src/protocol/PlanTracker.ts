import type { ThreadPlanStep } from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import type { ClaudeAssistantToolUse } from "./StreamJson.js";

const readIdField = (obj: unknown, keys: readonly string[]): string | undefined => {
    if (!Core.isRecord(obj)) return undefined;
    for (const k of keys) {
        const v =
            Core.asOptionalString(obj[k]) ??
            (Core.asNumber(obj[k]) !== undefined ? String(obj[k]) : undefined);
        if (v) return v;
    }
    return undefined;
};

export class ClaudePlanTracker {
    private steps: ThreadPlanStep[] = [];
    private nextSeq = 1;
    private readonly pendingCreates = new Map<string, string>();

    private syncSeq(id: string): void {
        const n = Number.parseInt(id.replace(/^#/u, ""), 10);
        if (Number.isFinite(n) && n >= this.nextSeq) this.nextSeq = n + 1;
    }

    private pickDetail(
        inp: Record<string, unknown>,
        title?: string,
        status?: ThreadPlanStep["status"],
    ): string | undefined {
        const [desc, active] = [
            Core.asOptionalString(inp.description),
            Core.asOptionalString(inp.activeForm),
        ];
        return (
            Core.asOptionalString(inp.detail) ??
            (desc && desc !== title ? desc : undefined) ??
            (status === "in_progress" && active && active !== title ? active : undefined)
        );
    }

    private upsertStep(
        id: string,
        title: string,
        status: ThreadPlanStep["status"],
        detail?: string,
        idx = this.steps.findIndex((s) => s.id === id),
    ): void {
        const step: ThreadPlanStep = { id, title, status, ...Core.compactObj({ detail }) };
        if (idx >= 0) this.steps[idx] = step;
        else this.steps.push(step);
    }

    applyToolUse(block: ClaudeAssistantToolUse): ThreadPlanStep[] | undefined {
        const base = Core.normalizePlanToolBaseName(block.name);
        if (Core.isPlanUpdateToolName(base)) {
            const parsed = Core.parsePlanStepsFromPayload(block.input, { defaultIdPrefix: "" });
            if (parsed === undefined) return undefined;
            this.steps = parsed;
            this.steps.forEach((s) => this.syncSeq(s.id));
            return [...this.steps];
        }
        if (!Core.isRecord(block.input)) return undefined;
        const inp = block.input;

        if (base === "taskcreate" || base === "task_create") {
            const title = Core.pickString(inp, "subject", "title", "content", "description");
            if (!title) return undefined;
            const id = readIdField(inp, ["id", "taskId", "task_id"]) || String(this.nextSeq++);
            this.syncSeq(id);
            const status = Core.normalizePlanStatus(inp.status ?? "pending");
            this.upsertStep(id, title, status, this.pickDetail(inp, title, status));
            this.pendingCreates.set(block.id, id);
            return [...this.steps];
        }
        if (base !== "taskupdate" && base !== "task_update") return undefined;
        const rawId = readIdField(inp, ["taskId", "task_id", "id"]);
        if (!rawId) return undefined;
        const normId = rawId.replace(/^#/u, "");
        const idx = this.steps.findIndex(
            (s) => s.id === rawId || s.id.replace(/^#/u, "") === normId,
        );
        if (/^(deleted|delete|removed)$/iu.test(Core.asOptionalString(inp.status) ?? "")) {
            if (idx < 0) return undefined;
            this.steps.splice(idx, 1);
            return [...this.steps];
        }
        const prev = idx >= 0 ? this.steps[idx] : undefined;
        const title =
            Core.pickString(inp, "subject", "title", "content") || prev?.title || `Task ${normId}`;
        const status =
            inp.status !== undefined
                ? Core.normalizePlanStatus(inp.status)
                : (prev?.status ?? "pending");
        if (idx < 0) this.syncSeq(normId);
        this.upsertStep(
            prev?.id ?? normId,
            title,
            status,
            this.pickDetail(inp, title, status) ?? prev?.detail,
            idx,
        );
        return [...this.steps];
    }

    applyToolResult(
        toolUseId: string,
        content: string,
        isError: boolean,
    ): ThreadPlanStep[] | undefined {
        const createdId = this.pendingCreates.get(toolUseId);
        this.pendingCreates.delete(toolUseId);
        if (createdId === undefined || isError) return undefined;
        const trimmed = content.trim();
        let canonicalId: string | undefined;
        if (trimmed.startsWith("{")) {
            try {
                canonicalId = readIdField(JSON.parse(trimmed), ["id", "taskId", "task_id"]);
            } catch {
                /* regex fallback */
            }
        }
        canonicalId ??= /\bTask\s*#?([A-Za-z0-9_-]+)\b/iu.exec(trimmed)?.[1]?.trim() || undefined;
        const idx =
            canonicalId && canonicalId !== createdId
                ? this.steps.findIndex((s) => s.id === createdId)
                : -1;
        if (idx < 0 || !canonicalId) return undefined;
        this.steps[idx] = { ...this.steps[idx], id: canonicalId };
        this.syncSeq(canonicalId);
        return [...this.steps];
    }
}
