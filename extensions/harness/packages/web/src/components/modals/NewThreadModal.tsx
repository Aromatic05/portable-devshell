import type {
    DriverStatusEntry,
    ExecutionMode,
    ProjectRecord,
} from "@portable-devshell/harness-contracts";
import { useState, type FormEvent } from "react";
import { formatDriverLabel } from "../../lib/format.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { Input, Select } from "../ui/Input.js";

export interface NewThreadModalProps {
    open: boolean;
    projects: readonly ProjectRecord[];
    drivers: readonly DriverStatusEntry[];
    initialProjectId?: string;
    onClose: () => void;
    onSubmit: (input: {
        projectId: string;
        title?: string;
        driverInstanceId?: string;
        executionMode: ExecutionMode;
        worktree: boolean;
    }) => Promise<void>;
}

function NewThreadForm({
    projects,
    drivers,
    initialProjectId,
    onClose,
    onSubmit,
}: Omit<NewThreadModalProps, "open">) {
    const initialProject = projects.find((p) => p.id === initialProjectId) ?? projects[0];
    const [projectId, setProjectId] = useState(initialProject?.id ?? "");
    const [title, setTitle] = useState("");
    const [driverInstanceId, setDriverInstanceId] = useState(
        initialProject?.defaultDriverInstanceId ?? drivers[0]?.config.id ?? "",
    );
    const [executionMode, setExecutionMode] = useState<ExecutionMode>("local-hybrid");
    const [worktree, setWorktree] = useState(initialProject?.gitWorktreeDefault ?? false);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | undefined>(undefined);

    const handleSubmit = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (projectId.length === 0) {
            return;
        }
        setSubmitting(true);
        setError(undefined);
        try {
            await onSubmit({
                projectId,
                title: title.trim().length > 0 ? title.trim() : undefined,
                driverInstanceId: driverInstanceId.length > 0 ? driverInstanceId : undefined,
                executionMode,
                worktree,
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
            id="new-thread-form"
            onSubmit={(e) => void handleSubmit(e)}
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
        >
            {projects.length === 0 ? (
                <div className="form-error">
                    Create a project first before starting a new session.
                </div>
            ) : null}

            {error !== undefined ? <div className="form-error">{error}</div> : null}

            <div className="form-field">
                <label className="form-label" htmlFor="thread-project">
                    Project
                </label>
                <Select
                    id="thread-project"
                    size="md"
                    value={projectId}
                    onChange={(event) => setProjectId(event.target.value)}
                    required
                >
                    {projects.map((project) => (
                        <option key={project.id} value={project.id}>
                            {project.name} ({project.target.instance})
                        </option>
                    ))}
                </Select>
            </div>

            <div className="form-field">
                <label className="form-label" htmlFor="thread-title">
                    Session Title (optional)
                </label>
                <Input
                    id="thread-title"
                    size="md"
                    autoFocus
                    placeholder="Implement streaming diff review"
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                />
            </div>

            <div className="form-row">
                <div className="form-field">
                    <label className="form-label" htmlFor="thread-driver">
                        Engine Driver
                    </label>
                    <Select
                        id="thread-driver"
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
                    <label className="form-label" htmlFor="thread-exec-mode">
                        Execution Mode
                    </label>
                    <Select
                        id="thread-exec-mode"
                        size="md"
                        value={executionMode}
                        onChange={(event) => setExecutionMode(event.target.value as ExecutionMode)}
                    >
                        <option value="local-hybrid">local-hybrid</option>
                        <option value="devshell-strict">devshell-strict</option>
                    </Select>
                </div>
            </div>

            <label className="form-checkbox">
                <input
                    type="checkbox"
                    checked={worktree}
                    onChange={(event) => setWorktree(event.target.checked)}
                />
                <span>Create dedicated Git worktree branch</span>
            </label>

            <div className="modal-inline-footer">
                <Button variant="ghost" size="sm" onClick={onClose} disabled={submitting}>
                    Cancel
                </Button>
                <Button
                    variant="primary"
                    size="sm"
                    type="submit"
                    disabled={projects.length === 0 || submitting}
                >
                    {submitting ? "Starting..." : "Start Session"}
                </Button>
            </div>
        </form>
    );
}

export function NewThreadModal({
    open,
    projects,
    drivers,
    initialProjectId,
    onClose,
    onSubmit,
}: NewThreadModalProps) {
    return (
        <Dialog open={open} title="New Session" onClose={onClose}>
            {open ? (
                <NewThreadForm
                    projects={projects}
                    drivers={drivers}
                    initialProjectId={initialProjectId}
                    onClose={onClose}
                    onSubmit={onSubmit}
                />
            ) : null}
        </Dialog>
    );
}
