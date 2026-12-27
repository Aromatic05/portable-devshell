import type { ApprovalProfile } from "../Permissions.js";
import type { ApiProtocol, DriverKind, ExecutionMode, ReasoningEffort } from "./Primitives.js";

export interface ModelDescriptor {
    readonly id: string;
    readonly label?: string;
    readonly description?: string;
    readonly isCustom?: boolean;
    readonly isDefault?: boolean;
    readonly contextWindow?: number;
    readonly reasoningLevels?: readonly ReasoningEffort[];
    readonly defaultEffort?: ReasoningEffort;
    readonly supportsVision?: boolean;
}

export interface SlashCommandDescriptor {
    readonly name: string;
    readonly description: string;
    readonly source: "harness" | "provider" | "skill";
    readonly argumentHint?: string;
    readonly scope?: "harness" | "provider" | "repo" | "project" | "personal" | "system" | "plugin";
    readonly skillPath?: string;
}

export interface UsageQuotaWindow {
    readonly id: string;
    readonly kind: "session" | "weekly" | "monthly" | "other";
    readonly label: string;
    readonly usedPercent: number;
    readonly remainingPercent: number;
    readonly resetsAt?: string;
    readonly windowDurationMins?: number;
}

export interface DriverUsageLimits {
    readonly checkedAt: string;
    readonly nextAllowedAt?: string;
    readonly backoffUntil?: string;
    readonly windows: readonly UsageQuotaWindow[];
    readonly source: "passive_stream" | "active_probe";
    readonly unsupported?: boolean;
    readonly message?: string;
    readonly accountEmail?: string;
}

export interface DriverAuthStatus {
    readonly status: "authenticated" | "unauthenticated" | "unknown";
    readonly label?: string;
    readonly email?: string;
    readonly endpoint?: string;
}

export interface FavoriteModelRef {
    readonly driverInstanceId: string;
    readonly model: string;
}

export interface DriverCapabilities {
    streaming: boolean;
    thinking: boolean;
    resume: boolean;
    steer: boolean;
    followUp: boolean;
    fork: boolean;
    rollbackConversation: boolean;
    approvalInterception: boolean;
    mcpInjection: boolean;
    disableBuiltinTools: boolean;
    modelSelection: boolean;
    readonly reasoningEffort?: boolean;
    readonly planMode?: boolean;
    readonly availableCommands?: boolean;
    readonly nativeSessions?: boolean;
    readonly vision?: boolean;
}

export interface PromptSectionToggles {
    readonly globalPrompt?: boolean;
    readonly projectInstructions?: boolean;
    readonly workspaceFiles?: boolean;
    readonly devshellContext?: boolean;
    readonly memory?: boolean;
    readonly skills?: boolean;
}

export interface DriverPromptConfig {
    readonly basePrompt?: string;
    readonly appendix?: string;
    readonly sections?: PromptSectionToggles;
}

export interface PromptPreviewPart {
    readonly id: string;
    readonly source:
        | "base"
        | "global"
        | "agent"
        | "project"
        | "workspace"
        | "devshell"
        | "memory"
        | "skills"
        | "bot";
    readonly label: string;
    readonly content: string;
    readonly enabled: boolean;
    readonly chars: number;
    readonly estimatedTokens: number;
}

export interface PromptPreviewResponse {
    readonly driverId: string;
    readonly driverKind: DriverKind;
    readonly mode: "full" | "append";
    readonly parts: readonly PromptPreviewPart[];
    readonly combined: string;
    readonly totalChars: number;
    readonly totalEstimatedTokens: number;
    readonly workspaceFiles?: readonly {
        readonly filename: string;
        readonly chars: number;
        readonly preview: string;
    }[];
}

export interface DriverInstanceConfig {
    id: string;
    name: string;
    driver: DriverKind;
    enabled: boolean;
    model?: string;
    models?: string[];
    apiBaseUrl?: string;
    apiProtocol?: ApiProtocol;
    command?: string;
    args?: string[];
    envKeys?: string[];
    defaultExecutionMode?: ExecutionMode;
    readonly accountTag?: string;
    readonly defaultApprovalProfile?: ApprovalProfile;
    readonly defaultReasoningEffort?: ReasoningEffort;
    readonly extraEnv?: Readonly<Record<string, string>>;
    readonly promptConfig?: DriverPromptConfig;
}

export interface DriverStatusEntry {
    config: DriverInstanceConfig;
    capabilities: DriverCapabilities;
    available: boolean;
    readonly installed?: boolean;
    readonly status?: "ready" | "warning" | "error" | "disabled";
    readonly checkedAt?: string;
    readonly modelsIncomplete?: boolean;
    detail?: string;
    readonly version?: string;
    readonly models?: readonly ModelDescriptor[];
    readonly modes?: readonly string[];
    readonly reasoningLevels?: readonly ReasoningEffort[];
    readonly commands?: readonly SlashCommandDescriptor[];
    readonly skills?: readonly SlashCommandDescriptor[];
    readonly accountLabel?: string;
    readonly quotaSummary?: string;
    readonly auth?: DriverAuthStatus;
    readonly usageLimits?: DriverUsageLimits;
}
