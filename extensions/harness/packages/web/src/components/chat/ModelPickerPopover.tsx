import type {
    ApprovalProfile,
    DriverStatusEntry,
    ExecutionMode,
    FavoriteModelRef,
    ModelDescriptor,
    ReasoningEffort,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import {
    formatApprovalProfileLabel,
    formatCompactNumber,
    formatDriverLabel,
    formatReasoningEffortLabel,
} from "../../lib/format.js";
import {
    CheckIcon,
    LockIcon,
    PlusIcon,
    ProviderGlyph,
    SearchIcon,
    ShieldIcon,
    StarIcon,
} from "../ui/Icons.js";

export interface ModelPickerPopoverProps {
    open: boolean;
    drivers: readonly DriverStatusEntry[];
    favoriteModels: readonly FavoriteModelRef[];
    selectedDriverId: string;
    selectedModel?: string;
    reasoningEffort?: ReasoningEffort;
    approvalProfile: ApprovalProfile;
    executionMode: ExecutionMode;
    onClose: () => void;
    onSelectModel: (driverInstanceId: string, model?: string) => void;
    onToggleFavorite: (driverInstanceId: string, model: string) => void;
    onChangeReasoningEffort: (effort: ReasoningEffort) => void;
    onChangeApprovalProfile: (profile: ApprovalProfile) => void;
    onChangeExecutionMode: (mode: ExecutionMode) => void;
    onOpenProvidersSettings: () => void;
}

interface ModelRowItem {
    driver: DriverStatusEntry;
    descriptor: ModelDescriptor;
}

const ALL_EFFORTS: readonly ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh"];
const APPROVAL_PROFILES: readonly ApprovalProfile[] = [
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
];

function extractDriverModels(entry: DriverStatusEntry): ModelDescriptor[] {
    const byId = new Map<string, ModelDescriptor>();
    if (entry.models !== undefined) {
        for (const m of entry.models) {
            byId.set(m.id, m);
        }
    }
    if (entry.config.models !== undefined) {
        for (const id of entry.config.models) {
            if (!byId.has(id)) {
                byId.set(id, { id });
            }
        }
    }
    if (
        entry.config.model !== undefined &&
        entry.config.model.length > 0 &&
        !byId.has(entry.config.model)
    ) {
        byId.set(entry.config.model, { id: entry.config.model });
    }
    if (byId.size === 0) {
        byId.set("default", { id: "default", label: `${entry.config.name} Default` });
    }
    return Array.from(byId.values());
}

export function ModelPickerPopover({
    open,
    drivers,
    favoriteModels,
    selectedDriverId,
    selectedModel,
    reasoningEffort,
    approvalProfile,
    executionMode,
    onClose,
    onSelectModel,
    onToggleFavorite,
    onChangeReasoningEffort,
    onChangeApprovalProfile,
    onChangeExecutionMode,
    onOpenProvidersSettings,
}: ModelPickerPopoverProps) {
    const [railId, setRailId] = useState<string>(selectedDriverId || "__favorites__");
    const [search, setSearch] = useState("");
    const popoverRef = useRef<HTMLDivElement | null>(null);
    const searchRef = useRef<HTMLInputElement | null>(null);

    useEffect(() => {
        if (open) {
            setRailId(
                drivers.some((d) => d.config.id === selectedDriverId)
                    ? selectedDriverId
                    : (drivers[0]?.config.id ?? "__favorites__"),
            );
            setSearch("");
            searchRef.current?.focus();
        }
    }, [open, selectedDriverId, drivers]);

    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handleOutside = (event: MouseEvent): void => {
            if (popoverRef.current !== null && !popoverRef.current.contains(event.target as Node)) {
                onClose();
            }
        };
        const handleKey = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                event.stopPropagation();
                onClose();
            }
        };
        window.addEventListener("mousedown", handleOutside);
        window.addEventListener("keydown", handleKey);
        return () => {
            window.removeEventListener("mousedown", handleOutside);
            window.removeEventListener("keydown", handleKey);
        };
    }, [open, onClose]);

    const favoriteKeySet = useMemo(() => {
        const set = new Set<string>();
        for (const fav of favoriteModels) {
            set.add(`${fav.driverInstanceId}::${fav.model}`);
        }
        return set;
    }, [favoriteModels]);

    const visibleRows = useMemo<ModelRowItem[]>(() => {
        const rows: ModelRowItem[] = [];
        if (railId === "__favorites__") {
            for (const fav of favoriteModels) {
                const drv = drivers.find((d) => d.config.id === fav.driverInstanceId);
                if (drv === undefined) continue;
                const desc = extractDriverModels(drv).find((m) => m.id === fav.model) ?? {
                    id: fav.model,
                };
                rows.push({ driver: drv, descriptor: desc });
            }
        } else {
            const drv = drivers.find((d) => d.config.id === railId);
            if (drv !== undefined) {
                for (const desc of extractDriverModels(drv)) {
                    rows.push({ driver: drv, descriptor: desc });
                }
            }
        }

        const needle = search.trim().toLowerCase();
        if (needle.length === 0) {
            return rows;
        }
        return rows.filter((row) => {
            const hay = [
                row.descriptor.id,
                row.descriptor.label ?? "",
                row.driver.config.name,
                row.driver.config.driver,
            ]
                .join(" ")
                .toLowerCase();
            return hay.includes(needle);
        });
    }, [railId, drivers, favoriteModels, search]);

    const activeDriver = useMemo(
        () => drivers.find((d) => d.config.id === selectedDriverId) ?? drivers[0],
        [drivers, selectedDriverId],
    );

    const activeModelDescriptor = useMemo(() => {
        if (activeDriver === undefined) {
            return undefined;
        }
        const models = extractDriverModels(activeDriver);
        const targetId = selectedModel ?? activeDriver.config.model;
        return models.find((m) => m.id === targetId) ?? models[0];
    }, [activeDriver, selectedModel]);

    const supportedReasoningLevels = useMemo<readonly ReasoningEffort[]>(() => {
        if (
            activeModelDescriptor?.reasoningLevels !== undefined &&
            activeModelDescriptor.reasoningLevels.length > 0
        ) {
            return activeModelDescriptor.reasoningLevels;
        }
        if (
            activeDriver?.reasoningLevels !== undefined &&
            activeDriver.reasoningLevels.length > 0
        ) {
            return activeDriver.reasoningLevels;
        }
        if (activeDriver?.capabilities.reasoningEffort === true) {
            return ALL_EFFORTS;
        }
        return [];
    }, [activeModelDescriptor, activeDriver]);

    if (!open) {
        return null;
    }

    const effectiveEffort =
        reasoningEffort ??
        activeModelDescriptor?.defaultEffort ??
        activeDriver?.config.defaultReasoningEffort ??
        "medium";

    return (
        <div
            ref={popoverRef}
            className="model-picker-popover"
            role="dialog"
            aria-label="Model and thinking picker"
            data-testid="model-picker-popover"
        >
            <div className="model-picker-body">
                {/* Left Icon Rail (44px) */}
                <div className="model-picker-rail" role="tablist" aria-label="Agent providers">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={railId === "__favorites__"}
                        aria-label="Favorite models"
                        title="Favorites"
                        className={`model-rail-btn${railId === "__favorites__" ? " model-rail-btn--active" : ""}`}
                        onClick={() => setRailId("__favorites__")}
                    >
                        <StarIcon size={15} filled={railId === "__favorites__"} />
                    </button>

                    <div className="model-rail-divider" />

                    <div className="model-rail-providers">
                        {drivers.map((entry) => {
                            const active = railId === entry.config.id;
                            const hint = `${entry.config.name} ${entry.config.command ?? ""}`;
                            return (
                                <button
                                    key={entry.config.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={active}
                                    aria-label={entry.config.name}
                                    title={`${entry.config.name} (${formatDriverLabel(entry.config.driver)})`}
                                    className={`model-rail-btn${active ? " model-rail-btn--active" : ""}`}
                                    onClick={() => setRailId(entry.config.id)}
                                >
                                    <ProviderGlyph
                                        driver={entry.config.driver}
                                        hint={hint}
                                        accountTag={entry.config.accountTag}
                                        size={16}
                                    />
                                </button>
                            );
                        })}
                    </div>

                    <button
                        type="button"
                        className="model-rail-btn model-rail-add"
                        aria-label="Configure providers"
                        title="Add or configure agent providers"
                        onClick={() => {
                            onClose();
                            onOpenProvidersSettings();
                        }}
                    >
                        <PlusIcon size={15} />
                    </button>
                </div>

                {/* Middle Column: Search + Scrollable Models */}
                <div className="model-picker-models">
                    <div className="model-picker-search-wrap">
                        <SearchIcon size={13} className="model-picker-search-icon" />
                        <input
                            ref={searchRef}
                            type="search"
                            className="model-picker-search"
                            aria-label="Search models"
                            placeholder="Search models..."
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                        />
                    </div>

                    <div className="model-picker-list" role="listbox" aria-label="Models">
                        {visibleRows.length === 0 ? (
                            <div className="model-picker-empty">
                                {railId === "__favorites__"
                                    ? "Star models to pin favorites here."
                                    : "No matching models."}
                            </div>
                        ) : (
                            visibleRows.map(({ driver, descriptor }) => {
                                const isCurrent =
                                    driver.config.id === selectedDriverId &&
                                    (selectedModel === descriptor.id ||
                                        (selectedModel === undefined &&
                                            (driver.config.model === descriptor.id ||
                                                descriptor.id === "default")));
                                const favKey = `${driver.config.id}::${descriptor.id}`;
                                const isFav = favoriteKeySet.has(favKey);
                                const hint = `${driver.config.name} ${driver.config.command ?? ""}`;

                                return (
                                    <div
                                        key={`${driver.config.id}-${descriptor.id}`}
                                        className={`model-row${isCurrent ? " model-row--active" : ""}`}
                                    >
                                        <button
                                            type="button"
                                            role="option"
                                            aria-selected={isCurrent}
                                            className="model-row-select"
                                            onClick={() => {
                                                onSelectModel(
                                                    driver.config.id,
                                                    descriptor.id === "default"
                                                        ? undefined
                                                        : descriptor.id,
                                                );
                                            }}
                                        >
                                            <ProviderGlyph
                                                driver={driver.config.driver}
                                                hint={hint}
                                                size={14}
                                            />
                                            <span className="model-row-name">
                                                {descriptor.label ?? descriptor.id}
                                            </span>
                                            {descriptor.contextWindow !== undefined ? (
                                                <span className="model-row-ctx mono tabular-nums">
                                                    {formatCompactNumber(descriptor.contextWindow)}
                                                </span>
                                            ) : null}
                                            {isCurrent ? (
                                                <CheckIcon size={13} className="model-row-check" />
                                            ) : null}
                                        </button>
                                        {descriptor.id !== "default" ? (
                                            <button
                                                type="button"
                                                className={`model-star-btn${isFav ? " model-star-btn--active" : ""}`}
                                                aria-label={
                                                    isFav
                                                        ? `Unfavorite ${descriptor.id}`
                                                        : `Favorite ${descriptor.id}`
                                                }
                                                title={
                                                    isFav ? "Remove favorite" : "Add to favorites"
                                                }
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    onToggleFavorite(
                                                        driver.config.id,
                                                        descriptor.id,
                                                    );
                                                }}
                                            >
                                                <StarIcon size={12} filled={isFav} />
                                            </button>
                                        ) : null}
                                    </div>
                                );
                            })
                        )}
                    </div>
                </div>

                {/* Right Column: Thinking Level */}
                <div className="model-picker-thinking">
                    <div className="model-thinking-head">
                        <span className="model-thinking-title">Thinking Level</span>
                        <span className="model-thinking-model mono">
                            {activeModelDescriptor?.label ??
                                activeModelDescriptor?.id ??
                                activeDriver?.config.name ??
                                "—"}
                        </span>
                    </div>

                    {supportedReasoningLevels.length === 0 ? (
                        <div className="model-thinking-unsupported">
                            Reasoning effort controls are not exposed by this driver.
                        </div>
                    ) : (
                        <div
                            className="model-thinking-options"
                            role="radiogroup"
                            aria-label="Thinking level"
                        >
                            {supportedReasoningLevels.map((level) => {
                                const selected = effectiveEffort === level;
                                return (
                                    <button
                                        key={level}
                                        type="button"
                                        role="radio"
                                        aria-checked={selected}
                                        className={`thinking-opt-btn${selected ? " thinking-opt-btn--active" : ""}`}
                                        onClick={() => onChangeReasoningEffort(level)}
                                    >
                                        <span>{formatReasoningEffortLabel(level)}</span>
                                        {selected ? <CheckIcon size={12} /> : null}
                                    </button>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>

            {/* Bottom Footer Strip: Compact 2D Permission Picker */}
            <div className="model-picker-footer">
                <div className="permission-footer-group">
                    <ShieldIcon size={12} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
                    <div className="permission-pills" role="group" aria-label="Approval profile">
                        {APPROVAL_PROFILES.map((profile) => (
                            <button
                                key={profile}
                                type="button"
                                className={`perm-pill${approvalProfile === profile ? " perm-pill--active" : ""}`}
                                onClick={() => onChangeApprovalProfile(profile)}
                            >
                                {formatApprovalProfileLabel(profile)}
                            </button>
                        ))}
                    </div>
                </div>

                <div
                    className="sandbox-toggle-group"
                    role="group"
                    aria-label="Execution sandbox mode"
                >
                    <LockIcon size={11} style={{ color: "var(--text-muted)" }} />
                    <button
                        type="button"
                        className={`perm-pill${executionMode === "local-hybrid" ? " perm-pill--active" : ""}`}
                        onClick={() => onChangeExecutionMode("local-hybrid")}
                    >
                        Hybrid
                    </button>
                    <button
                        type="button"
                        className={`perm-pill${executionMode === "devshell-strict" ? " perm-pill--active" : ""}`}
                        onClick={() => onChangeExecutionMode("devshell-strict")}
                    >
                        Strict
                    </button>
                </div>
            </div>
        </div>
    );
}
