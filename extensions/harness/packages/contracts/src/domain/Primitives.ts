export type JsonObject = { [key: string]: JsonValue };
export type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];
export type DriverKind = "native" | "claude" | "codex" | "acp";
export type ApiProtocol =
    "openai-responses" | "anthropic-messages" | "openai-chat" | "google-gemini";
export type ExecutionMode = "local-hybrid" | "devshell-strict" | "devshell-disabled";
export type ToolDiscoveryMode = "progressive" | "eager";
export type McpToolExposureMode = "eager" | "deferred" | "deferred-proxy";
export type SendShortcutMode = "enter" | "mod-enter-multiline" | "mod-enter";
export type FollowUpBehavior = "steer" | "queue";
export type IdleCompactionMode = "off" | "before_cache_expiry";
export type HandoffReason = "cache_expired" | "driver_switch" | "overflow" | "fork" | "manual";
export type WorktreeSubmodulesMode = "recursive" | "top-level" | "none";
export type ToolCallVisibility = "showAll" | "hideSuccessful" | "hideAll" | "zen";
export type NotificationMode = "off" | "notifications" | "sound" | "notifications-and-sound";
export type ChatWidthMode = "comfortable" | "wide" | "full";
export type DiffLayoutMode = "stacked" | "split";
export type TimestampFormatMode = "locale" | "12-hour" | "24-hour";
export type ReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh" | "max";
export type ThreadOrigin = "user" | "agent" | "bot" | "schedule";
export type ThreadLifecycle = "alive" | "terminated" | "settled" | "archived";
export type RunState =
    | "idle"
    | "queued"
    | "starting"
    | "running"
    | "waiting_approval"
    | "settling"
    | "completed"
    | "failed"
    | "aborted"
    | "interrupted";
export const ACTIVE_RUN_STATES: readonly RunState[] = [
    "queued",
    "starting",
    "running",
    "waiting_approval",
    "settling",
];
export type InteractMode = "followUp" | "steer" | "interrupt";
export type ApprovalSource = "driver" | "bridge";
export type ApprovalDecision =
    "approve" | "approve_session" | "approve_rule" | "approve_project_rule" | "deny";
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";
export type MemoryScope = "global" | "project" | "thread";
export type ToolCallSource = "builtin" | "bridge" | "mcp";
export type ToolCallStatus = "running" | "completed" | "failed" | "cancelled";
export type AgentEventKind = "spawned" | "completed" | "failed" | "interrupted" | "message";
export type SystemNoticeLevel = "info" | "warning" | "error";
export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed";
export type ChannelKind = "telegram" | "feishu" | "discord" | "qq" | "webhook" | "custom";
export interface AttachmentRecord {
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly size: number;
    readonly path?: string;
    readonly url?: string;
    readonly previewDataUrl?: string;
}
export interface AttachmentRef {
    id?: string;
    name: string;
    mimeType?: string;
    path?: string;
    url?: string;
    size?: number;
    previewDataUrl?: string;
}
export interface WorktreeSpec {
    branch: string;
    path: string;
    baseRef?: string;
}
export interface TargetSpec {
    instance: string;
    path: string;
    worktree?: WorktreeSpec;
}
