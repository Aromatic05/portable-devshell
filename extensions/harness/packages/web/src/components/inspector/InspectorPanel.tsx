import type {
    ChannelAdapterStatus,
    DiffCommentRecord,
    DiffFileRecord,
    DriverStatusEntry,
    ExecutionMode,
    InstanceStatusEntry,
    MemoryRecord,
    MemoryScope,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { BrainIcon, FileDiffIcon, ServerIcon, UsersIcon } from "../ui/Icons.js";
import { Tabs, type TabOption } from "../ui/Tabs.js";
import { AgentsPanel } from "./AgentsPanel.js";
import { DiffPanel } from "./DiffPanel.js";
import { MemoryPanel } from "./MemoryPanel.js";
import { SystemPanel } from "./SystemPanel.js";

export type InspectorTabId = "diff" | "agents" | "memory" | "system";

export interface InspectorPanelProps {
    activeTab: InspectorTabId;
    onChangeTab: (tab: InspectorTabId) => void;
    activeThread?: ThreadRecord;
    allThreads: readonly ThreadRecord[];
    diffFiles: readonly DiffFileRecord[];
    diffComments: readonly DiffCommentRecord[];
    memories: readonly MemoryRecord[];
    drivers: readonly DriverStatusEntry[];
    instances: readonly InstanceStatusEntry[];
    channels: readonly ChannelAdapterStatus[];
    controlConnected: boolean;
    onSelectThread: (threadId: string) => void;
    onAbortThread: (threadId: string) => void;
    onTerminateThread: (threadId: string) => void;
    onAddDiffComment: (
        threadId: string,
        filePath: string,
        line: number,
        body: string,
        sendToAgent: boolean,
    ) => void;
    onSpawnChild: (input: {
        parentThread: ThreadRecord;
        name: string;
        driverInstanceId?: string;
        task: string;
        worktree: boolean;
        executionMode: ExecutionMode;
    }) => void;
    onUpsertMemory: (input: {
        scope: MemoryScope;
        projectId?: string;
        threadId?: string;
        key: string;
        title: string;
        content: string;
        tags: string[];
        sourceThreadPath?: string;
    }) => void;
    onDeleteMemory: (memoryId: string) => void;
}

export function InspectorPanel({
    activeTab,
    onChangeTab,
    activeThread,
    allThreads,
    diffFiles,
    diffComments,
    memories,
    drivers,
    instances,
    channels,
    controlConnected,
    onSelectThread,
    onAbortThread,
    onTerminateThread,
    onAddDiffComment,
    onSpawnChild,
    onUpsertMemory,
    onDeleteMemory,
}: InspectorPanelProps) {
    const familyCount =
        activeThread === undefined
            ? 0
            : allThreads.filter((thread) => thread.sid === activeThread.sid).length;

    const tabs: TabOption<InspectorTabId>[] = [
        { id: "diff", label: "Diff", icon: <FileDiffIcon size={13} />, count: diffFiles.length },
        { id: "agents", label: "Agents", icon: <UsersIcon size={13} />, count: familyCount },
        { id: "memory", label: "Memory", icon: <BrainIcon size={13} />, count: memories.length },
        { id: "system", label: "System", icon: <ServerIcon size={13} />, count: drivers.length },
    ];

    return (
        <aside className="inspector-panel" aria-label="Workspace inspector">
            <Tabs tabs={tabs} value={activeTab} onChange={onChangeTab} />
            <div className="inspector-body" role="tabpanel">
                {activeTab === "diff" ? (
                    <DiffPanel
                        threadId={activeThread?.id}
                        files={diffFiles}
                        comments={diffComments}
                        onAddComment={onAddDiffComment}
                    />
                ) : null}

                {activeTab === "agents" ? (
                    <AgentsPanel
                        activeThread={activeThread}
                        allThreads={allThreads}
                        drivers={drivers}
                        onSelectThread={onSelectThread}
                        onAbortThread={onAbortThread}
                        onTerminateThread={onTerminateThread}
                        onSpawnChild={onSpawnChild}
                    />
                ) : null}

                {activeTab === "memory" ? (
                    <MemoryPanel
                        memories={memories}
                        activeThread={activeThread}
                        onUpsertMemory={onUpsertMemory}
                        onDeleteMemory={onDeleteMemory}
                    />
                ) : null}

                {activeTab === "system" ? (
                    <SystemPanel
                        drivers={drivers}
                        instances={instances}
                        channels={channels}
                        controlConnected={controlConnected}
                    />
                ) : null}
            </div>
        </aside>
    );
}
