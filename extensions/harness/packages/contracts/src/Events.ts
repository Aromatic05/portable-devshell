import type { ApprovalProfile, CapabilityBoundary, PermissionRule } from "./Permissions.js";
import type { BotStatusEntry, SessionChannelBinding, TriggerRecord } from "./domain/Automation.js";
import type {
    BoardPostRecord,
    DiffCommentRecord,
    DiffFileRecord,
    MemoryRecord,
} from "./domain/Collaboration.js";
import type {
    DriverStatusEntry,
    FavoriteModelRef,
    SlashCommandDescriptor,
} from "./domain/Driver.js";
import type { ApprovalRecord, UserQuestionRecord } from "./domain/Interaction.js";
import type { RunState, ToolCallStatus } from "./domain/Primitives.js";
import type { GlobalSettings } from "./domain/Settings.js";
import type { StepItem, TurnRecord } from "./domain/Transcript.js";
import type {
    ProjectRecord,
    SessionRecord,
    ThreadPlanStep,
    ThreadRecord,
} from "./domain/Workspace.js";
import type { InstanceStatusEntry } from "./protocol/Snapshots.js";
export interface ReplayCursor {
    eventLogId: string;
    seq: number;
}
export type HarnessEvent =
    | { type: "project.upserted"; project: ProjectRecord }
    | { type: "project.deleted"; projectId: string }
    | { type: "session.created"; session: SessionRecord }
    | { type: "session.updated"; session: SessionRecord }
    | { type: "thread.created"; thread: ThreadRecord }
    | { type: "thread.updated"; thread: ThreadRecord }
    | { type: "thread.terminated"; threadId: string; path: string; reason?: string }
    | { readonly type: "thread.deleted"; readonly threadId: string }
    | {
          readonly type: "thread.rolled_back";
          readonly threadId: string;
          readonly targetTurnId: string;
          readonly removedTurnIds: readonly string[];
          readonly removedItemIds: readonly string[];
          readonly restoredFiles?: boolean;
      }
    | { type: "turn.started"; turn: TurnRecord }
    | { readonly type: "turn.queued"; readonly turn: TurnRecord }
    | {
          readonly type: "turn.dequeued";
          readonly threadId: string;
          readonly turnId: string;
          readonly reason: "started" | "cancelled" | "edited";
          readonly newInputText?: string;
      }
    | {
          type: "turn.state_changed";
          threadId: string;
          turnId: string;
          state: RunState;
          error?: string;
      }
    | { type: "turn.completed"; turn: TurnRecord }
    | { type: "item.appended"; item: StepItem }
    | {
          type: "item.delta";
          threadId: string;
          turnId: string;
          itemId: string;
          field: "text" | "output" | "status" | "error";
          delta?: string;
          readonly replace?: boolean;
          status?: ToolCallStatus;
          error?: string;
          streaming?: boolean;
          durationMs?: number;
      }
    | { type: "approval.requested"; approval: ApprovalRecord }
    | { type: "approval.resolved"; approval: ApprovalRecord }
    | { readonly type: "question.requested"; readonly question: UserQuestionRecord }
    | { readonly type: "question.resolved"; readonly question: UserQuestionRecord }
    | { type: "memory.upserted"; memory: MemoryRecord }
    | { type: "memory.deleted"; memoryId: string }
    | { type: "board.posted"; post: BoardPostRecord }
    | { type: "checkpoint.recorded"; threadId: string; turnId: string; checkpointRef: string }
    | {
          readonly type: "diff.updated";
          readonly threadId: string;
          readonly files: readonly DiffFileRecord[];
      }
    | { type: "diff.comment_added"; comment: DiffCommentRecord }
    | {
          readonly type: "diff.comment_resolved";
          readonly threadId: string;
          readonly commentId: string;
          readonly resolved: boolean;
      }
    | {
          readonly type: "diff.comment_updated";
          readonly threadId: string;
          readonly commentId: string;
          readonly body: string;
      }
    | {
          readonly type: "diff.comment_deleted";
          readonly threadId: string;
          readonly commentId: string;
      }
    | { readonly type: "drivers.updated"; readonly drivers: readonly DriverStatusEntry[] }
    | {
          readonly type: "permissions.updated";
          readonly projectId?: string;
          readonly sid?: string;
          readonly threadId?: string;
          readonly approvalProfile?: ApprovalProfile;
          readonly boundary?: CapabilityBoundary;
          readonly rules?: readonly PermissionRule[];
      }
    | { readonly type: "favorites.updated"; readonly favoriteModels: readonly FavoriteModelRef[] }
    | {
          readonly type: "thread.commands_updated";
          readonly threadId: string;
          readonly commands: readonly SlashCommandDescriptor[];
      }
    | {
          readonly type: "instances.updated";
          readonly instances: readonly InstanceStatusEntry[];
          readonly controlConnected: boolean;
      }
    | {
          readonly type: "thread.usage_updated";
          readonly threadId: string;
          readonly contextWindow?: number;
          readonly totalTokens?: number;
          readonly latestInputTokens?: number;
          readonly latestCachedTokens?: number;
          readonly latestOutputTokens?: number;
          readonly promptCacheExpiresAt?: string;
      }
    | { readonly type: "settings.updated"; readonly settings: GlobalSettings }
    | { readonly type: "bots.updated"; readonly bots: readonly BotStatusEntry[] }
    | {
          readonly type: "triggers.updated";
          readonly threadId?: string;
          readonly triggers: readonly TriggerRecord[];
      }
    | {
          readonly type: "channel_bindings.updated";
          readonly threadId?: string;
          readonly bindings: readonly SessionChannelBinding[];
      }
    | {
          readonly type: "thread.plan_updated";
          readonly threadId: string;
          readonly steps: readonly ThreadPlanStep[];
      };
export interface StoredEventEnvelope {
    seq: number;
    eventLogId: string;
    timestamp: string;
    projectId?: string;
    sid?: string;
    threadId?: string;
    event: HarnessEvent;
}
export function applyStepItemDelta(
    item: StepItem,
    ev: Extract<HarnessEvent, { type: "item.delta" }>,
    capOutput?: (output: string) => string,
): StepItem {
    if (item.kind === "assistant_message" || item.kind === "thinking") {
        const text =
            ev.field === "text" && ev.delta !== undefined ? `${item.text}${ev.delta}` : item.text;
        const streaming = ev.streaming ?? item.streaming;
        return text === item.text && streaming === item.streaming
            ? item
            : streaming !== undefined
              ? { ...item, text, streaming }
              : { ...item, text };
    }
    if (item.kind === "user_message" || item.kind === "system_notice")
        return ev.field === "text" && ev.delta
            ? { ...item, text: `${item.text}${ev.delta}` }
            : item;
    if (item.kind !== "tool_call") return item;
    const hasOut = (ev.field === "output" || ev.field === "text") && ev.delta !== undefined;
    const rawOut = hasOut
        ? ev.replace
            ? ev.delta!
            : `${item.output ?? ""}${ev.delta!}`
        : item.output;
    const output = hasOut && capOutput ? capOutput(rawOut!) : rawOut;
    const status = ev.status ?? item.status;
    const error =
        ev.error ??
        (ev.field === "error" && ev.delta !== undefined
            ? `${item.error ?? ""}${ev.delta}`
            : item.error);
    const durationMs = ev.durationMs ?? item.durationMs;
    if (
        output === item.output &&
        status === item.status &&
        error === item.error &&
        durationMs === item.durationMs
    )
        return item;
    return {
        ...item,
        ...(output !== undefined ? { output } : {}),
        status,
        ...(error !== undefined ? { error } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
    };
}
