import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute, relative, resolve } from "node:path";

import {
    extractRequestedInstance,
    isInstanceAllowed,
    type BridgeToolSurface,
} from "@portable-devshell/harness-bridge-devshell";
import {
    evaluatePermissionRules,
    extractCommandOrTargetText,
    isDescendantPath,
    parseAgentPath,
    resolveAgentReference,
    suggestPermissionRule,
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
    type ApprovalProfile,
    type BoardPostRecord,
    type DriverKind,
    type EffectivePermissionPolicy,
    type ExecutionMode,
    type InteractMode,
    type JsonObject,
    type JsonValue,
    type MemoryRecord,
    type MemoryScope,
    type ReasoningEffort,
    type StoredEventEnvelope,
    type SuggestedPermissionRule,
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

const READ_ONLY_BRIDGE_TOOLS: ReadonlySet<string> = new Set([
    "ds_file_read",
    "ds_file_glob",
    "ds_file_grep",
    "ds_task_inspect",
    "ds_instance_list",
]);

const WORKSPACE_FILE_EDIT_TOOLS: ReadonlySet<string> = new Set(["ds_file_edit"]);

const VALID_DRIVER_KINDS: ReadonlySet<string> = new Set(["native", "claude", "codex", "acp"]);
const VALID_EXECUTION_MODES: ReadonlySet<string> = new Set(["local-hybrid", "devshell-strict"]);
const VALID_APPROVAL_PROFILES: ReadonlySet<string> = new Set([
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
]);
const VALID_REASONING_EFFORTS: ReadonlySet<string> = new Set([
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
]);

export interface BridgeScopeGrant {
    readonly threadId: string;
    readonly sid: string;
    readonly selfPath: string;
    readonly parentThreadId?: string;
    readonly parentPath?: string;
    readonly projectId: string;
    readonly executionMode: ExecutionMode;
    readonly approvalProfile?: ApprovalProfile;
    readonly policy?: EffectivePermissionPolicy;
    readonly workspacePath?: string;
    readonly primaryInstance?: string;
    readonly isLocalHost?: boolean;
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
    isLocalInstance?(instanceName: string): Promise<boolean> | boolean;
    getEffectivePolicy?(scope: BridgeScopeGrant): EffectivePermissionPolicy;
    requestBridgeApproval?(
        scope: BridgeScopeGrant,
        req: {
            toolName: string;
            summary: string;
            input?: JsonValue;
            suggestedRule?: SuggestedPermissionRule;
        },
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

function isMutatingBridgeTool(toolName: string): boolean {
    return !READ_ONLY_BRIDGE_TOOLS.has(toolName);
}

function extractInputPaths(input: JsonValue): string[] {
    if (!isRecord(input)) return [];
    const paths: string[] = [];
    for (const key of ["path", "filePath", "file_path", "cwd"] as const) {
        const val = input[key];
        if (typeof val === "string" && val.trim().length > 0) {
            paths.push(val.trim());
        }
    }
    if (Array.isArray(input.files)) {
        for (const item of input.files) {
            if (typeof item === "string" && item.trim().length > 0) {
                paths.push(item.trim());
            } else if (isRecord(item)) {
                for (const key of ["path", "filePath", "file_path"] as const) {
                    const val = item[key];
                    if (typeof val === "string" && val.trim().length > 0) {
                        paths.push(val.trim());
                    }
                }
            }
        }
    }
    return paths;
}

function isPathWithinRoot(rootPath: string, candidatePath: string): boolean {
    const resolvedRoot = resolve(rootPath);
    const resolvedCandidate = resolve(resolvedRoot, candidatePath);
    const rel = relative(resolvedRoot, resolvedCandidate);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function buildBridgeApprovalSummary(toolName: string, input: JsonValue): string {
    const target = extractCommandOrTargetText(input);
    if (target.length > 0) {
        const clipped = target.length > 140 ? `${target.slice(0, 140)}...` : target;
        return `${toolName}: ${clipped}`;
    }
    return `Execute bridge tool ${toolName}`;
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
            approvalProfile: {
                type: "string",
                enum: ["plan", "supervised", "workspace-auto", "full-auto"],
            },
            reasoningEffort: {
                type: "string",
                enum: ["none", "low", "medium", "high", "xhigh"],
            },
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
        const policy = this.#resolveEffectivePolicy(scope);
        const isPlanMode = policy.approvalProfile === "plan";
        const tools: DriverToolDescriptor[] = [];

        // 1. DevShell Tools (filtered by BridgeToolSurface AND plan mode)
        if (scope.toolSurface) {
            for (const dsTool of scope.toolSurface.tools) {
                if (isPlanMode && isMutatingBridgeTool(dsTool.name)) {
                    continue;
                }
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
        const canSpawnEffective =
            scope.canSpawn &&
            policy.boundary.canSpawn &&
            scope.currentDepth < scope.maxDepth &&
            policy.boundary.maxDepth > 0;
        if (canSpawnEffective) {
            tools.push(AGENT_SPAWN_DESCRIPTOR);
        }

        const hasChildren = this.#host.store.listChildThreads(scope.threadId).length > 0;
        const hasPeers = this.#host.store.listSessionThreads(scope.sid).length > 1;
        const hasCrossSession = scope.allowedSessions.length > 0;
        const hasParent = scope.parentPath !== undefined;

        if (hasChildren || hasPeers || hasCrossSession || hasParent) {
            tools.push(...AGENT_COLLAB_EXPANDED_DESCRIPTORS);
        }

        if (canSpawnEffective || hasChildren || hasPeers || hasParent) {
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

        // Group 1: DevShell bridge tools (enforces CapabilityBoundary + ApprovalProfile + PermissionRules, B-2)
        if (scope.toolSurface?.tools.some((tool) => tool.name === toolName)) {
            const gateError = await this.#enforceBridgeToolPolicy(scope, toolName, rawInput);
            if (gateError !== undefined) {
                return toErrorResult(gateError);
            }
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
        // B-6: listen on res.close rather than req.close so completed POST body does not falsely abort long-poll
        const onClose = () => {
            if (!res.writableEnded) {
                abortController.abort();
            }
        };
        res.on("close", onClose);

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
            if (!res.headersSent) {
                writeJsonRpc(res, 200, {
                    jsonrpc: "2.0",
                    id,
                    error: { code: -32603, message },
                });
            }
        } finally {
            res.off("close", onClose);
        }
    }

    // ---- Policy & Approval Gate for DevShell Bridge Tools (B-2 / INV-8) ----

    #resolveEffectivePolicy(scope: BridgeScopeGrant): EffectivePermissionPolicy {
        if (this.#host.getEffectivePolicy) {
            return this.#host.getEffectivePolicy(scope);
        }
        if (scope.policy) {
            return {
                ...scope.policy,
                rules: this.#host.store.listEffectivePermissionRules(
                    scope.projectId,
                    scope.threadId,
                ),
            };
        }
        const thread = this.#host.store.getThread(scope.threadId);
        const approvalProfile: ApprovalProfile =
            thread?.approvalProfile ?? scope.approvalProfile ?? "workspace-auto";
        const boundary = thread?.capabilityBoundary ?? {
            executionMode: scope.executionMode,
            ...(scope.allowedInstances !== undefined
                ? { allowedInstances: scope.allowedInstances }
                : {}),
            workspaceScope: "project-root",
            canSpawn: scope.canSpawn,
            maxDepth: Math.max(0, scope.maxDepth - scope.currentDepth),
        };
        const rules = this.#host.store.listEffectivePermissionRules(
            scope.projectId,
            scope.threadId,
        );
        return {
            approvalProfile,
            boundary,
            rules,
        };
    }

    async #enforceBridgeToolPolicy(
        scope: BridgeScopeGrant,
        toolName: string,
        rawInput: JsonValue,
    ): Promise<string | undefined> {
        const policy = this.#resolveEffectivePolicy(scope);
        const primaryInstance =
            scope.primaryInstance ?? scope.toolSurface?.session.instance ?? "local";

        // 1. Physical CapabilityBoundary checks (apply to ALL profiles, including full-auto)
        let requestedInstance: string | undefined;
        try {
            requestedInstance = extractRequestedInstance({
                toolName,
                input: rawInput,
            });
        } catch (error: unknown) {
            return error instanceof Error ? error.message : "Unknown or unavailable instance.";
        }

        const effectiveAllowedInstances =
            policy.boundary.allowedInstances ?? scope.allowedInstances;
        if (
            effectiveAllowedInstances !== undefined &&
            !isInstanceAllowed(requestedInstance, {
                allowedInstances: effectiveAllowedInstances,
                primaryInstance,
            })
        ) {
            return "Unknown or unavailable instance.";
        }

        const effectiveTargetInstance = requestedInstance ?? primaryInstance;
        let isRemoteTarget: boolean;
        if (this.#host.isLocalInstance) {
            isRemoteTarget = !(await this.#host.isLocalInstance(effectiveTargetInstance));
        } else if (
            scope.isLocalHost !== undefined &&
            (requestedInstance === undefined || requestedInstance === primaryInstance)
        ) {
            isRemoteTarget = !scope.isLocalHost;
        } else {
            isRemoteTarget =
                requestedInstance !== undefined && requestedInstance !== primaryInstance;
        }
        const mutating = isMutatingBridgeTool(toolName);

        // Enforce workspaceScope confinement for local paths
        if (
            !isRemoteTarget &&
            policy.boundary.workspaceScope !== "unrestricted" &&
            scope.workspacePath !== undefined &&
            scope.workspacePath.length > 0
        ) {
            for (const candidatePath of extractInputPaths(rawInput)) {
                if (!isPathWithinRoot(scope.workspacePath, candidatePath)) {
                    return `Path "${candidatePath}" escapes the permitted ${policy.boundary.workspaceScope} boundary.`;
                }
            }
        }

        // 2. Plan mode: hard read-only — block any mutating/exec tool
        if (policy.approvalProfile === "plan" && mutating) {
            return `Plan mode is read-only; tool "${toolName}" is not permitted.`;
        }

        // 3. Explicit PermissionRules (deny always wins)
        const ruleDecision = evaluatePermissionRules(policy.rules, toolName, rawInput);
        if (ruleDecision === "deny") {
            return `Tool "${toolName}" is denied by permission policy.`;
        }

        // Read-only tools are auto-allowed inside boundary
        if (!mutating) {
            return undefined;
        }

        // 4. Approval profile evaluation for mutating/exec tools
        if (policy.approvalProfile === "full-auto") {
            return undefined;
        }

        if (ruleDecision === "allow") {
            return undefined;
        }

        if (
            policy.approvalProfile === "workspace-auto" &&
            WORKSPACE_FILE_EDIT_TOOLS.has(toolName) &&
            !isRemoteTarget
        ) {
            return undefined;
        }

        // Otherwise prompt via unified ApprovalQueue (INV-8)
        if (!this.#host.requestBridgeApproval) {
            return `Tool "${toolName}" requires approval, but approval handler is unavailable.`;
        }

        const suggestedRule = suggestPermissionRule(toolName, rawInput);
        const decision = await this.#host.requestBridgeApproval(scope, {
            toolName,
            summary: buildBridgeApprovalSummary(toolName, rawInput),
            input: rawInput,
            suggestedRule,
        });

        if (decision === "deny") {
            return `Execution of "${toolName}" was denied by approval policy.`;
        }

        return undefined;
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

        // B-5: prevent IDOR overwrite of another project's/thread's memory by id
        const id = asString(input.id);
        if (id) {
            const existing = this.#host.store.getMemory(id);
            if (existing && !this.#canReadMemory(scope, existing)) {
                return toErrorResult("Memory not found.");
            }
        }

        try {
            const record = await this.#host.upsertMemory(scope, {
                id,
                scope: memScope,
                key,
                title,
                content,
                tags: asStringArray(input.tags),
            });
            return toJsonResult({ memory: record });
        } catch (error: unknown) {
            return toErrorResult(error instanceof Error ? error.message : String(error));
        }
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
        const policy = this.#resolveEffectivePolicy(scope);
        if (
            !scope.canSpawn ||
            !policy.boundary.canSpawn ||
            scope.currentDepth >= scope.maxDepth ||
            policy.boundary.maxDepth <= 0
        ) {
            return toErrorResult(
                `Agent spawning is disabled or maxDepth (${scope.maxDepth}) reached.`,
            );
        }
        const name = asString(input.name)?.trim();
        const task = asString(input.task)?.trim();
        if (!name || !task) {
            return toErrorResult("agent_spawn requires non-empty 'name' and 'task'.");
        }

        // B-5: strict enum validation
        const rawDriver = asString(input.driver);
        if (rawDriver !== undefined && !VALID_DRIVER_KINDS.has(rawDriver)) {
            return toErrorResult(
                `Invalid driver "${rawDriver}"; expected "native", "claude", "codex", or "acp".`,
            );
        }
        if (
            rawDriver !== undefined &&
            policy.boundary.allowedDrivers !== undefined &&
            !policy.boundary.allowedDrivers.includes(rawDriver as DriverKind)
        ) {
            return toErrorResult(`Driver "${rawDriver}" is not permitted by capability boundary.`);
        }

        const rawExecutionMode = asString(input.executionMode);
        if (rawExecutionMode !== undefined && !VALID_EXECUTION_MODES.has(rawExecutionMode)) {
            return toErrorResult(
                `Invalid executionMode "${rawExecutionMode}"; expected "local-hybrid" or "devshell-strict".`,
            );
        }

        const rawApprovalProfile = asString(input.approvalProfile);
        if (rawApprovalProfile !== undefined && !VALID_APPROVAL_PROFILES.has(rawApprovalProfile)) {
            return toErrorResult(
                `Invalid approvalProfile "${rawApprovalProfile}"; expected "plan", "supervised", "workspace-auto", or "full-auto".`,
            );
        }

        const rawReasoningEffort = asString(input.reasoningEffort);
        if (rawReasoningEffort !== undefined && !VALID_REASONING_EFFORTS.has(rawReasoningEffort)) {
            return toErrorResult(
                `Invalid reasoningEffort "${rawReasoningEffort}"; expected "none", "low", "medium", "high", or "xhigh".`,
            );
        }

        const spawnInput: AgentSpawnInput = {
            name,
            task,
            ...(asString(input.profile) !== undefined ? { profile: asString(input.profile) } : {}),
            ...(asBoolean(input.fork) !== undefined ? { fork: asBoolean(input.fork) } : {}),
            ...(rawDriver !== undefined ? { driver: rawDriver as DriverKind } : {}),
            ...(asString(input.driverInstanceId) !== undefined
                ? { driverInstanceId: asString(input.driverInstanceId) }
                : {}),
            ...(asString(input.model) !== undefined ? { model: asString(input.model) } : {}),
            ...(asBoolean(input.worktree) !== undefined
                ? { worktree: asBoolean(input.worktree) }
                : {}),
            ...(rawExecutionMode !== undefined
                ? { executionMode: rawExecutionMode as ExecutionMode }
                : {}),
            ...(rawApprovalProfile !== undefined
                ? { approvalProfile: rawApprovalProfile as ApprovalProfile }
                : {}),
            ...(rawReasoningEffort !== undefined
                ? { reasoningEffort: rawReasoningEffort as ReasoningEffort }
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
        const targetIdList = [...targetIds];
        const collectEvents = (
            afterSeq: number,
        ): { events: AgentPollEvent[]; highestScannedSeq: number } => {
            const listed = this.#host.store.listPollEventsAfter(
                this.#host.store.eventLogId,
                afterSeq,
                targetIdList,
                200,
            );
            if (!listed.valid) {
                return {
                    events: [],
                    highestScannedSeq: Math.max(afterSeq, this.#host.store.latestSeq),
                };
            }
            const events: AgentPollEvent[] = [];
            for (const env of listed.events) {
                const pollEvent = this.#envelopeToPollEvent(env, targetIds, scope.threadId);
                if (pollEvent) {
                    events.push(pollEvent);
                }
            }
            return { events, highestScannedSeq: listed.highestScannedSeq };
        };

        let collected = collectEvents(cursor);

        if (collected.events.length === 0 && timeoutMs > 0 && !signal.aborted) {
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
            collected = collectEvents(cursor);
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

        const result: AgentPollResult = {
            self: scope.selfPath,
            cursor: collected.highestScannedSeq,
            events: collected.events,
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

        // B-5: forbid self-targeting and forbid interrupting non-descendants
        if (target.id === scope.threadId) {
            return toErrorResult("Cannot execute agent_interact on self.");
        }
        if (
            mode === "interrupt" &&
            (target.sid !== scope.sid || !isDescendantPath(target.path, scope.selfPath))
        ) {
            return toErrorResult(
                'Mode "interrupt" is only permitted for descendant agents within the same session.',
            );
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

        // B-5: unconditional same-session descendant requirement (never self, ancestor, sibling, or cross-session)
        if (target.id === scope.threadId) {
            return toErrorResult("Cannot execute agent_manage on self.");
        }
        if (target.sid !== scope.sid || !isDescendantPath(target.path, scope.selfPath)) {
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
