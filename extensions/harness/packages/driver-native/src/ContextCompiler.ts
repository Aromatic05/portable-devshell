import { readFileSync, statSync } from "node:fs";

import type {
    ApprovalProfile,
    AttachmentRecord,
    AttachmentRef,
    MemoryRecord,
    StepItem,
} from "@portable-devshell/harness-contracts";

import type { CompiledContentPart, CompiledImagePart, CompiledMessage } from "./ModelChannel.js";

export const DEFAULT_NATIVE_SYSTEM_PROMPT =
    "You are a concise, accurate software engineering assistant running inside Portable DevShell Harness.";

export const PLAN_MODE_SYSTEM_INSTRUCTION =
    "## Plan Mode (Read-Only)\nYou are in read-only planning mode (`plan`). Only read-only inspection tools are available. Do not modify files, execute shell commands, or mutate workspace state; focus on researching the codebase and producing a clear, actionable plan.";

export const DEFAULT_MAX_CHAR_BUDGET = 64_000;
export const DEFAULT_MAX_SUMMARY_CHARS = 4_000;

export interface ContextCompilerOptions {
    systemPrompt?: string;
    projectInstructions?: string;
    approvalProfile?: ApprovalProfile;
    memorySnippets?: readonly MemoryRecord[];
    compactionSummary?: string;
    maxCharBudget?: number;
    maxSummaryChars?: number;
    keepRecentItems?: number;
    currentInput?: string;
    currentTurnId?: string;
    attachments?: readonly (AttachmentRecord | AttachmentRef)[];
    steeringMessages?: readonly string[];
}

export interface CompiledContextResult {
    messages: CompiledMessage[];
    estimatedChars: number;
    compactedCount: number;
    compactionSummary?: string;
}

function truncateText(text: string, maxChars: number): string {
    if (maxChars <= 0) return "";
    if (text.length <= maxChars) return text;
    if (maxChars <= 3) return text.slice(0, maxChars);
    return `${text.slice(0, maxChars - 3)}...`;
}

function estimateMessageChars(message: CompiledMessage): number {
    let chars = message.role.length + message.content.length + 8;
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

function formatMemoryMessage(memorySnippets: readonly MemoryRecord[]): CompiledMessage | undefined {
    if (memorySnippets.length === 0) return undefined;
    const sections = memorySnippets.map((record) => {
        const tagLine = record.tags.length > 0 ? ` [${record.tags.join(", ")}]` : "";
        return `### [${record.scope}/${record.key}] ${record.title}${tagLine}\n${record.content.trim()}`;
    });
    return {
        role: "system",
        content: `## Relevant Memory\n${sections.join("\n\n")}`,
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

function convertStepItemToMessages(item: StepItem): CompiledMessage[] {
    switch (item.kind) {
        case "user_message":
            return [buildUserCompiledMessage(item.text, item.attachments)];
        case "assistant_message":
            return item.text.length > 0 ? [{ role: "assistant", content: item.text }] : [];
        case "thinking":
            return [];
        case "tool_call": {
            const assistantCall: CompiledMessage = {
                role: "assistant",
                content: "",
                toolCalls: [
                    {
                        id: item.callId,
                        name: item.toolName,
                        arguments: item.input,
                    },
                ],
            };
            const toolContent =
                item.status === "failed" || item.error
                    ? `Error: ${item.error ?? "Tool execution failed"}`
                    : (item.output ?? "");
            const toolResult: CompiledMessage = {
                role: "tool",
                toolCallId: item.callId,
                content: toolContent,
            };
            return [assistantCall, toolResult];
        }
        case "diff_summary": {
            const fileLines = item.files.map(
                (file) => `- ${file.path} (+${file.additions}/-${file.deletions})`,
            );
            const checkpoint = item.checkpointRef ? ` (checkpoint: ${item.checkpointRef})` : "";
            return [
                {
                    role: "user",
                    content: `[Diff Summary${checkpoint}]\n${fileLines.join("\n")}`,
                },
            ];
        }
        case "agent_event":
            return [
                {
                    role: "user",
                    content: `[Agent Event ${item.eventKind} ${item.targetPath}] ${item.summary}`,
                },
            ];
        case "approval":
            return [
                {
                    role: "user",
                    content: `[Approval ${item.status}${item.decision ? `:${item.decision}` : ""}] ${item.toolName}: ${item.summary}`,
                },
            ];
        case "system_notice":
            return [
                {
                    role: "user",
                    content: `[Notice:${item.level}] ${item.text}`,
                },
            ];
    }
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

function shouldAppendCurrentInput(
    history: readonly StepItem[],
    currentInput: string | undefined,
    currentTurnId: string | undefined,
): boolean {
    if (!currentInput || currentInput.length === 0) return false;
    if (!currentTurnId) return true;
    for (let i = history.length - 1; i >= 0; i -= 1) {
        const item = history[i];
        if (item.kind === "user_message" && item.turnId === currentTurnId) {
            return item.text !== currentInput;
        }
    }
    return true;
}

export function compileContext(
    history: readonly StepItem[],
    options: ContextCompilerOptions = {},
): CompiledContextResult {
    const systemPrompt = options.systemPrompt ?? DEFAULT_NATIVE_SYSTEM_PROMPT;
    const maxCharBudget = options.maxCharBudget ?? DEFAULT_MAX_CHAR_BUDGET;
    const maxSummaryChars =
        options.maxSummaryChars ??
        Math.min(DEFAULT_MAX_SUMMARY_CHARS, Math.max(256, Math.floor(maxCharBudget * 0.4)));

    // [1. System & instructions] — stable prefix slot 1
    const prefixMessages: CompiledMessage[] = [
        formatSystemMessage(systemPrompt, options.projectInstructions, options.approvalProfile),
    ];

    // [2. Memory snippets] — stable prefix slot 2
    const memoryMessage = options.memorySnippets
        ? formatMemoryMessage(options.memorySnippets)
        : undefined;
    if (memoryMessage) {
        prefixMessages.push(memoryMessage);
    }

    const tailMessages: CompiledMessage[] = [];
    const hasOptionAttachments =
        options.attachments !== undefined && options.attachments.length > 0;
    const appendCurrentInput = shouldAppendCurrentInput(
        history,
        options.currentInput,
        options.currentTurnId,
    );
    if (appendCurrentInput) {
        tailMessages.push(buildUserCompiledMessage(options.currentInput!, options.attachments));
    } else if (hasOptionAttachments && !options.currentInput) {
        const hasTurnUserInHistory =
            options.currentTurnId !== undefined &&
            history.some(
                (item) => item.kind === "user_message" && item.turnId === options.currentTurnId,
            );
        if (!hasTurnUserInHistory) {
            tailMessages.push(buildUserCompiledMessage("", options.attachments));
        }
    }
    if (options.steeringMessages) {
        for (const steer of options.steeringMessages) {
            if (steer.trim().length > 0) {
                tailMessages.push({
                    role: "user",
                    content: `[User Steering Guidance]\n${steer.trim()}`,
                });
            }
        }
    }

    let currentTurnAttachIndex = -1;
    if (!appendCurrentInput && hasOptionAttachments && options.currentTurnId) {
        for (let i = history.length - 1; i >= 0; i -= 1) {
            const item = history[i];
            if (item.kind === "user_message" && item.turnId === options.currentTurnId) {
                if (!item.attachments || item.attachments.length === 0) {
                    currentTurnAttachIndex = i;
                }
                break;
            }
        }
    }

    const itemMessageGroups = history.map((item, idx) => {
        if (idx === currentTurnAttachIndex && item.kind === "user_message") {
            return [buildUserCompiledMessage(item.text, options.attachments)];
        }
        return convertStepItemToMessages(item);
    });
    const itemGroupChars = itemMessageGroups.map((group) => estimateMessagesChars(group));

    const existingSummary = options.compactionSummary?.trim();
    const fixedChars = estimateMessagesChars(prefixMessages) + estimateMessagesChars(tailMessages);
    const existingSummaryChars = existingSummary
        ? estimateMessageChars({ role: "system", content: existingSummary })
        : 0;
    const allHistoryChars = itemGroupChars.reduce((acc, value) => acc + value, 0);

    let splitIndex = 0;
    let combinedSummary = existingSummary || undefined;

    if (fixedChars + existingSummaryChars + allHistoryChars > maxCharBudget && history.length > 0) {
        const minKeep = Math.min(history.length, Math.max(0, options.keepRecentItems ?? 2));
        let recentChars = 0;
        let keptFrom = history.length;

        const tentativeSummaryReserve = Math.min(maxSummaryChars, Math.floor(maxCharBudget * 0.25));
        const availableForRecent = Math.max(
            0,
            maxCharBudget - fixedChars - existingSummaryChars - tentativeSummaryReserve,
        );

        for (let idx = history.length - 1; idx >= 0; idx -= 1) {
            const groupSize = itemGroupChars[idx];
            const keptCount = history.length - keptFrom;
            if (keptCount < minKeep) {
                recentChars += groupSize;
                keptFrom = idx;
                continue;
            }
            if (recentChars + groupSize > availableForRecent) {
                break;
            }
            recentChars += groupSize;
            keptFrom = idx;
        }

        // Ensure at least one item gets compacted when over budget and history exceeds minKeep.
        if (keptFrom === 0 && history.length > minKeep) {
            keptFrom = 1;
        }

        splitIndex = keptFrom;

        // Ensure post-compaction messages never start with "assistant" or "tool" role.
        if (splitIndex > 0) {
            const firstRoleAt = (index: number): CompiledMessage["role"] | undefined => {
                for (let i = index; i < itemMessageGroups.length; i += 1) {
                    const group = itemMessageGroups[i];
                    if (group.length > 0) return group[0].role;
                }
                return undefined;
            };

            const initialRole = firstRoleAt(splitIndex);
            if (initialRole === "assistant" || initialRole === "tool") {
                let forwardIndex = splitIndex;
                while (forwardIndex < itemMessageGroups.length) {
                    const nextRole = firstRoleAt(forwardIndex);
                    if (
                        nextRole === undefined ||
                        (nextRole !== "assistant" && nextRole !== "tool")
                    ) {
                        break;
                    }
                    forwardIndex += 1;
                }

                if (forwardIndex < itemMessageGroups.length) {
                    splitIndex = forwardIndex;
                } else {
                    let backwardIndex = splitIndex - 1;
                    while (backwardIndex > 0) {
                        const group = itemMessageGroups[backwardIndex];
                        if (group.length > 0 && group[0].role === "user") {
                            break;
                        }
                        backwardIndex -= 1;
                    }
                    const backwardRole = firstRoleAt(backwardIndex);
                    if (backwardIndex > 0 && backwardRole === "user" && tailMessages.length === 0) {
                        splitIndex = backwardIndex;
                    } else {
                        splitIndex = forwardIndex;
                    }
                }
            }
        }

        if (splitIndex > 0) {
            const olderItems = history.slice(0, splitIndex);
            const generatedSummary = summarizeForCompaction(olderItems, maxSummaryChars);
            combinedSummary = existingSummary
                ? truncateText(`${existingSummary}\n\n${generatedSummary}`, maxSummaryChars)
                : generatedSummary;
        }
    }

    const compiled: CompiledMessage[] = [...prefixMessages];

    // [3. Compaction summary] — stable prefix slot 3
    if (combinedSummary) {
        compiled.push({
            role: "system",
            content: combinedSummary,
        });
    }

    // [4. Recent verbatim turns & tool results]
    for (let idx = splitIndex; idx < itemMessageGroups.length; idx += 1) {
        compiled.push(...itemMessageGroups[idx]);
    }

    compiled.push(...tailMessages);

    return {
        messages: compiled,
        estimatedChars: estimateMessagesChars(compiled),
        compactedCount: splitIndex,
        ...(combinedSummary ? { compactionSummary: combinedSummary } : {}),
    };
}
