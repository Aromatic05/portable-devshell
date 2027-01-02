import type { JsonObject, MemoryEntry } from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
    useHarness,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../../context/HarnessContext.js";
import styles from "../../../styles/Overlays.module.css";
import { ArrowLeftIcon, PlusIcon, RefreshIcon } from "../../ui/Icons.js";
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

interface MemoryDraft {
    readonly id?: string;
    readonly key: string;
    readonly title: string;
    readonly tags: string;
    readonly content: string;
}

export function MemoryPanel({
    scope,
    projectId,
    projectName,
    memories,
    loading,
    onReload,
    onChangeMemories,
}: {
    readonly scope: "global" | "project";
    readonly projectId?: string;
    readonly projectName?: string;
    readonly memories: readonly MemoryEntry[];
    readonly loading?: boolean;
    readonly onReload: () => Promise<void> | void;
    readonly onChangeMemories: (next: readonly MemoryEntry[]) => void;
}) {
    const { client } = useHarness();
    const { t } = useI18n();
    const run = useRunAction();
    const sessionsById = useHarnessSelector((s) => s.server.sessions);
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
    const [passiveTopics, setPassiveTopics] = useState<readonly JsonObject[]>([]);
    const [passiveEvents, setPassiveEvents] = useState<readonly JsonObject[]>([]);
    const [passiveLoading, setPassiveLoading] = useState(false);

    const loadScopesAndExtra = useCallback(async () => {
        setPassiveLoading(true);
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
                setPassiveTopics(topics);
                setPassiveEvents(events);
            } else {
                setPassiveTopics([]);
                setPassiveEvents([]);
            }
        } finally {
            setPassiveLoading(false);
        }
    }, [client, selectedScope, passiveScope]);

    useEffect(() => {
        void loadScopesAndExtra();
    }, [loadScopesAndExtra]);

    const effectiveMemories = selectedScope ? scopedMemories : memories;
    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return effectiveMemories;
        return effectiveMemories.filter((m) =>
            `${m.title} ${m.key} ${m.content} ${(m.tags ?? []).join(" ")}`
                .toLowerCase()
                .includes(q),
        );
    }, [effectiveMemories, query]);

    const openCreate = () => setDraft({ key: "", title: "", tags: "", content: "" });
    const openEdit = (m: MemoryEntry) =>
        setDraft({
            id: m.id,
            key: m.key,
            title: m.title,
            tags: (m.tags ?? []).join(", "),
            content: m.content,
        });

    const save = () => {
        if (!draft || !draft.key.trim() || !draft.content.trim()) return;
        const tags = draft.tags
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean);
        void run(
            async () => {
                await client.memory.upsert({
                    ...(draft.id ? { id: draft.id } : {}),
                    scope,
                    ...(scope === "project" && projectId ? { projectId } : {}),
                    ...(selectedScope ? { memoryScopeId: selectedScope } : {}),
                    key: draft.key.trim(),
                    title: draft.title.trim() || draft.key.trim(),
                    content: draft.content.trim(),
                    ...(tags.length ? { tags } : {}),
                });
                await onReload();
                if (selectedScope) await loadScopesAndExtra();
                setDraft(null);
            },
            t(scope === "project" ? "Project memory saved" : "Memory updated"),
        );
    };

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
            <div className={styles.editorView}>
                <div className={styles.editorHeader}>
                    <Btn
                        size="xs"
                        variant="ghost"
                        icon={<ArrowLeftIcon size={13} />}
                        onClick={() => setDraft(null)}
                    >
                        {t("Back")}
                    </Btn>
                    <strong className={styles.editorTitle}>{heading}</strong>
                    <div className={styles.row}>
                        <Btn size="xs" variant="ghost" onClick={() => setDraft(null)}>
                            {t("Cancel")}
                        </Btn>
                        <Btn size="xs" variant="primary" disabled={!canSave} onClick={save}>
                            {t(scope === "project" ? "Save Project Memory" : "Save Memory")}
                        </Btn>
                    </div>
                </div>

                <p className={styles.editorBanner}>{scopeDesc}</p>

                <div className={styles.settingsGrid2}>
                    <Field
                        label={t("Key")}
                        hint={t("Unique identifier used for lookup and updates, e.g. coding-style")}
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
                    hint={t("Optional keywords to group and search memories, e.g. rust, ci")}
                >
                    <Input
                        placeholder="rust, ci, convention"
                        value={draft.tags}
                        onChange={(e) => setDraft({ ...draft, tags: e.target.value })}
                    />
                </Field>

                <Field
                    label={t("Content")}
                    hint={t(
                        "Persistent context, rules, or background facts injected for agents (supports Markdown).",
                    )}
                >
                    <Textarea
                        className={styles.longTextEditor}
                        placeholder={t("Details persisted for agents...")}
                        value={draft.content}
                        onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                    />
                </Field>

                <div className="h-between">
                    <span className={`${styles.muted} h-mono`}>
                        {t("{chars} chars · ~{tokens} tokens", {
                            chars: draft.content.length,
                            tokens: Math.ceil(draft.content.length / 4),
                        })}
                    </span>
                </div>
            </div>
        );
    }

    return (
        <div className={styles.flatPane}>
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
                        disabled={loading || passiveLoading}
                        onClick={() => {
                            void onReload();
                            void loadScopesAndExtra();
                        }}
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

            {scopes.length > 0 && (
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
                passiveLoading && passiveTopics.length === 0 ? (
                    <div className={styles.muted}>{t("Loading...")}</div>
                ) : passiveTopics.length === 0 ? (
                    <EmptyState
                        title={t("No passive archived topics yet.")}
                        description={t(
                            "Compacted conversations are archived automatically into passive topic timelines.",
                        )}
                    />
                ) : (
                    <div className={styles.flatList}>
                        {passiveTopics.map((tp) => {
                            const tid = String(tp.topicId ?? "");
                            const scopeId = String(
                                tp.memoryScopeId ?? selectedScope ?? scopes[0] ?? "",
                            );
                            const topicEvs = passiveEvents.filter(
                                (e) => String(e.topicId ?? "") === tid,
                            );
                            return (
                                <div key={tid} className={styles.flatRow}>
                                    <div
                                        className={styles.flatRowMain}
                                        style={{ cursor: "default" }}
                                    >
                                        <span className={styles.row} style={{ flexWrap: "wrap" }}>
                                            <strong>{String(tp.title ?? tid)}</strong>
                                            <Tag>{String(tp.status ?? "ongoing")}</Tag>
                                            <Tag mono>{`${topicEvs.length} events`}</Tag>
                                        </span>
                                        <span className={styles.flatRowPreview}>
                                            {String(tp.summary ?? "")}
                                        </span>
                                        {topicEvs.slice(0, 3).map((ev) => (
                                            <span
                                                key={String(ev.eventId ?? Math.random())}
                                                className={styles.muted}
                                                style={{ fontSize: 11 }}
                                            >
                                                {`· ${String(ev.eventTime ?? "").slice(0, 16)} ${String(ev.title ?? "")}: ${String(ev.summary ?? "").slice(0, 120)}`}
                                            </span>
                                        ))}
                                    </div>
                                    <ConfirmButton
                                        iconOnly
                                        onConfirm={() =>
                                            void run(async () => {
                                                await client.memory.deletePassiveTopic({
                                                    memoryScopeId: scopeId,
                                                    topicId: tid,
                                                });
                                                await loadScopesAndExtra();
                                            })
                                        }
                                    />
                                </div>
                            );
                        })}
                    </div>
                )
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
                                        <ConfirmButton
                                            iconOnly
                                            onConfirm={() =>
                                                void run(async () => {
                                                    await client.memory.delete({ memoryId: m.id });
                                                    if (selectedScope) {
                                                        await loadScopesAndExtra();
                                                    } else {
                                                        onChangeMemories(
                                                            memories.filter((x) => x.id !== m.id),
                                                        );
                                                    }
                                                })
                                            }
                                        />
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
