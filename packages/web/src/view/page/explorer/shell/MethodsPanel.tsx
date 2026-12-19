import { useEffect, useState } from "react";
import { Input, type JsonValue, type ObjectMethodSummary } from "@portable-devshell/shared";

import { ObjectField, type FieldSpec } from "../../../component/ObjectField.js";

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
                label: typeof prop.title === "string" ? prop.title : key,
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
    validateMethod,
}: {
    defaultOpen: boolean;
    disabled?: boolean;
    initialValue?: JsonValue;
    method: ObjectMethodSummary;
    needsWorkspace: boolean;
    onInvoke(method: string, input?: JsonValue, workspace?: string): Promise<JsonValue>;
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
                <span className="explorer-method-summary">
                    {method.summary ?? method.description ?? ""}
                </span>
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
