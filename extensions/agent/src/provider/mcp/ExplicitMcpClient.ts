import type { JsonValue } from "@portable-devshell/shared";

export interface UpstreamMcpTool {
    readonly _meta?: JsonValue;
    readonly description?: string;
    readonly inputSchema: JsonValue;
    readonly name: string;
}

export interface UpstreamMcpContentBlock {
    readonly [key: string]: unknown;
    readonly text?: string;
    readonly type: string;
}

export interface UpstreamMcpCallResult {
    readonly content: readonly UpstreamMcpContentBlock[];
    readonly isError?: boolean;
    readonly structuredContent?: JsonValue;
}

export interface ExplicitMcpClientOptions {
    readonly headers?: Readonly<Record<string, string>>;
    readonly token?: string;
    readonly url: string;
}

export class UpstreamMcpRpcError extends Error {
    readonly code: number;
    readonly data?: JsonValue;

    constructor(code: number, message: string, data?: JsonValue) {
        super(message);
        this.name = "UpstreamMcpRpcError";
        this.code = code;
        if (data !== undefined) this.data = data;
    }

    get remoteCode(): string | undefined {
        if (
            typeof this.data === "object" &&
            this.data !== null &&
            !Array.isArray(this.data) &&
            typeof this.data.code === "string"
        ) {
            return this.data.code;
        }
        return undefined;
    }
}

export interface ExplicitMcpClientLike {
    initialize(signal?: AbortSignal): Promise<void>;
    listTools(signal?: AbortSignal): Promise<readonly UpstreamMcpTool[]>;
    callTool(
        name: string,
        args: Record<string, JsonValue>,
        signal?: AbortSignal,
    ): Promise<UpstreamMcpCallResult>;
}

/**
 * Minimal Streamable HTTP MCP client targeting a DevShell `/<instance>/mcp/explicit`
 * endpoint (local or remote). Parses both JSON and SSE responses without
 * requiring stateful protocol sessions.
 */
export class ExplicitMcpClient implements ExplicitMcpClientLike {
    readonly #url: string;
    readonly #headers: Record<string, string>;
    #nextId = 1;
    #initialized = false;

    constructor(options: ExplicitMcpClientOptions) {
        this.#url = options.url;
        this.#headers = {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            ...(options.token === undefined || options.token.length === 0
                ? {}
                : { authorization: `Bearer ${options.token}` }),
            ...(options.headers ?? {}),
        };
    }

    get url(): string {
        return this.#url;
    }

    async initialize(signal?: AbortSignal): Promise<void> {
        if (this.#initialized) return;
        await this.#rpc(
            "initialize",
            {
                capabilities: {},
                clientInfo: {
                    name: "portable-devshell-agent-shim",
                    version: "0.1.3",
                },
                protocolVersion: "2025-03-26",
            },
            signal,
        );
        this.#initialized = true;
    }

    async listTools(signal?: AbortSignal): Promise<readonly UpstreamMcpTool[]> {
        await this.initialize(signal);
        const result = await this.#rpc("tools/list", {}, signal);
        if (
            typeof result !== "object" ||
            result === null ||
            Array.isArray(result) ||
            !Array.isArray(result.tools)
        ) {
            throw new Error("Upstream MCP tools/list returned an invalid payload.");
        }
        return (result.tools as unknown[]).filter(isUpstreamTool);
    }

    async callTool(
        name: string,
        args: Record<string, JsonValue>,
        signal?: AbortSignal,
    ): Promise<UpstreamMcpCallResult> {
        await this.initialize(signal);
        const result = await this.#rpc(
            "tools/call",
            { arguments: args, name },
            signal,
        );
        if (typeof result !== "object" || result === null || Array.isArray(result)) {
            throw new Error(`Upstream MCP tools/call (${name}) returned an invalid payload.`);
        }
        const content = Array.isArray(result.content)
            ? (result.content as unknown as UpstreamMcpContentBlock[])
            : [];
        const isError = result.isError === true;
        const structuredContent =
            "structuredContent" in result
                ? (result.structuredContent as JsonValue)
                : undefined;
        return {
            content,
            ...(isError ? { isError: true } : {}),
            ...(structuredContent === undefined ? {} : { structuredContent }),
        };
    }

    async #rpc(
        method: string,
        params: Record<string, JsonValue>,
        signal?: AbortSignal,
    ): Promise<JsonValue> {
        const id = this.#nextId++;
        const response = await fetch(this.#url, {
            body: JSON.stringify({ id, jsonrpc: "2.0", method, params }),
            headers: this.#headers,
            method: "POST",
            ...(signal === undefined ? {} : { signal }),
        });
        const bodyText = await response.text();
        if (!response.ok) {
            throw new Error(
                `Upstream MCP HTTP ${response.status} on ${method}: ${bodyText.slice(0, 400)}`,
            );
        }
        const message = parseRpcPayload(
            response.headers.get("content-type") ?? "",
            bodyText,
            id,
        );
        if (message.error !== undefined) {
            throw new UpstreamMcpRpcError(
                typeof message.error.code === "number" ? message.error.code : -32603,
                typeof message.error.message === "string"
                    ? message.error.message
                    : "Upstream MCP error.",
                message.error.data,
            );
        }
        return message.result ?? null;
    }
}

export function extractContextIdFromToolResult(
    result: UpstreamMcpCallResult,
): string | undefined {
    const structured = result.structuredContent;
    if (
        typeof structured === "object" &&
        structured !== null &&
        !Array.isArray(structured) &&
        typeof structured.ctxId === "string" &&
        structured.ctxId.trim().length > 0
    ) {
        return structured.ctxId.trim();
    }
    for (const block of result.content) {
        if (block.type !== "text" || typeof block.text !== "string") continue;
        const text = block.text.trim();
        const lineMatch = text.match(/^ctxId=([^\s]+)$/mu);
        if (lineMatch?.[1] !== undefined) return lineMatch[1].trim();
        if (text.startsWith("{")) {
            try {
                const parsed = JSON.parse(text) as unknown;
                if (
                    typeof parsed === "object" &&
                    parsed !== null &&
                    !Array.isArray(parsed) &&
                    typeof (parsed as { ctxId?: unknown }).ctxId === "string"
                ) {
                    const id = (parsed as { ctxId: string }).ctxId.trim();
                    if (id.length > 0) return id;
                }
            } catch {
                // Ignore non-JSON text.
            }
        }
    }
    return undefined;
}

interface JsonRpcEnvelope {
    readonly error?: {
        readonly code?: number;
        readonly data?: JsonValue;
        readonly message?: string;
    };
    readonly id?: number | string | null;
    readonly result?: JsonValue;
}

function parseRpcPayload(
    contentType: string,
    raw: string,
    expectedId: number,
): JsonRpcEnvelope {
    const trimmed = raw.trim();
    if (contentType.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
        let lastEnvelope: JsonRpcEnvelope | undefined;
        let dataLines: string[] = [];
        const flush = () => {
            if (dataLines.length === 0) return;
            const joined = dataLines.join("\n").trim();
            dataLines = [];
            if (joined.length === 0) return;
            try {
                const parsed = JSON.parse(joined) as JsonRpcEnvelope;
                if (parsed !== null && typeof parsed === "object") {
                    if (parsed.id === expectedId) lastEnvelope = parsed;
                    else if (
                        lastEnvelope === undefined &&
                        (parsed.result !== undefined || parsed.error !== undefined)
                    ) {
                        lastEnvelope = parsed;
                    }
                }
            } catch {
                // Ignore non-JSON SSE keepalive frames.
            }
        };
        for (const line of raw.split(/\r?\n/u)) {
            if (line.length === 0) {
                flush();
                continue;
            }
            if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).trimStart());
            }
        }
        flush();
        if (lastEnvelope === undefined) {
            throw new Error("Upstream MCP SSE response contained no JSON-RPC result.");
        }
        return lastEnvelope;
    }
    if (trimmed.length === 0) {
        throw new Error("Upstream MCP returned an empty HTTP body.");
    }
    return JSON.parse(trimmed) as JsonRpcEnvelope;
}

function isUpstreamTool(value: unknown): value is UpstreamMcpTool {
    return (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        typeof (value as { name?: unknown }).name === "string" &&
        typeof (value as { inputSchema?: unknown }).inputSchema === "object" &&
        (value as { inputSchema?: unknown }).inputSchema !== null
    );
}
