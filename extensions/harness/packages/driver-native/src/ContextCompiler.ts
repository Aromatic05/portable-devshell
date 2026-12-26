import { readFileSync, statSync } from "node:fs";

import type {
    ApprovalProfile,
    AttachmentRecord,
    AttachmentRef,
    MemoryRecord,
    StepItem,
    ToolCallStepItem,
} from "@portable-devshell/harness-contracts";
import type { DriverToolDescriptor } from "@portable-devshell/harness-driver-core";

import type {
    CompiledContentPart,
    CompiledImagePart,
    CompiledMessage,
    CompiledReasoningBlock,
    CompiledToolCall,
} from "./ModelChannel.js";
import { DEFAULT_NATIVE_SYSTEM_PROMPT } from "./SystemPrompt.js";

export { DEFAULT_NATIVE_SYSTEM_PROMPT };

export const PLAN_MODE_SYSTEM_INSTRUCTION =
    "## Plan Mode (Read-Only)\nYou are in read-only planning mode (`plan`). Only read-only inspection tools are available. Do not modify files, execute shell commands, or mutate workspace state; focus on researching the codebase and producing a clear, actionable plan.";

export const DEFAULT_MAX_CHAR_BUDGET = 64_000;
export const DEFAULT_MAX_SUMMARY_CHARS = 4_000;
export const MAX_INLINE_MEMORY_CHARS = 1_800;
const MAX_MEMORY_EXCERPT_CHARS = 180;
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 16_384;
export const DEFAULT_CONTEXT_THRESHOLD_RATIO = 0.75;
export const ESTIMATED_IMAGE_CHARS = 4_800;

export interface AssistantStepReplayMetadata {
    readonly groupKey?: string;
    readonly thinkingBlocks?: readonly CompiledReasoningBlock[];
    readonly reasoningContent?: string;
    readonly toolCallItemId?: string;
}

export interface DynamicBudgetOptions {
    contextWindow?: number;
    tools?: readonly DriverToolDescriptor[];
    reserveOutputTokens?: number;
    thresholdRatio?: number;
}

export function computeDynamicCharBudget(options: DynamicBudgetOptions = {}): number {
    const contextWindow =
        options.contextWindow !== undefined && options.contextWindow > 0
            ? options.contextWindow
            : DEFAULT_CONTEXT_WINDOW_TOKENS;
    const requestedReserve = options.reserveOutputTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS;
    const reserveOutputTokens = Math.min(requestedReserve, Math.floor(contextWindow * 0.25));
    const thresholdRatio = options.thresholdRatio ?? DEFAULT_CONTEXT_THRESHOLD_RATIO;
    const toolSchemaChars =
        options.tools && options.tools.length > 0 ? JSON.stringify(options.tools).length : 0;
    const toolSchemaTokens = Math.ceil(toolSchemaChars / 4);
    const usableTokens = Math.max(
        4_000,
        Math.floor((contextWindow - reserveOutputTokens) * thresholdRatio) - toolSchemaTokens,
    );
    return usableTokens * 4;
}

export interface ContextCompilerOptions {
    systemPrompt?: string;
    projectInstructions?: string;
    approvalProfile?: ApprovalProfile;
    memorySnippets?: readonly MemoryRecord[];
    maxInlineMemoryChars?: number;
    compactionSummary?: string;
    maxCharBudget?: number;
    contextWindow?: number;
    tools?: readonly DriverToolDescriptor[];
    reserveOutputTokens?: number;
    maxSummaryChars?: number;
    maxStaleToolResultChars?: number;
    keepRecentItems?: number;
    currentInput?: string;
    currentTurnId?: string;
    attachments?: readonly (AttachmentRecord | AttachmentRef)[];
    steeringMessages?: readonly string[];
    stepMetadataByItemId?: ReadonlyMap<string, AssistantStepReplayMetadata>;
}

export interface CompiledContextResult {
    messages: CompiledMessage[];
    estimatedChars: number;
    compactedCount: number;
    prunedToolResultCount: number;
    compactionSummary?: string;
}

function truncateText(text: string, maxChars: number): string {
    if (maxChars <= 0) return "";
    if (text.length <= maxChars) return text;
    if (maxChars <= 3) return text.slice(0, maxChars);
    return `${text.slice(0, maxChars - 3)}...`;
}

function pruneToolOutputHeadTail(content: string, maxChars: number): string {
    if (content.length <= maxChars || maxChars < 80) {
        return content;
    }
    const headChars = Math.max(32, Math.floor(maxChars * 0.6));
    const tailChars = Math.max(20, Math.floor(maxChars * 0.25));
    const omitted = content.length - headChars - tailChars;
    if (omitted <= 32) {
        return content;
    }
    const marker = `\n\n... [pruned ${omitted} chars of older tool output] ...\n\n`;
    return `${content.slice(0, headChars)}${marker}${content.slice(content.length - tailChars)}`;
}

function estimateMessageChars(message: CompiledMessage): number {
    let chars = message.role.length + message.content.length + 8;
    if (message.contentParts) {
        for (const part of message.contentParts) {
            if (part.type === "image") {
                chars += ESTIMATED_IMAGE_CHARS;
            }
        }
    }
    if (message.thinkingBlocks) {
        for (const block of message.thinkingBlocks) {
            if (block.type === "thinking") {
                chars += block.thinking.length + (block.signature?.length ?? 0);
            } else {
                chars += 64;
            }
        }
    }
    if (message.reasoningContent) {
        chars += message.reasoningContent.length;
    }
    if (message.toolCallId) chars += message.toolCallId.length;
    if (message.toolCalls) {
        for (const call of message.toolCalls) {
            chars += call.id.length + call.name.length + JSON.stringify(call.arguments).length + 12;
        }
    }
    return chars;
}

function estimateMessagesChars(messages: readonly CompiledMessage[]): number {
    let total = 0;
    for (const message of messages) {
        total += estimateMessageChars(message);
    }
    return total;
}

function formatSystemMessage(
    systemPrompt: string,
    projectInstructions?: string,
    approvalProfile?: ApprovalProfile,
): CompiledMessage {
    const parts: string[] = [systemPrompt.trim()];
    const trimmedInstructions = projectInstructions?.trim();
    if (trimmedInstructions) {
        parts.push(`## Project Instructions\n${trimmedInstructions}`);
    }
    if (approvalProfile === "plan") {
        parts.push(PLAN_MODE_SYSTEM_INSTRUCTION);
    }
    return {
        role: "system",
        content: parts.join("\n\n"),
    };
}

function formatAttachmentReference(attachment: AttachmentRecord | AttachmentRef): string {
    const details: string[] = [];
    if (attachment.mimeType) {
        details.push(attachment.mimeType);
    }
    if (attachment.size !== undefined) {
        details.push(`${attachment.size} bytes`);
    }
    if (attachment.path) {
        details.push(`path=${attachment.path}`);
    } else if (attachment.url) {
        details.push(`url=${attachment.url}`);
    }
    return details.length > 0 ? `${attachment.name} (${details.join(", ")})` : attachment.name;
}

export function formatUserMessageWithAttachments(
    text: string,
    attachments?: readonly (AttachmentRecord | AttachmentRef)[],
): string {
    if (!attachments || attachments.length === 0) {
        return text;
    }
    const refs = attachments.map((attachment) => formatAttachmentReference(attachment)).join("; ");
    const line = `[Attachments: ${refs}]`;
    return text.length > 0 ? `${text}\n\n${line}` : line;
}

function formatMemoryMessage(
    memorySnippets: readonly MemoryRecord[],
    maxInlineMemoryChars = MAX_INLINE_MEMORY_CHARS,
): CompiledMessage | undefined {
    if (memorySnippets.length === 0) return undefined;
    // Sort deterministically by (scope, key, id) instead of updatedAt DESC to protect KV cache prefix.
    const sorted = [...memorySnippets].sort(
        (a, b) =>
            a.scope.localeCompare(b.scope) ||
            a.key.localeCompare(b.key) ||
            a.id.localeCompare(b.id),
    );
    const maxChars = Math.max(128, maxInlineMemoryChars);
    const header = "## Relevant Memory";
    const lines: string[] = [header];
    let currentLen = header.length;
    let omittedCount = 0;

    const buildFooter = (omitted: number): string =>
        `(+${omitted} more memories; use memory_search/memory_get via tool_search)`;

    for (let i = 0; i < sorted.length; i += 1) {
        const record = sorted[i];
        const normalizedContent = record.content.replace(/\s+/gu, " ").trim();
        const excerpt = truncateText(normalizedContent, MAX_MEMORY_EXCERPT_CHARS);
        const entry = excerpt
            ? `- [${record.scope}/${record.key}] ${record.title}: ${excerpt}`
            : `- [${record.scope}/${record.key}] ${record.title}`;

        const remainingAfterThis = sorted.length - i - 1;
        const footerReserve =
            remainingAfterThis > 0 ? 1 + buildFooter(remainingAfterThis).length : 0;

        if (currentLen + 1 + entry.length + footerReserve <= maxChars) {
            lines.push(entry);
            currentLen += 1 + entry.length;
            continue;
        }

        if (lines.length === 1) {
            const available = maxChars - currentLen - 1 - footerReserve;
            if (available >= 24) {
                const clipped = truncateText(entry, available);
                lines.push(clipped);
                currentLen += 1 + clipped.length;
                omittedCount = remainingAfterThis;
                break;
            }
        }

        omittedCount = sorted.length - i;
        break;
    }

    if (omittedCount > 0) {
        lines.push(buildFooter(omittedCount));
    }

    return {
        role: "system",
        content: lines.join("\n"),
    };
}

const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
const DATA_URL_BASE64_REGEX = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/u;

function extractImagePartFromAttachment(
    attachment: AttachmentRecord | AttachmentRef,
): CompiledImagePart | undefined {
    const mimeType = attachment.mimeType?.trim();
    const isImage = mimeType ? mimeType.toLowerCase().startsWith("image/") : false;

    if (attachment.previewDataUrl) {
        const match = DATA_URL_BASE64_REGEX.exec(attachment.previewDataUrl.trim());
        if (match?.[1] && match[2] && match[1].toLowerCase().startsWith("image/")) {
            const cleanBase64 = match[2].replace(/\s+/gu, "");
            return {
                type: "image",
                mimeType: match[1],
                dataUrl: `data:${match[1]};base64,${cleanBase64}`,
                base64Data: cleanBase64,
                name: attachment.name,
            };
        }
    }

    if (isImage && mimeType && attachment.path) {
        try {
            const fileStat = statSync(attachment.path);
            if (fileStat.isFile() && fileStat.size > 0 && fileStat.size <= MAX_INLINE_IMAGE_BYTES) {
                const buf = readFileSync(attachment.path);
                const base64Data = buf.toString("base64");
                return {
                    type: "image",
                    mimeType,
                    dataUrl: `data:${mimeType};base64,${base64Data}`,
                    base64Data,
                    name: attachment.name,
                };
            }
        } catch {
            // Gracefully fall back to text attachment reference.
        }
    }

    return undefined;
}

function buildUserCompiledMessage(
    text: string,
    attachments?: readonly (AttachmentRecord | AttachmentRef)[],
): CompiledMessage {
    const content = formatUserMessageWithAttachments(text, attachments);
    if (!attachments || attachments.length === 0) {
        return { role: "user", content };
    }

    const imageParts: CompiledImagePart[] = [];
    for (const attachment of attachments) {
        const imagePart = extractImagePartFromAttachment(attachment);
        if (imagePart) {
            imageParts.push(imagePart);
        }
    }

    if (imageParts.length === 0) {
        return { role: "user", content };
    }

    const contentParts: CompiledContentPart[] = [{ type: "text", text: content }, ...imageParts];
    return {
        role: "user",
        content,
        contentParts,
    };
}

interface CompiledHistoryGroup {
    readonly startIndex: number;
    readonly endIndex: number; // exclusive index in history
    messages: CompiledMessage[];
}

function buildToolResultMessage(item: ToolCallStepItem): CompiledMessage {
    const isError = item.status === "failed" || item.status === "cancelled" || Boolean(item.error);
    const content = isError
        ? `Error: ${item.error ?? "Tool execution failed"}`
        : (item.output ?? "");
    return {
        role: "tool",
        toolCallId: item.callId,
        content,
        ...(isError ? { isError: true } : {}),
    };
}

function groupHistoryIntoAtomicMessages(
    history: readonly StepItem[],
    options: {
        currentTurnUserIndex: number;
        overrideCurrentInput?: string;
        overrideAttachments?: readonly (AttachmentRecord | AttachmentRef)[];
        stepMetadataByItemId?: ReadonlyMap<string, AssistantStepReplayMetadata>;
    },
): CompiledHistoryGroup[] {
    const groups: CompiledHistoryGroup[] = [];
    const metaMap = options.stepMetadataByItemId;
    let i = 0;

    while (i < history.length) {
        const item = history[i];

        if (item.kind === "thinking") {
            const startIndex = i;
            const thinkingMeta = metaMap?.get(item.id);
            const thinkingBlocks: CompiledReasoningBlock[] = [
                ...(thinkingMeta?.thinkingBlocks ?? []),
            ];
            let reasoningContent = thinkingMeta?.reasoningContent;
            const thinkingGroupKey = thinkingMeta?.groupKey;

            // Check if the thinking item immediately precedes an assistant_message or tool_call in the same step
            let nextIdx = i + 1;
            while (nextIdx < history.length && history[nextIdx].kind === "thinking") {
                const nextMeta = metaMap?.get(history[nextIdx].id);
                if (
                    thinkingGroupKey &&
                    nextMeta?.groupKey &&
                    nextMeta.groupKey !== thinkingGroupKey
                ) {
                    break;
                }
                if (nextMeta?.thinkingBlocks) {
                    thinkingBlocks.push(...nextMeta.thinkingBlocks);
                }
                if (nextMeta?.reasoningContent) {
                    reasoningContent = reasoningContent
                        ? `${reasoningContent}\n${nextMeta.reasoningContent}`
                        : nextMeta.reasoningContent;
                }
                nextIdx += 1;
            }

            const follower = history[nextIdx];
            const followerMeta = follower ? metaMap?.get(follower.id) : undefined;
            const sameStep =
                follower !== undefined &&
                (follower.kind === "assistant_message" || follower.kind === "tool_call") &&
                follower.turnId === item.turnId &&
                (!thinkingGroupKey ||
                    !followerMeta?.groupKey ||
                    followerMeta.groupKey === thinkingGroupKey);

            if (!sameStep) {
                // Standalone thinking item without following assistant/tool_call produces no message.
                groups.push({ startIndex, endIndex: nextIdx, messages: [] });
                i = nextIdx;
                continue;
            }

            // Merge thinking metadata with the following assistant step (assistant_message + parallel tool_calls)
            let assistantText = "";
            let stepGroupKey = thinkingGroupKey ?? followerMeta?.groupKey;
            if (follower.kind === "assistant_message") {
                assistantText = follower.text;
                if (followerMeta?.thinkingBlocks) {
                    thinkingBlocks.push(...followerMeta.thinkingBlocks);
                }
                if (followerMeta?.reasoningContent) {
                    reasoningContent = reasoningContent
                        ? `${reasoningContent}\n${followerMeta.reasoningContent}`
                        : followerMeta.reasoningContent;
                }
                nextIdx += 1;
            }

            const toolItems: ToolCallStepItem[] = [];
            while (nextIdx < history.length) {
                const candidate = history[nextIdx];
                if (candidate.kind !== "tool_call" || candidate.turnId !== item.turnId) {
                    break;
                }
                const candMeta = metaMap?.get(candidate.id);
                if (stepGroupKey && candMeta?.groupKey && candMeta.groupKey !== stepGroupKey) {
                    break;
                }
                if (!stepGroupKey && candMeta?.groupKey) {
                    stepGroupKey = candMeta.groupKey;
                }
                toolItems.push(candidate);
                nextIdx += 1;
            }

            const messages: CompiledMessage[] = [];
            const toolCalls: CompiledToolCall[] = toolItems.map((tc) => {
                const tcMeta = metaMap?.get(tc.id);
                const wireName = tc.toolName.startsWith("tool_call -> ")
                    ? "tool_call"
                    : tc.toolName;
                return {
                    id: tc.callId,
                    ...(tcMeta?.toolCallItemId ? { itemId: tcMeta.toolCallItemId } : {}),
                    name: wireName,
                    arguments: tc.input,
                };
            });

            if (
                assistantText.length > 0 ||
                toolCalls.length > 0 ||
                thinkingBlocks.length > 0 ||
                reasoningContent !== undefined
            ) {
                messages.push({
                    role: "assistant",
                    content: assistantText,
                    ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
                    ...(reasoningContent !== undefined ? { reasoningContent } : {}),
                    ...(toolCalls.length > 0 ? { toolCalls } : {}),
                });
                for (const tc of toolItems) {
                    messages.push(buildToolResultMessage(tc));
                }
            }

            groups.push({ startIndex, endIndex: nextIdx, messages });
            i = nextIdx;
            continue;
        }

        if (item.kind === "assistant_message" || item.kind === "tool_call") {
            const startIndex = i;
            const firstMeta = metaMap?.get(item.id);
            const thinkingBlocks: CompiledReasoningBlock[] = [...(firstMeta?.thinkingBlocks ?? [])];
            let reasoningContent = firstMeta?.reasoningContent;
            let stepGroupKey = firstMeta?.groupKey;
            let assistantText = "";
            const toolItems: ToolCallStepItem[] = [];

            let nextIdx = i;
            if (item.kind === "assistant_message") {
                assistantText = item.text;
                nextIdx += 1;
            }

            while (nextIdx < history.length) {
                const candidate = history[nextIdx];
                if (candidate.kind !== "tool_call" || candidate.turnId !== item.turnId) {
                    break;
                }
                const candMeta = metaMap?.get(candidate.id);
                if (stepGroupKey && candMeta?.groupKey && candMeta.groupKey !== stepGroupKey) {
                    break;
                }
                if (!stepGroupKey && candMeta?.groupKey) {
                    stepGroupKey = candMeta.groupKey;
                }
                if (nextIdx !== i) {
                    if (candMeta?.thinkingBlocks) {
                        thinkingBlocks.push(...candMeta.thinkingBlocks);
                    }
                    if (candMeta?.reasoningContent && !reasoningContent) {
                        reasoningContent = candMeta.reasoningContent;
                    }
                }
                toolItems.push(candidate);
                nextIdx += 1;
            }

            const messages: CompiledMessage[] = [];
            const toolCalls: CompiledToolCall[] = toolItems.map((tc) => {
                const tcMeta = metaMap?.get(tc.id);
                const wireName = tc.toolName.startsWith("tool_call -> ")
                    ? "tool_call"
                    : tc.toolName;
                return {
                    id: tc.callId,
                    ...(tcMeta?.toolCallItemId ? { itemId: tcMeta.toolCallItemId } : {}),
                    name: wireName,
                    arguments: tc.input,
                };
            });

            if (
                assistantText.length > 0 ||
                toolCalls.length > 0 ||
                thinkingBlocks.length > 0 ||
                reasoningContent !== undefined
            ) {
                messages.push({
                    role: "assistant",
                    content: assistantText,
                    ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
                    ...(reasoningContent !== undefined ? { reasoningContent } : {}),
                    ...(toolCalls.length > 0 ? { toolCalls } : {}),
                });
                for (const tc of toolItems) {
                    messages.push(buildToolResultMessage(tc));
                }
            }

            groups.push({ startIndex, endIndex: nextIdx, messages });
            i = nextIdx;
            continue;
        }

        if (item.kind === "user_message") {
            const text =
                i === options.currentTurnUserIndex &&
                options.overrideCurrentInput !== undefined &&
                options.overrideCurrentInput.length > 0
                    ? options.overrideCurrentInput
                    : item.text;
            const attachments =
                i === options.currentTurnUserIndex &&
                (!item.attachments || item.attachments.length === 0) &&
                options.overrideAttachments &&
                options.overrideAttachments.length > 0
                    ? options.overrideAttachments
                    : item.attachments;
            groups.push({
                startIndex: i,
                endIndex: i + 1,
                messages: [buildUserCompiledMessage(text, attachments)],
            });
            i += 1;
            continue;
        }

        if (item.kind === "diff_summary") {
            const fileLines = item.files.map(
                (file) => `- ${file.path} (+${file.additions}/-${file.deletions})`,
            );
            const checkpoint = item.checkpointRef ? ` (checkpoint: ${item.checkpointRef})` : "";
            groups.push({
                startIndex: i,
                endIndex: i + 1,
                messages: [
                    {
                        role: "user",
                        content: `[Diff Summary${checkpoint}]\n${fileLines.join("\n")}`,
                    },
                ],
            });
            i += 1;
            continue;
        }

        if (item.kind === "agent_event") {
            groups.push({
                startIndex: i,
                endIndex: i + 1,
                messages: [
                    {
                        role: "user",
                        content: `[Agent Event ${item.eventKind} ${item.targetPath}] ${item.summary}`,
                    },
                ],
            });
            i += 1;
            continue;
        }

        if (item.kind === "approval") {
            groups.push({
                startIndex: i,
                endIndex: i + 1,
                messages: [
                    {
                        role: "user",
                        content: `[Approval ${item.status}${item.decision ? `:${item.decision}` : ""}] ${item.toolName}: ${item.summary}`,
                    },
                ],
            });
            i += 1;
            continue;
        }

        // system_notice
        groups.push({
            startIndex: i,
            endIndex: i + 1,
            messages: [
                {
                    role: "user",
                    content: `[Notice:${item.level}] ${item.text}`,
                },
            ],
        });
        i += 1;
    }

    return groups;
}

export function summarizeForCompaction(
    items: readonly StepItem[],
    maxSummaryChars = DEFAULT_MAX_SUMMARY_CHARS,
): string {
    if (items.length === 0 || maxSummaryChars <= 0) return "";

    const header = `[Compacted History Summary: ${items.length} earlier items]`;
    if (header.length >= maxSummaryChars) {
        return truncateText(header, maxSummaryChars);
    }

    const lines: string[] = [header];
    let currentLen = header.length;
    let omittedCount = 0;

    for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        let entry: string | undefined;
        switch (item.kind) {
            case "user_message":
                entry = `- User: ${truncateText(item.text.replace(/\s+/gu, " ").trim(), 160)}`;
                break;
            case "assistant_message":
                if (item.text.trim()) {
                    entry = `- Assistant: ${truncateText(item.text.replace(/\s+/gu, " ").trim(), 160)}`;
                }
                break;
            case "thinking":
                break;
            case "tool_call": {
                const detail =
                    item.error !== undefined
                        ? `error=${truncateText(item.error.replace(/\s+/gu, " ").trim(), 100)}`
                        : item.output !== undefined
                          ? `output=${truncateText(item.output.replace(/\s+/gu, " ").trim(), 100)}`
                          : "no output";
                entry = `- Tool ${item.toolName} (${item.status}): ${detail}`;
                break;
            }
            case "diff_summary": {
                const paths = item.files.map((file) => file.path).join(", ");
                entry = `- Diff (${item.files.length} files): ${truncateText(paths, 120)}`;
                break;
            }
            case "agent_event":
                entry = `- Agent ${item.targetPath} (${item.eventKind}): ${truncateText(item.summary, 120)}`;
                break;
            case "approval":
                entry = `- Approval ${item.toolName} (${item.status}): ${truncateText(item.summary, 100)}`;
                break;
            case "system_notice":
                entry = `- Notice (${item.level}): ${truncateText(item.text, 120)}`;
                break;
        }

        if (!entry) continue;

        const remainingItems = items.length - i;
        const footerReserve = remainingItems > 1 ? 36 : 0;
        const additionLen = 1 + entry.length;
        if (currentLen + additionLen + footerReserve > maxSummaryChars) {
            omittedCount = items.length - i;
            break;
        }

        lines.push(entry);
        currentLen += additionLen;
    }

    if (omittedCount > 0) {
        const omittedLine = `- ... (${omittedCount} more items omitted)`;
        if (currentLen + 1 + omittedLine.length <= maxSummaryChars) {
            lines.push(omittedLine);
        }
    }

    return truncateText(lines.join("\n"), maxSummaryChars);
}

function findLatestTurnUserIndex(
    history: readonly StepItem[],
    currentTurnId: string | undefined,
): number {
    if (!currentTurnId) return -1;
    for (let i = history.length - 1; i >= 0; i -= 1) {
        const item = history[i];
        if (item.kind === "user_message" && item.turnId === currentTurnId) {
            return i;
        }
    }
    return -1;
}

export function compileContext(
    history: readonly StepItem[],
    options: ContextCompilerOptions = {},
): CompiledContextResult {
    const systemPrompt = options.systemPrompt ?? DEFAULT_NATIVE_SYSTEM_PROMPT;
    const maxCharBudget =
        options.maxCharBudget ??
        computeDynamicCharBudget({
            contextWindow: options.contextWindow,
            tools: options.tools,
            reserveOutputTokens: options.reserveOutputTokens,
        });
    const maxSummaryChars =
        options.maxSummaryChars ??
        Math.min(DEFAULT_MAX_SUMMARY_CHARS, Math.max(256, Math.floor(maxCharBudget * 0.4)));

    // [1. System & instructions] — immutable stable prefix slot 1
    const prefixMessages: CompiledMessage[] = [
        formatSystemMessage(systemPrompt, options.projectInstructions, options.approvalProfile),
    ];

    // [2. Memory snippets (deterministically sorted by key)] — immutable stable prefix slot 2
    const memoryMessage = options.memorySnippets
        ? formatMemoryMessage(options.memorySnippets, options.maxInlineMemoryChars)
        : undefined;
    if (memoryMessage) {
        prefixMessages.push(memoryMessage);
    }

    const currentTurnUserIndex = findLatestTurnUserIndex(history, options.currentTurnId);
    const tailMessages: CompiledMessage[] = [];
    const hasOptionAttachments =
        options.attachments !== undefined && options.attachments.length > 0;

    if (
        currentTurnUserIndex === -1 &&
        ((options.currentInput !== undefined && options.currentInput.length > 0) ||
            hasOptionAttachments)
    ) {
        tailMessages.push(
            buildUserCompiledMessage(options.currentInput ?? "", options.attachments),
        );
    }

    if (options.steeringMessages) {
        for (const steer of options.steeringMessages) {
            const trimmed = steer.trim();
            if (trimmed.length > 0) {
                tailMessages.push({
                    role: "user",
                    content: trimmed,
                });
            }
        }
    }

    const groups = groupHistoryIntoAtomicMessages(history, {
        currentTurnUserIndex,
        overrideCurrentInput: options.currentInput,
        overrideAttachments: options.attachments,
        stepMetadataByItemId: options.stepMetadataByItemId,
    });

    const existingSummary = options.compactionSummary?.trim();
    const fixedChars = estimateMessagesChars(prefixMessages) + estimateMessagesChars(tailMessages);
    const existingSummaryChars = existingSummary
        ? estimateMessageChars({ role: "user", content: existingSummary })
        : 0;

    let groupChars = groups.map((group) => estimateMessagesChars(group.messages));
    let allHistoryChars = groupChars.reduce((acc, value) => acc + value, 0);
    let prunedToolResultCount = 0;

    // Stage 1: Pre-compaction tool-result pruning for oversized stale tool outputs
    // while keeping recent turns completely verbatim.
    if (fixedChars + existingSummaryChars + allHistoryChars > maxCharBudget && groups.length > 1) {
        const keepVerbatimGroups = Math.min(
            groups.length,
            Math.max(2, options.keepRecentItems ?? 2),
        );
        const pruneBoundary = Math.max(0, groups.length - keepVerbatimGroups);
        const staleToolMaxChars =
            options.maxStaleToolResultChars ??
            Math.min(1_600, Math.max(240, Math.floor(maxCharBudget * 0.15)));

        for (let gIdx = 0; gIdx < pruneBoundary; gIdx += 1) {
            const group = groups[gIdx];
            let modified = false;
            const nextMessages = group.messages.map((msg) => {
                if (msg.role === "tool" && msg.content.length > staleToolMaxChars) {
                    const pruned = pruneToolOutputHeadTail(msg.content, staleToolMaxChars);
                    if (pruned.length < msg.content.length) {
                        modified = true;
                        prunedToolResultCount += 1;
                        return { ...msg, content: pruned };
                    }
                }
                return msg;
            });
            if (modified) {
                group.messages = nextMessages;
            }
        }

        if (prunedToolResultCount > 0) {
            groupChars = groups.map((group) => estimateMessagesChars(group.messages));
            allHistoryChars = groupChars.reduce((acc, value) => acc + value, 0);
        }
    }

    // Stage 2: Evict & summarize older groups only if still over budget after pruning.
    let splitGroupIndex = 0;
    let combinedSummary = existingSummary || undefined;

    if (fixedChars + existingSummaryChars + allHistoryChars > maxCharBudget && groups.length > 0) {
        const minKeepItems = Math.min(history.length, Math.max(0, options.keepRecentItems ?? 2));
        let recentChars = 0;
        let keptFromGroup = groups.length;

        const tentativeSummaryReserve = Math.min(maxSummaryChars, Math.floor(maxCharBudget * 0.25));
        const availableForRecent = Math.max(
            0,
            maxCharBudget - fixedChars - existingSummaryChars - tentativeSummaryReserve,
        );

        for (let gIdx = groups.length - 1; gIdx >= 0; gIdx -= 1) {
            const groupSize = groupChars[gIdx];
            const keptItemCount =
                keptFromGroup < groups.length
                    ? history.length - groups[keptFromGroup].startIndex
                    : 0;
            if (keptItemCount < minKeepItems) {
                recentChars += groupSize;
                keptFromGroup = gIdx;
                continue;
            }
            if (recentChars + groupSize > availableForRecent) {
                break;
            }
            recentChars += groupSize;
            keptFromGroup = gIdx;
        }

        if (keptFromGroup === 0 && groups.length > 1 && history.length > minKeepItems) {
            keptFromGroup = 1;
        }

        splitGroupIndex = keptFromGroup;

        // Ensure post-compaction messages never start with "assistant" or "tool" role.
        if (splitGroupIndex > 0) {
            const firstRoleAt = (index: number): CompiledMessage["role"] | undefined => {
                for (let g = index; g < groups.length; g += 1) {
                    const msgs = groups[g].messages;
                    if (msgs.length > 0) return msgs[0].role;
                }
                return undefined;
            };

            const initialRole = firstRoleAt(splitGroupIndex);
            if (initialRole === "assistant" || initialRole === "tool") {
                let forwardIndex = splitGroupIndex;
                while (forwardIndex < groups.length) {
                    const nextRole = firstRoleAt(forwardIndex);
                    if (
                        nextRole === undefined ||
                        (nextRole !== "assistant" && nextRole !== "tool")
                    ) {
                        break;
                    }
                    forwardIndex += 1;
                }

                if (forwardIndex < groups.length) {
                    splitGroupIndex = forwardIndex;
                } else {
                    let backwardIndex = splitGroupIndex - 1;
                    while (backwardIndex > 0) {
                        const msgs = groups[backwardIndex].messages;
                        if (msgs.length > 0 && msgs[0].role === "user") {
                            break;
                        }
                        backwardIndex -= 1;
                    }
                    const backwardRole = firstRoleAt(backwardIndex);
                    if (backwardIndex > 0 && backwardRole === "user" && tailMessages.length === 0) {
                        splitGroupIndex = backwardIndex;
                    } else {
                        splitGroupIndex = forwardIndex;
                    }
                }
            }
        }

        if (splitGroupIndex > 0) {
            const splitItemIndex =
                splitGroupIndex < groups.length
                    ? groups[splitGroupIndex].startIndex
                    : history.length;
            const olderItems = history.slice(0, splitItemIndex);
            const generatedSummary = summarizeForCompaction(olderItems, maxSummaryChars);
            combinedSummary = existingSummary
                ? truncateText(`${existingSummary}\n\n${generatedSummary}`, maxSummaryChars)
                : generatedSummary;
        }
    }

    const compiled: CompiledMessage[] = [...prefixMessages];

    // Place compaction summary at the start of conversation messages (NOT in system!)
    // so the system + tools KV cache prefix stays 100% immutable across steps and compactions.
    if (combinedSummary) {
        compiled.push({
            role: "user",
            content: combinedSummary,
        });
    }

    for (let gIdx = splitGroupIndex; gIdx < groups.length; gIdx += 1) {
        compiled.push(...groups[gIdx].messages);
    }

    compiled.push(...tailMessages);

    const compactedCount =
        splitGroupIndex === 0
            ? 0
            : splitGroupIndex < groups.length
              ? groups[splitGroupIndex].startIndex
              : history.length;

    return {
        messages: compiled,
        estimatedChars: estimateMessagesChars(compiled),
        compactedCount,
        prunedToolResultCount,
        ...(combinedSummary ? { compactionSummary: combinedSummary } : {}),
    };
}
