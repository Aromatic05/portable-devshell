import type { JsonObject, MemoryEntry } from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useHarness, useI18n, useRunAction } from "../../context/HarnessContext.js";
import shell from "../../styles/Shell.module.css";
import { PlusIcon, RefreshIcon, TrashIcon } from "../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    Field,
    Input,
    SearchBox,
    Switch,
    Tag,
    Textarea,
} from "../ui/Primitives.js";

interface Draft {
    readonly id?: string;
    readonly key: string;
    readonly title: string;
    readonly tags: string;
    readonly content: string;
}

export function SessionMemoryPanel({
    sessionId,
    memoryScopeId,
    projectName,
    allowProjectMemory,
    onToggleAllowProjectMemory,
}: {
    readonly sessionId: string;
    readonly memoryScopeId?: string;
    readonly projectName?: string;
    readonly allowProjectMemory: boolean;
    readonly onToggleAllowProjectMemory?: (next: boolean) => void;
}) {
    const { client } = useHarness();
    const { t } = useI18n();
    const run = useRunAction();

    const effectiveScopeId = memoryScopeId?.trim() || `session:${sessionId}`;
    const [layerTab, setLayerTab] = useState<"active" | "passive">("active");
    const [query, setQuery] = useState("");
    const [loading, setLoading] = useState(false);
    const [memories, setMemories] = useState<readonly MemoryEntry[]>([]);
    const [topics, setTopics] = useState<readonly JsonObject[]>([]);
    const [events, setEvents] = useState<readonly JsonObject[]>([]);
    const [draft, setDraft] = useState<Draft | null>(null);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const [mList, tList, eList] = await Promise.all([
                client.memory.list({ memoryScopeId: effectiveScopeId, limit: 150 }).catch(() => []),
                client.memory
                    .listPassiveTopics({ memoryScopeId: effectiveScopeId, limit: 60 })
                    .catch(() => []),
                client.memory
                    .listPassiveEvents({ memoryScopeId: effectiveScopeId, limit: 60 })
                    .catch(() => []),
            ]);
            setMemories(mList);
            setTopics(tList);
            setEvents(eList);
        } finally {
            setLoading(false);
        }
    }, [client, effectiveScopeId]);

    useEffect(() => {
        void load();
    }, [load]);

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return memories;
        return memories.filter((m) =>
            `${m.title} ${m.key} ${m.content} ${(m.tags ?? []).join(" ")}`
                .toLowerCase()
                .includes(q),
        );
    }, [memories, query]);

    const save = () => {
        if (!draft || !draft.key.trim() || !draft.content.trim()) return;
        const tags = draft.tags
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean);
        void run(async () => {
            await client.memory.upsert({
                ...(draft.id ? { id: draft.id } : {}),
                scope: "session",
                sessionId,
                memoryScopeId: effectiveScopeId,
                key: draft.key.trim(),
                title: draft.title.trim() || draft.key.trim(),
                content: draft.content.trim(),
                ...(tags.length ? { tags } : {}),
            });
            setDraft(null);
            await load();
        }, t("Session memory saved"));
    };

    return (
        <div className={shell.botsDetailSection} data-testid="session-memory-panel">
            <div className={shell.botsBanner}>
                {t(
                    "Memories here belong exclusively to this bot session (not tied to any project). Both active notes and compacted passive timelines stay isolated to this session.",
                )}
            </div>

            {projectName && onToggleAllowProjectMemory && (
                <div className={shell.botsInlineRow}>
                    <Switch
                        checked={allowProjectMemory}
                        label={t("Also read linked project memories ({name})", {
                            name: projectName,
                        })}
                        onChange={onToggleAllowProjectMemory}
                    />
                </div>
            )}

            <div className={shell.botsBindingTop}>
                <div className={shell.botsInlineRow}>
                    <Btn
                        size="xs"
                        variant={layerTab === "active" ? "primary" : "ghost"}
                        onClick={() => setLayerTab("active")}
                    >
                        {`${t("Active Memory")} (${memories.length})`}
                    </Btn>
                    <Btn
                        size="xs"
                        variant={layerTab === "passive" ? "primary" : "ghost"}
                        onClick={() => setLayerTab("passive")}
                    >
                        {`${t("Passive Archive")} (${topics.length})`}
                    </Btn>
                </div>
                <div className={shell.botsInlineRow}>
                    <Btn
                        size="xs"
                        variant="ghost"
                        icon={<RefreshIcon size={12} />}
                        disabled={loading}
                        onClick={() => void load()}
                    >
                        {t("Refresh")}
                    </Btn>
                    {layerTab === "active" && (
                        <Btn
                            size="xs"
                            variant="primary"
                            icon={<PlusIcon size={12} />}
                            onClick={() => setDraft({ key: "", title: "", tags: "", content: "" })}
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
                            placeholder={t("Persistent facts remembered for this bot session...")}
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
                                            <span className={shell.botsFlatTitle}>{m.title}</span>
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
                                            onClick={() =>
                                                setDraft({
                                                    id: m.id,
                                                    key: m.key,
                                                    title: m.title,
                                                    tags: (m.tags ?? []).join(", "),
                                                    content: m.content,
                                                })
                                            }
                                        >
                                            {t("Edit")}
                                        </Btn>
                                        <ConfirmButton
                                            size="xs"
                                            variant="ghost"
                                            icon={<TrashIcon size={12} />}
                                            label={t("Delete")}
                                            onConfirm={() => {
                                                void run(async () => {
                                                    await client.memory.delete({ memoryId: m.id });
                                                    await load();
                                                });
                                            }}
                                        />
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </>
            ) : topics.length === 0 ? (
                <span className={shell.botsFlatMeta}>
                    {t(
                        "Compacted conversations are archived automatically into passive topic timelines.",
                    )}
                </span>
            ) : (
                <div className={shell.botsFlatList}>
                    {topics.map((tp) => {
                        const tid = String(tp.topicId ?? "");
                        const relEvents = events.filter((e) => String(e.topicId ?? "") === tid);
                        return (
                            <div key={tid} className={shell.botsBindingCard}>
                                <div className={shell.botsBindingTop}>
                                    <div className={shell.botsFlatTitleRow}>
                                        <span className={shell.botsFlatTitle}>
                                            {String(tp.title ?? tid)}
                                        </span>
                                        <Tag>{String(tp.status ?? "ongoing")}</Tag>
                                        <Tag>{`${Number(tp.eventCount ?? relEvents.length)} events`}</Tag>
                                    </div>
                                    <ConfirmButton
                                        size="xs"
                                        variant="ghost"
                                        icon={<TrashIcon size={12} />}
                                        label={t("Delete")}
                                        onConfirm={() => {
                                            void run(async () => {
                                                await client.memory.deletePassiveTopic({
                                                    memoryScopeId: effectiveScopeId,
                                                    topicId: tid,
                                                });
                                                await load();
                                            });
                                        }}
                                    />
                                </div>
                                {typeof tp.summary === "string" && tp.summary.trim() && (
                                    <span className={shell.botsFlatMeta}>{tp.summary}</span>
                                )}
                                {relEvents.slice(0, 6).map((ev) => (
                                    <span
                                        key={String(ev.eventId ?? Math.random())}
                                        className={shell.botsFlatMeta}
                                    >
                                        {`• ${String(ev.occurredAt ?? "").slice(0, 16)} ${String(ev.summary ?? "")}`}
                                    </span>
                                ))}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}
