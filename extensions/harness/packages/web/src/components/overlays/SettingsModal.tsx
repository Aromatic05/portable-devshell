import type {
    GlobalSettings,
    MemoryEntry,
    MemoryScope,
    TriggerKind,
    TriggerRecord,
} from "@portable-devshell/harness-contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
    useHarness,
    useHarnessState,
    useI18n,
    useRunAction,
    type SettingsTabId,
} from "../../context/HarnessContext.js";
import { normalizeInstances, type InstanceInfo } from "../../lib/format.js";
import { applyDocumentTheme, resolveTheme } from "../../lib/theme.js";
import styles from "../../styles/Overlays.module.css";
import { Dialog } from "../ui/Dialog.js";
import {
    ArrowLeftIcon,
    BotIcon,
    BrainIcon,
    FileIcon,
    FolderIcon,
    GlobeIcon,
    LayersIcon,
    MonitorIcon,
    MoonIcon,
    PlayIcon,
    RefreshIcon,
    SettingsIcon,
    ShieldAlertIcon,
    ShieldIcon,
    SparklesIcon,
    SunIcon,
    TerminalIcon,
    XIcon,
    ZapIcon,
} from "../ui/Icons.js";
import {
    Btn,
    ConfirmButton,
    Dot,
    EmptyState,
    Field,
    IconBtn,
    Input,
    Monogram,
    SearchBox,
    SectionCard,
    Segmented,
    SelectMenu,
    SettingRow,
    Switch,
    Tag,
    Textarea,
} from "../ui/Primitives.js";
import {
    INITIAL_PROJECT_STATE,
    ProjectSettingsEditor,
    type ProjectEditorState,
    type ProjectSubTab,
} from "./settings/ProjectSettingsEditor.js";
import {
    INITIAL_PROMPTS_STATE,
    PromptsPanel,
    type PromptsPanelState,
} from "./settings/PromptsPanel.js";
import {
    INITIAL_PROVIDER_STATE,
    ProviderEditor,
    isProviderDirty,
    type ProviderEditorState,
} from "./settings/ProviderEditor.js";

const SEARCH_INDEX: readonly [SettingsTabId, string, string][] = [
    ["general", "Language", "locale language chinese english 中文 语言 界面语言"],
    ["general", "Appearance", "theme dark light auto system 外观 主题 深色 浅色 跟随系统"],
    ["general", "Default Permission Profile", "approval plan supervised ask auto 权限 审批 策略"],
    ["general", "Default DevShell Mode", "hybrid strict devshell execution mode 沙盒 模式"],
    ["general", "Tool Discovery", "progressive eager tool_search 工具发现 渐进式"],
    ["general", "Keep Native Web Search in Strict Mode", "web search strict 原生 网页搜索"],
    ["general", "Programmatic Tool Calling (PTC Batch Mode)", "ptc batch 程序化 批处理"],
    ["general", "Default Git Worktree", "git worktree branch 工作树 分支"],
    [
        "general",
        "Auto-Compact Context Threshold",
        "compact threshold context window 自动压缩 上下文 阈值",
    ],
    [
        "general",
        "Auto Handoff on Cache Expiry",
        "handoff cache expiry ttl 缓存 过期 自动交接 提示词缓存",
    ],
    ["general", "Handoff Min Tokens", "handoff min tokens cache 缓存 交接 最小"],
    ["general", "Default Cache TTL (minutes)", "cache ttl minutes expiry 缓存 有效期 过期"],
    ["general", "Idle Compaction (minutes)", "idle compaction cache 空闲 压缩 缓存"],
    ["general", "Keep System Awake While Running", "keep awake power sleep 保持唤醒 休眠"],
    ["general", "Auto-Generate Thread Titles", "auto title instructions 标题 自动生成"],
    ["general", "Utility Text-Gen Driver", "textgen driver model 辅助文本 驱动 模型"],
    ["general", "Send Shortcut", "enter shortcut keybinding ctrl cmd 发送 快捷键"],
    ["general", "Follow-up while Running", "steer queue follow-up 插话 引导 排队"],
    ["general", "Tool Call Visibility", "tool call visibility compact expanded minimal 工具调用"],
    ["general", "Chat Column Width", "chat column width comfortable wide full 对话栏 宽度"],
    ["general", "Diff Layout", "diff layout unified split whitespace wrap 差异 换行"],
    ["general", "Notifications", "desktop notification alert 桌面 通知 提醒"],
    ["general", "Timestamp Format", "timestamp relative absolute 时间 格式"],
    ["general", "Confirm before destructive actions", "confirm delete safety 二次确认 危险操作"],
    ["prompts", "Global Instructions", "system prompt instructions 提示词 全局 指令"],
    [
        "prompts",
        "Per-Agent Prompt Parts",
        "agent prompt base appendix context toggles 智能体 提示词 模块开关",
    ],
    ["prompts", "Composed Prompt Preview", "prompt preview tokens 合成 预览"],
    ["prompts", "DevShell Skills", "skills skill.md 技能"],
    ["providers", "Agent Providers", "driver model api key codex claude agy 提供方 驱动 模型"],
    ["providers", "Quota & Usage Limits", "quota usage limits 配额 额度"],
    ["providers", "Capabilities", "capabilities streaming thinking fork rollback mcp 驱动能力"],
    ["memory", "Memory", "memory persistent context sqlite 记忆 持久化"],
    ["automation", "Messaging Bots & Webhooks", "bots telegram feishu discord webhook 机器人 通道"],
    ["automation", "Automation", "trigger cron interval event webhook 自动化 触发器 定时"],
    [
        "environments",
        "Connection Supervisor",
        "connection rpc transport probe resync 连接监控 传输层",
    ],
    ["environments", "Control Local IPC Bridge", "ipc control daemon 桥接 守护进程"],
    ["environments", "DevShell Instances", "instance worker host ssh local reverse 运行环境 实例"],
    ["projects", "Project Settings", "project scripts acl rules worktree 项目 权限 脚本"],
];

interface SearchHit {
    readonly key: string;
    readonly tab: SettingsTabId;
    readonly title: string;
    readonly sub: string;
    readonly driverId?: string;
    readonly projectId?: string;
}

interface SettingsUiState {
    readonly search: string;
    readonly confirmDiscardClose: boolean;
    readonly instances: readonly InstanceInfo[];
    readonly loadingInstances: boolean;
    readonly memories: readonly MemoryEntry[];
    readonly loadingMemories: boolean;
    readonly memQuery: string;
    readonly memScopeFilter: MemoryScope | "all";
    readonly memEditId?: string;
    readonly memScope: MemoryScope;
    readonly memProjectId: string;
    readonly memKey: string;
    readonly memTitle: string;
    readonly memContent: string;
    readonly memTags: string;
    readonly triggers: readonly TriggerRecord[];
    readonly trigSessionId: string;
    readonly trigName: string;
    readonly trigKind: TriggerKind;
    readonly trigCron: string;
    readonly trigIntervalMin: string;
    readonly trigEvent: string;
    readonly trigPrompt: string;
    readonly trigIsolated: boolean;
    readonly prompts: PromptsPanelState;
    readonly provider: ProviderEditorState;
    readonly project: ProjectEditorState;
}

const INITIAL_UI: SettingsUiState = {
    search: "",
    confirmDiscardClose: false,
    instances: [],
    loadingInstances: false,
    memories: [],
    loadingMemories: false,
    memQuery: "",
    memScopeFilter: "all",
    memScope: "global",
    memProjectId: "",
    memKey: "",
    memTitle: "",
    memContent: "",
    memTags: "",
    triggers: [],
    trigSessionId: "",
    trigName: "",
    trigKind: "cron",
    trigCron: "0 9 * * *",
    trigIntervalMin: "60",
    trigEvent: "",
    trigPrompt: "",
    trigIsolated: false,
    prompts: INITIAL_PROMPTS_STATE,
    provider: INITIAL_PROVIDER_STATE,
    project: INITIAL_PROJECT_STATE,
};

const SCOPE_LABELS: Readonly<Record<MemoryScope, string>> = {
    global: "Global",
    project: "Project",
    session: "Sessions",
    thread: "Thread",
};

export function SettingsModal({
    onClose,
    initialTab,
    initialProjectId,
}: {
    readonly onClose: () => void;
    readonly initialTab?: SettingsTabId;
    readonly initialProjectId?: string;
}) {
    const { client, settingsIntent, resolvedTheme } = useHarness();
    const state = useHarnessState();
    const { locale, t, setLocale } = useI18n();
    const run = useRunAction();
    const searchWrapRef = useRef<HTMLDivElement | null>(null);

    const [ui, setUi] = useState<SettingsUiState>(INITIAL_UI);
    const patchUi = useCallback(
        (p: Partial<SettingsUiState>) => setUi((prev) => ({ ...prev, ...p })),
        [],
    );
    const setPrompts = useCallback(
        (p: Partial<PromptsPanelState>) =>
            setUi((prev) => ({ ...prev, prompts: { ...prev.prompts, ...p } })),
        [],
    );
    const setProvider = useCallback(
        (p: Partial<ProviderEditorState> | ((prev: ProviderEditorState) => ProviderEditorState)) =>
            setUi((prev) => ({
                ...prev,
                provider: typeof p === "function" ? p(prev.provider) : { ...prev.provider, ...p },
            })),
        [],
    );
    const setProject = useCallback(
        (p: Partial<ProjectEditorState> | ((prev: ProjectEditorState) => ProjectEditorState)) =>
            setUi((prev) => ({
                ...prev,
                project: typeof p === "function" ? p(prev.project) : { ...prev.project, ...p },
            })),
        [],
    );

    const activeTab: SettingsTabId = settingsIntent.tab ?? initialTab ?? "general";
    const scopedProjectId = settingsIntent.projectId ?? initialProjectId ?? "";
    const scopedProject = scopedProjectId ? state.server.projects[scopedProjectId] : undefined;
    const s = state.server.settings;
    const projects = useMemo(
        () => Object.values(state.server.projects).sort((a, b) => a.name.localeCompare(b.name)),
        [state.server.projects],
    );
    const drivers = useMemo(() => Object.values(state.server.drivers), [state.server.drivers]);
    const sessions = useMemo(
        () => Object.values(state.server.sessions).filter((x) => x.lifecycle === "alive"),
        [state.server.sessions],
    );

    // Switching global nav tab clears project scope so All Projects tabs (Memory, General, etc.) never silently hide records
    const setTab = (tab: SettingsTabId, projectId = "") => {
        if (projectId) setProject((p) => ({ ...p, subTab: "general" }));
        client.setSettingsIntent({ tab, ...(projectId ? { projectId } : {}) });
    };
    const setScopedProject = (projectId: string) => {
        if (projectId) setProject((p) => ({ ...p, subTab: "general" }));
        client.setSettingsIntent({
            tab: projectId ? "projects" : activeTab,
            ...(projectId ? { projectId } : {}),
        });
    };

    const loadInstances = useCallback(async () => {
        patchUi({ loadingInstances: true });
        try {
            patchUi({
                instances: normalizeInstances(await client.workspace.listInstances()),
                loadingInstances: false,
            });
        } catch {
            patchUi({ loadingInstances: false });
        }
    }, [client, patchUi]);

    const loadAllMemories = useCallback(async () => {
        patchUi({ loadingMemories: true });
        try {
            const memories = await client.memory.list({ limit: 500 } as Parameters<
                typeof client.memory.list
            >[0]);
            patchUi({
                memories: Array.isArray(memories) ? memories : [],
                loadingMemories: false,
            });
        } catch {
            patchUi({ loadingMemories: false });
        }
    }, [client, patchUi]);

    useEffect(() => {
        void loadInstances();
        void loadAllMemories();
        let alive = true;
        void client.automation
            .listTriggers()
            .then(
                (triggers) =>
                    alive && patchUi({ triggers: Array.isArray(triggers) ? triggers : [] }),
            )
            .catch(() => {});
        return () => {
            alive = false;
        };
    }, [client, loadInstances, loadAllMemories, patchUi]);

    // Press '/' anywhere inside Settings (outside inputs) to jump to search input
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
            const tag = (e.target as HTMLElement | null)?.tagName;
            if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
            const input = searchWrapRef.current?.querySelector("input");
            if (input) {
                e.preventDefault();
                input.focus();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);

    const dirty = isProviderDirty(ui.provider, state.server.drivers);
    const requestClose = () =>
        dirty && !ui.confirmDiscardClose ? patchUi({ confirmDiscardClose: true }) : onClose();
    const upd = (patch: Partial<GlobalSettings>) => void run(() => client.settings.update(patch));

    const saveMemory = () => {
        if (!ui.memKey.trim() || !ui.memContent.trim()) return;
        const targetPid = scopedProjectId || ui.memProjectId || projects[0]?.id;
        const tags = ui.memTags
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean);
        void run(async () => {
            await client.memory.upsert({
                ...(ui.memEditId ? { id: ui.memEditId } : {}),
                scope: ui.memScope,
                ...(ui.memScope === "project" && targetPid ? { projectId: targetPid } : {}),
                key: ui.memKey.trim(),
                title: ui.memTitle.trim() || ui.memKey.trim(),
                content: ui.memContent.trim(),
                ...(tags.length ? { tags } : {}),
            });
            await loadAllMemories();
            patchUi({
                memEditId: undefined,
                memKey: "",
                memTitle: "",
                memContent: "",
                memTags: "",
            });
        }, t("Memory updated"));
    };

    const createTrigger = () => {
        const sid = ui.trigSessionId || sessions[0]?.id;
        if (!sid || !ui.trigName.trim() || !ui.trigPrompt.trim()) return;
        void run(async () => {
            const created = await client.automation.createTrigger({
                sessionId: sid,
                name: ui.trigName.trim(),
                kind: ui.trigKind,
                prompt: ui.trigPrompt.trim(),
                isolated: ui.trigIsolated,
                ...(ui.trigKind === "cron"
                    ? { cronExpression: ui.trigCron.trim() || "0 9 * * *" }
                    : {}),
                ...(ui.trigKind === "interval"
                    ? { intervalMs: Math.max(1, Number(ui.trigIntervalMin) || 60) * 60_000 }
                    : {}),
                ...(ui.trigKind === "event" && ui.trigEvent.trim()
                    ? { eventType: ui.trigEvent.trim() }
                    : {}),
            });
            patchUi({ triggers: [created, ...ui.triggers], trigName: "", trigPrompt: "" });
        });
    };

    const toggleTrig = (tr: TriggerRecord, enabled: boolean) =>
        void run(async () => {
            const u = await client.automation.updateTrigger({ triggerId: tr.id, enabled });
            patchUi({ triggers: ui.triggers.map((x) => (x.id === tr.id ? u : x)) });
        });

    const delTrig = (id: string) =>
        void run(async () => {
            await client.automation.deleteTrigger({ triggerId: id });
            patchUi({ triggers: ui.triggers.filter((x) => x.id !== id) });
        });

    const filteredMemories = useMemo(() => {
        const q = ui.memQuery.trim().toLowerCase();
        return ui.memories.filter((m) => {
            if (scopedProjectId && m.scope === "project" && m.projectId !== scopedProjectId)
                return false;
            if (ui.memScopeFilter !== "all" && m.scope !== ui.memScopeFilter) return false;
            if (!q) return true;
            const projName = m.projectId ? (state.server.projects[m.projectId]?.name ?? "") : "";
            return `${m.title} ${m.key} ${m.content} ${(m.tags ?? []).join(" ")} ${projName}`
                .toLowerCase()
                .includes(q);
        });
    }, [ui.memories, ui.memQuery, ui.memScopeFilter, scopedProjectId, state.server.projects]);

    const searchQ = ui.search.trim().toLowerCase();
    const hits = useMemo<readonly SearchHit[]>(() => {
        if (!searchQ) return [];
        const tabLabel: Record<SettingsTabId, string> = {
            general: t("General"),
            prompts: t("Prompts"),
            providers: t("Providers"),
            memory: t("Memory"),
            automation: t("Automation"),
            environments: t("Environments"),
            projects: t("Projects"),
        };
        const out: SearchHit[] = [];
        for (const [tab, lbl, kw] of SEARCH_INDEX) {
            const localized = t(lbl);
            if (`${lbl} ${localized} ${kw}`.toLowerCase().includes(searchQ)) {
                out.push({ key: `${tab}:${lbl}`, tab, title: localized, sub: tabLabel[tab] });
            }
        }
        for (const d of drivers) {
            if (
                `${d.name} ${d.id} ${d.kind} ${d.defaultModel ?? ""}`
                    .toLowerCase()
                    .includes(searchQ)
            ) {
                out.push({
                    key: `drv:${d.id}`,
                    tab: "providers",
                    title: d.name,
                    sub: tabLabel.providers,
                    driverId: d.id,
                });
            }
        }
        for (const p of projects) {
            if (`${p.name} ${p.path} ${p.instance}`.toLowerCase().includes(searchQ)) {
                out.push({
                    key: `prj:${p.id}`,
                    tab: "projects",
                    title: p.name,
                    sub: `${tabLabel.projects} · ${p.instance}`,
                    projectId: p.id,
                });
            }
        }
        return out;
    }, [searchQ, drivers, projects, t]);

    const workspaceTabs: readonly [SettingsTabId, string, JSX.Element, number?][] = [
        ["general", t("General"), <SettingsIcon key="g" size={14} />],
        ["prompts", t("Prompts"), <SparklesIcon key="p" size={14} />],
        ["providers", t("Providers"), <LayersIcon key="pr" size={14} />, drivers.length],
        ["memory", t("Memory"), <BrainIcon key="m" size={14} />, ui.memories.length],
        [
            "automation",
            t("Automation"),
            <ZapIcon key="a" size={14} />,
            ui.triggers.length || undefined,
        ],
        ["environments", t("Environments"), <GlobeIcon key="e" size={14} />, ui.instances.length],
    ];
    const scopedMemCount = scopedProject
        ? ui.memories.filter((m) => m.projectId === scopedProject.id).length
        : 0;
    const scopedRuleCount = scopedProject
        ? Object.values(state.server.permissionRules).filter(
              (r) => r.scope === "project" && r.projectId === scopedProject.id,
          ).length
        : 0;
    const projectTabs: readonly [ProjectSubTab, string, JSX.Element, number?][] = scopedProject
        ? [
              ["general", t("General & Runtime"), <SettingsIcon key="pg" size={14} />],
              ["instructions", t("Instructions"), <FileIcon key="pi" size={14} />],
              ["memory", t("Project Memory"), <BrainIcon key="pm" size={14} />, scopedMemCount],
              [
                  "permissions",
                  t("Permissions & ACL"),
                  <ShieldIcon key="pp" size={14} />,
                  scopedRuleCount,
              ],
              [
                  "triggers",
                  t("Project Scripts"),
                  <TerminalIcon key="ps" size={14} />,
                  scopedProject.scripts?.length ?? 0,
              ],
          ]
        : [];
    const readyCount = ui.instances.filter((i) => i.ready).length;
    const instBadge =
        locale === "zh" ? `${ui.instances.length} 个实例` : `${ui.instances.length} instances`;
    const connDot =
        state.server.connectionState === "connected"
            ? "completed"
            : state.server.connectionState === "reconnecting" ||
                state.server.connectionState === "connecting"
              ? "waiting"
              : "failed";
    const controlConnected = readyCount > 0;
    const docTheme =
        typeof document !== "undefined" ? document.documentElement.dataset.theme : undefined;
    const effectiveTheme: GlobalSettings["theme"] =
        s.theme === "system"
            ? "system"
            : (docTheme === "light" || docTheme === "dark") && docTheme !== resolveTheme(s.theme)
              ? docTheme
              : (s.theme ?? resolvedTheme);

    const sw = (
        key: {
            [K in keyof GlobalSettings]-?: NonNullable<GlobalSettings[K]> extends boolean
                ? K
                : never;
        }[keyof GlobalSettings],
        label: string,
        desc: string,
        def = false,
    ) => (
        <Switch
            checked={Boolean(s[key] ?? def)}
            label={t(label)}
            description={t(desc)}
            onChange={(v) => upd({ [key]: v })}
        />
    );
    const num = (
        key: {
            [K in keyof GlobalSettings]-?: NonNullable<GlobalSettings[K]> extends number
                ? K
                : never;
        }[keyof GlobalSettings],
        label: string,
        desc: string,
        min: number,
        max: number | undefined,
        fallback: number,
        opts?: { step?: number; width?: number },
    ) => (
        <SettingRow
            label={t(label)}
            description={t(desc)}
            control={
                <Input
                    type="number"
                    min={min}
                    max={max}
                    step={opts?.step}
                    style={{ width: opts?.width ?? 92 }}
                    value={(s[key] as number | undefined) ?? fallback}
                    onChange={(e) =>
                        upd({ [key]: Math.max(min, Number(e.target.value) || fallback) })
                    }
                />
            }
        />
    );
    const memScopeOptions: readonly { readonly value: MemoryScope; readonly label: string }[] =
        ui.memScope === "session" || ui.memScope === "thread"
            ? [
                  { value: "global", label: t("Global") },
                  { value: "project", label: t("Project") },
                  { value: ui.memScope, label: t(SCOPE_LABELS[ui.memScope]) },
              ]
            : [
                  { value: "global", label: t("Global") },
                  { value: "project", label: t("Project") },
              ];

    return (
        <Dialog
            open
            bare
            title={t("Settings")}
            className={styles.settingsDialog}
            onClose={requestClose}
            onEscape={requestClose}
            testId="settings-modal"
        >
            <div className={styles.settingsLayout}>
                <nav className={styles.settingsRail} aria-label={t("Settings navigation")}>
                    <div ref={searchWrapRef} className={styles.settingsSearchWrap}>
                        <SearchBox
                            value={ui.search}
                            placeholder={t("Search settings...")}
                            ariaLabel={t("Search settings")}
                            onChange={(search) => patchUi({ search })}
                        />
                        {!ui.search && (
                            <kbd className={styles.settingsSearchKbd} aria-hidden="true">
                                /
                            </kbd>
                        )}
                    </div>

                    <div className="h-col" style={{ gap: 2, marginTop: 4 }}>
                        {searchQ ? (
                            hits.length === 0 ? (
                                <div className={styles.muted} style={{ padding: "8px 6px" }}>
                                    {t("No settings found")}
                                </div>
                            ) : (
                                hits.map((hit) => (
                                    <button
                                        key={hit.key}
                                        type="button"
                                        className={styles.settingsRailItem}
                                        onClick={() => {
                                            if (hit.driverId) {
                                                setProvider({
                                                    creating: false,
                                                    selectedId: hit.driverId,
                                                    draft: undefined,
                                                });
                                            }
                                            setTab(hit.tab, hit.projectId ?? "");
                                            patchUi({ search: "" });
                                        }}
                                    >
                                        <div className="h-col h-grow" style={{ gap: 1 }}>
                                            <span className="h-ellipsis">{hit.title}</span>
                                            <span className={styles.settingsSearchResultSub}>
                                                {hit.sub}
                                            </span>
                                        </div>
                                    </button>
                                ))
                            )
                        ) : scopedProject ? (
                            <>
                                <button
                                    type="button"
                                    className={styles.settingsRailBackBtn}
                                    onClick={() => setTab("general", "")}
                                >
                                    <ArrowLeftIcon size={13} />
                                    <span className="h-ellipsis">
                                        {t("Back to global settings")}
                                    </span>
                                </button>
                                <div className={styles.settingsRailGroupLabel}>{t("Project")}</div>
                                {projectTabs.map(([id, lbl, icon, count]) => (
                                    <button
                                        key={id}
                                        type="button"
                                        className={`${styles.settingsRailItem}${ui.project.subTab === id ? ` ${styles.settingsRailItemActive}` : ""}`}
                                        onClick={() => setProject((p) => ({ ...p, subTab: id }))}
                                    >
                                        {icon}
                                        <span className="h-grow h-ellipsis">{lbl}</span>
                                        {count !== undefined && count > 0 && <Tag>{count}</Tag>}
                                    </button>
                                ))}
                                <div className={styles.settingsRailGroupLabel}>{t("Danger")}</div>
                                <button
                                    type="button"
                                    className={`${styles.settingsRailItem} ${styles.settingsRailItemDanger}${ui.project.subTab === "danger" ? ` ${styles.settingsRailItemActive}` : ""}`}
                                    onClick={() => setProject((p) => ({ ...p, subTab: "danger" }))}
                                >
                                    <ShieldAlertIcon size={14} />
                                    <span className="h-grow h-ellipsis">{t("Danger Zone")}</span>
                                </button>
                            </>
                        ) : (
                            <>
                                <div className={styles.settingsRailGroupLabel}>
                                    {t("Workspace")}
                                </div>
                                {workspaceTabs.map(([id, lbl, icon, count]) => (
                                    <button
                                        key={id}
                                        type="button"
                                        className={`${styles.settingsRailItem}${activeTab === id ? ` ${styles.settingsRailItemActive}` : ""}`}
                                        onClick={() => setTab(id, "")}
                                    >
                                        {icon}
                                        <span className="h-grow h-ellipsis">{lbl}</span>
                                        {count !== undefined && <Tag>{count}</Tag>}
                                    </button>
                                ))}

                                <div className={styles.settingsRailGroupLabel}>{t("Projects")}</div>
                                <button
                                    type="button"
                                    className={`${styles.settingsRailItem}${activeTab === "projects" ? ` ${styles.settingsRailItemActive}` : ""}`}
                                    onClick={() => setTab("projects", "")}
                                >
                                    <FolderIcon size={14} />
                                    <span className="h-grow h-ellipsis">{t("Projects")}</span>
                                    <Tag>{projects.length}</Tag>
                                </button>
                            </>
                        )}
                    </div>
                </nav>

                <div className={styles.settingsMain}>
                    <div className={styles.settingsScopeBar}>
                        <div className={styles.row} style={{ flexWrap: "wrap" }}>
                            <span className={styles.muted}>{t("Applying settings for")}</span>
                            <SelectMenu
                                value={scopedProjectId}
                                ariaLabel={t("Settings project scope")}
                                options={[
                                    { value: "", label: t("All Projects") },
                                    ...projects.map((p) => ({ value: p.id, label: p.name })),
                                ]}
                                onChange={setScopedProject}
                            />
                            <span className={styles.muted}>{t("on")}</span>
                            <button
                                type="button"
                                onClick={() => setTab("environments", "")}
                                style={{ display: "inline-flex" }}
                            >
                                <Tag variant={readyCount > 0 ? "emerald" : "neutral"}>
                                    <Dot status={readyCount > 0 ? "completed" : "failed"} />
                                    <span>{instBadge}</span>
                                </Tag>
                            </button>
                        </div>
                        <IconBtn label={t("Close settings")} onClick={requestClose}>
                            <XIcon size={15} />
                        </IconBtn>
                    </div>

                    {ui.confirmDiscardClose && (
                        <div
                            className={styles.settingsScopeBar}
                            style={{ background: "var(--accent-amber-soft)" }}
                        >
                            <span>
                                {t("You have unsaved provider changes. Discard them and switch?")}
                            </span>
                            <div className={styles.row}>
                                <Btn
                                    size="xs"
                                    onClick={() => patchUi({ confirmDiscardClose: false })}
                                >
                                    {t("Stay")}
                                </Btn>
                                <Btn size="xs" variant="danger" onClick={onClose}>
                                    {t("Discard & Switch")}
                                </Btn>
                            </div>
                        </div>
                    )}

                    <div className={styles.settingsContent}>
                        {scopedProject ? (
                            <ProjectSettingsEditor
                                ui={ui.project}
                                setUi={setProject}
                                projectId={scopedProject.id}
                                onSelectProject={setScopedProject}
                                onDeletedProject={() => setTab("projects", "")}
                                instances={ui.instances}
                            />
                        ) : (
                            <>
                                {activeTab === "general" && (
                                    <>
                                        <SectionCard
                                            title={t("General & Defaults")}
                                            subtitle={t(
                                                "Workspace-wide defaults for permissions, DevShell tool exposure, composer behavior, and alerts.",
                                            )}
                                            actions={
                                                <ConfirmButton
                                                    label={t("Restore defaults")}
                                                    confirmLabel={t("Confirm Restore")}
                                                    onConfirm={() =>
                                                        void run(() => client.settings.reset())
                                                    }
                                                />
                                            }
                                        >
                                            <SettingRow
                                                label={t("Language")}
                                                description={t(
                                                    "Switch WebUI display language immediately without reloading.",
                                                )}
                                                control={
                                                    <Segmented
                                                        value={s.locale}
                                                        options={[
                                                            { value: "zh", label: "中文" },
                                                            { value: "en", label: "English" },
                                                        ]}
                                                        onChange={(loc) => (
                                                            setLocale(loc),
                                                            upd({ locale: loc })
                                                        )}
                                                    />
                                                }
                                            />
                                            <Field label={t("Appearance")}>
                                                <div className={styles.appearanceGrid}>
                                                    {(
                                                        [
                                                            [
                                                                "dark",
                                                                "Dark",
                                                                "Machined obsidian surfaces",
                                                                styles.themePreviewDark,
                                                                <MoonIcon key="d" size={13} />,
                                                            ],
                                                            [
                                                                "light",
                                                                "Light",
                                                                "Studio paper elevation",
                                                                styles.themePreviewLight,
                                                                <SunIcon key="l" size={13} />,
                                                            ],
                                                            [
                                                                "system",
                                                                "Auto",
                                                                "Follow system",
                                                                styles.themePreviewAuto,
                                                                <MonitorIcon key="s" size={13} />,
                                                            ],
                                                        ] as const
                                                    ).map(([val, lbl, desc, previewCls, icon]) => (
                                                        <button
                                                            key={val}
                                                            type="button"
                                                            aria-pressed={effectiveTheme === val}
                                                            className={`${styles.appearanceCard}${effectiveTheme === val ? ` ${styles.appearanceCardActive}` : ""}`}
                                                            onClick={() => {
                                                                applyDocumentTheme(
                                                                    val === "system"
                                                                        ? resolveTheme("system")
                                                                        : val,
                                                                );
                                                                upd({ theme: val });
                                                            }}
                                                        >
                                                            <div
                                                                className={`${styles.themePreview} ${previewCls}`}
                                                                aria-hidden="true"
                                                            >
                                                                <div
                                                                    className={
                                                                        styles.themePreviewRail
                                                                    }
                                                                />
                                                                <div
                                                                    className={
                                                                        styles.themePreviewMain
                                                                    }
                                                                >
                                                                    <span
                                                                        className={
                                                                            styles.themePreviewBar
                                                                        }
                                                                    />
                                                                    <span
                                                                        className={
                                                                            styles.themePreviewCard
                                                                        }
                                                                    />
                                                                </div>
                                                            </div>
                                                            <div
                                                                className="h-col h-grow"
                                                                style={{ gap: 2 }}
                                                            >
                                                                <span
                                                                    className={styles.row}
                                                                    style={{ gap: 5 }}
                                                                >
                                                                    {icon}
                                                                    <strong
                                                                        style={{ fontSize: 12.5 }}
                                                                    >
                                                                        {t(lbl)}
                                                                    </strong>
                                                                </span>
                                                                <span className={styles.muted}>
                                                                    {t(desc)}
                                                                </span>
                                                            </div>
                                                        </button>
                                                    ))}
                                                </div>
                                            </Field>
                                        </SectionCard>

                                        <SectionCard title={t("Defaults & Permissions")}>
                                            <SettingRow
                                                label={t("Default Permission Profile")}
                                                description={t(
                                                    s.defaultApprovalProfile === "auto"
                                                        ? "Full Access grants unattended file and command execution without approval prompts."
                                                        : "Baseline approval policy for new threads unless overridden by a project.",
                                                )}
                                                control={
                                                    <Segmented
                                                        value={s.defaultApprovalProfile}
                                                        options={[
                                                            { value: "plan", label: t("Plan") },
                                                            {
                                                                value: "ask",
                                                                label: t("Supervised"),
                                                            },
                                                            {
                                                                value: "workspace-auto",
                                                                label: t("Workspace Auto"),
                                                            },
                                                            {
                                                                value: "auto",
                                                                label: t("Full Access"),
                                                                danger: true,
                                                            },
                                                        ]}
                                                        onChange={(defaultApprovalProfile) =>
                                                            upd({ defaultApprovalProfile })
                                                        }
                                                    />
                                                }
                                            />
                                            <SettingRow
                                                label={t("Default DevShell Mode")}
                                                description={t(
                                                    "Choose between Hybrid (recommended), Full DevShell strict isolation, or disabling DevShell tools.",
                                                )}
                                                control={
                                                    <Segmented
                                                        value={s.defaultExecutionMode}
                                                        options={[
                                                            {
                                                                value: "local-hybrid",
                                                                label: t("Hybrid"),
                                                            },
                                                            {
                                                                value: "devshell-strict",
                                                                label: t("Full DevShell"),
                                                            },
                                                            {
                                                                value: "local-only",
                                                                label: t("No DevShell"),
                                                            },
                                                        ]}
                                                        onChange={(defaultExecutionMode) =>
                                                            upd({ defaultExecutionMode })
                                                        }
                                                    />
                                                }
                                            />
                                            <SettingRow
                                                label={t("Tool Discovery")}
                                                description={t(
                                                    "Progressive loads core tools and discovers additional tools via tool_search.",
                                                )}
                                                control={
                                                    <Segmented
                                                        value={s.toolDiscoveryMode ?? "progressive"}
                                                        options={[
                                                            {
                                                                value: "progressive",
                                                                label: t(
                                                                    "Progressive + tool_search",
                                                                ),
                                                            },
                                                            {
                                                                value: "eager",
                                                                label: t("Load all upfront"),
                                                            },
                                                        ]}
                                                        onChange={(toolDiscoveryMode) =>
                                                            upd({ toolDiscoveryMode })
                                                        }
                                                    />
                                                }
                                            />
                                            {sw(
                                                "strictKeepWebSearch",
                                                "Keep Native Web Search in Strict Mode",
                                                "Retain the provider's native web search and fetch tools when running in Full DevShell mode.",
                                                true,
                                            )}
                                            {sw(
                                                "enableProgrammaticToolCalling",
                                                "Programmatic Tool Calling (PTC Batch Mode)",
                                                "Allow agents to batch multiple tool invocations in a single programmatic step.",
                                            )}
                                            {sw(
                                                "defaultWorktree",
                                                "Default Git Worktree",
                                                "Start new sessions in an isolated Git worktree branch by default.",
                                            )}
                                        </SectionCard>

                                        <SectionCard title={t("Compaction, Titles & Power")}>
                                            {num(
                                                "autoCompactThresholdPct",
                                                "Auto-Compact Context Threshold",
                                                "Trigger automatic context compaction when window usage crosses this percentage.",
                                                40,
                                                98,
                                                80,
                                                { width: 84 },
                                            )}
                                            {sw(
                                                "autoHandoffOnCacheExpiry",
                                                "Auto Handoff on Cache Expiry",
                                                "Start a fresh session with a portable context handoff when returning after prompt cache expiry.",
                                            )}
                                            {num(
                                                "handoffMinTokens",
                                                "Handoff Min Tokens",
                                                "Minimum context token count before automatic cache-expiry handoff activates.",
                                                1000,
                                                undefined,
                                                40000,
                                                { step: 5000, width: 110 },
                                            )}
                                            {num(
                                                "defaultCacheTtlMinutes",
                                                "Default Cache TTL (minutes)",
                                                "Prompt cache expiry window used when estimating cache expiration.",
                                                5,
                                                1440,
                                                60,
                                            )}
                                            {num(
                                                "idleCompactionMinutes",
                                                "Idle Compaction (minutes)",
                                                "Compact idle sessions after this many minutes (0 disables).",
                                                0,
                                                1440,
                                                0,
                                            )}
                                            {sw(
                                                "keepAwake",
                                                "Keep System Awake While Running",
                                                "Prevent system sleep while any Harness thread has an active run.",
                                                true,
                                            )}
                                            {sw(
                                                "autoTitle",
                                                "Auto-Generate Thread Titles",
                                                "Automatically summarize the first turn into a concise thread title.",
                                                true,
                                            )}
                                            <SettingRow
                                                label={t("Title Generation Instructions")}
                                                description={t(
                                                    "Optional custom guidance appended when generating thread titles.",
                                                )}
                                                control={
                                                    <Input
                                                        style={{ width: 220 }}
                                                        placeholder={t(
                                                            "e.g. Keep under 6 words, use imperative verbs",
                                                        )}
                                                        defaultValue={s.titleInstructions ?? ""}
                                                        key={`ti:${s.titleInstructions ?? ""}`}
                                                        onBlur={(e) => {
                                                            const v = e.target.value.trim();
                                                            if (v !== (s.titleInstructions ?? ""))
                                                                upd({ titleInstructions: v });
                                                        }}
                                                    />
                                                }
                                            />
                                            <SettingRow
                                                label={t("Utility Text-Gen Driver")}
                                                description={t(
                                                    "Driver used for auto-titling, commit messages, and background summaries.",
                                                )}
                                                control={
                                                    <SelectMenu
                                                        value={s.textGenDriverInstanceId ?? ""}
                                                        ariaLabel={t("Utility Text-Gen Driver")}
                                                        options={[
                                                            {
                                                                value: "",
                                                                label: t("Auto (default driver)"),
                                                            },
                                                            ...drivers.map((d) => ({
                                                                value: d.id,
                                                                label: d.name,
                                                            })),
                                                        ]}
                                                        onChange={(v) =>
                                                            upd({ textGenDriverInstanceId: v })
                                                        }
                                                    />
                                                }
                                            />
                                            <SettingRow
                                                label={t("Utility Text-Gen Model")}
                                                description={t(
                                                    "Optional model override for utility text generation tasks.",
                                                )}
                                                control={
                                                    <Input
                                                        style={{ width: 220 }}
                                                        placeholder={t(
                                                            "e.g. gpt-5.4-mini or claude-haiku",
                                                        )}
                                                        defaultValue={s.textGenModel ?? ""}
                                                        key={`tm:${s.textGenModel ?? ""}`}
                                                        onBlur={(e) => {
                                                            const v = e.target.value.trim();
                                                            if (v !== (s.textGenModel ?? ""))
                                                                upd({ textGenModel: v });
                                                        }}
                                                    />
                                                }
                                            />
                                        </SectionCard>

                                        <SectionCard title={t("Chat, Composer & Diff")}>
                                            <SettingRow
                                                label={t("Send Shortcut")}
                                                description={t(
                                                    "Keybinding used to submit messages from the composer.",
                                                )}
                                                control={
                                                    <Segmented
                                                        value={s.sendShortcut ?? "enter"}
                                                        options={[
                                                            { value: "enter", label: "Enter" },
                                                            {
                                                                value: "mod-enter",
                                                                label: "⌘/Ctrl+Enter",
                                                            },
                                                        ]}
                                                        onChange={(sendShortcut) =>
                                                            upd({ sendShortcut })
                                                        }
                                                    />
                                                }
                                            />
                                            <SettingRow
                                                label={t("Follow-up while Running")}
                                                description={t(
                                                    "Decide whether sending a message during an active run steers immediately or queues.",
                                                )}
                                                control={
                                                    <Segmented
                                                        value={s.followUpBehavior ?? "steer"}
                                                        options={[
                                                            {
                                                                value: "steer",
                                                                label: t("Steer active run"),
                                                            },
                                                            {
                                                                value: "queue",
                                                                label: t("Queue follow-up"),
                                                            },
                                                        ]}
                                                        onChange={(followUpBehavior) =>
                                                            upd({ followUpBehavior })
                                                        }
                                                    />
                                                }
                                            />
                                            <SettingRow
                                                label={t("Tool Call Visibility")}
                                                description={t(
                                                    "Control how verbose tool executions appear in the chat transcript.",
                                                )}
                                                control={
                                                    <Segmented
                                                        value={s.toolCallVisibility ?? "compact"}
                                                        options={[
                                                            {
                                                                value: "compact",
                                                                label: t("Compact"),
                                                            },
                                                            {
                                                                value: "expanded",
                                                                label: t("Expanded"),
                                                            },
                                                            {
                                                                value: "minimal",
                                                                label: t("Minimal"),
                                                            },
                                                        ]}
                                                        onChange={(toolCallVisibility) =>
                                                            upd({ toolCallVisibility })
                                                        }
                                                    />
                                                }
                                            />
                                            <SettingRow
                                                label={t("Chat Column Width")}
                                                description={t(
                                                    "Maximum reading width of messages and transcript blocks.",
                                                )}
                                                control={
                                                    <Segmented
                                                        value={s.chatWidth ?? "comfortable"}
                                                        options={[
                                                            {
                                                                value: "comfortable",
                                                                label: t("Comfortable"),
                                                            },
                                                            { value: "wide", label: t("Wide") },
                                                            {
                                                                value: "full",
                                                                label: t("Full width"),
                                                            },
                                                        ]}
                                                        onChange={(chatWidth) => upd({ chatWidth })}
                                                    />
                                                }
                                            />
                                            <SettingRow
                                                label={t("Diff Layout")}
                                                description={t(
                                                    "Default presentation of code diffs in the workspace inspector.",
                                                )}
                                                control={
                                                    <Segmented
                                                        value={s.diffLayout ?? "stacked"}
                                                        options={[
                                                            {
                                                                value: "stacked",
                                                                label: t("Unified"),
                                                            },
                                                            { value: "split", label: t("Split") },
                                                        ]}
                                                        onChange={(diffLayout) =>
                                                            upd({ diffLayout })
                                                        }
                                                    />
                                                }
                                            />
                                            {sw(
                                                "diffIgnoreWhitespace",
                                                "Ignore Whitespace in Diffs",
                                                "Hide whitespace-only line changes in diff panes.",
                                            )}
                                            {sw(
                                                "wordWrap",
                                                "Code Word Wrap",
                                                "Wrap long lines inside code blocks and diff views.",
                                                true,
                                            )}
                                            <SettingRow
                                                label={t("Timestamp Format")}
                                                description={t(
                                                    "Clock display format for message and run timestamps.",
                                                )}
                                                control={
                                                    <Segmented
                                                        value={s.timestampFormat ?? "relative"}
                                                        options={[
                                                            {
                                                                value: "relative",
                                                                label: t("Relative"),
                                                            },
                                                            {
                                                                value: "absolute",
                                                                label: t("Absolute"),
                                                            },
                                                        ]}
                                                        onChange={(timestampFormat) =>
                                                            upd({ timestampFormat })
                                                        }
                                                    />
                                                }
                                            />
                                            {sw(
                                                "desktopNotifications",
                                                "Notifications",
                                                "Alert when a background run finishes or needs your approval.",
                                            )}
                                            {sw(
                                                "confirmDestructive",
                                                "Confirm before destructive actions",
                                                "Ask for confirmation before permanently deleting threads or projects.",
                                                true,
                                            )}
                                        </SectionCard>
                                    </>
                                )}

                                {activeTab === "prompts" && (
                                    <PromptsPanel
                                        ui={ui.prompts}
                                        setUi={setPrompts}
                                        projectId={scopedProjectId || undefined}
                                    />
                                )}
                                {activeTab === "providers" && (
                                    <ProviderEditor ui={ui.provider} setUi={setProvider} />
                                )}

                                {activeTab === "memory" && (
                                    <SectionCard
                                        title={t("Memory")}
                                        subtitle={`${filteredMemories.length} / ${ui.memories.length}`}
                                        actions={
                                            <Btn
                                                size="xs"
                                                icon={<RefreshIcon size={12} />}
                                                disabled={ui.loadingMemories}
                                                onClick={() => void loadAllMemories()}
                                            >
                                                {t("Refresh")}
                                            </Btn>
                                        }
                                    >
                                        <div className={styles.row}>
                                            <div className="h-grow">
                                                <SearchBox
                                                    value={ui.memQuery}
                                                    placeholder={t(
                                                        "Search memory keys, content, tags...",
                                                    )}
                                                    onChange={(memQuery) => patchUi({ memQuery })}
                                                />
                                            </div>
                                            <SelectMenu
                                                value={ui.memScopeFilter}
                                                ariaLabel={t("Scope")}
                                                options={[
                                                    { value: "all", label: t("All") },
                                                    { value: "global", label: t("Global") },
                                                    { value: "project", label: t("Project") },
                                                    { value: "session", label: t("Sessions") },
                                                    { value: "thread", label: t("Thread") },
                                                ]}
                                                onChange={(memScopeFilter) =>
                                                    patchUi({ memScopeFilter })
                                                }
                                            />
                                        </div>
                                        <div className={styles.settingsGrid2}>
                                            <SelectMenu
                                                value={ui.memScope}
                                                ariaLabel={t("Scope")}
                                                options={memScopeOptions}
                                                onChange={(memScope) => patchUi({ memScope })}
                                            />
                                            {ui.memScope === "project" &&
                                                !scopedProjectId &&
                                                projects.length > 0 && (
                                                    <SelectMenu
                                                        value={ui.memProjectId || projects[0]!.id}
                                                        ariaLabel={t("Project")}
                                                        options={projects.map((p) => ({
                                                            value: p.id,
                                                            label: p.name,
                                                        }))}
                                                        onChange={(memProjectId) =>
                                                            patchUi({ memProjectId })
                                                        }
                                                    />
                                                )}
                                            <Input
                                                placeholder={t("Tags (comma separated)")}
                                                value={ui.memTags}
                                                onChange={(e) =>
                                                    patchUi({ memTags: e.target.value })
                                                }
                                            />
                                            <Input
                                                placeholder={t("Key")}
                                                value={ui.memKey}
                                                onChange={(e) =>
                                                    patchUi({ memKey: e.target.value })
                                                }
                                            />
                                            <Input
                                                placeholder={t("Title")}
                                                value={ui.memTitle}
                                                onChange={(e) =>
                                                    patchUi({ memTitle: e.target.value })
                                                }
                                            />
                                        </div>
                                        <Textarea
                                            rows={2}
                                            placeholder={t("Details persisted for agents...")}
                                            value={ui.memContent}
                                            onChange={(e) =>
                                                patchUi({ memContent: e.target.value })
                                            }
                                        />
                                        <div className="h-between">
                                            {ui.memEditId ? (
                                                <Btn
                                                    size="xs"
                                                    variant="ghost"
                                                    onClick={() =>
                                                        patchUi({
                                                            memEditId: undefined,
                                                            memKey: "",
                                                            memTitle: "",
                                                            memContent: "",
                                                            memTags: "",
                                                        })
                                                    }
                                                >
                                                    {t("Cancel")}
                                                </Btn>
                                            ) : (
                                                <span />
                                            )}
                                            <Btn size="xs" variant="primary" onClick={saveMemory}>
                                                {t("Save Memory")}
                                            </Btn>
                                        </div>
                                        {ui.loadingMemories && ui.memories.length === 0 ? (
                                            <div className={styles.muted}>{t("Loading...")}</div>
                                        ) : filteredMemories.length === 0 ? (
                                            <div className={styles.muted}>
                                                {t("No saved memories match this filter.")}
                                            </div>
                                        ) : (
                                            filteredMemories.map((m) => {
                                                const proj = m.projectId
                                                    ? state.server.projects[m.projectId]
                                                    : undefined;
                                                return (
                                                    <div key={m.id} className={styles.itemCard}>
                                                        <div className={styles.itemHead}>
                                                            <span
                                                                className={styles.row}
                                                                style={{
                                                                    flexWrap: "wrap",
                                                                    minWidth: 0,
                                                                }}
                                                            >
                                                                <strong>{m.title}</strong>
                                                                <Tag mono>{m.key}</Tag>
                                                                <Tag
                                                                    variant={
                                                                        m.scope === "global"
                                                                            ? "violet"
                                                                            : m.scope === "project"
                                                                              ? "blue"
                                                                              : "emerald"
                                                                    }
                                                                >
                                                                    {t(SCOPE_LABELS[m.scope])}
                                                                </Tag>
                                                                {proj && <Tag>{proj.name}</Tag>}
                                                            </span>
                                                            <div className={styles.row}>
                                                                <Btn
                                                                    size="xs"
                                                                    variant="ghost"
                                                                    onClick={() =>
                                                                        patchUi({
                                                                            memEditId: m.id,
                                                                            memScope: m.scope,
                                                                            memProjectId:
                                                                                m.projectId ?? "",
                                                                            memKey: m.key,
                                                                            memTitle: m.title,
                                                                            memContent: m.content,
                                                                            memTags: (
                                                                                m.tags ?? []
                                                                            ).join(", "),
                                                                        })
                                                                    }
                                                                >
                                                                    {t("Edit")}
                                                                </Btn>
                                                                <ConfirmButton
                                                                    iconOnly
                                                                    onConfirm={() =>
                                                                        void run(async () => {
                                                                            await client.memory.delete(
                                                                                {
                                                                                    memoryId: m.id,
                                                                                },
                                                                            );
                                                                            patchUi({
                                                                                memories:
                                                                                    ui.memories.filter(
                                                                                        (x) =>
                                                                                            x.id !==
                                                                                            m.id,
                                                                                    ),
                                                                            });
                                                                        })
                                                                    }
                                                                />
                                                            </div>
                                                        </div>
                                                        <div className={styles.muted}>
                                                            {m.content}
                                                        </div>
                                                        {m.tags && m.tags.length > 0 && (
                                                            <div
                                                                className={styles.row}
                                                                style={{ flexWrap: "wrap", gap: 4 }}
                                                            >
                                                                {m.tags.map((tg) => (
                                                                    <Tag key={tg}>#{tg}</Tag>
                                                                ))}
                                                            </div>
                                                        )}
                                                    </div>
                                                );
                                            })
                                        )}
                                    </SectionCard>
                                )}

                                {activeTab === "automation" && (
                                    <>
                                        <SectionCard
                                            title={t("Messaging Bots & Webhooks")}
                                            subtitle={t(
                                                "Configure Bot Sessions, triggers, Telegram, Feishu, Discord, and webhook channels in the dedicated Bots view.",
                                            )}
                                            actions={
                                                <Btn
                                                    size="xs"
                                                    variant="primary"
                                                    icon={<BotIcon size={13} />}
                                                    onClick={() => (
                                                        client.navigate({ view: "bots" }),
                                                        onClose()
                                                    )}
                                                >
                                                    {t("Manage Bots →")}
                                                </Btn>
                                            }
                                        >
                                            <div className={styles.muted}>
                                                {t(
                                                    "Manage triggers and autonomous schedules across sessions.",
                                                )}
                                            </div>
                                        </SectionCard>

                                        <SectionCard title={t("Add Trigger")}>
                                            <div className={styles.settingsGrid2}>
                                                <Field label={t("Target Session")}>
                                                    <SelectMenu
                                                        className={styles.settingsFullSelect}
                                                        value={
                                                            ui.trigSessionId ||
                                                            sessions[0]?.id ||
                                                            ""
                                                        }
                                                        ariaLabel={t("Target Session")}
                                                        options={sessions.map((x) => ({
                                                            value: x.id,
                                                            label: x.title,
                                                        }))}
                                                        onChange={(trigSessionId) =>
                                                            patchUi({ trigSessionId })
                                                        }
                                                    />
                                                </Field>
                                                <Field label={t("Label")}>
                                                    <Input
                                                        value={ui.trigName}
                                                        placeholder={t("Morning Check")}
                                                        onChange={(e) =>
                                                            patchUi({ trigName: e.target.value })
                                                        }
                                                    />
                                                </Field>
                                                <Field label={t("Schedule")}>
                                                    <Segmented
                                                        value={ui.trigKind}
                                                        options={[
                                                            { value: "cron", label: t("Cron") },
                                                            {
                                                                value: "interval",
                                                                label: t("Delay"),
                                                            },
                                                            { value: "event", label: t("Event") },
                                                            {
                                                                value: "callback",
                                                                label: t("HTTP Callback"),
                                                            },
                                                        ]}
                                                        onChange={(trigKind) =>
                                                            patchUi({ trigKind })
                                                        }
                                                    />
                                                </Field>
                                                {ui.trigKind === "cron" && (
                                                    <Field label={t("Cron Expression")}>
                                                        <Input
                                                            value={ui.trigCron}
                                                            onChange={(e) =>
                                                                patchUi({
                                                                    trigCron: e.target.value,
                                                                })
                                                            }
                                                        />
                                                    </Field>
                                                )}
                                                {ui.trigKind === "interval" && (
                                                    <Field
                                                        label={`${t("Delay")} (${t("minutes")})`}
                                                    >
                                                        <Input
                                                            type="number"
                                                            value={ui.trigIntervalMin}
                                                            onChange={(e) =>
                                                                patchUi({
                                                                    trigIntervalMin: e.target.value,
                                                                })
                                                            }
                                                        />
                                                    </Field>
                                                )}
                                                {ui.trigKind === "event" && (
                                                    <Field label={t("Event")}>
                                                        <Input
                                                            value={ui.trigEvent}
                                                            onChange={(e) =>
                                                                patchUi({
                                                                    trigEvent: e.target.value,
                                                                })
                                                            }
                                                        />
                                                    </Field>
                                                )}
                                            </div>
                                            <Textarea
                                                rows={2}
                                                placeholder={t(
                                                    "Prompt injected when trigger fires...",
                                                )}
                                                value={ui.trigPrompt}
                                                onChange={(e) =>
                                                    patchUi({ trigPrompt: e.target.value })
                                                }
                                            />
                                            <div className="h-between">
                                                <Switch
                                                    checked={ui.trigIsolated}
                                                    label={t("Isolated branch per fire")}
                                                    onChange={(trigIsolated) =>
                                                        patchUi({ trigIsolated })
                                                    }
                                                />
                                                <Btn
                                                    size="xs"
                                                    variant="primary"
                                                    onClick={createTrigger}
                                                >
                                                    {t("Create Trigger")}
                                                </Btn>
                                            </div>
                                            {ui.triggers.length === 0 ? (
                                                <div className={styles.muted}>
                                                    {t("No triggers configured yet.")}
                                                </div>
                                            ) : (
                                                ui.triggers.map((tr) => (
                                                    <div key={tr.id} className={styles.itemCard}>
                                                        <div className={styles.itemHead}>
                                                            <span className={styles.row}>
                                                                <strong>{tr.name}</strong>
                                                                <Tag>{tr.kind}</Tag>
                                                                {tr.cronExpression && (
                                                                    <code className={styles.muted}>
                                                                        {tr.cronExpression}
                                                                    </code>
                                                                )}
                                                            </span>
                                                            <div className={styles.row}>
                                                                <Switch
                                                                    checked={tr.enabled}
                                                                    ariaLabel={tr.name}
                                                                    onChange={(en) =>
                                                                        toggleTrig(tr, en)
                                                                    }
                                                                />
                                                                <IconBtn
                                                                    label={t("Fire Now")}
                                                                    onClick={() =>
                                                                        void run(() =>
                                                                            client.automation.fireTrigger(
                                                                                {
                                                                                    triggerId:
                                                                                        tr.id,
                                                                                },
                                                                            ),
                                                                        )
                                                                    }
                                                                >
                                                                    <PlayIcon size={12} />
                                                                </IconBtn>
                                                                <ConfirmButton
                                                                    iconOnly
                                                                    onConfirm={() => delTrig(tr.id)}
                                                                />
                                                            </div>
                                                        </div>
                                                        <div className={styles.muted}>
                                                            {tr.prompt}
                                                        </div>
                                                    </div>
                                                ))
                                            )}
                                        </SectionCard>
                                    </>
                                )}

                                {activeTab === "environments" && (
                                    <>
                                        <SectionCard
                                            title={t("Connection Supervisor")}
                                            actions={
                                                <div className={styles.row}>
                                                    <Btn
                                                        size="xs"
                                                        icon={<RefreshIcon size={12} />}
                                                        disabled={ui.loadingInstances}
                                                        onClick={() => void loadInstances()}
                                                    >
                                                        {t("Probe")}
                                                    </Btn>
                                                    <Btn
                                                        size="xs"
                                                        onClick={() =>
                                                            void run(() => client.sync.bootstrap())
                                                        }
                                                    >
                                                        {t("Resync")}
                                                    </Btn>
                                                </div>
                                            }
                                        >
                                            <div className={styles.itemHead}>
                                                <span className={styles.row}>
                                                    <Dot status={connDot} />
                                                    <strong>{t("DevShell /rpc Transport")}</strong>
                                                    <Tag
                                                        variant={
                                                            state.server.connectionState ===
                                                            "connected"
                                                                ? "emerald"
                                                                : "amber"
                                                        }
                                                    >
                                                        {state.server.connectionState}
                                                    </Tag>
                                                </span>
                                            </div>
                                            <div className={`${styles.muted} h-mono`} dir="ltr">
                                                rev: {state.server.revision} · state:{" "}
                                                {state.server.connectionState}
                                                {state.server.lastError
                                                    ? ` · ${state.server.lastError}`
                                                    : ""}
                                            </div>
                                        </SectionCard>

                                        <SectionCard title={t("Control Local IPC Bridge")}>
                                            <div className={styles.itemHead}>
                                                <strong>{t("DevShell Control Daemon")}</strong>
                                                <Tag
                                                    variant={controlConnected ? "emerald" : "amber"}
                                                >
                                                    {t(
                                                        controlConnected
                                                            ? "Connected"
                                                            : "Standalone",
                                                    )}
                                                </Tag>
                                            </div>
                                        </SectionCard>

                                        <SectionCard
                                            title={t("DevShell Instances")}
                                            subtitle={`${readyCount}/${ui.instances.length} ${t("Ready")}`}
                                        >
                                            {ui.instances.length === 0 ? (
                                                <EmptyState
                                                    icon={<MonitorIcon size={18} />}
                                                    title={t(
                                                        "No DevShell worker instances reported.",
                                                    )}
                                                />
                                            ) : (
                                                ui.instances.map((inst) => (
                                                    <div
                                                        key={inst.name}
                                                        className={styles.itemCard}
                                                    >
                                                        <div className={styles.itemHead}>
                                                            <span className={styles.row}>
                                                                <Dot
                                                                    status={
                                                                        inst.ready
                                                                            ? "completed"
                                                                            : "failed"
                                                                    }
                                                                />
                                                                <MonitorIcon size={14} />
                                                                <strong
                                                                    className="h-mono"
                                                                    dir="ltr"
                                                                >
                                                                    {inst.name}
                                                                </strong>
                                                                <Tag mono>
                                                                    {inst.kind ??
                                                                        (inst.name === "local"
                                                                            ? "local"
                                                                            : "remote")}
                                                                </Tag>
                                                            </span>
                                                            <Tag
                                                                variant={
                                                                    inst.ready ? "emerald" : "rose"
                                                                }
                                                            >
                                                                {t(
                                                                    inst.ready
                                                                        ? "Ready"
                                                                        : "Offline",
                                                                )}
                                                            </Tag>
                                                        </div>
                                                        {inst.homeDirectory && (
                                                            <code className={styles.muted}>
                                                                {inst.homeDirectory}
                                                            </code>
                                                        )}
                                                    </div>
                                                ))
                                            )}
                                        </SectionCard>
                                    </>
                                )}

                                {activeTab === "projects" &&
                                    (projects.length === 0 ? (
                                        <EmptyState
                                            icon={<FolderIcon size={20} />}
                                            title={t("No projects registered yet.")}
                                        />
                                    ) : (
                                        <SectionCard
                                            title={t("Registered Projects ({count})", {
                                                count: projects.length,
                                            })}
                                            subtitle={t(
                                                "Select a project to configure its runtime defaults, instructions, permissions, and scripts.",
                                            )}
                                        >
                                            <div className={styles.projectsOverviewGrid}>
                                                {projects.map((p) => {
                                                    const ruleCount = Object.values(
                                                        state.server.permissionRules,
                                                    ).filter(
                                                        (r) =>
                                                            r.scope === "project" &&
                                                            r.projectId === p.id,
                                                    ).length;
                                                    return (
                                                        <button
                                                            key={p.id}
                                                            type="button"
                                                            className={styles.projectOverviewCard}
                                                            onClick={() => setScopedProject(p.id)}
                                                        >
                                                            <div
                                                                className={
                                                                    styles.projectOverviewCardHead
                                                                }
                                                            >
                                                                <Monogram
                                                                    name={p.name}
                                                                    seed={p.id}
                                                                />
                                                                <div
                                                                    className={
                                                                        styles.providerListText
                                                                    }
                                                                >
                                                                    <span
                                                                        className={
                                                                            styles.providerListName
                                                                        }
                                                                    >
                                                                        {p.name}
                                                                    </span>
                                                                    <span
                                                                        className={`${styles.providerListMeta} h-mono`}
                                                                        dir="ltr"
                                                                    >
                                                                        {p.instance}:{p.path}
                                                                    </span>
                                                                </div>
                                                            </div>
                                                            <div
                                                                className={
                                                                    styles.projectOverviewCardMeta
                                                                }
                                                            >
                                                                {p.defaults?.model && (
                                                                    <Tag mono>
                                                                        {p.defaults.model}
                                                                    </Tag>
                                                                )}
                                                                {p.worktreePolicy
                                                                    ?.enabledByDefault && (
                                                                    <Tag variant="blue">
                                                                        {t("Worktree")}
                                                                    </Tag>
                                                                )}
                                                                {ruleCount > 0 && (
                                                                    <Tag variant="violet">
                                                                        {t("{count} rules", {
                                                                            count: ruleCount,
                                                                        })}
                                                                    </Tag>
                                                                )}
                                                                {(p.attachedEnvironments?.length ??
                                                                    0) > 0 && (
                                                                    <Tag variant="amber">
                                                                        +
                                                                        {
                                                                            p.attachedEnvironments!
                                                                                .length
                                                                        }{" "}
                                                                        env
                                                                    </Tag>
                                                                )}
                                                            </div>
                                                        </button>
                                                    );
                                                })}
                                            </div>
                                        </SectionCard>
                                    ))}
                            </>
                        )}
                    </div>
                </div>
            </div>
        </Dialog>
    );
}
