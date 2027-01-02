import {
    truncateOutputHeadTail,
    type DriverToolDescriptor,
} from "@portable-devshell/harness-driver-core";

import type { NativeMessage } from "./Types.js";

const DEFAULT_CONTEXT_WINDOW = 128_000;
const MIN_CONTEXT_WINDOW = 8_192;
const SAFETY_UTILIZATION_RATIO = 0.92;
const EVICTION_HYSTERESIS_RATIO = 0.78;
const MAX_OUTPUT_RESERVE_TOKENS = 8_192;
const OUTPUT_RESERVE_RATIO = 0.15;
const IMAGE_PART_TOKEN_ESTIMATE = 1_600;
const MESSAGE_OVERHEAD_TOKENS = 6;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

export interface BudgetFitInput {
    readonly systemMessage?: NativeMessage;
    readonly messages: readonly NativeMessage[];
    readonly tools: readonly DriverToolDescriptor[];
    readonly contextWindow?: number;
    readonly activeTurnStartIndex: number;
    /** Ephemeral per-turn context injected onto the active turn's user message copy without mutating history. */
    readonly turnContext?: string;
}

export interface BudgetFitResult {
    readonly messages: readonly NativeMessage[];
    readonly estimatedTokens: number;
    readonly budgetTokens: number;
    readonly evictedCount: number;
    readonly clippedToolCount: number;
    readonly overBudget: boolean;
}

function estimateTextTokens(text: string): number {
    if (!text) return 0;
    const cjkMatches = text.match(CJK_RE);
    const cjkCount = cjkMatches ? cjkMatches.length : 0;
    const nonCjkCount = Math.max(0, text.length - cjkCount);
    return Math.ceil(cjkCount / 1.5 + nonCjkCount / 4);
}

function estimateMessageTokens(msg: NativeMessage): number {
    let tokens = MESSAGE_OVERHEAD_TOKENS;
    if (msg.contentParts && msg.contentParts.length > 0) {
        for (const part of msg.contentParts) {
            if (part.type === "text") {
                tokens += estimateTextTokens(part.text);
            } else {
                tokens += IMAGE_PART_TOKEN_ESTIMATE;
            }
        }
    } else {
        tokens += estimateTextTokens(msg.content);
    }
    if (msg.reasoningContent) {
        tokens += estimateTextTokens(msg.reasoningContent);
    }
    if (msg.thinkingBlocks) {
        for (const block of msg.thinkingBlocks) {
            if (block.type === "thinking") {
                tokens += estimateTextTokens(block.thinking);
            } else {
                tokens += Math.ceil(block.data.length / 4);
            }
        }
    }
    if (msg.toolCalls) {
        for (const call of msg.toolCalls) {
            tokens += 8 + estimateTextTokens(call.name);
            try {
                tokens += estimateTextTokens(JSON.stringify(call.arguments));
            } catch {
                tokens += 64;
            }
        }
    }
    return tokens;
}

function estimateToolsTokens(tools: readonly DriverToolDescriptor[]): number {
    if (tools.length === 0) return 0;
    let total = 0;
    for (const tool of tools) {
        total += 16 + estimateTextTokens(tool.name) + estimateTextTokens(tool.description);
        try {
            total += estimateTextTokens(JSON.stringify(tool.inputSchema));
        } catch {
            total += 64;
        }
    }
    return total;
}

/**
 * Head/tail clip oversized single tool output before committing it to NativeContext
 * so a single verbose tool result cannot immediately saturate the context window.
 */
export function clipToolOutputForContext(output: string, contextWindow?: number): string {
    const win = Math.max(MIN_CONTEXT_WINDOW, contextWindow ?? DEFAULT_CONTEXT_WINDOW);
    const maxChars = Math.max(4_000, Math.min(24_000, Math.floor(win * 0.25 * 3)));
    if (output.length <= maxChars) return output;
    return truncateOutputHeadTail(output, maxChars).text;
}

interface AtomicUnit {
    readonly start: number;
    readonly end: number; // exclusive
    readonly tokens: number;
}

/**
 * Partition historical messages [0, boundary) into atomic eviction units so that
 * an assistant message with toolCalls is ALWAYS grouped with its subsequent tool results.
 */
function buildHistoricalUnits(messages: readonly NativeMessage[], boundary: number): AtomicUnit[] {
    const units: AtomicUnit[] = [];
    let i = 0;
    while (i < boundary) {
        const start = i;
        let end = i + 1;
        const msg = messages[i];
        if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
            while (end < boundary && messages[end].role === "tool") {
                end += 1;
            }
        } else if (msg.role === "user") {
            while (end < boundary && messages[end].role === "tool") {
                end += 1;
            }
        }
        let tokens = 0;
        for (let k = start; k < end; k++) {
            tokens += estimateMessageTokens(messages[k]);
        }
        units.push({ start, end, tokens });
        i = end;
    }
    return units;
}

/**
 * Enforce a full pre-flight request budget covering:
 * system instructions + tool schemas + historical messages + active turn (prompt, attachments, tool calls/results) + output reserve.
 *
 * Guarantees:
 * - Zero mutation when already within budget (preserves KV-Cache byte-for-byte).
 * - Never splits assistant(toolCalls) / tool(toolCallId) pairs.
 * - Never evicts any message from the active incomplete turn (index >= activeTurnStartIndex).
 */
export function fitMessagesToBudget(input: BudgetFitInput): BudgetFitResult {
    const win = Math.max(MIN_CONTEXT_WINDOW, input.contextWindow ?? DEFAULT_CONTEXT_WINDOW);
    const outputReserve = Math.min(
        MAX_OUTPUT_RESERVE_TOKENS,
        Math.floor(win * OUTPUT_RESERVE_RATIO),
    );
    const budgetTokens = Math.max(
        2_048,
        Math.floor(win * SAFETY_UTILIZATION_RATIO) - outputReserve,
    );

    const fixedTokens =
        (input.systemMessage ? estimateMessageTokens(input.systemMessage) : 0) +
        estimateToolsTokens(input.tools);

    const boundary = Math.max(0, Math.min(input.activeTurnStartIndex, input.messages.length));
    const units = buildHistoricalUnits(input.messages, boundary);
    const rawActive = input.messages.slice(boundary);
    const turnCtx = input.turnContext?.trim();
    const activeMessages: NativeMessage[] = rawActive.map((m, idx) => {
        if (idx !== 0 || !turnCtx || m.role !== "user") return m;
        const nextContent = `${turnCtx}\n\n${m.content}`;
        if (m.contentParts && m.contentParts.length > 0) {
            return {
                ...m,
                content: nextContent,
                contentParts: [{ type: "text" as const, text: turnCtx }, ...m.contentParts],
            };
        }
        return { ...m, content: nextContent };
    });

    let historyTokens = units.reduce((sum, u) => sum + u.tokens, 0);
    const activeTokens = activeMessages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
    let totalTokens = fixedTokens + historyTokens + activeTokens;

    if (totalTokens <= budgetTokens) {
        const compiled = input.systemMessage
            ? [input.systemMessage, ...input.messages.slice(0, boundary), ...activeMessages]
            : [...input.messages.slice(0, boundary), ...activeMessages];
        return {
            messages: compiled,
            estimatedTokens: totalTokens,
            budgetTokens,
            evictedCount: 0,
            clippedToolCount: 0,
            overBudget: false,
        };
    }

    // Phase 1: Evict oldest complete historical units down to hysteresis watermark,
    // advancing past any leading non-user units so the compiled conversation starts with a user turn.
    const targetAfterEviction = Math.floor(budgetTokens * EVICTION_HYSTERESIS_RATIO);
    let dropUnits = 0;
    while (
        dropUnits < units.length &&
        (totalTokens > targetAfterEviction ||
            input.messages[units[dropUnits]!.start]!.role !== "user")
    ) {
        historyTokens -= units[dropUnits]!.tokens;
        totalTokens = fixedTokens + historyTokens + activeTokens;
        dropUnits += 1;
    }

    const keptHistoryStart = dropUnits < units.length ? units[dropUnits]!.start : boundary;
    const evictedCount = keptHistoryStart;
    const workingMessages: NativeMessage[] = [
        ...input.messages.slice(keptHistoryStart, boundary),
        ...activeMessages,
    ];

    // Phase 2: If active turn alone still exceeds budget, clip older tool outputs in the compiled copy
    const clippedToolIndices = new Set<number>();
    if (totalTokens > budgetTokens) {
        for (const secondaryCap of [2_000, 800, 400]) {
            for (let i = 0; i < workingMessages.length && totalTokens > budgetTokens; i++) {
                const msg = workingMessages[i]!;
                if (msg.role === "tool" && msg.content.length > secondaryCap) {
                    const before = estimateMessageTokens(msg);
                    const clipped = truncateOutputHeadTail(msg.content, secondaryCap).text;
                    const nextMsg: NativeMessage = { ...msg, content: clipped };
                    const after = estimateMessageTokens(nextMsg);
                    workingMessages[i] = nextMsg;
                    totalTokens -= Math.max(0, before - after);
                    clippedToolIndices.add(i);
                }
            }
        }
    }
    const clippedToolCount = clippedToolIndices.size;

    const compiled = input.systemMessage
        ? [input.systemMessage, ...workingMessages]
        : workingMessages;

    return {
        messages: compiled,
        estimatedTokens: totalTokens,
        budgetTokens,
        evictedCount,
        clippedToolCount,
        overBudget: totalTokens > budgetTokens,
    };
}
