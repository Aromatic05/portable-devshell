import type {
    ApiProtocol,
    ApprovalDecision,
    ApprovalProfile,
    BotEventSubscription,
    BotPersona,
    CapabilityBoundary,
    ChannelKind,
    ChannelReplyMode,
    ChatWidthMode,
    DiffLayoutMode,
    DriverInstanceConfig,
    DriverKind,
    EventMatcher,
    EventWaitMatchMode,
    ExecutionMode,
    FollowUpBehavior,
    GlobalSettingsPatch,
    HarnessCommand,
    InteractMode,
    JsonValue,
    MemoryScope,
    NotificationMode,
    PermissionRule,
    PermissionRuleScope,
    ProjectAttachedEnvironment,
    ProjectScriptRecord,
    ReasoningEffort,
    SendShortcutMode,
    TargetSpec,
    ThreadOrigin,
    TimestampFormatMode,
    ToolCallVisibility,
    ToolDiscoveryMode,
    TriggerContextMode,
    WorkspaceScope,
} from "@portable-devshell/harness-contracts";

import { OrchestratorError } from "./Orchestrator.js";

const VALID_APPROVAL_DECISIONS: ReadonlySet<string> = new Set([
    "approve",
    "approve_once",
    "approve_session",
    "approve_rule",
    "approve_project_rule",
    "deny",
]);

const VALID_APPROVAL_PROFILES: ReadonlySet<string> = new Set([
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
]);

const VALID_EXECUTION_MODES: ReadonlySet<string> = new Set([
    "local-hybrid",
    "devshell-strict",
    "devshell-disabled",
]);

const VALID_TOOL_DISCOVERY_MODES: ReadonlySet<string> = new Set(["progressive", "eager"]);

const VALID_SEND_SHORTCUT_MODES: ReadonlySet<string> = new Set([
    "enter",
    "mod-enter-multiline",
    "mod-enter",
]);

const VALID_FOLLOW_UP_BEHAVIORS: ReadonlySet<string> = new Set(["steer", "queue"]);

const VALID_TOOL_CALL_VISIBILITIES: ReadonlySet<string> = new Set([
    "showAll",
    "hideSuccessful",
    "hideAll",
    "zen",
]);

const VALID_NOTIFICATION_MODES: ReadonlySet<string> = new Set([
    "off",
    "notifications",
    "sound",
    "notifications-and-sound",
]);

const VALID_CHAT_WIDTH_MODES: ReadonlySet<string> = new Set(["comfortable", "wide", "full"]);

const VALID_DIFF_LAYOUT_MODES: ReadonlySet<string> = new Set(["stacked", "split"]);

const VALID_TIMESTAMP_FORMAT_MODES: ReadonlySet<string> = new Set(["locale", "12-hour", "24-hour"]);

const VALID_CHANNEL_KINDS: ReadonlySet<string> = new Set([
    "telegram",
    "feishu",
    "discord",
    "qq",
    "webhook",
    "custom",
]);

const VALID_BOT_EVENT_SUBSCRIPTIONS: ReadonlySet<string> = new Set([
    "turn.completed",
    "approval.requested",
    "schedule.triggered",
    "turn.failed",
]);

const VALID_REASONING_EFFORTS: ReadonlySet<string> = new Set([
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
]);

const VALID_MEMORY_SCOPES: ReadonlySet<string> = new Set(["global", "project", "thread"]);

const VALID_DRIVER_KINDS: ReadonlySet<string> = new Set(["native", "claude", "codex", "acp"]);

const VALID_API_PROTOCOLS: ReadonlySet<string> = new Set([
    "openai-responses",
    "anthropic-messages",
    "openai-chat",
    "mock",
]);

const VALID_INTERACT_MODES: ReadonlySet<string> = new Set(["followUp", "steer", "interrupt"]);

const VALID_THREAD_ORIGINS: ReadonlySet<string> = new Set(["user", "agent", "bot", "schedule"]);

const VALID_WORKSPACE_SCOPES: ReadonlySet<string> = new Set([
    "worktree-only",
    "project-root",
    "unrestricted",
]);

const VALID_PERMISSION_RULE_SCOPES: ReadonlySet<string> = new Set(["session", "project"]);
const VALID_PERMISSION_RULE_ACTIONS: ReadonlySet<string> = new Set(["allow", "deny"]);
const VALID_EVENT_WAIT_MATCH_MODES: ReadonlySet<string> = new Set(["any", "all"]);
const VALID_TRIGGER_CONTEXT_MODES: ReadonlySet<string> = new Set(["shared", "isolated"]);
const VALID_CHANNEL_REPLY_MODES: ReadonlySet<string> = new Set(["fallback", "explicit_only"]);
const VALID_TASK_MATCHER_ONS: ReadonlySet<string> = new Set(["exit", "pattern"]);
const VALID_AGENT_MATCHER_ONS: ReadonlySet<string> = new Set([
    "idle",
    "completed",
    "failed",
    "message",
    "approval_needed",
]);

function fail(message: string): never {
    throw new OrchestratorError("invalid_command", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(obj: Record<string, unknown>, field: string): string {
    const val = obj[field];
    if (typeof val !== "string" || val.trim().length === 0) {
        fail(`Field "${field}" must be a non-empty string.`);
    }
    return val;
}

function requireString(obj: Record<string, unknown>, field: string): string {
    const val = obj[field];
    if (typeof val !== "string") {
        fail(`Field "${field}" must be a string.`);
    }
    return val;
}

function optionalString(obj: Record<string, unknown>, field: string): string | undefined {
    const val = obj[field];
    if (val === undefined) return undefined;
    if (typeof val !== "string") {
        fail(`Field "${field}" must be a string.`);
    }
    return val;
}

function optionalNonEmptyString(obj: Record<string, unknown>, field: string): string | undefined {
    const val = obj[field];
    if (val === undefined) return undefined;
    if (typeof val !== "string" || val.trim().length === 0) {
        fail(`Field "${field}" must be a non-empty string.`);
    }
    return val;
}

function optionalNullableString(
    obj: Record<string, unknown>,
    field: string,
): string | null | undefined {
    const val = obj[field];
    if (val === undefined) return undefined;
    if (val === null) return null;
    if (typeof val !== "string") {
        fail(`Field "${field}" must be a string or null.`);
    }
    return val;
}

function requireBoolean(obj: Record<string, unknown>, field: string): boolean {
    const val = obj[field];
    if (typeof val !== "boolean") {
        fail(`Field "${field}" must be a boolean.`);
    }
    return val;
}

function optionalBoolean(obj: Record<string, unknown>, field: string): boolean | undefined {
    const val = obj[field];
    if (val === undefined) return undefined;
    if (typeof val !== "boolean") {
        fail(`Field "${field}" must be a boolean.`);
    }
    return val;
}

function requireInteger(obj: Record<string, unknown>, field: string, min = 0): number {
    const val = obj[field];
    if (typeof val !== "number" || !Number.isInteger(val) || val < min) {
        fail(`Field "${field}" must be an integer >= ${min}.`);
    }
    return val;
}

function optionalInteger(obj: Record<string, unknown>, field: string, min = 0): number | undefined {
    const val = obj[field];
    if (val === undefined) return undefined;
    if (typeof val !== "number" || !Number.isInteger(val) || val < min) {
        fail(`Field "${field}" must be an integer >= ${min}.`);
    }
    return val;
}

function optionalStringArray(obj: Record<string, unknown>, field: string): string[] | undefined {
    const val = obj[field];
    if (val === undefined) return undefined;
    if (!Array.isArray(val) || !val.every((item) => typeof item === "string")) {
        fail(`Field "${field}" must be an array of strings.`);
    }
    return val as string[];
}

function optionalNullableStringArray(
    obj: Record<string, unknown>,
    field: string,
): string[] | null | undefined {
    const val = obj[field];
    if (val === undefined) return undefined;
    if (val === null) return null;
    if (!Array.isArray(val) || !val.every((item) => typeof item === "string")) {
        fail(`Field "${field}" must be an array of strings or null.`);
    }
    return val as string[];
}

function requireEnum<T extends string>(
    obj: Record<string, unknown>,
    field: string,
    allowed: ReadonlySet<string>,
): T {
    const val = obj[field];
    if (typeof val !== "string" || !allowed.has(val)) {
        fail(`Field "${field}" must be one of: ${[...allowed].join(", ")}.`);
    }
    return val as T;
}

function optionalEnum<T extends string>(
    obj: Record<string, unknown>,
    field: string,
    allowed: ReadonlySet<string>,
): T | undefined {
    const val = obj[field];
    if (val === undefined) return undefined;
    if (typeof val !== "string" || !allowed.has(val)) {
        fail(`Field "${field}" must be one of: ${[...allowed].join(", ")}.`);
    }
    return val as T;
}

function optionalNullableEnum<T extends string>(
    obj: Record<string, unknown>,
    field: string,
    allowed: ReadonlySet<string>,
): T | null | undefined {
    const val = obj[field];
    if (val === undefined) return undefined;
    if (val === null) return null;
    if (typeof val !== "string" || !allowed.has(val)) {
        fail(`Field "${field}" must be null or one of: ${[...allowed].join(", ")}.`);
    }
    return val as T;
}

function validateTargetSpec(raw: unknown, field = "target"): TargetSpec {
    if (!isRecord(raw)) {
        fail(`Field "${field}" must be an object.`);
    }
    const instance = requireString(raw, "instance");
    const path = requireNonEmptyString(raw, "path");
    if (raw.worktree !== undefined) {
        if (!isRecord(raw.worktree)) {
            fail(`Field "${field}.worktree" must be an object.`);
        }
        requireNonEmptyString(raw.worktree, "branch");
        requireNonEmptyString(raw.worktree, "path");
        optionalString(raw.worktree, "baseRef");
    }
    return {
        instance,
        path,
        ...(raw.worktree !== undefined
            ? {
                  worktree: {
                      branch: (raw.worktree as Record<string, unknown>).branch as string,
                      path: (raw.worktree as Record<string, unknown>).path as string,
                      ...((raw.worktree as Record<string, unknown>).baseRef !== undefined
                          ? {
                                baseRef: (raw.worktree as Record<string, unknown>)
                                    .baseRef as string,
                            }
                          : {}),
                  },
              }
            : {}),
    };
}

function validatePermissionRuleInput(
    raw: unknown,
    requireCreatedAt: boolean,
): Omit<PermissionRule, "id" | "createdAt"> & { id?: string; createdAt?: string } {
    if (!isRecord(raw)) {
        fail("Permission rule must be an object.");
    }
    const id = optionalNonEmptyString(raw, "id");
    const scope = requireEnum<PermissionRuleScope>(raw, "scope", VALID_PERMISSION_RULE_SCOPES);
    const projectId = optionalString(raw, "projectId");
    const threadId = optionalString(raw, "threadId");
    const toolName = requireNonEmptyString(raw, "toolName");
    const pattern = optionalString(raw, "pattern");
    const action = requireEnum<"allow" | "deny">(raw, "action", VALID_PERMISSION_RULE_ACTIONS);
    const label = optionalString(raw, "label");
    const createdAt = requireCreatedAt
        ? requireNonEmptyString(raw, "createdAt")
        : optionalString(raw, "createdAt");

    return {
        ...(id !== undefined ? { id } : {}),
        scope,
        ...(projectId !== undefined ? { projectId } : {}),
        ...(threadId !== undefined ? { threadId } : {}),
        toolName,
        ...(pattern !== undefined ? { pattern } : {}),
        action,
        ...(label !== undefined ? { label } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
    };
}

function validatePermissionRuleArray(
    raw: unknown,
    field: string,
    allowNull: boolean,
): PermissionRule[] | null | undefined {
    if (raw === undefined) return undefined;
    if (allowNull && raw === null) return null;
    if (!Array.isArray(raw)) {
        fail(`Field "${field}" must be an array.`);
    }
    return raw.map((item) => {
        if (!isRecord(item)) fail(`Each entry in "${field}" must be an object.`);
        const id = requireNonEmptyString(item, "id");
        const parsed = validatePermissionRuleInput(item, true);
        return {
            ...parsed,
            id,
            createdAt: parsed.createdAt!,
        };
    });
}

function validateProjectScripts(
    raw: unknown,
    field: string,
    allowNull: boolean,
): ProjectScriptRecord[] | null | undefined {
    if (raw === undefined) return undefined;
    if (allowNull && raw === null) return null;
    if (!Array.isArray(raw)) {
        fail(`Field "${field}" must be an array.`);
    }
    return raw.map((item) => {
        if (!isRecord(item)) fail(`Each entry in "${field}" must be an object.`);
        const id = requireNonEmptyString(item, "id");
        const name = requireNonEmptyString(item, "name");
        const command = requireNonEmptyString(item, "command");
        const description = optionalString(item, "description");
        return {
            id,
            name,
            command,
            ...(description !== undefined ? { description } : {}),
        };
    });
}

function validateAttachedEnvironments(
    raw: unknown,
    field: string,
    allowNull: boolean,
): ProjectAttachedEnvironment[] | null | undefined {
    if (raw === undefined) return undefined;
    if (allowNull && raw === null) return null;
    if (!Array.isArray(raw)) {
        fail(`Field "${field}" must be an array.`);
    }
    return raw.map((item) => {
        if (!isRecord(item)) fail(`Each entry in "${field}" must be an object.`);
        const instance = requireNonEmptyString(item, "instance").trim();
        const workspaceRaw = optionalString(item, "workspace");
        const workspace =
            workspaceRaw !== undefined && workspaceRaw.trim().length > 0
                ? workspaceRaw.trim()
                : undefined;
        const labelRaw = optionalString(item, "label");
        const label =
            labelRaw !== undefined && labelRaw.trim().length > 0 ? labelRaw.trim() : undefined;
        return {
            instance,
            ...(workspace !== undefined ? { workspace } : {}),
            ...(label !== undefined ? { label } : {}),
        };
    });
}

function validateGlobalSettingsPatch(raw: unknown): GlobalSettingsPatch {
    if (!isRecord(raw)) {
        fail('Field "patch" must be an object.');
    }
    const defaultApprovalProfile = optionalEnum<ApprovalProfile>(
        raw,
        "defaultApprovalProfile",
        VALID_APPROVAL_PROFILES,
    );
    const defaultExecutionMode = optionalEnum<ExecutionMode>(
        raw,
        "defaultExecutionMode",
        VALID_EXECUTION_MODES,
    );
    const toolDiscoveryMode = optionalEnum<ToolDiscoveryMode>(
        raw,
        "toolDiscoveryMode",
        VALID_TOOL_DISCOVERY_MODES,
    );
    const strictKeepWebSearch = optionalBoolean(raw, "strictKeepWebSearch");
    const enableProgrammaticToolCalling = optionalBoolean(raw, "enableProgrammaticToolCalling");
    const defaultWorktree = optionalBoolean(raw, "defaultWorktree");

    let autoCompactThresholdPct: number | undefined;
    if (raw.autoCompactThresholdPct !== undefined) {
        const val = raw.autoCompactThresholdPct;
        if (typeof val !== "number" || !Number.isInteger(val) || val < 40 || val > 95) {
            fail('Field "autoCompactThresholdPct" must be an integer between 40 and 95.');
        }
        autoCompactThresholdPct = val;
    }

    const sendShortcut = optionalEnum<SendShortcutMode>(
        raw,
        "sendShortcut",
        VALID_SEND_SHORTCUT_MODES,
    );
    const followUpBehavior = optionalEnum<FollowUpBehavior>(
        raw,
        "followUpBehavior",
        VALID_FOLLOW_UP_BEHAVIORS,
    );
    const toolCallVisibility = optionalEnum<ToolCallVisibility>(
        raw,
        "toolCallVisibility",
        VALID_TOOL_CALL_VISIBILITIES,
    );
    const notificationMode = optionalEnum<NotificationMode>(
        raw,
        "notificationMode",
        VALID_NOTIFICATION_MODES,
    );
    const notificationsOnlyWhenNeeded = optionalBoolean(raw, "notificationsOnlyWhenNeeded");
    const confirmThreadDelete = optionalBoolean(raw, "confirmThreadDelete");
    const confirmTerminalClose = optionalBoolean(raw, "confirmTerminalClose");
    const chatWidth = optionalEnum<ChatWidthMode>(raw, "chatWidth", VALID_CHAT_WIDTH_MODES);
    const diffLayout = optionalEnum<DiffLayoutMode>(raw, "diffLayout", VALID_DIFF_LAYOUT_MODES);
    const diffIgnoreWhitespace = optionalBoolean(raw, "diffIgnoreWhitespace");
    const wordWrap = optionalBoolean(raw, "wordWrap");
    const timestampFormat = optionalEnum<TimestampFormatMode>(
        raw,
        "timestampFormat",
        VALID_TIMESTAMP_FORMAT_MODES,
    );

    return {
        ...(defaultApprovalProfile !== undefined ? { defaultApprovalProfile } : {}),
        ...(defaultExecutionMode !== undefined ? { defaultExecutionMode } : {}),
        ...(toolDiscoveryMode !== undefined ? { toolDiscoveryMode } : {}),
        ...(strictKeepWebSearch !== undefined ? { strictKeepWebSearch } : {}),
        ...(enableProgrammaticToolCalling !== undefined ? { enableProgrammaticToolCalling } : {}),
        ...(defaultWorktree !== undefined ? { defaultWorktree } : {}),
        ...(autoCompactThresholdPct !== undefined ? { autoCompactThresholdPct } : {}),
        ...(sendShortcut !== undefined ? { sendShortcut } : {}),
        ...(followUpBehavior !== undefined ? { followUpBehavior } : {}),
        ...(toolCallVisibility !== undefined ? { toolCallVisibility } : {}),
        ...(notificationMode !== undefined ? { notificationMode } : {}),
        ...(notificationsOnlyWhenNeeded !== undefined ? { notificationsOnlyWhenNeeded } : {}),
        ...(confirmThreadDelete !== undefined ? { confirmThreadDelete } : {}),
        ...(confirmTerminalClose !== undefined ? { confirmTerminalClose } : {}),
        ...(chatWidth !== undefined ? { chatWidth } : {}),
        ...(diffLayout !== undefined ? { diffLayout } : {}),
        ...(diffIgnoreWhitespace !== undefined ? { diffIgnoreWhitespace } : {}),
        ...(wordWrap !== undefined ? { wordWrap } : {}),
        ...(timestampFormat !== undefined ? { timestampFormat } : {}),
    };
}

function validateBotUpsertInput(
    raw: unknown,
): Extract<HarnessCommand, { type: "bot.upsert" }>["bot"] {
    if (!isRecord(raw)) {
        fail('Field "bot" must be an object.');
    }
    const id = optionalNonEmptyString(raw, "id");
    const name = requireNonEmptyString(raw, "name").trim();
    const kind = requireEnum<ChannelKind>(raw, "kind", VALID_CHANNEL_KINDS);
    const enabled = requireBoolean(raw, "enabled");
    const defaultProjectId = optionalString(raw, "defaultProjectId");
    const defaultDriverInstanceId = optionalString(raw, "defaultDriverInstanceId");
    const defaultApprovalProfile = optionalEnum<ApprovalProfile>(
        raw,
        "defaultApprovalProfile",
        VALID_APPROVAL_PROFILES,
    );
    const defaultExecutionMode = optionalEnum<ExecutionMode>(
        raw,
        "defaultExecutionMode",
        VALID_EXECUTION_MODES,
    );
    const outboundUrl = optionalString(raw, "outboundUrl");
    const secretRef = optionalString(raw, "secretRef");
    const allowedChatIds = optionalStringArray(raw, "allowedChatIds");

    let eventSubscriptions: BotEventSubscription[] = ["turn.completed", "approval.requested"];
    if (raw.eventSubscriptions !== undefined) {
        if (
            !Array.isArray(raw.eventSubscriptions) ||
            !raw.eventSubscriptions.every(
                (item) => typeof item === "string" && VALID_BOT_EVENT_SUBSCRIPTIONS.has(item),
            )
        ) {
            fail(
                `Field "eventSubscriptions" must be an array of: ${[...VALID_BOT_EVENT_SUBSCRIPTIONS].join(", ")}.`,
            );
        }
        eventSubscriptions = raw.eventSubscriptions as BotEventSubscription[];
    }

    let config: Record<string, string> | undefined;
    if (raw.config !== undefined) {
        if (!isRecord(raw.config)) {
            fail('Field "bot.config" must be a string record.');
        }
        config = {};
        for (const [k, v] of Object.entries(raw.config)) {
            if (typeof v !== "string") {
                fail(`Field "bot.config.${k}" must be a string.`);
            }
            config[k] = v;
        }
    }

    return {
        ...(id !== undefined ? { id } : {}),
        name,
        kind,
        enabled,
        ...(defaultProjectId !== undefined ? { defaultProjectId } : {}),
        ...(defaultDriverInstanceId !== undefined ? { defaultDriverInstanceId } : {}),
        ...(defaultApprovalProfile !== undefined ? { defaultApprovalProfile } : {}),
        ...(defaultExecutionMode !== undefined ? { defaultExecutionMode } : {}),
        ...(outboundUrl !== undefined ? { outboundUrl } : {}),
        ...(secretRef !== undefined ? { secretRef } : {}),
        ...(allowedChatIds !== undefined ? { allowedChatIds } : {}),
        eventSubscriptions,
        ...(config !== undefined ? { config } : {}),
    };
}

function validatePartialCapabilityBoundary(raw: unknown): Partial<CapabilityBoundary> | undefined {
    if (raw === undefined) return undefined;
    if (!isRecord(raw)) {
        fail('Field "capabilityBoundary" must be an object.');
    }
    const executionMode = optionalEnum<ExecutionMode>(raw, "executionMode", VALID_EXECUTION_MODES);
    const allowedInstances = optionalStringArray(raw, "allowedInstances");
    const workspaceScope = optionalEnum<WorkspaceScope>(
        raw,
        "workspaceScope",
        VALID_WORKSPACE_SCOPES,
    );
    const canSpawn = optionalBoolean(raw, "canSpawn");
    let allowedDrivers: DriverKind[] | undefined;
    if (raw.allowedDrivers !== undefined) {
        if (
            !Array.isArray(raw.allowedDrivers) ||
            !raw.allowedDrivers.every(
                (item) => typeof item === "string" && VALID_DRIVER_KINDS.has(item),
            )
        ) {
            fail('Field "capabilityBoundary.allowedDrivers" must be an array of valid DriverKind.');
        }
        allowedDrivers = raw.allowedDrivers as DriverKind[];
    }
    const maxDepth = optionalInteger(raw, "maxDepth", 0);
    const maxAutoWakeups = optionalInteger(raw, "maxAutoWakeups", 0);

    return {
        ...(executionMode !== undefined ? { executionMode } : {}),
        ...(allowedInstances !== undefined ? { allowedInstances } : {}),
        ...(workspaceScope !== undefined ? { workspaceScope } : {}),
        ...(canSpawn !== undefined ? { canSpawn } : {}),
        ...(allowedDrivers !== undefined ? { allowedDrivers } : {}),
        ...(maxDepth !== undefined ? { maxDepth } : {}),
        ...(maxAutoWakeups !== undefined ? { maxAutoWakeups } : {}),
    };
}

function validateDriverConfig(raw: unknown): DriverInstanceConfig {
    if (!isRecord(raw)) {
        fail('Field "config" must be an object.');
    }
    const id = requireNonEmptyString(raw, "id");
    const name = requireNonEmptyString(raw, "name");
    const driver = requireEnum<DriverKind>(raw, "driver", VALID_DRIVER_KINDS);
    const enabled = requireBoolean(raw, "enabled");
    const model = optionalString(raw, "model");
    const models = optionalStringArray(raw, "models");
    const apiBaseUrl = optionalString(raw, "apiBaseUrl");
    const apiProtocol = optionalEnum<ApiProtocol>(raw, "apiProtocol", VALID_API_PROTOCOLS);
    const command = optionalString(raw, "command");
    const args = optionalStringArray(raw, "args");
    const envKeys = optionalStringArray(raw, "envKeys");
    const defaultExecutionMode = optionalEnum<ExecutionMode>(
        raw,
        "defaultExecutionMode",
        VALID_EXECUTION_MODES,
    );
    const accountTag = optionalString(raw, "accountTag");
    const defaultApprovalProfile = optionalEnum<ApprovalProfile>(
        raw,
        "defaultApprovalProfile",
        VALID_APPROVAL_PROFILES,
    );
    const defaultReasoningEffort = optionalEnum<ReasoningEffort>(
        raw,
        "defaultReasoningEffort",
        VALID_REASONING_EFFORTS,
    );

    let extraEnv: Record<string, string> | undefined;
    if (raw.extraEnv !== undefined) {
        if (!isRecord(raw.extraEnv)) {
            fail('Field "config.extraEnv" must be a string record.');
        }
        extraEnv = {};
        for (const [k, v] of Object.entries(raw.extraEnv)) {
            if (typeof v !== "string") {
                fail(`Field "config.extraEnv.${k}" must be a string.`);
            }
            extraEnv[k] = v;
        }
    }

    return {
        id,
        name,
        driver,
        enabled,
        ...(model !== undefined ? { model } : {}),
        ...(models !== undefined ? { models } : {}),
        ...(apiBaseUrl !== undefined ? { apiBaseUrl } : {}),
        ...(apiProtocol !== undefined ? { apiProtocol } : {}),
        ...(command !== undefined ? { command } : {}),
        ...(args !== undefined ? { args } : {}),
        ...(envKeys !== undefined ? { envKeys } : {}),
        ...(defaultExecutionMode !== undefined ? { defaultExecutionMode } : {}),
        ...(accountTag !== undefined ? { accountTag } : {}),
        ...(defaultApprovalProfile !== undefined ? { defaultApprovalProfile } : {}),
        ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
        ...(extraEnv !== undefined ? { extraEnv } : {}),
    };
}

function validateAttachments(
    raw: unknown,
): Extract<HarnessCommand, { type: "thread.send" }>["attachments"] {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw)) {
        fail('Field "attachments" must be an array.');
    }
    for (const item of raw) {
        if (!isRecord(item)) {
            fail("Each attachment must be an object.");
        }
        requireNonEmptyString(item, "name");
        optionalString(item, "id");
        optionalString(item, "mimeType");
        optionalString(item, "path");
        optionalString(item, "url");
        optionalString(item, "previewDataUrl");
        if (item.size !== undefined && (typeof item.size !== "number" || item.size < 0)) {
            fail('Attachment "size" must be a non-negative number.');
        }
    }
    return raw as Extract<HarnessCommand, { type: "thread.send" }>["attachments"];
}

function validateBotPersona(raw: unknown, allowNull: false): BotPersona | undefined;
function validateBotPersona(raw: unknown, allowNull: true): BotPersona | null | undefined;
function validateBotPersona(raw: unknown, allowNull: boolean): BotPersona | null | undefined {
    if (raw === undefined) return undefined;
    if (allowNull && raw === null) return null;
    if (!isRecord(raw)) {
        fail('Field "botPersona" must be an object.');
    }
    const name = optionalString(raw, "name");
    const description = optionalString(raw, "description");
    const systemPrompt = optionalString(raw, "systemPrompt");
    const enabled = optionalBoolean(raw, "enabled") ?? true;
    return {
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        enabled,
    };
}

export function validateEventMatcher(raw: unknown, field = "matcher"): EventMatcher {
    if (!isRecord(raw) || typeof raw.kind !== "string") {
        fail(`Field "${field}" must be an object with a string "kind".`);
    }
    switch (raw.kind) {
        case "task": {
            const taskId = requireNonEmptyString(raw, "taskId").trim();
            const instance = optionalString(raw, "instance");
            const on = optionalEnum<"exit" | "pattern">(raw, "on", VALID_TASK_MATCHER_ONS);
            const pattern = optionalString(raw, "pattern");
            if (on === "pattern" && (!pattern || pattern.length === 0)) {
                fail(`Field "${field}.pattern" is required when on="pattern".`);
            }
            return {
                kind: "task",
                taskId,
                ...(instance !== undefined ? { instance } : {}),
                ...(on !== undefined ? { on } : {}),
                ...(pattern !== undefined ? { pattern } : {}),
            };
        }
        case "agent": {
            const agent = optionalString(raw, "agent");
            const threadId = optionalString(raw, "threadId");
            const on = optionalEnum<
                "idle" | "completed" | "failed" | "message" | "approval_needed"
            >(raw, "on", VALID_AGENT_MATCHER_ONS);
            return {
                kind: "agent",
                ...(agent !== undefined ? { agent } : {}),
                ...(threadId !== undefined ? { threadId } : {}),
                ...(on !== undefined ? { on } : {}),
            };
        }
        case "timer": {
            const rawAfter = raw.afterMs;
            let afterMs: number | undefined;
            if (rawAfter !== undefined) {
                if (typeof rawAfter !== "number" || !Number.isFinite(rawAfter) || rawAfter < 0) {
                    fail(`Field "${field}.afterMs" must be a non-negative finite number.`);
                }
                afterMs = rawAfter;
            }
            const at = optionalNonEmptyString(raw, "at");
            const cron = optionalNonEmptyString(raw, "cron");
            if (afterMs === undefined && at === undefined && cron === undefined) {
                fail(`Timer matcher "${field}" requires at least one of afterMs, at, or cron.`);
            }
            return {
                kind: "timer",
                ...(afterMs !== undefined ? { afterMs } : {}),
                ...(at !== undefined ? { at } : {}),
                ...(cron !== undefined ? { cron } : {}),
            };
        }
        case "callback": {
            const callbackId = optionalString(raw, "callbackId")?.trim() ?? "";
            return {
                kind: "callback",
                callbackId,
            };
        }
        case "channel": {
            const channelId = optionalString(raw, "channelId");
            const bindingId = optionalString(raw, "bindingId");
            const from = optionalString(raw, "from");
            return {
                kind: "channel",
                ...(channelId !== undefined ? { channelId } : {}),
                ...(bindingId !== undefined ? { bindingId } : {}),
                ...(from !== undefined ? { from } : {}),
            };
        }
        case "board": {
            const topic = optionalString(raw, "topic");
            return {
                kind: "board",
                ...(topic !== undefined ? { topic } : {}),
            };
        }
        default:
            fail(`Unsupported EventMatcher kind "${String(raw.kind)}".`);
    }
}

function validateEventMatcherArray(raw: unknown, field = "matchers"): EventMatcher[] {
    if (!Array.isArray(raw) || raw.length === 0) {
        fail(`Field "${field}" must be a non-empty array of EventMatchers.`);
    }
    return raw.map((item, idx) => validateEventMatcher(item, `${field}[${idx}]`));
}

export function normalizeApprovalDecision(raw: unknown): ApprovalDecision {
    if (typeof raw !== "string" || !VALID_APPROVAL_DECISIONS.has(raw)) {
        fail(
            'Field "decision" must be one of: approve, approve_once, approve_session, approve_rule, approve_project_rule, deny.',
        );
    }
    return (raw === "approve_once" ? "approve" : raw) as ApprovalDecision;
}

export function validateHarnessCommand(raw: unknown): HarnessCommand {
    if (!isRecord(raw) || typeof raw.type !== "string" || raw.type.length === 0) {
        fail('Command must be an object with a non-empty string "type".');
    }

    switch (raw.type) {
        case "project.create": {
            const name = requireNonEmptyString(raw, "name");
            const target = validateTargetSpec(raw.target);
            const defaultDriverInstanceId = optionalString(raw, "defaultDriverInstanceId");
            const gitWorktreeDefault = optionalBoolean(raw, "gitWorktreeDefault");
            const instructions = optionalString(raw, "instructions");
            const defaultModel = optionalString(raw, "defaultModel");
            const defaultExecutionMode = optionalEnum<ExecutionMode>(
                raw,
                "defaultExecutionMode",
                VALID_EXECUTION_MODES,
            );
            const defaultApprovalProfile = optionalEnum<ApprovalProfile>(
                raw,
                "defaultApprovalProfile",
                VALID_APPROVAL_PROFILES,
            );
            const defaultReasoningEffort = optionalEnum<ReasoningEffort>(
                raw,
                "defaultReasoningEffort",
                VALID_REASONING_EFFORTS,
            );
            const allowedInstances = optionalStringArray(raw, "allowedInstances");
            const attachedEnvironments = validateAttachedEnvironments(
                raw.attachedEnvironments,
                "attachedEnvironments",
                false,
            ) as ProjectAttachedEnvironment[] | undefined;
            const worktreeBaseRef = optionalString(raw, "worktreeBaseRef");
            const approvalRules = validatePermissionRuleArray(
                raw.approvalRules,
                "approvalRules",
                false,
            ) as PermissionRule[] | undefined;
            const scripts = validateProjectScripts(raw.scripts, "scripts", false) as
                ProjectScriptRecord[] | undefined;

            return {
                type: "project.create",
                name,
                target,
                ...(defaultDriverInstanceId !== undefined ? { defaultDriverInstanceId } : {}),
                ...(gitWorktreeDefault !== undefined ? { gitWorktreeDefault } : {}),
                ...(instructions !== undefined ? { instructions } : {}),
                ...(defaultModel !== undefined ? { defaultModel } : {}),
                ...(defaultExecutionMode !== undefined ? { defaultExecutionMode } : {}),
                ...(defaultApprovalProfile !== undefined ? { defaultApprovalProfile } : {}),
                ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
                ...(allowedInstances !== undefined ? { allowedInstances } : {}),
                ...(attachedEnvironments !== undefined ? { attachedEnvironments } : {}),
                ...(worktreeBaseRef !== undefined ? { worktreeBaseRef } : {}),
                ...(approvalRules !== undefined ? { approvalRules } : {}),
                ...(scripts !== undefined ? { scripts } : {}),
            };
        }

        case "project.update": {
            const projectId = requireNonEmptyString(raw, "projectId");
            const name = optionalNonEmptyString(raw, "name");
            const target = raw.target !== undefined ? validateTargetSpec(raw.target) : undefined;
            const defaultDriverInstanceId = optionalNullableString(raw, "defaultDriverInstanceId");
            const gitWorktreeDefault = optionalBoolean(raw, "gitWorktreeDefault");
            const instructions = optionalNullableString(raw, "instructions");
            const defaultModel = optionalNullableString(raw, "defaultModel");
            const defaultExecutionMode = optionalNullableEnum<ExecutionMode>(
                raw,
                "defaultExecutionMode",
                VALID_EXECUTION_MODES,
            );
            const defaultApprovalProfile = optionalNullableEnum<ApprovalProfile>(
                raw,
                "defaultApprovalProfile",
                VALID_APPROVAL_PROFILES,
            );
            const defaultReasoningEffort = optionalNullableEnum<ReasoningEffort>(
                raw,
                "defaultReasoningEffort",
                VALID_REASONING_EFFORTS,
            );
            const allowedInstances = optionalNullableStringArray(raw, "allowedInstances");
            const attachedEnvironments = validateAttachedEnvironments(
                raw.attachedEnvironments,
                "attachedEnvironments",
                true,
            );
            const worktreeBaseRef = optionalNullableString(raw, "worktreeBaseRef");
            const approvalRules = validatePermissionRuleArray(
                raw.approvalRules,
                "approvalRules",
                true,
            );
            const scripts = validateProjectScripts(raw.scripts, "scripts", true);

            return {
                type: "project.update",
                projectId,
                ...(name !== undefined ? { name } : {}),
                ...(target !== undefined ? { target } : {}),
                ...(defaultDriverInstanceId !== undefined ? { defaultDriverInstanceId } : {}),
                ...(gitWorktreeDefault !== undefined ? { gitWorktreeDefault } : {}),
                ...(instructions !== undefined ? { instructions } : {}),
                ...(defaultModel !== undefined ? { defaultModel } : {}),
                ...(defaultExecutionMode !== undefined ? { defaultExecutionMode } : {}),
                ...(defaultApprovalProfile !== undefined ? { defaultApprovalProfile } : {}),
                ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
                ...(allowedInstances !== undefined ? { allowedInstances } : {}),
                ...(attachedEnvironments !== undefined ? { attachedEnvironments } : {}),
                ...(worktreeBaseRef !== undefined ? { worktreeBaseRef } : {}),
                ...(approvalRules !== undefined ? { approvalRules } : {}),
                ...(scripts !== undefined ? { scripts } : {}),
            };
        }

        case "project.delete":
            return {
                type: "project.delete",
                projectId: requireNonEmptyString(raw, "projectId"),
            };

        case "project.open_scratch": {
            const instance = optionalString(raw, "instance");
            return {
                type: "project.open_scratch",
                ...(instance !== undefined ? { instance } : {}),
            };
        }

        case "project.init_git": {
            const name = requireNonEmptyString(raw, "name");
            const instance = optionalString(raw, "instance");
            const parentDir = optionalString(raw, "parentDir");
            return {
                type: "project.init_git",
                name,
                ...(instance !== undefined ? { instance } : {}),
                ...(parentDir !== undefined ? { parentDir } : {}),
            };
        }

        case "project.clone_git": {
            const url = requireNonEmptyString(raw, "url");
            const instance = optionalString(raw, "instance");
            const parentDir = optionalString(raw, "parentDir");
            const name = optionalString(raw, "name");
            return {
                type: "project.clone_git",
                url,
                ...(instance !== undefined ? { instance } : {}),
                ...(parentDir !== undefined ? { parentDir } : {}),
                ...(name !== undefined ? { name } : {}),
            };
        }

        case "thread.create": {
            const projectId = requireNonEmptyString(raw, "projectId");
            const sid = optionalString(raw, "sid");
            const parentThreadId = optionalString(raw, "parentThreadId");
            const name = optionalString(raw, "name");
            const title = optionalString(raw, "title");
            const origin = optionalEnum<ThreadOrigin>(raw, "origin", VALID_THREAD_ORIGINS);
            const driverInstanceId = optionalString(raw, "driverInstanceId");
            const model = optionalString(raw, "model");
            const executionMode = optionalEnum<ExecutionMode>(
                raw,
                "executionMode",
                VALID_EXECUTION_MODES,
            );
            const reasoningEffort = optionalEnum<ReasoningEffort>(
                raw,
                "reasoningEffort",
                VALID_REASONING_EFFORTS,
            );
            const approvalProfile = optionalEnum<ApprovalProfile>(
                raw,
                "approvalProfile",
                VALID_APPROVAL_PROFILES,
            );
            const capabilityBoundary = validatePartialCapabilityBoundary(raw.capabilityBoundary);
            const target = raw.target !== undefined ? validateTargetSpec(raw.target) : undefined;
            const worktree = optionalBoolean(raw, "worktree");
            const isBot = optionalBoolean(raw, "isBot");
            const botPersona = validateBotPersona(raw.botPersona, false);

            return {
                type: "thread.create",
                projectId,
                ...(sid !== undefined ? { sid } : {}),
                ...(parentThreadId !== undefined ? { parentThreadId } : {}),
                ...(name !== undefined ? { name } : {}),
                ...(title !== undefined ? { title } : {}),
                ...(origin !== undefined ? { origin } : {}),
                ...(driverInstanceId !== undefined ? { driverInstanceId } : {}),
                ...(model !== undefined ? { model } : {}),
                ...(executionMode !== undefined ? { executionMode } : {}),
                ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
                ...(approvalProfile !== undefined ? { approvalProfile } : {}),
                ...(capabilityBoundary !== undefined ? { capabilityBoundary } : {}),
                ...(target !== undefined ? { target } : {}),
                ...(worktree !== undefined ? { worktree } : {}),
                ...(isBot !== undefined ? { isBot } : {}),
                ...(botPersona !== undefined ? { botPersona } : {}),
            };
        }

        case "thread.update": {
            const threadId = requireNonEmptyString(raw, "threadId");
            const title = optionalString(raw, "title");
            const pinned = optionalBoolean(raw, "pinned");
            const unread = optionalBoolean(raw, "unread");
            const archived = optionalBoolean(raw, "archived");
            const approvalProfile = optionalEnum<ApprovalProfile>(
                raw,
                "approvalProfile",
                VALID_APPROVAL_PROFILES,
            );
            const executionMode = optionalEnum<ExecutionMode>(
                raw,
                "executionMode",
                VALID_EXECUTION_MODES,
            );
            const reasoningEffort = optionalEnum<ReasoningEffort>(
                raw,
                "reasoningEffort",
                VALID_REASONING_EFFORTS,
            );
            const capabilityBoundary = validatePartialCapabilityBoundary(raw.capabilityBoundary);
            const propagateToChildren = optionalBoolean(raw, "propagateToChildren");
            const isBot = optionalBoolean(raw, "isBot");
            const botPersona = validateBotPersona(raw.botPersona, true);

            return {
                type: "thread.update",
                threadId,
                ...(title !== undefined ? { title } : {}),
                ...(pinned !== undefined ? { pinned } : {}),
                ...(unread !== undefined ? { unread } : {}),
                ...(archived !== undefined ? { archived } : {}),
                ...(approvalProfile !== undefined ? { approvalProfile } : {}),
                ...(executionMode !== undefined ? { executionMode } : {}),
                ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
                ...(capabilityBoundary !== undefined ? { capabilityBoundary } : {}),
                ...(propagateToChildren !== undefined ? { propagateToChildren } : {}),
                ...(isBot !== undefined ? { isBot } : {}),
                ...(botPersona !== undefined ? { botPersona } : {}),
            };
        }

        case "thread.delete":
            return {
                type: "thread.delete",
                threadId: requireNonEmptyString(raw, "threadId"),
            };

        case "thread.send": {
            const threadId = requireNonEmptyString(raw, "threadId");
            const message = requireString(raw, "message");
            const mode = optionalEnum<InteractMode>(raw, "mode", VALID_INTERACT_MODES);
            const executionMode = optionalEnum<ExecutionMode>(
                raw,
                "executionMode",
                VALID_EXECUTION_MODES,
            );
            const driverInstanceId = optionalString(raw, "driverInstanceId");
            const model = optionalString(raw, "model");
            const reasoningEffort = optionalEnum<ReasoningEffort>(
                raw,
                "reasoningEffort",
                VALID_REASONING_EFFORTS,
            );
            const approvalProfile = optionalEnum<ApprovalProfile>(
                raw,
                "approvalProfile",
                VALID_APPROVAL_PROFILES,
            );
            const attachments = validateAttachments(raw.attachments);
            const idempotencyKey = optionalString(raw, "idempotencyKey");

            return {
                type: "thread.send",
                threadId,
                message,
                ...(mode !== undefined ? { mode } : {}),
                ...(executionMode !== undefined ? { executionMode } : {}),
                ...(driverInstanceId !== undefined ? { driverInstanceId } : {}),
                ...(model !== undefined ? { model } : {}),
                ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
                ...(approvalProfile !== undefined ? { approvalProfile } : {}),
                ...(attachments !== undefined ? { attachments } : {}),
                ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
            };
        }

        case "thread.cancel_queued_turn":
            return {
                type: "thread.cancel_queued_turn",
                threadId: requireNonEmptyString(raw, "threadId"),
                turnId: requireNonEmptyString(raw, "turnId"),
            };

        case "thread.edit_queued_turn":
            return {
                type: "thread.edit_queued_turn",
                threadId: requireNonEmptyString(raw, "threadId"),
                turnId: requireNonEmptyString(raw, "turnId"),
                message: requireString(raw, "message"),
            };

        case "thread.compact":
            return {
                type: "thread.compact",
                threadId: requireNonEmptyString(raw, "threadId"),
            };

        case "thread.abort":
            return {
                type: "thread.abort",
                threadId: requireNonEmptyString(raw, "threadId"),
            };

        case "thread.terminate": {
            const threadId = requireNonEmptyString(raw, "threadId");
            const reason = optionalString(raw, "reason");
            return {
                type: "thread.terminate",
                threadId,
                ...(reason !== undefined ? { reason } : {}),
            };
        }

        case "thread.rollback":
            return {
                type: "thread.rollback",
                threadId: requireNonEmptyString(raw, "threadId"),
                turnId: requireNonEmptyString(raw, "turnId"),
            };

        case "thread.switch_driver": {
            const threadId = requireNonEmptyString(raw, "threadId");
            const driverInstanceId = requireNonEmptyString(raw, "driverInstanceId");
            const model = optionalString(raw, "model");
            return {
                type: "thread.switch_driver",
                threadId,
                driverInstanceId,
                ...(model !== undefined ? { model } : {}),
            };
        }

        case "thread.move_project":
            return {
                type: "thread.move_project",
                threadId: requireNonEmptyString(raw, "threadId"),
                projectId: requireNonEmptyString(raw, "projectId"),
            };

        case "thread.fork": {
            const threadId = requireNonEmptyString(raw, "threadId");
            const title = optionalString(raw, "title");
            return {
                type: "thread.fork",
                threadId,
                ...(title !== undefined ? { title } : {}),
            };
        }

        case "thread.clear":
            return {
                type: "thread.clear",
                threadId: requireNonEmptyString(raw, "threadId"),
            };

        case "vcs.switch_branch": {
            const threadId = requireNonEmptyString(raw, "threadId");
            const branch = requireNonEmptyString(raw, "branch");
            const create = optionalBoolean(raw, "create");
            const baseRef = optionalString(raw, "baseRef");
            return {
                type: "vcs.switch_branch",
                threadId,
                branch,
                ...(create !== undefined ? { create } : {}),
                ...(baseRef !== undefined ? { baseRef } : {}),
            };
        }

        case "approval.resolve": {
            const approvalId = requireNonEmptyString(raw, "approvalId");
            const decision = normalizeApprovalDecision(raw.decision);
            const reason = optionalString(raw, "reason");
            const rulePattern = optionalString(raw, "rulePattern");
            const ruleLabel = optionalString(raw, "ruleLabel");
            return {
                type: "approval.resolve",
                approvalId,
                decision,
                ...(reason !== undefined ? { reason } : {}),
                ...(rulePattern !== undefined ? { rulePattern } : {}),
                ...(ruleLabel !== undefined ? { ruleLabel } : {}),
            };
        }

        case "question.answer": {
            const questionId = requireNonEmptyString(raw, "questionId");
            const selectedOptionIds = optionalStringArray(raw, "selectedOptionIds");
            const answer = optionalString(raw, "answer");
            const cancelled = optionalBoolean(raw, "cancelled");
            return {
                type: "question.answer",
                questionId,
                ...(selectedOptionIds !== undefined ? { selectedOptionIds } : {}),
                ...(answer !== undefined ? { answer } : {}),
                ...(cancelled !== undefined ? { cancelled } : {}),
            };
        }

        case "memory.upsert": {
            const id = optionalNonEmptyString(raw, "id");
            const scope = requireEnum<MemoryScope>(raw, "scope", VALID_MEMORY_SCOPES);
            const projectId = optionalString(raw, "projectId");
            const threadId = optionalString(raw, "threadId");
            const key = requireNonEmptyString(raw, "key");
            const title = requireNonEmptyString(raw, "title");
            const content = requireString(raw, "content");
            const tags = optionalStringArray(raw, "tags");
            const sourceThreadPath = optionalString(raw, "sourceThreadPath");
            return {
                type: "memory.upsert",
                ...(id !== undefined ? { id } : {}),
                scope,
                ...(projectId !== undefined ? { projectId } : {}),
                ...(threadId !== undefined ? { threadId } : {}),
                key,
                title,
                content,
                ...(tags !== undefined ? { tags } : {}),
                ...(sourceThreadPath !== undefined ? { sourceThreadPath } : {}),
            };
        }

        case "memory.delete":
            return {
                type: "memory.delete",
                memoryId: requireNonEmptyString(raw, "memoryId"),
            };

        case "diff.refresh":
            return {
                type: "diff.refresh",
                threadId: requireNonEmptyString(raw, "threadId"),
            };

        case "diff.add_comment": {
            const threadId = requireNonEmptyString(raw, "threadId");
            const filePath = requireNonEmptyString(raw, "filePath");
            const line = requireInteger(raw, "line", 0);
            const body = requireNonEmptyString(raw, "body");
            const sendToAgent = optionalBoolean(raw, "sendToAgent");
            return {
                type: "diff.add_comment",
                threadId,
                filePath,
                line,
                body,
                ...(sendToAgent !== undefined ? { sendToAgent } : {}),
            };
        }

        case "diff.resolve_comment":
            return {
                type: "diff.resolve_comment",
                threadId: requireNonEmptyString(raw, "threadId"),
                commentId: requireNonEmptyString(raw, "commentId"),
                resolved: requireBoolean(raw, "resolved"),
            };

        case "diff.edit_comment":
            return {
                type: "diff.edit_comment",
                threadId: requireNonEmptyString(raw, "threadId"),
                commentId: requireNonEmptyString(raw, "commentId"),
                body: requireNonEmptyString(raw, "body"),
            };

        case "diff.delete_comment":
            return {
                type: "diff.delete_comment",
                threadId: requireNonEmptyString(raw, "threadId"),
                commentId: requireNonEmptyString(raw, "commentId"),
            };

        case "driver.upsert":
            return {
                type: "driver.upsert",
                config: validateDriverConfig(raw.config),
            };

        case "driver.delete":
            return {
                type: "driver.delete",
                driverInstanceId: requireNonEmptyString(raw, "driverInstanceId"),
            };

        case "driver.probe": {
            const driverInstanceId = optionalString(raw, "driverInstanceId");
            return {
                type: "driver.probe",
                ...(driverInstanceId !== undefined ? { driverInstanceId } : {}),
            };
        }

        case "driver.refresh_usage":
            return {
                type: "driver.refresh_usage",
                driverInstanceId: requireNonEmptyString(raw, "driverInstanceId"),
            };

        case "driver.refresh_models":
            return {
                type: "driver.refresh_models",
                driverInstanceId: requireNonEmptyString(raw, "driverInstanceId"),
            };

        case "favorites.toggle":
            return {
                type: "favorites.toggle",
                driverInstanceId: requireNonEmptyString(raw, "driverInstanceId"),
                model: requireNonEmptyString(raw, "model"),
            };

        case "permission.upsert_rule": {
            const parsed = validatePermissionRuleInput(raw.rule, false);
            return {
                type: "permission.upsert_rule",
                rule: {
                    ...(parsed.id !== undefined ? { id: parsed.id } : {}),
                    scope: parsed.scope,
                    ...(parsed.projectId !== undefined ? { projectId: parsed.projectId } : {}),
                    ...(parsed.threadId !== undefined ? { threadId: parsed.threadId } : {}),
                    toolName: parsed.toolName,
                    ...(parsed.pattern !== undefined ? { pattern: parsed.pattern } : {}),
                    action: parsed.action,
                    ...(parsed.label !== undefined ? { label: parsed.label } : {}),
                },
            };
        }

        case "permission.delete_rule": {
            const ruleId = requireNonEmptyString(raw, "ruleId");
            const projectId = optionalString(raw, "projectId");
            const threadId = optionalString(raw, "threadId");
            return {
                type: "permission.delete_rule",
                ruleId,
                ...(projectId !== undefined ? { projectId } : {}),
                ...(threadId !== undefined ? { threadId } : {}),
            };
        }

        case "schedule.upsert": {
            const id = optionalNonEmptyString(raw, "id");
            const projectId = requireNonEmptyString(raw, "projectId");
            const name = requireNonEmptyString(raw, "name");
            const cronExpr = requireNonEmptyString(raw, "cronExpr");
            const prompt = requireNonEmptyString(raw, "prompt");
            const driverInstanceId = optionalString(raw, "driverInstanceId");
            const reuseThreadId = optionalString(raw, "reuseThreadId");
            const enabled = requireBoolean(raw, "enabled");
            const maxSteps = optionalInteger(raw, "maxSteps", 1);
            return {
                type: "schedule.upsert",
                ...(id !== undefined ? { id } : {}),
                projectId,
                name,
                cronExpr,
                prompt,
                ...(driverInstanceId !== undefined ? { driverInstanceId } : {}),
                ...(reuseThreadId !== undefined ? { reuseThreadId } : {}),
                enabled,
                ...(maxSteps !== undefined ? { maxSteps } : {}),
            };
        }

        case "schedule.delete":
            return {
                type: "schedule.delete",
                scheduleId: requireNonEmptyString(raw, "scheduleId"),
            };

        case "schedule.trigger":
            return {
                type: "schedule.trigger",
                scheduleId: requireNonEmptyString(raw, "scheduleId"),
            };

        case "settings.update":
            return {
                type: "settings.update",
                patch: validateGlobalSettingsPatch(raw.patch),
            };

        case "settings.reset":
            return {
                type: "settings.reset",
            };

        case "bot.upsert":
            return {
                type: "bot.upsert",
                bot: validateBotUpsertInput(raw.bot),
            };

        case "bot.delete":
            return {
                type: "bot.delete",
                botId: requireNonEmptyString(raw, "botId"),
            };

        case "bot.set_enabled":
            return {
                type: "bot.set_enabled",
                botId: requireNonEmptyString(raw, "botId"),
                enabled: requireBoolean(raw, "enabled"),
            };

        case "bot.test":
            return {
                type: "bot.test",
                botId: requireNonEmptyString(raw, "botId"),
            };

        case "trigger.upsert": {
            const id = optionalNonEmptyString(raw, "id");
            const threadId = requireNonEmptyString(raw, "threadId");
            const label = requireNonEmptyString(raw, "label").trim();
            const enabled = optionalBoolean(raw, "enabled");
            const once = optionalBoolean(raw, "once");
            const match = optionalEnum<EventWaitMatchMode>(
                raw,
                "match",
                VALID_EVENT_WAIT_MATCH_MODES,
            );
            const matchers = validateEventMatcherArray(raw.matchers, "matchers");
            const deliveryMode = optionalEnum<InteractMode>(
                raw,
                "deliveryMode",
                VALID_INTERACT_MODES,
            );
            const contextMode = optionalEnum<TriggerContextMode>(
                raw,
                "contextMode",
                VALID_TRIGGER_CONTEXT_MODES,
            );
            const prompt = optionalString(raw, "prompt");
            const callbackId = optionalString(raw, "callbackId");
            const callbackSecret = optionalString(raw, "callbackSecret");
            return {
                type: "trigger.upsert",
                ...(id !== undefined ? { id } : {}),
                threadId,
                label,
                ...(enabled !== undefined ? { enabled } : {}),
                ...(once !== undefined ? { once } : {}),
                ...(match !== undefined ? { match } : {}),
                matchers,
                ...(deliveryMode !== undefined ? { deliveryMode } : {}),
                ...(contextMode !== undefined ? { contextMode } : {}),
                ...(prompt !== undefined ? { prompt } : {}),
                ...(callbackId !== undefined ? { callbackId } : {}),
                ...(callbackSecret !== undefined ? { callbackSecret } : {}),
            };
        }

        case "trigger.delete":
            return {
                type: "trigger.delete",
                triggerId: requireNonEmptyString(raw, "triggerId"),
            };

        case "trigger.set_enabled":
            return {
                type: "trigger.set_enabled",
                triggerId: requireNonEmptyString(raw, "triggerId"),
                enabled: requireBoolean(raw, "enabled"),
            };

        case "trigger.fire": {
            const triggerId = requireNonEmptyString(raw, "triggerId");
            const payload = raw.payload as JsonValue | undefined;
            return {
                type: "trigger.fire",
                triggerId,
                ...(payload !== undefined ? { payload } : {}),
            };
        }

        case "channel_binding.upsert": {
            const id = optionalNonEmptyString(raw, "id");
            const threadId = requireNonEmptyString(raw, "threadId");
            const channelId = requireNonEmptyString(raw, "channelId");
            const label = optionalString(raw, "label");
            const targetChatId = optionalString(raw, "targetChatId");
            const allowedChatIds = optionalStringArray(raw, "allowedChatIds");
            const inboundEnabled = optionalBoolean(raw, "inboundEnabled");
            const outboundEnabled = optionalBoolean(raw, "outboundEnabled");
            const replyMode = optionalEnum<ChannelReplyMode>(
                raw,
                "replyMode",
                VALID_CHANNEL_REPLY_MODES,
            );
            return {
                type: "channel_binding.upsert",
                ...(id !== undefined ? { id } : {}),
                threadId,
                channelId,
                ...(label !== undefined ? { label } : {}),
                ...(targetChatId !== undefined ? { targetChatId } : {}),
                ...(allowedChatIds !== undefined ? { allowedChatIds } : {}),
                ...(inboundEnabled !== undefined ? { inboundEnabled } : {}),
                ...(outboundEnabled !== undefined ? { outboundEnabled } : {}),
                ...(replyMode !== undefined ? { replyMode } : {}),
            };
        }

        case "channel_binding.delete":
            return {
                type: "channel_binding.delete",
                bindingId: requireNonEmptyString(raw, "bindingId"),
            };

        default:
            fail(`Unknown command type: ${raw.type}`);
    }
}
