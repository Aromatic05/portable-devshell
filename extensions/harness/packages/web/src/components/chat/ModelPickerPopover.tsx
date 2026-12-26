import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Fmt from "../../lib/format.js";
import { t, useI18n } from "../../lib/i18n.js";
import {
    isModelHidden,
    loadHiddenModelsMap,
    subscribeHiddenModels,
    type HiddenModelsMap,
} from "../../lib/hiddenModels.js";
import "../../styles/composer.css";
import * as Ic from "../ui/Icons.js";
import { collectDriverModels } from "../ui/Primitives.js";

export interface ModelPickerPopoverProps {
    open: boolean;
    drivers: readonly C.DriverStatusEntry[];
    favoriteModels: readonly C.FavoriteModelRef[];
    selectedDriverId: string;
    selectedModel?: string;
    reasoningEffort?: C.ReasoningEffort;
    initialDriverId?: string;
    refreshingDriverId?: string;
    onClose: () => void;
    onSelectModel: (driverInstanceId: string, model?: string) => void;
    onToggleFavorite: (driverInstanceId: string, model: string) => void;
    onChangeReasoningEffort: (effort: C.ReasoningEffort) => void;
    onOpenProvidersSettings: () => void;
    onRefreshModels?: (driverInstanceId: string) => void | Promise<void>;
}

interface ModelRowItem {
    driver: C.DriverStatusEntry;
    descriptor: C.ModelDescriptor;
}
type FocusColumn = "rail" | "models" | "effort";

const ALL_EFFORTS: readonly C.ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh", "max"];
const rowKey = (r: ModelRowItem) => `${r.driver.config.id}::${r.descriptor.id}`;
const isSelectable = (e: C.DriverStatusEntry) =>
    e.config.enabled && e.available && e.status !== "disabled";
const statusTone = (e: C.DriverStatusEntry) =>
    !e.config.enabled || e.status === "disabled"
        ? "disabled"
        : !e.available || e.status === "error"
          ? "error"
          : e.status === "warning"
            ? "warning"
            : "ready";
const unavailReason = (e: C.DriverStatusEntry) =>
    e.detail?.trim() ||
    (!e.config.enabled || e.status === "disabled"
        ? t("This provider is disabled in Harness settings.")
        : e.installed === false
          ? t("{name} CLI is not installed or not found on PATH.", { name: e.config.name })
          : e.auth?.status === "unauthenticated"
            ? t("{name} is not authenticated. Sign in or add credentials in Provider Settings.", {
                  name: e.config.name,
              })
            : t("{name} is currently unavailable. Check configuration in Provider Settings.", {
                  name: e.config.name,
              }));

function extractModels(e: C.DriverStatusEntry): readonly C.ModelDescriptor[] {
    const models = collectDriverModels(e);
    return models.length > 0
        ? models
        : [{ id: "default", label: t("{name} Default", { name: e.config.name }) }];
}

function clampEffort(
    req: C.ReasoningEffort | undefined,
    sup: readonly C.ReasoningEffort[],
    fb?: C.ReasoningEffort,
) {
    if (!sup.length) return { effective: undefined, clamped: false };
    if (req !== undefined && sup.includes(req)) return { effective: req, clamped: false };
    if (fb !== undefined && sup.includes(fb)) return { effective: fb, clamped: req !== undefined };
    if (req !== undefined) {
        const rr = ALL_EFFORTS.indexOf(req);
        let best = sup[0],
            dist = Infinity;
        for (const c of sup) {
            const d = Math.abs(ALL_EFFORTS.indexOf(c) - rr);
            if (d < dist) {
                dist = d;
                best = c;
            }
        }
        return { effective: best, clamped: true };
    }
    return { effective: sup.includes("medium") ? "medium" : sup[0], clamped: false };
}

function scoreMatch(r: ModelRowItem, needle: string): number {
    const id = r.descriptor.id.toLowerCase(),
        lbl = (r.descriptor.label ?? "").toLowerCase();
    if (id === needle || lbl === needle) return 0;
    if (id.startsWith(needle) || lbl.startsWith(needle)) return 1;
    if (id.includes(needle) || lbl.includes(needle)) return 2;
    return r.driver.config.name.toLowerCase().includes(needle) ||
        r.driver.config.driver.toLowerCase().includes(needle)
        ? 3
        : -1;
}

export function ModelPickerPopover({
    open,
    drivers,
    favoriteModels,
    selectedDriverId,
    selectedModel,
    reasoningEffort,
    initialDriverId,
    refreshingDriverId,
    onClose,
    onSelectModel,
    onToggleFavorite,
    onChangeReasoningEffort,
    onOpenProvidersSettings,
    onRefreshModels,
}: ModelPickerPopoverProps) {
    const { t } = useI18n();
    const [railId, setRailId] = useState(selectedDriverId || "__favorites__");
    const [search, setSearch] = useState("");
    const [focusCol, setFocusCol] = useState<FocusColumn>("models");
    const [hlKey, setHlKey] = useState<string | undefined>();
    const [fbIdx, setFbIdx] = useState(0);
    const [hlEffIdx, setHlEffIdx] = useState(0);
    const [localRefId, setLocalRefId] = useState<string | undefined>();
    const [hiddenMap, setHiddenMap] = useState<HiddenModelsMap>(loadHiddenModelsMap);

    const popRef = useRef<HTMLDivElement | null>(null);
    const searchRef = useRef<HTMLInputElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);
    const wasOpen = useRef(false);
    const autoRef = useRef(new Set<string>());
    const mounted = useRef(true);
    const hoverRow = useRef<number | null>(null);
    const committed = useRef({ driverId: selectedDriverId, model: selectedModel });

    useEffect(() => subscribeHiddenModels(() => setHiddenMap(loadHiddenModelsMap())), []);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    useEffect(() => {
        committed.current = { driverId: selectedDriverId, model: selectedModel };
    }, [selectedDriverId, selectedModel]);

    const { selDrvs, unavailDrvs, ordDrvs } = useMemo(() => {
        const s = drivers.filter(isSelectable),
            u = drivers.filter((d) => !isSelectable(d));
        return { selDrvs: s, unavailDrvs: u, ordDrvs: [...s, ...u] };
    }, [drivers]);
    const railOrder = useMemo(
        () => ["__favorites__", ...ordDrvs.map((d) => d.config.id)],
        [ordDrvs],
    );
    const favKeys = useMemo(
        () => new Set(favoriteModels.map((f) => `${f.driverInstanceId}::${f.model}`)),
        [favoriteModels],
    );
    const hasSelFavs = useMemo(
        () => favoriteModels.some((f) => selDrvs.some((d) => d.config.id === f.driverInstanceId)),
        [favoriteModels, selDrvs],
    );

    useEffect(() => {
        if (open && !wasOpen.current) {
            setRailId(
                initialDriverId && ordDrvs.some((d) => d.config.id === initialDriverId)
                    ? initialDriverId
                    : hasSelFavs
                      ? "__favorites__"
                      : ordDrvs.some((d) => d.config.id === selectedDriverId)
                        ? selectedDriverId
                        : (selDrvs[0]?.config.id ?? ordDrvs[0]?.config.id ?? "__favorites__"),
            );
            setSearch("");
            setFocusCol("models");
            setHlKey(undefined);
            setFbIdx(0);
            committed.current = { driverId: selectedDriverId, model: selectedModel };
            autoRef.current.clear();
            searchRef.current?.focus();
            if (onRefreshModels) {
                for (const d of selDrvs) {
                    const stale =
                        d.modelsIncomplete === true ||
                        (d.models !== undefined && !d.models.length) ||
                        (!d.models && !d.config.models?.length && !d.config.model);
                    if (stale && !autoRef.current.has(d.config.id)) {
                        autoRef.current.add(d.config.id);
                        void Promise.resolve(onRefreshModels(d.config.id)).catch(() => undefined);
                    }
                }
            }
        }
        wasOpen.current = open;
    }, [
        open,
        initialDriverId,
        hasSelFavs,
        selectedDriverId,
        selectedModel,
        ordDrvs,
        selDrvs,
        onRefreshModels,
    ]);

    const isGlobal = search.trim().length > 0;
    const railDrv = useMemo(
        () =>
            railId === "__favorites__" ? undefined : ordDrvs.find((d) => d.config.id === railId),
        [railId, ordDrvs],
    );
    const viewingUnavail = !isGlobal && railDrv !== undefined && !isSelectable(railDrv);

    const rows = useMemo<ModelRowItem[]>(() => {
        const needle = search.trim().toLowerCase();
        if (needle) {
            const m: { row: ModelRowItem; score: number }[] = [];
            for (const driver of selDrvs)
                for (const descriptor of extractModels(driver)) {
                    const row = { driver, descriptor },
                        score = scoreMatch(row, needle);
                    if (score >= 0) m.push({ row, score });
                }
            m.sort(
                (a, b) =>
                    a.score - b.score ||
                    (a.row.descriptor.label ?? a.row.descriptor.id).localeCompare(
                        b.row.descriptor.label ?? b.row.descriptor.id,
                    ),
            );
            return m.map((x) => x.row);
        }
        if (railId === "__favorites__")
            return favoriteModels.flatMap((fav) => {
                const driver = selDrvs.find((d) => d.config.id === fav.driverInstanceId);
                return driver
                    ? [
                          {
                              driver,
                              descriptor: extractModels(driver).find((m) => m.id === fav.model) ?? {
                                  id: fav.model,
                              },
                          },
                      ]
                    : [];
            });
        if (!railDrv || !isSelectable(railDrv)) return [];
        const all = extractModels(railDrv);
        const vis = all.filter(
            (d) =>
                !isModelHidden(hiddenMap, railDrv.config.id, d.id) ||
                (railDrv.config.id === selectedDriverId && selectedModel === d.id),
        );
        return (vis.length ? vis : all).map((descriptor) => ({ driver: railDrv, descriptor }));
    }, [
        railId,
        selDrvs,
        railDrv,
        favoriteModels,
        search,
        hiddenMap,
        selectedDriverId,
        selectedModel,
    ]);

    const prevNav = useRef("");
    useEffect(() => {
        if (!open) {
            prevNav.current = "";
            return;
        }
        const ctx = `${railId}::${search}`;
        if (prevNav.current === ctx) return;
        prevNav.current = ctx;
        const active = rows.find(
            (r) =>
                r.driver.config.id === selectedDriverId &&
                (selectedModel === r.descriptor.id ||
                    (selectedModel === undefined &&
                        (r.driver.config.model === r.descriptor.id ||
                            r.descriptor.id === "default"))),
        );
        const tgt = active ?? rows[0];
        setHlKey(tgt ? rowKey(tgt) : undefined);
        setFbIdx(active ? rows.indexOf(active) : 0);
    }, [open, railId, search, selectedDriverId, selectedModel, rows]);

    const clamped = useMemo(() => {
        if (!rows.length) return 0;
        if (hlKey !== undefined) {
            const i = rows.findIndex((r) => rowKey(r) === hlKey);
            if (i >= 0) return i;
        }
        return Math.min(fbIdx, rows.length - 1);
    }, [rows, hlKey, fbIdx]);

    const hlAt = (i: number) => {
        setFbIdx(i);
        setHlKey(rows[i] ? rowKey(rows[i]) : undefined);
    };

    useLayoutEffect(() => {
        if (!open) return;
        const h = hoverRow.current;
        hoverRow.current = null;
        if (h !== clamped)
            listRef.current
                ?.querySelector<HTMLElement>(`[data-model-row-index="${clamped}"]`)
                ?.scrollIntoView?.({ block: "nearest" });
    }, [open, clamped]);

    const bRow = rows[clamped];
    const bDrv =
        bRow?.driver ??
        railDrv ??
        ordDrvs.find((d) => d.config.id === selectedDriverId) ??
        selDrvs[0] ??
        ordDrvs[0];
    const bDesc = useMemo(() => {
        if (bRow) return bRow.descriptor;
        if (!bDrv) return undefined;
        const ms = extractModels(bDrv);
        const pref =
            bDrv.config.id === selectedDriverId
                ? (selectedModel ?? bDrv.config.model)
                : bDrv.config.model;
        return ms.find((m) => m.id === pref) ?? ms[0];
    }, [bRow, bDrv, selectedDriverId, selectedModel]);

    const supEffs = useMemo<readonly C.ReasoningEffort[]>(() => {
        if (bDrv && !isSelectable(bDrv)) return [];
        if (bDesc?.reasoningLevels?.length) return bDesc.reasoningLevels;
        if (bDrv?.reasoningLevels?.length) return bDrv.reasoningLevels;
        return bDrv?.capabilities.reasoningEffort ? ALL_EFFORTS : [];
    }, [bDesc, bDrv]);

    const { effective: effEff, clamped: effClamped } = useMemo(
        () =>
            clampEffort(
                reasoningEffort,
                supEffs,
                bDesc?.defaultEffort ?? bDrv?.config.defaultReasoningEffort,
            ),
        [reasoningEffort, supEffs, bDesc, bDrv],
    );
    useEffect(() => {
        const i = effEff !== undefined ? supEffs.indexOf(effEff) : 0;
        setHlEffIdx(i >= 0 ? i : 0);
    }, [supEffs, effEff]);

    const commitModel = (driver: C.DriverStatusEntry, desc?: C.ModelDescriptor) => {
        if (!isSelectable(driver)) return;
        const m = desc && desc.id !== "default" ? desc.id : undefined;
        committed.current = { driverId: driver.config.id, model: m };
        onSelectModel(driver.config.id, m);
    };
    const pickEffort = (level: C.ReasoningEffort) => {
        if (bDrv && isSelectable(bDrv)) {
            const tm = bDesc && bDesc.id !== "default" ? bDesc.id : undefined;
            if (
                committed.current.driverId !== bDrv.config.id ||
                (tm !== undefined && committed.current.model !== tm)
            )
                commitModel(bDrv, bDesc);
        }
        onChangeReasoningEffort(level);
    };

    useEffect(() => {
        if (!open) return undefined;
        const onOut = (e: MouseEvent) => {
            const t = e.target as Element | null;
            if (
                !t?.closest("[data-model-picker-trigger]") &&
                popRef.current &&
                !popRef.current.contains(t)
            )
                onClose();
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onClose();
                return;
            }
            const t = e.target as HTMLElement | null;
            const typing =
                t instanceof HTMLInputElement ||
                t instanceof HTMLTextAreaElement ||
                t?.isContentEditable === true;
            if (
                !typing &&
                !search &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.altKey &&
                /^[1-9]$/u.test(e.key)
            ) {
                const i = Number.parseInt(e.key, 10) - 1,
                    r = rows[i];
                if (r && isSelectable(r.driver)) {
                    e.preventDefault();
                    hlAt(i);
                    commitModel(r.driver, r.descriptor);
                }
                return;
            }
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                const d = e.key === "ArrowDown" ? 1 : -1;
                if (focusCol === "rail") {
                    e.preventDefault();
                    const next =
                        railOrder[
                            (Math.max(0, railOrder.indexOf(railId)) + d + railOrder.length) %
                                railOrder.length
                        ];
                    if (next) setRailId(next);
                } else if (focusCol === "effort" && supEffs.length) {
                    e.preventDefault();
                    setHlEffIdx((p) => (p + d + supEffs.length) % supEffs.length);
                } else if (rows.length) {
                    e.preventDefault();
                    setFocusCol("models");
                    hlAt((clamped + d + rows.length) % rows.length);
                }
                return;
            }
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                if (t === searchRef.current && search.length && searchRef.current) {
                    const { selectionStart: s, selectionEnd: en } = searchRef.current;
                    if (
                        (e.key === "ArrowLeft" && !(s === 0 && en === 0)) ||
                        (e.key === "ArrowRight" && !(s === search.length && en === search.length))
                    )
                        return;
                }
                e.preventDefault();
                setFocusCol((p) =>
                    e.key === "ArrowLeft"
                        ? p === "effort"
                            ? "models"
                            : "rail"
                        : p === "rail"
                          ? "models"
                          : p === "models" && supEffs.length
                            ? "effort"
                            : p,
                );
                return;
            }
            if (e.key === "Enter") {
                if (focusCol === "effort" && supEffs.length) {
                    const ef = supEffs[Math.min(hlEffIdx, supEffs.length - 1)];
                    if (ef) {
                        e.preventDefault();
                        pickEffort(ef);
                    }
                } else if (
                    focusCol === "models" &&
                    rows.length &&
                    isSelectable(rows[clamped].driver)
                ) {
                    e.preventDefault();
                    commitModel(rows[clamped].driver, rows[clamped].descriptor);
                }
            }
        };
        window.addEventListener("mousedown", onOut);
        window.addEventListener("keydown", onKey);
        return () => {
            window.removeEventListener("mousedown", onOut);
            window.removeEventListener("keydown", onKey);
        };
    }, [
        open,
        onClose,
        focusCol,
        railId,
        railOrder,
        search,
        rows,
        clamped,
        supEffs,
        hlEffIdx,
        onSelectModel,
        onChangeReasoningEffort,
    ]);

    if (!open) return null;
    const refTgt = !isGlobal && railDrv ? railDrv : bDrv;
    const refreshing =
        refTgt !== undefined &&
        (refreshingDriverId === refTgt.config.id || localRefId === refTgt.config.id);

    const railBtn = (e: C.DriverStatusEntry, unavail: boolean) => {
        const active = !isGlobal && railId === e.config.id;
        return (
            <button
                key={e.config.id}
                type="button"
                role="tab"
                aria-selected={active}
                aria-label={unavail ? `${e.config.name} (unavailable)` : e.config.name}
                title={
                    unavail
                        ? `${e.config.name} — ${unavailReason(e)}`
                        : `${e.config.name} (${Fmt.formatDriverLabel(e.config.driver)})`
                }
                className={`model-rail-btn${unavail ? " model-rail-btn--disabled" : ""}${active ? " model-rail-btn--active" : ""}`}
                onClick={() => {
                    setRailId(e.config.id);
                    setSearch("");
                    setFocusCol("models");
                }}
            >
                <Ic.ProviderGlyph
                    driver={e.config.driver}
                    hint={`${e.config.name} ${e.config.command ?? ""}`}
                    accountTag={e.config.accountTag}
                    size={16}
                />
                <span
                    className={`model-rail-status-dot model-rail-status-dot--${statusTone(e)}`}
                    aria-hidden="true"
                />
            </button>
        );
    };

    return (
        <div
            ref={popRef}
            className="model-picker-popover"
            role="dialog"
            aria-label={t("Model and thinking picker")}
            data-testid="model-picker-popover"
        >
            <div className="model-picker-body">
                <div
                    className={`model-picker-rail${focusCol === "rail" ? " model-picker-pane--focused" : ""}`}
                    role="tablist"
                    aria-label={t("Agent providers")}
                >
                    <button
                        type="button"
                        role="tab"
                        aria-selected={!isGlobal && railId === "__favorites__"}
                        aria-label={t("Favorite models")}
                        title={t("Favorites")}
                        className={`model-rail-btn${!isGlobal && railId === "__favorites__" ? " model-rail-btn--active" : ""}`}
                        onClick={() => {
                            setRailId("__favorites__");
                            setSearch("");
                            setFocusCol("models");
                        }}
                    >
                        <Ic.StarIcon size={15} filled={!isGlobal && railId === "__favorites__"} />
                    </button>
                    <div className="model-rail-divider" />
                    <div className="model-rail-providers">
                        {selDrvs.map((e) => railBtn(e, false))}
                        {unavailDrvs.length > 0 && selDrvs.length > 0 && (
                            <div className="model-rail-divider" />
                        )}
                        {unavailDrvs.map((e) => railBtn(e, true))}
                    </div>
                    <button
                        type="button"
                        className="model-rail-btn model-rail-add"
                        aria-label={t("Configure providers")}
                        title={t("Add or configure agent providers")}
                        onClick={() => {
                            onClose();
                            onOpenProvidersSettings();
                        }}
                    >
                        <Ic.PlusIcon size={15} />
                    </button>
                </div>

                <div
                    className={`model-picker-models${focusCol === "models" ? " model-picker-pane--focused" : ""}`}
                >
                    <div className="model-picker-search-wrap">
                        <div className="model-picker-search-field">
                            <Ic.SearchIcon size={13} className="model-picker-search-icon" />
                            <input
                                ref={searchRef}
                                type="search"
                                className="model-picker-search"
                                aria-label={t("Search models")}
                                placeholder={t("Search all models...")}
                                value={search}
                                onFocus={() => setFocusCol("models")}
                                onChange={(e) => {
                                    setSearch(e.target.value);
                                    setHlKey(undefined);
                                    setFbIdx(0);
                                }}
                            />
                        </div>
                        {onRefreshModels && refTgt && (
                            <button
                                type="button"
                                className="model-picker-refresh-btn"
                                aria-label={t("Refresh models for {name}", {
                                    name: refTgt.config.name,
                                })}
                                title={t("Refresh models for {name}", { name: refTgt.config.name })}
                                disabled={refreshing}
                                onClick={() => {
                                    const tid = refTgt.config.id;
                                    setLocalRefId(tid);
                                    void Promise.resolve(onRefreshModels(tid)).finally(() => {
                                        if (mounted.current)
                                            setLocalRefId((p) => (p === tid ? undefined : p));
                                    });
                                }}
                            >
                                <Ic.RefreshIcon
                                    size={13}
                                    className={refreshing ? "model-picker-spin" : undefined}
                                />
                            </button>
                        )}
                    </div>

                    <div
                        ref={listRef}
                        className="model-picker-list"
                        role="listbox"
                        aria-label={t("Models")}
                        tabIndex={-1}
                    >
                        {viewingUnavail && railDrv ? (
                            <div
                                className="model-picker-unavailable"
                                data-testid="model-picker-unavailable"
                            >
                                <div className="model-picker-unavailable-head">
                                    <Ic.ProviderGlyph
                                        driver={railDrv.config.driver}
                                        hint={`${railDrv.config.name} ${railDrv.config.command ?? ""}`}
                                        accountTag={railDrv.config.accountTag}
                                        size={15}
                                    />
                                    <span>{railDrv.config.name}</span>
                                </div>
                                <div className="model-picker-unavailable-detail">
                                    {unavailReason(railDrv)}
                                </div>
                                <button
                                    type="button"
                                    className="model-picker-configure-btn"
                                    onClick={() => {
                                        onClose();
                                        onOpenProvidersSettings();
                                    }}
                                >
                                    <Ic.SettingsIcon size={12} />
                                    <span>{t("Configure provider")}</span>
                                </button>
                            </div>
                        ) : rows.length === 0 ? (
                            <div className="model-picker-empty">
                                {isGlobal
                                    ? t("No matching models across enabled providers.")
                                    : railId === "__favorites__"
                                      ? t("Star models to pin favorites here.")
                                      : t("No matching models.")}
                            </div>
                        ) : (
                            rows.map(({ driver, descriptor }, idx) => {
                                const isCur =
                                    driver.config.id === selectedDriverId &&
                                    (selectedModel === descriptor.id ||
                                        (selectedModel === undefined &&
                                            (driver.config.model === descriptor.id ||
                                                descriptor.id === "default")));
                                const isFav = favKeys.has(`${driver.config.id}::${descriptor.id}`);
                                return (
                                    <div
                                        key={`${driver.config.id}-${descriptor.id}`}
                                        data-model-row-index={idx}
                                        className={`model-row${isCur ? " model-row--active" : ""}${idx === clamped ? " model-row--highlighted" : ""}`}
                                        onMouseEnter={() => {
                                            hoverRow.current = idx;
                                            hlAt(idx);
                                        }}
                                    >
                                        <button
                                            type="button"
                                            role="option"
                                            aria-selected={isCur}
                                            className="model-row-select"
                                            onClick={() => commitModel(driver, descriptor)}
                                        >
                                            <Ic.ProviderGlyph
                                                driver={driver.config.driver}
                                                hint={`${driver.config.name} ${driver.config.command ?? ""}`}
                                                size={14}
                                            />
                                            <span className="model-row-name">
                                                {descriptor.label ?? descriptor.id}
                                            </span>
                                            {(isGlobal || railId === "__favorites__") && (
                                                <span
                                                    className="model-row-provider-badge"
                                                    title={driver.config.name}
                                                >
                                                    {driver.config.name}
                                                </span>
                                            )}
                                            {descriptor.contextWindow !== undefined && (
                                                <span className="model-row-ctx mono tabular-nums">
                                                    {Fmt.formatCompactNumber(
                                                        descriptor.contextWindow,
                                                    )}
                                                </span>
                                            )}
                                            {!isGlobal && idx < 9 && (
                                                <span
                                                    className="model-row-shortcut mono tabular-nums"
                                                    aria-hidden="true"
                                                >
                                                    {idx + 1}
                                                </span>
                                            )}
                                            {isCur && (
                                                <Ic.CheckIcon
                                                    size={13}
                                                    className="model-row-check"
                                                />
                                            )}
                                        </button>
                                        {descriptor.id !== "default" && (
                                            <button
                                                type="button"
                                                className={`model-star-btn${isFav ? " model-star-btn--active" : ""}`}
                                                aria-label={
                                                    isFav
                                                        ? `Unfavorite ${descriptor.id}`
                                                        : `Favorite ${descriptor.id}`
                                                }
                                                title={
                                                    isFav
                                                        ? t("Remove favorite")
                                                        : t("Add to favorites")
                                                }
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    onToggleFavorite(
                                                        driver.config.id,
                                                        descriptor.id,
                                                    );
                                                }}
                                            >
                                                <Ic.StarIcon size={12} filled={isFav} />
                                            </button>
                                        )}
                                    </div>
                                );
                            })
                        )}
                    </div>
                </div>

                <div
                    className={`model-picker-thinking${focusCol === "effort" ? " model-picker-pane--focused" : ""}`}
                >
                    <div className="model-thinking-head">
                        <span className="model-thinking-title">{t("Thinking Level")}</span>
                        {bDrv && (
                            <span className="model-thinking-provider">{bDrv.config.name}</span>
                        )}
                        <span
                            className="model-thinking-model mono"
                            title={bDesc?.label ?? bDesc?.id ?? bDrv?.config.name}
                        >
                            {bDesc?.id ?? bDrv?.config.name ?? "—"}
                        </span>
                    </div>
                    {supEffs.length === 0 ? (
                        <div className="model-thinking-unsupported">
                            {bDrv && !isSelectable(bDrv)
                                ? t("Enable and configure this provider to adjust thinking levels.")
                                : t("Reasoning effort controls are not exposed by this model.")}
                        </div>
                    ) : (
                        <>
                            <div
                                className="model-thinking-options"
                                role="radiogroup"
                                aria-label={t("Thinking level")}
                            >
                                {supEffs.map((lvl, idx) => {
                                    const sel = effEff === lvl,
                                        hl = focusCol === "effort" && idx === hlEffIdx;
                                    return (
                                        <button
                                            key={lvl}
                                            type="button"
                                            role="radio"
                                            aria-checked={sel}
                                            className={`thinking-opt-btn${sel ? " thinking-opt-btn--active" : ""}${hl ? " thinking-opt-btn--highlighted" : ""}`}
                                            onMouseEnter={() => setHlEffIdx(idx)}
                                            onClick={() => pickEffort(lvl)}
                                        >
                                            <span>{Fmt.formatReasoningEffortLabel(lvl)}</span>
                                            {sel && <Ic.CheckIcon size={12} />}
                                        </button>
                                    );
                                })}
                            </div>
                            {effClamped && reasoningEffort && effEff && (
                                <div className="model-thinking-clamped-note">
                                    {t("Clamped from {from} to {to} for this model.", {
                                        from: Fmt.formatReasoningEffortLabel(reasoningEffort),
                                        to: Fmt.formatReasoningEffortLabel(effEff),
                                    })}
                                </div>
                            )}
                        </>
                    )}
                </div>
            </div>
        </div>
    );
}
