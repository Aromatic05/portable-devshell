import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import * as E from "../ModelErrors.js";
import type { ModelChannel } from "../channel/Types.js";
import { serializeTranscript, summarizeForCompaction } from "../context/ContextCompiler.js";
import { defaultModelForInstance, resolveApiKey } from "./ModelCatalog.js";

const COMPACTION_PROMPT = `You are a context summarization assistant. Do NOT answer the user's request or call tools.
Summarize the conversation transcript into a concise, high-signal checkpoint so a coding agent can resume seamlessly without losing critical facts.
CRITICAL: Preserve verbatim ALL requirements and constraints from EVERY user turn (including Turn 1 constraints — never drop early constraints!), exact function/symbol/export names, exact error codes/constants/literals, forbidden patterns/prohibitions, and exact file paths.
Always preserve:
1. ## User Goal & Constraints (verbatim requirements, preferences, hard rules, forbidden patterns, exact error codes, and exact function/symbol/export names from ALL user turns)
2. ## Active Plan & Progress (what is completed vs remaining)
3. ## Files Read & Modified (exact paths and key symbols/exports)
4. ## Key Decisions & Facts (architecture, test commands, findings, exact literals/constants)
5. ## Unresolved Errors & Next Steps (exact error messages, error codes, or blockers)`;

export interface CompactConversationOptions {
    history: readonly C.StepItem[];
    model?: string;
    threadId?: string;
    previousSummary?: string;
    customInstructions?: string;
    maxSummaryChars?: number;
    signal?: AbortSignal;
}

export interface CompactConversationResult {
    summary: string;
    compactedItemCount: number;
    usedLlm: boolean;
    tokenUsage?: C.TokenUsage;
}

const PATCH_FILE_OP_RE = /^\*\*\*\s+(?:(?:Update|Add|Delete|Rewrite)\s+File|Move\s+to):\s*(.+)$/gmu;

function extractPatchPaths(raw: unknown, out: Set<string>): void {
    if (typeof raw === "string") {
        for (const m of raw.matchAll(PATCH_FILE_OP_RE)) {
            if (m[1]?.trim()) out.add(m[1].trim());
        }
        return;
    }
    if (Array.isArray(raw)) {
        raw.forEach((entry) => extractPatchPaths(entry, out));
        return;
    }
    if (Core.isRecord(raw)) {
        for (const key of ["path", "filePath", "file_path", "moveTo", "move_to"] as const) {
            const p = Core.asOptionalString(raw[key]);
            if (p) out.add(p);
        }
    }
}

export function formatFileOpsAppendix(history: readonly C.StepItem[]): string {
    const read = new Set<string>();
    const mod = new Set<string>();
    for (const it of history) {
        if (it.kind === "tool_call" && it.status === "completed" && Core.isRecord(it.input)) {
            const path = Core.pickString(it.input, "path", "filePath", "file_path");
            if (it.toolName === "ds_file_read") {
                if (path) read.add(path);
                if (Array.isArray(it.input.files)) {
                    for (const f of it.input.files) {
                        const fp =
                            typeof f === "string"
                                ? f.trim()
                                : Core.isRecord(f)
                                  ? Core.pickString(f, "path", "filePath", "file_path")
                                  : undefined;
                        if (fp) read.add(fp);
                    }
                }
            } else if (it.toolName === "ds_file_edit") {
                if (path) mod.add(path);
                extractPatchPaths(it.input.patch, mod);
                extractPatchPaths(it.input.changes, mod);
            }
        } else if (it.kind === "diff_summary") it.files.forEach((f) => f.path && mod.add(f.path));
    }
    const blocks = [
        read.size && `<files_read>\n${[...read].sort().join("\n")}\n</files_read>`,
        mod.size && `<files_modified>\n${[...mod].sort().join("\n")}\n</files_modified>`,
    ].filter(Boolean);
    return blocks.length ? `\n\n${blocks.join("\n\n")}` : "";
}

export function truncateLargestToolResults(history: C.StepItem[], startIdx: number): number {
    const candidates: Array<{ idx: number; len: number; field: "output" | "error" }> = [];
    for (let i = startIdx; i < history.length; i += 1) {
        const item = history[i];
        if (item.kind !== "tool_call") continue;
        const outLen = item.output?.length ?? 0;
        const errLen = item.error?.length ?? 0;
        if (outLen > 512) candidates.push({ idx: i, len: outLen, field: "output" });
        else if (errLen > 512) candidates.push({ idx: i, len: errLen, field: "error" });
    }
    if (!candidates.length) return 0;
    candidates.sort((a, b) => b.len - a.len);
    let truncatedCount = 0;
    for (let c = 0; c < candidates.length; c += 1) {
        const { idx, len, field } = candidates[c]!;
        if (c > 0 && len <= 4_000) break;
        const item = history[idx];
        if (item.kind !== "tool_call") continue;
        const raw = item[field] ?? "";
        const target = Math.max(512, Math.min(2_048, Math.floor(raw.length * 0.25)));
        if (raw.length <= target + 80) continue;
        const head = Math.floor(target * 0.65);
        const tail = target - head;
        const omitted = raw.length - head - tail;
        history[idx] = {
            ...item,
            [field]: `${raw.slice(0, head)}\n\n... [truncated ${omitted} chars due to context overflow] ...\n\n${raw.slice(raw.length - tail)}`,
        };
        truncatedCount += 1;
    }
    return truncatedCount;
}

export async function runCompaction(
    instance: C.DriverInstanceConfig,
    opts: CompactConversationOptions,
    deps: {
        hasChannelFactory: boolean;
        env: Readonly<Record<string, string | undefined>>;
        resolveChannel: (inst: C.DriverInstanceConfig) => ModelChannel;
    },
): Promise<CompactConversationResult> {
    const maxChars = opts.maxSummaryChars ?? 8_000;
    const fileOps = formatFileOpsAppendix(opts.history);
    const prev = opts.previousSummary?.trim();
    const fallback = (): CompactConversationResult => ({
        summary:
            `${prev ? `${prev}\n\n` : ""}${summarizeForCompaction(opts.history, maxChars)}${fileOps}`.trim(),
        compactedItemCount: opts.history.length,
        usedLlm: false,
    });
    if (!opts.history.length) return { summary: prev ?? "", compactedItemCount: 0, usedLlm: false };
    const proto = instance.apiProtocol ?? "openai-responses";
    if (
        !deps.hasChannelFactory &&
        (proto === "mock" || (!resolveApiKey(instance, deps.env) && !instance.apiBaseUrl))
    )
        return fallback();

    const content = [
        prev && `## Previous Checkpoint\n${prev}`,
        `## Conversation Transcript to Compact\n${serializeTranscript(opts.history)}`,
        opts.customInstructions?.trim() && `## Additional Focus\n${opts.customInstructions.trim()}`,
        "Produce the updated structured checkpoint now.",
    ]
        .filter(Boolean)
        .join("\n\n");
    const signal = opts.signal ?? new AbortController().signal;
    let text = "";
    let usage: C.TokenUsage | undefined;
    try {
        for await (const c of deps.resolveChannel(instance).stream({
            model: opts.model ?? defaultModelForInstance(instance),
            messages: [
                { role: "system", content: COMPACTION_PROMPT },
                { role: "user", content },
            ],
            tools: [],
            reasoningEffort: "none",
            maxTokens: 2_048,
            ...Core.compactObj({ threadId: opts.threadId }),
            signal,
        })) {
            if (c.type === "text_delta") text += c.delta;
            else if (c.type === "usage")
                usage = {
                    inputTokens: c.inputTokens,
                    outputTokens: c.outputTokens,
                    ...Core.compactObj({ cachedTokens: c.cachedTokens }),
                };
        }
    } catch (err: unknown) {
        if (signal.aborted || E.isAbortError(err)) throw err;
        return fallback();
    }
    const cleaned = text.trim();
    if (!cleaned) return fallback();
    const hdr = cleaned.startsWith("[Compacted History Summary")
        ? cleaned
        : `[Compacted History Summary: ${opts.history.length} earlier items]\n${cleaned}`;
    const final =
        fileOps && !hdr.includes("<files_modified>") && !hdr.includes("<files_read>")
            ? `${hdr}${fileOps}`
            : hdr;
    return {
        summary: final.slice(0, Math.max(maxChars, 2_048)),
        compactedItemCount: opts.history.length,
        usedLlm: true,
        ...Core.compactObj({ tokenUsage: usage }),
    };
}
