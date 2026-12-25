import type { IncomingMessage, ServerResponse } from "node:http";

import { toNodeHandler, type NodeMcpRequestHandler } from "@modelcontextprotocol/node";
import {
    createMcpHandler,
    InMemoryServerEventBus,
    ProtocolError,
    ProtocolErrorCode,
    Server,
    type McpHttpHandler,
    type Tool,
} from "@modelcontextprotocol/server";
import {
    projectAgentModelToolResult,
    readToolCallErrorPayload,
    toRemoteErrorBody,
    type RemoteErrorBody,
    type JsonValue,
} from "@portable-devshell/shared";

import { McpToolSchemaUnavailableError } from "./tool/Schema.js";
import { MCP_APPS_EXTENSION_ID } from "./extension/Contract.js";
import { McpEndpoint } from "./Endpoint.js";
import { getMcpModePolicy } from "./ModePolicy.js";
import { McpNativeToolResult, type McpEndpointResult } from "./call/Boundary.js";
import {
    projectMcpModelOutput,
    resolveToolOutputBudget,
    validateMcpModelOutputBudget,
    type McpModelOutputBudget,
} from "./call/ModelOutput.js";

function requiresStreamingResponse(
    body: JsonValue | undefined,
    request?: IncomingMessage,
): boolean {
    if (body === undefined || body === null || typeof body !== "object" || Array.isArray(body))
        return false;
    if (body.method !== "tools/call") return false;
    const accept = request?.headers.accept;
    const acceptText = Array.isArray(accept) ? accept.join(",") : accept;
    if (
        typeof acceptText === "string" &&
        acceptText.trim().length > 0 &&
        !acceptText.toLowerCase().includes("text/event-stream") &&
        !acceptText.includes("*/*")
    ) {
        return false;
    }
    const params = body.params;
    if (params === null || typeof params !== "object" || Array.isArray(params)) return true;
    // Bootstrap is inexpensive. Every other ToolCall may block on Worker,
    // network or Hook, and needs early response headers plus SSE keepalive.
    return params.name !== "environ_info";
}

export class McpEndpointBinding {
    readonly #handler: McpHttpHandler;
    readonly #nodeHandler: NodeMcpRequestHandler;
    readonly #streamHandler: McpHttpHandler;
    readonly #streamNodeHandler: NodeMcpRequestHandler;
    readonly #serverVersion: string;
    readonly #endpoint: McpEndpoint;
    readonly #modelOutput: McpModelOutputBudget;

    constructor(
        endpoint: McpEndpoint,
        serverVersion = "0.0.0",
        modelOutput: McpModelOutputBudget = {},
    ) {
        validateMcpModelOutputBudget(modelOutput);
        this.#serverVersion = serverVersion;
        this.#endpoint = endpoint;
        this.#modelOutput = modelOutput;
        // Both response handlers on this route share a bus so subscriptions and tool calls
        // remain on the same notification stream across both handlers.
        const bus = new InMemoryServerEventBus();
        const common = {
            bus,
            keepAliveMs: 15_000,
            // Keep the 2026 stateless envelope path while serving earlier
            // handshake revisions through the SDK's Streamable HTTP fallback.
            legacy: "stateless" as const,
        };
        this.#handler = createMcpHandler(() => this.#createServer(), {
            ...common,
            responseMode: "auto",
        });
        this.#streamHandler = createMcpHandler(() => this.#createServer(), {
            ...common,
            // The Node adapter flushes headers with the first body frame.
            // Send a prompt heartbeat even if a long call emits no progress.
            keepAliveMs: 1_000,
            responseMode: "sse",
        });
        this.#nodeHandler = toNodeHandler(this.#handler);
        this.#streamNodeHandler = toNodeHandler(this.#streamHandler);
    }

    get instanceName(): string {
        return this.#endpoint.instanceName;
    }

    async handleRequest(
        request: IncomingMessage,
        response: ServerResponse,
        body?: JsonValue,
    ): Promise<void> {
        await (
            requiresStreamingResponse(body, request) ? this.#streamNodeHandler : this.#nodeHandler
        )(request, response, body);
    }

    #createServer(): Server {
        const endpoint = this.#endpoint;
        const modePolicy = getMcpModePolicy(endpoint.contextMode);
        const mirrorStructuredText =
            modePolicy.resultFormat !== "structured" || !endpoint.hasAppResources();
        // A structured result mirrored as text spends the same budget twice.
        const grepPageBytes = Math.floor(
            resolveToolOutputBudget("file_grep", this.#modelOutput).maxBytes /
                (modePolicy.resultFormat === "structured" && mirrorStructuredText ? 2 : 1),
        );
        const resources = endpoint.listResources();
        const appResources = endpoint.hasAppResources();
        const server = new Server(
            {
                name: "portable-devshell-mcp",
                version: this.#serverVersion,
            },
            {
                instructions: modePolicy.instructions,
                capabilities: {
                    ...(appResources ? { extensions: { [MCP_APPS_EXTENSION_ID]: {} } } : {}),
                    ...(resources.length > 0 ? { resources: {} } : {}),
                    tools: {},
                },
            },
        );

        if (resources.length > 0) {
            server.setRequestHandler("resources/list", async () => ({
                resources: [...resources],
            }));

            server.setRequestHandler("resources/read", async (request) => {
                const content = await endpoint.readResource(request.params.uri);
                if (content === undefined) {
                    throw new ProtocolError(
                        ProtocolErrorCode.InvalidParams,
                        `Unknown resource: ${request.params.uri}`,
                    );
                }
                return {
                    contents: [
                        {
                            ...(content._meta === undefined ? {} : { _meta: content._meta }),
                            mimeType: content.mimeType,
                            text: content.text,
                            uri: content.uri,
                        },
                    ],
                };
            });
        }

        server.setRequestHandler("tools/list", async () => {
            try {
                return {
                    tools: endpoint.listTools().map(toProtocolTool),
                };
            } catch (error) {
                throw toMcpError(error);
            }
        });

        server.setRequestHandler("tools/call", async (request, ctx) => {
            try {
                const requestMeta = readRequestMeta(request.params._meta);
                const progressToken = readProgressToken(requestMeta);
                let progressSeq = 0;
                let progressTail = Promise.resolve();
                const onProgress =
                    progressToken === undefined
                        ? undefined
                        : (payload: JsonValue) => {
                              const progress = ++progressSeq;
                              const message = formatProgressMessage(payload);
                              progressTail = progressTail
                                  .then(() =>
                                      ctx.mcpReq.notify({
                                          method: "notifications/progress",
                                          params: {
                                              progressToken,
                                              progress,
                                              ...(message === undefined ? {} : { message }),
                                          },
                                      }),
                                  )
                                  .catch(() => undefined);
                          };
                const context = {
                    ...(request.params.name === "file_grep" ? { grepPageBytes } : {}),
                    principal: readPrincipal(ctx.http?.authInfo),
                    ...(requestMeta === undefined ? {} : { requestMeta }),
                    requestId: toRequestId(ctx.mcpReq.id),
                };
                const result = await endpoint.callTool(
                    request.params.name,
                    (request.params.arguments ?? {}) as JsonValue,
                    context,
                    ctx.mcpReq.signal,
                    onProgress,
                );
                await progressTail;
                if (modePolicy.resultFormat === "lightweight") {
                    return toLightweightCallToolResult(
                        request.params.name,
                        result,
                        this.#modelOutput,
                    );
                }
                return toCallToolResult(
                    projectMcpModelOutput(
                        request.params.name,
                        result,
                        this.#modelOutput,
                        mirrorStructuredText,
                    ),
                    mirrorStructuredText,
                );
            } catch (error) {
                throw toMcpError(error);
            }
        });

        return server;
    }
}

function readPrincipal(
    authInfo: { clientId: string; extra?: Record<string, unknown> } | undefined,
): string {
    const subject = authInfo?.extra?.subject;
    if (typeof subject === "string" && subject.length > 0) {
        return subject;
    }
    return authInfo?.clientId ?? "local";
}

function readRequestMeta(meta: unknown): Record<string, unknown> | undefined {
    if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return undefined;
    return meta as Record<string, unknown>;
}

function readProgressToken(meta: Record<string, unknown> | undefined): string | number | undefined {
    const token = meta?.progressToken;
    return typeof token === "string" || typeof token === "number" ? token : undefined;
}

function formatProgressMessage(payload: JsonValue): string | undefined {
    if (typeof payload === "string") {
        const trimmed = payload.trim();
        return trimmed.length > 0 ? trimmed.slice(0, 200) : undefined;
    }
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
    if (typeof payload.message === "string" && payload.message.trim().length > 0)
        return payload.message.trim().slice(0, 200);
    if (payload.termination === "running") {
        const parts: string[] = ["running"];
        if (typeof payload.durationMs === "number" && Number.isFinite(payload.durationMs))
            parts.push(`${Math.round(payload.durationMs / 1000)}s`);
        if (typeof payload.stdoutBytes === "number" && payload.stdoutBytes > 0)
            parts.push(`${payload.stdoutBytes} stdout bytes`);
        if (typeof payload.stderrBytes === "number" && payload.stderrBytes > 0)
            parts.push(`${payload.stderrBytes} stderr bytes`);
        return parts.join(", ");
    }
    return undefined;
}

function toRequestId(value: unknown): string | undefined {
    if (typeof value === "string") {
        return value;
    }

    if (typeof value === "number") {
        return String(value);
    }

    return undefined;
}

function toLightweightCallToolResult(
    toolName: string,
    result: McpEndpointResult,
    policy: McpModelOutputBudget = {},
) {
    const structured = result instanceof McpNativeToolResult ? result.structuredContent : result;
    const isError =
        (result instanceof McpNativeToolResult && result.isError) ||
        (typeof structured === "object" &&
            structured !== null &&
            !Array.isArray(structured) &&
            typeof structured.error === "object" &&
            structured.error !== null &&
            !Array.isArray(structured.error));
    const nativeContent = result instanceof McpNativeToolResult ? result.content : [];
    const nonTextContent = nativeContent.filter((item) => item.type !== "text");
    const { maxBytes } = resolveToolOutputBudget(toolName, policy);
    const projectBounded = (value: JsonValue): string => {
        let charLimit = maxBytes;
        let rendered = "";
        for (let attempt = 0; attempt < 4; attempt++) {
            rendered = projectAgentModelToolResult(toolName, value, { maxCharacters: charLimit });
            const renderedBytes = Buffer.byteLength(rendered, "utf8");
            if (renderedBytes <= maxBytes) return rendered;
            const nextLimit = Math.max(
                1,
                Math.min(charLimit - 1, Math.floor((maxBytes * rendered.length) / renderedBytes)),
            );
            if (nextLimit >= charLimit) break;
            charLimit = nextLimit;
        }
        return trimUtf8Bytes(rendered, maxBytes);
    };
    const projected = projectBounded(structured);
    // Native presentation is authoritative after outbound Rewrite. Retain
    // distinct text alongside the compact structured projection, without
    // restoring structuredContent or duplicating an exact JSON mirror.
    const nativeText = nativeContent.flatMap((item) =>
        item.type === "text" && item.text !== projected && item.text !== JSON.stringify(structured)
            ? [item.text]
            : [],
    );
    const text =
        nativeText.length === 0
            ? projected
            : projectBounded(
                  [structured === null ? "" : projected, ...nativeText].filter(Boolean).join("\n"),
              );
    return {
        content: [...(text.length > 0 ? [{ type: "text" as const, text }] : []), ...nonTextContent],
        isError,
    };
}

function trimUtf8Bytes(text: string, maxBytes: number): string {
    const data = Buffer.from(text, "utf8");
    if (data.length <= maxBytes) return text;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (let removed = 0; removed <= 4 && removed <= maxBytes; removed++) {
        try {
            return decoder.decode(data.subarray(0, maxBytes - removed));
        } catch {
            /* partial UTF-8 sequence */
        }
    }
    return "";
}

function toCallToolResult(result: McpEndpointResult, mirrorStructuredText: boolean) {
    const structured = result instanceof McpNativeToolResult ? result.structuredContent : result;
    const originalContent = result instanceof McpNativeToolResult ? result.content : [];
    const hasText = originalContent.some((entry) => entry.type === "text");
    const content =
        mirrorStructuredText && !hasText
            ? [{ type: "text" as const, text: JSON.stringify(structured) }, ...originalContent]
            : originalContent;
    if (result instanceof McpNativeToolResult) {
        return {
            ...(result._meta === undefined ? {} : { _meta: result._meta }),
            content,
            isError: result.isError,
            structuredContent: result.structuredContent,
        };
    }
    return {
        content,
        isError: false,
        structuredContent: result,
    };
}

function toMcpError(error: unknown): ProtocolError {
    const body = toRemoteErrorBody(error);
    const payload = readToolCallErrorPayload(error);
    const comment = readToolCallComments(payload);
    const recovery = readToolCallRecovery(payload);
    if (error instanceof McpToolSchemaUnavailableError) {
        return new ProtocolError(-32002, error.message, {
            code: error.code,
            ...(comment === undefined ? {} : { comment }),
            ...recovery,
        });
    }

    if (body?.code === "core.instanceNotReady") {
        const sanitized = sanitizeErrorBody(body);

        return new ProtocolError(-32001, "Instance not ready.", {
            ...sanitized,
            code: "mcp.instanceNotReady",
            ...(comment === undefined ? {} : { comment }),
            ...recovery,
        });
    }

    if (body !== undefined) {
        return new ProtocolError(
            isCorrectableToolError(body.code)
                ? ProtocolErrorCode.InvalidParams
                : ProtocolErrorCode.InternalError,
            body.message,
            {
                ...sanitizeErrorBody(body),
                ...(comment === undefined ? {} : { comment }),
                ...recovery,
            },
        );
    }

    if (error instanceof Error) {
        return new ProtocolError(ProtocolErrorCode.InternalError, error.message, {
            ...(comment === undefined ? {} : { comment }),
            ...recovery,
        });
    }

    return new ProtocolError(ProtocolErrorCode.InternalError, "Unknown MCP error.", {
        ...(comment === undefined ? {} : { comment }),
        ...recovery,
    });
}

function isCorrectableToolError(code: string): boolean {
    return (
        code === "tool.invalidArguments" ||
        code === "rpc.invalidParams" ||
        code === "control.invalidTarget" ||
        code === "control.codeEvalInvalid" ||
        code === "mcp.contextInvalid" ||
        code === "mcp.contextExpired" ||
        code === "mcp.contextWorkspaceRequired" ||
        code.startsWith("file.invalid") ||
        code === "file.unreadRange" ||
        code === "file.snapshotRequired" ||
        code === "file.patchAmbiguous" ||
        code === "file.patchNotFound" ||
        code === "file.patchOverlap" ||
        code === "file.emptyOperation" ||
        code === "file.tooManyOperations" ||
        code === "file.literalDiffBody" ||
        code === "file.notFound" ||
        code === "file.alreadyExists" ||
        code === "file.isDirectory" ||
        code === "file.notDirectory" ||
        code === "file.notText" ||
        code === "file.outlineUnavailable" ||
        code === "file.imageUnavailable" ||
        code === "file.imageBatchLimitExceeded" ||
        code === "file.outputTooLarge" ||
        code === "bash.invalidCwd" ||
        code === "bash.invalidCommand" ||
        code === "process.notFound" ||
        code === "process.notTerminal" ||
        code === "process.notPipe" ||
        code === "process.stdinClosed" ||
        code === "process.exited" ||
        code === "process.controlOwned" ||
        code === "process.staleCursor"
    );
}

function readToolCallRecovery(payload: JsonValue | undefined): Record<string, JsonValue> {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return {};
    return {
        ...(typeof payload.commentPath === "string" ? { commentPath: payload.commentPath } : {}),
        ...(typeof payload.commentInstance === "string"
            ? { commentInstance: payload.commentInstance }
            : {}),
        ...(typeof payload.commentBytes === "number" ? { commentBytes: payload.commentBytes } : {}),
        ...(typeof payload.commentExpiresAtMs === "number"
            ? { commentExpiresAtMs: payload.commentExpiresAtMs }
            : {}),
    };
}

function readToolCallComments(payload: JsonValue | undefined): readonly string[] | undefined {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
    const comment = payload.comment;
    if (!Array.isArray(comment)) return undefined;
    const entries = comment.filter(
        (entry): entry is string => typeof entry === "string" && entry.length > 0,
    );
    return entries.length === 0 ? undefined : entries;
}

function toProtocolTool(tool: ReturnType<McpEndpoint["listTools"]>[number]): Tool {
    if (
        typeof tool.inputSchema !== "object" ||
        tool.inputSchema === null ||
        Array.isArray(tool.inputSchema) ||
        tool.inputSchema.type !== "object"
    ) {
        throw new McpToolSchemaUnavailableError(tool.name);
    }
    return tool as unknown as Tool;
}

function sanitizeErrorBody(body: RemoteErrorBody): Record<string, JsonValue> {
    return {
        code: body.code,
        ...(body.cause === undefined ? {} : { cause: sanitizeErrorBody(body.cause) }),
        ...(body.details === undefined ? {} : { details: sanitizeDetails(body.details) }),
        message: body.message,
        retryable: body.retryable,
    };
}

function sanitizeDetails(details: JsonValue): JsonValue {
    if (Array.isArray(details)) {
        return details.map((entry) => sanitizeDetails(entry)) as JsonValue;
    }

    if (typeof details !== "object" || details === null) {
        return details;
    }

    const candidate = details as Record<string, JsonValue>;
    const filtered = Object.entries(candidate).filter(([key]) => {
        return (
            key !== "activeCtxId" &&
            key !== "command" &&
            key !== "commandDisplay" &&
            key !== "createdByCtxId" &&
            key !== "ctxId" &&
            key !== "cwd" &&
            key !== "stderrTail" &&
            key !== "stdoutTail"
        );
    });

    return Object.fromEntries(
        filtered.map(([key, value]) => [key, sanitizeDetails(value)]),
    ) as JsonValue;
}
