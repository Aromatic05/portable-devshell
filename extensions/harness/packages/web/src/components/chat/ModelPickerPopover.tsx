import type {
    ApprovalProfile,
    DriverStatusEntry,
    ExecutionMode,
    FavoriteModelRef,
    ModelDescriptor,
    ReasoningEffort,
} from "@portable-devshell/harness-contracts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
    formatApprovalProfileLabel,
    formatCompactNumber,
    formatDriverLabel,
    formatReasoningEffortLabel,
} from "../../lib/format.js";
import {
    isModelHidden,
    loadHiddenModelsMap,
    subscribeHiddenModels,
    type HiddenModelsMap,
} from "../../lib/hiddenModels.js";
import "../../styles/composer.css";
import {
    CheckIcon,
    LockIcon,
    PlusIcon,
    ProviderGlyph,
    RefreshIcon,
    SearchIcon,
    SettingsIcon,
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
    initialDriverId?: string;
    refreshingDriverId?: string;
    onClose: () => void;
    onSelectModel: (driverInstanceId: string, model?: string) => void;
    onToggleFavorite: (driverInstanceId: string, model: string) => void;
    onChangeReasoningEffort: (effort: ReasoningEffort) => void;
    onChangeApprovalProfile: (profile: ApprovalProfile) => void;
    onChangeExecutionMode: (mode: ExecutionMode) => void;
    onOpenProvidersSettings: () => void;
    onRefreshModels?: (driverInstanceId: string) => void | Promise<void>;
}

interface ModelRowItem {
    driver: DriverStatusEntry;
    descriptor: ModelDescriptor;
}

type FocusColumn = "rail" | "models" | "effort";

const ALL_EFFORTS: readonly ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh", "max"];
const APPROVAL_PROFILES: readonly ApprovalProfile[] = [
    "plan",
    "supervised",
    "workspace-auto",
    "full-auto",
];

function makeRowKey(row: ModelRowItem): string {
    return `${row.driver.config.id}::${row.descriptor.id}`;
}

function isDriverSelectable(entry: DriverStatusEntry): boolean {
    return entry.config.enabled && entry.available && entry.status !== "disabled";
}

function getDriverStatusTone(entry: DriverStatusEntry): "ready" | "warning" | "error" | "disabled" {
    if (!entry.config.enabled || entry.status === "disabled") {
        return "disabled";
    }
    if (!entry.available || entry.status === "error") {
        return "error";
    }
    if (entry.status === "warning") {
        return "warning";
    }
    return "ready";
}

function getDriverUnavailableReason(entry: DriverStatusEntry): string {
    if (!entry.config.enabled || entry.status === "disabled") {
        return entry.detail !== undefined && entry.detail.trim().length > 0
            ? entry.detail
            : "This provider is disabled in Harness settings.";
    }
    if (entry.detail !== undefined && entry.detail.trim().length > 0) {
        return entry.detail;
    }
    if (entry.installed === false) {
        return `${entry.config.name} CLI is not installed or not found on PATH.`;
    }
    if (entry.auth?.status === "unauthenticated") {
        return `${entry.config.name} is not authenticated. Sign in or add credentials in Provider Settings.`;
    }
    return `${entry.config.name} is currently unavailable. Check configuration in Provider Settings.`;
}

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

function clampReasoningEffort(
    requested: ReasoningEffort | undefined,
    supported: readonly ReasoningEffort[],
    fallbackDefault?: ReasoningEffort,
): { readonly effective: ReasoningEffort | undefined; readonly clamped: boolean } {
    if (supported.length === 0) {
        return { effective: undefined, clamped: false };
    }
    if (requested !== undefined && supported.includes(requested)) {
        return { effective: requested, clamped: false };
    }
    if (fallbackDefault !== undefined && supported.includes(fallbackDefault)) {
        return { effective: fallbackDefault, clamped: requested !== undefined };
    }
    if (requested !== undefined) {
        const reqRank = ALL_EFFORTS.indexOf(requested);
        let nearest = supported[0];
        let bestDist = Number.POSITIVE_INFINITY;
        for (const candidate of supported) {
            const dist = Math.abs(ALL_EFFORTS.indexOf(candidate) - reqRank);
            if (dist < bestDist) {
                bestDist = dist;
                nearest = candidate;
            }
        }
        return { effective: nearest, clamped: true };
    }
    return { effective: supported.includes("medium") ? "medium" : supported[0], clamped: false };
}

function scoreModelMatch(row: ModelRowItem, needle: string): number {
    const id = row.descriptor.id.toLowerCase();
    const label = (row.descriptor.label ?? "").toLowerCase();
    const providerName = row.driver.config.name.toLowerCase();
    const driverKind = row.driver.config.driver.toLowerCase();
    if (id === needle || label === needle) {
        return 0;
    }
    if (id.startsWith(needle) || label.startsWith(needle)) {
        return 1;
    }
    if (id.includes(needle) || label.includes(needle)) {
        return 2;
    }
    if (providerName.includes(needle) || driverKind.includes(needle)) {
        return 3;
    }
    return -1;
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
    initialDriverId,
    refreshingDriverId,
    onClose,
    onSelectModel,
    onToggleFavorite,
    onChangeReasoningEffort,
    onChangeApprovalProfile,
    onChangeExecutionMode,
    onOpenProvidersSettings,
    onRefreshModels,
}: ModelPickerPopoverProps) {
    const [railId, setRailId] = useState<string>(selectedDriverId || "__favorites__");
    const [search, setSearch] = useState("");
    const [focusColumn, setFocusColumn] = useState<FocusColumn>("models");
    const [highlightedModelKey, setHighlightedModelKey] = useState<string | undefined>(undefined);
    const [fallbackIndex, setFallbackIndex] = useState(0);
    const [highlightedEffortIndex, setHighlightedEffortIndex] = useState(0);
    const [localRefreshingId, setLocalRefreshingId] = useState<string | undefined>(undefined);
    const [hiddenModelsMap, setHiddenModelsMap] = useState<HiddenModelsMap>(() =>
        loadHiddenModelsMap(),
    );

    const popoverRef = useRef<HTMLDivElement | null>(null);
    const searchRef = useRef<HTMLInputElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);
    const wasOpenRef = useRef(false);
    const autoRefreshedOnOpenRef = useRef<Set<string>>(new Set());
    const mountedRef = useRef(true);
    const pointerHoveredRowRef = useRef<number | null>(null);
    const committedSelectionRef = useRef<{ driverId: string; model?: string }>({
        driverId: selectedDriverId,
        model: selectedModel,
    });

    useEffect(() => {
        return subscribeHiddenModels(() => {
            setHiddenModelsMap(loadHiddenModelsMap());
        });
    }, []);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    useEffect(() => {
        committedSelectionRef.current = { driverId: selectedDriverId, model: selectedModel };
    }, [selectedDriverId, selectedModel]);

    // Order left rail: enabled & available drivers first, disabled/unavailable drivers after
    const { selectableDrivers, unavailableDrivers, orderedDrivers } = useMemo(() => {
        const selectable: DriverStatusEntry[] = [];
        const unavailable: DriverStatusEntry[] = [];
        for (const entry of drivers) {
            if (isDriverSelectable(entry)) {
                selectable.push(entry);
            } else {
                unavailable.push(entry);
            }
        }
        return {
            selectableDrivers: selectable,
            unavailableDrivers: unavailable,
            orderedDrivers: [...selectable, ...unavailable],
        };
    }, [drivers]);

    const railOrder = useMemo<readonly string[]>(
        () => ["__favorites__", ...orderedDrivers.map((d) => d.config.id)],
        [orderedDrivers],
    );

    const favoriteKeySet = useMemo(() => {
        const set = new Set<string>();
        for (const fav of favoriteModels) {
            set.add(`${fav.driverInstanceId}::${fav.model}`);
        }
        return set;
    }, [favoriteModels]);

    const hasSelectableFavorites = useMemo(
        () =>
            favoriteModels.some((fav) =>
                selectableDrivers.some((d) => d.config.id === fav.driverInstanceId),
            ),
        [favoriteModels, selectableDrivers],
    );

    // Initialize rail tab and search ONLY on open transition (never reset mid-browse)
    useEffect(() => {
        if (open && !wasOpenRef.current) {
            let nextRail: string;
            if (
                initialDriverId !== undefined &&
                orderedDrivers.some((d) => d.config.id === initialDriverId)
            ) {
                nextRail = initialDriverId;
            } else if (hasSelectableFavorites) {
                nextRail = "__favorites__";
            } else if (orderedDrivers.some((d) => d.config.id === selectedDriverId)) {
                nextRail = selectedDriverId;
            } else {
                nextRail =
                    selectableDrivers[0]?.config.id ??
                    orderedDrivers[0]?.config.id ??
                    "__favorites__";
            }
            setRailId(nextRail);
            setSearch("");
            setFocusColumn("models");
            setHighlightedModelKey(undefined);
            setFallbackIndex(0);
            committedSelectionRef.current = { driverId: selectedDriverId, model: selectedModel };
            autoRefreshedOnOpenRef.current.clear();
            searchRef.current?.focus();

            // Auto-refresh stale provider catalogs once per open without loops
            if (onRefreshModels !== undefined) {
                for (const drv of selectableDrivers) {
                    const isStale =
                        drv.modelsIncomplete === true ||
                        (drv.models !== undefined && drv.models.length === 0) ||
                        (drv.models === undefined &&
                            (drv.config.models === undefined || drv.config.models.length === 0) &&
                            (drv.config.model === undefined || drv.config.model.length === 0));
                    if (isStale && !autoRefreshedOnOpenRef.current.has(drv.config.id)) {
                        autoRefreshedOnOpenRef.current.add(drv.config.id);
                        void Promise.resolve(onRefreshModels(drv.config.id)).catch(() => undefined);
                    }
                }
            }
        }
        wasOpenRef.current = open;
    }, [
        open,
        initialDriverId,
        hasSelectableFavorites,
        selectedDriverId,
        selectedModel,
        orderedDrivers,
        selectableDrivers,
        onRefreshModels,
    ]);

    const isGlobalSearch = search.trim().length > 0;

    const selectedRailDriver = useMemo(
        () =>
            railId === "__favorites__"
                ? undefined
                : orderedDrivers.find((d) => d.config.id === railId),
        [railId, orderedDrivers],
    );

    const viewingUnavailableDriver =
        !isGlobalSearch &&
        selectedRailDriver !== undefined &&
        !isDriverSelectable(selectedRailDriver);

    const visibleRows = useMemo<ModelRowItem[]>(() => {
        const needle = search.trim().toLowerCase();

        // Cross-provider global search across ALL enabled/available providers simultaneously
        if (needle.length > 0) {
            const matches: { readonly row: ModelRowItem; readonly score: number }[] = [];
            for (const drv of selectableDrivers) {
                for (const desc of extractDriverModels(drv)) {
                    const row: ModelRowItem = { driver: drv, descriptor: desc };
                    const score = scoreModelMatch(row, needle);
                    if (score >= 0) {
                        matches.push({ row, score });
                    }
                }
            }
            matches.sort((a, b) => {
                if (a.score !== b.score) {
                    return a.score - b.score;
                }
                const aLabel = a.row.descriptor.label ?? a.row.descriptor.id;
                const bLabel = b.row.descriptor.label ?? b.row.descriptor.id;
                return aLabel.localeCompare(bLabel);
            });
            return matches.map((m) => m.row);
        }

        if (railId === "__favorites__") {
            const rows: ModelRowItem[] = [];
            for (const fav of favoriteModels) {
                const drv = selectableDrivers.find((d) => d.config.id === fav.driverInstanceId);
                if (drv === undefined) {
                    continue;
                }
                const desc = extractDriverModels(drv).find((m) => m.id === fav.model) ?? {
                    id: fav.model,
                };
                rows.push({ driver: drv, descriptor: desc });
            }
            return rows;
        }

        if (selectedRailDriver === undefined || !isDriverSelectable(selectedRailDriver)) {
            return [];
        }

        const allDriverModels = extractDriverModels(selectedRailDriver);
        const visibleDriverModels = allDriverModels.filter(
            (descriptor) =>
                !isModelHidden(hiddenModelsMap, selectedRailDriver.config.id, descriptor.id) ||
                (selectedRailDriver.config.id === selectedDriverId &&
                    selectedModel === descriptor.id),
        );
        const effectiveModels =
            visibleDriverModels.length > 0 ? visibleDriverModels : allDriverModels;

        return effectiveModels.map((descriptor) => ({
            driver: selectedRailDriver,
            descriptor,
        }));
    }, [
        railId,
        selectableDrivers,
        selectedRailDriver,
        favoriteModels,
        search,
        hiddenModelsMap,
        selectedDriverId,
        selectedModel,
    ]);

    // Reset highlighted model ONLY when opening, switching rail tabs, or changing search query
    // (never reset on favorite toggles or background WS updates)
    const prevNavContextRef = useRef<string>("");
    useEffect(() => {
        if (!open) {
            prevNavContextRef.current = "";
            return;
        }
        const navContext = `${railId}::${search}`;
        if (prevNavContextRef.current === navContext) {
            return;
        }
        prevNavContextRef.current = navContext;
        const activeRow = visibleRows.find(
            (row) =>
                row.driver.config.id === selectedDriverId &&
                (selectedModel === row.descriptor.id ||
                    (selectedModel === undefined &&
                        (row.driver.config.model === row.descriptor.id ||
                            row.descriptor.id === "default"))),
        );
        if (activeRow !== undefined) {
            setHighlightedModelKey(makeRowKey(activeRow));
            setFallbackIndex(visibleRows.indexOf(activeRow));
        } else if (visibleRows[0] !== undefined) {
            setHighlightedModelKey(makeRowKey(visibleRows[0]));
            setFallbackIndex(0);
        } else {
            setHighlightedModelKey(undefined);
            setFallbackIndex(0);
        }
    }, [open, railId, search, selectedDriverId, selectedModel, visibleRows]);

    const clampedModelIndex = useMemo(() => {
        if (visibleRows.length === 0) {
            return 0;
        }
        if (highlightedModelKey !== undefined) {
            const matchedIdx = visibleRows.findIndex(
                (row) => makeRowKey(row) === highlightedModelKey,
            );
            if (matchedIdx >= 0) {
                return matchedIdx;
            }
        }
        return Math.min(fallbackIndex, visibleRows.length - 1);
    }, [visibleRows, highlightedModelKey, fallbackIndex]);

    const highlightRowAtIndex = (index: number): void => {
        const target = visibleRows[index];
        setFallbackIndex(index);
        setHighlightedModelKey(target !== undefined ? makeRowKey(target) : undefined);
    };

    // Scroll highlighted model row into view on keyboard movement
    useLayoutEffect(() => {
        if (!open) {
            return;
        }
        const hovered = pointerHoveredRowRef.current;
        pointerHoveredRowRef.current = null;
        if (hovered === clampedModelIndex) {
            return;
        }
        const rowEl = listRef.current?.querySelector<HTMLElement>(
            `[data-model-row-index="${clampedModelIndex}"]`,
        );
        if (rowEl !== null && rowEl !== undefined && typeof rowEl.scrollIntoView === "function") {
            rowEl.scrollIntoView({ block: "nearest" });
        }
    }, [open, clampedModelIndex]);

    // Right column tracks currently browsed provider & model (not stale thread driver)
    const browsedRow = visibleRows[clampedModelIndex];

    const browsedDriver = useMemo<DriverStatusEntry | undefined>(() => {
        if (browsedRow !== undefined) {
            return browsedRow.driver;
        }
        if (selectedRailDriver !== undefined) {
            return selectedRailDriver;
        }
        return (
            orderedDrivers.find((d) => d.config.id === selectedDriverId) ??
            selectableDrivers[0] ??
            orderedDrivers[0]
        );
    }, [browsedRow, selectedRailDriver, orderedDrivers, selectedDriverId, selectableDrivers]);

    const browsedModelDescriptor = useMemo<ModelDescriptor | undefined>(() => {
        if (browsedRow !== undefined) {
            return browsedRow.descriptor;
        }
        if (browsedDriver === undefined) {
            return undefined;
        }
        const models = extractDriverModels(browsedDriver);
        const preferredId =
            browsedDriver.config.id === selectedDriverId
                ? (selectedModel ?? browsedDriver.config.model)
                : browsedDriver.config.model;
        return models.find((m) => m.id === preferredId) ?? models[0];
    }, [browsedRow, browsedDriver, selectedDriverId, selectedModel]);

    const supportedReasoningLevels = useMemo<readonly ReasoningEffort[]>(() => {
        if (browsedDriver !== undefined && !isDriverSelectable(browsedDriver)) {
            return [];
        }
        if (
            browsedModelDescriptor?.reasoningLevels !== undefined &&
            browsedModelDescriptor.reasoningLevels.length > 0
        ) {
            return browsedModelDescriptor.reasoningLevels;
        }
        if (
            browsedDriver?.reasoningLevels !== undefined &&
            browsedDriver.reasoningLevels.length > 0
        ) {
            return browsedDriver.reasoningLevels;
        }
        if (browsedDriver?.capabilities.reasoningEffort === true) {
            return ALL_EFFORTS;
        }
        return [];
    }, [browsedModelDescriptor, browsedDriver]);

    const { effective: effectiveEffort, clamped: isEffortClamped } = useMemo(
        () =>
            clampReasoningEffort(
                reasoningEffort,
                supportedReasoningLevels,
                browsedModelDescriptor?.defaultEffort ??
                    browsedDriver?.config.defaultReasoningEffort,
            ),
        [reasoningEffort, supportedReasoningLevels, browsedModelDescriptor, browsedDriver],
    );

    useEffect(() => {
        if (supportedReasoningLevels.length === 0) {
            setHighlightedEffortIndex(0);
            return;
        }
        const idx =
            effectiveEffort !== undefined ? supportedReasoningLevels.indexOf(effectiveEffort) : 0;
        setHighlightedEffortIndex(idx >= 0 ? idx : 0);
    }, [supportedReasoningLevels, effectiveEffort]);

    const commitModelSelection = (
        driver: DriverStatusEntry,
        descriptor?: ModelDescriptor,
    ): void => {
        if (!isDriverSelectable(driver)) {
            return;
        }
        const modelArg =
            descriptor !== undefined && descriptor.id !== "default" ? descriptor.id : undefined;
        committedSelectionRef.current = { driverId: driver.config.id, model: modelArg };
        onSelectModel(driver.config.id, modelArg);
    };

    const ensureBrowsedModelCommitted = (): void => {
        if (browsedDriver === undefined || !isDriverSelectable(browsedDriver)) {
            return;
        }
        const targetModel =
            browsedModelDescriptor !== undefined && browsedModelDescriptor.id !== "default"
                ? browsedModelDescriptor.id
                : undefined;
        const committed = committedSelectionRef.current;
        const effectiveCommittedModel = committed.model ?? undefined;
        if (
            committed.driverId !== browsedDriver.config.id ||
            (targetModel !== undefined && effectiveCommittedModel !== targetModel)
        ) {
            commitModelSelection(browsedDriver, browsedModelDescriptor);
        }
    };

    const handleSelectEffort = (level: ReasoningEffort): void => {
        ensureBrowsedModelCommitted();
        onChangeReasoningEffort(level);
    };

    const handleSelectExecutionMode = (mode: ExecutionMode): void => {
        if (
            mode === "devshell-strict" &&
            browsedDriver?.capabilities.disableBuiltinTools !== true
        ) {
            return;
        }
        ensureBrowsedModelCommitted();
        onChangeExecutionMode(mode);
    };

    // Outside click & full keyboard navigation
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handleOutside = (event: MouseEvent): void => {
            const target = event.target as Element | null;
            if (target !== null && target.closest("[data-model-picker-trigger]") !== null) {
                return;
            }
            if (popoverRef.current !== null && !popoverRef.current.contains(target)) {
                onClose();
            }
        };
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onClose();
                return;
            }

            const target = event.target as HTMLElement | null;
            const isSearchFocused = target === searchRef.current;
            const isTypingInField =
                target instanceof HTMLInputElement ||
                target instanceof HTMLTextAreaElement ||
                target?.isContentEditable === true;

            // Quick-select 1-9 jump keys when search is empty and focus is in list/picker (not typing in search input)
            if (
                !isTypingInField &&
                search.length === 0 &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.altKey &&
                /^[1-9]$/u.test(event.key)
            ) {
                const jumpIdx = Number.parseInt(event.key, 10) - 1;
                const jumpRow = visibleRows[jumpIdx];
                if (jumpRow !== undefined && isDriverSelectable(jumpRow.driver)) {
                    event.preventDefault();
                    highlightRowAtIndex(jumpIdx);
                    commitModelSelection(jumpRow.driver, jumpRow.descriptor);
                }
                return;
            }

            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                const delta = event.key === "ArrowDown" ? 1 : -1;
                if (focusColumn === "rail") {
                    event.preventDefault();
                    const curIdx = Math.max(0, railOrder.indexOf(railId));
                    const nextIdx = (curIdx + delta + railOrder.length) % railOrder.length;
                    const nextRailId = railOrder[nextIdx];
                    if (nextRailId !== undefined) {
                        setRailId(nextRailId);
                    }
                    return;
                }
                if (focusColumn === "effort" && supportedReasoningLevels.length > 0) {
                    event.preventDefault();
                    setHighlightedEffortIndex(
                        (prev) =>
                            (prev + delta + supportedReasoningLevels.length) %
                            supportedReasoningLevels.length,
                    );
                    return;
                }
                if (visibleRows.length > 0) {
                    event.preventDefault();
                    setFocusColumn("models");
                    const nextIdx =
                        (clampedModelIndex + delta + visibleRows.length) % visibleRows.length;
                    highlightRowAtIndex(nextIdx);
                }
                return;
            }

            if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                if (isSearchFocused && search.length > 0) {
                    const input = searchRef.current;
                    if (input !== null) {
                        const atStart = input.selectionStart === 0 && input.selectionEnd === 0;
                        const atEnd =
                            input.selectionStart === search.length &&
                            input.selectionEnd === search.length;
                        if (
                            (event.key === "ArrowLeft" && !atStart) ||
                            (event.key === "ArrowRight" && !atEnd)
                        ) {
                            return;
                        }
                    }
                }
                event.preventDefault();
                if (event.key === "ArrowLeft") {
                    setFocusColumn((prev) =>
                        prev === "effort" ? "models" : prev === "models" ? "rail" : "rail",
                    );
                } else {
                    setFocusColumn((prev) => {
                        if (prev === "rail") {
                            return "models";
                        }
                        if (prev === "models" && supportedReasoningLevels.length > 0) {
                            return "effort";
                        }
                        return prev;
                    });
                }
                return;
            }

            if (event.key === "Enter") {
                if (focusColumn === "effort" && supportedReasoningLevels.length > 0) {
                    const chosenEffort =
                        supportedReasoningLevels[
                            Math.min(highlightedEffortIndex, supportedReasoningLevels.length - 1)
                        ];
                    if (chosenEffort !== undefined) {
                        event.preventDefault();
                        handleSelectEffort(chosenEffort);
                    }
                    return;
                }
                if (focusColumn === "models" && visibleRows.length > 0) {
                    const chosenRow = visibleRows[clampedModelIndex];
                    if (chosenRow !== undefined && isDriverSelectable(chosenRow.driver)) {
                        event.preventDefault();
                        commitModelSelection(chosenRow.driver, chosenRow.descriptor);
                    }
                }
            }
        };

        window.addEventListener("mousedown", handleOutside);
        window.addEventListener("keydown", handleKeyDown);
        return () => {
            window.removeEventListener("mousedown", handleOutside);
            window.removeEventListener("keydown", handleKeyDown);
        };
    }, [
        open,
        onClose,
        focusColumn,
        railId,
        railOrder,
        search,
        visibleRows,
        clampedModelIndex,
        supportedReasoningLevels,
        highlightedEffortIndex,
        onSelectModel,
        onChangeReasoningEffort,
    ]);

    if (!open) {
        return null;
    }

    const strictSupported = browsedDriver?.capabilities.disableBuiltinTools === true;
    const refreshTargetDriver =
        !isGlobalSearch && selectedRailDriver !== undefined ? selectedRailDriver : browsedDriver;
    const isRefreshing =
        refreshTargetDriver !== undefined &&
        (refreshingDriverId === refreshTargetDriver.config.id ||
            localRefreshingId === refreshTargetDriver.config.id);

    const handleTriggerRefresh = async (): Promise<void> => {
        if (onRefreshModels === undefined || refreshTargetDriver === undefined) {
            return;
        }
        const targetId = refreshTargetDriver.config.id;
        setLocalRefreshingId(targetId);
        try {
            await Promise.resolve(onRefreshModels(targetId));
        } finally {
            if (mountedRef.current) {
                setLocalRefreshingId((prev) => (prev === targetId ? undefined : prev));
            }
        }
    };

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
                <div
                    className={`model-picker-rail${focusColumn === "rail" ? " model-picker-pane--focused" : ""}`}
                    role="tablist"
                    aria-label="Agent providers"
                >
                    <button
                        type="button"
                        role="tab"
                        aria-selected={!isGlobalSearch && railId === "__favorites__"}
                        aria-label="Favorite models"
                        title="Favorites"
                        className={`model-rail-btn${!isGlobalSearch && railId === "__favorites__" ? " model-rail-btn--active" : ""}`}
                        onClick={() => {
                            setRailId("__favorites__");
                            setSearch("");
                            setFocusColumn("models");
                        }}
                    >
                        <StarIcon
                            size={15}
                            filled={!isGlobalSearch && railId === "__favorites__"}
                        />
                    </button>

                    <div className="model-rail-divider" />

                    <div className="model-rail-providers">
                        {selectableDrivers.map((entry) => {
                            const active = !isGlobalSearch && railId === entry.config.id;
                            const hint = `${entry.config.name} ${entry.config.command ?? ""}`;
                            const tone = getDriverStatusTone(entry);
                            return (
                                <button
                                    key={entry.config.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={active}
                                    aria-label={entry.config.name}
                                    title={`${entry.config.name} (${formatDriverLabel(entry.config.driver)})`}
                                    className={`model-rail-btn${active ? " model-rail-btn--active" : ""}`}
                                    onClick={() => {
                                        setRailId(entry.config.id);
                                        setSearch("");
                                        setFocusColumn("models");
                                    }}
                                >
                                    <ProviderGlyph
                                        driver={entry.config.driver}
                                        hint={hint}
                                        accountTag={entry.config.accountTag}
                                        size={16}
                                    />
                                    <span
                                        className={`model-rail-status-dot model-rail-status-dot--${tone}`}
                                        aria-hidden="true"
                                    />
                                </button>
                            );
                        })}

                        {unavailableDrivers.length > 0 && selectableDrivers.length > 0 ? (
                            <div className="model-rail-divider" />
                        ) : null}

                        {unavailableDrivers.map((entry) => {
                            const active = !isGlobalSearch && railId === entry.config.id;
                            const hint = `${entry.config.name} ${entry.config.command ?? ""}`;
                            const tone = getDriverStatusTone(entry);
                            const reason = getDriverUnavailableReason(entry);
                            return (
                                <button
                                    key={entry.config.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={active}
                                    aria-label={`${entry.config.name} (unavailable)`}
                                    title={`${entry.config.name} — ${reason}`}
                                    className={`model-rail-btn model-rail-btn--disabled${active ? " model-rail-btn--active" : ""}`}
                                    onClick={() => {
                                        setRailId(entry.config.id);
                                        setSearch("");
                                        setFocusColumn("models");
                                    }}
                                >
                                    <ProviderGlyph
                                        driver={entry.config.driver}
                                        hint={hint}
                                        accountTag={entry.config.accountTag}
                                        size={16}
                                    />
                                    <span
                                        className={`model-rail-status-dot model-rail-status-dot--${tone}`}
                                        aria-hidden="true"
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

                {/* Middle Column: Search + Refresh + Scrollable Models */}
                <div
                    className={`model-picker-models${focusColumn === "models" ? " model-picker-pane--focused" : ""}`}
                >
                    <div className="model-picker-search-wrap">
                        <div className="model-picker-search-field">
                            <SearchIcon size={13} className="model-picker-search-icon" />
                            <input
                                ref={searchRef}
                                type="search"
                                className="model-picker-search"
                                aria-label="Search models"
                                placeholder="Search all models..."
                                value={search}
                                onFocus={() => setFocusColumn("models")}
                                onChange={(event) => {
                                    setSearch(event.target.value);
                                    setHighlightedModelKey(undefined);
                                    setFallbackIndex(0);
                                }}
                            />
                        </div>
                        {onRefreshModels !== undefined && refreshTargetDriver !== undefined ? (
                            <button
                                type="button"
                                className="model-picker-refresh-btn"
                                aria-label={`Refresh models for ${refreshTargetDriver.config.name}`}
                                title={`Refresh models for ${refreshTargetDriver.config.name}`}
                                disabled={isRefreshing}
                                onClick={() => void handleTriggerRefresh()}
                            >
                                <RefreshIcon
                                    size={13}
                                    className={isRefreshing ? "model-picker-spin" : undefined}
                                />
                            </button>
                        ) : null}
                    </div>

                    <div
                        ref={listRef}
                        className="model-picker-list"
                        role="listbox"
                        aria-label="Models"
                        tabIndex={-1}
                    >
                        {viewingUnavailableDriver && selectedRailDriver !== undefined ? (
                            <div
                                className="model-picker-unavailable"
                                data-testid="model-picker-unavailable"
                            >
                                <div className="model-picker-unavailable-head">
                                    <ProviderGlyph
                                        driver={selectedRailDriver.config.driver}
                                        hint={`${selectedRailDriver.config.name} ${selectedRailDriver.config.command ?? ""}`}
                                        accountTag={selectedRailDriver.config.accountTag}
                                        size={15}
                                    />
                                    <span>{selectedRailDriver.config.name}</span>
                                </div>
                                <div className="model-picker-unavailable-detail">
                                    {getDriverUnavailableReason(selectedRailDriver)}
                                </div>
                                <button
                                    type="button"
                                    className="model-picker-configure-btn"
                                    onClick={() => {
                                        onClose();
                                        onOpenProvidersSettings();
                                    }}
                                >
                                    <SettingsIcon size={12} />
                                    <span>Configure provider</span>
                                </button>
                            </div>
                        ) : visibleRows.length === 0 ? (
                            <div className="model-picker-empty">
                                {isGlobalSearch
                                    ? "No matching models across enabled providers."
                                    : railId === "__favorites__"
                                      ? "Star models to pin favorites here."
                                      : "No matching models."}
                            </div>
                        ) : (
                            visibleRows.map(({ driver, descriptor }, idx) => {
                                const isCurrent =
                                    driver.config.id === selectedDriverId &&
                                    (selectedModel === descriptor.id ||
                                        (selectedModel === undefined &&
                                            (driver.config.model === descriptor.id ||
                                                descriptor.id === "default")));
                                const isHighlighted = idx === clampedModelIndex;
                                const favKey = `${driver.config.id}::${descriptor.id}`;
                                const isFav = favoriteKeySet.has(favKey);
                                const hint = `${driver.config.name} ${driver.config.command ?? ""}`;
                                const showProviderBadge =
                                    isGlobalSearch || railId === "__favorites__";

                                return (
                                    <div
                                        key={`${driver.config.id}-${descriptor.id}`}
                                        data-model-row-index={idx}
                                        className={`model-row${isCurrent ? " model-row--active" : ""}${isHighlighted ? " model-row--highlighted" : ""}`}
                                        onMouseEnter={() => {
                                            pointerHoveredRowRef.current = idx;
                                            highlightRowAtIndex(idx);
                                        }}
                                    >
                                        <button
                                            type="button"
                                            role="option"
                                            aria-selected={isCurrent}
                                            className="model-row-select"
                                            onClick={() => {
                                                commitModelSelection(driver, descriptor);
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
                                            {showProviderBadge ? (
                                                <span
                                                    className="model-row-provider-badge"
                                                    title={driver.config.name}
                                                >
                                                    {driver.config.name}
                                                </span>
                                            ) : null}
                                            {descriptor.contextWindow !== undefined ? (
                                                <span className="model-row-ctx mono tabular-nums">
                                                    {formatCompactNumber(descriptor.contextWindow)}
                                                </span>
                                            ) : null}
                                            {!isGlobalSearch && idx < 9 ? (
                                                <span
                                                    className="model-row-shortcut mono tabular-nums"
                                                    aria-hidden="true"
                                                >
                                                    {idx + 1}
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

                {/* Right Column: Thinking Level (synced with browsed provider & model) */}
                <div
                    className={`model-picker-thinking${focusColumn === "effort" ? " model-picker-pane--focused" : ""}`}
                >
                    <div className="model-thinking-head">
                        <span className="model-thinking-title">Thinking Level</span>
                        {browsedDriver !== undefined ? (
                            <span className="model-thinking-provider">
                                {browsedDriver.config.name}
                            </span>
                        ) : null}
                        <span
                            className="model-thinking-model mono"
                            title={
                                browsedModelDescriptor?.label ??
                                browsedModelDescriptor?.id ??
                                browsedDriver?.config.name
                            }
                        >
                            {browsedModelDescriptor?.id ?? browsedDriver?.config.name ?? "—"}
                        </span>
                    </div>

                    {supportedReasoningLevels.length === 0 ? (
                        <div className="model-thinking-unsupported">
                            {browsedDriver !== undefined && !isDriverSelectable(browsedDriver)
                                ? "Enable and configure this provider to adjust thinking levels."
                                : "Reasoning effort controls are not exposed by this model."}
                        </div>
                    ) : (
                        <>
                            <div
                                className="model-thinking-options"
                                role="radiogroup"
                                aria-label="Thinking level"
                            >
                                {supportedReasoningLevels.map((level, idx) => {
                                    const selected = effectiveEffort === level;
                                    const highlighted =
                                        focusColumn === "effort" && idx === highlightedEffortIndex;
                                    return (
                                        <button
                                            key={level}
                                            type="button"
                                            role="radio"
                                            aria-checked={selected}
                                            className={`thinking-opt-btn${selected ? " thinking-opt-btn--active" : ""}${highlighted ? " thinking-opt-btn--highlighted" : ""}`}
                                            onMouseEnter={() => setHighlightedEffortIndex(idx)}
                                            onClick={() => handleSelectEffort(level)}
                                        >
                                            <span>{formatReasoningEffortLabel(level)}</span>
                                            {selected ? <CheckIcon size={12} /> : null}
                                        </button>
                                    );
                                })}
                            </div>
                            {isEffortClamped &&
                            reasoningEffort !== undefined &&
                            effectiveEffort !== undefined ? (
                                <div className="model-thinking-clamped-note">
                                    Clamped from {formatReasoningEffortLabel(reasoningEffort)} to{" "}
                                    {formatReasoningEffortLabel(effectiveEffort)} for this model.
                                </div>
                            ) : null}
                        </>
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
                        className={`perm-pill${executionMode === "devshell-strict" ? " perm-pill--active" : ""}`}
                        disabled={!strictSupported}
                        title={
                            strictSupported
                                ? "Full DevShell sandbox (disables provider built-in tools)"
                                : "Strict sandbox mode is not supported by this provider (requires disabling built-in tools)"
                        }
                        onClick={() => handleSelectExecutionMode("devshell-strict")}
                    >
                        Strict
                    </button>
                    <button
                        type="button"
                        className={`perm-pill${executionMode === "local-hybrid" ? " perm-pill--active" : ""}`}
                        title="Hybrid mode (DevShell + provider native tools)"
                        onClick={() => handleSelectExecutionMode("local-hybrid")}
                    >
                        Hybrid
                    </button>
                    <button
                        type="button"
                        className={`perm-pill${executionMode === "devshell-disabled" ? " perm-pill--active" : ""}`}
                        title="DevShell Off (disable DevShell tool bridge; use native tools only)"
                        onClick={() => handleSelectExecutionMode("devshell-disabled")}
                    >
                        Off
                    </button>
                </div>
            </div>
        </div>
    );
}
