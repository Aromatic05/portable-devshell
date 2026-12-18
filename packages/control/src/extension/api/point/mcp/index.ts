import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    compileCapabilityToMcpTools,
    objects as capabilityObjects,
    projectCapabilityObjectToMcp,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import type {
    McpToolDeclaration,
    McpToolInvocationContext,
    McpToolResult,
} from "@portable-devshell/extension/mcp";
import {
    presentToolCallResult,
    type JsonValue,
    type ToolCallPresentation,
    type ToolDefinition,
    Input,
} from "@portable-devshell/shared";
import type { ExtensionHost } from "../../../host/index.js";
import type { ToolCallRegistry } from "../../../../toolcall/Api.js";
import {
    createLazyCapabilityBinding,
    isCanonicalCapabilityRegistration,
    type InstanceExtensionEnableCheck,
    type InstanceIdResolver,
} from "../capability/Guard.js";

const IMAGE_MEDIA_TYPE_PATTERN = /^image\/[a-z0-9.+-]+$/iu;
// Keep total extension tool results safely below the 8 MiB stream queue and 16 MiB wire envelope limits.
const MAX_EXTENSION_RESULT_BYTES = 7 * 1024 * 1024;

export class McpExtensionService {
    readonly #extensions: Pick<
        ExtensionHost,
        "acquireRegistration" | "listDeclarations" | "onChange"
    >;
    readonly #isExtensionEnabled?: InstanceExtensionEnableCheck;
    readonly #resolveInstanceId?: InstanceIdResolver;

    constructor(
        extensions: Pick<ExtensionHost, "acquireRegistration" | "listDeclarations" | "onChange">,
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
                if (!active.has(toolName)) {
                    unregister();
                    executes.delete(toolName);
                }
            }
            for (const toolName of active) {
                if (executes.has(toolName)) continue;
                executes.set(
                    toolName,
                    hooks.registerExecute(toolName, async (callId, input, value, signal) => {
                        const { ctxId, entryInstance, instance, requestId, workspace } =
                            value.context;
                        const result = await this.callTool(
                            toolName,
                            input,
                            {
                                callId,
                                instance,
                                ...(ctxId === undefined ? {} : { ctxId }),
                                ...(entryInstance === undefined ? {} : { entryInstance }),
                                ...(requestId === undefined ? {} : { requestId }),
                                ...(workspace === undefined ? {} : { workspace }),
                            },
                            signal,
                        );
                        const presentation = toolPresentation(result);
                        const structured = result.structuredContent as JsonValue;
                        return presentation === undefined
                            ? structured
                            : presentToolCallResult(structured, presentation);
                    }),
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
        const match = this.#findCapabilityTool(toolName);
        if (match === undefined) throw new TypeError(`MCP tool "${toolName}" is unavailable.`);
        const lazyBinding = createLazyCapabilityBinding({
            decl: match.descriptor,
            detailKey: "toolName",
            extensionId: match.extensionId,
            extensions: this.#extensions,
            isExtensionEnabled: this.#isExtensionEnabled,
            resolveInstanceId: this.#resolveInstanceId,
            subjectId: toolName,
            surfaceLabel: "Tool",
        });
        const handler = projectCapabilityObjectToMcp(match.descriptor, lazyBinding).get(toolName);
        if (handler === undefined)
            throw new TypeError(`Capability MCP tool "${toolName}" has no projected binding.`);
        return validateToolResult(
            await handler(
                input as ExtensionJsonValue,
                Object.freeze({ ...context, signal: signal ?? new AbortController().signal }),
            ),
            toolName,
        );
    }

    #definitions(): ToolDefinition[] {
        const seen = new Set<string>(),
            defs: ToolDefinition[] = [];
        for (const registration of this.#extensions.listDeclarations(capabilityObjects.id)) {
            if (!isCanonicalCapabilityRegistration(registration)) continue;
            for (const mcpTool of compileCapabilityToMcpTools(registration.declaration)) {
                if (seen.has(mcpTool.id))
                    throw new Error(
                        `Duplicate MCP tool name "${mcpTool.id}" declared by extension "${registration.extensionId}".`,
                    );
                seen.add(mcpTool.id);
                defs.push(toolDefinition(registration.extensionId, mcpTool));
            }
        }
        return defs;
    }

    #findCapabilityTool(
        toolName: string,
    ):
        | { readonly descriptor: CanonicalCapabilityObjectDescriptor; readonly extensionId: string }
        | undefined {
        for (const registration of this.#extensions.listDeclarations(capabilityObjects.id)) {
            if (
                isCanonicalCapabilityRegistration(registration) &&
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

function toolDefinition(extensionId: string, d: McpToolDeclaration): ToolDefinition {
    const annotations = Input.compact({
        destructiveHint: d.destructiveHint,
        idempotentHint: d.idempotentHint,
        openWorldHint: d.openWorldHint,
        readOnlyHint: d.readOnlyHint,
    });
    const mcp = Input.compact({
        activity: d.activity,
        annotations: Object.keys(annotations).length === 0 ? undefined : annotations,
        extensionTool: true,
        invoked: d.invoked,
        invoking: d.invoking,
        preserveInputDescriptions: true,
        title: d.title,
    });
    return {
        _meta: { devshell: { extensionId, mcp } },
        description: d.description,
        group: d.id.slice(0, d.id.indexOf("_")),
        inputSchema: d.inputSchema as JsonValue,
        name: d.id,
        outputSchema: d.outputSchema as JsonValue,
        requiredCapabilities: [],
    };
}

function validateToolResult(value: unknown, toolName: string): McpToolResult {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        throw new TypeError(`MCP tool ${toolName} result must be an object.`);
    const result = value as Partial<McpToolResult>;
    if (!("structuredContent" in result))
        throw new TypeError(`MCP tool ${toolName} result must include structuredContent.`);
    if (result.isError !== undefined && typeof result.isError !== "boolean")
        throw new TypeError(`MCP tool ${toolName} result isError must be a boolean.`);
    let totalBytes = Buffer.byteLength(JSON.stringify(result.structuredContent) ?? "", "utf8");
    const content =
        result.content === undefined
            ? undefined
            : (() => {
                  if (!Array.isArray(result.content))
                      throw new TypeError(
                          `MCP tool ${toolName} result content must contain valid text or image entries.`,
                      );
                  return Object.freeze(
                      result.content.map((entry) => {
                          if (
                              typeof entry === "object" &&
                              entry !== null &&
                              entry.type === "text" &&
                              typeof entry.text === "string"
                          ) {
                              totalBytes += Buffer.byteLength(entry.text, "utf8");
                              return Object.freeze({ text: entry.text, type: "text" as const });
                          }
                          if (
                              typeof entry === "object" &&
                              entry !== null &&
                              entry.type === "image" &&
                              typeof entry.data === "string" &&
                              entry.data.length > 0 &&
                              entry.data.length <= MAX_EXTENSION_RESULT_BYTES &&
                              typeof entry.mediaType === "string" &&
                              IMAGE_MEDIA_TYPE_PATTERN.test(entry.mediaType)
                          ) {
                              totalBytes +=
                                  Buffer.byteLength(entry.data, "utf8") +
                                  Buffer.byteLength(entry.mediaType, "utf8");
                              return Object.freeze({
                                  data: entry.data,
                                  mediaType: entry.mediaType,
                                  type: "image" as const,
                              });
                          }
                          throw new TypeError(
                              `MCP tool ${toolName} result content must contain valid text or image entries.`,
                          );
                      }),
                  );
              })();
    if (totalBytes > MAX_EXTENSION_RESULT_BYTES)
        throw new RangeError(
            `MCP tool ${toolName} result exceeds the ${MAX_EXTENSION_RESULT_BYTES}-byte transport payload limit.`,
        );
    return Object.freeze({
        ...(content === undefined ? {} : { content }),
        ...(result.isError === undefined ? {} : { isError: result.isError }),
        structuredContent: result.structuredContent as ExtensionJsonValue,
    });
}

function toolPresentation(result: McpToolResult): ToolCallPresentation | undefined {
    if (result.content === undefined && result.isError === undefined) return undefined;
    return {
        ...(result.content === undefined
            ? {}
            : {
                  content: result.content.map((entry) =>
                      entry.type === "text"
                          ? { text: entry.text, type: "text" as const }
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
