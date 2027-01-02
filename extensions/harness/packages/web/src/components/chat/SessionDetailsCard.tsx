import { selectThreadContext, selectTurnTps } from "@portable-devshell/harness-client-runtime";
import { useState } from "react";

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
import { Dot, IconBtn, Spinner } from "../ui/Primitives.js";

export interface SessionDetailsCardProps {
    readonly sessionId: string;
    readonly threadId: string;
    readonly onClose: () => void;
}

interface DetailsState {
    readonly quotaOpen: boolean;
    readonly ctxOpen: boolean;
    readonly refreshingQuota: boolean;
    readonly compacting: boolean;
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

export function SessionDetailsCard({ sessionId, threadId, onClose }: SessionDetailsCardProps) {
    const { client } = useHarness();
    const { locale, t } = useI18n();
    const runAction = useRunAction();

    const { session, thread, threadContext, driver, turns, items, settings, quotas } =
        useHarnessSelector(
            (s) => {
                const th = s.server.threads[threadId];
                return {
                    session: s.server.sessions[sessionId],
                    thread: th,
                    threadContext: selectThreadContext(s, threadId),
                    driver: th ? s.server.drivers[th.driverInstanceId] : undefined,
                    turns: s.server.turnsByThread[threadId],
                    items: s.server.itemsByThread[threadId]?.items,
                    settings: s.server.settings,
                    quotas: s.server.quotas,
                };
            },
            (a, b) =>
                a.session === b.session &&
                a.thread === b.thread &&
                a.threadContext === b.threadContext &&
                a.driver === b.driver &&
                a.turns === b.turns &&
                a.items === b.items &&
                a.settings === b.settings &&
                a.quotas === b.quotas,
        );

    useEscapeGuard(true, onClose);

    const [st, setSt] = useState<DetailsState>({
        quotaOpen: false,
        ctxOpen: false,
        refreshingQuota: false,
        compacting: false,
    });
    const patch = (p: Partial<DetailsState>) => setSt((prev) => ({ ...prev, ...p }));

    if (!session || !thread) return null;

    const turnList = turns ?? [];
    const itemList = items ?? [];
    const isOwned = thread.backing.kind === "owned";
    const modelInfo = Fmt.collectDriverModels(driver).find(
        (m) => m.id === (thread.model ?? driver?.defaultModel),
    );
    const modelLabel = Fmt.resolveFriendlyModelLabel(driver, thread.model, thread.driverKind);
    const ctxWin = threadContext?.window ?? modelInfo?.contextWindow ?? 0;
    const ctxTokens = threadContext?.inputTokens ?? 0;
    const ctxPct = ctxWin > 0 ? Fmt.clamp(Math.round((ctxTokens / ctxWin) * 100), 0, 100) : 0;
    const autoCompactPct = Fmt.clamp(settings.autoCompactThresholdPct, 10, 99);
    const ctxTone =
        ctxWin > 0 && ctxPct >= 90
            ? "danger"
            : ctxWin > 0 && ctxPct >= Math.min(80, autoCompactPct)
              ? "warn"
              : "";
    const cachedTok = threadContext?.cachedTokens ?? 0;
    const cachePct = Fmt.computeCacheHitPct(threadContext?.inputTokens, cachedTok);
    const cacheEta = Fmt.formatCacheCountdown(threadContext?.cacheExpiresAt, locale);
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
