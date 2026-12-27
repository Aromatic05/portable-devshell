import type { ApprovalProfile } from "../Permissions.js";
import type { EventMatcher, EventWaitMatchMode, HarnessEventMatch } from "../domain/Automation.js";
import type {
    AgentEventKind,
    DriverKind,
    ExecutionMode,
    InteractMode,
    ReasoningEffort,
    RunState,
    ThreadLifecycle,
} from "../domain/Primitives.js";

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
    approvalProfile?: ApprovalProfile;
    reasoningEffort?: ReasoningEffort;
}

export interface AgentSpawnResult {
    agent: string;
    threadId: string;
    self: string;
    status: RunState;
    driver: DriverKind;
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
    readonly handoffApplied?: boolean;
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

export interface ThreadDiffQueryOptions {
    readonly baseRef?: string;
    readonly ignoreWhitespace?: boolean;
}

export interface EventWaitInput {
    readonly events: readonly EventMatcher[];
    readonly match?: EventWaitMatchMode;
    readonly timeoutMs?: number;
}

export interface EventWaitResult {
    readonly self: string;
    readonly matched: boolean;
    readonly timedOut: boolean;
    readonly aborted: boolean;
    readonly elapsedMs: number;
    readonly events: readonly HarnessEventMatch[];
    readonly pendingCount: number;
}

export interface ChannelSendInput {
    readonly bindingId?: string;
    readonly channelId?: string;
    readonly chatId?: string;
    readonly text: string;
    readonly parseMode?: "plain" | "markdown";
}

export interface ChannelSendResult {
    readonly ok: boolean;
    readonly channelId: string;
    readonly bindingId?: string;
    readonly targetChatId?: string;
    readonly detail: string;
}
