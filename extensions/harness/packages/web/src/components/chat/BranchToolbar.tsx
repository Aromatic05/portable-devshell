import type { WorktreeInfo } from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { useHarness, useHarnessSelector, useI18n } from "../../context/HarnessContext.js";
import { normalizeInstances, type InstanceInfo } from "../../lib/format.js";
import styles from "../../styles/Chat.module.css";
import * as Ic from "../ui/Icons.js";
import { Popover } from "../ui/Popover.js";
import { copyClip } from "../ui/Primitives.js";

export interface BranchToolbarProps {
    readonly sessionId: string;
    readonly threadId: string;
    readonly compact?: boolean;
    readonly popoverPlacement?: "top" | "bottom";
}

interface BranchEntry {
    readonly name: string;
    readonly current: boolean;
    readonly remote: boolean;
    readonly worktreePath?: string;
}

type BranchOpt =
    | { readonly kind: "branch"; readonly branch: BranchEntry }
    | { readonly kind: "create"; readonly name: string };

interface ToolbarState {
    readonly openMenu: "env" | "branch" | null;
    readonly q: string;
    readonly activeIdx: number;
    readonly switching: boolean;
    readonly err?: string;
    readonly isGitRepo?: boolean;
    readonly currentBranch?: string;
    readonly branches: readonly string[];
    readonly worktrees: readonly WorktreeInfo[];
    readonly loading: boolean;
    readonly instances: readonly InstanceInfo[];
}

const INVALID_BRANCH = /[\s~^:?*[\]\\]|\.\.|\/\.|\/\/|@\{|\/$|\.$|\.lock$/u;
const validBranch = (raw: string) => {
    const trimmed = raw.trim();
    return (
        trimmed.length > 0 &&
        !trimmed.startsWith("-") &&
        !trimmed.startsWith("/") &&
        !INVALID_BRANCH.test(trimmed)
    );
};

export function BranchToolbar({
    sessionId,
    threadId,
    compact = false,
    popoverPlacement = "top",
}: BranchToolbarProps) {
    const { client, notify } = useHarness();
    const { thread, project, cachedGit } = useHarnessSelector(
        (s) => {
            const sess = s.server.sessions[sessionId];
            return {
                thread: s.server.threads[threadId],
                project: sess ? s.server.projects[sess.projectId] : undefined,
                cachedGit: s.ui.workspaceBySession[sessionId]?.diff?.status,
            };
        },
        (a, b) => a.thread === b.thread && a.project === b.project && a.cachedGit === b.cachedGit,
    );
    const { t } = useI18n();

    const envRef = useRef<HTMLButtonElement | null>(null);
    const brRef = useRef<HTMLButtonElement | null>(null);
    const searchRef = useRef<HTMLInputElement | null>(null);
    const itemRefs = useRef(new Map<number, HTMLButtonElement | null>());

    const [tb, setTbRaw] = useState<ToolbarState>({
        openMenu: null,
        q: "",
        activeIdx: 0,
        switching: false,
        branches: [],
        worktrees: [],
        loading: false,
        instances: [],
    });
    const setTb = useCallback(
        (patch: Partial<ToolbarState>) => setTbRaw((prev) => ({ ...prev, ...patch })),
        [],
    );

    const projectId = project?.id;
    const instanceName = project?.instance || "local";
    const workspacePath = thread?.workspaceOverride?.path ?? project?.path;
    const isWorktree = Boolean(
        thread?.workspaceOverride?.ownedByHarness ||
        (thread?.workspaceOverride?.path &&
            project?.path &&
            thread.workspaceOverride.path !== project.path),
    );
    const isGit = tb.isGitRepo ?? cachedGit?.isRepo ?? Boolean(thread?.workspaceOverride?.branch);
    const curBranch =
        tb.isGitRepo === false
            ? undefined
            : (tb.currentBranch ?? cachedGit?.branch ?? thread?.workspaceOverride?.branch);

    const setMenu = useCallback(
        (openMenu: "env" | "branch" | null) =>
            setTb({
                openMenu,
                ...(openMenu === "branch" ? { q: "", activeIdx: 0, err: undefined } : {}),
            }),
        [setTb],
    );

    const refreshVcs = useCallback(
        async (signal?: AbortSignal) => {
            setTb({ loading: true });
            const req = signal ? { signal } : undefined;
            const [stRes, brRes, wtRes] = await Promise.allSettled([
                client.workspace.gitStatus({ sessionId, threadId }, req),
                client.workspace.gitBranches({ sessionId, threadId }, req),
                projectId
                    ? client.workspace.listWorktrees({ projectId }, req)
                    : Promise.resolve([] as WorktreeInfo[]),
            ]);
            if (signal?.aborted) return;
            const status = stRes.status === "fulfilled" ? stRes.value : undefined;
            const branches = brRes.status === "fulfilled" ? brRes.value : undefined;
            const worktrees = wtRes.status === "fulfilled" ? wtRes.value : undefined;
            if (status && !status.isRepo) {
                setTb({
                    isGitRepo: false,
                    currentBranch: undefined,
                    branches: [],
                    ...(worktrees !== undefined ? { worktrees } : {}),
                    loading: false,
                });
                return;
            }
            setTb({
                ...(status ? { isGitRepo: true, currentBranch: status.branch } : {}),
                ...(branches !== undefined
                    ? { branches, ...(branches.length > 0 ? { isGitRepo: true } : {}) }
                    : {}),
                ...(worktrees !== undefined ? { worktrees } : {}),
                loading: false,
            });
        },
        [client.workspace, projectId, sessionId, setTb, threadId],
    );

    useEffect(() => {
        const ctrl = new AbortController();
        void refreshVcs(ctrl.signal);
        return () => ctrl.abort();
    }, [refreshVcs]);

    useEffect(() => {
        if (tb.openMenu === "env") {
            const ctrl = new AbortController();
            void Promise.allSettled([
                client.workspace.listInstances({ signal: ctrl.signal }),
                projectId
                    ? client.workspace.listWorktrees({ projectId }, { signal: ctrl.signal })
                    : Promise.resolve([] as WorktreeInfo[]),
            ]).then(([instRes, wtRes]) => {
                if (ctrl.signal.aborted) return;
                setTb({
                    ...(instRes.status === "fulfilled"
                        ? { instances: normalizeInstances(instRes.value) }
                        : {}),
                    ...(wtRes.status === "fulfilled" ? { worktrees: wtRes.value } : {}),
                });
            });
            return () => ctrl.abort();
        }
        if (tb.openMenu === "branch") {
            const ctrl = new AbortController();
            void refreshVcs(ctrl.signal);
            const raf = window.requestAnimationFrame(() => searchRef.current?.focus());
            return () => {
                ctrl.abort();
                window.cancelAnimationFrame(raf);
            };
        }
        return undefined;
    }, [tb.openMenu, client.workspace, projectId, refreshVcs, setTb]);

    const worktreeByBranch = useMemo(() => {
        const map = new Map<string, string>();
        for (const wt of tb.worktrees) {
            if (wt.branch) map.set(wt.branch, wt.path);
        }
        return map;
    }, [tb.worktrees]);

    const sortedBranches = useMemo<readonly BranchEntry[]>(() => {
        const names = new Set(tb.branches);
        if (curBranch) names.add(curBranch);
        return Array.from(names)
            .map((raw) => {
                const remote = raw.startsWith("remotes/") || raw.startsWith("origin/");
                const name = raw.startsWith("remotes/") ? raw.slice(8) : raw;
                const wtPath = !remote ? worktreeByBranch.get(name) : undefined;
                return {
                    name,
                    current: !remote && name === curBranch,
                    remote,
                    ...(wtPath ? { worktreePath: wtPath } : {}),
                };
            })
            .sort(
                (a, b) =>
                    Number(b.current) - Number(a.current) ||
                    Number(a.remote) - Number(b.remote) ||
                    a.name.localeCompare(b.name),
            );
    }, [tb.branches, curBranch, worktreeByBranch]);

    const opts = useMemo<readonly BranchOpt[]>(() => {
        const trimmed = tb.q.trim();
        const low = trimmed.toLowerCase();
        const list: BranchOpt[] = (
            low ? sortedBranches.filter((b) => b.name.toLowerCase().includes(low)) : sortedBranches
        ).map((branch) => ({ kind: "branch", branch }));
        if (
            trimmed &&
            !sortedBranches.some((b) => b.name.toLowerCase() === low) &&
            validBranch(trimmed)
        ) {
            list.push({ kind: "create", name: trimmed });
        }
        return list;
    }, [sortedBranches, tb.q]);

    const clamped = opts.length > 0 ? Math.min(tb.activeIdx, opts.length - 1) : 0;

    useEffect(() => {
        if (tb.openMenu === "branch") {
            itemRefs.current.get(clamped)?.scrollIntoView?.({ block: "nearest" });
        }
    }, [clamped, tb.openMenu]);

    const pickBranch = async (opt: BranchOpt) => {
        if (tb.switching) return;
        if (opt.kind === "branch" && opt.branch.current) {
            setMenu(null);
            return;
        }
        setTb({ switching: true, err: undefined });
        try {
            const target = opt.kind === "create" ? opt.name : opt.branch.name;
            await client.workspace.gitSwitchBranch({
                sessionId,
                threadId,
                branch: target,
                ...(opt.kind === "create" ? { create: true } : {}),
            });
            setTb({ switching: false, err: undefined, openMenu: null });
            void refreshVcs();
        } catch (err) {
            setTb({
                switching: false,
                err: err instanceof Error ? err.message : String(err),
            });
        }
    };

    const createWorktree = async () => {
        if (!projectId || tb.switching) return;
        setTb({ switching: true, err: undefined });
        try {
            const wt = await client.workspace.createWorktree({
                projectId,
                sessionId,
                ...(curBranch ? { baseRef: curBranch } : {}),
            });
            notify(t("Copied {path}", { path: wt.path }), "success");
            setTb({ switching: false, worktrees: [...tb.worktrees, wt] });
        } catch (err) {
            setTb({ switching: false, err: err instanceof Error ? err.message : String(err) });
        }
    };

    const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (opts.length > 0) {
                setTb({
                    activeIdx:
                        (clamped + (e.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length,
                });
            }
        } else if (e.key === "Enter") {
            e.preventDefault();
            if (opts[clamped]) void pickBranch(opts[clamped]!);
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setMenu(null);
        }
    };

    const indexed = opts.map((opt, idx) => ({ opt, idx }));
    const localBr = indexed.filter((x) => x.opt.kind === "branch" && !x.opt.branch.remote);
    const remoteBr = indexed.filter((x) => x.opt.kind === "branch" && x.opt.branch.remote);
    const createOpt = indexed.find((x) => x.opt.kind === "create");

    const renderBranchList = (items: typeof localBr, remote: boolean) =>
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
                    disabled={tb.switching}
                    className={`${styles.branchPopoverItem}${idx === clamped ? ` ${styles.branchPopoverItemActive}` : ""}${b.current ? ` ${styles.branchPopoverItemSelected}` : ""}`}
                    onMouseEnter={() => setTb({ activeIdx: idx })}
                    onClick={() => void pickBranch(opt)}
                >
                    <Ic.GitBranchIcon size={12} />
                    <span className={`${styles.branchPopoverItemName} ${styles.mono}`} dir="ltr">
                        {b.name}
                    </span>
                    {remote ? (
                        <span
                            className={`${styles.branchPopoverBadge} ${styles.branchPopoverBadgeRemote}`}
                        >
                            {t("remote")}
                        </span>
                    ) : b.current ? (
                        <span
                            className={`${styles.branchPopoverBadge} ${styles.branchPopoverBadgeCurrent}`}
                        >
                            {t("current")}
                        </span>
                    ) : b.worktreePath ? (
                        <span
                            className={`${styles.branchPopoverBadge} ${styles.branchPopoverBadgeWorktree}`}
                        >
                            {t("worktree")}
                        </span>
                    ) : null}
                    {!remote && b.current && <Ic.CheckIcon size={12} />}
                </button>
            );
        });

    const hasEnv = Boolean(workspacePath || instanceName);

    return (
        <div
            className={`${styles.branchToolbar}${compact ? ` ${styles.branchToolbarCompact}` : ""}`}
            data-testid="branch-toolbar"
        >
            <div className={styles.branchToolbarSlot}>
                <button
                    ref={envRef}
                    type="button"
                    className={`${styles.branchToolbarPill}${tb.openMenu === "env" ? ` ${styles.branchToolbarPillOpen}` : ""}`}
                    aria-expanded={hasEnv ? tb.openMenu === "env" : undefined}
                    aria-haspopup={hasEnv ? "dialog" : undefined}
                    aria-label={t("Instance and workspace mode")}
                    title={`${instanceName} · ${isWorktree ? t("Worktree") : t("Local copy")}${workspacePath ? ` · ${workspacePath}` : ""}`}
                    dir="ltr"
                    onClick={() => setMenu(tb.openMenu === "env" ? null : "env")}
                >
                    <Ic.MonitorIcon size={12} />
                    <span className={styles.branchToolbarPillText}>{instanceName}</span>
                    {hasEnv && <Ic.ChevronDownIcon size={11} />}
                </button>

                <Popover
                    open={tb.openMenu === "env"}
                    anchorRef={envRef}
                    onClose={() => setMenu(null)}
                    placement={popoverPlacement}
                    align={compact ? "right" : "left"}
                    width={compact ? 268 : 276}
                    estHeight={240}
                    minFlipHeight={160}
                    role="dialog"
                    ariaLabel={t("Environment and workspace options")}
                    testId="branch-toolbar-env-popover"
                    className={styles.branchPopover}
                >
                    {workspacePath && (
                        <>
                            <div className={styles.branchPopoverPathRow}>
                                <span
                                    className={`${styles.branchPopoverPathText} ${styles.mono}`}
                                    dir="ltr"
                                    title={workspacePath}
                                >
                                    {workspacePath}
                                </span>
                                <button
                                    type="button"
                                    className={styles.branchPopoverRefresh}
                                    aria-label={t("Copy workspace path")}
                                    title={t("Copy path")}
                                    onClick={() => {
                                        copyClip(workspacePath);
                                        notify(t("Copied {path}", { path: workspacePath }), "info");
                                        setMenu(null);
                                    }}
                                >
                                    <Ic.CopyIcon size={12} />
                                </button>
                            </div>
                            <div className={styles.branchPopoverDivider} />
                        </>
                    )}

                    <div className={styles.branchPopoverSection}>{t("Workspace Mode")}</div>
                    <div className={styles.branchPopoverList}>
                        <div
                            className={`${styles.branchPopoverItem} ${styles.branchPopoverItemSelected}`}
                        >
                            {isWorktree ? (
                                <Ic.GitBranchIcon size={12} />
                            ) : (
                                <Ic.FolderIcon size={12} />
                            )}
                            <span className={styles.branchPopoverItemName}>
                                {isWorktree ? t("Isolated Worktree") : t("Local copy")}
                            </span>
                            {isWorktree && (
                                <span
                                    className={`${styles.branchPopoverBadge} ${styles.branchPopoverBadgeWorktree}`}
                                >
                                    {t("worktree")}
                                </span>
                            )}
                            <Ic.CheckIcon size={12} />
                        </div>
                        {isGit && projectId && (
                            <button
                                type="button"
                                disabled={tb.switching}
                                className={`${styles.branchPopoverItem} ${styles.branchPopoverCreate}`}
                                onClick={() => void createWorktree()}
                            >
                                <Ic.PlusIcon size={12} />
                                <span className={styles.branchPopoverItemName}>
                                    {t("Create Worktree")}
                                </span>
                            </button>
                        )}
                    </div>

                    {tb.worktrees.length > 0 && (
                        <>
                            <div className={styles.branchPopoverDivider} />
                            <div className={styles.branchPopoverSection}>{t("Worktrees")}</div>
                            <div className={styles.branchPopoverList}>
                                {tb.worktrees.map((wt) => (
                                    <button
                                        key={wt.id}
                                        type="button"
                                        className={styles.branchPopoverItem}
                                        title={wt.path}
                                        onClick={() => {
                                            copyClip(wt.path);
                                            notify(t("Copied {path}", { path: wt.path }), "info");
                                        }}
                                    >
                                        <Ic.GitBranchIcon size={12} />
                                        <span
                                            className={`${styles.branchPopoverItemName} ${styles.mono}`}
                                            dir="ltr"
                                        >
                                            {wt.branch || wt.path}
                                        </span>
                                        <span
                                            className={`${styles.branchPopoverBadge} ${styles.branchPopoverBadgeWorktree}`}
                                        >
                                            {t("worktree")}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        </>
                    )}

                    {tb.instances.length > 0 && (
                        <>
                            <div className={styles.branchPopoverDivider} />
                            <div className={styles.branchPopoverSection}>
                                {t("Target Instance")}
                            </div>
                            <div className={styles.branchPopoverList}>
                                {tb.instances.map((entry) => {
                                    const cur = entry.name === instanceName;
                                    return (
                                        <div
                                            key={entry.name}
                                            className={`${styles.branchPopoverItem}${cur ? ` ${styles.branchPopoverItemSelected}` : ""}`}
                                        >
                                            <span
                                                className={`${styles.statusDot} ${entry.ready ? styles.statusDotCompleted : styles.statusDotFailed}`}
                                            />
                                            <span
                                                className={styles.branchPopoverItemName}
                                                dir="ltr"
                                            >
                                                {entry.name}
                                            </span>
                                            <span className={styles.branchPopoverBadge}>
                                                {entry.ready ? t("Ready") : t("Offline")}
                                            </span>
                                            {cur && <Ic.CheckIcon size={12} />}
                                        </div>
                                    );
                                })}
                            </div>
                        </>
                    )}
                </Popover>
            </div>

            {tb.isGitRepo === false ? (
                <span className={styles.branchToolbarNogit} data-testid="branch-toolbar-nogit">
                    {t("No git repo")}
                </span>
            ) : isGit && (curBranch !== undefined || tb.loading) ? (
                <div className={styles.branchToolbarSlot}>
                    <button
                        ref={brRef}
                        type="button"
                        className={`${styles.branchToolbarPill}${tb.openMenu === "branch" ? ` ${styles.branchToolbarPillOpen}` : ""}`}
                        aria-expanded={tb.openMenu === "branch"}
                        aria-haspopup="listbox"
                        aria-label={t("Switch git branch")}
                        title={
                            curBranch
                                ? t("Current branch: {branch}", { branch: curBranch })
                                : t("Loading branch...")
                        }
                        dir="ltr"
                        data-testid="branch-picker-trigger"
                        onClick={() => setMenu(tb.openMenu === "branch" ? null : "branch")}
                    >
                        <Ic.GitBranchIcon size={12} />
                        <span className={`${styles.branchToolbarPillText} ${styles.mono}`}>
                            {curBranch ?? t("Loading...")}
                        </span>
                        <Ic.ChevronDownIcon size={11} />
                    </button>

                    <Popover
                        open={tb.openMenu === "branch"}
                        anchorRef={brRef}
                        onClose={() => setMenu(null)}
                        placement={popoverPlacement}
                        align={compact ? "right" : "left"}
                        width={compact ? 268 : 276}
                        estHeight={280}
                        minFlipHeight={180}
                        role="dialog"
                        ariaLabel={t("Select git branch")}
                        testId="branch-picker-popover"
                        className={styles.branchPopover}
                    >
                        <div className={styles.branchPopoverSearchRow}>
                            <Ic.SearchIcon
                                size={13}
                                style={{ color: "var(--text-muted)", flexShrink: 0 }}
                            />
                            <input
                                ref={searchRef}
                                type="text"
                                dir="ltr"
                                className={styles.branchPopoverSearch}
                                aria-label={t("Search or create branch")}
                                placeholder={t("Search or create branch...")}
                                value={tb.q}
                                disabled={tb.switching}
                                onChange={(e) =>
                                    setTb({ q: e.target.value, activeIdx: 0, err: undefined })
                                }
                                onKeyDown={onSearchKey}
                            />
                            <button
                                type="button"
                                className={styles.branchPopoverRefresh}
                                aria-label={t("Refresh branches")}
                                title={t("Refresh branches")}
                                onClick={() => void refreshVcs()}
                            >
                                <Ic.RefreshIcon size={12} />
                            </button>
                        </div>

                        <div className={styles.branchPopoverList} role="listbox">
                            {opts.length === 0 ? (
                                <div className={styles.branchPopoverEmpty}>
                                    {tb.loading
                                        ? t("Loading branches...")
                                        : t("No branches found.")}
                                </div>
                            ) : (
                                <>
                                    {localBr.length > 0 && (
                                        <>
                                            <div className={styles.branchPopoverSection}>
                                                {t("Local branches")}
                                            </div>
                                            {renderBranchList(localBr, false)}
                                        </>
                                    )}
                                    {remoteBr.length > 0 && (
                                        <>
                                            {localBr.length > 0 && (
                                                <div className={styles.branchPopoverDivider} />
                                            )}
                                            <div className={styles.branchPopoverSection}>
                                                {t("Remote branches")}
                                            </div>
                                            {renderBranchList(remoteBr, true)}
                                        </>
                                    )}
                                    {tb.worktrees.length > 0 && !tb.q.trim() && (
                                        <>
                                            <div className={styles.branchPopoverDivider} />
                                            <div className={styles.branchPopoverSection}>
                                                {t("Worktrees")}
                                            </div>
                                            {tb.worktrees.map((wt) => (
                                                <button
                                                    key={wt.id}
                                                    type="button"
                                                    className={styles.branchPopoverItem}
                                                    title={wt.path}
                                                    onClick={() => {
                                                        copyClip(wt.path);
                                                        notify(
                                                            t("Copied {path}", { path: wt.path }),
                                                            "info",
                                                        );
                                                    }}
                                                >
                                                    <Ic.GitBranchIcon size={12} />
                                                    <span
                                                        className={`${styles.branchPopoverItemName} ${styles.mono}`}
                                                        dir="ltr"
                                                    >
                                                        {wt.branch || wt.path}
                                                    </span>
                                                    <span
                                                        className={`${styles.branchPopoverBadge} ${styles.branchPopoverBadgeWorktree}`}
                                                    >
                                                        {t("worktree")}
                                                    </span>
                                                </button>
                                            ))}
                                        </>
                                    )}
                                    {createOpt && createOpt.opt.kind === "create" && (
                                        <>
                                            {(localBr.length > 0 || remoteBr.length > 0) && (
                                                <div className={styles.branchPopoverDivider} />
                                            )}
                                            <button
                                                ref={(el) => {
                                                    itemRefs.current.set(createOpt.idx, el);
                                                }}
                                                type="button"
                                                role="option"
                                                aria-selected={false}
                                                disabled={tb.switching}
                                                className={`${styles.branchPopoverItem} ${styles.branchPopoverCreate}${createOpt.idx === clamped ? ` ${styles.branchPopoverItemActive}` : ""}`}
                                                onMouseEnter={() =>
                                                    setTb({ activeIdx: createOpt.idx })
                                                }
                                                onClick={() => void pickBranch(createOpt.opt)}
                                            >
                                                <Ic.PlusIcon size={12} />
                                                <span className={styles.branchPopoverItemName}>
                                                    {t("Create new branch")}{" "}
                                                    <span className={styles.mono} dir="ltr">
                                                        {createOpt.opt.name}
                                                    </span>
                                                </span>
                                            </button>
                                        </>
                                    )}
                                </>
                            )}
                        </div>

                        {tb.err && (
                            <div className={styles.branchPopoverError} role="alert">
                                {tb.err}
                            </div>
                        )}
                    </Popover>
                </div>
            ) : null}
        </div>
    );
}
