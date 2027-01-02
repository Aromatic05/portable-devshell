import {
    evaluateUiExpr,
    interpolateUiText,
    type JsonObject,
} from "@portable-devshell/harness-contracts";
import { useState, type CSSProperties, type ReactNode } from "react";

import { useI18n } from "../../context/HarnessContext.js";
import { sanitizeHtml } from "../../lib/markdown.js";
import styles from "../../styles/Chat.module.css";
import { RenderErrorBoundary } from "../ui/RenderErrorBoundary.js";
import { MarkdownView } from "./MarkdownView.js";

type AnyRec = Record<string, unknown>;
const isRec = (v: unknown): v is AnyRec => typeof v === "object" && v !== null && !Array.isArray(v);
const asStr = (v: unknown): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;
const asNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;

const GAP_PX: Readonly<Record<string, number>> = { none: 0, xs: 4, sm: 8, md: 12, lg: 16 };
const toPx = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v)
        ? Math.max(0, Math.min(48, v))
        : typeof v === "string"
          ? GAP_PX[v]
          : undefined;

const TONE_CLASS: Readonly<Record<string, string>> = {
    info: styles.uiToneInfo ?? "",
    accent: styles.uiToneAccent ?? styles.uiToneInfo ?? "",
    success: styles.uiToneSuccess ?? "",
    warn: styles.uiToneWarning ?? "",
    warning: styles.uiToneWarning ?? "",
    danger: styles.uiToneDanger ?? "",
};
const TREND_ARROW: Readonly<Record<string, string>> = { up: "↑", down: "↓", flat: "→" };
const SAFE_IMG_RE =
    /^(?:https?:\/\/|\/(?!\/)|data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,)/iu;
const SAFE_CSS_COLOR_RE =
    /^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgb|rgba|hsl|hsla|oklch)\(\s*[0-9.,%\s/+-]+\s*\)|var\(--[a-z0-9-]+\)|[a-z]{3,20})$/iu;
const SAFE_ALIGN_ITEMS = new Set([
    "flex-start",
    "flex-end",
    "center",
    "stretch",
    "baseline",
    "start",
    "end",
]);
const SAFE_JUSTIFY_CONTENT = new Set([
    "flex-start",
    "flex-end",
    "center",
    "space-between",
    "space-around",
    "space-evenly",
    "start",
    "end",
]);
const SAFE_TEXT_ALIGN = new Set(["left", "center", "right"]);

function sanitizeCssColor(raw?: string): string | undefined {
    const trimmed = raw?.trim();
    return trimmed && SAFE_CSS_COLOR_RE.test(trimmed) ? trimmed : undefined;
}
function allowCss(raw: unknown, allowed: ReadonlySet<string>): string | undefined {
    const v = asStr(raw);
    return v && allowed.has(v) ? v : undefined;
}
const BAR_COLORS = [
    "var(--accent-blue)",
    "var(--accent-emerald)",
    "var(--accent-violet)",
    "var(--accent-amber)",
    "var(--accent-rose)",
] as const;

interface ChartPoint {
    readonly label: string;
    readonly value: number;
    readonly color?: string;
}

function parseNum(v: unknown, data: JsonObject): number | undefined {
    if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
    if (typeof v !== "string") return undefined;
    const m = /^[-+]?(?:\d+\.?\d*|\.\d+)/u.exec(
        interpolateUiText(v, data)
            .trim()
            .replace(/,/gu, "")
            .replace(/^[$€£¥~≈+\s]+/u, ""),
    );
    const n = m ? Number(m[0]) : Number.NaN;
    return Number.isFinite(n) ? n : undefined;
}

function extractChartPoints(raw: AnyRec, data: JsonObject): readonly ChartPoint[] {
    const interp = (s: unknown) => (s == null ? "" : interpolateUiText(String(s), data));
    const labels = ([raw.labels, raw.categories, raw.xLabels].find(Array.isArray) ?? []).map(
        interp,
    );
    const xKey = asStr(raw.xKey);
    const yKey = asStr(raw.yKey);
    const pts: ChartPoint[] = [];

    const pushFromList = (list: readonly unknown[], prefix?: string, color?: string) => {
        list.forEach((el, idx) => {
            if (isRec(el)) {
                const lk =
                    (xKey && el[xKey] != null ? xKey : undefined) ??
                    ["label", "name", "x", "category", "key", "title"].find((k) => el[k] != null);
                const vk =
                    (yKey && el[yKey] != null ? yKey : undefined) ??
                    ["value", "y", "count", "amount", "score", "val"].find((k) => el[k] != null);
                const n = vk ? parseNum(el[vk], data) : undefined;
                if (n === undefined) return;
                const base = lk ? interp(el[lk]) : labels[idx] || `#${idx + 1}`;
                pts.push({
                    label: prefix ? `${prefix} · ${base}` : base,
                    value: n,
                    ...(color || asStr(el.color) ? { color: color ?? asStr(el.color) } : {}),
                });
            } else {
                const n = parseNum(el, data);
                if (n === undefined) return;
                const base = labels[idx] || `#${idx + 1}`;
                pts.push({
                    label: prefix ? `${prefix} · ${base}` : base,
                    value: n,
                    ...(color ? { color } : {}),
                });
            }
        });
    };

    const rawSeries = Array.isArray(raw.series) ? raw.series : [];
    const nested = rawSeries.filter(
        (s): s is AnyRec => isRec(s) && [s.values, s.data, s.points, s.y].some(Array.isArray),
    );
    if (nested.length > 0) {
        const multi = nested.length > 1;
        nested.forEach((s, si) => {
            const arr = ([s.values, s.data, s.points, s.y].find(Array.isArray) ?? []) as unknown[];
            pushFromList(
                arr,
                multi ? interp(s.name ?? s.label ?? `S${si + 1}`) : undefined,
                asStr(s.color) ?? (multi ? BAR_COLORS[si % BAR_COLORS.length] : undefined),
            );
        });
    } else if (rawSeries.length > 0) {
        pushFromList(rawSeries);
    }
    if (pts.length === 0) {
        const flat = [raw.data, raw.values, raw.items, raw.bars].find(Array.isArray);
        if (flat) pushFromList(flat);
    }
    return pts;
}

function ChartNodeView({
    raw,
    data,
    badDataLabel,
}: {
    readonly raw: AnyRec;
    readonly data: JsonObject;
    readonly badDataLabel: string;
}) {
    const pts = extractChartPoints(raw, data);
    if (pts.length === 0) return <div className={styles.uiMuted}>{badDataLabel}</div>;
    const maxAbs = Math.max(...pts.map((p) => Math.abs(p.value)), 1);
    const total = pts.reduce((acc, p) => acc + Math.max(0, p.value), 0);
    const chartType = String(raw.chartType ?? raw.variant ?? "bar").toLowerCase();
    const showShare = (chartType === "pie" || chartType === "donut") && total > 0;
    const unit = asStr(raw.unit) ?? "";

    return (
        <div className={styles.uiChart}>
            {pts.map((p, idx) => {
                const pct = Math.max(3, Math.round((Math.abs(p.value) / maxAbs) * 100));
                const share = showShare
                    ? ` (${Math.round((Math.max(0, p.value) / total) * 100)}%)`
                    : "";
                return (
                    <div key={`${p.label}-${idx}`} className={styles.uiChartRow}>
                        <span className={styles.uiChartLabel} title={p.label}>
                            {p.label}
                        </span>
                        <div className={styles.uiChartTrack}>
                            <div
                                className={styles.uiChartFill}
                                style={{
                                    width: `${pct}%`,
                                    background:
                                        sanitizeCssColor(p.color) ??
                                        BAR_COLORS[idx % BAR_COLORS.length],
                                }}
                            />
                        </div>
                        <span className={styles.uiChartVal}>
                            {p.value}
                            {unit}
                            {share}
                        </span>
                    </div>
                );
            })}
        </div>
    );
}

interface RenderCtx {
    readonly data: JsonObject;
    readonly badDataLabel: string;
    readonly activeTabs: Readonly<Record<string, number>>;
    readonly onSelectTab: (key: string, idx: number) => void;
}

function renderNode(rawInput: unknown, ctx: RenderCtx, key: string, depth = 0): ReactNode {
    if (!isRec(rawInput) || depth > 18) return null;
    const raw = rawInput;
    if (typeof raw.visible === "boolean" && !raw.visible) return null;
    if (typeof raw.visible === "string" && !evaluateUiExpr(raw.visible, ctx.data)) return null;
    if (typeof raw.visibleWhen === "string" && !evaluateUiExpr(raw.visibleWhen, ctx.data))
        return null;

    const txt = (v: unknown): string | undefined =>
        v === undefined || v === null ? undefined : interpolateUiText(String(v), ctx.data);
    const nodeType = (asStr(raw.kind) ?? asStr(raw.type) ?? "").toLowerCase();
    const toneCls = TONE_CLASS[asStr(raw.tone) ?? ""] ?? "";
    const kids = (list: unknown = raw.children) =>
        Array.isArray(list)
            ? list.map((c, i) => renderNode(c, ctx, `${key}.${i}`, depth + 1))
            : null;

    switch (nodeType) {
        case "box":
        case "stack":
        case "row": {
            const dir = nodeType === "row" ? "row" : asStr(raw.direction);
            const isRow = dir === "row" || dir === "horizontal";
            const gap = toPx(raw.gap);
            const pad = toPx(raw.padding ?? raw.pad);
            const align = allowCss(raw.align, SAFE_ALIGN_ITEMS);
            const justify = allowCss(raw.justify, SAFE_JUSTIFY_CONTENT);
            const st: CSSProperties = {
                ...(gap !== undefined ? { gap } : {}),
                ...(pad !== undefined ? { padding: pad } : {}),
                ...(raw.wrap === false
                    ? { flexWrap: "nowrap" }
                    : raw.wrap === true
                      ? { flexWrap: "wrap" }
                      : {}),
                ...(align ? { alignItems: align } : {}),
                ...(justify ? { justifyContent: justify } : {}),
            };
            const cls = [
                isRow ? styles.uiRow : styles.uiStack,
                raw.border ? styles.uiBoxBordered : "",
                toneCls,
            ]
                .filter(Boolean)
                .join(" ");
            return (
                <div key={key} className={cls} style={Object.keys(st).length ? st : undefined}>
                    {raw.title ? (
                        <strong className={styles.uiCardTitle}>{txt(raw.title)}</strong>
                    ) : null}
                    {kids()}
                </div>
            );
        }
        case "grid": {
            const cols = Math.max(1, Math.min(6, Math.round(asNum(raw.columns ?? raw.cols) ?? 2)));
            const gap = toPx(raw.gap) ?? 10;
            return (
                <div
                    key={key}
                    className={styles.uiGrid}
                    style={{
                        gridTemplateColumns: `repeat(auto-fit, minmax(${Math.max(140, Math.round(520 / cols))}px, 1fr))`,
                        gap,
                    }}
                >
                    {kids()}
                </div>
            );
        }
        case "card":
            return (
                <div key={key} className={`${styles.uiCard} ${toneCls}`}>
                    {raw.title ? (
                        <strong className={styles.uiCardTitle}>{txt(raw.title)}</strong>
                    ) : null}
                    {(raw.subtitle ?? raw.summary) ? (
                        <div className={styles.uiMuted}>{txt(raw.subtitle ?? raw.summary)}</div>
                    ) : null}
                    {(raw.text ?? raw.content) ? (
                        <div className={styles.uiText}>{txt(raw.text ?? raw.content)}</div>
                    ) : null}
                    {kids()}
                </div>
            );
        case "tabs": {
            const tabs = (
                Array.isArray(raw.tabs) ? raw.tabs : Array.isArray(raw.items) ? raw.items : []
            ).filter(isRec);
            if (tabs.length === 0) return null;
            const activeIdx = Math.min(ctx.activeTabs[key] ?? 0, tabs.length - 1);
            const activeTab = tabs[activeIdx]!;
            return (
                <div key={key} className={styles.uiTabs}>
                    <div className={styles.uiTabsBar} role="tablist">
                        {tabs.map((tab, ti) => (
                            <button
                                key={asStr(tab.id ?? tab.key) ?? ti}
                                type="button"
                                role="tab"
                                aria-selected={ti === activeIdx}
                                className={`${styles.uiTabBtn}${ti === activeIdx ? ` ${styles.uiTabBtnActive}` : ""}`}
                                onClick={() => ctx.onSelectTab(key, ti)}
                            >
                                {txt(tab.label ?? tab.title ?? `Tab ${ti + 1}`)}
                            </button>
                        ))}
                    </div>
                    <div className={styles.uiTabPanel} role="tabpanel">
                        {Array.isArray(activeTab.children) ? (
                            kids(activeTab.children)
                        ) : isRec(activeTab.content) ? (
                            renderNode(activeTab.content, ctx, `${key}.t${activeIdx}`, depth + 1)
                        ) : isRec(activeTab.child) ? (
                            renderNode(activeTab.child, ctx, `${key}.t${activeIdx}`, depth + 1)
                        ) : activeTab.content != null ? (
                            <div className={styles.uiText}>{txt(activeTab.content)}</div>
                        ) : null}
                    </div>
                </div>
            );
        }
        case "collapsible":
            return (
                <details
                    key={key}
                    open={Boolean(raw.defaultOpen ?? raw.open) || undefined}
                    className={styles.uiCollapsible}
                >
                    <summary className={styles.uiCollapsibleSummary}>
                        {txt(raw.title ?? raw.label ?? "Details")}
                    </summary>
                    <div className={styles.uiCollapsibleBody}>
                        {(raw.text ?? raw.content) && !isRec(raw.content) ? (
                            <div className={styles.uiText}>{txt(raw.text ?? raw.content)}</div>
                        ) : null}
                        {kids()}
                    </div>
                </details>
            );
        case "heading": {
            const lvl = Math.max(1, Math.min(4, Math.round(asNum(raw.level) ?? 2)));
            const HeadingTag = `h${lvl}` as "h1" | "h2" | "h3" | "h4";
            return (
                <div key={key} className={styles.uiHeadingWrap}>
                    <HeadingTag
                        className={`${styles.uiHeading} ${styles[`uiHeading${lvl}` as keyof typeof styles] ?? ""}`}
                    >
                        {txt(raw.text ?? raw.content ?? raw.title ?? raw.label ?? "")}
                    </HeadingTag>
                    {raw.subtitle ? (
                        <div className={styles.uiMuted}>{txt(raw.subtitle)}</div>
                    ) : null}
                </div>
            );
        }
        case "metric": {
            const label = txt(raw.title ?? raw.label);
            const valStr = txt(raw.value ?? "") ?? "";
            const unit = txt(raw.unit) ?? "";
            const delta = txt(raw.delta);
            const subtitle = txt(raw.subtitle);
            const trend = asStr(raw.trend);
            const arrow = trend ? (TREND_ARROW[trend] ?? "") : "";
            const trendCls =
                trend === "up"
                    ? styles.uiTrendUp
                    : trend === "down"
                      ? styles.uiTrendDown
                      : styles.uiMuted;
            return (
                <div key={key} className={`${styles.uiMetric} ${toneCls}`}>
                    {label && <div className={styles.uiMuted}>{label}</div>}
                    <div
                        className={`${styles.uiMetricVal}${valStr.length > 14 ? ` ${styles.uiMetricValCompact}` : ""}`}
                    >
                        {valStr}
                        {unit ? <span className={styles.uiMetricUnit}>{unit}</span> : null}
                    </div>
                    {(delta || arrow) && (
                        <div className={`${styles.uiMetricDelta} ${trendCls}`}>
                            {arrow ? `${arrow} ` : ""}
                            {delta ?? ""}
                        </div>
                    )}
                    {subtitle && !delta && <div className={styles.uiMuted}>{subtitle}</div>}
                </div>
            );
        }
        case "badge":
            return (
                <span key={key} className={`${styles.uiBadge} ${toneCls}`}>
                    {txt(raw.text ?? raw.label ?? raw.title ?? raw.value ?? "")}
                </span>
            );
        case "text":
            return (
                <div
                    key={key}
                    className={[
                        styles.uiText,
                        raw.mono ? styles.mono : "",
                        raw.size === "sm" ? styles.uiMuted : "",
                    ]
                        .filter(Boolean)
                        .join(" ")}
                >
                    {txt(raw.text ?? raw.content ?? raw.label ?? "")}
                </div>
            );
        case "markdown":
            return (
                <MarkdownView
                    key={key}
                    content={txt(raw.content ?? raw.text ?? "") ?? ""}
                    compact
                />
            );
        case "code": {
            const lang = asStr(raw.language ?? raw.lang);
            const codeTitle = txt(raw.title);
            return (
                <div key={key} className={styles.uiCodeBlock}>
                    {(codeTitle || lang) && (
                        <div className={styles.uiCodeHead}>
                            <span>{codeTitle ?? lang}</span>
                            {codeTitle && lang && <span className={styles.mono}>{lang}</span>}
                        </div>
                    )}
                    <pre className={styles.uiCode}>
                        <code>{txt(raw.code ?? raw.content ?? raw.text ?? "") ?? ""}</code>
                    </pre>
                </div>
            );
        }
        case "table": {
            const rawCols = Array.isArray(raw.columns) ? raw.columns : [];
            const rawRows = Array.isArray(raw.rows) ? raw.rows.filter((r) => r != null) : [];
            let cols = rawCols.map((c, i) =>
                typeof c === "string"
                    ? {
                          key: c || String(i),
                          label: c,
                          align: undefined as string | undefined,
                          badge: false,
                      }
                    : isRec(c)
                      ? {
                            key: asStr(c.key) ?? asStr(c.id) ?? String(i),
                            label: txt(c.label ?? c.title ?? c.key ?? "") ?? "",
                            align: allowCss(c.align, SAFE_TEXT_ALIGN),
                            badge: Boolean(c.badge),
                        }
                      : { key: String(i), label: "", align: undefined, badge: false },
            );
            if (cols.length === 0 && rawRows.length > 0 && isRec(rawRows[0])) {
                cols = Object.keys(rawRows[0]).map((k) => ({
                    key: k,
                    label: k,
                    align: undefined,
                    badge: false,
                }));
            }
            const cellOf = (row: unknown, colKey: string, ci: number): string => {
                const v = Array.isArray(row)
                    ? row[ci]
                    : isRec(row)
                      ? (row[colKey] ?? row[String(ci)])
                      : undefined;
                return v == null ? "—" : (txt(v) ?? "—");
            };
            return (
                <div key={key} className={styles.uiStack} style={{ gap: 6 }}>
                    {(raw.title ?? raw.caption) ? (
                        <strong className={styles.uiCardTitle}>
                            {txt(raw.title ?? raw.caption)}
                        </strong>
                    ) : null}
                    <div className={styles.uiTableScroll}>
                        <table className={styles.uiTable}>
                            {cols.length > 0 && (
                                <thead>
                                    <tr>
                                        {cols.map((c, ci) => (
                                            <th
                                                key={`${c.key}-${ci}`}
                                                style={
                                                    c.align
                                                        ? {
                                                              textAlign:
                                                                  c.align as CSSProperties["textAlign"],
                                                          }
                                                        : undefined
                                                }
                                            >
                                                {c.label}
                                            </th>
                                        ))}
                                    </tr>
                                </thead>
                            )}
                            <tbody>
                                {rawRows.map((row, ri) => (
                                    <tr key={ri}>
                                        {cols.length > 0
                                            ? cols.map((c, ci) => {
                                                  const v = cellOf(row, c.key, ci);
                                                  return (
                                                      <td
                                                          key={`${c.key}-${ci}`}
                                                          style={
                                                              c.align
                                                                  ? {
                                                                        textAlign:
                                                                            c.align as CSSProperties["textAlign"],
                                                                    }
                                                                  : undefined
                                                          }
                                                      >
                                                          {c.badge ? (
                                                              <span className={styles.uiBadge}>
                                                                  {v}
                                                              </span>
                                                          ) : (
                                                              v
                                                          )}
                                                      </td>
                                                  );
                                              })
                                            : (Array.isArray(row) ? row : [row]).map((cell, ci) => (
                                                  <td key={ci}>{cell == null ? "—" : txt(cell)}</td>
                                              ))}
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            );
        }
        case "chart":
            return (
                <div key={key} className={styles.uiStack} style={{ gap: 6 }}>
                    {raw.title ? (
                        <strong className={styles.uiCardTitle}>{txt(raw.title)}</strong>
                    ) : null}
                    <ChartNodeView raw={raw} data={ctx.data} badDataLabel={ctx.badDataLabel} />
                </div>
            );
        case "list": {
            const items = Array.isArray(raw.items) ? raw.items : [];
            const ListTag = raw.ordered ? "ol" : "ul";
            return (
                <ListTag key={key} className={styles.uiList}>
                    {items.map((entry, idx) => {
                        if (isRec(entry) && (asStr(entry.kind) || asStr(entry.type)))
                            return (
                                <li key={idx}>
                                    {renderNode(entry, ctx, `${key}.li${idx}`, depth + 1)}
                                </li>
                            );
                        if (isRec(entry)) {
                            const sec = txt(entry.value ?? entry.description);
                            return (
                                <li key={idx} className={styles.uiListItem}>
                                    <span>
                                        {txt(
                                            entry.label ??
                                                entry.title ??
                                                entry.text ??
                                                entry.key ??
                                                "",
                                        )}
                                    </span>
                                    {sec ? <span className={styles.uiMuted}> — {sec}</span> : null}
                                </li>
                            );
                        }
                        return (
                            <li key={idx} className={styles.uiListItem}>
                                {txt(entry)}
                            </li>
                        );
                    })}
                </ListTag>
            );
        }
        case "kv": {
            const entries = Array.isArray(raw.items)
                ? raw.items.filter(isRec).map((it) => ({
                      k: txt(it.key ?? it.label ?? "") ?? "",
                      v: txt(it.value ?? "") ?? "",
                  }))
                : isRec(raw.items)
                  ? Object.entries(raw.items).map(([k, v]) => ({ k, v: txt(v) ?? "" }))
                  : [];
            return (
                <div key={key} className={styles.uiStack} style={{ gap: 5, fontSize: 12.5 }}>
                    {entries.map((e, idx) => (
                        <div key={idx} className={styles.detailsRow}>
                            <span className={styles.detailsLabel}>{e.k}</span>
                            <span className={styles.detailsValue}>{e.v}</span>
                        </div>
                    ))}
                </div>
            );
        }
        case "progress": {
            const max = asNum(raw.max) ?? 100;
            const rawVal = asNum(raw.percent) ?? parseNum(raw.value, ctx.data) ?? 0;
            const pct = Math.max(
                0,
                Math.min(100, raw.percent !== undefined ? rawVal : (rawVal / (max || 1)) * 100),
            );
            const segments = Array.isArray(raw.segments) ? raw.segments.filter(isRec) : [];
            const segTotal =
                segments.reduce((a, s) => a + Math.max(0, asNum(s.value) ?? 0), 0) || max || 1;
            const lbl = txt(raw.title ?? raw.label ?? raw.text);
            return (
                <div key={key} className={styles.uiStack} style={{ gap: 4 }}>
                    {lbl && (
                        <div className={styles.detailsRow}>
                            <span>{lbl}</span>
                            {segments.length === 0 && (
                                <span className={styles.detailsValue}>{Math.round(pct)}%</span>
                            )}
                        </div>
                    )}
                    <div className={styles.uiProgTrack}>
                        {segments.length > 0 ? (
                            <div className={styles.uiProgSegs}>
                                {segments.map((seg, si) => (
                                    <div
                                        key={si}
                                        style={{
                                            width: `${(Math.max(0, asNum(seg.value) ?? 0) / segTotal) * 100}%`,
                                            height: "100%",
                                            background: BAR_COLORS[si % BAR_COLORS.length],
                                        }}
                                        title={`${txt(seg.label ?? "") ?? ""}: ${String(seg.value ?? "")}`}
                                    />
                                ))}
                            </div>
                        ) : (
                            <div
                                style={{
                                    width: `${pct}%`,
                                    height: "100%",
                                    background: "var(--accent-blue)",
                                }}
                            />
                        )}
                    </div>
                </div>
            );
        }
        case "callout":
        case "alert":
            return (
                <div key={key} className={`${styles.uiAlert} ${toneCls}`}>
                    {raw.title ? (
                        <div style={{ fontWeight: 600, marginBottom: 2 }}>{txt(raw.title)}</div>
                    ) : null}
                    {(raw.text ?? raw.content) ? <div>{txt(raw.text ?? raw.content)}</div> : null}
                    {kids()}
                </div>
            );
        case "image": {
            const src = txt(raw.src)?.trim();
            if (!src || !SAFE_IMG_RE.test(src)) return null;
            return (
                <figure key={key} className={styles.uiFigure}>
                    <img
                        src={src}
                        alt={txt(raw.alt) ?? ""}
                        className={styles.uiImg}
                        loading="lazy"
                    />
                    {raw.caption ? (
                        <figcaption className={styles.uiMuted}>{txt(raw.caption)}</figcaption>
                    ) : null}
                </figure>
            );
        }
        case "divider":
            return <hr key={key} className={styles.uiDivider} />;
        case "svg":
            return (
                <div
                    key={key}
                    style={{ overflowX: "auto" }}
                    dangerouslySetInnerHTML={{
                        __html: sanitizeHtml(asStr(raw.content ?? raw.svg) ?? "", true),
                    }}
                />
            );
        case "html":
            return (
                <iframe
                    key={key}
                    title={txt(raw.title) ?? "UI Render HTML"}
                    sandbox="allow-scripts"
                    srcDoc={asStr(raw.content ?? raw.html) ?? ""}
                    className={styles.uiIframe}
                />
            );
        default:
            return (
                <pre key={key} className={styles.uiCode}>
                    {JSON.stringify(raw, null, 2)}
                </pre>
            );
    }
}

export interface UiRenderViewProps {
    readonly title?: string;
    readonly spec: JsonObject;
}

function UiRenderInner({ title, spec }: UiRenderViewProps) {
    const { t } = useI18n();
    const [activeTabs, setActiveTabs] = useState<Readonly<Record<string, number>>>({});
    const raw = spec as AnyRec;
    const data: JsonObject = isRec(raw.data)
        ? (raw.data as JsonObject)
        : isRec(raw.state)
          ? (raw.state as JsonObject)
          : {};
    const headerTitle = title ?? asStr(raw.title);
    const headerSub = asStr(raw.summary) ?? asStr(raw.subtitle);
    const ctx: RenderCtx = {
        data,
        badDataLabel: t("Malformed chart data; displaying fallback"),
        activeTabs,
        onSelectTab: (k, idx) => setActiveTabs((prev) => ({ ...prev, [k]: idx })),
    };

    return (
        <div className={styles.uiRoot} data-testid="ui-render-card">
            {(headerTitle || headerSub) && (
                <div className={styles.uiHeader}>
                    {headerTitle && (
                        <strong className={styles.uiTitle}>
                            {interpolateUiText(headerTitle, data)}
                        </strong>
                    )}
                    {headerSub && (
                        <div className={styles.uiMuted}>{interpolateUiText(headerSub, data)}</div>
                    )}
                </div>
            )}
            {raw.root ? renderNode(raw.root, ctx, "root") : null}
            {Array.isArray(raw.nodes) &&
                raw.nodes.map((node, idx) => renderNode(node, ctx, `n${idx}`))}
            {!raw.root && !raw.nodes && (asStr(raw.kind) || asStr(raw.type))
                ? renderNode(raw, ctx, "self")
                : null}
            {asStr(raw.svg) && (
                <div
                    style={{ overflowX: "auto" }}
                    dangerouslySetInnerHTML={{ __html: sanitizeHtml(asStr(raw.svg)!, true) }}
                />
            )}
            {asStr(raw.html) && (
                <iframe
                    title={headerTitle ?? "Rendered HTML"}
                    sandbox="allow-scripts"
                    srcDoc={asStr(raw.html)!}
                    className={styles.uiIframe}
                />
            )}
        </div>
    );
}

export function UiRenderView(props: UiRenderViewProps) {
    return (
        <RenderErrorBoundary
            resetKey={props.spec}
            fallbackTitle={props.title ?? "UI Render Error"}
            fallbackContent={JSON.stringify(props.spec, null, 2)}
        >
            <UiRenderInner {...props} />
        </RenderErrorBoundary>
    );
}
