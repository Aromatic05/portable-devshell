import { pickPreferredInstanceName } from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useI18n } from "../../lib/i18n.js";
import "../../styles/palette-sidebar.css";
import * as Ic from "../ui/Icons.js";
import { useAsyncAction, useDebouncedQuery } from "../ui/Primitives.js";
import { buildPaletteEntries } from "./palette/PaletteEntries.js";
import {
    fmtPath,
    getViewMeta,
    GROUPS,
    inferName,
    inferRepo,
    initStack,
    resolvePath,
    splitBrowse,
    type CommandPaletteProps,
    type PaletteView,
} from "./palette/PaletteHelpers.js";
import { PaletteEntryGroup, PalettePreviewCard } from "./palette/PaletteViews.js";

export type { CommandPaletteInitialView, CommandPaletteProps } from "./palette/PaletteHelpers.js";

const EMPTY_THREADS: readonly C.ThreadRecord[] = [];
const EMPTY_STRINGS: readonly string[] = [];

export function CommandPalette(props: CommandPaletteProps) {
    const { t } = useI18n();
    const {
        open,
        client,
        onSafe,
        projects,
        threads,
        instances,
        activeThread,
        initialView = "root",
        onClose,
    } = props;

    const [stack, setStack] = useState<PaletteView[]>([{ kind: "root" }]);
    const [query, setQuery] = useState("");
    const [selIdx, setSelIdx] = useState(0);
    const submitAct = useAsyncAction();
    const [includeHidden, setIncludeHidden] = useState(false);

    const inputRef = useRef<HTMLInputElement | null>(null);
    const itemRefs = useRef(new Map<number, HTMLButtonElement | null>());
    const wasOpenRef = useRef(false);
    const prevFocusRef = useRef<HTMLElement | null>(null);
    const focusTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    const focusInput = useCallback(() => {
        if (focusTimer.current) clearTimeout(focusTimer.current);
        focusTimer.current = setTimeout(() => {
            focusTimer.current = undefined;
            inputRef.current?.focus();
        }, 0);
    }, []);
    useEffect(() => () => void (focusTimer.current && clearTimeout(focusTimer.current)), []);

    const view = stack[stack.length - 1] ?? { kind: "root" };
    const canBack = stack.length > 1;

    const pushView = useCallback(
        (v: PaletteView, nextQ = "") => {
            setStack((p) => [...p, v]);
            setQuery(nextQ);
            setSelIdx(0);
            submitAct.clear();
            focusInput();
        },
        [focusInput, submitAct.clear],
    );

    const popView = useCallback(() => {
        setStack((p) => (p.length > 1 ? p.slice(0, -1) : p));
        setQuery("");
        setSelIdx(0);
        submitAct.clear();
        focusInput();
    }, [focusInput, submitAct.clear]);

    const startAddProj = useCallback(() => {
        const ready = instances.filter((i) => i.ready);
        const pool = ready.length ? ready : instances;
        pushView(
            pool.length > 1
                ? { kind: "add-project-instance" }
                : {
                      kind: "add-project-source",
                      instance: pool[0]?.name ?? pickPreferredInstanceName(instances),
                      homeDirectory: pool[0]?.homeDirectory,
                  },
        );
    }, [instances, pushView]);

    useEffect(() => {
        if (!open) return undefined;
        const a = document.activeElement;
        prevFocusRef.current = a instanceof HTMLElement && a !== document.body ? a : null;
        return () => {
            const r = prevFocusRef.current;
            prevFocusRef.current = null;
            if (r) queueMicrotask(() => r.isConnected && r.focus({ preventScroll: true }));
        };
    }, [open]);

    useEffect(() => {
        const was = wasOpenRef.current;
        wasOpenRef.current = open;
        if (!open || was) return;
        const init = initStack(initialView, instances);
        setStack(init);
        setQuery(init[init.length - 1]?.kind === "add-project-browse" ? "~/" : "");
        setSelIdx(0);
        submitAct.clear();
        setIncludeHidden(false);
        inputRef.current?.focus();
    }, [open, initialView, instances, submitAct.clear]);

    const projMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
    const latestByProj = useMemo(() => {
        const m = new Map<string, C.ThreadRecord>();
        for (const th of threads) {
            if (th.lifecycle !== "alive" || th.parentThreadId) continue;
            const prev = m.get(th.projectId);
            if (
                !prev ||
                (th.lastActivity ?? th.updatedAt).localeCompare(
                    prev.lastActivity ?? prev.updatedAt,
                ) > 0
            )
                m.set(th.projectId, th);
        }
        return m;
    }, [threads]);

    const trimmedQ = query.trim();
    const { data: msgHitsData, loading: msgLoading } = useDebouncedQuery(
        open && view.kind === "root" && trimmedQ.length >= 2 && !trimmedQ.startsWith(">"),
        [trimmedQ, client],
        () => client.searchThreads({ query: trimmedQ, limit: 20 }),
        220,
    );
    const msgHits =
        open && view.kind === "root" && trimmedQ.length >= 2 && !trimmedQ.startsWith(">")
            ? (msgHitsData ?? EMPTY_THREADS)
            : EMPTY_THREADS;

    const { data: fileHitsData, loading: fileLoading } = useDebouncedQuery(
        open && view.kind === "files" && Boolean(activeThread),
        [activeThread?.id, trimmedQ, client],
        async () => (await client.listWorkspaceFiles(activeThread!.id, trimmedQ, 60)).files,
        120,
    );
    const fileHits =
        open && view.kind === "files" && activeThread
            ? (fileHitsData ?? EMPTY_STRINGS)
            : EMPTY_STRINGS;

    const bSplit = useMemo(() => splitBrowse(query), [query]);
    const effHidden = includeHidden || bSplit.filter.startsWith(".");
    const browseInst = view.kind === "add-project-browse" ? view.instance : "";
    const {
        data: browseResData,
        loading: browseLoading,
        error: browseErr,
    } = useDebouncedQuery(
        open && view.kind === "add-project-browse",
        [browseInst, bSplit.dir, effHidden, client],
        () =>
            client.browseDirectory({
                instance: browseInst,
                path: bSplit.dir,
                includeHidden: effHidden,
            }),
        90,
    );
    const browseRes = view.kind === "add-project-browse" ? browseResData : undefined;
    const err = submitAct.error ?? (view.kind === "add-project-browse" ? browseErr : undefined);

    const browseIsNew = Boolean(
        view.kind === "add-project-browse" &&
        browseRes &&
        query.trim() &&
        (!browseRes.exists ||
            (bSplit.filter &&
                !browseRes.entries.some(
                    (e) => e.kind === "directory" && e.name === bSplit.filter,
                ))),
    );

    const runSubmit = useCallback(async () => {
        if (submitAct.busy) return;
        if (view.kind === "rename-thread") {
            if (query.trim()) {
                void onSafe(client.updateThread({ threadId: view.thread.id, title: query.trim() }));
                onClose();
            }
            return;
        }
        await submitAct.run(async () => {
            if (view.kind === "add-project-browse") {
                const path = resolvePath(query, browseRes);
                await client.createProject({
                    name: inferName(path),
                    target: { instance: view.instance, path },
                    gitWorktreeDefault: false,
                });
            } else if (view.kind === "add-project-new-git" && query.trim()) {
                await client.initGitProject({
                    name: query.trim(),
                    instance: view.instance,
                    parentDir: "~/projects",
                });
            } else if (view.kind === "add-project-clone" && query.trim()) {
                const url = query.trim();
                await client.cloneGitProject({
                    url,
                    instance: view.instance,
                    parentDir: "~/projects",
                    name: inferRepo(url) || undefined,
                });
            } else return;
            onClose();
        });
    }, [submitAct, view, query, browseRes, client, onSafe, onClose]);

    const closeThen = useCallback(
        (fn: () => void) => () => {
            onClose();
            fn();
        },
        [onClose],
    );
    const setBrowseQuery = useCallback((nextQ: string) => {
        setQuery(nextQ);
        setSelIdx(0);
    }, []);

    const entries = useMemo(
        () =>
            buildPaletteEntries({
                view,
                query,
                props,
                projMap,
                latestByProj,
                msgHits,
                fileHits,
                browseRes,
                browseIsNew,
                browseFilter: bSplit.filter,
                startAddProj,
                pushView,
                closeThen,
                setBrowseQuery,
                runSubmit,
                t,
            }),
        [
            view,
            query,
            props,
            projMap,
            latestByProj,
            msgHits,
            fileHits,
            browseRes,
            browseIsNew,
            bSplit.filter,
            startAddProj,
            pushView,
            closeThen,
            setBrowseQuery,
            runSubmit,
            t,
        ],
    );

    const clamped = entries.length ? Math.min(selIdx, entries.length - 1) : 0;
    useEffect(() => {
        if (open) itemRefs.current.get(clamped)?.scrollIntoView?.({ block: "nearest" });
    }, [open, clamped, view.kind]);

    const isFormView =
        view.kind === "add-project-new-git" ||
        view.kind === "add-project-clone" ||
        view.kind === "rename-thread";

    useEffect(() => {
        if (!open) return undefined;
        const onKey = (e: globalThis.KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
            if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                if (canBack) popView();
                else onClose();
            } else if (
                (e.ctrlKey || e.metaKey) &&
                e.key === "Enter" &&
                (view.kind === "add-project-browse" || isFormView)
            ) {
                e.preventDefault();
                void runSubmit();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [open, canBack, popView, onClose, view.kind, isFormView, runSubmit]);

    const onInputKey = (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Backspace") {
            const el = e.currentTarget;
            if (view.kind === "add-project-browse") {
                if (!query && canBack) return (e.preventDefault(), popView());
                if (
                    el.selectionStart === el.selectionEnd &&
                    el.selectionEnd === query.length &&
                    !bSplit.filter &&
                    query.endsWith("/")
                ) {
                    e.preventDefault();
                    if (browseRes?.parentPath)
                        setBrowseQuery(
                            fmtPath(browseRes.parentPath, browseRes.homePath ?? view.homeDirectory),
                        );
                    else if (canBack) popView();
                    return;
                }
            } else if (!query && canBack) return (e.preventDefault(), popView());
        }
        if (
            e.key === "Tab" &&
            view.kind === "add-project-browse" &&
            entries[clamped]?.id.startsWith("dir-")
        ) {
            e.preventDefault();
            return entries[clamped].run();
        }
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (entries.length)
                setSelIdx(
                    (p) => (p + (e.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length,
                );
            return;
        }
        if (e.key === "Enter") {
            e.preventDefault();
            if (isFormView) void runSubmit();
            else if (entries[clamped]) entries[clamped].run();
            else if (view.kind === "add-project-browse") void runSubmit();
        }
    };

    if (!open) return null;
    const meta = getViewMeta(view, submitAct.busy, browseIsNew);
    const isLtr =
        view.kind === "add-project-browse" ||
        view.kind === "add-project-clone" ||
        view.kind === "add-project-new-git" ||
        view.kind === "files";
    const showChevron = view.kind === "add-project-source" || view.kind === "add-project-instance";
    const emptyText =
        view.kind === "add-project-browse" && browseLoading
            ? t("Loading directories...")
            : view.kind === "files" && fileLoading
              ? t("Searching workspace files...")
              : view.kind === "add-project-browse"
                ? t("No matching subdirectories. Press Ctrl+Enter to add this path.")
                : t("No matching results.");

    return (
        <div
            className="palette-backdrop"
            role="presentation"
            data-testid="command-palette"
            onMouseDown={(e) => e.target === e.currentTarget && onClose()}
        >
            <div
                className="palette-modal palette-modal--drill"
                role="dialog"
                aria-modal="true"
                aria-label={t("Command palette")}
            >
                <div className="palette-input-row palette-input-row--drill">
                    {canBack ? (
                        <button
                            type="button"
                            className="palette-back-btn"
                            aria-label={t("Go back")}
                            title={t("Back (Backspace / Esc)")}
                            onClick={popView}
                        >
                            <Ic.ArrowLeftIcon size={14} />
                        </button>
                    ) : (
                        <Ic.SearchIcon
                            size={16}
                            style={{ color: "var(--text-muted)", flexShrink: 0 }}
                        />
                    )}
                    {meta.crumb && (
                        <span className="palette-breadcrumb" title={meta.crumb}>
                            {meta.crumb}
                        </span>
                    )}
                    <input
                        ref={inputRef}
                        type="text"
                        dir={isLtr ? "ltr" : undefined}
                        className={`palette-input${view.kind === "add-project-browse" || view.kind === "add-project-clone" ? " mono" : ""}`}
                        aria-label={meta.aria}
                        placeholder={meta.ph}
                        value={query}
                        onChange={(e) => {
                            setQuery(e.target.value);
                            setSelIdx(0);
                            submitAct.clear();
                        }}
                        onKeyDown={onInputKey}
                    />
                    {view.kind === "add-project-browse" && (
                        <button
                            type="button"
                            className={`palette-hidden-toggle${effHidden ? " palette-hidden-toggle--active" : ""}`}
                            title={t("Toggle dotfiles")}
                            aria-pressed={effHidden}
                            onClick={() => setIncludeHidden((p) => !p)}
                        >
                            .*
                        </button>
                    )}
                    {meta.submit && (
                        <button
                            type="button"
                            className="palette-submit-btn"
                            disabled={submitAct.busy || !query.trim()}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => void runSubmit()}
                        >
                            <span>{meta.submit}</span>
                            <kbd className="kbd">Ctrl+↵</kbd>
                        </button>
                    )}
                </div>

                {view.kind === "add-project-browse" && browseRes && (
                    <div className="palette-subbar">
                        <span className="palette-subbar-path mono" dir="ltr" title={browseRes.path}>
                            {browseRes.path}
                        </span>
                        <span>
                            {browseIsNew
                                ? t("Path does not exist yet")
                                : t('Adds as "{name}"', {
                                      name: inferName(resolvePath(query, browseRes)),
                                  })}
                        </span>
                    </div>
                )}
                {err && (
                    <div className="palette-error-banner" role="alert">
                        {err}
                    </div>
                )}

                <div className="palette-results" role="listbox">
                    {isFormView ? (
                        <PalettePreviewCard view={view} query={query} />
                    ) : entries.length === 0 ? (
                        <div className="palette-empty">{emptyText}</div>
                    ) : (
                        GROUPS.map((g) => (
                            <PaletteEntryGroup
                                key={g}
                                group={g}
                                entries={entries}
                                clamped={clamped}
                                showChevron={showChevron}
                                itemRefs={itemRefs}
                                onHover={setSelIdx}
                            />
                        ))
                    )}
                    {view.kind === "root" && msgLoading && (
                        <div className="palette-loading-row">{t("Searching messages...")}</div>
                    )}
                </div>

                <div className="palette-footer palette-footer--dynamic">
                    <div className="palette-footer-keys">
                        <span>
                            <kbd className="kbd">↑↓</kbd> {t("Move")}
                        </span>
                        <span>
                            <kbd className="kbd">↵</kbd> {meta.enter}
                        </span>
                        {view.kind === "add-project-browse" && (
                            <span>
                                <kbd className="kbd">Tab</kbd> {t("Complete")}
                            </span>
                        )}
                        {canBack && (
                            <span>
                                <kbd className="kbd">Backspace</kbd> {t("Back")}
                            </span>
                        )}
                        <span>
                            <kbd className="kbd">Esc</kbd> {canBack ? t("Back") : t("Close")}
                        </span>
                    </div>
                    {view.kind === "root" && <span>{t("Type > for actions")}</span>}
                </div>
            </div>
        </div>
    );
}
