import type {
    ApprovalDecision,
    ApprovalSource,
    DriverCapabilities,
    DriverInstanceConfig,
    DriverKind,
    InteractMode,
    JsonValue,
    MemoryRecord,
    StepItem,
    SystemNoticeLevel,
    ThreadRecord,
    TokenUsage,
    ToolCallSource,
} from "@portable-devshell/harness-contracts";

export interface DriverToolDescriptor {
    name: string;
    description: string;
    inputSchema: JsonValue;
    source: ToolCallSource;
}

export interface DriverToolExecutionResult {
    output: string;
    isError?: boolean;
    raw?: JsonValue;
}

export interface DriverToolExecutor {
    listTools(): Promise<readonly DriverToolDescriptor[]>;
    callTool(
        name: string,
        input: JsonValue,
        signal: AbortSignal,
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

export interface DriverMcpInjection {
    endpointUrl: string;
    bearerToken: string;
    serverName: string;
    headers?: Record<string, string>;
}

export type DriverTurnEvent =
    | {
          type: "startup_phase";
          phase: string;
      }
    | {
          type: "thinking_delta";
          itemId: string;
          delta: string;
      }
    | {
          type: "assistant_delta";
          itemId: string;
          delta: string;
      }
    | {
          type: "tool_start";
          callId: string;
          toolName: string;
          source: ToolCallSource;
          input: JsonValue;
      }
    | {
          type: "tool_progress";
          callId: string;
          chunk: string;
      }
    | {
          type: "tool_end";
          callId: string;
          output?: string;
          error?: string;
          durationMs?: number;
      }
    | {
          type: "external_session";
          externalSessionId: string;
      }
    | {
          type: "token_usage";
          inputTokens: number;
          outputTokens: number;
          cachedTokens?: number;
      }
    | {
          type: "notice";
          level: SystemNoticeLevel;
          text: string;
      };

export interface DriverTurnContext {
    thread: ThreadRecord;
    turnId: string;
    inputText: string;
    mode: InteractMode;
    history: readonly StepItem[];
    memorySnippets?: readonly MemoryRecord[];
    projectInstructions?: string;
    mcpBridge?: DriverMcpInjection;
    toolExecutor?: DriverToolExecutor;
    requestApproval: DriverApprovalRequester;
    emit: (event: DriverTurnEvent) => void;
    signal: AbortSignal;
}

export interface DriverTurnResult {
    status: "completed" | "failed" | "aborted";
    assistantText?: string;
    error?: string;
    externalSessionId?: string;
    tokenUsage?: TokenUsage;
}

export interface DriverHealthStatus {
    available: boolean;
    detail?: string;
    version?: string;
    models?: readonly string[];
}

export interface EngineDriver {
    readonly kind: DriverKind;
    readonly capabilities: DriverCapabilities;
    probe(instance: DriverInstanceConfig, signal?: AbortSignal): Promise<DriverHealthStatus>;
    runTurn(instance: DriverInstanceConfig, context: DriverTurnContext): Promise<DriverTurnResult>;
    steer?(threadId: string, message: string): Promise<boolean>;
    abort?(threadId: string): Promise<void>;
    rollbackConversation?(
        instance: DriverInstanceConfig,
        thread: ThreadRecord,
        targetTurnId: string,
    ): Promise<boolean>;
    dispose?(): Promise<void>;
}
