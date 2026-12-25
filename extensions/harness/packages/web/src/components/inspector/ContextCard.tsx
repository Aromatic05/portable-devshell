import type {
    DiffCommentRecord,
    DiffFileRecord,
    ThreadRecord,
    TurnRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo } from "react";
import {
    buildThreadTree,
    computeTokenUsageSummary,
    flattenThreadTree,
    formatCompactNumber,
    formatDriverLabel,
    getRunStateDotClass,
    isThreadActiveRunState,
} from "../../lib/format.js";
import { Button } from "../ui/Button.js";
import { GitBranchIcon, MonitorIcon, PlusIcon, StopIcon, TrashIcon, XIcon } from "../ui/Icons.js";
import { DiffPanel } from "./DiffPanel.js";

export interface ContextCardProps {
    open: boolean;
    activeThread?: ThreadRecord;
    allThreads: readonly ThreadRecord[];
    turns: readonly TurnRecord[];
    diffFiles: readonly DiffFileRecord[];
    diffComments: readonly DiffCommentRecord[];
    onClose: () => void;
    onSelectThread: (threadId: string) => void;
    onOpenSpawnModal: () => void;
    onAbortThread: (threadId: string) => void;
    onTerminateThread: (threadId: string) => void;
    onAddDiffComment: (
        threadId: string,
        filePath: string,
        line: number,
        body: string,
        sendToAgent: boolean,
    ) => void;
}

const CONTEXT_WINDOW_REFERENCE = 200_000;

export function ContextCard({
    open,
    activeThread,
    allThreads,
    turns,
    diffFiles,
    diffComments,
    onClose,
    onSelectThread,
    onOpenSpawnModal,
    onAbortThread,
    onTerminateThread,
    onAddDiffComment,
}: ContextCardProps) {
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const handleKeyDown = (event: KeyboardEvent): void => {
            if (event.isComposing || event.keyCode === 229) {
                return;
            }
            if (event.key === "Escape") {
                if (typeof window !== "undefined" && window.innerWidth <= 1180) {
                    onClose();
                }
            }
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [open, onClose]);

    const sessionNodes = useMemo(() => {
        if (activeThread === undefined) {
            return [];
        }
        const family = allThreads.filter((thread) => thread.sid === activeThread.sid);
        return flattenThreadTree(buildThreadTree(family));
    }, [activeThread, allThreads]);

    const tokenSummary = useMemo(() => computeTokenUsageSummary(turns), [turns]);
    const usagePercent = Math.min(
        100,
        Math.round((tokenSummary.totalTokens / CONTEXT_WINDOW_REFERENCE) * 100),
    );

    if (!open) {
        return null;
    }

    const totalAdd = diffFiles.reduce((sum, f) => sum + f.additions, 0);
    const totalDel = diffFiles.reduce((sum, f) => sum + f.deletions, 0);

    return (
        <>
            <div
                className="drawer-backdrop drawer-backdrop--context"
                role="presentation"
                data-testid="context-backdrop"
                onClick={onClose}
            />

            <aside className="context-card-rail" aria-label="Session context">
                <div className="context-card">
                    <div className="context-card-header">
                        <span className="context-card-title">Context</span>
                        <Button
                            variant="ghost"
                            size="icon"
                            aria-label="Close context card"
                            title="Close context card"
                            onClick={onClose}
                        >
                            <XIcon size={15} />
                        </Button>
                    </div>

                    <div className="context-card-body">
                        {activeThread !== undefined ? (
                            <section className="context-section">
                                <div className="context-env-row" dir="ltr">
                                    <span className="context-env-chip">
                                        <MonitorIcon size={12} />
                                        <span>{activeThread.target.instance}</span>
                                    </span>
                                    {activeThread.target.worktree !== undefined ? (
                                        <span className="context-env-chip">
                                            <GitBranchIcon size={11} />
                                            <span>{activeThread.target.worktree.branch}</span>
                                        </span>
                                    ) : null}
                                </div>
                                <div
                                    className="context-path-caption mono"
                                    dir="ltr"
                                    title={activeThread.target.path}
                                >
                                    {activeThread.target.path}
                                </div>

                                <div className="context-usage">
                                    <div className="context-usage-row">
                                        <span className="context-usage-label">Tokens</span>
                                        <span className="context-usage-value mono">
                                            {tokenSummary.totalTokens > 0
                                                ? `${formatCompactNumber(tokenSummary.totalTokens)} (${formatCompactNumber(tokenSummary.inputTokens)} in · ${formatCompactNumber(tokenSummary.outputTokens)} out)`
                                                : "0 tokens"}
                                        </span>
                                    </div>
                                    <div className="context-usage-bar" aria-hidden="true">
                                        <div
                                            className="context-usage-fill"
                                            style={{ width: `${usagePercent}%` }}
                                        />
                                    </div>
                                </div>
                            </section>
                        ) : null}

                        {activeThread !== undefined && sessionNodes.length > 1 ? (
                            <section className="context-section">
                                <div className="context-section-head">
                                    <h3 className="context-section-title">
                                        Subagents ({sessionNodes.length})
                                    </h3>
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        aria-label="Spawn subagent"
                                        title="Spawn subagent"
                                        onClick={onOpenSpawnModal}
                                    >
                                        <PlusIcon size={14} />
                                    </Button>
                                </div>

                                <div className="context-subagent-list">
                                    {sessionNodes.map(({ thread, depth }) => {
                                        const isCurrent = thread.id === activeThread.id;
                                        const running = isThreadActiveRunState(thread.runState);
                                        return (
                                            <div
                                                key={thread.id}
                                                className={`context-subagent-row${isCurrent ? " context-subagent-row--active" : ""}`}
                                                style={{ paddingLeft: 8 + depth * 12 }}
                                            >
                                                <button
                                                    type="button"
                                                    className="context-subagent-btn"
                                                    dir="ltr"
                                                    onClick={() => onSelectThread(thread.id)}
                                                >
                                                    <span
                                                        className={getRunStateDotClass(
                                                            thread.runState,
                                                        )}
                                                    />
                                                    <span className="context-subagent-path mono">
                                                        {thread.path}
                                                    </span>
                                                    <span className="context-subagent-driver">
                                                        {formatDriverLabel(thread.driverKind)}
                                                    </span>
                                                </button>

                                                <div className="context-subagent-actions">
                                                    {running ? (
                                                        <Button
                                                            variant="ghost"
                                                            size="icon"
                                                            aria-label={`Interrupt ${thread.path}`}
                                                            title={`Interrupt ${thread.path}`}
                                                            onClick={() => onAbortThread(thread.id)}
                                                        >
                                                            <StopIcon size={11} />
                                                        </Button>
                                                    ) : null}
                                                    {thread.lifecycle === "alive" &&
                                                    thread.parentThreadId !== undefined ? (
                                                        <Button
                                                            variant="ghost"
                                                            size="icon"
                                                            aria-label={`Terminate ${thread.path}`}
                                                            title={`Terminate ${thread.path}`}
                                                            onClick={() =>
                                                                onTerminateThread(thread.id)
                                                            }
                                                        >
                                                            <TrashIcon size={12} />
                                                        </Button>
                                                    ) : null}
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            </section>
                        ) : null}

                        <section className="context-section context-section--grow">
                            <div className="context-section-head">
                                <h3 className="context-section-title">
                                    Changes{diffFiles.length > 0 ? ` (${diffFiles.length})` : ""}
                                </h3>
                                {diffFiles.length > 0 ? (
                                    <span className="diff-stats">
                                        <span className="diff-add-stat">+{totalAdd}</span>
                                        <span className="diff-del-stat">-{totalDel}</span>
                                    </span>
                                ) : null}
                            </div>

                            <DiffPanel
                                threadId={activeThread?.id}
                                files={diffFiles}
                                comments={diffComments}
                                onAddComment={onAddDiffComment}
                            />
                        </section>
                    </div>
                </div>
            </aside>
        </>
    );
}
