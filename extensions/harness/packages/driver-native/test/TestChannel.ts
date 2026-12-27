import type * as C from "@portable-devshell/harness-contracts";
import {
    compactObj,
    type DriverToolDescriptor,
    type DriverToolExecutionResult,
    type DriverTurnEvent,
    type DriverTurnResult,
} from "@portable-devshell/harness-driver-core";

import {
    createAbortError,
    NativeDriver,
    sleepWithAbort,
    type ModelChannel,
    type ModelStreamChunk,
    type ModelStreamRequest,
} from "../src/index.js";

const ABORT_MSG = "Model stream aborted";
const DONE_CHUNK: ModelStreamChunk = { type: "done" };

export interface ScriptedModelChannelOptions {
    turns?: readonly (readonly ModelStreamChunk[])[];
    chunkDelayMs?: number;
}

export class ScriptedModelChannel implements ModelChannel {
    private readonly scriptedTurns: readonly (readonly ModelStreamChunk[])[];
    private readonly chunkDelayMs: number;
    private turnIndex = 0;
    readonly recordedRequests: ModelStreamRequest[] = [];

    constructor(options: ScriptedModelChannelOptions = {}) {
        this.scriptedTurns = options.turns ?? [];
        this.chunkDelayMs = options.chunkDelayMs ?? 0;
    }

    async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        this.recordedRequests.push({
            ...req,
            messages: req.messages.map((m) => ({
                ...m,
                ...compactObj({
                    contentParts: m.contentParts && [...m.contentParts],
                    thinkingBlocks: m.thinkingBlocks && [...m.thinkingBlocks],
                    toolCalls: m.toolCalls?.map((tc) => ({ ...tc })),
                }),
            })),
            tools: [...req.tools],
        });
        const chunks = this.scriptedTurns[this.turnIndex++] ?? [DONE_CHUNK];
        for (const chunk of chunks) {
            if (req.signal.aborted) throw createAbortError(req.signal, ABORT_MSG);
            if (this.chunkDelayMs > 0)
                await sleepWithAbort(this.chunkDelayMs, req.signal, ABORT_MSG);
            if (req.signal.aborted) throw createAbortError(req.signal, ABORT_MSG);
            yield chunk;
        }
    }
}

export interface ReplayToolContext {
    callIndex: number;
    signal: AbortSignal;
    onProgress?: (chunk: string) => void;
    steer: (message: string) => Promise<boolean>;
    abort: () => Promise<void>;
}

export type ReplayToolHandler = (
    input: C.JsonValue,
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
    history?: readonly C.StepItem[];
    memorySnippets?: readonly C.MemoryRecord[];
    projectInstructions?: string;
    scriptedTurns: readonly (readonly ModelStreamChunk[])[];
    tools?: readonly ReplayToolSpec[];
    steers?: readonly ReplaySteerTrigger[];
    approvalDecision?: C.ApprovalDecision;
    approvalProfile?: C.ApprovalProfile;
    reasoningEffort?: C.ReasoningEffort;
    attachments?: readonly C.AttachmentRecord[];
    onApprovalRequest?: (toolName: string, input?: C.JsonValue) => C.ApprovalDecision | void;
    requireApprovalForTools?: readonly string[];
    maxSteps?: number;
    maxCharBudget?: number;
    chunkDelayMs?: number;
    thread?: Partial<C.ThreadRecord>;
    instance?: Partial<C.DriverInstanceConfig>;
    signal?: AbortSignal;
}

export interface RecordedToolInvocation {
    callIndex: number;
    name: string;
    input: C.JsonValue;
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

export async function runReplayScenario(s: ReplayScenario): Promise<ReplayResult> {
    const now = "2026-01-01T00:00:00.000Z";
    const thread: C.ThreadRecord = {
        id: "thread-replay-1",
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
        target: { instance: "local", path: "/workspace" },
        title: s.name ?? "Replay Thread",
        pendingApprovalCount: 0,
        createdAt: now,
        updatedAt: now,
        ...s.thread,
    };
    const instance: C.DriverInstanceConfig = {
        id: thread.driverInstanceId,
        name: "Replay Native Driver",
        driver: "native",
        enabled: true,
        model: thread.model ?? "replay-model",
        apiProtocol: "openai-responses",
        ...s.instance,
    };
    const channel = new ScriptedModelChannel({
        turns: s.scriptedTurns,
        chunkDelayMs: s.chunkDelayMs,
    });
    const driver = new NativeDriver({
        channelFactory: () => channel,
        maxSteps: s.maxSteps,
        maxCharBudget: s.maxCharBudget,
        requireApprovalForTools: s.requireApprovalForTools,
    });
    const events: DriverTurnEvent[] = [];
    const toolInvocations: RecordedToolInvocation[] = [];
    const tools = s.tools ?? [];
    let callCounter = 0;
    const result = await driver.runTurn(instance, {
        thread,
        turnId: "turn-replay-1",
        inputText: s.inputText,
        mode: "followUp",
        history: s.history ?? [],
        ...compactObj({
            approvalProfile: s.approvalProfile,
            reasoningEffort: s.reasoningEffort,
            attachments: s.attachments,
            memorySnippets: s.memorySnippets,
            projectInstructions: s.projectInstructions,
        }),
        toolExecutor: {
            listTools: async () => tools.map((t) => t.descriptor),
            async callTool(name, input, signal, onProgress) {
                const callIndex = ++callCounter;
                const t0 = Date.now();
                const spec = tools.find((t) => t.descriptor.name === name);
                const res = spec
                    ? await spec.handler(input, {
                          callIndex,
                          signal,
                          ...compactObj({ onProgress }),
                          steer: (msg) => driver.steer(thread.id, msg),
                          abort: () => driver.abort(thread.id),
                      })
                    : { output: `Unknown replay tool "${name}"`, isError: true };
                toolInvocations.push({
                    callIndex,
                    name,
                    input,
                    output: res.output,
                    isError: res.isError,
                    durationMs: Date.now() - t0,
                });
                for (const st of spec ? (s.steers ?? []) : [])
                    if (st.afterToolCall === callIndex) await driver.steer(thread.id, st.message);
                return res;
            },
        },
        requestApproval: async (req) =>
            s.onApprovalRequest?.(req.toolName, req.input) ?? s.approvalDecision ?? "approve",
        emit: (ev) => events.push(ev),
        signal: s.signal ?? new AbortController().signal,
    });
    return { result, events, toolInvocations, modelRequests: channel.recordedRequests };
}
