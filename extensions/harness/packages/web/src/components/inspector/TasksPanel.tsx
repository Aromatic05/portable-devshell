import type { ListeningPortEntry, WorkspaceTaskRecord } from "@portable-devshell/harness-contracts";
import { memo, useCallback, useEffect, useState, type FormEvent } from "react";

import {
    useHarness,
    useHarnessSelector,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import { formatBytes } from "../../lib/format.js";
import s from "../../styles/Inspector.module.css";
import * as I from "../ui/Icons.js";
import { Btn, IconBtn, Tag } from "../ui/Primitives.js";

/** Workspace background tasks, project scripts, and listening ports panel (F1). */
export const TasksPanel = memo(function TasksPanel({
    sessionId,
    threadId,
    visible,
}: {
    readonly sessionId: string;
    readonly threadId?: string;
    readonly visible: boolean;
}) {
    const { client } = useHarness();
    const scripts = useHarnessSelector((st) => {
        const sess = st.server.sessions[sessionId];
        return (sess ? st.server.projects[sess.projectId]?.scripts : undefined) ?? [];
    });
    const { t } = useI18n();
    const runAction = useRunAction();

    const [tasks, setTasks] = useState<readonly WorkspaceTaskRecord[]>([]);
    const [ports, setPorts] = useState<readonly ListeningPortEntry[]>([]);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [output, setOutput] = useState("");
    const [cmdInput, setCmdInput] = useState("");

    const target = { sessionId, ...(threadId ? { threadId } : {}) };

    const refresh = useCallback(async () => {
        const [taskList, portList] = await Promise.all([
            client.workspace.listTasks(target).catch(() => []),
            client.workspace.listPorts(target).catch(() => []),
        ]);
        setTasks(taskList);
        setPorts(portList);
        setSelectedId((prev) =>
            prev && taskList.some((item) => item.id === prev) ? prev : (taskList[0]?.id ?? null),
        );
    }, [client.workspace, sessionId, threadId]);

    useEffect(() => {
        if (!visible) return undefined;
        void refresh();
        const timer = window.setInterval(() => void refresh(), 2500);
        return () => window.clearInterval(timer);
    }, [refresh, visible]);

    useEffect(() => {
        if (!visible || !selectedId) {
            setOutput("");
            return undefined;
        }
        let alive = true;
        const poll = () => {
            void client.workspace
                .readTaskOutput({ taskId: selectedId })
                .then((res) => {
                    if (alive) setOutput(res.output);
                })
                .catch(() => {});
        };
        poll();
        const timer = window.setInterval(poll, 1500);
        return () => {
            alive = false;
            window.clearInterval(timer);
        };
    }, [client.workspace, selectedId, visible]);

    const startTask = async (command: string, name?: string) => {
        const trimmed = command.trim();
        if (!trimmed) return;
        const task = await runAction(() =>
            client.workspace.startTask({ ...target, command: trimmed, ...(name ? { name } : {}) }),
        );
        if (task) {
            setSelectedId(task.id);
            void refresh();
        }
    };

    const onSubmit = (e: FormEvent) => {
        e.preventDefault();
        if (!cmdInput.trim()) return;
        const cmd = cmdInput.trim();
        setCmdInput("");
        void startTask(cmd);
    };

    const selected = tasks.find((item) => item.id === selectedId);

    return (
        <section className={s.flexColFill} data-testid="sheet-tasks-panel">
            <form className={s.toolbar} onSubmit={onSubmit}>
                <input
                    className={`h-input ${s.flex1} ${s.mono}`}
                    value={cmdInput}
                    placeholder={t("Run background command (e.g. pnpm dev)...")}
                    onChange={(e) => setCmdInput(e.target.value)}
                />
                <Btn size="xs" variant="primary" type="submit" disabled={!cmdInput.trim()}>
                    {t("Start")}
                </Btn>
                <IconBtn label={t("Refresh")} onClick={() => void refresh()}>
                    <I.RefreshIcon size={12} />
                </IconBtn>
            </form>

            {scripts.length > 0 && (
                <div className={s.terminalScriptsBar}>
                    <span className={s.terminalScriptsLabel}>{t("Scripts")}:</span>
                    {scripts.map((sc) => (
                        <Btn
                            key={sc.id}
                            size="xs"
                            variant="secondary"
                            title={sc.command}
                            onClick={() => void startTask(sc.command, sc.name)}
                        >
                            {sc.name}
                        </Btn>
                    ))}
                </div>
            )}

            {ports.length > 0 && (
                <div className={s.terminalScriptsBar}>
                    <span className={s.terminalScriptsLabel}>{t("Ports")}:</span>
                    {ports.map((p) => (
                        <Btn
                            key={`${p.address ?? "127.0.0.1"}:${p.port}`}
                            size="xs"
                            variant="ghost"
                            onClick={() => client.openSheetPanel(sessionId, "browser")}
                        >
                            :{p.port}
                            {p.process ? ` (${p.process})` : ""}
                        </Btn>
                    ))}
                </div>
            )}

            <div className={s.scrollArea}>
                {tasks.length === 0 ? (
                    <div className={s.emptyPanelState}>
                        {t("No running or recent workspace tasks.")}
                    </div>
                ) : (
                    <div className={s.fileList}>
                        {tasks.map((task) => {
                            const active = task.id === selectedId;
                            const variant =
                                task.status === "running"
                                    ? "emerald"
                                    : task.status === "stopped"
                                      ? "amber"
                                      : task.exitCode === 0
                                        ? "neutral"
                                        : "rose";
                            return (
                                <div key={task.id} className={s.fileRowWrap}>
                                    <button
                                        type="button"
                                        className={`${s.fileRow} ${s.flex1}`}
                                        style={
                                            active
                                                ? { background: "var(--bg-hover)" }
                                                : undefined
                                        }
                                        onClick={() => setSelectedId(task.id)}
                                    >
                                        <Tag variant={variant}>{t(task.status)}</Tag>
                                        <span
                                            className={`${s.ellipsis} ${s.flex1} ${s.mono}`}
                                            title={task.command}
                                        >
                                            {task.name}
                                        </span>
                                        {task.processCount !== undefined && (
                                            <span className={s.muted105}>
                                                {task.processCount}p
                                            </span>
                                        )}
                                        {task.memoryBytes !== undefined && (
                                            <span className={s.muted105}>
                                                {formatBytes(task.memoryBytes)}
                                            </span>
                                        )}
                                    </button>
                                    <div className={s.inlineActions}>
                                        {task.status === "running" ? (
                                            <IconBtn
                                                label={t("Stop")}
                                                onClick={() =>
                                                    void runAction(() =>
                                                        client.workspace.stopTask({
                                                            taskId: task.id,
                                                        }),
                                                    ).then(() => void refresh())
                                                }
                                            >
                                                <I.StopIcon size={11} />
                                            </IconBtn>
                                        ) : (
                                            <IconBtn
                                                label={t("Restart")}
                                                onClick={() =>
                                                    void startTask(task.command, task.name)
                                                }
                                            >
                                                <I.RefreshIcon size={11} />
                                            </IconBtn>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            {selected && (
                <div className={s.terminalScriptOutput} style={{ maxHeight: 260 }}>
                    <div className={s.rowLeft}>
                        <span className={`${s.title12} ${s.ellipsis} ${s.flex1}`}>
                            {selected.name}
                        </span>
                        {selected.pid && (
                            <span className={`${s.muted105} ${s.mono}`}>PID {selected.pid}</span>
                        )}
                    </div>
                    <pre className={s.terminalScriptPre}>
                        {output || t("Waiting for output...")}
                    </pre>
                </div>
            )}
        </section>
    );
});
