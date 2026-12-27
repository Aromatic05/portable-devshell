import type { HarnessClient, HarnessClientState } from "@portable-devshell/harness-client-runtime";
import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type FormEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactNode,
} from "react";
import * as Fmt from "../../lib/format.js";
import { useI18n, type Locale } from "../../lib/i18n.js";
import type { ThemeMode } from "../../lib/theme.js";
import "../../styles/settings.css";
import { Dialog } from "../ui/Dialog.js";
import * as Ic from "../ui/Icons.js";
import { Input, Textarea } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import {
    APPROVAL_OPTS,
    Btn,
    buildDriverMenuOptions,
    ConfirmButton,
    Dot,
    EXEC_OPTS,
    FieldGrid,
    FieldRow,
    fld,
    formatCheckedAgo,
    formatCooldown,
    IconBtn,
    MemoryManager,
    menuFld,
    mkOpts,
    Monogram,
    parseCommaList,
    REASONING_OPTS,
    swFld,
    Tag,
    translateOpts,
    useAsyncAction,
    useDraftState,
    useQuotaCooldown,
    type FieldSpec,
} from "../ui/Primitives.js";
import { Switch } from "../ui/Switch.js";
import { ProjectSettingsEditor, type ProjectSettingsSectionId } from "./ProjectSettingsEditor.js";

export type SettingsTabId =
    "general" | "prompts" | "projects" | "providers" | "memory" | "automation" | "environments";

export interface SettingsModalProps {
    open: boolean;
    initialTab: SettingsTabId;
    initialProjectId?: string;
    initialProjectSection?: ProjectSettingsSectionId;
    theme: ThemeMode;
    client: HarnessClient;
    state: HarnessClientState;
    projects: readonly C.ProjectRecord[];
    memories: readonly C.MemoryRecord[];
    activeThread?: C.ThreadRecord;
    onClose: () => void;
    onChangeTheme: (theme: ThemeMode) => void;
    onOpenBotsView?: () => void;
    onRunScript: (script: C.ProjectScriptRecord) => void;
    onSafe: (p: Promise<unknown>) => Promise<void>;
    onResync: () => void;
}

interface SearchEntry {
    id: string;
    title: string;
    sectionLabel: string;
    keywords: string;
    scope: "global" | "project";
    globalTab?: SettingsTabId;
    projectSection?: ProjectSettingsSectionId;
    targetId: string;
    driverId?: string;
    projectId?: string;
}

type NavItemTuple = readonly [string, string, ReactNode, number?, boolean?];
type NavGroupDef = readonly [string, readonly NavItemTuple[]];

const ALL_SCOPE = "__all__";
const CAPABILITIES: ReadonlyArray<readonly [keyof C.DriverCapabilities, string]> = [
    ["streaming", "Streaming"],
    ["thinking", "Thinking"],
    ["resume", "Resume"],
    ["steer", "Steer"],
    ["fork", "Fork"],
    ["rollbackConversation", "Rollback"],
    ["approvalInterception", "Approvals"],
    ["mcpInjection", "MCP Injection"],
    ["disableBuiltinTools", "Strict Sandbox"],
];
const SHORTCUTS: ReadonlyArray<readonly [string, string]> = [
    ["⌘K / Ctrl+K", "Open command palette"],
    ["⌘, / Ctrl+,", "Open settings"],
    ["⌘F / Ctrl+F", "Find in active thread or settings"],
    ["/", "Focus settings search"],
    ["Enter", "Send prompt (or steer active run)"],
    ["Alt+Enter", "Queue follow-up message"],
    ["Shift+Enter", "Insert newline in composer"],
    ["/ $ @", "Inline commands, skills, and workspace files"],
    ["Esc", "Dismiss active modal, popover, or search query"],
];
const API_PROTOCOL_OPTS = mkOpts([
    ["openai-responses", "OpenAI Responses", "openai-responses (default)"],
    ["anthropic-messages", "Anthropic Messages", "anthropic-messages"],
    ["openai-chat", "OpenAI Chat Completions", "openai-chat"],
    ["mock", "Mock Driver", "Local test protocol"],
]);
const withInherit = (
    opts: readonly PopoverMenuOption[],
    desc: string,
): readonly PopoverMenuOption[] => [{ value: "", label: "Inherit", description: desc }, ...opts];
const PROV_APPROVAL_OPTS = withInherit(APPROVAL_OPTS, "Use project or workspace default");
const PROV_EXEC_OPTS = withInherit(EXEC_OPTS, "Use global or project default");
const PROV_REASONING_OPTS = withInherit(REASONING_OPTS, "Use model default");
const EXTRA_ENV_PRESETS: ReadonlyArray<readonly [string, string]> = [
    ["CLAUDE_CONFIG_DIR", "~/.claude-work"],
    ["CODEX_HOME", "~/.codex-alt"],
    ["AGY_ACCOUNT", "work"],
];

type GlobalSettingKey = Exclude<keyof C.GlobalSettings, "updatedAt">;
type SegItem<V = string | number> = readonly [V, string, ("danger" | "hint")?, string?];
interface GeneralRowDef {
    key: GlobalSettingKey;
    label: string;
    desc: string;
    id?: string;
    kw?: string;
    kind: "segmented" | "menu" | "switch" | "text" | "driver";
    segs?: readonly SegItem[];
    menu?: readonly PopoverMenuOption[];
    placeholder?: string;
    tabular?: boolean;
}

const seg = <K extends GlobalSettingKey>(
    key: K,
    label: string,
    desc: string,
    segs: readonly SegItem<C.GlobalSettings[K]>[],
    id?: string,
    kw?: string,
    tabular?: boolean,
): GeneralRowDef => ({
    key,
    label,
    desc,
    kind: "segmented",
    segs: segs as readonly SegItem[],
    id,
    kw,
    tabular,
});

const menu = <K extends GlobalSettingKey>(
    key: K,
    label: string,
    desc: string,
    items: ReadonlyArray<readonly [C.GlobalSettings[K] & string, string, string?]>,
    id?: string,
    kw?: string,
): GeneralRowDef => ({ key, label, desc, kind: "menu", menu: mkOpts(items), id, kw });

const sw = <K extends GlobalSettingKey>(
    key: K,
    label: string,
    desc: string,
    id?: string,
    kw?: string,
): GeneralRowDef => ({ key, label, desc, kind: "switch", id, kw });

const txt = <K extends GlobalSettingKey>(
    key: K,
    label: string,
    desc: string,
    placeholder?: string,
    id?: string,
    kw?: string,
): GeneralRowDef => ({ key, label, desc, kind: "text", placeholder, id, kw });
const IDLE_COMPACT_SEGS: readonly SegItem<C.GlobalSettings["idleCompactionMode"]>[] = [
    ["off", "Off"],
    ["before_cache_expiry", "Before cache expiry"],
];
const IDLE_MIN_TOK_SEGS: readonly SegItem<number>[] = [
    [50_000, "50k"],
    [100_000, "100k"],
    [150_000, "150k"],
    [200_000, "200k"],
];
const HANDOFF_CAP_SEGS: readonly SegItem<number>[] = [
    [8_000, "8k"],
    [16_000, "16k"],
    [32_000, "32k"],
    [64_000, "64k"],
];

const PERM_SEGS: readonly SegItem<C.GlobalSettings["defaultApprovalProfile"]>[] = [
    ["plan", "Plan"],
    ["supervised", "Supervised"],
    ["workspace-auto", "Workspace Auto"],
    ["full-auto", "Full Access", "danger"],
];
const EXEC_SEGS: readonly SegItem<C.GlobalSettings["defaultExecutionMode"]>[] = [
    ["local-hybrid", "Hybrid", "hint", "Recommended"],
    ["devshell-strict", "Full DevShell"],
    ["devshell-disabled", "Off"],
];
const COMPACT_SEGS: readonly SegItem<number>[] = [
    [65, "65%"],
    [75, "75%"],
    [85, "85%"],
    [90, "90%"],
];
const SEND_MENU: ReadonlyArray<readonly [C.GlobalSettings["sendShortcut"], string, string]> = [
    ["enter", "Enter", "Send on Enter; Shift+Enter inserts newline"],
    [
        "mod-enter-multiline",
        "Ctrl/⌘+Enter for multiline",
        "Enter sends single line; Ctrl/⌘+Enter sends multiline",
    ],
    ["mod-enter", "Ctrl/⌘+Enter always", "Always require Ctrl/⌘+Enter to send"],
];
const TOOL_VIS_MENU: ReadonlyArray<
    readonly [C.GlobalSettings["toolCallVisibility"], string, string]
> = [
    ["showAll", "Show all", "Display every tool call in transcript"],
    ["hideSuccessful", "Hide successful", "Keep running & failed calls visible"],
    ["hideAll", "Hide all", "Hide tool cards from transcript"],
    ["zen", "Zen mode", "Minimal prose-only transcript"],
];
const NOTIF_MENU: ReadonlyArray<readonly [C.GlobalSettings["notificationMode"], string, string]> = [
    ["off", "Off", "No desktop or audio notifications"],
    ["notifications", "Desktop", "System notification banners"],
    ["sound", "Sound", "Subtle completion & alert chimes"],
    ["notifications-and-sound", "Desktop + Sound", "Both desktop notifications and chimes"],
];

const GENERAL_SECTIONS: ReadonlyArray<{
    id: string;
    title: string;
    rows: readonly GeneralRowDef[];
}> = [
    {
        id: "global-defaults",
        title: "Defaults & Permissions",
        rows: [
            seg(
                "defaultApprovalProfile",
                "Default Permission Profile",
                "Baseline approval policy for new threads unless overridden by a project.",
                PERM_SEGS,
                "global-default-permission",
                "approval",
            ),
            seg(
                "defaultExecutionMode",
                "Default DevShell Mode",
                "Choose between Hybrid (recommended), Full DevShell strict isolation, or disabling DevShell tools.",
                EXEC_SEGS,
                "global-default-exec-mode",
                "execution mode",
            ),
            seg(
                "toolDiscoveryMode",
                "Tool Discovery",
                "Progressive loads core tools and discovers additional tools via tool_search.",
                [
                    ["progressive", "Progressive + tool_search"],
                    ["eager", "Load all upfront"],
                ],
                "global-tool-discovery",
            ),
            sw(
                "strictKeepWebSearch",
                "Keep Native Web Search in Strict Mode",
                "Retain the provider's native web search and fetch tools when running in Full DevShell mode.",
                "global-strict-web-search",
                "devshell-strict",
            ),
            sw(
                "enableProgrammaticToolCalling",
                "Programmatic Tool Calling (PTC Batch Mode)",
                "Allow agents to batch multiple tool invocations in a single programmatic step.",
                "global-ptc-batch-mode",
            ),
            sw(
                "defaultWorktree",
                "Default Git Worktree",
                "Start new sessions in an isolated Git worktree branch by default.",
                "global-default-worktree",
            ),
        ],
    },
    {
        id: "global-context-handoff",
        title: "Context Handoff",
        rows: [
            sw(
                "autoHandoffOnCacheExpiry",
                "Auto Handoff on Cache Expiry",
                "Start a fresh session with a portable context handoff when returning after prompt cache expiry.",
                "global-auto-handoff",
                "handoff cache expiry",
            ),
            seg(
                "handoffMinTokens",
                "Handoff Min Tokens",
                "Minimum context token count before automatic cache-expiry handoff activates.",
                IDLE_MIN_TOK_SEGS,
                "global-handoff-min-tokens",
                "handoff tokens threshold",
                true,
            ),
            seg(
                "handoffTokenCap",
                "Handoff Token Cap",
                "Maximum token budget reserved for portable context handoff packets.",
                HANDOFF_CAP_SEGS,
                "global-handoff-token-cap",
                "handoff summary",
                true,
            ),
        ],
    },
    {
        id: "global-compaction-titles",
        title: "Compaction, Titles & Power",
        rows: [
            seg(
                "autoCompactThresholdPct",
                "Auto-Compact Context Threshold",
                "Trigger automatic context compaction when window usage crosses this percentage.",
                COMPACT_SEGS,
                "global-auto-compact",
                "context window",
                true,
            ),
            seg(
                "idleCompactionMode",
                "Idle Compaction Mode",
                "Run in-session compaction while a session sits idle before prompt cache expires.",
                IDLE_COMPACT_SEGS,
                "global-idle-compaction-mode",
                "cache expiry idle",
            ),
            seg(
                "idleCompactionMinTokens",
                "Idle Compaction Min Tokens",
                "Minimum token count before idle compaction activates.",
                IDLE_MIN_TOK_SEGS,
                "global-idle-compaction-min-tokens",
                "tokens threshold",
                true,
            ),
            sw(
                "backgroundCompactionEnabled",
                "Background Compaction",
                "Pre-compute in-session compaction summaries in the background.",
                "global-background-compaction",
                "prepared compaction",
            ),
            sw(
                "promptCacheRefreshOnRead",
                "Refresh Prompt Cache TTL on Read Hits",
                "Reset the tracked prompt cache expiry countdown on cache read hits (enable for providers whose cache TTL refreshes on reads).",
                "global-prompt-cache-refresh-on-read",
                "cache ttl read hit expiry",
            ),
            sw(
                "keepAwakeWhileRunning",
                "Keep System Awake While Running",
                "Prevent system sleep while any Harness thread has an active run.",
                "global-keep-awake",
                "power sleep caffeinate",
            ),
            sw(
                "autoTitleEnabled",
                "Auto-Generate Thread Titles",
                "Automatically summarize the first turn into a concise thread title.",
                "global-auto-title",
                "title generation",
            ),
            txt(
                "titleInstructions",
                "Title Generation Instructions",
                "Optional custom guidance appended when generating thread titles.",
                "e.g. Keep under 6 words, use imperative verbs",
                "global-title-instructions",
                "title prompt",
            ),
            {
                key: "textGenDriverInstanceId",
                label: "Utility Text-Gen Driver",
                desc: "Driver used for auto-titling, commit messages, and background summaries.",
                kind: "driver",
                id: "global-textgen-driver",
                kw: "textgen commit title summary driver",
            },
            txt(
                "textGenModel",
                "Utility Text-Gen Model",
                "Optional model override for utility text generation tasks.",
                "e.g. gpt-5.4-mini or claude-haiku",
                "global-textgen-model",
                "textgen model",
            ),
        ],
    },
    {
        id: "global-chat-behavior",
        title: "Chat, Composer & Diff",
        rows: [
            menu(
                "sendShortcut",
                "Send Shortcut",
                "Keybinding used to submit messages from the composer.",
                SEND_MENU,
                "global-send-shortcut",
                "ctrl cmd",
            ),
            seg(
                "followUpBehavior",
                "Follow-up while Running",
                "Decide whether sending a message during an active run steers immediately or queues.",
                [
                    ["steer", "Steer active run"],
                    ["queue", "Queue follow-up"],
                ],
                "global-follow-up",
            ),
            menu(
                "toolCallVisibility",
                "Tool Call Visibility",
                "Control how verbose tool executions appear in the chat transcript.",
                TOOL_VIS_MENU,
                "global-tool-visibility",
            ),
            seg(
                "chatWidth",
                "Chat Column Width",
                "Maximum reading width of messages and transcript blocks.",
                [
                    ["comfortable", "Comfortable"],
                    ["wide", "Wide"],
                    ["full", "Full width"],
                ],
                "global-chat-width",
            ),
            seg(
                "diffLayout",
                "Diff Layout",
                "Default presentation of code diffs in the workspace inspector.",
                [
                    ["stacked", "Unified"],
                    ["split", "Split"],
                ],
                "global-diff-layout",
                "whitespace word wrap",
            ),
            sw(
                "diffIgnoreWhitespace",
                "Ignore Whitespace in Diffs",
                "Hide whitespace-only line changes in diff panes.",
            ),
            sw("wordWrap", "Code Word Wrap", "Wrap long lines inside code blocks and diff views."),
        ],
    },
    {
        id: "global-notifications",
        title: "Notifications & Safety",
        rows: [
            menu(
                "notificationMode",
                "Notifications",
                "Alert when a background run finishes or needs your approval.",
                NOTIF_MENU,
                "global-notifications-mode",
                "audio alert",
            ),
            sw(
                "notificationsOnlyWhenNeeded",
                "Only when input/approval needed",
                "Skip completion alerts and notify only when a run blocks on user input.",
            ),
            sw(
                "confirmThreadDelete",
                "Confirm before deleting thread",
                "Ask for confirmation before permanently deleting a conversation thread.",
                "global-confirmations",
                "safety close terminal",
            ),
            sw(
                "confirmTerminalClose",
                "Confirm before closing terminal",
                "Prompt before terminating an active workspace terminal drawer.",
            ),
            seg(
                "timestampFormat",
                "Timestamp Format",
                "Clock display format for message and run timestamps.",
                [
                    ["locale", "Locale"],
                    ["12-hour", "12-hour"],
                    ["24-hour", "24-hour"],
                ],
                "global-timestamp-format",
                "time format",
            ),
        ],
    },
];

const GLOBAL_KEYS = GENERAL_SECTIONS.flatMap((s) => s.rows.map((r) => r.key));

type SearchSpecTuple = readonly [string, string, string];
const PROJ_SEARCH_BY_SEC: ReadonlyArray<
    readonly [ProjectSettingsSectionId, string, readonly SearchSpecTuple[]]
> = [
    [
        "general",
        "General & Runtime",
        [
            ["project-identity", "Project Name & Workspace Path", "instance directory target"],
            [
                "project-default-model",
                "Default Driver & Default Model",
                "provider claude codex native acp",
            ],
            [
                "project-approval-profile",
                "Default Approval Profile",
                "plan supervised workspace-auto full-auto permissions",
            ],
            [
                "project-execution-mode",
                "Default Execution Mode",
                "devshell local-hybrid hybrid devshell-strict sandbox",
            ],
            [
                "project-reasoning-effort",
                "Default Reasoning Effort",
                "thinking none low medium high xhigh max",
            ],
            ["project-worktree", "Git Worktree Default & Base Ref", "branch isolated sessions"],
        ],
    ],
    [
        "instructions",
        "Instructions",
        [
            [
                "project-instructions",
                "Project System Instructions",
                "markdown system prompt rules conventions",
            ],
        ],
    ],
    [
        "memory",
        "Project Memory",
        [["project-memory-section", "Project Memory Entries", "notes context tags edit sqlite"]],
    ],
    [
        "permissions",
        "Permissions & ACL",
        [
            [
                "project-approval-rules",
                "Permission Rules (Allow / Deny)",
                "approval tool pattern glob revoke",
            ],
            [
                "project-attached-envs",
                "Attached Environments",
                "acl allowed instances remote workspace worker",
            ],
        ],
    ],
    [
        "automation",
        "Project Scripts",
        [["project-scripts", "Project Scripts", "commands terminal run test build"]],
    ],
    [
        "danger",
        "Danger Zone",
        [["project-danger-zone", "Delete Project (Danger Zone)", "remove destructive"]],
    ],
];

const EXTRA_GLOBAL_BY_TAB: ReadonlyArray<
    readonly [SettingsTabId, string, readonly SearchSpecTuple[]]
> = [
    [
        "general",
        "General",
        [
            ["global-language", "Language", "language locale chinese english 中文 语言"],
            ["global-appearance", "Theme & Appearance", "dark light colors"],
            ["global-shortcuts", "Keyboard Shortcuts", "hotkeys keybindings"],
        ],
    ],
    [
        "prompts",
        "Prompts",
        [
            [
                "prompts-global-base",
                "Global Instructions (Base Prompt)",
                "global prompt system instructions shared base",
            ],
            [
                "prompts-per-agent",
                "Per-Agent Prompt Parts & Context Toggles",
                "driver basePrompt appendix workspaceFiles devshellContext memory skills",
            ],
            ["prompts-preview", "Composed Prompt Preview", "tokens preview combined layers"],
        ],
    ],
    [
        "providers",
        "Providers",
        [
            [
                "provider-identity",
                "Provider Name, Kind & Account Tag",
                "driver native claude codex acp",
            ],
            ["provider-transport", "CLI Command, Args & API Protocol", "base url endpoint"],
            [
                "provider-approval-profile",
                "Provider Default Approval Profile",
                "plan supervised workspace-auto full-auto",
            ],
            [
                "provider-reasoning-effort",
                "Provider Default Reasoning Effort",
                "thinking none low medium high xhigh max",
            ],
            [
                "provider-extra-env",
                "Auth Env Keys & Custom Environment (extraEnv)",
                "envKeys CLAUDE_CONFIG_DIR CODEX_HOME AGY_ACCOUNT",
            ],
            ["provider-models", "Discovered & Custom Models", "refresh default vision"],
            ["provider-quota-usage", "Quota & Usage Limits", "remaining cooldown refresh"],
            [
                "provider-capabilities",
                "Driver Capabilities",
                "streaming thinking resume steer fork rollback mcp sandbox",
            ],
        ],
    ],
    [
        "memory",
        "Memory",
        [
            [
                "global-memory-panel",
                "Saved Memories (Global / Project / Thread)",
                "sqlite notes context tags",
            ],
        ],
    ],
    [
        "automation",
        "Automation",
        [
            [
                "global-bot-channels",
                "Bot Channels (Telegram, Feishu, Discord)",
                "bots manager webhook adapters",
            ],
        ],
    ],
    [
        "environments",
        "Environments",
        [
            [
                "global-connection",
                "Connection Supervisor & /rpc Transport",
                "probe resync reconnect",
            ],
            ["global-ipc", "Control Local IPC Bridge", "daemon local"],
            ["global-instances", "DevShell Worker Instances", "hosts ready offline"],
        ],
    ],
];

const STATIC_GLOBAL_SEARCH: readonly SearchEntry[] = [
    ...GENERAL_SECTIONS.flatMap((sec) =>
        sec.rows
            .filter((r) => r.id)
            .map((r) => ({
                id: r.id!,
                title: r.label,
                sectionLabel: `General · ${sec.title}`,
                keywords: [
                    r.label,
                    r.desc,
                    r.key,
                    r.kw ?? "",
                    ...(r.segs?.flatMap(([v, l]) => [String(v), l]) ?? []),
                    ...(r.menu?.flatMap((o) => [o.value, o.label]) ?? []),
                ].join(" "),
                scope: "global" as const,
                globalTab: "general" as const,
                targetId: r.id!,
            })),
    ),
    ...EXTRA_GLOBAL_BY_TAB.flatMap(([globalTab, sectionLabel, items]) =>
        items.map(([targetId, title, kw]) => ({
            id: targetId,
            title,
            sectionLabel,
            keywords: `${title} ${kw}`,
            scope: "global" as const,
            globalTab,
            targetId,
        })),
    ),
];

interface EnvKvRow {
    id: string;
    key: string;
    value: string;
}
const envToRec = (rows: readonly EnvKvRow[]) => {
    const o: Record<string, string> = {};
    for (const r of rows) if (r.key.trim()) o[r.key.trim()] = r.value;
    return Object.keys(o).length ? o : undefined;
};
const recToEnv = (env?: Readonly<Record<string, string>>): EnvKvRow[] =>
    Object.entries(env ?? {}).map(([key, value], i) => ({ id: `env-${i}-${key}`, key, value }));

function scrollAndHighlightTarget(targetId: string): void {
    if (typeof document === "undefined") return;
    const run = () => {
        const el = document.getElementById(targetId);
        if (!el?.isConnected) return;
        const red =
            typeof window !== "undefined" &&
            window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        el.scrollIntoView?.({ behavior: red ? "auto" : "smooth", block: "center" });
        el.classList.remove("settings-search-target-pulse");
        void el.offsetWidth;
        el.classList.add("settings-search-target-pulse");
        window.setTimeout(
            () => el.isConnected && el.classList.remove("settings-search-target-pulse"),
            1500,
        );
    };
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function")
        window.requestAnimationFrame(() => window.requestAnimationFrame(run));
    else run();
}

const SecGroup = (p: { id?: string; title: string; children: ReactNode }) => (
    <section id={p.id} className="settings-group">
        <h3 className="settings-section-title">{p.title}</h3>
        {p.children}
    </section>
);

function SettingsLeftRail(p: {
    open: boolean;
    navGroups: readonly NavGroupDef[];
    activeItemId: string;
    searchEntries: readonly SearchEntry[];
    backAction?: { label: string; onClick: () => void };
    mobileSearchOpen?: boolean;
    onMobileSearchOpenChange?: (open: boolean) => void;
    onSelectNavItem: (id: string) => void;
    onSelectSearchEntry: (entry: SearchEntry) => void;
}) {
    const { t } = useI18n();
    const [query, setQuery] = useState("");
    const [activeIdx, setActiveIdx] = useState(0);
    const [compactOpenState, setCompactOpenState] = useState(false);
    const compactOpen = p.mobileSearchOpen ?? compactOpenState;
    const setCompactOpen = useCallback(
        (next: boolean) => {
            setCompactOpenState(next);
            p.onMobileSearchOpenChange?.(next);
        },
        [p.onMobileSearchOpenChange],
    );
    const inputRef = useRef<HTMLInputElement | null>(null);
    const resRefs = useRef(new Map<number, HTMLButtonElement | null>());
    const hovRef = useRef<number | null>(null);
    const rafRef = useRef<number | null>(null);

    const focusSearch = useCallback((sel: boolean) => {
        if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
        rafRef.current = window.requestAnimationFrame(() => {
            rafRef.current = null;
            inputRef.current?.focus();
            if (sel) inputRef.current?.select();
        });
    }, []);
    useEffect(
        () => () => {
            if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
        },
        [],
    );
    useEffect(() => {
        if (!p.open) {
            setQuery("");
            setCompactOpenState(false);
            setActiveIdx(0);
        }
    }, [p.open]);
    useEffect(() => {
        if (p.mobileSearchOpen) focusSearch(false);
        else if (p.mobileSearchOpen === false) {
            setQuery("");
            setActiveIdx(0);
        }
    }, [p.mobileSearchOpen, focusSearch]);

    const isSearching = query.trim().length > 0;
    const results = useMemo(() => {
        const toks = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
        return toks.length
            ? p.searchEntries.filter((e) => {
                  const h = `${e.title} ${e.sectionLabel} ${e.keywords}`.toLowerCase();
                  return toks.every((t) => h.includes(t));
              })
            : [];
    }, [query, p.searchEntries]);

    useEffect(() => {
        if (activeIdx >= results.length) setActiveIdx(Math.max(0, results.length - 1));
    }, [activeIdx, results.length]);
    useLayoutEffect(() => {
        if (!p.open || !isSearching) return;
        const h = hovRef.current;
        hovRef.current = null;
        if (h !== activeIdx) resRefs.current.get(activeIdx)?.scrollIntoView?.({ block: "nearest" });
    }, [p.open, isSearching, activeIdx]);

    useEffect(() => {
        if (!p.open) return undefined;
        const onKey = (e: globalThis.KeyboardEvent) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
            const isFind =
                (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f";
            const isSlash = e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey;
            if (!isFind && !isSlash) return;
            const t = e.target;
            if (
                isSlash &&
                t instanceof HTMLElement &&
                (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)
            )
                return;
            e.preventDefault();
            e.stopPropagation();
            setCompactOpen(true);
            focusSearch(true);
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [p.open, focusSearch]);

    const clear = () => {
        setQuery("");
        setActiveIdx(0);
    };
    const choose = (entry: SearchEntry) => {
        clear();
        setCompactOpen(false);
        p.onSelectSearchEntry(entry);
    };
    const onSearchKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") {
            if (query || compactOpen) {
                e.preventDefault();
                e.stopPropagation();
                if (query) clear();
                else setCompactOpen(false);
            }
            return;
        }
        if (!results.length) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setActiveIdx(
                (i) => (i + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length,
            );
        } else if (e.key === "Enter" && results[activeIdx]) {
            e.preventDefault();
            choose(results[activeIdx]);
        }
    };

    return (
        <nav
            className={`settings-nav${compactOpen ? " settings-nav--compact-open" : ""}`}
            aria-label={t("Settings navigation")}
            onKeyDown={(e) => {
                if (
                    e.key === "Escape" &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229 &&
                    isSearching
                ) {
                    e.preventDefault();
                    e.stopPropagation();
                    clear();
                    inputRef.current?.focus();
                }
            }}
        >
            <button
                type="button"
                className="settings-nav-compact-search-btn"
                aria-label={t("Search settings")}
                title={t("Search settings (/)")}
                onClick={() => {
                    setCompactOpen(true);
                    focusSearch(false);
                }}
            >
                <Ic.SearchIcon size={14} />
            </button>
            <div className="settings-nav-search-box">
                <Ic.SearchIcon size={13} className="settings-nav-search-icon-inline" />
                <input
                    ref={inputRef}
                    type="text"
                    className="settings-nav-search-field"
                    aria-label={t("Search settings")}
                    placeholder={t("Search settings...")}
                    value={query}
                    onChange={(e) => {
                        setQuery(e.target.value);
                        setActiveIdx(0);
                    }}
                    onKeyDown={onSearchKey}
                />
                {isSearching ? (
                    <button
                        type="button"
                        className="settings-search-clear-btn"
                        aria-label={t("Clear search")}
                        onClick={() => {
                            clear();
                            inputRef.current?.focus();
                        }}
                    >
                        <Ic.XIcon size={12} />
                    </button>
                ) : (
                    <kbd className="settings-search-kbd" aria-hidden="true">
                        /
                    </kbd>
                )}
            </div>
            {isSearching ? (
                !results.length ? (
                    <p role="status" className="settings-search-empty">
                        {t("No settings found")}
                    </p>
                ) : (
                    <div
                        className="settings-search-results"
                        role="listbox"
                        aria-label={t("Settings search results")}
                    >
                        {results.map((e, i) => (
                            <button
                                key={e.id}
                                ref={(el) => {
                                    resRefs.current.set(i, el);
                                }}
                                type="button"
                                role="option"
                                aria-selected={i === activeIdx}
                                className={`settings-search-result${i === activeIdx ? " settings-search-result--active" : ""}`}
                                onMouseEnter={() => {
                                    hovRef.current = i;
                                    setActiveIdx(i);
                                }}
                                onClick={() => choose(e)}
                            >
                                <span className="settings-search-result-title">{e.title}</span>
                                <span className="settings-search-result-meta">
                                    {e.sectionLabel}
                                </span>
                            </button>
                        ))}
                    </div>
                )
            ) : (
                <div className="settings-nav-groups" role="tablist" aria-orientation="vertical">
                    {p.backAction && (
                        <button
                            type="button"
                            className="settings-nav-back-btn"
                            title={p.backAction.label}
                            onClick={() => {
                                setCompactOpen(false);
                                p.backAction!.onClick();
                            }}
                        >
                            <Ic.GlobeIcon size={14} />
                            <span className="settings-nav-item-label">{p.backAction.label}</span>
                        </button>
                    )}
                    {p.navGroups.map(([gLabel, items]) => (
                        <div key={gLabel} className="settings-nav-group">
                            <h3 className="settings-nav-group-label">{gLabel}</h3>
                            {items.map(([id, label, icon, count, danger]) => (
                                <button
                                    key={id}
                                    type="button"
                                    role="tab"
                                    aria-selected={p.activeItemId === id}
                                    title={label}
                                    className={`settings-nav-item${p.activeItemId === id ? " settings-nav-item--active" : ""}${danger ? " settings-nav-item--danger" : ""}`}
                                    onClick={() => {
                                        setCompactOpen(false);
                                        p.onSelectNavItem(id);
                                    }}
                                >
                                    {icon}
                                    <span className="settings-nav-item-label">{label}</span>
                                    {count !== undefined && (
                                        <span
                                            className="settings-nav-item-count"
                                            aria-hidden="true"
                                        >
                                            {count}
                                        </span>
                                    )}
                                </button>
                            ))}
                        </div>
                    ))}
                </div>
            )}
        </nav>
    );
}

const makeProvDraft = (e?: C.DriverStatusEntry) => ({
    id: e?.config.id ?? "",
    name: e?.config.name ?? "",
    driver: (e?.config.driver ?? "native") as C.DriverKind,
    enabled: e?.config.enabled ?? true,
    model: e?.config.model ?? "",
    customModels: [...(e?.config.models ?? [])],
    newCustomModel: "",
    accountTag: e?.config.accountTag ?? "",
    command: e?.config.command ?? "",
    argsText: (e?.config.args ?? []).join(", "),
    apiProtocol: (e?.config.apiProtocol ?? "openai-responses") as C.ApiProtocol,
    apiBaseUrl: e?.config.apiBaseUrl ?? "",
    envKeysText: (e?.config.envKeys ?? []).join(", "),
    extraEnvRows: recToEnv(e?.config.extraEnv),
    defaultApprovalProfile: (e?.config.defaultApprovalProfile ?? "") as C.ApprovalProfile | "",
    defaultExecutionMode: (e?.config.defaultExecutionMode ?? "") as C.ExecutionMode | "",
    defaultReasoningEffort: (e?.config.defaultReasoningEffort ?? "") as C.ReasoningEffort | "",
});
type ProvDraft = ReturnType<typeof makeProvDraft>;

const provSignature = (d: ProvDraft) =>
    JSON.stringify({ ...d, newCustomModel: "", extraEnvRows: envToRec(d.extraEnvRows) ?? {} });

function ProviderEnvCard(p: { d: ProvDraft; patch: (u: Partial<ProvDraft>) => void }) {
    const { t } = useI18n();
    const { d, patch } = p;
    const addEnv = (preset?: string) => {
        if (preset && d.extraEnvRows.some((r) => r.key.trim() === preset)) return;
        const id = `env-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        patch({ extraEnvRows: [...d.extraEnvRows, { id, key: preset ?? "", value: "" }] });
    };
    const setRow = (id: string, u: Partial<EnvKvRow>) =>
        patch({ extraEnvRows: d.extraEnvRows.map((r) => (r.id === id ? { ...r, ...u } : r)) });
    return (
        <div id="provider-extra-env" className="settings-card env-kv-section">
            <h4 className="settings-subhead">{t("Auth Env Keys & Custom Environment")}</h4>
            <FieldGrid
                draft={d}
                patch={patch}
                rows={[
                    fld(
                        "envKeysText",
                        t("Auth Env Keys (comma separated)"),
                        "provider-env-keys",
                        "OPENAI_API_KEY, ANTHROPIC_API_KEY",
                        { dir: "ltr" },
                    ),
                ]}
            />
            <div className="env-kv-presets">
                <span className="settings-muted">{t("extraEnv presets:")}</span>
                {EXTRA_ENV_PRESETS.map(([k, hint]) => (
                    <button
                        key={k}
                        type="button"
                        className="starter-rule-chip mono"
                        title={`Add ${k} (e.g. ${hint})`}
                        onClick={() => addEnv(k)}
                    >
                        <Ic.PlusIcon size={10} />
                        <span>{k}</span>
                    </button>
                ))}
                <Btn variant="ghost" icon={<Ic.PlusIcon size={11} />} onClick={() => addEnv()}>
                    {t("Add Variable")}
                </Btn>
            </div>
            {d.extraEnvRows.length > 0 && (
                <div className="settings-list">
                    {d.extraEnvRows.map((row) => (
                        <div key={row.id} className="env-kv-row">
                            <Input
                                size="sm"
                                dir="ltr"
                                aria-label="Environment variable name"
                                placeholder="ENV_KEY"
                                value={row.key}
                                onChange={(e) => setRow(row.id, { key: e.target.value })}
                            />
                            <Input
                                size="sm"
                                dir="ltr"
                                aria-label={`Value for ${row.key || "environment variable"}`}
                                placeholder={
                                    EXTRA_ENV_PRESETS.find(([k]) => k === row.key)?.[1] ?? "value"
                                }
                                value={row.value}
                                onChange={(e) => setRow(row.id, { value: e.target.value })}
                            />
                            <IconBtn
                                label={`Remove ${row.key || "environment variable"}`}
                                onClick={() =>
                                    patch({
                                        extraEnvRows: d.extraEnvRows.filter((r) => r.id !== row.id),
                                    })
                                }
                            >
                                <Ic.TrashIcon size={12} />
                            </IconBtn>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

function ProviderModelsCard(p: {
    d: ProvDraft;
    patch: (u: Partial<ProvDraft>) => void;
    entry?: C.DriverStatusEntry;
    creating: boolean;
    busy: boolean;
    onRefreshModels: () => void;
}) {
    const { t } = useI18n();
    const { d, patch, entry } = p;
    const addModel = () => {
        const m = d.newCustomModel.trim();
        if (m)
            patch({
                customModels: d.customModels.includes(m) ? d.customModels : [...d.customModels, m],
                newCustomModel: "",
            });
    };
    return (
        <div id="provider-models" className="settings-card">
            <div className="settings-card-row">
                <div>
                    <h4 className="settings-subhead">
                        {t("Models & Custom Models")}
                        {entry?.models
                            ? ` ${t("({count} discovered)", { count: entry.models.length })}`
                            : ""}
                    </h4>
                    <div className="settings-muted">
                        {t("Click any model to set it as this provider's Default Model.")}
                    </div>
                </div>
                {!p.creating && entry && (
                    <Btn
                        disabled={p.busy}
                        icon={
                            <Ic.RefreshIcon
                                size={11}
                                className={p.busy ? "settings-spin" : undefined}
                            />
                        }
                        onClick={p.onRefreshModels}
                    >
                        {p.busy ? t("Refreshing...") : t("Refresh Models")}
                    </Btn>
                )}
            </div>
            {!p.creating && entry?.models && entry.models.length > 0 && (
                <div className="provider-models-grid">
                    {entry.models.map((m) => (
                        <button
                            key={m.id}
                            type="button"
                            className={`provider-model-card${d.model === m.id ? " provider-model-card--selected" : ""}`}
                            onClick={() => patch({ model: m.id })}
                        >
                            <div className="provider-model-card-head">
                                <span className="provider-model-card-name">{m.label ?? m.id}</span>
                                {d.model === m.id && <Ic.CheckIcon size={12} />}
                            </div>
                            {m.label && m.label !== m.id && (
                                <span className="provider-model-card-id mono" dir="ltr">
                                    {m.id}
                                </span>
                            )}
                            <div className="provider-model-card-meta">
                                {m.contextWindow !== undefined && (
                                    <Tag mono>{Fmt.formatCompactNumber(m.contextWindow)}</Tag>
                                )}
                                {m.reasoningLevels?.length ? (
                                    <Tag variant="violet">{m.reasoningLevels.length} reasoning</Tag>
                                ) : null}
                                {m.supportsVision && <Tag variant="blue">Vision</Tag>}
                            </div>
                        </button>
                    ))}
                </div>
            )}
            <FieldRow label={t("Custom Model IDs")} htmlFor="provider-custom-model-input">
                <div className="custom-models-add-row">
                    <Input
                        id="provider-custom-model-input"
                        size="sm"
                        dir="ltr"
                        placeholder={t("Add custom model ID...")}
                        value={d.newCustomModel}
                        onChange={(e) => patch({ newCustomModel: e.target.value })}
                        onKeyDown={(e) => {
                            if (
                                e.key === "Enter" &&
                                !e.nativeEvent.isComposing &&
                                e.keyCode !== 229
                            ) {
                                e.preventDefault();
                                addModel();
                            }
                        }}
                    />
                    <Btn
                        size="sm"
                        disabled={!d.newCustomModel.trim()}
                        icon={<Ic.PlusIcon size={12} />}
                        onClick={addModel}
                    >
                        {t("Add")}
                    </Btn>
                </div>
            </FieldRow>
            {d.customModels.length > 0 && (
                <div className="custom-model-chips">
                    {d.customModels.map((mid) => (
                        <span
                            key={mid}
                            className={`custom-model-chip mono${d.model === mid ? " custom-model-chip--active" : ""}`}
                        >
                            <button
                                type="button"
                                className="custom-model-chip-select"
                                title={t("Set as Default Model")}
                                onClick={() => patch({ model: mid })}
                            >
                                {mid}
                            </button>
                            <button
                                type="button"
                                className="custom-model-chip-remove"
                                aria-label={`Remove custom model ${mid}`}
                                onClick={() =>
                                    patch({ customModels: d.customModels.filter((x) => x !== mid) })
                                }
                            >
                                <Ic.XIcon size={10} />
                            </button>
                        </span>
                    ))}
                </div>
            )}
        </div>
    );
}

function ProviderQuotaAndCaps(p: {
    entry: C.DriverStatusEntry;
    busy: boolean;
    onRefreshUsage: () => void;
}) {
    const { t } = useI18n();
    const ul = p.entry.usageLimits;
    const { cooldownSec, nowMs, refreshNow } = useQuotaCooldown(ul);
    const ulChecked = formatCheckedAgo(ul?.checkedAt, nowMs);
    return (
        <>
            <div id="provider-quota-usage" className="settings-card">
                <div className="settings-card-row">
                    <div className="settings-card-left">
                        <h4 className="settings-subhead">{t("Quota & Usage Limits")}</h4>
                        {ul && (
                            <Tag>{ul.source === "passive_stream" ? t("Passive") : t("Manual")}</Tag>
                        )}
                        {ulChecked && (
                            <span className="settings-muted tabular-nums">{ulChecked}</span>
                        )}
                    </div>
                    <Btn
                        disabled={p.busy || cooldownSec > 0}
                        icon={
                            <Ic.RefreshIcon
                                size={11}
                                className={p.busy ? "settings-spin" : undefined}
                            />
                        }
                        onClick={() => {
                            p.onRefreshUsage();
                            refreshNow();
                        }}
                    >
                        {p.busy
                            ? t("Checking...")
                            : cooldownSec > 0
                              ? t("Cooldown {cd}", { cd: formatCooldown(cooldownSec) })
                              : t("Refresh Quota")}
                    </Btn>
                </div>
                {ul?.unsupported ? (
                    <div className="settings-muted">
                        {ul.message ?? t("Unsupported on custom endpoint")}
                    </div>
                ) : ul?.windows.length ? (
                    <div className="quota-windows-list">
                        {ul.windows.map((w) => {
                            const used = Math.max(0, Math.min(100, w.usedPercent));
                            const rem = Math.max(0, Math.min(100, w.remainingPercent));
                            const tone =
                                w.remainingPercent <= 15
                                    ? "crit"
                                    : w.remainingPercent <= 35
                                      ? "warn"
                                      : "ok";
                            return (
                                <div key={w.id} className="quota-window-item">
                                    <div className="quota-window-header">
                                        <span className="quota-window-label">
                                            <span>{w.label}</span>
                                            <Tag>{w.kind}</Tag>
                                        </span>
                                        <span className="quota-window-stats">
                                            <span>
                                                {t("{rem}% remaining", { rem: Math.round(rem) })}
                                            </span>
                                            <span>
                                                {t("({used}% used)", { used: Math.round(used) })}
                                            </span>
                                            {w.resetsAt && (
                                                <span>
                                                    ·{" "}
                                                    {t("Resets {time}", {
                                                        time: Fmt.formatTimeShort(w.resetsAt),
                                                    })}
                                                </span>
                                            )}
                                        </span>
                                    </div>
                                    <div className="quota-bar-track">
                                        <div
                                            className={`quota-bar-fill quota-bar-fill--${tone}`}
                                            style={{ width: `${used}%` }}
                                        />
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                ) : (
                    <div className="settings-muted">
                        {ul?.message ??
                            p.entry.quotaSummary ??
                            t("No cached quota snapshot yet. Use Refresh Quota to check manually.")}
                    </div>
                )}
            </div>
            <div id="provider-capabilities" className="provider-caps-section">
                <h4 className="settings-subhead">{t("Capabilities")}</h4>
                <div className="cap-grid">
                    {CAPABILITIES.map(([k, label]) => (
                        <span
                            key={k}
                            className={`cap-pill${p.entry.capabilities[k] ? " cap-pill--yes" : " cap-pill--no"}`}
                        >
                            <span>{p.entry.capabilities[k] ? "✓" : "–"}</span>
                            <span>{t(label)}</span>
                        </span>
                    ))}
                </div>
            </div>
        </>
    );
}

function ProviderEditor(p: {
    client: HarnessClient;
    onSafe: (pr: Promise<unknown>) => Promise<void>;
    entry?: C.DriverStatusEntry;
    creating: boolean;
    canDelete: boolean;
    onCancelCreate: () => void;
    onDirtyChange?: (dirty: boolean) => void;
}) {
    const { t } = useI18n();
    const { entry, creating } = p;
    const [d, patch, reset] = useDraftState(() => makeProvDraft(entry));
    const [busyKind, setBusyKind] = useState<"" | "save" | "probe" | "models" | "usage">("");
    const action = useAsyncAction();

    useEffect(() => {
        if (!creating && entry) patch({ enabled: entry.config.enabled });
    }, [creating, entry?.config.enabled]);
    const isDirty = useMemo(
        () =>
            creating
                ? Boolean(
                      d.name.trim() ||
                      d.model.trim() ||
                      d.command.trim() ||
                      d.apiBaseUrl.trim() ||
                      d.customModels.length ||
                      d.extraEnvRows.some((r) => r.key.trim() || r.value),
                  )
                : Boolean(entry && provSignature(d) !== provSignature(makeProvDraft(entry))),
        [creating, entry, d],
    );
    useEffect(() => {
        p.onDirtyChange?.(isDirty);
    }, [isDirty, p.onDirtyChange]);

    const runKind = (k: typeof busyKind, fn: () => Promise<unknown>, successHint?: string) => {
        setBusyKind(k);
        return action
            .run(
                async () => {
                    await fn();
                    return true;
                },
                { successHint },
            )
            .finally(() => setBusyKind(""));
    };
    const drvOpts = useMemo<PopoverMenuOption[]>(
        () =>
            (["native", "claude", "codex", "acp"] as const).map((k) => ({
                value: k,
                label: Fmt.formatDriverLabel(k),
                icon: <Ic.ProviderGlyph driver={k} size={13} />,
            })),
        [],
    );

    const provApprovalOpts = useMemo(() => translateOpts(PROV_APPROVAL_OPTS, t), [t]);
    const provExecOpts = useMemo(() => translateOpts(PROV_EXEC_OPTS, t), [t]);
    const provReasoningOpts = useMemo(() => translateOpts(PROV_REASONING_OPTS, t), [t]);

    const submit = async (e: FormEvent) => {
        e.preventDefault();
        if (!d.name.trim()) return action.setError(t("Display name is required."));
        const id =
            d.id.trim() ||
            `drv-${d.driver}-${d.name
                .trim()
                .toLowerCase()
                .replace(/[^a-z0-9]+/gu, "-")}`;
        const args = parseCommaList(d.argsText);
        const envKeys = parseCommaList(d.envKeysText);
        const models = [...new Set(d.customModels.map((m) => m.trim()).filter(Boolean))];
        const ok = await runKind(
            "save",
            () =>
                p.client.upsertDriver({
                    ...(entry?.config ?? {}),
                    id,
                    name: d.name.trim(),
                    driver: d.driver,
                    enabled: d.enabled,
                    model: d.model.trim() || undefined,
                    models: models.length ? models : undefined,
                    accountTag: d.accountTag.trim().slice(0, 2) || undefined,
                    command: d.command.trim() || undefined,
                    args: args.length ? args : undefined,
                    apiProtocol: d.driver === "native" ? d.apiProtocol : undefined,
                    apiBaseUrl:
                        d.driver === "native" && d.apiBaseUrl.trim()
                            ? d.apiBaseUrl.trim()
                            : undefined,
                    envKeys: envKeys.length ? envKeys : undefined,
                    extraEnv: envToRec(d.extraEnvRows),
                    defaultApprovalProfile: d.defaultApprovalProfile || undefined,
                    defaultExecutionMode: d.defaultExecutionMode || undefined,
                    defaultReasoningEffort: d.defaultReasoningEffort || undefined,
                }),
            t("Provider saved"),
        );
        if (ok && creating) p.onCancelCreate();
    };

    const cliPh = d.driver === "claude" ? "claude" : d.driver === "codex" ? "codex" : "agy";
    const idRows: (FieldSpec<ProvDraft> | readonly FieldSpec<ProvDraft>[])[] = [
        [
            fld("name", t("Display Name"), "provider-name", "Claude Code CLI", { required: true }),
            menuFld("driver", t("Driver Kind"), "provider-kind", drvOpts, { disabled: !creating }),
        ],
        [
            fld("accountTag", t("Account Tag (2 chars)"), "provider-tag", "AN", {
                dir: "ltr",
                maxLength: 2,
            }),
            creating
                ? fld("id", t("Instance ID (optional)"), "provider-id", "drv-custom-1", {
                      dir: "ltr",
                  })
                : {
                      key: "inst-id",
                      render: (
                          <div className="form-field">
                              <span className="form-label">{t("Instance ID")}</span>
                              <span className="settings-muted mono" dir="ltr">
                                  {entry?.config.id}
                              </span>
                          </div>
                      ),
                  },
        ],
        swFld("enabled", t("Enable this provider for sessions")),
    ];
    const transportRows: (FieldSpec<ProvDraft> | readonly FieldSpec<ProvDraft>[])[] = [
        d.driver === "native"
            ? [
                  menuFld(
                      "apiProtocol",
                      t("API Protocol"),
                      "provider-api-protocol",
                      API_PROTOCOL_OPTS,
                  ),
                  fld(
                      "apiBaseUrl",
                      t("API Base URL (optional)"),
                      "provider-endpoint",
                      "https://api.openai.com/v1",
                      { dir: "ltr" },
                  ),
              ]
            : [
                  fld("command", t("CLI Command (optional)"), "provider-command", cliPh, {
                      dir: "ltr",
                  }),
                  fld(
                      "argsText",
                      t("CLI Args (comma or newline separated)"),
                      "provider-args",
                      "--flag, value",
                      { dir: "ltr" },
                  ),
              ],
    ];
    const defaultRows: (FieldSpec<ProvDraft> | readonly FieldSpec<ProvDraft>[])[] = [
        [
            fld(
                "model",
                t("Default Model"),
                "provider-model",
                entry?.models?.[0]?.id ?? d.customModels[0] ?? t("Enter model ID"),
                { dir: "ltr", wrapperId: "provider-default-model" },
            ),
            menuFld(
                "defaultExecutionMode",
                t("Default Execution Mode"),
                "provider-exec-mode",
                provExecOpts,
                { wrapperId: "provider-execution-mode" },
            ),
        ],
        [
            menuFld(
                "defaultApprovalProfile",
                t("Default Approval Profile"),
                "provider-approval",
                provApprovalOpts,
                { wrapperId: "provider-approval-profile" },
            ),
            menuFld(
                "defaultReasoningEffort",
                t("Default Reasoning Effort"),
                "provider-reasoning",
                provReasoningOpts,
                { wrapperId: "provider-reasoning-effort" },
            ),
        ],
    ];

    return (
        <div className="provider-detail">
            <div className="provider-detail-header">
                <div className="provider-detail-title-wrap">
                    <Ic.ProviderGlyph
                        driver={d.driver}
                        hint={`${d.name} ${d.command}`}
                        accountTag={d.accountTag}
                        size={18}
                    />
                    <div>
                        <h3 className="settings-section-title">
                            {creating
                                ? t("Add Agent Provider")
                                : (entry?.config.name ?? t("Provider"))}
                        </h3>
                        {!creating && entry && (
                            <div className="settings-section-sub" dir="ltr">
                                {Fmt.formatDriverLabel(entry.config.driver)}
                                {entry.version ? ` v${entry.version}` : ""}
                                {entry.accountLabel ? ` · ${entry.accountLabel}` : ""}
                                {entry.detail ? ` · ${entry.detail}` : ""}
                            </div>
                        )}
                    </div>
                </div>
                {!creating && entry && (
                    <div className="provider-detail-header-right">
                        {isDirty ? (
                            <Tag variant="amber">{t("Unsaved changes")}</Tag>
                        ) : action.hint ? (
                            <Tag variant="emerald">{action.hint}</Tag>
                        ) : null}
                        <Btn
                            disabled={busyKind === "probe"}
                            icon={
                                <Ic.RefreshIcon
                                    size={12}
                                    className={busyKind === "probe" ? "settings-spin" : undefined}
                                />
                            }
                            onClick={() =>
                                void runKind("probe", () =>
                                    p.onSafe(p.client.probeDrivers(entry.config.id)),
                                )
                            }
                        >
                            {busyKind === "probe" ? t("Probing...") : t("Refresh Probe")}
                        </Btn>
                        <Tag variant={entry.available ? "emerald" : "rose"}>
                            {entry.available ? t("Available") : t("Unavailable")}
                        </Tag>
                    </div>
                )}
            </div>
            {action.error && (
                <div className="form-error" role="alert">
                    {action.error}
                </div>
            )}
            <form className="settings-form" onSubmit={(e) => void submit(e)}>
                <div id="provider-identity" className="settings-card">
                    <FieldGrid draft={d} patch={patch} rows={idRows} />
                </div>
                <div id="provider-transport" className="settings-card">
                    <h4 className="settings-subhead">
                        {d.driver === "native"
                            ? t("API Protocol & Endpoint")
                            : t("CLI Command & Arguments")}
                    </h4>
                    <FieldGrid draft={d} patch={patch} rows={transportRows} />
                </div>
                <div id="provider-defaults" className="settings-card">
                    <h4 className="settings-subhead">{t("Session Defaults")}</h4>
                    <FieldGrid draft={d} patch={patch} rows={defaultRows} />
                </div>
                <ProviderEnvCard d={d} patch={patch} />
                <ProviderModelsCard
                    d={d}
                    patch={patch}
                    entry={entry}
                    creating={creating}
                    busy={busyKind === "models"}
                    onRefreshModels={() =>
                        entry &&
                        void runKind("models", () =>
                            p.onSafe(p.client.refreshDriverModels(entry.config.id)),
                        )
                    }
                />
                <div className="settings-form-actions">
                    {creating ? (
                        <Btn variant="ghost" size="sm" onClick={p.onCancelCreate}>
                            {t("Cancel")}
                        </Btn>
                    ) : p.canDelete && entry ? (
                        <ConfirmButton
                            label={t("Remove")}
                            confirmLabel={t("Confirm Remove")}
                            variant="danger"
                            size="sm"
                            disabled={busyKind === "save"}
                            icon={<Ic.TrashIcon size={12} />}
                            onConfirm={() =>
                                runKind("save", () =>
                                    p.onSafe(p.client.deleteDriver(entry.config.id)),
                                )
                            }
                        />
                    ) : (
                        <span />
                    )}
                    <div className="settings-card-actions">
                        {!creating && isDirty && (
                            <Btn
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                    reset(makeProvDraft(entry));
                                    action.clear();
                                }}
                            >
                                {t("Reset")}
                            </Btn>
                        )}
                        <Btn
                            variant="primary"
                            size="sm"
                            type="submit"
                            disabled={busyKind === "save"}
                        >
                            {busyKind === "save"
                                ? t("Saving...")
                                : creating
                                  ? t("Add Provider")
                                  : t("Save Changes")}
                        </Btn>
                    </div>
                </div>
            </form>
            {!creating && entry && (
                <ProviderQuotaAndCaps
                    entry={entry}
                    busy={busyKind === "usage"}
                    onRefreshUsage={() =>
                        void runKind("usage", () =>
                            p.onSafe(p.client.refreshDriverUsage(entry.config.id)),
                        )
                    }
                />
            )}
        </div>
    );
}

function ProvidersPanel(p: {
    client: HarnessClient;
    onSafe: (pr: Promise<unknown>) => Promise<void>;
    drivers: readonly C.DriverStatusEntry[];
    selDrv?: C.DriverStatusEntry;
    creatingProv: boolean;
    probingAll: boolean;
    checkedAgo?: string;
    provListErr?: string;
    pendingAction?: () => void;
    onRefreshAll: () => void;
    onAdd: () => void;
    onSelectDriver: (id: string) => void;
    onToggleDriver: (entry: C.DriverStatusEntry) => void;
    onCancelCreate: () => void;
    onDirtyChange: (dirty: boolean) => void;
    onDismissPending: () => void;
    onConfirmPending: () => void;
}) {
    const { t } = useI18n();
    const { drivers, selDrv, creatingProv } = p;
    return (
        <div className="settings-stack">
            <div className="providers-top-bar">
                <div className="providers-top-meta">
                    <span className="settings-subhead">
                        {t("Agent Providers ({count})", { count: drivers.length })}
                    </span>
                    {p.probingAll ? (
                        <span aria-live="polite">{t("Checking...")}</span>
                    ) : p.checkedAgo ? (
                        <span className="tabular-nums">{p.checkedAgo}</span>
                    ) : null}
                </div>
                <div className="providers-top-actions">
                    <Btn
                        disabled={p.probingAll}
                        icon={
                            <Ic.RefreshIcon
                                size={12}
                                className={p.probingAll ? "settings-spin" : undefined}
                            />
                        }
                        onClick={p.onRefreshAll}
                    >
                        {p.probingAll ? t("Refreshing...") : t("Refresh all")}
                    </Btn>
                    <Btn icon={<Ic.PlusIcon size={12} />} onClick={p.onAdd}>
                        {t("Add")}
                    </Btn>
                </div>
            </div>
            {p.provListErr && (
                <div className="form-error" role="alert">
                    {p.provListErr}
                </div>
            )}
            {p.pendingAction && (
                <div className="provider-dirty-banner" role="alert">
                    <span>{t("You have unsaved provider changes. Discard them and switch?")}</span>
                    <div className="provider-dirty-banner-actions">
                        <Btn variant="ghost" onClick={p.onDismissPending}>
                            {t("Stay")}
                        </Btn>
                        <Btn variant="danger" onClick={p.onConfirmPending}>
                            {t("Discard & Switch")}
                        </Btn>
                    </div>
                </div>
            )}
            <div className="providers-master-detail">
                <div className="providers-list-pane">
                    <div className="providers-list">
                        {drivers.map((entry) => {
                            const active = !creatingProv && entry.config.id === selDrv?.config.id;
                            const dot = !entry.config.enabled
                                ? "idle"
                                : !entry.available || entry.status === "error"
                                  ? "failed"
                                  : entry.status === "warning"
                                    ? "waiting"
                                    : "completed";
                            return (
                                <div
                                    key={entry.config.id}
                                    className={`provider-list-item${active ? " provider-list-item--active" : ""}`}
                                >
                                    <button
                                        type="button"
                                        className="provider-list-select"
                                        onClick={() => p.onSelectDriver(entry.config.id)}
                                    >
                                        <Ic.ProviderGlyph
                                            driver={entry.config.driver}
                                            hint={`${entry.config.name} ${entry.config.command ?? ""}`}
                                            accountTag={entry.config.accountTag}
                                            size={15}
                                        />
                                        <div className="provider-list-text">
                                            <span className="provider-list-name-row">
                                                <Dot status={dot} />
                                                <span className="provider-list-name">
                                                    {entry.config.name}
                                                </span>
                                            </span>
                                            <span className="provider-list-meta">
                                                {Fmt.formatDriverLabel(entry.config.driver)}
                                                {entry.version ? ` v${entry.version}` : ""}
                                                {entry.config.model
                                                    ? ` · ${entry.config.model}`
                                                    : ""}
                                            </span>
                                        </div>
                                    </button>
                                    <Switch
                                        checked={entry.config.enabled}
                                        ariaLabel={`Toggle ${entry.config.name}`}
                                        onChange={() => p.onToggleDriver(entry)}
                                    />
                                </div>
                            );
                        })}
                    </div>
                </div>
                <div className="providers-detail-pane">
                    {creatingProv ? (
                        <ProviderEditor
                            key="__create__"
                            client={p.client}
                            onSafe={p.onSafe}
                            creating
                            canDelete={false}
                            onCancelCreate={p.onCancelCreate}
                            onDirtyChange={p.onDirtyChange}
                        />
                    ) : selDrv ? (
                        <ProviderEditor
                            key={selDrv.config.id}
                            client={p.client}
                            onSafe={p.onSafe}
                            entry={selDrv}
                            creating={false}
                            canDelete={drivers.length > 1}
                            onCancelCreate={p.onCancelCreate}
                            onDirtyChange={p.onDirtyChange}
                        />
                    ) : (
                        <div className="empty-panel-state">
                            <span>{t("No providers configured yet.")}</span>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

function GeneralSettingsPanel(p: {
    gs: C.GlobalSettings;
    drivers: readonly C.DriverStatusEntry[];
    hasMod: boolean;
    busy: boolean;
    error?: string;
    theme: ThemeMode;
    onPatch: (patch: C.GlobalSettingsPatch) => void;
    onReset: () => void;
    onChangeTheme: (t: ThemeMode) => void;
}) {
    const { locale, t, setLocale } = useI18n();
    const { gs, drivers, busy } = p;
    const driverOpts = useMemo(
        () => buildDriverMenuOptions(drivers, { autoLabel: "Auto (default driver)" }),
        [drivers, t],
    );
    return (
        <div className="settings-stack" data-testid="global-general-panel">
            <div className="settings-general-header">
                <div>
                    <h3 className="settings-section-title">{t("General & Defaults")}</h3>
                    <div className="settings-section-sub">
                        {t(
                            "Workspace-wide defaults for permissions, DevShell tool exposure, composer behavior, and alerts.",
                        )}
                    </div>
                </div>
                <Btn
                    variant="ghost"
                    disabled={!p.hasMod || busy}
                    icon={<Ic.RotateCcwIcon size={12} />}
                    onClick={p.onReset}
                >
                    {t("Restore defaults")}
                </Btn>
            </div>
            {p.error && (
                <div className="form-error" role="alert">
                    {p.error}
                </div>
            )}
            <SecGroup id="global-language" title={t("Language")}>
                <div className="settings-card settings-rows-card">
                    <div className="settings-row">
                        <div className="settings-row-copy">
                            <div className="settings-row-label">{t("Interface language")}</div>
                            <div className="settings-row-desc">
                                {t("Switch WebUI display language immediately without reloading.")}
                            </div>
                        </div>
                        <div className="settings-row-control">
                            <div
                                className="settings-segmented"
                                role="group"
                                aria-label={t("Language")}
                                data-testid="settings-language-selector"
                            >
                                {(
                                    [
                                        ["zh-CN", "中文"],
                                        ["en", "English"],
                                    ] as readonly [Locale, string][]
                                ).map(([val, label]) => (
                                    <button
                                        key={val}
                                        type="button"
                                        aria-pressed={locale === val}
                                        className={`settings-segmented-btn${locale === val ? " settings-segmented-btn--active" : ""}`}
                                        onClick={() => setLocale(val)}
                                    >
                                        <span>{label}</span>
                                    </button>
                                ))}
                            </div>
                        </div>
                    </div>
                </div>
            </SecGroup>
            {GENERAL_SECTIONS.map((sec) => (
                <SecGroup key={sec.id} id={sec.id} title={t(sec.title)}>
                    <div className="settings-card settings-rows-card">
                        {sec.rows.map((row) => (
                            <div key={row.key} id={row.id} className="settings-row">
                                <div className="settings-row-copy">
                                    <div className="settings-row-label">{t(row.label)}</div>
                                    <div className="settings-row-desc">
                                        {row.key === "defaultApprovalProfile" &&
                                        gs.defaultApprovalProfile === "full-auto" ? (
                                            <span className="settings-row-warning">
                                                {t(
                                                    "Full Access grants unattended file and command execution without approval prompts.",
                                                )}
                                            </span>
                                        ) : (
                                            t(row.desc)
                                        )}
                                    </div>
                                </div>
                                <div
                                    className={`settings-row-control${row.kind === "menu" || row.kind === "driver" || row.kind === "text" ? " settings-row-control--menu" : ""}`}
                                >
                                    {row.kind === "switch" ? (
                                        <Switch
                                            checked={Boolean(gs[row.key])}
                                            disabled={busy}
                                            ariaLabel={t(row.label)}
                                            onChange={(v) =>
                                                p.onPatch({ [row.key]: v } as C.GlobalSettingsPatch)
                                            }
                                        />
                                    ) : row.kind === "text" ? (
                                        <Input
                                            size="sm"
                                            aria-label={t(row.label)}
                                            placeholder={
                                                row.placeholder ? t(row.placeholder) : undefined
                                            }
                                            disabled={busy}
                                            defaultValue={String(gs[row.key] ?? "")}
                                            key={`${row.key}:${String(gs[row.key] ?? "")}`}
                                            onBlur={(e) => {
                                                const v = e.target.value.trim();
                                                if (v !== String(gs[row.key] ?? ""))
                                                    p.onPatch({
                                                        [row.key]: v || undefined,
                                                    } as C.GlobalSettingsPatch);
                                            }}
                                        />
                                    ) : row.kind === "driver" || row.kind === "menu" ? (
                                        <PopoverMenu
                                            ariaLabel={t(row.label)}
                                            size="sm"
                                            disabled={busy}
                                            value={String(gs[row.key] ?? "")}
                                            options={
                                                row.kind === "driver"
                                                    ? driverOpts
                                                    : translateOpts(row.menu ?? [], t)
                                            }
                                            onChange={(v) =>
                                                p.onPatch({
                                                    [row.key]:
                                                        row.kind === "driver" ? v || undefined : v,
                                                } as C.GlobalSettingsPatch)
                                            }
                                        />
                                    ) : (
                                        <div
                                            className="settings-segmented"
                                            role="group"
                                            aria-label={t(row.label)}
                                        >
                                            {(row.segs ?? []).map(([val, label, tag, hint]) => {
                                                const active = gs[row.key] === val;
                                                const danger = tag === "danger";
                                                return (
                                                    <button
                                                        key={String(val)}
                                                        type="button"
                                                        aria-pressed={active}
                                                        disabled={busy}
                                                        title={
                                                            danger
                                                                ? "Unattended full access without approval prompts"
                                                                : undefined
                                                        }
                                                        className={`settings-segmented-btn${row.tabular ? " tabular-nums" : ""}${active ? " settings-segmented-btn--active" : ""}${danger ? " settings-segmented-btn--danger" : ""}`}
                                                        onClick={() =>
                                                            p.onPatch({
                                                                [row.key]: val,
                                                            } as C.GlobalSettingsPatch)
                                                        }
                                                    >
                                                        {danger && <Ic.ShieldAlertIcon size={12} />}
                                                        <span>{t(label)}</span>
                                                        {tag === "hint" && hint && (
                                                            <span className="settings-segmented-hint">
                                                                {t(hint)}
                                                            </span>
                                                        )}
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>
                            </div>
                        ))}
                    </div>
                </SecGroup>
            ))}
            <SecGroup id="global-appearance" title={t("Appearance")}>
                <div className="theme-choice-grid">
                    {(
                        [
                            ["dark", "Dark", "Machined obsidian surfaces"],
                            ["light", "Light", "Studio paper elevation"],
                        ] as const
                    ).map(([mode, title, desc]) => (
                        <button
                            key={mode}
                            type="button"
                            className={`theme-choice-card${p.theme === mode ? " theme-choice-card--active" : ""}`}
                            onClick={() => p.onChangeTheme(mode)}
                        >
                            <div
                                className={`theme-preview theme-preview--${mode}`}
                                aria-hidden="true"
                            >
                                <div className="theme-preview-rail" />
                                <div className="theme-preview-main">
                                    <span className="theme-preview-bar" />
                                    <span className="theme-preview-card" />
                                </div>
                            </div>
                            <div className="theme-choice-copy">
                                <div className="theme-choice-name">{t(title)}</div>
                                <div className="theme-choice-desc">{t(desc)}</div>
                            </div>
                        </button>
                    ))}
                </div>
            </SecGroup>
            <SecGroup id="global-shortcuts" title={t("Keyboard Shortcuts")}>
                <div className="shortcuts-table">
                    {SHORTCUTS.map(([keys, desc]) => (
                        <div key={keys} className="shortcut-row">
                            <span className="shortcut-desc">{t(desc)}</span>
                            <kbd className="kbd">{keys}</kbd>
                        </div>
                    ))}
                </div>
            </SecGroup>
        </div>
    );
}

const PROMPT_SECTION_DEFS: ReadonlyArray<readonly [keyof C.PromptSectionToggles, string, string]> =
    [
        ["globalPrompt", "Global Instructions", "Include shared workspace-wide instructions"],
        ["projectInstructions", "Project Instructions", "Include project-level markdown rules"],
        [
            "workspaceFiles",
            "Workspace Files (AGENTS.md / CLAUDE.md)",
            "Auto-discovered repository instruction files",
        ],
        ["devshellContext", "DevShell Context", "Workspace topology, remotes, and MCP tool hints"],
        ["memory", "Relevant Memory", "Injected project and global memory entries"],
        ["skills", "Workspace Skills", "Discovered repository skills index"],
    ];

const PROMPT_SOURCE_TAGS: Readonly<Record<C.PromptPreviewPart["source"], string>> = {
    base: "[Base]",
    global: "[Global]",
    agent: "[Agent]",
    project: "[Project]",
    workspace: "[Workspace]",
    devshell: "[DevShell]",
    memory: "[Memory]",
    skills: "[Skills]",
    bot: "[Bot]",
};

function makeAgentPromptDraft(cfg?: C.DriverInstanceConfig) {
    return {
        basePrompt: cfg?.promptConfig?.basePrompt ?? "",
        appendix: cfg?.promptConfig?.appendix ?? "",
        sections: { ...(cfg?.promptConfig?.sections ?? {}) } as Record<
            keyof C.PromptSectionToggles,
            boolean | undefined
        >,
    };
}

function PromptsPanel(p: {
    client: HarnessClient;
    gs: C.GlobalSettings;
    drivers: readonly C.DriverStatusEntry[];
    projects: readonly C.ProjectRecord[];
    activeThread?: C.ThreadRecord;
}) {
    const { t } = useI18n();
    const { client, gs, drivers, projects, activeThread } = p;
    const [globalDraft, setGlobalDraft] = useState(gs.globalPrompt ?? "");
    const [globalDirty, setGlobalDirty] = useState(false);
    const globalAction = useAsyncAction();

    const [selDriverId, setSelDriverId] = useState<string>(drivers[0]?.config.id ?? "");
    const selDriver = useMemo(
        () => drivers.find((d) => d.config.id === selDriverId) ?? drivers[0],
        [drivers, selDriverId],
    );
    const [agentDraft, setAgentDraft] = useState(() => makeAgentPromptDraft(selDriver?.config));
    const [agentDirty, setAgentDirty] = useState(false);
    const agentAction = useAsyncAction();

    const [previewProjectId, setPreviewProjectId] = useState<string>(
        () => activeThread?.projectId ?? projects[0]?.id ?? "",
    );
    const [previewRaw, setPreviewRaw] = useState(false);
    const [previewNonce, setPreviewNonce] = useState(0);
    const [preview, setPreview] = useState<C.PromptPreviewResponse | undefined>();
    const [previewBusy, setPreviewBusy] = useState(false);
    const [previewErr, setPreviewErr] = useState<string | undefined>();

    useEffect(() => {
        if (!globalDirty) setGlobalDraft(gs.globalPrompt ?? "");
    }, [gs.globalPrompt, globalDirty]);

    useEffect(() => {
        if (selDriver && selDriver.config.id !== selDriverId) setSelDriverId(selDriver.config.id);
    }, [selDriver, selDriverId]);

    const prevDriverRef = useRef<string | undefined>(selDriver?.config.id);
    useEffect(() => {
        if (!selDriver) return;
        const switched = prevDriverRef.current !== selDriver.config.id;
        prevDriverRef.current = selDriver.config.id;
        if (switched || !agentDirty) {
            setAgentDraft(makeAgentPromptDraft(selDriver.config));
            setAgentDirty(false);
            if (switched) agentAction.clear();
        }
    }, [selDriver?.config.id, selDriver?.config.promptConfig, agentDirty]);

    useEffect(() => {
        if (previewProjectId && !projects.some((pr) => pr.id === previewProjectId)) {
            setPreviewProjectId(projects[0]?.id ?? "");
        }
    }, [projects, previewProjectId]);

    useEffect(() => {
        if (!selDriver) {
            setPreview(undefined);
            return;
        }
        let cancelled = false;
        setPreviewBusy(true);
        setPreviewErr(undefined);
        void client
            .getPromptPreview(selDriver.config.id, previewProjectId || undefined)
            .then((res) => {
                if (cancelled) return;
                if (res && Array.isArray(res.parts)) setPreview(res);
                else setPreview(undefined);
            })
            .catch((err: unknown) => {
                if (!cancelled) {
                    setPreview(undefined);
                    setPreviewErr(err instanceof Error ? err.message : String(err));
                }
            })
            .finally(() => {
                if (!cancelled) setPreviewBusy(false);
            });
        return () => {
            cancelled = true;
        };
    }, [
        client,
        selDriver?.config.id,
        selDriver?.config.promptConfig,
        gs.globalPrompt,
        previewProjectId,
        previewNonce,
    ]);

    const projectOpts = useMemo<PopoverMenuOption[]>(
        () => [
            { value: "", label: t("Global only (no project)") },
            ...projects.map((pr) => ({
                value: pr.id,
                label: pr.name,
                description: `${pr.target.instance}:${pr.target.path}`,
            })),
        ],
        [projects, t],
    );

    const saveGlobalPrompt = (e: FormEvent) => {
        e.preventDefault();
        const trimmed = globalDraft.trim();
        void globalAction
            .run(() => client.updateGlobalSettings({ globalPrompt: trimmed }), {
                successHint: t("Global instructions saved"),
            })
            .then((ok) => {
                if (ok !== undefined) {
                    setGlobalDraft(trimmed);
                    setGlobalDirty(false);
                    setPreviewNonce((n) => n + 1);
                }
            });
    };

    const saveAgentPrompt = (e: FormEvent) => {
        e.preventDefault();
        if (!selDriver) return;
        const isNative = selDriver.config.driver === "native";
        const sections: Record<string, boolean> = {};
        for (const [key] of PROMPT_SECTION_DEFS) {
            if (agentDraft.sections[key] === false) sections[key] = false;
        }
        const basePrompt = isNative ? agentDraft.basePrompt.trim() : "";
        const appendix = agentDraft.appendix.trim();
        const hasConfig = Boolean(basePrompt || appendix || Object.keys(sections).length > 0);
        const promptConfig: C.DriverPromptConfig | undefined = hasConfig
            ? {
                  ...(basePrompt ? { basePrompt } : {}),
                  ...(appendix ? { appendix } : {}),
                  ...(Object.keys(sections).length > 0 ? { sections } : {}),
              }
            : undefined;
        const { promptConfig: _prev, ...restConfig } = selDriver.config;
        const nextConfig: C.DriverInstanceConfig = promptConfig
            ? { ...restConfig, promptConfig }
            : restConfig;
        void agentAction
            .run(() => client.upsertDriver(nextConfig), {
                successHint: t("Agent prompt saved"),
            })
            .then((ok) => {
                if (ok !== undefined) {
                    setAgentDirty(false);
                    setPreviewNonce((n) => n + 1);
                }
            });
    };

    const isNative = selDriver?.config.driver === "native";

    return (
        <div className="settings-stack" data-testid="prompts-panel">
            <div>
                <h3 className="settings-section-title">{t("Prompts & Instructions")}</h3>
                <div className="settings-section-sub">
                    {t(
                        "Compose layered instructions across global defaults, per-agent overrides, and project workspaces.",
                    )}
                </div>
            </div>

            <SecGroup id="prompts-global-base" title={t("Global Instructions")}>
                <form className="settings-card settings-form" onSubmit={saveGlobalPrompt}>
                    <div className="settings-card-row">
                        <span className="settings-muted">
                            {t(
                                "Shared across all agents and projects. Avoid duplicating repository-specific rules here.",
                            )}
                        </span>
                        {globalAction.hint && <Tag variant="emerald">{globalAction.hint}</Tag>}
                    </div>
                    {globalAction.error && (
                        <div className="form-error" role="alert">
                            {globalAction.error}
                        </div>
                    )}
                    <FieldRow label={t("Global Base Prompt")} htmlFor="prompts-global-textarea">
                        <Textarea
                            id="prompts-global-textarea"
                            rows={4}
                            placeholder={t(
                                "e.g. Always be concise, prefer explicit types, and run tests after edits...",
                            )}
                            value={globalDraft}
                            onChange={(e) => {
                                setGlobalDraft(e.target.value);
                                setGlobalDirty(true);
                                globalAction.setHint(undefined);
                            }}
                        />
                    </FieldRow>
                    <div className="settings-form-actions">
                        <span className="settings-muted mono tabular-nums">
                            {t("{chars} chars · ~{tokens} tokens", {
                                chars: globalDraft.length,
                                tokens: Math.ceil(globalDraft.length / 4),
                            })}
                        </span>
                        <div className="settings-card-actions">
                            {globalDirty && (
                                <Btn
                                    size="sm"
                                    disabled={globalAction.busy}
                                    onClick={() => {
                                        setGlobalDraft(gs.globalPrompt ?? "");
                                        setGlobalDirty(false);
                                    }}
                                >
                                    {t("Reset")}
                                </Btn>
                            )}
                            <Btn
                                variant="primary"
                                size="sm"
                                type="submit"
                                disabled={globalAction.busy}
                            >
                                {globalAction.busy ? t("Saving...") : t("Save Global Instructions")}
                            </Btn>
                        </div>
                    </div>
                </form>
            </SecGroup>

            <SecGroup id="prompts-per-agent" title={t("Per-Agent Prompt Parts")}>
                {!drivers.length ? (
                    <div className="settings-card settings-muted">
                        {t("No providers configured yet.")}
                    </div>
                ) : (
                    <form className="settings-card settings-form" onSubmit={saveAgentPrompt}>
                        <div className="settings-card-row">
                            <div
                                className="prompt-driver-pills"
                                role="tablist"
                                aria-label={t("Select Agent Provider")}
                            >
                                {drivers.map((entry) => {
                                    const active = entry.config.id === selDriver?.config.id;
                                    return (
                                        <button
                                            key={entry.config.id}
                                            type="button"
                                            role="tab"
                                            aria-selected={active}
                                            className={`prompt-driver-pill${active ? " prompt-driver-pill--active" : ""}`}
                                            onClick={() => setSelDriverId(entry.config.id)}
                                        >
                                            <Ic.ProviderGlyph
                                                driver={entry.config.driver}
                                                hint={`${entry.config.name} ${entry.config.command ?? ""}`}
                                                accountTag={entry.config.accountTag}
                                                size={13}
                                            />
                                            <span>{entry.config.name}</span>
                                        </button>
                                    );
                                })}
                            </div>
                            <div className="settings-card-actions">
                                {agentAction.hint && (
                                    <Tag variant="emerald">{agentAction.hint}</Tag>
                                )}
                                {selDriver && (
                                    <Tag variant={isNative ? "blue" : "violet"}>
                                        {isNative
                                            ? t("Full system prompt")
                                            : t("Appended to host prompt")}
                                    </Tag>
                                )}
                            </div>
                        </div>

                        {agentAction.error && (
                            <div className="form-error" role="alert">
                                {agentAction.error}
                            </div>
                        )}

                        {isNative && (
                            <FieldRow
                                label={t("Base System Prompt (optional override)")}
                                htmlFor="prompts-agent-base"
                            >
                                <Textarea
                                    id="prompts-agent-base"
                                    rows={4}
                                    placeholder={t(
                                        "Leave empty to use built-in default working guidelines...",
                                    )}
                                    value={agentDraft.basePrompt}
                                    onChange={(e) => {
                                        setAgentDraft((d) => ({
                                            ...d,
                                            basePrompt: e.target.value,
                                        }));
                                        setAgentDirty(true);
                                        agentAction.setHint(undefined);
                                    }}
                                />
                                {agentDraft.basePrompt.trim() && (
                                    <div className="settings-card-actions">
                                        <Btn
                                            size="sm"
                                            variant="ghost"
                                            icon={<Ic.RotateCcwIcon size={12} />}
                                            onClick={() => {
                                                setAgentDraft((d) => ({ ...d, basePrompt: "" }));
                                                setAgentDirty(true);
                                                agentAction.setHint(undefined);
                                            }}
                                        >
                                            {t("Reset to default")}
                                        </Btn>
                                    </div>
                                )}
                            </FieldRow>
                        )}

                        <FieldRow label={t("Agent Appendix")} htmlFor="prompts-agent-appendix">
                            <Textarea
                                id="prompts-agent-appendix"
                                rows={3}
                                placeholder={t(
                                    "Engine-specific instructions (no need to repeat Global Instructions)...",
                                )}
                                value={agentDraft.appendix}
                                onChange={(e) => {
                                    setAgentDraft((d) => ({ ...d, appendix: e.target.value }));
                                    setAgentDirty(true);
                                    agentAction.setHint(undefined);
                                }}
                            />
                        </FieldRow>

                        <div className="settings-group">
                            <span className="settings-subhead">{t("Context Module Toggles")}</span>
                            <div className="prompt-section-toggles">
                                {PROMPT_SECTION_DEFS.map(([key, label, desc]) => (
                                    <div key={key} className="prompt-section-toggle-item">
                                        <Switch
                                            checked={agentDraft.sections[key] !== false}
                                            label={t(label)}
                                            description={t(desc)}
                                            ariaLabel={t(label)}
                                            onChange={(checked) => {
                                                setAgentDraft((d) => ({
                                                    ...d,
                                                    sections: { ...d.sections, [key]: checked },
                                                }));
                                                setAgentDirty(true);
                                                agentAction.setHint(undefined);
                                            }}
                                        />
                                    </div>
                                ))}
                            </div>
                        </div>

                        <div className="settings-form-actions">
                            <span className="settings-muted">
                                {isNative
                                    ? t(
                                          "Native agent controls the complete system prompt sent to the model.",
                                      )
                                    : t(
                                          "CLI / ACP agents append these layers to the host CLI's built-in prompt.",
                                      )}
                            </span>
                            <div className="settings-card-actions">
                                {agentDirty && selDriver && (
                                    <Btn
                                        size="sm"
                                        disabled={agentAction.busy}
                                        onClick={() => {
                                            setAgentDraft(makeAgentPromptDraft(selDriver.config));
                                            setAgentDirty(false);
                                        }}
                                    >
                                        {t("Reset")}
                                    </Btn>
                                )}
                                <Btn
                                    variant="primary"
                                    size="sm"
                                    type="submit"
                                    disabled={agentAction.busy || !selDriver}
                                >
                                    {agentAction.busy ? t("Saving...") : t("Save Agent Prompt")}
                                </Btn>
                            </div>
                        </div>
                    </form>
                )}
            </SecGroup>

            <SecGroup id="prompts-preview" title={t("Composed Prompt Preview")}>
                <div className="settings-card settings-stack" data-testid="prompt-preview-card">
                    <div className="prompt-preview-header">
                        <div className="settings-card-left">
                            <PopoverMenu
                                ariaLabel={t("Preview project context")}
                                size="sm"
                                value={previewProjectId}
                                options={projectOpts}
                                onChange={setPreviewProjectId}
                            />
                            {preview && (
                                <span
                                    className="settings-muted mono tabular-nums"
                                    data-testid="prompt-preview-totals"
                                >
                                    {t("{chars} chars · ~{tokens} tokens", {
                                        chars: preview.totalChars,
                                        tokens: preview.totalEstimatedTokens,
                                    })}
                                </span>
                            )}
                        </div>
                        <div className="settings-card-actions">
                            <Btn
                                size="sm"
                                variant={previewRaw ? "primary" : "ghost"}
                                onClick={() => setPreviewRaw((v) => !v)}
                            >
                                {previewRaw ? t("Parts View") : t("Raw Combined")}
                            </Btn>
                            <Btn
                                size="sm"
                                disabled={previewBusy}
                                icon={
                                    <Ic.RefreshIcon
                                        size={12}
                                        className={previewBusy ? "settings-spin" : undefined}
                                    />
                                }
                                onClick={() => setPreviewNonce((n) => n + 1)}
                            >
                                {t("Refresh")}
                            </Btn>
                        </div>
                    </div>

                    {previewErr ? (
                        <div className="form-error" role="alert">
                            {previewErr}
                        </div>
                    ) : previewBusy && !preview ? (
                        <div className="settings-muted">
                            {t("Loading composed prompt preview...")}
                        </div>
                    ) : !preview ? (
                        <div className="settings-muted">
                            {t("Prompt preview is unavailable for this driver.")}
                        </div>
                    ) : previewRaw ? (
                        <pre className="prompt-preview-raw mono" data-testid="prompt-preview-raw">
                            {preview.combined || t("(empty)")}
                        </pre>
                    ) : preview.parts.length === 0 ? (
                        <div className="settings-muted">
                            {t("No active prompt layers for this configuration.")}
                        </div>
                    ) : (
                        <div className="prompt-preview-list" data-testid="prompt-preview-parts">
                            {preview.parts.map((part) => (
                                <div
                                    key={part.id}
                                    className={`prompt-preview-part${part.enabled ? "" : " prompt-preview-part--disabled"}`}
                                    data-testid={`prompt-preview-part-${part.id}`}
                                >
                                    <div className="prompt-preview-part-head">
                                        <div className="settings-card-left">
                                            <Tag variant={part.enabled ? "blue" : "neutral"} mono>
                                                {PROMPT_SOURCE_TAGS[part.source] ??
                                                    `[${part.source}]`}
                                            </Tag>
                                            <span className="settings-card-name">
                                                {t(part.label)}
                                            </span>
                                            {!part.enabled && (
                                                <Tag variant="amber">{t("Disabled")}</Tag>
                                            )}
                                        </div>
                                        <span className="settings-muted mono tabular-nums">
                                            {t("~{tokens} tokens", {
                                                tokens: part.estimatedTokens,
                                            })}
                                        </span>
                                    </div>
                                    <pre className="prompt-preview-code mono">
                                        {part.content.length > 600
                                            ? `${part.content.slice(0, 600)}…`
                                            : part.content}
                                    </pre>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            </SecGroup>
        </div>
    );
}

function ProjectsOverviewPanel(p: {
    projects: readonly C.ProjectRecord[];
    onSelect: (id: string) => void;
}) {
    const { t } = useI18n();
    if (!p.projects.length)
        return (
            <div className="empty-panel-state">
                <Ic.FolderIcon size={18} />
                <span>{t("No projects registered yet.")}</span>
            </div>
        );
    return (
        <div className="settings-stack">
            <div>
                <h3 className="settings-section-title">
                    {t("Registered Projects ({count})", { count: p.projects.length })}
                </h3>
                <div className="settings-section-sub">
                    {t(
                        "Select a project to configure its runtime defaults, instructions, permissions, and scripts.",
                    )}
                </div>
            </div>
            <div className="projects-overview-grid">
                {p.projects.map((pr) => (
                    <button
                        key={pr.id}
                        type="button"
                        className="project-overview-card"
                        onClick={() => p.onSelect(pr.id)}
                    >
                        <div className="project-overview-card-head">
                            <Monogram name={pr.name} />
                            <div className="provider-list-text">
                                <span className="provider-list-name">{pr.name}</span>
                                <span className="provider-list-meta mono" dir="ltr">
                                    {pr.target.instance}:{pr.target.path}
                                </span>
                            </div>
                        </div>
                        <div className="project-overview-card-meta">
                            {pr.defaultModel && <Tag mono>{pr.defaultModel}</Tag>}
                            {pr.gitWorktreeDefault && <Tag variant="blue">{t("Worktree")}</Tag>}
                            {(pr.approvalRules?.length ?? 0) > 0 && (
                                <Tag variant="violet">
                                    {t("{count} rules", { count: pr.approvalRules!.length })}
                                </Tag>
                            )}
                            {(pr.attachedEnvironments?.length ?? 0) > 0 && (
                                <Tag variant="amber">
                                    +{pr.attachedEnvironments!.length} env
                                    {pr.attachedEnvironments!.length > 1 ? "s" : ""}
                                </Tag>
                            )}
                        </div>
                    </button>
                ))}
            </div>
        </div>
    );
}

function AutomationPanel(p: {
    channels: HarnessClientState["channels"];
    onOpenBotsView?: () => void;
}) {
    const { t } = useI18n();
    return (
        <div className="settings-stack">
            {p.onOpenBotsView && (
                <div className="settings-bots-banner" data-testid="settings-bots-banner">
                    <div className="settings-bots-banner-copy">
                        <div className="settings-bots-banner-title">
                            <Ic.BotIcon size={14} />
                            <span>{t("Messaging Bots & Webhooks")}</span>
                        </div>
                        <div className="settings-bots-banner-desc">
                            {t(
                                "Configure Bot Sessions, triggers, Telegram, Feishu, Discord, and webhook channels in the dedicated Bots view.",
                            )}
                        </div>
                    </div>
                    <Btn variant="primary" onClick={p.onOpenBotsView}>
                        {t("Manage Bots →")}
                    </Btn>
                </div>
            )}
            <section id="global-bot-channels" className="settings-group">
                <div className="settings-card-row">
                    <div>
                        <h3 className="settings-section-title">{t("Bot Channels")}</h3>
                        <div className="settings-section-sub">
                            {t("Connected IM adapters and outbound webhook channels ({count}).", {
                                count: p.channels.length,
                            })}
                        </div>
                    </div>
                    {p.onOpenBotsView && (
                        <Btn icon={<Ic.BotIcon size={12} />} onClick={p.onOpenBotsView}>
                            {t("Open Bots Manager")} <Ic.ArrowUpRightIcon size={12} />
                        </Btn>
                    )}
                </div>
                {!p.channels.length ? (
                    <div className="settings-card settings-muted">
                        {t("No IM or webhook channels configured.")}
                    </div>
                ) : (
                    <div className="settings-list">
                        {p.channels.map((ch) => (
                            <div key={ch.id} className="settings-card">
                                <div className="settings-card-row">
                                    <div className="settings-card-left">
                                        <Dot status={ch.connected ? "completed" : "idle"} />
                                        <span className="settings-card-name">{ch.name}</span>
                                        <Tag mono>{ch.kind}</Tag>
                                    </div>
                                    <Tag variant={ch.connected ? "emerald" : "neutral"}>
                                        {ch.connected ? t("Connected") : t("Idle")}
                                    </Tag>
                                </div>
                                {ch.detail && <div className="settings-muted">{ch.detail}</div>}
                            </div>
                        ))}
                    </div>
                )}
            </section>
        </div>
    );
}

function EnvironmentsPanel(p: {
    state: HarnessClientState;
    onProbe: () => void;
    onResync: () => void;
}) {
    const { t } = useI18n();
    const { connectionState, connectionError, eventLogId, shellSeq, controlConnected, instances } =
        p.state;
    const connDot =
        connectionState === "connected"
            ? "completed"
            : connectionState === "reconnecting" || connectionState === "connecting"
              ? "waiting"
              : "failed";
    return (
        <div className="settings-stack">
            <SecGroup id="global-connection" title={t("Connection Supervisor")}>
                <div className="settings-card">
                    <div className="settings-card-row">
                        <div className="settings-card-left">
                            <Dot status={connDot} />
                            <span className="settings-card-name">
                                {t("DevShell /rpc Transport")}
                            </span>
                            <Tag variant={connectionState === "connected" ? "emerald" : "amber"}>
                                {connectionState}
                            </Tag>
                        </div>
                        <div className="settings-card-actions">
                            <Btn onClick={p.onProbe}>{t("Probe")}</Btn>
                            <Btn icon={<Ic.RefreshIcon size={12} />} onClick={p.onResync}>
                                {connectionState === "connected" ? t("Resync") : t("Reconnect")}
                            </Btn>
                        </div>
                    </div>
                    <div className="settings-muted mono tabular-nums" dir="ltr">
                        log: {eventLogId ?? "—"} · seq: {shellSeq}
                        {connectionError ? ` · ${connectionError}` : ""}
                    </div>
                </div>
            </SecGroup>
            <SecGroup id="global-ipc" title={t("Control Local IPC Bridge")}>
                <div className="settings-card">
                    <div className="settings-card-row">
                        <span className="settings-card-name">{t("DevShell Control Daemon")}</span>
                        <Tag variant={controlConnected ? "emerald" : "amber"}>
                            {controlConnected ? t("Connected") : t("Standalone")}
                        </Tag>
                    </div>
                </div>
            </SecGroup>
            <SecGroup id="global-instances" title={t("DevShell Instances")}>
                {!instances.length ? (
                    <div className="settings-card settings-muted">
                        {t("No worker instances reported.")}
                    </div>
                ) : (
                    <div className="settings-list">
                        {instances.map((inst) => (
                            <div key={inst.name} className="settings-card">
                                <div className="settings-card-row">
                                    <div className="settings-card-left">
                                        <Dot status={inst.ready ? "completed" : "failed"} />
                                        <span className="settings-card-name mono" dir="ltr">
                                            {inst.name}
                                        </span>
                                        {inst.kind && <Tag mono>{inst.kind}</Tag>}
                                    </div>
                                    <Tag variant={inst.ready ? "emerald" : "rose"}>
                                        {inst.ready ? t("Ready") : t("Offline")}
                                    </Tag>
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </SecGroup>
        </div>
    );
}

export function SettingsModal(p: SettingsModalProps) {
    const { t } = useI18n();
    const {
        open,
        initialTab,
        initialProjectId,
        initialProjectSection = "general",
        client,
        state,
        projects,
        memories,
    } = p;
    const { connectionState, drivers, instances, channels, globalSettings } = state;
    const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
    const [scopedProjectId, setScopedProjectId] = useState<string | undefined>(initialProjectId);
    const [activeProjSec, setActiveProjSec] =
        useState<ProjectSettingsSectionId>(initialProjectSection);
    const gsAction = useAsyncAction();
    const [selDriverId, setSelDriverId] = useState<string | undefined>(drivers[0]?.config.id);
    const [creatingProv, setCreatingProv] = useState(false);
    const [probingAll, setProbingAll] = useState(false);
    const [provDirty, setProvDirty] = useState(false);
    const [provListErr, setProvListErr] = useState<string | undefined>();
    const [pendingAction, setPendingAction] = useState<(() => void) | undefined>();
    const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
    const [nowMs, setNowMs] = useState(() => Date.now());
    const wasOpen = useRef(false);

    const gs = globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    const hasMod = useMemo(
        () => GLOBAL_KEYS.some((k) => gs[k] !== DEFAULT_GLOBAL_SETTINGS[k]),
        [gs],
    );

    useEffect(() => {
        if (!open) {
            wasOpen.current = false;
            return;
        }
        const just = !wasOpen.current;
        wasOpen.current = true;
        setActiveTab(initialTab);
        setScopedProjectId(initialProjectId);
        setActiveProjSec(initialProjectSection);
        if (just) {
            setCreatingProv(false);
            setProvDirty(false);
            setProvListErr(undefined);
            setPendingAction(undefined);
            setMobileSearchOpen(false);
            setNowMs(Date.now());
        }
    }, [open, initialTab, initialProjectId, initialProjectSection]);

    useEffect(() => {
        if (!open) return undefined;
        const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
        return () => window.clearInterval(id);
    }, [open]);
    useEffect(() => {
        if (scopedProjectId && !projects.some((x) => x.id === scopedProjectId))
            setScopedProjectId(undefined);
    }, [projects, scopedProjectId]);
    useEffect(() => {
        if (!selDriverId || !drivers.some((d) => d.config.id === selDriverId))
            setSelDriverId(drivers[0]?.config.id);
    }, [drivers, selDriverId]);

    const scopedProj = scopedProjectId ? projects.find((x) => x.id === scopedProjectId) : undefined;
    const isProjScoped = scopedProj !== undefined;
    const selDrv = drivers.find((d) => d.config.id === selDriverId) ?? drivers[0];
    const hasUnsaved = provDirty && !isProjScoped && activeTab === "providers";
    const latestChecked = useMemo(
        () =>
            drivers.reduce<string | undefined>(
                (a, d) => (d.checkedAt && (!a || d.checkedAt > a) ? d.checkedAt : a),
                undefined,
            ),
        [drivers],
    );

    const globalNavGroups = useMemo<NavGroupDef[]>(
        () => [
            [
                t("Workspace"),
                [
                    ["general", t("General"), <Ic.SettingsIcon size={15} />],
                    ["prompts", t("Prompts"), <Ic.SparklesIcon size={15} />],
                    [
                        "providers",
                        t("Providers"),
                        <Ic.CpuIcon size={15} />,
                        drivers.length || undefined,
                    ],
                    [
                        "memory",
                        t("Memory"),
                        <Ic.BrainIcon size={15} />,
                        memories.length || undefined,
                    ],
                    [
                        "automation",
                        t("Automation"),
                        <Ic.BotIcon size={15} />,
                        channels.length || undefined,
                    ],
                    [
                        "environments",
                        t("Environments"),
                        <Ic.GlobeIcon size={15} />,
                        instances.length || undefined,
                    ],
                ],
            ],
            [
                t("Projects"),
                [
                    [
                        "projects",
                        t("Projects"),
                        <Ic.FolderIcon size={15} />,
                        projects.length || undefined,
                    ],
                ],
            ],
        ],
        [drivers.length, memories.length, channels.length, instances.length, projects.length, t],
    );

    const projectNavGroups = useMemo<NavGroupDef[]>(() => {
        if (!scopedProj) return [];
        const memCount = memories.filter((m) => m.projectId === scopedProj.id).length;
        return [
            [
                t("Project"),
                [
                    ["general", t("General & Runtime"), <Ic.SettingsIcon size={15} />],
                    ["instructions", t("Instructions"), <Ic.FileIcon size={15} />],
                    [
                        "memory",
                        t("Project Memory"),
                        <Ic.BrainIcon size={15} />,
                        memCount || undefined,
                    ],
                    [
                        "permissions",
                        t("Permissions & ACL"),
                        <Ic.ShieldIcon size={15} />,
                        scopedProj.approvalRules?.length || undefined,
                    ],
                    [
                        "automation",
                        t("Project Scripts"),
                        <Ic.TerminalIcon size={15} />,
                        scopedProj.scripts?.length || undefined,
                    ],
                ],
            ],
            [
                t("Danger"),
                [["danger", t("Danger Zone"), <Ic.ShieldAlertIcon size={15} />, undefined, true]],
            ],
        ];
    }, [scopedProj, memories, t]);

    const searchEntries = useMemo<SearchEntry[]>(() => {
        const g: SearchEntry[] = [
            ...STATIC_GLOBAL_SEARCH.map((e) => ({
                ...e,
                title: t(e.title),
                keywords: `${e.keywords} ${e.title} ${t(e.title)}`,
            })),
            ...drivers.map((d) => ({
                id: `drv-entry-${d.config.id}`,
                title: d.config.name,
                sectionLabel: `${t("Providers")} · ${Fmt.formatDriverLabel(d.config.driver)}`,
                keywords: `${d.config.id} ${d.config.driver} ${d.config.model ?? ""} ${d.config.command ?? ""}`,
                scope: "global" as const,
                globalTab: "providers" as const,
                targetId: "provider-identity",
                driverId: d.config.id,
            })),
            ...projects.map((pr) => ({
                id: `proj-jump-${pr.id}`,
                title: pr.name,
                sectionLabel: `${t("Projects")} · ${pr.target.instance}`,
                keywords: `project ${pr.name} ${pr.target.path} ${pr.target.instance}`,
                scope: "project" as const,
                projectSection: "general" as const,
                targetId: "project-identity",
                projectId: pr.id,
            })),
        ];
        const pe: SearchEntry[] = projects.flatMap((pr) =>
            PROJ_SEARCH_BY_SEC.flatMap(([projectSection, sec, specs]) =>
                specs.map(([targetId, title, kw]) => ({
                    id: `${pr.id}::${targetId}`,
                    title: t(title),
                    sectionLabel: `${pr.name} · ${t(sec)}`,
                    keywords: `${title} ${t(title)} ${kw} ${pr.name}`,
                    scope: "project" as const,
                    projectSection,
                    targetId,
                    projectId: pr.id,
                })),
            ),
        );
        return isProjScoped
            ? [
                  ...pe.filter((e) => e.projectId === scopedProj.id),
                  ...g,
                  ...pe.filter((e) => e.projectId !== scopedProj.id),
              ]
            : [...g, ...pe];
    }, [drivers, projects, scopedProj, isProjScoped, t]);

    const scopeOpts = useMemo<PopoverMenuOption[]>(
        () => [
            {
                value: ALL_SCOPE,
                label: t("All Projects"),
                description: t("Global workspace settings"),
                icon: <Ic.GlobeIcon size={13} />,
            },
            ...projects.map((pr) => ({
                value: pr.id,
                label: pr.name,
                description: `${pr.target.instance}:${pr.target.path}`,
                icon: <Monogram name={pr.name} />,
            })),
        ],
        [projects, t],
    );

    if (!open) return null;

    const instInfo = scopedProj
        ? {
              label: scopedProj.target.instance,
              ready: instances.find((i) => i.name === scopedProj.target.instance)?.ready,
          }
        : instances.length === 1
          ? { label: instances[0]!.name, ready: instances[0]!.ready }
          : instances.length > 1
            ? {
                  label: t("{count} instances", { count: instances.length }),
                  ready: instances.some((i) => i.ready),
              }
            : { label: "local", ready: connectionState === "connected" };

    const applyScope = (next: string) => {
        setCreatingProv(false);
        if (next === ALL_SCOPE) setScopedProjectId(undefined);
        else {
            setScopedProjectId(next);
            setActiveProjSec("general");
        }
    };
    const applySearch = (entry: SearchEntry) => {
        setCreatingProv(false);
        if (entry.scope === "project") {
            const pid =
                entry.projectId ?? scopedProj?.id ?? p.activeThread?.projectId ?? projects[0]?.id;
            if (pid) {
                setScopedProjectId(pid);
                setActiveProjSec(entry.projectSection ?? "general");
            }
        } else {
            setScopedProjectId(undefined);
            if (entry.globalTab) setActiveTab(entry.globalTab);
            if (entry.driverId) {
                setSelDriverId(entry.driverId);
                setPendingAction(undefined);
            }
        }
        scrollAndHighlightTarget(entry.targetId);
    };
    const guard = (fn: () => void) => {
        if (hasUnsaved) setPendingAction(() => fn);
        else {
            setPendingAction(undefined);
            fn();
        }
    };
    const confirmPending = () => {
        const fn = pendingAction;
        setPendingAction(undefined);
        setProvDirty(false);
        fn?.();
    };

    const renderBody = () => {
        if (isProjScoped) {
            return (
                <ProjectSettingsEditor
                    key={scopedProj.id}
                    client={client}
                    onSafe={p.onSafe}
                    project={scopedProj}
                    activeSection={activeProjSec}
                    drivers={drivers}
                    instances={instances}
                    memories={memories}
                    onRunScript={(s) => {
                        p.onClose();
                        p.onRunScript(s);
                    }}
                    onDeleted={() => setScopedProjectId(undefined)}
                />
            );
        }
        if (activeTab === "general") {
            return (
                <GeneralSettingsPanel
                    gs={gs}
                    drivers={drivers}
                    hasMod={hasMod}
                    busy={gsAction.busy}
                    error={gsAction.error}
                    theme={p.theme}
                    onPatch={(patch) => void gsAction.run(() => client.updateGlobalSettings(patch))}
                    onReset={() => void gsAction.run(() => client.resetGlobalSettings())}
                    onChangeTheme={p.onChangeTheme}
                />
            );
        }
        if (activeTab === "prompts") {
            return (
                <PromptsPanel
                    client={client}
                    gs={gs}
                    drivers={drivers}
                    projects={projects}
                    activeThread={p.activeThread}
                />
            );
        }
        if (activeTab === "projects")
            return (
                <ProjectsOverviewPanel
                    projects={projects}
                    onSelect={(id) => {
                        setScopedProjectId(id);
                        setActiveProjSec("general");
                    }}
                />
            );
        if (activeTab === "memory") {
            return (
                <MemoryManager
                    id="global-memory-panel"
                    testId="memory-panel"
                    memories={memories}
                    projects={projects}
                    activeThread={p.activeThread}
                    onUpsertMemory={async (i) => {
                        await client.upsertMemory(i);
                    }}
                    onDeleteMemory={(id) => p.onSafe(client.deleteMemory(id))}
                />
            );
        }
        if (activeTab === "automation")
            return <AutomationPanel channels={channels} onOpenBotsView={p.onOpenBotsView} />;
        if (activeTab === "environments")
            return (
                <EnvironmentsPanel
                    state={state}
                    onProbe={() => void client.probeConnection()}
                    onResync={p.onResync}
                />
            );
        return (
            <ProvidersPanel
                client={client}
                onSafe={p.onSafe}
                drivers={drivers}
                selDrv={selDrv}
                creatingProv={creatingProv}
                probingAll={probingAll}
                checkedAgo={formatCheckedAgo(latestChecked, nowMs)}
                provListErr={provListErr}
                pendingAction={pendingAction}
                onRefreshAll={() => {
                    setProbingAll(true);
                    void p
                        .onSafe(client.probeDrivers())
                        .then(() => setNowMs(Date.now()))
                        .finally(() => setProbingAll(false));
                }}
                onAdd={() => guard(() => setCreatingProv(true))}
                onSelectDriver={(id) => {
                    if (creatingProv || id !== selDrv?.config.id)
                        guard(() => {
                            setCreatingProv(false);
                            setSelDriverId(id);
                        });
                }}
                onToggleDriver={(entry) => {
                    setProvListErr(undefined);
                    void client
                        .upsertDriver({ ...entry.config, enabled: !entry.config.enabled })
                        .catch((e: unknown) =>
                            setProvListErr(e instanceof Error ? e.message : String(e)),
                        );
                }}
                onCancelCreate={() => {
                    setCreatingProv(false);
                    setProvDirty(false);
                }}
                onDirtyChange={setProvDirty}
                onDismissPending={() => setPendingAction(undefined)}
                onConfirmPending={confirmPending}
            />
        );
    };

    return (
        <Dialog
            open={open}
            title={
                isProjScoped
                    ? t("Project Settings — {name}", { name: scopedProj.name })
                    : t("Settings")
            }
            size="xl"
            bare
            className="settings-dialog"
            onClose={p.onClose}
        >
            <div
                className="settings-layout"
                data-testid={isProjScoped ? "project-settings-editor" : "settings-modal"}
            >
                <SettingsLeftRail
                    open={open}
                    navGroups={isProjScoped ? projectNavGroups : globalNavGroups}
                    activeItemId={isProjScoped ? activeProjSec : activeTab}
                    searchEntries={searchEntries}
                    mobileSearchOpen={mobileSearchOpen}
                    onMobileSearchOpenChange={setMobileSearchOpen}
                    backAction={
                        isProjScoped
                            ? {
                                  label: t("All Workspace Settings"),
                                  onClick: () => guard(() => applyScope(ALL_SCOPE)),
                              }
                            : undefined
                    }
                    onSelectNavItem={(id) => {
                        if (isProjScoped) setActiveProjSec(id as ProjectSettingsSectionId);
                        else if (id !== activeTab)
                            guard(() => {
                                setCreatingProv(false);
                                setScopedProjectId(undefined);
                                setActiveTab(id as SettingsTabId);
                            });
                    }}
                    onSelectSearchEntry={(entry) => {
                        const leaves =
                            entry.scope === "project" ||
                            entry.globalTab !== "providers" ||
                            (entry.driverId !== undefined &&
                                (creatingProv || entry.driverId !== selDrv?.config.id));
                        if (leaves) guard(() => applySearch(entry));
                        else applySearch(entry);
                    }}
                />
                <div className="settings-content">
                    <div className="settings-scope-bar">
                        <div className="settings-scope-sentence">
                            <span className="settings-scope-filler">
                                {t("Applying settings for")}
                            </span>
                            {scopeOpts.length > 1 ? (
                                <PopoverMenu
                                    ariaLabel={t("Settings project scope")}
                                    value={scopedProj?.id ?? ALL_SCOPE}
                                    options={scopeOpts}
                                    size="sm"
                                    className="settings-scope-picker"
                                    searchPlaceholder={t("Filter projects...")}
                                    onChange={(s) =>
                                        s !== (scopedProj?.id ?? ALL_SCOPE) &&
                                        guard(() => applyScope(s))
                                    }
                                />
                            ) : (
                                <span className="settings-scope-pill">
                                    <Ic.FolderIcon size={12} />
                                    <span className="settings-scope-pill-text">
                                        {scopedProj?.name ?? t("All Projects")}
                                    </span>
                                </span>
                            )}
                            <span className="settings-scope-filler">{t("on")}</span>
                            <button
                                type="button"
                                className="settings-scope-pill settings-scope-pill--interactive"
                                title={`View Environments (${instInfo.label})`}
                                onClick={() =>
                                    guard(() => {
                                        setCreatingProv(false);
                                        setScopedProjectId(undefined);
                                        setActiveTab("environments");
                                    })
                                }
                            >
                                {instInfo.ready !== undefined ? (
                                    <Dot status={instInfo.ready ? "completed" : "failed"} />
                                ) : (
                                    <Ic.GlobeIcon size={12} />
                                )}
                                <span className="settings-scope-pill-text mono" dir="ltr">
                                    {instInfo.label}
                                </span>
                            </button>
                        </div>
                        <div className="settings-scope-actions">
                            <IconBtn
                                label={t("Toggle settings search")}
                                title={t("Search settings (/)")}
                                className="settings-mobile-search-btn"
                                testId="settings-mobile-search-btn"
                                variant={mobileSearchOpen ? "secondary" : "ghost"}
                                aria-pressed={mobileSearchOpen}
                                onClick={() => setMobileSearchOpen((v) => !v)}
                            >
                                <Ic.SearchIcon size={15} />
                            </IconBtn>
                            <IconBtn
                                label={t("Close settings")}
                                title={t("Close (Esc)")}
                                onClick={p.onClose}
                            >
                                <Ic.XIcon size={15} />
                            </IconBtn>
                        </div>
                    </div>
                    <div className="settings-content-body">{renderBody()}</div>
                </div>
            </div>
        </Dialog>
    );
}
