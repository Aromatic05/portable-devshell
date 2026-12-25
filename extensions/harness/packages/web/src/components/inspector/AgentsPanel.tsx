import type {
    DriverStatusEntry,
    ExecutionMode,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useMemo, useState, type FormEvent } from "react";
import {
    buildThreadTree,
    flattenThreadTree,
    formatDriverLabel,
    getDriverBadgeVariant,
    getRunStateDotClass,
    isThreadActiveRunState,
} from "../../lib/format.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { GitBranchIcon, PlusIcon, StopIcon, TrashIcon, UsersIcon } from "../ui/Icons.js";
import { Input, Select, Textarea } from "../ui/Input.js";

export interface AgentsPanelProps {
    activeThread?: ThreadRecord;
    allThreads: readonly ThreadRecord[];
    drivers: readonly DriverStatusEntry[];
    onSelectThread: (threadId: string) => void;
    onAbortThread: (threadId: string) => void;
    onTerminateThread: (threadId: string) => void;
    onSpawnChild: (input: {
        parentThread: ThreadRecord;
        name: string;
        driverInstanceId?: string;
        task: string;
        worktree: boolean;
        executionMode: ExecutionMode;
    }) => void;
}

export function AgentsPanel({
    activeThread,
    allThreads,
    drivers,
    onSelectThread,
    onAbortThread,
    onTerminateThread,
    onSpawnChild,
}: AgentsPanelProps) {
    const [showSpawnForm, setShowSpawnForm] = useState(false);
    const [name, setName] = useState("");
    const [driverInstanceId, setDriverInstanceId] = useState(drivers[0]?.config.id ?? "");
    const [task, setTask] = useState("");
    const [worktree, setWorktree] = useState(false);
    const [executionMode, setExecutionMode] = useState<ExecutionMode>("local-hybrid");

    const sessionNodes = useMemo(() => {
        if (activeThread === undefined) {
            return [];
        }
        const family = allThreads.filter((thread) => thread.sid === activeThread.sid);
        return flattenThreadTree(buildThreadTree(family));
    }, [activeThread, allThreads]);

    if (activeThread === undefined) {
        return (
            <div className="empty-panel-state">
                <UsersIcon size={18} />
                <span>Select a session thread to view its agent family tree.</span>
            </div>
        );
    }

    const handleSubmit = (event: FormEvent): void => {
        event.preventDefault();
        const trimmedName = name.trim();
        if (trimmedName.length === 0) {
            return;
        }
        onSpawnChild({
            parentThread: activeThread,
            name: trimmedName,
            driverInstanceId: driverInstanceId.length > 0 ? driverInstanceId : undefined,
            task: task.trim(),
            worktree,
            executionMode,
        });
        setName("");
        setTask("");
        setShowSpawnForm(false);
    };

    return (
        <>
            <div className="panel-card-header">
                <div>
                    <h3 className="panel-section-title">Session Family</h3>
                    <div
                        className="mono"
                        dir="ltr"
                        style={{ fontSize: 11.5, color: "var(--text-secondary)" }}
                    >
                        /{activeThread.sid} ({sessionNodes.length} agents)
                    </div>
                </div>
                <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => setShowSpawnForm((prev) => !prev)}
                >
                    <PlusIcon size={12} />
                    <span>{showSpawnForm ? "Close" : "Quick Spawn"}</span>
                </Button>
            </div>

            {showSpawnForm ? (
                <form className="panel-card" onSubmit={handleSubmit}>
                    <div className="form-field">
                        <label className="form-label" htmlFor="quick-spawn-name">
                            Child Name
                        </label>
                        <Input
                            id="quick-spawn-name"
                            size="sm"
                            placeholder="codex-review"
                            value={name}
                            onChange={(event) => setName(event.target.value)}
                            required
                        />
                    </div>
                    <div className="form-row">
                        <div className="form-field">
                            <label className="form-label" htmlFor="quick-spawn-driver">
                                Driver
                            </label>
                            <Select
                                id="quick-spawn-driver"
                                size="sm"
                                value={driverInstanceId}
                                onChange={(event) => setDriverInstanceId(event.target.value)}
                            >
                                {drivers.map((entry) => (
                                    <option key={entry.config.id} value={entry.config.id}>
                                        {entry.config.name}
                                    </option>
                                ))}
                            </Select>
                        </div>
                        <div className="form-field">
                            <label className="form-label" htmlFor="quick-spawn-mode">
                                Mode
                            </label>
                            <Select
                                id="quick-spawn-mode"
                                size="sm"
                                value={executionMode}
                                onChange={(event) =>
                                    setExecutionMode(event.target.value as ExecutionMode)
                                }
                            >
                                <option value="local-hybrid">local-hybrid</option>
                                <option value="devshell-strict">devshell-strict</option>
                            </Select>
                        </div>
                    </div>
                    <div className="form-field">
                        <label className="form-label" htmlFor="quick-spawn-task">
                            Initial Task
                        </label>
                        <Textarea
                            id="quick-spawn-task"
                            rows={2}
                            placeholder="Review diff and report edge cases..."
                            value={task}
                            onChange={(event) => setTask(event.target.value)}
                        />
                    </div>
                    <label className="form-checkbox">
                        <input
                            type="checkbox"
                            checked={worktree}
                            onChange={(event) => setWorktree(event.target.checked)}
                        />
                        <span>Isolate in Git worktree</span>
                    </label>
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                        <Button variant="primary" size="xs" type="submit">
                            Spawn Child
                        </Button>
                    </div>
                </form>
            ) : null}

            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {sessionNodes.map(({ thread, depth }) => {
                    const isCurrent = thread.id === activeThread.id;
                    const running = isThreadActiveRunState(thread.runState);
                    return (
                        <div
                            key={thread.id}
                            className="panel-card"
                            style={{
                                marginLeft: depth * 12,
                                borderColor: isCurrent
                                    ? "var(--accent-blue-border)"
                                    : "var(--border-hairline)",
                            }}
                        >
                            <div className="panel-card-header">
                                <button
                                    type="button"
                                    className="path-segment-btn"
                                    style={{
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: 6,
                                        padding: 0,
                                        color: "var(--text-primary)",
                                        fontWeight: 600,
                                    }}
                                    dir="ltr"
                                    onClick={() => onSelectThread(thread.id)}
                                >
                                    <span className={getRunStateDotClass(thread.runState)} />
                                    <span>{thread.path}</span>
                                </button>
                                <Badge variant={getDriverBadgeVariant(thread.driverKind)} size="xs">
                                    {formatDriverLabel(thread.driverKind)}
                                </Badge>
                            </div>

                            <div
                                style={{
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: 6,
                                    flexWrap: "wrap",
                                }}
                            >
                                <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                                    <Badge variant="neutral" size="xs" mono>
                                        {thread.runState}
                                    </Badge>
                                    {thread.target.worktree !== undefined ? (
                                        <span className="thread-row-branch" dir="ltr">
                                            <GitBranchIcon size={10} />
                                            <span>{thread.target.worktree.branch}</span>
                                        </span>
                                    ) : null}
                                    {thread.pendingApprovalCount > 0 ? (
                                        <Badge variant="amber" size="xs">
                                            {thread.pendingApprovalCount} approval
                                        </Badge>
                                    ) : null}
                                </div>

                                <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                                    {running ? (
                                        <Button
                                            variant="warning"
                                            size="xs"
                                            onClick={() => onAbortThread(thread.id)}
                                        >
                                            <StopIcon size={10} />
                                            <span>Interrupt</span>
                                        </Button>
                                    ) : null}
                                    {thread.lifecycle === "alive" &&
                                    thread.parentThreadId !== undefined ? (
                                        <Button
                                            variant="danger"
                                            size="xs"
                                            aria-label={`Terminate ${thread.path}`}
                                            onClick={() => onTerminateThread(thread.id)}
                                        >
                                            <TrashIcon size={11} />
                                        </Button>
                                    ) : null}
                                </div>
                            </div>
                        </div>
                    );
                })}
            </div>
        </>
    );
}
