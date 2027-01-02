import type { JsonObject, MemoryEntry } from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import {
    useHarnessClient,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../../context/HarnessContext.js";
import styles from "../../../styles/Overlays.module.css";
import shell from "../../../styles/Shell.module.css";
import { useSeqAsync } from "../../bots/useChannelState.js";
import { PlusIcon, RefreshIcon, TrashIcon } from "../../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    EmptyState,
    Field,
    Input,
    SearchBox,
    SelectMenu,
    Tag,
    Textarea,
} from "../../ui/Primitives.js";
import { filterMemories, parseTagList, PassiveArchiveList } from "./PassiveArchiveList.js";
import { SettingsTextEditor } from "./SettingsTextEditor.js";

interface MemoryDraft {
    readonly id?: string;
    readonly key: string;
    readonly title: string;
    readonly tags: string;
    readonly content: string;
}

const EMPTY_SESSION_MEMORY = {
    memories: [] as readonly MemoryEntry[],
    topics: [] as readonly JsonObject[],
    events: [] as readonly JsonObject[],
};

export function MemoryPanel({
    scope,
    projectId,
    projectName,
    sessionId,
    memoryScopeId,
    memories = [],
    loading = false,
    onReload,
    onChangeMemories,
    headerSlot,
    variant = "settings",
    testId,
}: {
    readonly scope: "global" | "project" | "session";
    readonly projectId?: string;
    readonly projectName?: string;
    readonly sessionId?: string;
    readonly memoryScopeId?: string;
    readonly memories?: readonly MemoryEntry[];
    readonly loading?: boolean;
    readonly onReload?: () => Promise<void> | void;
    readonly onChangeMemories?: (next: readonly MemoryEntry[]) => void;
    readonly headerSlot?: ReactNode;
    readonly variant?: "settings" | "bots";
    readonly testId?: string;
}) {
    const { client } = useHarnessClient();
    const { t } = useI18n();
    const run = useRunAction();
    const sessionsById = useHarnessSelector((s) => s.server.sessions);
    const isSession = scope === "session";
    const isBots = variant === "bots";
    const sessionScopeId = memoryScopeId?.trim() || (sessionId ? `session:${sessionId}` : "");

    const formatScopeLabel = useCallback(
        (scopeId: string): string => {
            if (scopeId.startsWith("session:")) {
                const sid = scopeId.slice("session:".length);
                const sess = sessionsById[sid];
                return sess ? `${t("Bot Session")}: ${sess.title}` : scopeId;
            }
            return scopeId;
        },
        [sessionsById, t],
    );

    const [query, setQuery] = useState("");
    const [draft, setDraft] = useState<MemoryDraft | null>(null);
    const [layerTab, setLayerTab] = useState<"active" | "passive">("active");
    const [scopes, setScopes] = useState<readonly string[]>([]);
    const [selectedScope, setSelectedScope] = useState<string>("");
    const [passiveScope, setPassiveScope] = useState<string>("");
    const [scopedMemories, setScopedMemories] = useState<readonly MemoryEntry[]>([]);
    const [settingsTopics, setSettingsTopics] = useState<readonly JsonObject[]>([]);
    const [settingsEvents, setSettingsEvents] = useState<readonly JsonObject[]>([]);
    const [settingsExtraLoading, setSettingsExtraLoading] = useState(false);

    const loadSessionMemory = useCallback(async () => {
        if (!sessionScopeId) return EMPTY_SESSION_MEMORY;
        const [mems, topics, events] = await Promise.all([
            client.memory.list({ memoryScopeId: sessionScopeId, limit: 150 }).catch(() => []),
            client.memory
                .listPassiveTopics({ memoryScopeId: sessionScopeId, limit: 60 })
                .catch(() => []),
            client.memory
                .listPassiveEvents({ memoryScopeId: sessionScopeId, limit: 60 })
                .catch(() => []),
        ]);
        return { memories: mems, topics, events };
    }, [client, sessionScopeId]);

    const {
        data: sessionData,
        loading: sessionLoading,
        reload: reloadSession,
    } = useSeqAsync(loadSessionMemory, EMPTY_SESSION_MEMORY, isSession && Boolean(sessionScopeId));

    const loadScopesAndExtra = useCallback(async () => {
        if (isSession) return;
        setSettingsExtraLoading(true);
        try {
            const list = await client.memory.listScopes().catch(() => [] as string[]);
            setScopes(list);
            const validSelected =
                selectedScope && list.includes(selectedScope) ? selectedScope : "";
            if (validSelected !== selectedScope) setSelectedScope(validSelected);
            const activePassiveScope =
                passiveScope && list.includes(passiveScope) ? passiveScope : (list[0] ?? "");
            if (activePassiveScope !== passiveScope) setPassiveScope(activePassiveScope);
            if (validSelected) {
                const scList = await client.memory
                    .list({ memoryScopeId: validSelected, limit: 100 })
                    .catch(() => [] as MemoryEntry[]);
                setScopedMemories(scList);
            } else {
                setScopedMemories([]);
            }
            if (activePassiveScope) {
                const [topics, events] = await Promise.all([
                    client.memory
                        .listPassiveTopics({ memoryScopeId: activePassiveScope, limit: 50 })
                        .catch(() => [] as JsonObject[]),
                    client.memory
                        .listPassiveEvents({ memoryScopeId: activePassiveScope, limit: 50 })
                        .catch(() => [] as JsonObject[]),
                ]);
                setSettingsTopics(topics);
                setSettingsEvents(events);
            } else {
                setSettingsTopics([]);
                setSettingsEvents([]);
            }
        } finally {
            setSettingsExtraLoading(false);
        }
    }, [client, isSession, selectedScope, passiveScope]);

    useEffect(() => {
        if (!isSession) void loadScopesAndExtra();
    }, [isSession, loadScopesAndExtra]);

    const effectiveMemories = isSession
        ? sessionData.memories
        : selectedScope
          ? scopedMemories
          : memories;
    const passiveTopics = isSession ? sessionData.topics : settingsTopics;
    const passiveEvents = isSession ? sessionData.events : settingsEvents;
    const isBusy = isSession ? sessionLoading : loading || settingsExtraLoading;

    const filtered = useMemo(
        () => filterMemories(effectiveMemories, query),
        [effectiveMemories, query],
    );

    const openCreate = () => setDraft({ key: "", title: "", tags: "", content: "" });
    const openEdit = (m: MemoryEntry) =>
        setDraft({
            id: m.id,
            key: m.key,
            title: m.title,
            tags: (m.tags ?? []).join(", "),
            content: m.content,
        });

    const reloadAll = useCallback(async () => {
        if (isSession) {
            await reloadSession();
        } else {
            await onReload?.();
            await loadScopesAndExtra();
        }
    }, [isSession, reloadSession, onReload, loadScopesAndExtra]);

    const save = () => {
        if (!draft || !draft.key.trim() || !draft.content.trim()) return;
        const tags = parseTagList(draft.tags);
        const toastMsg = isSession
            ? t("Session memory saved")
            : t(scope === "project" ? "Project memory saved" : "Memory updated");
        void run(async () => {
            await client.memory.upsert({
                ...(draft.id ? { id: draft.id } : {}),
                scope,
                ...(scope === "project" && projectId ? { projectId } : {}),
                ...(isSession && sessionId ? { sessionId } : {}),
                ...(isSession
                    ? sessionScopeId
                        ? { memoryScopeId: sessionScopeId }
                        : {}
                    : selectedScope
                      ? { memoryScopeId: selectedScope }
                      : {}),
                key: draft.key.trim(),
                title: draft.title.trim() || draft.key.trim(),
                content: draft.content.trim(),
                ...(tags.length ? { tags } : {}),
            });
            setDraft(null);
            if (isSession) {
                await reloadSession();
            } else {
                await onReload?.();
                if (selectedScope) await loadScopesAndExtra();
            }
        }, toastMsg);
    };

    const deleteMemory = (m: MemoryEntry) => {
        void run(async () => {
            await client.memory.delete({ memoryId: m.id });
            if (isSession) {
                await reloadSession();
            } else if (selectedScope) {
                await loadScopesAndExtra();
            } else {
                onChangeMemories?.(memories.filter((x) => x.id !== m.id));
            }
        });
    };

    const defaultPassiveScopeId = isSession ? sessionScopeId : passiveScope || scopes[0] || "";

    if (isBots) {
        return (
            <div className={shell.botsDetailSection} data-testid={testId}>
                {headerSlot}

                <div className={shell.botsBindingTop}>
                    <div className={shell.botsInlineRow}>
                        <Btn
                            size="xs"
                            variant={layerTab === "active" ? "primary" : "ghost"}
                            onClick={() => setLayerTab("active")}
                        >
                            {`${t("Active Memory")} (${effectiveMemories.length})`}
                        </Btn>
                        <Btn
                            size="xs"
                            variant={layerTab === "passive" ? "primary" : "ghost"}
                            onClick={() => setLayerTab("passive")}
                        >
                            {`${t("Passive Archive")} (${passiveTopics.length})`}
                        </Btn>
                    </div>
                    <div className={shell.botsInlineRow}>
                        <Btn
                            size="xs"
                            variant="ghost"
                            icon={<RefreshIcon size={12} />}
                            disabled={isBusy}
                            onClick={() => void reloadAll()}
                        >
                            {t("Refresh")}
                        </Btn>
                        {layerTab === "active" && (
                            <Btn
                                size="xs"
                                variant="primary"
                                icon={<PlusIcon size={12} />}
                                onClick={openCreate}
                            >
                                {t("New Memory")}
                            </Btn>
                        )}
                    </div>
                </div>

                {draft && (
                    <div className={shell.botsBindingCard}>
                        <div className={shell.botsFormGrid}>
                            <Field label={t("Key")}>
                                <Input
                                    value={draft.key}
                                    placeholder="user-preferences"
                                    onChange={(e) => setDraft({ ...draft, key: e.target.value })}
                                />
                            </Field>
                            <Field label={t("Title")}>
                                <Input
                                    value={draft.title}
                                    placeholder={t("Reply style")}
                                    onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                                />
                            </Field>
                        </div>
                        <Field label={t("Tags (comma separated)")}>
                            <Input
                                value={draft.tags}
                                placeholder="style, fact"
                                onChange={(e) => setDraft({ ...draft, tags: e.target.value })}
                            />
                        </Field>
                        <Field label={t("Content")}>
                            <Textarea
                                rows={4}
                                value={draft.content}
                                placeholder={t(
                                    "Persistent facts remembered for this bot session...",
                                )}
                                onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                            />
                        </Field>
                        <div className={shell.botsInlineRow}>
                            <Btn
                                size="xs"
                                variant="primary"
                                disabled={!draft.key.trim() || !draft.content.trim()}
                                onClick={save}
                            >
                                {t("Save Memory")}
                            </Btn>
                            <Btn size="xs" variant="ghost" onClick={() => setDraft(null)}>
                                {t("Cancel")}
                            </Btn>
                        </div>
                    </div>
                )}

                {layerTab === "active" ? (
                    <>
                        <SearchBox
                            value={query}
                            onChange={setQuery}
                            placeholder={t("Search memories...")}
                        />
                        {filtered.length === 0 ? (
                            <span className={shell.botsFlatMeta}>
                                {t("No memories recorded for this bot session yet.")}
                            </span>
                        ) : (
                            <div className={shell.botsFlatList}>
                                {filtered.map((m) => (
                                    <div key={m.id} className={shell.botsFlatRow}>
                                        <div className={shell.botsFlatMain}>
                                            <div className={shell.botsFlatTitleRow}>
                                                <span className={shell.botsFlatTitle}>
                                                    {m.title}
                                                </span>
                                                <Tag mono>{m.key}</Tag>
                                                {(m.tags ?? []).slice(0, 3).map((tag) => (
                                                    <Tag key={tag}>{tag}</Tag>
                                                ))}
                                            </div>
                                            <span className={shell.botsFlatMeta}>{m.content}</span>
                                        </div>
                                        <div className={shell.botsFlatRight}>
                                            <Btn
                                                size="xs"
                                                variant="ghost"
                                                onClick={() => openEdit(m)}
                                            >
                                                {t("Edit")}
                                            </Btn>
                                            <ConfirmButton
                                                size="xs"
                                                variant="ghost"
                                                icon={<TrashIcon size={12} />}
                                                label={t("Delete")}
                                                onConfirm={() => deleteMemory(m)}
                                            />
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </>
                ) : (
                    <PassiveArchiveList
                        topics={passiveTopics}
                        events={passiveEvents}
                        defaultScopeId={defaultPassiveScopeId}
                        loading={isBusy}
                        variant="card"
                        onDeleted={reloadAll}
                    />
                )}
            </div>
        );
    }

    if (draft) {
        const isEdit = Boolean(draft.id);
        const heading =
            scope === "project"
                ? t(isEdit ? "Edit Project Memory" : "New Project Memory")
                : t(isEdit ? "Edit Global Memory" : "New Global Memory");
        const scopeDesc =
            scope === "project"
                ? t(
                      "Stored under project {name} and automatically injected into sessions in this project.",
                      { name: projectName ?? "" },
                  )
                : t("Shared across all projects and automatically injected into every session.");
        const canSave = Boolean(draft.key.trim() && draft.content.trim());

        return (
            <SettingsTextEditor
                title={heading}
                banner={scopeDesc}
                fieldLabel={t("Content")}
                fieldHint={t(
                    "Persistent context, rules, or background facts injected for agents (supports Markdown).",
                )}
                value={draft.content}
                placeholder={t("Details persisted for agents...")}
                saveLabel={t(scope === "project" ? "Save Project Memory" : "Save Memory")}
                saveDisabled={!canSave}
                onChange={(content) => setDraft({ ...draft, content })}
                onSave={save}
                onCancel={() => setDraft(null)}
                beforeField={
                    <>
                        <div className={styles.settingsGrid2}>
                            <Field
                                label={t("Key")}
                                hint={t(
                                    "Unique identifier used for lookup and updates, e.g. coding-style",
                                )}
                            >
                                <Input
                                    autoFocus={!isEdit}
                                    placeholder="coding-style"
                                    value={draft.key}
                                    onChange={(e) => setDraft({ ...draft, key: e.target.value })}
                                />
                            </Field>
                            <Field
                                label={t("Title")}
                                hint={t("Human-readable label; defaults to key if left empty")}
                            >
                                <Input
                                    placeholder={t("Workspace conventions")}
                                    value={draft.title}
                                    onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                                />
                            </Field>
                        </div>

                        <Field
                            label={t("Tags (comma separated)")}
                            hint={t(
                                "Optional keywords to group and search memories, e.g. rust, ci",
                            )}
                        >
                            <Input
                                placeholder="rust, ci, convention"
                                value={draft.tags}
                                onChange={(e) => setDraft({ ...draft, tags: e.target.value })}
                            />
                        </Field>
                    </>
                }
            />
        );
    }

    return (
        <div className={styles.flatPane} data-testid={testId}>
            {headerSlot}
            <div className={styles.flatPaneHead}>
                <div className="h-col" style={{ gap: 2 }}>
                    <strong className={styles.flatPaneTitle}>
                        {t(scope === "project" ? "Project Memory" : "Global Memory")}
                    </strong>
                    <span className={styles.muted}>
                        {scope === "project" && !selectedScope
                            ? t("Bound to project: {name}", { name: projectName ?? "" })
                            : `${filtered.length} / ${effectiveMemories.length}`}
                    </span>
                </div>
                <div className={styles.row}>
                    <Btn
                        size="xs"
                        variant={layerTab === "active" ? "primary" : "ghost"}
                        onClick={() => setLayerTab("active")}
                    >
                        {t("Active Memory")}
                    </Btn>
                    <Btn
                        size="xs"
                        variant={layerTab === "passive" ? "primary" : "ghost"}
                        onClick={() => setLayerTab("passive")}
                    >
                        {`${t("Passive Archive")} (${passiveTopics.length})`}
                    </Btn>
                    <Btn
                        size="xs"
                        icon={<RefreshIcon size={12} />}
                        disabled={isBusy}
                        onClick={() => void reloadAll()}
                    >
                        {t("Refresh")}
                    </Btn>
                    {layerTab === "active" && !selectedScope && (
                        <Btn
                            size="xs"
                            variant="primary"
                            icon={<PlusIcon size={12} />}
                            onClick={openCreate}
                        >
                            {t("Add Memory")}
                        </Btn>
                    )}
                </div>
            </div>

            {!isSession && scopes.length > 0 && (
                <div className={styles.row} style={{ marginBottom: 8 }}>
                    {layerTab === "passive" ? (
                        <SelectMenu
                            value={passiveScope}
                            options={scopes.map((s) => ({ value: s, label: formatScopeLabel(s) }))}
                            onChange={(v) => setPassiveScope(v)}
                        />
                    ) : (
                        <SelectMenu
                            value={selectedScope}
                            options={[
                                { value: "", label: t("Default Scope (Global / Project)") },
                                ...scopes.map((s) => ({ value: s, label: formatScopeLabel(s) })),
                            ]}
                            onChange={(v) => setSelectedScope(v)}
                        />
                    )}
                </div>
            )}

            {layerTab === "passive" ? (
                <PassiveArchiveList
                    topics={passiveTopics}
                    events={passiveEvents}
                    defaultScopeId={defaultPassiveScopeId}
                    loading={isBusy}
                    variant="row"
                    onDeleted={reloadAll}
                />
            ) : (
                <>
                    {effectiveMemories.length > 0 && (
                        <SearchBox
                            value={query}
                            placeholder={
                                scope === "project"
                                    ? t("Filter project memories...")
                                    : t("Search memory keys, content, tags...")
                            }
                            onChange={setQuery}
                        />
                    )}

                    {loading && effectiveMemories.length === 0 ? (
                        <div className={styles.muted}>{t("Loading...")}</div>
                    ) : filtered.length === 0 ? (
                        <EmptyState
                            title={
                                effectiveMemories.length === 0
                                    ? t(
                                          scope === "project"
                                              ? "No project-scoped memories yet."
                                              : "No global memories yet.",
                                      )
                                    : t("No saved memories match this filter.")
                            }
                            action={
                                effectiveMemories.length === 0 && !selectedScope ? (
                                    <Btn
                                        size="xs"
                                        variant="primary"
                                        icon={<PlusIcon size={12} />}
                                        onClick={openCreate}
                                    >
                                        {t("Add Memory")}
                                    </Btn>
                                ) : undefined
                            }
                        />
                    ) : (
                        <div className={styles.flatList}>
                            {filtered.map((m) => (
                                <div key={m.id} className={styles.flatRow}>
                                    <button
                                        type="button"
                                        className={styles.flatRowMain}
                                        onClick={() => openEdit(m)}
                                    >
                                        <span
                                            className={styles.row}
                                            style={{ flexWrap: "wrap", minWidth: 0 }}
                                        >
                                            <strong>{m.title}</strong>
                                            <Tag mono>{m.key}</Tag>
                                            {m.tags?.map((tg) => (
                                                <Tag key={tg}>#{tg}</Tag>
                                            ))}
                                        </span>
                                        <span className={styles.flatRowPreview}>{m.content}</span>
                                    </button>
                                    <div className={styles.row}>
                                        <Btn size="xs" variant="ghost" onClick={() => openEdit(m)}>
                                            {t("Edit")}
                                        </Btn>
                                        <ConfirmButton iconOnly onConfirm={() => deleteMemory(m)} />
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </>
            )}
        </div>
    );
}
