import type * as C from "@portable-devshell/harness-contracts";
import {
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type CSSProperties,
    type KeyboardEvent,
} from "react";
import { useI18n } from "../../lib/i18n.js";
import "../../styles/palette-sidebar.css";
import * as Ic from "../ui/Icons.js";

export interface BranchToolbarProps {
    instanceName: string;
    workspacePath?: string;
    isWorktree?: boolean;
    worktreeBranch?: string;
    vcsStatus?: C.VcsStatusResponse;
    vcsLoading?: boolean;
    instances?: readonly C.InstanceStatusEntry[];
    disabled?: boolean;
    compact?: boolean;
    popoverPlacement?: "top" | "bottom";
    onSwitchBranch?: (branch: string, options?: { create?: boolean }) => void | Promise<void>;
    onRefreshVcs?: () => void;
    onChangeInstance?: (instanceName: string) => void;
    onToggleWorktree?: (useWorktree: boolean) => void;
    onCopyPath?: (path: string) => void;
}

type BranchOpt = { kind: "branch"; branch: C.VcsBranchInfo } | { kind: "create"; name: string };
const INVALID_BRANCH = /[\s~^:?*[\]\\]|\.\.|\/\.|\/\/|@\{|\/$|\.$|\.lock$/u;
const validBranch = (raw: string) => {
    const t = raw.trim();
    return t.length > 0 && !t.startsWith("-") && !t.startsWith("/") && !INVALID_BRANCH.test(t);
};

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
    const { t } = useI18n();
    const [openMenu, setOpenMenu] = useState<"env" | "branch" | null>(null);
    const [q, setQ] = useState("");
    const [activeIdx, setActiveIdx] = useState(0);
    const [switching, setSwitching] = useState(false);
    const [err, setErr] = useState<string | undefined>();
    const [popStyle, setPopStyle] = useState<CSSProperties | undefined>();

    const rootRef = useRef<HTMLDivElement | null>(null);
    const envRef = useRef<HTMLButtonElement | null>(null);
    const brRef = useRef<HTMLButtonElement | null>(null);
    const popRef = useRef<HTMLDivElement | null>(null);
    const searchRef = useRef<HTMLInputElement | null>(null);
    const itemRefs = useRef(new Map<number, HTMLButtonElement | null>());

    const isGit = vcsStatus !== undefined ? vcsStatus.isGitRepo : worktreeBranch !== undefined;
    const curBranch =
        vcsStatus !== undefined
            ? vcsStatus.isGitRepo
                ? vcsStatus.currentBranch
                : undefined
            : worktreeBranch;
    const hasEnv =
        Boolean(onCopyPath && workspacePath) ||
        Boolean(onChangeInstance && instances?.length) ||
        onToggleWorktree !== undefined;
    const canBranch =
        !disabled &&
        isGit &&
        (onSwitchBranch !== undefined || (vcsStatus?.branches.length ?? 0) > 0);

    useEffect(() => {
        if (!openMenu) return undefined;
        const onDown = (e: MouseEvent) => {
            if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpenMenu(null);
        };
        const onKey = (e: globalThis.KeyboardEvent) => {
            if (e.key === "Escape") {
                e.stopPropagation();
                setOpenMenu(null);
            }
        };
        window.addEventListener("mousedown", onDown);
        window.addEventListener("keydown", onKey);
        return () => {
            window.removeEventListener("mousedown", onDown);
            window.removeEventListener("keydown", onKey);
        };
    }, [openMenu]);

    useEffect(() => {
        if (openMenu === "branch") {
            setQ("");
            setActiveIdx(0);
            setErr(undefined);
            searchRef.current?.focus();
        }
    }, [openMenu]);

    useLayoutEffect(() => {
        if (!openMenu) {
            setPopStyle(undefined);
            return undefined;
        }
        const update = () => {
            const trig = openMenu === "env" ? envRef.current : brRef.current;
            if (!trig) return;
            const r = trig.getBoundingClientRect(),
                w = compact ? 268 : 276,
                h = popRef.current?.offsetHeight ?? 260;
            const vw = window.innerWidth,
                vh = window.innerHeight;
            const left = Math.max(8, Math.min(compact ? r.right - w : r.left, vw - w - 8));
            const below = vh - r.bottom - 14,
                above = r.top - 14;
            const openBelow =
                popoverPlacement === "bottom"
                    ? below >= Math.min(h, 180) || below >= above
                    : above < Math.min(h, 180) && below > above;
            setPopStyle(
                openBelow
                    ? {
                          position: "fixed",
                          top: Math.max(8, r.bottom + 6),
                          left,
                          width: w,
                          maxHeight: Math.max(140, below),
                      }
                    : {
                          position: "fixed",
                          bottom: Math.max(8, vh - r.top + 6),
                          left,
                          width: w,
                          maxHeight: Math.max(140, above),
                      },
            );
        };
        update();
        window.addEventListener("resize", update);
        window.addEventListener("scroll", update, true);
        return () => {
            window.removeEventListener("resize", update);
            window.removeEventListener("scroll", update, true);
        };
    }, [openMenu, compact, popoverPlacement]);

    const sorted = useMemo(
        () =>
            [...(vcsStatus?.branches ?? [])].sort(
                (a, b) =>
                    Number(b.current) - Number(a.current) ||
                    Number(a.remote === true) - Number(b.remote === true) ||
                    a.name.localeCompare(b.name),
            ),
        [vcsStatus?.branches],
    );

    const opts = useMemo<BranchOpt[]>(() => {
        const t = q.trim(),
            low = t.toLowerCase();
        const list: BranchOpt[] = (
            low ? sorted.filter((b) => b.name.toLowerCase().includes(low)) : sorted
        ).map((branch) => ({ kind: "branch", branch }));
        if (
            t &&
            !sorted.some((b) => b.name.toLowerCase() === low) &&
            onSwitchBranch &&
            validBranch(t)
        )
            list.push({ kind: "create", name: t });
        return list;
    }, [sorted, q, onSwitchBranch]);

    const clamped = opts.length ? Math.min(activeIdx, opts.length - 1) : 0;
    useEffect(() => {
        if (openMenu === "branch")
            itemRefs.current.get(clamped)?.scrollIntoView?.({ block: "nearest" });
    }, [clamped, openMenu]);

    const pick = async (opt: BranchOpt) => {
        if (!onSwitchBranch || switching) return;
        if (opt.kind === "branch" && opt.branch.current) {
            setOpenMenu(null);
            return;
        }
        setSwitching(true);
        setErr(undefined);
        try {
            await onSwitchBranch(opt.kind === "create" ? opt.name : opt.branch.name, {
                create: opt.kind === "create",
            });
            setOpenMenu(null);
        } catch (e: unknown) {
            setErr(e instanceof Error ? e.message : String(e));
        } finally {
            setSwitching(false);
        }
    };

    const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (opts.length)
                setActiveIdx(
                    (p) => (p + (e.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length,
                );
        } else if (e.key === "Enter") {
            e.preventDefault();
            if (opts[clamped]) void pick(opts[clamped]);
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setOpenMenu(null);
        }
    };

    const indexed = opts.map((opt, idx) => ({ opt, idx }));
    const localBr = indexed.filter((x) => x.opt.kind === "branch" && x.opt.branch.remote !== true);
    const remoteBr = indexed.filter((x) => x.opt.kind === "branch" && x.opt.branch.remote === true);
    const createOpt = indexed.find((x) => x.opt.kind === "create");

    const renderList = (items: typeof localBr, remote: boolean) =>
        items.map(({ opt, idx }) => {
            if (opt.kind !== "branch") return null;
            const b = opt.branch;
            return (
                <button
                    key={`${remote ? "r" : "l"}-${b.name}`}
                    ref={(el) => {
                        itemRefs.current.set(idx, el);
                    }}
                    type="button"
                    role="option"
                    aria-selected={b.current}
                    disabled={switching}
                    className={`branch-popover-item${idx === clamped ? " branch-popover-item--active" : ""}${b.current ? " branch-popover-item--selected" : ""}`}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => void pick(opt)}
                >
                    <Ic.GitBranchIcon size={12} />
                    <span className="branch-popover-item-name mono" dir="ltr">
                        {b.name}
                    </span>
                    {remote ? (
                        <span className="branch-popover-badge branch-popover-badge--remote">
                            {t("remote")}
                        </span>
                    ) : b.current ? (
                        <>
                            <span className="branch-popover-badge branch-popover-badge--current">
                                {t("current")}
                            </span>
                            <Ic.CheckIcon size={12} />
                        </>
                    ) : b.worktreePath ? (
                        <span className="branch-popover-badge branch-popover-badge--worktree">
                            {t("worktree")}
                        </span>
                    ) : null}
                </button>
            );
        });

    return (
        <div
            ref={rootRef}
            className={`branch-toolbar${compact ? " branch-toolbar--compact" : ""}`}
            data-testid="branch-toolbar"
        >
            <div className="branch-toolbar-slot">
                <button
                    ref={envRef}
                    type="button"
                    className={`branch-toolbar-pill${openMenu === "env" ? " branch-toolbar-pill--open" : ""}`}
                    aria-expanded={hasEnv ? openMenu === "env" : undefined}
                    aria-haspopup={hasEnv ? "dialog" : undefined}
                    aria-label={t("Instance and workspace mode")}
                    disabled={disabled || !hasEnv}
                    title={workspacePath ? `${instanceName}:${workspacePath}` : instanceName}
                    dir="ltr"
                    onClick={() => hasEnv && setOpenMenu((p) => (p === "env" ? null : "env"))}
                >
                    <Ic.MonitorIcon size={12} />
                    <span className="branch-toolbar-pill-text">{instanceName}</span>
                    <span className="branch-toolbar-sep">·</span>
                    <Ic.FolderIcon size={12} />
                    <span>{isWorktree ? t("Worktree") : t("Local copy")}</span>
                    {hasEnv && <Ic.ChevronDownIcon size={11} />}
                </button>

                {openMenu === "env" && hasEnv && (
                    <div
                        ref={popRef}
                        className={`branch-popover branch-popover--${popoverPlacement}`}
                        style={popStyle}
                        role="dialog"
                        aria-label={t("Environment and workspace options")}
                        data-testid="branch-toolbar-env-popover"
                    >
                        {workspacePath && (
                            <div className="branch-popover-path-row">
                                <span
                                    className="branch-popover-path-text mono"
                                    dir="ltr"
                                    title={workspacePath}
                                >
                                    {workspacePath}
                                </span>
                                {onCopyPath && (
                                    <button
                                        type="button"
                                        className="branch-popover-refresh"
                                        aria-label={t("Copy workspace path")}
                                        title={t("Copy path")}
                                        onClick={() => {
                                            onCopyPath(workspacePath);
                                            setOpenMenu(null);
                                        }}
                                    >
                                        <Ic.CopyIcon size={12} />
                                    </button>
                                )}
                            </div>
                        )}
                        {onToggleWorktree && (
                            <>
                                {workspacePath && <div className="branch-popover-divider" />}
                                <div className="branch-popover-section">{t("Workspace Mode")}</div>
                                <div className="branch-popover-list">
                                    {(
                                        [
                                            [
                                                false,
                                                "Local copy",
                                                <Ic.FolderIcon key="f" size={12} />,
                                            ],
                                            [
                                                true,
                                                "Isolated Worktree",
                                                <Ic.GitBranchIcon key="g" size={12} />,
                                            ],
                                        ] as const
                                    ).map(([val, label, icon]) => (
                                        <button
                                            key={label}
                                            type="button"
                                            className={`branch-popover-item${isWorktree === val ? " branch-popover-item--selected" : ""}`}
                                            onClick={() => {
                                                onToggleWorktree(val);
                                                setOpenMenu(null);
                                            }}
                                        >
                                            {icon}
                                            <span className="branch-popover-item-name">
                                                {t(label)}
                                            </span>
                                            {isWorktree === val && <Ic.CheckIcon size={12} />}
                                        </button>
                                    ))}
                                </div>
                            </>
                        )}
                        {onChangeInstance && instances && instances.length > 0 && (
                            <>
                                <div className="branch-popover-divider" />
                                <div className="branch-popover-section">{t("Target Instance")}</div>
                                <div className="branch-popover-list">
                                    {instances.map((e) => {
                                        const cur = e.name === instanceName;
                                        return (
                                            <button
                                                key={e.name}
                                                type="button"
                                                disabled={!e.ready && !cur}
                                                className={`branch-popover-item${cur ? " branch-popover-item--selected" : ""}`}
                                                onClick={() => {
                                                    onChangeInstance(e.name);
                                                    setOpenMenu(null);
                                                }}
                                            >
                                                <span
                                                    className={`status-dot ${e.ready ? "status-dot--completed" : "status-dot--failed"}`}
                                                />
                                                <span
                                                    className="branch-popover-item-name"
                                                    dir="ltr"
                                                >
                                                    {e.name}
                                                </span>
                                                <span className="branch-popover-badge">
                                                    {e.ready ? t("Ready") : t("Offline")}
                                                </span>
                                                {cur && <Ic.CheckIcon size={12} />}
                                            </button>
                                        );
                                    })}
                                </div>
                            </>
                        )}
                    </div>
                )}
            </div>

            {vcsStatus !== undefined && !vcsStatus.isGitRepo ? (
                <span className="branch-toolbar-nogit" data-testid="branch-toolbar-nogit">
                    {t("No git repo")}
                </span>
            ) : isGit && (curBranch !== undefined || vcsLoading) ? (
                <div className="branch-toolbar-slot">
                    <button
                        ref={brRef}
                        type="button"
                        className={`branch-toolbar-pill${openMenu === "branch" ? " branch-toolbar-pill--open" : ""}`}
                        aria-expanded={openMenu === "branch"}
                        aria-haspopup="listbox"
                        aria-label={t("Switch git branch")}
                        disabled={!canBranch}
                        title={
                            curBranch
                                ? t("Current branch: {branch}", { branch: curBranch })
                                : t("Loading branch...")
                        }
                        dir="ltr"
                        data-testid="branch-picker-trigger"
                        onClick={() =>
                            canBranch && setOpenMenu((p) => (p === "branch" ? null : "branch"))
                        }
                    >
                        <Ic.GitBranchIcon size={12} />
                        <span className="branch-toolbar-pill-text mono">
                            {curBranch ?? t("Loading...")}
                        </span>
                        {canBranch && <Ic.ChevronDownIcon size={11} />}
                    </button>

                    {openMenu === "branch" && (
                        <div
                            ref={popRef}
                            className={`branch-popover branch-popover--${popoverPlacement}`}
                            style={popStyle}
                            role="dialog"
                            aria-label={t("Select git branch")}
                            data-testid="branch-picker-popover"
                        >
                            <div className="branch-popover-search-row">
                                <Ic.SearchIcon
                                    size={13}
                                    style={{ color: "var(--text-muted)", flexShrink: 0 }}
                                />
                                <input
                                    ref={searchRef}
                                    type="text"
                                    dir="ltr"
                                    className="branch-popover-search"
                                    aria-label={t("Search or create branch")}
                                    placeholder={t("Search or create branch...")}
                                    value={q}
                                    disabled={switching}
                                    onChange={(e) => {
                                        setQ(e.target.value);
                                        setActiveIdx(0);
                                        setErr(undefined);
                                    }}
                                    onKeyDown={onSearchKey}
                                />
                                {onRefreshVcs && (
                                    <button
                                        type="button"
                                        className="branch-popover-refresh"
                                        aria-label={t("Refresh branches")}
                                        title={t("Refresh branches")}
                                        onClick={onRefreshVcs}
                                    >
                                        <Ic.RefreshIcon size={12} />
                                    </button>
                                )}
                            </div>
                            <div className="branch-popover-list" role="listbox">
                                {!opts.length ? (
                                    <div className="branch-popover-empty">
                                        {vcsLoading
                                            ? t("Loading branches...")
                                            : t("No branches found.")}
                                    </div>
                                ) : (
                                    <>
                                        {localBr.length > 0 && (
                                            <>
                                                <div className="branch-popover-section">
                                                    {t("Local branches")}
                                                </div>
                                                {renderList(localBr, false)}
                                            </>
                                        )}
                                        {remoteBr.length > 0 && (
                                            <>
                                                {localBr.length > 0 && (
                                                    <div className="branch-popover-divider" />
                                                )}
                                                <div className="branch-popover-section">
                                                    {t("Remote branches")}
                                                </div>
                                                {renderList(remoteBr, true)}
                                            </>
                                        )}
                                        {createOpt && createOpt.opt.kind === "create" && (
                                            <>
                                                {(localBr.length > 0 || remoteBr.length > 0) && (
                                                    <div className="branch-popover-divider" />
                                                )}
                                                <button
                                                    ref={(el) => {
                                                        itemRefs.current.set(createOpt.idx, el);
                                                    }}
                                                    type="button"
                                                    role="option"
                                                    aria-selected={false}
                                                    disabled={switching}
                                                    className={`branch-popover-item branch-popover-create${createOpt.idx === clamped ? " branch-popover-item--active" : ""}`}
                                                    onMouseEnter={() => setActiveIdx(createOpt.idx)}
                                                    onClick={() => void pick(createOpt.opt)}
                                                >
                                                    <Ic.PlusIcon size={12} />
                                                    <span className="branch-popover-item-name">
                                                        {t("Create new branch")}{" "}
                                                        <span className="mono" dir="ltr">
                                                            {createOpt.opt.name}
                                                        </span>
                                                    </span>
                                                </button>
                                            </>
                                        )}
                                    </>
                                )}
                            </div>
                            {err && (
                                <div className="branch-popover-error" role="alert">
                                    {err}
                                </div>
                            )}
                        </div>
                    )}
                </div>
            ) : null}
        </div>
    );
}
