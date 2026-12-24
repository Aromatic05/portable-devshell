import { Input, type JsonValue } from "@portable-devshell/shared";

import type { ExplorerStreamEntry, ExplorerStreamStatus } from "../model/ViewModel.js";
import * as P from "./Primitives.js";
import { ActionBtn, Banner, Tag } from "./Primitives.js";

const LEVELS = ["all", "error", "warn", "info", "debug"] as const;

function summarizePayload(data: JsonValue): string {
    if (typeof data === "string") return data;
    if (!Input.isRecord(data)) return JSON.stringify(data);
    for (const k of ["message", "summary", "reason", "detail", "path"]) {
        if (typeof data[k] === "string" && data[k].length > 0) return data[k];
    }
    return Object.entries(data)
        .slice(0, 3)
        .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" ");
}

export interface ExplorerStreamBinding {
    readonly connected: boolean;
    readonly error?: string;
    readonly events: readonly ExplorerStreamEntry[];
    readonly gap: boolean;
    readonly hasMore?: boolean;
    readonly loadingMore?: boolean;
    readonly paused: boolean;
    readonly status?: ExplorerStreamStatus;
    clear(): void;
    loadOlder?(): void;
    reconnect?(): void;
    togglePause(): void;
}

export function StreamPanel(p: {
    onExplainAudit?(path: string, method: string): void;
    stream: ExplorerStreamBinding;
}) {
    const { stream: s } = p;
    const expanded = P.useToggleSet();
    const sf = P.useSearchFilter<ExplorerStreamEntry, (typeof LEVELS)[number]>(s.events, {
        matchesFilter: (e, lv) => lv === "all" || e.level === lv,
        matchesQuery: (e, q) =>
            `${e.type} ${e.level} ${JSON.stringify(e.data)}`.toLowerCase().includes(q),
        reverse: true,
    });
    const st: ExplorerStreamStatus = s.status ?? (s.connected ? "live" : "connecting");
    const badgeLabel = st === "live" ? (s.paused ? "paused" : "live") : st;
    const badgeTone =
        st === "live" ? (s.paused ? "warn" : "allow") : st === "error" ? "deny" : "warn";

    const renderEntry = (entry: ExplorerStreamEntry) => {
        const rowKey = `${entry.seq}:${entry.at}`;
        const auditTarget =
            Input.isRecord(entry.data) &&
            typeof entry.data.path === "string" &&
            typeof entry.data.method === "string"
                ? { method: entry.data.method, path: entry.data.path }
                : undefined;
        return (
            <P.StreamRow
                at={entry.at}
                detail={
                    <>
                        {Input.isRecord(entry.data) ? (
                            <P.KvGrid
                                items={Object.entries(entry.data).map(([k, v]) => [
                                    k,
                                    <span className="explorer-mono">
                                        {typeof v === "string" ? v : JSON.stringify(v)}
                                    </span>,
                                ])}
                            />
                        ) : (
                            <pre className="explorer-invoke-output compact">
                                {JSON.stringify(entry.data, null, 2)}
                            </pre>
                        )}
                        <div className="explorer-action-row">
                            <P.CopyButton
                                copiedLabel="Copied JSON"
                                label="Copy JSON"
                                value={JSON.stringify(entry.data, null, 2)}
                            />
                            {auditTarget && p.onExplainAudit && (
                                <ActionBtn
                                    label="Explain in Access →"
                                    onClick={() =>
                                        p.onExplainAudit?.(auditTarget.path, auditTarget.method)
                                    }
                                />
                            )}
                        </div>
                    </>
                }
                isOpen={expanded.has(rowKey)}
                key={rowKey}
                onToggle={() => expanded.toggle(rowKey)}
                rowClass={entry.level}
                seq={entry.seq}
                summary={
                    <>
                        <Tag
                            tone={
                                entry.level === "error"
                                    ? "deny"
                                    : entry.level === "warn"
                                      ? "warn"
                                      : "neutral"
                            }
                        >
                            {entry.level}
                        </Tag>
                        <strong className="explorer-mono">{entry.type}</strong>
                        <span className="explorer-stream-preview">
                            {summarizePayload(entry.data)}
                        </span>
                    </>
                }
            />
        );
    };

    return (
        <div className="explorer-stream">
            <div className="explorer-stream-bar">
                <Tag tone={badgeTone}>{badgeLabel}</Tag>
                {s.reconnect && (st === "disconnected" || st === "error") && (
                    <ActionBtn label="Reconnect" onClick={s.reconnect} />
                )}
                <P.ChipGroup active={sf.filter} items={LEVELS} onChange={sf.setFilter} />
                <P.CompactInput
                    ariaLabel="Filter stream events"
                    className="explorer-stream-search"
                    onChange={sf.setQuery}
                    placeholder="Filter events…"
                    type="search"
                    value={sf.query}
                />
                <div className="explorer-stream-actions">
                    <ActionBtn
                        label={s.paused ? "Resume" : "Pause"}
                        onClick={s.togglePause}
                        variant="tonal"
                    />
                    <ActionBtn label="Clear" onClick={s.clear} variant="tonal" />
                </div>
            </div>
            {s.error && <Banner tone="deny">Stream error: {s.error}</Banner>}
            {s.gap && (
                <Banner tone="warn">
                    Stream gap detected — older events were dropped by the server buffer.
                </Banner>
            )}
            <P.PaginatedTable
                {...sf.pager(25, "No events captured yet.")}
                extraActions={
                    s.hasMore && s.loadOlder ? (
                        <ActionBtn
                            busy={s.loadingMore}
                            busyLabel="Loading…"
                            label="Load older"
                            onClick={s.loadOlder}
                        />
                    ) : undefined
                }
                items={sf.filtered}
                renderTable={(visible) => (
                    <div className="explorer-stream-list">{visible.map(renderEntry)}</div>
                )}
            />
        </div>
    );
}
