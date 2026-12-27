import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { HIDDEN_INTERNAL_BRIDGE_TOOLS } from "@portable-devshell/harness-bridge-devshell";
import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";
import * as Agent from "./handlers/AgentTools.js";
import { handleChannel, handleEventWait, handleTriggerManage } from "./handlers/AutomationTools.js";
import { handleBoard, handleMemory, handleUiRender } from "./handlers/MemoryTools.js";
import { McpHttpSseTransport } from "./HttpSseTransport.js";
import * as P from "./PolicyGuard.js";
import * as T from "./ToolCatalog.js";
const { asString, compactObj, formatErrorMessage, isRecord, setBoundedMapEntry } = Core;
const MAX_DEFERRED_SESSIONS = 256;
const MAX_APPENDED_SCHEMA_CHARS = 4_000;
const INVALID_ARGS_ERR_RE =
    /tool\.invalidArguments|invalid\s+(?:arguments?|input|params?|parameters?|field|value|memory\s+scope|action|command)|(?:missing|unknown|unexpected)\s+(?:required\s+)?(?:field|property|parameter|argument)|\brequires\s+(?:a\s+|an\s+|non-empty\s+|action\b|view\b|scope\b|"|')|\bmust\s+(?:be|equal|match)\b|failed\s+schema\s+validation|expected\s+"[^"]+"/iu;
const NON_VALIDATION_ERR_RE =
    /permission\s+denied|plan\s+mode\s+is\s+read-only|denied\s+by\s+(?:approval|permission)|escapes\s+the\s+permitted|unknown\s+or\s+unavailable\s+instance/iu;
function isInvalidArgumentsResult(res: Core.DriverToolExecutionResult): boolean {
    if (!res.isError) return false;
    if (isRecord(res.raw)) {
        if (res.raw.code === "tool.invalidArguments") return true;
        if (isRecord(res.raw.error) && res.raw.error.code === "tool.invalidArguments") return true;
    }
    return INVALID_ARGS_ERR_RE.test(res.output) && !NON_VALIDATION_ERR_RE.test(res.output);
}
export class ScopedMcpBridge {
    readonly #host: T.ScopedBridgeHost;
    readonly #scopesByToken = new Map<string, T.BridgeScopeGrant>();
    readonly #tokensByThread = new Map<string, Set<string>>();
    readonly #loadedToolsBySession = new Map<string, Set<string>>();
    readonly #transport: McpHttpSseTransport;
    constructor(host: T.ScopedBridgeHost) {
        this.#host = host;
        this.#transport = new McpHttpSseTransport({
            resolveScope: (token) => this.resolveScope(token),
            listToolsForScope: (scope, opts) => this.listToolsForScope(scope, opts),
            callToolForScope: (scope, name, input, signal, onProgress, opts) =>
                this.callToolForScope(scope, name, input, signal, onProgress, opts),
            onSessionClosed: (sessionId) => this.#loadedToolsBySession.delete(sessionId),
        });
    }
    issueScope(grant: T.BridgeScopeGrant): T.IssuedBridgeScope {
        const token = randomBytes(24).toString("base64url");
        this.#scopesByToken.set(token, grant);
        let set = this.#tokensByThread.get(grant.threadId);
        if (!set) this.#tokensByThread.set(grant.threadId, (set = new Set()));
        set.add(token);
        return { token, scope: grant };
    }
    resolveScope = (token: string): T.BridgeScopeGrant | undefined =>
        this.#scopesByToken.get(token);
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
    handleWebRequest = (req: Request): Promise<Response> => this.#transport.handleWebRequest(req);
    handleHttpRequest = (req: IncomingMessage, res: ServerResponse): Promise<void> =>
        this.#transport.handleRequest(req, res);
    close(): void {
        this.#transport.close();
    }
    createDirectToolExecutor(
        scope: T.BridgeScopeGrant,
        options?: T.BridgeToolListOptions,
    ): Core.DriverToolExecutor {
        return {
            listTools: async () => this.listToolsForScope(scope, options),
            callTool: (name, input, signal, onProgress) =>
                this.callToolForScope(scope, name, input, signal, onProgress, options),
        };
    }
    listAllAvailableTools(scope: T.BridgeScopeGrant): readonly Core.DriverToolDescriptor[] {
        const policy = P.resolveEffectivePolicy(this.#host, scope);
        const isPlan = policy.approvalProfile === "plan";
        const tools: Core.DriverToolDescriptor[] = [];
        if (scope.executionMode !== "devshell-disabled" && scope.toolSurface) {
            for (const t of scope.toolSurface.tools) {
                if (
                    HIDDEN_INTERNAL_BRIDGE_TOOLS.has(t.name) ||
                    (isPlan && !P.READ_ONLY_TOOLS.has(t.name))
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
        tools.push(T.AGENT_INSPECT_TOOL, T.MEMORY_TOOL, T.UI_RENDER_TOOL);
        if (!isPlan) tools.push(T.AGENT_INTERACT_TOOL);
        const canSpawn =
            !isPlan &&
            scope.canSpawn &&
            policy.boundary.canSpawn &&
            scope.currentDepth < scope.maxDepth &&
            policy.boundary.maxDepth > 0;
        if (canSpawn) tools.push(T.AGENT_SPAWN_TOOL);
        const hasPeers =
            this.#host.store.listChildThreads(scope.threadId).length > 0 ||
            this.#host.store.listSessionThreads(scope.sid).length > 1 ||
            scope.parentPath !== undefined;
        if (hasPeers) {
            tools.push(
                ...(isPlan
                    ? T.AGENT_PEER_TOOLS.filter((t) => t.name !== "agent_manage")
                    : T.AGENT_PEER_TOOLS),
            );
        }
        if (canSpawn || hasPeers) tools.push(T.BOARD_TOOL);
        tools.push(T.EVENT_WAIT_TOOL, T.TRIGGER_MANAGE_TOOL, T.CHANNEL_TOOL);
        return tools;
    }
    listToolsForScope(
        scope: T.BridgeScopeGrant,
        options?: T.BridgeToolListOptions,
    ): readonly Core.DriverToolDescriptor[] {
        const mode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        const all = this.listAllAvailableTools(scope);
        if (mode === "eager") return all;
        const { direct, deferred } = T.partitionTools(scope, all, options);
        if (!deferred.length) return direct;
        const searchTool = T.buildToolSearchDescriptor(deferred, mode);
        if (mode === "deferred-proxy") return [...direct, searchTool, T.TOOL_CALL_DESCRIPTOR];
        const loaded = this.#getLoadedTools(options?.sessionId ?? `thread:${scope.threadId}`);
        return [
            ...direct,
            ...(loaded ? deferred.filter((t) => loaded.has(t.name)) : []),
            searchTool,
        ];
    }
    getToolSurfaceStats(
        scope: T.BridgeScopeGrant,
        options?: T.BridgeToolListOptions,
    ): C.ThreadToolSurfaceStats {
        const exposureMode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        const all = this.listAllAvailableTools(scope);
        const devshellEnabled =
            scope.executionMode !== "devshell-disabled" && scope.toolSurface !== undefined;
        return exposureMode === "eager"
            ? { directCount: all.length, searchableCount: 0, exposureMode, devshellEnabled }
            : {
                  directCount: this.listToolsForScope(scope, options).length,
                  searchableCount: T.partitionTools(scope, all, options).deferred.length,
                  exposureMode,
                  devshellEnabled,
              };
    }
    async callToolForScope(
        scope: T.BridgeScopeGrant,
        toolName: string,
        rawInput: C.JsonValue,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
        options?: T.BridgeToolListOptions,
    ): Promise<Core.DriverToolExecutionResult> {
        signal.throwIfAborted();
        const input: Record<string, unknown> = isRecord(rawInput) ? rawInput : {};
        if (toolName === T.TOOL_SEARCH_NAME) return this.#handleToolSearch(scope, input, options);
        if (toolName === T.TOOL_CALL_NAME)
            return this.#handleToolCall(scope, input, signal, onProgress, options);
        if (
            scope.executionMode !== "devshell-disabled" &&
            !HIDDEN_INTERNAL_BRIDGE_TOOLS.has(toolName) &&
            scope.toolSurface?.tools.some((t) => t.name === toolName)
        ) {
            const gateErr = await P.enforceBridgePolicy(this.#host, scope, toolName, rawInput);
            if (gateErr !== undefined) return T.errRes(gateErr);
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
                    T.DETACHED_TASK_RE.test(output) &&
                    this.#isDeferred(scope, "ds_task_inspect", options)
                )
                    output = `${output}${T.DETACHED_TASK_HINT}`;
                return {
                    output,
                    ...(res.isError ? { isError: true } : {}),
                    ...compactObj({ raw: res.structured }),
                };
            } catch (e) {
                return T.errRes(formatErrorMessage(e));
            }
        }
        const h = this.#host;
        const handlers: Record<
            string,
            () => Core.DriverToolExecutionResult | Promise<Core.DriverToolExecutionResult>
        > = {
            memory: () => handleMemory(h, scope, input),
            ui_render: () => handleUiRender(h, scope, input),
            board: () => handleBoard(h, scope, input),
            agent_inspect: () => Agent.handleAgentInspect(h, scope, input),
            agent_spawn: () =>
                Agent.handleAgentSpawn(h, scope, input, () =>
                    this.notifyToolsListChanged(scope.threadId),
                ),
            agent_poll: () => Agent.handleAgentPoll(h, scope, input, signal),
            agent_interact: () => Agent.handleAgentInteract(h, scope, input),
            agent_manage: () => Agent.handleAgentManage(h, scope, input),
            event_wait: () => handleEventWait(h, scope, input, signal, onProgress),
            trigger_manage: () => handleTriggerManage(h, scope, input),
            channel: () => handleChannel(h, scope, input),
        };
        const fn = handlers[toolName];
        if (!fn) return T.errRes(`Unknown or unavailable bridge tool: ${toolName}`);
        const gate = await P.enforceNativeBridgePolicy(h, scope, toolName, input, rawInput);
        if (gate !== undefined) return T.errRes(gate);
        const result = await fn();
        return !result.isError &&
            result.raw !== undefined &&
            Buffer.byteLength(result.output, "utf8") > T.MAX_BRIDGE_TOOL_OUTPUT_BYTES
            ? T.capBridgeJsonOutput(result.raw, { sessionId: scope.sid, toolName })
            : result;
    }
    #getLoadedTools(key: string): ReadonlySet<string> | undefined {
        const set = this.#loadedToolsBySession.get(key);
        if (!set) return undefined;
        this.#loadedToolsBySession.delete(key);
        this.#loadedToolsBySession.set(key, set);
        return set;
    }
    #isDeferred(
        scope: T.BridgeScopeGrant,
        name: string,
        options?: T.BridgeToolListOptions,
    ): boolean {
        const mode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        if (mode === "eager") return false;
        if (
            !T.partitionTools(scope, this.listAllAvailableTools(scope), options).deferred.some(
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
        scope: T.BridgeScopeGrant,
        input: Record<string, unknown>,
        options?: T.BridgeToolListOptions,
    ): Core.DriverToolExecutionResult {
        const trimmed = (asString(input.query) ?? "").trim();
        const mode = options?.exposureMode ?? scope.exposureMode ?? "eager";
        const all = this.listAllAvailableTools(scope).filter(
            (t) => t.name !== T.TOOL_SEARCH_NAME && t.name !== T.TOOL_CALL_NAME,
        );
        const { deferred } = T.partitionTools(scope, all, options);
        const terms = trimmed
            .toLowerCase()
            .split(/[^a-z0-9_]+/u)
            .filter(Boolean);
        if (!terms.length || trimmed === "*" || trimmed.toLowerCase() === "list") {
            const cat = deferred.length ? deferred : all;
            return T.packToolSearch({
                query: trimmed || "*",
                candidates: cat,
                totalMatches: cat.length,
                includeSchemas: false,
                schemaOmittedNotice:
                    mode === "deferred"
                        ? 'inputSchema omitted from catalog listing; call tool_search("<exact_tool_name>") to load matching tools before calling them.'
                        : 'inputSchema omitted from catalog listing; call tool_search("<exact_tool_name>") to inspect full inputSchema before calling tool_call.',
            });
        }
        const { top, totalMatches } = T.scoreToolsForQuery(all, trimmed);
        if (mode === "deferred" && top.length) {
            const key = options?.sessionId ?? `thread:${scope.threadId}`;
            const set = this.#loadedToolsBySession.get(key) ?? new Set<string>();
            for (const t of top) set.add(t.name);
            setBoundedMapEntry(this.#loadedToolsBySession, key, set, MAX_DEFERRED_SESSIONS);
            this.notifyToolsListChanged(scope.threadId);
        }
        return T.packToolSearch({
            query: trimmed,
            candidates: top,
            totalMatches,
            includeSchemas: mode !== "deferred",
            ...(mode === "deferred"
                ? {
                      schemaOmittedNotice:
                          "Matched tools have been loaded into your active tool list; invoke them directly.",
                  }
                : {}),
        });
    }
    async #handleToolCall(
        scope: T.BridgeScopeGrant,
        input: Record<string, unknown>,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
        options?: T.BridgeToolListOptions,
    ): Promise<Core.DriverToolExecutionResult> {
        const name = asString(input.name)?.trim();
        if (!name) return T.errRes('tool_call requires a non-empty string "name".');
        if (name === T.TOOL_SEARCH_NAME || name === T.TOOL_CALL_NAME)
            return T.errRes(`Recursive invocation of "${name}" via tool_call is not permitted.`);
        const target = this.listAllAvailableTools(scope).find((t) => t.name === name);
        if (!target) return T.errRes(`Unknown or unavailable bridge tool: ${name}`);
        const res = await this.callToolForScope(
            scope,
            name,
            (input.arguments ?? {}) as C.JsonValue,
            signal,
            onProgress,
            options,
        );
        if (
            isInvalidArgumentsResult(res) &&
            isRecord(target.inputSchema) &&
            !res.output.includes("Expected inputSchema")
        ) {
            const schemaJson = JSON.stringify(target.inputSchema);
            const snippet =
                schemaJson.length <= MAX_APPENDED_SCHEMA_CHARS
                    ? schemaJson
                    : `${schemaJson.slice(0, MAX_APPENDED_SCHEMA_CHARS)}... [truncated]`;
            return {
                ...res,
                output: `${res.output}\n\nExpected inputSchema for "${name}":\n${snippet}`,
            };
        }
        return res;
    }
}
