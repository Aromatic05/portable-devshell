import type { CleanableWorktreeReport } from "@portable-devshell/harness-contracts";
import { useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";

import {
    shallowEqual,
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { formatRelativeTime, formatShortModelLabel } from "../../lib/format.js";
import * as Ic from "../ui/Icons.js";
import { Btn, Dot, IconBtn, SearchBox, Tag } from "../ui/Primitives.js";
import styles from "./FleetBoardView.module.css";
import {
    classifyFleetSessions,
    type FleetCardEntry,
    type FleetColumnId,
    type FleetServerSlice,
} from "./fleetTriage.js";

export interface FleetBoardViewProps {
    readonly sidebarOpen?: boolean;
    readonly onToggleSidebar?: () => void;
}

const COLUMNS: readonly { id: FleetColumnId; label: string; dot: string; empty: string }[] = [
    { id: "attention", label: "Attention", dot: "waiting", empty: "No sessions need attention" },
    { id: "working", label: "Working", dot: "running", empty: "No active runs" },
    { id: "done", label: "Done", dot: "completed", empty: "No newly completed sessions" },
    { id: "idle", label: "Idle", dot: "idle", empty: "No idle sessions" },
];

const REASON_LABELS: Readonly<Record<string, string>> = {
    active_thread: "Active",
    dirty_working_tree: "Dirty",
    unmerged_commits: "Unmerged",
    unpushed_commits: "Unpushed",
    missing_on_disk: "Missing",
    owned_by_external_harness: "External",
};

export function FleetBoardView({ sidebarOpen, onToggleSidebar }: FleetBoardViewProps = {}) {
    const { client, notify } = useHarnessClient();
    const server = useHarnessSelector<FleetServerSlice>(
        (st) => ({
            sessions: st.server.sessions,
            threads: st.server.threads,
            pendingInteractions: st.server.pendingInteractions,
            inbox: st.server.inbox,
            projects: st.server.projects,
            drivers: st.server.drivers,
            turnsByThread: st.server.turnsByThread,
            itemsByThread: st.server.itemsByThread,
        }),
        shallowEqual,
    );
    const { locale, t } = useI18n();
    const run = useRunAction();

    const [query, setQuery] = useState("");
    const [ackedReadIds, setAckedReadIds] = useState<ReadonlySet<string>>(() => new Set());
    const [ackedErrorAt, setAckedErrorAt] = useState<Readonly<Record<string, string>>>({});
    const [cleanupOpen, setCleanupOpen] = useState(false);
    const [scanning, setScanning] = useState(false);
    const [pruning, setPruning] = useState(false);
    const [worktrees, setWorktrees] = useState<readonly CleanableWorktreeReport[]>([]);

    const deferredServer = useDeferredValue(server);
    const deferredQuery = useDeferredValue(query);

    useEffect(() => {
        setAckedReadIds((prev) => {
            if (prev.size === 0) return prev;
            const next = new Set<string>();
            for (const id of prev) if (server.inbox[id]?.unread) next.add(id);
            return next.size === prev.size ? prev : next;
        });
    }, [server.inbox]);

    const ackedErrorIds = useMemo(() => {
        const set = new Set<string>();
        for (const [sid, ts] of Object.entries(ackedErrorAt)) {
            if (deferredServer.sessions[sid]?.updatedAt === ts) set.add(sid);
        }
        return set;
    }, [ackedErrorAt, deferredServer.sessions]);

    const buckets = useMemo(
        () =>
            classifyFleetSessions(deferredServer, {
                ackedReadSessionIds: ackedReadIds,
                ackedErrorSessionIds: ackedErrorIds,
                query: deferredQuery,
            }),
        [deferredServer, ackedReadIds, ackedErrorIds, deferredQuery],
    );

    const scanWorktrees = useCallback(async () => {
        setScanning(true);
        try {
            setWorktrees(await client.workspace.scanCleanableWorktrees());
        } finally {
            setScanning(false);
        }
    }, [client]);

    const safeCount = useMemo(
        () => worktrees.reduce((n, w) => n + (w.safeToRemove ? 1 : 0), 0),
        [worktrees],
    );

    const pruneWorktrees = (worktreeIds?: readonly string[]) => {
        if (!worktreeIds && safeCount === 0) return;
        setPruning(true);
        void run(async () => {
            const res = await client.workspace.pruneCleanableWorktrees(
                worktreeIds ? { worktreeIds } : undefined,
            );
            await scanWorktrees();
            if (res.removedIds.length > 0) {
                notify(
                    worktreeIds
                        ? t("Removed worktree")
                        : t("Pruned {count} stale worktrees", { count: res.removedIds.length }),
                    "success",
                );
            }
        }).finally(() => setPruning(false));
    };

    const openCard = (entry: FleetCardEntry) => {
        client.navigate({
            view: "chat",
            sessionId: entry.session.id,
            ...(entry.focusThreadId ? { threadId: entry.focusThreadId } : {}),
        });
        if (entry.unread && entry.pendingInteractions.length === 0) {
            setAckedReadIds((p) => new Set(p).add(entry.session.id));
            void client.inbox.markRead({ sessionId: entry.session.id }).catch(() => {});
        }
    };

    const renderCard = (entry: FleetCardEntry) => {
        const { session, project, activeThread, driver, branch, pendingInteractions } = entry;
        const projName = project
            ? project.isScratch
                ? t("Scratch")
                : project.name
            : t("No project");
        const model = formatShortModelLabel(driver, activeThread?.model, activeThread?.driverKind);
        const subs = entry.subagentCount;
        return (
            <div
                key={session.id}
                role="button"
                tabIndex={0}
                className={`${styles.card}${entry.column === "attention" ? ` ${styles.cardAttention}` : ""}`}
                data-testid={`fleet-card-${session.id}`}
                onClick={() => openCard(entry)}
                onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openCard(entry);
                    }
                }}
            >
                <div className={styles.cardTop}>
                    <span className={styles.cardTitle} dir="auto">
                        {session.title}
                    </span>
                    <span className={`${styles.mutedSmall} ${styles.cardAge}`}>
                        {formatRelativeTime(session.updatedAt, locale)}
                    </span>
                </div>
                <div className={styles.wrapRow}>
                    {pendingInteractions.length > 0 && (
                        <Tag variant="amber">
                            {t("{count} pending", { count: pendingInteractions.length })}
                        </Tag>
                    )}
                    {entry.hasUnackedError && <Tag variant="rose">{t("Failed")}</Tag>}
                    {entry.queuedTurnCount > 0 && (
                        <Tag variant="blue">
                            {t("Queued ({count})", { count: entry.queuedTurnCount })}
                        </Tag>
                    )}
                    <span className={styles.pill} title={projName}>
                        <Ic.FolderIcon size={11} />
                        <span className={`${styles.truncate} ${styles.pillText}`}>{projName}</span>
                    </span>
                    {branch && (
                        <span className={`${styles.pill} ${styles.mono}`} title={branch}>
                            <Ic.GitBranchIcon size={11} />
                            <span className={`${styles.truncate} ${styles.pillText}`}>
                                {branch}
                            </span>
                        </span>
                    )}
                    {subs > 0 && (
                        <span
                            className={styles.pill}
                            title={t(subs === 1 ? "{count} subagent" : "{count} subagents", {
                                count: subs,
                            })}
                        >
                            <Ic.UsersIcon size={11} />
                            <span>
                                {entry.runningSubagentCount > 0
                                    ? `${entry.runningSubagentCount}/${subs}`
                                    : subs}
                            </span>
                        </span>
                    )}
                </div>
                <div className={`${styles.between} ${styles.cardFooter}`}>
                    <span className={styles.driverBadge}>
                        <Ic.ProviderGlyph
                            driver={driver?.kind ?? activeThread?.driverKind}
                            driverConfig={driver}
                            size={13}
                        />
                        <span className={styles.truncate}>
                            {driver?.name ? `${driver.name} · ${model}` : model}
                        </span>
                    </span>
                    {entry.column === "done" && (
                        <Btn
                            size="xs"
                            variant="ghost"
                            onClick={(e) => {
                                e.stopPropagation();
                                setAckedReadIds((p) => new Set(p).add(session.id));
                                void run(() => client.inbox.markRead({ sessionId: session.id }));
                            }}
                        >
                            {t("Mark Read")}
                        </Btn>
                    )}
                    {entry.column === "attention" &&
                        pendingInteractions.length === 0 &&
                        entry.hasUnackedError && (
                            <Btn
                                size="xs"
                                variant="ghost"
                                onClick={(e) => {
                                    e.stopPropagation();
                                    setAckedErrorAt((p) => ({
                                        ...p,
                                        [session.id]: session.updatedAt,
                                    }));
                                    void client.inbox
                                        .markRead({ sessionId: session.id })
                                        .catch(() => {});
                                }}
                            >
                                {t("Acknowledge")}
                            </Btn>
                        )}
                </div>
            </div>
        );
    };

    return (
        <div className={styles.view} data-testid="fleet-board-view">
            <header className={`${styles.between} ${styles.header}`}>
                <div className={styles.row}>
                    {onToggleSidebar && !sidebarOpen && (
                        <IconBtn
                            label={t("Open sidebar")}
                            onClick={onToggleSidebar}
                            icon={<Ic.PanelLeftIcon size={15} />}
                        />
                    )}
                    <Ic.LayersIcon size={16} />
                    <h1 className={styles.title}>{t("Fleet Board")}</h1>
                    {buckets.attention.length > 0 && (
                        <Tag variant="amber">
                            {t("{count} attention", { count: buckets.attention.length })}
                        </Tag>
                    )}
                    {buckets.working.length > 0 && (
                        <Tag variant="blue">
                            {t("{count} working", { count: buckets.working.length })}
                        </Tag>
                    )}
                </div>
                <div className={`${styles.row} ${styles.headerRight}`}>
                    <div className={styles.searchWrap}>
                        <SearchBox
                            value={query}
                            onChange={setQuery}
                            placeholder={t("Filter fleet...")}
                            ariaLabel={t("Filter fleet")}
                        />
                    </div>
                    <Btn
                        size="sm"
                        variant={cleanupOpen ? "secondary" : "ghost"}
                        icon={<Ic.GitBranchIcon size={13} />}
                        onClick={() => {
                            const next = !cleanupOpen;
                            setCleanupOpen(next);
                            if (next) void run(scanWorktrees);
                        }}
                    >
                        {t("Cleanup Worktrees")}
                    </Btn>
                </div>
            </header>

            {cleanupOpen && (
                <section className={styles.cleanupPanel} aria-label={t("Worktree Cleanup")}>
                    <div className={`${styles.between} ${styles.wrapRow}`}>
                        <span className={styles.sectionTitle}>
                            {t("Managed Worktrees ({count})", { count: worktrees.length })}
                        </span>
                        <div className={styles.row}>
                            <Btn
                                size="xs"
                                variant="ghost"
                                disabled={scanning}
                                icon={<Ic.RefreshIcon size={12} />}
                                onClick={() => void run(scanWorktrees)}
                            >
                                {scanning ? t("Scanning...") : t("Rescan")}
                            </Btn>
                            <Btn
                                size="xs"
                                variant="primary"
                                disabled={pruning || safeCount === 0}
                                icon={<Ic.TrashIcon size={12} />}
                                onClick={() => pruneWorktrees()}
                            >
                                {t("Prune Safe ({count})", { count: safeCount })}
                            </Btn>
                        </div>
                    </div>
                    {worktrees.length === 0 ? (
                        <div className={styles.empty}>
                            {t(scanning ? "Scanning worktrees..." : "No managed worktrees found.")}
                        </div>
                    ) : (
                        <div className={styles.stack}>
                            {worktrees.map((wt) => (
                                <div
                                    key={wt.id}
                                    className={`${styles.between} ${styles.cleanupRow}`}
                                >
                                    <div className={styles.cleanupMain}>
                                        <span className={`${styles.truncate} ${styles.mono}`}>
                                            {wt.branch}
                                        </span>
                                        <span
                                            className={`${styles.truncate} ${styles.mono} ${styles.mutedSmall}`}
                                        >
                                            {wt.path}
                                        </span>
                                    </div>
                                    <div className={styles.wrapRow}>
                                        {wt.safeToRemove ? (
                                            <>
                                                <Tag variant="emerald">{t("Safe to remove")}</Tag>
                                                <Btn
                                                    size="xs"
                                                    variant="ghost"
                                                    disabled={pruning}
                                                    onClick={() => pruneWorktrees([wt.id])}
                                                >
                                                    {t("Remove")}
                                                </Btn>
                                            </>
                                        ) : (
                                            wt.reasons.map((r) => (
                                                <Tag
                                                    key={r}
                                                    variant={
                                                        r === "active_thread" ? "blue" : "amber"
                                                    }
                                                >
                                                    {t(REASON_LABELS[r] ?? r)}
                                                </Tag>
                                            ))
                                        )}
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </section>
            )}

            <div className={styles.board}>
                {COLUMNS.map((col) => {
                    const cards = buckets[col.id];
                    return (
                        <section
                            key={col.id}
                            className={styles.column}
                            data-testid={`fleet-col-${col.id}`}
                            aria-label={t(col.label)}
                        >
                            <div className={`${styles.between} ${styles.columnHead}`}>
                                <span className={`${styles.row} ${styles.sectionTitle}`}>
                                    <Dot status={col.dot} />
                                    <span>{t(col.label)}</span>
                                </span>
                                <span className={styles.columnCount}>{cards.length}</span>
                            </div>
                            <div className={styles.stack}>
                                {cards.length === 0 ? (
                                    <div className={styles.empty}>{t(col.empty)}</div>
                                ) : (
                                    cards.map(renderCard)
                                )}
                            </div>
                        </section>
                    );
                })}
            </div>
        </div>
    );
}
