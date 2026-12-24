import { useState } from "react";
import { Input, type JsonValue } from "@portable-devshell/shared";

import type { ExplorerStreamEntry, ExplorerStreamStatus } from "../model/ViewModel.js";
import { CopyButton, formatLocalTime, PaginatedTable } from "./Primitives.js";

const LEVELS = ["all", "error", "warn", "info", "debug"] as const;
const PAGE_SIZE = 25;

function summarizePayload(data: JsonValue): string {
    if (typeof data === "string") return data;
    if (!Input.isRecord(data)) return JSON.stringify(data);
    for (const key of ["message", "summary", "reason", "detail", "path"]) {
        if (typeof data[key] === "string" && data[key].length > 0) return data[key];
    }
    return Object.entries(data)
        .slice(0, 3)
        .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" ");
}

export function StreamPanel({
    connected,
    error,
    events,
    gap,
    hasMore = false,
    loadingMore = false,
    onClear,
    onExplainAudit,
    onLoadOlder,
    onReconnect,
    onTogglePause,
    paused,
    status,
}: {
    connected: boolean;
    error?: string;
    events: readonly ExplorerStreamEntry[];
    gap: boolean;
    hasMore?: boolean;
    loadingMore?: boolean;
    onClear(): void;
    onExplainAudit?(path: string, method: string): void;
    onLoadOlder?(): void;
    onReconnect?(): void;
    onTogglePause(): void;
    paused: boolean;
    status?: ExplorerStreamStatus;
}) {
    const [level, setLevel] = useState<(typeof LEVELS)[number]>("all");
    const [query, setQuery] = useState("");
    const [page, setPage] = useState(0);
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
    const effectiveStatus: ExplorerStreamStatus = status ?? (connected ? "live" : "connecting");
    const badgeLabel =
        effectiveStatus === "live"
            ? paused
                ? "paused"
                : "live"
            : effectiveStatus === "error"
              ? "error"
              : effectiveStatus === "disconnected"
                ? "disconnected"
                : "connecting";
    const badgeTone =
        effectiveStatus === "live"
            ? paused
                ? "warn"
                : "allow"
            : effectiveStatus === "error"
              ? "deny"
              : "warn";
    const showReconnect =
        onReconnect !== undefined &&
        (effectiveStatus === "disconnected" || effectiveStatus === "error");
    const q = query.trim().toLowerCase();
    const ordered = events
        .filter((e) => {
            if (level !== "all" && e.level !== level) return false;
            if (!q) return true;
            return `${e.type} ${e.level} ${JSON.stringify(e.data)}`.toLowerCase().includes(q);
        })
        .reverse();

    const toggleRow = (key: string) => {
        setExpanded((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    };

    return (
        <div className="explorer-stream">
            <div className="explorer-stream-bar">
                <span className={`explorer-tag ${badgeTone}`}>{badgeLabel}</span>
                {showReconnect ? (
                    <button className="explorer-tonal-btn sm" onClick={onReconnect} type="button">
                        Reconnect
                    </button>
                ) : null}
                <div className="explorer-chips">
                    {LEVELS.map((lv) => (
                        <button
                            className={`explorer-toggle-chip${level === lv ? " active" : ""}`}
                            key={lv}
                            onClick={() => {
                                setLevel(lv);
                                setPage(0);
                            }}
                            type="button"
                        >
                            {lv}
                        </button>
                    ))}
                </div>
                <input
                    aria-label="Filter stream events"
                    className="explorer-compact-input explorer-stream-search"
                    onChange={(e) => {
                        setQuery(e.target.value);
                        setPage(0);
                    }}
                    placeholder="Filter events…"
                    type="search"
                    value={query}
                />
                <div className="explorer-stream-actions">
                    <button className="explorer-tonal-btn" onClick={onTogglePause} type="button">
                        {paused ? "Resume" : "Pause"}
                    </button>
                    <button className="explorer-tonal-btn" onClick={onClear} type="button">
                        Clear
                    </button>
                </div>
            </div>
            {error ? (
                <div className="explorer-banner deny" role="alert">
                    Stream error: {error}
                </div>
            ) : null}
            {gap ? (
                <div className="explorer-banner warn" role="status">
                    Stream gap detected — older events were dropped by the server buffer.
                </div>
            ) : null}
            <PaginatedTable
                emptyMessage="No events captured yet."
                extraActions={
                    hasMore && onLoadOlder ? (
                        <button
                            className="explorer-tonal-btn sm"
                            disabled={loadingMore}
                            onClick={onLoadOlder}
                            type="button"
                        >
                            {loadingMore ? "Loading…" : "Load older"}
                        </button>
                    ) : undefined
                }
                items={ordered}
                onPageChange={setPage}
                page={page}
                pageSize={PAGE_SIZE}
                renderTable={(visible) => (
                    <div className="explorer-stream-list">
                        {visible.map((entry) => {
                            const rowKey = `${entry.seq}:${entry.at}`;
                            const isOpen = expanded.has(rowKey);
                            const auditTarget =
                                Input.isRecord(entry.data) &&
                                typeof entry.data.path === "string" &&
                                typeof entry.data.method === "string"
                                    ? { method: entry.data.method, path: entry.data.path }
                                    : undefined;
                            return (
                                <div className={`explorer-stream-row ${entry.level}`} key={rowKey}>
                                    <button
                                        aria-expanded={isOpen}
                                        className="explorer-stream-summary"
                                        onClick={() => toggleRow(rowKey)}
                                        type="button"
                                    >
                                        <span className="explorer-muted">{isOpen ? "▾" : "▸"}</span>
                                        {(() => {
                                            const ts = formatLocalTime(entry.at, true);
                                            return (
                                                <time
                                                    className="explorer-mono explorer-muted"
                                                    dateTime={ts.full}
                                                    title={ts.full ?? entry.at}
                                                >
                                                    {ts.short}
                                                </time>
                                            );
                                        })()}
                                        <span
                                            className={`explorer-tag ${entry.level === "error" ? "deny" : entry.level === "warn" ? "warn" : "neutral"}`}
                                        >
                                            {entry.level}
                                        </span>
                                        <strong className="explorer-mono">{entry.type}</strong>
                                        <span className="explorer-stream-preview">
                                            {summarizePayload(entry.data)}
                                        </span>
                                        <span className="explorer-mono explorer-muted">
                                            #{entry.seq}
                                        </span>
                                    </button>
                                    {isOpen ? (
                                        <div className="explorer-stream-detail">
                                            {Input.isRecord(entry.data) ? (
                                                <div className="explorer-kv-grid">
                                                    {Object.entries(entry.data).map(([k, v]) => (
                                                        <div className="explorer-kv-item" key={k}>
                                                            <span className="explorer-muted">
                                                                {k}
                                                            </span>
                                                            <span className="explorer-mono">
                                                                {typeof v === "string"
                                                                    ? v
                                                                    : JSON.stringify(v)}
                                                            </span>
                                                        </div>
                                                    ))}
                                                </div>
                                            ) : (
                                                <pre className="explorer-invoke-output compact">
                                                    {JSON.stringify(entry.data, null, 2)}
                                                </pre>
                                            )}
                                            <div className="explorer-action-row">
                                                <CopyButton
                                                    className="explorer-tonal-btn sm"
                                                    copiedLabel="Copied JSON"
                                                    label="Copy JSON"
                                                    value={JSON.stringify(entry.data, null, 2)}
                                                />
                                                {auditTarget && onExplainAudit ? (
                                                    <button
                                                        className="explorer-tonal-btn sm"
                                                        onClick={() =>
                                                            onExplainAudit(
                                                                auditTarget.path,
                                                                auditTarget.method,
                                                            )
                                                        }
                                                        type="button"
                                                    >
                                                        Explain in Access →
                                                    </button>
                                                ) : null}
                                            </div>
                                        </div>
                                    ) : null}
                                </div>
                            );
                        })}
                    </div>
                )}
            />
        </div>
    );
}
