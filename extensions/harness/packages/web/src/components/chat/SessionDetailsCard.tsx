import { selectSessionSubagents, selectTurnTps } from "@portable-devshell/harness-client-runtime";
import type {
    ListeningPortEntry,
    ThreadActivitySnapshot,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import {
    useHarness,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import * as Fmt from "../../lib/format.js";
import styles from "../../styles/Overlays.module.css";
import * as Ic from "../ui/Icons.js";
import { useEscapeGuard } from "../ui/Popover.js";
import { Btn, Dot, IconBtn, Spinner, Tag } from "../ui/Primitives.js";

export interface SessionDetailsCardProps {
    readonly sessionId: string;
    readonly threadId: string;
    readonly onClose: () => void;
}

interface DetailsState {
    readonly quotaOpen: boolean;
    readonly ctxOpen: boolean;
    readonly bgOpen: boolean;
    readonly refreshingQuota: boolean;
    readonly compacting: boolean;
    readonly activity?: ThreadActivitySnapshot;
    readonly ports: readonly ListeningPortEntry[];
    readonly diffAdd: number;
    readonly diffDel: number;
    readonly diffCount: number;
}

function formatQuotaResetEta(
    iso: string | undefined,
    t: (k: string, p?: Record<string, string | number>) => string,
): string {
    const ms = iso ? Date.parse(iso) - Date.now() : Number.NaN;
    if (!Number.isFinite(ms) || ms <= 60_000) return t("Resets soon");
    const mins = Math.round(ms / 60_000);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return h > 0 && m > 0
        ? t("Resets in {h}h {m}m", { h, m })
        : h > 0
          ? t("Resets in {h}h", { h })
          : t("Resets in {m}m", { m });
}

function DetailsActionRow(p: {
    readonly icon: ReactNode;
    readonly label: string;
    readonly right?: ReactNode;
    readonly title?: string;
    readonly onClick: () => void;
}) {
    return (
        <button
            type="button"
            className={styles.detailsActionRow}
            title={p.title}
            onClick={p.onClick}
        >
            {p.icon}
            <span className={styles.detailsRowText}>{p.label}</span>
            {p.right}
        </button>
    );
}

export function SessionDetailsCard({ sessionId, threadId, onClose }: SessionDetailsCardProps) {
    const { client } = useHarness();
    const { locale, t } = useI18n();
    const runAction = useRunAction();

    const { session, thread, driver, turns, items, settings, quotas, threads, subagentTree } =
        useHarnessSelector(
            (s) => {
                const th = s.server.threads[threadId];
                return {
                    session: s.server.sessions[sessionId],
                    thread: th,
                    driver: th ? s.server.drivers[th.driverInstanceId] : undefined,
                    turns: s.server.turnsByThread[threadId],
                    items: s.server.itemsByThread[threadId]?.items,
                    settings: s.server.settings,
                    quotas: s.server.quotas,
                    threads: s.server.threads,
                    subagentTree: selectSessionSubagents(s, sessionId),
                };
            },
            (a, b) =>
                a.session === b.session &&
                a.thread === b.thread &&
                a.driver === b.driver &&
                a.turns === b.turns &&
                a.items === b.items &&
                a.settings === b.settings &&
                a.quotas === b.quotas &&
                a.threads === b.threads,
        );

    useEscapeGuard(true, onClose);

    const [st, setSt] = useState<DetailsState>({
        quotaOpen: false,
        ctxOpen: false,
        bgOpen: true,
        refreshingQuota: false,
        compacting: false,
        ports: [],
        diffAdd: 0,
        diffDel: 0,
        diffCount: 0,
    });
    const patch = (p: Partial<DetailsState>) => setSt((prev) => ({ ...prev, ...p }));

    const subagents = useMemo(() => Fmt.flattenSubagentNodes(subagentTree), [subagentTree]);
    const sideChats = useMemo(
        () =>
            Object.values(threads)
                .filter((th) => th.sessionId === sessionId && th.role === "sidechat")
                .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
        [threads, sessionId],
    );

    useEffect(() => {
        let cancelled = false;
        void Promise.allSettled([
            client.threads.activity({ sessionId, threadId }),
            client.workspace.listPorts({ sessionId, threadId }),
            client.workspace.gitDiff({ sessionId, threadId }),
        ]).then(([activity, ports, diff]) => {
            if (cancelled) return;
            const files = diff.status === "fulfilled" ? diff.value : undefined;
            setSt((prev) => ({
                ...prev,
                activity: activity.status === "fulfilled" ? activity.value : prev.activity,
                ports: ports.status === "fulfilled" ? ports.value : prev.ports,
                diffAdd: files ? files.reduce((s, f) => s + f.additions, 0) : prev.diffAdd,
                diffDel: files ? files.reduce((s, f) => s + f.deletions, 0) : prev.diffDel,
                diffCount: files ? files.length : prev.diffCount,
            }));
        });
        return () => {
            cancelled = true;
        };
    }, [client, sessionId, threadId]);

    if (!session || !thread) return null;

    const turnList = turns ?? [];
    const itemList = items ?? [];
    const isOwned = thread.backing.kind === "owned";
    const modelInfo = Fmt.collectDriverModels(driver).find(
        (m) => m.id === (thread.model ?? driver?.defaultModel),
    );
    const modelLabel = Fmt.resolveFriendlyModelLabel(driver, thread.model, thread.driverKind);
    const ctxWin = thread.context?.window ?? modelInfo?.contextWindow ?? 0;
    const ctxTokens = thread.context?.inputTokens ?? 0;
    const ctxPct = ctxWin > 0 ? Fmt.clamp(Math.round((ctxTokens / ctxWin) * 100), 0, 100) : 0;
    const autoCompactPct = Fmt.clamp(settings.autoCompactThresholdPct, 10, 99);
    const ctxTone =
        ctxWin > 0 && ctxPct >= 90
            ? "danger"
            : ctxWin > 0 && ctxPct >= Math.min(80, autoCompactPct)
              ? "warn"
              : "";
    const cachedTok = thread.context?.cachedTokens ?? 0;
    const cachePct = Fmt.computeCacheHitPct(thread.context?.inputTokens, cachedTok);
    const cacheEta = Fmt.formatCacheCountdown(thread.context?.cacheExpiresAt, locale);
    const usageSum = Fmt.computeTokenUsageSummary(turnList);
    const lastTurn = [...turnList].reverse().find((tr) => tr.usage || tr.timing);
    const lastTps = Fmt.formatTps(selectTurnTps(lastTurn), lastTurn?.timing?.generationMs);

    const allQuotaWindows = Object.values(quotas)
        .filter((q) => q.driverInstanceId === thread.driverInstanceId)
        .flatMap((snap) => snap.windows.map((w, idx) => ({ key: `${snap.accountKey}-${idx}`, w })));
    const lowestRem = allQuotaWindows.length
        ? Math.min(
              ...allQuotaWindows.map(({ w }) => Fmt.clamp(100 - Math.round(w.usedPct), 0, 100)),
          )
        : undefined;
    const quotaPillCls = `${styles.detailsQuotaPill}${
        lowestRem !== undefined && lowestRem <= 10
            ? ` ${styles.detailsQuotaPillDanger}`
            : lowestRem !== undefined && lowestRem <= 25
              ? ` ${styles.detailsQuotaPillWarn}`
              : ""
    }`;

    const mergedPorts = st.ports.length > 0 ? st.ports : (st.activity?.ports ?? []);
    const activeTools = st.activity?.activeTools ?? [];
    const bgTasks = st.activity?.backgroundTasks ?? [];
    const bgCount = activeTools.length + bgTasks.length + mergedPorts.length;

    const latestPlanItem = [...itemList].reverse().find((it) => it.kind === "plan_update");
    const planSteps =
        thread.planSteps && thread.planSteps.length > 0
            ? thread.planSteps
            : latestPlanItem?.kind === "plan_update"
              ? latestPlanItem.steps
              : [];
    const doneSteps = planSteps.filter((s) => s.status === "completed").length;
    const planPct = planSteps.length > 0 ? Math.round((doneSteps / planSteps.length) * 100) : 0;

    const toolCallCount = itemList.reduce((n, it) => n + (it.kind === "tool_call" ? 1 : 0), 0);
    const totalDurationMs = turnList.reduce((sum, tr) => {
        if (tr.timing?.totalMs && tr.timing.totalMs > 0) return sum + tr.timing.totalMs;
        const s = Date.parse(tr.createdAt);
        const e = tr.completedAt ? Date.parse(tr.completedAt) : Date.now();
        return Number.isFinite(s) && Number.isFinite(e) && e > s ? sum + (e - s) : sum;
    }, 0);

    const openSheet = (
        kind: "diff" | "files" | "terminal" | "browser" | "subagents" | "side-chat",
    ) => client.openSheetPanel(sessionId, kind);

    const winLabel =
        ctxWin > 0
            ? `${Fmt.formatCompactNumber(ctxTokens)} / ${Fmt.formatCompactNumber(ctxWin)} · ${ctxPct}%`
            : `${Fmt.formatCompactNumber(ctxTokens)} tok`;
    const cacheLabel =
        cachePct !== undefined
            ? t("Cache hit {pct}% · {cached}", {
                  pct: cachePct,
                  cached: Fmt.formatCompactNumber(cachedTok),
              })
            : t("No prompt cache");
    const fillWidth =
        ctxWin > 0
            ? ctxTokens > 0
                ? `${Math.max(4, ctxPct)}%`
                : "0%"
            : ctxTokens > 0
              ? "18%"
              : "0%";

    return (
        <aside
            className={styles.detailsCard}
            aria-label={t("Thread details")}
            data-testid="session-details-card"
        >
            <div className={styles.detailsBlock}>
                <div className={styles.detailsHeadRow}>
                    <div
                        className={styles.detailsModelRow}
                        title={`${driver?.name ?? thread.driverKind} · ${modelLabel}`}
                    >
                        <Ic.ProviderGlyph
                            driver={thread.driverKind}
                            driverConfig={driver}
                            size={14}
                        />
                        <span className={styles.detailsRowText}>{modelLabel}</span>
                    </div>
                    <button
                        type="button"
                        className={quotaPillCls}
                        aria-expanded={st.quotaOpen}
                        data-testid="details-quota-toggle-btn"
                        onClick={() => patch({ quotaOpen: !st.quotaOpen })}
                    >
                        {lowestRem !== undefined ? `${t("Quota")} ${lowestRem}%` : t("Quota")}
                    </button>
                    <button
                        type="button"
                        className={styles.detailsCloseBtn}
                        aria-label={t("Close")}
                        title={t("Close (Esc)")}
                        onClick={onClose}
                    >
                        <Ic.XIcon size={12} />
                    </button>
                </div>

                {st.quotaOpen && (
                    <div className={styles.detailsQuotaBlock} data-testid="details-quota-block">
                        <div className={styles.detailsQuotaHeader}>
                            <span className={styles.detailsSectionLabel}>{t("Quota")}</span>
                            <IconBtn
                                label={t("Refresh Quota")}
                                disabled={st.refreshingQuota}
                                onClick={() => {
                                    patch({ refreshingQuota: true });
                                    void runAction(() =>
                                        client.providers.refreshQuota({
                                            driverInstanceId: thread.driverInstanceId,
                                            force: true,
                                        }),
                                    ).finally(() => patch({ refreshingQuota: false }));
                                }}
                            >
                                {st.refreshingQuota ? (
                                    <Spinner size={11} />
                                ) : (
                                    <Ic.RefreshIcon size={11} />
                                )}
                            </IconBtn>
                        </div>
                        {allQuotaWindows.length === 0 ? (
                            <span className={styles.muted}>
                                {t("Quota reporting unavailable for this provider.")}
                            </span>
                        ) : (
                            allQuotaWindows.map(({ key, w }) => {
                                const used = Fmt.clamp(Math.round(w.usedPct), 0, 100);
                                const rem = Fmt.clamp(100 - used, 0, 100);
                                const fillCls = `${styles.detailsBarFill} ${
                                    used >= 90
                                        ? styles.detailsBarFillDanger
                                        : used >= 75
                                          ? styles.detailsBarFillWarn
                                          : styles.detailsBarFillOk
                                }`;
                                return (
                                    <div key={key} className={styles.detailsQuotaItem}>
                                        <div className={styles.detailsQuotaItemTop}>
                                            <span className={styles.detailsRowText}>{w.label}</span>
                                            <span className={styles.detailsBreakdownVal}>
                                                {t("{rem}% left", { rem })}
                                            </span>
                                        </div>
                                        <div className={styles.detailsBar} aria-hidden="true">
                                            <div className={fillCls} style={{ width: `${rem}%` }} />
                                        </div>
                                        <span className={styles.detailsQuotaReset}>
                                            {formatQuotaResetEta(w.resetsAt, t)}
                                        </span>
                                    </div>
                                );
                            })
                        )}
                    </div>
                )}

                <button
                    type="button"
                    className={`${styles.detailsCtxTrigger}${st.ctxOpen ? ` ${styles.detailsCtxTriggerOpen}` : ""}`}
                    aria-expanded={st.ctxOpen}
                    aria-label={t("Toggle context breakdown")}
                    data-testid="details-context-meter"
                    onClick={() => patch({ ctxOpen: !st.ctxOpen })}
                >
                    <div className={styles.detailsCtxHead}>
                        <span className={styles.detailsCtxLabel}>{t("Context")}</span>
                        <span
                            className={`${styles.detailsCtxVal}${ctxTone === "danger" ? ` ${styles.detailsCtxValDanger}` : ctxTone === "warn" ? ` ${styles.detailsCtxValWarn}` : ""}`}
                        >
                            {winLabel}
                        </span>
                    </div>
                    <div className={styles.detailsBar} aria-hidden="true">
                        <div
                            className={`${styles.detailsBarFill}${ctxTone === "danger" ? ` ${styles.detailsBarFillDanger}` : ctxTone === "warn" ? ` ${styles.detailsBarFillWarn}` : ""}`}
                            style={{ width: fillWidth }}
                        />
                        {ctxWin > 0 && (
                            <span
                                className={styles.detailsBarTick}
                                style={{ left: `${Fmt.clamp(autoCompactPct, 5, 98)}%` }}
                            />
                        )}
                    </div>
                    <div className={styles.detailsCtxCache}>
                        <span>{cacheLabel}</span>
                        {cacheEta && <span>{cacheEta}</span>}
                    </div>
                </button>

                {st.ctxOpen && (
                    <div
                        className={styles.detailsBreakdown}
                        data-testid="details-context-breakdown"
                    >
                        <div className={styles.detailsBreakdownRow}>
                            <span className={styles.detailsBreakdownKey}>{t("Auto-Compact")}</span>
                            <span className={styles.detailsBreakdownVal}>{autoCompactPct}%</span>
                        </div>
                        <div className={styles.detailsBreakdownRow}>
                            <span className={styles.detailsBreakdownKey}>{t("Usage")}</span>
                            <span className={styles.detailsBreakdownVal}>
                                {Fmt.formatTokens(usageSum.inputTokens)} in /{" "}
                                {Fmt.formatTokens(usageSum.outputTokens)} out
                            </span>
                        </div>
                        {lastTps && (
                            <div className={styles.detailsBreakdownRow}>
                                <span className={styles.detailsBreakdownKey}>{t("Last Turn")}</span>
                                <span className={styles.detailsBreakdownVal}>{lastTps}</span>
                            </div>
                        )}
                        <button
                            type="button"
                            className={styles.detailsCompactBtn}
                            disabled={!isOwned || st.compacting}
                            onClick={() => {
                                patch({ compacting: true });
                                void runAction(
                                    () => client.threads.compact({ threadId }),
                                    t("Context compacted"),
                                ).finally(() => patch({ compacting: false }));
                            }}
                        >
                            <Ic.SparklesIcon size={11} />
                            <span>{t("Compact Context")}</span>
                        </button>
                    </div>
                )}
            </div>

            <div className={styles.detailsDivider} />

            <div className={styles.detailsBlock} data-testid="details-overview-nav">
                <div className={styles.detailsSectionHead}>
                    <span className={styles.detailsSectionLabel}>{t("Overview")}</span>
                </div>
                <div className={styles.detailsSublist}>
                    <DetailsActionRow
                        icon={<Ic.FileDiffIcon size={13} className={styles.detailsRowIcon} />}
                        label={t("Changes")}
                        right={
                            (st.diffAdd > 0 || st.diffDel > 0 || st.diffCount > 0) && (
                                <span className={styles.detailsDiffStats}>
                                    <span className={styles.detailsDiffAdd}>+{st.diffAdd}</span>
                                    <span className={styles.detailsDiffDel}>-{st.diffDel}</span>
                                </span>
                            )
                        }
                        onClick={() => openSheet("diff")}
                    />
                    <DetailsActionRow
                        icon={<Ic.FileIcon size={13} className={styles.detailsRowIcon} />}
                        label={t("Files")}
                        onClick={() => openSheet("files")}
                    />
                    <DetailsActionRow
                        icon={<Ic.TerminalIcon size={13} className={styles.detailsRowIcon} />}
                        label={t("Terminal")}
                        onClick={() => openSheet("terminal")}
                    />
                    <DetailsActionRow
                        icon={<Ic.GlobeIcon size={13} className={styles.detailsRowIcon} />}
                        label={t("Browser")}
                        onClick={() => openSheet("browser")}
                    />
                    {subagents.length === 0 && (
                        <DetailsActionRow
                            icon={<Ic.UsersIcon size={13} className={styles.detailsRowIcon} />}
                            label={t("Subagents")}
                            onClick={() => openSheet("subagents")}
                        />
                    )}
                </div>
            </div>

            {subagents.length > 0 && (
                <>
                    <div className={styles.detailsDivider} />
                    <div className={styles.detailsBlock} data-testid="details-native-subagents">
                        <div className={styles.detailsSectionHead}>
                            <span className={styles.detailsSectionLabel}>{t("Subagents")}</span>
                            <span className={styles.detailsCountPill}>{subagents.length}</span>
                        </div>
                        <div className={styles.detailsSublist}>
                            {subagents.slice(0, 5).map(({ thread: sub }) => {
                                const name = sub.displayName || sub.segment;
                                const tagVariant =
                                    sub.status === "running"
                                        ? "blue"
                                        : sub.status === "failed"
                                          ? "rose"
                                          : sub.status === "waiting"
                                            ? "amber"
                                            : "emerald";
                                const statusLabel =
                                    sub.status === "idle" ? t("completed") : t(sub.status);
                                return (
                                    <DetailsActionRow
                                        key={sub.id}
                                        title={name}
                                        icon={
                                            <Dot
                                                status={
                                                    sub.status === "idle" ? "completed" : sub.status
                                                }
                                            />
                                        }
                                        label={name}
                                        right={
                                            <Tag variant={tagVariant} mono>
                                                {statusLabel}
                                            </Tag>
                                        }
                                        onClick={() => {
                                            client.setSheetState(sessionId, {
                                                selectedSubagentId: sub.id,
                                            });
                                            openSheet("subagents");
                                        }}
                                    />
                                );
                            })}
                            {subagents.length > 5 && (
                                <Btn
                                    variant="ghost"
                                    size="xs"
                                    onClick={() => openSheet("subagents")}
                                >
                                    {t("View all ({count})", { count: subagents.length })}
                                </Btn>
                            )}
                        </div>
                    </div>
                </>
            )}

            {bgCount > 0 && (
                <>
                    <div className={styles.detailsDivider} />
                    <div className={styles.detailsBlock} data-testid="details-background-tasks">
                        <button
                            type="button"
                            className={styles.detailsSectionToggle}
                            aria-expanded={st.bgOpen}
                            onClick={() => patch({ bgOpen: !st.bgOpen })}
                        >
                            <span className={styles.detailsSectionLabel}>
                                {t("Background Tasks")}
                            </span>
                            <span className={styles.detailsCountPill}>{bgCount}</span>
                            {st.bgOpen ? (
                                <Ic.ChevronDownIcon size={11} className={styles.detailsRowIcon} />
                            ) : (
                                <Ic.ChevronRightIcon size={11} className={styles.detailsRowIcon} />
                            )}
                        </button>
                        {st.bgOpen && (
                            <div className={styles.detailsSublist}>
                                {activeTools.map((tool) => (
                                    <div key={`tool:${tool}`} className={styles.detailsTaskRow}>
                                        <Dot status="running" />
                                        <span className={styles.detailsRowText}>{tool}</span>
                                        <span className={styles.detailsTaskDetail}>tool</span>
                                    </div>
                                ))}
                                {bgTasks.map((task) => (
                                    <div key={task.id} className={styles.detailsTaskRow}>
                                        <Dot
                                            status={
                                                task.status === "running" ? "running" : "waiting"
                                            }
                                        />
                                        <span className={styles.detailsRowText}>{task.label}</span>
                                        <span className={styles.detailsTaskDetail}>
                                            {task.status}
                                        </span>
                                    </div>
                                ))}
                                {mergedPorts.map((p) => (
                                    <a
                                        key={`port:${p.port}-${p.pid ?? ""}`}
                                        href={p.url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className={styles.detailsActionRow}
                                        title={
                                            p.process ? `:${p.port} · ${p.process}` : `:${p.port}`
                                        }
                                    >
                                        <Ic.GlobeIcon size={12} className={styles.detailsRowIcon} />
                                        <span className={styles.detailsRowText}>
                                            :{p.port}
                                            {p.process ? ` · ${p.process}` : ""}
                                        </span>
                                        <Ic.ArrowUpRightIcon
                                            size={11}
                                            className={styles.detailsRowIcon}
                                        />
                                    </a>
                                ))}
                            </div>
                        )}
                    </div>
                </>
            )}

            {planSteps.length > 0 && (
                <>
                    <div className={styles.detailsDivider} />
                    <div className={styles.detailsBlock} data-testid="details-task-progress">
                        <div className={styles.detailsSectionHead}>
                            <span className={styles.detailsSectionLabel}>{t("Task Progress")}</span>
                            <span className={styles.detailsCountPill}>
                                {doneSteps}/{planSteps.length}
                            </span>
                            <span className={styles.detailsCountPill}>{planPct}%</span>
                        </div>
                        <div className={styles.detailsBar} aria-hidden="true">
                            <div
                                className={styles.detailsBarFill}
                                style={{ width: `${planPct}%` }}
                            />
                        </div>
                        <div className={styles.detailsPlanList}>
                            {planSteps.map((step, idx) => (
                                <div
                                    key={step.id ?? `${idx}-${step.title}`}
                                    className={`${styles.detailsPlanRow}${step.status === "completed" ? ` ${styles.detailsPlanRowDone}` : ""}`}
                                    title={step.title}
                                >
                                    <span className={styles.detailsPlanGlyph} aria-hidden="true">
                                        {step.status === "completed" ? (
                                            <Ic.CheckIcon size={11} />
                                        ) : step.status === "in_progress" ? (
                                            <Dot status="running" />
                                        ) : (
                                            <span className={styles.detailsPlanCircle} />
                                        )}
                                    </span>
                                    <span className={styles.detailsRowText}>{step.title}</span>
                                </div>
                            ))}
                        </div>
                    </div>
                </>
            )}

            {sideChats.length > 0 && (
                <>
                    <div className={styles.detailsDivider} />
                    <div className={styles.detailsBlock} data-testid="details-side-chats">
                        <div className={styles.detailsSectionHead}>
                            <span className={styles.detailsSectionLabel}>
                                {t("Side Chats ({count})", { count: sideChats.length })}
                            </span>
                        </div>
                        <div className={styles.detailsSublist}>
                            {sideChats.map((sc, idx) => (
                                <DetailsActionRow
                                    key={sc.id}
                                    icon={
                                        <Ic.MessageSquareIcon
                                            size={12}
                                            className={styles.detailsRowIcon}
                                        />
                                    }
                                    label={sc.displayName || `${t("Side Chat")} ${idx + 1}`}
                                    right={
                                        <Ic.ChevronRightIcon
                                            size={12}
                                            className={styles.detailsRowIcon}
                                        />
                                    }
                                    onClick={() => {
                                        client.setSheetState(sessionId, {
                                            selectedSideChatId: sc.id,
                                        });
                                        openSheet("side-chat");
                                    }}
                                />
                            ))}
                        </div>
                    </div>
                </>
            )}

            <div className={styles.detailsDivider} />

            <div className={styles.detailsFooter}>
                <span>{t("Tool calls {count}", { count: toolCallCount })}</span>
                {totalDurationMs > 0 && (
                    <span>
                        {Fmt.formatElapsedDuration(totalDurationMs, {
                            live: thread.status === "running",
                        })}
                    </span>
                )}
            </div>
        </aside>
    );
}
