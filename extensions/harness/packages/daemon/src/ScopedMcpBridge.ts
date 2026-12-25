import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { BridgeToolSurface } from "@portable-devshell/harness-bridge-devshell";
import {
    isDescendantPath,
    parseAgentPath,
    resolveAgentReference,
    type AgentInteractInput,
    type AgentInteractResult,
    type AgentManageAction,
    type AgentManageInput,
    type AgentManageResult,
    type AgentPollAgentState,
    type AgentPollEvent,
    type AgentPollResult,
    type AgentSpawnInput,
    type AgentSpawnResult,
    type ApprovalDecision,
    type BoardPostRecord,
    type DriverKind,
    type ExecutionMode,
    type InteractMode,
    type JsonObject,
    type JsonValue,
    type MemoryRecord,
    type MemoryScope,
    type StoredEventEnvelope,
    type ThreadRecord,
} from "@portable-devshell/harness-contracts";
import type {
    DriverToolDescriptor,
    DriverToolExecutionResult,
    DriverToolExecutor,
} from "@portable-devshell/harness-driver-core";

import type { EventStore } from "./EventStore.js";

export const MAX_AGENT_POLL_TIMEOUT_MS = 25_000;
export const MCP_PROTOCOL_VERSION = "2025-03-26";

export interface BridgeScopeGrant {
    readonly threadId: string;
    readonly sid: string;
    readonly selfPath: string;
    readonly parentThreadId?: string;
    readonly parentPath?: string;
    readonly projectId: string;
    readonly executionMode: ExecutionMode;
    readonly allowedInstances?: readonly string[];
    readonly allowedSessions: readonly string[];
    readonly maxDepth: number;
    readonly currentDepth: number;
    readonly canSpawn: boolean;
    readonly toolSurface?: BridgeToolSurface;
}

export interface IssuedBridgeScope {
    readonly token: string;
    readonly scope: BridgeScopeGrant;
}

export interface BridgeMemoryUpsertInput {
    id?: string;
    scope: MemoryScope;
    key: string;
    title: string;
    content: string;
    tags?: readonly string[];
}

export interface ScopedBridgeHost {
    readonly store: EventStore;
    spawnAgent(scope: BridgeScopeGrant, input: AgentSpawnInput): Promise<AgentSpawnResult>;
    interactAgent(
        scope: BridgeScopeGrant,
        target: ThreadRecord,
        input: AgentInteractInput,
    ): Promise<AgentInteractResult>;
    manageAgent(
        scope: BridgeScopeGrant,
        target: ThreadRecord,
        input: AgentManageInput,
    ): Promise<AgentManageResult>;
    upsertMemory(scope: BridgeScopeGrant, input: BridgeMemoryUpsertInput): Promise<MemoryRecord>;
    postBoard(scope: BridgeScopeGrant, title: string, content: string): Promise<BoardPostRecord>;
    requestBridgeApproval?(
        scope: BridgeScopeGrant,
        req: { toolName: string; summary: string; input?: JsonValue },
    ): Promise<ApprovalDecision>;
}

interface JsonRpcRequest {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: JsonValue;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
    return typeof value === "boolean" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const out: string[] = [];
    for (const item of value) {
        if (typeof item === "string") {
            out.push(item);
        }
    }
    return out;
}

function toJsonResult(value: unknown): DriverToolExecutionResult {
    return {
        output: JSON.stringify(value, null, 2),
        raw: value as JsonValue,
    };
}

function toErrorResult(message: string): DriverToolExecutionResult {
    return {
        output: message,
        isError: true,
    };
}

function extractBearerToken(req: IncomingMessage): string | undefined {
    const auth = req.headers.authorization;
    if (typeof auth === "string") {
        const match = /^Bearer\s+(.+)$/iu.exec(auth.trim());
        if (match && match[1]) {
            return match[1].trim();
        }
    }
    const alt = req.headers["x-harness-bridge-token"];
    if (typeof alt === "string" && alt.trim().length > 0) {
        return alt.trim();
    }
    return undefined;
}

async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
            throw new Error("Request body too large.");
        }
        chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) return {};
    return JSON.parse(raw) as unknown;
}

function writeJsonRpc(
    res: ServerResponse,
    statusCode: number,
    payload: Record<string, unknown>,
): void {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body),
    });
    res.end(body);
}

const MEMORY_TOOL_DESCRIPTORS: readonly DriverToolDescriptor[] = [
    {
        name: "memory_search",
        description: "Search unified cross-model memories (global, project, or thread scope).",
        source: "bridge",
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string", description: "Full-text search query" },
                scope: { type: "string", enum: ["global", "project", "thread"] },
                limit: { type: "number" },
            },
        },
    },
    {
        name: "memory_get",
        description: "Fetch a specific memory by id or (scope, key).",
        source: "bridge",
        inputSchema: {
            type: "object",
            properties: {
                id: { type: "string" },
                key: { type: "string" },
                scope: { type: "string", enum: ["global", "project", "thread"] },
            },
        },
    },
    {
        name: "memory_upsert",
        description: "Create or update a shared memory record visible across all drivers/models.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["scope", "key", "title", "content"],
            properties: {
                id: { type: "string" },
                scope: { type: "string", enum: ["global", "project", "thread"] },
                key: { type: "string" },
                title: { type: "string" },
                content: { type: "string" },
                tags: { type: "array", items: { type: "string" } },
            },
        },
    },
    {
        name: "recall_threads",
        description: "Search prior conversation threads and messages within the current project.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["query"],
            properties: {
                query: { type: "string" },
                limit: { type: "number" },
            },
        },
    },
];

const AGENT_SPAWN_DESCRIPTOR: DriverToolDescriptor = {
    name: "agent_spawn",
    description:
        "Spawn a heterogeneous child agent under /<sid>/main/... (supports native, claude, codex, acp).",
    source: "bridge",
    inputSchema: {
        type: "object",
        required: ["name", "task"],
        properties: {
            name: { type: "string" },
            task: { type: "string" },
            profile: { type: "string" },
            fork: { type: "boolean" },
            driver: { type: "string", enum: ["native", "claude", "codex", "acp"] },
            driverInstanceId: { type: "string" },
            model: { type: "string" },
            worktree: { type: "boolean" },
            executionMode: { type: "string", enum: ["local-hybrid", "devshell-strict"] },
        },
    },
};

const AGENT_COLLAB_EXPANDED_DESCRIPTORS: readonly DriverToolDescriptor[] = [
    {
        name: "agent_poll",
        description:
            "Poll incremental status and events for agents (capped at 25s; always includes caller input events).",
        source: "bridge",
        inputSchema: {
            type: "object",
            properties: {
                agents: { type: "array", items: { type: "string" } },
                cursor: { type: "number" },
                timeoutMs: { type: "number" },
            },
        },
    },
    {
        name: "agent_interact",
        description:
            "Send a message to a child agent, parent ('parent' / '..'), or authorized cross-session agent.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["agent", "message"],
            properties: {
                agent: { type: "string" },
                message: { type: "string" },
                mode: { type: "string", enum: ["followUp", "steer", "interrupt"] },
            },
        },
    },
    {
        name: "agent_manage",
        description: "Interrupt or terminate a descendant agent.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["agent", "action"],
            properties: {
                agent: { type: "string" },
                action: { type: "string", enum: ["interrupt", "terminate"] },
                reason: { type: "string" },
            },
        },
    },
];

const BOARD_TOOL_DESCRIPTORS: readonly DriverToolDescriptor[] = [
    {
        name: "board_post",
        description: "Post a shared update to the current session's collaboration board.",
        source: "bridge",
        inputSchema: {
            type: "object",
            required: ["title", "content"],
            properties: {
                title: { type: "string" },
                content: { type: "string" },
            },
        },
    },
    {
        name: "board_read",
        description: "Read recent posts from the current session's collaboration board.",
        source: "bridge",
        inputSchema: {
            type: "object",
            properties: {
                limit: { type: "number" },
            },
        },
    },
];

export class ScopedMcpBridge {
    readonly #host: ScopedBridgeHost;
    readonly #scopesByToken = new Map<string, BridgeScopeGrant>();
    readonly #tokensByThread = new Map<string, Set<string>>();

    constructor(host: ScopedBridgeHost) {
        this.#host = host;
    }

    issueScope(grant: BridgeScopeGrant): IssuedBridgeScope {
        const token = randomBytes(24).toString("base64url");
        this.#scopesByToken.set(token, grant);
        let threadTokens = this.#tokensByThread.get(grant.threadId);
        if (!threadTokens) {
            threadTokens = new Set();
            this.#tokensByThread.set(grant.threadId, threadTokens);
        }
        threadTokens.add(token);
        return { token, scope: grant };
    }

    resolveScope(token: string): BridgeScopeGrant | undefined {
        return this.#scopesByToken.get(token);
    }

    revokeScope(token: string): void {
        const grant = this.#scopesByToken.get(token);
        if (!grant) return;
        this.#scopesByToken.delete(token);
        const set = this.#tokensByThread.get(grant.threadId);
        if (set) {
            set.delete(token);
            if (set.size === 0) {
                this.#tokensByThread.delete(grant.threadId);
            }
        }
    }

    revokeThreadScopes(threadId: string): void {
        const tokens = this.#tokensByThread.get(threadId);
        if (!tokens) return;
        for (const token of tokens) {
            this.#scopesByToken.delete(token);
        }
        this.#tokensByThread.delete(threadId);
    }

    /**
     * In-process `DriverToolExecutor` for NativeDriver (zero HTTP/MCP overhead,
     * invoking the exact same tool definitions & ACL checks as `/mcp/bridge`).
     */
    createDirectToolExecutor(scope: BridgeScopeGrant): DriverToolExecutor {
        return {
            listTools: async () => this.listToolsForScope(scope),
            callTool: async (name, input, signal) =>
                await this.callToolForScope(scope, name, input, signal),
        };
    }

    listToolsForScope(scope: BridgeScopeGrant): readonly DriverToolDescriptor[] {
        const tools: DriverToolDescriptor[] = [];

        // 1. DevShell Tools (filtered by BridgeToolSurface according to executionMode & allowedInstances)
        if (scope.toolSurface) {
            for (const dsTool of scope.toolSurface.tools) {
                tools.push({
                    name: dsTool.name,
                    description: dsTool.description,
                    inputSchema: dsTool.inputSchema,
                    source: "bridge",
                });
            }
        }

        // 2. Unified Memory Tools (always exposed)
        tools.push(...MEMORY_TOOL_DESCRIPTORS);

        // 3. Heterogeneous Agent Collaboration 4-Primitives (progressive disclosure)
        if (scope.canSpawn && scope.currentDepth < scope.maxDepth) {
            tools.push(AGENT_SPAWN_DESCRIPTOR);
        }

        const hasChildren = this.#host.store.listChildThreads(scope.threadId).length > 0;
        const hasPeers = this.#host.store.listSessionThreads(scope.sid).length > 1;
        const hasCrossSession = scope.allowedSessions.length > 0;
        const hasParent = scope.parentPath !== undefined;

        if (hasChildren || hasPeers || hasCrossSession || hasParent) {
            tools.push(...AGENT_COLLAB_EXPANDED_DESCRIPTORS);
        }

        if (scope.canSpawn || hasChildren || hasPeers || hasParent) {
            tools.push(...BOARD_TOOL_DESCRIPTORS);
        }

        return tools;
    }

    async callToolForScope(
        scope: BridgeScopeGrant,
        toolName: string,
        rawInput: JsonValue,
        signal: AbortSignal,
    ): Promise<DriverToolExecutionResult> {
        signal.throwIfAborted();
        const input: Record<string, unknown> = isRecord(rawInput) ? rawInput : {};

        // Group 1: DevShell bridge tools
        if (scope.toolSurface?.tools.some((tool) => tool.name === toolName)) {
            try {
                const res = await scope.toolSurface.callTool({
                    toolName,
                    input: rawInput,
                    signal,
                });
                return {
                    output: res.text,
                    ...(res.isError ? { isError: true } : {}),
                    ...(res.structured !== undefined ? { raw: res.structured } : {}),
                };
            } catch (error: unknown) {
                const message = error instanceof Error ? error.message : String(error);
                return toErrorResult(message);
            }
        }

        // Group 2: Unified Memory Tools
        switch (toolName) {
            case "memory_search":
                return this.#handleMemorySearch(scope, input);
            case "memory_get":
                return this.#handleMemoryGet(scope, input);
            case "memory_upsert":
                return await this.#handleMemoryUpsert(scope, input);
            case "recall_threads":
                return this.#handleRecallThreads(scope, input);
        }

        // Group 3: Agent Collaboration + Board
        switch (toolName) {
            case "agent_spawn":
                return await this.#handleAgentSpawn(scope, input);
            case "agent_poll":
                return await this.#handleAgentPoll(scope, input, signal);
            case "agent_interact":
                return await this.#handleAgentInteract(scope, input);
            case "agent_manage":
                return await this.#handleAgentManage(scope, input);
            case "board_post":
                return await this.#handleBoardPost(scope, input);
            case "board_read":
                return this.#handleBoardRead(scope, input);
        }

        return toErrorResult(`Unknown or unavailable bridge tool: ${toolName}`);
    }

    /**
     * Streamable HTTP JSON-RPC 2.0 MCP endpoint (`POST /mcp/bridge`).
     */
    async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
        if (req.method !== "POST") {
            writeJsonRpc(res, 405, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Method Not Allowed; use POST." },
            });
            return;
        }

        const token = extractBearerToken(req);
        if (!token) {
            writeJsonRpc(res, 401, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32001, message: "Missing scoped bridge Bearer token." },
            });
            return;
        }

        const scope = this.resolveScope(token);
        if (!scope) {
            writeJsonRpc(res, 401, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32001, message: "Invalid or expired bridge token." },
            });
            return;
        }

        let body: unknown;
        try {
            body = await readJsonBody(req);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            writeJsonRpc(res, 400, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32700, message: `Parse error: ${message}` },
            });
            return;
        }

        if (!isRecord(body)) {
            writeJsonRpc(res, 400, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Invalid JSON-RPC request object." },
            });
            return;
        }

        const rpc = body as JsonRpcRequest;
        const id = rpc.id ?? null;
        const method = asString(rpc.method);
        if (!method) {
            writeJsonRpc(res, 400, {
                jsonrpc: "2.0",
                id,
                error: { code: -32600, message: "Missing JSON-RPC method." },
            });
            return;
        }

        const abortController = new AbortController();
        const onClose = () => abortController.abort();
        req.on("close", onClose);

        try {
            switch (method) {
                case "initialize": {
                    writeJsonRpc(res, 200, {
                        jsonrpc: "2.0",
                        id,
                        result: {
                            protocolVersion: MCP_PROTOCOL_VERSION,
                            capabilities: {
                                tools: { listChanged: true },
                            },
                            serverInfo: {
                                name: "devshell-harness-bridge",
                                version: "0.1.0",
                            },
                        },
                    });
                    return;
                }

                case "notifications/initialized": {
                    res.writeHead(202);
                    res.end();
                    return;
                }

                case "ping": {
                    writeJsonRpc(res, 200, {
                        jsonrpc: "2.0",
                        id,
                        result: {},
                    });
                    return;
                }

                case "tools/list": {
                    const tools = this.listToolsForScope(scope).map((descriptor) => ({
                        name: descriptor.name,
                        description: descriptor.description,
                        inputSchema: descriptor.inputSchema,
                    }));
                    writeJsonRpc(res, 200, {
                        jsonrpc: "2.0",
                        id,
                        result: { tools },
                    });
                    return;
                }

                case "tools/call": {
                    const params = isRecord(rpc.params) ? rpc.params : {};
                    const toolName = asString(params.name);
                    if (!toolName) {
                        writeJsonRpc(res, 200, {
                            jsonrpc: "2.0",
                            id,
                            error: { code: -32602, message: "Missing params.name for tools/call." },
                        });
                        return;
                    }
                    const args = (params.arguments ?? {}) as JsonValue;
                    const result = await this.callToolForScope(
                        scope,
                        toolName,
                        args,
                        abortController.signal,
                    );
                    writeJsonRpc(res, 200, {
                        jsonrpc: "2.0",
                        id,
                        result: {
                            content: [{ type: "text", text: result.output }],
                            isError: result.isError === true,
                        },
                    });
                    return;
                }

                default: {
                    writeJsonRpc(res, 200, {
                        jsonrpc: "2.0",
                        id,
                        error: { code: -32601, message: `Method not found: ${method}` },
                    });
                    return;
                }
            }
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            writeJsonRpc(res, 200, {
                jsonrpc: "2.0",
                id,
                error: { code: -32603, message },
            });
        } finally {
            req.off("close", onClose);
        }
    }

    // ---- Internal Tool Implementations ----

    #handleMemorySearch(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult {
        const requestedScope = asString(input.scope) as MemoryScope | undefined;
        const query = asString(input.query);
        const limit = asNumber(input.limit) ?? 20;

        let records: MemoryRecord[];
        if (requestedScope === "global") {
            records = this.#host.store.searchMemories({ scope: "global", query, limit });
        } else if (requestedScope === "project") {
            records = this.#host.store.searchMemories({
                scope: "project",
                projectId: scope.projectId,
                query,
                limit,
            });
        } else if (requestedScope === "thread") {
            records = this.#host.store.searchMemories({
                scope: "thread",
                threadId: scope.threadId,
                query,
                limit,
            });
        } else {
            // Search across global + current project + current thread without leaking other projects/threads
            const globalRecs = this.#host.store.searchMemories({ scope: "global", query, limit });
            const projectRecs = this.#host.store.searchMemories({
                scope: "project",
                projectId: scope.projectId,
                query,
                limit,
            });
            const threadRecs = this.#host.store.searchMemories({
                scope: "thread",
                threadId: scope.threadId,
                query,
                limit,
            });
            const merged = new Map<string, MemoryRecord>();
            for (const rec of [...threadRecs, ...projectRecs, ...globalRecs]) {
                merged.set(rec.id, rec);
            }
            records = [...merged.values()].slice(0, limit);
        }

        return toJsonResult({ memories: records });
    }

    #handleMemoryGet(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult {
        const id = asString(input.id);
        if (id) {
            const found = this.#host.store.getMemory(id);
            if (!found || !this.#canReadMemory(scope, found)) {
                return toErrorResult("Memory not found.");
            }
            return toJsonResult({ memory: found });
        }

        const key = asString(input.key);
        const memScope = (asString(input.scope) as MemoryScope | undefined) ?? "project";
        if (!key) {
            return toErrorResult("Provide either 'id' or 'key' to memory_get.");
        }

        const found = this.#host.store.findMemoryByKey(
            memScope,
            key,
            memScope === "project" ? scope.projectId : undefined,
            memScope === "thread" ? scope.threadId : undefined,
        );
        if (!found) {
            return toErrorResult("Memory not found.");
        }
        return toJsonResult({ memory: found });
    }

    async #handleMemoryUpsert(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const memScope = asString(input.scope) as MemoryScope | undefined;
        const key = asString(input.key)?.trim();
        const title = asString(input.title)?.trim();
        const content = asString(input.content);
        if (
            !memScope ||
            (memScope !== "global" && memScope !== "project" && memScope !== "thread")
        ) {
            return toErrorResult(
                'Invalid memory scope; expected "global", "project", or "thread".',
            );
        }
        if (!key || !title || content === undefined) {
            return toErrorResult("memory_upsert requires scope, key, title, and content.");
        }
        const record = await this.#host.upsertMemory(scope, {
            id: asString(input.id),
            scope: memScope,
            key,
            title,
            content,
            tags: asStringArray(input.tags),
        });
        return toJsonResult({ memory: record });
    }

    #handleRecallThreads(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult {
        const query = asString(input.query) ?? "";
        const limit = asNumber(input.limit) ?? 15;
        const threads = this.#host.store.searchThreads(query, {
            projectId: scope.projectId,
            limit,
        });
        return toJsonResult({
            threads: threads.map((t) => ({
                id: t.id,
                sid: t.sid,
                path: t.path,
                title: t.title,
                driverKind: t.driverKind,
                runState: t.runState,
                lifecycle: t.lifecycle,
                updatedAt: t.updatedAt,
            })),
        });
    }

    async #handleAgentSpawn(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        if (!scope.canSpawn || scope.currentDepth >= scope.maxDepth) {
            return toErrorResult(
                `Agent spawning is disabled or maxDepth (${scope.maxDepth}) reached.`,
            );
        }
        const name = asString(input.name)?.trim();
        const task = asString(input.task)?.trim();
        if (!name || !task) {
            return toErrorResult("agent_spawn requires non-empty 'name' and 'task'.");
        }

        const spawnInput: AgentSpawnInput = {
            name,
            task,
            ...(asString(input.profile) !== undefined ? { profile: asString(input.profile) } : {}),
            ...(asBoolean(input.fork) !== undefined ? { fork: asBoolean(input.fork) } : {}),
            ...(asString(input.driver) !== undefined
                ? { driver: asString(input.driver) as DriverKind }
                : {}),
            ...(asString(input.driverInstanceId) !== undefined
                ? { driverInstanceId: asString(input.driverInstanceId) }
                : {}),
            ...(asString(input.model) !== undefined ? { model: asString(input.model) } : {}),
            ...(asBoolean(input.worktree) !== undefined
                ? { worktree: asBoolean(input.worktree) }
                : {}),
            ...(asString(input.executionMode) !== undefined
                ? { executionMode: asString(input.executionMode) as ExecutionMode }
                : {}),
        };

        try {
            const result = await this.#host.spawnAgent(scope, spawnInput);
            return toJsonResult(result);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return toErrorResult(message);
        }
    }

    async #handleAgentPoll(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
        signal: AbortSignal,
    ): Promise<DriverToolExecutionResult> {
        const requestedAgents = asStringArray(input.agents);
        const cursor = Math.max(0, Math.floor(asNumber(input.cursor) ?? 0));
        const rawTimeout = asNumber(input.timeoutMs) ?? 0;
        const timeoutMs = Math.min(Math.max(0, Math.floor(rawTimeout)), MAX_AGENT_POLL_TIMEOUT_MS);

        const targetThreads = new Map<string, ThreadRecord>();
        const callerThread = this.#host.store.getThread(scope.threadId);
        if (callerThread) {
            targetThreads.set(callerThread.id, callerThread);
        }

        if (requestedAgents && requestedAgents.length > 0) {
            for (const ref of requestedAgents) {
                const resolved = this.#resolveAuthorizedThread(scope, ref);
                if (!resolved) {
                    return toErrorResult("Unknown Agent");
                }
                targetThreads.set(resolved.id, resolved);
            }
        } else {
            for (const child of this.#host.store.listChildThreads(scope.threadId)) {
                targetThreads.set(child.id, child);
            }
        }

        const targetIds = new Set(targetThreads.keys());
        const collectEvents = (afterSeq: number): AgentPollEvent[] => {
            const listed = this.#host.store.listEventsAfter(this.#host.store.eventLogId, afterSeq, {
                limit: 200,
            });
            const events: AgentPollEvent[] = [];
            for (const env of listed.events) {
                const pollEvent = this.#envelopeToPollEvent(env, targetIds, scope.threadId);
                if (pollEvent) {
                    events.push(pollEvent);
                }
            }
            return events;
        };

        let events = collectEvents(cursor);

        if (events.length === 0 && timeoutMs > 0 && !signal.aborted) {
            await new Promise<void>((resolveWait) => {
                let done = false;
                const finish = () => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    unsubscribe();
                    signal.removeEventListener("abort", finish);
                    resolveWait();
                };
                const unsubscribe = this.#host.store.subscribe((env) => {
                    if (env.seq <= cursor) return;
                    if (this.#envelopeToPollEvent(env, targetIds, scope.threadId)) {
                        finish();
                    }
                });
                const timer = setTimeout(finish, timeoutMs);
                signal.addEventListener("abort", finish, { once: true });
            });
            events = collectEvents(cursor);
        }

        // Refresh latest agent states
        const agents: AgentPollAgentState[] = [];
        for (const id of targetIds) {
            if (id === scope.threadId) continue;
            const latest = this.#host.store.getThread(id);
            if (!latest) continue;
            agents.push({
                agent: latest.path,
                threadId: latest.id,
                lifecycle: latest.lifecycle,
                runState: latest.runState,
                pendingApprovalCount: latest.pendingApprovalCount,
            });
        }

        const nextCursor =
            events.length > 0
                ? events[events.length - 1].seq
                : Math.max(cursor, this.#host.store.latestSeq);

        const result: AgentPollResult = {
            self: scope.selfPath,
            cursor: nextCursor,
            events,
            agents,
        };
        return toJsonResult(result);
    }

    async #handleAgentInteract(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const agentRef = asString(input.agent)?.trim();
        const message = asString(input.message);
        const mode = (asString(input.mode) as InteractMode | undefined) ?? "followUp";
        if (!agentRef || !message) {
            return toErrorResult("agent_interact requires 'agent' and 'message'.");
        }
        if (mode !== "followUp" && mode !== "steer" && mode !== "interrupt") {
            return toErrorResult('Invalid mode; expected "followUp", "steer", or "interrupt".');
        }

        const target = this.#resolveAuthorizedThread(scope, agentRef);
        if (!target) {
            return toErrorResult("Unknown Agent");
        }

        try {
            const result = await this.#host.interactAgent(scope, target, {
                agent: target.path,
                message,
                mode,
            });
            return toJsonResult(result);
        } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : String(error);
            return toErrorResult(msg);
        }
    }

    async #handleAgentManage(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const agentRef = asString(input.agent)?.trim();
        const action = asString(input.action) as AgentManageAction | undefined;
        const reason = asString(input.reason);
        if (!agentRef || (action !== "interrupt" && action !== "terminate")) {
            return toErrorResult(
                'agent_manage requires "agent" and action ("interrupt" | "terminate").',
            );
        }

        const target = this.#resolveAuthorizedThread(scope, agentRef);
        if (!target) {
            return toErrorResult("Unknown Agent");
        }

        // Cannot manage self or unauthorized ancestor in same session
        if (target.id === scope.threadId) {
            return toErrorResult("Cannot execute agent_manage on self.");
        }
        if (target.sid === scope.sid && !isDescendantPath(target.path, scope.selfPath)) {
            return toErrorResult("Unknown Agent");
        }

        try {
            const result = await this.#host.manageAgent(scope, target, {
                agent: target.path,
                action,
                ...(reason !== undefined ? { reason } : {}),
            });
            return toJsonResult(result);
        } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : String(error);
            return toErrorResult(msg);
        }
    }

    async #handleBoardPost(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): Promise<DriverToolExecutionResult> {
        const title = asString(input.title)?.trim();
        const content = asString(input.content);
        if (!title || content === undefined) {
            return toErrorResult("board_post requires 'title' and 'content'.");
        }
        const post = await this.#host.postBoard(scope, title, content);
        return toJsonResult({ post });
    }

    #handleBoardRead(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
    ): DriverToolExecutionResult {
        const limit = asNumber(input.limit) ?? 30;
        const posts = this.#host.store.listBoardPosts(scope.sid, limit);
        return toJsonResult({ sid: scope.sid, posts });
    }

    #resolveAuthorizedThread(scope: BridgeScopeGrant, ref: string): ThreadRecord | undefined {
        let resolvedPath: string;
        let parsed: ReturnType<typeof parseAgentPath>;
        try {
            resolvedPath = resolveAgentReference(ref, scope.selfPath);
            parsed = parseAgentPath(resolvedPath);
        } catch {
            return undefined;
        }

        // Cross-session ACL: zero info leak ("Unknown Agent" for unauthorized sid)
        if (parsed.sid !== scope.sid && !scope.allowedSessions.includes(parsed.sid)) {
            return undefined;
        }

        return this.#host.store.resolveActiveThreadByPath(resolvedPath);
    }

    #canReadMemory(scope: BridgeScopeGrant, memory: MemoryRecord): boolean {
        if (memory.scope === "global") return true;
        if (memory.scope === "project") return memory.projectId === scope.projectId;
        return memory.threadId === scope.threadId;
    }

    #envelopeToPollEvent(
        env: StoredEventEnvelope,
        targetIds: ReadonlySet<string>,
        callerThreadId: string,
    ): AgentPollEvent | undefined {
        const event = env.event;
        switch (event.type) {
            case "thread.created": {
                if (!targetIds.has(event.thread.id) || event.thread.id === callerThreadId) {
                    return undefined;
                }
                return {
                    seq: env.seq,
                    agent: event.thread.path,
                    threadId: event.thread.id,
                    kind: "spawned",
                    state: event.thread.runState,
                    summary: `Spawned ${event.thread.path} (${event.thread.driverKind})`,
                    timestamp: env.timestamp,
                };
            }
            case "turn.completed": {
                if (!targetIds.has(event.turn.threadId) || event.turn.threadId === callerThreadId) {
                    return undefined;
                }
                const thread = this.#host.store.getThread(event.turn.threadId);
                if (!thread) return undefined;
                const kind =
                    event.turn.state === "failed"
                        ? "failed"
                        : event.turn.state === "aborted" || event.turn.state === "interrupted"
                          ? "interrupted"
                          : "completed";
                return {
                    seq: env.seq,
                    agent: thread.path,
                    threadId: thread.id,
                    kind,
                    state: event.turn.state,
                    summary: event.turn.error ?? `Turn ${event.turn.state}`,
                    timestamp: env.timestamp,
                };
            }
            case "item.appended": {
                const item = event.item;
                if (!targetIds.has(item.threadId)) return undefined;
                // Always include caller's own incoming user/agent_event messages so main agent never goes deaf
                if (
                    item.threadId === callerThreadId &&
                    (item.kind === "user_message" || item.kind === "agent_event")
                ) {
                    const thread = this.#host.store.getThread(item.threadId);
                    if (!thread) return undefined;
                    return {
                        seq: env.seq,
                        agent: thread.path,
                        threadId: thread.id,
                        kind: item.kind === "agent_event" ? item.eventKind : "message",
                        state: thread.runState,
                        summary: item.kind === "agent_event" ? item.summary : item.text,
                        timestamp: env.timestamp,
                    };
                }
                return undefined;
            }
            default:
                return undefined;
        }
    }
}

export function isJsonObject(value: JsonValue): value is JsonObject {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
