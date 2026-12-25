import type {
    DriverStatusEntry,
    InstanceStatusEntry,
    MemoryRecord,
    MemoryScope,
    ProjectRecord,
    ProjectScriptRecord,
    ScheduleRecord,
} from "@portable-devshell/harness-contracts";
import { Dialog } from "../ui/Dialog.js";
import {
    ProjectSettingsEditor,
    type ProjectSettingsSubTab,
    type ProjectUpdatePayload,
    type ScheduleUpsertPayload,
} from "./ProjectSettingsEditor.js";

export interface ProjectSettingsModalProps {
    open: boolean;
    project?: ProjectRecord;
    initialSubTab?: ProjectSettingsSubTab;
    drivers: readonly DriverStatusEntry[];
    instances: readonly InstanceStatusEntry[];
    memories: readonly MemoryRecord[];
    schedules: readonly ScheduleRecord[];
    onClose: () => void;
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
    initialSubTab,
    drivers,
    instances,
    memories,
    schedules,
    onClose,
    onUpdateProject,
    onDeleteProject,
    onUpsertMemory,
    onDeleteMemory,
    onUpsertSchedule,
    onDeleteSchedule,
    onTriggerSchedule,
    onRunScript,
}: ProjectSettingsModalProps) {
    if (project === undefined) {
        return null;
    }
    return (
        <Dialog
            open={open}
            title={`Project Settings — ${project.name}`}
            size="lg"
            onClose={onClose}
        >
            <ProjectSettingsEditor
                project={project}
                initialSubTab={initialSubTab}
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
        </Dialog>
    );
}
