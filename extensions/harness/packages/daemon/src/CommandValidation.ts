import type {
    ApprovalDecision,
    EventMatcher,
    HarnessCommand,
} from "@portable-devshell/harness-contracts";
import { compactObj, isRecord } from "@portable-devshell/harness-driver-core";

import { OrchestratorError } from "./Orchestrator.js";

const E_RAW: Record<string, string> = {
    approvalDecision: "approve approve_once approve_session approve_rule approve_project_rule deny",
    approvalProfile: "plan supervised workspace-auto full-auto",
    executionMode: "local-hybrid devshell-strict devshell-disabled",
    toolDiscovery: "progressive eager",
    sendShortcut: "enter mod-enter-multiline mod-enter",
    followUp: "steer queue",
    toolVisibility: "showAll hideSuccessful hideAll zen",
    notification: "off notifications sound notifications-and-sound",
    chatWidth: "comfortable wide full",
    diffLayout: "stacked split",
    timestamp: "locale 12-hour 24-hour",
    channelKind: "telegram feishu discord qq webhook custom",
    botEvent: "turn.completed approval.requested turn.failed",
    effort: "none low medium high xhigh max",
    memoryScope: "global project thread",
    driverKind: "native claude codex acp",
    apiProtocol: "openai-responses anthropic-messages openai-chat mock",
    interactMode: "followUp steer interrupt",
    threadOrigin: "user agent bot schedule",
    workspaceScope: "worktree-only project-root unrestricted",
    ruleScope: "session project",
    ruleAction: "allow deny",
    waitMatch: "any all",
    triggerCtx: "shared isolated",
    replyMode: "fallback explicit_only",
    taskOn: "exit pattern",
    agentOn: "idle completed failed message approval_needed",
    idleCompaction: "off before_cache_expiry on_return",
    submodules: "recursive top-level none",
};
const E: Record<string, ReadonlySet<string>> = Object.fromEntries(
    Object.entries(E_RAW).map(([k, v]) => [k, new Set(v.split(" "))]),
);
type Rec = Record<string, unknown>;
type FieldFn = (v: unknown, obj: Rec) => unknown;
function fail(message: string): never {
    throw new OrchestratorError("invalid_command", message);
}
const reqNE = (o: Rec, f: string): string =>
    typeof o[f] === "string" && o[f].trim().length > 0
        ? o[f]
        : fail(`Field "${f}" must be a non-empty string.`);
const reqStr = (o: Rec, f: string): string =>
    typeof o[f] === "string" ? o[f] : fail(`Field "${f}" must be a string.`);
const optStr = (o: Rec, f: string): string | undefined =>
    o[f] === undefined ? undefined : reqStr(o, f);
const reqBool = (o: Rec, f: string): boolean =>
    typeof o[f] === "boolean" ? o[f] : fail(`Field "${f}" must be a boolean.`);
const reqInt = (o: Rec, f: string, min = 0): number =>
    typeof o[f] === "number" && Number.isInteger(o[f]) && o[f] >= min
        ? o[f]
        : fail(`Field "${f}" must be an integer >= ${min}.`);
const reqEnum = (o: Rec, f: string, key: string): string => {
    const set = E[key]!;
    return typeof o[f] === "string" && set.has(o[f])
        ? o[f]
        : fail(`Field "${f}" must be one of: ${[...set].join(", ")}.`);
};
const optStrArr = (v: unknown, f: string): string[] | undefined => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
        fail(`Field "${f}" must be an array of strings.`);
    }
    return v as string[];
};
const optEnumArr = (v: unknown, f: string, key: string): string[] | undefined => {
    if (v === undefined) return undefined;
    const set = E[key]!;
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && set.has(x))) {
        fail(`Field "${f}" must be an array of: ${[...set].join(", ")}.`);
    }
    return v as string[];
};
const optStrMap = (v: unknown, label: string): Record<string, string> | undefined => {
    if (v === undefined) return undefined;
    if (!isRecord(v)) fail(`Field "${label}" must be a string record.`);
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v)) {
        if (typeof val !== "string") fail(`Field "${label}.${k}" must be a string.`);
        out[k] = val;
    }
    return out;
};
const optObjArr = (
    raw: unknown,
    field: string,
    allowNull: boolean,
    map: (item: Rec) => Rec,
): Rec[] | null | undefined => {
    if (raw === undefined) return undefined;
    if (allowNull && raw === null) return null;
    if (!Array.isArray(raw)) fail(`Field "${field}" must be an array.`);
    return raw.map((item) =>
        isRecord(item) ? map(item) : fail(`Each entry in "${field}" must be an object.`),
    );
};
function parseField(o: Rec, f: string, kind: string): unknown {
    const v = o[f];
    if (kind.startsWith("e")) {
        const [prefix, key] = kind.split(":") as [string, string];
        if (prefix === "e") return reqEnum(o, f, key);
        if (v === undefined) return undefined;
        if (prefix === "e?|" && v === null) return null;
        return reqEnum(o, f, key);
    }
    if (kind.startsWith("@")) return CUSTOM[kind.slice(1)]!(v, o);
    switch (kind) {
        case "ne":
            return reqNE(o, f);
        case "net":
            return reqNE(o, f).trim();
        case "ne?":
            return v === undefined ? undefined : reqNE(o, f);
        case "s":
            return reqStr(o, f);
        case "s?":
            return optStr(o, f);
        case "s?|":
            return v === undefined || v === null ? v : reqStr(o, f);
        case "b":
            return reqBool(o, f);
        case "b?":
            return v === undefined ? undefined : reqBool(o, f);
        case "i":
            return reqInt(o, f, 0);
        case "i?":
            return v === undefined ? undefined : reqInt(o, f, 0);
        case "i?|":
            return v === undefined || v === null ? v : reqInt(o, f, 0);
        case "sa?":
            return optStrArr(v, f);
        case "sa?|":
            return v === null ? null : optStrArr(v, f);
        case "sm?":
            return optStrMap(v, f);
        case "any?":
            return v;
        default:
            fail(`Internal validator error for field "${f}".`);
    }
}
function parseSpec(raw: unknown, field: string, specStr: string): Rec {
    if (!isRecord(raw)) fail(`Field "${field}" must be an object.`);
    const out: Rec = {};
    if (!specStr) return out;
    for (const token of specStr.split(/\s+/u)) {
        const idx = token.indexOf(":");
        const f = token.slice(0, idx);
        const val = parseField(raw, f, token.slice(idx + 1));
        if (val !== undefined) out[f] = val;
    }
    return out;
}
const valTarget = (raw: unknown, field = "target"): Rec => {
    const out = parseSpec(raw, field, "instance:s path:ne");
    const wt = (raw as Rec).worktree;
    if (wt !== undefined)
        out.worktree = parseSpec(wt, `${field}.worktree`, "branch:ne path:ne baseRef:s?");
    return out;
};
const RULE_STR =
    "scope:e:ruleScope toolName:ne action:e:ruleAction id:ne? projectId:s? threadId:s? pattern:s? label:s?";
const valRules =
    (allowNull: boolean): FieldFn =>
    (v) =>
        optObjArr(v, "approvalRules", allowNull, (item) =>
            parseSpec(item, "approvalRules[]", `${RULE_STR} id:ne createdAt:ne`),
        );
const valScripts =
    (allowNull: boolean): FieldFn =>
    (v) =>
        optObjArr(v, "scripts", allowNull, (item) =>
            parseSpec(
                item,
                "scripts[]",
                "id:ne name:ne command:ne description:s? runOnWorktreeCreate:b? runOnSettle:b? stopOnSettle:b? previewUrl:s?",
            ),
        );
const valAttachedEnvs =
    (allowNull: boolean): FieldFn =>
    (v) =>
        optObjArr(v, "attachedEnvironments", allowNull, (item) => {
            const p = parseSpec(
                item,
                "attachedEnvironments[]",
                "instance:net workspace:s? label:s?",
            );
            return compactObj({
                instance: p.instance as string,
                workspace:
                    typeof p.workspace === "string" ? p.workspace.trim() || undefined : undefined,
                label: typeof p.label === "string" ? p.label.trim() || undefined : undefined,
            });
        });
const valBotPersona =
    (allowNull: boolean): FieldFn =>
    (raw) => {
        if (raw === undefined) return undefined;
        if (allowNull && raw === null) return null;
        const p = parseSpec(raw, "botPersona", "enabled:b? name:s? description:s? systemPrompt:s?");
        return { enabled: (p.enabled as boolean | undefined) ?? true, ...p };
    };
const CUSTOM: Record<string, FieldFn> = {
    target: (v) => valTarget(v),
    "target?": (v) => (v === undefined ? undefined : valTarget(v)),
    envs: valAttachedEnvs(false),
    "envs|": valAttachedEnvs(true),
    rules: valRules(false),
    "rules|": valRules(true),
    scripts: valScripts(false),
    "scripts|": valScripts(true),
    persona: valBotPersona(false),
    "persona|": valBotPersona(true),
    decision: (v) => normalizeApprovalDecision(v),
    cap: (v) =>
        v === undefined
            ? undefined
            : parseSpec(
                  v,
                  "capabilityBoundary",
                  "executionMode:e?:executionMode allowedInstances:sa? workspaceScope:e?:workspaceScope canSpawn:b? allowedDrivers:@capDrivers maxDepth:i? maxAutoWakeups:i?",
              ),
    capDrivers: (v) => optEnumArr(v, "capabilityBoundary.allowedDrivers", "driverKind"),
    botEvents: (v) =>
        optEnumArr(v, "eventSubscriptions", "botEvent") ?? ["turn.completed", "approval.requested"],
    botCfg: (v) => optStrMap(v, "bot.config"),
    extraEnv: (v) => optStrMap(v, "config.extraEnv"),
    compactPct: (v) => {
        if (v === undefined) return undefined;
        if (typeof v !== "number" || !Number.isInteger(v) || v < 40 || v > 95) {
            fail('Field "autoCompactThresholdPct" must be an integer between 40 and 95.');
        }
        return v;
    },
    handoffCap: (v) => {
        if (v === undefined) return undefined;
        if (typeof v !== "number" || !Number.isInteger(v) || v < 1_024 || v > 64_000) {
            fail('Field "handoffTokenCap" must be an integer between 1024 and 64000.');
        }
        return v;
    },
    patch: (v) =>
        parseSpec(
            v,
            "patch",
            "defaultApprovalProfile:e?:approvalProfile defaultExecutionMode:e?:executionMode toolDiscoveryMode:e?:toolDiscovery strictKeepWebSearch:b? enableProgrammaticToolCalling:b? defaultWorktree:b? autoCompactThresholdPct:@compactPct idleCompactionMode:e?:idleCompaction idleCompactionMinTokens:i? backgroundCompactionEnabled:b? promptCacheRefreshOnRead:b? autoHandoffOnCacheExpiry:b? handoffMinTokens:i? handoffTokenCap:@handoffCap keepAwakeWhileRunning:b? autoTitleEnabled:b? suggestedNextPromptEnabled:b? titleInstructions:s? globalPrompt:s?| textGenDriverInstanceId:s? textGenModel:s? sendShortcut:e?:sendShortcut followUpBehavior:e?:followUp toolCallVisibility:e?:toolVisibility notificationMode:e?:notification notificationsOnlyWhenNeeded:b? confirmThreadDelete:b? confirmTerminalClose:b? chatWidth:e?:chatWidth diffLayout:e?:diffLayout diffIgnoreWhitespace:b? wordWrap:b? timestampFormat:e?:timestamp",
        ),
    bot: (v) =>
        parseSpec(
            v,
            "bot",
            "name:net kind:e:channelKind enabled:b eventSubscriptions:@botEvents id:ne? defaultProjectId:s? defaultDriverInstanceId:s? defaultApprovalProfile:e?:approvalProfile defaultExecutionMode:e?:executionMode outboundUrl:s? secretRef:s? allowedChatIds:sa? config:@botCfg",
        ),
    promptCfg: (v) => {
        if (v === undefined || v === null) return undefined;
        const p = parseSpec(v, "config.promptConfig", "basePrompt:s?| appendix:s?|");
        const out: Rec = {};
        if (typeof p.basePrompt === "string" && p.basePrompt.trim()) out.basePrompt = p.basePrompt;
        if (typeof p.appendix === "string" && p.appendix.trim()) out.appendix = p.appendix;
        const rawSections = (v as Rec).sections;
        if (rawSections !== undefined && rawSections !== null) {
            if (!isRecord(rawSections))
                fail('Field "config.promptConfig.sections" must be a boolean record.');
            const allowed = new Set([
                "globalPrompt",
                "projectInstructions",
                "workspaceFiles",
                "devshellContext",
                "memory",
                "skills",
            ]);
            const sections: Record<string, boolean> = {};
            for (const [k, val] of Object.entries(rawSections)) {
                if (!allowed.has(k)) fail(`Unknown field "config.promptConfig.sections.${k}".`);
                if (typeof val !== "boolean")
                    fail(`Field "config.promptConfig.sections.${k}" must be a boolean.`);
                sections[k] = val;
            }
            if (Object.keys(sections).length > 0) out.sections = sections;
        }
        return Object.keys(out).length > 0 ? out : undefined;
    },
    driverCfg: (v) =>
        parseSpec(
            v,
            "config",
            "id:ne name:ne driver:e:driverKind enabled:b model:s? models:sa? apiBaseUrl:s? apiProtocol:e?:apiProtocol command:s? args:sa? envKeys:sa? defaultExecutionMode:e?:executionMode accountTag:s? defaultApprovalProfile:e?:approvalProfile defaultReasoningEffort:e?:effort extraEnv:@extraEnv promptConfig:@promptCfg",
        ),
    rule: (v) => {
        if (isRecord(v) && v.createdAt !== undefined) optStr(v, "createdAt");
        return parseSpec(v, "rule", RULE_STR);
    },
    attachments: (raw) => {
        if (raw === undefined) return undefined;
        if (!Array.isArray(raw)) fail('Field "attachments" must be an array.');
        for (const item of raw) {
            if (!isRecord(item)) fail("Each attachment must be an object.");
            reqNE(item, "name");
            for (const f of ["id", "mimeType", "path", "url", "previewDataUrl"]) optStr(item, f);
            if (item.size !== undefined && (typeof item.size !== "number" || item.size < 0)) {
                fail('Attachment "size" must be a non-negative number.');
            }
        }
        return raw;
    },
    matchers: (v) => {
        if (!Array.isArray(v) || v.length === 0) {
            fail('Field "matchers" must be a non-empty array of EventMatchers.');
        }
        return v.map((m, i) => validateEventMatcher(m, `matchers[${i}]`));
    },
};
export function validateEventMatcher(raw: unknown, field = "matcher"): EventMatcher {
    if (!isRecord(raw) || typeof raw.kind !== "string") {
        fail(`Field "${field}" must be an object with a string "kind".`);
    }
    switch (raw.kind) {
        case "task": {
            const p = parseSpec(raw, field, "taskId:net instance:s? on:e?:taskOn pattern:s?");
            if (p.on === "pattern" && !p.pattern) {
                fail(`Field "${field}.pattern" is required when on="pattern".`);
            }
            return { kind: "task", ...p } as unknown as EventMatcher;
        }
        case "agent":
            return {
                kind: "agent",
                ...parseSpec(raw, field, "agent:s? threadId:s? on:e?:agentOn"),
            } as unknown as EventMatcher;
        case "timer": {
            const p = parseSpec(raw, field, "at:ne? cron:ne?");
            if (raw.afterMs !== undefined) {
                if (
                    typeof raw.afterMs !== "number" ||
                    !Number.isFinite(raw.afterMs) ||
                    raw.afterMs < 0
                ) {
                    fail(`Field "${field}.afterMs" must be a non-negative finite number.`);
                }
                p.afterMs = raw.afterMs;
            }
            if (p.afterMs === undefined && p.at === undefined && p.cron === undefined) {
                fail(`Timer matcher "${field}" requires at least one of afterMs, at, or cron.`);
            }
            return { kind: "timer", ...p } as unknown as EventMatcher;
        }
        case "callback":
            return { kind: "callback", callbackId: optStr(raw, "callbackId")?.trim() ?? "" };
        case "channel":
            return {
                kind: "channel",
                ...parseSpec(raw, field, "channelId:s? bindingId:s? from:s?"),
            } as unknown as EventMatcher;
        case "board":
            return {
                kind: "board",
                ...parseSpec(raw, field, "topic:s?"),
            } as unknown as EventMatcher;
        default:
            fail(`Unsupported EventMatcher kind "${String(raw.kind)}".`);
    }
}
export function normalizeApprovalDecision(raw: unknown): ApprovalDecision {
    if (typeof raw !== "string" || !E.approvalDecision!.has(raw)) {
        fail(
            'Field "decision" must be one of: approve, approve_once, approve_session, approve_rule, approve_project_rule, deny.',
        );
    }
    return (raw === "approve_once" ? "approve" : raw) as ApprovalDecision;
}
const CMD_SPECS = {
    "project.create":
        "name:ne target:@target defaultDriverInstanceId:s? gitWorktreeDefault:b? instructions:s? defaultModel:s? defaultExecutionMode:e?:executionMode defaultApprovalProfile:e?:approvalProfile defaultReasoningEffort:e?:effort allowedInstances:sa? attachedEnvironments:@envs worktreeBaseRef:s? worktreeSubmodules:e?:submodules worktreeSparsePatternsPath:s? worktreeRetentionLimit:i? textGenDriverInstanceId:s? textGenModel:s? approvalRules:@rules scripts:@scripts",
    "project.update":
        "projectId:ne name:ne? target:@target? defaultDriverInstanceId:s?| gitWorktreeDefault:b? instructions:s?| defaultModel:s?| defaultExecutionMode:e?|:executionMode defaultApprovalProfile:e?|:approvalProfile defaultReasoningEffort:e?|:effort allowedInstances:sa?| attachedEnvironments:@envs| worktreeBaseRef:s?| worktreeSubmodules:e?|:submodules worktreeSparsePatternsPath:s?| worktreeRetentionLimit:i?| textGenDriverInstanceId:s?| textGenModel:s?| approvalRules:@rules| scripts:@scripts|",
    "project.delete": "projectId:ne",
    "project.open_scratch": "instance:s?",
    "project.init_git": "name:ne instance:s? parentDir:s?",
    "project.clone_git": "url:ne instance:s? parentDir:s? name:s?",
    "thread.create":
        "projectId:ne sid:s? parentThreadId:s? name:s? title:s? origin:e?:threadOrigin driverInstanceId:s? model:s? executionMode:e?:executionMode reasoningEffort:e?:effort approvalProfile:e?:approvalProfile capabilityBoundary:@cap target:@target? worktree:b? groupId:s? groupName:s? isSideChat:b? isBot:b? botPersona:@persona",
    "thread.update":
        "threadId:ne title:s? pinned:b? unread:b? archived:b? settled:b? snoozedUntil:s?| groupId:s?| groupName:s?| usageLimitAutoResume:b? approvalProfile:e?:approvalProfile executionMode:e?:executionMode reasoningEffort:e?:effort capabilityBoundary:@cap propagateToChildren:b? isBot:b? botPersona:@persona|",
    "thread.delete": "threadId:ne",
    "thread.send":
        "threadId:ne message:s mode:e?:interactMode executionMode:e?:executionMode driverInstanceId:s? model:s? reasoningEffort:e?:effort approvalProfile:e?:approvalProfile attachments:@attachments idempotencyKey:s?",
    "thread.cancel_queued_turn": "threadId:ne turnId:ne",
    "thread.edit_queued_turn": "threadId:ne turnId:ne message:s",
    "thread.compact": "threadId:ne",
    "thread.abort": "threadId:ne",
    "thread.terminate": "threadId:ne reason:s?",
    "thread.rollback": "threadId:ne turnId:ne restoreFiles:b?",
    "thread.edit_and_resend":
        "threadId:ne turnId:ne message:s restoreFiles:b? attachments:@attachments",
    "thread.switch_driver": "threadId:ne driverInstanceId:ne model:s?",
    "thread.handoff": "threadId:ne targetDriverInstanceId:s? targetModel:s? cancel:b?",
    "thread.move_project": "threadId:ne projectId:ne",
    "thread.fork":
        "threadId:ne title:s? fromTurnId:s? sideChat:b? worktree:b? driverInstanceId:s? model:s? groupId:s? groupName:s?",
    "thread.settle": "threadId:ne unsettle:b?",
    "thread.regenerate_title": "threadId:ne",
    "thread.clear": "threadId:ne",
    "vcs.switch_branch": "threadId:ne branch:ne create:b? baseRef:s?",
    "approval.resolve": "approvalId:ne decision:@decision reason:s? rulePattern:s? ruleLabel:s?",
    "question.answer":
        "questionId:ne selectedOptionIds:sa? answer:s? attachments:@attachments cancelled:b?",
    "memory.upsert":
        "scope:e:memoryScope key:ne title:ne content:s id:ne? projectId:s? threadId:s? tags:sa? sourceThreadPath:s?",
    "memory.delete": "memoryId:ne",
    "diff.refresh": "threadId:ne",
    "diff.add_comment": "threadId:ne filePath:ne line:i body:ne sendToAgent:b?",
    "diff.resolve_comment": "threadId:ne commentId:ne resolved:b",
    "diff.edit_comment": "threadId:ne commentId:ne body:ne",
    "diff.delete_comment": "threadId:ne commentId:ne",
    "driver.upsert": "config:@driverCfg",
    "driver.delete": "driverInstanceId:ne",
    "driver.probe": "driverInstanceId:s?",
    "driver.refresh_usage": "driverInstanceId:ne",
    "driver.refresh_models": "driverInstanceId:ne",
    "favorites.toggle": "driverInstanceId:ne model:ne",
    "permission.upsert_rule": "rule:@rule",
    "permission.delete_rule": "ruleId:ne projectId:s? threadId:s?",
    "settings.update": "patch:@patch",
    "settings.reset": "",
    "bot.upsert": "bot:@bot",
    "bot.delete": "botId:ne",
    "bot.set_enabled": "botId:ne enabled:b",
    "bot.test": "botId:ne",
    "trigger.upsert":
        "threadId:ne label:net matchers:@matchers id:ne? enabled:b? once:b? match:e?:waitMatch deliveryMode:e?:interactMode contextMode:e?:triggerCtx prompt:s? callbackId:s? callbackSecret:s?",
    "trigger.delete": "triggerId:ne",
    "trigger.set_enabled": "triggerId:ne enabled:b",
    "trigger.fire": "triggerId:ne payload:any?",
    "channel_binding.upsert":
        "threadId:ne channelId:ne id:ne? label:s? targetChatId:s? allowedChatIds:sa? inboundEnabled:b? outboundEnabled:b? replyMode:e?:replyMode",
    "channel_binding.delete": "bindingId:ne",
} as const satisfies Record<HarnessCommand["type"], string>;
export function validateHarnessCommand(raw: unknown): HarnessCommand {
    if (!isRecord(raw) || typeof raw.type !== "string" || raw.type.length === 0) {
        fail('Command must be an object with a non-empty string "type".');
    }
    const spec = (CMD_SPECS as Record<string, string | undefined>)[raw.type];
    if (spec === undefined) fail(`Unknown command type: ${raw.type}`);
    return { type: raw.type, ...parseSpec(raw, "command", spec) } as unknown as HarnessCommand;
}
