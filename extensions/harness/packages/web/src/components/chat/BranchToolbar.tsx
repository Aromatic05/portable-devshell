import type {
    InstanceStatusEntry,
    VcsBranchInfo,
    VcsStatusResponse,
} from "@portable-devshell/harness-contracts";
import {
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type CSSProperties,
    type KeyboardEvent,
} from "react";
import "../../styles/palette-sidebar.css";
import {
    CheckIcon,
    ChevronDownIcon,
    CopyIcon,
    FolderIcon,
    GitBranchIcon,
    MonitorIcon,
    PlusIcon,
    RefreshIcon,
    SearchIcon,
} from "../ui/Icons.js";

export interface BranchToolbarProps {
    instanceName: string;
    workspacePath?: string;
    isWorktree?: boolean;
    worktreeBranch?: string;
    vcsStatus?: VcsStatusResponse;
    vcsLoading?: boolean;
    instances?: readonly InstanceStatusEntry[];
    disabled?: boolean;
    compact?: boolean;
    popoverPlacement?: "top" | "bottom";
    onSwitchBranch?: (branch: string, options?: { create?: boolean }) => void | Promise<void>;
    onRefreshVcs?: () => void;
    onChangeInstance?: (instanceName: string) => void;
    onToggleWorktree?: (useWorktree: boolean) => void;
    onCopyPath?: (path: string) => void;
}

type OpenMenuKind = "env" | "branch" | null;

type BranchOption = { kind: "branch"; branch: VcsBranchInfo } | { kind: "create"; name: string };

const INVALID_BRANCH_CHARS = /[\s~^:?*[\]\\]|\.\.|\/\.|\/\/|@\{|\/$|\.$|\.lock$/u;

function isValidNewBranchName(raw: string): boolean {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("-") || trimmed.startsWith("/")) {
        return false;
    }
    return !INVALID_BRANCH_CHARS.test(trimmed);
}

export function BranchToolbar({
    instanceName,
    workspacePath,
    isWorktree = false,
    worktreeBranch,
    vcsStatus,
    vcsLoading = false,
    instances,
    disabled = false,
    compact = false,
    popoverPlacement = "top",
    onSwitchBranch,
    onRefreshVcs,
    onChangeInstance,
    onToggleWorktree,
    onCopyPath,
}: BranchToolbarProps) {
    const [openMenu, setOpenMenu] = useState<OpenMenuKind>(null);
    const [branchQuery, setBranchQuery] = useState("");
    const [activeIdx, setActiveIdx] = useState(0);
    const [switching, setSwitching] = useState(false);
    const [switchError, setSwitchError] = useState<string | undefined>(undefined);
    const [popoverStyle, setPopoverStyle] = useState<CSSProperties | undefined>(undefined);

    const rootRef = useRef<HTMLDivElement | null>(null);
    const envTriggerRef = useRef<HTMLButtonElement | null>(null);
    const branchTriggerRef = useRef<HTMLButtonElement | null>(null);
    const popoverRef = useRef<HTMLDivElement | null>(null);
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const itemRefs = useRef<Map<number, HTMLButtonElement | null>>(new Map());

    const isGitRepo = vcsStatus !== undefined ? vcsStatus.isGitRepo : worktreeBranch !== undefined;
    const currentBranch =
        vcsStatus !== undefined
            ? vcsStatus.isGitRepo
                ? vcsStatus.currentBranch
                : undefined
            : worktreeBranch;

    const hasEnvPopoverContent =
        (onCopyPath !== undefined && workspacePath !== undefined && workspacePath.length > 0) ||
        (onChangeInstance !== undefined && instances !== undefined && instances.length > 0) ||
        onToggleWorktree !== undefined;

    const canOpenBranchPicker =
        !disabled &&
        isGitRepo &&
        (onSwitchBranch !== undefined || (vcsStatus?.branches.length ?? 0) > 0);

    useEffect(() => {
        if (openMenu === null) {
            return undefined;
        }
        const handlePointerDown = (event: MouseEvent): void => {
            if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) {
                setOpenMenu(null);
            }
        };
        const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
            if (event.key === "Escape") {
                event.stopPropagation();
                setOpenMenu(null);
            }
        };
        window.addEventListener("mousedown", handlePointerDown);
        window.addEventListener("keydown", handleKeyDown);
        return () => {
            window.removeEventListener("mousedown", handlePointerDown);
            window.removeEventListener("keydown", handleKeyDown);
        };
    }, [openMenu]);

    useEffect(() => {
        if (openMenu === "branch") {
            setBranchQuery("");
            setActiveIdx(0);
            setSwitchError(undefined);
            searchInputRef.current?.focus();
        }
    }, [openMenu]);

    useLayoutEffect(() => {
        if (openMenu === null) {
            setPopoverStyle(undefined);
            return undefined;
        }
        const updatePosition = (): void => {
            const triggerEl = openMenu === "env" ? envTriggerRef.current : branchTriggerRef.current;
            if (triggerEl === null) {
                return;
            }
            const rect = triggerEl.getBoundingClientRect();
            const width = compact ? 268 : 276;
            const measuredHeight = popoverRef.current?.offsetHeight ?? 260;
            const margin = 8;
            const gap = 6;
            const viewportW = window.innerWidth;
            const viewportH = window.innerHeight;

            const left = Math.max(
                margin,
                Math.min(compact ? rect.right - width : rect.left, viewportW - width - margin),
            );

            const preferBottom = popoverPlacement === "bottom";
            const spaceBelow = viewportH - rect.bottom - gap - margin;
            const spaceAbove = rect.top - gap - margin;
            const openBelow = preferBottom
                ? spaceBelow >= Math.min(measuredHeight, 180) || spaceBelow >= spaceAbove
                : spaceAbove < Math.min(measuredHeight, 180) && spaceBelow > spaceAbove;

            if (openBelow) {
                setPopoverStyle({
                    position: "fixed",
                    top: Math.max(margin, rect.bottom + gap),
                    left,
                    width,
                    maxHeight: Math.max(140, viewportH - rect.bottom - gap - margin),
                });
            } else {
                setPopoverStyle({
                    position: "fixed",
                    bottom: Math.max(margin, viewportH - rect.top + gap),
                    left,
                    width,
                    maxHeight: Math.max(140, rect.top - gap - margin),
                });
            }
        };
        updatePosition();
        window.addEventListener("resize", updatePosition);
        window.addEventListener("scroll", updatePosition, true);
        return () => {
            window.removeEventListener("resize", updatePosition);
            window.removeEventListener("scroll", updatePosition, true);
        };
    }, [openMenu, compact, popoverPlacement]);

    const sortedBranches = useMemo<VcsBranchInfo[]>(() => {
        const list = [...(vcsStatus?.branches ?? [])];
        return list.sort((a, b) => {
            if (a.current !== b.current) {
                return a.current ? -1 : 1;
            }
            const aRemote = a.remote === true ? 1 : 0;
            const bRemote = b.remote === true ? 1 : 0;
            if (aRemote !== bRemote) {
                return aRemote - bRemote;
            }
            return a.name.localeCompare(b.name);
        });
    }, [vcsStatus?.branches]);

    const branchOptions = useMemo<BranchOption[]>(() => {
        const trimmed = branchQuery.trim();
        const lower = trimmed.toLowerCase();
        const matched =
            lower.length === 0
                ? sortedBranches
                : sortedBranches.filter((b) => b.name.toLowerCase().includes(lower));

        const options: BranchOption[] = matched.map((branch) => ({ kind: "branch", branch }));

        const exactExists =
            trimmed.length > 0 && sortedBranches.some((b) => b.name.toLowerCase() === lower);

        if (
            trimmed.length > 0 &&
            !exactExists &&
            onSwitchBranch !== undefined &&
            isValidNewBranchName(trimmed)
        ) {
            options.push({ kind: "create", name: trimmed });
        }

        return options;
    }, [sortedBranches, branchQuery, onSwitchBranch]);

    const clampedIdx =
        branchOptions.length === 0 ? 0 : Math.min(activeIdx, branchOptions.length - 1);

    useEffect(() => {
        if (openMenu !== "branch") {
            return;
        }
        itemRefs.current.get(clampedIdx)?.scrollIntoView?.({ block: "nearest" });
    }, [clampedIdx, openMenu]);

    const handleSelectBranchOption = async (option: BranchOption): Promise<void> => {
        if (onSwitchBranch === undefined || switching) {
            return;
        }
        if (option.kind === "branch" && option.branch.current) {
            setOpenMenu(null);
            return;
        }
        setSwitching(true);
        setSwitchError(undefined);
        try {
            if (option.kind === "create") {
                await onSwitchBranch(option.name, { create: true });
            } else {
                await onSwitchBranch(option.branch.name, { create: false });
            }
            setOpenMenu(null);
        } catch (err: unknown) {
            setSwitchError(err instanceof Error ? err.message : String(err));
        } finally {
            setSwitching(false);
        }
    };

    const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "ArrowDown") {
            event.preventDefault();
            if (branchOptions.length > 0) {
                setActiveIdx((prev) => (prev + 1) % branchOptions.length);
            }
            return;
        }
        if (event.key === "ArrowUp") {
            event.preventDefault();
            if (branchOptions.length > 0) {
                setActiveIdx((prev) => (prev - 1 + branchOptions.length) % branchOptions.length);
            }
            return;
        }
        if (event.key === "Enter") {
            event.preventDefault();
            const chosen = branchOptions[clampedIdx];
            if (chosen !== undefined) {
                void handleSelectBranchOption(chosen);
            }
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setOpenMenu(null);
        }
    };

    const localBranches = branchOptions
        .map((opt, idx) => ({ opt, idx }))
        .filter(({ opt }) => opt.kind === "branch" && opt.branch.remote !== true);
    const remoteBranches = branchOptions
        .map((opt, idx) => ({ opt, idx }))
        .filter(({ opt }) => opt.kind === "branch" && opt.branch.remote === true);
    const createOption = branchOptions
        .map((opt, idx) => ({ opt, idx }))
        .find(({ opt }) => opt.kind === "create");

    return (
        <div
            ref={rootRef}
            className={`branch-toolbar${compact ? " branch-toolbar--compact" : ""}`}
            data-testid="branch-toolbar"
        >
            {/* Pill 1: Instance & Local copy / Worktree */}
            <div className="branch-toolbar-slot">
                <button
                    ref={envTriggerRef}
                    type="button"
                    className={`branch-toolbar-pill${openMenu === "env" ? " branch-toolbar-pill--open" : ""}`}
                    aria-expanded={hasEnvPopoverContent ? openMenu === "env" : undefined}
                    aria-haspopup={hasEnvPopoverContent ? "dialog" : undefined}
                    aria-label="Instance and workspace mode"
                    disabled={disabled || !hasEnvPopoverContent}
                    title={
                        workspacePath !== undefined
                            ? `${instanceName}:${workspacePath}`
                            : instanceName
                    }
                    dir="ltr"
                    onClick={() => {
                        if (hasEnvPopoverContent) {
                            setOpenMenu((prev) => (prev === "env" ? null : "env"));
                        }
                    }}
                >
                    <MonitorIcon size={12} />
                    <span className="branch-toolbar-pill-text">{instanceName}</span>
                    <span className="branch-toolbar-sep">·</span>
                    <FolderIcon size={12} />
                    <span>{isWorktree ? "Worktree" : "Local copy"}</span>
                    {hasEnvPopoverContent ? <ChevronDownIcon size={11} /> : null}
                </button>

                {openMenu === "env" && hasEnvPopoverContent ? (
                    <div
                        ref={popoverRef}
                        className={`branch-popover branch-popover--${popoverPlacement}`}
                        style={popoverStyle}
                        role="dialog"
                        aria-label="Environment and workspace options"
                        data-testid="branch-toolbar-env-popover"
                    >
                        {workspacePath !== undefined && workspacePath.length > 0 ? (
                            <div className="branch-popover-path-row">
                                <span
                                    className="branch-popover-path-text mono"
                                    dir="ltr"
                                    title={workspacePath}
                                >
                                    {workspacePath}
                                </span>
                                {onCopyPath !== undefined ? (
                                    <button
                                        type="button"
                                        className="branch-popover-refresh"
                                        aria-label="Copy workspace path"
                                        title="Copy path"
                                        onClick={() => {
                                            onCopyPath(workspacePath);
                                            setOpenMenu(null);
                                        }}
                                    >
                                        <CopyIcon size={12} />
                                    </button>
                                ) : null}
                            </div>
                        ) : null}

                        {onToggleWorktree !== undefined ? (
                            <>
                                {workspacePath !== undefined ? (
                                    <div className="branch-popover-divider" />
                                ) : null}
                                <div className="branch-popover-section">Workspace Mode</div>
                                <div className="branch-popover-list">
                                    <button
                                        type="button"
                                        className={`branch-popover-item${!isWorktree ? " branch-popover-item--selected" : ""}`}
                                        onClick={() => {
                                            onToggleWorktree(false);
                                            setOpenMenu(null);
                                        }}
                                    >
                                        <FolderIcon size={12} />
                                        <span className="branch-popover-item-name">Local copy</span>
                                        {!isWorktree ? <CheckIcon size={12} /> : null}
                                    </button>
                                    <button
                                        type="button"
                                        className={`branch-popover-item${isWorktree ? " branch-popover-item--selected" : ""}`}
                                        onClick={() => {
                                            onToggleWorktree(true);
                                            setOpenMenu(null);
                                        }}
                                    >
                                        <GitBranchIcon size={12} />
                                        <span className="branch-popover-item-name">
                                            Isolated Worktree
                                        </span>
                                        {isWorktree ? <CheckIcon size={12} /> : null}
                                    </button>
                                </div>
                            </>
                        ) : null}

                        {onChangeInstance !== undefined &&
                        instances !== undefined &&
                        instances.length > 0 ? (
                            <>
                                <div className="branch-popover-divider" />
                                <div className="branch-popover-section">Target Instance</div>
                                <div className="branch-popover-list">
                                    {instances.map((entry) => {
                                        const isCurrent = entry.name === instanceName;
                                        return (
                                            <button
                                                key={entry.name}
                                                type="button"
                                                disabled={!entry.ready && !isCurrent}
                                                className={`branch-popover-item${isCurrent ? " branch-popover-item--selected" : ""}`}
                                                onClick={() => {
                                                    onChangeInstance(entry.name);
                                                    setOpenMenu(null);
                                                }}
                                            >
                                                <span
                                                    className={`status-dot ${
                                                        entry.ready
                                                            ? "status-dot--completed"
                                                            : "status-dot--failed"
                                                    }`}
                                                />
                                                <span
                                                    className="branch-popover-item-name"
                                                    dir="ltr"
                                                >
                                                    {entry.name}
                                                </span>
                                                <span className="branch-popover-badge">
                                                    {entry.ready ? "Ready" : "Offline"}
                                                </span>
                                                {isCurrent ? <CheckIcon size={12} /> : null}
                                            </button>
                                        );
                                    })}
                                </div>
                            </>
                        ) : null}
                    </div>
                ) : null}
            </div>

            {/* Pill 2: Interactive Git Branch Picker (uses real vcsStatus.currentBranch) */}
            {vcsStatus !== undefined && !vcsStatus.isGitRepo ? (
                <span className="branch-toolbar-nogit" data-testid="branch-toolbar-nogit">
                    No git repo
                </span>
            ) : isGitRepo && (currentBranch !== undefined || vcsLoading) ? (
                <div className="branch-toolbar-slot">
                    <button
                        ref={branchTriggerRef}
                        type="button"
                        className={`branch-toolbar-pill${openMenu === "branch" ? " branch-toolbar-pill--open" : ""}`}
                        aria-expanded={openMenu === "branch"}
                        aria-haspopup="listbox"
                        aria-label="Switch git branch"
                        disabled={!canOpenBranchPicker}
                        title={
                            currentBranch !== undefined
                                ? `Current branch: ${currentBranch}`
                                : "Loading branch..."
                        }
                        dir="ltr"
                        data-testid="branch-picker-trigger"
                        onClick={() => {
                            if (canOpenBranchPicker) {
                                setOpenMenu((prev) => (prev === "branch" ? null : "branch"));
                            }
                        }}
                    >
                        <GitBranchIcon size={12} />
                        <span className="branch-toolbar-pill-text mono">
                            {currentBranch ?? "Loading..."}
                        </span>
                        {canOpenBranchPicker ? <ChevronDownIcon size={11} /> : null}
                    </button>

                    {openMenu === "branch" ? (
                        <div
                            ref={popoverRef}
                            className={`branch-popover branch-popover--${popoverPlacement}`}
                            style={popoverStyle}
                            role="dialog"
                            aria-label="Select git branch"
                            data-testid="branch-picker-popover"
                        >
                            <div className="branch-popover-search-row">
                                <SearchIcon
                                    size={13}
                                    style={{ color: "var(--text-muted)", flexShrink: 0 }}
                                />
                                <input
                                    ref={searchInputRef}
                                    type="text"
                                    dir="ltr"
                                    className="branch-popover-search"
                                    aria-label="Search or create branch"
                                    placeholder="Search or create branch..."
                                    value={branchQuery}
                                    disabled={switching}
                                    onChange={(event) => {
                                        setBranchQuery(event.target.value);
                                        setActiveIdx(0);
                                        setSwitchError(undefined);
                                    }}
                                    onKeyDown={handleSearchKeyDown}
                                />
                                {onRefreshVcs !== undefined ? (
                                    <button
                                        type="button"
                                        className="branch-popover-refresh"
                                        aria-label="Refresh branches"
                                        title="Refresh branches"
                                        onClick={() => onRefreshVcs()}
                                    >
                                        <RefreshIcon size={12} />
                                    </button>
                                ) : null}
                            </div>

                            <div className="branch-popover-list" role="listbox">
                                {branchOptions.length === 0 ? (
                                    <div className="branch-popover-empty">
                                        {vcsLoading ? "Loading branches..." : "No branches found."}
                                    </div>
                                ) : (
                                    <>
                                        {localBranches.length > 0 ? (
                                            <>
                                                <div className="branch-popover-section">
                                                    Local branches
                                                </div>
                                                {localBranches.map(({ opt, idx }) => {
                                                    if (opt.kind !== "branch") {
                                                        return null;
                                                    }
                                                    const { branch } = opt;
                                                    const isActive = idx === clampedIdx;
                                                    const hasWorktree =
                                                        branch.worktreePath !== undefined &&
                                                        branch.worktreePath.length > 0 &&
                                                        !branch.current;
                                                    return (
                                                        <button
                                                            key={`local-${branch.name}`}
                                                            ref={(el) => {
                                                                itemRefs.current.set(idx, el);
                                                            }}
                                                            type="button"
                                                            role="option"
                                                            aria-selected={branch.current}
                                                            disabled={switching}
                                                            className={`branch-popover-item${isActive ? " branch-popover-item--active" : ""}${branch.current ? " branch-popover-item--selected" : ""}`}
                                                            onMouseEnter={() => setActiveIdx(idx)}
                                                            onClick={() =>
                                                                void handleSelectBranchOption(opt)
                                                            }
                                                        >
                                                            <GitBranchIcon size={12} />
                                                            <span
                                                                className="branch-popover-item-name mono"
                                                                dir="ltr"
                                                            >
                                                                {branch.name}
                                                            </span>
                                                            {branch.current ? (
                                                                <span className="branch-popover-badge branch-popover-badge--current">
                                                                    current
                                                                </span>
                                                            ) : hasWorktree ? (
                                                                <span className="branch-popover-badge branch-popover-badge--worktree">
                                                                    worktree
                                                                </span>
                                                            ) : null}
                                                            {branch.current ? (
                                                                <CheckIcon size={12} />
                                                            ) : null}
                                                        </button>
                                                    );
                                                })}
                                            </>
                                        ) : null}

                                        {remoteBranches.length > 0 ? (
                                            <>
                                                {localBranches.length > 0 ? (
                                                    <div className="branch-popover-divider" />
                                                ) : null}
                                                <div className="branch-popover-section">
                                                    Remote branches
                                                </div>
                                                {remoteBranches.map(({ opt, idx }) => {
                                                    if (opt.kind !== "branch") {
                                                        return null;
                                                    }
                                                    const { branch } = opt;
                                                    const isActive = idx === clampedIdx;
                                                    return (
                                                        <button
                                                            key={`remote-${branch.name}`}
                                                            ref={(el) => {
                                                                itemRefs.current.set(idx, el);
                                                            }}
                                                            type="button"
                                                            role="option"
                                                            aria-selected={branch.current}
                                                            disabled={switching}
                                                            className={`branch-popover-item${isActive ? " branch-popover-item--active" : ""}`}
                                                            onMouseEnter={() => setActiveIdx(idx)}
                                                            onClick={() =>
                                                                void handleSelectBranchOption(opt)
                                                            }
                                                        >
                                                            <GitBranchIcon size={12} />
                                                            <span
                                                                className="branch-popover-item-name mono"
                                                                dir="ltr"
                                                            >
                                                                {branch.name}
                                                            </span>
                                                            <span className="branch-popover-badge branch-popover-badge--remote">
                                                                remote
                                                            </span>
                                                        </button>
                                                    );
                                                })}
                                            </>
                                        ) : null}

                                        {createOption !== undefined &&
                                        createOption.opt.kind === "create" ? (
                                            <>
                                                {localBranches.length > 0 ||
                                                remoteBranches.length > 0 ? (
                                                    <div className="branch-popover-divider" />
                                                ) : null}
                                                <button
                                                    ref={(el) => {
                                                        itemRefs.current.set(createOption.idx, el);
                                                    }}
                                                    type="button"
                                                    role="option"
                                                    aria-selected={false}
                                                    disabled={switching}
                                                    className={`branch-popover-item branch-popover-create${createOption.idx === clampedIdx ? " branch-popover-item--active" : ""}`}
                                                    onMouseEnter={() =>
                                                        setActiveIdx(createOption.idx)
                                                    }
                                                    onClick={() =>
                                                        void handleSelectBranchOption(
                                                            createOption.opt,
                                                        )
                                                    }
                                                >
                                                    <PlusIcon size={12} />
                                                    <span className="branch-popover-item-name">
                                                        Create new branch{" "}
                                                        <span className="mono" dir="ltr">
                                                            {createOption.opt.name}
                                                        </span>
                                                    </span>
                                                </button>
                                            </>
                                        ) : null}
                                    </>
                                )}
                            </div>

                            {switchError !== undefined ? (
                                <div className="branch-popover-error" role="alert">
                                    {switchError}
                                </div>
                            ) : null}
                        </div>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}
