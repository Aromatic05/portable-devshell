import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
    extractToolResultPresentation,
    hasExplicitAgentTaskCursor,
    prepareAgentModelToolInput,
    projectAgentModelToolResult,
    type AgentModelToolDefinitionLike,
    type AgentTaskHandleRegistry,
    type JsonValue,
} from "@portable-devshell/shared";
import type { TSchema } from "typebox";

import {
    encodePiToolError,
    type PiToolErrorPayload,
} from "../protocol/Process.js";
import {
    renderPiToolCall,
    renderPiToolResult,
} from "../render/ToolRenderer.js";
import {
    PI_CODE_EVAL_DESCRIPTION,
    PI_CODE_EVAL_PARAMETERS,
    PI_CODE_EVAL_SAMPLING,
    PI_FILE_EDIT_DESCRIPTION,
    PI_FILE_EDIT_PARAMETERS,
    PI_FILE_EDIT_REMOTE_DESCRIPTION,
    PI_FILE_EDIT_REMOTE_SAMPLING,
    PI_FILE_EDIT_SAMPLING,
    extractFreeformFileEditInput,
    resolveFileEditFreeformMode,
} from "./FreeformTools.js";

export type PiToolLike = ToolDefinition<
    TSchema,
    JsonValue,
    Record<string, unknown>
>;

export interface ProjectedStructuredToolError {
    readonly content: Array<{ text: string; type: "text" }>;
    readonly details: JsonValue;
}

export interface PiToolInvocationSession {
    readonly capabilities?: {
        readonly codeMode?: boolean;
        readonly remoteManagement?: boolean;
        readonly taskHandles?: boolean;
    };
    readonly target: { readonly instance: string };
    callTool(
        toolName: string,
        input: JsonValue,
        operationId: string,
        signal?: AbortSignal,
        onProgress?: (progress: JsonValue) => void,
    ): Promise<JsonValue>;
}

export function projectPiToolResultText(
    toolName: string,
    value: JsonValue,
    options: {
        readonly callInstance?: string;
        readonly defaultInstance: string;
        readonly taskHandles?: AgentTaskHandleRegistry;
        readonly updateCursor: boolean;
    },
): string {
    return projectAgentModelToolResult(
        toolName,
        value,
        options.taskHandles === undefined
            ? undefined
            : {
                  defaultInstance: options.defaultInstance,
                  ...(options.callInstance === undefined
                      ? {}
                      : { instance: options.callInstance }),
                  taskHandles: options.taskHandles,
                  updateCursor: options.updateCursor,
              },
    );
}

export function createPiToolDefinition(
    definition: AgentModelToolDefinitionLike,
    session: PiToolInvocationSession,
    structuredToolErrors: Map<string, ProjectedStructuredToolError>,
    taskHandles?: AgentTaskHandleRegistry,
): PiToolLike {
    const codeEval = definition.name === "code_eval";
    const dynamicCodeGrammar = codeEval
        ? readDynamicCodeLarkGrammar(definition._meta)
        : undefined;
    const fileEditMode = resolveFileEditFreeformMode(
        definition,
        session.capabilities?.remoteManagement,
    );
    const projectText = (
        value: JsonValue,
        callInstance: string | undefined,
        updateCursor: boolean,
    ): string =>
        projectPiToolResultText(definition.name, value, {
            ...(callInstance === undefined ? {} : { callInstance }),
            defaultInstance: session.target.instance,
            ...(taskHandles === undefined ? {} : { taskHandles }),
            updateCursor,
        });

    return {
        description: codeEval
            ? PI_CODE_EVAL_DESCRIPTION
            : fileEditMode === "remote"
              ? PI_FILE_EDIT_REMOTE_DESCRIPTION
              : fileEditMode === "local"
                ? PI_FILE_EDIT_DESCRIPTION
                : definition.description,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
            signal?.throwIfAborted();
            const updateCursor = !hasExplicitAgentTaskCursor(
                definition.name,
                params,
            );
            const prepared = prepareAgentModelToolInput(
                definition.name,
                params,
                taskHandles === undefined
                    ? undefined
                    : {
                          defaultInstance: session.target.instance,
                          taskHandles,
                      },
            );
            const input =
                definition.name === "file_edit"
                    ? extractFreeformFileEditInput(
                          prepared,
                          fileEditMode === "remote",
                      )
                    : prepared;
            const callInstance = extractCallInstance(input);
            let result: JsonValue;
            try {
                result = await session.callTool(
                    definition.name,
                    input,
                    toolCallId,
                    signal,
                    onUpdate === undefined
                        ? undefined
                        : (progress) => {
                              onUpdate({
                                  content: [
                                      {
                                          text: projectText(
                                              progress,
                                              callInstance,
                                              false,
                                          ),
                                          type: "text",
                                      },
                                  ],
                                  details: progress,
                              });
                          },
                );
            } catch (error) {
                const structured = structuredPiToolError(error);
                if (structured === undefined) throw error;
                const details = structuredPiToolErrorResult(structured);
                const projected: ProjectedStructuredToolError = {
                    content: [
                        {
                            text: projectText(details, callInstance, true),
                            type: "text",
                        },
                    ],
                    details,
                };
                structuredToolErrors.set(toolCallId, projected);
                return {
                    content: projected.content.map((block) => ({ ...block })),
                    details: projected.details,
                };
            }
            signal?.throwIfAborted();
            const extracted = extractToolResultPresentation(result);
            const structured = extracted.structured;
            const projected = projectText(structured, callInstance, updateCursor);
            const structuredJson =
                extracted.texts.length === 0
                    ? undefined
                    : JSON.stringify(structured);
            const extraTexts = extracted.texts.filter(
                (entry) =>
                    entry.length > 0 &&
                    entry !== projected &&
                    entry !== structuredJson,
            );
            const allowImages = modelSupportsImageInput(ctx);
            const textParts = [projected, ...extraTexts];
            if (extracted.images.length > 0 && !allowImages) {
                textParts.push(
                    "[image blocks omitted: current model does not support image input; metadata returned above]",
                );
            }
            const combinedText = textParts.filter(Boolean).join("\n");
            const content: Array<
                | { text: string; type: "text" }
                | { data: string; mimeType: string; type: "image" }
            > = [{ text: combinedText, type: "text" }];
            if (allowImages) {
                for (const image of extracted.images) {
                    content.push({
                        data: image.data,
                        mimeType: image.mimeType,
                        type: "image",
                    });
                }
            }
            return {
                content,
                details: structured,
            };
        },
        label: definition.name,
        name: definition.name,
        parameters: codeEval
            ? PI_CODE_EVAL_PARAMETERS
            : fileEditMode === "remote"
              ? PI_FILE_EDIT_PARAMETERS
              : (definition.inputSchema as TSchema),
        ...(codeEval
            ? {
                  constrainedSampling:
                      dynamicCodeGrammar !== undefined
                          ? {
                                type: "grammar" as const,
                                variants: { openai_lark: dynamicCodeGrammar },
                            }
                          : PI_CODE_EVAL_SAMPLING,
              }
            : fileEditMode === "remote"
              ? { constrainedSampling: PI_FILE_EDIT_REMOTE_SAMPLING }
              : fileEditMode === "local"
                ? { constrainedSampling: PI_FILE_EDIT_SAMPLING }
                : {}),
        ...(definition.name === "file_edit"
            ? { renderShell: "self" as const }
            : {}),
        renderCall(args, theme, context) {
            return renderPiToolCall(definition.name, args, theme, context);
        },
        renderResult(result, options, theme, context) {
            return renderPiToolResult(
                definition.name,
                result,
                options,
                theme,
                context,
            );
        },
    };
}

function modelSupportsImageInput(ctx: unknown): boolean {
    if (typeof ctx !== "object" || ctx === null) return true;
    const model = (ctx as { model?: unknown }).model;
    if (typeof model !== "object" || model === null) return true;
    const input = (model as { input?: unknown }).input;
    if (!Array.isArray(input)) return true;
    return input.includes("image");
}

function readDynamicCodeLarkGrammar(
    meta: JsonValue | undefined,
): string | undefined {
    const root =
        meta !== undefined &&
        meta !== null &&
        typeof meta === "object" &&
        !Array.isArray(meta)
            ? (meta as Record<string, JsonValue>)
            : undefined;
    const devshell =
        root !== undefined &&
        root.devshell !== undefined &&
        root.devshell !== null &&
        typeof root.devshell === "object" &&
        !Array.isArray(root.devshell)
            ? (root.devshell as Record<string, JsonValue>)
            : undefined;
    const code =
        devshell !== undefined &&
        devshell.code !== undefined &&
        devshell.code !== null &&
        typeof devshell.code === "object" &&
        !Array.isArray(devshell.code)
            ? (devshell.code as Record<string, JsonValue>)
            : undefined;
    return typeof code?.openaiLarkGrammar === "string" &&
        code.openaiLarkGrammar.trim().length > 0
        ? code.openaiLarkGrammar
        : undefined;
}

function extractCallInstance(input: JsonValue): string | undefined {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
        return undefined;
    }
    const raw = input.instance;
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    return trimmed.length === 0 ? undefined : trimmed;
}

function structuredPiToolError(error: unknown): PiToolErrorPayload | undefined {
    const encoded = encodePiToolError(error);
    return encoded.code !== undefined && isNamespacedToolErrorCode(encoded.code)
        ? encoded
        : undefined;
}

function structuredPiToolErrorResult(error: PiToolErrorPayload): JsonValue {
    const structured: Record<string, JsonValue> = {
        message: error.message,
    };
    if (error.code !== undefined) structured.code = error.code;
    if (error.details !== undefined) structured.details = error.details;
    if (error.retryable !== undefined) structured.retryable = error.retryable;
    if (error.cause !== undefined) structured.cause = error.cause;
    return {
        error: structured,
        ...(error.comment === undefined ? {} : { comment: error.comment }),
        ...(error.commentPath === undefined
            ? {}
            : { commentPath: error.commentPath }),
        ...(error.commentInstance === undefined
            ? {}
            : { commentInstance: error.commentInstance }),
        ...(error.commentBytes === undefined
            ? {}
            : { commentBytes: error.commentBytes }),
        ...(error.commentExpiresAtMs === undefined
            ? {}
            : { commentExpiresAtMs: error.commentExpiresAtMs }),
    };
}

function isNamespacedToolErrorCode(code: string): boolean {
    return /^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9][A-Za-z0-9_-]*)+$/u.test(code);
}
