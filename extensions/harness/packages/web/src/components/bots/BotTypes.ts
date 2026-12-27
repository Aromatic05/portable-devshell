import type * as C from "@portable-devshell/harness-contracts";
import { resolveBaseUrlFromHref } from "../../lib/endpoint.js";
import { t } from "../../lib/i18n.js";
import type { BadgeVariant } from "../ui/Badge.js";
import type { PopoverMenuOption } from "../ui/PopoverMenu.js";
import { APPROVAL_OPTS, EXEC_OPTS, mkOpts } from "../ui/Primitives.js";

export interface CreateBotSessionInput {
    readonly projectId: string;
    readonly name: string;
    readonly description?: string;
    readonly systemPrompt?: string;
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly approvalProfile?: C.ApprovalProfile;
    readonly executionMode?: C.ExecutionMode;
}
export interface UpsertTriggerInput {
    readonly id?: string;
    readonly threadId: string;
    readonly label: string;
    readonly enabled?: boolean;
    readonly once?: boolean;
    readonly match?: C.EventWaitMatchMode;
    readonly matchers: readonly C.EventMatcher[];
    readonly deliveryMode?: C.InteractMode;
    readonly contextMode?: C.TriggerContextMode;
    readonly prompt?: string;
    readonly callbackId?: string;
    readonly callbackSecret?: string;
}
export interface UpsertChannelBindingInput {
    readonly id?: string;
    readonly threadId: string;
    readonly channelId: string;
    readonly label?: string;
    readonly targetChatId?: string;
    readonly allowedChatIds?: readonly string[];
    readonly inboundEnabled?: boolean;
    readonly outboundEnabled?: boolean;
    readonly replyMode?: C.ChannelReplyMode;
}
export interface BotsViewProps {
    bots: readonly C.BotStatusEntry[];
    botAdapters: readonly C.BotAdapterDescriptor[];
    projects: readonly C.ProjectRecord[];
    drivers: readonly C.DriverStatusEntry[];
    botThreads: readonly C.ThreadRecord[];
    allThreads?: readonly C.ThreadRecord[];
    triggers?: readonly C.TriggerRecord[];
    channelBindings?: readonly C.SessionChannelBinding[];
    initialTab?: "sessions" | "channels";
    initialSelectedSessionId?: string;
    onCreateBotSession?: (input: CreateBotSessionInput) => Promise<string | undefined>;
    onUpdateThreadBot?: (
        threadId: string,
        patch: { title?: string; isBot?: boolean; botPersona?: C.BotPersona | null },
    ) => Promise<void>;
    onUpsertTrigger?: (input: UpsertTriggerInput) => Promise<void>;
    onDeleteTrigger?: (triggerId: string) => Promise<void>;
    onSetTriggerEnabled?: (triggerId: string, enabled: boolean) => Promise<void>;
    onFireTrigger?: (triggerId: string) => Promise<void>;
    onUpsertChannelBinding?: (input: UpsertChannelBindingInput) => Promise<void>;
    onDeleteChannelBinding?: (bindingId: string) => Promise<void>;
    onUpsertBot: (
        bot: Omit<C.BotConfigRecord, "id" | "createdAt" | "updatedAt"> & { readonly id?: string },
    ) => Promise<void>;
    onDeleteBot: (botId: string) => Promise<void>;
    onSetBotEnabled: (botId: string, enabled: boolean) => Promise<void>;
    onTestBot: (botId: string) => Promise<C.JsonValue>;
    onSelectThread: (threadId: string) => void;
    onOpenMobileSidebar?: () => void;
    onBackToThreads?: () => void;
}

export type TriggerPresetId = "cron" | "timer" | "callback" | "watcher";

export interface BotDraft {
    id?: string;
    name: string;
    kind: C.ChannelKind;
    enabled: boolean;
    defaultProjectId: string;
    defaultDriverInstanceId: string;
    defaultApprovalProfile: "" | C.ApprovalProfile;
    defaultExecutionMode: "" | C.ExecutionMode;
    outboundUrl: string;
    secretRef: string;
    allowedChatIdsText: string;
    eventSubscriptions: readonly C.BotEventSubscription[];
    config: Readonly<Record<string, string>>;
}

export const EVENT_SUBS: ReadonlyArray<readonly [C.BotEventSubscription, string, string]> = [
    ["turn.completed", "Turn completed", "Send final summary when an agent turn finishes"],
    ["approval.requested", "Approval requested", "Notify when a tool call waits for user approval"],
    ["turn.failed", "Turn failed", "Alert when a turn aborts or fails with an error"],
];
export const DEFAULT_SUBS: readonly C.BotEventSubscription[] = EVENT_SUBS.map(([k]) => k);
const DEDUPED_KEYS = new Set(["outboundUrl", "secretRef", "allowedChatIds"]);
const TG_KEYS = new Set(["botTokenRef", "apiBaseUrl"]);

export const STATUS_BADGE: Record<C.BotRuntimeStatus, readonly [BadgeVariant, string]> = {
    running: ["emerald", "Running"],
    error: ["rose", "Error"],
    unconfigured: ["amber", "Unconfigured"],
    stopped: ["neutral", "Stopped"],
};

export const BOT_APPROVAL_OPTS: readonly PopoverMenuOption[] = [
    { value: "", label: "Inherit default" },
    ...APPROVAL_OPTS,
];
export const BOT_EXEC_OPTS: readonly PopoverMenuOption[] = [
    { value: "", label: "Inherit default" },
    ...EXEC_OPTS,
];
export const REPLY_OPTS = mkOpts([
    ["fallback", "Fallback (auto reply if no channel tool call)"],
    ["auto", "Always auto-reply"],
    ["explicit_only", "Explicit tool calls only"],
]);
export const DELIVERY_OPTS = mkOpts([
    ["followUp", "Follow-up (queue)"],
    ["steer", "Steer active run"],
]);
export const CONTEXT_OPTS = mkOpts([
    ["shared", "Shared session context"],
    ["isolated_branch", "Isolated branch per fire"],
]);
export const TIMER_UNITS = mkOpts([
    ["s", "seconds"],
    ["m", "minutes"],
    ["h", "hours"],
]);
export const TRIGGER_PRESETS: ReadonlyArray<readonly [TriggerPresetId, string]> = [
    ["cron", "Cron Schedule"],
    ["timer", "One-shot Timer"],
    ["callback", "HTTP Callback"],
    ["watcher", "Task / Agent"],
];

export const isWh = (k: C.ChannelKind) => k === "webhook" || k === "custom";
export const extraFieldsOf = (k: C.ChannelKind, a?: C.BotAdapterDescriptor) =>
    (a?.configFields ?? []).filter(
        (f) => !DEDUPED_KEYS.has(f.key) && !(k === "telegram" && TG_KEYS.has(f.key)),
    );

function basePrefix(): string {
    if (typeof window === "undefined") return "";
    try {
        const base =
            typeof document !== "undefined"
                ? document.querySelector("base")?.getAttribute("href")?.trim()
                : "";
        const href = base ? new URL(base, window.location.href).toString() : window.location.href;
        const u = new URL(href);
        return u.protocol === "http:" || u.protocol === "https:"
            ? resolveBaseUrlFromHref(href)
            : "";
    } catch {
        return "";
    }
}

export const whUrl = (id?: string) =>
    `${basePrefix()}/api/webhooks/${id?.trim() ? encodeURIComponent(id.trim()) : "<bot-id>"}`;
export const whCurl = (u: string) =>
    `curl -X POST "${u}" -H "Content-Type: application/json" -H "X-Harness-Secret: <secret>" -d '{"chatId":"ops","text":"Check git status"}'`;
export const cbUrl = (id: string) =>
    `${basePrefix()}/api/callbacks/${encodeURIComponent(id.trim())}`;
export const cbCurl = (u: string, sec: boolean) =>
    `curl -X POST "${u}" -H "Content-Type: application/json"${sec ? ' -H "X-Harness-Secret: <secret>"' : ""} -d '{"event":"ping"}'`;

export function fmtTestRes(res: C.JsonValue): { ok: boolean; message: string } {
    if (res == null) return { ok: true, message: t("Test succeeded") };
    if (typeof res === "boolean")
        return { ok: res, message: res ? t("Test passed") : t("Test failed") };
    if (typeof res === "string") return { ok: true, message: res };
    if (typeof res === "object" && !Array.isArray(res)) {
        const ok = typeof res.ok === "boolean" ? res.ok : true;
        const msg =
            [res.message, res.detail, res.status, res.error].find(
                (v): v is string => typeof v === "string" && v.length > 0,
            ) ??
            (typeof res.statusCode === "number"
                ? `HTTP ${res.statusCode}`
                : ok
                  ? t("Test request delivered")
                  : t("Test check failed"));
        return { ok, message: msg };
    }
    return { ok: true, message: JSON.stringify(res) };
}

export function makeBotDraft(
    kind: C.ChannelKind,
    adapters: readonly C.BotAdapterDescriptor[],
    cfg?: C.BotConfigRecord,
): BotDraft {
    const k = cfg?.kind ?? kind;
    const config: Record<string, string> =
        k === "telegram"
            ? {
                  botTokenRef: cfg?.config?.botTokenRef ?? "",
                  apiBaseUrl: cfg?.config?.apiBaseUrl ?? "",
              }
            : {};
    for (const f of extraFieldsOf(
        k,
        adapters.find((a) => a.kind === k),
    ))
        config[f.key] = cfg?.config?.[f.key] ?? "";
    for (const [ck, cv] of Object.entries(cfg?.config ?? {}))
        if (!DEDUPED_KEYS.has(ck)) config[ck] = cv;
    return {
        id: cfg?.id,
        name: cfg?.name ?? "",
        kind: k,
        enabled: cfg?.enabled ?? true,
        defaultProjectId: cfg?.defaultProjectId ?? "",
        defaultDriverInstanceId: cfg?.defaultDriverInstanceId ?? "",
        defaultApprovalProfile: cfg?.defaultApprovalProfile ?? "",
        defaultExecutionMode: cfg?.defaultExecutionMode ?? "",
        outboundUrl: cfg?.outboundUrl ?? cfg?.config?.outboundUrl ?? "",
        secretRef: cfg?.secretRef ?? cfg?.config?.secretRef ?? "",
        allowedChatIdsText: cfg?.allowedChatIds?.join(", ") ?? cfg?.config?.allowedChatIds ?? "",
        eventSubscriptions: cfg ? [...cfg.eventSubscriptions] : [...DEFAULT_SUBS],
        config,
    };
}

export const makeTrigDraft = (preset: TriggerPresetId = "cron") => ({
    preset,
    label: "",
    cron: "0 9 * * *",
    afterAmount: "5",
    afterUnit: "m" as "s" | "m" | "h",
    callbackId: "hook-event",
    callbackSecret: "",
    taskId: "",
    deliveryMode: "followUp" as C.InteractMode,
    contextMode: "shared" as C.TriggerContextMode,
    once: preset === "timer",
    prompt: "",
});

export function buildMatcher(d: ReturnType<typeof makeTrigDraft>): {
    matcher?: C.EventMatcher;
    callbackId?: string;
    callbackSecret?: string;
    err?: string;
} {
    if (!d.label.trim()) return { err: t("Trigger label is required.") };
    if (d.preset === "cron")
        return d.cron.trim()
            ? { matcher: { kind: "timer", cron: d.cron.trim() } }
            : { err: t("Cron expression is required.") };
    if (d.preset === "timer") {
        const n = Number(d.afterAmount);
        const mult = d.afterUnit === "h" ? 3_600_000 : d.afterUnit === "m" ? 60_000 : 1_000;
        return Number.isFinite(n) && n > 0
            ? { matcher: { kind: "timer", afterMs: Math.round(n * mult) } }
            : { err: t("Enter a positive delay.") };
    }
    if (d.preset === "callback") {
        const callbackId = d.callbackId.trim();
        return callbackId
            ? {
                  matcher: { kind: "callback", callbackId },
                  callbackId,
                  callbackSecret: d.callbackSecret.trim() || undefined,
              }
            : { err: t("Callback ID is required.") };
    }
    return d.taskId.trim()
        ? { matcher: { kind: "task", taskId: d.taskId.trim(), on: "exit" } }
        : { err: t("Task ID is required.") };
}
