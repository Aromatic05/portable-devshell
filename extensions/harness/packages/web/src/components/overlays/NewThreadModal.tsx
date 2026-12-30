import type {
    ApprovalProfile,
    DirectoryBrowseResponse,
} from "@portable-devshell/harness-contracts";
import { useEffect, useMemo, useState } from "react";

import {
    useHarness,
    useHarnessState,
    useI18n,
    useRunAction,
} from "../../context/HarnessContext.js";
import {
    collectDriverModels,
    getLeafPathName,
    normalizeInstances,
    pickBestDefaultDriver,
    type InstanceInfo,
} from "../../lib/format.js";
import styles from "../../styles/Overlays.module.css";
import { Dialog } from "../ui/Dialog.js";
import {
    ArrowLeftIcon,
    ChevronRightIcon,
    FolderIcon,
    GitBranchIcon,
    MonitorIcon,
    ProviderGlyph,
    RefreshIcon,
    SearchIcon,
    XIcon,
} from "../ui/Icons.js";
import {
    Btn,
    Dot,
    EmptyState,
    Field,
    IconBtn,
    Input,
    Segmented,
    SelectMenu,
    Switch,
    Tag,
} from "../ui/Primitives.js";

interface NewThreadUiState {
    readonly mode: "project" | "session";
    readonly query: string;
    readonly step: "instance" | "dir";
    readonly instances: readonly InstanceInfo[];
    readonly selectedInstance: string;
    readonly dirData?: DirectoryBrowseResponse;
    readonly includeHidden: boolean;
    readonly loadingDir: boolean;
    readonly showClone: boolean;
    readonly repoUrl: string;
    readonly cloneFolder: string;
    readonly initGitRepo: boolean;
    readonly projectId: string;
    readonly title: string;
    readonly driverId: string;
    readonly model: string;
    readonly approval: ApprovalProfile;
    readonly useWorktree: boolean;
    readonly parallel: boolean;
    readonly parallelKeys: readonly string[];
    readonly submitting: boolean;
}

export function NewThreadModal({
    onClose,
    initialMode,
    initialParallel,
    initialProjectId,
}: {
    readonly onClose: () => void;
    readonly initialMode?: "project" | "session";
    readonly initialParallel?: boolean;
    readonly initialProjectId?: string;
}) {
    const { client, newThreadIntent } = useHarness();
    const state = useHarnessState();
    const { t } = useI18n();
    const run = useRunAction();

    const projects = useMemo(
        () => Object.values(state.server.projects).sort((a, b) => a.name.localeCompare(b.name)),
        [state.server.projects],
    );
    const drivers = useMemo(
        () => Object.values(state.server.drivers).filter((d) => d.enabled),
        [state.server.drivers],
    );
    const bestDriver = useMemo(() => pickBestDefaultDriver(drivers), [drivers]);

    const [ui, setUi] = useState<NewThreadUiState>(() => ({
        mode:
            initialMode ?? newThreadIntent.mode ?? (projects.length === 0 ? "project" : "session"),
        query: "",
        step: "instance",
        instances: [],
        selectedInstance: "",
        includeHidden: false,
        loadingDir: false,
        showClone: false,
        repoUrl: "",
        cloneFolder: "",
        initGitRepo: false,
        projectId: initialProjectId ?? newThreadIntent.projectId ?? projects[0]?.id ?? "",
        title: "",
        driverId: state.server.settings.defaultDriverInstanceId ?? bestDriver?.id ?? "",
        model: "",
        approval: state.server.settings.defaultApprovalProfile,
        useWorktree: Boolean(state.server.settings.defaultWorktree),
        parallel: initialParallel ?? newThreadIntent.parallel ?? false,
        parallelKeys: [],
        submitting: false,
    }));
    const patch = (p: Partial<NewThreadUiState>) => setUi((prev) => ({ ...prev, ...p }));

    useEffect(() => {
        let alive = true;
        void client.workspace
            .listInstances()
            .then((raw) => {
                if (!alive) return;
                const sorted = [...normalizeInstances(raw)].sort((a, b) =>
                    a.ready === b.ready ? a.name.localeCompare(b.name) : a.ready ? -1 : 1,
                );
                patch({ instances: sorted });
            })
            .catch(() => {});
        return () => {
            alive = false;
        };
    }, [client]);

    const browseDir = (instance: string, path?: string, includeHidden = ui.includeHidden) => {
        patch({
            step: "dir",
            selectedInstance: instance,
            loadingDir: true,
            query: "",
            includeHidden,
        });
        void client.workspace
            .listDirs({ instance, ...(path ? { path } : {}), includeHidden })
            .then((dirData) => patch({ dirData, loadingDir: false }))
            .catch(() => patch({ loadingDir: false }));
    };

    const withSubmit = (fn: () => Promise<void>) =>
        void run(async () => {
            patch({ submitting: true });
            try {
                await fn();
            } finally {
                patch({ submitting: false });
            }
        });

    const openProjectSession = async (projectId: string) => {
        const res = await client.sessions.create({ projectId });
        client.navigate({ view: "chat", sessionId: res.session.id, threadId: res.thread.id });
        onClose();
    };

    const startScratch = () =>
        withSubmit(async () => {
            const proj = await client.projects.openScratch(
                ui.selectedInstance ? { instance: ui.selectedInstance } : undefined,
            );
            await openProjectSession(proj.id);
        });

    const addCurrentDirProject = () => {
        const dirPath = ui.dirData?.path;
        if (!dirPath || !ui.selectedInstance) return;
        withSubmit(async () => {
            const proj = await client.projects.create({
                name: getLeafPathName(dirPath, ui.selectedInstance),
                instance: ui.selectedInstance,
                path: dirPath,
            });
            if (ui.initGitRepo) await client.workspace.initGit({ projectId: proj.id });
            await openProjectSession(proj.id);
        });
    };

    const cloneRepoProject = () => {
        const base = ui.dirData?.path;
        const repoUrl = ui.repoUrl.trim();
        if (!base || !repoUrl) return;
        const folder =
            ui.cloneFolder.trim() ||
            repoUrl
                .replace(/\.git$/u, "")
                .split("/")
                .pop() ||
            "repo";
        withSubmit(async () => {
            const cloned = await client.workspace.cloneGit({
                repoUrl,
                destPath: `${base.replace(/\/+$/u, "")}/${folder}`,
            });
            const proj = await client.projects.create({
                name: getLeafPathName(cloned.path, folder),
                instance: ui.selectedInstance || "local",
                path: cloned.path,
            });
            await openProjectSession(proj.id);
        });
    };

    const activeDriver = drivers.find((d) => d.id === ui.driverId) ?? bestDriver ?? drivers[0];
    const driverModels = useMemo(() => collectDriverModels(activeDriver), [activeDriver]);
    const allParallelModels = useMemo(
        () =>
            drivers.flatMap((d) =>
                collectDriverModels(d).map((m) => ({
                    key: `${d.id}::${m.id}`,
                    driver: d,
                    model: m,
                })),
            ),
        [drivers],
    );

    const launchSession = () =>
        withSubmit(async () => {
            const projectId = ui.projectId || (await client.projects.openScratch()).id;
            if (ui.parallel) {
                const chosen = ui.parallelKeys.flatMap((k) => {
                    const [driverInstanceId, model] = k.split("::");
                    return driverInstanceId && model ? [{ driverInstanceId, model }] : [];
                });
                if (chosen.length < 2) return;
                const groupId = `grp_${Date.now()}`;
                const groupName = ui.title.trim() || t("Model Group");
                let first: { sessionId: string; threadId: string } | undefined;
                for (const it of chosen) {
                    const res = await client.sessions.create({
                        projectId,
                        driverInstanceId: it.driverInstanceId,
                        model: it.model,
                        approvalProfile: ui.approval,
                        useWorktree: true,
                        groupId,
                        groupName,
                        ...(ui.title.trim() ? { title: `${ui.title.trim()} (${it.model})` } : {}),
                    });
                    first ??= { sessionId: res.session.id, threadId: res.thread.id };
                }
                if (first) client.navigate({ view: "chat", ...first });
            } else {
                const res = await client.sessions.create({
                    projectId,
                    ...(ui.title.trim() ? { title: ui.title.trim() } : {}),
                    ...(activeDriver ? { driverInstanceId: activeDriver.id } : {}),
                    ...(ui.model ? { model: ui.model } : {}),
                    approvalProfile: ui.approval,
                    useWorktree: ui.useWorktree,
                });
                client.navigate({
                    view: "chat",
                    sessionId: res.session.id,
                    threadId: res.thread.id,
                });
            }
            onClose();
        });

    const q = ui.query.trim().toLowerCase();
    const filteredInstances = ui.instances.filter(
        (i) =>
            !q ||
            i.name.toLowerCase().includes(q) ||
            (i.homeDirectory ?? "").toLowerCase().includes(q),
    );
    const filteredDirs = (ui.dirData?.entries ?? []).filter(
        (e) => e.isDirectory && (!q || e.name.toLowerCase().includes(q)),
    );

    return (
        <Dialog
            open
            bare
            title={ui.mode === "project" ? t("Add Project") : t("New Session")}
            className={styles.newThreadDialog}
            onClose={onClose}
            testId="new-thread-modal"
        >
            <div className={styles.paletteSearchHead}>
                {ui.mode === "project" ? (
                    <>
                        <SearchIcon size={15} className="h-muted-icon" />
                        <input
                            autoFocus
                            className={styles.paletteSearchInput}
                            value={ui.query}
                            placeholder={
                                ui.step === "instance"
                                    ? `${t("Add Project")} · ${t("Instances")}`
                                    : t("Filter...")
                            }
                            onChange={(e) => patch({ query: e.target.value })}
                        />
                    </>
                ) : (
                    <span className="h-dialog-title h-grow">{t("New Session")}</span>
                )}
                <Segmented
                    value={ui.mode}
                    options={[
                        { value: "project", label: t("Add Project") },
                        { value: "session", label: t("New Session") },
                    ]}
                    onChange={(mode) => patch({ mode, query: "" })}
                />
                <IconBtn label={t("Close dialog")} onClick={onClose}>
                    <XIcon size={15} />
                </IconBtn>
            </div>

            <div className="h-dialog-body">
                {ui.mode === "project" ? (
                    ui.step === "instance" ? (
                        <>
                            {filteredInstances.length === 0 ? (
                                <EmptyState
                                    icon={<MonitorIcon size={18} />}
                                    title={t("No DevShell worker instances reported.")}
                                />
                            ) : (
                                <div className="h-col" style={{ gap: 4 }}>
                                    {filteredInstances.map((inst) => (
                                        <button
                                            key={inst.name}
                                            type="button"
                                            className={styles.dirRow}
                                            onClick={() => browseDir(inst.name, inst.homeDirectory)}
                                        >
                                            <span className={styles.row} style={{ minWidth: 0 }}>
                                                <Dot status={inst.ready ? "completed" : "failed"} />
                                                <MonitorIcon size={14} />
                                                <strong>{inst.name}</strong>
                                                {inst.homeDirectory && (
                                                    <span className={`${styles.muted} h-ellipsis`}>
                                                        {inst.homeDirectory}
                                                    </span>
                                                )}
                                            </span>
                                            <span className={styles.row}>
                                                <Tag variant={inst.ready ? "emerald" : "rose"}>
                                                    {inst.ready ? t("Ready") : t("Offline")}
                                                </Tag>
                                                <ChevronRightIcon size={13} />
                                            </span>
                                        </button>
                                    ))}
                                </div>
                            )}
                            <div className="h-between">
                                <Btn size="xs" variant="ghost" onClick={startScratch}>
                                    {t("Start without a project")}
                                </Btn>
                                <span className={styles.muted}>{t("Scratch")}</span>
                            </div>
                        </>
                    ) : (
                        <>
                            <div className="h-between">
                                <Btn
                                    size="xs"
                                    icon={<ArrowLeftIcon size={12} />}
                                    onClick={() => patch({ step: "instance", query: "" })}
                                >
                                    {ui.selectedInstance}
                                </Btn>
                                <div className={styles.row}>
                                    <Btn
                                        size="xs"
                                        variant={ui.showClone ? "primary" : "secondary"}
                                        icon={<GitBranchIcon size={12} />}
                                        onClick={() => patch({ showClone: !ui.showClone })}
                                    >
                                        {t("Clone")}
                                    </Btn>
                                    <Btn
                                        size="xs"
                                        variant="ghost"
                                        onClick={() =>
                                            browseDir(
                                                ui.selectedInstance,
                                                ui.dirData?.path,
                                                !ui.includeHidden,
                                            )
                                        }
                                    >
                                        {t("Toggle dotfiles")}
                                    </Btn>
                                </div>
                            </div>
                            {ui.showClone && (
                                <div className={styles.itemCard}>
                                    <div className={styles.settingsGrid2}>
                                        <Input
                                            placeholder="https://github.com/org/repo.git"
                                            value={ui.repoUrl}
                                            onChange={(e) => patch({ repoUrl: e.target.value })}
                                        />
                                        <Input
                                            placeholder={t("Name")}
                                            value={ui.cloneFolder}
                                            onChange={(e) => patch({ cloneFolder: e.target.value })}
                                        />
                                    </div>
                                    <div className="h-between">
                                        <span className={styles.muted}>{ui.dirData?.path}</span>
                                        <Btn
                                            size="xs"
                                            variant="primary"
                                            disabled={ui.submitting || !ui.repoUrl.trim()}
                                            onClick={cloneRepoProject}
                                        >
                                            {ui.submitting ? t("Cloning...") : t("Clone")}
                                        </Btn>
                                    </div>
                                </div>
                            )}
                            <div className={styles.dirBrowser}>
                                <div className={styles.dirBrowserHead}>
                                    <span className="h-ellipsis">
                                        {ui.dirData?.path ?? t("Loading directories...")}
                                    </span>
                                    <div className={styles.row}>
                                        {ui.dirData?.parentPath && (
                                            <Btn
                                                size="xs"
                                                variant="ghost"
                                                onClick={() =>
                                                    browseDir(
                                                        ui.selectedInstance,
                                                        ui.dirData?.parentPath,
                                                    )
                                                }
                                            >
                                                {t("Up")}
                                            </Btn>
                                        )}
                                        <IconBtn
                                            label={t("Refresh")}
                                            onClick={() =>
                                                browseDir(ui.selectedInstance, ui.dirData?.path)
                                            }
                                        >
                                            <RefreshIcon size={12} />
                                        </IconBtn>
                                    </div>
                                </div>
                                <div className={styles.dirBrowserList}>
                                    {ui.loadingDir ? (
                                        <div className={styles.muted} style={{ padding: 10 }}>
                                            {t("Loading directories...")}
                                        </div>
                                    ) : (
                                        filteredDirs.map((e) => (
                                            <button
                                                key={e.path}
                                                type="button"
                                                className={styles.dirRow}
                                                onClick={() =>
                                                    browseDir(ui.selectedInstance, e.path)
                                                }
                                            >
                                                <span className={styles.row}>
                                                    <FolderIcon size={13} />
                                                    <span>{e.name}</span>
                                                </span>
                                                <ChevronRightIcon size={12} />
                                            </button>
                                        ))
                                    )}
                                </div>
                            </div>
                            <div className="h-between">
                                <Switch
                                    checked={ui.initGitRepo}
                                    label="git init"
                                    onChange={(initGitRepo) => patch({ initGitRepo })}
                                />
                                <Btn
                                    size="sm"
                                    variant="primary"
                                    disabled={ui.submitting || !ui.dirData?.path}
                                    onClick={addCurrentDirProject}
                                >
                                    {ui.submitting ? t("Creating...") : t("Add Project")}
                                </Btn>
                            </div>
                        </>
                    )
                ) : (
                    <>
                        {projects.length === 0 && (
                            <div className={styles.muted}>
                                {t(
                                    "No projects configured yet. Start a scratch session without a project, or create a project first.",
                                )}
                            </div>
                        )}
                        <div className={styles.settingsGrid2}>
                            <Field label={t("Project")}>
                                <SelectMenu
                                    value={ui.projectId}
                                    ariaLabel={t("Project")}
                                    options={[
                                        { value: "", label: t("Start without a project") },
                                        ...projects
                                            .filter((p) => !q || p.name.toLowerCase().includes(q))
                                            .map((p) => ({
                                                value: p.id,
                                                label: p.name,
                                                description: p.path,
                                            })),
                                    ]}
                                    onChange={(projectId) => patch({ projectId })}
                                />
                            </Field>
                            <Field label={t("Session Title (optional)")}>
                                <Input
                                    placeholder={t("Implement streaming diff review")}
                                    value={ui.title}
                                    onChange={(e) => patch({ title: e.target.value })}
                                />
                            </Field>
                        </div>
                        <Switch
                            checked={ui.parallel}
                            label={t("Multi-model parallel launch (isolated worktrees)")}
                            onChange={(parallel) => patch({ parallel })}
                        />
                        {ui.parallel ? (
                            <div className="h-col" style={{ gap: 6 }}>
                                <div className={styles.muted}>
                                    {t(
                                        "Select 2 or more models to launch in parallel under a shared group:",
                                    )}
                                </div>
                                <div className={styles.parallelModelsGrid}>
                                    {allParallelModels.map(({ key, driver, model }) => {
                                        const on = ui.parallelKeys.includes(key);
                                        return (
                                            <button
                                                key={key}
                                                type="button"
                                                className={`${styles.parallelModelCard}${on ? ` ${styles.parallelModelCardActive}` : ""}`}
                                                onClick={() =>
                                                    patch({
                                                        parallelKeys: on
                                                            ? ui.parallelKeys.filter(
                                                                  (x) => x !== key,
                                                              )
                                                            : [...ui.parallelKeys, key],
                                                    })
                                                }
                                            >
                                                <ProviderGlyph driverConfig={driver} size={13} />
                                                <span className="h-ellipsis">
                                                    {model.name || model.id}
                                                </span>
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>
                        ) : (
                            <>
                                <div className={styles.settingsGrid2}>
                                    <Field label={t("Engine Driver")}>
                                        <SelectMenu
                                            value={activeDriver?.id ?? ""}
                                            ariaLabel={t("Engine Driver")}
                                            options={drivers.map((d) => ({
                                                value: d.id,
                                                label: d.name,
                                            }))}
                                            onChange={(driverId) => patch({ driverId, model: "" })}
                                        />
                                    </Field>
                                    <Field label={t("Model (optional)")}>
                                        <SelectMenu
                                            value={ui.model}
                                            ariaLabel={t("Model (optional)")}
                                            options={[
                                                { value: "", label: t("Default") },
                                                ...driverModels.map((m) => ({
                                                    value: m.id,
                                                    label: m.name || m.id,
                                                })),
                                            ]}
                                            onChange={(model) => patch({ model })}
                                        />
                                    </Field>
                                    <Field label={t("Approval Profile")}>
                                        <SelectMenu
                                            value={ui.approval}
                                            ariaLabel={t("Approval Profile")}
                                            options={[
                                                { value: "plan", label: t("Plan") },
                                                { value: "ask", label: t("Supervised") },
                                                {
                                                    value: "workspace-auto",
                                                    label: t("Workspace Auto"),
                                                },
                                                { value: "auto", label: t("Full Access") },
                                            ]}
                                            onChange={(approval) => patch({ approval })}
                                        />
                                    </Field>
                                </div>
                                <Switch
                                    checked={ui.useWorktree}
                                    label={t("Create dedicated Git worktree branch")}
                                    onChange={(useWorktree) => patch({ useWorktree })}
                                />
                            </>
                        )}
                        <div className="h-between">
                            <Btn size="xs" variant="ghost" onClick={startScratch}>
                                {t("Start without a project")}
                            </Btn>
                            <Btn
                                size="sm"
                                variant="primary"
                                disabled={
                                    ui.submitting || (ui.parallel && ui.parallelKeys.length < 2)
                                }
                                onClick={launchSession}
                            >
                                {ui.submitting
                                    ? t("Starting...")
                                    : ui.parallel
                                      ? t("Launch {count} Parallel", {
                                            count: ui.parallelKeys.length,
                                        })
                                      : t("Start Session")}
                            </Btn>
                        </div>
                    </>
                )}
            </div>
        </Dialog>
    );
}
