import type { MemoryEntry } from "@portable-devshell/harness-contracts";
import { useMemo, useState } from "react";

import { useHarness, useI18n, useRunAction } from "../../../context/HarnessContext.js";
import styles from "../../../styles/Overlays.module.css";
import { ArrowLeftIcon, PlusIcon, RefreshIcon } from "../../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    EmptyState,
    Field,
    Input,
    SearchBox,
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

    const [query, setQuery] = useState("");
    const [draft, setDraft] = useState<MemoryDraft | null>(null);

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return memories;
        return memories.filter((m) =>
            `${m.title} ${m.key} ${m.content} ${(m.tags ?? []).join(" ")}`
                .toLowerCase()
                .includes(q),
        );
    }, [memories, query]);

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
                    key: draft.key.trim(),
                    title: draft.title.trim() || draft.key.trim(),
                    content: draft.content.trim(),
                    ...(tags.length ? { tags } : {}),
                });
                await onReload();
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
                        {scope === "project"
                            ? t("Bound to project: {name}", { name: projectName ?? "" })
                            : `${filtered.length} / ${memories.length}`}
                    </span>
                </div>
                <div className={styles.row}>
                    <Btn
                        size="xs"
                        icon={<RefreshIcon size={12} />}
                        disabled={loading}
                        onClick={() => void onReload()}
                    >
                        {t("Refresh")}
                    </Btn>
                    <Btn
                        size="xs"
                        variant="primary"
                        icon={<PlusIcon size={12} />}
                        onClick={openCreate}
                    >
                        {t("Add Memory")}
                    </Btn>
                </div>
            </div>

            {memories.length > 0 && (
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

            {loading && memories.length === 0 ? (
                <div className={styles.muted}>{t("Loading...")}</div>
            ) : filtered.length === 0 ? (
                <EmptyState
                    title={
                        memories.length === 0
                            ? t(
                                  scope === "project"
                                      ? "No project-scoped memories yet."
                                      : "No global memories yet.",
                              )
                            : t("No saved memories match this filter.")
                    }
                    action={
                        memories.length === 0 ? (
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
                                            onChangeMemories(memories.filter((x) => x.id !== m.id));
                                        })
                                    }
                                />
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
