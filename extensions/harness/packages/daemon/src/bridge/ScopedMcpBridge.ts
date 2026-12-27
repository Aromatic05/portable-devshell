import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { HIDDEN_INTERNAL_BRIDGE_TOOLS } from "@portable-devshell/harness-bridge-devshell";
import type * as C from "@portable-devshell/harness-contracts";
import {
    asString,
    compactObj,
    formatErrorMessage,
    isRecord,
    setBoundedMapEntry,
    type DriverToolDescriptor,
    type DriverToolExecutionResult,
    type DriverToolExecutor,
} from "@portable-devshell/harness-driver-core";

import {
    handleAgentInspect,
    handleAgentInteract,
    handleAgentManage,
    handleAgentPoll,
    handleAgentSpawn,
} from "./handlers/AgentTools.js";
import { handleChannel, handleEventWait, handleTriggerManage } from "./handlers/AutomationTools.js";
import { handleBoard, handleMemory, handleUiRender } from "./handlers/MemoryTools.js";
import { McpHttpSseTransport } from "./HttpSseTransport.js";
import {
    READ_ONLY_TOOLS,
    enforceBridgePolicy,
    enforceNativeBridgePolicy,
    resolveEffectivePolicy,
} from "./PolicyGuard.js";
import {
    AGENT_INSPECT_TOOL,
    AGENT_INTERACT_TOOL,
    AGENT_PEER_TOOLS,
    AGENT_SPAWN_TOOL,
    BOARD_TOOL,
    CHANNEL_TOOL,
    DETACHED_TASK_HINT,
    DETACHED_TASK_RE,
    EVENT_WAIT_TOOL,
    MAX_BRIDGE_TOOL_OUTPUT_BYTES,
    MEMORY_TOOL,
    TOOL_CALL_DESCRIPTOR,
    TOOL_CALL_NAME,
    TOOL_SEARCH_NAME,
    TRIGGER_MANAGE_TOOL,
    UI_RENDER_TOOL,
    buildToolSearchDescriptor,
    capBridgeJsonOutput,
    errRes,
    packToolSearch,
    partitionTools,
    scoreToolsForQuery,
    type BridgeScopeGrant,
    type BridgeToolListOptions,
    type IssuedBridgeScope,
    type ScopedBridgeHost,
} from "./ToolCatalog.js";

const MAX_DEFERRED_SESSIONS = 256;

export class ScopedMcpBridge {
    readonly #host: ScopedBridgeHost;
    readonly #scopesByToken = new Map<string, BridgeScopeGrant>();
    readonly #tokensByThread = new Map<string, Set<string>>();
    readonly #loadedToolsBySession = new Map<string, Set<string>>();
    readonly #transport: McpHttpSseTransport;

    constructor(host: ScopedBridgeHost) {
        this.#host = host;
        this.#transport = new McpHttpSseTransport({
            resolveScope: (token) => this.resolveScope(token),
            listToolsForScope: (scope, opts) => this.listToolsForScope(scope, opts),
            callToolForScope: (scope, name, input, signal, onProgress, opts) =>
                this.callToolForScope(scope, name, input, signal, onProgress, opts),
            onSessionClosed: (sessionId) => this.#loadedToolsBySession.delete(sessionId),
        });
    }

    issueScope(grant: BridgeScopeGrant): IssuedBridgeScope {
        const token = randomBytes(24).toString("base64url");
        this.#scopesByToken.set(token, grant);
        let set = this.#tokensByThread.get(grant.threadId);
        if (!set) this.#tokensByThread.set(grant.threadId, (set = new Set()));
        set.add(token);
        return { token, scope: grant };
    }

    resolveScope = (token: string): BridgeScopeGrant | undefined => this.#scopesByToken.get(token);

    revokeScope(token: string): void {
        const grant = this.#scopesByToken.get(token);
        if (!grant) return;
        this.#scopesByToken.delete(token);
        this.#transport.closeSessionsForToken(token);
        const set = this.#tokensByThread.get(grant.threadId);
        if (set) {
            set.delete(token);
            if (set.size === 0) {
                this.#tokensByThread.delete(grant.threadId);
                this.#loadedToolsBySession.delete(`thread:${grant.threadId}`);
            }
        }
    }

    revokeThreadScopes(threadId: string): void {
        const tokens = this.#tokensByThread.get(threadId);
        if (tokens) {
            for (const t of tokens) {
                this.#scopesByToken.delete(t);
                this.#transport.closeSessionsForToken(t);
            }
            this.#tokensByThread.delete(threadId);
        }
        this.#loadedToolsBySession.delete(`thread:${threadId}`);
    }

    notifyToolsListChanged = (threadId: string): void =>
        this.#transport.notifyToolsListChanged(threadId);

    handleHttpRequest = (req: IncomingMessage, res: ServerResponse): Promise<void> =>
        this.#transport.handleRequest(req, res);

    createDirectToolExecutor(
        scope: BridgeScopeGrant,
        options?: BridgeToolListOptions,
    ): DriverToolExecutor {
        return {
            listTools: async () => this.listToolsForScope(scope, options),
            callTool: async (name, input, signal, onProgress) =>
                await this.callToolForScope(scope, name, input, signal, onProgress, options),
        };
    }

    listAllAvailableTools(scope: BridgeScopeGrant): readonly DriverToolDescriptor[] {
        const policy = resolveEffectivePolicy(this.#host, scope);
        const isPlan = policy.approvalProfile === "plan";
        const tools: DriverToolDescriptor[] = [];
        if (scope.executionMode !== "devshell-disabled" && scope.toolSurface) {
            for (const t of scope.toolSurface.tools) {
                if (
                    HIDDEN_INTERNAL_BRIDGE_TOOLS.has(t.name) ||
                    (isPlan && !READ_ONLY_TOOLS.has(t.name))
                )
                    continue;
                tools.push({
                    name: t.name,
                    description: t.description,
                    inputSchema: t.inputSchema,
                    source: "bridge",
                });
            }
        }
        tools.push(AGENT_INSPECT_TOOL, AGENT_INTERACT_TOOL, MEMORY_TOOL, UI_RENDER_TOOL);
        const canSpawn =
            !isPlan &&
            scope.canSpawn &&
            policy.boundary.canSpawn &&
            scope.currentDepth < scope.maxDepth &&
            policy.boundary.maxDepth > 0;
        if (canSpawn) tools.push(AGENT_SPAWN_TOOL);
        const hasSessionPeers =
            this.#host.store.listChildThreads(scope.threadId).length > 0 ||
            this.#host.store.listSessionThreads(scope.sid).length > 1 ||
            scope.parentPath !== undefined;
        if (hasSessionPeers) tools.push(...AGENT_PEER_TOOLS);
        if (canSpawn || hasSessionPeers) tools.push(BOARD_TOOL);
        tools.push(EVENT_WAIT_TOOL, TRIGGER_MANAGE_TOOL, CHANNEL_TOOL);
        return tools;
    }

    listToolsForScope(
        scope: BridgeScopeGrant,
        options?: BridgeToolListOptions,
    ): readonly DriverToolDescriptor[] {
        const mode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        const all = this.listAllAvailableTools(scope);
        if (mode === "eager") return all;
        const { direct, deferred } = partitionTools(scope, all, options);
        if (!deferred.length) return direct;
        const searchTool = buildToolSearchDescriptor(deferred, mode);
        if (mode === "deferred-proxy") return [...direct, searchTool, TOOL_CALL_DESCRIPTOR];
        const loaded = this.#getLoadedTools(options?.sessionId ?? `thread:${scope.threadId}`);
        return [
            ...direct,
            ...(loaded ? deferred.filter((t) => loaded.has(t.name)) : []),
            searchTool,
        ];
    }

    getToolSurfaceStats(
        scope: BridgeScopeGrant,
        options?: BridgeToolListOptions,
    ): C.ThreadToolSurfaceStats {
        const exposureMode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        const all = this.listAllAvailableTools(scope);
        const devshellEnabled =
            scope.executionMode !== "devshell-disabled" && scope.toolSurface !== undefined;
        if (exposureMode === "eager")
            return { directCount: all.length, searchableCount: 0, exposureMode, devshellEnabled };
        return {
            directCount: this.listToolsForScope(scope, options).length,
            searchableCount: partitionTools(scope, all, options).deferred.length,
            exposureMode,
            devshellEnabled,
        };
    }

    async callToolForScope(
        scope: BridgeScopeGrant,
        toolName: string,
        rawInput: C.JsonValue,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
        options?: BridgeToolListOptions,
    ): Promise<DriverToolExecutionResult> {
        signal.throwIfAborted();
        const input: Record<string, unknown> = isRecord(rawInput) ? rawInput : {};
        if (toolName === TOOL_SEARCH_NAME) return this.#handleToolSearch(scope, input, options);
        if (toolName === TOOL_CALL_NAME)
            return await this.#handleToolCall(scope, input, signal, onProgress, options);
        if (
            scope.executionMode !== "devshell-disabled" &&
            !HIDDEN_INTERNAL_BRIDGE_TOOLS.has(toolName) &&
            scope.toolSurface?.tools.some((t) => t.name === toolName)
        ) {
            const gateErr = await enforceBridgePolicy(this.#host, scope, toolName, rawInput);
            if (gateErr !== undefined) return errRes(gateErr);
            try {
                const res = await scope.toolSurface.callTool({
                    toolName,
                    input: rawInput,
                    signal,
                    ...compactObj({ onProgress }),
                });
                let output = res.text;
                if (
                    toolName === "ds_bash_run" &&
                    !res.isError &&
                    DETACHED_TASK_RE.test(output) &&
                    this.#isDeferred(scope, "ds_task_inspect", options)
                ) {
                    output = `${output}${DETACHED_TASK_HINT}`;
                }
                return {
                    output,
                    ...(res.isError ? { isError: true } : {}),
                    ...compactObj({ raw: res.structured }),
                };
            } catch (e) {
                return errRes(formatErrorMessage(e));
            }
        }
        const handlers: Record<
            string,
            () => DriverToolExecutionResult | Promise<DriverToolExecutionResult>
        > = {
            memory: () => handleMemory(this.#host, scope, input),
            ui_render: () => handleUiRender(this.#host, scope, input),
            board: () => handleBoard(this.#host, scope, input),
            agent_inspect: () => handleAgentInspect(this.#host, scope, input),
            agent_spawn: () =>
                handleAgentSpawn(this.#host, scope, input, () =>
                    this.notifyToolsListChanged(scope.threadId),
                ),
            agent_poll: () => handleAgentPoll(this.#host, scope, input, signal),
            agent_interact: () => handleAgentInteract(this.#host, scope, input),
            agent_manage: () => handleAgentManage(this.#host, scope, input),
            event_wait: () => handleEventWait(this.#host, scope, input, signal, onProgress),
            trigger_manage: () => handleTriggerManage(this.#host, scope, input),
            channel: () => handleChannel(this.#host, scope, input),
        };
        const fn = handlers[toolName];
        if (!fn) return errRes(`Unknown or unavailable bridge tool: ${toolName}`);
        const nativeGateErr = await enforceNativeBridgePolicy(
            this.#host,
            scope,
            toolName,
            input,
            rawInput,
        );
        if (nativeGateErr !== undefined) return errRes(nativeGateErr);
        const result = await fn();
        if (
            !result.isError &&
            result.raw !== undefined &&
            Buffer.byteLength(result.output, "utf8") > MAX_BRIDGE_TOOL_OUTPUT_BYTES
        ) {
            return capBridgeJsonOutput(result.raw, { sessionId: scope.sid, toolName });
        }
        return result;
    }

    #getLoadedTools(key: string): ReadonlySet<string> | undefined {
        const set = this.#loadedToolsBySession.get(key);
        if (!set) return undefined;
        this.#loadedToolsBySession.delete(key);
        this.#loadedToolsBySession.set(key, set);
        return set;
    }

    #isDeferred(scope: BridgeScopeGrant, name: string, options?: BridgeToolListOptions): boolean {
        const mode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        if (mode === "eager") return false;
        if (
            !partitionTools(scope, this.listAllAvailableTools(scope), options).deferred.some(
                (t) => t.name === name,
            )
        )
            return false;
        return (
            mode !== "deferred" ||
            !this.#getLoadedTools(options?.sessionId ?? `thread:${scope.threadId}`)?.has(name)
        );
    }

    #handleToolSearch(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
        options?: BridgeToolListOptions,
    ): DriverToolExecutionResult {
        const trimmed = (asString(input.query) ?? "").trim();
        const mode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        const all = this.listAllAvailableTools(scope).filter(
            (t) => t.name !== TOOL_SEARCH_NAME && t.name !== TOOL_CALL_NAME,
        );
        const { deferred } = partitionTools(scope, all, options);
        const terms = trimmed
            .toLowerCase()
            .split(/[^a-z0-9_]+/u)
            .filter(Boolean);
        if (!terms.length || trimmed === "*" || trimmed.toLowerCase() === "list") {
            const cat = deferred.length ? deferred : all;
            return packToolSearch({
                query: trimmed || "*",
                candidates: cat,
                totalMatches: cat.length,
                includeSchemas: false,
            });
        }
        const { top, totalMatches } = scoreToolsForQuery(all, trimmed);
        if (mode === "deferred" && top.length) {
            const key = options?.sessionId ?? `thread:${scope.threadId}`;
            const set = this.#loadedToolsBySession.get(key) ?? new Set<string>();
            for (const t of top) set.add(t.name);
            setBoundedMapEntry(this.#loadedToolsBySession, key, set, MAX_DEFERRED_SESSIONS);
            this.notifyToolsListChanged(scope.threadId);
        }
        return packToolSearch({
            query: trimmed,
            candidates: top,
            totalMatches,
            includeSchemas: mode !== "deferred",
        });
    }

    async #handleToolCall(
        scope: BridgeScopeGrant,
        input: Record<string, unknown>,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
        options?: BridgeToolListOptions,
    ): Promise<DriverToolExecutionResult> {
        const name = asString(input.name)?.trim();
        if (!name) return errRes('tool_call requires a non-empty string "name".');
        if (name === TOOL_SEARCH_NAME || name === TOOL_CALL_NAME)
            return errRes(`Recursive invocation of "${name}" via tool_call is not permitted.`);
        if (!this.listAllAvailableTools(scope).some((t) => t.name === name))
            return errRes(`Unknown or unavailable bridge tool: ${name}`);
        return await this.callToolForScope(
            scope,
            name,
            (input.arguments ?? {}) as C.JsonValue,
            signal,
            onProgress,
            options,
        );
    }
}
