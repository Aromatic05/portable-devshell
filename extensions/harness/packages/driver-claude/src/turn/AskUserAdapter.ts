import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import type {
    ClaudeAssistantToolUse,
    ClaudeControlRequestEvent,
    ClaudeUserImageBlock,
} from "../protocol/StreamJson.js";

export const ASK_CANCELLED_MSG = "User cancelled interactive question.";

export async function prepareUserPayload(
    inputText: string,
    attachments?: readonly C.AttachmentRecord[],
): Promise<{ text: string; images: ClaudeUserImageBlock[] }> {
    if (!attachments?.length) return { text: inputText, images: [] };
    const { images: loaded, refs } = await Core.loadAttachmentBlocks(attachments);
    const images = loaded.map((img) => ({ mediaType: img.mimeType, data: img.base64Data }));
    const refLine = `[Attachments: ${refs.join("; ")}]`;
    return { text: inputText ? `${inputText}\n\n${refLine}` : refLine, images };
}

export function appendSegment(existing: string, segment: string, isNew: boolean): string {
    if (!segment || !isNew || !existing || existing.endsWith("\n\n") || segment.startsWith("\n\n"))
        return existing + segment;
    return existing.endsWith("\n") || segment.startsWith("\n")
        ? `${existing}\n${segment}`
        : `${existing}\n\n${segment}`;
}

export function formatClaudeToolStart(
    block: ClaudeAssistantToolUse,
    mcpBridge?: Core.DriverMcpInjection,
): { toolName: string; source: C.ToolCallSource; input: C.JsonValue } {
    if (block.name !== "Agent" && block.name !== "Task") {
        const isBridge = Boolean(
            mcpBridge && block.name.startsWith(`mcp__${mcpBridge.serverName}__`),
        );
        return {
            toolName: block.name,
            source: isBridge ? "bridge" : block.name.startsWith("mcp__") ? "mcp" : "builtin",
            input: block.input,
        };
    }
    const obj = Core.isRecord(block.input) ? block.input : {};
    const sub = Core.pickString(obj, "subagent_type", "subagentType");
    const prompt = Core.asOptionalString(obj.prompt)?.replace(/\s+/gu, " ");
    const truncated =
        prompt && (prompt.length <= 140 ? prompt : `${prompt.slice(0, 139).trimEnd()}…`);
    const description = Core.asOptionalString(obj.description) ?? truncated;
    const summary =
        [sub ? `[${sub}]` : "", description ?? ""].filter(Boolean).join(" ") || block.name;
    return {
        toolName: sub ? `${block.name} (${sub})` : block.name,
        source: "builtin",
        input: Core.toJsonValue({
            ...obj,
            ...Core.compactObj({ subagent_type: sub, description }),
            summary,
        }),
    };
}

export async function runAskUserQuestions(
    parsed: ClaudeControlRequestEvent,
    askUserInput: NonNullable<Core.DriverTurnContext["requestUserInput"]>,
    isInactive: () => boolean,
    reply: (decision: C.ApprovalDecision, input?: C.JsonValue, denyMsg?: string) => void,
): Promise<void> {
    const obj = Core.isRecord(parsed.input) ? parsed.input : {};
    const rawArr: unknown[] = Array.isArray(obj.questions) ? obj.questions : [];
    const validArr = rawArr.filter(
        (q): q is Record<string, unknown> =>
            Core.isRecord(q) && Boolean(Core.asOptionalString(q.question)),
    );
    const answers: Record<string, string> = {};

    for (const raw of validArr.length ? validArr : [obj]) {
        if (isInactive()) return;
        const prompt = Core.asOptionalString(raw.question) ?? parsed.summary;
        const { options, idToLabel } = Core.normalizeElicitationOptions(raw.options, {
            dedupeWithIndex: true,
        });
        const resp = await askUserInput({
            prompt,
            source: "driver",
            allowFreeText: true,
            ...Core.compactObj({
                header: Core.asOptionalString(raw.header),
                options: options.length ? options : undefined,
                multiSelect: Core.asBoolean(raw.multiSelect) ?? Core.asBoolean(raw.multi_select),
            }),
        }).catch((): Core.DriverUserInputResponse => ({ cancelled: true }));
        if (resp.cancelled) {
            if (!isInactive()) reply("deny", parsed.input, ASK_CANCELLED_MSG);
            return;
        }
        const { selectedLabels: labels, freeText: free } = Core.formatSelectedUserInput(
            resp,
            idToLabel,
        );
        const joined = labels.join(", ");
        answers[prompt] = !labels.length
            ? free
            : !free || free === joined || labels.includes(free)
              ? joined
              : `${joined}; ${free}`;
    }
    if (!isInactive()) reply("approve", Core.toJsonValue({ ...obj, answers }));
}
