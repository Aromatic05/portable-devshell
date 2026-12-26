import type { ToolCallRecordEventType } from "./Event.js";
import {
    runtimeErrorCodes,
    type CommandResult,
    type InstanceName,
    type JsonValue,
    type ToolCallContext,
    type ToolCallFailureStage,
    type ToolCallQuery,
    type ToolCallRecord,
} from "@portable-devshell/shared";

import type { ToolCallHistory } from "./History.js";
import { getErrorCode } from "../Error.js";
import { toEventData } from "./Event.js";
import { createToolCallScope, type ToolCallScope } from "../Context.js";
import type { WorkerInstanceBashToolResult } from "./Result.js";
import { commandResultOutput, readByteLength, stripCommandStreams } from "./Result.js";

interface WorkerInstanceToolAuditOptions {
    appendEvent(type: ToolCallRecordEventType, data?: JsonValue): Promise<unknown>;
    toolCallHistory: ToolCallHistory;
}

export type ToolCallRunningContext = ToolCallScope["eventContext"];

const MAX_EPHEMERAL_COMPLETED_PROVENANCE = 256;

export class WorkerInstanceToolAudit {
    readonly #appendEvent: WorkerInstanceToolAuditOptions["appendEvent"];
    readonly #ephemeral = new Map<string, ToolCallRecord>();
    readonly #ephemeralCompletedOrder: string[] = [];
    readonly #toolCallHistory: ToolCallHistory;

    constructor(options: WorkerInstanceToolAuditOptions) {
        this.#appendEvent = options.appendEvent;
        this.#toolCallHistory = options.toolCallHistory;
    }

    createScope(
        callId: string,
        toolName: string,
        input: JsonValue,
        context: ToolCallContext,
    ): ToolCallScope {
        return createToolCallScope(callId, toolName, input, context);
    }

    runningContext(scope: ToolCallScope): ToolCallRunningContext {
        return scope.eventContext;
    }

    abandon(callId: string): void {
        this.#toolCallHistory.abandon(callId);
    }

    async requested(scope: ToolCallScope): Promise<void> {
        await this.#toolCallHistory.started(
            scope.callId,
            scope.toolName,
            scope.inputSummary,
            scope.context,
            scope.startedAt,
            "queued",
            scope.input,
        );
    }

    async denied(scope: ToolCallScope, errorCode: string): Promise<void> {
        const completedAt = new Date().toISOString();
        await this.#toolCallHistory.denied(scope.callId, errorCode, completedAt);
        await this.#appendEvent(
            "toolCall.denied",
            toEventData({
                ...scope.eventContext,
                completedAt,
                errorCode,
                startedAt: scope.startedAt,
                status: "denied",
            }),
        ).catch((error: unknown) => {
            console.warn("ToolCall denied event could not be recorded:", error);
        });
    }

    async queued(scope: ToolCallScope): Promise<void> {
        if (!this.#toolCallHistory.hasActive(scope.callId)) await this.requested(scope);
        await this.#appendEvent(
            "toolCall.queued",
            toEventData({
                ...scope.eventContext,
                queuedAt: scope.startedAt,
                startedAt: scope.startedAt,
                status: "queued",
            }),
        ).catch((error: unknown) => {
            console.warn("ToolCall queue event could not be recorded:", error);
        });
    }

    async running(scope: ToolCallScope, runningContext: ToolCallRunningContext): Promise<void> {
        await this.#toolCallHistory.running(scope.callId);
        await this.#appendEvent(
            "toolCall.running",
            toEventData({
                ...runningContext,
                startedAt: scope.startedAt,
                status: "running",
            }),
        ).catch((error: unknown) => {
            console.warn("ToolCall running event could not be recorded:", error);
        });
    }

    async completed(
        scope: ToolCallScope,
        runningContext: ToolCallRunningContext,
        result: JsonValue,
        bashResult: WorkerInstanceBashToolResult | undefined,
        appendLogs: () => Promise<void>,
    ): Promise<void> {
        const completedAt = new Date().toISOString();
        await this.#toolCallHistory.completed(scope.callId, completedAt, {
            output: bashResult === undefined ? result : stripCommandStreams(result),
            ...(bashResult === undefined
                ? {}
                : {
                      exitCode: bashResult.exitCode,
                      stderrBytes: bashResult.stderrBytes,
                      stdoutBytes: bashResult.stdoutBytes,
                      termSignal: bashResult.termSignal,
                      termination: bashResult.termination,
                  }),
        });
        await appendLogs().catch((error: unknown) => {
            console.warn("ToolCall completion logs could not be recorded:", error);
        });
        await this.#appendEvent(
            "toolCall.completed",
            toEventData({
                ...runningContext,
                completedAt,
                exitCode: bashResult?.exitCode,
                startedAt: scope.startedAt,
                status: "completed",
                stderrBytes: bashResult?.stderrBytes,
                stdoutBytes: bashResult?.stdoutBytes,
                termSignal: bashResult?.termSignal,
                termination: bashResult?.termination,
            }),
        ).catch((error: unknown) => {
            console.warn("ToolCall completion event could not be recorded:", error);
        });
    }

    async nonRunning(
        scope: ToolCallScope,
        runningContext: ToolCallRunningContext,
        status: "queueTimeout" | "cancelled",
        errorCode: string,
    ): Promise<void> {
        const completedAt = new Date().toISOString();
        if (status === "queueTimeout") {
            await this.#toolCallHistory.queueTimeout(scope.callId, errorCode, completedAt);
        } else {
            await this.#toolCallHistory.cancelled(scope.callId, errorCode, completedAt);
        }
        await this.#appendEvent(
            status === "queueTimeout" ? "toolCall.queueTimeout" : "toolCall.cancelled",
            toEventData({
                ...runningContext,
                completedAt,
                errorCode,
                startedAt: scope.startedAt,
                status,
            }),
        ).catch((error: unknown) => {
            console.warn("ToolCall status event could not be recorded:", error);
        });
    }

    async failed(
        scope: ToolCallScope,
        runningContext: ToolCallRunningContext,
        errorCode: string,
        result: CommandResult | undefined,
        appendLogs: () => Promise<void>,
        failure?: {
            executionCompleted?: boolean;
            failureStage?: ToolCallFailureStage;
        },
    ): Promise<void> {
        const completedAt = new Date().toISOString();
        const completion =
            result === undefined && failure === undefined
                ? undefined
                : {
                      ...(failure ?? {}),
                      ...(result === undefined
                          ? {}
                          : {
                                exitCode: result.exitCode,
                                output: stripCommandStreams(commandResultOutput(result)),
                                stderrBytes: readByteLength(result.stderr),
                                stdoutBytes: readByteLength(result.stdout),
                            }),
                  };
        await this.#toolCallHistory.failed(scope.callId, errorCode, completedAt, completion);
        await appendLogs().catch((error: unknown) => {
            console.warn("ToolCall failure logs could not be recorded:", error);
        });
        await this.#appendEvent(
            "toolCall.failed",
            toEventData({
                ...runningContext,
                completedAt,
                errorCode,
                executionCompleted: failure?.executionCompleted,
                exitCode: result?.exitCode,
                failureStage: failure?.failureStage,
                startedAt: scope.startedAt,
                status: "failed",
                stderrBytes: result === undefined ? undefined : readByteLength(result.stderr),
                stdoutBytes: result === undefined ? undefined : readByteLength(result.stdout),
            }),
        ).catch((error: unknown) => {
            console.warn("ToolCall failure event could not be recorded:", error);
        });
    }

    async failActive(scope: ToolCallScope, error: unknown): Promise<void> {
        if (!this.#toolCallHistory.hasActive(scope.callId)) {
            return;
        }

        await this.#toolCallHistory
            .failed(
                scope.callId,
                getErrorCode(error, runtimeErrorCodes.providerFailed),
                new Date().toISOString(),
            )
            .catch((auditError: unknown) => {
                this.#toolCallHistory.abandon(scope.callId);
                console.warn("ToolCall failure could not be persisted:", auditError);
            });
    }

    trackEphemeralRunning(instance: InstanceName, scope: ToolCallScope): void {
        this.#ephemeral.set(scope.callId, {
            callId: scope.callId,
            ...(scope.context.ctxId === undefined ? {} : { ctxId: scope.context.ctxId }),
            inputSummary: scope.inputSummary,
            instance,
            ...(scope.context.requestId === undefined
                ? {}
                : { requestId: scope.context.requestId }),
            source: scope.context.source,
            startedAt: scope.startedAt,
            status: "running",
            toolName: scope.toolName,
            ...(scope.context.workspace === undefined
                ? {}
                : { workspace: scope.context.workspace }),
        });
    }

    completeEphemeral(callId: string, detachedTaskId?: string): void {
        const existing = this.#ephemeral.get(callId);
        if (existing === undefined) return;
        if (detachedTaskId === undefined) {
            this.#ephemeral.delete(callId);
            return;
        }
        this.#ephemeral.set(callId, {
            ...existing,
            completedAt: new Date().toISOString(),
            output: { task: { id: detachedTaskId } },
            status: "completed",
        });
        this.#ephemeralCompletedOrder.push(callId);
        while (this.#ephemeralCompletedOrder.length > MAX_EPHEMERAL_COMPLETED_PROVENANCE) {
            const evicted = this.#ephemeralCompletedOrder.shift();
            if (evicted !== undefined) {
                const candidate = this.#ephemeral.get(evicted);
                if (candidate?.status === "completed") {
                    this.#ephemeral.delete(evicted);
                }
            }
        }
    }

    dropEphemeral(callId: string): void {
        this.#ephemeral.delete(callId);
    }

    async read(query: ToolCallQuery = {}): Promise<ToolCallRecord[]> {
        const records = await this.#toolCallHistory.read(query);
        if (
            query.callIds === undefined ||
            query.callIds.length === 0 ||
            this.#ephemeral.size === 0
        ) {
            return records;
        }
        const seen = new Set(records.map((entry) => entry.callId));
        const extras: ToolCallRecord[] = [];
        for (const callId of query.callIds) {
            if (seen.has(callId)) continue;
            const ephemeral = this.#ephemeral.get(callId);
            if (ephemeral === undefined) continue;
            if (query.includeOutput === true) {
                extras.push(ephemeral);
            } else {
                const { output: _output, ...withoutOutput } = ephemeral;
                extras.push(withoutOutput);
            }
        }
        return extras.length === 0 ? records : [...records, ...extras];
    }

    hasActiveForContext(ctxId: string, excludeCallId?: string): boolean {
        return this.#toolCallHistory.hasActiveForContext(ctxId, excludeCallId);
    }

    async readFailureSummary(sinceMs: number, untilMs: number) {
        return await this.#toolCallHistory.readFailureSummary(sinceMs, untilMs);
    }
}
