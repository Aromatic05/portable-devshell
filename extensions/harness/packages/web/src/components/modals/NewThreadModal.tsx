import type {
    DriverStatusEntry,
    ExecutionMode,
    ProjectRecord,
} from "@portable-devshell/harness-contracts";
import { useState, type FormEvent } from "react";
import { formatDriverLabel } from "../../lib/format.js";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { ProviderGlyph } from "../ui/Icons.js";
import { Input } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import { Switch } from "../ui/Switch.js";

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
    const [executionMode, setExecutionMode] = useState<ExecutionMode>(
        initialProject?.defaultExecutionMode ?? "local-hybrid",
    );
    const [worktree, setWorktree] = useState(initialProject?.gitWorktreeDefault ?? false);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | undefined>(undefined);

    const projectOptions: PopoverMenuOption[] = projects.map((project) => ({
        value: project.id,
        label: project.name,
        description: project.target.instance,
    }));

    const driverOptions: PopoverMenuOption[] = drivers.map((entry) => ({
        value: entry.config.id,
        label: entry.config.name,
        description: formatDriverLabel(entry.config.driver),
        icon: (
            <ProviderGlyph
                driver={entry.config.driver}
                hint={`${entry.config.name} ${entry.config.command ?? ""}`}
                size={13}
            />
        ),
    }));

    const execModeOptions: PopoverMenuOption[] = [
        { value: "local-hybrid", label: "local-hybrid" },
        { value: "devshell-strict", label: "devshell-strict" },
    ];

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
                <PopoverMenu
                    id="thread-project"
                    ariaLabel="Project"
                    size="md"
                    value={projectId}
                    options={projectOptions}
                    onChange={setProjectId}
                />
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
                    <PopoverMenu
                        id="thread-driver"
                        ariaLabel="Engine Driver"
                        size="md"
                        value={driverInstanceId}
                        options={driverOptions}
                        onChange={setDriverInstanceId}
                    />
                </div>

                <div className="form-field">
                    <label className="form-label" htmlFor="thread-exec-mode">
                        Execution Mode
                    </label>
                    <PopoverMenu
                        id="thread-exec-mode"
                        ariaLabel="Execution Mode"
                        size="md"
                        value={executionMode}
                        options={execModeOptions}
                        onChange={(val) => setExecutionMode(val as ExecutionMode)}
                    />
                </div>
            </div>

            <Switch
                checked={worktree}
                onChange={setWorktree}
                label="Create dedicated Git worktree branch"
            />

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
