import type {
    ApprovalProfile,
    BotAdapterConfigField,
    BotAdapterDescriptor,
    BotConfigRecord,
    BotDeliveryRecord,
    BotEventSubscription,
    BotPersona,
    BotRuntimeStatus,
    BotStatusEntry,
    ChannelKind,
    ChannelReplyMode,
    DriverStatusEntry,
    EventMatcher,
    EventWaitMatchMode,
    ExecutionMode,
    InteractMode,
    JsonValue,
    ProjectRecord,
    SessionChannelBinding,
    ThreadRecord,
    TriggerContextMode,
    TriggerRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { resolveBaseUrlFromHref } from "../../lib/endpoint.js";
import {
    formatApprovalProfileLabel,
    formatDriverLabel,
    formatRelativeTime,
    formatTimeShort,
    getLeafPathName,
    getRunStateDotClass,
} from "../../lib/format.js";
import "../../styles/bots.css";
import { Badge, type BadgeVariant } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    BotIcon,
    CheckIcon,
    ChevronDownIcon,
    ChevronRightIcon,
    ClockIcon,
    CopyIcon,
    FolderIcon,
    GlobeIcon,
    LinkIcon,
    MenuIcon,
    MessageSquareIcon,
    PencilIcon,
    PlayIcon,
    PlusIcon,
    RefreshIcon,
    ShieldIcon,
    TerminalIcon,
    TrashIcon,
    XIcon,
    ZapIcon,
} from "../ui/Icons.js";
import { Input } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import { Switch } from "../ui/Switch.js";

export interface CreateBotSessionInput {
    readonly projectId: string;
    readonly name: string;
    readonly description?: string;
    readonly systemPrompt?: string;
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly approvalProfile?: ApprovalProfile;
    readonly executionMode?: ExecutionMode;
}

export interface UpsertTriggerInput {
    readonly id?: string;
    readonly threadId: string;
    readonly label: string;
    readonly enabled?: boolean;
    readonly once?: boolean;
    readonly match?: EventWaitMatchMode;
    readonly matchers: readonly EventMatcher[];
    readonly deliveryMode?: InteractMode;
    readonly contextMode?: TriggerContextMode;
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
    readonly replyMode?: ChannelReplyMode;
}

export interface BotsViewProps {
    bots: readonly BotStatusEntry[];
    botAdapters: readonly BotAdapterDescriptor[];
    projects: readonly ProjectRecord[];
    drivers: readonly DriverStatusEntry[];
    botThreads: readonly ThreadRecord[];
    allThreads?: readonly ThreadRecord[];
    triggers?: readonly TriggerRecord[];
    channelBindings?: readonly SessionChannelBinding[];
    initialTab?: "sessions" | "channels";
    initialSelectedSessionId?: string;
    onCreateBotSession?: (input: CreateBotSessionInput) => Promise<string | undefined>;
    onUpdateThreadBot?: (
        threadId: string,
        patch: { title?: string; isBot?: boolean; botPersona?: BotPersona | null },
    ) => Promise<void>;
    onUpsertTrigger?: (input: UpsertTriggerInput) => Promise<void>;
    onDeleteTrigger?: (triggerId: string) => Promise<void>;
    onSetTriggerEnabled?: (triggerId: string, enabled: boolean) => Promise<void>;
    onFireTrigger?: (triggerId: string) => Promise<void>;
    onUpsertChannelBinding?: (input: UpsertChannelBindingInput) => Promise<void>;
    onDeleteChannelBinding?: (bindingId: string) => Promise<void>;
    onUpsertBot: (
        bot: Omit<BotConfigRecord, "id" | "createdAt" | "updatedAt"> & { readonly id?: string },
    ) => Promise<void>;
    onDeleteBot: (botId: string) => Promise<void>;
    onSetBotEnabled: (botId: string, enabled: boolean) => Promise<void>;
    onTestBot: (botId: string) => Promise<JsonValue>;
    onSelectThread: (threadId: string) => void;
    onOpenMobileSidebar?: () => void;
    onBackToThreads?: () => void;
}

type BotsTabId = "sessions" | "channels";
type TriggerPresetId = "cron" | "timer" | "callback" | "watcher";

interface EventOption {
    readonly id: BotEventSubscription;
    readonly label: string;
    readonly description: string;
}

const EVENT_SUBSCRIPTION_OPTIONS: readonly EventOption[] = [
    {
        id: "turn.completed",
        label: "Turn completed",
        description: "Send final summary when an agent turn finishes",
    },
    {
        id: "approval.requested",
        label: "Approval requested",
        description: "Notify when a tool call waits for user approval",
    },
    {
        id: "schedule.triggered",
        label: "Schedule triggered",
        description: "Post updates when a scheduled automation runs",
    },
    {
        id: "turn.failed",
        label: "Turn failed",
        description: "Alert when a turn aborts or fails with an error",
    },
];

const DEFAULT_SUBSCRIPTIONS: readonly BotEventSubscription[] = [
    "turn.completed",
    "approval.requested",
    "turn.failed",
];

const TOP_LEVEL_DEDUPED_CONFIG_KEYS: ReadonlySet<string> = new Set([
    "outboundUrl",
    "secretRef",
    "allowedChatIds",
]);

const TELEGRAM_DEDICATED_CONFIG_KEYS: ReadonlySet<string> = new Set(["botTokenRef", "apiBaseUrl"]);

const COPY_CONFIRM_DURATION_MS = 1500;
const DEFAULT_VISIBLE_DELIVERIES = 3;

function isWebhookLikeKind(kind: ChannelKind): boolean {
    return kind === "webhook" || kind === "custom";
}

function getExtraConfigFields(
    kind: ChannelKind,
    adapter?: BotAdapterDescriptor,
): readonly BotAdapterConfigField[] {
    if (adapter?.configFields === undefined || adapter.configFields.length === 0) {
        return [];
    }
    return adapter.configFields.filter((field) => {
        if (TOP_LEVEL_DEDUPED_CONFIG_KEYS.has(field.key)) {
            return false;
        }
        if (kind === "telegram" && TELEGRAM_DEDICATED_CONFIG_KEYS.has(field.key)) {
            return false;
        }
        return true;
    });
}

function detectHarnessBasePrefix(): string {
    if (typeof window === "undefined") {
        return "";
    }
    try {
        let baseHref = window.location.href;
        if (typeof document !== "undefined") {
            const baseElHref = document.querySelector("base")?.getAttribute("href")?.trim();
            if (baseElHref !== undefined && baseElHref.length > 0) {
                baseHref = new URL(baseElHref, window.location.href).toString();
            }
        }
        const parsed = new URL(baseHref);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return "";
        }
        return resolveBaseUrlFromHref(baseHref);
    } catch {
        return "";
    }
}

function buildInboundWebhookUrl(botId?: string): string {
    const base = detectHarnessBasePrefix();
    const segment =
        botId !== undefined && botId.trim().length > 0
            ? encodeURIComponent(botId.trim())
            : "<bot-id>";
    return `${base}/api/webhooks/${segment}`;
}

function buildInboundWebhookCurl(url: string): string {
    return `curl -X POST "${url}" -H "Content-Type: application/json" -H "X-Harness-Secret: <secret>" -d '{"chatId":"ops","text":"Check git status"}'`;
}

function buildCallbackUrl(callbackId: string): string {
    const base = detectHarnessBasePrefix();
    return `${base}/api/callbacks/${encodeURIComponent(callbackId.trim())}`;
}

function buildCallbackCurl(url: string, hasSecret: boolean): string {
    const secretFlag = hasSecret ? ' -H "X-Harness-Secret: <secret>"' : "";
    return `curl -X POST "${url}" -H "Content-Type: application/json"${secretFlag} -d '{"event":"ping"}'`;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
    try {
        if (
            typeof navigator !== "undefined" &&
            navigator.clipboard !== undefined &&
            typeof navigator.clipboard.writeText === "function"
        ) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        // Fall back to execCommand below
    }
    if (typeof document !== "undefined" && typeof document.execCommand === "function") {
        try {
            const textarea = document.createElement("textarea");
            textarea.value = text;
            textarea.setAttribute("readonly", "");
            textarea.style.position = "fixed";
            textarea.style.opacity = "0";
            document.body.appendChild(textarea);
            textarea.select();
            const ok = document.execCommand("copy");
            document.body.removeChild(textarea);
            return ok;
        } catch {
            return false;
        }
    }
    return false;
}

function getTriggerCallbackId(trigger: TriggerRecord): string | undefined {
    if (trigger.callbackId !== undefined && trigger.callbackId.trim().length > 0) {
        return trigger.callbackId.trim();
    }
    for (const matcher of trigger.matchers) {
        if (matcher.kind === "callback" && matcher.callbackId.trim().length > 0) {
            return matcher.callbackId.trim();
        }
    }
    return undefined;
}

function formatDurationMs(ms: number): string {
    if (ms < 1000) {
        return `${ms}ms`;
    }
    const sec = Math.round(ms / 1000);
    if (sec < 60) {
        return `${sec}s`;
    }
    const mins = Math.round(sec / 60);
    if (mins < 60) {
        return `${mins}m`;
    }
    const hrs = Math.round((mins / 60) * 10) / 10;
    return `${hrs}h`;
}

function formatMatcherSummary(matcher: EventMatcher): { badge: string; detail: string } {
    switch (matcher.kind) {
        case "timer":
            if (matcher.cron !== undefined && matcher.cron.length > 0) {
                return { badge: "Cron", detail: matcher.cron };
            }
            if (matcher.afterMs !== undefined) {
                return { badge: "Timer", detail: `after ${formatDurationMs(matcher.afterMs)}` };
            }
            if (matcher.at !== undefined) {
                return { badge: "Timer", detail: `at ${matcher.at}` };
            }
            return { badge: "Timer", detail: "scheduled" };
        case "callback":
            return { badge: "Callback", detail: `/api/callbacks/${matcher.callbackId}` };
        case "task":
            return {
                badge: "Task",
                detail: `${matcher.taskId}${matcher.on === "pattern" && matcher.pattern ? ` ~ ${matcher.pattern}` : " (exit)"}`,
            };
        case "agent":
            return {
                badge: "Agent",
                detail: `${matcher.agent ?? matcher.threadId ?? "any"} (${matcher.on ?? "completed"})`,
            };
        case "channel":
            return {
                badge: "Channel",
                detail: matcher.channelId ?? matcher.bindingId ?? "inbound",
            };
        case "board":
            return {
                badge: "Board",
                detail: matcher.topic ?? "post",
            };
    }
}

function formatTimestampCompact(iso?: string): string {
    if (iso === undefined || iso.length === 0) {
        return "";
    }
    const rel = formatRelativeTime(iso);
    const short = formatTimeShort(iso);
    return short.length > 0 ? short : rel;
}

interface WebhookEndpointBoxProps {
    readonly botId?: string;
    readonly compact?: boolean;
}

function WebhookEndpointBox({ botId, compact = false }: WebhookEndpointBoxProps) {
    const [copiedKind, setCopiedKind] = useState<"url" | "curl" | null>(null);
    const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        return () => {
            if (resetTimerRef.current !== null) {
                clearTimeout(resetTimerRef.current);
            }
        };
    }, []);

    const inboundUrl = buildInboundWebhookUrl(botId);
    const curlSnippet = buildInboundWebhookCurl(inboundUrl);

    const handleCopy = (kind: "url" | "curl", text: string): void => {
        void copyTextToClipboard(text).finally(() => {
            setCopiedKind(kind);
            if (resetTimerRef.current !== null) {
                clearTimeout(resetTimerRef.current);
            }
            resetTimerRef.current = setTimeout(() => {
                setCopiedKind(null);
                resetTimerRef.current = null;
            }, COPY_CONFIRM_DURATION_MS);
        });
    };

    return (
        <div
            className={`bots-endpoint-box${compact ? " bots-endpoint-box--compact" : ""}`}
            data-testid={
                botId !== undefined ? `webhook-endpoint-${botId}` : "webhook-endpoint-preview"
            }
        >
            <div className="bots-endpoint-head">
                <div className="bots-endpoint-label-wrap">
                    <span className="bots-endpoint-label">Inbound Webhook URL</span>
                    {botId === undefined ? (
                        <Badge variant="neutral" size="xs">
                            Preview
                        </Badge>
                    ) : null}
                </div>
                <div className="bots-endpoint-actions">
                    <Button
                        variant="secondary"
                        size="xs"
                        onClick={() => handleCopy("url", inboundUrl)}
                    >
                        {copiedKind === "url" ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                        <span>{copiedKind === "url" ? "Copied!" : "Copy URL"}</span>
                    </Button>
                    <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => handleCopy("curl", curlSnippet)}
                    >
                        {copiedKind === "curl" ? (
                            <CheckIcon size={11} />
                        ) : (
                            <TerminalIcon size={11} />
                        )}
                        <span>{copiedKind === "curl" ? "Copied!" : "Copy curl"}</span>
                    </Button>
                </div>
            </div>

            <code className="bots-endpoint-url mono" data-testid="webhook-inbound-url">
                {inboundUrl}
            </code>

            <details className="bots-curl-details">
                <summary className="bots-curl-summary">curl snippet</summary>
                <pre className="bots-curl-code mono">{curlSnippet}</pre>
            </details>
        </div>
    );
}

interface CallbackEndpointStripProps {
    readonly triggerId: string;
    readonly callbackId: string;
    readonly hasSecret: boolean;
}

function CallbackEndpointStrip({ triggerId, callbackId, hasSecret }: CallbackEndpointStripProps) {
    const [copiedKind, setCopiedKind] = useState<"url" | "curl" | null>(null);
    const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        return () => {
            if (resetTimerRef.current !== null) {
                clearTimeout(resetTimerRef.current);
            }
        };
    }, []);

    const callbackUrl = buildCallbackUrl(callbackId);
    const curlSnippet = buildCallbackCurl(callbackUrl, hasSecret);

    const handleCopy = (kind: "url" | "curl", text: string): void => {
        void copyTextToClipboard(text).finally(() => {
            setCopiedKind(kind);
            if (resetTimerRef.current !== null) {
                clearTimeout(resetTimerRef.current);
            }
            resetTimerRef.current = setTimeout(() => {
                setCopiedKind(null);
                resetTimerRef.current = null;
            }, COPY_CONFIRM_DURATION_MS);
        });
    };

    return (
        <div className="bots-callback-strip" data-testid={`trigger-callback-box-${triggerId}`}>
            <code
                className="bots-callback-url mono"
                data-testid={`trigger-callback-url-${triggerId}`}
            >
                {callbackUrl}
            </code>
            <div className="bots-callback-actions">
                <Button
                    variant="secondary"
                    size="xs"
                    data-testid={`copy-callback-url-${triggerId}`}
                    onClick={() => handleCopy("url", callbackUrl)}
                >
                    {copiedKind === "url" ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
                    <span>{copiedKind === "url" ? "Copied!" : "Copy Callback URL"}</span>
                </Button>
                <Button
                    variant="ghost"
                    size="xs"
                    data-testid={`copy-callback-curl-${triggerId}`}
                    onClick={() => handleCopy("curl", curlSnippet)}
                >
                    {copiedKind === "curl" ? <CheckIcon size={11} /> : <TerminalIcon size={11} />}
                    <span>{copiedKind === "curl" ? "Copied!" : "Copy curl"}</span>
                </Button>
            </div>
        </div>
    );
}

interface RecentDeliveriesSectionProps {
    readonly botId: string;
    readonly deliveries: readonly BotDeliveryRecord[];
}

function RecentDeliveriesSection({ botId, deliveries }: RecentDeliveriesSectionProps) {
    const [collapsed, setCollapsed] = useState(false);
    const [expandedAll, setExpandedAll] = useState(false);

    if (deliveries.length === 0) {
        return null;
    }

    const hasOverflow = deliveries.length > DEFAULT_VISIBLE_DELIVERIES;
    const visibleDeliveries = expandedAll
        ? deliveries
        : deliveries.slice(0, DEFAULT_VISIBLE_DELIVERIES);

    return (
        <div className="bots-deliveries" data-testid={`bot-deliveries-${botId}`}>
            <button
                type="button"
                className="bots-deliveries-toggle"
                aria-expanded={!collapsed}
                onClick={() => setCollapsed((prev) => !prev)}
            >
                <span className="bots-deliveries-title-wrap">
                    {collapsed ? <ChevronRightIcon size={12} /> : <ChevronDownIcon size={12} />}
                    <span>Recent Deliveries ({deliveries.length})</span>
                </span>
            </button>

            {!collapsed ? (
                <div className="bots-delivery-list">
                    {visibleDeliveries.map((item, idx) => {
                        const shortTime =
                            formatTimeShort(item.timestamp) || formatRelativeTime(item.timestamp);
                        return (
                            <div
                                key={`${item.timestamp}-${item.direction}-${idx}`}
                                className="bots-delivery-row"
                                data-testid="bot-delivery-row"
                            >
                                <span
                                    className={`bots-delivery-dot bots-delivery-dot--${item.ok ? "ok" : "fail"}`}
                                    aria-label={item.ok ? "Delivery succeeded" : "Delivery failed"}
                                />
                                <span
                                    className={`bots-delivery-dir bots-delivery-dir--${item.direction} mono`}
                                >
                                    {item.direction === "in" ? "IN" : "OUT"}
                                </span>
                                {item.statusCode !== undefined ? (
                                    <span
                                        className={`bots-delivery-code mono tabular-nums${item.ok ? "" : " bots-delivery-code--fail"}`}
                                    >
                                        {item.statusCode}
                                    </span>
                                ) : null}
                                <span className="bots-delivery-summary" title={item.summary}>
                                    {item.summary}
                                </span>
                                {shortTime.length > 0 ? (
                                    <span
                                        className="bots-delivery-time mono tabular-nums"
                                        title={item.timestamp}
                                    >
                                        {shortTime}
                                    </span>
                                ) : null}
                            </div>
                        );
                    })}

                    {hasOverflow ? (
                        <button
                            type="button"
                            className="bots-deliveries-more"
                            onClick={() => setExpandedAll((prev) => !prev)}
                        >
                            {expandedAll ? "Show fewer" : `Show all ${deliveries.length}`}
                        </button>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}

interface BotDraft {
    readonly id?: string;
    readonly name: string;
    readonly kind: ChannelKind;
    readonly enabled: boolean;
    readonly defaultProjectId: string;
    readonly defaultDriverInstanceId: string;
    readonly defaultApprovalProfile: "" | ApprovalProfile;
    readonly defaultExecutionMode: "" | ExecutionMode;
    readonly outboundUrl: string;
    readonly secretRef: string;
    readonly allowedChatIdsText: string;
    readonly eventSubscriptions: readonly BotEventSubscription[];
    readonly config: Readonly<Record<string, string>>;
}

interface NewSessionDraft {
    readonly name: string;
    readonly description: string;
    readonly systemPrompt: string;
    readonly projectId: string;
    readonly driverInstanceId: string;
    readonly model: string;
    readonly approvalProfile: "" | ApprovalProfile;
    readonly executionMode: "" | ExecutionMode;
}

interface PersonaDraft {
    readonly name: string;
    readonly description: string;
    readonly systemPrompt: string;
    readonly enabled: boolean;
}

interface MountChannelDraft {
    readonly channelId: string;
    readonly label: string;
    readonly targetChatId: string;
    readonly allowedChatIdsText: string;
    readonly replyMode: ChannelReplyMode;
    readonly inboundEnabled: boolean;
    readonly outboundEnabled: boolean;
}

interface TriggerDraft {
    readonly preset: TriggerPresetId;
    readonly label: string;
    readonly cron: string;
    readonly timerMode: "after" | "at";
    readonly afterAmount: string;
    readonly afterUnit: "s" | "m" | "h";
    readonly atIso: string;
    readonly callbackId: string;
    readonly callbackSecret: string;
    readonly watcherKind: "task" | "agent";
    readonly taskId: string;
    readonly taskInstance: string;
    readonly taskOn: "exit" | "pattern";
    readonly taskPattern: string;
    readonly agentRef: string;
    readonly agentOn: "completed" | "failed" | "idle" | "message" | "approval_needed";
    readonly deliveryMode: InteractMode;
    readonly contextMode: TriggerContextMode;
    readonly once: boolean;
    readonly prompt: string;
}

interface TestResultState {
    readonly ok: boolean;
    readonly message: string;
}

function getStatusBadgeVariant(status: BotRuntimeStatus): BadgeVariant {
    switch (status) {
        case "running":
            return "emerald";
        case "error":
            return "rose";
        case "unconfigured":
            return "amber";
        case "stopped":
            return "neutral";
    }
}

function formatStatusLabel(status: BotRuntimeStatus): string {
    switch (status) {
        case "running":
            return "Running";
        case "stopped":
            return "Stopped";
        case "error":
            return "Error";
        case "unconfigured":
            return "Unconfigured";
    }
}

function formatExecutionModeLabel(mode?: ExecutionMode): string {
    switch (mode) {
        case "devshell-strict":
            return "Full DevShell";
        case "local-hybrid":
            return "Hybrid";
        case "devshell-disabled":
            return "DevShell Off";
        default:
            return "Inherit DevShell";
    }
}

function formatAdapterKindLabel(
    kind: ChannelKind,
    adapters: readonly BotAdapterDescriptor[],
): string {
    const found = adapters.find((a) => a.kind === kind);
    if (found !== undefined) {
        return found.label;
    }
    return kind.charAt(0).toUpperCase() + kind.slice(1);
}

function formatTestResult(result: JsonValue): TestResultState {
    if (result === null || result === undefined) {
        return { ok: true, message: "Test succeeded" };
    }
    if (typeof result === "boolean") {
        return { ok: result, message: result ? "Test passed" : "Test failed" };
    }
    if (typeof result === "string") {
        return { ok: true, message: result };
    }
    if (typeof result === "object" && !Array.isArray(result)) {
        const okVal = typeof result.ok === "boolean" ? result.ok : true;
        const msgCandidate =
            typeof result.message === "string"
                ? result.message
                : typeof result.detail === "string"
                  ? result.detail
                  : typeof result.status === "string"
                    ? result.status
                    : typeof result.error === "string"
                      ? result.error
                      : undefined;
        const statusCode =
            typeof result.statusCode === "number" ? `HTTP ${result.statusCode}` : undefined;
        const text =
            msgCandidate ?? statusCode ?? (okVal ? "Test request delivered" : "Test check failed");
        return { ok: okVal, message: text };
    }
    return { ok: true, message: JSON.stringify(result) };
}

function createEmptyDraft(kind: ChannelKind, adapters: readonly BotAdapterDescriptor[]): BotDraft {
    const adapter = adapters.find((a) => a.kind === kind);
    const initialConfig: Record<string, string> = {};
    if (kind === "telegram") {
        initialConfig.botTokenRef = "";
        initialConfig.apiBaseUrl = "";
    }
    for (const field of getExtraConfigFields(kind, adapter)) {
        initialConfig[field.key] = "";
    }
    return {
        name: "",
        kind,
        enabled: true,
        defaultProjectId: "",
        defaultDriverInstanceId: "",
        defaultApprovalProfile: "",
        defaultExecutionMode: "",
        outboundUrl: "",
        secretRef: "",
        allowedChatIdsText: "",
        eventSubscriptions: [...DEFAULT_SUBSCRIPTIONS],
        config: initialConfig,
    };
}

function draftFromConfig(
    config: BotConfigRecord,
    adapters: readonly BotAdapterDescriptor[],
): BotDraft {
    const adapter = adapters.find((a) => a.kind === config.kind);
    const mergedConfig: Record<string, string> = {};
    if (config.kind === "telegram") {
        mergedConfig.botTokenRef = config.config?.botTokenRef ?? "";
        mergedConfig.apiBaseUrl = config.config?.apiBaseUrl ?? "";
    }
    for (const field of getExtraConfigFields(config.kind, adapter)) {
        mergedConfig[field.key] = config.config?.[field.key] ?? "";
    }
    if (config.config !== undefined) {
        for (const [k, v] of Object.entries(config.config)) {
            if (!TOP_LEVEL_DEDUPED_CONFIG_KEYS.has(k)) {
                mergedConfig[k] = v;
            }
        }
    }
    return {
        id: config.id,
        name: config.name,
        kind: config.kind,
        enabled: config.enabled,
        defaultProjectId: config.defaultProjectId ?? "",
        defaultDriverInstanceId: config.defaultDriverInstanceId ?? "",
        defaultApprovalProfile: config.defaultApprovalProfile ?? "",
        defaultExecutionMode: config.defaultExecutionMode ?? "",
        outboundUrl: config.outboundUrl ?? config.config?.outboundUrl ?? "",
        secretRef: config.secretRef ?? config.config?.secretRef ?? "",
        allowedChatIdsText:
            config.allowedChatIds?.join(", ") ?? config.config?.allowedChatIds ?? "",
        eventSubscriptions: [...config.eventSubscriptions],
        config: mergedConfig,
    };
}

function createDefaultTriggerDraft(preset: TriggerPresetId = "cron"): TriggerDraft {
    return {
        preset,
        label: "",
        cron: "0 9 * * *",
        timerMode: "after",
        afterAmount: "5",
        afterUnit: "m",
        atIso: "",
        callbackId: "hook-event",
        callbackSecret: "",
        watcherKind: "task",
        taskId: "",
        taskInstance: "",
        taskOn: "exit",
        taskPattern: "",
        agentRef: "",
        agentOn: "completed",
        deliveryMode: "followUp",
        contextMode: "shared",
        once: preset === "timer",
        prompt: "",
    };
}

function createPersonaDraftFromThread(thread: ThreadRecord): PersonaDraft {
    return {
        name: thread.botPersona?.name ?? thread.title,
        description: thread.botPersona?.description ?? "",
        systemPrompt: thread.botPersona?.systemPrompt ?? "",
        enabled: thread.botPersona?.enabled ?? true,
    };
}

export function BotsView({
    bots,
    botAdapters,
    projects,
    drivers,
    botThreads,
    allThreads,
    triggers = [],
    channelBindings = [],
    initialTab = "sessions",
    initialSelectedSessionId,
    onCreateBotSession,
    onUpdateThreadBot,
    onUpsertTrigger,
    onDeleteTrigger,
    onSetTriggerEnabled,
    onFireTrigger,
    onUpsertChannelBinding,
    onDeleteChannelBinding,
    onUpsertBot,
    onDeleteBot,
    onSetBotEnabled,
    onTestBot,
    onSelectThread,
    onOpenMobileSidebar,
    onBackToThreads,
}: BotsViewProps) {
    const [activeTab, setActiveTab] = useState<BotsTabId>(initialTab);
    const [expandedSessionId, setExpandedSessionId] = useState<string | undefined>(
        initialSelectedSessionId,
    );

    // New Bot Session creator state
    const [sessionCreatorOpen, setSessionCreatorOpen] = useState(false);
    const [sessionDraft, setSessionDraft] = useState<NewSessionDraft>(() => ({
        name: "",
        description: "",
        systemPrompt: "",
        projectId: projects[0]?.id ?? "",
        driverInstanceId: drivers.find((d) => d.config.enabled)?.config.id ?? "",
        model: "",
        approvalProfile: "workspace-auto",
        executionMode: "local-hybrid",
    }));
    const [creatingSession, setCreatingSession] = useState(false);
    const [sessionCreateError, setSessionCreateError] = useState<string | undefined>(undefined);

    // Per-session persona editor state
    const [personaDrafts, setPersonaDrafts] = useState<Readonly<Record<string, PersonaDraft>>>({});
    const [savingPersonaId, setSavingPersonaId] = useState<string | undefined>(undefined);
    const [savedPersonaId, setSavedPersonaId] = useState<string | undefined>(undefined);

    // Per-session Mount Channel form state
    const [mountOpenThreadId, setMountOpenThreadId] = useState<string | undefined>(undefined);
    const [mountDraft, setMountDraft] = useState<MountChannelDraft>(() => ({
        channelId: bots[0]?.config.id ?? "",
        label: "",
        targetChatId: "",
        allowedChatIdsText: "",
        replyMode: "fallback",
        inboundEnabled: true,
        outboundEnabled: true,
    }));
    const [savingMount, setSavingMount] = useState(false);
    const [mountError, setMountError] = useState<string | undefined>(undefined);

    // Per-session Add Trigger form state
    const [triggerFormThreadId, setTriggerFormThreadId] = useState<string | undefined>(undefined);
    const [triggerDraft, setTriggerDraft] = useState<TriggerDraft>(() =>
        createDefaultTriggerDraft("cron"),
    );
    const [savingTrigger, setSavingTrigger] = useState(false);
    const [triggerError, setTriggerError] = useState<string | undefined>(undefined);
    const [busyTriggerIds, setBusyTriggerIds] = useState<ReadonlySet<string>>(() => new Set());
    const [firedTriggerIds, setFiredTriggerIds] = useState<ReadonlySet<string>>(() => new Set());

    // Global Channels tab state
    const [draft, setDraft] = useState<BotDraft | null>(null);
    const [saving, setSaving] = useState(false);
    const [formError, setFormError] = useState<string | undefined>(undefined);
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | undefined>(undefined);
    const [busyDeleteId, setBusyDeleteId] = useState<string | undefined>(undefined);
    const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(() => new Set());
    const [testingIds, setTestingIds] = useState<ReadonlySet<string>>(() => new Set());
    const [testResults, setTestResults] = useState<Readonly<Record<string, TestResultState>>>({});

    const editorRef = useRef<HTMLElement | null>(null);
    const sessionCreatorRef = useRef<HTMLElement | null>(null);

    useEffect(() => {
        if (initialSelectedSessionId !== undefined) {
            setActiveTab("sessions");
            setExpandedSessionId(initialSelectedSessionId);
        }
    }, [initialSelectedSessionId]);

    const runningCount = useMemo(() => bots.filter((b) => b.status === "running").length, [bots]);
    const enabledDrivers = useMemo(() => drivers.filter((d) => d.config.enabled), [drivers]);

    const projectById = useMemo(() => {
        const map = new Map<string, ProjectRecord>();
        for (const project of projects) {
            map.set(project.id, project);
        }
        return map;
    }, [projects]);

    const driverById = useMemo(() => {
        const map = new Map<string, DriverStatusEntry>();
        for (const driver of drivers) {
            map.set(driver.config.id, driver);
        }
        return map;
    }, [drivers]);

    const botById = useMemo(() => {
        const map = new Map<string, BotStatusEntry>();
        for (const entry of bots) {
            map.set(entry.config.id, entry);
        }
        return map;
    }, [bots]);

    const triggersByThreadId = useMemo(() => {
        const map = new Map<string, TriggerRecord[]>();
        for (const trig of triggers) {
            const list = map.get(trig.threadId) ?? [];
            list.push(trig);
            map.set(trig.threadId, list);
        }
        return map;
    }, [triggers]);

    const bindingsByThreadId = useMemo(() => {
        const map = new Map<string, SessionChannelBinding[]>();
        for (const binding of channelBindings) {
            const list = map.get(binding.threadId) ?? [];
            list.push(binding);
            map.set(binding.threadId, list);
        }
        return map;
    }, [channelBindings]);

    const botSessions = useMemo(() => {
        const source = allThreads !== undefined && allThreads.length > 0 ? allThreads : botThreads;
        return source
            .filter(
                (t) =>
                    t.isBot === true ||
                    t.origin === "bot" ||
                    triggersByThreadId.has(t.id) ||
                    bindingsByThreadId.has(t.id),
            )
            .sort((a, b) => {
                const aTs = a.lastActivity ?? a.updatedAt;
                const bTs = b.lastActivity ?? b.updatedAt;
                return bTs.localeCompare(aTs);
            });
    }, [allThreads, botThreads, triggersByThreadId, bindingsByThreadId]);

    const adapterOptions = useMemo<PopoverMenuOption[]>(() => {
        if (botAdapters.length === 0) {
            return [{ value: "webhook", label: "Webhook", description: "Ready" }];
        }
        return botAdapters.map((adapter) => ({
            value: adapter.kind,
            label: adapter.label,
            description: adapter.implemented ? "Ready" : "Framework Slot",
        }));
    }, [botAdapters]);

    const projectOptions = useMemo<PopoverMenuOption[]>(() => {
        return [
            { value: "", label: "No default project", description: "Resolve from inbound target" },
            ...projects.map((p) => ({
                value: p.id,
                label: p.name,
                description: getLeafPathName(p.target.path, p.target.instance),
            })),
        ];
    }, [projects]);

    const sessionProjectOptions = useMemo<PopoverMenuOption[]>(() => {
        if (projects.length === 0) {
            return [
                { value: "", label: "No projects available", description: "Add a project first" },
            ];
        }
        return projects.map((p) => ({
            value: p.id,
            label: p.name,
            description: getLeafPathName(p.target.path, p.target.instance),
        }));
    }, [projects]);

    const driverOptions = useMemo<PopoverMenuOption[]>(() => {
        return [
            { value: "", label: "Inherit default", description: "Use project or global driver" },
            ...enabledDrivers.map((d) => ({
                value: d.config.id,
                label: d.config.name,
                description: formatDriverLabel(d.config.driver),
            })),
        ];
    }, [enabledDrivers]);

    const sessionDriverModels = useMemo(() => {
        const entry = driverById.get(sessionDraft.driverInstanceId);
        return entry?.models ?? [];
    }, [driverById, sessionDraft.driverInstanceId]);

    const sessionModelOptions = useMemo<PopoverMenuOption[]>(() => {
        return [
            { value: "", label: "Driver default", description: "Use default model" },
            ...sessionDriverModels.map((m) => ({
                value: m.id,
                label: m.label ?? m.id,
                description: m.id,
            })),
        ];
    }, [sessionDriverModels]);

    const permissionOptions = useMemo<PopoverMenuOption[]>(
        () => [
            { value: "", label: "Inherit", description: "Use project or global permission" },
            { value: "plan", label: "Plan", description: "Read-only planning" },
            { value: "supervised", label: "Supervised", description: "Confirm edits & commands" },
            {
                value: "workspace-auto",
                label: "Workspace Auto",
                description: "Auto-approve workspace actions",
            },
            { value: "full-auto", label: "Full Auto", description: "Run without approval prompts" },
        ],
        [],
    );

    const executionModeOptions = useMemo<PopoverMenuOption[]>(
        () => [
            { value: "", label: "Inherit", description: "Use project or global DevShell mode" },
            { value: "local-hybrid", label: "Hybrid", description: "DevShell + native tools" },
            {
                value: "devshell-strict",
                label: "Full DevShell",
                description: "All file & shell calls via DevShell",
            },
            {
                value: "devshell-disabled",
                label: "Off",
                description: "Disable DevShell tool bridge",
            },
        ],
        [],
    );

    const globalChannelOptions = useMemo<PopoverMenuOption[]>(() => {
        return bots.map((entry) => ({
            value: entry.config.id,
            label: entry.config.name,
            description: `${formatAdapterKindLabel(entry.config.kind, botAdapters)} · ${formatStatusLabel(entry.status)}`,
        }));
    }, [bots, botAdapters]);

    const replyModeOptions = useMemo<PopoverMenuOption[]>(
        () => [
            {
                value: "fallback",
                label: "Fallback auto-reply",
                description: "Send final turn output if channel_send was not called",
            },
            {
                value: "explicit_only",
                label: "Explicit only",
                description: "Only deliver messages sent via channel_send tool",
            },
        ],
        [],
    );

    const deliveryModeOptions = useMemo<PopoverMenuOption[]>(
        () => [
            {
                value: "followUp",
                label: "Follow-up",
                description: "Queue behind any active turn",
            },
            {
                value: "steer",
                label: "Steer",
                description: "Inject into active run immediately",
            },
        ],
        [],
    );

    const contextModeOptions = useMemo<PopoverMenuOption[]>(
        () => [
            {
                value: "shared",
                label: "Shared session",
                description: "Run inside this persistent bot session",
            },
            {
                value: "isolated",
                label: "Isolated run",
                description: "Spawn an isolated child session per trigger",
            },
        ],
        [],
    );

    const selectedAdapter = useMemo(
        () => (draft === null ? undefined : botAdapters.find((a) => a.kind === draft.kind)),
        [botAdapters, draft],
    );

    const extraConfigFields = useMemo(
        () => (draft === null ? [] : getExtraConfigFields(draft.kind, selectedAdapter)),
        [draft, selectedAdapter],
    );

    const telegramAdapterReady = useMemo(
        () => botAdapters.some((a) => a.kind === "telegram" && a.implemented),
        [botAdapters],
    );

    // ---- Bot Sessions handlers ----

    const openSessionCreator = (): void => {
        setActiveTab("sessions");
        setSessionCreateError(undefined);
        setSessionDraft((prev) => ({
            ...prev,
            name: "",
            description: "",
            systemPrompt: "",
            projectId: prev.projectId || projects[0]?.id || "",
            driverInstanceId: prev.driverInstanceId || enabledDrivers[0]?.config.id || "",
            model: "",
        }));
        setSessionCreatorOpen(true);
        window.requestAnimationFrame(() => {
            sessionCreatorRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
    };

    const handleCreateSession = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (creatingSession || onCreateBotSession === undefined) {
            return;
        }
        const trimmedName = sessionDraft.name.trim();
        if (trimmedName.length === 0) {
            setSessionCreateError("Bot session name is required.");
            return;
        }
        const resolvedProjectId = sessionDraft.projectId || projects[0]?.id || "";
        if (resolvedProjectId.length === 0) {
            setSessionCreateError("Add a project first before creating a bot session.");
            return;
        }
        setCreatingSession(true);
        setSessionCreateError(undefined);
        try {
            const createdId = await onCreateBotSession({
                projectId: resolvedProjectId,
                name: trimmedName,
                ...(sessionDraft.description.trim().length > 0
                    ? { description: sessionDraft.description.trim() }
                    : {}),
                ...(sessionDraft.systemPrompt.trim().length > 0
                    ? { systemPrompt: sessionDraft.systemPrompt.trim() }
                    : {}),
                ...(sessionDraft.driverInstanceId.length > 0
                    ? { driverInstanceId: sessionDraft.driverInstanceId }
                    : {}),
                ...(sessionDraft.model.trim().length > 0
                    ? { model: sessionDraft.model.trim() }
                    : {}),
                ...(sessionDraft.approvalProfile !== ""
                    ? { approvalProfile: sessionDraft.approvalProfile }
                    : {}),
                ...(sessionDraft.executionMode !== ""
                    ? { executionMode: sessionDraft.executionMode }
                    : {}),
            });
            setSessionCreatorOpen(false);
            if (createdId !== undefined) {
                setExpandedSessionId(createdId);
            }
        } catch (err) {
            setSessionCreateError(
                err instanceof Error ? err.message : "Failed to create bot session.",
            );
        } finally {
            setCreatingSession(false);
        }
    };

    const getPersonaDraft = (thread: ThreadRecord): PersonaDraft => {
        return personaDrafts[thread.id] ?? createPersonaDraftFromThread(thread);
    };

    const updatePersonaDraft = (thread: ThreadRecord, patch: Partial<PersonaDraft>): void => {
        setPersonaDrafts((prev) => {
            const base = prev[thread.id] ?? createPersonaDraftFromThread(thread);
            return {
                ...prev,
                [thread.id]: { ...base, ...patch },
            };
        });
    };

    const handleSavePersona = async (thread: ThreadRecord): Promise<void> => {
        if (onUpdateThreadBot === undefined || savingPersonaId === thread.id) {
            return;
        }
        const current = getPersonaDraft(thread);
        const trimmedName = current.name.trim() || thread.title;
        setSavingPersonaId(thread.id);
        try {
            await onUpdateThreadBot(thread.id, {
                title: trimmedName,
                isBot: true,
                botPersona: {
                    name: trimmedName,
                    ...(current.description.trim().length > 0
                        ? { description: current.description.trim() }
                        : {}),
                    ...(current.systemPrompt.trim().length > 0
                        ? { systemPrompt: current.systemPrompt.trim() }
                        : {}),
                    enabled: current.enabled,
                },
            });
            setSavedPersonaId(thread.id);
            window.setTimeout(() => {
                setSavedPersonaId((prev) => (prev === thread.id ? undefined : prev));
            }, 1600);
        } finally {
            setSavingPersonaId(undefined);
        }
    };

    const openMountForm = (threadId: string): void => {
        setMountError(undefined);
        setMountDraft({
            channelId: bots[0]?.config.id ?? "",
            label: "",
            targetChatId: "",
            allowedChatIdsText: "",
            replyMode: "fallback",
            inboundEnabled: true,
            outboundEnabled: true,
        });
        setMountOpenThreadId((prev) => (prev === threadId ? undefined : threadId));
    };

    const handleSubmitMountChannel = async (event: FormEvent, threadId: string): Promise<void> => {
        event.preventDefault();
        if (savingMount || onUpsertChannelBinding === undefined) {
            return;
        }
        if (mountDraft.channelId.length === 0) {
            setMountError("Choose a channel connector first.");
            return;
        }
        const allowedChatIds = mountDraft.allowedChatIdsText
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0);

        setSavingMount(true);
        setMountError(undefined);
        try {
            await onUpsertChannelBinding({
                threadId,
                channelId: mountDraft.channelId,
                ...(mountDraft.label.trim().length > 0 ? { label: mountDraft.label.trim() } : {}),
                ...(mountDraft.targetChatId.trim().length > 0
                    ? { targetChatId: mountDraft.targetChatId.trim() }
                    : {}),
                ...(allowedChatIds.length > 0 ? { allowedChatIds } : {}),
                inboundEnabled: mountDraft.inboundEnabled,
                outboundEnabled: mountDraft.outboundEnabled,
                replyMode: mountDraft.replyMode,
            });
            setMountOpenThreadId(undefined);
        } catch (err) {
            setMountError(err instanceof Error ? err.message : "Failed to mount channel.");
        } finally {
            setSavingMount(false);
        }
    };

    const openTriggerForm = (threadId: string): void => {
        setTriggerError(undefined);
        setTriggerDraft(createDefaultTriggerDraft("cron"));
        setTriggerFormThreadId((prev) => (prev === threadId ? undefined : threadId));
    };

    const handleSelectTriggerPreset = (preset: TriggerPresetId): void => {
        setTriggerError(undefined);
        setTriggerDraft((prev) => ({
            ...prev,
            preset,
            once: preset === "timer" ? true : preset === "cron" ? false : prev.once,
        }));
    };

    const handleSubmitTrigger = async (event: FormEvent, threadId: string): Promise<void> => {
        event.preventDefault();
        if (savingTrigger || onUpsertTrigger === undefined) {
            return;
        }
        const trimmedLabel = triggerDraft.label.trim();
        if (trimmedLabel.length === 0) {
            setTriggerError("Trigger label is required.");
            return;
        }

        let matchers: EventMatcher[];
        let callbackId: string | undefined;
        let callbackSecret: string | undefined;

        if (triggerDraft.preset === "cron") {
            const cron = triggerDraft.cron.trim();
            if (cron.length === 0) {
                setTriggerError("Cron expression is required (e.g. 0 9 * * *).");
                return;
            }
            matchers = [{ kind: "timer", cron }];
        } else if (triggerDraft.preset === "timer") {
            if (triggerDraft.timerMode === "at") {
                const at = triggerDraft.atIso.trim();
                if (at.length === 0) {
                    setTriggerError("Target timestamp (ISO) is required.");
                    return;
                }
                matchers = [{ kind: "timer", at }];
            } else {
                const num = Number(triggerDraft.afterAmount);
                if (!Number.isFinite(num) || num <= 0) {
                    setTriggerError("Delay duration must be greater than zero.");
                    return;
                }
                const multiplier =
                    triggerDraft.afterUnit === "h"
                        ? 3_600_000
                        : triggerDraft.afterUnit === "m"
                          ? 60_000
                          : 1_000;
                matchers = [{ kind: "timer", afterMs: Math.round(num * multiplier) }];
            }
        } else if (triggerDraft.preset === "callback") {
            const cbId = triggerDraft.callbackId.trim();
            if (cbId.length === 0) {
                setTriggerError("Callback ID is required.");
                return;
            }
            callbackId = cbId;
            if (triggerDraft.callbackSecret.trim().length > 0) {
                callbackSecret = triggerDraft.callbackSecret.trim();
            }
            matchers = [{ kind: "callback", callbackId: cbId }];
        } else if (triggerDraft.watcherKind === "task") {
            const taskId = triggerDraft.taskId.trim();
            if (taskId.length === 0) {
                setTriggerError("Task ID is required for a task watcher.");
                return;
            }
            matchers = [
                {
                    kind: "task",
                    taskId,
                    ...(triggerDraft.taskInstance.trim().length > 0
                        ? { instance: triggerDraft.taskInstance.trim() }
                        : {}),
                    on: triggerDraft.taskOn,
                    ...(triggerDraft.taskOn === "pattern" &&
                    triggerDraft.taskPattern.trim().length > 0
                        ? { pattern: triggerDraft.taskPattern.trim() }
                        : {}),
                },
            ];
        } else {
            matchers = [
                {
                    kind: "agent",
                    ...(triggerDraft.agentRef.trim().length > 0
                        ? { agent: triggerDraft.agentRef.trim() }
                        : {}),
                    on: triggerDraft.agentOn,
                },
            ];
        }

        setSavingTrigger(true);
        setTriggerError(undefined);
        try {
            await onUpsertTrigger({
                threadId,
                label: trimmedLabel,
                enabled: true,
                once: triggerDraft.once,
                match: "any",
                matchers,
                deliveryMode: triggerDraft.deliveryMode,
                contextMode: triggerDraft.contextMode,
                ...(triggerDraft.prompt.trim().length > 0
                    ? { prompt: triggerDraft.prompt.trim() }
                    : {}),
                ...(callbackId !== undefined ? { callbackId } : {}),
                ...(callbackSecret !== undefined ? { callbackSecret } : {}),
            });
            setTriggerFormThreadId(undefined);
        } catch (err) {
            setTriggerError(err instanceof Error ? err.message : "Failed to save trigger.");
        } finally {
            setSavingTrigger(false);
        }
    };

    const handleTriggerToggle = async (triggerId: string, enabled: boolean): Promise<void> => {
        if (onSetTriggerEnabled === undefined || busyTriggerIds.has(triggerId)) {
            return;
        }
        setBusyTriggerIds((prev) => new Set(prev).add(triggerId));
        try {
            await onSetTriggerEnabled(triggerId, enabled);
        } finally {
            setBusyTriggerIds((prev) => {
                const next = new Set(prev);
                next.delete(triggerId);
                return next;
            });
        }
    };

    const handleTriggerFire = async (triggerId: string): Promise<void> => {
        if (onFireTrigger === undefined || busyTriggerIds.has(triggerId)) {
            return;
        }
        setBusyTriggerIds((prev) => new Set(prev).add(triggerId));
        try {
            await onFireTrigger(triggerId);
            setFiredTriggerIds((prev) => new Set(prev).add(triggerId));
            window.setTimeout(() => {
                setFiredTriggerIds((prev) => {
                    const next = new Set(prev);
                    next.delete(triggerId);
                    return next;
                });
            }, 1500);
        } finally {
            setBusyTriggerIds((prev) => {
                const next = new Set(prev);
                next.delete(triggerId);
                return next;
            });
        }
    };

    const handleTriggerDelete = async (triggerId: string): Promise<void> => {
        if (onDeleteTrigger === undefined || busyTriggerIds.has(triggerId)) {
            return;
        }
        setBusyTriggerIds((prev) => new Set(prev).add(triggerId));
        try {
            await onDeleteTrigger(triggerId);
        } finally {
            setBusyTriggerIds((prev) => {
                const next = new Set(prev);
                next.delete(triggerId);
                return next;
            });
        }
    };

    // ---- Global Channels handlers ----

    const openCreateEditor = (kind?: ChannelKind): void => {
        const defaultKind: ChannelKind =
            kind ??
            botAdapters.find((a) => a.kind === "webhook")?.kind ??
            botAdapters[0]?.kind ??
            "webhook";
        setActiveTab("channels");
        setFormError(undefined);
        setDraft(createEmptyDraft(defaultKind, botAdapters));
        window.requestAnimationFrame(() => {
            editorRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
    };

    const openEditEditor = (config: BotConfigRecord): void => {
        setActiveTab("channels");
        setFormError(undefined);
        setDraft(draftFromConfig(config, botAdapters));
        window.requestAnimationFrame(() => {
            editorRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
    };

    const handleKindChange = (nextKind: ChannelKind): void => {
        setDraft((prev) => {
            if (prev === null) {
                return prev;
            }
            const nextAdapter = botAdapters.find((a) => a.kind === nextKind);
            const nextConfig: Record<string, string> = {};
            if (nextKind === "telegram") {
                nextConfig.botTokenRef = prev.config.botTokenRef ?? "";
                nextConfig.apiBaseUrl = prev.config.apiBaseUrl ?? "";
            }
            for (const field of getExtraConfigFields(nextKind, nextAdapter)) {
                nextConfig[field.key] = prev.config[field.key] ?? "";
            }
            return {
                ...prev,
                kind: nextKind,
                config: nextConfig,
            };
        });
    };

    const handleToggleSubscription = (eventId: BotEventSubscription): void => {
        setDraft((prev) => {
            if (prev === null) {
                return prev;
            }
            const exists = prev.eventSubscriptions.includes(eventId);
            const next = exists
                ? prev.eventSubscriptions.filter((item) => item !== eventId)
                : [...prev.eventSubscriptions, eventId];
            return { ...prev, eventSubscriptions: next };
        });
    };

    const handleSave = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (draft === null || saving) {
            return;
        }
        const trimmedName = draft.name.trim();
        if (trimmedName.length === 0) {
            setFormError("Channel name is required.");
            return;
        }

        const parsedAllowedChatIds = draft.allowedChatIdsText
            .split(",")
            .map((part) => part.trim())
            .filter((part) => part.length > 0);

        const cleanedConfig: Record<string, string> = {};
        for (const [key, value] of Object.entries(draft.config)) {
            if (TOP_LEVEL_DEDUPED_CONFIG_KEYS.has(key)) {
                continue;
            }
            const trimmedVal = value.trim();
            if (trimmedVal.length > 0) {
                cleanedConfig[key] = trimmedVal;
            }
        }

        const includeWebhookTopLevel = isWebhookLikeKind(draft.kind);

        const payload: Omit<BotConfigRecord, "id" | "createdAt" | "updatedAt"> & {
            readonly id?: string;
        } = {
            ...(draft.id !== undefined ? { id: draft.id } : {}),
            name: trimmedName,
            kind: draft.kind,
            enabled: draft.enabled,
            ...(draft.defaultProjectId.length > 0
                ? { defaultProjectId: draft.defaultProjectId }
                : {}),
            ...(draft.defaultDriverInstanceId.length > 0
                ? { defaultDriverInstanceId: draft.defaultDriverInstanceId }
                : {}),
            ...(draft.defaultApprovalProfile !== ""
                ? { defaultApprovalProfile: draft.defaultApprovalProfile }
                : {}),
            ...(draft.defaultExecutionMode !== ""
                ? { defaultExecutionMode: draft.defaultExecutionMode }
                : {}),
            ...(includeWebhookTopLevel && draft.outboundUrl.trim().length > 0
                ? { outboundUrl: draft.outboundUrl.trim() }
                : {}),
            ...(includeWebhookTopLevel && draft.secretRef.trim().length > 0
                ? { secretRef: draft.secretRef.trim() }
                : {}),
            ...(parsedAllowedChatIds.length > 0 ? { allowedChatIds: parsedAllowedChatIds } : {}),
            eventSubscriptions: draft.eventSubscriptions,
            ...(Object.keys(cleanedConfig).length > 0 ? { config: cleanedConfig } : {}),
        };

        setSaving(true);
        setFormError(undefined);
        try {
            await onUpsertBot(payload);
            setDraft(null);
        } catch (err) {
            setFormError(
                err instanceof Error ? err.message : "Failed to save channel configuration.",
            );
        } finally {
            setSaving(false);
        }
    };

    const handleToggleEnabled = async (botId: string, enabled: boolean): Promise<void> => {
        if (togglingIds.has(botId)) {
            return;
        }
        setTogglingIds((prev) => {
            const next = new Set(prev);
            next.add(botId);
            return next;
        });
        try {
            await onSetBotEnabled(botId, enabled);
        } finally {
            setTogglingIds((prev) => {
                const next = new Set(prev);
                next.delete(botId);
                return next;
            });
        }
    };

    const handleTest = async (botId: string): Promise<void> => {
        if (testingIds.has(botId)) {
            return;
        }
        setTestingIds((prev) => {
            const next = new Set(prev);
            next.add(botId);
            return next;
        });
        try {
            const result = await onTestBot(botId);
            setTestResults((prev) => ({
                ...prev,
                [botId]: formatTestResult(result),
            }));
        } catch (err) {
            setTestResults((prev) => ({
                ...prev,
                [botId]: {
                    ok: false,
                    message: err instanceof Error ? err.message : "Channel test failed",
                },
            }));
        } finally {
            setTestingIds((prev) => {
                const next = new Set(prev);
                next.delete(botId);
                return next;
            });
        }
    };

    const handleConfirmDelete = async (botId: string): Promise<void> => {
        if (busyDeleteId === botId) {
            return;
        }
        setBusyDeleteId(botId);
        try {
            await onDeleteBot(botId);
            setConfirmDeleteId(undefined);
            if (draft?.id === botId) {
                setDraft(null);
            }
        } finally {
            setBusyDeleteId(undefined);
        }
    };

    return (
        <section className="bots-view" aria-label="Bots and channels hub" data-testid="bots-view">
            {/* Sticky Header Bar */}
            <header className="bots-header">
                <div className="bots-header-left">
                    {onOpenMobileSidebar !== undefined ? (
                        <Button
                            variant="ghost"
                            size="icon"
                            className="mobile-only bots-mobile-menu-btn"
                            aria-label="Open sidebar"
                            onClick={onOpenMobileSidebar}
                        >
                            <MenuIcon size={16} />
                        </Button>
                    ) : null}

                    <div className="bots-title-group">
                        <BotIcon size={16} className="bots-title-icon" />
                        <h1 className="bots-title">Bots &amp; Channels</h1>
                        <Badge
                            variant={runningCount > 0 ? "emerald" : "neutral"}
                            size="xs"
                            className="tabular-nums"
                        >
                            {runningCount} running
                        </Badge>
                    </div>
                </div>

                <div className="bots-header-right">
                    {onBackToThreads !== undefined ? (
                        <Button variant="ghost" size="sm" onClick={onBackToThreads}>
                            Threads
                        </Button>
                    ) : null}
                    {activeTab === "sessions" ? (
                        <Button
                            variant="primary"
                            size="sm"
                            data-testid="new-bot-session-btn"
                            onClick={openSessionCreator}
                        >
                            <PlusIcon size={14} />
                            <span>New Bot Session</span>
                        </Button>
                    ) : (
                        <Button
                            variant="primary"
                            size="sm"
                            data-testid="add-channel-btn"
                            onClick={() => openCreateEditor()}
                        >
                            <PlusIcon size={14} />
                            <span>Add Channel</span>
                        </Button>
                    )}
                </div>
            </header>

            {/* Top Tab Switcher */}
            <div className="bots-tabs-strip">
                <div className="bots-tabs-inner" role="tablist" aria-label="Bots hub views">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={activeTab === "sessions"}
                        data-testid="bots-tab-sessions"
                        className={`bots-tab-btn${activeTab === "sessions" ? " bots-tab-btn--active" : ""}`}
                        onClick={() => setActiveTab("sessions")}
                    >
                        <BotIcon size={13} />
                        <span>Bot Sessions</span>
                        <span className="bots-tab-count tabular-nums">{botSessions.length}</span>
                    </button>

                    <button
                        type="button"
                        role="tab"
                        aria-selected={activeTab === "channels"}
                        data-testid="bots-tab-channels"
                        className={`bots-tab-btn${activeTab === "channels" ? " bots-tab-btn--active" : ""}`}
                        onClick={() => setActiveTab("channels")}
                    >
                        <LinkIcon size={13} />
                        <span>Channels</span>
                        <span className="bots-tab-count tabular-nums">{bots.length}</span>
                    </button>
                </div>
            </div>

            <div className="bots-scroll">
                <div className="bots-container">
                    {activeTab === "sessions" ? (
                        <>
                            {/* Inline New Bot Session Creator */}
                            {sessionCreatorOpen ? (
                                <section
                                    ref={sessionCreatorRef}
                                    className="bots-editor-card"
                                    aria-label="Create bot session"
                                    data-testid="bot-session-creator"
                                >
                                    <div className="bots-editor-header">
                                        <div className="bots-editor-title-wrap">
                                            <h2 className="bots-editor-title">New Bot Session</h2>
                                            <Badge variant="violet" size="xs">
                                                Persistent Session
                                            </Badge>
                                        </div>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            aria-label="Close bot session form"
                                            onClick={() => setSessionCreatorOpen(false)}
                                        >
                                            <XIcon size={14} />
                                        </Button>
                                    </div>

                                    <form
                                        className="bots-editor-form"
                                        onSubmit={(e) => void handleCreateSession(e)}
                                    >
                                        {sessionCreateError !== undefined ? (
                                            <div className="bots-form-error" role="alert">
                                                {sessionCreateError}
                                            </div>
                                        ) : null}

                                        <div className="bots-form-grid">
                                            <label className="bots-field">
                                                <span className="bots-field-label">Bot Name *</span>
                                                <Input
                                                    size="sm"
                                                    required
                                                    placeholder="e.g. Release Monitor Bot"
                                                    value={sessionDraft.name}
                                                    onChange={(e) =>
                                                        setSessionDraft((prev) => ({
                                                            ...prev,
                                                            name: e.target.value,
                                                        }))
                                                    }
                                                />
                                            </label>

                                            <label className="bots-field">
                                                <span className="bots-field-label">
                                                    Description
                                                </span>
                                                <Input
                                                    size="sm"
                                                    placeholder="e.g. Watches CI runs and notifies ops"
                                                    value={sessionDraft.description}
                                                    onChange={(e) =>
                                                        setSessionDraft((prev) => ({
                                                            ...prev,
                                                            description: e.target.value,
                                                        }))
                                                    }
                                                />
                                            </label>

                                            <label className="bots-field bots-field--span2">
                                                <span className="bots-field-label">
                                                    System Prompt / Persona
                                                </span>
                                                <textarea
                                                    className="bots-textarea"
                                                    rows={3}
                                                    placeholder="You are an autonomous assistant responsible for..."
                                                    value={sessionDraft.systemPrompt}
                                                    onChange={(e) =>
                                                        setSessionDraft((prev) => ({
                                                            ...prev,
                                                            systemPrompt: e.target.value,
                                                        }))
                                                    }
                                                />
                                            </label>

                                            <div className="bots-field">
                                                <span className="bots-field-label">Project</span>
                                                <PopoverMenu
                                                    value={sessionDraft.projectId}
                                                    options={sessionProjectOptions}
                                                    ariaLabel="Bot session project"
                                                    onChange={(val) =>
                                                        setSessionDraft((prev) => ({
                                                            ...prev,
                                                            projectId: val,
                                                        }))
                                                    }
                                                />
                                            </div>

                                            <div className="bots-field">
                                                <span className="bots-field-label">Driver</span>
                                                <PopoverMenu
                                                    value={sessionDraft.driverInstanceId}
                                                    options={driverOptions}
                                                    ariaLabel="Bot session driver"
                                                    onChange={(val) =>
                                                        setSessionDraft((prev) => ({
                                                            ...prev,
                                                            driverInstanceId: val,
                                                            model: "",
                                                        }))
                                                    }
                                                />
                                            </div>

                                            {sessionDriverModels.length > 0 ? (
                                                <div className="bots-field">
                                                    <span className="bots-field-label">Model</span>
                                                    <PopoverMenu
                                                        value={sessionDraft.model}
                                                        options={sessionModelOptions}
                                                        ariaLabel="Bot session model"
                                                        onChange={(val) =>
                                                            setSessionDraft((prev) => ({
                                                                ...prev,
                                                                model: val,
                                                            }))
                                                        }
                                                    />
                                                </div>
                                            ) : (
                                                <label className="bots-field">
                                                    <span className="bots-field-label">
                                                        Model (optional)
                                                    </span>
                                                    <Input
                                                        size="sm"
                                                        placeholder="Inherit driver default"
                                                        value={sessionDraft.model}
                                                        onChange={(e) =>
                                                            setSessionDraft((prev) => ({
                                                                ...prev,
                                                                model: e.target.value,
                                                            }))
                                                        }
                                                    />
                                                </label>
                                            )}

                                            <div className="bots-field">
                                                <span className="bots-field-label">
                                                    Approval Profile
                                                </span>
                                                <PopoverMenu
                                                    value={sessionDraft.approvalProfile}
                                                    options={permissionOptions}
                                                    ariaLabel="Bot session approval profile"
                                                    onChange={(val) =>
                                                        setSessionDraft((prev) => ({
                                                            ...prev,
                                                            approvalProfile: val as
                                                                "" | ApprovalProfile,
                                                        }))
                                                    }
                                                />
                                            </div>

                                            <div className="bots-field">
                                                <span className="bots-field-label">
                                                    Execution Mode
                                                </span>
                                                <PopoverMenu
                                                    value={sessionDraft.executionMode}
                                                    options={executionModeOptions}
                                                    ariaLabel="Bot session execution mode"
                                                    onChange={(val) =>
                                                        setSessionDraft((prev) => ({
                                                            ...prev,
                                                            executionMode: val as
                                                                "" | ExecutionMode,
                                                        }))
                                                    }
                                                />
                                            </div>
                                        </div>

                                        <div className="bots-editor-footer">
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                disabled={creatingSession}
                                                onClick={() => setSessionCreatorOpen(false)}
                                            >
                                                Cancel
                                            </Button>
                                            <Button
                                                type="submit"
                                                variant="primary"
                                                size="sm"
                                                disabled={creatingSession}
                                            >
                                                {creatingSession
                                                    ? "Creating..."
                                                    : "Create Bot Session"}
                                            </Button>
                                        </div>
                                    </form>
                                </section>
                            ) : null}

                            {/* Helpful CTA banner if no global channels are configured yet */}
                            {bots.length === 0 && botSessions.length > 0 ? (
                                <div
                                    className="bots-hint-banner"
                                    data-testid="bots-no-channels-cta"
                                >
                                    <div className="bots-hint-banner-copy">
                                        <LinkIcon size={14} />
                                        <span>
                                            No channels configured yet. Add Telegram, Webhook, or
                                            other connectors to mount them onto your Bot Sessions.
                                        </span>
                                    </div>
                                    <Button
                                        variant="secondary"
                                        size="xs"
                                        onClick={() => setActiveTab("channels")}
                                    >
                                        Configure Channels
                                    </Button>
                                </div>
                            ) : null}

                            {/* Bot Sessions List */}
                            <section className="bots-section" aria-label="Bot sessions">
                                <div className="bots-section-head">
                                    <h2 className="bots-section-title">Bot Sessions</h2>
                                    <span className="bots-section-count tabular-nums">
                                        {botSessions.length}
                                    </span>
                                </div>

                                {botSessions.length === 0 ? (
                                    <div
                                        className="bots-empty"
                                        data-testid="bot-sessions-empty-state"
                                    >
                                        <div className="bots-empty-icon">
                                            <BotIcon size={22} />
                                        </div>
                                        <h3 className="bots-empty-title">No Bot Sessions yet</h3>
                                        <p className="bots-empty-desc">
                                            A Bot is a persistent session with its own persona,
                                            schedules or HTTP callback triggers, and one or more
                                            mounted messaging channels.
                                        </p>
                                        <div className="bots-empty-actions">
                                            <Button
                                                variant="primary"
                                                size="sm"
                                                onClick={openSessionCreator}
                                            >
                                                <PlusIcon size={14} />
                                                <span>New Bot Session</span>
                                            </Button>
                                            {bots.length === 0 ? (
                                                <Button
                                                    variant="secondary"
                                                    size="sm"
                                                    onClick={() => setActiveTab("channels")}
                                                >
                                                    <LinkIcon size={13} />
                                                    <span>Configure Channels</span>
                                                </Button>
                                            ) : null}
                                        </div>
                                    </div>
                                ) : (
                                    <div className="bots-sessions-list">
                                        {botSessions.map((thread) => {
                                            const proj = projectById.get(thread.projectId);
                                            const threadTriggers =
                                                triggersByThreadId.get(thread.id) ?? [];
                                            const threadBindings =
                                                bindingsByThreadId.get(thread.id) ?? [];
                                            const activeTriggersCount = threadTriggers.filter(
                                                (t) => t.enabled,
                                            ).length;
                                            const isExpanded = expandedSessionId === thread.id;
                                            const displayName =
                                                thread.botPersona?.name !== undefined &&
                                                thread.botPersona.name.trim().length > 0
                                                    ? thread.botPersona.name
                                                    : thread.title;
                                            const persona = getPersonaDraft(thread);

                                            return (
                                                <article
                                                    key={thread.id}
                                                    className={`bots-session-card${isExpanded ? " bots-session-card--expanded" : ""}`}
                                                    data-testid={`bot-session-card-${thread.id}`}
                                                >
                                                    <div className="bots-session-header">
                                                        <button
                                                            type="button"
                                                            className="bots-session-toggle"
                                                            aria-expanded={isExpanded}
                                                            data-testid={`bot-session-toggle-${thread.id}`}
                                                            onClick={() =>
                                                                setExpandedSessionId((prev) =>
                                                                    prev === thread.id
                                                                        ? undefined
                                                                        : thread.id,
                                                                )
                                                            }
                                                        >
                                                            <span
                                                                className={getRunStateDotClass(
                                                                    thread.runState,
                                                                )}
                                                                title={`State: ${thread.runState}`}
                                                            />
                                                            <div className="bots-session-summary">
                                                                <div className="bots-session-title-row">
                                                                    <span className="bots-session-name">
                                                                        {displayName}
                                                                    </span>
                                                                    {proj !== undefined ? (
                                                                        <Badge
                                                                            variant="neutral"
                                                                            size="xs"
                                                                        >
                                                                            {proj.name}
                                                                        </Badge>
                                                                    ) : null}
                                                                    {threadBindings.map(
                                                                        (binding) => {
                                                                            const ch = botById.get(
                                                                                binding.channelId,
                                                                            );
                                                                            const chLabel =
                                                                                ch !== undefined
                                                                                    ? formatAdapterKindLabel(
                                                                                          ch.config
                                                                                              .kind,
                                                                                          botAdapters,
                                                                                      )
                                                                                    : (binding.label ??
                                                                                      binding.channelId);
                                                                            return (
                                                                                <Badge
                                                                                    key={binding.id}
                                                                                    variant="blue"
                                                                                    size="xs"
                                                                                >
                                                                                    {chLabel}
                                                                                </Badge>
                                                                            );
                                                                        },
                                                                    )}
                                                                    <Badge
                                                                        variant={
                                                                            activeTriggersCount > 0
                                                                                ? "emerald"
                                                                                : "neutral"
                                                                        }
                                                                        size="xs"
                                                                        className="tabular-nums"
                                                                    >
                                                                        {activeTriggersCount}{" "}
                                                                        {activeTriggersCount === 1
                                                                            ? "trigger"
                                                                            : "triggers"}
                                                                    </Badge>
                                                                </div>
                                                                {thread.botPersona?.description !==
                                                                    undefined &&
                                                                thread.botPersona.description.trim()
                                                                    .length > 0 ? (
                                                                    <span className="bots-session-desc">
                                                                        {
                                                                            thread.botPersona
                                                                                .description
                                                                        }
                                                                    </span>
                                                                ) : null}
                                                            </div>
                                                        </button>

                                                        <div className="bots-session-header-actions">
                                                            <span className="bots-thread-time tabular-nums">
                                                                {formatRelativeTime(
                                                                    thread.lastActivity ??
                                                                        thread.updatedAt,
                                                                )}
                                                            </span>
                                                            <Button
                                                                variant="secondary"
                                                                size="xs"
                                                                data-testid={`open-bot-chat-${thread.id}`}
                                                                onClick={() =>
                                                                    onSelectThread(thread.id)
                                                                }
                                                            >
                                                                <MessageSquareIcon size={12} />
                                                                <span>Open Chat</span>
                                                            </Button>
                                                            <button
                                                                type="button"
                                                                className="bots-session-chevron-btn"
                                                                aria-label={
                                                                    isExpanded
                                                                        ? `Collapse ${displayName}`
                                                                        : `Expand ${displayName}`
                                                                }
                                                                onClick={() =>
                                                                    setExpandedSessionId((prev) =>
                                                                        prev === thread.id
                                                                            ? undefined
                                                                            : thread.id,
                                                                    )
                                                                }
                                                            >
                                                                {isExpanded ? (
                                                                    <ChevronDownIcon size={14} />
                                                                ) : (
                                                                    <ChevronRightIcon size={14} />
                                                                )}
                                                            </button>
                                                        </div>
                                                    </div>

                                                    {isExpanded ? (
                                                        <div
                                                            className="bots-session-body"
                                                            data-testid={`bot-session-detail-${thread.id}`}
                                                        >
                                                            {/* 1. Persona & Prompt */}
                                                            <div className="bots-subcard">
                                                                <div className="bots-subcard-head">
                                                                    <div className="bots-subcard-title-wrap">
                                                                        <BotIcon size={13} />
                                                                        <h3 className="bots-subcard-title">
                                                                            Persona &amp; Prompt
                                                                        </h3>
                                                                    </div>
                                                                    <Switch
                                                                        checked={persona.enabled}
                                                                        ariaLabel={`Enable persona for ${displayName}`}
                                                                        onChange={(checked) =>
                                                                            updatePersonaDraft(
                                                                                thread,
                                                                                {
                                                                                    enabled:
                                                                                        checked,
                                                                                },
                                                                            )
                                                                        }
                                                                    />
                                                                </div>

                                                                <div className="bots-form-grid">
                                                                    <label className="bots-field">
                                                                        <span className="bots-field-label">
                                                                            Bot Name
                                                                        </span>
                                                                        <Input
                                                                            size="sm"
                                                                            value={persona.name}
                                                                            onChange={(e) =>
                                                                                updatePersonaDraft(
                                                                                    thread,
                                                                                    {
                                                                                        name: e
                                                                                            .target
                                                                                            .value,
                                                                                    },
                                                                                )
                                                                            }
                                                                        />
                                                                    </label>

                                                                    <label className="bots-field">
                                                                        <span className="bots-field-label">
                                                                            Description
                                                                        </span>
                                                                        <Input
                                                                            size="sm"
                                                                            placeholder="Short summary of this bot's role"
                                                                            value={
                                                                                persona.description
                                                                            }
                                                                            onChange={(e) =>
                                                                                updatePersonaDraft(
                                                                                    thread,
                                                                                    {
                                                                                        description:
                                                                                            e.target
                                                                                                .value,
                                                                                    },
                                                                                )
                                                                            }
                                                                        />
                                                                    </label>

                                                                    <label className="bots-field bots-field--span2">
                                                                        <span className="bots-field-label">
                                                                            System Prompt
                                                                        </span>
                                                                        <textarea
                                                                            className="bots-textarea"
                                                                            rows={3}
                                                                            placeholder="Instructions injected into every turn of this bot session..."
                                                                            value={
                                                                                persona.systemPrompt
                                                                            }
                                                                            onChange={(e) =>
                                                                                updatePersonaDraft(
                                                                                    thread,
                                                                                    {
                                                                                        systemPrompt:
                                                                                            e.target
                                                                                                .value,
                                                                                    },
                                                                                )
                                                                            }
                                                                        />
                                                                    </label>
                                                                </div>

                                                                <div className="bots-subcard-footer">
                                                                    {savedPersonaId ===
                                                                    thread.id ? (
                                                                        <span className="bots-saved-hint">
                                                                            <CheckIcon size={12} />
                                                                            <span>Saved</span>
                                                                        </span>
                                                                    ) : null}
                                                                    <Button
                                                                        variant="secondary"
                                                                        size="xs"
                                                                        disabled={
                                                                            savingPersonaId ===
                                                                                thread.id ||
                                                                            onUpdateThreadBot ===
                                                                                undefined
                                                                        }
                                                                        onClick={() =>
                                                                            void handleSavePersona(
                                                                                thread,
                                                                            )
                                                                        }
                                                                    >
                                                                        {savingPersonaId ===
                                                                        thread.id
                                                                            ? "Saving..."
                                                                            : "Save Persona"}
                                                                    </Button>
                                                                </div>
                                                            </div>

                                                            {/* 2. Mounted Channels */}
                                                            <div className="bots-subcard">
                                                                <div className="bots-subcard-head">
                                                                    <div className="bots-subcard-title-wrap">
                                                                        <LinkIcon size={13} />
                                                                        <h3 className="bots-subcard-title">
                                                                            Mounted Channels
                                                                        </h3>
                                                                        <span className="bots-section-count tabular-nums">
                                                                            {threadBindings.length}
                                                                        </span>
                                                                    </div>
                                                                    <Button
                                                                        variant="secondary"
                                                                        size="xs"
                                                                        data-testid={`mount-channel-btn-${thread.id}`}
                                                                        onClick={() =>
                                                                            openMountForm(thread.id)
                                                                        }
                                                                    >
                                                                        <PlusIcon size={12} />
                                                                        <span>Mount Channel</span>
                                                                    </Button>
                                                                </div>

                                                                {mountOpenThreadId === thread.id ? (
                                                                    bots.length === 0 ? (
                                                                        <div className="bots-inline-note">
                                                                            <span>
                                                                                No global channels
                                                                                configured yet.
                                                                            </span>
                                                                            <Button
                                                                                variant="secondary"
                                                                                size="xs"
                                                                                onClick={() =>
                                                                                    setActiveTab(
                                                                                        "channels",
                                                                                    )
                                                                                }
                                                                            >
                                                                                Go to Channels
                                                                            </Button>
                                                                        </div>
                                                                    ) : (
                                                                        <form
                                                                            className="bots-inline-form"
                                                                            data-testid={`mount-channel-form-${thread.id}`}
                                                                            onSubmit={(e) =>
                                                                                void handleSubmitMountChannel(
                                                                                    e,
                                                                                    thread.id,
                                                                                )
                                                                            }
                                                                        >
                                                                            {mountError !==
                                                                            undefined ? (
                                                                                <div
                                                                                    className="bots-form-error"
                                                                                    role="alert"
                                                                                >
                                                                                    {mountError}
                                                                                </div>
                                                                            ) : null}

                                                                            <div className="bots-form-grid">
                                                                                <div className="bots-field">
                                                                                    <span className="bots-field-label">
                                                                                        Channel *
                                                                                    </span>
                                                                                    <PopoverMenu
                                                                                        value={
                                                                                            mountDraft.channelId
                                                                                        }
                                                                                        options={
                                                                                            globalChannelOptions
                                                                                        }
                                                                                        ariaLabel="Select channel to mount"
                                                                                        onChange={(
                                                                                            val,
                                                                                        ) =>
                                                                                            setMountDraft(
                                                                                                (
                                                                                                    prev,
                                                                                                ) => ({
                                                                                                    ...prev,
                                                                                                    channelId:
                                                                                                        val,
                                                                                                }),
                                                                                            )
                                                                                        }
                                                                                    />
                                                                                </div>

                                                                                <label className="bots-field">
                                                                                    <span className="bots-field-label">
                                                                                        Label
                                                                                        (optional)
                                                                                    </span>
                                                                                    <Input
                                                                                        size="sm"
                                                                                        placeholder="e.g. Ops Group"
                                                                                        value={
                                                                                            mountDraft.label
                                                                                        }
                                                                                        onChange={(
                                                                                            e,
                                                                                        ) =>
                                                                                            setMountDraft(
                                                                                                (
                                                                                                    prev,
                                                                                                ) => ({
                                                                                                    ...prev,
                                                                                                    label: e
                                                                                                        .target
                                                                                                        .value,
                                                                                                }),
                                                                                            )
                                                                                        }
                                                                                    />
                                                                                </label>

                                                                                <label className="bots-field">
                                                                                    <span className="bots-field-label">
                                                                                        Target Chat
                                                                                        ID
                                                                                    </span>
                                                                                    <Input
                                                                                        size="sm"
                                                                                        className="mono"
                                                                                        placeholder="-100123456 or ops"
                                                                                        value={
                                                                                            mountDraft.targetChatId
                                                                                        }
                                                                                        onChange={(
                                                                                            e,
                                                                                        ) =>
                                                                                            setMountDraft(
                                                                                                (
                                                                                                    prev,
                                                                                                ) => ({
                                                                                                    ...prev,
                                                                                                    targetChatId:
                                                                                                        e
                                                                                                            .target
                                                                                                            .value,
                                                                                                }),
                                                                                            )
                                                                                        }
                                                                                    />
                                                                                </label>

                                                                                <label className="bots-field">
                                                                                    <span className="bots-field-label">
                                                                                        Allowed Chat
                                                                                        IDs
                                                                                    </span>
                                                                                    <Input
                                                                                        size="sm"
                                                                                        className="mono"
                                                                                        placeholder="comma-separated"
                                                                                        value={
                                                                                            mountDraft.allowedChatIdsText
                                                                                        }
                                                                                        onChange={(
                                                                                            e,
                                                                                        ) =>
                                                                                            setMountDraft(
                                                                                                (
                                                                                                    prev,
                                                                                                ) => ({
                                                                                                    ...prev,
                                                                                                    allowedChatIdsText:
                                                                                                        e
                                                                                                            .target
                                                                                                            .value,
                                                                                                }),
                                                                                            )
                                                                                        }
                                                                                    />
                                                                                </label>

                                                                                <div className="bots-field">
                                                                                    <span className="bots-field-label">
                                                                                        Reply Mode
                                                                                    </span>
                                                                                    <PopoverMenu
                                                                                        value={
                                                                                            mountDraft.replyMode
                                                                                        }
                                                                                        options={
                                                                                            replyModeOptions
                                                                                        }
                                                                                        ariaLabel="Channel reply mode"
                                                                                        onChange={(
                                                                                            val,
                                                                                        ) =>
                                                                                            setMountDraft(
                                                                                                (
                                                                                                    prev,
                                                                                                ) => ({
                                                                                                    ...prev,
                                                                                                    replyMode:
                                                                                                        val as ChannelReplyMode,
                                                                                                }),
                                                                                            )
                                                                                        }
                                                                                    />
                                                                                </div>

                                                                                <div className="bots-field bots-check-inline-group">
                                                                                    <label className="bots-inline-check">
                                                                                        <input
                                                                                            type="checkbox"
                                                                                            checked={
                                                                                                mountDraft.inboundEnabled
                                                                                            }
                                                                                            onChange={(
                                                                                                e,
                                                                                            ) =>
                                                                                                setMountDraft(
                                                                                                    (
                                                                                                        prev,
                                                                                                    ) => ({
                                                                                                        ...prev,
                                                                                                        inboundEnabled:
                                                                                                            e
                                                                                                                .target
                                                                                                                .checked,
                                                                                                    }),
                                                                                                )
                                                                                            }
                                                                                        />
                                                                                        <span>
                                                                                            Inbound
                                                                                        </span>
                                                                                    </label>
                                                                                    <label className="bots-inline-check">
                                                                                        <input
                                                                                            type="checkbox"
                                                                                            checked={
                                                                                                mountDraft.outboundEnabled
                                                                                            }
                                                                                            onChange={(
                                                                                                e,
                                                                                            ) =>
                                                                                                setMountDraft(
                                                                                                    (
                                                                                                        prev,
                                                                                                    ) => ({
                                                                                                        ...prev,
                                                                                                        outboundEnabled:
                                                                                                            e
                                                                                                                .target
                                                                                                                .checked,
                                                                                                    }),
                                                                                                )
                                                                                            }
                                                                                        />
                                                                                        <span>
                                                                                            Outbound
                                                                                        </span>
                                                                                    </label>
                                                                                </div>
                                                                            </div>

                                                                            <div className="bots-subcard-footer">
                                                                                <Button
                                                                                    variant="ghost"
                                                                                    size="xs"
                                                                                    disabled={
                                                                                        savingMount
                                                                                    }
                                                                                    onClick={() =>
                                                                                        setMountOpenThreadId(
                                                                                            undefined,
                                                                                        )
                                                                                    }
                                                                                >
                                                                                    Cancel
                                                                                </Button>
                                                                                <Button
                                                                                    type="submit"
                                                                                    variant="primary"
                                                                                    size="xs"
                                                                                    disabled={
                                                                                        savingMount
                                                                                    }
                                                                                >
                                                                                    {savingMount
                                                                                        ? "Mounting..."
                                                                                        : "Save Binding"}
                                                                                </Button>
                                                                            </div>
                                                                        </form>
                                                                    )
                                                                ) : null}

                                                                {threadBindings.length === 0 ? (
                                                                    <div className="bots-subcard-empty">
                                                                        No channels mounted to this
                                                                        session yet.
                                                                    </div>
                                                                ) : (
                                                                    <div className="bots-bindings-list">
                                                                        {threadBindings.map(
                                                                            (binding) => {
                                                                                const ch =
                                                                                    botById.get(
                                                                                        binding.channelId,
                                                                                    );
                                                                                const chName =
                                                                                    ch?.config
                                                                                        .name ??
                                                                                    binding.channelId;
                                                                                const chKindLabel =
                                                                                    ch !== undefined
                                                                                        ? formatAdapterKindLabel(
                                                                                              ch
                                                                                                  .config
                                                                                                  .kind,
                                                                                              botAdapters,
                                                                                          )
                                                                                        : "Channel";
                                                                                return (
                                                                                    <div
                                                                                        key={
                                                                                            binding.id
                                                                                        }
                                                                                        className="bots-binding-row"
                                                                                        data-testid={`binding-row-${binding.id}`}
                                                                                    >
                                                                                        <div className="bots-binding-info">
                                                                                            <div className="bots-binding-top">
                                                                                                <span className="bots-binding-name">
                                                                                                    {binding.label ??
                                                                                                        chName}
                                                                                                </span>
                                                                                                <Badge
                                                                                                    variant="blue"
                                                                                                    size="xs"
                                                                                                >
                                                                                                    {
                                                                                                        chKindLabel
                                                                                                    }
                                                                                                </Badge>
                                                                                                <Badge
                                                                                                    variant="neutral"
                                                                                                    size="xs"
                                                                                                >
                                                                                                    {binding.replyMode ===
                                                                                                    "explicit_only"
                                                                                                        ? "Explicit"
                                                                                                        : "Fallback"}
                                                                                                </Badge>
                                                                                                {binding.inboundEnabled ? (
                                                                                                    <Badge
                                                                                                        variant="emerald"
                                                                                                        size="xs"
                                                                                                    >
                                                                                                        In
                                                                                                    </Badge>
                                                                                                ) : null}
                                                                                                {binding.outboundEnabled ? (
                                                                                                    <Badge
                                                                                                        variant="violet"
                                                                                                        size="xs"
                                                                                                    >
                                                                                                        Out
                                                                                                    </Badge>
                                                                                                ) : null}
                                                                                            </div>
                                                                                            <div className="bots-binding-meta mono">
                                                                                                {binding.label !==
                                                                                                undefined ? (
                                                                                                    <span>
                                                                                                        {
                                                                                                            chName
                                                                                                        }
                                                                                                    </span>
                                                                                                ) : null}
                                                                                                {binding.targetChatId !==
                                                                                                undefined ? (
                                                                                                    <span>
                                                                                                        chat:{" "}
                                                                                                        {
                                                                                                            binding.targetChatId
                                                                                                        }
                                                                                                    </span>
                                                                                                ) : null}
                                                                                                {binding.allowedChatIds !==
                                                                                                    undefined &&
                                                                                                binding
                                                                                                    .allowedChatIds
                                                                                                    .length >
                                                                                                    0 ? (
                                                                                                    <span>
                                                                                                        allow:{" "}
                                                                                                        {binding.allowedChatIds.join(
                                                                                                            ", ",
                                                                                                        )}
                                                                                                    </span>
                                                                                                ) : null}
                                                                                            </div>
                                                                                        </div>
                                                                                        {onDeleteChannelBinding !==
                                                                                        undefined ? (
                                                                                            <Button
                                                                                                variant="ghost"
                                                                                                size="xs"
                                                                                                className="bots-delete-btn"
                                                                                                aria-label={`Remove binding ${binding.label ?? chName}`}
                                                                                                onClick={() =>
                                                                                                    void onDeleteChannelBinding(
                                                                                                        binding.id,
                                                                                                    )
                                                                                                }
                                                                                            >
                                                                                                <TrashIcon
                                                                                                    size={
                                                                                                        11
                                                                                                    }
                                                                                                />
                                                                                                <span>
                                                                                                    Remove
                                                                                                </span>
                                                                                            </Button>
                                                                                        ) : null}
                                                                                    </div>
                                                                                );
                                                                            },
                                                                        )}
                                                                    </div>
                                                                )}
                                                            </div>

                                                            {/* 3. Triggers (Schedules, Timers, Callbacks & Event Watchers) */}
                                                            <div className="bots-subcard">
                                                                <div className="bots-subcard-head">
                                                                    <div className="bots-subcard-title-wrap">
                                                                        <ZapIcon size={13} />
                                                                        <h3 className="bots-subcard-title">
                                                                            Triggers
                                                                        </h3>
                                                                        <span className="bots-section-count tabular-nums">
                                                                            {threadTriggers.length}
                                                                        </span>
                                                                    </div>
                                                                    <Button
                                                                        variant="secondary"
                                                                        size="xs"
                                                                        data-testid={`add-trigger-btn-${thread.id}`}
                                                                        onClick={() =>
                                                                            openTriggerForm(
                                                                                thread.id,
                                                                            )
                                                                        }
                                                                    >
                                                                        <PlusIcon size={12} />
                                                                        <span>Add Trigger</span>
                                                                    </Button>
                                                                </div>

                                                                {triggerFormThreadId ===
                                                                thread.id ? (
                                                                    <form
                                                                        className="bots-inline-form"
                                                                        data-testid={`add-trigger-form-${thread.id}`}
                                                                        onSubmit={(e) =>
                                                                            void handleSubmitTrigger(
                                                                                e,
                                                                                thread.id,
                                                                            )
                                                                        }
                                                                    >
                                                                        {triggerError !==
                                                                        undefined ? (
                                                                            <div
                                                                                className="bots-form-error"
                                                                                role="alert"
                                                                            >
                                                                                {triggerError}
                                                                            </div>
                                                                        ) : null}

                                                                        <div
                                                                            className="bots-preset-row"
                                                                            role="group"
                                                                            aria-label="Trigger preset"
                                                                        >
                                                                            {(
                                                                                [
                                                                                    {
                                                                                        id: "cron",
                                                                                        label: "Cron Schedule",
                                                                                    },
                                                                                    {
                                                                                        id: "timer",
                                                                                        label: "One-shot Timer",
                                                                                    },
                                                                                    {
                                                                                        id: "callback",
                                                                                        label: "HTTP Callback",
                                                                                    },
                                                                                    {
                                                                                        id: "watcher",
                                                                                        label: "Task / Agent Watcher",
                                                                                    },
                                                                                ] as const
                                                                            ).map((preset) => (
                                                                                <button
                                                                                    key={preset.id}
                                                                                    type="button"
                                                                                    aria-pressed={
                                                                                        triggerDraft.preset ===
                                                                                        preset.id
                                                                                    }
                                                                                    className={`bots-preset-btn${
                                                                                        triggerDraft.preset ===
                                                                                        preset.id
                                                                                            ? " bots-preset-btn--active"
                                                                                            : ""
                                                                                    }`}
                                                                                    onClick={() =>
                                                                                        handleSelectTriggerPreset(
                                                                                            preset.id,
                                                                                        )
                                                                                    }
                                                                                >
                                                                                    {preset.label}
                                                                                </button>
                                                                            ))}
                                                                        </div>

                                                                        <div className="bots-form-grid">
                                                                            <label className="bots-field">
                                                                                <span className="bots-field-label">
                                                                                    Label *
                                                                                </span>
                                                                                <Input
                                                                                    size="sm"
                                                                                    required
                                                                                    placeholder={
                                                                                        triggerDraft.preset ===
                                                                                        "cron"
                                                                                            ? "e.g. Morning Standup Digest"
                                                                                            : triggerDraft.preset ===
                                                                                                "callback"
                                                                                              ? "e.g. GitHub Deploy Hook"
                                                                                              : "e.g. Build Completion Check"
                                                                                    }
                                                                                    value={
                                                                                        triggerDraft.label
                                                                                    }
                                                                                    onChange={(e) =>
                                                                                        setTriggerDraft(
                                                                                            (
                                                                                                prev,
                                                                                            ) => ({
                                                                                                ...prev,
                                                                                                label: e
                                                                                                    .target
                                                                                                    .value,
                                                                                            }),
                                                                                        )
                                                                                    }
                                                                                />
                                                                            </label>

                                                                            {triggerDraft.preset ===
                                                                            "cron" ? (
                                                                                <label className="bots-field">
                                                                                    <span className="bots-field-label">
                                                                                        Cron
                                                                                        Expression *
                                                                                    </span>
                                                                                    <Input
                                                                                        size="sm"
                                                                                        className="mono"
                                                                                        placeholder="0 9 * * *"
                                                                                        value={
                                                                                            triggerDraft.cron
                                                                                        }
                                                                                        onChange={(
                                                                                            e,
                                                                                        ) =>
                                                                                            setTriggerDraft(
                                                                                                (
                                                                                                    prev,
                                                                                                ) => ({
                                                                                                    ...prev,
                                                                                                    cron: e
                                                                                                        .target
                                                                                                        .value,
                                                                                                }),
                                                                                            )
                                                                                        }
                                                                                    />
                                                                                </label>
                                                                            ) : null}

                                                                            {triggerDraft.preset ===
                                                                            "timer" ? (
                                                                                <div className="bots-field">
                                                                                    <span className="bots-field-label">
                                                                                        Timer Target
                                                                                    </span>
                                                                                    <div className="bots-timer-row">
                                                                                        <select
                                                                                            className="bots-native-select"
                                                                                            aria-label="Timer mode"
                                                                                            value={
                                                                                                triggerDraft.timerMode
                                                                                            }
                                                                                            onChange={(
                                                                                                e,
                                                                                            ) =>
                                                                                                setTriggerDraft(
                                                                                                    (
                                                                                                        prev,
                                                                                                    ) => ({
                                                                                                        ...prev,
                                                                                                        timerMode:
                                                                                                            e
                                                                                                                .target
                                                                                                                .value as
                                                                                                                | "after"
                                                                                                                | "at",
                                                                                                    }),
                                                                                                )
                                                                                            }
                                                                                        >
                                                                                            <option value="after">
                                                                                                After
                                                                                                delay
                                                                                            </option>
                                                                                            <option value="at">
                                                                                                At
                                                                                                ISO
                                                                                                time
                                                                                            </option>
                                                                                        </select>
                                                                                        {triggerDraft.timerMode ===
                                                                                        "after" ? (
                                                                                            <>
                                                                                                <Input
                                                                                                    size="sm"
                                                                                                    type="number"
                                                                                                    min={
                                                                                                        1
                                                                                                    }
                                                                                                    aria-label="Timer delay amount"
                                                                                                    value={
                                                                                                        triggerDraft.afterAmount
                                                                                                    }
                                                                                                    onChange={(
                                                                                                        e,
                                                                                                    ) =>
                                                                                                        setTriggerDraft(
                                                                                                            (
                                                                                                                prev,
                                                                                                            ) => ({
                                                                                                                ...prev,
                                                                                                                afterAmount:
                                                                                                                    e
                                                                                                                        .target
                                                                                                                        .value,
                                                                                                            }),
                                                                                                        )
                                                                                                    }
                                                                                                />
                                                                                                <select
                                                                                                    className="bots-native-select"
                                                                                                    aria-label="Timer delay unit"
                                                                                                    value={
                                                                                                        triggerDraft.afterUnit
                                                                                                    }
                                                                                                    onChange={(
                                                                                                        e,
                                                                                                    ) =>
                                                                                                        setTriggerDraft(
                                                                                                            (
                                                                                                                prev,
                                                                                                            ) => ({
                                                                                                                ...prev,
                                                                                                                afterUnit:
                                                                                                                    e
                                                                                                                        .target
                                                                                                                        .value as
                                                                                                                        | "s"
                                                                                                                        | "m"
                                                                                                                        | "h",
                                                                                                            }),
                                                                                                        )
                                                                                                    }
                                                                                                >
                                                                                                    <option value="s">
                                                                                                        sec
                                                                                                    </option>
                                                                                                    <option value="m">
                                                                                                        min
                                                                                                    </option>
                                                                                                    <option value="h">
                                                                                                        hr
                                                                                                    </option>
                                                                                                </select>
                                                                                            </>
                                                                                        ) : (
                                                                                            <Input
                                                                                                size="sm"
                                                                                                className="mono"
                                                                                                placeholder="2026-12-26T18:00:00Z"
                                                                                                aria-label="Target ISO time"
                                                                                                value={
                                                                                                    triggerDraft.atIso
                                                                                                }
                                                                                                onChange={(
                                                                                                    e,
                                                                                                ) =>
                                                                                                    setTriggerDraft(
                                                                                                        (
                                                                                                            prev,
                                                                                                        ) => ({
                                                                                                            ...prev,
                                                                                                            atIso: e
                                                                                                                .target
                                                                                                                .value,
                                                                                                        }),
                                                                                                    )
                                                                                                }
                                                                                            />
                                                                                        )}
                                                                                    </div>
                                                                                </div>
                                                                            ) : null}

                                                                            {triggerDraft.preset ===
                                                                            "callback" ? (
                                                                                <>
                                                                                    <label className="bots-field">
                                                                                        <span className="bots-field-label">
                                                                                            Callback
                                                                                            ID *
                                                                                        </span>
                                                                                        <Input
                                                                                            size="sm"
                                                                                            className="mono"
                                                                                            placeholder="deploy-hook"
                                                                                            value={
                                                                                                triggerDraft.callbackId
                                                                                            }
                                                                                            onChange={(
                                                                                                e,
                                                                                            ) =>
                                                                                                setTriggerDraft(
                                                                                                    (
                                                                                                        prev,
                                                                                                    ) => ({
                                                                                                        ...prev,
                                                                                                        callbackId:
                                                                                                            e
                                                                                                                .target
                                                                                                                .value,
                                                                                                    }),
                                                                                                )
                                                                                            }
                                                                                        />
                                                                                    </label>
                                                                                    <label className="bots-field">
                                                                                        <span className="bots-field-label">
                                                                                            Callback
                                                                                            Secret
                                                                                            (optional)
                                                                                        </span>
                                                                                        <Input
                                                                                            size="sm"
                                                                                            className="mono"
                                                                                            autoComplete="off"
                                                                                            placeholder="ENV_VAR or shared secret"
                                                                                            value={
                                                                                                triggerDraft.callbackSecret
                                                                                            }
                                                                                            onChange={(
                                                                                                e,
                                                                                            ) =>
                                                                                                setTriggerDraft(
                                                                                                    (
                                                                                                        prev,
                                                                                                    ) => ({
                                                                                                        ...prev,
                                                                                                        callbackSecret:
                                                                                                            e
                                                                                                                .target
                                                                                                                .value,
                                                                                                    }),
                                                                                                )
                                                                                            }
                                                                                        />
                                                                                    </label>
                                                                                </>
                                                                            ) : null}

                                                                            {triggerDraft.preset ===
                                                                            "watcher" ? (
                                                                                <>
                                                                                    <div className="bots-field">
                                                                                        <span className="bots-field-label">
                                                                                            Watcher
                                                                                            Type
                                                                                        </span>
                                                                                        <select
                                                                                            className="bots-native-select"
                                                                                            aria-label="Watcher type"
                                                                                            value={
                                                                                                triggerDraft.watcherKind
                                                                                            }
                                                                                            onChange={(
                                                                                                e,
                                                                                            ) =>
                                                                                                setTriggerDraft(
                                                                                                    (
                                                                                                        prev,
                                                                                                    ) => ({
                                                                                                        ...prev,
                                                                                                        watcherKind:
                                                                                                            e
                                                                                                                .target
                                                                                                                .value as
                                                                                                                | "task"
                                                                                                                | "agent",
                                                                                                    }),
                                                                                                )
                                                                                            }
                                                                                        >
                                                                                            <option value="task">
                                                                                                Background
                                                                                                Task
                                                                                            </option>
                                                                                            <option value="agent">
                                                                                                Agent
                                                                                                Event
                                                                                            </option>
                                                                                        </select>
                                                                                    </div>

                                                                                    {triggerDraft.watcherKind ===
                                                                                    "task" ? (
                                                                                        <>
                                                                                            <label className="bots-field">
                                                                                                <span className="bots-field-label">
                                                                                                    Task
                                                                                                    ID
                                                                                                    *
                                                                                                </span>
                                                                                                <Input
                                                                                                    size="sm"
                                                                                                    className="mono"
                                                                                                    placeholder="task-123"
                                                                                                    value={
                                                                                                        triggerDraft.taskId
                                                                                                    }
                                                                                                    onChange={(
                                                                                                        e,
                                                                                                    ) =>
                                                                                                        setTriggerDraft(
                                                                                                            (
                                                                                                                prev,
                                                                                                            ) => ({
                                                                                                                ...prev,
                                                                                                                taskId: e
                                                                                                                    .target
                                                                                                                    .value,
                                                                                                            }),
                                                                                                        )
                                                                                                    }
                                                                                                />
                                                                                            </label>
                                                                                            <div className="bots-field">
                                                                                                <span className="bots-field-label">
                                                                                                    Match
                                                                                                    Condition
                                                                                                </span>
                                                                                                <select
                                                                                                    className="bots-native-select"
                                                                                                    aria-label="Task condition"
                                                                                                    value={
                                                                                                        triggerDraft.taskOn
                                                                                                    }
                                                                                                    onChange={(
                                                                                                        e,
                                                                                                    ) =>
                                                                                                        setTriggerDraft(
                                                                                                            (
                                                                                                                prev,
                                                                                                            ) => ({
                                                                                                                ...prev,
                                                                                                                taskOn: e
                                                                                                                    .target
                                                                                                                    .value as
                                                                                                                    | "exit"
                                                                                                                    | "pattern",
                                                                                                            }),
                                                                                                        )
                                                                                                    }
                                                                                                >
                                                                                                    <option value="exit">
                                                                                                        On
                                                                                                        exit
                                                                                                    </option>
                                                                                                    <option value="pattern">
                                                                                                        Log
                                                                                                        pattern
                                                                                                    </option>
                                                                                                </select>
                                                                                            </div>
                                                                                            {triggerDraft.taskOn ===
                                                                                            "pattern" ? (
                                                                                                <label className="bots-field">
                                                                                                    <span className="bots-field-label">
                                                                                                        Pattern
                                                                                                    </span>
                                                                                                    <Input
                                                                                                        size="sm"
                                                                                                        className="mono"
                                                                                                        placeholder="ERROR|FAIL"
                                                                                                        value={
                                                                                                            triggerDraft.taskPattern
                                                                                                        }
                                                                                                        onChange={(
                                                                                                            e,
                                                                                                        ) =>
                                                                                                            setTriggerDraft(
                                                                                                                (
                                                                                                                    prev,
                                                                                                                ) => ({
                                                                                                                    ...prev,
                                                                                                                    taskPattern:
                                                                                                                        e
                                                                                                                            .target
                                                                                                                            .value,
                                                                                                                }),
                                                                                                            )
                                                                                                        }
                                                                                                    />
                                                                                                </label>
                                                                                            ) : null}
                                                                                        </>
                                                                                    ) : (
                                                                                        <>
                                                                                            <label className="bots-field">
                                                                                                <span className="bots-field-label">
                                                                                                    Agent
                                                                                                    Path
                                                                                                    (optional)
                                                                                                </span>
                                                                                                <Input
                                                                                                    size="sm"
                                                                                                    className="mono"
                                                                                                    placeholder="reviewer or /s1/worker"
                                                                                                    value={
                                                                                                        triggerDraft.agentRef
                                                                                                    }
                                                                                                    onChange={(
                                                                                                        e,
                                                                                                    ) =>
                                                                                                        setTriggerDraft(
                                                                                                            (
                                                                                                                prev,
                                                                                                            ) => ({
                                                                                                                ...prev,
                                                                                                                agentRef:
                                                                                                                    e
                                                                                                                        .target
                                                                                                                        .value,
                                                                                                            }),
                                                                                                        )
                                                                                                    }
                                                                                                />
                                                                                            </label>
                                                                                            <div className="bots-field">
                                                                                                <span className="bots-field-label">
                                                                                                    Agent
                                                                                                    Event
                                                                                                </span>
                                                                                                <select
                                                                                                    className="bots-native-select"
                                                                                                    aria-label="Agent event"
                                                                                                    value={
                                                                                                        triggerDraft.agentOn
                                                                                                    }
                                                                                                    onChange={(
                                                                                                        e,
                                                                                                    ) =>
                                                                                                        setTriggerDraft(
                                                                                                            (
                                                                                                                prev,
                                                                                                            ) => ({
                                                                                                                ...prev,
                                                                                                                agentOn:
                                                                                                                    e
                                                                                                                        .target
                                                                                                                        .value as TriggerDraft["agentOn"],
                                                                                                            }),
                                                                                                        )
                                                                                                    }
                                                                                                >
                                                                                                    <option value="completed">
                                                                                                        Completed
                                                                                                    </option>
                                                                                                    <option value="failed">
                                                                                                        Failed
                                                                                                    </option>
                                                                                                    <option value="idle">
                                                                                                        Idle
                                                                                                    </option>
                                                                                                    <option value="message">
                                                                                                        Message
                                                                                                    </option>
                                                                                                    <option value="approval_needed">
                                                                                                        Approval
                                                                                                        Needed
                                                                                                    </option>
                                                                                                </select>
                                                                                            </div>
                                                                                        </>
                                                                                    )}
                                                                                </>
                                                                            ) : null}

                                                                            <div className="bots-field">
                                                                                <span className="bots-field-label">
                                                                                    Delivery Mode
                                                                                </span>
                                                                                <PopoverMenu
                                                                                    value={
                                                                                        triggerDraft.deliveryMode
                                                                                    }
                                                                                    options={
                                                                                        deliveryModeOptions
                                                                                    }
                                                                                    ariaLabel="Trigger delivery mode"
                                                                                    onChange={(
                                                                                        val,
                                                                                    ) =>
                                                                                        setTriggerDraft(
                                                                                            (
                                                                                                prev,
                                                                                            ) => ({
                                                                                                ...prev,
                                                                                                deliveryMode:
                                                                                                    val as InteractMode,
                                                                                            }),
                                                                                        )
                                                                                    }
                                                                                />
                                                                            </div>

                                                                            <div className="bots-field">
                                                                                <span className="bots-field-label">
                                                                                    Context Mode
                                                                                </span>
                                                                                <PopoverMenu
                                                                                    value={
                                                                                        triggerDraft.contextMode
                                                                                    }
                                                                                    options={
                                                                                        contextModeOptions
                                                                                    }
                                                                                    ariaLabel="Trigger context mode"
                                                                                    onChange={(
                                                                                        val,
                                                                                    ) =>
                                                                                        setTriggerDraft(
                                                                                            (
                                                                                                prev,
                                                                                            ) => ({
                                                                                                ...prev,
                                                                                                contextMode:
                                                                                                    val as TriggerContextMode,
                                                                                            }),
                                                                                        )
                                                                                    }
                                                                                />
                                                                            </div>

                                                                            <label className="bots-field bots-field--span2">
                                                                                <span className="bots-field-label">
                                                                                    Prompt
                                                                                    (optional)
                                                                                </span>
                                                                                <textarea
                                                                                    className="bots-textarea"
                                                                                    rows={2}
                                                                                    placeholder="Prompt sent to this session when the trigger fires..."
                                                                                    value={
                                                                                        triggerDraft.prompt
                                                                                    }
                                                                                    onChange={(e) =>
                                                                                        setTriggerDraft(
                                                                                            (
                                                                                                prev,
                                                                                            ) => ({
                                                                                                ...prev,
                                                                                                prompt: e
                                                                                                    .target
                                                                                                    .value,
                                                                                            }),
                                                                                        )
                                                                                    }
                                                                                />
                                                                            </label>

                                                                            <div className="bots-field bots-field--span2">
                                                                                <label className="bots-inline-check">
                                                                                    <input
                                                                                        type="checkbox"
                                                                                        checked={
                                                                                            triggerDraft.once
                                                                                        }
                                                                                        onChange={(
                                                                                            e,
                                                                                        ) =>
                                                                                            setTriggerDraft(
                                                                                                (
                                                                                                    prev,
                                                                                                ) => ({
                                                                                                    ...prev,
                                                                                                    once: e
                                                                                                        .target
                                                                                                        .checked,
                                                                                                }),
                                                                                            )
                                                                                        }
                                                                                    />
                                                                                    <span>
                                                                                        One-shot
                                                                                        (auto-disable
                                                                                        after firing
                                                                                        once)
                                                                                    </span>
                                                                                </label>
                                                                            </div>
                                                                        </div>

                                                                        <div className="bots-subcard-footer">
                                                                            <Button
                                                                                variant="ghost"
                                                                                size="xs"
                                                                                disabled={
                                                                                    savingTrigger
                                                                                }
                                                                                onClick={() =>
                                                                                    setTriggerFormThreadId(
                                                                                        undefined,
                                                                                    )
                                                                                }
                                                                            >
                                                                                Cancel
                                                                            </Button>
                                                                            <Button
                                                                                type="submit"
                                                                                variant="primary"
                                                                                size="xs"
                                                                                disabled={
                                                                                    savingTrigger
                                                                                }
                                                                            >
                                                                                {savingTrigger
                                                                                    ? "Saving..."
                                                                                    : "Create Trigger"}
                                                                            </Button>
                                                                        </div>
                                                                    </form>
                                                                ) : null}

                                                                {threadTriggers.length === 0 ? (
                                                                    <div className="bots-subcard-empty">
                                                                        No triggers configured for
                                                                        this session yet.
                                                                    </div>
                                                                ) : (
                                                                    <div className="bots-triggers-list">
                                                                        {threadTriggers.map(
                                                                            (trig) => {
                                                                                const firstMatcher =
                                                                                    trig
                                                                                        .matchers[0];
                                                                                const matcherSummary =
                                                                                    firstMatcher !==
                                                                                    undefined
                                                                                        ? formatMatcherSummary(
                                                                                              firstMatcher,
                                                                                          )
                                                                                        : {
                                                                                              badge: "Trigger",
                                                                                              detail: "",
                                                                                          };
                                                                                const cbId =
                                                                                    getTriggerCallbackId(
                                                                                        trig,
                                                                                    );
                                                                                const busy =
                                                                                    busyTriggerIds.has(
                                                                                        trig.id,
                                                                                    );
                                                                                const justFired =
                                                                                    firedTriggerIds.has(
                                                                                        trig.id,
                                                                                    );

                                                                                return (
                                                                                    <div
                                                                                        key={
                                                                                            trig.id
                                                                                        }
                                                                                        className={`bots-trigger-row${trig.enabled ? "" : " bots-trigger-row--disabled"}`}
                                                                                        data-testid={`trigger-row-${trig.id}`}
                                                                                    >
                                                                                        <div className="bots-trigger-top">
                                                                                            <div className="bots-trigger-identity">
                                                                                                <span className="bots-trigger-label">
                                                                                                    {
                                                                                                        trig.label
                                                                                                    }
                                                                                                </span>
                                                                                                <Badge
                                                                                                    variant="blue"
                                                                                                    size="xs"
                                                                                                >
                                                                                                    {
                                                                                                        matcherSummary.badge
                                                                                                    }
                                                                                                </Badge>
                                                                                                {matcherSummary
                                                                                                    .detail
                                                                                                    .length >
                                                                                                0 ? (
                                                                                                    <code className="bots-trigger-detail mono">
                                                                                                        {
                                                                                                            matcherSummary.detail
                                                                                                        }
                                                                                                    </code>
                                                                                                ) : null}
                                                                                            </div>

                                                                                            <div className="bots-trigger-controls">
                                                                                                {onSetTriggerEnabled !==
                                                                                                undefined ? (
                                                                                                    <Switch
                                                                                                        checked={
                                                                                                            trig.enabled
                                                                                                        }
                                                                                                        disabled={
                                                                                                            busy
                                                                                                        }
                                                                                                        ariaLabel={`Toggle trigger ${trig.label}`}
                                                                                                        onChange={(
                                                                                                            checked,
                                                                                                        ) =>
                                                                                                            void handleTriggerToggle(
                                                                                                                trig.id,
                                                                                                                checked,
                                                                                                            )
                                                                                                        }
                                                                                                    />
                                                                                                ) : null}
                                                                                                {onFireTrigger !==
                                                                                                undefined ? (
                                                                                                    <Button
                                                                                                        variant="secondary"
                                                                                                        size="xs"
                                                                                                        disabled={
                                                                                                            busy
                                                                                                        }
                                                                                                        data-testid={`fire-trigger-${trig.id}`}
                                                                                                        onClick={() =>
                                                                                                            void handleTriggerFire(
                                                                                                                trig.id,
                                                                                                            )
                                                                                                        }
                                                                                                    >
                                                                                                        {justFired ? (
                                                                                                            <CheckIcon
                                                                                                                size={
                                                                                                                    11
                                                                                                                }
                                                                                                            />
                                                                                                        ) : (
                                                                                                            <PlayIcon
                                                                                                                size={
                                                                                                                    10
                                                                                                                }
                                                                                                            />
                                                                                                        )}
                                                                                                        <span>
                                                                                                            {justFired
                                                                                                                ? "Fired"
                                                                                                                : "Fire Now"}
                                                                                                        </span>
                                                                                                    </Button>
                                                                                                ) : null}
                                                                                                {onDeleteTrigger !==
                                                                                                undefined ? (
                                                                                                    <Button
                                                                                                        variant="ghost"
                                                                                                        size="xs"
                                                                                                        disabled={
                                                                                                            busy
                                                                                                        }
                                                                                                        className="bots-delete-btn"
                                                                                                        aria-label={`Delete trigger ${trig.label}`}
                                                                                                        onClick={() =>
                                                                                                            void handleTriggerDelete(
                                                                                                                trig.id,
                                                                                                            )
                                                                                                        }
                                                                                                    >
                                                                                                        <TrashIcon
                                                                                                            size={
                                                                                                                11
                                                                                                            }
                                                                                                        />
                                                                                                    </Button>
                                                                                                ) : null}
                                                                                            </div>
                                                                                        </div>

                                                                                        <div className="bots-trigger-meta tabular-nums">
                                                                                            <span>
                                                                                                {
                                                                                                    trig.deliveryMode
                                                                                                }
                                                                                            </span>
                                                                                            <span className="bots-stat-sep">
                                                                                                ·
                                                                                            </span>
                                                                                            <span>
                                                                                                {
                                                                                                    trig.contextMode
                                                                                                }
                                                                                            </span>
                                                                                            {trig.once ? (
                                                                                                <>
                                                                                                    <span className="bots-stat-sep">
                                                                                                        ·
                                                                                                    </span>
                                                                                                    <span>
                                                                                                        once
                                                                                                    </span>
                                                                                                </>
                                                                                            ) : null}
                                                                                            <span className="bots-stat-sep">
                                                                                                ·
                                                                                            </span>
                                                                                            <span>
                                                                                                Fired{" "}
                                                                                                {
                                                                                                    trig.triggerCount
                                                                                                }
                                                                                                ×
                                                                                            </span>
                                                                                            {trig.nextFireAt !==
                                                                                            undefined ? (
                                                                                                <>
                                                                                                    <span className="bots-stat-sep">
                                                                                                        ·
                                                                                                    </span>
                                                                                                    <span
                                                                                                        title={
                                                                                                            trig.nextFireAt
                                                                                                        }
                                                                                                    >
                                                                                                        Next:{" "}
                                                                                                        {formatTimestampCompact(
                                                                                                            trig.nextFireAt,
                                                                                                        )}
                                                                                                    </span>
                                                                                                </>
                                                                                            ) : null}
                                                                                            {trig.lastTriggeredAt !==
                                                                                            undefined ? (
                                                                                                <>
                                                                                                    <span className="bots-stat-sep">
                                                                                                        ·
                                                                                                    </span>
                                                                                                    <span
                                                                                                        title={
                                                                                                            trig.lastTriggeredAt
                                                                                                        }
                                                                                                    >
                                                                                                        Last:{" "}
                                                                                                        {formatRelativeTime(
                                                                                                            trig.lastTriggeredAt,
                                                                                                        )}
                                                                                                    </span>
                                                                                                </>
                                                                                            ) : null}
                                                                                        </div>

                                                                                        {trig.prompt !==
                                                                                            undefined &&
                                                                                        trig.prompt.trim()
                                                                                            .length >
                                                                                            0 ? (
                                                                                            <div className="bots-trigger-prompt">
                                                                                                {
                                                                                                    trig.prompt
                                                                                                }
                                                                                            </div>
                                                                                        ) : null}

                                                                                        {trig.lastError !==
                                                                                            undefined &&
                                                                                        trig
                                                                                            .lastError
                                                                                            .length >
                                                                                            0 ? (
                                                                                            <div
                                                                                                className="bots-card-error"
                                                                                                role="status"
                                                                                            >
                                                                                                {
                                                                                                    trig.lastError
                                                                                                }
                                                                                            </div>
                                                                                        ) : null}

                                                                                        {cbId !==
                                                                                        undefined ? (
                                                                                            <CallbackEndpointStrip
                                                                                                triggerId={
                                                                                                    trig.id
                                                                                                }
                                                                                                callbackId={
                                                                                                    cbId
                                                                                                }
                                                                                                hasSecret={
                                                                                                    trig.callbackSecret !==
                                                                                                        undefined &&
                                                                                                    trig
                                                                                                        .callbackSecret
                                                                                                        .length >
                                                                                                        0
                                                                                                }
                                                                                            />
                                                                                        ) : null}
                                                                                    </div>
                                                                                );
                                                                            },
                                                                        )}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        </div>
                                                    ) : null}
                                                </article>
                                            );
                                        })}
                                    </div>
                                )}
                            </section>
                        </>
                    ) : (
                        <>
                            {/* TAB 2: CHANNELS (Global Connectors Pool) */}

                            {/* Inline Channel Create / Edit Form Panel */}
                            {draft !== null ? (
                                <section
                                    ref={editorRef}
                                    className="bots-editor-card"
                                    aria-label={
                                        draft.id !== undefined ? "Edit channel" : "Create channel"
                                    }
                                    data-testid="bots-editor-panel"
                                >
                                    <div className="bots-editor-header">
                                        <div className="bots-editor-title-wrap">
                                            <h2 className="bots-editor-title">
                                                {draft.id !== undefined
                                                    ? "Edit Channel"
                                                    : "Add Channel"}
                                            </h2>
                                            <Badge variant="blue" size="xs">
                                                {formatAdapterKindLabel(draft.kind, botAdapters)}
                                            </Badge>
                                        </div>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            aria-label="Close channel editor"
                                            onClick={() => setDraft(null)}
                                        >
                                            <XIcon size={14} />
                                        </Button>
                                    </div>

                                    <form
                                        className="bots-editor-form"
                                        onSubmit={(e) => void handleSave(e)}
                                    >
                                        {formError !== undefined ? (
                                            <div className="bots-form-error" role="alert">
                                                {formError}
                                            </div>
                                        ) : null}

                                        <div className="bots-form-grid">
                                            <label className="bots-field">
                                                <span className="bots-field-label">Name</span>
                                                <Input
                                                    size="sm"
                                                    required
                                                    placeholder={
                                                        draft.kind === "telegram"
                                                            ? "e.g. Ops Telegram Bot"
                                                            : "e.g. Deploy Notifications Webhook"
                                                    }
                                                    value={draft.name}
                                                    onChange={(e) =>
                                                        setDraft((prev) =>
                                                            prev !== null
                                                                ? { ...prev, name: e.target.value }
                                                                : prev,
                                                        )
                                                    }
                                                />
                                            </label>

                                            <div className="bots-field">
                                                <span className="bots-field-label">
                                                    Adapter Kind
                                                </span>
                                                <PopoverMenu
                                                    value={draft.kind}
                                                    options={adapterOptions}
                                                    ariaLabel="Channel adapter kind"
                                                    onChange={(val) =>
                                                        handleKindChange(val as ChannelKind)
                                                    }
                                                />
                                            </div>

                                            <div className="bots-field">
                                                <span className="bots-field-label">
                                                    Default Project
                                                </span>
                                                <PopoverMenu
                                                    value={draft.defaultProjectId}
                                                    options={projectOptions}
                                                    ariaLabel="Default project"
                                                    onChange={(val) =>
                                                        setDraft((prev) =>
                                                            prev !== null
                                                                ? { ...prev, defaultProjectId: val }
                                                                : prev,
                                                        )
                                                    }
                                                />
                                            </div>

                                            <div className="bots-field">
                                                <span className="bots-field-label">
                                                    Default Driver
                                                </span>
                                                <PopoverMenu
                                                    value={draft.defaultDriverInstanceId}
                                                    options={driverOptions}
                                                    ariaLabel="Default driver"
                                                    onChange={(val) =>
                                                        setDraft((prev) =>
                                                            prev !== null
                                                                ? {
                                                                      ...prev,
                                                                      defaultDriverInstanceId: val,
                                                                  }
                                                                : prev,
                                                        )
                                                    }
                                                />
                                            </div>

                                            <div className="bots-field">
                                                <span className="bots-field-label">
                                                    Default Permission
                                                </span>
                                                <PopoverMenu
                                                    value={draft.defaultApprovalProfile}
                                                    options={permissionOptions}
                                                    ariaLabel="Default permission"
                                                    onChange={(val) =>
                                                        setDraft((prev) =>
                                                            prev !== null
                                                                ? {
                                                                      ...prev,
                                                                      defaultApprovalProfile:
                                                                          val as
                                                                              "" | ApprovalProfile,
                                                                  }
                                                                : prev,
                                                        )
                                                    }
                                                />
                                            </div>

                                            <div className="bots-field">
                                                <span className="bots-field-label">
                                                    Default DevShell Mode
                                                </span>
                                                <PopoverMenu
                                                    value={draft.defaultExecutionMode}
                                                    options={executionModeOptions}
                                                    ariaLabel="Default DevShell mode"
                                                    onChange={(val) =>
                                                        setDraft((prev) =>
                                                            prev !== null
                                                                ? {
                                                                      ...prev,
                                                                      defaultExecutionMode: val as
                                                                          "" | ExecutionMode,
                                                                  }
                                                                : prev,
                                                        )
                                                    }
                                                />
                                            </div>

                                            {isWebhookLikeKind(draft.kind) ? (
                                                <>
                                                    <label className="bots-field bots-field--span2">
                                                        <span className="bots-field-label">
                                                            Outbound Webhook URL
                                                        </span>
                                                        <Input
                                                            size="sm"
                                                            type="url"
                                                            placeholder="https://hooks.example.com/harness"
                                                            value={draft.outboundUrl}
                                                            onChange={(e) =>
                                                                setDraft((prev) =>
                                                                    prev !== null
                                                                        ? {
                                                                              ...prev,
                                                                              outboundUrl:
                                                                                  e.target.value,
                                                                          }
                                                                        : prev,
                                                                )
                                                            }
                                                        />
                                                    </label>

                                                    <label className="bots-field">
                                                        <span className="bots-field-label">
                                                            Shared Secret (env var or value)
                                                        </span>
                                                        <Input
                                                            size="sm"
                                                            className="mono"
                                                            autoComplete="off"
                                                            placeholder="HARNESS_WEBHOOK_SECRET"
                                                            value={draft.secretRef}
                                                            onChange={(e) =>
                                                                setDraft((prev) =>
                                                                    prev !== null
                                                                        ? {
                                                                              ...prev,
                                                                              secretRef:
                                                                                  e.target.value,
                                                                          }
                                                                        : prev,
                                                                )
                                                            }
                                                        />
                                                    </label>
                                                </>
                                            ) : null}

                                            <label
                                                className={`bots-field${isWebhookLikeKind(draft.kind) ? "" : " bots-field--span2"}`}
                                            >
                                                <span className="bots-field-label">
                                                    Allowed Chat IDs (comma-separated)
                                                </span>
                                                <Input
                                                    size="sm"
                                                    className="mono"
                                                    placeholder={
                                                        draft.kind === "telegram"
                                                            ? "123456789, -100987654321"
                                                            : "chat_ops, chat_release"
                                                    }
                                                    value={draft.allowedChatIdsText}
                                                    onChange={(e) =>
                                                        setDraft((prev) =>
                                                            prev !== null
                                                                ? {
                                                                      ...prev,
                                                                      allowedChatIdsText:
                                                                          e.target.value,
                                                                  }
                                                                : prev,
                                                        )
                                                    }
                                                />
                                                {draft.kind === "telegram" ? (
                                                    <span className="bots-field-hint">
                                                        Get chat ID from @userinfobot; leave empty
                                                        to allow any chat
                                                    </span>
                                                ) : null}
                                            </label>
                                        </div>

                                        {draft.kind === "webhook" ? (
                                            <div className="bots-form-subsection">
                                                <div className="bots-subsection-title">
                                                    Inbound Webhook Endpoint
                                                </div>
                                                <WebhookEndpointBox botId={draft.id} />
                                            </div>
                                        ) : null}

                                        {draft.kind === "telegram" ? (
                                            <div
                                                className="bots-form-subsection"
                                                data-testid="telegram-settings-section"
                                            >
                                                <div className="bots-subsection-title">
                                                    Telegram Settings
                                                </div>
                                                <div className="bots-form-grid">
                                                    <label className="bots-field">
                                                        <span className="bots-field-label">
                                                            Bot Token (env var or raw token) *
                                                        </span>
                                                        <Input
                                                            size="sm"
                                                            type="password"
                                                            required
                                                            className="mono"
                                                            autoComplete="off"
                                                            placeholder="TELEGRAM_BOT_TOKEN"
                                                            value={draft.config.botTokenRef ?? ""}
                                                            onChange={(e) =>
                                                                setDraft((prev) =>
                                                                    prev !== null
                                                                        ? {
                                                                              ...prev,
                                                                              config: {
                                                                                  ...prev.config,
                                                                                  botTokenRef:
                                                                                      e.target
                                                                                          .value,
                                                                              },
                                                                          }
                                                                        : prev,
                                                                )
                                                            }
                                                        />
                                                    </label>

                                                    <label className="bots-field">
                                                        <span className="bots-field-label">
                                                            API Base URL (optional)
                                                        </span>
                                                        <Input
                                                            size="sm"
                                                            type="url"
                                                            className="mono"
                                                            placeholder="https://api.telegram.org"
                                                            value={draft.config.apiBaseUrl ?? ""}
                                                            onChange={(e) =>
                                                                setDraft((prev) =>
                                                                    prev !== null
                                                                        ? {
                                                                              ...prev,
                                                                              config: {
                                                                                  ...prev.config,
                                                                                  apiBaseUrl:
                                                                                      e.target
                                                                                          .value,
                                                                              },
                                                                          }
                                                                        : prev,
                                                                )
                                                            }
                                                        />
                                                    </label>

                                                    {extraConfigFields.map((field) => (
                                                        <label
                                                            key={field.key}
                                                            className="bots-field"
                                                        >
                                                            <span className="bots-field-label">
                                                                {field.label}
                                                                {field.required === true
                                                                    ? " *"
                                                                    : ""}
                                                            </span>
                                                            <Input
                                                                size="sm"
                                                                type={
                                                                    field.secret === true
                                                                        ? "password"
                                                                        : "text"
                                                                }
                                                                required={field.required === true}
                                                                placeholder={
                                                                    field.placeholder ?? ""
                                                                }
                                                                value={
                                                                    draft.config[field.key] ?? ""
                                                                }
                                                                onChange={(e) =>
                                                                    setDraft((prev) =>
                                                                        prev !== null
                                                                            ? {
                                                                                  ...prev,
                                                                                  config: {
                                                                                      ...prev.config,
                                                                                      [field.key]:
                                                                                          e.target
                                                                                              .value,
                                                                                  },
                                                                              }
                                                                            : prev,
                                                                    )
                                                                }
                                                            />
                                                        </label>
                                                    ))}
                                                </div>
                                            </div>
                                        ) : extraConfigFields.length > 0 &&
                                          selectedAdapter !== undefined ? (
                                            <div className="bots-form-subsection">
                                                <div className="bots-subsection-title">
                                                    {selectedAdapter.label} Settings
                                                </div>
                                                <div className="bots-form-grid">
                                                    {extraConfigFields.map((field) => (
                                                        <label
                                                            key={field.key}
                                                            className="bots-field"
                                                        >
                                                            <span className="bots-field-label">
                                                                {field.label}
                                                                {field.required === true
                                                                    ? " *"
                                                                    : ""}
                                                            </span>
                                                            <Input
                                                                size="sm"
                                                                type={
                                                                    field.secret === true
                                                                        ? "password"
                                                                        : "text"
                                                                }
                                                                required={field.required === true}
                                                                placeholder={
                                                                    field.placeholder ?? ""
                                                                }
                                                                value={
                                                                    draft.config[field.key] ?? ""
                                                                }
                                                                onChange={(e) =>
                                                                    setDraft((prev) =>
                                                                        prev !== null
                                                                            ? {
                                                                                  ...prev,
                                                                                  config: {
                                                                                      ...prev.config,
                                                                                      [field.key]:
                                                                                          e.target
                                                                                              .value,
                                                                                  },
                                                                              }
                                                                            : prev,
                                                                    )
                                                                }
                                                            />
                                                        </label>
                                                    ))}
                                                </div>
                                            </div>
                                        ) : null}

                                        <div className="bots-form-subsection">
                                            <div className="bots-subsection-title">
                                                Event Subscriptions
                                            </div>
                                            <div className="bots-events-grid">
                                                {EVENT_SUBSCRIPTION_OPTIONS.map((opt) => {
                                                    const checked =
                                                        draft.eventSubscriptions.includes(opt.id);
                                                    return (
                                                        <label
                                                            key={opt.id}
                                                            className={`bots-event-check${checked ? " bots-event-check--checked" : ""}`}
                                                        >
                                                            <input
                                                                type="checkbox"
                                                                checked={checked}
                                                                onChange={() =>
                                                                    handleToggleSubscription(opt.id)
                                                                }
                                                            />
                                                            <span className="bots-event-check-copy">
                                                                <span className="bots-event-check-label">
                                                                    {opt.label}
                                                                </span>
                                                                <span className="bots-event-check-desc">
                                                                    {opt.description}
                                                                </span>
                                                            </span>
                                                        </label>
                                                    );
                                                })}
                                            </div>
                                        </div>

                                        <div className="bots-editor-switch-row">
                                            <Switch
                                                checked={draft.enabled}
                                                onChange={(checked) =>
                                                    setDraft((prev) =>
                                                        prev !== null
                                                            ? { ...prev, enabled: checked }
                                                            : prev,
                                                    )
                                                }
                                                label="Enabled"
                                                description="Activate adapter immediately after saving"
                                            />
                                        </div>

                                        <div className="bots-editor-footer">
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                disabled={saving}
                                                onClick={() => setDraft(null)}
                                            >
                                                Cancel
                                            </Button>
                                            <Button
                                                type="submit"
                                                variant="primary"
                                                size="sm"
                                                disabled={saving}
                                            >
                                                {saving
                                                    ? "Saving..."
                                                    : draft.id !== undefined
                                                      ? "Save Changes"
                                                      : "Create Channel"}
                                            </Button>
                                        </div>
                                    </form>
                                </section>
                            ) : null}

                            {/* Section 1: Configured Channels */}
                            <section className="bots-section" aria-label="Configured channels">
                                <div className="bots-section-head">
                                    <h2 className="bots-section-title">Configured Channels</h2>
                                    <span className="bots-section-count tabular-nums">
                                        {bots.length}
                                    </span>
                                </div>

                                {bots.length === 0 ? (
                                    <div className="bots-empty" data-testid="bots-empty-state">
                                        <div className="bots-empty-icon">
                                            <LinkIcon size={22} />
                                        </div>
                                        <h3 className="bots-empty-title">
                                            No channels configured yet
                                        </h3>
                                        <p className="bots-empty-desc">
                                            {telegramAdapterReady
                                                ? "Connect a Webhook or Telegram channel to receive messages, approvals, and mount onto Bot Sessions."
                                                : "Connect a Webhook channel to receive messages and approvals, or preview upcoming messaging adapter slots below."}
                                        </p>
                                        <div className="bots-empty-actions">
                                            <Button
                                                variant="primary"
                                                size="sm"
                                                onClick={() => openCreateEditor("webhook")}
                                            >
                                                <PlusIcon size={14} />
                                                <span>Create Webhook Channel</span>
                                            </Button>
                                            {telegramAdapterReady ? (
                                                <Button
                                                    variant="secondary"
                                                    size="sm"
                                                    onClick={() => openCreateEditor("telegram")}
                                                >
                                                    <PlusIcon size={14} />
                                                    <span>Create Telegram Channel</span>
                                                </Button>
                                            ) : null}
                                        </div>
                                    </div>
                                ) : (
                                    <div className="bots-grid">
                                        {bots.map((entry) => {
                                            const { config } = entry;
                                            const project =
                                                config.defaultProjectId !== undefined
                                                    ? projectById.get(config.defaultProjectId)
                                                    : undefined;
                                            const driver =
                                                config.defaultDriverInstanceId !== undefined
                                                    ? driverById.get(config.defaultDriverInstanceId)
                                                    : undefined;
                                            const isToggling = togglingIds.has(config.id);
                                            const isTesting = testingIds.has(config.id);
                                            const isConfirmingDelete =
                                                confirmDeleteId === config.id;
                                            const isDeleting = busyDeleteId === config.id;
                                            const testResult = testResults[config.id];

                                            return (
                                                <article
                                                    key={config.id}
                                                    className="bots-card"
                                                    data-testid={`bot-card-${config.id}`}
                                                >
                                                    <div className="bots-card-top">
                                                        <div className="bots-card-identity">
                                                            <span
                                                                className={`bots-status-dot bots-status-dot--${entry.status}`}
                                                                aria-label={`Status: ${entry.status}`}
                                                            />
                                                            <span
                                                                className="bots-card-name"
                                                                title={config.name}
                                                            >
                                                                {config.name}
                                                            </span>
                                                            <Badge variant="blue" size="xs">
                                                                {formatAdapterKindLabel(
                                                                    config.kind,
                                                                    botAdapters,
                                                                )}
                                                            </Badge>
                                                            <Badge
                                                                variant={getStatusBadgeVariant(
                                                                    entry.status,
                                                                )}
                                                                size="xs"
                                                            >
                                                                {formatStatusLabel(entry.status)}
                                                            </Badge>
                                                        </div>

                                                        <Switch
                                                            checked={config.enabled}
                                                            disabled={isToggling}
                                                            ariaLabel={`Toggle ${config.name}`}
                                                            onChange={(checked) =>
                                                                void handleToggleEnabled(
                                                                    config.id,
                                                                    checked,
                                                                )
                                                            }
                                                        />
                                                    </div>

                                                    {entry.lastError !== undefined &&
                                                    entry.lastError.length > 0 ? (
                                                        <div
                                                            className="bots-card-error"
                                                            role="status"
                                                        >
                                                            {entry.lastError}
                                                        </div>
                                                    ) : entry.detail !== undefined &&
                                                      entry.detail.length > 0 ? (
                                                        <div className="bots-card-detail">
                                                            {entry.detail}
                                                        </div>
                                                    ) : null}

                                                    <div className="bots-chips">
                                                        <span
                                                            className="bots-chip"
                                                            title="Default project"
                                                        >
                                                            <FolderIcon size={11} />
                                                            <span>
                                                                {project?.name ?? "Any project"}
                                                            </span>
                                                        </span>
                                                        <span
                                                            className="bots-chip"
                                                            title="Default driver"
                                                        >
                                                            <GlobeIcon size={11} />
                                                            <span>
                                                                {driver?.config.name ??
                                                                    "Default driver"}
                                                            </span>
                                                        </span>
                                                        <span
                                                            className="bots-chip"
                                                            title="Default permission profile"
                                                        >
                                                            <ShieldIcon size={11} />
                                                            <span>
                                                                {config.defaultApprovalProfile !==
                                                                undefined
                                                                    ? formatApprovalProfileLabel(
                                                                          config.defaultApprovalProfile,
                                                                      )
                                                                    : "Inherit permission"}
                                                            </span>
                                                        </span>
                                                        <span
                                                            className="bots-chip"
                                                            title="Default DevShell mode"
                                                        >
                                                            <TerminalIcon size={11} />
                                                            <span>
                                                                {formatExecutionModeLabel(
                                                                    config.defaultExecutionMode,
                                                                )}
                                                            </span>
                                                        </span>
                                                    </div>

                                                    <div className="bots-card-stats">
                                                        <span className="bots-stat-item mono tabular-nums">
                                                            {entry.messagesIn ?? 0} in /{" "}
                                                            {entry.messagesOut ?? 0} out
                                                        </span>
                                                        <span className="bots-stat-sep">·</span>
                                                        <span className="bots-stat-item">
                                                            <ClockIcon size={11} />
                                                            <span>
                                                                {entry.lastActivityAt !== undefined
                                                                    ? formatRelativeTime(
                                                                          entry.lastActivityAt,
                                                                      )
                                                                    : "No activity"}
                                                            </span>
                                                        </span>
                                                    </div>

                                                    {config.kind === "webhook" ? (
                                                        <WebhookEndpointBox
                                                            botId={config.id}
                                                            compact
                                                        />
                                                    ) : null}

                                                    {entry.recentDeliveries !== undefined &&
                                                    entry.recentDeliveries.length > 0 ? (
                                                        <RecentDeliveriesSection
                                                            botId={config.id}
                                                            deliveries={entry.recentDeliveries}
                                                        />
                                                    ) : null}

                                                    {testResult !== undefined ? (
                                                        <div
                                                            className={`bots-test-pill bots-test-pill--${testResult.ok ? "ok" : "error"}`}
                                                            role="status"
                                                        >
                                                            {testResult.ok ? (
                                                                <CheckIcon size={12} />
                                                            ) : (
                                                                <XIcon size={12} />
                                                            )}
                                                            <span className="bots-test-pill-text">
                                                                {testResult.message}
                                                            </span>
                                                            <button
                                                                type="button"
                                                                className="bots-test-pill-close"
                                                                aria-label="Dismiss test result"
                                                                onClick={() =>
                                                                    setTestResults((prev) => {
                                                                        const next = { ...prev };
                                                                        delete next[config.id];
                                                                        return next;
                                                                    })
                                                                }
                                                            >
                                                                <XIcon size={11} />
                                                            </button>
                                                        </div>
                                                    ) : null}

                                                    <div className="bots-card-actions">
                                                        <Button
                                                            variant="secondary"
                                                            size="xs"
                                                            disabled={isTesting}
                                                            onClick={() =>
                                                                void handleTest(config.id)
                                                            }
                                                        >
                                                            {isTesting ? (
                                                                <RefreshIcon size={11} />
                                                            ) : (
                                                                <PlayIcon size={10} />
                                                            )}
                                                            <span>
                                                                {isTesting ? "Testing..." : "Test"}
                                                            </span>
                                                        </Button>

                                                        <Button
                                                            variant="ghost"
                                                            size="xs"
                                                            onClick={() => openEditEditor(config)}
                                                        >
                                                            <PencilIcon size={11} />
                                                            <span>Edit</span>
                                                        </Button>

                                                        <div className="bots-card-actions-spacer" />

                                                        {isConfirmingDelete ? (
                                                            <div className="bots-confirm-group">
                                                                <Button
                                                                    variant="danger"
                                                                    size="xs"
                                                                    disabled={isDeleting}
                                                                    onClick={() =>
                                                                        void handleConfirmDelete(
                                                                            config.id,
                                                                        )
                                                                    }
                                                                >
                                                                    {isDeleting
                                                                        ? "Deleting..."
                                                                        : "Confirm Delete"}
                                                                </Button>
                                                                <Button
                                                                    variant="ghost"
                                                                    size="xs"
                                                                    disabled={isDeleting}
                                                                    onClick={() =>
                                                                        setConfirmDeleteId(
                                                                            undefined,
                                                                        )
                                                                    }
                                                                >
                                                                    Cancel
                                                                </Button>
                                                            </div>
                                                        ) : (
                                                            <Button
                                                                variant="ghost"
                                                                size="xs"
                                                                className="bots-delete-btn"
                                                                onClick={() =>
                                                                    setConfirmDeleteId(config.id)
                                                                }
                                                            >
                                                                <TrashIcon size={11} />
                                                                <span>Delete</span>
                                                            </Button>
                                                        )}
                                                    </div>
                                                </article>
                                            );
                                        })}
                                    </div>
                                )}
                            </section>

                            {/* Section 2: Available Channel Adapters */}
                            <section
                                className="bots-section"
                                aria-label="Available channel adapters"
                            >
                                <div className="bots-section-head">
                                    <h2 className="bots-section-title">
                                        Available Channel Adapters
                                    </h2>
                                    <span className="bots-section-count tabular-nums">
                                        {botAdapters.length}
                                    </span>
                                </div>

                                <div className="bots-adapters-grid">
                                    {botAdapters.map((adapter) => (
                                        <article
                                            key={adapter.kind}
                                            className={`bots-adapter-card${adapter.implemented ? " bots-adapter-card--ready" : ""}`}
                                            data-testid={`bot-adapter-${adapter.kind}`}
                                        >
                                            <div className="bots-adapter-top">
                                                <span className="bots-adapter-label">
                                                    {adapter.label}
                                                </span>
                                                <Badge
                                                    variant={
                                                        adapter.implemented ? "emerald" : "amber"
                                                    }
                                                    size="xs"
                                                >
                                                    {adapter.implemented
                                                        ? "Ready"
                                                        : "Framework Slot"}
                                                </Badge>
                                            </div>

                                            <p className="bots-adapter-desc">
                                                {adapter.description}
                                            </p>

                                            <div className="bots-adapter-caps">
                                                {adapter.supportsInbound ? (
                                                    <Badge variant="neutral" size="xs">
                                                        Inbound
                                                    </Badge>
                                                ) : null}
                                                {adapter.supportsOutbound ? (
                                                    <Badge variant="neutral" size="xs">
                                                        Outbound
                                                    </Badge>
                                                ) : null}
                                                {adapter.supportsApprovals ? (
                                                    <Badge variant="violet" size="xs">
                                                        Approvals
                                                    </Badge>
                                                ) : null}
                                            </div>

                                            <div className="bots-adapter-footer">
                                                <Button
                                                    variant="secondary"
                                                    size="xs"
                                                    onClick={() => openCreateEditor(adapter.kind)}
                                                >
                                                    <PlusIcon size={12} />
                                                    <span>Configure</span>
                                                </Button>
                                            </div>
                                        </article>
                                    ))}
                                </div>
                            </section>
                        </>
                    )}
                </div>
            </div>
        </section>
    );
}
