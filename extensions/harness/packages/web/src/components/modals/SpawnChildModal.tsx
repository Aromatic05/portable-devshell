import type {
    DriverStatusEntry,
    ExecutionMode,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useState, type FormEvent } from "react";
import { formatDriverLabel } from "../../lib/format.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { Input, Select, Textarea } from "../ui/Input.js";

export interface SpawnChildModalProps {
    open: boolean;
    parentThread?: ThreadRecord;
    drivers: readonly DriverStatusEntry[];
    onClose: () => void;
    onSubmit: (input: {
        parentThread: ThreadRecord;
        name: string;
        driverInstanceId?: string;
        task: string;
        worktree: boolean;
        executionMode: ExecutionMode;
    }) => Promise<void>;
}

const VALID_CHILD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

function SpawnChildForm({
    parentThread,
    drivers,
    onClose,
    onSubmit,
}: {
    parentThread: ThreadRecord;
    drivers: readonly DriverStatusEntry[];
    onClose: () => void;
    onSubmit: SpawnChildModalProps["onSubmit"];
}) {
    const [name, setName] = useState("");
    const [driverInstanceId, setDriverInstanceId] = useState(drivers[0]?.config.id ?? "");
    const [task, setTask] = useState("");
    const [worktree, setWorktree] = useState(false);
    const [executionMode, setExecutionMode] = useState<ExecutionMode>(parentThread.executionMode);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | undefined>(undefined);

    const handleSubmit = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        const trimmedName = name.trim();
        if (!VALID_CHILD_NAME.test(trimmedName)) {
            setError(
                "Child name must start with a letter/digit and use only letters, digits, '.', '_', or '-'.",
            );
            return;
        }
        setSubmitting(true);
        setError(undefined);
        try {
            await onSubmit({
                parentThread,
                name: trimmedName,
                driverInstanceId: driverInstanceId.length > 0 ? driverInstanceId : undefined,
                task: task.trim(),
                worktree,
                executionMode,
            });
            onClose();
        } catch (err: unknown) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <form
            id="spawn-child-form"
            onSubmit={(e) => void handleSubmit(e)}
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
        >
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span className="form-label">Parent Path</span>
                <Badge variant="neutral" size="sm" mono dir="ltr">
                    {parentThread.path}
                </Badge>
            </div>

            {error !== undefined ? <div className="form-error">{error}</div> : null}

            <div className="form-field">
                <label className="form-label" htmlFor="child-name">
                    Subagent Name
                </label>
                <Input
                    id="child-name"
                    size="md"
                    dir="ltr"
                    autoFocus
                    placeholder="codex-review"
                    value={name}
                    onChange={(event) => {
                        setName(event.target.value);
                        setError(undefined);
                    }}
                    required
                />
                <span
                    className="mono"
                    dir="ltr"
                    style={{ fontSize: 11, color: "var(--text-muted)" }}
                >
                    Target path: {parentThread.path}/{name.trim() || "<name>"}
                </span>
            </div>

            <div className="form-row">
                <div className="form-field">
                    <label className="form-label" htmlFor="child-driver">
                        Engine Driver
                    </label>
                    <Select
                        id="child-driver"
                        size="md"
                        value={driverInstanceId}
                        onChange={(event) => setDriverInstanceId(event.target.value)}
                    >
                        {drivers.map((entry) => (
                            <option key={entry.config.id} value={entry.config.id}>
                                {entry.config.name} ({formatDriverLabel(entry.config.driver)})
                            </option>
                        ))}
                    </Select>
                </div>

                <div className="form-field">
                    <label className="form-label" htmlFor="child-mode">
                        Execution Mode
                    </label>
                    <Select
                        id="child-mode"
                        size="md"
                        value={executionMode}
                        onChange={(event) => setExecutionMode(event.target.value as ExecutionMode)}
                    >
                        <option value="local-hybrid">local-hybrid</option>
                        <option value="devshell-strict">devshell-strict</option>
                    </Select>
                </div>
            </div>

            <div className="form-field">
                <label className="form-label" htmlFor="child-task">
                    Task Instructions (optional)
                </label>
                <Textarea
                    id="child-task"
                    rows={3}
                    placeholder="Audit diff in packages/web and report edge cases back to parent..."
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
                <span>Isolate subagent in dedicated Git worktree</span>
            </label>

            <div className="modal-inline-footer">
                <Button variant="ghost" size="sm" onClick={onClose} disabled={submitting}>
                    Cancel
                </Button>
                <Button variant="primary" size="sm" type="submit" disabled={submitting}>
                    {submitting ? "Spawning..." : "Spawn Subagent"}
                </Button>
            </div>
        </form>
    );
}

export function SpawnChildModal({
    open,
    parentThread,
    drivers,
    onClose,
    onSubmit,
}: SpawnChildModalProps) {
    if (parentThread === undefined) {
        return null;
    }
    return (
        <Dialog open={open} title="Spawn Subagent" onClose={onClose}>
            {open ? (
                <SpawnChildForm
                    parentThread={parentThread}
                    drivers={drivers}
                    onClose={onClose}
                    onSubmit={onSubmit}
                />
            ) : null}
        </Dialog>
    );
}
