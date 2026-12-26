import {
    evalUiExpr,
    evalUiVisible,
    interpolateUiText,
    resolveUiActionValue,
} from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import {
    Component,
    Fragment,
    memo,
    useEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from "react";
import { t, useI18n } from "../../lib/i18n.js";
import "../../styles/transcript.css";
import type { BadgeVariant } from "../ui/Badge.js";
import * as Ic from "../ui/Icons.js";
import { CopyButton, Tag } from "../ui/Primitives.js";
import { HighlightedCode } from "./MarkdownView.js";

export interface UiRenderViewProps {
    item: C.UiRenderStepItem;
    highlighted?: boolean;
    onSendPrompt?: (prompt: string) => void;
    onOpenFile?: (path: string, line?: number) => void;
    onRunCommand?: (command: string) => void;
}

const stateCache = new Map<string, C.UiStateMap>();
const touchCache = (id: string, next: C.UiStateMap) => {
    stateCache.delete(id);
    stateCache.set(id, next);
    if (stateCache.size > 200) stateCache.delete(stateCache.keys().next().value!);
};
const initState = (id: string, def?: C.UiStateMap): C.UiStateMap => {
    const c = stateCache.get(id);
    const merged = c ? (def ? { ...def, ...c } : c) : { ...(def ?? {}) };
    touchCache(id, merged);
    return merged;
};
export const clearUiRenderStateCache = (): void => stateCache.clear();

const TONE_BADGE: Record<C.UiTone, BadgeVariant> = {
    default: "neutral",
    muted: "neutral",
    info: "blue",
    accent: "violet",
    success: "emerald",
    warn: "amber",
    danger: "rose",
};
const COLORS = [
    "var(--accent-blue)",
    "var(--accent-emerald)",
    "var(--accent-amber)",
    "var(--accent-violet)",
    "var(--accent-rose)",
    "#06b6d4",
];
const THEME_VARS =
    "--bg-canvas --bg-panel --bg-card --bg-elevated --bg-input --bg-code --border-hairline --border-subtle --border-strong --text-primary --text-secondary --text-muted --accent-blue --accent-emerald --accent-amber --accent-rose --accent-violet --font-sans --font-mono --radius-sm --radius-md".split(
        " ",
    );
const errNode = () => (
    <span className="uir-node-error" data-testid="uir-node-error">
        {t("Unable to render element")}
    </span>
);

const isSafeSrc = (u: string): boolean => {
    const t = u.trim();
    if (!t || /^(?:javascript|vbscript):/iu.test(t)) return false;
    if (
        (t.startsWith("/") && !t.startsWith("//")) ||
        /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|svg\+xml);base64,/iu.test(t)
    )
        return true;
    try {
        return /^https?:$/u.test(new URL(t).protocol);
    } catch {
        return false;
    }
};

function renderInline(text: string): ReactNode[] {
    const out: ReactNode[] = [];
    const rx = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\))/gu;
    let last = 0,
        i = 0;
    for (let m = rx.exec(text); m; m = rx.exec(text)) {
        if (m.index > last) out.push(text.slice(last, m.index));
        const tok = m[0],
            k = `m-${i++}`;
        out.push(
            tok.startsWith("`") ? (
                <code key={k} className="md-inline-code">
                    {tok.slice(1, -1)}
                </code>
            ) : tok.startsWith("**") ? (
                <strong key={k}>{tok.slice(2, -2)}</strong>
            ) : tok.startsWith("*") ? (
                <em key={k}>{tok.slice(1, -1)}</em>
            ) : (
                <a key={k} href={m[3]} target="_blank" rel="noreferrer noopener">
                    {m[2]}
                </a>
            ),
        );
        last = rx.lastIndex;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
}

class NodeBoundary extends Component<{ children: ReactNode }, { err: boolean }> {
    state = { err: false };
    static getDerivedStateFromError = () => ({ err: true });
    componentDidCatch() {}
    render() {
        return this.state.err ? errNode() : this.props.children;
    }
}

const isPrim = (v: unknown): v is string | number | boolean =>
    typeof v === "string" || typeof v === "number" || typeof v === "boolean";

function bindRepeat(
    base: Readonly<C.UiStateMap>,
    el: C.JsonValue,
    asKey: string,
    idx: number,
): C.UiStateMap {
    const next: C.UiStateMap = { ...base, $index: idx };
    if (isPrim(el)) next[asKey] = el;
    else if (el && typeof el === "object" && !Array.isArray(el))
        for (const [k, v] of Object.entries(el)) if (isPrim(v)) next[`${asKey}.${k}`] = v;
    return next;
}

const readThemeCss = (): string => {
    if (typeof window === "undefined" || typeof document === "undefined") return "";
    const cs = getComputedStyle(document.documentElement);
    const scheme =
        document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
    return `:root{color-scheme:${scheme};${THEME_VARS.map((v) => `${v}:${cs.getPropertyValue(v).trim() || "inherit"};`).join("")}}`;
};

export function SandboxVisual({
    node,
    idKey,
    onSendPrompt,
}: {
    node: Extract<C.UiNode, { type: "html" | "svg" }>;
    idKey: string;
    onSendPrompt?: (p: string) => void;
}) {
    const ref = useRef<HTMLIFrameElement | null>(null);
    const [h, setH] = useState(node.height ?? 180);
    const [css, setCss] = useState(readThemeCss);
    useEffect(() => {
        if (typeof MutationObserver === "undefined") return;
        const obs = new MutationObserver(() => setCss(readThemeCss()));
        obs.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ["data-theme"],
        });
        return () => obs.disconnect();
    }, []);
    useEffect(() => {
        const onMsg = (e: MessageEvent) => {
            const d = e.data as {
                type?: string;
                id?: string;
                height?: number;
                prompt?: string;
            } | null;
            if (e.source !== ref.current?.contentWindow || d?.id !== idKey) return;
            if (
                d.type === "uir:height" &&
                typeof d.height === "number" &&
                Number.isFinite(d.height)
            )
                setH(Math.max(48, Math.min(720, Math.ceil(d.height))));
            else if (d.type === "uir:send" && typeof d.prompt === "string" && d.prompt.trim())
                onSendPrompt?.(d.prompt.trim());
        };
        window.addEventListener("message", onMsg);
        return () => window.removeEventListener("message", onMsg);
    }, [idKey, onSendPrompt]);
    const srcDoc = useMemo(() => {
        const body =
            node.type === "svg" ? `<div class="uir-svg-wrap">${node.content}</div>` : node.content;
        return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: https:;"><style>${css}*{box-sizing:border-box}body{margin:0;padding:8px;background:transparent;color:var(--text-primary);font:13px/1.45 var(--font-sans)}svg{max-width:100%;height:auto}.uir-svg-wrap{display:flex;justify-content:center}</style></head><body>${body}<script>(function(){var id=${JSON.stringify(idKey)},t=0;document.addEventListener('click',function(){t=Date.now()},true);window.harnessSend=function(p){if(typeof p==='string'&&p.trim()&&Date.now()-t<1000)parent.postMessage({type:'uir:send',id:id,prompt:p},'*')};function r(){parent.postMessage({type:'uir:height',id:id,height:document.documentElement.scrollHeight},'*')}if(typeof ResizeObserver!=='undefined')new ResizeObserver(r).observe(document.body);window.addEventListener('load',r);setTimeout(r,30)})();</script></body></html>`;
    }, [idKey, node.type, node.content, css]);
    return (
        <div className="uir-sandbox-wrap">
            {node.title && <div className="uir-sandbox-title">{node.title}</div>}
            <iframe
                ref={ref}
                className="uir-sandbox-frame"
                title={node.title ?? "Interactive visual"}
                sandbox="allow-scripts"
                srcDoc={srcDoc}
                style={{ height: h }}
            />
        </div>
    );
}

function UiTable({
    node,
    state,
}: {
    node: Extract<C.UiNode, { type: "table" }>;
    state: Readonly<C.UiStateMap>;
}) {
    const { t } = useI18n();
    const [q, setQ] = useState("");
    const [sort, setSort] = useState<{ idx: number; key: string; dir: 1 | -1 } | undefined>();
    const sortable = node.sortable !== false;
    const cols = useMemo(
        () =>
            (Array.isArray(node.columns) ? node.columns : []).map(
                (c: unknown, i): Extract<C.UiNode, { type: "table" }>["columns"][number] =>
                    typeof c === "string"
                        ? { key: String(i), label: c }
                        : (c as Extract<C.UiNode, { type: "table" }>["columns"][number]),
            ),
        [node.columns],
    );
    const rawRows = useMemo(() => (Array.isArray(node.rows) ? node.rows : []), [node.rows]);
    const valAt = (r: unknown, key: string, idx: number): C.JsonValue | undefined =>
        Array.isArray(r)
            ? (r[idx] as C.JsonValue)
            : (r as Record<string, C.JsonValue> | null)?.[key];
    const cell = (v: C.JsonValue | undefined) =>
        v == null ? "" : interpolateUiText(String(v), state);
    const rows = useMemo(() => {
        const needle = q.trim().toLowerCase();
        const out = needle
            ? rawRows.filter((r) =>
                  cols.some((c, ci) =>
                      cell(valAt(r, c.key, ci))
                          .toLowerCase()
                          .includes(needle),
                  ),
              )
            : [...rawRows];
        if (sort)
            out.sort((a, b) => {
                const av = valAt(a, sort.key, sort.idx),
                    bv = valAt(b, sort.key, sort.idx);
                return (
                    (typeof av === "number" && typeof bv === "number"
                        ? av - bv
                        : cell(av).localeCompare(cell(bv))) * sort.dir
                );
            });
        return out;
    }, [rawRows, cols, q, sort, state]);
    return (
        <div className="uir-table-wrap">
            {node.searchable && (
                <input
                    type="search"
                    className="ui-input ui-input--sm uir-table-search"
                    aria-label="Filter table"
                    placeholder={t("Filter rows...")}
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                />
            )}
            <div className="uir-table-scroll">
                <table className="uir-table">
                    <thead>
                        <tr>
                            {cols.map((c, ci) => (
                                <th
                                    key={c.key}
                                    style={{ textAlign: c.align ?? "left" }}
                                    className={sortable ? "uir-th--sortable" : undefined}
                                    onClick={
                                        sortable
                                            ? () =>
                                                  setSort((p) =>
                                                      p && p.key === c.key
                                                          ? {
                                                                idx: ci,
                                                                key: c.key,
                                                                dir: p.dir === 1 ? -1 : 1,
                                                            }
                                                          : { idx: ci, key: c.key, dir: 1 },
                                                  )
                                            : undefined
                                    }
                                >
                                    {c.label}
                                    {sort && sort.key === c.key && (sort.dir === 1 ? " ▲" : " ▼")}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map((r, ri) => (
                            <tr key={ri}>
                                {cols.map((c, ci) => {
                                    const t = cell(valAt(r, c.key, ci));
                                    return (
                                        <td key={c.key} style={{ textAlign: c.align ?? "left" }}>
                                            {c.badge ? <Tag>{t}</Tag> : t}
                                        </td>
                                    );
                                })}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}

function UiChart({ node }: { node: Extract<C.UiNode, { type: "chart" }> }) {
    const [tip, setTip] = useState<{ label: string; value: string } | null>(null);
    const unit = node.unit ?? "",
        labels = node.labels ?? [],
        isPie = node.chartType === "pie" || node.chartType === "donut";
    const col = (s: { color?: string }, i: number) => s.color || COLORS[i % COLORS.length]!;
    const hover = (label: string, v: number) => ({
        onMouseEnter: () => setTip({ label, value: `${v}${unit}` }),
        onMouseLeave: () => setTip(null),
    });
    const legend = (items: { color: string; text: string }[], colDir?: boolean) => (
        <div className={`uir-chart-legend${colDir ? " uir-chart-legend--col" : ""}`}>
            {items.map((it, i) => (
                <span key={i} className="uir-legend-item">
                    <span className="uir-legend-dot" style={{ background: it.color }} />
                    <span>{it.text}</span>
                </span>
            ))}
        </div>
    );

    if (isPie) {
        const vals = node.series[0]?.values ?? [],
            total = vals.reduce((a, b) => a + Math.max(0, b), 0) || 1;
        const r = 72,
            ir = node.chartType === "donut" ? 40 : 0;
        let a = -Math.PI / 2;
        const pt = (rad: number, ang: number) =>
            `${90 + rad * Math.cos(ang)},${90 + rad * Math.sin(ang)}`;
        const slices = vals.map((v, i) => {
            const f = Math.max(0, v) / total,
                a1 = a,
                a2 = (a += f * Math.PI * 2),
                lg = f > 0.5 ? 1 : 0;
            const d = ir
                ? `M${pt(r, a1)} A${r},${r} 0 ${lg},1 ${pt(r, a2)} L${pt(ir, a2)} A${ir},${ir} 0 ${lg},0 ${pt(ir, a1)} Z`
                : `M90,90 L${pt(r, a1)} A${r},${r} 0 ${lg},1 ${pt(r, a2)} Z`;
            return { d, v, lbl: labels[i] ?? `#${i + 1}`, color: COLORS[i % COLORS.length]! };
        });
        return (
            <div className="uir-chart" data-testid="uir-chart">
                {node.title && <div className="uir-chart-title">{node.title}</div>}
                <div className="uir-pie-layout">
                    <svg
                        viewBox="0 0 180 180"
                        className="uir-pie-svg"
                        role="img"
                        aria-label={node.title ?? "Chart"}
                    >
                        {slices.map((s, i) => (
                            <path key={i} d={s.d} fill={s.color} {...hover(s.lbl, s.v)} />
                        ))}
                    </svg>
                    {legend(
                        slices.map((s) => ({ color: s.color, text: `${s.lbl}: ${s.v}${unit}` })),
                        true,
                    )}
                </div>
                {tip && (
                    <div className="uir-chart-tip">
                        {tip.label}: <strong>{tip.value}</strong>
                    </div>
                )}
            </div>
        );
    }

    const W = 420,
        H = 180,
        P = { l: 36, r: 12, t: 12, b: 26 },
        cw = W - P.l - P.r,
        ch = H - P.t - P.b;
    const maxLen = Math.max(1, labels.length, ...node.series.map((s) => s.values.length));
    const all = node.series.flatMap((s) => s.values);
    const maxV = all.length ? Math.max(...all, 0) : 1,
        minV = all.length ? Math.min(...all, 0) : 0,
        span = maxV - minV || 1;
    const yAt = (v: number) => P.t + ch - ((v - minV) / span) * ch;
    const xAt = (i: number) => P.l + (maxLen === 1 ? cw / 2 : (i / (maxLen - 1)) * cw);
    const baseY = yAt(Math.max(0, minV));
    const gw = cw / maxLen,
        bw = Math.max(4, (gw * 0.72) / Math.max(1, node.series.length));

    return (
        <div className="uir-chart" data-testid="uir-chart">
            {node.title && <div className="uir-chart-title">{node.title}</div>}
            <svg
                viewBox={`0 0 ${W} ${H}`}
                className="uir-chart-svg"
                role="img"
                aria-label={node.title ?? "Chart"}
            >
                {[0, 0.5, 1].map((t) => {
                    const y = P.t + ch * (1 - t);
                    return (
                        <g key={t}>
                            <line
                                x1={P.l}
                                x2={W - P.r}
                                y1={y}
                                y2={y}
                                stroke="var(--border-hairline)"
                            />
                            <text x={P.l - 4} y={y + 3} textAnchor="end" className="uir-axis-lbl">
                                {Math.round((minV + span * t) * 10) / 10}
                            </text>
                        </g>
                    );
                })}
                {node.series.map((s, si) => {
                    const c = col(s, si);
                    if (node.chartType === "bar")
                        return s.values.map((v, vi) => (
                            <rect
                                key={`${si}-${vi}`}
                                x={P.l + vi * gw + gw * 0.14 + si * bw}
                                y={Math.min(yAt(v), baseY)}
                                width={bw - 1}
                                height={Math.max(1, Math.abs(baseY - yAt(v)))}
                                rx={2}
                                fill={c}
                                {...hover(`${s.name} · ${labels[vi] ?? vi + 1}`, v)}
                            />
                        ));
                    const pts = s.values.map((v, vi) => `${xAt(vi)},${yAt(v)}`).join(" ");
                    return (
                        <g key={si}>
                            {node.chartType === "area" && s.values.length > 1 && (
                                <polygon
                                    points={`${xAt(0)},${baseY} ${pts} ${xAt(s.values.length - 1)},${baseY}`}
                                    fill={c}
                                    fillOpacity={0.18}
                                />
                            )}
                            {node.chartType !== "scatter" && (
                                <polyline fill="none" stroke={c} strokeWidth={2} points={pts} />
                            )}
                            {s.values.map((v, vi) => (
                                <circle
                                    key={vi}
                                    cx={xAt(vi)}
                                    cy={yAt(v)}
                                    r={node.chartType === "scatter" ? 4 : 3}
                                    fill={c}
                                    fillOpacity={node.chartType === "scatter" ? 0.85 : 1}
                                    {...hover(`${s.name} · ${labels[vi] ?? vi + 1}`, v)}
                                />
                            ))}
                        </g>
                    );
                })}
                {labels.map((l, i) => (
                    <text
                        key={i}
                        x={node.chartType === "bar" ? P.l + (i + 0.5) * gw : xAt(i)}
                        y={H - 6}
                        textAnchor="middle"
                        className="uir-axis-lbl"
                    >
                        {l.length > 10 ? `${l.slice(0, 9)}…` : l}
                    </text>
                ))}
            </svg>
            <div className="uir-chart-footer">
                {legend(node.series.map((s, si) => ({ color: col(s, si), text: s.name })))}
                {tip && (
                    <span className="uir-chart-tip tabular-nums">
                        {tip.label}: <strong>{tip.value}</strong>
                    </span>
                )}
            </div>
        </div>
    );
}

function UiTabs({
    node,
    renderChild,
}: {
    node: Extract<C.UiNode, { type: "tabs" }>;
    renderChild: (c: C.UiNode, k: string) => ReactNode;
}) {
    const [active, setActive] = useState(node.defaultTab ?? node.tabs[0]?.id ?? "");
    const cur = node.tabs.find((t) => t.id === active) ?? node.tabs[0];
    return (
        <div className="uir-tabs">
            <div className="uir-tabs-bar" role="tablist">
                {node.tabs.map((t) => (
                    <button
                        key={t.id}
                        type="button"
                        role="tab"
                        aria-selected={cur?.id === t.id}
                        className={`uir-tab-btn${cur?.id === t.id ? " uir-tab-btn--active" : ""}`}
                        onClick={() => setActive(t.id)}
                    >
                        {t.label}
                    </button>
                ))}
            </div>
            <div className="uir-tabs-body">
                {cur?.children.map((c, i) => renderChild(c, `${cur.id}-${i}`))}
            </div>
        </div>
    );
}

function UiCollapsible({
    node,
    title,
    renderChild,
}: {
    node: Extract<C.UiNode, { type: "collapsible" }>;
    title: string;
    renderChild: (c: C.UiNode, k: string) => ReactNode;
}) {
    const [open, setOpen] = useState(Boolean(node.defaultOpen));
    return (
        <div className="uir-collapsible">
            <button
                type="button"
                className="uir-collapsible-btn"
                aria-expanded={open}
                onClick={() => setOpen((p) => !p)}
            >
                <Ic.ChevronRightIcon
                    size={12}
                    className={`chevron-rot${open ? " chevron-rot--open" : ""}`}
                />
                <span>{title}</span>
            </button>
            {open && (
                <div className="uir-collapsible-body">
                    {node.children.map((c, i) => renderChild(c, `col-${i}`))}
                </div>
            )}
        </div>
    );
}

const TREND_ARROW: Record<string, string> = { up: "↑", down: "↓", flat: "→" };

export const UiRenderView = memo(function UiRenderView({
    item,
    highlighted = false,
    onSendPrompt,
}: UiRenderViewProps) {
    const { t } = useI18n();
    const { spec } = item;
    const [state, setState] = useState<C.UiStateMap>(() => initState(item.id, spec.state));

    useEffect(() => {
        setState((prev) => {
            const base = stateCache.get(item.id) ?? prev;
            if (!spec.state) return base;
            const next = { ...base };
            let changed = false;
            for (const [k, v] of Object.entries(spec.state))
                if (!Object.hasOwn(next, k)) {
                    next[k] = v;
                    changed = true;
                }
            if (changed) touchCache(item.id, next);
            return changed ? next : base;
        });
    }, [item.id, spec.state]);

    const setKey = (k: string, v: C.UiStateValue) =>
        setState((p) => {
            const n = { ...p, [k]: v };
            touchCache(item.id, n);
            return n;
        });
    const runAction = (action: C.UiAction, local: Readonly<C.UiStateMap>) => {
        if (action.type === "set") {
            const v = resolveUiActionValue(action.value, action.expr, local);
            if (v !== undefined) setKey(action.key, v);
        } else if (action.type === "reset") {
            const reset = { ...(spec.state ?? {}) };
            touchCache(item.id, reset);
            setState(reset);
        } else {
            const text = interpolateUiText(action.prompt, local).trim();
            if (text) onSendPrompt?.(text);
        }
    };

    const renderNode = (
        node: C.UiNode,
        key: string,
        local: Readonly<C.UiStateMap>,
        depth = 0,
    ): ReactNode => {
        if (!node || typeof node !== "object" || depth > 16) return null;
        if (node.repeat && Array.isArray(node.repeat.items)) {
            const { repeat, ...rest } = node;
            const asKey = repeat.as?.trim() || "$item";
            return (
                <Fragment key={key}>
                    {repeat.items.map((el, idx) =>
                        renderNode(
                            rest as C.UiNode,
                            `${key}-r${idx}`,
                            bindRepeat(local, el, asKey, idx),
                            depth + 1,
                        ),
                    )}
                </Fragment>
            );
        }
        return evalUiVisible(node.visible, local) ? (
            <NodeBoundary key={key}>{renderInner(node, key, local, depth)}</NodeBoundary>
        ) : null;
    };

    const renderInner = (
        node: C.UiNode,
        key: string,
        local: Readonly<C.UiStateMap>,
        depth: number,
    ): ReactNode => {
        try {
            const raw = node as unknown as Record<string, unknown>;
            const txt = (s?: unknown) =>
                s === undefined || s === null ? "" : interpolateUiText(String(s), local);
            const copy = () => txt(raw.text ?? raw.label ?? raw.content ?? "");
            const kids = (list?: readonly C.UiNode[]) =>
                list?.map((c, i) => renderNode(c, `${key}-${i}`, local, depth + 1));
            switch (node.type) {
                case "box": {
                    const dir =
                        raw.direction === "row" || raw.direction === "horizontal" ? "row" : "col";
                    const gap = raw.gap,
                        pad = raw.pad;
                    const cls = [
                        "uir-box",
                        `uir-dir-${dir}`,
                        typeof gap === "number" ? "" : `uir-gap-${gap ?? "sm"}`,
                        typeof pad === "string" && pad !== "none" && `uir-pad-${pad}`,
                        node.align && `uir-align-${node.align}`,
                        node.justify && `uir-justify-${node.justify}`,
                        node.wrap && "uir-wrap",
                        node.tone && node.tone !== "default" && `uir-tone-${node.tone}`,
                        node.border && "uir-border",
                    ]
                        .filter(Boolean)
                        .join(" ");
                    const style =
                        typeof gap === "number" || typeof pad === "number"
                            ? {
                                  ...(typeof gap === "number" ? { gap } : {}),
                                  ...(typeof pad === "number" ? { padding: pad } : {}),
                              }
                            : undefined;
                    return (
                        <div className={cls} style={style}>
                            {kids(node.children)}
                        </div>
                    );
                }
                case "grid": {
                    const cols =
                        node.cols ?? (raw.columns as number | "auto" | undefined) ?? "auto";
                    const gap = raw.gap;
                    return (
                        <div
                            className={`uir-grid uir-grid-${cols}${typeof gap === "number" ? "" : ` uir-gap-${gap ?? "md"}`}`}
                            style={typeof gap === "number" ? { gap } : undefined}
                        >
                            {kids(node.children)}
                        </div>
                    );
                }
                case "tabs":
                    return (
                        <UiTabs
                            node={node}
                            renderChild={(c, k) => renderNode(c, `${key}-${k}`, local, depth + 1)}
                        />
                    );
                case "collapsible":
                    return (
                        <UiCollapsible
                            node={node}
                            title={txt(node.title)}
                            renderChild={(c, k) => renderNode(c, `${key}-${k}`, local, depth + 1)}
                        />
                    );
                case "heading":
                    return (
                        <div className="uir-heading-wrap">
                            <div className={`uir-heading uir-heading--${node.level ?? 2}`}>
                                {copy()}
                            </div>
                            {node.subtitle && (
                                <div className="uir-subtitle">{txt(node.subtitle)}</div>
                            )}
                        </div>
                    );
                case "text":
                    return (
                        <p
                            className={`uir-text uir-size-${node.size ?? "md"}${node.tone ? ` uir-text-${node.tone}` : ""}${node.mono ? " mono" : ""}`}
                        >
                            {renderInline(copy())}
                        </p>
                    );
                case "badge":
                    return <Tag variant={TONE_BADGE[node.tone ?? "default"]}>{copy()}</Tag>;
                case "callout":
                    return (
                        <div className={`uir-callout uir-tone-${node.tone ?? "info"}`}>
                            {node.title && (
                                <div className="uir-callout-title">{txt(node.title)}</div>
                            )}
                            <div className="uir-callout-body">{renderInline(copy())}</div>
                        </div>
                    );
                case "code":
                    return (
                        <div className="uir-code-wrap" dir="ltr">
                            <div className="uir-code-head">
                                <span className="mono">
                                    {node.language || (node.diff ? "diff" : "code")}
                                </span>
                                <CopyButton text={node.code} label={t("Copy")} />
                            </div>
                            <pre className="uir-code-pre">
                                {node.diff ? (
                                    node.code.split("\n").map((l, i) => (
                                        <div
                                            key={i}
                                            className={`tool-diff-line${l.startsWith("+") ? " tool-diff-line--add" : l.startsWith("-") ? " tool-diff-line--del" : l.startsWith("@@") ? " tool-diff-line--hunk" : ""}`}
                                        >
                                            {l || " "}
                                        </div>
                                    ))
                                ) : (
                                    <HighlightedCode
                                        content={node.code}
                                        lang={node.language ?? ""}
                                    />
                                )}
                            </pre>
                        </div>
                    );
                case "image":
                    return isSafeSrc(node.src) ? (
                        <figure className="uir-figure">
                            <img
                                src={node.src}
                                alt={txt(node.alt)}
                                className="uir-img"
                                loading="lazy"
                            />
                            {node.caption && (
                                <figcaption className="uir-caption">{txt(node.caption)}</figcaption>
                            )}
                        </figure>
                    ) : null;
                case "divider":
                    return <hr className="uir-divider" />;
                case "metric": {
                    const sp = node.sparkline,
                        arrow = node.trend ? (TREND_ARROW[node.trend] ?? "") : "";
                    const pts =
                        sp && sp.length > 1
                            ? sp
                                  .map(
                                      (v, i) =>
                                          `${(i / (sp.length - 1)) * 64},${20 - ((v - Math.min(...sp)) / (Math.max(...sp) - Math.min(...sp) || 1)) * 16}`,
                                  )
                                  .join(" ")
                            : undefined;
                    return (
                        <div className={`uir-metric${node.tone ? ` uir-tone-${node.tone}` : ""}`}>
                            <div className="uir-metric-label">{txt(node.label)}</div>
                            <div className="uir-metric-row">
                                <span className="uir-metric-val tabular-nums">
                                    {txt(node.value)}
                                </span>
                                {pts && (
                                    <svg
                                        className="uir-sparkline"
                                        viewBox="0 0 64 22"
                                        aria-hidden="true"
                                    >
                                        <polyline
                                            fill="none"
                                            stroke="currentColor"
                                            strokeWidth={1.6}
                                            points={pts}
                                        />
                                    </svg>
                                )}
                            </div>
                            {(node.delta || arrow) && (
                                <div
                                    className={`uir-metric-delta uir-trend-${node.trend ?? "flat"} tabular-nums`}
                                >
                                    {arrow} {txt(node.delta)}
                                </div>
                            )}
                        </div>
                    );
                }
                case "table":
                    return <UiTable node={node} state={local} />;
                case "chart":
                    return <UiChart node={node} />;
                case "progress": {
                    const max = node.max ?? 100;
                    const raw =
                        typeof node.value === "number"
                            ? node.value
                            : Number(
                                  node.value.includes("{{")
                                      ? interpolateUiText(node.value, local)
                                      : evalUiExpr(node.value, local),
                              ) || 0;
                    const pct = Math.max(0, Math.min(100, (raw / (max || 1)) * 100));
                    const segT =
                        node.segments?.reduce((a, b) => a + Math.max(0, b.value), 0) || max || 1;
                    return (
                        <div className="uir-progress">
                            {node.label && (
                                <div className="uir-progress-head">
                                    <span>{txt(node.label)}</span>
                                    {!node.segments && (
                                        <span className="mono tabular-nums">
                                            {Math.round(pct)}%
                                        </span>
                                    )}
                                </div>
                            )}
                            <div className="uir-progress-track">
                                {node.segments ? (
                                    node.segments.map((s, i) => (
                                        <div
                                            key={i}
                                            className={`uir-progress-fill uir-fill-${s.tone ?? "accent"}`}
                                            style={{
                                                width: `${(Math.max(0, s.value) / segT) * 100}%`,
                                            }}
                                            title={`${s.label}: ${s.value}`}
                                        />
                                    ))
                                ) : (
                                    <div
                                        className={`uir-progress-fill uir-fill-${node.tone ?? "accent"}`}
                                        style={{ width: `${pct}%` }}
                                    />
                                )}
                            </div>
                        </div>
                    );
                }
                case "slider": {
                    const cur = Number(local[node.bind] ?? node.min);
                    return (
                        <label className="uir-ctrl">
                            <span className="uir-ctrl-head">
                                <span>{txt(node.label)}</span>
                                <span className="mono tabular-nums">
                                    {cur}
                                    {node.unit ?? ""}
                                </span>
                            </span>
                            <input
                                type="range"
                                className="uir-slider"
                                aria-label={txt(node.label)}
                                min={node.min}
                                max={node.max}
                                step={node.step ?? 1}
                                value={Number.isFinite(cur) ? cur : node.min}
                                onChange={(e) => setKey(node.bind, Number(e.target.value))}
                            />
                        </label>
                    );
                }
                case "input": {
                    const cur = String(local[node.bind] ?? "");
                    const onCh = (v: string) =>
                        setKey(
                            node.bind,
                            node.inputType === "number" ? (v === "" ? "" : Number(v)) : v,
                        );
                    return (
                        <label className="uir-ctrl">
                            {node.label && (
                                <span className="uir-ctrl-label">{txt(node.label)}</span>
                            )}
                            {node.multiline ? (
                                <textarea
                                    className="ui-textarea uir-input"
                                    rows={3}
                                    placeholder={node.placeholder}
                                    value={cur}
                                    onChange={(e) => onCh(e.target.value)}
                                />
                            ) : (
                                <input
                                    type={node.inputType ?? "text"}
                                    className="ui-input ui-input--sm uir-input"
                                    placeholder={node.placeholder}
                                    value={cur}
                                    onChange={(e) => onCh(e.target.value)}
                                />
                            )}
                        </label>
                    );
                }
                case "select": {
                    const cur = String(local[node.bind] ?? node.options[0]?.value ?? "");
                    return (
                        <div className="uir-ctrl">
                            {node.label && (
                                <span className="uir-ctrl-label">{txt(node.label)}</span>
                            )}
                            {node.variant === "segmented" ? (
                                <div
                                    className="segmented-control"
                                    role="group"
                                    aria-label={node.label ?? node.bind}
                                >
                                    {node.options.map((o) => (
                                        <button
                                            key={o.value}
                                            type="button"
                                            aria-pressed={cur === o.value}
                                            className={`segmented-btn${cur === o.value ? " segmented-btn--active" : ""}`}
                                            onClick={() => setKey(node.bind, o.value)}
                                        >
                                            {o.label}
                                        </button>
                                    ))}
                                </div>
                            ) : (
                                <select
                                    className="ui-input ui-input--sm uir-select"
                                    aria-label={node.label ?? node.bind}
                                    value={cur}
                                    onChange={(e) => setKey(node.bind, e.target.value)}
                                >
                                    {node.options.map((o) => (
                                        <option key={o.value} value={o.value}>
                                            {o.label}
                                        </option>
                                    ))}
                                </select>
                            )}
                        </div>
                    );
                }
                case "checkbox": {
                    const checked = Boolean(local[node.bind]);
                    return node.variant === "toggle" ? (
                        <button
                            type="button"
                            role="switch"
                            aria-checked={checked}
                            className={`uir-toggle-row${checked ? " uir-toggle-row--on" : ""}`}
                            onClick={() => setKey(node.bind, !checked)}
                        >
                            <span>{txt(node.label)}</span>
                            <span className="uir-toggle-track" aria-hidden="true">
                                <span className="uir-toggle-thumb" />
                            </span>
                        </button>
                    ) : (
                        <label className="uir-check-row">
                            <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => setKey(node.bind, e.target.checked)}
                            />
                            <span>{txt(node.label)}</span>
                        </label>
                    );
                }
                case "button":
                    return (
                        <button
                            type="button"
                            className={`ui-btn ui-btn--${node.variant ?? "secondary"} ui-btn--sm`}
                            onClick={() => runAction(node.action, local)}
                        >
                            {txt(raw.label ?? raw.text ?? "Action")}
                        </button>
                    );
                case "html":
                case "svg":
                    return (
                        <SandboxVisual
                            node={node}
                            idKey={`${item.id}-${key}`}
                            onSendPrompt={onSendPrompt}
                        />
                    );
                default:
                    return (
                        <span className="uir-node-error" data-testid="uir-node-error">
                            {t("Unsupported widget")}
                        </span>
                    );
            }
        } catch {
            return errNode();
        }
    };

    return (
        <div
            className={`uir-card${highlighted ? " step-item--highlighted" : ""}`}
            data-item-id={item.id}
            data-testid="ui-render-card"
        >
            {(spec.title || spec.summary) && (
                <div className="uir-card-header">
                    {spec.title && (
                        <div className="uir-card-title">{interpolateUiText(spec.title, state)}</div>
                    )}
                    {spec.summary && (
                        <div className="uir-card-summary">
                            {interpolateUiText(spec.summary, state)}
                        </div>
                    )}
                </div>
            )}
            <div className="uir-card-body">{renderNode(spec.root, "root", state, 0)}</div>
        </div>
    );
});
