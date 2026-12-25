import type { DriverStatusEntry, InstanceStatusEntry } from "@portable-devshell/harness-contracts";
import { useState, type FormEvent } from "react";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { Input, Textarea } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import { Switch } from "../ui/Switch.js";

export interface NewProjectModalProps {
    open: boolean;
    drivers: readonly DriverStatusEntry[];
    instances: readonly InstanceStatusEntry[];
    onClose: () => void;
    onSubmit: (input: {
        name: string;
        instance: string;
        path: string;
        defaultDriverInstanceId?: string;
        gitWorktreeDefault: boolean;
        instructions?: string;
    }) => Promise<void>;
}

function NewProjectForm({
    drivers,
    instances,
    onClose,
    onSubmit,
}: Omit<NewProjectModalProps, "open">) {
    const [name, setName] = useState("");
    const [instance, setInstance] = useState(instances[0]?.name ?? "local");
    const [path, setPath] = useState(".");
    const [driverId, setDriverId] = useState(drivers[0]?.config.id ?? "");
    const [gitWorktreeDefault, setGitWorktreeDefault] = useState(false);
    const [instructions, setInstructions] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | undefined>(undefined);

    const instanceOptions: PopoverMenuOption[] = instances.map((entry) => ({
        value: entry.name,
        label: entry.name,
        description: entry.ready ? "Ready" : "Offline",
        icon: (
            <span
                className={`status-dot ${entry.ready ? "status-dot--completed" : "status-dot--failed"}`}
            />
        ),
    }));

    const driverOptions: PopoverMenuOption[] = [
        { value: "", label: "Auto" },
        ...drivers.map((entry) => ({
            value: entry.config.id,
            label: entry.config.name,
        })),
    ];

    const handleSubmit = async (event: FormEvent): Promise<void> => {
        event.preventDefault();
        if (name.trim().length === 0 || path.trim().length === 0) {
            return;
        }
        setSubmitting(true);
        setError(undefined);
        try {
            await onSubmit({
                name: name.trim(),
                instance: instance.trim().length > 0 ? instance.trim() : "local",
                path: path.trim(),
                defaultDriverInstanceId: driverId.length > 0 ? driverId : undefined,
                gitWorktreeDefault,
                instructions: instructions.trim().length > 0 ? instructions.trim() : undefined,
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
            id="new-project-form"
            onSubmit={(e) => void handleSubmit(e)}
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
        >
            {error !== undefined ? <div className="form-error">{error}</div> : null}

            <div className="form-field">
                <label className="form-label" htmlFor="project-name">
                    Project Name
                </label>
                <Input
                    id="project-name"
                    size="md"
                    autoFocus
                    placeholder="portable-devshell"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    required
                />
            </div>

            <div className="form-row">
                <div className="form-field">
                    <label className="form-label" htmlFor="project-instance">
                        Target Instance
                    </label>
                    {instanceOptions.length > 0 ? (
                        <PopoverMenu
                            id="project-instance"
                            ariaLabel="Target Instance"
                            size="md"
                            value={instance}
                            options={instanceOptions}
                            onChange={setInstance}
                        />
                    ) : (
                        <Input
                            id="project-instance"
                            size="md"
                            value={instance}
                            onChange={(event) => setInstance(event.target.value)}
                            dir="ltr"
                        />
                    )}
                </div>

                <div className="form-field">
                    <label className="form-label" htmlFor="project-driver">
                        Default Driver
                    </label>
                    <PopoverMenu
                        id="project-driver"
                        ariaLabel="Default Driver"
                        size="md"
                        value={driverId}
                        options={driverOptions}
                        onChange={setDriverId}
                    />
                </div>
            </div>

            <div className="form-field">
                <label className="form-label" htmlFor="project-path">
                    Workspace Path
                </label>
                <Input
                    id="project-path"
                    size="md"
                    dir="ltr"
                    placeholder="/workspace/repo"
                    value={path}
                    onChange={(event) => setPath(event.target.value)}
                    required
                />
            </div>

            <Switch
                checked={gitWorktreeDefault}
                onChange={setGitWorktreeDefault}
                label="Default new sessions to isolated Git worktrees"
            />

            <div className="form-field">
                <label className="form-label" htmlFor="project-instructions">
                    Project Instructions (optional)
                </label>
                <Textarea
                    id="project-instructions"
                    rows={3}
                    placeholder="Repository coding rules, test commands, or architectural constraints..."
                    value={instructions}
                    onChange={(event) => setInstructions(event.target.value)}
                />
            </div>

            <div className="modal-inline-footer">
                <Button variant="ghost" size="sm" onClick={onClose} disabled={submitting}>
                    Cancel
                </Button>
                <Button variant="primary" size="sm" type="submit" disabled={submitting}>
                    {submitting ? "Creating..." : "Create Project"}
                </Button>
            </div>
        </form>
    );
}

export function NewProjectModal({
    open,
    drivers,
    instances,
    onClose,
    onSubmit,
}: NewProjectModalProps) {
    return (
        <Dialog open={open} title="New Project" onClose={onClose}>
            {open ? (
                <NewProjectForm
                    drivers={drivers}
                    instances={instances}
                    onClose={onClose}
                    onSubmit={onSubmit}
                />
            ) : null}
        </Dialog>
    );
}
