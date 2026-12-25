import type {
    DriverStatusEntry,
    ExecutionMode,
    ThreadRecord,
} from "@portable-devshell/harness-contracts";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { formatDriverLabel } from "../../lib/format.js";
import { Badge } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { ProviderGlyph } from "../ui/Icons.js";
import { Input, Textarea } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import { Switch } from "../ui/Switch.js";
import { pickPreferredDriverId } from "./NewProjectModal.js";

function resolveSpawnDriverId(
    parentThread: ThreadRecord,
    drivers: readonly DriverStatusEntry[],
): string {
    const parentEntry = drivers.find((entry) => entry.config.id === parentThread.driverInstanceId);
    if (parentEntry !== undefined && parentEntry.config.enabled) {
        return parentEntry.config.id;
    }
    return pickPreferredDriverId(drivers);
}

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
    const [driverInstanceId, setDriverInstanceId] = useState(() =>
        resolveSpawnDriverId(parentThread, drivers),
    );
    const [task, setTask] = useState("");
    const [worktree, setWorktree] = useState(false);
    const [executionMode, setExecutionMode] = useState<ExecutionMode>(parentThread.executionMode);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | undefined>(undefined);

    const userTouchedDriverRef = useRef(false);

    useEffect(() => {
        if (userTouchedDriverRef.current || drivers.length === 0) {
            return;
        }
        const current = drivers.find((entry) => entry.config.id === driverInstanceId);
        if (driverInstanceId.length === 0 || current === undefined || !current.config.enabled) {
            const preferred = resolveSpawnDriverId(parentThread, drivers);
            if (preferred !== driverInstanceId) {
                setDriverInstanceId(preferred);
            }
        }
    }, [drivers, driverInstanceId, parentThread]);

    const driverOptions: PopoverMenuOption[] = [
        {
            value: "",
            label: "Auto",
            description: "Best available enabled driver",
        },
        ...drivers.map((entry) => {
            const statusLabel = !entry.config.enabled
                ? "Disabled"
                : entry.available
                  ? "Ready"
                  : "Unavailable";
            const dotClass = !entry.config.enabled
                ? "status-dot--idle"
                : entry.available
                  ? "status-dot--completed"
                  : "status-dot--failed";
            return {
                value: entry.config.id,
                label: entry.config.name,
                description: `${formatDriverLabel(entry.config.driver)} · ${statusLabel}`,
                disabled: !entry.config.enabled,
                icon: (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                        <span className={`status-dot ${dotClass}`} />
                        <ProviderGlyph
                            driver={entry.config.driver}
                            hint={`${entry.config.name} ${entry.config.command ?? ""}`}
                            size={13}
                        />
                    </span>
                ),
            };
        }),
    ];

    const execModeOptions: PopoverMenuOption[] = [
        { value: "local-hybrid", label: "local-hybrid" },
        { value: "devshell-strict", label: "devshell-strict" },
    ];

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
                    <PopoverMenu
                        id="child-driver"
                        ariaLabel="Engine Driver"
                        size="md"
                        value={driverInstanceId}
                        options={driverOptions}
                        onChange={(val) => {
                            userTouchedDriverRef.current = true;
                            setDriverInstanceId(val);
                        }}
                    />
                </div>

                <div className="form-field">
                    <label className="form-label" htmlFor="child-mode">
                        Execution Mode
                    </label>
                    <PopoverMenu
                        id="child-mode"
                        ariaLabel="Execution Mode"
                        size="md"
                        value={executionMode}
                        options={execModeOptions}
                        onChange={(val) => setExecutionMode(val as ExecutionMode)}
                    />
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

            <Switch
                checked={worktree}
                onChange={setWorktree}
                label="Isolate subagent in dedicated Git worktree"
            />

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
