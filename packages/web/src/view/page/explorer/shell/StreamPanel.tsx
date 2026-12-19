import { useState } from "react";
import { Input, type JsonValue } from "@portable-devshell/shared";

import type { ExplorerStreamEntry } from "../model/ViewModel.js";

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
    events,
    gap,
    hasMore = false,
    loadingMore = false,
    onClear,
    onExplainAudit,
    onLoadOlder,
    onTogglePause,
    paused,
}: {
    connected: boolean;
    events: readonly ExplorerStreamEntry[];
    gap: boolean;
    hasMore?: boolean;
    loadingMore?: boolean;
    onClear(): void;
    onExplainAudit?(path: string, method: string): void;
    onLoadOlder?(): void;
    onTogglePause(): void;
    paused: boolean;
}) {
    const [level, setLevel] = useState<(typeof LEVELS)[number]>("all");
    const [query, setQuery] = useState("");
    const [page, setPage] = useState(0);
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
    const q = query.trim().toLowerCase();
    const filtered = events.filter((e) => {
        if (level !== "all" && e.level !== level) return false;
        if (!q) return true;
        return `${e.type} ${e.level} ${JSON.stringify(e.data)}`.toLowerCase().includes(q);
    });
    const ordered = [...filtered].reverse();
    const totalPages = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE));
    const safePage = Math.min(page, totalPages - 1);
    const visible = ordered.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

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
                <span className={`explorer-tag ${connected ? "allow" : "warn"}`}>
                    {connected ? (paused ? "paused" : "live") : "connecting"}
                </span>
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
                    placeholder="Filter logs…"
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
            {gap ? (
                <div className="explorer-banner warn" role="status">
                    Stream gap detected — older events were dropped by the server buffer.
                </div>
            ) : null}
            {ordered.length === 0 ? (
                <p className="explorer-empty-hint">No events captured yet.</p>
            ) : (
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
                                    <span className="explorer-mono explorer-muted">{entry.at}</span>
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
                                                        <span className="explorer-muted">{k}</span>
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
                                        {auditTarget && onExplainAudit ? (
                                            <div className="explorer-stream-detail-actions">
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
                                            </div>
                                        ) : null}
                                    </div>
                                ) : null}
                            </div>
                        );
                    })}
                </div>
            )}
            {ordered.length > PAGE_SIZE || hasMore ? (
                <div className="explorer-pager">
                    <span className="explorer-muted">
                        Showing {ordered.length === 0 ? 0 : safePage * PAGE_SIZE + 1}–
                        {Math.min((safePage + 1) * PAGE_SIZE, ordered.length)} of {ordered.length}
                    </span>
                    <div className="explorer-inline-form">
                        {totalPages > 1 ? (
                            <>
                                <button
                                    className="explorer-tonal-btn sm"
                                    disabled={safePage === 0}
                                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                                    type="button"
                                >
                                    Prev
                                </button>
                                <span className="explorer-muted explorer-mono">
                                    {safePage + 1} / {totalPages}
                                </span>
                                <button
                                    className="explorer-tonal-btn sm"
                                    disabled={safePage >= totalPages - 1}
                                    onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                                    type="button"
                                >
                                    Next
                                </button>
                            </>
                        ) : null}
                        {hasMore && onLoadOlder ? (
                            <button
                                className="explorer-tonal-btn sm"
                                disabled={loadingMore}
                                onClick={onLoadOlder}
                                type="button"
                            >
                                {loadingMore ? "Loading…" : "Load older"}
                            </button>
                        ) : null}
                    </div>
                </div>
            ) : null}
        </div>
    );
}
