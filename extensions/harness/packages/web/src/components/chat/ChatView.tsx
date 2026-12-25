import type { ConnectionState, ThreadDetailState } from "@portable-devshell/harness-client-runtime";
import type {
    ApprovalDecision,
    ApprovalRecord,
    DriverKind,
    DriverStatusEntry,
    ExecutionMode,
    InteractMode,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback.js";
import {
    formatDriverLabel,
    getDriverBadgeVariant,
    isThreadActiveRunState,
} from "../../lib/format.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import {
    GitBranchIcon,
    MenuIcon,
    PanelRightIcon,
    PlusIcon,
    StopIcon,
    TerminalIcon,
} from "../ui/Icons.js";
import { Select } from "../ui/Input.js";
import { ChatComposer } from "./ChatComposer.js";
import { ComposerBanner } from "./ComposerBanner.js";
import { StepItemView } from "./StepItemView.js";

export interface ChatViewProps {
    connectionState: ConnectionState;
    connectionError?: string;
    activeThread?: ThreadRecord;
    threadDetail?: ThreadDetailState;
    allThreads: readonly ThreadRecord[];
    drivers: readonly DriverStatusEntry[];
    pendingApprovals: readonly ApprovalRecord[];
    inspectorOpen: boolean;
    diffCount: number;
    onSelectThread: (threadId: string) => void;
    onSendMessage: (
        threadId: string,
        message: string,
        mode: InteractMode,
        executionMode: ExecutionMode,
    ) => void;
    onAbortThread: (threadId: string) => void;
    onSwitchDriver: (threadId: string, driverInstanceId: string) => void;
    onResolveApproval: (approvalId: string, decision: ApprovalDecision) => void;
    onResync: () => void;
    onOpenSpawnModal: () => void;
    onQuickLaunchDriver: (driverKind: DriverKind, driverInstanceId?: string) => void;
    onToggleInspector: () => void;
    onOpenDiffTab: () => void;
    onToggleMobileSidebar: () => void;
}

interface LaunchCardDescriptor {
    kind: DriverKind;
    title: string;
    subtitle: string;
}

const LAUNCH_CARDS: readonly LaunchCardDescriptor[] = [
    {
        kind: "native",
        title: "Native Harness",
        subtitle:
            "First-party multi-protocol engine with ContextCompiler, live steer, and native MCP.",
    },
    {
        kind: "claude",
        title: "Claude Code",
        subtitle:
            "Official Claude Code CLI with Per-Thread Scoped MCP Bridge and unified approvals.",
    },
    {
        kind: "codex",
        title: "Codex",
        subtitle:
            "Codex app-server driver with worktree isolation, diff checkpoints, and cross-agent collab.",
    },
    {
        kind: "acp",
        title: "Generic ACP",
        subtitle:
            "Strict Agent Client Protocol bridge for OpenCode, Gemini CLI, and custom ACP agents.",
    },
];

export function ChatView({
    connectionState,
    connectionError,
    activeThread,
    threadDetail,
    allThreads,
    drivers,
    pendingApprovals,
    inspectorOpen,
    diffCount,
    onSelectThread,
    onSendMessage,
    onAbortThread,
    onSwitchDriver,
    onResolveApproval,
    onResync,
    onOpenSpawnModal,
    onQuickLaunchDriver,
    onToggleInspector,
    onOpenDiffTab,
    onToggleMobileSidebar,
}: ChatViewProps) {
    const [modeOverride, setModeOverride] = useState<ExecutionMode | undefined>(undefined);
    const [queuedFollowUps, setQueuedFollowUps] = useState<string[]>([]);
    const transcriptRef = useRef<HTMLDivElement | null>(null);

    const activeThreadId = activeThread?.id;

    useEffect(() => {
        setModeOverride(undefined);
        setQueuedFollowUps([]);
    }, [activeThreadId]);

    const items = threadDetail?.items ?? [];
    const itemCount = items.length;
    const lastItemTextLen =
        itemCount > 0 && "text" in items[itemCount - 1]
            ? (items[itemCount - 1] as { text: string }).text.length
            : 0;

    useEffect(() => {
        const el = transcriptRef.current;
        if (el === null) {
            return;
        }
        const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distanceFromBottom < 140) {
            el.scrollTop = el.scrollHeight;
        }
    }, [itemCount, lastItemTextLen, activeThreadId]);

    const threadByPath = useMemo(() => {
        const map = new Map<string, ThreadRecord>();
        for (const thread of allThreads) {
            map.set(thread.path, thread);
        }
        return map;
    }, [allThreads]);

    const activeDriverEntry = useMemo(
        () =>
            activeThread === undefined
                ? undefined
                : drivers.find((entry) => entry.config.id === activeThread.driverInstanceId),
        [activeThread, drivers],
    );

    const effectiveExecutionMode: ExecutionMode =
        modeOverride ?? activeThread?.executionMode ?? "local-hybrid";
    const isRunning = activeThread !== undefined && isThreadActiveRunState(activeThread.runState);
    const canSteer = activeDriverEntry?.capabilities.steer ?? true;

    const handleSend = useStableCallback((message: string, mode: InteractMode): void => {
        if (activeThread === undefined) {
            return;
        }
        if (isRunning && mode === "followUp") {
            setQueuedFollowUps((prev) => [...prev, message]);
        }
        onSendMessage(activeThread.id, message, mode, effectiveExecutionMode);
    });

    const handleAbort = useStableCallback((): void => {
        if (activeThread !== undefined) {
            onAbortThread(activeThread.id);
        }
    });

    const handleJumpToPath = useStableCallback((path: string): void => {
        const match = threadByPath.get(path);
        if (match !== undefined) {
            onSelectThread(match.id);
        }
    });

    const handleClearQueue = useStableCallback((): void => {
        setQueuedFollowUps([]);
    });

    const breadcrumbSegments = useMemo(() => {
        if (activeThread === undefined) {
            return [];
        }
        const parts = activeThread.path.split("/").filter((part) => part.length > 0);
        return parts.map((segment, index) => {
            const fullPath = `/${parts.slice(0, index + 1).join("/")}`;
            return {
                segment,
                fullPath,
                targetThread: threadByPath.get(fullPath),
                isLast: index === parts.length - 1,
            };
        });
    }, [activeThread, threadByPath]);

    if (activeThread === undefined) {
        return (
            <main className="chat-workspace">
                <header className="chat-topbar">
                    <div className="chat-topbar-left">
                        <Button
                            variant="ghost"
                            size="icon"
                            className="mobile-only"
                            aria-label="Open sidebar"
                            onClick={onToggleMobileSidebar}
                        >
                            <MenuIcon />
                        </Button>
                        <span style={{ fontWeight: 600, fontSize: 13 }}>Launchpad</span>
                    </div>
                    <div className="chat-topbar-right">
                        <Button variant="ghost" size="sm" onClick={onToggleInspector}>
                            <PanelRightIcon size={14} />
                            <span>{inspectorOpen ? "Hide Inspector" : "Inspector"}</span>
                        </Button>
                    </div>
                </header>

                <div className="welcome-view">
                    <div className="welcome-container">
                        <div className="welcome-hero">
                            <Badge variant="blue" size="sm" style={{ alignSelf: "flex-start" }}>
                                DevShell Native Agent Harness
                            </Badge>
                            <h1 className="welcome-title">
                                Orchestrate heterogeneous coding agents in one control plane.
                            </h1>
                            <p className="welcome-subtitle">
                                Launch a Native Harness session or drive Claude Code, Codex, and ACP
                                CLIs with shared SQLite memory, unified approvals, and Git worktree
                                checkpoints.
                            </p>
                        </div>

                        <div className="driver-launch-grid">
                            {LAUNCH_CARDS.map((card) => {
                                const matchingDriver = drivers.find(
                                    (entry) =>
                                        entry.config.driver === card.kind && entry.config.enabled,
                                );
                                return (
                                    <button
                                        key={card.kind}
                                        type="button"
                                        className="driver-launch-card"
                                        onClick={() =>
                                            onQuickLaunchDriver(
                                                card.kind,
                                                matchingDriver?.config.id,
                                            )
                                        }
                                    >
                                        <div className="driver-launch-top">
                                            <span className="driver-launch-name">{card.title}</span>
                                            <Badge
                                                variant={
                                                    matchingDriver?.available === true
                                                        ? "emerald"
                                                        : getDriverBadgeVariant(card.kind)
                                                }
                                                size="xs"
                                            >
                                                {matchingDriver?.available === true
                                                    ? "Ready"
                                                    : formatDriverLabel(card.kind)}
                                            </Badge>
                                        </div>
                                        <p className="driver-launch-desc">{card.subtitle}</p>
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                </div>
            </main>
        );
    }

    const threadPendingApprovals = pendingApprovals.filter(
        (approval) =>
            approval.threadId === activeThread.id ||
            approval.threadPath.startsWith(`/${activeThread.sid}/`),
    );

    return (
        <main className="chat-workspace">
            <header className="chat-topbar">
                <div className="chat-topbar-left">
                    <Button
                        variant="ghost"
                        size="icon"
                        className="mobile-only"
                        aria-label="Open sidebar"
                        onClick={onToggleMobileSidebar}
                    >
                        <MenuIcon />
                    </Button>

                    <nav className="path-breadcrumb" aria-label="Agent path" dir="ltr">
                        {breadcrumbSegments.map((seg) => (
                            <Fragment key={seg.fullPath}>
                                <span style={{ color: "var(--text-muted)" }}>/</span>
                                {seg.targetThread !== undefined && !seg.isLast ? (
                                    <button
                                        type="button"
                                        className="path-segment-btn"
                                        onClick={() => onSelectThread(seg.targetThread!.id)}
                                    >
                                        {seg.segment}
                                    </button>
                                ) : (
                                    <span
                                        className={seg.isLast ? "path-segment-current" : undefined}
                                        style={{ padding: "2px 3px" }}
                                    >
                                        {seg.segment}
                                    </span>
                                )}
                            </Fragment>
                        ))}
                    </nav>
                </div>

                <div className="chat-topbar-right">
                    <Select
                        aria-label="Switch driver"
                        value={activeThread.driverInstanceId}
                        onChange={(event) => onSwitchDriver(activeThread.id, event.target.value)}
                        style={{ width: "auto", minWidth: 132 }}
                    >
                        {drivers.length > 0 ? (
                            drivers.map((entry) => (
                                <option key={entry.config.id} value={entry.config.id}>
                                    {entry.config.name} ({formatDriverLabel(entry.config.driver)})
                                </option>
                            ))
                        ) : (
                            <option value={activeThread.driverInstanceId}>
                                {formatDriverLabel(activeThread.driverKind)}
                            </option>
                        )}
                    </Select>

                    <div className="segmented-control" role="group" aria-label="Execution mode">
                        <button
                            type="button"
                            className={`segmented-btn${effectiveExecutionMode === "local-hybrid" ? " segmented-btn--active" : ""}`}
                            onClick={() => setModeOverride("local-hybrid")}
                        >
                            local-hybrid
                        </button>
                        <button
                            type="button"
                            className={`segmented-btn${effectiveExecutionMode === "devshell-strict" ? " segmented-btn--active" : ""}`}
                            onClick={() => setModeOverride("devshell-strict")}
                        >
                            devshell-strict
                        </button>
                    </div>

                    <span
                        className="target-pill"
                        dir="ltr"
                        title={`${activeThread.target.instance}:${activeThread.target.path}`}
                    >
                        {activeThread.target.worktree !== undefined ? (
                            <>
                                <GitBranchIcon size={11} />
                                <span>{activeThread.target.worktree.branch}</span>
                            </>
                        ) : (
                            <>
                                <TerminalIcon size={11} />
                                <span>{activeThread.target.instance}</span>
                            </>
                        )}
                    </span>

                    <Button variant="secondary" size="sm" onClick={onOpenSpawnModal}>
                        <PlusIcon size={12} />
                        <span>Spawn Child</span>
                    </Button>

                    {isRunning ? (
                        <Button variant="danger" size="sm" onClick={handleAbort}>
                            <StopIcon size={12} />
                            <span>Abort</span>
                        </Button>
                    ) : null}

                    <Button
                        variant={inspectorOpen ? "secondary" : "ghost"}
                        size="sm"
                        onClick={onToggleInspector}
                        aria-label="Toggle inspector"
                    >
                        <PanelRightIcon size={14} />
                        {diffCount > 0 ? (
                            <Badge variant="blue" size="xs" mono>
                                {diffCount}
                            </Badge>
                        ) : null}
                    </Button>
                </div>
            </header>

            <section
                ref={transcriptRef}
                className="chat-transcript"
                aria-label="Conversation transcript"
            >
                <div className="chat-transcript-inner">
                    {items.length === 0 ? (
                        <div className="empty-panel-state" style={{ paddingTop: 64 }}>
                            <strong style={{ color: "var(--text-primary)", fontSize: 14 }}>
                                {activeThread.title}
                            </strong>
                            <span className="mono" dir="ltr" style={{ fontSize: 11.5 }}>
                                {activeThread.path} · {activeThread.target.instance}:
                                {activeThread.target.path}
                            </span>
                            <span>Send a prompt below to start this turn.</span>
                        </div>
                    ) : (
                        items.map((item) => (
                            <StepItemView
                                key={item.id}
                                item={item}
                                onJumpToPath={handleJumpToPath}
                                onOpenDiffTab={onOpenDiffTab}
                            />
                        ))
                    )}
                </div>
            </section>

            <div className="composer-dock">
                <div className="composer-dock-inner">
                    <ComposerBanner
                        connectionState={connectionState}
                        connectionError={connectionError}
                        pendingApprovals={threadPendingApprovals}
                        queuedFollowUps={queuedFollowUps}
                        onResolveApproval={onResolveApproval}
                        onResync={onResync}
                        onClearQueue={handleClearQueue}
                    />

                    <ChatComposer
                        disabled={activeThread.lifecycle === "terminated"}
                        isRunning={isRunning}
                        canSteer={canSteer}
                        executionMode={effectiveExecutionMode}
                        driverLabel={
                            activeDriverEntry?.config.name ??
                            formatDriverLabel(activeThread.driverKind)
                        }
                        model={activeThread.model ?? activeDriverEntry?.config.model}
                        onSend={handleSend}
                        onAbort={handleAbort}
                    />
                </div>
            </div>
        </main>
    );
}
