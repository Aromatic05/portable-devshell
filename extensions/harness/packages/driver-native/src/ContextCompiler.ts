import type { MemoryRecord, StepItem } from "@portable-devshell/harness-contracts";

import type { CompiledMessage } from "./ModelChannel.js";

export const DEFAULT_NATIVE_SYSTEM_PROMPT =
    "You are a concise, accurate software engineering assistant running inside Portable DevShell Harness.";

export const DEFAULT_MAX_CHAR_BUDGET = 64_000;

export interface ContextCompilerOptions {
    systemPrompt?: string;
    projectInstructions?: string;
    memorySnippets?: readonly MemoryRecord[];
    compactionSummary?: string;
    maxCharBudget?: number;
    keepRecentItems?: number;
    currentInput?: string;
    currentTurnId?: string;
    steeringMessages?: readonly string[];
}

export interface CompiledContextResult {
    messages: CompiledMessage[];
    estimatedChars: number;
    compactedCount: number;
    compactionSummary?: string;
}

function truncateText(text: string, maxChars: number): string {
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

function formatSystemMessage(systemPrompt: string, projectInstructions?: string): CompiledMessage {
    const trimmedInstructions = projectInstructions?.trim();
    const content = trimmedInstructions
        ? `${systemPrompt.trim()}\n\n## Project Instructions\n${trimmedInstructions}`
        : systemPrompt.trim();
    return {
        role: "system",
        content,
    };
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

function convertStepItemToMessages(item: StepItem): CompiledMessage[] {
    switch (item.kind) {
        case "user_message":
            return [{ role: "user", content: item.text }];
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

export function summarizeForCompaction(items: readonly StepItem[]): string {
    if (items.length === 0) return "";

    const lines: string[] = [`[Compacted History Summary: ${items.length} earlier items]`];

    for (const item of items) {
        switch (item.kind) {
            case "user_message":
                lines.push(`- User: ${truncateText(item.text.replace(/\s+/gu, " ").trim(), 160)}`);
                break;
            case "assistant_message":
                if (item.text.trim()) {
                    lines.push(
                        `- Assistant: ${truncateText(item.text.replace(/\s+/gu, " ").trim(), 160)}`,
                    );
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
                lines.push(`- Tool ${item.toolName} (${item.status}): ${detail}`);
                break;
            }
            case "diff_summary": {
                const paths = item.files.map((file) => file.path).join(", ");
                lines.push(`- Diff (${item.files.length} files): ${truncateText(paths, 120)}`);
                break;
            }
            case "agent_event":
                lines.push(
                    `- Agent ${item.targetPath} (${item.eventKind}): ${truncateText(item.summary, 120)}`,
                );
                break;
            case "approval":
                lines.push(
                    `- Approval ${item.toolName} (${item.status}): ${truncateText(item.summary, 100)}`,
                );
                break;
            case "system_notice":
                lines.push(`- Notice (${item.level}): ${truncateText(item.text, 120)}`);
                break;
        }
    }

    return lines.join("\n");
}

function shouldAppendCurrentInput(
    history: readonly StepItem[],
    currentInput: string | undefined,
    currentTurnId: string | undefined,
): boolean {
    if (!currentInput || currentInput.length === 0) return false;
    if (!currentTurnId) return true;
    const last = history[history.length - 1];
    if (
        last &&
        last.kind === "user_message" &&
        last.turnId === currentTurnId &&
        last.text === currentInput
    ) {
        return false;
    }
    return true;
}

export function compileContext(
    history: readonly StepItem[],
    options: ContextCompilerOptions = {},
): CompiledContextResult {
    const systemPrompt = options.systemPrompt ?? DEFAULT_NATIVE_SYSTEM_PROMPT;
    const maxCharBudget = options.maxCharBudget ?? DEFAULT_MAX_CHAR_BUDGET;

    // [1. System & instructions] — stable prefix slot 1
    const prefixMessages: CompiledMessage[] = [
        formatSystemMessage(systemPrompt, options.projectInstructions),
    ];

    // [2. Memory snippets] — stable prefix slot 2
    const memoryMessage = options.memorySnippets
        ? formatMemoryMessage(options.memorySnippets)
        : undefined;
    if (memoryMessage) {
        prefixMessages.push(memoryMessage);
    }

    const tailMessages: CompiledMessage[] = [];
    if (shouldAppendCurrentInput(history, options.currentInput, options.currentTurnId)) {
        tailMessages.push({
            role: "user",
            content: options.currentInput!,
        });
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

    const itemMessageGroups = history.map((item) => convertStepItemToMessages(item));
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
        // Reserve budget for the compaction summary + at least the newest items that fit.
        let recentChars = 0;
        let keptFrom = history.length;

        // First try to keep as many recent items as fit while leaving room for a compaction summary.
        const tentativeSummaryReserve = Math.min(2_000, Math.floor(maxCharBudget * 0.25));
        const availableForRecent = Math.max(
            0,
            maxCharBudget - fixedChars - existingSummaryChars - tentativeSummaryReserve,
        );

        for (let idx = history.length - 1; idx >= 0; idx -= 1) {
            const groupSize = itemGroupChars[idx];
            if (recentChars + groupSize > availableForRecent && history.length - keptFrom >= 1) {
                break;
            }
            if (recentChars + groupSize > availableForRecent && keptFrom === history.length) {
                // Even a single newest item exceeds budget; still keep it if minKeep >= 1.
                if (minKeep >= 1) {
                    recentChars += groupSize;
                    keptFrom = idx;
                }
                break;
            }
            recentChars += groupSize;
            keptFrom = idx;
        }

        // Ensure at least one item gets compacted when over budget and history has items.
        if (keptFrom === 0 && history.length > 1) {
            keptFrom = 1;
        }

        splitIndex = keptFrom;
        if (splitIndex > 0) {
            const olderItems = history.slice(0, splitIndex);
            const generatedSummary = summarizeForCompaction(olderItems);
            combinedSummary = existingSummary
                ? `${existingSummary}\n\n${generatedSummary}`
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
