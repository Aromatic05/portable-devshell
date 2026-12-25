import type {
    AgentEventKind,
    ApprovalDecision,
    ApprovalRecord,
    AttachmentRef,
    ChannelAdapterStatus,
    DiffCommentRecord,
    DiffFileRecord,
    DriverCapabilities,
    DriverInstanceConfig,
    DriverKind,
    ExecutionMode,
    InteractMode,
    JsonValue,
    MemoryScope,
    ProjectRecord,
    RunState,
    SessionRecord,
    StepItem,
    TargetSpec,
    ThreadLifecycle,
    ThreadOrigin,
    ThreadRecord,
    TurnRecord,
} from "./Domain.js";
import type { ReplayCursor, StoredEventEnvelope } from "./Events.js";

export const HARNESS_PROTOCOL_VERSION = "1.0.0" as const;

export interface DriverStatusEntry {
    config: DriverInstanceConfig;
    capabilities: DriverCapabilities;
    available: boolean;
    detail?: string;
}

export interface InstanceStatusEntry {
    name: string;
    ready: boolean;
    kind?: string;
}

export interface ShellSnapshot {
    eventLogId: string;
    seq: number;
    projects: ProjectRecord[];
    sessions: SessionRecord[];
    threads: ThreadRecord[];
    pendingApprovals: ApprovalRecord[];
    drivers: DriverStatusEntry[];
    instances: InstanceStatusEntry[];
    channels: ChannelAdapterStatus[];
    controlConnected: boolean;
}

export interface ThreadDetailSnapshot {
    eventLogId: string;
    seq: number;
    thread: ThreadRecord;
    turns: TurnRecord[];
    items: StepItem[];
    children: ThreadRecord[];
    pendingApprovals: ApprovalRecord[];
    diff: DiffFileRecord[];
    diffComments: DiffCommentRecord[];
}

export type HarnessCommand =
    | {
          type: "project.create";
          name: string;
          target: TargetSpec;
          defaultDriverInstanceId?: string;
          gitWorktreeDefault?: boolean;
          instructions?: string;
      }
    | {
          type: "project.update";
          projectId: string;
          name?: string;
          target?: TargetSpec;
          defaultDriverInstanceId?: string;
          gitWorktreeDefault?: boolean;
          instructions?: string;
      }
    | {
          type: "project.delete";
          projectId: string;
      }
    | {
          type: "thread.create";
          projectId: string;
          sid?: string;
          parentThreadId?: string;
          name?: string;
          title?: string;
          origin?: ThreadOrigin;
          driverInstanceId?: string;
          model?: string;
          executionMode?: ExecutionMode;
          target?: TargetSpec;
          worktree?: boolean;
      }
    | {
          type: "thread.send";
          threadId: string;
          message: string;
          mode?: InteractMode;
          executionMode?: ExecutionMode;
          driverInstanceId?: string;
          model?: string;
          attachments?: AttachmentRef[];
          idempotencyKey?: string;
      }
    | {
          type: "thread.abort";
          threadId: string;
      }
    | {
          type: "thread.terminate";
          threadId: string;
          reason?: string;
      }
    | {
          type: "thread.rollback";
          threadId: string;
          turnId: string;
      }
    | {
          type: "thread.switch_driver";
          threadId: string;
          driverInstanceId: string;
          model?: string;
      }
    | {
          type: "approval.resolve";
          approvalId: string;
          decision: ApprovalDecision;
          reason?: string;
      }
    | {
          type: "memory.upsert";
          id?: string;
          scope: MemoryScope;
          projectId?: string;
          threadId?: string;
          key: string;
          title: string;
          content: string;
          tags?: readonly string[];
          sourceThreadPath?: string;
      }
    | {
          type: "memory.delete";
          memoryId: string;
      }
    | {
          type: "diff.add_comment";
          threadId: string;
          filePath: string;
          line: number;
          body: string;
          sendToAgent?: boolean;
      }
    | {
          type: "driver.upsert";
          config: DriverInstanceConfig;
      }
    | {
          type: "driver.delete";
          driverInstanceId: string;
      }
    | {
          type: "schedule.upsert";
          id?: string;
          projectId: string;
          name: string;
          cronExpr: string;
          prompt: string;
          driverInstanceId?: string;
          reuseThreadId?: string;
          enabled: boolean;
          maxSteps?: number;
      }
    | {
          type: "schedule.delete";
          scheduleId: string;
      }
    | {
          type: "schedule.trigger";
          scheduleId: string;
      };

export type WsClientKind = "web" | "tui" | "bot" | "cli";

export type WsClientMessage =
    | {
          type: "hello";
          protocolVersion: string;
          clientKind?: WsClientKind;
          clientId?: string;
      }
    | {
          type: "subscribe_shell";
          cursor?: ReplayCursor;
      }
    | {
          type: "subscribe_thread";
          threadId: string;
          cursor?: ReplayCursor;
      }
    | {
          type: "unsubscribe_thread";
          threadId: string;
      }
    | {
          type: "ping";
          ts?: number;
      }
    | {
          type: "command";
          requestId: string;
          command: HarnessCommand;
      };

export type WsServerMessage =
    | {
          type: "hello_ok";
          protocolVersion: string;
          serverVersion: string;
          eventLogId: string;
          latestSeq: number;
      }
    | {
          type: "shell_snapshot";
          snapshot: ShellSnapshot;
      }
    | {
          type: "thread_snapshot";
          snapshot: ThreadDetailSnapshot;
      }
    | {
          type: "event_delta";
          events: StoredEventEnvelope[];
      }
    | {
          type: "command_ack";
          requestId: string;
          result?: JsonValue;
      }
    | {
          type: "command_error";
          requestId: string;
          code: string;
          message: string;
          detail?: JsonValue;
      }
    | {
          type: "pong";
          ts?: number;
          serverTs: number;
      };

export interface AgentSpawnInput {
    name: string;
    task: string;
    profile?: string;
    fork?: boolean;
    driver?: DriverKind;
    driverInstanceId?: string;
    model?: string;
    worktree?: boolean;
    executionMode?: ExecutionMode;
}

export interface AgentSpawnResult {
    agent: string;
    threadId: string;
    self: string;
    status: RunState;
    driver: DriverKind;
}

export interface AgentPollInput {
    agents?: string[];
    cursor?: number;
    timeoutMs?: number;
}

export interface AgentPollEvent {
    seq: number;
    agent: string;
    threadId: string;
    kind: AgentEventKind;
    state: RunState;
    summary: string;
    timestamp: string;
}

export interface AgentPollAgentState {
    agent: string;
    threadId: string;
    lifecycle: ThreadLifecycle;
    runState: RunState;
    pendingApprovalCount: number;
}

export interface AgentPollResult {
    self: string;
    cursor: number;
    events: AgentPollEvent[];
    agents: AgentPollAgentState[];
}

export interface AgentInteractInput {
    agent: string;
    message: string;
    mode?: InteractMode;
}

export interface AgentInteractResult {
    agent: string;
    threadId: string;
    turnId?: string;
    acceptedMode: InteractMode;
    status: RunState;
}

export type AgentManageAction = "interrupt" | "terminate";

export interface AgentManageInput {
    agent: string;
    action: AgentManageAction;
    reason?: string;
}

export interface AgentManageResult {
    agent: string;
    threadId: string;
    action: AgentManageAction;
    lifecycle: ThreadLifecycle;
    runState: RunState;
}

export interface BridgeCollabContracts {
    spawn: {
        input: AgentSpawnInput;
        result: AgentSpawnResult;
    };
    poll: {
        input: AgentPollInput;
        result: AgentPollResult;
    };
    interact: {
        input: AgentInteractInput;
        result: AgentInteractResult;
    };
    manage: {
        input: AgentManageInput;
        result: AgentManageResult;
    };
}
