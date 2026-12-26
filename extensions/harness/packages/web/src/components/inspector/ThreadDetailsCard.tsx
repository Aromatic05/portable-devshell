import type * as C from "@portable-devshell/harness-contracts";
import { useContext, useEffect, useMemo, useState } from "react";
import * as Fmt from "../../lib/format.js";
import { t, useI18n } from "../../lib/i18n.js";
import "../../styles/bots.css";
import "../../styles/panels.css";
import * as Ic from "../ui/Icons.js";
import {
    formatCheckedAgo,
    formatCooldown,
    Tag,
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
    allThreads: readonly C.ThreadRecord[];
    drivers: readonly C.DriverStatusEntry[];
    turns: readonly C.TurnRecord[];
    queuedTurns?: readonly C.TurnRecord[];
    pendingApprovals?: readonly C.ApprovalRecord[];
    pendingQuestions?: readonly C.UserQuestionRecord[];
    diffFiles: readonly C.DiffFileRecord[];
    items?: readonly C.StepItem[];
    planSteps?: readonly C.ThreadPlanStep[];
    onOpenDiffSheet: () => void;
    onOpenFilesSheet?: () => void;
    onOpenBrowserSheet?: () => void;
    onToggleTerminal?: () => void;
    onOpenSubagentsSheet: () => void;
    onClose?: () => void;
    onCompactContext: () => void;
    onRefreshDriverUsage?: (driverInstanceId: string) => Promise<void>;
    autoCompactThresholdPct?: number;
    toolSurfaceStats?: C.ThreadToolSurfaceStats;
    preparedCompactionReady?: boolean;
    executionMode?: C.ExecutionMode;
    enableProgrammaticToolCalling?: boolean;
    onChangeExecutionMode?: (mode: C.ExecutionMode) => void;
    onSelectThread?: (threadId: string) => void;
    onLoadThreadPorts?: (threadId: string) => Promise<C.ListeningPortEntry[]>;
    onLoadThreadActivity?: (threadId: string) => Promise<C.ThreadActivitySnapshot>;
}

const EMPTY_ITEMS: readonly C.StepItem[] = [];
const EMPTY_TURNS: readonly C.TurnRecord[] = [];
const EMPTY_APPROVALS: readonly C.ApprovalRecord[] = [];
const EMPTY_QUESTIONS: readonly C.UserQuestionRecord[] = [];
const EMPTY_PLAN_STEPS: readonly C.ThreadPlanStep[] = [];
const EMPTY_PORTS: readonly C.ListeningPortEntry[] = [];
const ESC_BLOCKING_OVERLAY_SEL =
    '.ui-dialog, [role="dialog"], [role="menu"], .find-bar, .fv-find-bar, .popover-menu-panel, .trigger-popover, .step-edit-choice';

const bgStatusLabel = (status: C.ThreadBackgroundStatus, tr: (k: string) => string): string =>
    status === "running"
        ? tr("Running")
        : status === "waiting"
          ? tr("Waiting")
          : status === "queued"
            ? tr("Queued")
            : status === "failed"
              ? tr("Failed")
              : tr("Done");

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

const isActiveStatus = (s: C.ThreadBackgroundStatus): boolean =>
    s === "running" || s === "waiting" || s === "queued";

export function ThreadDetailsCard(p: ThreadDetailsCardProps) {
    const { t } = useI18n();
    const {
        open,
        activeThread,
        allThreads,
        drivers,
        turns,
        queuedTurns = EMPTY_TURNS,
        pendingApprovals = EMPTY_APPROVALS,
        pendingQuestions = EMPTY_QUESTIONS,
        diffFiles,
        items = EMPTY_ITEMS,
        planSteps: propPlanSteps,
        onOpenDiffSheet,
        onOpenFilesSheet,
        onOpenBrowserSheet,
        onToggleTerminal,
        onOpenSubagentsSheet,
        onClose,
        onCompactContext,
        onRefreshDriverUsage,
        autoCompactThresholdPct = 75,
        toolSurfaceStats,
        preparedCompactionReady = false,
        executionMode,
        enableProgrammaticToolCalling = false,
        onChangeExecutionMode,
        onSelectThread,
        onLoadThreadPorts,
        onLoadThreadActivity,
    } = p;

    const ctx = useContext(ThreadAutomationContext);
    const [refIds, setRefIds] = useState<ReadonlySet<string>>(() => new Set());
    const [bdOpen, setBdOpen] = useState(false);
    const [quotaOpen, setQuotaOpen] = useState(false);
    const [bgOpen, setBgOpen] = useState(true);
    const [confirmTrigDelId, setConfirmTrigDelId] = useState<string | undefined>();
    const [activityTick, setActivityTick] = useState(0);

    useEffect(() => {
        setBdOpen(false);
        setQuotaOpen(false);
        setConfirmTrigDelId(undefined);
    }, [activeThread?.id, open]);

    // Escape closes floating details card (unless focused in editable/terminal or higher overlay is open)
    useEffect(() => {
        if (!open || !onClose) return undefined;
        const onKey = (e: globalThis.KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.key !== "Escape")
                return;
            const target =
                e.target instanceof HTMLElement
                    ? e.target
                    : document.activeElement instanceof HTMLElement
                      ? document.activeElement
                      : null;
            if (
                target &&
                (target.tagName === "INPUT" ||
                    target.tagName === "TEXTAREA" ||
                    target.tagName === "SELECT" ||
                    target.isContentEditable ||
                    Boolean(target.closest(".terminal-drawer, .terminal-embedded, .xterm")))
            ) {
                return;
            }
            if (document.querySelector(ESC_BLOCKING_OVERLAY_SEL)) return;
            e.preventDefault();
            onClose();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [open, onClose]);

    const threadRunning = Boolean(
        activeThread && Fmt.isThreadActiveRunState(activeThread.runState),
    );

    // Refresh daemon full-thread activity every 4s while open and thread is active
    useEffect(() => {
        if (!open || !activeThread || !onLoadThreadActivity || !threadRunning) return undefined;
        const id = window.setInterval(() => setActivityTick((n) => n + 1), 4_000);
        return () => window.clearInterval(id);
    }, [open, activeThread?.id, onLoadThreadActivity, threadRunning]);

    const { data: daemonActivityEntry } = useDebouncedQuery(
        open && Boolean(activeThread && onLoadThreadActivity),
        [
            activeThread?.id,
            onLoadThreadActivity,
            activityTick,
            items.length,
            activeThread?.runState,
        ],
        async () => {
            const tid = activeThread!.id;
            return { threadId: tid, data: await onLoadThreadActivity!(tid) };
        },
        120,
    );
    const daemonActivity =
        activeThread && daemonActivityEntry?.threadId === activeThread.id
            ? daemonActivityEntry.data
            : undefined;

    const { data: fallbackPortsEntry } = useDebouncedQuery(
        open && Boolean(activeThread && !onLoadThreadActivity && onLoadThreadPorts),
        [activeThread?.id, onLoadThreadPorts],
        async () => {
            const tid = activeThread!.id;
            return { threadId: tid, data: await onLoadThreadPorts!(tid) };
        },
    );
    const fallbackPorts =
        activeThread && fallbackPortsEntry?.threadId === activeThread.id
            ? fallbackPortsEntry.data
            : EMPTY_PORTS;

    const ports = daemonActivity?.ports ?? fallbackPorts;

    const tokSum = useMemo(() => Fmt.computeTokenUsageSummary(turns), [turns]);
    const localActivity = useMemo(
        () =>
            Fmt.extractThreadActivityFromItems(items, {
                turns,
                threadRunState: activeThread?.runState,
            }),
        [items, turns, activeThread?.runState],
    );

    // Merge Harness child threads + daemon full-thread native subagents + live client items
    const allSubagents = useMemo<C.ThreadBackgroundItem[]>(() => {
        if (!activeThread) return [];
        const byId = new Map<string, C.ThreadBackgroundItem>();
        // 1. Harness child threads in this session
        for (const th of allThreads) {
            if (th.sid !== activeThread.sid || !th.parentThreadId || th.isSideChat) continue;
            const st: C.ThreadBackgroundStatus = Fmt.isThreadActiveRunState(th.runState)
                ? th.runState === "waiting_approval"
                    ? "waiting"
                    : "running"
                : th.runState === "failed"
                  ? "failed"
                  : "done";
            byId.set(`child:${th.id}`, {
                id: `child:${th.id}`,
                kind: "subagent",
                status: st,
                label: th.title || th.path,
                detail: th.model ?? Fmt.formatDriverLabel(th.driverKind),
                startedAt: th.createdAt,
                threadId: th.id,
            });
        }
        // 2. Daemon full-thread native subagents (no 60-item cutoff!)
        for (const s of daemonActivity?.subagents ?? []) byId.set(s.id, s);
        // 3. Live client overlay for 0ms instant updates
        for (const s of localActivity.subagents) byId.set(s.id, s);
        // Active first, then newest first
        return [...byId.values()].reverse().sort((a, b) => {
            const aa = isActiveStatus(a.status) ? 0 : 1;
            const ba = isActiveStatus(b.status) ? 0 : 1;
            return aa - ba;
        });
    }, [activeThread, allThreads, daemonActivity?.subagents, localActivity.subagents]);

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

    // Strictly true background / async / waiting tasks ONLY (never ordinary foreground tool calls)
    const backgroundTasks = useMemo<C.ThreadBackgroundItem[]>(() => {
        if (!activeThread) return [];
        const byId = new Map<string, C.ThreadBackgroundItem>();
        for (const a of pendingApprovals) {
            if (a.threadId !== activeThread.id || a.status !== "pending") continue;
            byId.set(`approval:${a.id}`, {
                id: `approval:${a.id}`,
                kind: "approval",
                status: "waiting",
                label: a.summary || a.toolName,
                detail: t("Approval"),
                startedAt: a.createdAt,
            });
        }
        for (const q of pendingQuestions) {
            if (q.threadId !== activeThread.id || q.status !== "pending") continue;
            byId.set(`question:${q.id}`, {
                id: `question:${q.id}`,
                kind: "question",
                status: "waiting",
                label: q.header || q.prompt,
                detail: t("Question"),
                startedAt: q.createdAt,
            });
        }
        for (const qt of queuedTurns) {
            byId.set(`queue:${qt.id}`, {
                id: `queue:${qt.id}`,
                kind: "queue",
                status: "queued",
                label: qt.inputText.trim() || t("Queued message"),
                detail: t("Queued"),
                startedAt: qt.startedAt,
            });
        }
        const daemonTasks = daemonActivity?.backgroundTasks ?? [];
        const hasLiveEventWaits = daemonTasks.some(
            (b) => b.kind === "wait" && b.detail === "event_wait",
        );
        for (const b of daemonTasks) byId.set(b.id, b);
        for (const b of localActivity.backgroundTasks) {
            if (hasLiveEventWaits && b.kind === "wait" && b.detail === "event_wait") continue;
            byId.set(b.id, b);
        }
        for (const tr of effTrigs) {
            if (!tr.enabled) continue;
            byId.set(`trigger:${tr.id}`, {
                id: `trigger:${tr.id}`,
                kind: "schedule",
                status: "waiting",
                label: tr.label,
                detail: triggerKind(tr.matchers[0]),
            });
        }
        for (const pt of ports) {
            byId.set(`port:${pt.port}`, {
                id: `port:${pt.port}`,
                kind: "port",
                status: "running",
                label: pt.command ? `:${pt.port} · ${pt.command}` : `:${pt.port}`,
                detail: "port",
                url: pt.url,
            });
        }
        return [...byId.values()];
    }, [
        activeThread,
        pendingApprovals,
        pendingQuestions,
        queuedTurns,
        daemonActivity?.backgroundTasks,
        localActivity.backgroundTasks,
        effTrigs,
        ports,
        t,
    ]);

    const sideChats = useMemo(
        () =>
            activeThread
                ? allThreads.filter((t) => t.parentThreadId === activeThread.id && t.isSideChat)
                : [],
        [activeThread, allThreads],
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

    const effBots = ctx?.bots ?? [];
    const onSetTrig = ctx?.onSetTriggerEnabled;
    const onFireTrig = ctx?.onFireTrigger;
    const onDelTrig = ctx?.onDeleteTrigger;
    const onPromote = ctx?.onPromoteToBot;
    const onManage = ctx?.onManageInBots;
    const botById = useMemo(() => new Map(effBots.map((b) => [b.config.id, b])), [effBots]);

    if (!open || !activeThread) return null;

    const isBot = activeThread.isBot === true || activeThread.origin === "bot";
    const showAuto = isBot || effTrigs.length > 0 || effBinds.length > 0;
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
    // All drivers include cached tokens inside latestInputTokens — do not add latestCachedTokens again.
    const used =
        activeThread.latestInputTokens !== undefined
            ? activeThread.latestInputTokens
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

    const refQuota = drv !== undefined && refIds.has(drv.config.id);
    const allQuotaWindows = ul?.windows ?? [];
    const lowestQuotaRem =
        allQuotaWindows.length > 0
            ? Math.min(
                  ...allQuotaWindows.map((w) =>
                      Math.max(0, Math.min(100, Math.round(w.remainingPercent))),
                  ),
              )
            : undefined;
    const lowestQuotaTone =
        lowestQuotaRem !== undefined
            ? lowestQuotaRem <= 15
                ? "--danger"
                : lowestQuotaRem <= 35
                  ? "--warn"
                  : ""
            : "";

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

    const planSteps = propPlanSteps ?? activeThread.planSteps ?? EMPTY_PLAN_STEPS;
    const doneSteps = planSteps.filter((s) => s.status === "done").length;
    const planPct = planSteps.length > 0 ? Math.round((doneSteps / planSteps.length) * 100) : 0;
    const activeSubCount = allSubagents.filter((s) => isActiveStatus(s.status)).length;
    const totalToolCalls = Math.max(
        daemonActivity?.totalToolCalls ?? 0,
        localActivity.totalToolCalls,
    );
    const latestTurn = turns[turns.length - 1];
    const latestElapsedMs = latestTurn
        ? Math.max(
              0,
              (latestTurn.finishedAt ? Date.parse(latestTurn.finishedAt) : nowMs) -
                  Date.parse(latestTurn.startedAt),
          )
        : undefined;
    const showProgress = planSteps.length > 0 || threadRunning || totalToolCalls > 0;

    return (
        <aside
            className="thread-details-card"
            aria-label={t("Thread details")}
            data-testid="thread-details-card"
        >
            {/* 1. Model header + collapsible quota + close button */}
            <div className="details-block">
                <div className="details-head-row">
                    <div className="details-info-row details-info-row--grow">
                        <Ic.ProviderGlyph
                            driver={activeThread.driverKind}
                            hint={drv ? `${drv.config.name} ${drv.config.command ?? ""}` : ""}
                            accountTag={drv?.config.accountTag}
                            size={14}
                        />
                        <span
                            className="details-row-text"
                            title={`${drvName}${mName ? ` · ${mName}` : ""}`}
                        >
                            {mName || drvName}
                        </span>
                    </div>
                    {drv && (allQuotaWindows.length > 0 || onRefreshDriverUsage) && (
                        <button
                            type="button"
                            className={`details-quota-pill mono tabular-nums${lowestQuotaTone ? ` details-quota-pill${lowestQuotaTone}` : ""}`}
                            aria-expanded={quotaOpen}
                            title={t("Quota")}
                            data-testid="details-quota-toggle-btn"
                            onClick={() => setQuotaOpen((v) => !v)}
                        >
                            {lowestQuotaRem !== undefined ? `${lowestQuotaRem}%` : t("Quota")}
                        </button>
                    )}
                    {onClose && (
                        <button
                            type="button"
                            className="details-close-btn"
                            aria-label={t("Close")}
                            title={t("Close (Esc)")}
                            onClick={onClose}
                        >
                            <Ic.XIcon size={12} />
                        </button>
                    )}
                </div>

                {quotaOpen && drv && (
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
                        {allQuotaWindows.length > 0 ? (
                            <div className="details-quota-list">
                                {allQuotaWindows.map((w) => {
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

                {/* Context progress bar (read-only Layer 1; compact button only inside Layer 2 drawer) */}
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
                        <div className="details-context-head">
                            <span className="details-context-label">{t("Context")}</span>
                            <span
                                className={`details-context-val mono tabular-nums${tone ? ` details-context-val${tone}` : ""}`}
                            >
                                {hasWin && pct !== undefined
                                    ? `${Fmt.formatCompactNumber(used)} / ${Fmt.formatCompactNumber(ctxWin)} · ${pct}%`
                                    : `${Fmt.formatCompactNumber(used)} tok`}
                            </span>
                        </div>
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
                        <div className="details-context-cache-note">
                            <span>
                                {cachePct !== undefined
                                    ? t("Cache hit {pct}% · {cached}", {
                                          pct: cachePct,
                                          cached: Fmt.formatCompactNumber(caTok),
                                      })
                                    : t("No prompt cache")}
                            </span>
                            {cacheTtlLabel && (
                                <span className="mono tabular-nums">{cacheTtlLabel}</span>
                            )}
                        </div>
                    </button>
                </div>

                {preparedCompactionReady && (
                    <div className="details-cache-meta-row" data-testid="details-cache-badges">
                        <span className="details-cache-badge details-cache-badge--ready">
                            {t("Prepared compaction ready")}
                        </span>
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

            <div className="details-divider" />

            {/* 2. Overview quick navigation */}
            <div className="details-block" data-testid="details-overview-nav">
                <div className="details-section-head">
                    <span className="details-quota-label">{t("Overview")}</span>
                </div>
                <button type="button" className="details-action-row" onClick={onOpenDiffSheet}>
                    <Ic.FileDiffIcon size={13} className="details-row-icon" />
                    <span className="details-row-text">{t("Changes")}</span>
                    {(totalAdd > 0 || totalDel > 0 || diffFiles.length > 0) && (
                        <span className="diff-stats tabular-nums">
                            <span className="diff-add-stat">+{totalAdd}</span>
                            <span className="diff-del-stat">-{totalDel}</span>
                        </span>
                    )}
                </button>
                {onOpenFilesSheet && (
                    <button type="button" className="details-action-row" onClick={onOpenFilesSheet}>
                        <Ic.FileIcon size={13} className="details-row-icon" />
                        <span className="details-row-text">{t("Files")}</span>
                    </button>
                )}
                {onToggleTerminal && (
                    <button type="button" className="details-action-row" onClick={onToggleTerminal}>
                        <Ic.TerminalIcon size={13} className="details-row-icon" />
                        <span className="details-row-text">{t("Terminal")}</span>
                    </button>
                )}
                {onOpenBrowserSheet && (
                    <button
                        type="button"
                        className="details-action-row"
                        onClick={onOpenBrowserSheet}
                    >
                        <Ic.GlobeIcon size={13} className="details-row-icon" />
                        <span className="details-row-text">{t("Browser")}</span>
                    </button>
                )}
            </div>

            {/* 3. Subagents (full-thread, active first) */}
            {allSubagents.length > 0 && (
                <>
                    <div className="details-divider" />
                    <div className="details-block" data-testid="details-native-subagents">
                        <div className="details-section-head">
                            <span className="details-quota-label">{t("Subagents")}</span>
                            <span className="details-count-pill mono tabular-nums">
                                {allSubagents.length}
                            </span>
                        </div>
                        <div className="details-sublist">
                            {allSubagents.slice(0, 5).map((sub) => (
                                <button
                                    key={sub.id}
                                    type="button"
                                    className="details-action-row"
                                    data-testid="details-native-subagent-row"
                                    title={
                                        sub.conversationId
                                            ? `${sub.label} (${sub.conversationId})`
                                            : sub.label
                                    }
                                    onClick={() =>
                                        sub.threadId && onSelectThread
                                            ? onSelectThread(sub.threadId)
                                            : onOpenSubagentsSheet()
                                    }
                                >
                                    <span className={Fmt.getBackgroundStatusDotClass(sub.status)} />
                                    <span className="details-row-text">{sub.label}</span>
                                    <Tag
                                        variant={Fmt.getBackgroundStatusTagVariant(sub.status)}
                                        mono
                                    >
                                        {bgStatusLabel(sub.status, t)}
                                    </Tag>
                                </button>
                            ))}
                            {allSubagents.length > 5 && (
                                <button
                                    type="button"
                                    className="details-quota-toggle-btn"
                                    onClick={onOpenSubagentsSheet}
                                >
                                    {t("View all ({count})", { count: allSubagents.length })}
                                </button>
                            )}
                        </div>
                    </div>
                </>
            )}

            {/* 4. Background tasks (collapsible; strictly async/background/waiting tasks) */}
            {backgroundTasks.length > 0 && (
                <>
                    <div className="details-divider" />
                    <div className="details-block" data-testid="details-background-tasks">
                        <button
                            type="button"
                            className="details-section-toggle"
                            aria-expanded={bgOpen}
                            onClick={() => setBgOpen((v) => !v)}
                        >
                            <span className="details-quota-label">{t("Background Tasks")}</span>
                            <span className="details-count-pill mono tabular-nums">
                                {backgroundTasks.length}
                            </span>
                            {bgOpen ? (
                                <Ic.ChevronDownIcon size={11} className="details-row-chevron" />
                            ) : (
                                <Ic.ChevronRightIcon size={11} className="details-row-chevron" />
                            )}
                        </button>
                        {bgOpen && (
                            <div className="details-sublist" data-testid="details-active-waits">
                                {backgroundTasks.map((task) =>
                                    task.url ? (
                                        <a
                                            key={task.id}
                                            href={task.url}
                                            target="_blank"
                                            rel="noreferrer noopener"
                                            className="details-action-row details-port-link"
                                            data-testid="details-background-task-row"
                                            title={task.label}
                                        >
                                            <Ic.GlobeIcon size={12} className="details-row-icon" />
                                            <span className="details-row-text mono tabular-nums">
                                                {task.label}
                                            </span>
                                            <Ic.ArrowUpRightIcon
                                                size={11}
                                                className="details-row-chevron"
                                            />
                                        </a>
                                    ) : (
                                        <div
                                            key={task.id}
                                            className="details-info-row"
                                            data-testid="details-background-task-row"
                                            title={
                                                task.detail
                                                    ? `${task.label} (${task.detail})`
                                                    : task.label
                                            }
                                        >
                                            <span
                                                className={Fmt.getBackgroundStatusDotClass(
                                                    task.status,
                                                )}
                                            />
                                            <span className="details-row-text">{task.label}</span>
                                            {task.detail && (
                                                <span className="details-task-detail mono">
                                                    {task.detail}
                                                </span>
                                            )}
                                        </div>
                                    ),
                                )}
                            </div>
                        )}
                    </div>
                </>
            )}

            {/* 5. Task progress (planSteps + tool call & elapsed footer) */}
            {showProgress && (
                <>
                    <div className="details-divider" />
                    <div className="details-block" data-testid="details-task-progress">
                        {planSteps.length > 0 && (
                            <>
                                <div className="details-section-head">
                                    <span className="details-quota-label">
                                        {t("Task Progress")}
                                    </span>
                                    <span className="details-count-pill mono tabular-nums">
                                        {doneSteps}/{planSteps.length}
                                    </span>
                                    <span className="details-progress-pct mono tabular-nums">
                                        {planPct}%
                                    </span>
                                </div>
                                {activeSubCount > 0 && (
                                    <div className="details-progress-status">
                                        <span className="status-dot status-dot--running" />
                                        <span>
                                            {t("Subagents running ({count})", {
                                                count: activeSubCount,
                                            })}
                                        </span>
                                    </div>
                                )}
                                <div className="details-context-bar" aria-hidden="true">
                                    <div
                                        className="details-context-fill"
                                        style={{ width: `${planPct}%` }}
                                    />
                                </div>
                                <div className="details-plan-list">
                                    {planSteps.map((step) => (
                                        <div
                                            key={step.id}
                                            className={`details-plan-row details-plan-row--${step.status}`}
                                            title={step.title}
                                        >
                                            <span className="details-plan-glyph" aria-hidden="true">
                                                {step.status === "done" ? (
                                                    <Ic.CheckIcon size={11} />
                                                ) : step.status === "in_progress" ? (
                                                    <span className="status-dot status-dot--running" />
                                                ) : (
                                                    <span className="details-plan-circle" />
                                                )}
                                            </span>
                                            <span className="details-plan-title">{step.title}</span>
                                        </div>
                                    ))}
                                </div>
                            </>
                        )}
                        <div className="details-progress-footer mono tabular-nums">
                            <span>{t("Tool calls {count}", { count: totalToolCalls })}</span>
                            {latestElapsedMs !== undefined && latestElapsedMs > 0 && (
                                <span>
                                    {Fmt.formatElapsedDuration(latestElapsedMs, {
                                        live: threadRunning,
                                    })}
                                </span>
                            )}
                        </div>
                    </div>
                </>
            )}

            {/* 6. Side chats (only when non-empty) */}
            {sideChats.length > 0 && (
                <>
                    <div className="details-divider" />
                    <div className="details-block" data-testid="details-side-chats">
                        <div className="details-section-head">
                            <span className="details-quota-label">
                                {t("Side Chats ({count})", { count: sideChats.length })}
                            </span>
                        </div>
                        <div className="details-sublist">
                            {sideChats.map((sc) => (
                                <button
                                    key={sc.id}
                                    type="button"
                                    className="details-action-row"
                                    onClick={() => onSelectThread?.(sc.id)}
                                >
                                    <Ic.MessageSquareIcon size={12} className="details-row-icon" />
                                    <span className="details-row-text">{sc.title}</span>
                                    <Ic.ChevronRightIcon
                                        size={12}
                                        className="details-row-chevron"
                                    />
                                </button>
                            ))}
                        </div>
                    </div>
                </>
            )}

            {/* 7. Automation / Bot bindings (only when configured) */}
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
                        {effTrigs.length > 0 && (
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
                                            {onDelTrig &&
                                                (confirmTrigDelId === tr.id ? (
                                                    <button
                                                        type="button"
                                                        className="details-mini-icon-btn details-mini-icon-btn--danger"
                                                        aria-label={`Confirm delete trigger ${tr.label}`}
                                                        onClick={() => {
                                                            setConfirmTrigDelId(undefined);
                                                            void onDelTrig(tr.id);
                                                        }}
                                                    >
                                                        <Ic.CheckIcon size={10} />
                                                    </button>
                                                ) : (
                                                    <button
                                                        type="button"
                                                        className="details-mini-icon-btn details-mini-icon-btn--danger"
                                                        aria-label={`Delete trigger ${tr.label}`}
                                                        title={t("Delete trigger")}
                                                        onClick={() => setConfirmTrigDelId(tr.id)}
                                                    >
                                                        <Ic.TrashIcon size={10} />
                                                    </button>
                                                ))}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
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
                        {onManage && (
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
