import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import * as E from "../ModelErrors.js";

export const ASK_USER_TOOL_NAME = "ask_user";
const strProp = (description?: string) => ({
    type: "string",
    ...Core.compactObj({ description }),
});
export const ASK_USER_TOOL_DESCRIPTOR: Core.DriverToolDescriptor = {
    name: ASK_USER_TOOL_NAME,
    description: "Ask the user a clarifying question (optionally with structured choices).",
    inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
            prompt: strProp(),
            header: strProp(),
            options: {
                type: "array",
                items: {
                    type: "object",
                    additionalProperties: false,
                    properties: { id: strProp(), label: strProp(), description: strProp() },
                    required: ["id", "label"],
                },
            },
            multiSelect: { type: "boolean" },
            allowFreeText: { type: "boolean" },
        },
        required: ["prompt"],
    },
    source: "builtin",
};
export async function runAskUser(
    argsInput: C.JsonValue,
    ctx: Core.DriverTurnContext,
    signal: AbortSignal,
) {
    if (!ctx.requestUserInput)
        return { errorText: "Interactive user input is not available in this session." };
    const args = Core.isRecord(argsInput) ? argsInput : {};
    const prompt = Core.pickString(args, "prompt", "question");
    if (!prompt) return { errorText: 'Tool "ask_user" requires a non-empty "prompt".' };
    const { options, idToLabel } = Core.normalizeElicitationOptions(args.options, {
        idFallbackToLabel: false,
    });
    try {
        const res = await ctx.requestUserInput({
            prompt,
            source: "driver",
            ...Core.compactObj({
                header: Core.asOptionalString(args.header),
                options: options.length ? options : undefined,
                multiSelect: Core.asBoolean(args.multiSelect),
                allowFreeText: Core.asBoolean(args.allowFreeText),
            }),
        });
        if (signal.aborted) return { aborted: true };
        if (res.cancelled)
            return { output: "User cancelled the question without providing an answer." };
        const sel = res.selectedOptionIds?.length
            ? `Selected options: ${res.selectedOptionIds.map((id) => (idToLabel.get(id) ? `${id} (${idToLabel.get(id)})` : id)).join(", ")}`
            : "";
        const ans = res.answer?.trim() ? (sel ? `Answer: ${res.answer}` : res.answer) : "";
        return {
            output: [sel, ans].filter(Boolean).join("\n") || "User submitted an empty response.",
        };
    } catch (err: unknown) {
        return signal.aborted || E.isAbortError(err)
            ? { aborted: true }
            : { errorText: Core.formatErrorMessage(err) };
    }
}
