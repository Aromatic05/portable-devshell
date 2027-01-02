import type {
    ContextHandoff,
    ContextHandoffReason,
    Project,
    Session,
    StepItem,
    Thread,
    TurnOrigin,
} from "@portable-devshell/harness-contracts";

import type { Store } from "../../base/Store.js";
import type { ProviderDomain } from "../provider/ProviderDomain.js";

export interface ContextContributorInput {
    readonly project: Project;
    readonly session: Session;
    readonly thread: Thread;
    readonly prompt: string;
    readonly origin?: TurnOrigin;
}

export interface ContextContribution {
    /** Era-fixed static system instruction (safe to cache at handle open). */
    readonly systemInstruction?: string;
    /** Per-turn dynamic context injected at the turn boundary to keep the Era prefix KV-cacheable. */
    readonly turnContext?: string;
    readonly handoffNote?: string;
    readonly skillAllowedTools?: readonly string[];
}

export interface ContextContributor {
    readonly name: string;
    contribute(
        input: ContextContributorInput,
    ): Promise<ContextContribution | undefined> | ContextContribution | undefined;
}

export interface ContextPolicyConfig {
    readonly autoCompactThresholdPct: number;
    readonly autoHandoffOnCacheExpiry: boolean;
    readonly handoffMinTokens: number;
    readonly defaultCacheTtlMinutes: number;
    readonly customInstructions?: string;
}

export const DEFAULT_CONTEXT_POLICY: ContextPolicyConfig = {
    autoCompactThresholdPct: 80,
    autoHandoffOnCacheExpiry: true,
    handoffMinTokens: 32_000,
    defaultCacheTtlMinutes: 60,
};

export interface BuildContextHandoffOptions {
    readonly store: Store;
    readonly providers?: Pick<ProviderDomain, "completeText">;
    readonly project: Project;
    readonly session: Session;
    readonly fromThread: Thread;
    readonly fromPath: string;
    readonly reason: ContextHandoffReason;
    readonly explicitFromSeq?: number;
    readonly handoffNotes?: readonly string[];
    readonly signal?: AbortSignal;
    readonly now?: string;
}

/**
 * Dual-track rule 1: auto-compact when context utilization meets or exceeds threshold.
 */
export function shouldAutoCompact(thread: Thread, policy: ContextPolicyConfig): boolean {
    const window = thread.context?.window;
    const tokens = thread.context?.inputTokens ?? 0;
    if (!window || window <= 0 || tokens <= 0) return false;
    return (tokens / window) * 100 >= policy.autoCompactThresholdPct;
}

/**
 * Dual-track rule 2: auto-handoff to a fresh Era when prompt cache expired above token floor.
 */
export function shouldAutoHandoffOnCacheExpiry(
    thread: Thread,
    policy: ContextPolicyConfig,
    nowMs = Date.now(),
): boolean {
    if (!policy.autoHandoffOnCacheExpiry) return false;
    const ctx = thread.context;
    if (!ctx?.cacheExpiresAt) return false;
    if (ctx.inputTokens < policy.handoffMinTokens) return false;
    const expiresMs = Date.parse(ctx.cacheExpiresAt);
    return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

/**
 * Finds the highest item `seq` strictly within finalized turns on `threadId`,
 * never including items from a `running`/`queued` turn or unclosed `running` tool calls.
 */
export function findLastFinalizedSeq(store: Store, threadId: string): number {
    const rows = store
        .stmt(
            `SELECT i.seq, i.kind, i.payload_json, t.state AS turn_state
             FROM items i
             LEFT JOIN turns t ON t.id = i.turn_id
             WHERE i.thread_id = ?
             ORDER BY i.seq ASC`,
        )
        .all(threadId) as {
        seq: number;
        kind: string;
        payload_json: string;
        turn_state: string | null;
    }[];

    let lastFinalizedSeq = 0;
    for (const row of rows) {
        if (row.turn_state === "running" || row.turn_state === "queued") {
            break;
        }
        if (row.kind === "tool_call") {
            const parsed = JSON.parse(row.payload_json) as { status?: string };
            if (parsed.status === "running") break;
        }
        lastFinalizedSeq = Number(row.seq);
    }
    return lastFinalizedSeq;
}

function listItemsUpToSeq(store: Store, threadId: string, maxSeq: number): StepItem[] {
    if (maxSeq <= 0) return [];
    const rows = store
        .stmt(
            `SELECT payload_json FROM items
             WHERE thread_id = ? AND seq <= ?
             ORDER BY seq ASC`,
        )
        .all(threadId, maxSeq) as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as StepItem);
}

function clipText(raw: string, maxChars: number): string {
    const cleaned = raw.trim();
    if (cleaned.length <= maxChars) return cleaned;
    return `${cleaned.slice(0, maxChars - 3)}...`;
}

/**
 * Builds a flat (non-nested!) engineering digest from finalized items up to `fromSeq`.
 * If a previous `compaction` or `handoff` checkpoint exists, starts from that checkpoint
 * so consecutive compactions/handoffs never double-nest prior transcripts (R10).
 */
export function buildTranscriptDigest(
    items: readonly StepItem[],
    fromPath: string,
    handoffNotes: readonly string[] = [],
): { readonly goal: string; readonly digest: string } {
    const firstUser = items.find((i) => i.kind === "user_message");
    const goal = firstUser ? clipText(firstUser.text, 400) : "";

    let startIndex = 0;
    let priorCheckpoint = "";
    for (let idx = items.length - 1; idx >= 0; idx--) {
        const item = items[idx]!;
        if (item.kind === "compaction") {
            startIndex = idx + 1;
            priorCheckpoint = item.summary.trim();
            break;
        }
        if (item.kind === "handoff") {
            startIndex = idx + 1;
            priorCheckpoint = item.handoff.summary.trim();
            break;
        }
    }

    const recentSlice = items.slice(startIndex).slice(-24);
    const lines: string[] = [];
    if (goal && !priorCheckpoint.includes(goal.slice(0, 80))) {
        lines.push(`## Original Goal\n${goal}`);
    }
    if (priorCheckpoint) {
        lines.push(`## Prior Summary\n${clipText(priorCheckpoint, 4_000)}`);
    }

    const turnsLines: string[] = [];
    for (const item of recentSlice) {
        switch (item.kind) {
            case "user_message":
                turnsLines.push(`- User: ${clipText(item.text, 400)}`);
                break;
            case "assistant_message":
                turnsLines.push(`- Assistant: ${clipText(item.text, 600)}`);
                break;
            case "tool_result": {
                const status = item.isError ? "ERROR" : "OK";
                turnsLines.push(
                    `- Tool ${item.toolName} (${status}): ${clipText(item.output ?? "", 240)}`,
                );
                break;
            }
            case "plan_update": {
                const plan = item.steps.map((s) => `[${s.status}] ${s.title}`).join("; ");
                if (plan) turnsLines.push(`- Plan: ${clipText(plan, 300)}`);
                break;
            }
            case "diff_summary": {
                const files = item.files
                    .map((f) => `${f.path} (+${f.additions}/-${f.deletions})`)
                    .join(", ");
                if (files) turnsLines.push(`- Diff: ${clipText(files, 300)}`);
                break;
            }
            case "error":
                turnsLines.push(`- Error: ${clipText(item.message, 240)}`);
                break;
            default:
                break;
        }
    }
    if (turnsLines.length > 0) {
        lines.push(`## Recent Activity\n${turnsLines.join("\n")}`);
    }
    const nonEmptyNotes = handoffNotes.map((n) => n.trim()).filter(Boolean);
    if (nonEmptyNotes.length > 0) {
        lines.push(`## Open Context & Notes\n${nonEmptyNotes.join("\n\n")}`);
    }
    lines.push(`## Source Transcript\nOn-demand lookup path: \`${fromPath}\``);

    return { goal, digest: lines.join("\n\n") };
}

/**
 * Generates an immutable `ContextHandoff` strictly anchored at a finalized Turn boundary.
 * Uses `TextGenService("handoff_summary")` when available and falls back to the structured
 * engineering digest (never a fake template that discards context, R10).
 */
export async function buildContextHandoff(
    options: BuildContextHandoffOptions,
): Promise<ContextHandoff> {
    const now = options.now ?? new Date().toISOString();
    const lastFinalized = findLastFinalizedSeq(options.store, options.fromThread.id);
    const fromSeq =
        options.explicitFromSeq !== undefined
            ? Math.max(0, Math.min(Math.trunc(options.explicitFromSeq), lastFinalized))
            : lastFinalized;

    const items = listItemsUpToSeq(options.store, options.fromThread.id, fromSeq);
    const { digest } = buildTranscriptDigest(items, options.fromPath, options.handoffNotes);

    let summary = digest;
    if (options.providers && items.length > 0) {
        try {
            const generated = await options.providers.completeText("handoff_summary", {
                prompt: [
                    `Reason: ${options.reason}`,
                    `Project: ${options.project.name} (${options.project.path})`,
                    `Source thread path: ${options.fromPath} (up to seq ${fromSeq})`,
                    "",
                    digest,
                ].join("\n"),
                ...(options.project.defaults?.textGenDriverInstanceId
                    ? { driverInstanceId: options.project.defaults.textGenDriverInstanceId }
                    : {}),
                ...(options.project.defaults?.textGenModel
                    ? { model: options.project.defaults.textGenModel }
                    : {}),
                ...(options.signal ? { signal: options.signal } : {}),
            });
            if (generated.trim().length > 0) {
                summary = `${generated.trim()}\n\nSource transcript: \`${options.fromPath}\` (seq <= ${fromSeq})`;
            }
        } catch {
            // Fall back to deterministic engineering digest when no TextGen provider is available
        }
    }

    return {
        reason: options.reason,
        fromSessionId: options.session.id,
        fromThreadId: options.fromThread.id,
        fromSeq,
        summary,
        createdAt: now,
    };
}
