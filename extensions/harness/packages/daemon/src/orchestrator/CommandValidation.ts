import type {
    ApprovalDecision,
    EventMatcher,
    HarnessCommand,
} from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";
import { z } from "zod";
import { OrchestratorError } from "./Queues.js";

function fail(message: string): never {
    throw new OrchestratorError("invalid_command", message);
}
const ne = z
    .string({ error: "must be a non-empty string." })
    .refine((s) => s.trim().length > 0, "must be a non-empty string.");
const net = ne.transform((s) => s.trim());
const str = z.string({ error: "must be a string." });
const bool = z.boolean({ error: "must be a boolean." });
const int0 = z.int({ error: "must be an integer >= 0." }).min(0, "must be an integer >= 0.");
const strArr = z.array(z.string({ error: "must be an array of strings." }), {
    error: "must be an array of strings.",
});
const strMap = z.record(z.string(), z.string({ error: "must be a string." }), {
    error: "must be a string record.",
});
const optNull = <T extends z.ZodType>(s: T) => s.nullable().optional();
const opt = <T extends z.ZodRawShape>(shape: T) => z.object(shape).partial();

const approvalProfileE = z.enum(["plan", "supervised", "workspace-auto", "full-auto"]);
const executionModeE = z.enum(["local-hybrid", "devshell-strict", "devshell-disabled"]);
const effortE = z.enum(["none", "low", "medium", "high", "xhigh", "max"]);
const interactModeE = z.enum(["followUp", "steer", "interrupt"]);
const driverKindE = z.enum(["native", "claude", "codex", "acp"]);
const apiProtocolE = z.enum([
    "openai-responses",
    "anthropic-messages",
    "openai-chat",
    "google-gemini",
    "mock",
]);
const submodulesE = z.enum(["recursive", "top-level", "none"]);

const approvalDecisionSchema = z
    .enum(
        [
            "approve",
            "approve_once",
            "approve_session",
            "approve_rule",
            "approve_project_rule",
            "deny",
        ],
        {
            error: 'Field "decision" must be one of: approve, approve_once, approve_session, approve_rule, approve_project_rule, deny.',
        },
    )
    .transform((v): ApprovalDecision => (v === "approve_once" ? "approve" : v));

const targetSchema = z.object({
    instance: str,
    path: ne,
    worktree: z.object({ branch: ne, path: ne, baseRef: str.optional() }).optional(),
});
const ruleBase = {
    scope: z.enum(["session", "project"]),
    toolName: ne,
    action: z.enum(["allow", "deny"]),
    ...opt({ id: ne, projectId: str, threadId: str, pattern: str, label: str }).shape,
};
const storedRuleSchema = z.object({ ...ruleBase, id: ne, createdAt: ne });
const scriptSchema = z.object({
    id: ne,
    name: ne,
    command: ne,
    ...opt({
        description: str,
        runOnWorktreeCreate: bool,
        runOnSettle: bool,
        stopOnSettle: bool,
        previewUrl: str,
    }).shape,
});
const attachedEnvSchema = z
    .object({ instance: net, workspace: str.optional(), label: str.optional() })
    .transform((p) =>
        compactObj({
            instance: p.instance,
            workspace: p.workspace?.trim() || undefined,
            label: p.label?.trim() || undefined,
        }),
    );
const botPersonaSchema = opt({
    enabled: bool,
    name: str,
    description: str,
    systemPrompt: str,
}).transform((p) => ({
    enabled: p.enabled ?? true,
    ...p,
}));
const capBoundarySchema = opt({
    executionMode: executionModeE,
    allowedInstances: strArr,
    workspaceScope: z.enum(["worktree-only", "project-root", "unrestricted"]),
    canSpawn: bool,
    allowedDrivers: z.array(driverKindE),
    maxDepth: int0,
    maxAutoWakeups: int0,
});
const attachmentSchema = z.looseObject({
    name: ne,
    ...opt({
        id: str,
        mimeType: str,
        path: str,
        url: str,
        previewDataUrl: str,
        size: z.number().min(0, 'Attachment "size" must be a non-negative number.'),
    }).shape,
});
const promptConfigSchema = z
    .object({
        basePrompt: optNull(str),
        appendix: optNull(str),
        sections: optNull(
            z
                .strictObject({
                    globalPrompt: bool,
                    projectInstructions: bool,
                    workspaceFiles: bool,
                    devshellContext: bool,
                    memory: bool,
                    skills: bool,
                })
                .partial(),
        ),
    })
    .nullable()
    .optional()
    .transform((v) => {
        if (!v) return undefined;
        const sections = v.sections ? compactObj(v.sections) : undefined;
        const out = compactObj({
            basePrompt:
                typeof v.basePrompt === "string" && v.basePrompt.trim() ? v.basePrompt : undefined,
            appendix: typeof v.appendix === "string" && v.appendix.trim() ? v.appendix : undefined,
            sections: sections && Object.keys(sections).length > 0 ? sections : undefined,
        });
        return Object.keys(out).length > 0 ? out : undefined;
    });

const eventMatcherSchema = z.discriminatedUnion("kind", [
    z
        .object({
            kind: z.literal("task"),
            taskId: net,
            ...opt({ instance: str, on: z.enum(["exit", "pattern"]), pattern: str }).shape,
        })
        .superRefine((v, ctx) => {
            if (v.on === "pattern" && !v.pattern)
                ctx.addIssue({
                    code: "custom",
                    path: ["pattern"],
                    message: 'is required when on="pattern".',
                });
        }),
    z.object({
        kind: z.literal("agent"),
        ...opt({
            agent: str,
            threadId: str,
            on: z.enum(["idle", "completed", "failed", "message", "approval_needed"]),
        }).shape,
    }),
    z
        .object({
            kind: z.literal("timer"),
            ...opt({ afterMs: z.number().finite().min(0), at: ne, cron: ne }).shape,
        })
        .superRefine((v, ctx) => {
            if (v.afterMs === undefined && v.at === undefined && v.cron === undefined)
                ctx.addIssue({
                    code: "custom",
                    message: "Timer matcher requires at least one of afterMs, at, or cron.",
                });
        }),
    z.object({
        kind: z.literal("callback"),
        callbackId: str.optional().transform((v) => v?.trim() ?? ""),
    }),
    z.object({
        kind: z.literal("channel"),
        ...opt({ channelId: str, bindingId: str, from: str }).shape,
    }),
    z.object({ kind: z.literal("board"), topic: str.optional() }),
]);

const projectFields = {
    defaultDriverInstanceId: str,
    instructions: str,
    defaultModel: str,
    defaultExecutionMode: executionModeE,
    defaultApprovalProfile: approvalProfileE,
    defaultReasoningEffort: effortE,
    allowedInstances: strArr,
    attachedEnvironments: z.array(attachedEnvSchema),
    worktreeBaseRef: str,
    worktreeSubmodules: submodulesE,
    worktreeSparsePatternsPath: str,
    worktreeRetentionLimit: int0,
    textGenDriverInstanceId: str,
    textGenModel: str,
    approvalRules: z.array(storedRuleSchema),
    scripts: z.array(scriptSchema),
} as const;
const projectOpt = Object.fromEntries(
    Object.entries(projectFields).map(([k, s]) => [k, s.optional()]),
);
const projectNull = Object.fromEntries(
    Object.entries(projectFields).map(([k, s]) => [k, optNull(s)]),
);

const thObj = z.object({ threadId: ne });
const drvIdObj = z.object({ driverInstanceId: ne });
const botIdObj = z.object({ botId: ne });
const trIdObj = z.object({ triggerId: ne });

const settingsPatchSchema = opt({
    defaultApprovalProfile: approvalProfileE,
    defaultExecutionMode: executionModeE,
    toolDiscoveryMode: z.enum(["progressive", "eager"]),
    strictKeepWebSearch: bool,
    enableProgrammaticToolCalling: bool,
    defaultWorktree: bool,
    autoCompactThresholdPct: z.int().min(40).max(95),
    idleCompactionMode: z.enum(["off", "before_cache_expiry", "on_return"]),
    idleCompactionMinTokens: int0,
    backgroundCompactionEnabled: bool,
    promptCacheRefreshOnRead: bool,
    autoHandoffOnCacheExpiry: bool,
    handoffMinTokens: int0,
    handoffTokenCap: z.int().min(1_024).max(64_000),
    keepAwakeWhileRunning: bool,
    autoTitleEnabled: bool,
    suggestedNextPromptEnabled: bool,
    titleInstructions: str,
    globalPrompt: str.nullable(),
    textGenDriverInstanceId: str,
    textGenModel: str,
    sendShortcut: z.enum(["enter", "mod-enter-multiline", "mod-enter"]),
    followUpBehavior: z.enum(["steer", "queue"]),
    toolCallVisibility: z.enum(["showAll", "hideSuccessful", "hideAll", "zen"]),
    notificationMode: z.enum(["off", "notifications", "sound", "notifications-and-sound"]),
    notificationsOnlyWhenNeeded: bool,
    confirmThreadDelete: bool,
    confirmTerminalClose: bool,
    chatWidth: z.enum(["comfortable", "wide", "full"]),
    diffLayout: z.enum(["stacked", "split"]),
    diffIgnoreWhitespace: bool,
    wordWrap: bool,
    timestampFormat: z.enum(["locale", "12-hour", "24-hour"]),
});

const driverConfigSchema = z.object({
    id: ne,
    name: ne,
    driver: driverKindE,
    enabled: bool,
    promptConfig: promptConfigSchema,
    ...opt({
        model: str,
        models: strArr,
        apiBaseUrl: str,
        apiProtocol: apiProtocolE,
        command: str,
        args: strArr,
        envKeys: strArr,
        defaultExecutionMode: executionModeE,
        accountTag: str,
        defaultApprovalProfile: approvalProfileE,
        defaultReasoningEffort: effortE,
        extraEnv: strMap,
    }).shape,
});

const botUpsertSchema = z.object({
    name: net,
    kind: z.enum(["telegram", "feishu", "discord", "qq", "webhook", "custom"]),
    enabled: bool,
    eventSubscriptions: z
        .array(z.enum(["turn.completed", "approval.requested", "turn.failed"]))
        .optional()
        .transform((v) => v ?? ["turn.completed", "approval.requested"]),
    ...opt({
        id: ne,
        defaultProjectId: str,
        defaultDriverInstanceId: str,
        defaultApprovalProfile: approvalProfileE,
        defaultExecutionMode: executionModeE,
        outboundUrl: str,
        secretRef: str,
        allowedChatIds: strArr,
        config: strMap,
    }).shape,
});

const CMD_SCHEMAS = {
    "project.create": z.object({
        name: ne,
        target: targetSchema,
        gitWorktreeDefault: bool.optional(),
        ...projectOpt,
    }),
    "project.update": z.object({
        projectId: ne,
        ...opt({ name: ne, target: targetSchema, gitWorktreeDefault: bool }).shape,
        ...projectNull,
    }),
    "project.delete": z.object({ projectId: ne }),
    "project.open_scratch": opt({ instance: str }),
    "project.init_git": z.object({ name: ne, ...opt({ instance: str, parentDir: str }).shape }),
    "project.clone_git": z.object({
        url: ne,
        ...opt({ instance: str, parentDir: str, name: str }).shape,
    }),
    "thread.create": z.object({
        projectId: ne,
        ...opt({
            sid: str,
            parentThreadId: str,
            name: str,
            title: str,
            origin: z.enum(["user", "agent", "bot", "schedule"]),
            driverInstanceId: str,
            model: str,
            executionMode: executionModeE,
            reasoningEffort: effortE,
            approvalProfile: approvalProfileE,
            capabilityBoundary: capBoundarySchema,
            target: targetSchema,
            worktree: bool,
            groupId: str,
            groupName: str,
            isSideChat: bool,
            isBot: bool,
            botPersona: botPersonaSchema,
        }).shape,
    }),
    "thread.update": thObj.extend(
        opt({
            title: str,
            pinned: bool,
            unread: bool,
            archived: bool,
            settled: bool,
            snoozedUntil: str.nullable(),
            groupId: str.nullable(),
            groupName: str.nullable(),
            usageLimitAutoResume: bool,
            approvalProfile: approvalProfileE,
            executionMode: executionModeE,
            reasoningEffort: effortE,
            capabilityBoundary: capBoundarySchema,
            propagateToChildren: bool,
            isBot: bool,
            botPersona: botPersonaSchema.nullable(),
        }).shape,
    ),
    "thread.delete": thObj,
    "thread.send": thObj.extend({
        message: str,
        ...opt({
            mode: interactModeE,
            executionMode: executionModeE,
            driverInstanceId: str,
            model: str,
            reasoningEffort: effortE,
            approvalProfile: approvalProfileE,
            attachments: z.array(attachmentSchema),
            idempotencyKey: str,
        }).shape,
    }),
    "thread.cancel_queued_turn": thObj.extend({ turnId: ne }),
    "thread.edit_queued_turn": thObj.extend({ turnId: ne, message: str }),
    "thread.compact": thObj,
    "thread.abort": thObj,
    "thread.terminate": thObj.extend({ reason: str.optional() }),
    "thread.rollback": thObj.extend({ turnId: ne, restoreFiles: bool.optional() }),
    "thread.edit_and_resend": thObj.extend({
        turnId: ne,
        message: str,
        ...opt({ restoreFiles: bool, attachments: z.array(attachmentSchema) }).shape,
    }),
    "thread.switch_driver": thObj.extend({ driverInstanceId: ne, model: str.optional() }),
    "thread.handoff": thObj.extend(
        opt({ targetDriverInstanceId: str, targetModel: str, cancel: bool }).shape,
    ),
    "thread.move_project": thObj.extend({ projectId: ne }),
    "thread.fork": thObj.extend(
        opt({
            title: str,
            fromTurnId: str,
            sideChat: bool,
            worktree: bool,
            driverInstanceId: str,
            model: str,
            groupId: str,
            groupName: str,
        }).shape,
    ),
    "thread.settle": thObj.extend({ unsettle: bool.optional() }),
    "thread.regenerate_title": thObj,
    "thread.clear": thObj,
    "vcs.switch_branch": thObj.extend({ branch: ne, ...opt({ create: bool, baseRef: str }).shape }),
    "approval.resolve": z.object({
        approvalId: ne,
        decision: approvalDecisionSchema,
        ...opt({ reason: str, rulePattern: str, ruleLabel: str }).shape,
    }),
    "question.answer": z.object({
        questionId: ne,
        ...opt({
            selectedOptionIds: strArr,
            answer: str,
            attachments: z.array(attachmentSchema),
            cancelled: bool,
        }).shape,
    }),
    "memory.upsert": z.object({
        scope: z.enum(["global", "project", "thread"]),
        key: ne,
        title: ne,
        content: str,
        ...opt({ id: ne, projectId: str, threadId: str, tags: strArr, sourceThreadPath: str })
            .shape,
    }),
    "memory.delete": z.object({ memoryId: ne }),
    "diff.refresh": thObj,
    "diff.add_comment": thObj.extend({
        filePath: ne,
        line: int0,
        body: ne,
        sendToAgent: bool.optional(),
    }),
    "diff.resolve_comment": thObj.extend({ commentId: ne, resolved: bool }),
    "diff.edit_comment": thObj.extend({ commentId: ne, body: ne }),
    "diff.delete_comment": thObj.extend({ commentId: ne }),
    "driver.upsert": z.object({ config: driverConfigSchema }),
    "driver.delete": drvIdObj,
    "driver.probe": opt({ driverInstanceId: str }),
    "driver.refresh_usage": drvIdObj,
    "driver.refresh_models": drvIdObj,
    "favorites.toggle": drvIdObj.extend({ model: ne }),
    "permission.upsert_rule": z.object({
        rule: z.object({ ...ruleBase, createdAt: str.optional() }),
    }),
    "permission.delete_rule": z.object({
        ruleId: ne,
        ...opt({ projectId: str, threadId: str }).shape,
    }),
    "settings.update": z.object({ patch: settingsPatchSchema }),
    "settings.reset": z.object({}),
    "bot.upsert": z.object({ bot: botUpsertSchema }),
    "bot.delete": botIdObj,
    "bot.set_enabled": botIdObj.extend({ enabled: bool }),
    "bot.test": botIdObj,
    "trigger.upsert": thObj.extend({
        label: net,
        matchers: z.array(eventMatcherSchema).min(1, 'Field "matchers" must be a non-empty array.'),
        ...opt({
            id: ne,
            enabled: bool,
            once: bool,
            match: z.enum(["any", "all"]),
            deliveryMode: interactModeE,
            contextMode: z.enum(["shared", "isolated"]),
            prompt: str,
            callbackId: str,
            callbackSecret: str,
        }).shape,
    }),
    "trigger.delete": trIdObj,
    "trigger.set_enabled": trIdObj.extend({ enabled: bool }),
    "trigger.fire": trIdObj.extend({ payload: z.unknown().optional() }),
    "channel_binding.upsert": thObj.extend({
        channelId: ne,
        ...opt({
            id: ne,
            label: str,
            targetChatId: str,
            allowedChatIds: strArr,
            inboundEnabled: bool,
            outboundEnabled: bool,
            replyMode: z.enum(["fallback", "explicit_only"]),
        }).shape,
    }),
    "channel_binding.delete": z.object({ bindingId: ne }),
} as const satisfies Record<HarnessCommand["type"], z.ZodType>;

function stripUndefined(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stripUndefined);
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
                .filter(([, v]) => v !== undefined)
                .map(([k, v]) => [k, stripUndefined(v)]),
        );
    }
    return value;
}
function formatIssue(error: z.ZodError, prefix?: string): string {
    const issue = error.issues[0];
    if (!issue) return "Invalid command payload.";
    const path = [...(prefix ? [prefix] : []), ...issue.path.map(String)].join(".");
    return path ? `Field "${path}" ${issue.message}` : issue.message;
}
export function validateEventMatcher(raw: unknown, field = "matcher"): EventMatcher {
    const r = eventMatcherSchema.safeParse(raw);
    if (!r.success) fail(formatIssue(r.error, field));
    return stripUndefined(r.data) as EventMatcher;
}
export function normalizeApprovalDecision(raw: unknown): ApprovalDecision {
    const r = approvalDecisionSchema.safeParse(raw);
    if (!r.success) fail(formatIssue(r.error));
    return r.data;
}
export function validateHarnessCommand(raw: unknown): HarnessCommand {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        fail('Command must be an object with a non-empty string "type".');
    const type = (raw as Record<string, unknown>).type;
    if (typeof type !== "string" || !type)
        fail('Command must be an object with a non-empty string "type".');
    const schema = (CMD_SCHEMAS as Record<string, z.ZodType | undefined>)[type];
    if (!schema) fail(`Unknown command type: ${type}`);
    const r = schema.safeParse(raw);
    if (!r.success) fail(formatIssue(r.error));
    return {
        type,
        ...(stripUndefined(r.data) as Record<string, unknown>),
    } as unknown as HarnessCommand;
}
