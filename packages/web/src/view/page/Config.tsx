import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
    canRebuildWorker,
    configInstanceChangedPaths,
    configInstanceRequiresRestart,
    Errors,
    Input,
} from "@portable-devshell/shared";
import type { ConfigDraft, ConfigView, JsonValue } from "@portable-devshell/shared";

import { ObjectField, type FieldSpec } from "../component/ObjectField.js";
import { ListInput } from "../component/ListInput.js";
import { useDomainSnapshot, useWebDomains } from "../../app/domain/Context.js";
import { useUnsavedChangesGuard } from "../../app/UnsavedChanges.js";
import type { WebStore } from "../../state/Store.js";
import {
    configInstances,
    buildInstancePatch,
    formatRemoteInstanceList,
    parseRemoteInstanceList,
    parseTagList,
    remoteAccessMode,
    stripViewOnlyInstanceFields,
} from "./ConfigDraft.js";

export function Config({
    disabled,
    instance,
    store,
}: {
    disabled: boolean;
    instance?: string;
    store: WebStore;
}) {
    const domains = useWebDomains();
    const config = useDomainSnapshot(domains.config);
    const instancesState = useDomainSnapshot(domains.instances);
    const server = useDomainSnapshot(domains.server);
    const configView = config.view;
    const instances = useMemo(() => configInstances(configView), [configView]);
    const selectedName =
        instance === undefined
            ? instances[0]?.name
            : instances.some((entry) => entry.name === instance)
              ? instance
              : undefined;
    const serverBaseline = useMemo(
        () => editableInstance(instances.find((entry) => entry.name === selectedName)),
        [instances, selectedName],
    );
    const baselineText = useMemo(() => stringify(serverBaseline), [serverBaseline]);
    const [editor, setEditor] = useState({ baselineText, text: baselineText });
    const draftText = editor.text;
    const baseline = useMemo(() => parseInstance(editor.baselineText).value, [editor.baselineText]);
    function setDraftText(text: string): void {
        setEditor((previous) => ({ ...previous, text }));
    }
    const [busy, setBusy] = useState(false);
    const [restartRecovery, setRestartRecovery] = useState(false);
    const [remoteAllowlistOpen, setRemoteAllowlistOpen] = useState(false);
    const epoch = useRef(0);
    const working = useRef(false);
    const storeState = useSyncExternalStore(
        store.subscribe,
        () => store.state,
        () => store.state,
    );
    const [feedback, setFeedback] = useState<{
        kind: "error" | "success";
        text: string;
    }>();

    useEffect(() => {
        epoch.current += 1;
        working.current = false;
        setBusy(false);
        setRestartRecovery(false);
        setRemoteAllowlistOpen(false);
        setEditor({ baselineText, text: baselineText });
        setFeedback(undefined);
        return () => {
            epoch.current += 1;
        };
    }, [selectedName]);
    useEffect(() => {
        setEditor((previous) =>
            previous.text === previous.baselineText
                ? { baselineText, text: baselineText }
                : previous,
        );
    }, [baselineText]);

    const parsed = useMemo(() => parseInstance(draftText), [draftText]);
    const changedPaths =
        parsed.value !== undefined && baseline !== undefined
            ? configInstanceChangedPaths(baseline, parsed.value)
            : [];
    const dirty =
        parsed.value === undefined || baseline === undefined
            ? draftText !== editor.baselineText
            : changedPaths.length > 0;
    useUnsavedChangesGuard(dirty);
    const restartRequired =
        parsed.value !== undefined && baseline !== undefined
            ? configInstanceRequiresRestart(baseline, parsed.value)
            : false;
    const snapshot =
        selectedName === undefined
            ? undefined
            : instancesState.instances.find((entry) => entry.name === selectedName)?.snapshot;
    const running = snapshot?.daemonState === "running" || snapshot?.ready === true;
    const selfManaged = snapshot?.reverse?.managementMode === "selfManaged";
    const needsRemoteStop = selfManaged && restartRequired && !canRebuildWorker(snapshot);
    const operationPending =
        busy ||
        storeState.operations["config:update"] !== undefined ||
        storeState.operations["config:validate"] !== undefined;
    const interactive = server.status === "online" && !disabled && !operationPending;

    function updateDraft(path: string, value: JsonValue | undefined): void {
        if (parsed.value === undefined) return;
        setDraftText(stringify(setPath(parsed.value, path, value)));
        setFeedback(undefined);
    }

    async function validate(requestEpoch: number): Promise<boolean> {
        if (selectedName === undefined || parsed.value === undefined) {
            setFeedback({
                kind: "error",
                text: parsed.error ?? "Select an instance first.",
            });
            return false;
        }
        const draft = fullValidationDraft(configView, selectedName, parsed.value);
        const succeeded = await store.validateConfig(draft);
        if (requestEpoch !== epoch.current) return false;
        setFeedback(
            succeeded
                ? { kind: "success", text: "Configuration is valid." }
                : {
                      kind: "error",
                      text:
                          store.operationFailure("config:validate") ??
                          "Configuration validation failed.",
                  },
        );
        return succeeded;
    }

    async function save(restart: boolean): Promise<void> {
        if (
            !interactive ||
            working.current ||
            selectedName === undefined ||
            parsed.value === undefined
        )
            return;
        working.current = true;
        setBusy(true);
        const requestEpoch = epoch.current;
        const current = () => requestEpoch === epoch.current;
        try {
            if (!(await validate(requestEpoch))) return;
            if ((restart && selfManaged) || needsRemoteStop) {
                setFeedback({
                    kind: "error",
                    text: `Instance ${selectedName} is self-managed; stop it on the remote machine before saving.`,
                });
                return;
            }
            if (!restart && restartRequired && running) {
                setFeedback({
                    kind: "error",
                    text: "These changes require a worker restart. Use Save & Restart or stop the instance first.",
                });
                return;
            }
            let stopped = false;
            if (restart && running) {
                if (!(await store.stop(selectedName))) {
                    if (!current()) return;
                    setFeedback({
                        kind: "error",
                        text:
                            store.operationFailure(`stop:${selectedName}`) ??
                            `Could not stop ${selectedName}.`,
                    });
                    return;
                }
                stopped = true;
            }
            const succeeded = await store.updateConfig({
                instance: {
                    instanceName: selectedName,
                    patch: buildInstancePatch(parsed.value, baseline),
                },
            });
            if (!succeeded) {
                const failure =
                    store.operationFailure("config:update") ?? "Configuration could not be saved.";
                const restored = !stopped || (await store.start(selectedName));
                if (!current()) return;
                setRestartRecovery(!restored);
                setFeedback({
                    kind: "error",
                    text: restored
                        ? failure
                        : `${failure} Recovery start failed: ${store.operationFailure(`start:${selectedName}`)}`,
                });
                return;
            }
            if (current()) setEditor({ baselineText: draftText, text: draftText });
            if (stopped) {
                if (!(await store.start(selectedName))) {
                    if (!current()) return;
                    setRestartRecovery(true);
                    setFeedback({
                        kind: "error",
                        text: `Configuration saved, but the worker could not be restarted: ${store.operationFailure(`start:${selectedName}`)}`,
                    });
                    return;
                }
            }
            if (!current()) return;
            if (stopped) setRestartRecovery(false);
            setFeedback({
                kind: "success",
                text: stopped
                    ? "Configuration saved and worker restarted."
                    : "Configuration saved.",
            });
        } finally {
            if (current()) {
                working.current = false;
                setBusy(false);
            }
        }
    }

    async function runValidation(): Promise<void> {
        if (!interactive || working.current) return;
        working.current = true;
        setBusy(true);
        const requestEpoch = epoch.current;
        try {
            await validate(requestEpoch);
        } finally {
            if (requestEpoch === epoch.current) {
                working.current = false;
                setBusy(false);
            }
        }
    }

    async function reload(): Promise<void> {
        if (!interactive || working.current) return;
        working.current = true;
        setBusy(true);
        const requestEpoch = epoch.current;
        try {
            await domains.config.refresh();
            if (requestEpoch !== epoch.current) return;
            const failure = domains.config.state.failure;
            if (failure !== undefined) throw failure;
            const next = editableInstance(
                configInstances(domains.config.state.view).find(
                    (entry) => entry.name === selectedName,
                ),
            );
            const text = stringify(next);
            setRemoteAllowlistOpen(false);
            setEditor({ baselineText: text, text });
            setFeedback({ kind: "success", text: "Reloaded from Control." });
        } catch (error) {
            if (requestEpoch === epoch.current)
                setFeedback({ kind: "error", text: Errors.message(error) });
        } finally {
            if (requestEpoch === epoch.current) {
                working.current = false;
                setBusy(false);
            }
        }
    }

    async function retryStart(): Promise<void> {
        if (!interactive || working.current || selectedName === undefined) return;
        working.current = true;
        setBusy(true);
        const requestEpoch = epoch.current;
        try {
            const succeeded = await store.start(selectedName);
            if (requestEpoch !== epoch.current) return;
            setRestartRecovery(!succeeded);
            setFeedback(
                succeeded
                    ? { kind: "success", text: "Worker restarted." }
                    : {
                          kind: "error",
                          text:
                              store.operationFailure(`start:${selectedName}`) ??
                              `Could not start ${selectedName}.`,
                      },
            );
        } finally {
            if (requestEpoch === epoch.current) {
                working.current = false;
                setBusy(false);
            }
        }
    }

    if (selectedName === undefined) {
        return (
            <section className="config-page instance-subview">
                <h3>Config</h3>
                <p className="empty">
                    {instance === undefined
                        ? "No instance configuration is available."
                        : `No configuration is available for ${instance}.`}
                </p>
            </section>
        );
    }

    const locked = !interactive || parsed.value === undefined;
    const provider = readPath(parsed.value, "provider") ?? "local";
    const field = (path: string, label: string, spec?: Omit<FieldSpec, "label">) => (
        <ObjectField
            key={path}
            spec={{ label, ...spec }}
            value={readPath(parsed.value, path)}
            disabled={locked}
            change={(value) => updateDraft(path, value)}
        />
    );
    const rawRemote = readPath(parsed.value, "security.remote");
    const derivedRemoteMode = remoteAccessMode(rawRemote);
    const effectiveRemoteMode =
        derivedRemoteMode === "none" && remoteAllowlistOpen ? "allowlist" : derivedRemoteMode;

    return (
        <section className="config-page instance-subview">
            <div className="instance-subview-heading">
                <h3>Config</h3>
                <p className="hint">Persisted configuration for {selectedName}.</p>
            </div>

            <article className="config-editor-panel">
                <div className="config-editor-summary">
                    <strong>{selectedName}</strong>
                    <span>
                        {operationPending ? "Working…" : dirty ? "Unsaved changes" : "Saved"}
                    </span>
                    <span>
                        Apply:{" "}
                        {restartRequired ? (selfManaged ? "remote restart" : "restart") : "hot"}
                    </span>
                    <span>Worker: {snapshot?.daemonState ?? "unknown"}</span>
                </div>
                {needsRemoteStop ? (
                    <p className="hint">
                        Stop {selectedName} on the remote machine before saving these changes. Wait
                        for it to disconnect, then save and restart it there.
                    </p>
                ) : selfManaged && restartRequired ? (
                    <p className="hint">
                        Worker offline. Control cannot verify a remote stop. Saved changes apply on
                        reconnection.
                    </p>
                ) : null}
                <div className="control-grid config-structured-grid">
                    <article className="card">
                        <h3>General</h3>
                        <div className="form-grid">
                            {field("enabled", "Instance enabled", {
                                type: "boolean",
                                initial: true,
                            })}
                            {field("provider", "Provider", {
                                options: ["local", "ssh", "docker", "podman", "reverse"],
                                initial: "local",
                            })}
                            {field("description", "Description", {
                                wide: true,
                                maxLength: 256,
                                placeholder: "Optional instance description",
                            })}
                            <label className="form-field wide">
                                <span>Tags</span>
                                <ListInput
                                    disabled={locked}
                                    value={stringListValue(parsed.value, "tags")}
                                    onChange={(raw) => updateDraft("tags", parseTagList(raw))}
                                />
                            </label>
                            {provider === "ssh" &&
                                field("ssh.command", "SSH command", { wide: true, required: true })}
                            {provider === "docker" && field("dockerBinary", "Docker binary")}
                            {provider === "podman" && field("podmanBinary", "Podman binary")}
                        </div>
                    </article>
                    <article className="card">
                        <h3>MCP & Workspace</h3>
                        <div className="form-grid">
                            {field("mcp.enabled", "MCP enabled", {
                                type: "boolean",
                                initial: true,
                            })}
                            {field("mcp.path", "MCP path", {
                                readOnly: true,
                                initial: `/${selectedName}/mcp`,
                            })}
                            {field("workspace.enabled", "Workspace enabled", { type: "boolean" })}
                            {field("workspace.inlineToolCalls", "Inline ToolCall UI (optional)", {
                                type: "boolean",
                            })}
                        </div>
                    </article>
                    <article className="card">
                        <h3>Security</h3>
                        <div className="form-grid">
                            {field("security.mode", "Security mode", {
                                options: ["disabled", "workspace"],
                                initial: "disabled",
                            })}
                            <Field label="Remote instance access">
                                <select
                                    disabled={!interactive || parsed.value === undefined}
                                    onChange={(event) => {
                                        const nextMode = event.target.value;
                                        if (nextMode === "all") {
                                            setRemoteAllowlistOpen(false);
                                            updateDraft("security.remote", ["*"]);
                                        } else if (nextMode === "none") {
                                            setRemoteAllowlistOpen(false);
                                            updateDraft("security.remote", []);
                                        } else {
                                            setRemoteAllowlistOpen(true);
                                            if (derivedRemoteMode === "all") {
                                                updateDraft("security.remote", []);
                                            }
                                        }
                                    }}
                                    value={effectiveRemoteMode}
                                >
                                    <option value="all">All instances (*)</option>
                                    <option value="allowlist">Specific instances</option>
                                    <option value="none">Disabled (none)</option>
                                </select>
                            </Field>
                            {effectiveRemoteMode === "allowlist" ? (
                                <Field label="Allowed remote instances" wide>
                                    <ListInput
                                        disabled={!interactive || parsed.value === undefined}
                                        onChange={(raw) => {
                                            const next = parseRemoteInstanceList(raw);
                                            if (next.includes("*")) {
                                                setRemoteAllowlistOpen(false);
                                            }
                                            updateDraft("security.remote", next);
                                        }}
                                        value={formatRemoteInstanceList(rawRemote)}
                                    />
                                </Field>
                            ) : null}
                            {field("approvalPolicy.mode", "Approval mode", {
                                options: ["disabled", "allow", "ask", "deny"],
                                initial: "disabled",
                            })}
                        </div>
                    </article>

                    <article className="card config-runtime-card">
                        <details className="config-collapsible-section">
                            <summary>
                                <h3>Runtime &amp; scheduler</h3>
                                <span className="hint">
                                    Logs, retention &amp; concurrency limits
                                </span>
                            </summary>
                            <div className="form-grid">
                                {Object.entries({
                                    "logs.retentionDays": "Log retention days",
                                    "logs.maxBytes": "Log max bytes",
                                    "logs.eventBufferSize": "Log event buffer size",
                                    "tools.scheduler.maxRunning": "Max running tools",
                                    "tools.scheduler.maxRunningPerSession":
                                        "Max running per session",
                                    "tools.scheduler.queueDepth": "Queue depth",
                                    "tools.scheduler.queueDepthPerSession":
                                        "Queue depth per session",
                                    "tools.scheduler.queueTimeoutMs": "Queue timeout ms",
                                }).map(([key, label]) =>
                                    field(key, label, { type: "number", min: 0 }),
                                )}
                            </div>
                        </details>
                    </article>
                </div>
                <details className="config-advanced-editor">
                    <summary>Advanced instance JSON</summary>
                    <label className="form-field wide">
                        <span className="sr-only">Advanced instance JSON</span>
                        <textarea
                            aria-label="Advanced instance JSON"
                            disabled={!interactive}
                            onChange={(event) => {
                                setDraftText(event.target.value);
                                setFeedback(undefined);
                            }}
                            rows={18}
                            spellCheck={false}
                            value={draftText}
                        />
                    </label>
                </details>
                {changedPaths.length === 0 || parsed.value === undefined ? null : (
                    <details className="config-change-summary">
                        <summary>
                            {changedPaths.length} pending change
                            {changedPaths.length === 1 ? "" : "s"}
                        </summary>
                        <ul>
                            {changedPaths.map((path) => (
                                <li key={path}>{path}</li>
                            ))}
                        </ul>
                    </details>
                )}
                {parsed.error === undefined ? null : (
                    <p className="error" role="alert">
                        {parsed.error}
                    </p>
                )}
                {feedback === undefined ? null : (
                    <p
                        className={feedback.kind === "error" ? "error" : "notice"}
                        role={feedback.kind === "error" ? "alert" : "status"}
                    >
                        {feedback.text}
                    </p>
                )}
                <div className={`sticky-save-bar${dirty ? " is-dirty" : ""}`}>
                    <div className="actions">
                        {restartRecovery ? (
                            <button
                                disabled={!interactive}
                                onClick={() => void retryStart()}
                                type="button"
                            >
                                Retry Start
                            </button>
                        ) : null}
                        <button
                            disabled={!interactive}
                            onClick={() => {
                                setRemoteAllowlistOpen(false);
                                setEditor({ baselineText, text: baselineText });
                                setFeedback(undefined);
                            }}
                            type="button"
                        >
                            Cancel
                        </button>
                        <button disabled={!interactive} onClick={() => void reload()} type="button">
                            Reload
                        </button>
                        <button
                            disabled={!interactive || parsed.value === undefined}
                            onClick={() => void runValidation()}
                            type="button"
                        >
                            Validate
                        </button>
                        <button
                            disabled={
                                !interactive ||
                                !dirty ||
                                parsed.value === undefined ||
                                needsRemoteStop ||
                                (restartRequired && running)
                            }
                            onClick={() => void save(false)}
                            type="button"
                        >
                            Save Only
                        </button>
                        <button
                            className="primary"
                            disabled={
                                !interactive ||
                                !dirty ||
                                parsed.value === undefined ||
                                !restartRequired ||
                                !running ||
                                selfManaged === true
                            }
                            onClick={() => void save(true)}
                            type="button"
                        >
                            Save &amp; Restart
                        </button>
                    </div>
                </div>
            </article>
        </section>
    );
}

function editableInstance(
    value: (Record<string, JsonValue> & { name: string }) | undefined,
): Record<string, JsonValue> | undefined {
    return value === undefined ? undefined : stripViewOnlyInstanceFields(value);
}

function parseInstance(raw: string): {
    error?: string;
    value?: Record<string, JsonValue>;
} {
    try {
        const value: unknown = JSON.parse(raw);
        if (typeof value !== "object" || value === null || Array.isArray(value))
            return { error: "Instance configuration must be a JSON object." };
        const record = value as Record<string, JsonValue>;
        if (typeof record.name !== "string" || record.name.length === 0)
            return { error: "Instance configuration requires name." };
        if (typeof record.provider !== "string")
            return { error: "Instance configuration requires provider." };
        return { value: record };
    } catch (error) {
        return { error: `Invalid JSON: ${Errors.message(error)}` };
    }
}

function fullValidationDraft(
    configView: ConfigView | undefined,
    selected: string,
    next: Record<string, JsonValue>,
): ConfigDraft {
    const cleanNext = stripViewOnlyInstanceFields(next);
    const instances = configView?.instances
        ? configInstances(configView).map(
              (entry) =>
                  (entry.name === selected
                      ? cleanNext
                      : stripViewOnlyInstanceFields(entry)) as never,
          )
        : [cleanNext as never];
    return {
        control: Input.asRecord(configView?.control) as ConfigDraft["control"],
        instances,
        mcp: Input.asRecord(configView?.mcp) as ConfigDraft["mcp"],
        web: Input.asRecord(configView?.web) as ConfigDraft["web"],
    };
}

function stringify(value: Record<string, JsonValue> | undefined): string {
    return JSON.stringify(value ?? {}, null, 2);
}

function readPath(
    value: Record<string, JsonValue> | undefined,
    path: string,
): JsonValue | undefined {
    let current: JsonValue | undefined = value;
    for (const segment of path.split(".")) {
        const record: Record<string, JsonValue> | undefined = Input.asRecord(current);
        if (record === undefined) return undefined;
        current = record[segment];
    }
    return current;
}

function setPath(
    value: Record<string, JsonValue>,
    path: string,
    next: JsonValue | undefined,
): Record<string, JsonValue> {
    const root = structuredClone(value) as Record<string, JsonValue>;
    const segments = path.split(".");
    let current = root;
    for (const segment of segments.slice(0, -1)) {
        const existing = Input.asRecord(current[segment]);
        const child = existing === undefined ? {} : { ...existing };
        current[segment] = child;
        current = child;
    }
    const leaf = segments.at(-1)!;
    if (next === undefined) delete current[leaf];
    else current[leaf] = next;
    return root;
}

function stringListValue(value: Record<string, JsonValue> | undefined, path: string): string {
    const current = readPath(value, path);
    return Array.isArray(current)
        ? current.filter((item): item is string => typeof item === "string").join(", ")
        : "";
}

function Field({
    children,
    label,
    wide = false,
}: {
    children: React.ReactNode;
    label: string;
    wide?: boolean;
}) {
    return (
        <label className={wide ? "form-field wide" : "form-field"}>
            <span>{label}</span>
            {children}
        </label>
    );
}
