import {
    useCallback,
    useEffect,
    useRef,
    useState,
    type CSSProperties,
    type DependencyList,
    type KeyboardEvent,
    type ReactNode,
} from "react";
import { Errors, Input, type JsonValue } from "@portable-devshell/shared";

import { copyToClipboard } from "../../../../app/Clipboard.js";

export function asRecord(v: unknown): Record<string, JsonValue> | undefined {
    return Input.isRecord(v) ? (v as Record<string, JsonValue>) : undefined;
}

export function asRecords(v: unknown): Record<string, JsonValue>[] {
    return Array.isArray(v)
        ? v.filter((item): item is Record<string, JsonValue> => Input.isRecord(item))
        : [];
}

export function asStrings(v: unknown): string[] {
    return Array.isArray(v) ? v.filter((item): item is string => typeof item === "string") : [];
}

export function extractRecords(
    raw: JsonValue | undefined,
    key: string,
): Record<string, JsonValue>[] {
    return asRecords(Input.isRecord(raw) ? raw[key] : raw);
}

export function str(v: unknown, fallback = "—"): string {
    if (typeof v === "string" && v.length > 0) return v;
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    return fallback;
}

export function nonEmptyStr(...values: unknown[]): string | undefined {
    for (const v of values) {
        if (typeof v === "string" && v.trim().length > 0) return v.trim();
    }
    return undefined;
}

export function formatMb(bytes: unknown): string {
    return typeof bytes === "number" && Number.isFinite(bytes)
        ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
        : "—";
}

export function formatLocalTime(
    value: unknown,
    includeMs = false,
): { readonly full?: string; readonly short: string } {
    if (typeof value !== "string" && typeof value !== "number") return { short: "—" };
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return { short: String(value) };
    const pad = (n: number, len = 2) => String(n).padStart(len, "0");
    const now = new Date();
    const sameDay =
        date.getFullYear() === now.getFullYear() &&
        date.getMonth() === now.getMonth() &&
        date.getDate() === now.getDate();
    const hms = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${
        includeMs ? `.${pad(date.getMilliseconds(), 3)}` : ""
    }`;
    const short = sameDay ? hms : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hms}`;
    return { full: date.toISOString(), short };
}

export function encodeUtf8Base64(text: string): string {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

export function statusTagClass(status: string): "allow" | "deny" | "neutral" | "warn" {
    const s = status.toLowerCase();
    if (
        s === "ready" ||
        s === "active" ||
        s === "healthy" ||
        s === "running" ||
        s === "connected" ||
        s === "online" ||
        s === "enabled" ||
        s === "completed" ||
        s === "succeeded" ||
        s === "ok"
    ) {
        return "allow";
    }
    if (
        s === "error" ||
        s === "failed" ||
        s === "degraded" ||
        s === "denied" ||
        s === "rejected" ||
        s === "blocked" ||
        s === "cancelled"
    ) {
        return "deny";
    }
    if (s === "starting" || s === "disabled" || s === "pending") return "warn";
    return "neutral";
}

export function StatusTag({ label, status }: { label?: string; status: string }) {
    return <span className={`explorer-tag ${statusTagClass(status)}`}>{label ?? status}</span>;
}

export function ChevronIcon({
    className = "",
    open = false,
}: {
    className?: string;
    open?: boolean;
}) {
    return (
        <svg
            aria-hidden="true"
            className={`explorer-chevron-svg${open ? " open" : ""}${className ? ` ${className}` : ""}`}
            viewBox="0 0 16 16"
        >
            <path
                d="M6 3.5 10.5 8 6 12.5"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.6"
            />
        </svg>
    );
}

export function CopyButton({
    className = "explorer-tonal-btn sm",
    copiedLabel = "Copied",
    disabled,
    label = "Copy",
    onError,
    resolveValue,
    title,
    value,
}: {
    className?: string;
    copiedLabel?: string;
    disabled?: boolean;
    label?: string;
    onError?(message: string): void;
    resolveValue?: () => Promise<string>;
    title?: string;
    value?: string;
}) {
    const [copied, setCopied] = useState(false);
    const [busy, setBusy] = useState(false);
    const timerRef = useRef<number | undefined>(undefined);

    useEffect(() => () => window.clearTimeout(timerRef.current), []);

    const handleClick = async () => {
        setBusy(true);
        try {
            const text = resolveValue ? await resolveValue() : (value ?? "");
            if (!text) return;
            const ok = await copyToClipboard(text);
            if (!ok) return;
            setCopied(true);
            window.clearTimeout(timerRef.current);
            timerRef.current = window.setTimeout(() => setCopied(false), 1800);
        } catch (err) {
            onError?.(Errors.message(err));
        } finally {
            setBusy(false);
        }
    };

    return (
        <button
            className={className}
            disabled={disabled || busy}
            onClick={() => void handleClick()}
            title={title}
            type="button"
        >
            {busy ? "…" : copied ? copiedLabel : label}
        </button>
    );
}

export function InlineConfirmButton({
    armedContent,
    busyLabel,
    className = "explorer-tonal-btn sm danger",
    confirmLabel,
    disabled,
    isBusy,
    label,
    onConfirm,
}: {
    armedContent?: ReactNode;
    busyLabel?: string;
    className?: string;
    confirmLabel?: string;
    disabled?: boolean;
    isBusy?: boolean;
    label: string;
    onConfirm(): void;
}) {
    const [armed, setArmed] = useState(false);

    useEffect(() => {
        if (!armed || armedContent !== undefined) return;
        const timer = window.setTimeout(() => setArmed(false), 5000);
        return () => window.clearTimeout(timer);
    }, [armed, armedContent]);

    if (isBusy) {
        return (
            <button className={className} disabled type="button">
                {busyLabel ?? `${label}…`}
            </button>
        );
    }

    if (armed) {
        return (
            <span className="explorer-confirm-inline">
                {armedContent}
                <button
                    className="explorer-tonal-btn sm danger-solid"
                    disabled={disabled}
                    onClick={() => {
                        setArmed(false);
                        onConfirm();
                    }}
                    type="button"
                >
                    {confirmLabel ?? `Confirm ${label}`}
                </button>
                <button
                    className="explorer-tonal-btn sm"
                    onClick={() => setArmed(false)}
                    type="button"
                >
                    Cancel
                </button>
            </span>
        );
    }

    return (
        <button
            className={className}
            disabled={disabled}
            onClick={() => setArmed(true)}
            type="button"
        >
            {label}
        </button>
    );
}

export interface SummaryMetric {
    readonly label: string;
    readonly mono?: boolean;
    readonly sub?: ReactNode;
    readonly value: ReactNode;
}

export function SummaryStrip({ items }: { items: readonly SummaryMetric[] }) {
    return (
        <div className="explorer-summary-strip">
            {items.map((item) => (
                <div className="explorer-metric" key={item.label}>
                    <span className="explorer-metric-label">{item.label}</span>
                    <strong className={`explorer-metric-value${item.mono ? " explorer-mono" : ""}`}>
                        {item.value}
                    </strong>
                    {item.sub ? <span className="explorer-muted">{item.sub}</span> : null}
                </div>
            ))}
        </div>
    );
}

export function FilterBar<F extends string = string>({
    activeFilter,
    ariaLabel,
    filters,
    onFilterChange,
    onQueryChange,
    placeholder,
    query,
}: {
    activeFilter?: F;
    ariaLabel: string;
    filters?: readonly (readonly [NoInfer<F>, string])[];
    onFilterChange?(next: F): void;
    onQueryChange(next: string): void;
    placeholder: string;
    query: string;
}) {
    return (
        <div className="explorer-filter-bar">
            <input
                aria-label={ariaLabel}
                className="explorer-compact-input explorer-filter-input"
                onChange={(e) => onQueryChange(e.target.value)}
                placeholder={placeholder}
                type="search"
                value={query}
            />
            {filters && onFilterChange ? (
                <div className="explorer-filter-pills">
                    {filters.map(([key, label]) => (
                        <button
                            className={`explorer-tonal-btn sm${activeFilter === key ? " active" : ""}`}
                            key={key}
                            onClick={() => onFilterChange(key)}
                            type="button"
                        >
                            {label}
                        </button>
                    ))}
                </div>
            ) : null}
        </div>
    );
}

export function PaginatedTable<T>({
    emptyMessage = "No matching items.",
    extraActions,
    items,
    onPageChange,
    page,
    pageSize,
    renderTable,
}: {
    emptyMessage?: string;
    extraActions?: ReactNode;
    items: readonly T[];
    onPageChange(page: number): void;
    page: number;
    pageSize: number;
    renderTable(rows: readonly T[]): ReactNode;
}) {
    const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
    const safePage = Math.min(page, totalPages - 1);
    const rows = items.slice(safePage * pageSize, (safePage + 1) * pageSize);
    return (
        <>
            {rows.length === 0 ? (
                <p className="explorer-empty-hint">{emptyMessage}</p>
            ) : (
                renderTable(rows)
            )}
            {items.length > pageSize || extraActions ? (
                <div className="explorer-pager">
                    <span className="explorer-muted">
                        Showing {items.length === 0 ? 0 : safePage * pageSize + 1}–
                        {Math.min((safePage + 1) * pageSize, items.length)} of {items.length}
                    </span>
                    <div className="explorer-inline-form">
                        {totalPages > 1 ? (
                            <>
                                <button
                                    className="explorer-tonal-btn sm"
                                    disabled={safePage === 0}
                                    onClick={() => onPageChange(Math.max(0, safePage - 1))}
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
                                    onClick={() =>
                                        onPageChange(Math.min(totalPages - 1, safePage + 1))
                                    }
                                    type="button"
                                >
                                    Next
                                </button>
                            </>
                        ) : null}
                        {extraActions}
                    </div>
                </div>
            ) : null}
        </>
    );
}

export function StructuredJson({ value }: { value: JsonValue }) {
    if (value === null || value === undefined) return <span className="explorer-muted">—</span>;
    if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
        return <span className="explorer-mono">{String(value)}</span>;
    }
    if (Array.isArray(value)) {
        if (value.length === 0) return <span className="explorer-muted">Empty list</span>;
        return (
            <details className="explorer-nested-details">
                <summary className="explorer-muted">{value.length} item(s)</summary>
                <div className="explorer-nested-body">
                    {value.map((item, i) => (
                        <div className="explorer-nested-row" key={i}>
                            <span className="explorer-mono explorer-muted">[{i}]</span>
                            <StructuredJson value={item} />
                        </div>
                    ))}
                </div>
            </details>
        );
    }
    const entries = Object.entries(value);
    if (entries.length === 0) return <span className="explorer-muted">Empty object</span>;
    return (
        <details className="explorer-nested-details">
            <summary className="explorer-muted">{entries.length} field(s)</summary>
            <div className="explorer-nested-body">
                {entries.map(([k, v]) => (
                    <div className="explorer-nested-row" key={k}>
                        <span className="explorer-mono explorer-muted">{k}</span>
                        <StructuredJson value={v} />
                    </div>
                ))}
            </div>
        </details>
    );
}

export function useRpcQuery<T>(
    loader: () => Promise<T>,
    deps: DependencyList,
    enabled = true,
): {
    readonly data: T | undefined;
    readonly error: string | undefined;
    readonly loading: boolean;
    reload(): Promise<void>;
} {
    const [data, setData] = useState<T | undefined>(undefined);
    const [error, setError] = useState<string | undefined>(undefined);
    const [loading, setLoading] = useState(enabled);
    const loaderRef = useRef(loader);
    loaderRef.current = loader;
    const epochRef = useRef(0);

    const reload = useCallback(async () => {
        const epoch = ++epochRef.current;
        setLoading(true);
        setError(undefined);
        try {
            const next = await loaderRef.current();
            if (epoch === epochRef.current) setData(next);
        } catch (err) {
            if (epoch === epochRef.current) setError(Errors.message(err));
        } finally {
            if (epoch === epochRef.current) setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (!enabled) {
            setLoading(false);
            return;
        }
        void reload();
        return () => {
            epochRef.current++;
        };
    }, [enabled, reload, ...deps]);

    return { data, error, loading, reload };
}

export function useAsyncAction() {
    const [busyKey, setBusyKey] = useState<string | undefined>(undefined);
    const [error, setError] = useState<string | undefined>(undefined);
    const [notice, setNotice] = useState<string | undefined>(undefined);

    const run = useCallback(
        async <T,>(
            key: string,
            task: () => Promise<T>,
            successNotice?: string | ((result: T) => string | undefined),
        ): Promise<T | undefined> => {
            setBusyKey(key);
            setError(undefined);
            setNotice(undefined);
            try {
                const res = await task();
                const msg =
                    typeof successNotice === "function" ? successNotice(res) : successNotice;
                if (msg) setNotice(msg);
                return res;
            } catch (err) {
                setError(Errors.message(err));
                return undefined;
            } finally {
                setBusyKey(undefined);
            }
        },
        [],
    );

    return { busyKey, error, notice, run, setError, setNotice };
}

export function Banner(p: {
    children: ReactNode;
    className?: string;
    role?: "alert" | "status";
    tone: "allow" | "deny" | "warn";
}) {
    return (
        <div
            className={`explorer-banner ${p.tone}${p.className ? ` ${p.className}` : ""}`}
            role={p.role ?? (p.tone === "deny" ? "alert" : "status")}
        >
            {p.children}
        </div>
    );
}

export function ActionBanners({ error, notice }: { error?: string; notice?: string }) {
    return (
        <>
            {error ? <Banner tone="deny">{error}</Banner> : null}
            {notice ? <Banner tone="allow">{notice}</Banner> : null}
        </>
    );
}

export function ExplorerSection(p: {
    actions?: ReactNode;
    children: ReactNode;
    className?: string;
    flat?: boolean;
    title?: ReactNode;
}) {
    const base = p.flat ? "explorer-flat-section" : "explorer-section";
    return (
        <section className={`${base}${p.className ? ` ${p.className}` : ""}`}>
            {p.title !== undefined ? (
                p.flat && !p.actions ? (
                    <h3 className="explorer-section-heading">{p.title}</h3>
                ) : (
                    <div className="explorer-section-head">
                        <h3>{p.title}</h3>
                        {p.actions}
                    </div>
                )
            ) : null}
            {p.children}
        </section>
    );
}

export function TableShell(p: {
    children: ReactNode;
    className?: string;
    columns: readonly ReactNode[];
    empty?: ReactNode;
    isEmpty?: boolean;
}) {
    if (p.isEmpty && p.empty !== undefined) {
        return typeof p.empty === "string" ? (
            <p className="explorer-empty-hint">{p.empty}</p>
        ) : (
            <>{p.empty}</>
        );
    }
    return (
        <table className={p.className ?? "explorer-table"}>
            <thead>
                <tr>
                    {p.columns.map((col, idx) => (
                        <th key={idx}>{col}</th>
                    ))}
                </tr>
            </thead>
            <tbody>{p.children}</tbody>
        </table>
    );
}

export function DataTable<T>(p: {
    className?: string;
    columns: readonly ReactNode[];
    empty?: ReactNode;
    items: readonly T[];
    keyOf(item: T, index: number): string | number;
    onRowClick?(item: T, index: number): void;
    renderRow(item: T, index: number): ReactNode;
    rowClassName?: string | ((item: T, index: number) => string | undefined);
}) {
    return (
        <TableShell
            className={p.className}
            columns={p.columns}
            empty={p.empty}
            isEmpty={p.items.length === 0}
        >
            {p.items.map((item, idx) => (
                <tr
                    className={
                        typeof p.rowClassName === "function"
                            ? p.rowClassName(item, idx)
                            : p.rowClassName
                    }
                    key={p.keyOf(item, idx)}
                    onClick={p.onRowClick ? () => p.onRowClick?.(item, idx) : undefined}
                >
                    {p.renderRow(item, idx)}
                </tr>
            ))}
        </TableShell>
    );
}

const BTN_VARIANT_CLASS = {
    btn: "explorer-btn",
    exec: "explorer-exec-btn",
    link: "explorer-link-btn",
    pill: "explorer-cap-pill",
    tonal: "explorer-tonal-btn",
    "tonal-sm": "explorer-tonal-btn sm",
} as const;

export function ActionBtn(p: {
    active?: boolean;
    ariaLabel?: string;
    busy?: boolean;
    busyLabel?: string;
    children?: ReactNode;
    className?: string;
    danger?: boolean;
    disabled?: boolean;
    label?: string;
    onClick(): void;
    primary?: boolean;
    title?: string;
    variant?: keyof typeof BTN_VARIANT_CLASS;
}) {
    const cls = [
        BTN_VARIANT_CLASS[p.variant ?? "tonal-sm"],
        p.primary ? "primary" : "",
        p.danger ? "danger" : "",
        p.active ? "active" : "",
        p.className ?? "",
    ]
        .filter(Boolean)
        .join(" ");
    return (
        <button
            aria-label={p.ariaLabel}
            className={cls}
            disabled={p.disabled || p.busy}
            onClick={p.onClick}
            title={p.title}
            type="button"
        >
            {p.busy ? (p.busyLabel ?? `${p.label ?? ""}…`) : (p.children ?? p.label)}
        </button>
    );
}

export function CompactInput(p: {
    ariaLabel?: string;
    className?: string;
    disabled?: boolean;
    label?: ReactNode;
    list?: string;
    onChange(value: string): void;
    onEnter?(): void;
    placeholder?: string;
    style?: CSSProperties;
    type?: "number" | "password" | "search" | "text" | "url";
    value: string;
    wide?: boolean;
}) {
    const input = (
        <input
            aria-label={p.ariaLabel}
            className={`explorer-compact-input${p.className ? ` ${p.className}` : ""}`}
            disabled={p.disabled}
            list={p.list}
            onChange={(e) => p.onChange(e.target.value)}
            onKeyDown={
                p.onEnter
                    ? (e: KeyboardEvent<HTMLInputElement>) => {
                          if (e.key === "Enter") {
                              e.preventDefault();
                              p.onEnter?.();
                          }
                      }
                    : undefined
            }
            placeholder={p.placeholder}
            style={p.style}
            type={p.type ?? "text"}
            value={p.value}
        />
    );
    return p.label === undefined ? (
        input
    ) : (
        <label className={`explorer-config-field${p.wide ? " wide" : ""}`}>
            <span>{p.label}</span>
            {input}
        </label>
    );
}

export function CellStack(p: { mono?: boolean; primary: ReactNode; secondary?: ReactNode }) {
    return (
        <div className="explorer-cell-stack">
            <span className={p.mono ? "explorer-mono" : undefined}>{p.primary}</span>
            {p.secondary ? <span className="explorer-muted">{p.secondary}</span> : null}
        </div>
    );
}

export function ConfirmAction(p: {
    action: ReturnType<typeof useAsyncAction>;
    actionKey: string;
    armedContent?: ReactNode;
    busyLabel?: string;
    className?: string;
    confirmLabel?: string;
    disabled?: boolean;
    label: string;
    notice?: string;
    task(): Promise<unknown>;
}) {
    return (
        <InlineConfirmButton
            armedContent={p.armedContent}
            busyLabel={p.busyLabel}
            className={p.className}
            confirmLabel={p.confirmLabel ?? `Confirm ${p.label}`}
            disabled={p.action.busyKey !== undefined || p.disabled}
            isBusy={p.action.busyKey === p.actionKey}
            label={p.label}
            onConfirm={() => void p.action.run(p.actionKey, p.task, p.notice)}
        />
    );
}

export function ContextSecretsEditor(p: {
    action: ReturnType<typeof useAsyncAction>;
    ctxId: string;
    disabled?: boolean;
    emptyMessage: string;
    invoke(path: string, method: string, input?: JsonValue): Promise<JsonValue>;
    onReload(): Promise<void>;
    path: string;
    secrets: readonly Record<string, JsonValue>[];
    submitLabel: string;
}) {
    const [key, setKey] = useState("");
    const [val, setVal] = useState("");
    const [ttl, setTtl] = useState("");
    const busy = p.action.busyKey !== undefined || p.disabled;
    return (
        <>
            <div className="explorer-inline-form">
                <CompactInput
                    ariaLabel="Context secret key"
                    onChange={setKey}
                    placeholder="KEY"
                    value={key}
                />
                <CompactInput
                    ariaLabel="Context secret value"
                    onChange={setVal}
                    placeholder="Secret value"
                    type="password"
                    value={val}
                />
                <CompactInput
                    ariaLabel="Context secret TTL"
                    onChange={setTtl}
                    placeholder="TTL sec"
                    style={{ maxWidth: "100px" }}
                    type="number"
                    value={ttl}
                />
                <ActionBtn
                    disabled={!key.trim() || !val || busy}
                    label={p.submitLabel}
                    onClick={() =>
                        void p.action.run(
                            `ctx-sec-set:${p.ctxId}`,
                            async () => {
                                const parsed = Number(ttl);
                                await p.invoke(p.path, "set", {
                                    bytesBase64: encodeUtf8Base64(val),
                                    ctxId: p.ctxId,
                                    key: key.trim(),
                                    ...(ttl.trim() && Number.isFinite(parsed) && parsed > 0
                                        ? { ttlSec: Math.floor(parsed) }
                                        : {}),
                                });
                                setKey("");
                                setVal("");
                                setTtl("");
                                await p.onReload();
                            },
                            `Stored context secret ${key.trim()}.`,
                        )
                    }
                />
            </div>
            <DataTable
                columns={["Key", "Source", "Expires", "Action"]}
                empty={p.emptyMessage}
                items={p.secrets}
                keyOf={(sec) => str(sec.key, "")}
                renderRow={(sec) => {
                    const k = str(sec.key, "");
                    const expVal =
                        typeof sec.expiresAt === "string" ? sec.expiresAt : sec.expiresAtMs;
                    return (
                        <>
                            <td className="explorer-mono">{k}</td>
                            <td className="explorer-muted">{str(sec.source)}</td>
                            <td className="explorer-muted">
                                {typeof expVal === "string" || typeof expVal === "number"
                                    ? formatLocalTime(expVal).short
                                    : "—"}
                            </td>
                            <td>
                                <ConfirmAction
                                    action={p.action}
                                    actionKey={`ctxdel:${k}`}
                                    busyLabel="Deleting…"
                                    disabled={p.disabled}
                                    label="Delete"
                                    notice={`Deleted context secret ${k}.`}
                                    task={async () => {
                                        await p.invoke(p.path, "delete", {
                                            ctxId: p.ctxId,
                                            key: k,
                                        });
                                        await p.onReload();
                                    }}
                                />
                            </td>
                        </>
                    );
                }}
            />
        </>
    );
}
