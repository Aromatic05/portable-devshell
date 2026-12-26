import type {
    ApprovalDecision,
    ApprovalProfile,
    AttachmentRecord,
    DriverInstanceConfig,
    JsonValue,
    MemoryRecord,
    ReasoningEffort,
    StepItem,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import type {
    DriverToolDescriptor,
    DriverToolExecutionResult,
    DriverToolExecutor,
    DriverTurnContext,
    DriverTurnEvent,
    DriverTurnResult,
} from "@portable-devshell/harness-driver-core";

import {
    MockModelChannel,
    type ModelStreamChunk,
    type ModelStreamRequest,
} from "./ModelChannel.js";
import { NativeDriver } from "./NativeDriver.js";

export interface ReplayToolContext {
    callIndex: number;
    signal: AbortSignal;
    onProgress?: (chunk: string) => void;
    steer: (message: string) => Promise<boolean>;
    abort: () => Promise<void>;
}

export type ReplayToolHandler = (
    input: JsonValue,
    context: ReplayToolContext,
) => Promise<DriverToolExecutionResult> | DriverToolExecutionResult;

export interface ReplayToolSpec {
    descriptor: DriverToolDescriptor;
    handler: ReplayToolHandler;
}

export interface ReplaySteerTrigger {
    afterToolCall: number;
    message: string;
}

export interface ReplayScenario {
    name?: string;
    inputText: string;
    history?: readonly StepItem[];
    memorySnippets?: readonly MemoryRecord[];
    projectInstructions?: string;
    scriptedTurns: readonly (readonly ModelStreamChunk[])[];
    tools?: readonly ReplayToolSpec[];
    steers?: readonly ReplaySteerTrigger[];
    approvalDecision?: ApprovalDecision;
    approvalProfile?: ApprovalProfile;
    reasoningEffort?: ReasoningEffort;
    attachments?: readonly AttachmentRecord[];
    onApprovalRequest?: (toolName: string, input?: JsonValue) => ApprovalDecision | void;
    requireApprovalForTools?: readonly string[];
    maxSteps?: number;
    maxCharBudget?: number;
    chunkDelayMs?: number;
    thread?: Partial<ThreadRecord>;
    instance?: Partial<DriverInstanceConfig>;
    signal?: AbortSignal;
}

export interface RecordedToolInvocation {
    callIndex: number;
    name: string;
    input: JsonValue;
    output?: string;
    isError?: boolean;
    durationMs: number;
}

export interface ReplayResult {
    result: DriverTurnResult;
    events: DriverTurnEvent[];
    toolInvocations: RecordedToolInvocation[];
    modelRequests: ModelStreamRequest[];
}

export async function runReplayScenario(scenario: ReplayScenario): Promise<ReplayResult> {
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = scenario.thread?.id ?? "thread-replay-1";
    const thread: ThreadRecord = {
        id: threadId,
        sid: "rep001",
        projectId: "proj-replay",
        path: "/rep001/main",
        origin: "user",
        lifecycle: "alive",
        runState: "running",
        driverInstanceId: "native-replay",
        driverKind: "native",
        model: "replay-model",
        executionMode: "devshell-strict",
        target: {
            instance: "local",
            path: "/workspace",
        },
        title: scenario.name ?? "Replay Thread",
        pendingApprovalCount: 0,
        createdAt: now,
        updatedAt: now,
        ...scenario.thread,
    };

    const instance: DriverInstanceConfig = {
        id: thread.driverInstanceId,
        name: "Replay Native Driver",
        driver: "native",
        enabled: true,
        model: thread.model ?? "replay-model",
        apiProtocol: "mock",
        ...scenario.instance,
    };

    const mockChannel = new MockModelChannel({
        turns: scenario.scriptedTurns,
        chunkDelayMs: scenario.chunkDelayMs,
    });

    const driver = new NativeDriver({
        channelFactory: () => mockChannel,
        maxSteps: scenario.maxSteps,
        maxCharBudget: scenario.maxCharBudget,
        requireApprovalForTools: scenario.requireApprovalForTools,
    });

    const events: DriverTurnEvent[] = [];
    const toolInvocations: RecordedToolInvocation[] = [];
    const toolSpecs = new Map<string, ReplayToolSpec>(
        (scenario.tools ?? []).map((spec) => [spec.descriptor.name, spec]),
    );
    const triggersByCall = new Map<number, string[]>();
    for (const trigger of scenario.steers ?? []) {
        const list = triggersByCall.get(trigger.afterToolCall) ?? [];
        list.push(trigger.message);
        triggersByCall.set(trigger.afterToolCall, list);
    }

    let callCounter = 0;

    const toolExecutor: DriverToolExecutor = {
        async listTools(): Promise<readonly DriverToolDescriptor[]> {
            return (scenario.tools ?? []).map((spec) => spec.descriptor);
        },
        async callTool(
            name: string,
            input: JsonValue,
            signal: AbortSignal,
            onProgress?: (chunk: string) => void,
        ): Promise<DriverToolExecutionResult> {
            const callIndex = ++callCounter;
            const startedAt = Date.now();
            const spec = toolSpecs.get(name);
            if (!spec) {
                const durationMs = Date.now() - startedAt;
                const missingResult: DriverToolExecutionResult = {
                    output: `Unknown replay tool "${name}"`,
                    isError: true,
                };
                toolInvocations.push({
                    callIndex,
                    name,
                    input,
                    output: missingResult.output,
                    isError: true,
                    durationMs,
                });
                return missingResult;
            }

            const result = await spec.handler(input, {
                callIndex,
                signal,
                ...(onProgress !== undefined ? { onProgress } : {}),
                steer: (message) => driver.steer(thread.id, message),
                abort: () => driver.abort(thread.id),
            });
            const durationMs = Date.now() - startedAt;

            toolInvocations.push({
                callIndex,
                name,
                input,
                output: result.output,
                isError: result.isError,
                durationMs,
            });

            const steers = triggersByCall.get(callIndex);
            if (steers) {
                for (const message of steers) {
                    await driver.steer(thread.id, message);
                }
            }

            return result;
        },
    };

    const controller = new AbortController();
    const signal = scenario.signal ?? controller.signal;

    const context: DriverTurnContext = {
        thread,
        turnId: "turn-replay-1",
        inputText: scenario.inputText,
        mode: "followUp",
        ...(scenario.approvalProfile !== undefined
            ? { approvalProfile: scenario.approvalProfile }
            : {}),
        ...(scenario.reasoningEffort !== undefined
            ? { reasoningEffort: scenario.reasoningEffort }
            : {}),
        ...(scenario.attachments !== undefined ? { attachments: scenario.attachments } : {}),
        history: scenario.history ?? [],
        memorySnippets: scenario.memorySnippets,
        projectInstructions: scenario.projectInstructions,
        toolExecutor,
        requestApproval: async (req) => {
            const customDecision = scenario.onApprovalRequest?.(req.toolName, req.input);
            return customDecision ?? scenario.approvalDecision ?? "approve";
        },
        emit: (event) => {
            events.push(event);
        },
        signal,
    };

    const result = await driver.runTurn(instance, context);

    return {
        result,
        events,
        toolInvocations,
        modelRequests: mockChannel.recordedRequests,
    };
}
