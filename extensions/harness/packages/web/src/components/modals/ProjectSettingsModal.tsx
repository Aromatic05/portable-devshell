import type {
    DriverStatusEntry,
    InstanceStatusEntry,
    MemoryRecord,
    MemoryScope,
    ProjectRecord,
    ProjectScriptRecord,
    ScheduleRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState } from "react";
import { getMonogramTone, getProjectMonogram } from "../../lib/format.js";
import "../../styles/settings.css";
import { Dialog } from "../ui/Dialog.js";
import type { PopoverMenuOption } from "../ui/PopoverMenu.js";
import {
    ProjectSettingsEditor,
    type ProjectSettingsSectionId,
    type ProjectSettingsSubTab,
    type ProjectUpdatePayload,
    type ScheduleUpsertPayload,
} from "./ProjectSettingsEditor.js";
import {
    buildProjectNavGroups,
    buildProjectSettingsSearchEntries,
    scrollAndHighlightSettingTarget,
    SettingsLeftRail,
    SettingsScopeSentenceBar,
    type SettingsSearchEntry,
} from "./SettingsModal.js";

export interface ProjectSettingsModalProps {
    open: boolean;
    project?: ProjectRecord;
    projects?: readonly ProjectRecord[];
    initialSubTab?: ProjectSettingsSubTab;
    drivers: readonly DriverStatusEntry[];
    instances: readonly InstanceStatusEntry[];
    memories: readonly MemoryRecord[];
    schedules: readonly ScheduleRecord[];
    onClose: () => void;
    onSelectProject?: (projectId: string) => void;
    onUpdateProject: (payload: ProjectUpdatePayload) => Promise<void>;
    onDeleteProject: (projectId: string) => Promise<void>;
    onUpsertMemory: (input: {
        scope: MemoryScope;
        projectId?: string;
        key: string;
        title: string;
        content: string;
        tags: string[];
    }) => Promise<void>;
    onDeleteMemory: (memoryId: string) => Promise<void>;
    onUpsertSchedule: (input: ScheduleUpsertPayload) => Promise<void>;
    onDeleteSchedule: (scheduleId: string) => Promise<void>;
    onTriggerSchedule: (scheduleId: string) => Promise<void>;
    onRunScript: (script: ProjectScriptRecord) => void;
}

export function ProjectSettingsModal({
    open,
    project,
    projects,
    initialSubTab = "general",
    drivers,
    instances,
    memories,
    schedules,
    onClose,
    onSelectProject,
    onUpdateProject,
    onDeleteProject,
    onUpsertMemory,
    onDeleteMemory,
    onUpsertSchedule,
    onDeleteSchedule,
    onTriggerSchedule,
    onRunScript,
}: ProjectSettingsModalProps) {
    const [activeSection, setActiveSection] = useState<ProjectSettingsSectionId>(initialSubTab);
    const [selectedId, setSelectedId] = useState<string | undefined>(project?.id);

    useEffect(() => {
        if (open) {
            setActiveSection(initialSubTab);
            setSelectedId(project?.id);
        }
    }, [open, initialSubTab, project?.id]);

    const availableProjects = useMemo(() => {
        if (projects !== undefined && projects.length > 0) {
            return projects;
        }
        return project !== undefined ? [project] : [];
    }, [projects, project]);

    const activeProject =
        (selectedId !== undefined
            ? availableProjects.find((item) => item.id === selectedId)
            : undefined) ?? project;

    const navGroups = useMemo(() => {
        if (activeProject === undefined) {
            return [];
        }
        const memCount = memories.filter((m) => m.projectId === activeProject.id).length;
        const ruleCount = activeProject.approvalRules?.length ?? 0;
        const autoCount =
            schedules.filter((s) => s.projectId === activeProject.id).length +
            (activeProject.scripts?.length ?? 0);
        return buildProjectNavGroups(memCount, ruleCount, autoCount);
    }, [activeProject, memories, schedules]);

    const searchEntries = useMemo(
        () =>
            activeProject !== undefined
                ? buildProjectSettingsSearchEntries(activeProject.name)
                : [],
        [activeProject],
    );

    const scopeOptions = useMemo<PopoverMenuOption[]>(
        () =>
            availableProjects.map((item) => {
                const tone = getMonogramTone(item.name);
                return {
                    value: item.id,
                    label: item.name,
                    description: `${item.target.instance}:${item.target.path}`,
                    icon: (
                        <span className={`project-monogram project-monogram--${tone}`}>
                            {getProjectMonogram(item.name)}
                        </span>
                    ),
                };
            }),
        [availableProjects],
    );

    if (activeProject === undefined) {
        return null;
    }

    const matchedInstance = instances.find((i) => i.name === activeProject.target.instance);

    const handleSelectSearchEntry = (entry: SettingsSearchEntry): void => {
        if (entry.projectSection !== undefined) {
            setActiveSection(entry.projectSection);
        }
        scrollAndHighlightSettingTarget(entry.targetId);
    };

    return (
        <Dialog
            open={open}
            title={`Project Settings — ${activeProject.name}`}
            size="xl"
            bare
            className="settings-dialog"
            onClose={onClose}
        >
            {open ? (
                <div className="settings-layout" data-testid="project-settings-editor">
                    <SettingsLeftRail
                        open={open}
                        navGroups={navGroups}
                        activeItemId={activeSection}
                        searchEntries={searchEntries}
                        onSelectNavItem={(id) => setActiveSection(id as ProjectSettingsSectionId)}
                        onSelectSearchEntry={handleSelectSearchEntry}
                    />

                    <div className="settings-content">
                        <SettingsScopeSentenceBar
                            scopeValue={activeProject.id}
                            scopeLabel={activeProject.name}
                            scopeOptions={scopeOptions}
                            instanceLabel={activeProject.target.instance}
                            instanceReady={matchedInstance?.ready}
                            onChangeScope={
                                scopeOptions.length > 1
                                    ? (nextId) => {
                                          setSelectedId(nextId);
                                          onSelectProject?.(nextId);
                                      }
                                    : undefined
                            }
                            onClose={onClose}
                        />

                        <div className="settings-content-body">
                            <ProjectSettingsEditor
                                key={activeProject.id}
                                project={activeProject}
                                activeSection={activeSection}
                                omitTestId
                                drivers={drivers}
                                instances={instances}
                                memories={memories}
                                schedules={schedules}
                                onUpdateProject={onUpdateProject}
                                onDeleteProject={onDeleteProject}
                                onUpsertMemory={onUpsertMemory}
                                onDeleteMemory={onDeleteMemory}
                                onUpsertSchedule={onUpsertSchedule}
                                onDeleteSchedule={onDeleteSchedule}
                                onTriggerSchedule={onTriggerSchedule}
                                onRunScript={(script) => {
                                    onClose();
                                    onRunScript(script);
                                }}
                                onDeleted={onClose}
                            />
                        </div>
                    </div>
                </div>
            ) : null}
        </Dialog>
    );
}
