import type {
    DirectoryBrowseResponse,
    InstanceStatusEntry,
    ProjectRecord,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent,
    type ReactNode,
} from "react";
import { formatDriverLabel, getMonogramTone, getProjectMonogram } from "../../lib/format.js";
import "../../styles/palette-sidebar.css";
import type { SettingsTabId } from "./SettingsModal.js";
import { pickPreferredInstanceName } from "./NewProjectModal.js";
import {
    ArchiveIcon,
    BrainIcon,
    ChevronRightIcon,
    CommandIcon,
    CopyIcon,
    CpuIcon,
    EditSquareIcon,
    FileIcon,
    FolderIcon,
    GitBranchIcon,
    GlobeIcon,
    ListDetailsIcon,
    MessageSquareIcon,
    MonitorIcon,
    PanelBottomIcon,
    PanelLeftIcon,
    PanelRightIcon,
    PencilIcon,
    PinIcon,
    PlusIcon,
    RotateCcwIcon,
    SearchIcon,
    SettingsIcon,
    SparklesIcon,
    SunIcon,
    TrashIcon,
} from "../ui/Icons.js";

export type CommandPaletteInitialView = "root" | "add-project" | "projects" | "files";

export interface CommandPaletteProps {
    open: boolean;
    projects: readonly ProjectRecord[];
    threads: readonly ThreadRecord[];
    hasActiveThread: boolean;
    initialView?: CommandPaletteInitialView;
    instances?: readonly InstanceStatusEntry[];
    activeThread?: ThreadRecord;
    pinnedThreadIds?: ReadonlySet<string>;
    onClose: () => void;
    onSelectThread: (threadId: string) => void;
    onOpenNewThread: (projectId?: string) => void;
    onOpenNewProject: () => void;
    onOpenProjectSettings: (projectId: string) => void;
    onOpenSpawnModal: () => void;
    onOpenSettings: (tab: SettingsTabId) => void;
    onToggleTheme: () => void;
    onToggleThreadDetails: () => void;
    onToggleTerminalDrawer: () => void;
    onToggleWorkspaceSheet: () => void;
    onCompactContext: () => void;
    onToggleSidebar: () => void;
    onOpenScratchSession?: (instance?: string) => void | Promise<void>;
    onOpenFindInThread?: () => void;
    onOpenShortcuts?: () => void;
    onBrowseDirectory?: (input: {
        instance?: string;
        path?: string;
        includeHidden?: boolean;
    }) => Promise<DirectoryBrowseResponse>;
    onCreateProject?: (input: {
        name: string;
        instance: string;
        path: string;
        gitWorktreeDefault?: boolean;
    }) => Promise<void>;
    onInitGitProject?: (input: {
        name: string;
        instance?: string;
        parentDir?: string;
    }) => Promise<void>;
    onCloneGitProject?: (input: {
        url: string;
        instance?: string;
        parentDir?: string;
        name?: string;
    }) => Promise<void>;
    onSearchMessages?: (query: string) => Promise<ThreadRecord[]>;
    onSearchWorkspaceFiles?: (query: string) => Promise<string[]>;
    onOpenWorkspaceFile?: (filePath: string) => void;
    onTogglePinThread?: (thread: ThreadRecord) => void;
    onRenameThread?: (threadId: string, title: string) => void;
    onForkThread?: (threadId: string) => void;
    onClearThread?: (threadId: string) => void;
    onArchiveThread?: (threadId: string, archived?: boolean) => void;
    onCopyPath?: (path: string) => void;
    onCopyThreadLink?: (thread: ThreadRecord) => void;
}

type PaletteView =
    | { kind: "root" }
    | { kind: "projects" }
    | { kind: "add-project-instance" }
    | { kind: "add-project-source"; instance: string; homeDirectory?: string }
    | { kind: "add-project-browse"; instance: string; homeDirectory?: string }
    | { kind: "add-project-new-git"; instance: string; homeDirectory?: string }
    | { kind: "add-project-clone"; instance: string; homeDirectory?: string }
    | { kind: "files" }
    | { kind: "rename-thread"; thread: ThreadRecord };

type PaletteGroupName =
    | "Quick Actions"
    | "Active Thread"
    | "Projects"
    | "Sessions"
    | "In Messages"
    | "Instances"
    | "Add Project"
    | "Folders"
    | "Files";

interface PaletteEntry {
    id: string;
    group: PaletteGroupName;
    label: string;
    subtitle?: string;
    badge?: string;
    hint?: string;
    keywords: string;
    monoSub?: boolean;
    monoLabel?: boolean;
    icon: ReactNode;
    score?: number;
    run: () => void;
}

function ArrowLeftGlyph() {
    return (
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
    );
}

function scoreSingleToken(token: string, text: string): number {
    if (text.length === 0) {
        return 0;
    }
    if (text === token) {
        return 220;
    }
    if (text.startsWith(token)) {
        return 140;
    }
    const idx = text.indexOf(token);
    if (idx !== -1) {
        const prevChar = idx > 0 ? text[idx - 1] : " ";
        const isBoundary =
            prevChar === " " ||
            prevChar === "/" ||
            prevChar === "-" ||
            prevChar === "_" ||
            prevChar === "." ||
            prevChar === ":";
        return isBoundary ? 95 : 55;
    }
    // Fuzzy subsequence match
    let ti = 0;
    let consecutive = 0;
    let bonus = 0;
    for (let i = 0; i < text.length && ti < token.length; i += 1) {
        if (text[i] === token[ti]) {
            ti += 1;
            consecutive += 1;
            bonus += consecutive * 3;
        } else {
            consecutive = 0;
        }
    }
    if (ti === token.length) {
        return 12 + Math.min(30, bonus);
    }
    return 0;
}

function scorePaletteMatch(
    rawQuery: string,
    label: string,
    subtitle: string | undefined,
    keywords: string,
): number {
    const trimmed = rawQuery.trim().toLowerCase();
    if (trimmed.length === 0) {
        return 1;
    }
    const tokens = trimmed.split(/\s+/u).filter((t) => t.length > 0);
    const lLabel = label.toLowerCase();
    const lSub = (subtitle ?? "").toLowerCase();
    const lKey = keywords.toLowerCase();

    let total = 0;
    for (const token of tokens) {
        const sLabel = scoreSingleToken(token, lLabel) * 2;
        const sSub = scoreSingleToken(token, lSub);
        const sKey = Math.round(scoreSingleToken(token, lKey) * 0.8);
        const best = Math.max(sLabel, sSub, sKey);
        if (best === 0) {
            return 0;
        }
        total += best;
    }
    return total;
}

function splitBrowseInput(rawInput: string): { dirPath: string; filterSegment: string } {
    const trimmed = rawInput.trimStart();
    if (trimmed.length === 0) {
        return { dirPath: "~/", filterSegment: "" };
    }
    if (trimmed.endsWith("/")) {
        return { dirPath: trimmed, filterSegment: "" };
    }
    const lastSlash = trimmed.lastIndexOf("/");
    if (lastSlash !== -1) {
        return {
            dirPath: trimmed.slice(0, lastSlash + 1),
            filterSegment: trimmed.slice(lastSlash + 1),
        };
    }
    if (trimmed === "~") {
        return { dirPath: "~", filterSegment: "" };
    }
    return { dirPath: "~/", filterSegment: trimmed };
}

function formatDisplayBrowsePath(absPath: string, homePath?: string): string {
    const clean = absPath.replace(/\/+$/u, "") || "/";
    if (homePath !== undefined && homePath.length > 0) {
        const cleanHome = homePath.replace(/\/+$/u, "");
        if (clean === cleanHome) {
            return "~/";
        }
        if (clean.startsWith(`${cleanHome}/`)) {
            return `~/${clean.slice(cleanHome.length + 1)}/`;
        }
    }
    return clean === "/" ? "/" : `${clean}/`;
}

function inferProjectNameFromPath(rawPath: string): string {
    const cleaned = rawPath.replace(/\/+$/u, "");
    if (cleaned.length === 0 || cleaned === "~" || cleaned === "/" || cleaned === ".") {
        return "workspace";
    }
    const idx = cleaned.lastIndexOf("/");
    const leaf = idx === -1 ? cleaned : cleaned.slice(idx + 1);
    return leaf.length > 0 ? leaf : "workspace";
}

function inferRepoNameFromUrl(rawUrl: string): string {
    const cleaned = rawUrl
        .trim()
        .replace(/\/+$/u, "")
        .replace(/\.git$/iu, "");
    if (cleaned.length === 0) {
        return "";
    }
    const slashIdx = cleaned.lastIndexOf("/");
    const colonIdx = cleaned.lastIndexOf(":");
    const cut = Math.max(slashIdx, colonIdx);
    return cut === -1 ? cleaned : cleaned.slice(cut + 1);
}

function resolveSubmitPath(
    rawInput: string,
    browseResponse: DirectoryBrowseResponse | undefined,
): string {
    const trimmed = rawInput.trim();
    if (trimmed.length === 0) {
        return browseResponse?.path ?? "~/";
    }
    if (trimmed.endsWith("/") && browseResponse !== undefined) {
        return browseResponse.path;
    }
    const home = browseResponse?.homePath;
    if (home !== undefined && home.length > 0) {
        if (trimmed === "~" || trimmed === "~/") {
            return home;
        }
        if (trimmed.startsWith("~/")) {
            return `${home.replace(/\/+$/u, "")}/${trimmed.slice(2).replace(/\/+$/u, "")}`;
        }
    }
    return trimmed.replace(/\/+$/u, "") || "/";
}

function buildAddProjectStack(
    instances: readonly InstanceStatusEntry[],
    includeRootUnderneath: boolean,
): PaletteView[] {
    const readyInstances = instances.filter((entry) => entry.ready);
    const pool = readyInstances.length > 0 ? readyInstances : instances;
    const base: PaletteView[] = includeRootUnderneath ? [{ kind: "root" }] : [];
    if (pool.length > 1) {
        return [...base, { kind: "add-project-instance" }];
    }
    const picked = pool[0];
    const instanceName = picked?.name ?? pickPreferredInstanceName(instances);
    return [
        ...base,
        {
            kind: "add-project-source",
            instance: instanceName,
            homeDirectory: picked?.homeDirectory,
        },
    ];
}

function buildInitialViewStack(
    initialView: CommandPaletteInitialView,
    instances: readonly InstanceStatusEntry[],
): PaletteView[] {
    switch (initialView) {
        case "projects":
            return [{ kind: "projects" }];
        case "files":
            return [{ kind: "files" }];
        case "add-project":
            return buildAddProjectStack(instances, false);
        case "root":
        default:
            return [{ kind: "root" }];
    }
}

const EMPTY_INSTANCES: readonly InstanceStatusEntry[] = [];

export function CommandPalette({
    open,
    projects,
    threads,
    hasActiveThread,
    initialView = "root",
    instances = EMPTY_INSTANCES,
    activeThread,
    pinnedThreadIds,
    onClose,
    onSelectThread,
    onOpenNewThread,
    onOpenNewProject,
    onOpenProjectSettings,
    onOpenSpawnModal,
    onOpenSettings,
    onToggleTheme,
    onToggleThreadDetails,
    onToggleTerminalDrawer,
    onToggleWorkspaceSheet,
    onCompactContext,
    onToggleSidebar,
    onOpenScratchSession,
    onOpenFindInThread,
    onOpenShortcuts,
    onBrowseDirectory,
    onCreateProject,
    onInitGitProject,
    onCloneGitProject,
    onSearchMessages,
    onSearchWorkspaceFiles,
    onOpenWorkspaceFile,
    onTogglePinThread,
    onRenameThread,
    onForkThread,
    onClearThread,
    onArchiveThread,
    onCopyPath,
    onCopyThreadLink,
}: CommandPaletteProps) {
    const [viewStack, setViewStack] = useState<PaletteView[]>([{ kind: "root" }]);
    const [query, setQuery] = useState("");
    const [selectedIndex, setSelectedIndex] = useState(0);
    const [submitting, setSubmitting] = useState(false);
    const [actionError, setActionError] = useState<string | undefined>(undefined);

    // Debounced message search state (root view)
    const [messageHits, setMessageHits] = useState<ThreadRecord[]>([]);
    const [messageSearching, setMessageSearching] = useState(false);
    const messageReqRef = useRef(0);

    // Workspace files search state (files view)
    const [fileHits, setFileHits] = useState<string[]>([]);
    const [filesLoading, setFilesLoading] = useState(false);
    const fileReqRef = useRef(0);

    // ~/ Directory browser state (add-project-browse view)
    const [browseResponse, setBrowseResponse] = useState<DirectoryBrowseResponse | undefined>(
        undefined,
    );
    const [browseLoading, setBrowseLoading] = useState(false);
    const [includeHidden, setIncludeHidden] = useState(false);
    const browseReqRef = useRef(0);

    const inputRef = useRef<HTMLInputElement | null>(null);
    const itemRefs = useRef<Map<number, HTMLButtonElement | null>>(new Map());
    const wasOpenRef = useRef(false);
    const previousFocusRef = useRef<HTMLElement | null>(null);
    const focusTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    const scheduleInputFocus = useCallback((): void => {
        if (focusTimerRef.current !== undefined) {
            clearTimeout(focusTimerRef.current);
        }
        focusTimerRef.current = setTimeout(() => {
            focusTimerRef.current = undefined;
            inputRef.current?.focus();
        }, 0);
    }, []);

    useEffect(() => {
        return () => {
            if (focusTimerRef.current !== undefined) {
                clearTimeout(focusTimerRef.current);
                focusTimerRef.current = undefined;
            }
        };
    }, []);

    const currentView: PaletteView = viewStack[viewStack.length - 1] ?? { kind: "root" };
    const canGoBack = viewStack.length > 1;
    const hasInlineProjectFlows =
        onBrowseDirectory !== undefined ||
        onCreateProject !== undefined ||
        onInitGitProject !== undefined ||
        onCloneGitProject !== undefined;

    const pushView = useCallback(
        (nextView: PaletteView, nextQuery = ""): void => {
            setViewStack((prev) => [...prev, nextView]);
            setQuery(nextQuery);
            setSelectedIndex(0);
            setActionError(undefined);
            scheduleInputFocus();
        },
        [scheduleInputFocus],
    );

    const popView = useCallback((): void => {
        setViewStack((prev) => {
            if (prev.length <= 1) {
                return prev;
            }
            return prev.slice(0, -1);
        });
        setQuery("");
        setSelectedIndex(0);
        setActionError(undefined);
        scheduleInputFocus();
    }, [scheduleInputFocus]);

    const startAddProjectFlow = useCallback((): void => {
        if (!hasInlineProjectFlows) {
            onClose();
            onOpenNewProject();
            return;
        }
        const readyInstances = instances.filter((entry) => entry.ready);
        const pool = readyInstances.length > 0 ? readyInstances : instances;
        if (pool.length > 1) {
            pushView({ kind: "add-project-instance" });
            return;
        }
        const picked = pool[0];
        const instanceName = picked?.name ?? pickPreferredInstanceName(instances);
        pushView({
            kind: "add-project-source",
            instance: instanceName,
            homeDirectory: picked?.homeDirectory,
        });
    }, [hasInlineProjectFlows, instances, onClose, onOpenNewProject, pushView]);

    // Restore previous focus on close
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const active = document.activeElement;
        previousFocusRef.current =
            active instanceof HTMLElement && active !== document.body ? active : null;
        return () => {
            const toRestore = previousFocusRef.current;
            previousFocusRef.current = null;
            if (toRestore !== null) {
                queueMicrotask(() => {
                    if (toRestore.isConnected) {
                        toRestore.focus({ preventScroll: true });
                    }
                });
            }
        };
    }, [open]);

    // Reset state only when palette transitions from closed -> open
    useEffect(() => {
        const wasOpen = wasOpenRef.current;
        wasOpenRef.current = open;
        if (!open || wasOpen) {
            return;
        }
        const stack = buildInitialViewStack(initialView, instances);
        setViewStack(stack);
        const top = stack[stack.length - 1];
        setQuery(top?.kind === "add-project-browse" ? "~/" : "");
        setSelectedIndex(0);
        setActionError(undefined);
        setSubmitting(false);
        setMessageHits([]);
        setFileHits([]);
        setBrowseResponse(undefined);
        setIncludeHidden(false);
        inputRef.current?.focus();
    }, [open, initialView, instances]);

    // Project lookup maps
    const projectById = useMemo(() => {
        const map = new Map<string, ProjectRecord>();
        for (const project of projects) {
            map.set(project.id, project);
        }
        return map;
    }, [projects]);

    const latestThreadByProjectId = useMemo(() => {
        const map = new Map<string, ThreadRecord>();
        for (const thread of threads) {
            if (thread.lifecycle !== "alive" || thread.parentThreadId !== undefined) {
                continue;
            }
            const existing = map.get(thread.projectId);
            const threadTs = thread.lastActivity ?? thread.updatedAt;
            const existingTs =
                existing !== undefined ? (existing.lastActivity ?? existing.updatedAt) : "";
            if (existing === undefined || threadTs.localeCompare(existingTs) > 0) {
                map.set(thread.projectId, thread);
            }
        }
        return map;
    }, [threads]);

    // Debounced live search in messages on root view
    useEffect(() => {
        if (!open || currentView.kind !== "root" || onSearchMessages === undefined) {
            setMessageHits([]);
            setMessageSearching(false);
            return undefined;
        }
        const trimmed = query.trim();
        if (trimmed.length < 2 || trimmed.startsWith(">")) {
            setMessageHits([]);
            setMessageSearching(false);
            return undefined;
        }
        const reqId = ++messageReqRef.current;
        setMessageSearching(true);
        const timer = setTimeout(() => {
            void onSearchMessages(trimmed)
                .then((results) => {
                    if (reqId === messageReqRef.current) {
                        setMessageHits(results);
                    }
                })
                .catch(() => {
                    if (reqId === messageReqRef.current) {
                        setMessageHits([]);
                    }
                })
                .finally(() => {
                    if (reqId === messageReqRef.current) {
                        setMessageSearching(false);
                    }
                });
        }, 220);
        return () => clearTimeout(timer);
    }, [open, currentView.kind, query, onSearchMessages]);

    // Debounced workspace file search on files view
    useEffect(() => {
        if (!open || currentView.kind !== "files" || onSearchWorkspaceFiles === undefined) {
            return undefined;
        }
        const reqId = ++fileReqRef.current;
        setFilesLoading(true);
        const timer = setTimeout(() => {
            void onSearchWorkspaceFiles(query.trim())
                .then((results) => {
                    if (reqId === fileReqRef.current) {
                        setFileHits(results);
                    }
                })
                .catch(() => {
                    if (reqId === fileReqRef.current) {
                        setFileHits([]);
                    }
                })
                .finally(() => {
                    if (reqId === fileReqRef.current) {
                        setFilesLoading(false);
                    }
                });
        }, 120);
        return () => clearTimeout(timer);
    }, [open, currentView.kind, query, onSearchWorkspaceFiles]);

    // Directory browser live query on add-project-browse view
    const browseSplit = useMemo(() => splitBrowseInput(query), [query]);
    const effectiveIncludeHidden = includeHidden || browseSplit.filterSegment.startsWith(".");

    useEffect(() => {
        if (!open || currentView.kind !== "add-project-browse" || onBrowseDirectory === undefined) {
            return undefined;
        }
        const reqId = ++browseReqRef.current;
        setBrowseLoading(true);
        setBrowseResponse(undefined);
        setActionError(undefined);
        const timer = setTimeout(() => {
            void onBrowseDirectory({
                instance: currentView.instance,
                path: browseSplit.dirPath,
                includeHidden: effectiveIncludeHidden,
            })
                .then((res) => {
                    if (reqId === browseReqRef.current) {
                        setBrowseResponse(res);
                    }
                })
                .catch((err: unknown) => {
                    if (reqId === browseReqRef.current) {
                        setActionError(err instanceof Error ? err.message : String(err));
                    }
                })
                .finally(() => {
                    if (reqId === browseReqRef.current) {
                        setBrowseLoading(false);
                    }
                });
        }, 90);
        return () => clearTimeout(timer);
    }, [open, currentView, browseSplit.dirPath, effectiveIncludeHidden, onBrowseDirectory]);

    const browsePathIsNew = useMemo(() => {
        if (
            currentView.kind !== "add-project-browse" ||
            browseResponse === undefined ||
            query.trim().length === 0
        ) {
            return false;
        }
        if (!browseResponse.exists) {
            return true;
        }
        if (browseSplit.filterSegment.length === 0) {
            return false;
        }
        return !browseResponse.entries.some(
            (entry) => entry.kind === "directory" && entry.name === browseSplit.filterSegment,
        );
    }, [currentView.kind, browseResponse, query, browseSplit.filterSegment]);

    // Submit handlers for create/browse views
    const submitBrowseProject = useCallback(async (): Promise<void> => {
        if (currentView.kind !== "add-project-browse" || submitting) {
            return;
        }
        const targetPath = resolveSubmitPath(query, browseResponse);
        const name = inferProjectNameFromPath(targetPath);
        if (onCreateProject === undefined) {
            onClose();
            onOpenNewProject();
            return;
        }
        setSubmitting(true);
        setActionError(undefined);
        try {
            await onCreateProject({
                name,
                instance: currentView.instance,
                path: targetPath,
                gitWorktreeDefault: false,
            });
            onClose();
        } catch (err: unknown) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setSubmitting(false);
        }
    }, [
        currentView,
        submitting,
        query,
        browseResponse,
        onCreateProject,
        onClose,
        onOpenNewProject,
    ]);

    const submitNewGitProject = useCallback(async (): Promise<void> => {
        if (currentView.kind !== "add-project-new-git" || submitting) {
            return;
        }
        const repoName = query.trim();
        if (repoName.length === 0) {
            return;
        }
        setSubmitting(true);
        setActionError(undefined);
        try {
            if (onInitGitProject !== undefined) {
                await onInitGitProject({
                    name: repoName,
                    instance: currentView.instance,
                    parentDir: "~/projects",
                });
                onClose();
            } else if (onCreateProject !== undefined) {
                await onCreateProject({
                    name: repoName,
                    instance: currentView.instance,
                    path: `~/projects/${repoName}`,
                    gitWorktreeDefault: false,
                });
                onClose();
            } else {
                onClose();
                onOpenNewProject();
            }
        } catch (err: unknown) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setSubmitting(false);
        }
    }, [
        currentView,
        submitting,
        query,
        onInitGitProject,
        onCreateProject,
        onClose,
        onOpenNewProject,
    ]);

    const submitCloneGitProject = useCallback(async (): Promise<void> => {
        if (currentView.kind !== "add-project-clone" || submitting) {
            return;
        }
        const url = query.trim();
        if (url.length === 0) {
            return;
        }
        const inferredName = inferRepoNameFromUrl(url);
        setSubmitting(true);
        setActionError(undefined);
        try {
            if (onCloneGitProject !== undefined) {
                await onCloneGitProject({
                    url,
                    instance: currentView.instance,
                    parentDir: "~/projects",
                    name: inferredName.length > 0 ? inferredName : undefined,
                });
                onClose();
            } else {
                onClose();
                onOpenNewProject();
            }
        } catch (err: unknown) {
            setActionError(err instanceof Error ? err.message : String(err));
        } finally {
            setSubmitting(false);
        }
    }, [currentView, submitting, query, onCloneGitProject, onClose, onOpenNewProject]);

    const submitRenameThread = useCallback((): void => {
        if (currentView.kind !== "rename-thread" || onRenameThread === undefined) {
            return;
        }
        const trimmed = query.trim();
        if (trimmed.length === 0) {
            return;
        }
        onRenameThread(currentView.thread.id, trimmed);
        onClose();
    }, [currentView, onRenameThread, query, onClose]);

    // Build visible entries for the active view
    const entries = useMemo<PaletteEntry[]>(() => {
        if (currentView.kind === "root") {
            const trimmed = query.trimStart();
            const actionsOnly = trimmed.startsWith(">");
            const effectiveQuery = actionsOnly ? trimmed.slice(1).trim() : query.trim();

            const list: PaletteEntry[] = [
                {
                    id: "act-add-project",
                    group: "Quick Actions",
                    label: "Add Project",
                    subtitle: "Create, browse ~/ folder, or clone a Git repository",
                    hint: hasInlineProjectFlows ? "Drill down" : undefined,
                    keywords: "add new project repo workspace folder clone git init",
                    icon: <FolderIcon size={14} />,
                    run: () => startAddProjectFlow(),
                },
                {
                    id: "act-new-session",
                    group: "Quick Actions",
                    label: "New Session",
                    subtitle: "Start a new conversation thread or switch project",
                    keywords: "new session thread chat create switch project",
                    icon: <EditSquareIcon size={14} />,
                    run: () => {
                        if (projects.length > 0 || onOpenScratchSession !== undefined) {
                            pushView({ kind: "projects" });
                        } else {
                            onClose();
                            onOpenNewThread();
                        }
                    },
                },
            ];

            if (onOpenScratchSession !== undefined) {
                list.push({
                    id: "act-scratch",
                    group: "Quick Actions",
                    label: "Start without a project",
                    subtitle: "Open a scratch session immediately",
                    hint: "Ctrl+Alt+N",
                    keywords: "scratch no project quick session temporary",
                    icon: <SparklesIcon size={14} />,
                    run: () => {
                        onClose();
                        void onOpenScratchSession();
                    },
                });
            }

            if (hasActiveThread && onSearchWorkspaceFiles !== undefined) {
                list.push({
                    id: "act-goto-file",
                    group: "Quick Actions",
                    label: "Go to File",
                    subtitle: "Search workspace files and open in Files panel",
                    hint: "Files",
                    keywords: "go to file open search workspace code",
                    icon: <FileIcon size={14} />,
                    run: () => pushView({ kind: "files" }),
                });
            }

            if (hasActiveThread && onOpenFindInThread !== undefined) {
                list.push({
                    id: "act-find-thread",
                    group: "Quick Actions",
                    label: "Find in Thread",
                    subtitle: "Search messages and tool output in active thread",
                    hint: "Ctrl+F",
                    keywords: "find search transcript messages thread",
                    icon: <SearchIcon size={14} />,
                    run: () => {
                        onClose();
                        onOpenFindInThread();
                    },
                });
            }

            if (hasActiveThread) {
                list.push(
                    {
                        id: "act-spawn",
                        group: "Quick Actions",
                        label: "Spawn Subagent",
                        subtitle: "Delegate a task to a child agent",
                        keywords: "spawn child subagent delegate agent",
                        icon: <PlusIcon size={14} />,
                        run: () => {
                            onClose();
                            onOpenSpawnModal();
                        },
                    },
                    {
                        id: "act-compact",
                        group: "Quick Actions",
                        label: "Compact Context",
                        subtitle: "Summarize and shrink active conversation context",
                        hint: "/compact",
                        keywords: "compact context tokens shrink summarize",
                        icon: <SparklesIcon size={14} />,
                        run: () => {
                            onClose();
                            onCompactContext();
                        },
                    },
                );
            }

            list.push(
                {
                    id: "act-memory",
                    group: "Quick Actions",
                    label: "Open Memory",
                    subtitle: "Browse and manage saved memories",
                    keywords: "memory sqlite notes recall",
                    icon: <BrainIcon size={14} />,
                    run: () => {
                        onClose();
                        onOpenSettings("memory");
                    },
                },
                {
                    id: "act-providers",
                    group: "Quick Actions",
                    label: "Agent Providers",
                    subtitle: "Configure Native, Claude, Codex, and ACP drivers",
                    keywords: "providers drivers models claude codex acp native agy",
                    icon: <CpuIcon size={14} />,
                    run: () => {
                        onClose();
                        onOpenSettings("providers");
                    },
                },
                {
                    id: "act-settings",
                    group: "Quick Actions",
                    label: "Open Settings",
                    subtitle: "Appearance, projects, shortcuts, and environments",
                    hint: "⌘,",
                    keywords: "settings preferences configuration",
                    icon: <SettingsIcon size={14} />,
                    run: () => {
                        onClose();
                        onOpenSettings("general");
                    },
                },
                {
                    id: "act-theme",
                    group: "Quick Actions",
                    label: "Toggle Theme",
                    subtitle: "Switch between Dark and Light mode",
                    keywords: "theme dark light appearance mode",
                    icon: <SunIcon size={14} />,
                    run: () => {
                        onClose();
                        onToggleTheme();
                    },
                },
                {
                    id: "act-details",
                    group: "Quick Actions",
                    label: "Toggle Thread Details",
                    subtitle: "Show or hide compact floating session summary",
                    keywords: "details context card summary",
                    icon: <ListDetailsIcon size={14} />,
                    run: () => {
                        onClose();
                        onToggleThreadDetails();
                    },
                },
                {
                    id: "act-terminal",
                    group: "Quick Actions",
                    label: "Toggle Terminal Drawer",
                    subtitle: "Open or close bottom workspace terminal",
                    keywords: "terminal shell console drawer",
                    icon: <PanelBottomIcon size={14} />,
                    run: () => {
                        onClose();
                        onToggleTerminalDrawer();
                    },
                },
                {
                    id: "act-sheet",
                    group: "Quick Actions",
                    label: "Toggle Workspace Sheet",
                    subtitle: "Open multi-tab Diff, Files, Subagents, and Tools sheet",
                    keywords: "workspace sheet diff files panel open",
                    icon: <PanelRightIcon size={14} />,
                    run: () => {
                        onClose();
                        onToggleWorkspaceSheet();
                    },
                },
                {
                    id: "act-sidebar",
                    group: "Quick Actions",
                    label: "Toggle Sidebar",
                    subtitle: "Collapse or expand workspace sidebar",
                    keywords: "sidebar collapse expand navigation",
                    icon: <PanelLeftIcon size={14} />,
                    run: () => {
                        onClose();
                        onToggleSidebar();
                    },
                },
            );

            if (onOpenShortcuts !== undefined) {
                list.push({
                    id: "act-shortcuts",
                    group: "Quick Actions",
                    label: "Keyboard Shortcuts",
                    subtitle: "View navigation, composer, and panel shortcuts",
                    hint: "⌘/",
                    keywords: "keyboard shortcuts hotkeys keybindings help reference",
                    icon: <CommandIcon size={14} />,
                    run: () => {
                        onClose();
                        onOpenShortcuts();
                    },
                });
            }

            // Active thread actions
            if (activeThread !== undefined) {
                const isPinned =
                    activeThread.pinned === true || pinnedThreadIds?.has(activeThread.id) === true;
                if (onTogglePinThread !== undefined) {
                    list.push({
                        id: "thread-act-pin",
                        group: "Active Thread",
                        label: isPinned ? "Unpin Thread" : "Pin Thread",
                        subtitle: activeThread.title,
                        keywords: "pin unpin thread favorite top",
                        icon: <PinIcon size={14} />,
                        run: () => {
                            onClose();
                            onTogglePinThread(activeThread);
                        },
                    });
                }
                if (onRenameThread !== undefined) {
                    list.push({
                        id: "thread-act-rename",
                        group: "Active Thread",
                        label: "Rename Thread",
                        subtitle: activeThread.title,
                        keywords: "rename title thread edit",
                        icon: <PencilIcon size={14} />,
                        run: () =>
                            pushView(
                                { kind: "rename-thread", thread: activeThread },
                                activeThread.title,
                            ),
                    });
                }
                if (onForkThread !== undefined) {
                    list.push({
                        id: "thread-act-fork",
                        group: "Active Thread",
                        label: "Fork Thread",
                        subtitle: "Branch a new conversation from current history",
                        keywords: "fork clone branch duplicate thread",
                        icon: <GitBranchIcon size={14} />,
                        run: () => {
                            onClose();
                            onForkThread(activeThread.id);
                        },
                    });
                }
                if (onClearThread !== undefined) {
                    list.push({
                        id: "thread-act-clear",
                        group: "Active Thread",
                        label: "Clear Thread",
                        subtitle: "Clear conversation transcript",
                        keywords: "clear reset history transcript thread",
                        icon: <TrashIcon size={14} />,
                        run: () => {
                            onClose();
                            onClearThread(activeThread.id);
                        },
                    });
                }
                if (onArchiveThread !== undefined) {
                    const isArchived = activeThread.lifecycle === "archived";
                    list.push({
                        id: "thread-act-archive",
                        group: "Active Thread",
                        label: isArchived ? "Unarchive Thread" : "Archive Thread",
                        subtitle: activeThread.title,
                        keywords: isArchived
                            ? "unarchive restore thread"
                            : "archive hide done thread",
                        icon: isArchived ? <RotateCcwIcon size={14} /> : <ArchiveIcon size={14} />,
                        run: () => {
                            onClose();
                            onArchiveThread(activeThread.id, !isArchived);
                        },
                    });
                }
                if (onCopyPath !== undefined) {
                    list.push({
                        id: "thread-act-copy-path",
                        group: "Active Thread",
                        label: "Copy Thread Path",
                        subtitle: activeThread.path,
                        monoSub: true,
                        keywords: "copy path thread address",
                        icon: <CopyIcon size={14} />,
                        run: () => {
                            onClose();
                            onCopyPath(activeThread.path);
                        },
                    });
                }
                if (onCopyThreadLink !== undefined) {
                    list.push({
                        id: "thread-act-copy-link",
                        group: "Active Thread",
                        label: "Copy Thread Link",
                        subtitle: activeThread.title,
                        keywords: "copy link url share thread",
                        icon: <CopyIcon size={14} />,
                        run: () => {
                            onClose();
                            onCopyThreadLink(activeThread);
                        },
                    });
                }
            }

            if (!actionsOnly) {
                for (const project of projects) {
                    const tone = getMonogramTone(project.name);
                    const latestThread = latestThreadByProjectId.get(project.id);
                    list.push({
                        id: `proj-${project.id}`,
                        group: "Projects",
                        label: project.name,
                        subtitle: `${project.target.instance} · ${project.target.path}`,
                        hint: latestThread !== undefined ? "Open latest" : "New session",
                        keywords: `${project.name} ${project.target.instance} ${project.target.path}`,
                        icon: (
                            <span
                                className={`project-monogram project-monogram--${tone}`}
                                aria-hidden="true"
                            >
                                {getProjectMonogram(project.name)}
                            </span>
                        ),
                        run: () => {
                            onClose();
                            if (latestThread !== undefined) {
                                onSelectThread(latestThread.id);
                            } else {
                                onOpenNewThread(project.id);
                            }
                        },
                    });
                    list.push({
                        id: `proj-new-thread-${project.id}`,
                        group: "Projects",
                        label: `New thread in ${project.name}`,
                        subtitle: `${project.target.instance}:${project.target.path}`,
                        hint: "New session",
                        keywords: `new thread session ${project.name} ${project.target.instance}`,
                        icon: <PlusIcon size={14} />,
                        run: () => {
                            onClose();
                            onOpenNewThread(project.id);
                        },
                    });
                    list.push({
                        id: `proj-settings-${project.id}`,
                        group: "Projects",
                        label: `Project Settings: ${project.name}`,
                        subtitle: "Runtime, instructions, memory, schedules & scripts",
                        hint: "Settings",
                        keywords: `project settings ${project.name} instructions scripts schedules`,
                        icon: <SettingsIcon size={14} />,
                        run: () => {
                            onClose();
                            onOpenProjectSettings(project.id);
                        },
                    });
                }

                for (const thread of threads) {
                    const proj = projectById.get(thread.projectId);
                    list.push({
                        id: `thread-${thread.id}`,
                        group: "Sessions",
                        label: thread.title,
                        subtitle: thread.path,
                        badge: proj?.name,
                        hint: `${thread.target.instance} · ${formatDriverLabel(thread.driverKind)}`,
                        monoSub: true,
                        keywords: `${thread.title} ${thread.path} ${thread.sid} ${thread.driverKind} ${thread.target.instance} ${proj?.name ?? ""}`,
                        icon: <span className="palette-thread-dot" aria-hidden="true" />,
                        run: () => {
                            onClose();
                            onSelectThread(thread.id);
                        },
                    });
                }
            }

            // Score & rank
            const scored: PaletteEntry[] = [];
            for (const entry of list) {
                const s = scorePaletteMatch(
                    effectiveQuery,
                    entry.label,
                    entry.subtitle,
                    entry.keywords,
                );
                if (s > 0) {
                    scored.push({ ...entry, score: s });
                }
            }

            if (effectiveQuery.length > 0) {
                scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
            }

            // Append live message search matches
            if (!actionsOnly && effectiveQuery.length >= 2 && messageHits.length > 0) {
                for (const hit of messageHits) {
                    const proj = projectById.get(hit.projectId);
                    scored.push({
                        id: `msg-hit-${hit.id}`,
                        group: "In Messages",
                        label: hit.title,
                        subtitle: `Matched in messages · ${hit.path}`,
                        badge: proj?.name,
                        hint: hit.target.instance,
                        keywords: "",
                        icon: <MessageSquareIcon size={14} />,
                        run: () => {
                            onClose();
                            onSelectThread(hit.id);
                        },
                    });
                }
            }

            return scored;
        }

        if (currentView.kind === "projects") {
            const list: PaletteEntry[] = [];
            for (const project of projects) {
                const tone = getMonogramTone(project.name);
                list.push({
                    id: `switch-proj-${project.id}`,
                    group: "Projects",
                    label: project.name,
                    subtitle: `${project.target.instance} · ${project.target.path}`,
                    hint: "New session",
                    keywords: `${project.name} ${project.target.instance} ${project.target.path}`,
                    icon: (
                        <span
                            className={`project-monogram project-monogram--${tone}`}
                            aria-hidden="true"
                        >
                            {getProjectMonogram(project.name)}
                        </span>
                    ),
                    run: () => {
                        onClose();
                        onOpenNewThread(project.id);
                    },
                });
            }
            if (onOpenScratchSession !== undefined) {
                list.push({
                    id: "switch-no-project",
                    group: "Quick Actions",
                    label: "No project",
                    subtitle: "Start a scratch session without creating a project",
                    hint: "Ctrl+Alt+N",
                    keywords: "no project scratch empty quick session",
                    icon: <SparklesIcon size={14} />,
                    run: () => {
                        onClose();
                        void onOpenScratchSession();
                    },
                });
            }
            list.push({
                id: "switch-add-project",
                group: "Quick Actions",
                label: "+ Add Project",
                subtitle: "Create, browse ~/ folder, or clone a repository",
                keywords: "add project new folder clone git",
                icon: <PlusIcon size={14} />,
                run: () => startAddProjectFlow(),
            });

            if (query.trim().length === 0) {
                return list;
            }
            return list
                .map((entry) => ({
                    ...entry,
                    score: scorePaletteMatch(query, entry.label, entry.subtitle, entry.keywords),
                }))
                .filter((entry) => (entry.score ?? 0) > 0)
                .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
        }

        if (currentView.kind === "add-project-instance") {
            const sorted = [...instances].sort((a, b) => {
                if (a.ready !== b.ready) {
                    return a.ready ? -1 : 1;
                }
                if (a.kind === "local" && b.kind !== "local") {
                    return -1;
                }
                if (b.kind === "local" && a.kind !== "local") {
                    return 1;
                }
                return a.name.localeCompare(b.name);
            });
            const list: PaletteEntry[] = sorted.map((entry) => ({
                id: `inst-${entry.name}`,
                group: "Instances",
                label: entry.name,
                subtitle:
                    entry.homeDirectory ??
                    (entry.kind === "local" ? "Local host" : "Remote DevShell"),
                hint: entry.ready ? "Ready" : "Offline",
                monoSub: entry.homeDirectory !== undefined,
                keywords: `${entry.name} ${entry.kind ?? ""} ${entry.homeDirectory ?? ""}`,
                icon: (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                        <span
                            className={`status-dot ${
                                entry.ready ? "status-dot--completed" : "status-dot--failed"
                            }`}
                        />
                        <MonitorIcon size={14} />
                    </span>
                ),
                run: () =>
                    pushView({
                        kind: "add-project-source",
                        instance: entry.name,
                        homeDirectory: entry.homeDirectory,
                    }),
            }));
            if (query.trim().length === 0) {
                return list;
            }
            return list
                .map((entry) => ({
                    ...entry,
                    score: scorePaletteMatch(query, entry.label, entry.subtitle, entry.keywords),
                }))
                .filter((entry) => (entry.score ?? 0) > 0)
                .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
        }

        if (currentView.kind === "add-project-source") {
            const list: PaletteEntry[] = [
                {
                    id: "src-new-git",
                    group: "Add Project",
                    label: "New project",
                    subtitle: `Create a new Git repository by name on ${currentView.instance}`,
                    hint: "git init",
                    keywords: "new project create git init repository",
                    icon: <PlusIcon size={14} />,
                    run: () =>
                        pushView({
                            kind: "add-project-new-git",
                            instance: currentView.instance,
                            homeDirectory: currentView.homeDirectory,
                        }),
                },
                {
                    id: "src-browse",
                    group: "Add Project",
                    label: "Browse folder",
                    subtitle: `Browse directories on ${currentView.instance} (~/...)`,
                    hint: "~/",
                    keywords: "browse folder directory filesystem local path home",
                    icon: <FolderIcon size={14} />,
                    run: () =>
                        pushView(
                            {
                                kind: "add-project-browse",
                                instance: currentView.instance,
                                homeDirectory: currentView.homeDirectory,
                            },
                            "~/",
                        ),
                },
                {
                    id: "src-clone",
                    group: "Add Project",
                    label: "Git URL",
                    subtitle: `Clone a remote repository URL onto ${currentView.instance}`,
                    hint: "git clone",
                    keywords: "git url clone remote github gitlab repo",
                    icon: <GlobeIcon size={14} />,
                    run: () =>
                        pushView({
                            kind: "add-project-clone",
                            instance: currentView.instance,
                            homeDirectory: currentView.homeDirectory,
                        }),
                },
            ];
            if (query.trim().length === 0) {
                return list;
            }
            return list
                .map((entry) => ({
                    ...entry,
                    score: scorePaletteMatch(query, entry.label, entry.subtitle, entry.keywords),
                }))
                .filter((entry) => (entry.score ?? 0) > 0);
        }

        if (currentView.kind === "add-project-browse") {
            const list: PaletteEntry[] = [];
            const homePath = browseResponse?.homePath ?? currentView.homeDirectory;
            const filterLower = browseSplit.filterSegment.toLowerCase();

            if (browseResponse?.parentPath !== undefined && filterLower.length === 0) {
                const parentDisplay = formatDisplayBrowsePath(browseResponse.parentPath, homePath);
                list.push({
                    id: "browse-parent",
                    group: "Folders",
                    label: "..",
                    subtitle: browseResponse.parentPath,
                    hint: "Parent folder",
                    monoLabel: true,
                    monoSub: true,
                    keywords: ".. parent up",
                    icon: <FolderIcon size={14} />,
                    run: () => {
                        setQuery(parentDisplay);
                        setSelectedIndex(0);
                    },
                });
            }

            const dirEntries = (browseResponse?.entries ?? [])
                .filter((entry) => entry.kind === "directory")
                .filter((entry) =>
                    filterLower.length === 0
                        ? true
                        : entry.name.toLowerCase().includes(filterLower),
                )
                .sort((a, b) => {
                    if (filterLower.length > 0) {
                        const aStarts = a.name.toLowerCase().startsWith(filterLower) ? 0 : 1;
                        const bStarts = b.name.toLowerCase().startsWith(filterLower) ? 0 : 1;
                        if (aStarts !== bStarts) {
                            return aStarts - bStarts;
                        }
                    }
                    return a.name.localeCompare(b.name);
                });

            for (const dir of dirEntries) {
                const nextDisplay = formatDisplayBrowsePath(dir.path, homePath);
                list.push({
                    id: `dir-${dir.path}`,
                    group: "Folders",
                    label: dir.name,
                    subtitle: dir.path,
                    hint: "Open",
                    monoLabel: true,
                    monoSub: true,
                    keywords: dir.name,
                    icon: <FolderIcon size={14} />,
                    run: () => {
                        setQuery(nextDisplay);
                        setSelectedIndex(0);
                    },
                });
            }

            if (browsePathIsNew) {
                const resolved = resolveSubmitPath(query, browseResponse);
                const inferredName = inferProjectNameFromPath(resolved);
                list.push({
                    id: "browse-create-and-add",
                    group: "Add Project",
                    label: `Create & Add "${inferredName}"`,
                    subtitle: `${resolved} on ${currentView.instance}`,
                    hint: "Enter",
                    monoSub: true,
                    keywords: inferredName,
                    icon: <PlusIcon size={14} />,
                    run: () => void submitBrowseProject(),
                });
            }

            return list;
        }

        if (currentView.kind === "files") {
            const trimmed = query.trim();
            return fileHits
                .map((filePath) => ({
                    id: `file-${filePath}`,
                    group: "Files" as const,
                    label: filePath,
                    monoLabel: true,
                    hint: "Open",
                    keywords: filePath,
                    icon: <FileIcon size={14} />,
                    score: scorePaletteMatch(trimmed, filePath, undefined, filePath),
                    run: () => {
                        onClose();
                        if (onOpenWorkspaceFile !== undefined) {
                            onOpenWorkspaceFile(filePath);
                        } else if (onCopyPath !== undefined) {
                            onCopyPath(filePath);
                        }
                    },
                }))
                .filter((entry) => trimmed.length === 0 || (entry.score ?? 0) > 0)
                .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
        }

        return [];
    }, [
        currentView,
        query,
        hasInlineProjectFlows,
        projects,
        threads,
        hasActiveThread,
        activeThread,
        pinnedThreadIds,
        instances,
        projectById,
        latestThreadByProjectId,
        messageHits,
        browseResponse,
        browsePathIsNew,
        browseSplit.filterSegment,
        fileHits,
        startAddProjectFlow,
        pushView,
        onClose,
        onOpenNewThread,
        onOpenScratchSession,
        onSearchWorkspaceFiles,
        onOpenFindInThread,
        onOpenShortcuts,
        onOpenSpawnModal,
        onCompactContext,
        onOpenSettings,
        onToggleTheme,
        onToggleThreadDetails,
        onToggleTerminalDrawer,
        onToggleWorkspaceSheet,
        onToggleSidebar,
        onTogglePinThread,
        onRenameThread,
        onForkThread,
        onClearThread,
        onArchiveThread,
        onCopyPath,
        onCopyThreadLink,
        onSelectThread,
        onOpenProjectSettings,
        onOpenWorkspaceFile,
        submitBrowseProject,
    ]);

    const clampedIndex = entries.length === 0 ? 0 : Math.min(selectedIndex, entries.length - 1);

    // Keep active item scrolled into view
    useEffect(() => {
        if (!open) {
            return;
        }
        itemRefs.current.get(clampedIndex)?.scrollIntoView?.({ block: "nearest" });
    }, [open, clampedIndex, currentView.kind]);

    // Window-level Escape & Ctrl/Cmd+Enter handler so focus on buttons (.*, Back, etc.) never traps Escape
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handleWindowKeyDown = (event: globalThis.KeyboardEvent): void => {
            if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
                return;
            }
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                if (canGoBack) {
                    popView();
                } else {
                    onClose();
                }
                return;
            }
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                if (currentView.kind === "add-project-browse") {
                    event.preventDefault();
                    void submitBrowseProject();
                } else if (currentView.kind === "add-project-new-git") {
                    event.preventDefault();
                    void submitNewGitProject();
                } else if (currentView.kind === "add-project-clone") {
                    event.preventDefault();
                    void submitCloneGitProject();
                } else if (currentView.kind === "rename-thread") {
                    event.preventDefault();
                    submitRenameThread();
                }
            }
        };
        window.addEventListener("keydown", handleWindowKeyDown);
        return () => window.removeEventListener("keydown", handleWindowKeyDown);
    }, [
        open,
        canGoBack,
        popView,
        onClose,
        currentView.kind,
        submitBrowseProject,
        submitNewGitProject,
        submitCloneGitProject,
        submitRenameThread,
    ]);

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }

        const isSubmitChord = (event.ctrlKey || event.metaKey) && event.key === "Enter";

        if (isSubmitChord) {
            if (currentView.kind === "add-project-browse") {
                event.preventDefault();
                void submitBrowseProject();
                return;
            }
            if (currentView.kind === "add-project-new-git") {
                event.preventDefault();
                void submitNewGitProject();
                return;
            }
            if (currentView.kind === "add-project-clone") {
                event.preventDefault();
                void submitCloneGitProject();
                return;
            }
            if (currentView.kind === "rename-thread") {
                event.preventDefault();
                submitRenameThread();
                return;
            }
        }

        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (canGoBack) {
                popView();
            } else {
                onClose();
            }
            return;
        }

        if (event.key === "Backspace") {
            const inputEl = event.currentTarget;
            const atEmptySelection =
                inputEl.selectionStart === inputEl.selectionEnd &&
                inputEl.selectionEnd === query.length;

            if (currentView.kind === "add-project-browse") {
                if (query.length === 0) {
                    if (canGoBack) {
                        event.preventDefault();
                        popView();
                    }
                    return;
                }
                if (
                    atEmptySelection &&
                    browseSplit.filterSegment.length === 0 &&
                    query.endsWith("/")
                ) {
                    event.preventDefault();
                    if (browseResponse?.parentPath !== undefined) {
                        const homePath = browseResponse.homePath ?? currentView.homeDirectory;
                        setQuery(formatDisplayBrowsePath(browseResponse.parentPath, homePath));
                        setSelectedIndex(0);
                    } else if (canGoBack) {
                        popView();
                    }
                    return;
                }
            } else if (query.length === 0 && canGoBack) {
                event.preventDefault();
                popView();
                return;
            }
        }

        if (event.key === "Tab" && currentView.kind === "add-project-browse") {
            const chosen = entries[clampedIndex];
            if (chosen !== undefined && chosen.id.startsWith("dir-")) {
                event.preventDefault();
                chosen.run();
            }
            return;
        }

        if (event.key === "ArrowDown") {
            event.preventDefault();
            if (entries.length > 0) {
                setSelectedIndex((prev) => (prev + 1) % entries.length);
            }
            return;
        }
        if (event.key === "ArrowUp") {
            event.preventDefault();
            if (entries.length > 0) {
                setSelectedIndex((prev) => (prev - 1 + entries.length) % entries.length);
            }
            return;
        }

        if (event.key === "Enter") {
            event.preventDefault();
            if (currentView.kind === "add-project-new-git") {
                void submitNewGitProject();
                return;
            }
            if (currentView.kind === "add-project-clone") {
                void submitCloneGitProject();
                return;
            }
            if (currentView.kind === "rename-thread") {
                submitRenameThread();
                return;
            }
            const chosen = entries[clampedIndex];
            if (chosen !== undefined) {
                chosen.run();
            } else if (currentView.kind === "add-project-browse") {
                void submitBrowseProject();
            }
        }
    };

    if (!open) {
        return null;
    }

    const breadcrumbLabel = (() => {
        switch (currentView.kind) {
            case "root":
                return undefined;
            case "projects":
                return "Projects";
            case "add-project-instance":
                return "Add Project · Instance";
            case "add-project-source":
                return `Add Project · ${currentView.instance}`;
            case "add-project-browse":
                return `Browse · ${currentView.instance}`;
            case "add-project-new-git":
                return `New Git Repo · ${currentView.instance}`;
            case "add-project-clone":
                return `Clone URL · ${currentView.instance}`;
            case "files":
                return "Go to File";
            case "rename-thread":
                return "Rename Thread";
        }
    })();

    const inputAriaLabel = (() => {
        switch (currentView.kind) {
            case "root":
                return "Search commands, projects, and sessions";
            case "projects":
                return "Filter projects or start without a project";
            case "add-project-instance":
                return "Select target DevShell instance";
            case "add-project-source":
                return "Choose how to add project";
            case "add-project-browse":
                return "Directory path";
            case "add-project-new-git":
                return "New Git repository name";
            case "add-project-clone":
                return "Git repository URL";
            case "files":
                return "Search workspace files";
            case "rename-thread":
                return "New thread title";
        }
    })();

    const inputPlaceholder = (() => {
        switch (currentView.kind) {
            case "root":
                return "Search sessions, projects, or type > for actions...";
            case "projects":
                return "Filter projects...";
            case "add-project-instance":
                return "Pick target DevShell instance...";
            case "add-project-source":
                return "Choose project source...";
            case "add-project-browse":
                return "~/path/to/workspace";
            case "add-project-new-git":
                return "Repository name (e.g. my-service)";
            case "add-project-clone":
                return "https://github.com/org/repo.git or git@github.com:org/repo.git";
            case "files":
                return "Type a file path to jump...";
            case "rename-thread":
                return "Enter new thread title...";
        }
    })();

    const submitControl = (() => {
        if (currentView.kind === "add-project-browse") {
            return {
                label: submitting ? "Adding..." : browsePathIsNew ? "Create & Add" : "Add",
                disabled: submitting || query.trim().length === 0,
                onSubmit: () => void submitBrowseProject(),
            };
        }
        if (currentView.kind === "add-project-new-git") {
            return {
                label: submitting ? "Creating..." : "Create",
                disabled: submitting || query.trim().length === 0,
                onSubmit: () => void submitNewGitProject(),
            };
        }
        if (currentView.kind === "add-project-clone") {
            return {
                label: submitting ? "Cloning..." : "Clone",
                disabled: submitting || query.trim().length === 0,
                onSubmit: () => void submitCloneGitProject(),
            };
        }
        if (currentView.kind === "rename-thread") {
            return {
                label: "Save",
                disabled: query.trim().length === 0,
                onSubmit: () => submitRenameThread(),
            };
        }
        return undefined;
    })();

    const enterActionLabel = (() => {
        switch (currentView.kind) {
            case "add-project-browse":
                return "Open folder";
            case "add-project-new-git":
                return "Create";
            case "add-project-clone":
                return "Clone";
            case "rename-thread":
                return "Save";
            case "files":
                return "Open file";
            default:
                return "Select";
        }
    })();

    const groupOrder: PaletteGroupName[] = [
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

    const newGitName = query.trim();
    const cloneUrl = query.trim();
    const inferredCloneRepo = inferRepoNameFromUrl(cloneUrl);

    return (
        <div
            className="palette-backdrop"
            role="presentation"
            data-testid="command-palette"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) {
                    onClose();
                }
            }}
        >
            <div
                className="palette-modal palette-modal--drill"
                role="dialog"
                aria-modal="true"
                aria-label="Command palette"
            >
                <div className="palette-input-row palette-input-row--drill">
                    {canGoBack ? (
                        <button
                            type="button"
                            className="palette-back-btn"
                            aria-label="Go back"
                            title="Back (Backspace / Esc)"
                            onClick={popView}
                        >
                            <ArrowLeftGlyph />
                        </button>
                    ) : (
                        <SearchIcon
                            size={16}
                            style={{ color: "var(--text-muted)", flexShrink: 0 }}
                        />
                    )}

                    {breadcrumbLabel !== undefined ? (
                        <span className="palette-breadcrumb" title={breadcrumbLabel}>
                            {breadcrumbLabel}
                        </span>
                    ) : null}

                    <input
                        ref={inputRef}
                        type="text"
                        dir={
                            currentView.kind === "add-project-browse" ||
                            currentView.kind === "add-project-clone" ||
                            currentView.kind === "add-project-new-git" ||
                            currentView.kind === "files"
                                ? "ltr"
                                : undefined
                        }
                        className={`palette-input${
                            currentView.kind === "add-project-browse" ||
                            currentView.kind === "add-project-clone"
                                ? " mono"
                                : ""
                        }`}
                        aria-label={inputAriaLabel}
                        placeholder={inputPlaceholder}
                        value={query}
                        onChange={(event) => {
                            setQuery(event.target.value);
                            setSelectedIndex(0);
                            setActionError(undefined);
                        }}
                        onKeyDown={handleKeyDown}
                    />

                    {currentView.kind === "add-project-browse" ? (
                        <button
                            type="button"
                            className={`palette-hidden-toggle${effectiveIncludeHidden ? " palette-hidden-toggle--active" : ""}`}
                            title="Toggle dotfiles"
                            aria-pressed={effectiveIncludeHidden}
                            onClick={() => setIncludeHidden((prev) => !prev)}
                        >
                            .*
                        </button>
                    ) : null}

                    {submitControl !== undefined ? (
                        <button
                            type="button"
                            className="palette-submit-btn"
                            disabled={submitControl.disabled}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={submitControl.onSubmit}
                        >
                            <span>{submitControl.label}</span>
                            <kbd className="kbd">Ctrl+↵</kbd>
                        </button>
                    ) : null}
                </div>

                {currentView.kind === "add-project-browse" && browseResponse !== undefined ? (
                    <div className="palette-subbar">
                        <span
                            className="palette-subbar-path mono"
                            dir="ltr"
                            title={browseResponse.path}
                        >
                            {browseResponse.path}
                        </span>
                        <span>
                            {browsePathIsNew
                                ? "Path does not exist yet"
                                : `Adds as "${inferProjectNameFromPath(resolveSubmitPath(query, browseResponse))}"`}
                        </span>
                    </div>
                ) : null}

                {actionError !== undefined ? (
                    <div className="palette-error-banner" role="alert">
                        {actionError}
                    </div>
                ) : null}

                <div className="palette-results" role="listbox">
                    {currentView.kind === "add-project-new-git" ? (
                        <div className="palette-preview-card" data-testid="palette-new-git-preview">
                            <span className="palette-preview-icon">
                                <FolderIcon size={15} />
                            </span>
                            <div className="palette-preview-copy">
                                <span className="palette-preview-title">
                                    {newGitName.length > 0 ? newGitName : "New Git project"}
                                </span>
                                <span className="palette-preview-sub mono" dir="ltr">
                                    {newGitName.length > 0
                                        ? `Creates ~/projects/${newGitName} on ${currentView.instance}`
                                        : `Initializes inside ~/projects/ on ${currentView.instance}`}
                                </span>
                            </div>
                        </div>
                    ) : currentView.kind === "add-project-clone" ? (
                        <div className="palette-preview-card" data-testid="palette-clone-preview">
                            <span className="palette-preview-icon">
                                <GlobeIcon size={15} />
                            </span>
                            <div className="palette-preview-copy">
                                <span className="palette-preview-title">
                                    {inferredCloneRepo.length > 0
                                        ? inferredCloneRepo
                                        : "Clone Git repository"}
                                </span>
                                <span className="palette-preview-sub mono" dir="ltr">
                                    {inferredCloneRepo.length > 0
                                        ? `Clones into ~/projects/${inferredCloneRepo} on ${currentView.instance}`
                                        : `Clones into ~/projects/ on ${currentView.instance}`}
                                </span>
                            </div>
                        </div>
                    ) : currentView.kind === "rename-thread" ? (
                        <div className="palette-preview-card">
                            <span className="palette-preview-icon">
                                <PencilIcon size={15} />
                            </span>
                            <div className="palette-preview-copy">
                                <span className="palette-preview-title">
                                    {query.trim().length > 0
                                        ? query.trim()
                                        : currentView.thread.title}
                                </span>
                                <span className="palette-preview-sub mono" dir="ltr">
                                    {currentView.thread.path}
                                </span>
                            </div>
                        </div>
                    ) : entries.length === 0 ? (
                        <div className="palette-empty">
                            {currentView.kind === "add-project-browse" && browseLoading
                                ? "Loading directories..."
                                : currentView.kind === "files" && filesLoading
                                  ? "Searching workspace files..."
                                  : currentView.kind === "add-project-browse"
                                    ? "No matching subdirectories. Press Ctrl+Enter to add this path."
                                    : "No matching results."}
                        </div>
                    ) : (
                        groupOrder.map((groupName) => {
                            const groupEntries = entries
                                .map((entry, idx) => ({ entry, idx }))
                                .filter(({ entry }) => entry.group === groupName);
                            if (groupEntries.length === 0) {
                                return null;
                            }
                            return (
                                <div key={groupName} className="palette-group">
                                    <div className="palette-group-label">{groupName}</div>
                                    {groupEntries.map(({ entry, idx }) => {
                                        const active = idx === clampedIndex;
                                        return (
                                            <button
                                                key={entry.id}
                                                ref={(el) => {
                                                    itemRefs.current.set(idx, el);
                                                }}
                                                type="button"
                                                role="option"
                                                aria-selected={active}
                                                className={`palette-item${active ? " palette-item--active" : ""}`}
                                                onMouseEnter={() => setSelectedIndex(idx)}
                                                onClick={() => entry.run()}
                                            >
                                                <span className="palette-item-icon">
                                                    {entry.icon}
                                                </span>
                                                <span className="palette-item-text">
                                                    <span
                                                        className={`palette-item-label${entry.monoLabel === true ? " mono" : ""}`}
                                                        dir={
                                                            entry.monoLabel === true
                                                                ? "ltr"
                                                                : undefined
                                                        }
                                                    >
                                                        {entry.label}
                                                    </span>
                                                    {entry.subtitle !== undefined ? (
                                                        <span
                                                            className={`palette-item-sub${entry.monoSub === true ? " mono" : ""}`}
                                                            dir={
                                                                entry.monoSub === true
                                                                    ? "ltr"
                                                                    : undefined
                                                            }
                                                        >
                                                            {entry.subtitle}
                                                        </span>
                                                    ) : null}
                                                </span>
                                                <span className="palette-item-meta">
                                                    {entry.badge !== undefined ? (
                                                        <span className="palette-item-badge">
                                                            {entry.badge}
                                                        </span>
                                                    ) : null}
                                                    {entry.hint !== undefined ? (
                                                        <span className="palette-item-hint">
                                                            {entry.hint}
                                                        </span>
                                                    ) : null}
                                                    {currentView.kind === "add-project-source" ||
                                                    currentView.kind === "add-project-instance" ? (
                                                        <ChevronRightIcon size={13} />
                                                    ) : null}
                                                </span>
                                            </button>
                                        );
                                    })}
                                </div>
                            );
                        })
                    )}

                    {currentView.kind === "root" && messageSearching ? (
                        <div className="palette-loading-row">Searching messages...</div>
                    ) : null}
                </div>

                <div className="palette-footer palette-footer--dynamic">
                    <div className="palette-footer-keys">
                        <span>
                            <kbd className="kbd">↑↓</kbd> Move
                        </span>
                        <span>
                            <kbd className="kbd">↵</kbd> {enterActionLabel}
                        </span>
                        {currentView.kind === "add-project-browse" ? (
                            <span>
                                <kbd className="kbd">Tab</kbd> Complete
                            </span>
                        ) : null}
                        {canGoBack ? (
                            <span>
                                <kbd className="kbd">Backspace</kbd> Back
                            </span>
                        ) : null}
                        <span>
                            <kbd className="kbd">Esc</kbd> {canGoBack ? "Back" : "Close"}
                        </span>
                    </div>
                    {currentView.kind === "root" ? (
                        <span>
                            <kbd className="kbd">&gt;</kbd> Actions only
                        </span>
                    ) : null}
                </div>
            </div>
        </div>
    );
}
