import type {
    DriverStatusEntry,
    ExecutionMode,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useState, type FormEvent } from "react";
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
    }) => void;
}

const VALID_CHILD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export function SpawnChildModal({
    open,
    parentThread,
    drivers,
    onClose,
    onSubmit,
}: SpawnChildModalProps) {
    const [name, setName] = useState("");
    const [driverInstanceId, setDriverInstanceId] = useState(drivers[0]?.config.id ?? "");
    const [task, setTask] = useState("");
    const [worktree, setWorktree] = useState(false);
    const [executionMode, setExecutionMode] = useState<ExecutionMode>("local-hybrid");
    const [validationError, setValidationError] = useState<string | undefined>(undefined);

    useEffect(() => {
        if (!open) {
            return;
        }
        setValidationError(undefined);
        if (parentThread !== undefined) {
            setExecutionMode(parentThread.executionMode);
        }
        if (driverInstanceId.length === 0 && drivers[0] !== undefined) {
            setDriverInstanceId(drivers[0].config.id);
        }
    }, [open, parentThread, drivers, driverInstanceId]);

    if (parentThread === undefined) {
        return null;
    }

    const handleSubmit = (event: FormEvent): void => {
        event.preventDefault();
        const trimmedName = name.trim();
        if (!VALID_CHILD_NAME.test(trimmedName)) {
            setValidationError(
                "Child name must start with a letter/digit and use only letters, digits, '.', '_', or '-'.",
            );
            return;
        }
        onSubmit({
            parentThread,
            name: trimmedName,
            driverInstanceId: driverInstanceId.length > 0 ? driverInstanceId : undefined,
            task: task.trim(),
            worktree,
            executionMode,
        });
        setName("");
        setTask("");
        setValidationError(undefined);
        onClose();
    };

    return (
        <Dialog
            open={open}
            title="Spawn Child Agent"
            onClose={onClose}
            footer={
                <>
                    <Button variant="ghost" size="sm" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button variant="primary" size="sm" type="submit" form="spawn-child-form">
                        Spawn Child
                    </Button>
                </>
            }
        >
            <form
                id="spawn-child-form"
                onSubmit={handleSubmit}
                style={{ display: "flex", flexDirection: "column", gap: 12 }}
            >
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span className="form-label">Parent Path</span>
                    <Badge variant="blue" size="sm" mono dir="ltr">
                        {parentThread.path}
                    </Badge>
                </div>

                {validationError !== undefined ? (
                    <div className="form-error">{validationError}</div>
                ) : null}

                <div className="form-field">
                    <label className="form-label" htmlFor="child-name">
                        Child Segment Name
                    </label>
                    <Input
                        id="child-name"
                        size="md"
                        dir="ltr"
                        placeholder="codex-review"
                        value={name}
                        onChange={(event) => {
                            setName(event.target.value);
                            setValidationError(undefined);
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
                    <label className="form-label" htmlFor="child-task">
                        Task Instructions (optional)
                    </label>
                    <Textarea
                        id="child-task"
                        rows={3}
                        placeholder="Audit diff in packages/web and report regressions back to parent..."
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
                    <span>Isolate child in dedicated Git worktree</span>
                </label>
            </form>
        </Dialog>
    );
}
