import { randomUUID } from "node:crypto";

import type { ApprovalProfile, ReasoningEffort } from "@portable-devshell/harness-contracts";
import {
    DriverError,
    truncateOutputHeadTail,
    type DriverEventSink,
    type DriverToolExecutor,
    type HarnessHandle,
    type TurnDispatchInput,
    type TurnOutcome,
} from "@portable-devshell/harness-driver-core";

import { runAgentLoop, type PendingSteer } from "./AgentLoop.js";
import { NativeContext, type NativeContextSnapshot } from "./NativeContext.js";
import type { ModelChannel } from "./Types.js";

const COMPACTION_SYSTEM_PROMPT = [
    "You are compacting an ongoing engineering conversation into a concise, accurate handoff summary.",
    "Preserve:",
    "1. Primary user goals and constraints",
    "2. Key decisions, architectural facts, and file paths touched",
    "3. Important tool outputs, test results, and unresolved issues",
    "4. Exact next steps remaining",
    "Be concise, factual, and omit verbose raw tool output. Write clean Markdown.",
].join("\n");

export interface NativeSessionOptions {
    readonly threadId: string;
    readonly externalSessionId?: string;
    readonly channel: ModelChannel;
    readonly model?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly approvalProfile: ApprovalProfile;
    readonly systemInstructions?: string;
    readonly toolExecutor?: DriverToolExecutor;
    readonly initialContext?: NativeContextSnapshot;
    readonly onRegisterFork?: (externalSessionId: string, snapshot: NativeContextSnapshot) => void;
    readonly maxSteps?: number;
}

export class NativeSession implements HarnessHandle {
    readonly driverKind = "native" as const;
    readonly externalSessionId: string;

    private readonly threadId: string;
    private readonly channel: ModelChannel;
    private context: NativeContext;
    private readonly toolExecutor?: DriverToolExecutor;
    private readonly onRegisterFork?: (
        externalSessionId: string,
        snapshot: NativeContextSnapshot,
    ) => void;
    private readonly maxSteps?: number;

    private model: string;
    private reasoningEffort?: ReasoningEffort;
    private lastContextWindow?: number;
    private activeAbort?: AbortController;
    private steerQueue: PendingSteer[] = [];
    private closed = false;

    constructor(options: NativeSessionOptions) {
        this.threadId = options.threadId;
        this.externalSessionId = options.externalSessionId ?? `native_${randomUUID()}`;
        this.channel = options.channel;
        this.context = new NativeContext(options.initialContext);
        if (options.systemInstructions !== undefined) {
            this.context.setSystemInstructions(options.systemInstructions);
        }
        this.toolExecutor = options.toolExecutor;
        this.onRegisterFork = options.onRegisterFork;
        this.maxSteps = options.maxSteps;
        this.model = options.model?.trim() ?? "";
        this.reasoningEffort = options.reasoningEffort;
    }

    getContextSnapshot(): NativeContextSnapshot {
        return this.context.snapshot();
    }

    async send(
        input: TurnDispatchInput,
        sink: DriverEventSink,
        signal: AbortSignal,
    ): Promise<TurnOutcome> {
        if (this.closed) {
            return {
                status: "failed",
                externalSessionId: this.externalSessionId,
                error: "Native session is closed",
            };
        }

        if (input.model?.trim()) this.model = input.model.trim();
        if (input.reasoningEffort !== undefined) this.reasoningEffort = input.reasoningEffort;
        if (input.contextWindow && input.contextWindow > 0) {
            this.lastContextWindow = input.contextWindow;
        }
        if (input.handoff && this.context.isEmpty()) this.context.seedHandoff(input.handoff);

        sink.onExternalSessionId?.(this.externalSessionId);

        const preTurnSnapshot = this.context.snapshot();
        const preTurnCount = preTurnSnapshot.messages.length;
        const internalAbort = new AbortController();
        this.activeAbort = internalAbort;
        this.steerQueue = [];
        const combinedSignal = AbortSignal.any([signal, internalAbort.signal]);

        try {
            const outcome = await runAgentLoop({
                context: this.context,
                channel: this.channel,
                getModel: () => this.model,
                getReasoningEffort: () => this.reasoningEffort,
                threadId: this.threadId,
                externalSessionId: this.externalSessionId,
                prompt: input.prompt,
                attachments: input.attachments,
                extraSystemInstructions: input.systemInstructions,
                turnContext: input.turnContext,
                contextWindow: input.contextWindow,
                toolExecutor: this.toolExecutor,
                sink,
                signal: combinedSignal,
                drainSteers: () => {
                    if (this.steerQueue.length === 0) return [];
                    const drained = this.steerQueue;
                    this.steerQueue = [];
                    return drained;
                },
                maxSteps: this.maxSteps,
            });
            // Prevent aborted turns without a completed assistant reply from leaving dangling user prompts.
            if (outcome.status === "aborted") {
                const added = this.context.snapshot().messages.slice(preTurnCount);
                if (!added.some((m) => m.role === "assistant")) {
                    this.context = new NativeContext(preTurnSnapshot);
                }
            }
            return outcome;
        } finally {
            if (this.activeAbort === internalAbort) this.activeAbort = undefined;
            this.steerQueue = [];
        }
    }

    /**
     * Text-only mid-turn steer. Rejects when attachments are present (or no turn is active)
     * so LiveThread losslessly queues the turn with attachments (R05).
     */
    async steer(input: TurnDispatchInput): Promise<{ accepted: boolean }> {
        if (this.closed || !this.activeAbort || this.activeAbort.signal.aborted) {
            return { accepted: false };
        }
        if (input.attachments && input.attachments.length > 0) return { accepted: false };
        const prompt = input.prompt.trim();
        if (!prompt) return { accepted: false };
        this.steerQueue.push({ prompt });
        return { accepted: true };
    }

    async interrupt(): Promise<void> {
        this.activeAbort?.abort();
    }

    /**
     * Hot-updates model/reasoning config without interrupting any running turn (R03, R04).
     */
    async setConfig(patch: {
        readonly model?: string;
        readonly reasoningEffort?: ReasoningEffort;
        readonly approvalProfile?: ApprovalProfile;
    }): Promise<void> {
        if (patch.model?.trim()) this.model = patch.model.trim();
        if (patch.reasoningEffort !== undefined) this.reasoningEffort = patch.reasoningEffort;
    }

    /**
     * Real LLM-backed context compaction (no fake template — R10).
     */
    async compact(signal: AbortSignal): Promise<{ summary?: string; resetSession?: boolean }> {
        if (this.closed) throw new Error("Native session is closed");
        if (this.context.isEmpty()) return { summary: "", resetSession: false };
        if (!this.model) throw new Error("Cannot compact native session without an active model");

        const transcript = this.context.formatTranscriptForCompaction();
        const maxCompactChars = Math.max(
            16_000,
            Math.floor((this.lastContextWindow ?? 128_000) * 0.7 * 3),
        );
        const boundedTranscript =
            transcript.length > maxCompactChars
                ? truncateOutputHeadTail(transcript, maxCompactChars).text
                : transcript;
        let summary = "";
        let sawDone = false;

        for await (const chunk of this.channel.stream({
            model: this.model,
            messages: [
                { role: "system", content: COMPACTION_SYSTEM_PROMPT },
                {
                    role: "user",
                    content: `Summarize the following conversation for seamless continuation:\n\n${boundedTranscript}`,
                },
            ],
            tools: [],
            maxTokens: 2_048,
            signal,
        })) {
            if (signal.aborted) throw new DriverError("driver.aborted", "Compaction aborted");
            if (chunk.type === "text_delta") summary += chunk.delta;
            else if (chunk.type === "done") sawDone = true;
        }

        if (!sawDone) {
            throw new DriverError(
                "driver.stream_interrupted",
                "Compaction stream ended before completion",
                true,
            );
        }

        const cleanSummary = summary.trim();
        if (!cleanSummary) throw new Error("Model returned an empty compaction summary");

        this.context.applyCompactionSummary(cleanSummary);
        return { summary: cleanSummary, resetSession: false };
    }

    async fork(): Promise<{ externalSessionId: string } | undefined> {
        if (this.closed) return undefined;
        const forkedId = `native_${randomUUID()}`;
        this.onRegisterFork?.(forkedId, this.context.snapshot());
        return { externalSessionId: forkedId };
    }

    async close(): Promise<void> {
        this.closed = true;
        this.activeAbort?.abort();
        this.steerQueue = [];
    }
}
