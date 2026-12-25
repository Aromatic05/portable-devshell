import type {
    DirectoryBrowseResponse,
    DriverStatusEntry,
    InstanceStatusEntry,
} from "@portable-devshell/harness-contracts";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { formatDriverLabel } from "../../lib/format.js";
import "../../styles/palette-sidebar.css";
import { Button } from "../ui/Button.js";
import { Dialog } from "../ui/Dialog.js";
import { FolderIcon, ProviderGlyph } from "../ui/Icons.js";
import { Input, Textarea } from "../ui/Input.js";
import { PopoverMenu, type PopoverMenuOption } from "../ui/PopoverMenu.js";
import { Switch } from "../ui/Switch.js";

export function pickPreferredDriverId(drivers: readonly DriverStatusEntry[]): string {
    const readyEnabled = drivers.find((entry) => entry.config.enabled && entry.available);
    if (readyEnabled !== undefined) {
        return readyEnabled.config.id;
    }
    const enabled = drivers.find((entry) => entry.config.enabled);
    if (enabled !== undefined) {
        return enabled.config.id;
    }
    return "";
}

export function pickPreferredInstanceName(instances: readonly InstanceStatusEntry[]): string {
    const readyLocal = instances.find((entry) => entry.ready && entry.kind === "local");
    if (readyLocal !== undefined) {
        return readyLocal.name;
    }
    const readyAny = instances.find((entry) => entry.ready);
    if (readyAny !== undefined) {
        return readyAny.name;
    }
    const localAny = instances.find((entry) => entry.kind === "local");
    if (localAny !== undefined) {
        return localAny.name;
    }
    return instances[0]?.name ?? "local";
}

function inferBasename(rawPath: string): string {
    const cleaned = rawPath.replace(/\/+$/u, "");
    if (cleaned.length === 0 || cleaned === "." || cleaned === "~") {
        return "";
    }
    const idx = cleaned.lastIndexOf("/");
    return idx === -1 ? cleaned : cleaned.slice(idx + 1);
}

export interface NewProjectModalProps {
    open: boolean;
    drivers: readonly DriverStatusEntry[];
    instances: readonly InstanceStatusEntry[];
    onBrowseDirectory?: (input: {
        instance?: string;
        path?: string;
        includeHidden?: boolean;
    }) => Promise<DirectoryBrowseResponse>;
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
    onBrowseDirectory,
    onClose,
    onSubmit,
}: Omit<NewProjectModalProps, "open">) {
    const [name, setName] = useState("");
    const [instance, setInstance] = useState(() => pickPreferredInstanceName(instances));
    const [path, setPath] = useState(".");
    const [driverId, setDriverId] = useState(() => pickPreferredDriverId(drivers));
    const [gitWorktreeDefault, setGitWorktreeDefault] = useState(false);
    const [instructions, setInstructions] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | undefined>(undefined);

    const userTouchedInstanceRef = useRef(false);
    const userTouchedDriverRef = useRef(false);

    // Inline ~/ directory browser state
    const [browserOpen, setBrowserOpen] = useState(false);
    const [browserPath, setBrowserPath] = useState("~/");
    const [browserData, setBrowserData] = useState<DirectoryBrowseResponse | undefined>(undefined);
    const [browserLoading, setBrowserLoading] = useState(false);
    const [browserError, setBrowserError] = useState<string | undefined>(undefined);
    const [includeHidden, setIncludeHidden] = useState(false);
    const browseReqIdRef = useRef(0);

    // Re-sync defaults if instances arrive after mount
    useEffect(() => {
        if (userTouchedInstanceRef.current || instances.length === 0) {
            return;
        }
        const preferred = pickPreferredInstanceName(instances);
        const currentEntry = instances.find((entry) => entry.name === instance);
        if (currentEntry === undefined || !currentEntry.ready) {
            setInstance(preferred);
        }
    }, [instances, instance]);

    // Re-sync defaults if drivers arrive after mount
    useEffect(() => {
        if (userTouchedDriverRef.current || drivers.length === 0) {
            return;
        }
        const currentEntry = drivers.find((entry) => entry.config.id === driverId);
        if (
            driverId.length === 0 ||
            currentEntry === undefined ||
            !currentEntry.config.enabled ||
            !currentEntry.available
        ) {
            const preferred = pickPreferredDriverId(drivers);
            if (preferred !== driverId) {
                setDriverId(preferred);
            }
        }
    }, [drivers, driverId]);

    // Fetch directory entries whenever inline browser is open
    useEffect(() => {
        if (!browserOpen || onBrowseDirectory === undefined) {
            return undefined;
        }
        const reqId = ++browseReqIdRef.current;
        setBrowserLoading(true);
        setBrowserError(undefined);
        let cancelled = false;
        void onBrowseDirectory({
            instance: instance.trim().length > 0 ? instance.trim() : undefined,
            path: browserPath,
            includeHidden,
        })
            .then((result) => {
                if (cancelled || reqId !== browseReqIdRef.current) {
                    return;
                }
                setBrowserData(result);
            })
            .catch((err: unknown) => {
                if (cancelled || reqId !== browseReqIdRef.current) {
                    return;
                }
                setBrowserError(err instanceof Error ? err.message : String(err));
            })
            .finally(() => {
                if (!cancelled && reqId === browseReqIdRef.current) {
                    setBrowserLoading(false);
                }
            });
        return () => {
            cancelled = true;
        };
    }, [browserOpen, browserPath, instance, includeHidden, onBrowseDirectory]);

    const instanceOptions: PopoverMenuOption[] = instances.map((entry) => ({
        value: entry.name,
        label: entry.name,
        description: entry.ready
            ? entry.homeDirectory !== undefined
                ? `Ready · ${entry.homeDirectory}`
                : "Ready"
            : "Offline",
        icon: (
            <span
                className={`status-dot ${entry.ready ? "status-dot--completed" : "status-dot--failed"}`}
            />
        ),
    }));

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

    const handleToggleBrowser = (): void => {
        if (!browserOpen) {
            const initial = path.trim().length > 0 && path.trim() !== "." ? path.trim() : "~/";
            setBrowserPath(initial);
            setBrowserOpen(true);
        } else {
            setBrowserOpen(false);
        }
    };

    const handleApplyBrowsedPath = (selectedPath: string): void => {
        setPath(selectedPath);
        if (name.trim().length === 0) {
            const inferred = inferBasename(selectedPath);
            if (inferred.length > 0) {
                setName(inferred);
            }
        }
        setBrowserOpen(false);
    };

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

    const browserDirs = (browserData?.entries ?? []).filter((entry) => entry.kind === "directory");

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
                            onChange={(val) => {
                                userTouchedInstanceRef.current = true;
                                setInstance(val);
                            }}
                        />
                    ) : (
                        <Input
                            id="project-instance"
                            size="md"
                            value={instance}
                            onChange={(event) => {
                                userTouchedInstanceRef.current = true;
                                setInstance(event.target.value);
                            }}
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
                        onChange={(val) => {
                            userTouchedDriverRef.current = true;
                            setDriverId(val);
                        }}
                    />
                </div>
            </div>

            <div className="form-field">
                <label className="form-label" htmlFor="project-path">
                    Workspace Path
                </label>
                <div className="modal-path-row">
                    <Input
                        id="project-path"
                        size="md"
                        dir="ltr"
                        placeholder="/workspace/repo"
                        value={path}
                        onChange={(event) => setPath(event.target.value)}
                        required
                    />
                    {onBrowseDirectory !== undefined ? (
                        <Button
                            variant={browserOpen ? "primary" : "secondary"}
                            size="sm"
                            aria-expanded={browserOpen}
                            onClick={handleToggleBrowser}
                        >
                            <FolderIcon size={13} />
                            <span>Browse ~/</span>
                        </Button>
                    ) : null}
                </div>

                {browserOpen && onBrowseDirectory !== undefined ? (
                    <div className="inline-dir-browser" data-testid="inline-dir-browser">
                        <div className="inline-dir-browser-header">
                            <span
                                className="inline-dir-browser-path mono"
                                dir="ltr"
                                title={browserData?.path ?? browserPath}
                            >
                                {browserData?.path ?? browserPath}
                            </span>
                            <div className="inline-dir-browser-actions">
                                <button
                                    type="button"
                                    className={`palette-hidden-toggle${includeHidden ? " palette-hidden-toggle--active" : ""}`}
                                    title="Toggle hidden folders"
                                    onClick={() => setIncludeHidden((prev) => !prev)}
                                >
                                    .*
                                </button>
                                <Button
                                    variant="primary"
                                    size="xs"
                                    onClick={() =>
                                        handleApplyBrowsedPath(browserData?.path ?? browserPath)
                                    }
                                >
                                    Use folder
                                </Button>
                            </div>
                        </div>

                        {browserError !== undefined ? (
                            <div className="palette-error-banner">{browserError}</div>
                        ) : null}

                        <div className="inline-dir-browser-list">
                            {browserData?.parentPath !== undefined ? (
                                <button
                                    type="button"
                                    className="inline-dir-browser-item"
                                    onClick={() => setBrowserPath(browserData.parentPath ?? "~/")}
                                >
                                    <FolderIcon size={13} />
                                    <span className="mono" dir="ltr">
                                        ..
                                    </span>
                                </button>
                            ) : null}

                            {browserLoading ? (
                                <div className="inline-dir-browser-empty">Loading folders...</div>
                            ) : browserDirs.length === 0 ? (
                                <div className="inline-dir-browser-empty">
                                    No subdirectories in this folder.
                                </div>
                            ) : (
                                browserDirs.map((entry) => (
                                    <button
                                        key={entry.path}
                                        type="button"
                                        className="inline-dir-browser-item"
                                        onClick={() => setBrowserPath(entry.path)}
                                    >
                                        <FolderIcon size={13} />
                                        <span className="mono" dir="ltr">
                                            {entry.name}
                                        </span>
                                    </button>
                                ))
                            )}
                        </div>
                    </div>
                ) : null}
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
    onBrowseDirectory,
    onClose,
    onSubmit,
}: NewProjectModalProps) {
    return (
        <Dialog open={open} title="New Project" onClose={onClose}>
            {open ? (
                <NewProjectForm
                    drivers={drivers}
                    instances={instances}
                    onBrowseDirectory={onBrowseDirectory}
                    onClose={onClose}
                    onSubmit={onSubmit}
                />
            ) : null}
        </Dialog>
    );
}
