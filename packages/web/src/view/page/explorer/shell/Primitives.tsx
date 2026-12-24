import {
    useCallback,
    useEffect,
    useRef,
    useState,
    type DependencyList,
    type ReactNode,
} from "react";
import { Errors, type JsonValue } from "@portable-devshell/shared";

import { copyToClipboard } from "../../../../app/Clipboard.js";

export function str(v: unknown, fallback = "—"): string {
    if (typeof v === "string" && v.length > 0) return v;
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    return fallback;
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
