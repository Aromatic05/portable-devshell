import {
    isMainEraThread,
    selectActiveSession,
    selectActiveThread,
    type SearchQueryResult,
} from "@portable-devshell/harness-client-runtime";
import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import {
    shallowEqual,
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { compactPreview, exportTranscript } from "../../lib/format.js";
import { resolveTheme } from "../../lib/theme.js";
import styles from "../../styles/Overlays.module.css";
import { Dialog } from "../ui/Dialog.js";
import * as Ic from "../ui/Icons.js";
import { HighlightText, Tag } from "../ui/Primitives.js";

interface PaletteItem {
    readonly id: string;
    readonly group: string;
    readonly label: string;
    readonly sub?: string;
    readonly hint?: string;
    readonly badge?: string;
    readonly previewTitle?: string;
    readonly previewBody?: string;
    readonly icon: JSX.Element;
    readonly run: () => void;
}

export function CommandPalette({ onClose }: { readonly onClose: () => void }) {
    const { client, openSettings, openNewThread } = useHarnessClient();
    const { session, activeThread, projects, sessions, threads, resolvedTheme } =
        useHarnessSelector(
            (state) => ({
                session: selectActiveSession(state),
                activeThread: selectActiveThread(state),
                projects: state.server.projects,
                sessions: state.server.sessions,
                threads: state.server.threads,
                resolvedTheme: resolveTheme(state.server.settings.theme),
            }),
            shallowEqual,
        );
    const { t } = useI18n();
    const runAction = useRunAction();

    const [ui, setUi] = useState<{
        readonly query: string;
        readonly idx: number;
        readonly searching: boolean;
        readonly results?: SearchQueryResult;
    }>({ query: "", idx: 0, searching: false });

    const rawQ = ui.query.trim();
    const isActionMode = rawQ.startsWith(">");
    const q = (isActionMode ? rawQ.slice(1) : rawQ).trim().toLowerCase();
    const isSearching = rawQ.length > 0 && !isActionMode;

    useEffect(() => {
        if (!isSearching) {
            setUi((p) =>
                p.results || p.searching ? { ...p, results: undefined, searching: false } : p,
            );
            return;
        }
        let alive = true;
        setUi((p) => ({ ...p, results: undefined, searching: true }));
        const timer = window.setTimeout(() => {
            void client.search
                .query({ query: rawQ, includeMemories: true, limit: 25 })
                .then(
                    (results) =>
                        alive && setUi((p) => ({ ...p, results, searching: false, idx: 0 })),
                )
                .catch(
                    () =>
                        alive &&
                        setUi((p) => ({ ...p, results: undefined, searching: false, idx: 0 })),
                );
        }, 160);
        return () => {
            alive = false;
            window.clearTimeout(timer);
        };
    }, [client, isSearching, rawQ]);

    const actions = useMemo<readonly PaletteItem[]>(() => {
        const g = t("Quick Actions");
        const act = (
            id: string,
            label: string,
            sub: string,
            icon: JSX.Element,
            run: () => void,
            hint?: string,
        ): PaletteItem => ({
            id,
            group: g,
            label,
            sub,
            icon,
            run,
            ...(hint ? { hint } : {}),
        });
        const list: PaletteItem[] = [
            act(
                "proj",
                t("Add Project"),
                t("Create, browse ~/ folder, or clone a Git repository"),
                <Ic.FolderIcon size={14} />,
                () => openNewThread({ mode: "project" }),
                t("Drill down"),
            ),
            act(
                "new",
                t("New Session"),
                t("Start a new conversation thread or switch project"),
                <Ic.EditSquareIcon size={14} />,
                () => openNewThread({ mode: "session" }),
            ),
            act(
                "par",
                t("Parallel multi-model…"),
                t("Launch multiple models in parallel under a shared group"),
                <Ic.LayersIcon size={14} />,
                () => openNewThread({ mode: "session", parallel: true }),
            ),
            ...(session
                ? [
                      act(
                          "files",
                          t("Go to File"),
                          t("Search workspace files and open in Files panel"),
                          <Ic.FileIcon size={14} />,
                          () => (client.openSheetPanel(session.id, "files"), onClose()),
                          t("Files"),
                      ),
                  ]
                : []),
            ...(session && activeThread
                ? [
                      act(
                          "cmp",
                          t("Compact Context"),
                          t("Summarize and shrink active conversation context"),
                          <Ic.SparklesIcon size={14} />,
                          () => (
                              void runAction(() =>
                                  client.threads.compact({ threadId: activeThread.id }),
                              ),
                              onClose()
                          ),
                          "/compact",
                      ),
                  ]
                : []),
            act(
                "mem",
                t("Open Memory"),
                t("Browse and manage saved memories"),
                <Ic.BrainIcon size={14} />,
                () => openSettings("memory"),
            ),
            act(
                "prov",
                t("Agent Providers"),
                t("Configure Native, Claude, Codex, Antigravity, OpenCode, and Pi drivers"),
                <Ic.LayersIcon size={14} />,
                () => openSettings("providers"),
            ),
            act(
                "bots",
                t("Bots & Channels"),
                t("Manage bot personas and mounted chat channels"),
                <Ic.BotIcon size={14} />,
                () => (client.navigate({ view: "bots" }), onClose()),
            ),
            act(
                "set",
                t("Settings"),
                t("Appearance, projects, shortcuts, and environments"),
                <Ic.SettingsIcon size={14} />,
                () => openSettings("general"),
                "⌘,",
            ),
            act(
                "theme",
                t("Toggle theme"),
                t("Switch between Dark and Light mode"),
                <Ic.SunIcon size={14} />,
                () => (
                    void runAction(() =>
                        client.settings.update({
                            theme: resolvedTheme === "dark" ? "light" : "dark",
                        }),
                    ),
                    onClose()
                ),
            ),
            act(
                "keys",
                t("Keyboard Shortcuts"),
                t("View navigation, composer, and panel shortcuts"),
                <Ic.CommandIcon size={14} />,
                () => client.setOverlay("shortcuts"),
                "⌘/",
            ),
        ];
        if (session) {
            list.push(
                act(
                    "fork",
                    t("Fork Thread"),
                    t("Branch a new conversation from current history"),
                    <Ic.GitBranchIcon size={14} />,
                    () => {
                        void runAction(async () => {
                            const r = await client.sessions.fork({ sessionId: session.id });
                            client.navigate({
                                view: "chat",
                                sessionId: r.session.id,
                                threadId: r.thread.id,
                            });
                        });
                        onClose();
                    },
                ),
                act(
                    "exp",
                    t("Export Markdown"),
                    t("Download active conversation transcript as Markdown"),
                    <Ic.SparklesIcon size={14} />,
                    () => (
                        void runAction(() => exportTranscript(client, session.id, "md")),
                        onClose()
                    ),
                ),
            );
        }
        return list;
    }, [
        activeThread,
        client,
        onClose,
        openNewThread,
        openSettings,
        resolvedTheme,
        runAction,
        session,
        t,
    ]);

    const items = useMemo<readonly PaletteItem[]>(() => {
        if (!isSearching) {
            return q
                ? actions.filter(
                      (a) =>
                          a.label.toLowerCase().includes(q) ||
                          (a.sub?.toLowerCase().includes(q) ?? false),
                  )
                : actions;
        }
        const out: PaletteItem[] = [];
        for (const p of Object.values(projects)) {
            if (p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)) {
                out.push({
                    id: `p:${p.id}`,
                    group: t("Projects"),
                    label: p.name,
                    sub: `${p.instance} · ${p.path}`,
                    hint: t("New Session"),
                    previewTitle: p.name,
                    previewBody: `${p.instance} · ${p.path}`,
                    icon: <Ic.FolderIcon size={14} />,
                    run: () => openNewThread({ mode: "session", projectId: p.id }),
                });
            }
        }
        for (const s of Object.values(sessions)) {
            if (s.title.toLowerCase().includes(q)) {
                const proj = projects[s.projectId];
                out.push({
                    id: `s:${s.id}`,
                    group: t("Sessions"),
                    label: s.title,
                    sub: proj?.path ?? proj?.name,
                    badge: proj?.name,
                    previewTitle: s.title,
                    previewBody: `${proj?.name ?? t("No project")} · ${s.lifecycle}`,
                    icon: <Ic.MessageSquareIcon size={14} />,
                    run: () => (
                        client.navigate({
                            view: "chat",
                            sessionId: s.id,
                            ...(s.activeThreadId ? { threadId: s.activeThreadId } : {}),
                        }),
                        onClose()
                    ),
                });
            }
        }
        for (const hit of ui.results?.items ?? []) {
            const s = sessions[hit.sessionId];
            const hitThread = threads[hit.item.threadId];
            const isHistoricalEra = Boolean(
                hitThread &&
                isMainEraThread(hitThread) &&
                s?.activeThreadId &&
                hitThread.id !== s.activeThreadId,
            );
            const targetThreadId =
                !hitThread || isMainEraThread(hitThread)
                    ? (s?.activeThreadId ?? hit.item.threadId)
                    : hit.item.threadId;
            out.push({
                id: `m:${hit.item.id}`,
                group: t("Message"),
                label: s?.title ?? hit.sessionId,
                sub: compactPreview(hit.snippet ?? "", 72),
                previewTitle: s?.title ?? hit.sessionId,
                previewBody: hit.snippet ?? "",
                icon: <Ic.MessageSquareIcon size={14} />,
                run: () => {
                    client.navigate({
                        view: "chat",
                        sessionId: hit.sessionId,
                        threadId: targetThreadId,
                    });
                    if (
                        isHistoricalEra &&
                        !client.store.getState().server.itemsByThread[hit.item.threadId]
                    ) {
                        void client.loadThreadTranscript(hit.item.threadId).catch(() => {});
                    }
                    onClose();
                },
            });
        }
        for (const mem of ui.results?.memories ?? []) {
            out.push({
                id: `mem:${mem.id}`,
                group: t("Memory"),
                label: mem.title,
                sub: mem.key,
                previewTitle: `${mem.title} (${mem.key})`,
                previewBody: mem.content,
                icon: <Ic.BrainIcon size={14} />,
                run: () => openSettings("memory"),
            });
        }
        return out;
    }, [
        actions,
        client,
        isSearching,
        onClose,
        openNewThread,
        openSettings,
        q,
        projects,
        sessions,
        threads,
        t,
        ui.results,
    ]);

    const safeIdx = items.length ? Math.min(ui.idx, items.length - 1) : 0;
    const selected = items[safeIdx];

    const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "ArrowDown" && items.length) {
            e.preventDefault();
            setUi((p) => ({ ...p, idx: (safeIdx + 1) % items.length }));
        } else if (e.key === "ArrowUp" && items.length) {
            e.preventDefault();
            setUi((p) => ({ ...p, idx: (safeIdx - 1 + items.length) % items.length }));
        } else if (e.key === "Enter" && selected) {
            e.preventDefault();
            selected.run();
        }
    };

    let lastGroup = "";
    const listNode = (
        <div className={styles.paletteList} role="listbox">
            {ui.searching ? (
                <div className={styles.muted} style={{ padding: 14, textAlign: "center" }}>
                    {t("Searching messages...")}
                </div>
            ) : items.length === 0 ? (
                <div className={styles.muted} style={{ padding: 14, textAlign: "center" }}>
                    {t("No matching results.")}
                </div>
            ) : (
                items.map((it, i) => {
                    const showHead = it.group !== lastGroup;
                    lastGroup = it.group;
                    return (
                        <div key={it.id}>
                            {showHead && <div className={styles.paletteGroupLabel}>{it.group}</div>}
                            <button
                                type="button"
                                role="option"
                                aria-selected={i === safeIdx}
                                className={`${styles.paletteItem}${i === safeIdx ? ` ${styles.paletteItemActive}` : ""}`}
                                onMouseEnter={() => setUi((p) => ({ ...p, idx: i }))}
                                onClick={it.run}
                            >
                                <span className={styles.paletteItemIcon}>{it.icon}</span>
                                <span className={styles.paletteItemText}>
                                    <span className={styles.paletteItemLabel}>
                                        <HighlightText text={it.label} query={q} />
                                    </span>
                                    {it.sub && (
                                        <span className={styles.paletteItemSub}>
                                            <HighlightText text={it.sub} query={q} />
                                        </span>
                                    )}
                                </span>
                                {(it.badge || it.hint) && (
                                    <span className={styles.paletteItemMeta}>
                                        {it.badge && (
                                            <span className={styles.paletteItemBadge}>
                                                {it.badge}
                                            </span>
                                        )}
                                        {it.hint && <span>{it.hint}</span>}
                                    </span>
                                )}
                            </button>
                        </div>
                    );
                })
            )}
        </div>
    );

    return (
        <Dialog
            open
            bare
            title={t("Command Palette")}
            backdropClassName={styles.paletteBackdrop}
            className={styles.paletteDialog}
            onClose={onClose}
            onEscape={() => (ui.query ? setUi((p) => ({ ...p, query: "", idx: 0 })) : onClose())}
            testId="command-palette"
        >
            <div className={styles.paletteSearchHead}>
                <Ic.SearchIcon size={15} className="h-muted-icon" />
                <input
                    autoFocus
                    className={styles.paletteSearchInput}
                    value={ui.query}
                    placeholder={t("Search sessions, projects, or type > for actions...")}
                    onChange={(e) => setUi((p) => ({ ...p, query: e.target.value, idx: 0 }))}
                    onKeyDown={onKeyDown}
                />
            </div>
            {isSearching ? (
                <div className={styles.paletteSplit}>
                    {listNode}
                    <div className={styles.palettePreview}>
                        {selected ? (
                            <>
                                <div className={styles.row}>
                                    <Tag variant="blue">{selected.group}</Tag>
                                    <strong className="h-ellipsis">
                                        {selected.previewTitle ?? selected.label}
                                    </strong>
                                </div>
                                <div className={styles.muted} style={{ whiteSpace: "pre-wrap" }}>
                                    <HighlightText
                                        text={selected.previewBody ?? selected.sub ?? ""}
                                        query={q}
                                    />
                                </div>
                            </>
                        ) : (
                            <div className={styles.muted}>{t("No matching results.")}</div>
                        )}
                    </div>
                </div>
            ) : (
                <div className={styles.paletteSingle}>{listNode}</div>
            )}
            <div className={styles.paletteFooter}>
                <div className={styles.paletteFooterKeys}>
                    <span>
                        <kbd className={styles.kbd}>↑↓</kbd> {t("Move")}
                    </span>
                    <span>
                        <kbd className={styles.kbd}>↵</kbd> {t("Select")}
                    </span>
                    <span>
                        <kbd className={styles.kbd}>Esc</kbd> {t("Close")}
                    </span>
                </div>
                <span>{t("Type > for actions")}</span>
            </div>
        </Dialog>
    );
}
