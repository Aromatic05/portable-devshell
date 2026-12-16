import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    compileCapabilityToMcpTools,
    objects as capabilityObjects,
    projectCapabilityObjectToMcp,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import type { CodeObjectBinding } from "@portable-devshell/extension/code";
import {
    tools,
    type McpToolBinding,
    type McpToolDeclaration,
    type McpToolInvocationContext,
    type McpToolResult,
} from "@portable-devshell/extension/mcp";
import { presentToolCallResult } from "@portable-devshell/shared";
import type {
    JsonValue,
    ToolCallPresentation,
    ToolDefinition,
} from "@portable-devshell/shared";

import type { ExtensionHost } from "../../../host/index.js";
import { type ToolCallRegistry } from "../../../../toolcall/Api.js";
import {
    assertInstanceExtensionEnabled,
    isCanonicalCapabilityRegistration,
    type InstanceExtensionEnableCheck,
    type InstanceIdResolver,
} from "../capability/Guard.js";

export class McpExtensionService {
    readonly #extensions: Pick<
        ExtensionHost,
        | "acquireRegistration"
        | "listDeclarations"
        | "onChange"
    >;
    readonly #isExtensionEnabled?: InstanceExtensionEnableCheck;
    readonly #resolveInstanceId?: InstanceIdResolver;

    constructor(
        extensions: Pick<
            ExtensionHost,
            | "acquireRegistration"
            | "listDeclarations"
            | "onChange"
        >,
        options?: {
            readonly isExtensionEnabled?: InstanceExtensionEnableCheck;
            readonly resolveInstanceId?: InstanceIdResolver;
        },
    ) {
        this.#extensions = extensions;
        this.#isExtensionEnabled = options?.isExtensionEnabled;
        this.#resolveInstanceId = options?.resolveInstanceId;
    }

    install(hooks: ToolCallRegistry): () => void {
        const definitions = hooks.registerAll([]);
        const executes = new Map<string, () => void>();
        const sync = () => {
            const tools = this.#definitions();
            definitions.replace(tools);
            const active = new Set(tools.map((tool) => tool.name));
            for (const [toolName, unregister] of executes) {
                if (active.has(toolName)) continue;
                unregister();
                executes.delete(toolName);
            }
            for (const toolName of active) {
                if (executes.has(toolName)) continue;
                executes.set(
                    toolName,
                    hooks.registerExecute(
                        toolName,
                        async (callId, input, value, signal) => {
                            const result = await this.callTool(
                                toolName,
                                input,
                                {
                                    callId,
                                    ...(value.context.ctxId === undefined
                                        ? {}
                                        : { ctxId: value.context.ctxId }),
                                    ...(value.context.entryInstance ===
                                    undefined
                                        ? {}
                                        : {
                                              entryInstance:
                                                  value.context.entryInstance,
                                          }),
                                    instance: value.context.instance,
                                    ...(value.context.requestId === undefined
                                        ? {}
                                        : {
                                              requestId:
                                                  value.context.requestId,
                                          }),
                                    ...(value.context.workspace === undefined
                                        ? {}
                                        : {
                                              workspace:
                                                  value.context.workspace,
                                          }),
                                },
                                signal,
                            );
                            const presentation = toolPresentation(result);
                            const structured =
                                result.structuredContent as JsonValue;
                            return presentation === undefined
                                ? structured
                                : presentToolCallResult(
                                      structured,
                                      presentation,
                                  );
                        },
                    ),
                );
            }
        };
        const stopSync = this.#extensions.onChange(sync);
        sync();
        return () => {
            stopSync();
            for (const unregister of executes.values()) unregister();
            executes.clear();
            definitions.dispose();
        };
    }

    async callTool(
        toolName: string,
        input: JsonValue,
        context: Omit<McpToolInvocationContext, "signal">,
        signal?: AbortSignal,
    ): Promise<McpToolResult> {
        const assertEnabled = (
            instance: string,
            extensionId: string,
        ): void => {
            assertInstanceExtensionEnabled({
                detailKey: "toolName",
                extensionId,
                instance,
                ...(this.#isExtensionEnabled === undefined
                    ? {}
                    : { isExtensionEnabled: this.#isExtensionEnabled }),
                isOwner: false,
                subjectId: toolName,
                surfaceLabel: "Tool",
            });
        };
        const directDecl = this.#extensions
            .listDeclarations(tools.id)
            .find((entry) => entry.id === toolName);
        if (directDecl !== undefined) {
            assertEnabled(context.instance, directDecl.extensionId);
            const { lease, registration } =
                await this.#extensions.acquireRegistration(tools.id, toolName);
            try {
                // Re-verify after awaiting registration acquisition in case the extension was hot-disabled mid-flight.
                assertEnabled(context.instance, directDecl.extensionId);
                if (typeof registration.binding !== "function")
                    throw new TypeError(
                        "MCP tool " +
                            toolName +
                            " has an invalid Extension binding.",
                    );
                return validateToolResult(
                    await (registration.binding as McpToolBinding)(
                        input as ExtensionJsonValue,
                        Object.freeze({
                            ...context,
                            signal: signal ?? new AbortController().signal,
                        }),
                    ),
                    toolName,
                );
            } finally {
                lease.release();
            }
        }
        const capMatch = this.#findCapabilityTool(toolName);
        if (capMatch !== undefined) {
            if (capMatch.descriptor.scopeLevel === "instance") {
                assertEnabled(context.instance, capMatch.extensionId);
            }
            const { lease, registration } =
                await this.#extensions.acquireRegistration(
                    capabilityObjects.id,
                    capMatch.descriptor.id,
                );
            try {
                // Re-verify after awaiting registration acquisition in case the extension was hot-disabled mid-flight.
                if (capMatch.descriptor.scopeLevel === "instance") {
                    assertEnabled(context.instance, capMatch.extensionId);
                }
                const rawBinding = registration.binding as CodeObjectBinding;
                const resolvedInstanceId = this.#resolveInstanceId?.(
                    context.instance,
                );
                const bindingWithInstanceId: CodeObjectBinding =
                    resolvedInstanceId === undefined
                        ? rawBinding
                        : {
                              invoke: async (method, methodInput, invocation) =>
                                  await rawBinding.invoke(
                                      method,
                                      methodInput,
                                      invocation.instanceId === undefined
                                          ? Object.freeze({
                                                ...invocation,
                                                instanceId: resolvedInstanceId,
                                            })
                                          : invocation,
                                  ),
                          };
                const projected = projectCapabilityObjectToMcp(
                    capMatch.descriptor,
                    bindingWithInstanceId,
                );
                const handler = projected.get(toolName);
                if (handler === undefined) {
                    throw new TypeError(
                        `Capability MCP tool "${toolName}" has no projected binding.`,
                    );
                }
                return validateToolResult(
                    await handler(
                        input as ExtensionJsonValue,
                        Object.freeze({
                            ...context,
                            signal: signal ?? new AbortController().signal,
                        }),
                    ),
                    toolName,
                );
            } finally {
                lease.release();
            }
        }
        const { lease, registration } =
            await this.#extensions.acquireRegistration(tools.id, toolName);
        try {
            const resolvedExtensionId =
                (registration as { readonly extensionId?: string })
                    .extensionId ?? toolName;
            assertEnabled(context.instance, resolvedExtensionId);
            if (typeof registration.binding !== "function")
                throw new TypeError(
                    "MCP tool " +
                        toolName +
                        " has an invalid Extension binding.",
                );
            return validateToolResult(
                await (registration.binding as McpToolBinding)(
                    input as ExtensionJsonValue,
                    Object.freeze({
                        ...context,
                        signal: signal ?? new AbortController().signal,
                    }),
                ),
                toolName,
            );
        } finally {
            lease.release();
        }
    }

    #definitions(): ToolDefinition[] {
        const seen = new Set<string>();
        const defs: ToolDefinition[] = [];
        for (const registration of this.#extensions.listDeclarations(tools.id)) {
            seen.add(registration.id);
            defs.push(
                toolDefinition(
                    registration.extensionId,
                    registration.declaration as McpToolDeclaration,
                ),
            );
        }
        for (const registration of this.#extensions.listDeclarations(
            capabilityObjects.id,
        )) {
            if (!isCanonicalCapabilityRegistration(registration)) continue;
            for (const mcpTool of compileCapabilityToMcpTools(
                registration.declaration,
            )) {
                if (seen.has(mcpTool.id)) {
                    throw new Error(
                        `Duplicate MCP tool name "${mcpTool.id}" declared by extension "${registration.extensionId}".`,
                    );
                }
                seen.add(mcpTool.id);
                defs.push(toolDefinition(registration.extensionId, mcpTool));
            }
        }
        return defs;
    }

    #findCapabilityTool(toolName: string):
        | {
              readonly descriptor: CanonicalCapabilityObjectDescriptor;
              readonly extensionId: string;
          }
        | undefined {
        for (const registration of this.#extensions.listDeclarations(
            capabilityObjects.id,
        )) {
            if (!isCanonicalCapabilityRegistration(registration)) continue;
            if (
                compileCapabilityToMcpTools(registration.declaration).some(
                    (entry) => entry.id === toolName,
                )
            ) {
                return {
                    descriptor: registration.declaration,
                    extensionId: registration.extensionId,
                };
            }
        }
        return undefined;
    }
}

function toolDefinition(
    extensionId: string,
    declaration: McpToolDeclaration,
): ToolDefinition {
    const annotations = compact({
        destructiveHint: declaration.destructiveHint,
        idempotentHint: declaration.idempotentHint,
        openWorldHint: declaration.openWorldHint,
        readOnlyHint: declaration.readOnlyHint,
    });
    const mcp = compact({
        activity: declaration.activity,
        annotations:
            Object.keys(annotations).length === 0 ? undefined : annotations,
        extensionTool: true,
        invoked: declaration.invoked,
        invoking: declaration.invoking,
        preserveInputDescriptions: true,
        title: declaration.title,
    });
    return {
        _meta: {
            devshell: {
                extensionId,
                mcp,
            },
        },
        description: declaration.description,
        group: declaration.id.slice(0, declaration.id.indexOf("_")),
        inputSchema: declaration.inputSchema as JsonValue,
        name: declaration.id,
        outputSchema: declaration.outputSchema as JsonValue,
        requiredCapabilities: [],
    };
}

const IMAGE_MEDIA_TYPE_PATTERN = /^image\/[a-z0-9.+-]+$/iu;
// Keep total extension tool results safely below the 8 MiB stream queue and 16 MiB wire envelope limits.
const MAX_EXTENSION_RESULT_BYTES = 7 * 1024 * 1024;
const MAX_EXTENSION_IMAGE_BASE64_LENGTH = MAX_EXTENSION_RESULT_BYTES;

function validateToolResult(value: unknown, toolName: string): McpToolResult {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        throw new TypeError(
            "MCP tool " + toolName + " result must be an object.",
        );
    const result = value as Partial<McpToolResult>;
    if (!("structuredContent" in result))
        throw new TypeError(
            "MCP tool " + toolName + " result must include structuredContent.",
        );
    if (result.isError !== undefined && typeof result.isError !== "boolean")
        throw new TypeError(
            "MCP tool " + toolName + " result isError must be a boolean.",
        );
    if (
        result.content !== undefined &&
        (!Array.isArray(result.content) ||
            result.content.some(
                (entry) =>
                    typeof entry !== "object" ||
                    entry === null ||
                    !(
                        (entry.type === "text" &&
                            typeof entry.text === "string") ||
                        (entry.type === "image" &&
                            typeof entry.data === "string" &&
                            entry.data.length > 0 &&
                            entry.data.length <= MAX_EXTENSION_IMAGE_BASE64_LENGTH &&
                            typeof entry.mediaType === "string" &&
                            IMAGE_MEDIA_TYPE_PATTERN.test(entry.mediaType))
                    ),
            ))
    )
        throw new TypeError(
            "MCP tool " +
                toolName +
                " result content must contain valid text or image entries.",
        );
    let totalBytes = Buffer.byteLength(
        JSON.stringify(result.structuredContent) ?? "",
        "utf8",
    );
    if (result.content !== undefined) {
        for (const entry of result.content) {
            totalBytes +=
                entry.type === "text"
                    ? Buffer.byteLength(entry.text, "utf8")
                    : Buffer.byteLength(entry.data, "utf8") +
                      Buffer.byteLength(entry.mediaType, "utf8");
            if (totalBytes > MAX_EXTENSION_RESULT_BYTES) {
                throw new RangeError(
                    `MCP tool ${toolName} result exceeds the ${MAX_EXTENSION_RESULT_BYTES}-byte transport payload limit.`,
                );
            }
        }
    }
    if (totalBytes > MAX_EXTENSION_RESULT_BYTES) {
        throw new RangeError(
            `MCP tool ${toolName} result exceeds the ${MAX_EXTENSION_RESULT_BYTES}-byte transport payload limit.`,
        );
    }
    return Object.freeze({
        ...(result.content === undefined
            ? {}
            : {
                  content: Object.freeze(
                      result.content.map((entry) =>
                          entry.type === "text"
                              ? Object.freeze({
                                    text: entry.text,
                                    type: "text" as const,
                                })
                              : Object.freeze({
                                    data: entry.data,
                                    mediaType: entry.mediaType,
                                    type: "image" as const,
                                }),
                      ),
                  ),
              }),
        ...(result.isError === undefined ? {} : { isError: result.isError }),
        structuredContent: result.structuredContent as ExtensionJsonValue,
    });
}

function toolPresentation(
    result: McpToolResult,
): ToolCallPresentation | undefined {
    if (result.content === undefined && result.isError === undefined)
        return undefined;
    return {
        ...(result.content === undefined
            ? {}
            : {
                  content: result.content.map((entry) =>
                      entry.type === "text"
                          ? {
                                text: entry.text,
                                type: "text" as const,
                            }
                          : {
                                data: entry.data,
                                mediaType: entry.mediaType,
                                type: "image" as const,
                            },
                  ),
              }),
        ...(result.isError === undefined ? {} : { isError: result.isError }),
    };
}

function compact(
    value: Record<string, ExtensionJsonValue | undefined>,
): Record<string, ExtensionJsonValue> {
    return Object.fromEntries(
        Object.entries(value).filter(
            (entry): entry is [string, ExtensionJsonValue] =>
                entry[1] !== undefined,
        ),
    );
}
