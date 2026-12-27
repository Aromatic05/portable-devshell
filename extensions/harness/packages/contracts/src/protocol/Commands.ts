import type { ApprovalProfile, CapabilityBoundary, PermissionRule } from "../Permissions.js";
import type {
    BotConfigRecord,
    BotPersona,
    ChannelReplyMode,
    EventMatcher,
    EventWaitMatchMode,
    TriggerContextMode,
} from "../domain/Automation.js";
import type { DriverInstanceConfig } from "../domain/Driver.js";
import type {
    ApprovalDecision,
    AttachmentRecord,
    AttachmentRef,
    ExecutionMode,
    InteractMode,
    JsonValue,
    MemoryScope,
    ReasoningEffort,
    TargetSpec,
    ThreadOrigin,
    WorktreeSubmodulesMode,
} from "../domain/Primitives.js";
import type { GlobalSettingsPatch } from "../domain/Settings.js";
import type { ProjectAttachedEnvironment, ProjectScriptRecord } from "../domain/Workspace.js";

export type HarnessCommand =
    | {
          type: "project.create";
          name: string;
          target: TargetSpec;
          defaultDriverInstanceId?: string;
          gitWorktreeDefault?: boolean;
          instructions?: string;
          defaultModel?: string;
          defaultExecutionMode?: ExecutionMode;
          defaultApprovalProfile?: ApprovalProfile;
          defaultReasoningEffort?: ReasoningEffort;
          allowedInstances?: readonly string[];
          attachedEnvironments?: readonly ProjectAttachedEnvironment[];
          worktreeBaseRef?: string;
          worktreeSubmodules?: WorktreeSubmodulesMode;
          worktreeSparsePatternsPath?: string;
          worktreeRetentionLimit?: number;
          textGenDriverInstanceId?: string;
          textGenModel?: string;
          approvalRules?: readonly PermissionRule[];
          scripts?: readonly ProjectScriptRecord[];
      }
    | {
          type: "project.update";
          projectId: string;
          name?: string;
          target?: TargetSpec;
          defaultDriverInstanceId?: string | null;
          gitWorktreeDefault?: boolean;
          instructions?: string | null;
          defaultModel?: string | null;
          defaultExecutionMode?: ExecutionMode | null;
          defaultApprovalProfile?: ApprovalProfile | null;
          defaultReasoningEffort?: ReasoningEffort | null;
          allowedInstances?: readonly string[] | null;
          attachedEnvironments?: readonly ProjectAttachedEnvironment[] | null;
          worktreeBaseRef?: string | null;
          worktreeSubmodules?: WorktreeSubmodulesMode | null;
          worktreeSparsePatternsPath?: string | null;
          worktreeRetentionLimit?: number | null;
          textGenDriverInstanceId?: string | null;
          textGenModel?: string | null;
          approvalRules?: readonly PermissionRule[] | null;
          scripts?: readonly ProjectScriptRecord[] | null;
      }
    | { type: "project.delete"; projectId: string }
    | { type: "project.open_scratch"; instance?: string }
    | { type: "project.init_git"; name: string; instance?: string; parentDir?: string }
    | {
          type: "project.clone_git";
          url: string;
          instance?: string;
          parentDir?: string;
          name?: string;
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
          reasoningEffort?: ReasoningEffort;
          approvalProfile?: ApprovalProfile;
          capabilityBoundary?: Partial<CapabilityBoundary>;
          target?: TargetSpec;
          worktree?: boolean;
          groupId?: string;
          groupName?: string;
          isSideChat?: boolean;
          isBot?: boolean;
          botPersona?: BotPersona;
      }
    | {
          type: "thread.update";
          threadId: string;
          title?: string;
          pinned?: boolean;
          unread?: boolean;
          archived?: boolean;
          settled?: boolean;
          snoozedUntil?: string | null;
          groupId?: string | null;
          groupName?: string | null;
          usageLimitAutoResume?: boolean;
          approvalProfile?: ApprovalProfile;
          executionMode?: ExecutionMode;
          reasoningEffort?: ReasoningEffort;
          capabilityBoundary?: Partial<CapabilityBoundary>;
          propagateToChildren?: boolean;
          isBot?: boolean;
          botPersona?: BotPersona | null;
      }
    | { type: "thread.delete"; threadId: string }
    | {
          type: "thread.send";
          threadId: string;
          message: string;
          mode?: InteractMode;
          executionMode?: ExecutionMode;
          driverInstanceId?: string;
          model?: string;
          reasoningEffort?: ReasoningEffort;
          approvalProfile?: ApprovalProfile;
          attachments?: readonly (AttachmentRecord | AttachmentRef)[];
          idempotencyKey?: string;
      }
    | { type: "thread.cancel_queued_turn"; threadId: string; turnId: string }
    | { type: "thread.edit_queued_turn"; threadId: string; turnId: string; message: string }
    | { type: "thread.compact"; threadId: string }
    | { type: "thread.abort"; threadId: string }
    | { type: "thread.terminate"; threadId: string; reason?: string }
    | { type: "thread.rollback"; threadId: string; turnId: string; restoreFiles?: boolean }
    | {
          type: "thread.edit_and_resend";
          threadId: string;
          turnId: string;
          message: string;
          restoreFiles?: boolean;
          attachments?: readonly (AttachmentRecord | AttachmentRef)[];
      }
    | { type: "thread.switch_driver"; threadId: string; driverInstanceId: string; model?: string }
    | {
          type: "thread.handoff";
          threadId: string;
          targetDriverInstanceId?: string;
          targetModel?: string;
          cancel?: boolean;
      }
    | { type: "thread.move_project"; threadId: string; projectId: string }
    | {
          type: "thread.fork";
          threadId: string;
          title?: string;
          fromTurnId?: string;
          sideChat?: boolean;
          worktree?: boolean;
          driverInstanceId?: string;
          model?: string;
          groupId?: string;
          groupName?: string;
      }
    | { type: "thread.settle"; threadId: string; unsettle?: boolean }
    | { type: "thread.regenerate_title"; threadId: string }
    | { type: "thread.clear"; threadId: string }
    | {
          type: "vcs.switch_branch";
          threadId: string;
          branch: string;
          create?: boolean;
          baseRef?: string;
      }
    | {
          type: "approval.resolve";
          approvalId: string;
          decision: ApprovalDecision;
          reason?: string;
          rulePattern?: string;
          ruleLabel?: string;
      }
    | {
          type: "question.answer";
          questionId: string;
          selectedOptionIds?: readonly string[];
          answer?: string;
          attachments?: readonly (AttachmentRecord | AttachmentRef)[];
          cancelled?: boolean;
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
    | { type: "memory.delete"; memoryId: string }
    | { type: "diff.refresh"; threadId: string }
    | {
          type: "diff.add_comment";
          threadId: string;
          filePath: string;
          line: number;
          body: string;
          sendToAgent?: boolean;
      }
    | { type: "diff.resolve_comment"; threadId: string; commentId: string; resolved: boolean }
    | { type: "diff.edit_comment"; threadId: string; commentId: string; body: string }
    | { type: "diff.delete_comment"; threadId: string; commentId: string }
    | { type: "driver.upsert"; config: DriverInstanceConfig }
    | { type: "driver.delete"; driverInstanceId: string }
    | { type: "driver.probe"; driverInstanceId?: string }
    | { type: "driver.refresh_usage"; driverInstanceId: string }
    | { type: "driver.refresh_models"; driverInstanceId: string }
    | { type: "favorites.toggle"; driverInstanceId: string; model: string }
    | {
          type: "permission.upsert_rule";
          rule: Omit<PermissionRule, "id" | "createdAt"> & { readonly id?: string };
      }
    | { type: "permission.delete_rule"; ruleId: string; projectId?: string; threadId?: string }
    | { type: "settings.update"; patch: GlobalSettingsPatch }
    | { type: "settings.reset" }
    | {
          type: "bot.upsert";
          bot: Omit<BotConfigRecord, "id" | "createdAt" | "updatedAt"> & { readonly id?: string };
      }
    | { type: "bot.delete"; botId: string }
    | { type: "bot.set_enabled"; botId: string; enabled: boolean }
    | { type: "bot.test"; botId: string }
    | {
          type: "trigger.upsert";
          id?: string;
          threadId: string;
          label: string;
          enabled?: boolean;
          once?: boolean;
          match?: EventWaitMatchMode;
          matchers: readonly EventMatcher[];
          deliveryMode?: InteractMode;
          contextMode?: TriggerContextMode;
          prompt?: string;
          callbackId?: string;
          callbackSecret?: string;
      }
    | { type: "trigger.delete"; triggerId: string }
    | { type: "trigger.set_enabled"; triggerId: string; enabled: boolean }
    | { type: "trigger.fire"; triggerId: string; payload?: JsonValue }
    | {
          type: "channel_binding.upsert";
          id?: string;
          threadId: string;
          channelId: string;
          label?: string;
          targetChatId?: string;
          allowedChatIds?: readonly string[];
          inboundEnabled?: boolean;
          outboundEnabled?: boolean;
          replyMode?: ChannelReplyMode;
      }
    | { type: "channel_binding.delete"; bindingId: string };
