import type * as C from "@portable-devshell/harness-contracts";
import { useContext, useEffect, useMemo, useState } from "react";
import * as Fmt from "../../lib/format.js";
import { t, useI18n } from "../../lib/i18n.js";
import "../../styles/bots.css";
import "../../styles/panels.css";
import { BranchToolbar } from "../chat/BranchToolbar.js";
import * as Ic from "../ui/Icons.js";
import {
    formatCheckedAgo,
    formatCooldown,
    useDebouncedQuery,
    useQuotaCooldown,
} from "../ui/Primitives.js";
import {
    ThreadAutomationContext,
    type ThreadAutomationContextValue,
} from "./ThreadAutomationContext.js";

export { ThreadAutomationContext, type ThreadAutomationContextValue };

export interface ThreadDetailsCardProps {
    open: boolean;
    activeThread?: C.ThreadRecord;
    activeProject?: C.ProjectRecord;
    allThreads: readonly C.ThreadRecord[];
    drivers: readonly C.DriverStatusEntry[];
    turns: readonly C.TurnRecord[];
    diffFiles: readonly C.DiffFileRecord[];
    onOpenProjectSettings: (projectId: string, tab?: "general" | "automation") => void;
    onOpenDiffSheet: () => void;
    onOpenSubagentsSheet: () => void;
    onRunScript: (script: C.ProjectScriptRecord) => void;
    onCompactContext: () => void;
    vcsStatus?: C.VcsStatusResponse;
    vcsLoading?: boolean;
    instances?: readonly C.InstanceStatusEntry[];
    onSwitchBranch?: (branch: string, options?: { create?: boolean }) => void | Promise<void>;
    onRefreshVcs?: () => void;
    onSwitchInstance?: (instanceName: string) => void;
    onToggleWorktree?: (useWorktree: boolean) => void;
    onCopyPath?: (path: string) => void;
    onRefreshDriverUsage?: (driverInstanceId: string) => Promise<void>;
    autoCompactThresholdPct?: number;
    toolSurfaceStats?: C.ThreadToolSurfaceStats;
    preparedCompactionReady?: boolean;
    executionMode?: C.ExecutionMode;
    enableProgrammaticToolCalling?: boolean;
    onChangeExecutionMode?: (mode: C.ExecutionMode) => void;
    onSelectThread?: (threadId: string) => void;
    onRegenerateTitle?: () => void;
    onLoadThreadPorts?: (threadId: string) => Promise<C.ListeningPortEntry[]>;
}

const EXEC_MODES: readonly [C.ExecutionMode, string][] = [
    ["devshell-strict", "Full DevShell"],
    ["local-hybrid", "Hybrid"],
    ["devshell-disabled", "Off"],
];
const EXPOSURE_LABELS: Record<C.McpToolExposureMode, string> = {
    "deferred-proxy": "Progressive (proxy)",
    deferred: "Progressive (list)",
    eager: "Eager",
};

const triggerKind = (m?: C.EventMatcher) =>
    !m
        ? "Trigger"
        : m.kind === "timer"
          ? m.cron !== undefined
              ? "Cron"
              : "Timer"
          : m.kind[0]!.toUpperCase() + m.kind.slice(1);
const resetLabel = (iso: string | undefined, nowMs: number) => {
    if (!iso) return undefined;
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return undefined;
    const sec = Math.floor((ms - nowMs) / 1000);
    if (sec <= 0) return t("Resets soon");
    if (sec < 3600) return t("Resets in {m}m", { m: Math.max(1, Math.ceil(sec / 60)) });
    if (sec < 86_400) {
        const h = Math.floor(sec / 3600),
            m = Math.floor((sec % 3600) / 60);
        return m > 0 ? t("Resets in {h}h {m}m", { h, m }) : t("Resets in {h}h", { h });
    }
    const s = Fmt.formatTimeShort(iso);
    return s ? t("Resets {time}", { time: s }) : undefined;
};

export function ThreadDetailsCard(p: ThreadDetailsCardProps) {
    const { t } = useI18n();
    const {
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
        preparedCompactionReady = false,
        executionMode,
        enableProgrammaticToolCalling = false,
        onChangeExecutionMode,
        onSelectThread,
        onRegenerateTitle,
        onLoadThreadPorts,
    } = p;

    const ctx = useContext(ThreadAutomationContext);
    const [refIds, setRefIds] = useState<ReadonlySet<string>>(() => new Set());
    const [bdOpen, setBdOpen] = useState(false);

    useEffect(() => {
        setBdOpen(false);
    }, [activeThread?.id, open]);

    const tokSum = useMemo(() => Fmt.computeTokenUsageSummary(turns), [turns]);
    const subCount = useMemo(
        () =>
            activeThread
                ? allThreads.filter(
                      (t) => t.sid === activeThread.sid && t.parentThreadId && !t.isSideChat,
                  ).length
                : 0,
        [activeThread, allThreads],
    );
    const sideChats = useMemo(
        () =>
            activeThread
                ? allThreads.filter((t) => t.parentThreadId === activeThread.id && t.isSideChat)
                : [],
        [activeThread, allThreads],
    );
    const { data: ports = [] } = useDebouncedQuery(
        open && Boolean(activeThread && onLoadThreadPorts),
        [activeThread?.id, onLoadThreadPorts],
        () => onLoadThreadPorts!(activeThread!.id),
    );
    const drv = useMemo(
        () =>
            activeThread
                ? drivers.find((d) => d.config.id === activeThread.driverInstanceId)
                : undefined,
        [activeThread, drivers],
    );
    const ul = drv?.usageLimits;
    const { cooldownSec: cdSec, nowMs, refreshNow } = useQuotaCooldown(ul, open);

    const effTrigs = useMemo(
        () =>
            activeThread ? (ctx?.triggers ?? []).filter((t) => t.threadId === activeThread.id) : [],
        [activeThread, ctx?.triggers],
    );
    const effBinds = useMemo(
        () =>
            activeThread
                ? (ctx?.channelBindings ?? []).filter((b) => b.threadId === activeThread.id)
                : [],
        [activeThread, ctx?.channelBindings],
    );
    const effBots = ctx?.bots ?? [];
    const onSetTrig = ctx?.onSetTriggerEnabled;
    const onFireTrig = ctx?.onFireTrigger;
    const onDelTrig = ctx?.onDeleteTrigger;
    const onPromote = ctx?.onPromoteToBot;
    const onManage = ctx?.onManageInBots;
    const botById = useMemo(() => new Map(effBots.map((b) => [b.config.id, b])), [effBots]);

    if (!open || !activeThread) return null;

    const isBot = activeThread.isBot === true || activeThread.origin === "bot";
    const showAuto =
        isBot ||
        effTrigs.length > 0 ||
        effBinds.length > 0 ||
        onPromote !== undefined ||
        onManage !== undefined;
    const totalAdd = diffFiles.reduce((s, f) => s + f.additions, 0);
    const totalDel = diffFiles.reduce((s, f) => s + f.deletions, 0);
    const rawM = activeThread.model ?? drv?.config.model;
    const mDesc =
        drv?.models?.find((m) => m.id === rawM) ??
        drv?.models?.find((m) => m.isDefault) ??
        drv?.models?.[0];
    const drvName = drv?.config.name ?? Fmt.formatDriverLabel(activeThread.driverKind);
    const mName = Fmt.resolveFriendlyModelLabel(drv, activeThread.model, activeThread.driverKind);
    const ctxWin = activeThread.contextWindow ?? mDesc?.contextWindow;
    const used =
        activeThread.latestInputTokens !== undefined
            ? activeThread.latestInputTokens + (activeThread.latestCachedTokens ?? 0)
            : (activeThread.totalTokens ?? tokSum.totalTokens);
    const hasWin = ctxWin !== undefined && ctxWin > 0;
    const pct = hasWin ? Math.min(100, Math.round((used / ctxWin) * 100)) : undefined;
    const tone =
        pct !== undefined && pct >= 90
            ? "--danger"
            : pct !== undefined && pct >= 80
              ? "--warn"
              : "";
    const inTok = activeThread.latestInputTokens ?? tokSum.inputTokens;
    const caTok = activeThread.latestCachedTokens ?? tokSum.cachedTokens;
    const outTok = activeThread.latestOutputTokens ?? tokSum.outputTokens;
    const totTok = activeThread.totalTokens ?? tokSum.totalTokens;
    const cachePct = Fmt.computeCacheHitPct(inTok, caTok);
    const effMode: C.ExecutionMode = executionMode ?? activeThread.executionMode;
    const strictOk = drv?.capabilities.disableBuiltinTools !== false;
    const cacheExpMs = activeThread.promptCacheExpiresAt
        ? Date.parse(activeThread.promptCacheExpiresAt)
        : Number.NaN;
    const cacheTtlLabel = Number.isNaN(cacheExpMs)
        ? undefined
        : cacheExpMs > nowMs
          ? t("Cache TTL {m}m", { m: Math.max(1, Math.ceil((cacheExpMs - nowMs) / 60_000)) })
          : t("Cache expired");
    const fillW =
        pct !== undefined ? (used > 0 ? `${Math.max(4, pct)}%` : "0%") : used > 0 ? "18%" : "0%";

    const tooltip = [
        hasWin && pct !== undefined
            ? `Context: ${pct}% (${used.toLocaleString()} / ${ctxWin.toLocaleString()} tokens)`
            : `Context: ${used.toLocaleString()} tokens`,
        `Input: ${inTok.toLocaleString()} · Cached: ${caTok.toLocaleString()}`,
        `Output: ${outTok.toLocaleString()} · Total: ${totTok.toLocaleString()}`,
        `Auto-compact threshold: ${Math.round(autoCompactThresholdPct)}%`,
        ...(toolSurfaceStats
            ? [
                  `Tools: ${toolSurfaceStats.directCount} direct · ${toolSurfaceStats.searchableCount} searchable (${toolSurfaceStats.exposureMode}) · DevShell ${toolSurfaceStats.devshellEnabled ? "on" : "off"}`,
              ]
            : []),
    ].join("\n");

    const scripts = activeProject?.scripts ?? [];
    const refQuota = drv !== undefined && refIds.has(drv.config.id);
    const bdRows: readonly [string, string, boolean?][] = [
        [
            t("Window"),
            hasWin && pct !== undefined
                ? `${Fmt.formatCompactNumber(used)} / ${Fmt.formatCompactNumber(ctxWin)} · ${pct}%`
                : `${Fmt.formatCompactNumber(used)} tok`,
            true,
        ],
        [t("Auto-Compact"), `${Math.round(autoCompactThresholdPct)}%`, true],
        [
            t("Prompt Cache"),
            cachePct !== undefined
                ? t("{pct}% · {cached} cached", {
                      pct: cachePct,
                      cached: Fmt.formatCompactNumber(caTok),
                  })
                : t("0% · no cache"),
            true,
        ],
    ];

    return (
        <aside
            className="thread-details-card"
            aria-label={t("Thread details")}
            data-testid="thread-details-card"
        >
            <div className="details-block">
                <div className="details-branch-wrap">
                    <BranchToolbar
                        instanceName={activeThread.target.instance}
                        workspacePath={activeThread.target.path}
                        isWorktree={activeThread.target.worktree !== undefined}
                        worktreeBranch={activeThread.target.worktree?.branch}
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
                    <Ic.FileDiffIcon size={13} className="details-row-icon" />
                    <span className="details-row-text">{t("Changes")}</span>
                    <span className="diff-stats tabular-nums">
                        <span className="diff-add-stat">+{totalAdd}</span>
                        <span className="diff-del-stat">-{totalDel}</span>
                    </span>
                    <Ic.ChevronRightIcon size={12} className="details-row-chevron" />
                </button>
                {onRegenerateTitle && (
                    <button
                        type="button"
                        className="details-action-row"
                        data-testid="details-regen-title-btn"
                        onClick={onRegenerateTitle}
                    >
                        <Ic.SparklesIcon size={13} className="details-row-icon" />
                        <span className="details-row-text">{t("Regenerate Title")}</span>
                    </button>
                )}
            </div>
            <div className="details-divider" />

            {activeProject && (
                <>
                    <div className="details-block">
                        <button
                            type="button"
                            className="details-action-row"
                            onClick={() => onOpenProjectSettings(activeProject.id, "general")}
                        >
                            <Ic.SettingsIcon size={13} className="details-row-icon" />
                            <span className="details-row-text">{t("Project Settings")}</span>
                            <Ic.ChevronRightIcon size={12} className="details-row-chevron" />
                        </button>
                        {scripts.length > 0 && (
                            <div className="details-scripts-list">
                                {scripts.slice(0, 4).map((s) => (
                                    <button
                                        key={s.id}
                                        type="button"
                                        className="details-action-row"
                                        title={s.command}
                                        onClick={() => onRunScript(s)}
                                    >
                                        <Ic.PlayIcon size={11} className="details-row-icon" />
                                        <span className="details-row-text">{s.name}</span>
                                        <span className="details-script-cmd mono" dir="ltr">
                                            {s.command}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        )}
                        <button
                            type="button"
                            className="details-action-row details-action-row--muted"
                            onClick={() => onOpenProjectSettings(activeProject.id, "automation")}
                        >
                            <Ic.PlusIcon size={13} className="details-row-icon" />
                            <span className="details-row-text">
                                {scripts.length > 0 ? t("Manage Scripts") : t("Project Scripts")}
                            </span>
                        </button>
                    </div>
                    <div className="details-divider" />
                </>
            )}

            <div className="details-block">
                <div className="details-info-row">
                    <Ic.ProviderGlyph
                        driver={activeThread.driverKind}
                        hint={drv ? `${drv.config.name} ${drv.config.command ?? ""}` : ""}
                        accountTag={drv?.config.accountTag}
                        size={14}
                    />
                    <span className="details-row-text">
                        {drvName}
                        {mName && mName !== drvName ? ` · ${mName}` : ""}
                    </span>
                </div>
                {drv && (ul || onRefreshDriverUsage) && (
                    <div className="details-quota-block" data-testid="details-quota-block">
                        <div className="details-quota-header">
                            <div className="details-quota-title-group">
                                <span className="details-quota-label">{t("Quota")}</span>
                                {ul && (
                                    <span className="details-quota-checked">
                                        {formatCheckedAgo(ul.checkedAt, nowMs) ?? ""}
                                    </span>
                                )}
                            </div>
                            {onRefreshDriverUsage && (
                                <button
                                    type="button"
                                    className="details-quota-refresh-btn"
                                    aria-label={t("Refresh Quota")}
                                    disabled={refQuota || cdSec > 0}
                                    title={
                                        cdSec > 0
                                            ? t("Quota refresh available in {cooldown}", {
                                                  cooldown: formatCooldown(cdSec),
                                              })
                                            : t("Refresh provider usage quota")
                                    }
                                    onClick={() => {
                                        if (refQuota || cdSec > 0) return;
                                        const id = drv.config.id;
                                        setRefIds((pr) => new Set(pr).add(id));
                                        void onRefreshDriverUsage(id)
                                            .catch(() => undefined)
                                            .finally(() => {
                                                setRefIds((pr) => {
                                                    const n = new Set(pr);
                                                    n.delete(id);
                                                    return n;
                                                });
                                                refreshNow();
                                            });
                                    }}
                                >
                                    <Ic.RefreshIcon size={10} />
                                    <span className="tabular-nums">
                                        {refQuota
                                            ? t("Checking...")
                                            : cdSec > 0
                                              ? formatCooldown(cdSec)
                                              : t("Refresh Quota")}
                                    </span>
                                </button>
                            )}
                        </div>
                        {ul && ul.windows.length > 0 ? (
                            <div className="details-quota-list">
                                {ul.windows.map((w) => {
                                    const rem = Math.max(
                                        0,
                                        Math.min(100, Math.round(w.remainingPercent)),
                                    );
                                    const qt = rem <= 15 ? "--danger" : rem <= 35 ? "--warn" : "";
                                    const rl = resetLabel(w.resetsAt, nowMs);
                                    return (
                                        <div key={w.id} className="details-quota-item">
                                            <div className="details-quota-item-top">
                                                <span className="details-quota-window-label">
                                                    {w.label}
                                                </span>
                                                <span
                                                    className={`details-quota-window-pct mono tabular-nums${qt ? ` details-quota-window-pct${qt}` : ""}`}
                                                >
                                                    {t("{rem}% left", { rem })}
                                                </span>
                                            </div>
                                            <div className="details-quota-bar" aria-hidden="true">
                                                <div
                                                    className={`details-quota-fill${qt ? ` details-quota-fill${qt}` : ""}`}
                                                    style={{ width: `${rem}%` }}
                                                />
                                            </div>
                                            {rl && (
                                                <span className="details-quota-reset">{rl}</span>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        ) : ul?.unsupported || ul?.message ? (
                            <div className="details-quota-note">
                                {ul.message ?? t("Quota reporting unavailable for this provider.")}
                            </div>
                        ) : null}
                    </div>
                )}
                {subCount > 0 && (
                    <button
                        type="button"
                        className="details-action-row"
                        onClick={onOpenSubagentsSheet}
                    >
                        <Ic.BotIcon size={13} className="details-row-icon" />
                        <span className="details-row-text tabular-nums">
                            {t(subCount === 1 ? "{count} subagent" : "{count} subagents", {
                                count: subCount,
                            })}
                        </span>
                        <Ic.ChevronRightIcon size={12} className="details-row-chevron" />
                    </button>
                )}
                {sideChats.length > 0 && (
                    <div className="details-sublist" data-testid="details-side-chats">
                        <div className="details-quota-label">
                            {t("Side Chats ({count})", { count: sideChats.length })}
                        </div>
                        {sideChats.map((sc) => (
                            <button
                                key={sc.id}
                                type="button"
                                className="details-action-row"
                                onClick={() => onSelectThread?.(sc.id)}
                            >
                                <Ic.MessageSquareIcon size={12} className="details-row-icon" />
                                <span className="details-row-text">{sc.title}</span>
                                <Ic.ChevronRightIcon size={12} className="details-row-chevron" />
                            </button>
                        ))}
                    </div>
                )}
                {ports.length > 0 && (
                    <div className="details-sublist" data-testid="details-ports-list">
                        <div className="details-quota-label">{t("Listening Ports")}</div>
                        {ports.map((pt) => (
                            <a
                                key={pt.port}
                                href={pt.url}
                                target="_blank"
                                rel="noreferrer noopener"
                                className="details-action-row details-port-link"
                            >
                                <Ic.GlobeIcon size={12} className="details-row-icon" />
                                <span className="details-row-text mono tabular-nums">
                                    :{pt.port}
                                </span>
                                {pt.command && (
                                    <span className="details-script-cmd mono">{pt.command}</span>
                                )}
                                <Ic.ArrowUpRightIcon size={11} className="details-row-chevron" />
                            </a>
                        ))}
                    </div>
                )}
            </div>
            <div className="details-divider" />

            <div className="details-block">
                <div
                    className="details-context-row"
                    title={tooltip}
                    data-testid="details-context-meter"
                >
                    <button
                        type="button"
                        className={`details-context-trigger${bdOpen ? " details-context-trigger--open" : ""}`}
                        aria-expanded={bdOpen}
                        aria-label={t("Toggle context breakdown")}
                        onClick={() => setBdOpen((x) => !x)}
                    >
                        <span className="details-context-label">{t("Context")}</span>
                        <div className="details-context-bar" aria-hidden="true">
                            <div
                                className={`details-context-fill${tone ? ` details-context-fill${tone}` : ""}`}
                                style={{ width: fillW }}
                            />
                            {hasWin && (
                                <span
                                    className="details-context-tick"
                                    style={{
                                        left: `${Math.min(98, Math.max(5, autoCompactThresholdPct))}%`,
                                    }}
                                />
                            )}
                        </div>
                        <span
                            className={`details-context-val mono tabular-nums${tone ? ` details-context-val${tone}` : ""}`}
                        >
                            {hasWin
                                ? `${Fmt.formatCompactNumber(used)} / ${Fmt.formatCompactNumber(ctxWin)}`
                                : `${Fmt.formatCompactNumber(used)} tok`}
                        </span>
                        {cachePct !== undefined && (
                            <span
                                className="details-cache-badge mono tabular-nums"
                                title={`Prompt cache hit rate: ${cachePct}% (${caTok.toLocaleString()} cached tokens)`}
                            >
                                {t("Cache {pct}%", { pct: cachePct })}
                            </span>
                        )}
                    </button>
                    <button
                        type="button"
                        className={`details-context-compact-icon-btn${tone ? ` details-context-compact-icon-btn${tone}` : ""}`}
                        aria-label={t("Compact context")}
                        title={t("Compact context (/compact)")}
                        onClick={onCompactContext}
                    >
                        <Ic.SparklesIcon size={12} />
                    </button>
                </div>
                {(cacheTtlLabel || preparedCompactionReady) && (
                    <div className="details-cache-meta-row" data-testid="details-cache-badges">
                        {cacheTtlLabel && (
                            <span className="details-cache-badge mono tabular-nums">
                                {cacheTtlLabel}
                            </span>
                        )}
                        {preparedCompactionReady && (
                            <span className="details-cache-badge details-cache-badge--ready">
                                {t("Prepared compaction ready")}
                            </span>
                        )}
                    </div>
                )}

                {bdOpen && (
                    <div
                        className="details-context-breakdown"
                        data-testid="details-context-breakdown"
                    >
                        {bdRows.map(([k, v, m]) => (
                            <div key={k} className="details-breakdown-row">
                                <span className="details-breakdown-key">{k}</span>
                                <span
                                    className={`details-breakdown-val${m ? " mono tabular-nums" : ""}`}
                                >
                                    {v}
                                </span>
                            </div>
                        ))}
                        <div className="details-breakdown-divider" />
                        <div className="details-breakdown-row">
                            <span className="details-breakdown-key">{t("Execution Mode")}</span>
                            <span className="details-breakdown-val">
                                {t(EXEC_MODES.find(([v]) => v === effMode)?.[1] ?? "")}
                            </span>
                        </div>
                        {toolSurfaceStats && (
                            <>
                                <div className="details-breakdown-row">
                                    <span className="details-breakdown-key">
                                        {t("Tool Exposure")}
                                    </span>
                                    <span className="details-breakdown-val">
                                        {t(EXPOSURE_LABELS[toolSurfaceStats.exposureMode])}
                                    </span>
                                </div>
                                <div className="details-breakdown-row">
                                    <span className="details-breakdown-key">
                                        {t("Tool Surface")}
                                    </span>
                                    <span className="details-breakdown-val mono tabular-nums">
                                        {t("{direct} core · {searchable} deferred", {
                                            direct: toolSurfaceStats.directCount,
                                            searchable: toolSurfaceStats.searchableCount,
                                        })}
                                    </span>
                                </div>
                            </>
                        )}
                        {enableProgrammaticToolCalling && (
                            <div className="details-breakdown-row">
                                <span className="details-breakdown-key">{t("Batching")}</span>
                                <span className="details-breakdown-ptc-badge">
                                    {t("PTC Batch Mode")}
                                </span>
                            </div>
                        )}
                        <div className="details-breakdown-divider" />
                        {onChangeExecutionMode && (
                            <div
                                className="details-breakdown-modes"
                                role="group"
                                aria-label={t("Switch execution mode")}
                            >
                                {EXEC_MODES.map(([val, lbl]) => (
                                    <button
                                        key={val}
                                        type="button"
                                        className={`details-breakdown-mode-btn${effMode === val ? " details-breakdown-mode-btn--active" : ""}`}
                                        disabled={val === "devshell-strict" && !strictOk}
                                        aria-pressed={effMode === val}
                                        onClick={() => onChangeExecutionMode(val)}
                                    >
                                        {t(lbl)}
                                    </button>
                                ))}
                            </div>
                        )}
                        <button
                            type="button"
                            className="details-breakdown-compact-btn"
                            onClick={() => {
                                onCompactContext();
                                setBdOpen(false);
                            }}
                        >
                            <Ic.SparklesIcon size={12} />
                            <span>{t("Compact Context")}</span>
                        </button>
                    </div>
                )}
            </div>

            {showAuto && (
                <>
                    <div className="details-divider" />
                    <div className="details-block" data-testid="details-automation-section">
                        <div className="details-automation-head">
                            <span className="details-automation-title">
                                <Ic.ZapIcon size={12} />
                                <span>{t("Automation & Channels")}</span>
                            </span>
                            {isBot && (
                                <span className="details-automation-bot-pill">{t("Bot")}</span>
                            )}
                        </div>
                        {effBinds.length > 0 && (
                            <div
                                className="details-automation-badges"
                                data-testid="details-bound-channels"
                            >
                                {effBinds.map((b) => {
                                    const label =
                                        b.label ??
                                        botById.get(b.channelId)?.config.name ??
                                        b.channelId;
                                    return (
                                        <span
                                            key={b.id}
                                            className="details-channel-pill"
                                            title={
                                                b.targetChatId
                                                    ? `${label} (${b.targetChatId})`
                                                    : label
                                            }
                                        >
                                            <Ic.LinkIcon size={10} />
                                            <span>{label}</span>
                                        </span>
                                    );
                                })}
                            </div>
                        )}
                        {effTrigs.length > 0 ? (
                            <div
                                className="details-triggers-list"
                                data-testid="details-triggers-list"
                            >
                                {effTrigs.map((tr) => (
                                    <div
                                        key={tr.id}
                                        className="details-trigger-item"
                                        data-testid={`details-trigger-${tr.id}`}
                                    >
                                        <div className="details-trigger-item-copy">
                                            <span
                                                className="details-trigger-item-name"
                                                title={tr.label}
                                            >
                                                {tr.label}
                                            </span>
                                            <span className="details-trigger-item-kind">
                                                {triggerKind(tr.matchers[0])}
                                            </span>
                                        </div>
                                        <div className="details-trigger-item-actions">
                                            {onSetTrig && (
                                                <button
                                                    type="button"
                                                    role="switch"
                                                    aria-checked={tr.enabled}
                                                    aria-label={`Toggle trigger ${tr.label}`}
                                                    className={`details-mini-switch${tr.enabled ? " details-mini-switch--on" : ""}`}
                                                    onClick={() =>
                                                        void onSetTrig(tr.id, !tr.enabled)
                                                    }
                                                />
                                            )}
                                            {onFireTrig && (
                                                <button
                                                    type="button"
                                                    className="details-mini-icon-btn"
                                                    aria-label={`Fire trigger ${tr.label}`}
                                                    title={t("Fire trigger now")}
                                                    onClick={() => void onFireTrig(tr.id)}
                                                >
                                                    <Ic.PlayIcon size={10} />
                                                </button>
                                            )}
                                            {onDelTrig && (
                                                <button
                                                    type="button"
                                                    className="details-mini-icon-btn details-mini-icon-btn--danger"
                                                    aria-label={`Delete trigger ${tr.label}`}
                                                    title={t("Delete trigger")}
                                                    onClick={() => void onDelTrig(tr.id)}
                                                >
                                                    <Ic.TrashIcon size={10} />
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        ) : effBinds.length === 0 ? (
                            <div className="details-automation-empty">
                                {t("No triggers or channels bound.")}
                            </div>
                        ) : null}
                        {!isBot && onPromote && (
                            <button
                                type="button"
                                className="details-action-row"
                                data-testid="details-promote-bot-btn"
                                onClick={() => void onPromote(activeThread)}
                            >
                                <Ic.BotIcon size={13} className="details-row-icon" />
                                <span className="details-row-text">
                                    {t("Promote to Bot Session")}
                                </span>
                                <Ic.ChevronRightIcon size={12} className="details-row-chevron" />
                            </button>
                        )}
                        {onManage && (isBot || effTrigs.length > 0 || effBinds.length > 0) && (
                            <button
                                type="button"
                                className="details-action-row"
                                data-testid="details-manage-bots-btn"
                                onClick={() => onManage(activeThread.id)}
                            >
                                <Ic.BotIcon size={13} className="details-row-icon" />
                                <span className="details-row-text">{t("Manage in Bots")}</span>
                                <Ic.ChevronRightIcon size={12} className="details-row-chevron" />
                            </button>
                        )}
                    </div>
                </>
            )}
        </aside>
    );
}
