import type { ApprovalProfile } from "../Permissions.js";
import type {
    ChatWidthMode,
    DiffLayoutMode,
    ExecutionMode,
    FollowUpBehavior,
    IdleCompactionMode,
    NotificationMode,
    SendShortcutMode,
    TimestampFormatMode,
    ToolCallVisibility,
    ToolDiscoveryMode,
} from "./Primitives.js";

export interface GlobalSettings {
    readonly defaultApprovalProfile: ApprovalProfile;
    readonly defaultExecutionMode: ExecutionMode;
    readonly toolDiscoveryMode: ToolDiscoveryMode;
    readonly strictKeepWebSearch: boolean;
    readonly enableProgrammaticToolCalling?: boolean;
    readonly defaultWorktree: boolean;
    readonly autoCompactThresholdPct: number;
    readonly idleCompactionMode: IdleCompactionMode;
    readonly idleCompactionMinTokens: number;
    readonly backgroundCompactionEnabled: boolean;
    readonly promptCacheRefreshOnRead: boolean;
    readonly autoHandoffOnCacheExpiry: boolean;
    readonly handoffMinTokens: number;
    readonly handoffTokenCap: number;
    readonly keepAwakeWhileRunning: boolean;
    readonly autoTitleEnabled: boolean;
    readonly suggestedNextPromptEnabled?: boolean;
    readonly titleInstructions?: string;
    readonly globalPrompt?: string;
    readonly textGenDriverInstanceId?: string;
    readonly textGenModel?: string;
    readonly sendShortcut: SendShortcutMode;
    readonly followUpBehavior: FollowUpBehavior;
    readonly toolCallVisibility: ToolCallVisibility;
    readonly notificationMode: NotificationMode;
    readonly notificationsOnlyWhenNeeded: boolean;
    readonly confirmThreadDelete: boolean;
    readonly confirmTerminalClose: boolean;
    readonly chatWidth: ChatWidthMode;
    readonly diffLayout: DiffLayoutMode;
    readonly diffIgnoreWhitespace: boolean;
    readonly wordWrap: boolean;
    readonly timestampFormat: TimestampFormatMode;
    readonly updatedAt?: string;
}

export type GlobalSettingsPatch = Partial<Omit<GlobalSettings, "updatedAt">>;

export const DEFAULT_GLOBAL_SETTINGS: GlobalSettings = {
    defaultApprovalProfile: "workspace-auto",
    defaultExecutionMode: "local-hybrid",
    toolDiscoveryMode: "progressive",
    strictKeepWebSearch: true,
    enableProgrammaticToolCalling: false,
    defaultWorktree: false,
    autoCompactThresholdPct: 75,
    idleCompactionMode: "before_cache_expiry",
    idleCompactionMinTokens: 100_000,
    backgroundCompactionEnabled: true,
    promptCacheRefreshOnRead: false,
    autoHandoffOnCacheExpiry: true,
    handoffMinTokens: 100_000,
    handoffTokenCap: 16_000,
    keepAwakeWhileRunning: true,
    autoTitleEnabled: true,
    suggestedNextPromptEnabled: true,
    sendShortcut: "enter",
    followUpBehavior: "steer",
    toolCallVisibility: "showAll",
    notificationMode: "off",
    notificationsOnlyWhenNeeded: false,
    confirmThreadDelete: true,
    confirmTerminalClose: false,
    chatWidth: "comfortable",
    diffLayout: "stacked",
    diffIgnoreWhitespace: true,
    wordWrap: true,
    timestampFormat: "locale",
};
