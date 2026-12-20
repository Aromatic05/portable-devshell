import { useEffect, useState } from "react";
import { Input, type JsonValue, type ObjectMethodSummary } from "@portable-devshell/shared";

import { ObjectField, type FieldSpec } from "../../../component/ObjectField.js";

const BUILTIN_METHOD_SUMMARIES: Readonly<Record<string, string>> = {
    cancelMigration: "Cancel an active reverse-link migration.",
    cancelTransfer: "Cancel an in-progress artifact transfer.",
    create: "Create a new item in this collection.",
    createCode: "Generate a one-time reverse pairing code.",
    createInstance: "Create and register a new managed instance.",
    createInstanceSchema: "Retrieve the JSON schema for creating an instance.",
    createInvite: "Create a reverse-connection enrollment invite.",
    createMobilePair: "Create a pairing token for a mobile client.",
    createShare: "Create a temporary download share for an artifact.",
    decideApproval: "Approve or deny a pending command approval request.",
    delete: "Delete an entry or resource.",
    deleteInstance: "Delete a configured instance.",
    deleteWorkspaceEnv: "Remove a saved workspace environment variable.",
    detachInstance: "Detach an instance from active contexts.",
    disable: "Disable this item.",
    disableInstance: "Disable a configured instance.",
    enable: "Enable this item.",
    enableInstance: "Enable a configured instance.",
    ensureAutoSession: "Ensure an automatic execution session exists.",
    explain: "Explain whether an action is allowed or denied by access policy.",
    get: "Fetch the current state record.",
    getMigrationStatus: "Check the status of an ongoing reverse-link migration.",
    getTransfer: "Inspect the status of a specific artifact transfer.",
    getWorkspaceEnv: "Read a workspace environment variable.",
    install: "Install an extension from a local path.",
    installFromCatalog: "Install an official extension from the catalog.",
    list: "List all items in this collection.",
    listApprovals: "List pending and recent approval requests.",
    listCleanupDebts: "List pending cleanup tasks for removed instances.",
    listInstances: "List all registered instances.",
    listInvites: "List active reverse-connection invites.",
    listShares: "List active artifact download shares.",
    listTransfers: "List active and recent artifact transfers.",
    listWorkspaceEnvs: "List configured workspace environment variables.",
    logs: "Read recent logs for an instance.",
    persistentDelete: "Delete a persistent secret value.",
    persistentList: "List persistent secret keys.",
    persistentSet: "Store or update a persistent secret value.",
    ping: "Verify control server responsiveness.",
    putToFile: "Write a secret value into a target file.",
    readImage: "Read an artifact image payload.",
    reconcileInstance: "Reconcile context bindings for an instance.",
    referenceInstance: "Attach an instance reference to a context.",
    reload: "Reload extension code and re-register its bindings.",
    remove: "Uninstall this extension.",
    rename: "Rename an existing instance.",
    renew: "Extend the lifetime of an active context.",
    resolve: "Resolve context metadata and target bindings.",
    restart: "Restart the control server process.",
    retryCleanupDebt: "Retry a failed instance cleanup task.",
    revoke: "Revoke an active lease or grant.",
    revokeInvite: "Revoke a reverse-connection enrollment invite.",
    revokeShare: "Revoke an active artifact download share.",
    revokeToken: "Revoke a reverse-connection authentication token.",
    rotateToken: "Rotate a reverse-connection authentication token.",
    schema: "Fetch the JSON schema for this configuration.",
    set: "Set a secret or configuration value.",
    setFromFile: "Store a secret value loaded from a file.",
    setWorkspaceEnv: "Set a workspace environment variable.",
    shutdown: "Gracefully shut down the control server.",
    slots: "List available secret storage slots.",
    snapshot: "Fetch a full revisioned state snapshot.",
    snapshotInstances: "Fetch a snapshot of all configured instances.",
    startMigration: "Start migrating a reverse-connected peer.",
    startTransfer: "Start transferring an artifact between instances.",
    status: "Read current runtime status and health.",
    tuiPage: "Invoke a TUI extension page action.",
    tuiPages: "List registered TUI extension pages.",
    unsetWorkspaceEnv: "Unset a workspace environment variable.",
    update: "Apply a partial update to this configuration.",
    updateInstance: "Update configuration for a managed instance.",
    validate: "Validate proposed changes without saving.",
    validateForInstance: "Validate context compatibility with an instance.",
    validateInstanceCreate: "Validate parameters for creating a new instance.",
    validateWorkspaceEnv: "Validate workspace environment settings.",
    viewImage: "Inspect an artifact image with metadata.",
    webApplications: "List web applications provided by extensions.",
    webPage: "Invoke a Web extension page action.",
    webPages: "List registered Web extension pages.",
};

function compactMethodSummary(
    method: ObjectMethodSummary,
    path: string,
): {
    readonly full?: string;
    readonly short: string;
} {
    const raw = (method.summary ?? method.description ?? "").trim();
    if (raw.length > 0) {
        const firstSentence = raw.split(/(?<=[.!?])\s+/u)[0] ?? raw;
        const short =
            firstSentence.length > 100 ? `${firstSentence.slice(0, 97).trimEnd()}…` : firstSentence;
        return { full: raw !== short ? raw : undefined, short };
    }
    if (path.startsWith("/extensions/")) {
        if (method.name === "disable") {
            return { short: "Disable this extension (optional { cascade: true })." };
        }
        if (method.name === "remove") {
            return { short: "Uninstall this extension (optional { purge: true })." };
        }
    }
    return { short: BUILTIN_METHOD_SUMMARIES[method.name] ?? "" };
}

function humanizeParamKey(key: string): string {
    return key
        .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
        .replace(/[_-]+/gu, " ")
        .trim()
        .split(/\s+/u)
        .map((w) => {
            const lower = w.toLowerCase();
            if (lower === "id" || lower === "url" || lower === "mcp" || lower === "cwd") {
                return lower.toUpperCase();
            }
            return lower.charAt(0).toUpperCase() + lower.slice(1);
        })
        .join(" ");
}

function extractFlatFields(
    schema: JsonValue | undefined,
): readonly { key: string; spec: FieldSpec }[] | undefined {
    if (!Input.isRecord(schema) || schema.type !== "object" || !Input.isRecord(schema.properties)) {
        return undefined;
    }
    const required = new Set(
        Array.isArray(schema.required)
            ? schema.required.filter((r): r is string => typeof r === "string")
            : [],
    );
    const entries = Object.entries(schema.properties);
    if (entries.length === 0 || entries.length > 16) return undefined;
    const fields: { key: string; spec: FieldSpec }[] = [];
    for (const [key, prop] of entries) {
        if (!Input.isRecord(prop)) return undefined;
        const t = prop.type;
        if (t !== "string" && t !== "number" && t !== "integer" && t !== "boolean")
            return undefined;
        const options =
            Array.isArray(prop.enum) && prop.enum.every((v): v is string => typeof v === "string")
                ? prop.enum
                : undefined;
        fields.push({
            key,
            spec: {
                label: typeof prop.title === "string" ? prop.title : humanizeParamKey(key),
                ...(options ? { options } : {}),
                ...(typeof prop.description === "string" ? { placeholder: prop.description } : {}),
                required: required.has(key),
                type:
                    t === "boolean"
                        ? "boolean"
                        : t === "number" || t === "integer"
                          ? "number"
                          : "string",
            },
        });
    }
    return fields;
}

export function MethodsPanel({
    allowWorkspace,
    disabled,
    methods,
    mode,
    onInvoke,
    path,
    stateSnapshot,
}: {
    allowWorkspace: boolean;
    disabled?: boolean;
    methods: readonly ObjectMethodSummary[];
    mode: "config" | "methods";
    onInvoke(method: string, input?: JsonValue, workspace?: string): Promise<JsonValue>;
    path: string;
    stateSnapshot?: JsonValue;
}) {
    const visible =
        mode === "config"
            ? methods.filter(
                  (m) =>
                      m.name === "update" ||
                      m.name === "validate" ||
                      m.name === "get" ||
                      m.name === "schema",
              )
            : methods;
    const validateMethod =
        mode === "config" ? methods.find((m) => m.name === "validate" && m.allowed) : undefined;

    if (visible.length === 0) {
        return <p className="explorer-empty-hint">No methods available on this object.</p>;
    }

    return (
        <div className="explorer-methods">
            {visible.map((method) => (
                <MethodCard
                    defaultOpen={mode === "config" && method.name === "update"}
                    disabled={disabled}
                    initialValue={
                        mode === "config" &&
                        (method.name === "update" || method.name === "validate")
                            ? stateSnapshot
                            : undefined
                    }
                    key={`${path}:${method.name}`}
                    needsWorkspace={allowWorkspace && !!method.requiresWorkspace}
                    method={method}
                    onInvoke={onInvoke}
                    path={path}
                    validateMethod={method.name === "update" ? validateMethod : undefined}
                />
            ))}
        </div>
    );
}

function MethodCard({
    defaultOpen,
    disabled,
    initialValue,
    method,
    needsWorkspace,
    onInvoke,
    path,
    validateMethod,
}: {
    defaultOpen: boolean;
    disabled?: boolean;
    initialValue?: JsonValue;
    method: ObjectMethodSummary;
    needsWorkspace: boolean;
    onInvoke(method: string, input?: JsonValue, workspace?: string): Promise<JsonValue>;
    path: string;
    validateMethod?: ObjectMethodSummary;
}) {
    const fields = extractFlatFields(method.inputSchema);
    const [open, setOpen] = useState(defaultOpen);
    const [rawMode, setRawMode] = useState(fields === undefined);
    const [formValues, setFormValues] = useState<Record<string, JsonValue | undefined>>(() =>
        Input.isRecord(initialValue) ? { ...initialValue } : {},
    );
    const [rawText, setRawText] = useState(() =>
        initialValue !== undefined ? JSON.stringify(initialValue, null, 2) : "",
    );
    const [workspace, setWorkspace] = useState("");
    const [running, setRunning] = useState(false);
    const [result, setResult] = useState<JsonValue | undefined>(undefined);
    const [error, setError] = useState<string | undefined>(undefined);

    useEffect(() => {
        if (initialValue === undefined) return;
        if (Input.isRecord(initialValue)) setFormValues({ ...initialValue });
        setRawText(JSON.stringify(initialValue, null, 2));
    }, [initialValue]);

    const buildPayload = (): { ok: true; value?: JsonValue } | { ok: false; error: string } => {
        if (!rawMode && fields) {
            const out: Record<string, JsonValue> = {};
            for (const { key } of fields) {
                const v = formValues[key];
                if (v !== undefined) out[key] = v;
            }
            return { ok: true, value: out };
        }
        const trimmed = rawText.trim();
        if (!trimmed) return { ok: true, value: undefined };
        try {
            return { ok: true, value: JSON.parse(trimmed) as JsonValue };
        } catch (err) {
            return {
                ok: false,
                error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
            };
        }
    };

    const run = async (targetMethod: string) => {
        const parsed = buildPayload();
        if (!parsed.ok) {
            setError(parsed.error);
            return;
        }
        setRunning(true);
        setError(undefined);
        try {
            const res = await onInvoke(
                targetMethod,
                parsed.value,
                needsWorkspace ? workspace.trim() : undefined,
            );
            setResult(res);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setRunning(false);
        }
    };

    const canRun = method.allowed && !disabled && !running;
    const summary = compactMethodSummary(method, path);

    return (
        <section
            className={`explorer-method-card${method.mutating ? " mutating" : ""}${method.allowed ? "" : " denied"}`}
        >
            <button
                className="explorer-method-head"
                onClick={() => setOpen((v) => !v)}
                type="button"
            >
                <span className="explorer-method-title">
                    <span className={`explorer-tag ${method.mutating ? "warn" : "allow"}`}>
                        {method.mutating ? "WRITE" : "READ"}
                    </span>
                    <strong>{method.name}</strong>
                    {!method.allowed ? <span className="explorer-tag deny">denied</span> : null}
                    {method.requiresWorkspace ? (
                        <span className="explorer-tag neutral">workspace</span>
                    ) : null}
                </span>
                <span className="explorer-method-summary">{summary.short}</span>
                <svg
                    aria-hidden="true"
                    className={`explorer-chevron-svg${open ? " open" : ""}`}
                    viewBox="0 0 16 16"
                >
                    <path
                        d="M6 3.5 10.5 8 6 12.5"
                        fill="none"
                        stroke="currentColor"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth="1.6"
                    />
                </svg>
            </button>
            {open ? (
                <div className="explorer-method-body">
                    {summary.full ? <p className="explorer-muted">{summary.full}</p> : null}
                    {!method.allowed && method.deniedReason ? (
                        <div className="explorer-banner deny">Denied: {method.deniedReason}</div>
                    ) : null}
                    {needsWorkspace ? (
                        <label className="form-field">
                            <span>Workspace</span>
                            <input
                                disabled={!canRun}
                                onChange={(e) => setWorkspace(e.target.value)}
                                placeholder="Workspace path"
                                type="text"
                                value={workspace}
                            />
                        </label>
                    ) : null}
                    {fields ? (
                        <div className="explorer-try-head">
                            <span className="explorer-muted">Parameters</span>
                            <button
                                className="explorer-tonal-btn sm"
                                onClick={() => {
                                    if (!rawMode) setRawText(JSON.stringify(formValues, null, 2));
                                    setRawMode((v) => !v);
                                }}
                                type="button"
                            >
                                {rawMode ? "Form view" : "Raw JSON"}
                            </button>
                        </div>
                    ) : null}
                    {!rawMode && fields ? (
                        <div className="explorer-form-grid">
                            {fields.map(({ key, spec }) => (
                                <ObjectField
                                    change={(val) =>
                                        setFormValues((prev) => ({ ...prev, [key]: val }))
                                    }
                                    disabled={!canRun}
                                    key={key}
                                    spec={spec}
                                    value={formValues[key]}
                                />
                            ))}
                        </div>
                    ) : method.inputSchema !== undefined ? (
                        <textarea
                            aria-label={`${method.name} JSON input`}
                            className="explorer-try-textarea"
                            disabled={!canRun}
                            onChange={(e) => setRawText(e.target.value)}
                            placeholder='{"key": "value"}'
                            rows={5}
                            value={rawText}
                        />
                    ) : null}
                    <div className="explorer-method-actions">
                        {validateMethod ? (
                            <button
                                className="explorer-tonal-btn"
                                disabled={!canRun}
                                onClick={() => void run(validateMethod.name)}
                                type="button"
                            >
                                Validate
                            </button>
                        ) : null}
                        <button
                            className="explorer-exec-btn"
                            disabled={!canRun || (needsWorkspace && !workspace.trim())}
                            onClick={() => void run(method.name)}
                            type="button"
                        >
                            {running ? "Running…" : `Run ${method.name}`}
                        </button>
                    </div>
                    {error ? (
                        <pre className="explorer-invoke-output error" role="alert">
                            {error}
                        </pre>
                    ) : null}
                    {result !== undefined ? (
                        <pre className="explorer-invoke-output">
                            {JSON.stringify(result, null, 2)}
                        </pre>
                    ) : null}
                </div>
            ) : null}
        </section>
    );
}
