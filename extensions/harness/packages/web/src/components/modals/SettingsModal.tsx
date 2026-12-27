import type { HarnessClient, HarnessClientState } from "@portable-devshell/harness-client-runtime";
import { DEFAULT_GLOBAL_SETTINGS } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n.js";
import type { ThemeMode } from "../../lib/theme.js";
import "../../styles/settings.css";
import { Dialog } from "../ui/Dialog.js";
import * as Ic from "../ui/Icons.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import { Dot, IconBtn, MemoryManager, Monogram, useAsyncAction } from "../ui/Primitives.js";
import { ProjectSettingsEditor, type ProjectSettingsSectionId } from "./ProjectSettingsEditor.js";
import { AutomationPanel } from "./settings/AutomationPanel.js";
import { EnvironmentsPanel } from "./settings/EnvironmentsPanel.js";
import { GeneralSettingsPanel } from "./settings/GeneralSettingsPanel.js";
import { ProjectsOverviewPanel } from "./settings/ProjectsOverviewPanel.js";
import { PromptsPanel } from "./settings/PromptsPanel.js";
import { ProvidersPanel } from "./settings/ProvidersPanel.js";
import { SettingsLeftRail, type NavGroupDef } from "./settings/SettingsLeftRail.js";
import {
    ALL_SCOPE,
    buildSettingsSearchEntries,
    GLOBAL_KEYS,
    scrollAndHighlightTarget,
    type SearchEntry,
    type SettingsTabId,
} from "./settings/SettingsSearchIndex.js";

export type { SettingsTabId };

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
    const [selDriverId, setSelDriverId] = useState<string | undefined>(drivers[0]?.config.id);
    const [creatingProv, setCreatingProv] = useState(false);
    const [provDirty, setProvDirty] = useState(false);
    const [pendingAction, setPendingAction] = useState<(() => void) | undefined>();
    const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
    const gsAction = useAsyncAction();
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
            setPendingAction(undefined);
            setMobileSearchOpen(false);
        }
    }, [open, initialTab, initialProjectId, initialProjectSection]);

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

    const globalNavGroups = useMemo<NavGroupDef[]>(
        () => [
            [
                t("Workspace"),
                [
                    ["general", t("General"), <Ic.SettingsIcon size={15} />],
                    ["prompts", t("Prompts"), <Ic.SparklesIcon size={15} />],
                    ["providers", t("Providers"), <Ic.CpuIcon size={15} />, drivers.length],
                    ["memory", t("Memory"), <Ic.BrainIcon size={15} />, memories.length],
                    ["automation", t("Automation"), <Ic.BotIcon size={15} />, channels.length],
                    [
                        "environments",
                        t("Environments"),
                        <Ic.GlobeIcon size={15} />,
                        instances.length,
                    ],
                ],
            ],
            [
                t("Projects"),
                [["projects", t("Projects"), <Ic.FolderIcon size={15} />, projects.length]],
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
                    ["memory", t("Project Memory"), <Ic.BrainIcon size={15} />, memCount],
                    [
                        "permissions",
                        t("Permissions & ACL"),
                        <Ic.ShieldIcon size={15} />,
                        scopedProj.approvalRules?.length,
                    ],
                    [
                        "automation",
                        t("Project Scripts"),
                        <Ic.TerminalIcon size={15} />,
                        scopedProj.scripts?.length,
                    ],
                ],
            ],
            [
                t("Danger"),
                [["danger", t("Danger Zone"), <Ic.ShieldAlertIcon size={15} />, 0, true]],
            ],
        ];
    }, [scopedProj, memories, t]);

    const searchEntries = useMemo(
        () => buildSettingsSearchEntries(drivers, projects, scopedProj, t),
        [drivers, projects, scopedProj, t],
    );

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
        setScopedProjectId(next === ALL_SCOPE ? undefined : next);
        if (next !== ALL_SCOPE) setActiveProjSec("general");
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
    const switchGlobalTab = (tab: SettingsTabId) =>
        guard(() => {
            setCreatingProv(false);
            setScopedProjectId(undefined);
            setActiveTab(tab);
        });

    const renderBody = () => {
        if (isProjScoped)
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
        switch (activeTab) {
            case "general":
                return (
                    <GeneralSettingsPanel
                        gs={gs}
                        drivers={drivers}
                        hasMod={hasMod}
                        busy={gsAction.busy}
                        error={gsAction.error}
                        theme={p.theme}
                        onPatch={(patch) =>
                            void gsAction.run(() => client.updateGlobalSettings(patch))
                        }
                        onReset={() => void gsAction.run(() => client.resetGlobalSettings())}
                        onChangeTheme={p.onChangeTheme}
                    />
                );
            case "prompts":
                return (
                    <PromptsPanel
                        client={client}
                        gs={gs}
                        drivers={drivers}
                        projects={projects}
                        activeThread={p.activeThread}
                    />
                );
            case "projects":
                return (
                    <ProjectsOverviewPanel
                        projects={projects}
                        onSelect={(id) => {
                            setScopedProjectId(id);
                            setActiveProjSec("general");
                        }}
                    />
                );
            case "memory":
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
            case "automation":
                return <AutomationPanel channels={channels} onOpenBotsView={p.onOpenBotsView} />;
            case "environments":
                return (
                    <EnvironmentsPanel
                        state={state}
                        onProbe={() => void client.probeConnection()}
                        onResync={p.onResync}
                    />
                );
            default:
                return (
                    <ProvidersPanel
                        client={client}
                        onSafe={p.onSafe}
                        drivers={drivers}
                        selDrv={selDrv}
                        creatingProv={creatingProv}
                        pendingAction={pendingAction}
                        onAdd={() => guard(() => setCreatingProv(true))}
                        onSelectDriver={(id) => {
                            if (creatingProv || id !== selDrv?.config.id)
                                guard(() => {
                                    setCreatingProv(false);
                                    setSelDriverId(id);
                                });
                        }}
                        onCancelCreate={() => {
                            setCreatingProv(false);
                            setProvDirty(false);
                        }}
                        onDirtyChange={setProvDirty}
                        onDismissPending={() => setPendingAction(undefined)}
                        onConfirmPending={() => {
                            const fn = pendingAction;
                            setPendingAction(undefined);
                            setProvDirty(false);
                            fn?.();
                        }}
                    />
                );
        }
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
                        else if (id !== activeTab) switchGlobalTab(id as SettingsTabId);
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
                                onClick={() => switchGlobalTab("environments")}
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
