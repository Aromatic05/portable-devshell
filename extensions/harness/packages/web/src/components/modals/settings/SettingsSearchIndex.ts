import type * as C from "@portable-devshell/harness-contracts";
import * as Fmt from "../../../lib/format.js";
import type { PopoverMenuOption } from "../../ui/PopoverMenu.js";
import { mkOpts } from "../../ui/Primitives.js";
import type { ProjectSettingsSectionId } from "../ProjectSettingsEditor.js";

export type SettingsTabId =
    "general" | "prompts" | "projects" | "providers" | "memory" | "automation" | "environments";

export interface SearchEntry {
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

export const ALL_SCOPE = "__all__";

export const SHORTCUTS: ReadonlyArray<readonly [string, string]> = [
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

export type GlobalSettingKey = Exclude<keyof C.GlobalSettings, "updatedAt">;
export type SegItem<V = string | number> = readonly [V, string, ("danger" | "hint")?, string?];
export interface GeneralRowDef {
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

type K = GlobalSettingKey;
const seg = <T extends K>(
    key: T,
    label: string,
    desc: string,
    segs: readonly SegItem<C.GlobalSettings[T]>[],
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
const menu = <T extends K>(
    key: T,
    label: string,
    desc: string,
    items: ReadonlyArray<readonly [C.GlobalSettings[T] & string, string, string?]>,
    id?: string,
    kw?: string,
): GeneralRowDef => ({ key, label, desc, kind: "menu", menu: mkOpts(items), id, kw });
const sw = (key: K, label: string, desc: string, id?: string, kw?: string): GeneralRowDef => ({
    key,
    label,
    desc,
    kind: "switch",
    id,
    kw,
});
const txt = (
    key: K,
    label: string,
    desc: string,
    placeholder?: string,
    id?: string,
    kw?: string,
): GeneralRowDef => ({
    key,
    label,
    desc,
    kind: "text",
    placeholder,
    id,
    kw,
});

const kSegs = (ns: readonly number[]): readonly SegItem<number>[] =>
    ns.map((n) => [n * 1000, `${n}k`]);
const MIN_TOK_SEGS = kSegs([50, 100, 150, 200]);

export const GENERAL_SECTIONS: ReadonlyArray<{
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
                [
                    ["plan", "Plan"],
                    ["supervised", "Supervised"],
                    ["workspace-auto", "Workspace Auto"],
                    ["full-auto", "Full Access", "danger"],
                ],
                "global-default-permission",
                "approval",
            ),
            seg(
                "defaultExecutionMode",
                "Default DevShell Mode",
                "Choose between Hybrid (recommended), Full DevShell strict isolation, or disabling DevShell tools.",
                [
                    ["local-hybrid", "Hybrid", "hint", "Recommended"],
                    ["devshell-strict", "Full DevShell"],
                    ["devshell-disabled", "Off"],
                ],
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
                MIN_TOK_SEGS,
                "global-handoff-min-tokens",
                "handoff tokens threshold",
                true,
            ),
            seg(
                "handoffTokenCap",
                "Handoff Token Cap",
                "Maximum token budget reserved for portable context handoff packets.",
                kSegs([8, 16, 32, 64]),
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
                [65, 75, 85, 90].map((n) => [n, `${n}%`]),
                "global-auto-compact",
                "context window",
                true,
            ),
            seg(
                "idleCompactionMode",
                "Idle Compaction Mode",
                "Run in-session compaction while a session sits idle before prompt cache expires.",
                [
                    ["off", "Off"],
                    ["before_cache_expiry", "Before cache expiry"],
                ],
                "global-idle-compaction-mode",
                "cache expiry idle",
            ),
            seg(
                "idleCompactionMinTokens",
                "Idle Compaction Min Tokens",
                "Minimum token count before idle compaction activates.",
                MIN_TOK_SEGS,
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
                [
                    ["enter", "Enter", "Send on Enter; Shift+Enter inserts newline"],
                    [
                        "mod-enter-multiline",
                        "Ctrl/⌘+Enter for multiline",
                        "Enter sends single line; Ctrl/⌘+Enter sends multiline",
                    ],
                    ["mod-enter", "Ctrl/⌘+Enter always", "Always require Ctrl/⌘+Enter to send"],
                ],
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
                [
                    ["showAll", "Show all", "Display every tool call in transcript"],
                    ["hideSuccessful", "Hide successful", "Keep running & failed calls visible"],
                    ["hideAll", "Hide all", "Hide tool cards from transcript"],
                    ["zen", "Zen mode", "Minimal prose-only transcript"],
                ],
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
                [
                    ["off", "Off", "No desktop or audio notifications"],
                    ["notifications", "Desktop", "System notification banners"],
                    ["sound", "Sound", "Subtle completion & alert chimes"],
                    [
                        "notifications-and-sound",
                        "Desktop + Sound",
                        "Both desktop notifications and chimes",
                    ],
                ],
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
                (["locale", "12-hour", "24-hour"] as const).map((v) => [
                    v,
                    v === "locale" ? "Locale" : v,
                ]),
                "global-timestamp-format",
                "time format",
            ),
        ],
    },
];

export const GLOBAL_KEYS = GENERAL_SECTIONS.flatMap((s) => s.rows.map((r) => r.key));

type Spec = readonly [string, string, string];
const PROJ_SPECS: ReadonlyArray<readonly [ProjectSettingsSectionId, string, readonly Spec[]]> = [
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

const EXTRA_GLOBAL: ReadonlyArray<readonly [SettingsTabId, string, readonly Spec[]]> = [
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

const mkStatic = (
    globalTab: SettingsTabId,
    sectionLabel: string,
    targetId: string,
    title: string,
    keywords: string,
): SearchEntry => ({
    id: targetId,
    title,
    sectionLabel,
    keywords,
    scope: "global",
    globalTab,
    targetId,
});

const STATIC_GLOBAL_SEARCH: readonly SearchEntry[] = [
    ...GENERAL_SECTIONS.flatMap((sec) =>
        sec.rows
            .filter((r) => r.id)
            .map((r) =>
                mkStatic(
                    "general",
                    `General · ${sec.title}`,
                    r.id!,
                    r.label,
                    [
                        r.label,
                        r.desc,
                        r.key,
                        r.kw ?? "",
                        ...(r.segs?.flatMap(([v, l]) => [String(v), l]) ?? []),
                        ...(r.menu?.flatMap((o) => [o.value, o.label]) ?? []),
                    ].join(" "),
                ),
            ),
    ),
    ...EXTRA_GLOBAL.flatMap(([tab, sec, items]) =>
        items.map(([id, title, kw]) => mkStatic(tab, sec, id, title, `${title} ${kw}`)),
    ),
];

export function buildSettingsSearchEntries(
    drivers: readonly C.DriverStatusEntry[],
    projects: readonly C.ProjectRecord[],
    scopedProj: C.ProjectRecord | undefined,
    t: (key: string) => string,
): SearchEntry[] {
    const g: SearchEntry[] = [
        ...STATIC_GLOBAL_SEARCH.map((e) => ({
            ...e,
            title: t(e.title),
            keywords: `${e.keywords} ${e.title} ${t(e.title)}`,
        })),
        ...drivers.map((d) => ({
            ...mkStatic(
                "providers",
                `${t("Providers")} · ${Fmt.formatDriverLabel(d.config.driver)}`,
                "provider-identity",
                d.config.name,
                `${d.config.id} ${d.config.driver} ${d.config.model ?? ""} ${d.config.command ?? ""}`,
            ),
            id: `drv-entry-${d.config.id}`,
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
        PROJ_SPECS.flatMap(([projectSection, sec, specs]) =>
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
    return scopedProj
        ? [
              ...pe.filter((e) => e.projectId === scopedProj.id),
              ...g,
              ...pe.filter((e) => e.projectId !== scopedProj.id),
          ]
        : [...g, ...pe];
}

export function scrollAndHighlightTarget(targetId: string): void {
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
