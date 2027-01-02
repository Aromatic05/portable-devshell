import { randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, join, resolve, sep } from "node:path";

import {
    compactObject,
    evaluatePolicy,
    type JsonValue,
    type PermissionRule,
} from "@portable-devshell/harness-contracts";
import {
    truncateOutputHeadTail,
    type DriverInteractionRequest,
    type DriverInteractionResolution,
    type DriverToolDescriptor,
    type DriverToolExecutor,
} from "@portable-devshell/harness-driver-core";

import { parseRequestUrl } from "../../base/index.js";
import {
    TOOL_CALL_NAME,
    TOOL_SEARCH_NAME,
    ToolRegistry,
    type McpScope,
    type ScopeToolListing,
} from "./ToolRegistry.js";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "devshell-harness", version: "2.0.0" } as const;
const MAX_MCP_BODY_BYTES = 16 * 1024 * 1024;

export type DynamicToolsRefresher = (scope: McpScope, signal?: AbortSignal) => Promise<void>;

export type PermissionRuleResolver = (scope: McpScope) => readonly PermissionRule[];

export type McpInteractionRequester = (
    threadId: string,
    req: DriverInteractionRequest,
    signal: AbortSignal,
) => Promise<DriverInteractionResolution>;

export interface McpGatewayOptions {
    readonly registry: ToolRegistry;
    readonly resolvePermissionRules?: PermissionRuleResolver;
    readonly requestInteraction?: McpInteractionRequester;
    readonly refreshDynamicTools?: DynamicToolsRefresher;
    readonly bridgeBaseUrl?: string;
    readonly maxOutputChars?: number;
    readonly artifactDir?: string;
}

export type AllocateMcpScopeInput = Omit<McpScope, "scopeId" | "token"> & {
    readonly scopeId?: string;
    readonly token?: string;
};

export type UpdateMcpScopePatch = Partial<
    Omit<McpScope, "scopeId" | "token" | "threadId" | "sessionId" | "projectId">
>;

export interface ExecutedToolResult {
    readonly output: string;
    readonly structured?: JsonValue;
    readonly isError?: boolean;
    readonly truncated?: boolean;
    readonly artifactPath?: string;
}

interface JsonRpcRequest {
    readonly id?: string | number | null;
    readonly method: string;
    readonly params?: unknown;
}

interface SseSink {
    send(payload: string): void;
    close(): void;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
    if (!isObjectRecord(value) || typeof value.method !== "string") return false;
    const id = value.id;
    return id === undefined || id === null || typeof id === "string" || typeof id === "number";
}

function collectPathStrings(value: unknown, out: string[]): void {
    if (typeof value === "string" && value.trim()) {
        out.push(value.trim());
    } else if (Array.isArray(value)) {
        for (const entry of value) collectPathStrings(entry, out);
    } else if (isObjectRecord(value)) {
        for (const key of ["path", "filePath", "targetPath", "cwd"]) {
            collectPathStrings(value[key], out);
        }
    }
}

function resolveRealAncestor(targetPath: string): string {
    const abs = resolve(targetPath);
    let current = abs;
    const tail: string[] = [];
    while (true) {
        try {
            const real = realpathSync(current);
            return tail.length > 0 ? join(real, ...tail.reverse()) : real;
        } catch {
            const parent = dirname(current);
            if (parent === current) return abs;
            tail.push(basename(current));
            current = parent;
        }
    }
}

function isPathOutsideWorkspace(workspacePath: string | undefined, input: JsonValue): boolean {
    if (!workspacePath || !isObjectRecord(input)) return false;
    const candidates: string[] = [];
    for (const key of ["path", "filePath", "targetPath", "cwd", "paths", "files"]) {
        collectPathStrings(input[key], candidates);
    }
    if (candidates.length === 0) return false;
    const ws = resolveRealAncestor(workspacePath);
    return candidates.some((raw) => {
        const target = resolveRealAncestor(resolve(ws, raw));
        return target !== ws && !target.startsWith(`${ws}${sep}`);
    });
}

function isRemoteDevShellCall(toolName: string, scope: McpScope, input: JsonValue): boolean {
    if (!toolName.toLowerCase().startsWith("ds_")) return false;
    if (scope.isRemotePrimaryWorkspace) return true;
    if (isObjectRecord(input) && typeof input.instance === "string") {
        const inst = input.instance.trim().toLowerCase();
        if (inst && inst !== "local") return true;
    }
    return false;
}

function signatureOfListing(listing: ScopeToolListing): string {
    return `${listing.exposureMode}:${listing.exposedTools.map((t) => t.name).join(",")}`;
}

function extractBearerToken(
    authHeader: string | null | undefined,
    tokenHeader: string | null | undefined,
    url: URL,
): string | undefined {
    const match = authHeader ? /^Bearer\s+(.+)$/iu.exec(authHeader.trim()) : null;
    return (
        match?.[1]?.trim() ||
        tokenHeader?.trim() ||
        url.searchParams.get("token")?.trim() ||
        undefined
    );
}

function jsonResponse(
    body: unknown,
    status = 200,
    extraHeaders?: Record<string, string>,
): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...extraHeaders },
    });
}

function rpcError(id: string | number | null | undefined, code: number, message: string) {
    return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function rpcResult(id: string | number | null | undefined, result: unknown) {
    return { jsonrpc: "2.0", id: id ?? null, result };
}

function errorToolResult(error: string, message: string): ExecutedToolResult {
    return { output: JSON.stringify({ error, message }), isError: true };
}

/**
 * HTTP Streamable MCP gateway (`/mcp/bridge`) and unified tool execution boundary.
 * - Fixed per-`LiveThread` `mcpScope` (allocated once, revoked only on evict/close, R01).
 * - Implements `/b5fp2755/main` 4-driver × cold/hot tiering matrix (R23).
 * - Evaluates pure `evaluatePolicy(...)` on EVERY tool call (MCP + `driver-native`, R40).
 * - Compact JSON output + head/tail truncation via `truncateOutputHeadTail`.
 */
export class McpGateway {
    readonly registry: ToolRegistry;
    private resolvePermissionRules: PermissionRuleResolver;
    private hasCustomPermissionResolver: boolean;
    private requestInteraction?: McpInteractionRequester;
    private refreshDynamicToolsFn?: DynamicToolsRefresher;
    private bridgeBaseUrl: string;
    private readonly maxOutputChars: number;
    private readonly artifactDir?: string;

    private readonly scopesById = new Map<string, McpScope>();
    private readonly scopeIdByToken = new Map<string, string>();
    private readonly sseStreams = new Map<string, Set<SseSink>>();
    private readonly unsubRegistry: () => void;

    constructor(options: McpGatewayOptions) {
        this.registry = options.registry;
        this.hasCustomPermissionResolver = options.resolvePermissionRules !== undefined;
        this.resolvePermissionRules = options.resolvePermissionRules ?? (() => []);
        this.requestInteraction = options.requestInteraction;
        this.refreshDynamicToolsFn = options.refreshDynamicTools;
        this.bridgeBaseUrl = options.bridgeBaseUrl ?? "http://127.0.0.1:0/mcp/bridge";
        this.maxOutputChars = options.maxOutputChars ?? 16_000;
        this.artifactDir = options.artifactDir;
        this.unsubRegistry = this.registry.onChange(() => {
            for (const scopeId of this.scopesById.keys()) this.emitToolsListChanged(scopeId);
        });
    }

    setPermissionRuleResolver(resolver: PermissionRuleResolver, onlyIfDefault = false): void {
        if (onlyIfDefault && this.hasCustomPermissionResolver) return;
        this.resolvePermissionRules = resolver;
        this.hasCustomPermissionResolver = !onlyIfDefault;
    }

    setBridgeBaseUrl(url: string): void {
        this.bridgeBaseUrl = url;
    }

    getBridgeUrl(): string {
        return this.bridgeBaseUrl;
    }

    setRefreshToolsHandler(refresher: DynamicToolsRefresher | undefined): void {
        this.refreshDynamicToolsFn = refresher;
    }

    async refreshDynamicTools(scope: McpScope, signal?: AbortSignal): Promise<void> {
        if (!this.refreshDynamicToolsFn) return;
        await this.refreshDynamicToolsFn(scope, signal).catch(() => {});
    }

    setInteractionHandlers(handlers: {
        readonly requestInteraction?: McpInteractionRequester;
    }): void {
        if (handlers.requestInteraction !== undefined) {
            this.requestInteraction = handlers.requestInteraction;
        }
    }

    allocateScope(input: AllocateMcpScopeInput): McpScope {
        const scopeId = input.scopeId?.trim() || `mcp_${randomUUID().slice(0, 12)}`;
        const token = input.token?.trim() || randomBytes(24).toString("hex");
        const scope: McpScope = { ...input, scopeId, token };
        this.scopesById.set(scopeId, scope);
        this.scopeIdByToken.set(token, scopeId);
        return scope;
    }

    getScope(scopeId: string): McpScope | undefined {
        return this.scopesById.get(scopeId);
    }

    getScopeByToken(token: string): McpScope | undefined {
        const scopeId = this.scopeIdByToken.get(token);
        return scopeId ? this.scopesById.get(scopeId) : undefined;
    }

    updateScope(
        scopeId: string,
        patch: UpdateMcpScopePatch,
    ): { readonly scope: McpScope; readonly toolsChanged: boolean } | undefined {
        const existing = this.scopesById.get(scopeId);
        if (!existing) return undefined;
        const beforeSig = signatureOfListing(this.registry.listToolsForScope(existing));
        const updated: McpScope = { ...existing, ...patch };
        this.scopesById.set(scopeId, updated);
        const toolsChanged =
            beforeSig !== signatureOfListing(this.registry.listToolsForScope(updated));
        if (toolsChanged) this.emitToolsListChanged(scopeId);
        return { scope: updated, toolsChanged };
    }

    revokeScope(scopeId: string): void {
        const existing = this.scopesById.get(scopeId);
        if (!existing) return;
        this.scopesById.delete(scopeId);
        this.scopeIdByToken.delete(existing.token);
        this.closeSseStreams(scopeId);
    }

    listToolsForScopeId(scopeId: string): ScopeToolListing {
        const scope = this.scopesById.get(scopeId);
        if (!scope) throw new Error(`MCP scope "${scopeId}" is not active`);
        return this.registry.listToolsForScope(scope);
    }

    createDriverToolExecutor(scopeId: string): DriverToolExecutor {
        return {
            listTools: (): readonly DriverToolDescriptor[] => {
                const scope = this.scopesById.get(scopeId);
                return scope ? this.registry.listToolsForScope(scope).exposedTools : [];
            },
            callTool: (name, input, signal) => this.executeToolCall(scopeId, name, input, signal),
        };
    }

    /**
     * Unified tool execution path for both `/mcp/bridge` and `driver-native`.
     * Runs pure `evaluatePolicy(...)` on EVERY call (ZERO in-memory `#sessionApproved` bypass).
     */
    async executeToolCall(
        scopeId: string,
        toolName: string,
        rawInput: JsonValue,
        signal: AbortSignal,
    ): Promise<ExecutedToolResult> {
        const scope = this.scopesById.get(scopeId);
        if (!scope) return errorToolResult("mcp.scope_revoked", "Scope revoked.");

        const input = rawInput ?? {};

        // `tool_search` is exempt from boundary.allowedTools / skillAllowedTools so agents can
        // discover allowed deferred tools; explicit boundary.deniedTools still applies.
        if (toolName === TOOL_SEARCH_NAME) {
            await this.refreshDynamicTools(scope, signal);
            const discoveryBoundary = scope.boundary
                ? (compactObject({
                      ...scope.boundary,
                      allowedTools: undefined,
                  }) as typeof scope.boundary)
                : undefined;
            const policy = evaluatePolicy({
                toolName,
                input,
                approvalProfile: scope.approvalProfile,
                rules: this.resolvePermissionRules(scope),
                ...(discoveryBoundary ? { boundary: discoveryBoundary } : {}),
                isReadOnlyTool: true,
            });
            if (policy.decision === "deny") {
                return errorToolResult("policy.denied", policy.reason);
            }
            const obj = isObjectRecord(input) ? input : {};
            const tools = this.registry.searchDeferredTools(
                scope,
                typeof obj.query === "string" ? obj.query : undefined,
                typeof obj.limit === "number" ? obj.limit : undefined,
            );
            return this.formatToolOutput(toolName, undefined, { tools }, false);
        }

        if (toolName === TOOL_CALL_NAME) {
            const obj = isObjectRecord(input) ? input : {};
            const targetName = (
                typeof obj.name === "string"
                    ? obj.name
                    : typeof obj.tool === "string"
                      ? obj.tool
                      : ""
            ).trim();
            if (!targetName || targetName === TOOL_CALL_NAME || targetName === TOOL_SEARCH_NAME) {
                return errorToolResult(
                    "mcp.invalid_params",
                    "tool_call requires a valid target tool name.",
                );
            }
            return this.executeToolCall(
                scopeId,
                targetName,
                (obj.arguments ?? obj.input ?? {}) as JsonValue,
                signal,
            );
        }

        let spec = this.registry.getTool(toolName);
        if (!spec && toolName.startsWith("ds_")) {
            await this.refreshDynamicTools(scope, signal);
            spec = this.registry.getTool(toolName);
        }
        if (!spec) return errorToolResult("mcp.tool_not_found", `Unknown tool "${toolName}".`);
        if (!this.registry.isToolAvailable(spec, scope)) {
            return errorToolResult(
                "policy.denied",
                spec.name === "ds_code_eval"
                    ? "Programmatic tool calling (ds_code_eval) is disabled for this scope."
                    : `Tool "${spec.name}" is not available for this scope.`,
            );
        }

        const rawBindingId =
            isObjectRecord(input) && typeof input.bindingId === "string"
                ? input.bindingId.trim()
                : "";
        const hasMedia =
            isObjectRecord(input) &&
            ((typeof input.mediaPath === "string" && input.mediaPath.trim().length > 0) ||
                (typeof input.mediaRef === "string" && input.mediaRef.trim().length > 0));
        const isInBandChatReply =
            (spec.name === "chat_send" || spec.name === "chat_react") &&
            !hasMedia &&
            Boolean(scope.originBindingId) &&
            (!rawBindingId || rawBindingId === scope.originBindingId);

        const toolAction =
            isObjectRecord(input) && typeof input.action === "string"
                ? input.action.trim().toLowerCase()
                : "";
        const memoryLayer =
            isObjectRecord(input) && input.layer === "passive" ? "passive" : "active";
        const memoryScope =
            isObjectRecord(input) && typeof input.scope === "string"
                ? input.scope.trim().toLowerCase()
                : "";
        const hasExplicitId =
            isObjectRecord(input) && typeof input.id === "string" && input.id.trim().length > 0;
        const isIsolatedSessionMemory = Boolean(scope.memoryScopeId?.startsWith("session:"));
        const isSessionLocalLowRisk =
            (spec.name === "board" && (toolAction === "post" || toolAction === "delete")) ||
            (spec.name === "memory" &&
                (toolAction === "upsert" || toolAction === "delete") &&
                (memoryLayer === "passive" ||
                    (isIsolatedSessionMemory &&
                        memoryScope !== "global" &&
                        memoryScope !== "project") ||
                    (!isIsolatedSessionMemory &&
                        toolAction === "upsert" &&
                        !hasExplicitId &&
                        (memoryScope === "session" || memoryScope === "thread"))));

        const policy = evaluatePolicy({
            toolName: spec.name,
            input,
            approvalProfile: scope.approvalProfile,
            rules: this.resolvePermissionRules(scope),
            boundary: scope.boundary,
            skillAllowedTools: scope.skillAllowedTools,
            ...(spec.readOnly !== undefined ? { isReadOnlyTool: spec.readOnly } : {}),
            ...(isInBandChatReply ? { isInBandChatReply: true } : {}),
            ...(isSessionLocalLowRisk ? { isSessionLocalLowRisk: true } : {}),
            outsideWorkspace: isPathOutsideWorkspace(scope.workspacePath, input),
            remoteInstance: isRemoteDevShellCall(spec.name, scope, input),
        });

        if (policy.decision === "deny") {
            return errorToolResult("policy.denied", policy.reason);
        }

        if (policy.decision === "ask") {
            if (!this.requestInteraction) {
                return errorToolResult("policy.approval_required", policy.reason);
            }
            const resolution = await this.requestInteraction(
                scope.threadId,
                {
                    kind: "approval",
                    toolName: spec.name,
                    toolInput: input,
                    title: `Approve ${spec.name}`,
                    description: policy.reason,
                },
                signal,
            );
            const decision = resolution.decision;
            if (
                decision !== "allow" &&
                decision !== "allow_session" &&
                decision !== "allow_project"
            ) {
                return errorToolResult("policy.denied", "Tool execution denied by user.");
            }
        }

        try {
            const res = await spec.execute(input, {
                scope,
                signal,
                ...(this.requestInteraction
                    ? {
                          requestInteraction: (req) =>
                              this.requestInteraction!(scope.threadId, req, signal),
                      }
                    : {}),
            });
            return this.formatToolOutput(spec.name, res.output, res.structured, res.isError);
        } catch (err) {
            return this.formatToolOutput(
                spec.name,
                JSON.stringify({
                    error: "tool.failed",
                    message: err instanceof Error ? err.message : String(err),
                }),
                undefined,
                true,
            );
        }
    }

    async handleRequest(req: Request): Promise<Response> {
        const url = parseRequestUrl(req.url, undefined, "/mcp/bridge");
        if (!url) return jsonResponse(rpcError(null, -32600, "Invalid request URL"), 400);
        const token = extractBearerToken(
            req.headers.get("authorization"),
            req.headers.get("x-mcp-token"),
            url,
        );
        const scope = token ? this.getScopeByToken(token) : undefined;
        if (!scope)
            return jsonResponse(rpcError(null, -32001, "Unauthorized MCP scope token"), 401);

        if (req.method === "GET") return this.openSseResponse(scope.scopeId, req.signal);
        if (req.method === "DELETE") {
            this.closeSseStreams(scope.scopeId);
            return new Response(null, { status: 204 });
        }
        if (req.method !== "POST")
            return jsonResponse(rpcError(null, -32600, "Method not allowed"), 405);

        let body: unknown;
        try {
            body = await req.json();
        } catch {
            return jsonResponse(rpcError(null, -32700, "Invalid JSON"), 400);
        }

        const sessionHeaders = { "mcp-session-id": scope.scopeId };
        if (Array.isArray(body)) {
            const responses: Record<string, unknown>[] = [];
            for (const entry of body) {
                const res = await this.handleJsonRpcMessage(scope, entry, req.signal);
                if (res !== undefined) responses.push(res);
            }
            return responses.length === 0
                ? new Response(null, { status: 202, headers: sessionHeaders })
                : jsonResponse(responses, 200, sessionHeaders);
        }

        const res = await this.handleJsonRpcMessage(scope, body, req.signal);
        return res === undefined
            ? new Response(null, { status: 202, headers: sessionHeaders })
            : jsonResponse(res, 200, sessionHeaders);
    }

    async handleNodeRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const url = parseRequestUrl(req.url, req.headers.host, "/mcp/bridge");
        if (!url) {
            res.statusCode = 400;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(rpcError(null, -32600, "Invalid request URL")));
            return;
        }
        const method = (req.method ?? "GET").toUpperCase();
        const controller = new AbortController();
        res.on("close", () => {
            if (!res.writableEnded) controller.abort();
        });

        const headers = new Headers();
        for (const [key, val] of Object.entries(req.headers)) {
            if (typeof val === "string") headers.set(key, val);
            else if (Array.isArray(val)) headers.set(key, val.join(", "));
        }

        let rawBody: Buffer | undefined;
        if (method !== "GET" && method !== "HEAD" && method !== "DELETE") {
            const rejectTooLarge = () => {
                res.statusCode = 413;
                res.setHeader("content-type", "application/json");
                res.end(
                    JSON.stringify(
                        rpcError(null, -32600, `Request body exceeds ${MAX_MCP_BODY_BYTES} bytes`),
                    ),
                );
            };
            const declaredLength = Number(req.headers["content-length"]);
            if (Number.isFinite(declaredLength) && declaredLength > MAX_MCP_BODY_BYTES) {
                rejectTooLarge();
                return;
            }
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            for await (const chunk of req) {
                const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
                totalBytes += buf.byteLength;
                if (totalBytes > MAX_MCP_BODY_BYTES) {
                    rejectTooLarge();
                    req.destroy();
                    return;
                }
                chunks.push(buf);
            }
            rawBody = Buffer.concat(chunks, totalBytes);
        }

        const webRes = await this.handleRequest(
            new Request(url.toString(), {
                method,
                headers,
                ...(rawBody !== undefined ? { body: new Uint8Array(rawBody) } : {}),
                signal: controller.signal,
            }),
        );

        res.statusCode = webRes.status;
        webRes.headers.forEach((value, key) => res.setHeader(key, value));
        if (!webRes.body) {
            res.end();
            return;
        }
        const reader = webRes.body.getReader();
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                res.write(value);
            }
        } catch {
            // client disconnected
        } finally {
            res.end();
        }
    }

    dispose(): void {
        this.unsubRegistry();
        for (const scopeId of Array.from(this.scopesById.keys())) this.revokeScope(scopeId);
    }

    private async handleJsonRpcMessage(
        scope: McpScope,
        raw: unknown,
        signal: AbortSignal,
    ): Promise<Record<string, unknown> | undefined> {
        if (!isJsonRpcRequest(raw)) {
            return rpcError(null, -32600, "Invalid JSON-RPC request");
        }
        const msg = raw;
        const isNotification = msg.id === undefined;
        const liveScope = this.scopesById.get(scope.scopeId);
        if (!liveScope)
            return isNotification ? undefined : rpcError(msg.id, -32001, "MCP scope revoked");

        switch (msg.method) {
            case "initialize":
                await this.refreshDynamicTools(liveScope, signal);
                return rpcResult(msg.id, {
                    protocolVersion: MCP_PROTOCOL_VERSION,
                    capabilities: { tools: { listChanged: true } },
                    serverInfo: SERVER_INFO,
                    instructions: this.registry.buildInstructions(liveScope),
                });
            case "notifications/initialized":
            case "notifications/cancelled":
                return undefined;
            case "ping":
                return isNotification ? undefined : rpcResult(msg.id, {});
            case "tools/list": {
                await this.refreshDynamicTools(liveScope, signal);
                const listing = this.registry.listToolsForScope(liveScope);
                return rpcResult(msg.id, {
                    tools: listing.exposedTools.map((t) => ({
                        name: t.name,
                        description: t.description,
                        inputSchema: t.inputSchema,
                    })),
                });
            }
            case "tools/call": {
                const params = isObjectRecord(msg.params) ? msg.params : {};
                const name = typeof params.name === "string" ? params.name : "";
                if (!name) return rpcError(msg.id, -32602, "tools/call requires params.name");
                const executed = await this.executeToolCall(
                    liveScope.scopeId,
                    name,
                    (params.arguments ?? {}) as JsonValue,
                    signal,
                );
                return rpcResult(msg.id, {
                    content: [{ type: "text", text: executed.output }],
                    ...(executed.isError ? { isError: true } : {}),
                });
            }
            default:
                return isNotification
                    ? undefined
                    : rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
        }
    }

    private openSseResponse(scopeId: string, signal: AbortSignal): Response {
        const encoder = new TextEncoder();
        let sink: SseSink | undefined;
        const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
                let closed = false;
                const close = () => {
                    if (closed) return;
                    closed = true;
                    const set = this.sseStreams.get(scopeId);
                    if (set && sink) {
                        set.delete(sink);
                        if (set.size === 0) this.sseStreams.delete(scopeId);
                    }
                    try {
                        controller.close();
                    } catch {
                        // already closed
                    }
                };
                sink = {
                    send: (payload: string) => {
                        if (closed) return;
                        try {
                            controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
                        } catch {
                            close();
                        }
                    },
                    close,
                };
                const set = this.sseStreams.get(scopeId) ?? new Set<SseSink>();
                set.add(sink);
                this.sseStreams.set(scopeId, set);
                controller.enqueue(encoder.encode(": connected\n\n"));
                signal.addEventListener("abort", close, { once: true });
            },
            cancel: () => sink?.close(),
        });

        return new Response(stream, {
            status: 200,
            headers: {
                "content-type": "text/event-stream",
                "cache-control": "no-cache",
                connection: "keep-alive",
                "mcp-session-id": scopeId,
            },
        });
    }

    private closeSseStreams(scopeId: string): void {
        const sinks = this.sseStreams.get(scopeId);
        if (!sinks) return;
        this.sseStreams.delete(scopeId);
        for (const sink of sinks) {
            try {
                sink.close();
            } catch {
                // ignore
            }
        }
    }

    private emitToolsListChanged(scopeId: string): void {
        const sinks = this.sseStreams.get(scopeId);
        if (!sinks || sinks.size === 0) return;
        const payload = JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/tools/list_changed",
        });
        for (const sink of Array.from(sinks)) sink.send(payload);
    }

    private formatToolOutput(
        toolName: string,
        output: string | undefined,
        structured: JsonValue | object | undefined,
        isError: boolean | undefined,
    ): ExecutedToolResult {
        const raw =
            output !== undefined
                ? output
                : structured !== undefined
                  ? JSON.stringify(structured)
                  : "";
        const prefix = toolName.replace(/[^a-z0-9_-]/giu, "_") || "tool";
        const trunc = truncateOutputHeadTail(raw, this.maxOutputChars, this.artifactDir, prefix);
        return {
            output: trunc.text,
            ...(structured !== undefined ? { structured: structured as JsonValue } : {}),
            ...(isError ? { isError: true } : {}),
            ...(trunc.truncated ? { truncated: true } : {}),
            ...(trunc.artifactPath ? { artifactPath: trunc.artifactPath } : {}),
        };
    }
}
