import type {
    DiffFileRecord,
    DriverStatusEntry,
    ProjectRecord,
    ProjectScriptRecord,
    ThreadRecord,
    TurnRecord,
} from "@portable-devshell/harness-contracts";
import { useMemo } from "react";
import {
    computeTokenUsageSummary,
    formatCompactNumber,
    formatDriverLabel,
} from "../../lib/format.js";
import {
    BotIcon,
    ChevronRightIcon,
    FileDiffIcon,
    FolderIcon,
    GitBranchIcon,
    MonitorIcon,
    PlayIcon,
    PlusIcon,
    ProviderGlyph,
    SettingsIcon,
    SparklesIcon,
} from "../ui/Icons.js";

export interface ThreadDetailsCardProps {
    open: boolean;
    activeThread?: ThreadRecord;
    activeProject?: ProjectRecord;
    allThreads: readonly ThreadRecord[];
    drivers: readonly DriverStatusEntry[];
    turns: readonly TurnRecord[];
    diffFiles: readonly DiffFileRecord[];
    onOpenProjectSettings: (projectId: string, tab?: "general" | "automation") => void;
    onOpenDiffSheet: () => void;
    onOpenSubagentsSheet: () => void;
    onRunScript: (script: ProjectScriptRecord) => void;
    onCompactContext: () => void;
}

const DEFAULT_CONTEXT_WINDOW = 200_000;

export function ThreadDetailsCard({
    open,
    activeThread,
    activeProject,
    allThreads,
    drivers,
    turns,
    diffFiles,
    onOpenProjectSettings,
    onOpenDiffSheet,
    onOpenSubagentsSheet,
    onRunScript,
    onCompactContext,
}: ThreadDetailsCardProps) {
    const tokenSummary = useMemo(() => computeTokenUsageSummary(turns), [turns]);

    const subagentCount = useMemo(() => {
        if (activeThread === undefined) {
            return 0;
        }
        return allThreads.filter(
            (t) => t.sid === activeThread.sid && t.parentThreadId !== undefined,
        ).length;
    }, [activeThread, allThreads]);

    const activeDriver = useMemo(
        () =>
            activeThread === undefined
                ? undefined
                : drivers.find((d) => d.config.id === activeThread.driverInstanceId),
        [activeThread, drivers],
    );

    if (!open || activeThread === undefined) {
        return null;
    }

    const totalAdd = diffFiles.reduce((sum, f) => sum + f.additions, 0);
    const totalDel = diffFiles.reduce((sum, f) => sum + f.deletions, 0);

    const modelName =
        activeThread.model ??
        activeDriver?.config.model ??
        formatDriverLabel(activeThread.driverKind);
    const modelDescriptor = activeDriver?.models?.find((m) => m.id === modelName);
    const contextWindow =
        activeThread.contextWindow ?? modelDescriptor?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    const usedTokens = activeThread.totalTokens ?? tokenSummary.totalTokens;
    const usagePct = Math.min(100, Math.round((usedTokens / Math.max(1, contextWindow)) * 100));
    const isNearLimit = usagePct >= 80;

    const scripts = activeProject?.scripts ?? [];
    const driverHint =
        activeDriver !== undefined
            ? `${activeDriver.config.name} ${activeDriver.config.command ?? ""}`
            : "";

    return (
        <aside
            className="thread-details-card"
            aria-label="Thread details"
            data-testid="thread-details-card"
        >
            {/* Block 1: Instance, Copy/Worktree, Project Settings & Scripts */}
            <div className="details-block">
                <div className="details-info-row" dir="ltr">
                    <MonitorIcon size={13} className="details-row-icon" />
                    <span className="details-row-text">{activeThread.target.instance}</span>
                    <span className="meta-dot">·</span>
                    <FolderIcon size={13} className="details-row-icon" />
                    <span className="details-row-text" title={activeThread.target.path}>
                        {activeThread.target.worktree !== undefined ? "Worktree" : "Local copy"}
                    </span>
                </div>

                {activeProject !== undefined ? (
                    <button
                        type="button"
                        className="details-action-row"
                        onClick={() => onOpenProjectSettings(activeProject.id, "general")}
                    >
                        <SettingsIcon size={13} className="details-row-icon" />
                        <span className="details-row-text">Project Settings</span>
                        <ChevronRightIcon size={12} className="details-row-chevron" />
                    </button>
                ) : null}

                {scripts.length > 0 ? (
                    <div className="details-scripts-list">
                        {scripts.slice(0, 4).map((script) => (
                            <button
                                key={script.id}
                                type="button"
                                className="details-action-row"
                                title={script.command}
                                onClick={() => onRunScript(script)}
                            >
                                <PlayIcon size={11} className="details-row-icon" />
                                <span className="details-row-text">{script.name}</span>
                                <span className="details-script-cmd mono" dir="ltr">
                                    {script.command}
                                </span>
                            </button>
                        ))}
                    </div>
                ) : activeProject !== undefined ? (
                    <button
                        type="button"
                        className="details-action-row details-action-row--muted"
                        onClick={() => onOpenProjectSettings(activeProject.id, "automation")}
                    >
                        <PlusIcon size={13} className="details-row-icon" />
                        <span className="details-row-text">Project Scripts</span>
                    </button>
                ) : null}
            </div>

            <div className="details-divider" />

            {/* Block 2: Git Branch & Changes */}
            <div className="details-block">
                <div className="details-info-row" dir="ltr">
                    <GitBranchIcon size={13} className="details-row-icon" />
                    <span className="details-row-text">
                        {activeThread.target.worktree?.branch ??
                            activeProject?.worktreeBaseRef ??
                            "main"}
                    </span>
                </div>

                <button type="button" className="details-action-row" onClick={onOpenDiffSheet}>
                    <FileDiffIcon size={13} className="details-row-icon" />
                    <span className="details-row-text">Changes</span>
                    <span className="diff-stats tabular-nums">
                        <span className="diff-add-stat">+{totalAdd}</span>
                        <span className="diff-del-stat">-{totalDel}</span>
                    </span>
                    <ChevronRightIcon size={12} className="details-row-chevron" />
                </button>
            </div>

            <div className="details-divider" />

            {/* Block 3: Driver/Model & Subagents */}
            <div className="details-block">
                <div className="details-info-row">
                    <ProviderGlyph
                        driver={activeThread.driverKind}
                        hint={driverHint}
                        accountTag={activeDriver?.config.accountTag}
                        size={14}
                    />
                    <span className="details-row-text">
                        {activeDriver?.config.name ?? formatDriverLabel(activeThread.driverKind)}
                        {modelName.length > 0 ? ` · ${modelName}` : ""}
                    </span>
                </div>

                {subagentCount > 0 ? (
                    <button
                        type="button"
                        className="details-action-row"
                        onClick={onOpenSubagentsSheet}
                    >
                        <BotIcon size={13} className="details-row-icon" />
                        <span className="details-row-text tabular-nums">
                            {subagentCount} {subagentCount === 1 ? "subagent" : "subagents"}
                        </span>
                        <ChevronRightIcon size={12} className="details-row-chevron" />
                    </button>
                ) : null}
            </div>

            <div className="details-divider" />

            {/* Block 4: Context Window Meter */}
            <div className="details-block">
                <div className="details-context-row">
                    <span className="details-context-label">Context</span>
                    <div className="details-context-bar" aria-hidden="true">
                        <div
                            className={`details-context-fill${isNearLimit ? " details-context-fill--warn" : ""}`}
                            style={{ width: `${usagePct}%` }}
                        />
                    </div>
                    <span className="details-context-val mono tabular-nums">
                        {formatCompactNumber(usedTokens)} / {formatCompactNumber(contextWindow)}
                    </span>
                </div>

                {isNearLimit ? (
                    <button
                        type="button"
                        className="details-compact-btn"
                        onClick={onCompactContext}
                    >
                        <SparklesIcon size={12} />
                        <span>Compact context (/compact)</span>
                    </button>
                ) : null}
            </div>
        </aside>
    );
}
