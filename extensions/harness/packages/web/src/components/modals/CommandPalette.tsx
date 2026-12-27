import {
    pickPreferredInstanceName,
    type HarnessClient,
} from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent,
    type ReactNode,
} from "react";
import * as Fmt from "../../lib/format.js";
import { t, useI18n } from "../../lib/i18n.js";
import "../../styles/palette-sidebar.css";
import * as Ic from "../ui/Icons.js";
import { Dot, Monogram, parseTable, useAsyncAction, useDebouncedQuery } from "../ui/Primitives.js";
import type { SettingsTabId } from "./SettingsModal.js";

export type CommandPaletteInitialView = "root" | "add-project" | "projects" | "files";

export interface CommandPaletteProps {
    open: boolean;
    client: HarnessClient;
    onSafe: (p: Promise<unknown>) => Promise<void>;
    projects: readonly C.ProjectRecord[];
    threads: readonly C.ThreadRecord[];
    instances: readonly C.InstanceStatusEntry[];
    activeThread?: C.ThreadRecord;
    pinnedThreadIds?: ReadonlySet<string>;
    initialView?: CommandPaletteInitialView;
    onClose: () => void;
    onSelectThread: (threadId: string) => void;
    onOpenNewThread: (projectId?: string) => void;
    onOpenProjectSettings: (projectId: string) => void;
    onOpenSpawnModal: () => void;
    onOpenSettings: (tab: SettingsTabId) => void;
    onToggleTheme: () => void;
    onToggleThreadDetails: () => void;
    onToggleTerminalDrawer: () => void;
    onToggleWorkspaceSheet: () => void;
    onToggleSidebar: () => void;
    onOpenScratchSession: (instance?: string) => void | Promise<void>;
    onOpenFindInThread: () => void;
    onOpenShortcuts: () => void;
    onOpenWorkspaceFile: (filePath: string) => void;
    onTogglePinThread: (thread: C.ThreadRecord) => void;
    onForkThread: (threadId: string) => void;
    onSettleThread?: (threadId: string, unsettle?: boolean) => void;
    onRegenerateTitle?: (threadId: string) => void;
    onCopyPromptLink?: () => void;
    onTriageIssue?: () => void;
    onReopenClosedThread?: () => void;
    hasClosedThread?: boolean;
    onCopyPath: (path: string) => void;
    onCopyThreadLink: (thread: C.ThreadRecord) => void;
    onCopyTranscriptPath?: (thread: C.ThreadRecord) => void;
}

type PaletteView =
    | { kind: "root" | "projects" | "add-project-instance" | "files" }
    | {
          kind:
              | "add-project-source"
              | "add-project-browse"
              | "add-project-new-git"
              | "add-project-clone";
          instance: string;
          homeDirectory?: string;
      }
    | { kind: "rename-thread"; thread: C.ThreadRecord };

type GroupName =
    | "Quick Actions"
    | "Active Thread"
    | "Projects"
    | "Sessions"
    | "In Messages"
    | "Instances"
    | "Add Project"
    | "Folders"
    | "Files";

interface Entry {
    id: string;
    group: GroupName;
    label: string;
    sub?: string;
    badge?: string;
    hint?: string;
    kw: string;
    monoSub?: boolean;
    monoLabel?: boolean;
    icon: ReactNode;
    score?: number;
    run: () => void;
}

const EMPTY_THREADS: readonly C.ThreadRecord[] = [];
const EMPTY_STRINGS: readonly string[] = [];

const GROUPS: readonly GroupName[] = [
    "Quick Actions",
    "Active Thread",
    "Projects",
    "Sessions",
    "In Messages",
    "Instances",
    "Add Project",
    "Folders",
    "Files",
];

const pe = (
    id: string,
    group: GroupName,
    label: string,
    sub: string | undefined,
    kw: string,
    icon: ReactNode,
    run: () => void,
    extra?: Pick<Entry, "badge" | "hint" | "monoSub" | "monoLabel">,
): Entry => ({ id, group, label, sub, kw, icon, run, ...extra });

const scoreToken = (tok: string, text: string): number => {
    if (!text) return 0;
    if (text === tok) return 220;
    if (text.startsWith(tok)) return 140;
    const idx = text.indexOf(tok);
    if (idx !== -1) return idx === 0 || /[\s/\-_.:]/u.test(text[idx - 1]) ? 95 : 55;
    let ti = 0,
        streak = 0,
        bonus = 0;
    for (let i = 0; i < text.length && ti < tok.length; i += 1) {
        if (text[i] === tok[ti]) {
            ti += 1;
            streak += 1;
            bonus += streak * 3;
        } else streak = 0;
    }
    return ti === tok.length ? 12 + Math.min(30, bonus) : 0;
};

const rank = (list: Entry[], q: string): Entry[] => {
    const tokens = q.trim().toLowerCase().split(/\s+/u).filter(Boolean);
    if (!tokens.length) return list;
    return list
        .map((e) => {
            const l = e.label.toLowerCase(),
                s = (e.sub ?? "").toLowerCase(),
                k = e.kw.toLowerCase();
            let total = 0;
            for (const t of tokens) {
                const best = Math.max(
                    scoreToken(t, l) * 2,
                    scoreToken(t, s),
                    Math.round(scoreToken(t, k) * 0.8),
                );
                if (!best) return { ...e, score: 0 };
                total += best;
            }
            return { ...e, score: total };
        })
        .filter((e) => (e.score ?? 0) > 0)
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
};

const splitBrowse = (raw: string) => {
    const t = raw.trimStart();
    if (!t) return { dir: "~/", filter: "" };
    if (t.endsWith("/")) return { dir: t, filter: "" };
    const slash = t.lastIndexOf("/");
    if (slash !== -1) return { dir: t.slice(0, slash + 1), filter: t.slice(slash + 1) };
    return t === "~" ? { dir: "~", filter: "" } : { dir: "~/", filter: t };
};
const fmtPath = (abs: string, home?: string): string => {
    const c = abs.replace(/\/+$/u, "") || "/";
    if (home) {
        const h = home.replace(/\/+$/u, "");
        if (c === h) return "~/";
        if (c.startsWith(`${h}/`)) return `~/${c.slice(h.length + 1)}/`;
    }
    return c === "/" ? "/" : `${c}/`;
};
const inferName = (raw: string): string => {
    const c = raw.replace(/\/+$/u, "");
    return !c || c === "~" || c === "/" || c === "."
        ? "workspace"
        : c.slice(c.lastIndexOf("/") + 1) || "workspace";
};
const inferRepo = (url: string): string => {
    const c = url
        .trim()
        .replace(/\/+$/u, "")
        .replace(/\.git$/iu, "");
    return c ? c.slice(Math.max(c.lastIndexOf("/"), c.lastIndexOf(":")) + 1) : "";
};
const resolvePath = (raw: string, res?: C.DirectoryBrowseResponse): string => {
    const t = raw.trim();
    if (!t) return res?.path ?? "~/";
    if (t.endsWith("/") && res) return res.path;
    const h = res?.homePath?.replace(/\/+$/u, "");
    if (h) {
        if (t === "~" || t === "~/") return h;
        if (t.startsWith("~/")) return `${h}/${t.slice(2).replace(/\/+$/u, "")}`;
    }
    return t.replace(/\/+$/u, "") || "/";
};

const initStack = (
    view: CommandPaletteInitialView,
    insts: readonly C.InstanceStatusEntry[],
): PaletteView[] => {
    if (view === "projects" || view === "files") return [{ kind: view }];
    if (view === "add-project") {
        const ready = insts.filter((i) => i.ready);
        const list = ready.length ? ready : insts;
        if (list.length > 1) return [{ kind: "add-project-instance" }];
        const p = list[0];
        return [
            {
                kind: "add-project-source",
                instance: p?.name ?? pickPreferredInstanceName(insts),
                homeDirectory: p?.homeDirectory,
            },
        ];
    }
    return [{ kind: "root" }];
};

const VIEW_META = Object.fromEntries(
    parseTable(`
root||Search commands, projects, and sessions|Search sessions, projects, or type > for actions...|Select
projects|Projects|Filter projects or start without a project|Filter projects...|Select
add-project-instance|Add Project · Instance|Select target DevShell instance|Pick target DevShell instance...|Select
add-project-source|Add Project · {i}|Choose how to add project|Choose project source...|Select
add-project-browse|Browse · {i}|Directory path|~/path/to/workspace|Open folder
add-project-new-git|New Git Repo · {i}|New Git repository name|Repository name (e.g. my-service)|Create
add-project-clone|Clone URL · {i}|Git repository URL|https://github.com/org/repo.git or git@github.com:org/repo.git|Clone
files|Go to File|Search workspace files|Type a file path to jump...|Open file
rename-thread|Rename Thread|New thread title|Enter new thread title...|Save
`).map(([k, crumb, aria, ph, enter]) => [k, { crumb, aria, ph, enter }]),
) as Record<PaletteView["kind"], { crumb: string; aria: string; ph: string; enter: string }>;

function getViewMeta(view: PaletteView, submitting: boolean, browseIsNew: boolean) {
    const m = VIEW_META[view.kind];
    const inst = "instance" in view ? view.instance : "";
    const submit =
        view.kind === "add-project-browse"
            ? submitting
                ? t("Adding...")
                : browseIsNew
                  ? t("Create & Add")
                  : t("Add")
            : view.kind === "add-project-new-git"
              ? submitting
                  ? t("Creating...")
                  : t("Create")
              : view.kind === "add-project-clone"
                ? submitting
                    ? t("Cloning...")
                    : t("Clone")
                : view.kind === "rename-thread"
                  ? t("Save")
                  : undefined;
    return {
        crumb: m.crumb ? t(m.crumb, { i: inst }) : undefined,
        aria: t(m.aria),
        ph: t(m.ph),
        enter: t(m.enter),
        submit,
    };
}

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
        pinnedThreadIds,
        initialView = "root",
        onClose,
        onSelectThread,
        onOpenNewThread,
        onOpenProjectSettings,
        onOpenSpawnModal,
        onOpenSettings,
        onToggleTheme,
        onToggleThreadDetails,
        onToggleTerminalDrawer,
        onToggleWorkspaceSheet,
        onToggleSidebar,
        onOpenScratchSession,
        onOpenFindInThread,
        onOpenShortcuts,
        onOpenWorkspaceFile,
        onTogglePinThread,
        onForkThread,
        onSettleThread,
        onRegenerateTitle,
        onCopyPromptLink,
        onTriageIssue,
        onReopenClosedThread,
        hasClosedThread = false,
        onCopyPath,
        onCopyThreadLink,
        onCopyTranscriptPath,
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
    useEffect(
        () => () => {
            if (focusTimer.current) clearTimeout(focusTimer.current);
        },
        [],
    );

    const view = stack[stack.length - 1] ?? { kind: "root" };
    const canBack = stack.length > 1;
    const hasActive = Boolean(activeThread);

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
        if (pool.length > 1) pushView({ kind: "add-project-instance" });
        else
            pushView({
                kind: "add-project-source",
                instance: pool[0]?.name ?? pickPreferredInstanceName(instances),
                homeDirectory: pool[0]?.homeDirectory,
            });
    }, [instances, pushView]);

    useEffect(() => {
        if (!open) return undefined;
        const a = document.activeElement;
        prevFocusRef.current = a instanceof HTMLElement && a !== document.body ? a : null;
        return () => {
            const r = prevFocusRef.current;
            prevFocusRef.current = null;
            if (r)
                queueMicrotask(() => {
                    if (r.isConnected) r.focus({ preventScroll: true });
                });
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
        for (const t of threads) {
            if (t.lifecycle !== "alive" || t.parentThreadId) continue;
            const prev = m.get(t.projectId);
            if (
                !prev ||
                (t.lastActivity ?? t.updatedAt).localeCompare(prev.lastActivity ?? prev.updatedAt) >
                    0
            )
                m.set(t.projectId, t);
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
            } else if (view.kind === "add-project-new-git") {
                const name = query.trim();
                if (!name) return;
                await client.initGitProject({
                    name,
                    instance: view.instance,
                    parentDir: "~/projects",
                });
            } else if (view.kind === "add-project-clone") {
                const url = query.trim();
                if (!url) return;
                await client.cloneGitProject({
                    url,
                    instance: view.instance,
                    parentDir: "~/projects",
                    name: inferRepo(url) || undefined,
                });
            }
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

    const entries = useMemo<Entry[]>(() => {
        if (view.kind === "root") {
            const trimmed = query.trimStart();
            const actionsOnly = trimmed.startsWith(">");
            const effQ = actionsOnly ? trimmed.slice(1).trim() : query.trim();
            const quickRows: Array<
                [string, string, string, string, ReactNode, () => void, string?, boolean?]
            > = [
                [
                    "act-add-project",
                    "Add Project",
                    "Create, browse ~/ folder, or clone a Git repository",
                    "add new project repo workspace folder clone git init",
                    <Ic.FolderIcon size={14} />,
                    startAddProj,
                    "Drill down",
                ],
                [
                    "act-new-session",
                    "New Session",
                    "Start a new conversation thread or switch project",
                    "new session thread chat create switch project",
                    <Ic.EditSquareIcon size={14} />,
                    () => pushView({ kind: "projects" }),
                ],
                [
                    "act-scratch",
                    "Start without a project",
                    "Open a scratch session immediately",
                    "scratch no project quick session temporary",
                    <Ic.SparklesIcon size={14} />,
                    closeThen(() => void onOpenScratchSession()),
                    "Ctrl+Alt+N",
                ],
                [
                    "act-goto-file",
                    "Go to File",
                    "Search workspace files and open in Files panel",
                    "go to file open search workspace code",
                    <Ic.FileIcon size={14} />,
                    () => pushView({ kind: "files" }),
                    "Files",
                    true,
                ],
                [
                    "act-find-thread",
                    "Find in Thread",
                    "Search messages and tool output in active thread",
                    "find search transcript messages thread",
                    <Ic.SearchIcon size={14} />,
                    closeThen(onOpenFindInThread),
                    "Ctrl+F",
                    true,
                ],
                [
                    "act-spawn",
                    "Spawn Subagent",
                    "Delegate a task to a child agent",
                    "spawn child subagent delegate agent",
                    <Ic.PlusIcon size={14} />,
                    closeThen(onOpenSpawnModal),
                    undefined,
                    true,
                ],
                [
                    "act-compact",
                    "Compact Context",
                    "Summarize and shrink active conversation context",
                    "compact context tokens shrink summarize",
                    <Ic.SparklesIcon size={14} />,
                    closeThen(() => {
                        if (activeThread) void onSafe(client.compactThread(activeThread.id));
                    }),
                    "/compact",
                    true,
                ],
                [
                    "act-memory",
                    "Open Memory",
                    "Browse and manage saved memories",
                    "memory sqlite notes recall",
                    <Ic.BrainIcon size={14} />,
                    closeThen(() => onOpenSettings("memory")),
                ],
                [
                    "act-providers",
                    "Agent Providers",
                    "Configure Native, Claude, Codex, and ACP drivers",
                    "providers drivers models claude codex acp native agy",
                    <Ic.CpuIcon size={14} />,
                    closeThen(() => onOpenSettings("providers")),
                ],
                [
                    "act-settings",
                    "Open Settings",
                    "Appearance, projects, shortcuts, and environments",
                    "settings preferences configuration",
                    <Ic.SettingsIcon size={14} />,
                    closeThen(() => onOpenSettings("general")),
                    "⌘,",
                ],
                [
                    "act-theme",
                    "Toggle Theme",
                    "Switch between Dark and Light mode",
                    "theme dark light appearance mode",
                    <Ic.SunIcon size={14} />,
                    closeThen(onToggleTheme),
                ],
                [
                    "act-details",
                    "Toggle Thread Details",
                    "Show or hide compact floating session summary",
                    "details context card summary",
                    <Ic.ListDetailsIcon size={14} />,
                    closeThen(onToggleThreadDetails),
                ],
                [
                    "act-terminal",
                    "Toggle Terminal Drawer",
                    "Open or close bottom workspace terminal",
                    "terminal shell console drawer",
                    <Ic.PanelBottomIcon size={14} />,
                    closeThen(onToggleTerminalDrawer),
                ],
                [
                    "act-sheet",
                    "Toggle Workspace Sheet",
                    "Open multi-tab Diff, Files, Subagents, and Tools sheet",
                    "workspace sheet diff files panel open",
                    <Ic.PanelRightIcon size={14} />,
                    closeThen(onToggleWorkspaceSheet),
                ],
                [
                    "act-sidebar",
                    "Toggle Sidebar",
                    "Collapse or expand workspace sidebar",
                    "sidebar collapse expand navigation",
                    <Ic.PanelLeftIcon size={14} />,
                    closeThen(onToggleSidebar),
                ],
                [
                    "act-shortcuts",
                    "Keyboard Shortcuts",
                    "View navigation, composer, and panel shortcuts",
                    "keyboard shortcuts hotkeys keybindings help",
                    <Ic.CommandIcon size={14} />,
                    closeThen(onOpenShortcuts),
                    "⌘/",
                ],
                ...(onCopyPromptLink
                    ? [
                          [
                              "act-copy-prompt-link",
                              "Copy Prompt Link",
                              "Copy shareable URL with current draft prefilled",
                              "copy prompt link url share draft",
                              <Ic.LinkIcon size={14} />,
                              closeThen(onCopyPromptLink),
                          ] as [string, string, string, string, ReactNode, () => void],
                      ]
                    : []),
                ...(onTriageIssue
                    ? [
                          [
                              "act-triage-issue",
                              "Triage an Issue",
                              "Open a scratch thread prefilled with daemon diagnostics",
                              "triage issue bug diagnostics health report",
                              <Ic.ShieldAlertIcon size={14} />,
                              closeThen(onTriageIssue),
                          ] as [string, string, string, string, ReactNode, () => void],
                      ]
                    : []),
                ...(onReopenClosedThread && hasClosedThread
                    ? [
                          [
                              "act-reopen-closed",
                              "Reopen Closed Thread",
                              "Jump back to the most recently closed or switched-away thread",
                              "reopen closed thread history undo back",
                              <Ic.RotateCcwIcon size={14} />,
                              closeThen(onReopenClosedThread),
                              "⌘⇧T",
                          ] as [string, string, string, string, ReactNode, () => void, string],
                      ]
                    : []),
            ];
            const list: Entry[] = quickRows
                .filter((r) => !r[7] || hasActive)
                .map(([id, label, sub, kw, icon, run, hint]) =>
                    pe(
                        id,
                        "Quick Actions",
                        t(label),
                        t(sub),
                        `${kw} ${label}`,
                        icon,
                        run,
                        hint ? { hint: t(hint) } : undefined,
                    ),
                );

            if (activeThread) {
                const pinned =
                    activeThread.pinned === true || pinnedThreadIds?.has(activeThread.id) === true;
                const archived = activeThread.lifecycle === "archived";
                const tRows: Array<
                    [string, string, string, string, ReactNode, () => void, Pick<Entry, "monoSub">?]
                > = [
                    [
                        "pin",
                        pinned ? "Unpin Thread" : "Pin Thread",
                        activeThread.title,
                        "pin unpin thread favorite",
                        <Ic.PinIcon size={14} />,
                        closeThen(() => onTogglePinThread(activeThread)),
                    ],
                    [
                        "rename",
                        "Rename Thread",
                        activeThread.title,
                        "rename title thread edit",
                        <Ic.PencilIcon size={14} />,
                        () =>
                            pushView(
                                { kind: "rename-thread", thread: activeThread },
                                activeThread.title,
                            ),
                    ],
                    [
                        "fork",
                        "Fork Thread",
                        "Branch a new conversation from current history",
                        "fork clone branch duplicate",
                        <Ic.GitBranchIcon size={14} />,
                        closeThen(() => onForkThread(activeThread.id)),
                    ],
                    ...(onSettleThread
                        ? [
                              [
                                  "settle",
                                  activeThread.lifecycle === "settled"
                                      ? "Reopen Thread"
                                      : "Settle Thread",
                                  activeThread.title,
                                  "settle reopen finish complete thread",
                                  activeThread.lifecycle === "settled" ? (
                                      <Ic.RotateCcwIcon size={14} />
                                  ) : (
                                      <Ic.CheckIcon size={14} />
                                  ),
                                  closeThen(() =>
                                      onSettleThread(
                                          activeThread.id,
                                          activeThread.lifecycle === "settled",
                                      ),
                                  ),
                              ] as [string, string, string, string, ReactNode, () => void],
                          ]
                        : []),
                    ...(onRegenerateTitle
                        ? [
                              [
                                  "regen-title",
                                  "Regenerate Title",
                                  activeThread.title,
                                  "regenerate title auto rename summarize",
                                  <Ic.SparklesIcon size={14} />,
                                  closeThen(() => onRegenerateTitle(activeThread.id)),
                              ] as [string, string, string, string, ReactNode, () => void],
                          ]
                        : []),
                    [
                        "clear",
                        "Clear Thread",
                        "Clear conversation transcript",
                        "clear reset history transcript",
                        <Ic.TrashIcon size={14} />,
                        closeThen(() => void onSafe(client.clearThread(activeThread.id))),
                    ],
                    [
                        "archive",
                        archived ? "Unarchive Thread" : "Archive Thread",
                        activeThread.title,
                        archived ? "unarchive restore" : "archive hide done",
                        archived ? <Ic.RotateCcwIcon size={14} /> : <Ic.ArchiveIcon size={14} />,
                        closeThen(
                            () =>
                                void onSafe(
                                    client.updateThread({
                                        threadId: activeThread.id,
                                        archived: !archived,
                                    }),
                                ),
                        ),
                    ],
                    [
                        "copy-path",
                        "Copy Thread Path",
                        activeThread.path,
                        "copy path address",
                        <Ic.CopyIcon size={14} />,
                        closeThen(() => onCopyPath(activeThread.path)),
                        { monoSub: true },
                    ],
                    [
                        "copy-link",
                        "Copy Thread Link",
                        activeThread.title,
                        "copy link url share",
                        <Ic.CopyIcon size={14} />,
                        closeThen(() => onCopyThreadLink(activeThread)),
                    ],
                    ...(onCopyTranscriptPath
                        ? ([
                              [
                                  "copy-transcript-path",
                                  "Copy Transcript Path",
                                  activeThread.path,
                                  "copy transcript jsonl file path export",
                                  <Ic.FileIcon size={14} />,
                                  closeThen(() => onCopyTranscriptPath(activeThread)),
                                  { monoSub: true },
                              ],
                          ] as typeof tRows)
                        : []),
                ];
                tRows.forEach(([k, l, s, kw, ic, run, ex]) =>
                    list.push(
                        pe(
                            `thread-act-${k}`,
                            "Active Thread",
                            t(l),
                            t(s),
                            `${kw} ${l}`,
                            ic,
                            run,
                            ex,
                        ),
                    ),
                );
            }
            if (!actionsOnly) {
                for (const p of projects) {
                    const latest = latestByProj.get(p.id);
                    list.push(
                        pe(
                            `proj-${p.id}`,
                            "Projects",
                            p.name,
                            `${p.target.instance} · ${p.target.path}`,
                            `${p.name} ${p.target.instance} ${p.target.path}`,
                            <Monogram name={p.name} />,
                            closeThen(() =>
                                latest ? onSelectThread(latest.id) : onOpenNewThread(p.id),
                            ),
                            { hint: latest ? t("Open latest") : t("New session") },
                        ),
                        pe(
                            `proj-new-thread-${p.id}`,
                            "Projects",
                            t("New thread in {name}", { name: p.name }),
                            `${p.target.instance}:${p.target.path}`,
                            `new thread session ${p.name} ${p.target.instance}`,
                            <Ic.PlusIcon size={14} />,
                            closeThen(() => onOpenNewThread(p.id)),
                            { hint: t("New session") },
                        ),
                        pe(
                            `proj-settings-${p.id}`,
                            "Projects",
                            t("Project Settings: {name}", { name: p.name }),
                            t("Runtime, instructions, memory, permissions & scripts"),
                            `project settings ${p.name} instructions scripts`,
                            <Ic.SettingsIcon size={14} />,
                            closeThen(() => onOpenProjectSettings(p.id)),
                            { hint: t("Settings") },
                        ),
                    );
                }
                for (const t of threads) {
                    const proj = projMap.get(t.projectId);
                    list.push(
                        pe(
                            `thread-${t.id}`,
                            "Sessions",
                            t.title,
                            t.path,
                            `${t.title} ${t.path} ${t.sid} ${t.driverKind} ${t.target.instance} ${proj?.name ?? ""}`,
                            <span className="palette-thread-dot" aria-hidden="true" />,
                            closeThen(() => onSelectThread(t.id)),
                            {
                                badge: proj?.name,
                                hint: `${t.target.instance} · ${Fmt.formatDriverLabel(t.driverKind)}`,
                                monoSub: true,
                            },
                        ),
                    );
                }
            }
            const ranked = rank(list, effQ);
            if (!actionsOnly && effQ.length >= 2) {
                for (const h of msgHits)
                    ranked.push(
                        pe(
                            `msg-hit-${h.id}`,
                            "In Messages",
                            h.title,
                            t("Matched in messages · {path}", { path: h.path }),
                            "",
                            <Ic.MessageSquareIcon size={14} />,
                            closeThen(() => onSelectThread(h.id)),
                            { badge: projMap.get(h.projectId)?.name, hint: h.target.instance },
                        ),
                    );
            }
            return ranked;
        }
        if (view.kind === "projects") {
            return rank(
                [
                    ...projects.map((p) =>
                        pe(
                            `switch-proj-${p.id}`,
                            "Projects",
                            p.name,
                            `${p.target.instance} · ${p.target.path}`,
                            `${p.name} ${p.target.instance} ${p.target.path}`,
                            <Monogram name={p.name} />,
                            closeThen(() => onOpenNewThread(p.id)),
                            { hint: t("New session") },
                        ),
                    ),
                    pe(
                        "switch-no-project",
                        "Quick Actions",
                        t("No project"),
                        t("Start a scratch session without creating a project"),
                        "no project scratch empty quick",
                        <Ic.SparklesIcon size={14} />,
                        closeThen(() => void onOpenScratchSession()),
                        { hint: "Ctrl+Alt+N" },
                    ),
                    pe(
                        "switch-add-project",
                        "Quick Actions",
                        t("+ Add Project"),
                        t("Create, browse ~/ folder, or clone a repository"),
                        "add project new folder clone git",
                        <Ic.PlusIcon size={14} />,
                        startAddProj,
                    ),
                ],
                query,
            );
        }
        if (view.kind === "add-project-instance") {
            const sorted = [...instances].sort(
                (a, b) =>
                    Number(b.ready) - Number(a.ready) ||
                    (a.kind === "local"
                        ? -1
                        : b.kind === "local"
                          ? 1
                          : a.name.localeCompare(b.name)),
            );
            return rank(
                sorted.map((i) =>
                    pe(
                        `inst-${i.name}`,
                        "Instances",
                        i.name,
                        i.homeDirectory ??
                            (i.kind === "local" ? t("Local host") : t("Remote DevShell")),
                        `${i.name} ${i.kind ?? ""} ${i.homeDirectory ?? ""}`,
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                            <Dot status={i.ready ? "completed" : "failed"} />
                            <Ic.MonitorIcon size={14} />
                        </span>,
                        () =>
                            pushView({
                                kind: "add-project-source",
                                instance: i.name,
                                homeDirectory: i.homeDirectory,
                            }),
                        {
                            hint: i.ready ? t("Ready") : t("Offline"),
                            monoSub: Boolean(i.homeDirectory),
                        },
                    ),
                ),
                query,
            );
        }
        if (view.kind === "add-project-source") {
            const base = { instance: view.instance, homeDirectory: view.homeDirectory };
            return rank(
                [
                    pe(
                        "src-new-git",
                        "Add Project",
                        t("New project"),
                        t("Create a new Git repository by name on {instance}", {
                            instance: view.instance,
                        }),
                        "new project create git init repo",
                        <Ic.PlusIcon size={14} />,
                        () => pushView({ kind: "add-project-new-git", ...base }),
                        { hint: "git init" },
                    ),
                    pe(
                        "src-browse",
                        "Add Project",
                        t("Browse folder"),
                        t("Browse directories on {instance} (~/...)", { instance: view.instance }),
                        "browse folder directory filesystem path home",
                        <Ic.FolderIcon size={14} />,
                        () => pushView({ kind: "add-project-browse", ...base }, "~/"),
                        { hint: "~/" },
                    ),
                    pe(
                        "src-clone",
                        "Add Project",
                        t("Git URL"),
                        t("Clone a remote repository URL onto {instance}", {
                            instance: view.instance,
                        }),
                        "git url clone remote github gitlab",
                        <Ic.GlobeIcon size={14} />,
                        () => pushView({ kind: "add-project-clone", ...base }),
                        { hint: "git clone" },
                    ),
                ],
                query,
            );
        }
        if (view.kind === "add-project-browse") {
            const list: Entry[] = [];
            const home = browseRes?.homePath ?? view.homeDirectory;
            const fLow = bSplit.filter.toLowerCase();
            if (browseRes?.parentPath && !fLow) {
                const disp = fmtPath(browseRes.parentPath, home);
                list.push(
                    pe(
                        "browse-parent",
                        "Folders",
                        "..",
                        browseRes.parentPath,
                        ".. parent up",
                        <Ic.FolderIcon size={14} />,
                        () => {
                            setQuery(disp);
                            setSelIdx(0);
                        },
                        { hint: t("Parent folder"), monoLabel: true, monoSub: true },
                    ),
                );
            }
            const dirs = (browseRes?.entries ?? [])
                .filter(
                    (e) => e.kind === "directory" && (!fLow || e.name.toLowerCase().includes(fLow)),
                )
                .sort(
                    (a, b) =>
                        (fLow
                            ? Number(b.name.toLowerCase().startsWith(fLow)) -
                              Number(a.name.toLowerCase().startsWith(fLow))
                            : 0) || a.name.localeCompare(b.name),
                );
            for (const d of dirs) {
                const disp = fmtPath(d.path, home);
                list.push(
                    pe(
                        `dir-${d.path}`,
                        "Folders",
                        d.name,
                        d.path,
                        d.name,
                        <Ic.FolderIcon size={14} />,
                        () => {
                            setQuery(disp);
                            setSelIdx(0);
                        },
                        { hint: t("Open"), monoLabel: true, monoSub: true },
                    ),
                );
            }
            if (browseIsNew) {
                const resolved = resolvePath(query, browseRes);
                const name = inferName(resolved);
                list.push(
                    pe(
                        "browse-create-and-add",
                        "Add Project",
                        t('Create & Add "{name}"', { name }),
                        `${resolved} · ${view.instance}`,
                        name,
                        <Ic.PlusIcon size={14} />,
                        () => void runSubmit(),
                        { hint: "Enter", monoSub: true },
                    ),
                );
            }
            return list;
        }
        if (view.kind === "files") {
            return rank(
                fileHits.map((fp) =>
                    pe(
                        `file-${fp}`,
                        "Files",
                        fp,
                        undefined,
                        fp,
                        <Ic.FileIcon size={14} />,
                        closeThen(() => onOpenWorkspaceFile(fp)),
                        { monoLabel: true, hint: t("Open") },
                    ),
                ),
                query,
            );
        }
        return [];
    }, [
        view,
        query,
        projects,
        threads,
        hasActive,
        activeThread,
        pinnedThreadIds,
        instances,
        projMap,
        latestByProj,
        msgHits,
        browseRes,
        browseIsNew,
        bSplit.filter,
        fileHits,
        startAddProj,
        pushView,
        closeThen,
        runSubmit,
        client,
        onSafe,
        t,
    ]);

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
                if (!query && canBack) {
                    e.preventDefault();
                    popView();
                    return;
                }
                if (
                    el.selectionStart === el.selectionEnd &&
                    el.selectionEnd === query.length &&
                    !bSplit.filter &&
                    query.endsWith("/")
                ) {
                    e.preventDefault();
                    if (browseRes?.parentPath) {
                        setQuery(
                            fmtPath(browseRes.parentPath, browseRes.homePath ?? view.homeDirectory),
                        );
                        setSelIdx(0);
                    } else if (canBack) popView();
                    return;
                }
            } else if (!query && canBack) {
                e.preventDefault();
                popView();
                return;
            }
        }
        if (
            e.key === "Tab" &&
            view.kind === "add-project-browse" &&
            entries[clamped]?.id.startsWith("dir-")
        ) {
            e.preventDefault();
            entries[clamped].run();
            return;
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

    const renderPreviewCard = () => {
        const isNew = view.kind === "add-project-new-git";
        const isClone = view.kind === "add-project-clone";
        const repo = isClone ? inferRepo(query) : "";
        const title = isNew
            ? query.trim() || t("New Git project")
            : isClone
              ? repo || t("Clone Git repository")
              : view.kind === "rename-thread"
                ? query.trim() || view.thread.title
                : "";
        const sub = isNew
            ? query.trim()
                ? t("Creates ~/projects/{name} on {instance}", {
                      name: query.trim(),
                      instance: view.instance,
                  })
                : t("Initializes inside ~/projects/ on {instance}", { instance: view.instance })
            : isClone
              ? repo
                  ? t("Clones into ~/projects/{repo} on {instance}", {
                        repo,
                        instance: view.instance,
                    })
                  : t("Clones into ~/projects/ on {instance}", { instance: view.instance })
              : view.kind === "rename-thread"
                ? view.thread.path
                : "";
        return (
            <div
                className="palette-preview-card"
                data-testid={
                    isNew
                        ? "palette-new-git-preview"
                        : isClone
                          ? "palette-clone-preview"
                          : undefined
                }
            >
                <span className="palette-preview-icon">
                    {isNew ? (
                        <Ic.FolderIcon size={15} />
                    ) : isClone ? (
                        <Ic.GlobeIcon size={15} />
                    ) : (
                        <Ic.PencilIcon size={15} />
                    )}
                </span>
                <div className="palette-preview-copy">
                    <span className="palette-preview-title">{title}</span>
                    <span className="palette-preview-sub mono" dir="ltr">
                        {sub}
                    </span>
                </div>
            </div>
        );
    };

    const renderGroup = (g: GroupName) => {
        const items = entries
            .map((entry, idx) => ({ entry, idx }))
            .filter((x) => x.entry.group === g);
        if (!items.length) return null;
        const showChevron =
            view.kind === "add-project-source" || view.kind === "add-project-instance";
        return (
            <div key={g} className="palette-group">
                <div className="palette-group-label">{t(g)}</div>
                {items.map(({ entry, idx }) => (
                    <button
                        key={entry.id}
                        ref={(el) => {
                            itemRefs.current.set(idx, el);
                        }}
                        type="button"
                        role="option"
                        aria-selected={idx === clamped}
                        className={`palette-item${idx === clamped ? " palette-item--active" : ""}`}
                        onMouseEnter={() => setSelIdx(idx)}
                        onClick={() => entry.run()}
                    >
                        <span className="palette-item-icon">{entry.icon}</span>
                        <span className="palette-item-text">
                            <span
                                className={`palette-item-label${entry.monoLabel ? " mono" : ""}`}
                                dir={entry.monoLabel ? "ltr" : undefined}
                            >
                                {entry.label}
                            </span>
                            {entry.sub && (
                                <span
                                    className={`palette-item-sub${entry.monoSub ? " mono" : ""}`}
                                    dir={entry.monoSub ? "ltr" : undefined}
                                >
                                    {entry.sub}
                                </span>
                            )}
                        </span>
                        <span className="palette-item-meta">
                            {entry.badge && (
                                <span className="palette-item-badge">{entry.badge}</span>
                            )}
                            {entry.hint && <span className="palette-item-hint">{entry.hint}</span>}
                            {showChevron && <Ic.ChevronRightIcon size={13} />}
                        </span>
                    </button>
                ))}
            </div>
        );
    };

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
            onMouseDown={(e) => {
                if (e.target === e.currentTarget) onClose();
            }}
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
                            <svg
                                width={14}
                                height={14}
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth={1.8}
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden="true"
                            >
                                <path d="M19 12H5M11 6L5 12L11 18" />
                            </svg>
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
                        renderPreviewCard()
                    ) : entries.length === 0 ? (
                        <div className="palette-empty">{emptyText}</div>
                    ) : (
                        GROUPS.map(renderGroup)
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
