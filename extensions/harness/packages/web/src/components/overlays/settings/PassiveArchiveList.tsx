import type { JsonObject, MemoryEntry } from "@portable-devshell/harness-contracts";

import { useHarnessClient, useI18n, useRunAction } from "../../../context/HarnessContext.js";
import overlays from "../../../styles/Overlays.module.css";
import shell from "../../../styles/Shell.module.css";
import { TrashIcon } from "../../ui/Icons.js";
import { ConfirmButton, EmptyState, Tag } from "../../ui/Primitives.js";

export function filterMemories(
    memories: readonly MemoryEntry[],
    query: string,
): readonly MemoryEntry[] {
    const q = query.trim().toLowerCase();
    if (!q) return memories;
    return memories.filter((m) =>
        `${m.title} ${m.key} ${m.content} ${(m.tags ?? []).join(" ")}`.toLowerCase().includes(q),
    );
}

export const parseTagList = (raw: string): string[] =>
    raw
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);

function formatEventTime(ev: JsonObject): string {
    const raw = ev.eventTime ?? ev.occurredAt ?? "";
    return typeof raw === "string" ? raw.slice(0, 16) : "";
}

function stableEventKey(topicId: string, ev: JsonObject, index: number): string {
    if (typeof ev.eventId === "string" && ev.eventId) return ev.eventId;
    if (typeof ev.eventId === "number") return String(ev.eventId);
    return `${topicId}:${index}:${formatEventTime(ev)}:${String(ev.title ?? "")}`;
}

export function PassiveArchiveList({
    topics,
    events,
    defaultScopeId,
    loading = false,
    variant = "row",
    onDeleted,
}: {
    readonly topics: readonly JsonObject[];
    readonly events: readonly JsonObject[];
    readonly defaultScopeId: string;
    readonly loading?: boolean;
    readonly variant?: "card" | "row";
    readonly onDeleted: () => Promise<void> | void;
}) {
    const { client } = useHarnessClient();
    const { t } = useI18n();
    const run = useRunAction();

    if (loading && topics.length === 0)
        return <div className={overlays.muted}>{t("Loading...")}</div>;
    if (topics.length === 0) {
        const desc = t(
            "Compacted conversations are archived automatically into passive topic timelines.",
        );
        return variant === "card" ? (
            <span className={shell.botsFlatMeta}>{desc}</span>
        ) : (
            <EmptyState title={t("No passive archived topics yet.")} description={desc} />
        );
    }

    const isCard = variant === "card";
    const maxEvents = isCard ? 6 : 3;

    const handleDelete = (tp: JsonObject, tid: string) => {
        const scopeId =
            typeof tp.memoryScopeId === "string" && tp.memoryScopeId.trim()
                ? tp.memoryScopeId
                : defaultScopeId;
        void run(async () => {
            await client.memory.deletePassiveTopic({ memoryScopeId: scopeId, topicId: tid });
            await onDeleted();
        });
    };

    return (
        <div className={isCard ? shell.botsFlatList : overlays.flatList}>
            {topics.map((tp, idx) => {
                const tid = String(tp.topicId ?? `topic-${idx}`);
                const relEvents = events.filter((e) => String(e.topicId ?? "") === tid);
                const eventCount =
                    typeof tp.eventCount === "number" ? tp.eventCount : relEvents.length;
                const summary = typeof tp.summary === "string" ? tp.summary.trim() : "";
                const eventNodes = relEvents.slice(0, maxEvents).map((ev, eIdx) => {
                    const time = formatEventTime(ev);
                    const title = typeof ev.title === "string" ? ev.title.trim() : "";
                    const evText = String(ev.summary ?? "");
                    return (
                        <span
                            key={stableEventKey(tid, ev, eIdx)}
                            className={isCard ? shell.botsFlatMeta : overlays.muted}
                            style={isCard ? undefined : { fontSize: 11 }}
                        >
                            {`${isCard ? "•" : "·"} ${time}${title ? ` ${title}:` : ""} ${isCard ? evText : evText.slice(0, 120)}`}
                        </span>
                    );
                });
                const confirmBtn = isCard ? (
                    <ConfirmButton
                        size="xs"
                        variant="ghost"
                        icon={<TrashIcon size={12} />}
                        label={t("Delete")}
                        onConfirm={() => handleDelete(tp, tid)}
                    />
                ) : (
                    <ConfirmButton iconOnly onConfirm={() => handleDelete(tp, tid)} />
                );
                const header = (
                    <span
                        className={isCard ? shell.botsFlatTitleRow : overlays.row}
                        style={isCard ? undefined : { flexWrap: "wrap" }}
                    >
                        {isCard ? (
                            <span className={shell.botsFlatTitle}>{String(tp.title ?? tid)}</span>
                        ) : (
                            <strong>{String(tp.title ?? tid)}</strong>
                        )}
                        <Tag>{String(tp.status ?? "ongoing")}</Tag>
                        <Tag mono={!isCard}>{`${eventCount} events`}</Tag>
                    </span>
                );
                return isCard ? (
                    <div key={tid} className={shell.botsBindingCard}>
                        <div className={shell.botsBindingTop}>
                            {header}
                            {confirmBtn}
                        </div>
                        {summary && <span className={shell.botsFlatMeta}>{summary}</span>}
                        {eventNodes}
                    </div>
                ) : (
                    <div key={tid} className={overlays.flatRow}>
                        <div className={overlays.flatRowMain} style={{ cursor: "default" }}>
                            {header}
                            {summary && <span className={overlays.flatRowPreview}>{summary}</span>}
                            {eventNodes}
                        </div>
                        {confirmBtn}
                    </div>
                );
            })}
        </div>
    );
}
