import type { DriverStatusEntry, InstanceStatusEntry } from "@portable-devshell/harness-contracts";
import { useState, type FormEvent } from "react";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { Input, Select, Textarea } from "../ui/Input.js";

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
    }) => void;
}

export function NewProjectModal({
    open,
    drivers,
    instances,
    onClose,
    onSubmit,
}: NewProjectModalProps) {
    const [name, setName] = useState("");
    const [instance, setInstance] = useState(instances[0]?.name ?? "local");
    const [path, setPath] = useState(".");
    const [driverId, setDriverId] = useState(drivers[0]?.config.id ?? "");
    const [gitWorktreeDefault, setGitWorktreeDefault] = useState(false);
    const [instructions, setInstructions] = useState("");

    const handleSubmit = (event: FormEvent): void => {
        event.preventDefault();
        if (name.trim().length === 0 || path.trim().length === 0) {
            return;
        }
        onSubmit({
            name: name.trim(),
            instance: instance.trim().length > 0 ? instance.trim() : "local",
            path: path.trim(),
            defaultDriverInstanceId: driverId.length > 0 ? driverId : undefined,
            gitWorktreeDefault,
            instructions: instructions.trim().length > 0 ? instructions.trim() : undefined,
        });
        setName("");
        setPath(".");
        setInstructions("");
        onClose();
    };

    return (
        <Dialog
            open={open}
            title="New Project"
            onClose={onClose}
            footer={
                <>
                    <Button variant="ghost" size="sm" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button variant="primary" size="sm" type="submit" form="new-project-form">
                        Create Project
                    </Button>
                </>
            }
        >
            <form
                id="new-project-form"
                onSubmit={handleSubmit}
                style={{ display: "flex", flexDirection: "column", gap: 12 }}
            >
                <div className="form-field">
                    <label className="form-label" htmlFor="project-name">
                        Project Name
                    </label>
                    <Input
                        id="project-name"
                        size="md"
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
                        {instances.length > 0 ? (
                            <Select
                                id="project-instance"
                                size="md"
                                value={instance}
                                onChange={(event) => setInstance(event.target.value)}
                            >
                                {instances.map((entry) => (
                                    <option key={entry.name} value={entry.name}>
                                        {entry.name}
                                    </option>
                                ))}
                            </Select>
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
                        <Select
                            id="project-driver"
                            size="md"
                            value={driverId}
                            onChange={(event) => setDriverId(event.target.value)}
                        >
                            <option value="">Auto</option>
                            {drivers.map((entry) => (
                                <option key={entry.config.id} value={entry.config.id}>
                                    {entry.config.name}
                                </option>
                            ))}
                        </Select>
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

                <label className="form-checkbox">
                    <input
                        type="checkbox"
                        checked={gitWorktreeDefault}
                        onChange={(event) => setGitWorktreeDefault(event.target.checked)}
                    />
                    <span>Default new sessions to isolated Git worktrees</span>
                </label>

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
            </form>
        </Dialog>
    );
}
