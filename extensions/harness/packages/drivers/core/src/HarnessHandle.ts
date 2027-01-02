import type {
    ApprovalProfile,
    AttachmentRef,
    ContextHandoff,
    DriverInstanceConfig,
    DriverKind,
    DriverModelInfo,
    DriverQuotaSnapshot,
    ExecutionMode,
    InteractMode,
    JsonValue,
    PlanStep,
    QuestionPrompt,
    ReasoningEffort,
    StepItem,
    TokenUsage,
    TurnTiming,
} from "@portable-devshell/harness-contracts";
import type { ProcessSpawner } from "./ProcessGroup.js";

export interface TurnDispatchInput {
    readonly turnId: string;
    readonly prompt: string;
    readonly attachments?: readonly AttachmentRef[];
    readonly systemInstructions?: string;
    /** Per-turn dynamic context (memory, active skills, subagents, origin) injected at turn boundary. */
    readonly turnContext?: string;
    readonly handoff?: ContextHandoff;
    readonly model?: string;
    readonly contextWindow?: number;
    readonly reasoningEffort?: ReasoningEffort;
    readonly approvalProfile?: ApprovalProfile;
    readonly cwd?: string;
    readonly env?: Record<string, string | undefined>;
}

export interface DriverInteractionRequest {
    readonly kind: "approval" | "question";
    readonly toolName?: string;
    readonly toolInput?: JsonValue;
    readonly title?: string;
    readonly description?: string;
    readonly questions?: readonly QuestionPrompt[];
}

export interface DriverInteractionResolution {
    readonly decision?: "allow" | "deny" | "allow_session" | "allow_project";
    readonly answers?: Record<string, string | readonly string[]>;
    readonly text?: string;
    readonly attachments?: readonly AttachmentRef[];
}

export interface DriverEventSink {
    onStartupPhase?(phase: string): void;
    onTextDelta(delta: string, segmentIndex?: number): void;
    onReasoningDelta?(delta: string): void;
    onAssistantMessage?(text: string, segmentIndex?: number): void;
    onReasoning?(text: string): void;
    onToolCall(call: {
        readonly callId: string;
        readonly toolName: string;
        readonly input?: JsonValue;
        readonly status?: "running" | "completed" | "failed" | "cancelled";
    }): void;
    onToolResult(result: {
        readonly callId: string;
        readonly toolName: string;
        readonly output?: string;
        readonly structured?: JsonValue;
        readonly isError?: boolean;
        readonly truncated?: boolean;
        readonly artifactPath?: string;
    }): void;
    onPlanUpdate?(steps: readonly PlanStep[]): void;
    onUsage?(usage: TokenUsage, cacheExpiresAt?: string): void;
    onStatusNote?(text: string, level?: "info" | "warning"): void;
    onCompacting?(active: boolean): void;
    onSteerApplied?(segmentIndex: number): void;
    onExternalSessionId?(externalSessionId: string): void;
    requestInteraction?(req: DriverInteractionRequest): Promise<DriverInteractionResolution>;
}

export interface TurnOutcome {
    readonly status: "completed" | "failed" | "aborted";
    readonly externalSessionId?: string;
    readonly usage?: TokenUsage;
    readonly timing?: TurnTiming;
    readonly error?: string;
    readonly usageLimitResetAt?: string;
}

export interface NativeSubagentSnapshot {
    readonly externalId?: string;
    readonly parentExternalId?: string;
    readonly callId?: string;
    readonly displayName?: string;
    readonly agentType?: string;
    readonly status: "idle" | "running" | "waiting" | "failed" | "terminated";
    readonly activeTool?: string;
    readonly model?: string;
    readonly createdAt?: string;
    readonly updatedAt?: string;
}

export interface HarnessHandle {
    readonly driverKind: DriverKind;
    readonly externalSessionId?: string;
    send(
        input: TurnDispatchInput,
        sink: DriverEventSink,
        signal: AbortSignal,
    ): Promise<TurnOutcome>;
    steer?(input: TurnDispatchInput): Promise<{ accepted: boolean }>;
    interrupt(): Promise<void>;
    setConfig?(patch: {
        readonly model?: string;
        readonly reasoningEffort?: ReasoningEffort;
        readonly approvalProfile?: ApprovalProfile;
    }): Promise<void>;
    compact?(signal: AbortSignal): Promise<{ summary?: string; resetSession?: boolean }>;
    fork?(fromSeq?: number): Promise<{ externalSessionId: string } | undefined>;
    rollback?(numTurns: number): Promise<boolean>;
    watchNativeSubagents?(onSnapshot: (nodes: readonly NativeSubagentSnapshot[]) => void): {
        stop(): void;
    };
    readNativeSubagentTranscript?(
        externalId: string,
        opts: { readonly limit?: number; readonly signal?: AbortSignal },
    ): Promise<readonly StepItem[]>;
    interactNativeSubagent?(
        externalId: string,
        input: { readonly message: string; readonly mode: InteractMode },
    ): Promise<void>;
    interruptNativeSubagent?(externalId: string): Promise<void>;
    close(): Promise<void>;
}

export interface DriverToolDescriptor {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
}

export interface DriverToolExecutor {
    listTools(): readonly DriverToolDescriptor[];
    callTool(
        name: string,
        input: JsonValue,
        signal: AbortSignal,
    ): Promise<{
        readonly output: string;
        readonly structured?: JsonValue;
        readonly isError?: boolean;
    }>;
}

export interface DriverOpenOptions {
    readonly threadId: string;
    readonly sessionId: string;
    readonly instanceConfig: DriverInstanceConfig;
    readonly cwd: string;
    readonly env?: Record<string, string | undefined>;
    readonly model?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly approvalProfile: ApprovalProfile;
    readonly executionMode: ExecutionMode;
    readonly externalSessionId?: string;
    readonly mcpBridgeUrl?: string;
    readonly mcpToken?: string;
    readonly systemInstructions?: string;
    readonly toolExecutor?: DriverToolExecutor;
    readonly spawnProcess?: ProcessSpawner;
    readonly signal?: AbortSignal;
}

export interface CompleteTextOptions {
    readonly instanceConfig: DriverInstanceConfig;
    readonly model?: string;
    readonly system?: string;
    readonly prompt: string;
    readonly maxTokens?: number;
    readonly signal?: AbortSignal;
}

export interface HarnessDriver {
    readonly kind: DriverKind;
    open(options: DriverOpenOptions): Promise<HarnessHandle>;
    listModels?(
        config: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly DriverModelInfo[]>;
    readQuota?(
        config: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<DriverQuotaSnapshot | undefined>;
    completeText?(options: CompleteTextOptions): Promise<string>;
}
