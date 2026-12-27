import type { ApprovalProfile } from "../Permissions.js";
import type {
    AgentEventKind,
    ApprovalDecision,
    ApprovalSource,
    ApprovalStatus,
    AttachmentRecord,
    AttachmentRef,
    InteractMode,
    JsonValue,
    ReasoningEffort,
    RunState,
    SystemNoticeLevel,
    ToolCallSource,
    ToolCallStatus,
} from "./Primitives.js";
import type { UiRenderSpec } from "./UiSpec.js";
import type { HandoffNoticeMeta } from "./Workspace.js";

export interface TokenUsage {
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    readonly cacheCreationTokens?: number;
    readonly totalTokens?: number;
    readonly promptCacheExpiresAt?: string;
}

export interface TurnRecord {
    id: string;
    threadId: string;
    state: RunState;
    inputText: string;
    mode: InteractMode;
    readonly reasoningEffort?: ReasoningEffort;
    readonly approvalProfile?: ApprovalProfile;
    readonly isCompaction?: boolean;
    checkpointRef?: string;
    error?: string;
    tokenUsage?: TokenUsage;
    startedAt: string;
    finishedAt?: string;
}

interface StepItemBase {
    id: string;
    threadId: string;
    seq: number;
    createdAt: string;
}

export interface UserMessageStepItem extends StepItemBase {
    kind: "user_message";
    turnId: string;
    text: string;
    attachments?: readonly (AttachmentRecord | AttachmentRef)[];
}

export interface AssistantMessageStepItem extends StepItemBase {
    kind: "assistant_message";
    turnId: string;
    text: string;
    streaming?: boolean;
}

export interface ThinkingStepItem extends StepItemBase {
    kind: "thinking";
    turnId: string;
    text: string;
    streaming?: boolean;
    readonly replayMeta?: Record<string, JsonValue>;
}

export interface ToolCallStepItem extends StepItemBase {
    kind: "tool_call";
    turnId: string;
    callId: string;
    toolName: string;
    source: ToolCallSource;
    input: JsonValue;
    status: ToolCallStatus;
    output?: string;
    error?: string;
    durationMs?: number;
    readonly exitCode?: number;
    readonly replayMeta?: Record<string, JsonValue>;
}

export interface DiffSummaryStepItem extends StepItemBase {
    kind: "diff_summary";
    turnId: string;
    files: Array<{ path: string; additions: number; deletions: number; patch?: string }>;
    checkpointRef?: string;
}

export interface AgentEventStepItem extends StepItemBase {
    kind: "agent_event";
    turnId: string;
    targetPath: string;
    eventKind: AgentEventKind;
    summary: string;
}

export interface ApprovalStepItem extends StepItemBase {
    kind: "approval";
    turnId: string;
    approvalId: string;
    source: ApprovalSource;
    toolName: string;
    summary: string;
    input?: JsonValue;
    status: ApprovalStatus;
    decision?: ApprovalDecision;
    resolvedAt?: string;
}

export interface SystemNoticeStepItem extends StepItemBase {
    kind: "system_notice";
    turnId?: string;
    level: SystemNoticeLevel;
    text: string;
    readonly handoff?: HandoffNoticeMeta;
}

export interface UiRenderStepItem extends StepItemBase {
    kind: "ui_render";
    turnId: string;
    spec: UiRenderSpec;
    plainText?: string;
}

export type StepItem =
    | UserMessageStepItem
    | AssistantMessageStepItem
    | ThinkingStepItem
    | ToolCallStepItem
    | DiffSummaryStepItem
    | AgentEventStepItem
    | ApprovalStepItem
    | SystemNoticeStepItem
    | UiRenderStepItem;
