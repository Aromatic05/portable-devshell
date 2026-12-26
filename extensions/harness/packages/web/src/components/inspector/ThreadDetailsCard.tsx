import type {
    BotStatusEntry,
    DiffFileRecord,
    DriverStatusEntry,
    EventMatcher,
    ExecutionMode,
    InstanceStatusEntry,
    McpToolExposureMode,
    ProjectRecord,
    ProjectScriptRecord,
    SessionChannelBinding,
    ThreadRecord,
    ThreadToolSurfaceStats,
    TriggerRecord,
    TurnRecord,
    VcsStatusResponse,
} from "@portable-devshell/harness-contracts";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import {
    computeCacheHitPct,
    computeTokenUsageSummary,
    formatCompactNumber,
    formatDriverLabel,
    formatTimeShort,
    resolveFriendlyModelLabel,
} from "../../lib/format.js";
import "../../styles/bots.css";
import "../../styles/panels.css";
import { BranchToolbar } from "../chat/BranchToolbar.js";
import {
    BotIcon,
    ChevronRightIcon,
    FileDiffIcon,
    LinkIcon,
    PlayIcon,
    PlusIcon,
    ProviderGlyph,
    RefreshIcon,
    SettingsIcon,
    SparklesIcon,
    TrashIcon,
    ZapIcon,
} from "../ui/Icons.js";

export interface ThreadAutomationContextValue {
    readonly triggers: readonly TriggerRecord[];
    readonly channelBindings: readonly SessionChannelBinding[];
    readonly bots: readonly BotStatusEntry[];
    readonly onSetTriggerEnabled?: (triggerId: string, enabled: boolean) => void | Promise<void>;
    readonly onFireTrigger?: (triggerId: string) => void | Promise<void>;
    readonly onDeleteTrigger?: (triggerId: string) => void | Promise<void>;
    readonly onPromoteToBot?: (thread: ThreadRecord) => void | Promise<void>;
    readonly onManageInBots?: (threadId: string) => void;
}

export const ThreadAutomationContext = createContext<ThreadAutomationContextValue | undefined>(
    undefined,
);

function formatTriggerMatcherKind(matcher?: EventMatcher): string {
    if (matcher === undefined) {
        return "Trigger";
    }
    switch (matcher.kind) {
        case "timer":
            return matcher.cron !== undefined ? "Cron" : "Timer";
        case "callback":
            return "Callback";
        case "task":
            return "Task";
        case "agent":
            return "Agent";
        case "channel":
            return "Channel";
        case "board":
            return "Board";
    }
}

export interface ThreadDetailsCardProps {
    open: boolean;
    activeThread?: ThreadRecord;
    activeProject?: ProjectRecord;
    allThreads: readonly ThreadRecord[];
    drivers: readonly DriverStatusEntry[];
    turns: readonly TurnRecord[];
    diffFiles: readonly DiffFileRecord[];
    onOpenProjectSettings: (projectId: string, tab?: "general" | "automation") => void;
    onOpenDiffSheet: () => void;
    onOpenSubagentsSheet: () => void;
    onRunScript: (script: ProjectScriptRecord) => void;
    onCompactContext: () => void;
    vcsStatus?: VcsStatusResponse;
    vcsLoading?: boolean;
    instances?: readonly InstanceStatusEntry[];
    onSwitchBranch?: (branch: string, options?: { create?: boolean }) => void | Promise<void>;
    onRefreshVcs?: () => void;
    onSwitchInstance?: (instanceName: string) => void;
    onToggleWorktree?: (useWorktree: boolean) => void;
    onCopyPath?: (path: string) => void;
    onRefreshDriverUsage?: (driverInstanceId: string) => Promise<void>;
    autoCompactThresholdPct?: number;
    toolSurfaceStats?: ThreadToolSurfaceStats;
    executionMode?: ExecutionMode;
    enableProgrammaticToolCalling?: boolean;
    onChangeExecutionMode?: (mode: ExecutionMode) => void;
    triggers?: readonly TriggerRecord[];
    channelBindings?: readonly SessionChannelBinding[];
    bots?: readonly BotStatusEntry[];
    onSetTriggerEnabled?: (triggerId: string, enabled: boolean) => void | Promise<void>;
    onFireTrigger?: (triggerId: string) => void | Promise<void>;
    onDeleteTrigger?: (triggerId: string) => void | Promise<void>;
    onPromoteToBot?: (thread: ThreadRecord) => void | Promise<void>;
    onManageInBots?: (threadId: string) => void;
}

function formatExecutionModeDisplay(mode: ExecutionMode): string {
    switch (mode) {
        case "devshell-strict":
            return "Full DevShell";
        case "devshell-disabled":
            return "Off";
        case "local-hybrid":
        default:
            return "Hybrid";
    }
}

function formatExposureModeDisplay(mode: McpToolExposureMode): string {
    switch (mode) {
        case "deferred-proxy":
            return "Progressive (proxy)";
        case "deferred":
            return "Progressive (list)";
        case "eager":
            return "Eager";
    }
}

function formatCheckedAgo(iso: string, nowMs: number): string {
    const parsed = Date.parse(iso);
    if (Number.isNaN(parsed)) {
        return "";
    }
    const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
    if (diffSec < 60) {
        return "Checked just now";
    }
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) {
        return `Checked ${diffMin}m ago`;
    }
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) {
        return `Checked ${diffHr}h ago`;
    }
    return `Checked ${Math.floor(diffHr / 24)}d ago`;
}

function formatResetLabel(iso: string | undefined, nowMs: number): string | undefined {
    if (iso === undefined || iso.length === 0) {
        return undefined;
    }
    const targetMs = Date.parse(iso);
    if (Number.isNaN(targetMs)) {
        return undefined;
    }
    const diffSec = Math.floor((targetMs - nowMs) / 1000);
    if (diffSec <= 0) {
        return "Resets soon";
    }
    if (diffSec < 3600) {
        const mins = Math.max(1, Math.ceil(diffSec / 60));
        return `Resets in ${mins}m`;
    }
    if (diffSec < 86_400) {
        const hrs = Math.floor(diffSec / 3600);
        const mins = Math.floor((diffSec % 3600) / 60);
        return mins > 0 ? `Resets in ${hrs}h ${mins}m` : `Resets in ${hrs}h`;
    }
    const shortTime = formatTimeShort(iso);
    return shortTime.length > 0 ? `Resets ${shortTime}` : undefined;
}

function formatCooldownSeconds(seconds: number): string {
    if (seconds < 60) {
        return `${seconds}s`;
    }
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function ThreadDetailsCard({
    open,
    activeThread,
    activeProject,
    allThreads,
    drivers,
    turns,
    diffFiles,
    onOpenProjectSettings,
    onOpenDiffSheet,
    onOpenSubagentsSheet,
    onRunScript,
    onCompactContext,
    vcsStatus,
    vcsLoading,
    instances,
    onSwitchBranch,
    onRefreshVcs,
    onSwitchInstance,
    onToggleWorktree,
    onCopyPath,
    onRefreshDriverUsage,
    autoCompactThresholdPct = 75,
    toolSurfaceStats,
    executionMode,
    enableProgrammaticToolCalling = false,
    onChangeExecutionMode,
    triggers: propTriggers,
    channelBindings: propChannelBindings,
    bots: propBots,
    onSetTriggerEnabled: propOnSetTriggerEnabled,
    onFireTrigger: propOnFireTrigger,
    onDeleteTrigger: propOnDeleteTrigger,
    onPromoteToBot: propOnPromoteToBot,
    onManageInBots: propOnManageInBots,
}: ThreadDetailsCardProps) {
    const automationCtx = useContext(ThreadAutomationContext);
    const [refreshingDriverIds, setRefreshingDriverIds] = useState<ReadonlySet<string>>(
        () => new Set(),
    );
    const [nowMs, setNowMs] = useState(() => Date.now());
    const [contextBreakdownOpen, setContextBreakdownOpen] = useState(false);

    useEffect(() => {
        setContextBreakdownOpen(false);
    }, [activeThread?.id, open]);

    const tokenSummary = useMemo(() => computeTokenUsageSummary(turns), [turns]);

    const subagentCount = useMemo(() => {
        if (activeThread === undefined) {
            return 0;
        }
        return allThreads.filter(
            (t) => t.sid === activeThread.sid && t.parentThreadId !== undefined,
        ).length;
    }, [activeThread, allThreads]);

    const activeDriver = useMemo(
        () =>
            activeThread === undefined
                ? undefined
                : drivers.find((d) => d.config.id === activeThread.driverInstanceId),
        [activeThread, drivers],
    );

    const usageLimits = activeDriver?.usageLimits;

    const cooldownUntilMs = useMemo(() => {
        const nextAllowed =
            usageLimits?.nextAllowedAt !== undefined
                ? Date.parse(usageLimits.nextAllowedAt)
                : Number.NaN;
        const backoff =
            usageLimits?.backoffUntil !== undefined
                ? Date.parse(usageLimits.backoffUntil)
                : Number.NaN;
        const candidates = [nextAllowed, backoff].filter((val) => !Number.isNaN(val));
        if (candidates.length === 0) {
            return undefined;
        }
        return Math.max(...candidates);
    }, [usageLimits?.nextAllowedAt, usageLimits?.backoffUntil]);

    const cooldownRemainingSec =
        cooldownUntilMs !== undefined && cooldownUntilMs > nowMs
            ? Math.ceil((cooldownUntilMs - nowMs) / 1000)
            : 0;

    // Tick 1s while in active cooldown, or 30s to keep relative timestamps fresh; NEVER auto-poll quota
    useEffect(() => {
        if (!open || usageLimits === undefined) {
            return undefined;
        }
        const current = Date.now();
        setNowMs(current);
        const inCooldown = cooldownUntilMs !== undefined && cooldownUntilMs > current;
        const intervalMs = inCooldown ? 1_000 : 30_000;
        const timer = setInterval(() => {
            setNowMs(Date.now());
        }, intervalMs);
        return () => clearInterval(timer);
    }, [open, usageLimits, cooldownUntilMs]);

    const effectiveTriggers = useMemo(() => {
        if (activeThread === undefined) {
            return [];
        }
        const source = propTriggers ?? automationCtx?.triggers ?? [];
        return source.filter((t) => t.threadId === activeThread.id);
    }, [activeThread, propTriggers, automationCtx?.triggers]);

    const effectiveBindings = useMemo(() => {
        if (activeThread === undefined) {
            return [];
        }
        const source = propChannelBindings ?? automationCtx?.channelBindings ?? [];
        return source.filter((b) => b.threadId === activeThread.id);
    }, [activeThread, propChannelBindings, automationCtx?.channelBindings]);

    const effectiveBots = propBots ?? automationCtx?.bots ?? [];
    const effectiveOnSetTriggerEnabled =
        propOnSetTriggerEnabled ?? automationCtx?.onSetTriggerEnabled;
    const effectiveOnFireTrigger = propOnFireTrigger ?? automationCtx?.onFireTrigger;
    const effectiveOnDeleteTrigger = propOnDeleteTrigger ?? automationCtx?.onDeleteTrigger;
    const effectiveOnPromoteToBot = propOnPromoteToBot ?? automationCtx?.onPromoteToBot;
    const effectiveOnManageInBots = propOnManageInBots ?? automationCtx?.onManageInBots;

    const botById = useMemo(() => {
        const map = new Map<string, BotStatusEntry>();
        for (const entry of effectiveBots) {
            map.set(entry.config.id, entry);
        }
        return map;
    }, [effectiveBots]);

    if (!open || activeThread === undefined) {
        return null;
    }

    const isBotSession = activeThread.isBot === true || activeThread.origin === "bot";
    const showAutomationBlock =
        isBotSession ||
        effectiveTriggers.length > 0 ||
        effectiveBindings.length > 0 ||
        effectiveOnPromoteToBot !== undefined ||
        effectiveOnManageInBots !== undefined;

    const totalAdd = diffFiles.reduce((sum, f) => sum + f.additions, 0);
    const totalDel = diffFiles.reduce((sum, f) => sum + f.deletions, 0);

    const rawModelId = activeThread.model ?? activeDriver?.config.model;
    const modelDescriptor =
        activeDriver?.models?.find((m) => m.id === rawModelId) ??
        activeDriver?.models?.find((m) => m.isDefault === true) ??
        activeDriver?.models?.[0];
    const driverDisplayName =
        activeDriver?.config.name ?? formatDriverLabel(activeThread.driverKind);
    const modelName = resolveFriendlyModelLabel(
        activeDriver,
        activeThread.model,
        activeThread.driverKind,
    );
    const showModelSuffix = modelName.length > 0 && modelName !== driverDisplayName;
    const contextWindow = activeThread.contextWindow ?? modelDescriptor?.contextWindow;

    const hasLatestInput = activeThread.latestInputTokens !== undefined;
    const usedTokens = hasLatestInput
        ? (activeThread.latestInputTokens ?? 0) + (activeThread.latestCachedTokens ?? 0)
        : (activeThread.totalTokens ?? tokenSummary.totalTokens);
    const usagePct =
        contextWindow !== undefined && contextWindow > 0
            ? Math.min(100, Math.round((usedTokens / contextWindow) * 100))
            : undefined;
    const isDangerLimit = usagePct !== undefined && usagePct >= 90;
    const isWarnLimit = usagePct !== undefined && usagePct >= 80 && !isDangerLimit;

    const inputBreakdown = activeThread.latestInputTokens ?? tokenSummary.inputTokens;
    const cachedBreakdown = activeThread.latestCachedTokens ?? tokenSummary.cachedTokens;
    const outputBreakdown = activeThread.latestOutputTokens ?? tokenSummary.outputTokens;
    const totalBreakdown = activeThread.totalTokens ?? tokenSummary.totalTokens;
    const latestCacheHitPct = computeCacheHitPct(inputBreakdown, cachedBreakdown);
    const effectiveExecMode: ExecutionMode = executionMode ?? activeThread.executionMode;
    const strictSupported = activeDriver?.capabilities.disableBuiltinTools !== false;
    const thresholdTickPct = Math.min(98, Math.max(5, autoCompactThresholdPct));
    const hasContextWindow = contextWindow !== undefined && contextWindow > 0;
    const contextFillWidth =
        usagePct !== undefined
            ? usedTokens > 0
                ? `${Math.max(4, usagePct)}%`
                : "0%"
            : usedTokens > 0
              ? "18%"
              : "0%";

    const contextTooltipLines = [
        hasContextWindow && usagePct !== undefined
            ? `Context: ${usagePct}% (${usedTokens.toLocaleString()} / ${contextWindow.toLocaleString()} tokens)`
            : `Context: ${usedTokens.toLocaleString()} tokens`,
        `Input: ${inputBreakdown.toLocaleString()} · Cached: ${cachedBreakdown.toLocaleString()}`,
        `Output: ${outputBreakdown.toLocaleString()} · Total: ${totalBreakdown.toLocaleString()}`,
        `Auto-compact threshold: ${Math.round(autoCompactThresholdPct)}%`,
    ];
    if (toolSurfaceStats !== undefined) {
        contextTooltipLines.push(
            `Tools: ${toolSurfaceStats.directCount} direct · ${toolSurfaceStats.searchableCount} searchable (${toolSurfaceStats.exposureMode}) · DevShell ${toolSurfaceStats.devshellEnabled ? "on" : "off"}`,
        );
    }
    const contextTooltip = contextTooltipLines.join("\n");

    const scripts = activeProject?.scripts ?? [];
    const driverHint =
        activeDriver !== undefined
            ? `${activeDriver.config.name} ${activeDriver.config.command ?? ""}`
            : "";

    const worktreeBranch = activeThread.target.worktree?.branch;

    const showQuotaBlock =
        activeDriver !== undefined &&
        (usageLimits !== undefined || onRefreshDriverUsage !== undefined);

    const refreshingQuota =
        activeDriver !== undefined && refreshingDriverIds.has(activeDriver.config.id);

    const handleRefreshQuota = (): void => {
        if (
            activeDriver === undefined ||
            onRefreshDriverUsage === undefined ||
            refreshingQuota ||
            cooldownRemainingSec > 0
        ) {
            return;
        }
        const targetDriverId = activeDriver.config.id;
        setRefreshingDriverIds((prev) => {
            const next = new Set(prev);
            next.add(targetDriverId);
            return next;
        });
        void onRefreshDriverUsage(targetDriverId)
            .catch(() => undefined)
            .finally(() => {
                setRefreshingDriverIds((prev) => {
                    const next = new Set(prev);
                    next.delete(targetDriverId);
                    return next;
                });
                setNowMs(Date.now());
            });
    };

    const compactIconToneClass = isDangerLimit
        ? " details-context-compact-icon-btn--danger"
        : isWarnLimit
          ? " details-context-compact-icon-btn--warn"
          : "";

    return (
        <aside
            className="thread-details-card"
            aria-label="Thread details"
            data-testid="thread-details-card"
        >
            {/* Block 1: Interactive Instance, Worktree/Branch & Changes */}
            <div className="details-block">
                <div className="details-branch-wrap">
                    <BranchToolbar
                        instanceName={activeThread.target.instance}
                        workspacePath={activeThread.target.path}
                        isWorktree={activeThread.target.worktree !== undefined}
                        worktreeBranch={worktreeBranch}
                        vcsStatus={vcsStatus}
                        vcsLoading={vcsLoading}
                        instances={instances}
                        compact
                        popoverPlacement="bottom"
                        onSwitchBranch={onSwitchBranch}
                        onRefreshVcs={onRefreshVcs}
                        onChangeInstance={onSwitchInstance}
                        onToggleWorktree={onToggleWorktree}
                        onCopyPath={onCopyPath}
                    />
                </div>

                <button type="button" className="details-action-row" onClick={onOpenDiffSheet}>
                    <FileDiffIcon size={13} className="details-row-icon" />
                    <span className="details-row-text">Changes</span>
                    <span className="diff-stats tabular-nums">
                        <span className="diff-add-stat">+{totalAdd}</span>
                        <span className="diff-del-stat">-{totalDel}</span>
                    </span>
                    <ChevronRightIcon size={12} className="details-row-chevron" />
                </button>
            </div>

            <div className="details-divider" />

            {/* Block 2: Project Settings & Scripts (Manage Scripts ALWAYS visible) */}
            {activeProject !== undefined ? (
                <>
                    <div className="details-block">
                        <button
                            type="button"
                            className="details-action-row"
                            onClick={() => onOpenProjectSettings(activeProject.id, "general")}
                        >
                            <SettingsIcon size={13} className="details-row-icon" />
                            <span className="details-row-text">Project Settings</span>
                            <ChevronRightIcon size={12} className="details-row-chevron" />
                        </button>

                        {scripts.length > 0 ? (
                            <div className="details-scripts-list">
                                {scripts.slice(0, 4).map((script) => (
                                    <button
                                        key={script.id}
                                        type="button"
                                        className="details-action-row"
                                        title={script.command}
                                        onClick={() => onRunScript(script)}
                                    >
                                        <PlayIcon size={11} className="details-row-icon" />
                                        <span className="details-row-text">{script.name}</span>
                                        <span className="details-script-cmd mono" dir="ltr">
                                            {script.command}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        ) : null}

                        <button
                            type="button"
                            className="details-action-row details-action-row--muted"
                            onClick={() => onOpenProjectSettings(activeProject.id, "automation")}
                        >
                            <PlusIcon size={13} className="details-row-icon" />
                            <span className="details-row-text">
                                {scripts.length > 0 ? "Manage Scripts" : "Project Scripts"}
                            </span>
                        </button>
                    </div>

                    <div className="details-divider" />
                </>
            ) : null}

            {/* Block 3: Driver/Model, Provider Quota & Subagents */}
            <div className="details-block">
                <div className="details-info-row">
                    <ProviderGlyph
                        driver={activeThread.driverKind}
                        hint={driverHint}
                        accountTag={activeDriver?.config.accountTag}
                        size={14}
                    />
                    <span className="details-row-text">
                        {driverDisplayName}
                        {showModelSuffix ? ` · ${modelName}` : ""}
                    </span>
                </div>

                {showQuotaBlock ? (
                    <div className="details-quota-block" data-testid="details-quota-block">
                        <div className="details-quota-header">
                            <div className="details-quota-title-group">
                                <span className="details-quota-label">Quota</span>
                                {usageLimits !== undefined ? (
                                    <span className="details-quota-checked">
                                        {formatCheckedAgo(usageLimits.checkedAt, nowMs)}
                                    </span>
                                ) : null}
                            </div>
                            {onRefreshDriverUsage !== undefined ? (
                                <button
                                    type="button"
                                    className="details-quota-refresh-btn"
                                    aria-label="Refresh Quota"
                                    disabled={refreshingQuota || cooldownRemainingSec > 0}
                                    title={
                                        cooldownRemainingSec > 0
                                            ? `Quota refresh available in ${formatCooldownSeconds(cooldownRemainingSec)}`
                                            : "Refresh provider usage quota"
                                    }
                                    onClick={handleRefreshQuota}
                                >
                                    <RefreshIcon size={10} />
                                    <span className="tabular-nums">
                                        {refreshingQuota
                                            ? "Checking..."
                                            : cooldownRemainingSec > 0
                                              ? formatCooldownSeconds(cooldownRemainingSec)
                                              : "Refresh Quota"}
                                    </span>
                                </button>
                            ) : null}
                        </div>

                        {usageLimits !== undefined && usageLimits.windows.length > 0 ? (
                            <div className="details-quota-list">
                                {usageLimits.windows.map((win) => {
                                    const remaining = Math.max(
                                        0,
                                        Math.min(100, Math.round(win.remainingPercent)),
                                    );
                                    const tone =
                                        remaining <= 15
                                            ? "danger"
                                            : remaining <= 35
                                              ? "warn"
                                              : "ok";
                                    const resetLabel = formatResetLabel(win.resetsAt, nowMs);
                                    return (
                                        <div key={win.id} className="details-quota-item">
                                            <div className="details-quota-item-top">
                                                <span className="details-quota-window-label">
                                                    {win.label}
                                                </span>
                                                <span
                                                    className={`details-quota-window-pct mono tabular-nums${
                                                        tone !== "ok"
                                                            ? ` details-quota-window-pct--${tone}`
                                                            : ""
                                                    }`}
                                                >
                                                    {remaining}% left
                                                </span>
                                            </div>
                                            <div className="details-quota-bar" aria-hidden="true">
                                                <div
                                                    className={`details-quota-fill${
                                                        tone !== "ok"
                                                            ? ` details-quota-fill--${tone}`
                                                            : ""
                                                    }`}
                                                    style={{ width: `${remaining}%` }}
                                                />
                                            </div>
                                            {resetLabel !== undefined ? (
                                                <span className="details-quota-reset">
                                                    {resetLabel}
                                                </span>
                                            ) : null}
                                        </div>
                                    );
                                })}
                            </div>
                        ) : usageLimits?.unsupported === true ||
                          (usageLimits?.message !== undefined && usageLimits.message.length > 0) ? (
                            <div className="details-quota-note">
                                {usageLimits.message ??
                                    "Quota reporting unavailable for this provider."}
                            </div>
                        ) : null}
                    </div>
                ) : null}

                {subagentCount > 0 ? (
                    <button
                        type="button"
                        className="details-action-row"
                        onClick={onOpenSubagentsSheet}
                    >
                        <BotIcon size={13} className="details-row-icon" />
                        <span className="details-row-text tabular-nums">
                            {subagentCount} {subagentCount === 1 ? "subagent" : "subagents"}
                        </span>
                        <ChevronRightIcon size={12} className="details-row-chevron" />
                    </button>
                ) : null}
            </div>

            <div className="details-divider" />

            {/* Block 4: Interactive Context Progress Meter & Breakdown Popover */}
            <div className="details-block">
                <div
                    className="details-context-row"
                    title={contextTooltip}
                    data-testid="details-context-meter"
                >
                    <button
                        type="button"
                        className={`details-context-trigger${contextBreakdownOpen ? " details-context-trigger--open" : ""}`}
                        aria-expanded={contextBreakdownOpen}
                        aria-label="Toggle context breakdown"
                        onClick={() => setContextBreakdownOpen((prev) => !prev)}
                    >
                        <span className="details-context-label">Context</span>
                        <div className="details-context-bar" aria-hidden="true">
                            <div
                                className={`details-context-fill${
                                    isDangerLimit
                                        ? " details-context-fill--danger"
                                        : isWarnLimit
                                          ? " details-context-fill--warn"
                                          : ""
                                }`}
                                style={{ width: contextFillWidth }}
                            />
                            {hasContextWindow ? (
                                <span
                                    className="details-context-tick"
                                    style={{ left: `${thresholdTickPct}%` }}
                                />
                            ) : null}
                        </div>
                        <span
                            className={`details-context-val mono tabular-nums${
                                isDangerLimit
                                    ? " details-context-val--danger"
                                    : isWarnLimit
                                      ? " details-context-val--warn"
                                      : ""
                            }`}
                        >
                            {hasContextWindow
                                ? `${formatCompactNumber(usedTokens)} / ${formatCompactNumber(contextWindow)}`
                                : `${formatCompactNumber(usedTokens)} tok`}
                        </span>
                        {latestCacheHitPct !== undefined ? (
                            <span
                                className="details-cache-badge mono tabular-nums"
                                title={`Prompt cache hit rate: ${latestCacheHitPct}% (${cachedBreakdown.toLocaleString()} cached tokens)`}
                            >
                                Cache {latestCacheHitPct}%
                            </span>
                        ) : null}
                    </button>
                    <button
                        type="button"
                        className={`details-context-compact-icon-btn${compactIconToneClass}`}
                        aria-label="Compact context"
                        title="Compact context (/compact)"
                        onClick={onCompactContext}
                    >
                        <SparklesIcon size={12} />
                    </button>
                </div>

                {contextBreakdownOpen ? (
                    <div
                        className="details-context-breakdown"
                        data-testid="details-context-breakdown"
                    >
                        <div className="details-breakdown-row">
                            <span className="details-breakdown-key">Window</span>
                            <span className="details-breakdown-val mono tabular-nums">
                                {hasContextWindow && usagePct !== undefined
                                    ? `${formatCompactNumber(usedTokens)} / ${formatCompactNumber(contextWindow)} · ${usagePct}%`
                                    : `${formatCompactNumber(usedTokens)} tok`}
                            </span>
                        </div>
                        <div className="details-breakdown-row">
                            <span className="details-breakdown-key">Auto-Compact</span>
                            <span className="details-breakdown-val mono tabular-nums">
                                {Math.round(autoCompactThresholdPct)}%
                            </span>
                        </div>
                        <div className="details-breakdown-row">
                            <span className="details-breakdown-key">Prompt Cache</span>
                            <span className="details-breakdown-val mono tabular-nums">
                                {latestCacheHitPct !== undefined
                                    ? `${latestCacheHitPct}% · ${formatCompactNumber(cachedBreakdown)} cached`
                                    : "0% · no cache"}
                            </span>
                        </div>
                        <div className="details-breakdown-divider" />
                        <div className="details-breakdown-row">
                            <span className="details-breakdown-key">Execution Mode</span>
                            <span className="details-breakdown-val">
                                {formatExecutionModeDisplay(effectiveExecMode)}
                            </span>
                        </div>
                        {toolSurfaceStats !== undefined ? (
                            <>
                                <div className="details-breakdown-row">
                                    <span className="details-breakdown-key">Tool Exposure</span>
                                    <span className="details-breakdown-val">
                                        {formatExposureModeDisplay(toolSurfaceStats.exposureMode)}
                                    </span>
                                </div>
                                <div className="details-breakdown-row">
                                    <span className="details-breakdown-key">Tool Surface</span>
                                    <span className="details-breakdown-val mono tabular-nums">
                                        {toolSurfaceStats.directCount} core ·{" "}
                                        {toolSurfaceStats.searchableCount} deferred
                                    </span>
                                </div>
                            </>
                        ) : null}
                        {enableProgrammaticToolCalling ? (
                            <div className="details-breakdown-row">
                                <span className="details-breakdown-key">Batching</span>
                                <span className="details-breakdown-ptc-badge">PTC Batch Mode</span>
                            </div>
                        ) : null}

                        <div className="details-breakdown-divider" />

                        {onChangeExecutionMode !== undefined ? (
                            <div
                                className="details-breakdown-modes"
                                role="group"
                                aria-label="Switch execution mode"
                            >
                                {(
                                    [
                                        { value: "devshell-strict", label: "Full DevShell" },
                                        { value: "local-hybrid", label: "Hybrid" },
                                        { value: "devshell-disabled", label: "Off" },
                                    ] as const
                                ).map((opt) => {
                                    const active = effectiveExecMode === opt.value;
                                    const disabled =
                                        opt.value === "devshell-strict" && !strictSupported;
                                    return (
                                        <button
                                            key={opt.value}
                                            type="button"
                                            className={`details-breakdown-mode-btn${active ? " details-breakdown-mode-btn--active" : ""}`}
                                            disabled={disabled}
                                            aria-pressed={active}
                                            onClick={() => onChangeExecutionMode(opt.value)}
                                        >
                                            {opt.label}
                                        </button>
                                    );
                                })}
                            </div>
                        ) : null}

                        <button
                            type="button"
                            className="details-breakdown-compact-btn"
                            onClick={() => {
                                onCompactContext();
                                setContextBreakdownOpen(false);
                            }}
                        >
                            <SparklesIcon size={12} />
                            <span>Compact Context</span>
                        </button>
                    </div>
                ) : null}
            </div>

            {showAutomationBlock ? (
                <>
                    <div className="details-divider" />

                    {/* Block 5: Automation & Channels */}
                    <div className="details-block" data-testid="details-automation-section">
                        <div className="details-automation-head">
                            <span className="details-automation-title">
                                <ZapIcon size={12} />
                                <span>Automation &amp; Channels</span>
                            </span>
                            {isBotSession ? (
                                <span className="details-automation-bot-pill">Bot</span>
                            ) : null}
                        </div>

                        {effectiveBindings.length > 0 ? (
                            <div
                                className="details-automation-badges"
                                data-testid="details-bound-channels"
                            >
                                {effectiveBindings.map((binding) => {
                                    const channel = botById.get(binding.channelId);
                                    const label =
                                        binding.label ?? channel?.config.name ?? binding.channelId;
                                    return (
                                        <span
                                            key={binding.id}
                                            className="details-channel-pill"
                                            title={
                                                binding.targetChatId !== undefined
                                                    ? `${label} (${binding.targetChatId})`
                                                    : label
                                            }
                                        >
                                            <LinkIcon size={10} />
                                            <span>{label}</span>
                                        </span>
                                    );
                                })}
                            </div>
                        ) : null}

                        {effectiveTriggers.length > 0 ? (
                            <div
                                className="details-triggers-list"
                                data-testid="details-triggers-list"
                            >
                                {effectiveTriggers.map((trig) => (
                                    <div
                                        key={trig.id}
                                        className="details-trigger-item"
                                        data-testid={`details-trigger-${trig.id}`}
                                    >
                                        <div className="details-trigger-item-copy">
                                            <span
                                                className="details-trigger-item-name"
                                                title={trig.label}
                                            >
                                                {trig.label}
                                            </span>
                                            <span className="details-trigger-item-kind">
                                                {formatTriggerMatcherKind(trig.matchers[0])}
                                            </span>
                                        </div>

                                        <div className="details-trigger-item-actions">
                                            {effectiveOnSetTriggerEnabled !== undefined ? (
                                                <button
                                                    type="button"
                                                    role="switch"
                                                    aria-checked={trig.enabled}
                                                    aria-label={`Toggle trigger ${trig.label}`}
                                                    className={`details-mini-switch${trig.enabled ? " details-mini-switch--on" : ""}`}
                                                    onClick={() =>
                                                        void effectiveOnSetTriggerEnabled(
                                                            trig.id,
                                                            !trig.enabled,
                                                        )
                                                    }
                                                />
                                            ) : null}
                                            {effectiveOnFireTrigger !== undefined ? (
                                                <button
                                                    type="button"
                                                    className="details-mini-icon-btn"
                                                    aria-label={`Fire trigger ${trig.label}`}
                                                    title="Fire trigger now"
                                                    onClick={() =>
                                                        void effectiveOnFireTrigger(trig.id)
                                                    }
                                                >
                                                    <PlayIcon size={10} />
                                                </button>
                                            ) : null}
                                            {effectiveOnDeleteTrigger !== undefined ? (
                                                <button
                                                    type="button"
                                                    className="details-mini-icon-btn details-mini-icon-btn--danger"
                                                    aria-label={`Delete trigger ${trig.label}`}
                                                    title="Delete trigger"
                                                    onClick={() =>
                                                        void effectiveOnDeleteTrigger(trig.id)
                                                    }
                                                >
                                                    <TrashIcon size={10} />
                                                </button>
                                            ) : null}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        ) : effectiveBindings.length === 0 ? (
                            <div className="details-automation-empty">
                                No triggers or channels bound.
                            </div>
                        ) : null}

                        {!isBotSession && effectiveOnPromoteToBot !== undefined ? (
                            <button
                                type="button"
                                className="details-action-row"
                                data-testid="details-promote-bot-btn"
                                onClick={() => void effectiveOnPromoteToBot(activeThread)}
                            >
                                <BotIcon size={13} className="details-row-icon" />
                                <span className="details-row-text">Promote to Bot Session</span>
                                <ChevronRightIcon size={12} className="details-row-chevron" />
                            </button>
                        ) : null}

                        {effectiveOnManageInBots !== undefined &&
                        (isBotSession ||
                            effectiveTriggers.length > 0 ||
                            effectiveBindings.length > 0) ? (
                            <button
                                type="button"
                                className="details-action-row"
                                data-testid="details-manage-bots-btn"
                                onClick={() => effectiveOnManageInBots(activeThread.id)}
                            >
                                <BotIcon size={13} className="details-row-icon" />
                                <span className="details-row-text">Manage in Bots</span>
                                <ChevronRightIcon size={12} className="details-row-chevron" />
                            </button>
                        ) : null}
                    </div>
                </>
            ) : null}
        </aside>
    );
}
