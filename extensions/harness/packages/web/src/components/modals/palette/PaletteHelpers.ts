import {
    pickPreferredInstanceName,
    type HarnessClient,
} from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import type { ReactNode } from "react";
import { t } from "../../../lib/i18n.js";
import { parseTable } from "../../ui/Primitives.js";
import type { SettingsTabId } from "../SettingsModal.js";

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

export type PaletteView =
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

export type GroupName =
    | "Quick Actions"
    | "Active Thread"
    | "Projects"
    | "Sessions"
    | "In Messages"
    | "Instances"
    | "Add Project"
    | "Folders"
    | "Files";

export interface Entry {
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

export const GROUPS: readonly GroupName[] = [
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

export const pe = (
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

export const rankEntries = (list: Entry[], q: string): Entry[] => {
    const tokens = q.trim().toLowerCase().split(/\s+/u).filter(Boolean);
    if (!tokens.length) return list;
    return list
        .map((e) => {
            const [l, s, k] = [
                e.label.toLowerCase(),
                (e.sub ?? "").toLowerCase(),
                e.kw.toLowerCase(),
            ];
            let total = 0;
            for (const tok of tokens) {
                const best = Math.max(
                    scoreToken(tok, l) * 2,
                    scoreToken(tok, s),
                    Math.round(scoreToken(tok, k) * 0.8),
                );
                if (!best) return { ...e, score: 0 };
                total += best;
            }
            return { ...e, score: total };
        })
        .filter((e) => (e.score ?? 0) > 0)
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
};

export const splitBrowse = (raw: string) => {
    const s = raw.trimStart();
    if (!s) return { dir: "~/", filter: "" };
    if (s.endsWith("/")) return { dir: s, filter: "" };
    const slash = s.lastIndexOf("/");
    if (slash !== -1) return { dir: s.slice(0, slash + 1), filter: s.slice(slash + 1) };
    return s === "~" ? { dir: "~", filter: "" } : { dir: "~/", filter: s };
};

export const fmtPath = (abs: string, home?: string): string => {
    const c = abs.replace(/\/+$/u, "") || "/";
    if (home) {
        const h = home.replace(/\/+$/u, "");
        if (c === h) return "~/";
        if (c.startsWith(`${h}/`)) return `~/${c.slice(h.length + 1)}/`;
    }
    return c === "/" ? "/" : `${c}/`;
};

export const inferName = (raw: string): string => {
    const c = raw.replace(/\/+$/u, "");
    return !c || c === "~" || c === "/" || c === "."
        ? "workspace"
        : c.slice(c.lastIndexOf("/") + 1) || "workspace";
};

export const inferRepo = (url: string): string => {
    const c = url
        .trim()
        .replace(/\/+$/u, "")
        .replace(/\.git$/iu, "");
    return c ? c.slice(Math.max(c.lastIndexOf("/"), c.lastIndexOf(":")) + 1) : "";
};

export const resolvePath = (raw: string, res?: C.DirectoryBrowseResponse): string => {
    const s = raw.trim();
    if (!s) return res?.path ?? "~/";
    if (s.endsWith("/") && res) return res.path;
    const h = res?.homePath?.replace(/\/+$/u, "");
    if (h) {
        if (s === "~" || s === "~/") return h;
        if (s.startsWith("~/")) return `${h}/${s.slice(2).replace(/\/+$/u, "")}`;
    }
    return s.replace(/\/+$/u, "") || "/";
};

export const initStack = (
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

export function getViewMeta(view: PaletteView, submitting: boolean, browseIsNew: boolean) {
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
