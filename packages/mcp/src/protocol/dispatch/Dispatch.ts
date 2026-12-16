import {
    bootstrapToolNamespace,
    contextErrorCodes,
    controlErrorCodes,
    createRemoteError,
    isRemoteInstanceAllowed,
    statelessMcpContextId,
    toolNamespace,
    toolSupportsRemoteInstance,
    type ContextTransport,
    type ToolCallApi,
    type ToolCallHookValue,
    type JsonValue,
    type ContextEnvironment,
    type ContextRecord,
    type ToolCallContext,
    type ToolCallProvenance,
} from "@portable-devshell/shared";

import {
    createMcpContextSelector,
    readMcpContextInput,
    stripMcpContextId,
    type McpContextSelector,
} from "../context/Selector.js";
import {
    getMcpModePolicy,
    resolveMcpMaxSyncWaitMs,
    type McpModePolicy,
} from "../ModePolicy.js";
import {
    presentMcpEndpointResult,
    throwIfMcpEndpointAborted,
} from "../call/Boundary.js";
import type { McpEndpointCatalog } from "../tool/Catalog.js";
import {
    readMcpProvenanceInput,
    readMcpRoutedInput,
} from "../tool/Input.js";
import type { McpEndpointCallContext } from "../call/Port.js";
import { McpNativeToolResult, type McpEndpointResult } from "../call/Boundary.js";
import type { McpToolProvenanceRecorder } from "../tool/Provenance.js";
import { mcpEndpointToolNotExposed } from "../call/Boundary.js";

export type { McpEndpointCallContext } from "../call/Port.js";

export interface McpEndpointDispatchOptions {
    catalog: McpEndpointCatalog;
    context: Pick<ContextTransport, "resolve">;
    contextSelector?: McpContextSelector;
    instanceName: string;
    maxSyncWaitMs?: number;
    remoteAcl?: readonly string[] | (() => readonly string[] | undefined);
    toolProvenance?: McpToolProvenanceRecorder;
    tools: ToolCallApi;
}

interface McpAcceptedCall {
    value: ToolCallHookValue;
    workspaceAdvice: string[];
}

export class McpEndpointDispatch {
    readonly #catalog: McpEndpointCatalog;
    readonly #context: Pick<ContextTransport, "resolve">;
    readonly #contextSelector: McpContextSelector;
    readonly #policy: McpModePolicy;
    readonly #instanceName: string;
    readonly #maxSyncWaitMs?: number;
    readonly #explicitMaxSyncWaitMs: boolean;
    readonly #remoteAcl: () => readonly string[] | undefined;
    readonly #toolProvenance?: McpToolProvenanceRecorder;
    readonly #tools: ToolCallApi;

    constructor(options: McpEndpointDispatchOptions) {
        this.#catalog = options.catalog;
        this.#context = options.context;
        this.#contextSelector =
            options.contextSelector ?? createMcpContextSelector("explicit");
        this.#policy = getMcpModePolicy(this.#contextSelector.id);
        this.#instanceName = options.instanceName;
        this.#explicitMaxSyncWaitMs =
            options.maxSyncWaitMs !== undefined ||
            (process.env.DEVSHELL_MCP_MAX_SYNC_WAIT_MS?.trim().length ?? 0) > 0;
        this.#maxSyncWaitMs = resolveMcpMaxSyncWaitMs(
            this.#contextSelector.id,
            options.maxSyncWaitMs,
        );
        const acl = options.remoteAcl;
        this.#remoteAcl = typeof acl === "function" ? acl : () => acl;
        this.#toolProvenance = options.toolProvenance;
        this.#tools = options.tools;
    }

    async callTool(
        toolName: string,
        input: JsonValue,
        requestContext: McpEndpointCallContext,
        signal?: AbortSignal,
        onExecuted?: (callId: string, value: Readonly<ToolCallHookValue>, result: JsonValue) => void,
        onProgress?: (progress: JsonValue) => void,
    ): Promise<McpEndpointResult> {
        const startedAt = Date.now();
        throwIfMcpEndpointAborted(signal);
        const selection = this.#catalog.selectForCall(toolName);

        if (selection === undefined) {
            throw mcpEndpointToolNotExposed(toolName, this.#instanceName);
        }
        const selected = selection.entry;

        if (toolNamespace(toolName) === bootstrapToolNamespace) {
            return await this.#tools.call(
                this.#instanceName,
                toolName,
                input,
                {
                    contextMode: this.#contextSelector.id,
                    externalBindings:
                        this.#contextSelector.bindings(requestContext),
                    principal: requestContext.principal,
                    requestId: requestContext.requestId,
                    source: "mcp",
                },
                signal,
            );
        }

        const appOnlyInteraction = isAppOnlyInteractionTool(toolName);
        const provenanceInput = readMcpProvenanceInput(input);
        input = provenanceInput.input;
        const stateless = this.#policy.stateless;
        if (stateless && this.#policy.stripClientCtxId) {
            input = stripMcpContextId(input);
        }
        const resolvedContext = stateless ? undefined : appOnlyInteraction
            ? await this.#resolveAppOnlyContext(
                  input,
                  requestContext,
              )
            : await this.#contextSelector.resolve(
                  this.#context,
                  input,
                  requestContext,
                  {
                      touch: false,
                  },
              );
        if (resolvedContext !== undefined) input = resolvedContext.input;
        const routed =
            selected.scope !== "*" && toolSupportsRemoteInstance(toolName)
                ? readMcpRoutedInput(
                      input,
                      selection.instanceRoutingEnabled,
                      this.#instanceName,
                  )
                : { input, instance: this.#instanceName };
        if (routed.instance !== this.#instanceName) {
            if (
                !isRemoteInstanceAllowed(
                    this.#instanceName,
                    routed.instance,
                    this.#remoteAcl(),
                )
            ) {
                throw createRemoteError({
                    code: controlErrorCodes.invalidTarget,
                    details: {
                        entryInstance: this.#instanceName,
                        instance: routed.instance,
                    },
                    message: `Instance ${routed.instance} is not accessible from ${this.#instanceName}.`,
                    retryable: false,
                });
            }
            if (resolvedContext !== undefined) {
                // Validate an explicit target before entering ToolCall ingress.
                // A missing or masked attachment must never reach a Worker.
                await this.#context.resolve({
                    ctxId: resolvedContext.record.ctxId,
                    entryInstance: this.#instanceName,
                    instance: routed.instance,
                    principal: requestContext.principal,
                    touch: false,
                });
            }
        }
        const context: ToolCallContext = resolvedContext === undefined ? {
            contextMode: "stateless",
            ctxId: statelessMcpContextId,
            entryInstance: this.#instanceName,
            principal: requestContext.principal,
            requestId: requestContext.requestId,
            source: "mcp",
        } : this.#createToolContext(
            resolvedContext.record,
            requestContext,
            routed.instance,
            signal,
        );
        if (toolName === "file_grep" && requestContext.grepPageBytes !== undefined) {
            context.grepPageBytes = requestContext.grepPageBytes;
        }
        let accepted: McpAcceptedCall | undefined;
        let nativeResult = false;
        const prepareCall = async (
            callId: string,
            finalValue: ToolCallHookValue,
        ): Promise<McpAcceptedCall> => {
            accepted = await this.#prepareCall(
                callId,
                finalValue,
                toolName,
                routed.instance,
                requestContext,
                provenanceInput.provenance,
            );
            return accepted;
        };
        const baseCallInput =
            this.#policy.defaultFileEditResultDetail !== undefined &&
            toolName === "file_edit" &&
            isRecord(routed.input) &&
            routed.input.resultDetail === undefined
                ? {
                      ...routed.input,
                      resultDetail: this.#policy.defaultFileEditResultDetail,
                  }
                : routed.input;
        const syncCap = clampMcpSyncWaitInput(
            toolName,
            baseCallInput,
            this.#maxSyncWaitMs,
            this.#policy.stateless,
            this.#explicitMaxSyncWaitMs,
            startedAt,
        );
        if (syncCap.deadlineMs !== undefined) context.syncDeadlineMs = syncCap.deadlineMs;
        const callInput = syncCap.input;
        const result = await this.#tools.call(
                routed.instance,
                toolName,
                callInput,
                context,
                signal,
                async (structured, _callId, nextPresentation) => {
                    nativeResult = nextPresentation !== undefined;
                    if (accepted !== undefined) onExecuted?.(_callId, accepted.value, structured);
                    return structured;
                },
                async (rewrittenInput, callId, value) => {
                    await prepareCall(callId, value);
                    return rewrittenInput;
                },
                onProgress,
            );
        const presented = presentMcpEndpointResult(result, nativeResult);
        const advice = [...(accepted?.workspaceAdvice ?? [])];
        const waited = runningTimeoutWaitMs(presented);
        if (syncCap.requestedWaitMs !== undefined && waited !== undefined && waited < syncCap.requestedWaitMs) {
            advice.push(
                `Sync wait capped at ${waited}ms to stay within MCP client timeouts; task is still running—poll with task_input using the returned cursor.`,
            );
        }
        return appendWorkspaceAdvice(presented, advice);
    }

    async #prepareCall(
        callId: string,
        value: ToolCallHookValue,
        toolName: string,
        routedInstance: string,
        requestContext: McpEndpointCallContext,
        provenance: ToolCallProvenance,
    ): Promise<McpAcceptedCall> {
        const { instance, ctxId } = value.context;
        if (this.#policy.stateless) {
            if (
                instance !== routedInstance ||
                !isRemoteInstanceAllowed(
                    this.#instanceName,
                    instance,
                    this.#remoteAcl(),
                ) ||
                value.toolName !== toolName ||
                ctxId !== statelessMcpContextId ||
                value.context.contextMode !== "stateless" ||
                value.context.workspace !== undefined
            ) {
                throw createRemoteError({
                    code: contextErrorCodes.invalid,
                    message: "Stateless tool calls cannot change tool, instance, or Context.",
                    retryable: false,
                });
            }
        } else {
            await this.#context.resolve({
                ctxId: ctxId!,
                entryInstance: this.#instanceName,
                instance,
                principal: requestContext.principal,
                touch: true,
            });
        }
        const workspaceAdvice: string[] = [];
        if (hasToolProvenance(provenance) && this.#toolProvenance !== undefined) {
            await this.#toolProvenance.record({ callId, ...provenance, instance }).catch(() => undefined);
        }
        return { value, workspaceAdvice };
    }


    #createToolContext(
        record: ContextRecord,
        requestContext: McpEndpointCallContext,
        instance: string,
        signal?: AbortSignal,
    ): ToolCallContext {
        const environment = contextEnvironment(record, instance);
        const context: ToolCallContext = {
            ctxId: record.ctxId,
            entryInstance: this.#instanceName,
            requestId: requestContext.requestId,
            source: "mcp",
            ...(environment?.workspace === undefined
                ? {}
                : { workspace: environment.workspace }),
        };
        throwIfMcpEndpointAborted(signal);
        return context;
    }

    async #resolveAppOnlyContext(
        input: JsonValue,
        requestContext: McpEndpointCallContext,
    ): Promise<{ input: JsonValue; record: ContextRecord }> {
        const contextInput = readMcpContextInput(input);
        const record = await this.#context.resolve({
            ctxId: contextInput.ctxId,
            instance: this.#instanceName,
            principal: requestContext.principal,
            touch: true,
        });
        return { input: contextInput.input, record };
    }

}

export function isAppOnlyInteractionTool(toolName: string): boolean {
    return (
        toolName === "mcpapp_reconnect" ||
        toolName === "mcpapp_snapshot" ||
        toolName === "mcpapp_watch" ||
        toolName === "mcpapp_reentry" ||
        toolName === "mcpapp_action"
    );
}

function hasToolProvenance(provenance: ToolCallProvenance): boolean {
    return (
        provenance.purpose !== undefined || provenance.explanation !== undefined
    );
}

function contextEnvironment(
    record: ContextRecord,
    instance: string,
): ContextEnvironment | undefined {
    return record.environments.find(
        (environment) => environment.instance === instance,
    );
}

function appendWorkspaceAdvice(
    result: McpEndpointResult,
    comments: readonly string[],
): McpEndpointResult {
    if (comments.length === 0) return result;
    if (result instanceof McpNativeToolResult) {
        return new McpNativeToolResult({
            ...(result._meta === undefined ? {} : { _meta: result._meta }),
            content: result.content,
            isError: result.isError,
            structuredContent: appendStructuredComments(
                result.structuredContent,
                comments,
            ),
        });
    }
    return appendStructuredComments(result, comments);
}

function appendStructuredComments(
    value: JsonValue,
    comments: readonly string[],
): JsonValue {
    if (!isRecord(value)) return value;
    const existing = Array.isArray(value.comment)
        ? value.comment.filter(
              (entry): entry is string =>
                  typeof entry === "string" && entry.length > 0,
          )
        : [];
    return {
        ...value,
        comment: [...new Set([...existing, ...comments])],
    };
}

const DEFAULT_BASH_WAIT_MS = 10_000;
const DEFAULT_TASK_INPUT_WAIT_MS = 5_000;
const DEFAULT_CODE_EVAL_TIMEOUT_MS = 120_000;
const CONTEXT_BASH_HANDOFF_MS = 180_000;
const CONTEXT_TASK_INPUT_HANDOFF_MS = 120_000;

function clampMcpSyncWaitInput(
    toolName: string,
    input: JsonValue,
    maxSyncWaitMs: number | undefined,
    stateless: boolean,
    explicitCap: boolean,
    startedAt: number,
): { input: JsonValue; deadlineMs?: number; requestedWaitMs?: number } {
    if (maxSyncWaitMs === undefined || !isRecord(input)) {
        return { input };
    }
    const deadlineMs = startedAt + maxSyncWaitMs;
    if (toolName === "bash_run" || toolName === "task_input") {
        const defaultWait =
            toolName === "bash_run"
                ? DEFAULT_BASH_WAIT_MS
                : DEFAULT_TASK_INPUT_WAIT_MS;
        const requestedWait =
            typeof input.waitMs === "number" && Number.isSafeInteger(input.waitMs)
                ? input.waitMs
                : defaultWait;
        // Preserve explicit durable Wait handoff requests in context-bound modes
        // unless the operator explicitly configured a lower sync wait cap.
        if (!stateless && !explicitCap) {
            const isDurableHandoff =
                toolName === "bash_run"
                    ? requestedWait >= CONTEXT_BASH_HANDOFF_MS
                    : input.untilExit === true &&
                      requestedWait >= CONTEXT_TASK_INPUT_HANDOFF_MS;
            if (isDurableHandoff) {
                return { input };
            }
        }
        return {
            input: requestedWait > maxSyncWaitMs ? { ...input, waitMs: maxSyncWaitMs } : input,
            deadlineMs,
            requestedWaitMs: requestedWait,
        };
    }
    if (
        toolName === "code_eval" &&
        typeof input.source === "string" &&
        input.source.trim().length > 0
    ) {
        const requestedTimeout =
            typeof input.timeoutMs === "number" &&
            Number.isSafeInteger(input.timeoutMs)
                ? input.timeoutMs
                : DEFAULT_CODE_EVAL_TIMEOUT_MS;
        return {
            input: requestedTimeout > maxSyncWaitMs ? { ...input, timeoutMs: maxSyncWaitMs } : input,
            deadlineMs,
        };
    }
    return { input };
}

function runningTimeoutWaitMs(result: McpEndpointResult): number | undefined {
    const value =
        result instanceof McpNativeToolResult ? result.structuredContent : result;
    return (
        isRecord(value) &&
        value.termination === "running" &&
        value.waitReason === "timeout" && typeof value.waitMs === "number"
    ) ? value.waitMs : undefined;
}

function isRecord(
    value: JsonValue | undefined,
): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
