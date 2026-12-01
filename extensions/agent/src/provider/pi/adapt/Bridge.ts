import type {
    BeforeAgentStartEvent,
    BeforeAgentStartEventResult,
    InputEvent,
    InputEventResult,
    SessionStartEvent,
    SessionShutdownEvent,
    ToolDefinition,
    ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "@portable-devshell/shared";
import type { TSchema } from "typebox";

import {
    AgentTaskHandleRegistry,
    hasExplicitAgentTaskCursor,
    modelToolsUseTaskHandles,
    prepareAgentModelToolInput,
    projectAgentModelToolResult,
} from "../../../builtin/provider/AgentToolProjection.js";
import type { AgentModelToolDefinition } from "../../../builtin/provider/AgentToolSession.js";
import {
    encodePiToolError,
    type PiToolErrorPayload,
} from "../protocol/Process.js";
import {
    renderPiToolCall,
    renderPiToolResult,
} from "../render/ToolRenderer.js";
import { attachStandaloneWorkspaceResources } from "./StandaloneResources.js";
import type { DevshellPiTarget } from "./Target.js";
import {
    loadDevshellPiWorkspaceResources,
    transformDevshellPiSkillInput,
    type DevshellPiContextFile,
    type DevshellPiWorkspaceResources,
} from "./WorkspaceResources.js";

export interface PiExtensionApiLike {
    on(
        event: "before_agent_start",
        handler: (
            event: BeforeAgentStartEvent,
        ) =>
            | BeforeAgentStartEventResult
            | Promise<BeforeAgentStartEventResult | void>
            | void,
    ): void;
    on(
        event: "input",
        handler: (
            event: InputEvent,
        ) => InputEventResult | Promise<InputEventResult | void> | void,
    ): void;
    on(
        event: "session_start",
        handler: (event: SessionStartEvent) => Promise<void> | void,
    ): void;
    on(
        event: "session_shutdown",
        handler: (event: SessionShutdownEvent) => Promise<void> | void,
    ): void;
    on(
        event: "tool_result",
        handler: (
            event: ToolResultEvent,
        ) =>
            | {
                  content?: ToolResultEvent["content"];
                  details?: unknown;
                  isError?: boolean;
              }
            | Promise<
                  | {
                        content?: ToolResultEvent["content"];
                        details?: unknown;
                        isError?: boolean;
                    }
                  | void
              >
            | void,
    ): void;
    getCommands(): Array<{
        name: string;
        source: "extension" | "prompt" | "skill";
        sourceInfo: { scope?: string };
    }>;
    registerCommand(
        name: string,
        options: {
            description?: string;
            handler: (args: string) => Promise<void>;
        },
    ): void;
    registerTool(tool: PiToolLike): void;
    sendUserMessage(
        content: string,
        options?: { expandPromptTemplates?: boolean },
    ): void;
}

export type PiToolLike = ToolDefinition<
    TSchema,
    JsonValue,
    Record<string, unknown>
>;

export interface DevshellPiSkillPolicy {
    readonly allowedExtensions?: readonly string[];
    readonly remoteAccess?: boolean;
}

export interface DevshellPiToolSession {
    readonly skillPolicy?: DevshellPiSkillPolicy;
    readonly target: DevshellPiTarget;
    readonly modelTools: readonly AgentModelToolDefinition[];
    readonly tools: readonly DevshellPiToolDefinition[];
    callTool(
        toolName: string,
        input: JsonValue,
        operationId: string,
        signal?: AbortSignal,
        onProgress?: (progress: JsonValue) => void,
    ): Promise<JsonValue>;
    close(): Promise<void> | void;
}

export interface DevshellPiToolDefinition {
    description: string;
    inputSchema: JsonValue;
    name: string;
}

const PI_CODE_EVAL_DESCRIPTION =
    "Run raw JS (not JSON, no markdown code fence) in QuickJS sandbox with global `devshell` (top-level await, last expr returns). Prefer for chaining >=2 steps, filtering large outputs, concurrent Promise.all, or remote MCP (`devshell.mcp(p)`). Shapes: `devshell.file.glob`->{entries}, `devshell.file.read({files:[{path,view:'raw'}]})`->{files:[{path,content}]}, `devshell.bash.run`->{stdout,stderr,exitCode}, `devshell.mcp(p).<tool>(args)`->{content,structuredContent?}. Call `devshell.help(target?, {filter?})` in JS for `.d.ts` docs (e.g. `devshell.help('mcp')`).";

const PI_CODE_EVAL_PARAMETERS = {
    additionalProperties: false,
    properties: {
        source: {
            description:
                "Raw JavaScript code to execute in DevShell Code Mode (no markdown code fence).",
            minLength: 1,
            type: "string",
        },
    },
    required: ["source"],
    type: "object",
} as TSchema;

const PI_CODE_EVAL_SAMPLING: NonNullable<PiToolLike["constrainedSampling"]> = {
    type: "grammar",
    variants: {
        openai_lark: "start: /.+/s",
    },
};

const PI_FILE_EDIT_DESCRIPTION =
    "Apply one ordered multi-file change set (raw *** Begin Patch / *** End Patch text, no JSON or code fence); stops on first failure. Operations: *** Add File:, *** Rewrite File: (+ on every line), *** Delete File:, *** Update File: (optional *** Move to:, @@ or @@ <exact preceding line> hunks with space/-/+ lines strictly after the anchor, optional *** Beginning/End of File). Update matches exact context (3-way merge if read); Rewrite/Delete require prior read.";

const PI_FILE_EDIT_REMOTE_DESCRIPTION =
    "Apply one ordered multi-file change set (raw *** Begin Patch / *** End Patch text, no JSON or code fence); stops on first failure. To target a remote instance, prepend an optional first line `instance: <name>` before *** Begin Patch (defaults to target home directory; prefer explicit paths). Operations: *** Add File:, *** Rewrite File: (+ on every line), *** Delete File:, *** Update File: (optional *** Move to:, @@ or @@ <exact preceding line> hunks with space/-/+ lines strictly after the anchor, optional *** Beginning/End of File). Update matches exact context (3-way merge if read); Rewrite/Delete require prior read.";

const PI_FILE_EDIT_PARAMETERS = {
    additionalProperties: false,
    properties: {
        changes: {
            description:
                "Raw *** Begin Patch / *** End Patch text (optionally preceded by `instance: <name>` on the first line when targeting a remote instance).",
            minLength: 1,
            type: "string",
        },
    },
    required: ["changes"],
    type: "object",
} as TSchema;

const PI_FILE_EDIT_LARK_GRAMMAR = [
    "start: begin_patch operation+ end_patch",
    "",
    'begin_patch: "*** Begin Patch" LF',
    'end_patch: "*** End Patch" LF?',
    "",
    "operation: add_file | delete_file | rewrite_file | update_file",
    "",
    'add_file: "*** Add File: " PATH LF add_line*',
    'rewrite_file: "*** Rewrite File: " PATH LF add_line*',
    'delete_file: "*** Delete File: " PATH LF',
    'update_file: "*** Update File: " PATH LF (move_to update_hunk* | update_hunk+)',
    "",
    'move_to: "*** Move to: " PATH LF',
    "update_hunk: hunk_header hunk_line+ hunk_boundary?",
    'hunk_header: "@@" (" " /[^\\n]+/)? LF',
    "hunk_line: context_line | delete_line | add_line | blank_line",
    'hunk_boundary: ("*** Beginning of File" | "*** End of File") LF',
    "",
    'add_line: "+" /[^\\n]*/ LF',
    'delete_line: "-" /[^\\n]*/ LF',
    'context_line: " " /[^\\n]*/ LF',
    "blank_line: LF",
    "",
    "PATH: /[^\\s\\n][^\\n]*/",
    'LF: "\\n"',
].join("\n");

const PI_FILE_EDIT_REMOTE_LARK_GRAMMAR = [
    "start: instance_header? begin_patch operation+ end_patch",
    "",
    'instance_header: "instance: " INSTANCE LF',
    'begin_patch: "*** Begin Patch" LF',
    'end_patch: "*** End Patch" LF?',
    "",
    "operation: add_file | delete_file | rewrite_file | update_file",
    "",
    'add_file: "*** Add File: " PATH LF add_line*',
    'rewrite_file: "*** Rewrite File: " PATH LF add_line*',
    'delete_file: "*** Delete File: " PATH LF',
    'update_file: "*** Update File: " PATH LF (move_to update_hunk* | update_hunk+)',
    "",
    'move_to: "*** Move to: " PATH LF',
    "update_hunk: hunk_header hunk_line+ hunk_boundary?",
    'hunk_header: "@@" (" " /[^\\n]+/)? LF',
    "hunk_line: context_line | delete_line | add_line | blank_line",
    'hunk_boundary: ("*** Beginning of File" | "*** End of File") LF',
    "",
    'add_line: "+" /[^\\n]*/ LF',
    'delete_line: "-" /[^\\n]*/ LF',
    'context_line: " " /[^\\n]*/ LF',
    "blank_line: LF",
    "",
    "INSTANCE: /[A-Za-z0-9][A-Za-z0-9._-]*/",
    "PATH: /[^\\s\\n][^\\n]*/",
    'LF: "\\n"',
].join("\n");

const PI_FILE_EDIT_SAMPLING: NonNullable<PiToolLike["constrainedSampling"]> = {
    type: "grammar",
    variants: {
        openai_lark: PI_FILE_EDIT_LARK_GRAMMAR,
    },
};

const PI_FILE_EDIT_REMOTE_SAMPLING: NonNullable<PiToolLike["constrainedSampling"]> = {
    type: "grammar",
    variants: {
        openai_lark: PI_FILE_EDIT_REMOTE_LARK_GRAMMAR,
    },
};

export interface DevshellPiExtensionAttachOptions {
    standaloneResources?: boolean;
}

export interface DevshellPiExtensionOptions {
    closeSessionOnShutdown?: boolean;
}

export interface DevshellPiWorkspaceBridge {
    close(): Promise<void>;
    extension(
        pi: PiExtensionApiLike,
        options?: DevshellPiExtensionAttachOptions,
    ): Promise<void>;
    loadContextFiles(): Promise<DevshellPiContextFile[]>;
    loadResources(): Promise<DevshellPiWorkspaceResources>;
    refreshResources(): Promise<DevshellPiWorkspaceResources>;
    setActiveSkillNames(names: ReadonlySet<string>): void;
}

export function createDevshellPiExtension(
    session: DevshellPiToolSession,
    options: DevshellPiExtensionOptions = {},
): (pi: PiExtensionApiLike) => Promise<void> {
    return async (pi) => {
        const bridge = createDevshellPiWorkspaceBridge(session);
        try {
            await bridge.extension(pi, { standaloneResources: true });
            if (options.closeSessionOnShutdown !== false) {
                pi.on("session_shutdown", bridge.close);
            }
        } catch (error) {
            await bridge.close();
            throw error;
        }
    };
}

export function createDevshellPiWorkspaceBridge(
    session: DevshellPiToolSession,
): DevshellPiWorkspaceBridge {
    let closed = false;
    const catalog = [...session.modelTools];
    const toolNames = new Set(session.tools.map((tool) => tool.name));
    const taskHandles = modelToolsUseTaskHandles(catalog)
        ? new AgentTaskHandleRegistry()
        : undefined;
    let resources: DevshellPiWorkspaceResources | undefined;
    let resourcesPromise: Promise<DevshellPiWorkspaceResources> | undefined;
    let resourceGeneration = 0;
    let activeSkillNames: ReadonlySet<string> | undefined;
    const structuredToolErrors = new Map<
        string,
        { error: PiToolErrorPayload; instance?: string }
    >();

    const fetchResources = async () => {
        const generation = ++resourceGeneration;
        const skillPolicy = {
            ...(session.skillPolicy?.allowedExtensions === undefined
                ? {}
                : { allowedExtensions: session.skillPolicy.allowedExtensions }),
            remoteAccess:
                session.skillPolicy?.remoteAccess ??
                hasRemoteToolRouting(catalog),
        };
        const loaded = await loadDevshellPiWorkspaceResources(
            session.target,
            toolNames,
            async (toolName, input, operationId) =>
                await session.callTool(
                    toolName,
                    input,
                    `pi-resource-generation-${generation}-${operationId}`,
                ),
            skillPolicy,
        );
        if (resources === undefined) {
            resources = loaded;
        } else {
            resources.contextFiles = loaded.contextFiles;
            resources.prompts = loaded.prompts;
            resources.skills = loaded.skills;
        }
        return resources;
    };
    const loadResources = async () => {
        if (resources !== undefined) return resources;
        resourcesPromise ??= fetchResources();
        try {
            return await resourcesPromise;
        } finally {
            resourcesPromise = undefined;
        }
    };

    const close = async () => {
        if (closed) return;
        closed = true;
        structuredToolErrors.clear();
        taskHandles?.clear();
        await session.close();
    };

    return {
        close,
        extension: async (pi, attachOptions = {}) => {
            for (const definition of catalog) {
                pi.registerTool(
                    toPiTool(
                        definition,
                        session,
                        structuredToolErrors,
                        taskHandles,
                    ),
                );
            }
            pi.on("tool_result", (event) => {
                const entry = structuredToolErrors.get(event.toolCallId);
                if (entry === undefined) return;
                structuredToolErrors.delete(event.toolCallId);
                const details = structuredPiToolErrorResult(entry.error);
                return {
                    content: [
                        {
                            text: projectAgentModelToolResult(
                                event.toolName,
                                details,
                                taskHandles === undefined
                                    ? undefined
                                    : {
                                          defaultInstance:
                                              session.target.instance,
                                          ...(entry.instance === undefined
                                              ? {}
                                              : { instance: entry.instance }),
                                          taskHandles,
                                          updateCursor: false,
                                      },
                            ),
                            type: "text",
                        },
                    ],
                    details,
                    isError: true,
                };
            });
            const loaded = await loadResources();
            if (attachOptions.standaloneResources === true) {
                attachStandaloneWorkspaceResources(
                    pi,
                    session.target,
                    loaded,
                    (names) => {
                        activeSkillNames = names;
                    },
                    catalog,
                );
            }
            pi.on("input", (event) => {
                const active = activeSkillNames;
                return transformDevshellPiSkillInput(
                    active === undefined
                        ? loaded.skills
                        : loaded.skills.filter((skill) =>
                              active.has(skill.resource.name),
                          ),
                    event,
                );
            });
        },
        loadContextFiles: async () => (await loadResources()).contextFiles,
        loadResources,
        refreshResources: fetchResources,
        setActiveSkillNames: (names) => {
            activeSkillNames = new Set(names);
        },
    };
}

function toPiTool(
    definition: DevshellPiToolDefinition,
    session: DevshellPiToolSession,
    structuredToolErrors: Map<
        string,
        { error: PiToolErrorPayload; instance?: string }
    >,
    taskHandles?: AgentTaskHandleRegistry,
): PiToolLike {
    const codeEval = definition.name === "code_eval";
    const fileEditMode = resolveFileEditFreeformMode(definition);
    return {
        description: codeEval
            ? PI_CODE_EVAL_DESCRIPTION
            : fileEditMode === "remote"
              ? PI_FILE_EDIT_REMOTE_DESCRIPTION
              : fileEditMode === "local"
                ? PI_FILE_EDIT_DESCRIPTION
                : definition.description,
        async execute(toolCallId, params, signal, onUpdate) {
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
                                          text: projectAgentModelToolResult(
                                              definition.name,
                                              progress,
                                              taskHandles === undefined
                                                  ? undefined
                                                  : {
                                                        defaultInstance:
                                                            session.target
                                                                .instance,
                                                        ...(callInstance ===
                                                        undefined
                                                            ? {}
                                                            : {
                                                                  instance:
                                                                      callInstance,
                                                              }),
                                                        taskHandles,
                                                        updateCursor: false,
                                                    },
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
                structuredToolErrors.set(toolCallId, {
                    error: structured,
                    ...(callInstance === undefined
                        ? {}
                        : { instance: callInstance }),
                });
                const details = structuredPiToolErrorResult(structured);
                return {
                    content: [
                        {
                            text: projectAgentModelToolResult(
                                definition.name,
                                details,
                                taskHandles === undefined
                                    ? undefined
                                    : {
                                          defaultInstance:
                                              session.target.instance,
                                          ...(callInstance === undefined
                                              ? {}
                                              : { instance: callInstance }),
                                          taskHandles,
                                          updateCursor: true,
                                      },
                            ),
                            type: "text",
                        },
                    ],
                    details,
                };
            }
            signal?.throwIfAborted();
            return {
                content: [
                    {
                        text: projectAgentModelToolResult(
                            definition.name,
                            result,
                            taskHandles === undefined
                                ? undefined
                                : {
                                      defaultInstance: session.target.instance,
                                      ...(callInstance === undefined
                                          ? {}
                                          : { instance: callInstance }),
                                      taskHandles,
                                      updateCursor,
                                  },
                        ),
                        type: "text",
                    },
                ],
                details: result,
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
            ? { constrainedSampling: PI_CODE_EVAL_SAMPLING }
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
        ...(error.commentPath === undefined ? {} : { commentPath: error.commentPath }),
        ...(error.commentInstance === undefined ? {} : { commentInstance: error.commentInstance }),
        ...(error.commentBytes === undefined ? {} : { commentBytes: error.commentBytes }),
        ...(error.commentExpiresAtMs === undefined ? {} : { commentExpiresAtMs: error.commentExpiresAtMs }),
    };
}

function isNamespacedToolErrorCode(code: string): boolean {
    return /^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9][A-Za-z0-9_-]*)+$/u.test(code);
}

function hasRemoteToolRouting(
    tools: readonly DevshellPiToolDefinition[],
): boolean {
    return tools.some((tool) => {
        if (tool.name === "code_eval") return false;
        const schema = tool.inputSchema;
        if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
            return false;
        }
        const properties = schema.properties;
        return (
            typeof properties === "object" &&
            properties !== null &&
            !Array.isArray(properties) &&
            Object.hasOwn(properties, "instance")
        );
    });
}

function resolveFileEditFreeformMode(
    definition: DevshellPiToolDefinition,
): "local" | "none" | "remote" {
    if (definition.name !== "file_edit") return "none";
    if (hasOnlySingleRequiredStringProperty(definition.inputSchema, "changes")) {
        return "local";
    }
    if (
        hasRequiredStringAndOptionalStringProperty(
            definition.inputSchema,
            "changes",
            "instance",
        )
    ) {
        return "remote";
    }
    return "none";
}

function extractFreeformFileEditInput(
    input: JsonValue,
    allowRemote: boolean,
): JsonValue {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
        return input;
    }
    const changes = input.changes;
    if (typeof changes !== "string") return input;
    const match = changes.match(/^instance:[ \t]*([^\r\n]*)(?:\r?\n|$)/u);
    if (match === null) return input;
    if (!allowRemote) {
        throw new Error(
            'Remote instance routing is disabled for file_edit; remove the leading "instance:" header.',
        );
    }
    const headerInstance = match[1]!.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(headerInstance)) {
        throw new Error(
            `Invalid instance header in file_edit patch: "${headerInstance}".`,
        );
    }
    const existingInstance =
        typeof input.instance === "string" ? input.instance.trim() : "";
    if (existingInstance.length > 0 && existingInstance !== headerInstance) {
        throw new Error(
            `Conflicting instance values in file_edit ("${existingInstance}" vs "${headerInstance}").`,
        );
    }
    return {
        ...input,
        changes: changes.slice(match[0].length),
        instance: headerInstance,
    };
}

function hasOnlySingleRequiredStringProperty(
    schema: JsonValue,
    propertyName: string,
): boolean {
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
        return false;
    }
    if (schema.type !== "object") return false;
    const properties = schema.properties;
    if (
        typeof properties !== "object" ||
        properties === null ||
        Array.isArray(properties)
    ) {
        return false;
    }
    const propertyNames = Object.keys(properties);
    if (propertyNames.length !== 1 || propertyNames[0] !== propertyName) {
        return false;
    }
    const property = properties[propertyName];
    if (
        typeof property !== "object" ||
        property === null ||
        Array.isArray(property) ||
        property.type !== "string"
    ) {
        return false;
    }
    return (
        Array.isArray(schema.required) &&
        schema.required.length === 1 &&
        schema.required[0] === propertyName
    );
}

function hasRequiredStringAndOptionalStringProperty(
    schema: JsonValue,
    requiredName: string,
    optionalName: string,
): boolean {
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
        return false;
    }
    if (schema.type !== "object") return false;
    const properties = schema.properties;
    if (
        typeof properties !== "object" ||
        properties === null ||
        Array.isArray(properties)
    ) {
        return false;
    }
    const propertyNames = Object.keys(properties);
    if (
        propertyNames.length !== 2 ||
        !propertyNames.includes(requiredName) ||
        !propertyNames.includes(optionalName)
    ) {
        return false;
    }
    const requiredProperty = properties[requiredName];
    const optionalProperty = properties[optionalName];
    if (
        typeof requiredProperty !== "object" ||
        requiredProperty === null ||
        Array.isArray(requiredProperty) ||
        requiredProperty.type !== "string"
    ) {
        return false;
    }
    if (
        typeof optionalProperty !== "object" ||
        optionalProperty === null ||
        Array.isArray(optionalProperty) ||
        optionalProperty.type !== "string"
    ) {
        return false;
    }
    return (
        Array.isArray(schema.required) &&
        schema.required.length === 1 &&
        schema.required[0] === requiredName
    );
}
