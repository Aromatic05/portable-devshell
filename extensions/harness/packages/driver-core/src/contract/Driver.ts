import type {
    ApprovalDecision,
    ApprovalProfile,
    ApprovalSource,
    AttachmentRecord,
    CapabilityBoundary,
    DriverAuthStatus,
    DriverCapabilities,
    DriverInstanceConfig,
    DriverKind,
    DriverPromptConfig,
    DriverUsageLimits,
    InteractMode,
    JsonValue,
    McpToolExposureMode,
    MemoryRecord,
    ModelDescriptor,
    ProjectAttachedEnvironment,
    ReasoningEffort,
    SlashCommandDescriptor,
    StepItem,
    SystemNoticeLevel,
    ThreadPlanStep,
    ThreadRecord,
    TokenUsage,
    ToolCallSource,
    ToolDiscoveryMode,
    UserQuestionOption,
} from "@portable-devshell/harness-contracts";

export const isApprovalAllowed = (decision: ApprovalDecision): boolean => decision !== "deny";

export const isSessionScopeApproval = (decision: ApprovalDecision): boolean =>
    decision === "approve_session" ||
    decision === "approve_rule" ||
    decision === "approve_project_rule";

const DEFAULT_DRIVER_CAPABILITIES: DriverCapabilities = {
    streaming: true,
    thinking: true,
    resume: true,
    steer: true,
    followUp: true,
    fork: false,
    rollbackConversation: false,
    approvalInterception: true,
    mcpInjection: true,
    disableBuiltinTools: true,
    modelSelection: true,
    reasoningEffort: true,
    planMode: true,
    availableCommands: true,
    vision: true,
};

export const createDriverCapabilities = (
    overrides?: Partial<DriverCapabilities>,
): DriverCapabilities => ({ ...DEFAULT_DRIVER_CAPABILITIES, ...overrides });

export interface DriverToolDescriptor {
    name: string;
    description: string;
    inputSchema: JsonValue;
    source: ToolCallSource;
}

export interface DriverToolResultImage {
    readonly dataUrl: string;
    readonly mimeType?: string;
}

export interface DriverToolExecutionResult {
    output: string;
    isError?: boolean;
    raw?: JsonValue;
    readonly images?: readonly DriverToolResultImage[];
}

export interface DriverToolExecutor {
    listTools(): Promise<readonly DriverToolDescriptor[]>;
    callTool(
        name: string,
        input: JsonValue,
        signal: AbortSignal,
        onProgress?: (chunk: string) => void,
    ): Promise<DriverToolExecutionResult>;
}

export interface DriverApprovalRequest {
    source: ApprovalSource;
    toolName: string;
    summary: string;
    input?: JsonValue;
    signal?: AbortSignal;
}

export type DriverApprovalRequester = (req: DriverApprovalRequest) => Promise<ApprovalDecision>;

export interface DriverUserInputRequest {
    readonly prompt: string;
    readonly header?: string;
    readonly source?: ApprovalSource;
    readonly options?: readonly UserQuestionOption[];
    readonly multiSelect?: boolean;
    readonly allowFreeText?: boolean;
}

export interface DriverUserInputResponse {
    readonly cancelled: boolean;
    readonly selectedOptionIds?: readonly string[];
    readonly answer?: string;
}

export type DriverUserInputRequester = (
    request: DriverUserInputRequest,
) => Promise<DriverUserInputResponse>;

export interface DriverMcpInjection {
    endpointUrl: string;
    bearerToken: string;
    serverName: string;
    headers?: Record<string, string>;
    exposureMode?: McpToolExposureMode;
}

export type DriverTurnEvent =
    | { type: "startup_phase"; phase: string }
    | { type: "thinking_delta"; itemId: string; delta: string }
    | { type: "assistant_delta"; itemId: string; delta: string }
    | {
          type: "tool_start";
          callId: string;
          toolName: string;
          source: ToolCallSource;
          input: JsonValue;
      }
    | { type: "tool_progress"; callId: string; chunk: string }
    | { type: "tool_end"; callId: string; output?: string; error?: string; durationMs?: number }
    | { type: "external_session"; externalSessionId: string }
    | {
          type: "token_usage";
          inputTokens: number;
          outputTokens: number;
          cachedTokens?: number;
          cacheCreationTokens?: number;
          promptCacheExpiresAt?: string;
          contextWindow?: number;
      }
    | { type: "notice"; level: SystemNoticeLevel; text: string }
    | { type: "available_commands"; commands: readonly SlashCommandDescriptor[] }
    | { type: "rate_limit_update"; limits: DriverUsageLimits }
    | {
          type: "driver_metadata_discovered";
          models?: readonly ModelDescriptor[];
          modes?: readonly ApprovalProfile[];
          commands?: readonly SlashCommandDescriptor[];
          contextWindow?: number;
      }
    | { type: "compaction_applied"; summary: string; compactedUpToSeq?: number }
    | { type: "plan_updated"; steps: readonly ThreadPlanStep[] }
    | { type: "thread_title_updated"; title: string };

export interface DriverTurnContext {
    thread: ThreadRecord;
    turnId: string;
    inputText: string;
    mode: InteractMode;
    approvalProfile?: ApprovalProfile;
    reasoningEffort?: ReasoningEffort;
    capabilityBoundary?: CapabilityBoundary;
    toolDiscoveryMode?: ToolDiscoveryMode;
    strictKeepWebSearch?: boolean;
    enableProgrammaticToolCalling?: boolean;
    refreshPromptCacheTtlOnRead?: boolean;
    attachedEnvironments?: readonly ProjectAttachedEnvironment[];
    availableRemoteInstances?: readonly string[];
    attachments?: readonly AttachmentRecord[];
    history: readonly StepItem[];
    memorySnippets?: readonly MemoryRecord[];
    projectInstructions?: string;
    readonly globalPrompt?: string;
    readonly driverPromptConfig?: DriverPromptConfig;
    mcpBridge?: DriverMcpInjection;
    toolExecutor?: DriverToolExecutor;
    requestApproval: DriverApprovalRequester;
    requestUserInput?: DriverUserInputRequester;
    emit: (event: DriverTurnEvent) => void;
    signal: AbortSignal;
}

export interface DriverTurnResult {
    status: "completed" | "failed" | "aborted";
    assistantText?: string;
    error?: string;
    externalSessionId?: string;
    tokenUsage?: TokenUsage;
    readonly rateLimitResetAt?: string;
}

export interface DriverHealthStatus {
    available: boolean;
    installed?: boolean;
    status?: "ready" | "warning" | "error" | "disabled";
    detail?: string;
    version?: string;
    models?: readonly string[];
    modelDescriptors?: readonly ModelDescriptor[];
    modes?: readonly string[];
    reasoningLevels?: readonly ReasoningEffort[];
    commands?: readonly SlashCommandDescriptor[];
    skills?: readonly SlashCommandDescriptor[];
    accountLabel?: string;
    quotaSummary?: string;
    auth?: DriverAuthStatus;
    usageLimits?: DriverUsageLimits;
}

export interface EngineDriver {
    readonly kind: DriverKind;
    readonly capabilities: DriverCapabilities;
    probe(instance: DriverInstanceConfig, signal?: AbortSignal): Promise<DriverHealthStatus>;
    refreshModels?(
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ): Promise<readonly ModelDescriptor[]>;
    probeUsage?(instance: DriverInstanceConfig, signal?: AbortSignal): Promise<DriverUsageLimits>;
    runTurn(instance: DriverInstanceConfig, context: DriverTurnContext): Promise<DriverTurnResult>;
    steer?(threadId: string, message: string): Promise<boolean>;
    abort?(threadId: string): Promise<void>;
    rollbackConversation?(
        instance: DriverInstanceConfig,
        thread: ThreadRecord,
        targetTurnId: string,
    ): Promise<boolean>;
    compactConversation?(
        instance: DriverInstanceConfig,
        thread: ThreadRecord,
        signal?: AbortSignal,
        history?: readonly StepItem[],
    ): Promise<boolean | { readonly compacted: boolean; readonly summary?: string }>;
    forkSession?(
        instance: DriverInstanceConfig,
        sourceThread: ThreadRecord,
        targetThread: ThreadRecord,
        fromTurnId?: string,
    ): Promise<{ readonly forked: boolean; readonly externalSessionId?: string }>;
    generateText?(
        instance: DriverInstanceConfig,
        prompt: string,
        systemPrompt?: string,
        signal?: AbortSignal,
    ): Promise<string | undefined>;
    dispose?(): Promise<void>;
}
