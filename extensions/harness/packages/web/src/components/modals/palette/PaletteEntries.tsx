import type * as C from "@portable-devshell/harness-contracts";
import type { ReactNode } from "react";
import * as Fmt from "../../../lib/format.js";
import * as Ic from "../../ui/Icons.js";
import { Dot, Monogram, parseTable } from "../../ui/Primitives.js";
import {
    fmtPath,
    inferName,
    pe,
    rankEntries,
    resolvePath,
    type CommandPaletteProps,
    type Entry,
    type PaletteView,
} from "./PaletteHelpers.js";

export interface BuildEntriesArgs {
    view: PaletteView;
    query: string;
    props: CommandPaletteProps;
    projMap: ReadonlyMap<string, C.ProjectRecord>;
    latestByProj: ReadonlyMap<string, C.ThreadRecord>;
    msgHits: readonly C.ThreadRecord[];
    fileHits: readonly string[];
    browseRes?: C.DirectoryBrowseResponse;
    browseIsNew: boolean;
    browseFilter: string;
    startAddProj: () => void;
    pushView: (v: PaletteView, nextQ?: string) => void;
    closeThen: (fn: () => void) => () => void;
    setBrowseQuery: (nextQ: string) => void;
    runSubmit: () => Promise<void>;
    t: (key: string, params?: Record<string, string | number>) => string;
}

const QUICK_TABLE = parseTable(`
act-add-project|Add Project|Create, browse ~/ folder, or clone a Git repository|add new project repo workspace folder clone git init|Drill down
act-new-session|New Session|Start a new conversation thread or switch project|new session thread chat create switch project|
act-scratch|Start without a project|Open a scratch session immediately|scratch no project quick session temporary|Ctrl+Alt+N
act-goto-file|Go to File|Search workspace files and open in Files panel|go to file open search workspace code|Files
act-find-thread|Find in Thread|Search messages and tool output in active thread|find search transcript messages thread|Ctrl+F
act-compact|Compact Context|Summarize and shrink active conversation context|compact context tokens shrink summarize|/compact
act-memory|Open Memory|Browse and manage saved memories|memory sqlite notes recall|
act-providers|Agent Providers|Configure Native, Claude, Codex, and ACP drivers|providers drivers models claude codex acp native agy|
act-settings|Open Settings|Appearance, projects, shortcuts, and environments|settings preferences configuration|⌘,
act-theme|Toggle Theme|Switch between Dark and Light mode|theme dark light appearance mode|
act-details|Toggle Thread Details|Show or hide compact floating session summary|details context card summary|
act-terminal|Toggle Terminal Drawer|Open or close bottom workspace terminal|terminal shell console drawer|
act-sheet|Toggle Workspace Sheet|Open multi-tab Diff, Files, Subagents, and Tools sheet|workspace sheet diff files panel open|
act-sidebar|Toggle Sidebar|Collapse or expand workspace sidebar|sidebar collapse expand navigation|
act-shortcuts|Keyboard Shortcuts|View navigation, composer, and panel shortcuts|keyboard shortcuts hotkeys keybindings help|⌘/
act-copy-prompt-link|Copy Prompt Link|Copy shareable URL with current draft prefilled|copy prompt link url share draft|
act-triage-issue|Triage an Issue|Open a scratch thread prefilled with daemon diagnostics|triage issue bug diagnostics health report|
act-reopen-closed|Reopen Closed Thread|Jump back to the most recently closed or switched-away thread|reopen closed thread history undo back|⌘⇧T
`);

const SOURCE_TABLE = parseTable(`
src-new-git|add-project-new-git|New project|Create a new Git repository by name on {instance}|new project create git init repo|git init
src-browse|add-project-browse|Browse folder|Browse directories on {instance} (~/...)|browse folder directory filesystem path home|~/
src-clone|add-project-clone|Git URL|Clone a remote repository URL onto {instance}|git url clone remote github gitlab|git clone
`);

export function buildPaletteEntries(a: BuildEntriesArgs): Entry[] {
    const {
        view,
        query,
        props: p,
        projMap,
        latestByProj,
        msgHits,
        fileHits,
        browseRes,
        browseIsNew,
        browseFilter,
        startAddProj,
        pushView,
        closeThen,
        setBrowseQuery,
        runSubmit,
        t,
    } = a;
    const { projects, threads, instances, activeThread: at, pinnedThreadIds, client, onSafe } = p;

    if (view.kind === "root") {
        const trimmed = query.trimStart();
        const actionsOnly = trimmed.startsWith(">");
        const effQ = actionsOnly ? trimmed.slice(1).trim() : query.trim();
        const quickBind: Record<string, [ReactNode, () => void] | undefined> = {
            "act-add-project": [<Ic.FolderIcon size={14} />, startAddProj],
            "act-new-session": [
                <Ic.EditSquareIcon size={14} />,
                () => pushView({ kind: "projects" }),
            ],
            "act-scratch": [
                <Ic.SparklesIcon size={14} />,
                closeThen(() => void p.onOpenScratchSession()),
            ],
            "act-goto-file": at
                ? [<Ic.FileIcon size={14} />, () => pushView({ kind: "files" })]
                : undefined,
            "act-find-thread": at
                ? [<Ic.SearchIcon size={14} />, closeThen(p.onOpenFindInThread)]
                : undefined,
            "act-compact": at
                ? [
                      <Ic.SparklesIcon size={14} />,
                      closeThen(() => void onSafe(client.compactThread(at.id))),
                  ]
                : undefined,
            "act-memory": [<Ic.BrainIcon size={14} />, closeThen(() => p.onOpenSettings("memory"))],
            "act-providers": [
                <Ic.CpuIcon size={14} />,
                closeThen(() => p.onOpenSettings("providers")),
            ],
            "act-settings": [
                <Ic.SettingsIcon size={14} />,
                closeThen(() => p.onOpenSettings("general")),
            ],
            "act-theme": [<Ic.SunIcon size={14} />, closeThen(p.onToggleTheme)],
            "act-details": [<Ic.ListDetailsIcon size={14} />, closeThen(p.onToggleThreadDetails)],
            "act-terminal": [<Ic.PanelBottomIcon size={14} />, closeThen(p.onToggleTerminalDrawer)],
            "act-sheet": [<Ic.PanelRightIcon size={14} />, closeThen(p.onToggleWorkspaceSheet)],
            "act-sidebar": [<Ic.PanelLeftIcon size={14} />, closeThen(p.onToggleSidebar)],
            "act-shortcuts": [<Ic.CommandIcon size={14} />, closeThen(p.onOpenShortcuts)],
            "act-copy-prompt-link": p.onCopyPromptLink
                ? [<Ic.LinkIcon size={14} />, closeThen(p.onCopyPromptLink)]
                : undefined,
            "act-triage-issue": p.onTriageIssue
                ? [<Ic.ShieldAlertIcon size={14} />, closeThen(p.onTriageIssue)]
                : undefined,
            "act-reopen-closed":
                p.onReopenClosedThread && p.hasClosedThread
                    ? [<Ic.RotateCcwIcon size={14} />, closeThen(p.onReopenClosedThread)]
                    : undefined,
        };
        const list: Entry[] = [];
        for (const [id, label, sub, kw, hint] of QUICK_TABLE) {
            const b = quickBind[id];
            if (b)
                list.push(
                    pe(
                        id,
                        "Quick Actions",
                        t(label),
                        t(sub),
                        `${kw} ${label}`,
                        b[0],
                        b[1],
                        hint ? { hint: t(hint) } : undefined,
                    ),
                );
        }

        if (at) {
            const pinned = at.pinned === true || pinnedThreadIds?.has(at.id) === true;
            const archived = at.lifecycle === "archived";
            const settled = at.lifecycle === "settled";
            const addThr = (
                k: string,
                l: string,
                s: string,
                kw: string,
                ic: ReactNode,
                run: () => void,
                monoSub?: boolean,
            ) =>
                list.push(
                    pe(
                        `thread-act-${k}`,
                        "Active Thread",
                        t(l),
                        t(s),
                        `${kw} ${l}`,
                        ic,
                        run,
                        monoSub ? { monoSub: true } : undefined,
                    ),
                );
            addThr(
                "pin",
                pinned ? "Unpin Thread" : "Pin Thread",
                at.title,
                "pin unpin thread favorite",
                <Ic.PinIcon size={14} />,
                closeThen(() => p.onTogglePinThread(at)),
            );
            addThr(
                "rename",
                "Rename Thread",
                at.title,
                "rename title thread edit",
                <Ic.PencilIcon size={14} />,
                () => pushView({ kind: "rename-thread", thread: at }, at.title),
            );
            addThr(
                "fork",
                "Fork Thread",
                "Branch a new conversation from current history",
                "fork clone branch duplicate",
                <Ic.GitBranchIcon size={14} />,
                closeThen(() => p.onForkThread(at.id)),
            );
            if (p.onSettleThread)
                addThr(
                    "settle",
                    settled ? "Reopen Thread" : "Settle Thread",
                    at.title,
                    "settle reopen finish complete thread",
                    settled ? <Ic.RotateCcwIcon size={14} /> : <Ic.CheckIcon size={14} />,
                    closeThen(() => p.onSettleThread!(at.id, settled)),
                );
            if (p.onRegenerateTitle)
                addThr(
                    "regen-title",
                    "Regenerate Title",
                    at.title,
                    "regenerate title auto rename summarize",
                    <Ic.SparklesIcon size={14} />,
                    closeThen(() => p.onRegenerateTitle!(at.id)),
                );
            addThr(
                "clear",
                "Clear Thread",
                "Clear conversation transcript",
                "clear reset history transcript",
                <Ic.TrashIcon size={14} />,
                closeThen(() => void onSafe(client.clearThread(at.id))),
            );
            addThr(
                "archive",
                archived ? "Unarchive Thread" : "Archive Thread",
                at.title,
                archived ? "unarchive restore" : "archive hide done",
                archived ? <Ic.RotateCcwIcon size={14} /> : <Ic.ArchiveIcon size={14} />,
                closeThen(
                    () =>
                        void onSafe(client.updateThread({ threadId: at.id, archived: !archived })),
                ),
            );
            addThr(
                "copy-path",
                "Copy Thread Path",
                at.path,
                "copy path address",
                <Ic.CopyIcon size={14} />,
                closeThen(() => p.onCopyPath(at.path)),
                true,
            );
            addThr(
                "copy-link",
                "Copy Thread Link",
                at.title,
                "copy link url share",
                <Ic.CopyIcon size={14} />,
                closeThen(() => p.onCopyThreadLink(at)),
            );
            if (p.onCopyTranscriptPath)
                addThr(
                    "copy-transcript-path",
                    "Copy Transcript Path",
                    at.path,
                    "copy transcript jsonl file path export",
                    <Ic.FileIcon size={14} />,
                    closeThen(() => p.onCopyTranscriptPath!(at)),
                    true,
                );
        }

        if (!actionsOnly) {
            for (const pr of projects) {
                const latest = latestByProj.get(pr.id);
                const loc = `${pr.target.instance} · ${pr.target.path}`;
                list.push(
                    pe(
                        `proj-${pr.id}`,
                        "Projects",
                        pr.name,
                        loc,
                        `${pr.name} ${loc}`,
                        <Monogram name={pr.name} />,
                        closeThen(() =>
                            latest ? p.onSelectThread(latest.id) : p.onOpenNewThread(pr.id),
                        ),
                        { hint: latest ? t("Open latest") : t("New session") },
                    ),
                    pe(
                        `proj-new-thread-${pr.id}`,
                        "Projects",
                        t("New thread in {name}", { name: pr.name }),
                        `${pr.target.instance}:${pr.target.path}`,
                        `new thread session ${pr.name} ${pr.target.instance}`,
                        <Ic.PlusIcon size={14} />,
                        closeThen(() => p.onOpenNewThread(pr.id)),
                        { hint: t("New session") },
                    ),
                    pe(
                        `proj-settings-${pr.id}`,
                        "Projects",
                        t("Project Settings: {name}", { name: pr.name }),
                        t("Runtime, instructions, memory, permissions & scripts"),
                        `project settings ${pr.name} instructions scripts`,
                        <Ic.SettingsIcon size={14} />,
                        closeThen(() => p.onOpenProjectSettings(pr.id)),
                        { hint: t("Settings") },
                    ),
                );
            }
            for (const th of threads) {
                const proj = projMap.get(th.projectId);
                list.push(
                    pe(
                        `thread-${th.id}`,
                        "Sessions",
                        th.title,
                        th.path,
                        `${th.title} ${th.path} ${th.sid} ${th.driverKind} ${th.target.instance} ${proj?.name ?? ""}`,
                        <span className="palette-thread-dot" aria-hidden="true" />,
                        closeThen(() => p.onSelectThread(th.id)),
                        {
                            badge: proj?.name,
                            hint: `${th.target.instance} · ${Fmt.formatDriverLabel(th.driverKind)}`,
                            monoSub: true,
                        },
                    ),
                );
            }
        }
        const ranked = rankEntries(list, effQ);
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
                        closeThen(() => p.onSelectThread(h.id)),
                        {
                            badge: projMap.get(h.projectId)?.name,
                            hint: h.target.instance,
                        },
                    ),
                );
        }
        return ranked;
    }

    if (view.kind === "projects") {
        return rankEntries(
            [
                ...projects.map((pr) =>
                    pe(
                        `switch-proj-${pr.id}`,
                        "Projects",
                        pr.name,
                        `${pr.target.instance} · ${pr.target.path}`,
                        `${pr.name} ${pr.target.instance} ${pr.target.path}`,
                        <Monogram name={pr.name} />,
                        closeThen(() => p.onOpenNewThread(pr.id)),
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
                    closeThen(() => void p.onOpenScratchSession()),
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
            (x, y) =>
                Number(y.ready) - Number(x.ready) ||
                (x.kind === "local" ? -1 : y.kind === "local" ? 1 : x.name.localeCompare(y.name)),
        );
        return rankEntries(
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
        const icons: Record<string, ReactNode> = {
            "src-new-git": <Ic.PlusIcon size={14} />,
            "src-browse": <Ic.FolderIcon size={14} />,
            "src-clone": <Ic.GlobeIcon size={14} />,
        };
        return rankEntries(
            SOURCE_TABLE.map(([id, kind, label, sub, kw, hint]) =>
                pe(
                    id,
                    "Add Project",
                    t(label),
                    t(sub, { instance: view.instance }),
                    kw,
                    icons[id],
                    () =>
                        pushView(
                            {
                                kind: kind as
                                    | "add-project-new-git"
                                    | "add-project-browse"
                                    | "add-project-clone",
                                ...base,
                            },
                            kind === "add-project-browse" ? "~/" : undefined,
                        ),
                    { hint },
                ),
            ),
            query,
        );
    }

    if (view.kind === "add-project-browse") {
        const list: Entry[] = [];
        const home = browseRes?.homePath ?? view.homeDirectory;
        const fLow = browseFilter.toLowerCase();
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
                    () => setBrowseQuery(disp),
                    { hint: t("Parent folder"), monoLabel: true, monoSub: true },
                ),
            );
        }
        const dirs = (browseRes?.entries ?? [])
            .filter((e) => e.kind === "directory" && (!fLow || e.name.toLowerCase().includes(fLow)))
            .sort(
                (x, y) =>
                    (fLow
                        ? Number(y.name.toLowerCase().startsWith(fLow)) -
                          Number(x.name.toLowerCase().startsWith(fLow))
                        : 0) || x.name.localeCompare(y.name),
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
                    () => setBrowseQuery(disp),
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
        return rankEntries(
            fileHits.map((fp) =>
                pe(
                    `file-${fp}`,
                    "Files",
                    fp,
                    undefined,
                    fp,
                    <Ic.FileIcon size={14} />,
                    closeThen(() => p.onOpenWorkspaceFile(fp)),
                    { monoLabel: true, hint: t("Open") },
                ),
            ),
            query,
        );
    }
    return [];
}
