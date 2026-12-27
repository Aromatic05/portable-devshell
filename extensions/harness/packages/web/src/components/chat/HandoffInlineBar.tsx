import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import * as Fmt from "../../lib/format.js";
import { useI18n } from "../../lib/i18n.js";
import * as Ic from "../ui/Icons.js";
import { Btn } from "../ui/Primitives.js";

const PENDING_HANDOFF_LABELS: Record<C.HandoffReason, string> = {
    cache_expired: "Cache expired · Context handoff pending",
    driver_switch: "Provider switched · Context handoff pending",
    overflow: "Context overflow · Context handoff pending",
    fork: "Forked · Context handoff pending",
    manual: "Context handoff pending",
};

function Endpoint(p: {
    drivers?: readonly C.DriverStatusEntry[];
    id?: string;
    kind: C.DriverKind;
    model?: string;
}) {
    const drv = p.id ? p.drivers?.find((d) => d.config.id === p.id) : undefined;
    return (
        <span className="handoff-inline-endpoint">
            <Ic.ProviderGlyph
                driver={p.kind}
                hint={drv ? `${drv.config.name} ${drv.config.command ?? ""}` : p.id}
                accountTag={drv?.config.accountTag}
                size={14}
            />
            <span>{Fmt.formatShortModelLabel(drv, p.model, p.kind)}</span>
        </span>
    );
}

export function HandoffRoute(p: {
    drivers?: readonly C.DriverStatusEntry[];
    fromDriverInstanceId?: string;
    fromDriverKind: C.DriverKind;
    fromModel?: string;
    toDriverInstanceId?: string;
    toDriverKind: C.DriverKind;
    toModel?: string;
}) {
    return (
        <span className="handoff-inline-route">
            <Endpoint
                drivers={p.drivers}
                id={p.fromDriverInstanceId}
                kind={p.fromDriverKind}
                model={p.fromModel}
            />
            <span className="handoff-inline-arrow" aria-hidden="true">
                →
            </span>
            <Endpoint
                drivers={p.drivers}
                id={p.toDriverInstanceId}
                kind={p.toDriverKind}
                model={p.toModel}
            />
        </span>
    );
}

export function HandoffInlineBar(p: {
    pendingHandoff: C.ThreadPendingHandoff;
    activeThread: C.ThreadRecord;
    drivers: readonly C.DriverStatusEntry[];
    onTogglePicker: () => void;
    onCancel?: () => void;
}) {
    const { t } = useI18n();
    const { pendingHandoff: h, activeThread: th } = p;
    return (
        <div className="handoff-inline-wrap" data-testid="handoff-pending-row" role="status">
            <div className="handoff-inline-bar">
                <button
                    type="button"
                    className="handoff-inline-row handoff-inline-row--clickable"
                    title={t("Choose handoff target model or provider")}
                    onClick={p.onTogglePicker}
                >
                    <Ic.ArrowLeftRightIcon size={14} className="handoff-inline-icon" />
                    <span className="handoff-inline-label">
                        {t(PENDING_HANDOFF_LABELS[h.reason] ?? "Context handoff pending")}
                    </span>
                    <HandoffRoute
                        drivers={p.drivers}
                        fromDriverInstanceId={h.fromDriverInstanceId}
                        fromDriverKind={h.fromDriverKind}
                        fromModel={h.fromModel}
                        toDriverInstanceId={th.driverInstanceId}
                        toDriverKind={th.driverKind}
                        toModel={th.model}
                    />
                </button>
                {h.reason === "manual" && p.onCancel && (
                    <button
                        type="button"
                        className="handoff-cancel-btn"
                        data-testid="handoff-cancel-btn"
                        aria-label={t("Cancel handoff")}
                        title={t("Cancel handoff")}
                        onClick={p.onCancel}
                    >
                        <Ic.XIcon size={12} />
                    </button>
                )}
            </div>
        </div>
    );
}

export function HandoffTargetPicker(p: {
    activeThread: C.ThreadRecord;
    activeDriver?: C.DriverStatusEntry;
    drivers: readonly C.DriverStatusEntry[];
    pendingHandoff?: C.ThreadPendingHandoff;
    onPickTarget: (targetDriverInstanceId: string, targetModel?: string) => void;
    onCancelHandoff?: () => void;
    onClose: () => void;
}) {
    const { t } = useI18n();
    const { activeThread: th, activeDriver } = p;
    const [filter, setFilter] = useState("");
    const ref = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.stopPropagation();
                p.onClose();
            }
        };
        const onDown = (e: PointerEvent) => {
            const target = e.target;
            if (
                ref.current &&
                !e.composedPath().includes(ref.current) &&
                !(
                    target instanceof Element &&
                    target.closest('[data-testid="handoff-pending-row"]')
                )
            ) {
                p.onClose();
            }
        };
        document.addEventListener("keydown", onKey, true);
        document.addEventListener("pointerdown", onDown, true);
        return () => {
            document.removeEventListener("keydown", onKey, true);
            document.removeEventListener("pointerdown", onDown, true);
        };
    }, [p.onClose]);

    const entries = useMemo(
        () =>
            p.drivers
                .filter((d) => d.config.enabled)
                .flatMap((d) =>
                    (d.models?.length ? d.models : [{ id: d.config.model ?? "" }]).map((m) => ({
                        driver: d,
                        modelId: m.id || undefined,
                        label: m.id
                            ? Fmt.resolveFriendlyModelLabel(d, m.id, d.config.driver)
                            : d.config.name,
                    })),
                ),
        [p.drivers],
    );
    const q = filter.trim().toLowerCase();
    const filtered = q
        ? entries.filter((e) =>
              `${e.label} ${e.modelId ?? ""} ${e.driver.config.name} ${e.driver.config.driver}`
                  .toLowerCase()
                  .includes(q),
          )
        : entries;

    return (
        <div
            ref={ref}
            className="handoff-picker"
            role="dialog"
            aria-label={t("Context handoff target")}
            data-testid="handoff-target-picker"
        >
            <div className="handoff-picker-header">
                <span className="handoff-picker-title">
                    <Ic.ArrowLeftRightIcon size={13} />
                    <span>{t("Context handoff target")}</span>
                </span>
                <button
                    type="button"
                    className="handoff-cancel-btn"
                    aria-label={t("Close")}
                    onClick={p.onClose}
                >
                    <Ic.XIcon size={12} />
                </button>
            </div>
            <button
                type="button"
                className="handoff-picker-item handoff-picker-item--fresh"
                data-testid="handoff-pick-same"
                onClick={() => p.onPickTarget(th.driverInstanceId, th.model)}
            >
                <span className="handoff-picker-item-left">
                    <Ic.ProviderGlyph
                        driver={th.driverKind}
                        hint={
                            activeDriver
                                ? `${activeDriver.config.name} ${activeDriver.config.command ?? ""}`
                                : th.driverInstanceId
                        }
                        accountTag={activeDriver?.config.accountTag}
                        size={14}
                    />
                    <span>{t("Fresh session (same model)")}</span>
                </span>
                <span className="handoff-picker-item-meta">
                    {Fmt.formatShortModelLabel(activeDriver, th.model, th.driverKind)}
                </span>
            </button>
            {entries.length >= 5 && (
                <div className="handoff-picker-search">
                    <input
                        type="text"
                        className="handoff-picker-input"
                        placeholder={t("Filter models or providers...")}
                        aria-label={t("Filter models or providers...")}
                        value={filter}
                        onChange={(e) => setFilter(e.target.value)}
                    />
                </div>
            )}
            <div className="handoff-picker-list">
                {filtered.map((e) => {
                    const cur =
                        e.driver.config.id === th.driverInstanceId &&
                        (e.modelId ?? "") === (th.model ?? "");
                    return (
                        <button
                            key={`${e.driver.config.id}:${e.modelId ?? "default"}`}
                            type="button"
                            className={`handoff-picker-item${cur ? " handoff-picker-item--current" : ""}`}
                            onClick={() => p.onPickTarget(e.driver.config.id, e.modelId)}
                        >
                            <span className="handoff-picker-item-left">
                                <Ic.ProviderGlyph
                                    driver={e.driver.config.driver}
                                    hint={`${e.driver.config.name} ${e.driver.config.command ?? ""}`}
                                    accountTag={e.driver.config.accountTag}
                                    size={14}
                                />
                                <span>{e.label}</span>
                            </span>
                            <span className="handoff-picker-item-meta">{e.driver.config.name}</span>
                        </button>
                    );
                })}
                {filtered.length === 0 && (
                    <div className="handoff-picker-empty">{t("No matching models.")}</div>
                )}
            </div>
            {p.pendingHandoff?.reason === "manual" && p.onCancelHandoff && (
                <div className="handoff-picker-footer">
                    <Btn size="xs" variant="ghost" onClick={p.onCancelHandoff}>
                        {t("Cancel handoff")}
                    </Btn>
                </div>
            )}
        </div>
    );
}
