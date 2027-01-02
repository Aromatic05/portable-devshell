import type {
    DriverInstanceConfig,
    DriverModelInfo,
    ReasoningEffort,
} from "@portable-devshell/harness-contracts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

import {
    useHarness,
    useHarnessState,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import {
    collectDriverModels,
    formatCompactNumber,
    formatReasoningEffortLabel,
} from "../../lib/format.js";
import styles from "../../styles/Overlays.module.css";
import * as Ic from "../ui/Icons.js";
import { Popover } from "../ui/Popover.js";
import { Btn } from "../ui/Primitives.js";

const FAVORITES_COL = "__favorites__";
const REASONING_ORDER: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
type FocusColumn = "rail" | "models" | "effort";

export interface ModelPickerPopoverProps {
    readonly open: boolean;
    readonly anchorRef: RefObject<HTMLElement | null>;
    readonly onClose: () => void;
    readonly driverInstanceId?: string;
    readonly modelId?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly allowCrossDriver?: boolean;
    readonly crossDriverHint?: string;
    readonly placement?: "top" | "bottom";
    readonly align?: "left" | "right";
    readonly onSelectModel: (driverInstanceId: string, modelId: string) => void;
    readonly onSelectReasoningEffort?: (effort: ReasoningEffort) => void;
}

interface PickerState {
    readonly activeCol: string;
    readonly query: string;
    readonly focusCol: FocusColumn;
    readonly hlKey?: string;
    readonly hlIdx: number;
    readonly hlEffIdx: number;
    readonly refreshingId?: string;
}

interface FlatModelRow {
    readonly driver: DriverInstanceConfig;
    readonly model: DriverModelInfo;
    readonly isFavorite: boolean;
}

const isDriverReady = (d: DriverInstanceConfig) => d.enabled && d.available !== false;
const rowKeyOf = (r: FlatModelRow) => `${r.driver.id}\0${r.model.id}`;

export function ModelPickerPopover({
    open,
    anchorRef,
    onClose,
    driverInstanceId,
    modelId,
    reasoningEffort,
    allowCrossDriver = true,
    crossDriverHint,
    placement = "top",
    align = "left",
    onSelectModel,
    onSelectReasoningEffort,
}: ModelPickerPopoverProps) {
    const { client, openSettings } = useHarness();
    const state = useHarnessState();
    const { locale, t } = useI18n();
    const runAction = useRunAction();

    const searchRef = useRef<HTMLInputElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);
    const wasOpenRef = useRef(false);
    const hoverIdxRef = useRef<number | null>(null);
    const prevNavCtxRef = useRef("");

    const drivers = useMemo(
        () =>
            Object.values(state.server.drivers).sort(
                (a, b) =>
                    Number(isDriverReady(b)) - Number(isDriverReady(a)) ||
                    Number(b.enabled) - Number(a.enabled) ||
                    a.name.localeCompare(b.name),
            ),
        [state.server.drivers],
    );
    const readyDrivers = useMemo(() => drivers.filter(isDriverReady), [drivers]);
    const unavailDrivers = useMemo(() => drivers.filter((d) => !isDriverReady(d)), [drivers]);
    const railOrder = useMemo(
        () =>
            allowCrossDriver
                ? [FAVORITES_COL, ...drivers.map((d) => d.id)]
                : driverInstanceId
                  ? [driverInstanceId]
                  : drivers.map((d) => d.id),
        [allowCrossDriver, driverInstanceId, drivers],
    );

    const [st, setSt] = useState<PickerState>(() => ({
        activeCol: driverInstanceId || drivers[0]?.id || FAVORITES_COL,
        query: "",
        focusCol: "models",
        hlIdx: 0,
        hlEffIdx: 0,
    }));
    const patch = (p: Partial<PickerState>) => setSt((prev) => ({ ...prev, ...p }));
    const hiddenSet = useMemo(() => new Set(state.ui.hiddenModels), [state.ui.hiddenModels]);
    const isHidden = (drvId: string, mId: string) =>
        hiddenSet.has(`${drvId}:${mId}`) || hiddenSet.has(mId);
    const restoreHiddenForDriver = (drvId: string) => {
        for (const key of state.ui.hiddenModels) {
            if (key.startsWith(`${drvId}:`)) client.toggleHiddenModel(key);
        }
    };

    // Initialize ONLY on false -> true transition so live driver/favorite updates never reset navigation.
    useEffect(() => {
        if (open && !wasOpenRef.current) {
            const hasFavs =
                allowCrossDriver &&
                state.server.favoriteModels.some(
                    (f) =>
                        !isHidden(f.driverInstanceId, f.modelId) &&
                        readyDrivers.some((d) => d.id === f.driverInstanceId),
                );
            const col =
                driverInstanceId && state.server.drivers[driverInstanceId]
                    ? driverInstanceId
                    : hasFavs
                      ? FAVORITES_COL
                      : (readyDrivers[0]?.id ?? drivers[0]?.id ?? FAVORITES_COL);
            setSt((prev) => ({
                ...prev,
                activeCol: col,
                query: "",
                focusCol: "models",
                hlKey: undefined,
                hlIdx: 0,
            }));
            window.requestAnimationFrame(() => searchRef.current?.focus());
        }
        wasOpenRef.current = open;
    }, [open]);

    const favSet = useMemo(
        () =>
            new Set(state.server.favoriteModels.map((f) => `${f.driverInstanceId}\0${f.modelId}`)),
        [state.server.favoriteModels],
    );
    const activeDriver =
        st.activeCol !== FAVORITES_COL ? state.server.drivers[st.activeCol] : undefined;
    const q = st.query.trim().toLowerCase();
    const viewingUnavail = Boolean(!q && activeDriver && !isDriverReady(activeDriver));

    const { rows, hiddenCount } = useMemo(() => {
        const out: FlatModelRow[] = [];
        let hidden = 0;
        const allowed = (d: DriverInstanceConfig) =>
            allowCrossDriver || !driverInstanceId || d.id === driverInstanceId;

        if (q) {
            for (const drv of readyDrivers) {
                if (!allowed(drv)) continue;
                for (const m of collectDriverModels(drv)) {
                    if (
                        !isHidden(drv.id, m.id) &&
                        `${m.name ?? ""} ${m.id} ${drv.name} ${drv.kind}`.toLowerCase().includes(q)
                    ) {
                        out.push({
                            driver: drv,
                            model: m,
                            isFavorite: favSet.has(`${drv.id}\0${m.id}`),
                        });
                    }
                }
            }
            return { rows: out, hiddenCount: 0 };
        }
        if (st.activeCol === FAVORITES_COL) {
            for (const fav of state.server.favoriteModels) {
                if (isHidden(fav.driverInstanceId, fav.modelId)) continue;
                const drv = state.server.drivers[fav.driverInstanceId];
                const found =
                    drv && isDriverReady(drv) && allowed(drv)
                        ? collectDriverModels(drv).find((m) => m.id === fav.modelId)
                        : undefined;
                if (drv && found) out.push({ driver: drv, model: found, isFavorite: true });
            }
            return { rows: out, hiddenCount: 0 };
        }
        if (activeDriver && isDriverReady(activeDriver)) {
            for (const m of collectDriverModels(activeDriver)) {
                if (isHidden(activeDriver.id, m.id)) hidden += 1;
                else
                    out.push({
                        driver: activeDriver,
                        model: m,
                        isFavorite: favSet.has(`${activeDriver.id}\0${m.id}`),
                    });
            }
            out.sort((a, b) => Number(b.isFavorite) - Number(a.isFavorite));
        }
        return { rows: out, hiddenCount: hidden };
    }, [
        activeDriver,
        allowCrossDriver,
        driverInstanceId,
        favSet,
        q,
        readyDrivers,
        st.activeCol,
        hiddenSet,
        state.server.drivers,
        state.server.favoriteModels,
    ]);

    useEffect(() => {
        if (!open) return void (prevNavCtxRef.current = "");
        const ctx = `${st.activeCol}::${st.query}`;
        if (prevNavCtxRef.current === ctx) return;
        prevNavCtxRef.current = ctx;
        const activeIdx = rows.findIndex(
            (r) => r.driver.id === driverInstanceId && r.model.id === modelId,
        );
        const idx = activeIdx >= 0 ? activeIdx : 0;
        const target = rows[idx];
        setSt((prev) => ({ ...prev, hlIdx: idx, hlKey: target ? rowKeyOf(target) : undefined }));
    }, [open, st.activeCol, st.query, driverInstanceId, modelId, rows]);

    const clampedIdx = useMemo(() => {
        if (!rows.length) return 0;
        if (st.hlKey !== undefined) {
            const i = rows.findIndex((r) => rowKeyOf(r) === st.hlKey);
            if (i >= 0) return i;
        }
        return Math.min(st.hlIdx, rows.length - 1);
    }, [rows, st.hlKey, st.hlIdx]);

    useLayoutEffect(() => {
        if (!open) return;
        const hovered = hoverIdxRef.current;
        hoverIdxRef.current = null;
        if (hovered !== clampedIdx) {
            listRef.current
                ?.querySelector<HTMLElement>(`[data-mp-row="${clampedIdx}"]`)
                ?.scrollIntoView?.({ block: "nearest" });
        }
    }, [open, clampedIdx]);

    const browsedRow = rows[clampedIdx];
    const selectedDriver = driverInstanceId ? state.server.drivers[driverInstanceId] : undefined;
    const focusedDriver = browsedRow?.driver ?? activeDriver ?? selectedDriver ?? readyDrivers[0];
    const focusedModel = useMemo(() => {
        if (browsedRow) return browsedRow.model;
        const list = collectDriverModels(focusedDriver);
        const pref =
            focusedDriver?.id === driverInstanceId
                ? modelId || focusedDriver?.defaultModel
                : focusedDriver?.defaultModel;
        return list.find((m) => m.id === pref) ?? list[0];
    }, [browsedRow, focusedDriver, driverInstanceId, modelId]);

    const isCrossDriverLocked = !allowCrossDriver && Boolean(driverInstanceId);
    const reasoningLevels = useMemo(() => {
        if (!focusedDriver || !isDriverReady(focusedDriver)) return [];
        if (isCrossDriverLocked && focusedDriver.id !== driverInstanceId) return [];
        if (focusedDriver.capabilities && !focusedDriver.capabilities.includes("thinking")) {
            return [];
        }
        return REASONING_ORDER.filter((l) => focusedModel?.reasoningLevels?.includes(l));
    }, [isCrossDriverLocked, driverInstanceId, focusedDriver, focusedModel]);
    const isFocusedCurrent = focusedDriver?.id === driverInstanceId && focusedModel?.id === modelId;
    const pickEffort = (lvl: ReasoningEffort) => {
        if (focusedDriver && focusedModel && !isFocusedCurrent) {
            onSelectModel(focusedDriver.id, focusedModel.id);
        }
        onSelectReasoningEffort?.(lvl);
    };
    const refreshId = (!q && activeDriver?.id) || focusedDriver?.id || driverInstanceId;
    const hlAt = (idx: number) =>
        patch({ hlIdx: idx, hlKey: rows[idx] ? rowKeyOf(rows[idx]!) : undefined });

    useEffect(() => {
        if (!open) return undefined;
        const onKey = (e: KeyboardEvent) => {
            if (e.isComposing || e.keyCode === 229) return;
            const tgt = e.target as HTMLElement | null;
            const typing =
                tgt instanceof HTMLInputElement ||
                tgt instanceof HTMLTextAreaElement ||
                tgt?.isContentEditable === true;
            if (
                !typing &&
                !st.query &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.altKey &&
                /^[1-9]$/u.test(e.key)
            ) {
                const idx = Number.parseInt(e.key, 10) - 1;
                const row = rows[idx];
                if (row && isDriverReady(row.driver)) {
                    e.preventDefault();
                    hlAt(idx);
                    onSelectModel(row.driver.id, row.model.id);
                }
                return;
            }
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                const d = e.key === "ArrowDown" ? 1 : -1;
                if (st.focusCol === "rail") {
                    e.preventDefault();
                    const next =
                        railOrder[
                            (Math.max(0, railOrder.indexOf(st.activeCol)) + d + railOrder.length) %
                                railOrder.length
                        ];
                    if (next) patch({ activeCol: next, query: "" });
                } else if (st.focusCol === "effort" && reasoningLevels.length > 0) {
                    e.preventDefault();
                    setSt((prev) => ({
                        ...prev,
                        hlEffIdx:
                            (prev.hlEffIdx + d + reasoningLevels.length) % reasoningLevels.length,
                    }));
                } else if (rows.length > 0) {
                    e.preventDefault();
                    const nextIdx = (clampedIdx + d + rows.length) % rows.length;
                    patch({ focusCol: "models", hlIdx: nextIdx, hlKey: rowKeyOf(rows[nextIdx]!) });
                }
                return;
            }
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                if (tgt === searchRef.current && st.query.length > 0 && searchRef.current) {
                    const { selectionStart: s, selectionEnd: en } = searchRef.current;
                    if (
                        (e.key === "ArrowLeft" && !(s === 0 && en === 0)) ||
                        (e.key === "ArrowRight" &&
                            !(s === st.query.length && en === st.query.length))
                    )
                        return;
                }
                e.preventDefault();
                setSt((prev) => ({
                    ...prev,
                    focusCol:
                        e.key === "ArrowLeft"
                            ? prev.focusCol === "effort"
                                ? "models"
                                : "rail"
                            : prev.focusCol === "rail"
                              ? "models"
                              : prev.focusCol === "models" && reasoningLevels.length > 0
                                ? "effort"
                                : prev.focusCol,
                }));
                return;
            }
            if (e.key === "Enter") {
                if (tgt?.closest("button")) return;
                if (st.focusCol === "effort" && reasoningLevels.length > 0) {
                    const lvl = reasoningLevels[Math.min(st.hlEffIdx, reasoningLevels.length - 1)];
                    if (lvl) {
                        e.preventDefault();
                        pickEffort(lvl);
                    }
                } else if (
                    st.focusCol === "models" &&
                    rows[clampedIdx] &&
                    isDriverReady(rows[clampedIdx]!.driver)
                ) {
                    e.preventDefault();
                    onSelectModel(rows[clampedIdx]!.driver.id, rows[clampedIdx]!.model.id);
                }
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [
        open,
        st.focusCol,
        st.activeCol,
        st.query,
        st.hlEffIdx,
        railOrder,
        rows,
        clampedIdx,
        reasoningLevels,
        onSelectModel,
        onSelectReasoningEffort,
    ]);

    const unavailReason = (d: DriverInstanceConfig) =>
        !d.enabled
            ? t("This provider is disabled in Harness settings.")
            : d.authStatus === "unauthenticated"
              ? t("{name} is not authenticated. Sign in or add credentials in Provider Settings.", {
                    name: d.name,
                })
              : t("{name} is currently unavailable. Check configuration in Provider Settings.", {
                    name: d.name,
                });

    const openProviders = () => (onClose(), openSettings("providers"));

    const renderRailBtn = (drv: DriverInstanceConfig, unavail: boolean) => {
        const locked =
            !allowCrossDriver && Boolean(driverInstanceId) && drv.id !== driverInstanceId;
        const active = !q && st.activeCol === drv.id;
        const dotCls = !drv.enabled
            ? styles.mpStatusDisabled
            : drv.available === false
              ? styles.mpStatusError
              : styles.mpStatusReady;
        return (
            <button
                key={drv.id}
                type="button"
                role="tab"
                disabled={locked}
                aria-selected={active}
                aria-label={unavail ? `${drv.name} (unavailable)` : drv.name}
                title={
                    locked
                        ? (crossDriverHint ??
                          t("Cross-driver switching is only available on the main thread"))
                        : unavail
                          ? `${drv.name} — ${unavailReason(drv)}`
                          : drv.name
                }
                className={`${styles.mpRailBtn}${unavail || locked ? ` ${styles.mpRailBtnDisabled}` : ""}${active ? ` ${styles.mpRailBtnActive}` : ""}`}
                onClick={() => patch({ activeCol: drv.id, query: "", focusCol: "models" })}
            >
                <Ic.ProviderGlyph driver={drv.kind} driverConfig={drv} size={16} />
                <span className={`${styles.mpStatusDot} ${dotCls}`} aria-hidden="true" />
            </button>
        );
    };

    return (
        <Popover
            open={open}
            anchorRef={anchorRef}
            onClose={onClose}
            placement={placement}
            align={align}
            gap={8}
            width={600}
            maxWidth={620}
            estHeight={316}
            minFlipHeight={240}
            role="dialog"
            ariaLabel={t("Model and thinking picker")}
            testId="model-picker-popover"
            className={styles.mpPopover}
        >
            <div className={styles.mpBody}>
                <div className={styles.mpRail} role="tablist" aria-label={t("Agent providers")}>
                    <button
                        type="button"
                        role="tab"
                        disabled={isCrossDriverLocked}
                        aria-selected={!q && st.activeCol === FAVORITES_COL}
                        aria-label={t("Favorites")}
                        title={
                            isCrossDriverLocked
                                ? (crossDriverHint ??
                                  t("Cross-driver switching is only available on the main thread"))
                                : t("Favorites")
                        }
                        className={`${styles.mpRailBtn}${isCrossDriverLocked ? ` ${styles.mpRailBtnDisabled}` : ""}${!q && st.activeCol === FAVORITES_COL ? ` ${styles.mpRailBtnActive}` : ""}`}
                        onClick={() =>
                            patch({ activeCol: FAVORITES_COL, query: "", focusCol: "models" })
                        }
                    >
                        <Ic.StarIcon size={15} filled={!q && st.activeCol === FAVORITES_COL} />
                    </button>
                    <div className={styles.mpRailDivider} />
                    <div className={styles.mpRailProviders}>
                        {readyDrivers.map((d) => renderRailBtn(d, false))}
                        {unavailDrivers.length > 0 && readyDrivers.length > 0 && (
                            <div className={styles.mpRailDivider} />
                        )}
                        {unavailDrivers.map((d) => renderRailBtn(d, true))}
                    </div>
                    <button
                        type="button"
                        className={`${styles.mpRailBtn} ${styles.mpRailAdd}`}
                        aria-label={t("Configure providers")}
                        title={t("Add or configure agent providers")}
                        onClick={openProviders}
                    >
                        <Ic.PlusIcon size={15} />
                    </button>
                </div>

                <div className={styles.mpModelsCol}>
                    <div className={styles.mpSearchWrap}>
                        <div className={styles.mpSearchField}>
                            <Ic.SearchIcon size={13} className={styles.mpSearchIcon} />
                            <input
                                ref={searchRef}
                                type="search"
                                className={styles.mpSearchInput}
                                aria-label={t("Search models")}
                                placeholder={t("Search all models...")}
                                value={st.query}
                                onFocus={() => patch({ focusCol: "models" })}
                                onChange={(e) =>
                                    patch({ query: e.target.value, hlKey: undefined, hlIdx: 0 })
                                }
                            />
                        </div>
                        {refreshId && (
                            <button
                                type="button"
                                className={styles.mpRefreshBtn}
                                aria-label={t("Refresh models for {name}", {
                                    name: state.server.drivers[refreshId]?.name ?? refreshId,
                                })}
                                title={t("Refresh models for {name}", {
                                    name: state.server.drivers[refreshId]?.name ?? refreshId,
                                })}
                                disabled={Boolean(st.refreshingId)}
                                onClick={() => {
                                    patch({ refreshingId: refreshId });
                                    void runAction(
                                        () =>
                                            client.providers.refreshModels({
                                                driverInstanceId: refreshId,
                                            }),
                                        t("Models refreshed"),
                                    ).finally(() => patch({ refreshingId: undefined }));
                                }}
                            >
                                <Ic.RefreshIcon
                                    size={13}
                                    className={st.refreshingId ? styles.mpSpin : undefined}
                                />
                            </button>
                        )}
                    </div>

                    <div
                        ref={listRef}
                        className={styles.mpList}
                        role="listbox"
                        aria-label={t("Models")}
                        tabIndex={-1}
                    >
                        {viewingUnavail && activeDriver ? (
                            <div
                                className={styles.mpUnavailable}
                                data-testid="model-picker-unavailable"
                            >
                                <div className={styles.mpUnavailableHead}>
                                    <Ic.ProviderGlyph
                                        driver={activeDriver.kind}
                                        driverConfig={activeDriver}
                                        size={15}
                                    />
                                    <span>{activeDriver.name}</span>
                                </div>
                                <span className={styles.muted}>{unavailReason(activeDriver)}</span>
                                <Btn
                                    size="xs"
                                    icon={<Ic.SettingsIcon size={12} />}
                                    onClick={openProviders}
                                >
                                    {t("Configure providers")}
                                </Btn>
                            </div>
                        ) : rows.length === 0 ? (
                            <div className={styles.mpEmpty}>
                                {hiddenCount > 0 && activeDriver ? (
                                    <>
                                        <span>{t("All models for this provider are hidden.")}</span>
                                        <Btn
                                            size="xs"
                                            icon={<Ic.RotateCcwIcon size={12} />}
                                            onClick={() => restoreHiddenForDriver(activeDriver.id)}
                                        >
                                            {t("Restore hidden models")}
                                        </Btn>
                                    </>
                                ) : q ? (
                                    t("No matching models across enabled providers.")
                                ) : st.activeCol === FAVORITES_COL ? (
                                    t("Star models to pin favorites here.")
                                ) : (
                                    t("No matching models.")
                                )}
                            </div>
                        ) : (
                            rows.map((row, idx) => {
                                const isCur =
                                    row.driver.id === driverInstanceId && row.model.id === modelId;
                                const label = row.model.name?.trim() || row.model.id;
                                const allowHide = st.activeCol !== FAVORITES_COL && !q;
                                return (
                                    <div
                                        key={`${row.driver.id}:${row.model.id}`}
                                        data-mp-row={idx}
                                        className={`${styles.mpRow}${isCur ? ` ${styles.mpRowActive}` : ""}${idx === clampedIdx ? ` ${styles.mpRowHighlighted}` : ""}`}
                                        onMouseEnter={() => {
                                            hoverIdxRef.current = idx;
                                            hlAt(idx);
                                        }}
                                    >
                                        <button
                                            type="button"
                                            role="option"
                                            aria-selected={isCur}
                                            className={styles.mpRowSelect}
                                            onClick={() =>
                                                onSelectModel(row.driver.id, row.model.id)
                                            }
                                        >
                                            <Ic.ProviderGlyph
                                                driver={row.driver.kind}
                                                driverConfig={row.driver}
                                                size={14}
                                            />
                                            <span className={styles.mpRowName} title={row.model.id}>
                                                {label}
                                            </span>
                                            {(q || st.activeCol === FAVORITES_COL) && (
                                                <span
                                                    className={styles.mpRowBadge}
                                                    title={row.driver.name}
                                                >
                                                    {row.driver.name}
                                                </span>
                                            )}
                                            {typeof row.model.contextWindow === "number" &&
                                                row.model.contextWindow > 0 && (
                                                    <span className={styles.mpRowCtx}>
                                                        {formatCompactNumber(
                                                            row.model.contextWindow,
                                                        )}
                                                    </span>
                                                )}
                                            {!q && idx < 9 && (
                                                <span
                                                    className={styles.mpRowIdx}
                                                    aria-hidden="true"
                                                >
                                                    {idx + 1}
                                                </span>
                                            )}
                                            {isCur && (
                                                <Ic.CheckIcon
                                                    size={13}
                                                    className={styles.mpRowCheck}
                                                />
                                            )}
                                        </button>
                                        <button
                                            type="button"
                                            className={`${styles.mpRowAction}${row.isFavorite ? ` ${styles.mpStarActive}` : ""}`}
                                            aria-label={t(
                                                row.isFavorite
                                                    ? "Remove favorite"
                                                    : "Add to favorites",
                                            )}
                                            title={t(
                                                row.isFavorite
                                                    ? "Remove favorite"
                                                    : "Add to favorites",
                                            )}
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                void runAction(() =>
                                                    client.providers.toggleFavorite({
                                                        driverInstanceId: row.driver.id,
                                                        modelId: row.model.id,
                                                    }),
                                                );
                                            }}
                                        >
                                            <Ic.StarIcon size={12} filled={row.isFavorite} />
                                        </button>
                                        {allowHide && (
                                            <button
                                                type="button"
                                                className={styles.mpRowAction}
                                                aria-label={t("Hide model {name}", { name: label })}
                                                title={t("Hide model")}
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    client.toggleHiddenModel(
                                                        `${row.driver.id}:${row.model.id}`,
                                                    );
                                                }}
                                            >
                                                <Ic.XIcon size={11} />
                                            </button>
                                        )}
                                    </div>
                                );
                            })
                        )}
                    </div>

                    {activeDriver && hiddenCount > 0 && rows.length > 0 && (
                        <div className={styles.mpRestoreBar}>
                            <Btn
                                variant="ghost"
                                size="xs"
                                icon={<Ic.RotateCcwIcon size={11} />}
                                onClick={() => restoreHiddenForDriver(activeDriver.id)}
                            >
                                {t("Restore {count} hidden", { count: hiddenCount })}
                            </Btn>
                        </div>
                    )}
                </div>

                <div className={styles.mpThinkingCol} aria-label={t("Thinking level")}>
                    <div className={styles.mpThinkingHead}>
                        <span className={styles.mpThinkingTitle}>{t("Thinking Level")}</span>
                        {focusedDriver && (
                            <span className={styles.mpThinkingProvider}>{focusedDriver.name}</span>
                        )}
                        <span
                            className={styles.mpThinkingModel}
                            title={focusedModel?.name || focusedModel?.id || focusedDriver?.name}
                        >
                            {focusedModel?.id ?? focusedDriver?.name ?? "—"}
                        </span>
                    </div>
                    {!focusedDriver?.enabled ? (
                        <div className={styles.mpThinkingNote}>
                            {t("Enable and configure this provider to adjust thinking levels.")}
                        </div>
                    ) : reasoningLevels.length === 0 ? (
                        <div className={styles.mpThinkingNote}>
                            {t("Reasoning effort controls are not exposed by this model.")}
                        </div>
                    ) : (
                        <div
                            className={styles.mpThinkingOpts}
                            role="radiogroup"
                            aria-label={t("Thinking level")}
                        >
                            {reasoningLevels.map((lvl, idx) => {
                                const active = isFocusedCurrent && reasoningEffort === lvl;
                                const hl = st.focusCol === "effort" && idx === st.hlEffIdx;
                                return (
                                    <button
                                        key={lvl}
                                        type="button"
                                        role="radio"
                                        aria-checked={active}
                                        disabled={!onSelectReasoningEffort}
                                        className={`${styles.mpThinkingBtn}${active ? ` ${styles.mpThinkingBtnActive}` : ""}${hl ? ` ${styles.mpThinkingBtnHighlighted}` : ""}`}
                                        onMouseEnter={() => patch({ hlEffIdx: idx })}
                                        onClick={() => pickEffort(lvl)}
                                    >
                                        <span>{formatReasoningEffortLabel(lvl, locale)}</span>
                                        {active && <Ic.CheckIcon size={12} />}
                                    </button>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>
        </Popover>
    );
}
