import { useEffect, useMemo, useRef, useState } from "react";
import { Errors, Input, type JsonValue, type ObjectMethodSummary } from "@portable-devshell/shared";

import { ObjectField, type FieldSpec } from "../../../component/ObjectField.js";
import { humanizeKey } from "../renderer/ConfigEditor.js";
import * as P from "./Primitives.js";

const BUILTIN_METHOD_SUMMARIES: Readonly<Record<string, string>> = {
    authorize: "Authorize a peer node grant.",
    cancelMigration: "Cancel an active reverse-link migration.",
    cancelTransfer: "Cancel an in-progress artifact transfer.",
    connect: "Establish a connection with a peer node.",
    create: "Create a new resource in this collection.",
    createCode: "Generate a one-time reverse pairing code.",
    createInvite: "Create a reverse-connection enrollment invite.",
    createMobilePair: "Create a pairing token for a mobile client.",
    createSchema: "Retrieve the JSON schema for creating a new instance.",
    decideApproval: "Approve or deny a pending command approval request.",
    delete: "Delete an entry or configured resource.",
    deleteWorkspaceEnv: "Remove a saved workspace environment variable.",
    detachInstance: "Detach an instance from active contexts.",
    diff: "Compare visible objects across two spaces.",
    disable: "Disable this configured resource.",
    discover: "Discover reachable peer nodes.",
    enable: "Enable this configured resource.",
    ensureAutoSession: "Ensure an automatic execution session exists.",
    explain: "Explain whether an action is allowed or denied by access policy.",
    get: "Fetch the current state record.",
    getMigrationStatus: "Check the status of an ongoing reverse-link migration.",
    getWorkspaceEnv: "Read a workspace environment variable.",
    grants: "List active peer authorization grants.",
    install: "Install an extension from a local host path.",
    installFromCatalog: "Install an official extension from the catalog.",
    list: "List items in this collection.",
    listApprovals: "List pending and recent approval requests.",
    listCleanupDebts: "List pending cleanup tasks for removed instances.",
    listInvites: "List active reverse-connection invites.",
    listWorkspaceEnvs: "List configured workspace environment variables.",
    load: "Load a runtime debug patch.",
    offer: "Create a peer connection offer.",
    persistentDelete: "Delete a persistent secret value.",
    persistentList: "List persistent secret keys.",
    persistentSet: "Store or update a persistent secret value.",
    ping: "Verify control server responsiveness.",
    putToFile: "Write a secret value into a target file.",
    read: "Read entries from this stream or log source.",
    readImage: "Read an artifact image payload.",
    reconcileInstance: "Reconcile context bindings for an instance.",
    referenceInstance: "Attach an instance reference to a context.",
    refresh: "Refresh live process state and runtime snapshot.",
    release: "Release a loaded runtime debug patch.",
    reload: "Reload configuration or extension runtime.",
    remove: "Uninstall an extension.",
    renew: "Extend the lifetime of an active context or peer grant.",
    reprobe: "Re-probe direct transport reachability.",
    resolve: "Resolve context metadata and target bindings.",
    restart: "Restart the control server process.",
    retryCleanupDebt: "Retry a failed instance cleanup task.",
    revoke: "Revoke an active share, lease, or grant.",
    revokeInvite: "Revoke a reverse-connection enrollment invite.",
    revokeToken: "Revoke a reverse-connection authentication token.",
    rotateToken: "Rotate a reverse-connection authentication token.",
    schema: "Fetch the JSON schema for this configuration.",
    set: "Set a secret or configuration value.",
    setFromFile: "Store a secret value loaded from a file.",
    setWorkspaceEnv: "Set a workspace environment variable.",
    share: "Create a temporary download share for an artifact.",
    shares: "List artifact shares (download URLs are redacted).",
    shareUrl: "Resolve the active download URL for a specific share.",
    shutdown: "Gracefully shut down the control server.",
    slots: "List available secret storage slots.",
    snapshot: "Fetch a full revisioned state snapshot.",
    start: "Start the managed worker process for this instance.",
    startMigration: "Start migrating a reverse-connected peer.",
    status: "Read current runtime status and health.",
    stop: "Stop the managed worker process for this instance.",
    targets: "List available debug patch targets.",
    transfer: "Start transferring an artifact between instances.",
    transfers: "List active and recent artifact transfers.",
    transferStatus: "Inspect the status of a specific artifact transfer.",
    unload: "Unload a runtime debug patch.",
    unsetWorkspaceEnv: "Unset a workspace environment variable.",
    update: "Apply a partial update to this configuration.",
    validate: "Validate proposed changes without saving.",
    validateCreate: "Validate parameters for creating a new instance.",
    validateForInstance: "Validate context compatibility with an instance.",
    validateWorkspaceEnv: "Validate workspace environment settings.",
    viewImage: "Inspect an artifact image with metadata.",
};

function compactMethodSummary(
    method: ObjectMethodSummary,
    path: string,
): { readonly full?: string; readonly short: string } {
    const raw = (method.summary ?? method.description ?? "").trim();
    if (raw.length > 0) {
        const first = raw.split(/(?<=[.!?])\s+/u)[0] ?? raw;
        const short = first.length > 100 ? `${first.slice(0, 97).trimEnd()}…` : first;
        return { full: raw !== short ? raw : undefined, short };
    }
    if (path === "/extensions") {
        if (method.name === "disable")
            return { short: "Disable an extension ({ extensionId, cascade? })." };
        if (method.name === "remove")
            return { short: "Uninstall an extension ({ extensionId, purge? })." };
        if (["enable", "reload", "get"].includes(method.name)) {
            return { short: `${BUILTIN_METHOD_SUMMARIES[method.name]} ({ extensionId }).` };
        }
    }
    return { short: BUILTIN_METHOD_SUMMARIES[method.name] ?? "" };
}

function extractFlatFields(
    schema: JsonValue | undefined,
): readonly { key: string; spec: FieldSpec }[] | undefined {
    if (!Input.isRecord(schema) || schema.type !== "object" || !Input.isRecord(schema.properties))
        return undefined;
    const req = new Set(P.asStrings(schema.required));
    const entries = Object.entries(schema.properties);
    if (entries.length === 0 || entries.length > 16) return undefined;
    const fields: { key: string; spec: FieldSpec }[] = [];
    for (const [key, prop] of entries) {
        if (!Input.isRecord(prop)) return undefined;
        const isStringArray =
            prop.type === "array" && Input.isRecord(prop.items) && prop.items.type === "string";
        if (
            !isStringArray &&
            !["string", "number", "integer", "boolean"].includes(String(prop.type))
        )
            return undefined;
        const options =
            !isStringArray &&
            Array.isArray(prop.enum) &&
            prop.enum.every((v): v is string => typeof v === "string")
                ? prop.enum
                : undefined;
        const placeholder = isStringArray
            ? typeof prop.description === "string"
                ? `${prop.description} (comma or newline separated)`
                : "Comma or newline separated"
            : typeof prop.description === "string"
              ? prop.description
              : undefined;
        fields.push({
            key,
            spec: {
                label: typeof prop.title === "string" ? prop.title : humanizeKey(key),
                ...(options ? { options } : {}),
                ...(placeholder ? { placeholder } : {}),
                required: req.has(key),
                type: isStringArray
                    ? "string[]"
                    : prop.type === "boolean"
                      ? "boolean"
                      : prop.type === "number" || prop.type === "integer"
                        ? "number"
                        : "string",
                ...(isStringArray ? { wide: true } : {}),
            },
        });
    }
    return fields;
}

function buildSchemaSkeleton(schema: JsonValue | undefined): JsonValue | undefined {
    if (!Input.isRecord(schema)) return undefined;
    if (schema.const !== undefined) return schema.const;
    if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0] ?? "";
    const variants = Array.isArray(schema.anyOf)
        ? schema.anyOf
        : Array.isArray(schema.oneOf)
          ? schema.oneOf
          : undefined;
    if (variants?.length)
        return buildSchemaSkeleton(
            variants.find((v) => Input.isRecord(v) && v.type !== "null") ?? variants[0],
        );
    const t = Array.isArray(schema.type)
        ? schema.type.find((x) => x !== "null")
        : typeof schema.type === "string"
          ? schema.type
          : undefined;
    if (t === "object" || Input.isRecord(schema.properties)) {
        const out: Record<string, JsonValue> = {};
        if (Input.isRecord(schema.properties)) {
            const req = new Set(P.asStrings(schema.required));
            const entries = Object.entries(schema.properties);
            for (const [k, v] of req.size > 0
                ? entries.filter(([k]) => req.has(k))
                : entries.slice(0, 6)) {
                const sub = buildSchemaSkeleton(v);
                if (sub !== undefined) out[k] = sub;
            }
        }
        return out;
    }
    return t === "array"
        ? []
        : t === "boolean"
          ? false
          : t === "number" || t === "integer"
            ? 0
            : t === "string"
              ? ""
              : undefined;
}

export function MethodsPanel(p: {
    allowWorkspace: boolean;
    disabled?: boolean;
    methods: readonly ObjectMethodSummary[];
    mode: "config" | "methods";
    onInvoke(method: string, input?: JsonValue, workspace?: string): Promise<JsonValue>;
    path: string;
    stateSnapshot?: JsonValue;
}) {
    const visible =
        p.mode === "config"
            ? p.methods.filter((m) => ["update", "validate", "get", "schema"].includes(m.name))
            : p.methods;
    const validateMethod =
        p.mode === "config" ? p.methods.find((m) => m.name === "validate" && m.allowed) : undefined;
    if (visible.length === 0) return <P.Empty>No methods available on this object.</P.Empty>;
    return (
        <div className="explorer-methods">
            {visible.map((method) => (
                <MethodCard
                    defaultOpen={p.mode === "config" && method.name === "update"}
                    disabled={p.disabled}
                    initialValue={
                        p.mode === "config" &&
                        (method.name === "update" || method.name === "validate")
                            ? p.stateSnapshot
                            : undefined
                    }
                    key={`${p.path}:${method.name}`}
                    method={method}
                    needsWorkspace={p.allowWorkspace && !!method.requiresWorkspace}
                    onInvoke={p.onInvoke}
                    path={p.path}
                    validateMethod={method.name === "update" ? validateMethod : undefined}
                />
            ))}
        </div>
    );
}

function MethodCard(p: {
    defaultOpen: boolean;
    disabled?: boolean;
    initialValue?: JsonValue;
    method: ObjectMethodSummary;
    needsWorkspace: boolean;
    onInvoke(method: string, input?: JsonValue, workspace?: string): Promise<JsonValue>;
    path: string;
    validateMethod?: ObjectMethodSummary;
}) {
    const { method } = p;
    const fields = extractFlatFields(method.inputSchema);
    const skeletonJson = useMemo(() => {
        if (p.initialValue !== undefined || method.inputSchema === undefined) return "";
        const skel = buildSchemaSkeleton(method.inputSchema);
        return skel !== undefined ? JSON.stringify(skel, null, 2) : "";
    }, [p.initialValue, method.inputSchema]);
    const [open, setOpen] = useState(p.defaultOpen);
    const [rawMode, setRawMode] = useState(fields === undefined);
    const [formValues, setFormValues] = useState<Record<string, JsonValue | undefined>>(() =>
        Input.isRecord(p.initialValue) ? { ...p.initialValue } : {},
    );
    const [rawText, setRawText] = useState(() =>
        p.initialValue !== undefined ? JSON.stringify(p.initialValue, null, 2) : skeletonJson,
    );
    const dirtyRef = useRef(false);
    const [workspace, setWorkspace] = useState("");
    const [result, setResult] = useState<JsonValue>();
    const action = P.useAsyncAction();

    useEffect(() => {
        if (p.initialValue === undefined || dirtyRef.current) return;
        if (Input.isRecord(p.initialValue)) setFormValues({ ...p.initialValue });
        setRawText(JSON.stringify(p.initialValue, null, 2));
    }, [p.initialValue]);

    const run = (targetMethod: string) => {
        let value: JsonValue | undefined;
        if (!rawMode && fields) {
            const out: Record<string, JsonValue> = {};
            for (const { key } of fields)
                if (formValues[key] !== undefined) out[key] = formValues[key]!;
            value = out;
        } else if (rawText.trim()) {
            try {
                value = JSON.parse(rawText.trim()) as JsonValue;
            } catch (err) {
                return action.setError(`Invalid JSON: ${Errors.message(err)}`);
            }
        }
        void action.run(targetMethod, async () =>
            setResult(
                await p.onInvoke(
                    targetMethod,
                    value,
                    p.needsWorkspace ? workspace.trim() : undefined,
                ),
            ),
        );
    };

    const toggleMode = () => {
        if (!rawMode) {
            setRawText(JSON.stringify(formValues, null, 2));
            return (action.setError(undefined), setRawMode(true));
        }
        if (!rawText.trim()) {
            setFormValues({});
            return (action.setError(undefined), setRawMode(false));
        }
        try {
            const parsed = JSON.parse(rawText.trim()) as JsonValue;
            if (!Input.isRecord(parsed))
                return action.setError("Cannot switch to Form view: JSON root must be an object.");
            setFormValues({ ...parsed });
            action.setError(undefined);
            setRawMode(false);
        } catch (err) {
            action.setError(
                `Fix invalid JSON before switching to Form view: ${Errors.message(err)}`,
            );
        }
    };

    const canRun = method.allowed && !p.disabled && !action.busy;
    const runDisabled = !canRun || (p.needsWorkspace && !workspace.trim());
    const summary = compactMethodSummary(method, p.path);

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
                    <P.Tag tone={method.mutating ? "warn" : "allow"}>
                        {method.mutating ? "WRITE" : "READ"}
                    </P.Tag>
                    <strong>{method.name}</strong>
                    {!method.allowed && <P.Tag tone="deny">denied</P.Tag>}
                    {method.requiresWorkspace && <P.Tag>workspace</P.Tag>}
                </span>
                <span className="explorer-method-summary">{summary.short}</span>
                <P.ChevronIcon open={open} />
            </button>
            {open && (
                <div className="explorer-method-body">
                    {summary.full && <p className="explorer-muted">{summary.full}</p>}
                    {!method.allowed && method.deniedReason && (
                        <P.Banner tone="deny">Denied: {method.deniedReason}</P.Banner>
                    )}
                    {p.needsWorkspace && (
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
                    )}
                    {fields && (
                        <div className="explorer-try-head">
                            <P.Muted>Parameters</P.Muted>
                            <P.ActionBtn
                                label={rawMode ? "Form view" : "Raw JSON"}
                                onClick={toggleMode}
                            />
                        </div>
                    )}
                    {!rawMode && fields ? (
                        <div className="explorer-form-grid">
                            {fields.map(({ key, spec }) => (
                                <ObjectField
                                    change={(val) => (
                                        (dirtyRef.current = true),
                                        setFormValues((prev) => ({ ...prev, [key]: val }))
                                    )}
                                    disabled={!canRun}
                                    key={key}
                                    spec={spec}
                                    value={formValues[key]}
                                />
                            ))}
                        </div>
                    ) : (
                        <>
                            <textarea
                                aria-label={`${method.name} JSON input`}
                                className="explorer-try-textarea"
                                disabled={!canRun}
                                onChange={(e) => (
                                    (dirtyRef.current = true),
                                    setRawText(e.target.value)
                                )}
                                placeholder={
                                    method.inputSchema !== undefined
                                        ? '{"key": "value"}'
                                        : "{} (optional JSON input)"
                                }
                                rows={method.inputSchema !== undefined ? 5 : 3}
                                value={rawText}
                            />
                            {method.inputSchema !== undefined && (
                                <P.CollapsibleSection title="Input schema reference">
                                    <pre className="explorer-invoke-output compact">
                                        {JSON.stringify(method.inputSchema, null, 2)}
                                    </pre>
                                </P.CollapsibleSection>
                            )}
                        </>
                    )}
                    <div className="explorer-method-actions">
                        {p.validateMethod && (
                            <P.ActionBtn
                                disabled={!canRun}
                                label="Validate"
                                onClick={() => run(p.validateMethod!.name)}
                                variant="tonal"
                            />
                        )}
                        {method.mutating ? (
                            <P.InlineConfirmButton
                                busyLabel="Running…"
                                className="explorer-exec-btn"
                                confirmLabel={`Confirm Run ${method.name}`}
                                disabled={runDisabled}
                                isBusy={action.busy}
                                label={`Run ${method.name}`}
                                onConfirm={() => run(method.name)}
                            />
                        ) : (
                            <P.ActionBtn
                                busy={action.busy}
                                busyLabel="Running…"
                                disabled={runDisabled}
                                label={`Run ${method.name}`}
                                onClick={() => run(method.name)}
                                variant="exec"
                            />
                        )}
                    </div>
                    {action.error && (
                        <pre className="explorer-invoke-output error" role="alert">
                            {action.error}
                        </pre>
                    )}
                    {result !== undefined && (
                        <pre className="explorer-invoke-output">
                            {JSON.stringify(result, null, 2)}
                        </pre>
                    )}
                </div>
            )}
        </section>
    );
}
