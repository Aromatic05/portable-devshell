import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type CSSProperties,
    type DependencyList,
    type HTMLAttributes,
    type KeyboardEvent,
    type ReactNode,
    type ThHTMLAttributes,
} from "react";
import { Errors, Input, type JsonValue } from "@portable-devshell/shared";

import { copyToClipboard } from "../../../../app/Clipboard.js";

export const asRecord = (v: unknown) =>
    Input.isRecord(v) ? (v as Record<string, JsonValue>) : undefined;
export const asRecords = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is Record<string, JsonValue> => Input.isRecord(x)) : [];
export const asStrings = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
export const extractRecords = (raw: JsonValue | undefined, key: string) =>
    asRecords(Input.isRecord(raw) ? raw[key] : raw);
export const optStr = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : undefined);
export const optNum = (v: unknown) => (typeof v === "number" ? v : undefined);
export const trimOpt = (k: string, v: string) => (v.trim() ? { [k]: v.trim() } : {});
export const str = (v: unknown, fallback = "—") =>
    typeof v === "string" && v.length > 0
        ? v
        : typeof v === "number" || typeof v === "boolean"
          ? String(v)
          : fallback;
export const nonEmptyStr = (...values: unknown[]) =>
    values.find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
export const parsePositiveInt = (raw: string) => {
    const n = Number(raw);
    return raw.trim() && Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};
export const formatMb = (bytes: unknown) =>
    typeof bytes === "number" && Number.isFinite(bytes)
        ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
        : "—";

export function formatLocalTime(
    value: unknown,
    includeMs = false,
): { readonly full?: string; readonly short: string } {
    if (typeof value !== "string" && typeof value !== "number") return { short: "—" };
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return { short: String(value) };
    const p = (n: number, l = 2) => String(n).padStart(l, "0");
    const now = new Date();
    const same =
        d.getFullYear() === now.getFullYear() &&
        d.getMonth() === now.getMonth() &&
        d.getDate() === now.getDate();
    const hms = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${includeMs ? `.${p(d.getMilliseconds(), 3)}` : ""}`;
    return {
        full: d.toISOString(),
        short: same ? hms : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hms}`,
    };
}

export const maybeLocalTime = (value: unknown, includeMs = false) =>
    typeof value === "string" || typeof value === "number"
        ? formatLocalTime(value, includeMs)
        : undefined;

export const expCell = (value: unknown): readonly [string, ReactNode, string | undefined] => {
    const ts = maybeLocalTime(value);
    return ["muted", ts ? ts.short : "—", ts?.full];
};

export function encodeUtf8Base64(text: string): string {
    let bin = "";
    for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
    return btoa(bin);
}

const ALLOW_STATUS = new Set(
    "ready active healthy running connected online enabled completed succeeded ok".split(" "),
);
const DENY_STATUS = new Set("error failed degraded denied rejected blocked cancelled".split(" "));
const WARN_STATUS = new Set(["starting", "disabled", "pending"]);
const BUSY_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
    "Cancel:Cancelling|Delete:Deleting|Deny:Denying|Disable:Disabling|Enable:Enabling|Install:Installing|Kill:Killing|Mask:Masking|Refresh:Refreshing|Reload:Reloading|Remove:Removing|Renew:Renewing|Restart:Restarting|Revoke:Revoking|Save:Saving|Shutdown:Stopping|Start:Starting|Stop:Stopping"
        .split("|")
        .map((s) => {
            const [k, v] = s.split(":");
            return [k!, `${v}…`];
        }),
);
const defaultBusy = (label?: string) => (label ? (BUSY_LABELS[label] ?? `${label}…`) : "…");

export const statusTagClass = (status: string): "allow" | "deny" | "neutral" | "warn" => {
    const s = status.toLowerCase();
    return ALLOW_STATUS.has(s)
        ? "allow"
        : DENY_STATUS.has(s)
          ? "deny"
          : WARN_STATUS.has(s)
            ? "warn"
            : "neutral";
};

export const StatusTag = (p: { label?: string; status: string }) => (
    <span className={`explorer-tag ${statusTagClass(p.status)}`}>{p.label ?? p.status}</span>
);
export const Tag = (p: { children: ReactNode; mono?: boolean; title?: string; tone?: string }) => (
    <span
        className={`explorer-tag ${p.tone ?? "neutral"}${p.mono ? " explorer-mono" : ""}`}
        title={p.title}
    >
        {p.children}
    </span>
);
export const Row = (p: { children: ReactNode; className?: string }) => (
    <div className={p.className ?? "explorer-inline-form"}>{p.children}</div>
);
export const Stack = (p: { children: ReactNode; className?: string }) => (
    <div className={`explorer-overview-stack${p.className ? ` ${p.className}` : ""}`}>
        {p.children}
    </div>
);
export const Pills = (p: { children: ReactNode }) => (
    <div className="explorer-cap-pills">{p.children}</div>
);
export const Empty = (p: { children: ReactNode }) => (
    <p className="explorer-empty-hint">{p.children}</p>
);
export const Muted = (p: { children?: ReactNode }) => (
    <span className="explorer-muted">{p.children ?? "—"}</span>
);
export const Datalist = (p: { id: string; items: readonly string[] }) => (
    <datalist id={p.id}>
        {p.items.map((v) => (
            <option key={v} value={v} />
        ))}
    </datalist>
);
export const ToggleChip = (p: {
    active: boolean;
    ariaPressed?: boolean;
    children: ReactNode;
    disabled?: boolean;
    onClick(): void;
    title?: string;
}) => (
    <button
        aria-pressed={p.ariaPressed}
        className={`explorer-toggle-chip${p.active ? " active" : ""}`}
        disabled={p.disabled}
        onClick={p.onClick}
        title={p.title}
        type="button"
    >
        {p.children}
    </button>
);
export const CheckboxRow = (p: {
    checked: boolean;
    className?: string;
    disabled?: boolean;
    label: ReactNode;
    onChange(checked: boolean): void;
}) => (
    <label className={`explorer-config-switch-row${p.className ? ` ${p.className}` : ""}`}>
        <input
            checked={p.checked}
            disabled={p.disabled}
            onChange={(e) => p.onChange(e.target.checked)}
            type="checkbox"
        />
        {typeof p.label === "string" ? <span>{p.label}</span> : p.label}
    </label>
);
export const NavLink = (p: {
    className?: string;
    label: string;
    nav(path: string): void;
    title?: string;
    to: string;
}) => (
    <ActionBtn
        className={p.className}
        label={p.label}
        onClick={() => p.nav(p.to)}
        title={p.title}
        variant="link"
    />
);
export const RefreshBtn = (p: {
    busy?: boolean;
    busyLabel?: string;
    disabled?: boolean;
    onClick(): void;
    variant?: keyof typeof BTN_VARIANT_CLASS;
}) => <ActionBtn {...p} label="Refresh" />;

export const ChevronIcon = (p: { className?: string; open?: boolean }) => (
    <svg
        aria-hidden="true"
        className={`explorer-chevron-svg${p.open ? " open" : ""}${p.className ? ` ${p.className}` : ""}`}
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

export function CopyButton(p: {
    className?: string;
    copiedLabel?: string;
    disabled?: boolean;
    label?: string;
    onError?(msg: string): void;
    resolveValue?: () => Promise<string>;
    title?: string;
    value?: string;
}) {
    const [copied, setCopied] = useState(false);
    const [busy, setBusy] = useState(false);
    const timerRef = useRef<number | undefined>(undefined);
    useEffect(() => () => window.clearTimeout(timerRef.current), []);
    const onClick = async () => {
        setBusy(true);
        try {
            const text = p.resolveValue ? await p.resolveValue() : (p.value ?? "");
            if (!text || !(await copyToClipboard(text))) return;
            setCopied(true);
            window.clearTimeout(timerRef.current);
            timerRef.current = window.setTimeout(() => setCopied(false), 1800);
        } catch (err) {
            p.onError?.(Errors.message(err));
        } finally {
            setBusy(false);
        }
    };
    return (
        <button
            className={p.className ?? "explorer-tonal-btn sm"}
            disabled={p.disabled || busy}
            onClick={() => void onClick()}
            title={p.title}
            type="button"
        >
            {busy ? "…" : copied ? (p.copiedLabel ?? "Copied") : (p.label ?? "Copy")}
        </button>
    );
}

export function InlineConfirmButton(p: {
    armed?: boolean;
    armedContent?: ReactNode;
    busyLabel?: string;
    className?: string;
    confirmClassName?: string;
    confirmLabel?: string;
    disabled?: boolean;
    isBusy?: boolean;
    label: string;
    onArmedChange?(armed: boolean): void;
    onConfirm(): void;
    resetKey?: string;
}) {
    const [uncontrolledArmed, setUncontrolledArmed] = useState(false);
    const armed = p.armed ?? uncontrolledArmed;
    const setArmed = (next: boolean) => {
        if (p.armed === undefined) setUncontrolledArmed(next);
        p.onArmedChange?.(next);
    };
    const cls = p.className ?? "explorer-tonal-btn sm danger";
    useEffect(() => {
        if (p.disabled) setArmed(false);
    }, [p.disabled]);
    useEffect(() => {
        setArmed(false);
    }, [p.resetKey]);
    useEffect(() => {
        if (!armed || p.armedContent !== undefined) return;
        const t = window.setTimeout(() => setArmed(false), 5000);
        return () => window.clearTimeout(t);
    }, [armed, p.armedContent]);
    if (p.isBusy || !armed)
        return (
            <button
                className={cls}
                disabled={p.isBusy || p.disabled}
                onClick={p.isBusy ? undefined : () => setArmed(true)}
                type="button"
            >
                {p.isBusy ? (p.busyLabel ?? defaultBusy(p.label)) : p.label}
            </button>
        );
    return (
        <span className="explorer-confirm-inline">
            {p.armedContent}
            <button
                className={p.confirmClassName ?? "explorer-tonal-btn sm danger-solid"}
                disabled={p.disabled}
                onClick={() => (setArmed(false), p.onConfirm())}
                type="button"
            >
                {p.confirmLabel ?? `Confirm ${p.label}`}
            </button>
            <button className="explorer-tonal-btn sm" onClick={() => setArmed(false)} type="button">
                Cancel
            </button>
        </span>
    );
}

export interface SummaryMetric {
    readonly label: string;
    readonly mono?: boolean;
    readonly sub?: ReactNode;
    readonly value: ReactNode;
}
export type SummaryMetricEntry =
    | SummaryMetric
    | readonly [string, ReactNode]
    | readonly [string, ReactNode, { readonly mono?: boolean; readonly sub?: ReactNode }]
    | ""
    | false
    | null
    | undefined;

export const SummaryStrip = (p: { items: readonly SummaryMetricEntry[] }) => (
    <div className="explorer-summary-strip">
        {p.items.map((raw) => {
            if (!raw) return null;
            const item: SummaryMetric = Array.isArray(raw)
                ? { label: raw[0], value: raw[1], ...(raw[2] ?? {}) }
                : (raw as SummaryMetric);
            return (
                <div className="explorer-metric" key={item.label}>
                    <span className="explorer-metric-label">{item.label}</span>
                    <strong className={`explorer-metric-value${item.mono ? " explorer-mono" : ""}`}>
                        {item.value}
                    </strong>
                    {item.sub && <Muted>{item.sub}</Muted>}
                </div>
            );
        })}
    </div>
);

export const OverviewBar = (p: { actions?: ReactNode; items: readonly SummaryMetricEntry[] }) => (
    <div className="explorer-section-bar">
        <SummaryStrip items={p.items} />
        {p.actions}
    </div>
);

export function FilterBar<F extends string = string>(p: {
    activeFilter?: F;
    ariaLabel: string;
    filters?: readonly (readonly [NoInfer<F>, string] | false | null | undefined)[];
    onFilterChange?(next: F): void;
    onQueryChange(next: string): void;
    placeholder: string;
    query: string;
}) {
    const valid = p.filters?.filter((f): f is readonly [NoInfer<F>, string] => Boolean(f));
    return (
        <div className="explorer-filter-bar">
            <input
                aria-label={p.ariaLabel}
                className="explorer-compact-input explorer-filter-input"
                onChange={(e) => p.onQueryChange(e.target.value)}
                placeholder={p.placeholder}
                type="search"
                value={p.query}
            />
            {valid && p.onFilterChange && (
                <div className="explorer-filter-pills">
                    {valid.map(([key, label]) => (
                        <ActionBtn
                            active={p.activeFilter === key}
                            key={key}
                            label={label}
                            onClick={() => p.onFilterChange?.(key)}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}

export interface ChipItem<T extends string = string> {
    readonly count?: number;
    readonly disabled?: boolean;
    readonly hasError?: boolean;
    readonly id: T;
    readonly label: string;
}

export function ChipGroup<T extends string>(p: {
    active: T;
    ariaLabel?: string;
    items: readonly (NoInfer<T> | readonly [NoInfer<T>, string] | ChipItem<NoInfer<T>>)[];
    onChange(id: NoInfer<T>): void;
    role?: "group" | "tablist";
}) {
    return (
        <div aria-label={p.ariaLabel} className="explorer-chips" role={p.role}>
            {p.items.map((raw) => {
                const item: ChipItem<T> =
                    typeof raw === "string"
                        ? { id: raw, label: raw }
                        : Array.isArray(raw)
                          ? { id: raw[0], label: raw[1] }
                          : (raw as ChipItem<T>);
                const active = p.active === item.id;
                return (
                    <button
                        aria-selected={p.role === "tablist" ? active : undefined}
                        className={`explorer-toggle-chip${active ? " active" : ""}${item.hasError ? " has-error" : ""}`}
                        disabled={item.disabled}
                        key={item.id}
                        onClick={() => p.onChange(item.id)}
                        role={p.role === "tablist" ? "tab" : undefined}
                        type="button"
                    >
                        {item.label}
                        {item.count !== undefined && (
                            <span className="explorer-chip-count">{item.count}</span>
                        )}
                    </button>
                );
            })}
        </div>
    );
}

export interface PaginationConfig {
    readonly emptyMessage?: ReactNode;
    readonly extraActions?: ReactNode;
    onPageChange(page: number): void;
    readonly page: number;
    readonly pageSize: number;
}

export function PaginatedTable<T>(
    p: PaginationConfig & { items: readonly T[]; renderTable(rows: readonly T[]): ReactNode },
) {
    const totalPages = Math.max(1, Math.ceil(p.items.length / p.pageSize));
    const safePage = Math.min(p.page, totalPages - 1);
    const rows = p.items.slice(safePage * p.pageSize, (safePage + 1) * p.pageSize);
    const emptyEl =
        p.emptyMessage === undefined || typeof p.emptyMessage === "string" ? (
            <Empty>{p.emptyMessage ?? "No matching items."}</Empty>
        ) : (
            <>{p.emptyMessage}</>
        );
    return (
        <>
            {rows.length === 0 ? emptyEl : p.renderTable(rows)}
            {(p.items.length > p.pageSize || p.extraActions) && (
                <div className="explorer-pager">
                    <Muted>
                        Showing {p.items.length === 0 ? 0 : safePage * p.pageSize + 1}–
                        {Math.min((safePage + 1) * p.pageSize, p.items.length)} of {p.items.length}
                    </Muted>
                    <Row>
                        {totalPages > 1 && (
                            <>
                                <ActionBtn
                                    disabled={safePage === 0}
                                    label="Prev"
                                    onClick={() => p.onPageChange(Math.max(0, safePage - 1))}
                                />
                                <span className="explorer-muted explorer-mono">
                                    {safePage + 1} / {totalPages}
                                </span>
                                <ActionBtn
                                    disabled={safePage >= totalPages - 1}
                                    label="Next"
                                    onClick={() =>
                                        p.onPageChange(Math.min(totalPages - 1, safePage + 1))
                                    }
                                />
                            </>
                        )}
                        {p.extraActions}
                    </Row>
                </div>
            )}
        </>
    );
}

export const StreamRow = (p: {
    at: string;
    detail: ReactNode;
    isOpen: boolean;
    onToggle(): void;
    rowClass?: string;
    seq: number;
    summary: ReactNode;
}) => {
    const ts = formatLocalTime(p.at, true);
    return (
        <div className={`explorer-stream-row${p.rowClass ? ` ${p.rowClass}` : ""}`}>
            <button
                aria-expanded={p.isOpen}
                className="explorer-stream-summary"
                onClick={p.onToggle}
                type="button"
            >
                <Muted>{p.isOpen ? "▾" : "▸"}</Muted>
                <time
                    className="explorer-mono explorer-muted"
                    dateTime={ts.full}
                    title={ts.full ?? p.at}
                >
                    {ts.short}
                </time>
                {p.summary}
                <span className="explorer-mono explorer-muted">#{p.seq}</span>
            </button>
            {p.isOpen && <div className="explorer-stream-detail">{p.detail}</div>}
        </div>
    );
};

export function StructuredJson({ value }: { value: JsonValue }) {
    if (value === null || value === undefined) return <Muted />;
    if (typeof value !== "object") return <span className="explorer-mono">{String(value)}</span>;
    const isArr = Array.isArray(value);
    const entries: readonly [string, JsonValue][] = isArr
        ? value.map((item, i) => [`[${i}]`, item])
        : Object.entries(value);
    if (entries.length === 0) return <Muted>{isArr ? "Empty list" : "Empty object"}</Muted>;
    return (
        <details className="explorer-nested-details">
            <summary className="explorer-muted">
                {entries.length} {isArr ? "item(s)" : "field(s)"}
            </summary>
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

export function useFormState<T extends Record<string, unknown>>(initial: T) {
    const [values, setValues] = useState<T>(initial);
    const setField = useCallback(
        <K extends keyof T>(k: K, v: T[K]) => setValues((prev) => ({ ...prev, [k]: v })),
        [],
    );
    const reset = useCallback(
        (patch?: Partial<T>) => setValues(patch ? { ...initial, ...patch } : initial),
        [],
    );
    return { reset, setField, setValues, values };
}

export function useRpcQuery<T>(loader: () => Promise<T>, deps: DependencyList, enabled = true) {
    const [data, setData] = useState<T>();
    const [error, setError] = useState<string>();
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
        if (!enabled) return void setLoading(false);
        void reload();
        return () => void epochRef.current++;
    }, [enabled, reload, ...deps]);
    return { data, error, loading, reload };
}

export function useListQuery<T = Record<string, JsonValue>>(
    ctx: {
        readonly activeSpace: { readonly id: string };
        invoke(path: string, method: string, input?: JsonValue): Promise<JsonValue>;
    },
    path: string,
    method: string,
    opts?: {
        readonly enabled?: boolean;
        readonly input?: JsonValue;
        readonly key?: string;
        readonly optional?: boolean;
    },
) {
    const inputKey = opts?.input ? JSON.stringify(opts.input) : "";
    const fn = async () => {
        const res = await ctx.invoke(path, method, opts?.input ?? {});
        return (opts?.key ? extractRecords(res, opts.key) : asRecords(res)) as unknown as T[];
    };
    return useRpcQuery(
        opts?.optional ? () => fn().catch(() => [] as T[]) : fn,
        [path, method, ctx.activeSpace.id, inputKey],
        opts?.enabled ?? true,
    );
}

export function useSearchFilter<T, F extends string = string>(
    items: readonly T[],
    opts: {
        defaultFilter?: F;
        defaultQuery?: string;
        deps?: DependencyList;
        matchesFilter?(item: T, filter: F): boolean;
        matchesQuery(item: T, query: string): boolean;
        reverse?: boolean;
    },
) {
    const [query, setQueryRaw] = useState(opts.defaultQuery ?? "");
    const [filter, setFilterRaw] = useState<F>((opts.defaultFilter ?? "all") as F);
    const [page, setPage] = useState(0);
    const normalizedQuery = query.trim().toLowerCase();
    const optsRef = useRef(opts);
    optsRef.current = opts;
    const setQuery = useCallback((v: string) => (setQueryRaw(v), setPage(0)), []);
    const setFilter = useCallback((v: F) => (setFilterRaw(v), setPage(0)), []);
    const filtered = useMemo(() => {
        const m = items.filter(
            (x) =>
                (!optsRef.current.matchesFilter || optsRef.current.matchesFilter(x, filter)) &&
                (!normalizedQuery || optsRef.current.matchesQuery(x, normalizedQuery)),
        );
        return opts.reverse ? m.reverse() : m;
    }, [filter, items, normalizedQuery, opts.reverse, ...(opts.deps ?? [])]);
    return {
        filter,
        filtered,
        filterProps: {
            activeFilter: filter,
            onFilterChange: setFilter,
            onQueryChange: setQuery,
            query,
        },
        normalizedQuery,
        page,
        pager: (pageSize = 10, emptyMessage?: ReactNode): PaginationConfig => ({
            emptyMessage,
            onPageChange: setPage,
            page,
            pageSize,
        }),
        query,
        setFilter,
        setPage,
        setQuery,
    };
}

export function useToggleSet() {
    const [set, setState] = useState<ReadonlySet<string>>(() => new Set());
    const toggle = useCallback(
        (key: string) =>
            setState((prev) => {
                const next = new Set(prev);
                if (next.has(key)) next.delete(key);
                else next.add(key);
                return next;
            }),
        [],
    );
    const clear = useCallback(() => setState(new Set()), []);
    return { clear, has: (key: string) => set.has(key), toggle };
}

export function useAsyncAction(disabled?: boolean) {
    const [busyKey, setBusyKey] = useState<string>();
    const [error, setError] = useState<string>();
    const [notice, setNotice] = useState<string>();
    const run = useCallback(
        async <T,>(
            key: string,
            task: () => Promise<T>,
            okNotice?: string | ((r: T) => string | undefined),
        ): Promise<T | undefined> => {
            setBusyKey(key);
            setError(undefined);
            setNotice(undefined);
            try {
                const res = await task();
                const msg = typeof okNotice === "function" ? okNotice(res) : okNotice;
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
    return {
        busy: busyKey !== undefined || Boolean(disabled),
        busyKey,
        error,
        notice,
        run,
        setError,
        setNotice,
    };
}

export interface RpcExecOpts {
    notice?: string | ((res: JsonValue) => string | undefined);
    onDone?: () => void;
    refresh?: boolean;
    reload?:
        (() => Promise<unknown> | void) | readonly ((() => Promise<unknown> | void) | undefined)[];
}

type RpcConfirmOpts = RpcExecOpts &
    Pick<
        Parameters<typeof InlineConfirmButton>[0],
        "armedContent" | "busyLabel" | "className" | "confirmLabel" | "disabled"
    >;
type RpcBtnOpts = RpcExecOpts &
    Pick<
        Parameters<typeof ActionBtn>[0],
        "active" | "busyLabel" | "className" | "disabled" | "variant"
    >;

export function useRpcActions(ctx: {
    readonly disabled?: boolean;
    invoke(path: string, method: string, input?: JsonValue): Promise<JsonValue>;
    refresh(): Promise<void>;
}) {
    const action = useAsyncAction(ctx.disabled);
    const exec = (
        key: string,
        path: string,
        method: string,
        input?: JsonValue,
        opts?: RpcExecOpts,
    ) =>
        action.run(
            key,
            async () => {
                const res = await ctx.invoke(path, method, input);
                for (const fn of Array.isArray(opts?.reload) ? opts.reload : [opts?.reload])
                    if (fn) await fn();
                if (opts?.refresh) await ctx.refresh();
                opts?.onDone?.();
                return res;
            },
            opts?.notice,
        );
    const confirm = (
        key: string,
        label: string,
        path: string,
        method: string,
        input?: JsonValue,
        o?: RpcConfirmOpts,
    ) => (
        <InlineConfirmButton
            armedContent={o?.armedContent}
            busyLabel={o?.busyLabel}
            className={o?.className}
            confirmLabel={o?.confirmLabel}
            disabled={action.busy || o?.disabled}
            isBusy={action.busyKey === key}
            label={label}
            onConfirm={() => void exec(key, path, method, input, o)}
        />
    );
    const btn = (
        key: string,
        label: string,
        path: string,
        method: string,
        input?: JsonValue,
        o?: RpcBtnOpts,
    ) => (
        <ActionBtn
            active={o?.active}
            busy={action.busyKey === key}
            busyLabel={o?.busyLabel}
            className={o?.className}
            disabled={action.busy || o?.disabled}
            label={label}
            onClick={() => void exec(key, path, method, input, o)}
            variant={o?.variant}
        />
    );
    const on = (path: string, base?: RpcExecOpts) => ({
        btn: (k: string, l: string, m: string, i?: JsonValue, o?: RpcBtnOpts) =>
            btn(k, l, path, m, i, { ...base, ...o }),
        confirm: (k: string, l: string, m: string, i?: JsonValue, o?: RpcConfirmOpts) =>
            confirm(k, l, path, m, i, { ...base, ...o }),
        exec: (k: string, m: string, i?: JsonValue, o?: RpcExecOpts) =>
            exec(k, path, m, i, { ...base, ...o }),
    });
    return { ...action, action, btn, confirm, exec, on };
}

export const Banner = (p: {
    children: ReactNode;
    className?: string;
    role?: "alert" | "status";
    tone: "allow" | "deny" | "warn";
}) => (
    <div
        className={`explorer-banner ${p.tone}${p.className ? ` ${p.className}` : ""}`}
        role={p.role ?? (p.tone === "deny" ? "alert" : "status")}
    >
        {p.children}
    </div>
);

export const ActionBanners = (p: { error?: string; notice?: string }) => (
    <>
        {p.error && <Banner tone="deny">{p.error}</Banner>}
        {p.notice && <Banner tone="allow">{p.notice}</Banner>}
    </>
);

export const ExplorerSection = (p: {
    actions?: ReactNode;
    bar?: boolean;
    children: ReactNode;
    className?: string;
    flat?: boolean;
    title?: ReactNode;
}) => (
    <section
        className={`${p.flat ? "explorer-flat-section" : "explorer-section"}${p.className ? ` ${p.className}` : ""}`}
    >
        {p.title !== undefined &&
            (p.bar ? (
                <div className="explorer-section-bar">
                    <h3 className="explorer-section-heading">{p.title}</h3>
                    {p.actions}
                </div>
            ) : p.flat && !p.actions ? (
                <h3 className="explorer-section-heading">{p.title}</h3>
            ) : (
                <div className="explorer-section-head">
                    <h3>{p.title}</h3>
                    {p.actions}
                </div>
            ))}
        {p.children}
    </section>
);

export const CollapsibleSection = (p: {
    bodyClassName?: string;
    children: ReactNode;
    subtitle?: ReactNode;
    title: ReactNode;
}) => (
    <details className="explorer-collapsible-section">
        <summary className="explorer-collapsible-summary">
            <span>{p.title}</span>
            {p.subtitle && <Muted>{p.subtitle}</Muted>}
        </summary>
        <div className={`explorer-collapsible-body${p.bodyClassName ? ` ${p.bodyClassName}` : ""}`}>
            {p.children}
        </div>
    </details>
);

export const KvGrid = (p: { items: readonly (readonly [string, ReactNode])[] }) => (
    <div className="explorer-kv-grid">
        {p.items.map(([label, val]) => (
            <div className="explorer-kv-item" key={label}>
                <Muted>{label}</Muted>
                {val}
            </div>
        ))}
    </div>
);

interface TableBaseProps {
    className?: string;
    columnProps?: readonly (ThHTMLAttributes<HTMLTableCellElement> | undefined)[];
    columns: readonly ReactNode[] | string;
    empty?: ReactNode;
}

export function TableShell(p: TableBaseProps & { children: ReactNode; isEmpty?: boolean }) {
    if (p.isEmpty && p.empty !== undefined)
        return typeof p.empty === "string" ? <Empty>{p.empty}</Empty> : <>{p.empty}</>;
    const cols = typeof p.columns === "string" ? p.columns.split("|") : p.columns;
    return (
        <table className={p.className ?? "explorer-table"}>
            <thead>
                <tr>
                    {cols.map((col, idx) => (
                        <th key={idx} {...p.columnProps?.[idx]}>
                            {col}
                        </th>
                    ))}
                </tr>
            </thead>
            <tbody>{p.children}</tbody>
        </table>
    );
}

const CELL_CLS: Readonly<Record<string, string>> = {
    mono: "explorer-mono",
    "mono muted": "explorer-mono explorer-muted",
    muted: "explorer-muted",
};
export type TableCellSpec =
    ReactNode | readonly [string, ReactNode] | readonly [string, ReactNode, string | undefined];

export function DataTable<T>(
    p: TableBaseProps & {
        cells?(item: T, index: number): readonly TableCellSpec[];
        items: readonly T[];
        keyOf: keyof T | ((item: T, index: number) => string | number);
        onRowClick?(item: T, index: number): void;
        pagination?: PaginationConfig;
        renderRow?(item: T, index: number): ReactNode;
        rowClassName?: string | ((item: T, index: number) => string | undefined);
        rowProps?: (item: T, index: number) => HTMLAttributes<HTMLTableRowElement>;
    },
) {
    const getKey = (item: T, idx: number) =>
        typeof p.keyOf === "function" ? p.keyOf(item, idx) : String(item[p.keyOf] ?? idx);
    const renderRows = (rows: readonly T[]) => (
        <TableShell
            className={p.className}
            columnProps={p.columnProps}
            columns={p.columns}
            empty={p.empty}
            isEmpty={rows.length === 0}
        >
            {rows.map((item, idx) => {
                const extra = p.rowProps?.(item, idx);
                const cls =
                    (typeof p.rowClassName === "function"
                        ? p.rowClassName(item, idx)
                        : p.rowClassName) ?? extra?.className;
                return (
                    <tr
                        {...extra}
                        className={cls}
                        key={getKey(item, idx)}
                        onClick={p.onRowClick ? () => p.onRowClick?.(item, idx) : extra?.onClick}
                    >
                        {p.cells
                            ? p.cells(item, idx).map((cell, ci) =>
                                  Array.isArray(cell) ? (
                                      <td
                                          className={CELL_CLS[cell[0]] ?? (cell[0] || undefined)}
                                          key={ci}
                                          title={cell[2]}
                                      >
                                          {cell[1]}
                                      </td>
                                  ) : (
                                      <td key={ci}>{cell}</td>
                                  ),
                              )
                            : p.renderRow?.(item, idx)}
                    </tr>
                );
            })}
        </TableShell>
    );
    return p.pagination ? (
        <PaginatedTable
            emptyMessage={p.empty}
            {...p.pagination}
            items={p.items}
            renderTable={renderRows}
        />
    ) : (
        renderRows(p.items)
    );
}

const BTN_VARIANT_CLASS = {
    btn: "explorer-btn",
    exec: "explorer-exec-btn",
    "exec-sm": "explorer-exec-btn sm",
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
        p.primary && "primary",
        p.danger && "danger",
        p.active && "active",
        p.className,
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
            {p.busy ? (p.busyLabel ?? defaultBusy(p.label)) : (p.children ?? p.label)}
        </button>
    );
}

const FieldWrap = (p: { children: ReactNode; label?: ReactNode; wide?: boolean }) =>
    p.label === undefined ? (
        <>{p.children}</>
    ) : (
        <label className={`explorer-config-field${p.wide ? " wide" : ""}`}>
            <span>{p.label}</span>
            {p.children}
        </label>
    );

type InputType = "number" | "password" | "search" | "text" | "url";

export const CompactInput = (p: {
    ariaLabel?: string;
    autoComplete?: string;
    className?: string;
    disabled?: boolean;
    label?: ReactNode;
    list?: string;
    onChange(value: string): void;
    onEnter?(): void;
    placeholder?: string;
    style?: CSSProperties;
    type?: InputType;
    value: string;
    wide?: boolean;
}) => (
    <FieldWrap label={p.label} wide={p.wide}>
        <input
            aria-label={p.ariaLabel}
            autoComplete={p.autoComplete}
            className={
                p.label !== undefined && !p.className
                    ? undefined
                    : `explorer-compact-input${p.className ? ` ${p.className}` : ""}`
            }
            disabled={p.disabled}
            list={p.list}
            onChange={(e) => p.onChange(e.target.value)}
            onKeyDown={
                p.onEnter
                    ? (e: KeyboardEvent<HTMLInputElement>) =>
                          e.key === "Enter" && (e.preventDefault(), p.onEnter?.())
                    : undefined
            }
            placeholder={p.placeholder}
            style={p.style}
            type={p.type ?? "text"}
            value={p.value}
        />
    </FieldWrap>
);

export const CompactSelect = (p: {
    ariaLabel?: string;
    className?: string;
    disabled?: boolean;
    label?: ReactNode;
    onChange(value: string): void;
    options: readonly (string | readonly [string, string])[];
    placeholder?: string;
    value: string;
}) => (
    <FieldWrap label={p.label}>
        <select
            aria-label={p.ariaLabel}
            className={
                p.label !== undefined && p.className === undefined
                    ? undefined
                    : (p.className ?? "explorer-compact-input")
            }
            disabled={p.disabled}
            onChange={(e) => p.onChange(e.target.value)}
            value={p.value}
        >
            {p.placeholder !== undefined && <option value="">{p.placeholder}</option>}
            {p.options.map((opt) => {
                const [val, lbl] = typeof opt === "string" ? [opt, opt] : opt;
                return (
                    <option key={val} value={val}>
                        {lbl}
                    </option>
                );
            })}
        </select>
    </FieldWrap>
);

export type InlineFieldSpec<K extends string = string> = readonly [
    K,
    string,
    {
        readonly list?: string;
        readonly placeholder?: string;
        readonly type?: InputType;
        readonly width?: string;
    }?,
];

export const InlineFields = <T extends Record<string, string>>(p: {
    disabled?: boolean;
    fields: readonly InlineFieldSpec<Extract<keyof T, string>>[];
    onChange(key: Extract<keyof T, string>, value: string): void;
    values: T;
}) => (
    <>
        {p.fields.map(([k, aria, opts]) => (
            <CompactInput
                ariaLabel={aria}
                disabled={p.disabled}
                key={k}
                list={opts?.list}
                onChange={(v) => p.onChange(k, v)}
                placeholder={opts?.placeholder ?? aria}
                style={opts?.width ? { maxWidth: opts.width } : undefined}
                type={opts?.type}
                value={p.values[k]}
            />
        ))}
    </>
);

export const CellStack = (p: {
    mono?: boolean;
    primary: ReactNode;
    secondary?: ReactNode;
    secondaryMono?: boolean;
}) => (
    <div className="explorer-cell-stack">
        <span className={p.mono ? "explorer-mono" : undefined}>{p.primary}</span>
        {p.secondary && (
            <span className={`explorer-muted${p.secondaryMono ? " explorer-mono" : ""}`}>
                {p.secondary}
            </span>
        )}
    </div>
);

export function ApprovalActions(p: {
    action: ReturnType<typeof useAsyncAction>;
    approveKey?: string;
    busy?: boolean;
    confirmApprove?: boolean;
    denyKey: string;
    onApprove(): void;
    onDeny(): void;
    pending: boolean;
}) {
    const [armedAction, setArmedAction] = useState<"approve" | "deny">();
    useEffect(() => {
        setArmedAction(undefined);
    }, [p.approveKey, p.denyKey, p.pending]);
    useEffect(() => {
        if (p.busy) setArmedAction(undefined);
    }, [p.busy]);
    if (!p.pending) return <Muted />;
    return (
        <Row>
            {p.confirmApprove ? (
                <InlineConfirmButton
                    armed={armedAction === "approve"}
                    busyLabel="Approving…"
                    className="explorer-tonal-btn sm active"
                    confirmClassName="explorer-exec-btn sm"
                    confirmLabel="Confirm Approve"
                    disabled={p.busy}
                    isBusy={p.approveKey !== undefined && p.action.busyKey === p.approveKey}
                    label="Approve"
                    onArmedChange={(next) => setArmedAction(next ? "approve" : undefined)}
                    onConfirm={p.onApprove}
                    resetKey={p.approveKey ?? p.denyKey}
                />
            ) : (
                <ActionBtn active disabled={p.busy} label="Approve" onClick={p.onApprove} />
            )}
            <InlineConfirmButton
                armed={armedAction === "deny"}
                disabled={p.busy}
                isBusy={p.action.busyKey === p.denyKey}
                label="Deny"
                onArmedChange={(next) => setArmedAction(next ? "deny" : undefined)}
                onConfirm={p.onDeny}
                resetKey={p.denyKey}
            />
        </Row>
    );
}

export const OnDemandRuntimeHint = (p: { command: string; prefix?: string; suffix?: string }) => (
    <>
        {p.prefix ?? "Runtime: "}
        <code>{p.command}</code>{" "}
        <CopyButton className="explorer-meta-copy" label="Copy" value={p.command} />
        {p.suffix ?? null}
    </>
);

export const SecretSlotsTable = (p: {
    disabled?: boolean;
    items: readonly Record<string, JsonValue>[];
    onConfigure(slot: { key: string; scope: string; visibility?: string }): void;
    scopeFor(slot: Record<string, JsonValue>): string;
    showScope?: boolean;
}) => (
    <DataTable
        cells={(slot) => {
            const key = str(slot.key, "");
            const scope = p.scopeFor(slot);
            const configured = slot.configured === true;
            return [
                p.showScope ? (
                    <CellStack mono primary={key} secondary={scope} secondaryMono />
                ) : (
                    ["mono", key]
                ),
                ["muted", `${str(slot.summary)}${slot.optional === true ? " (optional)" : ""}`],
                <StatusTag
                    label={configured ? "configured" : "missing"}
                    status={configured ? "active" : slot.optional === true ? "neutral" : "warn"}
                />,
                <ActionBtn
                    disabled={p.disabled}
                    label={configured ? "Update" : "Configure"}
                    onClick={() =>
                        p.onConfigure({ key, scope, visibility: optStr(slot.visibility) })
                    }
                />,
            ];
        }}
        columns={
            p.showScope ? "Extension / Key|Purpose|Status|Action" : "Key|Summary|Status|Action"
        }
        items={p.items}
        keyOf={(slot) => `${p.scopeFor(slot)}:${str(slot.key, "")}`}
    />
);

export function ContextSecretsEditor(p: {
    ctxId: string;
    emptyMessage: string;
    onReload(): Promise<void>;
    path: string;
    rpc: ReturnType<typeof useRpcActions>;
    secrets: readonly Record<string, JsonValue>[];
    submitLabel: string;
}) {
    const { reset, setField, values: v } = useFormState({ key: "", ttl: "", val: "" });
    const sec = p.rpc.on(p.path, { reload: p.onReload });
    const ttlSec = parsePositiveInt(v.ttl);
    return (
        <>
            <Row>
                <InlineFields
                    fields={[
                        ["key", "Context secret key", { placeholder: "KEY" }],
                        [
                            "val",
                            "Context secret value",
                            { placeholder: "Secret value", type: "password" },
                        ],
                        [
                            "ttl",
                            "Context secret TTL",
                            { placeholder: "TTL sec", type: "number", width: "100px" },
                        ],
                    ]}
                    onChange={setField}
                    values={v}
                />
                {sec.btn(
                    `ctx-sec-set:${p.ctxId}`,
                    p.submitLabel,
                    "set",
                    {
                        bytesBase64: encodeUtf8Base64(v.val),
                        ctxId: p.ctxId,
                        key: v.key.trim(),
                        ...(ttlSec !== undefined ? { ttlSec } : {}),
                    },
                    {
                        disabled: !v.key.trim() || !v.val,
                        notice: `Stored context secret ${v.key.trim()}.`,
                        onDone: () => reset(),
                    },
                )}
            </Row>
            <DataTable
                cells={(item) => {
                    const k = str(item.key, "");
                    const exp = maybeLocalTime(
                        typeof item.expiresAt === "string" ? item.expiresAt : item.expiresAtMs,
                    );
                    return [
                        ["mono", k],
                        ["muted", str(item.source)],
                        ["muted", exp?.short ?? "—"],
                        sec.confirm(
                            `ctxdel:${k}`,
                            "Delete",
                            "delete",
                            { ctxId: p.ctxId, key: k },
                            { notice: `Deleted context secret ${k}.` },
                        ),
                    ];
                }}
                columns="Key|Source|Expires|Action"
                empty={p.emptyMessage}
                items={p.secrets}
                keyOf={(item) => str(item.key, "")}
            />
        </>
    );
}
